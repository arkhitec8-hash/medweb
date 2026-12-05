import { Stack } from 'expo-router';
import { TodayScreen } from '../src/features/Today';

export default function TodayRoute() {
  return (
    <>
      <Stack.Screen options={{ headerShown: false, title: 'Today' }} />
      <TodayScreen />
    </>
  );
}
