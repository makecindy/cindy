import { describe, expect, it } from 'vitest';
import { winterSnowShouldRun } from '../WinterDecor';

describe('winterSnowShouldRun', () => {
  it.each([
    [0, 120, true, false, false, false],
    [120, 0, true, false, false, false],
    [120, 80, false, false, false, false],
    [120, 80, true, true, false, false],
    [120, 80, true, false, true, false],
    [120, 80, true, false, false, true],
  ])('pauses when width=%s height=%s shown=%s reduced=%s software=%s wallpaperPlaying=%s', (width, height, shown, reduced, software, wallpaperPlaying) => {
    expect(winterSnowShouldRun(width, height, shown, reduced, software, wallpaperPlaying)).toBe(false);
  });

  it('runs only for a visible, non-reduced surface with layout size', () => {
    expect(winterSnowShouldRun(120, 80, true, false, false, false)).toBe(true);
  });
});
