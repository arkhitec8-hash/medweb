import { Stack, useLocalSearchParams } from 'expo-router';
import { goBack } from '../../src/lib/nav';
import { LogDoseFlow } from '../../src/features/LogDoseFlow';

export default function LogDoseRoute() {
  const { regimenId, at, status, slotDate, slotTime } = useLocalSearchParams<{ regimenId: string; at?: string; status?: string; slotDate?: string; slotTime?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Log a dose' }} />
      <LogDoseFlow
        regimenId={String(regimenId)}
        at={typeof at === 'string' ? at : null}
        status={status === 'skipped' || status === 'taken' ? status : null}
        slot={typeof slotDate === 'string' && typeof slotTime === 'string' ? { date: slotDate, time: slotTime } : null}
        onDone={() => goBack('/')}
      />
    </>
  );
}
