import { Stack } from 'expo-router';
import { MeasurementLogScreen } from '../../src/features/QuickLog';

export default function MeasurementRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Measurement' }} />
      <MeasurementLogScreen />
    </>
  );
}
