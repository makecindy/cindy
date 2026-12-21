import { afterEach, expect, it, vi } from 'vitest';
import {
  aggregateRecapUsage, decodeRecapRows, parseRecapConsent, projectRecapRow, readRecapSources,
  recapConsent, recapConsentCovers,
} from '../recapUsage.js';

const through = '2026-12-21';
const row = { day: '2026-12-15', model: 'gpt', agentKind: 'pi', inputTokens: 10,
  outputTokens: 2, cacheReadTokens: 3, cacheCreateTokens: 1 };

afterEach(() => { vi.useRealTimers(); });

it('validates the date window and strips everything beyond the recap fields', () => {
  expect(projectRecapRow({ ...row, sessionId: 'private', cost: 8 }, through)).toEqual(row);
  for (const day of ['2025-12-31', '2026-02-29', '2026-12-22', '2027-01-01']) {
    expect(projectRecapRow({ ...row, day }, through)).toBeNull();
  }
});

it('rejects a response from the ordinary usage channel', async () => {
  const inflate = vi.fn(async (text: string) => text);
  const rowsGz = JSON.stringify({ modelRows: [row] });
  await expect(decodeRecapRows({ format: 'usage-device-rows-v1', throughDay: through, rowsGz }, through, inflate)).rejects.toThrow();
  expect(inflate).not.toHaveBeenCalled();
  const source = await decodeRecapRows({ format: 'recap-usage-rows-v1', throughDay: through, rowsGz }, through, inflate);
  expect(aggregateRecapUsage([source, source], through)).toMatchObject({
    days: [{ day: row.day, tokens: 32 }], activeComputersByYear: { 2026: 2 },
  });
});

it('accepts a smaller choice and expires the recorded consent', () => {
  vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
  const raw = JSON.stringify(recapConsent(['a', 'b'], through));
  const saved = parseRecapConsent(raw);
  expect(recapConsentCovers(saved, ['b'])).toBe(true);
  expect(recapConsentCovers(saved, ['a', 'c'])).toBe(false);
  vi.setSystemTime(new Date('2027-03-22T12:00:00Z'));
  expect(parseRecapConsent(raw)).toBeNull();
});

it('drops results and skips queued sources when consent is invalidated mid-read', async () => {
  let current = true;
  const read = vi.fn(async () => {
    current = false;
    return { modelRows: [] };
  });
  await expect(readRecapSources(['a', 'b', 'c', 'd'], () => current, read)).resolves.toEqual({ rows: [], partial: false });
  expect(read).toHaveBeenCalledExactlyOnceWith('a');
});
