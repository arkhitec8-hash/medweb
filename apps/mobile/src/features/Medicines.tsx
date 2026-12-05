/**
 * Medicines: products with their ingredients, how each is taken (regimens, changed by
 * superseding, with history), and limits each with its source. No field is ever pre-filled with
 * a dose or a limit.
 */
import { router } from 'expo-router';
import { goBack } from '../lib/nav';
import { useState } from 'react';
import { View } from 'react-native';
import { VoidControl } from '../components/VoidControl';
import { AppText, Button, ButtonRow, Card, Divider, EmptyState, ErrorText, Field, LoadingText, Notice, Screen, Section } from '../components/ui';
import { errorMessage } from '../data/errors';
import { isLimitInForce } from '../data/engineMapping';
import type { DoseLimitRow, MedicationData, MedicationRow, RegimenRow } from '../data/rows';
import { capitalise, limitText, regimenRules, regimenSummary, sourceText } from '../lib/format';
import { formatDate } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useMedicationData, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

function activeRegimens(data: MedicationData, medId: string): RegimenRow[] {
  return data.regimens.filter((r) => r.medication_id === medId && r.status === 'active' && r.voided_at === null);
}

export function MedicinesScreen(props: { selectedId?: string | null }) {
  const patient = usePatient();
  const q = useMedicationData(patient.patient_id);
  return (
    <Screen title="Medicines" testID="medicines">
      {patient.writable ? (
        <ButtonRow>
          <Button label="Add a medicine" onPress={() => router.push('/medicines/new')} />
        </ButtonRow>
      ) : null}
      {q.isLoading ? <LoadingText /> : q.error || !q.data ? <ErrorText error={q.error} /> : <MedicineList data={q.data} selectedId={props.selectedId ?? null} />}
    </Screen>
  );
}

function MedicineList(props: { data: MedicationData; selectedId: string | null }) {
  // Superseded product versions are shown inside the current version's page, not as separate medicines.
  const live = props.data.medications.filter((m) => m.voided_at === null && m.superseded_by_id === null);
  const current = live.filter((m) => activeRegimens(props.data, m.id).length > 0);
  const other = live.filter((m) => activeRegimens(props.data, m.id).length === 0);
  const card = (m: MedicationRow) => (
    <Card key={m.id} style={props.selectedId === m.id ? { borderColor: colors.primary, borderWidth: 3 } : undefined}>
      <AppText variant="heading">{`${props.selectedId === m.id ? '▸ ' : ''}${m.name}`}</AppText>
      <AppText variant="small">{m.ingredients.map((i) => `${i.ingredient} ${Number(i.strength_mg_per_unit)} mg per ${m.unit_label}`).join(' · ')}</AppText>
      {activeRegimens(props.data, m.id).map((r) => <AppText key={r.id}>{regimenSummary(r, m)}</AppText>)}
      <ButtonRow>
        <Button variant="secondary" label="Open" accessibilityLabel={`Open ${m.name}`} onPress={() => router.push({ pathname: '/medicines/[medicationId]', params: { medicationId: m.id } })} />
      </ButtonRow>
    </Card>
  );
  return (
    <View>
      <Section title="Taking now">
        {current.length === 0 ? <EmptyState>No medicines with a current regimen.</EmptyState> : current.map(card)}
      </Section>
      {other.length > 0 ? <Section title="Not currently taken">{other.map(card)}</Section> : null}
    </View>
  );
}

export function MedicationDetail(props: { medicationId: string }) {
  const patient = usePatient();
  const q = useMedicationData(patient.patient_id);
  if (q.isLoading) return <Screen><LoadingText /></Screen>;
  if (q.error || !q.data) return <Screen><ErrorText error={q.error} /></Screen>;
  const data = q.data;
  const m = data.medications.find((x) => x.id === props.medicationId);
  if (!m) return <Screen><Notice tone="attention" title="Not found">This medicine is not in the record.</Notice></Screen>;
  const active = activeRegimens(data, m.id);
  const lineages = [...new Set(data.regimens.filter((r) => r.medication_id === m.id && r.voided_at === null).map((r) => r.lineage_id))];
  const ings = new Set(m.ingredients.map((i) => i.ingredient));
  const regIds = new Set(data.regimens.filter((r) => r.medication_id === m.id).map((r) => r.id));
  const relevant = (l: DoseLimitRow) => (l.scope === 'ingredient' ? ings.has(l.ingredient ?? '') : regIds.has(l.regimen_id ?? ''));
  const limits = data.limits.filter((l) => relevant(l) && l.voided_at === null);
  const inForce = limits.filter(isLimitInForce);
  const replaced = limits.filter((l) => !isLimitInForce(l));

  return (
    <Screen title={m.name} testID="medication-detail">
      <AppText variant="small">{`${capitalise(m.form)} · ${m.release_type === 'modified' ? 'modified release' : 'immediate release'} · one unit is one ${m.unit_label}`}</AppText>
      {m.ingredients.map((i) => <AppText key={i.ingredient}>{`${capitalise(i.ingredient)}: ${Number(i.strength_mg_per_unit)} mg per ${m.unit_label}`}</AppText>)}
      {m.voided_at ? <Notice tone="attention" title="Voided">{m.void_reason ?? ''}</Notice> : null}

      <Section title="How it is taken">
        {active.length === 0 ? <EmptyState>Nothing recorded as current.</EmptyState> : null}
        {active.map((r) => <RegimenCard key={r.id} r={r} m={m} writable={patient.writable} />)}
        {patient.writable && m.voided_at === null ? (
          <ButtonRow>
            <Button variant="secondary" label="Add how it is taken" onPress={() => router.push({ pathname: '/medicines/regimen', params: { medicationId: m.id } })} />
          </ButtonRow>
        ) : null}
      </Section>

      <Section title="Recorded limits">
        <AppText variant="small">Only limits you were given by your doctor or a pack label. The app has none of its own.</AppText>
        {inForce.length === 0 ? <EmptyState>No limit recorded for this medicine or its ingredients.</EmptyState> : null}
        {inForce.map((l) => (
          <Card key={l.id}>
            <AppText variant="label">{limitText(l, m)}</AppText>
            <AppText variant="small">{`From: ${sourceText(l.source_prescriber, l.source_date, l.source_text)}`}</AppText>
            {l.scope === 'ingredient' ? <AppText variant="small">Counts this ingredient in every product.</AppText> : null}
          </Card>
        ))}
        {patient.writable ? (
          <ButtonRow>
            <Button variant="secondary" label="Record a limit" onPress={() => router.push({ pathname: '/medicines/limit', params: { medicationId: m.id } })} />
          </ButtonRow>
        ) : null}
        {replaced.length > 0 ? (
          <View style={{ marginTop: space.md }}>
            <AppText variant="label">Earlier limits (replaced)</AppText>
            {replaced.map((l) => (
              <AppText key={l.id} variant="small">{`${limitText(l, m)} · ${sourceText(l.source_prescriber, l.source_date, l.source_text)}${l.superseded_at ? ` · replaced ${formatDate(l.superseded_at)}` : ''}`}</AppText>
            ))}
          </View>
        ) : null}
      </Section>

      <Section title="History">
        {lineages.map((lin) => {
          const rows = data.regimens.filter((r) => r.lineage_id === lin && r.voided_at === null).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
          return (
            <Card key={lin}>
              {rows.map((r, i) => (
                <View key={r.id}>
                  {i > 0 ? <Divider /> : null}
                  <AppText variant="label">{`${r.status === 'active' ? 'Current' : 'Ended'}: ${regimenSummary(r, m)}`}</AppText>
                  <AppText variant="small">{`Recorded ${formatDate(r.created_at)}${r.stopped_at ? `, ended ${formatDate(r.stopped_at)}` : ''}${r.stop_reason ? ` (${r.stop_reason})` : ''}`}</AppText>
                </View>
              ))}
            </Card>
          );
        })}
      </Section>
      {m.voided_at === null ? (
        <View style={{ marginTop: space.xl }}>
          <AppText variant="small">Added by mistake? Void it with a reason; it stays in the history.</AppText>
          <VoidControl table="medication" id={m.id} what={m.name} onDone={() => goBack()} />
        </View>
      ) : null}
    </Screen>
  );
}

function RegimenCard(props: { r: RegimenRow; m: MedicationRow; writable: boolean }) {
  const { repo } = useApp();
  const [stopping, setStopping] = useState(false);
  const [reason, setReason] = useState('');
  const stop = useWrite((why: string) => repo.stopRegimen(props.r.id, why));
  return (
    <Card>
      <AppText variant="label">{regimenSummary(props.r, props.m)}</AppText>
      {regimenRules(props.r).map((l) => <AppText key={l} variant="small">{l}</AppText>)}
      {props.writable ? (
        <ButtonRow>
          <Button compact variant="secondary" label="Change" accessibilityLabel={`Change how ${props.m.name} is taken`}
            onPress={() => router.push({ pathname: '/medicines/regimen', params: { medicationId: props.m.id, regimenId: props.r.id } })} />
          <Button compact variant="quiet" label="Stop" accessibilityLabel={`Stop ${props.m.name}`} onPress={() => setStopping(true)} />
        </ButtonRow>
      ) : null}
      {stopping ? (
        <View>
          <Field label="Why is it stopping?" value={reason} onChangeText={setReason} placeholder="For example: stopped at clinic visit" />
          {stop.error ? <AppText color={colors.attention}>{errorMessage(stop.error)}</AppText> : null}
          <ButtonRow>
            <Button variant="attention" label="Stop this regimen" disabled={stop.isPending} onPress={() => stop.mutate(reason.trim(), { onSuccess: () => setStopping(false) })} />
            <Button variant="secondary" label="Cancel" onPress={() => setStopping(false)} />
          </ButtonRow>
        </View>
      ) : null}
    </Card>
  );
}
