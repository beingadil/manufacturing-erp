/**
 * Money / quantity rounding helpers.
 *
 * Accounting values are stored as binary floating-point REALs, so a value
 * that "is" 1.005 is actually stored as 1.0049999999999999 and
 * `Math.round(n * 100) / 100` rounds it to 1.00 instead of 1.01. The old
 * helper `Math.round((n + Number.EPSILON) * 100) / 100` does NOT fix this:
 * Number.EPSILON (~2.2e-16) is far too small to lift a value across a rounding
 * boundary once it has already drifted below it.
 *
 * `round2` corrects the drift with a scaled epsilon applied to the *scaled*
 * value. The correction is large enough to lift genuinely-drifted values back
 * across the boundary (drift for money-magnitude numbers is ~1e-13, well under
 * the 1e-9 correction) but small enough that it never moves a value that
 * should round down. It rounds half away from zero and handles negatives.
 *
 * Known limitation: for values whose true decimal representation is exactly
 * representable-half (e.g. a literal 1.005, which no IEEE-754 double can hold),
 * no float-based rounder can recover the "intended" result. If exact decimal
 * money arithmetic ever becomes required, move to integer minor-unit storage;
 * this helper is the correct best-effort for the current REAL schema.
 */

/** Round to 2 decimal places (money), half away from zero. */
export function round2(n: number): number {
  if (!Number.isFinite(n)) return n;
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(n) * 100 + 1e-9)) / 100;
}

/**
 * Round to a fixed number of decimal places, half away from zero.
 * General form used for quantities/rates that need finer precision.
 */
export function roundTo(n: number, decimals: number): number {
  if (!Number.isFinite(n)) return n;
  const factor = 10 ** decimals;
  const sign = n < 0 ? -1 : 1;
  const correction = 1e-9 * factor;
  return (sign * Math.round(Math.abs(n) * factor + correction)) / factor;
}
