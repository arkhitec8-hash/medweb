import { Stack } from 'expo-router';
import { AddMedicationScreen } from '../../src/features/MedicineForms';

export default function NewMedicationRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Add a medicine' }} />
      <AddMedicationScreen />
    </>
  );
}
