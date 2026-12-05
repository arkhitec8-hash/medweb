/**
 * Randomised invariants (fast-check). Each world is a random set of products
 * sharing ingredients, regimens (some excluded, some with intervals), limits of
 * both scopes and many windows, and dose events (taken / skipped / voided,
 * fractional units, millisecond times).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { checkDose, describeResult } from "../src/index.ts";
import type { CheckInput, DoseEvent, DoseLimit, Product, Regimen } from "../src/index.ts";
import { parseScaled, AMOUNT_DP, UNIT_DP, STRENGTH_DP } from "../src/decimal.ts";

const PRODUCTS: Product[] = [
  { id: "p-para", name: "Paracetamol 500", form: "tablet", release: "immediate", unit: "tablet", ingredients: [{ ingredient: "paracetamol", mg_per_unit: 500 }] },
  { id: "p-codpara", name: "Paracetamol/codeine", form: "tablet", release: "immediate", unit: "tablet", ingredients: [{ ingredient: "paracetamol", mg_per_unit: 500 }, { ingredient: "codeine", mg_per_unit: 9.6 }] },
  { id: "p-liquid", name: "Paracetamol liquid", form: "oral liquid", release: "immediate", unit: "mL", ingredients: [{ ingredient: "paracetamol", mg_per_unit: 24 }] },
  { id: "p-oxy", name: "Oxycodone 5", form: "capsule", release: "immediate", unit: "capsule", ingredients: [{ ingredient: "oxycodone", mg_per_unit: 5 }] },
  { id: "p-oxy-mr", name: "Oxycodone 10 MR", form: "tablet", release: "modified", unit: "tablet", ingredients: [{ ingredient: "oxycodone", mg_per_unit: 10 }] },
  // Corrected versions (same product family, different strengths).
  { id: "p-para-v2", product_lineage_id: "p-para", name: "Paracetamol 665", form: "tablet", release: "immediate", unit: "tablet", ingredients: [{ ingredient: "paracetamol", mg_per_unit: 665 }] },
  { id: "p-oxy-v2", product_lineage_id: "p-oxy", name: "Oxycodone 10", form: "capsule", release: "immediate", unit: "capsule", ingredients: [{ ingredient: "oxycodone", mg_per_unit: 10 }] },
];
const familyOf = (p: Product): string => p.product_lineage_id ?? p.id;
const INGREDIENTS = ["paracetamol", "codeine", "oxycodone"];
const UNITS = [0.1, 0.2, 0.25, 0.5, 1, 1.5, 2, 2.3, 3, 7.5, 16.1];
const MAXES = [0.3, 7.5, 10, 20, 40, 100, 480, 1000, 2500, 4000];
const BASE = Date.parse("2026-10-01T00:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const worldArb = fc.record({
  regimens: fc.array(fc.record({
    product: fc.nat(PRODUCTS.length - 1),
    minInterval: fc.option(fc.integer({ min: 1, max: 720 }), { nil: null }),
    counts: fc.boolean(),
    // Supersede an earlier regimen (same chain), possibly moving to another version of its product.
    chainWith: fc.option(fc.nat(10), { nil: null, freq: 2 }),
  }), { minLength: 1, maxLength: 5 }),
  limits: fc.array(fc.record({
    ingredientScope: fc.boolean(),
    ingredient: fc.nat(INGREDIENTS.length - 1),
    regimen: fc.nat(10),
    units: fc.boolean(),
    window: fc.constantFrom(1, 4, 12, 24, 48, 168),
    max: fc.constantFrom(...MAXES),
  }), { maxLength: 5 }),
  events: fc.array(fc.record({
    regimen: fc.nat(10),
    offsetMs: fc.oneof(fc.integer({ min: -8 * 86_400_000, max: 86_400_000 }), fc.integer({ min: -2 * 3_600_000, max: 3_600_000 })),
    units: fc.constantFrom(...UNITS),
    status: fc.constantFrom("taken", "taken", "taken", "skipped"),
    voided: fc.integer({ min: 0, max: 9 }).map((n) => n < 2),
  }), { maxLength: 18 }),
  proposed: fc.record({ regimen: fc.nat(10), units: fc.constantFrom(...UNITS), nowLagMs: fc.integer({ min: -300_000, max: 2 * 86_400_000 }) }),
});

type World = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;

function build(w: World): CheckInput {
  const regimens: Regimen[] = [];
  w.regimens.forEach((r, i) => {
    let product = PRODUCTS[r.product]!;
    let lineage: string | null = null;
    if (r.chainWith !== null && i > 0) {
      const prev = regimens[r.chainWith % i]!;
      const fam = familyOf(PRODUCTS.find((p) => p.id === prev.product_id)!);
      const versions = PRODUCTS.filter((p) => familyOf(p) === fam);
      product = versions[r.product % versions.length]!;
      lineage = prev.lineage_id ?? prev.id;
    }
    regimens.push({
      id: `r${i}`, lineage_id: lineage, product_id: product.id, kind: "as_needed", as_needed_reason: "test", units_per_dose: 1,
      min_interval_minutes: r.minInterval, counts_toward_ingredient_total: r.counts,
      exclusion: r.counts ? null : { authorised_by: "Dr Test", reason: "test" }, source: { prescriber: "Dr Test" },
    });
  });
  const usedProducts = PRODUCTS.filter((p) => regimens.some((r) => r.product_id === p.id));
  const limits: DoseLimit[] = w.limits.map((l, i) => {
    if (l.ingredientScope) {
      return { id: `l${i}`, scope: "ingredient", ingredient: INGREDIENTS[l.ingredient]!, window_hours: l.window, max_amount: l.max, amount_unit: "mg", source: { note: "test" } };
    }
    const reg = regimens[l.regimen % regimens.length]!;
    const prod = PRODUCTS.find((p) => p.id === reg.product_id)!;
    return {
      id: `l${i}`, scope: "regimen", regimen_id: reg.id, window_hours: l.window, max_amount: l.max,
      amount_unit: l.units ? "units" : "mg", ingredient: l.units ? null : prod.ingredients[0]!.ingredient, source: { note: "test" },
    };
  });
  const events: DoseEvent[] = w.events.map((e, i) => ({
    id: `e${i}`, regimen_id: regimens[e.regimen % regimens.length]!.id, taken_at: iso(BASE + e.offsetMs), zone: "Australia/Sydney",
    units: e.units, status: e.status as "taken" | "skipped", voided: e.voided,
  }));
  return {
    now: iso(BASE + w.proposed.nowLagMs), products: usedProducts, regimens, limits, events,
    proposed: { regimen_id: regimens[w.proposed.regimen % regimens.length]!.id, units: w.proposed.units, at: iso(BASE) },
  };
}

function at(input: CheckInput, ms: number): CheckInput {
  const now = Math.max(Date.parse(input.now), ms);
  return { ...input, now: iso(now), proposed: { ...input.proposed, at: iso(ms) } };
}

const RUNS = { numRuns: 400 };
const stats = { blocked: 0, never: 0 };

test("logging at next_allowed_at is within limits; 1 ms earlier is not; nothing in between passes", () => {
  fc.assert(fc.property(worldArb, fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 3, maxLength: 3 }), (w, fractions) => {
    const input = build(w);
    const r = checkDose(input);
    const t = BASE;
    assert.equal(r.within_recorded_limits, r.reasons.length === 0);
    if (r.within_recorded_limits) {
      assert.equal(r.next_allowed_at, iso(t).replace(".000Z", "Z"));
      return;
    }
    if (r.next_allowed_at === null) {
      stats.never++;
      assert.ok(r.reasons.some((x) => x.earliest_at === null), "null next needs a never-passing rule");
      assert.equal(checkDose(at(input, t + 400 * 86_400_000)).within_recorded_limits, false);
      return;
    }
    stats.blocked++;
    const next = Date.parse(r.next_allowed_at);
    assert.ok(next > t);
    assert.equal(checkDose(at(input, next)).within_recorded_limits, true, "at next_allowed_at");
    assert.equal(checkDose(at(input, next - 1)).within_recorded_limits, false, "1 ms before next_allowed_at");
    for (const f of fractions) {
      const s = t + Math.floor(f * (next - t));
      if (s < next) assert.equal(checkDose(at(input, s)).within_recorded_limits, false, `at ${iso(s)}`);
    }
    // next_allowed_at is no earlier than every reason's own earliest_at
    for (const reason of r.reasons) if (reason.earliest_at) assert.ok(Date.parse(reason.earliest_at) <= next);
  }), RUNS);
  // Guard against a vacuous property: the generator must produce plenty of blocked doses.
  assert.ok(stats.blocked > 40, `only ${stats.blocked} blocked-with-next cases`);
  assert.ok(stats.never > 5, `only ${stats.never} never-allowed cases`);
});

test("totals count exactly the eligible events inside (t - window, t], with exact sums", () => {
  fc.assert(fc.property(worldArb, (w) => {
    const input = build(w);
    const r = checkDose(input);
    const t = Date.parse(input.proposed.at!);
    const regById = new Map(input.regimens.map((x) => [x.id, x]));
    const prodById = new Map(input.products.map((p) => [p.id, p]));
    for (const total of r.totals) {
      const windowMs = total.window_hours * 3_600_000;
      const eligible = input.events.filter((e) => {
        const reg = regById.get(e.regimen_id)!;
        const prod = prodById.get(reg.product_id)!;
        const at = Date.parse(e.taken_at);
        return e.status === "taken" && !e.voided && reg.counts_toward_ingredient_total &&
          prod.ingredients.some((i) => i.ingredient === total.ingredient) && at > t - windowMs && at <= t;
      });
      assert.deepEqual([...total.contributing_dose_ids].sort(), eligible.map((e) => e.id).sort());
      let sum = 0n;
      for (const e of eligible) {
        const prod = prodById.get(regById.get(e.regimen_id)!.product_id)!;
        const s = prod.ingredients.find((i) => i.ingredient === total.ingredient)!.mg_per_unit;
        sum += parseScaled(e.units, UNIT_DP, "u") * parseScaled(s, STRENGTH_DP, "s");
      }
      assert.equal(parseScaled(String(total.used_mg), AMOUNT_DP, "used"), sum);
      for (const id of total.contributing_dose_ids) {
        const e = input.events.find((x) => x.id === id)!;
        const a = Date.parse(e.taken_at);
        assert.ok(a > t - windowMs && a <= t, `event ${id} outside window`);
      }
    }
  }), RUNS);
});

test("the result does not depend on the order events (or limits, regimens, products) are supplied in", () => {
  fc.assert(fc.property(worldArb, fc.integer(), (w, seed) => {
    const input = build(w);
    let s = seed >>> 0;
    const rnd = (): number => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);
    const shuffle = <T>(a: T[]): T[] => {
      const b = [...a];
      for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j]!, b[i]!]; }
      return b;
    };
    const shuffled = { ...input, events: shuffle(input.events), limits: shuffle(input.limits), regimens: shuffle(input.regimens), products: shuffle(input.products) };
    assert.deepStrictEqual(checkDose(shuffled), checkDose(input));
  }), RUNS);
});

test("descriptions of random results never contain 'safe'", () => {
  fc.assert(fc.property(worldArb, (w) => {
    for (const line of describeResult(checkDose(build(w)))) assert.doesNotMatch(line, /safe/i);
  }), { numRuns: 200 });
});

/** Independent oracle: is a history compliant with every recorded limit and interval? */
function violations(input: Omit<CheckInput, "proposed" | "now">, proposedId?: string): string[] {
  const regById = new Map(input.regimens.map((x) => [x.id, x]));
  const prodById = new Map(input.products.map((p) => [p.id, p]));
  const live = input.events.filter((e) => e.status === "taken" && !e.voided);
  const strength = (e: DoseEvent, ing: string): bigint => {
    const s = prodById.get(regById.get(e.regimen_id)!.product_id)!.ingredients.find((i) => i.ingredient === ing)?.mg_per_unit;
    return s === undefined ? 0n : parseScaled(e.units, UNIT_DP, "u") * parseScaled(s, STRENGTH_DP, "s");
  };
  const out: string[] = [];
  for (const l of input.limits) {
    let counted: DoseEvent[];
    let amount: (e: DoseEvent) => bigint;
    let max: bigint;
    if (l.scope === "ingredient") {
      const ing = l.ingredient!;
      counted = live.filter((e) => {
        const reg = regById.get(e.regimen_id)!;
        return reg.counts_toward_ingredient_total && prodById.get(reg.product_id)!.ingredients.some((i) => i.ingredient === ing);
      });
      amount = (e) => strength(e, ing);
      max = parseScaled(l.max_amount, STRENGTH_DP, "m") * 1000n;
    } else {
      const fam = familyOf(prodById.get(regById.get(l.regimen_id!)!.product_id)!);
      counted = live.filter((e) => familyOf(prodById.get(regById.get(e.regimen_id)!.product_id)!) === fam);
      if (l.amount_unit === "units") {
        amount = (e) => parseScaled(e.units, UNIT_DP, "u");
        max = parseScaled(l.max_amount, UNIT_DP, "m");
      } else {
        amount = (e) => strength(e, l.ingredient!);
        max = parseScaled(l.max_amount, STRENGTH_DP, "m") * 1000n;
      }
    }
    const W = l.window_hours * 3_600_000;
    // The maximum over all windows is reached at a window ending at some counted event.
    for (const end of counted) {
      const E = Date.parse(end.taken_at);
      let sum = 0n;
      for (const e of counted) {
        const a = Date.parse(e.taken_at);
        if (a > E - W && a <= E) sum += amount(e);
      }
      if (sum > max) out.push(`limit ${l.id} exceeded in window ending at ${end.id}`);
    }
  }
  // Intervals, per chain. Each logged dose was checked against its own row's interval, so a
  // compliant history has |a - b| >= min(interval of a's row, interval of b's row) for every pair
  // in a chain (no interval = no constraint). A pair involving the proposed dose uses only the
  // proposed row's interval, which is exactly what rule 1 checks.
  const chainOf = (rid: string): string => regById.get(rid)!.lineage_id ?? rid;
  const iv = (e: DoseEvent): number => (regById.get(e.regimen_id)!.min_interval_minutes ?? 0) * 60_000;
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!;
      const b = live[j]!;
      if (chainOf(a.regimen_id) !== chainOf(b.regimen_id)) continue;
      const need = a.id === proposedId ? iv(a) : b.id === proposedId ? iv(b) : Math.min(iv(a), iv(b));
      if (Math.abs(Date.parse(a.taken_at) - Date.parse(b.taken_at)) < need) out.push(`chain ${chainOf(a.regimen_id)} interval broken by ${a.id}/${b.id}`);
    }
  }
  return out;
}

test("from a compliant history, logging only doses reported within limits (in any time order, back-dated or not) keeps it compliant", () => {
  let accepted = 0;
  let backdatedAccepted = 0;
  let rejected = 0;
  let multiRowChains = 0;
  fc.assert(fc.property(worldArb, (w) => {
    const full = build(w);
    const rowsWithEvents = new Map<string, Set<string>>();
    for (const e of full.events) {
      const r = full.regimens.find((x) => x.id === e.regimen_id)!;
      const chain = r.lineage_id ?? r.id;
      rowsWithEvents.set(chain, (rowsWithEvents.get(chain) ?? new Set()).add(r.id));
    }
    if ([...rowsWithEvents.values()].some((rows) => rows.size > 1)) multiRowChains++;
    const latest = Math.max(BASE, ...full.events.map((e) => Date.parse(e.taken_at)));
    const now = iso(latest);
    const history: DoseEvent[] = [];
    for (const cand of full.events) {
      if (cand.status !== "taken" || cand.voided) {
        history.push(cand); // skipped and voided entries never count
        continue;
      }
      const r = checkDose({ ...full, now, events: history, proposed: { regimen_id: cand.regimen_id, units: cand.units, at: cand.taken_at } });
      if (!r.within_recorded_limits) { rejected++; continue; }
      const laterExists = history.some((e) => Date.parse(e.taken_at) > Date.parse(cand.taken_at));
      history.push(cand);
      accepted++;
      if (laterExists) backdatedAccepted++;
      assert.deepEqual(violations({ ...full, events: history }), [], `after logging ${cand.id} at ${cand.taken_at}`);
    }
  }), { numRuns: 400 });
  assert.ok(accepted > 200 && rejected > 100 && backdatedAccepted > 50, `accepted ${accepted}, rejected ${rejected}, back-dated accepted ${backdatedAccepted}`);
  assert.ok(multiRowChains > 50, `only ${multiRowChains} worlds with doses on several rows of one chain`);
});

test("from a compliant history, a dose is reported outside limits exactly when adding it breaks a limit or interval", () => {
  let blocked = 0;
  fc.assert(fc.property(worldArb, (w) => {
    const input = build(w);
    // Only meaningful from a compliant starting history.
    if (violations(input).length > 0) return;
    const r = checkDose(input);
    const t = input.proposed.at!;
    const added = [...input.events, { id: "proposed", regimen_id: input.proposed.regimen_id, taken_at: t, zone: "UTC", units: input.proposed.units!, status: "taken" as const, voided: false }];
    const v = violations({ ...input, events: added }, "proposed");
    if (r.within_recorded_limits) {
      assert.deepEqual(v, []);
    } else {
      blocked++;
      assert.ok(v.length > 0, "reported outside limits but the oracle finds no violation");
    }
  }), { numRuns: 600 });
  assert.ok(blocked > 50, `only ${blocked} blocked cases`);
});
