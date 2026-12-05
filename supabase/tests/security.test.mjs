// Security tests, role by role, against the full migrated schema in PGlite.
// Users: owner A, carer A, viewer A, owner B, a signed-in stranger, and anon.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { seedPatient, share, RECORD_TABLES, CLIENT_INSERT_TABLES, APPEND_ONLY_TABLES, EDITABLE_TABLES } from './fixtures.mjs';

const U = { ownerA: id(1), carerA: id(2), viewerA: id(3), ownerB: id(11), stranger: id(21) };
const ANON = null;
const RANDOM = '7f0d2c1e-5b8a-4c3d-9e2f-0a1b2c3d4e5f'; // an id that exists nowhere
let db, as, tryAs, val, sql;
let A, B, A2, recA, recB;

// Every function a client may execute (mirror of the list in migrations/0006_privileges.sql).
const CLIENT_CALLABLE = [
  'create_patient', 'grant_patient_access', 'revoke_patient_access', 'add_medication', 'start_regimen',
  'change_regimen', 'stop_regimen', 'set_dose_limit', 'check_dose', 'log_dose', 'void_record',
  'log_symptom_entry', 'log_measurement', 'patient_timeline', 'thread_story',
  'create_patient_invite', 'revoke_patient_invite', 'accept_patient_invite', 'correct_medication',
  'export_patient_data', 'erase_patient', 'load_dose_inputs', 'create_symptom_thread', 'add_explanation',
  'start_episode', 'end_episode', 'link_records', 'unlink_records', 'add_encounter', 'add_procedure',
  'add_treatment_cycle', 'add_hospital_stay', 'add_test_result',
  'has_patient_access', 'shares_patient_with', 'require_patient_access', 'is_valid_coding', 'is_valid_time_zone',
  'record_link_tables',
].sort();
const ALL_TABLES = ['profile', 'patient', 'patient_access', 'patient_invite', 'audit_log', ...RECORD_TABLES];
const H = 3600_000;
const ago = (h) => new Date(Date.now() - h * H).toISOString();

before(async () => {
  db = await boot({ users: Object.values(U) });
  ({ as, tryAs, val, sql } = actor(db));
  A = await val(U.ownerA, `select create_patient('Australia/Sydney')`);
  A2 = await val(U.ownerA, `select create_patient('UTC')`); // a second patient of the same owner
  B = await val(U.ownerB, `select create_patient('UTC')`);
  await share(val, U.ownerA, A, U.carerA, 'carer');
  await share(val, U.ownerA, A, U.viewerA, 'viewer');
  recA = await seedPatient(val, U.ownerA, A);
  recB = await seedPatient(val, U.ownerB, B);
  for (const [uid, name] of [[U.ownerA, 'Owner A'], [U.carerA, 'Carer A'], [U.ownerB, 'Owner B']]) {
    await as(uid, `update profile set display_name = $2 where id = $1`, [uid, name]); // profile rows are automatic
  }
});

// ---- catalog-wide checks ------------------------------------------------------------------------
test('every table in public has row-level security, and every write policy has WITH CHECK', async () => {
  const noRls = (await sql(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace
                              and c.relkind in ('r', 'p') and not c.relrowsecurity`)).rows.map((r) => r.relname);
  assert.deepEqual(noRls, []);
  const missingCheck = (await sql(`select c.relname, p.polname from pg_policy p join pg_class c on c.oid = p.polrelid
                                    where c.relnamespace = 'public'::regnamespace and p.polcmd in ('a', 'w', '*')
                                      and p.polwithcheck is null`)).rows;
  assert.deepEqual(missingCheck, []);
  const deletePolicies = (await sql(`select p.polname from pg_policy p join pg_class c on c.oid = p.polrelid
                                      where c.relnamespace = 'public'::regnamespace and p.polcmd in ('d', '*')`)).rows;
  assert.deepEqual(deletePolicies, [], 'no DELETE (or ALL) policies');
  // Every table the tests know about exists, and no table exists that they do not cover.
  const tables = (await sql(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`)).rows.map((r) => r.relname);
  assert.deepEqual(tables, [...ALL_TABLES].sort());
});

test('table privileges: nothing for anon; no DELETE/TRUNCATE for authenticated; views are security_invoker', async () => {
  const anonPrivs = (await sql(`select table_name, privilege_type from information_schema.role_table_grants
                                 where table_schema = 'public' and grantee in ('anon', 'PUBLIC')`)).rows;
  assert.deepEqual(anonPrivs, []);
  const bad = (await sql(`select table_name, privilege_type from information_schema.role_table_grants
                           where table_schema = 'public' and grantee = 'authenticated'
                             and privilege_type in ('DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES')`)).rows;
  assert.deepEqual(bad, []);
  // Table or column level: which tables a client can insert into / update at all.
  const insertable = (await sql(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
                                   and has_any_column_privilege('authenticated', c.oid, 'INSERT') order by 1`)).rows.map((r) => r.relname);
  assert.deepEqual(insertable, [...CLIENT_INSERT_TABLES, 'profile'].sort());
  const updatable = (await sql(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
                                  and has_any_column_privilege('authenticated', c.oid, 'UPDATE') order by 1`)).rows.map((r) => r.relname);
  assert.deepEqual(updatable, [...EDITABLE_TABLES, 'patient', 'profile'].sort());
  // Server-owned columns are never insertable or updatable by a client, on any table.
  const serverCols = (await sql(`select c.relname, a.attname, has_column_privilege('authenticated', c.oid, a.attnum, 'INSERT') ins,
                                        has_column_privilege('authenticated', c.oid, a.attnum, 'UPDATE') upd
                                   from pg_class c join pg_attribute a on a.attrelid = c.oid
                                  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0
                                    and a.attname in ('id', 'patient_id', 'created_by', 'created_at', 'voided_at', 'voided_by', 'void_reason',
                                                      'check_result', 'logged_by', 'code_hash', 'scheduled_local_date',
                                                      'scheduled_time', 'slot_chain_id')`)).rows;
  for (const r of serverCols) {
    const insertAllowed = r.attname === 'patient_id' || (r.relname === 'profile' && r.attname === 'id');
    if (!insertAllowed) assert.equal(r.ins, false, `insert ${r.relname}.${r.attname}`);
    assert.equal(r.upd, false, `update ${r.relname}.${r.attname}`);
  }
  const views = (await sql(`select c.relname, c.reloptions from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'`)).rows;
  for (const v of views) assert.ok((v.reloptions ?? []).includes('security_invoker=true'), `${v.relname} must be security_invoker`);
});

test('functions: anon executes nothing; authenticated only the approved list; definer functions pin search_path', async () => {
  const anonFns = (await sql(`select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
                               and has_function_privilege('anon', p.oid, 'execute')`)).rows;
  assert.deepEqual(anonFns, []);
  const authFns = (await sql(`select distinct p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
                               and has_function_privilege('authenticated', p.oid, 'execute') order by 1`)).rows.map((r) => r.proname);
  assert.deepEqual(authFns, CLIENT_CALLABLE);
  const noPath = (await sql(`select proname from pg_proc where pronamespace = 'public'::regnamespace and prosecdef
                              and not coalesce(array_to_string(proconfig, ',') ~ 'search_path=', false)`)).rows;
  assert.deepEqual(noPath, []);
  // Internal helpers really are refused when called directly.
  const r = await tryAs(U.ownerA, `select public._dose_check($1, 1, now(), now())`, [recA.regimen]);
  assert.equal(r.code, '42501');
  const r2 = await tryAs(U.ownerA, `select public._setup_record_table('patient', true, array['*'])`);
  assert.equal(r2.code, '42501');
});

// ---- anonymous ------------------------------------------------------------------------------------
test('anon can neither read nor write any table, nor call any function', async () => {
  for (const t of [...ALL_TABLES, 'record_index']) {
    const r = await tryAs(ANON, `select count(*) from public.${t}`);
    assert.equal(r.code, '42501', `anon select ${t}`);
  }
  const w = await tryAs(ANON, `insert into public.measurement (patient_id, kind, value, unit, measured_at) values ($1, 'weight', 70, 'kg', now())`, [A]);
  assert.equal(w.code, '42501');
  for (const q of [`select create_patient('UTC')`, `select check_dose('${recA.regimen}', 1)`, `select * from patient_timeline('${A}')`,
                   `select log_dose('${recA.regimen}', 1)`, `select has_patient_access('${A}')`]) {
    assert.equal((await tryAs(ANON, q)).code, '42501', q);
  }
});

// ---- user A versus patient B -------------------------------------------------------------------------
test("a user sees none of another user's patient: every table, the view, the audit log", async () => {
  for (const t of RECORD_TABLES) {
    assert.ok(Number(await val(U.ownerB, `select count(*) from public.${t} where patient_id = $1`, [B])) >= 1, `fixture covers ${t}`);
    for (const uid of [U.ownerA, U.carerA, U.viewerA, U.stranger]) {
      assert.equal(Number(await val(uid, `select count(*) from public.${t} where patient_id = $1`, [B])), 0, `${t} as ${uid}`);
    }
  }
  for (const uid of [U.ownerA, U.stranger]) {
    assert.equal(Number(await val(uid, `select count(*) from patient where id = $1`, [B])), 0);
    assert.equal(Number(await val(uid, `select count(*) from patient_access where patient_id = $1`, [B])), 0);
    assert.equal(Number(await val(uid, `select count(*) from audit_log where patient_id = $1`, [B])), 0);
    assert.equal(Number(await val(uid, `select count(*) from record_index where patient_id = $1`, [B])), 0);
    assert.equal(await val(uid, `select has_patient_access($1, 'viewer')`, [B]), false);
  }
  // Profiles: own and co-members only.
  const names = (await as(U.stranger, `select id from profile`)).rows;
  assert.deepEqual(names, [{ id: U.stranger }], 'a stranger sees only their own profile');
  const coMembers = (await as(U.carerA, `select display_name from profile order by 1`)).rows.map((r) => r.display_name);
  assert.deepEqual(coMembers, ['Carer A', 'New user', 'Owner A']); // the viewer kept the automatic name
});

test("approved actions on another user's records fail exactly like a non-existent id (no probing)", async () => {
  const pairs = [
    [`select check_dose($1, 1)`, recB.regimen],
    [`select log_dose($1, 1)`, recB.regimen],
    [`select * from patient_timeline($1)`, B],
    [`select * from thread_story($1)`, recB.symptom_thread],
    [`select void_record('dose_event', $1, 'x')`, recB.dose_event],
    [`select void_record('measurement', $1, 'x')`, recB.measurement],
    [`select start_regimen($1, '{"kind":"as_needed","as_needed_reason":"x","units_per_dose":1}')`, recB.medication],
    [`select change_regimen($1, '{"units_per_dose":1}')`, recB.regimen],
    [`select stop_regimen($1)`, recB.regimen],
    [`select set_dose_limit($1, 'ingredient', 24, 1, 'mg', 'paracetamol', null, 'x')`, B],
    [`select add_medication($1, 'x', 'tablet', 'immediate', 'tablet', '[{"name":"x","strength_mg_per_unit":1}]')`, B],
    [`select grant_patient_access($1, '${U.ownerA}', 'viewer')`, B],
    [`select revoke_patient_access($1, '${U.ownerB}')`, B],
    [`select log_measurement($1, 'weight', 70, 'kg')`, B],
    [`select log_symptom_entry($1, 5)`, recB.symptom_thread],
  ];
  for (const [q, realId] of pairs) {
    const real = await tryAs(U.ownerA, q, [realId]);
    const fake = await tryAs(U.ownerA, q, [RANDOM]);
    assert.equal(real.ok, false, q);
    assert.deepEqual([real.code, real.message], [fake.code, fake.message], `same answer for real and random id: ${q}`);
    assert.equal(real.code, 'P0002', q);
  }
});

test("direct writes into another user's patient are refused and reveal nothing", async () => {
  const ins = await tryAs(U.ownerA, `insert into measurement (patient_id, kind, value, unit, measured_at) values ($1, 'weight', 70, 'kg', now())`, [B]);
  assert.equal(ins.code, '42501');
  // Pointing an own record at another patient's record fails like pointing it at nothing.
  const fkReal = await tryAs(U.ownerA, `insert into encounter (patient_id, occurred_at, practitioner_id) values ($1, now(), $2)`, [A, recB.practitioner]);
  const fkFake = await tryAs(U.ownerA, `insert into encounter (patient_id, occurred_at, practitioner_id) values ($1, now(), $2)`, [A, RANDOM]);
  assert.equal(fkReal.code, '23503');
  assert.equal(fkReal.code, fkFake.code);
  const linkReal = await tryAs(U.ownerA, `insert into record_link (patient_id, from_table, from_id, to_table, to_id) values ($1, 'measurement', $2, 'measurement', $3)`, [A, recA.measurement, recB.measurement]);
  const linkFake = await tryAs(U.ownerA, `insert into record_link (patient_id, from_table, from_id, to_table, to_id) values ($1, 'measurement', $2, 'measurement', $3)`, [A, recA.measurement, RANDOM]);
  assert.deepEqual([linkReal.code, linkReal.message], [linkFake.code, linkFake.message]);
  // A link created in B's name is refused before B's rows are looked at.
  const linkInB = await tryAs(U.ownerA, `insert into record_link (patient_id, from_table, from_id, to_table, to_id) values ($1, 'measurement', $2, 'episode', $3)`, [B, recB.measurement, recB.episode]);
  const linkInBFake = await tryAs(U.ownerA, `insert into record_link (patient_id, from_table, from_id, to_table, to_id) values ($1, 'measurement', $2, 'episode', $3)`, [B, RANDOM, RANDOM]);
  assert.equal(linkInB.code, '42501');
  assert.deepEqual([linkInB.code, linkInB.message], [linkInBFake.code, linkInBFake.message]);
  // Updates silently match nothing.
  const upd = await tryAs(U.ownerA, `update symptom_thread set title = 'x' where id = $1`, [recB.symptom_thread]);
  assert.equal(upd.affected, 0);
  const updP = await tryAs(U.ownerA, `update patient set time_zone = 'UTC' where id = $1`, [B]);
  assert.equal(updP.affected, 0);
});

// ---- viewer ---------------------------------------------------------------------------------------
test('viewer reads the patient but cannot write anything', async () => {
  assert.ok(Number(await val(U.viewerA, `select count(*) from dose_event where patient_id = $1`, [A])) >= 1);
  assert.ok((await as(U.viewerA, `select * from patient_timeline($1)`, [A])).rows.length > 5);
  assert.equal((await val(U.viewerA, `select check_dose($1, 1)`, [recA.regimen])).totals.length, 1);
  for (const t of CLIENT_INSERT_TABLES.filter((x) => x !== 'record_link')) {
    const r = await tryAs(U.viewerA, `insert into public.${t} (patient_id) values ($1)`, [A]);
    assert.equal(r.ok, false, t);
    assert.ok(['42501', '23502'].includes(r.code), `${t}: ${r.code}`);
  }
  assert.equal((await tryAs(U.viewerA, `insert into measurement (patient_id, kind, value, unit, measured_at) values ($1, 'weight', 70, 'kg', now())`, [A])).code, '42501');
  assert.equal((await tryAs(U.viewerA, `update symptom_thread set title = 'x' where id = $1`, [recA.symptom_thread])).affected, 0);
  for (const q of [`select log_dose('${recA.regimen}', 1)`, `select void_record('measurement', '${recA.measurement}', 'x')`,
                   `select log_measurement('${A}', 'weight', 70, 'kg')`, `select set_dose_limit('${A}', 'ingredient', 24, 1, 'mg', 'x', null, 'x')`,
                   `select add_medication('${A}', 'x', 'tablet', 'immediate', 'tablet', '[{"name":"x","strength_mg_per_unit":1}]')`,
                   `select grant_patient_access('${A}', '${U.stranger}', 'viewer')`]) {
    assert.equal((await tryAs(U.viewerA, q)).code, '42501', q);
  }
  assert.equal(Number(await val(U.viewerA, `select count(*) from audit_log where patient_id is not null`)), 0);
});

// ---- carer ----------------------------------------------------------------------------------------
test('carer logs doses and records, but cannot manage access, change the patient, or read the audit log', async () => {
  const d = await val(U.carerA, `select log_dose($1, 1, now(), null, 'taken', null, true)`, [recA.regimen]);
  assert.ok(d.dose_event_id);
  assert.equal(await val(U.carerA, `select logged_by from dose_event where id = $1`, [d.dose_event_id]), U.carerA);
  assert.ok(await val(U.carerA, `select log_measurement($1, 'temperature', 38.2, '°C')`, [A]));
  assert.ok(await val(U.carerA, `insert into encounter (patient_id, occurred_at, reason) values ($1, now(), 'review') returning id`, [A]));
  assert.equal((await tryAs(U.carerA, `update symptom_thread set note = 'worse at night' where id = $1`, [recA.symptom_thread])).affected, 1);
  assert.equal((await tryAs(U.carerA, `select grant_patient_access($1, $2, 'viewer')`, [A, U.stranger])).code, '42501');
  assert.equal((await tryAs(U.carerA, `select revoke_patient_access($1, $2)`, [A, U.viewerA])).code, '42501');
  assert.equal((await tryAs(U.carerA, `update patient set time_zone = 'UTC' where id = $1`, [A])).affected, 0);
  assert.equal(Number(await val(U.carerA, `select count(*) from audit_log where patient_id is not null`)), 0);
  // The only audit rows a carer sees are about their own profile (no patient).
  const own = (await as(U.carerA, `select table_name, row_id from audit_log`)).rows;
  assert.ok(own.length >= 1 && own.every((r) => r.table_name === 'profile' && r.row_id === U.carerA));
  assert.equal(Number(await val(U.carerA, `select count(*) from patient_access where patient_id = $1`, [A])), 1, 'only their own grant');
  // The owner does read the audit log.
  assert.ok(Number(await val(U.ownerA, `select count(*) from audit_log where patient_id = $1`, [A])) > 10);
});

test('access changes: role changes only for existing members, history kept, last owner protected, revoked users lose access', async () => {
  const P = await val(U.ownerA, `select create_patient('UTC')`);
  // An owner can no longer attach an arbitrary account: only an invite the person accepts does that.
  const attach = await tryAs(U.ownerA, `select grant_patient_access($1, $2, 'carer')`, [P, U.stranger]);
  assert.equal(attach.code, 'P0002');
  assert.match(attach.message, /invite/);
  assert.equal(await val(U.stranger, `select has_patient_access($1, 'viewer')`, [P]), false);
  await share(val, U.ownerA, P, U.stranger, 'carer');
  assert.equal(await val(U.stranger, `select has_patient_access($1, 'carer')`, [P]), true);
  await val(U.ownerA, `select grant_patient_access($1, $2, 'viewer')`, [P, U.stranger]); // downgrade = revoke + new grant
  assert.equal(await val(U.stranger, `select has_patient_access($1, 'carer')`, [P]), false);
  assert.equal(Number(await val(U.ownerA, `select count(*) from patient_access where patient_id = $1 and user_id = $2`, [P, U.stranger])), 2);
  await val(U.ownerA, `select revoke_patient_access($1, $2)`, [P, U.stranger]);
  assert.equal(Number(await val(U.stranger, `select count(*) from patient where id = $1`, [P])), 0);
  const last = await tryAs(U.ownerA, `select revoke_patient_access($1, $2)`, [P, U.ownerA]);
  assert.equal(last.ok, false);
  assert.match(last.message, /at least one owner/);
  // patient_access cannot be written directly at all.
  assert.equal((await tryAs(U.ownerA, `insert into patient_access (patient_id, user_id, role) values ($1, $2, 'owner')`, [B, U.ownerA])).code, '42501');
  assert.equal((await tryAs(U.stranger, `insert into patient_access (patient_id, user_id, role) values ($1, $2, 'owner')`, [P, U.stranger])).code, '42501');
});

// ---- append-only and no delete ----------------------------------------------------------------------
test('nobody can UPDATE append-only rows or DELETE any row, through the API or as the service role', async () => {
  for (const t of APPEND_ONLY_TABLES) {
    const r = await tryAs(U.ownerA, `update public.${t} set created_at = created_at where id = $1`, [recA[t]]);
    assert.equal(r.code, '42501', `update ${t}`);
  }
  for (const t of ALL_TABLES) {
    const r = await tryAs(U.ownerA, `delete from public.${t}`);
    assert.equal(r.code, '42501', `delete ${t}`);
  }
  // service_role bypasses RLS on Supabase; the triggers still hold.
  for (const [q, p] of [
    [`update dose_event set units = 99 where id = $1`, [recA.dose_event]],
    [`delete from measurement where id = $1`, [recA.measurement]],
    [`delete from symptom_thread where id = $1`, [recA.symptom_thread]],
    [`update audit_log set actor = null where patient_id = $1`, [A]],
    [`delete from audit_log where patient_id = $1`, [A]],
  ]) {
    await db.exec('set role service_role');
    let err;
    try { await db.query(q, p); } catch (e) { err = e; } finally { await db.exec('reset role'); }
    assert.equal(err?.code, '42501', `service_role: ${q}`);
  }
  // Even the database owner cannot rewrite the audit trail or hard-delete a record.
  for (const q of [`update audit_log set actor = null`, `delete from audit_log`, `truncate audit_log`, `truncate dose_event cascade`,
                   `delete from encounter where id = '${recA.encounter}'`]) {
    await assert.rejects(db.query(q), /append-only|never deleted/, q);
  }
  // A voided row is frozen.
  const m = await val(U.ownerA, `select log_measurement($1, 'weight', 70, 'kg')`, [A]);
  await val(U.ownerA, `select void_record('measurement', $1, 'typo')`, [m]);
  await assert.rejects(db.query(`update measurement set voided_at = null, voided_by = null, void_reason = null where id = $1`, [m]), /voided/);
  assert.equal((await tryAs(U.ownerA, `select void_record('measurement', $1, 'again')`, [m])).ok, false);
  assert.equal((await tryAs(U.ownerA, `select void_record('dose_event', $1, '  ')`, [recA.dose_event])).code, '22023');
  assert.equal((await tryAs(U.ownerA, `select void_record('audit_log', $1, 'x')`, [RANDOM])).code, '22023');
});

// ---- guarded columns ---------------------------------------------------------------------------------
test('server-owned columns cannot be set or changed through direct writes', async () => {
  const insertBad = [
    [`insert into symptom_thread (patient_id, title, created_by) values ($1, 'x', '${U.carerA}')`, 'created_by'],
    [`insert into symptom_thread (patient_id, title, created_at) values ($1, 'x', now() - interval '1 year')`, 'created_at'],
    [`insert into symptom_thread (patient_id, title, voided_at, voided_by, void_reason) values ($1, 'x', now(), '${U.ownerA}', 'x')`, 'voided'],
  ];
  insertBad.push([`insert into symptom_thread (id, patient_id, title) values (gen_random_uuid(), $1, 'x')`, 'id']);
  insertBad.push([`insert into record_link (id, patient_id, from_table, from_id, to_table, to_id) values ('${RANDOM}', $1, 'measurement', '${recA.measurement}', 'episode', '${recA.episode}')`, 'id']);
  for (const [q, what] of insertBad) {
    assert.equal((await tryAs(U.ownerA, q, [A])).code, '42501', what);
  }
  const updateBad = [
    `update symptom_thread set patient_id = '${A2}' where id = $1`,
    `update symptom_thread set created_by = '${U.carerA}' where id = $1`,
    `update symptom_thread set created_at = now() - interval '1 day' where id = $1`,
    `update symptom_thread set voided_at = now(), voided_by = '${U.ownerA}', void_reason = 'x' where id = $1`,
    `update symptom_thread set id = gen_random_uuid() where id = $1`,
  ];
  for (const q of updateBad) {
    assert.equal((await tryAs(U.ownerA, q, [recA.symptom_thread])).code, '42501', q);
  }
  // Medication tables and dose events: no direct writes at all, so check_result etc. are server-set.
  assert.equal((await tryAs(U.ownerA, `insert into dose_event (patient_id, regimen_id, taken_at, time_zone, units, status, logged_by, check_result)
                                       values ($1, $2, now(), 'UTC', 1, 'taken', $3, '{"within_recorded_limits":true}')`, [A, recA.regimen, U.ownerA])).code, '42501');
  assert.equal((await tryAs(U.ownerA, `update dose_event set check_result = '{}' where id = $1`, [recA.dose_event])).code, '42501');
  assert.equal((await tryAs(U.ownerA, `update dose_limit set max_amount = 1e9 where id = $1`, [recA.dose_limit])).code, '42501');
  assert.equal((await tryAs(U.ownerA, `insert into regimen (patient_id, medication_id, lineage_id, kind, units_per_dose) values ($1, $2, gen_random_uuid(), 'as_needed', 1)`, [A, recA.medication])).code, '42501');
  assert.equal((await tryAs(U.ownerA, `update patient set created_by = $2 where id = $1`, [A, U.stranger])).code, '42501');
  assert.equal((await tryAs(U.ownerA, `insert into profile (id, display_name) values ($1, 'impostor')`, [U.stranger])).code, '42501');
  // Ordinary columns of editable records can be changed by the owner.
  assert.equal((await tryAs(U.ownerA, `update symptom_thread set status = 'resolved', resolved_at = now() where id = $1`, [recA.symptom_thread])).affected, 1);
});

test('CHECK constraints reject out-of-range values', async () => {
  const bad = [
    [`insert into symptom_entry (patient_id, thread_id, recorded_at, severity) values ($1, '${recA.symptom_thread}', now(), 11)`],
    [`insert into measurement (patient_id, kind, value, unit, measured_at) values ($1, 'oxygen_saturation', 101, '%', now())`],
    [`insert into measurement (patient_id, kind, value, unit, measured_at) values ($1, 'temperature', 385, '°C', now())`],
    [`insert into measurement (patient_id, kind, value, unit, measured_at) values ($1, 'weight', 'NaN', 'kg', now())`],
    [`insert into condition (patient_id, name, coding) values ($1, 'x', '{"code":"1"}')`],
    [`insert into condition (patient_id, name, clinical_status) values ($1, 'x', 'cured')`],
    [`insert into hospital_stay (patient_id, admitted_at, discharged_at) values ($1, now(), now() - interval '1 day')`],
    [`insert into record_link (patient_id, from_table, from_id, to_table, to_id) values ($1, 'audit_log', gen_random_uuid(), 'measurement', gen_random_uuid())`],
    [`insert into document (patient_id, kind, storage_path) values ($1, 'letter', '../other/secret.pdf')`],
    [`insert into measurement (patient_id, kind, value, unit, measured_at, source) values ($1, 'weight', 70, 'kg', now(), 'guess')`],
  ];
  for (const [q] of bad) {
    assert.equal((await tryAs(U.ownerA, q, [A])).code, '23514', q);
  }
  assert.equal((await tryAs(U.ownerA, `select create_patient('UTC+10')`)).code, '22023');
  assert.equal((await tryAs(U.ownerA, `select log_measurement($1, 'weight', 70, 'kg', now() + interval '1 hour')`, [A])).code, 'MW001');
});
