import { Stack, useLocalSearchParams } from 'expo-router';
import { TwoPane } from '../../src/components/TwoPane';
import { MedicationDetail, MedicinesScreen } from '../../src/features/Medicines';
import { useLayout } from '../../src/theme/layout';

export default function MedicationRoute() {
  const { medicationId } = useLocalSearchParams<{ medicationId: string }>();
  const { desktop } = useLayout();
  return (
    <>
      <Stack.Screen options={{ title: 'Medicine', headerShown: !desktop }} />
      <TwoPane list={<MedicinesScreen selectedId={String(medicationId)} />} detail={<MedicationDetail medicationId={String(medicationId)} />} />
    </>
  );
}
