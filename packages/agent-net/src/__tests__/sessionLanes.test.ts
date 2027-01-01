import { afterEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { SessionLanes, type SessionLane } from '../session/lanes.js';
import { AgentNetSessionLinks, agentNetRequestLane, agentNetSessionLane } from '../session/sessionLinks.js';
import { base64Codec, type Base64Platform } from '../session/binarySegments.js';
import { RESULT_STALL_MS, SessionPeer, type SessionHandle, type SessionRole } from '../session/peer.js';
import { serveWorkerSessions, WorkerSessions, SESSION_BACKLOG_REPORT_MS } from '../session/workerSessions.js';

function pair() {
  const wire: Record<SessionLane, Uint8Array[]> = { control: [], normal: [], background: [] };
  const delivered: unknown[] = [];
  const sender = new SessionLanes({ write: (lane, bytes) => wire[lane].push(bytes), deliver() {}, onError(error) { throw error; } });
  const receiver = new SessionLanes({ write() {}, deliver: (message) => { delivered.push(message); }, onError(error) { throw error; } });
  const arrive = (lane: SessionLane, sizes = [1, 5, 64, 3]) => {
    const bytes = Uint8Array.from(wire[lane].splice(0).flatMap((chunk) => [...chunk]));
    for (let offset = 0, index = 0; offset < bytes.length; index++) {
      const size = sizes[index % sizes.length];
      receiver.receive(lane, bytes.slice(offset, offset + size));
      offset += size;
    }
  };
  return { sender, delivered, arrive };
}

it('holds a result for the pushes sent before it, but not for bulk data on another lane', () => {
  const { sender, delivered, arrive } = pair();
  sender.send('normal', 'push', 'push-1');
  sender.send('background', 'result', 'bulk-result');
  sender.send('control', 'result', 'send-receipt');
  arrive('control');
  expect(delivered).toEqual([]);
  arrive('normal');
  expect(delivered).toEqual(['push-1', 'send-receipt']);
  arrive('background');
  expect(delivered).toEqual(['push-1', 'send-receipt', 'bulk-result']);
});

it('lets an interactive request overtake background uploads but not earlier normal requests', () => {
  const { sender, delivered, arrive } = pair();
  sender.send('normal', 'request', 'set-model');
  sender.send('background', 'request', 'upload-chunk');
  sender.send('control', 'request', 'send-message');
  arrive('control');
  expect(delivered).toEqual([]);
  arrive('normal');
  expect(delivered).toEqual(['set-model', 'send-message']);
  arrive('background');
  expect(delivered).toEqual(['set-model', 'send-message', 'upload-chunk']);
});

it('moves a bulk request to the background lane: a later read overtakes it, a later write keeps its place', () => {
  const { sender, delivered, arrive } = pair();
  const bulk = 'x'.repeat(300 * 1024);
  sender.send('normal', 'request', 'set-model');
  expect(sender.send('normal', 'request', bulk)).toBe('background');
  sender.send('control', 'request', 'list-sessions', { unordered: true });
  sender.send('normal', 'request', 'send-message');
  arrive('control');
  expect(delivered).toEqual([]);
  arrive('normal');
  expect(delivered).toEqual(['set-model', 'list-sessions']);
  arrive('background');
  expect(delivered.map((m) => (m === bulk ? 'bulk-edit' : m))).toEqual(['set-model', 'list-sessions', 'bulk-edit', 'send-message']);
});

it('holds a link close until the pushes and requests sent before it are delivered', () => {
  const { sender, delivered, arrive } = pair();
  sender.send('normal', 'push', 'last-push');
  sender.send('normal', 'request', 'subscribe');
  sender.send('control', 'control', 'close', { afterEarlier: true });
  arrive('control');
  expect(delivered).toEqual([]);
  arrive('normal');
  expect(delivered).toEqual(['last-push', 'subscribe', 'close']);
});

it.each([{ p: [0] }, { r: -1 }, { b: 1.5 }, { o: 2 }])('refuses invalid lane dependencies: %j', (dependency) => {
  const deliver = vi.fn(), onError = vi.fn();
  const receiver = new SessionLanes({ write() {}, deliver, onError });
  const json = new TextEncoder().encode(JSON.stringify({ c: 'request', m: 'sample', ...dependency }));
  const bytes = new Uint8Array(4 + json.length);
  new DataView(bytes.buffer).setUint32(0, json.length);
  bytes.set(json, 4);
  receiver.receive('normal', bytes);
  expect(onError).toHaveBeenCalledWith(new Error('AGENT_NET_SESSION_FRAME_INVALID'));
  expect(deliver).not.toHaveBeenCalled();
});

it('delivers every message in order whatever the chunk boundaries', () => {
  for (const sizes of [[1], [5, 64, 3], [1 << 20]]) {
    const { sender, delivered, arrive } = pair();
    for (let index = 0; index < 5; index++) sender.send('normal', 'push', `push-${index}`);
    arrive('normal', sizes);
    expect(delivered).toEqual(['push-0', 'push-1', 'push-2', 'push-3', 'push-4']);
  }
});

function peers() {
  const sent: Record<SessionLane, Uint8Array[]> = { control: [], normal: [], background: [] };
  let toPeer!: (lane: SessionLane, bytes: Uint8Array) => void;
  let toCaller!: (lane: SessionLane, bytes: Uint8Array) => void;
  const ran: string[] = [];
  const caller = new SessionPeer({ wire: { write: (lane, bytes) => { sent[lane].push(bytes); }, bufferedAmount: 0,
    onData: (handler) => { toCaller = handler; } }, laneFor: () => 'normal' });
  const callee = new SessionPeer({ wire: { write: (lane, bytes) => toCaller(lane, bytes), bufferedAmount: 0,
    onData: (handler) => { toPeer = handler; } }, laneFor: () => 'normal',
    onOpen: (id) => { callee.accept(id, { accepted: true }); },
    onRequest: (request) => { ran.push(request.channel); } });
  const arrive = (lane: SessionLane) => { for (const bytes of sent[lane].splice(0)) toPeer(lane, bytes); };
  return { caller, ran, arrive };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
afterEach(() => { vi.useRealTimers(); });

it('does not start a request that reaches the peer after its time limit, even ahead of its cancel', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, ran, arrive } = peers();
  void caller.request('test:list', [], { timeoutMs: 10_000 });
  arrive('normal');
  await settle();
  expect(ran).toEqual(['test:list']);
  const sending = caller.request('test:send-message', [], { timeoutMs: 10_000 });
  vi.advanceTimersByTime(15_000);
  await expect(sending).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  arrive('normal');
  arrive('control');
  await settle();
  expect(ran).toEqual(['test:list']);
});

function linked(roles: [SessionRole, SessionRole]) {
  const toPeer: Array<(lane: SessionLane, bytes: Uint8Array) => void> = [];
  const seen: [string[], string[]] = [[], []];
  const ends: SessionPeer[] = [];
  for (const index of [0, 1] as const) {
    ends[index] = new SessionPeer({ role: roles[index], laneFor: () => 'normal',
      wire: { write: (lane, bytes) => toPeer[1 - index](lane, bytes), bufferedAmount: 0, onData: (handler) => { toPeer[index] = handler; } },
      onOpen: (id) => { seen[index].push('open'); ends[index].accept(id, { accepted: true }); },
      onRequest: (request) => { seen[index].push('request:' + request.channel); ends[index].respond(request.id, { ok: true, result: request.args[0] }); },
      onPush: (channel) => { seen[index].push('push:' + channel); },
      onPresence: () => { seen[index].push('presence'); },
      onClose: (reason) => { seen[index].push('close:' + reason); } });
  }
  return { ends, seen };
}

it('keeps a session inside a delegation one-way whichever end misbehaves', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { ends: [guest, host], seen } = linked(['both', 'serve']);
  guest.push('test:forged-event', 1);
  guest.presence({ remoteControlEnabled: true });
  await expect(guest.open({ controllerName: 'guest' }, 1000)).resolves.toEqual({ accepted: true });
  await expect(guest.request('test:echo', ['allowed'], { timeoutMs: 1000 })).resolves.toEqual({ ok: true, result: 'allowed' });
  await settle();
  expect(seen[1]).toEqual(['open', 'request:test:echo']);
  await expect(host.open({ controllerName: 'host' }, 1000)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(host.request('test:take-over', [], { timeoutMs: 1000 })).resolves.toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
  expect(() => host.presence({})).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  expect(seen[0]).toEqual([]);

  const reverse = linked(['both', 'call']);
  const [owner, visitor] = reverse.ends;
  const opening = owner.open({ controllerName: 'owner' }, 1000);
  const calling = owner.request('test:read-guest-files', [], { timeoutMs: 1000 });
  owner.push('test:event', 1);
  await settle();
  expect(reverse.seen[1]).toEqual(['push:test:event']);
  expect(() => visitor.push('test:event', 1)).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  expect(() => visitor.respond('unknown', { ok: true, result: null })).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  vi.advanceTimersByTime(1000);
  await expect(opening).rejects.toMatchObject({ code: 'LINK_TIMEOUT' });
  await expect(calling).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  expect(reverse.seen[1]).toEqual(['push:test:event']);
});

it('uses link acceptance to expire the first request without waiting for cancel', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, ran, arrive } = peers();
  const opened = caller.open({}, 1000);
  arrive('control');
  await expect(opened).resolves.toEqual({ accepted: true });
  const request = caller.request('test:write', [], { timeoutMs: 1000 });
  vi.advanceTimersByTime(1100);
  await expect(request).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  arrive('normal');
  expect(ran).toEqual([]);
  arrive('control');
});

it('drops a timed-out request when its cancel gets to the peer first', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, ran, arrive } = peers();
  const sending = caller.request('test:send-message', [], { timeoutMs: 10_000 });
  vi.advanceTimersByTime(10_000);
  await expect(sending).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  arrive('control');
  arrive('normal');
  await settle();
  expect(ran).toEqual([]);
});


it('settles a worker-side link open immediately when writing its first frame fails', async () => {
  vi.useFakeTimers();
  const session = new SessionPeer({
    wire: {
      write() { throw new Error('stream finished'); },
      bufferedAmount: 0,
      onData() {},
    },
    laneFor: () => 'normal',
  });
  const main = new WorkerSessions((message) => worker(message), () => {});
  const worker = serveWorkerSessions({
    useSessions() {},
    session: () => session,
    onSession() {},
  }, (message) => main.receive(message));
  main.use({ laneFor: () => 'normal', handlers: () => ({}) });
  main.receive({ type: 'session-up', peer: 'peer', device: 'peer' });

  const rejected = vi.fn();
  void main.session('peer')!.open({ controllerName: 'test' }, 10_000).catch(rejected);
  await Promise.resolve();
  expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'DEVICE_OFFLINE', message: 'stream finished' }));
  expect(vi.getTimerCount()).toBe(0);
});

it('lets Main see a session backlog drain without sending anything more', async () => {
  vi.useFakeTimers();
  let backlog = 0;
  const workerSession = { bufferedAmount: 0, push() { backlog = 300_000; } };
  Object.defineProperty(workerSession, 'bufferedAmount', { get: () => backlog });
  let fromWorker: (message: unknown) => void = () => undefined;
  let announced: SessionHandle | null = null;
  const main = new WorkerSessions((message) => worker(message), (_key, session) => { announced = session; });
  let onSession: ((key: string, session: never, device: string) => void) | null = null;
  const worker = serveWorkerSessions({
    useSessions() {}, session: () => workerSession as never, onSession: (listener) => { onSession = listener as never; },
  }, (message) => fromWorker(message));
  fromWorker = (message) => main.receive(message);
  main.use({ laneFor: () => 'normal', handlers: () => ({}) });
  onSession!('peer', undefined as never, 'peer');
  announced!.push('maker:event-batch', { text: 'x' });
  expect(announced!.bufferedAmount).toBe(300_000);
  backlog = 0;
  await vi.advanceTimersByTimeAsync(SESSION_BACKLOG_REPORT_MS * 2);
  expect(announced!.bufferedAmount).toBe(0);
});

it('forwards cancellation from Main to the worker session immediately', async () => {
  const { caller, ran, arrive } = peers();
  const main = new WorkerSessions((message) => worker(message), () => {});
  let onSession: Parameters<Parameters<typeof serveWorkerSessions>[0]['onSession']>[0] | undefined;
  const worker = serveWorkerSessions({
    useSessions() {},
    session: () => caller,
    onSession(listener) { onSession = listener; },
  }, (message) => main.receive(message));
  main.use({ laneFor: () => 'normal', handlers: () => ({}) });
  onSession!('peer', caller, 'peer');
  const proxy = main.session('peer')!;
  const result = proxy.request('test:read', [], { id: 'listing', timeoutMs: 10_000 });
  proxy.cancelRequest('listing');
  await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  arrive('control');
  arrive('normal');
  await settle();
  expect(ran).toEqual([]);
});

function bodyPair(options: { bodies?: boolean } = {}) {
  const wire: Record<SessionLane, Uint8Array[]> = { control: [], normal: [], background: [] };
  const streams = new Map<number, { lane: SessionLane; bytes: Uint8Array[]; end?: 'finish' | 'abandon'; sent: number }>();
  const delivered: unknown[] = [], progress: Array<[string, number, number]> = [];
  const sender = new SessionLanes({ write: (lane, bytes) => wire[lane].push(bytes), deliver() {}, onError(error) { throw error; },
    ...(options.bodies === false ? {} : { openBody: (lane: SessionLane, key: number) => {
      const stream: { lane: SessionLane; bytes: Uint8Array[]; end?: 'finish' | 'abandon'; sent: number } = { lane, bytes: [], sent: 0 };
      streams.set(key, stream);
      return { write: (bytes: Uint8Array) => { stream.bytes.push(bytes); }, finish: () => { stream.end ??= 'finish'; }, abandon: () => { stream.end = 'abandon'; } };
    } }) });
  const receiver = new SessionLanes({ write() {}, deliver: (message) => { delivered.push(message); }, onError(error) { throw error; },
    onProgress: (id, received, total) => { progress.push([id, received, total]); } });
  const arrive = (lane: SessionLane) => { for (const bytes of wire[lane].splice(0)) receiver.receive(lane, bytes); };
  const arriveBody = (key: number, upTo: number, end: boolean) => {
    const stream = streams.get(key)!, all = Buffer.concat(stream.bytes);
    for (; stream.sent < Math.min(upTo, all.length); stream.sent += 7000) {
      receiver.receiveBody(key, new Uint8Array(all.subarray(stream.sent, Math.min(upTo, all.length, stream.sent + 7000))));
    }
    stream.sent = Math.min(stream.sent, upTo, all.length);
    if (end) receiver.receiveBody(key, null);
  };
  return { sender, receiver, wire, streams, delivered, progress, arrive, arriveBody };
}
const sizeOf = (chunks: Uint8Array[]) => chunks.reduce((total, chunk) => total + chunk.length, 0);

it('v2: carries a large result on a stream of its own, reports its progress and hands it over in v1 order', () => {
  const { sender, wire, streams, delivered, progress, arrive, arriveBody } = bodyPair();
  const result = { listed: 'row '.repeat(25_000) };
  sender.send('normal', 'push', 'push-1');
  sender.send('normal', 'result', result, { id: 'call-1' });
  sender.send('normal', 'push', 'push-2');
  sender.send('normal', 'result', 'small-result', { id: 'call-2' });
  expect(streams.size).toBe(1);
  const [key] = streams.keys(), total = JSON.stringify(result).length;
  expect(streams.get(key)).toMatchObject({ lane: 'normal', end: 'finish' });
  expect(sizeOf(wire.normal)).toBeLessThan(1024);
  arriveBody(key, 49_000, false);
  arrive('normal');
  expect(delivered).toEqual(['push-1']);
  expect(progress.at(-1)).toEqual(['call-1', 49_000, total]);
  arriveBody(key, Infinity, true);
  expect(progress.at(-1)).toEqual(['call-1', total, total]);
  expect(delivered).toEqual(['push-1', result, 'push-2', 'small-result']);
});

it('v2: skips a result its caller gave up on, whenever the notice comes, and keeps its lane going', () => {
  for (const when of ['notice-first', 'placeholder-first', 'no-head-sent', 'ended-short'] as const) {
    const { sender, streams, delivered, arrive, arriveBody } = bodyPair();
    sender.send('normal', 'result', 'x'.repeat(200_000), { id: 'gone' });
    sender.send('normal', 'push', 'after');
    const [key] = streams.keys();
    expect(sender.abandonResult('gone')).toBe(true);
    expect(sender.abandonResult('gone')).toBe(false);
    expect(streams.get(key)!.end).toBe('abandon');
    if (when === 'notice-first') { arrive('control'); arrive('normal'); }
    if (when === 'placeholder-first') { arriveBody(key, 14_000, false); arrive('normal'); expect(delivered).toEqual([]); arrive('control'); }
    if (when === 'no-head-sent') { arrive('normal'); expect(delivered).toEqual([]); arrive('control'); }
    if (when === 'ended-short') { arriveBody(key, 14_000, true); arrive('normal'); }
    expect(delivered, when).toEqual(['after']);
    arriveBody(key, 28_000, true);
    arrive('control');
    sender.send('normal', 'push', 'later');
    arrive('normal');
    expect(delivered, when).toEqual(['after', 'later']);
  }
});

it('v2: stays usable after more given-up results than it keeps notices for', () => {
  const delivered: unknown[] = [];
  const receiver = new SessionLanes({ write() {}, deliver: (message) => { delivered.push(message); }, onError(error) { throw error; } });
  const frame = (lane: SessionLane, value: object) => {
    const body = Buffer.from(JSON.stringify(value)), bytes = Buffer.alloc(4 + body.length);
    bytes.writeUInt32BE(body.length, 0); body.copy(bytes, 4);
    receiver.receive(lane, new Uint8Array(bytes));
  };
  for (let key = 1; key <= 1500; key++) {
    frame('control', { c: 'control', x: key });
    frame('normal', { c: 'result', p: [0, 0, 0], z: [key, 70_000], i: `call-${key}` });
    receiver.receiveBody(key, new Uint8Array(1350));
    receiver.receiveBody(key, null);
  }
  frame('normal', { m: 'still-open', c: 'push' });
  expect(delivered).toEqual(['still-open']);
});

it('v2: writes the same frame bytes as v1 to a v1 peer and for messages below a body', () => {
  const v1 = (message: unknown, kind: string, p?: number[]) => {
    const body = Buffer.from(JSON.stringify({ m: message, c: kind, ...(p ? { p } : {}) }));
    const bytes = Buffer.alloc(4 + body.length); bytes.writeUInt32BE(body.length, 0); body.copy(bytes, 4);
    return bytes;
  };
  const large = { rows: ['ü'.repeat(70_000)] }, small = { rows: ['a', null, 1.5] };
  for (const bodies of [false, true]) {
    const { sender, wire, streams } = bodyPair({ bodies });
    sender.send('normal', 'push', small);
    sender.send('normal', 'result', bodies ? small : large, { id: 'call-1' });
    expect(streams.size).toBe(0);
    expect(Buffer.concat(wire.normal)).toEqual(Buffer.concat([v1(small, 'push'), v1(bodies ? small : large, 'result', [0, 1, 0])]));
  }
});

it('detaches oversized head and tail buffers across many fragments without rescanning retained chunks', () => {
  const delivered: unknown[] = [];
  const receiver = new SessionLanes({ write() {}, deliver: (message) => { delivered.push(message); }, onError(error) { throw error; } });
  const payload = JSON.stringify({ m: 'x'.repeat(30_000), c: 'push' });
  const encoded = Buffer.from(payload);
  const frame1 = Buffer.alloc(4 + encoded.length);
  frame1.writeUInt32BE(encoded.length, 0);
  encoded.copy(frame1, 4);
  const tailHeader = Buffer.alloc(4);
  tailHeader.writeUInt32BE(64_000, 0);
  const combined = Buffer.concat([frame1, tailHeader, Buffer.alloc(60, 0x61)]);
  const oversized = new Uint8Array(2 * 1024 * 1024);
  oversized.set(combined, 0);
  receiver.receive('normal', oversized.subarray(0, combined.length));
  expect(delivered).toHaveLength(1);
  const state = (receiver as unknown as { inbound: Array<{ chunks: Uint8Array[] }> }).inbound[1];
  expect(state.chunks).toHaveLength(1);
  expect(state.chunks[0].buffer.byteLength).toBeLessThanOrEqual(state.chunks[0].byteLength * 2);

  for (let i = 0; i < 400; i += 1) {
    const slab = new Uint8Array(64 * 1024);
    slab.fill(0x62, 0, 128);
    receiver.receive('normal', slab.subarray(0, 128));
  }
  expect(state.chunks.length).toBe(401);
  for (const chunk of state.chunks) {
    expect(chunk.buffer.byteLength).toBeLessThanOrEqual(chunk.byteLength * 2);
  }
});

function bodyPeers(mode: 'v2' | 'v1' | 'inline-fallback' = 'v2', deferBackground = false) {
  const frames: Array<{ lane: SessionLane; bytes: Uint8Array }> = [];
  const bodies = new Map<number, { bytes: Uint8Array[]; end?: 'finish' | 'abandon'; sent: number }>();
  let toCaller!: (lane: SessionLane, bytes: Uint8Array) => void, toCallee!: (lane: SessionLane, bytes: Uint8Array) => void;
  let bodyToCaller!: (key: number, bytes: Uint8Array | null) => void;
  const requests: string[] = [];
  const pushes: Array<[string, unknown]> = [];
  let toCallerBytes = 0;
  const caller = new SessionPeer({ bodies: mode !== 'v1', laneFor: () => 'normal', wire: { write: (lane, bytes) => toCallee(lane, bytes),
    bufferedAmount: 0, onData: (handler) => { toCaller = handler; }, onBody: (handler) => { bodyToCaller = handler; } },
    onPush: (channel, payload) => { pushes.push([channel, payload]); } });
  const callee: SessionPeer = new SessionPeer({ bodies: mode !== 'v1', laneFor: () => 'normal',
    wire: { write: (lane, bytes) => {
      toCallerBytes += bytes.length;
      if ((mode !== 'v2' && bytes.length > 10_000) || (deferBackground && lane === 'background')) frames.push({ lane, bytes });
      else toCaller(lane, bytes);
    }, bufferedAmount: 0,
      onData: (handler) => { toCallee = handler; },
      openBody: (_lane, key) => {
        if (mode === 'inline-fallback') return null;
        const body: { bytes: Uint8Array[]; end?: 'finish' | 'abandon'; sent: number } = { bytes: [], sent: 0 };
        bodies.set(key, body);
        return { write: (bytes) => { body.bytes.push(bytes); }, finish: () => { body.end ??= 'finish'; }, abandon: () => { body.end = 'abandon'; } };
      } },
    onRequest: (request) => { requests.push(request.id); } });
  const trickle = async (key: number, count: number, everyMs: number, end = false) => {
    const body = bodies.get(key)!, all = Buffer.concat(body.bytes);
    for (let index = 0; index < count && body.sent < all.length; index++) {
      await vi.advanceTimersByTimeAsync(everyMs);
      const piece = all.subarray(body.sent, body.sent + 10_000);
      body.sent += piece.length;
      bodyToCaller(key, new Uint8Array(piece));
    }
    if (end) bodyToCaller(key, null);
  };
  const trickleFrame = async (everyMs: number, pauseAfter = -1, pauseMs = 0) => {
    const { lane, bytes } = frames.shift()!;
    toCaller(lane, bytes.subarray(0, 2));
    toCaller(lane, bytes.subarray(2, 23));
    for (let i = 23; i < bytes.length; i += 10_000) {
      await vi.advanceTimersByTimeAsync(everyMs);
      toCaller(lane, bytes.subarray(i, i + 10_000));
      if (i === 23 + 10_000 * (pauseAfter - 1)) await vi.advanceTimersByTimeAsync(pauseMs);
    }
  };
  return { caller, callee, bodies, requests, pushes, trickle, trickleFrame, bodyToCaller, sentToCaller: () => toCallerBytes };
}

it('v2: lets a large result take as long as its bytes keep coming, and gives up on one that stalls', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, trickle } = bodyPeers();
  const listing = { items: 'i'.repeat(190_000) };
  const slow = caller.request('test:list', [], { timeoutMs: 10_000 });
  callee.respond(requests[0], { ok: true, result: listing });
  const [first] = bodies.keys();
  await trickle(first, 20, 5_000, true);
  await expect(slow).resolves.toEqual({ ok: true, result: listing });

  const stalled = caller.request('test:list', [], { timeoutMs: 10_000 });
  callee.respond(requests[1], { ok: true, result: listing });
  const second = [...bodies.keys()][1];
  await trickle(second, 1, 1_000);
  await vi.advanceTimersByTimeAsync(RESULT_STALL_MS);
  await expect(stalled).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  expect(bodies.get(second)!.end).toBe('abandon');
  await trickle(second, 3, 10, true);
  const echo = caller.request('test:echo', [], { timeoutMs: 1_000 });
  callee.respond(requests[2], { ok: true, result: 'echo' });
  await expect(echo).resolves.toEqual({ ok: true, result: 'echo' });
});

function watchWorkerReads(caller: SessionPeer, path: 'direct' | 'relay', lane: SessionLane = 'normal') {
  const main = new WorkerSessions(message => worker(message), () => {});
  const started = vi.fn();
  const worker = serveWorkerSessions({ useSessions() {}, session: () => caller, onSession() {} }, message => {
    if ((message as { type: string }).type === 'session-result-started') started();
    main.receive(message);
  });
  main.use({ laneFor: () => lane, handlers: () => ({}) });
  main.receive({ type: 'session-up', peer: 'peer', device: 'peer' });
  const stalled = vi.fn();
  const links = new AgentNetSessionLinks({
    session: id => main.session(id), connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => path, rttMs: () => 220, onDirectStall: stalled, onRelayStall: stalled,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  return { links, stalled, started };
}

it('keeps a foreground phone history head ahead of older pages and background prefetch on the same peer', async () => {
  vi.useFakeTimers();
  const { caller, callee, requests } = bodyPeers();
  const { links } = watchWorkerReads(caller, 'relay');
  const dispatched: string[] = [];
  const pending = Array.from({ length: 12 }, (_, i) =>
    links.invoke('peer', { channel: 'test:read', args: [i] }, 30_000));
  for (const [label, before, background] of [
    ['older', 'cursor', false], ['prefetch', undefined, true], ['visible', undefined, false],
  ] as const) {
    pending.push(links.invoke('peer', { channel: 'local-db:messages:view', args: [label, { before, lazyDetails: true }] },
      30_000, { diagnosticSource: 'mobile', background, beforeDispatch: () => dispatched.push(label) }));
  }
  expect(dispatched).toEqual(['visible']);
  const abandoned = new AbortController();
  const previous = links.invoke('peer', { channel: 'local-db:messages:view', args: ['previous', {}] }, 30_000,
    { diagnosticSource: 'mobile', cancelWhileQueued: abandoned.signal, beforeDispatch: () => dispatched.push('previous') });
  pending.push(links.invoke('peer', { channel: 'local-db:messages:view', args: ['current', {}] }, 30_000,
    { diagnosticSource: 'mobile', beforeDispatch: () => dispatched.push('current') }));
  const reason = new Error('left the previous conversation');
  abandoned.abort(reason);
  const withdrawn = vi.fn();
  void previous.catch(withdrawn);
  await vi.advanceTimersByTimeAsync(0);
  expect(withdrawn).toHaveBeenCalledWith(reason);
  callee.respond(requests[12], { ok: true, result: { ok: true, result: null } });
  await vi.advanceTimersByTimeAsync(0);
  expect(dispatched).toEqual(['visible', 'current']);
  for (let i = 0; i < pending.length; ++i) {
    if (i === 12) continue;
    callee.respond(requests[i], { ok: true, result: { ok: true, result: null } });
    await vi.advanceTimersByTimeAsync(0);
  }
  await Promise.all(pending);
  expect(dispatched).toEqual(['visible', 'current', 'older', 'prefetch']);
  links.stop();
});

it.each(['v2', 'v1', 'inline-fallback'] as const)('%s: counts file progress across the worker and probes only a stopped stream', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, trickle, trickleFrame } = bodyPeers(mode);
  const { links, stalled } = watchWorkerReads(caller, 'direct');
  const payload = { channel: 'device-link:file-peer', args: [{ action: 'stream-read', ticket: 't', connection: 'c', offset: 0, maxBytes: 262144 }] };
  const result = { ok: true, result: 'i'.repeat(190_000) };
  const read = links.invoke('peer', payload, 60_000);
  callee.respond(requests[0], { ok: true, result });
  if (mode === 'v2') await trickle([...bodies.keys()][0], 20, 1_000, true);
  else await trickleFrame(1_000);
  await expect(read).resolves.toEqual(result);
  expect(stalled).not.toHaveBeenCalled();
  const next = links.invoke('peer', payload, 60_000);
  callee.respond(requests[1], { ok: true, result });
  if (mode === 'v2') {
    const key = [...bodies.keys()][1];
    await trickle(key, 3, 3_000);
    expect(stalled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(stalled.mock.calls).toEqual([['peer']]);
    await trickle(key, 20, 10, true);
  } else {
    await trickleFrame(1_000, 3, 8_500);
    expect(stalled.mock.calls).toEqual([['peer']]);
  }
  await expect(next).resolves.toEqual(result);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(stalled).toHaveBeenCalledOnce();
  links.stop();
});

it.each(['v2', 'v1', 'inline-fallback'] as const)('%s: stops watching a progressing read once, even across a worker', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, trickle, trickleFrame } = bodyPeers(mode);
  const { links, stalled, started } = watchWorkerReads(caller, mode === 'inline-fallback' ? 'relay' : 'direct');
  const pending = ['maker:model-catalog:read', 'local-db:messages:view']
    .map(channel => links.invoke('peer', { channel, args: [] }, 30_000));
  const listing = { ok: true, result: 'i'.repeat(190_000) };
  callee.respond(requests[0], { ok: true, result: listing });
  if (mode === 'v2') await trickle([...bodies.keys()][0], 20, 1_000, true);
  else await trickleFrame(1_000);
  callee.respond(requests[1], { ok: true, result: { ok: true, result: 'ok' } });
  await expect(Promise.all(pending)).resolves.toEqual([listing, { ok: true, result: 'ok' }]);
  expect(stalled).not.toHaveBeenCalled();
  expect(started).toHaveBeenCalledOnce();
  links.stop();
});

it.each(['inline', 'body', 'body-first'] as const)('%s: stops watching complete replies while keeping them behind a slow push', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, pushes, trickle, trickleFrame, bodyToCaller } = bodyPeers('v2', mode === 'body-first');
  const { links, stalled, started } = watchWorkerReads(caller, 'relay', 'background');
  const delivered = vi.fn();
  const pending = ['maker:model-catalog:read', 'maker:remote-resources:list']
    .map(channel => links.invoke('peer', { channel, args: [] }, 30_000));
  for (const reply of pending) void reply.then(delivered);
  const change = 'p'.repeat(120_000);
  callee.push('test:changed', change);
  const result = { ok: true, result: mode === 'inline' ? 'ready' : 'r'.repeat(90_000) };
  for (const id of requests) callee.respond(id, { ok: true, result });
  const [push, ...replies] = bodies.keys();
  expect(replies).toHaveLength(mode === 'inline' ? 0 : 2);
  for (const key of replies) {
    bodyToCaller(key, Buffer.concat(bodies.get(key)!.bytes));
    bodyToCaller(key, null);
    if (mode === 'body-first') await trickleFrame(0);
  }
  await trickle(push, 9, 1_000);
  expect(stalled).not.toHaveBeenCalled();
  expect(started).toHaveBeenCalledTimes(2);
  expect(delivered).not.toHaveBeenCalled();
  expect(pushes).toEqual([]);
  await trickle(push, 10, 1_000, true);
  await expect(Promise.all(pending)).resolves.toEqual([result, result]);
  expect(pushes).toEqual([['test:changed', change]]);
  expect(started).toHaveBeenCalledTimes(2);
  links.stop();
});

it('keeps the inline deadline and drops a cancelled start while results wait for a push', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, requests, trickleFrame } = bodyPeers('v1');
  const started = vi.fn(), cancelled = vi.fn();
  const pending = [started, cancelled].map(onResultStarted =>
    caller.request('test:list', [], { lane: 'background', timeoutMs: 500, onResultStarted }));
  callee.push('test:changed', 'p'.repeat(90_000));
  for (const id of requests) callee.respond(id, { ok: true, result: 'ready' });
  caller.cancelRequest(requests[1]);
  await vi.advanceTimersByTimeAsync(500);
  await expect(Promise.all(pending)).resolves.toMatchObject(Array(2).fill({ ok: false, error: { code: 'INVOKE_TIMEOUT' } }));
  await trickleFrame(0);
  expect(started).toHaveBeenCalledOnce();
  expect(cancelled).not.toHaveBeenCalled();
});

it('v1: ignores a fragmented push and keeps the original deadline for an incomplete inline result', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, requests, trickleFrame } = bodyPeers('v1');
  const started = vi.fn();
  const pending = caller.request('test:read', [], { timeoutMs: 5_000, onResultStarted: started });
  const large = 'a'.repeat(90_000);
  callee.push('test:progress', { t: 'result', id: requests[0], result: large });
  await trickleFrame(100);
  expect(started).not.toHaveBeenCalled();
  callee.respond(requests[0], { ok: true, result: large });
  await trickleFrame(1_000);
  await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  expect(started).toHaveBeenCalledOnce();
});

it('v2: delivers ready independent results without head-of-line blocking behind a larger body still arriving', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, trickle } = bodyPeers();
  const larger = { rows: 'r'.repeat(200_000) }, smaller = { rows: 's'.repeat(90_000) };
  const first = caller.request('test:list', [], { timeoutMs: 10_000 });
  const second = caller.request('test:list', [], { timeoutMs: 10_000 });
  const tiny = caller.request('test:echo', [], { timeoutMs: 10_000 });
  callee.respond(requests[0], { ok: true, result: larger });
  callee.respond(requests[1], { ok: true, result: smaller });
  callee.respond(requests[2], { ok: true, result: 'ok' });
  const [a, b] = bodies.keys();
  await expect(tiny).resolves.toEqual({ ok: true, result: 'ok' });
  await trickle(b, 100, 0, true);
  await expect(second).resolves.toEqual({ ok: true, result: smaller });
  await trickle(a, 100, 5_000, true);
  await expect(first).resolves.toEqual({ ok: true, result: larger });
});

it('v2: keeps a push and any later result waiting behind an earlier incomplete body, and fails only when the session goes quiet', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, pushes, trickle } = bodyPeers();
  const larger = { rows: 'r'.repeat(200_000) }, smaller = { rows: 's'.repeat(90_000) };
  const first = caller.request('test:list', [], { timeoutMs: 10_000 }), second = caller.request('test:list', [], { timeoutMs: 10_000 });
  callee.respond(requests[0], { ok: true, result: larger });
  callee.push('test:changed', { rev: 1 });
  callee.respond(requests[1], { ok: true, result: smaller });
  const [a, b] = bodies.keys();
  await trickle(b, 100, 0, true);
  await trickle(a, 14, 5_000);
  let settled = false;
  void second.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  expect(pushes).toEqual([]);
  await trickle(a, 100, 5_000, true);
  await expect(first).resolves.toEqual({ ok: true, result: larger });
  await expect(second).resolves.toEqual({ ok: true, result: smaller });
  expect(pushes).toEqual([['test:changed', { rev: 1 }]]);

  const third = caller.request('test:list', []), fourth = caller.request('test:list', [], { timeoutMs: 10_000 });
  callee.respond(requests[2], { ok: true, result: larger });
  callee.push('test:changed', { rev: 2 });
  callee.respond(requests[3], { ok: true, result: smaller });
  const [, , c, d] = bodies.keys();
  await trickle(d, 100, 0, true);
  await trickle(c, 1, 1_000);
  await vi.advanceTimersByTimeAsync(RESULT_STALL_MS - 2_000);
  let quiet = false;
  void fourth.then(() => { quiet = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(quiet).toBe(false);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(fourth).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  void third;
});

it('v2: delivers later background results immediately while holding a normal-lane push behind an incomplete body', () => {
  const { sender, streams, delivered, arrive, arriveBody } = bodyPair();
  const largeA = { rows: 'a'.repeat(90_000) };
  const largeB = { rows: 'b'.repeat(90_000) };
  sender.send('background', 'result', largeA, { id: 'bg-1' });
  sender.send('background', 'result', largeB, { id: 'bg-2' });
  sender.send('background', 'result', 'bg-small', { id: 'bg-3' });
  const [keyA, keyB] = [...streams.keys()];
  arrive('background');
  expect(delivered).toEqual(['bg-small']);
  arriveBody(keyB, Infinity, true);
  expect(delivered).toEqual(['bg-small', largeB]);
  arriveBody(keyA, Infinity, true);
  expect(delivered).toEqual(['bg-small', largeB, largeA]);

  const largeNormal = { rows: 'n'.repeat(90_000) };
  sender.send('normal', 'result', largeNormal, { id: 'n-1' });
  sender.send('normal', 'push', 'n-push');
  sender.send('normal', 'result', 'n-after-push', { id: 'n-2' });
  const keyNormal = [...streams.keys()][2]!;
  arrive('normal');
  expect(delivered).toEqual(['bg-small', largeB, largeA]);
  arriveBody(keyNormal, Infinity, true);
  expect(delivered).toEqual(['bg-small', largeB, largeA, largeNormal, 'n-push', 'n-after-push']);
});

it('v2: does not send the result of a request its caller gave up on while the business ran it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { caller, callee, bodies, requests, sentToCaller } = bodyPeers();
  const call = caller.request('test:export', [], { timeoutMs: 1_000 });
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(call).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
  const before = sentToCaller();
  callee.respond(requests[0], { ok: true, result: 'e'.repeat(500_000) });
  expect(bodies.size).toBe(0);
  expect(sentToCaller()).toBe(before);
});

it('v2: carries long base64 strings as their bytes and hands every string back exactly', () => {
  const { sender, streams, delivered, arrive, arriveBody } = bodyPair();
  const random = (length: number) => Buffer.from(Array.from({ length }, (_, index) => (index * 7919 + length) % 251));
  const file = random(300_000).toString('base64');
  const nonCanonical = random(30_001).toString('base64').replace(/.(=+)$/, (_, padding: string) => 'B' + padding);
  const message = {
    data: file, nonCanonical, urlSafe: random(30_000).toString('base64url'), unpadded: random(30_001).toString('base64').replace(/=+$/, ''),
    short: random(3_000).toString('base64'), marked: '\u0000\u0001b#0', markedEscape: '\u0000\u0001b=x', nested: [{ again: file }],
    [random(20_000).toString('base64')]: 'base64 as a key',
  };
  expect(Buffer.from(nonCanonical, 'base64').toString('base64')).not.toBe(nonCanonical);
  sender.send('normal', 'result', message, { id: 'read-1' });
  const [key] = streams.keys(), sent = sizeOf(streams.get(key)!.bytes);
  arrive('normal');
  arriveBody(key, Infinity, true);
  expect(delivered).toEqual([message]);
  expect(sent).toBeLessThan(JSON.stringify(message).length - 2 * (file.length - file.length * 3 / 4) + 1024);
});

it('keeps native file block decoding canonical at the fast path boundaries', () => {
  const { canonicalBase64Bytes } = base64Codec({ Buffer });
  for (const length of [16384, 349528, 524288, 524292]) {
    const prefix = 'A'.repeat(length - 4);
    const encoded = prefix + 'QQ==';
    expect(canonicalBase64Bytes(encoded)?.at(-1)).toBe(65);
    for (const suffix of ['QR==', 'Q===', 'QU-_', 'Q Q=', 'QQ=\n', 'ŁAAA']) {
      expect(canonicalBase64Bytes(prefix + suffix)).toBeNull();
    }
  }
});

it.each(['buffer', 'atob', 'table'] as const)('v2: encodes and decodes body bytes the same with %s', (mode) => {
  const platform = mode === 'buffer' ? { Buffer } : mode === 'atob' ? { atob, btoa } : {};
  const { base64Of, canonicalBase64Bytes } = base64Codec(platform as Base64Platform);
  for (const length of [0, 1, 2, 3, 4, 5, 8191, 8192, 8193, 70_001]) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 131 + length) % 256);
    const text = base64Of(bytes);
    expect(text).toBe(Buffer.from(bytes).toString('base64'));
    expect(canonicalBase64Bytes(text)).toEqual(bytes);
  }
  expect(canonicalBase64Bytes('QQ==')).toEqual(Uint8Array.of(65));
  for (const bad of ['QR==', 'QUJ=x', 'QUI', 'QU-_', 'Q===']) expect(canonicalBase64Bytes(bad)).toBeNull();
});

it('routes remote-desktop signaling and control ops onto the control lane while keeping heavy payloads normal', () => {
  for (const op of ['capabilities', 'screens', 'permissions', 'start', 'offer', 'ice', 'heartbeat', 'input', 'stop']) {
    expect(agentNetRequestLane(REMOTE_DESKTOP_CHANNEL, [{ op }]), op).toBe('control');
  }
  for (const op of ['frame', 'clipboardContent', 'windowAction']) {
    expect(agentNetRequestLane(REMOTE_DESKTOP_CHANNEL, [{ op }]), op).toBeUndefined();
  }
});

it('self-heals skewed deadlines in one RTT without running expired invokes and preserves §5.4 deadline protection across wall-clock jumps', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  try {
    const toCallee: Array<{ lane: SessionLane; bytes: Uint8Array }> = [];
    const toCaller: Array<{ lane: SessionLane; bytes: Uint8Array }> = [];
    let onCalleeData: (lane: SessionLane, bytes: Uint8Array) => void = () => undefined;
    let onCallerData: (lane: SessionLane, bytes: Uint8Array) => void = () => undefined;
    const ran: Array<{ id: string; channel: string }> = [];

    const caller = new SessionPeer({
      laneFor: () => 'normal',
      wire: {
        write: (lane, bytes) => { toCallee.push({ lane, bytes }); },
        bufferedAmount: 0,
        onData: (handler) => { onCallerData = handler; },
      },
    });
    const callee = new SessionPeer({
      laneFor: () => 'normal',
      wire: {
        write: (lane, bytes) => { toCaller.push({ lane, bytes }); },
        bufferedAmount: 0,
        onData: (handler) => { onCalleeData = handler; },
      },
      onOpen: (id) => { callee.accept(id, { accepted: true }); },
      onRequest: (req) => {
        ran.push({ id: req.id, channel: req.channel });
        callee.respond(req.id, { ok: true, result: req.channel });
      },
    });

    const flushToCallee = () => {
      for (const frame of toCallee.splice(0)) onCalleeData(frame.lane, frame.bytes);
    };
    const flushToCaller = () => {
      for (const frame of toCaller.splice(0)) onCallerData(frame.lane, frame.bytes);
    };

    const opened = caller.open({}, 10_000);
    flushToCallee();
    vi.advanceTimersByTime(4_000);
    flushToCaller();
    await expect(opened).resolves.toEqual({ accepted: true });

    const skewed = caller.request('test:skewed', [], { timeoutMs: 1_000 });
    flushToCallee();
    expect(ran).toEqual([]);
    flushToCaller();
    await expect(skewed).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });

    const healed = caller.request('test:healed', [], { timeoutMs: 1_000 });
    flushToCallee();
    flushToCaller();
    await expect(healed).resolves.toEqual({ ok: true, result: 'test:healed' });
    expect(ran.map((r) => r.channel)).toEqual(['test:healed']);

    vi.setSystemTime(Date.now() + 30_000);
    const lateWrite = caller.request('write:after-ntp-jump', [], { timeoutMs: 20 });
    vi.advanceTimersByTime(100);
    await expect(lateWrite).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
    for (const frame of toCallee.splice(0).filter((f) => f.lane === 'normal')) onCalleeData(frame.lane, frame.bytes);
    expect(ran.map((r) => r.channel)).toEqual(['test:healed']);
    flushToCaller();

    const onTimeWrite = caller.request('write:on-time', [], { timeoutMs: 1_000 });
    flushToCallee();
    flushToCaller();
    await expect(onTimeWrite).resolves.toEqual({ ok: true, result: 'write:on-time' });
    expect(ran.map((r) => r.channel)).toEqual(['test:healed', 'write:on-time']);

    const remoteClockLagMs = 30_000;
    const realNow = performance.now.bind(performance);
    const slowAfterRemoteSleep = caller.request('test:slow-after-remote-sleep', [], { timeoutMs: 10_000 });
    const reqFrames = toCallee.splice(0);
    vi.advanceTimersByTime(3_000);
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() - remoteClockLagMs);
    try {
      for (const frame of reqFrames) onCalleeData(frame.lane, frame.bytes);
    } finally {
      nowSpy.mockRestore();
    }
    flushToCaller();
    await expect(slowAfterRemoteSleep).resolves.toEqual({ ok: true, result: 'test:slow-after-remote-sleep' });

    const lateAfterRemoteSleep = caller.request('write:late-after-remote-sleep', [], { timeoutMs: 20 });
    vi.advanceTimersByTime(100);
    await expect(lateAfterRemoteSleep).resolves.toMatchObject({ ok: false, error: { code: 'INVOKE_TIMEOUT' } });
    const lateNormalFrames = toCallee.splice(0).filter((f) => f.lane === 'normal');
    const nowSpy2 = vi.spyOn(performance, 'now').mockImplementation(() => realNow() - remoteClockLagMs);
    try {
      for (const frame of lateNormalFrames) onCalleeData(frame.lane, frame.bytes);
    } finally {
      nowSpy2.mockRestore();
    }
    expect(ran.map((r) => r.channel)).toEqual(['test:healed', 'write:on-time', 'test:slow-after-remote-sleep']);
  } finally {
    vi.useRealTimers();
  }
});

it('round-trips large multibyte inline and body payloads and base64-encodes non-zero byteOffset subarrays', () => {
  const bodies = new Map<number, Uint8Array[]>();
  const wire: Record<SessionLane, Uint8Array[]> = { control: [], normal: [], background: [] };
  const delivered: unknown[] = [];
  const sender = new SessionLanes({
    write: (lane, bytes) => wire[lane].push(bytes),
    openBody: (_lane, key) => {
      const chunks: Uint8Array[] = [];
      bodies.set(key, chunks);
      return {
        write(chunk) { chunks.push(chunk.slice()); },
        finish() {},
        abandon() { bodies.delete(key); },
      };
    },
    deliver() {},
    onError(error) { throw error; },
  });
  const receiver = new SessionLanes({
    write() {},
    deliver: (message) => { delivered.push(message); },
    onError(error) { throw error; },
  });

  const inlinePayload = { text: 'inline-你好-😀-'.repeat(40) };
  const bodyPayload = { text: 'body-中文内容-🎉-'.repeat(5_000) };
  sender.send('normal', 'push', inlinePayload);
  sender.send('normal', 'result', bodyPayload, { id: 'call-body-1' });

  expect(bodies.size).toBe(1);
  for (const [key, chunks] of bodies) {
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    receiver.receiveBody(key, new Uint8Array(merged));
    receiver.receiveBody(key, null);
  }
  const laneBytes = Buffer.concat(wire.normal.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  receiver.receive('normal', new Uint8Array(laneBytes));
  expect(delivered).toEqual([inlinePayload, bodyPayload]);

  const backing = new Uint8Array([0, 1, 2, 0x61, 0x62, 0x63, 0x64, 9, 9]);
  const slice = backing.subarray(3, 7);
  expect(slice.byteOffset).toBe(3);
  expect(base64Codec({ Buffer }).base64Of(slice)).toBe(Buffer.from('abcd').toString('base64'));
});

it('detaches small buffered body and lane chunks from oversized backing ArrayBuffers', () => {
  const receiver = new SessionLanes({
    write() {},
    deliver() {},
    onError(error) { throw error; },
  });
  const bigBacking = new Uint8Array(64 * 1024);
  bigBacking.set([0, 0, 0, 100, 1, 2, 3, 4], 1024);
  const smallLaneSlice = bigBacking.subarray(1024, 1032);
  receiver.receive('normal', smallLaneSlice);
  const laneChunks = (receiver as unknown as { inbound: Array<{ chunks: Uint8Array[] }> }).inbound[1].chunks;
  expect(laneChunks).toHaveLength(1);
  expect(laneChunks[0].buffer.byteLength).toBe(8);

  const smallBodySlice = bigBacking.subarray(2048, 2064);
  receiver.receiveBody(42, smallBodySlice);
  const bodyChunks = (receiver as unknown as { inboundBodies: Map<number, { chunks: Uint8Array[] }> }).inboundBodies.get(42)!.chunks;
  expect(bodyChunks).toHaveLength(1);
  expect(bodyChunks[0].buffer.byteLength).toBe(16);
});

it('cleans up inboundLane when onRequest throws synchronously or rejects asynchronously', async () => {
  let toCallee!: (lane: SessionLane, bytes: Uint8Array) => void;
  let toCaller!: (lane: SessionLane, bytes: Uint8Array) => void;
  const caller = new SessionPeer({
    laneFor: () => 'normal',
    wire: {
      write: (lane, bytes) => toCallee(lane, bytes),
      bufferedAmount: 0,
      onData: (handler) => { toCaller = handler; },
    },
  });
  const callee = new SessionPeer({
    laneFor: () => 'normal',
    wire: {
      write: (lane, bytes) => toCaller(lane, bytes),
      bufferedAmount: 0,
      onData: (handler) => { toCallee = handler; },
    },
    onRequest: (request) => {
      if (request.channel === 'sync-throw') throw new Error('sync boom');
      if (request.channel === 'async-reject') return Promise.reject(new Error('async boom'));
    },
  });
  void caller.request('sync-throw', [], { id: 'req-sync' });
  void caller.request('async-reject', [], { id: 'req-async' });
  await Promise.resolve();
  await Promise.resolve();
  const inboundLane = (callee as unknown as { inboundLane: Map<string, SessionLane> }).inboundLane;
  expect(inboundLane.size).toBe(0);
  caller.dispose('done');
  callee.dispose('done');
});

it('admits playback despite blocked background work and leaves space for task reads', async () => {
  vi.useFakeTimers();
  const { caller, callee, requests } = bodyPeers();
  const { links } = watchWorkerReads(caller, 'relay');
  const pending = Array.from({ length: 4 }, () =>
    links.invoke('peer', { channel: 'test:background', args: [] }, 30_000, { background: true }));
  const dispatched: string[] = [];
  for (let i = 0; i < 8; ++i) {
    pending.push(links.invoke('peer', { channel: 'device-link:media:fetch', args: [{
      prepareOnly: true, metadataOnly: true, playbackRange: { start: i, end: i, version: 'a'.repeat(64) },
    }] }, 30_000, { beforeDispatch: () => dispatched.push(String(i)) }));
  }
  pending.push(links.invoke('peer', { channel: 'local-db:messages:view', args: ['task', { before: 'cursor' }] },
    30_000, { beforeDispatch: () => dispatched.push('task') }));
  expect(dispatched).toEqual(['0', '1', '2', '3', '4', '5', 'task']);
  for (let i = 0; i < pending.length; ++i) {
    callee.respond(requests[i], { ok: true, result: { ok: true, result: null } });
    await vi.advanceTimersByTimeAsync(0);
  }
  await Promise.all(pending);
  links.stop();
});

it('sends only an explicitly demanded mobile playback interval outside the background lane', async () => {
  const { caller, callee, requests } = bodyPeers();
  const spy = vi.spyOn(caller, 'request');
  const links = new AgentNetSessionLinks({
    session: () => caller, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => 'relay', rttMs: () => 380, log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const payload = { channel: 'device-link:media:fetch', args: [{
    url: 'xdt-video://cache/clip.mp4', prepareOnly: true, metadataOnly: true,
    playbackRange: { start: 131072, end: 393215, version: 'd'.repeat(64) },
  }] };
  for (const [diagnosticSource, background] of [['mobile', false], ['mobile', undefined], ['mobile', true], [undefined, false]] as const) {
    const pending = links.invoke('peer', payload, 30_000, { diagnosticSource, background, noResultCache: true });
    await vi.waitFor(() => expect(requests.length).toBe(1));
    callee.respond(requests.shift()!, { ok: true, result: { ok: true, result: 'video' } });
    expect(await pending).toMatchObject({ ok: true, result: 'video' });
  }
  expect(spy.mock.calls.map(call => call[2]?.lane ?? agentNetSessionLane(call[0], call[2]?.background)))
    .toEqual(['normal', 'background', 'background', 'background']);
  links.stop();
});

it('rechecks playback demand on admission and never resends a previously dispatched block', async () => {
  vi.useFakeTimers();
  const { caller, callee, requests } = bodyPeers();
  const spy = vi.spyOn(caller, 'request');
  const links = new AgentNetSessionLinks({
    session: () => caller, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => 'relay', rttMs: () => 380, log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  let demand = false;
  const pending = Array.from({ length: 7 }, (_, index) =>
    links.invoke('peer', { channel: 'device-link:media:fetch', args: [{
      prepareOnly: true, metadataOnly: true, playbackRange: { start: index, end: index, version: 'a'.repeat(64) },
    }] }, 30_000, { diagnosticSource: 'mobile', playbackDemand: () => demand, noResultCache: true }));
  expect(spy).toHaveBeenCalledTimes(6);
  demand = true;
  for (let i = 0; i < pending.length; ++i) {
    callee.respond(requests[i], { ok: true, result: { ok: true, result: null } });
    await vi.advanceTimersByTimeAsync(0);
  }
  await Promise.all(pending);
  expect(spy.mock.calls.map(call => call[2]?.lane ?? agentNetSessionLane(call[0], call[2]?.background)))
    .toEqual([...Array(6).fill('background'), 'normal']);
  links.stop();
});

it('keeps remote-agent HTTP replies within the bulk cap so push and poll dispatch immediately', async () => {
  vi.useFakeTimers();
  const { caller, callee, requests } = bodyPeers();
  const { links } = watchWorkerReads(caller, 'relay');
  const dispatched: string[] = [];
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < 12; ++i) {
    pending.push(links.invoke('peer', {
      channel: 'maker:remote-agent:v1',
      args: [{ op: 'reply', runId: 'run', requestId: `req-${i}`, payload: { json: { type: 'http', status: 200, headers: [] } } }],
    }, 30_000, { beforeDispatch: () => dispatched.push(`reply-${i}`) }));
  }
  pending.push(links.invoke('peer', {
    channel: 'maker:remote-agent:v1',
    args: [{ op: 'push', runId: 'run', seq: 1, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] }],
  }, 30_000, { beforeDispatch: () => dispatched.push('push') }));
  pending.push(links.invoke('peer', {
    channel: 'maker:remote-agent:v1',
    args: [{ op: 'poll', runs: [{ runId: 'run', cursor: 0 }] }],
  }, 30_000, { beforeDispatch: () => dispatched.push('poll') }));
  expect(dispatched).toEqual(['reply-0', 'reply-1', 'reply-2', 'reply-3', 'reply-4', 'reply-5', 'push', 'poll']);
  for (let i = 0; i < pending.length; ++i) {
    callee.respond(requests[i], { ok: true, result: { ok: true, result: {} } });
    await vi.advanceTimersByTimeAsync(0);
  }
  await Promise.all(pending);
  links.stop();
});
