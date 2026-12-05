export type * from "./types.ts";
export { checkDose, nextAllowedAt, ingredientTotals, FUTURE_TOLERANCE_MS, DUPLICATE_WINDOW_MS } from "./check.ts";
export type { IngredientTotal, IngredientTotalsResult } from "./check.ts";
export { scheduleOccurrences, missedDoses } from "./schedule.ts";
export type { Occurrence, MissedDose } from "./schedule.ts";
export { describeResult } from "./describe.ts";
export type { DescribeOptions } from "./describe.ts";
export { validateData } from "./validate-public.ts";
export { DoseInputError, FutureDatedError } from "./errors.ts";
