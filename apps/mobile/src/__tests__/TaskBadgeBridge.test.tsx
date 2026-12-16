// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import type { RemoteSession } from '@/session/types';

const h = vi.hoisted(() => ({
  badge: vi.fn(async (_count: number) => true),
  native: {} as { setTaskBadgeIdentity?: (...args: string[]) => Promise<void>; applyTaskBadge?: (summary: string) => Promise<boolean> },
  received: new Set<(notification: unknown) => void>(),
  fetch: vi.fn(),
  preferenceListeners: new Set<() => void>(),
  stateListeners: new Set<(state: string) => void>(),
  storage: new Map<string, string>(),
  failStorageRead: false,
  enabled: true,
  account: 'owner',
  accountGeneration: 1,
  relay: null as object | null,
  appState: { currentState: 'active' },
  link: {
    status: 'online',
    presenceVersion: 0,
    getConnectionState: vi.fn((_deviceId: string) => ({ status: 'online' })),
    getPresenceAvailability: vi.fn((_deviceId: string) => true),
    getSubscriptionIdentity: vi.fn((_deviceId: string): string | null => 'acknowledged'),
  },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: Object.assign(h.appState, {
    addEventListener: (_: string, fn: (state: string) => void) => {
      h.stateListeners.add(fn); return { remove: () => h.stateListeners.delete(fn) };
    },
  }),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => h.native }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => {
      if (h.failStorageRead) throw new Error('storage read failed');
      return h.storage.get(key) ?? null;
    }),
    setItem: vi.fn(async (key: string, value: string) => { h.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { h.storage.delete(key); }),
  },
}));
vi.mock('@/notifications/nativeNotifications', () => ({ default: { setBadgeCountAsync: h.badge,
  addNotificationReceivedListener: (fn: (notification: unknown) => void) => {
    h.received.add(fn); return { remove: () => h.received.delete(fn) };
  },
} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ initialized: true, isAuthenticated: true,
  user: { id: h.account }, accountGeneration: h.accountGeneration, apiFetch: h.fetch }) }));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => h.relay }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global',
  loadMobileEndpointsForRealm: async () => undefined,
  getMobileEndpointForRealm: () => 'https://relay.example',
}));
vi.mock('@/notifications/pushNotifications', () => ({
  isPushSupported: () => true,
  readPushEnabled: async () => h.enabled,
  subscribePushPreferences: (fn: () => void) => { h.preferenceListeners.add(fn); return () => h.preferenceListeners.delete(fn); },
}));
import { TaskBadgeBridge } from '@/notifications/TaskBadgeBridge';
import { saveHomeViewPreferences } from '@/session/homeViewPreferenceStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const summary = (version = '1', badgeCount = 6) => ({ schemaVersion: 1, accountId: 'owner', version,
  waitingCount: badgeCount, unreadCount: 0, runningCount: 3, badgeCount, complete: true });

function makeSession(id: string, overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'owner',
    title: id,
    workingDir: '/repo/app',
    workspaceKind: 'project',
    model: 'gpt-5',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    agentKind: 'codex',
    status: 'active',
    userSendAt: null,
    createdAt: '2026-12-16T10:00:00.000Z',
    updatedAt: '2026-12-16T11:00:00.000Z',
    deviceLinkDeviceId: 'mac-studio',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  delete h.native.setTaskBadgeIdentity;
  delete h.native.applyTaskBadge;
  h.storage.clear();
  h.failStorageRead = false;
  h.enabled = true;
  h.relay = null;
  h.account = 'owner';
  h.accountGeneration = 1;
  h.appState.currentState = 'active';
  h.link.status = 'online';
  h.link.presenceVersion = 0;
  h.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
  h.link.getPresenceAvailability.mockImplementation(() => true);
  h.link.getSubscriptionIdentity.mockImplementation(() => 'acknowledged');
  remoteSessionStore.clear();
  h.fetch.mockResolvedValue(summary());
});

it('updates Android from global REST/push totals and refreshes on foreground without ActivityKit', async () => {
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(6);
    expect(h.fetch).toHaveBeenCalledWith('/api/device-link/task-activity', expect.objectContaining({ baseUrl: 'https://relay.example', cache: 'no-store' }));
    await act(async () => h.received.forEach(fn => fn({ request: { content: { data: { taskActivity: summary('2', 9) } } } })));
    expect(h.badge).toHaveBeenLastCalledWith(9);
    await act(async () => { h.enabled = false; h.preferenceListeners.forEach(fn => fn()); });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    h.enabled = true;
    h.fetch.mockResolvedValue(summary('3', 0));
    h.badge.mockResolvedValueOnce(false);
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally { await act(async () => root.unmount()); }
  expect(h.received.size + h.preferenceListeners.size + h.stateListeners.size).toBe(0);
});

it('preserves native values and stops requesting an unsupported server, and skips self-hosted relay', async () => {
  h.fetch.mockRejectedValue({ status: 404 });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.badge).not.toHaveBeenCalled();
    h.relay = {};
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.received.size).toBe(0);
  } finally { await act(async () => root.unmount()); }
});

it('discards delayed data after switching account', async () => {
  let resolve!: (data: unknown) => void;
  h.fetch.mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValue(undefined);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    h.account = 'other';
    h.accountGeneration = 2;
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    await act(async () => resolve(summary()));
    expect(h.badge).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it('passes complete versions and incomplete watermarks to native Android, including APNs-shaped fields', async () => {
  h.native.setTaskBadgeIdentity = vi.fn(async () => undefined);
  h.native.applyTaskBadge = vi.fn(async () => true);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.native.setTaskBadgeIdentity).toHaveBeenCalledWith('global:owner', 'owner');
    expect(h.native.applyTaskBadge).toHaveBeenLastCalledWith(JSON.stringify(summary()));
    const partial = { ...summary('2', 0), complete: false };
    await act(async () => h.received.forEach(fn => fn({ request: { trigger: { payload: { taskActivity: partial } } } })));
    expect(h.native.applyTaskBadge).toHaveBeenLastCalledWith(JSON.stringify(partial));
    expect(h.badge).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
  expect(h.native.setTaskBadgeIdentity).toHaveBeenLastCalledWith('', '');
});

it('follows Mobile Home filters locally, ignores unfiltered server totals, and resumes server sync when cleared', async () => {
  h.fetch.mockResolvedValue(summary('10', 192));
  await saveHomeViewPreferences({ hideAutomations: true });
  const visibleTask = makeSession('normal-1', { deviceLinkDeviceId: 'mac-studio' });
  const runningTask = makeSession('running-1', { deviceLinkDeviceId: 'mac-studio' });
  const hiddenAuto1 = makeSession('auto-1', { deviceLinkDeviceId: 'company-studio', source: 'scheduler' });
  const hiddenAuto2 = makeSession('auto-2', { deviceLinkDeviceId: 'company-studio', source: 'scheduler' });
  remoteSessionStore.setDeviceSessions('mac-studio', 'Mac Studio', [visibleTask, runningTask]);
  remoteSessionStore.setDeviceSessions('company-studio', 'Company Mac Studio', [hiddenAuto1, hiddenAuto2]);
  remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: visibleTask.id, phase: 'needs-interaction', attention: true,
  });
  remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: runningTask.id, phase: 'running', attention: false,
  });
  remoteSessionStore.applyRemotePush('company-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: hiddenAuto1.id, phase: 'completed', attention: true,
  });
  remoteSessionStore.applyRemotePush('company-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: hiddenAuto2.id, phase: 'completed', attention: true,
  });

  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.badge).toHaveBeenLastCalledWith(1);

    await act(async () => h.received.forEach(fn => fn({ request: { content: { data: { taskActivity: summary('11', 192) } } } })));
    expect(h.badge).toHaveBeenLastCalledWith(1);

    await act(async () => {
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: visibleTask.id, phase: 'completed', attention: false,
      });
    });
    await vi.waitFor(() => expect(h.badge).toHaveBeenLastCalledWith(0));

    await act(async () => {
      await saveHomeViewPreferences({ hideAutomations: false });
    });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.badge).toHaveBeenLastCalledWith(192);
  } finally {
    await act(async () => root.unmount());
  }
});

it('preserves existing badge while offline or cache-seeded under filters, and clears immediately in archived view', async () => {
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-studio', name: 'Mac Studio' } });
  h.link.status = 'offline';
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    h.link.status = 'online';
    remoteSessionStore.setDeviceSessions('mac-studio', 'Mac Studio', [
      makeSession('cached-1', { deviceLinkDeviceId: 'mac-studio', cacheSeeded: true }),
    ]);
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => {
      remoteSessionStore.setDeviceSessions('mac-studio', 'Mac Studio', [
        makeSession('live-1', { deviceLinkDeviceId: 'mac-studio' }),
      ]);
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: 'live-1', phase: 'completed', attention: true,
      });
    });
    expect(h.badge).toHaveBeenLastCalledWith(1);

    h.link.status = 'offline';
    await act(async () => {
      await saveHomeViewPreferences({ statusFilter: 'archived' });
      root.render(createElement(TaskBadgeBridge));
    });
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not fall back to unfiltered server totals when reading Home preferences fails at startup', async () => {
  h.failStorageRead = true;
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.badge).not.toHaveBeenCalled();

    h.failStorageRead = false;
    await act(async () => {
      await saveHomeViewPreferences({ hideAutomations: true });
      h.stateListeners.forEach(fn => fn('active'));
    });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it('isolates Android native badge identity in filtered mode without flashing empty identity across filter toggles', async () => {
  const setIdentity = vi.fn(async (..._args: string[]) => undefined);
  const applyBadge = vi.fn(async (_summary: string) => true);
  h.native.setTaskBadgeIdentity = setIdentity;
  h.native.applyTaskBadge = applyBadge;
  remoteSessionStore.setDeviceSessions('mac-studio', 'Mac Studio', [
    makeSession('task-1', { deviceLinkDeviceId: 'mac-studio' }),
  ]);
  remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: 'task-1', phase: 'needs-interaction', attention: true,
  });

  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(setIdentity).toHaveBeenLastCalledWith('global:owner', 'owner');

    await act(async () => {
      await saveHomeViewPreferences({ hideAutomations: true });
    });
    const callsDuringToggle = setIdentity.mock.calls;
    expect(callsDuringToggle.some(([scope, account]) => scope === '' && account === '')).toBe(false);
    expect(callsDuringToggle.at(-1)?.[0]).toMatch(/^global:owner:local:\d+$/);
    expect(callsDuringToggle.at(-1)?.[1]).toBe('local:owner');
    expect(JSON.parse(applyBadge.mock.calls.at(-1)?.[0] ?? '{}')).toMatchObject({
      accountId: 'local:owner',
      version: '1',
      waitingCount: 1,
      unreadCount: 0,
      badgeCount: 1,
      complete: true,
    });
  } finally {
    await act(async () => root.unmount());
  }
  expect(setIdentity).toHaveBeenLastCalledWith('', '');
});
