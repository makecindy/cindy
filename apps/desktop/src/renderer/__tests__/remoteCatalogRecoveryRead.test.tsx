// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';

const world = vi.hoisted(() => ({
  owner: 'test-owner:1', authenticated: false, direct: [] as string[],
  broadcast: (_channel: string, _payload: unknown): void => undefined,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, deviceId: 'self', dataOwnerId: 'test-owner' }),
}));
vi.mock('@/hooks/useGitSafetySettings', () => ({
  prefetchDeviceGitSafetySettings: vi.fn(),
  evictDeviceGitSafetySettings: vi.fn(),
}));
vi.mock('@/features/device-link/mirrorCacheClient', () => ({
  cancelSessionListPersist: vi.fn(),
  clearCachedDevice: vi.fn(),
  clearMirrorCacheAccountState: vi.fn(),
  readCachedSessionList: vi.fn(async () => []),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/cindy-daemon-edge-test/app', getPath: () => '/tmp/cindy-daemon-edge-test', getVersion: () => '0.0.0-test' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../../main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() }),
}));
vi.mock('../../main/authManager', async (original) => ({
  ...(await original<typeof import('../../main/authManager')>()),
  getAuthState: () => ({ isAuthenticated: world.authenticated }),
}));
vi.mock('../../main/clientEndpointsService.js', async (original) => ({
  ...(await original<typeof import('../../main/clientEndpointsService.js')>()),
  getClientEndpoint: () => 'https://fixture.invalid',
}));
vi.mock('../../main/appSessionState.js', async (original) => ({
  ...(await original<typeof import('../../main/appSessionState.js')>()),
  activeOwnerScopeKey: () => world.owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../main/device-link/controllerPresenceDirectory.js', async (original) => ({
  ...(await original<typeof import('../../main/device-link/controllerPresenceDirectory.js')>()),
  projectDirectDataDeviceIds: () => world.direct,
}));
vi.mock('../../main/device-link/windowBroadcast.js', () => ({
  broadcast: (channel: string, payload: unknown) => world.broadcast(channel, payload),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { getCachedDeviceProviders, prefetchDeviceProviders, useDeviceProviders } from '@/hooks/useDeviceProviders';
import { invalidateRemoteCatalogSnapshots } from '@/lib/remoteCatalogSnapshot';
import { getDirectDataDeviceIds, setDeviceLinkDelegatedToDaemon, updateRemoteDaemonEdgeState } from '../../main/device-link/index.js';
import * as continuity from '../../main/device-link/providerMetadataContinuity';

const EVENTS: Record<string, string> = {
  [DEVICE_LINK_PUSH.STATUS_CHANGED]: 'onStatusChanged', [DEVICE_LINK_PUSH.PEER_LINK_REOPENED]: 'onPeerLinkReopened',
};
let listeners: Record<string, Set<(event: unknown) => void>>;
let startedAt: number;
let catalog: string;
let answer: () => Promise<unknown>;
let physical: number[];
let requests: number[];
let subscribed: Promise<void>;
let finishBootstrap: () => void;

const seconds = () => (Date.now() - startedAt) / 1_000;
const reply = (id: string, continuityStamp: object = { providerContinuity: { stale: false, remainingMs: 30 * 60_000 } }) => ({
  providers: [{ id, name: id, connected: true, agents: ['codex'], routing: { codex: {} }, models: { codex: [] } }], ...continuityStamp,
});
const settle = () => act(async () => { for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(0); });
const until = async (at: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(startedAt + at * 1_000 - Date.now()); });
  await settle();
};
const emit = async (name: string, event: unknown) => {
  await act(async () => { for (const listener of [...(listeners[name] ?? [])]) listener(event); });
  await settle();
};
const edge = async (connected: boolean) => {
  await act(async () => updateRemoteDaemonEdgeState({
    connected, transport: connected ? 'relay-ws' : 'disconnected', selfDeviceId: 'self', mode: 'delegated-relay', issue: null,
  }));
  await settle();
};
const reopened = async (deviceId: string) => {
  continuity.expireProviderMetadataFreshness?.(deviceId);
  await emit('onPeerLinkReopened', { deviceId });
};
const open = async (deviceId = 'desk') => {
  await act(async () => { await Promise.resolve(prefetchDeviceProviders(deviceId, { revalidate: true })).catch(() => undefined); });
  await settle();
  return getCachedDeviceProviders(deviceId)?.providers[0]?.id;
};
const bootstrapEndsAt = async (at: number) => { await until(at); finishBootstrap(); await settle(); await settle(); };
const relayReturns = async () => {
  await until(18);
  await edge(false);
  subscribed = new Promise((resolve) => { finishBootstrap = resolve; });
  await until(20);
  await edge(true);
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  startedAt = Date.now();
  world.owner = 'test-owner:1'; world.direct = [];
  setDataOwnerGeneration('test-owner', 1);
  continuity.invalidateProviderMetadataContinuity();
  listeners = {}; physical = []; requests = []; catalog = 'old';
  subscribed = Promise.resolve(); finishBootstrap = () => undefined;
  answer = async () => reply(catalog);
  const events = Object.fromEntries(['onResponsivenessChanged', 'onPresenceChanged', 'onRemotePush', 'onStatusChanged', 'onAccessRevoked',
    'onControlTargetChanged', 'onPeerLinkReset', 'onPeerLinkReopened', 'onDeviceDirectoryInvalidated',
  ].map((name) => [name, (listener: (event: unknown) => void) => {
    (listeners[name] ??= new Set()).add(listener);
    return () => { listeners[name]?.delete(listener); };
  }]));
  world.broadcast = (channel, payload) => {
    for (const listener of [...(listeners[EVENTS[channel] ?? ''] ?? [])]) listener(payload);
  };
  world.authenticated = false; setDeviceLinkDelegatedToDaemon(true); world.authenticated = true;
  await edge(true);
  const invoke = async (deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    if (channel === 'maker:get-capabilities') return { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
    if (channel !== 'maker:provider:list') return [];
    if (deviceId === 'desk') requests.push(seconds());
    const result = await continuity.invokeProviderMetadataContinuity(deviceId, channel, args, async () => {
      if (deviceId === 'desk') physical.push(seconds());
      return { ok: true, result: deviceId === 'desk' ? await answer() : reply(deviceId) };
    });
    if (!result.ok) throw Object.assign(new Error(`[${result.error.code}] ${result.error.message}`), { code: result.error.code });
    return result.result;
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {}, deviceLink: {
    ...events, invoke, subscribe: async () => { await subscribed; return {}; }, unsubscribe: async () => undefined,
    getState: async () => ({ linkStatus: 'online', disabledControlDeviceIds: [], directDataDeviceIds: getDirectDataDeviceIds() }),
    listDevices: async () => ({ devices: ['desk', 'laptop'].map((deviceId) => ({
      deviceId, name: deviceId, platform: 'darwin', appVersion: null, lastSeenAt: null,
      online: true, remoteControlEnabled: true, busy: false, controlEnabled: true, isSelf: false,
    })) }),
  } } });
  renderHook(() => { useDeviceLinkRemoteProjects(); return useDeviceProviders('desk'); });
  await settle(); await settle();
  expect(physical).toEqual([0]);
});
afterEach(() => {
  cleanup();
  invalidateRemoteCatalogSnapshots();
  remoteProjectsStore.clear();
  world.authenticated = false; setDeviceLinkDelegatedToDaemon(false);
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

it.each([24, 30, 35])('keeps the time of a catalog read after the relay returned when the task list finishes at %i s', async (finishedAt) => {
  await relayReturns();
  await until(21);
  expect(await open()).toBe('old');
  await until(22);
  catalog = 'new';
  await bootstrapEndsAt(finishedAt);
  await until(37);
  expect(await open()).toBe('new');
  expect(physical).toEqual([0, 21, 37]);
  expect(requests).toEqual([0, 21, 37]);
});

it('still checks when nothing was read after the relay returned', async () => {
  await until(17);
  await open();
  await relayReturns();
  catalog = 'new';
  await bootstrapEndsAt(24);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 17, 24]);
});

it('checks again when the device link reopened after that read', async () => {
  await relayReturns();
  await until(21);
  await open();
  catalog = 'new';
  await until(25);
  await reopened('desk');
  await bootstrapEndsAt(30);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 21, 30]);
});

it('checks again when the relay dropped a second time after that read', async () => {
  await relayReturns();
  await until(21);
  await open();
  await until(23);
  await edge(false);
  catalog = 'new';
  await until(25);
  await edge(true);
  await bootstrapEndsAt(30);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 21, 30]);
});

it.each(['failed', 'remembered', 'unstamped'] as const)('does not count a %s answer as a read after the relay returned', async (kind) => {
  await relayReturns();
  answer = async () => {
    if (kind === 'failed') throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] timed out'), { code: 'DEVICE_LINK_TIMEOUT' });
    return kind === 'remembered' ? reply('old', { providerContinuity: { stale: true, remainingMs: 60_000 } }) : reply('old', {});
  };
  await until(21);
  await open();
  answer = async () => reply('new');
  const before = requests.length;
  await bootstrapEndsAt(24);
  expect(requests.length).toBe(before + 1);
});

it('does not count a read that later failed to refresh', async () => {
  await relayReturns();
  await until(21);
  await open();
  answer = async () => { throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] timed out'), { code: 'DEVICE_LINK_TIMEOUT' }); };
  await until(37);
  await open();
  answer = async () => reply('new');
  await bootstrapEndsAt(40);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
});

it('does not bring back a catalog refused after that read', async () => {
  await relayReturns();
  await until(21);
  await open();
  await emit('onRemotePush', { deviceId: 'desk', channel: 'maker:provider:changed', payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
  expect(getCachedDeviceProviders('desk')).toBeNull();
  continuity.invalidateProviderMetadataContinuity('desk');
  catalog = 'new';
  await bootstrapEndsAt(24);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 21, 24]);
});

it('does not let a read of one device stand in for another', async () => {
  await relayReturns();
  await until(21);
  expect(await open('laptop')).toBe('laptop');
  catalog = 'new';
  await bootstrapEndsAt(24);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 24]);
});

it('checks again when the direct path was lost and restored after that read', async () => {
  await relayReturns();
  await until(21);
  await open();
  world.direct = ['desk'];
  await until(22);
  await edge(false);
  world.direct = [];
  await emit('onStatusChanged', { status: 'connecting', directDataDeviceIds: [], dataPathChangedDeviceId: 'desk' });
  catalog = 'new';
  await until(23);
  world.direct = ['desk'];
  continuity.expireProviderMetadataFreshness?.('desk');
  await emit('onStatusChanged', { status: 'connecting', directDataDeviceIds: ['desk'], dataPathChangedDeviceId: 'desk' });
  await edge(true);
  await bootstrapEndsAt(24);
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 21, 24]);
});

it('does not use a read of the previous account after switching', async () => {
  await relayReturns();
  await until(21);
  await open();
  world.owner = 'other-owner:1';
  await act(async () => { setDataOwnerGeneration('other-owner', 2); });
  catalog = 'new';
  expect(getCachedDeviceProviders('desk')).toBeNull();
  await bootstrapEndsAt(24);
  expect(await open()).toBe('new');
});

it.each([5_000, 12_000])('shows the answer of a pending check when the clock moves back %i ms before the task list finishes', async (back) => {
  await relayReturns();
  await until(21);
  await open();
  await until(22);
  catalog = 'new';
  await until(37);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  answer = async () => { await gate; return reply(catalog); };
  void prefetchDeviceProviders('desk', { revalidate: true });
  await settle();
  vi.setSystemTime(Date.now() - back);
  startedAt -= back;
  await bootstrapEndsAt(38);
  release();
  await settle();
  expect(getCachedDeviceProviders('desk')?.providers[0]?.id).toBe('new');
  expect(physical).toEqual([0, 21, 37]);
});

it('does not add a request when a slow read was answered less than 15 s before the task list finishes', async () => {
  await relayReturns();
  await until(21);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  answer = async () => { await gate; return reply(catalog); };
  void prefetchDeviceProviders('desk', { revalidate: true });
  await until(25);
  release();
  await settle();
  await bootstrapEndsAt(37);
  expect(requests).toEqual([0, 21]);
  expect(physical).toEqual([0, 21]);
});
