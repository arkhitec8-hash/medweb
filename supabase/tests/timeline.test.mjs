// patient_timeline and thread_story: every record type, date order, voided records left out.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { seedPatient, share, RECORD_TABLES } from './fixtures.mjs';

const OWNER = id(1);
const VIEWER = id(2);
let db, as, val;
let P, rec;

before(async () => {
  db = await boot({ users: [OWNER, VIEWER] });
  ({ as, val } = actor(db));
  P = await val(OWNER, `select create_patient('Australia/Sydney')`);
  await share(val, OWNER, P, VIEWER, 'viewer');
  rec = await seedPatient(val, OWNER, P);
});

test('patient_timeline returns every record type, in time order, as uniform rows', async () => {
  const rows = (await as(VIEWER, `select * from patient_timeline($1)`, [P])).rows;
  const kinds = new Set(rows.map((r) => r.kind));
  // medication_ingredient appears inside its medication's summary; record_link is a relation.
  for (const t of RECORD_TABLES.filter((x) => !['medication_ingredient', 'record_link'].includes(x))) {
    assert.ok(kinds.has(t), `timeline includes ${t}`);
  }
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].at <= rows[i].at, 'ascending time');
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['at', 'id', 'kind', 'summary']);
    assert.ok(!('patient_id' in r.summary) && !('created_by' in r.summary), 'summary carries no ids of people');
  }
  const med = rows.find((r) => r.kind === 'medication');
  assert.deepEqual(med.summary.ingredients, [{ ingredient: 'paracetamol', strength_mg_per_unit: 500 }]);
});

test('patient_timeline filters by [from, to) and leaves out voided records', async () => {
  // Fixture times are relative to when they were seeded; half-hour margins keep the edges clear.
  const from = new Date(Date.now() - 110.5 * 3600_000).toISOString();
  const to = new Date(Date.now() - 100.5 * 3600_000).toISOString();
  const rows = (await as(OWNER, `select kind, id from patient_timeline($1, $2, $3)`, [P, from, to])).rows;
  assert.deepEqual(rows.map((r) => r.kind), ['episode', 'symptom_entry', 'measurement']);
  await val(OWNER, `select void_record('measurement', $1, 'thermometer fault')`, [rec.measurement]);
  const after = (await as(OWNER, `select kind from patient_timeline($1, $2, $3)`, [P, from, to])).rows;
  assert.deepEqual(after.map((r) => r.kind), ['episode', 'symptom_entry']);
  // The replacement reading is a new row.
  await val(OWNER, `select log_measurement($1, 'temperature', 39.0, '°C', $2::timestamptz, null, $3)`, [P, new Date(Date.now() - 108 * 3600_000).toISOString(), rec.episode]);
  assert.equal((await as(OWNER, `select kind from patient_timeline($1, $2, $3)`, [P, from, to])).rows.length, 3);
});

test('thread_story gathers the thread, its entries, episodes, explanations and linked records in order', async () => {
  // An explanation's status changes by a new row that supersedes it; both stay in the story.
  await as(OWNER, `insert into explanation (patient_id, thread_id, text, stated_on, status, supersedes_id)
                   values ($1, $2, 'Line infection confirmed by cultures.', current_date - 1, 'confirmed', $3)`,
           [P, rec.symptom_thread, rec.explanation]);
  const rows = (await as(VIEWER, `select * from thread_story($1)`, [rec.symptom_thread])).rows;
  const kinds = rows.map((r) => r.kind);
  for (const k of ['symptom_thread', 'symptom_entry', 'episode', 'explanation', 'condition', 'encounter', 'practitioner',
                   'hospital_stay', 'measurement', 'procedure']) {
    assert.ok(kinds.includes(k), `story includes ${k}`);
  }
  assert.equal(kinds.filter((k) => k === 'explanation').length, 2);
  assert.ok(rows.find((r) => r.kind === 'procedure').id === rec.procedure, 'linked through record_link');
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].at <= rows[i].at, 'ascending time');
  assert.ok(!kinds.includes('dose_event'), 'unlinked records are not in the story');
});

test('explanations are never overwritten', async () => {
  const upd = await actor(db).tryAs(OWNER, `update explanation set status = 'ruled_out' where id = $1`, [rec.explanation]);
  assert.equal(upd.code, '42501');
});

test('timeline rows carry their record links in summary.links, both directions', async () => {
  const rows = (await as(OWNER, `select * from patient_timeline($1)`, [P])).rows;
  for (const r of rows) assert.ok(Array.isArray(r.summary.links), `${r.kind} has links`);
  const ep = rows.find((r) => r.id === rec.episode);
  const pr = rows.find((r) => r.id === rec.procedure);
  assert.deepEqual(ep.summary.links, [{ link_id: rec.record_link, relation: 'during', direction: 'to', table: 'procedure', id: rec.procedure }]);
  assert.deepEqual(pr.summary.links, [{ link_id: rec.record_link, relation: 'during', direction: 'from', table: 'episode', id: rec.episode }]);
  assert.deepEqual(rows.find((r) => r.kind === 'allergy').summary.links, []);
  // A voided link disappears from both ends.
  await val(OWNER, `select void_record('record_link', $1, 'linked by mistake')`, [rec.record_link]);
  const again = (await as(OWNER, `select * from patient_timeline($1)`, [P])).rows;
  assert.deepEqual(again.find((r) => r.id === rec.episode).summary.links, []);
});
