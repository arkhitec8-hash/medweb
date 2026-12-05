/**
 * Forms for a product, a regimen and a limit. Every amount field starts empty (a regimen being
 * changed starts from its own recorded values). Nothing is suggested.
 */
import { router } from 'expo-router';
import { goBack } from '../lib/nav';
import { useState } from 'react';
import { View } from 'react-native';
import { AppText, Button, ButtonRow, Card, Choice, ErrorText, Field, LoadingText, MoreDetails, Notice, Screen, SwitchRow } from '../components/ui';
import { errorMessage } from '../data/errors';
import type { RegimenFields } from '../data/repo';
import type { MedicationData, MedicationRow, RegimenRow } from '../data/rows';
import { capitalise, regimenSummary } from '../lib/format';
import { isCalendarDate, parseHHMM } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useMedicationData, useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

function num(text: string): number | null {
  const v = Number(text.replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(v) ? v : null;
}
const opt = (s: string) => (s.trim() === '' ? null : s.trim());

const done = () => goBack('/medicines');

// --- Product --------------------------------------------------------------------------------

const FORMS = [
  { value: 'tablet', label: 'Tablet', unit: 'tablet' },
  { value: 'capsule', label: 'Capsule', unit: 'capsule' },
  { value: 'oral liquid', label: 'Liquid', unit: 'mL' },
  { value: 'patch', label: 'Patch', unit: 'patch' },
  { value: 'inhaler', label: 'Inhaler', unit: 'puff' },
  { value: 'other', label: 'Other', unit: '' },
] as const;

export function AddMedicationScreen() {
  const patient = usePatient();
  const { repo } = useApp();
  const [name, setName] = useState('');
  const [form, setForm] = useState<string | null>(null);
  const [otherForm, setOtherForm] = useState('');
  const [unit, setUnit] = useState('');
  const [release, setRelease] = useState<'immediate' | 'modified' | null>(null);
  const [ings, setIngs] = useState([{ name: '', mg: '' }]);
  const [tried, setTried] = useState(false);
  const save = useWrite(() => repo.addMedication(patient.patient_id, {
    name: name.trim(), form: form === 'other' ? otherForm.trim() : (form ?? ''), unit_label: unit.trim(), release_type: release ?? 'immediate',
    ingredients: ings.map((i) => ({ name: i.name.trim(), strength_mg_per_unit: num(i.mg) as number })),
  }));

  const ingErrors = ings.map((i) => (i.name.trim() === '' ? 'Enter the ingredient name.' : !((num(i.mg) ?? 0) > 0) ? 'Enter the strength in mg, as on the pack.' : null));
  const valid = name.trim() !== '' && form !== null && (form !== 'other' || otherForm.trim() !== '') && unit.trim() !== '' && release !== null && ingErrors.every((e) => e === null);

  return (
    <Screen title="Add a medicine" onEscape={done} onSubmit={() => {
      setTried(true);
      if (valid && !save.isPending) save.mutate(undefined, { onSuccess: (id) => router.replace({ pathname: '/medicines/[medicationId]', params: { medicationId: id } }) });
    }}>
      <AppText variant="small">Copy these from the pack or the pharmacy label.</AppText>
      <Field label="Name on the pack" value={name} onChangeText={setName} error={tried && !name.trim() ? 'Enter the name.' : null} />
      <Choice label="Form" value={form} options={FORMS.map((f) => ({ value: f.value, label: f.label }))}
        onChange={(v) => { setForm(v); const f = FORMS.find((x) => x.value === v); if (f && f.unit) setUnit(f.unit); }} />
      {form === 'other' ? <Field label="Form" value={otherForm} onChangeText={setOtherForm} placeholder="For example: suppository" /> : null}
      <Field label="One unit is one…" hint="Doses are counted in these units." value={unit} onChangeText={setUnit} placeholder="tablet, mL, puff…" />
      <Choice label="Release" value={release} onChange={setRelease}
        options={[{ value: 'immediate', label: 'Immediate (standard)' }, { value: 'modified', label: 'Modified / slow release' }]} />
      <AppText variant="heading" style={{ marginTop: space.xl }}>Active ingredients</AppText>
      <AppText variant="small">{`Each with its strength in mg per ${unit.trim() || 'unit'}. A combination product has more than one.`}</AppText>
      {ings.map((ing, i) => (
        <Card key={i}>
          <Field label={`Ingredient ${i + 1}`} value={ing.name} onChangeText={(t) => setIngs(ings.map((x, j) => (j === i ? { ...x, name: t } : x)))} placeholder="For example: paracetamol" />
          <Field label="Strength" unit={`mg per ${unit.trim() || 'unit'}`} keyboardType="decimal-pad" value={ing.mg}
            onChangeText={(t) => setIngs(ings.map((x, j) => (j === i ? { ...x, mg: t } : x)))} error={tried ? ingErrors[i] : null} />
          {ings.length > 1 ? <Button compact variant="quiet" label="Remove this ingredient" onPress={() => setIngs(ings.filter((_, j) => j !== i))} /> : null}
        </Card>
      ))}
      <ButtonRow>
        <Button variant="secondary" label="Add another ingredient" onPress={() => setIngs([...ings, { name: '', mg: '' }])} />
      </ButtonRow>
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save medicine" disabled={save.isPending} onPress={() => {
          setTried(true);
          if (valid) save.mutate(undefined, { onSuccess: (id) => router.replace({ pathname: '/medicines/[medicationId]', params: { medicationId: id } }) });
        }} />
        <Button variant="secondary" label="Cancel" onPress={done} />
      </ButtonRow>
      {tried && !valid ? <AppText color={colors.attention} variant="label">Some details are missing; see the notes above.</AppText> : null}
    </Screen>
  );
}

// --- Regimen --------------------------------------------------------------------------------

export function RegimenFormScreen(props: { medicationId: string; regimenId: string | null }) {
  const patient = usePatient();
  const q = useMedicationData(patient.patient_id);
  if (q.isLoading) return <Screen><LoadingText /></Screen>;
  if (q.error || !q.data) return <Screen><ErrorText error={q.error} /></Screen>;
  const m = q.data.medications.find((x) => x.id === props.medicationId);
  const r = props.regimenId ? q.data.regimens.find((x) => x.id === props.regimenId) ?? null : null;
  if (!m) return <Screen><Notice tone="attention" title="Not found">This medicine is not in the record.</Notice></Screen>;
  return <RegimenForm m={m} existing={r} />;
}

function RegimenForm(props: { m: MedicationRow; existing: RegimenRow | null }) {
  const { repo } = useApp();
  const e = props.existing;
  const [kind, setKind] = useState<'scheduled' | 'as_needed' | null>(e?.kind ?? null);
  const [times, setTimes] = useState<string[]>(e?.schedule_times?.map((t) => t.slice(0, 5)) ?? []);
  const [newTime, setNewTime] = useState('');
  const [reason, setReason] = useState(e?.as_needed_reason ?? '');
  const [units, setUnits] = useState(e ? String(Number(e.units_per_dose)) : '');
  const [interval, setIntervalText] = useState(e?.min_interval_minutes != null ? String(e.min_interval_minutes / 60) : '');
  const [prescriber, setPrescriber] = useState(e?.rule_prescriber ?? '');
  const [ruleDate, setRuleDate] = useState(e?.rule_date ?? '');
  const [ruleText, setRuleText] = useState(e?.rule_text ?? '');
  const [counts, setCounts] = useState(e?.counts_toward_ingredient_total ?? true);
  const [exBy, setExBy] = useState(e?.exclusion_authorised_by ?? '');
  const [exWhy, setExWhy] = useState(e?.exclusion_reason ?? '');
  const [changeReason, setChangeReason] = useState('');
  const [tried, setTried] = useState(false);

  const intervalMin = interval.trim() === '' ? null : num(interval) !== null ? Math.round((num(interval) as number) * 60) : NaN;
  const errors = {
    kind: kind === null ? 'Choose one.' : null,
    times: kind === 'scheduled' && times.length === 0 ? 'Add at least one time.' : null,
    reason: kind === 'as_needed' && reason.trim() === '' ? 'Say what it is taken for.' : null,
    units: !((num(units) ?? 0) > 0) ? `Enter how many ${props.m.unit_label} units make one dose, as instructed.` : null,
    interval: intervalMin !== null && (Number.isNaN(intervalMin) || intervalMin < 1) ? 'Enter hours, for example 4 or 0.5.' : null,
    source: (intervalMin !== null || !counts) && prescriber.trim() === '' && ruleText.trim() === '' ? 'Say who gave this instruction, or where it came from.' : null,
    date: ruleDate.trim() !== '' && !isCalendarDate(ruleDate.trim()) ? 'Use the form YYYY-MM-DD.' : null,
    exclusion: !counts && (exBy.trim() === '' || exWhy.trim() === '') ? 'Who authorised this and why are both needed.' : null,
  };
  const valid = Object.values(errors).every((x) => x === null);

  const fields = (): RegimenFields => ({
    kind: kind ?? 'as_needed',
    schedule_times: kind === 'scheduled' ? [...times].sort() : null,
    units_per_dose: num(units) as number,
    as_needed_reason: kind === 'as_needed' ? reason.trim() : null,
    min_interval_minutes: intervalMin,
    counts_toward_ingredient_total: counts,
    exclusion_authorised_by: counts ? null : exBy.trim(),
    exclusion_reason: counts ? null : exWhy.trim(),
    rule_prescriber: opt(prescriber), rule_date: opt(ruleDate), rule_text: opt(ruleText),
    started_on: null, note: null,
  });
  const save = useWrite(() => (e ? repo.changeRegimen(e.id, fields(), changeReason.trim()) : repo.startRegimen(props.m.id, fields())));
  const err = (k: keyof typeof errors) => (tried ? errors[k] : null);

  return (
    <Screen title={e ? 'Change how it is taken' : 'How it is taken'} onEscape={done}
      onSubmit={() => { setTried(true); if (valid && !save.isPending) save.mutate(undefined, { onSuccess: done }); }}>
      <AppText variant="label">{props.m.name}</AppText>
      {e ? <Notice title="Currently recorded">{`${regimenSummary(e, props.m)}. Saving records a new version; the current one is kept in the history.`}</Notice> : null}
      <AppText variant="small">Enter the instructions exactly as your doctor, pharmacist or the pack gave them.</AppText>
      <Choice label="Taken" value={kind} onChange={setKind} options={[{ value: 'scheduled', label: 'At set times' }, { value: 'as_needed', label: 'As needed' }]} testID="kind" />
      {err('kind') ? <AppText color={colors.attention}>{err('kind')}</AppText> : null}
      {kind === 'scheduled' ? (
        <View>
          <AppText variant="label" style={{ marginTop: space.lg }}>Times (in the record's time zone)</AppText>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.xs }}>
            {[...times].sort().map((t) => (
              <Button key={t} compact variant="secondary" label={`${t}  ✕`} accessibilityLabel={`Remove ${t}`} onPress={() => setTimes(times.filter((x) => x !== t))} />
            ))}
          </View>
          <Field label="Add a time (24-hour)" value={newTime} onChangeText={setNewTime} placeholder="HH:MM" keyboardType="numbers-and-punctuation" error={err('times')} />
          <Button compact variant="secondary" label="Add time" style={{ alignSelf: 'flex-start', marginTop: space.sm }} disabled={parseHHMM(newTime) === null}
            onPress={() => { const t = parseHHMM(newTime); if (t && !times.includes(t)) setTimes([...times, t]); setNewTime(''); }} />
        </View>
      ) : null}
      {kind === 'as_needed' ? <Field label="Taken for" value={reason} onChangeText={setReason} placeholder="For example: breakthrough pain" error={err('reason')} /> : null}
      <Field label="One dose is" unit={props.m.unit_label} keyboardType="decimal-pad" value={units} onChangeText={setUnits} error={err('units')} testID="units-per-dose" />
      <Field label="Minimum time between doses, if you were given one" unit="hours" keyboardType="decimal-pad" value={interval} onChangeText={setIntervalText}
        hint="Leave empty if no minimum time was given." error={err('interval')} />

      <AppText variant="heading" style={{ marginTop: space.xl }}>Where the instruction came from</AppText>
      <Field label="Who gave it" value={prescriber} onChangeText={setPrescriber} placeholder="For example: Dr Lee, or Pack label" error={err('source')} />
      <Field label="Date given (YYYY-MM-DD)" value={ruleDate} onChangeText={setRuleDate} keyboardType="numbers-and-punctuation" error={err('date')} />
      <Field label="Other details" value={ruleText} onChangeText={setRuleText} placeholder="For example: discharge letter" />

      <MoreDetails label="ingredient total setting" initiallyOpen={!counts}>
        <SwitchRow
          label="Count this medicine's ingredients toward the totals across all products"
          hint="Leave this on unless a doctor told you to count this medicine separately."
          value={counts}
          onChange={setCounts}
        />
        {!counts ? (
          <Card>
            <AppText variant="small">Turning this off needs a record of who said so and why.</AppText>
            <Field label="Authorised by" value={exBy} onChangeText={setExBy} error={err('exclusion')} />
            <Field label="Reason they gave" value={exWhy} onChangeText={setExWhy} multiline />
          </Card>
        ) : null}
      </MoreDetails>
      {e ? <Field label="Why is it changing?" value={changeReason} onChangeText={setChangeReason} placeholder="For example: new instructions at clinic" /> : null}
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label={e ? 'Save change' : 'Save'} disabled={save.isPending} onPress={() => { setTried(true); if (valid) save.mutate(undefined, { onSuccess: done }); }} testID="save-regimen" />
        <Button variant="secondary" label="Cancel" onPress={done} />
      </ButtonRow>
      {tried && !valid ? <AppText color={colors.attention} variant="label">Some details are missing; see the notes above.</AppText> : null}
    </Screen>
  );
}

// --- Limit ----------------------------------------------------------------------------------

export function LimitFormScreen(props: { medicationId: string }) {
  const patient = usePatient();
  const q = useMedicationData(patient.patient_id);
  if (q.isLoading) return <Screen><LoadingText /></Screen>;
  if (q.error || !q.data) return <Screen><ErrorText error={q.error} /></Screen>;
  const m = q.data.medications.find((x) => x.id === props.medicationId);
  if (!m) return <Screen><Notice tone="attention" title="Not found">This medicine is not in the record.</Notice></Screen>;
  return <LimitForm m={m} data={q.data} patientId={patient.patient_id} />;
}

function LimitForm(props: { m: MedicationRow; data: MedicationData; patientId: string }) {
  const { repo } = useApp();
  const { m } = props;
  const regimen = props.data.regimens.find((r) => r.medication_id === m.id && r.status === 'active' && r.voided_at === null)
    ?? props.data.regimens.find((r) => r.medication_id === m.id && r.voided_at === null) ?? null;
  const [scope, setScope] = useState<'ingredient' | 'regimen' | null>(null);
  const [ingredient, setIngredient] = useState<string | null>(m.ingredients.length === 1 ? m.ingredients[0]!.ingredient : null);
  const [unit, setUnit] = useState<'mg' | 'unit'>('mg');
  const [max, setMax] = useState('');
  const [hours, setHours] = useState('');
  const [prescriber, setPrescriber] = useState('');
  const [date, setDate] = useState('');
  const [text, setText] = useState('');
  const [tried, setTried] = useState(false);

  const effectiveUnit = scope === 'ingredient' ? 'mg' : unit;
  const errors = {
    scope: scope === null ? 'Choose one.' : scope === 'regimen' && !regimen ? 'Record how this medicine is taken first.' : null,
    ingredient: (scope === 'ingredient' || effectiveUnit === 'mg') && ingredient === null ? 'Choose the ingredient.' : null,
    max: !((num(max) ?? 0) > 0) ? 'Enter the maximum you were given.' : null,
    hours: !(Number.isInteger(num(hours)) && (num(hours) as number) >= 1 && (num(hours) as number) <= 8760) ? 'Enter a whole number of hours, for example 24.' : null,
    source: prescriber.trim() === '' && text.trim() === '' ? 'Say who gave this limit, or where it came from (for example the pack label).' : null,
    date: date.trim() !== '' && !isCalendarDate(date.trim()) ? 'Use the form YYYY-MM-DD.' : null,
  };
  const valid = Object.values(errors).every((x) => x === null);
  const save = useWrite(() => repo.setDoseLimit(props.patientId, {
    scope: scope ?? 'ingredient', window_hours: num(hours) as number, max_amount: num(max) as number, unit: effectiveUnit,
    ingredient: scope === 'ingredient' || effectiveUnit === 'mg' ? ingredient : null,
    regimen_id: scope === 'regimen' ? regimen?.id ?? null : null,
    source_prescriber: opt(prescriber), source_date: opt(date), source_text: opt(text), note: null,
  }));
  const err = (k: keyof typeof errors) => (tried ? errors[k] : null);

  return (
    <Screen title="Record a limit" onEscape={done}
      onSubmit={() => { setTried(true); if (valid && !save.isPending) save.mutate(undefined, { onSuccess: done }); }}>
      <AppText variant="label">{m.name}</AppText>
      <AppText variant="small">Only record a limit your doctor, pharmacist or the pack gave you. A new limit for the same thing and time window replaces the old one; the old one stays in the history.</AppText>
      <Choice label="This limit is for" value={scope} onChange={setScope} testID="scope" options={[
        { value: 'ingredient', label: 'An ingredient, across all products' },
        { value: 'regimen', label: 'This product only' },
      ]} />
      {err('scope') ? <AppText color={colors.attention}>{err('scope')}</AppText> : null}
      {scope === 'regimen' ? (
        <Choice label="Counted in" value={unit} onChange={setUnit} options={[{ value: 'mg', label: 'mg of an ingredient' }, { value: 'unit', label: `${capitalise(m.unit_label)} units` }]} />
      ) : null}
      {scope !== null && (scope === 'ingredient' || effectiveUnit === 'mg') ? (
        <Choice label="Ingredient" value={ingredient} onChange={setIngredient} options={m.ingredients.map((i) => ({ value: i.ingredient, label: capitalise(i.ingredient) }))} />
      ) : null}
      {err('ingredient') ? <AppText color={colors.attention}>{err('ingredient')}</AppText> : null}
      <Field label="Maximum" unit={effectiveUnit === 'mg' ? 'mg' : m.unit_label} keyboardType="decimal-pad" value={max} onChangeText={setMax} error={err('max')} />
      <Field label="In any period of" unit="hours" keyboardType="number-pad" value={hours} onChangeText={setHours} hint="Rolling: counted back this many hours from each dose, with no reset at midnight." error={err('hours')} />
      <AppText variant="heading" style={{ marginTop: space.xl }}>Where the limit came from</AppText>
      <Field label="Who gave it" value={prescriber} onChangeText={setPrescriber} placeholder="For example: Dr Lee, or Pack label" error={err('source')} />
      <Field label="Date given (YYYY-MM-DD)" value={date} onChangeText={setDate} keyboardType="numbers-and-punctuation" error={err('date')} />
      <Field label="Other details" value={text} onChangeText={setText} />
      {save.error ? <AppText color={colors.attention}>{errorMessage(save.error)}</AppText> : null}
      <ButtonRow>
        <Button label="Save limit" disabled={save.isPending} onPress={() => { setTried(true); if (valid) save.mutate(undefined, { onSuccess: done }); }} />
        <Button variant="secondary" label="Cancel" onPress={done} />
      </ButtonRow>
      {tried && !valid ? <AppText color={colors.attention} variant="label">Some details are missing; see the notes above.</AppText> : null}
    </Screen>
  );
}
