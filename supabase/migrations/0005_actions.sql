-- =============================================================================================
-- medweb 0005: approved actions for medications, voiding, quick logging, and the read-side
-- timeline. (Patient/access actions are in 0001; check_dose/log_dose in 0004.)
-- SECURITY DEFINER functions check the caller with require_patient_access before anything else and
-- give the same "Record not found." for a missing row and for someone else's row.
-- Idempotent.
-- =============================================================================================
begin;

-- ---------------------------------------------------------------------------------------------
-- Medications
-- ---------------------------------------------------------------------------------------------

-- p_ingredients: [{"name": "Paracetamol", "strength_mg_per_unit": 500, "coding": {...}}, ...]
create or replace function public.add_medication(
  p_patient_id uuid,
  p_name text,
  p_form text,
  p_release_type text,
  p_unit_label text,
  p_ingredients jsonb,
  p_coding jsonb default null,
  p_note text default null,
  p_source text default 'manual',
  p_source_document_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  med_id uuid := gen_random_uuid();
  ing jsonb;
  name_norm text;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  if p_ingredients is null or jsonb_typeof(p_ingredients) <> 'array' or jsonb_array_length(p_ingredients) = 0 then
    raise exception 'A medication needs at least one ingredient with its strength in mg per unit.' using errcode = '22023';
  end if;
  insert into public.medication (id, patient_id, name, coding, form, release_type, unit_label, note,
                                 source, source_document_id, created_by)
  values (med_id, p_patient_id, btrim(p_name), p_coding, p_form, p_release_type, btrim(p_unit_label), p_note,
          coalesce(p_source, 'manual'), p_source_document_id, auth.uid());
  for ing in select * from jsonb_array_elements(p_ingredients) loop
    if jsonb_typeof(ing) <> 'object' or (select count(*) from jsonb_object_keys(ing) k
                                          where k not in ('name', 'strength_mg_per_unit', 'coding')) > 0 then
      raise exception 'Each ingredient is {"name", "strength_mg_per_unit", "coding"?}.' using errcode = '22023';
    end if;
    name_norm := lower(btrim(regexp_replace(ing ->> 'name', '\s+', ' ', 'g')));
    insert into public.medication_ingredient (patient_id, medication_id, ingredient, coding, strength_mg_per_unit,
                                              source, source_document_id, created_by)
    values (p_patient_id, med_id, name_norm, ing -> 'coding', (ing ->> 'strength_mg_per_unit')::numeric,
            coalesce(p_source, 'manual'), p_source_document_id, auth.uid());
  end loop;
  return med_id;
end;
$$;

-- Keys a caller may give for a regimen; anything else is an error rather than silently ignored.
create or replace function public._regimen_keys_check(p jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  bad text;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Regimen fields must be a JSON object.' using errcode = '22023';
  end if;
  select string_agg(k, ', ') into bad from jsonb_object_keys(p) k
   where k not in ('kind', 'schedule_times', 'units_per_dose', 'as_needed_reason', 'min_interval_minutes',
                   'counts_toward_ingredient_total', 'exclusion_authorised_by', 'exclusion_reason',
                   'rule_prescriber', 'rule_date', 'rule_text', 'started_on', 'note', 'source', 'source_document_id');
  if bad is not null then
    raise exception 'Unknown or server-owned regimen field(s): %', bad using errcode = '22023';
  end if;
end;
$$;

-- Fills the server-owned columns of a regimen row and inserts it.
create or replace function public._regimen_insert(rec public.regimen)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  rec.counts_toward_ingredient_total := coalesce(rec.counts_toward_ingredient_total, true);
  if rec.counts_toward_ingredient_total then
    rec.exclusion_authorised_by := null;
    rec.exclusion_reason := null;
  end if;
  rec.source := coalesce(rec.source, 'manual');
  rec.status := 'active';
  rec.stopped_at := null;
  rec.stop_reason := null;
  rec.superseded_by_id := null;
  rec.created_by := auth.uid();
  rec.created_at := now();
  rec.voided_at := null;
  rec.voided_by := null;
  rec.void_reason := null;
  insert into public.regimen select (rec).*;
  return rec.id;
end;
$$;

-- p_regimen: {"kind": "as_needed", "as_needed_reason": "pain", "units_per_dose": 2,
--             "min_interval_minutes": 240, "rule_prescriber": "Dr X", "rule_date": "2026-03-03", ...}
create or replace function public.start_regimen(p_medication_id uuid, p_regimen jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  m public.medication;
  rec public.regimen;
begin
  select * into m from public.medication where id = p_medication_id;
  perform public.require_patient_access(m.patient_id, 'carer');
  if m.voided_at is not null then
    raise exception 'This medication was voided.' using errcode = '22023';
  end if;
  perform public._regimen_keys_check(p_regimen);
  rec := jsonb_populate_record(null::public.regimen, p_regimen);
  rec.id := gen_random_uuid();
  rec.lineage_id := rec.id;
  rec.patient_id := m.patient_id;
  rec.medication_id := m.id;
  rec.supersedes_id := null;
  perform public._lock_patient_doses(m.patient_id);
  return public._regimen_insert(rec);
end;
$$;

-- A change never edits: the old row is stopped and points at the new one, which keeps the
-- product and the lineage (so the minimum interval and regimen limits carry over).
create or replace function public.change_regimen(p_regimen_id uuid, p_changes jsonb, p_reason text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  old public.regimen;
  rec public.regimen;
  new_id uuid;
begin
  select * into old from public.regimen where id = p_regimen_id;
  perform public.require_patient_access(old.patient_id, 'carer');
  perform public._regimen_keys_check(p_changes);
  perform public._lock_patient_doses(old.patient_id);
  select * into old from public.regimen where id = p_regimen_id;
  if old.voided_at is not null or old.status <> 'active' then
    raise exception 'Only an active regimen can be changed.' using errcode = '22023';
  end if;
  rec := jsonb_populate_record(old, p_changes);
  rec.id := gen_random_uuid();
  rec.lineage_id := old.lineage_id;
  rec.patient_id := old.patient_id;
  rec.medication_id := old.medication_id;
  rec.supersedes_id := old.id;
  new_id := public._regimen_insert(rec);
  update public.regimen
     set status = 'stopped', stopped_at = now(), stop_reason = coalesce(nullif(btrim(p_reason), ''), 'changed'),
         superseded_by_id = new_id
   where id = old.id;
  return new_id;
end;
$$;

create or replace function public.stop_regimen(p_regimen_id uuid, p_reason text default null, p_stopped_at timestamptz default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.regimen;
  at_ts timestamptz := coalesce(p_stopped_at, now());
begin
  select * into r from public.regimen where id = p_regimen_id;
  perform public.require_patient_access(r.patient_id, 'carer');
  perform public._lock_patient_doses(r.patient_id);
  if r.voided_at is not null or r.status <> 'active' then
    raise exception 'Only an active regimen can be stopped.' using errcode = '22023';
  end if;
  if at_ts > now() + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time.' using errcode = 'MW001';
  end if;
  update public.regimen set status = 'stopped', stopped_at = at_ts, stop_reason = nullif(btrim(p_reason), '')
   where id = r.id;
end;
$$;

-- Records a limit the person's doctor (or a pack label) gave. Supersedes the active limit with the
-- same scope, target (ingredient, or the regimen's product), window, unit and ingredient; limits
-- with other windows stay in force.
create or replace function public.set_dose_limit(
  p_patient_id uuid,
  p_scope text,
  p_window_hours int,
  p_max_amount numeric,
  p_unit text,
  p_ingredient text default null,
  p_regimen_id uuid default null,
  p_source_prescriber text default null,
  p_source_date date default null,
  p_source_text text default null,
  p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  ing text := lower(btrim(regexp_replace(p_ingredient, '\s+', ' ', 'g')));
  r public.regimen;
  new_id uuid := gen_random_uuid();
  old_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  if p_scope = 'regimen' then
    select * into r from public.regimen where id = p_regimen_id and patient_id = p_patient_id;
    if not found then
      raise exception 'Record not found.' using errcode = 'P0002';
    end if;
    if p_unit = 'mg' then
      if ing is null then
        -- Single-ingredient product: the mg are that ingredient's.
        select min(mi.ingredient) into ing from public.medication_ingredient mi
         where mi.medication_id = r.medication_id and mi.voided_at is null
        having count(*) = 1;
        if ing is null then
          raise exception 'This product has several ingredients: say which one the mg limit counts.' using errcode = '22023';
        end if;
      elsif not exists (select 1 from public.medication_ingredient mi
                         where mi.medication_id = r.medication_id and mi.ingredient = ing and mi.voided_at is null) then
        raise exception '% is not an ingredient of this product.', ing using errcode = '22023';
      end if;
    end if;
  end if;

  perform public._lock_patient_doses(p_patient_id);
  select l.id into old_id
    from public.dose_limit l
    left join public.regimen lr on lr.id = l.regimen_id
   where l.patient_id = p_patient_id and l.scope = p_scope and l.window_hours = p_window_hours
     and l.unit = p_unit and l.ingredient is not distinct from ing
     and l.superseded_by_id is null and l.voided_at is null
     and (p_scope = 'ingredient' or lr.medication_id = r.medication_id)  -- regimen limits are per product
   for update of l;

  insert into public.dose_limit (id, patient_id, scope, ingredient, regimen_id, window_hours, max_amount, unit,
                                 source_prescriber, source_date, source_text, note, created_by)
  values (new_id, p_patient_id, p_scope, ing, case when p_scope = 'regimen' then p_regimen_id end,
          p_window_hours, p_max_amount, p_unit, p_source_prescriber, p_source_date, p_source_text, p_note, auth.uid());
  if old_id is not null then
    update public.dose_limit set superseded_by_id = new_id, superseded_at = now() where id = old_id;
  end if;
  return new_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Voiding: the only way a record leaves the picture. Carer or owner, reason required.
-- medication_ingredient is not voidable on its own: void the whole medication instead.
-- ---------------------------------------------------------------------------------------------
create or replace function public.void_record(p_table text, p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
  va timestamptz;
begin
  if p_table is null or p_table not in (
      'document', 'practitioner', 'hospital_stay', 'encounter', 'condition', 'symptom_thread', 'episode',
      'symptom_entry', 'explanation', 'measurement', 'device_line', 'procedure', 'treatment_cycle',
      'test_result', 'allergy', 'record_link', 'medication', 'regimen', 'dose_limit', 'dose_event') then
    raise exception 'Records of type % cannot be voided.', p_table using errcode = '22023';
  end if;
  execute format('select patient_id from public.%I where id = $1', p_table) into pid using p_id;
  perform public.require_patient_access(pid, 'carer');
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'A reason is required to void a record.' using errcode = '22023';
  end if;
  if p_table in ('medication', 'regimen', 'dose_limit', 'dose_event') then
    perform public._lock_patient_doses(pid);
  end if;
  execute format('select voided_at from public.%I where id = $1 for update', p_table) into va using p_id;
  if va is not null then
    raise exception 'This record is already voided.' using errcode = '22023';
  end if;
  execute format('update public.%I set voided_at = now(), voided_by = $2, void_reason = $3 where id = $1', p_table)
    using p_id, auth.uid(), btrim(p_reason);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Quick logging (SECURITY INVOKER: row-level security and the API guards apply as usual).
-- ---------------------------------------------------------------------------------------------
create or replace function public.log_symptom_entry(
  p_thread_id uuid,
  p_severity int default null,
  p_recorded_at timestamptz default null,
  p_character text default null,
  p_better_with text default null,
  p_worse_with text default null,
  p_note text default null,
  p_episode_id uuid default null,
  p_encounter_id uuid default null,
  p_source text default 'manual')
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  pid uuid;
  new_id uuid;
  at_ts timestamptz := coalesce(p_recorded_at, now());
begin
  select th.patient_id into pid from public.symptom_thread th where th.id = p_thread_id;
  perform public.require_patient_access(pid, 'carer');
  if at_ts > now() + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time.' using errcode = 'MW001';
  end if;
  insert into public.symptom_entry (patient_id, thread_id, recorded_at, severity, character, better_with, worse_with,
                                    note, episode_id, encounter_id, source)
  values (pid, p_thread_id, at_ts, p_severity, p_character, p_better_with, p_worse_with,
          p_note, p_episode_id, p_encounter_id, coalesce(p_source, 'manual'))
  returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.log_measurement(
  p_patient_id uuid,
  p_kind text,
  p_value numeric,
  p_unit text,
  p_measured_at timestamptz default null,
  p_note text default null,
  p_episode_id uuid default null,
  p_encounter_id uuid default null,
  p_coding jsonb default null,
  p_source text default 'manual')
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  new_id uuid;
  at_ts timestamptz := coalesce(p_measured_at, now());
begin
  perform public.require_patient_access(p_patient_id, 'carer');
  if at_ts > now() + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time.' using errcode = 'MW001';
  end if;
  insert into public.measurement (patient_id, kind, coding, value, unit, measured_at, episode_id, encounter_id, note, source)
  values (p_patient_id, lower(btrim(p_kind)), p_coding, p_value, btrim(p_unit), at_ts, p_episode_id, p_encounter_id,
          p_note, coalesce(p_source, 'manual'))
  returning id into new_id;
  return new_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Read side. record_index: one row per record of every type, with the instant it belongs at on
-- the timeline. security_invoker, so the base tables' row-level security applies to the caller.
-- Date-only fields are placed at local midnight in the patient's time zone.
-- record_link is a relation, not a record, and is not listed; it is used by thread_story.
-- ---------------------------------------------------------------------------------------------
create or replace view public.record_index with (security_invoker = true) as
with p as (select id, time_zone from public.patient)
select x.patient_id, x.kind, x.id, x.at, x.voided_at,
       x.s - array['patient_id', 'created_by', 'voided_at', 'voided_by', 'void_reason'] as summary
  from (
    select t.patient_id, 'encounter'::text as kind, t.id, t.occurred_at as at, t.voided_at, to_jsonb(t) as s from public.encounter t
    union all
    select t.patient_id, 'hospital_stay', t.id, t.admitted_at, t.voided_at, to_jsonb(t) from public.hospital_stay t
    union all
    select t.patient_id, 'condition', t.id, coalesce(t.onset_date::timestamp at time zone p.time_zone, t.created_at), t.voided_at, to_jsonb(t)
      from public.condition t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'symptom_thread', t.id, coalesce(t.onset_at, t.created_at), t.voided_at, to_jsonb(t) from public.symptom_thread t
    union all
    select t.patient_id, 'symptom_entry', t.id, t.recorded_at, t.voided_at, to_jsonb(t) from public.symptom_entry t
    union all
    select t.patient_id, 'episode', t.id, t.started_at, t.voided_at, to_jsonb(t) from public.episode t
    union all
    select t.patient_id, 'explanation', t.id, t.stated_on::timestamp at time zone p.time_zone, t.voided_at, to_jsonb(t)
      from public.explanation t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'measurement', t.id, t.measured_at, t.voided_at, to_jsonb(t) from public.measurement t
    union all
    select t.patient_id, 'procedure', t.id, t.performed_at, t.voided_at, to_jsonb(t) from public.procedure t
    union all
    select t.patient_id, 'treatment_cycle', t.id, t.start_date::timestamp at time zone p.time_zone, t.voided_at, to_jsonb(t)
      from public.treatment_cycle t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'test_result', t.id, t.resulted_at, t.voided_at, to_jsonb(t) from public.test_result t
    union all
    select t.patient_id, 'device_line', t.id, coalesce(t.inserted_at, t.created_at), t.voided_at, to_jsonb(t) from public.device_line t
    union all
    select t.patient_id, 'allergy', t.id, coalesce(t.noted_on::timestamp at time zone p.time_zone, t.created_at), t.voided_at, to_jsonb(t)
      from public.allergy t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'document', t.id, coalesce(t.document_date::timestamp at time zone p.time_zone, t.created_at), t.voided_at, to_jsonb(t)
      from public.document t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'practitioner', t.id, t.created_at, t.voided_at, to_jsonb(t) from public.practitioner t
    union all
    select t.patient_id, 'medication', t.id, t.created_at, t.voided_at,
           to_jsonb(t) || jsonb_build_object('ingredients',
             (select coalesce(jsonb_agg(jsonb_build_object('ingredient', mi.ingredient, 'strength_mg_per_unit', mi.strength_mg_per_unit)
                                        order by mi.ingredient), '[]'::jsonb)
                from public.medication_ingredient mi where mi.medication_id = t.id and mi.voided_at is null))
      from public.medication t
    union all
    select t.patient_id, 'regimen', t.id, coalesce(t.started_on::timestamp at time zone p.time_zone, t.created_at), t.voided_at, to_jsonb(t)
      from public.regimen t join p on p.id = t.patient_id
    union all
    select t.patient_id, 'dose_limit', t.id, t.created_at, t.voided_at, to_jsonb(t) from public.dose_limit t
    union all
    select t.patient_id, 'dose_event', t.id, t.taken_at, t.voided_at, to_jsonb(t) from public.dose_event t
  ) x;

revoke all on public.record_index from public, anon, authenticated;
grant select on public.record_index to authenticated;

-- Every non-voided record of a patient in [p_from, p_to), in time order. Nulls mean unbounded.
create or replace function public.patient_timeline(p_patient_id uuid, p_from timestamptz default null, p_to timestamptz default null)
returns table (at timestamptz, kind text, id uuid, summary jsonb)
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  perform public.require_patient_access(p_patient_id, 'viewer');
  return query
    select ri.at, ri.kind, ri.id, ri.summary
      from public.record_index ri
     where ri.patient_id = p_patient_id and ri.voided_at is null
       and (p_from is null or ri.at >= p_from) and (p_to is null or ri.at < p_to)
     order by ri.at, ri.kind, ri.id;
end;
$$;

-- A symptom thread with its entries, episodes and explanations, the records those point at
-- directly (encounters, hospital stays, measurements during an episode, the condition), and any
-- record joined to them through record_link, in time order. Non-voided only.
create or replace function public.thread_story(p_thread_id uuid)
returns table (at timestamptz, kind text, id uuid, summary jsonb)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  pid uuid;
begin
  select th.patient_id into pid from public.symptom_thread th where th.id = p_thread_id;
  perform public.require_patient_access(pid, 'viewer');
  return query
    with members as (
      select 'symptom_thread'::text as k, p_thread_id as rid
      union all select 'symptom_entry', e.id from public.symptom_entry e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'episode', e.id from public.episode e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'explanation', e.id from public.explanation e where e.thread_id = p_thread_id and e.voided_at is null
    ), direct as (
      select 'condition'::text as k, th.condition_id as rid from public.symptom_thread th where th.id = p_thread_id
      union all select 'encounter', e.encounter_id from public.symptom_entry e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'encounter', e.encounter_id from public.explanation e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'practitioner', e.practitioner_id from public.explanation e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'hospital_stay', e.hospital_stay_id from public.episode e where e.thread_id = p_thread_id and e.voided_at is null
      union all select 'measurement', m.id from public.measurement m
                  join public.episode e on e.id = m.episode_id where e.thread_id = p_thread_id and e.voided_at is null
    ), linked as (
      select l.to_table as k, l.to_id as rid from public.record_link l
        join members m on l.from_table = m.k and l.from_id = m.rid
       where l.voided_at is null and l.patient_id = pid
      union all
      select l.from_table, l.from_id from public.record_link l
        join members m on l.to_table = m.k and l.to_id = m.rid
       where l.voided_at is null and l.patient_id = pid
    ), wanted as (
      select k, rid from members union select k, rid from direct where rid is not null union select k, rid from linked
    )
    select ri.at, ri.kind, ri.id, ri.summary
      from public.record_index ri
      join wanted w on w.k = ri.kind and w.rid = ri.id
     where ri.patient_id = pid and ri.voided_at is null
     order by ri.at, ri.kind, ri.id;
end;
$$;

commit;
