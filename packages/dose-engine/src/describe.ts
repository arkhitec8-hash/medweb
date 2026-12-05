/**
 * User-facing sentences for a CheckResult. They state the recorded rule, its
 * source and the arithmetic. They never call a dose "safe" and never advise
 * what to take; when no limit is recorded they say so.
 *
 * Works on a CheckResult from either this library or the database.
 */
import { AMOUNT_DP, parseScaled, scaledToNumber } from "./decimal.ts";
import type { CheckResult, DoseLimit, Reason, Total } from "./types.ts";

export interface DescribeOptions {
  /** BCP 47 locale for number and date formatting. Wording is English. Default "en-AU". */
  locale?: string;
  /** IANA zone for displaying times. Default "UTC". */
  timeZone?: string;
  /** Recorded limits, used only to name the source of each total. */
  limits?: Pick<DoseLimit, "id" | "scope" | "ingredient" | "window_hours" | "max_amount" | "source">[];
}

const RULE_NAMES: Record<Reason["rule"], string> = {
  min_interval: "Minimum time between doses",
  ingredient_window: "Limit for this ingredient across all products",
  regimen_window: "Limit for this product",
};

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function describeResult(result: CheckResult, options: DescribeOptions = {}): string[] {
  const locale = options.locale ?? "en-AU";
  const timeZone = options.timeZone ?? "UTC";
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 9 });
  const when = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" });
  const fmtTime = (iso: string): string => when.format(new Date(iso));
  const mg = (n: number): string => `${num.format(n)} mg`;

  const sourceOfTotal = (t: Total): string | null => {
    const matches = (options.limits ?? []).filter((l) =>
      l.scope === "ingredient" && l.ingredient === t.ingredient && l.window_hours === t.window_hours && Number(l.max_amount) === t.max_mg);
    if (matches.length !== 1 || !matches[0]) return null;
    const s = matches[0].source;
    return [s.prescriber, s.date, s.note].filter((x) => typeof x === "string" && x.trim() !== "").map((x) => (x as string).trim()).join(", ");
  };

  const out: string[] = [];
  out.push(result.within_recorded_limits
    ? "This dose is within the limits you have recorded."
    : "This dose is outside a limit you have recorded.");

  for (const r of result.reasons) {
    // Show any ISO instants inside the arithmetic in the person's own time zone.
    const detail = r.detail.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z/g, (iso) => fmtTime(iso));
    let s = `${RULE_NAMES[r.rule]} (recorded source: ${r.source}): ${detail}.`;
    if (r.later_event_id !== undefined && r.later_event_id !== null) {
      s += " This is because of a dose recorded after this entry's time; that dose stays as recorded.";
    }
    s += r.earliest_at === null
      ? " The proposed amount on its own is more than this limit, so no later time brings it within it."
      : ` This rule is next met at ${fmtTime(r.earliest_at)}.`;
    out.push(s);
  }

  for (const t of result.totals) {
    const src = sourceOfTotal(t);
    const sum = scaledToNumber(parseScaled(t.used_mg, AMOUNT_DP, "used_mg") + parseScaled(t.proposed_mg, AMOUNT_DP, "proposed_mg"), AMOUNT_DP);
    out.push(
      `${capitalise(t.ingredient)}: ${mg(t.used_mg)} recorded in the last ${num.format(t.window_hours)} h` +
      (t.proposed_mg > 0 ? ` + ${mg(t.proposed_mg)} proposed = ${mg(sum)}` : ", nothing added by this dose") +
      ` of a recorded maximum of ${mg(t.max_mg)}` + (src ? ` (${src})` : "") + ".",
    );
  }

  if (!result.within_recorded_limits) {
    out.push(result.next_allowed_at === null
      ? "No later time brings this amount within your recorded limits, because the amount on its own is more than a recorded maximum."
      : `Your recorded limits next allow this dose at ${fmtTime(result.next_allowed_at)}.`);
  }

  for (const w of result.warnings) {
    if (w === "duplicate_recent") {
      out.push("Another dose of this medicine is recorded within 2 minutes of this time. Please check this is not the same dose entered twice.");
    } else if (w === "no_limit_recorded") {
      out.push(result.totals.length === 0 && result.reasons.length === 0
        ? "No limit is recorded for this medicine's ingredients, so its amounts have not been compared with any limit."
        : "No limit across all products is recorded for at least one ingredient of this medicine, so that ingredient's total has not been compared with any limit.");
    } else if (w === "backdated") {
      out.push("This entry is back-dated. It was checked against doses recorded both before and after its time; doses already recorded are not changed.");
    }
  }
  return out;
}
