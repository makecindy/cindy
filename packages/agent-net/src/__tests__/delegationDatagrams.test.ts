import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeDatagrams, delegationPayload, type Delegation } from '@cindy/agent-net-protocol';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, signature, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { PortableAgentNetClient, type BinarySocket } from '../portableClient.js';
import { AgentNetSocket } from '../portableSocket.js';
import { NativeTransport, type NativeEnginePort } from '../nativeTransport.js';
import type { TransportOptions } from '../types.js';

afterEach(() => { vi.useRealTimers(); });

async function open(platform: 'node' | 'portable') {
  const owner = generateIdentity('owner'), guest = generateIdentity('guest'), executor = generateIdentity('executor');
  const { root, bootstrap } = createPrivateNetwork('Guest datagrams', owner);
  const { ownerCertificate, rootPublicKey, networkId } = bootstrap;
  const certificate = issueCertificate(root, { identity: executor, networkId, subject: ownerCertificate.subject, role: 'member' });
  const base = createDelegation(owner, ownerCertificate, { kind: 'provider-share', resourceId: 'share', guest,
    scope: { memberId: 'member', guestSubject: 'guest-subject', memberVersion: 1 } });
  const grant = (expiresAt: number) => {
    const plain = { ...base, executors: [{ certificate, generation: 'generation', expiresAt }] };
    return { ...plain, signature: signature(owner.signingPrivateKey, delegationPayload(plain)) };
  };
  const initial = grant(Date.now() + 10_000);
  const sent: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0, binaryType: '', onmessage: null, onerror: null, onclose: null,
    close() {}, terminate() {},
    send(data: string | Uint8Array) { if (typeof data !== 'string') sent.push(decodeDatagrams(data)!.deviceId); },
  }) as EventEmitter & BinarySocket;
  const emit = (delegation: Delegation, type = 'directory') => {
    const devices = [ownerCertificate, ...(delegation.executors ?? []).map(e => e.certificate)]
      .map(certificate => ({ certificate, name: certificate.deviceId, online: false, remoteControlEnabled: true, capabilities: [] }));
    const data = JSON.stringify({ type, protocolVersion: 2, deviceId: 'guest:' + base.id, devices, delegations: [delegation] });
    if (platform === 'node') ws.emit('message', Buffer.from(data), false);
    else ws.onmessage!({ data });
  };
  const url = 'https://relay.example.test';
  const client = platform === 'node'
    ? new AgentNetClient(url, guest, ownerCertificate, rootPublicKey, initial, {
      createWebSocket() {
        ws.on('newListener', event => { if (event === 'message') void Promise.resolve().then(() => emit(initial, 'hello')); });
        return ws as never;
      },
    })
    : new PortableAgentNetClient(url, {
      identity: guest, sign: async text => signature(guest.signingPrivateKey, text),
      random: async () => Buffer.alloc(32, 1).toString('base64url'),
    }, ownerCertificate, rootPublicKey, {
      delegation: initial, verifyCertificate, verifyDelegation, assertCurrent() {},
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket() { Promise.resolve().then(() => emit(initial, 'hello')); return ws; },
    });
  let options!: TransportOptions;
  let updated: (() => void) | undefined;
  const admissionChanged = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client, scoped: true, userId: 'guest-subject', onDirectory() { updated?.(); },
    bindings: { verifyCertificate, verifyDelegation, createTransport: async request => {
      options = request;
      return { id: 'local', dial: {}, admissionChanged, close: async () => {}, connect: async () => { throw new Error('Unexpected dial'); } };
    } },
  });
  const update = (next: Delegation) => new Promise<void>(resolve => { updated = resolve; emit(next); });
  const send = (target: string) => options.relay!.uplink.send(target, Uint8Array.of(1));
  return { socket, options, send, sent, admissionChanged, remove: () => update(base), renew: () => update(grant(Date.now() + 30_000)) };
}

for (const platform of ['node', 'portable'] as const) {
  it(platform + ' rechecks queued datagrams and rejects teardown traffic after directory shrink', async () => {
    vi.useFakeTimers();
    const f = await open(platform);
    try {
      const guard = f.options.relay!.guest!;
      expect(guard.canSend('executor')).toBe(true);
      f.send('executor');
      f.send('owner');
      await f.remove();
      expect(guard.canSend('executor')).toBe(false);
      f.send('executor');
      await vi.advanceTimersByTimeAsync(1_100);
      f.send('executor');
      f.send('owner');
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sent).toEqual(['owner', 'owner']);
    } finally { f.socket.close(); }
  });

  it(platform + ' stops before expiry even without an announcement and reschedules on renewal', async () => {
    vi.useFakeTimers();
    const f = await open(platform);
    try {
      const guard = f.options.relay!.guest!;
      f.send('executor');
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.sent).toEqual(['executor']);
      f.send('executor');
      vi.setSystemTime(Date.now() + 1_000);
      expect(guard.canSend('executor')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sent).toEqual(['executor']);
      await f.renew();
      f.admissionChanged.mockClear();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(guard.canSend('executor')).toBe(true);
      expect(f.admissionChanged).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(28_000);
      expect(f.admissionChanged).toHaveBeenCalledOnce();
      expect(f.options.admittedPeers!().map(peer => peer.relayId)).toEqual(['owner']);
      f.send('executor');
      f.send('owner');
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sent).toEqual(['executor', 'owner']);
    } finally { f.socket.close(); }
  });
}

it.each([true, false])('keeps mutable executor uplinks behind the guest guard with native per-peer UDP control %s', async control => {
  vi.useFakeTimers();
  const f = await open('node');
  const local = generateIdentity('native');
  const commands: Record<string, unknown>[] = [];
  let packets: { link: number; data: string }[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      commands.push(command);
      if (command.op === 'identity') return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 1234,
        features: ['relay-udp-v2', ...(control ? ['relay-udp-outbound-control'] : [])] } as T;
      if (command.op === 'connect') return 1 as T;
      if (command.op === 'poll') {
        const dial = commands.find(item => item.op === 'connect');
        return { packets: packets.splice(0), connections: dial
          ? [{ id: 1, remoteKey: dial.key, established: false, unacked: true, events: [], data: [] }] : [] } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  const uplink = f.options.relay!.uplink;
  const send = vi.spyOn(uplink, 'send');
  const transport = await NativeTransport.create(engine, { ...f.options, relayUdpServer: '127.0.0.1:9',
    relay: { ...f.options.relay!, udpCredentials: () => credentials } });
  try {
    const peers = commands.find(command => command.op === 'admit')!.peers as { relayId: string; link: number; relayUdpSend?: boolean }[];
    const executor = peers.find(peer => peer.relayId === 'executor')!;
    if (control) expect(executor.relayUdpSend).toBe(false);
    expect(peers.find(peer => peer.relayId === 'owner')!.relayUdpSend).toBeUndefined();
    await f.remove();
    packets = peers.map(peer => ({ link: peer.link, data: 'AQ' }));
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.some(command => command.op === 'relayUdp')).toBe(control);
    expect(f.sent).toEqual(['owner']);
    expect(send.mock.calls.map(([id]) => id)).toEqual(['owner']);
    const owner = f.options.admittedPeers!().find(peer => peer.relayId === 'owner')!;
    const pending = transport.connect({ id: owner.id, dial: { relayId: 'owner' } });
    const rejected = expect(pending).rejects.toThrow('NATIVE_TRANSPORT_CLOSED');
    await vi.advanceTimersByTimeAsync(250);
    packets = peers.map(peer => ({ link: peer.link, data: 'Ag' }));
    await transport.close();
    await rejected;
    expect(send.mock.calls.map(([id]) => id)).toEqual(['owner', 'owner']);
  } finally { await transport.close(); f.socket.close(); }
});
