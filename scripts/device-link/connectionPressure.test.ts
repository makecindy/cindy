import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionPeer } from '../../packages/agent-net/src/session/peer';
import { AgentNetSessionLinks, agentNetSessionLane } from '../../packages/agent-net/src/session/sessionLinks';
import { isDeviceLinkDrainedForHandoff, routeSessionPeers } from '../../packages/agent-net/src/session/sessionRouting';
import { PROTOCOL_VERSION, RoutedDeviceLinkClient } from '../../packages/device-link/src/index';
import { createClient, createHost } from './clientHarness';
import { createRelayFixture } from './relayFixture';
import type { SessionWire } from '../../packages/agent-net/src/types';

const host = 'test-host';
const latest = 'local-db:messages:view';
const detail = 'local-db:sessions:get';
const send = 'maker:send';
const file = 'device-link:file-peer';
// A phone waits this long for the old open to be answered before it hands the open to a newly attached session.
const OPEN_OBSERVATION_MS = 250;
type Receive = Parameters<SessionWire['onData']>[0];

function connection(source: 'mobile' | 'renderer', route: 'direct' | 'relay' = 'direct', acceptDelay = 0) {
  let caller: SessionPeer | null = null;
  let server: SessionPeer;
  let epoch = 0;
  const requests: string[] = [];
  const pending: Promise<unknown>[] = [];
  const held: Array<() => void> = [];
  const stall = vi.fn();
  const reopened = vi.fn();
  const offers = vi.fn();
  const links = new AgentNetSessionLinks({
    session: () => caller,
    connectionEpoch: () => epoch,
    selfDeviceId: () => 'test-client',
    path: () => route,
    rttMs: () => 40,
    onDirectStall: stall,
    onRelayStall: stall,
    reopenLink: id => { reopened(links.openLink(id, {})); },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });

  function attach() {
    let toCaller: Receive;
    let toServer: Receive;
    caller = new SessionPeer({
      role: 'call',
      laneFor: agentNetSessionLane,
      ...links.handlers(host),
      wire: {
        bufferedAmount: 0,
        onData(callback) { toCaller = callback; },
        write(lane, bytes) { queueMicrotask(() => toServer(lane, bytes)); },
      },
    });
    const peer: SessionPeer = new SessionPeer({
      role: 'serve',
      laneFor: agentNetSessionLane,
      wire: {
        bufferedAmount: 0,
        onData(callback) { toServer = callback; },
        write(lane, bytes) { queueMicrotask(() => toCaller(lane, bytes)); },
      },
      onOpen(id) {
        offers(id);
        const accept = () => {
          if (caller && server === peer) peer.accept(id, { ok: true });
        };
        if (acceptDelay) setTimeout(accept, acceptDelay);
        else accept();
      },
      onRequest({ id, channel, args }) {
        requests.push(channel);
        const reply = () => peer.respond(id, { ok: true, result: { ok: true, result: channel } });
        if (channel === file || channel === 'lab:hold' || args[0] === 'previous') held.push(reply);
        else reply();
      },
    });
    server = peer;
  }

  function disconnect() {
    const old = caller;
    caller = null;
    epoch++;
    old?.dispose('DEVICE_OFFLINE');
    server.dispose('DEVICE_OFFLINE');
    held.length = 0;
  }

  attach();
  return {
    requests, held, stall, reopened, links, offers, disconnect, attach,
    open: () => links.openLink(host, {}),
    replace: () => { disconnect(); attach(); },
    async close() {
      const settled = Promise.allSettled(pending);
      links.stop();
      disconnect();
      await settled;
    },
    release: () => held.splice(0).forEach(reply => reply()),
    call(channel: string, args: unknown[]) {
      const response = links.invoke(host, { channel, args }, 15_000, {
        diagnosticSource: source, noResultCache: true, background: false,
      });
      pending.push(response);
      return response;
    },
  };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

for (const source of ['mobile', 'renderer'] as const) {
  it('checks a silent relay handshake once and still accepts its delayed reply for ' + source, async () => {
    const lab = connection(source, 'relay', 22_695);
    try {
      const opened = Promise.all([lab.open(), lab.open()]);
      await vi.advanceTimersByTimeAsync(3999);
      expect(lab.stall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(lab.stall.mock.calls).toEqual([[host]]);
      expect(lab.links.isLinkReady(host)).toBe(false);
      await vi.advanceTimersByTimeAsync(18_695);
      await opened;
      expect(lab.offers).toHaveBeenCalledTimes(1);
      expect(lab.stall).toHaveBeenCalledTimes(1);
      await expect(lab.call(latest, ['current', {}])).resolves.toEqual({ ok: true, result: latest });
    } finally { await lab.close(); }
  });

  it.each([latest, detail])('keeps %s and a send responsive with twelve calls in flight from ' + source, async channel => {
    const lab = connection(source);
    try {
      await lab.open();
      const load = Array.from({ length: 12 }, (_, i) =>
        i === 0 && channel === latest ? lab.call(latest, ['previous', {}]) : lab.call('lab:hold', [i]));
      await vi.advanceTimersByTimeAsync(0);
      expect(lab.held).toHaveLength(12);
      const current = lab.call(channel, ['current', {}]);
      const ack = lab.call(send, ['synthetic']);
      await vi.advanceTimersByTimeAsync(0);
      expect(lab.requests.slice(12)).toContain(send);
      await expect(ack).resolves.toEqual({ ok: true, result: send });
      if (channel === detail) {
        await vi.advanceTimersByTimeAsync(249);
        expect(lab.requests).not.toContain(detail);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(lab.requests.slice(12)).toContain(channel);
      await expect(current).resolves.toEqual({ ok: true, result: channel });
      await vi.advanceTimersByTimeAsync(channel === detail ? 2250 : 2500);
      expect(lab.held).toHaveLength(12);
      lab.release();
      expect((await Promise.all(load)).every(result => result.ok)).toBe(true);
      expect(lab.stall).not.toHaveBeenCalled();
    } finally { await lab.close(); }
  });

  it('detects one stuck foreground block while keeping sends live for ' + source, async () => {
    const lab = connection(source);
    try {
      await lab.open();
      const read = lab.call(file, [{ action: 'stream-read', ticket: 'fixture', connection: 'test', offset: 0, maxBytes: 262144 }]);
      await vi.advanceTimersByTimeAsync(7999);
      expect(lab.stall).not.toHaveBeenCalled();
      await expect(lab.call(send, ['synthetic'])).resolves.toEqual({ ok: true, result: send });
      await vi.advanceTimersByTimeAsync(6001);
      expect(lab.stall.mock.calls).toEqual([[host]]);
      lab.release();
      await expect(read).resolves.toEqual({ ok: true, result: file });
      expect(lab.requests).toEqual([file, send]);
      expect(lab.reopened).not.toHaveBeenCalled();
    } finally { await lab.close(); }
  });

  it('rejects the four old reads, reopens once and does not replay sends for ' + source, async () => {
    const lab = connection(source);
    try {
      await lab.open();
      const reads = Promise.allSettled(Array.from({ length: 4 }, (_, index) => lab.call(file, [{
        action: 'stream-read', ticket: 'fixture', connection: 'test', offset: index * 262144, maxBytes: 262144,
      }])));
      await vi.advanceTimersByTimeAsync(120);
      expect(lab.held).toHaveLength(4);
      await expect(lab.call(send, ['synthetic'])).resolves.toEqual({ ok: true, result: send });
      lab.replace();
      await vi.advanceTimersByTimeAsync(0);
      expect((await reads).map(result => result.status)).toEqual(Array(4).fill('rejected'));
      expect(lab.reopened).toHaveBeenCalledTimes(1);
      await lab.reopened.mock.calls[0]![0];
      await expect(lab.call(latest, ['current', {}])).resolves.toEqual({ ok: true, result: latest });
      await vi.advanceTimersByTimeAsync(4950);
      expect(lab.requests).toEqual([file, file, file, file, send, latest]);
      expect(lab.stall).not.toHaveBeenCalled();
    } finally { await lab.close(); }
  });
}

it.each([
  { count: 4, mode: 'ready' }, { count: 5, mode: 'ready' },
  { count: 0, mode: 'late' }, { count: 4, mode: 'late' }, { count: 5, mode: 'late' },
  { count: 0, mode: 'stalled' }, { count: 4, mode: 'blocked' },
  { count: 4, mode: 'closed' }, { count: 4, mode: 'joined' },
  { count: 4, mode: 'reset' }, { count: 4, mode: 'close-during-handoff' },
  { count: 5, mode: 'capabilities' }, { count: 5, mode: 'coalesced' },
  { count: 5, mode: 'withdrawn' }, { count: 5, mode: 'expires-while-opening' },
  { count: 5, mode: 'protected-send' }, { count: 5, mode: 'live-share' },
  { count: 5, mode: 'slow-directory' }, { count: 5, mode: 'lost-session' },
  { count: 5, mode: 'guarded' }, { count: 5, mode: 'close-during-handoff' },
  { count: 8, mode: 'parallel' }, { count: 5, mode: 'partial-withdrawal' },
  { count: 5, mode: 'withdrawn-after-accept' }, { count: 5, mode: 'deadline-after-accept' },
])('opens the latest page once with $count old reads and a $mode session', async ({ count, mode }) => {
  const later = mode !== 'ready';
  vi.useRealTimers();
  const relay = await createRelayFixture();
  const server = createClient(relay.url, host, true);
  const hostData = createHost(server.client);
  const phone = createClient(relay.url, 'test-client', false, { timing: { requestTimeoutMs: 15_000 } },
    config => new RoutedDeviceLinkClient({ ...config, coalesceControllerOpens: true }));
  const old = phone.client;
  const payload = { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' };
  const lab = connection('mobile', 'relay', mode === 'stalled' ? 22_695 : 120);
  try {
    server.client.start();
    old.start();
    await vi.waitFor(() => {
      expect(server.client.getStatus()).toBe('online');
      expect(old.getStatus()).toBe('online');
    });
    await old.openLink(host, payload);
    relay.disconnect('test-client');
    await vi.waitFor(() => {
      expect(old.getStatus()).toBe('online');
      expect(old.needsLinkRecovery(host)).toBe(true);
    });
    relay.dropFrames(frame => frame.kind === 'link-open' && frame.dst === host);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    const queries = [
      { channel: 'maker:provider:list', args: [] },
      ...['claude-code', 'codex', 'pi'].map(agent => ({ channel: 'maker:get-capabilities', args: [agent] })),
    ];
    if (count) {
      const expired = Promise.allSettled(queries.map(query => old.invoke(host, query, 10_000)));
      await vi.advanceTimersByTimeAsync(0);
      expect(old.getReliableSendQueueDepth(host)).toBe(4);
      expect(old.hasPendingRequestsTo(host)).toBe(true);
      expect(isDeviceLinkDrainedForHandoff(old, host)).toBe(false);
      await vi.advanceTimersByTimeAsync(10_001);
      for (const result of await expired) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'BACKPRESSURE', inFlight: false } });
      }
      expect(old.getReliableSendQueueDepth(host)).toBe(4);
      expect(old.hasPendingRequestsTo(host)).toBe(false);
    }
    expect(isDeviceLinkDrainedForHandoff(old, host)).toBe(true);
    if (later) lab.disconnect();
    let allowed = true;
    const handoff = vi.fn(() => { if (mode === 'withdrawn-after-accept') allowed = false; });
    const routes = routeSessionPeers(old, lab.links, undefined, {
      onSessionHandoff: handoff, canRecoverPendingOpen: () => mode !== 'blocked',
    });
    const display = vi.fn();
    const openOnce = () => routes.openLink(host, payload)
      .then(() => routes.invoke(host, { channel: latest, args: ['current', {}] }))
      .then(display, error => display({ error: error.code }));
    const previous = later ? openOnce() : old.openLink(host, payload, 15_000).catch(error => error);
    const joined = mode === 'joined' ? routes.openLink(host, payload) : undefined;
    await vi.advanceTimersByTimeAsync(650);
    if (mode === 'closed') routes.closeLink(host, 'user');
    if (mode === 'reset') {
      const reset = new Promise<void>(resolve => {
        const off = old.onFrame(frame => {
          if (frame.kind !== 'link-close' || frame.src !== host) return;
          off();
          resolve();
        });
      });
      server.sockets.at(-1)!.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-close',
        dst: 'test-client', payload: { reason: 'transport-timeout' } }));
      await reset;
    }
    const protectedRead = mode === 'protected-send' || mode === 'live-share' || mode === 'guarded';
    const active = mode === 'capabilities' ? queries[1]!
      : mode === 'protected-send' ? { channel: send, args: ['guarded'] }
      : mode === 'live-share' ? { channel: 'maker:provider:list', args: [{ liveShareCatalog: true }] }
      : mode === 'slow-directory' || mode === 'deadline-after-accept' ? { channel: 'maker:provider:list', args: ['previous'] } : queries[0]!;
    const written = vi.fn();
    const readBudget = mode === 'expires-while-opening' ? 40 : mode === 'deadline-after-accept' ? 300 + OPEN_OBSERVATION_MS : 10_000;
    const readOnce = () => old.invoke(host, active, readBudget, {
      diagnosticSource: 'mobile',
      preSend: () => { if (!allowed) throw new Error('request no longer current'); },
      onRequestWritten: mode === 'guarded' ? written : undefined,
    }).catch(error => error);
    const readStartedAt = performance.now();
    const fifth = count >= 5 ? readOnce() : undefined;
    const joinedRead = mode === 'coalesced' ? readOnce() : mode === 'partial-withdrawal'
      ? old.invoke(host, active, 10_000).catch(error => error) : undefined;
    const parallel = mode === 'parallel' ? queries.slice(1).map(query =>
      old.invoke(host, query, 10_000).catch(error => error)) : [];
    await vi.advanceTimersByTimeAsync(1);
    if (later) lab.attach();
    if (mode === 'withdrawn' || mode === 'partial-withdrawal') allowed = false;
    if (mode === 'lost-session') {
      await vi.advanceTimersByTimeAsync(50 + OPEN_OBSERVATION_MS);
      expect(lab.offers).toHaveBeenCalledTimes(1);
      lab.disconnect();
      await vi.advanceTimersByTimeAsync(15_000);
      await previous;
      expect(display.mock.calls[0]?.[0]).toHaveProperty('error');
      await expect(fifth).resolves.toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      expect(handoff).not.toHaveBeenCalled();
      expect(lab.requests).toEqual([]);
      return;
    }
    if (mode === 'close-during-handoff') {
      await vi.advanceTimersByTimeAsync(50 + OPEN_OBSERVATION_MS);
      expect(lab.offers).toHaveBeenCalledTimes(1);
      routes.closeLink(host, 'user');
      await vi.advanceTimersByTimeAsync(15_000);
      await previous;
      expect(display.mock.calls).toEqual([[{ error: 'LINK_NOT_OPEN' }]]);
      expect(routes.isLinkReady(host)).toBe(false);
      expect(handoff).not.toHaveBeenCalled();
      expect(lab.requests).toEqual([]);
      return;
    }
    if (mode === 'stalled' || mode === 'blocked' || mode === 'closed') {
      await vi.advanceTimersByTimeAsync(14_348);
      if (mode !== 'closed') expect(display).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await previous;
      expect(display.mock.calls).toEqual([[{ error: mode === 'closed' ? 'LINK_NOT_OPEN' : 'INVOKE_TIMEOUT' }]]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lab.offers).toHaveBeenCalledTimes(mode === 'stalled' ? 1 : 0);
      expect(handoff).not.toHaveBeenCalled();
      expect(routes.isLinkReady(host)).toBe(false);
      expect(lab.requests).toEqual([]);
      expect(hostData.executions.size).toBe(0);
      return;
    }
    if (fifth && protectedRead) {
      await vi.advanceTimersByTimeAsync(1);
      expect(old.getReliableSendQueueDepth(host)).toBe(5);
      expect(isDeviceLinkDrainedForHandoff(old, host)).toBe(false);
      expect(lab.offers).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9999);
      await expect(fifth).resolves.toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      expect(isDeviceLinkDrainedForHandoff(old, host)).toBe(true);
    }
    const page = later ? previous : openOnce();
    await vi.advanceTimersByTimeAsync(100 + (later ? OPEN_OBSERVATION_MS : 0));
    expect(display).not.toHaveBeenCalled();
    expect(lab.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(display.mock.calls).toEqual([[{ ok: true, result: latest }]]);
    await page;
    if (joined) await expect(joined).resolves.toMatchObject({ ok: true });
    expect(routes.isLinkReady(host)).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(lab.offers).toHaveBeenCalledTimes(1);
    expect(old.getReliableSendQueueDepth(host)).toBe(count);
    await expect(routes.invoke(host, { channel: send, args: ['synthetic'] })).resolves.toEqual({ ok: true, result: send });
    if (mode === 'slow-directory') lab.release();
    if (mode === 'deadline-after-accept') {
      const settled = vi.fn();
      void fifth!.then(settled);
      const remaining = readBudget - (performance.now() - readStartedAt);
      expect(remaining).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVOKE_TIMEOUT' }));
      lab.release();
    }
    await vi.advanceTimersByTimeAsync(15_000);
    if (!later) await expect(previous).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    expect(routes.isLinkReady(host)).toBe(true);
    const withdrawn = mode === 'withdrawn' || mode === 'withdrawn-after-accept';
    const moved = fifth && !protectedRead && !withdrawn && mode !== 'expires-while-opening';
    if (moved && mode !== 'deadline-after-accept') {
      if (mode === 'partial-withdrawal') await expect(fifth).resolves.toMatchObject({ message: 'request no longer current' });
      else await expect(fifth).resolves.toEqual({ ok: true, result: active.channel });
      for (const result of parallel) await expect(result).resolves.toEqual({ ok: true, result: 'maker:get-capabilities' });
      if (joinedRead) await expect(joinedRead).resolves.toEqual({ ok: true, result: active.channel });
    }
    if (withdrawn) await expect(fifth).resolves.toMatchObject({ message: 'request no longer current' });
    if (mode === 'expires-while-opening') await expect(fifth).resolves.toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
    expect(written).not.toHaveBeenCalled();
    const resumed = moved ? [active.channel, ...parallel.map(() => 'maker:get-capabilities')] : [];
    expect(lab.requests).toEqual([latest, ...resumed, send]);
    expect(old.hasPendingRequestsTo(host)).toBe(false);
    expect(hostData.executions.size).toBe(0);
  } finally {
    hostData.close();
    phone.close();
    server.close();
    await lab.close();
    vi.useRealTimers();
    await relay.close();
  }
});

it('coalesces duplicate remote session-switch RPCs and keeps foreground messages responsive under a 4-slot slow background stall', async () => {
  vi.useFakeTimers();
  const held: Array<{ channel: string; reply: () => void }> = [];
  const wireRequests: string[] = [];
  let caller: SessionPeer | null = null;
  const links = new AgentNetSessionLinks({
    session: () => caller,
    connectionEpoch: () => 1,
    selfDeviceId: () => 'mac-client',
    path: () => 'direct',
    rttMs: () => 2,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  let toCaller: Receive;
  let toServer: Receive;
  caller = new SessionPeer({
    role: 'call',
    laneFor: agentNetSessionLane,
    ...links.handlers(host),
    wire: {
      bufferedAmount: 0,
      onData(cb) { toCaller = cb; },
      write(lane, bytes) { queueMicrotask(() => toServer(lane, bytes)); },
    },
  });
  const server = new SessionPeer({
    role: 'serve',
    laneFor: agentNetSessionLane,
    wire: {
      bufferedAmount: 0,
      onData(cb) { toServer = cb; },
      write(lane, bytes) { queueMicrotask(() => toCaller(lane, bytes)); },
    },
    onOpen(id) { server.accept(id, { ok: true }); },
    onRequest({ id, channel }) {
      wireRequests.push(channel);
      const reply = () => server.respond(id, { ok: true, result: { ok: true, result: channel } });
      if (
        channel === 'maker:subscription-accounts'
        || channel === 'maker:list-plugin-engines'
        || channel === 'maker:composer-draft:get'
        || channel === 'maker:get-pending-interactions'
        || channel === 'maker:model-catalog:read'
      ) {
        held.push({ channel, reply });
      } else {
        reply();
      }
    },
  });

  try {
    await links.openLink(host, {});
    const slowBg = [
      links.invoke(host, { channel: 'maker:subscription-accounts', args: [{ action: 'read', providerId: 'openai' }] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:subscription-accounts', args: [{ action: 'read', providerId: 'anthropic' }] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:model-catalog:read', args: [{ op: 'locations' }] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:list-plugin-engines', args: [] }, 15_000, { diagnosticSource: 'renderer' }),
    ];
    await vi.advanceTimersByTimeAsync(1_000);

    const switchBurst = [
      links.invoke(host, { channel: 'maker:list-plugin-engines', args: [] }, 15_000, { background: false, diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:composer-draft:get', args: ['sess-remote'] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:composer-draft:get', args: ['sess-remote'] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:get-pending-interactions', args: ['sess-remote'] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:get-pending-interactions', args: ['sess-remote'] }, 15_000, { diagnosticSource: 'renderer' }),
      links.invoke(host, { channel: 'maker:get-pending-interactions', args: ['sess-remote'] }, 15_000, { diagnosticSource: 'renderer' }),
    ];
    const latestRead = links.invoke(host, { channel: latest, args: ['sess-remote', { tail: 40 }] }, 15_000, { diagnosticSource: 'renderer' });
    const fastBgRead = links.invoke(host, { channel: 'maker:session-background-activity', args: ['sess-remote'] }, 15_000, { background: true, diagnosticSource: 'renderer' });

    await expect(latestRead).resolves.toEqual({ ok: true, result: latest });
    await expect(fastBgRead).resolves.toEqual({ ok: true, result: 'maker:session-background-activity' });

    expect(wireRequests.filter((ch) => ch === 'maker:list-plugin-engines')).toHaveLength(1);
    expect(wireRequests.filter((ch) => ch === 'maker:composer-draft:get')).toHaveLength(1);
    expect(wireRequests.filter((ch) => ch === 'maker:get-pending-interactions')).toHaveLength(1);

    for (const entry of held.splice(0)) entry.reply();
    await Promise.all([...slowBg, ...switchBurst]);
  } finally {
    links.stop();
    caller.dispose('DEVICE_OFFLINE');
    server.dispose('DEVICE_OFFLINE');
    vi.useRealTimers();
  }
});
