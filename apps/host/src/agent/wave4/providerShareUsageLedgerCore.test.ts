import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import { readProviderShareUsageHistory } from '../../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import { createProviderPartyUsageStore } from '../../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { getReferenceModelPricing } from '../../../../desktop/src/main/usage/referenceModelPricingCore.js';
import {
  createProviderShareUsageStore, type ProviderShareDirectReceiptRoute as Route, type ProviderShareUsageStore as Store,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createHostShareDirectJournal } from '../../assembly/provider-share-direct-journal.js';
import { createHostShareUsageLedger } from '../../assembly/provider-share-usage.js';
import { createHostShareWriter } from '../../assembly/provider-share-writer.js';
import { createShareMembership, type ShareMemberEffects } from './providerShareMembershipCore.js';
import { createShareUsageLedger, type ShareUsageLedger } from './providerShareUsageLedgerCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from './providerShareWriteAuthorityCore.js';

const OWNER = 'global:owner-u1';
const DEVICE = 'host-1';
const J1 = '2026-12-01T00:00:00.000Z';
const J2 = '2026-12-02T00:00:00.000Z';
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const evidence = { complete: true, current: () => true };

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { enter: entered.resolve, entered: entered.promise, open: release.resolve, opened: release.promise };
}

function profile(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'share-usage-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness(t: TestContext, dir = profile(t), options: { assembly?: boolean } = {}) {
  const hooks: { persist?: () => void } = {};
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const state = { owner: 'u1', ownerGeneration: 1, policy: 0, hold: 0, held: false, scope: 'scope-1' as string | null };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: () => state.scope, holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: () => `${state.owner}:${state.policy}`,
  });
  const admission = { profile: dir, assertCurrent() {} };
  const host = createHostShareWriter({ authority, admission: () => admission, userDataDir: dir });
  const epoch = () => (state.held ? null : JSON.stringify([state.owner, state.ownerGeneration, state.hold, state.policy]));
  const wired = options.assembly ? createHostShareUsageLedger({ writer: host, epoch }) : null;
  const ledger: ShareUsageLedger = wired ?? createShareUsageLedger({
    writer: host, file: host.usageFile, epoch,
    open: (file, transactionCheck) => createProviderShareUsageStore(file, {
      transactionCheck: () => { hooks.persist?.(); transactionCheck(); }, deltaMinBaseEntries: 0,
    }),
  });
  return {
    dir, state, host, ledger, wired, epoch, hooks,
    restart: () => harness(t, dir, options),
    hold() { state.held = true; state.scope = null; state.hold++; },
    releaseHold() { state.held = false; state.scope = `scope-after-hold-${state.hold}`; },
    switchOwner(owner: string) { state.owner = owner; state.ownerGeneration++; state.scope = `scope-${owner}`; },
  };
}

type Harness = ReturnType<typeof harness>;

const changed = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /Provider share scope changed/.test(error.message ?? '');
const lost = (error: { code?: string }) => error.code === 'PRECONDITION_FAILED';
const unrecovered = (error: { message?: string }) => /not recovered in this scope/.test(error.message ?? '');

function roster(members: string[], joinedAt = J1) {
  return [{ shareId: 's1', members: members.map(memberId => ({ memberId, joinedAt })) }];
}

function owned(members: string[], joinedAt = J1): ProviderShareOwned[] {
  return [{
    shareId: 's1', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: DEVICE, createdAt: J1,
    members: members.map(memberId => ({ ...person, memberId, status: 'active' as const, joinedAt })), requests: [],
  }];
}

function ref(memberId: string, ownerScope = OWNER) {
  return { ownerScope, ownerDeviceId: DEVICE, shareId: 's1', memberId };
}

function sample(tokens: number) {
  return { model: 'gpt', turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 };
}

function inspect(h: Harness): Store {
  return createProviderShareUsageStore(h.host.usageFile, { transactionCheck: () => { throw new Error('inspection is read-only'); } });
}

function tokens(store: Pick<Store, 'memberTokenSnapshot'>) {
  return store.memberTokenSnapshot(new Set(['s1']), 'openai', 'm1').models;
}

function route(overrides: Partial<Route> = {}): Route {
  return {
    ownerScope: OWNER, ownerDeviceId: DEVICE, shareId: 's1', memberId: 'm1', guestDeviceId: 'guest-pc', sessionId: 'task-1',
    executorDeviceId: 'member-pc', executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai',
    memberKey: 'device:member-1', model: 'gpt', memberJoinedAt: J1, generation: randomUUID(), expiresAt: Date.now() + 30 * 60_000,
    ...overrides,
  };
}

async function reconcile(ledger: ShareUsageLedger, members: string[], ownerScope = OWNER, joinedAt = J1) {
  await ledger.withWriter(async writable => {
    await ledger.openUsage(writable).reconcileMemberGenerations(ownerScope, DEVICE, roster(members, joinedAt));
  });
}

async function commitRoute(ledger: ShareUsageLedger, saved: Route) {
  await ledger.withWriter(async writable => {
    const store = ledger.openUsage(writable);
    await store.registerDirectReceiptRoute(saved);
    await store.commitDirectReceiptRoute(saved);
  });
}

function effects(overrides: Partial<Omit<ShareMemberEffects, 'withWriter'>> = {}): Omit<ShareMemberEffects, 'withWriter'> {
  return {
    activeControllers: () => [],
    abortControllers: async () => {},
    purgeControllers: async (_match, _strict, check) => { check(); },
    pruneReshares: async (_match, check) => { check(); },
    reconcileLinked: async (_owned, check) => { check(); },
    forgetDirect: async () => false,
    ...overrides,
  };
}

function membership(h: Harness, ports: Omit<ShareMemberEffects, 'withWriter'>) {
  const wired = (h.wired ?? assert.fail('membership ports need the assembled ledger')).membership(ports);
  return createShareMembership({
    ...wired, ownerScope: OWNER, deviceId: DEVICE, userDataDir: h.dir,
    signal: new AbortController().signal, current: () => true, invalidate() {},
  });
}

test('membership and journal see one recovered usage instance, and writes outside any transaction are refused before memory changes', async t => {
  const h = harness(t);
  assert.equal(h.ledger.read(() => true), null);
  assert.throws(() => h.ledger.openUsage(() => {}), unrecovered);
  const seen: Store[] = [];
  await h.ledger.withWriter(async writable => {
    const store = h.ledger.openUsage(writable);
    seen.push(store);
    await store.reconcileMemberGenerations(OWNER, DEVICE, roster(['m1']));
  });
  await h.ledger.transact(async (store, tx) => {
    seen.push(store, h.ledger.openUsage(tx.check));
    await tx.borrow(async child => {
      child.check();
      await store.reconcileMemberGenerations(OWNER, DEVICE, roster(['m1', 'm3']));
    });
  });
  assert.equal(seen[0], seen[1]);
  assert.equal(seen[1], seen[2]);
  assert.equal(h.ledger.openUsage(() => { throw new Error('not used for reads'); }), seen[0]);
  assert.equal(h.ledger.read(store => store.memberGenerationReady(ref('m3'), J1)), true);
  assert.equal(h.ledger.state().recoveries, 1);

  const before = readFileSync(h.host.usageFile, 'utf8');
  const leaked = seen[0]!;
  assert.throws(() => leaked.record('s1', 'm1', { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(9)] }), changed);
  assert.throws(() => leaked.reconcileMemberGenerations(OWNER, DEVICE, roster(['m2'])), changed);
  assert.equal(readFileSync(h.host.usageFile, 'utf8'), before);
  assert.equal(h.ledger.read(store => store), leaked);
  await h.ledger.transact(async store => { await store.flush(); });
  assert.deepEqual(tokens(inspect(h)), []);
  assert.equal(inspect(h).memberGenerationReady(ref('m2'), J1), false);
  assert.equal(inspect(h).memberGenerationReady(ref('m3'), J1), true);
  assert.equal(h.ledger.state().recoveries, 1);
  assert.deepEqual(h.ledger.read(store => tokens(store)), []);
  assert.deepEqual(h.ledger.read(store => store.listPendingMemberCleanup(OWNER, DEVICE)), []);
  assert.equal(h.ledger.read(store => store.memberGenerationReady(ref('m1'), J1)), true);
});

test('restart recovery merges base and delta inside the writer, drops a stale delta, and keeps refusing a corrupt ledger without touching disk', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  await reconcile(h.ledger, ['m1', 'm2']);
  const delta = `${h.host.usageFile}.delta.json`;
  assert.equal(existsSync(delta), true);
  const base = () => JSON.parse(readFileSync(h.host.usageFile, 'utf8')) as { snapshotId: string; memberGenerations: Array<{ memberId: string }> };
  assert.deepEqual(base().memberGenerations.map(row => row.memberId), ['m1']);

  const restarted = h.restart();
  assert.equal(restarted.ledger.read(() => true), null);
  await restarted.ledger.preload();
  assert.equal(existsSync(delta), false);
  assert.deepEqual(base().memberGenerations.map(row => row.memberId).sort(), ['m1', 'm2']);
  assert.equal(restarted.ledger.read(store => store.memberGenerationReady(ref('m2'), J1)), true);

  writeFileSync(delta, JSON.stringify({
    version: 1, baseSnapshotId: randomUUID(),
    memberGenerations: { set: [{ ...ref('m9'), joinedAt: J1, present: true, pendingCleanup: false }] },
  }));
  const stale = h.restart();
  await stale.ledger.preload();
  assert.equal(existsSync(delta), false);
  assert.deepEqual(base().memberGenerations.map(row => row.memberId).sort(), ['m1', 'm2']);

  writeFileSync(delta, JSON.stringify({ version: 1, baseSnapshotId: base().snapshotId, memberGenerations: { set: 'broken' } }));
  const bytes = [readFileSync(h.host.usageFile, 'utf8'), readFileSync(delta, 'utf8')];
  const corrupt = h.restart();
  await assert.rejects(corrupt.ledger.preload(), /ledger is unavailable|Invalid provider share usage delta/);
  await assert.rejects(reconcile(corrupt.ledger, ['m1', 'm2', 'm4']), /ledger is unavailable|Invalid provider share usage delta/);
  assert.equal(corrupt.ledger.read(() => true), null);
  assert.deepEqual(corrupt.ledger.state(), { ready: false, recoveries: 0 });
  assert.deepEqual([readFileSync(h.host.usageFile, 'utf8'), readFileSync(delta, 'utf8')], bytes);

  rmSync(delta);
  await corrupt.ledger.preload();
  assert.equal(corrupt.ledger.read(store => store.memberGenerationReady(ref('m2'), J1)), true);
});

test('a member who rejoins stays blocked through an interrupted strict cleanup and is admitted only after the restart finishes it', async t => {
  const h = harness(t, undefined, { assembly: true });
  const peer = providerShareGuestPeer('s1', 'm1', 'guest-pc');
  const workspace = path.join(h.dir, 'remote-agent', 'workspaces', createHash('sha256').update(peer).digest('hex').slice(0, 16));
  let interrupted = true;
  const strict: boolean[] = [];
  const ports = effects({
    activeControllers: () => [peer],
    async purgeControllers(_match, required, check) {
      strict.push(required);
      check();
      if (interrupted) throw new Error('purge interrupted');
    },
  });
  const first = membership(h, ports);
  assert.equal(await first.events.prepareSnapshot(owned(['m1']), evidence), true);
  assert.equal(first.events.memberReady({ shareId: 's1', memberId: 'm1', joinedAt: J1 }), true);

  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, 'notes.txt'), 'guest work');
  await assert.rejects(first.events.prepareSnapshot(owned(['m1'], J2), evidence), /purge interrupted/);
  assert.deepEqual(strict, [true]);
  assert.equal(existsSync(workspace), true);
  for (const joinedAt of [J1, J2]) assert.equal(first.events.memberReady({ shareId: 's1', memberId: 'm1', joinedAt }), false);
  assert.deepEqual(inspect(h).listPendingMemberCleanup(OWNER, DEVICE).map(row => [row.memberId, row.joinedAt, row.present, row.cleanupScopes]),
    [['m1', J2, true, [{ controller: peer }]]]);
  assert.equal(h.ledger.read(() => true), null);

  const restarted = h.restart();
  interrupted = false;
  const second = membership(restarted, ports);
  assert.equal(second.events.memberReady({ shareId: 's1', memberId: 'm1', joinedAt: J2 }), false);
  assert.equal(await second.events.prepareSnapshot(owned(['m1'], J2), evidence), true);
  assert.deepEqual(strict, [true, true]);
  assert.equal(existsSync(workspace), false);
  assert.deepEqual(inspect(h).listPendingMemberCleanup(OWNER, DEVICE), []);
  assert.equal(second.events.memberReady({ shareId: 's1', memberId: 'm1', joinedAt: J2 }), true);
  assert.equal(second.events.memberReady({ shareId: 's1', memberId: 'm1', joinedAt: J1 }), false);
});

test('a direct forget confirmed during a hold is not acknowledged; after the hold the same forget is resent and acknowledged once', async t => {
  const h = harness(t, undefined, { assembly: true });
  const ledger = h.wired ?? assert.fail('journal ports need the assembled ledger');
  const forgets: Array<{ forgetId: string; cleanupEpoch: number }> = [];
  let holdOnForget = true;
  const access = { shareId: 's1', memberId: 'm1', providerId: 'openai' };
  const refuse = async (): Promise<never> => { throw new Error('not used'); };
  const journal = createHostShareDirectJournal({
    ownerScope: OWNER, ownerDeviceId: DEVICE, signal: new AbortController().signal,
    access: { guestAccess: () => access, modelAllowed: () => true },
    lifecycle: { captureExecutionGuest: () => { throw new Error('not used'); }, complete: () => [] },
    captureOwner: () => () => {}, captureWritable: () => () => {}, policyRevision: () => 1,
    executorAllowed: () => true, targetAllowed: () => true, standbyLimit: () => null,
    ...ledger.journal,
    transport: {
      async forget(_device, request) {
        assert.ok('directGuest' in request);
        forgets.push({ forgetId: request.directGuest.forgetId, cleanupEpoch: request.directGuest.cleanupEpoch });
        if (holdOnForget) h.hold();
        return true;
      },
      renew: refuse, grant: refuse, disarm: refuse, revoke: refuse, revokePair: refuse,
    },
  });
  const member = membership(h, effects({ forgetDirect: journal.membership.forgetDirect }));
  assert.equal(await member.events.prepareSnapshot(owned(['m1']), evidence), true);
  const saved = route();
  await commitRoute(ledger, saved);
  assert.equal(await member.events.prepareSnapshot(owned([]), evidence), true);
  const pending = inspect(h).pendingDirectCleanupFor(OWNER, saved);
  assert.ok(pending?.pendingId);

  const complete = owned([]);
  assert.equal(await member.retryDirectCleanup(() => complete), true);
  assert.deepEqual(forgets, [{ forgetId: pending.pendingId, cleanupEpoch: pending.cleanupEpoch }]);
  assert.equal(inspect(h).pendingDirectCleanupFor(OWNER, saved)?.pendingId, pending.pendingId);
  assert.equal(ledger.read(() => true), null);

  h.releaseHold();
  holdOnForget = false;
  const recoveries = ledger.state().recoveries;
  assert.equal(await member.retryDirectCleanup(() => complete), false);
  assert.equal(ledger.state().recoveries, recoveries + 1);
  assert.deepEqual(forgets, [{ forgetId: pending.pendingId, cleanupEpoch: pending.cleanupEpoch }, { forgetId: pending.pendingId, cleanupEpoch: pending.cleanupEpoch }]);
  assert.equal(inspect(h).pendingDirectCleanupFor(OWNER, saved), null);
  assert.equal(await member.retryDirectCleanup(() => complete), false);
  assert.equal(forgets.length, 2);
});

test('an owner switch discards the old owner\'s unflushed usage instead of letting the new owner persist it, and leaves the old member generations intact', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const paused = gate();
  const old = h.ledger.transact(async store => {
    store.record('s1', 'm1', { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(7)] });
    paused.enter();
    await paused.opened;
    await store.flush();
  });
  await paused.entered;
  h.switchOwner('u2');
  const next = reconcile(h.ledger, ['n1'], 'global:owner-u2');
  paused.open();
  await assert.rejects(old, lost);
  await next;
  assert.deepEqual(tokens(inspect(h)), []);
  assert.deepEqual(h.ledger.read(store => tokens(store)), []);
  assert.equal(inspect(h).memberGenerationReady(ref('m1'), J1), true);
  assert.deepEqual(inspect(h).listPendingMemberCleanup(OWNER, DEVICE), []);
  assert.equal(inspect(h).memberGenerationReady(ref('n1', 'global:owner-u2'), J1), true);
});

test('direct receipts are recorded once: committed receipts are not redone across hold, owner switch, restart and uncommitted retries', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const saved = route();
  await commitRoute(h.ledger, saved);
  const receipt = (usageId = randomUUID()) => ({
    shareId: 's1', memberId: 'm1', guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId, generation: saved.generation,
    agentKind: 'codex', usageId, samples: [sample(10)],
  });
  const send = (ledger: ShareUsageLedger, body: ReturnType<typeof receipt>, admit: () => void = () => {}) => ledger.recordReceipt({
    ownerScope: OWNER, ownerDeviceId: DEVICE, executorDeviceId: saved.executorDeviceId, receipt: body, admit,
  });
  const counted = () => {
    const calls = { count: 0 };
    return { calls, admit: () => { calls.count++; } };
  };

  const first = receipt();
  const delivered = await send(h.ledger, first);
  assert.equal(delivered.value, true);
  const again = counted();
  assert.equal(await send(h.ledger, first, again.admit), delivered);
  assert.equal(again.calls.count, 1);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 10 }]);

  const second = receipt();
  const held = await send(h.ledger, second, () => {
    if (!h.state.held && tokens(inspect(h)).some(row => row.tokens === 20)) h.hold();
  });
  assert.equal(h.state.held, true);
  assert.equal(held.value, true);
  assert.equal(held.reply(), true);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 20 }]);
  await assert.rejects(send(h.ledger, second), changed);
  h.releaseHold();
  const replay = counted();
  assert.equal(await send(h.ledger, second, replay.admit), held);
  assert.equal(replay.calls.count, 1);

  h.switchOwner('u2');
  assert.throws(() => held.reply(), lost);
  const switched = await send(h.ledger, second);
  assert.equal(switched.value, false);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 20 }]);

  const restarted = h.restart();
  assert.equal((await send(restarted.ledger, first)).value, false);
  assert.equal((await send(restarted.ledger, second)).value, false);

  const third = receipt();
  let attempts = 0;
  await assert.rejects(send(restarted.ledger, third, () => { if (++attempts === 4) throw new Error('executor revoked'); }), /executor revoked/);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 20 }]);
  assert.equal(restarted.ledger.read(() => true), null);
  assert.equal((await send(restarted.ledger, third)).value, true);
  assert.equal((await send(restarted.ledger, third)).value, true);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 30 }]);
  assert.deepEqual(restarted.ledger.read(store => tokens(store)), [{ model: 'gpt', tokens: 30 }]);
});

test('a writer handover drops the cached instance so a write after it keeps what the retired writer saved in between', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  assert.equal(h.ledger.state().ready, true);
  const handed = await h.host.handover({
    async confirmRetired(round) {
      round.assertCurrent();
      const retiring = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: () => round.assertCurrent() });
      await retiring.reconcileMemberGenerations('global:desktop', 'desk-1', roster(['d1']));
      return true;
    },
  });
  assert.equal(handed, 'handed');
  assert.equal(h.ledger.read(() => true), null);
  await reconcile(h.ledger, ['m1', 'm2']);
  const after = inspect(h);
  assert.equal(after.memberGenerationReady({ ownerScope: 'global:desktop', ownerDeviceId: 'desk-1', shareId: 's1', memberId: 'd1' }, J1), true);
  assert.equal(after.memberGenerationReady(ref('m2'), J1), true);
  assert.equal(h.ledger.state().recoveries, 2);
});

test('owner views read usage history through one reader that follows the recovered instance and refuses across a hold until preload recovers it', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const saved = route();
  await commitRoute(h.ledger, saved);
  const recorded = await h.ledger.recordReceipt({
    ownerScope: OWNER, ownerDeviceId: DEVICE, executorDeviceId: saved.executorDeviceId, admit() {},
    receipt: { shareId: 's1', memberId: 'm1', guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId, generation: saved.generation,
      agentKind: 'codex', usageId: randomUUID(), samples: [sample(10)] },
  });
  assert.equal(recorded.value, true);
  const reader = h.ledger.reader();
  assert.equal(h.ledger.reader(), reader);
  const party = createProviderPartyUsageStore(path.join(h.dir, 'provider-usage-by-party.json'));
  const views = {
    pricing: { gateway: async () => null, reference: getReferenceModelPricing, overrides: () => ({}) },
    partyUsage: () => party, running: () => true, ownedShares: () => owned(['m1']), usageStore: () => reader, deviceName: () => null,
  };
  const members = async () => (await readProviderShareUsageHistory(views, 'openai')).members
    .map(member => [member.memberId, member.days.map(day => day.inputTokens)]);
  assert.deepEqual(await members(), [['m1', [10]]]);
  assert.equal(h.ledger.state().recoveries, 1);

  h.hold();
  assert.throws(() => reader.history(new Set(['s1'])), unrecovered);
  await assert.rejects(members(), lost);
  assert.throws(() => reader.record('s1', 'm1', { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(5)] }), changed);
  h.releaseHold();
  assert.deepEqual(await members(), [['m1', [10]]]);
  assert.equal(h.ledger.state().recoveries, 2);
  assert.deepEqual(tokens(inspect(h)), [{ model: 'gpt', tokens: 10 }]);
});

test('a callback left behind by a finished transaction or borrow cannot change usage memory, so a later flush never persists it', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const after = Promise.withResolvers<void>();
  const borrowed = Promise.withResolvers<void>();
  const usage = { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(9)] };
  let late!: Promise<void>;
  let lateBorrow!: Promise<void>;
  await h.ledger.transact(async (store, tx) => {
    late = (async () => {
      await after.promise;
      assert.throws(() => h.ledger.openUsage(() => {}), changed);
      store.record('s1', 'm1', usage);
    })();
    await tx.borrow(async () => {
      lateBorrow = (async () => {
        await borrowed.promise;
        store.record('s1', 'm1', usage);
      })();
    });
    borrowed.resolve();
    await assert.rejects(lateBorrow, changed);
  });
  after.resolve();
  await assert.rejects(late, changed);
  assert.equal(h.ledger.state().ready, true);
  assert.deepEqual(h.ledger.read(store => tokens(store)), []);
  await h.ledger.transact(async store => { await store.flush(); });
  assert.deepEqual(tokens(inspect(h)), []);
  assert.equal(h.ledger.state().recoveries, 1);
});

test('invalid peer receipts and refused admission keep the shared instance readable, while a failed write still drops it', async t => {
  const h = harness(t, undefined, { assembly: true });
  await reconcile(h.ledger, ['m1']);
  const saved = route();
  await commitRoute(h.ledger, saved);
  const receipt = { shareId: 's1', memberId: 'm1', guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId, generation: randomUUID(),
    agentKind: 'codex', usageId: randomUUID(), samples: [sample(10)] };
  const send = (admit: () => void = () => {}) => h.ledger.recordReceipt({
    ownerScope: OWNER, ownerDeviceId: DEVICE, executorDeviceId: saved.executorDeviceId, receipt: { ...receipt, usageId: randomUUID() }, admit,
  });
  for (let round = 0; round < 3; round++) await assert.rejects(send(), /^Error: REMOTE_AGENT_INVALID$/);
  let calls = 0;
  await assert.rejects(send(() => { if (++calls === 2) throw new Error('executor revoked'); }), /executor revoked/);
  const reader = h.wired?.views.usageStore() ?? assert.fail('assembled reader');
  assert.deepEqual(reader.listPendingMemberCleanup(OWNER, DEVICE), []);
  assert.equal(h.ledger.openUsage(() => {}).memberGenerationReady(ref('m1'), J1), true);
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 1 });

  await assert.rejects(h.ledger.transact(async store => {
    store.record('s1', 'm1', { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(4)] });
    throw new Error('write abandoned');
  }), /write abandoned/);
  assert.throws(() => reader.query(new Set(['s1']), '7d'), unrecovered);
  await reader.preload();
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 2 });
  assert.deepEqual(tokens(reader), []);
});

test('a borrowed view revoked mid-borrow cannot change usage memory, and a borrow that wrote before failing poisons the outer flush', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const usage = { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample(9)] };
  let revoked = false;
  const guard = () => { if (revoked) throw new Error('borrow revoked'); };
  await h.ledger.transact(async (store, tx) => {
    await assert.rejects(tx.borrow(async () => {
      h.ledger.openUsage(guard);
      revoked = true;
      store.record('s1', 'm1', usage);
    }), /borrow revoked/);
    await store.flush();
  });
  assert.deepEqual(tokens(inspect(h)), []);
  assert.deepEqual(h.ledger.read(store => tokens(store)), []);
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 1 });

  revoked = false;
  await assert.rejects(h.ledger.transact(async (store, tx) => {
    await assert.rejects(tx.borrow(async () => {
      const borrowed = h.ledger.openUsage(guard);
      borrowed.record('s1', 'm1', usage);
      revoked = true;
      await borrowed.flush();
    }), /borrow revoked/);
    await store.flush();
  }), changed);
  assert.deepEqual(tokens(inspect(h)), []);
  assert.equal(h.ledger.state().ready, false);
  await h.ledger.preload();
  assert.deepEqual(h.ledger.read(store => tokens(store)), []);
  assert.deepEqual(h.ledger.state(), { ready: true, recoveries: 2 });
});

test('a receipt whose admission is revoked while its flush is writing is not committed and leaves the ledger file unchanged', async t => {
  const h = harness(t);
  await reconcile(h.ledger, ['m1']);
  const saved = route();
  await commitRoute(h.ledger, saved);
  const before = readFileSync(h.host.usageFile, 'utf8');
  let revoked = false;
  h.hooks.persist = () => { revoked = true; };
  const receipt = { shareId: 's1', memberId: 'm1', guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId, generation: saved.generation,
    agentKind: 'codex', usageId: randomUUID(), samples: [sample(10)] };
  await assert.rejects(h.ledger.recordReceipt({
    ownerScope: OWNER, ownerDeviceId: DEVICE, executorDeviceId: saved.executorDeviceId, receipt,
    admit: () => { if (revoked) throw new Error('executor revoked'); },
  }), /executor revoked/);
  assert.equal(revoked, true);
  assert.equal(readFileSync(h.host.usageFile, 'utf8'), before);
  assert.deepEqual(tokens(inspect(h)), []);
});

test('a membership view kept from a dropped instance follows the recovered instance, so cleanup another instance persisted keeps the member blocked', async t => {
  const h = harness(t, undefined, { assembly: true });
  const peer = providerShareGuestPeer('s1', 'm1', 'guest-pc');
  let interrupted = false;
  const ports = effects({
    activeControllers: () => [peer],
    async purgeControllers(_match, _strict, check) {
      check();
      if (interrupted) throw new Error('purge interrupted');
    },
  });
  const share = (m1: string): ProviderShareOwned[] => [{
    ...owned([])[0]!,
    members: [{ ...person, memberId: 'm1', status: 'active', joinedAt: m1 }, { ...person, memberId: 'm2', status: 'active', joinedAt: J1 }],
  }];
  const ready = (memberId: string, joinedAt: string) => member.events.memberReady({ shareId: 's1', memberId, joinedAt });
  const member = membership(h, ports);
  assert.equal(await member.events.prepareSnapshot(share(J1), evidence), true);
  assert.equal(ready('m1', J1), true);

  await assert.rejects(h.ledger.transact(async store => {
    store.record('s1', 'm2', { kind: 'codex', providerId: 'openai', memberKey: 'device:member-2', samples: [sample(4)] });
    throw new Error('journal write failed');
  }), /journal write failed/);
  assert.equal(h.ledger.read(() => true), null);
  assert.equal(ready('m1', J1), true);
  assert.equal(ready('m2', J1), true);

  interrupted = true;
  await assert.rejects(member.events.prepareSnapshot(share(J2), evidence), /purge interrupted/);
  assert.deepEqual(inspect(h).listPendingMemberCleanup(OWNER, DEVICE).map(row => [row.memberId, row.joinedAt]), [['m1', J2]]);
  for (const joinedAt of [J1, J2]) assert.equal(ready('m1', joinedAt), false);
  assert.equal(ready('m2', J1), false);

  await h.ledger.preload();
  for (const joinedAt of [J1, J2]) assert.equal(ready('m1', joinedAt), false);
  assert.equal(ready('m2', J1), true);
});
