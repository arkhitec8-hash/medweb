import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { demoRepo, renderWithApp } from '../test/render';
import { RecordSettingsScreen } from './RecordSettings';
import { LogDoseFlow } from './LogDoseFlow';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('expo-router', () => ({ router: { replace: jest.fn(), push: jest.fn(), navigate: jest.fn(), back: jest.fn(), canGoBack: () => false } }));

beforeEach(async () => {
  await AsyncStorage.clear();
});

test('an invite code is shown once after creating it, and the invite is listed', async () => {
  const { repo, owner } = await demoRepo();
  renderWithApp(repo, <RecordSettingsScreen />);
  await screen.findByText('Who can see this record', {}, { timeout: 5000 });
  expect(await screen.findByText('Sam Sample (fictional carer)')).toBeOnTheScreen();
  expect(screen.getByTestId('create-invite')).toBeDisabled();
  fireEvent.press(screen.getByTestId('invite-role-carer'));
  fireEvent.press(screen.getByTestId('create-invite'));
  const notice = await screen.findByTestId('invite-code');
  expect(notice).toHaveTextContent(/[A-Z0-9]{5}-[A-Z0-9]{5}/);
  expect(notice).toHaveTextContent(/will not be shown again/);
  await waitFor(async () => expect(await repo.listInvites(owner.patient_id)).toHaveLength(1));
  fireEvent.press(screen.getByText('I have noted it, hide it'));
  expect(screen.queryByTestId('invite-code')).toBeNull();
});

test('erasing needs the typed word, says it cannot be undone, and passes the record id to the database', async () => {
  const { repo, owner } = await demoRepo();
  const spy = jest.spyOn(repo, 'erasePatient');
  renderWithApp(repo, <RecordSettingsScreen />);
  fireEvent.press(await screen.findByText('Erase this record…', {}, { timeout: 5000 }));
  expect(screen.getByText('This cannot be undone')).toBeOnTheScreen();
  expect(screen.getByText(/Backups of the service are kept for a retention period/)).toBeOnTheScreen();
  expect(screen.getByTestId('erase')).toBeDisabled();
  fireEvent.changeText(screen.getByTestId('erase-confirm'), 'eras');
  expect(screen.getByTestId('erase')).toBeDisabled();
  fireEvent.changeText(screen.getByTestId('erase-confirm'), 'erase');
  expect(screen.getByTestId('erase')).toBeEnabled();
  fireEvent.press(screen.getByTestId('erase'));
  await waitFor(() => expect(spy).toHaveBeenCalledWith(owner.patient_id, owner.patient_id));
  expect((await repo.listPatients()).map((p) => p.patient_id)).not.toContain(owner.patient_id);
});

test('a viewer sees no sharing controls, only the invite-code box', async () => {
  const { repo, viewer } = await demoRepo();
  await AsyncStorage.setItem('medweb.selectedPatient.v1', viewer.patient_id);
  renderWithApp(repo, <RecordSettingsScreen />);
  expect(await screen.findByText('Owner only', {}, { timeout: 5000 })).toBeOnTheScreen();
  expect(screen.queryByTestId('create-invite')).toBeNull();
  expect(screen.getByTestId('invite-input')).toBeOnTheScreen();
});

test('a dose logged for a scheduled time carries its slot, and a second one for the same slot is refused plainly', async () => {
  const { repo, owner } = await demoRepo();
  const data = await repo.loadMedicationData(owner.patient_id);
  const oxy = data.regimens.find((r) => r.status === 'active' && r.schedule_times?.includes('19:00:00'))!;
  const spy = jest.spyOn(repo, 'logDose');
  const slot = { date: '2026-12-06', time: '07:00' };
  renderWithApp(repo, <LogDoseFlow regimenId={oxy.id} slot={slot} status="skipped" onDone={jest.fn()} />);
  expect(await screen.findByTestId('slot-notice', {}, { timeout: 5000 })).toHaveTextContent(/07:00 dose on 6 Dec 2026/);
  fireEvent.press(screen.getByTestId('save-dose'));
  await screen.findByTestId('log-dose-saved');
  expect(spy).toHaveBeenCalledWith(expect.objectContaining({ scheduled_slot: slot, status: 'skipped' }));
  await expect(repo.logDose({ ...spy.mock.calls[0]![0], taken_at: null })).rejects.toMatchObject({ code: 'slot_already_logged', message: expect.stringMatching(/already recorded for this scheduled time/) });
});
