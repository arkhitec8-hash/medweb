/**
 * Problems (symptom threads) and each problem's story in date order (thread_story): entries,
 * episodes, what doctors have said (each with date and who said it), linked visits, procedures
 * and measurements. "Cause not known" is shown plainly; the app never offers a cause.
 */
import { router } from 'expo-router';
import { goBack } from '../lib/nav';
import { useState } from 'react';
import { View } from 'react-native';
import { RecordItem } from '../components/RecordItem';
import { AppText, Button, ButtonRow, Card, Choice, EmptyState, ErrorText, Field, LoadingText, Notice, Screen, Section, SwitchRow } from '../components/ui';
import { WhenPicker } from '../components/WhenPicker';
import { errorMessage } from '../data/errors';
import { isCalendarDate, localDate, deviceZone, formatDate } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useNow, useWhen } from '../state/clock';
import { useOpenEpisodes, useThreadStory, useThreads, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';
import { useNames } from './names';

export function ProblemsScreen(props: { selectedId?: string | null }) {
  const patient = usePatient();
  const q = useThreads(patient.patient_id);
  const episodes = useOpenEpisodes(patient.patient_id);
  const threads = [...(q.data ?? [])].sort((a, b) => (a.status === b.status ? a.title.localeCompare(b.title) : a.status === 'active' ? -1 : 1));
  return (
    <Screen title="Problems" testID="problems">
      <AppText variant="small">Symptoms that keep coming back, each with its own story.</AppText>
      {patient.writable ? (
        <ButtonRow>
          <Button label="Log a symptom" onPress={() => router.push('/log/symptom')} />
        </ButtonRow>
      ) : null}
      {q.isLoading ? <LoadingText /> : q.error ? <ErrorText error={q.error} /> : null}
      {q.data && threads.length === 0 ? <EmptyState>No problems recorded yet. Logging a symptom starts one.</EmptyState> : null}
      {threads.map((t) => {
        const open = (episodes.data ?? []).some((e) => e.thread_id === t.id);
        return (
          <Card key={t.id} style={props.selectedId === t.id ? { borderColor: colors.primary, borderWidth: 3 } : undefined}>
            <AppText variant="heading">{`${props.selectedId === t.id ? '▸ ' : ''}${t.title}`}</AppText>
            {t.body_site ? <AppText variant="small">{t.body_site}</AppText> : null}
            <AppText variant="label" color={t.cause_known ? colors.text : colors.attention}>{t.cause_known ? 'Cause known' : 'Cause not known'}</AppText>
            {t.status === 'resolved' ? <AppText variant="small">Resolved</AppText> : null}
            {open ? <AppText variant="label">Episode going on now</AppText> : null}
            <ButtonRow>
              <Button variant="secondary" label={props.selectedId === t.id ? 'Showing' : 'Open story'} accessibilityLabel={`Open the story of ${t.title}`} onPress={() => router.push({ pathname: '/problems/[threadId]', params: { threadId: t.id } })} />
            </ButtonRow>
          </Card>
        );
      })}
    </Screen>
  );
}

export function ThreadScreen(props: { threadId: string }) {
  const patient = usePatient();
  const { repo } = useApp();
  const story = useThreadStory(props.threadId);
  const threads = useThreads(patient.patient_id);
  const episodes = useOpenEpisodes(patient.patient_id);
  const names = useNames(patient.patient_id);
  const thread = threads.data?.find((t) => t.id === props.threadId);
  const setCause = useWrite((known: boolean) => repo.setThreadCauseKnown(props.threadId, known));
  const openEp = (episodes.data ?? []).find((e) => e.thread_id === props.threadId);
  const rows = (story.data ?? []).filter((r) => r.kind !== 'symptom_thread');
  const explanations = rows.filter((r) => r.kind === 'explanation');

  return (
    <Screen title={thread?.title ?? 'Problem'} testID="thread">
      {thread?.body_site ? <AppText variant="small">{thread.body_site}</AppText> : null}
      {thread ? (
        <Notice tone={thread.cause_known ? 'info' : 'attention'} title={thread.cause_known ? 'Cause known' : 'Cause not known'}>
          {thread.cause_known ? 'Marked as explained by a doctor. See what doctors have said below.' : 'No doctor has explained this yet, as far as the record shows.'}
        </Notice>
      ) : null}
      {patient.writable ? (
        <ButtonRow>
          <Button label="Log a symptom" onPress={() => router.push({ pathname: '/log/symptom', params: { threadId: props.threadId } })} />
          <Button variant="secondary" label={openEp ? 'End the episode' : 'Start an episode'} onPress={() => router.push({ pathname: '/log/episode', params: { threadId: props.threadId } })} />
          <Button variant="secondary" label="Add what a doctor said" onPress={() => router.push({ pathname: '/problems/explanation', params: { threadId: props.threadId } })} />
          <Button variant="secondary" label="Add a visit or event" onPress={() => router.push({ pathname: '/events/new', params: { threadId: props.threadId } })} />
        </ButtonRow>
      ) : null}

      <Section title="What doctors have said">
        {explanations.length === 0 ? <EmptyState>Nothing recorded yet.</EmptyState> : null}
        {explanations.map((r) => <RecordItem key={r.id} row={r} names={names} showKind={false} />)}
      </Section>

      <Section title="Story, oldest first">
        {story.isLoading ? <LoadingText /> : story.error ? <ErrorText error={story.error} /> : null}
        {story.data && rows.length === 0 ? <EmptyState>Nothing logged for this problem yet.</EmptyState> : null}
        {rows.map((r) => <RecordItem key={`${r.kind}-${r.id}`} row={r} names={names} />)}
      </Section>

      {patient.writable && thread ? (
        <View style={{ marginTop: space.xl }}>
          <SwitchRow
            label="A doctor has explained the cause"
            hint="Only you set this. The app never decides a cause."
            value={thread.cause_known}
            onChange={(v) => setCause.mutate(v)}
          />
          {setCause.error ? <AppText color={colors.attention}>{errorMessage(setCause.error)}</AppText> : null}
        </View>
      ) : null}
    </Screen>
  );
}

export function ExplanationScreen(props: { threadId: string }) {
  const patient = usePatient();
  const { repo } = useApp();
  const now = useNow();
  const [text, setText] = useState('');
  const [who, setWho] = useState('');
  const [date, setDate] = useState(localDate(now, deviceZone()));
  const [status, setStatus] = useState<'proposed' | 'confirmed' | 'ruled_out' | null>(null);
  const [tried, setTried] = useState(false);
  const save = useWrite(() => repo.addExplanation(patient.patient_id, {
    thread_id: props.threadId, text: text.trim(), said_by: who.trim(), stated_on: date.trim(), status: status ?? 'proposed', supersedes_id: null,
  }));
  const valid = text.trim() !== '' && who.trim() !== '' && isCalendarDate(date.trim()) && status !== null;
  return (
    <Screen title="What a doctor said" onSubmit={() => { setTried(true); if (valid && !save.isPending) save.mutate(undefined, { onSuccess: () => goBack() }); }} onEscape={() => goBack()}>
      <AppText variant="small">Write it down in their words. It is kept with the date and who said it.</AppText>
      <Field label="What they said" value={text} onChangeText={setText} multiline error={tried && !text.trim() ? 'Write what was said.' : null} />
      <Field label="Who said it" value={who} onChangeText={setWho} placeholder="For example: Dr Lee" error={tried && !who.trim() ? 'Say who said it.' : null} />
      <Field label="Date (YYYY-MM-DD)" value={date} onChangeText={setDate} hint={formatDate(now)} keyboardType="numbers-and-punctuation" error={tried && !isCalendarDate(date.trim()) ? 'Use the form YYYY-MM-DD.' : null} />
      <Choice label="They said it is" value={status} onChange={setStatus} options={[
        { value: 'proposed', label: 'A possibility' }, { value: 'confirmed', label: 'Confirmed' }, { value: 'ruled_out', label: 'Ruled out' },
      ]} />
      {tried && status === null ? <AppText color={colors.attention}>Choose one.</AppText> : null}
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save" disabled={save.isPending} onPress={() => { setTried(true); if (valid) save.mutate(undefined, { onSuccess: () => goBack() }); }} />
        <Button variant="secondary" label="Cancel" onPress={() => goBack()} />
      </ButtonRow>
    </Screen>
  );
}

/** Start or end an episode of a problem. */
export function EpisodeScreen(props: { threadId: string | null }) {
  const patient = usePatient();
  const { repo } = useApp();
  const now = useNow();
  const threads = useThreads(patient.patient_id);
  const episodes = useOpenEpisodes(patient.patient_id);
  const [threadId, setThreadId] = useState<string | null>(props.threadId);
  const [at, setAt] = useWhen(now);
  const open = (episodes.data ?? []).find((e) => e.thread_id === threadId) ?? null;
  const start = useWrite(() => repo.startEpisode(patient.patient_id, threadId as string, new Date(at).toISOString(), null));
  const end = useWrite(() => repo.endEpisode((open as { id: string }).id, new Date(at).toISOString()));
  const err = start.error ?? end.error;
  const active = (threads.data ?? []).filter((t) => t.status === 'active');
  return (
    <Screen title={open ? 'End an episode' : 'Start an episode'}>
      <AppText variant="small">An episode is one bout of a problem, from when it starts to when it settles.</AppText>
      {threads.isLoading ? <LoadingText /> : null}
      <Choice label="Problem" value={threadId} onChange={setThreadId} options={active.map((t) => ({ value: t.id, label: t.title }))} />
      {active.length === 0 && !threads.isLoading ? <EmptyState>Log a symptom first to start a problem.</EmptyState> : null}
      {open ? <Notice title="Going on now">{`Started ${formatDate(open.started_at)}.`}</Notice> : null}
      <WhenPicker label={open ? 'Ended' : 'Started'} value={at} onChange={setAt} now={now} />
      {err ? <AppText color={colors.attention}>{errorMessage(err)}</AppText> : null}
      <ButtonRow>
        <Button
          label={open ? 'Save end' : 'Save start'}
          disabled={!threadId || start.isPending || end.isPending}
          onPress={() => (open ? end : start).mutate(undefined, { onSuccess: () => goBack() })}
        />
        <Button variant="secondary" label="Cancel" onPress={() => goBack()} />
      </ButtonRow>
    </Screen>
  );
}
