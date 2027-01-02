import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkClient, SYSTEM_SUSPEND_RECONNECT_HOLD_MS, type DeviceLinkClientOptions, type WsLike } from '../client.js';
import { DL_SUBSCRIBE_CHANNEL } from '../allowlist.js';
import { RoutedDeviceLinkClient } from '../routedClient.js';
import { DEVICE_SHARE_CHANNEL, DEVICE_SHARE_RELAY_CAPABILITY, deviceShareHostPeer, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY, providerShareGuestPeer, sharedTaskHostPeer, type Envelope } from '../protocol.js';
import { RELAY_AUTH_CHANNEL } from '../selfHostedRelayAuth.js';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES } from '../transport.js';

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
  it('requires device share pins and never routes device channels through another scope', async () => {
    const h = harness({ value: false });
    const peer = deviceShareHostPeer('workspace', 'host');
    h.client.start();
    await h.tick();
    const socket = h.socketTo(OFFICIAL);
    socket.ack([DEVICE_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY]);
    try {
      expect(h.client.connectionFor(peer)).not.toBe(h.client);
      const retire = h.client.registerScopedConnection({ kind: 'device-share', resourceId: 'workspace' }, 'primary');
      expect(h.client.connectionFor(peer)).toBe(h.client);
      for (const dest of ['ordinary', SHARED_PEER]) {
        await expect(h.client.invoke(dest, { channel: DEVICE_SHARE_CHANNEL, args: [] })).rejects.toThrow('Invalid device share channel');
      }
      await expect(h.client.invoke(peer, { channel: 'maker:provider:list', args: [] })).rejects.toThrow('Invalid device share channel');
      expect(socket.sent.some(frame => frame.kind === 'invoke')).toBe(false);
      const incoming: Envelope[] = [];
      h.client.onFrame(frame => { incoming.push(frame); });
      const message: Envelope = {
        v: PROTOCOL_VERSION, kind: 'invoke', id: 'first', src: 'guest-device', dst: 'dev-self',
        deviceShare: { shareId: 'workspace', source: { role: 'guest', memberId: 'member' }, target: { role: 'host' } },
        payload: { channel: DEVICE_SHARE_CHANNEL, args: [{ op: 'describe' }] },
      };
      socket.push({ ...message, deviceShare: undefined });
      socket.push({ ...message, payload: { channel: DEVICE_SHARE_CHANNEL, args: { 0: {}, length: 1 } } });
      socket.push({ ...message, payload: { channel: 'maker:provider:list', args: [] } });
      expect(incoming).toHaveLength(0);
      socket.push(message);
      expect(incoming).toHaveLength(1);
      expect(incoming[0].payload).toEqual(message.payload);
      retire();
      socket.push({ ...message, id: 'after-revoke' });
      expect(incoming).toHaveLength(1);
      expect(h.client.connectionFor(peer)).not.toBe(h.client);
    } finally { h.client.stop(); }
  });
  it('observes hold expiry for both active relay connections even when the observer fails', async () => {
    const h = await onlineSelfHosted();
    const onHoldExpired = vi.fn(() => { throw new Error('diagnostics unavailable'); });
    try {
      const connected = h.sockets.length;
      h.client.suspendConnectionsForSystemSleep('system-suspend', onHoldExpired);
      await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS - 1);
      expect(onHoldExpired).not.toHaveBeenCalled();
      expect(h.sockets.length).toBe(connected);
      await vi.advanceTimersByTimeAsync(1);
      expect(onHoldExpired).toHaveBeenCalledTimes(2);
      expect(h.sockets.length).toBe(connected + 2);
    } finally {
      h.client.stop();
    }
  });
  it('ends the sleep hold on every active relay connection', async () => {
    const h = await onlineSelfHosted();
    try {
      const connected = h.sockets.length;
      h.client.suspendConnectionsForSystemSleep('system-suspend', undefined, async () => true);
      h.client.endSystemSleepHold('user-active');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sockets.length).toBe(connected + 2);
    } finally {
      h.client.stop();
    }
  });
  it('applies the sustained wake check to every relay connection', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url, getToken: async () => 'unit-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options(RELAY), { active: () => true, options: options(OFFICIAL) },
      { active: () => true, useForPeer: peer => peer === 'old-device', options: options('ws://legacy') });
    client.registerScopedConnection({ kind: 'shared-task', resourceId: 'pinned' }, options('ws://pinned'));
    const urls = [RELAY, OFFICIAL, 'ws://legacy', 'ws://pinned'].sort();
    let slept = 0;
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + slept);
    try {
      client.start(); await vi.advanceTimersByTimeAsync(1);
      for (const socket of sockets) socket.ack([SHARED_TASK_RELAY_CAPABILITY]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets.map(socket => socket.url).sort()).toEqual(urls);
      const onHoldExpired = vi.fn();
      const requiresSustainedWake = vi.fn(async () => true);
      client.suspendConnectionsForSystemSleep('system-suspend', onHoldExpired, requiresSustainedWake);
      slept = 16 * 60_000;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(requiresSustainedWake).toHaveBeenCalledTimes(urls.length);
      expect(onHoldExpired).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(urls.length);
      client.endSystemSleepHold('user-active');
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets.slice(urls.length).map(socket => socket.url).sort()).toEqual(urls);
    } finally {
      client.stop();
      clock.mockRestore();
    }
  });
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
    expect(h.client.hasOnlineConnection()).toBe(true);
    retireB(); expect(h.client.hasOnlineConnection()).toBe(false);
    h.client.stop();
  });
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
    presence(legacy, 'phone', true);
    presence(primary, 'desktop', true, true);
    presence(legacy, 'desktop', false);
    expect(seen).toEqual(['phone:true:false', 'desktop:true:true']);
    legacy.close(1006); await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['phone:true:false', 'desktop:true:true', 'phone:false:false']);
    client.stop();
    compatibility = false; sockets.length = 0; seen.length = 0;
    client.start(); await vi.advanceTimersByTimeAsync(1);
    const mainOnly = sockets.find((s) => s.url === 'ws://v2-node')!;
    mainOnly.ack(); await vi.advanceTimersByTimeAsync(1);
    expect(client.legacyConnection()).toBeNull();
    presence(mainOnly, 'desktop', false); presence(mainOnly, 'desktop', true, true);
    expect(seen).toEqual(['desktop:false:false', 'desktop:true:true']);
    client.stop();
  });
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

    presence(primary, 'old-device', false);
    presence(legacy, 'old-device', true);
    presence(primary, 'new-device', true);
    presence(legacy, 'new-device', false);
    expect(seen).toEqual(['old-device:true', 'new-device:true']);

    off();
    presence(legacy, 'old-device', false);
    expect(seen).toHaveLength(2);
    client.stop();
  });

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

  it('forwards Orca member writes to peers that omit orca-member-write-v1 from link-accept capabilities', async () => {
    const h = await onlineSelfHosted();
    const peer = 'same-account-device';
    const socket = h.socketTo(RELAY);
    const opening = h.client.openLink(peer, { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
    await h.tick();
    const request = socket.sent.filter(frame => frame.kind === 'link-open').at(-1)!;
    socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: peer,
      payload: { appVersion: '0.1.173', allowlistHash: 'hash', capabilities: ['history-view-v1', 'github-read-v1'] } });
    await opening;

    const memberWrites = [
      { channel: 'maker:worker:switch-focus', args: [{ leadSessionId: 'lead-1', workerIdOrLabel: 'w-1' }] },
      { channel: 'maker:worker:update', args: [{ leadSessionId: 'lead-1', workerId: 'w-1', label: 'review' }] },
      { channel: 'maker:mark-orca-role', args: ['s-1', 'worker'] },
    ];
    for (const payload of memberWrites) {
      const pending = h.client.invoke(peer, payload);
      await h.tick();
      const invoke = socket.sent.filter(frame => frame.kind === 'invoke').at(-1)!;
      expect(invoke.payload).toMatchObject(payload);
      socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: invoke.id, src: peer,
        payload: { ok: true, result: { ok: true, channel: payload.channel } } });
      expect(await pending).toMatchObject({ ok: true, result: { ok: true, channel: payload.channel } });
    }

    const rejected = h.client.invoke(peer, { channel: 'maker:worker:update', args: [{ leadSessionId: 'lead-1', workerId: 'w-1', label: 'old' }] });
    await h.tick();
    const rejectedInvoke = socket.sent.filter(frame => frame.kind === 'invoke').at(-1)!;
    socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: rejectedInvoke.id, src: peer,
      payload: { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'maker:worker:update' not allowed remotely" } } });
    expect(await rejected).toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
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

  it.each([
    ['closes a V1 probe revoked at accept exactly once without business frames', true, 'none', 'none'],
    ['closes a revoked V1 re-probe after the earlier legacy link was closed', true, 'closed-legacy', 'none'],
    ['closes a revoked V1 re-probe after an earlier upgrade to primary', true, 'primary-upgrade', 'none'],
    ['keeps a concurrent V1 link open and completes its current waiter when another waiter is revoked', true, 'none', 'pending'],
    ['keeps an already-ready V1 link open when a revoked probe accept arrives later', true, 'none', 'ready'],
    ['keeps an already-ready reliable V1 link open when a revoked probe accept arrives later', true, 'none', 'ready-reliable'],
    ['keeps a half-open inbound V1 offer when a revoked probe accept arrives', true, 'none', 'inbound-offer'],
    ['sends nothing for a revoked V1 accept that would stay on legacy', false, 'none', 'none'],
  ] as const)('%s', async (_scenario, prefersPrimary, prior, concurrent) => {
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
    const opensOn = (socket: FakeWs) => socket.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'mac-1');
    const accept = (socket: FakeWs, id: string | undefined, capabilities: string[], stream?: string) => socket.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id,
      src: 'mac-1',
      dst: 'dev-self',
      payload: { appVersion: '1', allowlistHash: 'unit', capabilities, ...(stream ? { transportStreamId: stream, transportBaseSeq: 1 } : {}) },
    });

    if (prior !== 'none') {
      const earlier = client.openLink('mac-1', { capabilities: ['agent-net-v2'] });
      await vi.advanceTimersByTimeAsync(1);
      accept(legacy, opensOn(legacy).at(-1)!.id, prior === 'primary-upgrade' ? ['agent-net-v2'] : []);
      await vi.advanceTimersByTimeAsync(1);
      if (prior === 'primary-upgrade') accept(primary, opensOn(primary).at(-1)!.id, ['agent-net-v2']);
      await earlier;
      if (prior === 'closed-legacy') client.closeLink('mac-1', 'user');
      await vi.advanceTimersByTimeAsync(1);
    }
    const primaryCallsBefore = openOnPrimary.mock.calls.length;
    const primaryOpensBefore = opensOn(primary).length;
    const legacyOpensBefore = opensOn(legacy).length;

    let authorized = true;
    const opening = client.openLink('mac-1', { capabilities: ['agent-net-v2'] }, undefined, {
      preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(opensOn(legacy)).toHaveLength(legacyOpensBefore + 1);
    const legacyOpen = opensOn(legacy).at(-1)!;

    const concurrentOpening = concurrent === 'pending' || concurrent === 'ready' || concurrent === 'ready-reliable'
      ? client.openLink('mac-1', { capabilities: [] })
      : undefined;
    if (concurrent === 'inbound-offer') {
      legacy.push({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'inbound-offer', src: 'mac-1', dst: 'dev-self',
        payload: { controllerName: 'mac', protocolVersion: PROTOCOL_VERSION, appVersion: '1', capabilities: [] } });
    }
    await vi.advanceTimersByTimeAsync(1);
    const acceptConcurrent = async () => {
      const concurrentOpen = opensOn(legacy).at(-1)!;
      expect(concurrentOpen.id).not.toBe(legacyOpen.id);
      const reliable = concurrent === 'ready-reliable';
      const capabilities = reliable ? [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT] : [];
      accept(legacy, concurrentOpen.id, capabilities, reliable ? 'mac-stream' : undefined);
      await expect(concurrentOpening).resolves.toMatchObject({ capabilities });
      if (reliable) expect(client.isLinkReady('mac-1')).toBe(true);
    };
    if (concurrent === 'ready' || concurrent === 'ready-reliable') await acceptConcurrent();

    authorized = false;
    const legacySentBefore = legacy.sent.length;
    const primarySentBefore = primary.sent.length;
    accept(legacy, legacyOpen.id, prefersPrimary ? ['agent-net-v2'] : []);
    await expect(opening).rejects.toThrow('PLUGIN_REVOKED');
    await vi.advanceTimersByTimeAsync(1);

    expect(legacy.sent.slice(legacySentBefore).map(({ kind, dst }) => ({ kind, dst })))
      .toEqual(prefersPrimary && concurrent === 'none' ? [{ kind: 'link-close', dst: 'mac-1' }] : []);
    expect(primary.sent.slice(primarySentBefore)).toEqual([]);
    if (concurrent === 'pending') await acceptConcurrent();
    if (concurrentOpening) {
      expect(legacy.sent.filter((frame) => frame.kind === 'link-close')).toEqual([]);
      expect(client.connectionFor('mac-1')).toBe(client.legacyConnection());
    }
    expect(openOnPrimary).toHaveBeenCalledTimes(primaryCallsBefore);
    expect(opensOn(primary)).toHaveLength(primaryOpensBefore);
    client.stop();
  });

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

      await vi.advanceTimersByTimeAsync(1_100);
      if (openingOutcome) {
        expect(await openingOutcome).toMatchObject({ ok: false, error: expect.objectContaining({ message: 'PLUGIN_REVOKED' }) });
      }

      if (mode === 'frames-only-revoked') {
        expect(authProbes().length).toBe(initialProbeCount);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(authProbes().length).toBe(initialProbeCount);
      } else {
        expect(authProbes().length).toBeGreaterThan(initialProbeCount);
        const afterFirstRetry = authProbes().length;
        await vi.advanceTimersByTimeAsync(1_100);
        expect(authProbes().length).toBeGreaterThan(afterFirstRetry);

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

      expect(ws.sent.filter((frame) => frame.kind === 'link-open' && frame.dst === 'peer-cold')).toHaveLength(0);
      client.stop();
    },
  );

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

      expect(asyncChecks).toBe(2);
      expect(settled).toBeNull();
      expect(ws.sent.filter((frame) => frame.kind === 'link-open')).toHaveLength(0);
      expect(accounting.relayChallengeFrames).toBe(1);
      expect(accounting.relayChallengeBytes).toBeGreaterThan(0);

      if (mode === 'revoked-during-backpressure') {
        authorized = false;
      }
      ws.bufferedAmount = 0;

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

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'cold-peer-open',
        src: 'late-peer',
        payload: { controllerName: 'peer', protocolVersion: 1, appVersion: '1' },
      });
      const accounting = client as unknown as { relayChallengeFrames: number; relayChallengeBytes: number };
      expect(accounting.relayChallengeFrames).toBe(0);

      await vi.advanceTimersByTimeAsync(29_000);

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

    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'cold-close-peer-open',
      src: 'close-peer',
      payload: { controllerName: 'peer', protocolVersion: 1, appVersion: '1' },
    });
    const accounting = client as unknown as { relayChallengeFrames: number; relayChallengeBytes: number };

    await vi.advanceTimersByTimeAsync(29_000);
    client.closeLink('close-peer', 'user');
    expect(accounting.relayChallengeFrames).toBe(1);
    expect(accounting.relayChallengeBytes).toBeGreaterThan(0);
    expect(ws.sent.filter((frame) => frame.kind === 'link-close' && frame.dst === 'close-peer')).toHaveLength(0);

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

    await vi.advanceTimersByTimeAsync(29_048);
    expect(accounting.relayChallengeFrames).toBe(1);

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

    legacyWs.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: 'unsolicited-accept-id',
      src: 'mac-peer',
      payload: { appVersion: '1', allowlistHash: 'unit' },
    });
    expect(rejections).toHaveLength(1);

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
    expect(attestationWarns).toHaveLength(2);
    expect(attestationWarns[0]!.message).toContain('kind=link-accept');
    expect(attestationWarns[0]!.message).toContain('hasProof=false');
    expect(attestationWarns[0]!.message).toContain('proofEnabled=none');
    expect(attestationWarns[1]!.message).toContain('kind=link-open');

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

  it('replies on primary and clears stale legacy routing when a peer switches to primary even while useForPeer still returns true', async () => {
    const sockets: FakeWs[] = [];
    const options = (url: string): DeviceLinkClientOptions => ({
      getWsUrl: () => url,
      getToken: async () => 'unit-test-token',
      getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
    });
    const client = new RoutedDeviceLinkClient(options('ws://v2-node'), undefined, {
      active: () => true,
      useForPeer: (peer) => peer === 'phone-peer',
      options: options('ws://v1-relay'),
    });
    client.onFrame((frame) => {
      if (frame.kind === 'link-open' && frame.src && frame.id) {
        client.sendLinkAccept(frame.src, frame.id, { appVersion: '1', allowlistHash: 'unit' });
      }
      if (frame.kind === 'invoke' && frame.src && frame.id) {
        client.sendInvokeResult(frame.src, frame.id, { ok: true, result: { id: frame.id } });
      }
    });
    client.start();
    await vi.advanceTimersByTimeAsync(1);
    const primary = sockets.find((s) => s.url === 'ws://v2-node')!;
    const legacy = sockets.find((s) => s.url === 'ws://v1-relay')!;
    primary.ack();
    legacy.ack();
    await vi.advanceTimersByTimeAsync(1);

    legacy.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      src: 'phone-peer',
      id: 'legacy-open-1',
      payload: { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' },
    });
    expect(legacy.sent.some((f) => f.kind === 'link-accept' && f.id === 'legacy-open-1')).toBe(true);
    expect(primary.sent.some((f) => f.kind === 'link-accept' && f.id === 'legacy-open-1')).toBe(false);

    primary.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      src: 'phone-peer',
      id: 'primary-open-1',
      payload: { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' },
    });
    primary.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      src: 'phone-peer',
      id: 'primary-invoke-1',
      payload: { channel: 'local-db:sessions:list', args: [] },
    });
    client.sendPush('phone-peer', 'local-db:sessions:patched', { sessionId: 's1' });

    expect(primary.sent.some((f) => f.kind === 'link-accept' && f.id === 'primary-open-1')).toBe(true);
    expect(legacy.sent.some((f) => f.kind === 'link-accept' && f.id === 'primary-open-1')).toBe(false);
    expect(primary.sent.some((f) => f.kind === 'invoke-result' && f.id === 'primary-invoke-1')).toBe(true);
    expect(legacy.sent.some((f) => f.kind === 'invoke-result' && f.id === 'primary-invoke-1')).toBe(false);
    expect(primary.sent.some((f) => f.kind === 'push' && f.dst === 'phone-peer')).toBe(true);
    expect(legacy.sent.some((f) => f.kind === 'push' && f.dst === 'phone-peer')).toBe(false);

    const seenCloses: string[] = [];
    client.onFrame((frame) => {
      if (frame.kind === 'link-close' && frame.src) {
        seenCloses.push(`${frame.src}:${(frame.payload as { reason?: string } | undefined)?.reason}`);
      }
    });
    legacy.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'phone-peer', payload: { reason: 'user' } });
    legacy.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'phone-peer', payload: { reason: 'transport-timeout' } });
    expect(seenCloses).toEqual([]);
    primary.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'phone-peer', payload: { reason: 'user' } });
    expect(seenCloses).toEqual(['phone-peer:user']);

    legacy.push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      src: 'phone-peer',
      id: 'legacy-open-2',
      payload: { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' },
    });
    expect(legacy.sent.some((f) => f.kind === 'link-accept' && f.id === 'legacy-open-2')).toBe(true);
    expect(primary.sent.some((f) => f.kind === 'link-accept' && f.id === 'legacy-open-2')).toBe(false);
    client.stop();
  });

  describe('which connection a reply goes back on', () => {
    const TABLE_SIZE = 10_000;
    const DEFAULT_RETENTION_MS = 4 * 30_000;
    const open = (src: string, id: string, capabilities?: string[]): Envelope => ({
      v: PROTOCOL_VERSION, kind: 'link-open', src, id,
      payload: { controllerName: 'unit', protocolVersion: PROTOCOL_VERSION, appVersion: '1', ...(capabilities ? { capabilities } : {}) },
    });
    const ask = (src: string, id: string, channel = DL_SUBSCRIBE_CHANNEL, args: unknown[] = [{ topics: ['unit'] }]): Envelope => ({
      v: PROTOCOL_VERSION, kind: 'invoke', src, id, payload: { channel, args },
    });
    const accept = { appVersion: '1', allowlistHash: 'unit' };

    async function host() {
      const sockets: FakeWs[] = [];
      let elapsed = 0;
      const startedAt = performance.now();
      vi.spyOn(performance, 'now').mockImplementation(() => startedAt + elapsed);
      const options = (url: string): DeviceLinkClientOptions => ({
        getWsUrl: () => url, getToken: async () => 'unit-test-token',
        getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: (address, headers) => { const socket = new FakeWs(address, headers); sockets.push(socket); return socket; },
      });
      const state = { legacyActive: true };
      const client = new RoutedDeviceLinkClient(options('ws://primary'), undefined, {
        active: () => state.legacyActive, useForPeer: () => false, primaryCapability: 'agent-net-v2', options: options('ws://legacy'),
      });
      const seen: string[] = [];
      const acceptResults: (boolean | 'failed')[] = [];
      client.onFrame((frame) => {
        if (!frame.src || !frame.id) return;
        if (frame.kind === 'link-open') {
          try { acceptResults.push(client.sendLinkAccept(frame.src, frame.id, accept)); } catch { acceptResults.push('failed'); }
        }
        if (frame.kind === 'invoke') {
          seen.push(frame.id);
          if (!frame.id.startsWith('unanswered')) client.sendInvokeResult(frame.src, frame.id, { ok: true, result: null });
        }
      });
      const connect = async () => {
        await vi.advanceTimersByTimeAsync(1);
        for (const url of ['ws://primary', 'ws://legacy']) sockets.filter((s) => s.url === url).at(-1)!.ack();
        await vi.advanceTimersByTimeAsync(1);
      };
      client.start();
      await connect();
      const at = (url: string) => sockets.filter((s) => s.url === url).at(-1)!;
      const replies = (url: string, id: string) => at(url).sent.filter((f) => f.id === id && (f.kind === 'invoke-result' || f.kind === 'link-accept'));
      const fill = (count: number, prefix = 'unanswered', channel?: string, args?: unknown[]) => {
        for (let i = 0; i < count; i++) at('ws://legacy').push(ask('busy-device', `${prefix}-${i}`, channel, args));
      };
      const tracked = () => {
        const tables = client as unknown as Record<'legacyReplies' | 'primaryReplies', { size: number }>;
        return { legacy: tables.legacyReplies.size, primary: tables.primaryReplies.size };
      };
      return {
        client, state, seen, acceptResults, replies, fill, tracked, connect,
        get legacy() { return at('ws://legacy'); }, get primary() { return at('ws://primary'); },
        pass: (ms: number) => { elapsed += ms; },
      };
    }
    afterEach(() => vi.restoreAllMocks());

    const BUSY = { payload: { ok: false, error: { code: 'BACKPRESSURE', message: 'Too many pending requests' } } };
    const OK = { payload: { ok: true } };

    it('keeps serving reads and new links after more links were opened than the table holds', async () => {
      const h = await host();
      for (let i = 0; i <= TABLE_SIZE; i++) h.legacy.push(open('phone', `open-${i}`));
      expect(h.acceptResults).toHaveLength(TABLE_SIZE + 1);
      expect(h.acceptResults.every((resent) => resent === false)).toBe(true);
      h.legacy.push(ask('phone', 'read-after'));
      h.legacy.push(open('tablet', 'open-tablet'));
      expect(h.seen).toEqual(['read-after']);
      expect(h.replies('ws://legacy', 'read-after')).toMatchObject([OK]);
      expect(h.replies('ws://legacy', 'open-tablet')).toHaveLength(1);
      h.client.stop();
    });

    it.each(['legacy', 'primary'] as const)('forgets a link request on the %s connection once it was accepted, and keeps it while accepting fails', async (route) => {
      const h = await host();
      const socket = h[route];
      socket.push(open('phone', 'open-1'));
      expect(h.tracked()).toEqual({ legacy: 0, primary: 0 });
      socket.push(open('phone', 'open-1'));
      expect(h.acceptResults).toEqual([false, true]);
      expect(h.tracked()).toEqual({ legacy: 0, primary: 0 });
      socket.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      socket.push(open('phone', 'open-2', route === 'legacy' ? ['agent-net-v2'] : undefined));
      expect(h.acceptResults.at(-1)).toBe('failed');
      expect(h.tracked()[route]).toBe(1);
      socket.bufferedAmount = 0;
      h.client.sendLinkAccept('phone', 'open-2', accept);
      expect(h.replies(`ws://${route}`, 'open-2')).toHaveLength(1);
      expect(h.replies(route === 'legacy' ? 'ws://primary' : 'ws://legacy', 'open-2')).toHaveLength(0);
      expect(h.tracked()).toEqual({ legacy: 0, primary: 0 });
      h.client.stop();
    });

    it('refuses more requests while the table is full of live ones, then recovers once they can no longer be answered', async () => {
      const h = await host();
      h.fill(TABLE_SIZE);
      h.pass(DEFAULT_RETENTION_MS - 1);
      h.legacy.push(ask('tablet', 'too-early'));
      h.legacy.push(ask('busy-device', 'unanswered-0'));
      expect(h.replies('ws://legacy', 'too-early')).toMatchObject([BUSY]);
      expect(h.replies('ws://legacy', 'unanswered-0')).toMatchObject([BUSY]);
      expect(h.seen).toHaveLength(TABLE_SIZE);
      expect(h.tracked().legacy).toBe(TABLE_SIZE);
      h.pass(1);
      h.legacy.push(ask('tablet', 'recovered'));
      expect(h.replies('ws://legacy', 'recovered')).toMatchObject([OK]);
      h.client.stop();
    });

    it('reclaims only what expired, and answers a slow request on the connection it came from', async () => {
      const h = await host();
      const clone = ['sidebar-settings:set-project-info', [{ create: true, repositoryUrl: 'https://example.com/repo.git' }]] as const;
      h.legacy.push(ask('phone', 'unanswered-clone', clone[0], [...clone[1]]));
      h.fill(TABLE_SIZE - 1);
      h.primary.push(open('phone', 'open-primary'));
      h.pass(DEFAULT_RETENTION_MS);
      h.legacy.push(ask('tablet', 'read'));
      expect(h.replies('ws://legacy', 'read')).toMatchObject([OK]);
      expect(h.tracked().legacy).toBe(1);
      h.client.sendInvokeResult('phone', 'unanswered-clone', { ok: true, result: null });
      expect(h.replies('ws://legacy', 'unanswered-clone')).toMatchObject([OK]);
      expect(h.replies('ws://primary', 'unanswered-clone')).toHaveLength(0);
      h.client.stop();
    });

    it('notices entries that expire sooner than those left by the previous cleanup', async () => {
      const h = await host();
      const clone = [{ create: true, repositoryUrl: 'https://example.com/repo.git' }];
      h.fill(TABLE_SIZE - 1, 'unanswered-long', 'sidebar-settings:set-project-info', clone);
      h.fill(1, 'unanswered-short');
      h.pass(DEFAULT_RETENTION_MS);
      h.fill(1, 'unanswered-next');
      expect(h.tracked().legacy).toBe(TABLE_SIZE);
      h.legacy.push(ask('tablet', 'too-early'));
      expect(h.replies('ws://legacy', 'too-early')).toMatchObject([BUSY]);
      h.pass(DEFAULT_RETENTION_MS);
      h.legacy.push(ask('tablet', 'recovered'));
      expect(h.replies('ws://legacy', 'recovered')).toMatchObject([OK]);
      h.client.stop();
    });

    it('recovers again after a cleanup that emptied the table and after the connection restarted', async () => {
      const h = await host();
      for (const round of ['first', 'second']) {
        h.fill(TABLE_SIZE, `unanswered-${round}`);
        h.pass(DEFAULT_RETENTION_MS);
        h.legacy.push(ask('tablet', `read-${round}`));
        expect(h.replies('ws://legacy', `read-${round}`)).toMatchObject([OK]);
        expect(h.tracked().legacy).toBe(0);
      }
      h.fill(5, 'unanswered-before-restart');
      h.state.legacyActive = false;
      h.client.connectNow('restart');
      expect(h.tracked().legacy).toBe(0);
      h.state.legacyActive = true;
      h.client.connectNow('restart');
      await h.connect();
      h.fill(TABLE_SIZE, 'unanswered-after-restart');
      h.pass(DEFAULT_RETENTION_MS);
      h.legacy.push(ask('tablet', 'read-after-restart'));
      expect(h.replies('ws://legacy', 'read-after-restart')).toMatchObject([OK]);
      h.client.stop();
    });

    it.each([
      ['no payload', undefined],
      ['no channel', {}],
      ['a channel that is not text', { channel: 7, args: null }],
      ['a channel named like a built-in property', { channel: 'constructor', args: 'text' }],
    ])('still hands over a request with %s, and lets it expire', async (_label, payload) => {
      const h = await host();
      h.fill(TABLE_SIZE - 1);
      h.legacy.push({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone', id: 'unanswered-odd', ...(payload ? { payload } : {}) } as Envelope);
      expect(h.seen.at(-1)).toBe('unanswered-odd');
      h.pass(DEFAULT_RETENTION_MS);
      h.legacy.push(ask('tablet', 'read'));
      expect(h.replies('ws://legacy', 'read')).toMatchObject([OK]);
      expect(h.tracked().legacy).toBe(0);
      h.client.stop();
    });

    it('never accepts a link on another connection when a very late retry has lost track of its origin', async () => {
      const h = await host();
      h.legacy.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      h.legacy.push(open('phone', 'open-late', ['agent-net-v2']));
      expect(h.acceptResults).toEqual(['failed']);
      h.legacy.bufferedAmount = 0;
      h.fill(TABLE_SIZE - 1);
      h.pass(DEFAULT_RETENTION_MS);
      h.legacy.push(ask('tablet', 'read'));
      expect(() => h.client.sendLinkAccept('phone', 'open-late', accept)).toThrow('no longer tracked');
      expect(h.primary.sent.some((f) => f.kind === 'link-accept')).toBe(false);
      expect(h.legacy.sent.some((f) => f.kind === 'link-accept')).toBe(false);
      h.client.stop();
    });
  });
});
