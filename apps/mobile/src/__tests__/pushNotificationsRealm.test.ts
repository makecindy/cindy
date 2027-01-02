import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());
const envState = vi.hoisted(() => ({
  platform: 'ios',
  badgeNative: false,
  activeRealm: 'cn' as 'cn' | 'global',
  buildRegion: 'cn' as 'cn' | 'global' | 'dev',
  endpointByRealm: {
    cn: 'https://relay.cn.example',
    global: 'https://relay.global.example',
  },
}));
const devEnvironmentState = vi.hoisted(() => ({
  active: 'dev' as 'dev' | 'release',
}));
const mocks = vi.hoisted(() => ({
  asyncGetItem: vi.fn(async (key: string) => store.get(key) ?? null),
  loadMobileEndpointsForRealm: vi.fn(async (_realm: 'cn' | 'global') => ({})),
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getDevicePushTokenAsync: vi.fn(),
  readIosPushEnvironment: vi.fn(),
  setNotificationHandler: vi.fn(),
  setBadgeCountAsync: vi.fn(async (_count: number) => true),
  dismissAllNotificationsAsync: vi.fn(async () => {}),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: mocks.asyncGetItem,
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));

vi.mock('expo-notifications', () => ({
  setBadgeCountAsync: mocks.setBadgeCountAsync,
  dismissAllNotificationsAsync: mocks.dismissAllNotificationsAsync,
  setNotificationHandler: mocks.setNotificationHandler,
  getPermissionsAsync: mocks.getPermissionsAsync,
  requestPermissionsAsync: mocks.requestPermissionsAsync,
  getDevicePushTokenAsync: mocks.getDevicePushTokenAsync,
}));

vi.mock('react-native', () => ({
  Platform: { get OS() { return envState.platform; } },
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    isPaused: async () => false,
    get setTaskBadgeIdentity() { return envState.badgeNative ? async () => {} : undefined; },
    get applyTaskBadge() { return envState.badgeNative ? async () => true : undefined; },
  }),
}));

vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US', languageCode: 'en', regionCode: 'US' }],
  getCalendars: () => [{ timeZone: 'America/New_York' }],
}));

vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: mocks.readIosPushEnvironment }));

vi.mock('@/config/env', () => ({
  get AUTH_REGION() {
    return envState.buildRegion;
  },
  BUILD_AUTH_REGION: 'cn',
  getActiveMobileSessionRealm: () => envState.activeRealm,
  loadMobileEndpointsForRealm: mocks.loadMobileEndpointsForRealm,
  getMobileEndpointForRealm: (realm: 'cn' | 'global') =>
    envState.endpointByRealm[realm],
  setDeviceLinkApiBaseOverride: () => {},
}));

vi.mock('@/config/devServerEnvironment', () => ({
  getDevServerEnvironment: () => devEnvironmentState.active,
}));

import {
  type AuthedApiFetch,
  captureActivePushTokenRead,
  configureForegroundNotificationBehavior,
  retryPendingUnregister,
  setPushTaskBadgePreferenceOwner,
  shouldDeferAutomaticPushRegistration,
  syncPushRegistration,
  enablePushNotifications,
  writePushEnabled,
  readPushEnabled,
  unregisterPushTokenBestEffort,
} from '@/notifications/pushNotifications';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { clearNotificationBadge, isNotificationRouteVisible, createTaskBadgeSync } from '@/notifications/notificationBadge';
import { createServerTaskBadgeSync, type TaskBadgeSnapshot } from '@/notifications/taskBadgeSync';
import { readAndroidPushAvailability, setAndroidPushAvailability } from '../notifications/androidPushAvailability';
import { readChatBackgroundEnabled } from '../notifications/chatBackground';

import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const REGISTERED_KEY = 'cindy.push.registered';
const PENDING_KEY = 'cindy.push.pendingUnregister';
const DEV_REGISTERED_KEY = `${REGISTERED_KEY}.dev`;
const RELEASE_REGISTERED_KEY = `${REGISTERED_KEY}.release`;
const DEV_PENDING_KEY = `${PENDING_KEY}.dev`;
const RELEASE_PENDING_KEY = `${PENDING_KEY}.release`;

function setStoredRealms(key: string, realms: Array<'cn' | 'global'>): void {
  store.set(key, JSON.stringify({ version: 1, realms }));
}

function readStoredRealms(key: string): string[] {
  const raw = store.get(key);
  if (!raw) return [];
  if (raw === '1') return ['cn'];
  return (JSON.parse(raw) as { realms: string[] }).realms;
}

describe('push notification realm routing', () => {
  const snapshot = (version: string, badgeCount: number): TaskBadgeSnapshot => ({ schemaVersion: 1,
    accountId: 'account', version, waitingCount: badgeCount, unreadCount: 0, runningCount: 3, badgeCount, complete: true });
  it('keeps a newer push while a shared foreground fetch returns an older count', async () => {
    let resolve!: (value: TaskBadgeSnapshot) => void;
    const fetch = vi.fn(() => new Promise<TaskBadgeSnapshot>(done => { resolve = done; }));
    const sync = createServerTaskBadgeSync(fetch, () => true, 'account');
    const first = sync.refresh();
    const second = sync.refresh();
    expect(fetch).toHaveBeenCalledOnce();
    await sync.accept(snapshot('9007199254740993', 8));
    resolve(snapshot('9007199254740992', 3));
    await Promise.all([first, second]);
    await sync.accept(snapshot('9007199254740993', 3));
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[8]]);
    await sync.accept(snapshot('9007199254740994', 0));
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[8], [0]]);
    sync.dispose();
  });

  it.each([true, false])('delivers a newer same-count native revision while a write awaits (complete=%s)', async complete => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const write = vi.fn(async (value: TaskBadgeSnapshot) => {
      if (value.version === '1') {
        started();
        await blocked;
      }
    });
    const sync = createServerTaskBadgeSync(async () => undefined, () => true, 'account', write);
    const first = sync.accept(snapshot('1', 6));
    await entered;
    await sync.accept({ ...snapshot('3', 6), complete });
    release();
    await first;
    await sync.accept(snapshot('2', 2));
    expect(write.mock.calls.map(([value]) => [value.version, value.badgeCount, value.complete]))
      .toEqual([['1', 6, true], ['3', 6, complete]]);
    sync.dispose();
  });

  it('preserves the native badge on unavailable data and discards late account responses', async () => {
    let resolve!: (value: TaskBadgeSnapshot) => void;
    const fetch = vi.fn<() => Promise<TaskBadgeSnapshot | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const sync = createServerTaskBadgeSync(fetch, () => true, 'account');
    await sync.refresh();
    await expect(sync.refresh()).rejects.toThrow('offline');
    const pending = sync.refresh();
    sync.dispose();
    resolve(snapshot('22', 7));
    await pending;
    expect(mocks.setBadgeCountAsync).not.toHaveBeenCalled();
  });

  it('rejects other accounts and incomplete totals, including older complete responses', async () => {
    const sync = createServerTaskBadgeSync(async () => undefined, () => true, 'account');
    await sync.accept(snapshot('8', 6));
    await sync.accept({ ...snapshot('9', 0), complete: false });
    await sync.accept(snapshot('8', 0));
    await sync.accept({ ...snapshot('10', 0), accountId: 'other' });
    await sync.accept({ ...snapshot('10', 0), badgeCount: -1 });
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[6]]);
    await sync.accept(snapshot('10', 0));
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[6], [0]]);
    sync.dispose();
  });

  it('writes exact task counts, keeps unknown state and clears only a confirmed zero', async () => {
    let count: number | undefined = 6;
    const controller = createTaskBadgeSync(() => count, () => true);
    await controller.sync();
    await controller.sync();
    count = undefined;
    await controller.sync();
    count = 2;
    await controller.sync();
    count = 0;
    await controller.sync();
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[6], [2], [0]]);
    controller.dispose();
  });

  it('writes back 1 after an interleaved 1 -> 2 -> 1 non-forced sync and preserves forced rewrites', async () => {
    let count = 1;
    let releaseTwo!: () => void;
    const written: number[] = [];
    const controller = createTaskBadgeSync(
      () => count,
      () => true,
      async (next) => {
        written.push(next);
        if (next === 2) {
          await new Promise<void>(resolve => { releaseTwo = resolve; });
        }
      },
    );

    await controller.sync();
    count = 2;
    const inflight = controller.sync();
    await vi.waitFor(() => expect(releaseTwo).toBeTypeOf('function'), { interval: 1 });
    count = 1;
    const followUp = controller.sync();
    releaseTwo();
    await Promise.all([inflight, followUp]);
    expect(written).toEqual([1, 2, 1]);

    let releaseForced!: () => void;
    const forcedWritten: number[] = [];
    const forcedController = createTaskBadgeSync(
      () => 3,
      () => true,
      async (next) => {
        forcedWritten.push(next);
        if (forcedWritten.length === 1) {
          await new Promise<void>(resolve => { releaseForced = resolve; });
        }
      },
    );
    const firstForced = forcedController.sync();
    await vi.waitFor(() => expect(releaseForced).toBeTypeOf('function'), { interval: 1 });
    const secondForced = forcedController.sync(true);
    releaseForced();
    await Promise.all([firstForced, secondForced]);
    expect(forcedWritten).toEqual([3, 3]);

    controller.dispose();
    forcedController.dispose();

    const retryWritten: number[] = [];
    let releaseFailed!: () => void;
    const retryController = createTaskBadgeSync(
      () => 4,
      () => true,
      async (next) => {
        retryWritten.push(next);
        if (retryWritten.length === 1) {
          await new Promise<void>(resolve => { releaseFailed = resolve; });
          return false;
        }
        return true;
      },
    );
    const firstAttempt = retryController.sync();
    await vi.waitFor(() => expect(releaseFailed).toBeTypeOf('function'), { interval: 1 });
    const coalescedRetry = retryController.sync();
    releaseFailed();
    await Promise.all([firstAttempt, coalescedRetry]);
    expect(retryWritten).toEqual([4, 4]);
    retryController.dispose();

    const restoreWritten: number[] = [];
    let currentRestoreCount = 1;
    const restoreController = createTaskBadgeSync(
      () => currentRestoreCount,
      () => true,
      async (next) => {
        restoreWritten.push(next);
        return next !== 2;
      },
    );
    await restoreController.sync();
    currentRestoreCount = 2;
    await restoreController.sync();
    currentRestoreCount = 1;
    await restoreController.sync();
    expect(restoreWritten).toEqual([1, 2, 1]);
    restoreController.dispose();
  });

  it('does not restore an old account count after sign-out during a native write', async () => {
    expect(isNotificationRouteVisible('/companions/groups/group?threadRootId=thread',
      { pathname: '/companions/groups/group' })).toBe(false);
    expect(isNotificationRouteVisible('/sessions/task?deviceId=two',
      { pathname: '/sessions/task', deviceId: 'one' })).toBe(false);
    let release!: (value: boolean) => void;
    mocks.setBadgeCountAsync.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const controller = createTaskBadgeSync(() => 6, () => true);
    const writing = controller.sync();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'), { interval: 1 });
    controller.dispose();
    const clear = clearNotificationBadge();
    release(true);
    await Promise.all([writing, clear]);
    await controller.sync();
    expect(mocks.dismissAllNotificationsAsync).toHaveBeenCalledOnce();
    expect(mocks.setBadgeCountAsync.mock.calls).toEqual([[6], [0]]);
  });

  it('keeps a foreground task reminder in the tray without adding a banner', async () => {
    store.set('cindy.push.enabled', '1');
    configureForegroundNotificationBehavior();
    const handler = mocks.setNotificationHandler.mock.calls.at(-1)![0];
    expect(await handler.handleNotification({ request: { content: { data: { deepLink: '/sessions/task' } } } }))
      .toEqual({ shouldShowBanner: false, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false });
    expect(mocks.setBadgeCountAsync).not.toHaveBeenCalled();
    store.set('cindy.push.enabled', '0');
    mocks.setBadgeCountAsync.mockClear();
    expect(await handler.handleNotification({ request: { content: { data: { deepLink: '/sessions/task' } } } }))
      .toMatchObject({ shouldShowList: false, shouldSetBadge: false });
    expect(mocks.setBadgeCountAsync).not.toHaveBeenCalled();
  });

  it.each([true, false])('shows an action failure only in its current lifecycle (current=%s)', async current => {
    store.set('cindy.push.enabled', '0');
    configureForegroundNotificationBehavior(() => true, () => current);
    const handler = mocks.setNotificationHandler.mock.calls.at(-1)![0];
    const notification = { request: { content: { data: { deepLink: '/sessions/task', cindyActionResult: true } } } };
    expect(await handler.handleNotification(notification)).toEqual({
      shouldShowBanner: current, shouldShowList: current, shouldPlaySound: current, shouldSetBadge: false,
    });
    expect(mocks.setBadgeCountAsync).not.toHaveBeenCalled();
  });

  it('requests iOS badge permission along with alerts and sounds', async () => {
    mocks.getPermissionsAsync.mockResolvedValueOnce({ status: 'undetermined', canAskAgain: true });
    mocks.requestPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
    await syncPushRegistration({ enabled: true, apiFetch: vi.fn().mockResolvedValue({}) });
    expect(mocks.requestPermissionsAsync).toHaveBeenCalledWith({ ios: { allowAlert: true, allowSound: true, allowBadge: true } });
  });
  it('fences native token callbacks during logout and permits a new authenticated lifecycle', async () => {
    const requests: string[] = [], events: Promise<unknown>[] = [];
    const apiFetch: AuthedApiFetch = async (_path, opts) => { requests.push(opts.method!); return {registered:true} as never; };
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => { requests.push(opts.method); return {ok:true,status:200}; }));
    mocks.getDevicePushTokenAsync.mockImplementation(async () => {
      const token = { type:'ios' as const, data:'apns-device-token' };
      events.push(syncPushRegistration({enabled:true,apiFetch,deviceToken:token}));
      return token;
    });
    await syncPushRegistration({enabled:true,apiFetch});
    await Promise.all(events.splice(0));
    expect(requests).toEqual(['PUT','PUT']);
    setMobileAuthOwner(null);
    await unregisterPushTokenBestEffort('fixture-access-token','cn');
    await syncPushRegistration({enabled:true,apiFetch});
    await Promise.all(events.splice(0));
    expect(requests).toEqual(['PUT','PUT','DELETE','DELETE']);
    setMobileAuthOwner('next-user','cn');
    await syncPushRegistration({enabled:true,apiFetch});
    await Promise.all(events.splice(0));
    expect(requests.slice(4)).toEqual(['PUT','PUT']);
  });
  it('lets a later token event recover after the first registration failed', async () => {
    const offline = vi.fn(async () => { throw new Error('offline'); });
    await expect(syncPushRegistration({ enabled: true, apiFetch: offline as any })).rejects.toThrow();
    const online = vi.fn().mockResolvedValue({ registered: true });
    const token = { type: 'ios' as const, data: 'apns-device-token' };
    await expect(syncPushRegistration({ enabled: true, apiFetch: online, deviceToken: token })).resolves.toBe('registered');
    expect(online).toHaveBeenCalled();
    await expect(syncPushRegistration({ enabled: true, apiFetch: online, deviceToken: token })).resolves.toBe('skipped');
  });
  it('reuses a confirmed registration on recovery and repairs a later failed rotation', async () => {
    store.set('cindy.push.enabled', '1');
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    await syncPushRegistration({ enabled: true, apiFetch });
    apiFetch.mockClear();
    const recover = () => syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true });
    expect(await recover()).toBe('registered');
    expect(apiFetch).not.toHaveBeenCalled();
    const deviceToken = { type: 'ios' as const, data: 'new-ios-token' };
    const offline = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(syncPushRegistration({ enabled: true, apiFetch: offline, deviceToken })).rejects.toThrow();
    mocks.getDevicePushTokenAsync.mockResolvedValueOnce(deviceToken);
    expect(await recover()).toBe('registered');
    expect(apiFetch).toHaveBeenCalledTimes(2);
    await recover();
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('does not reuse the previous push scope confirmation for a newly available Agent-Net scope', async () => {
    const { installMobileAgentNetPush } = await import('@/device-link/agentNetPushRegistry');
    let scope: string | null = null;
    const mutate = vi.fn(async () => {});
    installMobileAgentNetPush({ selected: () => scope !== null, mutate, clear: () => {},
      scope: () => scope, refreshPreferences: async () => {} });
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    try {
      await writePushEnabled(true);
      await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
      expect(mutate).not.toHaveBeenCalled();
      scope = 'agent-net-scope';
      const recover = () => syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true });
      await expect(recover()).resolves.toBe('registered');
      await expect(recover()).resolves.toBe('registered');
      expect(mutate).toHaveBeenCalledOnce();
    } finally {
      installMobileAgentNetPush({ selected: () => false, mutate: async () => {}, clear: () => {},
        scope: () => null, refreshPreferences: async () => {} });
    }
  });

  it('retains per-service registration failure without leaking tokens or errors', async () => {
    const apiFetch = vi.fn(async (path: string) => {
      if (path === '/v1/push-token') throw Object.assign(new Error('secret-token-in-error'), { status: 503 });
      return { registered: true };
    });
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).rejects.toThrow();
    const raw = store.get('cindy.push.lastRegistration')!;
    const result = JSON.parse(raw);
    expect(result).toMatchObject({ realm: 'cn', appVariant: 'cn', apnsEnv: 'sandbox', stage: 'failed:registering' });
    expect(result.endpoints).toEqual(expect.arrayContaining([
      { service: 'device-link', outcome: 'accepted' },
      { service: 'chat', outcome: 'failed', status: 503 },
    ]));
    expect(raw).not.toContain('secret-token-in-error');
    expect(raw).not.toContain('apns-device-token');
    expect(raw).not.toContain('https://');
  });

  it('keeps the registration result when the queued token event is deduplicated', async () => {
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    const events: Promise<unknown>[] = [];
    mocks.getDevicePushTokenAsync.mockImplementation(async () => {
      const token = { type: 'ios' as const, data: 'apns-device-token' };
      events.push(syncPushRegistration({ enabled: true, apiFetch, deviceToken: token }));
      return token;
    });
    await syncPushRegistration({ enabled: true, apiFetch });
    await Promise.all(events.splice(0));
    const record = JSON.parse(store.get('cindy.push.lastRegistration')!);
    expect(record).toMatchObject({ stage: 'registered', apnsEnv: 'sandbox' });
    expect(record.endpoints).toEqual(expect.arrayContaining([{ service: 'device-link', outcome: 'accepted' }]));
  });

  it('records native failure before HTTP and replaces it after a successful retry', async () => {
    mocks.getDevicePushTokenAsync.mockRejectedValueOnce(new Error('private native details'));
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).rejects.toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('cindy.push.lastRegistration')!)).toMatchObject({ stage: 'failed:device-token' });
    await syncPushRegistration({ enabled: true, apiFetch });
    expect(JSON.parse(store.get('cindy.push.lastRegistration')!)).toMatchObject({ stage: 'registered' });
  });

  it('activates Android delivery after permission and before waiting for Google', async () => {
    envState.platform = 'android';
    await writePushEnabled(false);
    let tokenEntered!: () => void;
    const entered = new Promise<void>(resolve => { tokenEntered = resolve; });
    let failToken!: (error: Error) => void;
    mocks.getDevicePushTokenAsync.mockImplementationOnce(() => {
      tokenEntered(); return new Promise((_, reject) => { failToken = reject; });
    });
    const onEnabled = vi.fn();
    const sync = enablePushNotifications({ apiFetch: vi.fn(), onEnabled });
    await entered;
    try {
      expect(await readPushEnabled()).toBe(true);
      expect(onEnabled).toHaveBeenCalledTimes(1);
    } finally { failToken(new Error('Google unavailable')); await sync; }
  });
  it.each(['ios', 'denied'])('does not early-activate delivery for %s', async condition => {
    envState.platform = condition === 'ios' ? 'ios' : 'android';
    if (condition === 'denied') mocks.getPermissionsAsync.mockResolvedValueOnce({ status: 'denied', canAskAgain: false });
    const onEnabled = vi.fn();
    mocks.getDevicePushTokenAsync.mockImplementationOnce(async () => {
      expect(onEnabled).not.toHaveBeenCalled();
      return { data: 'native-token' };
    });
    const result = await enablePushNotifications({ apiFetch: async <T,>() => ({} as T), onEnabled });
    expect(result).toBe(condition === 'ios' ? 'registered' : 'permission-denied');
    expect(onEnabled).toHaveBeenCalledTimes(condition === 'ios' ? 1 : 0);
  });
  it.each([404, 405])('keeps direct delivery when task push succeeds but chat registration returns %s', async status => {
    envState.platform = 'android'; envState.activeRealm = 'global';
    setAndroidPushAvailability('available');
    const apiFetch = vi.fn(async (path: string) => {
      if (path === '/v1/push-token') throw Object.assign(new Error('unsupported'), { status });
      return {};
    });
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).resolves.toBe('registered');
    expect(readAndroidPushAvailability()).toBe('unavailable');
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['global']);
  });
  it.each([false, true])('allows cloud delivery with both registrations and scopes badge capability (native=%s)', async supported => {
    envState.platform = 'android';
    envState.activeRealm = 'global';
    envState.badgeNative = supported;
    setAndroidPushAvailability('unavailable');
    expect(await readChatBackgroundEnabled()).toBe(true);
    const apiFetch = vi.fn(async (_path: string, _opts: { body?: Record<string, unknown> }) => ({ registered: true, deliveryConfigured: true }));
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).resolves.toBe('registered');
    expect(readAndroidPushAvailability()).toBe('available');
    expect(await readChatBackgroundEnabled()).toBe(false);
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1].body?.taskBadgeVersion)
      .toBe(supported ? 1 : undefined);
    expect(apiFetch.mock.calls.find(([path]) => path === '/v1/push-token')?.[1].body).not.toHaveProperty('taskBadgeVersion');
  });
  it.each([
    { path: '/v1/push-token', response: { registered: true, deliveryConfigured: false } },
    { path: '/api/device-link/push-token', response: { registered: true, deliveryConfigured: false } },
    { path: '/v1/push-token', response: { registered: true } },
    { path: '/api/device-link/push-token', response: { registered: true } },
    { path: '/v1/push-token', response: { registered: true, deliveryConfigured: 'true' } },
    { path: '/v1/push-token', response: null },
  ])('keeps automatic direct delivery for $path with $response', async ({ path, response }) => {
    envState.platform = 'android'; envState.activeRealm = 'global';
    setAndroidPushAvailability('available');
    const apiFetch = vi.fn(async (target: string) => target === path ? response : { registered: true, deliveryConfigured: true });
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).resolves.toBe('registered');
    expect(readAndroidPushAvailability()).toBe('unavailable');
    expect(await readChatBackgroundEnabled()).toBe(true);
    const status = JSON.parse(store.get('cindy.push.lastRegistration')!);
    expect(status.endpoints).toContainEqual({
      service: path === '/v1/push-token' ? 'chat' : 'device-link', outcome: 'accepted',
      ...(typeof response?.deliveryConfigured === 'boolean' ? { deliveryConfigured: response.deliveryConfigured } : {}),
    });
  });
  it('records missing chat APNs configuration without undoing successful iOS token storage', async () => {
    const apiFetch = vi.fn(async (path: string) => ({ registered: true, deliveryConfigured: path !== '/v1/push-token' }));
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).resolves.toBe('registered');
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(store.get('cindy.push.lastRegistration')!)).toMatchObject({ stage: 'registered', endpoints: expect.arrayContaining([
      { service: 'device-link', outcome: 'accepted', deliveryConfigured: true },
      { service: 'chat', outcome: 'accepted', deliveryConfigured: false },
    ]) });
    expect(readStoredRealms(PENDING_KEY)).toEqual([]);
  });
  it('keeps Android opt-in usable through the direct channel when cloud registration fails', async () => {
    envState.platform = 'android';
    const apiFetch = vi.fn(async () => { throw new Error('offline'); });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('local-only');
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['cn']);
    const { readAndroidPushAvailability } = await import('../notifications/androidPushAvailability');
    expect(readAndroidPushAvailability()).toBe('unavailable');
  });
  it('compensates both endpoints when first enable partially fails, retaining retry state if DELETE fails', async () => {
    let failDelete = true;
    const apiFetch = vi.fn(async (path: string, opts: { method?: string }) => {
      if (path === '/v1/push-token' && (opts.method === 'PUT' || failDelete)) throw new Error('offline');
      return {};
    });
    await expect(syncPushRegistration({ enabled: true, apiFetch: apiFetch as any })).rejects.toThrow('offline');
    expect(apiFetch.mock.calls.filter(call => call[1].method === 'DELETE').map(call => call[0]))
      .toEqual(['/api/device-link/push-token', '/v1/push-token']);
    expect(readStoredRealms(PENDING_KEY)).toEqual(['cn']);
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['cn']);
    failDelete = false;
    await retryPendingUnregister(apiFetch as any);
    expect(readStoredRealms(PENDING_KEY)).toEqual([]);
    expect(readStoredRealms(REGISTERED_KEY)).toEqual([]);
  });
  it('passes the thread route to the foreground visibility gate', async () => {
    store.set('cindy.push.enabled', '1');
    const room = '00000000-0000-4000-8000-000000000001';
    const message = '00000000-0000-4000-8000-000000000002';
    const thread = '00000000-0000-4000-8000-000000000003';
    const reading = vi.fn((_route: string) => false);
    configureForegroundNotificationBehavior(reading);
    const handler = mocks.setNotificationHandler.mock.calls.at(-1)![0];
    const notification = { request: { content: { data: { deepLink: `/companions/groups/${room}?messageId=${message}&threadRootId=${thread}` } } } };
    expect(await handler.handleNotification(notification)).toMatchObject({ shouldShowBanner: true });
    expect(reading.mock.calls[0][0]).toContain(`threadRootId=${thread}`);
    reading.mockReturnValue(true);
    expect(await handler.handleNotification(notification)).toMatchObject({ shouldShowBanner: false, shouldPlaySound: false });
  });
  beforeEach(() => {
    setMobileAuthOwner(null);
    setMobileAuthOwner('fixture-user', 'cn');
    vi.clearAllMocks();
    store.clear();
    envState.platform = 'ios';
    envState.badgeNative = false;
    envState.activeRealm = 'cn';
    envState.buildRegion = 'cn';
    devEnvironmentState.active = 'dev';
    mocks.getPermissionsAsync.mockResolvedValue({
      status: 'granted',
      canAskAgain: false,
    });
    mocks.getDevicePushTokenAsync.mockResolvedValue({
      data: 'apns-device-token',
    });
    mocks.readIosPushEnvironment.mockResolvedValue('development');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers a development-signed Release build with sandbox APNs', async () => {
    vi.stubGlobal('__DEV__', false);
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1].body).toMatchObject({ apnsEnv: 'sandbox', taskBadgeVersion: 1 });
    expect(apiFetch.mock.calls.find(([path]) => path === '/v1/push-token')?.[1].body).not.toHaveProperty('taskBadgeVersion');
  });

  it('registers a rotated token without requesting another native token', async () => {
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });
    await syncPushRegistration({ enabled: true, apiFetch });
    apiFetch.mockClear(); mocks.getDevicePushTokenAsync.mockClear();
    await expect(syncPushRegistration({ enabled: true, apiFetch,
      deviceToken: { type: 'ios', data: 'rotated-device-token' },
    })).resolves.toBe('registered');
    expect(mocks.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledTimes(2);
    for (const [, options] of apiFetch.mock.calls) {
      expect(options.body).toMatchObject({ token: 'rotated-device-token', apnsEnv: 'sandbox' });
    }
  });

  it('never uploads a token with an unknown signing environment', async () => {
    mocks.readIosPushEnvironment.mockResolvedValue(null);
    const apiFetch = vi.fn();
    await expect(syncPushRegistration({ enabled: true, apiFetch })).rejects.toThrow('unknown APNs');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('向当前会话区域注册，但推送构建线仍保持安装包区域', async () => {
    envState.activeRealm = 'global';
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });

    await expect(
      syncPushRegistration({ enabled: true, apiFetch }),
    ).resolves.toBe('registered');

    expect(apiFetch).toHaveBeenCalledWith(
      '/api/device-link/push-token',
      expect.objectContaining({
        baseUrl: 'https://relay.global.example',
        method: 'PUT',
        body: expect.objectContaining({
          token: 'apns-device-token',
          appVariant: 'cn',
        }),
      }),
    );
    expect(apiFetch.mock.calls[0]?.[1]?.body).not.toHaveProperty(
      'revocationToken',
    );
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['global']);
  });

  it('自建中转下不登记 device-link 推送,注销仍发往官方地址', async () => {
    setActiveSelfHostedRelay({ relayId: 'relay-1', name: 'Home', baseUrl: 'https://relay.home.example', credential: 'relay-credential', signing: null });
    try {
      const apiFetch = vi.fn().mockResolvedValue({});
      await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
      expect(apiFetch.mock.calls.map(([path, opts]) => `${opts.method} ${path}`)).toEqual(['PUT /v1/push-token']);
      apiFetch.mockClear();
      await expect(syncPushRegistration({ enabled: false, apiFetch })).resolves.toBe('unregistered');
      expect(apiFetch).toHaveBeenCalledWith('/api/device-link/push-token', expect.objectContaining({
        baseUrl: 'https://relay.cn.example',
        method: 'DELETE',
      }));
    } finally {
      setActiveSelfHostedRelay(null);
    }
  });

  it('dev 构建复用 cn 推送构建线向开发环境注册', async () => {
    envState.buildRegion = 'dev';
    expect((await import('@/config/env')).AUTH_REGION).toBe('dev');
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });

    await expect(
      syncPushRegistration({ enabled: true, apiFetch }),
    ).resolves.toBe('registered');

    expect(apiFetch).toHaveBeenCalledWith(
      '/api/device-link/push-token',
      expect.objectContaining({
        baseUrl: 'https://relay.cn.example',
        method: 'PUT',
        body: expect.objectContaining({
          token: 'apns-device-token',
          appVariant: 'cn',
        }),
      }),
    );
    expect(readStoredRealms(DEV_REGISTERED_KEY)).toEqual(['cn']);
    expect(store.has(REGISTERED_KEY)).toBe(false);
  });

  it('CindyDev 的 Dev 与 Release 推送状态互相隔离', async () => {
    envState.buildRegion = 'dev';
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });

    await syncPushRegistration({ enabled: true, apiFetch });
    devEnvironmentState.active = 'release';
    await syncPushRegistration({ enabled: true, apiFetch });

    expect(readStoredRealms(DEV_REGISTERED_KEY)).toEqual(['cn']);
    expect(readStoredRealms(RELEASE_REGISTERED_KEY)).toEqual(['cn']);
    expect(apiFetch).toHaveBeenCalledTimes(4);
    expect(apiFetch.mock.calls.filter(([path]) => path === '/v1/push-token')).toHaveLength(2);
  });

  it('注册期间切换 CindyDev 环境仍把补偿状态留在原 namespace', async () => {
    envState.buildRegion = 'dev';
    let releaseRead: (() => void) | undefined;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    mocks.asyncGetItem.mockImplementationOnce(async (key: string) => {
      expect(key).toBe(DEV_REGISTERED_KEY);
      await readGate;
      return null;
    });
    const apiFetch = vi.fn();

    const registration = syncPushRegistration({ enabled: true, apiFetch });
    await vi.waitFor(() => {
      expect(mocks.asyncGetItem).toHaveBeenCalledWith(DEV_REGISTERED_KEY);
    });
    await unregisterPushTokenBestEffort(null, 'cn');
    devEnvironmentState.active = 'release';
    releaseRead?.();

    await expect(registration).resolves.toBe('skipped');
    expect(apiFetch).not.toHaveBeenCalled();
    expect(readStoredRealms(DEV_REGISTERED_KEY)).toEqual(['cn']);
    expect(readStoredRealms(DEV_PENDING_KEY)).toEqual(['cn']);
    expect(store.has(RELEASE_REGISTERED_KEY)).toBe(false);
    expect(store.has(RELEASE_PENDING_KEY)).toBe(false);
  });

  it('Release 环境不读取旧 CindyDev 的无后缀状态', async () => {
    envState.buildRegion = 'dev';
    devEnvironmentState.active = 'release';
    setStoredRealms(REGISTERED_KEY, ['global']);
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });

    await syncPushRegistration({ enabled: true, apiFetch });

    expect(readStoredRealms(RELEASE_REGISTERED_KEY)).toEqual(['cn']);
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['global']);
  });

  it('Dev 环境把旧 CindyDev 的无后缀状态迁移到环境专属 key', async () => {
    envState.buildRegion = 'dev';
    setStoredRealms(REGISTERED_KEY, ['global']);
    const apiFetch = vi.fn().mockResolvedValue({ registered: true });

    await syncPushRegistration({ enabled: true, apiFetch });

    expect(readStoredRealms(DEV_REGISTERED_KEY)).toEqual(['cn', 'global']);
    expect(store.has(REGISTERED_KEY)).toBe(false);
  });

  it('切换区域前用旧 token 向显式冻结的旧区域撤销', async () => {
    setStoredRealms(REGISTERED_KEY, ['global']);
    envState.platform = 'ios';
    envState.activeRealm = 'cn';
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);

    await unregisterPushTokenBestEffort('old-global-token', 'global');

    expect(mocks.loadMobileEndpointsForRealm).toHaveBeenCalledWith('global');
    expect(fetch).toHaveBeenCalledWith(
      'https://relay.global.example/api/device-link/push-token',
      expect.objectContaining({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer old-global-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: 'apns-device-token' }),
      }),
    );
    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('relay.cn.example'),
      expect.anything(),
    );
    expect(readStoredRealms(REGISTERED_KEY)).toEqual([]);
    expect(readStoredRealms(PENDING_KEY)).toEqual([]);
  });

  it('只用当前会话补偿当前区域，另一区域标记保持不动', async () => {
    setStoredRealms(REGISTERED_KEY, ['cn', 'global']);
    setStoredRealms(PENDING_KEY, ['cn', 'global']);
    envState.platform = 'ios';
    envState.activeRealm = 'cn';
    const cnApiFetch = vi.fn().mockResolvedValue({ deleted: true });

    const offlineApiFetch = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await retryPendingUnregister(offlineApiFetch)).toBe(false);
    expect(readStoredRealms(PENDING_KEY)).toEqual(expect.arrayContaining(['cn', 'global']));
    expect(await retryPendingUnregister(cnApiFetch)).toBe(true);

    expect(cnApiFetch).toHaveBeenCalledWith(
      '/api/device-link/push-token',
      expect.objectContaining({
        baseUrl: 'https://relay.cn.example',
        method: 'DELETE',
        body: { token: 'apns-device-token' },
      }),
    );
    expect(readStoredRealms(PENDING_KEY)).toEqual(['global']);
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['global']);

    envState.activeRealm = 'global';
    const globalApiFetch = vi.fn().mockResolvedValue({ deleted: true });
    await retryPendingUnregister(globalApiFetch);

    expect(globalApiFetch).toHaveBeenCalledWith(
      '/api/device-link/push-token',
      expect.objectContaining({
        baseUrl: 'https://relay.global.example',
      }),
    );
    expect(readStoredRealms(PENDING_KEY)).toEqual([]);
    expect(readStoredRealms(REGISTERED_KEY)).toEqual([]);
  });

  it('旧 token 不可用时不跨区请求，只保留旧区域标记', async () => {
    setStoredRealms(REGISTERED_KEY, ['global']);
    envState.platform = 'ios';
    envState.activeRealm = 'cn';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await unregisterPushTokenBestEffort(null, 'global');

    expect(fetch).not.toHaveBeenCalled();
    expect(readStoredRealms(REGISTERED_KEY)).toEqual(['global']);
    expect(readStoredRealms(PENDING_KEY)).toEqual(['global']);
  });

  it('关闭通知失败时把补偿固定在请求开始时的区域', async () => {
    setStoredRealms(REGISTERED_KEY, ['global']);
    envState.activeRealm = 'global';
    const apiFetch = vi.fn().mockRejectedValue(new Error('offline'));

    await expect(
      syncPushRegistration({ enabled: false, apiFetch }),
    ).rejects.toThrow('offline');

    envState.platform = 'ios';
    envState.activeRealm = 'cn';
    expect(readStoredRealms(PENDING_KEY)).toEqual(['global']);
  });

  it('apiFetch terminal handler 内同步退登不会等待自身', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);
    const apiFetch = vi.fn(async () => {
      await unregisterPushTokenBestEffort('access-token', 'cn');
      throw new Error('account unavailable');
    });

    await expect(
      syncPushRegistration({ enabled: true, apiFetch }),
    ).rejects.toThrow('account unavailable');

    expect(fetch).toHaveBeenCalledWith(
      'https://relay.cn.example/api/device-link/push-token',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer access-token',
        }),
      }),
    );
    expect(readStoredRealms(PENDING_KEY)).toEqual(['cn']);
  });

  it('关闭同步读取状态期间若发生退登，不会在旧生命周期发送认证请求', async () => {
    setStoredRealms(REGISTERED_KEY, ['cn']);
    const storedRegisteredState = store.get(REGISTERED_KEY) ?? null;
    let releaseRead: (() => void) | undefined;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    mocks.asyncGetItem.mockImplementationOnce(async () => {
      await readGate;
      return storedRegisteredState;
    });
    const apiFetch = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const disableSync = syncPushRegistration({ enabled: false, apiFetch });
    await vi.waitFor(() => {
      expect(mocks.asyncGetItem).toHaveBeenCalledWith(REGISTERED_KEY);
    });
    await unregisterPushTokenBestEffort(null, 'cn');
    releaseRead?.();

    await expect(disableSync).resolves.toBe('skipped');
    expect(apiFetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('logs allowlisted push failure codes without raw secrets and applies cooldown to automatic recovery on persistent server config errors', async () => {
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const { installMobileAgentNetPush } = await import('@/device-link/agentNetPushRegistry');
    const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => logs.push({ level, scope, args }));
    const mutate = vi.fn(async () => {
      throw new Error('NOTIFICATION_PROVIDER_NOT_CONFIGURED');
    });
    installMobileAgentNetPush({
      selected: () => true,
      mutate,
      clear: () => {},
      scope: () => 'scope-1',
      refreshPreferences: async () => {},
    });
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 5_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      await writePushEnabled(true);
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn() })).rejects.toThrow('NOTIFICATION_PROVIDER_NOT_CONFIGURED');
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(logs).toContainEqual(expect.objectContaining({
        level: 'warn',
        scope: 'network',
        args: ['push registration', { stage: 'failed', code: 'NOTIFICATION_PROVIDER_NOT_CONFIGURED' }],
      }));
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn(), skipConfirmed: true })).resolves.toBe('skipped');
      expect(mutate).toHaveBeenCalledTimes(1);
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn() })).rejects.toThrow('NOTIFICATION_PROVIDER_NOT_CONFIGURED');
      expect(mutate).toHaveBeenCalledTimes(2);
      now += 15 * 60_000 + 1;
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn(), skipConfirmed: true })).rejects.toThrow('NOTIFICATION_PROVIDER_NOT_CONFIGURED');
      expect(mutate).toHaveBeenCalledTimes(3);
      await expect(syncPushRegistration({
        enabled: true,
        apiFetch: vi.fn(),
        deviceToken: { type: 'ios', data: 'apns-device-token' },
      })).resolves.toBe('skipped');
      expect(mutate).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
      setMobileDebugSink(undefined);
      installMobileAgentNetPush({
        selected: () => false,
        mutate: async () => {},
        clear: () => {},
        scope: () => null,
        refreshPreferences: async () => {},
      });
    }
  });

  it('skips echoed iOS token callbacks after a failed parent read and logs failedAt for uncoded errors', async () => {
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => logs.push({ level, scope, args }));
    const failingApiFetch = vi.fn(async () => {
      throw new Error('opaque-native-failure-detail');
    });
    let tokenRead: ReturnType<typeof captureActivePushTokenRead>;
    const token = { type: 'ios' as const, data: 'echoed-apns-token' };
    mocks.getDevicePushTokenAsync.mockImplementationOnce(async () => {
      tokenRead = captureActivePushTokenRead();
      return token;
    });
    try {
      await writePushEnabled(true);
      await expect(syncPushRegistration({ enabled: true, apiFetch: failingApiFetch as any })).rejects.toThrow('opaque-native-failure-detail');
      expect(tokenRead).toBeDefined();
      expect(captureActivePushTokenRead()).toBeUndefined();
      await expect(syncPushRegistration({ enabled: true, apiFetch: failingApiFetch as any, deviceToken: token, tokenRead })).resolves.toBe('skipped');
      expect(failingApiFetch).toHaveBeenCalledTimes(2);
      const failureLogs = logs.filter((entry) => entry.level === 'warn' && entry.args[0] === 'push registration');
      expect(failureLogs).toEqual([
        expect.objectContaining({
          args: ['push registration', { stage: 'failed', failedAt: 'registering' }],
        }),
      ]);
      expect(JSON.stringify(failureLogs)).not.toContain('opaque-native-failure-detail');
      expect(JSON.stringify(failureLogs)).not.toContain('echoed-apns-token');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('omits taskBadgeVersion when Home filters are active and restores it when cleared', async () => {
    const { saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    const apiFetch = vi.fn().mockResolvedValue({ registered: true, deliveryConfigured: true });
    const owner = JSON.stringify([undefined, undefined, undefined, 'fixture-user']);
    setPushTaskBadgePreferenceOwner(owner);
    await writePushEnabled(true);

    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    const firstDeviceLinkCall = apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token');
    expect(firstDeviceLinkCall?.[1]?.body).toMatchObject({ taskBadgeVersion: 1 });

    apiFetch.mockClear();
    await expect(syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true })).resolves.toBe('registered');
    expect(apiFetch).not.toHaveBeenCalled();

    await saveHomeViewPreferences({ hideAutomations: true });
    await expect(syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true })).resolves.toBe('registered');
    const filteredCall = apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token');
    expect(filteredCall).toBeDefined();
    expect(filteredCall?.[1]?.body).not.toHaveProperty('taskBadgeVersion');

    apiFetch.mockClear();
    await saveHomeViewPreferences({ hideIm: true });
    await expect(syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true })).resolves.toBe('registered');
    expect(apiFetch).not.toHaveBeenCalled();

    await saveHomeViewPreferences({ hideAutomations: false, hideIm: false });
    await expect(syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true })).resolves.toBe('registered');
    const restoredCall = apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token');
    expect(restoredCall?.[1]?.body).toMatchObject({ taskBadgeVersion: 1 });
  });

  it('scopes the selected-device task badge to the registering account', async () => {
    const { saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    const apiFetch = vi.fn().mockResolvedValue({ registered: true, deliveryConfigured: true });
    const preferenceOwner = JSON.stringify([undefined, undefined, undefined, 'fixture-user']);
    const accountKey = getMobileAuthOwner().accountKey;
    setPushTaskBadgePreferenceOwner(preferenceOwner);
    await writePushEnabled(true);

    await saveHomeViewPreferences({
      selectedDevice: { deviceId: 'device-d', name: 'D' },
      selectedDeviceOwner: accountKey,
    });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1]?.body)
      .not.toHaveProperty('taskBadgeVersion');

    apiFetch.mockClear();
    await saveHomeViewPreferences({ selectedDevice: null });
    await expect(syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true })).resolves.toBe('registered');
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1]?.body)
      .toMatchObject({ taskBadgeVersion: 1 });

    setMobileAuthOwner('other-user', 'cn');
    setPushTaskBadgePreferenceOwner(JSON.stringify([undefined, undefined, undefined, 'other-user']));
    apiFetch.mockClear();
    await saveHomeViewPreferences({
      selectedDevice: { deviceId: 'device-d', name: 'D' },
      selectedDeviceOwner: accountKey,
    });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1]?.body)
      .toMatchObject({ taskBadgeVersion: 1 });
  });

  it('omits taskBadgeVersion when owner-scoped project filter is active or preference read fails', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const { saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    const apiFetch = vi.fn().mockResolvedValue({ registered: true, deliveryConfigured: true });
    const owner = JSON.stringify(['p-1', 'personal', null, 'fixture-user']);
    setPushTaskBadgePreferenceOwner(owner);

    await saveHomeViewPreferences({ projectFilter: { owner, value: ['device:mac-1:/repo/a'] } });
    await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1]?.body)
      .not.toHaveProperty('taskBadgeVersion');

    apiFetch.mockClear();
    const getItemSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === 'xdt-maker.mobile.home.view-preferences.v1') throw new Error('disk failure');
      return store.get(key) ?? null;
    });
    try {
      await expect(syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
      expect(apiFetch.mock.calls.find(([path]) => path === '/api/device-link/push-token')?.[1]?.body)
        .not.toHaveProperty('taskBadgeVersion');
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('logs structured iOS Agent-Net validation and Keychain OSStatus diagnostic codes without triggering server cooldown', async () => {
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const { installMobileAgentNetPush } = await import('@/device-link/agentNetPushRegistry');
    const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => logs.push({ level, scope, args }));
    const mutate = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('AGENT_NET_NOTIFICATION_CONFIG_INVALID:EXPIRED'), { code: 'ERR_UNEXPECTED' }))
      .mockRejectedValueOnce(Object.assign(new Error("Calling the 'configureNotifications' function has failed\n→ Caused by: AGENT_NET_NOTIFICATION_KEYCHAIN_FAILED:UPDATE:-34018"), { code: 'ERR_UNEXPECTED' }));
    installMobileAgentNetPush({
      selected: () => true,
      mutate,
      clear: () => {},
      scope: () => 'scope-1',
      refreshPreferences: async () => {},
    });
    try {
      await writePushEnabled(true);
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn() })).rejects.toThrow('AGENT_NET_NOTIFICATION_CONFIG_INVALID:EXPIRED');
      await expect(syncPushRegistration({ enabled: true, apiFetch: vi.fn() })).rejects.toThrow('AGENT_NET_NOTIFICATION_KEYCHAIN_FAILED:UPDATE:-34018');
      expect(logs).toContainEqual(expect.objectContaining({
        level: 'warn',
        scope: 'network',
        args: ['push registration', { stage: 'failed', code: 'AGENT_NET_NOTIFICATION_CONFIG_INVALID:EXPIRED' }],
      }));
      expect(logs).toContainEqual(expect.objectContaining({
        level: 'warn',
        scope: 'network',
        args: ['push registration', { stage: 'failed', code: 'AGENT_NET_NOTIFICATION_KEYCHAIN_FAILED:UPDATE:-34018' }],
      }));
      await expect(shouldDeferAutomaticPushRegistration()).resolves.toBe(false);
    } finally {
      setMobileDebugSink(undefined);
      installMobileAgentNetPush({
        selected: () => false,
        mutate: async () => {},
        clear: () => {},
        scope: () => null,
        refreshPreferences: async () => {},
      });
    }
  });
});
