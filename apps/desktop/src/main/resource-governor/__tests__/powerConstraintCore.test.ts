import { describe, expect, it } from 'vitest';

import { createPowerConstraintTracker, parseMacPower, type PowerSample } from '../powerConstraintCore';

const MINUTE = 60_000;
const battery = (percent: number, milliamps: number, pluggedIn = true): PowerSample => ({
  lowPowerMode: false, battery: { pluggedIn, percent, milliamps },
});

const ioreg = (fields: Record<string, string>) => Object.entries(fields)
  .map(([key, value]) => `  |   "${key}" = ${value}`).join('\n');

describe('parseMacPower', () => {
  it('reads charge, power source and signed current', () => {
    const output = ioreg({ ExternalConnected: 'Yes', MaxCapacity: '100', CurrentCapacity: '58', Amperage: '18446744073709550416' });
    expect(parseMacPower(output, ' powermode            0\n')).toEqual({
      lowPowerMode: false, battery: { pluggedIn: true, percent: 58, milliamps: -1200 },
    });
    expect(parseMacPower(output.replace('18446744073709550416', '1733'), '').battery?.milliamps).toBe(1733);
  });

  it.each([
    [' powermode            1\n', true],
    [' lowpowermode         1\n', true],
    [' powermode            2\n', false],
    [' powernap             1\n powermode            0\n', false],
  ])('detects Low Power Mode in %j', (settings, expected) => {
    expect(parseMacPower('', settings)).toEqual({ lowPowerMode: expected });
  });
});

describe('power constraint', () => {
  it('starts at 20% on battery and ends above 25% or when plugged in', () => {
    const tracker = createPowerConstraintTracker();
    expect(tracker.observe(battery(21, -3000, false), 0)).toBeNull();
    expect(tracker.observe(battery(20, -3000, false), MINUTE)).toBe('low-battery');
    expect(tracker.observe(battery(24, -500, false), 2 * MINUTE)).toBe('low-battery');
    expect(tracker.observe(battery(26, -500, false), 3 * MINUTE)).toBeNull();
    expect(tracker.observe(battery(20, -500, false), 4 * MINUTE)).toBe('low-battery');
    expect(tracker.observe(battery(20, 3000), 5 * MINUTE)).toBeNull();
  });

  it('needs five minutes of losing charge while plugged in, then holds until charge is regained', () => {
    const tracker = createPowerConstraintTracker();
    for (let minute = 0; minute < 5; minute += 1) {
      expect(tracker.observe(battery(60 - minute, -900), minute * MINUTE)).toBeNull();
    }
    expect(tracker.observe(battery(55, -900), 5 * MINUTE)).toBe('losing-charge');
    expect(tracker.observe(battery(54, 800), 6 * MINUTE)).toBe('losing-charge');
    expect(tracker.observe(battery(58, 2000), 7 * MINUTE)).toBe('losing-charge');
    expect(tracker.observe(battery(59, 2000), 8 * MINUTE)).toBeNull();
  });

  it('ignores brief dips, sleep gaps and a battery held at its charge limit', () => {
    const tracker = createPowerConstraintTracker();
    tracker.observe(battery(60, -900), 0);
    tracker.observe(battery(60, 500), 3 * MINUTE);
    expect(tracker.observe(battery(60, -900), 6 * MINUTE)).toBeNull();
    expect(tracker.observe(battery(60, -900), 60 * MINUTE)).toBeNull();
    const held = createPowerConstraintTracker();
    for (let minute = 0; minute < 30; minute += 1) {
      expect(held.observe(battery(80 - Math.floor(minute / 6), -244), minute * MINUTE)).toBeNull();
    }
  });

  it('does not flip around the level where charge limits top up', () => {
    const tracker = createPowerConstraintTracker();
    for (let minute = 0; minute <= 5; minute += 1) tracker.observe(battery(74, -900), minute * MINUTE);
    expect(tracker.observe(battery(75, 900), 6 * MINUTE)).toBe('losing-charge');
    expect(tracker.observe(battery(79, 900), 7 * MINUTE)).toBeNull();
  });

  it('follows Low Power Mode, also on a Mac without a battery', () => {
    const tracker = createPowerConstraintTracker();
    expect(tracker.observe({ lowPowerMode: true }, 0)).toBe('low-power-mode');
    expect(tracker.observe({ lowPowerMode: false }, MINUTE)).toBeNull();
  });
});
