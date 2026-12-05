/**
 * On-device dose feedback (instant, from cached data) and reconciliation with the authority's
 * result. Wording comes only from the dose engine's describeResult.
 */
import {
  checkDose, describeResult, DoseInputError, FutureDatedError, type CheckResult, type DoseLimit,
} from '@medweb/dose-engine';
import { checkInputFor, type MappedCheck } from '../data/engineMapping';
import type { MedicationData } from '../data/rows';
import { deviceZone } from './time';

export type Preview =
  | { kind: 'result'; result: CheckResult; approximations: MappedCheck['approximations'] }
  | { kind: 'future_dated' }
  | { kind: 'unavailable'; message: string };

export function previewCheck(data: MedicationData, regimenId: string, units: number | null, atIso: string, nowIso: string): Preview {
  try {
    const mapped = checkInputFor(data.inputs, { regimen_id: regimenId, units, at: atIso }, nowIso);
    return { kind: 'result', result: checkDose(mapped.input), approximations: mapped.approximations };
  } catch (e) {
    if (e instanceof FutureDatedError) return { kind: 'future_dated' };
    if (e instanceof DoseInputError) return { kind: 'unavailable', message: e.message };
    return { kind: 'unavailable', message: e instanceof Error ? e.message : 'The check could not run.' };
  }
}

export function limitsForDescribe(data: MedicationData): DoseLimit[] {
  return data.inputs.limits;
}

/** describeResult in the device's zone, with recorded limits so each total names its source. */
export function describe(result: CheckResult, data: MedicationData | null, zone: string = deviceZone()): string[] {
  return describeResult(result, { timeZone: zone, limits: data ? limitsForDescribe(data) : [] });
}

/** Does the authority's result differ from the on-device one in anything the person sees? */
export function resultsDiffer(local: CheckResult | null, server: CheckResult | null): boolean {
  if (!local || !server) return false;
  const instant = (s: string | null) => (s === null ? null : Date.parse(s));
  if (local.within_recorded_limits !== server.within_recorded_limits) return true;
  if (instant(local.next_allowed_at) !== instant(server.next_allowed_at)) return true;
  const reasons = (r: CheckResult) => r.reasons.map((x) => `${x.rule}|${x.limit_id ?? ''}|${instant(x.earliest_at)}`).join(',');
  if (reasons(local) !== reasons(server)) return true;
  const totals = (r: CheckResult) => r.totals.map((t) => `${t.ingredient}|${t.window_hours}|${Number(t.used_mg)}|${Number(t.proposed_mg)}|${Number(t.max_mg)}`).join(',');
  if (totals(local) !== totals(server)) return true;
  return local.warnings.join(',') !== server.warnings.join(',');
}

/**
 * Lines for a compact card, taken verbatim from describeResult: the first sentence, when the
 * recorded limits next allow the dose (if outside one), and a missing-limit notice.
 */
export function summaryLines(lines: string[]): string[] {
  const first = lines[0];
  const next = lines.find((l) => l.startsWith('Your recorded limits next allow') || l.startsWith('No later time brings'));
  const noLimit = lines.find((l) => l.startsWith('No limit'));
  return [first, next, noLimit].filter((x): x is string => typeof x === 'string');
}
