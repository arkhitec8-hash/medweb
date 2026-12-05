import { Stack, useLocalSearchParams } from 'expo-router';
import { SymptomLogScreen } from '../../src/features/QuickLog';

export default function SymptomRoute() {
  const { threadId } = useLocalSearchParams<{ threadId?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Symptom' }} />
      <SymptomLogScreen threadId={typeof threadId === 'string' ? threadId : null} />
    </>
  );
}
