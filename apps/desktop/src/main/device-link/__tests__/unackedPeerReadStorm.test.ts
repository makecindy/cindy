import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  DeviceLinkClient,
  DeviceLinkError,
  PROTOCOL_VERSION,
  encodeReliableFrames,
  parseTransportPayload,
  type Envelope,
  type WsLike,
} from '@cindy/device-link';
import { ensureInvokeLinkReady } from '../linkRecovery';
import { createResponsivenessTracker, deviceResponsivenessProbe } from '../responsivenessTracker';

type Mode = 'healthy' | 'delivering';
const PEER = 'peer-slow';
const HEALTHY = 'peer-healthy';
const MINUTE = 60_000;

class RelaySocket implements WsLike {
  bufferedAmount = 0;
  route: 'direct' | 'relay' | null = 'relay';
  pathTo(): 'direct' | 'relay' | null { return this.route; }
  sent: Envelope[] = [];
  private handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  constructor(private readonly onSent: (env: Envelope) => void) {}
  send(data: string): void {
    const env = JSON.parse(data) as Envelope;
    this.sent.push(env);
    this.onSent(env);
  }
  close(code = 1000): void { this.emit('close', code); }
  terminate(): void {}
  on(event: string, cb: (...args: never[]) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb as (...args: unknown[]) => void]);
  }
  emit(event: string, ...args: unknown[]): void { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
  push(env: Omit<Envelope, 'v'>): void {
    this.emit('message', { toString: () => JSON.stringify({ v: PROTOCOL_VERSION, ...env }) });
  }
}

vi.setConfig({ testTimeout: 60_000 });
const FAKED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] as const;
vi.useFakeTimers({ toFake: [...FAKED] });
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKED] }); });
afterEach(() => { vi.useRealTimers(); });

function lab({ probeOnAck = true } = {}) {
  const modes = new Map<string, Mode>([[PEER, 'healthy'], [HEALTHY, 'healthy']]);
  const invokes = new Map<string, Set<string>>();
  const streams = new Map<string, number>();
  let socket!: RelaySocket;
  const reply = (fn: () => void) => { setTimeout(fn, 20); };
  const onSent = (env: Envelope): void => {
    if (env.kind === 'ping') return reply(() => socket.push({ kind: 'pong' }));
    const dst = env.dst;
    const mode = dst ? modes.get(dst) : undefined;
    if (!dst || !mode) return;
    if (env.kind === 'link-open') {
      return reply(() => socket.push({ kind: 'link-accept', src: dst, id: env.id, payload: {
        appVersion: '1', allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
        transportStreamId: `${dst}-stream${streams.get(dst) ?? ''}`, transportBaseSeq: 1,
      } }));
    }
    if (env.kind !== 'invoke' || !env.id) return;
    invokes.set(dst, (invokes.get(dst) ?? new Set()).add(env.id));
    if (mode !== 'healthy') return;
    const meta = parseTransportPayload(env.payload)?.meta;
    reply(() => {
      if (meta) socket.push({ kind: 'push', src: dst, payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: meta.streamId, ackSeq: meta.seq } } });
      socket.push({ kind: 'invoke-result', src: dst, id: env.id, payload: { ok: true, result: [] } });
    });
  };
  const client = new DeviceLinkClient({
    getWsUrl: () => 'ws://fixture',
    getToken: async () => 'fixture',
    getHello: () => ({ deviceName: 'fixture', platform: 'darwin', appVersion: '1', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => {
      socket = new RelaySocket(onSent);
      setTimeout(() => {
        socket.emit('open');
        socket.push({ kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'self', userId: 'fixture' } });
      }, 0);
      return socket;
    },
    timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 },
    peerResetReadRetry: true,
    peerFailurePolicy: 'isolate-outbound',
    reliablePeerTransport: () => true,
  });
  const open = (peer: string) => client.openLink(peer, { controllerName: 'fixture', protocolVersion: PROTOCOL_VERSION, appVersion: '1' });
  const invoke = async (peer: string, channel: string, args: unknown[], background: boolean, timeoutMs = 30_000) => {
    await ensureInvokeLinkReady(() => client.needsLinkRecovery(peer), () => open(peer), () => {});
    return client.invoke(peer, { channel, args }, timeoutMs, { background });
  };
  const opened = vi.fn();
  const probes: number[] = [];
  const tracker = createResponsivenessTracker({
    confirmRelayForTimeout: () => client.confirmRelayForPeerTimeout(),
    isPeerDeliveringTraffic: (peer, elapsedMs) => {
      const ago = client.getPeerLinkSnapshots().find(row => row.deviceId === peer)?.receivedAgoMs ?? null;
      return ago !== null && ago <= 5_000 && (elapsedMs <= 0 || ago < elapsedMs);
    },
    probeInvoke: peer => {
      probes.push(performance.now());
      const probe = deviceResponsivenessProbe(peer);
      return invoke(peer, probe.channel, probe.args, false);
    },
    recoverLink: open,
    isProbeEligible: () => true,
    onUnresponsiveChanged: opened,
    now: () => performance.now(),
  });
  if (probeOnAck) client.onPeerAckAdvanced(peer => tracker.notePeerSendProgress(peer));
  const probing = setInterval(() => tracker.probeTick(), 5_000);
  let running = true;
  const outcomes: { peer: string; at: number; code: string }[] = [];
  const reader = (peer: string, channel: string, args: unknown[], background: boolean) => {
    const read = async () => {
      if (!running) return;
      try {
        await tracker.guardInvoke(peer, channel, () => invoke(peer, channel, args, background));
        outcomes.push({ peer, at: performance.now(), code: 'ok' });
      } catch (error) {
        outcomes.push({ peer, at: performance.now(), code: error instanceof DeviceLinkError ? error.code : 'OTHER' });
      }
      setTimeout(() => void read(), 10_000);
    };
    void read();
  };
  return {
    client, tracker, opened, probes, streams, modes, invokes, outcomes, open, reader, invoke,
    socket: () => socket,
    deliver: (peer: string) => setInterval(() => {
      if (modes.get(peer) === 'delivering') socket.push({ kind: 'push', src: peer, payload: { channel: 'maker:event', payload: { sessionId: 'fixture' } } });
    }, 4_000),
    close() { running = false; clearInterval(probing); client.stop(); },
  };
}

const BACKGROUND = ['local-db:sessions:list', 'maker:remote-resources:list', 'maker:remote-resources:manifest', 'maker:recent-workdirs'];
const FOREGROUND = ['maker:model-catalog', 'local-db:messages:view', 'local-db:sessions:get', 'maker:input:get'];

async function start(h: ReturnType<typeof lab>, peers = [PEER]) {
  h.client.start();
  await vi.advanceTimersByTimeAsync(10);
  const ready = Promise.all(peers.map(peer => h.open(peer)));
  await vi.advanceTimersByTimeAsync(50);
  await ready;
}

async function sample(h: ReturnType<typeof lab>, peer = PEER) {
  const at = performance.now();
  const written = h.invokes.get(peer)?.size ?? 0;
  await vi.advanceTimersByTimeAsync(MINUTE);
  const seen = h.outcomes.filter(row => row.peer === peer && row.at >= at);
  return {
    requests: (h.invokes.get(peer)?.size ?? 0) - written,
    backpressure: seen.filter(row => row.code === 'BACKPRESSURE').length,
    ok: seen.filter(row => row.code === 'ok').length,
  };
}

async function leaveUnacked(h: ReturnType<typeof lab>, batches: number[], timeoutMs = 30_000) {
  for (const count of batches) {
    const filling = Array.from({ length: count }, (_, i) => h.invoke(PEER, 'maker:input:get', [count, i], false, timeoutMs).catch(() => null));
    await vi.advanceTimersByTimeAsync(timeoutMs + 100);
    await Promise.all(filling);
  }
}

const heldFor = (error: unknown) => (error as DeviceLinkError).awaitingPeerAckMs;

const unsent = (h: ReturnType<typeof lab>, timeoutMs?: number) => h.invoke(PEER, 'local-db:sessions:get', ['late', timeoutMs], false, timeoutMs).catch((error: unknown) => error);

it('stops re-reading a peer that keeps pushing but never acknowledges, then resumes once it answers', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h, [PEER, HEALTHY]);
    h.modes.set(PEER, 'delivering');
    for (const [i, channel] of BACKGROUND.entries()) h.reader(PEER, channel, [i], true);
    for (const channel of FOREGROUND) h.reader(PEER, channel, ['x'], false);
    h.reader(HEALTHY, 'local-db:sessions:list', [0], true);
    const minutes = [];
    for (let minute = 0; minute < 4; minute++) minutes.push(await sample(h));
    expect(h.tracker.isUnresponsive(PEER)).toBe(true);
    for (const minute of minutes.slice(2)) {
      expect(minute.backpressure).toBe(0);
      expect(minute.requests).toBeLessThanOrEqual(2);
    }
    expect(h.tracker.isUnresponsive(HEALTHY)).toBe(false);
    expect(h.outcomes.filter(row => row.peer === HEALTHY).every(row => row.code === 'ok')).toBe(true);
    h.modes.set(PEER, 'healthy');
    const recovered = [await sample(h), await sample(h)];
    expect(h.tracker.isUnresponsive(PEER)).toBe(false);
    expect(recovered.at(-1)!.ok).toBeGreaterThan(20);
  } finally { clearInterval(delivering); h.close(); }
});

it('keeps failures bounded while the peer keeps alternating between stalled and answering', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    for (const [i, channel] of BACKGROUND.entries()) h.reader(PEER, channel, [i], true);
    for (const channel of FOREGROUND) h.reader(PEER, channel, ['x'], false);
    const cycles = [];
    for (let cycle = 0; cycle < 2; cycle++) {
      h.modes.set(PEER, 'delivering');
      const stalled = [await sample(h), await sample(h), await sample(h)];
      h.modes.set(PEER, 'healthy');
      const answering = [await sample(h), await sample(h)];
      cycles.push({ backpressure: [...stalled, ...answering].reduce((sum, minute) => sum + minute.backpressure, 0), ok: answering[1]!.ok });
    }
    for (const cycle of cycles) {
      expect(cycle.backpressure).toBeLessThanOrEqual(12);
      expect(cycle.ok).toBeGreaterThan(20);
    }
  } finally { clearInterval(delivering); h.close(); }
});

it('marks an unsent request only when the peer has held the send window for the whole request budget', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const blocked = Promise.all([unsent(h), unsent(h, 2 * MINUTE)]);
    await vi.advanceTimersByTimeAsync(10_100);
    const [overdue, patient] = await blocked;
    expect(overdue).toMatchObject({ code: 'BACKPRESSURE', inFlight: false, awaitingPeerAckMs: expect.any(Number) });
    expect(patient).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(patient)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('starts the wait over when the link is reopened, so time spent offline is not held against the peer', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    void h.invoke(PEER, 'maker:input:get', ['patient'], false, 5 * MINUTE).catch(() => null);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    h.socket().push({ kind: 'link-close', src: PEER, payload: { reason: 'transport-timeout' } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    const reopened = h.open(PEER);
    await vi.advanceTimersByTimeAsync(50);
    await reopened;
    const blocked = Promise.all(Array.from({ length: 12 }, (_, i) => h.invoke(PEER, 'local-db:sessions:get', [i], false).catch((error: unknown) => error)));
    await vi.advanceTimersByTimeAsync(31_000);
    const held = (await blocked).filter(error => (error as DeviceLinkError).code === 'BACKPRESSURE');
    expect(held.length).toBeGreaterThan(0);
    for (const error of held) expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('recognises list reads that share one request, so a screen that only refreshes lists also stops', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const lists = Promise.all([0, 0].map(limit => h.invoke(PEER, 'local-db:sessions:list', [limit], true).catch((error: unknown) => error)));
    await vi.advanceTimersByTimeAsync(10_100);
    for (const error of await lists) expect(error).toMatchObject({ code: 'BACKPRESSURE', awaitingPeerAckMs: expect.any(Number) });
    const brief = h.invoke(PEER, 'local-db:sessions:list', [1], true).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const patient = h.invoke(PEER, 'local-db:sessions:list', [1], true, 5 * MINUTE).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await brief).toMatchObject({ code: 'BACKPRESSURE', awaitingPeerAckMs: expect.any(Number) });
    expect(await patient).toMatchObject({ code: 'BACKPRESSURE' });
    expect(heldFor(await patient)).toBeUndefined();
    for (const [i, channel] of BACKGROUND.entries()) h.reader(PEER, channel, [i], true);
    await sample(h);
    expect(h.tracker.isUnresponsive(PEER)).toBe(true);
    await sample(h);
    expect((await sample(h)).backpressure).toBe(0);
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame the peer when its send window and the local socket are both full', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    h.socket().bufferedAmount = 700 * 1024;
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame a peer that has just released the window but whose room is not used yet', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const written = h.socket().sent.flatMap(env => parseTransportPayload(env.payload)?.meta ?? []);
    const blocked = Promise.all(Array.from({ length: 12 }, () => unsent(h)));
    await vi.advanceTimersByTimeAsync(9_999);
    h.socket().push({ kind: 'push', src: PEER, payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
      payload: { streamId: written.at(-1)!.streamId, ackSeq: 12 } } });
    await vi.advanceTimersByTimeAsync(31_000);
    const expired = (await blocked).filter(error => (error as DeviceLinkError).code === 'BACKPRESSURE');
    expect(expired.length).toBeGreaterThan(0);
    for (const error of expired) expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame the peer when the socket cannot report its own backlog', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    Object.defineProperty(h.socket(), 'bufferedAmount', { value: undefined });
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

function attachDirect(h: ReturnType<typeof lab>, bytesPerFrame: number | undefined = 0) {
  const state = { sent: 0 };
  const handle = h.client.attachDirectPath(PEER, {
    send: () => { state.sent++; },
    get bufferedAmount() { return bytesPerFrame === undefined ? undefined : state.sent * bytesPerFrame; },
    close: () => {},
  });
  return { ...handle, state };
}

const acknowledge = (h: ReturnType<typeof lab>, ackSeq: number) => {
  const { streamId } = h.socket().sent.flatMap(env => parseTransportPayload(env.payload)?.meta ?? []).at(-1)!;
  h.socket().push({ kind: 'push', src: PEER, payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq } } });
};

const readList = (h: ReturnType<typeof lab>, limit: number) => h.tracker
  .guardInvoke(PEER, 'local-db:sessions:list', () => h.invoke(PEER, 'local-db:sessions:list', [limit], false))
  .catch((error: unknown) => error);

it.each([0, 90 * 1024])('does not carry the wait on the relay over to a direct path attached just before the deadline (%i bytes queued per frame)', async (bytesPerFrame) => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.socket().route = null;
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const lists = Promise.all([1, 2, 3].map(limit => readList(h, limit)));
    await vi.advanceTimersByTimeAsync(9_900);
    const direct = attachDirect(h, bytesPerFrame);
    await vi.advanceTimersByTimeAsync(200);
    expect(direct.state.sent).toBeGreaterThan(0);
    for (const error of await lists) {
      expect(error).toMatchObject({ code: 'BACKPRESSURE' });
      expect(heldFor(error)).toBeUndefined();
    }
    expect(h.tracker.isUnresponsive(PEER)).toBe(false);
  } finally { clearInterval(delivering); h.close(); }
});

it('does not carry the wait on a direct path over to the relay after it closes', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.socket().route = null;
    h.modes.set(PEER, 'delivering');
    const direct = attachDirect(h);
    await leaveUnacked(h, [12, 4], 500);
    await vi.advanceTimersByTimeAsync(300);
    expect(direct.state.sent).toBeGreaterThanOrEqual(16);
    const blocked = unsent(h, 1_000);
    await vi.advanceTimersByTimeAsync(500);
    direct.closed();
    await vi.advanceTimersByTimeAsync(600);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it.each([
  ['is empty', 0, true],
  ['is backed up on this computer', 90 * 1024, false],
  ['cannot report its backlog', undefined, false],
])('blames a silent peer on a direct path only when the channel buffer %s: %s bytes per frame', async (_label, bytesPerFrame, blamed) => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    const handle = h.client.attachDirectPath(PEER, { send: () => {}, bufferedAmount: bytesPerFrame && bytesPerFrame * 8, close: () => {} });
    await leaveUnacked(h, [12, 4], 500);
    const blocked = unsent(h, 1_000);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(handle.isActive()).toBe(true);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error) !== undefined).toBe(blamed);
  } finally { clearInterval(delivering); h.close(); }
});

it.each([['relay', 'direct'], ['direct', 'relay']] as const)('starts the wait over when the socket itself moves from %s to %s', async (from, to) => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.socket().route = from;
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4], 500);
    const interrupted = unsent(h, 1_000);
    await vi.advanceTimersByTimeAsync(900);
    h.socket().route = to;
    await vi.advanceTimersByTimeAsync(200);
    expect(heldFor(await interrupted)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MINUTE);
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const held = heldFor(await blocked);
    expect(held).toBeGreaterThanOrEqual(30_000);
    expect(held).toBeLessThanOrEqual(MINUTE + 10_200);
  } finally { clearInterval(delivering); h.close(); }
});

it('starts the wait over when the peer restarts with a new stream on the same connection', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    for (let k = 0; k < 11; k++) void h.invoke(PEER, 'maker:input:get', ['live', k], false, 30 * MINUTE).catch(() => null);
    await leaveUnacked(h, [1, 1, 1, 1, 1], 7_000);
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(5_000);
    h.streams.set(PEER, 2);
    const reopened = h.open(PEER);
    await vi.advanceTimersByTimeAsync(5_100);
    await reopened;
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame a peer whose large reply is still arriving on the direct path', async () => {
  const h = lab();
  const reply = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: PEER, dst: 'self', id: 'bulk',
    payload: { ok: true, result: 'x'.repeat(3_900_000) } }, `${PEER}-stream`, 1);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    const direct = attachDirect(h);
    await leaveUnacked(h, [12, 4], 500);
    direct.receive(JSON.stringify(reply[0]));
    const blocked = unsent(h, 1_000);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(direct.isActive()).toBe(true);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { h.close(); }
});

it('still blames a peer that stays silent for a whole request budget after the path changed', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    attachDirect(h);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeGreaterThanOrEqual(30_000);
    expect(heldFor(error)).toBeLessThan(MINUTE + 10_100);
  } finally { clearInterval(delivering); h.close(); }
});

it('counts one failed list request once however many screens were waiting for it', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const shared = Promise.all([0, 0, 0, 0].map(limit => readList(h, limit)));
    await vi.advanceTimersByTimeAsync(10_100);
    for (const error of await shared) expect(heldFor(error)).toBeGreaterThanOrEqual(30_000);
    expect(h.tracker.isUnresponsive(PEER)).toBe(false);
    const separate = Promise.all([1, 2].map(limit => readList(h, limit)));
    await vi.advanceTimersByTimeAsync(10_100);
    for (const error of await separate) expect(heldFor(error)).toBeGreaterThanOrEqual(30_000);
    expect(h.tracker.isUnresponsive(PEER)).toBe(true);
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame a peer that acknowledged something just before the deadline', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const blocked = Promise.all(Array.from({ length: 4 }, () => unsent(h)));
    await vi.advanceTimersByTimeAsync(9_900);
    acknowledge(h, 1);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const expired = (await blocked).filter(error => (error as DeviceLinkError).code === 'BACKPRESSURE');
    expect(expired).toHaveLength(3);
    for (const error of expired) expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

async function openThenDisturb(h: ReturnType<typeof lab>, rounds: number) {
  await start(h);
  h.modes.set(PEER, 'delivering');
  await leaveUnacked(h, [12, 4]);
  const lists = Promise.all([1, 2, 3].map(limit => readList(h, limit)));
  await vi.advanceTimersByTimeAsync(10_100);
  await lists;
  expect(h.tracker.isUnresponsive(PEER)).toBe(true);
  const progress = vi.fn();
  h.client.onPeerSendProgress(progress);
  const since = performance.now();
  for (let i = 0; i < rounds; i++) {
    void h.open(PEER).catch(() => null);
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(progress.mock.calls.length).toBeGreaterThan(rounds / 2);
  return h.probes.map(at => Math.round(at - since));
}

it('keeps the normal probe backoff while handshakes and withdrawn requests make progress without an acknowledgement', async () => {
  const runs: number[][] = [];
  for (const probeOnAck of [true, false]) {
    const h = lab({ probeOnAck });
    const delivering = h.deliver(PEER);
    try { runs.push(await openThenDisturb(h, 24)); } finally { clearInterval(delivering); h.close(); }
  }
  expect(runs[0]!.length).toBeGreaterThanOrEqual(3);
  expect(runs[0]).toEqual(runs[1]);
});

it('probes before the backoff ends once the peer really acknowledges', async () => {
  for (const probeOnAck of [true, false]) {
    const h = lab({ probeOnAck });
    const delivering = h.deliver(PEER);
    try {
      await openThenDisturb(h, 11);
      const before = h.probes.length;
      acknowledge(h, 1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.probes.length - before).toBe(probeOnAck ? 1 : 0);
    } finally { clearInterval(delivering); h.close(); }
  }
});

it('does not blame the peer for a congested local socket', async () => {
  const h = lab();
  const delivering = h.deliver(PEER);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12]);
    h.socket().bufferedAmount = 700 * 1024;
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(delivering); h.close(); }
});

it('does not blame a peer whose large reply is still arriving ahead of its acknowledgements', async () => {
  const h = lab();
  const reply = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: PEER, id: 'bulk',
    payload: { ok: true, result: 'x'.repeat(3_900_000) } }, `${PEER}-stream`, 1);
  let next = 0;
  const chunks = setInterval(() => { if (h.modes.get(PEER) === 'delivering' && next < reply.length - 1) h.socket().push(reply[next++]!); }, 2_500);
  try {
    await start(h);
    h.modes.set(PEER, 'delivering');
    await leaveUnacked(h, [12, 4]);
    const blocked = unsent(h);
    await vi.advanceTimersByTimeAsync(10_100);
    const error = await blocked;
    expect(error).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(heldFor(error)).toBeUndefined();
  } finally { clearInterval(chunks); h.close(); }
});
