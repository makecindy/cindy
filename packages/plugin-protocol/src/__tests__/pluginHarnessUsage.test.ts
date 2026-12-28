import { describe, expect, it } from 'vitest';
import { GHOST_HARNESS_USAGE_WINDOWS_MAX, parseGhostHarnessUsage } from '../pluginHarnesses.js';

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

  it('lets a later window that names models replace the last kept one with an empty model list', () => {
    const unresolved = windows(23).map(window => ({ ...window, models: [] as string[] }));
    const accountWide = { label: 'All models', remainingPercent: 0 };
    const named = { label: 'Gemini · 7d', remainingPercent: 80, models: ['gemini-4-neon'] };
    const parsed = parseGhostHarnessUsage({
      updatedAt: 1,
      windows: [...unresolved, accountWide, { ...named, remainingPercent: 101 }, named, { ...named, label: 'Later' }],
    });
    expect(parsed?.windows).toEqual([...unresolved.slice(0, 22), named, accountWide]);
    expect(parseGhostHarnessUsage(parsed)).toEqual(parsed);
  });

  it('keeps the first 24 windows when none has an empty model list', () => {
    const rows = [...windows(24), { label: 'Gemini', remainingPercent: 80, models: ['gemini-4-neon'] }];
    expect(parseGhostHarnessUsage({ updatedAt: 1, windows: rows })?.windows).toEqual(rows.slice(0, GHOST_HARNESS_USAGE_WINDOWS_MAX));
  });

  it('keeps the first 24 windows when one of them already names models', () => {
    const rows = windows(30).map((window, index) => ({ ...window, models: index === 0 || index === 29 ? ['gemini-4-neon'] : [] }));
    expect(parseGhostHarnessUsage({ updatedAt: 1, windows: rows })?.windows).toEqual(rows.slice(0, GHOST_HARNESS_USAGE_WINDOWS_MAX));
  });
});
