/**
 * Fictional demo data. Every person, doctor and place here is invented; names say so. Dose
 * events are placed relative to the moment the demo is first opened so "Today" has something
 * to show. Limits and regimens are labelled as coming from a fictional doctor or the pack label.
 */
import { scheduleOccurrences } from '@medweb/dose-engine';
import { checkDose } from '@medweb/dose-engine';
import { checkInputFor, rowsToDoseInputs } from '../engineMapping';
import type { MedicationData, MedicationRow, RegimenRow, DoseLimitRow, DoseEventRow } from '../rows';
import { addDays, localDate, startOfLocalDay, DAY_MS, HOUR_MS, MINUTE_MS } from '../../lib/time';
import { emptyTables, DEMO_STATE_VERSION, type AnyRow, type DemoState } from './state';

export const DEMO_USER_ID = '00000000-0000-4000-8000-00000000d3e0';
export const DEMO_CARER_ID = '00000000-0000-4000-8000-00000000d3e1';
/** Shown in demo mode so accepting an invite can be tried. */
export const DEMO_INVITE_CODE = 'DEMO2-INVTE';
export const DOCTOR_A = 'Dr Alex Example (fictional)';
export const DOCTOR_B = 'Dr Sam Sample (fictional)';

export function makeIdGenerator(seed = 1): () => string {
  let n = seed;
  return () => {
    n += 1;
    const hex = n.toString(16).padStart(12, '0');
    return `d3e0d3e0-0000-4000-8000-${hex}`;
  };
}

export function seedDemoState(nowMs: number, zone: string, newId: () => string): DemoState {
  const tables = emptyTables();
  const iso = (ms: number) => new Date(ms).toISOString();
  const today = localDate(nowMs, zone);
  const base = (patientId: string, createdMs: number) => ({
    id: newId(), patient_id: patientId, created_at: iso(createdMs), created_by: DEMO_USER_ID,
    voided_at: null, voided_by: null, void_reason: null, source: 'manual', source_document_id: null,
  });
  const P1 = newId();
  const P2 = newId();
  const P3 = newId();
  const longAgo = nowMs - 60 * DAY_MS;

  // --- Medicines -----------------------------------------------------------------------------
  const med = (pid: string, name: string, form: string, release: 'immediate' | 'modified', unit: string,
    ingredients: [string, number][]): AnyRow => {
    const row = {
      ...base(pid, longAgo), name, form, release_type: release, unit_label: unit, note: null, coding: null,
      supersedes_id: null, superseded_by_id: null, superseded_at: null, correction_reason: null,
      ingredients: ingredients.map(([ingredient, s]) => ({ ingredient, strength_mg_per_unit: s })),
    };
    (row as AnyRow).product_lineage_id = row.id;
    tables.medication.push(row);
    return row;
  };
  const regimen = (m: AnyRow, fields: Partial<RegimenRow>): AnyRow => {
    const id = newId();
    const row = {
      ...base(m.patient_id, longAgo), id, medication_id: m.id, lineage_id: id,
      kind: 'as_needed', schedule_times: null, units_per_dose: 1, as_needed_reason: null, min_interval_minutes: null,
      counts_toward_ingredient_total: true, exclusion_authorised_by: null, exclusion_reason: null,
      rule_prescriber: DOCTOR_A, rule_date: addDays(today, -40), rule_text: null, started_on: addDays(today, -40),
      status: 'active', stopped_at: null, stop_reason: null, supersedes_id: null, superseded_by_id: null, note: null,
      ...fields,
    };
    tables.regimen.push(row);
    return row;
  };
  const limit = (pid: string, fields: Partial<DoseLimitRow>): AnyRow => {
    const row = {
      ...base(pid, longAgo), scope: 'ingredient', ingredient: null, regimen_id: null, window_hours: 24,
      max_amount: 1, unit: 'mg', source_prescriber: DOCTOR_A, source_date: addDays(today, -40), source_text: null,
      superseded_by_id: null, superseded_at: null, note: null, ...fields,
    };
    tables.dose_limit.push(row);
    return row;
  };
  const dose = (r: AnyRow, atMs: number, units: number, status: 'taken' | 'skipped' = 'taken',
    slot: { date: string; time: string } | null = null): AnyRow => {
    const row = {
      ...base(r.patient_id, atMs), regimen_id: r.id, taken_at: iso(atMs), time_zone: zone, units, status,
      logged_by: DEMO_USER_ID, note: null, check_result: null, acknowledged_over_limit: false,
      scheduled_local_date: slot?.date ?? null, scheduled_time: slot ? `${slot.time}:00` : null,
      slot_chain_id: slot ? r.lineage_id : null,
    };
    tables.dose_event.push(row);
    return row;
  };

  const para = med(P1, 'Paracetamol 500 mg tablets', 'tablet', 'immediate', 'tablet', [['paracetamol', 500]]);
  const coldFlu = med(P1, 'Day-time cold and flu tablets (example brand)', 'tablet', 'immediate', 'tablet',
    [['paracetamol', 500], ['phenylephrine', 5]]);
  const ondan = med(P1, 'Ondansetron 4 mg tablets', 'tablet', 'immediate', 'tablet', [['ondansetron', 4]]);
  const oxyMr = med(P1, 'Oxycodone 10 mg modified-release tablets', 'tablet', 'modified', 'tablet', [['oxycodone', 10]]);
  const oxyIr = med(P1, 'Oxycodone 5 mg capsules', 'capsule', 'immediate', 'capsule', [['oxycodone', 5]]);

  const rPara = regimen(para, { as_needed_reason: 'pain or fever', units_per_dose: 2, min_interval_minutes: 240 });
  const rCold = regimen(coldFlu, {
    as_needed_reason: 'cold symptoms', units_per_dose: 2, min_interval_minutes: 240,
    rule_prescriber: 'Pack label', rule_date: null, rule_text: 'example pack, fictional',
  });
  const rOndan = regimen(ondan, { kind: 'scheduled', schedule_times: ['01:00:00', '07:00:00', '14:00:00'], units_per_dose: 1 });
  const rOxyMr = regimen(oxyMr, { kind: 'scheduled', schedule_times: ['07:00:00', '19:00:00'], units_per_dose: 1 });
  const rOxyIr = regimen(oxyIr, { as_needed_reason: 'breakthrough pain', units_per_dose: 1, min_interval_minutes: 60 });

  // A regimen that was changed: the earlier row is kept as history.
  const oldOndanId = newId();
  tables.regimen.push({
    ...rOndan, id: oldOndanId, lineage_id: oldOndanId, schedule_times: ['07:00:00', '19:00:00'],
    created_at: iso(longAgo - 30 * DAY_MS), started_on: addDays(today, -90), status: 'stopped',
    stopped_at: iso(longAgo), stop_reason: 'Changed to three times a day at clinic visit', superseded_by_id: rOndan.id,
  });
  rOndan.lineage_id = oldOndanId;
  rOndan.supersedes_id = oldOndanId;

  limit(P1, { scope: 'ingredient', ingredient: 'paracetamol', window_hours: 24, max_amount: 4000 });
  limit(P1, { scope: 'regimen', regimen_id: rOxyIr.id, unit: 'unit', window_hours: 24, max_amount: 6 });
  limit(P1, { scope: 'ingredient', ingredient: 'oxycodone', window_hours: 24, max_amount: 60, source_prescriber: DOCTOR_B });

  // Paracetamol from two products: 3,000 of 4,000 mg in the last 24 h.
  dose(rPara, nowMs - 10 * HOUR_MS, 2);
  dose(rPara, nowMs - 5 * HOUR_MS, 2);
  dose(rCold, nowMs - 2 * HOUR_MS, 2);
  dose(rOxyIr, nowMs - 3 * HOUR_MS, 1);
  // Scheduled doses earlier today, each recorded against its scheduled slot, with the first
  // long-acting dose of the day left unrecorded. The first ondansetron dose of the day is stored
  // without a slot, as doses logged before slots existed are, to show the nearest-time fallback.
  const dayStart = startOfLocalDay(nowMs, zone);
  for (const r of [rOndan, rOxyMr]) {
    const occ = scheduleOccurrences(
      { id: r.id, kind: 'scheduled', schedule_times: (r.schedule_times as string[]).map((t) => t.slice(0, 5)) },
      zone, iso(dayStart - DAY_MS), iso(nowMs - 30 * MINUTE_MS),
    );
    occ.forEach((o, i) => {
      const isTodayFirstOxy = r === rOxyMr && o.local_date === today && occ.findIndex((x) => x.local_date === today) === i;
      const isFirstOndan = r === rOndan && o.local_date === today && occ.findIndex((x) => x.local_date === today) === i;
      if (!isTodayFirstOxy) dose(r, Date.parse(o.at) + 4 * MINUTE_MS, 1, 'taken', isFirstOndan ? null : { date: o.local_date, time: o.local_time });
    });
  }
  // A dose recorded by mistake and voided with a reason (kept, not deleted).
  const mistaken = dose(rOxyIr, nowMs - 26 * HOUR_MS, 1);
  mistaken.voided_at = iso(nowMs - 25 * HOUR_MS);
  mistaken.voided_by = DEMO_USER_ID;
  mistaken.void_reason = 'Entered twice by mistake';

  // --- Practitioners, problems, visits -------------------------------------------------------
  const pracA = { ...base(P1, longAgo), name: DOCTOR_A, specialty: 'Oncology (fictional)', organisation: 'Example Hospital (fictional)', coding: null, note: null };
  const pracB = { ...base(P1, longAgo), name: DOCTOR_B, specialty: 'General practice (fictional)', organisation: null, coding: null, note: null };
  tables.practitioner.push(pracA, pracB);

  const fever = {
    ...base(P1, nowMs - 21 * DAY_MS), title: 'Recurring fever', body_site: null, coding: null,
    onset_at: iso(nowMs - 21 * DAY_MS), status: 'active', resolved_at: null, cause_known: false, condition_id: null,
    note: 'Comes and goes, usually in the evening.',
  };
  const chest = {
    ...base(P1, nowMs - 30 * DAY_MS), title: 'Breathlessness', body_site: 'Right side of chest', coding: null,
    onset_at: iso(nowMs - 30 * DAY_MS), status: 'active', resolved_at: null, cause_known: true, condition_id: null, note: null,
  };
  tables.symptom_thread.push(fever, chest);

  const stay = {
    ...base(P1, nowMs - 9 * DAY_MS), admitted_at: iso(nowMs - 9 * DAY_MS), discharged_at: iso(nowMs - 7 * DAY_MS),
    facility: 'Example Hospital (fictional)', ward: 'Ward 0', reason: 'High temperature', coding: null, note: null,
  };
  tables.hospital_stay.push(stay);

  const ep1 = {
    ...base(P1, nowMs - 9 * DAY_MS), thread_id: fever.id, started_at: iso(nowMs - 9 * DAY_MS - 4 * HOUR_MS),
    ended_at: iso(nowMs - 8 * DAY_MS), peak_value: 39.2, peak_unit: '°C', what_was_done: 'Went to emergency; admitted overnight',
    hospital_stay_id: stay.id, note: null,
  };
  tables.episode.push(ep1);

  const visit = {
    ...base(P1, nowMs - 6 * DAY_MS), occurred_at: iso(nowMs - 6 * DAY_MS), kind: 'clinic_visit', practitioner_id: pracA.id,
    hospital_stay_id: null, reason: 'Follow-up after hospital stay', coding: null,
    doctor_said: 'Blood cultures pending. Keep a record of temperatures and when the fevers happen.', note: null,
  };
  tables.encounter.push(visit);

  const entry = (thread: AnyRow, agoMs: number, severity: number, extra: Record<string, unknown> = {}) => {
    tables.symptom_entry.push({
      ...base(P1, nowMs - agoMs), thread_id: thread.id, recorded_at: iso(nowMs - agoMs), severity,
      character: null, better_with: null, worse_with: null, episode_id: null, encounter_id: null, note: null, ...extra,
    });
  };
  entry(fever, 20 * DAY_MS, 4, { note: 'Shivery in the evening' });
  entry(fever, 9 * DAY_MS - HOUR_MS, 8, { episode_id: ep1.id, character: 'Shaking chills', note: 'Called the hospital line' });
  entry(fever, 2 * DAY_MS, 3, { worse_with: 'Evenings' });
  entry(chest, 12 * DAY_MS, 6, { character: 'Tight', worse_with: 'Stairs', better_with: 'Sitting up' });
  entry(chest, 3 * DAY_MS, 2, { note: 'Much easier since the drain' });

  const temp = (agoMs: number, value: number, episodeId: string | null) => {
    tables.measurement.push({
      ...base(P1, nowMs - agoMs), kind: 'temperature', coding: null, value, unit: '°C', measured_at: iso(nowMs - agoMs),
      episode_id: episodeId, encounter_id: null, note: null,
    });
  };
  temp(9 * DAY_MS - 2 * HOUR_MS, 39.2, ep1.id);
  temp(8 * DAY_MS + 6 * HOUR_MS, 37.9, ep1.id);
  temp(1 * DAY_MS, 37.4, null);
  tables.measurement.push({
    ...base(P1, nowMs - 4 * HOUR_MS), kind: 'oxygen_saturation', coding: null, value: 95, unit: '%',
    measured_at: iso(nowMs - 4 * HOUR_MS), episode_id: null, encounter_id: null, note: null,
  });

  tables.explanation.push({
    ...base(P1, nowMs - 6 * DAY_MS), thread_id: fever.id, text: 'Might be related to the port line; waiting on blood cultures.',
    coding: null, practitioner_id: pracA.id, stated_on: localDate(nowMs - 6 * DAY_MS, zone), status: 'proposed',
    supersedes_id: null, encounter_id: visit.id, note: null,
  });
  tables.explanation.push({
    ...base(P1, nowMs - 14 * DAY_MS), thread_id: chest.id, text: 'Fluid around the right lung.',
    coding: null, practitioner_id: pracB.id, stated_on: localDate(nowMs - 14 * DAY_MS, zone), status: 'confirmed',
    supersedes_id: null, encounter_id: null, note: null,
  });

  const tap = {
    ...base(P1, nowMs - 5 * DAY_MS), kind: 'Pleural drainage', coding: null, performed_at: iso(nowMs - 5 * DAY_MS),
    body_site: 'Chest', side: 'right', amount: 1200, amount_unit: 'mL', findings: 'Straw-coloured fluid',
    practitioner_id: pracB.id, encounter_id: null, hospital_stay_id: null, device_line_id: null, note: null,
  };
  tables.procedure.push(tap);
  tables.record_link.push({
    ...base(P1, nowMs - 5 * DAY_MS), from_table: 'procedure', from_id: tap.id, to_table: 'symptom_thread', to_id: chest.id,
    relation: 'related', note: null,
  });
  tables.record_link.push({
    ...base(P1, nowMs - 6 * DAY_MS), from_table: 'encounter', from_id: visit.id, to_table: 'symptom_thread', to_id: fever.id,
    relation: 'related', note: null,
  });

  tables.treatment_cycle.push({
    ...base(P1, nowMs - 16 * DAY_MS), protocol_name: 'Example protocol (fictional)', coding: null, cycle_number: 3,
    start_date: addDays(today, -16), end_date: addDays(today, -14), drugs_text: 'As listed on the treatment plan',
    drugs: null, condition_id: null, note: null,
  });
  tables.test_result.push({
    ...base(P1, nowMs - 6 * DAY_MS), name: 'CRP', coding: null, value_numeric: 85, value_text: null, unit: 'mg/L',
    reference_range: '< 5', resulted_at: iso(nowMs - 6 * DAY_MS - 3 * HOUR_MS), encounter_id: visit.id, note: null,
  });

  // --- A second person, shared with the demo user as view-only -------------------------------
  const p2Med = med(P2, 'Example inhaler (fictional)', 'inhaler', 'immediate', 'puff', [['salbutamol', 0.1]]);
  const p2Reg = regimen(p2Med, { as_needed_reason: 'wheeze', units_per_dose: 2, rule_prescriber: DOCTOR_B });
  dose(p2Reg, nowMs - 7 * HOUR_MS, 2);

  const state: DemoState = {
    version: DEMO_STATE_VERSION,
    user_id: DEMO_USER_ID,
    patients: [
      { id: P1, time_zone: zone, label: 'Demo person (fictional)' },
      { id: P2, time_zone: zone, label: 'Second demo person (view only)' },
      { id: P3, time_zone: zone, label: 'Third demo person (fictional)' },
    ],
    access: [
      { patient_id: P1, user_id: DEMO_USER_ID, role: 'owner', created_at: iso(longAgo) },
      { patient_id: P1, user_id: DEMO_CARER_ID, role: 'carer', created_at: iso(nowMs - 20 * DAY_MS) },
      { patient_id: P2, user_id: DEMO_USER_ID, role: 'viewer', created_at: iso(longAgo) },
      { patient_id: P2, user_id: DEMO_CARER_ID, role: 'owner', created_at: iso(longAgo) },
      { patient_id: P3, user_id: DEMO_CARER_ID, role: 'owner', created_at: iso(longAgo) },
    ],
    // An open invite to a third fictional record, so accepting a code can be tried in the demo.
    invites: [{
      id: newId(), patient_id: P3, role: 'carer', code: DEMO_INVITE_CODE, created_at: iso(nowMs),
      expires_at: iso(nowMs + 365 * DAY_MS), used_at: null, revoked_at: null,
    }],
    people: [{ user_id: DEMO_USER_ID, display_name: 'Demo user' }, { user_id: DEMO_CARER_ID, display_name: 'Sam Sample (fictional carer)' }],
    tables,
  };
  storeSeedChecks(state, nowMs);
  return state;
}

/** Seeded taken doses carry a check result like real ones (log_dose always stores it). */
function storeSeedChecks(state: DemoState, nowMs: number): void {
  for (const p of state.patients) {
    const data = medicationDataFrom(state, p.id, nowMs);
    const taken = state.tables.dose_event
      .filter((e) => e.patient_id === p.id && e.status === 'taken')
      .sort((a, b) => Date.parse(String(a.taken_at)) - Date.parse(String(b.taken_at)));
    for (const e of taken) {
      const others = { ...data.inputs, events: data.inputs.events.filter((x) => x.id !== e.id && Date.parse(x.taken_at) < Date.parse(String(e.taken_at))) };
      const mapped = checkInputFor(others, { regimen_id: String(e.regimen_id), units: Number(e.units), at: String(e.taken_at) }, String(e.taken_at));
      e.check_result = checkDose(mapped.input);
      e.acknowledged_over_limit = false;
    }
  }
}

/** Rows for the screens plus the engine inputs built from them, as load_dose_inputs would return. */
export function medicationDataFrom(state: DemoState, patientId: string, nowMs: number): MedicationData {
  const t = state.tables;
  const zone = state.patients.find((p) => p.id === patientId)?.time_zone ?? 'UTC';
  const mine = <T>(rows: AnyRow[]) => rows.filter((r) => r.patient_id === patientId) as unknown as T[];
  const rows = {
    medications: mine<MedicationRow>(t.medication),
    regimens: mine<RegimenRow>(t.regimen),
    limits: mine<DoseLimitRow>(t.dose_limit),
    events: mine<DoseEventRow>(t.dose_event),
  };
  return {
    patient_id: patientId,
    time_zone: zone,
    medications: rows.medications,
    regimens: rows.regimens,
    limits: rows.limits,
    // The demo holds the whole history on the device, so every event is loaded.
    inputs: rowsToDoseInputs(rows, new Date(nowMs).toISOString(), '1970-01-01T00:00:00Z'),
  };
}
