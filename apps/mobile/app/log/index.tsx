import { Stack } from 'expo-router';
import { QuickLogHub } from '../../src/features/QuickLog';

export default function LogRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false, title: 'Log' }} />
      <QuickLogHub />
    </>
  );
}
