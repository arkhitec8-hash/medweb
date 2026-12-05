/** Everything for the person in date order (patient_timeline), filterable by kind, and one entry in full. */
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { RecordItem } from '../components/RecordItem';
import { VoidControl } from '../components/VoidControl';
import { AppText, Button, ButtonRow, Card, Choice, EmptyState, ErrorText, LoadingText, Notice, Screen, Section } from '../components/ui';
import { errorMessage } from '../data/errors';
import type { TimelineKind, TimelineRow, VoidableTable } from '../data/rows';
import { describeRecord, KIND_LABEL, LOG_KINDS } from '../lib/format';
import { formatDateTime } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useTimeline, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';
import { useNames } from './names';

export const FILTERS: { value: string; label: string; kinds: TimelineKind[] | null }[] = [
  { value: 'all', label: 'Everything', kinds: null },
  { value: 'doses', label: 'Doses', kinds: ['dose_event'] },
  { value: 'symptoms', label: 'Symptoms', kinds: ['symptom_entry', 'symptom_thread', 'episode'] },
  { value: 'measurements', label: 'Measurements', kinds: ['measurement'] },
  { value: 'visits', label: 'Visits and what was said', kinds: ['encounter', 'explanation', 'hospital_stay'] },
  { value: 'procedures', label: 'Procedures and treatment', kinds: ['procedure', 'treatment_cycle', 'device_line'] },
  { value: 'tests', label: 'Tests', kinds: ['test_result'] },
  { value: 'medicines', label: 'Medicine changes', kinds: ['medication', 'regimen', 'dose_limit'] },
];

const RANGES = [7, 30, 365];

export function TimelineScreen(props: { selected: { kind: string; id: string } | null }) {
  const patient = usePatient();
  const [filter, setFilter] = useState('all');
  const [rangeIx, setRangeIx] = useState(0);
  const days = rangeIx < RANGES.length ? RANGES[rangeIx]! : null;
  const q = useTimeline(patient.patient_id, days);
  const names = useNames(patient.patient_id);
  const kinds = FILTERS.find((f) => f.value === filter)?.kinds ?? null;
  // Newest first for reading; each item still shows its own date and time.
  const rows = useMemo(() => (q.data ?? []).filter((r) => !kinds || kinds.includes(r.kind)).slice().reverse(), [q.data, kinds]);
  return (
    <Screen title="Timeline" testID="timeline">
      {patient.writable ? (
        <ButtonRow>
          <Button variant="secondary" label="Add a visit or event" onPress={() => router.push('/events/new')} />
        </ButtonRow>
      ) : null}
      <Choice label="Show" value={filter} onChange={setFilter} options={FILTERS.map((f) => ({ value: f.value, label: f.label }))} testID="filter" />
      <AppText variant="small" style={{ marginTop: 8 }}>{days === null ? 'All dates, newest first.' : `The last ${days} days, newest first.`}</AppText>
      {q.isLoading ? <LoadingText /> : q.error ? <ErrorText error={q.error} /> : null}
      {q.data && rows.length === 0 ? <EmptyState>Nothing of this kind in this period.</EmptyState> : null}
      {rows.map((r) => (
        <RecordItem key={`${r.kind}-${r.id}`} row={r} names={names} openable
          selected={props.selected?.kind === r.kind && props.selected.id === r.id} />
      ))}
      {days !== null ? (
        <ButtonRow>
          <Button variant="secondary" label="Show earlier" onPress={() => setRangeIx(rangeIx + 1)} />
        </ButtonRow>
      ) : null}
    </Screen>
  );
}

interface LinkRef { link_id: string; relation: string; direction: 'to' | 'from'; table: string; id: string }

/** One entry in full, with what it is linked to. Reached by its own URL, so it reloads by itself. */
export function RecordDetailScreen(props: { kind: string; id: string }) {
  const patient = usePatient();
  const { repo } = useApp();
  const all = useTimeline(patient.patient_id, null);
  const names = useNames(patient.patient_id);
  const unlink = useWrite((linkId: string) => repo.unlinkRecords(linkId, 'Unlinked by the person'));
  if (all.isLoading) return <Screen><LoadingText /></Screen>;
  if (all.error) return <Screen><ErrorText error={all.error} /></Screen>;
  const byKey = new Map((all.data ?? []).map((r) => [`${r.kind}:${r.id}`, r]));
  const row = byKey.get(`${props.kind}:${props.id}`);
  if (!row) {
    return (
      <Screen title="Entry">
        <Notice title="Not on the timeline">This entry is not in the record. It may have been corrected (voided) or the address may be wrong.</Notice>
      </Screen>
    );
  }
  const d = describeRecord(row.kind, row.summary, names);
  const links = (Array.isArray(row.summary.links) ? row.summary.links : []) as LinkRef[];
  return (
    <Screen title={KIND_LABEL[row.kind]} testID="record-detail">
      <AppText variant="small">{formatDateTime(row.at)}</AppText>
      <AppText variant="heading">{d.title}</AppText>
      <View style={{ gap: 2, marginTop: space.sm }}>{d.lines.map((l, i) => <AppText key={i}>{l}</AppText>)}</View>
      <Section title="Linked to">
        {links.length === 0 ? <EmptyState>Not linked to anything.</EmptyState> : null}
        {links.map((l) => {
          const other: TimelineRow | undefined = byKey.get(`${l.table}:${l.id}`);
          const title = other ? describeRecord(other.kind, other.summary, names).title : `${KIND_LABEL[l.table as TimelineKind] ?? l.table} (no longer on the timeline)`;
          return (
            <Card key={l.link_id}>
              <AppText variant="small">{l.relation === 'related' ? 'Related' : l.relation.replace(/_/g, ' ')}</AppText>
              <AppText variant="label">{title}</AppText>
              <ButtonRow>
                {other ? (
                  <Button compact variant="secondary" label="Open" accessibilityLabel={`Open ${title}`} onPress={() => (l.table === 'symptom_thread'
                    ? router.push({ pathname: '/problems/[threadId]', params: { threadId: l.id } })
                    : router.push({ pathname: '/timeline/[kind]/[id]', params: { kind: l.table, id: l.id } }))} />
                ) : null}
                {patient.writable ? <Button compact variant="quiet" label="Remove link" disabled={unlink.isPending} onPress={() => unlink.mutate(l.link_id)} /> : null}
              </ButtonRow>
            </Card>
          );
        })}
        {unlink.error ? <AppText color={colors.attention}>{errorMessage(unlink.error)}</AppText> : null}
      </Section>
      {LOG_KINDS.includes(row.kind) ? (
        <View style={{ marginTop: space.xl }}>
          <VoidControl table={row.kind as VoidableTable} id={row.id} what={d.title} onDone={() => router.replace('/timeline')} />
        </View>
      ) : null}
    </Screen>
  );
}
