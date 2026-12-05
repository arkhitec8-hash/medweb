import { normaliseData, type DataInput } from "./validate.ts";

/** Validate products, regimens, limits and events; throws DoseInputError on the first problem. */
export function validateData(input: DataInput): void {
  normaliseData(input);
}
