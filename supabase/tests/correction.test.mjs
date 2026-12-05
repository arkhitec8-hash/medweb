// correct_medication: a corrected product supersedes the old one; regimens move only through
// change_regimen; the dose check treats every version as one product.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, actor, id } from './lib.mjs';
import { share } from './fixtures.mjs';

const OWNER = id(1);
const VIEWER = id(2);
const H = 3600_000;
let as, tryAs, val, sql;

before(async () => {
  const db = await boot({ users: [OWNER, VIEWER] });
  ({ as, tryAs, val, sql } = actor(db));
});

async function setup() {
  const p = await val(OWNER, `select create_patient('UTC')`);
  // Entered wrongly as 50 mg per tablet; the pack says 500.
  const m = await val(OWNER, `select add_medication($1, 'Paracetamol 500', 'tablet', 'immediate', 'tablet', '[{"name":"paracetamol","strength_mg_per_unit":50}]')`, [p]);
  const r = await val(OWNER, `select start_regimen($1, '{"kind":"as_needed","as_needed_reason":"pain","units_per_dose":2,"min_interval_minutes":240,"rule_prescriber":"Dr Example"}')`, [m]);
  return { p, m, r };
}

test('correct_medication keeps the old row, marks it superseded, and makes a new version of the same product', async () => {
  const { p, m } = await setup();
  const m2 = await val(OWNER, `select correct_medication($1, '[{"name":"Paracetamol","strength_mg_per_unit":500}]', 'strength typed wrongly')`, [m]);
  const rows = (await sql(`select id, superseded_by_id, supersedes_id, product_lineage_id, correction_reason, voided_at
                             from medication where patient_id = $1 order by created_at, id`, [p])).rows;
  const old = rows.find((x) => x.id === m);
  const neu = rows.find((x) => x.id === m2);
  assert.equal(old.superseded_by_id, m2);
  assert.equal(old.voided_at, null);
  assert.equal(neu.supersedes_id, m);
  assert.equal(neu.product_lineage_id, old.product_lineage_id);
  assert.equal(neu.correction_reason, 'strength typed wrongly');
  assert.equal(Number(await val(OWNER, `select strength_mg_per_unit from medication_ingredient where medication_id = $1`, [m2])), 500);
  assert.equal(Number(await val(OWNER, `select strength_mg_per_unit from medication_ingredient where medication_id = $1`, [m])), 50);
  // Only the current version can be corrected, with a reason, by a carer or owner.
  assert.equal((await tryAs(OWNER, `select correct_medication($1, '[{"name":"x","strength_mg_per_unit":1}]', 'again')`, [m])).code, '22023');
  assert.equal((await tryAs(OWNER, `select correct_medication($1, '[{"name":"x","strength_mg_per_unit":1}]', ' ')`, [m2])).code, '22023');
  await share(val, OWNER, p, VIEWER, 'viewer');
  assert.equal((await tryAs(VIEWER, `select correct_medication($1, '[{"name":"x","strength_mg_per_unit":1}]', 'x')`, [m2])).code, '42501');
  // The supersession columns cannot be changed by anyone but correct_medication.
  assert.equal((await tryAs(OWNER, `update medication set superseded_by_id = null, superseded_at = null where id = $1`, [m])).code, '42501');
});

test('regimens move to the corrected product only through change_regimen; limits and interval carry over', async () => {
  const { p, m, r } = await setup();
  await val(OWNER, `select set_dose_limit($1, 'regimen', 24, 8, 'unit', null, $2, 'Pack label')`, [p, r]);
  await val(OWNER, `select set_dose_limit($1, 'ingredient', 24, 4000, 'mg', 'paracetamol', null, 'Dr Example')`, [p]);
  await val(OWNER, `select log_dose($1, 6, $2::timestamptz)`, [r, new Date(Date.now() - 5 * H).toISOString()]);
  await val(OWNER, `select log_dose($1, 1, $2::timestamptz)`, [r, new Date(Date.now() - 1 * H).toISOString()]);
  const m2 = await val(OWNER, `select correct_medication($1, '[{"name":"paracetamol","strength_mg_per_unit":500}]', 'strength typed wrongly')`, [m]);
  // The regimen still points at the old version until it is changed.
  assert.equal(await val(OWNER, `select medication_id from regimen where id = $1`, [r]), m);
  // An unrelated product is refused.
  const other = await val(OWNER, `select add_medication($1, 'Other', 'tablet', 'immediate', 'tablet', '[{"name":"ibuprofen","strength_mg_per_unit":200}]')`, [p]);
  assert.equal((await tryAs(OWNER, `select change_regimen($1, $2)`, [r, JSON.stringify({ medication_id: other })])).code, '22023');
  const r2 = await val(OWNER, `select change_regimen($1, $2, 'product corrected')`, [r, JSON.stringify({ medication_id: m2 })]);
  assert.equal(await val(OWNER, `select medication_id from regimen where id = $1`, [r2]), m2);
  const res = await val(OWNER, `select check_dose($1, 2)`, [r2]);
  // Minimum interval: the dose 1 h ago under the old version still counts.
  assert.equal(res.reasons[0].rule, 'min_interval');
  // Regimen-scope limit set on the old regimen applies to the new version: 6 + 1 + 2 = 9 > 8.
  const reg = res.reasons.find((x) => x.rule === 'regimen_window');
  assert.ok(reg, JSON.stringify(res.reasons));
  // Ingredient totals: past doses keep the strength recorded when they were taken (7 x 50 mg);
  // the proposed dose uses the corrected strength (2 x 500 mg).
  assert.deepEqual([res.totals[0].used_mg, res.totals[0].proposed_mg], [350, 1000]);
  // A new limit on the corrected regimen supersedes the one set on the old version of the product.
  await val(OWNER, `select set_dose_limit($1, 'regimen', 24, 10, 'unit', null, $2, 'Pack label')`, [p, r2]);
  const after = await val(OWNER, `select check_dose($1, 2)`, [r2]);
  assert.ok(!after.reasons.some((x) => x.rule === 'regimen_window'), 'only the newer limit (10) applies: 9 <= 10');
});
