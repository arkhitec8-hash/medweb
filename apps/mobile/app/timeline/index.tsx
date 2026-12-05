import { Stack } from 'expo-router';
import { TwoPane } from '../../src/components/TwoPane';
import { TimelineScreen } from '../../src/features/Timeline';

export default function TimelineRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false, title: 'Timeline' }} />
      <TwoPane list={<TimelineScreen selected={null} />} detail={null} emptyDetail="Choose an entry to see it in full, with what it is linked to." />
    </>
  );
}
