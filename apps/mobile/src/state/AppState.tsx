/**
 * App-wide state: the repo, the signed-in user, and the patient being looked at (with the
 * caller's role on that patient, which decides whether logging controls are shown).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthUser, HealthRepo } from '../data/repo';
import { canWrite } from '../data/repo';
import type { PatientSummary } from '../data/rows';

const SELECTED_KEY = 'medweb.selectedPatient.v1';

interface AppStateValue {
  repo: HealthRepo;
  mode: HealthRepo['mode'];
  user: AuthUser | null;
  authLoading: boolean;
  setUser: (u: AuthUser | null) => void;
  patients: PatientSummary[];
  patientsLoading: boolean;
  patientsError: unknown;
  patient: PatientSummary | null;
  selectPatient: (id: string) => void;
  canWrite: boolean;
}

const Ctx = createContext<AppStateValue | null>(null);

export function useApp(): AppStateValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppStateProvider');
  return v;
}

/** The selected patient; screens behind the root gate can rely on it. */
export function usePatient(): PatientSummary & { writable: boolean } {
  const { patient, canWrite: writable } = useApp();
  if (!patient) throw new Error('No patient selected');
  return { ...patient, writable };
}

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: 1 }, mutations: { retry: 0 } },
  });
}

function Inner(props: { repo: HealthRepo; children: ReactNode }) {
  const { repo } = props;
  const qc = useQueryClient();
  const [user, setUserState] = useState<AuthUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    repo.auth.currentUser().then((u) => {
      if (alive) {
        setUserState(u);
        setAuthLoading(false);
      }
    }).catch(() => alive && setAuthLoading(false));
    const off = repo.auth.onChange((u) => setUserState(u));
    AsyncStorage.getItem(SELECTED_KEY).then((id) => alive && id && setSelectedId(id)).catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, [repo]);

  const setUser = useCallback((u: AuthUser | null) => {
    setUserState(u);
    qc.clear();
  }, [qc]);

  const patientsQ = useQuery({
    queryKey: ['patients', user?.id ?? null],
    queryFn: () => repo.listPatients(),
    enabled: !!user,
  });
  const patients = useMemo(() => patientsQ.data ?? [], [patientsQ.data]);
  const patient = patients.find((p) => p.patient_id === selectedId) ?? patients[0] ?? null;

  const selectPatient = useCallback((id: string) => {
    setSelectedId(id);
    AsyncStorage.setItem(SELECTED_KEY, id).catch(() => undefined);
  }, []);

  const value: AppStateValue = {
    repo, mode: repo.mode, user, authLoading, setUser,
    patients, patientsLoading: patientsQ.isLoading, patientsError: patientsQ.error,
    patient, selectPatient, canWrite: canWrite(patient?.role),
  };
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>;
}

export function AppStateProvider(props: { repo: HealthRepo; client?: QueryClient; children: ReactNode }) {
  const [client] = useState(() => props.client ?? makeQueryClient());
  return (
    <QueryClientProvider client={client}>
      <Inner repo={props.repo}>{props.children}</Inner>
    </QueryClientProvider>
  );
}
