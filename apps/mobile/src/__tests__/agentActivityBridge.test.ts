// @vitest-environment jsdom
import { act, createElement } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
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
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => null }));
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

// Unit: new native push branch. An empty Home during startup must not end an
// existing background activity while its native token/HTTP response is pending.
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

// Unit, discussion_r4514700790: failed HTTP registration must leave the real
// bridge subscribed to live host updates, including the final empty projection.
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

// Unit, PR #9507 / discussion_r4511883168: the desktop mapper emits userId:''.
// Projection-only Home tests bypassed the bridge's erroneous ownership filter.
// This separate file mounts the real bridge in jsdom (Home tests are node-only),
// feeds the real store one host row, and observes the outgoing ActivityKit payload.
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

  // Queue an update, then perform DeviceLinkProvider's existing per-account clear.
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

// Unit, PR #9507 / discussion_r4511994638: an idle online peer must not end
// another peer's unverified activity. Existing single-peer/projection tests
// bypassed reachability filtering; observe native retention, recovery and end.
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

    // Unit regression for #13216: presence churn used to remount the bridge
    // and force a native write on every short recovery, even at the same clock tick.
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

    // A displayable live peer still supersedes stale content from A.
    remoteSessionStore.applyRemotePush('b', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 'task-b', phase: 'running', attention: false,
    });
    // Running step pushes reach subscribers within the store's 200ms coalescing window.
    await act(() => vi.advanceTimersByTime(200));
    expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state.title).toBe('Task B');

    // Both hosts now attest to no remaining activity: end immediately.
    mock.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
    mock.link.getPresenceAvailability.mockImplementation(() => true);
    mock.link.getSubscriptionIdentity.mockImplementation(() => 'acknowledged');
    for (const id of ['a', 'b']) remoteSessionStore.applyRemotePush(id, SESSION_ACTIVITY_CHANNEL, {
      sessionId: `task-${id}`, phase: 'completed', attention: false,
    });
    expect(mock.native.setState).toHaveBeenLastCalledWith(null);
  },
);

// Unit: lock-screen disconnects previously expired or ended the last confirmed
// activity immediately. Mount the production bridge: a queued write, background
// store events and foreground resume must all respect the same lifecycle gate.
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
  // Queue an update immediately before locking; it must not later renew stale data.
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
  });
  expect(mock.native.markStale).toHaveBeenCalledTimes(1);
  expect(mock.native.setState).not.toHaveBeenCalled();
  // Once the foreground connection attests that the task is read, end it.
  mock.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
  mock.link.presenceVersion++;
  await act(() => root.render(createElement(AgentActivityBridge)));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

// Unit: the real bridge previously discarded the recovery budget on each
// Device Link status change. One stale activity + offline/online is sufficient.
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
  // The service owns this activity: the partial Home projection is never written.
  expect(mock.native.setState.mock.calls.every(([json]) => json === null)).toBe(true);
});

// Unit: with no service to renew it (self-hosted relay, failed registration) an
// activity whose computer went away was greyed out at once and then stayed for
// hours. The cases above use a native build without expiry reporting. Mount the
// real bridge: unconfirmed content stays as it is until its stale date, then ends.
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

  // #15784 r4810962561: changing language cannot invalidate an unchanged
  // Inbox scope or renew its activity without a live host confirmation.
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

// The retained row must track the native write, not a coalesced replacement.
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
  // Match the saved account preference as Home does.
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

    // This is a real selection change even though the same row still matches.
    await act(() => select(key, JSON.stringify(['desktop', 'another-partner'])));
    expect(mock.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    await act(() => cacheCloudHome('account-a', 'global', emptyRoster));
  }
});

// Unit (real bridge): a registered APNs activity used to ignore the host transition after
// a reply. Keep a second computer outside Home, race its initial read against a push,
// then background the app before another report arrives.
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
  // A later APNs send may still carry the old task. Re-confirm the two hosts in place.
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

  // The known-offline computer may still own the last task. An empty online
  // report on resume cannot end the activity on that computer's behalf.
  online[1].online = false;
  reads.mockResolvedValue({ schemaVersion: 1, revision: 4, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null });
  await act(async () => {
    mock.appState.currentState = 'active';
    for (const listener of mock.appStateListeners) listener('active');
  });
  expect(reads).toHaveBeenCalledTimes(5);
  expect(write).toHaveBeenCalledTimes(3);
});

// Unit (real bridge, protocol): the host snapshot's optional companion reaches ContentState so the
// iPhone island shows the companion like macOS. A malformed companion must not discard the
// otherwise valid host summary, and an older host without the field keeps the mascot.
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
  // Initial snapshot publishes immediately.
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(write.mock.calls[0]![1])).toMatchObject({ status: 'running', runningCount: 2, title: 'a-1' });
  // Burst of same-status running updates inside the coalesce window must not wake WidgetKit repeatedly.
  receiveHostTaskActivity('a', runningReport('a', 2, 2, 'a-2'));
  receiveHostTaskActivity('b', runningReport('b', 2, 3, 'b-2'));
  receiveHostTaskActivity('a', runningReport('a', 3, 4, 'a-3'));
  expect(write).toHaveBeenCalledTimes(1);
  // Once the window elapses, one trailing write delivers the latest aggregated counts.
  await act(() => vi.advanceTimersByTime(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS));
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(write.mock.calls[1]![1])).toMatchObject({ status: 'running', runningCount: 7, title: 'a-3' });
});

// Unit (real bridge + preference store): turning on Mobile Home hide/filter settings must
// immediately pause cloud APNs (DELETE), stop unfiltered foreground host writes, and project
// only visible sessions onto the Live Activity; clearing filters resumes cloud APNs (PUT).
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

  // Unit, #15784 r4810555527: Inbox narrows the default view even without
  // content filters. While snoozed, the automation stays off the island.
  await act(() => saveHomeViewPreferences({ taskListMode: 'inbox' }));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0]).state).toMatchObject({
    title: 'Normal task', count: 1, runningCount: 1,
  });
  await act(() => saveHomeViewPreferences({ taskListMode: 'tasks' }));
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });

  // Enable hideAutomations in Home preferences: cloud APNs unregisters via DELETE and local
  // filtered sync immediately replaces the Live Activity with only the visible normal task.
  await act(async () => {
    await saveHomeViewPreferences({ hideAutomations: true }, 'tasks');
  });
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
  expect(JSON.parse(mock.native.setState.mock.calls.at(-1)![0])).toMatchObject({
    accountId: scope,
    state: { status: 'running', title: 'Normal task', count: 1, runningCount: 1 },
  });

  // Hide all remaining tasks via archived-only view: Live Activity ends immediately.
  await act(async () => {
    await saveHomeViewPreferences({ statusFilter: 'archived' }, 'tasks');
  });
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);

  // Clear filters: cloud APNs registration resumes via PUT.
  await act(async () => {
    await saveHomeViewPreferences({ hideAutomations: false, statusFilter: 'active' }, 'tasks');
  });
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'PUT' });
});

// Unit (real bridge + single-device scope): selecting an online idle computer must end
// the Live Activity even when another unselected computer is offline with active rows.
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

  // Mac A finishes while Mac B stays offline: because Mac B is outside selectedDevice,
  // Live Activity ends cleanly instead of staying stale.
  remoteSessionStore.applyRemotePush('mac-a', SESSION_ACTIVITY_CHANNEL, {
    sessionId: macARow.id, phase: 'completed', attention: false,
  });
  await act(() => vi.advanceTimersByTime(1000));
  expect(mock.native.setState).toHaveBeenLastCalledWith(null);
});

// Unit, #15784 r4810054336/r4810093373: bridge retention needs a real Home
// preference change during both full-phone and per-computer disconnection.
// A cached visible Orca question should survive, but cannot retain an old scope.
it.each(['phone', 'computer', 'legacy worker metadata before'] as const)(
  'retains a visible worker on %s disconnect but clears it when switching scope', async disconnected => {
    const worker: RemoteSession = {
      id: 'worker', userId: '', title: 'Worker question',
      workingDir: '/repo/a', workspaceKind: 'project', model: 'claude', effort: 'medium',
      permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc', userSendAt: null,
      createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T11:00:00.000Z',
      orcaRole: 'worker', orcaLeadSessionId: 'missing-lead',
      // Older hosts may only publish a live question, which the store clears on disconnect.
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

// Unit, #15784 r4810164419: Home routes an aggregated Orca question to its
// Worker. The bridge must send that device/session link without replacing the
// Lead row, losing its offline retention, or overriding a Lead's own question.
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

// The old bridge projected only online rows, making a cached Lead disappear
// from the ownership calculation and promoting its Worker into the Live Activity.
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
  // A cached question may identify a Worker, but may not publish an online Lead's activity.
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

// The real offline queue updates the Home snapshot without new host activity.
// An explicit snooze must end unpinned Inbox content, not the Pinned section.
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

// Home automation hiding applies to true automation-generated tasks in the Live Activity
// while keeping manual tasks with auto follow-up visible (including across offline retention).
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

    // Offline retention keeps the manual follow-up task live rather than clearing it.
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

// Unit, #15784 r4810223674: a single bridge storage rejection at startup
// or after a successful unrelated save must not enable unfiltered cloud writes.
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
    // The save itself succeeds. Any read after the write would fail.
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

// Unit (real bridge + preference store): Settings > Notifications turns the Lock Screen /
// Dynamic Island activity off on this phone. It stays separate from notifications: the
// service is told to stop (DELETE), nothing is mirrored locally, and any shown activity ends.
function liveActivityFixture() {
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
  // A start token alone does not prove the service created one; the phone mirrors locally.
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
