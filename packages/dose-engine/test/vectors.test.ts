import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDose, nextAllowedAt } from "../src/index.ts";
import { loadVectors } from "./vectors.ts";

const vectors = loadVectors();

test("vector files are well-formed and uniquely named", () => {
  assert.ok(vectors.length >= 20, "expected the full vector set");
  const names = new Set(vectors.map((v) => v.name));
  assert.equal(names.size, vectors.length);
  for (const v of vectors) {
    assert.ok(v.name && v.description && v.input && v.expected, v.file);
    assert.ok(("result" in v.expected) !== ("error" in v.expected), `${v.file}: exactly one of result / error`);
  }
});

for (const v of vectors) {
  test(`vector ${v.file}`, () => {
    // Clone so a mutating implementation could not pass by accident.
    const input = structuredClone(v.input);
    if ("error" in v.expected) {
      assert.throws(() => checkDose(input), (e: unknown) => (e as { code?: string }).code === (v.expected as { error: string }).error);
      return;
    }
    const actual = checkDose(input);
    for (const r of actual.reasons) {
      assert.equal(typeof r.detail, "string");
      assert.ok(r.detail.length > 0, "detail must be non-empty");
    }
    const comparable = { ...actual, reasons: actual.reasons.map(({ detail: _d, ...rest }) => rest) };
    assert.deepStrictEqual(comparable, v.expected.result);
    assert.equal(nextAllowedAt(structuredClone(v.input)), v.expected.result.next_allowed_at);
    assert.deepStrictEqual(v.input, input, "checkDose must not mutate its input");
  });
}
