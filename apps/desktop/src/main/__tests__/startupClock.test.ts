import { describe, expect, it } from 'vitest';
import { readStartupClockAnchor, startupElapsedMs } from '../startupClock';

describe('Electron process startup clock', () => {
  const osBirth = 1_796_154_753_290;
  const wall = osBirth + 7_540 + 1_000;
  it('retains the native-to-Node interval while measuring later stages monotonically', () => {
    const anchor = readStartupClockAnchor(() => osBirth, () => wall, () => 1_000);
    expect(anchor.createdMs).toBe(osBirth);
    expect(startupElapsedMs(anchor, 39_609)).toBe(47_149);
    expect(startupElapsedMs(anchor, 39_610)).toBe(47_150);
  });
  it('classifies missing, throwing, nonfinite and contradictory origin as runtime-only', () => {
    for (const read of [() => null, () => undefined, () => NaN, () => Infinity, () => 0,
      () => wall + 1, () => wall - 500, () => { throw new Error('native clock unavailable'); }]) {
      const anchor = readStartupClockAnchor(read, () => wall, () => 1_000);
      expect(anchor.createdMs).toBeNull();
      expect(startupElapsedMs(anchor, 39_609)).toBe(39_609);
    }
  });
  it('rejects a backwards wall-clock step during calibration', () => {
    let sample = wall;
    const anchor = readStartupClockAnchor(() => osBirth, () => sample--, () => 1_000);
    expect(anchor.createdMs).toBeNull();
  });
  it('retries a descheduled calibration without borrowing the preemption as startup time', () => {
    const readings = [wall, wall + 250, wall + 250, wall + 250];
    const uptimes = [1_000, 1_250];
    const anchor = readStartupClockAnchor(() => osBirth, () => readings.shift()!, () => uptimes.shift()!);
    expect(startupElapsedMs(anchor, 39_609)).toBe(47_149);
  });
});
