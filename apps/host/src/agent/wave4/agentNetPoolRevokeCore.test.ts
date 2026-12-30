import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { commitVolatileAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { publishSharingVault, type SharingVaultCodec, type SharingVaultFile } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createAvailabilityPolicy } from '../../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { createProviderGroupStore } from '../../../../desktop/src/main/provider-group/storeCore.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHostAdoptedDeviceIdentity } from '../../assembly/adopted-device-identity.js';
import {
  createHostAvailabilityRevocation,
  createHostLegacyShareAvailabilityDisabler,
  type HostAvailabilityRevocationDeviceLink,
} from '../../assembly/agent-net-pool-revoke.js';
import { officialAgentNetSecretsPath } from '../../device-link/agent-net-official-identity.js';
import { createHostServerApi } from '../../server-api.js';
import { createHostAvailabilityRevocationSweep, type HostAvailabilityRevocationTimers } from './agentNetPoolRevokeCore.js';

const RELAY_BASE = 'https://relay.test.invalid';
const AUTH_BASE = 'https://auth.test.invalid';
const DEVICE_LINK_BASE = 'https://dl.test.invalid';
const DESKTOP_DEVICE_ID = 'device-desktop-original';
const HOST_DEVICE_ID = 'device-host-independent';
const OWNER_A = 'owner-pool-a';
const OWNER_B = 'owner-pool-b';
const SHARE_ID = 'share-pool-down';
const LEGACY_SHARE_ID = 'share-legacy-down';
const PROVIDER_ID = 'group-alpha';

function fakeJwt(lifetimeSec = 120): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'EdDSA' })}.${b64({ iat: now, exp: now + lifetimeSec })}.sig`;
}

function makeMemberBundle(
  owner: string,
  deviceId: string,
  root: ReturnType<typeof generateIdentity>,
  options: { base?: string; lifetimeMs?: number; now?: number } = {},
) {
  const identity = generateIdentity(deviceId);
  const certificate = issueCertificate(root.signingPrivateKey, {
    networkId: `account:${owner}`,
    subject: owner,
    identity,
    role: 'owner',
    lifetimeMs: options.lifetimeMs ?? 60 * 60_000,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const client = certificate.expiresAt > Date.now()
    ? new AgentNetClient(options.base ?? RELAY_BASE, identity, certificate, root.signingKey)
    : null;
  const storedAgentNet = {
    version: 2 as const,
    certificate,
    rootPublicKey: root.signingKey,
    signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
  return { identity, certificate, client, storedAgentNet };
}

function decodeIdentityHeaderDeviceId(header: string | null): string | null {
  if (!header?.startsWith('AgentNetIdentity ')) return null;
  const parsed = JSON.parse(Buffer.from(header.slice('AgentNetIdentity '.length), 'base64url').toString('utf8')) as { deviceId?: unknown };
  return typeof parsed.deviceId === 'string' ? parsed.deviceId : null;
}

function decodeMemberHeaderDeviceId(header: string | null): string | null {
  if (!header?.startsWith('AgentNet ')) return null;
  const parsed = JSON.parse(Buffer.from(header.slice('AgentNet '.length), 'base64url').toString('utf8')) as { certificate?: { deviceId?: unknown } };
  return typeof parsed.certificate?.deviceId === 'string' ? parsed.certificate.deviceId : null;
}

function makeCodec(decryptLog: string[]): SharingVaultCodec {
  return {
    encrypt: plain => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
    decrypt(cipher) {
      decryptLog.push(cipher);
      if (!cipher.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(cipher.slice(4), 'base64').toString('utf8');
    },
  };
}

interface CapturedLegacyApiCall {
  endpoint: string;
  baseUrl?: string;
  signal?: AbortSignal;
  aborted: boolean;
  skipAutoRefresh?: boolean;
  skipSessionInvalidation?: boolean;
}

function setupFixture(t: TestContext, options: {
  seedPoolRegistration?: boolean;
  seedLegacyRegistration?: boolean;
  seedVault?: boolean;
  seedDesktopOfficialVault?: boolean | 'expired' | 'wrong-device';
  adoptedDesktopDevice?: boolean;
  initialCurrentMember?: boolean;
  desktopDeviceId?: string;
  hostDeviceId?: string;
} = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pool-revoke-')));
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', OWNER_A, true);

  const desktopDeviceId = options.desktopDeviceId ?? DESKTOP_DEVICE_ID;
  const hostDeviceId = options.adoptedDesktopDevice ? desktopDeviceId : (options.hostDeviceId ?? HOST_DEVICE_ID);
  const root = generateIdentity('network-root');
  const desktopMember = makeMemberBundle(OWNER_A, desktopDeviceId, root,
    options.seedDesktopOfficialVault === 'expired'
      ? { now: Date.now() - 120_000, lifetimeMs: 60_000 }
      : {});
  const hostMember = options.adoptedDesktopDevice
    ? desktopMember
    : makeMemberBundle(OWNER_A, hostDeviceId, root);
  const decryptLog: string[] = [];
  const codec = makeCodec(decryptLog);

  const route: AgentNetSharingRoute = {
    v: 2,
    kind: 'provider-share',
    resourceId: SHARE_ID,
    server: RELAY_BASE,
    networkId: `account:${OWNER_A}`,
    rootPublicKey: root.signingKey,
    hostDeviceId: desktopDeviceId,
    region: 'global',
  };

  const vaultFile = ownerScopedPath(profile, OWNER_A, 'device-link-relay', 'agent-net', 'sharing-v2.enc');
  let initialVaultCipher: string | null = null;
  if (options.seedVault !== false) {
    const saved: SharingVaultFile = {
      version: 2,
      seed: Buffer.alloc(32, 7).toString('base64url'),
      routes: [route],
    };
    initialVaultCipher = publishSharingVault(profile, vaultFile, saved, codec, () => {});
  }

  const officialVaultFile = officialAgentNetSecretsPath(profile, OWNER_A, 'global', RELAY_BASE);
  let initialOfficialVaultCipher: string | null = null;
  if (options.seedDesktopOfficialVault !== false) {
    const storedForFile = options.seedDesktopOfficialVault === 'wrong-device'
      ? makeMemberBundle(OWNER_A, 'device-other-unrelated', root).storedAgentNet
      : desktopMember.storedAgentNet;
    fs.mkdirSync(path.dirname(officialVaultFile), { recursive: true, mode: 0o700 });
    initialOfficialVaultCipher = codec.encrypt(JSON.stringify({
      credential: 'agent-net-only',
      seed: Buffer.alloc(32, 9).toString('base64url'),
      agentNet: storedForFile,
    }));
    fs.writeFileSync(officialVaultFile, initialOfficialVaultCipher, { encoding: 'utf8', mode: 0o600 });
  }

  const registryPath = (owner = OWNER_A) => ownerScopedPath(profile, owner, 'provider-share-availability.json');
  const lockPath = (owner = OWNER_A) => ownerScopedPath(profile, owner, 'provider-share-availability.lock');
  const seedRegistrations = (shares: Record<string, string>, owner = OWNER_A) => {
    const target = registryPath(owner);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ shares }), 'utf8');
  };
  const initialShares: Record<string, string> = {};
  if (options.seedPoolRegistration !== false) initialShares[`!agent-net:${SHARE_ID}`] = PROVIDER_ID;
  if (options.seedLegacyRegistration) initialShares[LEGACY_SHARE_ID] = PROVIDER_ID;
  if (Object.keys(initialShares).length > 0) seedRegistrations(initialShares);

  const state = {
    owner: OWNER_A as string | null,
    deviceId: hostDeviceId as string | null,
    authenticated: true,
    held: false,
    holdGeneration: 0,
    online: true,
    useCurrentMember: options.initialCurrentMember !== false,
    memberResolveCalls: 0,
    identityCardCalls: 0,
    legacyApiCalls: [] as CapturedLegacyApiCall[],
    relayRequests: [] as Array<{ url: string; method: string; body: unknown; auth: string | null; memberAuth: string | null; aborted: boolean }>,
    warnings: [] as Array<{ message: string; details?: Record<string, unknown> }>,
    onMemberResolve: null as ((check: () => void) => Promise<void> | void) | null,
    onIdentityCard: null as ((check: () => void) => Promise<void> | void) | null,
    onRelayFetch: null as ((url: string, init: RequestInit, beforeDispatch: () => void) => Promise<Response>) | null,
    onLegacyApi: null as ((call: CapturedLegacyApiCall, init: { beforeDispatch?: () => void; authAdmission?: () => boolean }) => Promise<void>) | null,
  };

  const relayListeners = new Set<() => void>();
  const delegationListeners = new Set<(socket: unknown) => void>();

  const assertWritable = () => {
    if (state.held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
  };

  const link: HostAvailabilityRevocationDeviceLink = {
    state: () => ({ status: state.online ? 'online' : 'offline' }),
    relay: {
      onChanged(listener) {
        relayListeners.add(listener);
        return () => { relayListeners.delete(listener); };
      },
    },
    agentNetSharingNode: () => ({
      currentMember: () => (state.useCurrentMember ? hostMember.client : null),
      onDelegationsChange(listener) {
        delegationListeners.add(listener);
        return () => { delegationListeners.delete(listener); };
      },
    }),
    async resolveAgentNetPoolMember(check) {
      check();
      state.memberResolveCalls += 1;
      await state.onMemberResolve?.(check);
      check();
      return hostMember.client;
    },
  };

  const rawServerApi = createHostServerApi({
    token: () => 'synthetic-session-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'zh-CN',
  });

  const serverApi = (async (
    endpoint: string,
    init: {
      baseUrl?: string;
      signal?: AbortSignal;
      skipAutoRefresh?: boolean;
      skipSessionInvalidation?: boolean;
      beforeDispatch?: () => void;
      authAdmission?: () => boolean;
    },
  ) => {
    if (endpoint === '/api/me/identity-card') {
      init.beforeDispatch?.();
      state.identityCardCalls += 1;
      await state.onIdentityCard?.(() => init.beforeDispatch?.());
      init.beforeDispatch?.();
      return { card: fakeJwt(), expiresAt: new Date(Date.now() + 120_000).toISOString() };
    }
    if (endpoint.startsWith('/api/device-link/provider-shares/availability/')) {
      init.beforeDispatch?.();
      init.authAdmission?.();
      const captured: CapturedLegacyApiCall = {
        endpoint,
        baseUrl: init.baseUrl,
        signal: init.signal,
        aborted: init.signal?.aborted === true,
        skipAutoRefresh: init.skipAutoRefresh,
        skipSessionInvalidation: init.skipSessionInvalidation,
      };
      init.signal?.addEventListener('abort', () => { captured.aborted = true; }, { once: true });
      state.legacyApiCalls.push(captured);
      if (state.onLegacyApi) await state.onLegacyApi(captured, init);
      init.beforeDispatch?.();
      return {};
    }
    return rawServerApi(endpoint, init as never);
  }) as typeof rawServerApi;

  const disableShareAvailability = createHostLegacyShareAvailabilityDisabler({
    serverApi,
    deviceLinkApiBaseUrl: () => DEVICE_LINK_BASE,
    activeOwnerScopeKey,
    isAppSessionBoundaryPending,
    assertWritable,
  });

  const revocation = createHostAvailabilityRevocation({
    profile,
    owner: () => state.owner,
    deviceId: () => state.deviceId,
    realm: () => 'global',
    codec: () => codec,
    authApiBaseUrl: () => AUTH_BASE,
    serverApi,
    async outboundFetch(input, init, beforeDispatch) {
      beforeDispatch();
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init.headers);
      const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
      const entry = {
        url,
        method: init.method ?? 'GET',
        body: parsedBody,
        auth: headers.get('authorization'),
        memberAuth: headers.get('x-agent-net-authorization'),
        aborted: init.signal?.aborted === true,
      };
      init.signal?.addEventListener('abort', () => { entry.aborted = true; }, { once: true });
      state.relayRequests.push(entry);
      if (state.onRelayFetch) return state.onRelayFetch(url, init, beforeDispatch);
      return Response.json({ routes: [] }, { status: 200 });
    },
    disableShareAvailability,
    assertWritable,
    holdGeneration: () => state.holdGeneration,
    canRun: () => !state.held && state.authenticated && Boolean(state.owner) && Boolean(state.deviceId),
    captureOwner: () => {
      const captured = state.owner;
      return () => state.owner === captured && captured !== null && state.authenticated;
    },
    deviceLink: () => link,
    warn(message, details) { state.warnings.push({ message, details }); },
  });
  t.after(() => revocation.stop());

  const readRegistry = (owner = OWNER_A) => {
    const target = registryPath(owner);
    return fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) as { shares: Record<string, string> } : null;
  };

  return {
    profile,
    root,
    codec,
    desktopDeviceId,
    hostDeviceId,
    vaultFile,
    officialVaultFile,
    initialVaultCipher,
    initialOfficialVaultCipher,
    registryPath,
    lockPath,
    readRegistry,
    seedRegistrations,
    decryptLog,
    state,
    link,
    revocation,
    emitRelayChanged() { for (const listener of [...relayListeners]) listener(); },
    emitDelegationChanged(socket: unknown) { for (const listener of [...delegationListeners]) listener(socket); },
    switchOwner(nextOwner: string) {
      state.owner = nextOwner;
      commitVolatileAppSession('cloud', nextOwner, true);
    },
  };
}

test('formal Desktop-to-Host cutover (#28831) adopts Desktop device ID and official Agent-Net vault to revoke stale pool registration', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pool-adopted-')));
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', OWNER_A, true);

  const adopted = createHostAdoptedDeviceIdentity({
    admission: { assertCurrent() {} },
    isProfileHeldSync: () => false,
    profileDir: () => profile,
    syncDeviceLinkRegistration: () => {},
    readMachineIdSync: () => 'machine-adopted-cutover-seed',
  });
  const desktopDeviceId = adopted.readDesktopDeviceId();
  const activeHostDeviceId = adopted.activateAccountDevice();
  assert.equal(activeHostDeviceId, desktopDeviceId);

  const decryptLog: string[] = [];
  const codec = makeCodec(decryptLog);
  const root = generateIdentity('network-root-adopted');
  const desktopBundle = makeMemberBundle(OWNER_A, desktopDeviceId, root);
  const officialFile = officialAgentNetSecretsPath(profile, OWNER_A, 'global', RELAY_BASE);
  fs.mkdirSync(path.dirname(officialFile), { recursive: true, mode: 0o700 });
  const initialOfficial = codec.encrypt(JSON.stringify({
    credential: 'agent-net-only',
    seed: Buffer.alloc(32, 3).toString('base64url'),
    agentNet: desktopBundle.storedAgentNet,
  }));
  fs.writeFileSync(officialFile, initialOfficial, { encoding: 'utf8', mode: 0o600 });

  const vaultFile = ownerScopedPath(profile, OWNER_A, 'device-link-relay', 'agent-net', 'sharing-v2.enc');
  const initialSharing = publishSharingVault(profile, vaultFile, {
    version: 2,
    seed: Buffer.alloc(32, 5).toString('base64url'),
    routes: [{
      v: 2,
      kind: 'provider-share',
      resourceId: SHARE_ID,
      server: RELAY_BASE,
      networkId: `account:${OWNER_A}`,
      rootPublicKey: root.signingKey,
      hostDeviceId: desktopDeviceId,
      region: 'global',
    }],
  }, codec, () => {});

  const registryFile = ownerScopedPath(profile, OWNER_A, 'provider-share-availability.json');
  fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify({ shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } }), 'utf8');

  const identityPorts = adopted.createAgentNetIdentityPorts({
    realm: 'global',
    base: RELAY_BASE,
    credentials: async () => ({
      read: () => null,
      write: () => { throw new Error('unexpected credential write'); },
      encrypt: codec.encrypt,
      decrypt: codec.decrypt,
    }),
    getSubject: () => OWNER_A,
    isOwnerWritable: subject => subject === OWNER_A,
  });
  assert.ok(identityPorts.identityStore);
  const storedFromAdoptedStore = await identityPorts.identityStore.read({
    base: RELAY_BASE,
    subject: OWNER_A,
    deviceId: activeHostDeviceId,
  });
  assert.equal(storedFromAdoptedStore?.agentNet?.certificate.deviceId, desktopDeviceId);

  const relayRequests: Array<{ auth: string | null; memberAuth: string | null; body: unknown }> = [];
  const serverApi = (async (endpoint: string, init: { beforeDispatch?: () => void }) => {
    init.beforeDispatch?.();
    assert.equal(endpoint, '/api/me/identity-card');
    return { card: fakeJwt(), expiresAt: new Date(Date.now() + 120_000).toISOString() };
  }) as ReturnType<typeof createHostServerApi>;

  const revocation = createHostAvailabilityRevocation({
    profile,
    owner: () => OWNER_A,
    deviceId: () => activeHostDeviceId,
    realm: () => 'global',
    codec: () => codec,
    authApiBaseUrl: () => AUTH_BASE,
    serverApi,
    async outboundFetch(_input, init, beforeDispatch) {
      beforeDispatch();
      const headers = new Headers(init.headers);
      relayRequests.push({
        auth: headers.get('authorization'),
        memberAuth: headers.get('x-agent-net-authorization'),
        body: typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null,
      });
      return Response.json({ routes: [] }, { status: 200 });
    },
    disableShareAvailability: async () => { throw new Error('legacy transport should not run'); },
    assertWritable: () => {},
    canRun: () => true,
    captureOwner: () => () => true,
    deviceLink: () => ({
      state: () => ({ status: 'online' }),
      relay: { onChanged: () => () => {} },
      agentNetSharingNode: () => ({ currentMember: () => desktopBundle.client!, onDelegationsChange: () => () => {} }),
      resolveAgentNetPoolMember: async () => desktopBundle.client!,
    }),
    warn: () => {},
  });
  t.after(() => revocation.stop());

  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    preserveUnreadable: false,
    ...revocation.policy,
  });
  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => false);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(registryFile, 'utf8')), { shares: {} });
  assert.equal(relayRequests.length, 1);
  assert.deepEqual(relayRequests[0].body, { shareId: SHARE_ID, entries: [] });
  assert.equal(decodeIdentityHeaderDeviceId(relayRequests[0].auth), desktopDeviceId);
  assert.equal(decodeMemberHeaderDeviceId(relayRequests[0].memberAuth), desktopDeviceId);
  assert.equal(fs.readFileSync(vaultFile, 'utf8'), initialSharing);
  assert.equal(fs.readFileSync(officialFile, 'utf8'), initialOfficial);
});

test('independent Host with distinct device ID revokes Desktop pool using persisted Desktop identity across settings, model/limit, and group mutations', async t => {
  const f = setupFixture(t);
  assert.notEqual(f.hostDeviceId, f.desktopDeviceId);
  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile,
    preserveUnreadable: false,
    ...f.revocation.policy,
  });
  const remoteModelAccess = createRemoteModelAccessStore({
    filePath: () => ownerScopedPath(f.profile, OWNER_A, 'remote-model-access.json'),
    scopeKey: () => OWNER_A,
    withMutation: (providerId, work) => f.revocation.policy.withAvailabilityPolicyMutation(providerId, work),
  });
  const groupStore = createProviderGroupStore({
    withAvailabilityPolicyMutation: (providerId, work) => f.revocation.policy.withAvailabilityPolicyMutation(providerId, work),
  });

  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => false);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, false);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 1);
  assert.equal(f.state.relayRequests[0].url, `${RELAY_BASE}/api/agent-net/sharing/provider-shares/pool/publish`);
  assert.equal(f.state.relayRequests[0].method, 'POST');
  assert.deepEqual(f.state.relayRequests[0].body, { shareId: SHARE_ID, entries: [] });
  assert.equal(decodeIdentityHeaderDeviceId(f.state.relayRequests[0].auth), DESKTOP_DEVICE_ID);
  assert.equal(decodeMemberHeaderDeviceId(f.state.relayRequests[0].memberAuth), DESKTOP_DEVICE_ID);
  assert.equal(f.state.memberResolveCalls, 0);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  await remoteModelAccess.setOwnerTokenLimit(
    PROVIDER_ID,
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 50_000 },
    () => {},
  );
  assert.equal(remoteModelAccess.read(PROVIDER_ID).ownerTokenLimit?.enabled, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 2);
  assert.equal(decodeMemberHeaderDeviceId(f.state.relayRequests[1].memberAuth), DESKTOP_DEVICE_ID);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  await remoteModelAccess.set(PROVIDER_ID, ['model-safe'], undefined, () => {});
  assert.deepEqual(remoteModelAccess.read(PROVIDER_ID).models, ['model-safe']);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 3);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  await groupStore.writeProviderGroup(PROVIDER_ID, null);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 4);

  assert.equal(fs.readFileSync(f.vaultFile, 'utf8'), f.initialVaultCipher);
  assert.equal(fs.readFileSync(f.officialVaultFile, 'utf8'), f.initialOfficialVaultCipher);
});

test('independent Host without valid Desktop official identity retains unrevocable pool record, logs warning, and does not block settings', async t => {
  const missing = setupFixture(t, { seedLegacyRegistration: true, seedDesktopOfficialVault: false });
  assert.notEqual(missing.hostDeviceId, missing.desktopDeviceId);
  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => missing.profile,
    preserveUnreadable: false,
    ...missing.revocation.policy,
  });

  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, true);
  assert.equal(missing.state.relayRequests.length, 0);
  assert.equal(missing.state.legacyApiCalls.length, 1);
  assert.deepEqual(missing.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });
  assert.ok(missing.state.warnings.some(w => w.details?.reason === 'missing' && w.details?.routeDeviceId === DESKTOP_DEVICE_ID));

  missing.revocation.attachDeviceLink(missing.link);
  await missing.revocation.whenIdle();
  assert.equal(missing.state.relayRequests.length, 0);
  assert.deepEqual(missing.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });

  const expired = setupFixture(t, { seedDesktopOfficialVault: 'expired' });
  const expiredSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => expired.profile,
    preserveUnreadable: false,
    ...expired.revocation.policy,
  });
  await expiredSettings.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  assert.equal(expiredSettings.readDeviceLinkSettings(true).remoteControlEnabled, true);
  assert.equal(expired.state.relayRequests.length, 0);
  assert.deepEqual(expired.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });
  assert.ok(expired.state.warnings.some(w => w.details?.reason === 'expired'));

  const rejected = setupFixture(t);
  rejected.state.onRelayFetch = async () => Response.json({ error: { code: 'PERMISSION_DENIED' } }, { status: 403 });
  const rejectedSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => rejected.profile,
    preserveUnreadable: false,
    ...rejected.revocation.policy,
  });
  await rejectedSettings.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  assert.equal(rejectedSettings.readDeviceLinkSettings(true).remoteControlEnabled, true);
  assert.equal(rejected.state.relayRequests.length, 1);
  assert.equal(decodeMemberHeaderDeviceId(rejected.state.relayRequests[0].memberAuth), DESKTOP_DEVICE_ID);
  assert.deepEqual(rejected.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });
  assert.ok(rejected.state.warnings.some(w => /relay rejected original Desktop identity/i.test(w.message)));
});

test('relay failure preserves stale registrations, blocks setting write, and retries cleanly on recovery', async t => {
  const f = setupFixture(t, { seedLegacyRegistration: true });
  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile,
    preserveUnreadable: false,
    ...f.revocation.policy,
  });

  f.state.onRelayFetch = async () => Response.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 });
  await assert.rejects(
    settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => true),
    /INTERNAL_ERROR/,
  );
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, false);
  assert.deepEqual(f.readRegistry(), {
    shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID },
  });

  f.state.onRelayFetch = async () => Response.json({ routes: [] }, { status: 200 });
  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.legacyApiCalls.length, 1);
  assert.ok(f.state.legacyApiCalls[0].signal instanceof AbortSignal);
  assert.equal(f.state.legacyApiCalls[0].skipAutoRefresh, undefined);
  assert.equal(f.state.legacyApiCalls[0].skipSessionInvalidation, undefined);

  const adopted = setupFixture(t, { adoptedDesktopDevice: true });
  adopted.state.onRelayFetch = async () => Response.json({ error: { code: 'PERMISSION_DENIED' } }, { status: 403 });
  await assert.rejects(
    adopted.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'nope'),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(adopted.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });
});

test('offline startup sweep does not block, keeps registrations, and clears them once relay reconnects', async t => {
  const f = setupFixture(t, { seedLegacyRegistration: true, adoptedDesktopDevice: true, initialCurrentMember: false });
  f.state.online = false;
  f.state.onRelayFetch = async () => { throw new Error('ECONNREFUSED'); };

  f.revocation.attachDeviceLink(f.link);
  await f.revocation.whenIdle();

  assert.equal(f.state.memberResolveCalls, 1);
  assert.equal(f.state.warnings.length, 1);
  assert.deepEqual(f.readRegistry(), {
    shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID },
  });

  f.state.onRelayFetch = async () => Response.json({ routes: [] }, { status: 200 });
  f.state.online = true;
  f.emitRelayChanged();
  await f.revocation.whenIdle();

  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 2);
});

test('sweep backoff retries after failure and stops immediately on pause or stop', async () => {
  const timers = new Map<number, { delay: number; work: () => void }>();
  let nextId = 0;
  const fakeTimers: HostAvailabilityRevocationTimers = {
    setTimeout(work, ms) {
      nextId += 1;
      timers.set(nextId, { delay: ms, work });
      return nextId;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  let pending = true;
  let attempts = 0;
  let shouldFail = true;
  const sweep = createHostAvailabilityRevocationSweep({
    hasRegistrations: () => pending,
    async revokeAll() {
      attempts += 1;
      if (shouldFail) throw new Error('relay offline');
      pending = false;
    },
    canRun: () => true,
    captureOwner: () => () => true,
    warn: () => {},
    retryDelaysMs: [100, 200],
    timers: fakeTimers,
  });

  sweep.trigger();
  await sweep.whenIdle();
  assert.equal(attempts, 1);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 100);

  sweep.pause();
  assert.equal(timers.size, 0);

  sweep.trigger();
  await sweep.whenIdle();
  assert.equal(attempts, 2);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 200);

  shouldFail = false;
  const retry = [...timers.values()][0];
  timers.clear();
  retry.work();
  await sweep.whenIdle();
  assert.equal(attempts, 3);
  assert.equal(pending, false);
  assert.equal(timers.size, 0);
  sweep.stop();
});

test('profile hold blocks both requests and disk writes (before and mid-flight), then resumes cleanly after release', async t => {
  const f = setupFixture(t, { seedLegacyRegistration: true });
  const beforeBytes = fs.readFileSync(f.registryPath(), 'utf8');
  f.state.held = true;

  f.revocation.attachDeviceLink(f.link);
  await f.revocation.whenIdle();
  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'should-not-run'),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );

  assert.equal(f.state.identityCardCalls, 0);
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(f.state.legacyApiCalls.length, 0);
  assert.equal(fs.existsSync(f.lockPath()), false);
  assert.equal(fs.readFileSync(f.registryPath(), 'utf8'), beforeBytes);

  f.state.held = false;
  f.state.onIdentityCard = async () => { f.state.held = true; };
  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'should-not-run'),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(fs.readFileSync(f.registryPath(), 'utf8'), beforeBytes);

  f.state.held = false;
  f.state.onIdentityCard = null;
  f.state.onRelayFetch = async () => {
    f.state.held = true;
    return Response.json({ routes: [] }, { status: 200 });
  };
  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'should-not-run'),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(fs.readFileSync(f.registryPath(), 'utf8'), beforeBytes);

  f.state.held = false;
  f.state.onRelayFetch = null;
  f.revocation.trigger();
  await f.revocation.whenIdle();
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('account switch before or mid-flight sends no follow-up request and writes neither owner file', async t => {
  const f = setupFixture(t);
  const beforeBytes = fs.readFileSync(f.registryPath(OWNER_A), 'utf8');

  f.state.onIdentityCard = async () => { f.switchOwner(OWNER_B); };
  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'should-not-run'),
    /Provider share account or region changed|account changed/i,
  );

  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(fs.readFileSync(f.registryPath(OWNER_A), 'utf8'), beforeBytes);
  assert.equal(fs.existsSync(f.registryPath(OWNER_B)), false);
  assert.equal(fs.existsSync(f.lockPath(OWNER_B)), false);
});

test('when no stale registrations exist, startup and settings mutations perform zero vault reads or relay requests', async t => {
  const f = setupFixture(t, { seedPoolRegistration: false, seedLegacyRegistration: false, seedVault: false, seedDesktopOfficialVault: false });
  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile,
    preserveUnreadable: false,
    ...f.revocation.policy,
  });

  f.revocation.attachDeviceLink(f.link);
  await f.revocation.whenIdle();
  assert.equal(f.decryptLog.length, 0);
  assert.equal(f.state.identityCardCalls, 0);
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(f.state.legacyApiCalls.length, 0);
  assert.equal(fs.existsSync(f.lockPath()), false);
  assert.equal(fs.existsSync(f.registryPath()), false);

  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => false);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, false);
  assert.equal(f.decryptLog.length, 0);
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(f.state.legacyApiCalls.length, 0);
});

test('device-link fallback policy path routes !agent-net entries to disableAgentNetPool and respects assertWritable', async t => {
  const f = setupFixture(t);
  let held = true;
  const fallbackPolicy = createAvailabilityPolicy(async () => {
    throw new Error('legacy transport should not run');
  }, {
    disableAgentNetPool: f.revocation.disableAgentNetPool,
    assertWritable: () => { if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); },
  });

  await assert.rejects(
    fallbackPolicy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'nope'),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(fs.existsSync(f.lockPath()), false);

  held = false;
  let saved = false;
  await fallbackPolicy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => { saved = true; });
  assert.equal(saved, true);
  assert.equal(f.state.relayRequests.length, 1);
  assert.equal(decodeMemberHeaderDeviceId(f.state.relayRequests[0].memberAuth), DESKTOP_DEVICE_ID);
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('brief profile hold and release mid-flight aborts stale sweep and preserves desktop-updated registrations until fresh sweep', async t => {
  const f = setupFixture(t);
  let releaseFetch!: () => void;
  const fetchStarted = new Promise<void>(resolve => {
    f.state.onRelayFetch = async () => {
      resolve();
      await new Promise<void>(r => { releaseFetch = r; });
      return Response.json({ routes: [] }, { status: 200 });
    };
  });

  f.revocation.attachDeviceLink(f.link);
  await fetchStarted;

  f.state.held = true;
  f.state.holdGeneration += 1;
  f.revocation.pause();
  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID });
  f.state.held = false;

  assert.equal(f.state.relayRequests[0].aborted, true);
  releaseFetch();
  await f.revocation.whenIdle();

  assert.deepEqual(f.readRegistry(), {
    shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID },
  });

  f.state.onRelayFetch = null;
  f.revocation.trigger();
  await f.revocation.whenIdle();
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.legacyApiCalls.length, 1);
});

test('background sweep forwards abort signal to legacy disableShareAvailability serverApi request and aborts it on profile hold', async t => {
  const f = setupFixture(t, { seedPoolRegistration: false, seedLegacyRegistration: true, seedVault: false, seedDesktopOfficialVault: false });
  let releaseLegacy!: () => void;
  let captured!: CapturedLegacyApiCall;
  const started = new Promise<void>(resolve => {
    f.state.onLegacyApi = async call => {
      captured = call;
      resolve();
      await new Promise<void>(r => { releaseLegacy = r; });
    };
  });

  f.revocation.attachDeviceLink(f.link);
  await started;
  assert.ok(captured.signal instanceof AbortSignal);
  assert.equal(captured.signal.aborted, false);
  assert.equal(captured.aborted, false);

  f.state.held = true;
  f.state.holdGeneration += 1;
  f.revocation.pause();
  assert.equal(captured.signal.aborted, true);
  assert.equal(captured.aborted, true);

  releaseLegacy();
  await f.revocation.whenIdle();
  assert.deepEqual(f.readRegistry(), { shares: { [LEGACY_SHARE_ID]: PROVIDER_ID } });

  f.state.held = false;
  f.state.onLegacyApi = null;
  await f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'saved');
  const interactiveCall = f.state.legacyApiCalls.at(-1);
  assert.ok(interactiveCall?.signal instanceof AbortSignal);
  assert.equal(interactiveCall.aborted, false);
  assert.equal(interactiveCall.skipAutoRefresh, undefined);
  assert.equal(interactiveCall.skipSessionInvalidation, undefined);
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('interactive availability mutation is fenced by holdGeneration and aborts in-flight revocation on brief profile hold and release', async t => {
  const f = setupFixture(t, { seedLegacyRegistration: true });
  let releaseFetch!: () => void;
  const fetchStarted = new Promise<void>(resolve => {
    f.state.onRelayFetch = async () => {
      resolve();
      await new Promise<void>(r => { releaseFetch = r; });
      return Response.json({ routes: [] }, { status: 200 });
    };
  });

  let workRan = false;
  const mutationPromise = f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => {
    workRan = true;
    return 'saved';
  });
  await fetchStarted;

  f.state.held = true;
  f.state.holdGeneration += 1;
  f.revocation.pause();
  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID });
  f.state.held = false;

  assert.equal(f.state.relayRequests[0].aborted, true);
  releaseFetch();
  await assert.rejects(mutationPromise, /HOST_REQUEST_INTERRUPTED/);
  assert.equal(workRan, false);
  assert.equal(f.state.legacyApiCalls.length, 0);
  assert.deepEqual(f.readRegistry(), {
    shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID },
  });

  f.state.onRelayFetch = null;
  const saved = await f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => {
    workRan = true;
    return 'saved';
  });
  assert.equal(saved, 'saved');
  assert.equal(workRan, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('background sweep sets skipAutoRefresh and skipSessionInvalidation on legacy disableShareAvailability while interactive mutations stay foreground', async t => {
  const f = setupFixture(t, { seedPoolRegistration: false, seedLegacyRegistration: true, seedVault: false, seedDesktopOfficialVault: false });

  f.revocation.attachDeviceLink(f.link);
  await f.revocation.whenIdle();
  assert.equal(f.state.legacyApiCalls.length, 1);
  assert.equal(f.state.legacyApiCalls[0].skipAutoRefresh, true);
  assert.equal(f.state.legacyApiCalls[0].skipSessionInvalidation, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });

  f.seedRegistrations({ [LEGACY_SHARE_ID]: PROVIDER_ID });
  await f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'saved');
  assert.equal(f.state.legacyApiCalls.length, 2);
  assert.equal(f.state.legacyApiCalls[1].skipAutoRefresh, undefined);
  assert.equal(f.state.legacyApiCalls[1].skipSessionInvalidation, undefined);
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('unauthenticated startup does not permanently drop sweep and clears registrations once auth becomes ready', async t => {
  const f = setupFixture(t);
  f.state.authenticated = false;

  f.revocation.attachDeviceLink(f.link);
  await f.revocation.whenIdle();
  assert.equal(f.state.relayRequests.length, 0);
  assert.deepEqual(f.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });

  f.state.authenticated = true;
  f.revocation.trigger();
  await f.revocation.whenIdle();
  assert.equal(f.state.relayRequests.length, 1);
  assert.equal(decodeMemberHeaderDeviceId(f.state.relayRequests[0].memberAuth), DESKTOP_DEVICE_ID);
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('corrupted registry or sharing vault fails closed and preserves files instead of overwriting', async t => {
  const f = setupFixture(t);
  const badSchema = JSON.stringify({ shares: 'invalid' });
  f.state.onRelayFetch = async () => {
    fs.writeFileSync(f.registryPath(), badSchema, 'utf8');
    return Response.json({ routes: [] }, { status: 200 });
  };

  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'nope'),
    /Shared standby registrations could not be read/,
  );
  assert.equal(fs.readFileSync(f.registryPath(), 'utf8'), badSchema);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  const corruptText = '{corrupted-by-other-process';
  f.state.onRelayFetch = async () => {
    fs.writeFileSync(f.registryPath(), corruptText, 'utf8');
    return Response.json({ routes: [] }, { status: 200 });
  };

  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'nope'),
    /unreadable; refusing to overwrite it/,
  );
  assert.equal(fs.readFileSync(f.registryPath(), 'utf8'), corruptText);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  f.state.onRelayFetch = null;
  fs.writeFileSync(f.vaultFile, 'corrupt-sharing-vault', 'utf8');
  await assert.rejects(
    f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'nope'),
    /AGENT_NET_SHARING_VAULT_UNREADABLE|bad cipher/,
  );
  assert.deepEqual(f.readRegistry(), { shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID } });
});
