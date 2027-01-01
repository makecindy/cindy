import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  pruneProviderShareReshares, readProviderShareReshares, syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import {
  createProviderShareUsageStore, type ProviderShareDirectReceiptRoute as Route,
} from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost, type RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createHostOwnedShareSnapshot } from '../agent/provider-share-owned.js';
import type { ShareGuestGateView } from '../agent/wave4/providerShareGuestAdmissionCore.js';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.js';
import type { ShareRunHost } from '../agent/wave4/providerShareRunHostEffectsCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import {
  createHostShareGuestRuntime, type HostShareGuestHandover, type HostShareGuestJournalSources,
} from './provider-share-guest-runtime.js';
import { createHostProviderShareOwnerAccess } from './provider-share-owner-access.js';
import { createHostShareUsageLedger } from './provider-share-usage.js';
import { createHostShareWriter } from './provider-share-writer.js';

const PROVIDER = 'openai';
const SHARE = 's1';
const MEMBER = 'm1';
const DEVICE = 'owner-device';
const GUEST = providerShareGuestPeer(SHARE, MEMBER, 'guest-pc');
const J1 = '2026-12-01T00:00:00.000Z';
const J2 = '2026-12-02T00:00:00.000Z';
const view = {
  id: PROVIDER, name: 'OpenAI', agents: ['codex'], connected: true, auth: { method: 'oauth', native: 'codex' },
  models: { codex: [{ id: 'gpt', name: 'gpt', disabled: false, efforts: [], defaultEffort: null }] }, routing: { codex: {} },
} as unknown as ProviderView;

const digest = (value: string, size: number) => createHash('sha256').update(value).digest('hex').slice(0, size);
const sample = (tokens: number) => ({
  kind: 'codex' as const, providerId: PROVIDER, memberKey: 'local',
  samples: [{ model: 'gpt', inputTokens: tokens, outputTokens: 0, turns: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
});
const expired = /expired|unavailable/i;

function barrier() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { enter: entered.resolve, entered: entered.promise, open: release.resolve, opened: release.promise };
}

function workspace(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-guest-runtime-')));
  const stops: Array<() => unknown> = [];
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner-test', true);
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, stops };
}

function seedGuestSession(dir: string, hostSessionId: string) {
  const root = path.join(dir, 'remote-agent');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'guest-sessions.json'), JSON.stringify({
    [digest(GUEST, 32)]: { controller: GUEST, hostSessionIds: [hostSessionId], nativeIds: ['native-1'] },
  }));
  const dirs = ['workspaces', 'attachments', 'guest-homes'].map(kind => path.join(root, kind, digest(GUEST, 16)));
  for (const item of dirs) fs.mkdirSync(item, { recursive: true });
  return dirs;
}

type Options = { joinedAt?: string; bind?: boolean; start?: boolean; recover?: boolean; transcriptFails?: number; handover?: HostShareGuestHandover };
type Space = ReturnType<typeof workspace>;

async function harness(t: TestContext, space: Space = workspace(t), options: Options = {}) {
  const { dir, stops } = space;
  const state = {
    owner: 'u1', ownerGeneration: 1, hold: 0, held: false, policy: 0, writer: 1,
    relay: true, agentNet: true, joinedAt: options.joinedAt ?? J1, transcriptFails: options.transcriptFails ?? 0,
  };
  const time = { wall: Date.now(), mono: 1_000 };
  const calls: string[] = [];
  const aborts: boolean[] = [];
  const purged: string[][] = [];
  const warnings: string[] = [];
  const hooks: { forget?: () => Promise<void>; transcripts?: () => void } = {};
  const key = () => (state.held ? null : JSON.stringify([state.owner, state.ownerGeneration, state.hold, state.policy]));
  const ownerScope = () => `global:owner-${state.owner}`;
  const captureOwner = () => {
    const owner = key();
    return () => { if (!owner || owner !== key()) throw new Error('retired owner'); };
  };

  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: key, holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: () => `${state.owner}:${state.policy}`,
  });
  const admission = { profile: dir, assertCurrent() {} };
  const writer = createHostShareWriter({ authority, admission: () => admission, userDataDir: dir });
  const ledger = createHostShareUsageLedger({ writer, epoch: key });
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'models.json'), scopeKey: () => key() ?? 'held' });
  const rows = (): ProviderShareOwned[] => [{
    shareId: SHARE, providerId: PROVIDER, providerLabel: 'OpenAI', hostDeviceId: DEVICE, createdAt: J1, requests: [],
    members: [{ memberId: MEMBER, displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: state.joinedAt }],
  }];
  const execution = {
    models, captureOwner, ownerLifetime: () => state.ownerGeneration, policyRevision: () => state.policy,
    readProviders: async () => [view], providerAllowed: (id: string) => id === PROVIDER, modelAvailable: () => true,
    reshares: {
      read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
      requested() {}, changed() {}, async abortRuns() {}, warn() {},
    },
  };
  const journal: HostShareGuestJournalSources = {
    captureOwner, policyRevision: () => state.policy, executorAllowed: device => device === 'member-pc',
    targetAllowed: () => true, standbyLimit: () => 2,
    transport: {
      async forget(_device, request, guard) {
        assert.ok('directGuest' in request);
        calls.push(`forget:${request.directGuest.forgetId}:${request.directGuest.cleanupEpoch}`);
        await hooks.forget?.();
        guard.check();
        return true;
      },
      async renew() { calls.push('renew'); throw new Error('unexpected renewal'); },
      async grant() { calls.push('grant'); },
      async disarm() { calls.push('disarm'); },
      async revoke() { calls.push('revoke'); },
      async revokePair() { calls.push('revokePair'); },
    },
  };

  let remote!: RemoteAgentHost;
  let current: ShareRunHost | null = null;
  const wrap = (target: RemoteAgentHost): ShareRunHost => ({
    activeControllers: () => target.activeControllers(),
    async abortControllers(match) {
      aborts.push(match(GUEST));
      await target.abortControllers(match);
    },
    purgeControllers: (match, strict, guard) => target.purgeControllers(match, strict, guard),
  });
  const runtime = createHostShareGuestRuntime({
    scope: () => { const k = key(); return k ? { key: k, ownerScope: ownerScope(), ownerDeviceId: DEVICE } : null; },
    usage: ledger,
    runHost: () => current,
    captureWritable() {
      const generation = state.writer;
      return () => { if (state.held || state.writer !== generation) throw new Error('writer expired'); };
    },
    access: lifecycle => createHostProviderShareOwnerAccess(() => {
      const k = key();
      return k ? { lifecycle, models, scopeKey: () => k, captureOwner, policyRevision: () => state.policy, remoteControlEnabled: () => true } : null;
    }),
    execution: () => execution,
    journal: () => journal,
    async reconcileLinked(_roster, check) { check(); },
    ...(options.handover ? { handover: options.handover } : {}),
    clock: { wall: () => time.wall, mono: () => time.mono },
    warn: message => { warnings.push(message); },
  });
  remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    ...runtime.guest, isAgentAvailable: () => true,
    startHosted: async () => { throw new Error('unexpected start'); },
    captureOwner: () => key() ?? 'held', isOwnerCurrent: owner => owner === key(),
    isControllerAuthorized: id => runtime.admission.access.guestAccess(id) !== null,
    controllerTrust: () => 'guest', runsRoot: path.join(dir, 'remote-agent'),
    async purgeHostedTranscripts(hostSessionIds, nativeIds) {
      purged.push([...hostSessionIds, ...nativeIds]);
      hooks.transcripts?.();
      if (state.transcriptFails > 0) {
        state.transcriptFails--;
        throw new Error('transcript purge failed');
      }
    },
  });
  current = wrap(remote);
  const boundary = new Set<() => void>();
  const lifecycle = createShareLifecycleCore({
    userDataDir: dir, connected: () => state.relay,
    scope: () => { const k = key(); return k ? { key: k, ownerScope: ownerScope(), deviceId: DEVICE } : null; },
    onBoundary: listener => { boundary.add(listener); return () => boundary.delete(listener); },
    onMembershipChange: () => () => {},
    effects: runtime.lifecycle.effects,
    openUsage: runtime.lifecycle.openUsage,
    openSnapshot: hooksIn => createHostOwnedShareSnapshot({
      lifecycle: hooksIn, memberReady: hooksIn.events.memberReady,
      selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: id => id === PROVIDER,
      profileHoldGeneration: () => state.hold, isProfileHeld: () => state.held,
      ownerScopeKey: () => key() ?? 'held', shareOwnerKey: () => key() ?? 'held', ownerLifetime: () => state.ownerGeneration,
      isAuthenticated: hooksIn.current, isBoundaryPending: () => false,
      async listOwned() { return structuredClone(rows()); },
    }),
  });

  let gateEpoch = 0;
  let online = state.relay;
  const relayOpen = () => {
    if (state.relay !== online) {
      online = state.relay;
      gateEpoch++;
      if (!online) void runtime.lifecycle.effects.abortControllers(peer => peer === GUEST).catch(() => {});
    }
    return online;
  };
  const pinned = (grant: ReturnType<ShareGuestGateView['captureGuest']>, at: number) => ({
    access: grant.access,
    assertCurrent() {
      if (gateEpoch !== at || !relayOpen()) throw new Error('Share guest authorization expired');
      grant.assertCurrent();
    },
  });
  const reads = { started: 0, finished: 0, stale: false };
  const gated = {
    async refresh(reason?: string) {
      const sequence = ++reads.started;
      await lifecycle.refresh(reason);
      if (!reads.stale && lifecycle.complete() !== null) reads.finished = Math.max(reads.finished, sequence);
    },
    lastReadFinished: () => reads.finished,
    loaded: () => lifecycle.loaded(),
    complete: () => lifecycle.complete(),
    guestAccess: (peer: string) => (relayOpen() ? lifecycle.guestAccess(peer) : { denied: 'host-not-running' as const }),
    captureGuest(peer: string) {
      const at = gateEpoch;
      if (!relayOpen()) throw new Error('Share guest unavailable');
      return pinned(lifecycle.captureGuest(peer), at);
    },
    captureExecutionGuest(peer: string) {
      const at = gateEpoch;
      if (!relayOpen()) throw new Error('Share member unavailable');
      return pinned(lifecycle.captureExecutionGuest(peer), at);
    },
    accessStamp() {
      const inner = relayOpen() ? lifecycle.accessStamp() : null;
      return inner === null ? null : `${gateEpoch}:${inner}`;
    },
  };
  if (options.bind !== false) runtime.bind({ lifecycle: gated, open: relayOpen, readSequence: () => reads.started });

  stops.push(async () => {
    runtime.close();
    await lifecycle.stop();
    await runtime.settled();
    remote.dispose();
  });
  if (options.start !== false) await lifecycle.start();
  if (options.start !== false && options.recover !== false) await runtime.admission.recover();
  return {
    dir, space, state, time, calls, aborts, purged, warnings, hooks, runtime, lifecycle, ledger, writer, reads,
    setRelay(value: boolean) { state.relay = value; relayOpen(); },
    setHost(next: RemoteAgentHost | null) { current = next && wrap(next); },
    remote: () => remote,
    async stop() {
      runtime.close();
      await lifecycle.stop();
      await runtime.settled();
    },
    tokens: () => ledger.reader().memberTokenSnapshot(new Set([SHARE]), PROVIDER, MEMBER).models,
    inspect: () => createProviderShareUsageStore(writer.usageFile, { transactionCheck: () => { throw new Error('read-only'); } }),
    route(overrides: Partial<Route> = {}): Route {
      return {
        ownerScope: ownerScope(), ownerDeviceId: DEVICE, shareId: SHARE, memberId: MEMBER, guestDeviceId: 'guest-pc', sessionId: 'task-1',
        executorDeviceId: 'member-pc', executorProviderId: 'local-openai', agentKind: 'codex', providerId: PROVIDER,
        memberKey: 'device:member', model: 'gpt', memberJoinedAt: state.joinedAt, generation: randomUUID(),
        expiresAt: Date.now() + 30 * 60_000, standbyOnly: true, standbyLimit: 2, ...overrides,
      };
    },
    async commit(route: Route) {
      await ledger.withWriter(async writable => {
        const store = ledger.openUsage(writable);
        await store.registerDirectReceiptRoute(route);
        await store.commitDirectReceiptRoute(route);
      });
    },
  };
}

const admitted = (h: Awaited<ReturnType<typeof harness>>) => 'access' in h.runtime.admission.view.guestAccess(GUEST);

test('only the cutover and the owner activation load the guest runtime, and an unbound runtime refuses every guest entry', async t => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') && /provider-share-guest-runtime|createHostShareGuestRuntime|createShareGuestAdmission|createShareRunHostEffects|createShareDirectLeaseClock/
      .test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), [
    'agent/wave4/providerShareDirectLeaseClockCore.ts', 'agent/wave4/providerShareDirectSourcesCore.ts', 'agent/wave4/providerShareGuestAdmissionCore.ts',
    'agent/wave4/providerShareRunHostEffectsCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-cutover.ts',
    'assembly/provider-share-direct-guest.ts', 'assembly/provider-share-guest-runtime.ts',
    'assembly/provider-share-owner-activation.ts',
  ].map(file => path.normalize(file)));
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), true);

  const h = await harness(t, undefined, { bind: false, recover: false });
  await assert.rejects(h.runtime.admission.recover(), /unavailable/);
  assert.equal(h.runtime.admission.state().phase, 'failed');
  assert.equal(admitted(h), false);
  assert.throws(() => h.runtime.guest.captureGuestExecution(GUEST));
  assert.equal(h.runtime.guest.providerAccess.isAllowed(PROVIDER, GUEST, 'gpt'), false);
});

test('a relay drop closes guest admission at once even while Agent-Net stays online, aborts guest runs and voids earlier grants', async t => {
  const h = await harness(t);
  assert.equal(admitted(h), true);
  const receipt = h.runtime.guest.captureGuestExecution(GUEST);
  const grant = h.runtime.admission.view.captureExecutionGuest(GUEST);
  const stamp = h.runtime.admission.view.accessStamp();
  assert.ok(stamp);
  receipt.recordGuestUsage(GUEST, sample(10));
  await h.runtime.settled();
  assert.deepEqual(h.tokens(), [{ model: 'gpt', tokens: 10 }]);

  const busy = barrier();
  const holding = h.ledger.transact(async () => { busy.enter(); await busy.opened; });
  await busy.entered;
  receipt.recordGuestUsage(GUEST, sample(5));
  h.aborts.length = 0;
  h.setRelay(false);
  assert.equal(h.state.agentNet, true);
  busy.open();
  await holding;
  await h.runtime.settled();
  assert.deepEqual(h.aborts, [true]);
  assert.deepEqual(h.tokens(), [{ model: 'gpt', tokens: 10 }]);
  assert.ok(h.warnings.includes('share guest usage was not recorded'));

  assert.equal(admitted(h), false);
  assert.equal(h.runtime.admission.access.guestAccess(GUEST), null);
  assert.equal(h.runtime.admission.view.accessStamp(), null);
  assert.throws(() => h.runtime.guest.captureGuestExecution(GUEST), expired);
  assert.throws(() => grant.assertCurrent(), expired);
  assert.throws(() => receipt.recordGuestUsage(GUEST, sample(1)), expired);
  assert.equal(h.runtime.guest.providerAccess.isAllowed(PROVIDER, GUEST, 'gpt'), false);
  assert.ok(h.lifecycle.owner(), 'owner-local ports do not go through the guest gate');

  h.setRelay(true);
  assert.equal(admitted(h), true);
  assert.throws(() => grant.assertCurrent(), expired);
  assert.throws(() => receipt.recordGuestUsage(GUEST, sample(1)), expired);
  assert.notEqual(h.runtime.admission.view.accessStamp(), stamp);
  h.runtime.guest.captureGuestExecution(GUEST).recordGuestUsage(GUEST, sample(2));
  await h.runtime.settled();
  assert.deepEqual(h.tokens(), [{ model: 'gpt', tokens: 12 }]);
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 1 });
});

test('after a restart usage, the direct journal and pending cleanup are recovered before any guest is admitted, without redoing committed work', async t => {
  const first = await harness(t);
  first.runtime.guest.captureGuestExecution(GUEST).recordGuestUsage(GUEST, sample(7));
  await first.runtime.settled();
  const saved = first.route();
  await first.commit(saved);
  const provisional = first.route({ sessionId: 'task-2' });
  await first.ledger.withWriter(async writable => {
    await first.ledger.openUsage(writable).registerDirectReceiptRoute(provisional);
  });
  await first.stop();

  const h = await harness(t, first.space, { recover: false });
  assert.equal(h.lifecycle.complete()?.length, 1, 'the lifecycle itself is settled');
  assert.equal(admitted(h), false);
  assert.throws(() => h.runtime.guest.captureGuestExecution(GUEST), expired);
  assert.equal(h.runtime.admission.state().phase, 'idle');
  await h.runtime.admission.recover();
  assert.equal(h.runtime.admission.state().phase, 'ready');
  assert.equal(admitted(h), true);
  assert.deepEqual(h.tokens(), [{ model: 'gpt', tokens: 7 }]);
  assert.deepEqual(h.calls, ['revoke'], 'only the uncommitted route is withdrawn; the committed one is kept, not re-granted');
  const active = h.inspect().listActiveDirectReceiptRoutes(saved.ownerScope);
  assert.deepEqual(active.map(route => [route.generation, route.committedAt !== undefined, route.revokedAt]), [[saved.generation, true, undefined]]);
  const restored = await h.runtime.journal()?.restore(saved);
  assert.equal(restored?.generation, saved.generation);
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 1 });
});

test('recovery while the relay is still down fails instead of declaring ready on an unreconciled journal', async t => {
  const first = await harness(t);
  const provisional = first.route({ sessionId: 'task-2' });
  await first.ledger.withWriter(async writable => {
    await first.ledger.openUsage(writable).registerDirectReceiptRoute(provisional);
  });
  await first.stop();

  const h = await harness(t, first.space, { recover: false });
  h.setRelay(false);
  await assert.rejects(h.runtime.admission.recover(), /open, settled roster/);
  assert.equal(h.runtime.admission.state().phase, 'failed');
  assert.deepEqual(h.calls, []);
  h.setRelay(true);
  assert.equal(admitted(h), false, 'reconnecting alone does not skip the journal recovery');
  await h.runtime.admission.recover();
  assert.deepEqual(h.calls, ['revoke', 'revokePair']);
  assert.deepEqual(h.inspect().listActiveDirectReceiptRoutes(provisional.ownerScope), []);
  assert.equal(admitted(h), true);
});

test('a rejoined member must be strictly cleaned before recovery admits anyone, and a failed cleanup keeps admission closed', async t => {
  const space = workspace(t);
  const first = await harness(t, space);
  await first.stop();
  const hostSessionId = randomUUID();
  const dirs = seedGuestSession(space.dir, hostSessionId);

  const h = await harness(t, space, { joinedAt: J2, transcriptFails: 3, recover: false });
  assert.equal(h.lifecycle.complete(), null, 'the first strict cleanup at start failed');
  await assert.rejects(h.runtime.admission.recover(), /not settled|still pending|not read again/);
  assert.equal(h.runtime.admission.state().phase, 'failed');
  assert.equal(admitted(h), false);
  assert.deepEqual(h.purged, Array.from({ length: 3 }, () => [hostSessionId, 'native-1']), 'start and both recovery reads retried the strict cleanup');
  assert.equal(h.ledger.state().ready, false, 'the failed cleanup transaction dropped the shared usage instance');
  const pending = h.inspect().listPendingMemberCleanup(`global:owner-u1`, DEVICE);
  assert.deepEqual(pending.map(member => [member.memberId, member.joinedAt, member.pendingCleanup]), [[MEMBER, J2, true]]);

  await h.runtime.admission.recover();
  assert.equal(admitted(h), true);
  assert.deepEqual(h.ledger.reader().listPendingMemberCleanup(`global:owner-u1`, DEVICE), []);
  assert.equal(h.purged.length, 4);
  assert.doesNotMatch(fs.readFileSync(path.join(space.dir, 'remote-agent', 'guest-sessions.json'), 'utf8'), /native-1/);
  for (const item of dirs) assert.equal(fs.existsSync(item), false);
});

test('runHost cleanup is exposed as generation-checked effects: it stops before deleting when authority is lost and never counts a replaced host as clean', async t => {
  const space = workspace(t);
  const hostSessionId = randomUUID();
  const dirs = seedGuestSession(space.dir, hostSessionId);
  const h = await harness(t, space);
  const { effects } = h.runtime.lifecycle;
  const index = () => fs.readFileSync(path.join(space.dir, 'remote-agent', 'guest-sessions.json'), 'utf8');

  let calls = 0;
  await assert.rejects(effects.purgeControllers(peer => peer === GUEST, true, () => {
    if (++calls > 1) throw new Error('authority lost');
  }), /authority lost/);
  assert.match(index(), /native-1/);
  assert.deepEqual(h.purged, []);
  for (const item of dirs) assert.equal(fs.existsSync(item), true);

  const replacement = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,  isAgentAvailable: () => false, startHosted: async () => { throw new Error('none'); },
    captureOwner: () => 'x', isOwnerCurrent: () => true, isControllerAuthorized: () => false, controllerTrust: () => 'guest',
    runsRoot: path.join(space.dir, 'other-runs') });
  t.after(() => replacement.dispose());
  h.hooks.transcripts = () => h.setHost(replacement);
  await assert.rejects(effects.purgeControllers(peer => peer === GUEST, true, () => {}), /run host changed/);
  assert.deepEqual(h.purged, [[hostSessionId, 'native-1']]);
  assert.match(index(), /native-1/, 'a replaced host stops the old cleanup before it rewrites the session index');
  h.hooks.transcripts = undefined;

  h.setHost(h.remote());
  await effects.purgeControllers(peer => peer === GUEST, true, () => {});
  assert.doesNotMatch(index(), /native-1/);
  for (const item of dirs) assert.equal(fs.existsSync(item), false);

  h.setHost(null);
  await assert.rejects(effects.purgeControllers(() => true, true, () => {}), /unavailable for strict cleanup/);
  await effects.purgeControllers(() => true, false, () => {});
  assert.deepEqual(effects.activeControllers(), []);

  h.setHost(h.remote());
  h.state.held = true;
  h.aborts.length = 0;
  await effects.abortControllers(peer => peer === GUEST);
  assert.deepEqual(h.aborts, [true], 'aborting still reaches the live host after the scope is gone');
  await assert.rejects(effects.purgeControllers(() => true, true, () => {}), /scope expired/);
  assert.throws(() => effects.activeControllers(), /scope expired/);
});

test('a direct route stops admitting at the earlier lease deadline, even if the wall clock is rolled back', async t => {
  const h = await harness(t);
  const saved = h.route({ expiresAt: h.time.wall + 60_000 });
  await h.commit(saved);
  const journal = h.runtime.journal();
  assert.ok(journal);
  assert.equal((await journal.restore(saved))?.generation, saved.generation);
  h.time.mono += 60_001;
  h.time.wall -= 3_600_000;
  assert.equal(await journal.restore(saved), null);
});

test('a forget is only confirmed while its pendingId and cleanupEpoch still match, so a rejoin in between keeps the new cleanup pending', async t => {
  const h = await harness(t);
  const first = h.route();
  await h.commit(first);
  const enqueue = () => h.ledger.withWriter(async writable => {
    await h.ledger.openUsage(writable).enqueueDirectCleanup(first.ownerScope, () => true);
  });
  await enqueue();
  const pending = h.ledger.reader().pendingDirectCleanupFor(first.ownerScope, first);
  assert.ok(pending);
  assert.equal(pending.cleanupEpoch, 1);

  h.hooks.forget = async () => {
    h.hooks.forget = undefined;
    await h.ledger.withWriter(async writable => {
      const store = h.ledger.openUsage(writable);
      await store.acknowledgeDirectCleanup(pending);
      await store.registerDirectReceiptRoute(h.route());
    });
    await enqueue();
  };
  const controller = new AbortController();
  assert.equal(await h.runtime.lifecycle.effects.forgetDirect(pending, () => {}, controller.signal), false);
  const next = h.ledger.reader().pendingDirectCleanupFor(first.ownerScope, first);
  assert.ok(next);
  assert.notEqual(next.pendingId, pending.pendingId);
  assert.equal(next.cleanupEpoch, 2);
  assert.equal(await h.runtime.lifecycle.effects.forgetDirect(next, () => {}, controller.signal), true);
  assert.deepEqual(h.calls, [`forget:${pending.pendingId}:1`, `forget:${next.pendingId}:2`]);
});

test('an owner switch moves the admission generation: guest runs are aborted, old grants die and the new scope recovers its own usage instance', async t => {
  const h = await harness(t);
  const receipt = h.runtime.guest.captureGuestExecution(GUEST);
  receipt.recordGuestUsage(GUEST, sample(3));
  await h.runtime.settled();
  const { epoch } = h.runtime.admission.state();
  h.aborts.length = 0;
  h.state.owner = 'u2';
  h.state.ownerGeneration++;
  assert.equal(admitted(h), false);
  assert.equal(h.runtime.admission.state().epoch, epoch + 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.aborts, [true]);
  assert.throws(() => receipt.recordGuestUsage(GUEST, sample(1)), /expired|retired owner/);

  await h.lifecycle.refresh('owner-switch');
  await h.runtime.admission.recover();
  assert.equal(admitted(h), true);
  assert.deepEqual(h.tokens(), [{ model: 'gpt', tokens: 3 }], 'usage rows stay keyed by the share, not by the new owner');
  assert.equal(h.ledger.state().recoveries, 2);
});

test('recovery only trusts an owner list read that started after recovery itself, never one carried over from before a handover', async t => {
  const h = await harness(t, undefined, { recover: false });
  h.reads.stale = true;
  await assert.rejects(h.runtime.admission.recover(), /not read again after recovery started/);
  assert.equal(admitted(h), false);
  assert.equal(h.runtime.admission.state().phase, 'failed');
  h.reads.stale = false;
  await h.runtime.admission.recover();
  assert.equal(admitted(h), true);
});

test('a pending vault handover keeps every guest refused until its roster refresh settles, and a failed refresh can be retried', async t => {
  const handover = { generation: 1, waiting: true, attempts: 0, fail: true, checks: [] as Array<() => void> };
  const port: HostShareGuestHandover = {
    generation: () => handover.generation,
    pending: () => handover.waiting,
    async settle(check) {
      handover.attempts++;
      handover.checks.push(check);
      check();
      if (handover.fail) throw new Error('roster refresh failed');
      handover.waiting = false;
    },
  };
  const h = await harness(t, undefined, { recover: false, handover: port });
  await assert.rejects(h.runtime.admission.recover(), /roster refresh failed/);
  assert.equal(admitted(h), false);
  assert.throws(() => h.runtime.admission.view.captureGuest(GUEST), /unavailable/);
  handover.fail = false;
  await h.runtime.admission.recover();
  assert.equal(handover.attempts, 2);
  assert.equal(admitted(h), true);
  const grant = h.runtime.admission.view.captureGuest(GUEST);
  handover.generation++;
  handover.waiting = true;
  assert.equal(admitted(h), false, 'a new handover refuses guests again at once');
  assert.throws(() => grant.assertCurrent(), /expired/);
  await h.runtime.admission.recover();
  assert.equal(handover.attempts, 3, 'a handover under an unchanged owner scope still gets a fresh recovery and settle');
  assert.equal(admitted(h), true);
  h.state.policy++;
  assert.throws(() => handover.checks.at(-1)!(), /unavailable/, 'the settle check dies with the recovery scope');
});
