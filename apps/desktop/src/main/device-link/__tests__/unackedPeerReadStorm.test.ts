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

const FAKED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] as const;
vi.useFakeTimers({ toFake: [...FAKED] });
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKED] }); });
afterEach(() => { vi.useRealTimers(); });

function lab() {
  const modes = new Map<string, Mode>([[PEER, 'healthy'], [HEALTHY, 'healthy']]);
  const invokes = new Map<string, Set<string>>();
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
        transportStreamId: `${dst}-stream`, transportBaseSeq: 1,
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
  const tracker = createResponsivenessTracker({
    confirmRelayForTimeout: () => client.confirmRelayForPeerTimeout(),
    isPeerDeliveringTraffic: (peer, elapsedMs) => {
      const ago = client.getPeerLinkSnapshots().find(row => row.deviceId === peer)?.receivedAgoMs ?? null;
      return ago !== null && ago <= 5_000 && (elapsedMs <= 0 || ago < elapsedMs);
    },
    probeInvoke: peer => {
      const probe = deviceResponsivenessProbe(peer);
      return invoke(peer, probe.channel, probe.args, false);
    },
    recoverLink: open,
    isProbeEligible: () => true,
    onUnresponsiveChanged: opened,
    now: () => performance.now(),
  });
  client.onPeerSendProgress(peer => tracker.notePeerSendProgress(peer));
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
    client, tracker, opened, modes, invokes, outcomes, open, reader, invoke,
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

async function leaveUnacked(h: ReturnType<typeof lab>, batches: number[]) {
  for (const count of batches) {
    const filling = Array.from({ length: count }, (_, i) => h.invoke(PEER, 'maker:input:get', [count, i], false).catch(() => null));
    await vi.advanceTimersByTimeAsync(30_100);
    await Promise.all(filling);
  }
}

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
    expect(patient).toHaveProperty('awaitingPeerAckMs', undefined);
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
    for (const error of held) expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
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
    expect(await patient).toHaveProperty('awaitingPeerAckMs', undefined);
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
    expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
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
    for (const error of expired) expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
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
    expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
  } finally { clearInterval(delivering); h.close(); }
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
    expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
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
    expect(error).toHaveProperty('awaitingPeerAckMs', undefined);
  } finally { clearInterval(chunks); h.close(); }
});
