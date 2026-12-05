import { Stack, useLocalSearchParams } from 'expo-router';
import { TwoPane } from '../../../src/components/TwoPane';
import { RecordDetailScreen, TimelineScreen } from '../../../src/features/Timeline';
import { useLayout } from '../../../src/theme/layout';

export default function RecordRoute() {
  const { kind, id } = useLocalSearchParams<{ kind: string; id: string }>();
  const { desktop } = useLayout();
  return (
    <>
      <Stack.Screen options={{ title: 'Entry', headerShown: !desktop }} />
      <TwoPane
        list={<TimelineScreen selected={{ kind: String(kind), id: String(id) }} />}
        detail={<RecordDetailScreen kind={String(kind)} id={String(id)} />}
      />
    </>
  );
}
