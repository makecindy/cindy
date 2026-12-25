import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DeviceLinkClient, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { ShareGuestOutboundSendOptions } from './device-link/shareGuestOutboundLinkCore.ts';
import { OWNER_PEER, shareOutboundLinkHarness, until, wireRequest } from './test-support/share-guest-outbound-link.ts';

function counted() {
  const calls = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options = (signal = new AbortController().signal): ShareGuestOutboundSendOptions => ({
    beforeDispatch() { calls.beforeDispatch++; },
    preSend() { calls.preSend++; },
    cancelBeforeWrite: signal,
    onRequestWritten() { calls.written++; },
  });
  return { calls, options };
}

const ids = new Map<string, string>();
const names = new Map<string, string>();
const id = (label: string) => {
  let value = ids.get(label);
  if (!value) {
    value = randomUUID();
    ids.set(label, value);
    names.set(value, label);
  }
  return value;
};
const name = (row: { request: { callId?: string; op?: string } }) => (row.request.callId ? names.get(row.request.callId) : undefined) ?? row.request.op;
const open = (runId = 'run-1') => [{ op: 'open', runId: id(runId), agentKind: 'claude-code', payload: { json: {} } }];
const call = (callId: string, runId = 'run-1') => [{ op: 'call', runId: id(runId), callId: id(callId), method: 'send', payload: { json: [] } }];

function spyClientPreSend(t: Parameters<typeof shareOutboundLinkHarness>[0]) {
  const seen: number[] = [];
  const original = DeviceLinkClient.prototype.invoke;
  t.mock.method(DeviceLinkClient.prototype, 'invoke', function (this: DeviceLinkClient, ...args: Parameters<DeviceLinkClient['invoke']>) {
    const [, payload, , options] = args;
    if (payload.channel === REMOTE_AGENT_CHANNEL && options?.preSend) {
      const index = seen.push(0) - 1;
      const preSend = options.preSend;
      args[3] = { ...options, preSend: () => { seen[index]!++; preSend(); } };
    }
    return original.apply(this, args);
  });
  return seen;
}

test('opens the share link only for an open and writes each conversation request to the owner exactly once', async t => {
  const clientPreSends = spyClientPreSend(t);
  const h = await shareOutboundLinkHarness(t, async (_controller, request) => ({ echo: request.op, callId: request.callId ?? null }));
  const link = h.host.createShareGuestOutboundLink();
  const c = counted();

  await assert.rejects(link.send(OWNER_PEER, call('early'), c.options()), /link is not open/);
  assert.equal(h.owner.linkOpens.length, 0);
  assert.equal(link.connectionStamp(OWNER_PEER), null);

  assert.deepEqual(await link.send(OWNER_PEER, open(), c.options()), { ok: true, result: { echo: 'open', callId: null } });
  assert.equal(h.owner.linkOpens.length, 1);
  const stamp = link.connectionStamp(OWNER_PEER);
  assert.ok(stamp);
  assert.deepEqual(await link.send(OWNER_PEER, call('c-1'), c.options()), { ok: true, result: { echo: 'call', callId: id('c-1') } });
  assert.deepEqual(await link.send(OWNER_PEER, [{ op: 'poll', runs: [{ runId: id('run-1'), cursor: 0 }], waitMs: 0, maxBytes: 1024 }], c.options()),
    { ok: true, result: { echo: 'poll', callId: null } });
  assert.equal(link.connectionStamp(OWNER_PEER), stamp);
  assert.equal(h.owner.linkOpens.length, 1);
  assert.deepEqual(h.remoteAgentInvokes().map(row => row.request.op), ['open', 'call', 'poll']);
  assert.equal(new Set(h.remoteAgentInvokes().map(row => row.id)).size, 3);
  assert.equal(clientPreSends.length, 3);
  assert.ok(clientPreSends.every(count => count >= 1), `the real client runs the pre-write check: ${clientPreSends.join(',')}`);
  assert.deepEqual(c.calls, { beforeDispatch: 3, preSend: clientPreSends.reduce((sum, count) => sum + count, 0), written: 3 },
    'every pre-write check of the real client reaches the caller preSend');

  await assert.rejects(h.host.invokeRemoteAgent(OWNER_PEER, REMOTE_AGENT_CHANNEL, call('same-account')), /PERMISSION_DENIED|authorization/);
  assert.equal(h.remoteAgentInvokes().length, 3);
});

test('while a reply is pending, owner close, relay reconnect, revocation, hold, account switch and stop all drop the late reply and nothing is resent', async t => {
  const cases: Array<[string, (h: Awaited<ReturnType<typeof shareOutboundLinkHarness>>) => void | Promise<void>, boolean]> = [
    ['owner closes the link', h => h.ownerCloseLink(), true],
    ['relay drops the guest socket', h => h.dropGuestSocket(), true],
    ['share revoked', h => { h.guest.host = null; }, true],
    ['share moved to another owner device', h => { h.guest.host = 'other-pc'; }, true],
    ['hold generation changes', h => { h.guest.holdGeneration = 1; }, false],
    ['business write hold', h => { h.guest.held = true; }, true],
    ['account switch', h => { h.switchAccount(); }, true],
    ['device link stopped', h => h.stopHost(), true],
  ];
  for (const [label, change, refusesNext] of cases) {
    await t.test(label, async st => {
      const h = await shareOutboundLinkHarness(st, async (_controller, request) => ({ echo: request.op }));
      const link = h.host.createShareGuestOutboundLink();
      const c = counted();
      await link.send(OWNER_PEER, open(), c.options());
      h.owner.holdNext = 1;
      const pending = link.send(OWNER_PEER, call('c-held'), c.options());
      void pending.catch(() => undefined);
      await until(() => h.owner.held.length === 1, 'owner holds the call');
      await change(h);
      await h.owner.held[0]!.release();
      await assert.rejects(pending, /PERMISSION_DENIED|PRECONDITION_FAILED|NOT_FOUND|hold/i, label);
      const stamp = link.connectionStamp(OWNER_PEER);
      const next = link.send(OWNER_PEER, call('c-after'), c.options());
      if (refusesNext) {
        await assert.rejects(next);
        if (label === 'share moved to another owner device') assert.ok(stamp, 'a stamp is not authorization: the old owner is still a host of a received share');
        else assert.equal(stamp, null, `${label}: the old connection no longer has a stamp`);
      } else {
        assert.equal((await next).ok, true, label);
      }
      // real-wait: an unsent frame has no event to await, so give a resend time to reach the owner.
      await new Promise(resolve => setTimeout(resolve, 100));
      const seen = h.remoteAgentInvokes().map(name);
      assert.deepEqual(seen, refusesNext ? ['open', 'c-held'] : ['open', 'c-held', 'c-after'], `${label}: the held call is never resent`);
      const writes = refusesNext ? 2 : 3;
      assert.deepEqual({ ...c.calls, preSend: c.calls.preSend >= writes }, { beforeDispatch: writes, preSend: true, written: writes }, label);
    });
  }
});

test('a relay reconnect never carries a written request onto the new connection', async t => {
  const h = await shareOutboundLinkHarness(t, async (_controller, request) => ({ echo: request.op }));
  const link = h.host.createShareGuestOutboundLink();
  const c = counted();
  await link.send(OWNER_PEER, open(), c.options());
  const before = link.connectionStamp(OWNER_PEER);
  h.owner.holdNext = 1;
  const pending = link.send(OWNER_PEER, call('c-1'), c.options());
  void pending.catch(() => undefined);
  await until(() => h.owner.held.length === 1, 'owner holds the call');
  h.dropGuestSocket();
  await assert.rejects(pending, /PERMISSION_DENIED/);
  await until(() => h.host.state().status === 'online' && h.sockets.has('host'), 'guest reconnects');
  // real-wait: an unsent frame has no event to await, so give a post-reconnect resend time to reach the owner.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.notEqual(link.connectionStamp(OWNER_PEER), before);
  assert.deepEqual(h.remoteAgentInvokes().map(name), ['open', 'c-1']);
  await assert.rejects(link.send(OWNER_PEER, call('c-2'), c.options()), /link is not open|PERMISSION_DENIED/);
  assert.equal(h.remoteAgentInvokes().length, 2);
});

test('a written request whose reply is lost with the connection is retracted, not replayed when a new open restores the link', async t => {
  const h = await shareOutboundLinkHarness(t, async (_controller, request) => ({ echo: request.op }));
  const link = h.host.createShareGuestOutboundLink();
  const c = counted();
  await link.send(OWNER_PEER, open(), c.options());
  h.wire.swallow.add(id('c-lost'));
  const pending = link.send(OWNER_PEER, call('c-lost'), c.options());
  void pending.catch(() => undefined);
  await until(() => c.calls.written === 2, 'the call is written to the relay');
  h.dropGuestSocket();
  await assert.rejects(pending, /PERMISSION_DENIED/);
  await until(() => h.host.state().status === 'online' && h.sockets.has('host'), 'guest reconnects');
  h.wire.swallow.clear();
  await link.send(OWNER_PEER, open('run-2'), c.options());
  await link.send(OWNER_PEER, call('c-next', 'run-2'), c.options());
  // real-wait: a retransmitted frame has no guest-side event, so give the restored link time to replay anything still queued.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.deepEqual(h.remoteAgentInvokes().map(name), ['open', 'open', 'c-next']);
  const lostOnWire = h.wire.sent.filter(frame => frame.kind === 'invoke' && wireRequest(frame)?.callId === id('c-lost')).length;
  assert.ok(lostOnWire <= 1, `the lost call was never retransmitted (${lostOnWire} copies on the wire)`);
  assert.ok(c.calls.preSend >= 4);
  assert.equal(c.calls.beforeDispatch, 4);
  assert.equal(c.calls.written, 4);
});

test('a frame lost once on the same connection is retransmitted by the link and accepted, without a second pre-write check or write', async t => {
  const h = await shareOutboundLinkHarness(t, async (_controller, request) => ({ echo: request.op }));
  const link = h.host.createShareGuestOutboundLink();
  const c = counted();
  await link.send(OWNER_PEER, open(), c.options());
  const before = link.connectionStamp(OWNER_PEER);
  h.wire.swallow.add(id('c-again'));
  const preSendsBefore = c.calls.preSend;
  let preSendsAtWrite = -1;
  const reply = await link.send(OWNER_PEER, call('c-again'), { ...c.options(), onRequestWritten() { c.calls.written++; preSendsAtWrite = c.calls.preSend; } });
  assert.deepEqual(reply, { ok: true, result: { echo: 'call' } });
  const copies = h.wire.sent.filter(frame => frame.kind === 'invoke' && wireRequest(frame)?.callId === id('c-again')).length;
  assert.ok(copies >= 2, `the link retransmitted the lost frame (${copies} copies on the wire)`);
  assert.deepEqual(h.remoteAgentInvokes().map(name), ['open', 'c-again']);
  assert.equal(c.calls.written, 2);
  assert.ok(preSendsAtWrite > preSendsBefore);
  assert.equal(c.calls.preSend, preSendsAtWrite, 'the retransmit ran no further pre-write check');
  assert.equal(link.connectionStamp(OWNER_PEER), before);
  assert.deepEqual(await link.send(OWNER_PEER, call('c-after'), c.options()), { ok: true, result: { echo: 'call' } });
});

test('the share conversation send port stays dormant: nothing outside device-link uses it', () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const allowed = new Set([
    'apps/host/src/device-link.ts',
    'apps/host/src/device-link/shareGuestOutboundLinkCore.ts',
    'apps/host/src/device-link/shareGuestOutboundLinkCore.test.ts',
    'apps/host/src/device-link-share-guest-outbound.test.ts',
    'apps/host/src/test-support/share-guest-outbound-link.ts',
    'apps/host/src/assembly/provider-share-guest-outbound-link.test.ts', 'apps/host/src/device-link-share-executor-link.test.ts',
  ]);
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|mjs|js|cjs)$/.test(entry.name)) {
        const relative = path.relative(root, full).split(path.sep).join('/');
        if (allowed.has(relative)) continue;
        if (/createShareGuestOutboundLink|shareGuestOutboundLinkCore/.test(fs.readFileSync(full, 'utf8'))) hits.push(relative);
      }
    }
  };
  for (const dir of ['apps/host/src', 'apps/desktop/src', 'apps/remote-daemon/src', 'packages']) walk(path.join(root, dir));
  assert.deepEqual(hits, []);
});
