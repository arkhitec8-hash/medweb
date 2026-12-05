/**
 * Input validation and normalisation. Rejects nonsense loudly with DoseInputError;
 * nothing is silently corrected, rounded or defaulted except where the spec says so.
 */
import { AMOUNT_DP, STRENGTH_DP, UNIT_DP, parseScaled, rescale } from "./decimal.ts";
import { DoseInputError } from "./errors.ts";
import { HOUR_MS, MINUTE_MS, assertZone, parseInstant } from "./time.ts";
import type { DoseEvent, DoseLimit, Product, Regimen, RuleSource } from "./types.ts";

export interface NProduct {
  id: string;
  /** Product family (product_lineage_id, or the id itself). */
  family: string;
  name: string;
  unit: string;
  release: "immediate" | "modified";
  /** ingredient -> mg per unit, scaled by 10^STRENGTH_DP */
  strengths: Map<string, bigint>;
}

export interface NRegimen {
  id: string;
  /** Supersession chain (lineage_id, or the id itself). */
  chain: string;
  product: NProduct;
  kind: "scheduled" | "as_needed";
  scheduleTimes: { hour: number; minute: number; text: string }[];
  /** scaled by 10^UNIT_DP */
  unitsPerDose: bigint;
  minIntervalMs: number | null;
  minIntervalMinutes: number | null;
  countsTowardIngredientTotal: boolean;
  source: string;
}

export interface NLimit {
  id: string;
  scope: "ingredient" | "regimen";
  /** Ingredient measured (always set when amountUnit is "mg"). */
  ingredient: string | null;
  /** For scope "regimen": the regimen the limit was recorded on. */
  regimen: NRegimen | null;
  windowHours: number;
  windowMs: number;
  amountUnit: "mg" | "units";
  /** mg scaled by 10^AMOUNT_DP, or units scaled by 10^UNIT_DP */
  max: bigint;
  source: string;
}

export interface NEvent {
  id: string;
  regimen: NRegimen;
  at: number;
  /** scaled by 10^UNIT_DP */
  units: bigint;
  status: "taken" | "skipped";
  voided: boolean;
}

export interface NData {
  products: Map<string, NProduct>;
  regimens: Map<string, NRegimen>;
  limits: NLimit[];
  events: NEvent[];
}

export interface DataInput {
  products: Product[];
  regimens: Regimen[];
  limits: DoseLimit[];
  events: DoseEvent[];
}

const INGREDIENT_RE = /^[a-z0-9][a-z0-9 ()\-]*[a-z0-9)]$|^[a-z0-9]$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new DoseInputError(`${field} must be a non-empty string`);
  return v;
}

function optionalString(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new DoseInputError(`${field} must be a string or null`);
  return v.trim() === "" ? null : v.trim();
}

function array(v: unknown, field: string): unknown[] {
  if (!Array.isArray(v)) throw new DoseInputError(`${field} must be an array`);
  return v;
}

export function ingredientKey(v: unknown, field: string): string {
  const s = nonEmptyString(v, field);
  if (!INGREDIENT_RE.test(s)) {
    throw new DoseInputError(`${field} (${JSON.stringify(s)}) must be a lower-case ingredient key such as "paracetamol"`);
  }
  return s;
}

/** "Dr X, 2026-03-03, discharge letter": the non-empty parts joined by ", ". */
export function formatSource(v: unknown, field: string): string {
  if (!isObject(v)) throw new DoseInputError(`${field} must be an object with prescriber, date and/or note`);
  const src = v as RuleSource;
  const prescriber = optionalString(src.prescriber, `${field}.prescriber`);
  const date = optionalString(src.date, `${field}.date`);
  const note = optionalString(src.note, `${field}.note`);
  if (date !== null) {
    if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z")) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date) {
      throw new DoseInputError(`${field}.date (${date}) must be a calendar date YYYY-MM-DD`);
    }
  }
  if (prescriber === null && note === null) {
    throw new DoseInputError(`${field} must say who gave the rule (prescriber) or where it came from (note)`);
  }
  return [prescriber, date, note].filter((x): x is string => x !== null).join(", ");
}

function positiveScaled(v: unknown, dp: number, field: string): bigint {
  const n = parseScaled(v, dp, field);
  if (n <= 0n) throw new DoseInputError(`${field} must be greater than zero`);
  return n;
}

function uniqueId(v: unknown, seen: Set<string>, field: string): string {
  const id = nonEmptyString(v, field);
  if (seen.has(id)) throw new DoseInputError(`${field} (${id}) is duplicated`);
  seen.add(id);
  return id;
}

export function normaliseProduct(p: unknown, i: number, seen: Set<string>): NProduct {
  const f = `products[${i}]`;
  if (!isObject(p)) throw new DoseInputError(`${f} must be an object`);
  const id = uniqueId(p.id, seen, `${f}.id`);
  const family = p.product_lineage_id === undefined || p.product_lineage_id === null
    ? id : nonEmptyString(p.product_lineage_id, `${f}.product_lineage_id`);
  const name = nonEmptyString(p.name, `${f}.name`);
  nonEmptyString(p.form, `${f}.form`);
  if (p.release !== "immediate" && p.release !== "modified") {
    throw new DoseInputError(`${f}.release must be "immediate" or "modified"`);
  }
  const unit = nonEmptyString(p.unit, `${f}.unit`);
  const ings = array(p.ingredients, `${f}.ingredients`);
  if (ings.length === 0) throw new DoseInputError(`${f}.ingredients must list at least one active ingredient`);
  const strengths = new Map<string, bigint>();
  ings.forEach((ing, j) => {
    const g = `${f}.ingredients[${j}]`;
    if (!isObject(ing)) throw new DoseInputError(`${g} must be an object`);
    const key = ingredientKey(ing.ingredient, `${g}.ingredient`);
    if (strengths.has(key)) throw new DoseInputError(`${g}.ingredient (${key}) is listed twice in one product`);
    strengths.set(key, positiveScaled(ing.mg_per_unit, STRENGTH_DP, `${g}.mg_per_unit`));
  });
  return { id, family, name, unit, release: p.release, strengths };
}

export function normaliseRegimen(r: unknown, i: number, seen: Set<string>, products: Map<string, NProduct>): NRegimen {
  const f = `regimens[${i}]`;
  if (!isObject(r)) throw new DoseInputError(`${f} must be an object`);
  const id = uniqueId(r.id, seen, `${f}.id`);
  const chain = r.lineage_id === undefined || r.lineage_id === null ? id : nonEmptyString(r.lineage_id, `${f}.lineage_id`);
  const productId = nonEmptyString(r.product_id, `${f}.product_id`);
  const product = products.get(productId);
  if (!product) throw new DoseInputError(`${f}.product_id (${productId}) does not match any product`);
  if (r.kind !== "scheduled" && r.kind !== "as_needed") throw new DoseInputError(`${f}.kind must be "scheduled" or "as_needed"`);
  const scheduleTimes: NRegimen["scheduleTimes"] = [];
  if (r.kind === "scheduled") {
    const times = array(r.schedule_times, `${f}.schedule_times`);
    if (times.length === 0) throw new DoseInputError(`${f}.schedule_times must list at least one HH:MM time for a scheduled regimen`);
    for (const [j, t] of times.entries()) {
      const m = typeof t === "string" ? HHMM_RE.exec(t) : null;
      if (!m) throw new DoseInputError(`${f}.schedule_times[${j}] (${JSON.stringify(t)}) must be a 24-hour HH:MM time`);
      if (scheduleTimes.some((s) => s.text === t)) throw new DoseInputError(`${f}.schedule_times[${j}] (${String(t)}) is duplicated`);
      scheduleTimes.push({ hour: Number(m[1]), minute: Number(m[2]), text: t as string });
    }
    scheduleTimes.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  } else {
    nonEmptyString(r.as_needed_reason, `${f}.as_needed_reason`);
    if (r.schedule_times !== undefined && r.schedule_times !== null && array(r.schedule_times, `${f}.schedule_times`).length > 0) {
      throw new DoseInputError(`${f}.schedule_times must be empty for an as_needed regimen`);
    }
  }
  const unitsPerDose = positiveScaled(r.units_per_dose, UNIT_DP, `${f}.units_per_dose`);
  let minIntervalMinutes: number | null = null;
  if (r.min_interval_minutes !== null && r.min_interval_minutes !== undefined) {
    const v = r.min_interval_minutes;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
      throw new DoseInputError(`${f}.min_interval_minutes must be a positive whole number of minutes or null`);
    }
    minIntervalMinutes = v;
  }
  if (typeof r.counts_toward_ingredient_total !== "boolean") {
    throw new DoseInputError(`${f}.counts_toward_ingredient_total must be true or false`);
  }
  const counts = r.counts_toward_ingredient_total;
  const ex = r.exclusion;
  if (!counts) {
    if (!isObject(ex)) {
      throw new DoseInputError(`${f} is excluded from ingredient totals but no exclusion (authorised_by, reason) is recorded`);
    }
    nonEmptyString(ex.authorised_by, `${f}.exclusion.authorised_by`);
    nonEmptyString(ex.reason, `${f}.exclusion.reason`);
  } else if (ex !== undefined && ex !== null) {
    throw new DoseInputError(`${f}.exclusion is set but counts_toward_ingredient_total is true; one of them is wrong`);
  }
  const source = formatSource(r.source, `${f}.source`);
  return {
    id, chain, product, kind: r.kind, scheduleTimes, unitsPerDose,
    minIntervalMinutes, minIntervalMs: minIntervalMinutes === null ? null : minIntervalMinutes * MINUTE_MS,
    countsTowardIngredientTotal: counts, source,
  };
}

export function normaliseData(input: unknown): NData {
  if (!isObject(input)) throw new DoseInputError("input must be an object");
  const products = new Map<string, NProduct>();
  const pSeen = new Set<string>();
  array(input.products, "products").forEach((p, i) => {
    const np = normaliseProduct(p, i, pSeen);
    products.set(np.id, np);
  });

  const regimens = new Map<string, NRegimen>();
  const rSeen = new Set<string>();
  array(input.regimens, "regimens").forEach((r, i) => {
    const nr = normaliseRegimen(r, i, rSeen, products);
    regimens.set(nr.id, nr);
  });

  // A supersession chain is one regimen of one product: its rows may only move between
  // versions of that product (as change_regimen enforces in the database).
  const chainFamily = new Map<string, string>();
  for (const r of regimens.values()) {
    const fam = chainFamily.get(r.chain);
    if (fam === undefined) chainFamily.set(r.chain, r.product.family);
    else if (fam !== r.product.family) {
      throw new DoseInputError(`regimen ${r.id} is in chain ${r.chain} but its product is not a version of the chain's product`);
    }
  }

  const lSeen = new Set<string>();
  const limits: NLimit[] = array(input.limits, "limits").map((l, i) => {
    const f = `limits[${i}]`;
    if (!isObject(l)) throw new DoseInputError(`${f} must be an object`);
    const id = uniqueId(l.id, lSeen, `${f}.id`);
    const wh = l.window_hours;
    if (typeof wh !== "number" || !Number.isSafeInteger(wh) || wh <= 0) {
      throw new DoseInputError(`${f}.window_hours must be a positive whole number of hours`);
    }
    if (l.amount_unit !== "mg" && l.amount_unit !== "units") throw new DoseInputError(`${f}.amount_unit must be "mg" or "units"`);
    const amountUnit = l.amount_unit;
    const max = amountUnit === "mg"
      ? rescale(positiveScaled(l.max_amount, STRENGTH_DP, `${f}.max_amount`), STRENGTH_DP, AMOUNT_DP)
      : positiveScaled(l.max_amount, UNIT_DP, `${f}.max_amount`);
    const source = formatSource(l.source, `${f}.source`);
    let ingredient: string | null = null;
    let regimen: NRegimen | null = null;
    if (l.scope === "ingredient") {
      ingredient = ingredientKey(l.ingredient, `${f}.ingredient`);
      if (amountUnit !== "mg") throw new DoseInputError(`${f} is an ingredient-scope limit, so amount_unit must be "mg"`);
      if (l.regimen_id !== undefined && l.regimen_id !== null) {
        throw new DoseInputError(`${f} is an ingredient-scope limit (patient-wide) and must not name a regimen_id`);
      }
    } else if (l.scope === "regimen") {
      const rid = nonEmptyString(l.regimen_id, `${f}.regimen_id`);
      regimen = regimens.get(rid) ?? null;
      if (!regimen) throw new DoseInputError(`${f}.regimen_id (${rid}) does not match any regimen`);
      if (amountUnit === "mg") {
        if (l.ingredient === undefined || l.ingredient === null) {
          if (regimen.product.strengths.size !== 1) {
            throw new DoseInputError(`${f} is a regimen limit in mg on a product with several ingredients; it must name the ingredient`);
          }
          ingredient = [...regimen.product.strengths.keys()][0] ?? null;
        } else {
          ingredient = ingredientKey(l.ingredient, `${f}.ingredient`);
          if (!regimen.product.strengths.has(ingredient)) {
            throw new DoseInputError(`${f}.ingredient (${ingredient}) is not an ingredient of product ${regimen.product.id}`);
          }
        }
      } else if (l.ingredient !== undefined && l.ingredient !== null) {
        throw new DoseInputError(`${f} counts units, so it must not name an ingredient`);
      }
    } else {
      throw new DoseInputError(`${f}.scope must be "ingredient" or "regimen"`);
    }
    return { id, scope: l.scope, ingredient, regimen, windowHours: wh, windowMs: wh * HOUR_MS, amountUnit, max, source };
  });

  const eSeen = new Set<string>();
  const events: NEvent[] = array(input.events, "events").map((e, i) => {
    const f = `events[${i}]`;
    if (!isObject(e)) throw new DoseInputError(`${f} must be an object`);
    const id = uniqueId(e.id, eSeen, `${f}.id`);
    const rid = nonEmptyString(e.regimen_id, `${f}.regimen_id`);
    const regimen = regimens.get(rid);
    if (!regimen) throw new DoseInputError(`${f}.regimen_id (${rid}) does not match any regimen`);
    const at = parseInstant(e.taken_at, `${f}.taken_at`);
    assertZone(e.zone, `${f}.zone`);
    if (e.status !== "taken" && e.status !== "skipped") throw new DoseInputError(`${f}.status must be "taken" or "skipped"`);
    if (typeof e.voided !== "boolean") throw new DoseInputError(`${f}.voided must be true or false`);
    const units = parseScaled(e.units, UNIT_DP, `${f}.units`);
    if (units < 0n) throw new DoseInputError(`${f}.units must not be negative`);
    if (e.status === "taken" && units === 0n) throw new DoseInputError(`${f}.units must be greater than zero for a taken dose`);
    return { id, regimen, at, units, status: e.status, voided: e.voided };
  });

  return { products, regimens, limits, events };
}
