# Dose rules

This is the single definition of how medweb checks a dose. The database function `check_dose` / `log_dose` and the TypeScript package `packages/dose-engine` must both implement exactly this and pass the same test vectors.

## Principles

1. **The app never supplies a dose or a limit.** Every limit is entered by the person from what their doctor gave them (or, for an over-the-counter product, from the pack label). There are no built-in defaults. If no limit is recorded, the check says so and invents nothing.
2. **Same ingredient, all products.** Totals are counted per active ingredient in mg across every product the patient takes, unless a doctor's instruction recorded on the regimen says otherwise.
3. **The record stays truthful.** A dose that breaks a limit can still be logged, after an explicit acknowledgement. The check result is stored with the dose.
4. **Never say "safe".** Output states the recorded rule, its source, and the arithmetic. Example: "Your recorded limit (Dr X, 3 Mar) allows the next dose at 14:20."
5. **No catch-up advice.** A missed scheduled dose is reported as missed. The app never suggests taking extra or doubling.

## Data the check uses

- **Product**: name, form, release type (`immediate` | `modified`), and a list of ingredients with strength per unit (mg per tablet, or mg per mL for liquids).
- **Regimen**: one product for one patient. Kind `scheduled` (local wall-clock times such as 01:00, 07:00, 14:00) or `as_needed` (with a reason). Fields: units per dose, `min_interval_minutes` (nullable), `counts_toward_ingredient_total` (default true; false requires who authorised it and why), rule source (prescriber, date, free text).
- **Limits** (zero or more, each with its own source):
  - scope `ingredient` (patient-wide, per active ingredient) or `regimen` (this product only)
  - `window_hours` (usually 24; others allowed, e.g. 168)
  - `max_amount` in mg (ingredient scope) or in units or mg (regimen scope)
- **Dose events**: regimen, `taken_at` as an absolute instant, the time zone it was logged in, units taken, status `taken` | `skipped`, who logged it. Voided events are ignored.

## The check

Input: patient, regimen, units, proposed time `t` (default now).

1. **Minimum interval.** If the regimen has `min_interval_minutes`, every `taken` event `e` of this regimen must satisfy `|e - t| >= interval`. This covers events at or before `t` and, for a back-dated dose, events after `t`. An event at exactly `t` blocks.
2. **Windows are rolling.** For each applicable limit, sum the amount from `taken` events with `t - window < taken_at <= t`, add the proposed dose, compare with `max_amount`. No reset at midnight.
3. **Ingredient totals** include every regimen of the patient whose product contains that ingredient and whose `counts_toward_ingredient_total` is true. Amount = units x strength. Proposing a dose of an excluded regimen adds 0 mg to the ingredient total; the ingredient's limits are still listed in `totals`.
4. **Next allowed time** = the earliest instant `>= t` at which every rule passes for the proposed units, counting all recorded events including any after `t`. Null if the proposed units alone exceed a limit.
5. **Back-dated entries** are allowed and are checked in both directions. Besides the window ending at `t` (rule 2), for every later `taken` event `e` with `t < e < t + window` that counts toward the same limit, the window ending at `e` (events in `(e - window, e]` plus the proposed dose) must not exceed `max_amount`. If it does, the dose is not within recorded limits and the reason names the later event. Existing later events are never rejected or altered. The warning `backdated` is added whenever `t` is earlier than now.
6. **Future-dated** entries more than 5 minutes ahead of server time are rejected with the error `future_dated`. Exactly 5 minutes ahead is accepted.
7. **Duplicate warning**: another `taken` event for the same regimen within 2 minutes either side of `t`, inclusive.

Further definitions:

- A **regimen-scope limit** applies to the product: it counts doses from every regimen of the same product for that patient. If it is in mg and the product has more than one ingredient, the limit names the ingredient.
- `no_limit_recorded` is added if any ingredient of the proposed product has no patient-wide ingredient limit. With nothing recorded at all, `within_recorded_limits` is true and the warning is present.
- Only `taken`, non-voided events count anywhere. `skipped` events never count.
- The exact comparison contract (field order, sort order, source string format, validation) is in `packages/dose-engine/vectors/README.md`. Both implementations must pass every vector there.

## Result shape

```json
{
  "within_recorded_limits": true,
  "next_allowed_at": "2026-12-05T14:20:00Z",
  "reasons": [
    { "rule": "min_interval | ingredient_window | regimen_window",
      "limit_id": "uuid or null", "source": "Dr X, 2026-03-03",
      "earliest_at": "2026-12-05T14:20:00Z", "detail": "human-readable arithmetic" }
  ],
  "totals": [
    { "ingredient": "paracetamol", "window_hours": 24, "used_mg": 3000,
      "proposed_mg": 1000, "max_mg": 4000, "contributing_dose_ids": ["uuid"] }
  ],
  "warnings": ["duplicate_recent", "no_limit_recorded", "backdated"]
}
```

`reasons` lists only rules that block the proposed dose. `totals` lists every applicable ingredient window whether or not it blocks.

## Time

- Dose instants are stored in UTC with the IANA zone they were logged in. Interval and window maths use instants only.
- Scheduled times are local wall-clock times in the patient's current zone. After a zone change the app asks the person what to do; it does not silently shift or duplicate doses.
