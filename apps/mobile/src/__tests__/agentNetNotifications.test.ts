import { beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { certificatePayload, notificationKeyPayload, type DeviceView } from '@cindy/agent-net-protocol';
import { toBase64Url, utf8 } from '@cindy/agent-net/portable';
import { mobileRelayAuthCrypto as crypto } from '@/device-link/relayAuthCrypto';
import { installMobileAgentNetPush } from '@/device-link/agentNetPushRegistry';
import type { PreparedMobileAgentNetIdentity } from '@/device-link/agentNetIdentity';
import { clearMobileAgentNetNotifications, clearMobileAgentNetNotificationDelivery,
  sendMobileAgentNetNotification,
  updateMobileAgentNetNotificationTrust, mutateMobileAgentNetNotificationRegistration } from '@/device-link/agentNetNotifications';

const native = vi.hoisted(() => ({ ticket: 0, config: null as any,
  configure: vi.fn(async (ticket: string, raw: string) => {
    if (ticket !== String(native.ticket)) throw new Error('OLD_TICKET');
    native.config = JSON.parse(raw);
  }) }));
const automaticPush = vi.hoisted(() => ({ enabled: false, permission: 'denied', token: 'a'.repeat(64) }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: {
  beginNotificationScope() { native.config = null; return String(++native.ticket); },
  configureNotifications: native.configure,
} }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-notifications', () => ({
  getPermissionsAsync: vi.fn(async () => ({ status: automaticPush.permission })),
  getDevicePushTokenAsync: vi.fn(async () => ({ data: automaticPush.token })),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => key === 'cindy.push.preview' ? '0' : key === 'cindy.push.enabled' && automaticPush.enabled ? '1' : null,
} }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'global:unit-owner', generation: 1 }),
  isMobileAuthOwnerCurrent: (owner: { accountKey: string; generation: number }) =>
    owner.accountKey === 'global:unit-owner' && owner.generation === 1,
}));
vi.mock('@/config/env', () => ({ AUTH_REGION: 'global' }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: vi.fn(async () => 'development') }));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => ({ onlyEncrypted: true }) }));

const rootSeed = new Uint8Array(32).fill(21), signerSeed = new Uint8Array(32).fill(22);
const root = toBase64Url(crypto.ed25519PublicKey(rootSeed));
function fixture(deviceId: string, expiresAt = Date.now() + 86_400_000): DeviceView {
  const plain = { v: 2 as const, networkId: 'private:notification-unit', subject: 'unit-owner', deviceId,
    signingKey: toBase64Url(crypto.ed25519PublicKey(signerSeed)), transportKey: toBase64Url(new Uint8Array(32).fill(23)),
    role: 'member' as const, issuedAt: Date.now() - 1000, expiresAt, serial: 'serial-' + deviceId };
  return { certificate: { ...plain, signature: toBase64Url(crypto.ed25519Sign(rootSeed, utf8(certificatePayload(plain)))) },
    name: deviceId, online: false, capabilities: [], remoteControlEnabled: false };
}
const key = { secret: toBase64Url(new Uint8Array(32).fill(24)), encryptionKey: toBase64Url(new Uint8Array(32).fill(25)) };
const body = { token: 'a'.repeat(64), provider: 'apns', appVariant: 'global', apnsEnv: 'sandbox' };
function start() {
  const self = fixture('phone'), remote = fixture('host'), guard = () => undefined;
  const sign = vi.fn(async (text: string) => toBase64Url(crypto.ed25519Sign(signerSeed, utf8(text))));
  const command = vi.fn(async (_value: unknown): Promise<unknown> => key);
  const request = vi.fn(async () => ({ deliveryConfigured: true, notificationKeys: true }));
  const identity = { api: { base: 'https://relay.example.test', rootPublicKey: root, certificate: self.certificate,
    identity: { deviceId: 'phone' }, request }, signer: { sign, command } } as unknown as PreparedMobileAgentNetIdentity;
  updateMobileAgentNetNotificationTrust(identity, [self, remote], guard);
  return { identity, self, remote, sign, command, request, guard };
}
beforeEach(() => { clearMobileAgentNetNotifications(); automaticPush.enabled = false; automaticPush.permission = 'denied'; automaticPush.token = 'a'.repeat(64); vi.clearAllMocks(); });

it('shares persistent server rejection cooldown with automatic directory registration', async () => {
  automaticPush.enabled = true;
  automaticPush.permission = 'granted';
  expect(await (await import('@/notifications/pushNotifications')).readPushEnabled()).toBe(true);
  const { identity, self, remote, guard, request } = start();
  request.mockResolvedValue({ deliveryConfigured: false, notificationKeys: true });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => {
    const { shouldDeferAutomaticPushRegistration } = await import('@/notifications/pushNotifications');
    await expect(shouldDeferAutomaticPushRegistration()).resolves.toBe(true);
  });
  updateMobileAgentNetNotificationTrust(identity, [remote, self], guard);
  await vi.waitFor(() => expect(native.config).not.toBeNull());
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the automatic registration cooldown to the refused token and relay', async () => {
  automaticPush.enabled = true;
  automaticPush.permission = 'granted';
  let scope = 'relay-a';
  installMobileAgentNetPush({ selected: () => true, scope: () => scope, clear() {}, mutate: async () => {}, refreshPreferences: async () => {} });
  try {
    const { isPushTokenRefused } = await import('@/notifications/pushNotifications');
    const { identity, self, remote, guard, request } = start();
    request.mockResolvedValue({ deliveryConfigured: false, notificationKeys: true });
    const refused = async (token: string, calls: number) => {
      await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(calls); expect(isPushTokenRefused(token)).toBe(true); });
      await vi.waitFor(() => expect(request).toHaveBeenLastCalledWith('PUT', '/push-token', expect.objectContaining({ token }), expect.anything()));
    };
    await refused('a'.repeat(64), 1);
    automaticPush.token = 'b'.repeat(64);
    updateMobileAgentNetNotificationTrust(identity, [self, remote], guard);
    await refused('b'.repeat(64), 2);
    expect(isPushTokenRefused('a'.repeat(64))).toBe(true);
    scope = 'relay-b';
    expect(isPushTokenRefused('b'.repeat(64))).toBe(false);
    updateMobileAgentNetNotificationTrust(identity, [self, remote], guard);
    await refused('b'.repeat(64), 3);
    scope = 'relay-a';
    expect(isPushTokenRefused('b'.repeat(64))).toBe(true);
  } finally {
    installMobileAgentNetPush({ selected: () => false, scope: () => null, clear() {}, mutate: async () => {}, refreshPreferences: async () => {} });
  }
});

it('registers only a signed independent public key and keeps notification-only background trust', async () => {
  const { request } = start();
  await mutateMobileAgentNetNotificationRegistration('PUT', body);
  expect(request).toHaveBeenCalledWith('PUT', '/push-token', expect.objectContaining({
    token: body.token, notificationKey: expect.objectContaining({ deviceId: 'phone', encryptionKey: key.encryptionKey }),
  }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(native.config).toMatchObject({ preview: false, onlyEncrypted: true, deviceId: 'phone',
    peers: { host: fixture('host').certificate.signingKey }, secret: key.secret });
});

it('does not re-register or reinstall background keys after notification delivery is disabled', async () => {
  const { sign, request } = start();
  let release!: (signature: string) => void;
  sign.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const registration = mutateMobileAgentNetNotificationRegistration('PUT', body);
  const outcome = registration.catch(error => error);
  await vi.waitFor(() => expect(sign).toHaveBeenCalledOnce());
  clearMobileAgentNetNotificationDelivery();
  release('unit-late-signature');
  expect((await outcome).message).toBe('AGENT_NET_PUSH_STATE_CHANGED');
  expect(request).not.toHaveBeenCalled();
  expect(native.config).toBeNull();
});

it('keeps each sender expiry separate from the directory and local certificate deadline', async () => {
  const { identity, self, remote, guard } = start();
  const expiring = fixture('old-offline-host', Date.now() + 1000);
  const directoryExpiresAt = Date.now() + 60_000;
  updateMobileAgentNetNotificationTrust(identity, [self, remote, expiring], guard, directoryExpiresAt);
  await mutateMobileAgentNetNotificationRegistration('PUT', body);
  expect(native.config).toMatchObject({ version: 3, expiresAt: directoryExpiresAt,
    peers: { host: remote.certificate.signingKey, 'old-offline-host': expiring.certificate.signingKey },
    peerExpiresAt: { host: remote.certificate.expiresAt, 'old-offline-host': expiring.certificate.expiresAt } });
});

it('does not overwrite a newer revocation snapshot with a delayed older trust write', async () => {
  const { identity, self, command, request, guard } = start();
  let release!: (value: typeof key) => void;
  command.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const old = mutateMobileAgentNetNotificationRegistration('PUT', body);
  const outcome = old.catch(error => error);
  await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
  updateMobileAgentNetNotificationTrust(identity, [self], guard);
  await mutateMobileAgentNetNotificationRegistration('PUT', body);
  release(key);
  expect((await outcome).message).toBe('AGENT_NET_PUSH_STATE_CHANGED');
  expect(native.config.peers).not.toHaveProperty('host');
  expect(request).toHaveBeenCalledOnce();
});

it('does not abort an in-flight registration on a routine identical directory refresh', async () => {
  const { identity, self, remote, command, request, guard } = start();
  let release!: (value: typeof key) => void;
  command.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const registration = mutateMobileAgentNetNotificationRegistration('PUT', body);
  await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
  updateMobileAgentNetNotificationTrust(identity, [remote, self], guard);
  release(key);
  await expect(registration).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});

it.each([false, true])('forwards directory recovery to the bridge without another direct PUT (registration running: %s)', async running => {
  const push = await import('@/notifications/pushNotifications');
  await push.unregisterPushTokenBestEffort(null, 'global');
  const inFlight = vi.spyOn(push, 'isPushRegistrationInFlight').mockReturnValue(running);
  automaticPush.enabled = true;
  automaticPush.permission = 'granted';
  const { subscribeMobileAgentNetPushScope } = await import('@/device-link/agentNetPushRegistry');
  const scopeEvents = vi.fn();
  const unsubscribe = subscribeMobileAgentNetPushScope(scopeEvents, { reconcilesRegistration: true });
  try {
    const { request, identity, self, remote, guard } = start();
    await vi.waitFor(() => expect(native.config).not.toBeNull());
    expect(scopeEvents).toHaveBeenCalledWith('scope');
    expect(scopeEvents).not.toHaveBeenCalledWith('directory');
    updateMobileAgentNetNotificationTrust(identity, [self, remote], guard);
    await vi.waitFor(() => expect(scopeEvents).toHaveBeenCalledWith('directory'));
    expect(request).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    inFlight.mockRestore();
  }
});

it('shortens the notification body before dropping sender.avatar when sealing hits NOTIFICATION_TOO_LARGE', async () => {
  const { identity, remote, command, request, guard } = start();
  const bindingPlain = { v: 2 as const, networkId: remote.certificate.networkId,
    deviceId: remote.certificate.deviceId, encryptionKey: key.encryptionKey };
  const recipient: DeviceView = {
    ...remote,
    notificationKey: {
      ...bindingPlain,
      signature: toBase64Url(crypto.ed25519Sign(signerSeed, utf8(notificationKeyPayload(bindingPlain)))),
    },
  };
  const sealedTexts: string[] = [];
  (identity.signer as unknown as { random: () => Promise<string> }).random = async () => 'a'.repeat(32);
  command.mockImplementation(async (raw: unknown) => {
    const cmd = raw as { op?: string; text?: string };
    if (cmd.op !== 'notificationSeal' || typeof cmd.text !== 'string') return key;
    sealedTexts.push(cmd.text);
    if (Buffer.byteLength(cmd.text, 'utf8') + 64 > 1_889) throw new Error('NOTIFICATION_TOO_LARGE');
    return 'sealed-ciphertext';
  });
  await sendMobileAgentNetNotification(identity, recipient, {
    category: 'session-done',
    title: 'Cindy',
    body: '完'.repeat(240),
    deepLink: '/sessions/s1?deviceId=host&resourceCollectionId=teammates&resourceId=bot-1&resourceKind=bot',
    collapseId: 'c'.repeat(32),
    sender: { id: 's'.repeat(64), avatar: { kind: 'jpeg', value: 'A'.repeat(900) } },
  }, new AbortController().signal, guard);
  expect(request).toHaveBeenCalledWith('POST', '/notify', { to: 'host', ciphertext: 'sealed-ciphertext' }, expect.any(Object));
  const accepted = JSON.parse(sealedTexts.at(-1)!)[8] as { body: string; sender?: { id: string; avatar?: { kind: string; value: string } } };
  expect(accepted.sender?.avatar).toEqual({ kind: 'jpeg', value: 'A'.repeat(900) });
  expect(accepted.body.length).toBeGreaterThan(0);
  expect(accepted.body.length).toBeLessThan(240);

  const avatarKey = 'f'.repeat(32);
  await sendMobileAgentNetNotification(identity, recipient, {
    category: 'session-done', title: 'Cindy', body: '完'.repeat(240), deepLink: '/sessions/s1?deviceId=host',
    collapseId: 'd'.repeat(32),
    sender: { id: 's'.repeat(64), avatarKey, avatar: { kind: 'jpeg', value: 'B'.repeat(1800) } },
  }, new AbortController().signal, guard);
  expect(JSON.parse(sealedTexts.at(-1)!)[8]).toMatchObject({ body: '完'.repeat(240) });
  expect(JSON.parse(sealedTexts.at(-1)!)[8].sender).toEqual({ id: 's'.repeat(64), avatarKey });

  const avatar = { kind: 'jpeg' as const, value: 'C'.repeat(860) };
  await sendMobileAgentNetNotification(identity, recipient, {
    category: 'session-done', title: 'Cindy', body: '🍎'.repeat(120), deepLink: '/sessions/' + 'x'.repeat(404),
    collapseId: 'e'.repeat(32), sender: { id: 's'.repeat(64), avatarKey, avatar },
  }, new AbortController().signal, guard);
  const compact = sealedTexts.at(-1)!;
  expect(JSON.parse(compact)[8].sender).toEqual({ id: 's'.repeat(64), avatar });
  expect(JSON.parse(compact)[8].body).toMatch(/^(?:🍎){1,79}$/u);
  expect(Buffer.byteLength(compact) + 64).toBeGreaterThan(1_889 - 4);
  expect(Buffer.byteLength(compact) + 64).toBeLessThanOrEqual(1_889);
});

it('keeps rejecting registration with the cached 401 auth failure instead of resolving as success until the certificate changes', async () => {
  const push = await import('@/notifications/pushNotifications');
  await push.unregisterPushTokenBestEffort(null, 'global');
  const { identity, self, remote, guard, request } = start();
  const authError = Object.assign(new Error('PROOF_INVALID'), { status: 401, code: 'PROOF_INVALID' });
  request.mockRejectedValueOnce(authError);

  await expect(mutateMobileAgentNetNotificationRegistration('PUT', body)).rejects.toMatchObject({
    status: 401,
    code: 'PROOF_INVALID',
  });
  await expect(mutateMobileAgentNetNotificationRegistration('PUT', body)).rejects.toMatchObject({
    status: 401,
    code: 'PROOF_INVALID',
  });
  expect(request).toHaveBeenCalledTimes(1);

  automaticPush.enabled = true;
  automaticPush.permission = 'granted';
  const beforeRefreshCalls = native.configure.mock.calls.length;
  updateMobileAgentNetNotificationTrust(identity, [self], guard);
  await vi.waitFor(() => expect(native.configure.mock.calls.length).toBeGreaterThan(beforeRefreshCalls));
  await new Promise((resolve) => setImmediate(resolve));
  expect(request).toHaveBeenCalledTimes(1);

  const rotated = {
    ...self,
    certificate: { ...self.certificate, signature: `${self.certificate.signature}-rotated` },
  };
  request.mockResolvedValueOnce({ deliveryConfigured: true, notificationKeys: true });
  const rotatedIdentity = {
    ...identity,
    api: { ...identity.api, certificate: rotated.certificate },
  } as unknown as PreparedMobileAgentNetIdentity;
  updateMobileAgentNetNotificationTrust(rotatedIdentity, [rotated, remote], guard);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  clearMobileAgentNetNotificationDelivery();
  const thirdError = Object.assign(new Error('PROOF_INVALID'), { status: 401, code: 'PROOF_INVALID' });
  request.mockRejectedValueOnce(thirdError);
  await expect(mutateMobileAgentNetNotificationRegistration('PUT', body)).rejects.toMatchObject({
    status: 401,
    code: 'PROOF_INVALID',
  });
  expect(request).toHaveBeenCalledTimes(3);
  clearMobileAgentNetNotificationDelivery();
  request.mockResolvedValueOnce({ deliveryConfigured: true, notificationKeys: true });
  await expect(mutateMobileAgentNetNotificationRegistration('PUT', body)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
});
