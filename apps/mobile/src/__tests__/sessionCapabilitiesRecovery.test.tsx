// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';
import {
  resetHostModelGroupsCacheForTests,
  useHostModelGroupsState,
} from '@/session/hostModelGroups';
import {
  clearPluginEngineCache,
  CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY,
  normalizePluginEngines,
  setMobileAppForegroundForPluginEngines,
  useControlledRemotePluginEngines,
  usePluginEngines,
  type MobilePluginEngine,
  type PluginEngineReader,
} from '@/session/pluginEngines';
import {
  resetDeviceResponsivenessTracking,
  unresponsiveDevicesStore,
} from '@/device-link/unresponsiveDevicesStore';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  getCachedHostCapabilitiesForDevice,
  loadHostCapabilitiesWithFallback,
  shouldRefreshSessionCapabilities,
  useSessionCapabilitiesRefreshNonce,
  type SessionCapabilitiesRecoverySnapshot,
  type UseSessionCapabilitiesRefreshNonceOptions,
} from '@/session/sessionCapabilitiesRecovery';

const baseSnapshot: SessionCapabilitiesRecoverySnapshot = {
  deviceId: 'dev-host',
  connectionEpoch: 1,
  devicePresenceEpoch: 1,
  online: true,
  targetAvailable: true,
  pickerOpen: false,
  hasCapabilities: false,
  capabilitiesLoading: false,
};

const samplePluginEngines = normalizePluginEngines([{
  key: '_ns__local__antigravity:ag',
  providerId: 'acp-plugin:_ns__local__antigravity:ag',
  ghostId: '_ns__local__antigravity',
  harnessId: 'ag',
  name: 'Antigravity',
  availability: { state: 'available', version: '1.0.0' },
  models: [{ id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro', efforts: ['medium', 'high'], defaultEffort: 'high' }],
  permissionModes: [{ id: 'default', displayName: 'Default' }],
}]);

const sampleModelGroupsPayload = (name: string) => ({
  routes: [{
    id: 'route-daily',
    name,
    strategy: 'priority',
    candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
  }],
  sourceRoutes: [],
  expandedRoutes: [],
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setMobileAuthOwner('user-1');
  resetAgentCapabilitiesCache();
  clearPluginEngineCache();
  setMobileAppForegroundForPluginEngines(true);
  resetHostModelGroupsCacheForTests();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  resetAgentCapabilitiesCache();
  clearPluginEngineCache();
  resetHostModelGroupsCacheForTests();
  setMobileAuthOwner(null);
});

describe('shouldRefreshSessionCapabilities', () => {
  it('skips initial mount and device switches so mount effects do not double-fetch', () => {
    expect(shouldRefreshSessionCapabilities(null, baseSnapshot)).toBe(false);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, deviceId: 'dev-other' },
      baseSnapshot,
    )).toBe(false);
  });

  it('refreshes when connection, presence, online status, or target availability recovers', () => {
    expect(shouldRefreshSessionCapabilities(
      baseSnapshot,
      { ...baseSnapshot, connectionEpoch: 2 },
    )).toBe(true);
    expect(shouldRefreshSessionCapabilities(
      baseSnapshot,
      { ...baseSnapshot, devicePresenceEpoch: 2 },
    )).toBe(true);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, online: false },
      { ...baseSnapshot, online: true },
    )).toBe(true);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, targetAvailable: false },
      { ...baseSnapshot, targetAvailable: true },
    )).toBe(true);
  });

  it('defers refresh while offline and fires once transport returns online', () => {
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, online: false, connectionEpoch: 1 },
      { ...baseSnapshot, online: false, connectionEpoch: 2 },
    )).toBe(false);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, online: false, connectionEpoch: 2 },
      { ...baseSnapshot, online: true, connectionEpoch: 2 },
    )).toBe(true);
  });

  it('retries once when opening the picker with missing capabilities and avoids loops or redundant fetches', () => {
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, pickerOpen: false, hasCapabilities: false, capabilitiesLoading: false },
      { ...baseSnapshot, pickerOpen: true, hasCapabilities: false, capabilitiesLoading: false },
    )).toBe(true);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, pickerOpen: true, hasCapabilities: false, capabilitiesLoading: false },
      { ...baseSnapshot, pickerOpen: true, hasCapabilities: false, capabilitiesLoading: false },
    )).toBe(false);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, pickerOpen: false, hasCapabilities: true, capabilitiesLoading: false },
      { ...baseSnapshot, pickerOpen: true, hasCapabilities: true, capabilitiesLoading: false },
    )).toBe(false);
    expect(shouldRefreshSessionCapabilities(
      { ...baseSnapshot, pickerOpen: false, hasCapabilities: false, capabilitiesLoading: true },
      { ...baseSnapshot, pickerOpen: true, hasCapabilities: false, capabilitiesLoading: true },
    )).toBe(false);
  });
});

describe('useSessionCapabilitiesRefreshNonce', () => {
  it('increments on reconnect, picker open after failure, and matching onAgentsChanged events', async () => {
    let latestNonce = -1;
    const listeners = new Set<(deviceId: string) => void>();
    const onAgentsChanged = (listener: (deviceId: string) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    function Probe(props: UseSessionCapabilitiesRefreshNonceOptions) {
      latestNonce = useSessionCapabilitiesRefreshNonce(props);
      return null;
    }
    const renderProbe = async (overrides: Partial<UseSessionCapabilitiesRefreshNonceOptions> = {}) => {
      await act(async () => {
        root!.render(createElement(Probe, {
          ...baseSnapshot,
          secondaryDeviceId: 'dev-remote',
          onAgentsChanged,
          ...overrides,
        }));
      });
    };

    await renderProbe({ online: false, connectionEpoch: 1 });
    expect(latestNonce).toBe(0);

    await renderProbe({ online: true, connectionEpoch: 2 });
    expect(latestNonce).toBe(1);

    await renderProbe({ online: true, connectionEpoch: 2, pickerOpen: true, hasCapabilities: false });
    expect(latestNonce).toBe(2);

    await renderProbe({ online: true, connectionEpoch: 2, pickerOpen: true, hasCapabilities: false });
    expect(latestNonce).toBe(2);

    const gen = getAgentCapabilitiesGeneration('dev-host');
    commitAgentCapabilities('dev-host', 'claude-code', gen, {
      availableModels: [],
      effortLevels: [],
      permissionModes: [],
      hasFastMode: false,
      planModeSupported: false,
      supportsSessionAgentSwitch: true,
    });
    expect(getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('dev-host', 'claude-code'))).not.toBeNull();

    await act(async () => {
      for (const listener of listeners) listener('dev-unrelated');
    });
    expect(latestNonce).toBe(2);
    expect(getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('dev-host', 'claude-code'))).not.toBeNull();

    await act(async () => {
      for (const listener of listeners) listener('dev-host');
    });
    expect(latestNonce).toBe(3);
    expect(getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('dev-host', 'claude-code'))).toBeNull();

    await act(async () => {
      for (const listener of listeners) listener('dev-remote');
    });
    expect(latestNonce).toBe(4);
  });
});

describe('catalog hooks reconnect recovery', () => {
  it('reloads local plugin engines when connectionEpoch changes after an initial failure or while hidden', async () => {
    const listPluginEngines = vi.fn()
      .mockRejectedValueOnce(new Error('LINK_TIMEOUT'))
      .mockResolvedValueOnce(samplePluginEngines)
      .mockResolvedValueOnce([]);
    const reader: PluginEngineReader = {
      listPluginEngines,
      refreshPluginEngines: vi.fn(async () => undefined),
    };
    let latestEngines: readonly unknown[] = [];
    function Probe({ epoch, visible }: { epoch: number; visible: boolean }) {
      const result = usePluginEngines(reader, 'dev-host', true, visible, epoch);
      latestEngines = result.engines;
      return null;
    }

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 1, visible: true }));
    });
    expect(listPluginEngines).toHaveBeenCalledTimes(1);
    expect(latestEngines).toEqual([]);

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 2, visible: true }));
    });
    expect(listPluginEngines).toHaveBeenCalledTimes(2);
    expect(latestEngines).toHaveLength(1);

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 3, visible: false }));
    });
    expect(listPluginEngines).toHaveBeenCalledTimes(2);

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 3, visible: true }));
    });
    expect(listPluginEngines).toHaveBeenCalledTimes(3);
  });

  it('schedules a trailing plugin engine reload when reconnect happens while an old request is still in flight', async () => {
    vi.useFakeTimers();
    try {
      let rejectFirst!: (reason?: unknown) => void;
      const firstRequest = new Promise<MobilePluginEngine[]>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const firstReader: PluginEngineReader = {
        listPluginEngines: vi.fn(() => firstRequest),
        refreshPluginEngines: vi.fn(async () => undefined),
      };
      const secondReader: PluginEngineReader = {
        listPluginEngines: vi.fn(async () => samplePluginEngines),
        refreshPluginEngines: vi.fn(async () => undefined),
      };
      let latestEngines: readonly unknown[] = [];
      function Probe({ epoch, reader }: { epoch: number; reader: PluginEngineReader }) {
        const result = usePluginEngines(reader, 'dev-host', true, true, epoch);
        latestEngines = result.engines;
        return null;
      }

      await act(async () => {
        root!.render(createElement(Probe, { epoch: 1, reader: firstReader }));
      });
      expect(firstReader.listPluginEngines).toHaveBeenCalledTimes(1);
      expect(latestEngines).toEqual([]);

      await act(async () => {
        root!.render(createElement(Probe, { epoch: 2, reader: secondReader }));
      });
      expect(secondReader.listPluginEngines).toHaveBeenCalledTimes(0);

      await act(async () => {
        rejectFirst(new Error('LINK_TIMEOUT'));
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(secondReader.listPluginEngines).toHaveBeenCalledTimes(1);
      expect(latestEngines).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads host model groups when connectionEpoch changes after an initial failure or reconnect', async () => {
    const listModelGroups = vi.fn()
      .mockRejectedValueOnce(new Error('LINK_TIMEOUT'))
      .mockResolvedValueOnce(sampleModelGroupsPayload('Daily'))
      .mockResolvedValueOnce(sampleModelGroupsPayload('Updated'));
    const maker = { listModelGroups };
    let latestName: string | undefined;
    function Probe({ epoch }: { epoch: number }) {
      const state = useHostModelGroupsState('dev-host', maker, true, epoch);
      latestName = state.payload?.groups[0]?.name;
      return null;
    }

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 1 }));
    });
    expect(listModelGroups).toHaveBeenCalledTimes(1);
    expect(latestName).toBeUndefined();

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 2 }));
    });
    expect(listModelGroups).toHaveBeenCalledTimes(2);
    expect(latestName).toBe('Daily');

    await act(async () => {
      root!.render(createElement(Probe, { epoch: 3 }));
    });
    expect(listModelGroups).toHaveBeenCalledTimes(3);
    expect(latestName).toBe('Updated');
  });

  it('tracks controlled remote plugin engine settled across non-empty locations, remount, and cache clear', async () => {
    let resolveEngines!: (value: unknown) => void;
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:controlled-model-catalog:list-locations') {
        return Promise.resolve({
          locations: [{ agentDeviceId: 'studio', name: 'Mac Studio' }],
        });
      }
      return new Promise((resolve) => {
        resolveEngines = resolve;
      });
    }) as unknown as RemoteInvoke;
    const settledFrames: boolean[] = [];
    function Probe() {
      const state = useControlledRemotePluginEngines({
        controlledDeviceId: 'dev-host',
        enabled: true,
        pushRefreshActive: true,
        discoverAll: true,
        invoke,
        connectionEpoch: 1,
      });
      settledFrames.push(state.settled);
      return null;
    }

    await act(async () => {
      root!.render(createElement(Probe));
      await Promise.resolve();
    });
    expect(settledFrames.at(-1)).toBe(false);

    await act(async () => {
      resolveEngines({
        agentDeviceId: 'studio',
        deviceName: 'Mac Studio',
        engines: [],
      });
      await Promise.resolve();
    });
    expect(settledFrames.at(-1)).toBe(true);

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container!);
    settledFrames.length = 0;

    await act(async () => {
      root!.render(createElement(Probe));
    });
    expect(settledFrames[0]).toBe(true);

    await act(async () => {
      clearPluginEngineCache();
    });
    expect(settledFrames.at(-1)).toBe(false);
  });

  it('bounds concurrent controlled plugin-engine reads and prioritizes kept peers ahead of unresponsive peers', async () => {
    resetDeviceResponsivenessTracking();
    unresponsiveDevicesStore.markUnresponsive('dead-peer');
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const gates: Array<() => void> = [];
    const invoke = vi.fn((_deviceId: string, channel: string, args: unknown[]) => {
      const request = args[0] as { op?: string; agentDeviceId?: string } | undefined;
      if (channel === 'maker:model-catalog:read' && request?.op === 'locations') {
        return Promise.resolve({
          locations: [
            { agentDeviceId: 'dead-peer', name: 'Dead Mac' },
            { agentDeviceId: 'peer-1', name: 'Peer 1' },
            { agentDeviceId: 'peer-2', name: 'Peer 2' },
            { agentDeviceId: 'peer-3', name: 'Peer 3' },
            { agentDeviceId: 'kept-peer', name: 'Kept Mac' },
          ],
        });
      }
      const target = request?.agentDeviceId ?? 'unknown';
      order.push(target);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        gates.push(() => {
          inFlight -= 1;
          resolve({
            agentDeviceId: target,
            deviceName: target,
            engines: [],
          });
        });
      });
    }) as unknown as RemoteInvoke;

    function Probe() {
      useControlledRemotePluginEngines({
        controlledDeviceId: 'dev-host-bounded',
        enabled: true,
        pushRefreshActive: true,
        discoverAll: true,
        keepDeviceIds: ['kept-peer'],
        invoke,
        connectionEpoch: 1,
      });
      return null;
    }

    try {
      await act(async () => {
        root!.render(createElement(Probe));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(maxInFlight).toBe(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
      expect(order.slice(0, CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY)).toEqual(['kept-peer', 'peer-1']);

      while (gates.length > 0) {
        await act(async () => {
          gates.shift()!();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(maxInFlight).toBe(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
      expect(order).toEqual(['kept-peer', 'peer-1', 'peer-2', 'peer-3', 'dead-peer']);
    } finally {
      resetDeviceResponsivenessTracking();
    }
  });

  it('forces a targeted remote read on open/reopen when pickerOpen is independent of discoverAll', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    let version = 1;
    const invoke = vi.fn((_deviceId: string, _channel: string, args: unknown[]) => {
      const request = args[0] as { op?: string; agentDeviceId?: string } | undefined;
      if (request?.op === 'locations') {
        return Promise.resolve({ locations: [{ agentDeviceId: 'remote-peer', name: 'Remote Peer' }] });
      }
      const current = version++;
      return Promise.resolve([{
        providerId: 'acp-plugin:fixture:engine',
        ghostId: 'fixture',
        harnessId: 'engine',
        name: `Fixture ${current}`,
        availability: { state: 'available' },
        remoteUse: { supported: true, enabled: true },
        models: [{ id: `model-${current}`, displayName: `Model ${current}` }],
      }]);
    });
    let latestModels: string[] = [];
    function Probe({ pickerOpen, discoverAll = false }: { pickerOpen: boolean; discoverAll?: boolean }) {
      const state = useControlledRemotePluginEngines({
        controlledDeviceId: 'dev-host-archived',
        enabled: true,
        pushRefreshActive: true,
        discoverAll,
        pickerOpen,
        refreshOnDiscoveryOpen: true,
        keepDeviceIds: ['remote-peer'],
        invoke: invoke as unknown as RemoteInvoke,
        connectionEpoch: 1,
      });
      latestModels = state.engines.flatMap((engine) => engine.models.map((model) => model.id));
      return null;
    }
    const readOps = () => invoke.mock.calls.map((call) => {
      const request = (call[2] as Array<{ op?: string }> | undefined)?.[0];
      return request?.op;
    });
    const flush = async () => {
      for (let i = 0; i < 4; i += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      }
    };
    try {
      await act(async () => { root!.render(createElement(Probe, { pickerOpen: false })); });
      await flush();
      expect(readOps()).toEqual(['read']);
      expect(latestModels).toEqual(['model-1']);

      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      await act(async () => { root!.render(createElement(Probe, { pickerOpen: true })); });
      await flush();
      expect(readOps()).toEqual(['read', 'read']);
      expect(latestModels).toEqual(['model-2']);

      await act(async () => { root!.render(createElement(Probe, { pickerOpen: false })); });
      await flush();
      expect(readOps()).toEqual(['read', 'read']);

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await act(async () => { root!.render(createElement(Probe, { pickerOpen: true })); });
      await flush();
      expect(readOps()).toEqual(['read', 'read', 'read']);
      expect(latestModels).toEqual(['model-3']);

      await act(async () => { root!.render(createElement(Probe, { pickerOpen: true, discoverAll: true })); });
      await flush();
      expect(readOps()).toEqual(['read', 'read', 'read', 'locations', 'read']);
      expect(latestModels).toEqual(['model-4']);

      await act(async () => { root!.render(createElement(Probe, { pickerOpen: true, discoverAll: false })); });
      await flush();
      expect(readOps()).toEqual(['read', 'read', 'read', 'locations', 'read']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('host capabilities recovery for plugin engine sessions', () => {
  it('reuses cached built-in agent capabilities on the same host for plugin engine sessions only', () => {
    const generation = getAgentCapabilitiesGeneration('dev-acp');
    const codexCaps = normalizeMobileAgentCapabilities({
      availableModels: [{ id: 'gpt-5', label: 'GPT-5' }],
      effortLevels: [],
      permissionModes: [],
      supportsSessionAgentSwitch: true,
    });
    expect(codexCaps).not.toBeNull();
    commitAgentCapabilities('dev-acp', 'codex', generation, codexCaps!);

    const pluginMatch = getCachedHostCapabilitiesForDevice('dev-acp', 'claude-code', true);
    expect(pluginMatch).toMatchObject({
      agentKind: 'codex',
      fresh: true,
      capabilities: { supportsSessionAgentSwitch: true },
    });

    expect(getCachedHostCapabilitiesForDevice('dev-acp', 'claude-code', false)).toBeNull();
  });

  it('falls back across built-in agents for plugin engine sessions without falling back for built-in sessions', async () => {
    const probed: string[] = [];
    const fallbackOutcome = await loadHostCapabilitiesWithFallback({
      preferredAgentKind: 'claude-code',
      pluginEngineTask: true,
      fetchCapabilities: async (agentKind) => {
        probed.push(agentKind);
        if (agentKind === 'claude-code') throw new Error('claude-code unavailable');
        return {
          availableModels: [{ id: 'gpt-5', label: 'GPT-5' }],
          effortLevels: [],
          permissionModes: [],
          supportsSessionAgentSwitch: true,
        };
      },
      normalize: normalizeMobileAgentCapabilities,
    });
    expect(probed).toEqual(['claude-code', 'codex']);
    expect(fallbackOutcome.result?.agentKind).toBe('codex');
    expect(fallbackOutcome.result?.capabilities.supportsSessionAgentSwitch).toBe(true);
    expect(fallbackOutcome.lastError).toBeNull();

    const builtinProbed: string[] = [];
    const builtinOutcome = await loadHostCapabilitiesWithFallback({
      preferredAgentKind: 'claude-code',
      pluginEngineTask: false,
      fetchCapabilities: async (agentKind) => {
        builtinProbed.push(agentKind);
        throw new Error('claude-code unavailable');
      },
      normalize: normalizeMobileAgentCapabilities,
    });
    expect(builtinProbed).toEqual(['claude-code']);
    expect(builtinOutcome.result).toBeNull();
    expect(builtinOutcome.lastError).toBeInstanceOf(Error);
  });

  it('stops fallback probing immediately on transient link errors', async () => {
    const probed: string[] = [];
    const transientError = new Error('device-link not connected');
    const outcome = await loadHostCapabilitiesWithFallback({
      preferredAgentKind: 'claude-code',
      pluginEngineTask: true,
      fetchCapabilities: async (agentKind) => {
        probed.push(agentKind);
        throw transientError;
      },
      normalize: normalizeMobileAgentCapabilities,
      shouldStopOnError: (error) => error === transientError,
    });
    expect(probed).toEqual(['claude-code']);
    expect(outcome.result).toBeNull();
    expect(outcome.lastError).toBe(transientError);
  });
});
