/** Name lookups for describing timeline rows (medicine by regimen, clinician, problem). */
import { useMemo } from 'react';
import { useMedicationData, usePractitioners, useThreads } from '../state/queries';

export function useNames(patientId: string) {
  const meds = useMedicationData(patientId);
  const pracs = usePractitioners(patientId);
  const threads = useThreads(patientId);
  return useMemo(() => {
    const medById = new Map((meds.data?.medications ?? []).map((m) => [m.id, m]));
    const regToMed = new Map((meds.data?.regimens ?? []).map((r) => [r.id, medById.get(r.medication_id) ?? null]));
    const pracById = new Map((pracs.data ?? []).map((p) => [p.id, p.name]));
    const threadById = new Map((threads.data ?? []).map((t) => [t.id, t.title]));
    return {
      medication: (regimenId: string) => regToMed.get(regimenId) ?? null,
      practitioner: (id: string) => pracById.get(id) ?? null,
      thread: (id: string) => threadById.get(id) ?? null,
    };
  }, [meds.data, pracs.data, threads.data]);
}
