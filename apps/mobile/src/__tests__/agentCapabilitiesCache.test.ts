import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_METADATA_TRUST_MS } from '@cindy/device-link';
import * as mod from '@/session/agentCapabilitiesCache';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import * as providerCache from '@/device-link/deviceProvidersCache';
import type { ProviderView } from '@cindy/model-providers/registry';

import type { MobileAgentCapabilities } from '@/session/agentCapabilities';

const subscriptions: Array<() => void> = [];

function subscribe(deviceId: string, agentKind: string, listener: ReturnType<typeof vi.fn>) {
  subscriptions.push(mod.subscribeAgentCapabilities(deviceId, agentKind, listener));
}

afterEach(() => {
  subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
  mod.resetAgentCapabilitiesCache();
  vi.useRealTimers();
});

function capabilities(label: string): MobileAgentCapabilities {
  return {
    availableModels: [{
      id: label,
      label,
      efforts: [],
      effortDisplayNames: {},
      defaultEffort: null,
      supportsFastMode: false,
    }],
    hasFastMode: false,
    effortLevels: [],
    permissionModes: [],
    planModeSupported: false,
  };
}

describe('agentCapabilitiesCache', () => {
  it('当前代提交会按 deviceId + agentKind 通知对应订阅者', async () => {
    const claudeListener = vi.fn();
    const codexListener = vi.fn();
    subscribe('dev-1', 'claude-code', claudeListener);
    subscribe('dev-1', 'codex', codexListener);
    const generation = mod.getAgentCapabilitiesGeneration('dev-1');

    expect(mod.commitAgentCapabilities(
      'dev-1',
      'claude-code',
      generation,
      capabilities('claude-fresh'),
    )).toBe(true);
    expect(mod.commitAgentCapabilities(
      'dev-1',
      'codex',
      generation,
      capabilities('codex-fresh'),
    )).toBe(true);

    expect(claudeListener).toHaveBeenCalledTimes(1);
    expect(codexListener).toHaveBeenCalledTimes(1);
    expect(mod.getCachedAgentCapabilities(
      mod.buildAgentCapabilitiesCacheKey('dev-1', 'codex'),
    )?.availableModels[0].id).toBe('codex-fresh');
  });

  it('revision 后新代先完成、旧代后完成时只通知并保留新快照', async () => {
    const listener = vi.fn();
    subscribe('dev-1', 'codex', listener);
    const staleGeneration = mod.getAgentCapabilitiesGeneration('dev-1');
    mod.evictAgentCapabilitiesForDevice('dev-1');
    const freshGeneration = mod.getAgentCapabilitiesGeneration('dev-1');

    expect(mod.commitAgentCapabilities(
      'dev-1',
      'codex',
      freshGeneration,
      capabilities('fresh'),
    )).toBe(true);
    expect(mod.commitAgentCapabilities(
      'dev-1',
      'codex',
      staleGeneration,
      capabilities('stale'),
    )).toBe(false);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(capabilities('fresh'));
    expect(mod.getCachedAgentCapabilities(
      mod.buildAgentCapabilitiesCacheKey('dev-1', 'codex'),
    )?.availableModels[0].id).toBe('fresh');
  });

  it.each([
    { name: 'host deadline', stamp: { stale: true, remainingMs: 1_000 }, lifetime: 1_000 },
    { name: 'legacy deadline', stamp: undefined, lifetime: PROVIDER_METADATA_TRUST_MS },
  ])('expires a retained snapshot using its $name and notifies mounted consumers', async ({ stamp, lifetime }) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const key = mod.buildAgentCapabilitiesCacheKey('dev-1', 'codex');
    const listener = vi.fn();
    subscribe('dev-1', 'codex', listener);
    const generation = mod.getAgentCapabilitiesGeneration('dev-1');
    const read = mod.fetchAgentCapabilities('dev-1', 'codex', async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      return stamp ? { providerContinuity: stamp } : {};
    });
    await vi.advanceTimersByTimeAsync(50);
    const raw = await read;
    mod.commitAgentCapabilities('dev-1', 'codex', generation, capabilities('before-disconnect'), raw);
    mod.markAgentCapabilitiesStaleForDevice('dev-1');
    await vi.advanceTimersByTimeAsync(lifetime - 51);
    expect(mod.getCachedAgentCapabilities(key)?.availableModels[0].id).toBe('before-disconnect');
    await vi.advanceTimersByTimeAsync(1);
    expect(mod.getCachedAgentCapabilities(key)).toBeNull();
    expect(listener.mock.calls.map(([value]) => value)).toEqual([capabilities('before-disconnect'), null]);
    expect(mod.commitAgentCapabilities('dev-1', 'codex', generation, capabilities('late'), raw)).toBe(false);
  });

  it('登出 reset 会作废已在途代际并清空缓存', async () => {
    const generation = mod.getAgentCapabilitiesGeneration('dev-1');
    mod.commitAgentCapabilities('dev-1', 'codex', generation, capabilities('before-logout'));

    mod.resetAgentCapabilitiesCache();

    expect(mod.commitAgentCapabilities(
      'dev-1',
      'codex',
      generation,
      capabilities('stale-after-logout'),
    )).toBe(false);
    expect(mod.getCachedAgentCapabilities(
      mod.buildAgentCapabilitiesCacheKey('dev-1', 'codex'),
    )).toBeNull();
  });

  it('distinguishes live fresh capabilities from retained stale snapshots after markAgentCapabilitiesStaleForDevice', () => {
    const key = mod.buildAgentCapabilitiesCacheKey('dev-1', 'claude-code');
    expect(mod.isAgentCapabilitiesFresh(key)).toBe(false);

    const generation = mod.getAgentCapabilitiesGeneration('dev-1');
    mod.commitAgentCapabilities('dev-1', 'claude-code', generation, capabilities('live'));
    expect(mod.isAgentCapabilitiesFresh(key)).toBe(true);

    mod.markAgentCapabilitiesStaleForDevice('dev-1');
    expect(mod.getCachedAgentCapabilities(key)?.availableModels[0].id).toBe('live');
    expect(mod.isAgentCapabilitiesFresh(key)).toBe(false);

    const nextGeneration = mod.getAgentCapabilitiesGeneration('dev-1');
    mod.commitAgentCapabilities('dev-1', 'claude-code', nextGeneration, capabilities('refreshed'));
    expect(mod.isAgentCapabilitiesFresh(key)).toBe(true);
  });

  it('isolates a foreground capability caller when a coalesced background read is superseded', async () => {
    let rejectBg!: (error: Error) => void;
    const bgPromise = new Promise<unknown>((_resolve, reject) => {
      rejectBg = reject;
    });
    const bgRead = mod.fetchAgentCapabilities('dev-1', 'codex', () => bgPromise);
    const fgFetcher = vi.fn(async () => ({ hasFastMode: true }));
    const fgRead = mod.fetchAgentCapabilities('dev-1', 'codex', fgFetcher);

    rejectBg(new Error('Catalog refresh superseded'));

    await expect(bgRead).rejects.toThrow('Catalog refresh superseded');
    await expect(fgRead).resolves.toEqual({ hasFastMode: true });
    expect(fgFetcher).toHaveBeenCalledTimes(1);
  });

  it('isolates a foreground provider caller when a coalesced background read is superseded', async () => {
    providerCache.clearAllDeviceProviders();
    let rejectBg!: (error: Error) => void;
    const bgPromise = new Promise<providerCache.DeviceProvidersPayload>((_resolve, reject) => {
      rejectBg = reject;
    });
    const bgRead = providerCache.fetchDeviceProviders('dev-p1', () => bgPromise);
    const fgFetcher = vi.fn(async () => ({ providers: [{ id: 'openai' } as ProviderView] }));
    const fgRead = providerCache.fetchDeviceProviders('dev-p1', fgFetcher);

    rejectBg(providerCache.createSupersededProviderReadError('Catalog refresh superseded'));

    await expect(bgRead).rejects.toThrow('Catalog refresh superseded');
    await expect(fgRead).resolves.toEqual({ providers: [{ id: 'openai' }] });
    expect(fgFetcher).toHaveBeenCalledTimes(1);
    providerCache.clearAllDeviceProviders();
  });

  it('loadMobileAgentCapabilities retries transient/superseded errors and falls back to retained stale cache', async () => {
    vi.useFakeTimers();
    const openLink = vi.fn(async () => {});
    const getCapabilities = vi.fn()
      .mockRejectedValueOnce(new Error('Catalog refresh superseded'))
      .mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] offline'))
      .mockResolvedValueOnce({ availableModels: [{ id: 'gpt-6', label: 'GPT-6' }], hasFastMode: true });

    const firstPromise = loadMobileAgentCapabilities({
      deviceId: 'dev-load',
      agentKind: 'codex',
      openLink,
      getCapabilities,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const first = await firstPromise;
    expect(first.hasFastMode).toBe(true);
    expect(openLink).toHaveBeenCalledTimes(3);
    expect(getCapabilities).toHaveBeenCalledTimes(3);

    const freshHit = await loadMobileAgentCapabilities({
      deviceId: 'dev-load',
      agentKind: 'codex',
      openLink,
      getCapabilities,
    });
    expect(freshHit.hasFastMode).toBe(true);
    expect(getCapabilities).toHaveBeenCalledTimes(3);

    mod.markAgentCapabilitiesStaleForDevice('dev-load');
    const failingTransient = vi.fn(async () => {
      throw new Error('[DEVICE_OFFLINE] offline');
    });
    const fallbackPromise = loadMobileAgentCapabilities({
      deviceId: 'dev-load',
      agentKind: 'codex',
      openLink,
      getCapabilities: failingTransient,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const fallback = await fallbackPromise;
    expect(fallback.hasFastMode).toBe(true);

    const permanentFailure = vi.fn(async () => {
      throw new Error('Pi not installed');
    });
    await expect(loadMobileAgentCapabilities({
      deviceId: 'dev-load',
      agentKind: 'codex',
      openLink,
      getCapabilities: permanentFailure,
    })).rejects.toThrow('Pi not installed');
  });
});
