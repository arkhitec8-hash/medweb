// Audit tests: every user-editable table writes audit rows on insert, update and void, with the
// actor, the patient and before/after images.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { seedPatient, share, RECORD_TABLES, EDITABLE_TABLES, NOTE_COLUMN } from './fixtures.mjs';

const OWNER = id(1);
const CARER = id(2);
let db, as, val, sql;
let P, rec;

const VOIDABLE = RECORD_TABLES.filter((t) => t !== 'medication_ingredient'); // voided with its medication

before(async () => {
  db = await boot({ users: [OWNER, CARER] });
  ({ as, val, sql } = actor(db));
  P = await val(OWNER, `select create_patient('UTC')`);
  await share(val, OWNER, P, CARER, 'carer');
  rec = await seedPatient(val, CARER, P); // written by the carer, so actor <> owner
});

const auditRows = (table, rowId) =>
  sql(`select action, actor, patient_id, before, after from audit_log where table_name = $1 and row_id = $2 order by id`, [table, rowId]).then((r) => r.rows);

test('every table except the audit log itself carries the audit trigger', async () => {
  const missing = (await sql(`
    select c.relname from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'audit_log'
       and not exists (select 1 from pg_trigger t where t.tgrelid = c.oid and t.tgname = 'audit' and not t.tgisinternal)`)).rows;
  assert.deepEqual(missing, []);
});

test('insert: one audit row per created record, with actor, patient and the new row', async () => {
  for (const t of RECORD_TABLES) {
    const rows = await auditRows(t, rec[t]);
    assert.ok(rows.length >= 1, `${t} has audit rows`);
    assert.equal(rows[0].action, 'insert', t);
    assert.equal(rows[0].actor, CARER, t);
    assert.equal(rows[0].patient_id, P, t);
    assert.equal(rows[0].before, null, t);
    assert.equal(rows[0].after.id, rec[t], t);
  }
  const pa = (await sql(`select action, actor from audit_log where table_name = 'patient_access' and patient_id = $1 order by id`, [P])).rows;
  assert.deepEqual(pa.map((r) => r.action), ['insert', 'insert']);
  assert.equal((await sql(`select count(*)::int n from audit_log where table_name = 'patient' and row_id = $1 and action = 'insert'`, [P])).rows[0].n, 1);
});

test('update: editable records keep before and after images', async () => {
  for (const t of EDITABLE_TABLES) {
    const r = await as(CARER, `update public.${t} set ${NOTE_COLUMN[t]} = 'changed by carer' where id = $1`, [rec[t]]);
    assert.equal(r.affectedRows, 1, t);
    const rows = await auditRows(t, rec[t]);
    const last = rows.at(-1);
    assert.equal(last.action, 'update', t);
    assert.equal(last.actor, CARER, t);
    assert.equal(last.before.note ?? null, null, t);
    assert.equal(last.after.note, 'changed by carer', t);
  }
  // Updates made by approved actions are audited too.
  await val(OWNER, `select stop_regimen($1, 'course finished')`, [rec.regimen]);
  assert.equal((await auditRows('regimen', rec.regimen)).at(-1).action, 'update');
  await val(OWNER, `select set_dose_limit($1, 'ingredient', 24, 3000, 'mg', 'paracetamol', null, 'Dr Placeholder')`, [P]);
  const lim = (await auditRows('dose_limit', rec.dose_limit)).at(-1);
  assert.equal(lim.action, 'update');
  assert.equal(lim.before.superseded_by_id, null);
  assert.ok(lim.after.superseded_by_id);
  await as(OWNER, `update patient set time_zone = 'Australia/Sydney' where id = $1`, [P]);
  const pt = (await sql(`select before, after from audit_log where table_name = 'patient' and row_id = $1 and action = 'update'`, [P])).rows[0];
  assert.deepEqual([pt.before.time_zone, pt.after.time_zone], ['UTC', 'Australia/Sydney']);
  await val(OWNER, `select revoke_patient_access($1, $2)`, [P, CARER]);
  assert.ok((await sql(`select 1 from audit_log where table_name = 'patient_access' and patient_id = $1 and action = 'update'`, [P])).rows.length);
  await share(val, OWNER, P, CARER, 'carer');
  // The profile row was created with the auth user; the person then names themselves.
  await as(OWNER, `update profile set display_name = 'Owner' where id = $1`, [OWNER]);
  await as(OWNER, `update profile set display_name = 'Owner renamed' where id = $1`, [OWNER]);
  // insert (automatic, at sign-up), then the two renames
  assert.deepEqual((await auditRows('profile', OWNER)).map((r) => r.action), ['insert', 'update', 'update']);
});

test('void: every voidable record type gets a void audit row with the reason', async () => {
  // Void the dependent records first is not required: voiding never cascades.
  for (const t of VOIDABLE) {
    await val(CARER, `select void_record($1, $2, $3)`, [t, rec[t], `void test ${t}`]);
    const last = (await auditRows(t, rec[t])).at(-1);
    assert.equal(last.action, 'void', t);
    assert.equal(last.actor, CARER, t);
    assert.equal(last.before.voided_at, null, t);
    assert.equal(last.after.void_reason, `void test ${t}`, t);
  }
  // Voided records drop out of the timeline but stay in the audit trail.
  const ids = new Set((await as(OWNER, `select id from patient_timeline($1)`, [P])).rows.map((r) => r.id));
  for (const t of VOIDABLE) assert.ok(!ids.has(rec[t]), `voided ${t} left the timeline`);
  assert.ok(ids.size >= 1, 'records created after the voids (the replacement dose limit) remain');
});

test('the audit log is readable by the owner only', async () => {
  assert.ok(Number(await val(OWNER, `select count(*) from audit_log where patient_id = $1`, [P])) > 40);
  assert.equal(Number(await val(CARER, `select count(*) from audit_log where patient_id = $1`, [P])), 0);
});
