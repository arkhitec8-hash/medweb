/**
 * Today: scheduled doses in time order with one-tap Taken / Skipped, as-needed medicines with the
 * dose-check line, running ingredient totals with the doses behind them, and missed doses listed
 * as missed (nothing more).
 */
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { AppText, Button, ButtonRow, Card, EmptyState, ErrorText, LoadingText, Notice, Screen, Section } from '../components/ui';
import { errorMessage, RepoError } from '../data/errors';
import type { MedicationData, ScheduledSlot } from '../data/rows';
import { useQueryClient } from '@tanstack/react-query';
import { describe, previewCheck, summaryLines } from '../lib/doseCheck';
import { regimenSummary, unitsText } from '../lib/format';
import { buildToday, totalLine, type ScheduledItem, type TotalItem } from '../lib/today';
import { deviceZone, formatDate, formatTime, relativeDay } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useNow } from '../state/clock';
import { useMedicationData, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

const STATUS_WORD: Record<ScheduledItem['status'], string> = {
  taken: 'Taken', skipped: 'Skipped', due: 'Due now', upcoming: 'Later today', nothing_recorded: 'Nothing recorded',
};

function openFlow(regimenId: string, opts: { at?: string; status?: 'taken' | 'skipped'; slot?: ScheduledSlot } = {}) {
  router.push({
    pathname: '/dose/[regimenId]',
    params: {
      regimenId,
      ...(opts.at ? { at: opts.at } : {}),
      ...(opts.status ? { status: opts.status } : {}),
      ...(opts.slot ? { slotDate: opts.slot.date, slotTime: opts.slot.time } : {}),
    },
  });
}

export function TodayScreen() {
  const patient = usePatient();
  const meds = useMedicationData(patient.patient_id);
  const now = useNow();
  return (
    <Screen title="Today" testID="today">
      <AppText variant="small">{formatDate(now)}</AppText>
      {meds.isLoading ? <LoadingText /> : meds.error || !meds.data ? <ErrorText error={meds.error} /> : <TodayBody data={meds.data} now={now} writable={patient.writable} />}
    </Screen>
  );
}

function TodayBody(props: { data: MedicationData; now: number; writable: boolean }) {
  const { data, now } = props;
  const { repo } = useApp();
  const model = useMemo(() => buildToday(data, now), [data, now]);
  const [last, setLast] = useState<{ id: string; text: string } | null>(null);
  const qc = useQueryClient();
  const log = useWrite(repo.logDose.bind(repo));
  const undo = useWrite((id: string) => repo.voidRecord('dose_event', id, 'Undone straight after logging'));
  const zoneDiffers = deviceZone() !== data.time_zone;

  const oneTap = (item: ScheduledItem, status: 'taken' | 'skipped') => {
    const at = new Date(now).toISOString();
    const units = Number(item.regimen.units_per_dose);
    if (status === 'taken') {
      const p = previewCheck(data, item.regimen.id, units, at, at);
      // Anything to read first (outside a limit, possible duplicate, check unavailable): open the full flow.
      if (p.kind !== 'result' || !p.result.within_recorded_limits || p.result.warnings.includes('duplicate_recent') || p.approximations.length > 0) {
        openFlow(item.regimen.id, { status: 'taken', slot: item.slot });
        return;
      }
    }
    log.mutate(
      { regimen_id: item.regimen.id, units, taken_at: null, time_zone: deviceZone(), status, note: null, acknowledge_over_limit: false, scheduled_slot: item.slot },
      {
        onSuccess: (res) => setLast({ id: res.dose_event_id, text: `${item.medication.name}: ${status} at ${formatTime(at)}.` }),
        onError: (e) => {
          if (e instanceof RepoError && e.code === 'needs_acknowledgement') openFlow(item.regimen.id, { at, status: 'taken', slot: item.slot });
          // Someone else may have recorded this time meanwhile: refresh so it shows.
          if (e instanceof RepoError && e.code === 'slot_already_logged') void qc.invalidateQueries({ queryKey: ['meds'] });
        },
      },
    );
  };

  return (
    <View>
      {last ? (
        <Notice tone="ok" title="Recorded" testID="last-logged">
          <AppText>{last.text}</AppText>
          <ButtonRow>
            <Button compact variant="secondary" label="Undo" accessibilityLabel={`Undo: ${last.text}`} onPress={() => undo.mutate(last.id, { onSuccess: () => setLast(null) })} />
            <Button compact variant="quiet" label="Close" onPress={() => setLast(null)} />
          </ButtonRow>
        </Notice>
      ) : null}
      {log.error && !(log.error instanceof RepoError && log.error.code === 'needs_acknowledgement') ? (
        <Notice tone="attention" title="Not saved">{errorMessage(log.error)}</Notice>
      ) : null}
      {model.problems.map((p) => <Notice key={p} tone="attention" title="Could not read part of the record">{p}</Notice>)}

      <Section title="Scheduled">
        {zoneDiffers ? (
          <AppText variant="small">{`Scheduled times are in the record's time zone (${data.time_zone}). This device is set to ${deviceZone()}.`}</AppText>
        ) : null}
        {model.scheduled.length === 0 ? <EmptyState>No scheduled medicines recorded for today.</EmptyState> : null}
        {model.scheduled.map((item) => (
          <ScheduledRow key={item.key} item={item} writable={props.writable} busy={log.isPending} onTap={oneTap} />
        ))}
      </Section>

      <Section title="As needed">
        {model.asNeeded.length === 0 ? <EmptyState>No as-needed medicines recorded.</EmptyState> : null}
        {model.asNeeded.map((a) => {
          const lines = a.preview.kind === 'result' ? summaryLines(describe(a.preview.result, data)) : [];
          const outside = a.preview.kind === 'result' && !a.preview.result.within_recorded_limits;
          return (
            <Card key={a.regimen.id} testID={`prn-${a.regimen.id}`}>
              <AppText variant="heading">{a.medication.name}</AppText>
              <AppText variant="small">{regimenSummary(a.regimen, a.medication)}</AppText>
              <View style={{ marginTop: space.sm, gap: space.xs }}>
                <AppText variant="label" color={outside ? colors.attention : colors.ok}>
                  {outside ? 'Now: outside a recorded limit' : 'Now: within recorded limits'}
                </AppText>
                {lines.map((l) => <AppText key={l}>{l}</AppText>)}
                {a.preview.kind === 'unavailable' ? <AppText color={colors.attention}>{`Could not check on this device: ${a.preview.message}`}</AppText> : null}
              </View>
              {props.writable ? (
                <ButtonRow>
                  <Button label="Log a dose" accessibilityLabel={`Log a dose of ${a.medication.name}`} onPress={() => openFlow(a.regimen.id)} />
                </ButtonRow>
              ) : null}
            </Card>
          );
        })}
      </Section>

      <Section title="Ingredient totals">
        {model.totals.length === 0 ? <EmptyState>No limits recorded yet, so there are no totals to compare.</EmptyState> : null}
        {model.totals.map((t) => <TotalCard key={t.limit_id} total={t} />)}
        {model.noLimitRecorded.length > 0 ? (
          <AppText variant="small" style={{ marginTop: space.sm }}>
            {`No limit across all products is recorded for: ${model.noLimitRecorded.join(', ')}.`}
          </AppText>
        ) : null}
      </Section>
    </View>
  );
}

function ScheduledRow(props: { item: ScheduledItem; writable: boolean; busy: boolean; onTap: (i: ScheduledItem, s: 'taken' | 'skipped') => void }) {
  const { item } = props;
  const when = item.event ? ` at ${formatTime(item.event.taken_at)}` : '';
  const label = `${item.local_time}, ${item.medication.name}, ${unitsText(item.regimen.units_per_dose, item.medication.unit_label)}. ${STATUS_WORD[item.status]}${when}.`;
  const missed = item.status === 'nothing_recorded';
  return (
    <Card testID={`sched-${item.key}`} accessibilityLabel={label}>
      <View style={{ flexDirection: 'row', gap: space.md, alignItems: 'flex-start' }}>
        <AppText variant="heading" style={{ minWidth: 64 }}>{item.local_time}</AppText>
        <View style={{ flex: 1 }}>
          <AppText variant="label">{item.medication.name}</AppText>
          <AppText variant="small">{unitsText(item.regimen.units_per_dose, item.medication.unit_label)}</AppText>
          <AppText variant="label" color={missed ? colors.attention : item.status === 'taken' ? colors.ok : colors.muted}>
            {`${item.status === 'taken' ? '✓ ' : ''}${STATUS_WORD[item.status]}${when}`}
          </AppText>
          {item.matchedBy === 'nearest' ? <AppText variant="small">Logged without a scheduled time; shown at the nearest one.</AppText> : null}
          {item.resolution !== 'exact' ? <AppText variant="small">Clocks change today; this time follows the change.</AppText> : null}
        </View>
      </View>
      {props.writable && (item.status === 'due' || item.status === 'upcoming') ? (
        <ButtonRow>
          <Button label="Taken" disabled={props.busy} accessibilityLabel={`Taken now: ${item.medication.name}, ${item.local_time}`} onPress={() => props.onTap(item, 'taken')} testID={`taken-${item.key}`} />
          <Button variant="secondary" label="Skipped" disabled={props.busy} accessibilityLabel={`Skipped: ${item.medication.name}, ${item.local_time}`} onPress={() => props.onTap(item, 'skipped')} />
          <Button variant="quiet" label="Other time" accessibilityLabel={`Record ${item.medication.name} at another time`} onPress={() => openFlow(item.regimen.id, { slot: item.slot })} />
        </ButtonRow>
      ) : null}
      {props.writable && missed ? (
        <ButtonRow>
          <Button variant="secondary" label="Record what happened" accessibilityLabel={`Record what happened for ${item.medication.name} at ${item.local_time}`} onPress={() => openFlow(item.regimen.id, { at: item.at, slot: item.slot })} />
        </ButtonRow>
      ) : null}
    </Card>
  );
}

function TotalCard(props: { total: TotalItem }) {
  const [open, setOpen] = useState(false);
  const t = props.total;
  return (
    <Card testID={`total-${t.ingredient}`}>
      <AppText variant="label">{totalLine(t)}</AppText>
      <AppText variant="small">{`Recorded limit from: ${t.source}`}</AppText>
      {t.contributing.length > 0 ? (
        <Button compact variant="quiet" style={{ alignSelf: 'flex-start' }} label={open ? 'Hide doses' : `Show the ${t.contributing.length} doses counted`} onPress={() => setOpen(!open)} />
      ) : null}
      {open ? t.contributing.map((c) => (
        <AppText key={c.event.id} variant="small">
          {`${relativeDay(c.event.taken_at, Date.now())} ${formatTime(c.event.taken_at)} · ${c.medication?.name ?? 'Medicine'} · ${unitsText(c.event.units, c.medication?.unit_label ?? 'unit')}`}
        </AppText>
      )) : null}
    </Card>
  );
}
