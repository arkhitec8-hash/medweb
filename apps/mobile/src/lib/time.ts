/**
 * Time handling. Instants are stored as UTC ISO strings together with the IANA zone they were
 * logged in; they are displayed in the device's local zone. Scheduled doses are wall-clock times
 * in the patient's zone (the dose engine turns them into instants).
 */

/** The 5-minute future tolerance of docs/dose-rules.md rule 6, used for every back-dating picker. */
export const MAX_FUTURE_MS = 5 * 60_000;
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function partsFor(zone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    partsFormatters.set(zone, f);
  }
  return f;
}

export interface LocalFields {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
}

export function localFields(ms: number, zone: string): LocalFields {
  const out: Record<string, number> = {};
  for (const p of partsFor(zone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year ?? 1970, month: out.month ?? 1, day: out.day ?? 1,
    hour: (out.hour ?? 0) % 24, minute: out.minute ?? 0, second: out.second ?? 0,
  };
}

/** Local calendar date "YYYY-MM-DD" of an instant in a zone. */
export function localDate(ms: number, zone: string): string {
  const f = localFields(ms, zone);
  return `${f.year}-${pad(f.month)}-${pad(f.day)}`;
}

/** "HH:MM" of an instant in a zone. */
export function localTime(ms: number, zone: string): string {
  const f = localFields(ms, zone);
  return `${pad(f.hour)}:${pad(f.minute)}`;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/**
 * The instant at which the wall clock in `zone` shows date + time. A time skipped by a
 * daylight-saving change moves forward by the gap; a repeated time uses the later occurrence
 * (the same rule as the dose engine and PostgreSQL).
 */
export function zonedToInstant(date: string, time: string, zone: string): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (ms: number) => {
    const f = localFields(ms, zone);
    return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - Math.floor(ms / 1000) * 1000;
  };
  // Candidates from the offsets just before and after; pick the later valid one.
  const o1 = offsetAt(naive - DAY_MS / 2);
  const o2 = offsetAt(naive + DAY_MS / 2);
  const candidates = [naive - o1, naive - o2].filter((c) => {
    const f = localFields(c, zone);
    return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute) === naive;
  });
  if (candidates.length > 0) return Math.max(...candidates);
  // In a gap: shift forward by the gap size (offset after minus offset before).
  return naive - o1;
}

export function startOfLocalDay(ms: number, zone: string): number {
  return zonedToInstant(localDate(ms, zone), '00:00', zone);
}

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** True if `atMs` is more than 5 minutes after `nowMs` (rule 6). */
export function isTooFarInFuture(atMs: number, nowMs: number): boolean {
  return atMs - nowMs > MAX_FUTURE_MS;
}

/** Clamp a picked time so it is never more than 5 minutes ahead of now. */
export function clampToAllowed(atMs: number, nowMs: number): number {
  return Math.min(atMs, nowMs + MAX_FUTURE_MS);
}

// --- Display (device's local zone unless told otherwise) -----------------------------------

const displayFormatters = new Map<string, Intl.DateTimeFormat>();
function display(key: string, zone: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${key}|${zone}`;
  let f = displayFormatters.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, { ...opts, timeZone: zone });
    displayFormatters.set(k, f);
  }
  return f;
}

export function formatTime(iso: string | number, zone: string = deviceZone()): string {
  return display('t', zone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}

export function formatDate(iso: string | number, zone: string = deviceZone()): string {
  return display('d', zone, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
}

export function formatDateTime(iso: string | number, zone: string = deviceZone()): string {
  return `${formatDate(iso, zone)}, ${formatTime(iso, zone)}`;
}

/** A calendar date "YYYY-MM-DD" for display, without any time-zone shift. */
export function formatCalendarDate(date: string): string {
  return display('cd', 'UTC', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
}

/** "Today", "Yesterday" or the date, in the device zone. */
export function relativeDay(iso: string | number, nowMs: number, zone: string = deviceZone()): string {
  const d = localDate(new Date(iso).getTime(), zone);
  const today = localDate(nowMs, zone);
  if (d === today) return 'Today';
  if (d === addDays(today, -1)) return 'Yesterday';
  return formatDate(iso, zone);
}

export function parseHHMM(text: string): string | null {
  const m = /^\s*(\d{1,2})[:.]?(\d{2})\s*$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
}

export function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const t = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === text;
}
