import { Stack, useLocalSearchParams } from 'expo-router';
import { ExplanationScreen } from '../../src/features/Problems';

export default function ExplanationRoute() {
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'What a doctor said' }} />
      <ExplanationScreen threadId={String(threadId)} />
    </>
  );
}
