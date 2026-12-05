/**
 * Corrections: a record is never edited or deleted, it is voided with a reason (and a new entry
 * can be made). Shown only to people who can write.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { errorMessage } from '../data/errors';
import type { VoidableTable } from '../data/rows';
import { useApp } from '../state/AppState';
import { useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';
import { AppText, Button, ButtonRow, Field } from './ui';
import { FormKeys } from './FormKeys';

export function VoidControl(props: { table: VoidableTable; id: string; what: string; onDone?: () => void }) {
  const { repo, canWrite } = useApp();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const write = useWrite((r: string) => repo.voidRecord(props.table, props.id, r));
  if (!canWrite) return null;
  if (!open) {
    return (
      <Button
        compact
        variant="quiet"
        label="Correct this entry"
        accessibilityLabel={`Correct this entry: ${props.what}`}
        onPress={() => setOpen(true)}
        style={{ alignSelf: 'flex-start' }}
      />
    );
  }
  return (
    <FormKeys onEscape={() => setOpen(false)}>
    <View style={{ marginTop: space.sm }}>
      <AppText variant="small">
        The entry is kept in the record and marked as void with your reason. You can then add a new, correct entry.
      </AppText>
      <Field label="Reason" value={reason} onChangeText={setReason} placeholder="For example: entered twice" />
      {write.error ? <AppText color={colors.attention}>{errorMessage(write.error)}</AppText> : null}
      <ButtonRow>
        <Button
          variant="attention"
          label="Void entry"
          disabled={reason.trim() === '' || write.isPending}
          onPress={() => write.mutate(reason.trim(), { onSuccess: () => { setOpen(false); props.onDone?.(); } })}
        />
        <Button variant="secondary" label="Cancel" onPress={() => setOpen(false)} />
      </ButtonRow>
    </View>
    </FormKeys>
  );
}
