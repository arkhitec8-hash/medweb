# @medweb/dose-engine

A pure TypeScript implementation of [`docs/dose-rules.md`](../../docs/dose-rules.md):
it checks a proposed dose against the limits the person's own doctor gave them
(or the pack label) and says when the next dose is allowed by those limits. It
never supplies a dose or a limit of its own.

**The database is the authority.** `check_dose` / `log_dose` in `supabase/`
decide what is stored. This library exists only to give instant on-screen
feedback before a round trip. Both implementations must pass the same vectors.

No I/O, no global clock (`now` is always an input), no runtime dependencies
(time zones use the built-in `Intl` API). All mg and unit arithmetic is exact
(scaled BigInt), so half tablets and mL of liquid never give floating-point
surprises.

## API

| Function | Purpose |
| --- | --- |
| `checkDose(input)` | Rules 1 to 7. Returns a `CheckResult` (same JSON shape as the database). Throws `DoseInputError` for nonsense input and `FutureDatedError` for a dose more than 5 min ahead of `now`. |
| `nextAllowedAt(input)` | Rule 4 alone: earliest instant `>= t` at which the dose passes, or `null`. |
| `ingredientTotals({products, regimens, limits, events, at})` | Totals per ingredient per recorded window with contributing dose ids, for display. |
| `scheduleOccurrences(regimen, zone, from, to)` | Scheduled wall-clock times as instants in `[from, to)`. |
| `missedDoses({regimen, zone, events, from, to, now, tolerance_minutes})` | Scheduled occurrences with no taken/skipped event within the tolerance. Reports only. |
| `describeResult(result, {locale, timeZone, limits})` | Sentences stating the rule, its source and the arithmetic. Never says "safe", never advises. |
| `validateData(data)` | Validation on its own. |

```ts
import { checkDose, describeResult } from "@medweb/dose-engine";

const result = checkDose({
  now: "2026-12-05T12:00:00Z",
  products: [{ id: "p1", name: "Paracetamol 500 mg", form: "tablet", release: "immediate", unit: "tablet",
               ingredients: [{ ingredient: "paracetamol", mg_per_unit: 500 }] }],
  regimens: [{ id: "r1", product_id: "p1", kind: "as_needed", as_needed_reason: "pain", units_per_dose: 2,
               min_interval_minutes: 240, counts_toward_ingredient_total: true,
               source: { prescriber: "Dr X", date: "2026-03-03" } }],
  limits: [{ id: "l1", scope: "ingredient", ingredient: "paracetamol", window_hours: 24, max_amount: 4000,
             amount_unit: "mg", source: { prescriber: "Dr X", date: "2026-03-03" } }],
  events: [{ id: "e1", regimen_id: "r1", taken_at: "2026-12-05T10:00:00Z", zone: "Australia/Sydney",
             units: 2, status: "taken", voided: false }],
  proposed: { regimen_id: "r1" },               // units and time default to the regimen dose and now
});
// result.within_recorded_limits === false, result.next_allowed_at === "2026-12-05T14:00:00Z"
describeResult(result, { timeZone: "Australia/Sydney" });
```

## Back-dated doses

A back-dated dose is checked in both directions (rule 5): against doses before
it, and against later doses, whose minimum interval and whose windows (ending at
each later dose, now containing the back-dated one) must still hold. A reason
caused by a later dose carries `later_event_id`. Later doses are never altered.

## Regimen chains and product versions

The database never edits a regimen or a product: a change supersedes it. Mirror that
with two optional fields (absent = a chain or family of one):

- `Regimen.lineage_id`: rows of one supersession chain are one regimen for the
  minimum interval (the proposed row's interval, against doses on every row), the
  duplicate warning and `later_event_id`, so changing a regimen cannot reset its
  interval. Each dose still counts toward ingredient totals by the
  `counts_toward_ingredient_total` of the row it was logged on.
- `Product.product_lineage_id`: versions made by correcting a product are one product
  for regimen-scope limits. Past doses keep the strength of the version they were
  logged against.

## Daylight saving

Interval and window maths use instants only, so a change of clocks never
shortens or lengthens an interval. Scheduled times are wall-clock times; on the
night clocks go forward a time that does not exist (02:30 in Sydney) moves
forward by the size of the gap (03:30 daylight time), and on the night clocks go
back a time that occurs twice uses the later occurrence. These are exactly
PostgreSQL's rules for `timestamp AT TIME ZONE`, so the app and the database
agree. Each occurrence carries `resolution` (`exact`, `gap_shifted_forward`,
`ambiguous_later`) so the UI can mention it.

## Test vectors

`vectors/*.json` are language-neutral cases (input plus exact expected result);
see [`vectors/README.md`](vectors/README.md). `test/vectors.test.ts` runs every
file; the database tests should run the same files.

## Development

```sh
npm install
npm test          # unit tests, every vector, randomised property tests
npm run typecheck
```

Requires Node 22.18 or later (TypeScript is run directly by Node's type stripping).
