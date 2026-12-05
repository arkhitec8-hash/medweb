# medweb database (Supabase / Postgres)

Migrations and their tests. Everything runs locally in [PGlite](https://pglite.dev) (Postgres 18
compiled to WebAssembly); nothing is deployed from here.

## Running the tests

```sh
cd supabase
npm install
npm test
```

`npm test` boots every migration from scratch in an in-memory database (with a small shim for
Supabase's `auth` schema, roles and default privileges, see `tests/lib.mjs`) and runs:

| File | What it checks |
| --- | --- |
| `tests/boot.test.mjs` | each migration is one transaction; migrations boot from scratch; a second run changes nothing and keeps data |
| `tests/dose.test.mjs` | every numbered rule of `docs/dose-rules.md`, acknowledgement, daylight saving in Australia/Sydney, the per-patient lock |
| `tests/vectors.test.mjs` | every shared vector in `packages/dose-engine/vectors/` against the database check, per `vectors/README.md` |
| `tests/security.test.mjs` | anon, other users, viewer, carer and owner, role by role; RLS/privilege/function catalogue checks; append-only; guarded columns |
| `tests/audit.test.mjs` | every user-editable table writes audit rows on insert, update and void |
| `tests/timeline.test.mjs` | `patient_timeline` (including links) and `thread_story` |
| `tests/invites.test.mjs` | invites: owner-only creation, single use, expiry, revocation, brute-force rate limit, last owner, automatic profiles |
| `tests/erase.test.mjs` | `export_patient_data` and `erase_patient`, with the attacks on each and on the delete protection |
| `tests/correction.test.mjs` | `correct_medication` and moving regimens to the corrected product |
| `tests/app-actions.test.mjs` | scheduled slots, the record actions (thread, explanation, episodes, links, add-and-link), `load_dose_inputs` (including a round trip through the check) |

## Migrations

| File | Contents |
| --- | --- |
| `0001_foundation.sql` | privilege hygiene, helpers, `profile`, `patient`, `patient_access`, `has_patient_access`, `audit_log` and the generic triggers, `_setup_record_table`, patient and access actions |
| `0002_health_record.sql` | health-record tables |
| `0003_medication.sql` | medication tables |
| `0004_dose_check.sql` | the dose check, `check_dose`, `log_dose` |
| `0005_actions.sql` | medication, void, quick-log actions, `record_index` view, timeline functions |
| `0006_privileges.sql` | function and table privilege sweep (superseded by the sweep at the end of the newest migration) |
| `0007_consent_erasure.sql` | invites, server-generated ids (column privileges), automatic profiles, export, erasure, medication corrections, timeline links |
| `0008_app_actions.sql` | scheduled slots on doses, record actions for the app, `load_dose_inputs`; ends with the authoritative privilege sweep |

New migrations go in `0009_*.sql` onwards and must end with the privilege sweep, extended with
any new client-callable function (the security test fails otherwise).

## Tables

Identity and access (names live only in `profile`):

- `profile`: a user's display name. Kept apart from health data. Created automatically for every new
  auth user (name from sign-up metadata `display_name`, `full_name` or `name`, else "New user";
  never the email). Clients update it; inserting it again fails as a duplicate.
- `patient`: a random id and a time zone. No name or contact fields.
- `patient_access`: who may see a patient, as `owner`, `carer` or `viewer`, and the invite they accepted. Revoked grants stay as history.
- `patient_invite`: an owner's invitation to share a patient with a role: hashed code, expiry, used or revoked. Readable by owners (without the hash).
- `audit_log`: append-only before/after record of every change (and of each export), readable by the patient's owner.

Private schema `medweb_private` (no API role can use it): `invite_attempt` (rate limiting),
`erasure` (an erasure in progress, for one transaction) and `patient_erasure` (tombstones: patient
id, when, by whom; no health data).

Health records (every row has `patient_id`, `created_by`, `created_at`, `source`, optional
`source_document_id`, void columns, and where a concept is named an optional `coding`
`{system, code, display}` beside the free text):

- `document`: a letter, report, photo etc.: kind, date, storage path (file bytes are not here).
- `practitioner`: a doctor or other clinician the person sees.
- `hospital_stay`: admission and discharge, facility, reason.
- `encounter`: a visit: when, who, reason, what the doctor said. Append-only.
- `condition`: a diagnosis with clinical status, onset and resolution dates.
- `symptom_thread`: a long-running problem (for example recurring fever), with `cause_known`.
- `symptom_entry`: one log on a thread: time, severity 0 to 10, character, better/worse. Append-only.
- `episode`: one bounded occurrence on a thread: start, end, peak, what was done.
- `explanation`: what a doctor said a thread might be due to; a status change is a new row that supersedes the old. Append-only.
- `measurement`: temperature, weight, oxygen saturation and so on: kind, value, unit, time. Append-only.
- `procedure`: what was done, when, where (site, side), amount (e.g. fluid drained), findings. Append-only.
- `treatment_cycle`: a chemotherapy (or other) cycle: protocol, cycle number, dates, drugs.
- `test_result`: a lab or other result: numeric or text value, unit, reference range. Append-only.
- `device_line`: a port, drain or catheter: inserted, removed, site.
- `allergy`: substance, reaction, severity, status.
- `record_link`: a cross-link between any two records of the same patient. Append-only.

Medication (written only through approved actions):

- `medication`: a product as on the pack: name, form, release type, unit label. Immutable, except
  that `correct_medication` marks it superseded by a corrected version (same `product_lineage_id`).
- `medication_ingredient`: an active ingredient (lower case) and its strength in mg per unit. Immutable.
- `regimen`: how the person takes a product: scheduled times or as needed, units per dose, minimum interval, whether it counts toward ingredient totals (if not, who authorised that and why), and the rule's source. A change supersedes the row.
- `dose_limit`: a limit the person's doctor (or a pack label) gave: per ingredient or per product, window in hours, maximum, source. A change supersedes the row.
- `dose_event`: one dose taken or skipped, with its instant, time zone, units, who logged it, the stored check result, and optionally the scheduled slot it answers (local date + the regimen's wall-clock time; at most one non-voided event per regimen chain per slot). Append-only.

The view `record_index` (security invoker) lists every record with its place on the timeline.

## Approved actions

Callable by signed-in users (`authenticated`); each checks the caller's role on the patient.

| Function | Who | What |
| --- | --- | --- |
| `create_patient(time_zone)` | any user | new patient, caller becomes owner |
| `create_patient_invite(patient, role, expires_in_hours = 72)` | owner | returns `{invite_id, code, expires_at}`; the code (`XXXXX-XXXXX`) is shown only this once; 1 to 168 hours; at most 20 open per patient |
| `revoke_patient_invite(invite)` | owner | withdraw an unused invite |
| `accept_patient_invite(code)` | any signed-in user | returns `{status}`: `accepted` (+ `patient_id`, `role`), `already_has_access`, `invalid` (wrong, expired, used or revoked, deliberately alike) or `rate_limited` (+ `retry_after`; 5 failures in 15 min or 20 in 24 h) |
| `grant_patient_access(patient, user, role)` | owner | change the role of someone who **already has access** (old grant revoked). New people join only by invite; otherwise `P0002` |
| `revoke_patient_access(patient, user)` | owner | revoke a grant; the last owner cannot be removed |
| `add_medication(patient, name, form, release, unit, ingredients, ...)` | carer, owner | product with its ingredients |
| `correct_medication(medication, ingredients, reason, name?, form?, release?, unit?, coding?)` | carer, owner | new version of a product (old row kept, marked superseded); returns the new id |
| `start_regimen(medication, fields jsonb)` | carer, owner | new regimen |
| `change_regimen(regimen, changes jsonb, reason)` | carer, owner | supersede a regimen; `changes` may include `medication_id` naming a corrected version of the same product |
| `stop_regimen(regimen, reason, at)` | carer, owner | stop a regimen |
| `set_dose_limit(patient, scope, window_hours, max, unit, ingredient, regimen, source...)` | carer, owner | record a limit (supersedes the same scope/target/window) |
| `check_dose(regimen, units, at)` | any role | read-only preview of the dose check |
| `log_dose(regimen, units, taken_at, zone, status, note, acknowledge_over_limit, source, source_document_id, scheduled_date?, scheduled_time?)` | carer, owner | log a dose; runs the check under a per-patient lock and stores the result. `p_scheduled_date` + `p_scheduled_time` (both or neither) say which scheduled slot it answers: the time must be one of the regimen's `schedule_times` and the slot within 24 h of the dose (`MW005` otherwise); a second non-voided event for the slot in the same regimen chain is refused with `MW004` (void the first to replace it). The slot never affects the check |
| `load_dose_inputs(patient, events_since?)` | any role | everything the on-device dose engine needs, in its `CheckInput` shape (without `proposed`): `now`, `products` (all versions, with `product_lineage_id`), `regimens` (every row, with `lineage_id`, `status`, `supersedes_id`, `superseded_by_id`), `limits` in force, non-voided `events` since `events_since` (default: now minus the longest window and interval in force, minus a day) |
| `void_record(table, id, reason)` | carer, owner | void any record type (not the audit log, access or ingredients) |
| `log_symptom_entry(thread, severity, ...)` | carer, owner | add an entry to a symptom thread |
| `log_measurement(patient, kind, value, unit, ...)` | carer, owner | add a measurement |
| `create_symptom_thread(patient, title, body_site?, onset_at?, coding?, condition_id?, note?, cause_known?, ...)` | carer, owner | new symptom thread |
| `add_explanation(thread, text, status = 'proposed', stated_on?, practitioner_id?, practitioner_name?, supersedes_id?, encounter_id?, ...)` | carer, owner | what a doctor said; the practitioner by id, or by name (matched case-insensitively within the patient, created if new); a changed view is a new row with `supersedes_id` |
| `start_episode(thread, started_at?, note?, hospital_stay_id?)` / `end_episode(episode, ended_at?, peak_value?, peak_unit?, what_was_done?)` | carer, owner | open and close an episode |
| `link_records(from_table, from_id, to_table, to_id, relation = 'related', note?)` / `unlink_records(link, reason = 'unlinked')` | carer, owner | link two records of one patient; unlinking voids the link |
| `add_encounter`, `add_procedure`, `add_treatment_cycle`, `add_hospital_stay`, `add_test_result` | carer, owner | add the record (columns as parameters, `p_` + column name; practitioner by id or name where there is one) and, with `p_symptom_thread_id` (+ `p_link_relation`), link it to that thread in the same transaction |
| `patient_timeline(patient, from, to)` | any role | every non-voided record in time order |
| `thread_story(thread)` | any role | a thread with its entries, episodes, explanations and linked records |
| `export_patient_data(patient)` | owner | the complete record as one JSON document: patient, access, invites (no codes), every record including voided ones, audit log. The export is itself audited |
| `erase_patient(patient, confirmation)` | owner | permanently delete everything for the patient; `confirmation` must be the patient id exactly |

`patient_timeline` rows have `summary.links`: `[{link_id, relation, direction, table, id}]` for
each non-voided `record_link` touching the record (`direction` is `to` when the record is the
link's from-side). Links to a record that was later voided are still listed.

**Which path the app should use:** the approved actions. They set every server-owned column,
check the caller's role first with uniform errors, and do multi-step changes (find-or-create the
practitioner, add and link) in one transaction. The direct inserts below remain permitted for
compatibility and for record types without an action (document, condition, device_line, allergy,
symptom_entry via `log_symptom_entry`, measurement via `log_measurement`).

Clients may also insert non-medication records directly (carer or owner, through row-level
security) and edit the editable ones (`document`, `practitioner`, `hospital_stay`, `condition`,
`symptom_thread`, `episode`, `device_line`, `treatment_cycle`, `allergy`). Server-owned columns
(`id`, `created_by`, `created_at`, the void columns, and `patient_id` on update) are excluded by
column privileges: naming one in an insert or update is refused (`42501`), so ids are always
generated by the server. Read the new id back with `returning` / `select=id`.

## Correcting a medication

`correct_medication` makes a new version and keeps the old row (marked superseded), because past
doses and their stored check results refer to the old product. Regimens are not moved silently:
`change_regimen(regimen, '{"medication_id": "<new version>"}')` moves one, keeping its lineage, so
the minimum interval still counts doses taken under the old version. Regimen-scope limits apply to
every version of the product. Past doses keep the strength they were recorded with; if a past dose
was counted with a wrong strength, void it and log it again (back-dated) under the corrected regimen.

## Delete protection and erasure

Health records, access rows, invites and the audit log refuse `DELETE` for every role, including
the service role and the database owner (triggers), and `TRUNCATE` always. `erase_patient` is the
single exception, and it is built so that it stays the only one:

- A `DELETE` of a row for patient P passes the triggers only if the current transaction has
  registered P's erasure in `medweb_private.erasure` (checked against the transaction id).
- No API role (`anon`, `authenticated`, `service_role`) can use the `medweb_private` schema, so
  only code owned by the database owner can register an erasure; the only such code is
  `erase_patient`.
- `erase_patient` checks the caller is an owner of P and that the confirmation is P's id, deletes
  every row for P (records, links, doses, access, invites, the patient, then P's audit rows), clears
  its registration and writes a tombstone (patient id, erased at, erased by). It is one function
  call, so one transaction: if anything fails, nothing is deleted.
- Profiles are people, not health data, and are not touched.
- A database superuser can always bypass triggers; that is outside what the schema can enforce.

Error codes the app should handle: `P0002` not found (also returned for other people's records, and
by `grant_patient_access` for someone who has not accepted an invite),
`42501` not allowed, `22023` invalid input, `23514` constraint, `23503` linked or referenced
record not found, `MW001` future-dated (message starts with `future_dated`), `MW002` outside
recorded limits and not acknowledged (the check result is in the error `DETAIL` as JSON), `MW004`
`slot_already_logged`, `MW005` `slot_not_in_schedule`.

## Check by hand on a real Supabase project before use

These cannot be tested in PGlite:

- **Auth settings**: email confirmation on; sign-up policy (open or invite only); password and MFA
  rules; JWT expiry; redirect URL allow-list; leaked-password protection.
- **Region**: the project's region meets the data-residency expectations of the people whose
  records it will hold (health data; for Australian users, an Australian region).
- **Backups**: point-in-time recovery enabled and a restore actually tested. `erase_patient`
  removes data from the live database only: backups and point-in-time recovery keep it until they
  expire. State that retention period to users.
- **Auth trigger**: confirm the `medweb_on_auth_user_created` trigger exists on `auth.users`
  after migrating (Supabase allows it; some platform upgrades have reset custom auth triggers).
- **Abuse limits**: invite codes are rate-limited per account; also enable CAPTCHA / sign-up rate
  limits in Auth so one person cannot cycle through many accounts.
- **API exposure**: only the `public` schema is exposed through the Data API; the anon key is the
  only key in the app; the service-role key never leaves the server.
- **Storage**: `document.storage_path` points into a bucket that must be private, with storage
  policies that check `has_patient_access` for the patient in the path. No storage policies are
  defined here.
- **Default privileges**: run the catalogue queries in `tests/security.test.mjs` against the live
  database after migrating (the Supabase defaults are emulated here, not read from the project).
- **Postgres version**: the migrations use `security_invoker` views and `trim_scale` (Postgres 15+).
- **Logs**: API and Postgres logs can contain request bodies; confirm retention and who can read them.
- **Connection pooling**: `log_dose` requires READ COMMITTED (the default); do not run it in a
  repeatable-read or serializable transaction.
