import { EventEmitter } from 'node:events';
import dgram, { type Socket } from 'node:dgram';
import os from 'node:os';
import Bonjour from 'bonjour-service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import type { DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import type { DiscoveryOptions } from '../socketPorts.js';
import { DiscoverySchedule } from '../discovery.js';
import { LanDiscovery } from '../lan.js';
import { AgentNetSocket } from '../portableSocket.js';
import { DEFAULT_DIAL_TIMEOUT_MS, type PeerChannel, type TransportOptions } from '../types.js';

vi.mock('node:dgram', async importOriginal => {
  const actual = await importOriginal<{ default: typeof dgram }>();
  return { ...actual, get createSocket() { return actual.default.createSocket; } };
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('backs off with jitter up to five minutes and keeps one timer across directory refreshes', async () => {
  const peers = new Map<string, 'direct' | 'online' | 'offline'>();
  const publish = vi.fn(), withdraw = vi.fn();
  const schedule = new DiscoverySchedule(() => new Map(peers), publish, withdraw, vi.fn());
  schedule.sync();
  expect(vi.getTimerCount()).toBe(0);
  peers.set('a', 'offline');
  schedule.sync();
  expect(publish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(withdraw).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 100; i++) schedule.sync();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(3_999);
  expect(publish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_001);
  expect(publish).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3_600_000);
  const steady = publish.mock.calls.length;
  expect(steady).toBeGreaterThanOrEqual(16);
  expect(steady).toBeLessThanOrEqual(20);
  peers.set('a', 'direct');
  schedule.sync();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(publish).toHaveBeenCalledTimes(steady);
  peers.set('b', 'offline');
  schedule.sync();
  expect(publish).toHaveBeenCalledTimes(steady + 1);
  await vi.advanceTimersByTimeAsync(9_000);
  peers.set('b', 'online');
  schedule.sync();
  expect(publish).toHaveBeenCalledTimes(steady + 2);
  peers.clear();
  schedule.sync();
  expect(vi.getTimerCount()).toBe(0);
});

function capture(onBound?: (port: number, socket: EventEmitter) => void) {
  const packets: Array<{ at: number; kind: string; length: number; bytes: Buffer; source: EventEmitter }> = [];
  const start = Date.now();
  class FakeSocket extends EventEmitter {
    bind(_port: number, _address: string, callback: () => void) {
      onBound?.(_port, this);
      process.nextTick(() => { this.emit('listening'); callback(); });
    }
    setMulticastTTL() {}
    setMulticastLoopback() {}
    setMulticastInterface() {}
    addMembership() {}
    dropMembership() {}
    unref() {}
    close(callback?: () => void) { callback?.(); }
    send(bytes: Buffer, ...args: unknown[]) {
      let kind = 'udp';
      if (args.includes(5353)) {
        if (!(bytes[2] & 128)) kind = 'query';
        else {
          let offset = 12;
          while (bytes[offset]) offset += bytes[offset] + 1;
          kind = bytes.readUInt32BE(offset + 5) === 0 ? 'goodbye' : 'announcement';
        }
      }
      packets.push({ at: Date.now() - start, kind, length: bytes.length, bytes, source: this });
      const done = args.at(-1);
      if (typeof done === 'function') done(null, bytes.length);
    }
  }
  vi.spyOn(dgram, 'createSocket').mockImplementation(() => new FakeSocket() as unknown as Socket);
  vi.spyOn(os, 'networkInterfaces').mockReturnValue({ test: [{ address: '192.168.2.1', family: 'IPv4', internal: false,
    mac: '02:00:00:00:00:01', netmask: '255.255.255.0', cidr: '192.168.2.1/24' }] });
  return packets;
}

it('bounds multicast across 32 simultaneous browsers including the replies to their queries', async () => {
  const listeners: EventEmitter[] = [];
  const packets = capture((port, socket) => { if (port === 5353) listeners.push(socket); });
  const clients = Array.from({ length: 32 }, (_, i) => new LanDiscovery({
    networkId: 'network-' + i, identity: generateIdentity('host-' + i), port: 4242, bonjour: true,
    peers: () => new Map([['remote', 'offline']]), certificateFor: () => undefined, onCandidate() {},
  }));
  try {
    for (const client of clients) client.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listeners).toHaveLength(clients.length);
    for (const query of packets.filter(p => p.kind === 'query')) {
      for (const other of listeners) {
        if (other !== query.source) other.emit('message', query.bytes, { address: '192.168.2.3', port: 5353 });
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    const announcements = packets.filter(p => p.kind === 'announcement');
    expect(announcements).toHaveLength(clients.length);
    expect(new Set(announcements.map(p => p.at)).size).toBeGreaterThan(1);
    expect(packets.filter(p => p.kind === 'query')).toHaveLength(0);
  } finally {
    for (const client of clients) client.close();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it('discovers a late signed Bonjour announcement while passive without receiving any raw UDP beacon', async () => {
  const listeners: EventEmitter[] = [];
  const packets = capture((port, socket) => { if (port === 5353) listeners.push(socket); });
  const identity = generateIdentity('local'), other = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Discovery', identity);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: other, role: 'member' });
  const onCandidate = vi.fn();
  const local = new LanDiscovery({ networkId: bootstrap.networkId, identity, port: 4242, bonjour: true,
    peers: () => new Map([['remote', 'offline']]), certificateFor: () => certificate, onCandidate });
  const remote = new LanDiscovery({ networkId: bootstrap.networkId, identity: other, port: 4444, bonjour: true,
    peers: () => new Map([['local', 'offline']]), certificateFor: () => undefined, onCandidate() {} });
  try {
    local.start();
    await vi.advanceTimersByTimeAsync(9_000);
    packets.length = 0;
    remote.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const ad = packets.find(p => p.kind === 'announcement' && p.source === listeners[1])!;
    listeners[0].emit('message', ad.bytes, { address: '192.168.2.1', port: 5353 });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCandidate).toHaveBeenCalledExactlyOnceWith('remote', { address: '192.168.2.1', port: 4444 });
    expect(packets.filter(p => p.kind === 'query')).toHaveLength(0);
    expect(packets.filter(p => p.source === listeners[0] && p.kind === 'announcement')).toHaveLength(1);
  } finally {
    local.close(); remote.close();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it('counts real Bonjour packets, withdraws before expiry, and stays below 15 pps for 510 searching clients in steady state', async () => {
  const packets = capture();
  const publish = vi.spyOn(Bonjour.prototype, 'publish');
  const peers = new Map<string, 'direct' | 'online' | 'offline'>();
  const lan = new LanDiscovery({ networkId: 'network', identity: generateIdentity('local'), port: 4242,
    bonjour: true, peers: () => new Map(peers), certificateFor: () => undefined, onCandidate() {} });
  try {
    lan.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(packets).toEqual([]);
    peers.set('remote', 'offline');
    lan.syncPeers();
    await vi.advanceTimersByTimeAsync(10_000);
    const started = packets.find(p => p.kind === 'announcement')!.at;
    expect(started).toBeGreaterThanOrEqual(60_000);
    expect(started).toBeLessThanOrEqual(61_000);
    expect(packets.filter(p => p.kind !== 'udp').map(p => [p.at, p.kind])).toEqual([
      [started, 'announcement'], [started + 3000, 'announcement'], [68_000, 'goodbye'],
    ]);
    expect(packets.filter(p => p.kind === 'udp')).toHaveLength(1);
    expect(packets.find(p => p.kind === 'goodbye')?.length).toBe(packets.find(p => p.kind === 'announcement')?.length);
    await vi.advanceTimersByTimeAsync(600_000);
    packets.length = 0;
    await vi.advanceTimersByTimeAsync(3_600_000);
    const datagrams = packets.filter(p => p.kind === 'udp');
    expect(datagrams.length).toBeGreaterThanOrEqual(12);
    expect(datagrams.length).toBeLessThanOrEqual(15);
    expect(packets.length * 510 / 3600).toBeLessThan(15);
    expect(new Set(datagrams.map(p => JSON.parse(p.bytes.toString()).nonce)).size).toBe(datagrams.length);
    peers.set('remote', 'direct');
    lan.syncPeers();
    await vi.advanceTimersByTimeAsync(0);
    packets.length = 0;
    await vi.advanceTimersByTimeAsync(900_000);
    expect(packets).toEqual([]);
    lan.networkChanged();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(packets.filter(p => p.kind === 'announcement')).toHaveLength(1);
    lan.updatePort(5000);
    lan.updatePort(6000);
    await vi.advanceTimersByTimeAsync(0);
    const latest = publish.mock.calls.at(-1)![0];
    expect(latest.port).toBe(6000);
    const txt = Object.values(latest.txt!).join('');
    expect(JSON.parse(Buffer.from(txt, 'base64url').toString())).toMatchObject({ port: 6000, at: Date.now() });
  } finally {
    lan.close();
    await vi.advanceTimersByTimeAsync(0);
  }
  const count = packets.length;
  await vi.advanceTimersByTimeAsync(900_000);
  expect(packets).toHaveLength(count);
  expect(vi.getTimerCount()).toBe(0);
});

it('answers a late PTR query only during a live window and closes both listeners on removal', async () => {
  const sockets = new Map<number, EventEmitter>();
  const packets = capture((port, socket) => sockets.set(port, socket));
  const peers = new Map([['remote', 'online' as const]]);
  const lan = new LanDiscovery({ networkId: 'network', identity: generateIdentity('local'), port: 4242,
    bonjour: true, peers: () => new Map(peers), certificateFor: () => undefined, onCandidate() {} });
  try {
    lan.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const mdns = sockets.get(5353)!;
    const requester = new Bonjour();
    const browser = requester.find({ type: 'cindy-agentnet', protocol: 'udp' });
    await vi.advanceTimersByTimeAsync(0);
    const query = packets.find(p => p.kind === 'query')!.bytes;
    browser.stop();
    requester.destroy();
    const ask = () => mdns.emit('message', query, { address: '192.168.2.3', port: 5353 });
    packets.length = 0;
    ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(packets.map(p => p.kind)).toEqual(['announcement']);
    await vi.advanceTimersByTimeAsync(9_000);
    packets.length = 0;
    ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(packets).toEqual([]);
    const udp = sockets.get(45479)!;
    const closeMdns = vi.spyOn(mdns as Socket, 'close');
    const closeUdp = vi.spyOn(udp as Socket, 'close');
    peers.clear();
    lan.syncPeers();
    expect(closeMdns).toHaveBeenCalledTimes(1);
    expect(closeUdp).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(packets).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    peers.set('remote', 'online');
    lan.syncPeers();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets.get(45479)).not.toBe(udp);
    expect(sockets.get(5353)).not.toBe(mdns);
    lan.updatePort(4444);
    lan.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(packets.filter(p => p.kind === 'announcement')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { lan.close(); }
});

it('coalesces network changes around asynchronous rebind, including a same-port refresh and cancellation', async () => {
  const packets = capture();
  const lan = new LanDiscovery({ networkId: 'network', identity: generateIdentity('local'), port: 41000,
    bonjour: true, peers: () => new Map([['remote', 'offline']]), certificateFor: () => undefined, onCandidate() {} });
  const ports = () => packets.filter(p => p.kind === 'udp').map(p => JSON.parse(p.bytes.toString()).port);
  try {
    lan.start();
    await vi.advanceTimersByTimeAsync(9_000);
    packets.length = 0;
    lan.networkChanged();
    lan.syncPeers();
    await vi.advanceTimersByTimeAsync(100);
    expect(packets).toEqual([]);
    lan.updatePort(42000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ports()).toEqual([42000]);
    expect(packets.filter(p => p.kind === 'announcement')).toHaveLength(1);
    lan.networkChanged();
    lan.updatePort(42000);
    await vi.advanceTimersByTimeAsync(0);
    expect(ports()).toEqual([42000, 42000]);
    lan.networkChanged();
    lan.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ports()).toEqual([42000, 42000]);
  } finally { lan.close(); }
});

it.each(['changed', 'same', 'revoked'] as const)('rechecks the latest certified address after an offline dial fails (%s)', async mode => {
  const identity = generateIdentity('local'), other = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Discovery', identity);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: other, role: 'member' });
  const device: DeviceView = { certificate, name: 'other', online: false, remoteControlEnabled: true, capabilities: [] };
  let candidate!: DiscoveryOptions['onCandidate'], reject!: (error: Error) => void;
  const ports: number[] = [];
  const onPeerDial = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate,
      identity, connect: async () => { throw new Error('offline'); } }, userId: bootstrap.ownerCertificate.subject,
    cachedDirectory: [device], directoryExpiresAt: Date.now() + 60_000, onPeerDial,
    bindings: { verifyCertificate, createTransport: async () => ({
      id: 'local', dial: { udp: { port: 4242 } }, close: async () => undefined,
      connect: async entry => {
        ports.push((entry.dial as { udp: { port: number } }).udp.port);
        if (ports.length === 1) return new Promise<PeerChannel>((_, fail) => { reject = fail; });
        return { remoteId: Buffer.from(other.transportKey, 'base64url').toString('hex'),
          send() {}, onData() {}, onClose() {}, close() {}, path: () => 'direct' as const };
      },
    }), createDiscovery: request => {
      candidate = request.onCandidate;
      return { start() {}, close() {} };
    } },
  });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: 'local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
    } }));
    candidate('remote', { address: '192.168.2.3', port: 41000 });
    candidate('remote', { address: '192.168.2.3', port: mode === 'same' ? 41000 : 42000 });
    if (mode === 'revoked') socket.restrictPeers({ allowed: [], refused: [] });
    reject(new Error('stale'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ports).toEqual(mode === 'changed' ? [41000, 42000] : [41000]);
    expect(socket.pathTo('remote')).toBe(mode === 'changed' ? 'direct' : null);
    if (mode === 'changed') expect(onPeerDial).toHaveBeenCalledExactlyOnceWith('remote', expect.objectContaining({
      outcome: 'connected', route: 'lan', lanTried: true, timeoutMs: DEFAULT_DIAL_TIMEOUT_MS,
    }));
  } finally { socket.close(); }
});

it('only answers verified fresh peers and bounds replies to old clients that keep announcing', async () => {
  const packets = capture();
  const identity = generateIdentity('local'), other = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Discovery', identity);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: other, role: 'member' });
  const onCandidate = vi.fn();
  const options = { networkId: bootstrap.networkId, peers: () => new Map([['remote', 'offline' as const]]),
    port: 4123, certificateFor: (id: string) => id === other.deviceId ? certificate : undefined, onCandidate };
  const local = new LanDiscovery({ ...options, identity });
  const remote = new LanDiscovery({ ...options, identity: other });
  try {
    const stale = remote.beacon();
    local.start();
    await vi.advanceTimersByTimeAsync(25_000);
    packets.length = 0;
    const receive = (value: string) => local.receive(Buffer.from(value), '192.168.1.1');
    receive(stale);
    receive(JSON.stringify({ ...JSON.parse(remote.beacon()), port: 4124 }));
    expect(packets).toEqual([]);
    expect(onCandidate).not.toHaveBeenCalled();
    const valid = remote.beacon();
    receive(valid);
    receive(valid);
    expect(onCandidate).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) receive(remote.beacon());
    expect(packets).toHaveLength(1);
    expect(onCandidate).toHaveBeenCalledTimes(11);
  } finally { local.close(); remote.close(); }
});

it('syncs discovery with trusted roster additions, path changes, disconnection and revocation', async () => {
  const identity = generateIdentity('local'), other = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Discovery', identity);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject,
    identity: other, role: 'member' });
  const device: DeviceView = { certificate, name: 'other', online: false, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [{ ...device, certificate: bootstrap.ownerCertificate }],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  let transport!: TransportOptions;
  let path: 'relay' | 'direct' = 'direct';
  let change!: (value: 'relay' | 'direct') => void, disconnect!: () => void;
  const channel: PeerChannel = { remoteId: Buffer.from(other.transportKey, 'base64url').toString('hex'),
    send() {}, onData() {}, close() {}, path: () => path, onPathChange(fn) { change = fn; }, onClose(fn) { disconnect = fn; } };
  const publish = vi.fn(), withdraw = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate,
      identity, connect: async () => uplink }, userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async opts => {
      transport = opts;
      return { id: 'local', dial: { udp: { port: 4242 } }, connect: async () => channel, close: async () => undefined };
    }, createDiscovery: request => {
      const schedule = new DiscoverySchedule(request.peers, publish, withdraw, vi.fn());
      return { start: () => schedule.sync(), syncPeers: () => schedule.sync(), close: () => schedule.pause() };
    } },
  });
  try {
    expect(publish).not.toHaveBeenCalled();
    uplink.devices.push(device);
    uplink.emit('directory');
    expect(publish).toHaveBeenCalledTimes(1);
    transport.onIncoming(channel);
    expect(withdraw).toHaveBeenCalledTimes(1);
    path = 'relay'; change(path);
    expect(publish).toHaveBeenCalledTimes(2);
    path = 'direct'; change(path);
    disconnect();
    expect(publish).toHaveBeenCalledTimes(3);
    socket.restrictPeers({ allowed: [], refused: [] });
    expect(withdraw).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(publish).toHaveBeenCalledTimes(3);
  } finally { socket.close(); }
});
