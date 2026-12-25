import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer, type InvokeResultPayload } from '@cindy/device-link';
import {
  createShareGuestOutboundLink, createShareLinks, type ShareGuestOutboundInvokeOptions, type ShareGuestOutboundLinkPorts,
  type ShareGuestOutboundSendOptions,
} from './shareGuestOutboundLinkCore.ts';

const PEER = providerShareHostPeer('share-1', 'owner-pc');

function fixture(overrides: Partial<ShareGuestOutboundLinkPorts> = {}) {
  const state = {
    current: true, owner: 'owner-a', regionScope: 'global\0ws://relay.global', hold: 0 as number | undefined, held: false, host: 'owner-pc' as string | null,
    ready: true, recovery: false, explicitlyClosed: false, connection: {} as object, epoch: 1, linkGen: 1, closeEpoch: 0,
    revoked: false, opens: [] as string[],
    preSendCalls: 3,
    writes: [] as unknown[][],
    pending: [] as Array<{ resolve(reply: InvokeResultPayload): void; reject(error: unknown): void; options: ShareGuestOutboundInvokeOptions }>,
    autoReply: true as boolean,
  };
  const listeners = {
    access: new Set<(scope: 'all' | { deviceId: string }) => void>(),
    closed: new Set<(peer: string) => void>(),
    lost: new Set<(peer: string | null) => void>(),
    stop: new Set<() => void>(),
  };
  const add = <T>(set: Set<T>, listener: T) => { set.add(listener); return () => { set.delete(listener); }; };
  const ports: ShareGuestOutboundLinkPorts = {
    current: () => state.current,
    canRegister: () => true,
    ownerScopeKey: () => state.owner,
    readRegionScope: () => state.regionScope,
    profileHoldGeneration: () => state.hold,
    assertWritable: () => { if (state.held) throw new Error('[PROFILE_HOLD] held'); },
    receivedShareHost: shareId => (shareId === 'share-1' ? state.host : null),
    isLinkReady: () => state.ready,
    needsLinkRecovery: () => state.recovery,
    isOutboundExplicitlyClosed: () => state.explicitlyClosed,
    connectionIdentity: () => ({ connection: state.connection, connectionEpoch: state.epoch, peerLinkGeneration: state.linkGen, closeEpoch: state.closeEpoch }),
    captureShareRevocation: () => ({ stamp: 's', assertCurrent: () => { if (state.revoked) throw new Error('[PERMISSION_DENIED] revoked'); } }),
    openLink: async (peer, preSend) => { state.opens.push(peer); preSend(); state.ready = true; },
    invoke: async (_peer, args, options) => {
      options.cancelBeforeWrite.throwIfAborted();
      for (let i = 0; i < state.preSendCalls; i++) options.preSend();
      options.beforeDispatch();
      state.writes.push(args);
      options.onRequestWritten();
      if (state.autoReply) return { ok: true, result: { echo: (args[0] as { op: string }).op } };
      return new Promise<InvokeResultPayload>((resolve, reject) => { state.pending.push({ resolve, reject, options }); });
    },
    onAccessChanged: listener => add(listeners.access, listener as never),
    onSharePeerClosed: listener => add(listeners.closed, listener),
    onLinkLost: listener => add(listeners.lost, listener),
    registerStop: listener => add(listeners.stop, listener),
    ...overrides,
  };
  const link = createShareGuestOutboundLink(ports);
  const calls = { beforeDispatch: 0, preSend: 0, written: 0, order: [] as string[] };
  const guards = (extra: Partial<ShareGuestOutboundSendOptions> = {}): ShareGuestOutboundSendOptions => ({
    beforeDispatch() { calls.beforeDispatch++; calls.order.push('beforeDispatch'); },
    preSend() { calls.preSend++; calls.order.push('preSend'); },
    cancelBeforeWrite: new AbortController().signal,
    onRequestWritten() { calls.written++; calls.order.push('written'); },
    ...extra,
  });
  return { state, listeners, link, calls, guards, ports };
}

const RUN = randomUUID();
const open = [{ op: 'open', runId: RUN, agentKind: 'claude-code', payload: { json: {} } }];
const poll = [{ op: 'poll', runs: [{ runId: RUN, cursor: 0 }], waitMs: 0, maxBytes: 1 }];
const call = [{ op: 'call', runId: RUN, callId: randomUUID(), method: 'send', payload: { json: [] } }];
const upload = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('chunk').toString('base64') }];

test('accepts only the current received share owner on the remote conversation run requests', async () => {
  const f = fixture();
  for (const [peer, args] of [
    ['owner-pc', open],
    [providerShareGuestPeer('share-1', 'member-1', 'owner-pc'), open],
    [providerShareHostPeer('share-2', 'owner-pc'), open],
    [providerShareHostPeer('share-1', 'other-pc'), open],
    [PEER, [{ op: 'caps' }]],
    [PEER, [{ op: 'allocate', agentKind: 'claude-code', model: 'm', sessionId: 's' }]],
    [PEER, [{ op: 'images', sessionId: 's', action: 'list', offset: 0 }]],
    [PEER, [{ op: 'upload', uploadId: 'not-a-uuid', index: 0, data: 'AA==' }]],
    [PEER, [{ op: 'fork', runId: RUN }]],
    [PEER, [{ op: 'call', callId: 'c' }]],
    [PEER, [{ op: 'open', runId: 'run-1', agentKind: 'claude-code', payload: { json: {} } }]],
    [PEER, [{ op: 'poll' }]],
    [PEER, [open[0], open[0]]],
    [PEER, ['open']],
  ] as Array<[string, unknown[]]>) {
    await assert.rejects(f.link.send(peer, args, f.guards()), /PERMISSION_DENIED/);
  }
  f.state.host = null;
  await assert.rejects(f.link.send(PEER, open, f.guards()), /PERMISSION_DENIED/);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.calls.preSend + f.calls.beforeDispatch, 0);
  for (const args of [open, poll, call, upload,
    [{ op: 'push', runId: RUN, seq: 0, frames: [{ connId: 'c1', kind: 'message', data: 'x' }] }],
    [{ op: 'reply', runId: RUN, requestId: randomUUID(), payload: { json: null } }],
    [{ op: 'close', runId: RUN, mode: 'close', reason: 'navigation' }]]) {
    f.state.host = 'owner-pc';
    assert.equal((await f.link.send(PEER, args, f.guards())).ok, true);
  }
  assert.equal(f.state.writes.length, 7);
});

test('hands every pre-write recheck to the caller preSend, one beforeDispatch per request, all before the write', async () => {
  const f = fixture();
  const reply = await f.link.send(PEER, call, f.guards());
  assert.deepEqual(reply, { ok: true, result: { echo: 'call' } });
  assert.deepEqual(f.calls.order, ['beforeDispatch', 'preSend', 'preSend', 'preSend', 'written']);
  f.state.autoReply = false;
  const pending = f.link.send(PEER, call, f.guards());
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => f.state.pending[0]!.options.preSend(), /already written/);
  f.state.pending[0]!.resolve({ ok: true, result: 'second' });
  assert.deepEqual(await pending, { ok: true, result: 'second' });
  assert.equal(f.calls.preSend, 6);
  assert.equal(f.calls.beforeDispatch, 2);
  assert.equal(f.calls.written, 2);
});

test('a caller preSend that passes once and refuses on a later pre-write recheck stops the write', async () => {
  const f = fixture();
  let calls = 0;
  let authorized = true;
  const guards = f.guards({ preSend() { calls++; if (!authorized) throw new Error('[PERMISSION_DENIED] caller access changed'); authorized = false; } });
  await assert.rejects(f.link.send(PEER, call, guards), /caller access changed/);
  assert.equal(calls, 2);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.calls.written, 0);
});

test('a refused caller preSend is never retried on a later client recheck and nothing is written', async () => {
  const f = fixture();
  let calls = 0;
  await assert.rejects(f.link.send(PEER, call, f.guards({ preSend() { calls++; throw new Error('[REPLAY] refused'); } })), /REPLAY/);
  assert.equal(calls, 1);
  assert.equal(f.state.writes.length, 0);
  const retried = fixture({
    invoke: async (_peer, args, options) => {
      try { options.preSend(); } catch { }
      options.preSend();
      retried.state.writes.push(args);
      options.onRequestWritten();
      return { ok: true, result: null };
    },
  });
  let retriedCalls = 0;
  await assert.rejects(retried.link.send(PEER, call, retried.guards({ preSend() { retriedCalls++; throw new Error('[REPLAY] refused'); } })), /REPLAY/);
  assert.equal(retriedCalls, 1);
  assert.equal(retried.state.writes.length, 0, 'a client that swallows the refusal and checks again is still refused');
});

test('only open and upload may establish the owner link; other requests on a missing or recovering link are refused unwritten', async () => {
  const f = fixture();
  f.state.ready = false;
  const push = [{ op: 'push', runId: RUN, seq: 0, frames: [{ connId: 'c1', kind: 'message', data: 'x' }] }];
  const reply = [{ op: 'reply', runId: RUN, requestId: randomUUID(), payload: { json: null } }];
  const close = [{ op: 'close', runId: RUN, mode: 'close', reason: 'navigation' }];
  for (const args of [call, poll, push, reply, close]) {
    await assert.rejects(f.link.send(PEER, args, f.guards()), /link is not open/);
  }
  assert.deepEqual(f.state.opens, []);
  assert.equal((await f.link.send(PEER, open, f.guards())).ok, true);
  assert.deepEqual(f.state.opens, [PEER]);

  f.state.recovery = true;
  for (const args of [call, poll, push, reply, close]) {
    await assert.rejects(f.link.send(PEER, args, f.guards()), /link is not open/);
  }
  assert.deepEqual(f.state.opens, [PEER]);
  assert.equal(f.state.writes.length, 1);

  f.state.recovery = false;
  f.state.ready = false;
  const uploadA = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('chunk-a').toString('base64') }];
  const uploadB = [{ op: 'upload', uploadId: randomUUID(), index: 1, data: Buffer.from('chunk-b').toString('base64') }];
  const [rA, rB] = await Promise.all([
    f.link.send(PEER, uploadA, f.guards()),
    f.link.send(PEER, uploadB, f.guards()),
  ]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, true);
  assert.deepEqual(f.state.opens, [PEER, PEER]);
  assert.equal(f.state.writes.length, 3);

  f.state.recovery = true;
  const recovery = fixture({
    openLink: async (peer, preSend) => { recovery.state.opens.push(peer); preSend(); recovery.state.recovery = false; recovery.state.ready = true; },
  });
  recovery.state.recovery = true;
  assert.equal((await recovery.link.send(PEER, uploadA, recovery.guards())).ok, true);
  assert.deepEqual(recovery.state.opens, [PEER]);
  assert.equal(recovery.state.writes.length, 1);

  const unauth = fixture();
  unauth.state.ready = false;
  for (const peer of ['owner-pc', providerShareGuestPeer('share-1', 'member-1', 'owner-pc'),
    providerShareHostPeer('share-2', 'owner-pc'), providerShareHostPeer('share-1', 'other-pc')]) {
    await assert.rejects(unauth.link.send(peer, uploadA, unauth.guards()), /PERMISSION_DENIED/);
  }
  unauth.state.held = true;
  await assert.rejects(unauth.link.send(PEER, uploadA, unauth.guards()), /PROFILE_HOLD/);
  unauth.state.held = false;
  await assert.rejects(unauth.link.send(PEER, uploadA, unauth.guards({ cancelBeforeWrite: AbortSignal.abort() })), /abort/i);
  assert.deepEqual(unauth.state.opens, []);
  assert.equal(unauth.state.writes.length, 0);

  const executor = createShareLinks(unauth.ports).executor;
  const grant = {
    shareId: 'share-1', sessionId: 's', memberKey: 'm', hostDeviceId: 'owner-pc',
    executorDeviceId: 'owner-pc', executorPeer: PEER, generation: randomUUID(),
    expiresAt: Date.now() + 60_000, phase: 'granted' as const, assertCurrent() {},
  };
  await assert.rejects(executor.send({ role: 'executor', shareId: 'share-1', wirePeer: PEER, grant }, uploadA, unauth.guards()), /link is not open/);
  assert.deepEqual(unauth.state.opens, []);
});

test('cancelling or revoking while a cold upload opens the link stops immediately before writing', async () => {
  let releaseOpen: () => void = () => {};
  const f = fixture({
    openLink: async (peer, preSend) => {
      f.state.opens.push(peer);
      preSend();
      await new Promise<void>(resolve => { releaseOpen = resolve; });
      f.state.ready = true;
    },
  });
  f.state.ready = false;
  const abort = new AbortController();
  const pending = f.link.send(PEER, upload, f.guards({ cancelBeforeWrite: abort.signal }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.opens.length, 1);
  abort.abort(new Error('cancelled while opening'));
  await assert.rejects(pending, /cancelled while opening/);
  releaseOpen();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.calls.written, 0);
});

test('every pre-write check covers share, owner device, hold, revocation, close epoch and connection identity', async () => {
  const changes: Array<[string, (s: ReturnType<typeof fixture>['state']) => void]> = [
    ['account', s => { s.owner = 'owner-b'; }],
    ['link closed', s => { s.current = false; }],
    ['hold generation', s => { s.hold = 1; }],
    ['hold', s => { s.held = true; }],
    ['share host', s => { s.host = 'other-pc'; }],
    ['revocation', s => { s.revoked = true; }],
    ['close epoch', s => { s.closeEpoch = 1; }],
    ['connection', s => { s.connection = {}; }],
    ['connection epoch', s => { s.epoch = 2; }],
    ['link generation', s => { s.linkGen = 2; }],
    ['recovery', s => { s.recovery = true; }],
    ['explicit close', s => { s.explicitlyClosed = true; }],
  ];
  for (const [label, change] of changes) {
    const f = fixture();
    let first = true;
    await assert.rejects(f.link.send(PEER, call, f.guards({
      beforeDispatch() { if (first) { first = false; change(f.state); } },
    })), /PERMISSION_DENIED|PROFILE_HOLD|PRECONDITION/, label);
    assert.equal(f.state.writes.length, 0, label);
    assert.equal(f.calls.written, 0, label);
  }
});

test('a reply is rechecked: any change while waiting rejects and the late reply is dropped', async () => {
  const changes: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['share peer closed', f => { for (const l of f.listeners.closed) l(PEER); }],
    ['access revoked', f => { for (const l of f.listeners.access) l({ deviceId: 'owner-pc' }); }],
    ['all access revoked', f => { for (const l of f.listeners.access) l('all'); }],
    ['relay offline', f => { for (const l of f.listeners.lost) l(null); }],
    ['route offline', f => { for (const l of f.listeners.lost) l(PEER); }],
    ['device link stopped', f => { for (const l of f.listeners.stop) l(); }],
    ['reconnected', f => { f.state.epoch = 9; }],
    ['hold', f => { f.state.hold = 3; }],
    ['account', f => { f.state.owner = 'owner-c'; }],
    ['revoked', f => { f.state.revoked = true; }],
  ];
  for (const [label, change] of changes) {
    const f = fixture();
    f.state.autoReply = false;
    const pending = f.link.send(PEER, call, f.guards());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.writes.length, 1, label);
    change(f);
    f.state.pending[0]!.resolve({ ok: true, result: 'late' });
    await assert.rejects(pending, /PERMISSION_DENIED|PROFILE_HOLD/, label);
  }
  const f = fixture();
  f.state.autoReply = false;
  const pending = f.link.send(PEER, call, f.guards());
  await new Promise(resolve => setImmediate(resolve));
  for (const l of f.listeners.closed) l(providerShareHostPeer('share-9', 'owner-pc'));
  for (const l of f.listeners.access) l({ deviceId: 'someone-else' });
  for (const l of f.listeners.lost) l('someone-else');
  f.state.pending[0]!.resolve({ ok: false, error: { code: 'IPC_ERROR', message: 'owner refused' } });
  assert.deepEqual(await pending, { ok: false, error: { code: 'IPC_ERROR', message: 'owner refused' } });
});

test('subscriptions are released after each request', async () => {
  const f = fixture();
  await f.link.send(PEER, call, f.guards());
  await assert.rejects(f.link.send('owner-pc', call, f.guards()));
  f.state.revoked = true;
  await assert.rejects(f.link.send(PEER, call, f.guards()));
  for (const set of Object.values(f.listeners)) assert.equal(set.size, 0);
});

test('the caller cancel signal stops an unwritten request', async () => {
  const f = fixture();
  const cancel = new AbortController();
  cancel.abort(new DOMException('stopped', 'AbortError'));
  await assert.rejects(f.link.send(PEER, call, f.guards({ cancelBeforeWrite: cancel.signal })), /stopped/);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.calls.preSend, 0);
});

test('connection stamps follow the live share link identity and changes fan out to subscribers', () => {
  const f = fixture();
  const first = f.link.connectionStamp(PEER);
  assert.ok(first);
  assert.equal(f.link.connectionStamp(PEER), first);
  for (const [label, change, undo] of [
    ['close epoch', () => { f.state.closeEpoch = 1; }, () => { f.state.closeEpoch = 0; }],
    ['connection', () => { f.state.connection = {}; }, null],
    ['epoch', () => { f.state.epoch = 5; }, null],
    ['hold generation', () => { f.state.hold = 7; }, null],
    ['account', () => { f.state.owner = 'owner-z'; }, null],
  ] as Array<[string, () => void, (() => void) | null]>) {
    const before = f.link.connectionStamp(PEER);
    change();
    assert.notEqual(f.link.connectionStamp(PEER), before, label);
    undo?.();
  }
  for (const [change, undo] of [
    [() => { f.state.ready = false; }, () => { f.state.ready = true; }],
    [() => { f.state.recovery = true; }, () => { f.state.recovery = false; }],
    [() => { f.state.explicitlyClosed = true; }, () => { f.state.explicitlyClosed = false; }],
    [() => { f.state.host = null; }, () => { f.state.host = 'owner-pc'; }],
    [() => { f.state.current = false; }, () => { f.state.current = true; }],
    [() => { f.state.held = true; }, () => { f.state.held = false; }],
  ] as Array<[() => void, () => void]>) {
    change();
    assert.equal(f.link.connectionStamp(PEER), null);
    undo();
  }
  assert.equal(f.link.connectionStamp('owner-pc'), null);
  assert.equal(f.link.connectionStamp(providerShareGuestPeer('share-1', 'member-1', 'owner-pc')), null);
  let fired = 0;
  const offs = f.link.changes.map(subscribe => subscribe(() => { fired++; }));
  for (const l of f.listeners.closed) l(PEER);
  for (const l of f.listeners.access) l('all');
  for (const l of f.listeners.lost) l(null);
  for (const l of f.listeners.stop) l();
  assert.equal(fired, 4);
  for (const off of offs) off();
  for (const set of Object.values(f.listeners)) assert.equal(set.size, 0);
});

test('the executor connect returns a stamp only after a last check passes once the link is open', async () => {
  const grant = { current: true };
  const f = fixture({
    openLink: async (_peer, preSend) => { preSend(); grant.current = false; f.state.ready = true; },
  });
  f.state.ready = false;
  const executor = createShareLinks(f.ports).executor;
  const target = {
    role: 'executor', shareId: 'share-1', wirePeer: PEER,
    grant: { shareId: 'share-1', sessionId: 's', memberKey: 'm', hostDeviceId: 'owner-pc', executorDeviceId: 'owner-pc', executorPeer: PEER,
      generation: randomUUID(), expiresAt: 0, phase: 'granted',
      assertCurrent() { if (!grant.current) throw new Error('[PERMISSION_DENIED] grant ended while the link opened'); } },
  } as const;
  await assert.rejects(executor.connect(target, new AbortController().signal), /grant ended while the link opened/);
  grant.current = true;
  assert.ok(await executor.connect(target, new AbortController().signal));
  await assert.rejects(executor.connect(target, AbortSignal.abort()), /abort/i);
});

test('wrong-region shares are refused unwritten and a region scope change invalidates stamps and in-flight sends', async () => {
  const f = fixture();
  const executor = createShareLinks(f.ports).executor;
  const crossPeer = providerShareHostPeer('share-cross', 'owner-pc');
  const crossAccess = {
    shareId: 'share-cross', memberId: 'member-1', hostDeviceId: 'owner-pc', accessEpoch: 1,
    assertCurrent() {},
  } as never;
  const crossGrant = {
    shareId: 'share-cross', sessionId: 's', memberKey: 'm', hostDeviceId: 'owner-pc',
    executorDeviceId: 'exec-pc', executorPeer: providerShareHostPeer('share-cross', 'exec-pc'),
    generation: randomUUID(), expiresAt: Date.now() + 60_000, phase: 'granted' as const,
    assertCurrent() {},
  };
  assert.equal(executor.connectionStamp(crossPeer), null);
  assert.equal(executor.connectionStamp(crossGrant.executorPeer), null);
  await assert.rejects(executor.connect({ role: 'owner', shareId: 'share-cross', wirePeer: crossPeer, access: crossAccess }, new AbortController().signal), /PERMISSION_DENIED/);
  await assert.rejects(executor.connect({ role: 'executor', shareId: 'share-cross', wirePeer: crossGrant.executorPeer, grant: crossGrant }, new AbortController().signal), /PERMISSION_DENIED/);
  await assert.rejects(executor.send({ role: 'owner', shareId: 'share-cross', wirePeer: crossPeer, access: crossAccess }, [{ op: 'caps' }], f.guards()), /PERMISSION_DENIED/);
  await assert.rejects(executor.send({ role: 'executor', shareId: 'share-cross', wirePeer: crossGrant.executorPeer, grant: crossGrant }, open, f.guards()), /PERMISSION_DENIED/);
  assert.equal(f.state.opens.length, 0);
  assert.equal(f.state.writes.length, 0);

  const beforeStamp = executor.connectionStamp(PEER);
  assert.ok(beforeStamp);
  f.state.regionScope = 'cn\0ws://relay.cn';
  assert.notEqual(executor.connectionStamp(PEER), beforeStamp);

  f.state.regionScope = 'global\0ws://relay.global';
  f.state.autoReply = false;
  const sameGrant = {
    shareId: 'share-1', sessionId: 's', memberKey: 'm', hostDeviceId: 'owner-pc',
    executorDeviceId: 'owner-pc', executorPeer: PEER, generation: randomUUID(),
    expiresAt: Date.now() + 60_000, phase: 'granted' as const,
    assertCurrent() {},
  };
  const pending = executor.send({ role: 'executor', shareId: 'share-1', wirePeer: PEER, grant: sameGrant }, call, f.guards());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.pending.length, 1);
  f.state.regionScope = 'cn\0ws://relay.cn';
  f.state.pending.shift()!.resolve({ ok: true, result: { late: true } });
  await assert.rejects(pending, /region scope changed/i);
});

test('abandoned cold open/upload/connect on revocation, link-lost, peer-closed, or user cancel does not poison a later valid join', { timeout: 10_000 }, async () => {
  const cases = ['revocation', 'link-lost', 'peer-closed', 'user-cancel-connect', 'user-cancel-upload'] as const;
  for (const kind of cases) {
    let gate = Promise.withResolvers<void>();
    const f = fixture({
      openLink: async (peer, preSend) => {
        f.state.opens.push(peer);
        preSend();
        await gate.promise;
        preSend();
        f.state.ready = true;
      },
    });
    try {
      f.state.ready = false;
      const links = createShareLinks(f.ports);
      const cancel1 = new AbortController();
      const firstUpload = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('first').toString('base64') }];
      const secondUpload = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('second').toString('base64') }];
      const ownerTarget = {
        role: 'owner' as const,
        shareId: 'share-1',
        wirePeer: PEER,
        access: { shareId: 'share-1', memberId: 'm1', hostDeviceId: 'owner-pc', accessEpoch: 1, assertCurrent() {} },
      };

      const first = kind === 'user-cancel-connect'
        ? links.executor.connect(ownerTarget, cancel1.signal)
        : links.ownerConversation.send(PEER, firstUpload, f.guards({ cancelBeforeWrite: cancel1.signal }));
      const firstSettled = first.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.state.opens.length, 1, `${kind}: first call starts openLink`);

      if (kind === 'revocation') {
        f.state.revoked = true;
        for (const l of [...f.listeners.access]) l({ deviceId: 'owner-pc' });
      } else if (kind === 'link-lost') {
        for (const l of [...f.listeners.lost]) l(PEER);
      } else if (kind === 'peer-closed') {
        for (const l of [...f.listeners.closed]) l(PEER);
      } else {
        cancel1.abort(new Error(`${kind}-aborted`));
      }

      const firstOutcome = await firstSettled;
      assert.equal(firstOutcome.ok, false, `${kind}: first call must reject`);
      assert.equal(f.state.writes.length, 0, `${kind}: abandoned first call writes nothing`);

      if (kind === 'revocation') f.state.revoked = false;

      const second = links.ownerConversation.send(PEER, secondUpload, f.guards());
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.state.opens.length, 1, `${kind}: later valid caller joins pending openLink without duplicate open`);

      gate.resolve();
      const secondReply = await second;
      assert.equal(secondReply.ok, true, `${kind}: later valid caller must not be poisoned by abandoned first check`);
      assert.equal(f.state.writes.length, 1, `${kind}: only second valid request is written`);
      assert.deepEqual(f.state.writes[0], secondUpload);
    } finally {
      gate.resolve();
    }
  }
});

test('concurrent openLink join isolates invalidation in both directions without leaking writes', { timeout: 10_000 }, async () => {
  const gateA = Promise.withResolvers<void>();
  const fA = fixture({
    openLink: async (peer, preSend) => {
      fA.state.opens.push(peer);
      preSend();
      await gateA.promise;
      preSend();
      fA.state.ready = true;
    },
  });
  try {
    fA.state.ready = false;
    const linksA = createShareLinks(fA.ports);
    let grant1Valid = true;
    const target1 = {
      role: 'executor' as const,
      shareId: 'share-1',
      wirePeer: PEER,
      grant: {
        shareId: 'share-1', sessionId: 's1', memberKey: 'm1', hostDeviceId: 'owner-pc',
        executorDeviceId: 'owner-pc', executorPeer: PEER, generation: randomUUID(),
        expiresAt: Date.now() + 60_000, phase: 'granted' as const,
        assertCurrent() { if (!grant1Valid) throw new Error('[PERMISSION_DENIED] grant1 expired'); },
      },
    };
    const p1 = linksA.executor.connect(target1, new AbortController().signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    const p2 = linksA.ownerConversation.send(PEER, upload, fA.guards()).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fA.state.opens.length, 1, 'concurrent callers deduplicate to one openLink');

    grant1Valid = false;
    gateA.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, false, 'invalidated first caller rejects');
    assert.equal(r2.ok, true, 'concurrent valid second caller succeeds');
    assert.equal(fA.state.opens.length, 1);
    assert.equal(fA.state.writes.length, 1);
  } finally {
    gateA.resolve();
  }

  const gateB = Promise.withResolvers<void>();
  const fB = fixture({
    openLink: async (peer, preSend) => {
      fB.state.opens.push(peer);
      preSend();
      await gateB.promise;
      preSend();
      fB.state.ready = true;
    },
  });
  try {
    fB.state.ready = false;
    const linksB = createShareLinks(fB.ports);
    const uploadFirst = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('ok-first').toString('base64') }];
    const uploadSecond = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('bad-second').toString('base64') }];
    const cancel2 = new AbortController();
    let grant2Valid = true;
    const target2 = {
      role: 'executor' as const,
      shareId: 'share-1',
      wirePeer: PEER,
      grant: {
        shareId: 'share-1', sessionId: 's2', memberKey: 'm2', hostDeviceId: 'owner-pc',
        executorDeviceId: 'owner-pc', executorPeer: PEER, generation: randomUUID(),
        expiresAt: Date.now() + 60_000, phase: 'granted' as const,
        assertCurrent() { if (!grant2Valid) throw new Error('[PERMISSION_DENIED] grant2 expired'); },
      },
    };
    const pFirst = linksB.ownerConversation.send(PEER, uploadFirst, fB.guards()).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    const pSecondCancelled = linksB.ownerConversation.send(PEER, uploadSecond, fB.guards({ cancelBeforeWrite: cancel2.signal })).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const pSecondGrant = linksB.executor.connect(target2, new AbortController().signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fB.state.opens.length, 1);

    cancel2.abort(new Error('second caller cancelled'));
    grant2Valid = false;
    gateB.resolve();
    const [rFirst, rSecondCancelled, rSecondGrant] = await Promise.all([pFirst, pSecondCancelled, pSecondGrant]);
    assert.equal(rFirst.ok, true, 'valid first caller still succeeds');
    assert.equal(rSecondCancelled.ok, false, 'cancelled second caller cannot borrow first open');
    assert.equal(rSecondGrant.ok, false, 'revoked second caller cannot borrow first open');
    assert.equal(fB.state.opens.length, 1);
    assert.equal(fB.state.writes.length, 1);
    assert.deepEqual(fB.state.writes[0], uploadFirst);
  } finally {
    gateB.resolve();
  }
});

test('cancelling the sole waiter aborts openLink preSend and delayed old cleanup never removes a newer opening entry', { timeout: 10_000 }, async () => {
  const preWait1 = Promise.withResolvers<void>();
  const cleanup1 = Promise.withResolvers<void>();
  const gate2 = Promise.withResolvers<void>();
  let open1PreSendThrew = false;
  let callIndex = 0;
  const f = fixture({
    openLink: async (peer, preSend) => {
      const idx = ++callIndex;
      f.state.opens.push(peer);
      if (idx === 1) {
        await preWait1.promise;
        try {
          preSend();
        } catch (error) {
          open1PreSendThrew = true;
          await cleanup1.promise;
          throw error;
        }
        f.state.ready = true;
        return;
      }
      preSend();
      await gate2.promise;
      preSend();
      f.state.ready = true;
    },
  });
  try {
    f.state.ready = false;
    const cancel1 = new AbortController();
    const p1 = f.link.send(PEER, upload, f.guards({ cancelBeforeWrite: cancel1.signal })).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.opens.length, 1);

    cancel1.abort(new Error('sole waiter cancelled'));
    const r1 = await p1;
    assert.equal(r1.ok, false);

    preWait1.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(open1PreSendThrew, true, 'openLink preSend refuses to proceed when no active waiter remains');

    const upload2 = [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('two').toString('base64') }];
    const upload3 = [{ op: 'upload', uploadId: randomUUID(), index: 1, data: Buffer.from('three').toString('base64') }];
    const p2 = f.link.send(PEER, upload2, f.guards()).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.opens.length, 2, 'second caller opens fresh link after orphaned first open failed preSend');

    cleanup1.resolve();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    const p3 = f.link.send(PEER, upload3, f.guards()).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.opens.length, 2, 'delayed cleanup of old openLink must not delete newer opening registration');

    gate2.resolve();
    const [r2, r3] = await Promise.all([p2, p3]);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(f.state.writes.length, 2);
  } finally {
    preWait1.resolve();
    cleanup1.resolve();
    gate2.resolve();
  }
});
