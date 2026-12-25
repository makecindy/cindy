import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderGroupPickResult } from '../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { CROSS_SHARE, LEASE_MS, SHARE, sharePeers } from '../test-support/share-executor-peers.js';
import { LOCAL } from '../test-support/provider-group-fixture.js';
import { createHostProviderGroupShare, HOST_PROVIDER_GROUP_SHARE_HANDOFF_NOTES, type HostProviderGroupShareDeps } from './provider-group-share-handoff.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';

const TASK = { agentKind: 'cc', model: 'claude-opus' };
const memberOf = (shareId: string) => ({ ...LOCAL, key: `share:${shareId}:anthropic`, kind: 'share', agentDeviceId: `share:${shareId}` });
const configOf = (...shareIds: string[]) => ({ strategy: 'order', autoSwitch: true, members: shareIds.map(memberOf) }) as unknown as ProviderGroupConfig;

function setup(t: TestContext, routeReady?: HostProviderGroupShareDeps['routeReady']) {
  const peers = sharePeers(t, { executorDevice: 'exec-1' });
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
  assert.deepEqual(importers, []);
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
