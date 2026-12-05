/**
 * The log-dose acknowledgement flow, rendered with the demo repo (dose engine) behind it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { DemoRepo } from '../data/demo/DemoRepo';
import { memoryStore } from '../data/demo/store';
import { RepoError } from '../data/errors';
import type { HealthRepo, LogDoseRequest } from '../data/repo';
import type { ReactNode } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { AppStateProvider, useApp } from '../state/AppState';
import { ClockProvider } from '../state/clock';
import { LogDoseFlow } from './LogDoseFlow';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));

const NOW = Date.parse('2026-12-06T04:30:00Z');
const ZONE = 'Australia/Sydney';

async function makeRepo() {
  const repo = new DemoRepo({ store: memoryStore(), zone: ZONE, now: () => NOW });
  const patients = await repo.listPatients();
  const owner = patients.find((p) => p.role === 'owner')!;
  const viewer = patients.find((p) => p.role === 'viewer')!;
  const data = await repo.loadMedicationData(owner.patient_id);
  const byReason = (r: string) => data.regimens.find((x) => x.as_needed_reason === r)!.id;
  return { repo, owner, viewer, cold: byReason('cold symptoms'), para: byReason('pain or fever') };
}

/** Like the root layout: screens appear once the patient list has loaded. */
function Ready(props: { children: ReactNode }) {
  return useApp().patient ? <>{props.children}</> : null;
}

function renderFlow(repo: HealthRepo, regimenId: string, onDone = jest.fn()) {
  render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 400, height: 800 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      <AppStateProvider repo={repo} client={new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } })}>
        <ClockProvider now={() => NOW}>
          <Ready><LogDoseFlow regimenId={regimenId} onDone={onDone} /></Ready>
        </ClockProvider>
      </AppStateProvider>
    </SafeAreaProvider>,
  );
  return onDone;
}

beforeEach(async () => {
  await AsyncStorage.clear();
});

test('a dose outside a recorded limit cannot be saved until it is acknowledged', async () => {
  const { repo, owner, cold } = await makeRepo();
  const spy = jest.spyOn(repo, 'logDose');
  renderFlow(repo, cold);
  expect(await screen.findByText('Check: outside a limit you recorded', {}, { timeout: 5000 })).toBeOnTheScreen();
  // The reasons are the engine's own wording.
  expect(screen.getByText(/^Minimum time between doses \(recorded source: Pack label, example pack, fictional\)/)).toBeOnTheScreen();
  expect(screen.queryByText(/back-dated/)).toBeNull();
  const save = screen.getByTestId('save-dose');
  expect(save).toBeDisabled();
  fireEvent.press(save);
  expect(spy).not.toHaveBeenCalled();

  fireEvent.press(screen.getByTestId('acknowledge'));
  await waitFor(() => expect(screen.getByTestId('save-dose')).toBeEnabled());
  fireEvent.press(screen.getByTestId('save-dose'));
  expect(await screen.findByTestId('log-dose-saved')).toBeOnTheScreen();
  expect(spy).toHaveBeenCalledWith(expect.objectContaining({ regimen_id: cold, acknowledge_over_limit: true, status: 'taken', units: 2 }));
  const id = (await (spy.mock.results[0]!.value as ReturnType<HealthRepo['logDose']>)).dose_event_id;
  const stored = (await repo.timeline(owner.patient_id, null, null)).find((r) => r.id === id)?.summary;
  expect(stored?.acknowledged_over_limit).toBe(true);
  expect(screen.getByTestId('saved-check')).toHaveTextContent(/This is the check stored with the record/);
});

test('a dose within recorded limits saves without any acknowledgement', async () => {
  const { repo, para } = await makeRepo();
  const spy = jest.spyOn(repo, 'logDose');
  renderFlow(repo, para);
  expect(await screen.findByText('Check: within your recorded limits')).toBeOnTheScreen();
  expect(screen.queryByTestId('acknowledge')).toBeNull();
  fireEvent.press(screen.getByTestId('save-dose'));
  expect(await screen.findByTestId('log-dose-saved')).toBeOnTheScreen();
  expect(spy).toHaveBeenCalledWith(expect.objectContaining({ acknowledge_over_limit: false }));
});

test('when the record disagrees, its result is shown and acknowledgement is asked for', async () => {
  const { repo, para } = await makeRepo();
  // The device says "within"; the authority says "outside" (it holds a dose the device does not).
  const serverCheck = {
    within_recorded_limits: false, next_allowed_at: '2026-12-06T08:00:00Z',
    reasons: [{ rule: 'min_interval' as const, limit_id: null, source: 'Dr Server (fictional)', earliest_at: '2026-12-06T08:00:00Z', detail: 'Recorded dose at 2026-12-06T04:00:00Z is less than the recorded minimum interval of 240 minutes from 2026-12-06T04:30:00Z' }],
    totals: [], warnings: [],
  };
  const calls: LogDoseRequest[] = [];
  const real = repo.logDose.bind(repo);
  repo.logDose = async (req) => {
    calls.push(req);
    if (!req.acknowledge_over_limit) throw new RepoError('needs_acknowledgement', 'outside', serverCheck);
    const res = await real({ ...req, acknowledge_over_limit: false });
    return { ...res, check: serverCheck };
  };
  renderFlow(repo, para);
  expect(await screen.findByText('Check: within your recorded limits')).toBeOnTheScreen();
  fireEvent.press(screen.getByTestId('save-dose'));
  expect(await screen.findByText("The record's check differs from this device's")).toBeOnTheScreen();
  expect(screen.getByText('Check: outside a limit you recorded')).toBeOnTheScreen();
  expect(screen.getByText(/recorded source: Dr Server \(fictional\)/)).toBeOnTheScreen();
  expect(screen.getByTestId('save-dose')).toBeDisabled();
  fireEvent.press(screen.getByTestId('acknowledge'));
  fireEvent.press(screen.getByTestId('save-dose'));
  expect(await screen.findByTestId('log-dose-saved')).toBeOnTheScreen();
  expect(calls.map((c) => c.acknowledge_over_limit)).toEqual([false, true]);
  // After saving, the stored (server) result is what is shown.
  expect(screen.getByTestId('saved-check')).toHaveTextContent(/Dr Server/);
});

test('changing the amount after a server answer clears it and the acknowledgement', async () => {
  const { repo, cold } = await makeRepo();
  renderFlow(repo, cold);
  await screen.findByText('Check: outside a limit you recorded');
  fireEvent.press(screen.getByTestId('acknowledge'));
  fireEvent.changeText(screen.getByTestId('units'), '1');
  await waitFor(() => expect(screen.getByTestId('save-dose')).toBeDisabled());
});

test('a viewer sees the check but no save button', async () => {
  const { repo, viewer } = await makeRepo();
  await AsyncStorage.setItem('medweb.selectedPatient.v1', viewer.patient_id);
  const data = await repo.loadMedicationData(viewer.patient_id);
  renderFlow(repo, data.regimens[0]!.id);
  expect(await screen.findByText('View only')).toBeOnTheScreen();
  expect(screen.queryByTestId('save-dose')).toBeNull();
});
