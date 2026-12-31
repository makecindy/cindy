// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { certificatePayload, type DeviceView } from '@cindy/agent-net-protocol';
import { toBase64Url, utf8 } from '@cindy/agent-net/portable';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { PreparedMobileAgentNetIdentity } from '@/device-link/agentNetIdentity';
import { clearMobileAgentNetNotificationDelivery, clearMobileAgentNetNotifications, mobileAgentNetNotificationScope,
  mutateMobileAgentNetNotificationRegistration, refreshMobileAgentNetNotificationPreferences,
  updateMobileAgentNetNotificationTrust } from '@/device-link/agentNetNotifications';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { installMobileAgentNetPush } from '@/device-link/agentNetPushRegistry';
import { mobileRelayAuthCrypto as crypto } from '@/device-link/relayAuthCrypto';
import nativeNotifications from '@/notifications/nativeNotifications';
import { PushNotificationsBridge } from '@/notifications/PushNotificationsBridge';
import { enablePushNotifications, noteAutomaticPushRegistrationFailure, shouldDeferAutomaticPushRegistration, syncPushRegistration,
  unregisterPushTokenBestEffort, writePushEnabled } from '@/notifications/pushNotifications';

const state = vi.hoisted(() => ({
  platform: 'android',
  storage: new Map<string, string>(),
  token: 'first-token',
  reportedToken: null as null | string,
  readsNotify: 'after' as 'after' | 'before' | 'never',
  reads: 0,
  statusWrites: 0,
  readFails: false,
  settingsError: null as null | string,
  readGate: null as null | Promise<void>,
  pendingRead: null as null | Promise<string>,
  permissionGate: null as null | Promise<void>,
  chatGate: null as null | Promise<void>,
  reached: [] as string[],
  appStateListeners: new Set<(next: string) => void>(),
  tokenListener: null as null | ((token: { type: string; data: string }) => void),
  chatRequests: [] as string[],
  auth: { initialized: true, isAuthenticated: true, accountGeneration: 1, user: { id: 'fixture-user' },
    apiFetch: async (path: string) => { state.chatRequests.push(path); await state.chatGate; return { deliveryConfigured: true }; } },
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return state.platform; } },
  AppState: { currentState: 'active', addEventListener: (_event: string, listener: (next: string) => void) => {
    state.appStateListeners.add(listener); return { remove() { state.appStateListeners.delete(listener); } };
  } },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => state.storage.get(key) ?? null,
  setItem: async (key: string, value: string) => {
    if (key === 'cindy.push.lastRegistration') state.statusWrites += 1;
    state.storage.set(key, value);
  },
  removeItem: async (key: string) => { state.storage.delete(key); },
} }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: {
  beginNotificationScope: () => 'ticket', configureNotifications: async () => { if (state.settingsError) throw new Error(state.settingsError); },
} }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push() {} }), usePathname: () => '/', useGlobalSearchParams: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('@/config/env', () => ({ AUTH_REGION: 'global', BUILD_AUTH_REGION: 'global', getActiveMobileSessionRealm: () => 'global',
  loadMobileEndpointsForRealm: async () => ({}), setDeviceLinkApiBaseOverride() {},
  getMobileEndpointForRealm: (_realm: string, name: string) => `https://${name}.example.test` }));
vi.mock('@/config/devServerEnvironment', () => ({ getDevServerEnvironment: () => 'release' }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => state.auth }));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/device-link/agentNetPreferences', () => {
  const preferences = { onlyEncrypted: false, generation: 1 };
  return { getMobileAgentNetPreferences: () => preferences, useMobileAgentNetPreferences: () => preferences };
});
vi.mock('@/session/useHomeMode', () => ({ homeNavigationOwner: () => 'fixture-owner' }));
vi.mock('@/notifications/NotificationReconciliationBridge', () => ({ NotificationReconciliationBridge: () => null }));
vi.mock('@/notifications/ChatBackgroundBridge', () => ({ ChatBackgroundBridge: () => null }));
vi.mock('@/notifications/notificationActionRunner', () => ({ handleNotificationActionResponse: () => false }));
vi.mock('@/notifications/notificationBadge', () => ({ clearNotificationBadge: async () => {}, isNotificationRouteVisible: () => false }));
vi.mock('@/notifications/nativeTaskBadge', () => ({ supportsTaskBadgePush: () => false }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => 'production' }));
const sdk = vi.hoisted(() => {
  const readNative = async () => {
    state.reads += 1;
    if (state.readFails) throw new Error('opaque-native-failure-detail');
    const data = state.token;
    const notify = () => state.tokenListener?.({ type: state.platform, data: state.reportedToken ?? data });
    if (state.readsNotify === 'before') notify();
    if (state.readGate) { state.reached.push('read'); await state.readGate; }
    // real-wait: beforeEach installs fake timers, and the native module notifies listeners only after resolving the read.
    if (state.readsNotify === 'after') setTimeout(notify, 0);
    return data;
  };
  return {
    getPermissionsAsync: async () => {
      if (state.permissionGate) { state.reached.push('permission'); await state.permissionGate; }
      return { status: 'granted', canAskAgain: true };
    },
    getDevicePushTokenAsync: async () => {
      state.pendingRead ??= readNative().finally(() => { state.pendingRead = null; });
      return { type: state.platform, data: await state.pendingRead };
    },
    addPushTokenListener: (listener: typeof state.tokenListener) => { state.tokenListener = listener; return { remove() { state.tokenListener = null; } }; },
    addNotificationResponseReceivedListener: () => ({ remove() {} }),
    getLastNotificationResponseAsync: async () => null,
    setNotificationHandler() {}, setNotificationCategoryAsync: async () => {}, setNotificationChannelAsync: async () => null,
    AndroidImportance: { HIGH: 4 }, AndroidNotificationVisibility: { PRIVATE: 0 },
  };
});
vi.mock('expo-notifications', () => sdk);
vi.mock('@/notifications/nativeNotifications', async () => {
  const android = (await import('@/notifications/nativeNotifications.android')).default;
  return { default: new Proxy(android, { get: (_target, name) => Reflect.get(state.platform === 'android' ? android : sdk, name) }) };
});

const MINUTE = 60_000, ROUND_TRIP_MS = 5_000;
const rootSeed = new Uint8Array(32).fill(21), signerSeed = new Uint8Array(32).fill(22);
const rootPublicKey = toBase64Url(crypto.ed25519PublicKey(rootSeed));
const roots: Root[] = [], timers: Array<ReturnType<typeof setInterval>> = [];

function relay(base: string) {
  const plain = { v: 2 as const, networkId: 'private:echo', subject: 'owner', deviceId: 'phone',
    signingKey: toBase64Url(crypto.ed25519PublicKey(signerSeed)), transportKey: toBase64Url(new Uint8Array(32).fill(23)),
    role: 'member' as const, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 86_400_000, serial: 'serial-phone' };
  const phone: DeviceView = { certificate: { ...plain, signature: toBase64Url(crypto.ed25519Sign(rootSeed, utf8(certificatePayload(plain)))) },
    name: 'phone', online: true, capabilities: [], remoteControlEnabled: false };
  let connection = 0, guard: (() => void) | null = null;
  const value = { deliveryConfigured: false, offline: false, attempts: [] as string[], registrations: [] as string[],
    announce: () => { if (guard) updateMobileAgentNetNotificationTrust(identity, [phone], guard); },
    disconnect: () => { connection += 1; guard = null; },
    connect: () => {
      const current = connection += 1;
      guard = () => { if (current !== connection) throw new Error('AGENT_NET_OWNER_CHANGED'); };
      value.announce();
    } };
  const identity = {
    api: { base, rootPublicKey, certificate: phone.certificate, identity: { deviceId: 'phone' },
      request: async (method: string, path: string, body?: { token: string }) => {
        const { deliveryConfigured, offline } = value;
        if (method === 'PUT' && path === '/push-token') value.attempts.push(body!.token);
        // real-wait: beforeEach installs fake timers, so this round trip only advances the test clock.
        return new Promise((resolve, reject) => setTimeout(() => {
          if (offline) { reject(new Error('NETWORK_ERROR')); return; }
          if (method === 'PUT' && path === '/push-token') value.registrations.push(body!.token);
          value.announce();
          resolve({ deliveryConfigured, notificationKeys: true });
        }, ROUND_TRIP_MS));
      } },
    signer: { sign: async () => 'signature', command: async () => ({ secret: 'secret', encryptionKey: 'encryption-key' }) },
  } as unknown as PreparedMobileAgentNetIdentity;
  return value;
}
function gate(name: 'readGate' | 'permissionGate' | 'chatGate') {
  let release!: () => void;
  state[name] = new Promise<void>(resolve => { release = () => { state[name] = null; resolve(); }; });
  return release;
}
async function open(value: ReturnType<typeof relay>, directoryInterval?: number) {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => { root.render(createElement(PushNotificationsBridge)); value.connect(); });
  await vi.dynamicImportSettled();
  if (directoryInterval) timers.push(setInterval(value.announce, directoryInterval));
}
const tick = (run: () => void) => act(async () => { run(); await vi.advanceTimersByTimeAsync(0); });
const report = (token: string) => tick(() => { state.tokenListener!({ type: state.platform, data: token }); });
const rotate = (token: string) => { state.token = token; return report(token); };
const pass = (duration: number) => act(async () => { await vi.advanceTimersByTimeAsync(duration); });

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  state.platform = 'android'; state.token = 'first-token'; state.storage.clear(); state.chatRequests = [];
  Object.assign(state, { reportedToken: null, readsNotify: 'after', reads: 0, statusWrites: 0, readFails: false, settingsError: null,
    readGate: null, pendingRead: null, permissionGate: null, chatGate: null, reached: [] });
  setMobileAuthOwner('fixture-user', 'global');
  await unregisterPushTokenBestEffort(null, 'global');
  await writePushEnabled(true);
  await Promise.all([import('@/notifications/pushNotifications'), import('@/notifications/nativeTaskBadge')]);
  installMobileAgentNetPush({ selected: () => true, clear: clearMobileAgentNetNotificationDelivery,
    refreshPreferences: refreshMobileAgentNetNotificationPreferences, scope: mobileAgentNetNotificationScope,
    mutate: mutateMobileAgentNetNotificationRegistration });
});
afterEach(async () => {
  for (const timer of timers.splice(0)) clearInterval(timer);
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  await pass(2 * ROUND_TRIP_MS);
  clearMobileAgentNetNotifications();
  installMobileAgentNetPush({ selected: () => false, clear() {}, refreshPreferences: async () => {}, scope: () => null, mutate: async () => {} });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['android', 'ios'])('bounds %s registrations for an hour when every registration echoes a directory update', async platform => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  await open(value, MINUTE);
  await pass(60 * MINUTE);
  expect(value.registrations).toEqual(Array(4).fill('first-token'));
});

it.each(['android', 'ios'])('does not add %s registrations when the relay reconnects every minute', async platform => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE / 2);
  timers.push(setInterval(() => { value.disconnect(); value.connect(); }, MINUTE));
  await pass(60 * MINUTE);
  expect(value.registrations).toEqual(Array(4).fill('first-token'));
});

it.each(['android', 'ios'])('stops on %s when reads keep returning a token that callbacks contradict', async platform => {
  state.platform = platform;
  state.reportedToken = 'second-token';
  const value = relay('https://relay-a.example.test');
  await open(value, MINUTE);
  await pass(60 * MINUTE);
  expect(value.registrations.length).toBeGreaterThanOrEqual(4);
  expect(value.registrations.length).toBeLessThanOrEqual(8);
});

it.each(['android', 'ios'])('registers a rotated %s token once during the cooldown', async platform => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token']);
  await rotate('second-token');
  await pass(ROUND_TRIP_MS);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  await rotate('second-token');
  await tick(value.announce);
  await expect(syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never,
    deviceToken: { type: platform, data: 'second-token' } as never })).resolves.toBe('skipped');
  await pass(MINUTE);
  expect(value.registrations).toHaveLength(2);
});

it('registers a token that rotates while the previous one is still being refused', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(ROUND_TRIP_MS / 2);
  expect(value.attempts).toEqual(['first-token']);
  await rotate('second-token');
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it('registers a token that rotated while the relay was disconnected', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  await tick(value.disconnect);
  await rotate('second-token');
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token']);
  await tick(value.connect);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

for (const platform of ['android', 'ios']) {
  it.each(['after', 'before', 'never'])(`uploads a rotated ${platform} token after a reconnect when the previous token was registered (reads notify listeners: %s)`, async readsNotify => {
    Object.assign(state, { platform, readsNotify });
    const value = relay('https://relay-a.example.test');
    value.deliveryConfigured = true;
    await open(value);
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token']);
    await tick(value.disconnect);
    await rotate('second-token');
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token']);
    await tick(value.connect);
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token', 'second-token']);
    timers.push(setInterval(value.announce, MINUTE));
    await pass(60 * MINUTE);
    expect(value.registrations).toEqual(['first-token', 'second-token']);
  });

  it(`uploads the ${platform} token that rotates offline while the previous registration is still finishing`, async () => {
    Object.assign(state, { platform, readsNotify: 'never' });
    const release = gate('chatGate');
    const value = relay('https://relay-a.example.test');
    value.deliveryConfigured = true;
    await open(value);
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token']);
    expect(state.chatRequests).toEqual(['/v1/push-token']);
    await tick(value.disconnect);
    await rotate('second-token');
    await tick(release);
    await tick(value.connect);
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token', 'second-token']);
  });

  it.each(['first-token', ' first-token '])(`does not add ${platform} registrations when a registered token is reported again as "%s" on every disconnect`, async reported => {
    Object.assign(state, { platform, readsNotify: 'never' });
    const value = relay('https://relay-a.example.test');
    value.deliveryConfigured = true;
    await open(value);
    await pass(MINUTE);
    const reads = state.reads;
    for (let round = 0; round < 60; round++) {
      await tick(value.disconnect);
      await report(reported);
      await tick(value.connect);
      await pass(MINUTE);
    }
    expect(value.registrations).toEqual(['first-token']);
    expect(state.reads).toBe(reads);
  });
}

it.each([
  ['while the previous token is still being registered', 1_000, 0],
  ['after both tokens are registered', MINUTE, MINUTE],
] as const)('keeps a rotated token when the read of the previous one is echoed late, %s', async (_name, beforeRotation, beforeEcho) => {
  state.readsNotify = 'never';
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(beforeRotation);
  state.readsNotify = 'after';
  await rotate('second-token');
  await pass(beforeEcho);
  await report('first-token');
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  expect(state.reads).toBe(3);
});

it.each(['fails', 'is blank'])('registers the rotated token it was told about when reading it back %s', async outcome => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  state.readsNotify = 'never';
  if (outcome === 'fails') state.readFails = true;
  else state.token = '   ';
  await report('second-token');
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it('registers a rotated token when a read that started before the rotation is still in flight', async () => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  const release = gate('readGate');
  const earlier = nativeNotifications.getDevicePushTokenAsync();
  await pass(0);
  expect(state.reached).toEqual(['read']);
  await rotate('second-token');
  await pass(1_000);
  await tick(release);
  await expect(earlier).resolves.toMatchObject({ data: 'first-token' });
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  timers.push(setInterval(value.announce, MINUTE));
  await pass(60 * MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it.each(['the read itself', 'an earlier read'])('registers the token it was told about after eight seconds when %s hangs', async hanging => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  const release = gate('readGate');
  const earlier = hanging === 'an earlier read' ? nativeNotifications.getDevicePushTokenAsync().catch(() => undefined) : undefined;
  await pass(0);
  await rotate('second-token');
  await pass(7_900);
  expect(value.attempts).toEqual(['first-token']);
  await pass(200);
  expect(value.attempts).toEqual(['first-token', 'second-token']);
  await pass(ROUND_TRIP_MS);
  const { reads } = state;
  await tick(release);
  await earlier;
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  expect(state.reads - reads).toBeLessThanOrEqual(1);
});

it.each([
  ['the token rotated offline', async (value: ReturnType<typeof relay>) => {
    await tick(value.disconnect);
    await rotate('second-token');
    state.readFails = true;
    await tick(value.connect);
    await pass(MINUTE);
    state.readFails = false;
  }],
  ['the last registration failed', async (value: ReturnType<typeof relay>) => {
    value.offline = true;
    await rotate('second-token');
    await pass(MINUTE);
    value.offline = false;
  }],
  ['notifications were turned off and on', async (value: ReturnType<typeof relay>) => {
    await writePushEnabled(false);
    const disabled = syncPushRegistration({ enabled: false, apiFetch: state.auth.apiFetch as never });
    await pass(MINUTE);
    await disabled;
    state.token = 'second-token';
    value.offline = true;
    const enabled = enablePushNotifications({ apiFetch: state.auth.apiFetch as never, onEnabled() {} });
    await pass(MINUTE);
    await enabled;
    value.offline = false;
  }],
  ['the account changed', async (value: ReturnType<typeof relay>) => {
    await tick(value.disconnect);
    setMobileAuthOwner('other-user', 'global');
    state.token = 'second-token';
    value.offline = true;
    await tick(value.connect);
    await pass(MINUTE);
    value.offline = false;
  }],
] as const)('registers the current token when the previous one is echoed late after %s', async (_name, change) => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  await change(value);
  const { reads } = state;
  await report('first-token');
  await pass(MINUTE);
  timers.push(setInterval(value.announce, MINUTE));
  await pass(60 * MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  expect(state.reads - reads).toBeLessThanOrEqual(2);
});

it('reports a rotated token that could not be read back once until a read succeeds', async () => {
  const logs: unknown[] = [];
  setMobileDebugSink((level, _scope, args) => {
    if ((args[1] as { stage?: string } | undefined)?.stage === 'unverified') logs.push([level, args[1]]);
  });
  const failure = ['warn', { stage: 'unverified', failedAt: 'device-token' }];
  try {
    const value = relay('https://relay-a.example.test');
    value.deliveryConfigured = true;
    await open(value);
    await pass(MINUTE);
    state.readFails = true;
    await rotate('second-token');
    await pass(MINUTE);
    await rotate('third-token');
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token', 'second-token', 'third-token']);
    expect(logs).toEqual([failure]);
    state.readFails = false;
    await rotate('fourth-token');
    await pass(MINUTE);
    expect(logs).toEqual([failure]);
    const release = gate('readGate');
    await rotate('fifth-token');
    await pass(MINUTE);
    expect(logs).toEqual([failure, failure]);
    await tick(release);
  } finally { setMobileDebugSink(undefined); }
});

it('stops reading after a late echo while registrations keep failing', async () => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  value.offline = true;
  await rotate('second-token');
  await pass(MINUTE);
  const { reads } = state, { length } = value.attempts;
  await report('first-token');
  await pass(60 * MINUTE);
  expect(value.attempts.slice(length)).toEqual(['second-token', 'second-token']);
  expect(state.reads - reads).toBe(2);
});

it.each([['android', 1], ['ios', 0]] as const)('reads the %s token %i more times when it rotates', async (platform, extra) => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  const { reads } = state;
  await report(' first-token ');
  await pass(MINUTE);
  expect(state.reads).toBe(reads);
  await rotate('second-token');
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
  expect(state.reads - reads).toBe(extra);
});

it('does not register a rotated token when notifications are turned off while it is read back', async () => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  const release = gate('readGate');
  await rotate('second-token');
  expect(state.reached).toEqual(['read']);
  state.storage.set('cindy.push.enabled', '0');
  await tick(release);
  await pass(MINUTE);
  expect(value.attempts).toEqual(['first-token']);
});

it('does not treat another token as confirmed when a queued registration may skip confirmed ones', async () => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  Object.assign(state, { token: 'second-token', readsNotify: 'never' });
  const queued = syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true,
    deviceToken: { type: 'android', data: 'second-token' } as never });
  await pass(MINUTE);
  await expect(queued).resolves.toBe('registered');
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it('reports a notification settings failure once until it changes or recovers', async () => {
  const logs: unknown[] = [];
  setMobileDebugSink((level, _scope, args) => {
    if ((args[1] as { failedAt?: string } | undefined)?.failedAt === 'notification-settings') logs.push([level, args[1]]);
  });
  const failure = (code?: string) => ['warn', { stage: 'failed', failedAt: 'notification-settings', ...(code ? { code } : {}) }];
  const locked = 'AGENT_NET_NOTIFICATION_KEYCHAIN_FAILED:ADD:-25308', store = 'AGENT_NET_NOTIFICATION_STORE_FAILED';
  try {
    const value = relay('https://relay-a.example.test');
    value.deliveryConfigured = true;
    await open(value, MINUTE);
    await pass(MINUTE);
    state.settingsError = locked;
    await pass(120 * MINUTE);
    expect(logs).toEqual([failure(locked)]);
    state.settingsError = store;
    await pass(5 * MINUTE);
    state.settingsError = 'opaque-native-failure-detail';
    await pass(5 * MINUTE);
    expect(logs).toEqual([failure(locked), failure(store), failure()]);
    state.settingsError = null;
    await pass(5 * MINUTE);
    state.settingsError = locked;
    await pass(120 * MINUTE);
    expect(logs).toEqual([failure(locked), failure(store), failure(), failure(locked)]);
    expect(value.registrations).toEqual(['first-token']);
  } finally { setMobileDebugSink(undefined); }
});

it('registers a token that rotated between reading and sending the previous one', async () => {
  const release = gate('readGate');
  const value = relay('https://relay-a.example.test');
  await open(value);
  await tick(value.disconnect);
  await rotate('second-token');
  await tick(value.connect);
  await tick(release);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it.each(['android', 'ios'])('retries a rotated %s token on the next directory update after a network failure', async platform => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  state.token = 'second-token';
  value.offline = true;
  await tick(value.announce);
  await pass(MINUTE);
  expect(value.attempts.slice(1)).toContain('second-token');
  expect(value.attempts.slice(1)).not.toContain('first-token');
  expect(value.attempts.length).toBeLessThanOrEqual(3);
  value.offline = false;
  await tick(value.announce);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it('keeps an old token callback from displacing a rotated token that could not be sent', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  value.offline = true;
  await rotate('second-token');
  await pass(MINUTE);
  expect(value.attempts).toEqual(['first-token', 'second-token']);
  state.reportedToken = 'first-token';
  await tick(() => { void syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never }); });
  await pass(MINUTE);
  expect(value.attempts).toEqual(['first-token', 'second-token', 'second-token', 'second-token']);
  value.offline = false;
  await tick(value.announce);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
});

it.each(['android', 'ios'])('registers a rotated %s token seen by a directory update while a manual retry succeeds', async platform => {
  state.platform = platform;
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  value.deliveryConfigured = true;
  await tick(() => { void syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never }); });
  await pass(ROUND_TRIP_MS / 2);
  expect(value.attempts).toEqual(['first-token', 'first-token']);
  state.token = 'second-token';
  await tick(value.announce);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'first-token', 'second-token']);
});

for (const platform of ['android', 'ios']) {
  it.each(['first-token', 'second-token'])(`checks the ${platform} cooldown again before sending when the relay reconnects mid-registration with %s`, async token => {
    state.platform = platform;
    const value = relay('https://relay-a.example.test');
    await open(value);
    await pass(MINUTE);
    state.token = token;
    const expected = token === 'first-token' ? ['first-token'] : ['first-token', 'second-token'];

    const releaseRead = gate('readGate');
    let releasePermission = gate('permissionGate');
    await tick(() => { for (const listener of state.appStateListeners) listener('active'); });
    expect(state.reached).toEqual(['read']);
    await tick(value.disconnect);
    await tick(releaseRead);
    expect(state.reached).toEqual(['read', 'permission']);
    await tick(value.connect);
    await tick(releasePermission);
    await pass(MINUTE);
    expect(value.registrations).toEqual(expected);

    await tick(value.disconnect);
    releasePermission = gate('permissionGate');
    await tick(() => { void syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true }).catch(() => undefined); });
    expect(state.reached).toEqual(['read', 'permission', 'permission']);
    await tick(value.connect);
    await tick(releasePermission);
    await pass(MINUTE);
    expect(value.registrations).toEqual(expected);
  });
}

it('registers push and chat within one cooldown after the relay gains push delivery', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value, MINUTE);
  await pass(MINUTE);
  value.deliveryConfigured = true;
  await pass(16 * MINUTE);
  expect(value.registrations).toHaveLength(2);
  expect(state.chatRequests).toEqual(['/v1/push-token']);
  await pass(60 * MINUTE);
  expect(value.registrations).toHaveLength(2);
});

it('reports a failing token read once while registration is deferred', async () => {
  const logs: unknown[][] = [];
  setMobileDebugSink((_level, _scope, args) => logs.push(args));
  try {
    const value = relay('https://relay-a.example.test');
    await open(value);
    await pass(MINUTE);
    state.readFails = true;
    await tick(value.announce);
    await tick(value.announce);
    const deferred = () => logs.filter(args => (args[1] as { stage?: string } | undefined)?.stage === 'deferred');
    expect(deferred()).toEqual([['push registration', { stage: 'deferred', failedAt: 'device-token' }]]);
    state.readFails = false;
    await rotate('second-token');
    await pass(MINUTE);
    expect(value.registrations).toEqual(['first-token', 'second-token']);
  } finally { setMobileDebugSink(undefined); }
});

it('lets the user retry during the cooldown', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  value.deliveryConfigured = true;
  await act(async () => {
    const enabled = enablePushNotifications({ apiFetch: state.auth.apiFetch as never, onEnabled() {} });
    await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
    await expect(enabled).resolves.toBe('registered');
  });
  expect(value.registrations).toHaveLength(2);
});

it.each(['relay', 'account'])('does not carry the cooldown over to another %s', async change => {
  const first = relay('https://relay-a.example.test');
  await open(first);
  await pass(MINUTE);
  expect(first.registrations).toHaveLength(1);
  if (change === 'account') setMobileAuthOwner('other-user', 'global');
  const next = relay(change === 'relay' ? 'https://relay-b.example.test' : 'https://relay-a.example.test');
  next.deliveryConfigured = true;
  await tick(next.connect);
  await pass(MINUTE);
  expect(next.registrations).toEqual(['first-token']);
});

it.each(['android', 'ios'])('keeps the %s cooldown of one relay after registering with another', async platform => {
  state.platform = platform;
  const first = relay('https://relay-a.example.test'), second = relay('https://relay-b.example.test');
  second.deliveryConfigured = true;
  await open(first);
  await pass(MINUTE);
  expect(first.registrations).toEqual(['first-token']);
  await tick(first.disconnect);
  await tick(second.connect);
  await pass(MINUTE);
  expect(second.registrations).toEqual(['first-token']);
  await tick(second.disconnect);
  await tick(first.connect);
  await tick(first.announce);
  await pass(MINUTE);
  expect(first.registrations).toEqual(['first-token']);
  await pass(15 * MINUTE);
  await tick(first.announce);
  await pass(MINUTE);
  expect(first.registrations).toEqual(['first-token', 'first-token']);
});

const refuse = (token: string) => noteAutomaticPushRegistrationFailure(
  new Error('NOTIFICATION_PROVIDER_NOT_CONFIGURED'), token, mobileAgentNetNotificationScope());

it('drops a queued automatic registration of the previous account before reading the token or saving status', async () => {
  const value = relay('https://relay-a.example.test');
  value.deliveryConfigured = true;
  await open(value);
  await pass(MINUTE);
  const release = gate('permissionGate');
  await tick(() => { void syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never }); });
  expect(state.reached).toEqual(['permission']);
  const queued = syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true });
  setMobileAuthOwner('other-user', 'global');
  refuse('first-token');
  const { reads, statusWrites } = state;
  await tick(release);
  await expect(queued).resolves.toBe('skipped');
  expect(state.reads).toBe(reads);
  expect(state.statusWrites).toBe(statusWrites + 1);
});

it('saves no status when the account changes while an automatic registration reads the token', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  const release = gate('readGate');
  Object.assign(state, { token: 'second-token', readsNotify: 'never' });
  const queued = syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true });
  await pass(0);
  expect(state.reached).toEqual(['read']);
  const { statusWrites } = state;
  setMobileAuthOwner('other-user', 'global');
  await tick(release);
  await expect(queued).resolves.toBe('skipped');
  expect(state.statusWrites).toBe(statusWrites);
});

it('defers a blank token during the cooldown', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  const { statusWrites } = state;
  state.token = '   ';
  await expect(shouldDeferAutomaticPushRegistration()).resolves.toBe(true);
  await expect(syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true })).resolves.toBe('skipped');
  expect(state.statusWrites).toBe(statusWrites);
  expect(value.attempts).toEqual(['first-token']);
});

it.each(['signing out', 'turning notifications off', 'signing out during the read'])('reports a failing token read again after %s', async change => {
  const logs: unknown[][] = [];
  setMobileDebugSink((_level, _scope, args) => logs.push(args));
  const deferred = () => logs.filter(args => (args[1] as { stage?: string } | undefined)?.stage === 'deferred').length;
  try {
    refuse('first-token');
    state.readFails = true;
    await shouldDeferAutomaticPushRegistration();
    await shouldDeferAutomaticPushRegistration();
    expect(deferred()).toBe(1);
    if (change === 'turning notifications off') {
      await syncPushRegistration({ enabled: false, apiFetch: state.auth.apiFetch as never });
    } else {
      const reading = change === 'signing out during the read' ? shouldDeferAutomaticPushRegistration() : undefined;
      await unregisterPushTokenBestEffort(null, 'global');
      await reading;
    }
    refuse('first-token');
    await shouldDeferAutomaticPushRegistration();
    expect(deferred()).toBe(2);
  } finally { setMobileDebugSink(undefined); }
});

it('registers Device Link and chat at once after Agent-Net is turned off during the cooldown', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  clearMobileAgentNetNotifications();
  installMobileAgentNetPush({ selected: () => false, clear() {}, refreshPreferences: async () => {}, scope: () => null, mutate: async () => {} });
  await expect(syncPushRegistration({ enabled: true, apiFetch: state.auth.apiFetch as never, skipConfirmed: true })).resolves.toBe('registered');
  expect(state.chatRequests).toEqual(['/api/device-link/push-token', '/v1/push-token']);
});
