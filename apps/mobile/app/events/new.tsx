import { Stack, useLocalSearchParams } from 'expo-router';
import { AddEventScreen } from '../../src/features/Events';

export default function AddEventRoute() {
  const { kind, threadId } = useLocalSearchParams<{ kind?: string; threadId?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Visit or event' }} />
      <AddEventScreen kind={typeof kind === 'string' ? kind : null} threadId={typeof threadId === 'string' ? threadId : null} />
    </>
  );
}
