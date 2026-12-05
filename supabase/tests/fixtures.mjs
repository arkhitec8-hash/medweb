// Synthetic fixture: one row in every record table for a patient, written as `uid` the way the
// app would (direct inserts where clients may insert, approved actions elsewhere).
// No real people or data: names are invented placeholders.

export const RECORD_TABLES = [
  'document', 'practitioner', 'hospital_stay', 'encounter', 'condition', 'symptom_thread', 'episode',
  'symptom_entry', 'explanation', 'measurement', 'device_line', 'procedure', 'treatment_cycle',
  'test_result', 'allergy', 'record_link', 'medication', 'medication_ingredient', 'regimen', 'dose_limit', 'dose_event',
];
// Clients may INSERT directly into these (RLS: carer/owner); the rest only through approved actions.
export const CLIENT_INSERT_TABLES = RECORD_TABLES.filter(
  (t) => !['medication', 'medication_ingredient', 'regimen', 'dose_limit', 'dose_event'].includes(t));
// Logs: no UPDATE for anyone, corrected by void + new row.
export const APPEND_ONLY_TABLES = ['encounter', 'symptom_entry', 'explanation', 'measurement', 'procedure',
  'test_result', 'record_link', 'medication', 'medication_ingredient', 'dose_event'];
// Editable by carer/owner through RLS (every change audited).
export const EDITABLE_TABLES = ['document', 'practitioner', 'hospital_stay', 'condition', 'symptom_thread', 'episode',
  'device_line', 'treatment_cycle', 'allergy'];
// A harmless column per editable table for update tests.
export const NOTE_COLUMN = Object.fromEntries(EDITABLE_TABLES.map((t) => [t, 'note']));

const HOUR = 3600_000;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();

export async function seedPatient(val, uid, p) {
  const ins = (q, params) => val(uid, q, params);
  const r = {};
  r.document = await ins(`insert into document (patient_id, kind, title, document_date, storage_path)
                          values ($1, 'discharge_summary', 'Discharge summary', current_date - 3, 'p/doc-1.pdf') returning id`, [p]);
  r.practitioner = await ins(`insert into practitioner (patient_id, name, specialty) values ($1, 'Dr Placeholder', 'oncology') returning id`, [p]);
  r.hospital_stay = await ins(`insert into hospital_stay (patient_id, admitted_at, discharged_at, facility, reason)
                               values ($1, $2, $3, 'General Hospital', 'fever') returning id`, [p, ago(120), ago(72)]);
  r.encounter = await ins(`insert into encounter (patient_id, occurred_at, practitioner_id, hospital_stay_id, reason, doctor_said, source_document_id)
                           values ($1, $2, $3, $4, 'fever review', 'Cause not yet known; repeat cultures.', $5) returning id`,
                          [p, ago(100), r.practitioner, r.hospital_stay, r.document]);
  r.condition = await ins(`insert into condition (patient_id, name, coding, onset_date, encounter_id)
                           values ($1, 'Example condition', '{"system":"urn:example","code":"X1","display":"Example"}', current_date - 400, $2) returning id`,
                          [p, r.encounter]);
  r.symptom_thread = await ins(`insert into symptom_thread (patient_id, title, body_site, onset_at, condition_id)
                                values ($1, 'Recurring fever', 'whole body', $2, $3) returning id`, [p, ago(200), r.condition]);
  r.episode = await ins(`insert into episode (patient_id, thread_id, started_at, peak_value, peak_unit, hospital_stay_id)
                         values ($1, $2, $3, 39.4, '°C', $4) returning id`, [p, r.symptom_thread, ago(110), r.hospital_stay]);
  r.symptom_entry = await ins(`select log_symptom_entry($1, 6, $2::timestamptz, 'rigors', 'paracetamol', 'evening', 'shivering', $3)`,
                              [r.symptom_thread, ago(109), r.episode]);
  r.explanation = await ins(`insert into explanation (patient_id, thread_id, text, practitioner_id, stated_on, encounter_id)
                             values ($1, $2, 'Possibly line-related; to be confirmed.', $3, current_date - 4, $4) returning id`,
                            [p, r.symptom_thread, r.practitioner, r.encounter]);
  r.measurement = await ins(`select log_measurement($1, 'temperature', 39.1, '°C', $2::timestamptz, null, $3)`, [p, ago(108), r.episode]);
  r.device_line = await ins(`insert into device_line (patient_id, kind, inserted_at, site, side)
                             values ($1, 'pleural_catheter', $2, 'chest', 'right') returning id`, [p, ago(300)]);
  r.procedure = await ins(`insert into procedure (patient_id, kind, performed_at, body_site, side, amount, amount_unit, findings, device_line_id, encounter_id)
                           values ($1, 'pleural drainage', $2, 'chest', 'right', 1200, 'mL', 'straw-coloured fluid', $3, $4) returning id`,
                          [p, ago(99), r.device_line, r.encounter]);
  r.treatment_cycle = await ins(`insert into treatment_cycle (patient_id, protocol_name, cycle_number, start_date, drugs)
                                 values ($1, 'Example protocol', 3, current_date - 20, '["drug a","drug b"]') returning id`, [p]);
  r.test_result = await ins(`insert into test_result (patient_id, name, value_numeric, unit, reference_range, resulted_at, encounter_id)
                             values ($1, 'C-reactive protein', 85, 'mg/L', '<5', $2, $3) returning id`, [p, ago(98), r.encounter]);
  r.allergy = await ins(`insert into allergy (patient_id, substance, reaction, severity) values ($1, 'example substance', 'rash', 'mild') returning id`, [p]);
  r.record_link = await ins(`insert into record_link (patient_id, from_table, from_id, to_table, to_id, relation)
                             values ($1, 'episode', $2, 'procedure', $3, 'during') returning id`, [p, r.episode, r.procedure]);
  r.medication = await ins(`select add_medication($1, 'Paracetamol 500', 'tablet', 'immediate', 'tablet', '[{"name":"paracetamol","strength_mg_per_unit":500}]')`, [p]);
  r.medication_ingredient = await ins(`select id from medication_ingredient where medication_id = $1`, [r.medication]);
  r.regimen = await ins(`select start_regimen($1, '{"kind":"as_needed","as_needed_reason":"fever","units_per_dose":2,"min_interval_minutes":240,"rule_prescriber":"Dr Placeholder","rule_date":"2026-01-10"}')`, [r.medication]);
  r.dose_limit = await ins(`select set_dose_limit($1, 'ingredient', 24, 4000, 'mg', 'paracetamol', null, 'Dr Placeholder', '2026-01-10')`, [p]);
  r.dose_event = (await ins(`select log_dose($1, 2, $2::timestamptz)`, [r.regimen, ago(30)])).dose_event_id;
  return r;
}

/** Share a patient the consent-based way: the owner creates an invite, the user accepts it. */
export async function share(val, ownerUid, patient, userUid, role) {
  const inv = await val(ownerUid, `select create_patient_invite($1, $2)`, [patient, role]);
  const res = await val(userUid, `select accept_patient_invite($1)`, [inv.code]);
  if (res.status !== 'accepted') throw new Error(`invite not accepted: ${JSON.stringify(res)}`);
  return res;
}
