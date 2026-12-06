import { PathRouter } from '../pathRouter.js';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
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
  type AgentNetRtcRuntime,
} from '../webrtcOverlay.js';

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

/** PR #15732: the real socket's local Direct selection must wake WebRTC even
 * when already following peer Direct. Overlay-only tests do not cover how a
 * user action differs from restoring a saved preference on a new channel.
 * Minimum input: one rejected offer on relay, then select Direct.
 * Tier: unit, real socket and channels, in-memory transport IO and fake time.
 */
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
                [], 60_000, () => false, false, () => ({ link: 1 }), undefined, overlay, remote.deviceId, () => {}));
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

      // Replacing the channel while local stays Auto must not treat the peer's
      // unchanged Direct announcement as a new switch that clears backoff.
      connect();
      await flush();
      deliver(peerDirect);
      await flush();
      expect(offers).toHaveLength(1);

      // A genuine peer Auto -> Direct transition on the replaced channel still retries.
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
    } finally {
      socket?.close();
      await native?.close();
      vi.useRealTimers();
    }
  },
);

/** Regression (PR #15732): a foreground/relay hint refreshes native UDP candidates
 * and wakes WebRTC only when it finds a changed address set. Comparing two
 * nonempty reads misses a switch when an empty read comes between them.
 * Minimum reproduction: Wi-Fi A → no addresses → Wi-Fi B.
 * Tier: unit, native command boundary faked, no wall-clock waits.
 */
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
  const wakeWebRtc = vi.spyOn(transport.webrtcOverlay!, 'networkChanged');
  const refresh = async (next: string[]) => {
    addresses = next;
    transport.networkChanged({ resetWebRtcBackoff: false });
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await refresh(['2001:db8::2', '192.168.1.2']);
    expect(commands).toContain('migrate');
    expect(wakeWebRtc).not.toHaveBeenCalled();

    await refresh(['192.168.1.2', '192.168.1.2', '2001:db8::2']);
    expect(wakeWebRtc).not.toHaveBeenCalled();

    await refresh([]);
    expect(transport.candidates()).toEqual([]);
    await refresh(['192.168.1.2', '2001:db8::2']);
    expect(wakeWebRtc).not.toHaveBeenCalled();

    await refresh([]);
    await refresh(['192.168.2.2', '2001:db8::2']);
    expect(wakeWebRtc).toHaveBeenCalledOnce();
    expect(transport.candidates()).toContainEqual({ address: '192.168.2.2', port: 42000 });
  } finally {
    await transport.close();
    vi.useRealTimers();
  }
});

// Unit at the production NativeTransport IO boundary: a poll is still initializing
// an existing peer when another peer starts dialing. The old snapshot cannot
// declare that newer connection missing. The handover tests below never dial
// while a native command is suspended, so they cannot cover this ordering.
// Expiry remains independent of that snapshot, including a late established
// reply or initialization completing beyond the existing three-second deadline.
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
    await vi.advanceTimersByTimeAsync(0); // Register the waiter after the bridge command returned.
    if (mode === 'old-poll-timeout') vi.advanceTimersByTime(3001);
    release(); await poll;
    await vi.advanceTimersByTimeAsync(0); // Finish this poll without starting the next eight-ms poll.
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

// Unit at the native engine IO boundary: real NativeTransport/NativeChannel and
// PortableSocket admission, framing and replies; no fake PeerChannel.close.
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
      // New authenticated inbound is admitted before an already-written old
      // request arrives. Both endpoints have the same direction and identity.
      states = [state(2, [Buffer.from([0x44]).toString('base64url')], true), state(1)];
      await vi.advanceTimersByTimeAsync(8);
      expect(channels).toHaveLength(2);
      expect(finishes).toContain(1);
      if (mode === 'revoked') { uplink.devices = []; uplink.emit('directory'); }
      if (mode === 'rotated') { uplink.devices = [member(generateIdentity(remote.deviceId))]; uplink.emit('directory'); }
      if (mode === 'abort') channels[0].close({ drain: false });
      // Outgoing ACK completion must not cut off receive before the deadline.
      await vi.advanceTimersByTimeAsync(mode === 'deadline' ? 2000 : 24);
      states = [state(2), state(1, [frame('old-in-flight', mode === 'late-response' ? 'invoke-result' : 'link-open')])];
      await vi.advanceTimersByTimeAsync(16);
      if (mode === 'late-frame' || mode === 'late-response') {
        expect(received).toContain('old-in-flight');
        if (mode === 'late-frame') expect(writes.some(w => w.id === 2 && w.bytes.length > 4 && w.bytes.subarray(4).toString().includes('old-in-flight'))).toBe(true);
        // Late old close must leave the selected native channel usable.
        channels[0].close({ drain: false });
        states = [state(2, [frame('new-request')])];
        await vi.advanceTimersByTimeAsync(16);
        expect(received).toContain('new-request');
      } else expect(received).not.toContain('old-in-flight');
      if (mode === 'deadline' || mode === 'abort') expect(closed.has(1)).toBe(true);
    } finally { socket?.close(); await Promise.resolve(); vi.useRealTimers(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 向原生引擎发 poll 的频率。连接空闲时每 50 毫秒一次，不再每 8 毫秒一次；
 *   空闲时要发数据，当场写进引擎，不等下一次轮询、也不经过计时器（2026-11-21：React Native 的零延时计时器要等下一帧，
 *   真机上晚 7–20 毫秒）；数据在动时回到每 8 毫秒一次。
 * - Bug 依据：2026-11-20 真机，开着 Agent-Net 什么都不做时 JS 线程占 51%（关掉 1%）；没有东西要收发时，每 8 毫秒轮询
 *   一次仍占 22–33%，每 50 毫秒一次 7–18%，不轮询 0–4%。
 * - 现有覆盖缺口：上面的测试都在数据流动时推进 8 毫秒，没有覆盖空闲时的频率和空闲后第一次发送。
 * - 最小失败输入：一条已建立、没有数据的连接，空闲两秒，再发一次数据。tier：unit，真实 NativeTransport/NativeChannel，引擎用替身。
 */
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
    // No timer runs here, not even a zero one: on a phone those wait for the next display frame (7–20 ms measured, 2026-11-21).
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(ops.filter(op => op === 'write').length).toBe(writes + 1);
    // Unacknowledged data: fast again.
    const busyStart = polls();
    await vi.advanceTimersByTimeAsync(100);
    expect(polls() - busyStart).toBeGreaterThanOrEqual(10);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 把准入名册镜像给原生引擎（`admit` 命令）。名册没变时不再每次 poll 都重算一遍；
 *   socket 的准入版本一变，下一次 poll 就把新名册交给引擎；版本不变也每秒重算一次，覆盖证书、授权到期这类随时间失效的情况。
 * - Bug 依据：2026-11-21 真机，账号里 28 台设备时每次 poll 重算名册约占 JS 线程 8 毫秒，比 poll 本身（约 2 毫秒）还多；
 *   每 8 毫秒轮询时 JS 线程因此接近占满，请求比 Device Link 慢 30–60 毫秒。
 * - 现有覆盖缺口：现有用例只验证名册变化后会镜像，不看没变化时算了多少次。
 * - 最小失败输入：一台已准入的对端，连续轮询半秒；改名册并改版本；再让版本不变过一秒。tier：unit，引擎用替身。
 */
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
    // Dozens of polls, the roster untouched.
    expect(computed).toBe(afterCreate);
    roster = [...roster, { id: hex(second.transportKey), relayId: second.deviceId }];
    version = 2;
    await vi.advanceTimersByTimeAsync(60);
    expect(admitted).toEqual([1, 2]);
    // Nothing the socket reports changes, but admission can lapse with time: looked at again within a second.
    const settled = computed;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(computed).toBeGreaterThan(settled);
    expect(computed - settled).toBeLessThanOrEqual(2);
    expect(admitted).toEqual([1, 2]);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 在原生库带 `native-wait` 时怎么驱动引擎。不再用计时器轮询：引擎说有东西可读时
 *   才 poll；要发数据时立刻 poll，不等引擎；引擎空手回来时只在它镜像的东西（准入版本）变了、或距上次 poll 满 1 秒时才 poll；
 *   等待失败时退回计时器，连接照常。
 * - Bug 依据：2026-11-20 真机，手机每个请求比 Device Link 慢 30–60 毫秒、空闲时 JS 线程占 9–22%：React Native 的计时器按屏幕帧走，
 *   请求交给引擎、取回应答各等一帧，空闲时每 50 毫秒仍要过一次桥。
 * - 现有覆盖缺口：上面的用例都是没有 `wait` 的引擎，靠推进计时器驱动。
 * - 最小失败输入：一条已建立的连接；等待先后以「没东西」「有东西」返回，中间发一次数据、改一次准入版本，最后等待失败一次。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身；等待由用例手动放行。
 */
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
  /** Let the engine's current wait return; the transport then issues the next one. */
  const finishWait = async (work: boolean) => { waits.shift()!.resolve(work); await settle(); };
  try {
    transport = await NativeTransport.create(engine, { admit: () => true, admissionVersion: () => version,
      admittedPeers: () => [{ id: key, relayId: remote.deviceId }], relayIdOf: () => remote.deviceId,
      onIncoming: channel => { channels.push(channel); } });
    await settle();
    // The new channel's first bytes go to the engine over a few polls; then it only waits.
    for (let i = 0; i < 8 && waits[0]?.maxMs === 8; i++) await finishWait(false);
    expect(channels).toHaveLength(1);
    expect(waits).toHaveLength(1);
    expect(waits[0].maxMs).toBe(250);
    // No timer polls: time passing alone does nothing.
    const idle = polls();
    await vi.advanceTimersByTimeAsync(600);
    expect(polls()).toBe(idle);
    // The engine comes back empty and nothing changed: no bridge round trip, it just waits again.
    await finishWait(false);
    expect(polls()).toBe(idle);
    expect(waits).toHaveLength(1);
    // The engine has something to read.
    await finishWait(true);
    expect(polls()).toBe(idle + 1);
    // Something to send goes to the engine at once, without the engine waking JS.
    const writes = ops.filter(op => op === 'write').length;
    channels[0].send(Uint8Array.of(1, 2, 3));
    await settle();
    expect(ops.filter(op => op === 'write').length).toBe(writes + 1);
    const afterWrite = polls();
    expect(afterWrite).toBeGreaterThan(idle + 1);
    // The wait the write superseded returns empty and is ignored; the current one decides.
    while (waits.length > 1) await finishWait(false);
    expect(polls()).toBe(afterWrite);
    // What JS mirrors into the engine changed: poll, so the engine gets the new admission.
    version = 2;
    await finishWait(false);
    expect(polls()).toBe(afterWrite + 1);
    // A second without a poll: one full poll for paths, round trips and admission that lapses with time.
    await vi.advanceTimersByTimeAsync(1_000);
    await finishWait(false);
    expect(polls()).toBe(afterWrite + 2);
    // The binary cannot wait after all: the timers take over.
    waits.shift()!.reject(new Error('AGENT_NET_COMMAND_FAILED'));
    await settle();
    const onTimers = polls();
    await vi.advanceTimersByTimeAsync(200);
    expect(polls()).toBeGreaterThan(onTimers);
    expect(waits).toHaveLength(0);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 在原生库带 `binary-io`（与 `native-wait`）时怎么驱动引擎。等待的那次 `io` 调用把引擎
 *   随后读到的东西一并带回，连接收到的就是对端发来的原始字节；等待调用在外时，要发的数据走另一次不读的 `io`（带 `kick`），同一时刻
 *   只有一次调用在读，读到的东西不会乱序；引擎只收下一部分时，剩下的字节下一轮接着发、顺序不变。
 * - Bug／规则依据：2026-11-21 真机（Redmi K40，CPU 降频时）每次异步过桥 3–4 毫秒、2 KB 回包 base64 解码 3.8 毫秒，一个应答要过三次桥
 *   （remote-and-mobile-adaptation.md，会话层方案 10.2 v2-4 的二进制桥）。两次调用同时读，流数据会乱序；部分写入若从头重发，对端收到重复字节。
 * - 现有覆盖缺口：其余用例的引擎替身都没有 `io`；真实 C ABI 的集成用例走通了整条路，但等待调用与写入同时在外的先后不受控。
 * - 最小失败输入：一条已建立的连接；等待调用在外时发 5 个字节、引擎只收 2 个；随后等待调用带回对端一条新流上的 3 个字节；最后一次等待调用失败。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身，等待调用由用例手动放行；约 10 毫秒。
 */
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
    // The first turn read the established connection; then one call waits in the engine.
    expect(channels).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].maxMs).toBe(250);
    // Something to send while that call waits: written beside it, without reading.
    accept = 2;
    channels[0].send(Uint8Array.of(1, 2, 3, 4, 5));
    await settle();
    expect(written).toEqual([[1, 2, 3, 4, 5]]);
    expect(kicks).toEqual([true]);
    expect(waiting).toHaveLength(1);
    // The waiting call comes back with the peer's bytes; the three the engine did not take follow, in order.
    waiting.shift()!.answer([9, Uint8Array.of(0x44, 7, 8, 9)]);
    await settle();
    expect(received).toEqual([[7, 8, 9]]);
    expect(written).toEqual([[1, 2, 3, 4, 5], [3, 4, 5]]);
    expect(mostReaders).toBe(1);
    expect(waiting).toHaveLength(1);
    // Nothing went through the base64 commands after the connection's first bytes.
    expect(ops.filter(op => op === 'poll' || op === 'datagram')).toEqual([]);
    expect(ops.filter(op => op === 'write')).toHaveLength(2);
    // A waiting call fails: what it read may be lost to JS, so the transport closes rather than go on with a gap.
    let closed = false;
    channels[0].onClose(() => { closed = true; });
    waiting.shift()!.fail(new Error('AGENT_NET_COMMAND_FAILED'));
    await settle();
    expect(closed).toBe(true);
    expect(waiting).toHaveLength(0);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 在原生库带 `binary-io` 时，一轮要写的条数超过原生 `io` 一次收的上限（1024 条）时
 *   分几轮写完，连接一条都不断。
 * - Bug／规则依据：PR #12036 审阅。原来一轮只按字节数限，129 条连接各排 8 条小消息就是 1032 条写入，原生拒收整帧，传输层随之关掉，
 *   所有连接一起断。
 * - 现有覆盖缺口：上面的 `binary-io` 用例只有一条连接、几次写入。
 * - 最小失败输入：130 条已建立的连接各排 8 条 1 字节的消息；引擎替身照原生的规矩拒收超过 1024 条写入的调用。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身（没有 `native-wait`，按计时器驱动）；约 0.3 秒。
 */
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
      // As engine.rs `io`: a call with more than MAX_IO_WRITES is refused whole.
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

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport 把要发的字节交给原生引擎的顺序（引擎收到的命令序列）。socket 没有报告准入变化时，
 *   写入排在轮询前面；每秒一次的「按时间复查准入」到期也不拦写入；socket 报告准入变了，先把新名单交给引擎再写；
 *   对端此刻已不被准入，一个字节也不写。
 * - Bug／规则依据：2026-11-21 真机（Redmi K40，连着 7 台电脑）。引擎收到写入就发包，而请求原来要先等一次轮询往返（约 2.6 毫秒）
 *   和轮询后把每条连接过一遍（约 6 毫秒）才写；撞上每秒一次的准入复查时再多等 8–17 毫秒。线路往返只有 4 毫秒。
 *   同时「准入变化先于任何写入交给引擎」这条原有规则不能因此松动。
 * - 现有覆盖缺口：现有用例只断言「发数据后有一次写入、有一次轮询」，不看先后，也没有准入在发数据前变化的情形。
 * - 最小失败输入：一条已建立的连接，发 3 个字节；发之前分别：什么都不变、过 1.1 秒、换名单并改版本、把对端判为不准入。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身，等待由用例手动放行；四行合计约 20 毫秒。
 */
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
      // The new channel's first bytes go to the engine over a few polls; then the engine is left waiting.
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
        // Written before the admitted peers were worked out again.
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

/** 测试价值
 * - 生产入口与可观察结果：手机的 NativeTransport.connect 经中转拨号。中转发了 UDP 凭据、UDP 通道还没就绪时，
 *   拨号命令等到就绪才交给引擎；一直不就绪也只等 RELAY_UDP_DIAL_WAIT_MS；中转没发凭据时不等。
 * - Bug／规则依据：2026-11-21 真机，手机每次启动、每次重连的第一批拨号在 UDP 通道就绪前经 WebSocket 发出握手，
 *   收不到回应，等核心 200 毫秒后重发，拨号 230–240 毫秒；通道就绪后发出的同一个握手 30–45 毫秒就有回应。
 * - 现有覆盖缺口：现有用例的引擎替身没有 UDP 端口，也没有中转凭据，走不到中转 UDP 这段。
 * - 最小失败输入：一个带 `relay-udp-v2` 的引擎替身、一份中转凭据、一次经中转的拨号，以及就绪／不就绪／没有凭据三种情况。
 * - tier：unit，引擎用替身，计时器用替身推进；三行合计约 30 毫秒。 */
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
        // The relay reconnected after its UDP path had been up for a while: new credentials, whose path is not up yet.
        up = true;
        await vi.advanceTimersByTimeAsync(1_100);
        credentials = { session: Uint8Array.of(3), key: Uint8Array.of(4) };
        up = false;
      }
      const dial = transport.connect({ id: key, dial: { relayId: remote.deviceId } });
      await vi.advanceTimersByTimeAsync(20);
      // The engine has the credentials; the dial itself has not gone to it unless there was nothing to wait for.
      if (mode !== 'was not offered') expect(ops.includes('relayUdp')).toBe(true);
      expect(ops.includes('connect')).toBe(mode === 'was not offered');
      if (mode === 'comes up' || mode === 'was up for the previous credentials') { up = true; await vi.advanceTimersByTimeAsync(60); }
      else await vi.advanceTimersByTimeAsync(190);
      expect(ops.includes('connect')).toBe(true);
      await vi.advanceTimersByTimeAsync(60);
      await expect(dial).resolves.toBeDefined();
    } finally { await transport?.close(); vi.useRealTimers(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：手机 `NativeTransport.connect` 自定义 `timeoutMs` 与 `NativeChannel.directAddress` / `onPathChange`。
 *   ① 记忆的局域网候选拨号按传入的 `timeoutMs`（350 ms）超时结束，不等满默认 3 秒；
 *   ② 连接先经中转建立、随后打洞切到 UDP 直连时，触发 `onPathChange('direct')` 并返回验证后的 `{ address, port }`。
 * - Bug／规则依据：手机前台快恢复要求失效记忆地址在 350 ms 内回退中转，且打洞成功后必须记录直连地址供下次前台恢复复用。
 * - 现有覆盖缺口：已有测试只覆盖默认 3 秒拨号超时与初次建立路径，未覆盖自定义短预算与运行中路径切换通知。
 * - 最小失败输入：1 次带 `timeoutMs: 350` 的未完成 UDP 拨号 + 1 条由 `{ link: 1 }` 切到 `{ address, port }` 的连接。
 * - tier：unit，内存引擎桩 + 假计时器；约 15 毫秒。 */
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

/** 测试价值（会话 v2 在手机上）
 * - 生产入口与可观察结果：手机 NativeChannel 的会话 v2 流（`sessionWire().openBody` / `onBody`），引擎收到的命令。一条大消息开一条
 *   自己的流，先写 0x33 和键，写完就结束；调用方放弃时这里排着的不再写，流随即结束（`abandon`，连已经交给核心、还没发出的
 *   也不发），已经结束的流补一个 `abandon`；引擎暂时开不出流
 *   （`STREAM_LIMIT`）时这条连接照常，下一轮再开。还没交给引擎的字节算在会话积压里。对端的流：键分在两片里到也认得出，
 *   流结束时报 `null`。引擎没有 `probe-grants`（核心回探测只带两条流的额度）时不用正文流，照 v1 走通道。
 * - Bug／规则依据：docs/agent-net-session-plan.md 第 7 节 v2-2；开流失败原来会关掉整条连接（plan 里的异常）；2026-11-22 CI：
 *   没有 `probe-grants` 的核心上正文流（第 6 条流）停在 128 个分片。
 * - 现有覆盖缺口：原生集成测试只走正常写完的流，不覆盖放弃、开流失败和分片的键。
 * - 最小失败输入：200 KB 的消息写完；写之前就放弃；结束后再放弃；第一次开流报 `STREAM_LIMIT`；
 *   对端一条流的头五个字节分成 3 + 2 到达；本端没宣告 v2 时对端开正文流（同旧节点，关连接）；本端会话还没挂上时对端开 200 条
 *   只有键和结束的流，再来一条正好让「字节 + 每个事件 64」超过 16 MiB 的（审查 #12063：结束事件原来不计，可以无限堆）；
 *   引擎只少 `probe-grants` 时开正文流。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身，假计时器。 */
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
        // Data, control, then the control and normal lanes; the fifth open is the body's (the background lane's comes after).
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
    // Counted in the session's backlog until the engine took it (this stand-in reports nothing left in the core).
    if (mode !== 'abandon-first') expect(wire.bufferedAmount).toBeGreaterThanOrEqual(content.length);
    await vi.advanceTimersByTimeAsync(100);
    expect(wire.bufferedAmount).toBe(0);
    const opened = ops.filter(op => op.op === 'openStream').length;
    const stream = [...written].find(([, chunks]) => chunks[0][0] === 0x33)?.[0];
    const ends = () => ops.filter(op => op.op === 'finish' || op.op === 'abandon').map(op => [op.op, op.stream]);
    expect(ops.filter(op => op.op === 'close')).toEqual([]);
    if (mode === 'abandon-first') {
      // Given up before its stream opened: nothing of it reaches the engine.
      expect(stream).toBeUndefined();
      expect(ends()).toEqual([]);
      expect(opened).toBe(5);
    } else {
      expect(Buffer.concat(written.get(stream!)!)).toEqual(Buffer.concat([Buffer.from([0x33, 1, 2, 3, 4]), content]));
      expect(ends()).toEqual([['finish', stream]]);
      // Data, control, three lanes, the body's refused open, then its open on the next turn.
      expect(opened).toBe(mode === 'stream-limit' ? 7 : 6);
    }
    if (mode === 'abandon-after-end') {
      body.abandon();
      await vi.advanceTimersByTimeAsync(100);
      expect(ends()).toEqual([['finish', stream], ['abandon', stream]]);
    }
    // The peer's body stream, its kind and key split over two chunks.
    inbound = { events: [{ kind: 'open', stream: 72 }], data: [{ stream: 72, data: Buffer.from([0x33, 0, 0]).toString('base64url') },
      { stream: 72, data: Buffer.from([0, 9, 0x7b, 0x7d]).toString('base64url') }] };
    await vi.advanceTimersByTimeAsync(20);
    inbound = { events: [{ kind: 'finish', stream: 72 }], data: [] };
    await vi.advanceTimersByTimeAsync(20);
    expect(received).toEqual([[9, '{}'], [9, null]]);
  } finally { await transport?.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：电脑端改用原生引擎后，远程连接页读 `relayRoute()`（经中转的数据报走 UDP 还是 WebSocket、往返、为什么停用
 *   UDP），会话超时经 `relayStalled()` 交给引擎判断中转 UDP 是否只通登记，UDP 流量表读 `udpTraffic` 计数。
 * - Bug 依据：2026-11-23 迁移前审计，NativeTransport 没有 `relayRoute`/`relayStalled`，引擎也不报 UDP 字节：电脑端会显示走
 *   WebSocket（实际走 UDP）、请求超时不再触发退回、UDP 流量一直为 0。
 * - 现有覆盖缺口：手机端从不读这三项；Rust 单测（udp_paths.rs tests）只覆盖引擎内的判断，不覆盖 JS 怎么读、怎么报。
 * - 最小失败输入：引擎报 `relayRoute` 与 `udpTraffic` 的一次 poll；一次 `relayStalled()`；没有 `relay-udp-health` 的旧引擎。
 *   tier：unit，引擎用替身。
 */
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
  } finally { await transport.close(); vi.useRealTimers(); }
});

// P1-1 / unit: reading the topology of a newly direct peer used to send a measurement
// packet. A UI sample must show the RTT and leave the transport's first standby probe intact.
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

/** 测试价值
 * - 生产入口与可观察结果：设备管理通过 AgentNetSocket.peerSnapshot 读取当前路径的 RTT 和信号质量。
 * - Bug 依据：PR #14689 的 P1 评审发现 WebRTC 接管后，卡片显示的仍是原生中转腿的延迟。
 * - 现有覆盖缺口：PathRouter 的被动读取测试只覆盖原生 UDP。设备卡片的测试直接注入已计算的 RTT。
 * - 最小失败输入：一个原生中转腿的 180 ms 样本和同一对端 WebRTC 的 24 ms 样本。
 * - tier：unit，真实 NativeTransport 和 AgentNetSocket，原生引擎与 WebRTC 测量输入用替身。
 * - 实测耗时：该文件单独运行 1.51 秒（Vitest）。
 */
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

/** 测试价值
 * - 生产入口与可观察结果：经中转时 NativeChannel 在控制流上告诉对方自己到中转走 UDP 还是 WebSocket（`{"relayVia":…}`），
 *   变了再说一次；对方说的进 `pathMetrics().peerRelayVia`，远程连接拓扑据此在经中转的线上写对方那一段。
 * - Bug／规则依据：2026-11-27 用户反馈经中转的设备线重复标注本机的传输方式。协议约定见 docs/dev-rules/protocol-compatibility/agent-net-udp-relay.md「告诉对方自己那一段」。
 * - 现有覆盖缺口：控制流此前只有候选、会话宣告与选路偏好，没有这一项。
 * - 最小失败输入：带 `path-routing` 的引擎替身、一条经中转的连接；本机中转 UDP 先通后断；对方先发旧节点也发的候选，
 *   再发 `{"relayVia":"websocket"}`，再发一行不认识的值。
 * - tier：unit，真实 NativeTransport/NativeChannel，引擎用替身，假计时器。
 */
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
  // What this side wrote on its control stream after the kind byte, one JSON value per line.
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

    // This side's relay UDP stopped carrying data: the next reprobe round says so, once.
    relayUp = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(transport.relayRoute()?.via).toBe('websocket');
    expect(sentRelayLegs()).toEqual([{ relayVia: 'udp' }, { relayVia: 'websocket' }]);
  } finally { await transport.close(); vi.useRealTimers(); }
});

/** 测试价值
 * - 生产入口与可观察结果：NativeTransport 的连接在引擎收走排队字节时调 `onDrain`；PortableSocket 据此在整体积压回落到 128 KB
 *   以下时发 drain，电脑端 Main 的 Device Link 马上发下一大帧（worker.ts `reportBuffered`）。
 * - Bug 依据：2026-11-23 迁移前审计：原生连接只在自己的积压从 128 KB 以上落到以下时才调；几条连接各自不到 128 KB、加起来超过时，
 *   哪条都不会越线，socket 一直不发 drain，Main 要等每秒一次的状态快照。WASM 连接在核心每次收走字节时都调。
 * - 现有覆盖缺口：portableSocket.test.ts 用替身连接测 socket 的判断，不测原生连接什么时候调。
 * - 最小失败输入：一条连接排了 100 KB（低于水位），引擎全部收下。tier：unit，引擎用替身。
 */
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

/** 测试价值
 * - 生产入口与可观察结果：电脑端原生引擎的 NativeTransport 把 STUN 与中转 UDP 的 `host:port` 先经 `resolveUdpServer` 解析再交给引擎
 *   （`stun`、`relayUdp` 命令里的地址），换网后重新解析，地址变了就让引擎改到新地址。
 * - Bug 依据：#12175（2026-11-22）给 WASM 传输加了透明代理 Fake-IP（198.18.0.0/15）避让：往 Fake-IP 发 STUN 和中转 UDP 会走代理的分流，
 *   端口和真实 IP 不同，对端端口受限时永远打不通。原生引擎自己用系统 DNS 解析，电脑改跑原生引擎后会回到这个问题。
 * - 现有覆盖缺口：stun.ts 的单测只测解析函数本身；没有测原生传输把解析结果交给引擎、并在换网后更新。
 * - 最小失败输入：中转 UDP 主机名解析成一个地址；换网后解析成另一个（凭据不变）；解析迟迟不回。tier：unit，引擎用替身。
 */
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
  // One relay WebSocket session: the same credentials throughout (review of #12184: a new address went nowhere while they stayed).
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32) };
  let answer = '203.0.113.9', answered!: () => void;
  const firstAnswer = new Promise<void>(resolve => { answered = resolve; });
  const transport = await NativeTransport.create(engine, { admit: () => true, admittedPeers: () => [], onIncoming: () => undefined,
    relayUdpServer: 'relay.example:3478', stunServers: ['relay.example:3478'],
    resolveUdpServer: async (server) => { await firstAnswer; return server.replace('relay.example', answer); },
    relay: { deviceId: local.deviceId, udpCredentials: () => credentials,
      uplink: { kind: 'agent-net', send: () => undefined, onDatagram: () => undefined, close: () => undefined } } });
  try {
    // The transport is there before the name is resolved, and the engine is not handed the name meanwhile.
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

/** 测试价值
 * - 生产入口与可观察结果：电脑端原生引擎（`udp-rebind`）在换网/发送错误/UDP 黑洞后重绑了新的本地 UDP 端口，
 *   `NativeTransport` 从 `poll` 的 `udpRebind` 读取新端口并同步 `dial.udp.port`、清空旧 STUN `mapped` 候选并向现有连接重报、
 *   对同一代 `gen` 仅触发一次 `onLocalPortChanged(port, reason)`，随后新一轮 STUN 映射回到 `candidates()`。
 * - Bug 依据：PR #12887 审计发现桌面默认改走 Rust 原生引擎（#12184）后，原生端不会重绑 UDP socket，`NativeTransport` 也未同步
 *   `udpPort` / `onLocalPortChanged`，导致网络切换或休眠唤醒后继续对外宣告旧端口且无法回调发现层/日志。
 * - 现有覆盖缺口：已有原生测试的 `udpPort` 全程不变，未覆盖 `poll` 返回 `udpRebind` 时的端口更新、去重和候选重报。
 * - 最小失败输入：1 条已建立通道 + 旧 STUN 映射；引擎连续两轮 `poll` 上报同一 `udpRebind`（`gen: 1, port: 41001, reason: 'udp-blackhole'`），随后上报新映射。
 * - tier：unit，真实 `NativeTransport`/`NativeChannel`，内存引擎桩 + 假计时器；约 15 毫秒。 */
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

    // Engine rebounds UDP socket on silent blackhole; repeated polls with the same gen notify once.
    udpPort = 41001;
    mapped = [];
    udpRebind = { gen: 1, port: 41001, reason: 'udp-blackhole' };
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.dial.udp?.port).toBe(41001);
    expect(transport.candidates()).toEqual([{ address: '192.168.1.5', port: 41001 }]);
    expect(portChanges).toEqual([{ port: 41001, reason: 'udp-blackhole' }]);
    expect(writes.some(w => w.includes('"192.168.1.5"') && w.includes('41001'))).toBe(true);

    // Fresh STUN mapping arrives for the rebound port.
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

/** 测试价值
 * - 生产入口与可观察结果：`NativeTransport.networkChanged()` 与 `applyPoll()` 的 `udpRebind`（换网与黑洞重绑）
 *   必须清掉旧端口的 NAT-PMP/UPnP 候选，并以新绑定的本地 UDP 端口刷新 `portMapper`；当 `migrate` 处于冷却未重绑时
 *   仍按当前端口刷新网关映射。
 * - Bug 依据：2026-12-01 实机日志（Mac Studio `20:35:29` `rebound UDP socket (reason=network-changed)` 后
 *   `portPreserving=true -> false`、`candidates=public:1 -> public:2` 且手机 4G/5G 无法再直连），根因为
 *   `networkChanged()` 在 `migrate` 之前用旧端口刷 `portMapper`，而 `udpRebind` 收到新端口后漏清 `portMapped` 且漏刷 `portMapper`。
 * - 现有覆盖缺口：已有 `udpRebind` 用例未挂载 `createPortMap`，`portMap.test.ts` 的引擎桩未开启 `udp-rebind`。
 * - 最小失败输入：1 个启用 `udp-rebind` + `createPortMap` 的 `NativeTransport`，初始端口 40000 已完成 NAT-PMP，
 *   随后触发 `networkChanged()` 重绑至 41001，再经历无 `networkChanged()` 的黑洞重绑至 42002。
 * - tier：unit，内存引擎桩 + 假计时器；< 50ms。 */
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

    // 1. Explicit networkChanged() rebounds 40000 -> 41001: must NOT renew 40000, must clear stale mapping and refresh 41001.
    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshed).toEqual([40000, 41001]);
    expect(transport.candidates()).toEqual([{ address: '192.168.68.59', port: 41001 }]);
    expect(transport.diagnostics().portMapped).toBeNull();

    // New NAT-PMP + STUN recover on 41001 -> back to single port-preserving public candidate.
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

    // 2. Cooldown networkChanged() without rebind (e.g. Wi-Fi A -> B keeping port 41001): still forces gateway refresh on 41001.
    nextMigrateRebound = false;
    transport.networkChanged();
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshed).toEqual([40000, 41001, 41001]);

    // 3. Background udp-blackhole rebind (no networkChanged call) 41001 -> 42002: clears old NAT-PMP and refreshes 42002.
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

/** 测试价值
 * - 生产入口与可观察结果：`NativeTransport` 结合引擎上报的 `udpPortV6` 与本地网卡地址生成候选列表，
 *   过滤链路本地/回环 IPv6、限制本地 IPv6 数量防止挤占前 4 个首轮探测槽位、按「公网 IPv4 → 公网 IPv6 → 内网 IPv4 → 内网 IPv6」排序，
 *   且在 `udpRebind` 携带 `portV6` 时同步更新；同时验证 `PathRouter` 长期停留在中转时经 `onLog` 仅输出脱敏原因与计数（不泄露 IP/端口）。
 * - 规则依据：2026-12-01 直连增强（IPv6 直连 + 脱敏中转原因诊断 + `log-upload-and-redaction.md` 零 IP/端口泄露）。
 * - 现有覆盖缺口：此前无测试覆盖 `udpPortV6` 候选配对/上限/排序及 `staying on relay` 脱敏诊断。
 * - 最小失败输入：含多个全局 IPv6、ULA、fe80 链路本地与 IPv4 的本机地址列表 + 停留在 relay 且探测无回包的通道。
 * - tier：unit，内存引擎桩 + 假计时器；< 50ms。 */
it('pairs bounded usable IPv6 candidates with udpPortV6 in priority order and emits sanitized stay-on-relay diagnostics', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const local = generateIdentity('native-v6-diag'), remote = generateIdentity('remote-v6-diag');
  const key = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  let nextStream = 0;
  let udpPort = 40000;
  let udpPortV6: number | null = 40006;
  let udpRebind: { gen: number; port: number; portV6: number | null; reason: string } | null = null;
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
      if (command.op === 'write') return Buffer.from(command.data as string, 'base64url').length as T;
      if (command.op === 'poll') {
        const events = !openedControl ? [{ kind: 'open', stream: 99 }] : [];
        openedControl = true;
        const data = incomingData;
        incomingData = [];
        return {
          packets: [],
          mapped: [{ address: '203.0.113.1', port: 40000 }],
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
    }, [
      '192.168.68.59',
      'fe80::1',
      '::1',
      '2400:cb00:2048:1::1',
      '2400:cb00:2048:1::2',
      '2400:cb00:2048:1::3',
      'fd7a:115c:a1e0::1',
      'fd7a:115c:a1e0::2',
    ], true);
    await vi.advanceTimersByTimeAsync(100);
    // Ordering: public IPv4 -> up to 2 global IPv6 -> private IPv4 -> 1 private ULA IPv6; fe80/::1 excluded.
    expect(transport.candidates()).toEqual([
      { address: '203.0.113.1', port: 40000 },
      { address: '2400:cb00:2048:1::1', port: 40006 },
      { address: '2400:cb00:2048:1::2', port: 40006 },
      { address: '192.168.68.59', port: 40000 },
      { address: 'fd7a:115c:a1e0::1', port: 40006 },
    ]);

    // Peer announces no candidates -> after 2 reprobe rounds (~20s) emits sanitized `no-peer-candidates` once.
    await vi.advanceTimersByTimeAsync(21_000);
    const noCandLogs = logs.filter((l) => l.message.includes('staying on relay'));
    expect(noCandLogs).toHaveLength(1);
    expect(noCandLogs[0].message).toContain('peer 10e28030 staying on relay');
    expect(noCandLogs[0].message).toContain('reason=no-peer-candidates');
    expect(noCandLogs[0].message).toContain('peerCandidates=public:0,local:0');

    // Peer announces 1 public + 1 local candidate whose probes go unanswered -> emits `probes-unanswered` once, no raw IPs.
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

    // udpRebind updates both v4 and v6 ports.
    udpPort = 41001;
    udpPortV6 = 41006;
    udpRebind = { gen: 1, port: 41001, portV6: 41006, reason: 'network-changed' };
    await vi.advanceTimersByTimeAsync(120);
    expect(transport.candidates()).toContainEqual({ address: '2400:cb00:2048:1::1', port: 41006 });
    expect(transport.candidates()).toContainEqual({ address: '192.168.68.59', port: 41001 });
  } finally {
    await transport?.close();
    vi.useRealTimers();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：经正式加密 Device Link（DeviceLinkClient -> AgentNetSocket.sendGuarded -> NativeTransport binary-io），
 *   终端 read 回包与 data 推送已被加密 socket 接纳并排入 NativeChannel.data、尚未提交原生引擎时，关闭再开启远程终端开关，
 *   验证提交给原生引擎的流字节中不包含任何旧终端输出，旧 read 被原位替换为 REMOTE_TERMINAL_DISABLED、旧 data 变为 transport-skip，
 *   而 write 回包与 closed(disabled) 通知完整送达。
 * - Bug 依据：PR #15381 评审（#6183993461），帧离开 DeviceLinkClient.peer.pending 进入下层加密 socket 异步队列后，
 *   旧实现无法在原生引擎提交前拦截。
 * - 现有覆盖缺口：packages/device-link 单测仅使用同步内存 socket，不经过 AgentNetSocket 与 NativeTransport Outgoing 队列。
 * - 最小失败输入：暂停原生引擎一次 binary-io 回合，在队列积压期间注入 read/data/write/closed 四帧，开关 OFF->ON 后放行。
 * - tier：unit，使用真实 DeviceLinkClient、AgentNetSocket 与 NativeTransport，仅原生引擎口由确定性替身驱动。
 */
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

    // Deliver inbound reliable link-open from `phone` over NativeTransport poll.
    inboundArmed = true;
    transport.wake();
    await linkOpenReceived;

    await vi.waitFor(() => {
      expect(submittedStreamChunks.length).toBeGreaterThan(0);
      expect(socket.bufferedAmount).toBe(0);
    });
    submittedStreamChunks.length = 0;

    // Hold native engine on a barrier write so all subsequent terminal frames sit in NativeChannel.data
    // BEFORE NativeChannel.plan() submits them to the engine.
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

    // Toggle OFF then immediately BACK ON before the native engine takes the next turn.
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

/** 测试价值
 * - 生产入口与可观察结果：经真实 `DeviceLinkClient` -> `AgentNetSocket.sendGuarded` -> `NativeTransport`（`binary-io`），
 *   原生引擎对受保护的终端 `read` 回包发生短写（只接收前 40 字节、`offset > 0`），随后发生撤权并重开；
 *   验证旧连接立即放弃/关闭且绝不提交剩余后缀字节或排队中的旧 `data` 推送，随后 `PortableSocket` 拨出新连接并在干净流上
 *   交付可完整解码的 `REMOTE_TERMINAL_DISABLED`、`transport-skip`、`write` 回包与 `closed(disabled)` 通知。
 * - Bug 依据：PR #15381 评审（#6184555863 第 2 项），引擎短写后若只检查 `offset === 0`，撤权后下一轮仍会提交后缀。
 * - 现有覆盖缺口：前一用例在首字节提交前拦住整帧，未覆盖 `0 < offset < length` 短写后的流重置与恢复。
 * - 最小失败输入：首轮 `io()` 仅返回 `written = [40]` 截断受保护 `read` 帧，暂停后触发撤权，放行后拨通新连接并交付恢复帧。
 * - tier：unit，真实 `DeviceLinkClient`、`AgentNetSocket` 与 `NativeTransport`，原生引擎替身可控短写。
 */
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

    // Revoke (toggle OFF -> ON) while offset === 40 > 0.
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

    // Conn 1 received ZERO bytes after the 40-byte short write, and its data stream was abandoned.
    const conn1Total = Buffer.concat(chunksByConn.get(1) ?? []);
    expect(conn1Total.length).toBe(40);
    expect(abandonedStreams.some((entry) => entry.connId === 1)).toBe(true);

    // Neither conn 1 nor the recovered connection ever received the revoked suffix or trailing push secret.
    const allBytesUtf8 = [...chunksByConn.values()]
      .flat()
      .map((b) => Buffer.from(b).toString('utf8'))
      .join('');
    expect(allBytesUtf8).not.toContain('SHORT_SUFFIX_MUST_NEVER_SUBMIT');
    expect(allBytesUtf8).not.toContain('TRAILING_PUSH_SECRET');

    // Every frame submitted on the recovered connection decodes cleanly with strict 4-byte framing.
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

/** 测试价值
 * - 生产入口与可观察结果：当对端支持 `dataReset` 并在同一条 Agent-Net 加密连接上同时运行无关的 Session RPC 与
 *   Session v2 正文流（`SESSION_BODY_KIND`）时，受保护的终端 `read` 回包触发原生引擎短写后被撤权；
 *   验证仅废弃并重建受影响的 `DATA` 流（不关闭整条连接、不中断已挂接 `SessionPeer`），同连接上的无关会话 RPC 与正文流
 *   继续完整写出，且新 `DATA` 流以完整 4 字节长度前缀交付 `REMOTE_TERMINAL_DISABLED`、`write` 回包与 `closed(disabled)`。
 * - Bug 依据：PR #15381 评审（#6185010398 第 2 项），短写撤权关闭整条连接会打断同设备上的 Agent-Net 会话与正文流。
 * - 现有覆盖缺口：前一短写撤权单测未挂接 Agent-Net 会话，且测试的是旧端整连接重建回退路径。
 * - 最小失败输入：对端在 CONTROL 流声明 `dataReset: true` 与 `agent-net-session-v1`/`v2`，在会话 RPC + body 流活跃期间触发 DATA 流短写撤权。
 * - tier：unit，真实 `DeviceLinkClient`、`AgentNetSocket`、`NativeTransport` 与 `SessionPeer`。
 */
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

    // Access the live channel's SessionWire to write an unrelated Session RPC lane message & Session v2 body stream!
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

    // Send an ordinary unguarded RPC reply BEFORE the guarded read reply so it sits in `this.data`'s core send buffer.
    client.sendInvokeResult(phone.deviceId, 'req-prior-normal', { ok: true, result: { normal: 'MUST_SURVIVE_CORE_BUF' } });

    // Trigger short write on the dedicated guarded DATA stream while concurrently running Session RPC + v2 body stream.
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

    // Enqueue unrelated Agent-Net Session RPC & Session v2 body on the SAME connection before revoking terminal!
    const sessionRpcBytes = Buffer.from('UNRELATED_SESSION_RPC_PAYLOAD_OK', 'utf8');
    wire.write('normal', sessionRpcBytes);
    const bodyWriter = wire.openBody!('normal', 42)!;
    expect(bodyWriter).not.toBeNull();
    bodyWriter.write(Buffer.from('UNRELATED_SESSION_BODY_STREAM_OK', 'utf8'));
    bodyWriter.finish();

    // Revoke terminal authorization (OFF -> ON) while guarded DATA stream has offset === 40 > 0.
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

    // Connection 1 NEVER closed and the attached Agent-Net Session was NEVER broken/disposed!
    expect(closedConns.size).toBe(0);
    expect(sessionBroken).toBeNull();

    // ONLY the dedicated guarded DATA stream was abandoned (with 0 suffix bytes); `this.data` (stream 1) was NEVER abandoned!
    expect(abandonedStreams).toContainEqual({ connId: 1, stream: replacementDataStreamId! });
    expect(abandonedStreams.some((entry) => entry.stream === initialDataStreamId)).toBe(false);
    expect(Buffer.concat(chunksByStream.get(replacementDataStreamId!) ?? []).length).toBe(41); // 1-byte DATA prefix + 40-byte short write
    const allUtf8 = [...chunksByStream.values()].flat().map((b) => Buffer.from(b).toString('utf8')).join('');
    expect(allUtf8).not.toContain('SCOPED_SUFFIX_NEVER_SENT');

    // Untouched `this.data` stream decodes cleanly with prior normal RPC + DISABLED replacement + write + closed(disabled)!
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

/** 测试价值
 * - 生产入口与可观察结果：Native 标量桥（不含 `binary-io`，走 `flushStream()` 异步 `op: 'write'` 循环）发生短写后在循环内触发撤权，
 *   验证 `flushStream()` 绝不以 `stream: null` 调用 `op: 'write'`，能干净放弃旧流、重开流并提交替代帧与后续普通回包。
 * - Bug 依据：PR #15381 评审（#6185377616 第 3 项），标量写循环此前仅在入口开流，循环内重置后写入了空流号。
 * - 现有覆盖缺口：既有短写单测全部走 `binary-io`（`engine.io()`），未覆盖标量 `flushStream()` 路径。
 * - 最小失败输入：不宣告 `binary-io`，首轮 `op: 'write'` 返回 `40` 后在微任务内撤权，核对所有 `write` 调用均携带合法整数流号。
 * - tier：unit，真实 `NativeTransport` 标量写循环 + 确定性引擎替身。
 */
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
          // Record ONLY the 40 bytes actually accepted by the engine, and revoke before the next flushStream loop turn!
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
    // Wait deterministically for the poll turn that delivers peer CONTROL `{ dataReset: true }`.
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

    // Every single scalar write call MUST have a valid positive integer stream id (NEVER null/undefined!).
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

/** 测试价值
 * - 生产入口与可观察结果：支持 `dataReset: true` 的优雅关闭在慢链路上出现高优先级 `CONTROL` FIN 先于 `DATA` 尾部到达时，
 *   分别验证 Native (`NativeChannel`) 与 WASM (`CoreChannel`) 均保留通道接收、完整交付迟到的 `DATA` 尾部帧，待最终 `DATA` 流
 *   结束（FIN）后再关闭通道。
 * - Bug 依据：PR #15381 评审（#6185377616 第 2 项），收到 `CONTROL` FIN 立即关链会丢弃慢链路尾部 `DATA` 帧。
 * - 现有覆盖缺口：此前缺少 `CONTROL FIN` 先于 `DATA` 尾部到达的双向顺序单测。
 * - 最小失败输入：先注入 `CONTROL`（`dataReset: true`）与 `DATA` 打开事件，随后先发 `CONTROL finish`，再发 `DATA` 尾部字节与 `DATA finish`。
 * - tier：unit，真实 `NativeChannel` 与 `CoreChannel` 接收状态机。
 */
it('delivers trailing DATA frames when CONTROL FIN arrives before DATA FIN on both NativeChannel and WASM CoreChannel', async () => {
  // 1) NativeChannel path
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
          // CONTROL FIN arrives BEFORE trailing DATA bytes!
          step = 4;
          events = [{ kind: 'finish', stream: 70 }];
        } else if (step === 5) {
          // Trailing DATA bytes arrive AFTER CONTROL FIN, followed by DATA FIN.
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

    // Step 3: CONTROL FIN arrives first -> channel MUST remain open waiting for active DATA stream!
    step = 3;
    transport.wake();
    await vi.waitFor(() => { expect(step).toBe(4); });
    expect(nativeClosed).toBe(false);

    // Step 5: trailing DATA bytes + DATA FIN arrive -> tail delivered intact, THEN channel closes!
    step = 5;
    transport.wake();
    await vi.waitFor(() => {
      expect(Buffer.concat(nativeChunks).toString('utf8')).toBe('HEAD_FRAME_FINAL_TAIL_BYTES');
      expect(nativeClosed).toBe(true);
    });
  } finally {
    await transport.close();
  }

  // 2) WASM CoreChannel path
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

  // CONTROL ends BEFORE DATA tail arrives -> channel must stay open!
  ctrlRecv.emit('end');
  expect(wasmClosed).toBe(false);

  // DATA tail arrives AFTER CONTROL FIN, then DATA ends -> tail delivered intact and channel closes!
  dataRecv.emit('data', dataTail);
  expect(Buffer.concat(wasmChunks).toString('utf8')).toBe('HEAD_FRAME_FINAL_TAIL_BYTES');
  dataRecv.emit('end');
  expect(wasmClosed).toBe(true);
});

/** 测试价值
 * - 生产入口与可观察结果：连接建立后在远端 `CONTROL` 的 `dataReset: true` 能力声明到达之前，
 *   先提交普通帧再提交受保护终端帧，随后才收到能力声明并触发短写撤权；分别验证 Native (`NativeChannel`) 与
 *   WASM (`CoreChannel`) 均不在能力未定时将受保护帧混入主 `DATA` 流，撤权仅废弃隔离后的受保护流，
 *   普通帧与禁用替代帧均可完整送达。
 * - Bug 依据：PR #15381 评审（#6185725419 第 2 项），能力声明迟到时混流会导致短写撤权废弃主 `DATA` 流。
 * - 现有覆盖缺口：此前测试均先收到 `dataReset: true` 再提交受保护帧。
 * - 最小失败输入：先 `send(normal)` + `send(guarded, guard)`，再投递 `CONTROL { dataReset: true }`，随后在受保护流短写并撤权。
 * - tier：unit，真实 `NativeChannel` 与 `CoreChannel`。
 */
it('does not mix guarded frames into primary DATA stream when dataReset capability arrives late, on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-late-cap');
  const phone = generateIdentity('a-phone-late-cap');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  // 1) NativeChannel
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

    // Submit normal frame AND guarded frame BEFORE peer CONTROL { dataReset: true } arrives!
    nativeCh!.send(Buffer.from('NORMAL_BEFORE_CAP', 'utf8'));
    nativeCh!.send(
      Buffer.from(`LATE_CAP_PREFIX_${'Z'.repeat(120)}_LATE_CAP_SUFFIX_NEVER_SENT`, 'utf8'),
      { isAuthorized: () => authorized, replacement: Buffer.from('LATE_CAP_DISABLED', 'utf8') },
    );

    await vi.waitFor(() => {
      const s1 = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1).toContain('NORMAL_BEFORE_CAP');
    }, { interval: 5 });
    // Guarded frame MUST NOT have mixed into stream 1 while capability was undecided!
    expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).not.toContain('LATE_CAP_PREFIX_');

    // Now deliver peer CONTROL { dataReset: true } -> guarded frame opens isolated stream, short-writes, and revokes!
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

  // 2) WASM CoreChannel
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
  // Send normal + guarded BEFORE peer CONTROL { dataReset: true } arrives.
  coreCh.send(Buffer.from('WASM_NORMAL_BEFORE_CAP', 'utf8'));
  coreCh.send(Buffer.from('WASM_GUARDED_SECRET', 'utf8'), {
    isAuthorized: () => true,
    replacement: Buffer.from('WASM_DISABLED', 'utf8'),
  });
  // Primary DATA stream (id=1) got normal frame only — guarded frame was NOT mixed into stream 1!
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('WASM_NORMAL_BEFORE_CAP');
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).not.toContain('WASM_GUARDED_SECRET');

  // Deliver peer CONTROL { dataReset: true } -> guarded frame routes to isolated stream (id=3)!
  const ctrlRecv = Object.assign(new EventEmitter(), { id: 90 });
  fakeConn.emit('stream', ctrlRecv);
  ctrlRecv.emit('data', ctrlCap);
  expect(Buffer.concat(streamWrites.get(3) ?? []).toString('utf8')).toContain('WASM_GUARDED_SECRET');
  expect(wasmPartialRevoke).not.toBeNull();
  // Trigger partial-write revoke on stream 3 -> replacement goes onto untouched stream 1!
  wasmPartialRevoke!([{ bytes: Buffer.from('WASM_DISABLED', 'utf8') }]);
  expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('WASM_DISABLED');
  coreCh.close({ drain: false });
});

/** 测试价值
 * - 生产入口与可观察结果：发送端优雅关闭前在 `CONTROL` 写出 `{ closeDataStreams: [71, 72] }` 再发 `CONTROL FIN`，
 *   即使新开的受保护 `DATA` 流（`72`）的首包尚未到达，Native (`NativeChannel`) 与 WASM (`CoreChannel`) 均保持连接开启，
 *   完整接收迟到流 `72` 的首包、载荷与 FIN 后才关闭连接。
 * - Bug 依据：PR #15381 评审（#6185725419 第 3 项），新开 `DATA` 流首包晚于 `CONTROL FIN` 到达时此前会提前关链丢帧。
 * - 现有覆盖缺口：既有 `CONTROL FIN` 测试预先打开了 `DATA` 流，未覆盖首包晚于 `CONTROL FIN` 的情形。
 * - 最小失败输入：先结束已知流 `71` 并发送 `{ closeDataStreams: [71, 72] }` + `CONTROL FIN`，之后才投递流 `72` 的 `open`、`data`、`finish`。
 * - tier：unit，真实 `NativeChannel` 与 `CoreChannel`。
 */
it('waits for an unopened DATA stream declared in closeDataStreams when CONTROL FIN arrives before its first packet on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-unopened');
  const phone = generateIdentity('a-phone-unopened');
  const peerKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  const ctrlInit = Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8');
  const ctrlBoundary = Buffer.from(`${JSON.stringify({ closeDataStreams: [71, 72] })}\n`, 'utf8');
  const data71 = Buffer.concat([Buffer.from([0x44]), Buffer.from('STREAM_71_OK')]);
  const data72 = Buffer.concat([Buffer.from([0x44]), Buffer.from('LATE_FIRST_PACKET_72_OK')]);

  // 1) NativeChannel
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
          // CONTROL declares closeDataStreams=[71, 72] and sends FIN BEFORE stream 72 has even opened!
          step = 4;
          data = [{ stream: 70, data: ctrlBoundary.toString('base64url') }];
          events = [{ kind: 'finish', stream: 70 }];
        } else if (step === 5) {
          // Stream 72's VERY FIRST packet (open + data + finish) arrives AFTER CONTROL FIN!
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
    // Stream 72 hasn't opened yet, so channel MUST remain open waiting for it!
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

  // 2) WASM CoreChannel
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

  // CONTROL announces closeDataStreams=[71, 72] and ends BEFORE stream 72 opens!
  ctrlRecv.emit('data', ctrlBoundary);
  ctrlRecv.emit('end');
  expect(wasmClosed).toBe(false);

  // Stream 72 opens and delivers its first packet + end AFTER CONTROL FIN -> delivered intact, then closes!
  const data72Recv = Object.assign(new EventEmitter(), { id: 72 });
  fakeConn.emit('stream', data72Recv);
  data72Recv.emit('data', data72);
  expect(Buffer.concat(wasmChunks).toString('utf8')).toBe('STREAM_71_OKLATE_FIRST_PACKET_72_OK');
  data72Recv.emit('end');
  expect(wasmClosed).toBe(true);
});

/** 测试价值
 * - 生产入口与可观察结果：覆盖评审第 14 轮两项边界修复（NativeChannel 与 CoreChannel 双端）：
 *   1) 对端 `CONTROL { dataReset: true }` 延迟超过 250ms（350ms 后才到达）时，受保护帧始终隔离在 `pendingGuarded`
 *      不落入主 `DATA` 流；迟到声明到达后路由到独立受保护流并短写撤权，主 `DATA` 上的普通 RPC 与撤权替代帧均完整送达。
 *   2) 真实双端单向能力声明场景：发送端尚未收到对端 `CONTROL`（`peerDataReset === false`），接收端已收到发送端的
 *      `dataReset: true`；发送端优雅关闭时仍无条件在 `CONTROL FIN` 前写出 `{ closeDataStreams: [...] }`，
 *      即使 `CONTROL FIN` 先于最后 `DATA` 流首包到达接收端，接收端也完整接收该 `DATA` 后再关闭。
 * - Bug 依据：PR #15381 评审（#6186128900 第 1、2 项）。
 * - 现有覆盖缺口：此前测试在 250ms 内投递能力声明，且关闭边界测试向接收端手工注入清单、未验证实际发送端单向声明行为。
 * - 最小失败输入：350ms 后投递 `dataReset: true` 并短写撤权；真实发送端在未收对端 CONTROL 时 `close({ drain: true })` 并将 CONTROL 先于 DATA 投给真实接收端。
 * - tier：unit，真实 `NativeChannel` 与 `CoreChannel` 双端交互。
 */
it('keeps guarded frames isolated even when dataReset arrives after 350ms and emits closeDataStreams under one-way capability on both NativeChannel and CoreChannel', async () => {
  const host = generateIdentity('z-host-r14');
  const phone = generateIdentity('a-phone-r14');
  const hostKeyHex = Buffer.from(host.transportKey, 'base64url').toString('hex');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  // --- Part 1: >250ms delayed dataReset capability on BOTH NativeChannel and CoreChannel ---
  // 1A) NativeChannel with fake timers advancing 350ms before CONTROL { dataReset: true } arrives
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
      // Advance 350ms (> old 250ms timer): guarded frame MUST STILL NOT enter primary DATA stream (id=1)!
      await vi.advanceTimersByTimeAsync(350);
      const s1Before = Buffer.concat(writesByStream.get(1) ?? []).toString('utf8');
      expect(s1Before).toContain('NATIVE_NORMAL_RPC_1');
      expect(s1Before).not.toContain('NATIVE_GUARDED_350MS_');

      // Deliver late CONTROL { dataReset: true } at t=350ms -> isolated guarded stream short-writes & revokes!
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

    // 1B) WASM CoreChannel with fake timers advancing 350ms before CONTROL { dataReset: true } arrives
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

    // Advance 350ms (> old 250ms timer): guarded frame MUST STILL NOT leak into primary DATA stream (id=1)!
    await vi.advanceTimersByTimeAsync(350);
    expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).toContain('CORE_NORMAL_RPC_1');
    expect(Buffer.concat(streamWrites.get(1) ?? []).toString('utf8')).not.toContain('CORE_GUARDED_AFTER_350MS_SECRET');

    // Late CONTROL { dataReset: true } arrives at t=350ms -> routes guarded frame to isolated stream 3!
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

  // --- Part 2: Two-endpoint one-way capability close boundary (Actual Sender -> Actual Receiver) ---
  // 2A) WASM CoreChannel Sender (never received Receiver's CONTROL!) -> CoreChannel Receiver (received Sender's dataReset: true)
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

    // Sender NEVER receives Receiver's CONTROL! Sender writes final DATA and calls graceful close().
    senderCh.send(Buffer.from('ONE_WAY_WASM_FINAL_DATA', 'utf8'));
    senderCh.close({ drain: true });

    // Sender's CONTROL (stream 2) contains initial dataReset:true + closeDataStreams:[1] + FIN!
    const senderCtrl = senderStreams.get(2)!;
    const senderData = senderStreams.get(1)!;
    expect(senderCtrl.finished).toBe(true);
    expect(senderData.finished).toBe(true);
    const ctrlAll = Buffer.concat(senderCtrl.chunks);
    expect(ctrlAll.toString('utf8')).toContain('"closeDataStreams":[1]');

    // Deliver Sender's ENTIRE CONTROL (including FIN) to Receiver BEFORE Sender's DATA stream 1 even opens!
    const recvCtrlStream = Object.assign(new EventEmitter(), { id: 2 });
    receiverConn.emit('stream', recvCtrlStream);
    recvCtrlStream.emit('data', ctrlAll);
    recvCtrlStream.emit('end');
    // Receiver MUST stay open waiting for stream 1 declared in closeDataStreams!
    expect(recvClosed).toBe(false);

    // Now deliver Sender's DATA stream 1 -> full payload delivered, then Receiver closes cleanly!
    const recvDataStream = Object.assign(new EventEmitter(), { id: 1 });
    receiverConn.emit('stream', recvDataStream);
    recvDataStream.emit('data', Buffer.concat(senderData.chunks));
    expect(Buffer.concat(recvData).toString('utf8')).toBe('ONE_WAY_WASM_FINAL_DATA');
    recvDataStream.emit('end');
    expect(recvClosed).toBe(true);
    senderCh.close({ drain: false });
  }

  // 2B) NativeChannel Sender (never received Receiver's CONTROL!) -> NativeChannel Receiver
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

      // Sender has NEVER received Receiver's CONTROL; writes final DATA and closes gracefully!
      senderNativeCh!.send(Buffer.from('ONE_WAY_NATIVE_FINAL_DATA', 'utf8'));
      senderNativeCh!.close({ drain: true });

      await vi.waitFor(() => {
        expect(senderFinished.has(1)).toBe(true);
        expect(senderFinished.has(2)).toBe(true);
      });
      ctrlPayload = Buffer.concat(senderWrites.get(2) ?? []);
      dataPayload = Buffer.concat(senderWrites.get(1) ?? []);
      expect(ctrlPayload.toString('utf8')).toContain('"closeDataStreams":[1]');

      // Deliver Sender's CONTROL (dataReset:true + closeDataStreams:[1] + FIN) BEFORE DATA stream 1 opens!
      recvStep = 1;
      receiverTransport.wake();
      await vi.waitFor(() => { expect(recvStep).toBe(2); });
      expect(recvClosed).toBe(false);

      // Deliver Sender's DATA stream 1 -> complete payload received, then Receiver closes!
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

/** 测试价值
 * - 生产入口与可观察结果：覆盖评审第 15 轮两项传输边界修复（NativeChannel 与 CoreChannel 双端）：
 *   1) 收到对端反向 `CONTROL` 能力声明前发生连接替换（`AgentNetSocket.adopt` 触发旧连接 `close()` 优雅排空），
 *      旧连接主 `DATA` 流已有在途普通 RPC、同时待协商 `pendingGuarded` 持有受保护帧：
 *      - `close()` 不再按 legacy 把受保护帧混入主 `DATA` 流；
 *      - 无论在排空期内直接撤权（经 `AgentNetSocket.scrubUnauthorizedPending()` 路由到 `drainingChannels`），
 *        还是排空期内迟到收到 `CONTROL { dataReset: true }` 后于隔离流短写撤权，主 `DATA` 流均绝不被废弃，
 *        在途普通 RPC 与撤权替代回包均完整交付。
 *   2) WASM `CoreChannel` 持续扣住反向 `CONTROL` 时，经 `DeviceLinkClient.scrubUnauthorizedPending()` →
 *      `AgentNetSocket.scrubUnauthorizedPending()` → `CoreChannel.scrubPendingGuarded()` 立即释放 `bufferedAmount`
 *      并经主 `DATA` 流发出撤权替代回包，不被迟到 `CONTROL` 卡死。
 * - Bug 依据：PR #15381 评审（#6186574808 第 1、2 项）。
 * - 现有覆盖缺口：此前 `close()` 把未协商受保护帧转入主 `DATA` 流，且 WASM 未在撤权时主动清理 `pendingGuarded`。
 * - 最小失败输入：延迟反向 CONTROL，入队普通 RPC + 受保护帧，触发连接替换关闭并撤权；以及扣住 CONTROL 直接调用 `scrubUnauthorizedPending()`。
 * - tier：unit，真实 `DeviceLinkClient` + `AgentNetSocket` + `NativeChannel` / `CoreChannel`。
 */
it('preserves primary DATA normal RPCs during connection-replacement close before CONTROL and scrubs WASM pendingGuarded while CONTROL is still withheld', async () => {
  const host = generateIdentity('z-host-r15');
  const phone = generateIdentity('a-phone-r15');
  const phoneKeyHex = Buffer.from(phone.transportKey, 'base64url').toString('hex');

  // --- 1) WASM CoreChannel: (A) scrub while CONTROL is withheld; (B) connection-replacement close before CONTROL ---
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

    // 1A) WASM scrub while reverse CONTROL is STILL withheld via real DeviceLinkClient -> AgentNetSocket -> CoreChannel!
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
      // Adopt `first.ch` (reverse CONTROL is withheld -> peerDataResetState === 'unknown')
      await vi.waitFor(() => { expect(first.streamWrites.get(1)).toBeDefined(); });

      // Send a normal RPC and a guarded remote-terminal read reply BEFORE reverse CONTROL arrives.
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

      // Guarded frame waits in pendingGuarded (counted in bufferedAmount) and NEVER enters primary DATA stream 1.
      expect(first.ch.bufferedAmount).toBeGreaterThan(0);
      const s1BeforeScrub = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1BeforeScrub).toContain('WASM_NORMAL_RPC_OK');
      expect(s1BeforeScrub).not.toContain('WASM_WITHHELD_SECRET_1');

      // Revoke WHILE reverse CONTROL is STILL withheld -> scrubUnauthorizedPending releases quota & emits replacement immediately!
      enabled = false;
      Atomics.add(wireEpoch, 0, 1);
      client.scrubUnauthorizedPending();
      expect(first.ch.bufferedAmount).toBe(0);
      const s1AfterScrub = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1AfterScrub).toContain('REMOTE_TERMINAL_DISABLED');
      expect(s1AfterScrub).not.toContain('WASM_WITHHELD_SECRET_1');

      // 1B) Now queue another normal RPC + guarded frame BEFORE reverse CONTROL arrives, then trigger CONNECTION REPLACEMENT!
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

      // Simulate incoming replacement connection adopting `second.ch` -> triggers `first.ch.close()` (graceful drain)!
      incomingHandler!(second.ch);
      // `first.ch` MUST NOT have dumped `WASM_REPLACE_SECRET_2` into primary DATA stream 1!
      const s1DuringDrain = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(s1DuringDrain).toContain('WASM_REPLACE_NORMAL_OK');
      expect(s1DuringDrain).not.toContain('WASM_REPLACE_SECRET_2');
      expect(first.finishedStreams.has(1)).toBe(false);

      // Revoke during replacement drain -> drainingChannels routes scrub to `first.ch`, emitting replacement & finishing cleanly!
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

  // --- 2) NativeChannel: connection-replacement close before reverse CONTROL arrives, late CONTROL + short-write revoke ---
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

      // Connection replacement triggers graceful `close()` BEFORE reverse CONTROL arrives!
      nativeCh!.close({ drain: true });
      // Primary DATA stream 1 MUST NOT receive the guarded frame!
      expect(Buffer.concat(writesByStream.get(1) ?? []).toString('utf8')).not.toContain('NATIVE_REPLACE_SECRET_');

      // Reverse CONTROL { dataReset: true } arrives during drain -> guarded frame opens isolated stream, short-writes & revokes!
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

/** 测试价值
 * - 生产入口与可观察结果：覆盖评审第 16 轮三处关闭排空交付回归：
 *   1) WASM `CoreChannel` 排空期收到迟到 `CONTROL { dataReset: true }`，隔离流实际短写（`pendingBytes > 0`）并随后撤权：
 *      主 `DATA` 流在隔离流尚未交接完期间保持可写（模拟真实 `SendStream.write()` 对已 `finish()` 流抛 `stream finished`），
 *      替代回包成功写入主流且不触发强制关链，普通 RPC 与替代回包均完整送达后再发出最终 `closeDataStreams` 与 `finish()`。
 *   2) 替换连接触发排空后收到旧端首个 `CONTROL`（无 `dataReset`）：Native 与 WASM 双端均不静默丢弃仍获授权的待发回包，
 *      而是连同原授权 `wireGuard` 移交给新连接发送，同时旧连接主 `DATA` 正常排空。
 *   3) WASM 尚未收到反向 `CONTROL` 时先收到对端 `DATA FIN` 自行进入排空并移出活动 `peers` 表：
 *      期间没有任何额外 `drain` 事件，调用 `DeviceLinkClient.scrubUnauthorizedPending()` 仍能经 `drainingChannels` 命中该通道，
 *      在截止定时器前立即将撤权替代回包写入主 `DATA` 并清零额度完成关闭。
 * - Bug 依据：PR #15381 评审（#6186915045 第 1、2、3 项）。
 * - 现有覆盖缺口：此前 WASM mock 未模拟 `SendStream` `finish()` 后抛错与短写回调，未覆盖旧端 `CONTROL` 移交，也未覆盖 `DATA FIN` 自关闭通道的撤权清理。
 * - 最小失败输入：三路分别注入迟到 `dataReset`+短写撤权、旧端 `CONTROL` 到达排空通道、以及 `DATA FIN` 自关闭后零 `drain` 撤权。
 * - tier：unit，真实 `DeviceLinkClient` + `AgentNetSocket` + `CoreChannel` / `NativeChannel`。
 */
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
              // Simulate real WASM SendStream short write: prefix handed to core, suffix remains pending.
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

  // --- Scenario 1: WASM late dataReset during draining close + REAL short write on guardedOutbound + strict SendStream ---
  {
    const pair = makeStrictCorePair({ shortWriteGuarded: true });
    pair.ch.send(Buffer.from('WASM_DRAIN_NORMAL_RPC', 'utf8'));
    pair.ch.send(Buffer.from(`WASM_DRAIN_GUARDED_PREFIX_${'Z'.repeat(80)}_SUFFIX_NEVER`, 'utf8'), {
      isAuthorized: () => true,
      replacement: Buffer.from('WASM_DRAIN_REVOKED_REPLACEMENT', 'utf8'),
    });

    // Connection replacement enters graceful drain BEFORE reverse CONTROL arrives.
    pair.ch.close({ drain: true });
    expect(pair.finishedStreams.has(1)).toBe(false);
    expect(pair.isForceClosed()).toBe(false);

    // Late CONTROL { dataReset: true } arrives -> guarded frame short-writes onto stream 3 (pendingBytes > 0).
    // Primary outbound (stream 1) MUST remain open/writable (not finished yet) while guardedOutbound has pendingBytes > 0!
    const ctrlRecv = Object.assign(new EventEmitter(), { id: 70 });
    pair.conn.emit('stream', ctrlRecv);
    ctrlRecv.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));
    expect(pair.getGuardedStream()).not.toBeNull();
    expect(pair.getGuardedStream()!.pendingBytes).toBeGreaterThan(0);
    expect(pair.finishedStreams.has(1)).toBe(false);
    expect(pair.finishedStreams.has(2)).toBe(false);

    // Now guardedOutbound short-write revokes -> writes replacement to still-open stream 1 (NO 'stream finished' error, NO force close!)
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

  // --- Scenario 2 & 3: Real DeviceLinkClient + AgentNetSocket + strict CoreChannel ---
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

      // Scenario 2A (WASM): queue normal RPC + still-authorized guarded reply on `first`, replace with `second`,
      // then legacy CONTROL (no dataReset) arrives on `first` -> hands guarded reply (with original guard) to `second`!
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

      // Replace `first` with `second`; deliver legacy CONTROL to `second` first so it accepts handed-off guarded frame.
      incomingHandler!(second.ch);
      const secondCtrl = Object.assign(new EventEmitter(), { id: 80 });
      second.conn.emit('stream', secondCtrl);
      secondCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));

      // Now legacy peer's first CONTROL (NO dataReset!) arrives on draining `first`:
      const firstCtrl = Object.assign(new EventEmitter(), { id: 70 });
      first.conn.emit('stream', firstCtrl);
      firstCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [] })}\n`, 'utf8'));

      // `first` kept its primary DATA untouched & finished cleanly; `second` received the handed-off guarded frame!
      const firstS1 = Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8');
      expect(firstS1).toContain('LEGACY_DRAIN_NORMAL_OK');
      expect(firstS1).not.toContain('LEGACY_HANDOFF_PAYLOAD');
      expect(first.finishedStreams.has(1)).toBe(true);
      const secondGuarded = Buffer.concat(second.streamWrites.get(3) ?? []).toString('utf8');
      expect(secondGuarded).toContain('LEGACY_HANDOFF_PAYLOAD');

      // Scenario 3 (WASM self-close on peer DATA FIN before reverse CONTROL, ZERO extra drain events!):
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

      // Peer sends DATA FIN BEFORE sending reverse CONTROL -> `third` self-closes (removed from active peers, ZERO drain events)!
      const peerData = Object.assign(new EventEmitter(), { id: 91 });
      third.conn.emit('stream', peerData);
      peerData.emit('data', Buffer.from([0x44]));
      peerData.emit('end');
      expect(third.finishedStreams.has(1)).toBe(false);
      expect(third.isForceClosed()).toBe(false);

      // Revoke immediately with NO drain event and BEFORE the 2s closeTimer -> drainingChannels delivers scrub to `third`!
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

  // --- Scenario 2B (NativeChannel): legacy CONTROL arriving during draining close hands off guarded frame cleanly ---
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

      // Replacement triggers graceful drain BEFORE peer CONTROL arrives.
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

/** 测试价值
 * - 生产入口与可观察结果：覆盖评审第 17 轮两条收尾交付路径（WASM `CoreChannel` 与 Native `NativeChannel` 双端）：
 *   1) 排空期间底层提前关链（WASM `connection.emit('close')` / Native `state.dead`）发生在反向 CONTROL 与本地截止之前：
 *      保留原 `guard` 移交仍获授权的未起写回包，并将已撤权帧的 `REMOTE_TERMINAL_DISABLED` 替代回包一并移交给新连接，
 *      且整个关闭生命周期内严格只结算一次、旧终端密文零送达。
 *   2) 到排空截止（WASM 2s `closeTimer` / Native 2s `closeDeadline`）才发现撤权：
 *      不再把替代回包写入即将关闭的旧流队列（也不因 `disposed = true` 跳过），而是直接把编码好的替代回包与仍获授权的
 *      未起写帧移交给新连接交付，普通 RPC 与替代回包均完整送达、旧输出零送达。
 * - Bug 依据：PR #15381 评审（#6187276076 第 1、2 项）。
 * - 现有覆盖缺口：此前仅测试了排空期收到 `CONTROL` 或主动 `scrubUnauthorizedPending()`，未覆盖底层提前关链与截止瞬间发现撤权。
 * - 最小失败输入：替换连接后不发反向 CONTROL，分别触发底层提前 `close`/`dead` 与推进 2s 截止定时器并核对新连接收到的替代回包与移交帧。
 * - tier：unit，真实 `DeviceLinkClient` + `AgentNetSocket` + `CoreChannel` / `NativeChannel`。
 */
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

  // --- 1) WASM CoreChannel via real DeviceLinkClient + AgentNetSocket (early underlying close + deadline revocation) ---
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

      // Case 1A: Early underlying `dead` / `close` during draining close BEFORE reverse CONTROL & BEFORE 2s deadline!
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

      // Replace `first` with `second` (which receives dataReset:true so it writes handed-off frames immediately).
      incomingHandler!(second.ch);
      const secondCtrl = Object.assign(new EventEmitter(), { id: 80 });
      second.conn.emit('stream', secondCtrl);
      secondCtrl.emit('data', Buffer.from(`C${JSON.stringify({ candidates: [], dataReset: true })}\n`, 'utf8'));

      // Underlying `first.conn` dies early (before 2s closeTimer, before reverse CONTROL)!
      let resetCount = 0;
      first.ch.onStreamReset(() => { resetCount += 1; });
      first.conn.close();
      // Even if timers advance past 2s later, settlement MUST happen strictly ONCE!
      await vi.advanceTimersByTimeAsync(2_500);
      expect(resetCount).toBe(1);
      expect(Buffer.concat(first.streamWrites.get(1) ?? []).toString('utf8')).toContain('EARLY_CLOSE_NORMAL_OK');
      expect(Buffer.concat(second.streamWrites.get(3) ?? []).toString('utf8')).toContain('EARLY_AUTH_HANDOFF_OK');

      // Case 1B: Revocation discovered AT the 2s drain deadline (without calling scrubUnauthorizedPending first)!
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
      // Replace `third` with `fourth` (active live connection); revoke WITHOUT calling scrubUnauthorizedPending!
      incomingHandler!(fourth.ch);
      enabled2 = false;
      Atomics.add(wireEpoch, 0, 1);

      // Advance to the 2s drain deadline -> `third` hands the encoded REMOTE_TERMINAL_DISABLED replacement to `fourth`!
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

  // --- 2) NativeChannel: early dead AND drain-deadline revocation both hand off replacement + authorized frames ONCE ---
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

        // Enter graceful drain before reverse CONTROL arrives.
        nativeCh!.close({ drain: true });

        if (mode === 'early-dead') {
          authRevoked = false;
          reportDead = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(30);
        } else {
          // Keep item authorized until right before the 2s closeDeadline so revocation is first
          // discovered AT the deadline when `dispose(true)` runs!
          await vi.advanceTimersByTimeAsync(1_999);
          authRevoked = false;
          await vi.advanceTimersByTimeAsync(50);
          transport.wake();
          await vi.advanceTimersByTimeAsync(30);
        }

        // Settled strictly ONCE:
        // - In `drain-deadline` mode, deadline expires before flush writes, so BOTH the sanitized replacement
        //   (unguarded) AND the still-authorized item (original guard) are handed off directly.
        // - In `early-dead` mode, `flush()` may have already written the replacement to stream 1 before `poll()`
        //   reported `dead`, OR handed it off; either way it is delivered with ZERO secret leakage.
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

/** 测试价值
 * - 生产入口与可观察结果：在启用 `binary-io` 的 `NativeTransport` + `AgentNetSocket` 路径上：
 *   1) 已准入通道（正处于优雅排空且仍有主 `DATA` 待写与 `pendingGuarded`）在 `io()` 同回合返回 `written: [-1]` 且同回合 `poll` 报连接消失时，
 *      仍授权的 `pendingGuarded` 帧经新通道严格移交一次、已撤权帧的 `REMOTE_TERMINAL_DISABLED` 替换帧实际送达且旧敏感内容绝不发出；
 *   2) 未准入对端（`admit=false`）返回 `written: [-1]` 或非法写回执（`written: [-2]`）仍直接 `dispose(false)` 丢弃、绝不触发移交。
 * - Bug 依据：PR #15381 第 18 轮评审（#6187510861 第 1 项），此前 `NativeChannel.consume()` 对所有 `written < 0`（含 Rust 明确表示连接已消失的 `-1`）
 *   一律调 `close({ drain: false })`，在同回合 `poll` 前就销毁并丢弃了 `pendingGuarded`。
 * - 现有覆盖缺口：此前早期断连与排空超时单测走标量 `op: 'poll'`/`op: 'write'`，未覆盖 `binary-io` 下 `written: [-1]` 抢先于 `poll` 触发的场景。
 * - 最小失败输入：启用 `binary-io`，让排水中通道在 `io()` 中带主 `DATA` 写入同时挂着 2 条 `pendingGuarded`（1 授权 + 1 已撤权），
 *   返回 `written: [-1]` 并附带同回合 `poll`，对照 `written: [-2]` 与未准入 `-1` 两条拒绝分支。
 * - tier：unit，真实 `AgentNetSocket` + `NativeTransport`（`binary-io`）+ 可控原生引擎替身。
 */
it('hands off pendingGuarded once on binary-io written=-1 for admitted peer and drops on invalid or unauthorized write', async () => {
  vi.useFakeTimers();
  try {
    // 1) Admitted draining channel: written=[-1] + same-turn poll hands off once onto replacement channel.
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
      // Only send reverse CONTROL on conn 2 (so conn 1 keeps pendingGuarded unnegotiated, while conn 2 flushes handed-off frames!)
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

      // Pause conn 1 writes so a primary DATA frame stays queued when conn 1 drains and dies.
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

      // Bring up replacement connection 2 past REDIAL_TAKEOVER_MS -> AgentNetSocket adopts conn 2 and calls conn 1 close({ drain: true }).
      await vi.advanceTimersByTimeAsync(11_000);
      conn2Open = true;
      transport.wake();
      await vi.advanceTimersByTimeAsync(50);

      // Revoke the first guarded item and make conn 1 vanish right as its planned primary DATA write runs in io()!
      // io() will return written=[-1] for conn 1 alongside the same turn's poll (conn 1 gone, conn 2 alive).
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

    // 2) Invalid write result (written=[-2]) AND unadmitted peer (admit=false with written=[-1]) must drop without handoff.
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
          // Flip admit() to false right after exchange() planned the write (simulate revocation between plan and consume).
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

/** 测试价值
 * - 生产入口与可观察结果：经真实 `AgentNetSocket` + WASM `CoreChannel`/`SendStream` 及 Native `NativeTransport`（`binary-io`），
 *   先撤权触发主动 `scrubUnauthorizedPending()` 将 `REMOTE_TERMINAL_DISABLED` 替代回包迁入主 `DATA` 发送队列，再在背压下分别经历：
 *   1) 核心接纳 0 字节（`zero-bytes`）后旧连接断链；
 *   2) 核心只接纳前缀（`prefix-short-write`，如 48 B）后旧连接断链；
 *   随后在新路由接收端按完整长度前缀协议解码每一帧，核验同请求 ID 的 `REMOTE_TERMINAL_DISABLED` 完整回包恰好送达 1 次且旧终端内容零送达。
 * - Bug 依据：PR #15381 第 19 轮评审（#6187777081 第 1 项），此前 WASM 恢复仅取 `pendingGuarded`、Native 仅移交 `offset === 0`，
 *   导致已进入发送队列但尚未整帧交完（0 字节或短写前缀）的脱敏替代回包随旧连接丢失。
 * - 现有覆盖缺口：此前用例未覆盖先 `scrubUnauthorizedPending()` 入队再断链的 WASM `SendStream` 与 Native 短写前缀两条路径，
 *   且未在新路由接收端完整解析长度前缀帧。
 * - 最小失败输入：1 条待发受保护终端回包先撤权入队，在核心接纳 0 字节与 48 字节前缀后关闭旧连接，解析新连接接收到的完整帧序列。
 * - tier：unit，真实 `AgentNetSocket` + 真实 `CoreChannel`/`SendStream` + 真实 `NativeTransport`（`binary-io`）。
 */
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
      // --- Part A: WASM CoreChannel + REAL SendStream + AgentNetSocket ---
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

      // --- Part B: NativeTransport (binary-io) + AgentNetSocket ---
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

/** 测试价值
 * - 生产入口与可观察结果：在启用 `binary-io` 的 `NativeTransport` 上同时建立两个活动对端（Peer A 与 Peer B）；
 *   当 Peer A 在 `exchange()` 收尾阶段（`afterWrites()` -> `op: 'finish'`）因连接已消失被 Rust 返回 `CONNECTION_CLOSED` 时，
 *   仅按逐通道错误结算关闭 Peer A，不触发传输层全局 `close()`，Peer B 仍可继续正常收发帧。
 * - Bug 依据：PR #15381 第 19 轮评审（#6187777081 第 2 项），此前 `exchange()` 中 `for (const channel of planned) await channel.afterWrites()`
 *   未包裹 `try/catch`，单个对端收尾抛 `CONNECTION_CLOSED` 会逃逸到 `drive()` 全局关闭分支并连坐全部健康对端。
 * - 现有覆盖缺口：此前单测仅在单连接场景测试 `prepareStreams`/`consume` 失败，未覆盖双活动对端下 `afterWrites()` 抛 `CONNECTION_CLOSED` 的隔离。
 * - 最小失败输入：2 个已建立对端，Peer A 优雅关闭触发 `finish` 时对 conn 1 抛 `CONNECTION_CLOSED`，断言 Peer A 关闭而 Peer B 随后仍能双向收发。
 * - tier：unit，真实 `NativeTransport`（`binary-io`）+ 双连接引擎替身。
 */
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

/** 测试价值
 * - 生产入口与可观察结果：从 `AgentNetSocket` 待拨 `pending` 队列出发，验证在拨号在途期间：
 *   1) 受保护的终端 `read` 回包进入 `socket.pending`，随后关闭远程终端触发 `scrubUnauthorizedPending()` 在 `pending` 内提前脱敏为同请求 ID 的 `REMOTE_TERMINAL_DISABLED`；
 *   2) 首条通道接通后 `adopt()` 将其写入 WASM `CoreChannel`/`SendStream` 或 Native `NativeTransport`（`binary-io`），并保留 `handoffOnClose` 标记；
 *   3) 首条通道仅接纳 0 字节或 48 字节前缀即断开后，经恢复重拨在新路由接收端按完整长度前缀协议解码，确认同请求 ID 的完整禁用回包恰好送达 1 次且旧终端内容零送达。
 * - Bug 依据：PR #15381 第 20 轮评审（#6188058418），此前 `scrubUnauthorizedPending()` 在 `socket.pending` 脱敏时丢弃来源标记，`adopt()` 当普通 DATA 发出，
 *   导致首条通道 0 字节或短写前缀断链后禁用回包无法移交到下一条通道。
 * - 现有覆盖缺口：第 19 轮回归让替代帧在传输层生成，未覆盖从 `socket.pending` 队列先脱敏再经 `adopt()` 落入两套传输的完整链路。
 * - 最小失败输入：挂起首次拨号，经 `socket.sendGuarded` 入队 1 条终端回包后撤权并调 `scrubUnauthorizedPending()`，放行首通道后在 0 B / 48 B 处断链，检查重拨通道解码结果。
 * - tier：unit，真实 `AgentNetSocket` + 真实 WASM `CoreChannel`/`SendStream` + 真实 `NativeTransport`（`binary-io`）。
 */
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
      // --- Part A: WASM CoreChannel + REAL SendStream starting from socket.pending ---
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
                  // Allow 1-byte DATA header and initial presence frame, then cap replacement frame to 0 or 48 bytes.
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

          // 1) Guarded read reply queues into socket.pending while dial #1 is still in flight.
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

          // 2) Toggle OFF while STILL in socket.pending -> scrubbed to REMOTE_TERMINAL_DISABLED with handoffOnClose=true!
          allowed = false;
          socket.scrubUnauthorizedPending();

          // 3) Dial #1 resolves -> adopt() flushes scrubbed replacement into ch1 (SendStream).
          resolveFirstDial!(ch1);
          await vi.advanceTimersByTimeAsync(10);

          // 4) conn1 core accepts 0 bytes or only 48-byte prefix, then conn1 drops -> auto-redial connects conn2!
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

      // --- Part B: NativeTransport (binary-io) starting from socket.pending ---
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

          // 1) Dial #1 is still unestablished -> guarded read reply queues into socket.pending.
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

          // 2) Toggle OFF while STILL in socket.pending -> scrubbed to REMOTE_TERMINAL_DISABLED with handoffOnClose=true!
          allowed = false;
          socket.scrubUnauthorizedPending();

          // 3) conn1 finishes handshake -> adopt() flushes scrubbed replacement onto conn1; io() accepts 0 or 48 bytes.
          conn1Established = true;
          transport.wake();
          await vi.advanceTimersByTimeAsync(40);

          // 4) conn1 vanishes (written=-1 + gone in poll) -> hands off complete replacement, redials conn2, delivers once!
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

      // --- Part C: DeviceLinkClient (!peer.reliable) pre-sanitized sendInvokeResult(..., { isAuthorized: () => true, handoffOnClose: true }) over WASM CoreChannel/SendStream ---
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

          // Peer has NOT negotiated reliable transport (peer.reliable === false); Desktop already pre-sanitized
          // the in-flight read reply to REMOTE_TERMINAL_DISABLED and passes { isAuthorized: () => true, handoffOnClose: true }.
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

          // Conn1 drops -> hands off complete replacement -> auto-redials conn2 -> delivered once!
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
