import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { BottomNav, DemoBanner, PatientBar, SideNav } from '../src/components/Chrome';
import { useLayout } from '../src/theme/layout';
import { AppText, ErrorText, Screen } from '../src/components/ui';
import { createRepo } from '../src/data/backend';
import { CreatePatientScreen } from '../src/features/CreatePatient';
import { SignInScreen } from '../src/features/SignIn';
import { AppStateProvider, useApp } from '../src/state/AppState';
import { colors, type } from '../src/theme/tokens';

const stackOptions = {
  headerTitleStyle: { fontSize: type.body, fontWeight: '700' as const },
  headerTintColor: colors.primary,
  contentStyle: { backgroundColor: colors.background },
  headerBackButtonDisplayMode: 'minimal' as const,
};

function Gate() {
  const app = useApp();
  const { wide } = useLayout();
  let body;
  if (app.authLoading || (app.user && app.patientsLoading)) {
    body = <Screen><AppText>Loading…</AppText></Screen>;
  } else if (!app.user) {
    body = <SignInScreen />;
  } else if (app.patientsError) {
    body = <Screen title="Could not load"><ErrorText error={app.patientsError} /></Screen>;
  } else if (app.patients.length === 0) {
    body = <CreatePatientScreen />;
  } else if (wide) {
    body = (
      <View style={{ flex: 1, flexDirection: 'row' }}>
        <SideNav />
        <View style={{ flex: 1 }}>
          <Stack screenOptions={stackOptions} />
        </View>
      </View>
    );
  } else {
    body = (
      <>
        <PatientBar />
        <View style={{ flex: 1 }}>
          <Stack screenOptions={stackOptions} />
        </View>
        <BottomNav />
      </>
    );
  }
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }} edges={['top', 'left', 'right']}>
      <DemoBanner />
      {body}
    </SafeAreaView>
  );
}

export default function RootLayout() {
  const [repo] = useState(createRepo);
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <AppStateProvider repo={repo}>
        <Gate />
      </AppStateProvider>
    </SafeAreaProvider>
  );
}
