import { describe, expect, it } from 'vitest';

import { nextDurationTickDelayMs } from '../companionTaskDuration';

describe('nextDurationTickDelayMs', () => {
  it('waits for the next second boundary below one minute', () => {
    expect(nextDurationTickDelayMs(0)).toBe(1000);
    expect(nextDurationTickDelayMs(1_400)).toBe(600);
    expect(nextDurationTickDelayMs(59_999)).toBe(1);
  });

  it('waits for the next minute boundary from one minute on', () => {
    expect(nextDurationTickDelayMs(60_000)).toBe(60_000);
    expect(nextDurationTickDelayMs(61_000)).toBe(59_000);
    expect(nextDurationTickDelayMs(3_661_400)).toBe(58_600);
  });
});
