import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../data/errors';
import { deviceZone, isValidZone } from '../lib/time';
import { useApp } from '../state/AppState';
import { AppText, Button, ButtonRow, Field, Screen } from '../components/ui';
import { colors } from '../theme/tokens';
import { AcceptInviteCard } from './RecordSettings';

/** First run with no record yet, or adding another person's record. */
export function CreatePatientScreen(props: { onCreated?: () => void }) {
  const { repo, selectPatient, user } = useApp();
  const qc = useQueryClient();
  const [label, setLabel] = useState('');
  const [zone, setZone] = useState(deviceZone());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = await repo.createPatient(zone.trim());
      if (label.trim()) await repo.setPatientLabel(id, label);
      await qc.invalidateQueries({ queryKey: ['patients', user?.id ?? null] });
      selectPatient(id);
      props.onCreated?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title="Start a record" onSubmit={() => { if (!busy && isValidZone(zone.trim())) void create(); }}>
      <AppText>A record holds one person's medicines, doses, symptoms and visits.</AppText>
      <Field
        label="What to call this record on this device"
        hint="Only kept on this device. The record itself stores no name."
        value={label}
        onChangeText={setLabel}
        placeholder="For example: Me"
      />
      <Field
        label="Time zone for scheduled medicine times"
        hint="Times like 07:00 are in this zone."
        value={zone}
        onChangeText={setZone}
        autoCapitalize="none"
        error={isValidZone(zone.trim()) ? null : 'Use a zone name such as Australia/Sydney.'}
      />
      <ButtonRow>
        <Button label="Create record" disabled={busy || !isValidZone(zone.trim())} onPress={create} />
      </ButtonRow>
      {error ? <AppText color={colors.attention}>{error}</AppText> : null}
      <AcceptInviteCard onAccepted={props.onCreated} />
    </Screen>
  );
}
