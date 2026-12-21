import { gunzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { readRecapUsageRows } from '../recapUsageCore';

it('limits the source query to the approved year and excludes non-recap fields from the payload', async () => {
  const row = {
    day: '2026-12-19', agentKind: 'codex' as const, model: 'gpt#billing=subscription',
    inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheCreateTokens: 1,
    costUsd: 12, source: 'account', sessionId: 'private', providerId: 'example',
  };
  const readModelUsage = vi.fn(async () => [row, { ...row, day: '2027-01-01' }]);
  const readProviders = vi.fn(() => ({ '2025': ['012345678901234567890123'] }));
  const response = await readRecapUsageRows('2026-12-21', {
    today: () => '2026-12-20', readModelUsage, readProviders,
  });
  expect(readModelUsage).toHaveBeenCalledExactlyOnceWith('2026-01-01', '2026-12-20');
  expect(readProviders).toHaveBeenCalledExactlyOnceWith('2026-01-01', '2026-12-20');
  expect(response).toMatchObject({ format: 'recap-usage-rows-v1', throughDay: '2026-12-21' });
  if (!('rowsGz' in response)) throw new Error('Missing usage data');
  const body = JSON.parse(gunzipSync(Buffer.from(response.rowsGz, 'base64')).toString('utf8'));
  expect(body).toEqual({ modelRows: [{
    day: row.day, agentKind: 'codex', model: 'gpt', inputTokens: 10,
    outputTokens: 4, cacheReadTokens: 2, cacheCreateTokens: 1,
  }], providerYears: { '2026': [expect.stringMatching(/^[a-f0-9]{24}$/)] } });
});

it('rejects requests outside 2026 before reading the local ledger', async () => {
  const readModelUsage = vi.fn(async () => []);
  const readProviders = vi.fn(() => ({}));
  await expect(readRecapUsageRows('2027-01-01', {
    today: () => '2027-01-02', readModelUsage, readProviders,
  })).rejects.toThrow('Invalid 2026 recap cutoff');
  expect(readModelUsage).not.toHaveBeenCalled();
  expect(readProviders).not.toHaveBeenCalled();
});
