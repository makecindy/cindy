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
import { installMobileAgentNetPush, noteMobileAgentNetRelayConnected } from '@/device-link/agentNetPushRegistry';
import { mobileRelayAuthCrypto as crypto } from '@/device-link/relayAuthCrypto';
import { PushNotificationsBridge } from '@/notifications/PushNotificationsBridge';
import { enablePushNotifications, syncPushRegistration, unregisterPushTokenBestEffort, writePushEnabled } from '@/notifications/pushNotifications';

const state = vi.hoisted(() => ({
  platform: 'android',
  storage: new Map<string, string>(),
  token: 'first-token',
  tokenListener: null as null | ((token: { type: string; data: string }) => void),
  chatRequests: [] as string[],
  auth: { initialized: true, isAuthenticated: true, accountGeneration: 1, user: { id: 'fixture-user' },
    apiFetch: async (path: string) => { state.chatRequests.push(path); return { deliveryConfigured: true }; } },
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return state.platform; } },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => state.storage.get(key) ?? null,
  setItem: async (key: string, value: string) => { state.storage.set(key, value); },
  removeItem: async (key: string) => { state.storage.delete(key); },
} }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: {
  beginNotificationScope: () => 'ticket', configureNotifications: async () => {},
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
vi.mock('@/notifications/nativeNotifications', () => ({ default: {
  getPermissionsAsync: async () => ({ status: 'granted', canAskAgain: true }),
  getDevicePushTokenAsync: async () => ({ type: state.platform, data: state.token }),
  addPushTokenListener: (listener: typeof state.tokenListener) => { state.tokenListener = listener; return { remove() { state.tokenListener = null; } }; },
  addNotificationResponseReceivedListener: () => ({ remove() {} }),
  getLastNotificationResponseAsync: async () => null,
  setNotificationHandler() {}, setNotificationCategoryAsync: async () => {},
} }));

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
  const guard = () => undefined;
  const value = { deliveryConfigured: false, registrations: [] as string[],
    announce: () => updateMobileAgentNetNotificationTrust(identity, [phone], guard),
    connect: () => { noteMobileAgentNetRelayConnected(); value.announce(); } };
  const identity = {
    api: { base, rootPublicKey, certificate: phone.certificate, identity: { deviceId: 'phone' },
      request: async (method: string, path: string, body?: { token: string }) => {
        const deliveryConfigured = value.deliveryConfigured;
        // real-wait: beforeEach installs fake timers, so this round trip only advances the test clock.
        return new Promise(resolve => setTimeout(() => {
          if (method === 'PUT' && path === '/push-token') value.registrations.push(body!.token);
          value.announce();
          resolve({ deliveryConfigured, notificationKeys: true });
        }, ROUND_TRIP_MS));
      } },
    signer: { sign: async () => 'signature', command: async () => ({ secret: 'secret', encryptionKey: 'encryption-key' }) },
  } as unknown as PreparedMobileAgentNetIdentity;
  return value;
}
async function open(value: ReturnType<typeof relay>, directoryInterval?: number) {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => { root.render(createElement(PushNotificationsBridge)); value.connect(); });
  await vi.dynamicImportSettled();
  if (directoryInterval) timers.push(setInterval(value.announce, directoryInterval));
}
const pass = (duration: number) => act(async () => { await vi.advanceTimersByTimeAsync(duration); });

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  state.platform = 'android'; state.token = 'first-token'; state.storage.clear(); state.chatRequests = [];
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
  if (platform === 'ios') state.token = 'a'.repeat(64);
  const unconfigured = relay('https://relay-a.example.test');
  await open(unconfigured, MINUTE);
  await pass(60 * MINUTE);
  expect(unconfigured.registrations.length).toBeGreaterThanOrEqual(3);
  expect(unconfigured.registrations.length).toBeLessThanOrEqual(5);
});

it('registers push and chat as soon as the relay comes back with push delivery, without other directory updates', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token']);
  value.deliveryConfigured = true;
  await act(async () => { value.connect(); });
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'first-token']);
  expect(state.chatRequests).toEqual(['/v1/push-token']);
  await act(async () => { value.connect(); });
  await pass(60 * MINUTE);
  expect(value.registrations).toHaveLength(2);
});

it('ignores a refusal from before the relay reconnected', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(ROUND_TRIP_MS / 2);
  value.deliveryConfigured = true;
  await act(async () => { value.connect(); });
  await pass(MINUTE);
  expect(value.registrations).toHaveLength(2);
  expect(state.chatRequests).toEqual(['/v1/push-token']);
});

it('registers the token rotated during the cooldown when the relay comes back', async () => {
  const value = relay('https://relay-a.example.test');
  await open(value);
  await pass(MINUTE);
  state.token = 'second-token';
  await act(async () => { state.tokenListener!({ type: 'android', data: 'second-token' }); });
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token']);
  value.deliveryConfigured = true;
  await act(async () => { value.connect(); });
  await pass(MINUTE);
  expect(value.registrations).toEqual(['first-token', 'second-token']);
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
  await act(async () => { next.announce(); });
  await pass(MINUTE);
  expect(next.registrations).toEqual(['first-token']);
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
