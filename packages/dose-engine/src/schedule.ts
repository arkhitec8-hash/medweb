/**
 * Scheduled wall-clock times turned into instants (for reminders), and missed
 * scheduled doses. Missed doses are reported only; nothing here suggests
 * catching up, doubling or taking anything.
 */
import { DoseInputError } from "./errors.ts";
import {
  MINUTE_MS, type WallClockResolution, addDays, assertZone, formatDate, formatInstant,
  localFields, parseInstant, wallClockToInstant,
} from "./time.ts";
import type { DoseEvent, Regimen } from "./types.ts";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface Occurrence {
  regimen_id: string;
  /** Local calendar date in the patient's zone, "YYYY-MM-DD". */
  local_date: string;
  /** Scheduled wall-clock time as recorded, "HH:MM". */
  local_time: string;
  /** The instant, ISO 8601 UTC. */
  at: string;
  /**
   * "exact": the wall-clock time exists once that day.
   * "gap_shifted_forward": it did not exist (clocks went forward) and was moved
   *   forward by the size of the gap (02:30 -> 03:30 on a one-hour change).
   * "ambiguous_later": it occurred twice (clocks went back); the later one is used.
   * Same choices as PostgreSQL's `timestamp AT TIME ZONE`, so app and database agree.
   */
  resolution: WallClockResolution;
}

type ScheduleRegimen = Pick<Regimen, "id" | "kind" | "schedule_times">;

function scheduleTimes(regimen: ScheduleRegimen): { hour: number; minute: number; text: string }[] {
  if (typeof regimen !== "object" || regimen === null) throw new DoseInputError("regimen must be an object");
  if (regimen.kind !== "scheduled") throw new DoseInputError(`regimen ${String(regimen.id)} is not a scheduled regimen`);
  const times = regimen.schedule_times;
  if (!Array.isArray(times) || times.length === 0) throw new DoseInputError(`regimen ${regimen.id} has no schedule_times`);
  const seen = new Set<string>();
  return times.map((t, i) => {
    const m = typeof t === "string" ? HHMM_RE.exec(t) : null;
    if (!m) throw new DoseInputError(`regimen ${regimen.id} schedule_times[${i}] (${JSON.stringify(t)}) must be HH:MM`);
    if (seen.has(t)) throw new DoseInputError(`regimen ${regimen.id} schedule_times[${i}] (${t}) is duplicated`);
    seen.add(t);
    return { hour: Number(m[1]), minute: Number(m[2]), text: t };
  });
}

/**
 * Every scheduled occurrence with from <= at < to, sorted by instant. Each
 * scheduled time produces exactly one occurrence per local calendar day, including
 * on daylight-saving change days (see Occurrence.resolution).
 */
export function scheduleOccurrences(regimen: ScheduleRegimen, zone: string, from: string, to: string): Occurrence[] {
  const times = scheduleTimes(regimen);
  assertZone(zone, "zone");
  const fromMs = parseInstant(from, "from");
  const toMs = parseInstant(to, "to");
  if (toMs < fromMs) throw new DoseInputError("to must not be before from");
  const f = localFields(fromMs, zone);
  const l = localFields(toMs, zone);
  const last = { year: l.year, month: l.month, day: l.day };
  const out: Occurrence[] = [];
  // Start a day early and end a day late so no local day overlapping [from, to) is missed.
  for (let d = addDays({ year: f.year, month: f.month, day: f.day }, -1); ; d = addDays(d, 1)) {
    for (const t of times) {
      const { at, resolution } = wallClockToInstant(d, t.hour, t.minute, zone);
      if (at >= fromMs && at < toMs) {
        out.push({ regimen_id: regimen.id, local_date: formatDate(d), local_time: t.text, at: formatInstant(at), resolution });
      }
    }
    if (formatDate(d) > formatDate(addDays(last, 1))) break;
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.local_time < b.local_time ? -1 : 1));
}

export interface MissedDose {
  regimen_id: string;
  local_date: string;
  local_time: string;
  scheduled_at: string;
}

/**
 * Scheduled occurrences in [from, to) with no taken or skipped (non-voided) event
 * of the regimen within `tolerance_minutes` either side, counting only occurrences
 * whose tolerance has fully passed by `now`. Each event accounts for at most one
 * occurrence. This is a report of what was not recorded, nothing more.
 */
export function missedDoses(input: {
  regimen: ScheduleRegimen;
  zone: string;
  events: Pick<DoseEvent, "id" | "regimen_id" | "taken_at" | "status" | "voided">[];
  from: string;
  to: string;
  now: string;
  tolerance_minutes: number;
}): MissedDose[] {
  const tol = input.tolerance_minutes;
  if (typeof tol !== "number" || !Number.isSafeInteger(tol) || tol <= 0) {
    throw new DoseInputError("tolerance_minutes must be a positive whole number");
  }
  const tolMs = tol * MINUTE_MS;
  const now = parseInstant(input.now, "now");
  if (!Array.isArray(input.events)) throw new DoseInputError("events must be an array");
  const events = input.events
    .map((e, i) => {
      if (e.status !== "taken" && e.status !== "skipped") throw new DoseInputError(`events[${i}].status must be "taken" or "skipped"`);
      if (typeof e.voided !== "boolean") throw new DoseInputError(`events[${i}].voided must be true or false`);
      return { id: e.id, regimen_id: e.regimen_id, at: parseInstant(e.taken_at, `events[${i}].taken_at`), voided: e.voided };
    })
    .filter((e) => !e.voided && e.regimen_id === input.regimen.id)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const used = new Set<string>();
  const missed: MissedDose[] = [];
  for (const occ of scheduleOccurrences(input.regimen, input.zone, input.from, input.to)) {
    const at = Date.parse(occ.at);
    const match = events.find((e) => !used.has(e.id) && Math.abs(e.at - at) <= tolMs);
    if (match) {
      used.add(match.id);
      continue;
    }
    if (at + tolMs <= now) {
      missed.push({ regimen_id: occ.regimen_id, local_date: occ.local_date, local_time: occ.local_time, scheduled_at: occ.at });
    }
  }
  return missed;
}
