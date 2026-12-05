// Dose rule tests: one or more tests per numbered rule in docs/dose-rules.md, run against
// check_dose / log_dose in a freshly migrated PGlite database. All fixtures are synthetic.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';

const OWNER = id(1);
const H = 3600_000;
const MIN = 60_000;
let db, as, val, tryAs;

// A fixed "now" for the test file, whole seconds, one minute in the past so that checks at NOW
// are neither future-dated nor back-dated (back-dated means more than 5 minutes before server time).
const NOW = Math.floor(Date.now() / 1000) * 1000 - MIN;
const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const iso = (s) => new Date(s).toISOString().replace('.000Z', 'Z');

before(async () => {
  db = await boot({ users: [OWNER] });
  ({ as, val, tryAs } = actor(db));
});

// ---- fixture helpers (all through approved actions, as the owner) ----------------------------
const patient = (tz = 'UTC') => val(OWNER, `select create_patient($1)`, [tz]);
const medication = (p, name, ingredients, unit = 'tablet', form = 'tablet') =>
  val(OWNER, `select add_medication($1, $2, $3, 'immediate', $4, $5)`, [p, name, form, unit, JSON.stringify(ingredients)]);
const regimen = (m, fields) =>
  val(OWNER, `select start_regimen($1, $2)`, [m, JSON.stringify({ kind: 'as_needed', as_needed_reason: 'pain', units_per_dose: 2, ...fields })]);
const limit = (p, { scope = 'ingredient', window = 24, max, unit = 'mg', ingredient = scope === 'ingredient' ? 'paracetamol' : null, regimenId = null, by = 'Dr Example', date = '2026-03-03' }) =>
  val(OWNER, `select set_dose_limit($1, $2, $3, $4, $5, $6, $7, $8, $9::date)`, [p, scope, window, max, unit, ingredient, regimenId, by, date]);
const log = async (r, units, when, ack = false) =>
  (await val(OWNER, `select log_dose($1, $2, $3::timestamptz, null, 'taken', null, $4)`, [r, units, when, ack]));
const check = (r, units, when) => val(OWNER, `select check_dose($1, $2, $3::timestamptz)`, [r, units, when]);
const voidRec = (table, rid, reason = 'entered by mistake') => val(OWNER, `select void_record($1, $2, $3)`, [table, rid, reason]);

// Panadol-like product (500 mg paracetamol per tablet) with an as-needed regimen.
async function paracetamolSetup({ interval = null, counts = true, tz = 'UTC' } = {}) {
  const p = await patient(tz);
  const m = await medication(p, 'Paracetamol 500', [{ name: 'Paracetamol', strength_mg_per_unit: 500 }]);
  const r = await regimen(m, interval ? { min_interval_minutes: interval, rule_prescriber: 'Dr Example', rule_date: '2026-03-03' } : {});
  return { p, m, r, counts };
}

// ---- result shape ------------------------------------------------------------------------------
test('result has exactly the documented shape', async () => {
  const { p, r } = await paracetamolSetup({ interval: 240 });
  await limit(p, { max: 4000 });
  await log(r, 2, at(-1 * H));
  const res = await check(r, 2, at(0));
  assert.deepEqual(Object.keys(res).sort(), ['next_allowed_at', 'reasons', 'totals', 'warnings', 'within_recorded_limits']);
  assert.equal(res.reasons.length, 1);
  assert.deepEqual(Object.keys(res.reasons[0]).sort(), ['detail', 'earliest_at', 'limit_id', 'rule', 'source']);
  assert.deepEqual(Object.keys(res.totals[0]).sort(), ['contributing_dose_ids', 'ingredient', 'max_mg', 'proposed_mg', 'used_mg', 'window_hours']);
  assert.match(res.next_allowed_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  for (const reason of res.reasons) assert.doesNotMatch(reason.detail, /safe/i);
});

// ---- rule 1: minimum interval ---------------------------------------------------------------------
test('rule 1: minimum interval blocks until last dose + interval, then allows', async () => {
  const { r } = await paracetamolSetup({ interval: 240 });
  const first = at(-6 * H);
  await log(r, 2, first);
  const tooSoon = await check(r, 2, at(-3 * H));
  assert.equal(tooSoon.within_recorded_limits, false);
  assert.equal(tooSoon.reasons[0].rule, 'min_interval');
  assert.equal(tooSoon.reasons[0].limit_id, null);
  assert.equal(tooSoon.reasons[0].source, 'Dr Example, 2026-03-03');
  assert.equal(tooSoon.reasons[0].earliest_at, iso(at(-2 * H)));
  assert.equal(tooSoon.next_allowed_at, iso(at(-2 * H)));
  const oneSecondEarly = await check(r, 2, at(-2 * H - 1000));
  assert.equal(oneSecondEarly.within_recorded_limits, false);
  const exactly = await check(r, 2, at(-2 * H));
  assert.equal(exactly.within_recorded_limits, true);
  assert.deepEqual(exactly.reasons, []);
  assert.equal(exactly.next_allowed_at, iso(at(-2 * H)));
});

test('rule 1: a changed regimen keeps the interval of the one it supersedes', async () => {
  const { r } = await paracetamolSetup({ interval: 240 });
  await log(r, 2, at(-1 * H));
  const r2 = await val(OWNER, `select change_regimen($1, '{"units_per_dose": 1}', 'dose reduced')`, [r]);
  const res = await check(r2, 1, at(0));
  assert.equal(res.within_recorded_limits, false);
  assert.equal(res.reasons[0].rule, 'min_interval');
  assert.equal(res.next_allowed_at, iso(at(3 * H)));
});

// ---- rule 2: rolling windows -------------------------------------------------------------------
test('rule 2: the 24 h window is rolling and does not reset at midnight', async () => {
  const { p, r } = await paracetamolSetup({ tz: 'Australia/Sydney' });
  await limit(p, { max: 4000 });
  // Four 1000 mg doses on the evening of a UTC day three days ago, then a proposal just after
  // midnight UTC (and well after midnight in Sydney): the window still holds 4000 mg.
  const day = new Date(NOW - 3 * 24 * H);
  const d0 = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const t = (h, m = 0) => new Date(d0 + h * H + m * MIN).toISOString();
  for (const when of [t(20), t(22), t(23), t(23, 30)]) await log(r, 2, when);
  const afterMidnight = await check(r, 2, t(24, 30));
  assert.equal(afterMidnight.within_recorded_limits, false);
  assert.equal(afterMidnight.totals[0].used_mg, 4000);
  assert.equal(afterMidnight.reasons[0].rule, 'ingredient_window');
  // The 20:00 dose leaves the window at 20:00 the next day.
  assert.equal(afterMidnight.next_allowed_at, iso(t(44)));
  assert.equal((await check(r, 2, t(44))).within_recorded_limits, true);
  assert.equal((await check(r, 2, t(43, 59))).within_recorded_limits, false);
});

test('rule 2: exactly reaching the limit is within it; one unit over is not', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { max: 4000 });
  await log(r, 6, at(-5 * H)); // 3000 mg
  assert.equal((await check(r, 2, at(0))).within_recorded_limits, true);  // 4000
  assert.equal((await check(r, 3, at(0))).within_recorded_limits, false); // 4500
});

test('rule 2: a regimen-scoped limit counts units of that product', async () => {
  const { p, r } = await paracetamolSetup();
  const lim = await limit(p, { scope: 'regimen', regimenId: r, unit: 'unit', max: 6, by: 'Pack label', date: null });
  await log(r, 2, at(-6 * H));
  await log(r, 2, at(-3 * H));
  const res = await check(r, 3, at(0));
  assert.equal(res.within_recorded_limits, false);
  assert.equal(res.reasons[0].rule, 'regimen_window');
  assert.equal(res.reasons[0].limit_id, lim);
  assert.equal(res.reasons[0].source, 'Pack label');
  assert.equal(res.next_allowed_at, iso(at(18 * H)));
  assert.deepEqual(res.totals, [], 'regimen limits are not ingredient totals');
  // No patient-wide limit for paracetamol is recorded, so the warning shows.
  assert.ok(res.warnings.includes('no_limit_recorded'));
});

// ---- rule 3: ingredient totals -----------------------------------------------------------------
test('rule 3: one ingredient is totalled across two products', async () => {
  const p = await patient();
  const panadol = await medication(p, 'Paracetamol 500', [{ name: 'paracetamol', strength_mg_per_unit: 500 }]);
  const combo = await medication(p, 'Paracetamol/codeine', [
    { name: 'Paracetamol', strength_mg_per_unit: 500 },
    { name: 'Codeine Phosphate', strength_mg_per_unit: 8 }]);
  const rA = await regimen(panadol, {});
  const rB = await regimen(combo, {});
  await limit(p, { max: 4000, ingredient: 'paracetamol' });
  const d1 = (await log(rA, 2, at(-10 * H))).dose_event_id;
  const d2 = (await log(rA, 2, at(-6 * H))).dose_event_id;
  const d3 = (await log(rA, 2, at(-2 * H))).dose_event_id;
  const ok = await check(rB, 2, at(0));
  assert.equal(ok.within_recorded_limits, true);
  assert.deepEqual(ok.totals, [{ ingredient: 'paracetamol', window_hours: 24, used_mg: 3000, proposed_mg: 1000, max_mg: 4000,
                                 contributing_dose_ids: [d1, d2, d3] }]);
  const over = await check(rB, 3, at(0));
  assert.equal(over.within_recorded_limits, false);
  assert.equal(over.reasons[0].rule, 'ingredient_window');
  assert.equal(over.totals[0].proposed_mg, 1500);
  // 3000 + 1500 > 4000; once the -10 h dose leaves (at +14 h) 2000 + 1500 fits.
  assert.equal(over.next_allowed_at, iso(at(14 * H)));
  // Codeine has no patient-wide limit recorded: the warning shows even though paracetamol's does.
  assert.ok(over.warnings.includes('no_limit_recorded'));
  assert.ok(!ok.totals.some((x) => x.ingredient === 'codeine'));
  // The combination product's own paracetamol counts when checking the plain product.
  await log(rB, 2, at(-1 * H));
  const after = await check(rA, 1, at(0));
  assert.equal(after.totals[0].used_mg, 4000);
  assert.equal(after.within_recorded_limits, false);
});

test('rule 3: a regimen excluded from ingredient totals (with recorded authority) is left out', async () => {
  const p = await patient();
  const tabs = await medication(p, 'Paracetamol 500', [{ name: 'paracetamol', strength_mg_per_unit: 500 }]);
  const iv = await medication(p, 'Paracetamol infusion', [{ name: 'paracetamol', strength_mg_per_unit: 10 }], 'mL', 'injection');
  const rTabs = await regimen(tabs, {});
  // Exclusion without who/why is refused by the database.
  const refused = await tryAs(OWNER, `select start_regimen($1, '{"kind":"scheduled","schedule_times":["08:00"],"units_per_dose":100,"counts_toward_ingredient_total":false}')`, [iv]);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, '23514');
  const rIv = await regimen(iv, { kind: 'scheduled', as_needed_reason: undefined, schedule_times: ['08:00', '20:00'], units_per_dose: 100,
                                  counts_toward_ingredient_total: false, exclusion_authorised_by: 'Dr Ward', exclusion_reason: 'inpatient infusion counted by ward' });
  await limit(p, { max: 4000 });
  await log(rIv, 100, at(-3 * H)); // 1000 mg, excluded
  await log(rTabs, 6, at(-2 * H)); // 3000 mg
  const res = await check(rTabs, 2, at(0));
  assert.equal(res.within_recorded_limits, true);
  assert.equal(res.totals[0].used_mg, 3000);
  assert.equal(res.totals[0].contributing_dose_ids.length, 1);
  // The excluded regimen's proposed dose adds 0 mg; the ingredient limit is still listed.
  const ivRes = await check(rIv, 100, at(0));
  assert.equal(ivRes.within_recorded_limits, true);
  assert.equal(ivRes.totals.length, 1);
  assert.equal(ivRes.totals[0].proposed_mg, 0);
  assert.equal(ivRes.totals[0].used_mg, 3000);
  assert.ok(!ivRes.warnings.includes('no_limit_recorded'));
});

test('rule 2/3: several limits with different windows are all applied', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { window: 24, max: 4000 });
  await limit(p, { window: 168, max: 20000, by: 'Dr Weekly' });
  // 3000 mg every 24 h for six days: 18000 mg in the 168 h window, none in the last 24 h.
  for (const h of [150, 126, 102, 78, 54, 30]) await log(r, 6, at(-h * H));
  const fits = await check(r, 4, at(0)); // 2000 mg: 24 h -> 2000, 168 h -> 20000
  assert.equal(fits.within_recorded_limits, true);
  assert.deepEqual(fits.totals.map((x) => [x.window_hours, x.used_mg, x.max_mg]), [[24, 0, 4000], [168, 18000, 20000]]);
  const over = await check(r, 6, at(0)); // 3000 mg: 168 h -> 21000
  assert.equal(over.within_recorded_limits, false);
  assert.equal(over.reasons.length, 1);
  assert.equal(over.reasons[0].source, 'Dr Weekly, 2026-03-03');
  assert.equal(over.reasons[0].earliest_at, iso(at(18 * H))); // the -150 h dose leaves the 168 h window
  assert.equal(over.next_allowed_at, iso(at(18 * H)));
  // Setting a new 24 h limit supersedes the old 24 h one but leaves the 168 h limit in force.
  await limit(p, { window: 24, max: 2000, by: 'Dr Lower' });
  const after = await check(r, 6, at(0));
  assert.deepEqual(after.totals.map((x) => [x.window_hours, x.max_mg]), [[24, 2000], [168, 20000]]);
  assert.equal(after.reasons.length, 2);
});

// ---- rule 4: next allowed time -------------------------------------------------------------------
test('rule 4: next_allowed_at is the latest of every blocking rule, from when doses leave each window', async () => {
  const { p, r } = await paracetamolSetup({ interval: 240 });
  await limit(p, { max: 4000 });
  for (const h of [20, 10, 5]) await log(r, 2, at(-h * H));
  await log(r, 2, at(-1 * H)); // 4000 mg in window; last dose 1 h ago
  const res = await check(r, 4, at(0)); // 2000 mg: the -20 h and -10 h doses must leave -> +14 h
  assert.equal(res.within_recorded_limits, false);
  const byRule = Object.fromEntries(res.reasons.map((x) => [x.rule, x.earliest_at]));
  assert.equal(byRule.min_interval, iso(at(3 * H)));
  assert.equal(byRule.ingredient_window, iso(at(14 * H)));
  assert.equal(res.next_allowed_at, iso(at(14 * H)));
  // At that instant every rule passes. It lies in the future, which cannot be checked directly, so
  // check the same dose pattern shifted 14 h into the past: passes exactly there, not 1 s before.
  const { p: p2, r: r2 } = await paracetamolSetup({ interval: 240 });
  await limit(p2, { max: 4000 });
  for (const h of [34, 24, 19, 15]) await log(r2, 2, at(-h * H));
  assert.equal((await check(r2, 4, at(0))).within_recorded_limits, true);
  assert.equal((await check(r2, 4, at(-1000))).within_recorded_limits, false);
});

test('rule 4: next_allowed_at is null when the proposed units alone exceed a limit', async () => {
  const { p, r } = await paracetamolSetup({ interval: 240 });
  await limit(p, { max: 4000 });
  await log(r, 2, at(-1 * H));
  const res = await check(r, 10, at(0)); // 5000 mg on its own
  assert.equal(res.within_recorded_limits, false);
  assert.equal(res.next_allowed_at, null);
  const win = res.reasons.find((x) => x.rule === 'ingredient_window');
  assert.equal(win.earliest_at, null);
  assert.ok(res.reasons.find((x) => x.rule === 'min_interval').earliest_at);
});

// ---- no limit ------------------------------------------------------------------------------------
test('no limit recorded: the check says so and invents nothing', async () => {
  const { r } = await paracetamolSetup();
  for (let i = 0; i < 10; i++) await log(r, 4, at(-(10 - i) * H)); // 20 g of paracetamol, no limits
  const res = await check(r, 4, null); // t = server now: not back-dated
  assert.equal(res.within_recorded_limits, true);
  assert.deepEqual(res.reasons, []);
  assert.deepEqual(res.totals, []);
  assert.deepEqual(res.warnings, ['no_limit_recorded']);
});

// ---- rule 5: back-dated entries ----------------------------------------------------------------
test('rule 5: a back-dated dose that fits both ways is within limits, and later checks include it', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { max: 4000 });
  const later = await log(r, 4, at(-1 * H)); // 2000 mg, 1 h ago
  // Back-dated 2000 mg ten hours ago: nothing before it; the later dose's window holds 4000 mg.
  const back = await log(r, 4, at(-10 * H));
  assert.equal(back.check.within_recorded_limits, true);
  assert.deepEqual(back.check.warnings, ['backdated']);
  assert.equal(back.check.totals[0].used_mg, 0);
  // The later dose is not rejected or changed.
  const stored = (await db.query(`select voided_at, check_result from dose_event where id = $1`, [later.dose_event_id])).rows[0];
  assert.equal(stored.voided_at, null);
  assert.deepEqual(stored.check_result, later.check);
  // A check now reflects both.
  const now = await check(r, 1, at(0));
  assert.equal(now.totals[0].used_mg, 4000);
  assert.deepEqual(now.totals[0].contributing_dose_ids, [back.dose_event_id, later.dose_event_id]);
  assert.equal(now.within_recorded_limits, false);
});

test('rule 5: a back-dated dose is checked against the windows of later doses (later_event_id)', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { max: 4000 });
  const later = await log(r, 6, at(-1 * H)); // 3000 mg, 1 h ago
  // 1500 mg at -5 h: its own window holds nothing earlier, but the -1 h dose's window would hold 4500 mg.
  const res = await check(r, 3, at(-5 * H));
  assert.equal(res.within_recorded_limits, false);
  assert.equal(res.totals[0].used_mg, 0, 'totals show only the window ending at t');
  assert.equal(res.reasons[0].rule, 'ingredient_window');
  assert.equal(res.reasons[0].later_event_id, later.dose_event_id);
  // Before -1 h the later dose's window fails; from -1 h the window ending at t holds it until it
  // leaves at -1 h + 24 h.
  assert.equal(res.next_allowed_at, iso(at(23 * H)));
  assert.equal(res.reasons[0].earliest_at, iso(at(23 * H)));
  const refused = await tryAs(OWNER, `select log_dose($1, 3, $2::timestamptz)`, [r, at(-5 * H)]);
  assert.equal(refused.code, 'MW002');
  // 1000 mg fits both ways.
  assert.equal((await check(r, 2, at(-5 * H))).within_recorded_limits, true);
});

test('rule 1 is two-way: a later dose closer than the interval blocks a back-dated one', async () => {
  const { r } = await paracetamolSetup({ interval: 240 });
  const later = await log(r, 2, at(-2 * H));
  const res = await check(r, 2, at(-4 * H)); // 2 h before a recorded dose
  assert.equal(res.within_recorded_limits, false);
  assert.equal(res.reasons[0].rule, 'min_interval');
  assert.equal(res.reasons[0].later_event_id, later.dose_event_id);
  // Earliest instant >= t at least 4 h from the -2 h dose is +2 h.
  assert.equal(res.next_allowed_at, iso(at(2 * H)));
  assert.equal((await check(r, 2, at(-6 * H))).within_recorded_limits, true); // exactly 4 h before
});

// ---- rule 6: future-dated ------------------------------------------------------------------------
test('rule 6: more than 5 minutes ahead of server time is rejected', async () => {
  const { r } = await paracetamolSetup();
  const future = new Date(Date.now() + 10 * MIN).toISOString();
  const logged = await tryAs(OWNER, `select log_dose($1, 2, $2::timestamptz)`, [r, future]);
  assert.equal(logged.ok, false);
  assert.equal(logged.code, 'MW001');
  const checked = await tryAs(OWNER, `select check_dose($1, 2, $2::timestamptz)`, [r, future]);
  assert.equal(checked.code, 'MW001');
  const nearFuture = await log(r, 2, new Date(Date.now() + 2 * MIN).toISOString());
  assert.ok(nearFuture.dose_event_id);
  assert.equal((await db.query(`select count(*)::int n from dose_event where regimen_id = $1`, [r])).rows[0].n, 1);
});

// ---- rule 7: duplicate warning -------------------------------------------------------------------
test('rule 7: another taken dose within 2 minutes gives duplicate_recent (a warning, not a block)', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { max: 4000 });
  await log(r, 2, at(-30 * MIN));
  const dup = await check(r, 2, at(-29 * MIN));
  assert.equal(dup.within_recorded_limits, true);
  assert.deepEqual(dup.warnings, ['duplicate_recent', 'backdated']);
  const dupBefore = await check(r, 2, at(-32 * MIN));
  assert.ok(dupBefore.warnings.includes('duplicate_recent'));
  const apart = await check(r, 2, at(-27 * MIN));
  assert.ok(!apart.warnings.includes('duplicate_recent'));
  // Skipped doses are not "taken" and never count.
  await val(OWNER, `select log_dose($1, 2, $2::timestamptz, null, 'skipped')`, [r, at(-10 * MIN)]);
  assert.ok(!(await check(r, 2, at(-10 * MIN))).warnings.includes('duplicate_recent'));
  assert.equal((await check(r, 2, at(0))).totals[0].used_mg, 1000);
});

// ---- voided doses --------------------------------------------------------------------------------
test('voided doses are ignored by every rule', async () => {
  const { p, r } = await paracetamolSetup({ interval: 240 });
  await limit(p, { max: 4000 });
  const d = await log(r, 8, at(-1 * H));
  assert.equal((await check(r, 2, at(0))).within_recorded_limits, false);
  await voidRec('dose_event', d.dose_event_id);
  const res = await check(r, 2, at(0));
  assert.equal(res.within_recorded_limits, true);
  assert.equal(res.totals[0].used_mg, 0);
  assert.deepEqual(res.totals[0].contributing_dose_ids, []);
  assert.ok(!res.warnings.includes('duplicate_recent'));
});

// ---- principle 3: acknowledgement ------------------------------------------------------------------
test('an over-limit dose needs an explicit acknowledgement; the check result is stored with it', async () => {
  const { p, r } = await paracetamolSetup();
  await limit(p, { max: 4000 });
  await log(r, 7, at(-2 * H)); // 3500 mg
  const refused = await tryAs(OWNER, `select log_dose($1, 2, $2::timestamptz)`, [r, at(0)]);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'MW002');
  assert.equal(JSON.parse(refused.detail).within_recorded_limits, false);
  assert.equal((await db.query(`select count(*)::int n from dose_event where regimen_id = $1`, [r])).rows[0].n, 1);
  const logged = await log(r, 2, at(0), true);
  assert.equal(logged.check.within_recorded_limits, false);
  const row = (await db.query(`select acknowledged_over_limit, check_result from dose_event where id = $1`, [logged.dose_event_id])).rows[0];
  assert.equal(row.acknowledged_over_limit, true);
  assert.deepEqual(row.check_result, logged.check);
  // Acknowledging a dose that is within limits records no acknowledgement.
  const { r: r2 } = await paracetamolSetup();
  const fine = await log(r2, 2, at(0), true);
  assert.equal((await db.query(`select acknowledged_over_limit a from dose_event where id = $1`, [fine.dose_event_id])).rows[0].a, false);
});

// ---- time: daylight saving ---------------------------------------------------------------------------
test('a daylight-saving change in Australia/Sydney does not affect interval or window maths', async () => {
  // Sydney clocks went forward at 2025-10-05 02:00 AEST (= 2025-10-04T16:00Z) to 03:00 AEDT.
  // The session time zone is Sydney too, so any wall-clock or 'days' arithmetic would show.
  await db.exec(`set timezone = 'Australia/Sydney'`);
  try {
    const { p, r } = await paracetamolSetup({ interval: 240, tz: 'Australia/Sydney' });
    await limit(p, { max: 1000 });
    // 1000 mg at 20:00 AEST on Saturday 4 October.
    await val(OWNER, `select log_dose($1, 2, '2025-10-04T10:00:00Z', 'Australia/Sydney')`, [r]);
    // 23.5 real hours later is 20:30 AEDT on Sunday: 24.5 hours on the wall clock, but inside the window.
    const sunday = await check(r, 2, '2025-10-05T09:30:00Z');
    assert.equal(sunday.within_recorded_limits, false);
    assert.equal(sunday.next_allowed_at, '2025-10-05T10:00:00Z'); // 21:00 AEDT, exactly 24 real hours
    assert.equal((await check(r, 2, '2025-10-05T10:00:00Z')).within_recorded_limits, true);

    // Minimum interval across the change: dose at 01:30 AEST, 4 h interval -> 19:30Z = 06:30 AEDT
    // (a wall-clock calculation would wrongly say 05:30 AEDT).
    const { r: r2 } = await paracetamolSetup({ interval: 240, tz: 'Australia/Sydney' });
    await val(OWNER, `select log_dose($1, 2, '2025-10-04T15:30:00Z', 'Australia/Sydney')`, [r2]);
    const early = await check(r2, 2, '2025-10-04T18:45:00Z'); // 05:45 AEDT
    assert.equal(early.within_recorded_limits, false);
    assert.equal(early.next_allowed_at, '2025-10-04T19:30:00Z');

    // And when clocks go back (2025-04-06 03:00 AEDT -> 02:00 AEST, 2025-04-05T16:00Z).
    const { r: r3 } = await paracetamolSetup({ interval: 240, tz: 'Australia/Sydney' });
    await val(OWNER, `select log_dose($1, 2, '2025-04-05T14:30:00Z', 'Australia/Sydney')`, [r3]); // 01:30 AEDT
    const back = await check(r3, 2, '2025-04-05T17:45:00Z'); // 03:45 AEST: 2 h 15 m on the wall clock
    assert.equal(back.within_recorded_limits, false);
    assert.equal(back.next_allowed_at, '2025-04-05T18:30:00Z');
    assert.equal((await check(r3, 2, '2025-04-05T18:30:00Z')).within_recorded_limits, true);
    const stored = (await db.query(`select time_zone from dose_event where regimen_id = $1`, [r3])).rows[0];
    assert.equal(stored.time_zone, 'Australia/Sydney');
  } finally {
    await db.exec(`reset timezone`);
  }
});

// ---- concurrency ---------------------------------------------------------------------------------
test('log_dose serialises per patient: it holds the patient dose lock until commit', async () => {
  const { r } = await paracetamolSetup();
  await db.exec('begin');
  try {
    await log(r, 1, at(0));
    const locks = (await db.query(`select count(*)::int n from pg_locks where locktype = 'advisory' and granted and pid = pg_backend_pid()`)).rows[0].n;
    assert.equal(locks, 1);
  } finally {
    await db.exec('rollback');
  }
  assert.equal((await db.query(`select count(*)::int n from pg_locks where locktype = 'advisory'`)).rows[0].n, 0);
});

test('log_dose refuses to run under snapshot isolation, where the lock would not see a concurrent dose', async () => {
  const { r } = await paracetamolSetup();
  await db.exec('begin isolation level repeatable read');
  let err;
  try {
    await log(r, 1, at(0));
  } catch (e) {
    err = e;
  } finally {
    await db.exec('rollback');
  }
  assert.equal(err?.code, '25001');
});

test('stopped regimens accept back-dated doses from before the stop only', async () => {
  const { r } = await paracetamolSetup();
  await val(OWNER, `select stop_regimen($1, 'finished course', $2::timestamptz)`, [r, at(-2 * H)]);
  assert.ok((await log(r, 2, at(-3 * H))).dose_event_id);
  const after = await tryAs(OWNER, `select log_dose($1, 2, $2::timestamptz)`, [r, at(-1 * H)]);
  assert.equal(after.ok, false);
  assert.match(after.message, /stopped/);
});
