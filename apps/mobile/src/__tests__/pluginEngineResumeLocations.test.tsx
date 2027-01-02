// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  CONTROLLED_CATALOG_FAILURE_BACKOFF_MS,
  hasSettledControlledPluginEngineCatalogue,
  invalidateControlledPluginEnginesCache,
  loadControlledPluginEngineLocations,
  loadControlledPluginEngines,
  resetControlledPluginEnginesBackoff,
  useControlledPluginEngineInvalidationVersion,
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  setMobileAppForegroundForPluginEngines,
  useControlledRemotePluginEngines,
  usePluginEngineFor,
} from '@/session/pluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST = 'resume-locations-host';

type LocationsInvoke = RemoteInvoke & { mock: { calls: unknown[][] } };

function isLocationsCall(args: unknown[]): boolean {
  const [deviceId, channel, payload] = args as [string, string, Array<{ op?: string }>];
  return deviceId === HOST && channel === 'maker:model-catalog:read' && payload?.[0]?.op === 'locations';
}

describe('resuming with only a locations read in flight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    act(() => { setMobileAuthOwner('resume-locations-owner'); });
    act(() => { setMobileAppForegroundForPluginEngines(true); });
  });

  afterEach(() => {
    cleanup();
    act(() => { setMobileAppForegroundForPluginEngines(true); });
    act(() => { setMobileAuthOwner(null); });
    vi.useRealTimers();
  });

  it('re-reads the locations the background stay could have missed', async () => {
    await act(async () => {
      await loadControlledPluginEngines(HOST, 'studio', vi.fn(async () => []) as unknown as RemoteInvoke, {
        force: true,
        isActive: () => true,
      });
    });

    let rejectLocations!: (error: Error) => void;
    const invoke = vi.fn((...args: unknown[]) => {
      if (!isLocationsCall(args)) return Promise.resolve([]);
      return new Promise((_resolve, reject) => { rejectLocations = reject; });
    }) as unknown as LocationsInvoke;

    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));

    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => { setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true }); });
    expect(locationsCalls()).toBe(1);

    await act(async () => {
      rejectLocations(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });

  it('re-reads a known locations list after a real background stay', async () => {
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;

    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));

    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    const engineCalls = () => invoke.mock.calls.length - locationsCalls();
    expect(locationsCalls()).toBe(1);
    expect(engineCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });

  it('re-reads after a transient failure recorded right before the background stay', async () => {
    let locationsStarted = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        locationsStarted += 1;
        if (locationsStarted === 1) {
          return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
        }
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;

    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));

    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });

  it('retries a post-resume locations read that the epoch change joined and lost', async () => {
    let rejectSecond!: (error: Error) => void;
    let locationsStarted = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        locationsStarted += 1;
        if (locationsStarted === 1) {
          return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
        }
        return new Promise((_resolve, reject) => { rejectSecond = reject; });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;

    const props = (connectionEpoch: number) => ({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      refreshOnDiscoveryOpen: true,
      invoke,
      connectionEpoch,
    });
    const view = renderHook((p: ReturnType<typeof props>) => useControlledRemotePluginEngines(p), {
      initialProps: props(0),
    });

    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(locationsCalls()).toBe(2);

    await act(async () => { view.rerender(props(1)); });
    expect(locationsCalls()).toBe(2);

    await act(async () => {
      rejectSecond(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(3);
    view.unmount();
  });
});
describe('relay reconnect while a controlled catalogue read is in flight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    act(() => { setMobileAuthOwner('resume-locations-owner'); });
    act(() => { setMobileAppForegroundForPluginEngines(true); });
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('wakes a host that is only known through its in-flight catalogue read', async () => {
    const inFlightHost = 'resume-catalogue-inflight-host';
    const pending = vi.fn(() => new Promise(() => {})) as unknown as RemoteInvoke;
    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(inFlightHost));
    expect(version.result.current).toBe(0);

    await act(async () => {
      void loadControlledPluginEngines(inFlightHost, 'agent-in-flight', pending, { force: true, isActive: () => true });
      await Promise.resolve();
    });
    expect(version.result.current).toBe(0);

    await act(async () => { resetControlledPluginEnginesBackoff(); });

    expect(version.result.current).toBe(1);
    version.unmount();
  });
});

describe('relay reconnect while a backoff retry is pending', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    act(() => { setMobileAuthOwner('resume-locations-owner'); });
    act(() => { setMobileAppForegroundForPluginEngines(true); });
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('wakes a host whose backoff entry was evicted while its retry stayed pending', async () => {
    const host = 'resume-evicted-backoff-host';
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;

    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(host));
    expect(version.result.current).toBe(0);

    await act(async () => {
      invalidateControlledPluginEnginesCache(host, 'agent-evicted');
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
      await loadControlledPluginEngines(host, 'agent-evicted', failing, { isActive: () => true });
      await Promise.resolve();
    });
    const beforeReset = version.result.current;
    expect(beforeReset).toBeGreaterThan(0);

    await act(async () => {
      for (let i = 0; i < 256; i += 1) {
        await loadControlledPluginEngines(`evict-host-${i}`, 'agent-evicted', failing, { isActive: () => true });
      }
    });
    expect(version.result.current).toBe(beforeReset);

    await act(async () => { resetControlledPluginEnginesBackoff(); });

    expect(version.result.current).toBe(beforeReset + 1);
    version.unmount();
  });

  it('re-reads an unsettled cold-start catalogue after a reconnect reset clears its retry', async () => {
    const host = 'resume-locations-unsettled-host';
    let engineReads = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [deviceId, channel, payload] = args as [string, string, Array<{ op?: string }>];
      if (deviceId === host && channel === 'maker:model-catalog:read' && payload?.[0]?.op === 'locations') {
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      engineReads += 1;
      if (engineReads === 1) {
        return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;
    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: host,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(engineReads).toBe(1);
    await act(async () => {
      resetControlledPluginEnginesBackoff();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(engineReads).toBe(2);
    view.unmount();
  });

  it('re-reads a failed initial locations list after a reconnect reset', async () => {
    const host = 'resume-locations-failed-host';
    let locationReads = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [deviceId, channel, payload] = args as [string, string, Array<{ op?: string }>];
      if (deviceId === host && channel === 'maker:model-catalog:read' && payload?.[0]?.op === 'locations') {
        locationReads += 1;
        if (locationReads === 1) {
          return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
        }
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;
    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: host,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(locationReads).toBe(1);
    await act(async () => {
      resetControlledPluginEnginesBackoff();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(locationReads).toBe(2);
    view.unmount();
  });

  it('wakes retained catalogue readers when a locations retry returns empty', async () => {
    const host = 'resume-locations-empty-retry-host';
    let locationReads = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [deviceId, channel, payload] = args as [string, string, Array<{ op?: string }>];
      if (deviceId === host && channel === 'maker:model-catalog:read' && payload?.[0]?.op === 'locations') {
        locationReads += 1;
        if (locationReads === 1) return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
        if (locationReads === 2) {
          return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
        }
        return Promise.resolve({ locations: [] });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;
    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(host));
    await act(async () => {
      await loadControlledPluginEngineLocations(host, invoke, true);
    });
    await act(async () => {
      await loadControlledPluginEngineLocations(host, invoke, true, () => true);
      await Promise.resolve();
    });
    const before = version.result.current;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] + 10);
    });
    expect(locationReads).toBe(3);
    expect(version.result.current).toBeGreaterThan(before);
    version.unmount();
  });

  it('notifies keep-only readers when an omitted failed catalogue becomes unavailable', async () => {
    const host = 'failed-empty-omit-host';
    const source = 'studio';
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, source, failing, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(false);

    let renders = 0;
    const view = renderHook(() => {
      renders += 1;
      return usePluginEngineFor(host, 'acp-plugin:example:cli', source);
    });
    const before = renders;
    await act(async () => {
      await loadControlledPluginEngineLocations(
        host,
        vi.fn(async () => ({ locations: [{ agentDeviceId: 'other', name: 'Other' }] })) as unknown as RemoteInvoke,
        true,
      );
    });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    expect(renders).toBeGreaterThan(before);
    view.unmount();
  });

  it('wakes an unsettled cached host after its retry bookkeeping is evicted', async () => {
    const host = 'evicted-retry-host';
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(host));
    await loadControlledPluginEngines(host, 'studio', failing, { force: true });
    for (let index = 0; index < 260; index += 1) {
      await loadControlledPluginEngines(`evict-other-${index}`, 'studio', failing, { force: true });
    }
    const before = version.result.current;
    await act(async () => {
      resetControlledPluginEnginesBackoff();
    });
    expect(version.result.current).toBeGreaterThan(before);
    version.unmount();
  });

  it('wakes a stale successful catalogue after its retry bookkeeping is evicted', async () => {
    const host = 'evicted-stale-host';
    const engine = {
      key: '_ns__local__dsh-acp:dsh',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      ghostId: '_ns__local__dsh-acp',
      harnessId: 'dsh',
      name: 'DeepSeek Harness',
      iconDataUrl: 'data:image/png;base64,AAAA',
      availability: { state: 'available', version: '0.2.2' },
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
      defaultPermissionMode: 'default',
      remoteUse: { supported: true, enabled: true },
    };
    const seed = vi.fn(async () => [engine]);
    await loadControlledPluginEngines(host, 'studio', seed as unknown as RemoteInvoke, { force: true });
    invalidateControlledPluginEnginesCache(host, 'studio');
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, 'studio', failing, { force: true });
    for (let index = 0; index < 260; index += 1) {
      await loadControlledPluginEngines(`evict-stale-other-${index}`, 'studio', failing, { force: true });
    }
    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(host));
    const before = version.result.current;
    await act(async () => {
      resetControlledPluginEnginesBackoff();
    });
    expect(version.result.current).toBeGreaterThan(before);
    version.unmount();
  });

  it('settles an invalidated empty catalogue omitted from locations', async () => {
    const host = 'stale-empty-omit-host';
    const source = 'studio';
    await loadControlledPluginEngines(host, source, vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    invalidateControlledPluginEnginesCache(host, source);
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, source, failing, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(false);
    let renders = 0;
    const view = renderHook(() => {
      renders += 1;
      return usePluginEngineFor(host, 'acp-plugin:example:cli', source);
    });
    const before = renders;
    await act(async () => {
      await loadControlledPluginEngineLocations(
        host,
        vi.fn(async () => ({ locations: [{ agentDeviceId: 'other', name: 'Other' }] })) as unknown as RemoteInvoke,
        true,
      );
    });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    expect(renders).toBeGreaterThan(before);
    view.unmount();
  });

  it('invalidates a reappeared source that was settled absent', async () => {
    const host = 'reappeared-host';
    const source = 'studio';
    const other = [{ agentDeviceId: 'other', name: 'Other' }];
    await loadControlledPluginEngineLocations(host, vi.fn(async () => ({ locations: other })) as unknown as RemoteInvoke, true);
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[PRECONDITION_FAILED] source removed'), { code: 'PRECONDITION_FAILED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, source, failing, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);

    await loadControlledPluginEngineLocations(
      host,
      vi.fn(async () => ({ locations: [...other, { agentDeviceId: source, name: 'Studio' }] })) as unknown as RemoteInvoke,
      true,
    );
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(false);
  });

  it('refreshes a reappeared source with a successful empty catalogue', async () => {
    const host = 'reappeared-empty-host';
    const source = 'studio';
    const other = [{ agentDeviceId: 'other', name: 'Other' }];
    await loadControlledPluginEngineLocations(host, vi.fn(async () => ({ locations: other })) as unknown as RemoteInvoke, true);
    await loadControlledPluginEngines(host, source, vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    await loadControlledPluginEngineLocations(
      host,
      vi.fn(async () => ({ locations: [...other, { agentDeviceId: source, name: 'Studio' }] })) as unknown as RemoteInvoke,
      true,
    );
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(false);
  });

  it('refreshes a reappearing source listed in a degraded locations result', async () => {
    const host = 'degraded-reappear-host';
    const source = 'studio';
    const other = [{ agentDeviceId: 'other', name: 'Other' }];
    await loadControlledPluginEngineLocations(host, vi.fn(async () => ({ locations: other })) as unknown as RemoteInvoke, true);
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[PRECONDITION_FAILED] source removed'), { code: 'PRECONDITION_FAILED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, source, failing, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    await loadControlledPluginEngineLocations(
      host,
      vi.fn(async () => ({ status: 'degraded', locations: [{ agentDeviceId: source, name: 'Studio' }] })) as unknown as RemoteInvoke,
      true,
    );
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(false);
  });

  it('wakes a locations-only host after its retry bookkeeping is evicted', async () => {
    vi.useFakeTimers();
    try {
      const host = 'locations-only-host';
      const failing = vi.fn(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      }) as unknown as RemoteInvoke;
      const version = renderHook(() => useControlledPluginEngineInvalidationVersion(host));
      await loadControlledPluginEngineLocations(host, failing, true);
      for (let index = 0; index < 260; index += 1) {
        await loadControlledPluginEngineLocations(`locations-evict-${index}`, failing, true);
      }
      const before = version.result.current;
      await act(async () => {
        resetControlledPluginEnginesBackoff();
      });
      expect(version.result.current).toBeGreaterThan(before);
      version.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes the affected readers when a reconnect reset clears their retry', async () => {
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;

    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(HOST));
    expect(version.result.current).toBe(0);

    await act(async () => {
      await loadControlledPluginEngineLocations(HOST, failing, true);
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(version.result.current).toBe(0);

    await act(async () => { resetControlledPluginEnginesBackoff(); });

    expect(version.result.current).toBe(1);
    version.unmount();
  });
});
