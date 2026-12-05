// Shared dose-check vectors (packages/dose-engine/vectors/*.json, read-only here), compared with
// the database implementation per the contract in vectors/README.md.
//
// Each vector carries its own server time ("now"), which can be later than the real clock, so
// fixtures are inserted directly as the database owner (no approved action would accept them) and
// the check is called through public._dose_check(regimen, units, at, now): the exact function
// check_dose and log_dose call with now(). Vector ids are mapped to UUIDs that sort in the same
// order as the strings, so tie-breaks by id compare like for like.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boot, id } from './lib.mjs';
import { seedCheckInput } from './vector-seed.mjs';

const dir = fileURLToPath(new URL('../../packages/dose-engine/vectors/', import.meta.url));
const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d+-.*\.json$/.test(f)).sort() : [];
const OWNER = id(1);
let db;

before(async () => {
  db = await boot({ users: [OWNER] });
});

test('shared vectors directory is present', () => {
  assert.ok(files.length > 0, `no vectors found in ${dir}`);
});

const ms = (s) => (s == null ? null : Date.parse(s));
const num = (n) => (n == null ? n : Number(n));

function normalise(result, back) {
  const name = (u) => (u == null ? null : back.get(u) ?? `unmapped:${u}`);
  return {
    within_recorded_limits: result.within_recorded_limits,
    next_allowed_at: ms(result.next_allowed_at),
    reasons: result.reasons.map((r) => ({
      rule: r.rule,
      limit_id: name(r.limit_id),
      source: r.source,
      earliest_at: ms(r.earliest_at),
      later_event_id: name(r.later_event_id ?? null),
    })),
    totals: result.totals.map((t) => ({
      ingredient: t.ingredient,
      window_hours: num(t.window_hours),
      used_mg: num(t.used_mg),
      proposed_mg: num(t.proposed_mg),
      max_mg: num(t.max_mg),
      contributing_dose_ids: t.contributing_dose_ids.map(name),
    })),
    warnings: result.warnings,
  };
}

function normaliseExpected(result) {
  return {
    within_recorded_limits: result.within_recorded_limits,
    next_allowed_at: ms(result.next_allowed_at),
    reasons: result.reasons.map((r) => ({
      rule: r.rule, limit_id: r.limit_id ?? null, source: r.source, earliest_at: ms(r.earliest_at),
      later_event_id: r.later_event_id ?? null,
    })),
    totals: result.totals.map((t) => ({
      ingredient: t.ingredient, window_hours: num(t.window_hours), used_mg: num(t.used_mg),
      proposed_mg: num(t.proposed_mg), max_mg: num(t.max_mg), contributing_dose_ids: t.contributing_dose_ids,
    })),
    warnings: result.warnings,
  };
}

files.forEach((file, i) => {
  const v = JSON.parse(readFileSync(dir + file, 'utf8'));
  test(`vector ${file}`, async () => {
    const { map, back } = await seedCheckInput(db, v.input, (i + 1) * 1000, OWNER);
    const pr = v.input.proposed;
    let result;
    let error;
    try {
      result = (await db.query(`select public._dose_check($1, $2, $3::timestamptz, $4::timestamptz) as r`,
        [map.get(pr.regimen_id), String(pr.units), pr.at ?? null, v.input.now])).rows[0].r;
    } catch (e) {
      error = e.code === 'MW001' ? 'future_dated' : `${e.code}: ${e.message}`;
    }
    if (v.expected.error) {
      assert.equal(error, v.expected.error, v.description);
      return;
    }
    assert.equal(error, undefined, `unexpected error: ${error}`);
    for (const r of result.reasons) assert.ok(typeof r.detail === 'string' && r.detail.length > 0, 'detail must be non-empty');
    assert.deepEqual(normalise(result, back), normaliseExpected(v.expected.result), v.description);
  });
});
