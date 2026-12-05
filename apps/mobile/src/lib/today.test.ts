import { rowsToDoseInputs } from '../data/engineMapping';
import type { DoseEventRow, MedicationData, MedicationRow, RegimenRow } from '../data/rows';
import { buildToday, NOTHING_RECORDED_AFTER_MS, totalLine } from './today';
import { clampToAllowed, isTooFarInFuture, localTime, zonedToInstant } from './time';

const base = { patient_id: 'p', created_at: '2026-01-01T00:00:00Z', voided_at: null };
const regimen = (over: Partial<RegimenRow>): RegimenRow => ({
  ...base, id: 'r1', medication_id: 'm1', lineage_id: 'r1', kind: 'scheduled', schedule_times: ['01:00:00', '07:00:00', '14:00:00'],
  units_per_dose: 1, as_needed_reason: null, min_interval_minutes: null, counts_toward_ingredient_total: true,
  exclusion_authorised_by: null, exclusion_reason: null, rule_prescriber: 'Dr X', rule_date: null, rule_text: null, started_on: null,
  status: 'active', stopped_at: null, stop_reason: null, supersedes_id: null, superseded_by_id: null, note: null, ...over,
});
const event = (id: string, at: string, opts: { status?: 'taken' | 'skipped'; regimen_id?: string; slot?: [string, string] } = {}): DoseEventRow => ({
  ...base, id, regimen_id: opts.regimen_id ?? 'r1', taken_at: at, time_zone: 'Australia/Sydney', units: 1, status: opts.status ?? 'taken',
  logged_by: 'u', note: null, check_result: null, acknowledged_over_limit: false,
  scheduled_local_date: opts.slot?.[0] ?? null, scheduled_time: opts.slot ? `${opts.slot[1]}:00` : null, slot_chain_id: opts.slot ? 'r1' : null,
});
const med: MedicationRow = {
  ...base, id: 'm1', name: 'Example', form: 'tablet', release_type: 'immediate', unit_label: 'tablet', note: null,
  product_lineage_id: 'm1', supersedes_id: null, superseded_by_id: null, ingredients: [{ ingredient: 'examplium', strength_mg_per_unit: 4 }],
};
const NOW = Date.parse('2026-12-06T04:30:00Z'); // 15:30 in Sydney; the test process runs in Los Angeles.
function data(regimens: RegimenRow[], events: DoseEventRow[]): MedicationData {
  const rows = { medications: [med], regimens, limits: [], events };
  return { patient_id: 'p', time_zone: 'Australia/Sydney', ...rows, inputs: rowsToDoseInputs(rows, new Date(NOW).toISOString(), '2000-01-01T00:00:00Z') };
}

test('doses are matched to scheduled times by slot, in the patient zone, whatever the device zone', () => {
  const t = buildToday(data([regimen({})], [
    // Logged late for 01:00, near 07:00 in time, but its slot says 01:00.
    event('a', '2026-12-05T19:40:00Z', { slot: ['2026-12-06', '01:00'] }),
    event('b', '2026-12-05T20:10:00Z', { status: 'skipped', slot: ['2026-12-06', '07:00'] }),
  ]), NOW);
  expect(t.scheduled.map((s) => [s.local_time, s.status, s.matchedBy])).toEqual([
    ['01:00', 'taken', 'slot'], ['07:00', 'skipped', 'slot'], ['14:00', 'nothing_recorded', null],
  ]);
});

test('a slotted dose for another day does not fill today\'s slot', () => {
  const t = buildToday(data([regimen({})], [event('a', '2026-12-05T14:05:00Z', { slot: ['2026-12-05', '01:00'] })]), NOW);
  expect(t.scheduled[0]).toMatchObject({ local_time: '01:00', status: 'nothing_recorded', matchedBy: null });
});

test('unslotted doses are shown at the nearest free time, marked as such, and never over a slotted one', () => {
  const t = buildToday(data([regimen({})], [
    event('slotted', '2026-12-05T20:00:00Z', { slot: ['2026-12-06', '07:00'] }),
    event('old', '2026-12-05T20:30:00Z'), // nearest is 07:00, which is taken by slot; 01:00 is beyond the window
  ]), NOW);
  expect(t.scheduled.map((s) => [s.local_time, s.event?.id ?? null, s.matchedBy])).toEqual([
    ['01:00', null, null], ['07:00', 'slotted', 'slot'], ['14:00', null, null],
  ]);
});

test('a dose on the earlier row of a changed regimen counts for its slot', () => {
  const old = regimen({ id: 'r0', lineage_id: 'r0', status: 'stopped', stopped_at: '2026-12-05T00:00:00Z', superseded_by_id: 'r1' });
  const cur = regimen({ lineage_id: 'r0', supersedes_id: 'r0' });
  const t = buildToday(data([old, cur], [event('a', '2026-12-05T14:00:00Z', { regimen_id: 'r0', slot: ['2026-12-06', '01:00'] })]), NOW);
  expect(t.scheduled[0]).toMatchObject({ status: 'taken', matchedBy: 'slot' });
  expect(t.scheduled).toHaveLength(3);
});

test('voided events never fill a slot', () => {
  const t = buildToday(data([regimen({})], [{ ...event('a', '2026-12-05T14:00:00Z', { slot: ['2026-12-06', '01:00'] }), voided_at: '2026-12-05T15:00:00Z' }]), NOW);
  expect(t.scheduled[0]?.status).toBe('nothing_recorded');
});

test('"nothing recorded" starts one named interval after the scheduled time', () => {
  const at = zonedToInstant('2026-12-06', '14:00', 'Australia/Sydney');
  expect(buildToday(data([regimen({})], []), at + NOTHING_RECORDED_AFTER_MS).scheduled[2]?.status).toBe('due');
  expect(buildToday(data([regimen({})], []), at + NOTHING_RECORDED_AFTER_MS + 1).scheduled[2]?.status).toBe('nothing_recorded');
});

test('on the night clocks go forward, a time that does not exist moves forward by the gap', () => {
  const ms = zonedToInstant('2026-10-04', '02:30', 'Australia/Sydney');
  expect(localTime(ms, 'Australia/Sydney')).toBe('03:30');
  expect(new Date(zonedToInstant('2026-04-05', '02:30', 'Australia/Sydney')).toISOString()).toBe('2026-04-04T16:30:00.000Z');
});

test('back-dating can never pick a time more than 5 minutes ahead', () => {
  expect(isTooFarInFuture(NOW + 5 * 60_000, NOW)).toBe(false);
  expect(isTooFarInFuture(NOW + 5 * 60_000 + 1, NOW)).toBe(true);
  expect(clampToAllowed(NOW + 3_600_000, NOW)).toBe(NOW + 5 * 60_000);
});

test('total line wording', () => {
  expect(totalLine({ ingredient: 'paracetamol', used_mg: 3000, max_mg: 4000, window_hours: 24 }, 'en-AU')).toBe('Paracetamol: 3,000 of 4,000 mg in the last 24 h');
  expect(totalLine({ ingredient: 'oxycodone', used_mg: 12.5, max_mg: 200, window_hours: 168 }, 'en-AU')).toBe('Oxycodone: 12.5 of 200 mg in the last 7 days');
});
