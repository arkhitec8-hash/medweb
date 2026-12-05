import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDose, describeResult } from "../src/index.ts";
import { loadVectors } from "./vectors.ts";
import { baseInput, ev, paraLimit } from "./fixtures.ts";

const FORBIDDEN = /safe/i;
// Advice phrasing that must never appear: the output states rules, not what to do with medicine.
const ADVICE = /\b(you (can|could|should|may) take|take (another|more|an extra|a double)|catch up|double (up|the|your)|skip (it|the next)|recommended)\b/i;

function allDescriptions(): string[] {
  const out: string[] = [];
  for (const v of loadVectors()) {
    if (!("result" in v.expected)) continue;
    const r = checkDose(v.input);
    for (const locale of ["en-AU", "en-GB", "en-US", "de-DE"]) {
      out.push(...describeResult(r, { locale, timeZone: "Australia/Sydney", limits: v.input.limits }));
    }
  }
  return out;
}

test("no description ever contains the word 'safe'", () => {
  const lines = allDescriptions();
  assert.ok(lines.length > 50);
  for (const l of lines) assert.doesNotMatch(l, FORBIDDEN, l);
});

test("no description gives advice on what to take", () => {
  for (const l of allDescriptions()) assert.doesNotMatch(l, ADVICE, l);
});

test("a blocked dose states the rule, its source, the arithmetic and the next allowed time", () => {
  const events = [ev("a", "reg-para", "2026-12-04T13:00:00Z", 2), ev("b", "reg-para", "2026-12-04T18:00:00Z", 2),
    ev("c", "reg-para", "2026-12-05T00:00:00Z", 2), ev("d", "reg-para", "2026-12-05T06:00:00Z", 2)];
  const r = checkDose(baseInput({ events }));
  const lines = describeResult(r, { locale: "en-AU", timeZone: "Australia/Sydney", limits: [paraLimit] });
  const text = lines.join("\n");
  assert.match(lines[0]!, /outside a limit you have recorded/);
  assert.match(text, /Limit for this ingredient across all products \(recorded source: Dr X, 2026-03-03\)/);
  assert.match(text, /4000 mg recorded \+ 1000 mg proposed = 5000 mg/);
  assert.match(text, /Paracetamol: 4,000 mg recorded in the last 24 h \+ 1,000 mg proposed = 5,000 mg of a recorded maximum of 4,000 mg \(Dr X, 2026-03-03\)\./);
  assert.match(text, /Your recorded limits next allow this dose at 6 Dec 2026/);
});

test("a dose within limits says so and shows the arithmetic", () => {
  const lines = describeResult(checkDose(baseInput()), { limits: [paraLimit] });
  assert.equal(lines[0], "This dose is within the limits you have recorded.");
  assert.ok(lines.some((l) => l.includes("Paracetamol: 0 mg recorded in the last 24 h + 1,000 mg proposed = 1,000 mg of a recorded maximum of 4,000 mg")));
});

test("when no limit is recorded it says so", () => {
  const r = checkDose(baseInput({ limits: [], proposed: { regimen_id: "reg-codpara", units: 2, at: "2026-12-05T12:00:00Z" } }));
  const text = describeResult(r).join("\n");
  assert.match(text, /No limit is recorded for this medicine's ingredients/);
});

test("when the amount alone is over a limit it says waiting does not help, without advice", () => {
  const r = checkDose(baseInput({ proposed: { regimen_id: "reg-para", units: 10, at: "2026-12-05T12:00:00Z" } }));
  const text = describeResult(r).join("\n");
  assert.match(text, /amount on its own is more than/);
});

test("decimal totals display exactly", () => {
  const lines = describeResult({
    within_recorded_limits: true, next_allowed_at: "2026-12-05T10:00:00Z", reasons: [], warnings: [],
    totals: [{ ingredient: "paracetamol", window_hours: 24, used_mg: 424.8, proposed_mg: 55.2, max_mg: 480, contributing_dose_ids: [] }],
  });
  assert.ok(lines.some((l) => l.includes("424.8 mg recorded in the last 24 h + 55.2 mg proposed = 480 mg")), lines.join("\n"));
});
