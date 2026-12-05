/**
 * Instants are integer milliseconds since the Unix epoch. Interval and window
 * maths use instants only. Time zones (IANA, via the built-in Intl API, so no
 * runtime dependency) are used only to turn scheduled wall-clock times into instants.
 */
import { DoseInputError } from "./errors.ts";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/** Parse a strict ISO 8601 UTC instant ("...Z", optional milliseconds). */
export function parseInstant(value: unknown, field: string): number {
  if (typeof value !== "string") throw new DoseInputError(`${field} must be an ISO 8601 UTC string`);
  const m = INSTANT_RE.exec(value);
  if (!m) throw new DoseInputError(`${field} (${JSON.stringify(value)}) must be ISO 8601 UTC ending in Z, e.g. 2026-12-05T14:20:00Z`);
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  const t = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const back = new Date(t);
  if (
    back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d ||
    back.getUTCHours() !== h || back.getUTCMinutes() !== mi || back.getUTCSeconds() !== s
  ) {
    throw new DoseInputError(`${field} (${value}) is not a real calendar instant`);
  }
  return t;
}

/** Format as "YYYY-MM-DDTHH:MM:SSZ", adding ".mmm" only when milliseconds are non-zero. */
export function formatInstant(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.endsWith(".000Z") ? iso.slice(0, -5) + "Z" : iso;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(zone, f);
  }
  return f;
}

export function isValidZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0) return false;
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
}

export function assertZone(zone: unknown, field: string): string {
  if (!isValidZone(zone)) throw new DoseInputError(`${field} (${JSON.stringify(zone)}) is not a known IANA time zone`);
  return zone;
}

export interface LocalFields { year: number; month: number; day: number; hour: number; minute: number; second: number }

export function localFields(ms: number, zone: string): LocalFields {
  const parts = formatterFor(zone).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** UTC offset of `zone` at instant `ms`, in milliseconds (local = utc + offset). */
export function offsetAt(ms: number, zone: string): number {
  const f = localFields(ms - (((ms % 1000) + 1000) % 1000), zone);
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  return asUtc - (ms - (((ms % 1000) + 1000) % 1000));
}

export type WallClockResolution = "exact" | "gap_shifted_forward" | "ambiguous_later";

/**
 * Turn a local wall-clock time into exactly one instant, with the same
 * disambiguation PostgreSQL uses for `timestamp AT TIME ZONE zone`:
 *  - a time that does not exist (clocks go forward) is read with the offset in
 *    force just before the change, i.e. it moves forward by the size of the gap
 *    (02:30 on the Sydney spring-forward night becomes 03:30 daylight time);
 *  - a time that occurs twice (clocks go back) is read with the offset in force
 *    just after the change, i.e. the later of the two occurrences.
 * Assumes at most one offset change within 24 hours either side, true of all real zones.
 */
export function wallClockToInstant(
  date: { year: number; month: number; day: number },
  hour: number,
  minute: number,
  zone: string,
): { at: number; resolution: WallClockResolution } {
  const local = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0);
  const before = offsetAt(local - DAY_MS, zone);
  const after = offsetAt(local + DAY_MS, zone);
  const valid = (offset: number): boolean => offsetAt(local - offset, zone) === offset;
  if (before === after) return { at: local - before, resolution: "exact" };
  const vb = valid(before);
  const va = valid(after);
  if (vb && va) return { at: local - after, resolution: "ambiguous_later" };
  if (vb) return { at: local - before, resolution: "exact" };
  if (va) return { at: local - after, resolution: "exact" };
  return { at: local - before, resolution: "gap_shifted_forward" };
}

/** Add whole days to a calendar date. */
export function addDays(date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day) + days * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function formatDate(date: { year: number; month: number; day: number }): string {
  return `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}
