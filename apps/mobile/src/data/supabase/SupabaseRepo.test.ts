/**
 * SupabaseRepo against a fake client: the approved actions are called by their real names with
 * the parameter names of supabase/migrations, and database errors map to the app's errors.
 * (No real Supabase project exists yet; this is the closest check available.)
 */
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseRepo, regimenJson } from './SupabaseRepo';
import { memoryStore } from '../demo/store';
import { RepoError } from '../errors';

const MIGRATIONS = resolve(__dirname, '../../../../../supabase/migrations');
const sql = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(join(MIGRATIONS, f), 'utf8')).join('\n');

/** Parameter names of a function as last declared in the migrations (later migrations replace earlier ones). */
function declaredParams(fn: string): string[] {
  const all = [...sql.matchAll(new RegExp(`create or replace function public\\.${fn}\\(([\\s\\S]*?)\\)\\s*returns`, 'gi'))];
  const m = all[all.length - 1];
  if (!m) throw new Error(`function ${fn} not found in migrations`);
  return m[1]!.split(',').map((p) => p.trim().split(/\s+/)[0]!).filter(Boolean);
}

/** The functions the newest migration's privilege sweep makes callable by signed-in users. */
const callable = (() => {
  const blocks = [...sql.matchAll(/client_callable constant text\[\] := array\[([\s\S]*?)\];/g)];
  return blocks[blocks.length - 1]![1]!.match(/'([a-z_]+)'/g)!.map((s) => s.slice(1, -1));
})();

function fakeClient(rpcResult: (fn: string, args: Record<string, unknown>) => { data: unknown; error: unknown }) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return rpcResult(fn, args);
    },
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'u1', email: 'person@example.invalid' } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const repoWith = (r: Parameters<typeof fakeClient>[0]) => {
  const f = fakeClient(r);
  return { repo: new SupabaseRepo(f.client, memoryStore()), calls: f.calls };
};

test('every RPC the repo calls is client-callable and is given only declared parameters', async () => {
  const { repo, calls } = repoWith((fn) => ({
    data: fn === 'load_dose_inputs' ? { now: '2026-12-06T00:00:00Z', events_since: '2026-11-01T00:00:00Z', products: [], regimens: [], limits: [], events: [] } : 'id',
    error: null,
  }));
  const fields = regimenJson({
    kind: 'as_needed', schedule_times: null, units_per_dose: 1, as_needed_reason: 'pain', min_interval_minutes: 240,
    counts_toward_ingredient_total: true, exclusion_authorised_by: null, exclusion_reason: null, rule_prescriber: 'Dr X',
    rule_date: '2026-01-01', rule_text: null, started_on: null, note: null,
  }) as never;
  const at = '2026-12-06T00:00:00.000Z';
  await repo.createPatient('Australia/Sydney');
  await repo.addMedication('p', { name: 'n', form: 'tablet', release_type: 'immediate', unit_label: 'tablet', ingredients: [{ name: 'paracetamol', strength_mg_per_unit: 500 }] });
  await repo.startRegimen('m', fields);
  await repo.changeRegimen('r', fields, 'why');
  await repo.stopRegimen('r', 'why');
  await repo.setDoseLimit('p', { scope: 'ingredient', window_hours: 24, max_amount: 4000, unit: 'mg', ingredient: 'paracetamol', regimen_id: null, source_prescriber: 'Dr X', source_date: null, source_text: null, note: null });
  await repo.checkDose('r', 2, at);
  await repo.logDose({ regimen_id: 'r', units: 2, taken_at: at, time_zone: 'Australia/Sydney', status: 'taken', note: null, acknowledge_over_limit: false, scheduled_slot: { date: '2026-12-06', time: '07:00' } });
  await repo.voidRecord('dose_event', 'e', 'why');
  await repo.createThread('p', { title: 't', body_site: null, onset_at: null, note: null });
  await repo.logSymptomEntry({ thread_id: 't', severity: 3, recorded_at: at, character: null, better_with: null, worse_with: null, note: null, episode_id: null });
  await repo.logMeasurement('p', { kind: 'temperature', value: 37, unit: '°C', measured_at: at, note: null, episode_id: null });
  await repo.startEpisode('p', 't', at, null);
  await repo.endEpisode('ep', at);
  await repo.addExplanation('p', { thread_id: 't', text: 'x', said_by: 'Dr X', stated_on: '2026-12-06', status: 'proposed', supersedes_id: null });
  await repo.addEvent('p', { table: 'encounter', fields: { occurred_at: at, kind: 'telehealth', practitioner_name: 'Dr X', reason: null, doctor_said: null, note: null } }, 't');
  await repo.addEvent('p', { table: 'procedure', fields: { kind: 'tap', performed_at: at, body_site: null, side: 'right', amount: 1200, amount_unit: 'mL', findings: null, note: null } }, 't');
  await repo.addEvent('p', { table: 'treatment_cycle', fields: { protocol_name: 'x', cycle_number: 1, start_date: '2026-12-01', end_date: null, drugs_text: null, note: null } }, null);
  await repo.addEvent('p', { table: 'hospital_stay', fields: { admitted_at: at, discharged_at: null, facility: null, ward: null, reason: null, note: null } }, null);
  await repo.addEvent('p', { table: 'test_result', fields: { name: 'CRP', value_numeric: 5, value_text: null, unit: 'mg/L', reference_range: null, resulted_at: at, note: null } }, 't');
  await repo.linkRecords({ table: 'procedure', id: 'a' }, { table: 'symptom_thread', id: 'b' });
  await repo.unlinkRecords('l', 'why');
  await repo.threadStory('t');
  await repo.timeline('p', null, null);
  await repo.createInvite('p', 'carer', 72);
  await repo.revokeInvite('i');
  await repo.acceptInvite('ABCDE-FGHJK');
  await repo.changeRole('p', 'u2', 'viewer');
  await repo.revokeAccess('p', 'u2');
  await repo.exportPatient('p');
  await repo.erasePatient('p', 'p');
  expect(calls.map((c) => c.fn)).toEqual([
    'create_patient', 'add_medication', 'start_regimen', 'change_regimen', 'stop_regimen', 'set_dose_limit', 'check_dose',
    'log_dose', 'void_record', 'create_symptom_thread', 'log_symptom_entry', 'log_measurement', 'start_episode', 'end_episode',
    'add_explanation', 'add_encounter', 'add_procedure', 'add_treatment_cycle', 'add_hospital_stay', 'add_test_result',
    'link_records', 'unlink_records', 'thread_story', 'patient_timeline', 'create_patient_invite', 'revoke_patient_invite',
    'accept_patient_invite', 'grant_patient_access', 'revoke_patient_access', 'export_patient_data', 'erase_patient',
  ]);
  for (const c of calls) {
    expect({ fn: c.fn, callable: callable.includes(c.fn) }).toEqual({ fn: c.fn, callable: true });
    const declared = declaredParams(c.fn);
    for (const k of Object.keys(c.args)) expect({ fn: c.fn, param: k, ok: declared.includes(k) }).toEqual({ fn: c.fn, param: k, ok: true });
  }
  const log = calls.find((c) => c.fn === 'log_dose')!;
  expect(log.args).toMatchObject({ p_scheduled_date: '2026-12-06', p_scheduled_time: '07:00' });
  expect(calls.find((c) => c.fn === 'add_procedure')!.args).toMatchObject({ p_symptom_thread_id: 't', p_amount: 1200, p_amount_unit: 'mL' });
  expect(calls.find((c) => c.fn === 'add_explanation')!.args).toMatchObject({ p_practitioner_name: 'Dr X' });
});

test('the on-device check reads load_dose_inputs', async () => {
  const f = fakeClient((fn) => ({
    data: fn === 'load_dose_inputs' ? {
      now: '2026-12-06T00:00:00Z', events_since: '2026-11-01T00:00:00+00:00', products: [], regimens: [], limits: [],
      events: [], extra_field: true,
    } : null, error: null,
  }));
  // Table selects are not needed for this assertion: stub them to empty.
  const empty = { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'is', 'order', 'gt', 'in']) chain[k] = () => chain;
  chain.range = async () => empty;
  chain.single = async () => ({ data: { time_zone: 'Australia/Sydney' }, error: null });
  (f.client as unknown as { from: () => unknown }).from = () => chain;
  const repo = new SupabaseRepo(f.client, memoryStore());
  const data = await repo.loadMedicationData('p');
  expect(f.calls.map((c) => c.fn)).toEqual(['load_dose_inputs']);
  expect(Object.keys(f.calls[0]!.args).sort()).toEqual(['p_events_since', 'p_patient_id']);
  expect(data.inputs.events_since).toBe('2026-11-01T00:00:00Z');
});

test('regimen fields sent to start_regimen are only the keys _regimen_keys_check allows', () => {
  const allowed = /k not in \(([^)]*)\)/.exec(sql.slice(sql.indexOf('_regimen_keys_check')))![1]!.match(/'([a-z_]+)'/g)!.map((s) => s.slice(1, -1));
  const keys = Object.keys(regimenJson({
    kind: 'scheduled', schedule_times: ['07:00'], units_per_dose: 1, as_needed_reason: null, min_interval_minutes: null,
    counts_toward_ingredient_total: false, exclusion_authorised_by: 'Dr X', exclusion_reason: 'r', rule_prescriber: null,
    rule_date: null, rule_text: null, started_on: null, note: null,
  }));
  for (const k of keys) expect(allowed).toContain(k);
});

test('MW002 from log_dose becomes needs_acknowledgement carrying the database check', async () => {
  const check = { within_recorded_limits: false, next_allowed_at: null, reasons: [], totals: [], warnings: [] };
  const { repo } = repoWith(() => ({ data: null, error: { code: 'MW002', message: 'outside', details: JSON.stringify(check) } }));
  const err = await repo.logDose({ regimen_id: 'r', units: 1, taken_at: '2026-12-06T00:00:00Z', time_zone: 'UTC', status: 'taken', note: null, acknowledge_over_limit: false, scheduled_slot: null }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RepoError);
  expect((err as RepoError).code).toBe('needs_acknowledgement');
  expect((err as RepoError).check).toEqual(check);
});

test.each([
  ['MW004', 'slot_already_logged'], ['MW005', 'slot_not_in_schedule'], ['23503', 'invalid'],
  ['MW001', 'future_dated'], ['P0002', 'not_found'], ['42501', 'not_allowed'], ['22023', 'invalid'], ['23514', 'invalid'],
])('database error %s maps to %s', async (code, expected) => {
  const { repo } = repoWith(() => ({ data: null, error: { code, message: 'x' } }));
  await expect(repo.checkDose('r', 1, '2026-12-06T00:00:00Z')).rejects.toMatchObject({ code: expected });
});
