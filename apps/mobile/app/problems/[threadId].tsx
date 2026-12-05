import { Stack, useLocalSearchParams } from 'expo-router';
import { TwoPane } from '../../src/components/TwoPane';
import { ProblemsScreen, ThreadScreen } from '../../src/features/Problems';
import { useLayout } from '../../src/theme/layout';

export default function ThreadRoute() {
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  const { desktop } = useLayout();
  return (
    <>
      <Stack.Screen options={{ title: 'Problem', headerShown: !desktop }} />
      <TwoPane list={<ProblemsScreen selectedId={String(threadId)} />} detail={<ThreadScreen threadId={String(threadId)} />} />
    </>
  );
}
