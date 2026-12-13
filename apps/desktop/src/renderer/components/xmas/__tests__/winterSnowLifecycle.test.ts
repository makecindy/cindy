import { describe, expect, it } from 'vitest';
import { winterSnowShouldRun } from '../WinterDecor';

describe('winterSnowShouldRun', () => {
  it.each([
    [0, 120, true, false],
    [120, 0, true, false],
    [120, 80, false, false],
    [120, 80, true, true],
  ])('pauses when width=%s height=%s shown=%s reduced=%s', (width, height, shown, reduced) => {
    expect(winterSnowShouldRun(width, height, shown, reduced)).toBe(false);
  });

  it('runs only for a visible, non-reduced surface with layout size', () => {
    expect(winterSnowShouldRun(120, 80, true, false)).toBe(true);
  });
});
