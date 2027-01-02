// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL, sharedTaskHostPeer, sharedTaskTopics, type Topic } from '@cindy/device-link';
import { toDeviceListItems, type DeviceListDeviceLike } from '@cindy/maker-shared/device-list';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { SubscriptionAcknowledgements } from '@/device-link/subscriptionAcknowledgements';
import { publishHomeTaskFilterMetadata } from '@/session/homeTaskFilterMetadata';
import { createMobileTeammateKeyResolver } from '@/session/teammateWorkspaceTasks';
import type { RemoteSession } from '@/session/types';

const h = vi.hoisted(() => ({
  badge: vi.fn(async (_count: number) => true),
  randomUUID: vi.fn(),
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
    availabilityVersion: 0,
    presenceVersion: 0,
    getConnectionState: vi.fn((_deviceId: string) => ({ status: 'online' })),
    getPresenceAvailability: vi.fn((_deviceId: string) => true),
    getPresenceSnapshots: vi.fn<() => { deviceId: string; online: boolean; remoteControlEnabled?: boolean }[]>(() => []),
    getSubscriptionIdentity: vi.fn((_deviceId: string, _topics: readonly Topic[]): number | null => 1),
  },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => h.randomUUID() }));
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

function receiveHomeList(deviceId: string, name: string, sessions: RemoteSession[]) {
  remoteSessionStore.setDeviceSessions(deviceId, name, sessions, {
    status: 'active', subscription: h.link.getSubscriptionIdentity(deviceId, ['sessions']),
  });
}

function publishHomeDevices(
  devices: readonly (Pick<DeviceListDeviceLike, 'deviceId' | 'name'> & Partial<DeviceListDeviceLike>)[],
  options: { authoritative?: boolean; complete?: boolean; revoked?: ReadonlySet<string> } = {},
) {
  const { authoritative = true, complete = authoritative, revoked } = options;
  const models = toDeviceListItems(devices.map(device => ({
    online: true, remoteControlEnabled: true, isSelf: false, busy: false, lastSeenAt: null, platform: 'darwin', ...device,
  })), 0, revoked);
  remoteSessionStore.batch(() => {
    remoteSessionStore.setDeviceDirectory(devices, authoritative, { complete });
    remoteSessionStore.setConversationSearchDeviceModels(models.map(({ canOpen, device, state }) => ({
      canOpen, deviceId: device.deviceId, name: device.name, state,
    })));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.randomUUID.mockReset().mockReturnValue('f87c6aa1-46b7-4a4e-87df-1d9dcc5a3186');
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
  h.link.availabilityVersion = 0;
  h.link.presenceVersion = 0;
  h.link.getConnectionState.mockImplementation(() => ({ status: 'online' }));
  h.link.getPresenceAvailability.mockImplementation(() => true);
  h.link.getPresenceSnapshots.mockReturnValue([]);
  h.link.getSubscriptionIdentity.mockImplementation(() => 1);
  remoteSessionStore.clear();
  publishHomeDevices([{ deviceId: 'mac-studio', name: 'Studio', online: true }]);
  h.fetch.mockResolvedValue(summary());
});

it('keeps an unpinned orphan Worker question in Inbox waiting and badge counts until answered', async () => {
  const applyBadge = vi.fn(async (_summary: string) => true);
  h.native.setTaskBadgeIdentity = vi.fn(async () => undefined);
  h.native.applyTaskBadge = applyBadge;
  await saveHomeViewPreferences({ taskListMode: 'inbox' });
  const worker = makeSession('orphan-worker', {
    orcaRole: 'worker', orcaLeadSessionId: 'missing-lead', pinnedAt: null, orcaHasPendingQuestion: true,
  });
  receiveHomeList('mac-studio', 'Studio', [worker]);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.fetch).not.toHaveBeenCalled();
    expect(JSON.parse(applyBadge.mock.lastCall![0])).toMatchObject({
      waitingCount: 1, badgeCount: 1, unreadCount: 0, runningCount: 0, complete: true,
    });
    await act(async () => receiveHomeList('mac-studio', 'Studio', [{ ...worker, orcaHasPendingQuestion: false }]));
    await vi.waitFor(() => expect(JSON.parse(applyBadge.mock.lastCall![0])).toMatchObject({
      waitingCount: 0, badgeCount: 0, unreadCount: 0, runningCount: 0, complete: true,
    }));
  } finally { await act(async () => root.unmount()); }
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
  publishHomeDevices([
    { deviceId: 'mac-studio', name: 'Mac Studio', online: true },
    { deviceId: 'company-studio', name: 'Company Mac Studio', online: true },
  ]);
  const visibleTask = makeSession('normal-1', { deviceLinkDeviceId: 'mac-studio' });
  const runningTask = makeSession('running-1', { deviceLinkDeviceId: 'mac-studio' });
  const hiddenAuto1 = makeSession('auto-1', { deviceLinkDeviceId: 'company-studio', source: 'scheduler' });
  const hiddenAuto2 = makeSession('auto-2', { deviceLinkDeviceId: 'company-studio', source: 'scheduler' });
  receiveHomeList('mac-studio', 'Mac Studio', [visibleTask, runningTask]);
  receiveHomeList('company-studio', 'Company Mac Studio', [hiddenAuto1, hiddenAuto2]);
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

it.each([
  ['completed', 1], ['needs-interaction', 2], ['error', 2],
] as const)('counts only actionable cross-computer worker badge states under a device filter: %s', async (phase, count) => {
  const deviceId = 'mac-studio';
  await saveHomeViewPreferences({ selectedDevice: { deviceId, name: 'Studio' } });
  const normal = makeSession('visible');
  const worker = makeSession('delegated', {
    orcaRole: null,
    orcaRemoteLead: { leadDeviceId: 'other', leadDeviceName: 'Other', leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'Worker' },
  });
  receiveHomeList(deviceId, 'Studio', [normal, worker]);
  remoteSessionStore.applyRemotePush(deviceId, SESSION_ACTIVITY_CHANNEL, {
    sessionId: normal.id, phase: 'completed', attention: true,
  });
  remoteSessionStore.applyRemotePush(deviceId, SESSION_ACTIVITY_CHANNEL, {
    sessionId: worker.id, phase, attention: true,
    ...(phase === 'needs-interaction' ? { interactionKind: 'ask_user_question' } : {}),
  });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(count);
    expect(h.fetch).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it('preserves existing badge while offline or cache-seeded under filters, and clears immediately in archived view', async () => {
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-studio', name: 'Mac Studio' } });
  h.link.status = 'offline';
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    h.link.status = 'online';
    receiveHomeList('mac-studio', 'Mac Studio', [
      makeSession('cached-1', { deviceLinkDeviceId: 'mac-studio', cacheSeeded: true }),
    ]);
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => {
      receiveHomeList('mac-studio', 'Mac Studio', [
        makeSession('live-1', { deviceLinkDeviceId: 'mac-studio' }),
      ]);
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: 'live-1', phase: 'completed', attention: true,
      });
    });
    expect(h.badge).toHaveBeenLastCalledWith(1);
    const callsBeforeDisconnect = h.badge.mock.calls.length;

    await act(async () => {
      h.link.getPresenceAvailability.mockReturnValue(false);
      h.link.availabilityVersion += 1;
      root.render(createElement(TaskBadgeBridge));
    });
    expect(h.badge).toHaveBeenCalledTimes(callsBeforeDisconnect);

    await act(async () => {
      h.link.getPresenceAvailability.mockReturnValue(true);
      h.link.availabilityVersion += 1;
      const tasks = [makeSession('new-1'), makeSession('new-2')];
      receiveHomeList('mac-studio', 'Mac Studio', tasks);
      for (const task of tasks) {
        remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
          sessionId: task.id, phase: 'completed', attention: true,
        });
      }
      root.render(createElement(TaskBadgeBridge));
    });
    expect(h.badge).toHaveBeenLastCalledWith(2);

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

it.each([true, false])('waits for the complete roster and every online list (authoritative=%s)', async (authoritative) => {
  await saveHomeViewPreferences({ hideAutomations: true });
  const devices = [
    { deviceId: 'mac-studio', name: 'Studio', online: true },
    { deviceId: 'other', name: 'Other', online: true },
    { deviceId: 'phone', name: 'Phone', online: true, isSelf: true },
  ];
  publishHomeDevices(devices.slice(0, 1), { authoritative: false });
  h.link.getPresenceSnapshots.mockReturnValue([{ deviceId: 'phone', online: true, remoteControlEnabled: true }]);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => { receiveHomeList('mac-studio', 'Studio', []); });
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => {
      publishHomeDevices(devices, { authoritative, complete: true });
      remoteSessionStore.upsertDeviceSession('other', 'Other', makeSession('partial', { deviceLinkDeviceId: 'other' }));
    });
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => { receiveHomeList('other', 'Other', []); });
    expect(h.badge).toHaveBeenLastCalledWith(0);

    await act(async () => {
      publishHomeDevices(devices, { authoritative: false });
      const task = makeSession('waiting');
      receiveHomeList('mac-studio', 'Studio', [task]);
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: task.id, phase: 'needs-interaction', attention: true,
      });
    });
    expect(h.badge.mock.calls).toEqual([[0]]);

    await act(async () => {
      publishHomeDevices(devices, { authoritative, complete: true });
    });
    expect(h.badge.mock.calls).toEqual([[0], [1]]);
  } finally { await act(async () => root.unmount()); }
});

it('updates over a retained direct link and waits for the list after its subscription changes', async () => {
  await saveHomeViewPreferences({ selectedDevice: { deviceId: 'mac-studio', name: 'Studio' } });
  const task = makeSession('direct');
  h.link.status = 'reconnecting';
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).not.toHaveBeenCalled();

    await act(async () => {
      receiveHomeList('mac-studio', 'Studio', [task]);
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: task.id, phase: 'needs-interaction', attention: true,
      });
    });
    expect(h.badge).toHaveBeenLastCalledWith(1);

    const writes = h.badge.mock.calls.length;
    await act(async () => {
      h.link.getSubscriptionIdentity.mockReturnValue(2);
      h.link.availabilityVersion += 1;
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: task.id, phase: 'completed', attention: false,
      });
      root.render(createElement(TaskBadgeBridge));
    });
    expect(h.badge).toHaveBeenCalledTimes(writes);

    await act(async () => { receiveHomeList('mac-studio', 'Studio', [task]); });
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally { await act(async () => root.unmount()); }
});

it('ignores a removed computer with retained presence or task rows and keeps live shared tasks', async () => {
  await saveHomeViewPreferences({ hideAutomations: true });
  const studio = { deviceId: 'mac-studio', name: 'Studio', online: true };
  const retired = { deviceId: 'retired', name: 'Retired', online: true };
  const sharedPeer = sharedTaskHostPeer('shared-task', 'shared-host');
  publishHomeDevices([studio, retired]);
  h.link.getPresenceSnapshots.mockReturnValue([{ ...retired, remoteControlEnabled: true }]);

  const waiting = (deviceId: string, id: string) => {
    remoteSessionStore.applyRemotePush(deviceId, SESSION_ACTIVITY_CHANNEL, {
      sessionId: id, phase: 'needs-interaction', attention: true,
    });
  };
  receiveHomeList(studio.deviceId, studio.name, [makeSession('studio-task')]);
  receiveHomeList(retired.deviceId, retired.name, [makeSession('retired-task', { deviceLinkDeviceId: retired.deviceId })]);
  remoteSessionStore.setDeviceSessions(sharedPeer, 'Shared', [makeSession('shared-task', { deviceLinkDeviceId: sharedPeer })]);
  waiting(studio.deviceId, 'studio-task');
  waiting(retired.deviceId, 'retired-task');
  waiting(sharedPeer, 'shared-task');

  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(3);

    await act(async () => {
      h.link.getSubscriptionIdentity.mockImplementation(deviceId => deviceId === retired.deviceId ? null : 1);
      remoteSessionStore.removeDeviceFromDirectory(retired.deviceId);
    });
    expect(h.badge).toHaveBeenLastCalledWith(2);

    await act(async () => {
      h.link.getSubscriptionIdentity.mockReturnValue(1);
      waiting(retired.deviceId, 'retired-task');
      remoteSessionStore.applyRemotePush(studio.deviceId, SESSION_ACTIVITY_CHANNEL, {
        sessionId: 'studio-task', phase: 'completed', attention: false,
      });
    });
    await vi.waitFor(() => expect(h.badge).toHaveBeenLastCalledWith(1));
  } finally { await act(async () => root.unmount()); }
});

it('follows Home eligibility as access is restored and revoked without a directory change', async () => {
  await saveHomeViewPreferences({ hideAutomations: true });
  const studio = { deviceId: 'mac-studio', name: 'Studio', online: true };
  const laptop = { deviceId: 'laptop', name: 'Laptop', online: true };
  const devices = [
    studio, laptop,
    { deviceId: 'friend', name: 'Friend', online: true, app: 'cindy-friend', remoteControlEnabled: true },
    { deviceId: 'mobile', name: 'Mobile', online: true, platform: 'android', remoteControlEnabled: true },
    { deviceId: 'disabled', name: 'Disabled', online: true, remoteControlEnabled: false },
    { deviceId: 'self', name: 'Self', online: true, isSelf: true },
  ];
  const revoked = new Set([laptop.deviceId]);
  publishHomeDevices(devices, { revoked });
  const loadWaiting = (deviceId: string, name: string, id: string) => {
    receiveHomeList(deviceId, name, [makeSession(id, { deviceLinkDeviceId: deviceId })]);
    remoteSessionStore.applyRemotePush(deviceId, SESSION_ACTIVITY_CHANNEL, {
      sessionId: id, phase: 'needs-interaction', attention: true,
    });
  };
  loadWaiting(studio.deviceId, studio.name, 'studio-task');

  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(1);

    await act(async () => publishHomeDevices(devices));
    expect(h.badge.mock.calls).toEqual([[1]]);
    await act(async () => loadWaiting(laptop.deviceId, laptop.name, 'laptop-task'));
    expect(h.badge).toHaveBeenLastCalledWith(2);

    await act(async () => publishHomeDevices(devices, { revoked }));
    expect(h.badge).toHaveBeenLastCalledWith(1);
  } finally { await act(async () => root.unmount()); }
});

it('keeps updating computer counts as a shared task enters and leaves its session subscription', async () => {
  await saveHomeViewPreferences({ hideAutomations: true });
  const host = 'mac-studio';
  const sharedPeer = sharedTaskHostPeer('shared-task', 'shared-host');
  const taskTopic = 'session:shared-task';
  const subscriptions = new SubscriptionAcknowledgements(() => { h.link = { ...h.link }; });
  subscriptions.set(host, new Set(['sessions']));
  h.link.getSubscriptionIdentity.mockImplementation((deviceId, topics) =>
    subscriptions.identity(deviceId, sharedTaskTopics(deviceId, topics)));
  receiveHomeList(host, 'Studio', [makeSession('local-task')]);
  remoteSessionStore.setDeviceSessions(sharedPeer, 'Shared', [makeSession('shared-task', { deviceLinkDeviceId: sharedPeer })]);
  for (const [deviceId, sessionId] of [[host, 'local-task'], [sharedPeer, 'shared-task']]) {
    remoteSessionStore.applyRemotePush(deviceId, SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'needs-interaction', attention: true });
  }

  const root = createRoot(document.createElement('div'));
  const render = () => root.render(createElement(TaskBadgeBridge));
  try {
    await act(async () => render());
    expect(h.badge.mock.calls).toEqual([[1]]);
    await act(async () => { subscriptions.set(sharedPeer, new Set(['session:another-task'])); render(); });
    expect(h.badge.mock.calls).toEqual([[1]]);
    await act(async () => { subscriptions.set(sharedPeer, new Set([taskTopic])); render(); });
    expect(h.badge.mock.calls).toEqual([[1], [2]]);
    await act(async () => { subscriptions.release(sharedPeer, [taskTopic]); render(); });
    expect(h.badge.mock.calls).toEqual([[1], [2], [1]]);
    await act(async () => {
      h.link.getConnectionState.mockImplementation(deviceId => ({ status: deviceId === sharedPeer ? 'reconnecting' : 'online' }));
      h.link = { ...h.link };
      remoteSessionStore.applyRemotePush(host, SESSION_ACTIVITY_CHANNEL, { sessionId: 'local-task', phase: 'completed', attention: false });
      render();
    });
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally { await act(async () => root.unmount()); }
});

it('counts cross-computer delegated tasks and picks up V2 following when Home publishes teammate attribution', async () => {
  setMobileAuthOwner('owner', 'global');
  const root = createRoot(document.createElement('div'));
  try {
    const delegate = makeSession('delegate', {
      createdBySession: { kind: 'session', sessionId: 'source', deviceId: 'companion-host', botId: 'buddy' },
    });
    const followed = makeSession('followed');
    const other = makeSession('other-owner', {
      createdBySession: { kind: 'session', sessionId: 'other', deviceId: 'different-host', botId: 'buddy' },
    });
    await saveHomeViewPreferences({
      teammateFilter: { owner: JSON.stringify([null, null, null, 'owner']), value: [JSON.stringify(['companion-host', 'buddy'])] },
    });
    receiveHomeList('mac-studio', 'Studio', [delegate, followed, other]);
    for (const task of [delegate, followed, other]) {
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: task.id, phase: 'needs-interaction', attention: true,
      });
    }
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(1);

    const { resolveKey } = createMobileTeammateKeyResolver({
      teammates: [{
        key: 'companion-host:buddy',
        host: { deviceId: 'companion-host', deviceName: 'Buddy host' },
        item: {
          ref: { collectionId: 'teammates', kind: 'bot', id: 'buddy' },
          revision: '1',
          display: { title: 'Buddy' },
          links: [{ rel: 'following', target: { kind: 'session', sessionId: 'mac-studio::followed' } }],
        },
      }, {
        key: 'different-host:buddy',
        host: { deviceId: 'different-host', deviceName: 'Other host' },
        item: {
          ref: { collectionId: 'teammates', kind: 'bot', id: 'buddy' },
          revision: '1',
          display: { title: 'Other Buddy' },
          links: [],
        },
      }],
      cloudIds: new Set(),
      cindyIds: new Set(),
    });
    await act(async () => {
      publishHomeTaskFilterMetadata(getMobileAuthOwner(), 'home', true, {
        ownedSharedSessions: new Set(),
        teammateKey: resolveKey,
      });
    });
    expect(h.badge).toHaveBeenLastCalledWith(2);
  } finally {
    await act(async () => root.unmount());
    setMobileAuthOwner(null);
  }
});

it('ages waiting items out without store events and recomputes after returning to the foreground', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-12-17T11:00:00.000Z'));
  const root = createRoot(document.createElement('div'));
  try {
    await saveHomeViewPreferences({ lastActivityFilter: '1d' });
    const tasks = [
      makeSession('older', { lastActivityAt: '2026-12-16T11:00:01.000Z' }),
      makeSession('newer', { lastActivityAt: '2026-12-16T11:00:02.000Z' }),
    ];
    receiveHomeList('mac-studio', 'Mac Studio', tasks);
    for (const task of tasks) {
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: task.id, phase: 'needs-interaction', attention: true,
      });
    }
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect(h.badge).toHaveBeenLastCalledWith(1);

    await act(async () => {
      h.appState.currentState = 'background';
      h.stateListeners.forEach(fn => fn('background'));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(h.badge.mock.calls).toEqual([[2], [1]]);

    await act(async () => {
      h.appState.currentState = 'active';
      h.stateListeners.forEach(fn => fn('active'));
    });
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('does not fall back to unfiltered server totals when reading Home preferences fails at startup', async () => {
  h.failStorageRead = true;
  publishHomeDevices([]);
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
  const firstIdentity = 'f87c6aa1-46b7-4a4e-87df-1d9dcc5a3186';
  const secondIdentity = '1e9e3e78-8e0f-4530-ad9c-a34b14e598dd';
  h.randomUUID.mockReturnValueOnce(firstIdentity).mockReturnValueOnce(secondIdentity);
  const setIdentity = vi.fn(async (..._args: string[]) => undefined);
  const applyBadge = vi.fn(async (_summary: string) => true);
  h.native.setTaskBadgeIdentity = setIdentity;
  h.native.applyTaskBadge = applyBadge;
  receiveHomeList('mac-studio', 'Mac Studio', [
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
    expect(setIdentity).toHaveBeenLastCalledWith(`global:owner:local:${firstIdentity}`, 'local:owner');
    expect(JSON.parse(applyBadge.mock.calls.at(-1)?.[0] ?? '{}')).toMatchObject({
      accountId: 'local:owner',
      version: '1',
      waitingCount: 1,
      unreadCount: 0,
      badgeCount: 1,
      complete: true,
    });

    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    expect(setIdentity).toHaveBeenLastCalledWith(`global:owner:local:${firstIdentity}`, 'local:owner');
    expect(JSON.parse(applyBadge.mock.calls.at(-1)?.[0] ?? '{}').version).toBe('2');

    await act(async () => { await saveHomeViewPreferences({ hideAutomations: false }); });
    await act(async () => { await saveHomeViewPreferences({ hideAutomations: true }); });
    expect(setIdentity).toHaveBeenLastCalledWith(`global:owner:local:${secondIdentity}`, 'local:owner');
    expect(JSON.parse(applyBadge.mock.calls.at(-1)?.[0] ?? '{}').version).toBe('1');
  } finally {
    await act(async () => root.unmount());
  }
  expect(setIdentity).toHaveBeenLastCalledWith('', '');
});

it('collapses five rapid foregrounds into one server fetch plus one trailing refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      await act(async () => { h.stateListeners.forEach(fn => fn('active')); });
    }
    expect(h.fetch).toHaveBeenCalledTimes(2);
    await act(async () => h.received.forEach(fn => fn({ request: { content: { data: { taskActivity: summary('2', 9) } } } })));
    expect(h.badge).toHaveBeenLastCalledWith(9);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.fetch.mockResolvedValue(summary('3', 0));
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('fetches immediately again once the throttle window has elapsed', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    expect(h.fetch).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(h.fetch).toHaveBeenCalledTimes(2);
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    expect(h.fetch).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('clears the pending trailing refresh when the bridge unmounts', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    await act(async () => h.stateListeners.forEach(fn => fn('active')));
    await act(async () => root.unmount());
    expect(h.stateListeners.size).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(h.fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps local session-store unread changes immediate while the server fetch stays throttled', async () => {
  await saveHomeViewPreferences({ hideAutomations: true });
  receiveHomeList('mac-studio', 'Mac Studio', [makeSession('local-1', { deviceLinkDeviceId: 'mac-studio' })]);
  remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
    sessionId: 'local-1', phase: 'needs-interaction', attention: true,
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(1);
    expect(h.fetch).not.toHaveBeenCalled();
    await act(async () => {
      h.stateListeners.forEach(fn => fn('active'));
      remoteSessionStore.applyRemotePush('mac-studio', SESSION_ACTIVITY_CHANNEL, {
        sessionId: 'local-1', phase: 'completed', attention: false,
      });
    });
    expect(h.badge).toHaveBeenLastCalledWith(0);
    expect(h.fetch).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(h.fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('counts a waiting remote worker once when its lead task is visible', async () => {
  await saveHomeViewPreferences({ hideAutomations: true });
  publishHomeDevices([
    { deviceId: 'mac-studio', name: 'Studio', online: true },
    { deviceId: 'mac-other', name: 'Other', online: true },
  ]);
  const lead = makeSession('lead-1', { deviceLinkDeviceId: 'mac-studio', orcaRole: 'lead' });
  const worker = makeSession('worker-1', {
    deviceLinkDeviceId: 'mac-other',
    orcaRole: null,
    orcaRemoteLead: {
      leadDeviceId: 'mac-studio', leadDeviceName: 'Studio', leadSessionId: 'lead-1',
      leadTitle: 'Lead', workerLabel: 'Worker',
    },
  });
  receiveHomeList('mac-studio', 'Studio', [lead]);
  receiveHomeList('mac-other', 'Other', [worker]);
  remoteSessionStore.applyRemotePush('mac-other', SESSION_ACTIVITY_CHANNEL, {
    sessionId: worker.id, phase: 'needs-interaction', attention: true, interactionKind: 'ask_user_question',
  });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(1);
  } finally { await act(async () => root.unmount()); }
});

it('attributes a filtered-out worker question while an unread failed run keeps its lead visible', async () => {
  setMobileAuthOwner('owner', 'global');
  const root = createRoot(document.createElement('div'));
  try {
    await saveHomeViewPreferences({ hideTaskCreated: true, vendorFilter: ['codex'] });
    publishHomeDevices([
      { deviceId: 'mac-studio', name: 'Studio', online: true },
      { deviceId: 'mac-other', name: 'Other', online: true },
    ]);
    const lead = makeSession('lead', {
      orcaRole: 'lead',
      createdBySession: { kind: 'session', sessionId: 'source', deviceId: 'mac-studio' },
    });
    const worker = makeSession('worker', {
      deviceLinkDeviceId: 'mac-other', agentKind: 'pi', orcaRole: null,
      orcaRemoteLead: {
        leadDeviceId: 'mac-studio', leadDeviceName: 'Studio', leadSessionId: lead.id,
        leadTitle: 'Lead', workerLabel: 'Worker',
      },
    });
    receiveHomeList('mac-studio', 'Studio', [lead]);
    receiveHomeList('mac-other', 'Other', [worker]);
    remoteSessionStore.applyRemotePush('mac-other', SESSION_ACTIVITY_CHANNEL, {
      sessionId: worker.id, phase: 'needs-interaction', attention: true, interactionKind: 'ask_user_question',
    });
    const ownedSharedSessions = new Set<string>();
    const publish = (failed: boolean) => publishHomeTaskFilterMetadata(getMobileAuthOwner(), 'home', true, {
      ownedSharedSessions,
      scheduleIndex: failed ? new Map([[lead.id, {
        scheduleId: 'schedule', scheduleName: 'Schedule', unreadRunIds: ['run'], unreadCount: 1,
        hasUnreadFailedRun: true, running: false, latestRunAt: 1,
      }]]) : new Map(),
    });
    publish(false);
    await act(async () => root.render(createElement(TaskBadgeBridge)));
    expect(h.badge).toHaveBeenLastCalledWith(0);
    await act(async () => publish(true));
    expect(h.badge).toHaveBeenLastCalledWith(1);
    await act(async () => publish(false));
    expect(h.badge).toHaveBeenLastCalledWith(0);
  } finally {
    await act(async () => root.unmount());
    setMobileAuthOwner(null);
  }
});
