-- =============================================================================================
-- medweb 0006: function privilege sweep. Runs last (and again on every re-run), so a function
-- added in any migration is closed to clients unless it is on this list.
--   * anon may execute nothing in public.
--   * authenticated may execute the approved actions and the few helpers that row-level
--     security, CHECK constraints and SECURITY INVOKER actions call on the caller's behalf.
--   * Trigger functions and internal helpers (names starting with "_") are executable by no one
--     but their owner; triggers fire regardless of EXECUTE rights.
-- tests/security.test.mjs holds the same list and fails if the two drift apart.
-- Idempotent.
-- =============================================================================================
begin;

do $$
declare
  f record;
  client_callable constant text[] := array[
    -- approved actions
    'create_patient', 'grant_patient_access', 'revoke_patient_access',
    'add_medication', 'start_regimen', 'change_regimen', 'stop_regimen', 'set_dose_limit',
    'check_dose', 'log_dose', 'void_record', 'log_symptom_entry', 'log_measurement',
    'patient_timeline', 'thread_story',
    -- helpers that run with the caller's rights (RLS policies, CHECK constraints, invoker actions);
    -- each only answers about the caller or about its own argument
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

-- Table-level privileges row-level security cannot cover. Nothing in public is for anon.
revoke truncate, trigger, references on all tables in schema public from anon, authenticated;
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon, authenticated;
revoke delete on all tables in schema public from authenticated;

commit;
