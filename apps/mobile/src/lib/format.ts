/** Plain-language descriptions of recorded data. These restate the record; they never advise. */
import type { DoseLimitRow, MedicationRow, RegimenRow, TimelineKind } from '../data/rows';
import { formatCalendarDate } from './time';

const NO_PLURAL = /^(ml|mg|g|mcg|µg|%|units?|drops|puffs)$/i;

export function unitsText(n: number | string, unit: string): string {
  const v = Number(n);
  const shown = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(v);
  const u = unit.trim();
  return `${shown} ${v === 1 || NO_PLURAL.test(u) || u.endsWith('s') ? u : `${u}s`}`;
}

export function minutesText(min: number): string {
  if (min % 60 === 0) return `${min / 60} h`;
  if (min > 60) return `${Math.floor(min / 60)} h ${min % 60} min`;
  return `${min} min`;
}

export function sourceText(prescriber: string | null, date: string | null, text: string | null): string {
  const parts = [prescriber?.trim() || null, date ? formatCalendarDate(date) : null, text?.trim() || null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'source not recorded';
}

export function regimenSummary(r: RegimenRow, m: Pick<MedicationRow, 'unit_label'>): string {
  const dose = unitsText(r.units_per_dose, m.unit_label);
  if (r.kind === 'scheduled') {
    const times = (r.schedule_times ?? []).map((t) => t.slice(0, 5)).join(', ');
    return `${dose} at ${times}`;
  }
  return `${dose} as needed for ${r.as_needed_reason ?? 'the recorded reason'}`;
}

export function regimenRules(r: RegimenRow): string[] {
  const out: string[] = [];
  if (r.min_interval_minutes !== null) out.push(`Minimum time between doses: ${minutesText(r.min_interval_minutes)}`);
  out.push(`Instruction from: ${sourceText(r.rule_prescriber, r.rule_date, r.rule_text)}`);
  if (!r.counts_toward_ingredient_total) {
    out.push(`Not counted toward ingredient totals, as authorised by ${r.exclusion_authorised_by ?? '?'}: ${r.exclusion_reason ?? ''}`);
  }
  return out;
}

export function limitText(l: DoseLimitRow, med?: Pick<MedicationRow, 'name' | 'unit_label'>): string {
  const window = l.window_hours % 24 === 0 && l.window_hours > 24 ? `${l.window_hours / 24} days` : `${l.window_hours} h`;
  const amount = l.unit === 'mg' ? `${Number(l.max_amount)} mg` : unitsText(l.max_amount, med?.unit_label ?? 'unit');
  const what = l.scope === 'ingredient'
    ? `${capitalise(l.ingredient ?? '')} from all products`
    : `${med?.name ?? 'This product'}${l.unit === 'mg' && l.ingredient ? ` (${l.ingredient})` : ''}`;
  return `${what}: at most ${amount} in any ${window}`;
}

export function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const KIND_LABEL: Record<TimelineKind, string> = {
  encounter: 'Visit',
  hospital_stay: 'Hospital stay',
  condition: 'Condition',
  symptom_thread: 'Problem',
  symptom_entry: 'Symptom',
  episode: 'Episode',
  explanation: 'What a doctor said',
  measurement: 'Measurement',
  procedure: 'Procedure',
  treatment_cycle: 'Treatment cycle',
  test_result: 'Test result',
  device_line: 'Line or drain',
  allergy: 'Allergy',
  document: 'Document',
  practitioner: 'Doctor or clinician',
  medication: 'Medicine added',
  regimen: 'How a medicine is taken',
  dose_limit: 'Limit recorded',
  dose_event: 'Dose',
};

export const MEASUREMENT_LABEL: Record<string, string> = {
  temperature: 'Temperature',
  weight: 'Weight',
  oxygen_saturation: 'Oxygen saturation',
  heart_rate: 'Heart rate',
  respiratory_rate: 'Breathing rate',
  blood_glucose: 'Blood glucose',
  pain_score: 'Pain score',
};

const ENCOUNTER_KIND: Record<string, string> = {
  clinic_visit: 'Clinic visit', gp_visit: 'GP visit', emergency: 'Emergency', telehealth: 'Telehealth',
  ward_round: 'Ward round', home_visit: 'Home visit', phone: 'Phone call', other: 'Visit',
};
export const EXPLANATION_STATUS: Record<string, string> = { proposed: 'Suggested', confirmed: 'Confirmed', ruled_out: 'Ruled out' };

function s(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}
function n(v: unknown): string | null {
  return v === null || v === undefined || v === '' ? null : String(Number(v));
}

/** Title and detail lines for one timeline / story row. Unknown fields are left out, never guessed. */
export function describeRecord(kind: TimelineKind, x: Record<string, unknown>, names: {
  medication?: (regimenId: string) => { name: string; unit_label: string } | null;
  practitioner?: (id: string) => string | null;
  thread?: (id: string) => string | null;
} = {}): { title: string; lines: string[] } {
  const lines: string[] = [];
  const push = (label: string, v: string | null) => {
    if (v) lines.push(label ? `${label}: ${v}` : v);
  };
  switch (kind) {
    case 'dose_event': {
      const med = names.medication?.(String(x.regimen_id)) ?? null;
      const what = med ? `${med.name}, ${unitsText(x.units as number, med.unit_label)}` : `${n(x.units)} units`;
      if (x.acknowledged_over_limit === true) lines.push('Logged as outside a recorded limit (acknowledged)');
      push('Note', s(x.note));
      return { title: `${x.status === 'skipped' ? 'Skipped' : 'Taken'}: ${what}`, lines };
    }
    case 'measurement': {
      const label = MEASUREMENT_LABEL[String(x.kind)] ?? capitalise(String(x.kind).replace(/_/g, ' '));
      push('Note', s(x.note));
      return { title: `${label}: ${n(x.value)} ${String(x.unit ?? '')}`.trim(), lines };
    }
    case 'symptom_entry': {
      const thread = names.thread?.(String(x.thread_id)) ?? 'Symptom';
      push('Severity', x.severity === null || x.severity === undefined ? null : `${String(x.severity)} out of 10`);
      push('Feels like', s(x.character));
      push('Better with', s(x.better_with));
      push('Worse with', s(x.worse_with));
      push('Note', s(x.note));
      return { title: thread, lines };
    }
    case 'symptom_thread':
      push('Where', s(x.body_site));
      lines.push(x.cause_known === true ? 'Cause known' : 'Cause not known');
      push('Note', s(x.note));
      return { title: `Problem started: ${String(x.title ?? '')}`, lines };
    case 'episode':
      push('Ended', s(x.ended_at) ? 'yes' : 'not yet');
      push('Peak', x.peak_value !== null && x.peak_value !== undefined ? `${n(x.peak_value)} ${String(x.peak_unit ?? '')}` : null);
      push('What was done', s(x.what_was_done));
      push('Note', s(x.note));
      return { title: `Episode${names.thread ? `: ${names.thread(String(x.thread_id)) ?? ''}` : ''}`, lines };
    case 'explanation': {
      const who = names.practitioner?.(String(x.practitioner_id)) ?? null;
      push('Said by', who);
      push('Date', s(x.stated_on) ? formatCalendarDate(String(x.stated_on)) : null);
      push('Status', EXPLANATION_STATUS[String(x.status)] ?? null);
      return { title: `What a doctor said: “${String(x.text ?? '')}”`, lines };
    }
    case 'encounter': {
      push('With', names.practitioner?.(String(x.practitioner_id)) ?? null);
      push('Reason', s(x.reason));
      push('What they said', s(x.doctor_said));
      push('Note', s(x.note));
      return { title: ENCOUNTER_KIND[String(x.kind)] ?? 'Visit', lines };
    }
    case 'procedure':
      push('Where', [s(x.body_site), s(x.side)?.replace('_', ' ')].filter(Boolean).join(', ') || null);
      push('Amount', x.amount !== null && x.amount !== undefined ? `${n(x.amount)} ${String(x.amount_unit ?? '')}` : null);
      push('Findings', s(x.findings));
      push('Note', s(x.note));
      return { title: `Procedure: ${String(x.kind ?? '')}`, lines };
    case 'treatment_cycle':
      push('Cycle', n(x.cycle_number));
      push('Dates', [s(x.start_date) && formatCalendarDate(String(x.start_date)), s(x.end_date) && formatCalendarDate(String(x.end_date))].filter(Boolean).join(' to ') || null);
      push('Medicines', s(x.drugs_text));
      return { title: `Treatment: ${String(x.protocol_name ?? '')}`, lines };
    case 'hospital_stay':
      push('Where', [s(x.facility), s(x.ward)].filter(Boolean).join(', ') || null);
      push('Reason', s(x.reason));
      push('Discharged', s(x.discharged_at) ? 'yes' : 'not recorded');
      return { title: 'Hospital stay', lines };
    case 'test_result': {
      const value = x.value_numeric !== null && x.value_numeric !== undefined ? `${n(x.value_numeric)} ${String(x.unit ?? '')}`.trim() : s(x.value_text);
      push('Reference range', s(x.reference_range));
      push('Note', s(x.note));
      return { title: `Test: ${String(x.name ?? '')} ${value ?? ''}`.trim(), lines };
    }
    case 'medication': {
      const ings = Array.isArray(x.ingredients) ? (x.ingredients as { ingredient: string; strength_mg_per_unit: number }[]) : [];
      push('Contains', ings.map((i) => `${i.ingredient} ${Number(i.strength_mg_per_unit)} mg per ${String(x.unit_label ?? 'unit')}`).join(', ') || null);
      return { title: `Medicine added: ${String(x.name ?? '')}`, lines };
    }
    case 'regimen': {
      const med = names.medication?.(String(x.id));
      push('Status', x.status === 'stopped' ? `stopped${s(x.stop_reason) ? ` (${String(x.stop_reason)})` : ''}` : 'active');
      return { title: `Regimen recorded${med ? `: ${med.name}` : ''}`, lines };
    }
    case 'dose_limit':
      push('From', sourceText(s(x.source_prescriber), s(x.source_date), s(x.source_text)));
      return { title: `Limit recorded: ${limitText(x as unknown as DoseLimitRow)}`, lines };
    case 'practitioner':
      push('Specialty', s(x.specialty));
      return { title: `Clinician: ${String(x.name ?? '')}`, lines };
    case 'condition':
      push('Status', s(x.clinical_status));
      return { title: `Condition: ${String(x.name ?? '')}`, lines };
    case 'device_line':
      push('Where', [s(x.site), s(x.side)].filter(Boolean).join(', ') || null);
      return { title: `Line or drain: ${String(x.kind ?? '')}`, lines };
    case 'allergy':
      push('Reaction', s(x.reaction));
      return { title: `Allergy: ${String(x.substance ?? '')}`, lines };
    case 'document':
      return { title: `Document: ${String(x.title ?? x.kind ?? '')}`, lines };
  }
}

/** Timeline kinds that are log entries (corrected by voiding). */
export const LOG_KINDS: TimelineKind[] = ['dose_event', 'symptom_entry', 'measurement', 'encounter', 'procedure', 'test_result', 'explanation', 'episode', 'treatment_cycle', 'hospital_stay'];
