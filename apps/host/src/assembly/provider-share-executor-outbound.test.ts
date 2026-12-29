import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { AgentEvent } from '@cindy/maker-core';
import { outboundPayload, waitFor } from '../test-support/share-guest-outbound-owner.js';
import { CROSS_SHARE, LEASE_MS, OWNER_DEVICE, SHARE, sharePeers, type PeerRequest } from '../test-support/share-executor-peers.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';

const TASK = Object.freeze({ agentKind: 'claude-code' as const, model: 'claude-opus' });
const RENEW_MS = 20 * 60_000;
const text = (value: string) => ({ type: 'text', source: 'claude-code', data: { text: value } }) as AgentEvent;

function setup(t: TestContext, executorDevice = 'exec-1', extraExecutors: string[] = []) {
  const p = sharePeers(t, { executorDevice, extraExecutors });
  const sys = createHostShareExecutorOutbound(p.deps);
  t.after(() => sys.dispose());
  const handoff = (sessionId = 's1') => sys.executor.handoff(sessionId, p.target, () => {}, new AbortController().signal, TASK);
  return { ...p, sys, handoff, owner: p.peerOf(OWNER_DEVICE), exec: p.peerOf(executorDevice) };
}

function bigFile() {
  return { path: 'notes/big.bin', data: randomBytes(160 * 1024).toString('base64') };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

test('a different executor computer: allocate, start, continue, stop and release all run end to end', async t => {
  const h = setup(t);
  await h.handoff();
  assert.deepEqual(h.ledger.allocations, [{ sessionId: 's1' }]);
  assert.deepEqual(h.wire.connects.map(c => [c.role, c.peer]), [['owner', h.owner], ['executor', h.exec]]);
  const run = await h.sys.outbound.start(h.start('s1'));
  const execHost = h.machines.get('exec-1')!.state;
  const ownerHost = h.machines.get(OWNER_DEVICE)!.state;
  assert.equal(execHost.starts, 1);
  assert.equal(ownerHost.starts, 0);
  assert.equal(h.writes('open', undefined, h.exec).length, 1);
  await h.sys.outbound.send('s1', [{ type: 'user', content: 'hello executor' }], { runId: run.runId });
  await waitFor(() => execHost.sends.length === 1, 'executor send');
  execHost.emit!(text('reply'));
  await waitFor(() => h.seen.events.length > 0, 'stream event');
  assert.equal(await h.sys.outbound.stop('s1'), 'stopped');
  await waitFor(() => execHost.aborts === 1, 'executor abort');
  await h.sys.outbound.close('s1');
  const generation = h.ledger.slots.get('s1')!.latest;
  await h.sys.executor.release('s1', h.target);
  assert.deepEqual(h.ledger.releases, [{ sessionId: 's1', generation }]);
  assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
  assert.deepEqual([...new Set(h.wire.writes.filter(w => w.peer === h.owner).map(w => w.op))].sort(), ['allocate', 'direct-release']);
  assert.deepEqual(h.wire.refused, []);
});

test('when the owner allocates itself the conversation runs on the owner computer', async t => {
  const h = setup(t, OWNER_DEVICE);
  await h.handoff();
  const run = await h.sys.outbound.start(h.start('s1'));
  const ownerHost = h.machines.get(OWNER_DEVICE)!.state;
  assert.equal(ownerHost.starts, 1);
  assert.equal(h.writes('open', undefined, h.owner).length, 1);
  await h.sys.outbound.send('s1', [{ type: 'user', content: 'hello owner' }], { runId: run.runId });
  await waitFor(() => ownerHost.sends.length === 1, 'owner send');
  assert.equal(await h.sys.outbound.stop('s1'), 'stopped');
  await h.sys.outbound.close('s1');
  await h.sys.executor.release('s1', h.target);
  assert.equal(h.ledger.slots.size, 0);
});

test('without a current authorization the start is refused and nothing goes to the owner computer', async t => {
  const h = setup(t);
  await assert.rejects(h.sys.outbound.start(h.start('s1')), /no current executor/);
  assert.deepEqual(h.wire.writes, []);
  await h.handoff();
  await h.sys.executor.release('s1', h.target);
  await assert.rejects(h.sys.outbound.start(h.start('s1')), /no current executor/);
  assert.equal(h.writes('open').length, 0);
});

test('an open and a continue above 64 KiB upload in chunks to the executor and succeed', async t => {
  const h = setup(t);
  await h.handoff();
  const run = await h.sys.outbound.start(h.start('s1', { ...outboundPayload('s1'), projectFiles: [bigFile()] }));
  const openChunks = h.writes('upload', undefined, h.exec).length;
  assert.ok(openChunks > 1, String(openChunks));
  await h.sys.outbound.send('s1', [{ type: 'user', content: randomBytes(160 * 1024).toString('base64') }], { runId: run.runId });
  const execHost = h.machines.get('exec-1')!.state;
  await waitFor(() => execHost.sends.length === 1, 'large send');
  assert.ok(h.writes('upload', undefined, h.exec).length > openChunks + 1);
  assert.equal(h.writes('upload', undefined, h.owner).length, 0);
});

test('a revoke between upload chunks stops the remaining chunks and the start', async t => {
  const h = setup(t);
  await h.handoff();
  const held = gate();
  h.wire.beforeWrite = async request => {
    if (request.op === 'upload' && request.index === 1) await held.opened;
  };
  const starting = h.sys.outbound.start(h.start('s1', { ...outboundPayload('s1'), projectFiles: [bigFile()] }));
  await waitFor(() => h.writes('upload').length >= 1, 'first chunk');
  await h.settle();
  h.share.epoch++;
  await h.changed();
  held.open();
  await assert.rejects(starting);
  assert.equal(h.writes('upload').filter(w => w.index === 1).length, 0);
  assert.equal(h.writes('open').length, 0);
});

async function midTurn(h: ReturnType<typeof setup>) {
  await h.handoff();
  const run = await h.sys.outbound.start(h.start('s1'));
  const execHost = h.machines.get('exec-1')!.state;
  let pollsReturned = 0;
  const held = gate();
  h.wire.beforeWrite = async request => {
    if (request.op === 'upload' && request.index === 1) await held.opened;
  };
  h.wire.beforeReply = async (request: PeerRequest) => { if (request.op === 'poll') pollsReturned++; };
  const sending = h.sys.outbound.send('s1', [{ type: 'user', content: randomBytes(160 * 1024).toString('base64') }],
    { runId: run.runId });
  void sending.catch(() => undefined);
  await waitFor(() => h.writes('upload').length >= 1, 'first chunk');
  await h.settle();
  const pollInFlight = () => h.writes('poll').length - pollsReturned > 0;
  await waitFor(pollInFlight, 'a poll in flight');
  return { run, execHost, held, sending, pollInFlight, pollsBefore: h.writes('poll').length };
}

test('an in-place renewal mid-turn keeps the in-flight poll and the queued upload chunk; the turn goes on', async t => {
  const h = setup(t);
  const m = await midTurn(h);
  const first = h.sys.executor.authorization('s1', h.target.memberKey)!;
  await h.advance(RENEW_MS);
  await waitFor(() => h.ledger.allocations.length === 2, 'renewal');
  assert.equal(h.ledger.allocations[1]?.preferredExecutorDeviceId, 'exec-1');
  await h.settle();
  const renewed = h.sys.executor.authorization('s1', h.target.memberKey)!;
  assert.notEqual(renewed.generation, first.generation);
  first.assertCurrent();
  assert.ok(m.pollInFlight());
  assert.equal(h.writes('poll').length, m.pollsBefore);
  m.held.open();
  await m.sending;
  await waitFor(() => m.execHost.sends.length === 1, 'send after renewal');
  m.execHost.emit!(text('after renewal'));
  await waitFor(() => h.seen.events.length > 0, 'event over the poll that spanned the renewal');
  assert.deepEqual(h.seen.closed, []);
  assert.equal(h.sys.outbound.running('s1'), true);
  assert.equal(h.writes('call', 'send').length, 1);
  assert.equal(h.writes('upload').filter(w => w.index === 1).length, 1);
  assert.deepEqual(h.wire.refused, []);
  h.clock.mono += LEASE_MS - 1;
  h.clock.now += LEASE_MS - 1;
  first.assertCurrent();
});

test('a renewal that rebuilds the executor link voids the in-flight poll and the queued chunk without resending', async t => {
  const h = setup(t);
  const m = await midTurn(h);
  h.wire.rebuildOnConnect.add(h.exec);
  await h.advance(RENEW_MS);
  await waitFor(() => h.ledger.allocations.length === 2, 'renewal');
  await waitFor(() => h.seen.closed.length > 0, 'turn ended');
  assert.deepEqual(h.seen.closed, ['share-access-changed']);
  m.held.open();
  await assert.rejects(m.sending);
  const events = h.seen.events.length;
  m.execHost.emit!(text('stale'));
  await h.settle(60);
  assert.equal(h.seen.events.length, events);
  assert.equal(h.writes('upload').filter(w => w.index === 1).length, 0);
  assert.equal(h.writes('call', 'send').length, 0);
  assert.equal(h.sys.outbound.running('s1'), false);
  const renewed = h.sys.executor.authorization('s1', h.target.memberKey);
  assert.ok(renewed);
  renewed.assertCurrent();
});

test('a renewal that keeps failing retries before expiry, then ends the turn as expired', async t => {
  const h = setup(t);
  await h.handoff();
  await h.sys.outbound.start(h.start('s1'));
  h.ledger.allocateFails = 1_000;
  await h.advance(RENEW_MS);
  await waitFor(() => h.ledger.allocations.length === 2, 'first renewal');
  await h.advance(LEASE_MS);
  await waitFor(() => h.seen.closed.length > 0, 'expired');
  assert.deepEqual(h.seen.closed, ['shared-grant-expired']);
  assert.ok(h.ledger.allocations.length > 3, String(h.ledger.allocations.length));
  assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
  assert.equal(h.sys.outbound.running('s1'), false);
  assert.equal(h.clock.timers.size, 0);
});

test('the owner moving the task to another computer at renewal ends the turn as history without switching', async t => {
  const h = setup(t, 'exec-1', ['exec-2']);
  await h.handoff();
  await h.sys.outbound.start(h.start('s1'));
  h.ledger.executorFor = 'exec-2';
  await h.advance(RENEW_MS);
  await waitFor(() => h.seen.closed.length > 0, 'history');
  assert.deepEqual(h.seen.closed, ['shared-executor-changed']);
  assert.equal(h.machines.get('exec-2')!.state.starts, 0);
  assert.equal(h.wire.connects.filter(c => c.peer === h.peerOf('exec-2')).length, 0);
  await waitFor(() => h.ledger.releases.length === 1, 'new generation withdrawn');
  assert.equal(h.ledger.slots.size, 0);
});

test('stop, revoke and an account switch during a renewal cancel the timers and withdraw the late renewal grant', async t => {
  const cases: [string, (h: ReturnType<typeof setup>) => Promise<void>, boolean][] = [
    ['stop', async h => {
      await h.sys.outbound.stop('s1');
      await h.sys.outbound.close('s1');
      await h.sys.executor.release('s1', h.target);
    }, true],
    ['revoke', async h => { h.share.shared = false; await h.changed(); }, false],
    ['account switch or hold', async h => { h.share.writable = false; await h.changed(); }, false],
  ];
  for (const [name, interrupt, releasesLate] of cases) {
    await t.test(name, async st => {
      const h = setup(st);
      await h.handoff();
      await h.sys.outbound.start(h.start('s1'));
      const held = gate();
      h.ledger.allocateHook = async () => {
        if (h.ledger.allocations.length >= 2) await held.opened;
      };
      await h.advance(RENEW_MS);
      await waitFor(() => h.ledger.allocations.length === 2, 'renewal sent');
      await interrupt(h);
      const releasesBefore = h.ledger.releases.length;
      const ownerWritesBefore = h.writes('direct-release', undefined, h.owner).length;
      held.open();
      await h.settle();
      await waitFor(() => h.ledger.slots.size === (releasesLate ? 0 : 1), 'late renewal settled');
      assert.equal(h.ledger.releases.length - releasesBefore, releasesLate ? 1 : 0);
      if (!releasesLate) assert.equal(h.writes('direct-release', undefined, h.owner).length, ownerWritesBefore);
      assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
      assert.equal(h.sys.outbound.running('s1'), false);
      assert.equal(h.clock.timers.size, 0);
      await h.advance(LEASE_MS * 2);
      assert.equal(h.ledger.allocations.length, 2);
    });
  }
});

test('two conversations on two executor computers poll only their own computer and their own run', async t => {
  const h = setup(t, 'exec-1', ['exec-2']);
  await h.handoff('s1');
  h.ledger.executorFor = 'exec-2';
  await h.handoff('s2');
  const one = await h.sys.outbound.start(h.start('s1'));
  const two = await h.sys.outbound.start(h.start('s2'));
  await waitFor(() => h.writes('poll', undefined, h.peerOf('exec-1')).length > 0
    && h.writes('poll', undefined, h.peerOf('exec-2')).length > 0, 'both polls');
  const runsOf = (peer: string) => new Set(h.writes('poll', undefined, peer)
    .flatMap(w => ((w as { runs?: { runId: string }[] }).runs ?? []).map(r => r.runId)));
  assert.deepEqual([...runsOf(h.peerOf('exec-1'))], [one.runId]);
  assert.deepEqual([...runsOf(h.peerOf('exec-2'))], [two.runId]);
  assert.equal(h.writes('open', undefined, h.peerOf('exec-1')).length, 1);
  assert.equal(h.writes('open', undefined, h.peerOf('exec-2')).length, 1);
});

test('a transient failure after the renewal allocate keeps the running turn and its owner rows, then withdraws the latest one on stop', async t => {
  const h = setup(t);
  await h.handoff();
  const run = await h.sys.outbound.start(h.start('s1'));
  const execHost = h.machines.get('exec-1')!.state;
  const first = h.ledger.slots.get('s1')!.latest;
  let failures = 1;
  h.wire.connectHook = target => {
    if (target.role === 'executor' && h.ledger.allocations.length === 2 && failures > 0) {
      failures--;
      throw new Error('[DEVICE_LINK_TIMEOUT] executor link timed out');
    }
  };
  await h.advance(RENEW_MS);
  await waitFor(() => h.ledger.allocations.length === 2, 'renewal');
  await h.settle();
  const second = h.ledger.slots.get('s1')!.latest;
  assert.notEqual(second, first);
  assert.equal(h.ledger.releases.length, 0);
  assert.deepEqual(h.ledger.revoked, []);
  assert.equal(h.writes('direct-release').length, 0);
  assert.equal(h.sys.executor.authorization('s1', h.target.memberKey)?.generation, first);
  await h.sys.outbound.send('s1', [{ type: 'user', content: 'still running' }], { runId: run.runId });
  await waitFor(() => execHost.sends.length === 1, 'send after a failed renewal');
  assert.deepEqual(h.seen.closed, []);
  await h.sys.outbound.stop('s1');
  await h.sys.outbound.close('s1');
  await h.sys.executor.release('s1', h.target);
  assert.deepEqual(h.ledger.releases.map(r => r.generation), [second]);
  assert.equal(h.ledger.slots.size, 0);
});

const mentions = (write: PeerRequest, runId: string) => write.runId === runId
  || ((write as { runs?: { runId: string }[] }).runs ?? []).some(r => r.runId === runId);

test('another conversation handing off while a renewal rebuilds the link keeps the renewing task and its owner rows', async t => {
  const h = setup(t, 'exec-1', ['exec-2']);
  await h.handoff('s1');
  const before = await h.sys.outbound.start(h.start('s1'));
  const first = h.sys.executor.authorization('s1', h.target.memberKey)!;
  const held = gate();
  let renewalConnects = 0;
  h.wire.connectHook = async target => {
    if (target.role === 'executor' && target.wirePeer === h.exec && h.ledger.allocations.length === 2) {
      renewalConnects++;
      await held.opened;
    }
  };
  await h.advance(RENEW_MS);
  await waitFor(() => renewalConnects === 1, 'renewal reconnecting to the executor');
  const mark = h.wire.writes.length;
  h.rebuild(h.exec);
  await waitFor(() => h.seen.closed.length === 1, 'the turn on the old link ended');
  h.ledger.executorFor = 'exec-2';
  await h.handoff('s2');
  assert.deepEqual(h.ledger.releases, []);
  assert.deepEqual(h.ledger.revoked, []);
  held.open();
  await waitFor(() => (h.sys.executor.authorization('s1', h.target.memberKey)?.generation ?? first.generation)
    !== first.generation, 'renewed');
  h.sys.executor.authorization('s1', h.target.memberKey)!.assertCurrent();
  assert.throws(() => first.assertCurrent());
  assert.deepEqual(h.ledger.releases, []);
  assert.equal(h.wire.writes.slice(mark).filter(w => mentions(w, before.runId)).length, 0);
  const opens = h.writes('open', undefined, h.exec).length;
  const run = await h.sys.outbound.start(h.start('s1'));
  assert.equal(h.writes('open', undefined, h.exec).length, opens + 1);
  await h.sys.outbound.send('s1', [{ type: 'user', content: 'after the renewal' }], { runId: run.runId });
  await waitFor(() => h.machines.get('exec-1')!.state.sends.length === 1, 'send on the renewed lease');
  await h.sys.outbound.start(h.start('s2'));
  assert.equal(h.machines.get('exec-2')!.state.starts, 1);
  assert.equal(h.writes('open', undefined, h.peerOf('exec-2')).length, 1);
  assert.deepEqual(h.wire.refused, []);
});

test('an old executor connection or a lost share access lets nothing more through', async t => {
  const cases: [string, (h: ReturnType<typeof setup>) => Promise<void>][] = [
    ['the executor link was rebuilt', async h => { h.rebuild(h.exec); await h.settle(); }],
    ['the share access was revoked', async h => { h.share.epoch++; await h.changed(); }],
  ];
  for (const [name, interrupt] of cases) {
    await t.test(name, async st => {
      const h = setup(st);
      const m = await midTurn(h);
      const first = h.sys.executor.authorization('s1', h.target.memberKey)!;
      const mark = h.wire.writes.length;
      await interrupt(h);
      await waitFor(() => h.seen.closed.length === 1, 'turn ended');
      m.held.open();
      await assert.rejects(m.sending);
      await assert.rejects(h.sys.outbound.send('s1', [{ type: 'user', content: 'late' }], { runId: m.run.runId }));
      m.execHost.emit!(text('stale'));
      const events = h.seen.events.length;
      await h.settle(60);
      assert.equal(h.seen.events.length, events);
      assert.throws(() => first.assertCurrent());
      const refused = h.wire.refused.length;
      await assert.rejects(h.link.send({ role: 'executor', shareId: first.shareId, wirePeer: first.executorPeer, grant: first },
        [{ op: 'call', method: 'send', runId: m.run.runId, callId: 'forged' }], {
          beforeDispatch() {}, preSend() {}, cancelBeforeWrite: new AbortController().signal, onRequestWritten() {},
        }));
      assert.equal(h.wire.refused.length, refused + 1);
      const after = h.wire.writes.slice(mark);
      assert.deepEqual(after.filter(w => w.peer === h.exec).map(w => w.op), []);
      assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
      await assert.rejects(h.sys.outbound.start(h.start('s1')), /no current executor/);
      assert.equal(h.writes('open').length, 1);
      assert.equal(m.execHost.sends.length, 0);
    });
  }
});

test('a cross-region executor reconnecting voids the turn without resending, and the next turn opens once', async t => {
  const h = setup(t);
  h.region.cross = true;
  h.region.sameAvailable = false;
  await h.handoff();
  assert.deepEqual(h.wire.connects.map(c => [c.role, c.peer]), [['cross-owner', h.owner], ['cross-executor', h.exec]]);
  assert.deepEqual(h.wire.wrongRegion, []);
  const execHost = h.machines.get('exec-1')!.state;
  const one = await h.sys.outbound.start(h.start('s1'));
  const held = gate();
  h.wire.beforeReply = async request => {
    if (request.op === 'call' && request.method === 'send') await held.opened;
  };
  const sending = h.sys.outbound.send('s1', [{ type: 'user', content: 'once' }], { runId: one.runId });
  void sending.catch(() => undefined);
  await waitFor(() => h.writes('call', 'send', h.exec, 'cross').length === 1, 'cross-region send written');
  h.crossReconnect(h.exec);
  await waitFor(() => h.seen.closed.length === 1, 'turn ended via cross-region onPeerClosed');
  held.open();
  await assert.rejects(sending);
  await h.settle(60);
  assert.equal(h.writes('call', 'send', undefined, 'cross').length, 1);
  assert.equal(execHost.sends.length, 1);
  assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
  h.wire.beforeReply = async () => {};
  await h.handoff();
  const two = await h.sys.outbound.start(h.start('s1'));
  assert.equal(h.writes('open', undefined, h.exec, 'cross').filter(w => w.runId === two.runId).length, 1);
  await h.sys.outbound.send('s1', [{ type: 'user', content: 'second turn' }], { runId: two.runId });
  await waitFor(() => execHost.sends.length === 2, 'second turn send');
  await h.advance(RENEW_MS);
  assert.equal(h.ledger.allocations.length, 3);
  await h.sys.outbound.close('s1');
  await h.sys.executor.release('s1', h.target);
  assert.equal(h.writes('direct-release', undefined, h.owner, 'cross').length >= 1, true);
  assert.equal(h.writes('call', 'send').filter(w => w.runId === one.runId).length, 1);
  assert.equal(h.writes('call', 'send').filter(w => w.runId === two.runId).length, 1);
  assert.equal(h.writes('open', undefined, h.exec, 'cross').length, 2);
  assert.deepEqual(h.wire.connects.filter(c => c.region === 'same'), []);
  assert.deepEqual(h.wire.writes.filter(w => w.region === 'same'), []);
  assert.deepEqual(h.wire.wrongRegion, []);
});

test('when the cross-region port is missing, handoff, start, send and release refuse without falling back to same-region', async t => {
  const h = setup(t);
  h.region.cross = true;
  h.region.crossAvailable = false;
  assert.equal(h.sys.executor.reachable(h.target), false);
  await assert.rejects(h.handoff());
  await assert.rejects(h.sys.outbound.start(h.start('s1')));
  assert.equal(h.wire.connects.length, 0);
  assert.equal(h.wire.writes.length, 0);
  assert.equal(h.wire.wrongRegion.length, 0);

  h.region.crossAvailable = true;
  assert.equal(h.sys.executor.reachable(h.target), true);
  await h.handoff();
  const grant = h.sys.executor.authorization('s1', h.target.memberKey)!;
  const run = await h.sys.outbound.start(h.start('s1'));
  const crossWritesBeforeDrop = h.wire.writes.length;

  h.region.crossAvailable = false;
  assert.throws(() => grant.assertCurrent());
  await assert.rejects(h.sys.outbound.send('s1', [{ type: 'user', content: 'after drop' }], { runId: run.runId }));
  await h.sys.executor.release('s1', h.target);
  await h.settle();
  assert.equal(h.wire.writes.length, crossWritesBeforeDrop);
  assert.deepEqual(h.wire.connects.filter(c => c.region === 'same'), []);
  assert.deepEqual(h.wire.writes.filter(w => w.region === 'same'), []);
  assert.deepEqual(h.wire.wrongRegion, []);
});

test('a region flip or replaced cross-region link voids the turn without cross-posting sends or releases', async t => {
  await t.test('region flip mid-turn refuses further writes and skips cross-region release on same-region link', async st => {
    const h = setup(st);
    h.region.cross = true;
    await h.handoff();
    const first = h.sys.executor.authorization('s1', h.target.memberKey)!;
    const run = await h.sys.outbound.start(h.start('s1'));
    const held = gate();
    h.wire.beforeReply = async request => {
      if (request.op === 'call' && request.method === 'send') await held.opened;
    };
    const sending = h.sys.outbound.send('s1', [{ type: 'user', content: 'before flip' }], { runId: run.runId });
    void sending.catch(() => undefined);
    await waitFor(() => h.writes('call', 'send', h.exec, 'cross').length === 1, 'cross send written');

    h.region.cross = false;
    assert.throws(() => first.assertCurrent());
    await assert.rejects(h.sys.outbound.send('s1', [{ type: 'user', content: 'after flip' }], { runId: run.runId }));
    await h.changed();
    await waitFor(() => h.seen.closed.length === 1, 'turn ended after region flip');
    await h.sys.executor.release('s1', h.target);
    held.open();
    await assert.rejects(sending);
    await h.settle(60);

    assert.equal(h.writes('call', 'send').length, 1);
    assert.deepEqual(h.wire.connects.filter(c => c.region === 'same'), []);
    assert.deepEqual(h.wire.writes.filter(w => w.region === 'same'), []);
    assert.deepEqual(h.wire.wrongRegion, []);
  });

  await t.test('replaced cross-region link voids old grant and rebinds onPeerClosed to the new link', async st => {
    const h = setup(st);
    h.region.cross = true;
    await h.handoff();
    const first = h.sys.executor.authorization('s1', h.target.memberKey)!;
    const run1 = await h.sys.outbound.start(h.start('s1'));
    const held = gate();
    h.wire.beforeReply = async request => {
      if (request.op === 'call' && request.method === 'send') await held.opened;
    };
    const sending = h.sys.outbound.send('s1', [{ type: 'user', content: 'before replace' }], { runId: run1.runId });
    void sending.catch(() => undefined);
    await waitFor(() => h.writes('call', 'send', h.exec, 'cross').length === 1, 'cross send written');

    h.replaceCrossLink();
    await waitFor(() => h.seen.closed.length === 1, 'turn ended on replaced cross link');
    held.open();
    await assert.rejects(sending);
    assert.throws(() => first.assertCurrent());
    assert.equal(h.writes('call', 'send').length, 1);

    h.wire.beforeReply = async () => {};
    await h.handoff();
    const run2 = await h.sys.outbound.start(h.start('s1'));
    await h.sys.outbound.send('s1', [{ type: 'user', content: 'on new cross link' }], { runId: run2.runId });
    await waitFor(() => h.machines.get('exec-1')!.state.sends.length === 2, 'send on new cross link');
    h.crossReconnect(h.exec);
    await waitFor(() => h.seen.closed.length === 2, 'new cross link onPeerClosed fires');
    assert.deepEqual(h.wire.writes.filter(w => w.region === 'same'), []);
    assert.deepEqual(h.wire.wrongRegion, []);
  });
});

test('same-region and cross-region sessions stay isolated across links and peer-closed notices', async t => {
  const h = setup(t, 'exec-1', ['exec-2']);
  const sameTarget = h.targetFor(SHARE, 'share:same');
  const crossTarget = h.targetFor(CROSS_SHARE, 'share:cross');
  await h.sys.executor.handoff('s-same', sameTarget, () => {}, new AbortController().signal, TASK);
  h.ledger.executorFor = 'exec-2';
  await h.sys.executor.handoff('s-cross', crossTarget, () => {}, new AbortController().signal, TASK);

  const sameRun = await h.sys.outbound.start(h.startFor(SHARE, 's-same', outboundPayload('s-same'), 'share:same'));
  const crossRun = await h.sys.outbound.start(h.startFor(CROSS_SHARE, 's-cross', outboundPayload('s-cross'), 'share:cross'));
  await h.sys.outbound.send('s-same', [{ type: 'user', content: 'same-msg' }], { runId: sameRun.runId });
  await h.sys.outbound.send('s-cross', [{ type: 'user', content: 'cross-msg' }], { runId: crossRun.runId });
  await waitFor(() => h.machines.get('exec-1')!.state.sends.length === 1 && h.machines.get('exec-2')!.state.sends.length === 1,
    'both regions sent');

  h.rebuild(h.peerOf('exec-1', SHARE));
  await waitFor(() => h.seen.closed.length === 1, 'same-region session ended');
  assert.equal(h.sys.executor.authorization('s-same', 'share:same'), null);
  h.sys.executor.authorization('s-cross', 'share:cross')!.assertCurrent();
  await h.sys.outbound.send('s-cross', [{ type: 'user', content: 'cross-still-alive' }], { runId: crossRun.runId });
  await waitFor(() => h.machines.get('exec-2')!.state.sends.length === 2, 'cross-region continues after same-region rebuild');

  h.crossReconnect(h.peerOf('exec-2', CROSS_SHARE));
  await waitFor(() => h.seen.closed.length === 2, 'cross-region session ended');
  assert.equal(h.sys.executor.authorization('s-cross', 'share:cross'), null);
  assert.equal(h.writes('open', undefined, h.peerOf('exec-1', SHARE), 'same').length, 1);
  assert.equal(h.writes('open', undefined, h.peerOf('exec-2', CROSS_SHARE), 'cross').length, 1);
  assert.deepEqual(h.wire.wrongRegion, []);
});

test('restarting the same session and member on another share never reuses a cached executor connection', async t => {
  const h = setup(t);
  await h.handoff('s1');
  await h.sys.outbound.start(h.start('s1'));
  await h.sys.outbound.close('s1');
  const opensBefore = h.writes('open').length;
  await assert.rejects(
    h.sys.outbound.start(h.startFor(CROSS_SHARE, 's1', outboundPayload('s1'), h.target.memberKey)),
    /no current executor/,
  );
  assert.equal(h.writes('open').length, opensBefore);
  assert.deepEqual(h.wire.wrongRegion, []);
});

test('createHostShareExecutorOutbound stays lazy at construction time', () => {
  assert.doesNotThrow(() => createHostShareExecutorOutbound({
    writable: () => { throw new Error('eager'); },
    shareDirectory: () => { throw new Error('eager'); },
    link: () => { throw new Error('eager'); },
    sameRegion: () => { throw new Error('eager'); },
    crossRegion: () => { throw new Error('eager'); },
    changes: [],
  }));
});

test('wanted tracks memberKey so switching members stops renewing the old lease while renewing the new member', async t => {
  const h = setup(t, 'exec-1', ['exec-2']);
  const memberA = h.targetFor(SHARE, 'share:share-x:provider-a');
  const memberB = h.targetFor(SHARE, 'share:share-x:provider-b');
  await h.sys.executor.handoff('s1', memberA, () => {}, new AbortController().signal, TASK);
  const transportA = h.sys.outbound.acquireTransport({ shareId: SHARE, sessionId: 's1', memberKey: memberA.memberKey });
  assert.equal(h.sys.outbound.active('s1', memberA.memberKey), true);
  assert.equal(h.sys.outbound.active('s1', memberB.memberKey), false);
  transportA.release();

  h.ledger.executorFor = 'exec-2';
  await h.sys.executor.handoff('s1', memberB, () => {}, new AbortController().signal, TASK);
  const transportB = h.sys.outbound.acquireTransport({ shareId: SHARE, sessionId: 's1', memberKey: memberB.memberKey });
  assert.equal(h.sys.outbound.active('s1', memberA.memberKey), false);
  assert.equal(h.sys.outbound.active('s1', memberB.memberKey), true);

  const allocsBefore = h.ledger.allocations.length;
  await h.advance(RENEW_MS);
  await waitFor(() => h.ledger.allocations.length === allocsBefore + 1, 'only memberB renews');
  assert.equal(h.ledger.allocations.at(-1)?.preferredExecutorDeviceId, 'exec-2');
  assert.equal(h.ledger.allocations.filter(a => a.preferredExecutorDeviceId === 'exec-1').length, 0);

  await h.advance(LEASE_MS);
  assert.equal(h.sys.executor.authorization('s1', memberA.memberKey), null);
  assert.ok(h.sys.executor.authorization('s1', memberB.memberKey));
  transportB.release();
});

test('an open transport marked idle stops renewing its lease until active again and expires cleanly when left idle', async t => {
  const h = setup(t);
  await h.handoff('s1');
  const transport = h.sys.outbound.acquireTransport({ shareId: SHARE, sessionId: 's1', memberKey: h.target.memberKey });
  const invalidated: Error[] = [];
  transport.onInvalid(reason => invalidated.push(reason));
  let occupied = true;
  transport.setActiveCheck(() => occupied);
  assert.equal(h.sys.outbound.active('s1', h.target.memberKey), true);

  occupied = false;
  assert.equal(h.sys.outbound.active('s1', h.target.memberKey), false);
  await h.advance(RENEW_MS);
  await h.settle();
  assert.equal(h.ledger.allocations.length, 1);

  await h.advance(LEASE_MS);
  await waitFor(() => invalidated.length === 1, 'idle lease expires without renewal');
  assert.equal((invalidated[0] as { closeReason?: string }).closeReason, 'shared-grant-expired');
  assert.equal(transport.alive(), false);
  assert.equal(h.sys.executor.authorization('s1', h.target.memberKey), null);
  assert.equal(h.ledger.allocations.length, 1);
});
