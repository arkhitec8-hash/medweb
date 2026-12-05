// export_patient_data and erase_patient, and the attacks on each. erase_patient is the only path
// past the delete protection; these tests try the others.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { seedPatient, share, RECORD_TABLES } from './fixtures.mjs';

const U = { owner: id(1), carer: id(2), viewer: id(3), stranger: id(4), otherOwner: id(5) };
const RANDOM = '7f0d2c1e-5b8a-4c3d-9e2f-0a1b2c3d4e5f';
let db, as, tryAs, val, sql;
let P, Q, rec, recQ;

before(async () => {
  db = await boot({ users: Object.values(U) });
  ({ as, tryAs, val, sql } = actor(db));
  P = await val(U.owner, `select create_patient('UTC')`);
  await share(val, U.owner, P, U.carer, 'carer');
  await share(val, U.owner, P, U.viewer, 'viewer');
  rec = await seedPatient(val, U.owner, P);
  await val(U.carer, `select void_record('measurement', $1, 'thermometer fault')`, [rec.measurement]);
  await val(U.owner, `select create_patient_invite($1, 'viewer')`, [P]); // an open invite
  Q = await val(U.otherOwner, `select create_patient('UTC')`); // must survive P's erasure untouched
  recQ = await seedPatient(val, U.otherOwner, Q);
});

const asService = async (q, p) => {
  await db.exec('set role service_role');
  try { return await db.query(q, p); } finally { await db.exec('reset role'); }
};
const patientRowCounts = async (pid) => {
  const out = {};
  for (const t of [...RECORD_TABLES, 'patient_access', 'patient_invite', 'audit_log']) {
    out[t] = (await sql(`select count(*)::int n from public.${t} where patient_id = $1`, [pid])).rows[0].n;
  }
  out.patient = (await sql(`select count(*)::int n from patient where id = $1`, [pid])).rows[0].n;
  return out;
};

test('export: the owner gets everything, voided rows and audit log included, and the export is audited', async () => {
  const ex = await val(U.owner, `select export_patient_data($1)`, [P]);
  assert.equal(ex.format, 'medweb-export');
  assert.equal(ex.patient.id, P);
  for (const t of RECORD_TABLES) assert.ok(ex.records[t].length >= 1, `export has ${t}`);
  const m = ex.records.measurement.find((r) => r.id === rec.measurement);
  assert.equal(m.void_reason, 'thermometer fault', 'voided rows are included');
  assert.ok(ex.audit_log.length > 30);
  assert.equal(ex.access.length, 3);
  assert.ok(ex.invites.length >= 3);
  assert.ok(ex.invites.every((i) => !('code_hash' in i)), 'no invite secrets');
  // Nothing of another patient.
  assert.ok(!JSON.stringify(ex).includes(Q));
  const logged = (await sql(`select actor from audit_log where patient_id = $1 and action = 'export'`, [P])).rows;
  assert.deepEqual(logged, [{ actor: U.owner }]);
});

test('export: carers and viewers are refused; strangers get the same answer as for a random id', async () => {
  assert.equal((await tryAs(U.carer, `select export_patient_data($1)`, [P])).code, '42501');
  assert.equal((await tryAs(U.viewer, `select export_patient_data($1)`, [P])).code, '42501');
  const real = await tryAs(U.stranger, `select export_patient_data($1)`, [P]);
  const fake = await tryAs(U.stranger, `select export_patient_data($1)`, [RANDOM]);
  assert.deepEqual([real.code, real.message], [fake.code, fake.message]);
  assert.equal((await tryAs(null, `select export_patient_data($1)`, [P])).code, '42501');
});

test('erase: refused for carers, viewers, strangers, anon, and without the exact confirmation', async () => {
  assert.equal((await tryAs(U.carer, `select erase_patient($1, $2)`, [P, P])).code, '42501');
  assert.equal((await tryAs(U.viewer, `select erase_patient($1, $2)`, [P, P])).code, '42501');
  const real = await tryAs(U.stranger, `select erase_patient($1, $2)`, [P, P]);
  const fake = await tryAs(U.stranger, `select erase_patient($1, $2)`, [RANDOM, RANDOM]);
  assert.equal(real.code, 'P0002');
  assert.deepEqual([real.code, real.message], [fake.code, fake.message]);
  assert.equal((await tryAs(null, `select erase_patient($1, $2)`, [P, P])).code, '42501');
  for (const conf of [null, '', 'yes', P.toUpperCase(), ` ${P}`, Q]) {
    assert.equal((await tryAs(U.owner, `select erase_patient($1, $2)`, [P, conf])).code, '22023', String(conf));
  }
  const counts = await patientRowCounts(P);
  assert.equal(counts.patient, 1);
  assert.ok(Object.values(counts).every((n) => n >= 1), 'nothing was removed by the refused attempts');
});

test('the delete protection has no other way round: service role, private schema, internal helpers', async () => {
  // The service role bypasses RLS but not the triggers.
  for (const q of [`delete from measurement where patient_id = $1`, `delete from audit_log where patient_id = $1`,
                   `delete from patient_access where patient_id = $1`, `delete from patient where id = $1`]) {
    await assert.rejects(asService(q, [P]), (e) => e.code === '42501', q);
  }
  // Registering an erasure by hand is impossible for every API role.
  for (const q of [`insert into medweb_private.erasure values ('${P}', pg_current_xact_id())`,
                   `select * from medweb_private.patient_erasure`]) {
    await assert.rejects(asService(q), (e) => e.code === '42501', `service_role: ${q}`);
    assert.equal((await tryAs(U.owner, q)).code, '42501', `owner: ${q}`);
  }
  // Internal helpers are not callable by clients.
  assert.equal((await tryAs(U.owner, `select public._erasure_active($1)`, [P])).code, '42501');
  // Truncate stays blocked for everyone, including the database owner.
  await assert.rejects(sql(`truncate audit_log`), /append-only/);
  // A registration from another transaction authorises nothing.
  await sql(`insert into medweb_private.erasure values ($1, '1'::xid8)`, [P]);
  await assert.rejects(sql(`delete from measurement where patient_id = $1`, [P]), /never deleted/);
  await sql(`delete from medweb_private.erasure where patient_id = $1`, [P]);
});

test('erase: the owner removes every row of the patient in one go, leaving only a tombstone', async () => {
  const before = await patientRowCounts(Q);
  const res = await val(U.owner, `select erase_patient($1, $2)`, [P, P]);
  assert.equal(res.patient_id, P);
  const after = await patientRowCounts(P);
  assert.ok(Object.values(after).every((n) => n === 0), JSON.stringify(after));
  // Audit rows of every kind for the patient are gone, as are access rows and invites.
  assert.equal((await sql(`select count(*)::int n from audit_log where patient_id = $1 or row_id = $1`, [P])).rows[0].n, 0);
  // The tombstone: id, when, who. Nothing else.
  const tomb = (await sql(`select * from medweb_private.patient_erasure where patient_id = $1`, [P])).rows;
  assert.equal(tomb.length, 1);
  assert.deepEqual(Object.keys(tomb[0]).sort(), ['erased_at', 'erased_by', 'patient_id']);
  assert.equal(tomb[0].erased_by, U.owner);
  assert.equal((await sql(`select count(*)::int n from medweb_private.erasure`)).rows[0].n, 0, 'no registration left behind');
  // The other patient is untouched; former members lose everything.
  assert.deepEqual(await patientRowCounts(Q), before);
  for (const uid of [U.owner, U.carer, U.viewer]) {
    assert.equal(Number(await val(uid, `select count(*) from record_index`)), 0);
    assert.equal((await tryAs(uid, `select * from patient_timeline($1)`, [P])).code, 'P0002');
  }
  // Profiles (people, not health data) remain.
  assert.equal((await sql(`select count(*)::int n from profile where id = $1`, [U.carer])).rows[0].n, 1);
});

test('erase is atomic: a failure part-way leaves everything in place', async () => {
  const R = await val(U.owner, `select create_patient('UTC')`);
  await seedPatient(val, U.owner, R);
  const before = await patientRowCounts(R);
  // Make the last step fail (tombstone already present), so the whole call must roll back.
  await sql(`create function pg_temp.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`);
  await sql(`create trigger boom before insert on medweb_private.patient_erasure for each row execute function pg_temp.boom()`);
  try {
    assert.equal((await tryAs(U.owner, `select erase_patient($1, $2)`, [R, R])).ok, false);
  } finally {
    await sql(`drop trigger boom on medweb_private.patient_erasure`);
  }
  assert.deepEqual(await patientRowCounts(R), before);
  assert.equal((await sql(`select count(*)::int n from medweb_private.erasure`)).rows[0].n, 0);
});
