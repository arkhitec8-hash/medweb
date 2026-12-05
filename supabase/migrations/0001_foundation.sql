-- =============================================================================================
-- medweb 0001: foundation.
--   * privilege hygiene (Supabase grants everything in `public` to anon/authenticated by default)
--   * small pure helpers used by CHECK constraints
--   * identity and access: profile, patient, patient_access, has_patient_access()
--   * the append-only audit_log and the generic triggers every record table uses
--   * _setup_record_table(): applies the standard columns, constraints, RLS, triggers and grants
--     to a health-record table, so every table gets exactly the same treatment
--   * create_patient / grant_patient_access / revoke_patient_access
-- Idempotent: safe to run again on an existing database.
-- =============================================================================================
begin;

-- ---------------------------------------------------------------------------------------------
-- Privilege hygiene. Objects created from here on get no client privileges unless granted
-- explicitly. 0006 sweeps all functions again at the end.
-- ---------------------------------------------------------------------------------------------
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges revoke execute on functions from public;

-- ---------------------------------------------------------------------------------------------
-- Pure helpers (used in CHECK constraints, so clients that insert rows need EXECUTE on them).
-- ---------------------------------------------------------------------------------------------

-- Optional terminology coding stored beside free text: {"system": ..., "code": ..., "display": ...}.
-- No licensed code sets are shipped; this only checks the shape.
create or replace function public.is_valid_coding(c jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  -- coalesce: a CHECK treats NULL as passing, so every branch must be strictly true/false.
  select c is null or coalesce(
    jsonb_typeof(c) = 'object'
    and jsonb_typeof(c -> 'system') = 'string' and length(btrim(c ->> 'system')) > 0
    and jsonb_typeof(c -> 'code') = 'string' and length(btrim(c ->> 'code')) > 0
    and (not c ? 'display' or jsonb_typeof(c -> 'display') in ('string', 'null'))
    and (select count(*) from jsonb_object_keys(c) k where k not in ('system', 'code', 'display')) = 0,
    false);
$$;

-- IANA zone names only ("Australia/Sydney", "UTC"); rejects POSIX strings such as "EST5EDT" or
-- "UTC+10" whose sign convention is the reverse of what people expect.
create or replace function public.is_valid_time_zone(tz text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  if tz is null then
    return null;
  end if;
  if tz !~ '^[A-Za-z_]+(/[A-Za-z_][A-Za-z0-9_+-]*)*$' then
    return false;
  end if;
  perform now() at time zone tz;
  return true;
exception when others then
  return false;
end;
$$;

create or replace function public._role_rank(r text)
returns int
language sql
immutable
set search_path = ''
as $$
  select case r when 'viewer' then 1 when 'carer' then 2 when 'owner' then 3 end;
$$;

-- Instants in results: ISO 8601 UTC with "Z", millisecond precision, milliseconds shown only when
-- not zero ("2026-12-05T14:00:00Z", "2026-12-05T13:59:59.999Z"). _iso truncates (instants that
-- happened); _iso_up rounds UP to the millisecond, for reported "earliest" times, so they are never
-- earlier than the real instant.
create or replace function public._iso_ms(ms numeric)
returns text
language sql
immutable
set search_path = ''
as $$
  select to_char(to_timestamp(floor(ms / 1000)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
         || case when mod(ms, 1000) <> 0 then '.' || lpad(mod(ms, 1000)::text, 3, '0') else '' end || 'Z';
$$;

create or replace function public._iso(ts timestamptz)
returns text
language sql
immutable
set search_path = ''
as $$
  select public._iso_ms(floor(extract(epoch from ts) * 1000));
$$;

create or replace function public._iso_up(ts timestamptz)
returns text
language sql
immutable
set search_path = ''
as $$
  select public._iso_ms(ceil(extract(epoch from ts) * 1000));
$$;

-- ---------------------------------------------------------------------------------------------
-- Identity and access. Names live in profile only; patient carries no identifying fields.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.profile (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (length(btrim(display_name)) between 1 and 200),
  created_at timestamptz not null default now()
);

create table if not exists public.patient (
  id uuid primary key default gen_random_uuid(),
  time_zone text not null default 'UTC' check (public.is_valid_time_zone(time_zone)),
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.patient_access (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patient (id),
  user_id uuid not null references auth.users (id),
  role text not null check (role in ('owner', 'carer', 'viewer')),
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid,
  check ((revoked_at is null) = (revoked_by is null))
);
-- One live grant per (patient, user). Revoked grants stay as history.
create unique index if not exists patient_access_live_uq
  on public.patient_access (patient_id, user_id) where revoked_at is null;
create index if not exists patient_access_user_idx on public.patient_access (user_id) where revoked_at is null;

-- The single access helper all row-level security goes through. SECURITY DEFINER so policies on
-- patient_access itself do not recurse; it only ever answers for the calling user.
create or replace function public.has_patient_access(p_patient_id uuid, p_min_role text default 'viewer')
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.patient_access a
     where a.patient_id = p_patient_id
       and a.user_id = auth.uid()
       and a.revoked_at is null
       and public._role_rank(a.role) >= coalesce(public._role_rank(p_min_role), 99)
  );
$$;

-- Lets members of a patient see each other's display names (and nothing else).
create or replace function public.shares_patient_with(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.patient_access mine
      join public.patient_access theirs on theirs.patient_id = mine.patient_id
     where mine.user_id = auth.uid() and mine.revoked_at is null
       and theirs.user_id = p_user_id and theirs.revoked_at is null
  );
$$;

-- Uniform errors: "not found" whether the row is missing or belongs to someone else, so callers
-- cannot probe for other people's ids. A known-but-insufficient role gets a permission error.
create or replace function public.require_patient_access(p_patient_id uuid, p_min_role text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_patient_id is null or not public.has_patient_access(p_patient_id, 'viewer') then
    raise exception 'Record not found.' using errcode = 'P0002';
  end if;
  if not public.has_patient_access(p_patient_id, p_min_role) then
    raise exception 'Your access to this patient does not allow this.' using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Audit log: append-only, written only by the _audit trigger (SECURITY DEFINER).
-- ---------------------------------------------------------------------------------------------
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id uuid,
  patient_id uuid,
  action text not null check (action in ('insert', 'update', 'void', 'delete')),
  before jsonb,
  after jsonb,
  actor uuid,
  at timestamptz not null default clock_timestamp()
);
create index if not exists audit_log_patient_idx on public.audit_log (patient_id, at);
create index if not exists audit_log_row_idx on public.audit_log (table_name, row_id);

create or replace function public._audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  b jsonb;
  a jsonb;
  act text;
  rid uuid;
  pid uuid;
begin
  if tg_op = 'INSERT' then
    a := to_jsonb(new);
    act := 'insert';
  elsif tg_op = 'UPDATE' then
    b := to_jsonb(old);
    a := to_jsonb(new);
    act := case when (b ->> 'voided_at') is null and (a ->> 'voided_at') is not null then 'void' else 'update' end;
  else
    b := to_jsonb(old);
    act := 'delete';
  end if;
  rid := (coalesce(a, b) ->> 'id')::uuid;
  pid := case when tg_table_name = 'patient' then rid else (coalesce(a, b) ->> 'patient_id')::uuid end;
  insert into public.audit_log (table_name, row_id, patient_id, action, before, after, actor)
  values (tg_table_name, rid, pid, act, b, a, auth.uid());
  return null;
end;
$$;

-- Never rewrite history: blocks UPDATE/DELETE/TRUNCATE for every role, including service_role.
create or replace function public._block_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only: % is not allowed.', tg_table_name, lower(tg_op) using errcode = '42501';
end;
$$;

-- Record tables, every role: no hard delete; a voided row is frozen; otherwise only the columns
-- listed in TG_ARGV may change ('*' = any column; guarded columns are covered by _guard_api_write).
-- Voiding (voided_at/by/reason going from null to set) is always permitted here; who may void is
-- decided by void_record().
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
  if tg_op = 'DELETE' then
    raise exception 'Health records are never deleted; void the record with a reason instead.' using errcode = '42501';
  end if;
  o := to_jsonb(old);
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

-- API callers (anon/authenticated) only: server-owned columns. On INSERT created_by must be the
-- caller, created_at the transaction time, and nothing may arrive already voided. On UPDATE the
-- columns named in TG_ARGV may not change at all.
create or replace function public._guard_api_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  n jsonb;
  o jsonb;
  col text;
begin
  if not current_user in ('anon', 'authenticated') then
    return new;
  end if;
  n := to_jsonb(new);
  if tg_op = 'INSERT' then
    if n ? 'created_by' and (n ->> 'created_by') is distinct from auth.uid()::text then
      raise exception 'created_by is set by the server.' using errcode = '42501';
    end if;
    if n ? 'created_at' and (n -> 'created_at') is distinct from to_jsonb(now()) then
      raise exception 'created_at is set by the server.' using errcode = '42501';
    end if;
    if (n ->> 'voided_at') is not null or (n ->> 'voided_by') is not null or (n ->> 'void_reason') is not null then
      raise exception 'Records are voided only through void_record().' using errcode = '42501';
    end if;
    return new;
  end if;
  o := to_jsonb(old);
  foreach col in array tg_argv loop
    if (n -> col) is distinct from (o -> col) then
      raise exception '% is set by the server and cannot be changed.', col using errcode = '42501';
    end if;
  end loop;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- _setup_record_table: the standard treatment for every health-record table.
--   p_client_insert  clients may INSERT directly (RLS: carer or owner of the patient)
--   p_mutable        null = append-only (only voiding); '{*}' = editable by carer/owner through
--                    RLS UPDATE; otherwise the columns approved actions may change
-- The table must already have: id uuid primary key, patient_id uuid not null, unique (patient_id, id).
-- ---------------------------------------------------------------------------------------------
create or replace function public._setup_record_table(p_table text, p_client_insert boolean, p_mutable text[])
returns void
language plpgsql
set search_path = ''
as $$
declare
  editable boolean := p_mutable = array['*'];
  guarded text := quote_literal('id') || ',' || quote_literal('patient_id') || ',' || quote_literal('created_by')
    || ',' || quote_literal('created_at') || ',' || quote_literal('voided_at') || ',' || quote_literal('voided_by')
    || ',' || quote_literal('void_reason');
  mutable_args text;
begin
  -- Standard columns.
  execute format($f$
    alter table public.%1$I
      add column if not exists created_by uuid not null default auth.uid(),
      add column if not exists created_at timestamptz not null default now(),
      add column if not exists source text not null default 'manual',
      add column if not exists source_document_id uuid,
      add column if not exists voided_at timestamptz,
      add column if not exists voided_by uuid,
      add column if not exists void_reason text
  $f$, p_table);

  execute format('alter table public.%1$I drop constraint if exists %2$I', p_table, p_table || '_source_chk');
  execute format($f$alter table public.%1$I add constraint %2$I check (source in ('manual', 'photo', 'import'))$f$,
                 p_table, p_table || '_source_chk');
  execute format('alter table public.%1$I drop constraint if exists %2$I', p_table, p_table || '_void_chk');
  execute format($f$alter table public.%1$I add constraint %2$I check (
      (voided_at is null and voided_by is null and void_reason is null)
      or (voided_at is not null and voided_by is not null and length(btrim(coalesce(void_reason, ''))) > 0))$f$,
                 p_table, p_table || '_void_chk');
  -- A source document must belong to the same patient.
  execute format('alter table public.%1$I drop constraint if exists %2$I', p_table, p_table || '_source_document_fk');
  execute format('alter table public.%1$I add constraint %2$I foreign key (patient_id, source_document_id) references public.document (patient_id, id)',
                 p_table, p_table || '_source_document_fk');
  execute format('create index if not exists %2$I on public.%1$I (patient_id)', p_table, p_table || '_patient_idx');

  -- Row-level security: read for any role on the patient, write for carer/owner, never delete.
  execute format('alter table public.%I enable row level security', p_table);
  execute format('drop policy if exists %I on public.%I', p_table || '_select', p_table);
  execute format('create policy %I on public.%I for select to authenticated using (public.has_patient_access(patient_id, %L))',
                 p_table || '_select', p_table, 'viewer');
  execute format('drop policy if exists %I on public.%I', p_table || '_insert', p_table);
  if p_client_insert then
    execute format('create policy %I on public.%I for insert to authenticated with check (public.has_patient_access(patient_id, %L))',
                   p_table || '_insert', p_table, 'carer');
  end if;
  execute format('drop policy if exists %I on public.%I', p_table || '_update', p_table);
  if editable then
    execute format('create policy %I on public.%I for update to authenticated using (public.has_patient_access(patient_id, %L) and voided_at is null) with check (public.has_patient_access(patient_id, %L))',
                   p_table || '_update', p_table, 'carer', 'carer');
  end if;

  -- Triggers.
  execute format('drop trigger if exists guard_api_write on public.%I', p_table);
  execute format('create trigger guard_api_write before insert or update on public.%I for each row execute function public._guard_api_write(%s)',
                 p_table, guarded);
  select coalesce(string_agg(quote_literal(c), ','), '') into mutable_args from unnest(coalesce(p_mutable, '{}'::text[])) c;
  execute format('drop trigger if exists change_guard on public.%I', p_table);
  execute format('create trigger change_guard before update or delete on public.%I for each row execute function public._change_guard(%s)',
                 p_table, mutable_args);
  execute format('drop trigger if exists no_truncate on public.%I', p_table);
  execute format('create trigger no_truncate before truncate on public.%I for each statement execute function public._block_change()', p_table);
  execute format('drop trigger if exists audit on public.%I', p_table);
  execute format('create trigger audit after insert or update or delete on public.%I for each row execute function public._audit()', p_table);

  -- Privileges: nothing for anon; authenticated gets exactly what the policies allow.
  execute format('revoke all on public.%I from public, anon, authenticated', p_table);
  execute format('grant select on public.%I to authenticated', p_table);
  if p_client_insert then
    execute format('grant insert on public.%I to authenticated', p_table);
  end if;
  if editable then
    execute format('grant update on public.%I to authenticated', p_table);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- RLS, triggers and grants for the identity tables and the audit log.
-- ---------------------------------------------------------------------------------------------
alter table public.profile enable row level security;
alter table public.patient enable row level security;
alter table public.patient_access enable row level security;
alter table public.audit_log enable row level security;

drop policy if exists profile_select on public.profile;
create policy profile_select on public.profile for select to authenticated
  using (id = auth.uid() or public.shares_patient_with(id));
drop policy if exists profile_insert on public.profile;
create policy profile_insert on public.profile for insert to authenticated with check (id = auth.uid());
drop policy if exists profile_update on public.profile;
create policy profile_update on public.profile for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists patient_select on public.patient;
create policy patient_select on public.patient for select to authenticated
  using (public.has_patient_access(id, 'viewer'));
drop policy if exists patient_update on public.patient;
create policy patient_update on public.patient for update to authenticated
  using (public.has_patient_access(id, 'owner')) with check (public.has_patient_access(id, 'owner'));

-- A user sees their own grants; an owner sees every grant on their patient.
drop policy if exists patient_access_select on public.patient_access;
create policy patient_access_select on public.patient_access for select to authenticated
  using (user_id = auth.uid() or public.has_patient_access(patient_id, 'owner'));

-- Audit: owner of the patient only. Profile changes (no patient) are visible to that user.
drop policy if exists audit_log_select on public.audit_log;
create policy audit_log_select on public.audit_log for select to authenticated
  using ((patient_id is not null and public.has_patient_access(patient_id, 'owner'))
         or (patient_id is null and table_name = 'profile' and row_id = auth.uid()));

revoke all on public.profile, public.patient, public.patient_access, public.audit_log from public, anon, authenticated;
grant select, insert, update on public.profile to authenticated;
grant select, update on public.patient to authenticated;
grant select on public.patient_access to authenticated;
grant select on public.audit_log to authenticated;
-- Even the service role cannot rewrite the audit trail through the API.
revoke update, delete, truncate on public.audit_log from service_role;

drop trigger if exists guard_api_write on public.profile;
create trigger guard_api_write before insert or update on public.profile
  for each row execute function public._guard_api_write('id', 'created_at');
drop trigger if exists guard_api_write on public.patient;
create trigger guard_api_write before insert or update on public.patient
  for each row execute function public._guard_api_write('id', 'created_by', 'created_at');
drop trigger if exists change_guard on public.profile;
create trigger change_guard before delete on public.profile
  for each row execute function public._change_guard();
drop trigger if exists change_guard on public.patient;
create trigger change_guard before delete on public.patient
  for each row execute function public._change_guard();
-- Grants change only by being revoked (approved actions); role changes are revoke + new grant.
drop trigger if exists change_guard on public.patient_access;
create trigger change_guard before update or delete on public.patient_access
  for each row execute function public._change_guard('revoked_at', 'revoked_by');

drop trigger if exists audit_no_change on public.audit_log;
create trigger audit_no_change before update or delete on public.audit_log
  for each row execute function public._block_change();
drop trigger if exists no_truncate on public.audit_log;
create trigger no_truncate before truncate on public.audit_log
  for each statement execute function public._block_change();

do $$
declare
  t text;
begin
  foreach t in array array['profile', 'patient', 'patient_access'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function public._audit()', t);
    execute format('drop trigger if exists no_truncate on public.%I', t);
    execute format('create trigger no_truncate before truncate on public.%I for each statement execute function public._block_change()', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Approved actions: patients and access.
-- ---------------------------------------------------------------------------------------------
create or replace function public.create_patient(p_time_zone text default 'UTC')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid := gen_random_uuid();
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not coalesce(public.is_valid_time_zone(p_time_zone), false) then
    raise exception 'Unknown time zone: %', p_time_zone using errcode = '22023';
  end if;
  insert into public.patient (id, time_zone, created_by) values (new_id, p_time_zone, auth.uid());
  insert into public.patient_access (patient_id, user_id, role, created_by) values (new_id, auth.uid(), 'owner', auth.uid());
  return new_id;
end;
$$;

-- Owner only. Changing someone's role revokes the old grant and creates a new one (history kept).
create or replace function public.grant_patient_access(p_patient_id uuid, p_user_id uuid, p_role text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  if p_role is null or p_role not in ('owner', 'carer', 'viewer') then
    raise exception 'Role must be owner, carer or viewer.' using errcode = '22023';
  end if;
  if p_user_id is null or not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception 'No such user.' using errcode = 'P0002';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'You cannot change your own access.' using errcode = '22023';
  end if;
  update public.patient_access set revoked_at = now(), revoked_by = auth.uid()
   where patient_id = p_patient_id and user_id = p_user_id and revoked_at is null;
  insert into public.patient_access (patient_id, user_id, role, created_by)
  values (p_patient_id, p_user_id, p_role, auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

-- Owner only. An owner may remove themselves only if another owner remains.
create or replace function public.revoke_patient_access(p_patient_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.require_patient_access(p_patient_id, 'owner');
  perform 1 from public.patient where id = p_patient_id for update;  -- serialise owner changes
  if not exists (select 1 from public.patient_access
                  where patient_id = p_patient_id and user_id = p_user_id and revoked_at is null) then
    raise exception 'That user has no access to this patient.' using errcode = 'P0002';
  end if;
  if (select count(*) from public.patient_access
       where patient_id = p_patient_id and role = 'owner' and revoked_at is null and user_id <> p_user_id) = 0 then
    raise exception 'A patient must keep at least one owner.' using errcode = '22023';
  end if;
  update public.patient_access set revoked_at = now(), revoked_by = auth.uid()
   where patient_id = p_patient_id and user_id = p_user_id and revoked_at is null;
end;
$$;

commit;
