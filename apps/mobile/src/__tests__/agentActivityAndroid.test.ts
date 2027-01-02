// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';

const fixture = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  appState: { currentState: 'active' },
  appStateListeners: new Set<(state: string) => void>(),
  availabilityListeners: new Set<() => void>(),
  chatBackgroundListeners: new Set<() => void>(),
  pushPrefListeners: new Set<() => void>(),
  pushTokenListeners: new Set<(token: { type: string; data: string | null }) => void>(),
  deviceToken: 'fcm-android-token-1' as string | null,
  echoPushTokenReads: 0,
  pushEnabled: true,
  chatBackgroundEnabled: true,
  relay: null as { baseUrl: string } | null,
  t: (key: string) => key,
  auth: {
    initialized: true,
    isAuthenticated: true,
    user: { id: 'account-android' },
    accountGeneration: 1,
    getAccessToken: async (): Promise<string | null> => 'android-access-token',
  },
  link: {
    status: 'online',
    presenceVersion: 0,
    connectionEpoch: 0,
    rosterVersion: 0,
    getConnectionState: vi.fn((_deviceId: string) => ({ status: 'online' })),
    getPresenceAvailability: vi.fn((_deviceId: string) => true),
    getSubscriptionIdentity: vi.fn((_deviceId: string): string | null => 'acknowledged'),
    readDeviceList: vi.fn(async () => ({
      devices: [{ deviceId: 'mac-1', online: true, platform: 'darwin', remoteControlEnabled: true }],
    })),
    invoke: vi.fn(),
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
  },
  native: {
    isSupported: vi.fn(() => true),
    configureAccount: vi.fn(async () => {}),
    setPreferenceEnabled: vi.fn(async () => {}),
    getPushRegistration: vi.fn(),
    setState: vi.fn(),
    updateForeground: vi.fn(),
    markStale: vi.fn(),
    openSystemSettings: vi.fn(async () => true),
    addListener: vi.fn((_event: string, _listener: () => void) => ({ remove: vi.fn() })),
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: Object.assign(fixture.appState, {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      fixture.appStateListeners.add(listener);
      return { remove: () => fixture.appStateListeners.delete(listener) };
    },
  }),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'CindyAgentActivity' ? fixture.native : null),
}));
vi.mock('expo-linking', () => ({
  createURL: (path: string, options?: { queryParams?: { deviceId?: string } }) =>
    `cindy://${path}${options?.queryParams?.deviceId ? `?deviceId=${options.queryParams.deviceId}` : ''}`,
}));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
  getActiveMobileSessionRealm: () => 'global',
  getMobileEndpointForRealm: () => 'https://example.test',
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => fixture.relay,
  getSelfHostedRelayRouteGeneration: () => 0,
  subscribeSelfHostedRelayRoute: () => () => undefined,
  waitForSelfHostedRelayRoute: () => Promise.resolve(),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: fixture.t }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => fixture.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { fixture.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { fixture.storage.delete(key); }),
  },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => fixture.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => fixture.link }));
vi.mock('@/notifications/androidPushAvailability', () => ({
  subscribeAndroidPushAvailability: (listener: () => void) => {
    fixture.availabilityListeners.add(listener);
    return () => fixture.availabilityListeners.delete(listener);
  },
}));
vi.mock('@/notifications/chatBackground', () => ({
  readChatBackgroundEnabled: vi.fn(async () => fixture.chatBackgroundEnabled),
  subscribeChatBackground: (listener: () => void) => {
    fixture.chatBackgroundListeners.add(listener);
    return () => fixture.chatBackgroundListeners.delete(listener);
  },
}));
vi.mock('@/notifications/pushNotifications', () => ({
  readPushEnabled: vi.fn(async () => fixture.pushEnabled),
  subscribePushPreferences: (listener: () => void) => {
    fixture.pushPrefListeners.add(listener);
    return () => fixture.pushPrefListeners.delete(listener);
  },
}));
vi.mock('@/notifications/nativeNotifications', () => ({
  default: {
    getDevicePushTokenAsync: vi.fn(async () => {
      const token = { type: 'android', data: fixture.deviceToken };
      if (fixture.echoPushTokenReads > 0) {
        fixture.echoPushTokenReads -= 1;
        queueMicrotask(() => {
          for (const listener of fixture.pushTokenListeners) listener(token);
        });
      }
      return token;
    }),
    addPushTokenListener: (listener: (token: { type: string; data: string | null }) => void) => {
      fixture.pushTokenListeners.add(listener);
      return { remove: () => fixture.pushTokenListeners.delete(listener) };
    },
  },
}));

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import nativeNotifications from '@/notifications/nativeNotifications';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { AgentActivityBridge } from '@/widgets/AgentActivityBridge';
import { projectAgentActivity } from '@/widgets/agentActivity';
import {
  activityAccountScope,
  agentActivityNative,
  startActivityPushSync,
  unregisterActivityPush,
  type ActivityPushRegistration,
} from '@/widgets/agentActivityPush';
import {
  FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS,
  receiveHostTaskActivity,
  startForegroundTaskActivity,
} from '@/widgets/foregroundTaskActivity';
import { resetLiveActivityPreferenceForTests, saveLiveActivityPreference } from '@/widgets/liveActivityPreference';

function makeSession(id: string, title: string): RemoteSession {
  return {
    id,
    userId: 'account-android',
    deviceLinkDeviceId: 'mac-1',
    title,
    workingDir: '/repo/cindy',
    workspaceKind: 'project',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };
}

function androidRegistration(overrides: Partial<ActivityPushRegistration> = {}): ActivityPushRegistration {
  return {
    platform: 'android',
    supported: true,
    accountScope: activityAccountScope('account-android'),
    enabled: true,
    active: false,
    notificationsEnabled: true,
    canPostPromoted: true,
    startToken: null,
    updateToken: null,
    activityId: null,
    dismissed: false,
    supportsInputPushToken: false,
    ...overrides,
  };
}

const labels = {
  attention: 'Waiting',
  running: 'Working',
  completed: 'Done',
  error: 'Error',
  stale: 'Waiting for update',
};

describe('Android 16 Live Updates', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.clearAllMocks();
    fixture.storage.clear();
    fixture.appState.currentState = 'active';
    fixture.appStateListeners.clear();
    fixture.availabilityListeners.clear();
    fixture.chatBackgroundListeners.clear();
    fixture.pushPrefListeners.clear();
    fixture.pushTokenListeners.clear();
    fixture.deviceToken = 'fcm-android-token-1';
    fixture.echoPushTokenReads = 0;
    fixture.pushEnabled = true;
    fixture.chatBackgroundEnabled = true;
    fixture.relay = null;
    remoteSessionStore.clear();
    resetLiveActivityPreferenceForTests();
    setMobileAuthOwner('account-android', 'global');
    fixture.native.getPushRegistration.mockResolvedValue(androidRegistration());
    fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    if (root) {
      await act(() => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
    remoteSessionStore.clear();
    vi.unstubAllGlobals();
  });

  it('loads the native module on supported Android 16 devices and restricts local projection to ongoing tasks', () => {
    expect(agentActivityNative).toBe(fixture.native);

    const running = makeSession('run-1', 'Build Android');
    const completed = makeSession('done-1', 'Finished Task');
    const errored = makeSession('err-1', 'Failed Task');
    const waiting = makeSession('wait-1', 'Approve Patch');
    const activities = new Map([
      [running.id, { sessionId: running.id, phase: 'running' as const, compactDetail: '', attention: false }],
      [completed.id, { sessionId: completed.id, phase: 'completed' as const, compactDetail: '', attention: true }],
      [errored.id, { sessionId: errored.id, phase: 'error' as const, compactDetail: '', attention: true }],
      [waiting.id, { sessionId: waiting.id, phase: 'needs-interaction' as const, compactDetail: '', attention: true }],
    ]);
    const url = (row: RemoteSession) => `cindy:///sessions/${row.id}?deviceId=${row.deviceLinkDeviceId}`;

    expect(projectAgentActivity([completed, errored], row => activities.get(row.id) ?? null, labels, url, labels.stale, {
      ongoingOnly: true,
    })).toBeNull();

    expect(projectAgentActivity([completed, errored, running], row => activities.get(row.id) ?? null, labels, url, labels.stale, {
      ongoingOnly: true,
    })?.state).toMatchObject({
      status: 'running',
      title: 'Build Android',
      count: 1,
      runningCount: 1,
      attentionCount: 0,
      labels: { attention: 'Waiting', running: 'Working', stale: 'Waiting for update' },
    });

    expect(projectAgentActivity([completed, running, waiting], row => activities.get(row.id) ?? null, labels, url, labels.stale, {
      ongoingOnly: true,
    })?.state).toMatchObject({
      status: 'attention',
      title: 'Approve Patch',
      count: 2,
      runningCount: 1,
      attentionCount: 1,
    });
  });

  const claudeIdle = { type: 'status', source: 'claude-code', data: { status: 'Done', isRunning: false } };
  it.each([
    { scenario: 'direct completion', pending: [] },
    {
      scenario: 'compact queued until a later push batch',
      compactQueued: true,
      pending: [
        { type: 'done', data: {} },
        { type: 'status', data: { status: 'Done', isRunning: false } },
      ],
    },
    { scenario: 'Claude completion', pending: [claudeIdle] },
    {
      scenario: 'Pi silent stop with a trailing Done before resume',
      pending: [
        { type: 'done', source: 'pi', data: { silentStop: true } },
        { type: 'status', source: 'pi', data: { status: 'Done', isRunning: false } },
        { type: 'status', source: 'pi', data: { isRunning: true } },
      ],
    },
    {
      scenario: 'Claude silent stop followed by a resumed turn',
      pending: [
        claudeIdle,
        { type: 'done', source: 'claude-code', data: { silentStop: true } },
        { type: 'status', source: 'claude-code', data: { isRunning: true } },
      ],
    },
  ])('ends a self-hosted live update only on final completion ($scenario)', async ({ pending, compactQueued }) => {
    fixture.relay = { baseUrl: 'https://relay.example.invalid' };
    const row = makeSession('run-1', 'Android Build');
    remoteSessionStore.setDeviceSessions('mac-1', 'Mac', [row]);
    remoteSessionStore.applyRemotePush('mac-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: row.id, phase: 'running', attention: false,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(createElement(AgentActivityBridge)); });
    await vi.waitFor(() => {
      expect(fixture.native.setState).toHaveBeenLastCalledWith(expect.stringContaining('"status":"running"'));
    });

    if (compactQueued) {
      await act(async () => {
        remoteSessionStore.applyRemotePush('mac-1', 'maker:input:projection', {
          sessionId: row.id, pendingQueue: [], compactQueued: true,
        });
      });
    }
    for (const event of pending) {
      await act(async () => {
        remoteSessionStore.applyRemotePush('mac-1', 'maker:event', { sessionId: row.id, event });
      });
      expect(remoteSessionStore.getSessionLiveActivity(row.id)?.phase).toBe('running');
      expect(fixture.native.setState).toHaveBeenLastCalledWith(expect.stringContaining('"status":"running"'));
    }

    if (compactQueued) {
      await act(async () => {
        remoteSessionStore.applyRemotePush('mac-1', 'maker:input:projection', { sessionId: row.id, pendingQueue: [] });
        remoteSessionStore.applyRemotePush('mac-1', 'maker:event', {
          sessionId: row.id, event: { type: 'status', data: { isRunning: true } },
        });
      });
    }
    await act(async () => {
      remoteSessionStore.applyRemotePush('mac-1', 'maker:event', {
        sessionId: row.id, event: { type: 'done', data: {} },
      });
    });
    expect(remoteSessionStore.isSessionRunning(row.id, 'mac-1')).toBe(false);
    expect(fixture.native.setState).toHaveBeenLastCalledWith(null);
  });

  it('projects ongoingSelected in foreground ongoingOnly mode and falls back cleanly for older hosts', async () => {
    vi.useFakeTimers();
    const writes: Array<unknown> = [];
    fixture.link.invoke.mockResolvedValueOnce({
      schemaVersion: 1,
      revision: 1,
      waitingCount: 0,
      unreadCount: 2,
      runningCount: 1,
      selected: { sessionId: 'done-1', title: 'Finished', status: 'completed' },
      ongoingSelected: { sessionId: 'run-1', title: 'Compiling', status: 'running' },
    });
    const controller = startForegroundTaskActivity(fixture.link as never, {
      active: () => true,
      labels,
      staleDetail: labels.stale,
      url: (deviceId, sessionId) => `cindy:///sessions/${sessionId}?deviceId=${deviceId}`,
      rootUrl: 'cindy:///',
      ongoingOnly: true,
      write: (state) => writes.push(state),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        status: 'running',
        title: 'Compiling',
        count: 1,
        runningCount: 1,
        attentionCount: 0,
        url: 'cindy:///sessions/run-1?deviceId=mac-1',
        labels: { attention: 'Waiting', running: 'Working', stale: 'Waiting for update' },
      });

      receiveHostTaskActivity('mac-1', {
        schemaVersion: 1,
        revision: 2,
        waitingCount: 0,
        unreadCount: 1,
        runningCount: 2,
        selected: { sessionId: 'done-1', title: 'Finished', status: 'completed' },
      });
      await vi.advanceTimersByTimeAsync(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({
        status: 'running',
        title: 'Working',
        count: 2,
        runningCount: 2,
        url: 'cindy:///',
      });

      receiveHostTaskActivity('mac-1', {
        schemaVersion: 1,
        revision: 3,
        waitingCount: 0,
        unreadCount: 1,
        runningCount: 2,
        selected: { sessionId: 'done-1', title: 'Finished', status: 'completed' },
        ongoingSelected: { sessionId: '', title: 'Invalid', status: 'completed' },
      });
      await vi.advanceTimersByTimeAsync(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS);
      expect(writes).toHaveLength(2);

      receiveHostTaskActivity('mac-1', {
        schemaVersion: 1,
        revision: 4,
        waitingCount: 0,
        unreadCount: 1,
        runningCount: 3,
        selected: { sessionId: 'done-1', title: 'Finished', status: 'completed' },
        ongoingSelected: { sessionId: 'run-bad', title: 'x'.repeat(101), status: 'running' },
      });
      await vi.advanceTimersByTimeAsync(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS);
      expect(writes).toHaveLength(3);
      expect(writes[2]).toMatchObject({
        status: 'running',
        title: 'Working',
        count: 3,
        runningCount: 3,
        url: 'cindy:///',
      });

      receiveHostTaskActivity('mac-1', {
        schemaVersion: 1,
        revision: 5,
        waitingCount: 0,
        unreadCount: 3,
        runningCount: 0,
        selected: { sessionId: 'done-1', title: 'Finished', status: 'completed' },
      });
      expect(writes).toHaveLength(4);
      expect(writes[3]).toBeNull();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it('registers Android channels, unregisters when directStream drops without FCM, and passes 3 args on logout', async () => {
    const onRegistered = vi.fn();
    let channels = { fcmToken: null as string | null, directStream: false };
    const sync = startActivityPushSync({
      accountScope: activityAccountScope('account-android'),
      getAccessToken: async () => 'android-access-token',
      labels,
      urlScheme: 'cindy',
      onRegistered,
      readAndroidChannels: async () => channels,
    });
    try {
      await sync.sync();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onRegistered).toHaveBeenLastCalledWith(false);

      channels = { fcmToken: null, directStream: true };
      await sync.sync();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'PUT' });
      expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject({
        platform: 'android',
        fcmToken: null,
        directStream: true,
        active: false,
      });
      expect(onRegistered).toHaveBeenLastCalledWith(true);

      channels = { fcmToken: null, directStream: false };
      await sync.sync();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'DELETE' });
      expect(onRegistered).toHaveBeenLastCalledWith(false);

      channels = { fcmToken: 'fcm-live-token', directStream: true };
      await sync.sync();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(JSON.parse(fetchMock.mock.calls[2]![1]!.body as string)).toMatchObject({
        platform: 'android',
        fcmToken: 'fcm-live-token',
        directStream: true,
      });
      expect(onRegistered).toHaveBeenLastCalledWith(true);
    } finally {
      sync.dispose();
    }

    await unregisterActivityPush('android-access-token', 'global');
    expect(fixture.native.configureAccount).toHaveBeenLastCalledWith(null, null, null);
    expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  });

  it('stops re-reading the FCM token when Android echoes an unchanged token after every read', async () => {
    const readToken = vi.mocked(nativeNotifications.getDevicePushTokenAsync);
    fixture.echoPushTokenReads = 20;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(AgentActivityBridge));
    });
    await vi.waitFor(() => {
      expect(fixture.pushTokenListeners.size).toBe(1);
      expect(readToken).toHaveBeenCalled();
    });
    for (let flush = 0; flush < 50; flush += 1) {
      await act(async () => {});
    }
    const settledReads = readToken.mock.calls.length;
    for (let flush = 0; flush < 50; flush += 1) {
      await act(async () => {});
    }

    expect(readToken).toHaveBeenCalledTimes(settledReads);
    expect(settledReads).toBeLessThanOrEqual(3);
  });

  it('wires AgentActivityBridge on Android with 3-arg configureAccount, preference sync, and ongoing-only foreground updates', async () => {
    fixture.link.invoke.mockResolvedValue({
      schemaVersion: 1,
      revision: 1,
      waitingCount: 0,
      unreadCount: 1,
      runningCount: 1,
      selected: { sessionId: 'done-1', title: 'Done', status: 'completed' },
      ongoingSelected: { sessionId: 'run-1', title: 'Android Build', status: 'running' },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(AgentActivityBridge));
    });

    await vi.waitFor(() => {
      expect(fixture.native.configureAccount).toHaveBeenCalledWith(
        activityAccountScope('account-android'),
        'account-android',
        'settings.notifications.liveUpdates',
      );
      expect(fixture.native.setPreferenceEnabled).toHaveBeenCalledWith(true);
      expect(fixture.native.updateForeground).toHaveBeenCalled();
    });
    expect(JSON.parse(fixture.native.updateForeground.mock.calls.at(-1)![1] as string)).toMatchObject({
      status: 'running',
      title: 'Android Build',
      count: 1,
      runningCount: 1,
      url: 'cindy:///sessions/run-1?deviceId=mac-1',
    });

    await act(async () => {
      await saveLiveActivityPreference(false);
    });
    await vi.waitFor(() => {
      expect(fixture.native.setPreferenceEnabled).toHaveBeenLastCalledWith(false);
      expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'DELETE' });
    });

    remoteSessionStore.setDeviceSessions('mac-1', 'Mac', [makeSession('done-2', 'Completed')]);
    remoteSessionStore.applyRemotePush('mac-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 'done-2',
      phase: 'completed',
      attention: true,
    });
    expect(fixture.native.setState).toHaveBeenLastCalledWith(null);
  });
});
