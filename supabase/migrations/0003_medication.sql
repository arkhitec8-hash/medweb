-- =============================================================================================
-- medweb 0003: medication tables, shaped to docs/dose-rules.md.
-- None of these tables accepts direct client writes: the dose check depends on them, so every
-- change goes through an approved action (0005) that validates, serialises and audits it.
--   medication, medication_ingredient: a product as entered by the person; immutable (void only),
--     because past dose arithmetic depends on the strengths.
--   regimen: never edited; change_regimen inserts a new row that supersedes the old one. Rows in
--     one supersession chain share lineage_id and count as "the same regimen" for the minimum
--     interval and the duplicate warning. Regimen-scope limits apply to the whole product.
--   dose_limit: never edited; set_dose_limit supersedes.
--   dose_event: append-only; correction = void + new row.
-- Idempotent.
-- =============================================================================================
begin;

create table if not exists public.medication (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  name text not null check (length(btrim(name)) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  -- Free text as on the pack (tablet, capsule, oral liquid, patch ...); not used by the dose check.
  form text not null check (length(btrim(form)) between 1 and 64),
  release_type text not null check (release_type in ('immediate', 'modified')),
  -- What one "unit" of this product is: tablet, capsule, mL, patch, puff ...
  unit_label text not null check (length(btrim(unit_label)) between 1 and 32),
  note text
);

create table if not exists public.medication_ingredient (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  medication_id uuid not null,
  -- Normalised: lower case, trimmed, single spaces. Totals are matched on this text.
  ingredient text not null check (ingredient = lower(btrim(regexp_replace(ingredient, '\s+', ' ', 'g')))
                                  and length(ingredient) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  -- mg per unit (per tablet, per mL ...)
  strength_mg_per_unit numeric not null check (strength_mg_per_unit > 0 and strength_mg_per_unit <> 'NaN'),
  unique (medication_id, ingredient),
  foreign key (patient_id, medication_id) references public.medication (patient_id, id)
);

create table if not exists public.regimen (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  medication_id uuid not null,
  lineage_id uuid not null,
  kind text not null check (kind in ('scheduled', 'as_needed')),
  -- Local wall-clock times in the patient's zone, e.g. {01:00,07:00,14:00}.
  schedule_times time[],
  units_per_dose numeric not null check (units_per_dose > 0 and units_per_dose <> 'NaN'),
  as_needed_reason text,
  min_interval_minutes int check (min_interval_minutes between 1 and 525600),
  counts_toward_ingredient_total boolean not null default true,
  exclusion_authorised_by text,
  exclusion_reason text,
  rule_prescriber text,
  rule_date date,
  rule_text text,
  started_on date,
  status text not null default 'active' check (status in ('active', 'stopped')),
  stopped_at timestamptz,
  stop_reason text,
  supersedes_id uuid,
  superseded_by_id uuid,
  note text,
  check (kind <> 'scheduled' or (schedule_times is not null and cardinality(schedule_times) between 1 and 48)),
  check (kind <> 'as_needed' or (length(btrim(coalesce(as_needed_reason, ''))) > 0 and schedule_times is null)),
  -- Leaving a regimen out of ingredient totals needs a recorded authority and reason.
  check (counts_toward_ingredient_total
         or (length(btrim(coalesce(exclusion_authorised_by, ''))) > 0 and length(btrim(coalesce(exclusion_reason, ''))) > 0)),
  -- A minimum interval is a rule from a doctor or a pack label: it needs a source.
  check (min_interval_minutes is null
         or length(btrim(coalesce(rule_prescriber, ''))) > 0 or length(btrim(coalesce(rule_text, ''))) > 0),
  check ((status = 'stopped') = (stopped_at is not null)),
  check (superseded_by_id is null or status = 'stopped'),
  foreign key (patient_id, medication_id) references public.medication (patient_id, id),
  foreign key (patient_id, supersedes_id) references public.regimen (patient_id, id),
  foreign key (patient_id, superseded_by_id) references public.regimen (patient_id, id)
);
create index if not exists regimen_lineage_idx on public.regimen (lineage_id);

create table if not exists public.dose_limit (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  scope text not null check (scope in ('ingredient', 'regimen')),
  -- ingredient scope: the ingredient (patient-wide). regimen scope (applies to every regimen of
  -- that regimen's product) with unit mg: which ingredient's mg.
  ingredient text check (ingredient is null or ingredient = lower(btrim(regexp_replace(ingredient, '\s+', ' ', 'g')))),
  regimen_id uuid,
  window_hours int not null check (window_hours between 1 and 8760),
  max_amount numeric not null check (max_amount > 0 and max_amount <> 'NaN'),
  unit text not null check (unit in ('mg', 'unit')),
  source_prescriber text,
  source_date date,
  source_text text,
  superseded_by_id uuid,
  superseded_at timestamptz,
  note text,
  check ((scope = 'ingredient' and ingredient is not null and regimen_id is null and unit = 'mg')
         or (scope = 'regimen' and regimen_id is not null and (unit = 'unit' or ingredient is not null))),
  -- No built-in limits: every limit names who gave it (doctor, or "pack label").
  check (length(btrim(coalesce(source_prescriber, ''))) > 0 or length(btrim(coalesce(source_text, ''))) > 0),
  check ((superseded_by_id is null) = (superseded_at is null)),
  foreign key (patient_id, regimen_id) references public.regimen (patient_id, id),
  foreign key (patient_id, superseded_by_id) references public.dose_limit (patient_id, id)
);

create table if not exists public.dose_event (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  regimen_id uuid not null,
  taken_at timestamptz not null,
  time_zone text not null check (public.is_valid_time_zone(time_zone)),
  units numeric not null check (units > 0 and units <> 'NaN'),
  status text not null check (status in ('taken', 'skipped')),
  logged_by uuid not null,
  note text,
  -- The check_dose result computed inside log_dose's transaction; null for skipped doses.
  check_result jsonb,
  acknowledged_over_limit boolean not null default false,
  check (status = 'skipped' or check_result is not null),
  check (not acknowledged_over_limit or (check_result ->> 'within_recorded_limits') = 'false'),
  foreign key (patient_id, regimen_id) references public.regimen (patient_id, id)
);
create index if not exists dose_event_regimen_idx on public.dose_event (regimen_id, taken_at);
create index if not exists dose_event_patient_time_idx on public.dose_event (patient_id, taken_at);

-- Function-only tables: no client INSERT, no client UPDATE.
select public._setup_record_table('medication',            false, null);
select public._setup_record_table('medication_ingredient', false, null);
select public._setup_record_table('regimen',               false, array['status', 'stopped_at', 'stop_reason', 'superseded_by_id']);
select public._setup_record_table('dose_limit',            false, array['superseded_by_id', 'superseded_at']);
select public._setup_record_table('dose_event',            false, null);

commit;
