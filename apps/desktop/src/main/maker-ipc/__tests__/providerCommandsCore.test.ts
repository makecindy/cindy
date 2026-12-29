import { afterEach, expect, it, vi } from 'vitest';
import type { Provider } from '@cindy/model-providers';
import { readQianfanPersonalUsage, setQianfanPersonalUsageAdapter, readProviderAccountUsage, resetProviderAccountUsageForTest, setAccountUsageFetch,
  setAccountUsageOAuthReader, setAccountUsageOwnerStampReader, setAccountUsageProviderReader } from '../../maker-host/provider-account-usage.js';
import { getThinkingEnabledFromMemory, setProviderModelMemoryCache, setThinkingEnabledInMemory } from '../../maker-host/newMakerDefaultsCache.js';

afterEach(() => resetProviderAccountUsageForTest());

it('a remote quota read cannot refresh a Kimi credential through the local adapter', async () => {
  let owner = 'A';
  const refreshed: string[] = [];
  const provider = { id: 'kimi-test', name: 'Kimi', source: 'user', agents: ['pi'],
    auth: { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } },
    routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } },
    models: {} } as Provider;
  setAccountUsageProviderReader(() => provider);
  setAccountUsageOwnerStampReader(() => ({ dataOwnerId: owner, generation: 1 }));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  setAccountUsageOAuthReader(() => 'synthetic-only', async () => {
    refreshed.push(owner);
    entered.resolve();
    await release.promise;
  });
  const remote = vi.fn(async () => new Response('{}'));
  setAccountUsageFetch(remote);
  const input = { providerId: provider.id, agent: 'pi' as const };
  await expect(readProviderAccountUsage(input, undefined, false)).resolves.toEqual({ status: 'unsupported' });
  expect(refreshed).toEqual([]);
  const pending = readProviderAccountUsage(input);
  await entered.promise;
  owner = 'B';
  release.resolve();
  await expect(pending).resolves.toMatchObject({ status: 'unavailable', error: 'updating' });
  expect(refreshed).toEqual(['A']);
  expect(remote).not.toHaveBeenCalled();
});

it('renderer model-memory updates preserve a pinned intent until the renderer acknowledges it', () => {
  const key = 'pi:fixture';
  const snapshot = (value: boolean) => ({ [key]: { thinkingByModel: { m: value }, effortByModel: {}, fastByModel: {} } });
  setProviderModelMemoryCache(snapshot(false));
  setThinkingEnabledInMemory('pi', 'fixture', 'm', true);
  setProviderModelMemoryCache(snapshot(false));
  expect(getThinkingEnabledFromMemory('pi', 'fixture', 'm')).toBe(true);
  setProviderModelMemoryCache(snapshot(true));
  setProviderModelMemoryCache(snapshot(false));
  expect(getThinkingEnabledFromMemory('pi', 'fixture', 'm')).toBe(false);
});

it('a pending Qianfan disconnect clears only its captured partition when the account changes', async () => {
  let owner = 'A';
  const stamp = () => ({ dataOwnerId: owner, generation: 1 });
  setAccountUsageOwnerStampReader(stamp);
  const provider = { id: 'qianfan', source: 'user', auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal' } } } as Provider;
  setAccountUsageProviderReader(() => provider);
  const partitions = new Set(['A', 'B']);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const unused = async () => ({ status: 'unsupported' as const });
  setQianfanPersonalUsageAdapter({ connect: unused, read: unused, async disconnect(scope) {
    entered.resolve();
    await release.promise;
    partitions.delete(JSON.parse(scope).dataOwnerId);
    return { status: 'unavailable', error: 'no-credentials' };
  } });
  const pending = readQianfanPersonalUsage({ providerId: provider.id, agent: 'pi' }, 'disconnect');
  await entered.promise;
  owner = 'B';
  release.resolve();
  await expect(pending).resolves.toEqual({ status: 'unsupported' });
  expect([...partitions]).toEqual(['B']);
});
