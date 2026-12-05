-- =============================================================================================
-- medweb 0007: consent-based sharing, server-generated ids, automatic profiles, export, erasure,
-- medication corrections, links on the timeline.
--
--   1. Sharing needs the invited person's consent: the owner creates an invite (short random code,
--      expiry, single use); the invited, signed-in user accepts it. Failed attempts are recorded and
--      rate-limited per user. grant_patient_access now only changes the role of someone who already
--      has access (same signature as before).
--   2. Client inserts can no longer choose ids (or any other server-owned column): column-level
--      privileges, so naming such a column in a direct insert is refused.
--   3. A profile row is created for every new auth user (trigger on auth.users).
--   4. export_patient_data: the owner's complete copy, voided rows and audit log included.
--   5. erase_patient: the only hard-delete path (see "Erasure" below).
--   6. correct_medication: a corrected product supersedes the old one; regimens move to it only
--      through change_regimen, which now accepts "medication_id" naming a later version of the
--      same product. Product versions share product_lineage_id, and the dose check treats them as
--      one product (regimen-scope limits, counted doses).
--   7. patient_timeline rows carry the record's links (summary.links).
--
-- Erasure and the delete protection. Every record table, patient, patient_access, patient_invite
-- and audit_log refuses DELETE for every role (triggers _change_guard / _block_change), and
-- TRUNCATE always. The single exception: a DELETE of a row belonging to patient P succeeds only if
-- the current transaction has registered the erasure of P in medweb_private.erasure. That table is
-- in a schema no API role (anon, authenticated, service_role) can use, so only code owned by the
-- database owner can register an erasure, and the only such code is erase_patient(), which checks
-- that the caller is an owner of P and typed P's id as confirmation, deletes everything, removes
-- its registration and leaves a tombstone. The registration names the transaction id, so it can
-- never authorise anything outside that one call.
-- Idempotent. Ends with the function privilege sweep (the authoritative client-callable list).
-- =============================================================================================
begin;

-- ---------------------------------------------------------------------------------------------
-- Private schema: state no API role may read or write.
-- ---------------------------------------------------------------------------------------------
create schema if not exists medweb_private;
revoke all on schema medweb_private from public, anon, authenticated, service_role;

-- Erasures in progress (one row, for the length of one erase_patient call).
create table if not exists medweb_private.erasure (
  patient_id uuid primary key,
  xact_id xid8 not null
);
-- Tombstones: the only trace an erased patient leaves. No health data.
create table if not exists medweb_private.patient_erasure (
  patient_id uuid primary key,
  erased_at timestamptz not null default now(),
  erased_by uuid not null
);
-- Invite-code attempts, for rate limiting.
create table if not exists medweb_private.invite_attempt (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  attempted_at timestamptz not null default now(),
  outcome text not null check (outcome in ('accepted', 'invalid', 'rate_limited', 'already_has_access'))
);
create index if not exists invite_attempt_user_idx on medweb_private.invite_attempt (user_id, attempted_at);
revoke all on all tables in schema medweb_private from public, anon, authenticated, service_role;
alter default privileges in schema medweb_private revoke all on tables from public, anon, authenticated, service_role;

-- True only inside the erase_patient call that registered this patient.
create or replace function public._erasure_active(p_patient_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from medweb_private.erasure e
                  where e.patient_id = p_patient_id and e.xact_id = pg_current_xact_id());
$$;

-- Delete protection, now with the single erasure exception (bodies otherwise as in 0001).
create or replace function public._change_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  allowed text[] := array['voided_at', 'voided_by', 'void_reason'];
  o jsonb;
  n jsonb;
begin
  o := to_jsonb(old);
  if tg_op = 'DELETE' then
    if public._erasure_active(case when tg_table_name = 'patient' then (o ->> 'id')::uuid
                                   else (o ->> 'patient_id')::uuid end) then
      return old;
    end if;
    raise exception 'Health records are never deleted; void the record with a reason instead.' using errcode = '42501';
  end if;
  n := to_jsonb(new);
  if (o ->> 'voided_at') is not null then
    raise exception 'This record was voided and can no longer change.' using errcode = '42501';
  end if;
  if tg_nargs > 0 and tg_argv[0] = '*' then
    return new;
  end if;
  if tg_nargs > 0 then
    allowed := allowed || tg_argv;
  end if;
  if (n - allowed) is distinct from (o - allowed) then
    raise exception '% rows cannot be edited; void the record and add a new one.', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public._block_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and tg_level = 'ROW' and public._erasure_active((to_jsonb(old) ->> 'patient_id')::uuid) then
    return old;
  end if;
  raise exception '% is append-only: % is not allowed.', tg_table_name, lower(tg_op) using errcode = '42501';
end;
$$;

-- Exports are recorded in the audit log.
alter table public.audit_log drop constraint if exists audit_log_action_check;
alter table public.audit_log add constraint audit_log_action_check
  check (action in ('insert', 'update', 'void', 'delete', 'export'));

-- ---------------------------------------------------------------------------------------------
-- 1. Invites
-- ---------------------------------------------------------------------------------------------
create table if not exists public.patient_invite (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  role text not null check (role in ('owner', 'carer', 'viewer')),
  -- sha256 of the code; the code itself is shown once, to the owner who created it.
  code_hash bytea not null unique,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by uuid,
  revoked_at timestamptz,
  revoked_by uuid,
  check (expires_at > created_at),
  check ((used_at is null) = (used_by is null)),
  check ((revoked_at is null) = (revoked_by is null))
);
create index if not exists patient_invite_patient_idx on public.patient_invite (patient_id);

alter table public.patient_access add column if not exists invite_id uuid references public.patient_invite (id);

alter table public.patient_invite enable row level security;
drop policy if exists patient_invite_select on public.patient_invite;
create policy patient_invite_select on public.patient_invite for select to authenticated
  using (public.has_patient_access(patient_id, 'owner'));
revoke all on public.patient_invite from public, anon, authenticated;
-- Owners list their invites; the code hash is not readable by anyone through the API.
grant select (id, patient_id, role, created_by, created_at, expires_at, used_at, used_by, revoked_at, revoked_by)
  on public.patient_invite to authenticated;
revoke all on public.patient_invite from service_role;
grant select (id, patient_id, role, created_by, created_at, expires_at, used_at, used_by, revoked_at, revoked_by)
  on public.patient_invite to service_role;

drop trigger if exists change_guard on public.patient_invite;
create trigger change_guard before update or delete on public.patient_invite
  for each row execute function public._change_guard('used_at', 'used_by', 'revoked_at', 'revoked_by');
drop trigger if exists audit on public.patient_invite;
create trigger audit after insert or update or delete on public.patient_invite
  for each row execute function public._audit();
drop trigger if exists no_truncate on public.patient_invite;
create trigger no_truncate before truncate on public.patient_invite
  for each statement execute function public._block_change();

-- Short random code in Crockford base 32 (no I, L, O, U): 10 characters = 50 random bits, shown
-- as XXXXX-XXXXX. Random bytes come from gen_random_uuid() (a CSPRNG); the version/variant
-- bytes 6 and 8 are skipped, and each byte's low 5 bits index the 32-character alphabet.
create or replace function public._new_invite_code()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  b bytea := uuid_send(gen_random_uuid());
  idx int[] := array[0, 1, 2, 3, 4, 5, 9, 10, 11, 12];
  code text := '';
  i int;
begin
  foreach i in array idx loop
    code := code || substr(alphabet, (get_byte(b, i) % 32) + 1, 1);
  end loop;
  return code;
end;
$$;

-- What a person types back: upper case, separators removed, look-alike letters mapped.
create or replace function public._normalise_invite_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select translate(upper(regexp_replace(coalesce(p_code, ''), '[\s-]', '', 'g')), 'OIL', '011');
$$;

-- Owner only. Returns {"invite_id", "code", "expires_at"}; the code is never retrievable again.
create or replace function public.create_patient_invite(p_patient_id uuid, p_role text, p_expires_in_hours int default 72)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  code text;
  inv_id uuid := gen_random_uuid();
  exp timestamptz;
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  if p_role is null or p_role not in ('owner', 'carer', 'viewer') then
    raise exception 'Role must be owner, carer or viewer.' using errcode = '22023';
  end if;
  if p_expires_in_hours is null or p_expires_in_hours not between 1 and 168 then
    raise exception 'An invite lasts between 1 and 168 hours.' using errcode = '22023';
  end if;
  if (select count(*) from public.patient_invite i
       where i.patient_id = p_patient_id and i.used_at is null and i.revoked_at is null and i.expires_at > now()) >= 20 then
    raise exception 'Too many open invites for this patient; revoke some first.' using errcode = '22023';
  end if;
  exp := now() + make_interval(hours => p_expires_in_hours);
  loop
    code := public._new_invite_code();
    exit when not exists (select 1 from public.patient_invite where code_hash = sha256(convert_to(code, 'UTF8')));
  end loop;
  insert into public.patient_invite (id, patient_id, role, code_hash, created_by, expires_at)
  values (inv_id, p_patient_id, p_role, sha256(convert_to(code, 'UTF8')), auth.uid(), exp);
  return jsonb_build_object('invite_id', inv_id,
                            'code', substr(code, 1, 5) || '-' || substr(code, 6, 5),
                            'expires_at', public._iso(exp));
end;
$$;

create or replace function public.revoke_patient_invite(p_invite_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  inv public.patient_invite;
begin
  select * into inv from public.patient_invite where id = p_invite_id;
  perform public.require_patient_access(inv.patient_id, 'owner');
  if inv.used_at is not null or inv.revoked_at is not null then
    raise exception 'This invite was already used or revoked.' using errcode = '22023';
  end if;
  update public.patient_invite set revoked_at = now(), revoked_by = auth.uid() where id = inv.id;
end;
$$;

-- The invited person, signed in, accepts with the code. Returns a status instead of raising, so
-- that the attempt record commits even when the code is wrong:
--   {"status": "accepted", "patient_id", "role"} | {"status": "already_has_access", "patient_id"}
--   {"status": "invalid"}  (wrong, expired, used or revoked: deliberately indistinguishable)
--   {"status": "rate_limited", "retry_after"}  (5 failed attempts in 15 minutes, or 20 in 24 hours)
create or replace function public.accept_patient_invite(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  inv public.patient_invite;
  fails_15m int;
  fails_24h int;
  oldest timestamptz;
begin
  if uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  -- One attempt at a time per user, so parallel guesses cannot slip past the count.
  perform pg_advisory_xact_lock(hashtextextended('medweb.invite:' || uid::text, 0));
  select count(*) filter (where attempted_at > now() - interval '15 minutes'), count(*)
    into fails_15m, fails_24h
    from medweb_private.invite_attempt
   where user_id = uid and outcome in ('invalid', 'rate_limited') and attempted_at > now() - interval '24 hours';
  if fails_15m >= 5 or fails_24h >= 20 then
    select min(attempted_at) into oldest from medweb_private.invite_attempt
     where user_id = uid and outcome in ('invalid', 'rate_limited')
       and attempted_at > now() - case when fails_24h >= 20 then interval '24 hours' else interval '15 minutes' end;
    insert into medweb_private.invite_attempt (user_id, outcome) values (uid, 'rate_limited');
    return jsonb_build_object('status', 'rate_limited',
      'retry_after', public._iso_up(oldest + case when fails_24h >= 20 then interval '24 hours' else interval '15 minutes' end));
  end if;

  select * into inv from public.patient_invite
   where code_hash = sha256(convert_to(public._normalise_invite_code(p_code), 'UTF8'))
     and used_at is null and revoked_at is null and expires_at > now()
   for update;
  if not found then
    insert into medweb_private.invite_attempt (user_id, outcome) values (uid, 'invalid');
    return jsonb_build_object('status', 'invalid');
  end if;
  if exists (select 1 from public.patient_access a
              where a.patient_id = inv.patient_id and a.user_id = uid and a.revoked_at is null) then
    insert into medweb_private.invite_attempt (user_id, outcome) values (uid, 'already_has_access');
    return jsonb_build_object('status', 'already_has_access', 'patient_id', inv.patient_id);
  end if;
  update public.patient_invite set used_at = now(), used_by = uid where id = inv.id;
  insert into public.patient_access (patient_id, user_id, role, created_by, invite_id)
  values (inv.patient_id, uid, inv.role, uid, inv.id);
  insert into medweb_private.invite_attempt (user_id, outcome) values (uid, 'accepted');
  return jsonb_build_object('status', 'accepted', 'patient_id', inv.patient_id, 'role', inv.role);
end;
$$;

-- Same signature as 0001, narrower: only changes the role of someone who already has access
-- (they consented when they accepted their invite). New people join only by invite.
create or replace function public.grant_patient_access(p_patient_id uuid, p_user_id uuid, p_role text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  cur public.patient_access;
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  if p_role is null or p_role not in ('owner', 'carer', 'viewer') then
    raise exception 'Role must be owner, carer or viewer.' using errcode = '22023';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'You cannot change your own access.' using errcode = '22023';
  end if;
  perform 1 from public.patient where id = p_patient_id for update;  -- serialise owner changes
  select * into cur from public.patient_access
   where patient_id = p_patient_id and user_id = p_user_id and revoked_at is null;
  if not found then
    raise exception 'That person has no access to this patient; send them an invite instead.' using errcode = 'P0002';
  end if;
  if cur.role = p_role then
    return cur.id;
  end if;
  update public.patient_access set revoked_at = now(), revoked_by = auth.uid() where id = cur.id;
  insert into public.patient_access (patient_id, user_id, role, created_by, invite_id)
  values (p_patient_id, p_user_id, p_role, auth.uid(), cur.invite_id)
  returning id into new_id;
  return new_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Server-owned columns, including ids, cannot be named in a client insert or update.
-- Column-level privileges: anything not listed here is refused with "permission denied".
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  ins_cols text;
  upd_cols text;
  server_cols constant text[] := array['id', 'created_by', 'created_at', 'voided_at', 'voided_by', 'void_reason'];
  direct_insert constant text[] := array['document', 'practitioner', 'hospital_stay', 'encounter', 'condition',
    'symptom_thread', 'episode', 'symptom_entry', 'explanation', 'measurement', 'device_line', 'procedure',
    'treatment_cycle', 'test_result', 'allergy', 'record_link'];
  editable constant text[] := array['document', 'practitioner', 'hospital_stay', 'condition', 'symptom_thread',
    'episode', 'device_line', 'treatment_cycle', 'allergy'];
begin
  foreach t in array direct_insert loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into ins_cols
      from pg_attribute a
     where a.attrelid = ('public.' || quote_ident(t))::regclass and a.attnum > 0 and not a.attisdropped
       and a.attname <> all (server_cols);
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into upd_cols
      from pg_attribute a
     where a.attrelid = ('public.' || quote_ident(t))::regclass and a.attnum > 0 and not a.attisdropped
       and a.attname <> all (server_cols || array['patient_id']);
    execute format('revoke insert, update on public.%I from authenticated', t);
    execute format('grant insert (%s) on public.%I to authenticated', ins_cols, t);
    if t = any (editable) then
      execute format('grant update (%s) on public.%I to authenticated', upd_cols, t);
    end if;
  end loop;
end;
$$;
revoke insert, update on public.profile from authenticated;
grant insert (id, display_name), update (display_name) on public.profile to authenticated;
revoke update on public.patient from authenticated;
grant update (time_zone) on public.patient to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. A profile for every new auth user. Display name from sign-up metadata when given; never the
-- email address.
-- ---------------------------------------------------------------------------------------------
create or replace function public._handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profile (id, display_name)
  values (new.id, coalesce(nullif(btrim(left(coalesce(new.raw_user_meta_data ->> 'display_name',
                                                      new.raw_user_meta_data ->> 'full_name',
                                                      new.raw_user_meta_data ->> 'name'), 200)), ''), 'New user'))
  on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists medweb_on_auth_user_created on auth.users;
create trigger medweb_on_auth_user_created after insert on auth.users
  for each row execute function public._handle_new_user();
-- Users that existed before this migration.
insert into public.profile (id, display_name)
select u.id, 'New user' from auth.users u
 where not exists (select 1 from public.profile p where p.id = u.id);

-- ---------------------------------------------------------------------------------------------
-- 6. Medication corrections by supersession.
-- ---------------------------------------------------------------------------------------------
alter table public.medication
  add column if not exists product_lineage_id uuid,
  add column if not exists supersedes_id uuid,
  add column if not exists superseded_by_id uuid,
  add column if not exists superseded_at timestamptz,
  add column if not exists correction_reason text;

-- Every product version knows its original (product_lineage_id = id for an original).
create or replace function public._medication_lineage_default()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.product_lineage_id := coalesce(new.product_lineage_id, new.id);
  return new;
end;
$$;
drop trigger if exists lineage_default on public.medication;
create trigger lineage_default before insert on public.medication
  for each row execute function public._medication_lineage_default();

alter table public.medication disable trigger change_guard;
update public.medication set product_lineage_id = id where product_lineage_id is null;
alter table public.medication enable trigger change_guard;
alter table public.medication alter column product_lineage_id set not null;
alter table public.medication drop constraint if exists medication_supersedes_fk;
alter table public.medication add constraint medication_supersedes_fk
  foreign key (patient_id, supersedes_id) references public.medication (patient_id, id);
alter table public.medication drop constraint if exists medication_superseded_by_fk;
alter table public.medication add constraint medication_superseded_by_fk
  foreign key (patient_id, superseded_by_id) references public.medication (patient_id, id);
alter table public.medication drop constraint if exists medication_superseded_chk;
alter table public.medication add constraint medication_superseded_chk
  check ((superseded_by_id is null) = (superseded_at is null));
create index if not exists medication_lineage_idx on public.medication (product_lineage_id);
-- Still append-only except for being superseded.
select public._setup_record_table('medication', false, array['superseded_by_id', 'superseded_at']);

-- p_ingredients as in add_medication. Name, form, release type and unit label default to the old
-- product's. The old row is kept (marked superseded); regimens move to the new one only through
-- change_regimen(regimen, '{"medication_id": "<new id>"}').
create or replace function public.correct_medication(
  p_medication_id uuid,
  p_ingredients jsonb,
  p_reason text,
  p_name text default null,
  p_form text default null,
  p_release_type text default null,
  p_unit_label text default null,
  p_coding jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  old public.medication;
  new_id uuid;
  ing jsonb;
begin
  select * into old from public.medication where id = p_medication_id;
  perform public.require_patient_access(old.patient_id, 'carer');
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'A reason is required to correct a medication.' using errcode = '22023';
  end if;
  perform public._lock_patient_doses(old.patient_id);
  select * into old from public.medication where id = p_medication_id for update;
  if old.voided_at is not null or old.superseded_by_id is not null then
    raise exception 'Only the current version of a medication can be corrected.' using errcode = '22023';
  end if;
  if p_ingredients is null or jsonb_typeof(p_ingredients) <> 'array' or jsonb_array_length(p_ingredients) = 0 then
    raise exception 'A medication needs at least one ingredient with its strength in mg per unit.' using errcode = '22023';
  end if;
  new_id := gen_random_uuid();
  insert into public.medication (id, patient_id, name, coding, form, release_type, unit_label, note, source, created_by,
                                 product_lineage_id, supersedes_id, correction_reason)
  values (new_id, old.patient_id, btrim(coalesce(p_name, old.name)), coalesce(p_coding, old.coding),
          coalesce(p_form, old.form), coalesce(p_release_type, old.release_type),
          btrim(coalesce(p_unit_label, old.unit_label)), old.note, 'manual', auth.uid(),
          old.product_lineage_id, old.id, btrim(p_reason));
  for ing in select * from jsonb_array_elements(p_ingredients) loop
    if jsonb_typeof(ing) <> 'object' or (select count(*) from jsonb_object_keys(ing) k
                                          where k not in ('name', 'strength_mg_per_unit', 'coding')) > 0 then
      raise exception 'Each ingredient is {"name", "strength_mg_per_unit", "coding"?}.' using errcode = '22023';
    end if;
    insert into public.medication_ingredient (patient_id, medication_id, ingredient, coding, strength_mg_per_unit, created_by)
    values (old.patient_id, new_id, lower(btrim(regexp_replace(ing ->> 'name', '\s+', ' ', 'g'))), ing -> 'coding',
            (ing ->> 'strength_mg_per_unit')::numeric, auth.uid());
  end loop;
  update public.medication set superseded_by_id = new_id, superseded_at = now() where id = old.id;
  return new_id;
end;
$$;

-- Same signature as 0005. Additionally accepts "medication_id" in p_changes, naming a version of the
-- regimen's product made by correct_medication; the lineage (minimum interval) carries over.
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
  new_med public.medication;
  cur_med public.medication;
begin
  select * into old from public.regimen where id = p_regimen_id;
  perform public.require_patient_access(old.patient_id, 'carer');
  -- "medication_id" may name a corrected version of the same product (correct_medication).
  if p_changes ? 'medication_id' then
    select * into new_med from public.medication where id = (p_changes ->> 'medication_id')::uuid;
    select * into cur_med from public.medication where id = old.medication_id;
    if new_med.id is null or new_med.patient_id <> old.patient_id
       or new_med.product_lineage_id <> cur_med.product_lineage_id or new_med.voided_at is not null then
      raise exception 'medication_id must be a version of this regimen''s product (see correct_medication).'
        using errcode = '22023';
    end if;
    p_changes := p_changes - 'medication_id';
  end if;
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
  rec.medication_id := coalesce(new_med.id, old.medication_id);
  rec.supersedes_id := old.id;
  new_id := public._regimen_insert(rec);
  update public.regimen
     set status = 'stopped', stopped_at = now(), stop_reason = coalesce(nullif(btrim(p_reason), ''), 'changed'),
         superseded_by_id = new_id
   where id = old.id;
  return new_id;
end;
$$;

-- Same signature as 0005; regimen-scope supersession now matches every version of the product.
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
    left join public.medication lm on lm.id = lr.medication_id
   where l.patient_id = p_patient_id and l.scope = p_scope and l.window_hours = p_window_hours
     and l.unit = p_unit and l.ingredient is not distinct from ing
     and l.superseded_by_id is null and l.voided_at is null
     and (p_scope = 'ingredient'
          or lm.product_lineage_id = (select m.product_lineage_id from public.medication m where m.id = r.medication_id))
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

-- The dose check of 0004, with one change: "the same product" for regimen-scope limits means every
-- version of the product (product_lineage_id), so correcting a product cannot reset its limits.
create or replace function public._dose_check(p_regimen_id uuid, p_units numeric, p_at timestamptz, p_now timestamptz)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  r public.regimen;
  med public.medication;
  t timestamptz := coalesce(p_at, p_now);
  lineage uuid[];
  -- rule 1
  iv interval;
  mi_at timestamptz[] := '{}';
  mi_id uuid[] := '{}';
  later_mi uuid;
  -- applicable limits (index k = 1..n)
  n int := 0;
  l_id uuid[] := '{}';
  l_scope text[] := '{}';
  l_label text[] := '{}';
  l_unit text[] := '{}';
  l_w interval[] := '{}';
  l_max numeric[] := '{}';
  l_prop numeric[] := '{}';
  -- counted events of every limit, flattened: event i belongs to limit ev_lim[i]
  ev_lim int[] := '{}';
  ev_id uuid[] := '{}';
  ev_at timestamptz[] := '{}';
  ev_amt numeric[] := '{}';
  lim record;
  k int;
  st record;
  w interval;
  prop numeric;
  used numeric;
  ids uuid[];
  cand timestamptz;
  ok boolean;
  blocked boolean := false;
  any_alone_over boolean := false;
  earliest timestamptz;
  blocker timestamptz;
  next_at timestamptz;
  unit_word text;
  r_interval jsonb := '[]'::jsonb;
  r_ingredient jsonb := '[]'::jsonb;
  r_regimen jsonb := '[]'::jsonb;
  totals jsonb := '[]'::jsonb;
  warnings jsonb := '[]'::jsonb;
  reason jsonb;
begin
  if p_units is null or p_units <= 0 or p_units = 'NaN' then
    raise exception 'Units must be a positive number.' using errcode = '22023';
  end if;
  select * into r from public.regimen where id = p_regimen_id;
  if not found then
    raise exception 'Record not found.' using errcode = 'P0002';
  end if;
  select * into med from public.medication where id = r.medication_id;

  -- Rule 6: more than 5 minutes ahead of server time is rejected; exactly 5 minutes is accepted.
  if t > p_now + interval '5 minutes' then
    raise exception 'future_dated: the time is more than 5 minutes after server time %.', public._iso(p_now)
      using errcode = 'MW001';
  end if;

  select array_agg(id) into lineage from public.regimen where lineage_id = r.lineage_id;

  -- Rule 1 events: every taken, non-voided event of this regimen that can be within the interval
  -- of t or of any later instant (so including events after t).
  if r.min_interval_minutes is not null then
    iv := make_interval(mins => r.min_interval_minutes);
    select coalesce(array_agg(e.taken_at order by e.taken_at, e.id), '{}'),
           coalesce(array_agg(e.id order by e.taken_at, e.id), '{}')
      into mi_at, mi_id
      from public.dose_event e
     where e.regimen_id = any (lineage) and e.status = 'taken' and e.voided_at is null and e.taken_at > t - iv;
  end if;

  -- Applicable limits (ordered by id: reasons tie-break by limit id) and their counted events.
  for lim in
    select l.*, mi.strength_mg_per_unit as own_strength
      from public.dose_limit l
      left join public.medication_ingredient mi
        on mi.medication_id = r.medication_id and mi.ingredient = l.ingredient and mi.voided_at is null
      left join public.regimen lr on lr.id = l.regimen_id
      left join public.medication lm on lm.id = lr.medication_id
     where l.patient_id = r.patient_id and l.voided_at is null and l.superseded_by_id is null
       and ((l.scope = 'ingredient' and mi.id is not null)
            or (l.scope = 'regimen' and lm.product_lineage_id = med.product_lineage_id))
     order by l.id
  loop
    n := n + 1;
    w := make_interval(hours => lim.window_hours);
    if lim.scope = 'regimen' and lim.unit = 'mg' and lim.own_strength is null then
      raise exception 'Limit % counts %, which is not an ingredient of this product.', lim.id, lim.ingredient
        using errcode = '22023';
    end if;
    if lim.scope = 'ingredient' then
      -- Rule 3: every regimen of the patient whose product contains the ingredient and that
      -- counts toward the total. An excluded regimen's proposed dose adds 0 mg.
      prop := case when r.counts_toward_ingredient_total then p_units * lim.own_strength else 0 end;
      select ev_lim || coalesce(array_agg(n order by e.taken_at, e.id), '{}'),
             ev_id || coalesce(array_agg(e.id order by e.taken_at, e.id), '{}'),
             ev_at || coalesce(array_agg(e.taken_at order by e.taken_at, e.id), '{}'),
             ev_amt || coalesce(array_agg(e.units * mi.strength_mg_per_unit order by e.taken_at, e.id), '{}')
        into ev_lim, ev_id, ev_at, ev_amt
        from public.dose_event e
        join public.regimen rg on rg.id = e.regimen_id
        join public.medication_ingredient mi
          on mi.medication_id = rg.medication_id and mi.ingredient = lim.ingredient and mi.voided_at is null
       where e.patient_id = r.patient_id and rg.counts_toward_ingredient_total
         and e.status = 'taken' and e.voided_at is null and e.taken_at > t - w;
      l_label := l_label || lim.ingredient;
      unit_word := 'mg';
    else
      -- Regimen scope: every regimen of the same product (every version of it), counted in units
      -- or in mg of the named ingredient at the strength of the version each dose was taken from.
      prop := case when lim.unit = 'mg' then p_units * lim.own_strength else p_units end;
      select ev_lim || coalesce(array_agg(n order by e.taken_at, e.id), '{}'),
             ev_id || coalesce(array_agg(e.id order by e.taken_at, e.id), '{}'),
             ev_at || coalesce(array_agg(e.taken_at order by e.taken_at, e.id), '{}'),
             ev_amt || coalesce(array_agg(case when lim.unit = 'mg' then e.units * coalesce(emi.strength_mg_per_unit, 0)
                                               else e.units end
                                          order by e.taken_at, e.id), '{}')
        into ev_lim, ev_id, ev_at, ev_amt
        from public.dose_event e
        join public.regimen rg on rg.id = e.regimen_id
        join public.medication em on em.id = rg.medication_id
        left join public.medication_ingredient emi
          on emi.medication_id = rg.medication_id and emi.ingredient = lim.ingredient and emi.voided_at is null
       where e.patient_id = r.patient_id and em.product_lineage_id = med.product_lineage_id
         and e.status = 'taken' and e.voided_at is null and e.taken_at > t - w;
      l_label := l_label || (med.name || coalesce(' (' || lim.ingredient || ')', ''));
      unit_word := case when lim.unit = 'mg' then 'mg' else med.unit_label end;
    end if;
    l_id := l_id || lim.id;
    l_scope := l_scope || lim.scope::text;
    l_unit := l_unit || unit_word;
    l_w := l_w || w;
    l_max := l_max || lim.max_amount;
    l_prop := l_prop || prop;
    if prop > lim.max_amount then
      any_alone_over := true;
    end if;

    -- Totals: the window ending at t (rule 2), for every applicable ingredient limit.
    select coalesce(sum(u.m), 0), coalesce(array_agg(u.i order by u.a, u.i), '{}')
      into used, ids
      from unnest(ev_lim, ev_id, ev_at, ev_amt) as u (l, i, a, m)
     where u.l = n and u.a > t - w and u.a <= t;
    if lim.scope = 'ingredient' then
      totals := totals || jsonb_build_object(
        'ingredient', lim.ingredient, 'window_hours', lim.window_hours,
        'used_mg', public._num(used), 'proposed_mg', public._num(prop), 'max_mg', public._num(lim.max_amount),
        'contributing_dose_ids', to_jsonb(ids),
        '_sort_id', lim.id);
    end if;

    -- Does this limit block at t (rule 2 or rule 5)?
    st := public._window_state(ev_lim, ev_id, ev_at, ev_amt, n, w, lim.max_amount, prop, t);
    if not st.back_ok or st.later_at is not null then
      blocked := true;
      earliest := null;
      if prop <= lim.max_amount then
        for cand in
          select distinct c from (
            select t as c
            union all select u.a + w from unnest(ev_lim, ev_at) u (l, a) where u.l = n
            union all select u.a - w from unnest(ev_lim, ev_at) u (l, a) where u.l = n
            union all select u.a from unnest(ev_lim, ev_at) u (l, a) where u.l = n
          ) c where c >= t order by c
        loop
          st := public._window_state(ev_lim, ev_id, ev_at, ev_amt, n, w, lim.max_amount, prop, cand);
          if st.back_ok and st.later_at is null then
            earliest := cand;
            exit;
          end if;
        end loop;
      end if;
      st := public._window_state(ev_lim, ev_id, ev_at, ev_amt, n, w, lim.max_amount, prop, t);
      reason := jsonb_build_object(
        'rule', case when lim.scope = 'ingredient' then 'ingredient_window' else 'regimen_window' end,
        'limit_id', lim.id,
        'source', public._source_label(lim.source_prescriber, lim.source_date, lim.source_text),
        'earliest_at', case when earliest is null then null else public._iso_up(earliest) end,
        'detail', case
          when not st.back_ok then
            format('%s in the %s h up to %s: %s %s recorded + %s %s proposed = %s %s; recorded limit %s %s per %s h.%s',
                   l_label[n], lim.window_hours, public._iso(t), public._num(used), unit_word, public._num(prop), unit_word,
                   public._num(used + prop), unit_word, public._num(lim.max_amount), unit_word, lim.window_hours,
                   case when prop > lim.max_amount then ' The proposed amount alone is over this limit.' else '' end)
          else
            format('%s in the %s h up to the later recorded dose at %s: %s %s recorded + %s %s proposed = %s %s; recorded limit %s %s per %s h.',
                   l_label[n], lim.window_hours, public._iso(st.later_at),
                   public._num((select sum(u.m) from unnest(ev_lim, ev_at, ev_amt) u (l, a, m)
                                 where u.l = n and u.a > st.later_at - w and u.a <= st.later_at)), unit_word,
                   public._num(prop), unit_word,
                   public._num(prop + (select sum(u.m) from unnest(ev_lim, ev_at, ev_amt) u (l, a, m)
                                        where u.l = n and u.a > st.later_at - w and u.a <= st.later_at)), unit_word,
                   public._num(lim.max_amount), unit_word, lim.window_hours)
          end);
      -- Named whenever a later dose makes this limit fail, even if the window ending at t fails too.
      if st.later_id is not null then
        reason := reason || jsonb_build_object('later_event_id', st.later_id);
      end if;
      if lim.scope = 'ingredient' then
        r_ingredient := r_ingredient || reason;
      else
        r_regimen := r_regimen || reason;
      end if;
    end if;
  end loop;

  -- Rule 1 at t.
  if iv is not null then
    blocker := public._interval_blocker(mi_at, iv, t);
    if blocker is not null then
      blocked := true;
      select min(c) into earliest from (
        select t as c union all select a + iv from unnest(mi_at) a union all select a - iv from unnest(mi_at) a
      ) x where c >= t and public._interval_blocker(mi_at, iv, c) is null;
      -- The earliest dose after t closer than the interval, if any (by time, then id).
      select u.i into later_mi from unnest(mi_at, mi_id) u (a, i)
       where u.a > t and u.a < t + iv order by u.a, u.i limit 1;
      reason := jsonb_build_object(
        'rule', 'min_interval',
        'limit_id', null,
        'source', public._source_label(r.rule_prescriber, r.rule_date, r.rule_text),
        'earliest_at', public._iso_up(earliest),
        'detail', format('Recorded dose at %s is less than the recorded minimum interval of %s minutes from %s.',
                         public._iso(blocker), r.min_interval_minutes, public._iso(t)));
      if later_mi is not null then
        reason := reason || jsonb_build_object('later_event_id', later_mi);
      end if;
      r_interval := jsonb_build_array(reason);
    end if;
  end if;

  -- Rule 4: earliest instant >= t at which every rule passes (null if a limit can never be met).
  if not any_alone_over then
    for cand in
      select distinct c from (
        select t as c
        union all select a + iv from unnest(mi_at) a where iv is not null
        union all select a - iv from unnest(mi_at) a where iv is not null
        union all select u.a + l_w[u.l] from unnest(ev_lim, ev_at) u (l, a)
        union all select u.a - l_w[u.l] from unnest(ev_lim, ev_at) u (l, a)
        union all select u.a from unnest(ev_lim, ev_at) u (l, a)
      ) c where c >= t order by c
    loop
      ok := iv is null or public._interval_blocker(mi_at, iv, cand) is null;
      k := 1;
      while ok and k <= n loop
        st := public._window_state(ev_lim, ev_id, ev_at, ev_amt, k, l_w[k], l_max[k], l_prop[k], cand);
        ok := st.back_ok and st.later_at is null;
        k := k + 1;
      end loop;
      if ok then
        next_at := cand;
        exit;
      end if;
    end loop;
    if next_at is null then
      raise exception 'Internal error: no next allowed time found.' using errcode = 'XX000';
    end if;
  end if;

  -- Warnings, in the documented order.
  if exists (select 1 from public.dose_event e
              where e.regimen_id = any (lineage) and e.status = 'taken' and e.voided_at is null
                and e.taken_at >= t - interval '2 minutes' and e.taken_at <= t + interval '2 minutes') then
    warnings := warnings || '"duplicate_recent"'::jsonb;
  end if;
  -- Any ingredient of the product without a patient-wide ingredient limit.
  if exists (select 1 from public.medication_ingredient mi
              where mi.medication_id = r.medication_id and mi.voided_at is null
                and not exists (select 1 from public.dose_limit l
                                 where l.patient_id = r.patient_id and l.scope = 'ingredient'
                                   and l.ingredient = mi.ingredient
                                   and l.voided_at is null and l.superseded_by_id is null)) then
    warnings := warnings || '"no_limit_recorded"'::jsonb;
  end if;
  if t < p_now then
    warnings := warnings || '"backdated"'::jsonb;
  end if;

  return jsonb_build_object(
    'within_recorded_limits', not blocked,
    'next_allowed_at', case when next_at is null then null else public._iso_up(next_at) end,
    'reasons', r_interval || r_ingredient || r_regimen,
    'totals', (select coalesce(jsonb_agg(x - '_sort_id' order by x ->> 'ingredient', (x ->> 'window_hours')::int,
                                         (x ->> 'max_mg')::numeric, x ->> '_sort_id'), '[]'::jsonb)
                 from jsonb_array_elements(totals) x),
    'warnings', warnings);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. Export: the owner's complete copy.
-- ---------------------------------------------------------------------------------------------
create or replace function public.export_patient_data(p_patient_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  t text;
  rows jsonb;
  records jsonb := '{}'::jsonb;
  result jsonb;
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  foreach t in array array['document', 'practitioner', 'hospital_stay', 'encounter', 'condition', 'symptom_thread',
    'episode', 'symptom_entry', 'explanation', 'measurement', 'device_line', 'procedure', 'treatment_cycle',
    'test_result', 'allergy', 'record_link', 'medication', 'medication_ingredient', 'regimen', 'dose_limit', 'dose_event'] loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at, x.id), ''[]''::jsonb) from public.%I x where x.patient_id = $1', t)
      into rows using p_patient_id;
    records := records || jsonb_build_object(t, rows);
  end loop;
  result := jsonb_build_object(
    'format', 'medweb-export',
    'version', 1,
    'exported_at', public._iso(now()),
    'exported_by', auth.uid(),
    'patient', (select to_jsonb(p) from public.patient p where p.id = p_patient_id),
    'access', (select coalesce(jsonb_agg(to_jsonb(a) || jsonb_build_object('display_name', pr.display_name)
                                         order by a.created_at, a.id), '[]'::jsonb)
                 from public.patient_access a left join public.profile pr on pr.id = a.user_id
                where a.patient_id = p_patient_id),
    'invites', (select coalesce(jsonb_agg(to_jsonb(i) - 'code_hash' order by i.created_at, i.id), '[]'::jsonb)
                  from public.patient_invite i where i.patient_id = p_patient_id),
    'records', records,
    'audit_log', (select coalesce(jsonb_agg(to_jsonb(l) order by l.id), '[]'::jsonb)
                    from public.audit_log l where l.patient_id = p_patient_id));
  insert into public.audit_log (table_name, row_id, patient_id, action, actor)
  values ('patient', p_patient_id, p_patient_id, 'export', auth.uid());
  return result;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. Erasure: the single hard-delete path. Owner only; p_confirmation must be the patient id.
-- ---------------------------------------------------------------------------------------------
create or replace function public.erase_patient(p_patient_id uuid, p_confirmation text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  t text;
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  if p_confirmation is null or p_confirmation <> p_patient_id::text then
    raise exception 'To erase, type the patient id exactly as confirmation.' using errcode = '22023';
  end if;
  perform public._lock_patient_doses(p_patient_id);
  perform 1 from public.patient where id = p_patient_id for update;

  insert into medweb_private.erasure (patient_id, xact_id) values (p_patient_id, pg_current_xact_id());
  -- Children before parents (composite foreign keys between records).
  foreach t in array array['record_link', 'dose_event', 'dose_limit', 'regimen', 'medication_ingredient', 'medication',
    'symptom_entry', 'measurement', 'explanation', 'episode', 'procedure', 'test_result', 'treatment_cycle',
    'symptom_thread', 'condition', 'encounter', 'device_line', 'allergy', 'practitioner', 'hospital_stay', 'document'] loop
    execute format('delete from public.%I where patient_id = $1', t) using p_patient_id;
  end loop;
  delete from public.patient_access where patient_id = p_patient_id;
  delete from public.patient_invite where patient_id = p_patient_id;
  delete from public.patient where id = p_patient_id;
  -- Last, so the audit rows written by the deletes above go too.
  delete from public.audit_log where patient_id = p_patient_id;
  delete from medweb_private.erasure where patient_id = p_patient_id;

  insert into medweb_private.patient_erasure (patient_id, erased_by) values (p_patient_id, auth.uid())
  on conflict (patient_id) do nothing;
  return jsonb_build_object('patient_id', p_patient_id, 'erased_at', public._iso(now()));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- 7. Timeline rows carry their links: summary.links = [{link_id, relation, direction, table, id}],
-- direction "to" when this record is the link's from-side. Same signature as 0005.
-- ---------------------------------------------------------------------------------------------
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
    select ri.at, ri.kind, ri.id,
           ri.summary || jsonb_build_object('links', coalesce(lk.links, '[]'::jsonb))
      from public.record_index ri
      left join lateral (
        select jsonb_agg(jsonb_build_object(
                 'link_id', l.id,
                 'relation', l.relation,
                 'direction', case when l.from_table = ri.kind and l.from_id = ri.id then 'to' else 'from' end,
                 'table', case when l.from_table = ri.kind and l.from_id = ri.id then l.to_table else l.from_table end,
                 'id', case when l.from_table = ri.kind and l.from_id = ri.id then l.to_id else l.from_id end)
               order by l.created_at, l.id) as links
          from public.record_link l
         where l.patient_id = p_patient_id and l.voided_at is null
           and ((l.from_table = ri.kind and l.from_id = ri.id) or (l.to_table = ri.kind and l.to_id = ri.id))
      ) lk on true
     where ri.patient_id = p_patient_id and ri.voided_at is null
       and (p_from is null or ri.at >= p_from) and (p_to is null or ri.at < p_to)
     order by ri.at, ri.kind, ri.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Function privilege sweep (supersedes the list in 0006; keep this the last block of the newest
-- migration). tests/security.test.mjs holds the same list.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  f record;
  client_callable constant text[] := array[
    -- approved actions
    'create_patient', 'grant_patient_access', 'revoke_patient_access',
    'create_patient_invite', 'revoke_patient_invite', 'accept_patient_invite',
    'add_medication', 'correct_medication', 'start_regimen', 'change_regimen', 'stop_regimen', 'set_dose_limit',
    'check_dose', 'log_dose', 'void_record', 'log_symptom_entry', 'log_measurement',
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
