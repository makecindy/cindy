// @vitest-environment jsdom
import { act, createElement } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL, sharedTaskHostPeer, type HostTaskActivity } from '@cindy/device-link';
import {
  FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS,
  receiveHostTaskActivity,
} from '@/widgets/foregroundTaskActivity';
import { AgentActivityBridge } from '@/widgets/AgentActivityBridge';
import { cacheCloudHome } from '@/device-link/remoteResourceCache';
import { saveHomeViewPreferences } from '@/session/homeViewPreferenceStore';
import { publishHomeTaskFilterMetadata, readHomeTaskFilterMetadata } from '@/session/homeTaskFilterMetadata';
import { indexOwnedSharedHomeSessions } from '@/session/sharedHomeGroup';
import { queueMobileOfflineInboxSnooze, removeMobileOfflineInboxIntent } from '@/session/offlineInboxIntents';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { homeNavigationOwner } from '@/session/useHomeMode';
import type { RemoteSession } from '@/session/types';
import type { AgentActivityNative, ActivityPushRegistration } from '@/widgets/agentActivityPush';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { resetLiveActivityPreferenceForTests, saveLiveActivityPreference } from '@/widgets/liveActivityPreference';

const mock = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  auth: { initialized: true, isAuthenticated: true, user: { id: 'account-a' }, accountGeneration: 1, getAccessToken: async () => 'test-token' },
  native: { setState: vi.fn(), markStale: vi.fn() } as AgentActivityNative & { setState: ReturnType<typeof vi.fn>; markStale: ReturnType<typeof vi.fn> },
  link: {
    status: 'online', presenceVersion: 0,
    getConnectionState: vi.fn((_deviceId: string) => ({ status: 'online' })),
    getPresenceAvailability: vi.fn((_deviceId: string) => true),
    getSubscriptionIdentity: vi.fn((_deviceId: string): string | null => 'acknowledged'),
  },
  appState: { currentState: "active" },
  appStateListeners: new Set<(state: string) => void>(),
  t: (key: string) => key,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: Object.assign(mock.appState, {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mock.appStateListeners.add(listener);
      return { remove: () => mock.appStateListeners.delete(listener) };
    },
  }),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'ExpoApplication'
  ? { getPushNotificationServiceEnvironmentAsync: async () => 'development' } : mock.native }));
vi.mock('expo-linking', () => ({ createURL: (path: string, options?: { queryParams: { deviceId: string } }) =>
  `cindy://${path}${options ? `?deviceId=${options.queryParams.deviceId}` : ''}` }));
vi.mock('@/config/env', () => ({ AUTH_REGION: 'global', getActiveMobileSessionRealm: () => 'global',
  getMobileEndpointForRealm: () => 'https://example.test' }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => 0,
  subscribeSelfHostedRelayRoute: () => () => undefined,
  waitForSelfHostedRelayRoute: () => Promise.resolve(),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: mock.t }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => mock.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { mock.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { mock.storage.delete(key); }),
  },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => mock.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => mock.link }));

let root: Root;
let container: HTMLDivElement;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mock.storage.clear();
  resetLiveActivityPreferenceForTests();
  mock.appState.currentState = "active";
  mock.t = key => key;
  mock.appStateListeners.clear();
  remoteSessionStore.clear();
  mock.auth = { initialized: true, isAuthenticated: true, user: { id: 'account-a' }, accountGeneration: 1, getAccessToken: async () => 'test-token' };
  delete mock.native.addListener;
  delete mock.native.updateForeground;
  delete mock.native.configureAccount; delete mock.native.getPushRegistration;
  mock.link.status = 'online';
  mock.link.presenceVersion = 0;
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
  mock.link.getPresenceAvailability.mockImplementation(() => true);
  mock.link.getSubscriptionIdentity.mockImplementation(() => 'acknowledged');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  remoteSessionStore.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('preserves a background activity while native discovery and registration settle', async () => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  let reveal!: (value: Awaited<ReturnType<NonNullable<AgentActivityNative['getPushRegistration']>>>) => void;
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(() => new Promise<ActivityPushRegistration>(resolve => { reveal = resolve; }));
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).not.toHaveBeenCalled();
  await act(async () => reveal({ accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'update', activityId: 'active', dismissed: false, supportsInputPushToken: true }));
  expect(mock.native.setState).not.toHaveBeenCalled();
  await act(async () => finish({ ok: true, status: 200 } as Response));
  expect(mock.native.setState).not.toHaveBeenCalled();
});

it('updates and ends the local activity when its update token cannot be registered', async () => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'local', activityId: 'active',
    dismissed: false, supportsInputPushToken: true,
  }));
  const row: RemoteSession = {
    id: 'host-task', userId: '', title: 'Host task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('running');
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'needs-interaction', attention: true,
  });
  await act(() => vi.advanceTimersByTime(1000));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('attention');
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'completed', attention: false,
  });
  await act(() => vi.advanceTimersByTime(1000));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it('displays an account-scoped host row with empty userId and clears it across account transitions', async () => {
  const row: RemoteSession = {
    id: 'host-task', userId: '', title: 'Host task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', compactDetail: 'private arguments', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  const payload = JSON.parse(mock.native.setState.mock.calls.at(-1)![0]);
  expect(payload).toMatchObject({ accountId: 'account-a', state: {
    title: 'Host task', status: 'running', runningCount: 1, url: 'cindy:///sessions/host-task?deviceId=desktop',
  } });
  expect(JSON.stringify(payload)).not.toContain('private arguments');

  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'needs-interaction', compactDetail: '', attention: true,
  });
  remoteSessionStore.clear();
  mock.auth = { ...mock.auth, user: { id: 'account-b' }, accountGeneration: 2 };
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  mock.native.setState.mockClear();
  await act(() => vi.advanceTimersByTime(60_000));
  expect(mock.native.setState).not.toHaveBeenCalled();
  mock.auth = { ...mock.auth, isAuthenticated: false, accountGeneration: 3 };
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it.each(['connection', 'presence', 'subscription'] as const)(
  'retains stale activity when one host loses %s while another stays idle', async unavailable => {
    const row: RemoteSession = {
      id: 'task-a', userId: '', title: 'Task A', workingDir: '/example', workspaceKind: 'project',
      model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
      status: 'active', agentKind: 'cc', userSendAt: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    remoteSessionStore.setDeviceSessions('a', 'Mac A', [row]);
    remoteSessionStore.setDeviceSessions('b', 'Mac B', [{ ...row, id: 'task-b', title: 'Task B' }]);
    remoteSessionStore.applyRemotePush('a', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 'task-a', phase: 'running', attention: false,
    });
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.title).toBe('Task A');
    mock.native.setState.mockClear();
    if (unavailable === 'connection') mock.link.getConnectionState.mockImplementation(id => ({ status: id === 'a' ? 'offline' : 'online' }));
    if (unavailable === 'presence') mock.link.getPresenceAvailability.mockImplementation(id => id !== 'a');
    if (unavailable === 'subscription') mock.link.getSubscriptionIdentity.mockImplementation(id => id === 'a' ? null : 'acknowledged');
    mock.link.presenceVersion++;
    await act(() => root.render(createElement(AgentActivityBridge)));
    await act(() => vi.advanceTimersByTime(60_000));
    expect(mock.native.markStale).toHaveBeenCalledTimes(1);
    expect(mock.native.setState).not.toHaveBeenCalled();

    const available = mock.link.getConnectionState.getMockImplementation()!;
    const presence = mock.link.getPresenceAvailability.getMockImplementation()!;
    const subscription = mock.link.getSubscriptionIdentity.getMockImplementation()!;
    for (let i = 0; i < 6; i++) {
      mock.link.getConnectionState.mockImplementation(i % 2 ? available : () => ({ status: 'online' }));
      mock.link.getPresenceAvailability.mockImplementation(i % 2 ? presence : () => true);
      mock.link.getSubscriptionIdentity.mockImplementation(i % 2 ? subscription : () => 'acknowledged');
      mock.link.presenceVersion++;
      await act(() => root.render(createElement(AgentActivityBridge)));
    }
    expect(mock.native.setState).toHaveBeenCalledTimes(1);
    mock.native.setState.mockClear();
    await act(() => vi.advanceTimersByTime(1_000));

    remoteSessionStore.applyRemotePush('b', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 'task-b', phase: 'running', attention: false,
    });
    await act(() => vi.advanceTimersByTime(200));
    expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.title).toBe('Task B');

    mock.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
    mock.link.getPresenceAvailability.mockImplementation(() => true);
    mock.link.getSubscriptionIdentity.mockImplementation(() => 'acknowledged');
    for (const id of ['a', 'b']) remoteSessionStore.applyRemotePush(id, SESSION_ACTIVITY_CHANNEL, {
      sessionId: `task-${id}`, phase: 'completed', attention: false,
    });
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  },
);

it.each(['completed', 'error'] as const)('publishes the %s state before locking during the local throttle window', async phase => {
  const row: RemoteSession = {
    id: 'short-task', userId: '', title: 'Short task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'desktop', name: 'Mac' } }, 'tasks');
  remoteSessionStore.setDeviceSessions('desktop', 'Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(async () => { root.render(createElement(AgentActivityBridge)); });
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.status).toBe('running');
  mock.native.setState.mockClear();
  await act(() => {
    remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
      sessionId: row.id, phase, attention: true,
    });
    mock.appState.currentState = 'background';
    for (const listener of mock.appStateListeners) listener('background');
    vi.advanceTimersByTime(1_000);
  });
  expect(mock.native.setState).toHaveBeenCalledTimes(1);
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state).toMatchObject({ status: phase, runningCount: 0 });
});

it.each(['completed', 'error'] as const)('publishes the %s result of another running task before locking during the local throttle window', async phase => {
  const row = (id: string, title: string): RemoteSession => ({
    id, userId: '', title, workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const running = row('running-task', 'Running task');
  const finishing = row('finishing-task', 'Finishing task');
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'desktop', name: 'Mac' } }, 'tasks');
  remoteSessionStore.setDeviceSessions('desktop', 'Mac', [running, finishing]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: running.id, phase: 'running', attention: false,
  });
  await act(async () => { root.render(createElement(AgentActivityBridge)); });
  await act(() => {
    remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
      sessionId: finishing.id, phase: 'running', attention: false,
    });
    vi.advanceTimersByTime(1_000);
  });
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state).toMatchObject({
    status: 'running', title: 'Running task', count: 2,
  });
  mock.native.setState.mockClear();
  await act(() => {
    remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
      sessionId: finishing.id, phase, attention: true,
    });
    mock.appState.currentState = 'background';
    for (const listener of mock.appStateListeners) listener('background');
    vi.advanceTimersByTime(1_000);
  });
  expect(mock.native.setState).toHaveBeenCalledTimes(1);
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state).toMatchObject({
    status: phase, title: 'Finishing task', runningCount: 1, count: 2,
  });
});

it('retains the last confirmed activity through background disconnects and verifies it on resume', async () => {
  const row: RemoteSession = {
    id: 'background-task', userId: '', title: 'Long task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('running');
  mock.native.setState.mockClear();
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'needs-interaction', attention: true,
  });
  await act(() => {
    mock.appState.currentState = 'background';
    for (const listener of mock.appStateListeners) listener('background');
    vi.advanceTimersByTime(1_000);
  });
  expect(mock.native.setState).not.toHaveBeenCalled();
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'completed', attention: false,
  });
  await act(() => vi.advanceTimersByTime(60_000));
  expect(mock.native.markStale).not.toHaveBeenCalled();
  expect(mock.native.setState).not.toHaveBeenCalled();
  await act(() => {
    mock.appState.currentState = 'active';
    for (const listener of mock.appStateListeners) listener('active');
    vi.advanceTimersByTime(1_000);
  });
  expect(mock.native.markStale).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(500));
  expect(mock.native.markStale).toHaveBeenCalledTimes(1);
  expect(mock.native.setState).not.toHaveBeenCalled();
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
  mock.link.presenceVersion++;
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it('still publishes a finished task when the app is left right after returning to it', async () => {
  const row: RemoteSession = {
    id: 'glance-task', userId: '', title: 'Glance task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const switchTo = (state: string) => act(() => {
    mock.appState.currentState = state;
    for (const listener of mock.appStateListeners) listener(state);
  });
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  await switchTo('background');
  await act(() => vi.advanceTimersByTime(60_000));
  mock.native.setState.mockClear();
  await switchTo('active');
  await act(() => {
    remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
      sessionId: row.id, phase: 'completed', attention: true,
    });
    vi.advanceTimersByTime(500);
  });
  expect(mock.native.setState).not.toHaveBeenCalled();
  await switchTo('inactive');
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.status).toBe('completed');
  mock.native.setState.mockClear();
  await switchTo('background');
  await act(() => vi.advanceTimersByTime(60_000));
  expect(mock.native.setState).not.toHaveBeenCalled();
});

it('still ends an expired activity when the app is left right after returning to it', async () => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 } as Response)));
  let expired = false;
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'local', activityId: 'active',
    dismissed: false, supportsInputPushToken: true, isStale: expired,
  }));
  const row: RemoteSession = {
    id: 'glance-expired', userId: '', title: 'Glance expired', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const switchTo = (state: string) => act(async () => {
    mock.appState.currentState = state;
    for (const listener of mock.appStateListeners) listener(state);
    await Promise.resolve();
  });
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.status).toBe('running');
  await switchTo('background');
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  expired = true;
  await act(() => vi.advanceTimersByTime(60_000));
  mock.native.setState.mockClear();

  await switchTo('active');
  await act(() => vi.advanceTimersByTime(500));
  await switchTo('inactive');
  expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
});

it('checks each computer once per update however many tasks it has', async () => {
  const rows = (deviceId: string): RemoteSession[] => Array.from({ length: 30 }, (_, index) => ({
    id: `${deviceId}-${index}`, userId: '', title: `Task ${index}`, workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }));
  for (const deviceId of ['mac', 'studio']) remoteSessionStore.setDeviceSessions(deviceId, deviceId, rows(deviceId));
  remoteSessionStore.applyRemotePush('mac', SESSION_ACTIVITY_CHANNEL, { sessionId: 'mac-0', phase: 'running', attention: false });
  await act(() => root.render(createElement(AgentActivityBridge)));
  await act(() => vi.advanceTimersByTime(59_000));
  mock.link.getSubscriptionIdentity.mockClear();
  await act(() => vi.advanceTimersByTime(1_000));
  expect(mock.link.getSubscriptionIdentity.mock.calls.map(([deviceId]) => deviceId).sort()).toEqual(['mac', 'studio']);
});

it('keeps stale recovery bounded across connection changes in the mounted bridge', async () => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  const send = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 } as Response));
  vi.stubGlobal('fetch', send);
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'update', activityId: 'active',
    dismissed: false, supportsInputPushToken: true, isStale: true,
  }));
  mock.link.status = 'online';
  await act(() => root.render(createElement(AgentActivityBridge)));
  for (const status of ['offline', 'online']) {
    mock.link.status = status;
    await act(() => root.render(createElement(AgentActivityBridge)));
  }
  const recoveries = () => send.mock.calls.filter(call => JSON.parse(call[1]!.body as string).refreshStale);
  expect(recoveries()).toHaveLength(1);
  await act(() => {
    vi.advanceTimersByTime(30_000);
    for (const listener of mock.appStateListeners) listener('active');
  });
  expect(recoveries()).toHaveLength(2);
  expect(mock.native.setState.mock.calls.every(([json]) => json === null)).toBe(true);
});

it.each(['tasks', 'inbox'] as const)('keeps unconfirmed %s content until it expires', async mode => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 } as Response)));
  const registration = (isStale: boolean): ActivityPushRegistration => ({
    accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'local', activityId: 'active',
    dismissed: false, supportsInputPushToken: true, isStale,
  });
  mock.native.configureAccount = vi.fn(async () => {});
  let expired = false;
  mock.native.getPushRegistration = vi.fn(async () => registration(expired));
  const row: RemoteSession = {
    id: 'host-task', userId: '', title: 'Host task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await saveHomeViewPreferences({ taskListMode: mode });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('running');
  if (mode === 'inbox') {
    mock.t = key => `online:${key}`;
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.detail)
      .toBe('online:devices.companions.avatarStatus.running');
  }
  mock.native.setState.mockClear();
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  mock.link.presenceVersion++;
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).not.toHaveBeenCalled();

  if (mode === 'inbox') {
    mock.t = key => `offline:${key}`;
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(mock.native.setState).not.toHaveBeenCalled();
  }
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mock.native.markStale).not.toHaveBeenCalled();
  expect(mock.native.setState).not.toHaveBeenCalled();
  expired = true;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
});

it.each([false, true])('uses the last sent activity when a replacement clears (flushed=%s)', async flushed => {
  const first: RemoteSession = {
    id: 'first', userId: '', title: 'First task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const second = { ...first, id: 'second', title: 'Higher-priority task' };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [first]);
  remoteSessionStore.setDeviceSessions('mac-b', 'Mac B', [second]);
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: first.id, phase: 'running', attention: false,
  });
  await saveHomeViewPreferences({ hideIm: true }, 'tasks');
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(first.title);
  mock.native.setState.mockClear();

  await act(async () => {
    remoteSessionStore.applyRemotePush('mac-b', SESSION_ACTIVITY_CHANNEL, {
      sessionId: second.id, phase: 'needs-interaction', attention: true,
    });
    if (flushed) await vi.advanceTimersByTimeAsync(1_000);
  });
  if (flushed) expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(second.title);
  else expect(mock.native.setState).not.toHaveBeenCalled();
  mock.native.setState.mockClear();

  mock.link.getConnectionState.mockImplementation(id => ({ status: id === 'mac-a' ? 'offline' : 'online' }));
  mock.link.presenceVersion++;
  await act(async () => {
    remoteSessionStore.markDevicesOffline(['mac-a']);
    root.render(createElement(AgentActivityBridge));
    remoteSessionStore.setDeviceSessions('mac-b', 'Mac B', [{ ...second, status: 'archived' }]);
    await vi.advanceTimersByTimeAsync(1_000);
  });
  if (flushed) expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  else {
    expect(mock.native.setState).not.toHaveBeenCalled();
    await act(() => saveHomeViewPreferences({ hideAutomations: true }, 'tasks'));
    expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  }
});

it.each([
  { mode: 'tasks', identity: 'cloud' },
  { mode: 'inbox', identity: 'cindy' },
] as const)('retains offline $mode content as $identity teammate data arrives', async ({ mode, identity }) => {
  setMobileAuthOwner('account-a', 'global');
  const botId = 'late-partner';
  const user = {
    id: 'account-a', passportId: 'passport-a', name: 'Test account', avatar: null, email: null,
    membershipKind: 'personal' as const, membershipRole: 'owner' as const, orgId: null, orgName: null, orgLogoUrl: null,
  };
  const owner = homeNavigationOwner(user);
  const select = (...keys: string[]) => saveHomeViewPreferences({
    taskListMode: mode, teammateFilter: { owner, value: keys },
  }, mode);
  const key = JSON.stringify(['desktop', botId]);
  const emptyRoster = { supported: true, actors: [], deviceNames: [], cindyIds: [] };
  const row: RemoteSession = {
    id: 'late-partner-task', userId: '', title: 'Partner task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null, taskTeammate: { id: botId, name: 'Partner' },
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  mock.auth = { ...mock.auth, user };
  await cacheCloudHome('account-a', 'global', emptyRoster);
  await select(key);
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(row.title);

  mock.native.setState.mockClear();
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  mock.link.presenceVersion++;
  try {
    await act(() => {
      remoteSessionStore.markDevicesOffline(['desktop']);
      root.render(createElement(AgentActivityBridge));
    });
    await act(() => cacheCloudHome('account-a', 'global', {
      ...emptyRoster,
      actors: [{ id: 'actor-a', kind: 'bot', externalId: botId, name: 'Partner', avatar: null, homeDeviceId: 'desktop' }],
      cindyIds: identity === 'cindy' ? [botId] : [],
    }));
    expect(mock.native.setState).not.toHaveBeenCalled();

    await act(() => select(key, JSON.stringify(['desktop', 'another-partner'])));
    expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    await act(() => cacheCloudHome('account-a', 'global', emptyRoster));
  }
});

it('updates the registered island from complete foreground host reports and releases it in background', async () => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  let conflict: (() => void) | undefined;
  mock.native.addListener = (event, listener) => {
    if (event === 'foregroundActivityConflict') conflict = listener;
    return { remove() {} };
  };
  const write = mock.native.updateForeground = vi.fn();
  const report = (device: string, status: 'running' | 'attention', revision: number) => ({
    schemaVersion: 1, revision, runningCount: Number(status === 'running'),
    waitingCount: Number(status === 'attention'), unreadCount: 0,
    selected: { sessionId: device, title: device, status },
  });
  let finish!: (report: unknown) => void;
  const online = ['a', 'b'].map(deviceId => ({ deviceId, online: true, platform: 'darwin', remoteControlEnabled: true }));
  const reads = vi.fn((id: string) => id === 'a' ? Promise.resolve(report('a', 'attention', 1))
    : new Promise(resolve => { finish = resolve; }));
  const untrack = vi.fn(async () => {});
  Object.assign(mock.link, {
    readDeviceList: async () => ({ devices: online }), invoke: reads, subscribe: async () => {}, unsubscribe: untrack,
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(reads).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  receiveHostTaskActivity('b', report('b', 'running', 2));
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ title: 'a', attentionCount: 1, runningCount: 1 });
  await act(async () => finish(report('b', 'attention', 1)));
  expect(write).toHaveBeenCalledTimes(1);
  receiveHostTaskActivity('a', report('a', 'running', 2));
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ status: 'running', count: 2, attentionCount: 0, runningCount: 2 });
  reads.mockImplementation(async id => report(id, 'running', 3));
  await act(async () => conflict!());
  expect(reads).toHaveBeenCalledTimes(4);
  expect(untrack).not.toHaveBeenCalled();
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ status: 'running', count: 2 });

  await act(() => {
    mock.appState.currentState = 'background';
    for (const listener of mock.appStateListeners) listener('background');
  });
  receiveHostTaskActivity('a', report('a', 'attention', 4));
  expect(write).toHaveBeenCalledTimes(3);
  expect(untrack).toHaveBeenCalledTimes(2);

  online[1].online = false;
  reads.mockResolvedValue({ schemaVersion: 1, revision: 4, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null });
  await act(async () => {
    mock.appState.currentState = 'active';
    for (const listener of mock.appStateListeners) listener('active');
  });
  expect(reads).toHaveBeenCalledTimes(5);
  expect(write).toHaveBeenCalledTimes(3);
});

it('keeps the numbers of a silent computer when the app comes back from the background', async () => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  const write = mock.native.updateForeground = vi.fn();
  const report = (device: string, status: 'running' | 'attention', revision: number) => ({
    schemaVersion: 1, revision, runningCount: Number(status === 'running'),
    waitingCount: Number(status === 'attention'), unreadCount: 0,
    selected: { sessionId: device, title: device, status },
  });
  const online = ['a', 'b'].map(deviceId => ({ deviceId, online: true, platform: 'darwin', remoteControlEnabled: true }));
  const reads = vi.fn(async (id: string) => report(id, 'attention', 1));
  Object.assign(mock.link, {
    readDeviceList: async () => ({ devices: online }), invoke: reads, subscribe: async () => {}, unsubscribe: async () => {},
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ attentionCount: 2 });
  await act(() => {
    mock.appState.currentState = 'background';
    for (const listener of mock.appStateListeners) listener('background');
  });
  await act(() => vi.advanceTimersByTime(10_000));
  reads.mockImplementation(id => id === 'a' ? Promise.resolve(report('a', 'running', 2)) : new Promise(() => {}));
  await act(async () => {
    mock.appState.currentState = 'active';
    for (const listener of mock.appStateListeners) listener('active');
  });
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ status: 'attention', attentionCount: 1, runningCount: 1 });
});

it('maps the desktop projection to native activity counts as a waiting task is handled', async () => {
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: JSON.stringify(['https://example.test', 'account-a']),
    enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  const write = mock.native.updateForeground = vi.fn();
  const row = (sessionId: string, phase: 'needs-interaction' | 'completed' | 'running', attention: boolean) => ({
    sessionId, title: sessionId, phase, attention, projectName: null, detail: '', compactDetail: '',
    messagePreview: null, agentKind: 'codex', permissionAction: null, activityLines: [], startedAt: 0, lastActivityAt: 0,
  });
  const { projectHostTaskActivity } = await vi.importActual<{
    projectHostTaskActivity(snapshots: readonly ReturnType<typeof row>[]): HostTaskActivity;
  }>('../../../desktop/src/main/device-link/taskActivity');
  const waiting = row('first', 'needs-interaction', true);
  const otherRows = [row('second', 'needs-interaction', true), row('unread', 'completed', true), row('working', 'running', false)];
  Object.assign(mock.link, {
    readDeviceList: async () => ({ devices: [{ deviceId: 'a', online: true, platform: 'darwin', remoteControlEnabled: true }] }),
    invoke: vi.fn(async () => ({ ...projectHostTaskActivity([waiting, ...otherRows]), revision: 1 })),
    subscribe: async () => {}, unsubscribe: async () => {},
  });

  await act(() => root.render(createElement(AgentActivityBridge)));
  receiveHostTaskActivity('a', { ...projectHostTaskActivity([row('first', 'completed', false), ...otherRows]), revision: 2 });

  const states = write.mock.calls.map(([, state]) => JSON.parse(state));
  expect(states.map(({ count, attentionCount, runningCount }) => ({
    noticeCount: count - runningCount, attentionCount, runningCount,
  }))).toEqual([
    { noticeCount: 3, attentionCount: 2, runningCount: 1 },
    { noticeCount: 2, attentionCount: 1, runningCount: 1 },
  ]);
});

it('passes a valid waiting companion from the host report into the foreground island', async () => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  const write = mock.native.updateForeground = vi.fn();
  const report = (revision: number, companion?: unknown) => ({
    schemaVersion: 1, revision, runningCount: 0, waitingCount: 1, unreadCount: 0,
    selected: { sessionId: 'wait', title: 'Lizi', status: 'attention', ...(companion ? { companion } : {}) },
  });
  Object.assign(mock.link, {
    readDeviceList: async () => ({ devices: [{ deviceId: 'a', online: true, platform: 'darwin', remoteControlEnabled: true }] }),
    invoke: vi.fn(async () => report(1, { hue: 'teal', glyph: 'L', glyphIsInitial: true, imageJpeg: 'AAAA' })),
    subscribe: async () => {}, unsubscribe: async () => {},
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({
    title: 'Lizi', companion: { hue: 'teal', glyph: 'L', glyphIsInitial: true, imageJpeg: 'AAAA' },
  });
  receiveHostTaskActivity('a', report(2, { hue: 'teal', glyph: 'L', glyphIsInitial: 'yes' }));
  const malformed = JSON.parse(write.mock.calls.at(-1)![1]);
  expect(malformed).toMatchObject({ title: 'Lizi', attentionCount: 1 });
  expect(malformed).not.toHaveProperty('companion');
  receiveHostTaskActivity('a', report(3, { hue: 'teal', glyph: 'L', glyphIsInitial: true, imageJpeg: 'A'.repeat(2052) }));
  expect(JSON.parse(write.mock.calls.at(-1)![1]).companion).toEqual({ hue: 'teal', glyph: 'L', glyphIsInitial: true });
});

it('coalesces rapid running-to-running foreground host updates onto one trailing ActivityKit write', async () => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true } as Response)));
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  const write = mock.native.updateForeground = vi.fn();
  const runningReport = (device: string, revision: number, runningCount: number, title: string) => ({
    schemaVersion: 1, revision, runningCount, waitingCount: 0, unreadCount: 0,
    selected: { sessionId: device, title, status: 'running' },
  });
  const online = ['a', 'b'].map(deviceId => ({ deviceId, online: true, platform: 'darwin', remoteControlEnabled: true }));
  Object.assign(mock.link, {
    readDeviceList: async () => ({ devices: online }),
    invoke: vi.fn(async (id: string) => runningReport(id, 1, 1, `${id}-1`)),
    subscribe: async () => {},
    unsubscribe: async () => {},
  });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(write.mock.calls[0]![1])).toMatchObject({ status: 'running', runningCount: 2, title: 'a-1' });
  receiveHostTaskActivity('a', runningReport('a', 2, 2, 'a-2'));
  receiveHostTaskActivity('b', runningReport('b', 2, 3, 'b-2'));
  receiveHostTaskActivity('a', runningReport('a', 3, 4, 'a-3'));
  expect(write).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTime(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS));
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(write.mock.calls[1]![1])).toMatchObject({ status: 'running', runningCount: 7, title: 'a-3' });
});

it('pauses cloud APNs and applies Mobile Home hide/filter changes immediately, then resumes when cleared', async () => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  const fetchMock = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 } as Response));
  vi.stubGlobal('fetch', fetchMock);
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  const write = mock.native.updateForeground = vi.fn();
  Object.assign(mock.link, {
    readDeviceList: async () => ({
      devices: [{ deviceId: 'mac-a', online: true, platform: 'darwin', remoteControlEnabled: true }],
    }),
    invoke: vi.fn(async () => ({
      schemaVersion: 1, revision: 1, runningCount: 2, waitingCount: 0, unreadCount: 0,
      selected: { sessionId: 'auto-1', title: 'Auto run', status: 'running' },
    })),
    subscribe: async () => {},
    unsubscribe: async () => {},
  });
  const autoRow: RemoteSession = {
    id: 'auto-1', userId: '', title: 'Auto run', source: 'scheduler',
    snoozedAt: new Date().toISOString(),
    snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const normalRow: RemoteSession = {
    id: 'normal-1', userId: '', title: 'Normal task',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [autoRow, normalRow]);
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: autoRow.id, phase: 'running', attention: false,
  });
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: normalRow.id, phase: 'running', attention: false,
  });

  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
  expect(JSON.parse(write.mock.calls.at(-1)![1])).toMatchObject({ runningCount: 2, title: 'Auto run' });
  expect(mock.native.setState).not.toHaveBeenCalled();

  await act(() => saveHomeViewPreferences({ taskListMode: 'inbox' }));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state).toMatchObject({
    title: 'Normal task', count: 1, runningCount: 1,
  });
  await act(() => saveHomeViewPreferences({ taskListMode: 'tasks' }));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });

  await act(async () => {
    await saveHomeViewPreferences({ hideAutomations: true }, 'tasks');
  });
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0])).toMatchObject({
    accountId: scope,
    state: { status: 'running', title: 'Normal task', count: 1, runningCount: 1 },
  });

  await act(async () => {
    await saveHomeViewPreferences({ statusFilter: 'archived' }, 'tasks');
  });
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);

  await act(async () => {
    await saveHomeViewPreferences({ hideAutomations: false, statusFilter: 'active' }, 'tasks');
  });
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
});

it('does not retain stale activity for an offline computer excluded by selectedDevice', async () => {
  const macARow: RemoteSession = {
    id: 'a-1', userId: '', title: 'Mac A task',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const macBRow: RemoteSession = {
    id: 'b-1', userId: '', title: 'Mac B offline task',
    workingDir: '/repo/b', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [macARow]);
  remoteSessionStore.setDeviceSessions('mac-b', 'Mac B', [macBRow]);
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: macARow.id, phase: 'running', attention: false,
  });
  mock.link.getPresenceAvailability.mockImplementation((id: string) => id === 'mac-a');
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-a', name: 'Mac A' } }, 'tasks');

  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0])).toMatchObject({
    state: { status: 'running', title: 'Mac A task', count: 1 },
  });

  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: macARow.id, phase: 'completed', attention: false,
  });
  await act(() => vi.advanceTimersByTime(1000));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it.each(['phone', 'computer', 'legacy worker metadata before'] as const)(
  'retains a visible worker on %s disconnect but clears it when switching scope', async disconnected => {
    const worker: RemoteSession = {
      id: 'worker', userId: '', title: 'Worker question',
      workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
      permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
      createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
      orcaRole: 'worker', orcaLeadSessionId: 'missing-lead',
      orcaHasPendingQuestion: disconnected === 'phone' ? true : undefined,
    };
    const metadataArrivesLate = disconnected === 'legacy worker metadata before';
    remoteSessionStore.setDeviceSessions('a', 'Mac A', [
      metadataArrivesLate ? { ...worker, orcaRole: undefined, orcaLeadSessionId: undefined } : worker,
    ]);
    remoteSessionStore.setDeviceSessions('b', 'Mac B', [
      { ...worker, id: 'other-worker', title: 'Another question', orcaHasPendingQuestion: true },
    ]);
    if (disconnected !== 'phone') {
      remoteSessionStore.applyRemotePush('a', SESSION_ACTIVITY_CHANNEL, {
        sessionId: worker.id, phase: 'needs-interaction', interactionKind: 'ask_user_question', attention: true,
      });
    }
    await saveHomeViewPreferences({ selectedDevice: { deviceId: 'a', name: 'Mac A' } }, 'tasks');
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.title).toBe('Worker question');
    mock.native.setState.mockClear();

    if (metadataArrivesLate) {
      await act(() => remoteSessionStore.setDeviceSessions('a', 'Mac A', [worker]));
      expect(mock.native.setState).not.toHaveBeenCalled();
    }
    mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
    if (disconnected === 'phone') mock.link.status = 'offline';
    mock.link.presenceVersion++;
    await act(() => {
      remoteSessionStore.markDevicesOffline(['a', 'b']);
      root.render(createElement(AgentActivityBridge));
    });
    expect(mock.native.setState).not.toHaveBeenCalled();

    await act(() => saveHomeViewPreferences({ selectedDevice: { deviceId: 'b', name: 'Mac B' } }, 'tasks'));
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  },
);

it.each([false, true])('links the waiting Orca row to the right question (Lead also asks=%s)', async leadAsks => {
  const lead: RemoteSession = {
    id: 'lead-task', userId: '', title: 'Lead task',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
    orcaRole: 'lead', orcaHasPendingQuestion: leadAsks,
  };
  remoteSessionStore.setDeviceSessions('lead-mac', 'Lead Mac', [lead]);
  remoteSessionStore.setDeviceSessions('worker-mac', 'Worker Mac', [{
    ...lead, id: 'worker-task', title: 'Worker question', orcaRole: 'worker', orcaHasPendingQuestion: true,
    orcaRemoteLead: {
      leadDeviceId: 'lead-mac', leadDeviceName: 'Lead Mac',
      leadSessionId: lead.id, leadTitle: lead.title, workerLabel: 'worker',
    },
  }]);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'lead-mac', name: 'Lead Mac' },
  }, 'tasks');

  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state).toMatchObject({
    title: lead.title, status: 'attention', count: 1, attentionCount: 1,
    url: leadAsks
      ? 'cindy:///sessions/lead-task?deviceId=lead-mac'
      : 'cindy:///sessions/worker-task?deviceId=worker-mac',
  });

  mock.native.setState.mockClear();
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  mock.link.presenceVersion++;
  await act(() => {
    remoteSessionStore.markDevicesOffline(['lead-mac', 'worker-mac']);
    root.render(createElement(AgentActivityBridge));
  });
  expect(mock.native.setState).not.toHaveBeenCalled();
});

it('keeps Orca ownership across either computer disconnecting', async () => {
  const lead: RemoteSession = {
    id: 'lead-task', userId: '', title: 'Lead task', orcaRole: 'lead',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const worker: RemoteSession = {
    ...lead, id: 'worker-task', title: 'Worker question', orcaRole: 'worker', orcaHasPendingQuestion: true,
    orcaRemoteLead: {
      leadDeviceId: 'lead-mac', leadDeviceName: 'Lead Mac',
      leadSessionId: lead.id, leadTitle: lead.title, workerLabel: 'worker',
    },
  };
  const select = (id: string) => saveHomeViewPreferences({ selectedDevice: { deviceId: id, name: id } }, 'tasks');
  remoteSessionStore.setDeviceSessions('lead-mac', 'Lead Mac', [lead]);
  remoteSessionStore.setDeviceSessions('worker-mac', 'Worker Mac', [worker]);
  await select('lead-mac');
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(lead.title);

  const disconnect = async (device: string) => {
    mock.link.getConnectionState.mockImplementation(id => ({ status: id === device ? 'offline' : 'online' }));
    mock.link.presenceVersion++;
    await act(() => {
      remoteSessionStore.markDevicesOffline([device]);
      root.render(createElement(AgentActivityBridge));
    });
  };
  await disconnect('worker-mac');
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  const writesBeforeScopeChange = mock.native.setState.mock.calls.length;
  await disconnect('lead-mac');
  await act(() => select('worker-mac'));
  expect(mock.native.setState.mock.calls.slice(writesBeforeScopeChange).filter(([state]) => state !== null)).toEqual([]);

  await act(async () => {
    remoteSessionStore.setDeviceSessions('lead-mac', 'Lead Mac', []);
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(worker.title);
});

it('counts a filtered Lead as running while only its Worker runs, after a question or unread result', async () => {
  const lead: RemoteSession = {
    id: 'lead-task', userId: '', title: 'Lead task', orcaRole: 'lead',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const worker: RemoteSession = { ...lead, id: 'worker-task', title: 'Worker', orcaRole: 'worker', orcaLeadSessionId: lead.id };
  const activity = (sessionId: string, phase: string, attention = false) =>
    remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, { sessionId, phase, attention });
  const shown = () => {
    const state = mock.native.setState.mock.lastCall![0];
    return state === null ? null : (({ status, title }) => ({ status, title }))(JSON.parse(state).state);
  };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [lead, worker]);
  remoteSessionStore.setOrcaWorkerActivityHost('mac-a', true);
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-a', name: 'Mac A' } }, 'tasks');
  activity(lead.id, 'completed');
  activity(worker.id, 'running');
  await act(() => root.render(createElement(AgentActivityBridge)));
  const step = async (change: () => void) => {
    await act(async () => {
      change();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    return shown();
  };
  expect(shown()).toEqual({ status: 'running', title: lead.title });
  expect(await step(() => activity(lead.id, 'completed', true))).toEqual({ status: 'completed', title: lead.title });
  expect(await step(() => activity(lead.id, 'needs-interaction', true))).toEqual({ status: 'attention', title: lead.title });
  expect(await step(() => activity(lead.id, 'completed', false))).toEqual({ status: 'running', title: lead.title });
  expect(await step(() => activity(worker.id, 'completed'))).toBeNull();
});

it('waits for the live Worker row before counting its Lead as running', async () => {
  const lead: RemoteSession = {
    id: 'lead-task', userId: '', title: 'Lead task', orcaRole: 'lead',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const worker: RemoteSession = {
    ...lead, id: 'worker-task', title: 'Worker', orcaRole: 'worker', orcaLeadSessionId: lead.id, orcaHasPendingQuestion: true,
  };
  const shown = () => {
    const state = mock.native.setState.mock.lastCall?.[0];
    return state == null ? null : (({ status, title }) => ({ status, title }))(JSON.parse(state).state);
  };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [lead, { ...worker, cacheSeeded: true }]);
  remoteSessionStore.setOrcaWorkerActivityHost('mac-a', true);
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-a', name: 'Mac A' } }, 'tasks');
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, { sessionId: worker.id, phase: 'running', attention: false });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(shown()).toBeNull();
  const step = async (rows: RemoteSession[]) => {
    await act(async () => {
      remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', rows);
      await vi.advanceTimersByTimeAsync(1_000);
    });
    return shown();
  };
  expect(await step([lead, worker])).toEqual({ status: 'attention', title: lead.title });
  expect(await step([lead, { ...worker, orcaHasPendingQuestion: false }])).toEqual({ status: 'running', title: lead.title });
});

it.each([false, true])('applies a queued Inbox snooze while offline (pinned=%s)', async pinned => {
  const row: RemoteSession = {
    id: 'offline-snooze', userId: '', title: 'Inbox task',
    workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    pinnedAt: pinned ? '2026-06-10T10:00:00.000Z' : null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [row]);
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await saveHomeViewPreferences({ taskListMode: 'inbox' });
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(row.title);
  mock.native.setState.mockClear();

  mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
  mock.link.presenceVersion++;
  await act(() => {
    remoteSessionStore.markDevicesOffline(['mac-a']);
    root.render(createElement(AgentActivityBridge));
  });
  expect(mock.native.setState).not.toHaveBeenCalled();

  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await act(() => queueMobileOfflineInboxSnooze('account-a', 'mac-a', row.id, row, until));
    expect(remoteSessionStore.getHomeSessions().find(task => task.id === row.id)?.snoozedUntil).toBe(until);
    if (pinned) expect(mock.native.setState).not.toHaveBeenCalled();
    else expect(mock.native.setState.mock.calls).toEqual([[null]]);
  } finally {
    await act(() => removeMobileOfflineInboxIntent('account-a', 'mac-a', row.id));
  }
});

it('hides automation-generated tasks from Live Activity while keeping manual follow-up tasks visible', async () => {
  setMobileAuthOwner('account-a', 'global');
  const followUpRow: RemoteSession = {
    id: 'manual-follow-up', userId: '', title: 'PR follow-up',
    source: 'desktop', workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const scheduledRow: RemoteSession = {
    ...followUpRow,
    id: 'scheduled-daily',
    title: 'Daily digest',
    source: 'scheduler',
  };
  await saveHomeViewPreferences({ hideAutomations: true }, 'tasks');
  try {
    remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [scheduledRow]);
    remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
      sessionId: scheduledRow.id, phase: 'running', attention: false,
    });
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);

    await act(async () => {
      remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [scheduledRow, followUpRow]);
      remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
        sessionId: followUpRow.id, phase: 'running', attention: false,
      });
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state).toMatchObject({
      title: followUpRow.title,
      count: 1,
    });

    mock.native.setState.mockClear();
    await act(() => {
      mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
      mock.link.presenceVersion++;
      remoteSessionStore.markDevicesOffline(['mac-a']);
      root.render(createElement(AgentActivityBridge));
    });
    expect(mock.native.setState).not.toHaveBeenCalled();
  } finally {
    setMobileAuthOwner(null);
  }
});

it('applies the shared project exception only to the confirmed host and session', async () => {
  setMobileAuthOwner('account-a', 'global');
  const user = {
    id: 'account-a', passportId: 'passport-a', name: 'Test account', avatar: null, email: null,
    membershipKind: 'personal' as const, membershipRole: 'owner' as const,
    orgId: null, orgName: null, orgLogoUrl: null,
  };
  mock.auth = { ...mock.auth, user };
  const row: RemoteSession = {
    id: 'owned-shared-task', userId: '', title: 'Shared outside project',
    workingDir: '/repo/shared', workspaceKind: 'project', model: 'claude', effort: 'medium',
    permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
  };
  const publish = (hostDeviceId?: string) => publishHomeTaskFilterMetadata(getMobileAuthOwner(), 'home', true, {
    ownedSharedSessions: indexOwnedSharedHomeSessions(hostDeviceId ? [{ sessionId: row.id, hostDeviceId }] : []),
  });
  await saveHomeViewPreferences({
    projectFilter: { owner: homeNavigationOwner(user), value: ['device:mac-a:/repo/selected'] },
  }, 'tasks');
  remoteSessionStore.setDeviceSessions('mac-a', 'Mac A', [row]);
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  try {
    publish('wrong-host');
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);

    await act(async () => {
      publish('mac-a');
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state).toMatchObject({ title: row.title, count: 1 });

    await act(() => saveHomeViewPreferences({ vendorFilter: ['pi'] }, 'tasks'));
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);
    await act(() => saveHomeViewPreferences({ vendorFilter: 'all' }, 'tasks'));
    expect(JSON.parse(mock.native.setState.mock.lastCall![0]).state.title).toBe(row.title);

    mock.link.getConnectionState.mockImplementation(() => ({ status: 'offline' }));
    mock.link.presenceVersion++;
    mock.native.setState.mockClear();
    await act(() => {
      remoteSessionStore.markDevicesOffline(['mac-a']);
      root.render(createElement(AgentActivityBridge));
    });
    expect(mock.native.setState).not.toHaveBeenCalled();
    await act(() => publish());
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('keeps filter metadata with the current account and active Home surface', () => {
  setMobileAuthOwner('account-a', 'global');
  const owner = getMobileAuthOwner();
  const confirmed = {
    ownedSharedSessions: indexOwnedSharedHomeSessions([{ sessionId: 's', hostDeviceId: 'mac-a' }]),
  };
  const empty = { ownedSharedSessions: new Set<string>() };
  try {
    publishHomeTaskFilterMetadata(owner, 'root', true, confirmed);
    publishHomeTaskFilterMetadata(owner, 'prewarmed', false, empty);
    expect(readHomeTaskFilterMetadata('account-a')).toBe(confirmed);
    setMobileAuthOwner('account-b', 'global');
    publishHomeTaskFilterMetadata(owner, 'root', true, confirmed);
    expect(readHomeTaskFilterMetadata('account-b')).toBeUndefined();
    setMobileAuthOwner('account-a', 'global');
    expect(readHomeTaskFilterMetadata('account-a')).toBeUndefined();
  } finally {
    setMobileAuthOwner(null);
  }
});

it.each(['startup', 'after save'] as const)('keeps unfiltered cloud updates off when the preference read fails at %s', async failure => {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  const fetchMock = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 } as Response));
  vi.stubGlobal('fetch', fetchMock);
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: 'update',
    activityId: 'active', dismissed: false, supportsInputPushToken: true,
  }));
  await saveHomeViewPreferences({ hideAutomations: true }, 'tasks');
  const failNextRead = () => vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('storage unavailable'));
  if (failure === 'startup') failNextRead();
  await act(() => root.render(createElement(AgentActivityBridge)));
  if (failure === 'after save') {
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['DELETE']);
    const reads = vi.mocked(AsyncStorage.getItem);
    const originalRead = reads.getMockImplementation()!;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      mock.storage.set(key, value);
      reads.mockRejectedValue(new Error('storage unavailable'));
    });
    const readsBeforeSave = reads.mock.calls.length;
    try {
      await act(() => saveHomeViewPreferences({ groupDialogue: true }, 'tasks'));
      expect(reads).toHaveBeenCalledTimes(readsBeforeSave + 1);
    } finally {
      reads.mockImplementation(originalRead);
    }
  }
  expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(
    failure === 'startup' ? [] : ['DELETE'],
  );

  await act(() => {
    for (const listener of mock.appStateListeners) listener('active');
  });
  expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['DELETE']);

  await act(() => saveHomeViewPreferences({ hideAutomations: false }, 'tasks'));
  expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['DELETE', 'PUT']);
});

function registerWithoutActivity() {
  const scope = JSON.stringify(['https://example.test', 'account-a']);
  setMobileAuthOwner('account-a', 'global');
  vi.stubGlobal('__DEV__', true);
  const fetchMock = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 } as Response));
  vi.stubGlobal('fetch', fetchMock);
  mock.native.configureAccount = vi.fn(async () => {});
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: scope, enabled: true, startToken: 'start', updateToken: null,
    activityId: null, dismissed: false, supportsInputPushToken: true,
  }));
  return fetchMock;
}

const mainChat: RemoteSession = {
  id: 'main-chat', userId: '', title: 'Partner', source: 'bot', companion: { id: 'buddy', role: 'canonical' },
  workingDir: null, workspaceKind: 'dialogue', model: 'claude', effort: 'medium', permissionMode: 'default',
  fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

it('starts one local activity for a running teammate main chat and ends it without listing the chat', async () => {
  registerWithoutActivity();
  remoteSessionStore.upsertDeviceSession('desktop', 'Windows', mainChat);
  await act(async () => root.render(createElement(AgentActivityBridge)));
  const shown = () => mock.native.setState.mock.calls.filter(([json]) => json !== null);
  expect(shown()).toHaveLength(0);
  const push = async (phase: string) => {
    remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
      sessionId: mainChat.id, phase, attention: false, compactDetail: 'private arguments',
    });
    await act(() => vi.advanceTimersByTime(1100));
  };
  await push('running');
  await push('running');
  expect(shown()).toHaveLength(1);
  const json = shown()[0][0];
  expect(JSON.parse(json)).toMatchObject({
    accountId: JSON.stringify(['https://example.test', 'account-a']),
    state: { title: 'Partner', status: 'running', count: 1, runningCount: 1, attentionCount: 0,
      url: 'cindy:///sessions/main-chat?deviceId=desktop' },
  });
  expect(json).not.toContain('private arguments');
  expect(remoteSessionStore.getHomeSessions()).toEqual([]);
  await push('needs-interaction');
  expect(JSON.parse(shown().at(-1)![0]).state).toMatchObject({ status: 'attention', attentionCount: 1 });
  await push('completed');
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it('only adds a confirmed teammate main chat while unfiltered and connected', async () => {
  registerWithoutActivity();
  const rows: RemoteSession[] = [
    { ...mainChat, companion: undefined },
    { ...mainChat, id: 'thread', companion: { id: 'buddy', role: 'thread' } },
    { ...mainChat, id: 'side', source: 'side-chat' },
    { ...mainChat, id: 'cached', cacheSeeded: true },
    { ...mainChat, id: 'preview', creationPreviewOnly: true },
    { ...mainChat, id: 'pending', pendingLocalCreation: true },
    { ...mainChat, id: 'archived', status: 'archived' },
    { ...mainChat, id: 'other', userId: 'account-b' },
    { ...mainChat, id: 'unknown', companion: { id: '', role: 'canonical' } },
  ];
  const peer = sharedTaskHostPeer('shared', 'desktop');
  remoteSessionStore.setDeviceSessions(peer, 'Shared', [{ ...mainChat, id: 'shared-chat' }]);
  remoteSessionStore.applyRemotePush(peer, SESSION_ACTIVITY_CHANNEL, {
    sessionId: 'shared-chat', phase: 'running', attention: false,
  });
  remoteSessionStore.setDeviceSessions('desktop', 'Windows', rows);
  for (const row of rows) remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  await act(async () => root.render(createElement(AgentActivityBridge)));
  const shown = () => mock.native.setState.mock.calls.filter(([json]) => json !== null);
  expect(shown()).toHaveLength(0);
  remoteSessionStore.upsertDeviceSession('desktop', 'Windows', mainChat);
  await act(() => vi.advanceTimersByTime(1100));
  expect(shown()).toHaveLength(1);
  expect(JSON.parse(shown().at(-1)![0]).state).toMatchObject({ title: 'Partner', count: 1 });
  await act(() => saveHomeViewPreferences({ hideAutomations: true }, 'tasks'));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  mock.native.setState.mockClear();
  mock.link.getSubscriptionIdentity.mockReturnValue(null);
  await act(() => saveHomeViewPreferences({ hideAutomations: false }, 'tasks'));
  expect(shown()).toHaveLength(0);
  mock.link.getSubscriptionIdentity.mockReturnValue('reconnected');
  mock.link.presenceVersion++;
  await act(() => root.render(createElement(AgentActivityBridge)));
  await act(() => vi.advanceTimersByTime(1100));
  expect(JSON.parse(shown().at(-1)![0]).state).toMatchObject({ runningCount: 1 });
  remoteSessionStore.applySessionPatch('desktop', mainChat.id, { status: 'archived' });
  await act(() => vi.advanceTimersByTime(1100));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

it('keeps the home task alongside a running main chat and hands off to the registered activity', async () => {
  const fixture = endedActivityFixture();
  remoteSessionStore.upsertDeviceSession('desktop', 'Windows', mainChat);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: mainChat.id, phase: 'running', attention: false,
  });
  await act(async () => root.render(createElement(AgentActivityBridge)));
  expect(fixture.shown()).toHaveLength(0);
  await fixture.change(ended);
  expect(JSON.parse(fixture.shown().at(-1)![0]).state).toMatchObject({ title: 'Host task', count: 2, runningCount: 2 });
  await fixture.change({ activityId: 'new', updateToken: 'registered' });
  mock.native.setState.mockClear();
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: mainChat.id, phase: 'completed', attention: false,
  });
  await act(() => vi.advanceTimersByTime(61_000));
  expect(mock.native.setState).not.toHaveBeenCalled();
});

it('holds the last main chat offline without carrying it over to another account', async () => {
  registerWithoutActivity();
  remoteSessionStore.upsertDeviceSession('desktop', 'Windows', mainChat);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: mainChat.id, phase: 'running', attention: false,
  });
  await act(async () => root.render(createElement(AgentActivityBridge)));
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('running');
  mock.native.setState.mockClear();
  mock.link.getPresenceAvailability.mockReturnValue(false);
  remoteSessionStore.markDevicesOffline(['desktop']);
  await act(() => vi.advanceTimersByTime(60_000));
  expect(mock.native.setState).not.toHaveBeenCalled();
  remoteSessionStore.clear();
  setMobileAuthOwner('account-b', 'global');
  mock.auth = { ...mock.auth, user: { id: 'account-b' }, accountGeneration: 2 };
  mock.link.getPresenceAvailability.mockReturnValue(true);
  mock.native.getPushRegistration = vi.fn(async () => ({
    accountScope: JSON.stringify(['https://example.test', 'account-b']), enabled: true, startToken: 'start',
    updateToken: null, activityId: null, dismissed: false, supportsInputPushToken: true,
  }));
  await act(async () => root.render(createElement(AgentActivityBridge)));
  await act(() => vi.advanceTimersByTime(61_000));
  expect(mock.native.setState.mock.calls.every(([json]) => json === null)).toBe(true);
});

function liveActivityFixture() {
  const fetchMock = registerWithoutActivity();
  const row: RemoteSession = {
    id: 'host-task', userId: '', title: 'Host task', workingDir: '/example', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'cc', userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  remoteSessionStore.setDeviceSessions('desktop', 'Example Mac', [row]);
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: row.id, phase: 'running', attention: false,
  });
  return fetchMock;
}

it('keeps the task activity off when this phone has turned it off', async () => {
  mock.storage.set('cindy.mobile.live-activity.v1', '0');
  const fetchMock = liveActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  await act(() => vi.advanceTimersByTime(1000));
  expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['DELETE']);
  expect(mock.native.setState.mock.calls.length).toBeGreaterThan(0);
  expect(mock.native.setState.mock.calls.every(([json]) => json === null)).toBe(true);
});

it('ends the shown activity and unregisters as soon as it is turned off, then resumes when turned on', async () => {
  const fetchMock = liveActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('running');

  await act(() => saveLiveActivityPreference(false));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  expect(mock.storage.get('cindy.mobile.live-activity.v1')).toBe('0');
  mock.native.setState.mockClear();
  remoteSessionStore.applyRemotePush('desktop', SESSION_ACTIVITY_CHANNEL, {
    sessionId: 'host-task', phase: 'needs-interaction', attention: true,
  });
  await act(() => vi.advanceTimersByTime(61_000));
  expect(mock.native.setState.mock.calls.every(([json]) => json === null)).toBe(true);

  await act(() => saveLiveActivityPreference(true));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.status).toBe('attention');
});

type RegistrationFailure = '401 same token' | '401 no token' | '403' | '404' | 'timeout' | '503';

function endedActivityFixture() {
  const fetchMock = liveActivityFixture();
  let current: ActivityPushRegistration = {
    accountScope: JSON.stringify(['https://example.test', 'account-a']), enabled: true, startToken: 'start',
    updateToken: 'update', activityId: 'live', dismissed: false, supportsInputPushToken: true,
  };
  const listeners = new Set<() => void>();
  let refreshed: string | null = 'test-token';
  mock.auth = { ...mock.auth, refreshAccessToken: async () => refreshed } as typeof mock.auth;
  mock.native.getPushRegistration = vi.fn(async () => current);
  mock.native.addListener = vi.fn((event: string, listener: () => void) => {
    if (event === 'pushRegistrationChanged') listeners.add(listener);
    return { remove: () => { listeners.delete(listener); } };
  }) as AgentActivityNative['addListener'];
  const failWith = (failure: RegistrationFailure) => {
    if (failure === '401 same token' || failure === '401 no token') {
      refreshed = failure === '401 same token' ? 'test-token' : null;
      fetchMock.mockImplementation(async () => ({ ok: false, status: 401 } as Response));
    } else if (failure === 'timeout') {
      fetchMock.mockImplementation(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    } else {
      fetchMock.mockImplementation(async () => ({ ok: false, status: Number(failure) } as Response));
    }
  };
  const change = async (next: Partial<ActivityPushRegistration>) => {
    current = { ...current, ...next };
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await vi.advanceTimersByTimeAsync(10_000);
    });
  };
  const shown = () => mock.native.setState.mock.calls.filter(([json]) => json !== null);
  return { fetchMock, failWith, change, shown };
}

const ended = { updateToken: null, activityId: null } as const;

it.each(['401 same token', '401 no token', '403', '404', 'timeout', '503'] as const)(
  'starts a local activity in the foreground after the server-owned one ended and re-registration fails (%s)',
  async failure => {
    const fixture = endedActivityFixture();
    await act(() => root.render(createElement(AgentActivityBridge)));
    expect(fixture.fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
    expect(fixture.shown()).toEqual([]);
    fixture.failWith(failure);
    await fixture.change(ended);
    expect(fixture.fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(JSON.parse(fixture.shown().at(-1)![0]).state.status).toBe('running');
  },
);

it.each(['401 same token', '403', '503'] as const)(
  'does not start a second activity while the server-owned one is still live and re-registration fails (%s)',
  async failure => {
    const fixture = endedActivityFixture();
    await act(() => root.render(createElement(AgentActivityBridge)));
    fixture.failWith(failure);
    await fixture.change({ updateToken: 'rotated' });
    expect(fixture.fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(fixture.shown()).toEqual([]);
  },
);

it('does not restart an activity the user swiped away when re-registration fails', async () => {
  const fixture = endedActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  fixture.failWith('503');
  await fixture.change({ ...ended, dismissed: true });
  expect(fixture.shown()).toEqual([]);
});

it('does not restart an activity after Live Activities were turned off in iOS Settings', async () => {
  const fixture = endedActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  fixture.failWith('503');
  await fixture.change({ ...ended, enabled: false });
  expect(fixture.fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(fixture.shown()).toEqual([]);
});

it('does not restart an activity after it was turned off in Cindy', async () => {
  const fixture = endedActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  fixture.failWith('503');
  await act(() => saveLiveActivityPreference(false));
  await fixture.change(ended);
  expect(fixture.shown()).toEqual([]);
});

it('ignores an ended activity reported for the previous account after switching accounts', async () => {
  const fixture = endedActivityFixture();
  await act(() => root.render(createElement(AgentActivityBridge)));
  fixture.failWith('503');
  setMobileAuthOwner('account-b', 'global');
  mock.auth = { ...mock.auth, user: { id: 'account-b' }, accountGeneration: 2 };
  await act(() => root.render(createElement(AgentActivityBridge)));
  mock.native.setState.mockClear();
  await fixture.change(ended);
  expect(fixture.shown()).toEqual([]);
});
