/**
 * The Today screen's content, computed from the dose engine's inputs (load_dose_inputs, or the
 * same shape in demo mode). Doses are matched to scheduled times by the slot they were logged
 * against. When nothing is recorded a scheduled time is reported as "nothing recorded" and that is
 * all: no advice.
 */
import { ingredientTotals, scheduleOccurrences, type Occurrence } from '@medweb/dose-engine';
import type { InputEvent, MedicationData, MedicationRow, RegimenRow, ScheduledSlot } from '../data/rows';
import { regimenFromRow } from '../data/engineMapping';
import { previewCheck, type Preview } from './doseCheck';
import { DAY_MS, HOUR_MS, MINUTE_MS, startOfLocalDay, toIso } from './time';

/**
 * A scheduled time with nothing recorded this long after it is listed as "nothing recorded".
 * The app's own display choice, not a rule from docs/dose-rules.md.
 */
export const NOTHING_RECORDED_AFTER_MS = 60 * MINUTE_MS;
/** A scheduled time is shown as due from this long before it. Display only. */
export const DUE_FROM_MS = 60 * MINUTE_MS;
/**
 * Display-only fallback for doses logged without a slot (before slots existed): such a dose is
 * shown against the nearest scheduled time of its chain within this distance. It never frees or
 * fills a slot as far as the record is concerned.
 */
export const UNSLOTTED_DISPLAY_WINDOW_MS = 3 * HOUR_MS;

export type ScheduledStatus = 'taken' | 'skipped' | 'due' | 'upcoming' | 'nothing_recorded';

export interface ScheduledItem {
  key: string;
  regimen: RegimenRow;
  medication: MedicationRow;
  /** The slot this row is: local date in the record's zone and wall-clock time. */
  slot: ScheduledSlot;
  local_time: string;
  at: string;
  resolution: Occurrence['resolution'];
  status: ScheduledStatus;
  event: InputEvent | null;
  /** 'slot': the dose was logged for this scheduled time. 'nearest': an unslotted dose shown here for display only. */
  matchedBy: 'slot' | 'nearest' | null;
}

export interface AsNeededItem {
  regimen: RegimenRow;
  medication: MedicationRow;
  preview: Preview;
}

export interface TotalItem {
  ingredient: string;
  window_hours: number;
  used_mg: number;
  max_mg: number;
  source: string;
  limit_id: string;
  contributing: { event: InputEvent; medication: MedicationRow | null }[];
}

export interface TodayModel {
  dayStart: string;
  scheduled: ScheduledItem[];
  asNeeded: AsNeededItem[];
  totals: TotalItem[];
  noLimitRecorded: string[];
  /** Regimens whose data the engine could not read (shown, not hidden). */
  problems: string[];
}

export function isActiveRegimen(r: RegimenRow, meds: Map<string, MedicationRow>): boolean {
  const m = meds.get(r.medication_id);
  return r.status === 'active' && r.voided_at === null && !!m && m.voided_at === null;
}

/** Slot matching: the dose logged for exactly this date and time in this chain. */
export function eventForSlot(events: InputEvent[], slot: ScheduledSlot): InputEvent | null {
  return events.find((e) => e.scheduled_slot?.date === slot.date && e.scheduled_slot.time === slot.time) ?? null;
}

/**
 * Display fallback, kept apart from slot matching: unslotted doses are shown against the nearest
 * scheduled time (within UNSLOTTED_DISPLAY_WINDOW_MS) that has no slotted dose. Each is shown once.
 */
export function nearestUnslotted(occurrences: Occurrence[], unslotted: InputEvent[], taken: Set<string>): Map<string, InputEvent> {
  const out = new Map<string, InputEvent>();
  const free = occurrences.filter((o) => !taken.has(o.at));
  for (const e of [...unslotted].sort((a, b) => Date.parse(a.taken_at) - Date.parse(b.taken_at))) {
    const t = Date.parse(e.taken_at);
    let best: Occurrence | null = null;
    for (const o of free) {
      const d = Math.abs(Date.parse(o.at) - t);
      if (d <= UNSLOTTED_DISPLAY_WINDOW_MS && !out.has(o.at) && (!best || d < Math.abs(Date.parse(best.at) - t))) best = o;
    }
    if (best) out.set(best.at, e);
  }
  return out;
}

export function buildToday(data: MedicationData, nowMs: number): TodayModel {
  const zone = data.time_zone;
  const nowIso = toIso(nowMs);
  const meds = new Map(data.medications.map((m) => [m.id, m]));
  const active = data.regimens.filter((r) => isActiveRegimen(r, meds));
  const dayStart = startOfLocalDay(nowMs, zone);
  const nextDay = startOfLocalDay(dayStart + DAY_MS + 2 * HOUR_MS, zone);
  const problems: string[] = [];
  const events = data.inputs.events.filter((e) => !e.voided);

  const scheduled: ScheduledItem[] = [];
  for (const r of active.filter((x) => x.kind === 'scheduled')) {
    const med = meds.get(r.medication_id) as MedicationRow;
    let todays: Occurrence[];
    try {
      todays = scheduleOccurrences(regimenFromRow(r), zone, toIso(dayStart), toIso(nextDay));
    } catch (e) {
      problems.push(`${med.name}: ${e instanceof Error ? e.message : 'schedule could not be read'}`);
      continue;
    }
    const chainIds = new Set(data.regimens.filter((x) => x.lineage_id === r.lineage_id).map((x) => x.id));
    const chainEvents = events.filter((e) => chainIds.has(e.regimen_id));
    const bySlot = new Map<string, InputEvent>();
    for (const o of todays) {
      const e = eventForSlot(chainEvents, { date: o.local_date, time: o.local_time });
      if (e) bySlot.set(o.at, e);
    }
    const fallback = nearestUnslotted(todays, chainEvents.filter((e) => e.scheduled_slot === null), new Set(bySlot.keys()));
    for (const o of todays) {
      const at = Date.parse(o.at);
      const slotted = bySlot.get(o.at) ?? null;
      const near = slotted ? null : fallback.get(o.at) ?? null;
      const event = slotted ?? near;
      let status: ScheduledStatus;
      if (event) status = event.status;
      else if (nowMs > at + NOTHING_RECORDED_AFTER_MS) status = 'nothing_recorded';
      else if (nowMs >= at - DUE_FROM_MS) status = 'due';
      else status = 'upcoming';
      scheduled.push({
        key: `${r.id}@${o.at}`, regimen: r, medication: med, slot: { date: o.local_date, time: o.local_time },
        local_time: o.local_time, at: o.at, resolution: o.resolution, status, event,
        matchedBy: slotted ? 'slot' : near ? 'nearest' : null,
      });
    }
  }
  scheduled.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.medication.name.localeCompare(b.medication.name));

  const asNeeded: AsNeededItem[] = active
    .filter((r) => r.kind === 'as_needed')
    .map((r) => ({ regimen: r, medication: meds.get(r.medication_id) as MedicationRow, preview: previewCheck(data, r.id, null, nowIso, nowIso) }))
    .sort((a, b) => a.medication.name.localeCompare(b.medication.name));

  let totals: TotalItem[] = [];
  let noLimitRecorded: string[] = [];
  try {
    const { products, regimens, limits } = data.inputs;
    const t = ingredientTotals({ products, regimens, limits, events: events.map(({ scheduled_slot: _s, ...e }) => e), at: nowIso });
    const eventsById = new Map(events.map((e) => [e.id, e]));
    const regById = new Map(data.regimens.map((r) => [r.id, r]));
    totals = t.totals.map((x) => ({
      ingredient: x.ingredient, window_hours: x.window_hours, used_mg: x.used_mg, max_mg: x.max_mg, source: x.source, limit_id: x.limit_id,
      contributing: x.contributing_dose_ids
        .map((id) => eventsById.get(id))
        .filter((e): e is InputEvent => !!e)
        .map((e) => ({ event: e, medication: meds.get(regById.get(e.regimen_id)?.medication_id ?? '') ?? null })),
    }));
    const activeIngredients = new Set(active.flatMap((r) => (r.counts_toward_ingredient_total ? meds.get(r.medication_id)?.ingredients ?? [] : []).map((i) => i.ingredient)));
    noLimitRecorded = t.no_limit_recorded.filter((i) => activeIngredients.has(i));
  } catch (e) {
    problems.push(e instanceof Error ? e.message : 'Totals could not be worked out.');
  }

  return { dayStart: toIso(dayStart), scheduled, asNeeded, totals, noLimitRecorded, problems };
}

/** "Paracetamol: 3,000 of 4,000 mg in the last 24 h" */
export function totalLine(t: Pick<TotalItem, 'ingredient' | 'used_mg' | 'max_mg' | 'window_hours'>, locale?: string): string {
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  const name = t.ingredient.charAt(0).toUpperCase() + t.ingredient.slice(1);
  const window = t.window_hours % 24 === 0 && t.window_hours > 24 ? `${num.format(t.window_hours / 24)} days` : `${num.format(t.window_hours)} h`;
  return `${name}: ${num.format(t.used_mg)} of ${num.format(t.max_mg)} mg in the last ${window}`;
}
