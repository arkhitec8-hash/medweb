import type { CheckInput, DoseEvent, DoseLimit, Product, Regimen } from "../src/index.ts";

export const para: Product = {
  id: "prod-para", name: "Paracetamol 500 mg tablet", form: "tablet", release: "immediate", unit: "tablet",
  ingredients: [{ ingredient: "paracetamol", mg_per_unit: 500 }],
};
export const codpara: Product = {
  id: "prod-codpara", name: "Paracetamol 500 mg / codeine 8 mg tablet", form: "tablet", release: "immediate", unit: "tablet",
  ingredients: [{ ingredient: "paracetamol", mg_per_unit: 500 }, { ingredient: "codeine", mg_per_unit: 8 }],
};
export const paraPrn: Regimen = {
  id: "reg-para", product_id: "prod-para", kind: "as_needed", as_needed_reason: "pain", units_per_dose: 2,
  min_interval_minutes: 240, counts_toward_ingredient_total: true, source: { prescriber: "Dr X", date: "2026-03-03" },
};
export const codparaPrn: Regimen = {
  id: "reg-codpara", product_id: "prod-codpara", kind: "as_needed", as_needed_reason: "headache", units_per_dose: 2,
  min_interval_minutes: null, counts_toward_ingredient_total: true, source: { note: "Pack label" },
};
export const paraLimit: DoseLimit = {
  id: "lim-para", scope: "ingredient", ingredient: "paracetamol", window_hours: 24, max_amount: 4000,
  amount_unit: "mg", source: { prescriber: "Dr X", date: "2026-03-03" },
};
export function ev(id: string, regimen_id: string, taken_at: string, units: number, extra: Partial<DoseEvent> = {}): DoseEvent {
  return { id, regimen_id, taken_at, zone: "Australia/Sydney", units, status: "taken", voided: false, ...extra };
}
export function baseInput(over: Partial<CheckInput> = {}): CheckInput {
  return {
    now: "2026-12-05T12:00:00Z",
    products: [para, codpara],
    regimens: [paraPrn, codparaPrn],
    limits: [paraLimit],
    events: [],
    proposed: { regimen_id: "reg-para", units: 2, at: "2026-12-05T12:00:00Z" },
    ...over,
  };
}
