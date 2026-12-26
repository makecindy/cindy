import '../boot-settings.ts';
import { randomUUID } from 'node:crypto';
import { bindExecutorStandby, type StandbyConnection } from './provider-share-actions.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostStandbyUsage, type HostStandbyUsageScope } from './provider-share-standby-usage.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { MetadataContinuityReader, PROVIDER_SHARE_RELAY_CAPABILITY, providerShareGuestPeer, type DeviceLinkClient } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createBroadcastTap } from '../../../desktop/src/main/device-link/broadcastTapCore.js';
import { createInboundDispatch, type InboundDispatchPorts } from '../../../desktop/src/main/device-link/dispatch.js';
import { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import {
  pruneProviderShareReshares, readProviderShareReshares, syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareVisibilityStore } from '../../../desktop/src/main/device-link/providerShareVisibility.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import type { ReconnectGateTimers } from '../agent/wave4/providerShareReconnectGateCore.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostPartyUsageGrant, createHostShareAttribution } from './provider-share-attribution.js';
import { wireHostShares } from './provider-share-command.js';
import { createHostShareGuestRuntime, type HostShareGuestRuntime, type HostShareGuestJournalSources } from './provider-share-guest-runtime.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';
import { linkedSharesFile } from './provider-share-linked-host.js';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerInbound, type OwnerInboundShareSession } from './provider-share-owner-inbound.js';

const DEVICE = 'host-integration-device';
const SHARE = 'share-a';
const MEMBER = 'member-a';
const PROVIDER = 'anthropic';
const JOINED = '2026-12-01T00:00:00.000Z';
const GUEST = providerShareGuestPeer(SHARE, MEMBER, 'guest-pc');
const insightsRequest = { version: 1, includeUsage: true };
const view = {
  id: PROVIDER, name: 'Anthropic', agents: ['claude-code'], connected: true, auth: { method: 'oauth', native: 'claude' },
  models: { 'claude-code': [{ id: 'opus', name: 'opus', disabled: false, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} },
} as unknown as ProviderView;

async function until(predicate: () => boolean, rounds = 200) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return predicate();
}

let counter = 0;

type Login = Parameters<typeof bindExecutorStandby>[0];
type Attach = (context: Login, root: string) => StandbyConnection;

interface ComposeOptions {
  members?: Array<{ memberId: string; status: string; joinedAt?: string }>;
  readProviders?: () => Promise<ProviderView[]>;
  timers?: ReconnectGateTimers;
  onPurgeTranscripts?: (hostSessionIds: readonly string[], nativeIds: readonly string[]) => Promise<void> | void;
  onAbortGuests?: () => Promise<void> | void;
  onPurgeControllers?: (
    remote: ReturnType<typeof createRemoteAgentHost>,
    match: (controller: string) => boolean,
    strict?: boolean,
    guard?: () => void,
  ) => Promise<void>;
}

function compose(t: TestContext, existing?: { dir: string; owner: string }, standby?: Attach, options: ComposeOptions = {}) {
  const dir = existing?.dir ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-guest-integration-')));
  const owner = existing?.owner ?? 'integration-owner-' + ++counter;
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', owner, true);
  const state = {
    connected: true, authenticated: true, held: false, hold: 0, boundary: false, policy: 0, modelPolicy: 0, online: true,
    onlyRecovery: false, blocked: false, listFail: false, listHold: null as Promise<void> | null, listReads: 0,
    status: 'active', aborts: 0, abortFailRemaining: 0,
    members: options.members ? options.members.map(m => ({ ...m })) : null as Array<{ memberId: string; status: string; joinedAt?: string }> | null,
  };
  let recovering = () => false;
  const relayListeners = new Set<() => void>();
  const boundaries = new Set<() => void>();
  const membershipListeners = new Set<(member: { shareId: string; memberId: string }) => void>();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected request ' + url);
    state.listReads++;
    const status = state.status;
    const hold = !state.onlyRecovery || recovering() ? state.listHold : null;
    if (hold) state.blocked = true;
    if (hold) await hold;
    if (state.listFail) throw new Error('owner list offline');
    const members = state.members
      ? state.members.map(entry => ({
        memberId: entry.memberId, displayName: 'Guest ' + entry.memberId, avatarUrl: null, region: 'global',
        status: entry.status, joinedAt: entry.joinedAt ?? JOINED,
      }))
      : [{ memberId: MEMBER, displayName: 'Guest', avatarUrl: null, region: 'global', status, joinedAt: JOINED }];
    return Response.json({ shares: [{
      shareId: SHARE, providerId: PROVIDER, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED, requests: [],
      members,
    }] });
  });

  const lease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const lists = {
    serverApi: createHostServerApi({ token: () => 'synthetic-integration-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global' as const,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => state.policy,
  };
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, `${owner}-models.json`), scopeKey: () => owner });
  const unsubModels = models.subscribe(() => { state.modelPolicy++; });
  const visibility = createProviderShareVisibilityStore({ filePath: () => path.join(dir, `${owner}-visibility.json`), scopeKey: () => owner });

  let shareKey: () => string | null = () => null;
  const captureOwner = () => {
    const at = shareKey();
    return () => { if (!at || shareKey() !== at) throw new Error('retired owner'); };
  };
  const journal: HostShareGuestJournalSources = {
    captureOwner, policyRevision: () => state.policy + state.modelPolicy, executorAllowed: () => false, targetAllowed: () => false, standbyLimit: () => 1,
    transport: {
      async forget(_device, _request, guard) { guard.check(); return true; },
      async renew() { throw new Error('unexpected renewal'); },
      async grant() {}, async disarm() {}, async revoke() {}, async revokePair() {},
    },
  };
  const execution = {
    models, captureOwner, ownerLifetime: getDataOwnerLifetime, policyRevision: () => state.policy + state.modelPolicy,
    readProviders: options.readProviders ?? (async () => [view]), providerAllowed: (id: string) => id === PROVIDER, modelAvailable: () => true,
    reshares: {
      read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
      requested() {}, changed() {}, async abortRuns() {}, warn() {},
    },
  };

  const vaultState = { key: 'vault-key', writes: 0 };
  const codec = {
    encrypt(plain: string) { vaultState.writes++; return vaultState.key + ':' + Buffer.from(plain).toString('base64'); },
    decrypt(cipher: string) {
      if (!cipher.startsWith(vaultState.key + ':')) throw new Error('unreadable');
      return Buffer.from(cipher.slice(vaultState.key.length + 1), 'base64').toString();
    },
  };
  const api = {
    base: 'https://relay.example', certificate: { networkId: 'account:owner', deviceId: DEVICE, signature: 'sig' },
    identity: { deviceId: DEVICE }, rootPublicKey: generateIdentity('network').signingKey,
    async request(method: string, route: string) {
      if (method === 'GET' && route === '/grants') return { grants: [] };
      throw new Error('unexpected grant request');
    },
  } as unknown as AgentNetClient;
  const admissionLease = { profile: dir, assertCurrent() {} };

  let guestRuntime!: HostShareGuestRuntime;
  const service = wireHostShares({
    lifecycle: {
      userDataDir: dir, connected: () => state.connected,
      onBoundary(listener) { boundaries.add(listener); return () => { boundaries.delete(listener); }; },
      onMembershipChange(listener) { membershipListeners.add(listener); return () => { membershipListeners.delete(listener); }; },
      lists,
      owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
      directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
    },
    authority: { lease: () => lease, leaseProfile: () => dir },
    quota: { quota: { result: async providerId => ({ providerId }) as never } },
    relay: {
      online: () => state.online,
      onChanged(listener) { relayListeners.add(listener); return () => { relayListeners.delete(listener); }; },
      ...(options.timers ? { timers: options.timers } : {}),
      warn() {},
    },
  }, {
    admission: () => admissionLease, partyGrant: createHostPartyUsageGrant, writer: createHostShareWriter,
    deliveryScope: shareDeliveryScope,
    standby: standby && (context => standby(context, dir)),
    attribution: input => createHostShareAttribution({
      ...input, selfDeviceId: () => DEVICE, session: { providerOf: () => PROVIDER, bindingOf: () => null },
      recordFailed() {},
    }),
    vault: {
      linkedSharesFile, codec: () => codec,
      routes: {
        network: {
          service: () => null, encryptedActive: () => false, allowLegacy: () => true, member: () => null,
          realm: 'global', serverRoot: 'https://relay.example', app: 'cindy', displayName: () => null,
          fetch: async () => { throw new Error('no transport'); },
          createWebSocket: () => { throw new Error('no socket'); },
          identityCard: async () => { throw new Error('no identity card'); },
        },
        legacy() { throw new Error('no legacy'); },
        extras: { failed(error) { throw error; }, identityCard: async () => 'fake' },
      },
      linked: {
        createLinked: inputs => createProviderShareLinkedHost(inputs),
        member: () => api, official: () => 'https://relay.example', realm: () => 'global', supportsLinked: () => true,
        now: () => Date.now(),
        schedule: () => () => {}, retryFailed() {},
        executors: { invalidate() {} },
        business: () => ({ async request() { return {}; }, close() {} }),
      },
    },
    guests: (attribution, binding) => guestRuntime = createHostShareGuestRuntime({
      ...binding,
      runHost: () => host,
      access: gated => {
        let entry: { key: string; scope: HostShareOwnerAccessScope } | null = null;
        return createHostProviderShareOwnerAccess(() => {
          const key = shareKey();
          if (!key) return (entry = null);
          if (entry?.key !== key) {
            entry = { key, scope: {
              lifecycle: gated, models, scopeKey: () => key, captureOwner, policyRevision: () => state.policy + state.modelPolicy, remoteControlEnabled: () => true,
              insights: {
                ...attribution.insights(),
                owner: () => ({ displayName: 'Owner', avatarUrl: null }),
                visibility,
                pricing: { gateway: async () => null, reference: () => { throw new Error('unused'); }, overrides: () => ({}) },
                modelAvailable: () => true,
                quota: {
                  quotaAccounts: {
                    reader: new MetadataContinuityReader({ retryable: () => false }),
                    captureScope() {
                      const assertCurrent = captureOwner();
                      return { key, current: () => { try { assertCurrent(); return true; } catch { return false; } },
                        signalingAvailable: () => true, assertCurrent };
                    },
                    async accounts() { return [{ state: 'ready', updatedAt: 1, windows: [], balance: null }]; },
                  },
                  readGroup: () => null,
                  async remoteAccounts() { throw new Error('unexpected remote quota'); },
                },
              },
            } };
          }
          return entry.scope;
        });
      },
      execution: () => execution,
      journal: () => journal,
      warn() {},
    }),
  });
  shareKey = () => service.current()?.command.lifecycle.runtimeKey() ?? null;
  recovering = () => guestRuntime.admission.state().phase === 'recovering';
  const host = (() => {
    const remote = createRemoteAgentHost({
      ...guestRuntime.guest, isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unexpected start'); },
      captureOwner: () => shareKey() ?? 'held', isOwnerCurrent: at => at === shareKey(),
      isControllerAuthorized: id => guestRuntime.admission.access.guestAccess(id) !== null,
      controllerTrust: () => 'guest', runsRoot: path.join(dir, 'remote-agent'),
      async purgeHostedTranscripts(hostSessionIds, nativeIds) {
        await options.onPurgeTranscripts?.(hostSessionIds, nativeIds);
      },
    });
    return {
      remote,
      activeControllers: () => remote.activeControllers(),
      async abortControllers(match: (controller: string) => boolean) {
        if (match(GUEST)) state.aborts++;
        await options.onAbortGuests?.();
        if (state.abortFailRemaining > 0) {
          state.abortFailRemaining--;
          throw new Error('simulated guest abort failure');
        }
        await remote.abortControllers(match);
      },
      purgeControllers: (match: (controller: string) => boolean, strict?: boolean, guard?: () => void) =>
        options.onPurgeControllers
          ? options.onPurgeControllers(remote, match, strict, guard)
          : remote.purgeControllers(match, strict, guard),
    };
  })();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    unsubModels();
    await service.close();
    host.remote.dispose();
  };
  t.after(async () => {
    await stop();
    if (!existing) {
      commitVolatileAppSession('signed-out', null, true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir, owner, state, service, models, writer: service.writer, attribution: service.attribution, guestRuntime, hostRemote: host.remote, stop,
    get command() { return service.current()!.command; },
    get ledger() { return service.usage; },
    get vault() { return service.current()!.vault; },
    admitted: () => 'access' in guestRuntime.admission.view.guestAccess(GUEST),
    hold(value: boolean) { state.held = value; state.hold++; for (const listener of [...boundaries]) listener(); },
    bumpPolicy() { state.policy++; for (const listener of [...boundaries]) listener(); },
    memberChanged(member: { shareId: string; memberId: string }) { for (const listener of [...membershipListeners]) listener(member); },
    relay(online: boolean) { state.online = online; for (const listener of [...relayListeners]) listener(); },
    insights: () => guestRuntime.admission.access.insights!(GUEST, insightsRequest),
    insightsCurrent: (result: unknown) => guestRuntime.admission.access.insightsCurrent!(GUEST, result),
  };
}

test('the real reconnect gate closes B11 admission and B9 insights on a relay drop and only reopens after a fresh owner list', async t => {
  const f = compose(t);
  assert.ok(await f.service.start());
  assert.equal(f.admitted(), true);
  assert.equal(f.attribution.insights().usage, f.ledger.views.usageStore(), 'B9 insights read the same B6 usage instance');
  const result = await f.insights();
  const old = f.command.lifecycle.captureExecutionGuest(GUEST);
  assert.equal(f.insightsCurrent(result), true);

  f.relay(false);
  assert.equal(f.admitted(), false);
  assert.equal(f.insightsCurrent(result), false);
  await assert.rejects(f.insights());
  assert.ok(await until(() => f.state.aborts > 0), 'the gate aborted guest runs on the same runHost');

  f.state.listFail = true;
  const reads = f.state.listReads;
  f.relay(true);
  assert.ok(await until(() => f.state.listReads >= reads + 2), 'the gate refreshed the owner list after reconnecting');

  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.admitted(), false);
  f.state.listFail = false;
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.admitted());
  assert.equal(f.guestRuntime.admission.state().phase, 'ready');
  assert.throws(() => old.assertCurrent());
  f.command.lifecycle.captureExecutionGuest(GUEST).assertCurrent();
  assert.equal(f.insightsCurrent(await f.insights()), true);
});

test('the same B11 runtime refuses admission until the new writer settles B7', async t => {
  const f = compose(t);
  assert.ok(await f.service.start());
  const grant = f.guestRuntime.admission.view.captureGuest(GUEST);
  const result = await f.insights();
  const journal = f.guestRuntime.journal();
  const old = f.command;
  const generation = f.writer.state().generation;
  f.state.listFail = true;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false);
  assert.ok(f.writer.state().generation > generation);
  assert.equal(f.service.guests, f.guestRuntime);
  assert.equal(f.vault.awaitingRoster(), true);
  assert.equal(f.admitted(), false);
  assert.throws(() => grant.assertCurrent());
  assert.equal(f.insightsCurrent(result), false);
  assert.throws(f.service.current()!.guest);
  assert.equal(await f.vault.admission({
    id: 'req', kind: 'provider-share', resourceId: SHARE, networkId: 'account:owner', hostDeviceId: DEVICE,
    scope: { memberId: MEMBER, guestSubject: 'guest', memberVersion: 1 }, guestDeviceId: 'guest-pc',
    guestSigningKey: 'k', guestTransportKey: 'k', requestedAt: 1, expiresAt: Date.now() + 60_000,
  } as never, () => {}), false, 'B7 also refuses linked admission before its refresh');
  const reads = f.state.listReads;
  f.state.listFail = false;
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.state.listReads > reads);
  assert.equal(f.vault.awaitingRoster(), false);
  assert.ok(f.admitted());
  assert.equal(f.ledger.state().ready, true);
  assert.notEqual(f.guestRuntime.journal(), journal);
  assert.throws(() => grant.assertCurrent());
  assert.equal(f.insightsCurrent(result), false);
  assert.equal(f.service.current()!.guest(), f.guestRuntime.guest);
  assert.throws(() => old.lifecycle.captureGuest(GUEST));
  f.command.lifecycle.captureGuest(GUEST).assertCurrent();
});

test('generation zero after a restart requires fresh authoritative reads and recovery', async t => {
  const first = compose(t);
  assert.ok(await first.service.start());
  await first.stop();
  const f = compose(t, { dir: first.dir, owner: first.owner });
  assert.equal(f.writer.state().generation, 0);
  const held = Promise.withResolvers<void>();
  f.state.listHold = held.promise;
  const starting = f.service.start();
  assert.ok(await until(() => f.state.listReads > 0));
  assert.equal(f.vault.awaitingRoster(), false);
  assert.equal(f.admitted(), false);
  f.state.listFail = true;
  held.resolve();
  f.state.listHold = null;
  assert.equal(await starting, false);
  assert.equal(f.admitted(), false);
  f.state.listFail = false;
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.admitted());
});

test('policy changes during recovery invalidate it and the new scope observes a paused member', async t => {
  const f = compose(t);
  const held = Promise.withResolvers<void>();
  f.state.listHold = held.promise;
  f.state.onlyRecovery = true;
  const starting = f.service.start();
  assert.ok(await until(() => f.state.blocked));
  assert.equal(f.guestRuntime.admission.state().phase, 'recovering');
  f.bumpPolicy();
  held.resolve();
  f.state.listHold = null;
  assert.equal(await starting, false);
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.admitted());
  f.state.status = 'paused';
  f.bumpPolicy();
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);
});

test('a read started before recovery cannot admit a member the server has since paused', async t => {
  const f = compose(t);
  const held = Promise.withResolvers<void>();
  f.state.listHold = held.promise;
  const starting = f.service.start();
  assert.ok(await until(() => f.state.listReads > 0));
  f.state.status = 'paused';
  assert.equal(f.admitted(), false);
  f.state.listHold = null;
  held.resolve();
  await starting;
  assert.equal(f.admitted(), false);
  assert.ok(f.state.listReads >= 2);
});

test('revoking then reauthorizing the same member never revives guest grants or insight replies', async t => {
  const f = compose(t);
  assert.ok(await f.service.start());
  const guest = f.guestRuntime.admission.view.captureGuest(GUEST);
  const command = f.command.lifecycle.captureGuest(GUEST);
  const result = await f.insights();
  f.state.status = 'paused';
  assert.ok(await f.service.current()!.refresh());
  assert.equal(f.admitted(), false);
  assert.throws(() => guest.assertCurrent());
  assert.throws(() => command.assertCurrent());
  assert.equal(f.insightsCurrent(result), false);
  f.state.status = 'active';
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.admitted());
  f.guestRuntime.admission.view.captureGuest(GUEST).assertCurrent();
  assert.throws(() => guest.assertCurrent());
  assert.throws(() => command.assertCurrent());
  assert.equal(f.insightsCurrent(result), false);
});

const samples = [{ model: 'opus', turns: 1, inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }];
const remote = providerShareGuestPeer('delegated', 'member', 'guest-pc');

function executor(t: TestContext) {
  const sent: { generation: string; sequence: number; turns: number }[] = [];
  let before = async () => {};
  let after: () => void = () => {};
  let now = Date.now();
  let active!: ReturnType<typeof attach>;
  function attach(context: Login, dir: string) {
    const { signal, check, owner, device } = context;
    const guard = { signal, check, current: check };
    const refuse = async (): Promise<never> => { throw new Error('unexpected standby call'); };
    const scope: Parameters<typeof createHostShareLease>[0] = {
      signal, owner, device, control: () => ({ enabled: true, epoch: 1, revoked: () => false }),
      provider: () => ({ allowed: true, epoch: 'v1' }), fence: () => 'none', proof: () => null,
      check: refuse, running: async () => new Map(), origin(_peer, _session, _owner, admit) { admit(); },
      receive: refuse, suppress() { assert.fail(); }, availability: { prepare: refuse, accept: refuse, complete: refuse },
    };
    const clock = () => now;
    const leases = createHostShareLease(scope, () => signal.aborted ? null : scope, { wall: clock, mono: clock });
    let queue!: ReturnType<typeof createHostStandbyUsage>;
    const connection = bindExecutorStandby<typeof samples>(context, {
      endpoint: () => PARITY_ENDPOINT,
      files: () => ({
        members: path.join(dir, owner, 'provider-share-standby-members.json'),
        usage: path.join(dir, owner, 'provider-share-standby-usage.json'),
      }),
      leases,
      queue(input) {
        const usage: HostStandbyUsageScope = {
          ...input, io: createNodeStandbyFileIo(() => input.file),
          async send(share, entry, options) {
            await before();
            options.beforeSend();
            assert.equal(share, 'delegated');
            sent.push({ generation: entry.generation, sequence: entry.sequence, turns: entry.totals.turns });
            after();
          },
        };
        return queue = createHostStandbyUsage(usage, () => input.current() ? usage : null, clock);
      },
      guests(input) {
        const members = createHostStandbyMembers(createNodeStandbyFileIo(() => input.file));
        const login = {
          ...input, ...members.ports, route: () => null, enabled: () => true,
          prepare: refuse, accept: refuse, complete: refuse, cleanup: refuse,
        };
        return createHostStandbyGuests(login, () => input.current() ? login : null, () => leases);
      },
      reconnect: ports => createHostStandbyReconnect({ ...ports, warn() {} }),
    });
    async function turn() {
      const generation = randomUUID();
      const source = 'other-host';
      await leases.applyAvailability(source, {
        op: 'delegate', action: 'grant', shareId: 'delegated', memberId: 'member', guestDeviceId: 'guest-pc',
        sessionId: 'main', providerId: PROVIDER, model: 'opus', generation, cleanupEpoch: 3,
      }, { active: true, ownerDeviceId: source, generation, expiresAt: now + 60000 }, guard);
      const record = connection.capture(remote, 'main');
      assert.ok(record);
      const nonce = leases.leases()[0].nonce;
      return { record, generation, revoke: () => leases.invalidate(remote, 'main', nonce, guard) };
    }
    return { connection, turn, queued: () => queue.queued() };
  }
  const f = compose(t, undefined, (context, dir) => (active = attach(context, dir)).connection);
  return {
    f, sent, live: () => active, expire: () => { now += 360001; },
    afterSend(callback: () => void) { after = callback; },
    block(callback: () => Promise<void>) { before = callback; },
  };
}

test('the standby receipt belongs to the executing lease even across revocation, regrant and relay recovery', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const { connection, turn, queued } = x.live();
  assert.equal(connection.capture(remote, 'main'), null);
  const first = await turn();
  assert.equal(connection.capture(GUEST, 'main'), null);
  assert.equal(connection.capture(remote, 'other'), null);
  first.revoke();
  assert.equal(connection.capture(remote, 'main'), null);
  const second = await turn();
  f.relay(false);
  await first.record(samples);
  second.revoke();
  assert.equal(queued(), 1);
  assert.deepEqual(sent, []);
  x.expire();
  await assert.rejects(first.record(samples));
  await assert.rejects(second.record(samples));
  f.state.listFail = true;
  f.relay(true);
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);
  assert.throws(() => f.command.lifecycle.captureExecutionGuest(GUEST));
  assert.equal(queued(), 0);
  assert.deepEqual(sent, [{ generation: first.generation, sequence: 1, turns: 1 }]);
  f.state.listFail = false;
  assert.ok(await f.service.current()!.refresh());
  assert.ok(f.admitted());
  assert.equal(sent.length, 1);
});

test('new writer drains pending executor usage with no live lease, but cannot reuse a retired recorder', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const old = x.live();
  const task = await old.turn();
  task.revoke();
  f.relay(false);
  await task.record(samples);
  assert.equal(old.queued(), 1);
  const generation = f.writer.state().generation;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false);
  assert.ok(f.writer.state().generation > generation);
  assert.equal(f.admitted(), false);
  await assert.rejects(task.record(samples));
  assert.notEqual(x.live(), old);
  assert.equal(x.live().connection.capture(remote, 'main'), null);
  assert.equal(x.live().queued(), 1);
  f.relay(true);
  assert.ok(await f.service.current()!.settled());
  assert.ok(f.admitted());
  assert.equal(x.live().queued(), 0);
  assert.deepEqual(sent, [{ generation: task.generation, sequence: 1, turns: 1 }]);
});

test('a disconnected relay cancels a stale beforeSend and only the new connection delivers pending usage', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const { turn, connection, queued } = x.live();
  const task = await turn();
  task.revoke();
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  x.block(async () => { sending.resolve(); await release.promise; });
  await task.record(samples);
  await sending.promise;
  const stale = connection.refresh();
  f.relay(false);
  release.resolve();
  assert.equal(await stale, false);
  assert.deepEqual(sent, []);
  assert.equal(queued(), 1);
  f.relay(true);
  assert.ok(await f.service.current()!.settled());
  assert.equal(queued(), 0);
  assert.deepEqual(sent, [{ generation: task.generation, sequence: 1, turns: 1 }]);
});

test('disconnect after dispatch still settles the accepted sequence without a second upload', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const { turn, connection, queued } = x.live();
  const task = await turn();
  task.revoke();
  x.afterSend(() => f.relay(false));
  await task.record(samples);
  assert.equal(await connection.refresh(), false);
  assert.equal(queued(), 0);
  f.relay(true);
  assert.ok(await f.service.current()!.settled());
  assert.deepEqual(sent, [{ generation: task.generation, sequence: 1, turns: 1 }]);
});

test('hold blocks an in-flight report and resume starts fresh without a relay event', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const { turn, connection, queued } = x.live();
  const task = await turn();
  task.revoke();
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  x.block(async () => { sending.resolve(); await release.promise; });
  await task.record(samples);
  await sending.promise;
  const stale = connection.refresh();
  f.hold(true);
  release.resolve();
  assert.equal(await stale, false);
  assert.equal(connection.ready(), false);
  assert.equal(f.admitted(), false);
  await assert.rejects(task.record(samples));
  assert.equal(queued(), 1);
  assert.deepEqual(sent, []);
  f.hold(false);
  assert.ok(await f.service.current()!.settled());
  assert.equal(connection.ready(), true);
  assert.equal(queued(), 0);
  assert.deepEqual(sent, [{ generation: task.generation, sequence: 1, turns: 1 }]);
});

function createCatalogViews(extraModels: Array<{ id: string; defaultEnabled?: boolean; disabled?: boolean; availability?: string }> = []): ProviderView[] {
  return [{
    id: PROVIDER,
    name: 'Anthropic',
    agents: ['claude-code'],
    connected: true,
    remoteInvocationEnabled: true,
    auth: { method: 'oauth', native: 'claude' },
    models: {
      'claude-code': [
        { id: 'claude-sonnet-4-6', name: 'Sonnet', defaultEnabled: true, disabled: false, efforts: [], defaultEffort: null },
        { id: 'claude-opus-4-6', name: 'Opus', disabled: false, efforts: [], defaultEffort: null },
        { id: 'claude-legacy', name: 'Legacy', defaultEnabled: false, disabled: false, efforts: [], defaultEffort: null },
        { id: 'claude-disabled', name: 'Disabled', disabled: true, efforts: [], defaultEffort: null },
        { id: 'claude-paid', name: 'Paid', availability: 'requires_payment', disabled: false, efforts: [], defaultEffort: null },
        ...extraModels.map(m => ({ ...m, name: m.id, disabled: m.disabled ?? false, efforts: [], defaultEffort: null })),
      ],
    },
    routing: { 'claude-code': {} },
  } as unknown as ProviderView];
}

function setupCatalogDispatch(
  t: TestContext,
  getViews: () => ProviderView[],
  onListRead?: () => void,
) {
  const registry = createInvokeRegistry();
  const tap = createBroadcastTap({
    activeOwnerScopeKey,
    getActiveDataOwnerPushStamp,
    isAppSessionBoundaryPending,
  });
  registry.register('maker:provider:list', async () => {
    onListRead?.();
    const views = getViews();
    const stamp = getActiveDataOwnerPushStamp();
    return {
      dataOwnerId: stamp?.dataOwnerId,
      ownerGeneration: stamp?.ownerGeneration,
      providers: views.map(v => ({
        id: v.id,
        agents: v.agents,
        remoteInvocationEnabled: true,
        models: v.models,
      })),
      modelVisibilityOverrides: {
        'claude-code:anthropic:claude-sonnet-4-6': false,
        'claude-code:anthropic:claude-legacy': true,
      },
    };
  });
  registry.register('maker:get-capabilities', async () => {
    const models = (getViews()[0]?.models['claude-code'] ?? []).map(m => ({ id: m.id }));
    return { availableModels: models };
  });
  const dispatch = createInboundDispatch({
    app: { getVersion: () => '0.0.0-test' } as never,
    readDeviceLinkSettings: () => ({
      remoteControlEnabled: true,
      remoteDesktopEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    }),
    noteControllerAccessAllowed: () => {},
    noteControllerAccessDenied: () => {},
    syncRemoteControlAccessGeneration: () => 0,
    dispatchLocalInvoke: (channel: string, args: unknown[]) => registry.dispatch(channel, args),
    hasLocalChannel: (channel: string) => registry.has(channel),
    assertRemoteBotInvocationAllowed: async () => {},
    projectRemoteSessionResult: async (_c: string, r: unknown) => r,
    projectRemoteBotPush: async (_c: string, p: unknown) => p,
    hasRemoteBotSessionLookup: () => false,
    setRemoteBotSessionLookup: () => {},
    captureSharedTaskPeer: () => null,
    captureSharedTaskPush: () => null,
    assertSharedTaskInvoke: () => {},
    sharedTaskMetadataTopic: () => null,
    sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
    MAX_SHARED_TASK_TOPICS: 16,
    refreshSharedTaskPeer: async () => {},
    releaseSharedTaskWatchesOnWorkdirChange: () => {},
    admitSharedTaskFsWatchTopics: async () => ({ topics: [], verified: new Set<string>(), isFresh: () => true }),
    setBroadcastTapListener: tap.setBroadcastTapListener,
    broadcastTap: tap,
    RECOVERY_CHECKPOINT_MARKER: '__recovery__',
    sanitizeBotAuthorizationMetaForRemote: (v: unknown) => v,
    projectInteractionDismissedForRemote: (v: unknown) => v,
    projectInteractionRequestForRemote: (v: unknown) => v,
    remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'rejected' }),
    executeTaskTags: async () => ({ tags: [], sessions: [] }),
    TASK_TAG_CHANNEL: 'maker:task-tags',
  } as unknown as InboundDispatchPorts);
  const fakeClient = {
    sendLinkAccept() {},
    closeLink() {},
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    getReliableSendQueueDepth: () => 0,
    getStatus: () => 'online',
    sendInvokeResult() {},
    sendPush() {},
  } as unknown as DeviceLinkClient;
  dispatch.__testing.setActiveClient(fakeClient);
  t.after(() => {
    dispatch.__testing.reset();
    dispatch.setProviderShareAccess(null);
    registry.clear();
  });
  return {
    dispatch,
    openGuestLink(peer: string) {
      dispatch.__testing.handleLinkOpen(
        fakeClient,
        peer,
        `open-${peer}`,
        { controllerName: 'Guest Laptop', protocolVersion: 1, appVersion: '1.0.0', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] },
        0,
        true,
      );
    },
  };
}

async function readGuestCatalog(
  dispatch: ReturnType<typeof createInboundDispatch>,
  peer: string,
) {
  const listRes = await dispatch.runInvoke(peer, { channel: 'maker:provider:list', args: [] });
  const capsRes = await dispatch.runInvoke(peer, { channel: 'maker:get-capabilities', args: ['claude-code'] });
  if (!listRes.ok || !capsRes.ok) {
    return { ok: false as const, listRes, capsRes };
  }
  const listValue = listRes.result as {
    providers: Array<{ models: Record<string, Array<{ id: string }>> }>;
    modelVisibilityOverrides: Record<string, boolean>;
  };
  const capsValue = capsRes.result as { availableModels: Array<{ id: string }> };
  return {
    ok: true as const,
    listIds: listValue.providers[0]?.models['claude-code']?.map(m => m.id) ?? [],
    overrides: listValue.modelVisibilityOverrides,
    capIds: capsValue.availableModels.map(m => m.id),
  };
}

test('aligned #24614 member model selection isolates catalog visibility and invocation authorization across members, revocation, and member/owner swaps', async t => {
  const peerA = providerShareGuestPeer(SHARE, 'member-a', 'guest-a');
  const peerB = providerShareGuestPeer(SHARE, 'member-b', 'guest-b');
  const peerC = providerShareGuestPeer(SHARE, 'member-c', 'guest-c');
  const peerOtherShare = providerShareGuestPeer('other-share', 'member-a', 'guest-a');

  let views = createCatalogViews();
  const { dispatch } = setupCatalogDispatch(t, () => views);
  const f = compose(t, undefined, undefined, {
    members: [
      { memberId: 'member-a', status: 'active' },
      { memberId: 'member-b', status: 'active' },
    ],
    readProviders: async () => views,
  });
  assert.ok(await f.service.start());
  const access = f.guestRuntime.admission.access;
  const guest = f.guestRuntime.guest;
  dispatch.setProviderShareAccess(access);

  const assertUnspecified = async (peer: string, label: string) => {
    assert.equal(access.hasExplicitModelSelection!(peer, PROVIDER), false, label);
    const cat = await readGuestCatalog(dispatch, peer);
    assert.equal(cat.ok, true, label);
    assert.deepEqual(cat.listIds, ['claude-sonnet-4-6', 'claude-opus-4-6'], label);
    assert.deepEqual(cat.capIds, ['claude-sonnet-4-6', 'claude-opus-4-6'], label);
    assert.deepEqual(cat.overrides, {}, label);
    assert.equal(guest.providerAccess!.restricted(PROVIDER, peer), false, label);
    assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peer, 'claude-sonnet-4-6'), true, label);
    assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-sonnet-4-6', PROVIDER, peer), PROVIDER, label);
    assert.equal((await guest.providerAccess!.models('claude-code', PROVIDER, peer)).includes('claude-disabled'), false, label);
  };

  await assertUnspecified(peerA, 'initial unspecified member-a');
  await assertUnspecified(peerB, 'initial unspecified member-b');

  await f.models.set(PROVIDER, ['claude-legacy'], 'member-a', () => {});

  assert.equal(access.hasExplicitModelSelection!(peerA, PROVIDER), true);
  assert.equal(access.modelAllowed!(peerA, PROVIDER, 'claude-legacy'), true);
  assert.equal(access.modelAllowed!(peerA, PROVIDER, 'claude-sonnet-4-6'), false);
  const catAExplicit = await readGuestCatalog(dispatch, peerA);
  assert.equal(catAExplicit.ok, true);
  assert.deepEqual(catAExplicit.listIds, ['claude-legacy']);
  assert.deepEqual(catAExplicit.capIds, ['claude-legacy']);
  assert.deepEqual(catAExplicit.overrides, { 'claude-code:anthropic:claude-legacy': true });
  assert.equal(guest.providerAccess!.restricted(PROVIDER, peerA), true);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-legacy'), true);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-sonnet-4-6'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerA), PROVIDER);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-sonnet-4-6', PROVIDER, peerA), null);
  assert.deepEqual(await guest.providerAccess!.models('claude-code', PROVIDER, peerA), ['claude-legacy']);
  const routeA = await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-a', providerId: PROVIDER, controller: peerA, sessionId: 'sess-a', isCurrent: () => true,
  });
  assert.ok(routeA);
  t.after(() => routeA.release());
  assert.deepEqual(routeA.modelIds, ['claude-legacy']);
  assert.equal(await routeA.allowsModel!('claude-legacy'), true);
  assert.equal(await routeA.allowsModel!('claude-sonnet-4-6'), false);

  await assertUnspecified(peerB, 'member-a explicit selection must not widen to unspecified member-b');

  await f.models.set(PROVIDER, ['claude-sonnet-4-6'], 'member-b', () => {});
  assert.equal(access.hasExplicitModelSelection!(peerB, PROVIDER), true);
  const catBExplicit = await readGuestCatalog(dispatch, peerB);
  assert.equal(catBExplicit.ok, true);
  assert.deepEqual(catBExplicit.listIds, ['claude-sonnet-4-6']);
  assert.deepEqual(catBExplicit.capIds, ['claude-sonnet-4-6']);
  assert.deepEqual(catBExplicit.overrides, {});
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-sonnet-4-6'), true);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-legacy'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerB), null);
  const routeB = await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-b', providerId: PROVIDER, controller: peerB, sessionId: 'sess-b', isCurrent: () => true,
  });
  assert.ok(routeB);
  t.after(() => routeB.release());
  assert.equal(await routeB.allowsModel!('claude-sonnet-4-6'), true);
  assert.equal(await routeB.allowsModel!('claude-legacy'), false);

  await f.models.set(PROVIDER, ['claude-sonnet-4-6'], undefined, () => {});
  const catANarrowed = await readGuestCatalog(dispatch, peerA);
  assert.equal(catANarrowed.ok, true);
  assert.deepEqual(catANarrowed.listIds, []);
  assert.deepEqual(catANarrowed.capIds, []);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-legacy'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerA), null);
  await f.models.set(PROVIDER, null, undefined, () => {});
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-legacy'), true);
  assert.equal(await routeA.allowsModel!('claude-legacy'), false);
  assert.equal(await routeB.allowsModel!('claude-sonnet-4-6'), false);

  assert.equal(access.guestAccess(peerOtherShare), null);
  assert.equal(access.hasExplicitModelSelection!(peerOtherShare, PROVIDER), false);
  assert.equal(access.modelAllowed!(peerOtherShare, PROVIDER, 'claude-legacy'), false);
  assert.equal((await readGuestCatalog(dispatch, peerOtherShare)).ok, false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerOtherShare, 'claude-legacy'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerOtherShare), null);
  assert.equal(await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-other', providerId: PROVIDER, controller: peerOtherShare, sessionId: 'sess-other', isCurrent: () => true,
  }), null);
  assert.throws(() => guest.captureGuestExecution!(peerOtherShare));

  const routeA2 = await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-a2', providerId: PROVIDER, controller: peerA, sessionId: 'sess-a2', isCurrent: () => true,
  });
  const routeB2 = await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-b2', providerId: PROVIDER, controller: peerB, sessionId: 'sess-b2', isCurrent: () => true,
  });
  assert.ok(routeA2 && routeB2);
  t.after(() => { routeA2.release(); routeB2.release(); });
  assert.equal(await routeA2.allowsModel!('claude-legacy'), true);
  assert.equal(await routeB2.allowsModel!('claude-sonnet-4-6'), true);

  const execA = guest.captureGuestExecution!(peerA);
  assert.equal(execA.current(), true);
  f.state.members![0]!.status = 'paused';
  await f.command.lifecycle.refresh('revoke-member-a');
  assert.equal(access.guestAccess(peerA), null);
  assert.equal(access.hasExplicitModelSelection!(peerA, PROVIDER), false);
  assert.equal(access.modelAllowed!(peerA, PROVIDER, 'claude-legacy'), false);
  assert.equal((await readGuestCatalog(dispatch, peerA)).ok, false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-legacy'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerA), null);
  assert.deepEqual(await guest.providerAccess!.models('claude-code', PROVIDER, peerA), []);
  assert.equal(await routeA2.allowsModel!('claude-legacy'), false);
  assert.equal(execA.current(), false);
  assert.throws(() => guest.captureGuestExecution!(peerA));

  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-sonnet-4-6'), true);
  assert.equal(await routeB2.allowsModel!('claude-sonnet-4-6'), true);

  f.state.members!.push({ memberId: 'member-c', status: 'active' });
  await f.command.lifecycle.refresh('add-member-c');
  await assertUnspecified(peerC, 'replacement member-c must not inherit member-a explicit selection');

  await f.stop();
  assert.equal(access.guestAccess(peerB), null);
  assert.equal(await routeB2.allowsModel!('claude-sonnet-4-6'), false);
  assert.equal((await readGuestCatalog(dispatch, peerB)).ok, false);

  const f2 = compose(t, { dir: f.dir, owner: 'integration-owner-swapped-' + ++counter }, undefined, {
    members: [{ memberId: 'member-a', status: 'active' }],
    readProviders: async () => views,
  });
  assert.ok(await f2.service.start());
  dispatch.setProviderShareAccess(f2.guestRuntime.admission.access);
  assert.equal(f2.guestRuntime.admission.access.hasExplicitModelSelection!(peerA, PROVIDER), false);
  const catOwner2 = await readGuestCatalog(dispatch, peerA);
  assert.equal(catOwner2.ok, true);
  assert.deepEqual(catOwner2.listIds, ['claude-sonnet-4-6', 'claude-opus-4-6']);
  assert.deepEqual(catOwner2.overrides, {});
  assert.equal(f2.guestRuntime.guest.providerAccess!.restricted(PROVIDER, peerA), false);
  assert.equal(f2.guestRuntime.guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-sonnet-4-6'), true);
});

test('#24993 reconnect gate abort retry blocks catalog and invocation until settled, then refreshes catalog visibility and invocation rules', async t => {
  const peerA = providerShareGuestPeer(SHARE, 'member-a', 'guest-a');
  const peerB = providerShareGuestPeer(SHARE, 'member-b', 'guest-b');
  const peerC = providerShareGuestPeer(SHARE, 'member-c', 'guest-c');
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };

  let views = createCatalogViews();
  let providerListReads = 0;
  const { dispatch, openGuestLink } = setupCatalogDispatch(t, () => views, () => { providerListReads++; });
  const f = compose(t, undefined, undefined, {
    members: [
      { memberId: 'member-a', status: 'active' },
      { memberId: 'member-b', status: 'active' },
      { memberId: 'member-c', status: 'active' },
    ],
    readProviders: async () => views,
    timers,
  });
  assert.ok(await f.service.start());
  const access = f.guestRuntime.admission.access;
  const guest = f.guestRuntime.guest;
  dispatch.setProviderShareAccess(access);
  openGuestLink(peerA);

  await f.models.set(PROVIDER, ['claude-legacy'], 'member-a', () => {});
  const revBefore = access.revision!();
  const catBefore = await readGuestCatalog(dispatch, peerA);
  assert.equal(catBefore.ok, true);
  assert.deepEqual(catBefore.listIds, ['claude-legacy']);
  const readsBefore = providerListReads;
  const cachedCaps = await dispatch.runInvoke(peerA, { channel: 'maker:get-capabilities', args: ['claude-code'] });
  assert.equal(cachedCaps.ok, true);
  assert.equal(providerListReads, readsBefore, 'second capabilities read hits shared catalog cache before reconnect');
  const routeBefore = await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-rec', providerId: PROVIDER, controller: peerA, sessionId: 'sess-rec', isCurrent: () => true,
  });
  assert.ok(routeBefore);
  t.after(() => routeBefore.release());
  assert.equal(await routeBefore.allowsModel!('claude-legacy'), true);

  f.state.abortFailRemaining = 2;
  f.relay(false);
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(access.guestAccess(peerA), null);
  assert.equal(access.hasExplicitModelSelection!(peerA, PROVIDER), false);
  assert.equal((await readGuestCatalog(dispatch, peerA)).ok, false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-legacy'), false);
  assert.equal(await routeBefore.allowsModel!('claude-legacy'), false);
  assert.throws(() => guest.captureGuestExecution!(peerA));

  views = createCatalogViews([{ id: 'claude-next', defaultEnabled: true }]);
  await f.models.set(PROVIDER, null, 'member-a', () => {});
  await f.models.set(PROVIDER, ['claude-legacy'], 'member-b', () => {});
  f.state.members![2]!.status = 'paused';

  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  assert.equal(scheduled[0]!.ms, 1000);
  assert.equal(f.command.reconnect.open(), false);
  assert.equal((await readGuestCatalog(dispatch, peerA)).ok, false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-next'), false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-legacy'), false);

  const retry = scheduled.shift()!;
  retry.fn();
  assert.equal(await until(() => f.command.reconnect.open() && f.service.current()!.reconciled() && access.guestAccess(peerA) !== null), true);
  assert.notEqual(access.revision!(), revBefore);

  const capsAfterReconnect = await dispatch.runInvoke(peerA, { channel: 'maker:get-capabilities', args: ['claude-code'] });
  assert.equal(capsAfterReconnect.ok, true);
  assert.equal(providerListReads, readsBefore + 1, 'reconnect invalidates stale shared catalog cache');
  const catAAfter = await readGuestCatalog(dispatch, peerA);
  assert.equal(catAAfter.ok, true);
  assert.deepEqual(catAAfter.listIds, ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-next']);
  assert.deepEqual(catAAfter.capIds, ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-next']);
  assert.deepEqual(catAAfter.overrides, {});
  assert.equal(access.hasExplicitModelSelection!(peerA, PROVIDER), false);
  assert.equal(guest.providerAccess!.restricted(PROVIDER, peerA), false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerA, 'claude-next'), true);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-next', PROVIDER, peerA), PROVIDER);

  const catBAfter = await readGuestCatalog(dispatch, peerB);
  assert.equal(catBAfter.ok, true);
  assert.deepEqual(catBAfter.listIds, ['claude-legacy']);
  assert.deepEqual(catBAfter.capIds, ['claude-legacy']);
  assert.deepEqual(catBAfter.overrides, { 'claude-code:anthropic:claude-legacy': true });
  assert.equal(access.hasExplicitModelSelection!(peerB, PROVIDER), true);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-legacy'), true);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerB, 'claude-next'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-next', PROVIDER, peerB), null);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-legacy', PROVIDER, peerB), PROVIDER);

  assert.equal(access.guestAccess(peerC), null);
  assert.equal(access.hasExplicitModelSelection!(peerC, PROVIDER), false);
  assert.equal((await readGuestCatalog(dispatch, peerC)).ok, false);
  assert.equal(guest.providerAccess!.isAllowed(PROVIDER, peerC, 'claude-next'), false);
  assert.equal(await guest.providerAccess!.resolve('claude-code', 'claude-next', PROVIDER, peerC), null);
  assert.equal(await guest.bindGuestProviderRoute!({
    kind: 'claude-code', hostSessionId: 'host-sess-c', providerId: PROVIDER, controller: peerC, sessionId: 'sess-c', isCurrent: () => true,
  }), null);
  assert.throws(() => guest.captureGuestExecution!(peerC));
});

function digestHex(value: string, size: number) {
  return createHash('sha256').update(value).digest('hex').slice(0, size);
}

function writeGuestIndices(
  dir: string,
  entries: ReadonlyArray<{ controller: string; hostSessionId: string; nativeId: string }>,
) {
  const runsRoot = path.join(dir, 'remote-agent');
  fs.mkdirSync(runsRoot, { recursive: true });
  const data: Record<string, { controller: string; hostSessionIds: string[]; nativeIds: string[] }> = {};
  for (const entry of entries) {
    data[digestHex(entry.controller, 32)] = {
      controller: entry.controller,
      hostSessionIds: [entry.hostSessionId],
      nativeIds: [entry.nativeId],
    };
  }
  fs.writeFileSync(path.join(runsRoot, 'guest-sessions.json'), JSON.stringify(data));
}

function writeGuestIndex(dir: string, hostSessionId: string, nativeId: string, controller = GUEST) {
  writeGuestIndices(dir, [{ controller, hostSessionId, nativeId }]);
}

function readGuestIndex(dir: string) {
  return fs.readFileSync(path.join(dir, 'remote-agent', 'guest-sessions.json'), 'utf8');
}

function readPersistedPendingMemberCleanups(dir: string, owner: string) {
  return createProviderShareUsageStore(path.join(dir, 'remote-agent', 'provider-share-usage.json'))
    .listPendingMemberCleanup('cloud:' + owner, DEVICE);
}

test('real B11 purgeControllers forwards write-authority guard to atomic guest index write so a retired instance cannot wipe the successor guest index', async t => {

  let onPurge: (() => Promise<void>) | undefined;
  const f1 = compose(t, undefined, undefined, {
    onPurgeTranscripts: async () => {
      await onPurge?.();
    },
  });
  writeGuestIndex(f1.dir, randomUUID(), 'native-gen-1');
  assert.ok(await f1.service.start());

  const pausedTranscript = Promise.withResolvers<void>();
  const releaseTranscript = Promise.withResolvers<void>();
  onPurge = async () => {
    onPurge = undefined;
    pausedTranscript.resolve();
    await releaseTranscript.promise;
  };
  const gen1Check = f1.service.current()!.check;
  const oldPurgeAtTranscript = f1.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, true, gen1Check);
  await pausedTranscript.promise;

  const gen1 = f1.writer.state().generation;
  assert.ok(await f1.service.handover({ confirmRetired: () => true }));
  assert.ok(f1.writer.state().generation > gen1);
  assert.equal(f1.admitted(), true);
  writeGuestIndex(f1.dir, randomUUID(), 'native-gen-2');
  releaseTranscript.resolve();
  await assert.rejects(oldPurgeAtTranscript);
  assert.match(readGuestIndex(f1.dir), /native-gen-2/, 'retired generation paused at transcript purge must not overwrite successor guest index');

  const f2 = compose(t);
  writeGuestIndex(f2.dir, randomUUID(), 'native-gen-2a');
  assert.ok(await f2.service.start());
  const indexFile2 = path.join(f2.dir, 'remote-agent', 'guest-sessions.json');
  const pausedAtomicWrite = Promise.withResolvers<void>();
  const releaseAtomicWrite = Promise.withResolvers<void>();
  let armedTmpPause = true;
  const originalWriteFile = fsp.writeFile.bind(fsp);
  t.mock.method(fsp, 'writeFile', async (target: Parameters<typeof fsp.writeFile>[0], data: Parameters<typeof fsp.writeFile>[1], opts?: Parameters<typeof fsp.writeFile>[2]) => {
    await originalWriteFile(target, data, opts);
    if (armedTmpPause && String(target).startsWith(indexFile2 + '.') && String(target).endsWith('.tmp')) {
      armedTmpPause = false;
      pausedAtomicWrite.resolve();
      await releaseAtomicWrite.promise;
    }
  });
  const gen2Check = f2.service.current()!.check;
  const oldPurgeAtIndexWrite = f2.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, true, gen2Check);
  await pausedAtomicWrite.promise;

  const gen2 = f2.writer.state().generation;
  assert.ok(await f2.service.handover({ confirmRetired: () => true }));
  assert.ok(f2.writer.state().generation > gen2);
  assert.equal(f2.admitted(), true);
  writeGuestIndex(f2.dir, randomUUID(), 'native-gen-3');
  releaseAtomicWrite.resolve();
  await assert.rejects(oldPurgeAtIndexWrite);
  assert.match(readGuestIndex(f2.dir), /native-gen-3/, 'retired generation paused before atomic rename must not overwrite successor guest index');

  await f2.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, true, f2.service.current()!.check);
  assert.doesNotMatch(readGuestIndex(f2.dir), /native-gen-3/, 'active successor generation cleanly purges its own guest index');
});

test('same-window disconnect and handover with failed abortGuests auto-recovers admission in the new generation when retry succeeds without external events', async t => {
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  const f = compose(t, undefined, undefined, { timers });
  assert.ok(await f.service.start());
  assert.equal(f.admitted(), true);
  const gen1 = f.writer.state().generation;
  const gen1Command = f.command;
  const gen1Grant = f.guestRuntime.admission.view.captureGuest(GUEST);

  f.state.listFail = true;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false);
  const gen2 = f.writer.state().generation;
  assert.ok(gen2 > gen1);
  assert.equal(f.vault.awaitingRoster(), true);
  assert.equal(f.admitted(), false);

  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  assert.equal(scheduled[0]!.ms, 1000);
  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.admitted(), false);
  assert.equal(f.vault.awaitingRoster(), true);
  assert.equal(f.guestRuntime.admission.state().phase, 'failed');

  f.state.listFail = false;
  scheduled.shift()!.fn();
  assert.equal(await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready' && f.admitted()), true);
  assert.equal(f.writer.state().generation, gen2);
  assert.equal(f.vault.awaitingRoster(), false);
  assert.equal(f.command.reconnect.open(), true);
  f.command.lifecycle.captureGuest(GUEST).assertCurrent();
  assert.throws(() => gen1Grant.assertCurrent());
  assert.throws(() => gen1Command.lifecycle.captureGuest(GUEST));

  const gen2Grant = f.guestRuntime.admission.view.captureGuest(GUEST);
  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.admitted(), false);
  assert.equal(f.service.current()!.reconciled(), false);

  scheduled.shift()!.fn();
  assert.equal(await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready' && f.admitted()), true);
  assert.equal(f.writer.state().generation, gen2);
  assert.throws(() => gen2Grant.assertCurrent());
  f.command.lifecycle.captureGuest(GUEST).assertCurrent();
});

test('auto-recovery after abortGuests retry never admits while held or after generation retirement', async t => {
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  let onAbort: (() => Promise<void>) | undefined;
  const f = compose(t, undefined, undefined, {
    timers,
    onAbortGuests: async () => {
      await onAbort?.();
    },
  });
  assert.ok(await f.service.start());
  assert.equal(f.admitted(), true);

  f.state.listFail = true;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false);
  const gen2 = f.writer.state().generation;
  f.state.listFail = false;
  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);

  f.hold(true);
  scheduled.shift()!.fn();
  assert.equal(await until(() => f.state.aborts >= 3), true);
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);
  assert.equal(f.service.current()!.reconciled(), false);
  assert.throws(() => f.command.lifecycle.captureGuest(GUEST));

  f.hold(false);
  assert.equal(await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready' && f.admitted()), true);
  assert.equal(f.writer.state().generation, gen2);

  const gen2Command = f.command;
  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  const inFlightEntered = Promise.withResolvers<void>();
  const releaseInFlight = Promise.withResolvers<void>();
  onAbort = async () => {
    onAbort = undefined;
    inFlightEntered.resolve();
    await releaseInFlight.promise;
  };
  const staleRetry = scheduled[0]!.fn;
  scheduled.shift()!.fn();
  await inFlightEntered.promise;
  assert.ok(await f.service.handover({ confirmRetired: () => true }));
  const gen3 = f.writer.state().generation;
  assert.ok(gen3 > gen2);
  assert.equal(scheduled.length, 0, 'handover clears any retired generation abort retry timer');
  releaseInFlight.resolve();
  staleRetry();
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => gen2Command.lifecycle.captureGuest(GUEST));
  assert.equal(gen2Command.reconnect.open(), false);
  assert.equal(f.writer.state().generation, gen3);
  assert.equal(f.admitted(), true);
  f.command.lifecycle.captureGuest(GUEST).assertCurrent();
});

test('guard rejection on B11 purgeControllers never requeues an unguarded stale guest index write and guards non-strict cleanup mid-write', async t => {
  const f = compose(t);
  writeGuestIndex(f.dir, randomUUID(), 'native-gen-1');
  assert.ok(await f.service.start());
  assert.equal(f.admitted(), true);

  const originalWriteFile = fsp.writeFile.bind(fsp);
  let pauseGate: { file: string; paused: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
  t.mock.method(fsp, 'writeFile', async (target: Parameters<typeof fsp.writeFile>[0], data: Parameters<typeof fsp.writeFile>[1], opts?: Parameters<typeof fsp.writeFile>[2]) => {
    await originalWriteFile(target, data, opts);
    if (pauseGate && String(target).startsWith(pauseGate.file + '.') && String(target).endsWith('.tmp')) {
      const gate = pauseGate;
      pauseGate = null;
      gate.paused.resolve();
      await gate.release.promise;
    }
  });

  const gen1 = f.writer.state().generation;
  const gen1Check = f.service.current()!.check;
  const strictGate = {
    file: path.join(f.dir, 'remote-agent', 'guest-sessions.json'),
    paused: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  pauseGate = strictGate;
  try {
    const oldStrictPurge = f.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, true, gen1Check);
    await strictGate.paused.promise;
    const absorbedNonStrict = f.hostRemote.purgeControllers(peer => peer === GUEST, false);
    assert.ok(await f.service.handover({ confirmRetired: () => true }));
    assert.ok(f.writer.state().generation > gen1);
    assert.equal(f.admitted(), true);
    writeGuestIndex(f.dir, randomUUID(), 'native-gen-2');
    strictGate.release.resolve();
    await assert.rejects(oldStrictPurge);
    await absorbedNonStrict;
    await new Promise(resolve => setImmediate(resolve));
    assert.match(readGuestIndex(f.dir), /native-gen-2/, 'guard rejection must discard absorbed unguarded non-strict write without requeue');
  } finally {
    strictGate.release.resolve();
  }

  const f2 = compose(t);
  writeGuestIndex(f2.dir, randomUUID(), 'native-gen-2');
  assert.ok(await f2.service.start());
  const f2Gen1 = f2.writer.state().generation;
  const f2Gen1Check = f2.service.current()!.check;
  const nonStrictGate = {
    file: path.join(f2.dir, 'remote-agent', 'guest-sessions.json'),
    paused: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  pauseGate = nonStrictGate;
  try {
    const oldGuardedNonStrict = f2.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, false, f2Gen1Check);
    await nonStrictGate.paused.promise;
    assert.ok(await f2.service.handover({ confirmRetired: () => true }));
    assert.ok(f2.writer.state().generation > f2Gen1);
    writeGuestIndex(f2.dir, randomUUID(), 'native-gen-3');
    nonStrictGate.release.resolve();
    await assert.rejects(oldGuardedNonStrict);
    assert.match(readGuestIndex(f2.dir), /native-gen-3/, 'non-strict guarded purgeControllers paused mid-write must not overwrite successor index');
  } finally {
    nonStrictGate.release.resolve();
  }

  await f2.guestRuntime.lifecycle.effects.purgeControllers(peer => peer === GUEST, false, f2.service.current()!.check);
  assert.doesNotMatch(readGuestIndex(f2.dir), /native-gen-3/, 'active successor non-strict purgeControllers succeeds with valid guard');
});

test('standby usage queued behind real writer lock refuses to backfill after executor receipt is revoked and expired', async t => {
  const x = executor(t);
  const { f, sent } = x;
  assert.ok(await f.service.start());
  const { turn, queued } = x.live();
  const usageFile = path.join(f.dir, f.owner, 'provider-share-standby-usage.json');

  const task1 = await turn();
  f.relay(false);
  const lockEntered = Promise.withResolvers<void>();
  const releaseLock = Promise.withResolvers<void>();
  const holdTx = f.writer.transact(usageFile, async tx => {
    lockEntered.resolve();
    await releaseLock.promise;
    tx.committed(true);
    return true;
  });
  await lockEntered.promise;

  let queuedSettled = false;
  const queuedRecord = task1.record(samples);
  void queuedRecord.finally(() => { queuedSettled = true; }).catch(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queuedSettled, false, 'standby record must genuinely wait on the same usage file writer lane');

  task1.revoke();
  x.expire();
  releaseLock.resolve();
  await holdTx;

  await assert.rejects(queuedRecord, /not-executor|refused|scope/i);
  assert.equal(queued(), 0);
  assert.equal(fs.existsSync(usageFile), false);
  assert.deepEqual(sent, []);

  const task2 = await turn();
  task2.revoke();
  await task2.record(samples);
  assert.equal(queued(), 1);
  assert.equal(fs.existsSync(usageFile), true, 'grace-window record must persist the real standby usage file');
  const bytesAfterGraceRecord = fs.readFileSync(usageFile, 'utf8');
  assert.ok(bytesAfterGraceRecord.length > 0);

  x.expire();
  await assert.rejects(task2.record(samples), /not-executor|refused|scope/i);
  assert.equal(queued(), 1);
  assert.equal(fs.readFileSync(usageFile, 'utf8'), bytesAfterGraceRecord);

  f.relay(true);
  assert.ok(await f.service.current()!.settled());
  assert.equal(queued(), 0);
  assert.deepEqual(sent, [{ generation: task2.generation, sequence: 1, turns: 1 }]);
});

test('handover settlement followed by reconnect (including abort retry) never double-admits or re-runs handover settlement', async t => {
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  const f = compose(t, undefined, undefined, { timers });
  assert.ok(await f.service.start());
  assert.equal(f.admitted(), true);
  const epoch1 = f.guestRuntime.admission.state().epoch;

  f.state.listFail = true;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false);
  const gen2 = f.writer.state().generation;
  assert.equal(f.vault.awaitingRoster(), true);
  assert.equal(f.admitted(), false);

  let gen2HandoverSettles = 0;
  const origRefreshAfterHandover = f.vault.refreshAfterHandover.bind(f.vault);
  t.mock.method(f.vault, 'refreshAfterHandover', async (...args: Parameters<typeof origRefreshAfterHandover>) => {
    gen2HandoverSettles++;
    return origRefreshAfterHandover(...args);
  });
  let gen2Preloads = 0;
  const origPreload = f.ledger.preload.bind(f.ledger);
  t.mock.method(f.ledger, 'preload', async (...args: Parameters<typeof origPreload>) => {
    gen2Preloads++;
    return origPreload(...args);
  });

  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);

  f.state.listFail = false;
  scheduled.shift()!.fn();
  assert.equal(await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready' && f.admitted()), true);
  const epoch2 = f.guestRuntime.admission.state().epoch;
  const preloadsAtGen2Ready = gen2Preloads;
  assert.equal(f.writer.state().generation, gen2);
  assert.equal(gen2HandoverSettles, 1, 'handover settlement runs exactly once on gen2');
  assert.ok(preloadsAtGen2Ready >= 1, 'gen2 recovery preload must have executed before ready');
  assert.ok(epoch2 > epoch1, 'admission epoch advances after draining gen1 into gen2');

  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  await f.service.current()!.settled();
  assert.equal(f.admitted(), false);
  scheduled.shift()!.fn();
  assert.equal(await until(() => f.service.current()!.reconciled() && f.admitted()), true);
  assert.equal(f.writer.state().generation, gen2);
  assert.equal(gen2HandoverSettles, 1, 'post-settlement reconnect with abort retry must not re-run handover settlement');
  assert.equal(gen2Preloads, preloadsAtGen2Ready, 'post-settlement reconnect with abort retry must not re-run B11 admission recovery');
  assert.equal(f.guestRuntime.admission.state().epoch, epoch2, 'post-settlement reconnect with abort retry must not double-admit or reset admission epoch');

  assert.ok(await f.service.handover({ confirmRetired: () => true }));
  const gen3 = f.writer.state().generation;
  assert.ok(gen3 > gen2);
  assert.equal(f.admitted(), true);
  assert.ok(f.guestRuntime.admission.state().epoch > epoch2, 'subsequent handover advances admission epoch cleanly for gen3');
});

function attachOwnerInboundHandler(
  getFixture: () => ReturnType<typeof compose>,
  inboundState: { ownerCurrent: boolean; businessHold: boolean },
) {
  let cachedHandler: ReturnType<ReturnType<typeof createHostProviderShareOwnerInbound>['createRemoteAgentHandler']> | null = null;
  let cachedRemote: ReturnType<typeof createRemoteAgentHost> | null = null;
  const session: OwnerInboundShareSession = {
    get ownerScope() { return 'cloud:' + getFixture().owner; },
    ownerDeviceId: DEVICE,
    runtimeKey: () => getFixture().service.current()?.command.lifecycle.runtimeKey() ?? null,
    policyRevision: () => getFixture().state.policy + getFixture().state.modelPolicy,
    captureOwner: () => {
      const active = getFixture().service.current();
      if (!active) throw new Error('Share service unavailable');
      return active.command.owner.capture();
    },
    captureWritable: () => {
      const active = getFixture().service.current();
      if (!active) throw new Error('Share service unavailable');
      const check = active.check;
      return () => { check(); };
    },
    get access() { return getFixture().guestRuntime.admission.access; },
    get guest() { return getFixture().guestRuntime.guest; },
    pruneReshares: async () => {},
    models: {
      read: (providerId, memberId) => getFixture().models.read(providerId, memberId),
      allows: (providerId, model, memberId) => getFixture().models.allows(providerId, model, memberId),
    },
    assertPluginEngineBudget: () => {},
  };
  const inbound = createHostProviderShareOwnerInbound({
    live: () => (getFixture().service.current()?.command.lifecycle.runtimeKey() ? session : null),
    current: () => inboundState.ownerCurrent,
    assertCurrent: () => {
      if (!inboundState.ownerCurrent) throw new Error('Owner changed');
    },
    refuseWhileHeld: () => {
      if (getFixture().state.held || inboundState.businessHold) throw new Error('Profile held');
    },
    businessWriteHold: () => getFixture().state.held || inboundState.businessHold,
    isControllerAuthorized: () => false,
    pluginEngines: {
      getMaker: () => null,
      supportsHostToolsOnly: () => false,
      isOffered: () => false,
    },
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });
  return {
    handler(remote: ReturnType<typeof createRemoteAgentHost>) {
      if (cachedRemote !== remote || !cachedHandler) {
        cachedRemote = remote;
        cachedHandler = inbound.createRemoteAgentHandler(remote);
      }
      return cachedHandler;
    },
  };
}

test('owner inbound purgeControllers write guard rejects guest revocation during hold, handover, and authority loss, retaining pending cleanup until B13 recovers', async t => {
  const MEMBER_B = 'member-b';
  const MEMBER_C = 'member-c';
  const MEMBER_D = 'member-d';
  const GUEST_B = providerShareGuestPeer(SHARE, MEMBER_B, 'guest-pc-b');
  const GUEST_C = providerShareGuestPeer(SHARE, MEMBER_C, 'guest-pc-c');
  const GUEST_D = providerShareGuestPeer(SHARE, MEMBER_D, 'guest-pc-d');
  const inboundState = { ownerCurrent: true, businessHold: false };
  let onPurge: (() => Promise<void>) | undefined;
  let f!: ReturnType<typeof compose>;
  const ownerInbound = attachOwnerInboundHandler(() => f, inboundState);
  f = compose(t, undefined, undefined, {
    members: [
      { memberId: MEMBER, status: 'active' },
      { memberId: MEMBER_B, status: 'active' },
      { memberId: MEMBER_C, status: 'active' },
      { memberId: MEMBER_D, status: 'active' },
    ],
    onPurgeTranscripts: async () => {
      await onPurge?.();
    },
    onPurgeControllers: (remote, match, strict) => ownerInbound.handler(remote).purgeControllers!(match, strict),
  });
  writeGuestIndices(f.dir, [
    { controller: GUEST, hostSessionId: randomUUID(), nativeId: 'native-hold-1' },
    { controller: GUEST_C, hostSessionId: randomUUID(), nativeId: 'native-handover-gen1' },
    { controller: GUEST_D, hostSessionId: randomUUID(), nativeId: 'native-revoked-1' },
  ]);
  assert.ok(await f.service.start());
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), true);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);

  const holdPause = Promise.withResolvers<void>();
  const releaseHoldPause = Promise.withResolvers<void>();
  onPurge = async () => {
    onPurge = undefined;
    holdPause.resolve();
    await releaseHoldPause.promise;
  };
  try {
    f.state.members = [
      { memberId: MEMBER_B, status: 'active' },
      { memberId: MEMBER_C, status: 'active' },
      { memberId: MEMBER_D, status: 'active' },
    ];
    const holdRefresh = f.service.current()!.refresh();
    await holdPause.promise;
    f.hold(true);
    releaseHoldPause.resolve();
    assert.equal(await holdRefresh, false, 'hold mid-purgeControllers must not report refresh success');
  } finally {
    releaseHoldPause.resolve();
  }
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  await assert.rejects(
    () => ownerInbound.handler(f.hostRemote).purgeControllers!(peer => peer === GUEST, true),
    /Profile held|PRECONDITION_FAILED/,
  );
  assert.match(readGuestIndex(f.dir), /native-hold-1/, 'hold must prevent owner inbound purgeControllers from wiping guest index');
  assert.ok(
    readPersistedPendingMemberCleanups(f.dir, f.owner).some(row => row.memberId === MEMBER),
    'pending member cleanup must remain persisted while held',
  );

  f.hold(false);
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
    'lifting hold must automatically retry and complete pending member cleanup',
  );
  assert.doesNotMatch(readGuestIndex(f.dir), /native-hold-1/, 'revoked guest index must be purged after hold lifts');
  assert.deepEqual(f.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);

  const handoverPause = Promise.withResolvers<void>();
  const releaseHandoverPause = Promise.withResolvers<void>();
  onPurge = async () => {
    onPurge = undefined;
    handoverPause.resolve();
    await releaseHandoverPause.promise;
  };
  try {
    const oldOwnerPurge = ownerInbound.handler(f.hostRemote).purgeControllers!(peer => peer === GUEST_C, true);
    await handoverPause.promise;
    const genBeforeHandover = f.writer.state().generation;
    assert.ok(await f.service.handover({ confirmRetired: () => true }));
    assert.ok(f.writer.state().generation > genBeforeHandover);
    writeGuestIndices(f.dir, [
      { controller: GUEST_C, hostSessionId: randomUUID(), nativeId: 'native-handover-gen2' },
      { controller: GUEST_D, hostSessionId: randomUUID(), nativeId: 'native-revoked-1' },
    ]);
    releaseHandoverPause.resolve();
    await assert.rejects(oldOwnerPurge, /PERMISSION_DENIED|Profile held|PRECONDITION_FAILED/);
    assert.match(readGuestIndex(f.dir), /native-handover-gen2/, 'retired owner inbound purgeControllers must not overwrite successor guest index');
  } finally {
    releaseHandoverPause.resolve();
  }

  f.state.members = [
    { memberId: MEMBER_B, status: 'active' },
    { memberId: MEMBER_D, status: 'active' },
  ];
  inboundState.businessHold = true;
  assert.equal(await f.service.handover({ confirmRetired: () => true }), false, 'handover must not falsely report ready when owner inbound purgeControllers is rejected');
  assert.equal(f.vault.awaitingRoster(), true);
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  assert.match(readGuestIndex(f.dir), /native-handover-gen2/, 'blocked handover purge must not wipe guest index');
  assert.ok(
    readPersistedPendingMemberCleanups(f.dir, f.owner).some(row => row.memberId === MEMBER_C),
    'handover rejection must keep pending member cleanup for successor retry',
  );
  inboundState.businessHold = false;
  assert.ok(await f.service.current()!.refresh(), 'successor refresh after write guard clears must complete purge and settle handover');
  assert.equal(f.vault.awaitingRoster(), false);
  assert.equal(f.service.current()!.reconciled(), true);
  assert.equal(f.guestRuntime.admission.state().phase, 'ready');
  assert.doesNotMatch(readGuestIndex(f.dir), /native-handover-gen2/);
  assert.deepEqual(f.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_C), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);

  f.state.members = [{ memberId: MEMBER_B, status: 'active' }];
  inboundState.ownerCurrent = false;
  assert.equal(await f.service.current()!.refresh(), false, 'authority loss during purgeControllers must fail closed');
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  await assert.rejects(
    () => ownerInbound.handler(f.hostRemote).purgeControllers!(peer => peer === GUEST_D, true),
    /Owner changed|PRECONDITION_FAILED/,
  );
  assert.match(readGuestIndex(f.dir), /native-revoked-1/);
  assert.ok(
    readPersistedPendingMemberCleanups(f.dir, f.owner).some(row => row.memberId === MEMBER_D),
    'authority loss must leave pending member cleanup persisted on disk',
  );

  await f.stop();
  const inboundState2 = { ownerCurrent: true, businessHold: false };
  let f2!: ReturnType<typeof compose>;
  const ownerInbound2 = attachOwnerInboundHandler(() => f2, inboundState2);
  f2 = compose(t, { dir: f.dir, owner: f.owner }, undefined, {
    members: [{ memberId: MEMBER_B, status: 'active' }],
    onPurgeControllers: (remote, match, strict) => ownerInbound2.handler(remote).purgeControllers!(match, strict),
  });
  assert.ok(await f2.service.start(), 'fresh instance after authority recovery must drain persisted member cleanup');
  assert.doesNotMatch(readGuestIndex(f.dir), /native-revoked-1/);
  assert.deepEqual(f2.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal(f2.service.current()!.reconciled(), true);
  assert.equal('access' in f2.guestRuntime.admission.view.guestAccess(GUEST_D), false);
  assert.equal('access' in f2.guestRuntime.admission.view.guestAccess(GUEST_B), true);
});

test('reconnect abort retry with owner inbound purgeControllers rejected under hold retains cleanup and only admits after both abort and purge recover', async t => {
  const MEMBER_B = 'member-b';
  const MEMBER_C = 'member-c';
  const GUEST_B = providerShareGuestPeer(SHARE, MEMBER_B, 'guest-pc-b');
  const GUEST_C = providerShareGuestPeer(SHARE, MEMBER_C, 'guest-pc-c');
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  const inboundState = { ownerCurrent: true, businessHold: false };
  let f!: ReturnType<typeof compose>;
  const ownerInbound = attachOwnerInboundHandler(() => f, inboundState);
  f = compose(t, undefined, undefined, {
    members: [
      { memberId: MEMBER, status: 'active' },
      { memberId: MEMBER_B, status: 'active' },
      { memberId: MEMBER_C, status: 'active' },
    ],
    timers,
    onPurgeControllers: (remote, match, strict) => ownerInbound.handler(remote).purgeControllers!(match, strict),
  });
  writeGuestIndices(f.dir, [
    { controller: GUEST, hostSessionId: randomUUID(), nativeId: 'native-reconnect-hold-1' },
    { controller: GUEST_B, hostSessionId: randomUUID(), nativeId: 'native-reconnect-hold-2' },
  ]);
  assert.ok(await f.service.start());
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), true);

  f.state.members = [
    { memberId: MEMBER_B, status: 'active' },
    { memberId: MEMBER_C, status: 'active' },
  ];
  f.state.abortFailRemaining = 3;
  const abortsBeforeOrderA = f.state.aborts;
  f.relay(false);
  f.hold(true);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  assert.equal(scheduled[0]!.ms, 1000);
  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.service.current()!.reconciled(), false);

  scheduled.shift()!.fn();
  assert.equal(await until(() => f.state.aborts >= abortsBeforeOrderA + 4), true);
  await f.service.current()!.settled();
  await assert.rejects(
    () => ownerInbound.handler(f.hostRemote).purgeControllers!(peer => peer === GUEST, true),
    /Profile held|PRECONDITION_FAILED/,
  );
  assert.equal(f.service.current()!.reconciled(), false, 'abort settling while held must not admit before purge completes');
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  assert.match(readGuestIndex(f.dir), /native-reconnect-hold-1/, 'hold must keep revoked guest index untouched until hold lifts');

  f.hold(false);
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
    'after hold lifts, B13 must complete member purge and open admission automatically',
  );
  assert.doesNotMatch(readGuestIndex(f.dir), /native-reconnect-hold-1/);
  assert.deepEqual(f.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);

  f.state.members = [{ memberId: MEMBER_C, status: 'active' }];
  f.state.abortFailRemaining = 3;
  f.relay(false);
  f.hold(true);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  await f.service.current()!.settled();

  f.hold(false);
  assert.equal(await until(() => !/native-reconnect-hold-2/.test(readGuestIndex(f.dir))), true, 'hold lift purges revoked guest even while reconnect abort retry is still pending');
  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.service.current()!.reconciled(), false, 'completing purge while reconnect abort is still pending must not falsely open admission');
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_C), false);

  scheduled.shift()!.fn();
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
    'once pending abort retry settles, recoverAfterAbort must open admission without external events',
  );
  assert.deepEqual(f.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_C), true);
});

test('membership runtime rotation across real B9, B11, and owner inbound purgeControllers recovers remaining guests and stays fenced under hold', async t => {
  const MEMBER_B = 'member-b';
  const GUEST_B = providerShareGuestPeer(SHARE, MEMBER_B, 'guest-pc-b');
  const inboundState = { ownerCurrent: true, businessHold: false };
  let f!: ReturnType<typeof compose>;
  const ownerInbound = attachOwnerInboundHandler(() => f, inboundState);
  f = compose(t, undefined, undefined, {
    members: [
      { memberId: MEMBER, status: 'active' },
      { memberId: MEMBER_B, status: 'active' },
    ],
    onPurgeControllers: (remote, match, strict) => ownerInbound.handler(remote).purgeControllers!(match, strict),
  });
  writeGuestIndices(f.dir, [
    { controller: GUEST, hostSessionId: randomUUID(), nativeId: 'native-rotate-a' },
    { controller: GUEST_B, hostSessionId: randomUUID(), nativeId: 'native-rotate-b' },
  ]);
  assert.ok(await f.service.start());
  const key1 = f.command.lifecycle.runtimeKey();
  const epoch1 = f.guestRuntime.admission.state().epoch;
  assert.ok(key1);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), true);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);
  const oldGrantA = f.command.lifecycle.captureExecutionGuest(GUEST);
  const oldGrantB = f.command.lifecycle.captureExecutionGuest(GUEST_B);
  await f.guestRuntime.admission.access.insights!(GUEST_B, insightsRequest);

  const gate = Promise.withResolvers<void>();
  f.state.members = [{ memberId: MEMBER_B, status: 'active' }];
  f.state.listHold = gate.promise;
  f.state.blocked = false;
  f.memberChanged({ shareId: SHARE, memberId: MEMBER });
  assert.equal(await until(() => f.state.blocked), true);
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);
  assert.throws(oldGrantA.assertCurrent);
  assert.throws(oldGrantB.assertCurrent);
  await assert.rejects(f.guestRuntime.admission.access.insights!(GUEST_B, insightsRequest));

  f.state.listHold = null;
  gate.resolve();
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
    'membership runtime rotation must reconcile wiring and recover B11 admission automatically',
  );
  await f.service.current()!.settled();
  const key2 = f.command.lifecycle.runtimeKey();
  assert.ok(key2 && key2 !== key1);
  assert.ok(f.guestRuntime.admission.state().epoch > epoch1);
  assert.doesNotMatch(readGuestIndex(f.dir), /native-rotate-a/);
  assert.match(readGuestIndex(f.dir), /native-rotate-b/);
  assert.deepEqual(f.ledger.reader().listPendingMemberCleanup('cloud:' + f.owner, DEVICE), []);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);
  await f.guestRuntime.admission.access.insights!(GUEST_B, insightsRequest);
  assert.ok(f.service.current()!.guest());

  f.hold(true);
  await f.service.current()!.settled();
  const readsWhileHeld = f.state.listReads;
  f.memberChanged({ shareId: SHARE, memberId: MEMBER });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.command.lifecycle.runtimeKey(), null);
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal(f.state.listReads, readsWhileHeld);

  f.hold(false);
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
  );
  await f.service.current()!.settled();
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);
});

test('membership runtime rotation combined with reconnect abort retry auto-recovers remaining guest admission once abort settles', async t => {
  const MEMBER_B = 'member-b';
  const GUEST_B = providerShareGuestPeer(SHARE, MEMBER_B, 'guest-pc-b');
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimerId = 1;
  const timers: ReconnectGateTimers = {
    set(fn, ms) {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const index = scheduled.findIndex(entry => entry.id === handle);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  const f = compose(t, undefined, undefined, {
    members: [
      { memberId: MEMBER, status: 'active' },
      { memberId: MEMBER_B, status: 'active' },
    ],
    timers,
  });
  assert.ok(await f.service.start());
  const key1 = f.command.lifecycle.runtimeKey();
  assert.ok(key1);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), true);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);

  const gate = Promise.withResolvers<void>();
  f.state.members = [{ memberId: MEMBER_B, status: 'active' }];
  f.state.listHold = gate.promise;
  f.state.blocked = false;
  f.memberChanged({ shareId: SHARE, memberId: MEMBER });
  assert.equal(await until(() => f.state.blocked), true);
  f.state.abortFailRemaining = 2;
  f.relay(false);
  f.relay(true);
  assert.equal(await until(() => scheduled.length === 1), true);
  assert.equal(scheduled[0]!.ms, 1000);
  f.state.listHold = null;
  gate.resolve();
  await f.service.current()!.settled();
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.service.current()!.reconciled(), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), false);

  scheduled.shift()!.fn();
  assert.equal(
    await until(() => f.service.current()!.reconciled() && f.guestRuntime.admission.state().phase === 'ready'),
    true,
    'after membership rotation and abort retry settlement, recoverAfterAbort must reopen admission automatically',
  );
  await f.service.current()!.settled();
  const key2 = f.command.lifecycle.runtimeKey();
  assert.ok(key2 && key2 !== key1);
  assert.equal(f.command.reconnect.open(), true);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST), false);
  assert.equal('access' in f.guestRuntime.admission.view.guestAccess(GUEST_B), true);
  await f.guestRuntime.admission.access.insights!(GUEST_B, insightsRequest);
});
