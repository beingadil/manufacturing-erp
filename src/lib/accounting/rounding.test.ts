import { describe, expect, it } from 'vitest';
import { round2, roundTo } from './rounding';

describe('round2 (money rounding)', () => {
  it('rounds to 2 decimals', () => {
    expect(round2(1.004)).toBe(1.0);
    expect(round2(1.006)).toBe(1.01);
    expect(round2(12.345)).toBe(12.35);
    expect(round2(0)).toBe(0);
  });

  // The whole point of this helper: the old `(n + Number.EPSILON)` version
  // failed these because EPSILON is far too small to lift a drifted value
  // back across the rounding boundary.
  it('rounds drifted values up instead of down (Number.EPSILON would fail)', () => {
    // 1.005 cannot be represented exactly; it is stored slightly below. The old
    // helper rounded this to 1.00, the corrected one to 1.01.
    expect(round2(1.005)).toBe(1.01);
    expect(round2(1.015)).toBe(1.02);
    expect(round2(2.675)).toBe(2.68);
  });

  it('rounds half away from zero for negatives', () => {
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(-1.004)).toBe(-1.0);
  });

  it('does not push a value that should round down across the boundary', () => {
    expect(round2(1.004999)).toBe(1.0);
    expect(round2(100.499999)).toBe(100.5);
  });

  it('preserves magnitude and handles large/zero values', () => {
    expect(round2(0)).toBe(0);
    expect(round2(1234567.891)).toBe(1234567.89);
    expect(Number.isFinite(round2(Number.NaN))).toBe(false);
    expect(Number.isFinite(round2(Number.POSITIVE_INFINITY))).toBe(false);
  });
});

describe('roundTo', () => {
  it('rounds to a configurable number of decimals', () => {
    expect(roundTo(1.23456, 2)).toBe(1.23);
    expect(roundTo(1.23456, 4)).toBe(1.2346);
    expect(roundTo(1.5, 0)).toBe(2);
  });
});
