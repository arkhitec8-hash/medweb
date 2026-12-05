import { Stack } from 'expo-router';
import { TwoPane } from '../../src/components/TwoPane';
import { MedicinesScreen } from '../../src/features/Medicines';

export default function MedicinesRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false, title: 'Medicines' }} />
      <TwoPane list={<MedicinesScreen selectedId={null} />} detail={null} emptyDetail="Choose a medicine to see how it is taken, its limits and history." />
    </>
  );
}
