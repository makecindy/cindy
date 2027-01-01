import { describe, expect, it } from 'vitest';
import { GHOST_HARNESS_USAGE_WINDOWS_MAX, parseGhostHarnessUsage, routableHarnessUsage } from '../pluginHarnesses.js';

const windows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ label: `Account ${index + 1}`, remainingPercent: index }));

describe('plugin engine usage window limit', () => {
  it.each([
    { reported: GHOST_HARNESS_USAGE_WINDOWS_MAX, marker: {} },
    { reported: GHOST_HARNESS_USAGE_WINDOWS_MAX + 1, marker: { windowsTruncated: true } },
    { reported: 80, marker: { windowsTruncated: true } },
  ])('keeps the first windows of $reported in order and stays the same when parsed again', ({ reported, marker }) => {
    const parsed = parseGhostHarnessUsage({ updatedAt: 1, windows: windows(reported) });
    expect(parsed).toEqual({ updatedAt: 1, windows: windows(GHOST_HARNESS_USAGE_WINDOWS_MAX), ...marker });
    expect(parseGhostHarnessUsage(parsed)).toEqual(parsed);
  });

  it('keeps balances next to a truncated window list', () => {
    const balances = [{ currency: 'USD', amount: '1.50' }];
    expect(parseGhostHarnessUsage({ updatedAt: 1, windows: windows(30), balances })?.balances).toEqual(balances);
  });

  it('still rejects a report with a malformed window inside the kept range', () => {
    const [first, ...rest] = windows(30);
    expect(parseGhostHarnessUsage({ updatedAt: 1, windows: [{ ...first, remainingPercent: 101 }, ...rest] })).toBeUndefined();
  });

  it('offers a complete report for routing but only the balances of a shortened one', () => {
    const balances = [{ currency: 'USD', amount: '1.50' }];
    const complete = parseGhostHarnessUsage({ updatedAt: 1, windows: windows(24), balances });
    expect(routableHarnessUsage(complete)).toBe(complete);
    expect(routableHarnessUsage(parseGhostHarnessUsage({ updatedAt: 1, windows: windows(25), balances }))).toEqual({ updatedAt: 1, balances });
  });
});
