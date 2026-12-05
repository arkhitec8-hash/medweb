-- =============================================================================================
-- medweb 0002: health-record tables.
-- Every table: id, patient_id, unique (patient_id, id) so that references between records are
-- composite foreign keys and can never point at another patient's row; plus the standard columns
-- added by _setup_record_table (created_by, created_at, source, source_document_id, void columns).
-- Coded concepts carry an optional `coding` jsonb {system, code, display} beside the free text.
--
-- Append-only (insert + void only): encounter, symptom_entry, explanation, measurement,
--   procedure, test_result, record_link.
-- Editable by carer/owner (every change audited with before/after): practitioner, hospital_stay,
--   condition, symptom_thread, episode (end time and peak are filled in later), treatment_cycle,
--   device_line, allergy, document.
-- Idempotent.
-- =============================================================================================
begin;

-- Documents first: every record can point at the document it came from.
create table if not exists public.document (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  kind text not null check (kind in ('letter', 'discharge_summary', 'test_report', 'imaging_report',
                                     'prescription', 'referral', 'photo', 'medication_label', 'other')),
  title text check (title is null or length(title) <= 500),
  document_date date,
  -- Path inside a private storage bucket. File bytes are out of scope for this schema.
  storage_path text check (storage_path is null or (length(storage_path) between 1 and 500
                                                   and storage_path ~ '^[A-Za-z0-9._/-]+$'
                                                   and storage_path !~ '(^/|\.\.)')),
  note text
);

create table if not exists public.practitioner (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  name text not null check (length(btrim(name)) between 1 and 200),
  specialty text,
  coding jsonb check (public.is_valid_coding(coding)),
  organisation text,
  note text
);

create table if not exists public.hospital_stay (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  admitted_at timestamptz not null,
  discharged_at timestamptz check (discharged_at is null or discharged_at >= admitted_at),
  facility text,
  ward text,
  reason text,
  coding jsonb check (public.is_valid_coding(coding)),
  note text
);

create table if not exists public.encounter (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  occurred_at timestamptz not null,
  kind text not null default 'clinic_visit'
    check (kind in ('clinic_visit', 'gp_visit', 'emergency', 'telehealth', 'ward_round', 'home_visit', 'phone', 'other')),
  practitioner_id uuid,
  hospital_stay_id uuid,
  reason text,
  coding jsonb check (public.is_valid_coding(coding)),
  doctor_said text,
  note text,
  foreign key (patient_id, practitioner_id) references public.practitioner (patient_id, id),
  foreign key (patient_id, hospital_stay_id) references public.hospital_stay (patient_id, id)
);

create table if not exists public.condition (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  name text not null check (length(btrim(name)) between 1 and 500),
  coding jsonb check (public.is_valid_coding(coding)),
  clinical_status text not null default 'active'
    check (clinical_status in ('active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved')),
  onset_date date,
  resolved_date date check (resolved_date is null or onset_date is null or resolved_date >= onset_date),
  encounter_id uuid,
  note text,
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id)
);

create table if not exists public.symptom_thread (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  title text not null check (length(btrim(title)) between 1 and 200),
  body_site text,
  coding jsonb check (public.is_valid_coding(coding)),
  onset_at timestamptz,
  status text not null default 'active' check (status in ('active', 'resolved')),
  resolved_at timestamptz check (resolved_at is null or onset_at is null or resolved_at >= onset_at),
  -- Recorded by the person from what a doctor has said; the app never decides this.
  cause_known boolean not null default false,
  condition_id uuid,
  note text,
  check (status = 'active' or resolved_at is not null),
  foreign key (patient_id, condition_id) references public.condition (patient_id, id)
);

create table if not exists public.episode (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  thread_id uuid not null,
  started_at timestamptz not null,
  ended_at timestamptz check (ended_at is null or ended_at >= started_at),
  peak_value numeric check (peak_value is null or peak_value <> 'NaN'),
  peak_unit text,
  what_was_done text,
  hospital_stay_id uuid,
  note text,
  check (peak_value is null or peak_unit is not null),
  foreign key (patient_id, thread_id) references public.symptom_thread (patient_id, id),
  foreign key (patient_id, hospital_stay_id) references public.hospital_stay (patient_id, id)
);

create table if not exists public.symptom_entry (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  thread_id uuid not null,
  recorded_at timestamptz not null,
  severity smallint check (severity between 0 and 10),
  character text,
  better_with text,
  worse_with text,
  episode_id uuid,
  encounter_id uuid,
  note text,
  foreign key (patient_id, thread_id) references public.symptom_thread (patient_id, id),
  foreign key (patient_id, episode_id) references public.episode (patient_id, id),
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id)
);

-- What a doctor has said a thread might be due to. Never edited: a change of status is a new
-- row that names the one it supersedes.
create table if not exists public.explanation (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  thread_id uuid not null,
  text text not null check (length(btrim(text)) between 1 and 5000),
  coding jsonb check (public.is_valid_coding(coding)),
  practitioner_id uuid,
  stated_on date not null,
  status text not null default 'proposed' check (status in ('proposed', 'confirmed', 'ruled_out')),
  supersedes_id uuid check (supersedes_id is null or supersedes_id <> id),
  encounter_id uuid,
  foreign key (patient_id, thread_id) references public.symptom_thread (patient_id, id),
  foreign key (patient_id, practitioner_id) references public.practitioner (patient_id, id),
  foreign key (patient_id, supersedes_id) references public.explanation (patient_id, id),
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id)
);

create table if not exists public.measurement (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  -- Normalised key such as temperature, weight, oxygen_saturation, heart_rate.
  kind text not null check (kind ~ '^[a-z][a-z0-9_]{0,63}$'),
  coding jsonb check (public.is_valid_coding(coding)),
  value numeric not null check (value <> 'NaN'),
  unit text not null check (length(btrim(unit)) between 1 and 32),
  measured_at timestamptz not null,
  episode_id uuid,
  encounter_id uuid,
  note text,
  -- Plausibility only (catches typing slips such as 385 for 38.5); not clinical judgement.
  check (kind <> 'oxygen_saturation' or (unit = '%' and value between 0 and 100)),
  check (kind <> 'temperature' or (unit = '°C' and value between 20 and 46) or (unit = '°F' and value between 68 and 115)),
  check (kind not in ('weight', 'height', 'heart_rate', 'respiratory_rate') or value > 0),
  foreign key (patient_id, episode_id) references public.episode (patient_id, id),
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id)
);

create table if not exists public.device_line (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  kind text not null check (kind in ('port', 'picc', 'central_line', 'drain', 'pleural_catheter', 'urinary_catheter', 'stent', 'other')),
  coding jsonb check (public.is_valid_coding(coding)),
  inserted_at timestamptz,
  removed_at timestamptz check (removed_at is null or inserted_at is null or removed_at >= inserted_at),
  site text,
  side text check (side in ('left', 'right', 'bilateral', 'midline', 'not_applicable')),
  note text
);

create table if not exists public.procedure (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  kind text not null check (length(btrim(kind)) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  performed_at timestamptz not null,
  body_site text,
  side text check (side in ('left', 'right', 'bilateral', 'midline', 'not_applicable')),
  -- e.g. fluid drained: amount 1200, amount_unit 'mL'
  amount numeric check (amount is null or (amount >= 0 and amount <> 'NaN')),
  amount_unit text,
  findings text,
  practitioner_id uuid,
  encounter_id uuid,
  hospital_stay_id uuid,
  device_line_id uuid,
  note text,
  check (amount is null or amount_unit is not null),
  foreign key (patient_id, practitioner_id) references public.practitioner (patient_id, id),
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id),
  foreign key (patient_id, hospital_stay_id) references public.hospital_stay (patient_id, id),
  foreign key (patient_id, device_line_id) references public.device_line (patient_id, id)
);

create table if not exists public.treatment_cycle (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  protocol_name text not null check (length(btrim(protocol_name)) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  cycle_number int check (cycle_number between 1 and 1000),
  start_date date not null,
  end_date date check (end_date is null or end_date >= start_date),
  drugs_text text,
  drugs jsonb check (drugs is null or jsonb_typeof(drugs) = 'array'),
  condition_id uuid,
  note text,
  foreign key (patient_id, condition_id) references public.condition (patient_id, id)
);

create table if not exists public.test_result (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  name text not null check (length(btrim(name)) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  value_numeric numeric check (value_numeric is null or value_numeric <> 'NaN'),
  value_text text,
  unit text,
  reference_range text,
  resulted_at timestamptz not null,
  encounter_id uuid,
  note text,
  check (value_numeric is not null or value_text is not null),
  foreign key (patient_id, encounter_id) references public.encounter (patient_id, id)
);

create table if not exists public.allergy (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  substance text not null check (length(btrim(substance)) between 1 and 200),
  coding jsonb check (public.is_valid_coding(coding)),
  reaction text,
  severity text check (severity in ('mild', 'moderate', 'severe', 'unknown')),
  status text not null default 'active' check (status in ('active', 'inactive', 'refuted')),
  noted_on date,
  note text
);

-- Cross-links between records not covered by a direct foreign key. Both ends are checked to
-- exist and to belong to this patient by _record_link_validate.
create table if not exists public.record_link (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  unique (patient_id, id),
  from_table text not null,
  from_id uuid not null,
  to_table text not null,
  to_id uuid not null,
  relation text not null default 'related'
    check (relation in ('related', 'during', 'follow_up', 'result_of', 'treated_with', 'documented_in')),
  note text,
  check (from_id <> to_id)
);
-- The record types a link may join (one list, used by the CHECK and by the trigger).
create or replace function public.record_link_tables()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['practitioner', 'encounter', 'hospital_stay', 'condition', 'symptom_thread', 'symptom_entry',
               'episode', 'explanation', 'measurement', 'procedure', 'treatment_cycle', 'test_result',
               'device_line', 'allergy', 'document', 'medication', 'regimen', 'dose_event'];
$$;
alter table public.record_link drop constraint if exists record_link_tables_chk;
alter table public.record_link add constraint record_link_tables_chk check (
  from_table = any (public.record_link_tables()) and to_table = any (public.record_link_tables()));
create index if not exists record_link_from_idx on public.record_link (patient_id, from_table, from_id);
create index if not exists record_link_to_idx on public.record_link (patient_id, to_table, to_id);

-- Both ends must exist and belong to the link's patient. The access check runs first and fails
-- exactly like row-level security would, so this trigger cannot be used to probe other patients.
create or replace function public._record_link_validate()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  ok boolean;
begin
  if current_user in ('anon', 'authenticated') and not public.has_patient_access(new.patient_id, 'carer') then
    raise exception 'new row violates row-level security policy for table "record_link"' using errcode = '42501';
  end if;
  -- Unknown table names are left for record_link_tables_chk to reject (it runs after this trigger).
  if new.from_table not in (select unnest(public.record_link_tables())) or new.to_table not in (select unnest(public.record_link_tables())) then
    return new;
  end if;
  execute format('select exists (select 1 from public.%I where id = $1 and patient_id = $2)', new.from_table)
    into ok using new.from_id, new.patient_id;
  if not ok then
    raise exception 'Linked record not found.' using errcode = '23503';
  end if;
  execute format('select exists (select 1 from public.%I where id = $1 and patient_id = $2)', new.to_table)
    into ok using new.to_id, new.patient_id;
  if not ok then
    raise exception 'Linked record not found.' using errcode = '23503';
  end if;
  return new;
end;
$$;
drop trigger if exists record_link_validate on public.record_link;
create trigger record_link_validate before insert on public.record_link
  for each row execute function public._record_link_validate();

-- Standard treatment. Arguments: client may insert directly?, mutable columns (null = append-only).
select public._setup_record_table('document',        true,  array['*']);
select public._setup_record_table('practitioner',    true,  array['*']);
select public._setup_record_table('hospital_stay',   true,  array['*']);
select public._setup_record_table('encounter',       true,  null);
select public._setup_record_table('condition',       true,  array['*']);
select public._setup_record_table('symptom_thread',  true,  array['*']);
select public._setup_record_table('episode',         true,  array['*']);
select public._setup_record_table('symptom_entry',   true,  null);
select public._setup_record_table('explanation',     true,  null);
select public._setup_record_table('measurement',     true,  null);
select public._setup_record_table('device_line',     true,  array['*']);
select public._setup_record_table('procedure',       true,  null);
select public._setup_record_table('treatment_cycle', true,  array['*']);
select public._setup_record_table('test_result',     true,  null);
select public._setup_record_table('allergy',         true,  array['*']);
select public._setup_record_table('record_link',     true,  null);

commit;
