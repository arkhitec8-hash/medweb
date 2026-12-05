import { Stack, useLocalSearchParams } from 'expo-router';
import { RegimenFormScreen } from '../../src/features/MedicineForms';

export default function RegimenRoute() {
  const { medicationId, regimenId } = useLocalSearchParams<{ medicationId: string; regimenId?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: regimenId ? 'Change how it is taken' : 'How it is taken' }} />
      <RegimenFormScreen medicationId={String(medicationId)} regimenId={typeof regimenId === 'string' ? regimenId : null} />
    </>
  );
}
