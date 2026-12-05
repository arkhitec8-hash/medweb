# Dose check test vectors

Language-neutral cases for `docs/dose-rules.md`. Both the TypeScript engine
(`packages/dose-engine`) and the database (`check_dose` in `supabase/`) must
produce the expected result for every file here.

Each `NN-name.json` file holds one vector:

```json
{
  "name": "snake_case_name",
  "description": "what is being tested and the arithmetic",
  "input": {
    "now": "2026-12-05T14:00:00Z",
    "products":  [ { "id", "product_lineage_id"?, "name", "form", "release": "immediate|modified", "unit",
                     "ingredients": [ { "ingredient": "paracetamol", "mg_per_unit": 500 } ] } ],
    "regimens":  [ { "id", "lineage_id"?, "product_id", "kind": "scheduled|as_needed", "schedule_times": ["07:00"],
                     "as_needed_reason", "units_per_dose", "min_interval_minutes": 240,
                     "counts_toward_ingredient_total": true,
                     "exclusion": null | { "authorised_by", "reason" },
                     "source": { "prescriber", "date", "note" } } ],
    "limits":    [ { "id", "scope": "ingredient|regimen", "ingredient", "regimen_id",
                     "window_hours": 24, "max_amount": 4000, "amount_unit": "mg|units", "source": { ... } } ],
    "events":    [ { "id", "regimen_id", "taken_at", "zone", "units", "status": "taken|skipped",
                     "voided": false, "logged_by" } ],
    "proposed":  { "regimen_id", "units", "at" }
  },
  "expected": { "result": { ...CheckResult without reasons[].detail... } }
}
```

or, for a rejected proposal, `"expected": { "error": "future_dated" }`.

## Conventions

- All entities belong to one patient. Ids are stable strings; a database runner
  may map them to UUIDs but must map them back when comparing `limit_id` and
  `contributing_dose_ids`.
- Instants are ISO 8601 UTC with `Z`. `now` is the server time to use.
- Amounts are plain JSON numbers with at most 3 decimal places for units and
  6 for mg; they are exact decimals, not binary floats. Compare `used_mg`,
  `proposed_mg` and `max_mg` as decimals.
- `source` strings in results are the non-empty parts of the rule source joined
  by `", "` in the order prescriber, date, note (e.g. `"Dr A, 2026-11-01"`).

## Regimen chains and product versions

- `regimens[].lineage_id` (optional; absent or null means the regimen's own id) is
  the database's `regimen.lineage_id`. Rows sharing it are one regimen changed over
  time. The proposed row's `min_interval_minutes` applies to taken doses of every row
  of its chain; the duplicate warning and `later_event_id` also look at the whole
  chain. Every row of a chain must use a version of the same product (rejected otherwise).
- Each dose counts toward ingredient totals according to the
  `counts_toward_ingredient_total` of the row it was logged on, not the proposed row's.
- `products[].product_lineage_id` (optional; absent or null means the product's own
  id) is the database's `medication.product_lineage_id`. Versions sharing it are one
  product for regimen-scope limits: a limit recorded on a regimen of any version
  applies to doses of every version.
- Every dose is measured at the strength of the product version of the row it was
  logged on, for ingredient totals and for regimen-scope mg limits alike (a version
  without the limit's ingredient contributes 0 mg). The proposed dose is measured at
  the proposed row's version; if that version lacks the ingredient of a regimen-scope
  mg limit, the input is rejected.
- A database runner creates rows with these lineage ids (originals first, so
  `lineage_id = id` for them) and maps vector ids to its own ids as for every other id.
- Inputs contain only active, non-superseded limits; superseded or voided limits are
  the caller's to filter out.

## Comparing a result

- Compare every field of the result exactly, with these normalisations:
  - instants (`next_allowed_at`, `earliest_at`) compared as instants, so
    `...T14:00:00Z` equals `...T14:00:00.000Z`;
  - numbers compared as decimals.
- `reasons[].later_event_id` (optional) is present only when a recorded dose
  after `t` makes that rule fail (rule 5, back-dated doses, and rule 1 for events
  after `t`). It is the id of the earliest such dose by `taken_at`, then id: for a
  window rule, the earliest later counted dose `e` (`t < e < t + window`) whose
  window `(e - window, e]` plus the proposed dose exceeds the maximum; for
  `min_interval`, the earliest dose after `t` closer than the interval. It is set
  whenever such a later dose exists, even if the window ending at `t` (or an
  earlier dose) also fails. When not applicable the TypeScript engine omits it; a
  runner treats an absent field and `null` as equal.
- `reasons[].detail` is human-readable arithmetic whose wording is
  implementation-defined. It is not in the expected result; a runner checks only
  that it is a non-empty string.
- Order matters and is part of the contract:
  - `reasons`: `min_interval`, then `ingredient_window`, then `regimen_window`; ties by `limit_id`.
  - `totals`: by `ingredient`, then `window_hours`, then `max_mg`, then limit id.
  - `contributing_dose_ids`: by `taken_at`, then id.
  - `warnings`: `duplicate_recent`, `no_limit_recorded`, `backdated`.

The TypeScript runner is `test/vectors.test.ts`.
