// Round 3: scheduled slots on dose events, the record actions the app uses, and load_dose_inputs.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { seedPatient, share } from './fixtures.mjs';
import { seedCheckInput } from './vector-seed.mjs';

const U = { owner: id(1), carer: id(2), viewer: id(3), stranger: id(4), ownerB: id(5) };
const RANDOM = '7f0d2c1e-5b8a-4c3d-9e2f-0a1b2c3d4e5f';
const H = 3600_000;
let db, as, tryAs, val, sql;
let P, B, recB;

before(async () => {
  db = await boot({ users: Object.values(U) });
  ({ as, tryAs, val, sql } = actor(db));
  P = await val(U.owner, `select create_patient('Australia/Sydney')`);
  await share(val, U.owner, P, U.carer, 'carer');
  await share(val, U.owner, P, U.viewer, 'viewer');
  B = await val(U.ownerB, `select create_patient('UTC')`);
  recB = await seedPatient(val, U.ownerB, B);
});

// A scheduled regimen at 08:00 and 20:00 Sydney time, plus an as-needed one.
async function scheduled() {
  const m = await val(U.owner, `select add_medication($1, 'Paracetamol 500', 'tablet', 'immediate', 'tablet', '[{"name":"paracetamol","strength_mg_per_unit":500}]')`, [P]);
  const r = await val(U.owner, `select start_regimen($1, '{"kind":"scheduled","schedule_times":["08:00","20:00"],"units_per_dose":2}')`, [m]);
  return { m, r };
}
// The most recent past 08:00 in Sydney, as {date, instant}.
async function lastEight() {
  const row = (await sql(`select d::text as date, ((d + time '08:00') at time zone 'Australia/Sydney') as at
                            from (select case when (now() at time zone 'Australia/Sydney')::time >= time '08:05'
                                              then (now() at time zone 'Australia/Sydney')::date
                                              else (now() at time zone 'Australia/Sydney')::date - 1 end as d) x`)).rows[0];
  return { date: row.date, at: new Date(row.at).toISOString() };
}
const logSlot = (uid, r, at, date, time, status = 'taken') =>
  tryAs(uid, `select log_dose(p_regimen_id => $1, p_units => 2, p_taken_at => $2::timestamptz, p_status => $3,
                              p_acknowledge_over_limit => true, p_scheduled_date => $4::date, p_scheduled_time => $5::time)`,
        [r, at, status, date, time]);

// ---- 1. scheduled slots ----------------------------------------------------------------------------
test('slot: stored with the dose, one per chain per slot, freed by voiding, no effect on the check', async () => {
  const { r } = await scheduled();
  const slot = await lastEight();
  const preview = await val(U.carer, `select check_dose($1, 2, $2::timestamptz)`, [r, slot.at]);
  const first = await logSlot(U.carer, r, slot.at, slot.date, '08:00');
  assert.ok(first.ok, first.message);
  const ev = first.rows[0].log_dose;
  // The check stored with the dose is exactly the check without a slot.
  assert.deepEqual(ev.check, preview);
  const row = (await sql(`select scheduled_local_date::text d, to_char(scheduled_time, 'HH24:MI') t from dose_event where id = $1`, [ev.dose_event_id])).rows[0];
  assert.deepEqual(row, { d: slot.date, t: '08:00' });
  // A second event for the same slot, taken or skipped, is refused with its own code.
  const again = await logSlot(U.carer, r, new Date(Date.parse(slot.at) + 5 * 60_000).toISOString(), slot.date, '08:00', 'skipped');
  assert.equal(again.code, 'MW004');
  assert.match(again.message, /slot_already_logged/);
  // Also on the changed regimen (same chain).
  const r2 = await val(U.owner, `select change_regimen($1, '{"units_per_dose": 1}')`, [r]);
  assert.equal((await logSlot(U.carer, r2, slot.at, slot.date, '08:00')).code, 'MW004');
  // Voiding the first frees the slot.
  await val(U.carer, `select void_record('dose_event', $1, 'logged twice by mistake')`, [ev.dose_event_id]);
  assert.ok((await logSlot(U.carer, r2, slot.at, slot.date, '08:00')).ok);
});

test('slot: validated against the regimen schedule and the dose time', async () => {
  const { r, m } = await scheduled();
  const slot = await lastEight();
  assert.equal((await logSlot(U.carer, r, slot.at, slot.date, '09:00')).code, 'MW005'); // not a schedule time
  const far = new Date(Date.parse(slot.at) - 3 * 24 * H).toISOString().slice(0, 10);
  assert.equal((await logSlot(U.carer, r, slot.at, far, '08:00')).code, 'MW005'); // > 24 h from the dose
  const half = await tryAs(U.carer, `select log_dose(p_regimen_id => $1, p_units => 2, p_scheduled_date => $2::date)`, [r, slot.date]);
  assert.equal(half.code, '22023');
  const prn = await val(U.owner, `select start_regimen($1, '{"kind":"as_needed","as_needed_reason":"pain","units_per_dose":1}')`, [m]);
  assert.equal((await logSlot(U.carer, prn, slot.at, slot.date, '08:00')).code, 'MW005');
  // Calls without the new parameters behave as before (positional and named).
  assert.ok((await tryAs(U.carer, `select log_dose($1, 1, null, null, 'taken', null, true)`, [prn])).ok);
  assert.ok((await tryAs(U.carer, `select log_dose(p_regimen_id => $1, p_units => 1, p_acknowledge_over_limit => true)`, [prn])).ok);
  assert.equal(Number((await sql(`select count(*) n from pg_proc where proname = 'log_dose'`)).rows[0].n), 1, 'one log_dose, no ambiguous overload');
  // Viewers cannot log; the slot columns cannot be written directly by anyone through the API.
  assert.equal((await logSlot(U.viewer, r, slot.at, slot.date, '20:00')).code, '42501');
  assert.equal((await tryAs(U.owner, `update dose_event set scheduled_time = '20:00' where regimen_id = $1`, [r])).code, '42501');
  // The database itself refuses a second event per slot even outside log_dose.
  const ev = (await sql(`select * from dose_event where slot_chain_id is not null limit 1`)).rows[0];
  await assert.rejects(sql(`insert into dose_event (patient_id, regimen_id, taken_at, time_zone, units, status, logged_by, created_by,
                              scheduled_local_date, scheduled_time, slot_chain_id)
                            values ($1, $2, now(), 'UTC', 1, 'skipped', $3, $3, $4, $5, $6)`,
    [ev.patient_id, ev.regimen_id, U.owner, ev.scheduled_local_date, ev.scheduled_time, ev.slot_chain_id]), /dose_event_slot_uq/);
});

// ---- 2. record actions ------------------------------------------------------------------------------
test('symptom thread, explanation (practitioner found or created by name), episode start and end', async () => {
  const th = await val(U.carer, `select create_symptom_thread($1, 'Recurring fever', 'whole body', now() - interval '30 days')`, [P]);
  const e1 = await val(U.carer, `select add_explanation($1, 'Possibly line infection', p_practitioner_name => '  Dr Placeholder ')`, [th]);
  const e2 = await val(U.carer, `select add_explanation($1, 'Line infection confirmed', 'confirmed', p_practitioner_name => 'dr placeholder', p_supersedes_id => $2)`, [th, e1]);
  const prs = (await sql(`select id, name from practitioner where patient_id = $1`, [P])).rows;
  assert.equal(prs.length, 1, 'found by name, not duplicated');
  assert.equal(prs[0].name, 'Dr Placeholder');
  const ex = (await sql(`select practitioner_id, stated_on, created_by, supersedes_id from explanation where id = $1`, [e2])).rows[0];
  assert.equal(ex.practitioner_id, prs[0].id);
  assert.equal(ex.created_by, U.carer);
  assert.equal(ex.supersedes_id, e1);
  // Practitioner by id from another patient: same answer as a random id. Both id and name: refused.
  const real = await tryAs(U.carer, `select add_explanation($1, 'x', p_practitioner_id => $2)`, [th, recB.practitioner]);
  const fake = await tryAs(U.carer, `select add_explanation($1, 'x', p_practitioner_id => $2)`, [th, RANDOM]);
  assert.deepEqual([real.code, real.message], [fake.code, fake.message]);
  assert.equal((await tryAs(U.carer, `select add_explanation($1, 'x', p_practitioner_id => $2, p_practitioner_name => 'Dr Y')`, [th, prs[0].id])).code, '22023');
  // Episodes.
  const ep = await val(U.carer, `select start_episode($1, now() - interval '3 hours', 'rigors')`, [th]);
  assert.equal((await tryAs(U.carer, `select end_episode($1, now() - interval '4 hours')`, [ep])).code, '22023'); // before start
  await val(U.carer, `select end_episode($1, null, 39.4, '°C', 'paracetamol, cultures taken')`, [ep]);
  const row = (await sql(`select ended_at is not null ended, peak_value, what_was_done from episode where id = $1`, [ep])).rows[0];
  assert.deepEqual([row.ended, Number(row.peak_value), row.what_was_done], [true, 39.4, 'paracetamol, cultures taken']);
  assert.equal((await tryAs(U.carer, `select end_episode($1)`, [ep])).code, '22023'); // already ended
  assert.equal((await tryAs(U.carer, `select start_episode($1, now() + interval '1 hour')`, [th])).code, 'MW001');
  // The story shows it all.
  const kinds = (await as(U.viewer, `select kind from thread_story($1)`, [th])).rows.map((r) => r.kind);
  for (const k of ['symptom_thread', 'explanation', 'practitioner', 'episode']) assert.ok(kinds.includes(k), k);
});

test('add X and link it to a thread in one transaction, for every record type', async () => {
  const th = await val(U.carer, `select create_symptom_thread($1, 'Pleural effusion')`, [P]);
  const calls = {
    encounter: [`select add_encounter($1, now() - interval '1 day', 'clinic_visit', 'review', 'Drain again if it recurs', p_practitioner_name => 'Dr Placeholder', p_symptom_thread_id => $2)`],
    procedure: [`select add_procedure($1, 'pleural drainage', now() - interval '1 day', 'chest', 'right', 1200, 'mL', p_symptom_thread_id => $2, p_link_relation => 'treated_with')`],
    treatment_cycle: [`select add_treatment_cycle($1, 'Example protocol', current_date - 7, 2, p_symptom_thread_id => $2)`],
    hospital_stay: [`select add_hospital_stay($1, now() - interval '5 days', now() - interval '3 days', 'General Hospital', p_symptom_thread_id => $2)`],
    test_result: [`select add_test_result($1, 'Pleural fluid protein', now() - interval '1 day', 42, null, 'g/L', p_symptom_thread_id => $2)`],
  };
  for (const [table, [q]] of Object.entries(calls)) {
    const newId = await val(U.carer, q, [P, th]);
    const link = (await sql(`select from_table, to_table, to_id, relation from record_link where from_id = $1`, [newId])).rows;
    assert.equal(link.length, 1, table);
    assert.equal(link[0].from_table, table);
    assert.equal(link[0].to_id, th);
    // Without a thread: no link.
    const lone = await val(U.carer, q.replace(/, p_symptom_thread_id => \$2.*\)$/, ')'), [P]);
    assert.equal((await sql(`select count(*)::int n from record_link where from_id = $1`, [lone])).rows[0].n, 0, `${table} without thread`);
  }
  // Atomic: a thread of another patient makes the whole call fail, leaving no encounter behind.
  const before = (await sql(`select count(*)::int n from encounter where patient_id = $1`, [P])).rows[0].n;
  const bad = await tryAs(U.carer, calls.encounter[0], [P, recB.symptom_thread]);
  const badFake = await tryAs(U.carer, calls.encounter[0], [P, RANDOM]);
  assert.deepEqual([bad.code, bad.message], [badFake.code, badFake.message]);
  assert.equal(bad.code, 'P0002');
  assert.equal((await sql(`select count(*)::int n from encounter where patient_id = $1`, [P])).rows[0].n, before);
  // Other-patient ids in reference columns fail like random ids.
  const hs = await tryAs(U.carer, `select add_procedure($1, 'x', now(), p_hospital_stay_id => $2)`, [P, recB.hospital_stay]);
  const hsFake = await tryAs(U.carer, `select add_procedure($1, 'x', now(), p_hospital_stay_id => $2)`, [P, RANDOM]);
  assert.deepEqual([hs.code, hs.message], [hsFake.code, hsFake.message]);
});

test('link and unlink records; unlinking voids the link', async () => {
  const th = await val(U.carer, `select create_symptom_thread($1, 'Cough')`, [P]);
  const m = await val(U.carer, `select log_measurement($1, 'temperature', 38.4, '°C')`, [P]);
  const link = await val(U.carer, `select link_records('measurement', $1, 'symptom_thread', $2, 'during')`, [m, th]);
  assert.equal((await as(U.viewer, `select summary from patient_timeline($1) where id = $2`, [P, m])).rows[0].summary.links.length, 1);
  await val(U.carer, `select unlink_records($1)`, [link]);
  const row = (await sql(`select void_reason from record_link where id = $1`, [link])).rows[0];
  assert.equal(row.void_reason, 'unlinked');
  assert.equal((await as(U.viewer, `select summary from patient_timeline($1) where id = $2`, [P, m])).rows[0].summary.links.length, 0);
  // Cross-patient and unknown targets look the same; bad table names are refused up front.
  const real = await tryAs(U.carer, `select link_records('measurement', $1, 'symptom_thread', $2)`, [m, recB.symptom_thread]);
  const fake = await tryAs(U.carer, `select link_records('measurement', $1, 'symptom_thread', $2)`, [m, RANDOM]);
  assert.deepEqual([real.code, real.message], [fake.code, fake.message]);
  const fromB = await tryAs(U.carer, `select link_records('measurement', $1, 'symptom_thread', $2)`, [recB.measurement, th]);
  const fromRandom = await tryAs(U.carer, `select link_records('measurement', $1, 'symptom_thread', $2)`, [RANDOM, th]);
  assert.deepEqual([fromB.code, fromB.message], [fromRandom.code, fromRandom.message]);
  assert.equal((await tryAs(U.carer, `select link_records('audit_log', $1, 'symptom_thread', $2)`, [m, th])).code, '22023');
  assert.equal((await tryAs(U.carer, `select unlink_records($1)`, [recB.record_link])).code, 'P0002');
});

test('viewers, strangers and anon cannot use any of the new write actions', async () => {
  const th = await val(U.owner, `select create_symptom_thread($1, 'Fatigue')`, [P]);
  const ep = await val(U.owner, `select start_episode($1)`, [th]);
  const m = await val(U.owner, `select log_measurement($1, 'weight', 70, 'kg')`, [P]);
  const link = await val(U.owner, `select link_records('measurement', $1, 'symptom_thread', $2)`, [m, th]);
  const writes = [
    [`select create_symptom_thread($1, 'x')`, P],
    [`select add_explanation($1, 'x')`, th],
    [`select start_episode($1)`, th],
    [`select end_episode($1)`, ep],
    [`select link_records('measurement', $1, 'symptom_thread', '${th}')`, m],
    [`select unlink_records($1)`, link],
    [`select add_encounter($1, now())`, P],
    [`select add_procedure($1, 'x', now())`, P],
    [`select add_treatment_cycle($1, 'x', current_date)`, P],
    [`select add_hospital_stay($1, now())`, P],
    [`select add_test_result($1, 'x', now(), 1)`, P],
  ];
  for (const [q, arg] of writes) {
    assert.equal((await tryAs(U.viewer, q, [arg])).code, '42501', `viewer: ${q}`);
    assert.equal((await tryAs(U.stranger, q, [arg])).code, 'P0002', `stranger: ${q}`);
    assert.equal((await tryAs(null, q, [arg])).code, '42501', `anon: ${q}`);
  }
  // Nothing was written by the refused calls.
  assert.equal((await sql(`select count(*)::int n from symptom_thread where patient_id = $1 and title = 'x'`, [P])).rows[0].n, 0);
});

// ---- 3. load_dose_inputs ----------------------------------------------------------------------------
test('load_dose_inputs: engine-shaped input with chains and versions; round-trips to the same check result', async () => {
  const Q = await val(U.owner, `select create_patient('UTC')`);
  const m = await val(U.owner, `select add_medication($1, 'Oxycodone 5', 'capsule', 'immediate', 'capsule', '[{"name":"oxycodone","strength_mg_per_unit":5}]')`, [Q]);
  const r = await val(U.owner, `select start_regimen($1, '{"kind":"as_needed","as_needed_reason":"pain","units_per_dose":1,"min_interval_minutes":240,"rule_prescriber":"Dr A","rule_date":"2026-11-01"}')`, [m]);
  await val(U.owner, `select set_dose_limit($1, 'ingredient', 24, 40, 'mg', 'oxycodone', null, 'Dr A', '2026-11-01')`, [Q]);
  await val(U.owner, `select set_dose_limit($1, 'regimen', 24, 5, 'unit', null, $2, 'Dr A')`, [Q, r]);
  await val(U.owner, `select log_dose($1, 1, now() - interval '9 hours')`, [r]);
  const old = (await val(U.owner, `select log_dose($1, 1, now() - interval '40 hours')`, [r])).dose_event_id;
  const m2 = await val(U.owner, `select correct_medication($1, '[{"name":"oxycodone","strength_mg_per_unit":10}]', 'strength corrected')`, [m]);
  const r2 = await val(U.owner, `select change_regimen($1, $2)`, [r, JSON.stringify({ medication_id: m2 })]);
  await val(U.owner, `select log_dose($1, 1, now() - interval '3 hours', null, 'taken', null, true)`, [r2]);
  const voided = (await val(U.owner, `select log_dose($1, 1, now() - interval '2 hours', null, 'taken', null, true)`, [r2])).dose_event_id;
  await val(U.owner, `select void_record('dose_event', $1, 'wrong')`, [voided]);

  const inp = await val(U.owner, `select load_dose_inputs($1)`, [Q]);
  assert.deepEqual(Object.keys(inp).sort(), ['events', 'events_since', 'limits', 'now', 'products', 'regimens']);
  // Products: both versions, one lineage, with ingredients in the engine's shape.
  assert.equal(inp.products.length, 2);
  assert.deepEqual(new Set(inp.products.map((p) => p.product_lineage_id)), new Set([m]));
  assert.deepEqual(inp.products.find((p) => p.id === m2).ingredients, [{ ingredient: 'oxycodone', mg_per_unit: 10 }]);
  for (const p of inp.products) for (const k of ['id', 'name', 'form', 'release', 'unit', 'ingredients']) assert.ok(k in p, k);
  // Regimens: both rows of the chain.
  assert.deepEqual(inp.regimens.map((x) => [x.id, x.lineage_id, x.status]), [[r, r, 'stopped'], [r2, r, 'active']]);
  const rg = inp.regimens[1];
  for (const k of ['product_id', 'kind', 'units_per_dose', 'min_interval_minutes', 'counts_toward_ingredient_total', 'exclusion', 'source']) assert.ok(k in rg, k);
  assert.deepEqual(rg.source, { prescriber: 'Dr A', date: '2026-11-01', note: null });
  // Limits in force, with the engine's unit names.
  assert.deepEqual(inp.limits.map((l) => [l.scope, l.amount_unit]).sort(), [['ingredient', 'mg'], ['regimen', 'units']]);
  // Events: non-voided, since the default instant (longest window 24 h + 24 h + 240 min = 52 h back).
  assert.ok(inp.events.every((e) => e.voided === false && e.id !== voided));
  assert.ok(inp.events.some((e) => e.id === old), 'the -40 h dose is inside the default range');
  assert.equal(inp.events.length, 3);
  const narrow = await val(U.owner, `select load_dose_inputs($1, now() - interval '5 hours')`, [Q]);
  assert.equal(narrow.events.length, 1);

  // Round trip: seed the loaded input into a fresh database and run the database check there.
  const db2 = await boot({ users: [U.owner] });
  const { map, back } = await seedCheckInput(db2, inp, 1000, U.owner);
  const at = new Date(Date.parse(inp.now)).toISOString();
  const there = (await db2.query(`select public._dose_check($1, 1, $2::timestamptz, $2::timestamptz) r`, [map.get(r2), at])).rows[0].r;
  const here = await val(U.owner, `select check_dose($1, 1, $2::timestamptz)`, [r2, at]);
  const strip = (res, mapId) => JSON.parse(JSON.stringify(res, (k, v) => (k === 'detail' ? undefined : typeof v === 'string' && mapId(v) ? mapId(v) : v)));
  const hereN = strip(here, () => null);
  hereN.warnings = hereN.warnings.filter((w) => w !== 'backdated'); // t is a moment before server time here
  assert.deepEqual(strip(there, (v) => back.get(v)), hereN);
  assert.equal(here.within_recorded_limits, false, 'the interval and the 5-capsule product limit both bind');
  await db2.close();

  // Access: any role on the patient; others get the uniform not-found.
  assert.ok(await val(U.owner, `select load_dose_inputs($1)`, [Q]));
  const real = await tryAs(U.stranger, `select load_dose_inputs($1)`, [Q]);
  const fake = await tryAs(U.stranger, `select load_dose_inputs($1)`, [RANDOM]);
  assert.deepEqual([real.code, real.message], [fake.code, fake.message]);
  assert.ok((await tryAs(U.viewer, `select load_dose_inputs($1)`, [P])).ok);
  assert.equal((await tryAs(null, `select load_dose_inputs($1)`, [P])).code, '42501');
});
