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
  normalizePluginEngines,
  setMobileAppForegroundForPluginEngines,
  useControlledRemotePluginEngines,
  usePluginEngines,
  type MobilePluginEngine,
  type PluginEngineReader,
} from '@/session/pluginEngines';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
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
});
