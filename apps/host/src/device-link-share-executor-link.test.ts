import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { ShareOutboundSendOptions } from './agent/wave4/providerShareGuestOutboundCore.ts';
import type { ShareExecutorGrant, ShareLinkTarget } from './agent/wave4/providerShareExecutorLinkContract.ts';
import { createHostShareTaskExecutor } from './assembly/provider-share-task-executor.ts';
import {
  EXECUTOR_DEVICE, EXECUTOR_PEER, OWNER_DEVICE, OWNER_PEER, SHARE_ID, shareOutboundLinkHarness, until,
} from './test-support/share-guest-outbound-link.ts';
import { outboundPayload, shareOutboundOwner } from './test-support/share-guest-outbound-owner.ts';

const SESSION = 'guest-session';

function counted() {
  const calls = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options = (signal = new AbortController().signal): ShareOutboundSendOptions => ({
    beforeDispatch() { calls.beforeDispatch++; },
    preSend() { calls.preSend++; },
    cancelBeforeWrite: signal,
    onRequestWritten() { calls.written++; },
  });
  return { calls, options };
}

function accessFor(state: { current: boolean }) {
  return { shareId: SHARE_ID, memberId: 'member-1', hostDeviceId: OWNER_DEVICE, accessEpoch: 1,
    assertCurrent() { if (!state.current) throw new Error('[PERMISSION_DENIED] share access changed'); } };
}

function makeGrant(state: { current: boolean }, overrides: Partial<ShareExecutorGrant> = {}, executorDeviceId = EXECUTOR_DEVICE,
  executorPeer = EXECUTOR_PEER): ShareExecutorGrant {
  return {
    shareId: SHARE_ID, sessionId: SESSION, memberKey: 'member-1', hostDeviceId: OWNER_DEVICE, executorDeviceId, executorPeer,
    generation: randomUUID(), expiresAt: Date.now() + 60_000, phase: 'granted',
    assertCurrent() { if (!state.current) throw new Error('[PERMISSION_DENIED] executor grant ended'); },
    ...overrides,
  };
}

const ownerTarget = (state: { current: boolean }): ShareLinkTarget => ({ role: 'owner', shareId: SHARE_ID, wirePeer: OWNER_PEER, access: accessFor(state) as never });
const executorTarget = (grant: ShareExecutorGrant): ShareLinkTarget => ({ role: 'executor', shareId: SHARE_ID, wirePeer: grant.executorPeer, grant });

const allocated = { deviceId: EXECUTOR_DEVICE, generation: randomUUID(), leaseDurationMs: 60_000 };
function ownerHandler(seen: string[], executorDeviceId = EXECUTOR_DEVICE) {
  return async (_controller: string, request: { op?: string }) => {
    seen.push(request.op ?? '?');
    if (request.op === 'caps') return { directGuestExecution: true };
    if (request.op === 'allocate') return { ...allocated, deviceId: executorDeviceId };
    if (request.op === 'direct-release') return { ok: true };
    if (request.op === 'direct-locate') return (request as { sessionId?: string }).sessionId === SESSION ? { deviceId: executorDeviceId } : null;
    throw new Error('unexpected owner request ' + request.op);
  };
}

const open = (runId: string, payload: unknown = { json: outboundPayload(SESSION) }) => [{ op: 'open', runId, agentKind: 'claude-code', payload }];
const send = (runId: string, text: string) => [{ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: text }] } }];
const abort = (runId: string) => [{ op: 'call', runId, callId: randomUUID(), method: 'abort', payload: { json: [] } }];
const close = (runId: string) => [{ op: 'close', runId, mode: 'close', reason: 'navigation' }];
const allocate = () => [{ op: 'allocate', agentKind: 'claude-code', model: 'claude-opus', sessionId: SESSION }];
const release = () => [{ op: 'direct-release', sessionId: SESSION, generation: allocated.generation }];
const caps = () => [{ op: 'caps' }];
const locate = (sessionId = SESSION) => [{ op: 'direct-locate', sessionId }];

async function started(link: { send(target: ShareLinkTarget, args: unknown[], options: ShareOutboundSendOptions): Promise<unknown> },
  target: ShareLinkTarget, runId: string, runtime: { state: { starts: number } }, c: ReturnType<typeof counted>, starts = 1) {
  const deadline = Date.now() + 5_000;
  while (runtime.state.starts < starts) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the executor to start the run');
    await link.send(target, [{ op: 'poll', runs: [{ runId, cursor: 0 }], waitMs: 50 }], c.options());
  }
}

async function threeEnds(t: TestContext, options: { ownerIsExecutor?: boolean } = {}) {
  const owner: string[] = [];
  const runtime = shareOutboundOwner(t, 'host');
  const handle = (controller: string, request: unknown) => runtime.host.handle(controller, request);
  const h = options.ownerIsExecutor
    ? await shareOutboundLinkHarness(t, async (controller, request) => {
      if (request.op === 'allocate' || request.op === 'direct-release') return ownerHandler(owner, OWNER_DEVICE)(controller, request);
      owner.push(request.op ?? '?');
      return handle(controller, request);
    })
    : await shareOutboundLinkHarness(t, ownerHandler(owner), { executor: handle });
  const link = h.host.createShareExecutorLink();
  const executorPeer = options.ownerIsExecutor ? OWNER_PEER : EXECUTOR_PEER;
  const executorDevice = options.ownerIsExecutor ? OWNER_DEVICE : EXECUTOR_DEVICE;
  const grantFor = (state: { current: boolean }, overrides: Partial<ShareExecutorGrant> = {}) =>
    makeGrant(state, overrides, executorDevice, executorPeer);
  const executorFrames = () => (options.ownerIsExecutor ? h.remoteAgentInvokes() : h.executorInvokes())
    .filter(row => row.request.op !== 'poll' && row.request.op !== 'allocate' && row.request.op !== 'direct-release')
    .map(row => row.request.op === 'call' ? `call:${row.request.method}` : row.request.op);
  return { h, link, owner, runtime, grantFor, executorPeer, executorFrames };
}

async function grantedRun(t: TestContext, options: { ownerIsExecutor?: boolean } = {}) {
  const e = await threeEnds(t, options);
  const access = { current: true };
  const grant = { current: true };
  const c = counted();
  const signal = new AbortController().signal;
  const ownerStamp = await e.link.connect(ownerTarget(access), signal);
  await e.link.send(ownerTarget(access), allocate(), c.options());
  const pins = { owner: ownerStamp, executor: null as string | null };
  const target = executorTarget(e.grantFor(grant, {
    assertCurrent() {
      if (!grant.current) throw new Error('[PERMISSION_DENIED] executor grant ended');
      if (e.link.connectionStamp(OWNER_PEER) !== pins.owner) throw new Error('[PERMISSION_DENIED] owner link changed');
      if (pins.executor !== null && e.link.connectionStamp(e.executorPeer) !== pins.executor) throw new Error('[PERMISSION_DENIED] executor link changed');
    },
  }));
  pins.executor = await e.link.connect(target, signal);
  const runId = randomUUID();
  assert.equal((await e.link.send(target, open(runId), c.options())).ok, true);
  await started(e.link, target, runId, e.runtime, c);
  return { ...e, access, grant, c, target, runId };
}

for (const ownerIsExecutor of [false, true]) {
  const where = ownerIsExecutor ? 'the owner is the executor' : 'another computer executes';
  test(`cold links: connect owner, allocate, connect executor, caps, start, continue, stop, close and release (${where})`, { timeout: 60_000 }, async t => {
    const e = await threeEnds(t, { ownerIsExecutor });
    const access = { current: true };
    const c = counted();
    const signal = new AbortController().signal;
    assert.equal(e.link.connectionStamp(OWNER_PEER), null);
    assert.equal(e.link.connectionStamp(e.executorPeer), null);

    const ownerStamp = await e.link.connect(ownerTarget(access), signal);
    assert.equal(ownerStamp, e.link.connectionStamp(OWNER_PEER));
    assert.ok(ownerStamp);
    const allocation = await e.link.send(ownerTarget(access), allocate(), c.options());
    assert.equal(allocation.ok, true);

    const pendingState = { current: true };
    const pending = executorTarget(e.grantFor(pendingState, { phase: 'pending' }));
    const executorStamp = await e.link.connect(pending, signal);
    assert.ok(executorStamp);
    assert.equal(executorStamp, e.link.connectionStamp(e.executorPeer));
    if (ownerIsExecutor) assert.equal(executorStamp, ownerStamp, 'the same computer gives the same stamp');
    assert.equal((await e.link.send(pending, caps(), c.options())).ok, true);
    const before = e.executorFrames().length;
    const runId = randomUUID();
    await assert.rejects(e.link.send(pending, open(runId), c.options()), /PERMISSION_DENIED/);
    assert.equal(e.executorFrames().length, before, 'a pending grant never writes an open');

    pendingState.current = false;
    const grant = executorTarget(e.grantFor({ current: true }));
    assert.equal((await e.link.send(grant, caps(), c.options())).ok, true);
    assert.equal((await e.link.send(grant, open(runId), c.options())).ok, true);
    await started(e.link, grant, runId, e.runtime, c);
    assert.equal((await e.link.send(grant, send(runId, 'hello'), c.options())).ok, true);
    await until(() => e.runtime.state.sends.length === 1, 'executor received the first message');
    assert.equal((await e.link.send(grant, send(runId, 'and again'), c.options())).ok, true);
    await until(() => e.runtime.state.sends.length === 2, 'executor received the second message');
    assert.equal((await e.link.send(grant, abort(runId), c.options())).ok, true);
    await until(() => e.runtime.state.aborts === 1, 'executor stopped the turn');
    assert.equal((await e.link.send(grant, close(runId), c.options())).ok, true);
    assert.equal((await e.link.send(ownerTarget(access), release(), c.options())).ok, true);

    assert.deepEqual(e.executorFrames(), ['caps', 'caps', 'open', 'call:send', 'call:send', 'call:abort', 'close']);
    assert.deepEqual(e.owner.filter(op => op !== 'poll'), ownerIsExecutor
      ? ['allocate', 'caps', 'caps', 'open', 'call', 'call', 'call', 'close', 'direct-release']
      : ['allocate', 'direct-release']);
    assert.equal(e.h.owner.linkOpens.length, 1);
    if (!ownerIsExecutor) assert.equal(e.h.executor!.linkOpens.length, 1);
    assert.equal(c.calls.written, c.calls.beforeDispatch);
    assert.ok(c.calls.preSend >= c.calls.written);
    await assert.rejects(e.h.host.invokeRemoteAgent(e.executorPeer, REMOTE_AGENT_CHANNEL, caps()), /PERMISSION_DENIED|authorization/);
  });
}

test('a pending grant only sends caps, and a grant naming another computer, share or owner, or no longer current, writes nothing', { timeout: 60_000 }, async t => {
  const e = await threeEnds(t);
  const access = { current: true };
  const c = counted();
  const signal = new AbortController().signal;
  await e.link.connect(ownerTarget(access), signal);
  await e.link.connect(executorTarget(e.grantFor({ current: true })), signal);
  const ownerBefore = e.h.remoteAgentInvokes().length;
  const executorBefore = e.h.executorInvokes().length;
  const refusals: Array<[string, ShareLinkTarget, unknown[]]> = [
    ['pending open', executorTarget(e.grantFor({ current: true }, { phase: 'pending' })), open(randomUUID())],
    ['pending poll', executorTarget(e.grantFor({ current: true }, { phase: 'pending' })), [{ op: 'poll', runs: [{ runId: randomUUID(), cursor: 0 }] }]],
    ['pending upload', executorTarget(e.grantFor({ current: true }, { phase: 'pending' })),
      [{ op: 'upload', uploadId: randomUUID(), index: 0, data: 'AA==' }]],
    ['grant names another computer', { ...executorTarget(e.grantFor({ current: true }, { executorDeviceId: 'third-pc' })) }, caps()],
    ['grant of another share', { role: 'executor', shareId: 'share-2', wirePeer: EXECUTOR_PEER,
      grant: e.grantFor({ current: true }, { shareId: 'share-2' }) }, caps()],
    ['grant from another owner', executorTarget(e.grantFor({ current: true }, { hostDeviceId: 'third-pc' })), caps()],
    ['expired grant', executorTarget(e.grantFor({ current: true }, { assertCurrent() { throw new Error('[PERMISSION_DENIED] executor grant expired'); } })), caps()],
    ['replaced grant', executorTarget(e.grantFor({ current: true }, { assertCurrent() { throw new Error('[PERMISSION_DENIED] executor grant replaced'); } })), caps()],
    ['owner target asked to open a run', ownerTarget(access), open(randomUUID())],
    ['owner target asked to upload', ownerTarget(access), [{ op: 'upload', uploadId: randomUUID(), index: 0, data: 'AA==' }]],
    ['owner target with stale access', ownerTarget({ current: false }), caps()],
    ['granted executor asked for images', executorTarget(e.grantFor({ current: true })), [{ op: 'images', sessionId: SESSION, action: 'list', offset: 0 }]],
    ['granted executor asked to allocate', executorTarget(e.grantFor({ current: true })), allocate()],
  ];
  const targetRefusal = (label: string) => !label.startsWith('pending') && !label.includes(' asked ');
  for (const [label, target, args] of refusals) {
    await assert.rejects(e.link.send(target, args, c.options()), /PERMISSION_DENIED/, label);
    if (targetRefusal(label)) await assert.rejects(e.link.connect(target, signal), /PERMISSION_DENIED/, `${label} (connect)`);
  }
  assert.equal(c.calls.written, 0);
  assert.equal(e.h.remoteAgentInvokes().length, ownerBefore);
  assert.equal(e.h.executorInvokes().length, executorBefore);

  const elapsed = executorTarget(e.grantFor({ current: true }, { expiresAt: Date.now() - 60_000, generation: 'old-generation-on-a-renewed-grant' }));
  assert.equal((await e.link.send(elapsed, caps(), c.options())).ok, true, 'an elapsed expiresAt with a current grant is written');
  assert.equal(e.h.executorInvokes().length, executorBefore + 1);
});

test('only the owner is asked where a task history is, a missing record comes back as null, and a pending or granted executor is refused unwritten', { timeout: 60_000 }, async t => {
  const e = await threeEnds(t);
  const access = { current: true };
  const c = counted();
  const signal = new AbortController().signal;
  await e.link.connect(ownerTarget(access), signal);
  assert.deepEqual(await e.link.send(ownerTarget(access), locate(), c.options()), { ok: true, result: { deviceId: EXECUTOR_DEVICE } });
  assert.deepEqual(await e.link.send(ownerTarget(access), locate('never-shared'), c.options()), { ok: true, result: null });
  assert.deepEqual(e.owner, ['direct-locate', 'direct-locate']);
  for (const phase of ['pending', 'granted'] as const) {
    const target = executorTarget(e.grantFor({ current: true }, { phase }));
    await e.link.connect(target, signal);
    const written = c.calls.written;
    await assert.rejects(e.link.send(target, locate(), c.options()), /PERMISSION_DENIED/, phase);
    assert.deepEqual([c.calls.written, e.executorFrames()], [written, []], phase);
  }
  access.current = false;
  await assert.rejects(e.link.send(ownerTarget(access), locate(), c.options()), /PERMISSION_DENIED/);
  assert.equal(e.owner.length, 2);
});

test('while an executor request is in flight, a change drops the late reply and nothing is resent after recovery', { timeout: 240_000 }, async t => {
  type Run = Awaited<ReturnType<typeof grantedRun>>;
  const changes: Record<string, (r: Run) => Promise<void> | void> = {
    'the owner revokes the share link': async r => { r.h.ownerCloseLink('revoked'); await until(() => r.link.connectionStamp(OWNER_PEER) === null, 'owner link closed'); },
    'the executor grant ends': r => { r.grant.current = false; },
    'the share leaves the received list': r => { r.h.guest.host = null; },
    'the account changes': r => { r.h.switchAccount(); },
    'the profile is held': r => { r.h.guest.held = true; },
    'the hold generation changes': r => { r.h.guest.holdGeneration++; },
    'the relay drops and the guest reconnects': async r => {
      r.h.dropGuestSocket();
      await until(() => r.h.host.state().status !== 'online', 'guest offline');
      await until(() => r.h.host.state().status === 'online' && r.h.sockets.has('host'), 'guest back online');
    },
    'the executor drops its relay connection and reconnects': async r => {
      const lost: Array<string | null> = [];
      const off = r.link.onPeerClosed(peer => lost.push(peer));
      r.h.dropExecutorSocket();
      await until(() => !r.h.sockets.has(EXECUTOR_PEER), 'executor offline');
      await r.link.send(r.target, [{ op: 'poll', runs: [{ runId: r.runId, cursor: 0 }], waitMs: 0 }], r.c.options()).catch(() => undefined);
      await until(() => lost.includes(EXECUTOR_PEER), 'the relay reports the executor offline');
      off();
      await until(() => r.h.sockets.has(EXECUTOR_PEER), 'executor back online');
    },
    'the executor closes its link': async r => { r.h.executorCloseLink('user'); await until(() => r.link.connectionStamp(EXECUTOR_PEER) === null, 'executor link closed'); },
  };
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async t => {
      const r = await grantedRun(t);
      const closed: Array<string | null> = [];
      const off = r.link.onPeerClosed(peer => closed.push(peer));
      t.after(off);
      r.h.executor!.holdNext = 1;
      const pending = r.link.send(r.target, send(r.runId, 'raced'), r.c.options());
      void pending.catch(() => undefined);
      await until(() => r.h.executor!.held.length === 1, 'executor holds the send');
      await change(r);
      await r.h.executor!.held.shift()!.release();
      await assert.rejects(pending, /PERMISSION_DENIED|PRECONDITION_FAILED|changed|closed|lost|stopped|ended|held|hold/i);
      const total = r.h.executorInvokes().length;
      await assert.rejects(r.link.send(r.target, send(r.runId, 'after'), r.c.options()));
      // real-wait: a request that is never written has no event to await, so give a resend time to reach the executor.
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(r.h.executorInvokes().length, total, `${label}: nothing more reaches the executor`);
      assert.deepEqual(r.executorFrames(), ['open', 'call:send'], `${label}: the raced send was written once`);
      assert.equal(r.runtime.state.sends.length, 1);
    });
  }
});

test('the executor link going away while a request is in flight drops the late reply and tells peer-closed listeners', { timeout: 60_000 }, async t => {
  const r = await grantedRun(t);
  const closed: Array<string | null> = [];
  t.after(r.link.onPeerClosed(peer => closed.push(peer)));
  r.h.executor!.holdNext = 1;
  const pending = r.link.send(r.target, send(r.runId, 'raced'), r.c.options());
  void pending.catch(() => undefined);
  await until(() => r.h.executor!.held.length === 1, 'executor holds the send');
  r.h.executorCloseLink('user');
  await until(() => closed.includes(EXECUTOR_PEER), 'executor close reported');
  await r.h.executor!.held.shift()!.release();
  await assert.rejects(pending);
  assert.equal(r.link.connectionStamp(EXECUTOR_PEER), null);
  const signal = new AbortController().signal;
  await assert.rejects(r.link.connect(r.target, signal), /executor link changed/, 'the old grant ends with the old executor link');
  const renewed = executorTarget(r.grantFor({ current: true }));
  const restamp = await r.link.connect(renewed, signal);
  assert.ok(restamp);
  // real-wait: a retracted request has no event to await, so give the restored link time to replay anything still queued.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.deepEqual(r.executorFrames(), ['open', 'call:send']);
  assert.equal((await r.link.send(renewed, send(r.runId, 'next'), r.c.options())).ok, true);
  assert.deepEqual(r.executorFrames(), ['open', 'call:send', 'call:send']);
});

test('the owner closing its share link ends an executor request at once, before the executor answers', { timeout: 60_000 }, async t => {
  const r = await grantedRun(t);
  r.h.executor!.holdNext = 1;
  const pending = r.link.send(r.target, send(r.runId, 'raced'), r.c.options());
  void pending.catch(() => undefined);
  await until(() => r.h.executor!.held.length === 1, 'executor holds the send');
  r.h.ownerCloseLink('revoked');
  await assert.rejects(pending, /closed|changed|PERMISSION_DENIED/);
  assert.equal(r.h.executor!.held.length, 1, 'the request ended without waiting for the executor reply');
  await r.h.executor!.held.shift()!.release();
});

test('the executor link never opens a link by itself: a send before connect is refused unwritten', { timeout: 60_000 }, async t => {
  const e = await threeEnds(t);
  const access = { current: true };
  const c = counted();
  await assert.rejects(e.link.send(ownerTarget(access), allocate(), c.options()), /link is not open/);
  await assert.rejects(e.link.send(executorTarget(e.grantFor({ current: true })), caps(), c.options()), /link is not open/);
  assert.equal(e.h.owner.linkOpens.length, 0);
  assert.equal(e.h.executor!.linkOpens.length, 0);
  assert.equal(c.calls.written, 0);
});

test('an allocate written but whose reply is lost fails and is never resent', { timeout: 60_000 }, async t => {
  const e = await threeEnds(t);
  const access = { current: true };
  const c = counted();
  await e.link.connect(ownerTarget(access), new AbortController().signal);
  e.h.owner.holdNext = 1;
  const pending = e.link.send(ownerTarget(access), allocate(), c.options());
  void pending.catch(() => undefined);
  await until(() => e.h.owner.held.length === 1, 'owner holds the allocate');
  e.h.dropGuestSocket();
  await assert.rejects(pending);
  await until(() => e.h.host.state().status === 'online' && e.h.sockets.has('host'), 'guest back online');
  await e.h.owner.held.shift()!.release();
  await e.link.connect(ownerTarget(access), new AbortController().signal);
  // real-wait: a lost allocate has no event to await, so give the restored link time to replay it if it were still queued.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.deepEqual(e.owner, ['allocate']);
  assert.equal(c.calls.written, 1);
});

test('an open larger than 64 KiB is uploaded in chunks and accepted; revoking mid-upload stops the remaining chunks', { timeout: 60_000 }, async t => {
  const r = await grantedRun(t);
  const big = { ...outboundPayload(SESSION), padding: randomBytes(200_000).toString('base64') };
  const gz = gzipSync(Buffer.from(JSON.stringify(big), 'utf8'));
  assert.ok(gz.length > 64 * 1024);
  const chunkBytes = 64 * 1024;
  const chunks = Math.ceil(gz.length / chunkBytes);
  const upload = (uploadId: string, index: number) => [{ op: 'upload', uploadId, index, data: gz.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64') }];
  const uploadId = randomUUID();
  for (let index = 0; index < chunks; index++) assert.equal((await r.link.send(r.target, upload(uploadId, index), r.c.options())).ok, true);
  const runId = randomUUID();
  assert.equal((await r.link.send(r.target, open(runId, { uploadId, chunks, bytes: gz.length }), r.c.options())).ok, true);
  await started(r.link, r.target, runId, r.runtime, r.c, 2);
  assert.equal(r.runtime.state.starts, 2);

  const second = randomUUID();
  assert.equal((await r.link.send(r.target, upload(second, 0), r.c.options())).ok, true);
  const before = r.h.executorInvokes().length;
  r.grant.current = false;
  await assert.rejects(r.link.send(r.target, upload(second, 1), r.c.options()), /PERMISSION_DENIED/);
  await assert.rejects(r.link.send(r.target, open(randomUUID(), { uploadId: second, chunks, bytes: gz.length }), r.c.options()), /PERMISSION_DENIED/);
  assert.equal(r.h.executorInvokes().length, before, 'no chunk or open is written after the grant ends');
  assert.equal(r.runtime.state.starts, 2);
});

test('connection stamps: an executor of a received share gets a stamp; other shares, guests and lost links get none', { timeout: 60_000 }, async t => {
  const r = await grantedRun(t);
  assert.ok(r.link.connectionStamp(EXECUTOR_PEER));
  assert.ok(r.link.connectionStamp(OWNER_PEER));
  assert.notEqual(r.link.connectionStamp(EXECUTOR_PEER), r.link.connectionStamp(OWNER_PEER));
  assert.equal(r.link.connectionStamp('exec-pc'), null);
  assert.equal(r.link.connectionStamp(EXECUTOR_PEER.replace(SHARE_ID, 'share-2')), null);
  r.h.guest.held = true;
  assert.equal(r.link.connectionStamp(EXECUTOR_PEER), null);
  r.h.guest.held = false;
  r.h.guest.host = null;
  assert.equal(r.link.connectionStamp(EXECUTOR_PEER), null);
  assert.equal(r.link.connectionStamp(OWNER_PEER), null);
});

test('a wrong-region share never uses the same-region executor link, and a region scope change voids an in-flight run', { timeout: 60_000 }, async t => {
  const e = await threeEnds(t);
  const signal = new AbortController().signal;
  const access = { current: true };
  const grantState = { current: true };
  const pendingGrant = e.grantFor(grantState, { phase: 'pending' });
  const grantedGrant = e.grantFor(grantState, { phase: 'granted' });
  const c = counted();

  e.h.guest.shareRegion = 'cn';
  assert.equal(e.link.connectionStamp(OWNER_PEER), null);
  assert.equal(e.link.connectionStamp(EXECUTOR_PEER), null);
  await assert.rejects(e.link.connect(ownerTarget(access), signal), /PERMISSION_DENIED/);
  await assert.rejects(e.link.connect(executorTarget(pendingGrant), signal), /PERMISSION_DENIED/);
  await assert.rejects(e.link.connect(executorTarget(grantedGrant), signal), /PERMISSION_DENIED/);
  await assert.rejects(e.link.send(ownerTarget(access), allocate(), c.options()), /PERMISSION_DENIED/);
  await assert.rejects(e.link.send(executorTarget(pendingGrant), caps(), c.options()), /PERMISSION_DENIED/);
  await assert.rejects(e.link.send(executorTarget(grantedGrant), open(randomUUID()), c.options()), /PERMISSION_DENIED/);
  assert.equal(e.h.owner.linkOpens.length, 0);
  assert.equal(e.h.executor!.linkOpens.length, 0);
  assert.equal(e.h.remoteAgentInvokes().length, 0);
  assert.equal(e.h.executorInvokes().length, 0);
  assert.equal(c.calls.written, 0);

  e.h.guest.shareRegion = 'global';
  assert.ok(await e.link.connect(ownerTarget(access), signal));
  const execStamp = await e.link.connect(executorTarget(grantedGrant), signal);
  assert.ok(execStamp);
  const runId = randomUUID();
  assert.equal((await e.link.send(executorTarget(grantedGrant), open(runId), c.options())).ok, true);
  await started(e.link, executorTarget(grantedGrant), runId, e.runtime, c);

  e.h.executor!.holdNext = 1;
  const inFlight = e.link.send(executorTarget(grantedGrant), send(runId, 'raced-region'), c.options());
  void inFlight.catch(() => undefined);
  await until(() => e.h.executor!.held.length === 1, 'executor holds the region-raced send');
  e.h.guest.authRealm = 'cn';
  e.h.guest.shareRegion = 'cn';
  assert.notEqual(e.link.connectionStamp(EXECUTOR_PEER), execStamp);
  await e.h.executor!.held.shift()!.release();
  await assert.rejects(inFlight, /region scope changed|PERMISSION_DENIED/i);

  e.h.guest.shareRegion = 'global';
  assert.equal(e.link.connectionStamp(OWNER_PEER), null);
  assert.equal(e.link.connectionStamp(EXECUTOR_PEER), null);
  const beforeInvokes = e.h.executorInvokes().length;
  await assert.rejects(e.link.send(executorTarget(grantedGrant), send(runId, 'wrong-region-after'), c.options()), /PERMISSION_DENIED/);
  assert.equal(e.h.executorInvokes().length, beforeInvokes);
});

test('the main share task executor drives the same-region executor link and refuses wrong-region shares', { timeout: 60_000 }, async t => {
  let generationCount = 0;
  let lastGeneration = '';
  const ownerOps: string[] = [];
  const releasedGenerations: string[] = [];
  const runtime = shareOutboundOwner(t, 'host');
  const h = await shareOutboundLinkHarness(t, async (_controller, request) => {
    ownerOps.push(request.op ?? '?');
    if (request.op === 'caps') return { version: 1, directGuestExecution: true };
    if (request.op === 'allocate') {
      generationCount++;
      lastGeneration = `0000000${generationCount}-0000-4000-8000-000000000000`;
      return { deviceId: EXECUTOR_DEVICE, generation: lastGeneration, leaseDurationMs: 60_000 };
    }
    if (request.op === 'direct-release') {
      releasedGenerations.push(String((request as { generation?: string }).generation ?? ''));
      return { ok: true };
    }
    throw new Error('unexpected owner op ' + request.op);
  }, {
    executor: async (controller, request) => {
      if (request.op === 'caps') {
        return { version: 1, maxRuns: 4, uploadChunkBytes: 64 * 1024, maxPayloadBytes: 1 << 20, directGuestExecution: true, agents: [{ kind: 'claude-code', available: true }] };
      }
      return runtime.host.handle(controller, request);
    },
  });
  const link = h.host.createShareExecutorLink();
  const closedListeners = new Set<() => void>();
  t.after(link.onPeerClosed(() => { for (const listener of closedListeners) listener(); }));
  const taskExecutor = createHostShareTaskExecutor({
    writable: () => !h.guest.held,
    shareDirectory: () => ({
      captureShareGuestAccess(shareId) {
        if (shareId !== SHARE_ID || h.guest.host !== OWNER_DEVICE) throw new Error('[PERMISSION_DENIED] share unavailable');
        return {
          shareId,
          memberId: 'member-1',
          hostDeviceId: OWNER_DEVICE,
          accessEpoch: 1,
          refusal: 0,
          revocation: { state: 'current' as const, target: ['share-peer', shareId, OWNER_DEVICE] as const, stamp: '["synthetic"]' },
          assertCurrent() {
            if (h.guest.host !== OWNER_DEVICE || h.guest.shareRegion !== h.guest.authRealm) {
              throw new Error('[PERMISSION_DENIED] share changed');
            }
          },
        };
      },
    }),
    link: () => link,
    sameRegion: shareId => shareId === SHARE_ID && h.guest.shareRegion === h.guest.authRealm,
    changes: [listener => { closedListeners.add(listener); return () => { closedListeners.delete(listener); }; }],
  });
  t.after(() => taskExecutor.dispose());

  const targetMeta = Object.freeze({ memberKey: 'share:' + SHARE_ID, providerId: 'anthropic', agentDeviceId: 'share:' + SHARE_ID, shareId: SHARE_ID });
  const task = Object.freeze({ agentKind: 'claude-code' as const, model: 'claude-opus' });
  const signal = new AbortController().signal;

  h.guest.shareRegion = 'cn';
  assert.equal(taskExecutor.reachable(targetMeta), false);
  await assert.rejects(taskExecutor.handoff(SESSION, targetMeta, () => {}, signal, task));
  assert.equal(h.owner.linkOpens.length, 0);
  assert.equal(h.executor!.linkOpens.length, 0);
  assert.equal(h.remoteAgentInvokes().length, 0);
  assert.equal(h.executorInvokes().length, 0);

  h.guest.shareRegion = 'global';
  assert.equal(taskExecutor.reachable(targetMeta), true);
  await taskExecutor.handoff(SESSION, targetMeta, () => {}, signal, task);
  const firstGrant = taskExecutor.authorization(SESSION, targetMeta.memberKey);
  assert.ok(firstGrant);
  assert.equal(firstGrant.executorPeer, EXECUTOR_PEER);
  assert.equal(firstGrant.generation, lastGeneration);
  const c = counted();
  const runId = randomUUID();
  assert.equal((await link.send(executorTarget(firstGrant), open(runId), c.options())).ok, true);
  await started(link, executorTarget(firstGrant), runId, runtime, c);
  assert.equal((await link.send(executorTarget(firstGrant), send(runId, 'via-task-executor'), c.options())).ok, true);
  assert.equal((await link.send(executorTarget(firstGrant), close(runId), c.options())).ok, true);

  h.executorCloseLink('user');
  await until(() => link.connectionStamp(EXECUTOR_PEER) === null, 'executor link closed');
  const beforeOld = h.executorInvokes().length;
  await assert.rejects(link.send(executorTarget(firstGrant), send(runId, 'stale-after-close'), c.options()));
  assert.equal(h.executorInvokes().length, beforeOld);

  await taskExecutor.handoff(SESSION, targetMeta, () => {}, signal, task);
  const secondGrant = taskExecutor.authorization(SESSION, targetMeta.memberKey);
  assert.ok(secondGrant);
  assert.notEqual(secondGrant.generation, firstGrant.generation);
  await assert.rejects(link.send(executorTarget(firstGrant), send(runId, 'replaced-gen'), c.options()));
  assert.equal((await link.send(executorTarget(secondGrant), caps(), c.options())).ok, true);

  await taskExecutor.release(SESSION, targetMeta);
  assert.equal(taskExecutor.authorization(SESSION, targetMeta.memberKey), null);
  const beforeAfterRelease = h.executorInvokes().length;
  await assert.rejects(link.send(executorTarget(secondGrant), caps(), c.options()));
  assert.equal(h.executorInvokes().length, beforeAfterRelease);
  assert.deepEqual(ownerOps, ['allocate', 'direct-release', 'allocate', 'direct-release']);
  assert.deepEqual(releasedGenerations, [firstGrant.generation, secondGrant.generation]);
});

test('with the encrypted network on, only what carries the sharer counts as a lost link: the relay or remote control going away', { timeout: 60_000 }, async t => {
  const h = await shareOutboundLinkHarness(t, ownerHandler([]), { encryptedNetwork: true });
  const lost: Array<string | null> = [];
  t.after(h.host.createShareExecutorLink().onPeerClosed(peer => { lost.push(peer); }));

  h.dropEncryptedNetwork();
  await until(() => h.host.state().status !== 'online', 'the encrypted network is lost');
  await until(() => h.host.state().status === 'online', 'the encrypted network is back');
  assert.equal(lost.length, 0);

  h.dropGuestSocket();
  await until(() => lost.length > 0, 'the relay loss is reported');
  assert.ok(lost.every(peer => peer === null));
  await until(() => h.sockets.has('host'), 'the relay is back');

  lost.length = 0;
  await h.host.setEnabled(false);
  assert.ok(lost.includes(null), 'remote control off takes the relay away');
});

test('the executor link stays dormant: nothing outside device-link and its tests creates it', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const repo = path.resolve(import.meta.dirname, '../../..');
  const roots = ['apps/host/src', 'apps/desktop/src', 'apps/remote-daemon/src', 'packages'].map(root => path.join(repo, root));
  const allowed = new Set([
    'apps/host/src/device-link.ts',
    'apps/host/src/device-link/shareGuestOutboundLinkCore.ts',
    'apps/host/src/device-link/shareGuestOutboundLinkCore.test.ts',
    'apps/host/src/device-link-share-executor-link.test.ts',
    'apps/host/src/agent/wave4/providerShareGuestExecutionCore.ts',
    'apps/host/src/agent/wave4/providerShareGuestExecutionCore.test.ts',
    'apps/host/src/assembly/provider-share-guest-execution.ts',
  ]);
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && /createShareExecutorLink/.test(fs.readFileSync(full, 'utf8'))) {
        hits.push(path.relative(repo, full).split(path.sep).join('/'));
      }
    }
  };
  for (const root of roots) if (fs.existsSync(root)) walk(root);
  assert.deepEqual(hits.filter(file => !allowed.has(file)), []);
});
