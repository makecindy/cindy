import { expect, it } from 'vitest';
import { createScrollDebugSampler } from './scrollDebugSampler';

it('bounds continuous frame logs but always keeps interaction changes and final drag samples', () => {
  let now = 0;
  const sample = createScrollDebugSampler(() => now);
  let count = 0;
  for (now = 0; now < 1000; now += 5) if (sample(1, false)) count++;
  expect(count).toBe(4);
  now = 999;
  expect(sample(2, false)).toBe(true);
  expect(sample(2, true)).toBe(true);
  expect(sample(2, false)).toBe(false);
  now += 250;
  expect(sample(2, false)).toBe(true);
  expect(createScrollDebugSampler(() => now)(2, false)).toBe(true);
});

it('throttles passive non-interactive auto-follow scrolling to 1 Hz while keeping active scrolls at 4 Hz', () => {
  let now = 0;
  const sample = createScrollDebugSampler(() => now);
  // Flags = 0b1000 (nearBottom only, no dragging/momentum/readingOlder): passive 1 Hz.
  let passiveCount = 0;
  for (now = 0; now < 3000; now += 50) if (sample(0b1000, false)) passiveCount++;
  expect(passiveCount).toBe(3);
  // Transitioning into active dragging (bit 0) logs immediately and samples at 4 Hz.
  now = 3010;
  expect(sample(0b1001, false)).toBe(true);
  now = 3260;
  expect(sample(0b1001, false)).toBe(true);
  // Final drag sample is always preserved regardless of interval.
  now = 3270;
  expect(sample(0b1001, true)).toBe(true);
});
