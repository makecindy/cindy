import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import type { AgentEvent } from '@cindy/maker-core';
import { shareOutboundOwner, waitFor as until } from '../../test-support/share-guest-outbound-owner.js';
import { isLostRemoteSend, RemoteAgentRemoteError } from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import { createProviderShareGuestOutboundCore, type ShareOutboundPorts } from './providerShareGuestOutboundCore.js';

const SHARE = 'share-a';
const MEMBER = 'member-a';
const HOST = 'desk';
const CONTROLLER = providerShareGuestPeer(SHARE, MEMBER, 'guest-device');
const WIRE = providerShareHostPeer(SHARE, HOST);
const refused = /PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|shared provider (access|connection) changed|unavailable on this computer/;

function harness(t: TestContext) {
  const owner = shareOutboundOwner(t, CONTROLLER);
  const access = {
    current: true, epoch: 0, member: MEMBER, stamp: 'link-1' as string | null, ids: [] as string[],
    preSend: 'once' as 'once' | 'skip' | 'repeat' | 'repeat-stale', writeTimes: 1, syncInvalidate: false,
  };
  const state = Object.assign(owner.state, access);
  const listeners = new Set<() => void>();
  const ports: ShareOutboundPorts = {
    current: () => state.current,
    capture(shareId) {
      if (!state.current || shareId !== SHARE) throw new Error('not shared');
      const epoch = state.epoch;
      const member = state.member;
      return {
        shareId, memberId: member, hostDeviceId: HOST, accessEpoch: epoch,
        assertCurrent() { if (state.epoch !== epoch || state.member !== member) throw new Error('stale share'); },
      };
    },
    connectionStamp: wirePeer => wirePeer === WIRE ? state.stamp : null,
    send(wirePeer, args, options) {
      assert.equal(wirePeer, WIRE);
      const preSend = state.preSend === 'once' ? options.preSend
        : state.preSend === 'skip' ? () => {}
          : () => {
            options.preSend();
            if (state.preSend === 'repeat-stale') state.epoch++;
            options.preSend();
          };
      const onRequestWritten = () => { for (let i = 0; i < state.writeTimes; i++) options.onRequestWritten(); };
      return owner.send(args, { ...options, preSend, onRequestWritten });
    },
    onInvalidated(listener) {
      listeners.add(listener);
      if (state.syncInvalidate) {
        state.epoch++;
        listener();
      }
      return () => { listeners.delete(listener); };
    },
    newId: () => state.ids.shift() ?? randomUUID(),
  };
  const outbound = createProviderShareGuestOutboundCore(ports);
  t.after(() => outbound.dispose());
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    outbound, state, seen: owner.seen, input: (sessionId?: string) => owner.input(SHARE, sessionId),
    count: owner.count, notify, listeners,
  };
}

test('start, continue and stop a shared conversation on the real owner host', async t => {
  const h = harness(t);
  const run = await h.outbound.start(h.input());
  assert.equal(run.shareId, SHARE);
  assert.equal(h.state.starts, 1);
  assert.equal(h.count('open'), 1);
  assert.equal(h.outbound.running('guest-session'), true);

  await h.outbound.send('guest-session', [{ type: 'user', content: 'hello owner' }], { runId: run.runId });
  await until(() => h.state.sends.length === 1, 'owner send');
  assert.equal(h.count('call', 'send'), 1);

  h.state.emit!({ type: 'text', source: 'claude-code', data: { text: 'reply' } } as AgentEvent);
  await until(() => h.seen.events.length > 0, 'stream event');

  assert.equal(await h.outbound.stop('guest-session'), 'stopped');
  await until(() => h.state.aborts === 1, 'owner abort');
  assert.equal(h.count('call', 'abort'), 1);
  await h.outbound.close('guest-session');
  assert.equal(h.count('close'), 1);
  assert.equal(h.outbound.running('guest-session'), false);
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'late' }]), /no longer running/);
  assert.equal(h.count('call', 'send'), 1);
});

test('revocation, owner hold and a new connection generation each stop the next write', async t => {
  for (const change of ['revoke', 'hold', 'member', 'connection'] as const) {
    await t.test(change, async t => {
      const h = harness(t);
      await h.outbound.start(h.input());
      const sends = h.count('call', 'send');
      if (change === 'revoke') h.state.epoch++;
      if (change === 'hold') h.state.current = false;
      if (change === 'member') h.state.member = 'member-b';
      if (change === 'connection') h.state.stamp = 'link-2';
      await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'after change' }]), refused);
      assert.equal(h.count('call', 'send'), sends);
      assert.equal(h.state.sends.length, 0);
      assert.equal(h.outbound.running('guest-session'), false);
      assert.deepEqual(h.seen.closed, ['share-access-changed']);
      await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'again' }]), /no longer running/);
    });
  }
});

test('an invalidation signal closes the conversation before any later poll or event is delivered', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  h.state.epoch++;
  h.notify();
  assert.equal(h.outbound.running('guest-session'), false);
  assert.deepEqual(h.seen.closed, ['share-access-changed']);
  const events = h.seen.events.length;
  const writes = h.state.writes.length;
  h.state.emit!({ type: 'text', source: 'claude-code', data: { text: 'late' } } as AgentEvent);
  for (let i = 0; i < 50; i++) await nextTurn();
  assert.equal(h.seen.events.length, events);
  assert.equal(h.state.writes.length, writes);
  assert.equal(h.listeners.size, 0);
});

test('a reply that returns after the share changed is treated as stale', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  h.state.beforeReply = async request => { if (request.method === 'send') h.state.epoch++; };
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'raced' }]), refused);
  assert.equal(h.count('call', 'send'), 1);
  assert.equal(h.outbound.running('guest-session'), false);
  assert.deepEqual(h.seen.closed, ['share-access-changed']);
});

test('a shared message that was written but never answered is known to be lost, a refused or unwritten one is not', async t => {
  const failure = async (h: ReturnType<typeof harness>) => h.outbound.send('guest-session', [{ type: 'user', content: 'raced' }])
    .then(() => assert.fail('the send should fail'), (error: unknown) => error);
  for (const change of ['revoke', 'connection', 'link-lost', 'refused', 'unwritten'] as const) {
    await t.test(change, async t => {
      const h = harness(t);
      await h.outbound.start(h.input());
      const act = async (request: { method?: string }) => {
        if (request.method !== 'send') return;
        if (change === 'revoke') { h.state.epoch++; h.notify(); }
        if (change === 'connection') h.state.stamp = 'link-2';
        if (change === 'link-lost') throw new Error('relay connection lost');
        if (change === 'unwritten') throw new Error('relay connection lost');
      };
      if (change === 'unwritten') h.state.beforeWrite = act;
      else h.state.beforeReply = act;
      if (change === 'refused') h.state.grant = false;
      const error = await failure(h);
      assert.equal(error instanceof RemoteAgentRemoteError, false);
      assert.equal(isLostRemoteSend(error), change !== 'refused' && change !== 'unwritten');
      assert.equal(h.count('call', 'send'), change === 'unwritten' ? 0 : 1);
    });
  }
});

test('a stale open reply never becomes a running conversation', async t => {
  const h = harness(t);
  h.state.beforeReply = async request => { if (request.op === 'open') h.state.stamp = 'link-2'; };
  await assert.rejects(h.outbound.start(h.input()), refused);
  assert.equal(h.count('open'), 1);
  assert.equal(h.outbound.running('guest-session'), false);
  h.state.beforeReply = async () => {};
  await until(() => h.state.starts === 1, 'stale owner start');
  h.state.stamp = 'link-3';
  const run = await h.outbound.start(h.input());
  assert.ok(run.generation > 1);
  assert.equal(h.count('open'), 2);
});

test('stop before the open is written cancels it without contacting the owner', async t => {
  const h = harness(t);
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  h.state.beforeWrite = async request => {
    if (request.op !== 'open') return;
    reached.resolve();
    await gate.promise;
  };
  const started = h.outbound.start(h.input());
  await reached.promise;
  assert.equal(await h.outbound.stop('guest-session'), 'cancelled');
  gate.resolve();
  await assert.rejects(started, { name: 'AbortError' });
  assert.equal(h.count('open'), 0);
  assert.equal(h.state.starts, 0);
  assert.equal(h.outbound.running('guest-session'), false);
});

test('stop after the open is written sends one abort and closes once the owner answers', async t => {
  const h = harness(t);
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  h.state.beforeReply = async request => {
    if (request.op !== 'open') return;
    reached.resolve();
    await gate.promise;
  };
  const started = h.outbound.start(h.input());
  await reached.promise;
  assert.equal(await h.outbound.stop('guest-session'), 'stopping');
  assert.equal(await h.outbound.stop('guest-session'), 'stopping');
  gate.resolve();
  await assert.rejects(started, { name: 'AbortError' });
  assert.equal(h.count('open'), 1);
  assert.equal(h.count('call', 'abort'), 1);
  assert.equal(h.count('close'), 1);
  assert.equal(h.outbound.running('guest-session'), false);
  assert.deepEqual(h.seen.closed, []);
});

test('stop after access was lost only ends the local conversation', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  const writes = h.state.writes.length;
  h.state.current = false;
  assert.equal(await h.outbound.stop('guest-session'), 'local-only');
  assert.equal(h.state.writes.length, writes);
  assert.equal(h.state.aborts, 0);
  assert.equal(await h.outbound.stop('guest-session'), 'not-running');
});

test('a request id that was already written is refused instead of replayed', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  const callId = randomUUID();
  h.state.ids.push(callId, randomUUID(), callId, randomUUID());
  await h.outbound.send('guest-session', [{ type: 'user', content: 'first' }]);
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'replayed' }]),
    /PROVIDER_SHARE_OUTBOUND_REPLAY_REFUSED|already sent/);
  assert.equal(h.state.writes.filter(w => w.callId === callId).length, 1);
  await until(() => h.state.sends.length === 1, 'first send');
  for (let i = 0; i < 20; i++) await nextTurn();
  assert.equal(h.state.sends.length, 1);
});

test('a request refused before writing stays retryable under a fresh id', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  let fail = true;
  h.state.beforeWrite = async request => {
    if (request.method === 'send' && fail) {
      fail = false;
      throw Object.assign(new Error('[NOT_CONNECTED] link busy before write'), { code: 'NOT_CONNECTED' });
    }
  };
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'first' }]));
  assert.equal(h.count('call', 'send'), 0);
  await h.outbound.send('guest-session', [{ type: 'user', content: 'second' }]);
  await until(() => h.state.sends.length === 1, 'second send');
});

test('a second start for a running session is refused and the owner is not reopened', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  await assert.rejects(h.outbound.start(h.input()), /already running/);
  assert.equal(h.count('open'), 1);
});

test('the owner refusing the guest ends the conversation without retrying the open', async t => {
  const h = harness(t);
  h.state.grant = false;
  await assert.rejects(h.outbound.start(h.input()));
  assert.equal(h.count('open'), 1);
  assert.equal(h.state.starts, 0);
  assert.equal(h.outbound.running('guest-session'), false);
});

test('a send during the stop that follows a stopped start is refused and never reaches the owner', async t => {
  const h = harness(t);
  const openReply = Promise.withResolvers<void>();
  const openReached = Promise.withResolvers<void>();
  const abortWrite = Promise.withResolvers<void>();
  const abortReached = Promise.withResolvers<void>();
  h.state.beforeReply = async request => {
    if (request.op !== 'open') return;
    openReached.resolve();
    await openReply.promise;
  };
  h.state.beforeWrite = async request => {
    if (request.method !== 'abort') return;
    abortReached.resolve();
    await abortWrite.promise;
  };
  const started = h.outbound.start(h.input());
  await openReached.promise;
  assert.equal(await h.outbound.stop('guest-session'), 'stopping');
  openReply.resolve();
  await abortReached.promise;
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'during teardown' }]), /no longer running/);
  abortWrite.resolve();
  await assert.rejects(started, { name: 'AbortError' });
  for (let i = 0; i < 20; i++) await nextTurn();
  assert.equal(h.count('call', 'send'), 0);
  assert.equal(h.state.sends.length, 0);
});

test('after dispose start and send are refused without opening a new connection', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  h.outbound.dispose();
  const writes = h.state.writes.length;
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'late' }]), /no longer running|disposed/);
  await assert.rejects(h.outbound.start(h.input('next-session')), /disposed/);
  assert.equal(h.outbound.connectionGeneration(SHARE), null);
  assert.equal(h.state.writes.length, writes);
  assert.equal(h.listeners.size, 0);
});

test('a link port that writes without preSend, or writes one request twice, fails instead of returning success', async t => {
  for (const mode of ['skip', 'written twice'] as const) {
    await t.test(mode, async t => {
      const h = harness(t);
      await h.outbound.start(h.input());
      if (mode === 'skip') h.state.preSend = 'skip';
      else h.state.writeTimes = 2;
      await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: mode }]),
        /PROVIDER_SHARE_OUTBOUND_LINK_CONTRACT|preSend|more than once/);
      assert.equal(h.outbound.running('guest-session'), false);
    });
  }
});

test('preSend repeated as a guard for one request, as the device link client does, writes it once', async t => {
  const h = harness(t);
  h.state.preSend = 'repeat';
  await h.outbound.start(h.input());
  await h.outbound.send('guest-session', [{ type: 'user', content: 'guarded twice' }]);
  await until(() => h.state.sends.length === 1, 'owner send');
  assert.equal(h.count('open'), 1);
  assert.equal(h.count('call', 'send'), 1);
});

test('a repeated preSend still refuses the write when access changed between the two checks', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  const sends = h.count('call', 'send');
  h.state.preSend = 'repeat-stale';
  await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: 'stale guard' }]), refused);
  assert.equal(h.count('call', 'send'), sends);
  assert.equal(h.state.sends.length, 0);
  assert.equal(h.outbound.running('guest-session'), false);
});

test('an invalidation delivered synchronously while subscribing leaves no subscription or dead connection', async t => {
  const h = harness(t);
  h.state.syncInvalidate = true;
  await assert.rejects(h.outbound.start(h.input()), refused);
  assert.equal(h.listeners.size, 0);
  assert.equal(h.outbound.connectionGeneration(SHARE), null);
  assert.equal(h.count('open'), 0);
  h.state.syncInvalidate = false;
  await h.outbound.start(h.input());
  assert.equal(h.count('open'), 1);
});

test('a send admitted before a running stop is not written after the abort, and the next turn still sends', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  h.state.beforeWrite = async request => {
    if (request.op !== 'call' || request.method !== 'send') return;
    reached.resolve();
    await gate.promise;
  };
  const pending = h.outbound.send('guest-session', [{ type: 'user', content: 'admitted before stop' }]);
  await reached.promise;
  assert.equal(await h.outbound.stop('guest-session'), 'stopped');
  assert.equal(h.count('call', 'abort'), 1);
  gate.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(h.count('call', 'send'), 0);
  assert.equal(h.state.sends.length, 0);
  h.state.beforeWrite = async () => {};
  await h.outbound.send('guest-session', [{ type: 'user', content: 'next turn' }]);
  await until(() => h.state.sends.length === 1, 'next turn send');
  assert.equal(h.outbound.running('guest-session'), true);
});

test('stop after the open is written still closes the owner run when the abort fails', async t => {
  const h = harness(t);
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  h.state.beforeReply = async request => {
    if (request.op === 'call' && request.method === 'abort') throw new Error('link reset after abort');
    if (request.op !== 'open') return;
    reached.resolve();
    await gate.promise;
  };
  const started = h.outbound.start(h.input());
  await reached.promise;
  assert.equal(await h.outbound.stop('guest-session'), 'stopping');
  gate.resolve();
  await assert.rejects(started, { name: 'AbortError' });
  assert.equal(h.count('call', 'abort'), 1);
  assert.equal(h.count('close'), 1);
  assert.equal(h.outbound.running('guest-session'), false);
});

test('a link that breaks the write contract and then rejects still ends the conversation', async t => {
  for (const mode of ['skip', 'written twice'] as const) {
    await t.test(mode, async t => {
      const h = harness(t);
      await h.outbound.start(h.input());
      if (mode === 'skip') h.state.preSend = 'skip';
      else h.state.writeTimes = 2;
      h.state.beforeReply = async request => {
        if (request.op === 'call' && request.method === 'send') throw new Error('link reset after write');
      };
      await assert.rejects(h.outbound.send('guest-session', [{ type: 'user', content: mode }]),
        /PROVIDER_SHARE_OUTBOUND_LINK_CONTRACT|preSend|more than once/);
      assert.equal(h.outbound.running('guest-session'), false);
    });
  }
});

test('an open and a continue above 64 KiB upload in chunks on the owner path and succeed', async t => {
  const h = harness(t);
  const input = h.input();
  const big = { path: 'notes/big.bin', data: randomBytes(160 * 1024).toString('base64') };
  const run = await h.outbound.start({ ...input, payload: { ...(input.payload as object), projectFiles: [big] } });
  const openChunks = h.count('upload');
  assert.ok(openChunks > 1, String(openChunks));
  await h.outbound.send('guest-session', [{ type: 'user', content: randomBytes(160 * 1024).toString('base64') }], { runId: run.runId });
  await until(() => h.state.sends.length === 1, 'large owner send');
  assert.ok(h.count('upload') > openChunks + 1);
});

test('acquireTransport is mutually exclusive with start, locks old invoke/poller on release, and cleans up on dispose', async t => {
  const h = harness(t);
  const transport = h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' });
  assert.equal(h.outbound.active('guest-session'), true);
  assert.equal(transport.alive(), true);
  await assert.rejects(h.outbound.start(h.input()), /already running/);
  assert.throws(() => h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' }), /already running/);

  const caps = await transport.invoke([{ op: 'caps' }]);
  assert.ok(caps && typeof caps === 'object');

  const blocked = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  h.state.beforeWrite = async request => {
    if (request.op !== 'call') return;
    reached.resolve();
    await blocked.promise;
  };
  const pendingSend = transport.invoke([{ op: 'call', runId: 'r1', callId: 'c1', method: 'send', payload: { json: [] } }]);
  await reached.promise;
  transport.release();
  assert.equal(h.outbound.active('guest-session'), false);
  assert.equal(transport.alive(), false);
  assert.equal(transport.signal.aborted, true);
  blocked.resolve();
  await assert.rejects(pendingSend);
  assert.equal(h.count('call', 'send'), 0);

  await assert.rejects(transport.invoke([{ op: 'caps' }]), /PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|released/);
  assert.throws(() => transport.poller.register({
    runId: 'stale-run',
    onData() {},
    onLost() {},
  }), /PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|released/);

  h.state.beforeWrite = async () => {};
  const next = h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' });
  assert.equal(next.generation, transport.generation);
  assert.equal(next.alive(), true);
  const reasons: Error[] = [];
  next.onInvalid(reason => reasons.push(reason));
  h.outbound.dispose('shutdown');
  assert.equal(h.outbound.disposed(), true);
  assert.equal(next.alive(), false);
  assert.equal(next.signal.aborted, true);
  assert.equal(reasons.length, 1);
  assert.throws(() => h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' }), /disposed/);
});

test('start blocks acquireTransport for the same session until closed', async t => {
  const h = harness(t);
  await h.outbound.start(h.input());
  assert.throws(() => h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' }), /already running/);
  await h.outbound.close('guest-session');
  const transport = h.outbound.acquireTransport({ shareId: SHARE, sessionId: 'guest-session' });
  assert.equal(transport.alive(), true);
  transport.release();
});
