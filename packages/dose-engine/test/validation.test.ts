import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDose, DoseInputError, validateData } from "../src/index.ts";
import { baseInput, codpara, ev, para, paraLimit, paraPrn } from "./fixtures.ts";

function rejects(mutate: (i: ReturnType<typeof baseInput>) => void, pattern: RegExp): void {
  const input = structuredClone(baseInput());
  mutate(input);
  assert.throws(() => checkDose(input), (e: unknown) => e instanceof DoseInputError && pattern.test(e.message));
}

test("the base fixture is valid", () => {
  assert.doesNotThrow(() => checkDose(baseInput()));
  assert.doesNotThrow(() => validateData(baseInput()));
});

test("negative or zero units are rejected", () => {
  rejects((i) => { i.proposed.units = -1; }, /greater than zero/);
  rejects((i) => { i.proposed.units = 0; }, /greater than zero/);
  rejects((i) => { i.events = [ev("e", "reg-para", "2026-12-05T10:00:00Z", -2)]; }, /must not be negative/);
  rejects((i) => { i.events = [ev("e", "reg-para", "2026-12-05T10:00:00Z", 0)]; }, /greater than zero for a taken dose/);
  rejects((i) => { i.regimens[0]!.units_per_dose = 0; }, /units_per_dose must be greater than zero/);
});

test("a skipped event may record 0 units", () => {
  const i = baseInput({ events: [ev("e", "reg-para", "2026-12-05T10:00:00Z", 0, { status: "skipped" })] });
  assert.doesNotThrow(() => checkDose(i));
});

test("zero or negative strength is rejected", () => {
  rejects((i) => { i.products[0]!.ingredients[0]!.mg_per_unit = 0; }, /mg_per_unit must be greater than zero/);
  rejects((i) => { i.products[0]!.ingredients[0]!.mg_per_unit = -500; }, /mg_per_unit must be greater than zero/);
});

test("window <= 0 or fractional is rejected", () => {
  rejects((i) => { i.limits[0]!.window_hours = 0; }, /window_hours/);
  rejects((i) => { i.limits[0]!.window_hours = -24; }, /window_hours/);
  rejects((i) => { i.limits[0]!.window_hours = 1.5; }, /window_hours/);
});

test("an ingredient-scope limit not in mg is rejected", () => {
  rejects((i) => { i.limits[0]!.amount_unit = "units"; }, /amount_unit must be "mg"/);
});

test("max_amount must be positive", () => {
  rejects((i) => { i.limits[0]!.max_amount = 0; }, /max_amount must be greater than zero/);
});

test("a regimen excluded from totals without an authoriser is rejected", () => {
  rejects((i) => { i.regimens[0]!.counts_toward_ingredient_total = false; }, /no exclusion/);
  rejects((i) => {
    i.regimens[0]!.counts_toward_ingredient_total = false;
    i.regimens[0]!.exclusion = { authorised_by: " ", reason: "x" };
  }, /authorised_by/);
  rejects((i) => {
    i.regimens[0]!.counts_toward_ingredient_total = false;
    i.regimens[0]!.exclusion = { authorised_by: "Dr Y", reason: "" };
  }, /reason/);
  rejects((i) => { i.regimens[0]!.exclusion = { authorised_by: "Dr Y", reason: "r" }; }, /one of them is wrong/);
});

test("min interval must be a positive whole number of minutes", () => {
  rejects((i) => { i.regimens[0]!.min_interval_minutes = 0; }, /min_interval_minutes/);
  rejects((i) => { i.regimens[0]!.min_interval_minutes = 30.5; }, /min_interval_minutes/);
});

test("rule sources must say who or where", () => {
  rejects((i) => { i.limits[0]!.source = {}; }, /prescriber/);
  rejects((i) => { i.limits[0]!.source = { prescriber: "Dr X", date: "2026-02-30" }; }, /calendar date/);
});

test("ingredient keys must be exact lower-case keys", () => {
  rejects((i) => { i.limits[0]!.ingredient = "Paracetamol"; }, /lower-case/);
  rejects((i) => { i.products[0]!.ingredients.push({ ingredient: "paracetamol", mg_per_unit: 1 }); }, /listed twice/);
  rejects((i) => { i.products[0]!.ingredients = []; }, /at least one/);
});

test("regimen-scope mg limit on a combination product must name its ingredient", () => {
  rejects((i) => {
    i.limits.push({ id: "l2", scope: "regimen", regimen_id: "reg-codpara", window_hours: 24, max_amount: 60, amount_unit: "mg", source: { note: "x" } });
  }, /must name the ingredient/);
  rejects((i) => {
    i.limits.push({ id: "l2", scope: "regimen", regimen_id: "reg-codpara", ingredient: "ibuprofen", window_hours: 24, max_amount: 60, amount_unit: "mg", source: { note: "x" } });
  }, /not an ingredient/);
  rejects((i) => {
    i.limits.push({ id: "l2", scope: "regimen", regimen_id: "reg-nope", window_hours: 24, max_amount: 6, amount_unit: "units", source: { note: "x" } });
  }, /does not match any regimen/);
  rejects((i) => {
    i.limits.push({ ...paraLimit, id: "l3", regimen_id: "reg-para" });
  }, /must not name a regimen_id/);
});

test("instants must be strict ISO 8601 UTC", () => {
  rejects((i) => { i.now = "2026-12-05 12:00"; }, /ISO 8601/);
  rejects((i) => { i.now = "2026-12-05T12:00:00+10:00"; }, /ISO 8601/);
  rejects((i) => { i.now = "2026-02-30T12:00:00Z"; }, /real calendar instant/);
});

test("unknown references, duplicate ids, bad zones and bad enums are rejected", () => {
  rejects((i) => { i.proposed.regimen_id = "nope"; }, /does not match any regimen/);
  rejects((i) => { i.events = [ev("e", "nope", "2026-12-05T10:00:00Z", 1)]; }, /does not match any regimen/);
  rejects((i) => { i.events = [ev("e", "reg-para", "2026-12-05T10:00:00Z", 1), ev("e", "reg-para", "2026-12-05T11:00:00Z", 1)]; }, /duplicated/);
  rejects((i) => { i.events = [ev("e", "reg-para", "2026-12-05T10:00:00Z", 1, { zone: "Mars/Olympus" })]; }, /time zone/);
  rejects((i) => { (i.events as unknown[]) = [{ ...ev("e", "reg-para", "2026-12-05T10:00:00Z", 1), status: "maybe" }]; }, /status/);
  rejects((i) => { i.products = [para, codpara, { ...para }]; }, /duplicated/);
  rejects((i) => { i.regimens = [{ ...paraPrn, kind: "as_needed", as_needed_reason: "" }]; }, /as_needed_reason/);
  rejects((i) => { i.regimens = [{ ...paraPrn, kind: "scheduled", schedule_times: ["25:00"] }]; }, /HH:MM/);
  rejects((i) => { i.regimens = [{ ...paraPrn, kind: "scheduled", schedule_times: [] }]; }, /at least one/);
});

test("a regimen chain must stay within one product family", () => {
  const other = { ...para, id: "prod-other", ingredients: [{ ingredient: "paracetamol", mg_per_unit: 665 }] };
  rejects((i) => {
    i.products.push(other);
    i.regimens.push({ ...paraPrn, id: "reg-para-v2", lineage_id: "reg-para", product_id: "prod-other" });
  }, /not a version of the chain's product/);
  // The same change is fine once the new product is a version of the old one.
  const input = baseInput();
  input.products.push({ ...other, product_lineage_id: "prod-para" });
  input.regimens.push({ ...paraPrn, id: "reg-para-v2", lineage_id: "reg-para", product_id: "prod-other" });
  assert.doesNotThrow(() => checkDose(input));
});

test("a regimen-scope mg limit is refused when the proposed product version lacks its ingredient", () => {
  const v2 = { ...para, id: "prod-para-v2", product_lineage_id: "prod-para", ingredients: [{ ingredient: "paracetamol anhydrous", mg_per_unit: 500 }] };
  rejects((i) => {
    i.products.push(v2);
    i.regimens.push({ ...paraPrn, id: "reg-para-v2", lineage_id: "reg-para", product_id: "prod-para-v2" });
    i.limits.push({ id: "l-mg", scope: "regimen", regimen_id: "reg-para", ingredient: "paracetamol", window_hours: 24, max_amount: 3000, amount_unit: "mg", source: { note: "x" } });
    i.proposed = { regimen_id: "reg-para-v2", units: 1, at: "2026-12-05T12:00:00Z" };
  }, /not an ingredient of product prod-para-v2/);
});
