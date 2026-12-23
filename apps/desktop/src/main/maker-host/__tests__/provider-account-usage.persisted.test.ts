import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerPresetOAuth, type Provider } from '@cindy/model-providers';

const persisted = vi.hoisted(() => ({
  stored: null as { data: unknown; savedAt: number } | null,
  keys: [] as string[],
}));

vi.mock('../../usage/usageSnapshotPersistenceCore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../usage/usageSnapshotPersistenceCore.js')>();
  return {
    ...actual,
    canReadPersistedUsageSnapshots: () => true,
    writePersistedUsageSnapshot: async () => undefined,
    readPersistedUsageSnapshot: async (key: string, options: { validate?: (value: unknown) => unknown } = {}) => {
      persisted.keys.push(key);
      if (!persisted.stored) return null;
      const data = options.validate ? options.validate(persisted.stored.data) : persisted.stored.data;
      return data == null ? null : { data, savedAt: persisted.stored.savedAt };
    },
  };
});

import {
  readKimiCodingAccountUsage,
  readProviderAccountUsage,
  resetProviderAccountUsageForTest,
  setAccountUsageFetch,
  setAccountUsageKeyReader,
  setAccountUsageNow,
  setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
  setCopilotUsageCredentialReader,
} from '../provider-account-usage.js';

const NOW = 1_800_000_000_000;
const payload = { usages: { limit_5h: { used_ratio: '0.23', reset_time: '2027-01-01T12:00:00Z' } } };

describe('persisted provider usage hydration', () => {
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(() => {
    resetProviderAccountUsageForTest();
    persisted.stored = null;
    persisted.keys = [];
    const provider = {
      id: 'kimi-custom',
      name: 'Kimi',
      source: 'user',
      agents: ['pi'],
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' } },
      models: {},
    } as unknown as Provider;
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: 1 }));
    setAccountUsageKeyReader(() => 'synthetic-key');
    setAccountUsageNow(() => NOW);
    fetcher.mockReset().mockImplementation(async () => new Response(JSON.stringify(payload), { status: 200 }));
    setAccountUsageFetch(fetcher);
  });
  afterEach(resetProviderAccountUsageForTest);

  it('does not join an earlier Host quota request after a profile hold cycle', async () => {
    let profileHoldGeneration = 0;
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: 1, profileHoldGeneration }));
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    fetcher.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    const read = () => readKimiCodingAccountUsage({ providerId: 'kimi-custom' });
    const obsolete = read();
    await started.promise;
    profileHoldGeneration += 2;
    const current = read();
    late.resolve(Response.json({ usages: { limit_5h: { ...payload.usages.limit_5h, used_ratio: '0.91' } } }));
    expect(await obsolete).toMatchObject({ status: 'unavailable' });
    expect(await current).toMatchObject({ status: 'ready', snapshot: { windows: [{ usedPercent: 23 }] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['windows missing', { kind: 'kimi-coding-quota' }],
    ['windows not an array', { kind: 'kimi-coding-quota', windows: 'broken' }],
    ['window entry not an object', { kind: 'kimi-coding-quota', windows: [null] }],
  ])('ignores a stored Kimi snapshot with %s and fetches live', async (_name, stored) => {
    persisted.stored = { data: stored, savedAt: NOW - 60_000 };
    const result = await readKimiCodingAccountUsage({ providerId: 'kimi-custom' });
    expect(result).toMatchObject({ status: 'ready', snapshot: { kind: 'kimi-coding-quota' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('hydrates a structurally valid stored Kimi snapshot without fetching', async () => {
    persisted.stored = {
      data: { kind: 'kimi-coding-quota', windows: [{ id: 'limit_5h', usedPercent: 10, resetsAt: NOW + 3_600_000 }], fetchedAt: NOW - 60_000 },
      savedAt: NOW - 60_000,
    };
    const result = await readKimiCodingAccountUsage({ providerId: 'kimi-custom' });
    expect(result).toMatchObject({ status: 'ready', snapshot: { kind: 'kimi-coding-quota' } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  const stepFun = (resetsAt: unknown, expiresAt: unknown) =>
    ({ kind: 'stepfun-plan-quota', buckets: [{ total: '10', remaining: '4', usedPercent: 60, resetsAt, expiresAt }], fetchedAt: NOW - 60_000 });
  const mimo = (resetsAt: unknown) => ({ kind: 'mimo-token-plan-quota', planCode: 'pro', periodStartAt: null, resetsAt,
    totalCredits: 10, usedCredits: 6, remainingCredits: 4, usedPercent: 60, autoRenew: null, fetchedAt: NOW - 60_000 });
  const copilot = (resetsAt: unknown) => ({ kind: 'copilot-quota', plan: 'pro', unit: 'credits', state: 'personal', hasQuota: true,
    used: 6, remaining: 4, percentRemaining: 40, resetsAt, fetchedAt: NOW - 60_000 });
  const copilotRoute = 'https://api.githubcopilot.com';
  const stepFunRoute = 'https://api.stepfun.com/step_plan/v1';
  const mimoRoute = 'https://token-plan-cn.xiaomimimo.com/v1';
  const readSaved = async (upstream: string, data: unknown) => {
    const auth = upstream === copilotRoute
      ? { method: 'oauth', oauth: providerPresetOAuth('github-copilot') } : { method: 'apiKey' };
    setAccountUsageProviderReader(() => ({
      id: 'saved', name: 'Saved', source: 'user', agents: ['codex'], auth, models: {},
      routing: { codex: { upstream, authStrategy: 'api-key-header' } },
    }) as unknown as Provider);
    setCopilotUsageCredentialReader(() => ({ key: 'synthetic-key', generation: 1 }));
    persisted.stored = { data, savedAt: NOW - 60_000 };
    fetcher.mockImplementation(async () => new Response('{}', { status: 503 }));
    return readProviderAccountUsage({ providerId: 'saved' });
  };

  it.each([
    ['StepFun', stepFunRoute, stepFun(NOW - 60_000, 'broken')],
    ['MiMo', mimoRoute, mimo(-1)],
    ['MiMo without a reset', mimoRoute, mimo(undefined)],
    ['Copilot', copilotRoute, copilot(String(NOW - 1000))],
  ])('ignores old or invalid saved %s reset values', async (_name, upstream, data) => {
    expect(await readSaved(upstream, data)).toMatchObject({ status: 'ready', stale: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps the raw credential out of the persisted key', async () => {
    await readKimiCodingAccountUsage({ providerId: 'kimi-custom' });
    expect(persisted.keys.length).toBeGreaterThan(0);
    expect(persisted.keys.every(key => !key.includes('synthetic-key'))).toBe(true);
  });
});
