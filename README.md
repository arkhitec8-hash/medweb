# medweb

A personal health record for people with complicated medical histories. It keeps medications and every dose taken, symptoms, measurements, procedures, treatment cycles, visits and what doctors said, all linked on one timeline, so a person can hand a doctor a dated, complete picture instead of relying on memory.

**Status: early development.** It runs in a demo mode with fictional data. It has not been security-reviewed or used with real patient data. Do not put real health information into it yet.

## What it does

- **Dose tracking against the person's own limits.** Scheduled medicines at set times and as-needed medicines, with the minimum gap and the maximum per rolling window that the person's doctor gave them. The app shows when the recorded limit allows the next dose and adds up the same active ingredient across different products.
- **A linked record.** Symptom threads with entries and episodes, what each doctor has said about them, measurements, procedures, treatment cycles, hospital stays and test results, viewable as one timeline or as the story of a single problem.
- **Nothing is overwritten.** Logs are append-only, corrections are a void plus a new entry, and every change is kept in an audit log.
- **Sharing by consent.** An owner can invite a carer or a viewer, export the whole record, or erase it.

## What it deliberately does not do

- It never suggests a dose, a limit, a diagnosis or a cause. Limits come only from what the person's doctor gave them.
- It never tells anyone that a dose is "safe". It states the recorded rule, its source and the arithmetic.
- It is a record-keeping tool, not medical advice, and not a medical device.

## Layout

| Path | What it is |
|---|---|
| `docs/dose-rules.md` | The single definition of the dose check |
| `supabase/` | Postgres schema, row-level security, approved actions and their tests |
| `packages/dose-engine/` | The same dose check as a TypeScript library, with shared test vectors |
| `apps/mobile/` | The app: one Expo codebase for web, iOS and Android |

The database and the TypeScript engine both implement `docs/dose-rules.md` and must pass the same vectors in `packages/dose-engine/vectors/`. The database is the authority; the engine gives instant on-screen feedback.

## Running it

Requires Node 22.18 or later.

```sh
# The app, in demo mode with fictional data
cd apps/mobile && npm install && npx expo start --web

# Tests
cd supabase && npm install && npm test
cd packages/dose-engine && npm install && npm test
cd apps/mobile && npm install && npm test
```

To use a real backend, see `supabase/README.md` and `apps/mobile/.env.example`.

## Licence

GNU Affero General Public License v3.0 (AGPL-3.0). See `LICENSE`.

You may use, change and share this software. If you run a changed version as a service for other people, you must make your changes available under the same licence. It comes with no warranty.
