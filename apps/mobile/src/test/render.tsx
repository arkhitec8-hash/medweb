/** Shared harness for component tests: demo repo, fixed clock, no real navigation. */
import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { DemoRepo } from '../data/demo/DemoRepo';
import { memoryStore } from '../data/demo/store';
import type { HealthRepo } from '../data/repo';
import { AppStateProvider, useApp } from '../state/AppState';
import { ClockProvider } from '../state/clock';

export const NOW = Date.parse('2026-12-06T04:30:00Z');
export const ZONE = 'Australia/Sydney';

export async function demoRepo() {
  const repo = new DemoRepo({ store: memoryStore(), zone: ZONE, now: () => NOW });
  const patients = await repo.listPatients();
  return { repo, owner: patients.find((p) => p.role === 'owner')!, viewer: patients.find((p) => p.role === 'viewer')! };
}

/** Like the root layout: screens appear once the patient list has loaded. */
function Ready(props: { children: ReactNode }) {
  return useApp().patient ? <>{props.children}</> : null;
}

export function renderWithApp(repo: HealthRepo, ui: ReactNode) {
  return render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 400, height: 800 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      <AppStateProvider repo={repo} client={new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } })}>
        <ClockProvider now={() => NOW}>
          <Ready>{ui}</Ready>
        </ClockProvider>
      </AppStateProvider>
    </SafeAreaProvider>,
  );
}
