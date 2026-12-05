/**
 * Visits and events: a doctor visit, a procedure, a treatment cycle, a hospital stay or a test
 * result, each optionally linked to a problem.
 */
import { router } from 'expo-router';
import { goBack } from '../lib/nav';
import { useState } from 'react';
import { View } from 'react-native';
import { AppText, Button, ButtonRow, Choice, Field, MoreDetails, Notice, Screen } from '../components/ui';
import { WhenPicker } from '../components/WhenPicker';
import { errorMessage } from '../data/errors';
import type { NewEncounter, NewEvent, NewProcedure } from '../data/repo';
import { deviceZone, isCalendarDate, localDate } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useNow, useWhen } from '../state/clock';
import { useThreads, useWrite } from '../state/queries';
import { colors } from '../theme/tokens';

type EventKind = 'visit' | 'procedure' | 'cycle' | 'stay' | 'test';
const KINDS: { value: EventKind; label: string }[] = [
  { value: 'visit', label: 'Doctor visit' },
  { value: 'procedure', label: 'Procedure' },
  { value: 'cycle', label: 'Treatment cycle' },
  { value: 'stay', label: 'Hospital stay' },
  { value: 'test', label: 'Test result' },
];
const NONE = '__none__';
const opt = (s: string) => (s.trim() ? s.trim() : null);
const num = (s: string) => {
  const v = Number(s.replace(',', '.'));
  return s.trim() !== '' && Number.isFinite(v) ? v : null;
};

export function AddEventScreen(props: { kind: string | null; threadId: string | null }) {
  const patient = usePatient();
  const { repo } = useApp();
  const now = useNow();
  const threads = useThreads(patient.patient_id);
  const [kind, setKind] = useState<EventKind | null>((KINDS.find((k) => k.value === props.kind)?.value) ?? null);
  const [link, setLink] = useState<string>(props.threadId ?? NONE);
  const [at, setAt] = useWhen(now);
  const [endAt, setEndAt] = useState<number | null>(null);
  const f = useFields();
  const [tried, setTried] = useState(false);

  const event = (): NewEvent | string => {
    const iso = new Date(at).toISOString();
    switch (kind) {
      case null: return 'Choose what kind of event.';
      case 'visit': return { table: 'encounter', fields: {
        occurred_at: iso, kind: (f.visitKind as NewEncounter['kind']) ?? 'clinic_visit', practitioner_name: opt(f.who),
        reason: opt(f.reason), doctor_said: opt(f.said), note: opt(f.note),
      } };
      case 'procedure': {
        if (!f.what.trim()) return 'Say what was done.';
        const amount = num(f.amount);
        if (f.amount.trim() && amount === null) return 'The amount must be a number.';
        if (amount !== null && !f.amountUnit.trim()) return 'An amount needs its unit, for example mL.';
        return { table: 'procedure', fields: {
          kind: f.what.trim(), performed_at: iso, body_site: opt(f.site), side: (f.side as NewProcedure['side']) ?? null,
          amount, amount_unit: amount !== null ? f.amountUnit.trim() : null, findings: opt(f.findings), note: opt(f.note),
        } };
      }
      case 'cycle': {
        if (!f.protocol.trim()) return 'Give the treatment a name.';
        if (!isCalendarDate(f.startDate.trim())) return 'Start date must be YYYY-MM-DD.';
        if (f.endDate.trim() && !isCalendarDate(f.endDate.trim())) return 'End date must be YYYY-MM-DD.';
        const n = num(f.cycleNumber);
        return { table: 'treatment_cycle', fields: {
          protocol_name: f.protocol.trim(), cycle_number: n === null ? null : Math.round(n), start_date: f.startDate.trim(),
          end_date: opt(f.endDate), drugs_text: opt(f.drugs), note: opt(f.note),
        } };
      }
      case 'stay':
        if (endAt !== null && endAt < at) return 'Discharge is before admission.';
        return { table: 'hospital_stay', fields: {
          admitted_at: iso, discharged_at: endAt === null ? null : new Date(endAt).toISOString(), facility: opt(f.facility),
          ward: opt(f.ward), reason: opt(f.reason), note: opt(f.note),
        } };
      case 'test': {
        if (!f.testName.trim()) return 'Enter the test name.';
        const v = num(f.value);
        if (v === null && !f.value.trim()) return 'Enter the result.';
        return { table: 'test_result', fields: {
          name: f.testName.trim(), value_numeric: v, value_text: v === null ? f.value.trim() : null, unit: opt(f.unit),
          reference_range: opt(f.range), resulted_at: iso, note: opt(f.note),
        } };
      }
    }
  };
  const built = event();
  const save = useWrite(() => repo.addEvent(patient.patient_id, built as NewEvent, link === NONE ? null : link));

  if (!patient.writable) return <Screen title="Add an event"><Notice title="View only">You can see this record but not add to it.</Notice></Screen>;

  return (
    <Screen title="Add a visit or event" testID="add-event" onEscape={() => goBack()}
      onSubmit={() => { setTried(true); if (typeof built !== 'string' && !save.isPending) save.mutate(undefined, { onSuccess: () => goBack() }); }}>
      <Choice label="What happened" value={kind} onChange={setKind} options={KINDS} testID="event-kind" />
      {kind === 'visit' ? (
        <View>
          <Field label="Who you saw" value={f.who} onChangeText={f.set('who')} placeholder="For example: Dr Lee" />
          <Choice label="Kind of visit" value={f.visitKind} onChange={f.set('visitKind')} options={[
            { value: 'clinic_visit', label: 'Clinic' }, { value: 'gp_visit', label: 'GP' }, { value: 'emergency', label: 'Emergency' },
            { value: 'telehealth', label: 'Video / telehealth' }, { value: 'phone', label: 'Phone' }, { value: 'other', label: 'Other' },
          ]} />
          <Field label="Why" value={f.reason} onChangeText={f.set('reason')} />
          <Field label="What they said" value={f.said} onChangeText={f.set('said')} multiline />
        </View>
      ) : null}
      {kind === 'procedure' ? (
        <View>
          <Field label="What was done" value={f.what} onChangeText={f.set('what')} placeholder="For example: pleural drainage" />
          <Field label="Where in the body" value={f.site} onChangeText={f.set('site')} />
          <Choice label="Side" value={f.side} onChange={f.set('side')} options={[
            { value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }, { value: 'bilateral', label: 'Both' },
            { value: 'midline', label: 'Middle' }, { value: 'not_applicable', label: 'Does not apply' },
          ]} />
          <Field label="Amount (for example fluid drained)" value={f.amount} onChangeText={f.set('amount')} keyboardType="decimal-pad" />
          <Field label="Unit of the amount" value={f.amountUnit} onChangeText={f.set('amountUnit')} placeholder="mL" />
          <Field label="What they found" value={f.findings} onChangeText={f.set('findings')} multiline />
        </View>
      ) : null}
      {kind === 'cycle' ? (
        <View>
          <Field label="Treatment name" value={f.protocol} onChangeText={f.set('protocol')} />
          <Field label="Cycle number" value={f.cycleNumber} onChangeText={f.set('cycleNumber')} keyboardType="number-pad" />
          <Field label="Start date (YYYY-MM-DD)" value={f.startDate} onChangeText={f.set('startDate')} placeholder={localDate(now, deviceZone())} keyboardType="numbers-and-punctuation" />
          <Field label="End date (YYYY-MM-DD, optional)" value={f.endDate} onChangeText={f.set('endDate')} keyboardType="numbers-and-punctuation" />
          <Field label="Medicines given (as written on the plan)" value={f.drugs} onChangeText={f.set('drugs')} multiline />
        </View>
      ) : null}
      {kind === 'stay' ? (
        <View>
          <Field label="Hospital" value={f.facility} onChangeText={f.set('facility')} />
          <Field label="Ward" value={f.ward} onChangeText={f.set('ward')} />
          <Field label="Reason" value={f.reason} onChangeText={f.set('reason')} />
        </View>
      ) : null}
      {kind === 'test' ? (
        <View>
          <Field label="Test" value={f.testName} onChangeText={f.set('testName')} placeholder="For example: CRP" />
          <Field label="Result" value={f.value} onChangeText={f.set('value')} />
          <Field label="Unit" value={f.unit} onChangeText={f.set('unit')} />
          <Field label="Reference range on the report" value={f.range} onChangeText={f.set('range')} />
        </View>
      ) : null}
      {kind && kind !== 'cycle' ? (
        <WhenPicker label={kind === 'stay' ? 'Admitted' : kind === 'test' ? 'Result date' : 'When'} value={at} onChange={setAt} now={now} />
      ) : null}
      {kind === 'stay' ? (
        endAt === null
          ? <Button variant="quiet" compact label="Add discharge time" onPress={() => setEndAt(now)} style={{ alignSelf: 'flex-start' }} />
          : <WhenPicker label="Discharged" value={endAt} onChange={setEndAt} now={now} />
      ) : null}
      {kind ? (
        <>
          <Choice label="Link to a problem (optional)" value={link} onChange={setLink}
            options={[{ value: NONE, label: 'No link' }, ...(threads.data ?? []).filter((t) => t.status === 'active').map((t) => ({ value: t.id, label: t.title }))]} />
          <MoreDetails label="a note">
            <Field label="Note" value={f.note} onChangeText={f.set('note')} multiline />
          </MoreDetails>
        </>
      ) : null}
      {tried && typeof built === 'string' ? <AppText color={colors.attention} variant="label">{built}</AppText> : null}
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save" disabled={save.isPending} onPress={() => { setTried(true); if (typeof built !== 'string') save.mutate(undefined, { onSuccess: () => goBack() }); }} testID="save-event" />
        <Button variant="secondary" label="Cancel" onPress={() => goBack()} />
      </ButtonRow>
    </Screen>
  );
}

const EMPTY = {
  who: '', visitKind: null as string | null, reason: '', said: '', note: '', what: '', site: '', side: null as string | null,
  amount: '', amountUnit: '', findings: '', protocol: '', cycleNumber: '', startDate: '', endDate: '', drugs: '',
  facility: '', ward: '', testName: '', value: '', unit: '', range: '',
};
type FieldsState = typeof EMPTY;

function useFields() {
  const [s, setS] = useState<FieldsState>(EMPTY);
  return {
    ...s,
    set: <K extends keyof FieldsState>(k: K) => (v: string) => setS((prev) => ({ ...prev, [k]: v })),
  };
}
