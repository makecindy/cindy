import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { certificatePayload, type DeviceView } from '@cindy/agent-net-protocol';
import { toBase64Url, utf8 } from '@cindy/agent-net/portable';

const env = vi.hoisted(() => ({ platform: 'ios', ticket: 0, store: new Map<string, string>(), deviceToken: 'first-token' }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: {
  beginNotificationScope: () => String(++env.ticket),
  configureNotifications: async () => {},
} }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('react-native', () => ({ Platform: { get OS() { return env.platform; } } }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US', languageCode: 'en', regionCode: 'US' }],
  getCalendars: () => [{ timeZone: 'America/New_York' }] }));
vi.mock('expo-notifications', () => ({
  setBadgeCountAsync: async () => true,
  dismissAllNotificationsAsync: async () => {},
  getPermissionsAsync: async () => ({ status: 'granted', canAskAgain: false }),
  getDevicePushTokenAsync: async () => ({ type: env.platform, data: env.deviceToken }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => env.store.get(key) ?? null,
  setItem: async (key: string, value: string) => { env.store.set(key, value); },
  removeItem: async (key: string) => { env.store.delete(key); },
} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => 'development' }));
vi.mock('@/config/devServerEnvironment', () => ({ getDevServerEnvironment: () => 'release' }));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global', BUILD_AUTH_REGION: 'global',
  getActiveMobileSessionRealm: () => 'global',
  loadMobileEndpointsForRealm: async () => ({}),
  getMobileEndpointForRealm: () => 'https://service.example.test',
  setDeviceLinkApiBaseOverride: () => {},
}));

import { mobileRelayAuthCrypto as crypto } from '@/device-link/relayAuthCrypto';
import type { PreparedMobileAgentNetIdentity } from '@/device-link/agentNetIdentity';
import { clearMobileAgentNetNotificationDelivery, clearMobileAgentNetNotifications, mobileAgentNetNotificationScope,
  mutateMobileAgentNetNotificationRegistration, refreshMobileAgentNetNotificationPreferences,
  updateMobileAgentNetNotificationTrust } from '@/device-link/agentNetNotifications';
import { getMobileAgentNetPreferences, setMobileAgentNetPreferences } from '@/device-link/agentNetPreferences';
import { installMobileAgentNetPush, subscribeMobileAgentNetPushScope } from '@/device-link/agentNetPushRegistry';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { readAndroidPushAvailability } from '@/notifications/androidPushAvailability';
import { type AuthedApiFetch, retryPendingUnregister, syncPushRegistration, unregisterPushTokenBestEffort,
  writePushEnabled } from '@/notifications/pushNotifications';

const rootSeed = new Uint8Array(32).fill(31), signerSeed = new Uint8Array(32).fill(32);
const encryptionKey = toBase64Url(new Uint8Array(32).fill(33));
const relayRoute = { relayId: 'relay-1', name: 'Home', baseUrl: 'https://relay.home.example', credential: 'relay-credential', signing: null };

function phoneView(): DeviceView {
  const plain = { v: 2 as const, networkId: 'network', subject: 'owner', deviceId: 'phone',
    signingKey: toBase64Url(crypto.ed25519PublicKey(signerSeed)), transportKey: encryptionKey, role: 'member' as const,
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 86_400_000, serial: 'serial-phone' };
  return { certificate: { ...plain, signature: toBase64Url(crypto.ed25519Sign(rootSeed, utf8(certificatePayload(plain)))) },
    name: 'phone', online: false, capabilities: [], remoteControlEnabled: false };
}

const BROADCAST_LIMIT = 12;
type Reply = Record<string, unknown> | Error;
function launch(agentNetReply: () => Reply, serviceReply: (request: string) => Reply = () => ({ registered: true, deliveryConfigured: true })) {
  const requests: string[] = [], tokens: string[] = [], recoveries: Promise<unknown>[] = [];
  const self = phoneView(), guard = () => undefined;
  const broadcast = (listed = false) => updateMobileAgentNetNotificationTrust(identity, [listed
    ? { ...self, notificationKey: { v: 2, networkId: 'network', deviceId: 'phone', encryptionKey, signature: 'listed' } } : self], guard);
  const answer = (reply: Reply) => { if (reply instanceof Error) throw reply; return reply; };
  const request = async (method: string, _path: string, body?: { token?: string }) => {
    requests.push(`${method} agent-net`);
    const reply = method === 'PUT' ? agentNetReply() : { registered: false };
    if (method === 'PUT' && !(reply instanceof Error)) {
      tokens.push(`agent-net:${body?.token}`);
      if (tokens.length < BROADCAST_LIMIT) broadcast();
    }
    return answer(reply);
  };
  const identity = { api: { base: 'https://agent-net.example.test', rootPublicKey: toBase64Url(crypto.ed25519PublicKey(rootSeed)),
    certificate: self.certificate, identity: { deviceId: 'phone' }, request },
  signer: { sign: async (text: string) => toBase64Url(crypto.ed25519Sign(signerSeed, utf8(text))),
    command: async () => ({ secret: encryptionKey, encryptionKey }) } } as unknown as PreparedMobileAgentNetIdentity;
  const apiFetch = (async (path: string, opts: { method?: string; body?: { token?: string } }) => {
    const service = path === '/v1/push-token' ? 'chat' : 'device-link';
    requests.push(`${opts.method} ${service}`);
    if (opts.method === 'PUT') tokens.push(`${service}:${opts.body?.token}`);
    return answer(serviceReply(`${opts.method} ${service}`));
  }) as AuthedApiFetch;
  const recover = () => syncPushRegistration({ enabled: true, apiFetch, skipConfirmed: true }).catch((error: Error) => error.message);
  const unsubscribe = subscribeMobileAgentNetPushScope(event => { if (event === 'directory') recoveries.push(recover()); },
    { reconcilesRegistration: true });
  cleanups.push(unsubscribe);
  broadcast();
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await new Promise(resolve => setImmediate(resolve));
      await Promise.all(recoveries);
    }
  };
  const take = () => requests.splice(0).sort();
  return { apiFetch, broadcast, recover, settle, take, tokens,
    register: () => syncPushRegistration({ enabled: true, apiFetch }) };
}
const reachable = (providerConfigured?: unknown) => () => ({ registered: true, deliveryConfigured: true, notificationKeys: true,
  ...(providerConfigured === undefined ? {} : { providerConfigured }) });

const cleanups: Array<() => void> = [];
beforeEach(async () => {
  env.platform = 'ios'; env.deviceToken = 'first-token'; env.store.clear();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
  setMobileAuthOwner(null);
  await unregisterPushTokenBestEffort(null, 'global');
  setMobileAuthOwner('fixture-user', 'global');
  await setMobileAgentNetPreferences({ enabled: true, onlyEncrypted: false });
  installMobileAgentNetPush({ selected: () => getMobileAgentNetPreferences().enabled, clear: clearMobileAgentNetNotificationDelivery,
    refreshPreferences: refreshMobileAgentNetNotificationPreferences, scope: mobileAgentNetNotificationScope,
    mutate: mutateMobileAgentNetNotificationRegistration });
  await writePushEnabled(true);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  clearMobileAgentNetNotifications();
  setActiveSelfHostedRelay(null);
  installMobileAgentNetPush({ selected: () => false, mutate: async () => {}, clear: () => {}, scope: () => null,
    refreshPreferences: async () => {} });
  vi.unstubAllGlobals();
});

describe('Device Link registration for phones Agent-Net cannot notify', () => {
  it.each([
    { answer: false, expected: ['PUT agent-net', 'PUT chat', 'PUT device-link'] },
    { answer: true, expected: ['PUT agent-net', 'PUT chat'] },
    { answer: undefined, expected: ['PUT agent-net', 'PUT chat'] },
    { answer: 'false', expected: ['PUT agent-net', 'PUT chat'] },
  ])('registers once when providerConfigured is $answer, even though registering broadcasts the directory', async ({ answer, expected }) => {
    const app = launch(reachable(answer));
    await expect(app.register()).resolves.toBe('registered');
    await app.settle();
    expect(app.take()).toEqual(expected);
    app.broadcast(); app.broadcast();
    await app.settle();
    await expect(app.recover()).resolves.toBe('registered');
    expect(app.take()).toEqual([]);
  });

  it('follows a rotated token on every channel', async () => {
    const app = launch(reachable(false));
    await app.register(); await app.settle();
    app.take(); app.tokens.length = 0;
    await syncPushRegistration({ enabled: true, apiFetch: app.apiFetch, deviceToken: { type: 'ios', data: 'second-token' } });
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat', 'PUT device-link']);
    expect(app.tokens.sort()).toEqual(['agent-net:second-token', 'chat:second-token', 'device-link:second-token']);
  });

  it('keeps the Device Link registration current when Agent-Net has nothing new to register', async () => {
    const app = launch(reachable(false));
    await app.register(); await app.settle(); app.take();
    await expect(app.register()).resolves.toBe('registered');
    expect(app.take()).toEqual(['PUT chat', 'PUT device-link']);
  });

  it('stops refreshing Device Link once the provider is configured and removes the old registration on sign-out', async () => {
    let configured = false;
    const app = launch(() => reachable(configured)());
    await app.register(); await app.settle();
    expect(app.take()).toContain('PUT device-link');
    configured = true;
    clearMobileAgentNetNotifications(); app.broadcast();
    await expect(app.register()).resolves.toBe('registered');
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat']);
    const signOut = vi.mocked(fetch);
    await unregisterPushTokenBestEffort('access-token', 'global');
    expect(signOut.mock.calls.map(([url, init]) => `${init?.method} ${url}`).sort()).toEqual([
      'DELETE https://service.example.test/api/device-link/push-token', 'DELETE https://service.example.test/v1/push-token']);
  });

  it('stops refreshing Device Link in the same session once the directory lists this phone again', async () => {
    const app = launch(reachable(false));
    await app.register(); await app.settle(); app.take();
    app.broadcast(true); await app.settle();
    expect(app.take()).toEqual([]);
    await expect(app.register()).resolves.toBe('registered');
    expect(app.take()).toEqual(['PUT chat']);
  });

  it.each([false, true, undefined])('withdraws an earlier registration once the user allows encrypted connections only (answer %s)', async answer => {
    let reply: unknown = false;
    const app = launch(() => reachable(reply)());
    await app.register(); await app.settle();
    expect(app.take()).toContain('PUT device-link');
    reply = answer;
    app.broadcast(answer !== false); await app.settle();
    expect(app.take()).toEqual([]);
    await setMobileAgentNetPreferences({ onlyEncrypted: true });
    clearMobileAgentNetNotifications(); app.broadcast();
    await expect(app.recover()).resolves.toBe('registered');
    await app.settle();
    expect(app.take()).toEqual(['DELETE device-link', 'PUT agent-net', 'PUT chat']);
    await app.register(); await app.register();
    expect(app.take()).toEqual(['PUT chat', 'PUT chat']);
    env.deviceToken = 'second-token';
    await app.register(); await app.settle();
    expect(app.take()).toEqual(['DELETE device-link', 'PUT agent-net', 'PUT chat']);
  });

  it('retries a failed withdrawal later without failing or undoing the other registrations', async () => {
    let online = false;
    const warnings: unknown[][] = [];
    setMobileDebugSink((level, _scope, args) => { if (level === 'warn') warnings.push(args); });
    cleanups.push(() => setMobileDebugSink(undefined));
    await setMobileAgentNetPreferences({ onlyEncrypted: true });
    await writePushEnabled(false);
    const app = launch(reachable(true), request => request === 'DELETE device-link' && !online
      ? Object.assign(new Error('private-detail'), { status: 503 }) : { registered: true });
    await expect(app.register()).resolves.toBe('registered');
    await app.settle();
    expect(warnings).toEqual([['push registration', { stage: 'device-link-withdrawal-failed', status: 503 }]]);
    expect(app.take()).toEqual(['DELETE device-link', 'PUT agent-net', 'PUT chat']);
    await writePushEnabled(true);
    online = true;
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual(['DELETE device-link', 'PUT chat']);
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual([]);
  });

  it.each([
    { answer: false, expected: ['PUT agent-net', 'PUT chat', 'PUT device-link'] },
    { answer: true, expected: ['PUT agent-net', 'PUT chat'] },
    { answer: undefined, expected: ['PUT agent-net', 'PUT chat'] },
  ])('follows the answer $answer again after encrypted connections only is turned off, and withdraws again when it is turned back on', async ({ answer, expected }) => {
    const app = launch(reachable(answer));
    const switchTo = async (onlyEncrypted: boolean) => {
      await setMobileAgentNetPreferences({ onlyEncrypted });
      clearMobileAgentNetNotifications(); app.broadcast();
      await app.recover(); await app.settle();
      return app.take();
    };
    const withdrawn = ['DELETE device-link', 'PUT agent-net', 'PUT chat'];
    expect(await switchTo(true)).toEqual(withdrawn);
    expect(await switchTo(false)).toEqual(expected);
    expect(await switchTo(true)).toEqual(withdrawn);
  });

  it('withdraws Device Link even when Agent-Net rejects the registration', async () => {
    await setMobileAgentNetPreferences({ onlyEncrypted: true });
    const app = launch(() => Object.assign(new Error('PROOF_INVALID'), { status: 401, code: 'PROOF_INVALID' }));
    await expect(app.register()).rejects.toThrow('PROOF_INVALID');
    await app.settle();
    expect(app.take()).toEqual(['DELETE device-link', 'PUT agent-net', 'PUT chat']);
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual([]);
  });

  it.each([
    { mode: 'default', expected: ['PUT agent-net', 'PUT chat', 'PUT device-link'], outcome: 'registered' },
    { mode: 'encrypted only', expected: ['DELETE device-link', 'PUT agent-net', 'PUT chat'], outcome: 'NOTIFICATION_PROVIDER_NOT_CONFIGURED' },
    { mode: 'self-hosted', expected: ['PUT agent-net', 'PUT chat'], outcome: 'NOTIFICATION_PROVIDER_NOT_CONFIGURED' },
  ])('handles a relay without any push provider ($mode)', async ({ mode, expected, outcome }) => {
    if (mode === 'encrypted only') await setMobileAgentNetPreferences({ onlyEncrypted: true });
    if (mode === 'self-hosted') setActiveSelfHostedRelay(relayRoute);
    const app = launch(() => ({ registered: true, deliveryConfigured: false, notificationKeys: true, providerConfigured: false }));
    await expect(app.register().catch((error: Error) => error.message)).resolves.toBe(outcome);
    await app.settle();
    expect(app.take()).toEqual(expected);
  });

  it('does not register anywhere else when the user signs out while Agent-Net is answering', async () => {
    let signOut: Promise<void> | undefined;
    const app = launch(() => { setMobileAuthOwner(null); signOut = unregisterPushTokenBestEffort(null, 'global'); return reachable(false)(); });
    await app.register().catch(() => undefined);
    await signOut; await app.settle();
    expect(app.take()).toEqual(['PUT agent-net']);
  });

  it('does not register chat after notifications are turned off while Agent-Net is failing', async () => {
    let turnedOff: Promise<void> | undefined;
    const app = launch(() => { turnedOff = writePushEnabled(false); return new Error('offline'); });
    await expect(app.register()).rejects.toThrow('AGENT_NET_PUSH_STATE_CHANGED');
    await turnedOff; await app.settle();
    expect(app.take()).toEqual(['DELETE agent-net', 'DELETE chat', 'DELETE device-link', 'PUT agent-net']);
  });

  it.each([false, true])('never contacts the official Device Link for a self-hosted relay phone (encrypted only: %s)', async onlyEncrypted => {
    await setMobileAgentNetPreferences({ onlyEncrypted });
    setActiveSelfHostedRelay(relayRoute);
    const app = launch(reachable(false));
    await app.register(); await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat']);
  });

  it('retries a failed Device Link registration only when something else asks, without registering on Agent-Net again', async () => {
    let online = false;
    const app = launch(reachable(false), request => request === 'PUT device-link' && !online ? new Error('offline') : { registered: true });
    await expect(app.register()).rejects.toThrow('offline');
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat', 'PUT chat', 'PUT device-link', 'PUT device-link']);
    await app.settle();
    expect(app.take()).toEqual([]);
    online = true;
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual(['PUT chat', 'PUT device-link']);
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual([]);
  });

  it('keeps the Android direct channel while Device Link stands in for Agent-Net', async () => {
    env.platform = 'android';
    const app = launch(reachable(false));
    await expect(app.register()).resolves.toBe('registered');
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat', 'PUT device-link']);
    expect(readAndroidPushAvailability()).toBe('unavailable');
  });
});

describe('chat registration when Agent-Net registration fails', () => {
  const rejected = () => Object.assign(new Error('PROOF_INVALID'), { status: 401, code: 'PROOF_INVALID' });

  it('still registers chat, reports the Agent-Net failure and does not repeat an accepted chat registration', async () => {
    const app = launch(rejected);
    await expect(app.register()).rejects.toThrow('PROOF_INVALID');
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat']);
    app.broadcast(); app.broadcast();
    await app.settle();
    expect(app.take()).toEqual([]);
    env.deviceToken = 'second-token';
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual(['PUT chat']);
  });

  it.each(['ios', 'android'])('waits out the cooldown instead of looping through directory broadcasts on %s', async platform => {
    env.platform = platform;
    const app = launch(() => ({ registered: true, deliveryConfigured: false, notificationKeys: true }));
    await app.register().catch(() => undefined);
    await app.settle();
    expect(app.take()).toEqual(['PUT agent-net', 'PUT chat']);
    app.broadcast(); await app.settle();
    expect(app.take()).toEqual([]);
  });

  it('removes chat and Device Link registrations when Agent-Net cannot be reached to turn notifications off', async () => {
    const app = launch(reachable(false));
    await app.register(); await app.settle(); app.take();
    clearMobileAgentNetNotifications();
    await writePushEnabled(false);
    await expect(syncPushRegistration({ enabled: false, apiFetch: app.apiFetch })).rejects.toThrow('AGENT_NET_NOT_READY');
    expect(app.take()).toEqual(['DELETE chat', 'DELETE device-link']);
    app.broadcast();
    await expect(retryPendingUnregister(app.apiFetch)).resolves.toBe(true);
    expect(app.take()).toEqual(['DELETE agent-net', 'DELETE chat', 'DELETE device-link']);
  });
});

describe('registration before the connection preferences are loaded', () => {
  it.each([
    { stored: { enabled: true, onlyEncrypted: true }, expected: ['DELETE device-link', 'PUT chat'] },
    { stored: { enabled: true, onlyEncrypted: false }, expected: ['PUT chat', 'PUT device-link'] },
    { stored: { enabled: false, onlyEncrypted: false }, expected: ['PUT chat', 'PUT device-link'] },
  ])('honours $stored on a cold start', async ({ stored, expected }) => {
    // reset-modules: a cold start is the only state where the connection preferences are not loaded yet
    vi.resetModules();
    env.store.set('cindy.mobile.agent-net.preferences.v1', JSON.stringify({ version: 1, ...stored }));
    const preferences = await import('@/device-link/agentNetPreferences');
    const registry = await import('@/device-link/agentNetPushRegistry');
    const push = await import('@/notifications/pushNotifications');
    (await import('@/auth/authOwnerGeneration')).setMobileAuthOwner('fixture-user', 'global');
    registry.installMobileAgentNetPush({ selected: () => preferences.getMobileAgentNetPreferences().ready
      && preferences.getMobileAgentNetPreferences().enabled, mutate: async () => { throw new Error('AGENT_NET_NOT_READY'); },
    clear: () => {}, scope: () => null, refreshPreferences: async () => {} });
    expect(preferences.getMobileAgentNetPreferences().ready).toBe(false);
    const requests: string[] = [];
    const apiFetch = (async (path: string, opts: { method?: string }) => {
      requests.push(`${opts.method} ${path === '/v1/push-token' ? 'chat' : 'device-link'}`);
      return { registered: true };
    }) as AuthedApiFetch;
    await expect(push.syncPushRegistration({ enabled: true, apiFetch })).resolves.toBe('registered');
    expect(requests.sort()).toEqual(expected);
  });
});
