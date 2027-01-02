// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PushNotificationsBridge } from '@/notifications/PushNotificationsBridge';

const state = vi.hoisted(() => ({
  listener: null as null | ((token: { type: 'ios'; data: string }) => void),
  enabled: true,
  uploads: [] as string[],
  reads: 0,
  syncAttempts: [] as Array<string | undefined>,
  preferenceOwners: [] as string[],
  storage: new Map<string, string>(),
  failNextSync: false,
  failSyncAlways: false,
  tokenRead: undefined as { token: string } | undefined,
  readRotationEnabled: undefined as (() => Promise<boolean>) | undefined,
  failAfterNativeRead: false,
  finishNativeRead: undefined as Promise<void> | undefined,
  confirmed: false,
  nativeToken: 'initial-token',
  unregisterAttempts: 0,
  pendingUnregister: false,
  foregroundListeners: new Set<(state: string) => void>(),
  push: vi.fn(),
  respond: null as null | ((response: unknown) => void),
  lastResponse: null as unknown,
  auth: { initialized: true, isAuthenticated: true, accountGeneration: 1,
    user: { id: 'fixture-user' }, apiFetch: async () => ({}) },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => state.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { state.storage.set(key, value); },
    removeItem: async (key: string) => { state.storage.delete(key); },
  },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: state.push }),
  usePathname: () => '/', useGlobalSearchParams: () => ({}) }));
vi.mock('react-native', () => ({ AppState: { addEventListener: (_: string, listener: (state: string) => void) => {
  state.foregroundListeners.add(listener); return { remove() { state.foregroundListeners.delete(listener); } };
} } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => state.auth }));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/notifications/NotificationReconciliationBridge', () => ({ NotificationReconciliationBridge: () => null }));
vi.mock('@/notifications/ChatBackgroundBridge', () => ({ ChatBackgroundBridge: () => null }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {
  addPushTokenListener: (listener: typeof state.listener) => {
    state.listener = listener; return { remove() { state.listener = null; } };
  },
  addNotificationResponseReceivedListener: (listener: (response: unknown) => void) => {
    state.respond = listener; return { remove() { state.respond = null; } };
  },
  getLastNotificationResponseAsync: async () => state.lastResponse,
  clearLastNotificationResponseAsync: async () => { state.lastResponse = null; },
} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/notifications/notificationActionRunner', () => ({ handleNotificationActionResponse: () => false }));
vi.mock('@/notifications/pushNotifications', () => ({
  configureForegroundNotificationBehavior() {}, registerNotificationActionCategories: async () => {}, isPushSupported: () => true,
  setPushTaskBadgePreferenceOwner: (owner: string) => { state.preferenceOwners.push(owner); },
  captureActivePushTokenRead: () => state.tokenRead,
  invalidateRotatedPushRegistration: async () => {},
  readPushEnabled: async () => state.readRotationEnabled ? state.readRotationEnabled() : state.enabled,
  retryPendingUnregister: async () => {
    if (!state.pendingUnregister) return true;
    if (++state.unregisterAttempts === 1) return false;
    state.pendingUnregister = false;
    return true;
  },
  syncPushRegistration: async (opts: { skipConfirmed?: boolean; deviceToken?: { type: 'ios'; data: string }; tokenRead?: { token: string } }) => {
    state.syncAttempts.push(opts.deviceToken?.data);
    if (opts.skipConfirmed && state.confirmed) return 'registered';
    if (state.failNextSync) {
      state.confirmed = false;
      state.failNextSync = false;
      throw new Error('temporarily offline');
    }
    let token = opts.deviceToken;
    if (token && token.data === opts.tokenRead?.token) return 'skipped';
    if (token && state.confirmed && token.data === state.uploads.at(-1)) return 'registered';
    if (!token) {
      if (++state.reads > 3) throw Error('recursive native registration');
      token = { type: 'ios', data: state.nativeToken };
      state.tokenRead = { token: token.data };
      state.listener?.(token);
      state.tokenRead = undefined;
      const finishRead = state.finishNativeRead;
      state.finishNativeRead = undefined;
      if (finishRead) await finishRead;
      if (state.failAfterNativeRead) throw new Error('temporarily offline');
    }
    if (state.failSyncAlways) {
      state.confirmed = false;
      throw new Error('temporarily offline');
    }
    state.confirmed = true;
    state.uploads.push(token.data);
    return 'registered';
  },
}));

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.length = 0; state.uploads = []; state.reads = 0; state.failNextSync = false; state.enabled = true; state.confirmed = false;
  state.syncAttempts = []; state.preferenceOwners = []; state.storage.clear(); state.failSyncAlways = false;
  state.nativeToken = 'initial-token'; state.unregisterAttempts = 0; state.pendingUnregister = false;
  state.tokenRead = undefined; state.readRotationEnabled = undefined; state.failAfterNativeRead = false;
  state.finishNativeRead = undefined;
  state.push.mockClear(); state.lastResponse = null;
  vi.unstubAllGlobals();
});

it('settles native callbacks and uploads only changed event tokens without another native read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div')); roots.push(root);
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  expect(state.reads).toBe(1);
  expect(state.uploads.every(token => token === 'initial-token')).toBe(true);
  expect(state.uploads).toEqual(['initial-token']);
  const before = state.uploads.length;
  await act(async () => {
    state.listener?.({ type: 'ios', data: 'initial-token' });
    state.listener?.({ type: 'ios', data: 'rotated-token' });
    state.listener?.({ type: 'ios', data: 'rotated-token' });
  });
  expect(state.uploads.slice(before)).toEqual(['rotated-token']);
  expect(state.reads).toBe(1);
  state.enabled = false;
  await act(async () => { state.listener?.({ type: 'ios', data: 'disabled-token' }); });
  expect(state.uploads).not.toContain('disabled-token');
});

it('keeps the native read marker when the echoed callback waits on preferences past a failed registration', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  let finishRead!: (enabled: boolean) => void;
  const pendingRead = new Promise<boolean>(resolve => { finishRead = resolve; });
  state.readRotationEnabled = () => state.tokenRead ? pendingRead : Promise.resolve(true);
  state.failAfterNativeRead = true;
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  expect(state.reads).toBe(1);
  expect(state.tokenRead).toBeUndefined();
  await act(async () => { finishRead(true); });
  expect(state.uploads).toEqual([]);
  await act(async () => { state.listener?.({ type: 'ios', data: 'rotated-token' }); });
  expect(state.uploads).toEqual(['rotated-token']);
});

it('does not retry the same failed native token event', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div')); roots.push(root);
  state.failSyncAlways = true;
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  expect(state.syncAttempts).toEqual([undefined, 'initial-token']);
  await act(async () => { state.listener?.({ type: 'ios', data: 'external-token' }); });
  expect(state.syncAttempts).toEqual([undefined, 'initial-token', 'external-token']);
  for (let event = 0; event < 3; event++) {
    await act(async () => { state.listener?.({ type: 'ios', data: 'external-token' }); });
  }
  expect(state.syncAttempts).toEqual([undefined, 'initial-token', 'external-token']);
  expect(state.uploads).toEqual([]);
});

it('keeps the same registration after a profile refresh and resyncs on account switch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const auth = state.auth;
  try {
    await act(async () => { root.render(createElement(PushNotificationsBridge)); });
    const uploads = [...state.uploads];
    await act(async () => {
      state.auth = { ...auth, user: { ...auth.user } };
      root.render(createElement(PushNotificationsBridge));
    });
    expect(state.uploads).toEqual(uploads);
    await act(async () => {
      state.auth = { ...auth, accountGeneration: auth.accountGeneration + 1, user: { id: 'next-user' } };
      root.render(createElement(PushNotificationsBridge));
    });
    expect(state.reads).toBe(2);
    expect(state.uploads.length).toBeGreaterThan(uploads.length);
  } finally {
    state.auth = auth;
  }
});

it('recovers a failed initial registration on profile refresh, then stops repeating it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const auth = state.auth;
  try {
    state.failNextSync = true;
    await act(async () => { root.render(createElement(PushNotificationsBridge)); });
    expect(state.uploads).toEqual([]);
    const refreshProfile = () => act(async () => {
      state.auth = { ...auth, user: { ...auth.user } };
      root.render(createElement(PushNotificationsBridge));
    });
    await refreshProfile();
    expect(state.uploads).toContain('initial-token');
    const uploads = [...state.uploads];
    await refreshProfile();
    expect(state.uploads).toEqual(uploads);
  } finally {
    state.auth = auth;
  }
});

it.each(['unregister', 'rotation'] as const)('recovers a pending %s on foreground', async (operation) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  if (operation === 'unregister') {
    state.enabled = false;
    state.pendingUnregister = true;
  }
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  if (operation === 'rotation') {
    state.nativeToken = 'rotated-token';
    state.failNextSync = true;
    await act(async () => { state.listener?.({ type: 'ios', data: state.nativeToken }); });
    expect(state.uploads).not.toContain('rotated-token');
  }
  const foreground = () => act(async () => {
    for (const listener of state.foregroundListeners) listener('active');
  });
  await foreground();
  if (operation === 'unregister') {
    expect(state.unregisterAttempts).toBe(2);
    expect(state.uploads).toEqual([]);
  } else {
    expect(state.uploads).toContain('rotated-token');
  }
  const reads = state.reads;
  await foreground();
  expect(state.reads).toBe(reads);
});

it('finds a later offline opt-out on same-account profile recovery', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const auth = state.auth;
  try {
    await act(async () => { root.render(createElement(PushNotificationsBridge)); });
    const uploads = [...state.uploads];
    state.enabled = false;
    state.pendingUnregister = true;
    state.unregisterAttempts = 1;
    await act(async () => {
      state.auth = { ...auth, user: { ...auth.user } };
      root.render(createElement(PushNotificationsBridge));
    });
    expect(state.pendingUnregister).toBe(false);
    expect(state.uploads).toEqual(uploads);
  } finally {
    state.auth = auth;
  }
});

it('ignores early native token callbacks until the Agent-Net push scope is ready', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { installMobileAgentNetPush, publishMobileAgentNetPushScope } = await import('@/device-link/agentNetPushRegistry');
  let scope: string | null = null;
  installMobileAgentNetPush({
    selected: () => true,
    mutate: async () => {},
    clear: () => {},
    scope: () => scope,
    refreshPreferences: async () => {},
  });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  try {
    await act(async () => { root.render(createElement(PushNotificationsBridge)); });
    expect(state.uploads).toEqual([]);
    await act(async () => { state.listener?.({ type: 'ios', data: 'early-token' }); });
    expect(state.uploads).toEqual([]);
    scope = 'scope-ready';
    await act(async () => { publishMobileAgentNetPushScope(); });
    expect(state.uploads).toContain('initial-token');
  } finally {
    installMobileAgentNetPush({
      selected: () => false,
      mutate: async () => {},
      clear: () => {},
      scope: () => null,
      refreshPreferences: async () => {},
    });
  }
});

it.each(['fails', 'succeeds'] as const)('coalesces directory refreshes while the first registration %s', async outcome => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { installMobileAgentNetPush, requestMobileAgentNetPushRecovery } = await import('@/device-link/agentNetPushRegistry');
  installMobileAgentNetPush({ selected: () => true, mutate: async () => {}, clear: () => {},
    scope: () => 'scope-ready', refreshPreferences: async () => {} });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  try {
    let settleRegistration!: () => void;
    state.finishNativeRead = new Promise<void>((resolve, reject) => {
      settleRegistration = outcome === 'fails' ? () => reject(new Error('temporarily offline')) : resolve;
    });
    await act(async () => {
      root.render(createElement(PushNotificationsBridge));
    });
    expect(state.reads).toBe(1);
    expect(state.uploads).toEqual([]);
    await act(async () => {
      requestMobileAgentNetPushRecovery();
      requestMobileAgentNetPushRecovery();
      requestMobileAgentNetPushRecovery();
    });
    expect(state.reads).toBe(1);
    expect(state.uploads).toEqual([]);
    await act(async () => { settleRegistration(); });
    const expectedReads = outcome === 'fails' ? 2 : 1;
    expect(state.reads).toBe(expectedReads);
    expect(state.uploads).toEqual(['initial-token']);
    await act(async () => { requestMobileAgentNetPushRecovery(); });
    expect(state.reads).toBe(expectedReads);
  } finally {
    installMobileAgentNetPush({ selected: () => false, mutate: async () => {}, clear: () => {},
      scope: () => null, refreshPreferences: async () => {} });
  }
});

it('reconciles push registration immediately when Home filter preferences change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  expect(state.preferenceOwners.at(-1)).toContain('fixture-user');
  const attemptsBefore = state.syncAttempts.length;
  await act(async () => {
    await saveHomeViewPreferences({ hideAutomations: true });
  });
  expect(state.syncAttempts.length).toBeGreaterThan(attemptsBefore);
});

const tap = (identifier: string, path: string, date?: number) => ({
  actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
  notification: { date, request: { identifier, content: { data: { deepLink: `${path}?deviceId=computer-1` } } } },
});
const openedPaths = () => state.push.mock.calls.map(([route]) => String(route).split('?')[0]);
const mountBridge = async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div')); roots.push(root);
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
};
const receive = (response: unknown) => act(async () => { state.respond!(response); });
const returnToForeground = () => act(async () => {
  for (const listener of [...state.foregroundListeners]) listener('active');
});

it.each([
  ['task', '/sessions/task-1'],
  ['group chat', '/companions/groups/group-1'],
])('opens the %s again for a later notification that reuses the identifier', async (name, path) => {
  await mountBridge();
  await receive(tap(`later ${name}`, path, 1_000));
  await receive(tap(`later ${name}`, path, 2_000));
  expect(openedPaths()).toEqual([path, path]);
  expect(new Set(state.push.mock.calls.map(([route]) => route)).size).toBe(2);
});

it('navigates once for one response read at cold start, by the listener and on return to the foreground', async () => {
  const response = tap('one response', '/sessions/task-2', 3_000);
  state.lastResponse = structuredClone(response);
  await mountBridge();
  expect(openedPaths()).toEqual(['/sessions/task-2']);
  await receive(structuredClone(response));
  state.lastResponse = structuredClone(response);
  await returnToForeground();
  expect(openedPaths()).toEqual(['/sessions/task-2']);
});

it.each([undefined, 0])('keeps identifier-only deduplication when the delivery time is %s', async (date) => {
  await mountBridge();
  await receive(tap(`untimed ${date}`, '/sessions/task-3', date));
  await receive(tap(`untimed ${date}`, '/sessions/task-3', date));
  expect(openedPaths()).toEqual(['/sessions/task-3']);
});

it.each(['cold start', 'foreground', 'background'])('opens the topic itself when its notification is tapped (%s)', async entry => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.push.mockClear();
  const query = new URLSearchParams({ deviceId: 'mac', resourceCollectionId: 'teammates', resourceId: 'bot', resourceKind: 'bot',
    resourceThreadRootSessionId: 'chat', resourceThreadRootClientId: 'root' });
  const response = { notification: { request: { identifier: `topic ${entry}`, content: { data: { deepLink: `/sessions/topic?${query}` } } } } };
  state.lastResponse = entry === 'foreground' ? null : response;
  const root = createRoot(document.createElement('div')); roots.push(root);
  if (entry === 'background') state.lastResponse = null;
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  if (entry === 'foreground') await act(async () => { state.respond?.(response); });
  if (entry === 'background') {
    state.lastResponse = response;
    await act(async () => { state.foregroundListeners.forEach(listener => listener('active')); });
  }
  state.lastResponse = null;
  expect(state.push).toHaveBeenCalledOnce();
  const [pathname, search] = String(state.push.mock.calls[0][0]).split('?');
  expect(pathname).toBe('/sessions/topic');
  expect(Object.fromEntries(new URLSearchParams(search))).toEqual({ ...Object.fromEntries(query), notificationResponse: `id:topic ${entry}` });
});
