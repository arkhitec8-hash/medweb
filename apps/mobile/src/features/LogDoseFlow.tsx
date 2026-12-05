/**
 * Log a dose. The check is shown before saving. A dose outside a recorded limit needs an explicit
 * acknowledgement. The database's check (log_dose) decides: if it disagrees with the device, its
 * result is shown, and acknowledgement is asked for again if it says the dose is outside a limit.
 */
import type { CheckResult } from '@medweb/dose-engine';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { DoseCheckView } from '../components/DoseCheckView';
import { WhenPicker } from '../components/WhenPicker';
import { AppText, Button, ButtonRow, Choice, ErrorText, Field, LoadingText, MoreDetails, Notice, Screen, SwitchRow } from '../components/ui';
import { errorMessage, RepoError } from '../data/errors';
import type { MedicationData, ScheduledSlot } from '../data/rows';
import { previewCheck, resultsDiffer } from '../lib/doseCheck';
import { regimenRules, regimenSummary, unitsText } from '../lib/format';
import { deviceZone, formatCalendarDate, formatDateTime, isTooFarInFuture } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useNow, useWhen } from '../state/clock';
import { useMedicationData, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

type Status = 'taken' | 'skipped';

export function LogDoseFlow(props: { regimenId: string; at?: string | null; status?: Status | null; slot?: ScheduledSlot | null; onDone: () => void }) {
  const patient = usePatient();
  const meds = useMedicationData(patient.patient_id);
  if (meds.isLoading) return <Screen><LoadingText /></Screen>;
  if (meds.error || !meds.data) return <Screen><ErrorText error={meds.error} /></Screen>;
  return <LogDoseForm {...props} data={meds.data} writable={patient.writable} />;
}

function parseUnits(text: string): number | null {
  const v = Number(text.replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(v) && v > 0 ? v : null;
}

function LogDoseForm(props: {
  regimenId: string; at?: string | null; status?: Status | null; slot?: ScheduledSlot | null; onDone: () => void; data: MedicationData; writable: boolean;
}) {
  const { repo } = useApp();
  const now = useNow();
  const { data } = props;
  const regimen = data.regimens.find((r) => r.id === props.regimenId);
  const med = regimen ? data.medications.find((m) => m.id === regimen.medication_id) : undefined;

  const [status, setStatus] = useState<Status>(props.status ?? 'taken');
  // The regimen's own recorded dose, as the person entered it from their instructions.
  const [unitsTextValue, setUnitsText] = useState(regimen ? String(Number(regimen.units_per_dose)) : '');
  // "Now" follows the clock until the person picks another time.
  const [atMs, setAtMs, atIsNow] = useWhen(now, props.at ? Date.parse(props.at) : null);
  const [note, setNote] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [serverCheck, setServerCheck] = useState<CheckResult | null>(null);
  const [saved, setSaved] = useState<{ check: CheckResult | null; local: CheckResult | null; status: Status; at: number } | null>(null);

  const units = parseUnits(unitsTextValue);
  const nowIso = new Date(now).toISOString();
  const atIso = new Date(atMs).toISOString();
  const preview = useMemo(
    () => (regimen && units !== null && status === 'taken' ? previewCheck(data, regimen.id, units, atIso, nowIso) : null),
    [data, regimen, units, atIso, nowIso, status],
  );
  const local = preview?.kind === 'result' ? preview.result : null;
  // The authority's answer wins once we have it for these exact inputs.
  const shown = serverCheck ?? local;
  const outside = status === 'taken' && shown !== null && !shown.within_recorded_limits;
  const future = isTooFarInFuture(atMs, now);

  const log = useWrite((ack: boolean) => repo.logDose({
    regimen_id: props.regimenId, units: units as number, taken_at: atIsNow ? null : atIso, time_zone: deviceZone(), status,
    note: note.trim() || null, acknowledge_over_limit: ack, scheduled_slot: props.slot ?? null,
  }));

  if (!regimen || !med) return <Screen title="Log a dose"><Notice tone="attention" title="Not found">This medicine is not in the record.</Notice></Screen>;

  const resetServer = () => {
    setServerCheck(null);
    setAcknowledged(false);
  };

  if (saved) {
    return (
      <Screen title="Saved" testID="log-dose-saved">
        <Notice tone="ok" title="Recorded">
          {`${med.name}: ${saved.status === 'taken' ? 'taken' : 'skipped'}, ${formatDateTime(saved.at)}.`}
        </Notice>
        {saved.check ? (
          <>
            {resultsDiffer(saved.local, saved.check) ? (
              <Notice tone="info" title="The record's check differs from this device's">
                The check stored with the record is shown below. It is the one that counts.
              </Notice>
            ) : null}
            <DoseCheckView result={saved.check} data={data} origin="server" testID="saved-check" />
          </>
        ) : null}
        <ButtonRow>
          <Button label="Done" onPress={props.onDone} testID="log-dose-done" />
        </ButtonRow>
      </Screen>
    );
  }

  const save = () => {
    if (units === null || future) return;
    log.mutate(outside && acknowledged, {
      onSuccess: (res) => setSaved({ check: res.check, local, status, at: atMs }),
      onError: (e) => {
        if (e instanceof RepoError && e.code === 'needs_acknowledgement' && e.check) {
          setServerCheck(e.check);
          setAcknowledged(false);
        }
      },
    });
  };

  const canSave = props.writable && units !== null && !future && !log.isPending && (!outside || acknowledged);
  const duplicate = status === 'taken' && shown?.warnings.includes('duplicate_recent');

  return (
    <Screen title={med.name} testID="log-dose" onSubmit={() => { if (canSave) save(); }} onEscape={props.onDone}>
      <AppText variant="small">{regimenSummary(regimen, med)}</AppText>
      {regimenRules(regimen).map((l) => <AppText key={l} variant="small">{l}</AppText>)}
      {props.slot ? (
        <Notice title="For a scheduled time" testID="slot-notice">
          {`This records the ${props.slot.time} dose on ${formatCalendarDate(props.slot.date)}.`}
        </Notice>
      ) : null}
      {regimen.status !== 'active' ? <Notice tone="info" title="This regimen has ended">{'It can still be used to record a dose taken before it ended.'}</Notice> : null}
      {!props.writable ? <Notice title="View only">You can see this record but not add to it.</Notice> : null}

      <Choice
        label="What happened"
        value={status}
        onChange={(v) => { setStatus(v); resetServer(); }}
        options={[{ value: 'taken', label: 'Taken' }, { value: 'skipped', label: 'Skipped' }]}
        testID="status"
      />
      <Field
        label="How much"
        unit={med.unit_label}
        value={unitsTextValue}
        onChangeText={(t) => { setUnitsText(t); resetServer(); }}
        keyboardType="decimal-pad"
        error={units === null ? `Enter the number of ${med.unit_label} units, more than 0.` : null}
        testID="units"
      />
      <WhenPicker value={atMs} onChange={(ms) => { setAtMs(ms); resetServer(); }} now={now} testID="when" />
      <MoreDetails label="a note">
        <Field label="Note" value={note} onChangeText={setNote} multiline />
      </MoreDetails>

      {status === 'taken' ? (
        <View style={{ marginTop: space.lg }}>
          <AppText variant="heading">Check before saving</AppText>
          {preview?.kind === 'future_dated' ? <Notice tone="attention" title="Time is ahead">That time is more than 5 minutes ahead.</Notice> : null}
          {preview?.kind === 'unavailable' ? (
            <Notice tone="attention" title="Could not check on this device">{`${preview.message} The record will check it when you save.`}</Notice>
          ) : null}
          {serverCheck && resultsDiffer(local, serverCheck) ? (
            <Notice tone="info" title="The record's check differs from this device's">
              The record found something this device did not have. Its result is shown below.
            </Notice>
          ) : null}
          {duplicate ? <Notice tone="attention" title="Possible duplicate">Another dose of this medicine is recorded within 2 minutes of this time.</Notice> : null}
          {shown ? <DoseCheckView result={shown} data={data} origin={serverCheck ? 'server' : 'device'} testID="dose-check" /> : null}
          {preview?.kind === 'result' && preview.approximations.length > 0 && !serverCheck ? (
            <AppText variant="small">This device may not hold every dose for this check; the record checks again when you save.</AppText>
          ) : null}
          {outside ? (
            <SwitchRow
              label="I have read the above. Record this dose as taken, outside my recorded limits."
              value={acknowledged}
              onChange={setAcknowledged}
              testID="acknowledge"
            />
          ) : null}
        </View>
      ) : null}

      {log.error && !(log.error instanceof RepoError && log.error.code === 'needs_acknowledgement') ? (
        <AppText color={colors.attention} variant="label">{errorMessage(log.error)}</AppText>
      ) : null}
      {props.writable ? (
        <ButtonRow>
          <Button
            label={log.isPending ? 'Saving…' : status === 'taken' ? `Save: ${units !== null ? unitsText(units, med.unit_label) : ''} taken` : 'Save: skipped'}
            variant={outside ? 'attention' : 'primary'}
            disabled={!canSave}
            onPress={save}
            hint={outside && !acknowledged ? 'Turn on the acknowledgement first' : undefined}
            testID="save-dose"
          />
          <Button variant="secondary" label="Cancel" onPress={props.onDone} />
        </ButtonRow>
      ) : null}
    </Screen>
  );
}
