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
  const route = { path: 'relay' as 'direct' | 'relay' | null };
  const wire = { bufferedAmount: 0, sent: [] as InvokeResultPayload[] };
  const session = {
    get bufferedAmount() { return wire.bufferedAmount; },
    closedReason: null,
    respond: (_id: string, outcome: SessionResult) => { if (outcome.ok) wire.sent.push(outcome.result as InvokeResultPayload); },
    push: () => {},
  } as unknown as SessionHandle;
  const links = new AgentNetSessionLinks({
    session: () => session,
    connectionEpoch: () => 1,
    selfDeviceId: () => 'host-device',
    transferCodec: codec,
    path: () => route.path,
    onReturnTraffic: line => lines.push(line),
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
  return { links, lines, route, wire, reply, summaries };
}

const rows = (changed = '') => Array.from({ length: 400 }, (_, index) => ({
  sessionId: createHash('sha256').update(`row-${index}`).digest('hex'), title: index === 7 ? `PRIVATE${changed}` : 'PRIVATE',
}));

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
      dst: '11111111', path: 'relay', elapsedMs: 30_000, maxBufferedBytes: 900_000,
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

  it.each(['same thread', 'worker'])('does not blame a reply its caller gave up on before it was sent (%s)', async (mode) => {
    const peerId = '11111111-aaaa', lines: string[] = [];
    let session: SessionHandle | null = null;
    const links = new AgentNetSessionLinks({
      session: () => session, connectionEpoch: () => 1, selfDeviceId: () => 'host-device', path: () => 'relay',
      onReturnTraffic: line => lines.push(line), log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const asked: string[] = [];
    links.onFrame(frame => { asked.push(frame.id!); });
    let toHost!: Parameters<SessionWire['onData']>[0], toCaller!: Parameters<SessionWire['onData']>[0];
    const caller = new SessionPeer({ bodies: true, laneFor: () => 'normal',
      wire: { bufferedAmount: 0, write: (lane, bytes) => toHost(lane, bytes), onData: handler => { toCaller = handler; } } });
    const host = (config: SessionConfig) => new SessionPeer({ bodies: true, laneFor: () => 'normal', ...config.handlers(peerId),
      wire: { bufferedAmount: 0, write: (lane, bytes) => toCaller(lane, bytes), onData: handler => { toHost = handler; } } });
    const config: SessionConfig = { laneFor: () => 'normal', handlers: peer => links.handlers(peer) };
    if (mode === 'worker') {
      let announce!: (key: string, peer: SessionPeer, device: string) => void, served!: SessionPeer, used!: SessionConfig;
      const main = new WorkerSessions(message => { worker(message); }, (_key, handle) => { session = handle; });
      const worker = serveWorkerSessions({
        useSessions: value => { used = value; }, session: () => served, onSession: listener => { announce = listener; },
      }, message => { main.receive(message); });
      main.use(config);
      served = host(used);
      announce(peerId, served, peerId);
    } else session = host(config);

    const abandoned = caller.request(FILE_PEER_CHANNEL, [], { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(abandoned).resolves.toMatchObject({ error: { code: 'INVOKE_TIMEOUT' } });
    links.sendInvokeResult(peerId, asked[0], { ok: true, result: 'e'.repeat(500_000) });
    const answered = caller.request(INDEX, [], { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    links.sendInvokeResult(peerId, asked[1], { ok: true, result: 'kept' });
    await expect(answered).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(lines).toHaveLength(1);
    const summary = JSON.parse(lines[0].slice(PREFIX.length));
    expect(summary.channels[FILE_PEER_CHANNEL]).toEqual({ approxBytes: 0, full: 0, unsent: 1 });
    expect(summary.channels[INDEX]).toMatchObject({ full: 1 });
    expect(summary.total).toMatchObject({ full: 1, unsent: 1 });
    expect(summary.total.approxBytes).toBeLessThan(1_000);
  });
});
