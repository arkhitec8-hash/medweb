// Consent-based sharing: invites, acceptance, rate limiting, last-owner protection, automatic
// profiles, and attacks on each.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';

const U = { owner: id(1), carer: id(2), viewer: id(3), invitee: id(4), other: id(5), attacker: id(6), owner2: id(7) };
let db, as, tryAs, val, sql;
let P;

before(async () => {
  db = await boot({ users: Object.values(U) });
  ({ as, tryAs, val, sql } = actor(db));
  P = await val(U.owner, `select create_patient('UTC')`);
  for (const [uid, role] of [[U.carer, 'carer'], [U.viewer, 'viewer']]) {
    const inv = await val(U.owner, `select create_patient_invite($1, $2)`, [P, role]);
    assert.equal((await val(uid, `select accept_patient_invite($1)`, [inv.code])).status, 'accepted');
  }
});

const invite = (role = 'carer', hours = 72) => val(U.owner, `select create_patient_invite($1, $2, $3)`, [P, role, hours]);
const accept = (uid, code) => val(uid, `select accept_patient_invite($1)`, [code]);
// Test-only: move a user's recorded attempts into the past (as the database owner).
const ageAttempts = (uid, minutes) =>
  sql(`update medweb_private.invite_attempt set attempted_at = attempted_at - make_interval(mins => $2) where user_id = $1`, [uid, minutes]);

test('only an owner creates invites; the code is short, random, shown once and stored only as a hash', async () => {
  const inv = await invite('viewer');
  assert.match(inv.code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.ok(Date.parse(inv.expires_at) > Date.now() + 71 * 3600_000);
  const codes = new Set([inv.code]);
  for (let i = 0; i < 19; i++) codes.add((await invite('viewer')).code);
  assert.equal(codes.size, 20);
  // At most 20 open invites per patient.
  assert.match((await tryAs(U.owner, `select create_patient_invite($1, 'viewer')`, [P])).message, /Too many open invites/);
  // The plain code is nowhere in the database.
  const plain = inv.code.replace('-', '');
  assert.equal((await sql(`select count(*)::int n from patient_invite i where position($1 in to_jsonb(i)::text) > 0`, [plain])).rows[0].n, 0);
  // Owners can list invites but cannot read the hash through the API.
  assert.ok((await as(U.owner, `select id, role, expires_at from patient_invite where patient_id = $1`, [P])).rows.length >= 20);
  assert.equal((await tryAs(U.owner, `select code_hash from patient_invite`)).code, '42501');
  // Carers, viewers and strangers cannot create invites.
  assert.equal((await tryAs(U.carer, `select create_patient_invite($1, 'viewer')`, [P])).code, '42501');
  assert.equal((await tryAs(U.viewer, `select create_patient_invite($1, 'owner')`, [P])).code, '42501');
  assert.equal((await tryAs(U.attacker, `select create_patient_invite($1, 'owner')`, [P])).code, 'P0002');
  assert.equal((await tryAs(U.owner, `select create_patient_invite($1, 'admin')`, [P])).code, '22023');
  assert.equal((await tryAs(U.owner, `select create_patient_invite($1, 'viewer', 24 * 30)`, [P])).code, '22023');
  assert.equal((await tryAs(null, `select create_patient_invite($1, 'viewer')`, [P])).code, '42501');
  // Revoke the open ones so later tests start clean.
  for (const r of (await as(U.owner, `select id from patient_invite where patient_id = $1 and used_at is null and revoked_at is null`, [P])).rows) {
    await val(U.owner, `select revoke_patient_invite($1)`, [r.id]);
  }
});

test('accepting creates the grant with the invited role, once; typed variants of the code work', async () => {
  const inv = await invite('viewer');
  const typed = inv.code.toLowerCase().replace('-', ' ').replace(/0/g, 'o').replace(/1/g, 'l');
  const res = await accept(U.invitee, typed);
  assert.deepEqual(res, { status: 'accepted', patient_id: P, role: 'viewer' });
  assert.equal(await val(U.invitee, `select has_patient_access($1, 'viewer')`, [P]), true);
  assert.equal(await val(U.invitee, `select has_patient_access($1, 'carer')`, [P]), false);
  const grant = (await sql(`select invite_id, created_by from patient_access where patient_id = $1 and user_id = $2 and revoked_at is null`, [P, U.invitee])).rows[0];
  assert.equal(grant.invite_id, inv.invite_id);
  assert.equal(grant.created_by, U.invitee, 'the grant is created by the person who consented');
  // Single use: a second person with the same code gets nothing.
  assert.deepEqual(await accept(U.other, inv.code), { status: 'invalid' });
  assert.equal(await val(U.other, `select has_patient_access($1, 'viewer')`, [P]), false);
});

test('expired, revoked, used and wrong codes all answer the same "invalid"', async () => {
  // Expired: inserted directly (as the database owner) with a known code.
  await sql(`insert into patient_invite (patient_id, role, code_hash, created_by, created_at, expires_at)
             values ($1, 'carer', sha256(convert_to('EXP1REDC0D', 'UTF8')), $2, now() - interval '2 days', now() - interval '1 minute')`, [P, U.owner]);
  const revoked = await invite('carer');
  await val(U.owner, `select revoke_patient_invite($1)`, [revoked.invite_id]);
  const used = await invite('carer');
  assert.equal((await accept(U.other, used.code)).status, 'accepted');
  const answers = [];
  for (const code of ['EXP1R-EDC0D', revoked.code, used.code, 'ZZZZZ-ZZZZZ']) answers.push(await accept(U.attacker, code));
  assert.deepEqual(answers, Array(4).fill({ status: 'invalid' }));
  assert.equal(await val(U.attacker, `select has_patient_access($1, 'viewer')`, [P]), false);
  // A carer cannot revoke invites; nor can anyone revoke one twice.
  const x = await invite('viewer');
  assert.equal((await tryAs(U.carer, `select revoke_patient_invite($1)`, [x.invite_id])).code, '42501');
  await val(U.owner, `select revoke_patient_invite($1)`, [x.invite_id]);
  assert.equal((await tryAs(U.owner, `select revoke_patient_invite($1)`, [x.invite_id])).code, '22023');
});

test('brute force: after 5 failures in 15 minutes even the right code is refused, and every attempt is recorded', async () => {
  const brute = id(40);
  await sql(`insert into auth.users (id) values ($1)`, [brute]);
  for (let i = 0; i < 5; i++) assert.equal((await accept(brute, `AAAAA-AAAA${i}`)).status, 'invalid');
  const real = await invite('carer');
  const limited = await accept(brute, real.code);
  assert.equal(limited.status, 'rate_limited');
  assert.ok(Date.parse(limited.retry_after) > Date.now());
  assert.equal(await val(brute, `select has_patient_access($1, 'viewer')`, [P]), false);
  // The invite was not consumed by the refused attempt.
  assert.equal((await sql(`select used_at from patient_invite where id = $1`, [real.invite_id])).rows[0].used_at, null);
  assert.equal((await sql(`select count(*)::int n from medweb_private.invite_attempt where user_id = $1`, [brute])).rows[0].n, 6);
  // 15 minutes later the short limit has passed.
  await ageAttempts(brute, 16);
  assert.equal((await accept(brute, real.code)).status, 'accepted');
  // The daily cap: 20 failures in 24 hours, however they are spread out.
  const slow = id(41);
  await sql(`insert into auth.users (id) values ($1)`, [slow]);
  for (let i = 0; i < 20; i++) {
    await accept(slow, `BBBBB-BB${String(i).padStart(3, '0')}`);
    await ageAttempts(slow, 16);
  }
  const other = await invite('viewer');
  assert.equal((await accept(slow, other.code)).status, 'rate_limited');
  // Attempts cannot be read, faked or cleared through the API by anyone, including the service role.
  for (const q of [`select * from medweb_private.invite_attempt`, `delete from medweb_private.invite_attempt`,
                   `insert into medweb_private.invite_attempt (user_id, outcome) values ('${slow}', 'accepted')`]) {
    assert.equal((await tryAs(slow, q)).code, '42501', q);
    await db.exec('set role service_role');
    let err;
    try { await db.query(q); } catch (e) { err = e; } finally { await db.exec('reset role'); }
    assert.equal(err?.code, '42501', `service_role: ${q}`);
  }
  assert.equal((await tryAs(null, `select accept_patient_invite('AAAAA-AAAAA')`)).code, '42501');
});

test('an invite for someone who already has access is not consumed', async () => {
  const inv = await invite('owner');
  assert.deepEqual(await accept(U.carer, inv.code), { status: 'already_has_access', patient_id: P });
  assert.equal(await val(U.carer, `select has_patient_access($1, 'owner')`, [P]), false);
  assert.equal((await sql(`select used_at from patient_invite where id = $1`, [inv.invite_id])).rows[0].used_at, null);
  await val(U.owner, `select revoke_patient_invite($1)`, [inv.invite_id]);
});

test('the last owner can never be removed; a second owner joins only by invite', async () => {
  const Q = await val(U.owner, `select create_patient('UTC')`);
  assert.match((await tryAs(U.owner, `select revoke_patient_access($1, $2)`, [Q, U.owner])).message, /at least one owner/);
  assert.equal((await tryAs(U.owner, `select grant_patient_access($1, $2, 'owner')`, [Q, U.owner2])).code, 'P0002');
  const inv = await val(U.owner, `select create_patient_invite($1, 'owner')`, [Q]);
  assert.equal((await accept(U.owner2, inv.code)).status, 'accepted');
  // Two owners: either may remove the other, then the remaining one is protected.
  await val(U.owner2, `select revoke_patient_access($1, $2)`, [Q, U.owner]);
  assert.equal(await val(U.owner, `select has_patient_access($1, 'viewer')`, [Q]), false);
  assert.match((await tryAs(U.owner2, `select revoke_patient_access($1, $2)`, [Q, U.owner2])).message, /at least one owner/);
  assert.equal((await tryAs(U.owner2, `select grant_patient_access($1, $2, 'viewer')`, [Q, U.owner2])).code, '22023');
  // The removed owner cannot reuse the used invite to get back in.
  assert.deepEqual(await accept(U.owner, inv.code), { status: 'invalid' });
});

test('a profile row is created for every new auth user, never from the email address', async () => {
  const a = id(50);
  const b = id(51);
  await sql(`insert into auth.users (id, email, raw_user_meta_data) values ($1, 'someone@example.test', '{"display_name": "  Sam  "}')`, [a]);
  await sql(`insert into auth.users (id, email) values ($1, 'person@example.test')`, [b]);
  assert.equal(await val(a, `select display_name from profile where id = $1`, [a]), 'Sam');
  assert.equal(await val(b, `select display_name from profile where id = $1`, [b]), 'New user');
  assert.equal((await sql(`select count(*)::int n from profile where display_name like '%@%'`)).rows[0].n, 0);
  // The person can rename themselves, not anyone else.
  assert.equal((await tryAs(a, `update profile set display_name = 'Sam R' where id = $1`, [a])).affected, 1);
  assert.equal((await tryAs(a, `update profile set display_name = 'x' where id = $1`, [b])).affected, 0);
});
