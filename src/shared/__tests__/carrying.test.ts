import { describe, expect, it } from 'vitest';
import { carriedPercent, countThatFits, loadAtLeast } from '../carrying';

describe('the load as a percent of what can be carried (fork)', () => {
  it('is the server figures divided, and unknown while either is unread', () => {
    expect(carriedPercent(1956, 5472)).toBeCloseTo(35.75, 2);
    expect(carriedPercent(null, 5472)).toBeNull();
    expect(carriedPercent(1956, null)).toBeNull();
    expect(carriedPercent(10, 0)).toBeNull();
  });

  it('reaches a percent at or over it, never when off, never while unread', () => {
    expect(loadAtLeast(90, 4925, 5472)).toBe(true); // 90.0%
    expect(loadAtLeast(90, 4924, 5472)).toBe(false); // 89.98%
    expect(loadAtLeast(0, 5471, 5472)).toBe(false);
    expect(loadAtLeast(90, null, 5472)).toBe(false);
  });

  it('leaves the count that fits as it was', () => {
    expect(countThatFits(100, 1000, 10)).toBe(89);
  });
});
