/** React Query hooks over HealthRepo. Keys are per patient; writes invalidate what they touch. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApp } from './AppState';

export const keys = {
  meds: (pid: string) => ['meds', pid] as const,
  threads: (pid: string) => ['threads', pid] as const,
  story: (tid: string) => ['story', tid] as const,
  timeline: (pid: string, days: number) => ['timeline', pid, days] as const,
  episodes: (pid: string) => ['episodes', pid] as const,
  practitioners: (pid: string) => ['practitioners', pid] as const,
};

export function useMedicationData(pid: string) {
  const { repo } = useApp();
  return useQuery({ queryKey: keys.meds(pid), queryFn: () => repo.loadMedicationData(pid) });
}

export function useThreads(pid: string) {
  const { repo } = useApp();
  return useQuery({ queryKey: keys.threads(pid), queryFn: () => repo.listThreads(pid) });
}

export function useThreadStory(tid: string) {
  const { repo } = useApp();
  return useQuery({ queryKey: keys.story(tid), queryFn: () => repo.threadStory(tid) });
}

/** The last `days` days of the timeline (null = everything). */
export function useTimeline(pid: string, days: number | null) {
  const { repo } = useApp();
  return useQuery({
    queryKey: keys.timeline(pid, days ?? -1),
    queryFn: () => repo.timeline(pid, days === null ? null : new Date(Date.now() - days * 86_400_000).toISOString(), null),
  });
}

export function useOpenEpisodes(pid: string) {
  const { repo } = useApp();
  return useQuery({ queryKey: keys.episodes(pid), queryFn: () => repo.openEpisodes(pid) });
}

/** A write that refreshes everything for the patient afterwards (records are linked everywhere). */
export function useWrite<TArgs, TResult>(fn: (args: TArgs) => Promise<TResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'patients' });
    },
  });
}

export function usePractitioners(pid: string) {
  const { repo } = useApp();
  return useQuery({ queryKey: keys.practitioners(pid), queryFn: () => repo.listPractitioners(pid) });
}
