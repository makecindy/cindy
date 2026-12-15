import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_METADATA_TRUST_MS } from '@cindy/device-link';
import * as mod from '@/session/agentCapabilitiesCache';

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
  it('does not confirm the task-host picker from sparse or stale cached replies', () => {
    const host = 'picker-host';
    const alias = 'other-host';
    const agent = 'codex';
    const hostKey = mod.buildAgentCapabilitiesCacheKey(host, agent);
    const aliasKey = mod.buildAgentCapabilitiesCacheKey(alias, agent);
    const generation = mod.getAgentCapabilitiesGeneration(host);
    const normalized = capabilities('same-model');
    expect(mod.commitAgentCapabilities(host, agent, generation, normalized, {})).toBe(true);
    expect(mod.getCachedAgentCapabilities(hostKey)).toBe(normalized);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBeNull();

    expect(mod.commitAgentCapabilities(alias, agent, mod.getAgentCapabilitiesGeneration(alias), normalized, {
      availableModels: [],
    })).toBe(true);
    expect(mod.getFreshTaskHostPickerCapabilities(aliasKey)).toBe(normalized);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBeNull();
    expect(mod.commitAgentCapabilities(host, agent, generation, normalized, { hasFastMode: false })).toBe(true);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBe(normalized);

    mod.markAgentCapabilitiesStaleForDevice(host);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBeNull();
    expect(mod.commitAgentCapabilities(host, agent, generation, normalized, { hasFastMode: true })).toBe(false);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBeNull();
    expect(mod.getFreshTaskHostPickerCapabilities(aliasKey)).toBe(normalized);
    expect(mod.commitAgentCapabilities(host, agent, mod.getAgentCapabilitiesGeneration(host), normalized, {
      supportsOrcaWorkerPermissionMode: true,
    })).toBe(true);
    expect(mod.getFreshTaskHostPickerCapabilities(hostKey)).toBeNull();
  });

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
});
