// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  getSelfHostedRelayRouteGeneration,
  setActiveSelfHostedRelay,
  type SelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  activateAutomationsCacheScope,
  clearPersistedAutomationsCache,
  flushAutomationsCache,
  installAutomationsCacheStorage,
  readAutomationsMemoryCache,
  readDetailRunsCache,
  syncAutomationsMemoryCache,
} from '@/scheduler/automationsCacheStore';
import { automationItemKey } from '@/scheduler/automationsModel';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import { useAutomationsData } from '@/scheduler/useAutomationsData';

const RELAY_A: SelfHostedRelayRoute = {
  relayId: 'relay-alpha',
  name: 'Alpha Relay',
  baseUrl: 'https://relay-a.example.invalid',
  credential: 'cred-a',
  signing: null,
};

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  apiFetch: vi.fn(),
  connectionEpoch: 1,
  presenceVersion: 1,
  accountGeneration: 1,
  devicesByRelay: new Map<string, Array<{
    deviceId: string;
    name: string;
    platform: string;
    remoteControlEnabled: boolean;
    isSelf?: boolean;
    online: boolean;
  }>>(),
  latest: null as ReturnType<typeof useAutomationsData> | null,
}));

vi.mock('react-native', () => ({}));

vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(),
  setSecureItem: vi.fn(),
}));

vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid',
  MOBILE_VISUAL_MOCK_ENABLED: false,
  setDeviceLinkApiBaseOverride: vi.fn(),
  getActiveMobileSessionRealm: () => 'global',
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key, language: 'en' },
}));

vi.mock('@/device-link/remoteStatus', () => ({
  formatRemoteError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock('@/device-link/revokedDevicesStore', () => ({
  revokedDevicesStore: { clearRevoked: vi.fn() },
}));

vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => ({ generation: 0 }),
  mobileAgentNetRequiresEncryption: () => false,
}));

vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getDeviceIdentity: () => [],
    setDeviceIdentity: vi.fn(),
    renameDevice: vi.fn(),
    removeDevice: vi.fn(),
    removeDeviceFromDirectory: vi.fn(),
  },
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({
    accountGeneration: h.accountGeneration,
    apiFetch: h.apiFetch,
  }),
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    openLink: h.openLink,
    subscribe: h.subscribe,
    unsubscribe: h.unsubscribe,
    getPresenceAvailability: () => null,
    presenceVersion: h.presenceVersion,
    connectionEpoch: h.connectionEpoch,
  }),
}));

vi.mock('@/device-link/mobileDeviceIconStore', () => ({
  forgetMobileDeviceCustomIcon: vi.fn(async () => {}),
  recordMobileDeviceIconMetadata: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeSchedule(id: string, name: string): RemoteSchedule {
  return {
    id,
    name,
    prompt: `Run ${name}`,
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    status: 'active',
    lastFiredAt: 5_000,
  };
}

function makeRun(id: string, scheduleId: string): RemoteScheduleRun {
  return {
    id,
    scheduleId,
    sessionId: `sess-${id}`,
    status: 'success',
    firedAt: 10_000,
  };
}

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    store,
    port: {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      getAllKeys: vi.fn(async () => [...store.keys()]),
    },
  };
}

function Probe({ focused = true }: { focused?: boolean }) {
  h.latest = useAutomationsData(focused);
  return null;
}

const settle = async () => {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });
  }
};

let root: Root;
let container: HTMLDivElement;
let storage: ReturnType<typeof createMockStorage>;

beforeEach(() => {
  vi.clearAllMocks();
  h.latest = null;
  h.connectionEpoch = 1;
  h.presenceVersion = 1;
  h.accountGeneration = 1;
  h.devicesByRelay.clear();
  h.openLink.mockResolvedValue(undefined);
  h.subscribe.mockResolvedValue(undefined);
  h.unsubscribe.mockResolvedValue(undefined);
  storage = createMockStorage();
  installAutomationsCacheStorage(storage.port);
  setActiveSelfHostedRelay(null);
  setMobileAuthOwner('acct-relay-fence', 'global');
  remoteScheduleEventStore.clearAll();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await clearPersistedAutomationsCache();
  installAutomationsCacheStorage(null);
  setActiveSelfHostedRelay(null);
  setMobileAuthOwner(null);
  remoteScheduleEventStore.clearAll();
  vi.useRealTimers();
});

describe('useAutomationsData relay fencing', () => {
  it('resets state on live relay switch without poisoning the new relay cache and fences late responses', async () => {
    const officialSched = makeSchedule('sched-official', 'Official Job');
    const relayASched = makeSchedule('sched-relay-a', 'Relay A Job');
    const officialRun = makeRun('run-official', officialSched.id);

    let resolveLateList!: (value: unknown) => void;
    let resolveLateDetail!: (value: unknown) => void;
    let resolveLateRuns!: (value: unknown) => void;
    let resolveLatePreview!: (value: unknown) => void;
    let officialListCalls = 0;
    const officialGen = getSelfHostedRelayRouteGeneration();

    h.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/device-link/devices') {
        const key = coldStartRelayKey(getSelfHostedRelayRouteGeneration() === officialGen ? null : RELAY_A);
        return { devices: h.devicesByRelay.get(key) ?? [] };
      }
      return {};
    });

    h.devicesByRelay.set(coldStartRelayKey(null), [
      { deviceId: 'dev-shared', name: 'Mac Studio', platform: 'darwin', remoteControlEnabled: true, online: true },
    ]);
    h.devicesByRelay.set(coldStartRelayKey(RELAY_A), [
      { deviceId: 'dev-shared', name: 'Relay A Mac', platform: 'darwin', remoteControlEnabled: true, online: true },
    ]);

    h.invoke.mockImplementation(async (_deviceId: string, channel: string, [args]: any[]) => {
      const activeGen = getSelfHostedRelayRouteGeneration();
      if (channel === 'maker:schedule:list') {
        if (activeGen === officialGen) {
          officialListCalls += 1;
          if (officialListCalls === 1) return [officialSched];
          return new Promise((resolve) => {
            resolveLateList = resolve;
          });
        }
        return [relayASched];
      }
      if (channel === 'maker:schedule:get') {
        if (activeGen === officialGen && args === 'sched-late-detail') {
          return new Promise((resolve) => {
            resolveLateDetail = resolve;
          });
        }
        return officialSched;
      }
      if (channel === 'maker:schedule:list-runs') {
        if (activeGen === officialGen && args === 'sched-late-runs') {
          return new Promise((resolve) => {
            resolveLateRuns = resolve;
          });
        }
        if (activeGen === officialGen && args === 'sched-preview') {
          return new Promise((resolve) => {
            resolveLatePreview = resolve;
          });
        }
        return [officialRun];
      }
      if (channel === 'maker:schedule:get-inflight-count') return 0;
      return null;
    });

    await act(async () => root.render(createElement(Probe)));
    await settle();
    expect(h.latest!.items.map((item) => item.schedule.id)).toEqual(['sched-official']);

    await act(async () => {
      await h.latest!.loadScheduleDetail('dev-shared', officialSched.id);
      await h.latest!.loadRuns('dev-shared', officialSched.id);
    });
    await settle();
    const officialItemKey = automationItemKey('dev-shared', officialSched.id);
    expect(h.latest!.detailByKey[officialItemKey]?.schedule?.id).toBe('sched-official');
    expect(h.latest!.runsByKey[officialItemKey]?.runs.map((r) => r.id)).toEqual(['run-official']);

    let lateListPromise!: Promise<void>;
    let lateDetailPromise!: Promise<RemoteSchedule | null>;
    let lateRunsPromise!: Promise<void>;
    let latePreviewPromise!: Promise<unknown>;
    await act(async () => {
      lateListPromise = h.latest!.refresh();
      lateDetailPromise = h.latest!.loadScheduleDetail('dev-shared', 'sched-late-detail');
      lateRunsPromise = h.latest!.loadRuns('dev-shared', 'sched-late-runs');
      latePreviewPromise = h.latest!.previewDelete({
        key: automationItemKey('dev-shared', 'sched-preview'),
        deviceId: 'dev-shared',
        deviceName: 'Mac Studio',
        online: true,
        schedule: makeSchedule('sched-preview', 'Preview Job'),
      });
    });
    await settle();

    const relayAKey = coldStartRelayKey(RELAY_A);
    h.devicesByRelay.set(relayAKey, []);
    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    await settle();

    expect(h.latest!.items).toEqual([]);
    expect(h.latest!.detailByKey).toEqual({});
    expect(h.latest!.runsByKey).toEqual({});
    expect(h.latest!.refreshing).toBe(false);
    const currentOwner = getMobileAuthOwner();
    expect(readAutomationsMemoryCache(
      currentOwner,
      relayAKey,
      getSelfHostedRelayRouteGeneration(),
    )).toBeNull();
    expect(readDetailRunsCache(
      currentOwner,
      relayAKey,
      getSelfHostedRelayRouteGeneration(),
    )).toBeNull();

    await act(async () => {
      resolveLateList([makeSchedule('sched-stale-official', 'Stale Official')]);
      resolveLateDetail(makeSchedule('sched-late-detail', 'Late Detail'));
      resolveLateRuns([makeRun('run-late', 'sched-late-runs')]);
      resolveLatePreview([]);
      await Promise.all([lateListPromise, lateDetailPromise, lateRunsPromise]);
    });
    const previewOutcome = await latePreviewPromise;
    await settle();

    expect(previewOutcome).toBeNull();
    expect(h.latest!.items).toEqual([]);
    expect(h.latest!.detailByKey).toEqual({});
    expect(h.latest!.runsByKey).toEqual({});
    await flushAutomationsCache();
    expect(readAutomationsMemoryCache(
      currentOwner,
      relayAKey,
      getSelfHostedRelayRouteGeneration(),
    )).toBeNull();
  });

  it('tears down subscriptions and debounced timers on relay switch and hydrates the target relay cache', async () => {
    vi.useFakeTimers();
    const relayASched = makeSchedule('sched-hydrated-a', 'Hydrated Relay A');
    const officialSched = makeSchedule('sched-official-2', 'Official 2');

    setActiveSelfHostedRelay(RELAY_A);
    const relayAKey = coldStartRelayKey(RELAY_A);
    const owner = getMobileAuthOwner();
    syncAutomationsMemoryCache(
      owner,
      relayAKey,
      getSelfHostedRelayRouteGeneration(),
      [{ deviceId: 'dev-a', deviceName: 'Relay A Host', online: true }],
      {
        'dev-a': { schedules: [relayASched], loading: false, loadedOnce: true, error: null },
      },
    );
    await flushAutomationsCache();
    setActiveSelfHostedRelay(null);

    let listCallsOnOfficial = 0;
    let resolveRelayADevices!: (value: unknown) => void;
    const officialGen = getSelfHostedRelayRouteGeneration();
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path !== '/api/device-link/devices') return {};
      if (getSelfHostedRelayRouteGeneration() === officialGen) {
        return {
          devices: [
            { deviceId: 'dev-official', name: 'Official Host', platform: 'darwin', remoteControlEnabled: true, online: true },
          ],
        };
      }
      return new Promise((resolve) => {
        resolveRelayADevices = resolve;
      });
    });

    let resolveRelayAList!: (value: unknown) => void;
    h.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list' && deviceId === 'dev-official') {
        listCallsOnOfficial += 1;
        return [officialSched];
      }
      if (channel === 'maker:schedule:list' && deviceId === 'dev-a') {
        return new Promise((resolve) => {
          resolveRelayAList = resolve;
        });
      }
      return [];
    });

    await act(async () => root.render(createElement(Probe)));
    await settle();
    expect(h.latest!.items.map((item) => item.schedule.id)).toEqual(['sched-official-2']);
    expect(h.subscribe).toHaveBeenCalledTimes(1);
    expect(listCallsOnOfficial).toBe(1);

    await act(async () => {
      remoteScheduleEventStore.apply('dev-official', {
        type: 'changed',
        scheduleId: officialSched.id,
      });
    });
    await settle();

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    await settle();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await settle();
    expect(listCallsOnOfficial).toBe(1);

    await act(async () => {
      await activateAutomationsCacheScope(owner.accountKey, relayAKey);
    });
    await settle();
    expect(h.latest!.items.map((item) => item.schedule.id)).toEqual(['sched-hydrated-a']);

    await act(async () => {
      resolveRelayADevices({
        devices: [
          { deviceId: 'dev-a', name: 'Relay A Host', platform: 'darwin', remoteControlEnabled: true, online: true },
        ],
      });
      resolveRelayAList?.([relayASched]);
    });
    await settle();
  });
});
