/**
 * The dose check: rules 1 to 7 of docs/dose-rules.md.
 *
 * Every mg figure is an exact scaled BigInt (see decimal.ts); every time is an
 * integer millisecond instant. Nothing here reads a clock: `now` is an input.
 */
import { AMOUNT_DP, UNIT_DP, parseScaled, scaledToNumber, scaledToString } from "./decimal.ts";
import { DoseInputError, FutureDatedError } from "./errors.ts";
import { MINUTE_MS, formatInstant, parseInstant } from "./time.ts";
import type { CheckInput, CheckResult, Reason, Rule, Total, Warning } from "./types.ts";
import { type NData, type NEvent, type NLimit, type NRegimen, normaliseData } from "./validate.ts";

/** Rule 6: proposed time may be at most this far ahead of `now`. */
export const FUTURE_TOLERANCE_MS = 5 * MINUTE_MS;
/** Rule 7: another taken dose of the same regimen this close to t (either side, inclusive) warns. */
export const DUPLICATE_WINDOW_MS = 2 * MINUTE_MS;

const RULE_RANK: Record<Rule, number> = { min_interval: 0, ingredient_window: 1, regimen_window: 2 };

function isLive(e: NEvent): boolean {
  return e.status === "taken" && !e.voided;
}

/** Amount (mg scaled by 10^AMOUNT_DP) of `ingredient` in `units` of a regimen's product. */
function mgOf(regimen: NRegimen, ingredient: string, units: bigint): bigint {
  const strength = regimen.product.strengths.get(ingredient);
  return strength === undefined ? 0n : units * strength;
}

/** One rule, evaluated as a function of the candidate instant s. */
interface RuleEval {
  rule: Rule;
  limit: NLimit | null;
  source: string;
  /** Can this rule ever pass for the proposed units? (false = proposed alone exceeds) */
  feasible: boolean;
  passesAt(s: number): boolean;
  /** Instants at which a recorded dose stops counting against this rule. */
  releasePoints(): number[];
  /** Earliest (by taken_at, then id) event after s that makes this rule fail at s, if any. */
  laterEventAt(s: number): NEvent | null;
  detailAt(s: number): string;
}

interface WindowEval extends RuleEval {
  limit: NLimit;
  /** Live events counted by this window (before any time filtering). */
  counted: NEvent[];
  proposedAmount: bigint;
  /** Counted events in (end - window, end], and their total. */
  usedAt(end: number): { used: bigint; ids: NEvent[] };
}

function fmtAmount(limit: NLimit, v: bigint, unitName: string): string {
  return limit.amountUnit === "mg"
    ? `${scaledToString(v, AMOUNT_DP)} mg`
    : `${scaledToString(v, UNIT_DP)} ${unitName}`;
}

function byTimeThenId(a: NEvent, b: NEvent): number {
  return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function makeWindowEval(limit: NLimit, data: NData, regimen: NRegimen, units: bigint): WindowEval {
  let counted: NEvent[];
  let amount: (e: NEvent) => bigint;
  let proposedAmount: bigint;
  let rule: Rule;
  let what: string;
  if (limit.scope === "ingredient") {
    const ing = limit.ingredient as string;
    rule = "ingredient_window";
    counted = data.events.filter((e) => isLive(e) && e.regimen.countsTowardIngredientTotal && e.regimen.product.strengths.has(ing));
    amount = (e) => mgOf(e.regimen, ing, e.units);
    // Rule 3: a regimen excluded from ingredient totals (by a recorded instruction) adds nothing.
    proposedAmount = regimen.countsTowardIngredientTotal ? mgOf(regimen, ing, units) : 0n;
    what = `${ing} from all products`;
  } else {
    // A regimen-scope limit applies to the product: every regimen of every version of the
    // same product counts. Each dose is measured at the strength of the version it was
    // logged against (0 mg if that version lacks the ingredient, as in the database).
    const family = (limit.regimen as NRegimen).product.family;
    rule = "regimen_window";
    counted = data.events.filter((e) => isLive(e) && e.regimen.product.family === family);
    if (limit.amountUnit === "units") {
      amount = (e) => e.units;
      proposedAmount = units;
    } else {
      const ing = limit.ingredient as string;
      if (!regimen.product.strengths.has(ing)) {
        throw new DoseInputError(`limit ${limit.id} counts ${ing}, which is not an ingredient of product ${regimen.product.id}`);
      }
      amount = (e) => mgOf(e.regimen, ing, e.units);
      proposedAmount = mgOf(regimen, ing, units);
    }
    what = limit.amountUnit === "units" ? (limit.regimen as NRegimen).product.name : `${limit.ingredient as string} in ${(limit.regimen as NRegimen).product.name}`;
  }
  counted.sort(byTimeThenId);
  const W = limit.windowMs;
  const unitName = (limit.regimen ?? regimen).product.unit;
  const usedAt = (end: number): { used: bigint; ids: NEvent[] } => {
    let used = 0n;
    const ids: NEvent[] = [];
    for (const e of counted) {
      if (e.at > end - W && e.at <= end) {
        used += amount(e);
        ids.push(e);
      }
    }
    return { used, ids };
  };
  const overAt = (end: number): boolean => usedAt(end).used + proposedAmount > limit.max;
  // Rule 5: windows ending at each later counted event e with s < e < s + window
  // also contain the proposed dose at s.
  const laterEndpoints = (s: number): NEvent[] => counted.filter((e) => e.at > s && e.at < s + W);
  const laterEventAt = (s: number): NEvent | null => laterEndpoints(s).find((e) => overAt(e.at)) ?? null;
  const describe = (end: number, label: string): string => {
    const used = usedAt(end).used;
    return `${what} in the ${limit.windowHours} h up to ${label}: ` +
      `${fmtAmount(limit, used, unitName)} recorded + ${fmtAmount(limit, proposedAmount, unitName)} proposed = ` +
      `${fmtAmount(limit, used + proposedAmount, unitName)}, more than the recorded maximum of ${fmtAmount(limit, limit.max, unitName)}`;
  };
  return {
    rule, limit, source: limit.source, counted, proposedAmount, usedAt,
    feasible: proposedAmount <= limit.max,
    passesAt: (s) => !overAt(s) && laterEventAt(s) === null,
    releasePoints: () => counted.map((e) => e.at + W),
    laterEventAt,
    detailAt: (s) => {
      const parts: string[] = [];
      if (overAt(s)) parts.push(describe(s, formatInstant(s)));
      const later = laterEventAt(s);
      if (later) parts.push(describe(later.at, `the later dose recorded at ${formatInstant(later.at)}`));
      return parts.join("; ");
    },
  };
}

function makeIntervalEval(regimen: NRegimen, data: NData): RuleEval | null {
  const interval = regimen.minIntervalMs;
  if (interval === null) return null;
  // The proposed row's interval applies to taken doses of every row of its chain.
  const own = data.events.filter((e) => isLive(e) && e.regimen.chain === regimen.chain).sort(byTimeThenId);
  // Rule 1: every taken event e of the regimen must satisfy |e - s| >= interval
  // (before or after s; an event at exactly s blocks).
  const blocking = (s: number): NEvent[] => own.filter((e) => Math.abs(e.at - s) < interval);
  const mins = regimen.minIntervalMinutes as number;
  return {
    rule: "min_interval", limit: null, source: regimen.source, feasible: true,
    passesAt: (s) => blocking(s).length === 0,
    releasePoints: () => own.map((e) => e.at + interval),
    laterEventAt: (s) => blocking(s).find((e) => e.at > s) ?? null,
    detailAt: (s) => blocking(s)
      .map((e) => e.at <= s
        ? `dose recorded at ${formatInstant(e.at)} + minimum interval of ${mins} min = ${formatInstant(e.at + interval)}, later than ${formatInstant(s)}`
        : `later dose recorded at ${formatInstant(e.at)} is less than the minimum interval of ${mins} min after ${formatInstant(s)}`)
      .join("; "),
  };
}

/** Earliest instant >= t at which every rule passes; null if any rule can never pass. */
function earliestPassing(rules: RuleEval[], t: number): number | null {
  if (rules.some((r) => !r.feasible)) return null;
  // Pass/fail can only change from fail to pass at an instant where some recorded dose
  // leaves a window (e + window) or an interval ends (e + interval): between those
  // instants a failing window ending at s or at a later event keeps failing (doses
  // only enter), and a blocking interval keeps blocking. So t and those release
  // points are the only candidates.
  const candidates = new Set<number>([t]);
  for (const r of rules) for (const p of r.releasePoints()) if (p > t) candidates.add(p);
  const sorted = [...candidates].sort((a, b) => a - b);
  for (const s of sorted) if (rules.every((r) => r.passesAt(s))) return s;
  // Unreachable: at the last release point every counted dose has left every window.
  throw new Error("dose-engine internal error: no passing instant found");
}

interface Prepared {
  data: NData;
  regimen: NRegimen;
  units: bigint;
  t: number;
  now: number;
  rules: RuleEval[];
  windows: WindowEval[];
}

function prepare(input: CheckInput): Prepared {
  if (typeof input !== "object" || input === null) throw new DoseInputError("input must be an object");
  const data = normaliseData(input);
  const now = parseInstant(input.now, "now");
  const p = input.proposed;
  if (typeof p !== "object" || p === null) throw new DoseInputError("proposed must be an object");
  const regimen = data.regimens.get(p.regimen_id);
  if (!regimen) throw new DoseInputError(`proposed.regimen_id (${String(p.regimen_id)}) does not match any regimen`);
  const units = p.units === undefined || p.units === null ? regimen.unitsPerDose : parseScaled(p.units, UNIT_DP, "proposed.units");
  if (units <= 0n) throw new DoseInputError("proposed.units must be greater than zero");
  const t = p.at === undefined || p.at === null ? now : parseInstant(p.at, "proposed.at");
  if (t - now > FUTURE_TOLERANCE_MS) {
    throw new FutureDatedError(`proposed time ${formatInstant(t)} is more than 5 minutes after now (${formatInstant(now)})`);
  }
  const ingredients = regimen.product.strengths;
  const windows = data.limits
    .filter((l) =>
      l.scope === "ingredient"
        ? ingredients.has(l.ingredient as string)
        : (l.regimen as NRegimen).product.family === regimen.product.family)
    .map((l) => makeWindowEval(l, data, regimen, units));
  const interval = makeIntervalEval(regimen, data);
  const rules: RuleEval[] = interval ? [interval, ...windows] : [...windows];
  return { data, regimen, units, t, now, rules, windows };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rules 1 to 7. Throws DoseInputError for bad input and FutureDatedError for rule 6. */
export function checkDose(input: CheckInput): CheckResult {
  const { data, regimen, t, now, rules, windows } = prepare(input);

  const failing = rules.filter((r) => !r.passesAt(t));
  const reasons: Reason[] = failing
    .map((r): Reason => {
      const e = earliestPassing([r], t);
      const later = r.laterEventAt(t);
      return {
        rule: r.rule,
        limit_id: r.limit ? r.limit.id : null,
        source: r.source,
        earliest_at: e === null ? null : formatInstant(e),
        detail: r.detailAt(t),
        ...(later ? { later_event_id: later.id } : {}),
      };
    })
    .sort((a, b) => RULE_RANK[a.rule] - RULE_RANK[b.rule] || cmp(a.limit_id ?? "", b.limit_id ?? ""));

  const within = failing.length === 0;
  const next = within ? t : earliestPassing(rules, t);

  const totals: Total[] = windows
    .filter((w) => w.limit.scope === "ingredient")
    .map((w) => {
      const { used, ids } = w.usedAt(t);
      return {
        ingredient: w.limit.ingredient as string,
        window_hours: w.limit.windowHours,
        used_mg: scaledToNumber(used, AMOUNT_DP),
        proposed_mg: scaledToNumber(w.proposedAmount, AMOUNT_DP),
        max_mg: scaledToNumber(w.limit.max, AMOUNT_DP),
        contributing_dose_ids: ids.sort(byTimeThenId).map((e) => e.id),
        _limit_id: w.limit.id,
      };
    })
    .sort((a, b) => cmp(a.ingredient, b.ingredient) || a.window_hours - b.window_hours || a.max_mg - b.max_mg || cmp(a._limit_id, b._limit_id))
    .map(({ _limit_id, ...rest }) => rest);

  const warnings: Warning[] = [];
  if (data.events.some((e) => isLive(e) && e.regimen.chain === regimen.chain && Math.abs(e.at - t) <= DUPLICATE_WINDOW_MS)) {
    warnings.push("duplicate_recent");
  }
  const limitedIngredients = new Set(data.limits.filter((l) => l.scope === "ingredient").map((l) => l.ingredient));
  if ([...regimen.product.strengths.keys()].some((ing) => !limitedIngredients.has(ing))) {
    warnings.push("no_limit_recorded");
  }
  if (t < now) warnings.push("backdated");

  return {
    within_recorded_limits: within,
    next_allowed_at: next === null ? null : formatInstant(next),
    reasons,
    totals,
    warnings,
  };
}

/** Rule 4 on its own: the earliest instant >= t at which the proposed dose passes rules 1 to 3. */
export function nextAllowedAt(input: CheckInput): string | null {
  const { rules, t } = prepare(input);
  const next = earliestPassing(rules, t);
  return next === null ? null : formatInstant(next);
}

export interface IngredientTotal {
  ingredient: string;
  window_hours: number;
  limit_id: string;
  source: string;
  used_mg: number;
  max_mg: number;
  contributing_dose_ids: string[];
}

export interface IngredientTotalsResult {
  totals: IngredientTotal[];
  /** Ingredients in counted regimens for which no ingredient-scope limit is recorded. */
  no_limit_recorded: string[];
}

/**
 * Running totals for display, one per recorded ingredient-scope limit (that is,
 * per ingredient per window), at instant `at`. Same counting as rule 2/3.
 */
export function ingredientTotals(input: {
  products: CheckInput["products"];
  regimens: CheckInput["regimens"];
  limits: CheckInput["limits"];
  events: CheckInput["events"];
  at: string;
}): IngredientTotalsResult {
  const data = normaliseData(input);
  const at = parseInstant(input.at, "at");
  const totals = data.limits
    .filter((l) => l.scope === "ingredient")
    .map((l) => {
      const ing = l.ingredient as string;
      const ids: NEvent[] = [];
      let used = 0n;
      for (const e of data.events) {
        if (isLive(e) && e.regimen.countsTowardIngredientTotal && e.regimen.product.strengths.has(ing) &&
            e.at > at - l.windowMs && e.at <= at) {
          used += mgOf(e.regimen, ing, e.units);
          ids.push(e);
        }
      }
      return {
        ingredient: ing, window_hours: l.windowHours, limit_id: l.id, source: l.source,
        used_mg: scaledToNumber(used, AMOUNT_DP), max_mg: scaledToNumber(l.max, AMOUNT_DP),
        contributing_dose_ids: ids.sort(byTimeThenId).map((e) => e.id),
      };
    })
    .sort((a, b) => cmp(a.ingredient, b.ingredient) || a.window_hours - b.window_hours || cmp(a.limit_id, b.limit_id));
  const limited = new Set(totals.map((x) => x.ingredient));
  const unlimited = new Set<string>();
  for (const r of data.regimens.values()) {
    if (!r.countsTowardIngredientTotal) continue;
    for (const ing of r.product.strengths.keys()) if (!limited.has(ing)) unlimited.add(ing);
  }
  return { totals, no_limit_recorded: [...unlimited].sort(cmp) };
}
