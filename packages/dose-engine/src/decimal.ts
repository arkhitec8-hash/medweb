/**
 * Exact decimal arithmetic on scaled BigInts. All mg and unit arithmetic in the
 * engine goes through here so that 0.1 + 0.2 is exactly 0.3.
 *
 * Fixed scales:
 *   units          3 decimal places   (0.5 tablet, 7.5 mL, 0.125 mL)
 *   mg strengths   6 decimal places   (0.0625 mg)
 *   mg amounts     9 decimal places   (units x strength, exact)
 * Inputs with more decimal places than their scale are rejected, never rounded.
 */
import { DoseInputError } from "./errors.ts";

export const UNIT_DP = 3;
export const STRENGTH_DP = 6;
export const AMOUNT_DP = UNIT_DP + STRENGTH_DP; // 9

const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

/** Parse a number or decimal string into an integer scaled by 10^dp. */
export function parseScaled(value: unknown, dp: number, field: string): bigint {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new DoseInputError(`${field} must be a finite number`);
    text = String(value);
    if (/e/i.test(text)) {
      // Very small or very large numbers print in exponent form; reject rather than guess.
      throw new DoseInputError(`${field} (${text}) is out of the supported range; give it as a decimal string`);
    }
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    throw new DoseInputError(`${field} must be a number or decimal string`);
  }
  const m = DECIMAL_RE.exec(text);
  if (!m) throw new DoseInputError(`${field} (${JSON.stringify(value)}) is not a decimal number`);
  const sign = m[1] === "-" ? -1n : 1n;
  const whole = m[2] ?? "0";
  const frac = (m[3] ?? "").replace(/0+$/, "");
  if (frac.length > dp) {
    throw new DoseInputError(`${field} (${text}) has more than ${dp} decimal places`);
  }
  return sign * BigInt(whole + frac.padEnd(dp, "0"));
}

/** Render a scaled integer as a plain decimal string with trailing zeros removed. */
export function scaledToString(value: bigint, dp: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const s = abs.toString().padStart(dp + 1, "0");
  const whole = s.slice(0, s.length - dp);
  const frac = s.slice(s.length - dp).replace(/0+$/, "");
  return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
}

/** Convert for JSON output. The decimal string is parsed once, so the number is the
 *  closest double to the exact value (e.g. 0.3, not 0.30000000000000004). */
export function scaledToNumber(value: bigint, dp: number): number {
  return Number(scaledToString(value, dp));
}

export function rescale(value: bigint, fromDp: number, toDp: number): bigint {
  if (toDp < fromDp) throw new Error("rescale would lose precision");
  return value * 10n ** BigInt(toDp - fromDp);
}
