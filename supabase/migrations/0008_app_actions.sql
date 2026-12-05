-- =============================================================================================
-- medweb 0008: what the mobile app needs.
--   1. Scheduled slot on dose_event: which scheduled time (local date + regimen wall-clock time) a
--      dose answers. Set only through log_dose (two new optional parameters); at most one
--      non-voided event per regimen chain per slot. No effect on the dose check.
--   2. Approved actions for writes the app did with direct inserts: create_symptom_thread,
--      add_explanation (practitioner by id or by name, found or created), start_episode,
--      end_episode, link_records, unlink_records, and add_encounter / add_procedure /
--      add_treatment_cycle / add_hospital_stay / add_test_result, each with an optional
--      p_symptom_thread_id that links the new record to a thread in the same transaction.
--   3. load_dose_inputs: everything the on-device dose engine needs for a patient, in its input shape.
-- All new write actions are SECURITY DEFINER, check the caller first (carer or owner), set
-- created_by themselves, and rely on composite foreign keys so ids from another patient fail like
-- ids that do not exist.
-- Idempotent. Ends with the authoritative function privilege sweep.
-- =============================================================================================
begin;

-- ---------------------------------------------------------------------------------------------
-- 1. Scheduled slot
-- ---------------------------------------------------------------------------------------------
alter table public.dose_event
  add column if not exists scheduled_local_date date,
  add column if not exists scheduled_time time,
  -- The regimen chain (regimen.lineage_id) the slot belongs to; set with the slot.
  add column if not exists slot_chain_id uuid;
alter table public.dose_event drop constraint if exists dose_event_slot_chk;
alter table public.dose_event add constraint dose_event_slot_chk check (
  (scheduled_local_date is null and scheduled_time is null and slot_chain_id is null)
  or (scheduled_local_date is not null and scheduled_time is not null and slot_chain_id is not null));
-- One non-voided taken/skipped event per chain per slot. Voiding frees the slot.
create unique index if not exists dose_event_slot_uq
  on public.dose_event (slot_chain_id, scheduled_local_date, scheduled_time)
  where voided_at is null and slot_chain_id is not null;

-- log_dose gains p_scheduled_date and p_scheduled_time (optional). Every earlier parameter keeps its
-- name, position and default, so existing calls work unchanged. The old signature is dropped so
-- that calls by name are not ambiguous between two overloads.
drop function if exists public.log_dose(uuid, numeric, timestamptz, text, text, text, boolean, text, uuid);
create or replace function public.log_dose(
  p_regimen_id uuid,
  p_units numeric,
  p_taken_at timestamptz default null,
  p_time_zone text default null,
  p_status text default 'taken',
  p_note text default null,
  p_acknowledge_over_limit boolean default false,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_scheduled_date date default null,
  p_scheduled_time time default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.regimen;
  tz text;
  t timestamptz := coalesce(p_taken_at, now());
  res jsonb;
  within boolean;
  new_id uuid := gen_random_uuid();
  slot_at timestamptz;
begin
  -- The lock below only prevents a race if each statement sees what committed before it.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'log_dose must run at READ COMMITTED isolation.' using errcode = '25001';
  end if;
  select * into r from public.regimen where id = p_regimen_id;
  perform public.require_patient_access(r.patient_id, 'carer');

  -- Two carers logging at once for one patient are processed one after the other.
  perform public._lock_patient_doses(r.patient_id);
  select * into r from public.regimen where id = p_regimen_id;  -- re-read under the lock

  if r.voided_at is not null then
    raise exception 'This regimen was voided.' using errcode = '22023';
  end if;
  if r.status = 'stopped' and t > r.stopped_at then
    raise exception 'This regimen was stopped at %; doses after that cannot be logged against it.', public._iso(r.stopped_at)
      using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('taken', 'skipped') then
    raise exception 'Status must be taken or skipped.' using errcode = '22023';
  end if;
  if t > now() + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time %.', public._iso(now())
      using errcode = 'MW001';
  end if;
  tz := coalesce(p_time_zone, (select time_zone from public.patient where id = r.patient_id));
  if not coalesce(public.is_valid_time_zone(tz), false) then
    raise exception 'Unknown time zone: %', tz using errcode = '22023';
  end if;

  -- Scheduled slot: both parts or neither; only on a scheduled regimen, at one of its times, and
  -- within 24 hours of the dose (in the zone the dose is logged in), so a slot far away cannot be
  -- claimed in advance.
  if (p_scheduled_date is null) <> (p_scheduled_time is null) then
    raise exception 'A scheduled slot needs both a local date and a time.' using errcode = '22023';
  end if;
  if p_scheduled_date is not null then
    if r.kind <> 'scheduled' or not (p_scheduled_time = any (r.schedule_times)) then
      raise exception 'slot_not_in_schedule: % is not one of this regimen''s scheduled times.', to_char(p_scheduled_time, 'HH24:MI')
        using errcode = 'MW005';
    end if;
    slot_at := (p_scheduled_date + p_scheduled_time) at time zone tz;
    if abs(extract(epoch from t - slot_at)) > 86400 then
      raise exception 'slot_not_in_schedule: the slot % % is more than 24 hours from the dose time.',
        p_scheduled_date, to_char(p_scheduled_time, 'HH24:MI') using errcode = 'MW005';
    end if;
    if exists (select 1 from public.dose_event e
                where e.slot_chain_id = r.lineage_id and e.scheduled_local_date = p_scheduled_date
                  and e.scheduled_time = p_scheduled_time and e.voided_at is null) then
      raise exception 'slot_already_logged: a dose is already recorded for % %; void it first to replace it.',
        p_scheduled_date, to_char(p_scheduled_time, 'HH24:MI') using errcode = 'MW004';
    end if;
  end if;

  if p_status = 'taken' then
    res := public._dose_check(p_regimen_id, p_units, t, now());
    within := (res ->> 'within_recorded_limits')::boolean;
    if not within and not coalesce(p_acknowledge_over_limit, false) then
      raise exception 'This dose is outside the recorded limits; logging it needs an explicit acknowledgement.'
        using errcode = 'MW002', detail = res::text;
    end if;
  elsif p_units is null or p_units <= 0 then
    raise exception 'Units must be a positive number.' using errcode = '22023';
  end if;

  insert into public.dose_event (id, patient_id, regimen_id, taken_at, time_zone, units, status, logged_by, note,
                                 check_result, acknowledged_over_limit, source, source_document_id, created_by,
                                 scheduled_local_date, scheduled_time, slot_chain_id)
  values (new_id, r.patient_id, r.id, t, tz, p_units, p_status, auth.uid(), p_note,
          res, p_status = 'taken' and not within, coalesce(p_source, 'manual'), p_source_document_id, auth.uid(),
          p_scheduled_date, p_scheduled_time, case when p_scheduled_date is not null then r.lineage_id end);

  return jsonb_build_object('dose_event_id', new_id, 'check', res);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Approved actions for records
-- ---------------------------------------------------------------------------------------------

-- Practitioner by id (must be this patient's) or by name (case-insensitive match among this
-- patient's non-voided practitioners, else created). Not both. Null when neither is given.
create or replace function public._practitioner_for(p_patient_id uuid, p_practitioner_id uuid, p_name text)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  pr uuid;
begin
  if p_practitioner_id is not null and p_name is not null then
    raise exception 'Give a practitioner id or a name, not both.' using errcode = '22023';
  end if;
  if p_practitioner_id is not null then
    select id into pr from public.practitioner where id = p_practitioner_id and patient_id = p_patient_id;
    if pr is null then
      raise exception 'Record not found.' using errcode = 'P0002';
    end if;
    return pr;
  end if;
  if p_name is null or length(btrim(p_name)) = 0 then
    return null;
  end if;
  select id into pr from public.practitioner
   where patient_id = p_patient_id and voided_at is null and lower(btrim(name)) = lower(btrim(p_name))
   order by created_at, id limit 1;
  if pr is null then
    insert into public.practitioner (patient_id, name, created_by) values (p_patient_id, btrim(p_name), auth.uid())
    returning id into pr;
  end if;
  return pr;
end;
$$;

-- Links a new record to a symptom thread of the same patient (used by the add_* actions).
create or replace function public._link_to_thread(p_patient_id uuid, p_table text, p_id uuid, p_thread_id uuid, p_relation text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_thread_id is null then
    return;
  end if;
  if not exists (select 1 from public.symptom_thread where id = p_thread_id and patient_id = p_patient_id) then
    raise exception 'Record not found.' using errcode = 'P0002';
  end if;
  insert into public.record_link (patient_id, from_table, from_id, to_table, to_id, relation, created_by)
  values (p_patient_id, p_table, p_id, 'symptom_thread', p_thread_id, coalesce(p_relation, 'related'), auth.uid());
end;
$$;

create or replace function public._not_future(ts timestamptz)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if ts > now() + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time.' using errcode = 'MW001';
  end if;
end;
$$;

create or replace function public.create_symptom_thread(
  p_patient_id uuid,
  p_title text,
  p_body_site text default null,
  p_onset_at timestamptz default null,
  p_coding jsonb default null,
  p_condition_id uuid default null,
  p_note text default null,
  p_cause_known boolean default false,
  p_source text default 'manual',
  p_source_document_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  perform public._not_future(p_onset_at);
  insert into public.symptom_thread (patient_id, title, body_site, onset_at, coding, condition_id, note, cause_known,
                                     source, source_document_id, created_by)
  values (p_patient_id, btrim(p_title), p_body_site, p_onset_at, p_coding, p_condition_id, p_note, coalesce(p_cause_known, false),
          coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

-- What a doctor said a thread might be due to. Never edits: a changed view is a new explanation
-- with p_supersedes_id. p_stated_on defaults to today in the patient's time zone.
create or replace function public.add_explanation(
  p_thread_id uuid,
  p_text text,
  p_status text default 'proposed',
  p_stated_on date default null,
  p_practitioner_id uuid default null,
  p_practitioner_name text default null,
  p_supersedes_id uuid default null,
  p_encounter_id uuid default null,
  p_coding jsonb default null,
  p_source text default 'manual',
  p_source_document_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
  tz text;
  new_id uuid;
begin
  select th.patient_id into pid from public.symptom_thread th where th.id = p_thread_id;
  perform public.require_patient_access(pid, 'carer');
  select time_zone into tz from public.patient where id = pid;
  if p_stated_on is not null and p_stated_on > (now() at time zone tz)::date then
    raise exception 'future_dated: the date is after today.' using errcode = 'MW001';
  end if;
  insert into public.explanation (patient_id, thread_id, text, coding, practitioner_id, stated_on, status, supersedes_id,
                                  encounter_id, source, source_document_id, created_by)
  values (pid, p_thread_id, btrim(p_text), p_coding, public._practitioner_for(pid, p_practitioner_id, p_practitioner_name),
          coalesce(p_stated_on, (now() at time zone tz)::date), coalesce(p_status, 'proposed'), p_supersedes_id,
          p_encounter_id, coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.start_episode(
  p_thread_id uuid,
  p_started_at timestamptz default null,
  p_note text default null,
  p_hospital_stay_id uuid default null,
  p_source text default 'manual')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
  new_id uuid;
begin
  select th.patient_id into pid from public.symptom_thread th where th.id = p_thread_id;
  perform public.require_patient_access(pid, 'carer');
  perform public._not_future(p_started_at);
  insert into public.episode (patient_id, thread_id, started_at, note, hospital_stay_id, source, created_by)
  values (pid, p_thread_id, coalesce(p_started_at, now()), p_note, p_hospital_stay_id, coalesce(p_source, 'manual'), auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

-- Ends an open episode. Peak and "what was done" are optional; given values replace empty ones only.
create or replace function public.end_episode(
  p_episode_id uuid,
  p_ended_at timestamptz default null,
  p_peak_value numeric default null,
  p_peak_unit text default null,
  p_what_was_done text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ep public.episode;
  at_ts timestamptz := coalesce(p_ended_at, now());
begin
  select * into ep from public.episode where id = p_episode_id;
  perform public.require_patient_access(ep.patient_id, 'carer');
  perform public._not_future(at_ts);
  select * into ep from public.episode where id = p_episode_id for update;
  if ep.voided_at is not null or ep.ended_at is not null then
    raise exception 'Only an open episode can be ended.' using errcode = '22023';
  end if;
  if at_ts < ep.started_at then
    raise exception 'An episode cannot end before it started (%).', public._iso(ep.started_at) using errcode = '22023';
  end if;
  update public.episode
     set ended_at = at_ts,
         peak_value = coalesce(p_peak_value, peak_value),
         peak_unit = coalesce(p_peak_unit, peak_unit),
         what_was_done = coalesce(p_what_was_done, what_was_done)
   where id = ep.id;
end;
$$;

-- Links two records of the same patient. The patient is the from-record's.
create or replace function public.link_records(
  p_from_table text,
  p_from_id uuid,
  p_to_table text,
  p_to_id uuid,
  p_relation text default 'related',
  p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
  new_id uuid;
begin
  if p_from_table is null or p_to_table is null
     or not (p_from_table = any (public.record_link_tables())) or not (p_to_table = any (public.record_link_tables())) then
    raise exception 'Records of that type cannot be linked.' using errcode = '22023';
  end if;
  execute format('select patient_id from public.%I where id = $1', p_from_table) into pid using p_from_id;
  perform public.require_patient_access(pid, 'carer');
  insert into public.record_link (patient_id, from_table, from_id, to_table, to_id, relation, note, created_by)
  values (pid, p_from_table, p_from_id, p_to_table, p_to_id, coalesce(p_relation, 'related'), p_note, auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

-- Unlinking voids the link (history kept).
create or replace function public.unlink_records(p_link_id uuid, p_reason text default 'unlinked')
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.void_record('record_link', p_link_id, coalesce(nullif(btrim(p_reason), ''), 'unlinked'));
end;
$$;

create or replace function public.add_encounter(
  p_patient_id uuid,
  p_occurred_at timestamptz,
  p_kind text default 'clinic_visit',
  p_reason text default null,
  p_doctor_said text default null,
  p_practitioner_id uuid default null,
  p_practitioner_name text default null,
  p_hospital_stay_id uuid default null,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_symptom_thread_id uuid default null,
  p_link_relation text default 'related')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  insert into public.encounter (patient_id, occurred_at, kind, reason, doctor_said, practitioner_id, hospital_stay_id,
                                coding, note, source, source_document_id, created_by)
  values (p_patient_id, p_occurred_at, coalesce(p_kind, 'clinic_visit'), p_reason, p_doctor_said,
          public._practitioner_for(p_patient_id, p_practitioner_id, p_practitioner_name), p_hospital_stay_id,
          p_coding, p_note, coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  perform public._link_to_thread(p_patient_id, 'encounter', new_id, p_symptom_thread_id, p_link_relation);
  return new_id;
end;
$$;

create or replace function public.add_procedure(
  p_patient_id uuid,
  p_kind text,
  p_performed_at timestamptz,
  p_body_site text default null,
  p_side text default null,
  p_amount numeric default null,
  p_amount_unit text default null,
  p_findings text default null,
  p_practitioner_id uuid default null,
  p_practitioner_name text default null,
  p_encounter_id uuid default null,
  p_hospital_stay_id uuid default null,
  p_device_line_id uuid default null,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_symptom_thread_id uuid default null,
  p_link_relation text default 'related')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  insert into public.procedure (patient_id, kind, performed_at, body_site, side, amount, amount_unit, findings,
                                practitioner_id, encounter_id, hospital_stay_id, device_line_id, coding, note,
                                source, source_document_id, created_by)
  values (p_patient_id, btrim(p_kind), p_performed_at, p_body_site, p_side, p_amount, p_amount_unit, p_findings,
          public._practitioner_for(p_patient_id, p_practitioner_id, p_practitioner_name), p_encounter_id,
          p_hospital_stay_id, p_device_line_id, p_coding, p_note, coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  perform public._link_to_thread(p_patient_id, 'procedure', new_id, p_symptom_thread_id, p_link_relation);
  return new_id;
end;
$$;

create or replace function public.add_treatment_cycle(
  p_patient_id uuid,
  p_protocol_name text,
  p_start_date date,
  p_cycle_number int default null,
  p_end_date date default null,
  p_drugs_text text default null,
  p_drugs jsonb default null,
  p_condition_id uuid default null,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_symptom_thread_id uuid default null,
  p_link_relation text default 'related')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  insert into public.treatment_cycle (patient_id, protocol_name, start_date, cycle_number, end_date, drugs_text, drugs,
                                      condition_id, coding, note, source, source_document_id, created_by)
  values (p_patient_id, btrim(p_protocol_name), p_start_date, p_cycle_number, p_end_date, p_drugs_text, p_drugs,
          p_condition_id, p_coding, p_note, coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  perform public._link_to_thread(p_patient_id, 'treatment_cycle', new_id, p_symptom_thread_id, p_link_relation);
  return new_id;
end;
$$;

create or replace function public.add_hospital_stay(
  p_patient_id uuid,
  p_admitted_at timestamptz,
  p_discharged_at timestamptz default null,
  p_facility text default null,
  p_ward text default null,
  p_reason text default null,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_symptom_thread_id uuid default null,
  p_link_relation text default 'related')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  insert into public.hospital_stay (patient_id, admitted_at, discharged_at, facility, ward, reason, coding, note,
                                    source, source_document_id, created_by)
  values (p_patient_id, p_admitted_at, p_discharged_at, p_facility, p_ward, p_reason, p_coding, p_note,
          coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  perform public._link_to_thread(p_patient_id, 'hospital_stay', new_id, p_symptom_thread_id, p_link_relation);
  return new_id;
end;
$$;

create or replace function public.add_test_result(
  p_patient_id uuid,
  p_name text,
  p_resulted_at timestamptz,
  p_value_numeric numeric default null,
  p_value_text text default null,
  p_unit text default null,
  p_reference_range text default null,
  p_encounter_id uuid default null,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null,
  p_symptom_thread_id uuid default null,
  p_link_relation text default 'related')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  perform public._not_future(p_resulted_at);
  insert into public.test_result (patient_id, name, resulted_at, value_numeric, value_text, unit, reference_range,
                                  encounter_id, coding, note, source, source_document_id, created_by)
  values (p_patient_id, btrim(p_name), p_resulted_at, p_value_numeric, p_value_text, p_unit, p_reference_range,
          p_encounter_id, p_coding, p_note, coalesce(p_source, 'manual'), p_source_document_id, auth.uid())
  returning id into new_id;
  perform public._link_to_thread(p_patient_id, 'test_result', new_id, p_symptom_thread_id, p_link_relation);
  return new_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. load_dose_inputs: the dose engine's CheckInput (packages/dose-engine/src/types.ts) without
-- "proposed", for one patient. Any role on the patient.
--   products: every product version (voided ones too: their doses still count), with
--             ingredients; product_lineage_id (versions share it) as in vectors/README.md, and
--             extra fields supersedes_id, superseded_by_id, voided.
--   regimens: every regimen row (active, stopped, superseded, voided); lineage_id (rows of one
--             chain share it) as in vectors/README.md, and extra fields supersedes_id,
--             superseded_by_id, status, stopped_at, voided.
--   limits:   the limits in force (not voided, not superseded).
--   events:   non-voided dose events (taken and skipped) with taken_at >= events_since; extra field
--             scheduled_slot {date, time} or null.
-- p_events_since defaults to now minus the longest window and minimum interval in force, plus a
-- day: enough for every rule at the current time and up to a day of back-dating.
-- ---------------------------------------------------------------------------------------------
create or replace function public.load_dose_inputs(p_patient_id uuid, p_events_since timestamptz default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  since timestamptz;
  src jsonb;
begin
  perform public.require_patient_access(p_patient_id, 'viewer');
  since := coalesce(p_events_since,
    now() - make_interval(hours => coalesce((select max(l.window_hours) from public.dose_limit l
                                               where l.patient_id = p_patient_id and l.voided_at is null
                                                 and l.superseded_by_id is null), 0) + 24)
          - make_interval(mins => coalesce((select max(r.min_interval_minutes) from public.regimen r
                                              where r.patient_id = p_patient_id), 0)));
  return jsonb_build_object(
    'now', public._iso(now()),
    'events_since', public._iso(since),
    'products', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', m.id, 'name', m.name, 'form', m.form, 'release', m.release_type, 'unit', m.unit_label,
               'ingredients', (select coalesce(jsonb_agg(jsonb_build_object('ingredient', mi.ingredient,
                                                         'mg_per_unit', public._num(mi.strength_mg_per_unit))
                                                         order by mi.ingredient), '[]'::jsonb)
                                 from public.medication_ingredient mi where mi.medication_id = m.id and mi.voided_at is null),
               'product_lineage_id', m.product_lineage_id, 'supersedes_id', m.supersedes_id,
               'superseded_by_id', m.superseded_by_id, 'voided', m.voided_at is not null)
             order by m.created_at, m.id), '[]'::jsonb)
        from public.medication m where m.patient_id = p_patient_id),
    'regimens', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', r.id, 'product_id', r.medication_id, 'kind', r.kind,
               'schedule_times', case when r.schedule_times is null then null else
                 (select jsonb_agg(to_char(x, 'HH24:MI') order by x) from unnest(r.schedule_times) x) end,
               'as_needed_reason', r.as_needed_reason,
               'units_per_dose', public._num(r.units_per_dose),
               'min_interval_minutes', r.min_interval_minutes,
               'counts_toward_ingredient_total', r.counts_toward_ingredient_total,
               'exclusion', case when r.counts_toward_ingredient_total then null else
                 jsonb_build_object('authorised_by', r.exclusion_authorised_by, 'reason', r.exclusion_reason) end,
               'source', jsonb_build_object('prescriber', r.rule_prescriber, 'date', to_char(r.rule_date, 'YYYY-MM-DD'),
                                            'note', r.rule_text),
               'lineage_id', r.lineage_id, 'supersedes_id', r.supersedes_id, 'superseded_by_id', r.superseded_by_id,
               'status', r.status, 'stopped_at', case when r.stopped_at is null then null else public._iso(r.stopped_at) end,
               'voided', r.voided_at is not null)
             order by r.created_at, r.id), '[]'::jsonb)
        from public.regimen r where r.patient_id = p_patient_id),
    'limits', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', l.id, 'scope', l.scope, 'ingredient', l.ingredient, 'regimen_id', l.regimen_id,
               'window_hours', l.window_hours, 'max_amount', public._num(l.max_amount),
               'amount_unit', case when l.unit = 'unit' then 'units' else 'mg' end,
               'source', jsonb_build_object('prescriber', l.source_prescriber, 'date', to_char(l.source_date, 'YYYY-MM-DD'),
                                            'note', l.source_text))
             order by l.id), '[]'::jsonb)
        from public.dose_limit l
       where l.patient_id = p_patient_id and l.voided_at is null and l.superseded_by_id is null),
    'events', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', e.id, 'regimen_id', e.regimen_id, 'taken_at', public._iso(e.taken_at), 'zone', e.time_zone,
               'units', public._num(e.units), 'status', e.status, 'voided', false, 'logged_by', e.logged_by,
               'scheduled_slot', case when e.scheduled_local_date is null then null else
                 jsonb_build_object('date', to_char(e.scheduled_local_date, 'YYYY-MM-DD'),
                                    'time', to_char(e.scheduled_time, 'HH24:MI')) end)
             order by e.taken_at, e.id), '[]'::jsonb)
        from public.dose_event e
       where e.patient_id = p_patient_id and e.voided_at is null and e.taken_at >= since));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Function privilege sweep (supersedes the lists in 0006 and 0007; keep this the last block of the
-- newest migration). tests/security.test.mjs holds the same list.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  f record;
  client_callable constant text[] := array[
    -- approved actions
    'create_patient', 'grant_patient_access', 'revoke_patient_access',
    'create_patient_invite', 'revoke_patient_invite', 'accept_patient_invite',
    'add_medication', 'correct_medication', 'start_regimen', 'change_regimen', 'stop_regimen', 'set_dose_limit',
    'check_dose', 'log_dose', 'load_dose_inputs', 'void_record', 'log_symptom_entry', 'log_measurement',
    'create_symptom_thread', 'add_explanation', 'start_episode', 'end_episode', 'link_records', 'unlink_records',
    'add_encounter', 'add_procedure', 'add_treatment_cycle', 'add_hospital_stay', 'add_test_result',
    'patient_timeline', 'thread_story', 'export_patient_data', 'erase_patient',
    -- helpers that run with the caller's rights (RLS policies, CHECK constraints, invoker actions)
    'has_patient_access', 'shares_patient_with', 'require_patient_access',
    'is_valid_coding', 'is_valid_time_zone', 'record_link_tables'];
begin
  for f in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname = any (client_callable) then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
end;
$$;
revoke all on all tables in schema public from anon;
revoke delete, truncate, trigger, references on all tables in schema public from authenticated;

commit;
