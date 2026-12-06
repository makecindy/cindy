// @vitest-environment jsdom
// Unit regression: iOS reports the current token on every token read. Mounting
// the real bridge must settle, and a real rotation must still upload its token.
// Realm tests cover HTTP/signing; this fixture covers the missing event wiring.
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
  auth: { initialized: true, isAuthenticated: true, accountGeneration: 1,
    user: { id: 'fixture-user' }, apiFetch: async () => ({}) },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }),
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
  addNotificationResponseReceivedListener: () => ({ remove() {} }),
  getLastNotificationResponseAsync: async () => null,
} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/notifications/notificationActionRunner', () => ({ handleNotificationActionResponse: () => false }));
vi.mock('@/notifications/pushNotifications', () => ({
  configureForegroundNotificationBehavior() {}, registerNotificationActionCategories: async () => {}, isPushSupported: () => true,
  captureActivePushTokenRead: () => state.tokenRead,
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
  state.syncAttempts = []; state.failSyncAlways = false;
  state.nativeToken = 'initial-token'; state.unregisterAttempts = 0; state.pendingUnregister = false;
  state.tokenRead = undefined; state.readRotationEnabled = undefined; state.failAfterNativeRead = false;
  state.finishNativeRead = undefined;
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

// Unit regression: iOS reports the current token on every native read. A failed
// registration must keep its dedupe marker so repeated reads of the same token
// do not each start another network request. Foreground/profile recovery still
// retries through reconcile(), and a rotated token carries a new value.
it('does not retry the same failed native token event', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div')); roots.push(root);
  state.failSyncAlways = true;
  await act(async () => { root.render(createElement(PushNotificationsBridge)); });
  expect(state.syncAttempts).toEqual([undefined, 'initial-token']);
  // A new token bypasses the echo fence and reaches the failing registration
  // inside the token listener, which is the path that must keep its marker.
  await act(async () => { state.listener?.({ type: 'ios', data: 'external-token' }); });
  expect(state.syncAttempts).toEqual([undefined, 'initial-token', 'external-token']);
  for (let event = 0; event < 3; event++) {
    await act(async () => { state.listener?.({ type: 'ios', data: 'external-token' }); });
  }
  expect(state.syncAttempts).toEqual([undefined, 'initial-token', 'external-token']);
  expect(state.uploads).toEqual([]);
});

// Unit regression: refreshing the same signed-in profile must not re-upload
// its push token. The native-event test above does not rerender the auth context.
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

// A cached session can render offline and recover without changing its account ID.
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

// Cached sessions must repair both a failed opt-out and a failed token rotation
// on foreground, even if iOS never emits another token event.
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

// Settings can queue an opt-out after startup has already succeeded.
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

// Regression: when Agent-Net push is selected but its trust scope has not booted yet,
// native token-listener events must wait instead of firing a doomed AGENT_NET_NOT_READY upload.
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
