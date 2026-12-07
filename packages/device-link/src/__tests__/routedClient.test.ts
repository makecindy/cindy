/**
 * 测试价值
 * - 生产入口与可观察结果:`RoutedDeviceLinkClient` —— Desktop 与 Mobile 唯一的连接入口,断言每帧实际写进哪条
 *   socket、host 收到哪些帧、两条连接断开时对方的状态。
 * - Bug/规则依据:docs/self-hosted-relay-plan.md §7(跨账号帧走官方中转、同账号帧不能借这条连接绕过自建中转)、
 *   docs/dev-rules/remote-and-mobile-adaptation.md 故障半径三问。
 * - 现有覆盖缺口:新增路由层;client.test.ts 只覆盖单连接。
 * - 最小失败输入:见各用例(官方线路误开第二条连接、同账号 invoke 进入业务层、中转移除设备连带停掉官方连接)。
 * - tier:unit,fake WebSocket,无真实等待。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkClient, type DeviceLinkClientOptions, type WsLike } from '../client.js';
import { RoutedDeviceLinkClient } from '../routedClient.js';
import { REMOTE_DESKTOP_THUMBNAIL_CHANNEL } from '../remoteDesktopThumbnail.js';
import {
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  SHARED_TASK_RELAY_CAPABILITY,
  providerShareGuestPeer,
  sharedTaskHostPeer,
  type Envelope,
} from '../protocol.js';
import { RELAY_AUTH_CHANNEL } from '../selfHostedRelayAuth.js';
import {
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES,
} from '../transport.js';

type Handler = (...args: unknown[]) => void;

class FakeWs implements WsLike {
  sent: Envelope[] = [];
  bufferedAmount = 0;
  private handlers = new Map<string, Handler[]>();
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string): void { this.sent.push(JSON.parse(data) as Envelope); }
  close(code?: number): void { this.emit('close', code ?? 1000); }
  terminate(): void {}
  on(event: string, cb: (...args: never[]) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb as Handler]);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  push(env: Envelope): void { this.emit('message', { toString: () => JSON.stringify(env) }); }
  ack(capabilities: string[] = []): void {
    this.emit('open');
    this.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
      serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1', capabilities,
    } });
  }
}

const RELAY = 'wss://relay.example/ws';
const OFFICIAL = 'wss://official.example/ws';
const SHARED_PEER = sharedTaskHostPeer('task-a', 'host-device');

function harness(selfHosted: { value: boolean }) {
  const sockets: FakeWs[] = [];
  const common: Pick<DeviceLinkClientOptions, 'getHello' | 'createWebSocket'> = {
    getHello: () => ({ capabilities: [], deviceName: 'd', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: (url, headers) => {
      const socket = new FakeWs(url, headers as Record<string, string>);
      sockets.push(socket);
      return socket;
    },
  };
  const client = new RoutedDeviceLinkClient({
    ...common,
    getWsUrl: () => (selfHosted.value ? RELAY : OFFICIAL),
    getToken: async () => (selfHosted.value ? 'relay-credential' : 'account-token'),
    authorizationScheme: () => (selfHosted.value ? 'CindyRelay' : 'Bearer'),
  }, {
    active: () => selfHosted.value,
    options: { ...common, getWsUrl: () => OFFICIAL, getToken: async () => 'account-token' },
  });
  const socketTo = (url: string) => {
    const socket = sockets.filter((item) => item.url === url).at(-1);
    if (!socket) throw new Error(`no socket to ${url}`);
    return socket;
  };
  const tick = () => vi.advanceTimersByTimeAsync(1);
  return { client, sockets, socketTo, tick };
}

async function onlineSelfHosted() {
  const h = harness({ value: true });
  h.client.start();
  await h.tick();
  h.socketTo(RELAY).ack();
  h.socketTo(OFFICIAL).ack([SHARED_TASK_RELAY_CAPABILITY]);
  await h.tick();
  return h;
}

describe('RoutedDeviceLinkClient', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  // PR #9937: Host history bases subscribe to the routed facade, not its inner
  // clients. Existing routing tests did not observe inbound release events.
  // Minimal regression: kick an old controller on the compatibility connection.
  // Unit, fake sockets; also cover primary, cross-account, late resource pins,
  // timeout retention and observer disposal without touching another peer.
  it('forwards inbound releases from every connection and disposes late subscriptions', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options(RELAY), { active: () => true, options: options(OFFICIAL) },
      { active: () => true, useForPeer: peer => peer === 'old-device', options: options('ws://legacy') });
    const released: string[] = [];
    const off = client.onInboundPeerReleased(peer => released.push(peer));
    const retire = client.registerScopedConnection({ kind: 'shared-task', resourceId: 'pinned' }, options('ws://pinned'));
    const pinned = sharedTaskHostPeer('pinned', 'host-device');
    client.start(); await vi.advanceTimersByTimeAsync(1);
    for (const socket of sockets) socket.ack([SHARED_TASK_RELAY_CAPABILITY]);
    await vi.advanceTimersByTimeAsync(1);
    const peers = ['primary-device', 'old-device', SHARED_PEER, pinned];
    for (const peer of peers) {
      client.closeLink(peer, 'transport-timeout', 'inbound');
      client.closeLink(peer, 'user');
    }
    expect(released).toEqual([]);
    for (const peer of peers) client.closeLink(peer, 'revoked', 'inbound');
    expect(released).toEqual(peers);
    off();
    for (const peer of peers) client.closeLink(peer, 'revoked', 'inbound');
    expect(released).toEqual(peers);
    retire(); client.stop();
  });
  // Official V2 must not open two V1 sockets with the same physical identity:
  // they would continuously evict each other. Existing tests use distinct origins.
  // Unit, fake socket; observable routing includes old and new scoped resources.
  it('shares the official compatibility socket between legacy devices and old scoped resources', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({ getWsUrl: () => url, getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; } });
    const client = new RoutedDeviceLinkClient(options(RELAY), { active: () => true, useLegacyConnection: () => true,
      options: options(OFFICIAL) }, { active: () => true, useForPeer: () => true, options: options(OFFICIAL) });
    client.start(); await vi.advanceTimersByTimeAsync(1);
    expect(sockets.filter(s => s.url === OFFICIAL)).toHaveLength(1);
    for (const socket of sockets) socket.ack([SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY]);
    await vi.advanceTimersByTimeAsync(1);
    const compatibility = client.connectionFor(SHARED_PEER);
    expect(client.connectionFor('old-device')).toBe(compatibility);
    expect(compatibility).not.toBe(client);
    client.registerScopedConnection({ kind: 'shared-task', resourceId: 'new-task' }, 'primary');
    expect(client.connectionFor(sharedTaskHostPeer('new-task', 'host-device'))).toBe(client);
    expect(client.connectionFor(SHARED_PEER)).toBe(compatibility);
    // Releasing a mistaken primary pin restores compatibility routing instead of retiring the resource.
    const mistaken = { kind: 'provider-share' as const, resourceId: 'legacy-v1' };
    const guestPeer = providerShareGuestPeer('legacy-v1', 'm1', 'guest');
    const received: Envelope[] = [];
    client.onFrame(frame => received.push(frame));
    client.registerScopedConnection(mistaken, 'primary');
    expect(client.connectionFor(guestPeer)).toBe(client);
    const officialWs = sockets.find(s => s.url === OFFICIAL)!;
    const inbound = {
      v: PROTOCOL_VERSION, kind: 'push' as const, src: 'guest', dst: 'dev-self',
      providerShare: { shareId: 'legacy-v1', source: { role: 'guest' as const, memberId: 'm1' }, target: { role: 'host' as const } },
      payload: { channel: 'provider-share:test', payload: 'v1' },
    };
    officialWs.push(inbound);
    expect(received).toHaveLength(0);
    client.releaseScopedConnectionPin(mistaken);
    expect(client.connectionFor(guestPeer)).toBe(compatibility);
    officialWs.push(inbound);
    expect(received).toHaveLength(1);
    client.stop();
  });
  // V2 self-hosted parity: a resource pin overrides the official V1 route.
  // Existing tests only know static account-wide routes. Minimal failure: two
  // tasks with separate relays, registered after observers/start; a retired pin
  // must fail closed. Unit tier, fake sockets, no real waits.
  it('pins scoped resources independently, joins late events and never falls back after retirement', async () => {
    const h = await onlineSelfHosted();
    const received: Envelope[] = [];
    const off = h.client.onFrame(frame => received.push(frame));
    const resource = (task: string, address: string) => h.client.registerScopedConnection({ kind: 'shared-task', resourceId: task }, {
      getWsUrl: () => address, getToken: async () => 'resource-proof',
      getHello: () => ({ deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: (url, headers) => { const socket = new FakeWs(url, headers); h.sockets.push(socket); return socket; },
    });
    const retire = resource('task-a', 'wss://private-a.example/ws');
    const retireB = resource('task-b', 'wss://private-b.example/ws'); await h.tick();
    const a = h.socketTo('wss://private-a.example/ws'), b = h.socketTo('wss://private-b.example/ws');
    a.ack([SHARED_TASK_RELAY_CAPABILITY]); b.ack([SHARED_TASK_RELAY_CAPABILITY]); await h.tick();
    void h.client.openLink(SHARED_PEER, {}).catch(() => undefined);
    void h.client.openLink(sharedTaskHostPeer('task-b', 'host-device'), {}).catch(() => undefined); await h.tick();
    expect(a.sent.some(frame => frame.kind === 'link-open' && frame.sharedTask?.sharedTaskId === 'task-a')).toBe(true);
    expect(b.sent.some(frame => frame.kind === 'link-open' && frame.sharedTask?.sharedTaskId === 'task-b')).toBe(true);
    expect(h.socketTo(OFFICIAL).sent.some(frame => frame.kind === 'link-open')).toBe(false);
    const push = { v: PROTOCOL_VERSION, kind: 'push' as const, src: 'host-device', dst: 'dev-self',
      sharedTask: { sharedTaskId: 'task-a', source: { role: 'host' as const }, target: { role: 'guest' as const, memberId: 'member-a' } },
      payload: { channel: 'shared:update', payload: 'private' } };
    a.push(push); b.push(push); h.socketTo(OFFICIAL).push(push);
    expect(received.filter(frame => frame.kind === 'push')).toHaveLength(1);
    retire();
    expect(h.client.connectionFor(SHARED_PEER).getStatus()).toBe('stopped');
    void h.client.openLink(SHARED_PEER, {}).catch(() => undefined); await h.tick();
    expect(h.socketTo(OFFICIAL).sent.some(frame => frame.kind === 'link-open')).toBe(false);
    off(); b.push({ ...push, sharedTask: { ...push.sharedTask, sharedTaskId: 'task-b' } });
    expect(received.filter(frame => frame.kind === 'push')).toHaveLength(1);
    h.socketTo(RELAY).close(4410); h.socketTo(OFFICIAL).close(4410); await h.tick();
    expect(h.client.getStatus()).toBe('stopped');
    expect(h.client.hasOnlineConnection()).toBe(true); // Private task B still supports foreground recovery.
    retireB(); expect(h.client.hasOnlineConnection()).toBe(false);
    h.client.stop();
  });
  // A directory outage is not permission to send business data in cleartext; only an authenticated peer handshake can select V1.
  it.each([false, true])('probes only the link handshake and chooses the peer\'s confirmed transport (V2=%s)', async (newer) => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: () => false, probeForPeer: () => true,
      primaryCapability: 'agent-net-node-v2', options: options('ws://v1-relay'),
    });
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    const opened = client.openLink('known-peer', {}); await vi.advanceTimersByTimeAsync(1);
    const probe = legacy.sent.find((f) => f.kind === 'link-open')!;
    expect(primary.sent.some((f) => f.kind === 'link-open')).toBe(false);
    legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: probe.id, src: 'known-peer', payload: {
      appVersion: '1', allowlistHash: 'unit', capabilities: newer ? ['agent-net-node-v2'] : [],
    } }); await vi.advanceTimersByTimeAsync(1);
    if (newer) {
      const actual = primary.sent.find((f) => f.kind === 'link-open')!;
      expect(actual).toBeDefined();
      primary.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: actual.id, src: 'known-peer', payload: { appVersion: '1', allowlistHash: 'unit' } });
    }
    await opened;
    void client.invoke('known-peer', { channel: 'private:business', args: ['secret'] }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(primary.sent.some((f) => f.kind === 'invoke')).toBe(newer);
    expect(legacy.sent.some((f) => f.kind === 'invoke')).toBe(!newer);
    client.stop();
  });
  // #15726: a mixed-version peer advertised V2 before first enrollment, then restarted with V2 off.
  // The controller stays running. Its next business read needs a fresh handshake with that peer.
  it.each(['inbound', 'outbound'])('renegotiates an unsigned %s V2 hint after the peer returns to Device Link', async (direction) => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const peer = 'never-enrolled';
    let directoryReady = direction === 'outbound';
    const client = new RoutedDeviceLinkClient(options(RELAY), undefined, {
      active: () => true, useForPeer: id => directoryReady && id === peer, probeForPeer: () => false,
      primaryCapability: 'agent-net-node-v2', options: options(OFFICIAL),
      openOnPrimary: async () => { throw new Error('session unavailable'); },
    });
    client.onFrame(frame => {
      if (frame.kind === 'link-open' && frame.src && frame.id) client.sendLinkAccept(frame.src, frame.id, { appVersion: '1', allowlistHash: 'unit' });
    });
    client.start();
    try {
      await vi.advanceTimersByTimeAsync(1);
      const legacy = sockets.find(socket => socket.url === OFFICIAL)!;
      for (const socket of sockets) socket.ack();
      if (direction === 'outbound') {
        const first = expect(client.openLink(peer, {})).rejects.toThrow('session unavailable');
        await vi.advanceTimersByTimeAsync(1);
        const initial = legacy.sent.find(frame => frame.kind === 'link-open')!;
        legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: initial.id, src: peer,
          payload: { appVersion: '1', allowlistHash: 'unit', capabilities: ['agent-net-node-v2'] } });
        await first;
      } else {
        legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'incoming', src: peer,
          payload: { controllerName: 'peer', protocolVersion: PROTOCOL_VERSION, appVersion: '1', capabilities: ['agent-net-node-v2'] } });
        expect(legacy.sent.some(frame => frame.kind === 'link-accept' && frame.id === 'incoming')).toBe(true);
        directoryReady = true;
      }
      const probeCount = legacy.sent.filter(frame => frame.kind === 'link-open').length;
      const restored = client.openLink(peer, {});
      void restored.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1);
      const probes = legacy.sent.filter(frame => frame.kind === 'link-open');
      expect(probes).toHaveLength(probeCount + 1);
      legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: probes[probeCount].id, src: peer,
        payload: { appVersion: '1', allowlistHash: 'unit' } });
      await restored;
      const read = client.invoke(peer, { channel: 'local-db:sessions:list', args: [] });
      await vi.advanceTimersByTimeAsync(1);
      const invokes = sockets.flatMap(socket => socket.sent.filter(frame => frame.kind === 'invoke'));
      expect(invokes).toHaveLength(1);
      expect(legacy.sent).toContain(invokes[0]);
      legacy.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: peer, id: invokes[0].id, payload: { ok: true, result: ['session'] } });
      await expect(read).resolves.toMatchObject({ ok: true, result: ['session'] });
    } finally { client.stop(); }
  });
  // 2026-11-17: a peer probed during its restart attests the newer transport before it is reachable there; the host opens the link
  // on its own channel to that peer (Agent-Net sessions) instead of queueing a link-open frame on the main connection.
  it('lets the host re-open a peer that prefers the main connection on its own channel, or fall back to the main connection', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const seen: string[] = [];
    let ownChannel = true;
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: () => false, probeForPeer: () => true, primaryCapability: 'agent-net-node-v2',
      openOnPrimary: async (peer, _payload, _timeout, primaryOpen) => {
        seen.push(peer);
        return ownChannel ? { appVersion: 'own-channel', allowlistHash: 'own' } : primaryOpen();
      },
      options: options('ws://v1-relay'),
    });
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    const probeAccepted = async (peer: string) => {
      const probe = legacy.sent.find((f) => f.kind === 'link-open' && f.dst === peer)!;
      legacy.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: probe.id, src: peer, payload: {
        appVersion: '1', allowlistHash: 'unit', capabilities: ['agent-net-node-v2'] } });
      await vi.advanceTimersByTimeAsync(1);
    };
    const own = client.openLink('restarting-peer', {}); await vi.advanceTimersByTimeAsync(1);
    await probeAccepted('restarting-peer');
    await expect(own).resolves.toMatchObject({ appVersion: 'own-channel' });
    expect(primary.sent.some((f) => f.kind === 'link-open')).toBe(false);
    ownChannel = false;
    const fallback = client.openLink('other-peer', {}); await vi.advanceTimersByTimeAsync(1);
    await probeAccepted('other-peer');
    const actual = primary.sent.find((f) => f.kind === 'link-open' && f.dst === 'other-peer')!;
    expect(actual).toBeDefined();
    primary.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: actual.id, src: 'other-peer', payload: { appVersion: '1', allowlistHash: 'unit' } });
    await expect(fallback).resolves.toMatchObject({ appVersion: '1' });
    expect(seen).toEqual(['restarting-peer', 'other-peer']);
    client.stop();
  });
  // 2026-11-17 audit: presence arriving on the compatibility socket never reached the host, so phones without the newer
  // transport and older Desktops no longer updated online/allow-control live while it was on.
  it('marks a legacy-only phone offline when its connection drops and leaves primary presence alone', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    let compatibility = true;
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => compatibility, useForPeer: (peer) => peer === 'phone', options: options('ws://v1-relay'),
    });
    const seen: string[] = [];
    client.onPresenceChanged((snap) => seen.push(`${snap.deviceId}:${snap.online}:${snap.busy}`));
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    expect(client.legacyConnection()).not.toBeNull();
    const presence = (socket: FakeWs, deviceId: string, online: boolean, busy = false) => socket.push({ v: PROTOCOL_VERSION,
      kind: 'presence-changed', payload: { deviceId, online, busy, deviceName: deviceId, platform: 'test', appVersion: '1', lastSeenAt: 1,
        remoteControlEnabled: true } });
    // A phone only the compatibility socket knows.
    presence(legacy, 'phone', true);
    presence(primary, 'desktop', true, true);
    presence(legacy, 'desktop', false);
    expect(seen).toEqual(['phone:true:false', 'desktop:true:true']);
    legacy.close(1006); await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['phone:true:false', 'desktop:true:true', 'phone:false:false']);
    client.stop();
    // Compatibility connection not running (the newer transport off): exactly the main connection's presence.
    compatibility = false; sockets.length = 0; seen.length = 0;
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const mainOnly = sockets.find((s) => s.url === 'ws://v2-node')!;
    mainOnly.ack(); await vi.advanceTimersByTimeAsync(1);
    expect(client.legacyConnection()).toBeNull();
    presence(mainOnly, 'desktop', false); presence(mainOnly, 'desktop', true, true);
    expect(seen).toEqual(['desktop:false:false', 'desktop:true:true']);
    client.stop();
  });
  // 2026-11-20 真机：手机换网时连 Agent-Net 主连接一起重建，所有会话被关掉、从头再连，约 12 秒才恢复（Device Link 1.8 秒）。
  // 失效后果：keepPrimary 不生效时主连接被换掉（第二条 v2 socket）；兼容连接不重建时它停在已失效的线路上。
  it.each([true, false])('restarts the compatibility connection after a network change and the main one only without keepPrimary (%s)', async (keepPrimary) => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: (peer) => peer === 'phone', options: options('ws://v1-relay'),
    });
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    client.restartConnections('network-path-changed', { keepPrimary });
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets.filter((s) => s.url === 'ws://v1-relay')).toHaveLength(2);
    expect(sockets.filter((s) => s.url === 'ws://v2-node')).toHaveLength(keepPrimary ? 1 : 2);
    expect(client.getStatus()).toBe(keepPrimary ? 'online' : 'connecting');
    client.stop();
  });
  // 2026-11-17：Node Host 没有单独的跨账号连接，兼容连接的 401 没人听，令牌一直不刷新、手机一直连不上它，状态里也看不到原因。
  it('reports a problem of the compatibility connection on its own, and leaves the main connection clear', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: (peer) => peer === 'phone', options: options('ws://v1-relay'),
    });
    const issues: Array<string | null> = [];
    const off = client.onLegacyConnectionIssue((issue) => issues.push(issue?.kind ?? null));
    client.start(); await vi.advanceTimersByTimeAsync(1);
    sockets.find((s) => s.url === 'ws://v2-node')!.ack();
    const legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    legacy.emit('error', new Error('Unexpected server response: 401'));
    legacy.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1);
    expect(issues).toContain('auth-failed');
    expect(client.getConnectionIssue()).toBeNull();
    off(); client.stop();
  });

  it('routes only peers without V2 to the compatibility socket and replies on the path which accepted a request', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: (peer) => peer === 'old-device', options: options('ws://v1-relay'),
    });
    client.onFrame((frame) => { if (frame.kind === 'link-open' && frame.src && frame.id) client.sendLinkAccept(frame.src, frame.id, { appVersion: '1', allowlistHash: 'unit' }); });
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    void client.openLink('new-device', {}).catch(() => undefined);
    void client.openLink('old-device', {}).catch(() => undefined); await vi.advanceTimersByTimeAsync(1);
    expect(primary.sent.some((f) => f.kind === 'link-open' && f.dst === 'new-device')).toBe(true);
    expect(legacy.sent.some((f) => f.kind === 'link-open' && f.dst === 'old-device')).toBe(true);
    legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', src: 'new-device', id: 'request-on-old-path',
      payload: { controllerName: 'unit', protocolVersion: PROTOCOL_VERSION, appVersion: '1' } });
    expect(legacy.sent.some((f) => f.kind === 'link-accept' && f.id === 'request-on-old-path')).toBe(true);
    expect(primary.sent.some((f) => f.kind === 'link-accept' && f.id === 'request-on-old-path')).toBe(false);
    client.stop();
  });

  // 2026-11-17: a Desktop slept overnight; after wake a peer carried by the
  // compatibility connection stayed "offline" in the UI for 40+ minutes while its
  // invokes succeeded. Only the primary's presence reached the host, so the
  // compatibility relay's real online presence for that peer was dropped and the
  // host had to rely on a directory REST read that failed at wake. Presence must
  // come from the connection that actually carries the peer; the primary's view of
  // such a peer is not authoritative, and peers on the primary are unaffected.
  it('reports each peer\'s presence from the connection that carries it', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: (peer) => peer === 'old-device', options: options('ws://v1-relay'),
    });
    const seen: string[] = [];
    const off = client.onPresenceChanged((snap) => seen.push(`${snap.deviceId}:${snap.online}`));
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!, legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack(); legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    const presence = (socket: FakeWs, deviceId: string, online: boolean) => socket.push({ v: PROTOCOL_VERSION,
      kind: 'presence-changed', payload: { deviceId, deviceName: deviceId, online, remoteControlEnabled: online,
        platform: 'darwin', appVersion: '1', busy: false, lastSeenAt: 1 } });

    presence(primary, 'old-device', false); // the primary has no route to it: not authoritative
    presence(legacy, 'old-device', true);
    presence(primary, 'new-device', true);
    presence(legacy, 'new-device', false); // carried by the primary: the compatibility view is ignored
    expect(seen).toEqual(['old-device:true', 'new-device:true']);

    off();
    presence(legacy, 'old-device', false);
    expect(seen).toHaveLength(2);
    client.stop();
  });

  // PR #11052 review: the compatibility relay can report a peer online before the
  // route to it is known (the Agent-Net roster arrives later). That presence must be
  // handed over once the route is decided, and again after the primary reconnects,
  // because the host clears its presence view on every primary disconnect.
  it('hands over presence that arrived before the peer\'s route was known', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    let rosterKnown = false;
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true, useForPeer: (peer) => rosterKnown && peer === 'old-device', options: options('ws://v1-relay'),
    });
    const seen: string[] = [];
    client.onPresenceChanged((snap) => seen.push(`${snap.deviceId}:${snap.online}`));
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    legacy.ack(); await vi.advanceTimersByTimeAsync(1);
    legacy.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'old-device', deviceName: 'old',
      online: true, remoteControlEnabled: true, platform: 'darwin', appVersion: '1', busy: false, lastSeenAt: 1 } });
    expect(seen).toEqual([]);

    rosterKnown = true;
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!;
    primary.ack(); await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['old-device:true']);

    primary.close(1006); await vi.advanceTimersByTimeAsync(5_000);
    sockets.filter((s) => s.url === 'ws://v2-node').at(-1)!.ack(); await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['old-device:true', 'old-device:true']);
    client.stop();
  });

  it('opens no second connection on the official route, so scoped peers stay on the only socket', async () => {
    const h = harness({ value: false });
    h.client.start();
    await h.tick();
    expect(h.sockets).toHaveLength(1);
    h.socketTo(OFFICIAL).ack([SHARED_TASK_RELAY_CAPABILITY]);
    await h.tick();

    expect(h.sockets).toHaveLength(1);
    expect(h.client.crossAccountConnection()).toBe(h.client);
    expect(h.client.connectionFor(SHARED_PEER)).toBe(h.client);
    void h.client.invoke(SHARED_PEER, { channel: 'c', args: [] }).catch(() => undefined);
    await h.tick();
    expect(h.socketTo(OFFICIAL).sent.at(-1)).toMatchObject({ dst: 'host-device', sharedTask: { sharedTaskId: 'task-a' } });
    h.client.stop();
  });

  it('sends cross-account frames to the official relay with the account token, and the rest to the own relay', async () => {
    const h = await onlineSelfHosted();
    expect(h.socketTo(RELAY).headers.authorization).toBe('CindyRelay relay-credential');
    expect(h.socketTo(OFFICIAL).headers.authorization).toBe('Bearer account-token');

    void h.client.invoke(SHARED_PEER, { channel: 'shared', args: [] }).catch(() => undefined);
    void h.client.invoke('same-account-device', { channel: 'own', args: [] }).catch(() => undefined);
    await h.tick();

    const invokes = (socket: FakeWs) => socket.sent.filter((frame) => frame.kind === 'invoke' || frame.kind === 'link-open');
    expect(invokes(h.socketTo(OFFICIAL)).map((frame) => frame.dst)).toEqual(['host-device']);
    expect(invokes(h.socketTo(RELAY)).map((frame) => frame.dst)).toEqual(['same-account-device']);
    h.client.stop();
  });

  // New read channel must negotiate support, stay on the selected self-hosted route,
  // and return the host result without exposing it to the official connection.
  it('negotiates GitHub reads and completes them on the self-hosted relay', async () => {
    const h = await onlineSelfHosted();
    const peer = 'same-account-device';
    const payload = { channel: 'git-context:github-read', args: [{ method: 'get_pr_status', args: { pr: { repo: 'o/r', number: 1 } } }] };
    expect(await h.client.invoke(peer, payload)).toMatchObject({ ok: false, error: { message: expect.stringContaining('GITHUB_READ_UNSUPPORTED') } });
    const socket = h.socketTo(RELAY);
    const opening = h.client.openLink(peer, { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
    await h.tick();
    const request = socket.sent.filter(frame => frame.kind === 'link-open').at(-1)!;
    socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: peer,
      payload: { appVersion: '1', allowlistHash: 'hash', capabilities: ['github-read-v1'] } });
    await opening;
    // 远程连接拓扑:路由客户端的快照经基类读自建中转那条连接;这里的对端没声明可靠传输,是 legacy 链路,不算拓扑里的链路。
    expect(h.client.getPeerLinkSnapshots()).toEqual([]);
    expect(h.client.getRelayRttMs()).toBeNull();
    const result = h.client.invoke(peer, payload);
    await h.tick();
    const invoke = socket.sent.filter(frame => frame.kind === 'invoke').at(-1)!;
    expect(invoke.payload).toMatchObject(payload);
    socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: invoke.id, src: peer,
      payload: { ok: true, result: { head_sha: 'current', source_device: peer } } });
    expect(await result).toMatchObject({ ok: true, result: { head_sha: 'current' } });
    expect(h.socketTo(OFFICIAL).sent.some(frame => frame.kind === 'invoke')).toBe(false);
    h.client.stop();
  });

  it('never lets a same-account peer reach this device through the official connection', async () => {
    const h = await onlineSelfHosted();
    const frames: Envelope[] = [];
    h.client.onFrame((env) => { frames.push(env); });
    const official = h.socketTo(OFFICIAL);

    official.push({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'r1', src: 'same-account-device', dst: 'dev-self',
      payload: { channel: 'maker:fs:read', args: [] } });
    official.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'r2', src: 'same-account-device', dst: 'dev-self', payload: {} });
    await h.tick();

    expect(frames).toEqual([]);
    expect(official.sent.at(-1)).toMatchObject({ kind: 'link-close', dst: 'same-account-device', payload: { reason: 'toggle-off' } });
    h.client.stop();
  });

  it('delivers relay-scoped cross-account frames from the official connection to host handlers', async () => {
    const h = await onlineSelfHosted();
    const frames: Envelope[] = [];
    h.client.onFrame((env) => { frames.push(env); });

    h.socketTo(OFFICIAL).push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'r1', src: 'guest-device', dst: 'dev-self',
      payload: { controllerName: 'guest', protocolVersion: 1, appVersion: '1' },
      sharedTask: { sharedTaskId: 'task-a', source: { role: 'guest', memberId: 'member' }, target: { role: 'host' } } });
    await h.tick();

    expect(frames.map((frame) => frame.kind)).toEqual(['link-open']);
    h.client.stop();
  });

  it('keeps each connection\'s outage on its own side', async () => {
    const h = await onlineSelfHosted();
    const primary: string[] = [];
    const crossAccount: string[] = [];
    h.client.onStatusChange((status) => primary.push(status));
    h.client.onSeparateCrossAccountStatus((status) => crossAccount.push(status));

    h.socketTo(OFFICIAL).close(1006);
    await h.tick();
    expect(primary).toEqual([]);
    expect(h.client.getStatus()).toBe('online');
    expect(crossAccount.length).toBeGreaterThan(0);
    expect(h.client.crossAccountConnection().getStatus()).not.toBe('online');
    h.client.stop();
  });

  it('keeps shared work online when the own relay removes this device, and stops both for the host', async () => {
    const h = await onlineSelfHosted();
    const relay = h.socketTo(RELAY);
    relay.close(4410);
    await h.tick();

    expect(h.client.getStatus()).toBe('stopped');
    expect(h.client.getConnectionIssue()?.kind).toBe('device-removed');
    const crossAccount = h.client.crossAccountConnection();
    expect(crossAccount).not.toBe(h.client);
    expect(crossAccount.getStatus()).toBe('online');

    h.client.stop();
    expect(crossAccount.getStatus()).toBe('stopped');
  });

  it('restarts the official connection after the host stops and reconnects from the background', async () => {
    const h = await onlineSelfHosted();
    h.client.stop();
    const before = h.sockets.length;

    h.client.connectAllNow('appstate-active');
    await h.tick();

    expect(h.sockets.slice(before).map((socket) => socket.url).sort()).toEqual([OFFICIAL, RELAY].sort());
    h.client.stop();
  });

  it('mirrors presence to the official relay, which gates guests on it', async () => {
    const h = await onlineSelfHosted();
    h.client.sendPresence({ remoteControlEnabled: false });
    await h.tick();
    const presence = (socket: FakeWs) => socket.sent.filter((frame) => frame.kind === 'presence-set').at(-1)?.payload;
    expect(presence(h.socketTo(OFFICIAL))).toMatchObject({ remoteControlEnabled: false });
    expect(presence(h.socketTo(RELAY))).toMatchObject({ remoteControlEnabled: false });
    h.client.stop();
  });

  it('connectAllNow after stop starts the legacy connection once without a duplicate connectNow race', async () => {
    const sockets: FakeWs[] = [];
    const common: Pick<DeviceLinkClientOptions, 'getHello' | 'createWebSocket'> = {
      getHello: () => ({ capabilities: [], deviceName: 'phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: (url, headers) => {
        const socket = new FakeWs(url, headers as Record<string, string>);
        sockets.push(socket);
        return socket;
      },
    };
    const legacyConnectCalls: string[] = [];
    const client = new RoutedDeviceLinkClient(
      { ...common, getWsUrl: () => 'ws://agent-net', getToken: async () => 't' },
      undefined,
      {
        active: () => true,
        options: {
          ...common,
          getWsUrl: () => 'ws://legacy',
          getToken: async () => 't',
          logger: {
            debug: (message) => { if (typeof message === 'string' && message.includes('connecting')) legacyConnectCalls.push(message); },
            info: (message) => { if (typeof message === 'string' && message.includes('connecting')) legacyConnectCalls.push(message); },
            warn: () => {},
            error: () => {},
          },
        },
        useForPeer: () => false,
      },
    );
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    client.stop();
    const before = sockets.length;
    legacyConnectCalls.length = 0;

    client.connectAllNow('appstate-active');
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets.slice(before).filter((socket) => socket.url === 'ws://legacy')).toHaveLength(1);
    expect(legacyConnectCalls).toHaveLength(1);
    client.stop();
  });

  it('closes the probed legacy link immediately when prefersPrimary hands the peer off to primary', async () => {
    const sockets: FakeWs[] = [];
    const common: Pick<DeviceLinkClientOptions, 'getHello' | 'createWebSocket'> = {
      getHello: () => ({ capabilities: ['agent-net-v2'], deviceName: 'phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false }),
      createWebSocket: (url, headers) => {
        const socket = new FakeWs(url, headers as Record<string, string>);
        sockets.push(socket);
        return socket;
      },
    };
    const client = new RoutedDeviceLinkClient(
      { ...common, getWsUrl: () => 'ws://agent-net', getToken: async () => 't' },
      undefined,
      {
        active: () => true,
        options: { ...common, getWsUrl: () => 'ws://legacy', getToken: async () => 't' },
        useForPeer: () => false,
        probeForPeer: () => true,
        primaryCapability: 'agent-net-v2',
      },
    );
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://agent-net')!;
    const legacy = sockets.find((s) => s.url === 'ws://legacy')!;
    primary.ack();
    legacy.ack();
    await vi.advanceTimersByTimeAsync(1);

    const opening = client.openLink('mac-1', { capabilities: ['agent-net-v2'] });
    await vi.advanceTimersByTimeAsync(1);
    const legacyOpen = legacy.sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'mac-1')!;
    expect(legacyOpen).toBeDefined();
    legacy.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: legacyOpen.id,
      src: 'mac-1',
      dst: 'dev-self',
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities: ['agent-net-v2'] },
    });
    await vi.advanceTimersByTimeAsync(1);

    // Probed legacy link must be closed immediately so its direct-link negotiator stops.
    expect(legacy.sent.some((frame) => frame.kind === 'link-close' && frame.dst === 'mac-1')).toBe(true);
    const primaryOpen = primary.sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'mac-1')!;
    expect(primaryOpen).toBeDefined();
    primary.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: primaryOpen.id,
      src: 'mac-1',
      dst: 'dev-self',
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities: ['agent-net-v2'] },
    });
    await expect(opening).resolves.toMatchObject({ capabilities: ['agent-net-v2'] });
    client.stop();
  });

  // 测试价值
  // - 生产入口与可观察结果：生产 `RoutedDeviceLinkClient` 处理瞬态像素回复（`ephemeral: true` + `authorizeSend` + `fallbackPayload`），
  //   断言底层 socket 实际写出的线缆帧与连接打开记录。
  // - Bug／规则依据：PR #15383 评审指出，当主连接底层为异步排队型 socket（`asyncQueuedSend: true`，如 AgentNetWorkerSocket）时，
  //   必须在入队前就返回无像素 `unavailable`，同时保留「仅使用 Agent-Net」的传输策略；受支持的同步直写连接则在授权时出图、等待期间撤权时零像素。
  // - 现有覆盖缺口：已有 routedClient 测试未覆盖 `asyncQueuedSend` 能力门控与 `ephemeral` 像素回包在同步/异步连接下的行为差异。
  // - 最小失败输入：向主连接（`asyncQueuedSend: true`）与兼容直写连接分别投递合成 JPEG 缩略图回复，并覆盖等待期撤权与仅 Agent-Net 策略。
  // - tier：unit（fake WebSocket + fake timers，无真实网络等待）。
  it('enforces ephemeral pixel send capability across RoutedDeviceLinkClient primary async-queued and supported direct sockets', async () => {
    const SYNTHETIC_JPEG = 'SYNTHETIC_JPEG_PIXELS_ROUTED_BASE64';
    const pixelPayload = {
      ok: true as const,
      result: { version: 1, status: 'ok', mimeType: 'image/jpeg', dataBase64: SYNTHETIC_JPEG, width: 320, height: 180, capturedAt: '2026-12-03T00:00:00.000Z' },
    };
    const fallbackPayload = {
      ok: true as const,
      result: { version: 1, status: 'unavailable', capturedAt: '2026-12-03T00:00:00.000Z' },
    };

    // 1) "Agent-Net only" policy: primary is async-queued (`asyncQueuedSend: true`), legacy disabled.
    const onlyEncryptedSockets: FakeWs[] = [];
    let legacyCreateCalls = 0;
    const onlyEncryptedClient = new RoutedDeviceLinkClient(
      {
        getWsUrl: () => 'ws://agent-net-primary',
        getToken: async () => 'agent-net-local-node',
        getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (url, headers) => {
          const ws = Object.assign(new FakeWs(url, headers as Record<string, string>), { asyncQueuedSend: true as const });
          onlyEncryptedSockets.push(ws);
          return ws;
        },
      },
      undefined,
      {
        active: () => false,
        useForPeer: () => false,
        options: {
          getWsUrl: () => 'ws://legacy-must-stay-off',
          getToken: async () => 'account-token',
          getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
          createWebSocket: (url, headers) => {
            legacyCreateCalls += 1;
            return new FakeWs(url, headers as Record<string, string>);
          },
        },
      },
    );
    onlyEncryptedClient.start();
    await vi.advanceTimersByTimeAsync(1);
    const primaryAsync = onlyEncryptedSockets[0]!;
    primaryAsync.ack();
    await vi.advanceTimersByTimeAsync(1);
    primaryAsync.sent.length = 0;

    onlyEncryptedClient.sendInvokeResult('peer-agent-net', 'req-async-1', pixelPayload, {
      authorizeSend: () => true,
      ephemeral: true,
      fallbackPayload,
    });
    expect(legacyCreateCalls).toBe(0);
    expect(primaryAsync.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(false);
    const asyncFallback = primaryAsync.sent.find((frame) => frame.kind === 'invoke-result' && frame.id === 'req-async-1');
    expect(asyncFallback?.payload).toEqual(fallbackPayload);
    onlyEncryptedClient.stop();

    // 2) Supported synchronous direct socket (legacy compatibility connection):
    //    authorized sends synthetic JPEG; revoking before or while waiting emits ZERO pixels.
    const hybridSockets: FakeWs[] = [];
    const hybridClient = new RoutedDeviceLinkClient(
      {
        getWsUrl: () => 'ws://agent-net-primary',
        getToken: async () => 'agent-net-local-node',
        getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (url, headers) => {
          const ws = Object.assign(new FakeWs(url, headers as Record<string, string>), { asyncQueuedSend: true as const });
          hybridSockets.push(ws);
          return ws;
        },
      },
      undefined,
      {
        active: () => true,
        useForPeer: (peer) => peer === 'legacy-peer',
        options: {
          getWsUrl: () => 'ws://legacy-direct',
          getToken: async () => 'account-token',
          getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
          createWebSocket: (url, headers) => {
            const ws = new FakeWs(url, headers as Record<string, string>);
            hybridSockets.push(ws);
            return ws;
          },
        },
      },
    );
    const inboundRequests: Envelope[] = [];
    hybridClient.onFrame((frame) => { if (frame.kind === 'invoke') inboundRequests.push(frame); });
    hybridClient.start();
    await vi.advanceTimersByTimeAsync(1);
    const hybridPrimary = hybridSockets.find((s) => s.url === 'ws://agent-net-primary')!;
    const legacyDirect = hybridSockets.find((s) => s.url === 'ws://legacy-direct')!;
    hybridPrimary.ack();
    legacyDirect.ack();
    await vi.advanceTimersByTimeAsync(1);
    legacyDirect.sent.length = 0;

    // 2a) Authorized reply on supported legacy direct socket emits synthetic JPEG.
    legacyDirect.push({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'req-direct-ok', src: 'legacy-peer', dst: 'dev-self', payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [] } });
    expect(inboundRequests.some((f) => f.id === 'req-direct-ok')).toBe(true);
    hybridClient.sendInvokeResult('legacy-peer', 'req-direct-ok', pixelPayload, {
      authorizeSend: () => true,
      ephemeral: true,
      fallbackPayload,
    });
    const okFrame = legacyDirect.sent.find((frame) => frame.kind === 'invoke-result' && frame.id === 'req-direct-ok');
    expect(okFrame?.payload).toEqual(pixelPayload);

    // 2b) Revoked before send (e.g. privacy cover / OS lock during capture) emits ZERO pixels and pixel-free unavailable.
    legacyDirect.sent.length = 0;
    legacyDirect.push({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'req-direct-revoked', src: 'legacy-peer', dst: 'dev-self', payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [] } });
    let authorized = true;
    authorized = false;
    hybridClient.sendInvokeResult('legacy-peer', 'req-direct-revoked', pixelPayload, {
      authorizeSend: () => authorized,
      ephemeral: true,
      fallbackPayload,
    });
    expect(legacyDirect.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(false);
    const revokedFrame = legacyDirect.sent.find((frame) => frame.kind === 'invoke-result' && frame.id === 'req-direct-revoked');
    expect(revokedFrame?.payload).toEqual(fallbackPayload);

    // 2c) Waiting on an unready reliable link on the direct socket: ephemeral pixels are never queued
    //     for delayed release; revoking while waiting emits ZERO pixels after link recovery.
    const legacyConn = hybridClient.legacyConnection()!;
    const legacyPeerMap = (legacyConn as unknown as {
      peerTransport: Map<string, { reliable: boolean; sendPhase: string; streamId: string; nextSeq: number; pending: Map<number, { envelope: Envelope }> }>;
    }).peerTransport;
    legacyDirect.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-1',
      src: 'legacy-peer',
      dst: 'dev-self',
      payload: {
        controllerName: 'Legacy',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'stream-legacy-1',
        transportBaseSeq: 1,
      },
    });
    await vi.advanceTimersByTimeAsync(1);
    hybridClient.sendLinkAccept('legacy-peer', 'open-1', { appVersion: '1', allowlistHash: 'unit' });
    const legacyPeerState = legacyPeerMap.get('legacy-peer')!;
    expect(legacyPeerState.reliable).toBe(true);
    legacyPeerState.sendPhase = 'down';
    legacyDirect.sent.length = 0;

    let waitAuthorized = true;
    legacyDirect.push({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'req-direct-wait', src: 'legacy-peer', dst: 'dev-self', payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [] } });
    await vi.advanceTimersByTimeAsync(1);
    hybridClient.sendInvokeResult('legacy-peer', 'req-direct-wait', pixelPayload, {
      authorizeSend: () => waitAuthorized,
      ephemeral: true,
      fallbackPayload,
    });
    expect(
      Array.from(legacyPeerState.pending.values()).some((entry) => JSON.stringify(entry.envelope).includes(SYNTHETIC_JPEG)),
    ).toBe(false);
    // Revoke authorization while the link is waiting and verify zero pixels leave the wire.
    waitAuthorized = false;
    expect(legacyDirect.sent.some((frame) => JSON.stringify(frame).includes(SYNTHETIC_JPEG))).toBe(false);
    const waitFallback = legacyDirect.sent.find((frame) => frame.kind === 'invoke-result' && frame.id === 'req-direct-wait');
    expect(waitFallback?.payload).toEqual(fallbackPayload);

    hybridClient.stop();
  });

  // 依据：PR #14634 第九轮复审回归（兼容路由探测等待旧连接应答期间若调用授权失效，切回主连接前须关闭临时探测链路并阻止主连接或 openOnPrimary 握手）。
  // 覆盖缺口：此前 RoutedDeviceLinkClient.openLink 不接受 preSend，旧连接应答 prefersPrimary 后无条件发起主连接重开。
  // 最小失败输入（unit）：在 legacy link-open 应答前撤销 preSend，断言 legacy 已发 link-close、openOnPrimary 与 primary link-open 均为 0。
  it('aborts primary reopen without sending a primary link-open when preSend is revoked during legacy probe', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url,
      getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => {
        const socket = new FakeWs(address, headers);
        sockets.push(socket);
        return socket;
      },
    });
    const openOnPrimary = vi.fn(async (_peer, _payload, _timeout, primaryOpen) => primaryOpen());
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true,
      useForPeer: () => false,
      probeForPeer: () => true,
      primaryCapability: 'agent-net-v2',
      openOnPrimary,
      options: options('ws://v1-relay'),
    });
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!;
    const legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack();
    legacy.ack();
    await vi.advanceTimersByTimeAsync(1);

    let authorized = true;
    const opening = client.openLink('mac-1', { capabilities: ['agent-net-v2'] }, undefined, {
      preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
    });
    await vi.advanceTimersByTimeAsync(1);
    const legacyOpen = legacy.sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'mac-1')!;
    expect(legacyOpen).toBeDefined();

    // Caller loses authorization while waiting for the compatibility probe answer.
    authorized = false;
    legacy.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: legacyOpen.id,
      src: 'mac-1',
      dst: 'dev-self',
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities: ['agent-net-v2'] },
    });
    await expect(opening).rejects.toThrow('PLUGIN_REVOKED');

    expect(legacy.sent.some((frame) => frame.kind === 'link-close' && frame.dst === 'mac-1')).toBe(true);
    expect(openOnPrimary).not.toHaveBeenCalled();
    expect(primary.sent.some((frame) => frame.kind === 'link-open')).toBe(false);
    client.stop();
  });

  // 依据：PR #14634 第十轮复审回归（自建中转/兼容连接启用 peerChallenge 认证队列时，等待对端认证期间若调用方授权失效，队列放行前必须复验并取消待发建链帧）。
  // 覆盖缺口：此前 DeviceLinkClient.openLink 仅在入口复验 preSend，flushRelayChallenge 放行建链帧时未复验。
  // 最小失败输入（unit）：peerChallenge 初始 needed，openLink 入队后撤销 preSend，认证 ready 后断言拒绝且 socket 未写出 link-open。
  it.each([true, false])(
    'rechecks openLink preSend when draining the relay peerChallenge auth queue (revoked=%s)',
    async (revoked) => {
      const sockets: FakeWs[] = [];
      let ready = false;
      const session = {};
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://self-hosted-relay',
        getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => {
          const socket = new FakeWs(address, headers);
          sockets.push(socket);
          return socket;
        },
        frameAuth: () => ({
          sign: () => ({ signature: 'unit' }),
          verify: () => true,
          peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
        }),
      });
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = sockets[0]!;
      ws.ack();
      await vi.advanceTimersByTimeAsync(1);

      let authorized = true;
      const opening = client.openLink('legacy-peer', { controllerName: 'unit', protocolVersion: 1, appVersion: '1' }, 30_000, {
        preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);

      if (revoked) authorized = false;
      ready = true;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        id: 'auth-resp-1',
        src: 'legacy-peer',
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
      });

      if (revoked) {
        await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
        expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);
      } else {
        const sentOpen = ws.sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'legacy-peer')!;
        expect(sentOpen).toBeDefined();
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: sentOpen.id,
          src: 'legacy-peer',
          payload: { appVersion: '1', allowlistHash: 'unit' },
        });
        await expect(opening).resolves.toMatchObject({ appVersion: '1' });
      }
      client.stop();
    },
  );

  // 依据：PR #14634 第十轮复审回归（自建中转签名恢复重发 recoverRelayLinkOpen 也必须复验 preSend，撤权后取消待发请求且不再重发 link-open）。
  // 覆盖缺口：此前 recoverRelayLinkOpen 直接把旧 link-open 重新送进认证队列，未检查调用方是否仍获授权。
  // 最小失败输入（unit）：首次 link-open 已写出后对端发起认证挑战恢复，分别在恢复前/放行前撤权，断言 link-open 仍仅为首次 1 帧。
  it.each(['revoked-before-recover', 'revoked-before-recovery-flush', 'still-valid'] as const)(
    'rechecks openLink preSend during relay signature recovery resend (%s)',
    async (mode) => {
      const sockets: FakeWs[] = [];
      let ready = true;
      const session = {};
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://self-hosted-relay',
        getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => {
          const socket = new FakeWs(address, headers);
          sockets.push(socket);
          return socket;
        },
        frameAuth: () => ({
          sign: () => ({ signature: 'unit' }),
          verify: () => true,
          peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
        }),
      });
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = sockets[0]!;
      ws.ack();
      await vi.advanceTimersByTimeAsync(1);

      let authorized = true;
      const opening = client.openLink('legacy-peer', { controllerName: 'unit', protocolVersion: 1, appVersion: '1' }, 30_000, {
        preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(1);

      // Peer restarts / resets challenge and asks for relay auth; triggers recoverRelayLinkOpen.
      ready = false;
      if (mode === 'revoked-before-recover') authorized = false;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        id: 'peer-auth-req-1',
        src: 'legacy-peer',
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } },
      });

      if (mode === 'revoked-before-recover') {
        await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
        expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(1);
      } else {
        if (mode === 'revoked-before-recovery-flush') authorized = false;
        ready = true;
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          id: 'peer-auth-resp-1',
          src: 'legacy-peer',
          payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
        });
        if (mode === 'revoked-before-recovery-flush') {
          await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
          expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(1);
        } else {
          const opens = ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'legacy-peer');
          expect(opens).toHaveLength(2);
          ws.push({
            v: PROTOCOL_VERSION,
            kind: 'link-accept',
            id: opens[1]!.id,
            src: 'legacy-peer',
            payload: { appVersion: '1', allowlistHash: 'unit' },
          });
          await expect(opening).resolves.toMatchObject({ appVersion: '1' });
        }
      }
      client.stop();
    },
  );

  // 依据：PR #14634 第十一轮复审 P2 回归（接收端冷启动证书未就绪触发的独立认证探测须保留原有重试预算，即使共用队列中最后一条待发 link-open 已撤权）。
  // 覆盖缺口：此前 pruneRelayChallengeQueue 在 frames 为空时无条件清掉队列，导致独立探测在首次重试即终止。
  // 最小失败输入（unit）：冷启动验签失败且证书延迟就绪、无其他流量时，验证独立探测在定时重试后恢复认证，且已撤权 link-open 仍不写出。
  it.each(['standalone-cold-start', 'shared-with-revoked-openLink', 'frames-only-revoked'] as const)(
    'retains standalone relay auth probe retries across delayed cert readiness while still blocking revoked openLink (%s)',
    async (mode) => {
      const sockets: FakeWs[] = [];
      let certReady = false;
      let ready = false;
      const session = {};
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://self-hosted-relay',
        getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => {
          const socket = new FakeWs(address, headers);
          sockets.push(socket);
          return socket;
        },
        frameAuth: () => ({
          sign: () => ({ signature: 'unit' }),
          verify: () => certReady,
          peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
        }),
      });
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = sockets[0]!;
      ws.ack();
      await vi.advanceTimersByTimeAsync(1);

      const authProbes = () =>
        ws.sent.filter(
          (frame) =>
            frame.kind === 'push'
            && frame.dst === 'peer-cold'
            && (frame.payload as { channel?: unknown; payload?: { type?: unknown } } | undefined)?.channel === RELAY_AUTH_CHANNEL
            && (frame.payload as { payload?: { type?: unknown } } | undefined)?.payload?.type === 'request',
        );

      let authorized = true;
      let openingOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
      if (mode !== 'standalone-cold-start') {
        openingOutcome = client.openLink('peer-cold', { controllerName: 'unit', protocolVersion: 1, appVersion: '1' }, 30_000, {
          preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
        }).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        await vi.advanceTimersByTimeAsync(1);
      }
      if (mode !== 'frames-only-revoked') {
        // Inbound frame arrives before peer certificate is ready -> rejected verify triggers standalone probe.
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: 'inbound-cold-1',
          src: 'peer-cold',
          payload: { controllerName: 'peer', protocolVersion: 1, appVersion: '1' },
        });
      }
      expect(authProbes().length).toBeGreaterThanOrEqual(1);
      const initialProbeCount = authProbes().length;

      if (mode !== 'standalone-cold-start') {
        authorized = false;
      }

      // Advance past the first retry timer (~1000ms) while cert is still not ready and no other traffic arrives.
      await vi.advanceTimersByTimeAsync(1_100);
      if (openingOutcome) {
        expect(await openingOutcome).toMatchObject({ ok: false, error: expect.objectContaining({ message: 'PLUGIN_REVOKED' }) });
      }

      if (mode === 'frames-only-revoked') {
        expect(authProbes().length).toBe(initialProbeCount);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(authProbes().length).toBe(initialProbeCount);
      } else {
        // Standalone probe must continue retrying across timer ticks even with 0 queued frames.
        expect(authProbes().length).toBeGreaterThan(initialProbeCount);
        const afterFirstRetry = authProbes().length;
        await vi.advanceTimersByTimeAsync(1_100);
        expect(authProbes().length).toBeGreaterThan(afterFirstRetry);

        // Delayed certificate becomes ready and peer answers the retried probe -> auth recovers cleanly.
        certReady = true;
        ready = true;
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          id: 'auth-resp-delayed',
          src: 'peer-cold',
          payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
        });
        const settledProbeCount = authProbes().length;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(authProbes().length).toBe(settledProbeCount);
      }

      // Revoked outbound openLink was never written to the socket.
      expect(ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'peer-cold')).toHaveLength(0);
      client.stop();
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：通过 DeviceLinkClient.openLink（带 preSendAsync）与带 peerChallenge 的自建中转连接，
  //   验证认证刚就绪时若共享 socket 处于瞬时 BACKPRESSURE，请求保持在有界认证队列中继续等待并保留容量计数，
  //   恢复可写时再次复核 preSendAsync：仍获授权则完成建链，背压等待期间被撤权则取消且不发出 link-open。
  // - 规则/Bug 依据：PR #14634 复审（6193809984 P2）：此前 flushRelayChallenge 在 await preSendAsync 前就从队列移除帧，
  //   导致 sendEnvelope 抛出 BACKPRESSURE 时直接 reject 合法请求，未沿用既有队列重试与容量计数。
  // - 现有覆盖缺口：此前单测仅覆盖同步 preSend 路径，未覆盖 preSendAsync + 认证就绪后瞬时 BACKPRESSURE 恢复/撤权分支。
  // - 最小失败输入（unit）：peerChallenge ready 瞬间设置 ws.bufferedAmount >= 硬上限触发 BACKPRESSURE，随后释放缓冲；
  //   旧代码会在 BACKPRESSURE 当场 reject 合法请求。
  // - tier：unit（FakeWs + vitest fake timers，无真实等待）。
  it.each(['still-authorized', 'revoked-during-backpressure'] as const)(
    'retains queued preSendAsync openLink across transient BACKPRESSURE after relay auth (%s)',
    async (mode) => {
      const sockets: FakeWs[] = [];
      let ready = false;
      const session = {};
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://self-hosted-relay',
        getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => {
          const socket = new FakeWs(address, headers);
          sockets.push(socket);
          return socket;
        },
        frameAuth: () => ({
          sign: () => ({ signature: 'unit' }),
          verify: () => true,
          peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
        }),
      });
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = sockets[0]!;
      ws.ack();
      await vi.advanceTimersByTimeAsync(1);

      let authorized = true;
      let asyncChecks = 0;
      let settled: { ok: true; value: unknown } | { ok: false; error: unknown } | null = null;
      const opening = client
        .openLink('bp-peer', { controllerName: 'unit', protocolVersion: 1, appVersion: '1' }, 30_000, {
          preSendAsync: async () => {
            asyncChecks += 1;
            if (!authorized) throw new Error('PLUGIN_REVOKED');
          },
        })
        .then(
          (value) => { settled = { ok: true, value }; return value; },
          (error) => { settled = { ok: false, error }; throw error; },
        );
      opening.catch(() => {});

      await vi.advanceTimersByTimeAsync(1);
      expect(asyncChecks).toBe(1);
      expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);
      const accounting = client as unknown as { relayChallengeFrames: number; relayChallengeBytes: number };
      expect(accounting.relayChallengeFrames).toBe(1);
      expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

      // Transient socket backpressure right as peer challenge completes.
      ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      ready = true;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        id: 'auth-resp-bp',
        src: 'bp-peer',
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
      });
      await vi.advanceTimersByTimeAsync(1);

      // Must stay queued (not rejected), keep capacity accounting, and emit zero link-open frames.
      expect(asyncChecks).toBe(2);
      expect(settled).toBeNull();
      expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);
      expect(accounting.relayChallengeFrames).toBe(1);
      expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

      if (mode === 'revoked-during-backpressure') {
        authorized = false;
      }
      ws.bufferedAmount = 0;

      // Advance past ready-drain cadence (25ms) so queue timer retries flush and re-verifies preSendAsync.
      await vi.advanceTimersByTimeAsync(30);

      if (mode === 'revoked-during-backpressure') {
        await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
        expect(asyncChecks).toBe(3);
        expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);
        expect(accounting.relayChallengeFrames).toBe(0);
        expect(accounting.relayChallengeBytes).toBe(0);
      } else {
        expect(asyncChecks).toBe(3);
        const sentOpen = ws.sent.find((frame) => frame.kind === 'link-open' && frame.dst === 'bp-peer');
        expect(sentOpen).toBeDefined();
        expect(accounting.relayChallengeFrames).toBe(0);
        expect(accounting.relayChallengeBytes).toBe(0);
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: sentOpen!.id,
          src: 'bp-peer',
          payload: { appVersion: '1', allowlistHash: 'unit' },
        });
        await expect(opening).resolves.toMatchObject({ appVersion: '1' });
      }
      client.stop();
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：通过 DeviceLinkClient.openLink（带异步 preSendAsync）加入已运行 29 秒的共享签名认证队列，
  //   验证认证在 29.95 秒就绪后、异步复验在 30.02 秒（跨过原队列 30 秒创建时间）返回时，不会因原队列创建时间被误报
  //   relay authentication timed out before socket write；仍获授权则完成建链，撤权或签名会话变更仍可靠拒绝且清零计数。
  // - 规则/Bug 依据：PR #14634 复审（6194125552 P2）：此前 ensureRelayChallenge 定时器先用 queue.startedAt 判超时再检查
  //   peerChallenge 是否已 ready，导致晚加入的合法建链请求在等待桌面复验跨越原队列期限时被提前取消。
  // - 现有覆盖缺口：此前背压测试在队列创建时间 1ms 内完成认证与复验，未覆盖晚加入条目跨越原队列 requestTimeoutMs 的边界。
  // - 最小失败输入（unit）：t=0 创建共享认证队列，t=29s 加入 30s 期限的 openLink，t=29.95s 认证 ready，t=30.02s 桌面返回允许；
  //   旧代码在 t=30s 触发 clearRelayChallenge 取消请求且写出 0 帧 link-open。
  // - tier：unit（FakeWs + vitest fake timers，无真实等待）。
  it.each(['allowed', 'revoked', 'session-changed'] as const)(
    'bounds post-auth preSendAsync wait by the entry own deadline after crossing original queue age (%s)',
    async (mode) => {
      const sockets: FakeWs[] = [];
      let ready = false;
      let session = {};
      let verifyOk = false;
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://self-hosted-relay',
        getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => {
          const socket = new FakeWs(address, headers);
          sockets.push(socket);
          return socket;
        },
        frameAuth: () => ({
          sign: () => ({ signature: 'unit' }),
          verify: () => verifyOk,
          peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
        }),
        timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000, transportRetryIntervalMs: 1_000 },
      });
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = sockets[0]!;
      ws.ack();
      await vi.advanceTimersByTimeAsync(1);

      // t=0s: unverified inbound frame opens a shared standalone probe queue for 'late-peer'.
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'cold-peer-open',
        src: 'late-peer',
        payload: { controllerName: 'peer', protocolVersion: 1, appVersion: '1' },
      });
      const accounting = client as unknown as { relayChallengeFrames: number; relayChallengeBytes: number };
      expect(accounting.relayChallengeFrames).toBe(0);

      // Advance 29s into the original 30s queue lifetime while peerChallenge stays 'needed'.
      await vi.advanceTimersByTimeAsync(29_000);

      // t=29s: late openLink with its own 30s deadline joins the shared auth queue.
      let asyncChecks = 0;
      let resolveSecondCheck: (() => void) | null = null;
      let rejectSecondCheck: ((err: Error) => void) | null = null;
      let settled: { ok: true; value: unknown } | { ok: false; error: unknown } | null = null;
      const opening = client
        .openLink('late-peer', { controllerName: 'unit', protocolVersion: 1, appVersion: '1' }, 30_000, {
          preSendAsync: () => {
            asyncChecks += 1;
            if (asyncChecks === 1) return Promise.resolve();
            return new Promise<void>((resolve, reject) => {
              resolveSecondCheck = resolve;
              rejectSecondCheck = reject;
            });
          },
        })
        .then(
          (value) => { settled = { ok: true, value }; return value; },
          (error) => { settled = { ok: false, error }; throw error; },
        );
      opening.catch(() => {});

      await vi.advanceTimersByTimeAsync(1);
      expect(asyncChecks).toBe(1);
      expect(accounting.relayChallengeFrames).toBe(1);
      expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

      // t=29.95s: peerChallenge becomes ready; flushRelayChallenge starts async check #2.
      await vi.advanceTimersByTimeAsync(949);
      verifyOk = true;
      ready = true;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        id: 'late-auth-resp',
        src: 'late-peer',
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(asyncChecks).toBe(2);
      expect(resolveSecondCheck).not.toBeNull();
      expect(ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'late-peer')).toHaveLength(0);

      // Cross t=30.00s (original queue creation age >= requestTimeoutMs) while desktop check #2 is still in flight.
      await vi.advanceTimersByTimeAsync(69);
      expect(settled).toBeNull();
      expect(accounting.relayChallengeFrames).toBe(1);
      expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

      if (mode === 'session-changed') {
        session = {};
        resolveSecondCheck!();
        await expect(opening).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
        expect(ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'late-peer')).toHaveLength(0);
        expect(accounting.relayChallengeFrames).toBe(0);
        expect(accounting.relayChallengeBytes).toBe(0);
      } else if (mode === 'revoked') {
        rejectSecondCheck!(new Error('PLUGIN_REVOKED'));
        await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
        expect(ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'late-peer')).toHaveLength(0);
        expect(accounting.relayChallengeFrames).toBe(0);
        expect(accounting.relayChallengeBytes).toBe(0);
      } else {
        resolveSecondCheck!();
        await vi.advanceTimersByTimeAsync(1);
        const sentOpen = ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'late-peer');
        expect(sentOpen).toHaveLength(1);
        expect(accounting.relayChallengeFrames).toBe(0);
        expect(accounting.relayChallengeBytes).toBe(0);
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: sentOpen[0]!.id,
          src: 'late-peer',
          payload: { appVersion: '1', allowlistHash: 'unit' },
        });
        await expect(opening).resolves.toMatchObject({ appVersion: '1' });
      }
      client.stop();
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：通过 DeviceLinkClient.closeLink 向共享签名认证队列排入无 PendingRequest 的单向 link-close 帧，
  //   在认证就绪遇到背压、恢复可写后且单向帧已超过自身入队期限时，由对端认证响应抢在下一次定时清理前触发 flushRelayChallenge，
  //   验证过期单向帧不会被写出（0 条 link-close）且队列帧数与字节数清零。
  // - 规则/Bug 依据：PR #14634 复审（6194309466 P2）：此前仅在定时清理 pruneRelayChallengeQueue 检查无 pending 单向帧的入队期限，
  //   收到认证响应直进 flushRelayChallenge 会绕过期限检查发出过期断链通知。
  // - 现有覆盖缺口：此前用例未覆盖无 PendingRequest 单向帧在背压后过期、且认证响应早于下一次定时清理触发排空的路径。
  // - 最小失败输入（unit）：t=29s 排入 link-close，t=29.953s 认证 ready 但 socket 背压，t=59.001s 解除背压并收到认证响应；
  //   旧代码会写出 1 条过期 link-close。
  // - tier：unit（FakeWs + vitest fake timers，无真实等待）。
  it('drops an expired one-way link-close when an auth response triggers flushRelayChallenge before timer prune', async () => {
    const sockets: FakeWs[] = [];
    let ready = false;
    const session = {};
    let verifyOk = false;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://self-hosted-relay',
      getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => {
        const socket = new FakeWs(address, headers);
        sockets.push(socket);
        return socket;
      },
      frameAuth: () => ({
        sign: () => ({ signature: 'unit' }),
        verify: () => verifyOk,
        peerChallenge: { session, state: () => (ready ? 'ready' : 'needed') },
      }),
      timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000, transportRetryIntervalMs: 1_000 },
    });
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const ws = sockets[0]!;
    ws.ack();
    await vi.advanceTimersByTimeAsync(1);

    // t=0s: open a shared standalone probe queue for 'close-peer'.
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'cold-close-peer-open',
      src: 'close-peer',
      payload: { controllerName: 'peer', protocolVersion: 1, appVersion: '1' },
    });
    const accounting = client as unknown as { relayChallengeFrames: number; relayChallengeBytes: number };

    // t=29s: enqueue one-way link-close (no PendingRequest) while peerChallenge is still 'needed'.
    await vi.advanceTimersByTimeAsync(29_000);
    client.closeLink('close-peer', 'user');
    expect(accounting.relayChallengeFrames).toBe(1);
    expect(accounting.relayChallengeBytes).toBeGreaterThan(0);
    expect(ws.sent.filter((frame) => frame.kind === 'link-close' && frame.dst === 'close-peer')).toHaveLength(0);

    // t=29.953s: auth becomes ready while socket is under backpressure.
    await vi.advanceTimersByTimeAsync(953);
    ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
    verifyOk = true;
    ready = true;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      id: 'close-auth-resp-1',
      src: 'close-peer',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
    });
    expect(ws.sent.filter((frame) => frame.kind === 'link-close' && frame.dst === 'close-peer')).toHaveLength(0);
    expect(accounting.relayChallengeFrames).toBe(1);
    expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

    // Advance to t=59.001s (29_048ms later; 1ms past link-close's 30s enqueue deadline, BEFORE the next 25ms timer tick at 59.003s).
    await vi.advanceTimersByTimeAsync(29_048);
    expect(accounting.relayChallengeFrames).toBe(1);

    // Socket becomes writable and another auth response arrives before the next scheduled timer prune.
    ws.bufferedAmount = 0;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      id: 'close-auth-resp-2',
      src: 'close-peer',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
    });

    expect(ws.sent.filter((frame) => frame.kind === 'link-close' && frame.dst === 'close-peer')).toHaveLength(0);
    expect(accounting.relayChallengeFrames).toBe(0);
    expect(accounting.relayChallengeBytes).toBe(0);
    client.stop();
  });

  // 依据：issue #16270 回归 —— 已知 Agent-Net 对端在旧版兼容连接上发送缺失/无效的 transportAttestation 时，
  // link-open 仍须丢弃、link-accept 仍须以 CHANNEL_NOT_ALLOWED / Untrusted transport mode 拒绝（不削弱防降级），
  // 同时须产出限频 warn 日志并通过 RoutedDeviceLinkClient.onTransportAttestationRejected 通知宿主展示明确原因。
  it('logs rate-limited warnings and emits onTransportAttestationRejected across legacy connection without weakening refusal', async () => {
    const sockets = new Map<string, FakeWs>();
    const warnings: Array<{ message: string; data: unknown }> = [];
    const rejections: Array<{ deviceId: string; kind: string; hasProof: boolean; proofEnabled: boolean | null }> = [];
    let allowAttestation = false;

    const logger = {
      debug: () => {},
      info: () => {},
      warn: (message: string, data?: unknown) => { warnings.push({ message, data }); },
      error: () => {},
    };
    const makeOptions = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url,
      getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'win', platform: 'win32', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => {
        const socket = new FakeWs(address, headers);
        sockets.set(address, socket);
        return socket;
      },
      verifyTransportAttestation: () => allowAttestation,
      logger,
    });
    const client = new RoutedDeviceLinkClient(
      makeOptions('ws://agent-net-primary'),
      undefined,
      {
        active: () => true,
        useForPeer: (peer) => peer === 'mac-peer',
        options: makeOptions('ws://device-link-legacy'),
      },
    );
    client.onTransportAttestationRejected((event) => {
      rejections.push({
        deviceId: event.deviceId,
        kind: event.kind,
        hasProof: event.hasProof,
        proofEnabled: event.proofEnabled,
      });
    });

    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const primaryWs = sockets.get('ws://agent-net-primary')!;
    const legacyWs = sockets.get('ws://device-link-legacy')!;
    primaryWs.ack();
    legacyWs.ack();
    await vi.advanceTimersByTimeAsync(1);

    // 1. Outbound openLink receives unattested link-accept on legacy connection -> rejected + logged + notified.
    const opening = client.openLink('mac-peer', { controllerName: 'win', protocolVersion: 1, appVersion: '1' }, 5_000);
    await vi.advanceTimersByTimeAsync(1);
    const openFrame = legacyWs.sent.find((f) => f.kind === 'link-open' && f.dst === 'mac-peer')!;
    expect(openFrame).toBeDefined();
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'mac-peer',
      payload: { appVersion: '1', allowlistHash: 'unit' },
    });
    await expect(opening).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', message: 'Untrusted transport mode' });

    // 1b. Unsolicited link-accept (no matching pending open) must be ignored without emitting a rejection event.
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: 'unsolicited-accept-id',
      src: 'mac-peer',
      payload: { appVersion: '1', allowlistHash: 'unit' },
    });
    expect(rejections).toHaveLength(1);

    // 2. Inbound unattested link-open on legacy connection -> silently dropped + logged + notified.
    const frames: Envelope[] = [];
    client.onFrame((env) => frames.push(env));
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'mac-open-1',
      src: 'mac-peer',
      payload: { controllerName: 'mac', protocolVersion: 1, appVersion: '1' },
    });
    expect(frames.filter((f) => f.kind === 'link-open' && f.src === 'mac-peer')).toHaveLength(0);

    // 3. Repeated link-open within 30s throttle window notifies handler but suppresses duplicate warn log.
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'mac-open-2',
      src: 'mac-peer',
      payload: { controllerName: 'mac', protocolVersion: 1, appVersion: '1' },
    });
    expect(rejections).toEqual([
      { deviceId: 'mac-peer', kind: 'link-accept', hasProof: false, proofEnabled: null },
      { deviceId: 'mac-peer', kind: 'link-open', hasProof: false, proofEnabled: null },
      { deviceId: 'mac-peer', kind: 'link-open', hasProof: false, proofEnabled: null },
    ]);
    const attestationWarns = warnings.filter((w) => w.message.startsWith('device-link transport attestation rejected '));
    expect(attestationWarns).toHaveLength(2); // link-accept + first link-open
    expect(attestationWarns[0]!.message).toContain('kind=link-accept');
    expect(attestationWarns[0]!.message).toContain('hasProof=false');
    expect(attestationWarns[0]!.message).toContain('proofEnabled=none');
    expect(attestationWarns[1]!.message).toContain('kind=link-open');

    // 4. After 30s window, next failure logs with suppressed=1.
    await vi.advanceTimersByTimeAsync(31_000);
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'mac-open-3',
      src: 'mac-peer',
      payload: { controllerName: 'mac', protocolVersion: 1, appVersion: '1' },
    });
    const afterWindowWarns = warnings.filter((w) => w.message.startsWith('device-link transport attestation rejected '));
    expect(afterWindowWarns).toHaveLength(3);
    expect(afterWindowWarns[2]!.message).toContain('kind=link-open');
    expect(afterWindowWarns[2]!.message).toContain('suppressed=1');

    // 5. Once peer recovers attestation, link-open is delivered normally.
    allowAttestation = true;
    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'mac-open-ok',
      src: 'mac-peer',
      payload: { controllerName: 'mac', protocolVersion: 1, appVersion: '1' },
    });
    expect(frames.filter((f) => f.kind === 'link-open' && f.src === 'mac-peer')).toHaveLength(1);
    client.stop();
  });
});
