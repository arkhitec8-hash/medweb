/**
 * Dose-engine inputs. Safety-critical: the on-screen dose feedback is only as good as this.
 *
 * Two ways in, one shape out (DoseInputs = the engine's CheckInput without `proposed`):
 *  - parseLoadDoseInputs: Supabase mode. The database's load_dose_inputs already returns the
 *    engine's shape; this validates it, drops the extra fields it carries (status, voided,
 *    supersedes_id, superseded_by_id, stopped_at, scheduled_slot is kept separately, events_since)
 *    and normalises instants to UTC "Z" form.
 *  - rowsToDoseInputs: demo mode. Builds the same thing from table rows exactly as
 *    load_dose_inputs does (supabase/migrations/0008_app_actions.sql): every product version,
 *    every regimen row with its lineage_id, limits in force only, non-voided events since a time.
 *
 * Regimen chains (lineage_id) and product versions (product_lineage_id) are passed to the engine
 * as they are; the engine applies the database's rules for them.
 * The database stays the authority: log_dose recomputes the check and its result is shown if the
 * two differ.
 */
import type { CheckInput, DoseLimit, Product, ProposedDose, Regimen, RuleSource } from '@medweb/dose-engine';
import type {
  DoseEventRow, DoseInputs, DoseLimitRow, InputEvent, MedicationRow, RegimenRow, ScheduledSlot,
} from './rows';

/** Shown only if a regimen row has no source at all (allowed by the database when it has no minimum interval). */
export const REGIMEN_SOURCE_NOT_RECORDED = 'source not recorded';

const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * Any ISO 8601 / PostgREST timestamp with an offset -> "YYYY-MM-DDTHH:MM:SS[.mmm]Z".
 * Fractions beyond milliseconds are truncated (the app writes millisecond instants).
 * Throws on anything without an explicit offset: a bare local time is never guessed at.
 */
export function toUtcInstant(value: string): string {
  const m = INSTANT_RE.exec(value.trim());
  if (!m) throw new Error(`Not an instant with a time zone offset: ${value}`);
  const [, y, mo, d, h, mi, s, frac, off] = m as unknown as string[];
  const ms = frac ? Number((frac + '00').slice(0, 3)) : 0;
  let offsetMin = 0;
  if (off && off !== 'Z') {
    const sign = off.startsWith('-') ? -1 : 1;
    const digits = off.slice(1).replace(':', '');
    offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || '0'));
  }
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms) - offsetMin * 60_000;
  const iso = new Date(utc).toISOString();
  return iso.endsWith('.000Z') ? `${iso.slice(0, 19)}Z` : iso;
}

/** Postgres `time` text ("07:00:00", "07:00") -> "HH:MM". */
export function toWallClock(value: string): string {
  const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value.trim());
  if (!m) throw new Error(`Not a time of day: ${value}`);
  if (m[3] !== undefined && m[3] !== '00') throw new Error(`Scheduled time has seconds: ${value}`);
  return `${m[1]}:${m[2]}`;
}

function clean(s: string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  const t = s.trim();
  return t === '' ? null : t;
}

/** Same parts, same order as the database's _source_label: prescriber, date, note. */
export function ruleSource(prescriber: string | null, date: string | null, text: string | null): RuleSource {
  return { prescriber: clean(prescriber), date: clean(date), note: clean(text) };
}

function withSourceLabel(source: RuleSource): RuleSource {
  // The database allows a regimen without a source only when it has no minimum interval, so this
  // text can only ever appear beside a rule that does not use it. Nothing is invented about the rule.
  return source.prescriber || source.note ? source : { ...source, note: REGIMEN_SOURCE_NOT_RECORDED };
}

// --- Demo path: rows -> inputs ---------------------------------------------------------------

export function productFromRow(m: MedicationRow): Product {
  return {
    id: m.id,
    product_lineage_id: m.product_lineage_id ?? m.id,
    name: m.name,
    form: m.form,
    release: m.release_type,
    unit: m.unit_label,
    ingredients: m.ingredients.map((i) => ({ ingredient: i.ingredient, mg_per_unit: i.strength_mg_per_unit })),
  };
}

export function regimenFromRow(r: RegimenRow): Regimen {
  return {
    id: r.id,
    lineage_id: r.lineage_id ?? r.id,
    product_id: r.medication_id,
    kind: r.kind,
    schedule_times: r.kind === 'scheduled' ? (r.schedule_times ?? []).map(toWallClock) : null,
    as_needed_reason: r.kind === 'as_needed' ? r.as_needed_reason : null,
    units_per_dose: r.units_per_dose,
    min_interval_minutes: r.min_interval_minutes,
    counts_toward_ingredient_total: r.counts_toward_ingredient_total,
    exclusion: r.counts_toward_ingredient_total
      ? null
      : { authorised_by: r.exclusion_authorised_by ?? '', reason: r.exclusion_reason ?? '' },
    source: withSourceLabel(ruleSource(r.rule_prescriber, r.rule_date, r.rule_text)),
  };
}

export function isLimitInForce(l: Pick<DoseLimitRow, 'voided_at' | 'superseded_by_id'>): boolean {
  return l.voided_at === null && l.superseded_by_id === null;
}

export function limitFromRow(l: DoseLimitRow): DoseLimit {
  return {
    id: l.id,
    scope: l.scope,
    ingredient: l.ingredient,
    regimen_id: l.scope === 'regimen' ? l.regimen_id : null,
    window_hours: l.window_hours,
    max_amount: l.max_amount,
    amount_unit: l.unit === 'unit' ? 'units' : 'mg',
    source: ruleSource(l.source_prescriber, l.source_date, l.source_text),
  };
}

export function slotOfRow(e: Pick<DoseEventRow, 'scheduled_local_date' | 'scheduled_time'>): ScheduledSlot | null {
  return e.scheduled_local_date && e.scheduled_time ? { date: e.scheduled_local_date, time: toWallClock(e.scheduled_time) } : null;
}

export function eventFromRow(e: DoseEventRow): InputEvent {
  return {
    id: e.id,
    regimen_id: e.regimen_id,
    taken_at: toUtcInstant(e.taken_at),
    zone: e.time_zone,
    units: e.units,
    status: e.status,
    voided: e.voided_at !== null,
    logged_by: e.logged_by,
    scheduled_slot: slotOfRow(e),
  };
}

/** What load_dose_inputs returns, built from rows (demo mode). */
export function rowsToDoseInputs(rows: {
  medications: MedicationRow[];
  regimens: RegimenRow[];
  limits: DoseLimitRow[];
  events: DoseEventRow[];
}, now: string, eventsSince: string): DoseInputs {
  const since = Date.parse(toUtcInstant(eventsSince));
  return {
    now: toUtcInstant(now),
    events_since: toUtcInstant(eventsSince),
    products: rows.medications.map(productFromRow),
    regimens: rows.regimens.map(regimenFromRow),
    limits: rows.limits.filter(isLimitInForce).map(limitFromRow),
    events: rows.events
      .filter((e) => e.voided_at === null && Date.parse(toUtcInstant(e.taken_at)) >= since)
      .map(eventFromRow),
  };
}

// --- Supabase path: load_dose_inputs JSON -> inputs ------------------------------------------

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw new Error(`load_dose_inputs: ${what} is not a list`);
  return v;
};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function sourceOf(v: unknown): RuleSource {
  const s = isObj(v) ? v : {};
  return ruleSource(str(s.prescriber), str(s.date), str(s.note));
}

/**
 * The database's load_dose_inputs result -> DoseInputs. Keeps only the fields the engine reads
 * (plus each event's scheduled slot), so extra fields can never change a check.
 */
export function parseLoadDoseInputs(raw: unknown): DoseInputs {
  if (!isObj(raw)) throw new Error('load_dose_inputs: not an object');
  const products: Product[] = arr(raw.products, 'products').map((p) => {
    if (!isObj(p)) throw new Error('load_dose_inputs: product is not an object');
    return {
      id: String(p.id),
      product_lineage_id: str(p.product_lineage_id) ?? String(p.id),
      name: String(p.name),
      form: String(p.form),
      release: p.release === 'modified' ? 'modified' : 'immediate',
      unit: String(p.unit),
      ingredients: arr(p.ingredients, 'ingredients').map((i) => {
        const x = i as Json;
        return { ingredient: String(x.ingredient), mg_per_unit: x.mg_per_unit as number | string };
      }),
    };
  });
  const regimens: Regimen[] = arr(raw.regimens, 'regimens').map((r) => {
    if (!isObj(r)) throw new Error('load_dose_inputs: regimen is not an object');
    const counts = r.counts_toward_ingredient_total === true;
    const ex = isObj(r.exclusion) ? r.exclusion : null;
    const times = Array.isArray(r.schedule_times) ? (r.schedule_times as string[]).map(toWallClock) : null;
    return {
      id: String(r.id),
      lineage_id: str(r.lineage_id) ?? String(r.id),
      product_id: String(r.product_id),
      kind: r.kind === 'scheduled' ? 'scheduled' : 'as_needed',
      schedule_times: r.kind === 'scheduled' ? times : null,
      as_needed_reason: r.kind === 'as_needed' ? str(r.as_needed_reason) : null,
      units_per_dose: r.units_per_dose as number | string,
      min_interval_minutes: typeof r.min_interval_minutes === 'number' ? r.min_interval_minutes : null,
      counts_toward_ingredient_total: counts,
      exclusion: counts ? null : { authorised_by: str(ex?.authorised_by) ?? '', reason: str(ex?.reason) ?? '' },
      source: withSourceLabel(sourceOf(r.source)),
    };
  });
  const limits: DoseLimit[] = arr(raw.limits, 'limits').map((l) => {
    if (!isObj(l)) throw new Error('load_dose_inputs: limit is not an object');
    const scope = l.scope === 'regimen' ? 'regimen' : 'ingredient';
    return {
      id: String(l.id),
      scope,
      ingredient: str(l.ingredient),
      regimen_id: scope === 'regimen' ? str(l.regimen_id) : null,
      window_hours: Number(l.window_hours),
      max_amount: l.max_amount as number | string,
      amount_unit: l.amount_unit === 'units' ? 'units' : 'mg',
      source: sourceOf(l.source),
    };
  });
  const events: InputEvent[] = arr(raw.events, 'events').map((e) => {
    if (!isObj(e)) throw new Error('load_dose_inputs: event is not an object');
    const slot = isObj(e.scheduled_slot) && str(e.scheduled_slot.date) && str(e.scheduled_slot.time)
      ? { date: String(e.scheduled_slot.date), time: toWallClock(String(e.scheduled_slot.time)) }
      : null;
    return {
      id: String(e.id),
      regimen_id: String(e.regimen_id),
      taken_at: toUtcInstant(String(e.taken_at)),
      zone: String(e.zone),
      units: e.units as number | string,
      status: e.status === 'skipped' ? 'skipped' : 'taken',
      voided: e.voided === true,
      logged_by: str(e.logged_by),
      scheduled_slot: slot,
    };
  });
  return {
    now: toUtcInstant(String(raw.now)),
    events_since: toUtcInstant(String(raw.events_since)),
    products, regimens, limits, events,
  };
}

// --- The check input ------------------------------------------------------------------------

export interface MappedCheck {
  input: CheckInput;
  /** Why the on-device preview may differ from the database's check, if it may. */
  approximations: 'history_not_loaded'[];
}

/**
 * The CheckInput for proposing `proposed` at `now`. Flags the case where the rules reach back
 * before the loaded events (a dose back-dated further than the history held on the device).
 */
export function checkInputFor(inputs: DoseInputs, proposed: ProposedDose, now: string): MappedCheck {
  const approximations: MappedCheck['approximations'] = [];
  const target = inputs.regimens.find((r) => r.id === proposed.regimen_id);
  if (target) {
    const at = Date.parse(toUtcInstant(proposed.at ?? now));
    const chain = target.lineage_id ?? target.id;
    const intervalH = Math.max(0, ...inputs.regimens
      .filter((r) => (r.lineage_id ?? r.id) === chain)
      .map((r) => (r.min_interval_minutes ?? 0) / 60));
    const reach = Math.max(2 / 60, intervalH, ...inputs.limits.map((l) => l.window_hours)) * 3_600_000;
    if (at - reach < Date.parse(inputs.events_since)) approximations.push('history_not_loaded');
  }
  return {
    input: {
      now: toUtcInstant(now),
      products: inputs.products,
      regimens: inputs.regimens,
      limits: inputs.limits,
      events: inputs.events.map(({ scheduled_slot: _s, ...e }) => e),
      proposed: {
        regimen_id: proposed.regimen_id,
        units: proposed.units ?? null,
        at: proposed.at ? toUtcInstant(proposed.at) : null,
      },
    },
    approximations,
  };
}
