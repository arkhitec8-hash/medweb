import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { CheckInput, CheckResult } from "../src/index.ts";

export interface Vector {
  name: string;
  description: string;
  input: CheckInput;
  expected: { result: Omit<CheckResult, "reasons"> & { reasons: Omit<CheckResult["reasons"][number], "detail">[] } } | { error: "future_dated" | "invalid_input" };
}

export const VECTOR_DIR = fileURLToPath(new URL("../vectors/", import.meta.url));

export function loadVectors(): (Vector & { file: string })[] {
  return readdirSync(VECTOR_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({ file, ...(JSON.parse(readFileSync(join(VECTOR_DIR, file), "utf8")) as Vector) }));
}
