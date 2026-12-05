import { Stack, useLocalSearchParams } from 'expo-router';
import { LimitFormScreen } from '../../src/features/MedicineForms';

export default function LimitRoute() {
  const { medicationId } = useLocalSearchParams<{ medicationId: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Record a limit' }} />
      <LimitFormScreen medicationId={String(medicationId)} />
    </>
  );
}
