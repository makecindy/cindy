import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeerLinksPushScheduler, peerLinksStructureKey } from '../peerLinksPush';
import type { DeviceLinkPeerLinksSnapshot, DeviceLinkPeerLinkView } from '../../../shared/deviceLinkIpc';

type LinkInput = Omit<DeviceLinkPeerLinkView, 'sentAgoMs' | 'receivedAgoMs'>
  & Partial<Pick<DeviceLinkPeerLinkView, 'sentAgoMs' | 'receivedAgoMs'>>;

function snap(links: LinkInput[], relayRttMs: number | null = 20): DeviceLinkPeerLinksSnapshot {
  return { links: links.map((l) => ({ sentAgoMs: null, receivedAgoMs: null, ...l })), relayRttMs };
}

describe('createPeerLinksPushScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('连发多次 schedule 只在去抖后广播一次,且广播的是到点时的快照', () => {
    let current = snap([{ deviceId: 'a', path: 'relay', rttMs: null, open: false }]);
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    for (let i = 0; i < 5; i += 1) s.schedule();
    current = snap([{ deviceId: 'a', path: 'direct', rttMs: 3, open: true }]);
    expect(broadcast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(249);
    expect(broadcast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(current);
  });

  it('只有 rttMs 变化不广播;path / open 变化才广播', () => {
    let current = snap([{ deviceId: 'a', path: 'relay', rttMs: 10, open: true }]);
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(1);

    current = snap([{ deviceId: 'a', path: 'relay', rttMs: 99, open: true }], 55);
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(1);

    current = snap([{ deviceId: 'a', path: 'direct', rttMs: 99, open: true }]);
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('publishes transport changes before a control link is opened', () => {
    let current = snap([]);
    const broadcast = vi.fn();
    const scheduler = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    const publish = (agentNetRoutes: DeviceLinkPeerLinksSnapshot['agentNetRoutes']) => {
      current = { ...current, agentNetRoutes };
      scheduler.schedule();
      vi.advanceTimersByTime(250);
    };

    publish([{ deviceId: 'a', path: 'connecting', rttMs: null }]);
    publish([{ deviceId: 'a', path: 'relay', rttMs: 20 }]);
    publish([{ deviceId: 'a', path: 'relay', rttMs: 25 }]);
    publish([{ deviceId: 'a', path: 'direct', rttMs: 3 }]);
    publish([]);

    expect(broadcast.mock.calls.map(([snapshot]) => snapshot.agentNetRoutes[0]?.path ?? null))
      .toEqual(['connecting', 'relay', 'direct', null]);
  });

  it('dispose 取消待发广播并忘记上次结构,下一段链路从头比较', () => {
    const current = snap([{ deviceId: 'a', path: 'relay', rttMs: null, open: true }]);
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    s.schedule();
    s.dispose();
    vi.advanceTimersByTime(250);
    expect(broadcast).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('attach 订阅五种结构事件,每种都能触发广播;dispose 退订后事件不再广播', () => {
    const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    const hook = (name: string) => (cb: (...args: unknown[]) => void) => {
      const set = handlers.get(name) ?? new Set();
      set.add(cb);
      handlers.set(name, set);
      return () => set.delete(cb);
    };
    const client = {
      onPeerStreamAccepted: hook('accepted'),
      onPeerPathChanged: hook('path'),
      onPeerTransportReset: hook('reset'),
      onPeerRouteStateChanged: hook('route'),
      onStatusChange: hook('status'),
    };
    let current = snap([]);
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    s.attach(client as unknown as Parameters<typeof s.attach>[0]);
    let n = 0;
    for (const name of ['accepted', 'path', 'reset', 'route', 'status']) {
      n += 1;
      current = snap([{ deviceId: `d${n}`, path: 'direct', rttMs: 1, open: true }]);
      for (const cb of handlers.get(name) ?? []) cb();
      vi.advanceTimersByTime(250);
      expect(broadcast, name).toHaveBeenCalledTimes(n);
    }
    s.dispose();
    for (const set of handlers.values()) expect(set.size).toBe(0);
  });

  it('本机主连接换了传输(Agent-Net ↔ Device Link)即使对端没变也广播', () => {
    const links: LinkInput[] = [{ deviceId: 'a', path: 'relay', rttMs: 10, open: true }];
    let current: DeviceLinkPeerLinksSnapshot = { ...snap(links), relayProtocol: 'agent-net' };
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(1);

    current = { ...snap(links), relayProtocol: 'device-link' };
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith(current);
  });

  it('经中转的数据在 UDP 与 WebSocket 之间切换也广播', () => {
    const links: LinkInput[] = [{ deviceId: 'a', path: 'relay', rttMs: 10, open: true }];
    let current: DeviceLinkPeerLinksSnapshot = { ...snap(links), relayProtocol: 'agent-net', relayTransport: 'udp' };
    const broadcast = vi.fn();
    const s = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(1);

    current = { ...snap(links, 42), relayProtocol: 'agent-net', relayTransport: 'websocket' };
    s.schedule();
    vi.advanceTimersByTime(250);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith(current);
  });

  it('结构 key 与顺序无关、忽略 rttMs 与业务收发时刻', () => {
    const a = snap([
      { deviceId: 'b', path: 'relay', rttMs: 1, open: true, sentAgoMs: 10 },
      { deviceId: 'a', path: 'direct', rttMs: 2, open: false },
    ]);
    const b = snap([
      { deviceId: 'a', path: 'direct', rttMs: null, open: false, receivedAgoMs: 3 },
      { deviceId: 'b', path: 'relay', rttMs: 77, open: true },
    ], null);
    expect(peerLinksStructureKey(a)).toBe(peerLinksStructureKey(b));
  });

  it('Agent-Net 选路偏好或双路可达状态变化会改变结构 key,纯 RTT 数值波动不变', () => {
    const base: DeviceLinkPeerLinksSnapshot = {
      links: [],
      relayRttMs: 14,
      agentNetRoutes: [{ deviceId: 'a', path: 'direct', rttMs: 220, directRttMs: 220, relayRttMs: null, pathPreference: 'auto' }],
    };
    const bothMeasured: DeviceLinkPeerLinksSnapshot = {
      ...base,
      agentNetRoutes: [{ deviceId: 'a', path: 'direct', rttMs: 215, directRttMs: 215, relayRttMs: 86, pathPreference: 'auto' }],
    };
    const jitterOnly: DeviceLinkPeerLinksSnapshot = {
      ...base,
      agentNetRoutes: [{ deviceId: 'a', path: 'direct', rttMs: 218, directRttMs: 218, relayRttMs: 89, pathPreference: 'auto' }],
    };
    const prefChanged: DeviceLinkPeerLinksSnapshot = {
      ...base,
      agentNetRoutes: [{ deviceId: 'a', path: 'direct', rttMs: 218, directRttMs: 218, relayRttMs: 89, pathPreference: 'relay' }],
    };
    expect(peerLinksStructureKey(bothMeasured)).not.toBe(peerLinksStructureKey(base));
    expect(peerLinksStructureKey(jitterOnly)).toBe(peerLinksStructureKey(bothMeasured));
    expect(peerLinksStructureKey(prefChanged)).not.toBe(peerLinksStructureKey(jitterOnly));
  });

  it('对方到中转那一段的走法变化也广播', () => {
    const route = { deviceId: 'a', path: 'relay' as const, rttMs: 220 };
    let current: DeviceLinkPeerLinksSnapshot = { links: [], relayRttMs: 14, agentNetRoutes: [route] };
    const broadcast = vi.fn<(snapshot: DeviceLinkPeerLinksSnapshot) => void>();
    const scheduler = createPeerLinksPushScheduler({ snapshot: () => current, broadcast });
    for (const peerRelayVia of [undefined, 'udp', 'websocket'] as const) {
      current = { ...current, agentNetRoutes: [{ ...route, peerRelayVia }] };
      scheduler.schedule();
      vi.advanceTimersByTime(250);
    }
    expect(broadcast.mock.calls.map(([snapshot]) => snapshot.agentNetRoutes?.[0]?.peerRelayVia))
      .toEqual([undefined, 'udp', 'websocket']);
  });
});
