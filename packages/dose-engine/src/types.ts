/**
 * Public types. Field names are snake_case so that the JSON form of every
 * input and result can be compared directly with the database implementation
 * and with the shared test vectors in `vectors/`.
 *
 * Instants are ISO 8601 UTC strings ending in `Z`, e.g. "2026-12-05T14:20:00Z".
 * Decimal amounts may be given as JSON numbers or as decimal strings ("7.5").
 */

/** A decimal quantity. Numbers are read via their shortest decimal form. */
export type Decimal = number | string;

/** Who recorded a rule and when. At least one field must be non-empty. */
export interface RuleSource {
  /** e.g. "Dr X", or "Pack label" for an over-the-counter product. */
  prescriber?: string | null;
  /** Calendar date the instruction was given, "YYYY-MM-DD". */
  date?: string | null;
  /** Free text, e.g. "discharge letter". */
  note?: string | null;
}

export interface ProductIngredient {
  /** Stable lower-case ingredient key, e.g. "paracetamol". Compared exactly. */
  ingredient: string;
  /** mg of this ingredient per unit (per tablet, capsule, or per mL for liquids). */
  mg_per_unit: Decimal;
}

export interface Product {
  id: string;
  /**
   * Product family: every version of one product made by correcting it shares this id
   * (database: medication.product_lineage_id). Absent or null = the product's own id.
   * Versions are "the same product" for regimen-scope limits; each dose keeps the
   * strength of the version it was logged against.
   */
  product_lineage_id?: string | null;
  name: string;
  /** Free text: "tablet", "capsule", "oral liquid", ... */
  form: string;
  release: "immediate" | "modified";
  /** What one unit is: "tablet", "capsule", "mL", ... */
  unit: string;
  ingredients: ProductIngredient[];
}

export interface Exclusion {
  authorised_by: string;
  reason: string;
}

export interface Regimen {
  id: string;
  /**
   * Supersession chain: when a regimen is changed, the new row shares the old row's
   * lineage_id (database: regimen.lineage_id). Absent or null = the regimen's own id.
   * All rows of a chain are one regimen for the minimum interval, the duplicate warning
   * and later_event_id. Every row of a chain must use the same product family.
   */
  lineage_id?: string | null;
  product_id: string;
  kind: "scheduled" | "as_needed";
  /** Local wall-clock times "HH:MM" (scheduled regimens only). */
  schedule_times?: string[] | null;
  /** Required for as_needed regimens. */
  as_needed_reason?: string | null;
  units_per_dose: Decimal;
  min_interval_minutes: number | null;
  counts_toward_ingredient_total: boolean;
  /** Required when counts_toward_ingredient_total is false; must be absent/null otherwise. */
  exclusion?: Exclusion | null;
  source: RuleSource;
}

export interface DoseLimit {
  id: string;
  scope: "ingredient" | "regimen";
  /** Required for scope "ingredient". For scope "regimen" with amount_unit "mg",
   *  names the ingredient measured (may be omitted if the product has exactly one). */
  ingredient?: string | null;
  /** Required for scope "regimen". */
  regimen_id?: string | null;
  /** Positive whole number of hours. */
  window_hours: number;
  max_amount: Decimal;
  /** "mg" is the only valid unit for scope "ingredient". "units" counts product units (tablets, mL...). */
  amount_unit: "mg" | "units";
  source: RuleSource;
}

export interface DoseEvent {
  id: string;
  regimen_id: string;
  taken_at: string;
  /** IANA zone the event was logged in. Not used by the check maths. */
  zone: string;
  units: Decimal;
  status: "taken" | "skipped";
  voided: boolean;
  logged_by?: string | null;
}

export interface ProposedDose {
  regimen_id: string;
  /** Defaults to the regimen's units_per_dose. */
  units?: Decimal | null;
  /** Proposed instant t. Defaults to `now`. */
  at?: string | null;
}

/** Everything the check needs, for one patient. No I/O, no global clock. */
export interface CheckInput {
  /** Current (server) time. Always supplied by the caller. */
  now: string;
  products: Product[];
  regimens: Regimen[];
  limits: DoseLimit[];
  events: DoseEvent[];
  proposed: ProposedDose;
}

export type Rule = "min_interval" | "ingredient_window" | "regimen_window";

export interface Reason {
  rule: Rule;
  limit_id: string | null;
  source: string;
  /** Earliest instant >= t at which this rule alone passes; null if it never can. */
  earliest_at: string | null;
  /** Human-readable arithmetic. Implementation-defined wording. */
  detail: string;
  /**
   * Present only when a recorded dose after t makes this rule fail (rule 5, back-dated
   * doses): the id of the earliest such dose (by taken_at, then id). For a window rule,
   * the window ending at that dose plus the proposed dose exceeds the maximum; for
   * min_interval, that dose is closer than the interval after t. Absent otherwise.
   */
  later_event_id?: string;
}

export interface Total {
  ingredient: string;
  window_hours: number;
  used_mg: number;
  proposed_mg: number;
  max_mg: number;
  contributing_dose_ids: string[];
}

export type Warning = "duplicate_recent" | "no_limit_recorded" | "backdated";

export interface CheckResult {
  within_recorded_limits: boolean;
  next_allowed_at: string | null;
  reasons: Reason[];
  totals: Total[];
  warnings: Warning[];
}
