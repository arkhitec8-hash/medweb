import { Stack } from 'expo-router';
import { RecordSettingsScreen } from '../src/features/RecordSettings';

export default function SettingsRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Record settings' }} />
      <RecordSettingsScreen />
    </>
  );
}
