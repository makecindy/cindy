import { PathRouter } from '../pathRouter.js';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { expect, it, vi, type MockInstance } from 'vitest';
import { SendStream } from '@cindy/agent-net-core/node';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate } from '@cindy/agent-net-relay';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import {
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  DeviceLinkClient,
  isTransportSkipPayload,
  parseTransportPayload,
  type Envelope,
} from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { NativeTransport, encodeNativeIo, type NativeEnginePort } from '../nativeTransport.js';
import { CoreChannel } from '../transport.js';
import { AGENT_NET_SESSION_V2, type PeerChannel } from '../types.js';
import {
  AGENT_NET_WEBRTC_CAPABILITY,
  AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  AgentNetWebRtcOverlay,
  parseAgentNetRtcSignal,
  type AgentNetRtcPeerPort,
  type AgentNetRtcRuntime,
} from '../webrtcOverlay.js';
import { createDomAgentNetRtcRuntime } from '../webrtcDomRuntime.js';

it.each(['poll', 'idle read', 'shutdown'] as const)('reports native engine failure only for unexpected shutdown: %s', async mode => {
  vi.useFakeTimers();
  const local = generateIdentity('native');
  const onFatal = vi.fn(), destroy = vi.fn(async () => {});
  let rejectRead!: (error: Error) => void;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'poll') throw new Error('poll failed');
      return (command.op === 'identity' ? { deviceId: local.deviceId, transportKey: local.transportKey,
        udpPort: null, features: mode === 'poll' ? [] : ['binary-io', 'native-wait'] } : undefined) as T;
    },
    async wait() { return false; },
    async io(_input, waitMs) {
      if (!waitMs) return encodeNativeIo({ ok: true, value: { written: [], poll: { packets: [], connections: [] } } });
      return new Promise<Uint8Array>((_, reject) => { rejectRead = reject; });
    },
    destroy,
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [], onIncoming() {}, onFatal });
    await vi.advanceTimersByTimeAsync(20);
    if (mode !== 'poll') {
      if (mode === 'shutdown') await transport.close();
      rejectRead(new Error('idle read failed'));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(onFatal).toHaveBeenCalledTimes(mode === 'shutdown' ? 0 : 1);
    expect(destroy).toHaveBeenCalledTimes(1);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('does not offer TURN on an older relay-UDP engine before late relay discovery', async () => {
  const local = generateIdentity('phone');
  const engine: NativeEnginePort = {
    command: async <T>(command: Record<string, unknown>) => (command.op === 'identity'
      ? { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 42000, features: ['relay-udp-v2'] }
      : command.op === 'poll' ? { packets: [], connections: [] } : undefined) as T,
    async destroy() {},
  };
  const transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [], onIncoming() {},
    relay: { deviceId: local.deviceId, udpCredentials: () => null,
      uplink: { kind: 'agent-net', onDatagram() {}, send() {}, close() {} } },
    webrtcRole: 'initiator', webrtcRuntime: { create: () => { throw new Error('unexpected WebRTC session'); } } });
  try {
    await transport.configureUdpServer('192.0.2.1:3478');
    expect(transport.webrtcOverlay?.capabilityMessage().rtc ?? []).toEqual([]);
  } finally { await transport.close(); }
});

it.each(['native', 'wasm'] as const)(
  'retries on explicit local Direct while following peer Direct (%s)',
  async mode => {
    vi.useFakeTimers();
    const local = generateIdentity('controller'), remote = generateIdentity('desktop');
    const { root, bootstrap } = createPrivateNetwork('WebRTC preference', local);
    const certificate = issueCertificate(root, {
      networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member',
    });
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [{ certificate, name: 'Desktop', online: false, remoteControlEnabled: true, capabilities: [] }],
      delegations: [], send() {}, presence() {}, onDatagram() {}, close() {},
    });
    const runtime: AgentNetRtcRuntime = {
      create() {
        return {
          async offer() { return 'v=0'; },
          async accept() { return 'v=0'; },
          async answer() {},
          send: () => false,
          close() {},
        };
      },
    };
    const offers: string[] = [];
    const recordWrites = (bytes: Uint8Array) => {
      for (const line of Buffer.from(bytes).toString().split('\n')) {
        if (!line.startsWith('{')) continue;
        const signal = parseAgentNetRtcSignal(JSON.parse(line).rtcSignal);
        if (signal?.action === 'offer') offers.push(signal.id);
      }
    };
    const encode = (message: object) => Buffer.from(JSON.stringify(message) + '\n');
    let socket: AgentNetSocket | undefined;
    let native: NativeTransport | undefined;
    let attachPeer: MockInstance<AgentNetWebRtcOverlay['attachPeer']> | undefined;
    let connect!: () => void;
    let deliver!: (message: object) => void;
    try {
      socket = await AgentNetSocket.openWithBindings({
        client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate, identity: local, connect: async () => uplink },
        userId: bootstrap.ownerCertificate.subject,
        bindings: { verifyCertificate, async createTransport(options) {
          if (mode === 'wasm') {
            const overlay = new AgentNetWebRtcOverlay({ role: 'initiator', runtime });
            attachPeer = vi.spyOn(overlay, 'attachPeer');
            connect = () => {
              const conn = Object.assign(new EventEmitter(), {
                closed: false,
                remotePublicKey: Buffer.from(remote.transportKey, 'base64url'),
                openStream: () => ({ write: recordWrites, finish() {}, onPartialRevoke() {} }),
                peerAddress: () => ({ link: 1 }),
                stats: () => null,
                setPreferRelay() {}, measure() {}, probe() {},
                close() { conn.closed = true; conn.emit('close'); },
              });
              options.onIncoming(new CoreChannel(conn as unknown as ConstructorParameters<typeof CoreChannel>[0],
                [], 60_000, () => false, false, () => ({ link: 1 }), undefined, overlay, remote.deviceId, () => {},
                undefined, undefined, undefined, id => options.relay?.isAvailable?.(id) !== false));
              const control = Object.assign(new EventEmitter(), { id: 70 });
              conn.emit('stream', control);
              control.emit('data', Buffer.from('C'));
              deliver = message => { control.emit('data', encode(message)); };
            };
            return { id: 'local', dial: {}, async connect() { throw new Error('unexpected outgoing connection'); },
              async close() { overlay.close(); } };
          }
          let id = 0;
          let nextStream = 0;
          let opensControl = true;
          const incoming: Buffer[] = [];
          const engine: NativeEnginePort = {
            async command<T>(command: Record<string, unknown>) {
              let value: unknown;
              if (command.op === 'identity') {
                value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['path-routing'] };
              } else if (command.op === 'openStream') {
                value = ++nextStream;
              } else if (command.op === 'write') {
                const bytes = Buffer.from(command.data as string, 'base64url');
                recordWrites(bytes);
                value = bytes.length;
              } else if (command.op === 'poll') {
                const chunks = incoming.splice(0);
                const opening = opensControl && chunks.length > 0;
                if (opening) {
                  opensControl = false;
                  chunks.unshift(Buffer.from('C'));
                }
                value = { packets: [], connections: id === 0 ? [] : [{
                  id, established: true, dead: false, closedByPeer: false, unacked: false,
                  remoteKey: remote.transportKey, path: { link: 1 }, rttUs: 100_000, sent: 0, received: 0, rotations: 0,
                  events: opening ? [{ kind: 'open', stream: 70 }] : [],
                  data: chunks.length ? [{ stream: 70, data: Buffer.concat(chunks).toString('base64url') }] : [],
                }] };
              }
              return value as T;
            },
            async destroy() {},
          };
          native = await NativeTransport.create(engine, { ...options, webrtcRuntime: runtime, webrtcRole: 'initiator' }, [], true);
          attachPeer = vi.spyOn(native.webrtcOverlay!, 'attachPeer');
          connect = () => { id++; opensControl = true; native!.wake(); };
          deliver = message => { incoming.push(encode(message)); native!.wake(); };
          return native;
        } },
      });
      const peerDirect = {
        pathPreference: 'direct',
        rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
      };
      const flush = () => vi.advanceTimersByTimeAsync(30);
      const rejectOffer = () => deliver({ rtcSignal: { v: 1, id: offers.at(-1), action: 'close' } });
      connect();
      await flush();
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(1);
      rejectOffer();
      await flush();

      connect();
      await flush();
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(1);

      deliver({ pathPreference: 'auto' });
      await flush();
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(2);
      rejectOffer();
      await flush();

      socket.setPeerPathPreference(remote.deviceId, 'direct');
      await flush();
      expect(offers).toHaveLength(3);
      rejectOffer();
      await flush();

      socket.setPeerPathPreference(remote.deviceId, 'direct');
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(3);

      connect();
      await flush();
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(offers).toHaveLength(4);
      const [peerId, port] = attachPeer!.mock.lastCall!;
      expect(peerId).toBe(remote.deviceId);
      expect(port.isRelayAvailable?.()).toBe(false);
      const offlineDevices = uplink.devices;
      const onlineDevices = offlineDevices.map(device => ({ ...device, online: true }));
      for (const devices of [onlineDevices, offlineDevices, onlineDevices]) {
        uplink.devices = devices;
        uplink.emit('directory');
        expect(port.isRelayAvailable?.()).toBe(devices === onlineDevices);
      }
      uplink.emit('close', 1006);
      expect(port.isRelayAvailable?.()).toBe(false);
    } finally {
      socket?.close();
      await native?.close();
      vi.useRealTimers();
    }
  },
);

it('keeps WebRTC backoff on native recovery hints until the local addresses change', async () => {
  vi.useFakeTimers();
  const local = generateIdentity('phone');
  const commands: string[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      commands.push(String(command.op));
      return (command.op === 'identity'
        ? { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 42000 }
        : command.op === 'poll' ? { packets: [], connections: [] } : undefined) as T;
    },
    async destroy() {},
  };
  let addresses = ['192.168.1.2', '2001:db8::2'];
  const transport = await NativeTransport.create(engine, {
    admit: () => true,
    admittedPeers: () => [],
    onIncoming() {},
    webrtcRole: 'initiator',
    webrtcRuntime: { create() { throw new Error('no peer connected'); } },
  }, async () => addresses);
  const networkChanged = vi.spyOn(transport.webrtcOverlay!, 'networkChanged');
  const backoffResets = () => networkChanged.mock.calls.filter(([options]) => options?.resetBackoff !== false).length;
  const refresh = async (next: string[]) => {
    addresses = next;
    transport.networkChanged({ resetWebRtcBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await refresh(['2001:db8::2', '192.168.1.2']);
    expect(commands).toContain('migrate');
    expect(backoffResets()).toBe(0);

    await refresh(['192.168.1.2', '192.168.1.2', '2001:db8::2']);
    expect(backoffResets()).toBe(0);

    await refresh([]);
    expect(transport.candidates()).toEqual([]);
    await refresh(['192.168.1.2', '2001:db8::2']);
    expect(backoffResets()).toBe(0);

    await refresh([]);
    await refresh(['192.168.2.2', '2001:db8::2']);
    expect(backoffResets()).toBe(1);
    expect(transport.candidates()).toContainEqual({ address: '192.168.2.2', port: 42000 });
  } finally {
    await transport.close();
    vi.useRealTimers();
  }
});

it.each([
  ['explicit', 'poll'],
  ['address change', 'poll'],
  ['explicit', 'binary wait'],
  ['address change', 'binary wait'],
] as const)('consumes UDP grace bypass on the first fresh path after %s using %s', async (mode, reader) => {
  vi.useFakeTimers();
  const local = generateIdentity('phone'), remote = generateIdentity('desktop');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let addresses = ['192.0.2.1'];
  let directUdp = true;
  const binary = reader === 'binary wait';
  const stalePayload = Uint8Array.of(0x44, 7);
  const poll = (isDirect = directUdp, incoming = false) => ({ packets: [], connections: [{
    id: 1, established: true, dead: false, closedByPeer: false, unacked: false, remoteKey: remote.transportKey,
    events: incoming ? [{ kind: 'open', stream: 9 }] : [],
    data: incoming ? [{ stream: 9, ...(binary
      ? { len: stalePayload.length } : { data: Buffer.from(stalePayload).toString('base64url') }) }] : [],
    rttUs: 5_000, sent: 0, received: 0, rotations: 0,
    path: isDirect ? { address: '192.0.2.10', port: 42000 } : { link: 1 },
  }] });
  let releaseRead: (value: ReturnType<typeof poll>, payload?: Uint8Array[]) => void;
  let finishMigration: () => void;
  let holdRead = false;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 42000,
        features: binary ? ['native-wait', 'binary-io'] : [] };
      if (command.op === 'migrate') await new Promise<void>(resolve => { finishMigration = resolve; });
      if (command.op === 'poll') {
        value = holdRead ? await new Promise<ReturnType<typeof poll>>(resolve => {
          holdRead = false;
          releaseRead = resolve;
        }) : poll();
      }
      if (command.op === 'openStream') value = 1;
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      return value as T;
    },
    wait: async () => false,
    kick() {},
    async io(input, waitMs) {
      const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const header = JSON.parse(Buffer.from(input.subarray(4, 4 + length)).toString()) as { poll?: boolean; writes?: number[][] };
      const written = (header.writes ?? []).map(([, , size]) => size);
      const answer = (value: ReturnType<typeof poll> | null, parts: Uint8Array[] = []) =>
        encodeNativeIo({ ok: true, value: { written, poll: value } }, parts);
      if (!waitMs) return answer(header.poll ? poll() : null);
      return new Promise<Uint8Array>(resolve => {
        releaseRead = (value, parts) => resolve(answer(value, parts));
      });
    },
    async destroy() {},
  };
  const offers: string[] = [];
  const runtime: AgentNetRtcRuntime = { create(id) { return {
    async offer() { offers.push(id); return 'v=0'; }, async accept() { return 'v=0'; },
    async answer() {}, send: () => true, close() {},
  }; } };
  let channel: PeerChannel | undefined;
  let transport: NativeTransport | undefined;
  const received: number[][] = [];
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const holdPoll = async () => {
    if (binary) return releaseRead;
    holdRead = true;
    transport!.admissionChanged();
    await vi.advanceTimersByTimeAsync(8);
    return releaseRead;
  };
  const publish = async (isDirect: boolean) => {
    directUdp = isDirect;
    if (binary) releaseRead(poll());
    await vi.advanceTimersByTimeAsync(binary ? 0 : 8);
  };
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      onIncoming: (incoming) => {
        channel = incoming;
        incoming.onData(bytes => received.push([...bytes]));
      },
      webrtcRole: 'initiator',
      webrtcRuntime: runtime,
    }, async () => addresses);
    await vi.advanceTimersByTimeAsync(8);
    expect(channel?.path?.()).toBe('direct');
    channel?.onAdopted?.();
    transport.webrtcOverlay!.onControl(remote.deviceId,
      { rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY] });

    const staleRelay = await holdPoll();
    if (mode === 'address change') addresses = ['192.0.2.2'];
    transport.networkChanged({ resetWebRtcBackoff: mode === 'explicit' });
    await settle();
    finishMigration!();
    await settle();
    staleRelay(poll(false, true), [stalePayload]);
    await settle();
    expect(received).toEqual([[7]]);
    expect(channel?.path?.()).toBe('direct');
    expect(offers).toHaveLength(0);

    await publish(false);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(offers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers).toHaveLength(1);

    await publish(true);
    expect(channel?.path?.()).toBe('direct');
    const staleDirect = await holdPoll();
    if (mode === 'address change') addresses = ['192.0.2.3'];
    transport.networkChanged({ resetWebRtcBackoff: mode === 'explicit' });
    await settle();
    directUdp = false;
    finishMigration!();
    await settle();
    staleDirect(poll(true));
    await settle();
    expect(offers).toHaveLength(2);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it.each(['ready', 'old-poll-timeout', 'late-established', 'slow-initialize'] as const)(
  'keeps newer native dials snapshot-safe and deadline-bounded: %s', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let release!: () => void, entered!: () => void, connected!: () => void;
  const initializing = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const dialCreated = new Promise<void>(resolve => { connected = resolve; });
  const closed: number[] = [], received: number[] = [];
  let nextStream = 0, first = true, dialed = false, delayed = false;
  const state = (id: number) => ({ id, established: true, dead: false, closedByPeer: false,
    unacked: false, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 });
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null };
      if (command.op === 'poll') {
        if (dialed && mode === 'late-established' && !delayed) { delayed = true; vi.advanceTimersByTime(3001); }
        value = { packets: [], connections: [state(1), ...(dialed ? [state(2)] : [])].filter(s => !closed.includes(s.id)) };
      }
      if (command.op === 'connect') { dialed = true; value = 2; connected(); }
      if (command.op === 'openStream') {
        if (first) { first = false; entered(); await blocked; }
        if (command.id === 2 && mode === 'slow-initialize' && !delayed) { delayed = true; vi.advanceTimersByTime(3001); }
        value = ++nextStream;
      }
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      if (command.op === 'close') closed.push(command.id as number);
      return value as T;
    }, async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: () => { received.push(1); } });
    const poll = vi.advanceTimersByTimeAsync(8);
    await initializing;
    let outcome: { channel: PeerChannel } | { error: unknown } | undefined;
    const result = transport.connect({ id: key, dial: { relayId: remote.deviceId } })
      .then(channel => ({ channel }), error => ({ error })).then(value => { outcome = value; return value; });
    await dialCreated;
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'old-poll-timeout') vi.advanceTimersByTime(3001);
    release(); await poll;
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'old-poll-timeout') {
      expect(outcome).toMatchObject({ error: new Error('NATIVE_CONNECT_TIMEOUT') });
      expect(closed).toContain(2);
      expect(received).toEqual([1]);
      return;
    }
    await vi.advanceTimersByTimeAsync(8);
    if (mode === 'ready') {
      expect(await result).toHaveProperty('channel');
      expect(closed).not.toContain(2);
    } else {
      expect(await result).toMatchObject({ error: new Error('NATIVE_CONNECT_TIMEOUT') });
      expect(closed).toContain(2);
    }
    expect(received).toEqual([1]);
  } finally { release?.(); await transport?.close(); vi.useRealTimers(); }
});

it.each(['late-frame', 'late-response', 'revoked', 'rotated', 'abort', 'deadline'] as const)(
  'keeps native retired receive bounded and authorized: %s', async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const local = generateIdentity('z-native'), remote = generateIdentity('a-guest');
    const { root, bootstrap } = createPrivateNetwork('native handover', local);
    const member = (identity: typeof remote) => ({ certificate: issueCertificate(root, {
      networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member',
    }), name: 'Guest', online: false, remoteControlEnabled: true, capabilities: [] });
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [member(remote)],
      delegations: [], send() {}, presence() {}, onDatagram() {}, close() {} });
    const frame = (id: string, kind = 'link-open') => {
      const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind, id, dst: local.deviceId, payload: {} }));
      const prefix = Buffer.alloc(4); prefix.writeUInt32BE(body.length); return Buffer.concat([prefix, body]).toString('base64url');
    };
    const state = (id: number, data: string[] = [], opening = false) => ({ id, established: true, dead: false,
      closedByPeer: false, unacked: false, remoteKey: remote.transportKey, events: opening ? [{ kind: 'open', stream: 71 }] : [],
      data: data.map(data => ({ stream: 71, data })), rttUs: 0, sent: 0, received: 0, rotations: 0 });
    let states = [state(1, [Buffer.from([0x44]).toString('base64url')], true)], nextStream = 0;
    const closed = new Set<number>(), writes: Array<{ id: number; bytes: Buffer }> = [];
    const finishes: number[] = [], channels: PeerChannel[] = [];
    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>): Promise<T> {
        let value: unknown;
        if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null };
        if (command.op === 'poll') { value = { packets: [], connections: states.filter(s => !closed.has(s.id)) }; states = states.map(s => ({ ...s, events: [], data: [] })); }
        if (command.op === 'openStream') value = ++nextStream;
        if (command.op === 'write') { const bytes = Buffer.from(command.data as string, 'base64url'); writes.push({ id: command.id as number, bytes }); value = bytes.length; }
        if (command.op === 'finish') finishes.push(command.id as number);
        if (command.op === 'close') closed.add(command.id as number);
        return value as T;
      }, async destroy() {},
    };
    let socket: AgentNetSocket | undefined;
    try {
      socket = await AgentNetSocket.openWithBindings({ client: { base: 'https://relay.example.test',
        rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect: async () => uplink },
        userId: bootstrap.ownerCertificate.subject,
        bindings: { verifyCertificate, createTransport: options => NativeTransport.create(engine, { ...options,
          onIncoming(channel) { channels.push(channel); options.onIncoming(channel); } }) } });
      const received: string[] = [];
      socket.on('message', raw => {
        const f = JSON.parse(raw.toString());
        if (f.kind === 'invoke-result') received.push(f.id);
        if (f.kind === 'link-open') { received.push(f.id); socket!.send(JSON.stringify({ v: PROTOCOL_VERSION,
          kind: 'link-accept', id: f.id, dst: f.src, payload: { appVersion: 'test', allowlistHash: 'test' } })); }
      });
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
        deviceName: 'Native', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
      } }));
      await vi.advanceTimersByTimeAsync(8);
      if (mode === 'late-response') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke',
        id: 'old-in-flight', dst: remote.deviceId, payload: { channel: 'test:echo', args: [] } }));
      states = [state(2, [Buffer.from([0x44]).toString('base64url')], true), state(1)];
      await vi.advanceTimersByTimeAsync(8);
      expect(channels).toHaveLength(2);
      expect(finishes).toContain(1);
      if (mode === 'revoked') { uplink.devices = []; uplink.emit('directory'); }
      if (mode === 'rotated') { uplink.devices = [member(generateIdentity(remote.deviceId))]; uplink.emit('directory'); }
      if (mode === 'abort') channels[0].close({ drain: false });
      await vi.advanceTimersByTimeAsync(mode === 'deadline' ? 2000 : 24);
      states = [state(2), state(1, [frame('old-in-flight', mode === 'late-response' ? 'invoke-result' : 'link-open')])];
      await vi.advanceTimersByTimeAsync(16);
      if (mode === 'late-frame' || mode === 'late-response') {
        expect(received).toContain('old-in-flight');
        if (mode === 'late-frame') expect(writes.some(w => w.id === 2 && w.bytes.length > 4 && w.bytes.subarray(4).toString().includes('old-in-flight'))).toBe(true);
        channels[0].close({ drain: false });
        states = [state(2, [frame('new-request')])];
        await vi.advanceTimersByTimeAsync(16);
        expect(received).toContain('new-request');
      } else expect(received).not.toContain('old-in-flight');
      if (mode === 'deadline' || mode === 'abort') expect(closed.has(1)).toBe(true);
    } finally { socket?.close(); await Promise.resolve(); vi.useRealTimers(); }
  });

it('polls the engine slowly while idle and at once when there is something to send', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const ops: string[] = [];
  let nextStream = 0, unacked = false, sending = false;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push(command.op as string);
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null };
      if (command.op === 'poll') value = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false,
        unacked, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') { value = Buffer.from(command.data as string, 'base64url').length; unacked = sending; }
      return value as T;
    }, async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  const polls = () => ops.filter(op => op === 'poll').length;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(channels).toHaveLength(1);
    const idleStart = polls();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls() - idleStart).toBeLessThanOrEqual(21);
    const writes = ops.filter(op => op === 'write').length;
    sending = true;
    channels[0].send(Uint8Array.of(1, 2, 3));
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(ops.filter(op => op === 'write').length).toBe(writes + 1);
    const busyStart = polls();
    await vi.advanceTimersByTimeAsync(100);
    expect(polls() - busyStart).toBeGreaterThanOrEqual(10);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it('works out the admitted peers again only when the roster changed or a second passed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), first = generateIdentity('first'), second = generateIdentity('second');
  const hex = (key: string) => Buffer.from(key, 'base64url').toString('hex');
  let version = 1, roster = [{ id: hex(first.transportKey), relayId: first.deviceId }], computed = 0;
  const admitted: number[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null } as T;
      if (command.op === 'admit') admitted.push((command.peers as unknown[]).length);
      if (command.op === 'poll') return { packets: [], connections: [] } as T;
      return undefined as T;
    }, async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => version,
      admittedPeers: () => { computed += 1; return roster; }, relayIdOf: (id) => roster.find(peer => peer.id === id)?.relayId,
      onIncoming: () => undefined });
    expect(admitted).toEqual([1]);
    const afterCreate = computed;
    await vi.advanceTimersByTimeAsync(500);
    expect(computed).toBe(afterCreate);
    roster = [...roster, { id: hex(second.transportKey), relayId: second.deviceId }];
    version = 2;
    await vi.advanceTimersByTimeAsync(60);
    expect(admitted).toEqual([1, 2]);
    const settled = computed;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(computed).toBeGreaterThan(settled);
    expect(computed - settled).toBeLessThanOrEqual(2);
    expect(admitted).toEqual([1, 2]);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it('lets a native-wait engine wake it instead of polling on timers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const ops: string[] = [];
  const waits: Array<{ maxMs: number; resolve(work: boolean): void; reject(error: Error): void }> = [];
  let nextStream = 0, version = 1;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push(command.op as string);
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['native-wait'] };
      if (command.op === 'poll') value = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false,
        unacked: false, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      return value as T;
    },
    wait: (maxMs) => new Promise<boolean>((resolve, reject) => { waits.push({ maxMs, resolve, reject }); }),
    async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  const polls = () => ops.filter(op => op === 'poll').length;
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const finishWait = async (work: boolean) => { waits.shift()!.resolve(work); await settle(); };
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => version,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); } });
    await settle();
    for (let i = 0; i < 8 && waits[0]?.maxMs === 8; i++) await finishWait(false);
    expect(channels).toHaveLength(1);
    expect(waits).toHaveLength(1);
    expect(waits[0].maxMs).toBe(250);
    const idle = polls();
    await vi.advanceTimersByTimeAsync(600);
    expect(polls()).toBe(idle);
    await finishWait(false);
    expect(polls()).toBe(idle);
    expect(waits).toHaveLength(1);
    await finishWait(true);
    expect(polls()).toBe(idle + 1);
    const writes = ops.filter(op => op === 'write').length;
    channels[0].send(Uint8Array.of(1, 2, 3));
    await settle();
    expect(ops.filter(op => op === 'write').length).toBe(writes + 1);
    const afterWrite = polls();
    expect(afterWrite).toBeGreaterThan(idle + 1);
    while (waits.length > 1) await finishWait(false);
    expect(polls()).toBe(afterWrite);
    version = 2;
    await finishWait(false);
    expect(polls()).toBe(afterWrite + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await finishWait(false);
    expect(polls()).toBe(afterWrite + 2);
    waits.shift()!.reject(new Error('AGENT_NET_COMMAND_FAILED'));
    await settle();
    const onTimers = polls();
    await vi.advanceTimersByTimeAsync(200);
    expect(polls()).toBeGreaterThan(onTimers);
    expect(waits).toHaveLength(0);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it('reads in the call that waited and writes beside it on a binary-io engine', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const ops: string[] = [], written: number[][] = [], kicks: boolean[] = [];
  const waiting: Array<{ maxMs: number; answer(arrived?: [number, Uint8Array]): void; fail(error: Error): void }> = [];
  let nextStream = 0, accept = Infinity, readers = 0, mostReaders = 0;
  const read = (arrived?: [number, Uint8Array]) => ({
    value: { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false, unacked: false, remoteKey: remote.transportKey,
      events: arrived ? [{ kind: 'open', stream: arrived[0] }] : [], data: arrived ? [{ stream: arrived[0], len: arrived[1].length }] : [],
      rttUs: 0, sent: 0, received: 0, rotations: 0 }] },
    payload: arrived ? [arrived[1]] : [],
  });
  const answer = (taken: number[], poll: ReturnType<typeof read> | null) =>
    encodeNativeIo({ ok: true, value: { written: taken, poll: poll?.value ?? null } }, poll?.payload ?? []);
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push(command.op as string);
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['native-wait', 'binary-io'] };
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      return value as T;
    },
    wait: () => new Promise<boolean>(() => {}),
    io: (input, waitMs = 0, kick = false) => {
      const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const header = JSON.parse(Buffer.from(input.subarray(4, 4 + length)).toString()) as { writes?: number[][]; poll: boolean };
      let offset = 4 + length;
      const taken = (header.writes ?? []).map(([, , size]) => {
        written.push([...input.subarray(offset, offset + size)]); offset += size;
        const took = Math.min(size, accept); accept = Infinity;
        return took;
      });
      if (!header.poll) { kicks.push(kick); return Promise.resolve(answer(taken, null)); }
      readers++; mostReaders = Math.max(mostReaders, readers);
      if (!waitMs) { readers--; return Promise.resolve(answer(taken, read())); }
      return new Promise<Uint8Array>((resolve, reject) => waiting.push({ maxMs: waitMs, answer: (arrived) => {
        readers--; resolve(arrived ? answer([], read(arrived)) : new Uint8Array(0));
      }, fail: (error) => { readers--; reject(error); } }));
    },
    kick: () => {},
    async destroy() {},
  };
  const channels: PeerChannel[] = [], received: number[][] = [];
  let transport: NativeTransport | undefined;
  const settle = () => vi.advanceTimersByTimeAsync(0);
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => 1,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); channel.onData(bytes => received.push([...bytes])); } });
    await settle();
    expect(channels).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].maxMs).toBe(250);
    accept = 2;
    channels[0].send(Uint8Array.of(1, 2, 3, 4, 5));
    await settle();
    expect(written).toEqual([[1, 2, 3, 4, 5]]);
    expect(kicks).toEqual([true]);
    expect(waiting).toHaveLength(1);
    waiting.shift()!.answer([9, Uint8Array.of(0x44, 7, 8, 9)]);
    await settle();
    expect(received).toEqual([[7, 8, 9]]);
    expect(written).toEqual([[1, 2, 3, 4, 5], [3, 4, 5]]);
    expect(mostReaders).toBe(1);
    expect(waiting).toHaveLength(1);
    expect(ops.filter(op => op === 'poll' || op === 'datagram')).toEqual([]);
    expect(ops.filter(op => op === 'write')).toHaveLength(2);
    let closed = false;
    channels[0].onClose(() => { closed = true; });
    waiting.shift()!.fail(new Error('AGENT_NET_COMMAND_FAILED'));
    await settle();
    expect(closed).toBe(true);
    expect(waiting).toHaveLength(0);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it('lets a quiet binary-io connection sleep longer without delaying writes, arrivals or admission changes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let version = 1, fullPolls = 0, wakes = 0;
  const admits: number[] = [], writes: number[] = [];
  const poll = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
    remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'admit') admits.push(performance.now());
      if (command.op === 'identity') return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['native-wait', 'binary-io'] } as T;
      return (command.op === 'openStream' ? 1 : command.op === 'write' ? Buffer.from(command.data as string, 'base64url').length : undefined) as T;
    },
    wait: () => new Promise<boolean>(() => {}),
    io: async (input, waitMs = 0) => {
      const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const header = JSON.parse(Buffer.from(input.subarray(4, 4 + length)).toString()) as { writes?: number[][]; poll: boolean };
      if (header.writes?.length) writes.push(performance.now());
      if (waitMs) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        wakes++;
        return new Uint8Array(0);
      }
      if (header.poll) fullPolls++;
      return encodeNativeIo({ ok: true, value: { written: (header.writes ?? []).map(([, , size]) => size), poll: header.poll ? poll : null } });
    },
    kick: () => {},
    async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => version,
      admittedPeers: () => version === 1 ? [{ id: key, relayId: remote.deviceId }] : [], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); } });
    await vi.advanceTimersByTimeAsync(3_000);
    wakes = 0; fullPolls = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wakes).toBeLessThanOrEqual(20);
    expect(fullPolls).toBeLessThanOrEqual(4);
    expect(fullPolls).toBeGreaterThanOrEqual(3);

    const sentAt = performance.now();
    channels[0].send(Uint8Array.of(1, 2, 3));
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual([sentAt]);

    await vi.advanceTimersByTimeAsync(5_000);
    admits.length = 0;
    const changedAt = performance.now();
    version = 2;
    transport.admissionChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(admits).toEqual([changedAt]);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it('splits a turn of many small writes across io calls instead of losing every connection', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native');
  const peers = Array.from({ length: 130 }, (_, index) => generateIdentity('peer-' + index));
  const hex = (key: string) => Buffer.from(key, 'base64url').toString('hex');
  const writesPerCall: number[] = [];
  let nextStream = 0, dataBytes = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['binary-io'] };
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      return value as T;
    },
    io: async (input) => {
      const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const header = JSON.parse(Buffer.from(input.subarray(4, 4 + length)).toString()) as { writes?: number[][]; poll: boolean };
      const writes = header.writes ?? [];
      if (writes.length > 1024) return encodeNativeIo({ ok: false, code: 'INVALID_NATIVE_IO' });
      writesPerCall.push(writes.length);
      dataBytes += writes.reduce((sum, [, , size]) => sum + size, 0);
      const connections = peers.map((peer, index) => ({ id: index + 1, established: true, dead: false, closedByPeer: false, unacked: false,
        remoteKey: peer.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }));
      return encodeNativeIo({ ok: true, value: { written: writes.map(([, , size]) => size), poll: header.poll ? { packets: [], connections } : null } });
    },
    async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => 1,
      admittedPeers: () => peers.map(peer => ({ id: hex(peer.transportKey), relayId: peer.deviceId })),
      relayIdOf: (id) => peers.find(peer => hex(peer.transportKey) === id)?.deviceId, onIncoming: channel => { channels.push(channel); } });
    await vi.advanceTimersByTimeAsync(50);
    expect(channels).toHaveLength(peers.length);
    let closed = 0;
    for (const channel of channels) channel.onClose(() => { closed++; });
    writesPerCall.length = 0; dataBytes = 0;
    for (const channel of channels) for (let message = 0; message < 8; message++) channel.send(Uint8Array.of(message));
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(0);
    expect(dataBytes).toBe(peers.length * 8);
    expect(Math.max(...writesPerCall)).toBeLessThanOrEqual(512);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it.each(['nothing changed', 'the timed recheck is due', 'the admitted peers changed', 'the peer is no longer admitted'] as const)(
  'writes before it polls unless the engine must hear of an admission change first: %s', async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const local = generateIdentity('native'), remote = generateIdentity('remote'), other = generateIdentity('other');
    const hex = (key: string) => Buffer.from(key, 'base64url').toString('hex');
    const key = hex(remote.transportKey);
    let version = 1, admitted = true, computed = 0, nextStream = 0;
    let roster = [{ id: key, relayId: remote.deviceId }];
    const ops: string[] = [], computedAtWrite: number[] = [];
    const waits: Array<{ maxMs: number; resolve(work: boolean): void }> = [];
    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>): Promise<T> {
        ops.push(command.op as string);
        let value: unknown;
        if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['native-wait'] };
        if (command.op === 'poll') value = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false,
          unacked: false, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
        if (command.op === 'openStream') value = ++nextStream;
        if (command.op === 'write') { computedAtWrite.push(computed); value = Buffer.from(command.data as string, 'base64url').length; }
        return value as T;
      },
      wait: (maxMs) => new Promise<boolean>((resolve) => { waits.push({ maxMs, resolve }); }),
      async destroy() {},
    };
    const channels: PeerChannel[] = [];
    let transport: NativeTransport | undefined;
    const settle = () => vi.advanceTimersByTimeAsync(0);
    try {
      transport = await NativeTransport.create(engine, { admit: (id) => admitted && roster.some(peer => peer.id === id), admissionVersion: () => version,
        admittedPeers: () => { computed += 1; return roster; }, relayIdOf: (id) => roster.find(peer => peer.id === id)?.relayId,
        onIncoming: channel => { channels.push(channel); } });
      await settle();
      for (let i = 0; i < 8 && waits[0]?.maxMs === 8; i++) { waits.shift()!.resolve(false); await settle(); }
      expect(channels).toHaveLength(1);
      let closed = false;
      channels[0].onClose(() => { closed = true; });
      if (mode === 'the timed recheck is due') await vi.advanceTimersByTimeAsync(1_100);
      if (mode === 'the admitted peers changed') { roster = [...roster, { id: hex(other.transportKey), relayId: other.deviceId }]; version = 2; }
      if (mode === 'the peer is no longer admitted') admitted = false;
      const from = ops.length, computedBefore = computed, writesBefore = computedAtWrite.length;
      channels[0].send(Uint8Array.of(1, 2, 3));
      await settle();
      const after = ops.slice(from);
      expect(after).toContain('poll');
      if (mode === 'nothing changed' || mode === 'the timed recheck is due') {
        expect(after.indexOf('write')).toBeGreaterThanOrEqual(0);
        expect(after.indexOf('write')).toBeLessThan(after.indexOf('poll'));
        expect(computedAtWrite[writesBefore]).toBe(computedBefore);
        expect(closed).toBe(false);
      } else if (mode === 'the admitted peers changed') {
        expect(after.indexOf('admit')).toBeGreaterThanOrEqual(0);
        expect(after.indexOf('admit')).toBeLessThan(after.indexOf('write'));
        expect(after.indexOf('poll')).toBeLessThan(after.indexOf('write'));
        expect(closed).toBe(false);
      } else {
        expect(after).not.toContain('write');
        expect(closed).toBe(true);
      }
    } finally { await transport?.close(); vi.useRealTimers(); }
  });

it.each(['comes up', 'never comes up', 'was not offered', 'was up for the previous credentials'] as const)(
  'holds a relay dial while the relay UDP path is coming up: the path %s', async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const local = generateIdentity('native'), remote = generateIdentity('remote');
    const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
    const ops: string[] = [];
    let up = false, nextStream = 0;
    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>): Promise<T> {
        ops.push(command.op as string);
        let value: unknown;
        if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 40000, features: ['relay-udp-v2'] };
        if (command.op === 'poll') value = { packets: [], relayUdp: up, connections: ops.includes('connect') ? [{ id: 7, established: true, dead: false,
          closedByPeer: false, unacked: false, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] : [] };
        if (command.op === 'connect') value = 7;
        if (command.op === 'openStream') value = ++nextStream;
        return value as T;
      }, async destroy() {},
    };
    let credentials = mode === 'was not offered' ? null : { session: Uint8Array.of(1), key: Uint8Array.of(2) };
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, send() {}, onDatagram() {}, close() {} });
    let transport: NativeTransport | undefined;
    try {
      transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
        relayIdOf: () => remote.deviceId, onIncoming: () => undefined,
        relay: { deviceId: local.deviceId, uplink: uplink as never, udpCredentials: () => credentials as never }, relayUdpServer: 'relay.example.test:3478' }, undefined, true);
      if (mode === 'was up for the previous credentials') {
        up = true;
        await vi.advanceTimersByTimeAsync(1_100);
        credentials = { session: Uint8Array.of(3), key: Uint8Array.of(4) };
        up = false;
      }
      const dial = transport.connect({ id: key, dial: { relayId: remote.deviceId } });
      await vi.advanceTimersByTimeAsync(20);
      if (mode !== 'was not offered') expect(ops.includes('relayUdp')).toBe(true);
      expect(ops.includes('connect')).toBe(mode === 'was not offered');
      if (mode === 'comes up' || mode === 'was up for the previous credentials') { up = true; await vi.advanceTimersByTimeAsync(60); }
      else await vi.advanceTimersByTimeAsync(190);
      expect(ops.includes('connect')).toBe(true);
      await vi.advanceTimersByTimeAsync(60);
      await expect(dial).resolves.toBeDefined();
    } finally { await transport?.close(); vi.useRealTimers(); }
  });

it('honors a custom dial timeoutMs budget and reports directAddress updates when a channel switches paths', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native-fast'), remote = generateIdentity('remote-fast');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let mode: 'stall' | 'relay' | 'direct' = 'stall';
  let nextStream = 0;
  const closedIds: number[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 40000 } as T;
      if (command.op === 'connect') return (mode === 'stall' ? 11 : 12) as T;
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'close') { closedIds.push(command.id as number); return true as T; }
      if (command.op === 'poll') {
        if (mode === 'stall') {
          return { packets: [], connections: [{ id: 11, established: false, dead: false, closedByPeer: false, unacked: true,
            remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] } as T;
        }
        return { packets: [], connections: [{ id: 12, established: true, dead: false, closedByPeer: false, unacked: false,
          remoteKey: remote.transportKey, path: mode === 'relay' ? { link: 1 } : { address: '192.168.1.10', port: 41000 },
          events: [], data: [], rttUs: 2000, sent: 1, received: 1, rotations: 0 }] } as T;
      }
      return true as T;
    },
    async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      onIncoming: () => undefined,
    }, undefined, true);
    const fastDial = transport.connect({ id: key, dial: { relayId: remote.deviceId, udp: { address: '192.168.1.20', port: 42000 }, preferUdp: true, timeoutMs: 350 } });
    const rejected = fastDial.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(200);
    expect(closedIds).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(await rejected).toMatchObject({ message: 'NATIVE_CONNECT_TIMEOUT' });
    expect(closedIds).toContain(11);

    mode = 'relay';
    const connected = transport.connect({ id: key, dial: { relayId: remote.deviceId } });
    await vi.advanceTimersByTimeAsync(20);
    const channel = await connected;
    const paths: Array<'direct' | 'relay' | null> = [];
    channel.onPathChange!(path => paths.push(path));
    expect(channel.path!()).toBe('relay');
    expect(channel.directAddress!()).toBeNull();

    mode = 'direct';
    await vi.advanceTimersByTimeAsync(20);
    expect(paths).toEqual(['direct']);
    expect(channel.path!()).toBe('direct');
    expect(channel.directAddress!()).toEqual({ address: '192.168.1.10', port: 41000 });
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it.each(['finish', 'abandon-first', 'abandon-after-end', 'stream-limit', 'undeclared', 'early-budget', 'without-probe-grants'] as const)(
  'opens, ends and gives up session v2 body streams on the native engine: %s', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const ops: Array<{ op: string; stream?: number }> = [], written = new Map<number, Buffer[]>();
  let nextStream = 0, limited = mode === 'stream-limit';
  let inbound: { events: unknown[]; data: Array<{ stream: number; data: string }> } = { events: [{ kind: 'open', stream: 71 }],
    data: [{ stream: 71, data: Buffer.from([0x43, ...Buffer.from(JSON.stringify({ session: ['agent-net-session-v1', 'agent-net-session-v2'] }) + '\n')]).toString('base64url') }] };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push({ op: command.op as string, stream: command.stream as number | undefined });
      let value: unknown;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null,
        features: ['stream-levels', 'stream-retired', ...(mode === 'without-probe-grants' ? [] : ['probe-grants'])] };
      if (command.op === 'poll') {
        value = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
          remoteKey: remote.transportKey, ...inbound, rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
        inbound = { events: [], data: [] };
      }
      if (command.op === 'openStream') {
        if (limited && nextStream === 4) { limited = false; throw new Error('STREAM_LIMIT'); }
        value = ++nextStream;
      }
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        written.set(command.stream as number, [...(written.get(command.stream as number) ?? []), bytes]);
        value = bytes.length;
      }
      if (command.op === 'abandon') value = 0;
      return value as T;
    }, async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, { admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); } });
    await vi.advanceTimersByTimeAsync(100);
    const channel = channels[0], wire = channel.sessionWire!()!;
    expect(channel.sessionBodies).toBe(mode !== 'without-probe-grants');
    const peerBody = (stream: number, key: number, bytes: Buffer = Buffer.alloc(0)) => [{ stream, data: Buffer.concat([Buffer.from([0x33]),
      Buffer.from(Uint32Array.of(key).buffer).reverse(), bytes]).toString('base64url') }];
    if (mode === 'undeclared') {
      inbound = { events: [{ kind: 'open', stream: 72 }], data: peerBody(72, 9, Buffer.from('{}')) };
      await vi.advanceTimersByTimeAsync(20);
      expect(ops.filter(op => op.op === 'close')).toHaveLength(1);
      return;
    }
    if (mode === 'without-probe-grants') {
      expect(wire.openBody!('normal', 1)).toBeNull();
      return;
    }
    channel.declareSessions!(['agent-net-session-v2']);
    if (mode === 'early-budget') {
      for (let round = 0; round < 2; round++) {
        const streams = Array.from({ length: 100 }, (_, index) => 100 + round * 100 + index);
        inbound = { events: [...streams.map(stream => ({ kind: 'open', stream })), ...streams.map(stream => ({ kind: 'finish', stream }))],
          data: streams.flatMap(stream => peerBody(stream, stream)) };
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(ops.filter(op => op.op === 'close')).toEqual([]);
      inbound = { events: [{ kind: 'open', stream: 300 }], data: peerBody(300, 300, Buffer.alloc(16 * 1024 * 1024 - 201 * 64 + 1)) };
      await vi.advanceTimersByTimeAsync(20);
      expect(ops.filter(op => op.op === 'close')).toHaveLength(1);
      return;
    }
    const received: Array<[number, string | null]> = [];
    wire.onData(() => {});
    wire.onBody!((bodyKey, bytes) => { received.push([bodyKey, bytes && Buffer.from(bytes).toString()]); });
    const content = Buffer.alloc(200_000, 0x61);
    const body = wire.openBody!('normal', 0x01020304)!;
    if (mode === 'abandon-first') body.abandon();
    body.write(new Uint8Array(content));
    body.finish();
    if (mode !== 'abandon-first') expect(wire.bufferedAmount).toBeGreaterThanOrEqual(content.length);
    await vi.advanceTimersByTimeAsync(100);
    expect(wire.bufferedAmount).toBe(0);
    const opened = ops.filter(op => op.op === 'openStream').length;
    const stream = [...written].find(([, chunks]) => chunks[0][0] === 0x33)?.[0];
    const ends = () => ops.filter(op => op.op === 'finish' || op.op === 'abandon').map(op => [op.op, op.stream]);
    expect(ops.filter(op => op.op === 'close')).toEqual([]);
    if (mode === 'abandon-first') {
      expect(stream).toBeUndefined();
      expect(ends()).toEqual([]);
      expect(opened).toBe(5);
    } else {
      expect(Buffer.concat(written.get(stream!)!)).toEqual(Buffer.concat([Buffer.from([0x33, 1, 2, 3, 4]), content]));
      expect(ends()).toEqual([['finish', stream]]);
      expect(opened).toBe(mode === 'stream-limit' ? 7 : 6);
    }
    if (mode === 'abandon-after-end') {
      body.abandon();
      await vi.advanceTimersByTimeAsync(100);
      expect(ends()).toEqual([['finish', stream], ['abandon', stream]]);
    }
    inbound = { events: [{ kind: 'open', stream: 72 }], data: [{ stream: 72, data: Buffer.from([0x33, 0, 0]).toString('base64url') },
      { stream: 72, data: Buffer.from([0, 9, 0x7b, 0x7d]).toString('base64url') }] };
    await vi.advanceTimersByTimeAsync(20);
    inbound = { events: [{ kind: 'finish', stream: 72 }], data: [] };
    await vi.advanceTimersByTimeAsync(20);
    expect(received).toEqual([[9, '{}'], [9, null]]);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

it.each([true, false])('reports the relay route, request timeouts and UDP traffic from an engine with relay-udp-health: %s', async (health) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native');
  const ops: string[] = [];
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  let route: unknown = { via: 'udp', rttMs: 37 };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push(command.op as string);
      let value: unknown = null;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 4000,
        features: ['stun', 'relay-udp-v2', ...(health ? ['relay-udp-health'] : [])] };
      if (command.op === 'poll') value = { packets: [], connections: [], relayUdp: (route as { via: string }).via === 'udp',
        ...(health ? { relayRoute: route, udpTraffic: [1_234, 5_678] } : {}) };
      return value as T;
    }, async destroy() {},
  };
  const udpTraffic = new BigUint64Array(2);
  const transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [], onIncoming: () => undefined,
    relayUdpServer: '127.0.0.1:9', udpTraffic,
    relay: { deviceId: local.deviceId, udpCredentials: () => credentials,
      uplink: { kind: 'agent-net', send: () => undefined, onDatagram: () => undefined, close: () => undefined } } });
  try {
    await vi.advanceTimersByTimeAsync(1_100);
    expect(transport.relayRoute()).toEqual({ via: 'udp', rttMs: health ? 37 : null });
    expect(Array.from(udpTraffic, Number)).toEqual(health ? [1_234, 5_678] : [0, 0]);
    transport.relayStalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(ops.includes('relayStalled')).toBe(health);
    route = { via: 'websocket', rttMs: null, udpSuspension: { reason: 'request-timeouts', cooldownMs: 30_000 } };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(transport.relayRoute()).toEqual(health
      ? { via: 'websocket', rttMs: null, udpSuspension: { reason: 'request-timeouts', cooldownMs: 30_000 } }
      : { via: 'websocket', rttMs: null });
    route = { via: 'websocket', rttMs: null, udpSuspension: { reason: 'probe-failed', cooldownMs: 15_000 } };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(transport.relayRoute()).toEqual(health
      ? { via: 'websocket', rttMs: null, udpSuspension: { reason: 'probe-failed', cooldownMs: 15_000 } }
      : { via: 'websocket', rttMs: null });
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('reads a newly direct route without probing the relay or consuming its route change', () => {
  const measure = vi.fn();
  const router = new PathRouter({
    closed: () => false, path: () => 'direct', directAddress: () => null, activeRttMs: () => 18,
    relayAddress: () => 'relay', measure, probe: vi.fn(), setPreferRelay: vi.fn(), writeControl: vi.fn(),
  }, 1000);
  expect(router.pathMetrics('passive').directRttMs).toBe(18);
  expect(measure).not.toHaveBeenCalled();
  router.pathMetrics();
  expect(measure).toHaveBeenCalledExactlyOnceWith('relay');
});

it('reports the active carrier RTT in the passive native peer snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('carrier RTT', local);
  const certificate = issueCertificate(root, {
    networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member',
  });
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [{ certificate, name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [] }],
    delegations: [], send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const measure = vi.fn();
  let nextStream = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      let result: unknown;
      if (command.op === 'identity') result = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null, features: ['path-routing'] };
      if (command.op === 'poll') result = { packets: [], connections: [{ id: 1, established: true,
        dead: false, closedByPeer: false, unacked: false, remoteKey: remote.transportKey, path: { link: 1 },
        events: [], data: [], rttUs: 180_000, sent: 0, received: 0, rotations: 0 }] };
      if (command.op === 'openStream') result = ++nextStream;
      if (command.op === 'write') result = Buffer.from(command.data as string, 'base64url').length;
      if (command.op === 'measure') measure();
      return result as T;
    },
    async destroy() {},
  };
  let socket: AgentNetSocket | undefined, transport: NativeTransport | undefined;
  try {
    socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, identity: local, connect: async () => uplink },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, async createTransport(options) {
        transport = await NativeTransport.create(engine, { ...options,
          webrtcRuntime: { create: () => { throw new Error('Unexpected RTC negotiation'); } },
        }, undefined, true);
        return transport;
      } },
    });
    await vi.advanceTimersByTimeAsync(8);
    const overlay = transport!.webrtcOverlay!;
    const route = vi.spyOn(overlay, 'webrtcRoute');
    const rtt = vi.spyOn(overlay, 'rttMs');
    vi.spyOn(overlay, 'isActive').mockImplementation(() => overlay.webrtcRoute(remote.deviceId) !== null);
    const snapshot = () => socket!.peerSnapshot(remote.deviceId, 'passive');
    expect(snapshot()).toMatchObject({ path: 'relay', rttMs: 180, usesSharedRelay: true });
    route.mockReturnValue('direct');
    rtt.mockReturnValue(24);
    expect(snapshot()).toMatchObject({ path: 'direct', directTransport: 'webrtc', rttMs: 24 });
    route.mockReturnValue('turn');
    rtt.mockReturnValue(67);
    expect(snapshot()).toMatchObject({ path: 'relay', peerRelayVia: 'webrtc', rttMs: 67, usesSharedRelay: false });
    for (const activeRoute of ['direct', 'turn'] as const) {
      route.mockReturnValue(activeRoute);
      rtt.mockReturnValue(null);
      expect(snapshot()?.rttMs).toBeNull();
    }
    route.mockReturnValue(null);
    expect(snapshot()).toMatchObject({ path: 'relay', rttMs: 180, usesSharedRelay: true });
    expect(measure).not.toHaveBeenCalled();
  } finally {
    socket?.close();
    await transport?.close();
    vi.useRealTimers();
  }
});

it('tells the peer how this side reaches the relay, again when that changes, and keeps what the peer says about its own leg', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const written = new Map<number, Buffer[]>();
  let nextStream = 0, relayUp = true;
  let inbound: { events: unknown[]; data: Array<{ stream: number; data: string }> } = { events: [], data: [] };
  const peerLine = (line: unknown, first = false) => ({ stream: 71, data: Buffer.concat([
    first ? Buffer.from([0x43]) : Buffer.alloc(0), Buffer.from(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`)]).toString('base64url') });
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      let value: unknown = true;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 40000,
        features: ['path-routing', 'relay-udp-v2'] };
      if (command.op === 'poll') {
        value = { packets: [], relayUdp: relayUp, connections: [{ id: 5, established: true, dead: false, closedByPeer: false, unacked: false,
          remoteKey: remote.transportKey, path: { link: 1 }, ...inbound, rttUs: 2000, sent: 0, received: 0, rotations: 0 }] };
        inbound = { events: [], data: [] };
      }
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        written.set(command.stream as number, [...(written.get(command.stream as number) ?? []), bytes]);
        value = bytes.length;
      }
      return value as T;
    }, async destroy() {},
  };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, send() {}, onDatagram() {}, close() {} });
  const credentials = { session: Uint8Array.of(1), key: Uint8Array.of(2) };
  const channels: PeerChannel[] = [];
  const transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
    relayIdOf: () => remote.deviceId, onIncoming: (channel) => { channels.push(channel); },
    relay: { deviceId: local.deviceId, uplink: uplink as never, udpCredentials: () => credentials as never }, relayUdpServer: 'relay.example.test:3478' },
  undefined, true);
  const sentRelayLegs = () => {
    const control = [...written].find(([, chunks]) => chunks[0]?.[0] === 0x43)?.[1] ?? [];
    return Buffer.concat(control).subarray(1).toString().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => 'relayVia' in line);
  };
  try {
    await vi.advanceTimersByTimeAsync(1_100);
    const channel = channels[0]!;
    expect(transport.relayRoute()?.via).toBe('udp');
    expect(sentRelayLegs()).toEqual([{ relayVia: 'udp' }]);
    expect(channel.pathMetrics!().peerRelayVia).toBeNull();

    inbound = { events: [{ kind: 'open', stream: 71 }], data: [peerLine({ candidates: [] }, true), peerLine({ relayVia: 'websocket' })] };
    await vi.advanceTimersByTimeAsync(20);
    expect(channel.pathMetrics!().peerRelayVia).toBe('websocket');
    inbound = { events: [], data: [peerLine({ relayVia: 'carrier-pigeon' })] };
    await vi.advanceTimersByTimeAsync(20);
    expect(channel.pathMetrics!().peerRelayVia).toBe('websocket');

    relayUp = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(transport.relayRoute()?.via).toBe('websocket');
    expect(sentRelayLegs()).toEqual([{ relayVia: 'udp' }, { relayVia: 'websocket' }]);
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('tells the socket whenever the engine takes queued bytes, also from a connection below the low watermark', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      let value: unknown = null;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: null };
      if (command.op === 'poll') value = { packets: [], connections: [{ id: 1, established: true, dead: false, closedByPeer: false,
        unacked: false, remoteKey: remote.transportKey, events: [], data: [], rttUs: 0, sent: 0, received: 0, rotations: 0 }] };
      if (command.op === 'openStream') value = ++nextStream;
      if (command.op === 'write') value = Buffer.from(command.data as string, 'base64url').length;
      return value as T;
    }, async destroy() {},
  };
  const channels: PeerChannel[] = [];
  const transport = await NativeTransport.create(engine, { admit: () => true,
    admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
    onIncoming: channel => { channels.push(channel); } });
  try {
    await vi.advanceTimersByTimeAsync(500);
    expect(channels).toHaveLength(1);
    const drained = vi.fn();
    channels[0].onDrain!(drained);
    channels[0].send(new Uint8Array(100_000));
    await vi.advanceTimersByTimeAsync(100);
    expect(channels[0].bufferedAmount).toBe(0);
    expect(drained).toHaveBeenCalled();
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('hands the engine the STUN and relay UDP addresses resolveUdpServer gives, without waiting for them, and the new one after a network change', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native');
  const commands: Record<string, unknown>[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      commands.push(command);
      let value: unknown = null;
      if (command.op === 'identity') value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 4000, features: ['stun', 'relay-udp-v2'] };
      if (command.op === 'poll') value = { packets: [], connections: [], relayUdp: false };
      return value as T;
    }, async destroy() {},
  };
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  let answer = '203.0.113.9', answered!: () => void;
  const firstAnswer = new Promise<void>(resolve => { answered = resolve; });
  const transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [], onIncoming: () => undefined,
    relayUdpServer: 'relay.example:3478', stunServers: ['relay.example:3478'],
    resolveUdpServer: async (server) => { await firstAnswer; return server.replace('relay.example', answer); },
    relay: { deviceId: local.deviceId, udpCredentials: () => credentials,
      uplink: { kind: 'agent-net', send: () => undefined, onDatagram: () => undefined, close: () => undefined } } });
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.filter(c => c.op === 'stun' || c.op === 'relayUdp')).toEqual([]);
    answered();
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.filter(c => c.op === 'stun').at(-1)).toMatchObject({ servers: ['203.0.113.9:3478'] });
    expect(commands.filter(c => c.op === 'relayUdp').at(-1)).toMatchObject({ server: '203.0.113.9:3478' });
    answer = '198.51.100.7';
    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.filter(c => c.op === 'stun').at(-1)).toMatchObject({ servers: ['198.51.100.7:3478'] });
    expect(commands.filter(c => c.op === 'relayUdp').at(-1)).toMatchObject({ server: '198.51.100.7:3478' });
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('keeps a healthy relay UDP IP sticky across 5-minute DNS round-robin and rotates after suspension while forwarding peer on relayStalled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-sticky');
  const commands: Record<string, unknown>[] = [];
  let relayUp = true;
  let relayRoute: { via: string; rttMs: number | null; udpSuspension?: { reason: string; cooldownMs: number } } = { via: 'udp', rttMs: 25 };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      commands.push(command);
      let value: unknown = null;
      if (command.op === 'identity') {
        value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 4000, features: ['stun', 'relay-udp-v2', 'relay-udp-health'] };
      }
      if (command.op === 'poll') value = { packets: [], connections: [], relayUdp: relayUp, relayRoute };
      return value as T;
    }, async destroy() {},
  };
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  let candidates = ['43.133.149.152:3479', '129.226.153.55:3479'];
  const transport = await NativeTransport.create(engine, {
    admit: () => true,
    admittedPeers: () => [],
    onIncoming: () => undefined,
    relayUdpServer: 'agent-net-stun.example:3479',
    stunServers: ['agent-net-stun.example:3479'],
    resolveUdpServerCandidates: async () => candidates,
    relay: {
      deviceId: local.deviceId,
      udpCredentials: () => credentials,
      uplink: { kind: 'agent-net', send: () => undefined, onDatagram: () => undefined, close: () => undefined },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.filter(c => c.op === 'relayUdp')).toHaveLength(1);
    expect(commands.filter(c => c.op === 'relayUdp').at(-1)).toMatchObject({ server: '43.133.149.152:3479' });

    candidates = ['129.226.153.55:3479', '43.133.149.152:3479'];
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(commands.filter(c => c.op === 'relayUdp')).toHaveLength(1);

    transport.relayStalled('peer-home-mini');
    await vi.advanceTimersByTimeAsync(100);
    expect(commands.filter(c => c.op === 'relayStalled').at(-1)).toEqual({ op: 'relayStalled', peer: 'peer-home-mini' });

    relayUp = false;
    relayRoute = { via: 'websocket', rttMs: null, udpSuspension: { reason: 'request-timeouts', cooldownMs: 30_000 } };
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 200);
    expect(commands.filter(c => c.op === 'relayUdp')).toHaveLength(2);
    expect(commands.filter(c => c.op === 'relayUdp').at(-1)).toMatchObject({ server: '129.226.153.55:3479' });
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('falls back to the original server name without looping when only resolveUdpServerCandidates fails or returns empty', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-empty-candidates');
  const commands: Record<string, unknown>[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      commands.push(command);
      let value: unknown = null;
      if (command.op === 'identity') {
        value = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 4000, features: ['stun', 'relay-udp-v2'] };
      }
      if (command.op === 'poll') value = { packets: [], connections: [], relayUdp: false };
      return value as T;
    }, async destroy() {},
  };
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  let calls = 0;
  const transport = await NativeTransport.create(engine, {
    admit: () => true,
    admittedPeers: () => [],
    onIncoming: () => undefined,
    relayUdpServer: 'relay-empty.example:3479',
    stunServers: ['relay-empty.example:3479'],
    resolveUdpServerCandidates: async () => {
      calls += 1;
      if (calls === 1) return [];
      throw new Error('DNS_FAILED');
    },
    relay: {
      deviceId: local.deviceId,
      udpCredentials: () => credentials,
      uplink: { kind: 'agent-net', send: () => undefined, onDatagram: () => undefined, close: () => undefined },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(commands.filter(c => c.op === 'relayUdp').at(-1)).toMatchObject({ server: 'relay-empty.example:3479' });
    expect(commands.filter(c => c.op === 'stun').at(-1)).toMatchObject({ servers: ['relay-empty.example:3479'] });
  } finally { await transport.close(); vi.useRealTimers(); }
});

it('syncs dial port, re-announces candidates, and notifies onLocalPortChanged once per udpRebind generation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native-rebind'), remote = generateIdentity('remote-rebind');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let udpPort = 40000;
  let mapped: Array<{ address: string; port: number }> = [{ address: '203.0.113.1', port: 40000 }];
  let udpRebind: { gen: number; port: number; reason: string } | null = null;
  const writes: string[] = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort, features: ['stun', 'path-routing', 'udp-rebind'] } as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        writes.push(bytes.toString('utf8'));
        return bytes.length as T;
      }
      if (command.op === 'poll') {
        return {
          packets: [],
          mapped,
          udpPort,
          udpRebind,
          connections: [{
            id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
            remoteKey: remote.transportKey, path: { link: 1 }, events: [], data: [],
            rttUs: 20_000, sent: 1, received: 1, rotations: 0,
          }],
        } as T;
      }
      return true as T;
    },
    async destroy() {},
  };
  const portChanges: Array<{ port: number; reason: string }> = [];
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      onIncoming: () => undefined,
      onLocalPortChanged: (port, reason) => { portChanges.push({ port, reason }); },
    }, ['192.168.1.5'], true);
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.dial.udp?.port).toBe(40000);
    expect(transport.candidates()).toEqual([
      { address: '203.0.113.1', port: 40000 },
      { address: '192.168.1.5', port: 40000 },
    ]);

    udpPort = 41001;
    mapped = [];
    udpRebind = { gen: 1, port: 41001, reason: 'udp-blackhole' };
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.dial.udp?.port).toBe(41001);
    expect(transport.candidates()).toEqual([{ address: '192.168.1.5', port: 41001 }]);
    expect(portChanges).toEqual([{ port: 41001, reason: 'udp-blackhole' }]);
    expect(writes.some(w => w.includes('"192.168.1.5"') && w.includes('41001'))).toBe(true);

    mapped = [{ address: '203.0.113.1', port: 51001 }];
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toEqual([
      { address: '203.0.113.1', port: 51001 },
      { address: '192.168.1.5', port: 41001 },
    ]);
    expect(portChanges).toEqual([{ port: 41001, reason: 'udp-blackhole' }]);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('clears stale NAT-PMP mapping and refreshes portMapper with the rebound port on migrate and auto-rebind', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native-portmap-rebind'), remote = generateIdentity('remote-portmap-rebind');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let udpPort = 40000;
  let mapped: Array<{ address: string; port: number }> = [{ address: '203.0.113.1', port: 40000 }];
  let stunObservations: Array<{ address: string; port: number }> = [
    { address: '203.0.113.1', port: 40000 },
    { address: '203.0.113.1', port: 40000 },
  ];
  let udpRebind: { gen: number; port: number; reason: string } | null = null;
  let nextMigrateRebound = true;
  let nextMigratePort = 41001;
  let pushMapping!: (entry: { address: string; port: number; lifetimeSec: number; protocol: 'nat-pmp' | 'upnp' } | null) => void;
  const refreshed: number[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return { deviceId: local.deviceId, transportKey: local.transportKey, udpPort, features: ['stun', 'path-routing', 'udp-rebind'] } as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'migrate') {
        if (nextMigrateRebound) {
          udpPort = nextMigratePort;
          mapped = [];
          stunObservations = [];
          udpRebind = { gen: (udpRebind?.gen ?? 0) + 1, port: udpPort, reason: 'network-changed' };
        }
        return { udpPort, rebound: nextMigrateRebound } as T;
      }
      if (command.op === 'poll') {
        return {
          packets: [],
          mapped,
          stunObservations,
          udpPort,
          udpRebind,
          connections: [{
            id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
            remoteKey: remote.transportKey, path: { link: 1 }, events: [], data: [],
            rttUs: 20_000, sent: 1, received: 1, rotations: 0,
          }],
        } as T;
      }
      return true as T;
    },
    async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      onIncoming: () => undefined,
      onLog: (level, message) => logs.push({ level, message }),
      createPortMap: (onMapped) => {
        pushMapping = onMapped;
        return {
          refresh(port) { refreshed.push(port); },
          current() { return null; },
          async close() {},
        };
      },
    }, ['192.168.68.59'], true);
    pushMapping({ address: '203.0.113.1', port: 40000, lifetimeSec: 3600, protocol: 'nat-pmp' });
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshed).toEqual([40000]);
    expect(transport.diagnostics()).toEqual({
      natMapping: 'cone',
      portPreserving: true,
      stunResponses: 2,
      portMapped: 'nat-pmp',
      localCandidates: 1,
      publicCandidates: 1,
    });

    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshed).toEqual([40000, 41001]);
    expect(transport.candidates()).toEqual([{ address: '192.168.68.59', port: 41001 }]);
    expect(transport.diagnostics().portMapped).toBeNull();

    pushMapping({ address: '203.0.113.1', port: 41001, lifetimeSec: 3600, protocol: 'nat-pmp' });
    mapped = [{ address: '203.0.113.1', port: 41001 }];
    stunObservations = [{ address: '203.0.113.1', port: 41001 }, { address: '203.0.113.1', port: 41001 }];
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toEqual([
      { address: '203.0.113.1', port: 41001 },
      { address: '192.168.68.59', port: 41001 },
    ]);
    expect(transport.diagnostics()).toEqual({
      natMapping: 'cone',
      portPreserving: true,
      stunResponses: 2,
      portMapped: 'nat-pmp',
      localCandidates: 1,
      publicCandidates: 1,
    });

    nextMigrateRebound = false;
    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshed).toEqual([40000, 41001, 41001]);

    udpPort = 42002;
    mapped = [];
    stunObservations = [];
    udpRebind = { gen: 2, port: 42002, reason: 'udp-blackhole' };
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshed).toEqual([40000, 41001, 41001, 42002]);
    expect(transport.candidates()).toEqual([{ address: '192.168.68.59', port: 42002 }]);
    expect(logs.every((l) => !/\d+\.\d+\.\d+\.\d+/.test(l.message))).toBe(true);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('pairs bounded usable IPv6 candidates with udpPortV6 in priority order and emits sanitized stay-on-relay diagnostics', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-v6-diag'), remote = generateIdentity('remote-v6-diag');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let udpPort = 40000;
  let udpPortV6: number | null = 40006;
  let udpRebind: { gen: number; port: number; portV6: number | null; reason: string } | null = null;
  let mapped = [{ address: '203.0.113.1', port: 40000 }];
  const initialAddresses = [
    '192.168.68.59', 'fe80::1', '::1', '2400:cb00:2048:1::1', '2400:cb00:2048:1::2',
    '2400:cb00:2048:1::3', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::2',
  ];
  const readAddresses = vi.fn().mockResolvedValue(initialAddresses);
  const writes: string[] = [];
  const migrate = vi.fn();
  let incomingData: Array<{ stream: number; data: string }> = [];
  let openedControl = false;
  const logs: Array<{ level: string; message: string }> = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return {
          deviceId: local.deviceId, transportKey: local.transportKey, udpPort, udpPortV6,
          features: ['stun', 'path-routing', 'udp-rebind', 'ipv6-udp'],
        } as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'migrate') migrate();
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        writes.push(bytes.toString());
        return bytes.length as T;
      }
      if (command.op === 'poll') {
        const events = !openedControl ? [{ kind: 'open', stream: 99 }] : [];
        openedControl = true;
        const data = incomingData;
        incomingData = [];
        return {
          packets: [],
          mapped,
          udpPort,
          udpPortV6,
          udpRebind,
          connections: [{
            id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
            remoteKey: remote.transportKey, path: { link: 1 }, events, data,
            rttUs: 45_000, sent: 1, received: 1, rotations: 0,
          }],
        } as T;
      }
      return true as T;
    },
    async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: '10e28030-5ffb-4cd2-8262-3b225e93ecaa' }],
      relayIdOf: () => '10e28030-5ffb-4cd2-8262-3b225e93ecaa',
      onIncoming: () => undefined,
      onLog: (level, message) => logs.push({ level, message }),
    }, readAddresses, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.candidates()).toEqual([
      { address: 'fd7a:115c:a1e0::1', port: 40006 },
      { address: 'fd7a:115c:a1e0::2', port: 40006 },
      { address: '203.0.113.1', port: 40000 },
      { address: '2400:cb00:2048:1::1', port: 40006 },
      { address: '2400:cb00:2048:1::2', port: 40006 },
      { address: '2400:cb00:2048:1::3', port: 40006 },
      { address: '192.168.68.59', port: 40000 },
    ]);

    await vi.advanceTimersByTimeAsync(21_000);
    const noCandLogs = logs.filter((l) => l.message.includes('staying on relay'));
    expect(noCandLogs).toHaveLength(1);
    expect(noCandLogs[0].message).toContain('peer 10e28030 staying on relay');
    expect(noCandLogs[0].message).toContain('reason=no-peer-candidates');
    expect(noCandLogs[0].message).toContain('peerCandidates=public:0,local:0');

    const controlLine = Buffer.concat([
      Buffer.from([0x43]),
      Buffer.from(`${JSON.stringify({ candidates: [{ address: '198.51.100.9', port: 50000 }, { address: '10.0.0.2', port: 50000 }] })}\n`),
    ]).toString('base64url');
    incomingData = [{ stream: 99, data: controlLine }];
    await vi.advanceTimersByTimeAsync(21_000);
    const unanswered = logs.filter((l) => l.message.includes('reason=probes-unanswered'));
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0].message).toContain('peerCandidates=public:1,local:1');
    expect(logs.every((l) => !/\d+\.\d+\.\d+\.\d+/.test(l.message) && !/2400:|fd7a:/.test(l.message))).toBe(true);

    udpPort = 41001;
    udpPortV6 = 41006;
    udpRebind = { gen: 1, port: 41001, portV6: 41006, reason: 'network-changed' };
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toContainEqual({ address: '2400:cb00:2048:1::1', port: 41006 });
    expect(transport.candidates()).toContainEqual({ address: '192.168.68.59', port: 41001 });
    expect(transport.candidates()).toContainEqual({ address: 'fd7a:115c:a1e0::1', port: 41006 });
    expect(transport.candidates()).toContainEqual({ address: 'fd7a:115c:a1e0::2', port: 41006 });

    let finishStaleRead!: (addresses: string[]) => void;
    readAddresses.mockReturnValueOnce(new Promise<string[]>((resolve) => { finishStaleRead = resolve; }));
    transport.refreshLocalCandidates();
    readAddresses.mockResolvedValueOnce(['fd7a:115c:a1e0::3']);
    transport.refreshLocalCandidates();
    await vi.advanceTimersByTimeAsync(120);
    finishStaleRead(initialAddresses);
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toContainEqual({ address: 'fd7a:115c:a1e0::3', port: 41006 });
    expect(transport.candidates()).not.toContainEqual({ address: 'fd7a:115c:a1e0::1', port: 41006 });
    expect(writes.join('')).toContain('{"address":"fd7a:115c:a1e0::3","port":41006}');

    mapped = [];
    readAddresses.mockResolvedValueOnce([]);
    transport.refreshLocalCandidates();
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toEqual([]);
    expect(writes.join('')).toContain('{"candidates":[]}');
    expect(migrate).not.toHaveBeenCalled();
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('revokes queued remote-terminal frames inside encrypted AgentNetSocket + NativeTransport before native engine submission across toggle OFF->ON', async () => {
  const host = generateIdentity('z-host');
  const phone = generateIdentity('a-phone');
  const { root, bootstrap } = createPrivateNetwork('remote terminal guard', host);
  const phoneCert = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity: phone,
    role: 'member',
  });
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [
      { certificate: phoneCert, name: 'Phone', online: true, remoteControlEnabled: true, capabilities: [] },
    ],
    delegations: [],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });

  const submittedStreamChunks: Uint8Array[] = [];
  let holdNativeWriteGate = false;
  let releaseGate: () => void = () => {};
  let gateEntered: (() => void) | null = null;
  const gateEnteredPromise = new Promise<void>((resolve) => { gateEntered = resolve; });
  let nextStream = 0;
  let dataStreamId = -1;

  const linkOpenEnv: Envelope = {
    v: PROTOCOL_VERSION,
    kind: 'link-open',
    id: 'open-1',
    dst: host.deviceId,
    payload: {
      controllerName: 'Phone',
      protocolVersion: 1,
      appVersion: '1.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    },
  };
  const openBytes = Buffer.from(JSON.stringify(linkOpenEnv), 'utf8');
  const openPrefix = Buffer.alloc(4);
  openPrefix.writeUInt32BE(openBytes.length, 0);
  const inboundPayload = Buffer.concat([Buffer.from([0x44]), openPrefix, openBytes]);
  let inboundPending: Uint8Array | null = inboundPayload;
  let inboundArmed = false;

  const buildPoll = () => {
    const arrived = inboundArmed && inboundPending ? inboundPending : null;
    if (arrived) inboundPending = null;
    return {
      value: {
        packets: [],
        connections: [{
          id: 1,
          established: true,
          dead: false,
          closedByPeer: false,
          unacked: false,
          remoteKey: phone.transportKey,
          path: { link: 0 },
          events: arrived ? [{ kind: 'open', stream: 71 }] : [],
          data: arrived ? [{ stream: 71, len: arrived.length }] : [],
          rttUs: 0,
          sent: 0,
          received: 0,
          rotations: 0,
        }],
      },
      payload: arrived ? [arrived] : [],
    };
  };

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return {
          deviceId: host.deviceId,
          transportKey: host.transportKey,
          udpPort: null,
          features: ['binary-io'],
        } as T;
      }
      if (command.op === 'openStream') {
        const id = ++nextStream;
        if ((!command.priority || command.priority === 'normal') && dataStreamId === -1) dataStreamId = id;
        return id as T;
      }
      if (command.op === 'dial') {
        return 1 as T;
      }
      return undefined as T;
    },
    async io(input: Uint8Array) {
      const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
        writes?: Array<[number, number, number]>;
        poll?: boolean;
      };
      const inputPayload = input.subarray(4 + headerLen);
      const writes = decoded.writes ?? [];
      if (writes.length > 0 && holdNativeWriteGate) {
        gateEntered?.();
        gateEntered = null;
        await new Promise<void>((resolve) => { releaseGate = resolve; });
      }
      let offset = 0;
      const written: number[] = [];
      for (const [, streamId, len] of writes) {
        const slice = inputPayload.subarray(offset, offset + len);
        offset += len;
        if (streamId === dataStreamId) submittedStreamChunks.push(slice.slice());
        written.push(len);
      }
      const poll = decoded.poll ? buildPoll() : null;
      return encodeNativeIo(
        { ok: true, value: { written, poll: poll?.value ?? null } },
        poll?.payload ?? [],
      );
    },
    kick() {},
    async destroy() {},
  };

  let transport!: NativeTransport;
  let socket!: AgentNetSocket;

  const client = new DeviceLinkClient({
    getWsUrl: () => 'wss://agent-net.local',
    getToken: async () => 'agent-net-local-node',
    getHello: () => ({
      deviceId: host.deviceId,
      deviceName: 'Host',
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    }),
    createWebSocket: async () => {
      socket = await AgentNetSocket.openWithBindings({
        userId: bootstrap.ownerCertificate.subject,
        client: {
          base: 'https://relay.example.test',
          rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate,
          identity: host,
          connect: async () => uplink,
        },
        bindings: {
          verifyCertificate,
          createTransport: async (options) => {
            transport = await NativeTransport.create(engine, options, [], true);
            return transport;
          },
        },
      });
      return socket;
    },
  });

  try {
    const linkOpenReceived = new Promise<void>((resolve) => {
      client.onFrame((env) => {
        if (env.kind === 'link-open' && env.id === 'open-1') {
          client.sendLinkAccept(phone.deviceId, 'open-1', {
            appVersion: '1.0.0',
            allowlistHash: 'hash',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          });
          resolve();
        }
      });
    });

    client.start();
    await vi.waitFor(() => {
      expect(client.getStatus()).toBe('online');
    });

    inboundArmed = true;
    transport.wake();
    await linkOpenReceived;

    await vi.waitFor(() => {
      expect(submittedStreamChunks.length).toBeGreaterThan(0);
      expect(socket.bufferedAmount).toBe(0);
    });
    submittedStreamChunks.length = 0;

    holdNativeWriteGate = true;
    client.sendPush(phone.deviceId, 'device-link:test-barrier', { marker: 'barrier' });
    await gateEnteredPromise;

    const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
    let terminalEnabled = true;
    const capturedEpoch = Atomics.load(wireEpoch, 0);
    const disabledPayload = {
      ok: false as const,
      error: {
        code: 'IPC_ERROR' as const,
        message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
      },
    };
    const terminalGuard = {
      isAuthorized: () => terminalEnabled && Atomics.load(wireEpoch, 0) === capturedEpoch,
      revokedPayload: disabledPayload,
      wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: capturedEpoch }],
    };

    client.sendInvokeResult(
      phone.deviceId,
      'req-read-1',
      { ok: true, result: { chunks: [{ seq: 1, data: 'SECRET_BEFORE_REVOKE' }], cursor: 1 } },
      terminalGuard,
    );
    client.sendPush(
      phone.deviceId,
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term-1', generation: 'g1', event: { type: 'data', seq: 2, chunk: 'STREAM_SECRET_BEFORE_REVOKE' } },
      undefined,
      {
        isAuthorized: terminalGuard.isAuthorized,
        wireEpochs: terminalGuard.wireEpochs,
      },
    );
    client.sendInvokeResult(
      phone.deviceId,
      'req-write-1',
      { ok: true, result: { acceptedBytes: 4 } },
    );
    client.sendPush(
      phone.deviceId,
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term-1', generation: 'g1', event: { type: 'closed', reason: 'disabled' } },
    );

    expect(socket.bufferedAmount).toBeGreaterThan(0);
    expect(submittedStreamChunks).toHaveLength(0);

    terminalEnabled = false;
    Atomics.add(wireEpoch, 0, 1);
    client.scrubUnauthorizedPending();
    terminalEnabled = true;

    holdNativeWriteGate = false;
    releaseGate();
    await vi.waitFor(() => {
      expect(socket.bufferedAmount).toBe(0);
    });

    const rawStream = Buffer.concat(submittedStreamChunks);
    const submittedEnvelopes: Envelope[] = [];
    let pos = 0;
    while (pos + 4 <= rawStream.length) {
      const len = rawStream.readUInt32BE(pos);
      pos += 4;
      const body = rawStream.subarray(pos, pos + len).toString('utf8');
      pos += len;
      submittedEnvelopes.push(JSON.parse(body) as Envelope);
    }

    const allSubmittedText = JSON.stringify(submittedEnvelopes);
    expect(allSubmittedText).not.toContain('SECRET_BEFORE_REVOKE');
    expect(allSubmittedText).not.toContain('STREAM_SECRET_BEFORE_REVOKE');

    const decodedPayloads = submittedEnvelopes
      .map((env) => {
        const parsed = parseTransportPayload(env.payload);
        return {
          kind: env.kind,
          id: env.id,
          seq: parsed?.meta.seq ?? null,
          body: parsed ? JSON.parse(parsed.data) : env.payload,
        };
      });

    const readReplies = decodedPayloads.filter((m) => m.kind === 'invoke-result' && m.id === 'req-read-1');
    expect(readReplies.length).toBeGreaterThanOrEqual(1);
    for (const reply of readReplies) {
      expect(reply.body).toEqual(disabledPayload);
    }

    const skipFrames = decodedPayloads.filter((m) => isTransportSkipPayload(m.body));
    expect(skipFrames.length).toBeGreaterThanOrEqual(1);

    expect(decodedPayloads).toContainEqual(
      expect.objectContaining({
        kind: 'invoke-result',
        id: 'req-write-1',
        body: { ok: true, result: { acceptedBytes: 4 } },
      }),
    );
    expect(decodedPayloads).toContainEqual(
      expect.objectContaining({
        kind: 'push',
        body: expect.objectContaining({
          channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL,
          payload: expect.objectContaining({
            event: { type: 'closed', reason: 'disabled' },
          }),
        }),
      }),
    );
  } finally {
    client.stop();
    socket.close();
  }
});

it('resets stream and recovers cleanly without submitting suffix when revocation happens after an engine short write', async () => {
  const host = generateIdentity('z-host-short');
  const phone = generateIdentity('a-phone-short');
  const { root, bootstrap } = createPrivateNetwork('user-short', host);
  const phoneCert = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity: phone,
    role: 'member',
  });
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [
      { certificate: phoneCert, name: 'Phone', online: true, remoteControlEnabled: true, capabilities: [] },
    ],
    delegations: [],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });

  const chunksByConn = new Map<number, Uint8Array[]>();
  const dataStreamByConn = new Map<number, number>();
  const closedConns = new Set<number>();
  const abandonedStreams: Array<{ connId: number; stream: number }> = [];
  let nextStream = 0;
  let nextConnId = 1;
  const activeConns = new Set<number>([1]);
  let revokeTriggered = false;
  let recoveredConnId: number | null = null;

  let armShortWrite = false;
  let shortWriteDone: (() => void) | null = null;
  const shortWriteDonePromise = new Promise<void>((resolve) => { shortWriteDone = resolve; });
  let pauseAfterShortWrite = false;
  let releaseAfterRevoke: () => void = () => {};

  const linkOpenEnv: Envelope = {
    v: PROTOCOL_VERSION,
    kind: 'link-open',
    id: 'open-short-1',
    dst: host.deviceId,
    payload: {
      controllerName: 'Phone',
      protocolVersion: 1,
      appVersion: '1.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    },
  };
  const openBytes = Buffer.from(JSON.stringify(linkOpenEnv), 'utf8');
  const openPrefix = Buffer.alloc(4);
  openPrefix.writeUInt32BE(openBytes.length, 0);
  let inboundPending: Uint8Array | null = Buffer.concat([Buffer.from([0x44]), openPrefix, openBytes]);
  let inboundArmed = false;
  const legacyControlLine = Buffer.concat([Buffer.from([0x43]), Buffer.from(`${JSON.stringify({ candidates: [] })}\n`, 'utf8')]);

  const buildPoll = () => {
    const arrived = inboundArmed && inboundPending ? inboundPending : null;
    if (arrived) inboundPending = null;
    const connections = [...activeConns]
      .filter((id) => !closedConns.has(id))
      .map((id) => ({
        id,
        established: true,
        dead: false,
        closedByPeer: false,
        unacked: false,
        remoteKey: phone.transportKey,
        path: { link: 0 },
        events: id === 1 && arrived ? [{ kind: 'open', stream: 70 }, { kind: 'open', stream: 71 }] : [],
        data: id === 1 && arrived ? [{ stream: 70, len: legacyControlLine.length }, { stream: 71, len: arrived.length }] : [],
        rttUs: 0,
        sent: 0,
        received: 0,
        rotations: 0,
      }));
    return {
      value: { packets: [], connections },
      payload: arrived ? [legacyControlLine, arrived] : [],
    };
  };

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return {
          deviceId: host.deviceId,
          transportKey: host.transportKey,
          udpPort: null,
          features: ['binary-io'],
        } as T;
      }
      if (command.op === 'openStream') {
        const id = ++nextStream;
        const connId = command.id as number;
        if ((!command.priority || command.priority === 'normal') && !dataStreamByConn.has(connId)) {
          dataStreamByConn.set(connId, id);
        }
        return id as T;
      }
      if (command.op === 'connect') {
        const id = ++nextConnId;
        activeConns.add(id);
        if (revokeTriggered && recoveredConnId === null) recoveredConnId = id;
        return id as T;
      }
      if (command.op === 'abandon') {
        abandonedStreams.push({ connId: command.id as number, stream: command.stream as number });
        return undefined as T;
      }
      if (command.op === 'close') {
        closedConns.add(command.id as number);
        return undefined as T;
      }
      return undefined as T;
    },
    async io(input: Uint8Array) {
      if (pauseAfterShortWrite) {
        await new Promise<void>((resolve) => { releaseAfterRevoke = resolve; });
      }
      const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
        writes?: Array<[number, number, number]>;
        poll?: boolean;
      };
      const inputPayload = input.subarray(4 + headerLen);
      const writes = decoded.writes ?? [];
      let offset = 0;
      const written: number[] = [];
      for (const [connId, streamId, len] of writes) {
        const slice = inputPayload.subarray(offset, offset + len);
        offset += len;
        const isDataStream = dataStreamByConn.get(connId) === streamId;
        if (armShortWrite && connId === 1 && isDataStream && len > 40) {
          const partial = slice.subarray(0, 40).slice();
          const list = chunksByConn.get(connId) ?? [];
          list.push(partial);
          chunksByConn.set(connId, list);
          written.push(40);
          armShortWrite = false;
          pauseAfterShortWrite = true;
          shortWriteDone?.();
          shortWriteDone = null;
          while (written.length < writes.length) written.push(0);
          break;
        }
        if (isDataStream) {
          const list = chunksByConn.get(connId) ?? [];
          list.push(slice.slice());
          chunksByConn.set(connId, list);
        }
        written.push(len);
      }
      const poll = decoded.poll ? buildPoll() : null;
      return encodeNativeIo(
        { ok: true, value: { written, poll: poll?.value ?? null } },
        poll?.payload ?? [],
      );
    },
    kick() {},
    async destroy() {},
  };

  let transport!: NativeTransport;
  let socket!: AgentNetSocket;

  const client = new DeviceLinkClient({
    getWsUrl: () => 'wss://agent-net.local',
    getToken: async () => 'agent-net-local-node',
    getHello: () => ({
      deviceId: host.deviceId,
      deviceName: 'Host',
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    }),
    createWebSocket: async () => {
      socket = await AgentNetSocket.openWithBindings({
        userId: bootstrap.ownerCertificate.subject,
        client: {
          base: 'https://relay.example.test',
          rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate,
          identity: host,
          connect: async () => uplink,
        },
        bindings: {
          verifyCertificate,
          createTransport: async (options) => {
            transport = await NativeTransport.create(engine, options, [], true);
            return transport;
          },
        },
      });
      return socket;
    },
  });

  try {
    const linkOpenReceived = new Promise<void>((resolve) => {
      client.onFrame((env) => {
        if (env.kind === 'link-open' && env.id === 'open-short-1') {
          client.sendLinkAccept(phone.deviceId, 'open-short-1', {
            appVersion: '1.0.0',
            allowlistHash: 'hash',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          });
          resolve();
        }
      });
    });

    client.start();
    await vi.waitFor(() => {
      expect(client.getStatus()).toBe('online');
    });

    inboundArmed = true;
    transport.wake();
    await linkOpenReceived;

    await vi.waitFor(() => {
      expect((chunksByConn.get(1) ?? []).length).toBeGreaterThan(0);
      expect(socket.bufferedAmount).toBe(0);
    });
    chunksByConn.set(1, []);

    const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
    const capturedEpoch = Atomics.load(wireEpoch, 0);
    let terminalEnabled = true;
    const disabledPayload = {
      ok: false as const,
      error: {
        code: 'IPC_ERROR' as const,
        message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
      },
    };
    const terminalGuard = {
      isAuthorized: () => terminalEnabled && Atomics.load(wireEpoch, 0) === capturedEpoch,
      revokedPayload: disabledPayload,
      wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: capturedEpoch }],
    };

    armShortWrite = true;
    const secretPayload = `SHORT_PREFIX_${'X'.repeat(512)}_SHORT_SUFFIX_MUST_NEVER_SUBMIT`;
    client.sendInvokeResult(
      phone.deviceId,
      'req-read-short',
      { ok: true, result: { chunks: [{ seq: 1, data: secretPayload }], cursor: 1 } },
      terminalGuard,
    );
    client.sendPush(
      phone.deviceId,
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term-s', generation: 'g1', event: { type: 'data', seq: 2, chunk: 'TRAILING_PUSH_SECRET' } },
      undefined,
      { isAuthorized: terminalGuard.isAuthorized, wireEpochs: terminalGuard.wireEpochs },
    );
    client.sendInvokeResult(
      phone.deviceId,
      'req-write-short',
      { ok: true, result: { acceptedBytes: 7 } },
    );
    client.sendPush(
      phone.deviceId,
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term-s', generation: 'g1', event: { type: 'closed', reason: 'disabled' } },
    );

    await shortWriteDonePromise;

    const conn1BeforeRevoke = Buffer.concat(chunksByConn.get(1) ?? []);
    expect(conn1BeforeRevoke.length).toBe(40);
    expect(conn1BeforeRevoke.toString('utf8')).not.toContain('SHORT_SUFFIX_MUST_NEVER_SUBMIT');

    revokeTriggered = true;
    terminalEnabled = false;
    Atomics.add(wireEpoch, 0, 1);
    client.scrubUnauthorizedPending();
    terminalEnabled = true;

    pauseAfterShortWrite = false;
    releaseAfterRevoke();

    await vi.waitFor(() => {
      expect(closedConns.has(1)).toBe(true);
      expect(recoveredConnId).not.toBeNull();
      expect((chunksByConn.get(recoveredConnId!) ?? []).length).toBeGreaterThan(0);
      expect(socket.bufferedAmount).toBe(0);
    });

    const conn1Total = Buffer.concat(chunksByConn.get(1) ?? []);
    expect(conn1Total.length).toBe(40);
    expect(abandonedStreams.some((entry) => entry.connId === 1)).toBe(true);

    const allBytesUtf8 = [...chunksByConn.values()]
      .flat()
      .map((b) => Buffer.from(b).toString('utf8'))
      .join('');
    expect(allBytesUtf8).not.toContain('SHORT_SUFFIX_MUST_NEVER_SUBMIT');
    expect(allBytesUtf8).not.toContain('TRAILING_PUSH_SECRET');

    const recoveredStream = Buffer.concat(chunksByConn.get(recoveredConnId!) ?? []);
    const recoveredEnvelopes: Envelope[] = [];
    let pos = 0;
    while (pos < recoveredStream.length) {
      expect(pos + 4).toBeLessThanOrEqual(recoveredStream.length);
      const len = recoveredStream.readUInt32BE(pos);
      pos += 4;
      expect(pos + len).toBeLessThanOrEqual(recoveredStream.length);
      recoveredEnvelopes.push(JSON.parse(recoveredStream.subarray(pos, pos + len).toString('utf8')) as Envelope);
      pos += len;
    }
    expect(pos).toBe(recoveredStream.length);

    const decoded = recoveredEnvelopes.map((env) => {
      const parsed = parseTransportPayload(env.payload);
      return {
        kind: env.kind,
        id: env.id,
        body: parsed ? JSON.parse(parsed.data) : env.payload,
      };
    });

    const readReplies = decoded.filter((m) => m.kind === 'invoke-result' && m.id === 'req-read-short');
    expect(readReplies.length).toBeGreaterThanOrEqual(1);
    for (const reply of readReplies) {
      expect(reply.body).toEqual(disabledPayload);
    }
    expect(decoded.some((m) => isTransportSkipPayload(m.body))).toBe(true);
    expect(decoded).toContainEqual(
      expect.objectContaining({
        kind: 'invoke-result',
        id: 'req-write-short',
        body: { ok: true, result: { acceptedBytes: 7 } },
      }),
    );
    expect(decoded).toContainEqual(
      expect.objectContaining({
        kind: 'push',
        body: expect.objectContaining({
          channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL,
          payload: expect.objectContaining({
            event: { type: 'closed', reason: 'disabled' },
          }),
        }),
      }),
    );
  } finally {
    client.stop();
    socket.close();
  }
});

it('scopes short-write revocation reset to the DATA stream without disrupting concurrent Agent-Net session RPCs or body streams', async () => {
  const host = generateIdentity('z-host-scoped-reset');
  const phone = generateIdentity('a-phone-scoped-reset');
  const { root, bootstrap } = createPrivateNetwork('user-scoped-reset', host);
  const phoneCert = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity: phone,
    role: 'member',
  });
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [
      { certificate: phoneCert, name: 'Phone', online: false, remoteControlEnabled: true, capabilities: [] },
    ],
    delegations: [],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });

  const chunksByStream = new Map<number, Uint8Array[]>();
  const streamMeta = new Map<number, { connId: number; priority: string }>();
  const closedConns = new Set<number>();
  const abandonedStreams: Array<{ connId: number; stream: number }> = [];
  let nextStream = 0;
  let initialDataStreamId: number | null = null;
  let replacementDataStreamId: number | null = null;

  let armShortWrite = false;
  let shortWriteDone: (() => void) | null = null;
  const shortWriteDonePromise = new Promise<void>((resolve) => { shortWriteDone = resolve; });
  let pauseAfterShortWrite = false;
  let releaseAfterRevoke: () => void = () => {};

  const linkOpenEnv: Envelope = {
    v: PROTOCOL_VERSION,
    kind: 'link-open',
    id: 'open-scoped-1',
    dst: host.deviceId,
    payload: {
      controllerName: 'Phone',
      protocolVersion: 1,
      appVersion: '1.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    },
  };
  const openBytes = Buffer.from(JSON.stringify(linkOpenEnv), 'utf8');
  const openPrefix = Buffer.alloc(4);
  openPrefix.writeUInt32BE(openBytes.length, 0);
  const inboundDataPayload = Buffer.concat([Buffer.from([0x44]), openPrefix, openBytes]);
  const inboundControlPayload = Buffer.from(
    `C${JSON.stringify({ candidates: [], dataReset: true, session: ['agent-net-session-v1', AGENT_NET_SESSION_V2] })}\n`,
    'utf8',
  );
  let inboundPending: Array<{ stream: number; data: Uint8Array }> | null = [
    { stream: 70, data: inboundControlPayload },
    { stream: 71, data: inboundDataPayload },
  ];
  let inboundArmed = false;

  const buildPoll = () => {
    const arrived = inboundArmed && inboundPending ? inboundPending : null;
    if (arrived) inboundPending = null;
    const connections = closedConns.has(1) ? [] : [{
      id: 1,
      established: true,
      dead: false,
      closedByPeer: false,
      unacked: false,
      remoteKey: phone.transportKey,
      path: { link: 0 },
      events: arrived ? arrived.map((entry) => ({ kind: 'open', stream: entry.stream })) : [],
      data: arrived ? arrived.map((entry) => ({ stream: entry.stream, len: entry.data.length })) : [],
      rttUs: 0,
      sent: 0,
      received: 0,
      rotations: 0,
    }];
    return {
      value: { packets: [], connections },
      payload: arrived ? arrived.map((entry) => entry.data) : [],
    };
  };

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return {
          deviceId: host.deviceId,
          transportKey: host.transportKey,
          udpPort: null,
          features: ['binary-io', 'stream-buffered', 'probe-grants'],
        } as T;
      }
      if (command.op === 'openStream') {
        const id = ++nextStream;
        const connId = command.id as number;
        const priority = typeof command.priority === 'string' ? command.priority : 'normal';
        streamMeta.set(id, { connId, priority });
        if (connId === 1 && priority === 'normal' && initialDataStreamId === null) {
          initialDataStreamId = id;
        }
        return id as T;
      }
      if (command.op === 'abandon') {
        abandonedStreams.push({ connId: command.id as number, stream: command.stream as number });
        return undefined as T;
      }
      if (command.op === 'close') {
        closedConns.add(command.id as number);
        return undefined as T;
      }
      return undefined as T;
    },
    async io(input: Uint8Array) {
      if (pauseAfterShortWrite) {
        await new Promise<void>((resolve) => { releaseAfterRevoke = resolve; });
      }
      const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
        writes?: Array<[number, number, number]>;
        poll?: boolean;
      };
      const inputPayload = input.subarray(4 + headerLen);
      const writes = decoded.writes ?? [];
      let offset = 0;
      const written: number[] = [];
      for (const [connId, streamId, len] of writes) {
        const slice = inputPayload.subarray(offset, offset + len);
        offset += len;
        const list = chunksByStream.get(streamId) ?? [];
        if (
          connId === 1
          && streamId !== initialDataStreamId
          && replacementDataStreamId === null
          && list.length === 0
          && slice[0] === 0x44
        ) {
          replacementDataStreamId = streamId;
        }
        if (armShortWrite && connId === 1 && streamId === replacementDataStreamId && len > 40) {
          const partial = slice.subarray(0, 40).slice();
          list.push(partial);
          chunksByStream.set(streamId, list);
          written.push(40);
          armShortWrite = false;
          pauseAfterShortWrite = true;
          shortWriteDone?.();
          shortWriteDone = null;
          while (written.length < writes.length) written.push(0);
          break;
        }
        list.push(slice.slice());
        chunksByStream.set(streamId, list);
        written.push(len);
      }
      const poll = decoded.poll ? buildPoll() : null;
      return encodeNativeIo(
        { ok: true, value: { written, poll: poll?.value ?? null } },
        poll?.payload ?? [],
      );
    },
    kick() {},
    async destroy() {},
  };

  let transport!: NativeTransport;
  let socket!: AgentNetSocket;
  let sessionBroken: string | null = null;
  let attachedSession: unknown = null;

  const client = new DeviceLinkClient({
    getWsUrl: () => 'wss://agent-net.local',
    getToken: async () => 'agent-net-local-node',
    getHello: () => ({
      deviceId: host.deviceId,
      deviceName: 'Host',
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    }),
    createWebSocket: async () => {
      socket = await AgentNetSocket.openWithBindings({
        userId: bootstrap.ownerCertificate.subject,
        client: {
          base: 'https://relay.example.test',
          rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate,
          identity: host,
          connect: async () => uplink,
        },
        bindings: {
          verifyCertificate,
          createTransport: async (options) => {
            transport = await NativeTransport.create(engine, options, [], true);
            return transport;
          },
        },
      });
      socket.useSessions({
        laneFor: () => 'normal',
        handlers: () => ({
          onOpen() {},
          onClose() {},
          onRequest() {},
          onPush() {},
          onBroken: (code: string) => { sessionBroken = code; },
        }),
      });
      socket.on('session', (_key, session) => { attachedSession = session; });
      return socket;
    },
  });

  try {
    const linkOpenReceived = new Promise<void>((resolve) => {
      client.onFrame((env) => {
        if (env.kind === 'link-open' && env.id === 'open-scoped-1') {
          client.sendLinkAccept(phone.deviceId, 'open-scoped-1', {
            appVersion: '1.0.0',
            allowlistHash: 'hash',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          });
          resolve();
        }
      });
    });

    client.start();
    await vi.waitFor(() => {
      expect(client.getStatus()).toBe('online');
    });

    inboundArmed = true;
    transport.wake();
    await linkOpenReceived;
    await vi.waitFor(() => {
      expect(attachedSession).not.toBeNull();
      expect((chunksByStream.get(initialDataStreamId!) ?? []).length).toBeGreaterThan(0);
      expect(socket.bufferedAmount).toBe(0);
    });
    chunksByStream.set(initialDataStreamId!, []);

    const peerChannel = (transport as unknown as { channels: Map<number, { sessionWire(): { write(lane: 'normal', b: Uint8Array): void; openBody?(lane: 'normal', key: number): { write(b: Uint8Array): void; finish(): void } | null } | null }> }).channels.get(1)!;
    const wire = peerChannel.sessionWire()!;
    expect(wire).not.toBeNull();

    const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
    const capturedEpoch = Atomics.load(wireEpoch, 0);
    let terminalEnabled = true;
    const disabledPayload = {
      ok: false as const,
      error: {
        code: 'IPC_ERROR' as const,
        message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
      },
    };
    const terminalGuard = {
      isAuthorized: () => terminalEnabled && Atomics.load(wireEpoch, 0) === capturedEpoch,
      revokedPayload: disabledPayload,
      wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: capturedEpoch }],
    };

    client.sendInvokeResult(phone.deviceId, 'req-prior-normal', { ok: true, result: { normal: 'MUST_SURVIVE_CORE_BUF' } });

    armShortWrite = true;
    const secretPayload = `SCOPED_PREFIX_${'Y'.repeat(512)}_SCOPED_SUFFIX_NEVER_SENT`;
    client.sendInvokeResult(
      phone.deviceId,
      'req-read-scoped',
      { ok: true, result: { chunks: [{ seq: 1, data: secretPayload }], cursor: 1 } },
      terminalGuard,
    );
    client.sendInvokeResult(phone.deviceId, 'req-write-scoped', { ok: true, result: { acceptedBytes: 5 } });
    client.sendPush(phone.deviceId, DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
      sessionId: 'term-scoped',
      generation: 'g1',
      event: { type: 'closed', reason: 'disabled' },
    });

    await shortWriteDonePromise;

    const sessionRpcBytes = Buffer.from('UNRELATED_SESSION_RPC_PAYLOAD_OK', 'utf8');
    wire.write('normal', sessionRpcBytes);
    const bodyWriter = wire.openBody!('normal', 42)!;
    expect(bodyWriter).not.toBeNull();
    bodyWriter.write(Buffer.from('UNRELATED_SESSION_BODY_STREAM_OK', 'utf8'));
    bodyWriter.finish();

    terminalEnabled = false;
    Atomics.add(wireEpoch, 0, 1);
    client.scrubUnauthorizedPending();
    terminalEnabled = true;

    pauseAfterShortWrite = false;
    releaseAfterRevoke();

    await vi.waitFor(() => {
      expect(replacementDataStreamId).not.toBeNull();
      expect(socket.bufferedAmount).toBe(0);
      const allUtf8 = [...chunksByStream.values()].flat().map((b) => Buffer.from(b).toString('utf8')).join('');
      expect(allUtf8).toContain('UNRELATED_SESSION_RPC_PAYLOAD_OK');
      expect(allUtf8).toContain('UNRELATED_SESSION_BODY_STREAM_OK');
      expect(allUtf8).toContain('REMOTE_TERMINAL_DISABLED');
    });

    expect(closedConns.size).toBe(0);
    expect(sessionBroken).toBeNull();

    expect(abandonedStreams).toContainEqual({ connId: 1, stream: replacementDataStreamId! });
    expect(abandonedStreams.some((entry) => entry.stream === initialDataStreamId)).toBe(false);
    expect(Buffer.concat(chunksByStream.get(replacementDataStreamId!) ?? []).length).toBe(41);
    const allUtf8 = [...chunksByStream.values()].flat().map((b) => Buffer.from(b).toString('utf8')).join('');
    expect(allUtf8).not.toContain('SCOPED_SUFFIX_NEVER_SENT');

    const primaryDataRaw = Buffer.concat(chunksByStream.get(initialDataStreamId!) ?? []);
    const frames: Envelope[] = [];
    let pos = 0;
    while (pos < primaryDataRaw.length) {
      const len = primaryDataRaw.readUInt32BE(pos);
      pos += 4;
      frames.push(JSON.parse(primaryDataRaw.subarray(pos, pos + len).toString('utf8')) as Envelope);
      pos += len;
    }
    expect(pos).toBe(primaryDataRaw.length);
    const decoded = frames.map((env) => {
      const parsed = parseTransportPayload(env.payload);
      return { kind: env.kind, id: env.id, body: parsed ? JSON.parse(parsed.data) : env.payload };
    });
    expect(decoded).toContainEqual(expect.objectContaining({ kind: 'invoke-result', id: 'req-prior-normal', body: { ok: true, result: { normal: 'MUST_SURVIVE_CORE_BUF' } } }));
    expect(decoded.some((m) => m.kind === 'invoke-result' && m.id === 'req-read-scoped' && JSON.stringify(m.body) === JSON.stringify(disabledPayload))).toBe(true);
    expect(decoded).toContainEqual(expect.objectContaining({ kind: 'invoke-result', id: 'req-write-scoped', body: { ok: true, result: { acceptedBytes: 5 } } }));
    expect(decoded).toContainEqual(expect.objectContaining({ kind: 'push', body: expect.objectContaining({ channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL }) }));
  } finally {
    client.stop();
    socket.close();
  }
});

it('reopens stream cleanly inside scalar NativeChannel.flushStream without writing to a null stream after short-write revocation', async () => {
  const host = generateIdentity('z-host-scalar');
  const phone = generateIdentity('a-phone-scalar');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const writeCalls: Array<{ stream: unknown; bytes: Uint8Array }> = [];
  const abandonedStreams: number[] = [];
  let nextStream = 0;
  let guardedStreamId: number | null = null;
  let authorized = true;
  let armShortWrite = false;
  let controlDelivered = false;

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return {
          deviceId: host.deviceId,
          transportKey: host.transportKey,
          udpPort: null,
          features: [],
        } as T;
      }
      if (command.op === 'openStream') {
        return (++nextStream) as T;
      }
      if (command.op === 'abandon') {
        abandonedStreams.push(command.stream as number);
        return undefined as T;
      }
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        if (bytes.length === 1 && bytes[0] === 0x44 && (command.stream as number) > 1 && guardedStreamId === null) {
          guardedStreamId = command.stream as number;
        }
        if (armShortWrite && command.stream === guardedStreamId && bytes.length > 40) {
          armShortWrite = false;
          writeCalls.push({ stream: command.stream, bytes: bytes.subarray(0, 40) });
          authorized = false;
          return 40 as T;
        }
        writeCalls.push({ stream: command.stream, bytes });
        return bytes.length as T;
      }
      if (command.op === 'poll') {
        const sendCtrl = !controlDelivered;
        controlDelivered = true;
        const ctrlBytes = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');
        return {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: phone.transportKey,
            path: { link: 0 },
            events: sendCtrl ? [{ kind: 'open', stream: 70 }] : [],
            data: sendCtrl ? [{ stream: 70, data: ctrlBytes.toString('base64url') }] : [],
            rttUs: 0,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };

  let incomingChannel: PeerChannel | null = null;
  const transport = await NativeTransport.create(engine, {
    admit: (key) => key === peerKeyHex,
    onIncoming: (ch) => { incomingChannel = ch; },
    admittedPeers: () => [{ id: peerKeyHex, relayId: phone.deviceId }],
    relayIdOf: (key) => (key === peerKeyHex ? phone.deviceId : undefined),
  }, [], true);

  try {
    await vi.waitFor(() => {
      expect(incomingChannel).not.toBeNull();
    });
    transport.wake();
    await vi.waitFor(() => {
      expect(controlDelivered).toBe(true);
      expect((incomingChannel as unknown as { peerDataReset?: boolean }).peerDataReset).toBe(true);
    });

    armShortWrite = true;
    const secret = Buffer.from(`SCALAR_PREFIX_${'S'.repeat(120)}_SCALAR_SUFFIX_NEVER_SENT`, 'utf8');
    const replacement = Buffer.from('SCALAR_DISABLED_REPLACEMENT', 'utf8');
    incomingChannel!.send(secret, {
      isAuthorized: () => authorized,
      replacement,
    });

    await vi.waitFor(() => {
      const allUtf8 = writeCalls.map((c) => Buffer.from(c.bytes).toString('utf8')).join('');
      expect(allUtf8).toContain('SCALAR_DISABLED_REPLACEMENT');
      expect(incomingChannel!.bufferedAmount).toBe(0);
    });

    for (const call of writeCalls) {
      expect(typeof call.stream).toBe('number');
      expect(Number.isInteger(call.stream)).toBe(true);
      expect((call.stream as number) > 0).toBe(true);
    }
    expect(guardedStreamId).not.toBeNull();
    expect(abandonedStreams).toContain(guardedStreamId!);
    const allUtf8 = writeCalls.map((c) => Buffer.from(c.bytes).toString('utf8')).join('');
    expect(allUtf8).not.toContain('SCALAR_SUFFIX_NEVER_SENT');
  } finally {
    await transport.close();
  }
});

it('delivers trailing DATA frames when CONTROL FIN arrives before DATA FIN on both NativeChannel and WASM CoreChannel', async () => {
  const host = generateIdentity('z-host-fin');
  const phone = generateIdentity('a-phone-fin');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  let step = 0;
  const ctrlInit = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');
  const dataInit = Buffer.concat([Buffer.from([0x44]), Buffer.from('HEAD_FRAME')]);
  const dataTail = Buffer.from('_FINAL_TAIL_BYTES');

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
      }
      if (command.op === 'openStream') return 1 as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'poll') {
        let events: Array<{ kind: string; stream: number }> = [];
        let data: Array<{ stream: number; data: string }> = [];
        if (step === 1) {
          step = 2;
          events = [{ kind: 'open', stream: 70 }, { kind: 'open', stream: 71 }];
          data = [
            { stream: 70, data: ctrlInit.toString('base64url') },
            { stream: 71, data: dataInit.toString('base64url') },
          ];
        } else if (step === 3) {
          step = 4;
          events = [{ kind: 'finish', stream: 70 }];
        } else if (step === 5) {
          step = 6;
          data = [{ stream: 71, data: dataTail.toString('base64url') }];
          events = [{ kind: 'finish', stream: 71 }];
        }
        return {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: phone.transportKey,
            path: { link: 0 },
            events,
            data,
            rttUs: 0,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };

  let nativeChannel: PeerChannel | null = null;
  const transport = await NativeTransport.create(engine, {
    admit: (key) => key === peerKeyHex,
    onIncoming: (ch) => { nativeChannel = ch; },
    admittedPeers: () => [{ id: peerKeyHex, relayId: phone.deviceId }],
    relayIdOf: (key) => (key === peerKeyHex ? phone.deviceId : undefined),
  }, [], true);

  try {
    await vi.waitFor(() => { expect(nativeChannel).not.toBeNull(); });
    const nativeChunks: Uint8Array[] = [];
    let nativeClosed = false;
    nativeChannel!.onData((bytes) => nativeChunks.push(bytes.slice()));
    nativeChannel!.onClose(() => { nativeClosed = true; });

    step = 1;
    transport.wake();
    await vi.waitFor(() => {
      expect(Buffer.concat(nativeChunks).toString('utf8')).toBe('HEAD_FRAME');
    });

    step = 3;
    transport.wake();
    await vi.waitFor(() => { expect(step).toBe(4); });
    expect(nativeClosed).toBe(false);

    step = 5;
    transport.wake();
    await vi.waitFor(() => {
      expect(Buffer.concat(nativeChunks).toString('utf8')).toBe('HEAD_FRAME_FINAL_TAIL_BYTES');
      expect(nativeClosed).toBe(true);
    });
  } finally {
    await transport.close();
  }

  const makeFakeSendStream = () => ({
    write() {},
    finish() {},
    abandon() { return 0; },
    onPartialRevoke() {},
    pendingBytes: 0,
    coreBufferedBytes: 0,
    handedOver: true,
  });
  const fakeConn = Object.assign(new EventEmitter(), {
    closed: false,
    remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
    openStream: () => makeFakeSendStream(),
    peerAddress: () => ({ link: 1 }),
    stats: () => null,
    probe() {},
    measure() {},
    setPreferRelay() {},
    close() { fakeConn.closed = true; fakeConn.emit('close'); },
  });
  const coreChannel = new CoreChannel(
    fakeConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
    [],
    60_000,
    () => false,
  );
  const wasmChunks: Uint8Array[] = [];
  let wasmClosed = false;
  coreChannel.onData((bytes) => wasmChunks.push(bytes.slice()));
  coreChannel.onClose(() => { wasmClosed = true; });

  const ctrlRecv = Object.assign(new EventEmitter(), { id: 80 });
  const dataRecv = Object.assign(new EventEmitter(), { id: 81 });
  fakeConn.emit('stream', ctrlRecv);
  fakeConn.emit('stream', dataRecv);
  ctrlRecv.emit('data', ctrlInit);
  dataRecv.emit('data', dataInit);
  expect(Buffer.concat(wasmChunks).toString('utf8')).toBe('HEAD_FRAME');

  ctrlRecv.emit('end');
  expect(wasmClosed).toBe(false);

  dataRecv.emit('data', dataTail);
  expect(Buffer.concat(wasmChunks).toString('utf8')).toBe('HEAD_FRAME_FINAL_TAIL_BYTES');
  dataRecv.emit('end');
  expect(wasmClosed).toBe(true);
});

it('does not mix guarded frames into primary DATA stream when dataReset capability arrives late, on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-late-cap');
  const phone = generateIdentity('a-phone-late-cap');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const writesByStream = new Map<number, Uint8Array[]>();
  const abandoned: number[] = [];
  let nextStream = 0;
  let deliverCap = false;
  let capSent = false;
  let guardedStreamId: number | null = null;
  let armShortWrite = false;
  let authorized = true;
  const ctrlCap = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');

  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'abandon') { abandoned.push(command.stream as number); return undefined as T; }
      if (command.op === 'write') {
        const sid = command.stream as number;
        const bytes = Buffer.from(command.data as string, 'base64url');
        const list = writesByStream.get(sid) ?? [];
        if (sid > 1 && bytes.length === 1 && bytes[0] === 0x44 && guardedStreamId === null) {
          guardedStreamId = sid;
        }
        if (armShortWrite && sid === guardedStreamId && bytes.length > 40) {
          armShortWrite = false;
          list.push(bytes.subarray(0, 40));
          writesByStream.set(sid, list);
          authorized = false;
          return 40 as T;
        }
        list.push(bytes);
        writesByStream.set(sid, list);
        return bytes.length as T;
      }
      if (command.op === 'poll') {
        const sendNow = deliverCap && !capSent;
        if (sendNow) capSent = true;
        return {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: phone.transportKey,
            path: { link: 0 },
            events: sendNow ? [{ kind: 'open', stream: 70 }] : [],
            data: sendNow ? [{ stream: 70, data: ctrlCap.toString('base64url') }] : [],
            rttUs: 0,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };

  let nativeCh: PeerChannel | null = null;
  const transport = await NativeTransport.create(engine, {
    admit: (k) => k === peerKeyHex,
    onIncoming: (ch) => { nativeCh = ch; },
    admittedPeers: () => [{ id: peerKeyHex, relayId: phone.deviceId }],
    relayIdOf: (k) => (k === peerKeyHex ? phone.deviceId : undefined),
  }, [], true);

  try {
    await vi.waitFor(() => { expect(nativeCh).not.toBeNull(); });

    nativeCh!.send(Buffer.from('NORMAL_BEFORE_CAP', 'utf8'));
    nativeCh!.send(
      Buffer.from(`LATE_CAP_PREFIX_${'Z'.repeat(120)}_LATE_CAP_SUFFIX_NEVER_SENT`, 'utf8'),
      { isAuthorized: () => authorized, replacement: Buffer.from('LATE_CAP_DISABLED', 'utf8') },
    );

    await vi.waitFor(() => {
      const s1 = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1).toContain('NORMAL_BEFORE_CAP');
    }, { interval: 5 });
    expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).not.toContain('LATE_CAP_PREFIX_');

    armShortWrite = true;
    deliverCap = true;
    transport.wake();

    await vi.waitFor(() => {
      const s1 = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1).toContain('LATE_CAP_DISABLED');
      expect(nativeCh!.bufferedAmount).toBe(0);
    });
    expect(guardedStreamId).not.toBeNull();
    expect(abandoned).toContain(guardedStreamId!);
    expect(abandoned).not.toContain(1);
    const allNative = [...writesByStream.values()].flat().map((b) => Buffer.from(b).toString('utf8')).join('');
    expect(allNative).not.toContain('LATE_CAP_SUFFIX_NEVER_SENT');
  } finally {
    await transport.close();
  }

  const streamWrites = new Map<number, Uint8Array[]>();
  let wasmStreamSeq = 0;
  let wasmPartialRevoke: ((items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) | null = null;
  const makeFakeStream = () => {
    const id = ++wasmStreamSeq;
    return {
      id,
      write(bytes: Uint8Array) {
        const arr = streamWrites.get(id) ?? [];
        arr.push(Buffer.from(bytes));
        streamWrites.set(id, arr);
      },
      finish() {},
      abandon() { return 0; },
      onPartialRevoke(fn: (items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) {
        if (id >= 3) wasmPartialRevoke = fn;
      },
      pendingBytes: 0,
      coreBufferedBytes: 0,
      handedOver: true,
    };
  };
  const fakeConn = Object.assign(new EventEmitter(), {
    closed: false,
    remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
    openStream: () => makeFakeStream(),
    peerAddress: () => ({ link: 1 }),
    stats: () => null,
    probe() {},
    measure() {},
    setPreferRelay() {},
    close() { fakeConn.closed = true; fakeConn.emit('close'); },
  });
  const coreCh = new CoreChannel(
    fakeConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
    [],
    60_000,
    () => false,
  );
  coreCh.send(Buffer.from('WASM_NORMAL_BEFORE_CAP', 'utf8'));
  coreCh.send(Buffer.from('WASM_GUARDED_SECRET', 'utf8'), {
    isAuthorized: () => true,
    replacement: Buffer.from('WASM_DISABLED', 'utf8'),
  });
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('WASM_NORMAL_BEFORE_CAP');
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).not.toContain('WASM_GUARDED_SECRET');

  const ctrlRecv = Object.assign(new EventEmitter(), { id: 90 });
  fakeConn.emit('stream', ctrlRecv);
  ctrlRecv.emit('data', ctrlCap);
  expect(Buffer.concat(streamWrites.get(3) ?? []).toString('utf8')).toContain('WASM_GUARDED_SECRET');
  expect(wasmPartialRevoke).not.toBeNull();
  wasmPartialRevoke!([{ bytes: Buffer.from('WASM_DISABLED', 'utf8') }]);
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('WASM_DISABLED');
  coreCh.close({ drain: false });
});

it('waits for an unopened DATA stream declared in closeDataStreams when CONTROL FIN arrives before its first packet on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-unopened');
  const phone = generateIdentity('a-phone-unopened');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const ctrlInit = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');
  const ctrlBoundary = Buffer.from(`${JSON.stringify({ closeDataStreams: [71, 72] })}\n`, 'utf8');
  const data71 = Buffer.concat([Buffer.from([0x44]), Buffer.from('STREAM_71_OK')]);
  const data72 = Buffer.concat([Buffer.from([0x44]), Buffer.from('LATE_FIRST_PACKET_72_OK')]);

  let step = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>) {
      if (command.op === 'identity') {
        return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
      }
      if (command.op === 'openStream') return 1 as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'poll') {
        let events: Array<{ kind: string; stream: number }> = [];
        let data: Array<{ stream: number; data: string }> = [];
        if (step === 1) {
          step = 2;
          events = [{ kind: 'open', stream: 70 }, { kind: 'open', stream: 71 }, { kind: 'finish', stream: 71 }];
          data = [
            { stream: 70, data: ctrlInit.toString('base64url') },
            { stream: 71, data: data71.toString('base64url') },
          ];
        } else if (step === 3) {
          step = 4;
          data = [{ stream: 70, data: ctrlBoundary.toString('base64url') }];
          events = [{ kind: 'finish', stream: 70 }];
        } else if (step === 5) {
          step = 6;
          events = [{ kind: 'open', stream: 72 }, { kind: 'finish', stream: 72 }];
          data = [{ stream: 72, data: data72.toString('base64url') }];
        }
        return {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: phone.transportKey,
            path: { link: 0 },
            events,
            data,
            rttUs: 0,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };

  let nativeCh: PeerChannel | null = null;
  const transport = await NativeTransport.create(engine, {
    admit: (k) => k === peerKeyHex,
    onIncoming: (ch) => { nativeCh = ch; },
    admittedPeers: () => [{ id: peerKeyHex, relayId: phone.deviceId }],
    relayIdOf: (k) => (k === peerKeyHex ? phone.deviceId : undefined),
  }, [], true);

  try {
    await vi.waitFor(() => { expect(nativeCh).not.toBeNull(); });
    const received: Uint8Array[] = [];
    let closed = false;
    nativeCh!.onData((bytes) => received.push(bytes.slice()));
    nativeCh!.onClose(() => { closed = true; });

    step = 1;
    transport.wake();
    await vi.waitFor(() => { expect(Buffer.concat(received).toString('utf8')).toBe('STREAM_71_OK'); });

    step = 3;
    transport.wake();
    await vi.waitFor(() => { expect(step).toBe(4); });
    expect(closed).toBe(false);

    step = 5;
    transport.wake();
    await vi.waitFor(() => {
      expect(Buffer.concat(received).toString('utf8')).toBe('STREAM_71_OKLATE_FIRST_PACKET_72_OK');
      expect(closed).toBe(true);
    });
  } finally {
    await transport.close();
  }

  const makeFakeSendStream = () => ({
    id: 1,
    write() {},
    finish() {},
    abandon() { return 0; },
    onPartialRevoke() {},
    pendingBytes: 0,
    coreBufferedBytes: 0,
    handedOver: true,
  });
  const fakeConn = Object.assign(new EventEmitter(), {
    closed: false,
    remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
    openStream: () => makeFakeSendStream(),
    peerAddress: () => ({ link: 1 }),
    stats: () => null,
    probe() {},
    measure() {},
    setPreferRelay() {},
    close() { fakeConn.closed = true; fakeConn.emit('close'); },
  });
  const coreCh = new CoreChannel(
    fakeConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
    [],
    60_000,
    () => false,
  );
  const wasmChunks: Uint8Array[] = [];
  let wasmClosed = false;
  coreCh.onData((bytes) => wasmChunks.push(bytes.slice()));
  coreCh.onClose(() => { wasmClosed = true; });

  const ctrlRecv = Object.assign(new EventEmitter(), { id: 70 });
  const data71Recv = Object.assign(new EventEmitter(), { id: 71 });
  fakeConn.emit('stream', ctrlRecv);
  fakeConn.emit('stream', data71Recv);
  ctrlRecv.emit('data', ctrlInit);
  data71Recv.emit('data', data71);
  data71Recv.emit('end');

  ctrlRecv.emit('data', ctrlBoundary);
  ctrlRecv.emit('end');
  expect(wasmClosed).toBe(false);

  const data72Recv = Object.assign(new EventEmitter(), { id: 72 });
  fakeConn.emit('stream', data72Recv);
  data72Recv.emit('data', data72);
  expect(Buffer.concat(wasmChunks).toString('utf8')).toBe('STREAM_71_OKLATE_FIRST_PACKET_72_OK');
  data72Recv.emit('end');
  expect(wasmClosed).toBe(true);
});

it('keeps guarded frames isolated even when dataReset arrives after 350ms and emits closeDataStreams under one-way capability on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-r14');
  const phone = generateIdentity('a-phone-r14');
  const hostKeyHex = Buffer.from(host.transportKey, 'base64url').toString('hex');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  vi.useFakeTimers();
  try {
    const writesByStream = new Map<number, Buffer[]>();
    const abandoned: number[] = [];
    let nextStream = 0;
    let guardedStreamId: number | null = null;
    let deliverCap = false;
    let capDelivered = false;
    let armShortWrite = false;
    let authorized = true;
    const ctrlCap = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');
    const nativeEngine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
        }
        if (command.op === 'openStream') {
          const id = ++nextStream;
          if (id >= 3) guardedStreamId = id;
          return id as T;
        }
        if (command.op === 'abandon') {
          abandoned.push(command.stream as number);
          return undefined as T;
        }
        if (command.op === 'write') {
          const stream = command.stream as number;
          const buf = Buffer.from(command.data as string, 'base64url');
          if (armShortWrite && stream === guardedStreamId && buf.length > 24) {
            armShortWrite = false;
            authorized = false;
            const list = writesByStream.get(stream) ?? [];
            list.push(buf.subarray(0, 24));
            writesByStream.set(stream, list);
            return 24 as T;
          }
          const list = writesByStream.get(stream) ?? [];
          list.push(buf);
          writesByStream.set(stream, list);
          return buf.length as T;
        }
        if (command.op === 'poll') {
          const sendNow = deliverCap && !capDelivered;
          if (sendNow) capDelivered = true;
          return {
            packets: [],
            connections: [{
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 },
              events: sendNow ? [{ kind: 'open', stream: 70 }] : [],
              data: sendNow ? [{ stream: 70, data: ctrlCap.toString('base64url') }] : [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            }],
          } as T;
        }
        return undefined as T;
      },
      async destroy() {},
    };
    let nativeCh: PeerChannel | null = null;
    const nativeTransport = await NativeTransport.create(nativeEngine, {
      admit: (k) => k === phoneKeyHex,
      onIncoming: (ch) => { nativeCh = ch; },
      admittedPeers: () => [{ id: phoneKeyHex, relayId: phone.deviceId }],
      relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
    }, [], true);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(nativeCh).not.toBeNull();
      nativeCh!.send(Buffer.from('NATIVE_NORMAL_RPC_1', 'utf8'));
      nativeCh!.send(Buffer.from(`NATIVE_GUARDED_350MS_${'Q'.repeat(80)}_SECRET_SUFFIX`, 'utf8'), {
        isAuthorized: () => authorized,
        replacement: Buffer.from('NATIVE_GUARDED_DISABLED_REPLY', 'utf8'),
      });
      await vi.advanceTimersByTimeAsync(350);
      const s1Before = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1Before).toContain('NATIVE_NORMAL_RPC_1');
      expect(s1Before).not.toContain('NATIVE_GUARDED_350MS_');

      armShortWrite = true;
      deliverCap = true;
      nativeTransport.wake();
      await vi.advanceTimersByTimeAsync(50);
      const s1After = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1After).toContain('NATIVE_NORMAL_RPC_1');
      expect(s1After).toContain('NATIVE_GUARDED_DISABLED_REPLY');
      expect(guardedStreamId).not.toBeNull();
      expect(abandoned).toContain(guardedStreamId!);
      expect(abandoned).not.toContain(1);
      const allNative = [...writesByStream.values()].flat().map((b) => b.toString('utf8')).join('');
      expect(allNative).not.toContain('SECRET_SUFFIX');
    } finally {
      await nativeTransport.close();
    }

    const streamWrites = new Map<number, Uint8Array[]>();
    let seq = 0;
    let guardedRevoke: ((items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) | null = null;
    const makeStream = () => {
      const id = ++seq;
      return {
        id,
        write(bytes: Uint8Array) {
          const list = streamWrites.get(id) ?? [];
          list.push(Buffer.from(bytes));
          streamWrites.set(id, list);
        },
        finish() {},
        abandon() { return 0; },
        onPartialRevoke(fn: (items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) {
          if (id >= 3) guardedRevoke = fn;
        },
        pendingBytes: 0,
        coreBufferedBytes: 0,
        handedOver: true,
      };
    };
    const fakeConn = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
      openStream: () => makeStream(),
      peerAddress: () => ({ link: 1 }),
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay() {},
      close() { fakeConn.closed = true; fakeConn.emit('close'); },
    });
    const coreCh = new CoreChannel(
      fakeConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [],
      60_000,
      () => false,
    );
    coreCh.send(Buffer.from('CORE_NORMAL_RPC_1', 'utf8'));
    coreCh.send(Buffer.from('CORE_GUARDED_AFTER_350MS_SECRET', 'utf8'), {
      isAuthorized: () => true,
      replacement: Buffer.from('CORE_GUARDED_DISABLED_REPLY', 'utf8'),
    });

    await vi.advanceTimersByTimeAsync(350);
    expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('CORE_NORMAL_RPC_1');
    expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).not.toContain('CORE_GUARDED_AFTER_350MS_SECRET');

    const ctrlRecv = Object.assign(new EventEmitter(), { id: 90 });
    fakeConn.emit('stream', ctrlRecv);
    ctrlRecv.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));
    expect(Buffer.concat(streamWrites.get(3) ?? []).toString('utf8')).toContain('CORE_GUARDED_AFTER_350MS_SECRET');
    expect(guardedRevoke).not.toBeNull();
    guardedRevoke!([{ bytes: Buffer.from('CORE_GUARDED_DISABLED_REPLY', 'utf8') }]);
    const s1 = Buffer.concat(streamWrites.get(1) ?? []).toString('utf8');
    expect(s1).toContain('CORE_NORMAL_RPC_1');
    expect(s1).toContain('CORE_GUARDED_DISABLED_REPLY');
    expect(s1).not.toContain('CORE_GUARDED_AFTER_350MS_SECRET');
    coreCh.close({ drain: false });
  } finally {
    vi.useRealTimers();
  }

  {
    const senderStreams = new Map<number, { chunks: Uint8Array[]; finished: boolean }>();
    let senderSeq = 0;
    const senderConn = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
      openStream: () => {
        const id = ++senderSeq;
        const rec = { chunks: [] as Uint8Array[], finished: false };
        senderStreams.set(id, rec);
        return {
          id,
          write(bytes: Uint8Array) { rec.chunks.push(Buffer.from(bytes)); },
          finish() { rec.finished = true; },
          abandon() { return 0; },
          onPartialRevoke() {},
          pendingBytes: 0,
          coreBufferedBytes: 0,
          handedOver: true,
        };
      },
      peerAddress: () => ({ link: 1 }),
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay() {},
      close() { senderConn.closed = true; senderConn.emit('close'); },
    });
    const senderCh = new CoreChannel(
      senderConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [],
      60_000,
      () => false,
    );

    const receiverConn = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.from(host.transportKey, 'base64url'),
      openStream: () => ({
        id: 10,
        write() {},
        finish() {},
        abandon() { return 0; },
        onPartialRevoke() {},
        pendingBytes: 0,
        coreBufferedBytes: 0,
        handedOver: true,
      }),
      peerAddress: () => ({ link: 1 }),
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay() {},
      close() { receiverConn.closed = true; receiverConn.emit('close'); },
    });
    const receiverCh = new CoreChannel(
      receiverConn as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [],
      60_000,
      () => false,
    );
    const recvData: Uint8Array[] = [];
    let recvClosed = false;
    receiverCh.onData((b) => recvData.push(b.slice()));
    receiverCh.onClose(() => { recvClosed = true; });

    senderCh.send(Buffer.from('ONE_WAY_WASM_FINAL_DATA', 'utf8'));
    senderCh.close({ drain: true });

    const senderCtrl = senderStreams.get(2)!;
    const senderData = senderStreams.get(1)!;
    expect(senderCtrl.finished).toBe(true);
    expect(senderData.finished).toBe(true);
    const ctrlAll = Buffer.concat(senderCtrl.chunks);
    expect(ctrlAll.toString('utf8')).toContain('"closeDataStreams":[1]');

    const recvCtrlStream = Object.assign(new EventEmitter(), { id: 2 });
    receiverConn.emit('stream', recvCtrlStream);
    recvCtrlStream.emit('data', ctrlAll);
    recvCtrlStream.emit('end');
    expect(recvClosed).toBe(false);

    const recvDataStream = Object.assign(new EventEmitter(), { id: 1 });
    receiverConn.emit('stream', recvDataStream);
    recvDataStream.emit('data', Buffer.concat(senderData.chunks));
    expect(Buffer.concat(recvData).toString('utf8')).toBe('ONE_WAY_WASM_FINAL_DATA');
    recvDataStream.emit('end');
    expect(recvClosed).toBe(true);
    senderCh.close({ drain: false });
  }

  {
    const senderWrites = new Map<number, Buffer[]>();
    const senderFinished = new Set<number>();
    let senderStreamSeq = 0;
    const senderEngine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
        }
        if (command.op === 'openStream') return ++senderStreamSeq as T;
        if (command.op === 'write') {
          const stream = command.stream as number;
          const buf = Buffer.from(command.data as string, 'base64url');
          const list = senderWrites.get(stream) ?? [];
          list.push(buf);
          senderWrites.set(stream, list);
          return buf.length as T;
        }
        if (command.op === 'finish') {
          senderFinished.add(command.stream as number);
          return undefined as T;
        }
        if (command.op === 'poll') {
          return {
            packets: [],
            connections: [{
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            }],
          } as T;
        }
        return undefined as T;
      },
      async destroy() {},
    };
    let senderNativeCh: PeerChannel | null = null;
    const senderTransport = await NativeTransport.create(senderEngine, {
      admit: (k) => k === phoneKeyHex,
      onIncoming: (ch) => { senderNativeCh = ch; },
      admittedPeers: () => [{ id: phoneKeyHex, relayId: phone.deviceId }],
      relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
    }, [], true);

    let recvStep = 0;
    let ctrlPayload = Buffer.alloc(0);
    let dataPayload = Buffer.alloc(0);
    const receiverEngine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return { deviceId: phone.deviceId, transportKey: phone.transportKey, udpPort: null, features: [] } as T;
        }
        if (command.op === 'openStream') return 1 as T;
        if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
        if (command.op === 'poll') {
          let events: Array<{ kind: string; stream: number }> = [];
          let data: Array<{ stream: number; data: string }> = [];
          if (recvStep === 1) {
            recvStep = 2;
            events = [{ kind: 'open', stream: 2 }, { kind: 'finish', stream: 2 }];
            data = [{ stream: 2, data: ctrlPayload.toString('base64url') }];
          } else if (recvStep === 3) {
            recvStep = 4;
            events = [{ kind: 'open', stream: 1 }, { kind: 'finish', stream: 1 }];
            data = [{ stream: 1, data: dataPayload.toString('base64url') }];
          }
          return {
            packets: [],
            connections: [{
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: host.transportKey, path: { link: 0 }, events, data,
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            }],
          } as T;
        }
        return undefined as T;
      },
      async destroy() {},
    };
    let receiverNativeCh: PeerChannel | null = null;
    const receiverTransport = await NativeTransport.create(receiverEngine, {
      admit: (k) => k === hostKeyHex,
      onIncoming: (ch) => { receiverNativeCh = ch; },
      admittedPeers: () => [{ id: hostKeyHex, relayId: host.deviceId }],
      relayIdOf: (k) => (k === hostKeyHex ? host.deviceId : undefined),
    }, [], true);

    try {
      await vi.waitFor(() => {
        expect(senderNativeCh).not.toBeNull();
        expect(receiverNativeCh).not.toBeNull();
      });
      const recvChunks: Uint8Array[] = [];
      let recvClosed = false;
      receiverNativeCh!.onData((b) => recvChunks.push(b.slice()));
      receiverNativeCh!.onClose(() => { recvClosed = true; });

      senderNativeCh!.send(Buffer.from('ONE_WAY_NATIVE_FINAL_DATA', 'utf8'));
      senderNativeCh!.close({ drain: true });

      await vi.waitFor(() => {
        expect(senderFinished.has(1)).toBe(true);
        expect(senderFinished.has(2)).toBe(true);
      });
      ctrlPayload = Buffer.concat(senderWrites.get(2) ?? []);
      dataPayload = Buffer.concat(senderWrites.get(1) ?? []);
      expect(ctrlPayload.toString('utf8')).toContain('"closeDataStreams":[1]');

      recvStep = 1;
      receiverTransport.wake();
      await vi.waitFor(() => { expect(recvStep).toBe(2); });
      expect(recvClosed).toBe(false);

      recvStep = 3;
      receiverTransport.wake();
      await vi.waitFor(() => {
        expect(Buffer.concat(recvChunks).toString('utf8')).toBe('ONE_WAY_NATIVE_FINAL_DATA');
        expect(recvClosed).toBe(true);
      });
    } finally {
      await senderTransport.close();
      await receiverTransport.close();
    }
  }
});

it('preserves primary DATA normal RPCs during connection-replacement close before CONTROL and scrubs WASM pendingGuarded while CONTROL is still withheld', async () => {
  const host = generateIdentity('z-host-r15');
  const phone = generateIdentity('a-phone-r15');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  {
    const makeCorePair = () => {
      const streamWrites = new Map<number, Uint8Array[]>();
      const abandonedStreams: number[] = [];
      const finishedStreams = new Set<number>();
      let seq = 0;
      let guardedRevoke: ((items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) | null = null;
      const conn = Object.assign(new EventEmitter(), {
        closed: false,
        remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
        openStream: () => {
          const id = ++seq;
          return {
            id,
            write(bytes: Uint8Array) {
              const list = streamWrites.get(id) ?? [];
              list.push(Buffer.from(bytes));
              streamWrites.set(id, list);
            },
            finish() { finishedStreams.add(id); },
            abandon() { abandonedStreams.push(id); return 0; },
            onPartialRevoke(fn: (items: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) {
              if (id >= 3) guardedRevoke = fn;
            },
            pendingBytes: 0,
            coreBufferedBytes: 0,
            handedOver: true,
          };
        },
        peerAddress: () => ({ link: 1 }),
        stats: () => null,
        probe() {},
        measure() {},
        setPreferRelay() {},
        close() { conn.closed = true; conn.emit('close'); },
      });
      const ch = new CoreChannel(
        conn as unknown as ConstructorParameters<typeof CoreChannel>[0],
        [],
        60_000,
        () => false,
      );
      return {
        conn,
        ch,
        streamWrites,
        abandonedStreams,
        finishedStreams,
        getGuardedRevoke: () => guardedRevoke,
      };
    };

    const { root, bootstrap } = createPrivateNetwork('R15 WASM scrub', host);
    const phoneView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: phone,
        role: 'member',
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [phoneView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    const first = makeCorePair();
    const second = makeCorePair();
    let incomingHandler: ((ch: PeerChannel) => void) | null = null;
    let socket!: AgentNetSocket;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://agent-net.local',
      getToken: async () => 'agent-net-local-node',
      getHello: () => ({
        deviceId: host.deviceId,
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: async () => {
        socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (options) => {
              incomingHandler = options.onIncoming;
              return {
                id: 'r15-wasm',
                dial: {},
                connect: async () => first.ch,
                close: async () => undefined,
              };
            },
          },
        });
        return socket;
      },
    });

    try {
      client.start();
      await vi.waitFor(() => { expect(client.getStatus()).toBe('online'); });
      await vi.waitFor(() => { expect(first.streamWrites.get(1)).toBeDefined(); });

      const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
      const capturedEpoch = Atomics.load(wireEpoch, 0);
      let enabled = true;
      const disabledPayload = {
        ok: false as const,
        error: { code: 'IPC_ERROR' as const, message: '[REMOTE_TERMINAL_DISABLED] disabled' },
      };
      client.sendInvokeResult(phone.deviceId, 'req-wasm-normal-1', { ok: true, result: 'WASM_NORMAL_RPC_OK' });
      client.sendInvokeResult(
        phone.deviceId,
        'req-wasm-guarded-1',
        { ok: true, result: { chunks: [{ seq: 1, data: 'WASM_WITHHELD_SECRET_1' }], cursor: 1 } },
        {
          isAuthorized: () => enabled && Atomics.load(wireEpoch, 0) === capturedEpoch,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: capturedEpoch }],
        },
      );

      expect(first.ch.bufferedAmount).toBeGreaterThan(0);
      const s1BeforeScrub = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1BeforeScrub).toContain('WASM_NORMAL_RPC_OK');
      expect(s1BeforeScrub).not.toContain('WASM_WITHHELD_SECRET_1');

      enabled = false;
      Atomics.add(wireEpoch, 0, 1);
      client.scrubUnauthorizedPending();
      expect(first.ch.bufferedAmount).toBe(0);
      const s1AfterScrub = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1AfterScrub).toContain('REMOTE_TERMINAL_DISABLED');
      expect(s1AfterScrub).not.toContain('WASM_WITHHELD_SECRET_1');

      const epoch2 = Atomics.load(wireEpoch, 0);
      enabled = true;
      client.sendInvokeResult(phone.deviceId, 'req-wasm-normal-2', { ok: true, result: 'WASM_REPLACE_NORMAL_OK' });
      client.sendInvokeResult(
        phone.deviceId,
        'req-wasm-guarded-2',
        { ok: true, result: { chunks: [{ seq: 2, data: 'WASM_REPLACE_SECRET_2' }], cursor: 2 } },
        {
          isAuthorized: () => enabled && Atomics.load(wireEpoch, 0) === epoch2,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: epoch2 }],
        },
      );

      incomingHandler!(second.ch);
      const s1DuringDrain = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1DuringDrain).toContain('WASM_REPLACE_NORMAL_OK');
      expect(s1DuringDrain).not.toContain('WASM_REPLACE_SECRET_2');
      expect(first.finishedStreams.has(1)).toBe(false);

      enabled = false;
      Atomics.add(wireEpoch, 0, 1);
      client.scrubUnauthorizedPending();
      const s1Final = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1Final).toContain('WASM_REPLACE_NORMAL_OK');
      expect(s1Final).toContain('req-wasm-guarded-2');
      expect(s1Final).toContain('REMOTE_TERMINAL_DISABLED');
      expect(s1Final).not.toContain('WASM_REPLACE_SECRET_2');
      expect(first.abandonedStreams).not.toContain(1);
      expect(first.finishedStreams.has(1)).toBe(true);
    } finally {
      client.stop();
      first.ch.close({ drain: false });
      second.ch.close({ drain: false });
    }
  }

  {
    const writesByStream = new Map<number, Buffer[]>();
    const abandoned: number[] = [];
    const finished = new Set<number>();
    let nextStream = 0;
    let guardedStreamId: number | null = null;
    let deliverCap = false;
    let capDelivered = false;
    let armShortWrite = false;
    let authorized = true;
    const ctrlCap = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');

    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
        }
        if (command.op === 'openStream') {
          const id = ++nextStream;
          if (id >= 3) guardedStreamId = id;
          return id as T;
        }
        if (command.op === 'abandon') {
          abandoned.push(command.stream as number);
          return undefined as T;
        }
        if (command.op === 'finish') {
          finished.add(command.stream as number);
          return undefined as T;
        }
        if (command.op === 'write') {
          const stream = command.stream as number;
          const buf = Buffer.from(command.data as string, 'base64url');
          if (armShortWrite && stream === guardedStreamId && buf.length > 24) {
            armShortWrite = false;
            authorized = false;
            const list = writesByStream.get(stream) ?? [];
            list.push(buf.subarray(0, 24));
            writesByStream.set(stream, list);
            return 24 as T;
          }
          const list = writesByStream.get(stream) ?? [];
          list.push(buf);
          writesByStream.set(stream, list);
          return buf.length as T;
        }
        if (command.op === 'poll') {
          const sendNow = deliverCap && !capDelivered;
          if (sendNow) capDelivered = true;
          return {
            packets: [],
            connections: [{
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 },
              events: sendNow ? [{ kind: 'open', stream: 70 }] : [],
              data: sendNow ? [{ stream: 70, data: ctrlCap.toString('base64url') }] : [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            }],
          } as T;
        }
        return undefined as T;
      },
      async destroy() {},
    };

    let nativeCh: PeerChannel | null = null;
    const transport = await NativeTransport.create(engine, {
      admit: (k) => k === phoneKeyHex,
      onIncoming: (ch) => { nativeCh = ch; },
      admittedPeers: () => [{ id: phoneKeyHex, relayId: phone.deviceId }],
      relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
    }, [], true);

    try {
      await vi.waitFor(() => { expect(nativeCh).not.toBeNull(); });
      nativeCh!.send(Buffer.from('NATIVE_REPLACE_NORMAL_RPC', 'utf8'));
      nativeCh!.send(Buffer.from(`NATIVE_REPLACE_SECRET_${'M'.repeat(80)}_SUFFIX`, 'utf8'), {
        isAuthorized: () => authorized,
        replacement: Buffer.from('NATIVE_REPLACE_DISABLED_REPLY', 'utf8'),
      });
      await vi.waitFor(() => {
        expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).toContain('NATIVE_REPLACE_NORMAL_RPC');
      });

      nativeCh!.close({ drain: true });
      expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).not.toContain('NATIVE_REPLACE_SECRET_');

      armShortWrite = true;
      deliverCap = true;
      transport.wake();

      await vi.waitFor(() => {
        const s1 = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
        expect(s1).toContain('NATIVE_REPLACE_NORMAL_RPC');
        expect(s1).toContain('NATIVE_REPLACE_DISABLED_REPLY');
        expect(finished.has(1)).toBe(true);
      });
      expect(guardedStreamId).not.toBeNull();
      expect(abandoned).toContain(guardedStreamId!);
      expect(abandoned).not.toContain(1);
      const allNative = [...writesByStream.values()].flat().map((b) => b.toString('utf8')).join('');
      expect(allNative).not.toContain('_SUFFIX');
    } finally {
      await transport.close();
    }
  }
});

it('keeps WASM outbound writable until guardedOutbound drains, hands off legacy pendingGuarded on replacement, and scrubs self-closed draining channels on DATA FIN', async () => {
  const host = generateIdentity('z-host-r16');
  const phone = generateIdentity('a-phone-r16');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const makeStrictCorePair = (opts?: { shortWriteGuarded?: boolean }) => {
    const streamWrites = new Map<number, Uint8Array[]>();
    const finishedStreams = new Set<number>();
    const abandonedStreams: number[] = [];
    let forceClosed = false;
    let seq = 0;
    let guardedStreamRef: {
      id: number;
      pendingBytes: number;
      triggerPartialRevoke: (surviving: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void;
    } | null = null;

    const conn = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
      openStream: () => {
        const id = ++seq;
        let partialRevokeCb: ((surviving: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) | null = null;
        const stream = {
          id,
          pendingBytes: 0,
          coreBufferedBytes: 0,
          handedOver: true,
          write(bytes: Uint8Array) {
            if (finishedStreams.has(id)) throw new Error('stream finished');
            const list = streamWrites.get(id) ?? [];
            if (opts?.shortWriteGuarded && id >= 3 && bytes.length > 16) {
              list.push(Buffer.from(bytes.subarray(0, 16)));
              streamWrites.set(id, list);
              stream.pendingBytes = bytes.length - 16;
              stream.handedOver = false;
              return;
            }
            list.push(Buffer.from(bytes));
            streamWrites.set(id, list);
          },
          finish() { finishedStreams.add(id); },
          abandon() { abandonedStreams.push(id); stream.pendingBytes = 0; return 0; },
          onPartialRevoke(fn: (surviving: Array<{ bytes: Uint8Array; guard?: unknown; resend?: boolean }>) => void) {
            partialRevokeCb = fn;
          },
        };
        if (id >= 3) {
          guardedStreamRef = {
            id,
            get pendingBytes() { return stream.pendingBytes; },
            triggerPartialRevoke(surviving) {
              stream.pendingBytes = 0;
              partialRevokeCb?.(surviving);
            },
          };
        }
        return stream;
      },
      peerAddress: () => ({ link: 1 }),
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay() {},
      close() { forceClosed = true; conn.closed = true; conn.emit('close'); },
    });
    const ch = new CoreChannel(
      conn as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [],
      60_000,
      () => false,
    );
    return {
      conn,
      ch,
      streamWrites,
      finishedStreams,
      abandonedStreams,
      isForceClosed: () => forceClosed,
      getGuardedStream: () => guardedStreamRef,
    };
  };

  {
    const pair = makeStrictCorePair({ shortWriteGuarded: true });
    pair.ch.send(Buffer.from('WASM_DRAIN_NORMAL_RPC', 'utf8'));
    pair.ch.send(Buffer.from(`WASM_DRAIN_GUARDED_PREFIX_${'Z'.repeat(80)}_SUFFIX_NEVER`, 'utf8'), {
      isAuthorized: () => true,
      replacement: Buffer.from('WASM_DRAIN_REVOKED_REPLACEMENT', 'utf8'),
    });

    pair.ch.close({ drain: true });
    expect(pair.finishedStreams.has(1)).toBe(false);
    expect(pair.isForceClosed()).toBe(false);

    const ctrlRecv = Object.assign(new EventEmitter(), { id: 70 });
    pair.conn.emit('stream', ctrlRecv);
    ctrlRecv.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));
    expect(pair.getGuardedStream()).not.toBeNull();
    expect(pair.getGuardedStream()!.pendingBytes).toBeGreaterThan(0);
    expect(pair.finishedStreams.has(1)).toBe(false);
    expect(pair.finishedStreams.has(2)).toBe(false);

    pair.getGuardedStream()!.triggerPartialRevoke([{ bytes: Buffer.from('WASM_DRAIN_REVOKED_REPLACEMENT', 'utf8') }]);
    expect(pair.isForceClosed()).toBe(false);
    expect(pair.finishedStreams.has(1)).toBe(true);
    expect(pair.finishedStreams.has(2)).toBe(true);
    const s1 = Buffer.concat(pair.streamWrites.get(1) ?? []).toString('utf8');
    expect(s1).toContain('WASM_DRAIN_NORMAL_RPC');
    expect(s1).toContain('WASM_DRAIN_REVOKED_REPLACEMENT');
    expect(s1).not.toContain('SUFFIX_NEVER');
    const ctrlSent = Buffer.concat(pair.streamWrites.get(2) ?? []).toString('utf8');
    expect(ctrlSent).toContain('"closeDataStreams":[1]');
    pair.ch.close({ drain: false });
  }

  {
    const { root, bootstrap } = createPrivateNetwork('R16 legacy handoff and fin drain', host);
    const phoneView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: phone,
        role: 'member' as const,
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [] as string[],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [phoneView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    const first = makeStrictCorePair();
    const second = makeStrictCorePair();
    let incomingHandler: ((ch: PeerChannel) => void) | null = null;
    let socket!: AgentNetSocket;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://agent-net.local',
      getToken: async () => 'agent-net-local-node',
      getHello: () => ({
        deviceId: host.deviceId,
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: async () => {
        socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (options) => {
              incomingHandler = options.onIncoming;
              return {
                id: 'r16-wasm',
                dial: {},
                connect: async () => first.ch,
                close: async () => undefined,
              };
            },
          },
        });
        return socket;
      },
    });

    try {
      client.start();
      await vi.waitFor(() => { expect(client.getStatus()).toBe('online'); });
      await vi.waitFor(() => { expect(first.streamWrites.get(1)).toBeDefined(); });

      const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
      const epoch1 = Atomics.load(wireEpoch, 0);
      let enabled = true;
      const disabledPayload = {
        ok: false as const,
        error: { code: 'IPC_ERROR' as const, message: '[REMOTE_TERMINAL_DISABLED] disabled' },
      };

      client.sendInvokeResult(phone.deviceId, 'req-legacy-normal', { ok: true, result: 'LEGACY_DRAIN_NORMAL_OK' });
      client.sendInvokeResult(
        phone.deviceId,
        'req-legacy-handoff',
        { ok: true, result: { chunks: [{ seq: 1, data: 'LEGACY_HANDOFF_PAYLOAD' }], cursor: 1 } },
        {
          isAuthorized: () => enabled && Atomics.load(wireEpoch, 0) === epoch1,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: epoch1 }],
        },
      );

      incomingHandler!(second.ch);
      const secondCtrl = Object.assign(new EventEmitter(), { id: 80 });
      second.conn.emit('stream', secondCtrl);
      secondCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));

      const firstCtrl = Object.assign(new EventEmitter(), { id: 70 });
      first.conn.emit('stream', firstCtrl);
      firstCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [] })}\n`, 'utf8'));

      const firstS1 = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(firstS1).toContain('LEGACY_DRAIN_NORMAL_OK');
      expect(firstS1).not.toContain('LEGACY_HANDOFF_PAYLOAD');
      expect(first.finishedStreams.has(1)).toBe(true);
      const secondGuarded = Buffer.concat(second.streamWrites.get(3) ?? []).toString('utf8');
      expect(secondGuarded).toContain('LEGACY_HANDOFF_PAYLOAD');

      const third = makeStrictCorePair();
      incomingHandler!(third.ch);
      const epoch2 = Atomics.load(wireEpoch, 0);
      client.sendInvokeResult(
        phone.deviceId,
        'req-fin-self-close',
        { ok: true, result: { chunks: [{ seq: 2, data: 'FIN_SELF_CLOSE_SECRET' }], cursor: 2 } },
        {
          isAuthorized: () => enabled && Atomics.load(wireEpoch, 0) === epoch2,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: epoch2 }],
        },
      );
      expect(third.ch.bufferedAmount).toBeGreaterThan(0);

      const peerData = Object.assign(new EventEmitter(), { id: 91 });
      third.conn.emit('stream', peerData);
      peerData.emit('data', Buffer.from([0x44]));
      peerData.emit('end');
      expect(third.finishedStreams.has(1)).toBe(false);
      expect(third.isForceClosed()).toBe(false);

      enabled = false;
      Atomics.add(wireEpoch, 0, 1);
      client.scrubUnauthorizedPending();
      expect(third.ch.bufferedAmount).toBe(0);
      expect(third.finishedStreams.has(1)).toBe(true);
      const thirdS1 = Buffer.concat(third.streamWrites.get(1) ?? []).toString('utf8');
      expect(thirdS1).toContain('req-fin-self-close');
      expect(thirdS1).toContain('REMOTE_TERMINAL_DISABLED');
      expect(thirdS1).not.toContain('FIN_SELF_CLOSE_SECRET');
      third.ch.close({ drain: false });
    } finally {
      client.stop();
      first.ch.close({ drain: false });
      second.ch.close({ drain: false });
    }
  }

  {
    const writesByStream = new Map<number, Buffer[]>();
    const finished = new Set<number>();
    let nextStream = 0;
    let deliverLegacyCtrl = false;
    let legacyCtrlSent = false;
    const legacyCtrl = Buffer.from(`C${JSON.stringify({ candidates: [] })}\n`, 'utf8');

    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
        }
        if (command.op === 'openStream') return ++nextStream as T;
        if (command.op === 'finish') { finished.add(command.stream as number); return undefined as T; }
        if (command.op === 'write') {
          const stream = command.stream as number;
          const buf = Buffer.from(command.data as string, 'base64url');
          const list = writesByStream.get(stream) ?? [];
          list.push(buf);
          writesByStream.set(stream, list);
          return buf.length as T;
        }
        if (command.op === 'poll') {
          const sendNow = deliverLegacyCtrl && !legacyCtrlSent;
          if (sendNow) legacyCtrlSent = true;
          return {
            packets: [],
            connections: [{
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 },
              events: sendNow ? [{ kind: 'open', stream: 70 }] : [],
              data: sendNow ? [{ stream: 70, data: legacyCtrl.toString('base64url') }] : [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            }],
          } as T;
        }
        return undefined as T;
      },
      async destroy() {},
    };

    let nativeCh: PeerChannel | null = null;
    const transport = await NativeTransport.create(engine, {
      admit: (k) => k === phoneKeyHex,
      onIncoming: (ch) => { nativeCh = ch; },
      admittedPeers: () => [{ id: phoneKeyHex, relayId: phone.deviceId }],
      relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
    }, [], true);

    try {
      await vi.waitFor(() => { expect(nativeCh).not.toBeNull(); });
      const handedOff: Array<{ bytes: Uint8Array; guard?: unknown }> = [];
      nativeCh!.onStreamReset?.((items) => { handedOff.push(...items); });

      nativeCh!.send(Buffer.from('NATIVE_LEGACY_DRAIN_NORMAL', 'utf8'));
      const guardedBytes = Buffer.from('NATIVE_LEGACY_HANDOFF_GUARDED', 'utf8');
      const guard = { isAuthorized: () => true, replacement: Buffer.from('NATIVE_DISABLED', 'utf8') };
      nativeCh!.send(guardedBytes, guard);

      await vi.waitFor(() => {
        expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).toContain('NATIVE_LEGACY_DRAIN_NORMAL');
      });

      nativeCh!.close({ drain: true });
      deliverLegacyCtrl = true;
      transport.wake();

      await vi.waitFor(() => {
        expect(handedOff).toHaveLength(1);
        expect(finished.has(1)).toBe(true);
      });
      expect(Buffer.from(handedOff[0]!.bytes).toString('utf8')).toBe('NATIVE_LEGACY_HANDOFF_GUARDED');
      expect(handedOff[0]!.guard).toBe(guard);
      expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).not.toContain('NATIVE_LEGACY_HANDOFF_GUARDED');
    } finally {
      await transport.close();
    }
  }
});

it('hands off both authorized pendingGuarded and revoked replacements once on early underlying close and drain deadline for CoreChannel and NativeChannel', async () => {
  const host = generateIdentity('z-host-r17');
  const phone = generateIdentity('a-phone-r17');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const makeCorePair = () => {
    const streamWrites = new Map<number, Uint8Array[]>();
    let seq = 0;
    const conn = Object.assign(new EventEmitter(), {
      closed: false,
      remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
      openStream: () => {
        const id = ++seq;
        return {
          id,
          write(bytes: Uint8Array) {
            const list = streamWrites.get(id) ?? [];
            list.push(Buffer.from(bytes));
            streamWrites.set(id, list);
          },
          finish() {},
          abandon() { return 0; },
          onPartialRevoke() {},
          pendingBytes: 0,
          coreBufferedBytes: 0,
          handedOver: true,
        };
      },
      peerAddress: () => ({ link: 1 }),
      stats: () => null,
      probe() {},
      measure() {},
      setPreferRelay() {},
      close() {
        if (conn.closed) return;
        conn.closed = true;
        conn.emit('close');
      },
    });
    const ch = new CoreChannel(
      conn as unknown as ConstructorParameters<typeof CoreChannel>[0],
      [],
      60_000,
      () => false,
    );
    return { conn, ch, streamWrites };
  };

  vi.useFakeTimers();
  try {
    const { root, bootstrap } = createPrivateNetwork('R17 WASM close handoff', host);
    const phoneView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: phone,
        role: 'member' as const,
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [] as string[],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [phoneView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    const first = makeCorePair();
    const second = makeCorePair();
    const third = makeCorePair();
    let incomingHandler: ((ch: PeerChannel) => void) | null = null;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://agent-net.local',
      getToken: async () => 'agent-net-local-node',
      getHello: () => ({
        deviceId: host.deviceId,
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: async () => AgentNetSocket.openWithBindings({
        userId: bootstrap.ownerCertificate.subject,
        client: {
          base: 'https://relay.example.test',
          rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate,
          identity: host,
          connect: async () => uplink,
        },
        bindings: {
          verifyCertificate,
          createTransport: async (options) => {
            incomingHandler = options.onIncoming;
            return {
              id: 'r17-wasm',
              dial: {},
              connect: async () => first.ch,
              close: async () => undefined,
            };
          },
        },
      }),
    });

    try {
      client.start();
      await vi.advanceTimersByTimeAsync(20);
      expect(client.getStatus()).toBe('online');
      expect(first.streamWrites.get(1)).toBeDefined();

      const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
      const epoch1 = Atomics.load(wireEpoch, 0);
      let enabled1 = true;
      const disabledPayload = {
        ok: false as const,
        error: { code: 'IPC_ERROR' as const, message: '[REMOTE_TERMINAL_DISABLED] disabled' },
      };

      client.sendInvokeResult(phone.deviceId, 'req-early-normal', { ok: true, result: 'EARLY_CLOSE_NORMAL_OK' });
      client.sendInvokeResult(
        phone.deviceId,
        'req-early-auth',
        { ok: true, result: { chunks: [{ seq: 1, data: 'EARLY_AUTH_HANDOFF_OK' }], cursor: 1 } },
        {
          isAuthorized: () => enabled1 && Atomics.load(wireEpoch, 0) === epoch1,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: epoch1 }],
        },
      );

      incomingHandler!(second.ch);
      const secondCtrl = Object.assign(new EventEmitter(), { id: 80 });
      second.conn.emit('stream', secondCtrl);
      secondCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));

      let resetCount = 0;
      first.ch.onStreamReset(() => { resetCount += 1; });
      first.conn.close();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(resetCount).toBe(1);
      expect(Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8')).toContain('EARLY_CLOSE_NORMAL_OK');
      expect(Buffer.concat(second.streamWrites.get(3) ?? []).toString('utf8')).toContain('EARLY_AUTH_HANDOFF_OK');

      const epoch2 = Atomics.load(wireEpoch, 0);
      let enabled2 = true;
      const fourth = makeCorePair();
      incomingHandler!(third.ch);
      client.sendInvokeResult(phone.deviceId, 'req-deadline-normal', { ok: true, result: 'DEADLINE_NORMAL_OK' });
      client.sendInvokeResult(
        phone.deviceId,
        'req-deadline-revoked',
        { ok: true, result: { chunks: [{ seq: 2, data: 'DEADLINE_SECRET_NEVER_SENT' }], cursor: 2 } },
        {
          isAuthorized: () => enabled2 && Atomics.load(wireEpoch, 0) === epoch2,
          revokedPayload: disabledPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: epoch2 }],
        },
      );
      incomingHandler!(fourth.ch);
      enabled2 = false;
      Atomics.add(wireEpoch, 0, 1);

      let thirdResetCount = 0;
      third.ch.onStreamReset(() => { thirdResetCount += 1; });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(thirdResetCount).toBe(1);
      const thirdS1 = Buffer.concat(third.streamWrites.get(1) ?? []).toString('utf8');
      expect(thirdS1).toContain('DEADLINE_NORMAL_OK');
      expect(thirdS1).not.toContain('DEADLINE_SECRET_NEVER_SENT');
      const fourthS1 = Buffer.concat(fourth.streamWrites.get(1) ?? []).toString('utf8');
      expect(fourthS1).toContain('req-deadline-revoked');
      expect(fourthS1).toContain('REMOTE_TERMINAL_DISABLED');
      expect(fourthS1).not.toContain('DEADLINE_SECRET_NEVER_SENT');
      fourth.ch.close({ drain: false });
    } finally {
      client.stop();
      first.ch.close({ drain: false });
      second.ch.close({ drain: false });
      third.ch.close({ drain: false });
    }
  } finally {
    vi.useRealTimers();
  }

  for (const mode of ['early-dead', 'drain-deadline'] as const) {
    vi.useFakeTimers();
    try {
      const writesByStream = new Map<number, Buffer[]>();
      let nextStream = 0;
      let reportDead = false;
      const engine: NativeEnginePort = {
        async command<T>(command: Record<string, unknown>) {
          if (command.op === 'identity') {
            return { deviceId: host.deviceId, transportKey: host.transportKey, udpPort: null, features: [] } as T;
          }
          if (command.op === 'openStream') return ++nextStream as T;
          if (command.op === 'write') {
            const stream = command.stream as number;
            const buf = Buffer.from(command.data as string, 'base64url');
            const list = writesByStream.get(stream) ?? [];
            list.push(buf);
            writesByStream.set(stream, list);
            return buf.length as T;
          }
          if (command.op === 'poll') {
            return {
              packets: [],
              connections: [{
                id: 1, established: true, dead: reportDead, closedByPeer: false, unacked: false,
                remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
                rttUs: 0, sent: 0, received: 0, rotations: 0,
              }],
            } as T;
          }
          return undefined as T;
        },
        async destroy() {},
      };
      let nativeCh: PeerChannel | null = null;
      const transport = await NativeTransport.create(engine, {
        admit: (k) => k === phoneKeyHex,
        onIncoming: (ch) => { nativeCh = ch; },
        admittedPeers: () => [{ id: phoneKeyHex, relayId: phone.deviceId }],
        relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
      }, [], true);
      try {
        await vi.advanceTimersByTimeAsync(20);
        expect(nativeCh).not.toBeNull();
        const handedOff: Array<Array<{ bytes: Uint8Array; guard?: unknown }>> = [];
        nativeCh!.onStreamReset?.((items) => { handedOff.push(items); });

        let authRevoked = true;
        const keptGuard = { isAuthorized: () => true, replacement: Buffer.from('NEVER', 'utf8') };
        nativeCh!.send(Buffer.from('NATIVE_NORMAL_RPC', 'utf8'));
        nativeCh!.send(Buffer.from('NATIVE_REVOKED_SECRET', 'utf8'), {
          isAuthorized: () => authRevoked,
          replacement: Buffer.from('NATIVE_DISABLED_REPLACEMENT', 'utf8'),
        });
        nativeCh!.send(Buffer.from('NATIVE_STILL_AUTH', 'utf8'), keptGuard);
        await vi.advanceTimersByTimeAsync(20);
        expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).toContain('NATIVE_NORMAL_RPC');

        nativeCh!.close({ drain: true });

        if (mode === 'early-dead') {
          authRevoked = false;
          reportDead = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(30);
        } else {
          await vi.advanceTimersByTimeAsync(1_999);
          authRevoked = false;
          await vi.advanceTimersByTimeAsync(50);
          transport.wake();
          await vi.advanceTimersByTimeAsync(30);
        }

        expect(handedOff).toHaveLength(1);
        const flat = handedOff[0]!;
        const texts = flat.map((entry) => Buffer.from(entry.bytes).toString('utf8'));
        const s1Utf8 = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
        expect(texts).toContain('NATIVE_STILL_AUTH');
        expect(flat.find((e) => Buffer.from(e.bytes).toString('utf8') === 'NATIVE_STILL_AUTH')?.guard).toBe(keptGuard);
        if (mode === 'drain-deadline') {
          expect(texts).toContain('NATIVE_DISABLED_REPLACEMENT');
          expect(flat.find((e) => Buffer.from(e.bytes).toString('utf8') === 'NATIVE_DISABLED_REPLACEMENT')?.guard).toBeUndefined();
        } else {
          expect(texts.includes('NATIVE_DISABLED_REPLACEMENT') || s1Utf8.includes('NATIVE_DISABLED_REPLACEMENT')).toBe(true);
        }
        expect(texts.join('')).not.toContain('NATIVE_REVOKED_SECRET');
        expect(s1Utf8).not.toContain('NATIVE_REVOKED_SECRET');
      } finally {
        await transport.close();
      }
    } finally {
      vi.useRealTimers();
    }
  }
});

it('hands off pendingGuarded once on binary-io written=-1 for admitted peer and drops on invalid or unauthorized write', async () => {
  vi.useFakeTimers();
  try {
    const host = generateIdentity('a-host-bio-neg1');
    const phone = generateIdentity('z-phone-bio-neg1');
    const { root, bootstrap } = createPrivateNetwork('Binary-io neg1 handoff', host);
    const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');
    const phoneView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: phone,
        role: 'member',
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [phoneView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    let nextStream = 0;
    const streamToConn = new Map<number, number>();
    const writesByConn = new Map<number, Buffer[]>();
    let conn1Gone = false;
    let conn2Open = false;
    let holdConn1Write = false;
    let conn1BlockedOnce = false;
    let conn1ControlSent = false;
    let conn2ControlSent = false;

    const buildControlData = (connId: number) => {
      if (connId === 2 && !conn2ControlSent) {
        conn2ControlSent = true;
        const payload = Buffer.concat([Buffer.of(0x43), Buffer.from('{"dataReset":true}\n', 'utf8')]);
        return {
          events: [{ kind: 'open' as const, stream: 200 }],
          data: [{ stream: 200, len: payload.length }],
          chunks: [payload],
        };
      }
      if (connId === 1 && !conn1ControlSent) {
        conn1ControlSent = true;
        return { events: [], data: [], chunks: [] };
      }
      return { events: [], data: [], chunks: [] };
    };

    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return {
            deviceId: host.deviceId,
            transportKey: host.transportKey,
            udpPort: null,
            features: ['binary-io'],
          } as T;
        }
        if (command.op === 'openStream') {
          const id = ++nextStream;
          streamToConn.set(id, command.id as number);
          return id as T;
        }
        if (command.op === 'dial') return 1 as T;
        return undefined as T;
      },
      async io(input: Uint8Array) {
        const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
        const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
          writes?: Array<[number, number, number]>;
          poll?: boolean;
        };
        const inputPayload = input.subarray(4 + headerLen);
        const writes = decoded.writes ?? [];
        let offset = 0;
        const written: number[] = [];
        for (const [connId, , len] of writes) {
          const slice = inputPayload.subarray(offset, offset + len);
          offset += len;
          if (connId === 1 && conn1Gone) {
            written.push(-1);
            continue;
          }
          if (connId === 1 && holdConn1Write) {
            conn1BlockedOnce = true;
            written.push(0);
            continue;
          }
          const list = writesByConn.get(connId) ?? [];
          list.push(Buffer.from(slice));
          writesByConn.set(connId, list);
          written.push(len);
        }
        const pollChunks: Uint8Array[] = [];
        const connections: Array<Record<string, unknown>> = [];
        if (decoded.poll) {
          if (!conn1Gone) {
            connections.push({
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            });
          }
          if (conn2Open) {
            const ctrl = buildControlData(2);
            pollChunks.push(...ctrl.chunks);
            connections.push({
              id: 2, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: phone.transportKey, path: { link: 0 }, events: ctrl.events, data: ctrl.data,
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            });
          }
        }
        return encodeNativeIo(
          { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
          pollChunks,
        );
      },
      kick() {},
      async destroy() {},
    };

    let transport!: NativeTransport;
    const socket = await AgentNetSocket.openWithBindings({
      userId: bootstrap.ownerCertificate.subject,
      client: {
        base: 'https://relay.example.test',
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate,
        identity: host,
        connect: async () => uplink,
      },
      bindings: {
        verifyCertificate,
        createTransport: async (opts) => {
          transport = await NativeTransport.create(engine, opts, [], true);
          return transport;
        },
      },
    });
    try {
      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'hello',
        payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
      }));
      await vi.advanceTimersByTimeAsync(50);

      holdConn1Write = true;
      let revokedAllowed = true;
      const keepReply = JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: 'req-bio-keep',
        dst: phone.deviceId,
        payload: { ok: true, result: { marker: 'BIO_KEEP_ONCE' } },
      });
      const revokedSecret = JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: 'req-bio-revoked',
        dst: phone.deviceId,
        payload: { ok: true, result: { output: 'BIO_SECRET_MUST_NOT_LEAK' } },
      });
      const disabledReplacement = JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: 'req-bio-revoked',
        dst: phone.deviceId,
        payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
      });
      const primaryNormal = JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: 'req-bio-normal',
        dst: phone.deviceId,
        payload: { ok: true, result: { marker: 'PRIMARY_DATA_PENDING' } },
      });

      socket.send(primaryNormal);
      socket.sendGuarded(revokedSecret, {
        isAuthorized: () => revokedAllowed,
        replacement: disabledReplacement,
      });
      socket.sendGuarded(keepReply, {
        isAuthorized: () => true,
        replacement: disabledReplacement,
      });
      await vi.advanceTimersByTimeAsync(30);
      expect(conn1BlockedOnce).toBe(true);

      await vi.advanceTimersByTimeAsync(11_000);
      conn2Open = true;
      transport.wake();
      await vi.advanceTimersByTimeAsync(50);

      revokedAllowed = false;
      conn1Gone = true;
      transport.wake();
      await vi.advanceTimersByTimeAsync(60);

      const conn1Wire = Buffer.concat(writesByConn.get(1) ?? []).toString('utf8');
      const conn2Wire = Buffer.concat(writesByConn.get(2) ?? []).toString('utf8');
      expect(conn1Wire).not.toContain('BIO_SECRET_MUST_NOT_LEAK');
      expect(conn2Wire).not.toContain('BIO_SECRET_MUST_NOT_LEAK');
      expect(conn2Wire.split('BIO_KEEP_ONCE').length - 1).toBe(1);
      expect(conn2Wire.split('REMOTE_TERMINAL_DISABLED').length - 1).toBe(1);
    } finally {
      socket.close();
      await transport.close();
    }

    for (const rejectMode of ['invalid-written-neg2', 'unadmitted-neg1'] as const) {
      let streamSeq = 0;
      let admitted = true;
      let failWrite = false;
      let ch: PeerChannel | null = null;
      const handedOff: unknown[] = [];

      const rejectEngine: NativeEnginePort = {
        async command<T>(command: Record<string, unknown>) {
          if (command.op === 'identity') {
            return {
              deviceId: host.deviceId,
              transportKey: host.transportKey,
              udpPort: null,
              features: ['binary-io'],
            } as T;
          }
          if (command.op === 'openStream') return ++streamSeq as T;
          return undefined as T;
        },
        async io(input: Uint8Array) {
          const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
          const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
            writes?: Array<[number, number, number]>;
            poll?: boolean;
          };
          const writes = decoded.writes ?? [];
          const written = writes.map(([, , len]) => {
            if (!failWrite) return 0;
            return rejectMode === 'invalid-written-neg2' ? -2 : -1;
          });
          const connections = failWrite ? [] : [{
            id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
            remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
            rttUs: 0, sent: 0, received: 0, rotations: 0,
          }];
          return encodeNativeIo(
            { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
            [],
          );
        },
        kick() {},
        async destroy() {},
      };

      const rejectTransport = await NativeTransport.create(rejectEngine, {
        admit: (k) => admitted && k === phoneKeyHex,
        onIncoming: (incoming) => { ch = incoming; },
        admittedPeers: () => (admitted ? [{ id: phoneKeyHex, relayId: phone.deviceId }] : []),
        relayIdOf: (k) => (k === phoneKeyHex ? phone.deviceId : undefined),
      }, [], true);
      try {
        await vi.advanceTimersByTimeAsync(30);
        expect(ch).not.toBeNull();
        ch!.onStreamReset?.((items) => { handedOff.push(...items); });
        ch!.send(Buffer.from('NORMAL_TRIGGER', 'utf8'));
        ch!.send(Buffer.from('GUARDED_NO_HANDOFF', 'utf8'), {
          isAuthorized: () => true,
          replacement: Buffer.from('NO_REPLACEMENT', 'utf8'),
        });
        await vi.advanceTimersByTimeAsync(20);
        failWrite = true;
        if (rejectMode === 'unadmitted-neg1') {
          let checks = 0;
          const origAdmits = rejectTransport.admits.bind(rejectTransport);
          vi.spyOn(rejectTransport, 'admits').mockImplementation((id) => {
            checks += 1;
            return checks === 0 ? origAdmits(id) : false;
          });
        }
        rejectTransport.wake();
        await vi.advanceTimersByTimeAsync(40);
        expect(handedOff).toHaveLength(0);
      } finally {
        await rejectTransport.close();
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(['zero-bytes', 'prefix-short-write'] as const)(
  'hands off incomplete scrubbed replacement frames across WASM SendStream and Native binary-io (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const parseDataFrames = (rawStreams: Map<number, Buffer[]>): Envelope[] => {
      const parsed: Envelope[] = [];
      for (const chunks of rawStreams.values()) {
        const joined = Buffer.concat(chunks);
        if (joined.length === 0 || joined[0] !== 0x44) continue;
        let pos = 1;
        while (pos + 4 <= joined.length) {
          const len = joined.readUInt32BE(pos);
          pos += 4;
          if (pos + len > joined.length) {
            throw new Error(`Truncated frame on replacement receiver: need ${len}, have ${joined.length - pos}`);
          }
          parsed.push(JSON.parse(joined.subarray(pos, pos + len).toString('utf8')) as Envelope);
          pos += len;
        }
        expect(pos).toBe(joined.length);
      }
      return parsed;
    };

    try {
      {
        const host = generateIdentity(`a-host-wasm-rep-${mode}`);
        const phone = generateIdentity(`z-phone-wasm-rep-${mode}`);
        const { root, bootstrap } = createPrivateNetwork(`WASM replacement ${mode}`, host);
        const phoneView = {
          certificate: issueCertificate(root, {
            networkId: bootstrap.networkId,
            subject: bootstrap.ownerCertificate.subject,
            identity: phone,
            role: 'member',
          }),
          name: 'Phone',
          online: true,
          remoteControlEnabled: true,
          capabilities: [],
        };
        const uplink = Object.assign(new EventEmitter(), {
          kind: 'agent-net' as const,
          devices: [phoneView],
          delegations: [],
          send() {},
          presence() {},
          onDatagram() {},
          close() {},
        });

        const makeWasmConn = (connId: number) => {
          let nextStreamId = 1;
          const ioBuf = new Uint8Array(65_536);
          const coreWritesByStream = new Map<number, Buffer[]>();
          let backpressureActive = false;
          let remainingBudget = 0;
          const sendStreams = new Map<number, SendStream>();
          const conn = Object.assign(new EventEmitter(), {
            id: connId,
            closed: false,
            remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
            sendStreams,
            endpoint: {
              schedule() {},
              call<T>(fn: (core: unknown, io: () => Uint8Array) => T): T {
                return fn({}, () => ioBuf);
              },
              now: () => Date.now() * 1000,
            },
            openStream() {
              const stream = new SendStream(conn as never, nextStreamId++);
              sendStreams.set(stream.id, stream);
              return stream;
            },
            peerAddress: () => ({ link: 1 }),
            stats: () => null,
            probe() {},
            measure() {},
            setPreferRelay() {},
            close() {
              if (conn.closed) return;
              conn.closed = true;
              conn.emit('close', 'dead');
            },
          });
          const drainCore = () => {
            const fakeCore = {
              conn_send(_cid: number, _now: number, streamId: number, len: number) {
                const data = ioBuf.subarray(0, len);
                if (streamId === 1 && backpressureActive) {
                  const take = Math.min(len, remainingBudget);
                  remainingBudget -= take;
                  if (take > 0) {
                    const list = coreWritesByStream.get(streamId) ?? [];
                    list.push(Buffer.from(data.subarray(0, take)));
                    coreWritesByStream.set(streamId, list);
                  }
                  return take;
                }
                const list = coreWritesByStream.get(streamId) ?? [];
                list.push(Buffer.from(data));
                coreWritesByStream.set(streamId, list);
                return len;
              },
              conn_finish: () => 1,
              conn_abandon: () => 0,
            };
            for (const stream of [...sendStreams.values()]) {
              stream.drain(fakeCore as never, () => ioBuf, Date.now() * 1000);
            }
          };
          return {
            conn,
            drainCore,
            coreWritesByStream,
            setBackpressure(budget: number) {
              backpressureActive = true;
              remainingBudget = budget;
            },
          };
        };

        const conn1 = makeWasmConn(1);
        const conn2 = makeWasmConn(2);
        const ch1 = new CoreChannel(conn1.conn as never, [], 60_000, () => false);
        const ch2 = new CoreChannel(conn2.conn as never, [], 60_000, () => false);
        let incomingHandler: ((ch: PeerChannel) => void) | null = null;
        const socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (opts) => {
              incomingHandler = opts.onIncoming;
              return {
                id: 'local',
                dial: {},
                connect: async () => ch1,
                close: async () => undefined,
              };
            },
          },
        });
        try {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello',
            payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
          }));
          await vi.advanceTimersByTimeAsync(20);
          conn1.drainCore();
          conn1.setBackpressure(mode === 'zero-bytes' ? 0 : 48);

          let allowed = true;
          const reqId = `req-wasm-scrub-${mode}`;
          const secret = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: true, result: { output: 'WASM_SECRET_OUTPUT_ZERO_LEAK' } },
          });
          const disabled = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
          });
          socket.sendGuarded(secret, { isAuthorized: () => allowed, replacement: disabled });

          allowed = false;
          socket.scrubUnauthorizedPending();
          conn1.drainCore();

          await vi.advanceTimersByTimeAsync(11_000);
          incomingHandler!(ch2);
          conn1.conn.close();
          conn2.drainCore();

          const conn1Raw = Buffer.concat(conn1.coreWritesByStream.get(1) ?? []).toString('utf8');
          expect(conn1Raw).not.toContain('WASM_SECRET_OUTPUT_ZERO_LEAK');

          const conn2Frames = parseDataFrames(conn2.coreWritesByStream);
          expect(JSON.stringify(conn2Frames)).not.toContain('WASM_SECRET_OUTPUT_ZERO_LEAK');
          const disabledReplies = conn2Frames.filter(
            (f) => f.kind === 'invoke-result' && f.id === reqId
              && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
          );
          expect(disabledReplies).toHaveLength(1);
        } finally {
          socket.close();
        }
      }

      {
        const host = generateIdentity(`a-host-nat-rep-${mode}`);
        const phone = generateIdentity(`z-phone-nat-rep-${mode}`);
        const { root, bootstrap } = createPrivateNetwork(`Native replacement ${mode}`, host);
        const phoneView = {
          certificate: issueCertificate(root, {
            networkId: bootstrap.networkId,
            subject: bootstrap.ownerCertificate.subject,
            identity: phone,
            role: 'member',
          }),
          name: 'Phone',
          online: true,
          remoteControlEnabled: true,
          capabilities: [],
        };
        const uplink = Object.assign(new EventEmitter(), {
          kind: 'agent-net' as const,
          devices: [phoneView],
          delegations: [],
          send() {},
          presence() {},
          onDatagram() {},
          close() {},
        });

        let nextStream = 0;
        const conn1Streams = new Map<number, Buffer[]>();
        const conn2Streams = new Map<number, Buffer[]>();
        let conn1ReplacementBudget = 1_000_000;
        let conn1BackpressureActive = false;
        let conn1Gone = false;
        let conn2Open = false;
        let conn2ControlSent = false;

        const engine: NativeEnginePort = {
          async command<T>(command: Record<string, unknown>) {
            if (command.op === 'identity') {
              return {
                deviceId: host.deviceId,
                transportKey: host.transportKey,
                udpPort: null,
                features: ['binary-io'],
              } as T;
            }
            if (command.op === 'openStream') return ++nextStream as T;
            if (command.op === 'write') {
              const buf = Buffer.from(command.data as string, 'base64url');
              const target = command.id === 1 ? conn1Streams : conn2Streams;
              const streamId = command.stream as number;
              const list = target.get(streamId) ?? [];
              list.push(buf);
              target.set(streamId, list);
              return buf.length as T;
            }
            if (command.op === 'dial') return 1 as T;
            return undefined as T;
          },
          async io(input: Uint8Array) {
            const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
            const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
              writes?: Array<[number, number, number]>;
              poll?: boolean;
            };
            const inputPayload = input.subarray(4 + headerLen);
            const writes = decoded.writes ?? [];
            let offset = 0;
            const written: number[] = [];
            const shortStreams = new Set<string>();
            for (const [connId, streamId, len] of writes) {
              const slice = inputPayload.subarray(offset, offset + len);
              offset += len;
              const streamKey = `${connId}:${streamId}`;
              if (shortStreams.has(streamKey)) {
                written.push(0);
                continue;
              }
              if (connId === 1 && conn1Gone) {
                written.push(-1);
                continue;
              }
              if (connId === 1 && conn1BackpressureActive) {
                const take = Math.min(len, conn1ReplacementBudget);
                conn1ReplacementBudget -= take;
                if (take > 0) {
                  const list = conn1Streams.get(streamId) ?? [];
                  list.push(Buffer.from(slice.subarray(0, take)));
                  conn1Streams.set(streamId, list);
                }
                if (take < len) shortStreams.add(streamKey);
                written.push(take);
                continue;
              }
              const target = connId === 1 ? conn1Streams : conn2Streams;
              const list = target.get(streamId) ?? [];
              list.push(Buffer.from(slice));
              target.set(streamId, list);
              written.push(len);
            }
            const pollChunks: Uint8Array[] = [];
            const connections: Array<Record<string, unknown>> = [];
            if (decoded.poll) {
              if (!conn1Gone) {
                connections.push({
                  id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
                  remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
                  rttUs: 0, sent: 0, received: 0, rotations: 0,
                });
              }
              if (conn2Open) {
                const events = [];
                const data = [];
                if (!conn2ControlSent) {
                  conn2ControlSent = true;
                  const ctrl = Buffer.concat([Buffer.of(0x43), Buffer.from('{"dataReset":true}\n', 'utf8')]);
                  pollChunks.push(ctrl);
                  events.push({ kind: 'open', stream: 200 });
                  data.push({ stream: 200, len: ctrl.length });
                }
                connections.push({
                  id: 2, established: true, dead: false, closedByPeer: false, unacked: false,
                  remoteKey: phone.transportKey, path: { link: 0 }, events, data,
                  rttUs: 0, sent: 0, received: 0, rotations: 0,
                });
              }
            }
            return encodeNativeIo(
              { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
              pollChunks,
            );
          },
          kick() {},
          async destroy() {},
        };

        let transport!: NativeTransport;
        const socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (opts) => {
              transport = await NativeTransport.create(engine, opts, [], true);
              return transport;
            },
          },
        });
        try {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello',
            payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
          }));
          await vi.advanceTimersByTimeAsync(50);

          conn1BackpressureActive = true;
          conn1ReplacementBudget = mode === 'zero-bytes' ? 0 : 48;

          let allowed = true;
          const reqId = `req-native-scrub-${mode}`;
          const secret = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: true, result: { output: 'NATIVE_SECRET_OUTPUT_ZERO_LEAK' } },
          });
          const disabled = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
          });
          socket.sendGuarded(secret, { isAuthorized: () => allowed, replacement: disabled });

          allowed = false;
          socket.scrubUnauthorizedPending();
          transport.wake();
          await vi.advanceTimersByTimeAsync(30);

          await vi.advanceTimersByTimeAsync(11_000);
          conn2Open = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(40);

          conn1Gone = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(60);

          const conn1Raw = Buffer.concat([...conn1Streams.values()].flat()).toString('utf8');
          expect(conn1Raw).not.toContain('NATIVE_SECRET_OUTPUT_ZERO_LEAK');

          const conn2Frames = parseDataFrames(conn2Streams);
          expect(JSON.stringify(conn2Frames)).not.toContain('NATIVE_SECRET_OUTPUT_ZERO_LEAK');
          const disabledReplies = conn2Frames.filter(
            (f) => f.kind === 'invoke-result' && f.id === reqId
              && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
          );
          expect(disabledReplies).toHaveLength(1);
        } finally {
          socket.close();
          await transport.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it('isolates afterWrites CONNECTION_CLOSED on one peer without tearing down other healthy peers in binary-io', async () => {
  vi.useFakeTimers();
  try {
    const local = generateIdentity('a-host-iso');
    const peerA = generateIdentity('b-peer-a');
    const peerB = generateIdentity('c-peer-b');
    const peerAHex = Buffer.from(peerA.transportKey, 'base64url').toString('hex');
    const peerBHex = Buffer.from(peerB.transportKey, 'base64url').toString('hex');

    let nextStream = 0;
    let conn1Dead = false;
    let finishThrownForConn1 = false;
    let peerBInboundPending: Uint8Array | null = null;
    const peerBWritten: Buffer[] = [];

    const engine: NativeEnginePort = {
      async command<T>(command: Record<string, unknown>) {
        if (command.op === 'identity') {
          return {
            deviceId: local.deviceId,
            transportKey: local.transportKey,
            udpPort: null,
            features: ['binary-io'],
          } as T;
        }
        if (command.op === 'openStream') return ++nextStream as T;
        if (command.op === 'finish' && command.id === 1) {
          conn1Dead = true;
          finishThrownForConn1 = true;
          throw new Error('CONNECTION_CLOSED');
        }
        return undefined as T;
      },
      async io(input: Uint8Array) {
        const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
        const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
          writes?: Array<[number, number, number]>;
          poll?: boolean;
        };
        const inputPayload = input.subarray(4 + headerLen);
        const writes = decoded.writes ?? [];
        let offset = 0;
        const written: number[] = [];
        for (const [connId, , len] of writes) {
          const slice = inputPayload.subarray(offset, offset + len);
          offset += len;
          if (connId === 2) peerBWritten.push(Buffer.from(slice));
          written.push(len);
        }
        const pollChunks: Uint8Array[] = [];
        const connections: Array<Record<string, unknown>> = [];
        if (decoded.poll) {
          if (!conn1Dead) {
            connections.push({
              id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
              remoteKey: peerA.transportKey, path: { link: 0 }, events: [], data: [],
              rttUs: 0, sent: 0, received: 0, rotations: 0,
            });
          }
          const bEvents = [];
          const bData = [];
          if (peerBInboundPending) {
            const payload = peerBInboundPending;
            peerBInboundPending = null;
            pollChunks.push(payload);
            bEvents.push({ kind: 'open', stream: 500 });
            bData.push({ stream: 500, len: payload.length });
          }
          connections.push({
            id: 2, established: true, dead: false, closedByPeer: false, unacked: false,
            remoteKey: peerB.transportKey, path: { link: 0 }, events: bEvents, data: bData,
            rttUs: 0, sent: 0, received: 0, rotations: 0,
          });
        }
        return encodeNativeIo(
          { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
          pollChunks,
        );
      },
      kick() {},
      async destroy() {},
    };

    const incoming = new Map<string, PeerChannel>();
    const transport = await NativeTransport.create(engine, {
      admit: (k) => k === peerAHex || k === peerBHex,
      onIncoming: (ch) => { incoming.set(ch.remoteId, ch); },
      admittedPeers: () => [
        { id: peerAHex, relayId: peerA.deviceId },
        { id: peerBHex, relayId: peerB.deviceId },
      ],
      relayIdOf: (k) => (k === peerAHex ? peerA.deviceId : k === peerBHex ? peerB.deviceId : undefined),
    }, [], true);

    try {
      await vi.advanceTimersByTimeAsync(40);
      const chA = incoming.get(peerAHex);
      const chB = incoming.get(peerBHex);
      expect(chA).toBeDefined();
      expect(chB).toBeDefined();

      let chAClosed = false;
      let chBClosed = false;
      const chBReceived: string[] = [];
      chA!.onClose(() => { chAClosed = true; });
      chB!.onClose(() => { chBClosed = true; });
      chB!.onData((bytes) => { chBReceived.push(Buffer.from(bytes).toString('utf8')); });

      chA!.send(Buffer.from('PEER_A_LAST_FRAME', 'utf8'));
      chA!.close({ drain: true });
      transport.wake();
      await vi.advanceTimersByTimeAsync(80);

      expect(finishThrownForConn1).toBe(true);
      expect(chAClosed).toBe(true);
      expect(chBClosed).toBe(false);

      chB!.send(Buffer.from('PEER_B_AFTER_A_CRASH', 'utf8'));
      peerBInboundPending = Buffer.concat([Buffer.of(0x44), Buffer.from('PEER_B_INBOUND_OK', 'utf8')]);
      transport.wake();
      await vi.advanceTimersByTimeAsync(60);

      expect(chBClosed).toBe(false);
      expect(Buffer.concat(peerBWritten).toString('utf8')).toContain('PEER_B_AFTER_A_CRASH');
      expect(chBReceived.join('')).toContain('PEER_B_INBOUND_OK');
    } finally {
      await transport.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(['zero-bytes', 'prefix-short-write'] as const)(
  'preserves handoffOnClose from socket.pending scrub through adopt and redial across WASM and Native (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const parseDataFrames = (rawStreams: Map<number, Buffer[]>): Envelope[] => {
      const parsed: Envelope[] = [];
      for (const chunks of rawStreams.values()) {
        const joined = Buffer.concat(chunks);
        if (joined.length === 0 || joined[0] !== 0x44) continue;
        let pos = 1;
        while (pos + 4 <= joined.length) {
          const len = joined.readUInt32BE(pos);
          pos += 4;
          if (pos + len > joined.length) {
            throw new Error(`Truncated frame on redial receiver: need ${len}, have ${joined.length - pos}`);
          }
          parsed.push(JSON.parse(joined.subarray(pos, pos + len).toString('utf8')) as Envelope);
          pos += len;
        }
        expect(pos).toBe(joined.length);
      }
      return parsed;
    };

    try {
      {
        const host = generateIdentity(`a-host-pend-wasm-${mode}`);
        const phone = generateIdentity(`z-phone-pend-wasm-${mode}`);
        const { root, bootstrap } = createPrivateNetwork(`Pending scrub WASM ${mode}`, host);
        const phoneView = {
          certificate: issueCertificate(root, {
            networkId: bootstrap.networkId,
            subject: bootstrap.ownerCertificate.subject,
            identity: phone,
            role: 'member',
          }),
          name: 'Phone',
          online: true,
          remoteControlEnabled: true,
          capabilities: [],
        };
        const uplink = Object.assign(new EventEmitter(), {
          kind: 'agent-net' as const,
          devices: [phoneView],
          delegations: [],
          send() {},
          presence() {},
          onDatagram() {},
          close() {},
        });

        const makeWasmConn = (connId: number, limitReplacementTo: number | null) => {
          let nextStreamId = 1;
          const ioBuf = new Uint8Array(65_536);
          const coreWritesByStream = new Map<number, Buffer[]>();
          const sendStreams = new Map<number, SendStream>();
          let remainingBudget = limitReplacementTo ?? 0;
          let seenPresence = false;
          const conn = Object.assign(new EventEmitter(), {
            id: connId,
            closed: false,
            remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
            sendStreams,
            endpoint: {
              schedule() {},
              call<T>(fn: (core: unknown, io: () => Uint8Array) => T): T {
                return fn({}, () => ioBuf);
              },
              now: () => Date.now() * 1000,
            },
            openStream() {
              const stream = new SendStream(conn as never, nextStreamId++);
              sendStreams.set(stream.id, stream);
              return stream;
            },
            peerAddress: () => ({ link: 1 }),
            stats: () => null,
            probe() {},
            measure() {},
            setPreferRelay() {},
            close() {
              if (conn.closed) return;
              conn.closed = true;
              conn.emit('close', 'dead');
            },
          });
          const drainCore = () => {
            const fakeCore = {
              conn_send(_cid: number, _now: number, streamId: number, len: number) {
                const data = ioBuf.subarray(0, len);
                if (streamId === 1 && limitReplacementTo !== null) {
                  const text = Buffer.from(data).toString('utf8');
                  if ((len === 1 && data[0] === 0x44) || (!seenPresence && text.includes('presence-changed'))) {
                    if (text.includes('presence-changed')) seenPresence = true;
                    const list = coreWritesByStream.get(streamId) ?? [];
                    list.push(Buffer.from(data));
                    coreWritesByStream.set(streamId, list);
                    return len;
                  }
                  const take = Math.min(len, remainingBudget);
                  remainingBudget -= take;
                  if (take > 0) {
                    const list = coreWritesByStream.get(streamId) ?? [];
                    list.push(Buffer.from(data.subarray(0, take)));
                    coreWritesByStream.set(streamId, list);
                  }
                  return take;
                }
                const list = coreWritesByStream.get(streamId) ?? [];
                list.push(Buffer.from(data));
                coreWritesByStream.set(streamId, list);
                return len;
              },
              conn_finish: () => 1,
              conn_abandon: () => 0,
            };
            for (const stream of [...sendStreams.values()]) {
              stream.drain(fakeCore as never, () => ioBuf, Date.now() * 1000);
            }
          };
          return { conn, drainCore, coreWritesByStream };
        };

        const conn1 = makeWasmConn(1, mode === 'zero-bytes' ? 0 : 48);
        const conn2 = makeWasmConn(2, null);
        const ch1 = new CoreChannel(conn1.conn as never, [], 60_000, () => false);
        const ch2 = new CoreChannel(conn2.conn as never, [], 60_000, () => false);
        let resolveFirstDial: ((ch: PeerChannel) => void) | null = null;
        let dialCount = 0;

        const socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async () => ({
              id: 'local',
              dial: {},
              connect: async () => {
                dialCount += 1;
                if (dialCount === 1) {
                  return new Promise<PeerChannel>((resolve) => { resolveFirstDial = resolve; });
                }
                return ch2;
              },
              close: async () => undefined,
            }),
          },
        });
        try {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello',
            payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
          }));
          await vi.advanceTimersByTimeAsync(10);
          expect(resolveFirstDial).not.toBeNull();

          let allowed = true;
          const reqId = `req-pend-wasm-${mode}`;
          const secret = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: true, result: { output: 'PENDING_WASM_SECRET_ZERO_LEAK' } },
          });
          const disabled = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
          });
          socket.sendGuarded(secret, { isAuthorized: () => allowed, replacement: disabled });

          allowed = false;
          socket.scrubUnauthorizedPending();

          resolveFirstDial!(ch1);
          await vi.advanceTimersByTimeAsync(10);

          conn1.drainCore();
          conn1.conn.close();
          await vi.advanceTimersByTimeAsync(20);
          expect(dialCount).toBe(2);
          conn2.drainCore();

          const conn1Raw = Buffer.concat(conn1.coreWritesByStream.get(1) ?? []).toString('utf8');
          expect(conn1Raw).not.toContain('PENDING_WASM_SECRET_ZERO_LEAK');

          const conn2Frames = parseDataFrames(conn2.coreWritesByStream);
          expect(JSON.stringify(conn2Frames)).not.toContain('PENDING_WASM_SECRET_ZERO_LEAK');
          const disabledReplies = conn2Frames.filter(
            (f) => f.kind === 'invoke-result' && f.id === reqId
              && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
          );
          expect(disabledReplies).toHaveLength(1);
        } finally {
          socket.close();
        }
      }

      {
        const host = generateIdentity(`a-host-pend-nat-${mode}`);
        const phone = generateIdentity(`z-phone-pend-nat-${mode}`);
        const { root, bootstrap } = createPrivateNetwork(`Pending scrub Native ${mode}`, host);
        const phoneView = {
          certificate: issueCertificate(root, {
            networkId: bootstrap.networkId,
            subject: bootstrap.ownerCertificate.subject,
            identity: phone,
            role: 'member',
          }),
          name: 'Phone',
          online: true,
          remoteControlEnabled: true,
          capabilities: [],
        };
        const uplink = Object.assign(new EventEmitter(), {
          kind: 'agent-net' as const,
          devices: [phoneView],
          delegations: [],
          send() {},
          presence() {},
          onDatagram() {},
          close() {},
        });

        let nextStream = 0;
        let nextConnId = 0;
        const conn1Streams = new Map<number, Buffer[]>();
        const conn2Streams = new Map<number, Buffer[]>();
        let conn1Established = false;
        let conn1Gone = false;
        let conn2Established = false;
        let conn1SeenPresence = false;
        let conn1Budget = mode === 'zero-bytes' ? 0 : 48;

        const engine: NativeEnginePort = {
          async command<T>(command: Record<string, unknown>) {
            if (command.op === 'identity') {
              return {
                deviceId: host.deviceId,
                transportKey: host.transportKey,
                udpPort: null,
                features: ['binary-io'],
              } as T;
            }
            if (command.op === 'openStream') return ++nextStream as T;
            if (command.op === 'write') {
              const buf = Buffer.from(command.data as string, 'base64url');
              const target = command.id === 1 ? conn1Streams : conn2Streams;
              const streamId = command.stream as number;
              const list = target.get(streamId) ?? [];
              list.push(buf);
              target.set(streamId, list);
              return buf.length as T;
            }
            if (command.op === 'connect') {
              const id = ++nextConnId;
              if (id === 2) conn2Established = true;
              return id as T;
            }
            return undefined as T;
          },
          async io(input: Uint8Array) {
            const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
            const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
              writes?: Array<[number, number, number]>;
              poll?: boolean;
            };
            const inputPayload = input.subarray(4 + headerLen);
            const writes = decoded.writes ?? [];
            let offset = 0;
            const written: number[] = [];
            const shortStreams = new Set<string>();
            for (const [connId, streamId, len] of writes) {
              const slice = inputPayload.subarray(offset, offset + len);
              offset += len;
              const streamKey = `${connId}:${streamId}`;
              if (shortStreams.has(streamKey)) {
                written.push(0);
                continue;
              }
              if (connId === 1 && conn1Gone) {
                written.push(-1);
                continue;
              }
              if (connId === 1) {
                const text = Buffer.from(slice).toString('utf8');
                if (!conn1SeenPresence && (text.includes('presence-changed') || text.includes('candidates') || text.includes('dataReset'))) {
                  if (text.includes('presence-changed')) conn1SeenPresence = true;
                  const list = conn1Streams.get(streamId) ?? [];
                  list.push(Buffer.from(slice));
                  conn1Streams.set(streamId, list);
                  written.push(len);
                  continue;
                }
                const take = Math.min(len, conn1Budget);
                conn1Budget -= take;
                if (take > 0) {
                  const list = conn1Streams.get(streamId) ?? [];
                  list.push(Buffer.from(slice.subarray(0, take)));
                  conn1Streams.set(streamId, list);
                }
                if (take < len) shortStreams.add(streamKey);
                written.push(take);
                continue;
              }
              const list = conn2Streams.get(streamId) ?? [];
              list.push(Buffer.from(slice));
              conn2Streams.set(streamId, list);
              written.push(len);
            }
            const connections: Array<Record<string, unknown>> = [];
            if (decoded.poll) {
              if (nextConnId >= 1 && !conn1Gone) {
                connections.push({
                  id: 1, established: conn1Established, dead: false, closedByPeer: false, unacked: false,
                  remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
                  rttUs: 0, sent: 0, received: 0, rotations: 0,
                });
              }
              if (nextConnId >= 2) {
                connections.push({
                  id: 2, established: conn2Established, dead: false, closedByPeer: false, unacked: false,
                  remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
                  rttUs: 0, sent: 0, received: 0, rotations: 0,
                });
              }
            }
            return encodeNativeIo(
              { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
              [],
            );
          },
          kick() {},
          async destroy() {},
        };

        let transport!: NativeTransport;
        const socket = await AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (opts) => {
              transport = await NativeTransport.create(engine, opts, [], true);
              return transport;
            },
          },
        });
        try {
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello',
            payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
          }));
          await vi.advanceTimersByTimeAsync(50);
          expect(nextConnId).toBe(1);

          let allowed = true;
          const reqId = `req-pend-nat-${mode}`;
          const secret = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: true, result: { output: 'PENDING_NAT_SECRET_ZERO_LEAK' } },
          });
          const disabled = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: reqId,
            dst: phone.deviceId,
            payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
          });
          socket.sendGuarded(secret, { isAuthorized: () => allowed, replacement: disabled });

          allowed = false;
          socket.scrubUnauthorizedPending();

          conn1Established = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(40);

          conn1Gone = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(80);
          expect(nextConnId).toBe(2);

          const conn1Raw = Buffer.concat([...conn1Streams.values()].flat()).toString('utf8');
          expect(conn1Raw).not.toContain('PENDING_NAT_SECRET_ZERO_LEAK');

          const conn2Frames = parseDataFrames(conn2Streams);
          expect(JSON.stringify(conn2Frames)).not.toContain('PENDING_NAT_SECRET_ZERO_LEAK');
          const disabledReplies = conn2Frames.filter(
            (f) => f.kind === 'invoke-result' && f.id === reqId
              && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
          );
          expect(disabledReplies).toHaveLength(1);
        } finally {
          socket.close();
          await transport.close();
        }
      }

      {
        const host = generateIdentity(`a-host-nonrel-wasm-${mode}`);
        const phone = generateIdentity(`z-phone-nonrel-wasm-${mode}`);
        const { root, bootstrap } = createPrivateNetwork(`Non-reliable presanitized WASM ${mode}`, host);
        const phoneView = {
          certificate: issueCertificate(root, {
            networkId: bootstrap.networkId,
            subject: bootstrap.ownerCertificate.subject,
            identity: phone,
            role: 'member',
          }),
          name: 'LegacyPhone',
          online: true,
          remoteControlEnabled: true,
          capabilities: [],
        };
        const uplink = Object.assign(new EventEmitter(), {
          kind: 'agent-net' as const,
          devices: [phoneView],
          delegations: [],
          send() {},
          presence() {},
          onDatagram() {},
          close() {},
        });

        const makeWasmConn = (connId: number, limitReplacementTo: number | null) => {
          let nextStreamId = 1;
          const ioBuf = new Uint8Array(65_536);
          const coreWritesByStream = new Map<number, Buffer[]>();
          const sendStreams = new Map<number, SendStream>();
          let remainingBudget = limitReplacementTo ?? 0;
          let acceptedOnReplacement = 0;
          let attemptedReplacement = false;
          const conn = Object.assign(new EventEmitter(), {
            id: connId,
            closed: false,
            remotePublicKey: Buffer.from(phone.transportKey, 'base64url'),
            sendStreams,
            endpoint: {
              schedule() {},
              call<T>(fn: (core: unknown, io: () => Uint8Array) => T): T {
                return fn({}, () => ioBuf);
              },
              now: () => Date.now() * 1000,
            },
            openStream() {
              const stream = new SendStream(conn as never, nextStreamId++);
              sendStreams.set(stream.id, stream);
              return stream;
            },
            peerAddress: () => ({ link: 1 }),
            stats: () => null,
            probe() {},
            measure() {},
            setPreferRelay() {},
            close() {
              if (conn.closed) return;
              conn.closed = true;
              conn.emit('close', 'dead');
            },
          });
          const drainCore = () => {
            const fakeCore = {
              conn_send(_cid: number, _now: number, streamId: number, len: number) {
                const data = ioBuf.subarray(0, len);
                if (streamId === 1 && limitReplacementTo !== null) {
                  const text = Buffer.from(data).toString('utf8');
                  if (text.includes('REMOTE_TERMINAL_DISABLED') || attemptedReplacement) {
                    attemptedReplacement = true;
                    const take = Math.min(len, remainingBudget);
                    remainingBudget -= take;
                    acceptedOnReplacement += take;
                    if (take > 0) {
                      const list = coreWritesByStream.get(streamId) ?? [];
                      list.push(Buffer.from(data.subarray(0, take)));
                      coreWritesByStream.set(streamId, list);
                    }
                    return take;
                  }
                }
                const list = coreWritesByStream.get(streamId) ?? [];
                list.push(Buffer.from(data));
                coreWritesByStream.set(streamId, list);
                return len;
              },
              conn_finish: () => 1,
              conn_abandon: () => 0,
            };
            for (const stream of [...sendStreams.values()]) {
              stream.drain(fakeCore as never, () => ioBuf, Date.now() * 1000);
            }
          };
          return {
            conn,
            drainCore,
            coreWritesByStream,
            stats: () => ({ attemptedReplacement, acceptedOnReplacement }),
          };
        };

        const conn1 = makeWasmConn(1, mode === 'zero-bytes' ? 0 : 48);
        const conn2 = makeWasmConn(2, null);
        const ch1 = new CoreChannel(conn1.conn as never, [], 60_000, () => false);
        const ch2 = new CoreChannel(conn2.conn as never, [], 60_000, () => false);
        let dialCount = 0;

        const client = new DeviceLinkClient({
          getWsUrl: () => 'wss://agent-net.local',
          getToken: async () => 'tok',
          getHello: () => ({
            deviceId: host.deviceId,
            deviceName: 'Host',
            platform: 'darwin',
            appVersion: '1.0.0',
            remoteControlEnabled: true,
            busy: false,
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          }),
          createWebSocket: async () => AgentNetSocket.openWithBindings({
            userId: bootstrap.ownerCertificate.subject,
            client: {
              base: 'https://relay.example.test',
              rootPublicKey: bootstrap.rootPublicKey,
              certificate: bootstrap.ownerCertificate,
              identity: host,
              connect: async () => uplink,
            },
            bindings: {
              verifyCertificate,
              createTransport: async () => ({
                id: 'local',
                dial: {},
                connect: async () => {
                  dialCount += 1;
                  return dialCount === 1 ? ch1 : ch2;
                },
                close: async () => undefined,
              }),
            },
          }),
        });
        try {
          client.start();
          await vi.advanceTimersByTimeAsync(20);
          expect(dialCount).toBe(1);
          conn1.drainCore();

          const reqId = `req-nonrel-wasm-${mode}`;
          client.sendInvokeResult(
            phone.deviceId,
            reqId,
            { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' } },
            { isAuthorized: () => true, handoffOnClose: true },
          );
          conn1.drainCore();
          expect(conn1.stats().attemptedReplacement).toBe(true);
          expect(conn1.stats().acceptedOnReplacement).toBe(mode === 'zero-bytes' ? 0 : 48);

          conn1.conn.close();
          await vi.advanceTimersByTimeAsync(20);
          expect(dialCount).toBe(2);
          conn2.drainCore();

          const conn2Frames = parseDataFrames(conn2.coreWritesByStream);
          const disabledReplies = conn2Frames.filter(
            (f) => f.kind === 'invoke-result' && f.id === reqId
              && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
          );
          expect(disabledReplies).toHaveLength(1);
        } finally {
          client.stop();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it('fires session v2 onDrain when lane queues flush and when native core buffered bytes drop', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('native-drain'), remote = generateIdentity('remote-drain');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let coreBuffered = 0;
  let acceptWrites = false;
  let inbound: { events: unknown[]; data: Array<{ stream: number; data: string }> } = {
    events: [{ kind: 'open', stream: 71 }],
    data: [{
      stream: 71,
      data: Buffer.from([
        0x43,
        ...Buffer.from(JSON.stringify({ session: ['agent-net-session-v1', 'agent-net-session-v2'] }) + '\n'),
      ]).toString('base64url'),
    }],
  };
  let laneStreamId = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return {
          deviceId: local.deviceId,
          transportKey: local.transportKey,
          udpPort: null,
          features: ['stream-levels', 'stream-retired', 'probe-grants'],
        } as T;
      }
      if (command.op === 'poll') {
        const value = {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: remote.transportKey,
            ...inbound,
            buffered: laneStreamId > 0 && coreBuffered > 0 ? [[laneStreamId, coreBuffered]] : [],
            rttUs: 0,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        };
        inbound = { events: [], data: [] };
        return value as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        if (bytes[0] === 0x31) laneStreamId = command.stream as number;
        if (!acceptWrites && laneStreamId === command.stream) return 0 as T;
        if (laneStreamId === command.stream) coreBuffered += bytes.length;
        return bytes.length as T;
      }
      if (command.op === 'abandon') return 0 as T;
      return undefined as T;
    },
    async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      onIncoming: (channel) => { channels.push(channel); },
    });
    await vi.advanceTimersByTimeAsync(100);
    const channel = channels[0]!;
    channel.declareSessions!(['agent-net-session-v2']);
    const wire = channel.sessionWire!()!;
    wire.write('normal', new Uint8Array([0x01]));
    acceptWrites = true;
    await vi.advanceTimersByTimeAsync(40);
    coreBuffered = 0;
    await vi.advanceTimersByTimeAsync(40);
    acceptWrites = false;

    let drains = 0;
    wire.onDrain!(() => { drains += 1; });

    wire.write('normal', new Uint8Array(64_000).fill(0x42));
    expect(wire.bufferedAmount).toBeGreaterThanOrEqual(64_000);
    await vi.advanceTimersByTimeAsync(20);
    expect(drains).toBe(0);

    acceptWrites = true;
    await vi.advanceTimersByTimeAsync(40);
    expect(drains).toBeGreaterThanOrEqual(1);
    const afterQueueFlush = drains;

    coreBuffered = 0;
    await vi.advanceTimersByTimeAsync(40);
    expect(drains).toBeGreaterThan(afterQueueFlush);
    expect(wire.bufferedAmount).toBe(0);

    const beforeClose = drains;
    channel.close();
    await vi.advanceTimersByTimeAsync(40);
    expect(drains).toBe(beforeClose);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('notifies PathRouter and WebRTC of a direct stall and offers once after the hold', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-stall'), remote = generateIdentity('remote-stall');
  const { root, bootstrap } = createPrivateNetwork('Direct stall WebRTC', local);
  const certificate = issueCertificate(root, {
    networkId: bootstrap.networkId,
    subject: bootstrap.ownerCertificate.subject,
    identity: remote,
    role: 'member',
  });
  const device = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [device],
    delegations: [],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let direct = true;
  const offer = vi.fn(async () => 'v=0\r\n');
  let nextStream = 0;
  const ops: Array<{ op: string; prefer?: boolean }> = [];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      ops.push({ op: command.op as string, prefer: command.prefer as boolean | undefined });
      let result: unknown;
      if (command.op === 'identity') {
        result = { deviceId: local.deviceId, transportKey: local.transportKey, udpPort: 41000, features: ['path-routing', 'stream-levels', 'stream-retired', 'probe-grants'] };
      }
      if (command.op === 'poll') {
        result = {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: false,
            remoteKey: remote.transportKey,
            path: direct ? { address: '198.51.100.10', port: 41000 } : { link: 1 },
            events: [],
            data: [],
            rttUs: 20_000,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        };
      }
      if (command.op === 'openStream') result = ++nextStream;
      if (command.op === 'write') result = Buffer.from(command.data as string, 'base64url').length;
      return result as T;
    },
    async destroy() {},
  };
  let socket: AgentNetSocket | undefined, transport: NativeTransport | undefined;
  try {
    socket = await AgentNetSocket.openWithBindings({
      client: {
        base: 'https://relay.example.test',
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate,
        identity: local,
        connect: async () => uplink,
      },
      userId: bootstrap.ownerCertificate.subject,
      bindings: {
        verifyCertificate,
        async createTransport(options) {
          transport = await NativeTransport.create(engine, {
            ...options,
            webrtcRole: 'initiator',
            webrtcRuntime: { create: () => ({
              offer, accept: async () => '', answer: async () => {}, send: () => true, close() {},
            }) },
          }, undefined, true);
          return transport;
        },
      },
    });
    await vi.advanceTimersByTimeAsync(20);
    const overlay = transport!.webrtcOverlay!;
    const noteDirectStall = vi.spyOn(overlay, 'noteDirectStall');
    overlay.onControl(remote.deviceId, { rtc: ['webrtc-datagram-v1', 'webrtc-responder-v1'] });
    expect(socket.peerSnapshot(remote.deviceId, 'passive')?.path).toBe('direct');
    ops.length = 0;

    socket.directStalled(remote.deviceId);
    await vi.advanceTimersByTimeAsync(20);

    expect(ops.some((entry) => entry.op === 'preferRelay' && entry.prefer === true)).toBe(true);
    expect(ops.some((entry) => entry.op === 'probe')).toBe(true);
    expect(noteDirectStall).toHaveBeenCalledExactlyOnceWith(remote.deviceId);

    direct = false;
    await vi.advanceTimersByTimeAsync(29_970);
    expect(socket.peerSnapshot(remote.deviceId, 'passive')?.path).toBe('relay');
    expect(offer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(ops.filter(item => item.op === 'preferRelay').at(-1)?.prefer).toBe(false);
    expect(offer).toHaveBeenCalledTimes(1);
  } finally {
    socket?.close();
    await transport?.close();
    vi.useRealTimers();
  }
});

it('does not tight-poll io at 8ms while guarded writes await peer dataReset capability or when relay UDP sync is unsupported', async () => {
  vi.useFakeTimers();
  const host = generateIdentity('host-no-spin');
  const peer = generateIdentity('peer-no-spin');
  const peerKeyHex = Buffer.from(peer.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let nativeCh: PeerChannel | null = null;
  let ioWaitCalls: number[] = [];
  let authorized = true;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const encodeBinaryPoll = (written: number[], connections: unknown[]) => {
    const header = encoder.encode(JSON.stringify({
      ok: true,
      value: {
        written,
        poll: { packets: [], connections },
      },
    }));
    const out = new Uint8Array(4 + header.length);
    new DataView(out.buffer).setUint32(0, header.length, true);
    out.set(header, 4);
    return out;
  };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return {
          deviceId: host.deviceId,
          transportKey: host.transportKey,
          udpPort: null,
          features: ['binary-io'],
        } as T;
      }
      if (command.op === 'openStream') return (++nextStream) as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      return undefined as T;
    },
    async io(input, waitMs = 0) {
      const headerLen = new DataView(input.buffer, input.byteOffset, 4).getUint32(0, true);
      const req = JSON.parse(decoder.decode(input.subarray(4, 4 + headerLen))) as { writes?: Array<[number, number, number]> };
      const written = (req.writes ?? []).map(([, , len]) => len);
      if (waitMs > 0) {
        ioWaitCalls.push(waitMs);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      return encodeBinaryPoll(written, [{
        id: 1,
        established: true,
        dead: false,
        closedByPeer: false,
        unacked: false,
        remoteKey: peer.transportKey,
        events: [],
        data: [],
        rttUs: 10_000,
        sent: 0,
        received: 0,
        rotations: 0,
      }]);
    },
    async destroy() {},
  };
  const transport = await NativeTransport.create(engine, {
    admit: (candidate) => candidate === peerKeyHex,
    onIncoming: (channel) => { nativeCh = channel; },
    admittedPeers: () => [{ id: peerKeyHex, relayId: peer.deviceId }],
    relayIdOf: (candidate) => (candidate === peerKeyHex ? peer.deviceId : undefined),
    admissionVersion: () => 1,
    relayUdpServer: 'relay.example.test:443',
  }, [], true);
  try {
    await vi.advanceTimersByTimeAsync(20);
    expect(nativeCh).not.toBeNull();
    nativeCh!.send(Buffer.from('SECRET_BEFORE_CAP', 'utf8'), {
      isAuthorized: () => authorized,
      replacement: Buffer.from('DISABLED', 'utf8'),
    });
    ioWaitCalls = [];
    await vi.advanceTimersByTimeAsync(500);
    expect(ioWaitCalls.every((ms) => ms > 8)).toBe(true);
    expect(ioWaitCalls.length).toBeLessThanOrEqual(4);
    expect(nativeCh!.bufferedAmount).toBeGreaterThan(0);

    authorized = false;
    nativeCh!.scrubPendingGuarded?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(nativeCh!.bufferedAmount).toBe(0);
  } finally {
    await transport.close();
    vi.useRealTimers();
  }
});

it.each([
  { publicCandidatesOnly: false, pathRouting: true },
  { publicCandidatesOnly: true, pathRouting: true },
  { publicCandidatesOnly: true, pathRouting: false },
  { publicCandidatesOnly: false, pathRouting: false },
])('publishes bounded relay supplements after prioritizing VPN interfaces (public only $publicCandidatesOnly, path routing $pathRouting)', async ({ publicCandidatesOnly, pathRouting }) => {
  vi.useFakeTimers();
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const bridges = Array.from({ length: 14 }, (_, i) => `172.${16 + i}.0.1`);
  const ula = Array.from({ length: 7 }, (_, i) => `fd00::${i + 1}`);
  const vpn = ['100.100.0.1', 'fd7a:115c:a1e0::1'];
  const addresses = ['203.0.113.1', '192.168.1.2', ...bridges, '10.0.0.17', ...ula, ...vpn];
  const writes: string[] = [];
  const attempts: string[] = [];
  const peerTargets = (items: string[]) => items.map(address => ({ address, port: 42000 }));
  const initial = { candidates: peerTargets(bridges.slice(0, 4)) };
  const supplement = { additionalCandidates: peerTargets(['10.0.0.17', ula[6], '203.0.113.2']) };
  const control = Buffer.from(`C${JSON.stringify(initial)}\n${JSON.stringify(supplement)}\n`).toString('base64url');
  const chunks = pathRouting || !publicCandidatesOnly ? [control] : [
    Buffer.from(`C${JSON.stringify(initial)}\n`).toString('base64url'),
    Buffer.from(`${JSON.stringify(supplement)}\n`).toString('base64url'),
  ];
  let incoming = true;
  let stream = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { ...local, udpPort: 41000, udpPortV6: 41006, features: pathRouting ? ['path-routing', 'ipv6-udp'] : ['ipv6-udp'] } as T;
      if (command.op === 'openStream') return ++stream as T;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        writes.push(bytes.toString());
        return bytes.length as T;
      }
      if (command.op === 'measure' || command.op === 'probe') {
        const target = command.address as { address?: string };
        if (target.address) attempts.push(target.address);
      }
      if (command.op !== 'poll') return true as T;
      const events = incoming ? [{ kind: 'open', stream: 99 }] : [];
      const data = chunks.length ? [{ stream: 99, data: chunks.shift() }] : [];
      incoming = false;
      return { packets: [], connections: [{
        id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
        remoteKey: remote.transportKey, path: { link: 1 }, events, data,
        rttUs: 45000, sent: 1, received: 1, rotations: 0,
      }] } as T;
    },
    async destroy() {},
  };
  let transport: NativeTransport | undefined;
  try {
    transport = await NativeTransport.create(engine, {
      publicCandidatesOnly, admit: () => true, admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId, onIncoming: () => undefined,
    }, [...addresses, { address: '10.1.1.1', interfaceName: 'wg0' },
      { address: '10.1.1.2', interfaceName: 'br-123' }]);
    const batches = () => writes.join('').split('\n').flatMap(line => {
      const start = line.indexOf('{');
      if (start < 0) return [];
      const message = JSON.parse(line.slice(start));
      const list = message.candidates ?? message.additionalCandidates;
      return list ? [list.map((item: { address: string }) => item.address) as string[]] : [];
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toEqual(publicCandidatesOnly ? [] : bridges.slice(0, 4));
    expect(batches()).toHaveLength(1);
    expect(writes.join('')).not.toContain('interfaceName');
    if (!publicCandidatesOnly) expect(batches()[0].slice(0, 4)).toEqual(expect.arrayContaining([...vpn, '10.1.1.1']));
    await vi.advanceTimersByTimeAsync(11000);
    expect(attempts.slice(4, 7)).toEqual(publicCandidatesOnly ? [] : ['10.0.0.17', ula[6], '203.0.113.2']);
    if (publicCandidatesOnly) expect(attempts).toEqual(['203.0.113.2']);
    else expect(batches()[1]).toEqual(expect.arrayContaining(['10.0.0.17', ula[6], '10.1.1.2']));
    expect(batches()).toHaveLength(publicCandidatesOnly ? 1 : 2);
    expect(batches().every(batch => batch.length <= 16)).toBe(true);
    expect(batches().flat().sort()).toEqual(publicCandidatesOnly ? [addresses[0]] : [...addresses, '10.1.1.1', '10.1.1.2'].sort());

    if (!pathRouting && !publicCandidatesOnly) {
      expect(attempts).toHaveLength(8);
      attempts.length = 0;
      const send = (...messages: object[]) => chunks.push(Buffer.from(
        messages.map(message => JSON.stringify(message) + '\n').join(''),
      ).toString('base64url'));
      const extra = supplement.additionalCandidates.map(item => item.address);
      const first = [...vpn, ...bridges.slice(0, 2)];
      const reset = { candidates: peerTargets([...bridges.slice(0, 2), ...vpn]) };
      send(reset, supplement);
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts.splice(0)).toEqual(first);
      await vi.advanceTimersByTimeAsync(10000);
      expect(attempts.splice(0)).toEqual([...extra, first[0]]);

      for (const tail of [[bridges[2]], []]) {
        send({ candidates: peerTargets([...first, ...tail]) });
        await vi.advanceTimersByTimeAsync(100);
        expect(attempts.splice(0)).toEqual(first);
        send(supplement);
        await vi.advanceTimersByTimeAsync(10000);
        expect(attempts.splice(0)).toEqual([...tail, ...extra, first[0]].slice(0, 4));
      }
    }
  } finally { await transport?.close(); vi.useRealTimers(); }
});

async function receiverProbeRun(options: {
  publicCandidatesOnly?: boolean;
  pathRouting?: boolean;
  addresses?: Parameters<typeof NativeTransport.create>[2];
  candidates: Array<{ address: string; port: number }>;
}) {
  vi.useFakeTimers();
  const local = generateIdentity('local-receiver'), remote = generateIdentity('remote-receiver');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const attempts: Array<{ address: string; port: number }> = [];
  const chunks = [Buffer.from(`C${JSON.stringify({ candidates: options.candidates })}\n`).toString('base64url')];
  let incoming = true;
  let nextStream = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { ...local, udpPort: 41000, udpPortV6: 41006, features: options.pathRouting ? ['path-routing', 'ipv6-udp'] : ['ipv6-udp'] } as T;
      if (command.op === 'openStream') return ++nextStream as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'measure' || command.op === 'probe') {
        const target = command.address as { address?: string; port?: number };
        if (target?.address) attempts.push({ address: target.address, port: target.port ?? 0 });
      }
      if (command.op !== 'poll') return true as T;
      const events = incoming ? [{ kind: 'open', stream: 99 }] : [];
      const data = chunks.length ? [{ stream: 99, data: chunks.shift() }] : [];
      incoming = false;
      return { packets: [], connections: [{
        id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
        remoteKey: remote.transportKey, path: { link: 1 }, events, data,
        rttUs: 45000, sent: 1, received: 1, rotations: 0,
      }] } as T;
    },
    async destroy() {},
  };
  const transport = await NativeTransport.create(engine, {
    publicCandidatesOnly: options.publicCandidatesOnly,
    admit: () => true,
    admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
    relayIdOf: () => remote.deviceId,
    onIncoming: () => undefined,
  }, options.addresses ?? []);
  await vi.advanceTimersByTimeAsync(100);
  return {
    attempts,
    transport,
    async close() { await transport.close(); vi.useRealTimers(); },
  };
}

it.each([true, false])('prioritizes local-subnet and public candidates over unreachable VPN without a local VPN route (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }],
    candidates: [
      { address: '100.96.0.1', port: 42000 },
      { address: 'fd7a:115c:a1e0::1', port: 42000 },
      { address: '100.96.0.2', port: 42000 },
      { address: 'fd7a:115c:a1e0::2', port: 42000 },
      { address: '192.168.1.25', port: 42000 },
      { address: '203.0.113.5', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.slice(0, 2).map((item) => item.address)).toEqual(['192.168.1.25', '203.0.113.5']);
    await vi.advanceTimersByTimeAsync(10100);
    expect(run.attempts.map((item) => item.address)).toEqual(expect.arrayContaining([
      '100.96.0.1', 'fd7a:115c:a1e0::1', '100.96.0.2', 'fd7a:115c:a1e0::2', '192.168.1.25', '203.0.113.5',
    ]));
  } finally { await run.close(); }
});

it.each([true, false])('prioritizes same-subnet ZeroTier over virtual bridges and CGNAT (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [{ address: '10.147.20.2', interfaceName: 'zt0', netmask: '255.255.255.0' }],
    candidates: [
      ...Array.from({ length: 4 }, (_, i) => ({ address: `172.${16 + i}.0.1`, port: 42000 })),
      { address: '10.147.20.5', port: 42000 },
      { address: '100.96.0.1', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).toContain('10.147.20.5');
    expect(run.attempts.map((item) => item.address)).not.toContain('100.96.0.1');
    await vi.advanceTimersByTimeAsync(10100);
    expect(run.attempts.map((item) => item.address)).toContain('100.96.0.1');
  } finally { await run.close(); }
});

it.each([true, false])('keeps reachable VPN IPv4 and IPv6 in the first round across fourteen virtual bridges (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [
      { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' },
      { address: 'fd7a:115c:a1e0::2', interfaceName: 'tailscale0', netmask: 'ffff:ffff:ffff:ffff::' },
    ],
    candidates: [
      ...Array.from({ length: 14 }, (_, i) => ({ address: `172.${16 + i}.0.1`, port: 42000 })),
      { address: '100.100.0.1', port: 42000 },
      { address: 'fd7a:115c:a1e0::7', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).toEqual(expect.arrayContaining(['100.100.0.1', 'fd7a:115c:a1e0::7']));
  } finally { await run.close(); }
});

it.each([true, false])('filters private candidates in publicCandidatesOnly mode and probes public candidates (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    publicCandidatesOnly: true,
    addresses: [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }],
    candidates: [
      { address: '100.96.0.1', port: 42000 },
      { address: 'fd7a:115c:a1e0::1', port: 42000 },
      { address: '192.168.1.25', port: 42000 },
      { address: '203.0.113.5', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toEqual([{ address: '203.0.113.5', port: 42000 }]);
  } finally { await run.close(); }
});

it.each([
  { pathRouting: true, addresses: ['203.0.113.10', '192.168.1.10'] },
  { pathRouting: false, addresses: ['203.0.113.10'] },
  { pathRouting: true, addresses: [] },
])('keeps portable string and empty local address lists compatible (path routing $pathRouting, addresses $addresses)', async ({ pathRouting, addresses }) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses,
    candidates: [
      { address: '203.0.113.5', port: 42000 },
      { address: '192.168.1.25', port: 42000 },
      { address: '100.96.0.1', port: 42000 },
      { address: 'fd7a:115c:a1e0::1', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).toEqual(['100.96.0.1', 'fd7a:115c:a1e0::1', '203.0.113.5', '192.168.1.25']);
  } finally { await run.close(); }
});

it.each([true, false])('keeps point-to-point VPN addresses in the first round (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [
      { address: '100.64.0.2', interfaceName: 'tailscale0', netmask: '255.255.255.255' },
      { address: 'fd7a:115c:a1e0::2', interfaceName: 'tailscale0', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff' },
    ],
    candidates: [
      ...Array.from({ length: 4 }, (_, i) => ({ address: `172.${16 + i}.0.1`, port: 42000 })),
      { address: '100.100.0.1', port: 42000 },
      { address: 'fd7a:115c:a1e0::7', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).toEqual(expect.arrayContaining(['100.100.0.1', 'fd7a:115c:a1e0::7']));
  } finally { await run.close(); }
});

it.each([true, false])('does not let local docker bridges outrank public candidates (path routing %s)', async (pathRouting) => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [
      { address: '10.0.0.5', interfaceName: 'en0', netmask: '255.255.255.0' },
      { address: '172.17.0.1', interfaceName: 'docker0', netmask: '255.255.0.0' },
      ...[1, 2, 3].map((i) => ({ address: `172.${17 + i}.0.1`, interfaceName: `br-${i}`, netmask: '255.255.0.0' })),
    ],
    candidates: ['203.0.113.5', '172.17.0.1', '172.18.0.1', '172.19.0.1', '172.20.0.1'].map((address) => ({ address, port: 42000 })),
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts[0].address).toBe('203.0.113.5');
  } finally { await run.close(); }
});

it.each([true, false])('reranks stored peer candidates after network change refreshes local addresses (path routing %s)', async (pathRouting) => {
  let addresses = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
  const run = await receiverProbeRun({
    pathRouting,
    addresses: async () => addresses,
    candidates: [
      ...Array.from({ length: 4 }, (_, i) => ({ address: `172.${16 + i}.0.1`, port: 42000 })),
      { address: '100.100.0.1', port: 42000 },
    ],
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).not.toContain('100.100.0.1');
    run.attempts.length = 0;
    addresses = [...addresses, { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' }];
    run.transport.networkChanged();
    await vi.advanceTimersByTimeAsync(100);
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.map((item) => item.address)).toContain('100.100.0.1');
  } finally { await run.close(); }
});

it('preserves RTT metrics and avoids spurious probes when refreshLocalCandidates returns unchanged addresses or fails', async () => {
  vi.useFakeTimers();
  const local = generateIdentity('local-refresh'), remote = generateIdentity('remote-refresh');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const attempts: Array<{ address: string; port: number }> = [];
  const chunks = [Buffer.from(`C${JSON.stringify({ candidates: [
    { address: '192.168.1.25', port: 42000 },
    { address: '203.0.113.5', port: 42000 },
  ] })}\n`).toString('base64url')];
  let incoming = true;
  let nextStream = 0;
  let pendingProbeRtts: Array<[{ address: string; port: number }, number]> = [
    [{ address: '192.168.1.25', port: 42000 }, 12_000],
  ];
  let channel: PeerChannel | null = null;
  let readImpl: () => Promise<Array<{ address: string; interfaceName: string; netmask: string }>> = async () => [
    { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
  ];
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { ...local, udpPort: 41000, udpPortV6: 41006, features: ['path-routing', 'ipv6-udp'] } as T;
      if (command.op === 'openStream') return ++nextStream as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'measure' || command.op === 'probe') {
        const target = command.address as { address?: string; port?: number };
        if (target?.address) attempts.push({ address: target.address, port: target.port ?? 0 });
      }
      if (command.op !== 'poll') return true as T;
      const events = incoming ? [{ kind: 'open', stream: 99 }] : [];
      const data = chunks.length ? [{ stream: 99, data: chunks.shift() }] : [];
      const probeRtts = incoming ? [] : pendingProbeRtts.splice(0);
      incoming = false;
      return { packets: [], connections: [{
        id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
        remoteKey: remote.transportKey, path: { link: 1 }, events, data, probeRtts,
        rttUs: 45_000, sent: 1, received: 1, rotations: 0,
      }] } as T;
    },
    async destroy() {},
  };
  const transport = await NativeTransport.create(engine, {
    admit: () => true,
    admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
    relayIdOf: () => remote.deviceId,
    onIncoming: (ch) => { channel = ch; },
  }, () => readImpl());
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(channel).not.toBeNull();
    expect(channel!.pathMetrics?.('passive').directRttMs).toBe(12);
    attempts.length = 0;

    transport.refreshLocalCandidates();
    await vi.advanceTimersByTimeAsync(100);
    expect(channel!.pathMetrics?.('passive').directRttMs).toBe(12);
    expect(attempts).toEqual([]);

    readImpl = async () => { throw new Error('read failed'); };
    transport.refreshLocalCandidates();
    await vi.advanceTimersByTimeAsync(100);
    expect(channel!.pathMetrics?.('passive').directRttMs).toBe(12);
    expect(attempts).toEqual([]);

    readImpl = async () => [
      { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
      { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' },
    ];
    transport.refreshLocalCandidates();
    await vi.advanceTimersByTimeAsync(100);
    expect(channel!.pathMetrics?.('passive').directRttMs).toBe(12);
    expect(attempts).toEqual([]);
  } finally { await transport.close(); vi.useRealTimers(); }
});

it.each(['unchanged', 'reject'] as const)('wakes non-path-routing probing after async networkChanged when readAddresses is %s', async (mode) => {
  vi.useFakeTimers();
  const local = generateIdentity(`local-wake-${mode}`), remote = generateIdentity(`remote-wake-${mode}`);
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const attempts: Array<{ address: string; port: number }> = [];
  const chunks = [Buffer.from(`C${JSON.stringify({ candidates: [
    { address: '192.168.1.25', port: 42000 },
    { address: '203.0.113.5', port: 42000 },
  ] })}\n`).toString('base64url')];
  let incoming = true;
  let nextStream = 0;
  let waitCalls = 0;
  const initialAddresses = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
  let deferred: { resolve: (v: typeof initialAddresses) => void; reject: (err: Error) => void } | null = null;
  let readCount = 0;
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') return { ...local, udpPort: 41000, udpPortV6: 41006, features: ['ipv6-udp', 'native-wait'] } as T;
      if (command.op === 'openStream') return ++nextStream as T;
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'probe') {
        const target = command.address as { address?: string; port?: number };
        if (target?.address) attempts.push({ address: target.address, port: target.port ?? 0 });
      }
      if (command.op !== 'poll') return true as T;
      const events = incoming ? [{ kind: 'open', stream: 99 }] : [];
      const data = chunks.length ? [{ stream: 99, data: chunks.shift() }] : [];
      incoming = false;
      return { packets: [], connections: [{
        id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
        remoteKey: remote.transportKey, path: { link: 1 }, events, data,
        rttUs: 45_000, sent: 1, received: 1, rotations: 0,
      }] } as T;
    },
    wait(maxMs: number) {
      waitCalls += 1;
      return new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), maxMs); });
    },
    async destroy() {},
  };
  const transport = await NativeTransport.create(engine, {
    admit: () => true,
    admittedPeers: () => [{ id: key, relayId: remote.deviceId }],
    relayIdOf: () => remote.deviceId,
    onIncoming: () => undefined,
  }, () => {
    readCount += 1;
    if (readCount === 1) return Promise.resolve(initialAddresses);
    return new Promise((resolve, reject) => { deferred = { resolve, reject }; });
  });
  try {
    await vi.advanceTimersByTimeAsync(20);
    expect(attempts).toHaveLength(2);
    expect(waitCalls).toBeGreaterThan(0);

    attempts.length = 0;
    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(20);
    expect(deferred).not.toBeNull();
    expect(attempts).toEqual([]);

    if (mode === 'unchanged') deferred!.resolve([...initialAddresses]);
    else deferred!.reject(new Error('read failed'));

    await vi.advanceTimersByTimeAsync(20);
    expect(attempts.map((item) => item.address)).toEqual(['192.168.1.25', '203.0.113.5']);
  } finally { await transport.close(); vi.useRealTimers(); }
});

async function firstCoreProbes(
  options: Pick<import('../types.js').TransportOptions, 'bindAddress' | 'hasRoute' | 'routes'>,
  addresses: string[],
  hooks: {
    beforeConnection?(): void;
    beforeCandidates?(announced: string[]): void;
    afterCandidates?(transport: import('../types.js').Transport, probes: string[]): Promise<void>;
  } = {},
) {
  const { Endpoint } = await import('@cindy/agent-net-core/node');
  const { createCoreTransport } = await import('../transport.js');
  const fakeEndpoint = Object.assign(new EventEmitter(), {
    publicKey: Buffer.alloc(32, 7),
    address: () => ({ address: options.bindAddress ?? '127.0.0.1', port: 41000 }),
    rebind: async () => {},
    sendUdp: () => {},
    localAddressChanged: () => {},
    close: async () => {},
  });
  const spy = vi.spyOn(Endpoint, 'create').mockResolvedValue(fakeEndpoint as never);
  const transport = await createCoreTransport({
    admit: () => true,
    onIncoming: () => {},
    portMapping: false,
    ...options,
  });
  try {
    const probed: Array<{ address: string; port: number }> = [];
    const announced: string[] = [];
    const write = (bytes: Uint8Array) => {
      const line = Buffer.from(bytes).toString();
      if (!line.startsWith('{')) return;
      const message = JSON.parse(line);
      for (const candidate of message.candidates ?? []) announced.push(candidate.address);
    };
    const fakeConn = Object.assign(new EventEmitter(), {
      remotePublicKey: Buffer.alloc(32, 9),
      closed: false,
      peerAddress: () => ({ link: 1 }),
      openStream: () => ({ id: 1, pendingBytes: 0, coreBufferedBytes: 0, handedOver: false, write, finish: () => {}, abandon: () => null, onPartialRevoke: () => {} }),
      probe: (addr: { address?: string; port?: number }) => { if (addr.address) probed.push({ address: addr.address, port: addr.port ?? 0 }); },
      measure: (addr: { address?: string; port?: number }) => { if (addr.address) probed.push({ address: addr.address, port: addr.port ?? 0 }); },
      setPreferRelay: () => {},
      stats: () => null,
      close: () => { fakeConn.closed = true; },
    });
    hooks.beforeConnection?.();
    fakeEndpoint.emit('connection', fakeConn);
    hooks.beforeCandidates?.(announced);
    const controlStream = Object.assign(new EventEmitter(), { id: 2 });
    fakeConn.emit('stream', controlStream);
    const payload = Buffer.concat([
      Buffer.from([0x43]),
      Buffer.from(`${JSON.stringify({ candidates: addresses.map(address => ({ address, port: 42000 })) })}\n`),
    ]);
    controlStream.emit('data', payload);
    await hooks.afterCandidates?.(transport, probed.map(item => item.address));
    fakeConn.emit('close');
    return probed.map(item => item.address);
  } finally {
    await transport.close();
    spy.mockRestore();
  }
}

it.each(['beforeConnection', 'beforeCandidates', 'refresh'] as const)(
  'updates CoreTransport VPN priority without a network change event (%s)', async stage => {
    vi.useFakeTimers();
    const lan = {
      en0: [{ address: '192.168.1.10', family: 'IPv4' as const, netmask: '255.255.255.0', internal: false, cidr: '192.168.1.10/24', mac: '00:00:00:00:00:00' }],
    };
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue(lan);
    const join = () => interfaces.mockReturnValue({
      ...lan,
      tailscale0: [{ ...lan.en0[0], address: '100.64.0.2', netmask: '255.255.255.255', cidr: '100.64.0.2/32' }],
    });
    const vpn = '100.100.0.1';
    const others = ['203.0.113.5', '192.168.50.5', ...Array.from({ length: 6 }, (_, i) => `172.${17 + i}.0.1`)];
    try {
      const probes = await firstCoreProbes({ bindAddress: '0.0.0.0' }, [vpn, ...others], {
        beforeConnection() { if (stage === 'beforeConnection') join(); },
        beforeCandidates(announced) {
          if (stage === 'beforeConnection') expect(announced[0]).toBe('100.64.0.2');
          if (stage === 'beforeCandidates') join();
        },
        async afterCandidates(transport, first) {
          if (stage === 'refresh') {
            expect(first).toEqual(others.slice(0, 4));
            join();
            transport.refreshLocalCandidates?.();
            await vi.advanceTimersByTimeAsync(10_000);
          } else {
            expect(first).toEqual([vpn, ...others.slice(0, 3)]);
            interfaces.mockReturnValue(lan);
            transport.networkChanged?.();
            await vi.advanceTimersByTimeAsync(0);
          }
        },
      });
      expect(probes.slice(4)).toEqual(stage === 'refresh' ? [vpn, ...others.slice(4, 7)] : others.slice(0, 4));
    } finally {
      interfaces.mockRestore();
      vi.useRealTimers();
    }
  },
);

it('forwards hasRoute and routes in createCoreTransport to CoreChannel path routing', async () => {
  const probed = await firstCoreProbes({
    hasRoute: (address) => address === '100.100.0.1',
    routes: ['10.147.20.0/24'],
  }, [
    ...Array.from({ length: 4 }, (_, i) => `172.${16 + i}.0.1`),
    '100.100.0.1', '10.147.20.5', '100.96.0.1',
  ]);
  expect(probed).toHaveLength(4);
  expect(probed).toEqual(expect.arrayContaining(['100.100.0.1', '10.147.20.5']));
  expect(probed).not.toContain('100.96.0.1');
});

it.each(['0.0.0.0', '10.147.20.2'])('uses the local subnet for first probes when bound to %s', async bindAddress => {
  const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({
    en0: [{ address: '10.147.20.2', family: 'IPv4', netmask: '255.255.255.0', internal: false, cidr: '10.147.20.2/24', mac: '00:00:00:00:00:00' }],
  });
  try {
    const probed = await firstCoreProbes({ bindAddress }, [
      '100.96.0.1', '100.96.0.2', '100.96.0.3', '100.96.0.4', '203.0.113.5', '10.147.20.5',
    ]);
    expect(probed).toHaveLength(4);
    expect(probed.slice(0, 2)).toEqual(['10.147.20.5', '203.0.113.5']);
  } finally {
    interfaces.mockRestore();
  }
});

it.each([true, false])('prioritizes host-mask VPN peers on a custom interface (path routing %s)', async pathRouting => {
  const run = await receiverProbeRun({
    pathRouting,
    addresses: [
      { address: '100.96.0.2', interfaceName: 'office', netmask: '/32' },
      { address: 'fd7a:115c:a1e0::2', interfaceName: 'office', netmask: '/128' },
    ],
    candidates: ['203.0.113.5', '2001:db8::1', '2001:db8::2', '192.168.50.5', '100.96.0.9', 'fd7a:115c:a1e0::9']
      .map(address => ({ address, port: 42000 })),
  });
  try {
    expect(run.attempts).toHaveLength(4);
    expect(run.attempts.slice(0, 2).map(item => item.address)).toEqual(['100.96.0.9', 'fd7a:115c:a1e0::9']);
  } finally { await run.close(); }
});

it('includes a custom /32 interface in the first CoreTransport probes', async () => {
  const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({
    office: [{ address: '100.96.0.2', family: 'IPv4', netmask: '255.255.255.255', internal: false, cidr: '100.96.0.2/32', mac: '00:00:00:00:00:00' }],
  });
  try {
    const probed = await firstCoreProbes({ bindAddress: '0.0.0.0' }, [
      '100.96.0.9', '203.0.113.5', '2001:db8::1', '2001:db8::2', '192.168.50.5', '172.17.0.1',
    ]);
    expect(probed).toHaveLength(4);
    expect(probed[0]).toBe('100.96.0.9');
  } finally {
    interfaces.mockRestore();
  }
});

it.each([true, false])('does not delay tail probes when utun jitter triggers refreshLocalCandidates (path routing %s)', async (pathRouting) => {
  let seq = 0;
  const run = await receiverProbeRun({
    pathRouting,
    addresses: async () => {
      seq += 1;
      return [
        { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
        { address: `fd00::${seq}`, interfaceName: 'utun4', netmask: 'ffff:ffff:ffff:ffff::' },
      ];
    },
    candidates: Array.from({ length: 16 }, (_, i) => ({ address: `203.0.113.${i + 1}`, port: 42000 })),
  });
  try {
    const firstSeen = new Map<string, number>();
    const start = Date.now();
    const record = () => {
      const elapsed = Date.now() - start;
      for (const item of run.attempts) {
        if (!firstSeen.has(item.address)) firstSeen.set(item.address, elapsed);
      }
    };
    record();
    for (let t = 1; t <= 120; t++) {
      if (t === 12) run.transport.refreshLocalCandidates();
      await vi.advanceTimersByTimeAsync(1_000);
      record();
    }
    expect(firstSeen.size).toBe(16);
    if (pathRouting) {
      expect(firstSeen.get('203.0.113.9')!).toBeLessThan(45_000);
      expect(firstSeen.get('203.0.113.13')!).toBeLessThan(90_000);
    } else {
      expect(firstSeen.get('203.0.113.9')!).toBeLessThan(25_000);
      expect(firstSeen.get('203.0.113.13')!).toBeLessThan(35_000);
    }
  } finally { await run.close(); }
});

it.each([
  { pathRouting: true, refreshEverySec: 60, totalSec: 300 },
  { pathRouting: true, refreshEverySec: 15, totalSec: 120 },
  { pathRouting: false, refreshEverySec: 15, totalSec: 120 },
  { pathRouting: false, refreshEverySec: 5, totalSec: 120 },
])('probes all 16 candidates under periodic utun jitter (pathRouting=$pathRouting, every=$refreshEverySec s)', async ({ pathRouting, refreshEverySec, totalSec }) => {
  let seq = 0;
  const run = await receiverProbeRun({
    pathRouting,
    addresses: async () => {
      seq += 1;
      return [
        { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
        { address: `fd00::${seq}`, interfaceName: 'utun4', netmask: 'ffff:ffff:ffff:ffff::' },
      ];
    },
    candidates: Array.from({ length: 16 }, (_, i) => ({ address: `203.0.113.${i + 1}`, port: 42000 })),
  });
  try {
    for (let t = 1; t <= totalSec; t++) {
      if (t % refreshEverySec === 0) run.transport.refreshLocalCandidates();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const seen = new Set(run.attempts.map(item => item.address));
    expect(seen.size).toBe(16);
  } finally { await run.close(); }
});

it.each([true, false])('probes all 16 candidates without duplicates when refreshLocalCandidates repeatedly flips order (path routing %s)', async (pathRouting) => {
  let flip = 0;
  const run = await receiverProbeRun({
    pathRouting,
    addresses: async () => {
      flip += 1;
      return flip % 2 === 1
        ? [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }]
        : [
          { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
          { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' },
        ];
    },
    candidates: [
      ...Array.from({ length: 4 }, (_, i) => ({ address: `100.100.0.${i + 1}`, port: 42000 })),
      ...Array.from({ length: 12 }, (_, i) => ({ address: `203.0.113.${i + 1}`, port: 42000 })),
    ],
  });
  try {
    for (let t = 1; t <= 120; t++) {
      if (t % 5 === 0) run.transport.refreshLocalCandidates();
      await vi.advanceTimersByTimeAsync(1_000);
      if (run.attempts.length >= 16) break;
    }
    expect(run.attempts).toHaveLength(16);
    expect(new Set(run.attempts.map(item => item.address)).size).toBe(16);
  } finally { await run.close(); }
});

it('keeps PathRouter probing native UDP and signals the RTC MTU cap while webrtc(direct) is active', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-rtc'), remote = generateIdentity('peer-rtc');
  const remoteKeyHex = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const probes: Array<{ address: string; port: number }> = [];
  let route: 'direct' | 'turn' = 'direct';
  let currentPath: { link: number } | { address: string; port: number } = { link: 1 };
  let buffered: Array<[number, number, number | null, number]> = [];
  let sendStalledMs = 0;
  let outboundPackets: Array<{ link: number; data: string }> = [];
  const admissionPeers: Array<Array<{ relayUdpSend?: boolean }>> = [];
  const rtcDatagramSizes: number[] = [];
  const relaySend = vi.fn();
  let inboundEvents: Array<{ kind: string; stream: number }> = [];
  let inboundData: Array<{ stream: number; data: string }> = [];
  let nextStream = 0;
  const rtcEventsRef: {
    current: {
      open: (info: { route: 'direct' | 'turn'; pairType?: string; pairGeneration?: number }) => void;
      routeChanged?: (route: 'direct' | 'turn', info?: { pairType?: string; pairGeneration?: number }) => void;
      datagram: (frame: Uint8Array) => void;
      closed: (reason?: string) => void;
    } | null;
  } = { current: null };
  let pendingControlChunks: Array<{ stream: number; data: string }> = [];
  const encodeControl = (msg: object) => Buffer.from(JSON.stringify(msg) + '\n').toString('base64url');
  const runtime: AgentNetRtcRuntime = {
    create(_id, events) {
      rtcEventsRef.current = events;
      return {
        offer: async () => 'v=0\r\n',
        accept: async () => 'v=0\r\n',
        answer: async () => {
          events.open({ route, pairType: 'srflx-srflx' });
        },
        send: (frame) => {
          if (frame[0] === 0x00) rtcDatagramSizes.push(frame.byteLength - 1);
          if (frame[0] === 0x01) {
            events.datagram(Uint8Array.of(0x02, ...frame.subarray(1)));
          }
          return true;
        },
        close: () => {},
      };
    },
  };
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return {
          deviceId: local.deviceId,
          transportKey: local.transportKey,
          udpPort: 42000,
          features: ['path-routing', 'stream-buffered', 'relay-udp-outbound-control'],
        } as T;
      }
      if (command.op === 'admit') {
        admissionPeers.push(command.peers as Array<{ relayUdpSend?: boolean }>);
        return undefined as T;
      }
      if (command.op === 'openStream') return ++nextStream as T;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        const text = bytes.toString('utf8');
        for (const line of text.split('\n')) {
          const jsonStart = line.indexOf('{');
          if (jsonStart < 0) continue;
          const parsed = JSON.parse(line.slice(jsonStart)) as { rtcSignal?: unknown };
          const sig = parseAgentNetRtcSignal(parsed.rtcSignal);
          if (sig?.action === 'offer') {
            pendingControlChunks.push({
              stream: 90,
              data: encodeControl({ rtcSignal: { v: 1, id: sig.id, action: 'answer', sdp: 'v=0\r\n' } }),
            });
          }
        }
        return bytes.length as T;
      }
      if (command.op === 'probe' || command.op === 'measure') {
        const addr = command.address as { address?: string; port?: number };
        if (addr.address && addr.port) probes.push({ address: addr.address, port: addr.port });
        return true as T;
      }
      if (command.op === 'poll') {
        const events = inboundEvents;
        const data = [...inboundData, ...pendingControlChunks];
        const packets = outboundPackets;
        inboundEvents = [];
        inboundData = [];
        pendingControlChunks = [];
        outboundPackets = [];
        return {
          packets,
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: buffered.some(([, b]) => b > 0),
            remoteKey: remote.transportKey,
            path: currentPath,
            events,
            data,
            rttUs: 20_000,
            buffered,
            sendStalledMs,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };
  const channels: PeerChannel[] = [];
  let transport: NativeTransport | undefined;
  try {
    inboundEvents = [{ kind: 'open', stream: 90 }];
    inboundData = [{
      stream: 90,
      data: Buffer.concat([
        Buffer.from([0x43]),
        Buffer.from(JSON.stringify({
          rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
          candidates: [{ address: '192.168.1.50', port: 42001 }],
        }) + '\n'),
      ]).toString('base64url'),
    }];
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: remoteKeyHex, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      relay: {
        deviceId: local.deviceId,
        uplink: { kind: 'agent-net', onDatagram() {}, send: relaySend, close() {} },
      },
      webrtcRole: 'initiator',
      webrtcRuntime: runtime,
      onIncoming: (channel) => { channels.push(channel); channel.onAdopted?.(); },
    }, [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }]);

    await vi.advanceTimersByTimeAsync(100);
    expect(channels).toHaveLength(1);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    expect(transport.webrtcOverlay?.webrtcRoute(remote.deviceId)).toBe('direct');
    expect(channels[0]!.path?.()).toBe('direct');
    expect(admissionPeers.at(-1)?.[0]?.relayUdpSend).toBe(false);

    outboundPackets = [
      { link: 1, data: Buffer.alloc(1309).toString('base64url') },
      { link: 1, data: Buffer.alloc(1100).toString('base64url') },
    ];
    await vi.advanceTimersByTimeAsync(100);
    expect(rtcDatagramSizes).toContain(1100);
    expect(rtcDatagramSizes).not.toContain(1309);
    expect(relaySend).toHaveBeenCalledWith(remote.deviceId, expect.objectContaining({ byteLength: 1309 }));

    const probesBefore = probes.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(probes.length).toBeGreaterThan(probesBefore);

    buffered = [[1, 4096, 0, 2_499]];
    sendStalledMs = 2_499;
    await vi.advanceTimersByTimeAsync(200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);

    buffered = [[1, 0, 4096, 5_000]];
    sendStalledMs = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);

    route = 'turn';
    rtcEventsRef.current?.routeChanged?.('turn', { pairType: 'relay-srflx', pairGeneration: 1 });
    buffered = [[1, 4096, 0, 3_000]];
    sendStalledMs = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    expect(transport.webrtcOverlay?.webrtcRoute(remote.deviceId)).toBe('turn');

    route = 'direct';
    rtcEventsRef.current?.routeChanged?.('direct', { pairType: 'srflx-srflx', pairGeneration: 2 });
    buffered = [[1, 4096, 0, 2_500]];
    sendStalledMs = 5_000;
    await vi.advanceTimersByTimeAsync(200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_290);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    rtcEventsRef.current?.routeChanged?.('direct', { pairType: 'host-host', pairGeneration: 3 });
    await vi.advanceTimersByTimeAsync(200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(false);

    buffered = [];
    currentPath = { address: '192.168.1.50', port: 42001 };
    await vi.advanceTimersByTimeAsync(200);
    expect(channels[0]!.path?.()).toBe('direct');
    const probesOnDirectUdp = probes.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(probes.length).toBe(probesOnDirectUdp);
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

it('resets NativeTransport direct stall observation on same-type DOM fallback candidate-pair switch without transport stats', async () => {
  vi.useFakeTimers();
  const prevRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const local = generateIdentity('native-rtc-fallback'), remote = generateIdentity('peer-rtc-fallback');
  const remoteKeyHex = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let currentPair = { id: 'pair-1', localType: 'host', remoteType: 'host' };
  let createdChannel: {
    onopen?: () => void;
    onmessage?: (ev: { data: ArrayBuffer }) => void;
    readyState: string;
    bufferedAmount: number;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  } | null = null;
  let iceTarget: EventTarget | null = null;

  class FallbackStatsPc extends EventTarget {
    iceGatheringState = 'complete';
    connectionState = 'connected';
    iceConnectionState = 'connected';
    localDescription: { type: string; sdp: string } | null = null;
    sctp: { transport: { iceTransport: EventTarget } };
    constructor() {
      super();
      iceTarget = new EventTarget();
      this.sctp = { transport: { iceTransport: iceTarget } };
    }
    createDataChannel(label: string, init?: { ordered?: boolean; maxRetransmits?: number }) {
      const channel: {
        label: string;
        ordered: boolean;
        maxRetransmits: number | null;
        onopen?: () => void;
        onmessage?: (ev: { data: ArrayBuffer }) => void;
        readyState: string;
        bufferedAmount: number;
        send: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      } = {
        label,
        ordered: init?.ordered ?? true,
        maxRetransmits: init?.maxRetransmits ?? null,
        readyState: 'open',
        bufferedAmount: 0,
        send: vi.fn((frame: Uint8Array) => {
          if (frame[0] === 0x01) {
            const reply = Uint8Array.of(0x02, ...frame.subarray(1));
            channel.onmessage?.({ data: reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength) });
          }
        }),
        close: vi.fn(),
      };
      createdChannel = channel;
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
    async setLocalDescription(desc: { type: string; sdp: string }) { this.localDescription = desc; }
    async setRemoteDescription() {}
    async getStats() {
      return new Map<string, Record<string, unknown>>([
        [currentPair.id, { id: currentPair.id, type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'loc-1', remoteCandidateId: 'rem-1' }],
        ['loc-1', { id: 'loc-1', type: 'local-candidate', candidateType: currentPair.localType }],
        ['rem-1', { id: 'rem-1', type: 'remote-candidate', candidateType: currentPair.remoteType }],
      ]);
    }
    close() {}
  }

  let buffered: Array<[number, number, number | null, number]> = [];
  let sendStalledMs = 0;
  let inboundEvents: Array<{ kind: string; stream: number }> = [];
  let inboundData: Array<{ stream: number; data: string }> = [];
  let pendingControlChunks: Array<{ stream: number; data: string }> = [];
  let nextStream = 0;
  const encodeControl = (msg: object) => Buffer.from(JSON.stringify(msg) + '\n').toString('base64url');
  const engine: NativeEnginePort = {
    async command<T>(command: Record<string, unknown>): Promise<T> {
      if (command.op === 'identity') {
        return {
          deviceId: local.deviceId,
          transportKey: local.transportKey,
          udpPort: 42010,
          features: ['path-routing', 'stream-buffered', 'relay-udp-outbound-control'],
        } as T;
      }
      if (command.op === 'openStream') return ++nextStream as T;
      if (command.op === 'write') {
        const bytes = Buffer.from(command.data as string, 'base64url');
        const text = bytes.toString('utf8');
        for (const line of text.split('\n')) {
          const jsonStart = line.indexOf('{');
          if (jsonStart < 0) continue;
          const parsed = JSON.parse(line.slice(jsonStart)) as { rtcSignal?: unknown };
          const sig = parseAgentNetRtcSignal(parsed.rtcSignal);
          if (sig?.action === 'offer') {
            pendingControlChunks.push({
              stream: 91,
              data: encodeControl({ rtcSignal: { v: 1, id: sig.id, action: 'answer', sdp: 'v=0\r\n' } }),
            });
          }
        }
        return bytes.length as T;
      }
      if (command.op === 'probe' || command.op === 'measure') return true as T;
      if (command.op === 'poll') {
        const events = inboundEvents;
        const data = [...inboundData, ...pendingControlChunks];
        inboundEvents = [];
        inboundData = [];
        pendingControlChunks = [];
        return {
          packets: [],
          connections: [{
            id: 1,
            established: true,
            dead: false,
            closedByPeer: false,
            unacked: buffered.some(([, b]) => b > 0),
            remoteKey: remote.transportKey,
            path: { link: 1 },
            events,
            data,
            rttUs: 20_000,
            buffered,
            sendStalledMs,
            sent: 0,
            received: 0,
            rotations: 0,
          }],
        } as T;
      }
      return undefined as T;
    },
    async destroy() {},
  };

  let transport: NativeTransport | undefined;
  (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FallbackStatsPc;
  try {
    inboundEvents = [{ kind: 'open', stream: 91 }];
    inboundData = [{
      stream: 91,
      data: Buffer.concat([
        Buffer.from([0x43]),
        Buffer.from(JSON.stringify({
          rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
        }) + '\n'),
      ]).toString('base64url'),
    }];
    transport = await NativeTransport.create(engine, {
      admit: () => true,
      admittedPeers: () => [{ id: remoteKeyHex, relayId: remote.deviceId }],
      relayIdOf: () => remote.deviceId,
      relay: {
        deviceId: local.deviceId,
        uplink: { kind: 'agent-net', onDatagram() {}, send() {}, close() {} },
      },
      webrtcRole: 'initiator',
      webrtcRuntime: createDomAgentNetRtcRuntime(),
      onIncoming: (channel) => { channel.onAdopted?.(); },
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(createdChannel).not.toBeNull();
    createdChannel!.onopen?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);
    expect(transport.webrtcOverlay?.webrtcRoute(remote.deviceId)).toBe('direct');

    buffered = [[1, 4096, 0, 2_500]];
    sendStalledMs = 5_000;
    await vi.advanceTimersByTimeAsync(2_200);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);

    currentPair = { id: 'pair-2', localType: 'host', remoteType: 'host' };
    iceTarget!.dispatchEvent(new Event('selectedcandidatepairchange'));
    await vi.advanceTimersByTimeAsync(600);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.webrtcOverlay?.isActive(remote.deviceId)).toBe(false);
  } finally {
    await transport?.close();
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtc;
    vi.useRealTimers();
  }
});
