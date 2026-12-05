import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDose, FutureDatedError, ingredientTotals, nextAllowedAt } from "../src/index.ts";
import { baseInput, ev } from "./fixtures.ts";

test("proposed time and units default to now and units_per_dose", () => {
  const r = checkDose(baseInput({ proposed: { regimen_id: "reg-para" } }));
  assert.equal(r.next_allowed_at, "2026-12-05T12:00:00Z");
  assert.equal(r.totals[0]?.proposed_mg, 1000);
});

test("future-dated proposals throw FutureDatedError; nextAllowedAt does too", () => {
  const input = baseInput({ proposed: { regimen_id: "reg-para", at: "2026-12-05T12:05:00.001Z" } });
  assert.throws(() => checkDose(input), FutureDatedError);
  assert.throws(() => nextAllowedAt(input), FutureDatedError);
});

test("the dose check never sees a midnight: a window straddling local midnight is rolling", () => {
  const events = [ev("a", "reg-para", "2026-12-04T13:30:00Z", 2), ev("b", "reg-para", "2026-12-04T18:00:00Z", 2),
    ev("c", "reg-para", "2026-12-04T23:00:00Z", 2), ev("d", "reg-para", "2026-12-05T04:00:00Z", 2)];
  const r = checkDose(baseInput({ events, proposed: { regimen_id: "reg-para", units: 2, at: "2026-12-05T12:00:00Z" } }));
  assert.equal(r.within_recorded_limits, false);
  assert.equal(r.next_allowed_at, "2026-12-05T13:30:00Z");
});

test("min interval and window both block: next allowed is when both pass", () => {
  const events = [ev("a", "reg-para", "2026-12-04T12:30:00Z", 2), ev("b", "reg-para", "2026-12-04T18:00:00Z", 2),
    ev("c", "reg-para", "2026-12-05T00:00:00Z", 2), ev("d", "reg-para", "2026-12-05T10:00:00Z", 2)];
  const r = checkDose(baseInput({ events }));
  assert.deepEqual(r.reasons.map((x) => [x.rule, x.earliest_at]), [
    ["min_interval", "2026-12-05T14:00:00Z"],
    ["ingredient_window", "2026-12-05T12:30:00Z"],
  ]);
  assert.equal(r.next_allowed_at, "2026-12-05T14:00:00Z");
  assert.match(r.reasons[0]!.detail, /2026-12-05T10:00:00Z \+ minimum interval of 240 min = 2026-12-05T14:00:00Z/);
  assert.match(r.reasons[1]!.detail, /4000 mg recorded \+ 1000 mg proposed = 5000 mg, more than the recorded maximum of 4000 mg/);
  assert.equal(r.reasons[0]!.source, "Dr X, 2026-03-03");
});

test("ingredientTotals gives display totals with sources and unlimited ingredients", () => {
  const input = baseInput({
    events: [ev("a", "reg-para", "2026-12-05T02:00:00Z", 2), ev("b", "reg-codpara", "2026-12-05T08:00:00Z", 2),
      ev("old", "reg-para", "2026-12-04T11:59:59Z", 2), ev("v", "reg-para", "2026-12-05T09:00:00Z", 2, { voided: true })],
  });
  const t = ingredientTotals({ ...input, at: "2026-12-05T12:00:00Z" });
  assert.deepEqual(t, {
    totals: [{ ingredient: "paracetamol", window_hours: 24, limit_id: "lim-para", source: "Dr X, 2026-03-03",
      used_mg: 2000, max_mg: 4000, contributing_dose_ids: ["a", "b"] }],
    no_limit_recorded: ["codeine"],
  });
});
