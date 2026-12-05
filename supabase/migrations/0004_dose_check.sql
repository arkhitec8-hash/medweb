-- =============================================================================================
-- medweb 0004: the dose check (docs/dose-rules.md is the specification; rule numbers below refer
-- to "The check" section there; the comparison contract is packages/dose-engine/vectors/README.md)
-- and the two approved actions that use it: check_dose (read-only preview) and log_dose.
--
-- Readings chosen where the spec leaves room (the more conservative option each time):
--   * "This regimen" for rule 1 and rule 7 means every row of one supersession chain
--     (lineage_id): changing a regimen must not reset its minimum interval.
--   * A regimen-scope limit counts every regimen of the same product (spec "Further definitions");
--     superseded rows share the product, so they are covered too.
--   * An excluded regimen's proposed dose adds 0 mg (rule 3); if the ingredient total is already
--     over a limit from other regimens, used + 0 > max still blocks (the arithmetic, literally).
--   * Rule 6 (future_dated) is enforced by check_dose as well as log_dose.
--   * next_allowed_at is reported even when the dose is within limits (it is then t itself).
--   * reasons[] carries "later_event_id" (vectors/README.md) only when a recorded dose after t
--     makes that rule fail.
--   * Only events that can matter are loaded: for a window, events after t - window; for the
--     interval, events after t - interval (later events always, rules 1, 4 and 5).
--   * All interval arithmetic uses absolute intervals (minutes/hours, never 'days'), so a
--     daylight-saving change in any session time zone cannot shift a result.
--
-- How next_allowed_at (rule 4) is found. With later events counted the rules are not monotone in
-- time, so it is a search. Every rule changes between pass and fail only at instants of the form
-- e, e +/- window or e +/- interval (e = a counted event), and every passing stretch starts with
-- its first instant included. So the earliest passing instant >= t is t itself or one of those
-- candidates: they are tried in ascending order. Each blocking reason's earliest_at is the same
-- search for that rule alone.
-- Idempotent.
-- =============================================================================================
begin;

-- Source string: the non-empty parts of the rule source joined by ", " in the order prescriber,
-- date, note ("Dr X, 2026-03-03"). Empty when nothing was recorded; nothing is invented.
create or replace function public._source_label(p_prescriber text, p_date date, p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select concat_ws(', ', nullif(btrim(p_prescriber), ''), to_char(p_date, 'YYYY-MM-DD'), nullif(btrim(p_text), ''));
$$;

-- Plain number for amounts in messages and JSON (1000.0 -> 1000).
create or replace function public._num(n numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select trim_scale(n);
$$;

-- Serialises everything that can change the outcome of a dose check for one patient (logging,
-- voiding a dose, changing a regimen or limit). Transaction-scoped advisory lock.
create or replace function public._lock_patient_doses(p_patient_id uuid)
returns void
language sql
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('medweb.dose:' || p_patient_id::text, 0));
$$;

-- One limit at instant s. The limit's counted events are the elements of (p_at, p_amt) whose
-- p_lim entry is k.
--   back_ok:  rule 2, the window ending at s: events in (s - w, s] + proposed <= max
--   later_at, later_id: rule 5, the earliest (by time, then id) later counted event e
--             (s < e < s + w) whose own window (e - w, e] plus the proposed dose exceeds max;
--             null when there is none. Checked on every check, not only back-dated ones.
drop function if exists public._window_state(int[], timestamptz[], numeric[], int, interval, numeric, numeric, timestamptz);
create or replace function public._window_state(
  p_lim int[], p_id uuid[], p_at timestamptz[], p_amt numeric[], k int, w interval, mx numeric, prop numeric, s timestamptz,
  out back_ok boolean, out later_at timestamptz, out later_id uuid)
language sql
stable
set search_path = ''
as $$
  with ev as (select u.i, u.a, u.m from unnest(p_lim, p_id, p_at, p_amt) as u (l, i, a, m) where u.l = k),
  later as (
    select e.a, e.i from ev e
     where e.a > s and e.a < s + w
       and (select coalesce(sum(x.m), 0) from ev x where x.a > e.a - w and x.a <= e.a) + prop > mx
     order by e.a, e.i
     limit 1)
  select
    (select coalesce(sum(ev.m), 0) from ev where ev.a > s - w and ev.a <= s) + prop <= mx,
    (select a from later),
    (select i from later);
$$;

-- Rule 1 at instant s: no taken event within (s - interval, s + interval). Returns the nearest
-- blocking event (for the message), or null when the rule passes.
create or replace function public._interval_blocker(p_at timestamptz[], iv interval, s timestamptz)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select a from unnest(p_at) a where a > s - iv and a < s + iv order by abs(extract(epoch from a - s)), a limit 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- The check. Internal: callers have already checked access. p_now is the server time (now() from
-- every approved action; the shared test vectors pass their own). Left VOLATILE on purpose: inside
-- log_dose it must take a fresh snapshot after the patient lock is acquired.
-- ---------------------------------------------------------------------------------------------
drop function if exists public._dose_check(uuid, numeric, timestamptz);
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
     where l.patient_id = r.patient_id and l.voided_at is null and l.superseded_by_id is null
       and ((l.scope = 'ingredient' and mi.id is not null)
            or (l.scope = 'regimen' and lr.medication_id = r.medication_id))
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
      -- Regimen scope: every regimen of the same product, counted in units or in mg of the named
      -- ingredient.
      prop := case when lim.unit = 'mg' then p_units * lim.own_strength else p_units end;
      select ev_lim || coalesce(array_agg(n order by e.taken_at, e.id), '{}'),
             ev_id || coalesce(array_agg(e.id order by e.taken_at, e.id), '{}'),
             ev_at || coalesce(array_agg(e.taken_at order by e.taken_at, e.id), '{}'),
             ev_amt || coalesce(array_agg(case when lim.unit = 'mg' then e.units * lim.own_strength else e.units end
                                          order by e.taken_at, e.id), '{}')
        into ev_lim, ev_id, ev_at, ev_amt
        from public.dose_event e
        join public.regimen rg on rg.id = e.regimen_id
       where e.patient_id = r.patient_id and rg.medication_id = r.medication_id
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
-- check_dose: read-only preview, any role on the patient.
-- ---------------------------------------------------------------------------------------------
create or replace function public.check_dose(p_regimen_id uuid, p_units numeric, p_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  pid uuid;
begin
  select patient_id into pid from public.regimen where id = p_regimen_id;
  perform public.require_patient_access(pid, 'viewer');
  return public._dose_check(p_regimen_id, p_units, coalesce(p_at, now()), now());
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- log_dose: carer or owner. Runs the check inside the same transaction, under a per-patient lock,
-- refuses an over-limit dose unless acknowledged, and stores the result on the row.
-- Returns {"dose_event_id": ..., "check": <result or null for skipped>}.
-- ---------------------------------------------------------------------------------------------
create or replace function public.log_dose(
  p_regimen_id uuid,
  p_units numeric,
  p_taken_at timestamptz default null,
  p_time_zone text default null,
  p_status text default 'taken',
  p_note text default null,
  p_acknowledge_over_limit boolean default false,
  p_source text default 'manual',
  p_source_document_id uuid default null)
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
                                 check_result, acknowledged_over_limit, source, source_document_id, created_by)
  values (new_id, r.patient_id, r.id, t, tz, p_units, p_status, auth.uid(), p_note,
          res, p_status = 'taken' and not within, coalesce(p_source, 'manual'), p_source_document_id, auth.uid());

  return jsonb_build_object('dose_event_id', new_id, 'check', res);
end;
$$;

commit;
