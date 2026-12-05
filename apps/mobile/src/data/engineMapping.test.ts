/**
 * The shared dose-check vectors (packages/dose-engine/vectors), run through both of the app's
 * input paths, and the result compared with each vector's expected result:
 *  - rows: the vector becomes database rows exactly as PostgREST returns them (offset timestamps,
 *    "HH:MM:SS" times, 'unit' not 'units', rule_text, lineage ids), then rowsToDoseInputs
 *    (demo mode's path);
 *  - load_dose_inputs: the vector becomes the JSON the database function returns, with its extra
 *    fields, then parseLoadDoseInputs (Supabase mode's path).
 */
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { checkDose, type CheckInput, type CheckResult } from '@medweb/dose-engine';
import {
  checkInputFor, parseLoadDoseInputs, rowsToDoseInputs, toUtcInstant, toWallClock, REGIMEN_SOURCE_NOT_RECORDED,
} from './engineMapping';
import type { DoseEventRow, DoseInputs, DoseLimitRow, MedicationRow, RegimenRow } from './rows';

const VECTOR_DIR = resolve(__dirname, '../../../../packages/dose-engine/vectors');

interface Vector {
  name: string;
  input: CheckInput;
  expected: { result: Omit<CheckResult, 'reasons'> & { reasons: Record<string, unknown>[] } } | { error: string };
}

function loadVectors(): (Vector & { file: string })[] {
  return readdirSync(VECTOR_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => ({ file, ...(JSON.parse(readFileSync(join(VECTOR_DIR, file), 'utf8')) as Vector) }));
}

/** "2026-12-05T10:00:00Z" printed as PostgREST would at a fixed UTC offset. */
function asPostgrest(iso: string, offsetMinutes: number): string {
  const d = new Date(Date.parse(iso) + offsetMinutes * 60_000).toISOString();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const frac = d.slice(19, 23) === '.000' ? '' : `${d.slice(19, 23)}000`;
  return `${d.slice(0, 19)}${frac}${off}`;
}

const EARLY = '2000-01-01T00:00:00Z';
const rowBase = (id: string) => ({ id, patient_id: 'p', created_at: '2026-01-01T00:00:00+00:00', voided_at: null });

/** Vector input -> database rows (the inverse of the demo path). */
function toRows(input: CheckInput, offsetMinutes: number) {
  const medications: MedicationRow[] = input.products.map((p) => ({
    ...rowBase(p.id),
    name: p.name, form: p.form, release_type: p.release, unit_label: p.unit, note: null,
    product_lineage_id: p.product_lineage_id ?? p.id, supersedes_id: null, superseded_by_id: null,
    ingredients: p.ingredients.map((i) => ({ ingredient: i.ingredient, strength_mg_per_unit: i.mg_per_unit })),
  }));
  const regimens: RegimenRow[] = input.regimens.map((r) => ({
    ...rowBase(r.id),
    medication_id: r.product_id,
    lineage_id: r.lineage_id ?? r.id,
    kind: r.kind,
    schedule_times: r.kind === 'scheduled' && r.schedule_times ? r.schedule_times.map((t) => `${t}:00`) : null,
    units_per_dose: r.units_per_dose,
    as_needed_reason: r.as_needed_reason ?? null,
    min_interval_minutes: r.min_interval_minutes,
    counts_toward_ingredient_total: r.counts_toward_ingredient_total,
    exclusion_authorised_by: r.exclusion?.authorised_by ?? null,
    exclusion_reason: r.exclusion?.reason ?? null,
    rule_prescriber: r.source.prescriber ?? null,
    rule_date: r.source.date ?? null,
    rule_text: r.source.note ?? null,
    started_on: null, status: 'active', stopped_at: null, stop_reason: null,
    supersedes_id: null, superseded_by_id: null, note: null,
  }));
  const limits: DoseLimitRow[] = input.limits.map((l) => ({
    ...rowBase(l.id),
    scope: l.scope,
    ingredient: l.ingredient ?? null,
    regimen_id: l.regimen_id ?? null,
    window_hours: l.window_hours,
    max_amount: l.max_amount,
    unit: l.amount_unit === 'units' ? 'unit' : 'mg',
    source_prescriber: l.source.prescriber ?? null,
    source_date: l.source.date ?? null,
    source_text: l.source.note ?? null,
    superseded_by_id: null, superseded_at: null, note: null,
  }));
  const events: DoseEventRow[] = input.events.map((e) => ({
    ...rowBase(e.id),
    voided_at: e.voided ? asPostgrest(e.taken_at, offsetMinutes) : null,
    regimen_id: e.regimen_id,
    taken_at: asPostgrest(e.taken_at, offsetMinutes),
    time_zone: e.zone,
    units: e.units,
    status: e.status,
    logged_by: 'u',
    note: null,
    check_result: null,
    acknowledged_over_limit: false,
    scheduled_local_date: null, scheduled_time: null, slot_chain_id: null,
  }));
  return { medications, regimens, limits, events };
}

/** Vector input -> what load_dose_inputs returns, extra fields included. */
function toLoadDoseInputsJson(input: CheckInput, offsetMinutes: number): unknown {
  return {
    now: asPostgrest(input.now, offsetMinutes),
    events_since: EARLY,
    products: input.products.map((p) => ({
      ...p, product_lineage_id: p.product_lineage_id ?? p.id, supersedes_id: null, superseded_by_id: null, voided: false,
    })),
    regimens: input.regimens.map((r) => ({
      ...r,
      schedule_times: r.kind === 'scheduled' ? [...(r.schedule_times ?? [])].sort() : null,
      lineage_id: r.lineage_id ?? r.id, supersedes_id: null, superseded_by_id: null, status: 'active', stopped_at: null, voided: false,
    })),
    limits: input.limits,
    // The database returns only non-voided events.
    events: input.events.filter((e) => !e.voided).map((e) => ({
      ...e, taken_at: asPostgrest(e.taken_at, offsetMinutes), scheduled_slot: null,
    })),
  };
}

const PATHS: Record<string, (v: Vector, offset: number) => DoseInputs> = {
  rows: (v, offset) => rowsToDoseInputs(toRows(v.input, offset), asPostgrest(v.input.now, offset), EARLY),
  load_dose_inputs: (v, offset) => parseLoadDoseInputs(toLoadDoseInputsJson(v.input, offset)),
};

function run(v: Vector, path: string, offset: number): CheckResult {
  const inputs = PATHS[path]!(v, offset);
  const p = v.input.proposed;
  const mapped = checkInputFor(inputs, { regimen_id: p.regimen_id, units: p.units ?? null, at: p.at ? asPostgrest(p.at, offset) : null }, asPostgrest(v.input.now, offset));
  expect(mapped.approximations).toEqual([]);
  return checkDose(mapped.input);
}

const vectors = loadVectors();

test('the full vector set is present (38)', () => {
  expect(vectors.length).toBeGreaterThanOrEqual(38);
  expect(vectors.some((v) => v.input.regimens.some((r) => r.lineage_id))).toBe(true);
  expect(vectors.some((v) => v.input.products.some((p) => p.product_lineage_id))).toBe(true);
});

describe.each(Object.keys(PATHS))('shared vectors through the %s path', (path) => {
  describe.each([0, 660, -300, 330])('timestamps printed at UTC offset %i min', (offset) => {
    test.each(vectors.map((v) => [v.file, v] as const))('%s', (_file, v) => {
      if ('error' in v.expected) {
        const expectedCode = v.expected.error;
        expect(() => run(v, path, offset)).toThrow(expect.objectContaining({ code: expectedCode }));
        return;
      }
      const actual = run(v, path, offset);
      for (const r of actual.reasons) expect(r.detail.length).toBeGreaterThan(0);
      const comparable = { ...actual, reasons: actual.reasons.map(({ detail: _d, ...rest }) => rest) };
      expect(comparable).toEqual(v.expected.result);
    });
  });
});

describe('conversions', () => {
  test('timestamps with offsets and microseconds become UTC instants', () => {
    expect(toUtcInstant('2026-12-05T14:00:00+00:00')).toBe('2026-12-05T14:00:00Z');
    expect(toUtcInstant('2026-12-06T01:00:00+11:00')).toBe('2026-12-05T14:00:00Z');
    expect(toUtcInstant('2026-12-05T09:00:00-05:00')).toBe('2026-12-05T14:00:00Z');
    expect(toUtcInstant('2026-12-05 14:00:00.123456+00')).toBe('2026-12-05T14:00:00.123Z');
  });

  test('a time without an offset is refused, never guessed', () => {
    expect(() => toUtcInstant('2026-12-05T14:00:00')).toThrow();
  });

  test('Postgres time values become HH:MM; seconds are refused', () => {
    expect(toWallClock('07:00:00')).toBe('07:00');
    expect(() => toWallClock('07:00:30')).toThrow();
  });

  test('rows: superseded and voided limits and voided events are left out, like load_dose_inputs', () => {
    const v = vectors.find((x) => x.input.limits.length > 0 && x.input.events.length > 0 && 'result' in x.expected)!;
    const rows = toRows(v.input, 0);
    const first = rows.limits[0]!;
    rows.limits = [
      { ...first, id: 'old', superseded_by_id: first.id, superseded_at: '2026-01-01T00:00:00+00:00' },
      { ...first, id: 'void', voided_at: '2026-01-01T00:00:00+00:00' },
      ...rows.limits,
    ];
    rows.events = [...rows.events, { ...rows.events[0]!, id: 'voided-ev', voided_at: '2026-01-01T00:00:00+00:00' }];
    const inputs = rowsToDoseInputs(rows, v.input.now, EARLY);
    expect(inputs.limits.map((l) => l.id)).not.toContain('old');
    expect(inputs.limits.map((l) => l.id)).not.toContain('void');
    expect(inputs.events.map((e) => e.id)).not.toContain('voided-ev');
  });

  test('load_dose_inputs: extra fields are dropped and the slot is kept beside the event', () => {
    const v = vectors.find((x) => x.input.events.length > 0)!;
    const json = toLoadDoseInputsJson(v.input, 0) as { events: Record<string, unknown>[] };
    json.events[0]!.scheduled_slot = { date: '2026-12-05', time: '07:00' };
    const inputs = parseLoadDoseInputs(json);
    expect(inputs.events[0]!.scheduled_slot).toEqual({ date: '2026-12-05', time: '07:00' });
    const mapped = checkInputFor(inputs, { regimen_id: v.input.proposed.regimen_id }, v.input.now);
    for (const e of mapped.input.events) expect(Object.keys(e)).not.toContain('scheduled_slot');
    for (const r of mapped.input.regimens) for (const k of ['status', 'voided', 'supersedes_id', 'superseded_by_id', 'stopped_at']) expect(Object.keys(r)).not.toContain(k);
    for (const p of mapped.input.products) for (const k of ['voided', 'supersedes_id', 'superseded_by_id']) expect(Object.keys(p)).not.toContain(k);
  });

  test('a regimen with no recorded source is labelled as such, not given one', () => {
    const rows = toRows(vectors[0]!.input, 0);
    rows.regimens[0] = { ...rows.regimens[0]!, rule_prescriber: null, rule_date: null, rule_text: null, min_interval_minutes: null };
    expect(rowsToDoseInputs(rows, vectors[0]!.input.now, EARLY).regimens[0]!.source).toEqual({ prescriber: null, date: null, note: REGIMEN_SOURCE_NOT_RECORDED });
  });

  test('a preview whose rules reach before the loaded history says so', () => {
    const v = vectors.find((x) => x.file.startsWith('02-'))!;
    const inputs = { ...PATHS.rows!(v, 0), events_since: v.input.now };
    expect(checkInputFor(inputs, { regimen_id: v.input.proposed.regimen_id }, v.input.now).approximations).toEqual(['history_not_loaded']);
  });
});
