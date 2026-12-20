import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionPeer } from '../../packages/agent-net/src/session/peer';
import { AgentNetSessionLinks, agentNetSessionLane } from '../../packages/agent-net/src/session/sessionLinks';
import type { SessionWire } from '../../packages/agent-net/src/types';

const host = 'test-host';
const latest = 'local-db:messages:view';
const detail = 'local-db:sessions:get';
const send = 'maker:send';
const file = 'device-link:file-peer';
type Receive = Parameters<SessionWire['onData']>[0];

function connection(source: 'mobile' | 'renderer') {
  let caller: SessionPeer | null = null;
  let server: SessionPeer;
  let epoch = 0;
  const requests: string[] = [];
  const pending: Promise<unknown>[] = [];
  const held: Array<() => void> = [];
  const stall = vi.fn();
  const reopened = vi.fn();
  const links = new AgentNetSessionLinks({
    session: () => caller,
    connectionEpoch: () => epoch,
    selfDeviceId: () => 'test-client',
    path: () => 'direct',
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
      onOpen(id) { peer.accept(id, { ok: true }); },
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
    requests, held, stall, reopened,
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
