import { Stack } from 'expo-router';
import { PatientsScreen } from '../src/features/Patients';

export default function PatientsRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Records' }} />
      <PatientsScreen />
    </>
  );
}
