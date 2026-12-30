import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { publishSharingVault, type SharingVaultCodec, type SharingVaultFile } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createAvailabilityPolicy } from '../../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { createProviderGroupStore } from '../../../../desktop/src/main/provider-group/storeCore.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHostServerApi } from '../../server-api.js';
import { createHostAvailabilityRevocation, type HostAvailabilityRevocationDeviceLink } from '../../assembly/agent-net-pool-revoke.js';
import { createHostAvailabilityRevocationSweep, type HostAvailabilityRevocationTimers } from './agentNetPoolRevokeCore.js';

const RELAY_BASE = 'https://relay.test.invalid';
const AUTH_BASE = 'https://auth.test.invalid';
const DEVICE_ID = 'device-pool-owner';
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

function makeMemberClient(owner: string, deviceId: string, root: ReturnType<typeof generateIdentity>, base = RELAY_BASE) {
  const identity = generateIdentity(deviceId);
  const certificate = issueCertificate(root.signingPrivateKey, {
    networkId: `account:${owner}`,
    subject: owner,
    identity,
    role: 'owner',
    lifetimeMs: 60 * 60_000,
  });
  return new AgentNetClient(base, identity, certificate, root.signingKey);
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

function setupFixture(t: TestContext, options: {
  seedPoolRegistration?: boolean;
  seedLegacyRegistration?: boolean;
  seedVault?: boolean;
  initialCurrentMember?: boolean;
} = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pool-revoke-')));
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', OWNER_A, true);

  const root = generateIdentity('network-root');
  const memberClient = makeMemberClient(OWNER_A, DEVICE_ID, root);
  const decryptLog: string[] = [];
  const codec = makeCodec(decryptLog);

  const route: AgentNetSharingRoute = {
    v: 2,
    kind: 'provider-share',
    resourceId: SHARE_ID,
    server: RELAY_BASE,
    networkId: `account:${OWNER_A}`,
    rootPublicKey: root.signingKey,
    hostDeviceId: DEVICE_ID,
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
    deviceId: DEVICE_ID as string | null,
    authenticated: true,
    held: false,
    holdGeneration: 0,
    online: true,
    useCurrentMember: options.initialCurrentMember !== false,
    memberResolveCalls: 0,
    identityCardCalls: 0,
    legacyDisableCalls: [] as string[],
    legacyDisableOptions: [] as Array<{ signal?: AbortSignal; background?: boolean } | undefined>,
    relayRequests: [] as Array<{ url: string; method: string; body: unknown; auth: string | null; memberAuth: string | null; aborted: boolean }>,
    warnings: [] as Array<{ message: string; details?: Record<string, unknown> }>,
    onMemberResolve: null as ((check: () => void) => Promise<void> | void) | null,
    onIdentityCard: null as ((check: () => void) => Promise<void> | void) | null,
    onRelayFetch: null as ((url: string, init: RequestInit, beforeDispatch: () => void) => Promise<Response>) | null,
    onLegacyDisable: null as ((shareId: string, options?: { signal?: AbortSignal; background?: boolean }) => Promise<void>) | null,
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
      currentMember: () => (state.useCurrentMember ? memberClient : null),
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
      return memberClient;
    },
  };

  const serverApi = createHostServerApi({
    token: () => 'synthetic-session-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'zh-CN',
  });

  const revocation = createHostAvailabilityRevocation({
    profile,
    owner: () => state.owner,
    deviceId: () => state.deviceId,
    codec: () => codec,
    authApiBaseUrl: () => AUTH_BASE,
    serverApi: (async (endpoint: string, init: { beforeDispatch?: () => void }) => {
      if (endpoint === '/api/me/identity-card') {
        init.beforeDispatch?.();
        state.identityCardCalls += 1;
        await state.onIdentityCard?.(() => init.beforeDispatch?.());
        init.beforeDispatch?.();
        return { card: fakeJwt(), expiresAt: new Date(Date.now() + 120_000).toISOString() };
      }
      return serverApi(endpoint, init as never);
    }) as typeof serverApi,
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
    async disableShareAvailability(shareId, options) {
      assertWritable();
      state.legacyDisableCalls.push(shareId);
      state.legacyDisableOptions.push(options);
      if (state.onLegacyDisable) await state.onLegacyDisable(shareId, options);
    },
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
    vaultFile,
    initialVaultCipher,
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

test('stale !agent-net pool registrations clear across settings, model/limit, and provider-group mutations without modifying vault', async t => {
  const f = setupFixture(t);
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
  assert.ok(f.state.relayRequests[0].auth?.startsWith('AgentNetIdentity '));
  assert.ok(f.state.relayRequests[0].memberAuth && f.state.relayRequests[0].memberAuth.length > 0);

  f.seedRegistrations({ [`!agent-net:${SHARE_ID}`]: PROVIDER_ID });
  await remoteModelAccess.setOwnerTokenLimit(
    PROVIDER_ID,
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 50_000 },
    () => {},
  );
  assert.equal(remoteModelAccess.read(PROVIDER_ID).ownerTokenLimit?.enabled, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.equal(f.state.relayRequests.length, 2);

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

  f.state.onRelayFetch = async () => Response.json({ error: { code: 'PERMISSION_DENIED' } }, { status: 403 });
  await assert.rejects(
    settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => true),
    /PERMISSION_DENIED/,
  );
  assert.deepEqual(f.readRegistry(), {
    shares: { [`!agent-net:${SHARE_ID}`]: PROVIDER_ID, [LEGACY_SHARE_ID]: PROVIDER_ID },
  });

  f.state.onRelayFetch = async () => Response.json({ routes: [] }, { status: 200 });
  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, true);
  assert.deepEqual(f.readRegistry(), { shares: {} });
  assert.ok(f.state.legacyDisableCalls.includes(LEGACY_SHARE_ID));
  assert.equal(f.state.legacyDisableOptions.at(-1), undefined);
});

test('offline startup sweep does not block, keeps registrations, and clears them once relay reconnects', async t => {
  const f = setupFixture(t, { seedLegacyRegistration: true, initialCurrentMember: false });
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
  assert.equal(f.state.legacyDisableCalls.length, 0);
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
  const f = setupFixture(t, { seedPoolRegistration: false, seedLegacyRegistration: false, seedVault: false });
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
  assert.equal(f.state.legacyDisableCalls.length, 0);
  assert.equal(fs.existsSync(f.lockPath()), false);
  assert.equal(fs.existsSync(f.registryPath()), false);

  await settingsStore.updateDeviceLinkSetting('remoteControlEnabled', () => false);
  assert.equal(settingsStore.readDeviceLinkSettings(true).remoteControlEnabled, false);
  assert.equal(f.decryptLog.length, 0);
  assert.equal(f.state.relayRequests.length, 0);
  assert.equal(f.state.legacyDisableCalls.length, 0);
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
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('brief profile hold and release mid-flight aborts stale sweep and preserves desktop-updated registrations until fresh sweep', async t => {
  const f = setupFixture(t);
  let releaseFetch!: () => void;
  const fetchStarted = new Promise<void>(resolve => {
    f.state.onRelayFetch = async (_url, _init) => {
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
  assert.ok(f.state.legacyDisableCalls.includes(LEGACY_SHARE_ID));
  const sweepLegacyOptions = f.state.legacyDisableOptions.at(-1);
  assert.equal(sweepLegacyOptions?.background, true);
  assert.ok(sweepLegacyOptions?.signal instanceof AbortSignal);
});

test('background sweep forwards abort signal and background flag to legacy disableShareAvailability while interactive mutations stay foreground', async t => {
  const f = setupFixture(t, { seedPoolRegistration: false, seedLegacyRegistration: true, seedVault: false });
  let releaseLegacy!: () => void;
  let capturedSignal: AbortSignal | undefined;
  let capturedBackground: boolean | undefined;
  const started = new Promise<void>(resolve => {
    f.state.onLegacyDisable = async (_shareId, options) => {
      capturedSignal = options?.signal;
      capturedBackground = options?.background;
      resolve();
      await new Promise<void>(r => { releaseLegacy = r; });
    };
  });

  f.revocation.attachDeviceLink(f.link);
  await started;
  assert.equal(capturedBackground, true);
  assert.ok(capturedSignal instanceof AbortSignal);
  assert.equal(capturedSignal.aborted, false);

  f.state.held = true;
  f.state.holdGeneration += 1;
  f.revocation.pause();
  assert.equal(capturedSignal.aborted, true);

  releaseLegacy();
  await f.revocation.whenIdle();
  assert.deepEqual(f.readRegistry(), { shares: { [LEGACY_SHARE_ID]: PROVIDER_ID } });

  f.state.held = false;
  f.state.onLegacyDisable = null;
  await f.revocation.policy.withAvailabilityPolicyMutation(PROVIDER_ID, async () => 'saved');
  assert.equal(f.state.legacyDisableOptions.at(-1), undefined);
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
  assert.deepEqual(f.readRegistry(), { shares: {} });
});

test('corrupted or invalid-schema registry file between read and atomic prune is preserved instead of overwritten', async t => {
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
});
