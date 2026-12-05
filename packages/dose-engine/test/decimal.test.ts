import { test } from "node:test";
import assert from "node:assert/strict";
import { AMOUNT_DP, UNIT_DP, STRENGTH_DP, parseScaled, scaledToNumber, scaledToString } from "../src/decimal.ts";

test("0.1 + 0.2 is exactly 0.3", () => {
  const a = parseScaled(0.1, UNIT_DP, "a");
  const b = parseScaled(0.2, UNIT_DP, "b");
  assert.equal(a + b, parseScaled(0.3, UNIT_DP, "c"));
  assert.equal(scaledToNumber(a + b, UNIT_DP), 0.3);
});

test("units x strength is exact for liquids and half tablets", () => {
  const mg = (u: number | string, s: number | string): string =>
    scaledToString(parseScaled(u, UNIT_DP, "u") * parseScaled(s, STRENGTH_DP, "s"), AMOUNT_DP);
  assert.equal(mg(7.3, 24), "175.2");
  assert.equal(mg(0.5, 2.5), "1.25");
  assert.equal(mg("0.125", "0.0625"), "0.0078125");
  assert.equal(mg(12.5, 24), "300");
});

test("decimal strings and numbers agree; trailing zeros are fine", () => {
  assert.equal(parseScaled("1.500", UNIT_DP, "x"), parseScaled(1.5, UNIT_DP, "x"));
  assert.equal(parseScaled("-2", UNIT_DP, "x"), -2000n);
});

test("too many decimal places, exponents and junk are rejected, never rounded", () => {
  assert.throws(() => parseScaled(0.0005, UNIT_DP, "units"), /decimal places/);
  assert.throws(() => parseScaled(1e-7, STRENGTH_DP, "s"), /out of the supported range/);
  assert.throws(() => parseScaled(1e21, STRENGTH_DP, "s"), /out of the supported range/);
  assert.throws(() => parseScaled("1,5", UNIT_DP, "units"), /not a decimal/);
  assert.throws(() => parseScaled(Number.NaN, UNIT_DP, "units"), /finite/);
  assert.throws(() => parseScaled(null, UNIT_DP, "units"), /number or decimal string/);
});
