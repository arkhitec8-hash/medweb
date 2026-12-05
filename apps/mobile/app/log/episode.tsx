import { Stack, useLocalSearchParams } from 'expo-router';
import { EpisodeScreen } from '../../src/features/Problems';

export default function EpisodeRoute() {
  const { threadId } = useLocalSearchParams<{ threadId?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Episode' }} />
      <EpisodeScreen threadId={typeof threadId === 'string' ? threadId : null} />
    </>
  );
}
