import { DemoRepo, DEMO_STORAGE_KEY } from './DemoRepo';
import { DEMO_INVITE_CODE } from './seed';
import { memoryStore } from './store';
import { RepoError } from '../errors';
import type { RegimenFields } from '../repo';
import { buildToday, totalLine } from '../../lib/today';

const ZONE = 'Australia/Sydney';
// 15:30 in Sydney on 6 Dec 2026 (UTC+11).
const NOW = Date.parse('2026-12-06T04:30:00Z');

function setup(now = NOW) {
  const store = memoryStore();
  let clock = now;
  const repo = new DemoRepo({ store, zone: ZONE, now: () => clock });
  return { repo, store, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

async function owned(repo: DemoRepo) {
  const patients = await repo.listPatients();
  const owner = patients.find((p) => p.role === 'owner')!;
  const viewer = patients.find((p) => p.role === 'viewer')!;
  return { owner, viewer };
}

const asNeeded = (over: Partial<RegimenFields> = {}): RegimenFields => ({
  kind: 'as_needed', schedule_times: null, units_per_dose: 1, as_needed_reason: 'pain', min_interval_minutes: null,
  counts_toward_ingredient_total: true, exclusion_authorised_by: null, exclusion_reason: null,
  rule_prescriber: 'Dr Test (fictional)', rule_date: '2026-11-01', rule_text: null, started_on: null, note: null, ...over,
});

describe('DemoRepo', () => {
  test('seeds fictional data once and keeps it between launches', async () => {
    const { repo, store } = setup();
    const { owner } = await owned(repo);
    expect(owner.label).toMatch(/fictional/);
    expect(store.data[DEMO_STORAGE_KEY]).toBeDefined();
    const again = new DemoRepo({ store, zone: ZONE, now: () => NOW });
    expect((await again.listPatients()).map((p) => p.patient_id)).toEqual((await repo.listPatients()).map((p) => p.patient_id));
  });

  test('Today shows paracetamol across two products as 3,000 of 4,000 mg', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const today = buildToday(await repo.loadMedicationData(owner.patient_id), NOW);
    const para = today.totals.find((t) => t.ingredient === 'paracetamol')!;
    expect(totalLine(para, 'en-AU')).toBe('Paracetamol: 3,000 of 4,000 mg in the last 24 h');
    expect(new Set(para.contributing.map((c) => c.medication?.name)).size).toBe(2);
    expect(today.noLimitRecorded).toEqual(['ondansetron', 'phenylephrine']);
    expect(today.problems).toEqual([]);
  });

  test('Today lists scheduled doses in time order and reports the unrecorded one as nothing recorded', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const today = buildToday(await repo.loadMedicationData(owner.patient_id), NOW);
    const times = today.scheduled.map((s) => Date.parse(s.at));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    const missed = today.scheduled.filter((s) => s.status === 'nothing_recorded');
    expect(missed.map((m) => `${m.local_time} ${m.medication.name}`)).toEqual(['07:00 Oxycodone 10 mg modified-release tablets']);
    const ondan = today.scheduled.filter((s) => s.medication.name.startsWith('Ondansetron'));
    // 01:00 was logged without a slot (display fallback); 07:00 and 14:00 by slot.
    expect(ondan.map((o) => [o.local_time, o.status, o.matchedBy])).toEqual([['01:00', 'taken', 'nearest'], ['07:00', 'taken', 'slot'], ['14:00', 'taken', 'slot']]);
    expect(today.scheduled.filter((s) => s.local_time === '19:00')[0]?.status).toBe('upcoming');
  });

  test('the changed regimen keeps its earlier row as history', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const old = data.regimens.find((r) => r.superseded_by_id !== null)!;
    const current = data.regimens.find((r) => r.id === old.superseded_by_id)!;
    expect(current.lineage_id).toBe(old.lineage_id);
    expect(old.status).toBe('stopped');
  });

  test('a dose outside a recorded limit needs acknowledgement, then is stored with its check', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const cold = data.regimens.find((r) => r.as_needed_reason === 'cold symptoms')!;
    const req = { regimen_id: cold.id, units: 2, taken_at: new Date(NOW).toISOString(), time_zone: ZONE, status: 'taken' as const, note: null, acknowledge_over_limit: false, scheduled_slot: null };
    const err = await repo.logDose(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RepoError);
    expect((err as RepoError).code).toBe('needs_acknowledgement');
    expect((err as RepoError).check?.reasons.map((r) => r.rule)).toEqual(['min_interval']);
    const ok = await repo.logDose({ ...req, acknowledge_over_limit: true, scheduled_slot: null });
    expect(ok.check?.within_recorded_limits).toBe(false);
    const stored = (await repo.timeline(owner.patient_id, null, null)).find((r) => r.id === ok.dose_event_id)!.summary;
    expect(stored.acknowledged_over_limit).toBe(true);
    expect(stored.check_result).toEqual(ok.check);
  });

  test('a dose within limits logs without acknowledgement and adds to the total', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const para = data.regimens.find((r) => r.as_needed_reason === 'pain or fever')!;
    const res = await repo.logDose({ regimen_id: para.id, units: 2, taken_at: new Date(NOW).toISOString(), time_zone: ZONE, status: 'taken', note: null, acknowledge_over_limit: false, scheduled_slot: null });
    expect(res.check?.within_recorded_limits).toBe(true);
    const today = buildToday(await repo.loadMedicationData(owner.patient_id), NOW);
    expect(today.totals.find((t) => t.ingredient === 'paracetamol')?.used_mg).toBe(4000);
  });

  test('more than 5 minutes in the future is refused; exactly 5 minutes is accepted', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const para = data.regimens.find((r) => r.as_needed_reason === 'pain or fever')!;
    const base = { regimen_id: para.id, units: 1, time_zone: ZONE, status: 'skipped' as const, note: null, acknowledge_over_limit: false, scheduled_slot: null };
    await expect(repo.logDose({ ...base, taken_at: new Date(NOW + 5 * 60_000 + 1).toISOString() })).rejects.toMatchObject({ code: 'future_dated' });
    await expect(repo.logDose({ ...base, taken_at: new Date(NOW + 5 * 60_000).toISOString() })).resolves.toMatchObject({ check: null });
  });

  test('a dose logged as "now" uses the authority\'s clock, so it is never marked back-dated', async () => {
    const { repo, advance } = setup();
    const { owner } = await owned(repo);
    const para = (await repo.loadMedicationData(owner.patient_id)).regimens.find((r) => r.as_needed_reason === 'pain or fever')!;
    advance(350);
    const res = await repo.logDose({ regimen_id: para.id, units: 1, taken_at: null, time_zone: ZONE, status: 'taken', note: null, acknowledge_over_limit: false, scheduled_slot: null });
    expect(res.check?.warnings).not.toContain('backdated');
  });

  test('scheduled slots: one per regimen chain, at a scheduled time, within a day; voiding frees it', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const oxy = data.regimens.find((r) => r.kind === 'scheduled' && r.status === 'active' && r.schedule_times?.includes('19:00:00'))!;
    const req = { regimen_id: oxy.id, units: 1, taken_at: null, time_zone: ZONE, status: 'skipped' as const, note: null, acknowledge_over_limit: false };
    const first = await repo.logDose({ ...req, scheduled_slot: { date: '2026-12-06', time: '07:00' } });
    await expect(repo.logDose({ ...req, scheduled_slot: { date: '2026-12-06', time: '07:00' } })).rejects.toMatchObject({ code: 'slot_already_logged' });
    await expect(repo.logDose({ ...req, scheduled_slot: { date: '2026-12-06', time: '08:00' } })).rejects.toMatchObject({ code: 'slot_not_in_schedule' });
    await expect(repo.logDose({ ...req, scheduled_slot: { date: '2026-12-01', time: '07:00' } })).rejects.toMatchObject({ code: 'slot_not_in_schedule' });
    // A changed regimen is the same chain: its slots are already taken.
    const changed = await repo.changeRegimen(oxy.id, {
      kind: 'scheduled', schedule_times: ['07:00', '19:00'], units_per_dose: 2, as_needed_reason: null, min_interval_minutes: null,
      counts_toward_ingredient_total: true, exclusion_authorised_by: null, exclusion_reason: null, rule_prescriber: 'Dr Test (fictional)',
      rule_date: null, rule_text: null, started_on: null, note: null,
    }, 'Dose changed (fictional)');
    await expect(repo.logDose({ ...req, regimen_id: changed, scheduled_slot: { date: '2026-12-06', time: '07:00' } })).rejects.toMatchObject({ code: 'slot_already_logged' });
    await repo.voidRecord('dose_event', first.dose_event_id, 'Wrong entry');
    await expect(repo.logDose({ ...req, regimen_id: changed, scheduled_slot: { date: '2026-12-06', time: '07:00' } })).resolves.toMatchObject({ check: null });
    const today = buildToday(await repo.loadMedicationData(owner.patient_id), NOW);
    expect(today.scheduled.find((s) => s.regimen.id === changed && s.local_time === '07:00')).toMatchObject({ status: 'skipped', matchedBy: 'slot' });
  });

  test('sharing: invite, list, withdraw; accept a code; change role and revoke', async () => {
    const { repo } = setup();
    const { owner, viewer } = await owned(repo);
    const inv = await repo.createInvite(owner.patient_id, 'viewer', 72);
    expect(inv.code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    expect((await repo.listInvites(owner.patient_id)).map((i) => i.id)).toContain(inv.invite_id);
    // The owner already has access, so their own code says so.
    await expect(repo.acceptInvite(inv.code.toLowerCase())).resolves.toMatchObject({ status: 'already_has_access' });
    await repo.revokeInvite(inv.invite_id);
    expect(await repo.listInvites(owner.patient_id)).toEqual([]);
    await expect(repo.acceptInvite('XXXXX-XXXXX')).resolves.toEqual({ status: 'invalid' });
    const res = await repo.acceptInvite(DEMO_INVITE_CODE);
    expect(res).toMatchObject({ status: 'accepted', role: 'carer' });
    expect((await repo.listPatients()).length).toBe(3);
    await expect(repo.listAccess(viewer.patient_id)).rejects.toMatchObject({ code: 'not_allowed' });
    const people = await repo.listAccess(owner.patient_id);
    const carer = people.find((p) => !p.is_me)!;
    await repo.changeRole(owner.patient_id, carer.user_id, 'viewer');
    expect((await repo.listAccess(owner.patient_id)).find((p) => p.user_id === carer.user_id)?.role).toBe('viewer');
    await repo.revokeAccess(owner.patient_id, carer.user_id);
    expect((await repo.listAccess(owner.patient_id)).map((p) => p.is_me)).toEqual([true]);
    await expect(repo.revokeAccess(owner.patient_id, people.find((p) => p.is_me)!.user_id)).rejects.toMatchObject({ code: 'invalid' });
  });

  test('export holds every record including voided ones; erase needs the exact confirmation and removes everything', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const exp = (await repo.exportPatient(owner.patient_id)) as { records: Record<string, { voided_at: string | null }[]>; invites: Record<string, unknown>[] };
    expect(exp.records.dose_event!.some((e) => e.voided_at !== null)).toBe(true);
    for (const i of exp.invites) expect(i).not.toHaveProperty('code');
    await expect(repo.erasePatient(owner.patient_id, 'erase')).rejects.toMatchObject({ code: 'invalid' });
    await repo.erasePatient(owner.patient_id, owner.patient_id);
    expect((await repo.listPatients()).map((p) => p.patient_id)).not.toContain(owner.patient_id);
    await expect(repo.timeline(owner.patient_id, null, null)).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a viewer can read but cannot log', async () => {
    const { repo } = setup();
    const { viewer } = await owned(repo);
    const data = await repo.loadMedicationData(viewer.patient_id);
    expect(data.regimens.length).toBeGreaterThan(0);
    await expect(repo.logDose({
      regimen_id: data.regimens[0]!.id, units: 1, taken_at: new Date(NOW).toISOString(), time_zone: ZONE, status: 'taken', note: null, acknowledge_over_limit: true, scheduled_slot: null,
    })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(repo.logMeasurement(viewer.patient_id, { kind: 'weight', value: 70, unit: 'kg', measured_at: new Date(NOW).toISOString(), note: null, episode_id: null }))
      .rejects.toMatchObject({ code: 'not_allowed' });
  });

  test('a correction is a void with a reason; the record stays and leaves the timeline', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const id = await repo.logMeasurement(owner.patient_id, { kind: 'temperature', value: 38.1, unit: '°C', measured_at: new Date(NOW).toISOString(), note: null, episode_id: null });
    expect((await repo.timeline(owner.patient_id, null, null)).some((r) => r.id === id)).toBe(true);
    await expect(repo.voidRecord('measurement', id, '  ')).rejects.toMatchObject({ code: 'invalid' });
    await repo.voidRecord('measurement', id, 'Thermometer not reset');
    expect((await repo.timeline(owner.patient_id, null, null)).some((r) => r.id === id)).toBe(false);
    await expect(repo.voidRecord('measurement', id, 'again')).rejects.toMatchObject({ code: 'invalid' });
  });

  test('changing a regimen supersedes it and the minimum interval carries over', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const oxy = data.regimens.find((r) => r.as_needed_reason === 'breakthrough pain')!;
    // The seed has a dose 3 h ago; tighten to a 4-hour interval and the earlier dose still counts.
    const newId = await repo.changeRegimen(oxy.id, asNeeded({ as_needed_reason: 'breakthrough pain', min_interval_minutes: 240 }), 'Clinic visit (fictional)');
    const after = await repo.loadMedicationData(owner.patient_id);
    expect(after.regimens.find((r) => r.id === oxy.id)?.superseded_by_id).toBe(newId);
    const check = await repo.checkDose(newId, 1, new Date(NOW).toISOString());
    expect(check.reasons.map((r) => r.rule)).toContain('min_interval');
  });

  test('a regimen excluded from totals needs who authorised it and why', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const data = await repo.loadMedicationData(owner.patient_id);
    const med = data.medications[0]!;
    await expect(repo.startRegimen(med.id, asNeeded({ counts_toward_ingredient_total: false }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(repo.startRegimen(med.id, asNeeded({ counts_toward_ingredient_total: false, exclusion_authorised_by: 'Dr Test (fictional)', exclusion_reason: 'Counted separately on the chart' })))
      .resolves.toEqual(expect.any(String));
  });

  test('a minimum interval needs a source; a limit needs a source', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const med = (await repo.loadMedicationData(owner.patient_id)).medications[0]!;
    await expect(repo.startRegimen(med.id, asNeeded({ min_interval_minutes: 240, rule_prescriber: null }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(repo.setDoseLimit(owner.patient_id, {
      scope: 'ingredient', ingredient: 'paracetamol', regimen_id: null, window_hours: 24, max_amount: 3000, unit: 'mg',
      source_prescriber: null, source_date: null, source_text: null, note: null,
    })).rejects.toMatchObject({ code: 'invalid' });
  });

  test('a new limit for the same ingredient and window supersedes the old one', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const id = await repo.setDoseLimit(owner.patient_id, {
      scope: 'ingredient', ingredient: ' Paracetamol ', regimen_id: null, window_hours: 24, max_amount: 3000, unit: 'mg',
      source_prescriber: 'Dr Test (fictional)', source_date: '2026-12-01', source_text: null, note: null,
    });
    const data = await repo.loadMedicationData(owner.patient_id);
    const para = data.limits.filter((l) => l.ingredient === 'paracetamol' && l.window_hours === 24);
    expect(para.filter((l) => l.superseded_by_id === null).map((l) => l.id)).toEqual([id]);
    expect(para.find((l) => l.id !== id)?.superseded_by_id).toBe(id);
    const today = buildToday(data, NOW);
    expect(today.totals.find((t) => t.ingredient === 'paracetamol')?.max_mg).toBe(3000);
  });

  test('quick logs, episodes and linked events appear in the thread story in date order', async () => {
    const { repo, advance, now } = setup();
    const { owner } = await owned(repo);
    const threadId = await repo.createThread(owner.patient_id, { title: 'Night sweats', body_site: null, onset_at: null, note: null });
    const ep = await repo.startEpisode(owner.patient_id, threadId, new Date(now()).toISOString(), null);
    advance(10 * 60_000);
    await repo.logSymptomEntry({ thread_id: threadId, severity: 6, recorded_at: new Date(now()).toISOString(), character: null, better_with: null, worse_with: null, note: null, episode_id: ep });
    await repo.logMeasurement(owner.patient_id, { kind: 'temperature', value: 38.4, unit: '°C', measured_at: new Date(now()).toISOString(), note: null, episode_id: ep });
    advance(60 * 60_000);
    await repo.endEpisode(ep, new Date(now()).toISOString());
    await repo.addEvent(owner.patient_id, {
      table: 'encounter',
      fields: { occurred_at: new Date(now()).toISOString(), kind: 'telehealth', practitioner_name: 'Dr Test (fictional)', reason: null, doctor_said: 'Keep a diary', note: null },
    }, threadId);
    await repo.addExplanation(owner.patient_id, { thread_id: threadId, text: 'Not known yet', said_by: 'Dr Test (fictional)', stated_on: '2026-12-06', status: 'proposed', supersedes_id: null });
    const story = await repo.threadStory(threadId);
    const kinds = story.map((r) => r.kind);
    for (const k of ['symptom_thread', 'episode', 'symptom_entry', 'measurement', 'encounter', 'explanation', 'practitioner']) expect(kinds).toContain(k);
    const ats = story.map((r) => Date.parse(r.at));
    expect([...ats].sort((a, b) => a - b)).toEqual(ats);
    expect(await repo.openEpisodes(owner.patient_id)).toEqual([]);
  });

  test('the timeline is in time order and filters by [from, to)', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const all = await repo.timeline(owner.patient_id, null, null);
    const ats = all.map((r) => Date.parse(r.at));
    expect([...ats].sort((a, b) => a - b)).toEqual(ats);
    const from = new Date(NOW - 24 * 3_600_000).toISOString();
    const recent = await repo.timeline(owner.patient_id, from, null);
    expect(recent.every((r) => Date.parse(r.at) >= Date.parse(from))).toBe(true);
    expect(recent.length).toBeLessThan(all.length);
    expect(all.some((r) => r.kind === 'dose_event' && (r.summary as { void_reason?: unknown }).void_reason !== undefined)).toBe(false);
  });

  test('measurement rules match the database', async () => {
    const { repo } = setup();
    const { owner } = await owned(repo);
    const m = (kind: string, value: number, unit: string) => repo.logMeasurement(owner.patient_id, { kind, value, unit, measured_at: new Date(NOW).toISOString(), note: null, episode_id: null });
    await expect(m('oxygen_saturation', 101, '%')).rejects.toMatchObject({ code: 'invalid' });
    await expect(m('temperature', 50, '°C')).rejects.toMatchObject({ code: 'invalid' });
    await expect(m('temperature', 37.2, '°C')).resolves.toEqual(expect.any(String));
  });
});
