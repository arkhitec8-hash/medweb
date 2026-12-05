import { router, Stack } from 'expo-router';
import { AppText, Button, ButtonRow, Screen } from '../src/components/ui';

export default function NotFound() {
  return (
    <>
      <Stack.Screen options={{ title: 'Not found' }} />
      <Screen title="Page not found">
        <AppText>There is no page at this address. It may have been mistyped, or the entry it pointed to was removed.</AppText>
        <ButtonRow>
          <Button label="Go to Today" onPress={() => router.replace('/')} />
        </ButtonRow>
      </Screen>
    </>
  );
}
