# medweb

A personal health record for people with complicated medical histories: medications and every dose taken, symptoms, measurements, procedures, treatment cycles, visits and what doctors said, all linked on one timeline. Intended to be open-sourced later, so write everything as if public.

## Hard rules

- The app never suggests a dose, a limit, a diagnosis or a cause. Limits come only from what the person's doctor gave them. See `docs/dose-rules.md`, the single definition of the dose check.
- User-facing wording never says "safe". It states the recorded rule and its source.
- Health records are never hard-deleted. Dose, symptom, measurement and visit logs are append-only; a correction is a void plus a new row. Descriptive records (a condition, a practitioner) may be edited, and every change keeps its before and after in the audit log. The only hard delete is the owner erasing a whole patient record on request.
- Changes go through database functions (approved actions), not raw table writes from the client.
- Health tables carry only a random patient id. Names and emails live apart from health data.
- No secrets, keys or real patient data in the repository, in logs or in test fixtures.
- No licensed terminology data (SNOMED, AMT, ICD) in the repository. Store an optional `(system, code, display)` beside free text.

## Layout

- `supabase/`: Postgres migrations and their tests (run locally in PGlite; nothing is deployed from here).
- `packages/dose-engine/`: pure TypeScript implementation of `docs/dose-rules.md`, used by the app for instant feedback. The database remains the authority.
- `docs/`: specifications the code implements.

## Conventions

- TypeScript strict. Node 22. npm.
- Migrations are idempotent and run in one transaction each.
- Row-level security on every table, with `WITH CHECK` on writes. `SECURITY INVOKER` by default; any `SECURITY DEFINER` function sets `search_path` and checks the caller inside.
