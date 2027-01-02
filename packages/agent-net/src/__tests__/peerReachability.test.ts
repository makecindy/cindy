import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import type { DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { AgentNetSocket } from '../portableSocket.js';
import type { PeerDialReport } from '../socketPorts.js';
import type { PeerChannel, RosterEntry } from '../types.js';

type Dial = { timeoutMs?: number; resolve(channel: PeerChannel): void; reject(error: Error): void };

async function setup(options: { peerFirst?: boolean } = {}) {
  vi.useFakeTimers();
  const local = generateIdentity(options.peerFirst ? 'z-phone' : 'a-phone'), remote = generateIdentity('m-studio');
  const { root, bootstrap } = createPrivateNetwork('Peer reachability', local);
  const device: DeviceView = {
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' }),
    name: 'Studio', online: true, remoteControlEnabled: true, capabilities: [],
  };
  const makeUplink = (relayRttMs: number | null = null) => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [device], delegations: [], relayRttMs, probeRelay: vi.fn(),
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const uplinks = [makeUplink(), makeUplink(40)];
  let opened = 0;
  const connectRelay = vi.fn(async () => uplinks[Math.min(opened++, uplinks.length - 1)]!);
  const dials: Dial[] = [];
  const reports: PeerDialReport[] = [];
  const slow = vi.fn();
  const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: connectRelay,
    },
    userId: bootstrap.ownerCertificate.subject,
    onPeerDial: (_deviceId, report) => reports.push(report),
    onPeerDialSlow: slow,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local', dial: {}, close: async () => undefined,
        connect: (entry: RosterEntry) => new Promise<PeerChannel>((resolve, reject) => {
          dials.push({ timeoutMs: (entry.dial as { timeoutMs?: number }).timeoutMs, resolve, reject });
        }),
      }),
    },
  });
  const frames: Array<{ kind: string; id?: string; payload?: { online?: boolean; code?: string } }> = [];
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  const close = vi.fn();
  socket.on('close', close);
  const channel = () => {
    const closed = vi.fn(), drops: Array<() => void> = [];
    const value: PeerChannel = { remoteId, send() {}, onData() {}, onClose(callback) { drops.push(callback); }, close: closed, path: () => 'relay' };
    return { value, closed, drop: () => drops.forEach((callback) => callback()) };
  };
  return {
    socket, uplinks, device, dials, reports, slow, frames, close, channel,
    hello: () => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello',
      payload: { deviceName: 'Phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false } })),
    invoke: (id: string) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke', id, dst: remote.deviceId, payload: { channel: 'device-link:ping', args: [] } })),
    offline: () => frames.filter((frame) => frame.kind === 'presence-changed' && frame.payload?.online === false).length,
    errors: () => frames.filter((frame) => frame.kind === 'relay-error').map((frame) => [frame.id, frame.payload?.code]),
    fail: async (reason = 'NATIVE_CONNECT_TIMEOUT') => { dials.at(-1)!.reject(new Error(reason)); await vi.advanceTimersByTimeAsync(0); },
    retry: async () => {
      const before = dials.length;
      for (let waited = 0; dials.length === before && waited < 40_000; waited += 250) await vi.advanceTimersByTimeAsync(250);
      expect(dials).toHaveLength(before + 1);
    },
    dispose: () => { socket.close(); vi.useRealTimers(); },
  };
}

it('waits as long as the measured relay round trip needs and reports every dial', async () => {
  const h = await setup();
  try {
    h.uplinks[0]!.relayRttMs = 5_000;
    h.hello();
    expect(h.dials[0]!.timeoutMs).toBe(20_000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.reports).toEqual([]);
    await h.fail();
    expect(h.socket.isRetryingPeer('m-studio')).toBe(true);
    await h.retry();
    h.dials[1]!.resolve(h.channel().value);
    await vi.advanceTimersByTimeAsync(0);

    expect(h.reports).toEqual([
      expect.objectContaining({ outcome: 'failed', route: 'relay', attempt: 1, timeoutMs: 20_000, timeoutBasis: 'relay-rtt', rttMs: 5_000,
        reason: 'NATIVE_CONNECT_TIMEOUT', listedOnline: true, relayConnected: true }),
      expect.objectContaining({ outcome: 'connected', route: 'relay', attempt: null, timeoutMs: 20_000, reason: null }),
    ]);
    expect(h.socket.isRetryingPeer('m-studio')).toBe(false);
    expect(h.offline()).toBe(0);
  } finally { h.dispose(); }
});

it('never puts free-form failure text into a dial report', async () => {
  const h = await setup();
  try {
    h.hello();
    await h.fail('connect to 192.168.1.20 with PRIVATE_TOKEN failed');
    expect(h.reports[0]).toMatchObject({ outcome: 'failed', reason: 'DIAL_FAILED' });
  } finally { h.dispose(); }
});

it('drops an extended dial and dials again as soon as the relay connection is replaced', async () => {
  const h = await setup();
  try {
    h.uplinks[0]!.relayRttMs = 26_500;
    h.hello();
    expect(h.dials[0]!.timeoutMs).toBe(30_000);
    await vi.advanceTimersByTimeAsync(2_000);
    h.socket.replaceRelayConnection();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.reports[0]).toMatchObject({ outcome: 'failed', reason: 'RELAY_REPLACED' });
    expect(h.dials).toHaveLength(2);
    expect(h.dials[1]!.timeoutMs ?? 3_000).toBeLessThanOrEqual(6_000);

    const late = h.channel(), current = h.channel();
    h.dials[1]!.resolve(current.value);
    h.dials[0]!.resolve(late.value);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.closed).toHaveBeenCalledOnce();
    expect(current.closed).not.toHaveBeenCalled();
    expect(h.socket.pathTo('m-studio')).toBe('relay');
  } finally { h.dispose(); }
});

it.each(['directory-lists-offline', 'relay-link-down'] as const)('reports a failed request as offline only when the directory confirms it (%s)', async (mode) => {
  const h = await setup();
  try {
    h.hello();
    h.invoke('req-1');
    if (mode === 'directory-lists-offline') {
      h.device.online = false;
      h.uplinks[0]!.emit('directory');
    } else {
      h.uplinks[0]!.emit('close', 1006);
      h.device.online = false;
    }
    await h.fail();
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'directory-lists-offline') {
      expect(h.errors()).toEqual([['req-1', 'DEVICE_OFFLINE']]);
      expect(h.offline()).toBe(1);
      expect(h.socket.isRetryingPeer('m-studio')).toBe(false);
    } else {
      expect(h.errors()).toEqual([['req-1', 'PEER_UNREACHABLE']]);
    }
  } finally { h.dispose(); }
});

it('keeps the connection while slow redials still fit in the recovery window, then restarts it', async () => {
  const h = await setup();
  try {
    h.hello();
    const first = h.channel();
    h.dials[0]!.resolve(first.value);
    await vi.advanceTimersByTimeAsync(0);
    h.uplinks[0]!.relayRttMs = 10_000;
    first.drop();
    await vi.advanceTimersByTimeAsync(89_000);
    expect(h.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.close).toHaveBeenCalledWith(1006, '');
  } finally { h.dispose(); }
});

it.each([[4_900, false], [5_100, true]])('calls a dial slow only after five seconds without an answer (%i ms)', async (waited, slow) => {
  const h = await setup();
  try {
    h.uplinks[0]!.relayRttMs = 5_000;
    h.hello();
    await vi.advanceTimersByTimeAsync(waited);
    expect(h.socket.isRetryingPeer('m-studio')).toBe(slow);
    expect(h.slow).toHaveBeenCalledTimes(slow ? 1 : 0);
    h.dials[0]!.resolve(h.channel().value);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.socket.isRetryingPeer('m-studio')).toBe(false);
    expect(h.slow).toHaveBeenCalledTimes(slow ? 1 : 0);
  } finally { h.dispose(); }
});

it('keeps dialing a listed computer without any request and announces it once it answers', async () => {
  const h = await setup();
  try {
    h.hello();
    for (let round = 0; round < 8; round++) {
      await h.fail();
      await h.retry();
    }
    expect(h.errors()).toEqual([]);

    let receive: (bytes: Uint8Array) => void = () => undefined;
    h.dials.at(-1)!.resolve({ ...h.channel().value, onData(callback) { receive = callback; } });
    await vi.advanceTimersByTimeAsync(0);
    const before = h.frames.length;
    const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
      payload: { deviceId: 'm-studio', deviceName: 'Studio', online: true, remoteControlEnabled: true } }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    receive(Buffer.concat([size, body]));
    expect(h.frames.slice(before)).toEqual([
      expect.objectContaining({ kind: 'presence-changed', payload: expect.objectContaining({ deviceId: 'm-studio', online: true }) }),
    ]);
  } finally { h.dispose(); }
});
