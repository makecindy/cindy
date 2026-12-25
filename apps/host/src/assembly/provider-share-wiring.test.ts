import '../boot-settings.ts';
import { createHostProviderShareOwnerGate, type HostProviderShareOwnerGate } from './provider-share-owner-gate.js';
import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.js';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { createHostProviderShareGuestCrossRegion } from './provider-share-guest-cross-region.js';
import { createHostShareExecutorProof } from './provider-share-executor-proof.js';
import { bindShareStandby, withOwnerPost } from './provider-share-actions.js';
import { createHostStandbyUsage, type HostStandbyUsageScope } from './provider-share-standby-usage.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostProviderShareEvents } from './provider-share-events.js';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { readProviderShareReshares, syncProviderShareReshare, pruneProviderShareReshares } from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { captureSharePolicyRuntime } from '../agent/wave4/providerSharePolicyInputsCore.js';
import { createHostProviderShareOwnerAccess } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerState } from './provider-share-owner-state.js';
import { createHostProviderShareExecution } from './provider-share-execution.js';
import { createHostShareDirectJournal } from './provider-share-direct-journal.js';
import { createHostShareDirectAllocation } from './provider-share-direct-allocation.js';
import { createHostShareDirectExecution } from './provider-share-direct-execution.js';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostShareAttribution, createHostPartyUsageGrant } from './provider-share-attribution.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
import { createHostProviderShareCommand, wireHostShares, type HostProviderShareCommandDeps } from './provider-share-command.ts';

const usage = { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [
  { model: 'gpt', turns: 1, inputTokens: 12, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
] };
const device = 'wire-device';
const row = {
  shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: device, createdAt: '2026-12-01T00:00:00.000Z',
  members: [{ displayName: 'Alice', avatarUrl: null, region: 'global', memberId: 'member-a', status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' }],
  requests: [],
};
let counter = 0;
async function fixture(t: TestContext, actions = false, management = false, withGuestRequest = false) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-wire-')));
  const owner = 'wiring-' + ++counter;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);
  const state = { online: true, held: false, hold: 0, fail: false, aliases: true, reads: 0, checked: 0, paused: false };
  let gate: HostProviderShareOwnerGate | undefined;
  const post = {
    sent: 0, views: 0, writes: 0, status: 'active',
    before(): void | Promise<void> {}, after(): void | Promise<void> {},
  };
  let cross: ReturnType<typeof createHostProviderShareGuestCrossRegion>;
  const peer = { enabled: false, sessions: 0, fail: false };
  const reads: Array<() => Promise<void>> = [];
  const boundaries = new Set<() => void>();
  const listeners = new Set<() => void>();
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(dir) { assert.equal(dir, profile); },
    async fenceDatabases(dir) { assert.equal(dir, profile); },
  }, true);
  const lease = occupancy.admission;
  assert.ok(lease);
  let admission = lease;
  const deliveryLease = {
    profile: lease.profile, assertCurrent: () => lease.assertCurrent(),
    assertDeliveryCurrent: () => lease.assertCurrent(),
  };
  const codec = {
    encrypt: (value: string) => { post.writes++; return Buffer.from(value).toString('base64'); },
    decrypt: (value: string) => Buffer.from(value, 'base64').toString(),
  };
  const account = () => ({ key: owner, file: path.join(profile, 'provider-usage-by-party.json') });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    if (peer.enabled && url.endsWith('/identity-card')) {
      dispatch?.();
      return Response.json({ card: 'synthetic-card' });
    }
    if (peer.enabled && url.endsWith('/x/session')) {
      dispatch?.();
      peer.sessions++;
      if (peer.fail) throw new Error('peer offline');
      return Response.json({ shares: [], credential: null });
    }
    if (management && request.method === 'POST') {
      assert.ok(url.endsWith('/members/member-a/pause'));
      await post.before();
      dispatch?.();
      post.sent++;
      post.status = 'paused';
      await post.after();
      return Response.json({ memberId: 'member-a', status: post.status });
    }
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('unexpected write');
    state.reads++;
    await reads.shift()?.();
    if (state.fail) throw new Error('offline');
    return Response.json({ shares: [{ ...row, members: state.paused ? [] : row.members.map(member => ({ ...member, status: post.status })) }] });
  });
  const deps: HostProviderShareCommandDeps = {
    lifecycle: {
      userDataDir: profile, connected: () => true,
      effects: {
        activeControllers: () => [], async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {}, async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() { assert.fail('must use vault'); }, async withWriter() { assert.fail('must use ledger'); },
      },
      onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
      onMembershipChange: () => () => undefined,
      lists: {
        serverApi: createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
        endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global',
        isAuthenticated: () => true, isBoundaryPending: () => false,
        isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
      },
      owned: { selfDeviceId: () => device, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
      directory: { revocation: () => null, read: async () => { throw new Error('unexpected directory'); } },
    },
    authority: { lease: () => deliveryLease, leaseProfile: () => profile },
    ownerWrite: management ? { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => device } : undefined,
    ...(withGuestRequest ? { guestRequest: { authApiBaseUrl: () => PARITY_ENDPOINT } } : {}),
    relay: {
      online: () => state.online,
      onChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
  };
  let bound: unknown;
  const sent: number[] = [];
  const pushes: string[] = [];
  type RecordUsage = ReturnType<typeof createHostStandbyUsage>['record'];
  let record: RecordUsage;
  const events = createHostProviderShareEvents({
    publish(event) { pushes.push(event.channel); }, ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => device,
  });
  const engine = 'acp-plugin:sample-plugin:sample';
  const noNetwork = async (): Promise<never> => { throw new Error('unexpected quota read'); };
  const models = createRemoteModelAccessStore({ filePath: () => path.join(profile, 'models.json'), scopeKey: activeOwnerScopeKey });
  const writer = (inputs: Parameters<typeof createHostShareWriter>[0]) => {
    bound = inputs.authority;
    return createHostShareWriter(inputs);
  };
  const build = () => wireHostShares(deps, {
    admission: () => admission,
    deliveryScope: shareDeliveryScope,
    management: management ? writer => {
      gate = createHostProviderShareOwnerGate({ writer });
      const requestView = gate.gate.requestView;
      gate.gate.requestView = () => { post.views++; return requestView(); };
      return {
        gate: gate.gate, onPending: assert.fail,
        create: createProviderShareOwnerWriteLocal,
      };
    } : undefined,
    events: actions ? events : undefined,
    cross: actions ? input => cross = createHostProviderShareGuestCrossRegion({
      ...input, userId: () => owner, authRealm: () => 'global',
      device: () => ({ id: device, name: 'Desk', platform: 'linux' }), changed: () => {},
      endpoints: region => ({ authApiBaseUrl: 'https://auth.' + region + '.invalid', deviceLinkApiBaseUrl: 'https://link.' + region + '.invalid' }),
    }) : undefined,
    proof: actions ? input => {
      let epoch: { scope: string; deviceId: string; shareId: string; revision: number } | undefined;
      return createHostShareExecutorProof({ ...input, executors: {
        epoch(shareId) {
          const scope = input.lifecycle.runtimeKey();
          if (!scope || shareId !== row.shareId) return null;
          if (scope !== epoch?.scope) epoch = Object.freeze({ scope, shareId, deviceId: device, revision: 1 });
          return epoch;
        },
        private: epoch => ({ epoch, complete: true, rows: [] }),
        linked: epoch => ({ epoch, complete: true, rows: [] }),
        delegations: epoch => ({ epoch, complete: true, rows: [] }),
        transitions: epoch => ({ epoch, complete: true, rows: [] }),
        wallTime: Date.now, monotonicTime: () => performance.now(),
      } });
    } : undefined,
    standby: actions ? context => {
      const connection = bindShareStandby<Parameters<RecordUsage>, void>(context, {
        endpoint: deps.lifecycle.lists.endpoint,
        files: () => ({
          members: path.join(profile, owner, 'provider-share-standby-members.json'),
          usage: path.join(profile, owner, 'provider-share-standby-usage.json'),
        }),
        queue(input) {
          const scope: HostStandbyUsageScope = {
            ...input, io: createNodeStandbyFileIo(() => input.file), executor: () => 'executor',
            async send(_share, entry, options) { options.beforeSend(); sent.push(entry.sequence); },
          };
          return createHostStandbyUsage(scope, () => input.current() ? scope : null);
        },
        guests(input) {
          const members = createHostStandbyMembers(createNodeStandbyFileIo(() => input.file));
          const refuse = async (): Promise<never> => { throw new Error('B11 unavailable'); };
          const scope = {
            ...input, ...members.ports, route: () => null, enabled: () => false,
            prepare: refuse, accept: refuse, complete: refuse, cleanup: refuse,
          };
          return createHostStandbyGuests(scope, () => input.current() ? scope : null,
            () => ({ leases: () => [], invalidate() {}, applyAvailability: refuse }));
        },
        reconnect: ports => createHostStandbyReconnect({ ...ports, warn() {} }),
      });
      record = connection.record;
      return connection;
    } : undefined,
    partyGrant: inputs => createHostPartyUsageGrant({ ...inputs, account }),
    writer,
    attribution: (inputs, policy) => createHostShareAttribution({
      policy: actions ? {
        ...policy, remoteModelAccess: models, runHost: () => null, providers: { listProviders: async () => [] },
        pluginEngines: () => [{ providerId: engine, name: 'Engine', models: [{ id: 'm1' }] }],
        modelAvailable: () => true, async revalidateRemoteModelAccess(check) { check(); },
        ownedChanged() {}, catalogChanged() {}, providerChanged() {},
        prepareLogin: async () => {}, subscriptionLogin: () => null, subscriptionUsage: () => undefined, standaloneLogin: () => 'not-applicable', accountKind: () => 'org',
        deviceLinkApiBaseUrl: () => PARITY_ENDPOINT, modelAccessApiBaseUrl: () => PARITY_ENDPOINT, quotaGeneration: () => 0,
        usageService: { readClaudeSubscription: noNetwork, readXaiSubscription: noNetwork, readCodexRateLimits: noNetwork },
        serverApi: deps.lifecycle.lists.serverApi,
        enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, triggerRefresh: noNetwork },
      } : undefined,
      ...inputs, account, selfDeviceId: () => device, session: { providerOf: () => 'openai', bindingOf: () => null },
      recordFailed() {},
    }),
    vault: {
      codec: () => codec, linkedSharesFile,
      routes: {
        network: {
          service: () => null, encryptedActive: () => false, allowLegacy: () => { if (service.writer.state().writers === 2) state.checked++; return state.aliases; }, member: () => null,
          realm: 'global', serverRoot: PARITY_ENDPOINT, app: 'cindy', displayName: () => null,
          fetch: async () => { throw new Error('unexpected transport'); },
          createWebSocket: () => { throw new Error('unexpected socket'); },
          identityCard: async () => { throw new Error('unexpected identity'); },
        },
        legacy() { throw new Error('unexpected legacy'); },
        extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic' },
      },
      linked: {
        createLinked: createProviderShareLinkedHost, member: () => null, official: () => null, realm: () => 'global',
        supportsLinked: () => false, now: Date.now, schedule() { throw new Error('unexpected timer'); },
        retryFailed: () => assert.fail(), executors: { invalidate() {} }, business() { throw new Error('unexpected call'); },
      },
    },
  });
  const service = build();
  const notify = () => { for (const listener of [...boundaries]) listener(); };
  t.after(async () => {
    await service.close();
    if (management) configureProviderShareApprovalWindows(null);
    commitVolatileAppSession('signed-out', null, true);
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  return {
    peer, cross: () => cross, gate: () => gate!, deliveryLease, post, service, state, profile, deps, build, notify, listeners, account, bound, reads, sent, pushes, engine, recorder: () => record,
    replace: () => { admission = { ...lease }; },
    hold(value: boolean) { state.held = value; state.hold++; notify(); },
    relay(value: boolean) { state.online = value; for (const fn of [...listeners]) fn(); },
  };
}

const step = { confirmRetired: () => true };
test('the writer, command and membership share authority and ledger, but guests stay denied without B11', async t => {
  const { service, bound, profile } = await fixture(t);
  assert.equal(await service.start(), true);
  const current = service.current()!;
  assert.equal(current.command.authority, bound);
  assert.equal(service.authority, bound);
  assert.ok(service.usage.views.usageStore());
  assert.ok(fs.existsSync(path.join(profile, 'remote-agent', 'provider-share-usage.json')));
  assert.throws(current.guest);
  const peer = 'guest';
  assert.deepEqual(current.command.lifecycle.guestAccess(peer), { denied: 'host-not-running' });
  assert.throws(() => current.command.lifecycle.captureGuest(peer));
  assert.throws(() => current.command.lifecycle.captureExecutionGuest(peer));
  assert.equal(current.command.lifecycle.accessStamp(), null);
  const raw = current.command.lifecycle.rawOwned()!;
  const rows = raw.complete()!;
  Reflect.set(rows[0]!, 'shareId', 'other');
  assert.equal(raw.complete()![0]!.shareId, row.shareId);
  assert.equal(rows.length, 1);
  assert.ok(await current.refresh());
  assert.equal(raw.complete(), null);
  assert.equal(await service.handover(step), true);
  assert.equal(current.reconciled(), false);
  assert.equal(service.writer.state().generation, 1);
  assert.notEqual(service.current(), current);
  assert.throws(() => current.vault.routeView.allowsLegacy());
});

test('partial service injection fails before command subscriptions', async t => {
  const { deps, listeners, service } = await fixture(t);
  for (const services of [{ usage: service.usage }, { authority: service.authority }]) {
    const partial = { ...deps };
    Reflect.set(partial, 'services', services);
    assert.throws(() => createHostProviderShareCommand(partial), /together/);
  }
  assert.equal(listeners.size, 0);
});

test('stopping sharing preserves personal records through restart and closing the account fences the recorder', async t => {
  const { service, build, account } = await fixture(t);
  const record = service.attribution.party.recorder();
  assert.ok(await service.start());
  const before = service.writer.state().generation;
  const stopping = service.stop();
  await record.local(usage);
  assert.ok(await stopping);
  assert.equal(service.writer.state().generation, before);
  assert.equal(service.current(), undefined);
  await record.local(usage);
  assert.ok(fs.statSync(account().file).size > 0);
  assert.throws(() => service.authority.capture());
  await service.close();
  await assert.rejects(record.local(usage));
  const next = build();
  try {
    assert.ok(await next.start());
    assert.equal(next.writer.state().generation, 0);
    await next.attribution.party.recorder().local(usage);
    assert.equal(next.attribution.party.state().ready, true);
  } finally { await next.close(); }
});

test('route policy mismatch and unavailable lists prevent readiness, including a zero-generation start', async t => {
  const { service, state } = await fixture(t);
  state.aliases = false;
  assert.equal(await service.start(), false);
  assert.equal(service.current()!.reconciled(), false);
  state.aliases = true;
  assert.ok(await service.current()!.refresh());
  state.fail = true;
  assert.equal(await service.handover(step), false);
  assert.equal(service.current()!.reconciled(), false);
  state.fail = false;
  assert.ok(await service.current()!.refresh());
});

test('disconnect, hold and profile replacement fence every old generation', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const live = f.service.current()!;
  f.relay(false);
  assert.equal(live.reconciled(), false);
  f.relay(true);
  assert.ok(await live.settled());
  const grant = f.service.authority.capture();
  f.hold(true);
  assert.equal(live.reconciled(), false);
  assert.throws(grant.check);
  f.hold(false);
  assert.ok(await live.settled());
  f.replace();
  assert.equal(live.reconciled(), false);
  assert.throws(() => live.vault.routeView.allowsLegacy());
});

test('wired route reads pin delivery and boundary across hold but never survive writer retirement', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const { vault } = f.service.current()!;
  const current = vault.access.open(() => {});
  f.hold(true);
  assert.equal(current.device(), device);
  assert.equal(vault.access.open(() => {}).allowsLegacy(), true);
  assert.throws(vault.routeView.allowsLegacy);
  f.hold(false);
  assert.ok(await f.service.current()!.settled());
  assert.equal(current.device(), device);
  const boundary = t.mock.method(f.deps.lifecycle.lists, 'isBoundaryPending', () => true);
  assert.throws(current.device);
  assert.throws(() => vault.access.open(() => {}));
  boundary.mock.restore();
  const revoke = t.mock.method(f.deliveryLease, 'assertDeliveryCurrent', () => { throw new Error('delivery expired'); });
  assert.throws(current.device, /delivery expired/);
  revoke.mock.restore();
  assert.ok(await f.service.handover(step));
  assert.throws(current.device);
  assert.equal(f.service.current()!.vault.access.open(() => {}).device(), device);
});

for (const mode of ['switch', 'logout']) test(mode + ' closes both authorities', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const record = f.service.attribution.party.recorder();
  const grant = f.service.authority.capture();
  if (mode === 'switch') commitVolatileAppSession('cloud', 'other-owner', true);
  else commitVolatileAppSession('signed-out', null, true);
  f.notify();
  assert.throws(grant.receipt);
  await assert.rejects(record.local(usage));
  await f.service.close();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.service.writer.state().phase, 'closed');
});

function pauseRead(f: Awaited<ReturnType<typeof fixture>>) {
  let signal!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  f.reads.push(async () => { signal(); await wait; });
  return { started, release };
}

test('a delayed pre-reconnect list cannot settle the successor or stand in for its forced read', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const old = pauseRead(f);
  const successor = f.service.handover(step);
  await old.started;
  const live = f.service.current()!;
  const mark = f.state.checked;
  const after = pauseRead(f);
  f.relay(false);
  f.relay(true);
  old.release();
  await after.started;
  assert.equal(live.reconciled(), false);
  assert.equal(f.state.checked, mark);
  const last = live.refresh();
  after.release();
  await successor;
  assert.equal(await last, true);
  assert.equal(live.reconciled(), true);
  assert.ok(f.state.checked > mark);
});

test('handover waits for an in-flight ledger write and fences its grant before the successor starts', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const old = f.service.current()!;
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const writing = f.service.usage.transact(async (_store, tx) => {
    entered();
    await wait;
    tx.check();
  });
  await inside;
  const rejected = assert.rejects(writing);
  const next = f.service.handover(step);
  assert.equal(f.service.writer.state().phase, 'blocked');
  assert.equal(f.service.current(), old);
  assert.equal(old.reconciled(), false);
  release();
  await rejected;
  assert.equal(await next, true);
  assert.notEqual(f.service.current(), old);
  assert.equal(f.service.writer.state().writers, 0);
});

test('refusing retirement leaves no active writer and only a later successful handover recovers', async t => {
  const { service } = await fixture(t);
  assert.ok(await service.start());
  const prior = service.authority.capture();
  const next = service.handover({ confirmRetired: () => false });
  assert.throws(prior.check);
  assert.throws(() => service.authority.capture());
  assert.equal(await next, false);
  assert.equal(service.writer.state().phase, 'blocked');
  assert.equal(service.current(), undefined);
  assert.throws(service.start);
  assert.ok(await service.handover(step));
  assert.throws(prior.check);
});

test('stopping sharing and reopening it never revives an old operation under the same owner', async t => {
  const { service } = await fixture(t);
  assert.ok(await service.start());
  const previous = service.current()!;
  const grant = service.authority.capture();
  await service.stop();
  assert.ok(await service.start());
  assert.throws(grant.check);
  assert.throws(previous.command.owner.assertCurrent);
  assert.equal(await previous.refresh(), false);
  assert.ok(service.current()!.reconciled());
});

test('policy and executor proof capture exactly the command scope, unique across same-account restarts', async t => {
  const { service } = await fixture(t);
  assert.ok(await service.start());
  const first = service.current()!.command;
  const initial = first.authority.capture();
  assert.equal(initial.scope, first.lifecycle.runtimeKey());
  await service.stop();
  assert.ok(await service.start());
  const next = service.current()!.command;
  assert.notEqual(initial.scope, next.lifecycle.runtimeKey());
  assert.equal(next.authority.capture().scope, next.lifecycle.runtimeKey());
  assert.throws(initial.check);
});

test('six consumers keep the reconnect-gated lifecycle even with a complete local owner roster', async t => {
  const f = await fixture(t);
  const { service, profile } = f;
  assert.ok(await service.start());
  const { command } = service.current()!;
  const models = createRemoteModelAccessStore({ filePath: () => path.join(profile, 'models.json'), scopeKey: activeOwnerScopeKey });
  const peer = providerShareGuestPeer(row.shareId, row.members[0]!.memberId, 'guest-pc');
  const signal = new AbortController().signal;
  const policyRevision = () => 0;
  function unexpected(): never { throw new Error('unexpected direct execution'); }
  const visible = new Set<string>();
  const inspect = (key: string, session: unknown) => {
    assert.equal(session, command.lifecycle);
    visible.add(key);
  };
  const wired = command.consumers({
    ownerAccess(input) {
      inspect('access', input.lifecycle);
      const scope = { ...input, models, scopeKey: activeOwnerScopeKey, policyRevision, remoteControlEnabled: () => true };
      return createHostProviderShareOwnerAccess(() => scope);
    },
    execution(input) {
      inspect('execution', input.lifecycle);
      const scope = {
        ...input, models, policyRevision, usage: service.usage.reader()!, ownerLifetime: getDataOwnerLifetime,
        readProviders: async () => [], providerAllowed: () => true, modelAvailable: () => true,
        reshares: {
          read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
          requested: unexpected, changed: unexpected, warn: unexpected, abortRuns: unexpected,
        },
      };
      return createHostProviderShareExecution(() => scope);
    },
    directJournal(input) {
      inspect('journal', input.lifecycle);
      assert.equal(input.withWriter, service.usage.journal.withWriter);
      return createHostShareDirectJournal({
        ...input, ownerScope: activeOwnerScopeKey(), ownerDeviceId: device, signal, policyRevision,
        executorAllowed: () => false, targetAllowed: () => false, standbyLimit: () => null,
        transport: { renew: unexpected, grant: unexpected, revoke: unexpected, revokePair: unexpected, disarm: unexpected, forget: unexpected },
      });
    },
    directSwitch(receipts) {
      const assembly = createHostShareDirectAllocation(receipts.journal, {
        delegated: () => false, group: () => null, sharing: () => false, track: unexpected, plan: unexpected,
        caps: unexpected, authorize: unexpected, verify: unexpected, bindPolicy: unexpected, temporary: () => false,
      });
      inspect('switch', assembly.state.journal.operations.scope.lifecycle);
      return createHostShareDirectExecution(assembly, receipts, {
        delegation: {
          sessionAllowed: () => false, sessionDelegated: () => false, prepareDelegatedOpen: unexpected,
          acceptDelegated: unexpected, beginDelegatedTurn: unexpected, admitStandby: unexpected,
          releaseStandby: unexpected, delegate: unexpected, forget: unexpected,
        },
        plan: unexpected, issue: unexpected, account: unexpected, available: () => false,
      });
    },
    policyInputs(input) {
      inspect('policy', input.lifecycle());
      return captureSharePolicyRuntime(input);
    },
    ownerState(input) {
      inspect('state', input.lifecycle());
      return createHostProviderShareOwnerState({
        ...input, partyUsage: service.attribution.party.views.partyUsage, activeControllers: () => [],
        memberTokenLimit: () => null, approvals: { quietRequestIds: () => [], watchedRequests: () => [] },
        deviceNames: { known: () => null, lastKnown: () => ({}) }, pricing: { getGatewayModelPricing: async () => null },
      });
    },
  });
  assert.equal(visible.size, 6);
  assert.equal(wired.receipts.journal.operations.scope.access, wired.access);
  f.relay(false);
  assert.equal(command.reconnect.open(), false);
  assert.equal(command.group.ownedShares()?.[0]?.shareId, row.shareId);
  assert.equal(wired.state.share()?.ownedShares()?.[0]?.shareId, row.shareId);
  assert.equal(wired.access.guestAccess(peer), null);
  assert.equal(wired.direct.sessionAllowed(peer, 'session'), false);
  assert.throws(() => wired.execution.guest.captureGuestExecution(peer));
  assert.throws(() => wired.receipts.journal.operations.scope.lifecycle.captureExecutionGuest(peer));
  assert.equal(wired.policy.lifecycle, command.lifecycle);
  f.relay(true);
  assert.ok(await service.current()!.settled());
  assert.ok(await service.handover(step));
  assert.throws(wired.policy.check);
  assert.equal(wired.direct.sessionAllowed(peer, 'session'), false);
});

test('standby drains real queue on reconnect, hold release, handover and restart with fresh guards', async t => {
  const f = await fixture(t, true);
  const { service, sent } = f;
  const identity = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main', generation: 'instance' };
  assert.ok(await service.start());
  const current = service.current()!;
  assert.equal(current.standby?.ready(), true);
  const save = f.recorder();
  await save(identity, usage.samples);
  f.relay(false);
  assert.equal(current.standby?.ready(), false);
  f.relay(true);
  assert.ok(await current.settled());
  assert.deepEqual(sent, [1]);
  await save(identity, usage.samples);
  f.hold(true);
  assert.equal(current.standby?.ready(), false);
  await assert.rejects(save(identity, usage.samples));
  assert.equal(sent.length, 1);
  f.hold(false);
  assert.ok(await current.settled());
  assert.deepEqual(sent, [1, 2]);
  assert.equal(current.standby?.ready(), true);
  await save(identity, usage.samples);
  assert.ok(await service.handover(step));
  assert.deepEqual(sent, [1, 2, 3]);
  await assert.rejects(save(identity, usage.samples));
  await f.recorder()(identity, usage.samples);
  await service.stop();
  assert.ok(await service.start());
  assert.deepEqual(sent, [1, 2, 3, 4]);
  assert.ok(f.pushes.length > 0);
  await service.close();
  await assert.rejects(f.recorder()(identity, usage.samples));
});

test('owner callbacks re-enter the vault only after leaving both locks and cannot reuse the route port', async t => {
  const { service } = await fixture(t);
  assert.ok(await service.start());
  const { command, vault } = service.current()!;
  const view = service.writer.openView();
  t.after(() => view.release());
  const check = command.owner.capture();
  let refreshed = 0;
  let expired!: () => boolean;
  const request = {
    owner: command.lifecycle.owner, action: 'revoke-link', view: () => view, vault, check,
    onPending: assert.fail,
    async fresh() {
      await command.lifecycle.refresh('management');
      const raw = command.lifecycle.rawOwned()!;
      return () => assert.ok(raw.complete());
    },
    async refresh() {
      assert.throws(expired);
      await vault.withRoutes(check, async ports => { ports.check(); refreshed++; });
    },
  };
  await withOwnerPost(request, async (source, ports) => {
    const owner = source()!;
    expired = ports.agentNet.allowsLegacy;
    assert.ok(expired());
    await assert.rejects(vault.withRoutes(check, async () => assert.fail()), /already open/);
    await owner.refresh('management');
    await owner.refresh('revoke-link');
    assert.equal(refreshed, 0);
  });
  assert.equal(refreshed, 1);
  assert.throws(expired);
});

test('executor dispatch rechecks the live vault and never transfers an old ticket across hold', async t => {
  const { service, state, hold } = await fixture(t, true);
  assert.ok(await service.start());
  const { proof } = service.current()!.command;
  const item = { kind: 'publish' as const, shareId: row.shareId };
  assert.equal(proof!.evidence.executorProof(row.shareId), 'legacy');
  const ticket = proof!.prepare(item)!;
  assert.ok(ticket);
  state.aliases = false;
  assert.deepEqual(await ticket.send(async () => assert.fail()), { status: 'denied' });
  state.aliases = true;
  const late = proof!.prepare(item)!;
  hold(true);
  assert.deepEqual(await late.send(async () => assert.fail()), { status: 'denied' });
});

test('policy command and execution use one party ledger but cannot carry a grant across a handover', async t => {
  const { service, engine } = await fixture(t, true);
  assert.ok(await service.start());
  const execution = service.attribution.policy!.execution;
  const controller = new AbortController();
  const registration = { connection: Symbol('doc'), document: 'share-settings', owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
  const scope = { registration, signal: registration.signal, assertCurrent() { controller.signal.throwIfAborted(); } };
  const local = service.current()!.command.local;
  const raw = { action: 'set-owner-token-limit', providerId: engine,
    tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 10 } };
  const save = await local(registration, raw.action)!.prepare(raw, scope);
  assert.ok('commit' in save);
  await save.commit(scope.assertCurrent);
  const old = execution.captureOwnerExecution(engine);
  await service.attribution.party.captureDevice('phone', 'device').record('phone', { ...usage, providerId: engine });
  assert.equal(execution.ownerTokenLimitAllows(engine), false);
  assert.throws(old, { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
  const read = local(registration, 'get-owner-token-limit')!;
  const query = { action: 'get-owner-token-limit', providerId: engine };
  const prepared = await read.prepare(query, scope);
  const result = 'commit' in prepared ? await prepared.commit(scope.assertCurrent) : prepared.result;
  assert.equal((result as { status: { usedTokens: number } }).status.usedTokens, 12);
  assert.ok(await service.handover(step));
  assert.throws(read.assertCurrent);
  assert.equal(execution.ownerTokenLimitAllows(engine), false);
  controller.abort();
});

for (const end of ['handover', 'close']) {
  test(end + ' clears an armed reconnect abort retry on the old command', async t => {
    const f = await fixture(t);
    let failing = false;
    let failures = 0;
    f.deps.lifecycle.effects.abortControllers = async () => {
      if (failing) { failures++; throw new Error('retry later'); }
    };
    const service = f.service;
    assert.ok(await service.start());
    failing = true;
    const scheduled = t.mock.method(globalThis, 'setTimeout');
    const cancelled = t.mock.method(globalThis, 'clearTimeout');
    f.relay(false);
    await Promise.resolve();
    f.relay(true);
    await new Promise(resolve => setImmediate(resolve));
    failing = false;
    assert.ok(failures >= 2);
    const armed = scheduled.mock.calls.find(call => call.arguments[1] === 1000 && !call.result?.hasRef());
    assert.ok(armed?.result);
    assert.equal(service.current()!.command.reconnect.open(), false);
    if (end === 'close') await service.close();
    else assert.ok(await service.handover(step));
    assert.ok(cancelled.mock.calls.some(call => call.arguments[0] === armed.result));
  });
}

for (const origin of ['local', 'inbound'] as const) {
  for (const timing of ['normal', 'fresh', 'before', 'after', 'closed'] as const) {
    test(origin + ' member POST uses its own live B10 view at transaction entry: ' + timing, async t => {
      const f = await fixture(t, false, true);
      assert.ok(await f.service.start());
      const { command } = f.service.current()!;
      const applied = t.mock.method(command.lifecycle.owner()!, 'applyMemberChange');
      const controller = new AbortController();
      const registration = { connection: Symbol(), document: 'main', owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
      let link = 0;
      const input = { action: 'set-member', memberId: 'member-a', status: 'pause' };
      const inbound = f.gate().inbound({
        local: command.local, owner: command.lifecycle.owner, ownerStamp: getActiveDataOwnerPushStamp, changed() {},
        peers: { remoteControlEnabled: () => true, controllerAllowed: id => id === 'laptop', linkEpoch: () => link },
      });
      const invoke = async () => {
        if (origin === 'inbound') return (await inbound.handle('laptop', { action: 'manage-share', command: input }))!.result;
        const port = command.local(registration, input.action)!;
        const prepared = await port.prepare(input, { registration, signal: controller.signal, assertCurrent() {} });
        assert.ok('commit' in prepared);
        return prepared.commit(() => {});
      };
      let transfer: Promise<boolean> | undefined;
      const handover = () => { transfer = f.service.handover(step); };
      if (timing === 'closed') f.post.before = () => { controller.abort(); link++; };
      if (timing === 'before' || timing === 'after') {
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const wait = new Promise<void>(resolve => { release = resolve; });
        f.post[timing] = () => { enter(); return wait; };
        const rejected = assert.rejects(invoke());
        await entered;
        handover();
        release();
        await rejected;
      } else if (timing === 'fresh') {
        if (origin === 'inbound') f.reads.push(async () => {});
        const read = pauseRead(f);
        const rejected = assert.rejects(invoke());
        await read.started;
        handover();
        read.release();
        await rejected;
      } else if (timing === 'normal') assert.deepEqual(await invoke(), { ok: true });
      else await assert.rejects(invoke());
      if (['fresh', 'before', 'after'].includes(timing)) {
        assert.ok(transfer);
        assert.equal(await transfer, true);
      }
      const sent = timing === 'normal' || timing === 'after' ? 1 : 0;
      assert.equal(f.post.sent, sent);
      assert.equal(applied.mock.callCount(), sent);
      if (sent) assert.ok(applied.mock.calls[0].arguments[2]);
      assert.equal(f.post.views, timing === 'fresh' ? 0 : 1);
      assert.equal(f.post.writes, 0);
      assert.throws(() => f.gate().gate.requestView());
      controller.abort();
    });
  }
}

async function wiredLedger(t: TestContext) {
  const f = await fixture(t);
  assert.ok(await f.service.start());
  const ledger = f.service.usage;
  const member = row.members[0]!;
  const key = { ownerScope: f.deps.lifecycle.lists.shareOwnerKey()!, ownerDeviceId: device, shareId: row.shareId, memberId: member.memberId };
  const view = ledger.openUsage(() => {});
  assert.ok(view.memberGenerationReady(key, member.joinedAt));
  const tokens = () => view.memberTokenSnapshot(new Set([key.shareId]), 'openai', key.memberId).models;
  return { ...f, key, ledger, view, tokens };
}

test('wired ledger rejects revoked borrowed writes and restores only durable usage across handover', async t => {
  const { service, ledger, key, view, tokens, hold } = await wiredLedger(t);
  let revoked = false;
  await ledger.transact(async (store, tx) => {
    await assert.rejects(tx.borrow(async () => {
      ledger.journal.openUsage(() => { if (revoked) throw new Error('revoked'); });
      revoked = true;
      store.record(key.shareId, key.memberId, usage);
    }), /revoked/);
    await store.flush();
  });
  assert.deepEqual(tokens(), []);
  await assert.rejects(ledger.transact(async (store, tx) => {
    await assert.rejects(tx.borrow(async () => {
      store.record(key.shareId, key.memberId, usage);
      throw new Error('lost');
    }), /lost/);
    await store.flush();
  }));
  assert.equal(ledger.state().ready, false);
  await ledger.reader().preload();
  assert.deepEqual(tokens(), []);
  hold(true);
  await assert.rejects(ledger.withWriter(async () => assert.fail('entered while held')), { code: 'PRECONDITION_FAILED' });
  hold(false);
  assert.ok(await service.handover(step));
  await ledger.journal.withWriter(async check => {
    const current = ledger.journal.openUsage(check);
    assert.notEqual(view, current);
    assert.throws(() => view.record(key.shareId, key.memberId, usage));
    current.record(key.shareId, key.memberId, usage);
    await current.flush();
  });
  assert.deepEqual(tokens(), [{ model: 'gpt', tokens: 12 }]);
});

test('wired ledger rechecks receipt admission before rename and deduplicates the durable retry', async t => {
  const { service, profile, ledger, key, tokens } = await wiredLedger(t);
  const saved = {
    ...key, guestDeviceId: 'guest-pc', sessionId: 'task-1', executorDeviceId: 'member-pc',
    executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai', memberKey: 'device:member-1',
    model: 'gpt', memberJoinedAt: row.members[0]!.joinedAt, generation: crypto.randomUUID(), expiresAt: Date.now() + 1_800_000,
  };
  await ledger.journal.withWriter(async check => {
    const store = ledger.journal.openUsage(check);
    await store.registerDirectReceiptRoute(saved);
    await store.commitDirectReceiptRoute(saved);
  });
  const receipt = {
    shareId: key.shareId, memberId: key.memberId, guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId,
    generation: saved.generation, agentKind: saved.agentKind, usageId: crypto.randomUUID(), samples: usage.samples,
  };
  const send = (admit = () => {}) => ledger.recordReceipt({
    ownerScope: key.ownerScope, ownerDeviceId: device, executorDeviceId: saved.executorDeviceId, receipt, admit,
  });
  const file = path.join(profile, 'remote-agent', 'provider-share-usage.json');
  const bytes = fs.readFileSync(file);
  let revoked = false;
  await assert.rejects(send(() => {
    revoked ||= fs.readdirSync(path.dirname(file)).some(name => name.startsWith(path.basename(file) + '.') && name.endsWith('.tmp'));
    if (revoked) throw new Error('revoked');
  }), /revoked/);
  assert.ok(revoked);
  assert.deepEqual(fs.readFileSync(file), bytes);
  await ledger.preload();
  assert.deepEqual(tokens(), []);
  const delivered = await send();
  assert.equal(delivered.reply(), true);
  assert.equal(await send(), delivered);
  assert.ok(await service.handover(step));
  assert.equal((await send()).value, false);
  assert.deepEqual(tokens(), [{ model: 'gpt', tokens: 12 }]);
});

test('wired guest recovery shares the peer read and drops confirmed rows at the writer boundary', async t => {
  const f = await fixture(t, true);
  assert.ok(await f.service.start());
  const cross = f.cross().guestCrossRegion;
  f.peer.enabled = true;
  const count = f.peer.sessions;
  assert.deepEqual(await Promise.all([cross.waitForReceived(), cross.waitForReceived()]), [true, true]);
  assert.equal(f.peer.sessions, count + 1);
  f.hold(true);
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.peer.sessions, count + 1);
  f.hold(false);
  assert.ok(await f.service.current()!.refresh());
  f.peer.fail = true;
  assert.equal(await cross.waitForReceived(), false);
  f.peer.fail = false;
  const explicit = f.cross().received.refresh('cn');
  assert.equal(await cross.waitForReceived(), true);
  await explicit;
  assert.equal(f.peer.sessions, count + 3);
  assert.ok(await f.service.handover(step));
  assert.notEqual(f.cross().guestCrossRegion, cross);
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(await f.cross().guestCrossRegion.waitForReceived(), true);
  assert.equal(f.peer.sessions, count + 4);
});

test('wired command preserves #24947 guestReceive, ownerStamp, and receipt-scoped authority', async t => {
  const f = await fixture(t, true, false, true);
  assert.ok(await f.service.start());
  const command = f.service.current()!.command;
  assert.equal(command.authority.receiptScoped, true);
  assert.ok(command.guestReceive);
  assert.deepEqual(command.ownerStamp(), getActiveDataOwnerPushStamp());
});
