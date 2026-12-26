import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { ProviderGroupPickResult } from '../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import type { DirectAllocationPorts } from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { ShareDirectJournalScope } from '../agent/wave4/providerShareDirectJournalCore.js';
import { CROSS_SHARE, LEASE_MS, OWNER_DEVICE, SHARE, sharePeers } from '../test-support/share-executor-peers.js';
import { LOCAL } from '../test-support/provider-group-fixture.js';
import { createHostProviderGroupShare, HOST_PROVIDER_GROUP_SHARE_HANDOFF_NOTES, type HostProviderGroupShareDeps } from './provider-group-share-handoff.js';
import { createHostShareDirectAllocation } from './provider-share-direct-allocation.js';
import { createHostShareDirectJournal } from './provider-share-direct-journal.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';

const TASK = { agentKind: 'cc', model: 'claude-opus' } as { agentKind: string; model: string; sdkSessionId?: string | null };
const memberOf = (shareId: string) => ({ ...LOCAL, key: `share:${shareId}:anthropic`, kind: 'share', agentDeviceId: `share:${shareId}` });
const configOf = (...shareIds: string[]) => ({ strategy: 'order', autoSwitch: true, members: shareIds.map(memberOf) }) as unknown as ProviderGroupConfig;

function setup(t: TestContext, routeReady?: HostProviderGroupShareDeps['routeReady'], owner: Partial<Parameters<typeof sharePeers>[1]> = {}) {
  const peers = sharePeers(t, { executorDevice: 'exec-1', ...owner });
  const sys = createHostShareExecutorOutbound(peers.deps);
  t.after(() => sys.dispose());
  const task = { current: TASK as typeof TASK | null };
  const share = createHostProviderGroupShare({
    writable: () => peers.share.writable, executor: () => sys.executor, shareDirectory: () => peers.deps.shareDirectory(),
    readTask: () => task.current, now: peers.deps.now, ...routeReady ? { routeReady } : {},
  });
  const admit = (sessionId = 's1', shareId = SHARE) => share.handoff.admit(
    { kind: 'member', member: memberOf(shareId), resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>,
    { sessionId, controller: null, exclude: new Set(), ...TASK });
  const admitted = (sessionId = 's1', shareId = SHARE) => {
    const admission = admit(sessionId, shareId);
    assert.equal(admission.kind, 'share');
    return admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
  };
  const hand = (admission: Extract<ProviderGroupShareAdmission, { kind: 'share' }>, sessionId = 's1', check = () => {}) =>
    share.handoff.handoff(sessionId, admission, check, new AbortController().signal);
  const left = (...shareIds: string[]) => [...share.handoff.unreachable(configOf(...shareIds), { sessionId: 's1', ...TASK })];
  return { peers, sys, task, share, admit, admitted, hand, left };
}

test('the group share assembly stays dormant: nothing in production imports it and it registers no channel or timer', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const importers = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.(ts|mjs)$/.test(name) && !/\.test\.(ts|mjs)$/.test(name) && !name.split(path.sep).includes('test-support'))
    .filter(name => fs.readFileSync(path.join(root, name), 'utf8').includes('provider-group-share-handoff'))
    .filter(name => !name.endsWith(path.join('providerGroup', 'shareHandoffCore.ts')));
  assert.deepEqual(importers.sort(), [path.normalize('assembly/provider-group-share-outbound.ts')]);
  assert.match(HOST_PROVIDER_GROUP_SHARE_HANDOFF_NOTES.dormant, /休眠/);
});

test('a share stays out until the caller proves the session route: no proof, a false one or a throwing one', async t => {
  for (const proof of [undefined, () => false, () => { throw new Error('route lookup failed'); }]) {
    const f = setup(t, proof);
    assert.deepEqual(f.left(SHARE), [memberOf(SHARE).key]);
    assert.deepEqual(f.admit(), { kind: 'refused', reason: 'unreachable' });
    assert.deepEqual(f.peers.wire.connects, []);
  }
  const partial = setup(t, target => target.shareId === SHARE);
  assert.deepEqual(partial.left(SHARE, CROSS_SHARE), [memberOf(CROSS_SHARE).key]);
});

test('the proof is asked for this task before the lease and for the granted computer after it: a wrong computer or a proof that throws then gives the slot back', async t => {
  for (const answer of [() => false, () => { throw new Error('history lookup failed'); }]) {
    const asked: unknown[] = [];
    const f = setup(t, (target, sessionId, device) => { asked.push([target.shareId, sessionId, device]); return device === null || answer(); });
    await assert.rejects(f.hand(f.admitted()), /no proven session route or history/);
    assert.deepEqual(asked, [[SHARE, 's1', null], [SHARE, 's1', 'exec-1']]);
    assert.deepEqual([f.sys.executor.authorization('s1', memberOf(SHARE).key), f.peers.ledger.releases.length, f.peers.ledger.slots.size], [null, 1, 0]);
  }
});

test('same-region and cross-region shares are handed off once through the outbound executor and only through their own region link', async t => {
  for (const [shareId, region] of [[SHARE, 'same'], [CROSS_SHARE, 'cross']] as const) {
    const f = setup(t, () => true);
    const admission = f.admitted('s1', shareId);
    await f.hand(admission);
    f.share.handoff.authorized('s1', admission);
    assert.deepEqual([f.peers.ledger.allocations.length, f.peers.wire.wrongRegion, [...new Set(f.peers.wire.writes.map(w => w.region))]], [1, [], [region]]);
    assert.equal(f.sys.executor.authorization('s1', admission.target.memberKey)?.shareId, shareId);
    await f.share.handoff.release('s1', admission);
    assert.throws(() => f.share.handoff.authorized('s1', admission), /no execution authorization/);
    assert.deepEqual([f.peers.ledger.releases.length, f.peers.ledger.slots.size], [1, 0]);
  }
});

test('losing the writer, the share or the connection after the handoff voids the authorization the dispatch checks', async t => {
  const losses: Record<string, (f: ReturnType<typeof setup>) => void> = {
    'the writer': f => { f.peers.share.writable = false; },
    'the share': f => { f.peers.share.shared = false; },
    'the share epoch': f => { f.peers.share.epoch++; },
    'the executor link': f => { f.peers.rebuild(f.peers.peerOf('exec-1')); },
  };
  for (const [name, lose] of Object.entries(losses)) {
    const f = setup(t, () => true);
    const admission = f.admitted();
    const access = f.share.shareAccess(SHARE);
    assert.ok(access);
    await f.hand(admission);
    f.share.handoff.authorized('s1', admission);
    lose(f);
    assert.throws(() => f.share.handoff.authorized('s1', admission), Error, name);
    if (name !== 'the executor link') assert.throws(access, /SHARE_UNAVAILABLE/, name);
  }
  const closed = setup(t, () => true);
  closed.peers.share.writable = false;
  assert.equal(closed.share.shareAccess(SHARE), null);
  assert.deepEqual(closed.left(SHARE), [memberOf(SHARE).key]);
});

test('a standing lease is continued only while enough of it is left for the renewal to take over, otherwise the owner is asked again for the same computer', async t => {
  const f = setup(t, () => true);
  assert.equal(await f.hand(f.admitted()), true);
  await f.peers.advance(LEASE_MS - 121_000);
  assert.equal(await f.hand(f.admitted()), false);
  await f.peers.advance(1_000);
  assert.equal(await f.hand(f.admitted()), true);
  assert.deepEqual(f.peers.ledger.allocations.map(row => row.preferredExecutorDeviceId ?? null), [null, 'exec-1']);
  await f.peers.advance(121_000);
  assert.equal(f.sys.executor.authorization('s1', memberOf(SHARE).key)?.phase, 'granted');
});

test('two handoffs of one session reach the owner once, another session is independent, and a task change while the owner answers gives the slot back', async t => {
  const f = setup(t, () => true);
  const gate = Promise.withResolvers<void>();
  f.peers.ledger.allocateHook = async request => { if (request.sessionId === 's1') await gate.promise; };
  const first = f.hand(f.admitted());
  await assert.rejects(f.hand(f.admitted()), /already in progress/);
  const other = f.hand(f.admitted('s2'), 's2');
  gate.resolve();
  await Promise.all([first, other]);
  assert.deepEqual(f.peers.ledger.allocations.map(a => a.sessionId).sort(), ['s1', 's2']);
  assert.equal(f.peers.ledger.releases.length, 0);

  const changed = setup(t, () => true);
  changed.peers.ledger.allocateHook = async () => { changed.task.current = { ...TASK, model: 'claude-sonnet' }; };
  await assert.rejects(changed.hand(changed.admitted()), /another engine or model|REMOTE_AGENT/);
  assert.deepEqual([changed.sys.executor.authorization('s1', memberOf(SHARE).key), changed.peers.ledger.slots.size], [null, 0]);
});

async function realOwner(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = (transactionCheck?: () => void) => createProviderShareUsageStore(path.join(dir, 'usage.json'), { transactionCheck });
  const ownerScope = 'owner-scope', memberId = 'member-1', providerId = 'provider-1';
  const access = { shareId: SHARE, memberId, providerId };
  const held = () => () => {};
  const lease = () => ({ generation: randomUUID(), expiresAt: Date.now() + 3_600_000 });
  const scope: ShareDirectJournalScope = {
    ownerScope, ownerDeviceId: OWNER_DEVICE, signal: new AbortController().signal, openUsage: open, captureOwner: held, captureWritable: held,
    policyRevision: () => 1, withWriter: work => work(held()), executorAllowed: () => true, targetAllowed: () => true, standbyLimit: () => 0,
    access: { guestAccess: () => access, modelAllowed: () => true },
    lifecycle: {
      captureExecutionGuest: () => ({ access, assertCurrent() {} }),
      complete: () => [{ shareId: SHARE, providerId, providerLabel: '', hostDeviceId: OWNER_DEVICE, createdAt: 'first', requests: [],
        members: [{ memberId, status: 'active', joinedAt: 'first', displayName: '', avatarUrl: null, region: 'global' }] }],
    },
    transport: {
      renew: async () => ({ ...lease(), settleRegistration() {} }), async grant() {}, async revoke() {}, async revokePair() {}, async disarm() {},
      forget: async () => true,
    },
  };
  const active = [{ memberKey: 'device:exec-1', executorDeviceId: 'exec-1', executorProviderId: 'local' }];
  const gate = { authorize: async () => {} };
  const ports: DirectAllocationPorts = {
    delegated: () => true, group: () => ({ active, autoSwitch: true }), sharing: () => false, track: () => ({ setRunning() {}, release() {} }),
    plan: async () => ({ ...active[0]!, sameAccount: true }), async authorize() { await gate.authorize(); return lease(); }, async verify() {}, async bindPolicy() {},
    caps: async () => ({ directGuestExecution: true, guestRelay: true }), temporary: () => false,
  };
  await open().reconcileMemberGenerations(ownerScope, OWNER_DEVICE, [{ shareId: SHARE, members: [{ memberId, joinedAt: 'first' }] }]);
  const { direct } = createHostShareDirectAllocation(createHostShareDirectJournal(scope).journal, ports);
  const peer = providerShareGuestPeer(SHARE, memberId, 'guest-pc');
  return {
    gate, active: () => open().listActiveDirectReceiptRoutes(ownerScope).map(row => row.generation),
    ownerDirect: {
      allocate: (_peer, request) => direct.allocate(peer, request), release: (_peer, request) => direct.release(peer, request),
      locate: (_peer, request) => direct.locate!(peer, request),
    } satisfies Parameters<typeof sharePeers>[1]['ownerDirect'],
  };
}

test('a task that leaves a shared computer and comes straight back keeps its new lease when the old release reaches the real owner late, before or after the new allocation settles', async t => {
  for (const arrival of ['after the new allocation', 'while the owner is still allocating'] as const) {
    const owner = await realOwner(t);
    const f = setup(t, () => true, { ownerDirect: owner.ownerDirect });
    const generation = () => f.sys.executor.authorization('s1', memberOf(SHARE).key)?.generation;
    await f.hand(f.admitted());
    const old = generation();
    assert.deepEqual(owner.active(), [old]);
    const late = Promise.withResolvers<void>(), allocating = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
    f.peers.wire.beforeWrite = async request => { if (request.op === 'direct-release') await late.promise; };
    f.share.handoff.leave('s1');
    assert.equal(generation(), undefined, 'the old lease ends in the same call');
    if (arrival === 'while the owner is still allocating') owner.gate.authorize = async () => { allocating.resolve(); await settle.promise; };
    const admission = f.admitted();
    const back = f.hand(admission);
    if (arrival === 'while the owner is still allocating') await allocating.promise;
    else await back;
    assert.equal(f.peers.writes('direct-release').length, 0);
    late.resolve();
    while (!f.peers.writes('direct-release').length) await new Promise(resolve => setImmediate(resolve));
    settle.resolve();
    assert.equal(await back, true);
    await f.peers.settle();
    const fresh = generation();
    assert.ok(fresh && fresh !== old, arrival);
    assert.deepEqual(f.peers.writes('direct-release').map(w => (w as unknown as { generation: string }).generation), [old], arrival);
    assert.equal(f.share.handoff.authorized('s1', admission).phase, 'granted', arrival);
    assert.equal(owner.active().at(-1), fresh, arrival);
  }
});

test('in both regions a task with history asks only the owner where it is, over that share region link, and is handed to that computer; no executor role may ask', async t => {
  for (const [shareId, region] of [[SHARE, 'same'], [CROSS_SHARE, 'cross']] as const) {
    const f = setup(t, () => true, { locates: true, extraExecutors: ['exec-2'] });
    f.task.current = { ...TASK, sdkSessionId: 'native-1' };
    f.peers.ledger.locations.set('s1', 'exec-2');
    const link = region === 'same' ? f.peers.link : f.peers.crossLink;
    const options = { beforeDispatch() {}, preSend() {}, cancelBeforeWrite: new AbortController().signal, onRequestWritten() {} };
    const refused: string[] = [];
    f.peers.wire.beforeWrite = async (request, target) => {
      if (target.role !== 'executor' || request.op !== 'caps') return;
      refused.push(target.grant.phase);
      await assert.rejects(link.send(target, [{ op: 'direct-locate', sessionId: 's1' }], options), /PERMISSION_DENIED/, 'pending');
    };
    const admission = f.admitted('s1', shareId);
    await f.hand(admission);
    const asked = f.peers.writes('direct-locate');
    assert.deepEqual(asked.map(w => [w.peer, w.region]), [[f.peers.peerOf(OWNER_DEVICE, shareId), region]]);
    assert.deepEqual([f.peers.ledger.allocations.map(a => a.preferredExecutorDeviceId), f.peers.wire.wrongRegion, refused], [['exec-2'], [], ['pending']]);
    const grant = f.sys.executor.authorization('s1', admission.target.memberKey)!;
    assert.deepEqual([grant.executorDeviceId, grant.historyChecked], ['exec-2', true]);
    await assert.rejects(link.send({ role: 'executor', shareId, wirePeer: grant.executorPeer, grant }, [{ op: 'direct-locate', sessionId: 's1' }], options), /PERMISSION_DENIED/, 'granted');
    assert.equal(f.peers.writes('direct-locate').length, 1);
  }
});

test('a native session id that appears while the owner looks for the history, or just before the allocation is written, stops the handoff without an allocation', async t => {
  for (const [name, op, before] of [['during the lookup', 'direct-locate', 'native-1'], ['before the allocation is written', 'allocate', 'native-1'], ['on a new task', 'allocate', null]] as const) {
    const f = setup(t, () => true, { locates: true });
    f.task.current = { ...TASK, sdkSessionId: before };
    f.peers.ledger.locations.set('s1', 'exec-1');
    f.peers.wire.beforeWrite = async request => { if (request.op === op) f.task.current = { ...TASK, sdkSessionId: 'native-2' }; };
    await assert.rejects(f.hand(f.admitted()), /another conversation history/, name);
    assert.deepEqual([f.peers.ledger.allocations, f.sys.executor.authorization('s1', memberOf(SHARE).key)], [[], null], name);
  }
});
