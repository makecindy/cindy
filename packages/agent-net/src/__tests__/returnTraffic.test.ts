import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_PEER_CHANNEL, REMOTE_INVOKE_ALLOWLIST, type DeviceLinkTransferCodec, type InvokeResultPayload } from '@cindy/device-link';
import { AgentNetSessionLinks } from '../session/sessionLinks.js';
import { SessionPeer, type SessionConfig, type SessionHandle, type SessionResult } from '../session/peer.js';
import { serveWorkerSessions, WorkerSessions } from '../session/workerSessions.js';
import type { SessionWire } from '../types.js';

const INDEX = 'maker:schedule:list-sidebar-index-runs';
const PREFIX = 'agent-net return traffic ';
const codec: DeviceLinkTransferCodec = {
  gzipBase64: text => gzipSync(text).toString('base64'),
  gunzipBase64: text => gunzipSync(Buffer.from(text, 'base64')).toString('utf8'),
  contentTag: text => createHash('sha256').update(text).digest('base64url'),
};

function harness() {
  const lines: string[] = [];
  const route = { path: 'relay' as 'direct' | 'relay' | null, fails: false };
  const sink = { fails: false };
  const wire = { bufferedAmount: 0, sent: [] as InvokeResultPayload[], pushed: [] as string[], fails: false };
  const session = {
    get bufferedAmount() { return wire.bufferedAmount; },
    closedReason: null,
    respond: (_id: string, outcome: SessionResult) => {
      if (wire.fails) throw new Error('UNAUTHORIZED');
      if (outcome.ok) wire.sent.push(outcome.result as InvokeResultPayload);
    },
    push: (channel: string) => { wire.pushed.push(channel); },
  } as unknown as SessionHandle;
  const links = new AgentNetSessionLinks({
    session: () => session,
    connectionEpoch: () => 1,
    selfDeviceId: () => 'host-device',
    transferCodec: codec,
    path: () => { if (route.fails) throw new Error('route lookup failed'); return route.path; },
    onReturnTraffic: line => { lines.push(line); if (sink.fails) throw new Error('log write failed'); },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  let sequence = 0;
  const reply = (peer: string, channel: string, result: unknown, transfer?: Record<string, unknown>) => {
    const id = `request-${++sequence}`;
    void links.handlers(peer).onRequest?.({ id, channel, args: [], lane: 'normal', ...(transfer ? { extra: { transfer } } : {}) });
    links.sendInvokeResult(peer, id, { ok: true, result });
    return wire.sent.at(-1)!;
  };
  const summaries = () => lines.map(line => {
    expect(line.startsWith(PREFIX)).toBe(true);
    return JSON.parse(line.slice(PREFIX.length));
  });
  return { links, lines, route, sink, wire, reply, summaries };
}

const rows = (changed = '') => Array.from({ length: 400 }, (_, index) => ({
  sessionId: createHash('sha256').update(`row-${index}`).digest('hex'), title: index === 7 ? `PRIVATE${changed}` : 'PRIVATE',
}));

const PEER = '11111111-aaaa';
const MODES = ['same thread', 'worker'] as const;

function connected(mode: typeof MODES[number]) {
  const lines: string[] = [], asked: string[] = [], wire = { buffered: 0 };
  let session: SessionHandle | null = null;
  const links = new AgentNetSessionLinks({
    session: () => session, connectionEpoch: () => 1, selfDeviceId: () => 'host-device', path: () => 'relay',
    onReturnTraffic: line => lines.push(line), log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  links.onFrame(frame => { asked.push(frame.id!); });
  let toHost!: Parameters<SessionWire['onData']>[0], toCaller!: Parameters<SessionWire['onData']>[0];
  const caller = new SessionPeer({ bodies: true, laneFor: () => 'normal',
    wire: { bufferedAmount: 0, write: (lane, bytes) => toHost(lane, bytes), onData: handler => { toCaller = handler; } } });
  const host = (config: SessionConfig) => new SessionPeer({ bodies: true, laneFor: () => 'normal', ...config.handlers(PEER),
    wire: {
      get bufferedAmount() { return wire.buffered; },
      write: (lane, bytes) => { wire.buffered += bytes.length; toCaller(lane, bytes); },
      onData: handler => { toHost = handler; },
    } });
  const config: SessionConfig = { laneFor: () => 'normal', handlers: peer => links.handlers(peer) };
  if (mode === 'worker') {
    let announce!: (key: string, peer: SessionPeer, device: string) => void, served!: SessionPeer, used!: SessionConfig;
    const main = new WorkerSessions(message => {
      if ((message as { type: string }).type === 'session-call') queueMicrotask(() => worker(message)); else worker(message);
    }, (_key, handle) => { session = handle; });
    const worker = serveWorkerSessions({
      useSessions: value => { used = value; }, session: () => served, onSession: listener => { announce = listener; },
    }, message => { main.receive(message); });
    main.use(config);
    served = host(used);
    announce(PEER, served, PEER);
  } else session = host(config);
  const summary = () => {
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0].slice(PREFIX.length));
  };
  return { links, lines, asked, wire, caller, summary };
}

describe('Agent-Net return traffic summary', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows which channel filled the relay and how each listing was sent', () => {
    const h = harness();
    const full = h.reply('11111111-aaaa', INDEX, rows(), { gzip: 1, delta: 1 });
    const tag = (full as { transfer: { tag: string } }).transfer.tag;
    const delta = h.reply('11111111-aaaa', INDEX, rows('!'), { gzip: 1, delta: 1, ifNoneMatch: tag });
    const nextTag = (delta as { transfer: { tag: string } }).transfer.tag;
    h.reply('11111111-aaaa', INDEX, rows('!'), { gzip: 1, delta: 1, ifNoneMatch: nextTag });
    h.wire.bufferedAmount = 900_000;
    h.reply('11111111-aaaa', FILE_PEER_CHANNEL, 'A'.repeat(350_000));
    h.links.sendPush('11111111-aaaa', 'maker:event', { text: 'PRIVATE' });

    vi.advanceTimersByTime(29_999);
    expect(h.lines).toEqual([]);
    vi.advanceTimersByTime(1);

    const [summary, ...others] = h.summaries();
    expect(others).toEqual([]);
    expect(summary).toMatchObject({
      dst: '11111111', path: 'relay', elapsedMs: 30_000, maxWaitingBytes: 900_000, maxBufferedBytes: 900_000,
      total: { full: 2, delta: 1, notModified: 1, push: 1 },
      channels: { [INDEX]: { full: 1, delta: 1, notModified: 1 }, [FILE_PEER_CHANNEL]: { full: 1 }, 'maker:event': { push: 1 } },
    });
    expect(Object.keys(summary.channels)[0]).toBe(FILE_PEER_CHANNEL);
    expect(summary.channels[FILE_PEER_CHANNEL].approxBytes).toBeGreaterThanOrEqual(350_000);
    expect(summary.total.approxBytes).toBe(
      Object.values<{ approxBytes: number }>(summary.channels).reduce((sum, counts) => sum + counts.approxBytes, 0),
    );
    expect(h.lines[0]).not.toContain('PRIVATE');
  });

  it('writes nothing while idle and flushes the open window on stop', () => {
    const h = harness();
    vi.advanceTimersByTime(300_000);
    expect(h.lines).toEqual([]);
    h.reply('11111111-aaaa', INDEX, []);
    h.links.stop();
    expect(h.lines).toHaveLength(1);
    vi.advanceTimersByTime(300_000);
    expect(h.lines).toHaveLength(1);
  });

  it('keeps direct and relay apart when the route changes inside a window', () => {
    const h = harness();
    h.reply('11111111-aaaa', INDEX, []);
    h.route.path = 'direct';
    h.reply('11111111-aaaa', INDEX, []);
    h.route.path = null;
    h.reply('11111111-aaaa', INDEX, []);
    vi.advanceTimersByTime(30_000);
    expect(h.summaries().map(({ path, total }) => [path, total.full])).toEqual([['relay', 1], ['direct', 1], ['unknown', 1]]);
  });

  it('adds up channels and devices beyond the limits instead of dropping them', () => {
    const h = harness();
    const channels = [...REMOTE_INVOKE_ALLOWLIST].filter(channel => channel !== 'device-link:remote-terminal').slice(0, 11);
    channels.forEach((channel, index) => h.reply('11111111-aaaa', channel, 'x'.repeat(100 * (index + 1))));
    for (let peer = 2; peer <= 9; peer++) h.reply(`${String(peer).repeat(8)}-aaaa`, INDEX, []);
    vi.advanceTimersByTime(30_000);

    const summaries = h.summaries();
    const [busy] = summaries;
    expect(Object.keys(busy.channels)).toEqual(channels.slice(3).reverse());
    expect(busy.omitted).toMatchObject({ channels: 3, full: 3 });
    expect(busy.total.full).toBe(11);
    expect(summaries.map(({ dst }) => dst)).toEqual(['11111111', '22222222', '33333333', '44444444', 'other']);
    expect(summaries.at(-1).total.full).toBe(5);
  });

  it('hides unlisted channel names and marks replies too large to measure', () => {
    const h = harness();
    h.reply('11111111-aaaa', 'plugin:/Users/someone/PRIVATE', null);
    h.links.sendPush('11111111-aaaa', 'push:/Users/someone/PRIVATE', null);
    h.reply('11111111-aaaa', INDEX, Array.from({ length: 20_001 }, () => ({})));
    vi.advanceTimersByTime(30_000);
    const [summary] = h.summaries();
    expect(summary.channels.unknown).toMatchObject({ full: 1, push: 1 });
    expect(summary.channels[INDEX]).toMatchObject({ full: 1, undersized: 1 });
    expect(h.lines[0]).not.toContain('PRIVATE');
  });

  it.each(MODES)('does not blame a reply its caller gave up on before it was sent (%s)', async (mode) => {
    const { links, asked, caller, summary: read } = connected(mode);
    const abandoned = caller.request(FILE_PEER_CHANNEL, [], { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(abandoned).resolves.toMatchObject({ error: { code: 'INVOKE_TIMEOUT' } });
    links.sendInvokeResult(PEER, asked[0], { ok: true, result: 'e'.repeat(500_000) });
    const answered = caller.request(INDEX, [], { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    links.sendInvokeResult(PEER, asked[1], { ok: true, result: 'kept' });
    await expect(answered).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(30_000);

    const summary = read();
    expect(summary.channels[FILE_PEER_CHANNEL]).toEqual({ approxBytes: 0, full: 0, unsent: 1 });
    expect(summary.channels[INDEX]).toMatchObject({ full: 1 });
    expect(summary.total).toMatchObject({ full: 1, unsent: 1 });
    expect(summary.total.approxBytes).toBeLessThan(1_000);
  });

  it.each(MODES)('shows the backlog a single large reply leaves behind (%s)', async (mode) => {
    const { links, lines, asked, caller, summary } = connected(mode);
    const answered = caller.request(FILE_PEER_CHANNEL, [], { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    links.sendInvokeResult(PEER, asked[0], { ok: true, result: '\u6ede'.repeat(500_000) });
    await expect(answered).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(summary().maxBufferedBytes).toBeGreaterThanOrEqual(500_000);
    expect(summary().maxWaitingBytes).toBe(0);

    lines.length = 0;
    links.sendPush(PEER, 'maker:event', null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(summary().maxWaitingBytes).toBeGreaterThanOrEqual(1_500_000);
  });

  it.each(MODES)('counts replies and pushes refused by a full queue (%s)', async (mode) => {
    const { links, asked, wire, caller, summary } = connected(mode);
    void caller.request(INDEX, [], { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    wire.buffered = 33 * 1024 * 1024;
    if (mode === 'worker') links.sendLinkAccept(PEER, 'refresh-backlog', {} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => links.sendInvokeResult(PEER, asked[0], { ok: true, result: 'late' })).toThrow('backlog is full');
    expect(links.ownsRequest(PEER, asked[0])).toBe(true);
    expect(() => links.sendPush(PEER, 'maker:event', null)).toThrow('backlog is full');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(summary().channels).toEqual({ [INDEX]: { approxBytes: 0, refused: 1 }, 'maker:event': { approxBytes: 0, refused: 1 } });
    expect(summary().total).toEqual({ approxBytes: 0, refused: 2 });
    expect(summary().maxBufferedBytes).toBeGreaterThanOrEqual(33 * 1024 * 1024);
  });

  it('leaves out a reply that failed to send', () => {
    const h = harness();
    h.wire.fails = true;
    expect(() => h.reply(PEER, INDEX, [])).toThrow('UNAUTHORIZED');
    h.wire.fails = false;
    h.reply(PEER, FILE_PEER_CHANNEL, 'kept');
    vi.advanceTimersByTime(30_000);
    expect(h.summaries()[0].total).toMatchObject({ full: 1 });
    expect(h.summaries()[0].total).not.toHaveProperty('unsent');
  });

  it('still delivers replies and pushes when the route lookup fails', () => {
    const h = harness();
    h.route.fails = true;
    expect(h.reply(PEER, INDEX, 'delivered')).toMatchObject({ ok: true, result: 'delivered' });
    h.links.sendPush(PEER, 'maker:event', null);
    expect(h.wire.pushed).toEqual(['maker:event']);
    expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
  });

  it('finishes a delivered reply even when it cannot be classified', () => {
    const h = harness();
    void h.links.handlers(PEER).onRequest?.({ id: 'odd', channel: INDEX, args: [], lane: 'normal' });
    const odd = Object.defineProperty({ ok: true, result: 'delivered' }, 'transfer', { get() { throw new Error('unreadable'); } });
    expect(() => h.links.sendInvokeResult(PEER, 'odd', odd as never)).not.toThrow();
    expect(h.wire.sent).toHaveLength(1);
    expect(h.links.ownsRequest(PEER, 'odd')).toBe(false);
  });

  it('keeps the other lines and the rest of stop() when writing the log fails', () => {
    const h = harness();
    h.sink.fails = true;
    const fill = () => { h.reply(PEER, INDEX, 'delivered'); h.reply('22222222-aaaa', INDEX, 'delivered'); };
    fill();
    h.links.sendPush(PEER, 'maker:event', null);
    expect(h.wire.sent).toHaveLength(2);
    expect(h.wire.pushed).toHaveLength(1);
    expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
    expect(h.lines).toHaveLength(2);

    fill();
    void h.links.handlers(PEER).onRequest?.({ id: 'unanswered', channel: INDEX, args: [], lane: 'normal' });
    expect(h.links.ownsRequest(PEER, 'unanswered')).toBe(true);
    expect(() => h.links.stop()).not.toThrow();
    expect(h.lines).toHaveLength(4);
    expect(h.links.ownsRequest(PEER, 'unanswered')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start another window for a push after stop', () => {
    const h = harness();
    h.links.stop();
    h.links.sendPush(PEER, 'maker:event', null);
    expect(h.wire.pushed).toEqual(['maker:event']);
    expect(vi.getTimerCount()).toBe(0);
    h.links.start();
    h.links.sendPush(PEER, 'maker:event', null);
    vi.advanceTimersByTime(30_000);
    expect(h.summaries()[0].total.push).toBe(1);
  });
});
