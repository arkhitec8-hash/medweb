import { Stack } from 'expo-router';
import { TwoPane } from '../../src/components/TwoPane';
import { ProblemsScreen } from '../../src/features/Problems';

export default function ProblemsRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false, title: 'Problems' }} />
      <TwoPane list={<ProblemsScreen selectedId={null} />} detail={null} emptyDetail="Choose a problem to see its story." />
    </>
  );
}
