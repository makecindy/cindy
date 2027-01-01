import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostOwnedShareSnapshot, type HostOwnedSharesDeps } from '../agent/provider-share-owned.ts';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.ts';
import { createHostServerApi } from '../server-api.ts';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.ts';

const deviceId = 'host-fixture-device';
const joined = '2026-12-01T00:00:00.000Z';
const rejoined = '2026-12-02T00:00:00.000Z';
const member = { shareId: 'share-a', memberId: 'member-a' };
const peer = providerShareGuestPeer(member.shareId, member.memberId, 'guest-device');
const absent = providerShareGuestPeer(member.shareId, 'removed', 'guest-device');
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const row = (joinedAt = joined, status: 'active' | 'paused' = 'active', requests = false) => ({
  shareId: member.shareId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
  members: [{ ...person, memberId: member.memberId, status, joinedAt }],
  requests: requests ? [{ ...person, requestId: 'request-a', pairingCode: '1234', createdAt: joined, expiresAt: rejoined }] : [],
});
const gate = () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  return { wait: () => { entered.resolve(); return release.promise; }, entered: entered.promise, release: release.resolve };
};

type Boundary = () => void;
type Membership = (changed: typeof member) => void;
type Reply = { shares: ReturnType<typeof row>[]; wait?: () => Promise<void>; status?: number; code?: string };
let counter = 0;
function setup(t: TestContext, listOwned?: HostOwnedSharesDeps['listOwned']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-lifecycle-'));
  const directory = path.join(root, 'remote-agent');
  const file = path.join(directory, 'provider-share-usage.json');
  const owner = 'share-owner-' + ++counter;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const state = { owner, connected: true, authenticated: true, held: false, hold: 0, boundary: false,
    self: deviceId as string | null, remote: true, available: true, encrypted: false, policy: 0,
    refreshes: 0, invalidations: 0, writes: 0, linked: 0, writer: 0, inFlight: 0, maxInFlight: 0 };
  const replies: Reply[] = [];
  const calls: string[] = [];
  const boundaries = new Set<Boundary>();
  const membership = new Set<Membership>();
  const aborts: string[][] = [];
  const purges: string[][] = [];
  const pruned: typeof member[] = [];
  const changes: Array<string[] | null> = [];
  const controllers = [peer, absent, 'ordinary-device'];
  const index = path.join(directory, 'guest-sessions.json');
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    calls.push((request.method ?? 'GET') + ' ' + url);
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected list request');
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      await reply.wait?.();
      return reply.status ? Response.json({ error: { code: reply.code ?? 'HTTP_' + reply.status } }, { status: reply.status })
        : Response.json({ shares: reply.shares });
    } finally { state.inFlight--; }
  });
  const effects: HostShareLifecycleSources['effects'] = {
    activeControllers: () => controllers,
    async forgetDirect(_target, check) { check(); return false; },
    async abortControllers(match) { aborts.push(controllers.filter(match)); },
    async purgeControllers(match, strict, check) {
      check();
      assert.equal(strict, true);
      purges.push(controllers.filter(match));
    },
    async pruneReshares(match, check) { check(); if (match(member)) pruned.push(member); },
    async reconcileLinked(_roster, check) { check(); state.linked++; },
    async withWriter(work) {
      const lease = state.writer;
      await work(() => { assert.equal(lease, state.writer); });
      state.writes++;
    },
  };
  const sources: HostShareLifecycleSources = {
    userDataDir: root, effects, connected: () => state.connected,
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    onMembershipChange(listener) { membership.add(listener); return () => membership.delete(listener); },
    lists: {
      serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => { state.refreshes++; return false; },
        invalidate: async () => { state.invalidations++; }, locale: () => 'en' }),
      endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => state.owner, ownerLifetime: getDataOwnerLifetime,
      ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => 'cloud:' + state.owner, authRealm: () => 'global',
      isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary,
      isProfileHeld: () => state.held, encryptedSharing: () => state.encrypted, sharingPolicyGeneration: () => state.policy,
    },
    owned: {
      selfDeviceId: () => state.self, remoteControlEnabled: () => state.remote,
      providerRemote: () => state.available, profileHoldGeneration: () => state.hold,
    },
    directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
  };
  const service = listOwned ? createShareLifecycleCore({
    ...sources,
    scope: () => ({ key: owner, ownerScope: sources.lists.shareOwnerKey(), deviceId }),
    openUsage: transactionCheck => createProviderShareUsageStore(file, { transactionCheck }),
    openSnapshot: lifecycle => createHostOwnedShareSnapshot({
      ...sources.lists, ...sources.owned, lifecycle, memberReady: lifecycle.events.memberReady, listOwned,
    }),
  }) : createHostShareLifecycle(sources);
  service.onMembersChanged(rows => changes.push(rows?.map(item => item.joinedAt + '/' + item.status) ?? null));
  const notify = () => { for (const listener of boundaries) listener(); };
  const changed = () => { for (const listener of membership) listener(member); };
  const ledger = () => createProviderShareUsageStore(file);
  const identity = { ownerScope: 'cloud:' + owner, ownerDeviceId: deviceId, ...member };
  const grant = () => service.captureGuest(peer);
  t.after(async () => {
    await service.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { service, state, calls, replies, changes, aborts, purges, pruned, effects, ledger, identity, grant,
    notify, changed, boundaries, membership, file, index, directory, sources };
}

test('share lifecycle is loaded only by the share command and the guest joint, and starts no writer by itself', async t => {
  const f = setup(t);
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-lifecycle|createHostShareLifecycle/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), [
    path.join('assembly', 'provider-share-command.ts'),
    path.join('assembly', 'provider-share-guest-joint.ts'),
    path.join('assembly', 'provider-share-lifecycle.ts'),
  ]);
  assert.ok(findHostIpcEntry('provider-share:command'));
  await f.service.refresh();
  assert.equal(f.boundaries.size + f.membership.size + f.calls.length + f.state.writes, 0);
  assert.equal(fs.existsSync(f.file), false);
  assert.throws(f.grant);
});

test('owned polling coalesces concurrent reads, reconciles the roster once and never starts received polling', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row()] });
  await Promise.all([f.service.start(), f.service.start(), f.service.refresh()]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.ledger().memberGenerationReady(f.identity, joined), true);
  const access = f.grant();
  await f.service.refresh();
  access.assertCurrent();
  assert.deepEqual(f.purges, [[absent]]);
  assert.deepEqual(f.aborts, [[absent]]);
  assert.equal(f.state.linked, 1);
  assert.deepEqual(f.changes, [[joined + '/active']]);
  assert.equal(f.boundaries.size, 1);
  assert.equal(f.membership.size, 1);
  assert.deepEqual(f.calls, Array(2).fill('GET ' + PARITY_ENDPOINT + '/api/device-link/provider-shares'));
  f.state.remote = false;
  assert.throws(access.assertCurrent);
  f.state.remote = true;
  f.state.available = false;
  assert.throws(f.grant);
});

test('offline startup and reconnect wait for self identity and release the old grant immediately', async t => {
  const f = setup(t);
  f.state.connected = false;
  await f.service.start();
  f.state.connected = true;
  f.state.self = null;
  f.notify();
  await f.service.refresh();
  assert.equal(f.calls.length, 0);
  f.state.self = deviceId;
  f.replies.push({ shares: [row()] }, { shares: [row()] });
  f.notify();
  await f.service.refresh();
  const access = f.grant();
  f.state.connected = false;
  f.notify();
  assert.throws(access.assertCurrent);
  assert.equal(f.service.loaded(), null);
  f.state.connected = true;
  f.notify();
  await f.service.refresh();
  assert.equal(f.calls.length, 2);
  assert.throws(access.assertCurrent);
  f.grant().assertCurrent();
});

test('each owner generation exposes one scoped runtime for the access port and retires it with the generation', async t => {
  const f = setup(t);
  const service = f.service as ReturnType<typeof createHostShareLifecycle>;
  let events = 0;
  service.onRuntimeChanged(() => { events++; });
  assert.equal(service.live(), null);
  assert.equal(service.runtimeKey(), null);
  f.replies.push({ shares: [row()] });
  await service.start();
  const first = service.live();
  const key = service.runtimeKey();
  assert.ok(first && key);
  assert.deepEqual(first.owned.loaded()?.map(share => share.shareId), [member.shareId]);
  assert.equal(first.receivedShares.state(), 'unavailable');
  assert.equal(events, 1);
  f.state.connected = false;
  f.notify();
  assert.equal(service.live(), null);
  assert.equal(service.runtimeKey(), null);
  assert.equal(first.current(), false);
  assert.equal(events, 2);
  f.state.connected = true;
  f.replies.push({ shares: [row()] });
  f.notify();
  await service.refresh();
  const second = service.live();
  assert.ok(second && second !== first);
  assert.notEqual(service.runtimeKey(), key);
  assert.equal(events, 3);
  f.state.hold++;
  assert.equal(service.live(), null);
  assert.equal(service.runtimeKey(), null);
  await service.stop();
  assert.equal(service.live(), null);
  assert.equal(f.calls.length, 2);
});

test('an authoritative pause revokes the matching controller and resume cannot revive its previous grant', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row(joined, 'paused')] }, { shares: [row()] });
  await f.service.start();
  const previous = f.grant();
  await f.service.refresh();
  assert.throws(previous.assertCurrent);
  assert.throws(f.grant);
  assert.deepEqual(f.aborts.at(-1), [peer]);
  assert.equal(f.purges.some(list => list.includes(peer)), false);
  await f.service.refresh();
  assert.throws(previous.assertCurrent);
  f.grant().assertCurrent();
  assert.equal(f.changes.some(rows => rows?.[0] === joined + '/paused'), true);
});

test('a membership signal during an outstanding read discards the answer and coalesces another read', async t => {
  const f = setup(t);
  const delayed = gate();
  f.replies.push({ shares: [row()], wait: delayed.wait }, { shares: [row(rejoined)] });
  const starting = f.service.start();
  await delayed.entered;
  f.changed();
  f.changed();
  delayed.release();
  await starting;
  assert.equal(f.calls.length, 2);
  assert.equal(f.state.maxInFlight, 1);
  assert.deepEqual(f.changes, [null, [rejoined + '/active']]);
  assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), true);
  assert.deepEqual(f.ledger().listPendingMemberCleanup(f.identity.ownerScope, deviceId), []);
});

for (const change of ['removed', 'rejoined']) {
  test('incomplete roster aborts the old guest before durable cleanup when ' + change, async t => {
    const next = change === 'removed' ? { ...row(), members: [] } : row(rejoined);
    const listings = [[row()], Object.assign([next], { authorityIncomplete: true }), [next]];
    const f = setup(t, async () => listings.shift()!);
    await f.service.start();
    const previous = f.grant();
    await f.service.refresh();
    assert.equal(f.service.complete(), null);
    assert.throws(previous.assertCurrent);
    assert.deepEqual(f.aborts.filter(list => list.includes(peer)), [[peer]]);
    assert.equal(f.purges.some(list => list.includes(peer)), false);
    assert.equal(f.ledger().memberGenerationReady(f.identity, joined), true);
    await f.service.refresh();
    assert.deepEqual(f.purges.filter(list => list.includes(peer)), [[peer]]);
    if (change === 'rejoined') f.grant().assertCurrent();
    else assert.throws(f.grant);
  });
}

test('member writes stay blocked during generation cleanup, including a previously captured guard', async t => {
  const f = setup(t);
  const late = gate();
  const purge = f.effects.purgeControllers;
  f.effects.purgeControllers = async (match, strict, check) => {
    if (match(peer)) await late.wait();
    await purge(match, strict, check);
  };
  f.replies.push({ shares: [row(joined, 'paused')] }, { shares: [row(rejoined)] });
  await f.service.start();
  const guard = () => f.service.captureMemberWrite(member.memberId, 'anthropic');
  const previous = guard();
  const refreshing = f.service.refresh();
  await late.entered;
  try {
    assert.throws(previous);
    assert.throws(guard);
    assert.equal(f.service.memberExists('anthropic', member.memberId), false);
  } finally {
    late.release();
    await refreshing;
  }
  assert.throws(previous);
  guard()();
});

test('member removal is durable, purges only the former guest and accepts a new generation after cleanup', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [] }, { shares: [row(rejoined)] });
  await f.service.start();
  const previous = f.grant();
  await f.service.refresh();
  assert.throws(previous.assertCurrent);
  assert.equal(f.ledger().memberGenerationReady(f.identity, joined), false);
  assert.deepEqual(f.purges.find(list => list.includes(peer)), [peer]);
  assert.ok(f.pruned.length);
  await f.service.refresh();
  assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), true);
  assert.throws(previous.assertCurrent);
  f.grant().assertCurrent();
});

test('a failed purge survives a restart, including saved relay scopes, and blocks reapproved members', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row(rejoined)] }, { shares: [row(rejoined)] });
  await f.service.start();
  const grant = f.grant();
  fs.writeFileSync(f.index, JSON.stringify({ previous: { controller: peer, relay: 'via', hostSessionIds: ['old'] } }));
  const key = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
  const home = path.join(f.directory, 'guest-homes', key(peer + '\0relay:via'));
  const sibling = path.join(f.directory, 'guest-homes', key(absent));
  const layouts = path.join(f.directory, 'workspace-layouts', key(peer + '\0relay:via'));
  const siblingLayouts = path.join(f.directory, 'workspace-layouts', key(absent));
  for (const dir of [home, sibling, layouts, siblingLayouts]) fs.mkdirSync(dir, { recursive: true });
  const purge = f.effects.purgeControllers;
  f.effects.purgeControllers = async (match, strict, check) => {
    await purge(match, strict, check);
    if (match(peer)) throw new Error('Cleanup busy');
  };
  await f.service.refresh();
  assert.throws(grant.assertCurrent);
  assert.throws(f.grant);
  assert.equal(f.service.complete(), null);
  assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), false);
  const pending = f.ledger().listPendingMemberCleanup(f.identity.ownerScope, deviceId);
  assert.equal(pending.length, 1);
  assert.ok(pending[0].cleanupScopes?.some(item => item.controller === peer && item.relay === 'via'));
  assert.equal(fs.existsSync(home), true);
  await f.service.stop();
  fs.writeFileSync(f.index, '{}');
  f.effects.purgeControllers = purge;
  const restart = createHostShareLifecycle(f.sources);
  try {
    await restart.start();
    restart.captureGuest(peer).assertCurrent();
    assert.equal(fs.existsSync(home), false);
    assert.equal(fs.existsSync(sibling), true);
    assert.equal(fs.existsSync(layouts), false);
    assert.equal(fs.existsSync(siblingLayouts), true);
    assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), true);
    assert.equal(f.ledger().memberGenerationReady(f.identity, joined), false);
  } finally { await restart.stop(); }
});

test('leftover history prevents acknowledging cleanup until the same generation has been purged', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row(rejoined)] }, { shares: [row(rejoined)] });
  await f.service.start();
  fs.writeFileSync(f.index, JSON.stringify({ previous: { controller: peer, nativeIds: ['unfinished'] } }));
  await f.service.refresh();
  assert.throws(f.grant);
  assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), false);
  fs.writeFileSync(f.index, '{}');
  await f.service.refresh();
  assert.equal(f.purges.filter(list => list.includes(peer)).length, 2);
  assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), true);
  f.grant().assertCurrent();
});

for (const boundary of ['hold', 'account', 'disconnect', 'policy', 'device'] as const) {
  test('a late owned reply cannot write membership or deliver after ' + boundary, async t => {
    const f = setup(t);
    const late = gate();
    f.replies.push({ shares: [row()] }, { shares: [row(rejoined)], wait: late.wait });
    await f.service.start();
    const previous = f.grant();
    const disk = fs.readFileSync(f.file);
    const before = f.state.writes;
    const read = f.service.refresh();
    await late.entered;
    if (boundary === 'hold') { f.state.held = true; f.state.hold++; }
    if (boundary === 'account') {
      f.state.owner = 'new-owner';
      f.state.boundary = true;
      commitVolatileAppSession('cloud', f.state.owner, true);
    }
    if (boundary === 'disconnect') f.state.connected = false;
    if (boundary === 'policy') { f.state.policy++; f.state.encrypted = true; }
    if (boundary === 'device') f.state.self = null;
    f.notify();
    assert.throws(previous.assertCurrent);
    late.release();
    await read;
    assert.equal(f.state.writes, before);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(fs.readFileSync(f.file), disk);
    assert.equal(f.service.complete(), null);
    assert.deepEqual(f.changes, [[joined + '/active'], null]);
    assert.throws(f.grant);
  });
}

for (const reason of ['writer', 'stop', 'hold'] as const) {
  test('ledger publication rechecks ' + reason + ' after staging and leaves no delayed writes', async t => {
    const f = setup(t);
    const late = gate();
    const original = fsp.writeFile;
    const mock = t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof original>) => {
      await original(...args);
      if (String(args[0]).startsWith(f.file + '.')) await late.wait();
    });
    f.replies.push({ shares: [row()] });
    const reading = f.service.start();
    await late.entered;
    let drained = false;
    const stopping = reason === 'stop' ? f.service.stop().then(() => { drained = true; }) : undefined;
    if (reason === 'writer') f.state.writer++;
    if (reason === 'hold') { f.state.held = true; f.state.hold++; f.notify(); }
    await Promise.resolve();
    assert.equal(drained, false);
    late.release();
    await reading;
    await stopping;
    mock.mock.restore();
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(fs.readdirSync(f.directory), []);
    assert.equal(f.changes.some(Boolean), false);
    assert.throws(f.grant);
    if (reason === 'stop') {
      assert.equal(drained, true);
      assert.equal(f.boundaries.size + f.membership.size, 0);
      await f.service.refresh();
      assert.equal(f.calls.length, 1);
      return;
    }
    f.state.held = false;
    f.replies.push({ shares: [row(rejoined)] });
    f.notify();
    await f.service.refresh();
    assert.equal(f.ledger().memberGenerationReady(f.identity, rejoined), true);
    f.grant().assertCurrent();
  });
}

test('stop invalidates cleanup guards before draining and never acknowledges the interrupted member', async t => {
  const f = setup(t);
  const late = gate();
  const purge = f.effects.purgeControllers;
  f.effects.purgeControllers = async (match, strict, check) => {
    if (match(peer)) await late.wait();
    await purge(match, strict, check);
  };
  f.replies.push({ shares: [row()] }, { shares: [row(rejoined)] });
  await f.service.start();
  const previous = f.grant();
  const reading = f.service.refresh();
  await late.entered;
  const stopping = f.service.stop();
  assert.equal(f.service.stop(), stopping);
  assert.throws(previous.assertCurrent);
  assert.equal(f.boundaries.size + f.membership.size, 0);
  late.release();
  await Promise.all([reading, stopping]);
  assert.equal(f.ledger().listPendingMemberCleanup(f.identity.ownerScope, deviceId).length, 1);
  assert.deepEqual(f.purges, [[absent]]);
  assert.throws(f.service.start);
});

test('stop waits for asynchronous controller revocations and drops late member notifications', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] });
  await f.service.start();
  const delayed = gate();
  const signal = [...f.membership][0];
  f.effects.abortControllers = async match => {
    assert.equal(match(peer), true);
    await delayed.wait();
  };
  let drained = false;
  const work = f.service.stop().then(() => { drained = true; });
  await delayed.entered;
  signal(member);
  assert.equal(drained, false);
  delayed.release();
  await work;
  assert.equal(drained, true);
  assert.equal(f.calls.length, 1);
});

test('failed initial reconciliation denies access until the linked roster is reconciled', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row()] });
  const linked = f.effects.reconcileLinked;
  f.effects.reconcileLinked = async () => { throw new Error('Linked sessions busy'); };
  await f.service.start();
  assert.throws(f.grant);
  assert.equal(f.changes.some(Boolean), false);
  f.effects.reconcileLinked = linked;
  await f.service.refresh();
  assert.equal(f.state.linked, 1);
  f.grant().assertCurrent();
});

test('transient authority loss retries without erasing a retained membership and an empty roster goes idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse(joined) });
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { status: 503, shares: [] }, { shares: [] });
  await f.service.start();
  const writes = f.state.writes;
  t.mock.timers.tick(59_999);
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1);
  await f.service.start();
  assert.equal(f.calls.length, 2);
  assert.equal(f.service.complete(), null);
  assert.equal(f.state.writes, writes);
  assert.equal(f.ledger().memberGenerationReady(f.identity, joined), true);
  t.mock.timers.tick(4_999);
  assert.equal(f.calls.length, 2);
  t.mock.timers.tick(1);
  await f.service.start();
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.service.complete(), []);
  assert.throws(f.grant);
  t.mock.timers.tick(120_000);
  await f.service.start();
  assert.equal(f.calls.length, 3);
});

test('initial errors back off, approval requests accelerate polling, then clearing requests restores the normal delay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse(joined) });
  const f = setup(t);
  f.replies.push({ status: 503, shares: [] }, { status: 503, shares: [] },
    { shares: [row(joined, 'active', true)] }, { shares: [row()] });
  await f.service.start();
  for (const [delay, count] of [[5_000, 1], [10_000, 2], [5_000, 3]]) {
    t.mock.timers.tick(delay - 1);
    assert.equal(f.calls.length, count);
    t.mock.timers.tick(1);
    await f.service.start();
    assert.equal(f.calls.length, count + 1);
  }
  f.grant().assertCurrent();
  t.mock.timers.tick(59_999);
  await f.service.start();
  assert.equal(f.calls.length, 4);
  await f.service.stop();
  t.mock.timers.tick(90_000);
  assert.equal(f.calls.length, 4);
});

async function seedDirect(f: ReturnType<typeof setup>) {
  const store = f.ledger();
  const route = {
    ...f.identity, memberJoinedAt: joined, guestDeviceId: 'guest-device', sessionId: 'task-1',
    executorDeviceId: 'member-pc-1', executorProviderId: 'local-anthropic', agentKind: 'codex',
    providerId: 'anthropic', memberKey: 'device:member-1', model: 'model',
    generation: '11111111-1111-4111-8111-111111111111', expiresAt: Date.now() + 30 * 60_000,
  };
  await store.reconcileMemberGenerations(f.identity.ownerScope, deviceId, [row()]);
  await store.registerDirectReceiptRoute(route);
  await store.commitDirectReceiptRoute(route);
  return route;
}

test('direct executor cleanup must acknowledge the same durable forget before a reused member can work', async t => {
  const f = setup(t);
  const route = await seedDirect(f);
  const seen: string[] = [];
  f.effects.forgetDirect = async (target, check) => {
    check();
    assert.equal(target.executorDeviceId, route.executorDeviceId);
    seen.push(target.pendingId);
    return seen.length === 2;
  };
  f.replies.push({ shares: [row(rejoined)] }, { shares: [row(rejoined)] });
  await f.service.start();
  assert.throws(f.grant);
  assert.throws(() => f.service.captureMemberWrite(member.memberId, 'anthropic'));
  const pending = f.ledger().listPendingDirectCleanup(f.identity.ownerScope);
  assert.equal(pending.length, 1);
  assert.equal(f.ledger().findDirectTaskLocation(route), null);
  await f.service.refresh();
  assert.deepEqual(seen, [pending[0].pendingId, pending[0].pendingId]);
  assert.deepEqual(f.ledger().listPendingDirectCleanup(f.identity.ownerScope), []);
  f.grant().assertCurrent();
  f.service.captureMemberWrite(member.memberId, 'anthropic')();
});

test('a late direct cleanup response after a hold cannot acknowledge the prior generation', async t => {
  const f = setup(t);
  await seedDirect(f);
  const delayed = gate();
  let signal: AbortSignal | undefined;
  f.effects.forgetDirect = async (_target, check, abort) => {
    check();
    signal = abort;
    await delayed.wait();
    return true;
  };
  f.replies.push({ shares: [row(rejoined)] });
  const reading = f.service.start();
  await delayed.entered;
  f.state.hold++;
  f.state.held = true;
  f.notify();
  delayed.release();
  await reading;
  assert.equal(signal?.aborted, true);
  assert.equal(f.ledger().listPendingDirectCleanup(f.identity.ownerScope).length, 1);
  assert.throws(f.grant);
  assert.equal(f.changes.some(Boolean), false);
});

test('management write checks expire across hold and member replacement, even after access returns', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row()] }, { shares: [row(rejoined)] });
  await f.service.start();
  const guard = () => f.service.captureMemberWrite(member.memberId, 'anthropic');
  const first = guard();
  assert.equal(f.service.memberExists('anthropic', member.memberId), true);
  assert.equal(f.service.memberExists('other', member.memberId), false);
  const previous = f.grant();
  f.state.hold++;
  assert.throws(first);
  assert.throws(previous.assertCurrent);
  await f.service.refresh();
  assert.throws(first);
  const second = guard();
  await f.service.refresh();
  assert.throws(second);
  guard()();
});

test('a failed retirement abort must recover before reconnect can admit another controller', async t => {
  const f = setup(t);
  f.replies.push({ shares: [row()] }, { shares: [row()] });
  await f.service.start();
  const access = f.grant();
  const abort = f.effects.abortControllers;
  f.effects.abortControllers = async () => { throw new Error('controller busy'); };
  f.notify();
  await f.service.refresh();
  assert.throws(access.assertCurrent);
  assert.throws(f.grant);
  assert.equal(f.calls.length, 1);
  f.effects.abortControllers = abort;
  await f.service.refresh();
  assert.equal(f.calls.length, 2);
  f.grant().assertCurrent();
});

for (const code of ['UNAUTHORIZED', 'ACCOUNT_UNAVAILABLE']) {
  test('retired listing cannot mutate authentication on late ' + code, async t => {
    const f = setup(t);
    const delay = gate();
    f.replies.push({ shares: [], wait: delay.wait, status: 401, code }, { shares: [row()] });
    const pending = f.service.start();
    await delay.entered;
    f.state.held = true;
    f.state.hold++;
    f.notify();
    f.state.held = false;
    f.notify();
    delay.release();
    await pending;
    assert.equal(f.state.refreshes, 0);
    assert.equal(f.state.invalidations, 0);
    f.grant().assertCurrent();
  });
}

for (const reason of ['member', 'disconnect', 'stop']) {
  test('successive retirement includes remaining guests on ' + reason, async t => {
    const f = setup(t);
    f.replies.push({ shares: [row()] }, { shares: [row()] });
    await f.service.start();
    f.aborts.length = 0;
    f.changed();
    if (reason === 'member') {
      for (const signal of f.membership) signal({ ...member, memberId: 'removed' });
    } else if (reason === 'disconnect') {
      f.state.connected = false;
      f.notify();
    }
    if (reason === 'stop') await f.service.stop();
    assert.deepEqual(f.aborts[0], [peer]);
    assert.deepEqual(f.aborts[1], reason === 'member' ? [absent] : [peer, absent]);
    await f.service.refresh();
  });
}

test('poll expiring during slow linked cleanup runs once after the writer drains', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse(joined) });
  const f = setup(t);
  const delay = gate();
  f.effects.reconcileLinked = async () => delay.wait();
  f.replies.push({ shares: [row(joined, 'active', true)] }, { shares: [row()] });
  const pending = f.service.start();
  await delay.entered;
  t.mock.timers.tick(5_000);
  assert.equal(f.calls.length, 1);
  delay.release();
  await pending;
  assert.equal(f.calls.length, 2);
  assert.equal(f.state.maxInFlight, 1);
  f.grant().assertCurrent();
});
