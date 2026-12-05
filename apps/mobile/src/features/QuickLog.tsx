/**
 * Quick log: a symptom, a measurement or an episode in a few taps. Time defaults to now.
 */
import { router } from 'expo-router';
import { goBack } from '../lib/nav';
import { useState } from 'react';
import { View } from 'react-native';
import { AppText, Button, ButtonRow, Choice, Field, LoadingText, MoreDetails, Notice, Screen } from '../components/ui';
import { WhenPicker } from '../components/WhenPicker';
import { errorMessage } from '../data/errors';
import { relativeDay, formatTime } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useNow, useWhen } from '../state/clock';
import { useOpenEpisodes, useThreads, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

export function QuickLogHub() {
  const patient = usePatient();
  if (!patient.writable) {
    return (
      <Screen title="Log">
        <Notice title="View only">You can see this record but not add to it.</Notice>
      </Screen>
    );
  }
  const big = { style: { marginTop: space.md } };
  return (
    <Screen title="Log" testID="quick-log">
      <AppText variant="small">What would you like to record?</AppText>
      <Button {...big} label="Symptom" hint="How a problem feels right now" onPress={() => router.push('/log/symptom')} testID="log-symptom" />
      <Button {...big} label="Measurement" hint="Temperature, weight, oxygen and similar" onPress={() => router.push('/log/measurement')} testID="log-measurement" />
      <Button {...big} label="Episode start or end" onPress={() => router.push('/log/episode')} />
      <Button {...big} variant="secondary" label="Medicine dose" hint="Opens Today" onPress={() => router.navigate('/')} />
      <Button {...big} variant="secondary" label="Visit, procedure, test or hospital stay" onPress={() => router.push('/events/new')} />
    </Screen>
  );
}

/** "When: now" with the full picker only if asked for. */
function CompactWhen(props: { value: number; onChange: (ms: number) => void; now: number; label?: string }) {
  const [open, setOpen] = useState(false);
  const isNow = Math.abs(props.value - props.now) < 60_000;
  if (open) return <WhenPicker label={props.label} value={props.value} onChange={props.onChange} now={props.now} />;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: space.sm, marginTop: space.lg }}>
      <AppText variant="label">{`${props.label ?? 'When'}: ${isNow ? 'now' : `${relativeDay(props.value, props.now)} at ${formatTime(props.value)}`}`}</AppText>
      <Button compact variant="quiet" label="Change time" onPress={() => setOpen(true)} />
    </View>
  );
}

const NEW = '__new__';
const SEVERITIES = Array.from({ length: 11 }, (_, i) => ({ value: String(i), label: String(i) }));

export function SymptomLogScreen(props: { threadId: string | null }) {
  const patient = usePatient();
  const { repo } = useApp();
  const now = useNow();
  const threads = useThreads(patient.patient_id);
  const episodes = useOpenEpisodes(patient.patient_id);
  const [threadId, setThreadId] = useState<string | null>(props.threadId);
  const [newTitle, setNewTitle] = useState('');
  const [bodySite, setBodySite] = useState('');
  const [severity, setSeverity] = useState<string | null>(null);
  const [character, setCharacter] = useState('');
  const [better, setBetter] = useState('');
  const [worse, setWorse] = useState('');
  const [note, setNote] = useState('');
  const [at, setAt] = useWhen(now);
  const active = (threads.data ?? []).filter((t) => t.status === 'active');
  const openEpisode = (episodes.data ?? []).find((e) => e.thread_id === threadId) ?? null;
  const opt = (s: string) => (s.trim() ? s.trim() : null);

  const save = useWrite(async () => {
    let tid = threadId;
    if (tid === NEW) {
      tid = await repo.createThread(patient.patient_id, { title: newTitle.trim(), body_site: opt(bodySite), onset_at: new Date(at).toISOString(), note: null });
    }
    return repo.logSymptomEntry({
      thread_id: tid as string, severity: severity === null ? null : Number(severity), recorded_at: new Date(at).toISOString(),
      character: opt(character), better_with: opt(better), worse_with: opt(worse), note: opt(note), episode_id: openEpisode?.id ?? null,
    });
  });
  const ready = threadId !== null && (threadId !== NEW || newTitle.trim() !== '');

  return (
    <Screen title="Log a symptom" testID="symptom-log" onSubmit={() => { if (ready && !save.isPending) save.mutate(undefined, { onSuccess: () => goBack() }); }} onEscape={() => goBack()}>
      {threads.isLoading ? <LoadingText /> : null}
      <Choice
        label="Which problem?"
        value={threadId}
        onChange={setThreadId}
        options={[...active.map((t) => ({ value: t.id, label: t.title })), { value: NEW, label: '+ Something new' }]}
        testID="thread"
      />
      {threadId === NEW ? (
        <View>
          <Field label="Name it in a few words" value={newTitle} onChangeText={setNewTitle} placeholder="For example: Night sweats" autoFocus />
          <Field label="Where in the body (optional)" value={bodySite} onChangeText={setBodySite} />
        </View>
      ) : null}
      {openEpisode ? <AppText variant="small">This will be added to the episode going on now.</AppText> : null}
      <Choice label="How bad, from 0 (none) to 10 (worst)" value={severity} onChange={setSeverity} options={SEVERITIES} testID="severity" />
      <CompactWhen value={at} onChange={setAt} now={now} />
      <MoreDetails label="details">
        <Field label="What it feels like" value={character} onChangeText={setCharacter} placeholder="For example: sharp, burning, shivery" />
        <Field label="Better with" value={better} onChangeText={setBetter} />
        <Field label="Worse with" value={worse} onChangeText={setWorse} />
        <Field label="Note" value={note} onChangeText={setNote} multiline />
      </MoreDetails>
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save" disabled={!ready || save.isPending} onPress={() => save.mutate(undefined, { onSuccess: () => goBack() })} testID="save-symptom" />
        <Button variant="secondary" label="Cancel" onPress={() => goBack()} />
      </ButtonRow>
    </Screen>
  );
}

const MEASURES = [
  { value: 'temperature', label: 'Temperature', unit: '°C' },
  { value: 'oxygen_saturation', label: 'Oxygen saturation', unit: '%' },
  { value: 'heart_rate', label: 'Heart rate', unit: 'beats/min' },
  { value: 'weight', label: 'Weight', unit: 'kg' },
  { value: 'respiratory_rate', label: 'Breathing rate', unit: 'breaths/min' },
  { value: 'blood_glucose', label: 'Blood glucose', unit: 'mmol/L' },
  { value: 'other', label: 'Other', unit: '' },
] as const;

export function MeasurementLogScreen() {
  const patient = usePatient();
  const { repo } = useApp();
  const now = useNow();
  const episodes = useOpenEpisodes(patient.patient_id);
  const [kind, setKind] = useState<string | null>(null);
  const [otherName, setOtherName] = useState('');
  const [otherUnit, setOtherUnit] = useState('');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [at, setAt] = useWhen(now);
  const spec = MEASURES.find((m) => m.value === kind);
  const unit = kind === 'other' ? otherUnit.trim() : spec?.unit ?? '';
  const kindKey = kind === 'other' ? otherName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') : kind;
  const v = Number(value.replace(',', '.'));
  const ready = !!kindKey && /^[a-z]/.test(kindKey) && unit !== '' && value.trim() !== '' && Number.isFinite(v);
  const openEpisode = (episodes.data ?? [])[0] ?? null;
  const save = useWrite(() => repo.logMeasurement(patient.patient_id, {
    kind: kindKey as string, value: v, unit, measured_at: new Date(at).toISOString(), note: note.trim() || null,
    episode_id: episodes.data?.length === 1 ? openEpisode?.id ?? null : null,
  }));
  return (
    <Screen title="Log a measurement" testID="measurement-log" onSubmit={() => { if (ready && !save.isPending) save.mutate(undefined, { onSuccess: () => goBack() }); }} onEscape={() => goBack()}>
      <Choice label="What" value={kind} onChange={setKind} options={MEASURES.map((m) => ({ value: m.value, label: m.label }))} testID="measure" />
      {kind === 'other' ? (
        <View>
          <Field label="Name" value={otherName} onChangeText={setOtherName} placeholder="For example: drain output" />
          <Field label="Unit" value={otherUnit} onChangeText={setOtherUnit} placeholder="For example: mL" />
        </View>
      ) : null}
      {kind ? <Field label="Value" unit={unit || undefined} value={value} onChangeText={setValue} keyboardType="decimal-pad" autoFocus testID="measure-value" /> : null}
      <CompactWhen value={at} onChange={setAt} now={now} />
      <MoreDetails label="a note">
        <Field label="Note" value={note} onChangeText={setNote} multiline />
      </MoreDetails>
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save" disabled={!ready || save.isPending} onPress={() => save.mutate(undefined, { onSuccess: () => goBack() })} testID="save-measurement" />
        <Button variant="secondary" label="Cancel" onPress={() => goBack()} />
      </ButtonRow>
    </Screen>
  );
}
