import { test } from "node:test";
import assert from "node:assert/strict";
import { missedDoses, scheduleOccurrences } from "../src/index.ts";
import type { Regimen } from "../src/index.ts";

const reg = (times: string[]): Pick<Regimen, "id" | "kind" | "schedule_times"> => ({ id: "r1", kind: "scheduled", schedule_times: times });
const SYD = "Australia/Sydney";

test("ordinary day: 01:00, 07:00, 14:00 in Sydney (AEDT, UTC+11)", () => {
  const occ = scheduleOccurrences(reg(["14:00", "01:00", "07:00"]), SYD, "2026-12-04T13:00:00Z", "2026-12-05T13:00:00Z");
  assert.deepEqual(occ.map((o) => [o.local_date, o.local_time, o.at, o.resolution]), [
    ["2026-12-05", "01:00", "2026-12-04T14:00:00Z", "exact"],
    ["2026-12-05", "07:00", "2026-12-04T20:00:00Z", "exact"],
    ["2026-12-05", "14:00", "2026-12-05T03:00:00Z", "exact"],
  ]);
});

test("spring forward: 02:30 does not exist on 4 Oct 2026 and becomes 03:30 AEDT, exactly once", () => {
  const occ = scheduleOccurrences(reg(["01:00", "02:30", "07:00"]), SYD, "2026-10-03T13:00:00Z", "2026-10-04T13:00:00Z");
  assert.deepEqual(occ.map((o) => [o.local_time, o.at, o.resolution]), [
    ["01:00", "2026-10-03T15:00:00Z", "exact"],          // 01:00 AEST
    ["02:30", "2026-10-03T16:30:00Z", "gap_shifted_forward"], // 03:30 AEDT
    ["07:00", "2026-10-03T20:00:00Z", "exact"],          // 07:00 AEDT
  ]);
});

test("fall back: 02:30 occurs twice on 5 Apr 2026; the later (AEST) one is used, exactly once", () => {
  const occ = scheduleOccurrences(reg(["01:00", "02:30", "07:00"]), SYD, "2026-04-04T12:00:00Z", "2026-04-05T14:00:00Z");
  assert.deepEqual(occ.map((o) => [o.local_time, o.at, o.resolution]), [
    ["01:00", "2026-04-04T14:00:00Z", "exact"],            // 01:00 AEDT
    ["02:30", "2026-04-04T16:30:00Z", "ambiguous_later"],  // second 02:30, AEST
    ["07:00", "2026-04-04T21:00:00Z", "exact"],            // 07:00 AEST
  ]);
});

test("every local day produces exactly one occurrence per time across a whole year", () => {
  for (const zone of [SYD, "Europe/London", "America/New_York", "Australia/Lord_Howe", "UTC"]) {
    const occ = scheduleOccurrences(reg(["00:30", "01:00", "02:00", "02:30", "03:00", "14:00"]), zone, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z");
    const perKey = new Map<string, number>();
    for (const o of occ) perKey.set(`${o.local_date} ${o.local_time}`, (perKey.get(`${o.local_date} ${o.local_time}`) ?? 0) + 1);
    for (const [k, n] of perKey) assert.equal(n, 1, `${zone} ${k}`);
    // 365 days (+/- the partial edge days) x 6 times
    assert.ok(Math.abs(occ.length - 365 * 6) <= 12, `${zone}: ${occ.length}`);
    const ats = occ.map((o) => Date.parse(o.at));
    assert.deepEqual([...ats].sort((a, b) => a - b), ats, "sorted");
  }
});

test("range is half-open [from, to)", () => {
  const occ = scheduleOccurrences(reg(["07:00"]), "UTC", "2026-12-05T07:00:00Z", "2026-12-06T07:00:00Z");
  assert.deepEqual(occ.map((o) => o.at), ["2026-12-05T07:00:00Z"]);
});

test("rejects as-needed regimens and bad zones", () => {
  assert.throws(() => scheduleOccurrences({ id: "x", kind: "as_needed", schedule_times: [] }, SYD, "2026-12-05T00:00:00Z", "2026-12-06T00:00:00Z"), /not a scheduled/);
  assert.throws(() => scheduleOccurrences(reg(["07:00"]), "Nowhere/City", "2026-12-05T00:00:00Z", "2026-12-06T00:00:00Z"), /time zone/);
});

test("missedDoses reports only, matches taken or skipped within tolerance, ignores voided", () => {
  const r = reg(["01:00", "07:00", "14:00"]);
  const events = [
    { id: "a", regimen_id: "r1", taken_at: "2026-12-04T14:20:00Z", status: "taken" as const, voided: false },  // 01:00 +20 min
    { id: "b", regimen_id: "r1", taken_at: "2026-12-04T20:00:00Z", status: "taken" as const, voided: true },   // 07:00 voided
    { id: "c", regimen_id: "r1", taken_at: "2026-12-05T03:00:00Z", status: "skipped" as const, voided: false }, // 14:00 skipped
    { id: "d", regimen_id: "other", taken_at: "2026-12-04T20:00:00Z", status: "taken" as const, voided: false },
  ];
  const missed = missedDoses({ regimen: r, zone: SYD, events, from: "2026-12-04T13:00:00Z", to: "2026-12-05T13:00:00Z",
    now: "2026-12-05T12:00:00Z", tolerance_minutes: 60 });
  assert.deepEqual(missed, [{ regimen_id: "r1", local_date: "2026-12-05", local_time: "07:00", scheduled_at: "2026-12-04T20:00:00Z" }]);
});

test("missedDoses does not report an occurrence whose tolerance has not passed yet", () => {
  const missed = missedDoses({ regimen: reg(["14:00"]), zone: "UTC", events: [], from: "2026-12-05T00:00:00Z",
    to: "2026-12-06T00:00:00Z", now: "2026-12-05T14:59:59Z", tolerance_minutes: 60 });
  assert.deepEqual(missed, []);
  const later = missedDoses({ regimen: reg(["14:00"]), zone: "UTC", events: [], from: "2026-12-05T00:00:00Z",
    to: "2026-12-06T00:00:00Z", now: "2026-12-05T15:00:00Z", tolerance_minutes: 60 });
  assert.equal(later.length, 1);
  assert.throws(() => missedDoses({ regimen: reg(["14:00"]), zone: "UTC", events: [], from: "2026-12-05T00:00:00Z",
    to: "2026-12-06T00:00:00Z", now: "2026-12-05T15:00:00Z", tolerance_minutes: 0 }), /tolerance/);
});

test("one event cannot account for two occurrences", () => {
  const missed = missedDoses({ regimen: reg(["07:00", "07:30"]), zone: "UTC",
    events: [{ id: "a", regimen_id: "r1", taken_at: "2026-12-05T07:15:00Z", status: "taken", voided: false }],
    from: "2026-12-05T00:00:00Z", to: "2026-12-06T00:00:00Z", now: "2026-12-05T20:00:00Z", tolerance_minutes: 30 });
  assert.equal(missed.length, 1);
});
