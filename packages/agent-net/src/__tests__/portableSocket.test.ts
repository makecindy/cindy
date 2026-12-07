/** Production entry: PortableSocket.openWithBindings/dial with injected I/O.
 * Agent-Net recovery rule: a stale LAN candidate must not strand an authorized
 * peer while its relay is healthy. The encrypted network integration covers
 * working addresses, not a deterministic first-handshake failure. Minimal input:
 * one signed peer, one discovered address, and one failed UDP connection attempt.
 * Unit tier: real socket routing and certificates, in-memory transport only.
 */
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { SendStream, type SendStreamResetItem } from '@cindy/agent-net-core/node';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import type { Delegation, DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { DeviceLinkClient, LINK_OPEN_LOST, providerShareGuestPeer, SERVER_CAPABILITY_NOTIFY } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { SessionLanes } from '../session/lanes.js';
import { AGENT_NET_SESSION_V2, ChannelEvents, type PeerChannel, type RosterEntry, type TransportOptions } from '../types.js';

// A simultaneous dial can replace an admitted channel while its first link-open
// is still in flight. Exercise real frame admission, routing and reply handling;
// an already-established-channel test cannot expose this controlled ordering.
// Disabled remote control must return its denial on that same selected route,
// for link-open and invoke, even when authenticated bytes arrived on a retired channel.
it.each(['before', 'in-flight', 'preferred-first', 'preferred-inbound-first', 'closed-dial', 'remote-disabled', 'remote-disabled-inbound', 'revoked', 'rotated', 'stale-presence', 'replacement-closed', 'guest-restart', 'preferred-inbound-restart'] as const)(
  'handles %s frames during simultaneous-dial channel replacement', async mode => {
    const sameDirection = mode === 'guest-restart' || mode === 'preferred-inbound-restart';
    const denied = mode === 'remote-disabled' || mode === 'remote-disabled-inbound';
    const preferredInboundFirst = mode === 'preferred-inbound-first' || mode === 'remote-disabled-inbound';
    const local = generateIdentity(mode === 'preferred-inbound-restart' || preferredInboundFirst ? 'z-host' : 'a-host'), remote = generateIdentity('b-controller');
    const { root, bootstrap } = createPrivateNetwork('Channel handover', local);
    const member = (identity: typeof remote): DeviceView => ({
      certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }),
      name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [],
    });
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [member(remote)], delegations: [],
      send() {}, presence() {}, onDatagram() {}, close() {} });
    const makeChannel = () => {
      const events = new ChannelEvents();
      const sent: Array<{ kind: string; id?: string }> = [];
      const channel: PeerChannel = {
        remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
        send(bytes) { sent.push(JSON.parse(Buffer.from(bytes).subarray(4).toString())); },
        onData(handler) { events.onData(handler); }, onClose(handler) { events.onClose(handler); },
        // A graceful core close drains already-written bytes; they may arrive
        // after the replacement is admitted. No artificial delay or retry.
        close() {}, path: () => 'relay',
      };
      return { channel, sent, finish() { events.close(); }, deliver(frame: object) {
        const body = Buffer.from(JSON.stringify(frame)), header = Buffer.alloc(4); header.writeUInt32BE(body.length);
        events.data(Buffer.concat([header, body]));
      } };
    };
    const old = makeChannel(), preferred = makeChannel();
    let transport!: TransportOptions;
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, identity: local, connect: async () => uplink },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, createTransport: async options => {
        transport = options;
        return { id: 'local', dial: {}, connect: async () => preferredInboundFirst ? old.channel : preferred.channel, close: async () => undefined };
      } },
    });
    const received: string[] = [];
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()); received.push(frame.kind);
      if (frame.kind === 'link-open') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-accept',
        id: frame.id, dst: frame.src, payload: { appVersion: 'test', allowlistHash: 'test' } }));
    });
    const request = { v: PROTOCOL_VERSION, kind: 'link-open', id: 'in-flight-open', dst: local.deviceId, payload: {} };
    try {
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
        deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: !denied, busy: false,
      } }));
      // The preferred outgoing handshake is already in progress when the
      // incoming nonpreferred connection is admitted first.
      if (mode === 'closed-dial') {
        preferred.deliver({ ...request, id: 'closed-channel-open' });
        preferred.finish();
      }
      const preferredDial = sameDirection ? undefined : socket.dial(remote.deviceId);
      // The other handshake can finish first while the remote has already
      // written its first request on the other channel. CoreChannel keeps
      // those bytes in ChannelEvents until onData is attached.
      if (mode === 'preferred-first') {
        await preferredDial;
        old.deliver(request);
      }
      if (preferredInboundFirst) old.deliver(request);
      transport.onIncoming(preferredInboundFirst ? preferred.channel : old.channel);
      if (mode === 'before') old.deliver(request);
      if (sameDirection) transport.onIncoming(preferred.channel);
      await preferredDial;
      received.length = 0;
      if (mode === 'revoked') { uplink.devices = []; uplink.emit('directory'); }
      if (mode === 'rotated') { uplink.devices = [member(generateIdentity(remote.deviceId))]; uplink.emit('directory'); }
      if (mode === 'replacement-closed') preferred.finish();
      if (mode === 'stale-presence') old.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { online: true } });
      else if (mode !== 'before' && mode !== 'preferred-first' && !preferredInboundFirst) old.deliver(request);
      if (denied) {
        expect(preferred.sent).toContainEqual(expect.objectContaining({ kind: 'relay-error', id: request.id,
          payload: expect.objectContaining({ code: 'REMOTE_DISABLED' }) }));
        old.deliver({ ...request, kind: 'invoke', id: 'denied-invoke', payload: { channel: 'test:echo', args: [] } });
        expect(preferred.sent).toContainEqual(expect.objectContaining({ kind: 'relay-error', id: 'denied-invoke',
          payload: expect.objectContaining({ code: 'REMOTE_DISABLED' }) }));
        expect(received).not.toContain('link-open');
        expect(received).not.toContain('invoke');
      }
      else if (sameDirection) {
        // A late old close cannot delete the replacement; new RPCs and the
        // already-written old request both get replies on the selected channel.
        old.finish();
        preferred.deliver({ ...request, id: 'restarted-open' });
        expect(preferred.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', id: 'restarted-open' }));
        expect(preferred.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', id: request.id }));
      }
      else if (mode === 'before' || mode === 'closed-dial') {
        expect(old.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', id: request.id }));
        if (mode === 'closed-dial') expect(old.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', id: 'closed-channel-open' }));
      }
      else if (mode === 'in-flight' || mode === 'preferred-first' || preferredInboundFirst) {
        expect(preferred.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', id: request.id }));
        if (mode !== 'in-flight') {
          // Draining a losing channel cannot revive its presence, or keep
          // delivering business frames after this identity was revoked.
          const before = received.length;
          old.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { online: true } });
          expect(received).toHaveLength(before);
          uplink.devices = []; uplink.emit('directory');
          old.deliver({ ...request, id: 'after-revocation' });
          expect(preferred.sent.some(frame => frame.id === 'after-revocation')).toBe(false);
        }
      }
      else {
        expect(received).not.toContain(mode === 'stale-presence' ? 'presence-changed' : 'link-open');
        expect(preferred.sent.some(frame => frame.kind === 'link-accept')).toBe(false);
      }
    } finally { socket.close(); }
  });

// Mixed-version protocol, unit: real signed roster and length-prefixed peer
// frames through openWithBindings/dial. Existing recovery tests sent no peer
// presence; an old frame must not overwrite the App learned from the directory.
it('fills a legacy online presence from the directory and publishes later App updates', async () => {
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('App routing', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Friend Mac', app: 'cindy-friend', online: false,
    remoteControlEnabled: false, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  let receive!: (bytes: Uint8Array) => void;
  const channel: PeerChannel = { remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'), send() {},
    onData(callback) { receive = callback; }, onClose() {}, close() {}, path: () => 'relay' };
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate,
      identity: local, connect: async () => uplink }, userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect: async () => channel, close: async () => undefined }) },
  });
  const delivered: Array<{ kind: string; payload?: { deviceId?: string; online?: boolean; app?: string } }> = [];
  socket.on('message', message => delivered.push(JSON.parse(message.toString())));
  const legacyPresence = () => {
    const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: {
      deviceName: 'Friend Mac', platform: 'darwin', online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1,
    } }));
    const header = Buffer.alloc(4); header.writeUInt32BE(body.length);
    receive(Buffer.concat([header, body]));
  };
  const lastPresence = () => delivered.filter(frame => frame.kind === 'presence-changed' && frame.payload?.online).at(-1)?.payload;
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: 'Local', platform: 'test', app: 'cindy', appVersion: '1', remoteControlEnabled: true, busy: false,
    } }));
    await socket.dial(remote.deviceId);
    legacyPresence();
    expect(lastPresence()).toMatchObject({ deviceId: remote.deviceId, online: true, app: 'cindy-friend' });
    uplink.devices = [{ ...device, app: 'future-app' }]; uplink.emit('directory');
    expect(lastPresence()).toMatchObject({ app: 'future-app' });
    legacyPresence();
    expect(lastPresence()).toMatchObject({ app: 'future-app' });
    uplink.devices = [{ ...device, app: undefined }]; uplink.emit('directory');
    legacyPresence();
    expect(lastPresence()).toMatchObject({ app: 'future-app' });
  } finally { socket.close(); }
});

it('retires a failed LAN candidate and retries only that peer through the relay', async () => {
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Unit network', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  let disconnected: () => void = () => undefined;
  const send = vi.fn();
  const channel: PeerChannel = { remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'), send,
    onData() {}, onClose(callback) { disconnected = callback; }, close() {}, path: () => 'relay' };
  const connect = vi.fn(async (entry: RosterEntry) => {
    if ((entry.dial as { preferUdp?: boolean }).preferUdp) throw new Error('handshake timed out');
    return channel;
  });
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({ id: 'local', dial: { udp: { port: 1 } }, connect, close: async () => undefined }),
      createDiscovery: options => ({ start() { options.onCandidate('remote', { address: '127.0.0.1', port: 1 }); }, close() {} }),
    },
  });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.waitFor(() => expect(socket.supports('remote')).toBe(true));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[0][0].dial).toMatchObject({ preferUdp: true });
    expect(connect.mock.calls[1][0].dial).toEqual({ relayId: 'remote' });
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'remote', payload: { channel: 'test:echo', args: ['relay recovered'] } }));
    expect(send.mock.calls.some(([bytes]) => Buffer.from(bytes).subarray(4).toString().includes('relay recovered'))).toBe(true);
    disconnected();
    await socket.dial('remote');
    expect(connect.mock.calls[2][0].dial).toEqual({ relayId: 'remote' });
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 和本账号一台设备的连接断了、目录里它还在线：负责拨号的一端（设备号小的）过一会儿自己再拨，
 *   连接回来，不等下一次调用或目录更新。
 * - Bug 依据：2026-11-17 审查，连接断开（路径丢了、NAT 换了映射）以后只有下一次调用、目录更新才会再拨；这期间对方显示离线，
 *   「仅使用 Agent-Net」时空闲的账号可以一直这样。
 * - 最小失败输入：目录里在线的一台设备，连上后连接断开。tier：unit，假定时器推进重拨的等待。 */
// A failed first handshake has no channel to emit a close event. Exercise both recovery entries.
it.each(['initial failure', 'fresh directory', 'channel close'])('redials an online device after %s', async failure => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Redial after drop', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    probeRelay: vi.fn(), send() {}, presence() {}, onDatagram() {}, close() {} });
  const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const drops: Array<() => void> = [];
  const connect = vi.fn(async (): Promise<PeerChannel> => ({ remoteId, send() {}, onData() {}, onClose(callback) { drops.push(callback); },
    close() {}, path: () => 'relay' }));
  if (failure !== 'channel close') connect.mockRejectedValueOnce(new Error('handshake timed out'));
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }) },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledOnce();
    expect(uplink.probeRelay).toHaveBeenCalledTimes(failure === 'channel close' ? 0 : 1);
    if (failure === 'channel close') drops[0]();
    expect(socket.pathTo('b-remote')).toBeNull();
    if (failure === 'fresh directory') uplink.emit('directory');
    await vi.advanceTimersByTimeAsync(700);
    expect(connect).toHaveBeenCalledTimes(failure === 'fresh directory' ? 2 : 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(socket.pathTo('b-remote')).toBe('relay');
  } finally { vi.useRealTimers(); socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：`PortableSocket.dial` 拨目录里在线的同账号设备失败时，若当前中继路径正走 Relay UDP
 *   则调用 `transport.relayStalled()` 触发 UDP 探活/挂起回退 WebSocket，而非只测 WebSocket 的 `probeRelay()`；
 *   当前走 WebSocket 时仍调用 `uplink.probeRelay()`。
 * - Bug／规则依据：2026-12-06 iOS Wi-Fi 切 5G 真机日志，后台回前台后全部 8 台电脑首拨在 3s 超时（`DEVICE_OFFLINE`）
 *   持续 17 秒，首拨失败仅调 `probeRelay()` 无法让黑洞中的 Relay UDP 退回 WebSocket。
 * - 现有覆盖缺口：上方 `redials an online device` 只覆盖未报 `relayRoute`（默认 WebSocket）路径，没有覆盖 `via: 'udp'` 分支。
 * - 最小失败输入：目录在线对端首拨失败，分别注入 `relayRoute: () => ({ via: 'udp', rttMs: 25 })` 与 `via: 'websocket'`。
 * - tier：unit（内存假传输，无真实等待）。
 */
it.each([['udp', true, false], ['websocket', false, true]] as const)(
  'routes initial dial failure health check on %s relay path', async (via, expectRelayStalled, expectProbeRelay) => {
    const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
    const { root, bootstrap } = createPrivateNetwork('Relay UDP dial stall', local);
    const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
    const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
      probeRelay: vi.fn(), send() {}, presence() {}, onDatagram() {}, close() {} });
    const relayStalled = vi.fn();
    const connect = vi.fn(async (): Promise<PeerChannel> => { throw new Error('handshake timed out'); });
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
        connect: async () => uplink },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, createTransport: async () => ({
        id: 'local', dial: {}, connect, close: async () => undefined,
        relayRoute: () => ({ via, rttMs: via === 'udp' ? 25 : null }),
        relayStalled,
      }) },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(connect).toHaveBeenCalledOnce();
      expect(relayStalled).toHaveBeenCalledTimes(expectRelayStalled ? 1 : 0);
      expect(uplink.probeRelay).toHaveBeenCalledTimes(expectProbeRelay ? 1 : 0);
    } finally { vi.useRealTimers(); socket.close(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket.openWithBindings 到业务层第一条 hello（Desktop worker、Node Host 与手机共用）。
 *   刚打开的一方不等任何计时器就拨目录里在线的设备，不论设备号大小；打开时中转连不上的，等第一份实时目录到了再拨；
 *   这一轮拨完以后恢复「设备号小的先拨」。
 * - Bug／规则依据：2026-11-21 真机（Redmi K40，设备号比账号下七台电脑都大）：冷启动、后台超过 10 秒回前台，每次都要等满
 *   LATE_DIAL_MS（0.8 到 1.2 秒）才自己拨，期间七台电脑没有一台拨进来（它们还抱着上一个进程的连接）；设备号小的手机不用等。
 * - 现有覆盖缺口：上一条覆盖已经开着的一方；没有「刚打开」这一轮，也没有打开时中转不通的情形。
 * - 最小失败输入：一台在线、设备号更小的同账号设备；打开时中转可用或不可用。
 * - tier：unit，真实路由与证书，内存传输，计时器用替身（不推进）；两行合计约 30 毫秒。 */
it.each([['the relay is there', true], ['the relay comes back later', false]] as const)(
  'dials every online device at once after opening, whatever the ids, when %s', async (_name, relayUp) => {
    const local = generateIdentity('z-local'), remote = generateIdentity('b-remote'), later = generateIdentity('c-later');
    const { root, bootstrap } = createPrivateNetwork('Arrival dial', local);
    const view = (identity: typeof remote, online: boolean): DeviceView => ({
      certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }),
      name: identity.deviceId, online, remoteControlEnabled: true, capabilities: [] });
    const device = view(remote, true), second = view(later, false);
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device, second], delegations: [],
      send() {}, presence() {}, onDatagram() {}, close() {} });
    const keyOf = (identity: typeof remote) => Buffer.from(identity.transportKey, 'base64url').toString('hex');
    const connect = vi.fn(async (entry: RosterEntry): Promise<PeerChannel> => ({ remoteId: entry.id, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' }));
    let attempts = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
        connect: async () => { if (!relayUp && attempts++ === 0) throw new Error('offline'); return uplink; } },
      userId: bootstrap.ownerCertificate.subject, cachedDirectory: [device, second], directoryExpiresAt: Date.now() + 60_000,
      bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }) },
    });
    try {
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
      if (!relayUp) {
        // The cached directory says nothing about who is online now: nothing to dial until the relay answers.
        expect(connect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(500);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(connect.mock.calls.map(([entry]) => entry.id)).toEqual([keyOf(remote)]);
      expect(socket.pathTo('b-remote')).toBe('relay');
      // Past that first round a device that comes online is the one that dials (the lower id); this side only if it does not.
      uplink.devices = [device, { ...second, online: true }];
      uplink.emit('directory');
      await vi.advanceTimersByTimeAsync(700);
      expect(connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(600);
      expect(connect.mock.calls.map(([entry]) => entry.id)).toEqual([keyOf(remote), keyOf(later)]);
    } finally { vi.useRealTimers(); socket.close(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket.openWithBindings 接中转数据包的入口。传输层建好之前中转送来的包，建好后原样交给传输层，
 *   最多留 EARLY_DATAGRAMS 个；建好以后的包直接交。
 * - Bug／规则依据：中转在本机连上的那一刻就向其它设备通告本机上线（`agent-net-relay` 的 `announce`），按通告拨过来的设备，
 *   第一个握手包在传输层建好之前（手机上约 50 毫秒）就到了。原来这个包被丢掉，对方要等核心 200 毫秒后重发；
 *   刚打开的一方现在自己也立刻拨，留下这个包两边才在第一个来回就落到同一条连接上。
 * - 现有覆盖缺口：集成测试两端几乎同时打开，没有「一端的包先到、传输层后建好」的顺序。
 * - 最小失败输入：传输层建好之前到的 40 个包，建好之后到的 1 个包。
 * - tier：unit，内存传输，无计时器；约 10 毫秒。 */
it('hands the transport the datagrams that arrived before it existed', async () => {
  const local = generateIdentity('z-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Early datagrams', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  let fromRelay: (id: string, data: Uint8Array) => void = () => undefined;
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const,
    devices: [{ certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] } as DeviceView], delegations: [],
    send() {}, presence() {}, onDatagram(handler: typeof fromRelay) { fromRelay = handler; }, close() {} });
  const got: number[] = [];
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async (request) => {
      for (let i = 0; i < 40; i++) fromRelay('b-remote', Uint8Array.of(i));
      expect(got).toEqual([]);
      request.relay!.uplink.onDatagram((id, data) => { if (id === 'b-remote') got.push(data[0]!); });
      return { id: 'local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
    } },
  });
  try {
    expect(got).toEqual(Array.from({ length: 32 }, (_, i) => i));
    fromRelay('b-remote', Uint8Array.of(99));
    expect(got.at(-1)).toBe(99);
    expect(got).toHaveLength(33);
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 在名册里看到同账号设备在线后的拨号（Desktop worker、Node Host 与手机共用）。
 *   已经开着的一方看到设备号更小的设备上线，平时不拨；对方的拨号迟迟不来时自己拨过去，对方按时拨进来时一次也不拨。
 * - Bug／规则依据：2026-11-21 真机，手机被强杀后重启，设备号比手机小、只能经中转的电脑抱着旧连接不再拨，
 *   手机这边也不拨，这台电脑在手机上离线 20 秒到 15 分钟。
 * - 现有覆盖缺口：上一条只覆盖设备号小的一方在连接断开后重拨，没有「该对方拨、对方不拨」的情形。
 * - 最小失败输入：本机先开着，之后目录里一台设备号更小的同账号设备上线，以及它拨进来或不拨进来两种情况。
 * - tier：unit，真实路由与证书，内存传输，计时器用替身推进；两行合计约 30 毫秒。 */
it.each([['never comes', false], ['comes in time', true]] as const)(
  'dials the lower-id device that came online later itself only when that device\'s dial %s', async (_name, dialsIn) => {
    const local = generateIdentity('z-local'), remote = generateIdentity('b-remote');
    const { root, bootstrap } = createPrivateNetwork('Late dial', local);
    const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
    const device: DeviceView = { certificate, name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [] };
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
      send() {}, presence() {}, onDatagram() {}, close() {} });
    const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
    const channel = (): PeerChannel => ({ remoteId, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' });
    const connect = vi.fn(async () => channel());
    let incoming: (channel: PeerChannel) => void = () => undefined;
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
        connect: async () => uplink },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, createTransport: async (request) => {
        incoming = request.onIncoming;
        return { id: 'local', dial: {}, connect, close: async () => undefined };
      } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
      uplink.devices = [{ ...device, online: true }];
      uplink.emit('directory');
      if (dialsIn) incoming(channel());
      // Not before the other side had its chance: the delay is LATE_DIAL_MS within ±20%.
      await vi.advanceTimersByTimeAsync(700);
      expect(connect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(connect).toHaveBeenCalledTimes(dialsIn ? 0 : 1);
      expect(socket.pathTo('b-remote')).toBe('relay');
    } finally { vi.useRealTimers(); socket.close(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket.openWithBindings 读目录、交给传输层的准入名单（`admittedPeers`）、拨号与入站连接的归属
 *   （Desktop worker、Node Host 与手机共用）。目录里同账号两张证书带同一把传输密钥时，只认签发晚的那一张：准入名单里这把密钥只出现一次，
 *   用这把密钥建的连接记在那台设备名下，另一个设备号像不在目录里的设备一样连不上，但仍记作 Agent-Net 设备（不因此改走 Device Link）；
 *   带本机自己密钥的别的设备号不算对端。
 * - Bug／规则依据：2026-11-21 真机，账号目录 26 台设备里有两个设备号带同一把传输密钥（同一台设备换了设备号重新登记，旧证书还在）。
 *   手机的原生引擎按密钥准入，遇到重复就拒收整份名单（`DUPLICATE_PEER`），手机每次打开 Agent-Net 都失败；电脑上连接被记到排在前面的旧设备号名下。
 * - 现有覆盖缺口：没有任何用例的目录里有重复的传输密钥；原生引擎的 `DUPLICATE_PEER` 只在名单本身出错时测过。
 * - 最小失败输入：一台设备的两张证书（不同设备号、不同签发时间、同一把密钥），先旧后新或先新后旧；再加一张带本机密钥的别的设备号的证书。
 * - tier：unit，真实证书与路由，内存传输；三行合计约 40 毫秒。 */
it.each([['listed first', true], ['listed last', false]] as const)(
  'keeps only the latest certificate of a transport key when the earlier one is %s', async (_name, staleFirst) => {
    const local = generateIdentity('a-local'), device = generateIdentity('m-renamed-device');
    const { root, bootstrap } = createPrivateNetwork('Duplicate transport key', local);
    const issued = Date.now();
    const view = (identity: Pick<typeof device, 'deviceId' | 'signingKey' | 'transportKey'>, now: number, online: boolean): DeviceView => ({
      certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member', now }),
      name: identity.deviceId, online, remoteControlEnabled: true, capabilities: [] });
    const stale = view({ ...device, deviceId: 'm-earlier-device-id' }, issued - 60_000, false), current = view(device, issued, true);
    // Another device id carrying this device's own key is this device as it was, whenever it was issued: never a peer.
    const impostor = view({ ...local, deviceId: 'z-carries-the-local-key' }, issued, true);
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const,
      devices: staleFirst ? [stale, current, impostor] : [impostor, current, stale], delegations: [],
      send() {}, presence() {}, onDatagram() {}, close() {} });
    const key = Buffer.from(device.transportKey, 'base64url').toString('hex');
    const connect = vi.fn(async (entry: RosterEntry): Promise<PeerChannel> => ({ remoteId: entry.id, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' }));
    let transport!: TransportOptions;
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
        connect: async () => uplink },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, createTransport: async (options) => { transport = options; return { id: 'local', dial: {}, connect, close: async () => undefined }; } },
    });
    try {
      const admitted = transport.admittedPeers!();
      expect(admitted.filter(peer => peer.id === key).map(peer => peer.relayId)).toEqual(['m-renamed-device']);
      expect(new Set(admitted.map(peer => peer.id)).size).toBe(admitted.length);
      expect(admitted.map(peer => peer.relayId)).not.toContain('z-carries-the-local-key');
      expect(transport.relayIdOf!(key)).toBe('m-renamed-device');
      expect([socket.supports('m-renamed-device'), socket.supports('m-earlier-device-id'), socket.supports('z-carries-the-local-key')]).toEqual([true, false, false]);
      // Left out, not forgotten: a device this socket has seen on Agent-Net is not handed to Device Link instead.
      expect([socket.knowsPeer('m-renamed-device'), socket.knowsPeer('m-earlier-device-id'), socket.knowsPeer('z-carries-the-local-key')]).toEqual([true, true, true]);
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
      await vi.waitFor(() => expect(socket.pathTo('m-renamed-device')).toBe('relay'));
      expect(socket.pathTo('m-earlier-device-id')).toBeNull();
      expect(connect).toHaveBeenCalledOnce();
    } finally { socket.close(); }
  });

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 的拨号与入站连接（Desktop worker、手机与浏览器共用）；对端重建节点后再拨进来，
 *   本机立刻换用新连接、帧写到新连接上，写在旧连接上还没回答的最新 link-open 报给 Device Link（LINK_OPEN_LOST）；
 *   同时拨号时仍只留一条。
 * - Bug／规则依据：docs/benchmarks/agent-net-session-2026-11-13 卡死复测，控制端重建节点后被控端拒收新连接，
 *   直到旧连接约 30 秒后超时才恢复；2026-12-01 Nara 诊断（iPhone 挂起恢复后 link-open 写在电脑已丢弃的连接上，
 *   电脑重拨后丢弃全部可靠帧，等满 30 秒 SYNC_TIMEOUT）。
 * - 现有覆盖缺口：集成测试只覆盖首次握手，没有「旧连接还在、对端换了端点」的时序；同时拨号用例只看对端写进来的请求。
 * - 最小失败输入：已建立 10 秒以上的出站连接上写过一个未回答的 link-open，同一对端再拨进来；
 *   对照：invoke、较旧的和已应答的 link-open 不报；对端在窗口内换掉自己先前拨入的连接同样报；重发积压满时不让原请求失败。
 * - tier：unit，真实路由与证书，内存传输，单调时钟用替身推进。 */
it('takes over a peer redial once the existing connection is past the simultaneous-dial window', async () => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Redial takeover', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const makeChannel = (refuse?: string) => {
    let receive: (bytes: Uint8Array) => void = () => undefined;
    const send = vi.fn((bytes: Uint8Array) => {
      if (refuse && Buffer.from(bytes).toString().includes(refuse)) throw new Error('BACKPRESSURE');
    }), close = vi.fn();
    const channel: PeerChannel = { remoteId, send, onData(handler) { receive = handler; }, onClose() {}, close, path: () => 'relay' };
    const reply = (frame: object) => {
      const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, dst: 'a-local', ...frame })), header = Buffer.alloc(4);
      header.writeUInt32BE(body.length); receive(Buffer.concat([header, body]));
    };
    return { channel, send, close, reply };
  };
  const first = makeChannel();
  let incoming: (channel: PeerChannel) => void = () => undefined;
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async (request) => {
        incoming = request.onIncoming;
        return { id: 'local', dial: {}, connect: async () => first.channel, close: async () => undefined };
      },
    },
  });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    // 本机 ID 排在前面，hello 后由本机拨出；等这条出站连接真正接上。
    await vi.waitFor(() => expect(socket.peerSnapshot('b-remote')).toMatchObject({ path: 'relay' }));
    const sent = (channel: { send: ReturnType<typeof vi.fn> }) =>
      channel.send.mock.calls.map(([bytes]) => JSON.parse(Buffer.from(bytes).subarray(4).toString()) as { kind: string; id?: string });
    const request = (kind: 'link-open' | 'invoke', id: string) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind, id,
      dst: 'b-remote', payload: kind === 'invoke' ? { channel: 'test:echo', args: [] } : {} }));
    // 同时拨号：本机是首选拨号方，刚建立的出站连接留下，对端那条关掉。
    const racing = makeChannel();
    incoming(racing.channel);
    expect(racing.close).toHaveBeenCalled();
    expect(first.close).not.toHaveBeenCalled();
    request('link-open', 'superseded-open');
    now += 9_000;
    request('link-open', 'lost-open');
    request('invoke', 'lost-invoke');
    const requests = (channel: { send: ReturnType<typeof vi.fn> }) =>
      sent(channel).filter(frame => frame.kind === 'link-open' || frame.kind === 'invoke').map(frame => frame.id);
    const redialAfter = (ms: number, refuse?: string) => { now += ms; const channel = makeChannel(refuse); incoming(channel.channel); return channel; };
    const delivered: { kind: string; id?: string; payload?: { code?: string } }[] = [];
    socket.on('message', (raw) => delivered.push(JSON.parse(raw.toString())));
    const lostNotices = () => delivered.filter(frame => frame.kind === 'relay-error' && frame.payload?.code === LINK_OPEN_LOST).map(frame => frame.id);
    // 对端重建了节点，过了同时拨号窗口再拨进来：旧连接立即换掉，不等它超时；写在旧连接上、还没回答的最新 link-open
    // 报给 Device Link（由它判断调用方是否还在等），socket 自己不重写，也不报 invoke。
    const redial = redialAfter(1_000);
    expect(redial.close).not.toHaveBeenCalled();
    expect(first.close).toHaveBeenCalled();
    expect(requests(redial)).toEqual([]);
    expect(lostNotices()).toEqual(['lost-open']);
    // Device Link 以原 id 重发，写到新连接上。
    request('link-open', 'lost-open');
    expect(requests(redial)).toEqual(['lost-open']);
    // 最新的 link-open 已被应答：再换连接不报。
    request('link-open', 'answered-open');
    redial.reply({ kind: 'link-accept', id: 'answered-open', payload: {} });
    redialAfter(10_000);
    expect(lostNotices()).toEqual(['lost-open']);
    // 对端在同时拨号窗口内再次拨入，换掉的是它自己先前拨入的连接：同样报；重发撞上新连接积压满时不让原请求失败。
    request('link-open', 'quick-open');
    redialAfter(1_000, 'quick-open');
    expect(lostNotices()).toEqual(['lost-open', 'quick-open']);
    request('link-open', 'quick-open');
    expect(delivered.filter(frame => frame.id === 'quick-open')).toHaveLength(1);
    const last = redialAfter(10_000);
    expect(socket.supports('b-remote')).toBe(true);
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-remote', payload: { channel: 'test:echo', args: ['after redial'] } }));
    expect(last.send.mock.calls.some(([bytes]) => Buffer.from(bytes).toString().includes('after redial'))).toBe(true);
  } finally { clock.mockRestore(); socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机与 Desktop 的 `DeviceLinkClient`（带手机的 `backoffOfflineLinkOpen`、`isolate-peer` 选项）经真实
 *   PortableSocket 建链；写着 link-open 的连接先断（socket 按生产顺序先报 presence 离线、再报路径为空），对端随后重拨进来：
 *   调用方仍在等的这次 `openLink` 以原请求号在新连接上重发一次并拿到应答；断线前已应答的不报；断线期间新发的 link-open
 *   排队后作为首次写出写到新连接，不当作丢失重报。
 * - Bug／规则依据：Nara 2026-12-02 iOS 回前台日志（Nara #100）：Agent-Net 对端连接瞬断时 `presence(false)` 先于
 *   `onPathChanged(null)`，对端目录里仍在线、随即重拨；写在断掉连接上的 link-open 随它丢失，而 #14692 只在「旧连接还在、被重拨换掉」
 *   时报 `LINK_OPEN_LOST`，「先断后连」不报，调用方等满请求超时（手机 15 秒，`SYNC_TIMEOUT`）。
 * - 现有覆盖缺口：上一条只覆盖原地换连接（adopt 时旧连接仍在 peers 里）；没有连接先关闭、peers 已删、再拨进来的时序。
 * - 最小失败输入：出站连接上写一个未回答的 link-open，连接关闭，对端拨入新连接。修复前新连接上没有任何 link-open，`openLink` 挂到超时。
 * - tier：unit，真实路由、证书与 DeviceLinkClient，内存传输，约 100 毫秒。 */
it('resends a waiting link-open after its connection closes and the peer dials again', async () => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Close then redial', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const remoteId = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const makeChannel = () => {
    let receive: (bytes: Uint8Array) => void = () => undefined;
    let closed: () => void = () => undefined;
    const send = vi.fn();
    const channel: PeerChannel = { remoteId, send, onData(handler) { receive = handler; }, onClose(handler) { closed = handler; },
      close: vi.fn(), path: () => 'relay' };
    const frames = () => send.mock.calls.map(([bytes]) => JSON.parse(Buffer.from(bytes).subarray(4).toString()) as { kind: string; id?: string });
    const reply = (frame: object) => {
      const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, dst: 'a-local', ...frame })), header = Buffer.alloc(4);
      header.writeUInt32BE(body.length); receive(Buffer.concat([header, body]));
    };
    return { channel, frames, reply, drop: () => closed() };
  };
  const first = makeChannel();
  let incoming: (channel: PeerChannel) => void = () => undefined;
  // The first dial succeeds; redials while the peer is away stay pending, so only the peer's own dial brings it back.
  const connect = vi.fn().mockResolvedValueOnce(first.channel).mockImplementation(() => new Promise<never>(() => undefined));
  const events: string[] = [], lostNotices: string[] = [];
  let socket!: AgentNetSocket;
  const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: async () => {
      socket = await AgentNetSocket.openWithBindings({
        client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
          connect: async () => uplink },
        userId: bootstrap.ownerCertificate.subject,
        onPathChanged: (_id, path) => { events.push(`path=${path}`); },
        bindings: {
          verifyCertificate,
          createTransport: async (request) => { incoming = request.onIncoming; return { id: 'local', dial: {}, connect, close: async () => undefined }; },
        },
      });
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { kind: string; id?: string; payload?: { online?: boolean; deviceId?: string; code?: string } };
        if (frame.kind === 'presence-changed' && frame.payload?.deviceId === 'b-remote') events.push(`online=${frame.payload.online}`);
        if (frame.kind === 'relay-error' && frame.payload?.code === LINK_OPEN_LOST) lostNotices.push(frame.id!);
      });
      return socket as never;
    },
    backoffOfflineLinkOpen: true, peerFailurePolicy: 'isolate-peer',
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const linkOpens = (channel: ReturnType<typeof makeChannel>) => channel.frames().filter(frame => frame.kind === 'link-open').map(frame => frame.id);
  const accept = { appVersion: '1', allowlistHash: 'unit' };
  try {
    client.start(); await client.waitUntilOnline(1000);
    await vi.waitFor(() => expect(events).toContain('path=relay'));
    // Answered before the connection drops: never reported, never resent.
    const answered = client.openLink('b-remote', {}, 10_000);
    await vi.waitFor(() => expect(linkOpens(first)).toHaveLength(1));
    first.reply({ kind: 'link-accept', id: linkOpens(first)[0], payload: accept });
    await expect(answered).resolves.toMatchObject(accept);
    let settled: unknown;
    void client.openLink('b-remote', {}, 10_000).then(value => { settled = value; }, error => { settled = error; });
    await vi.waitFor(() => expect(linkOpens(first)).toHaveLength(2));
    const lostId = linkOpens(first)[1];
    // Production order: offline presence, then the path ends; the directory still has the peer online.
    events.length = 0;
    first.drop();
    expect(events).toEqual(['online=false', 'path=null']);
    const second = makeChannel();
    incoming(second.channel);
    await vi.waitFor(() => expect(linkOpens(second)).toEqual([lostId]));
    second.reply({ kind: 'link-accept', id: lostId, payload: accept });
    await vi.waitFor(() => expect(settled).toMatchObject(accept));
    expect(linkOpens(first)).toHaveLength(2);
    expect(lostNotices).toEqual([lostId]);
    // A link-open written while the peer is away (here by a client without the phone's offline gate, as the Desktop) waits
    // for the next connection and goes out there as its first write, not as a lost one.
    second.drop();
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'queued-open', dst: 'b-remote', payload: {} }));
    const third = makeChannel();
    incoming(third.channel);
    expect(linkOpens(third)).toEqual(['queued-open']);
    expect(lostNotices).toEqual([lostId]);
    expect(linkOpens(second)).toEqual([lostId]);
  } finally { client.stop(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket（Desktop worker 与手机共用）的 `onDrain`；连接积压越过 128 KB 后再回落到它以下时
 *   通知一次，上层（Agent-Net 会话层的流量控制）据此续写，不用轮询。
 * - Bug／规则依据：docs/benchmarks/agent-net-session-2026-11-13 大块传输复测，靠定时器重看积压时上传断流；
 *   每次核心写出都通知又让下载慢 2.6 倍，所以只在越过水位时通知。
 * - 现有覆盖缺口：集成测试不看积压通知的时机。
 * - 最小失败输入：一次写把积压推过 128 KB，之后通道回落三次（仍高于水位、低于水位、再次低于水位），再一次没越过水位的写。
 * - tier：unit，真实路由与证书，内存传输。 */
it('reports drain once each time the backlog falls back under the low watermark', async () => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Drain watermark', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  let backlog = 0, afterWrite = 0;
  let coreDrained: () => void = () => undefined;
  const channel: PeerChannel = { remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
    get bufferedAmount() { return backlog; }, send() { backlog = afterWrite; },
    onData() {}, onClose() {}, onDrain(handler) { coreDrained = handler; }, close() {}, path: () => 'relay' };
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect: async () => channel, close: async () => undefined }) },
  });
  const drained = vi.fn();
  socket.onDrain(drained);
  const push = (text: string) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-remote', payload: { channel: 'test:echo', args: [text] } }));
  const coreTook = (left: number) => { backlog = left; coreDrained(); };
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.waitFor(() => expect(socket.peerSnapshot('b-remote')).toMatchObject({ path: 'relay' }));
    coreTook(0);
    expect(drained).not.toHaveBeenCalled();
    afterWrite = 300 * 1024; push('large');
    coreTook(200 * 1024);
    expect(drained).not.toHaveBeenCalled();
    coreTook(100 * 1024);
    expect(drained).toHaveBeenCalledOnce();
    coreTook(0);
    expect(drained).toHaveBeenCalledOnce();
    afterWrite = 64 * 1024; push('small');
    coreTook(0);
    expect(drained).toHaveBeenCalledOnce();
    afterWrite = 300 * 1024; push('large again');
    coreTook(0);
    expect(drained).toHaveBeenCalledTimes(2);
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 的对端授权；证书到期以后，发往这台对端的帧被拒绝，不再写进连接。
 * - Bug／规则依据：2026-11-14 证书签名验证改为按对象缓存（每个数据报、每块数据一次 Ed25519 验证限住了吞吐），
 *   缓存不能让验证过的证书在到期后继续可用。
 * - 现有覆盖缺口：集成测试只覆盖撤销（证书从名册里移走），没有缓存过的证书自然到期。
 * - 最小失败输入：一张 60 秒的证书、一次成功发送、时钟拨过到期时刻后再发一次。
 * - tier：unit，真实证书与签名，内存传输，Date.now 用替身推进。 */
it('stops authorizing a peer once its cached certificate expires', async () => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Certificate expiry', local);
  const issuedAt = Date.now();
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote,
    role: 'member', now: issuedAt, lifetimeMs: 60_000 });
  const device: DeviceView = { certificate, name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const send = vi.fn();
  const channel: PeerChannel = { remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'), send,
    onData() {}, onClose() {}, close() {}, path: () => 'relay' };
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect: async () => channel, close: async () => undefined }) },
  });
  const errors: string[] = [];
  socket.on('message', (data: { toString(): string }) => {
    const frame = JSON.parse(data.toString());
    if (frame.kind === 'relay-error') errors.push(frame.payload.code);
  });
  const push = (text: string) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'b-remote', payload: { channel: 'test:echo', args: [text] } }));
  const wrote = (text: string) => send.mock.calls.some(([bytes]) => Buffer.from(bytes).toString().includes(text));
  let clock: { mockRestore(): void } | undefined;
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.waitFor(() => expect(socket.peerSnapshot('b-remote')).toMatchObject({ path: 'relay' }));
    push('before expiry');
    expect(wrote('before expiry')).toBe(true);
    clock = vi.spyOn(Date, 'now').mockReturnValue(issuedAt + 61_000);
    push('after expiry');
    expect(wrote('after expiry')).toBe(false);
    expect(errors).toContain('DEVICE_OFFLINE');
  } finally { clock?.mockRestore(); socket.close(); }
});

/** An offline cached start bypasses the successful-handshake path exercised by
 * the integration suite. Notification capability must recover on this same app
 * socket; reconnecting it would discard otherwise healthy direct peers. */
it('refreshes notification capability when a cached offline startup reconnects', async () => {
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Notification recovery', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [],
    notificationKey: { v: 2, networkId: certificate.networkId, deviceId: remote.deviceId, encryptionKey: remote.transportKey, signature: 'unit' } };
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], notifications: true,
    delegations: [], send() {}, presence() {}, onDatagram() {}, close() {} });
  const first = makeUplink(), second = makeUplink();
  const connect = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(first).mockResolvedValue(second);
  const notify = vi.fn(async () => undefined), createWebSocket = vi.fn(async () => AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject, cachedDirectory: [device], directoryExpiresAt: Date.now() + 60_000,
    bindings: { verifyCertificate, notify, createTransport: async () => ({ id: 'local', dial: {},
      connect: async () => { throw new Error('No peer dial needed'); }, close: async () => undefined }) },
  }));
  const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket, logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const payload = { category: 'session-done' as const, title: 'Completed', deepLink: '/sessions/unit', collapseId: 'unit', targetDeviceId: 'remote' };
  try {
    client.start(); await client.waitUntilOnline(1000);
    expect(client.sendNotify(payload)).toBe(false);
    await vi.waitFor(() => expect(client.hasServerCapability(SERVER_CAPABILITY_NOTIFY)).toBe(true), { timeout: 1500 });
    expect(client.sendNotify(payload)).toBe(true);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    first.emit('close', 1006);
    expect(client.sendNotify(payload)).toBe(false);
    await vi.waitFor(() => expect(client.hasServerCapability(SERVER_CAPABILITY_NOTIFY)).toBe(true), { timeout: 1500 });
    expect(client.sendNotify(payload)).toBe(true);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(createWebSocket).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe('online');
  } finally { client.stop(); }
});

/** 测试价值
 * - 生产入口与可观察结果：Desktop 的手机推送经 PortableSocket 发出（DeviceLinkClient.sendNotify）。上一条还在逐台发时来的下一条排队、
 *   按顺序发出，两条都送到，连接上不回 BACKPRESSURE。
 * - Bug 依据：2026-11-17 审查，任务 A 完成的推送还在发时任务 B 要回复，第二条被拒、没人重发（Desktop 已记为发过）；Device Link 两条都收。
 * - 最小失败输入：第一条推送卡在发送中，再发一条。tier：unit。
 */
it('queues a phone push made while the previous one is still being delivered', async () => {
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Notification queue', local);
  const certificate = issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' });
  const device: DeviceView = { certificate, name: 'Phone', online: false, remoteControlEnabled: true, capabilities: [],
    notificationKey: { v: 2, networkId: certificate.networkId, deviceId: remote.deviceId, encryptionKey: remote.transportKey, signature: 'unit' } };
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], notifications: true,
    delegations: [], send() {}, presence() {}, onDatagram() {}, close() {} });
  let release!: () => void;
  const delivered: string[] = [];
  const notify = vi.fn(async (_to: unknown, payload: { title: string }) => {
    if (delivered.length === 0) await new Promise<void>((resolve) => { release = resolve; });
    delivered.push(payload.title);
  });
  const client = new DeviceLinkClient({ getWsUrl: () => 'ws://local-node.invalid', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: async () => AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
        connect: vi.fn().mockResolvedValue(uplink) },
      userId: bootstrap.ownerCertificate.subject,
      bindings: { verifyCertificate, notify: notify as never, createTransport: async () => ({ id: 'local', dial: {},
        connect: async () => { throw new Error('No peer dial needed'); }, close: async () => undefined }) },
    }) as never,
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const errors: string[] = [];
  client.onFrame((frame) => { if (frame.kind === 'relay-error') errors.push(String((frame.payload as { code?: unknown } | undefined)?.code)); });
  const push = (title: string) => ({ category: 'session-done' as const, title, deepLink: '/sessions/unit', collapseId: title, targetDeviceId: 'remote' });
  try {
    client.start(); await client.waitUntilOnline(1000);
    await vi.waitFor(() => expect(client.hasServerCapability(SERVER_CAPABILITY_NOTIFY)).toBe(true), { timeout: 1500 });
    expect(client.sendNotify(push('A done'))).toBe(true);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(client.sendNotify(push('B needs a reply'))).toBe(true);
    release();
    await vi.waitFor(() => expect(delivered).toEqual(['A done', 'B needs a reply']));
    expect(errors).toEqual([]);
  } finally { client.stop(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 的在线状态往哪发（Desktop worker 用的就是它）。两台都启用会话、都声明在线状态走会话时，
 *   在线状态只在会话上来回，这条连接上一帧 Device Link 都没有；对端还没声明时先等，不先发帧；从不声明的老版本对端等过以后照样收到帧。
 *   对端在会话上发来的在线状态按连接身份交给本机 Device Link 客户端，不信它自报的设备号。
 * - Bug／规则依据：2026-11-16 用户要求「Agent-Net 全走 Agent-Net」，两台新版电脑之间线上不再有 Device Link 的帧，同时不能影响老版本。
 * - 现有覆盖缺口：会话的集成测试只看业务消息；在线状态之前一直是 Device Link 的帧。
 * - 最小失败输入：一台会声明的新对端、一台从不声明的老对端；连上、改一次忙碌状态、新对端发来自报别的设备号的在线状态。
 * - tier：unit，真实路由、证书与会话分帧，内存传输，等待用假计时器。 */
it('keeps presence on the session with a new peer and still sends the frame to an older one', async () => {
  const local = generateIdentity('a-local'), fresh = generateIdentity('b-new'), older = generateIdentity('c-old');
  const { root, bootstrap } = createPrivateNetwork('Session presence', local);
  const view = (identity: typeof local): DeviceView => ({ name: identity.deviceId, online: true, remoteControlEnabled: true, capabilities: [],
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }) });
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [view(fresh), view(older)], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const declared: Record<string, readonly string[]> = {}, onSession: string[] = [];
  const sessionFrames: Array<{ m: { t: string; payload?: { busy?: boolean } } }> = [];
  let peerDeclares: () => void = () => undefined, toLocal: (lane: 'control' | 'normal' | 'background', bytes: Uint8Array) => void = () => undefined;
  const channels = new Map<string, { channel: PeerChannel; send: ReturnType<typeof vi.fn> }>();
  for (const identity of [fresh, older]) {
    const send = vi.fn();
    let capable = false, pending: (() => void) | null = null;
    channels.set(identity.deviceId, { send, channel: {
      remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'), send, onData() {}, onClose() {}, close() {}, path: () => 'relay',
      declareSessions(features = []) { declared[identity.deviceId] = features; },
      onSessionCapable(handler) { if (capable) handler(); else pending = handler; },
      sessionFeatures: () => (capable ? ['presence-v1'] : []),
      sessionWire: () => (capable ? { bufferedAmount: 0, write: (_lane, bytes) => { sessionFrames.push(JSON.parse(Buffer.from(bytes).subarray(4).toString())); },
        onData: (handler) => { toLocal = handler; } } : null),
    } });
    // Only the new peer ever declares sessions; the older one never sends that line.
    if (identity === fresh) peerDeclares = () => { capable = true; pending?.(); };
  }
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
      connect: async (entry: RosterEntry) => channels.get((entry.dial as { relayId: string }).relayId)!.channel }) },
  });
  const delivered: Array<{ kind: string; payload?: { deviceId?: string; busy?: boolean } }> = [];
  socket.on('message', (raw) => delivered.push(JSON.parse(raw.toString())));
  const presenceFrames = (deviceId: string) => channels.get(deviceId)!.send.mock.calls
    .map(([bytes]) => JSON.parse(Buffer.from(bytes as Uint8Array).subarray(4).toString())).filter((frame) => frame.kind === 'presence-changed');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    socket.useSessions({ laneFor: () => 'normal', handlers: (key) => { onSession.push(key); return {}; } });
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(declared).toEqual({ 'b-new': ['presence-v1'], 'c-old': ['presence-v1'] });
    expect(presenceFrames('b-new')).toEqual([]); expect(presenceFrames('c-old')).toEqual([]);
    peerDeclares();
    expect(onSession).toEqual(['b-new']);
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-set', payload: { busy: true } }));
    expect(sessionFrames.filter((frame) => frame.m.t === 'presence').map((frame) => frame.m.payload?.busy)).toEqual([false, true]);
    const remote = new SessionLanes({ write: (lane, bytes) => toLocal(lane, bytes), deliver() {}, onError(error) { throw error; } });
    remote.send('control', 'control', { t: 'presence', payload: { deviceId: 'someone-else', deviceName: 'b-new', busy: true, remoteControlEnabled: true } });
    expect(delivered.filter((frame) => frame.kind === 'presence-changed' && frame.payload?.busy)).toMatchObject([{ payload: { deviceId: 'b-new', busy: true } }]);
    vi.advanceTimersByTime(1500);
    expect(presenceFrames('c-old')).toMatchObject([{ payload: { deviceId: 'a-local', busy: true } }]);
    expect(channels.get('b-new')!.send).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); socket.close(); }
});

/** 测试价值（会话 v2 的协商）
 * - 生产入口与可观察结果：PortableSocket 给每个对端宣告的会话能力，和大结果怎么发。本机通道能读独立的流（`sessionBodies`）时宣告
 *   agent-net-session-v2；对端也宣告了，大结果走自己的流（`openBody`），通道上只有占位；对端是不认这种流的老版本，或者本机这条
 *   通道不能读，大结果照 v1 整条写在通道上。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/agent-net-session.md「会话 v2」：老节点收到不认识的流类型会断开整条连接，
 *   所以只有两端都宣告了才开流。
 * - 现有覆盖缺口：会话层的单元测试直接给 `openBody`；真实核心的集成测试两端都是新版，不覆盖和老版本混连。
 * - 最小失败输入：一个宣告了 v2 的新对端、一个只宣告 presence-v1 的老对端、一条本机不能读流的通道（对端宣告了 v2）；
 *   三个对端各要一个 100 KB 的结果。
 * - tier：unit，真实路由、证书与会话分帧，内存传输。 */
it('opens body streams only to a peer that declared session v2, on a channel that reads them', async () => {
  const local = generateIdentity('a-local'), fresh = generateIdentity('b-new'), older = generateIdentity('c-old'), plain = generateIdentity('d-plain');
  const { root, bootstrap } = createPrivateNetwork('Session v2 negotiation', local);
  const view = (identity: typeof local): DeviceView => ({ name: identity.deviceId, online: true, remoteControlEnabled: true, capabilities: [],
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }) });
  const peers = [fresh, older, plain];
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: peers.map(view), delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const declared: Record<string, readonly string[]> = {}, laneBytes: Record<string, number> = {}, opened: Record<string, number> = {};
  const toLocal: Record<string, (lane: 'control' | 'normal' | 'background', bytes: Uint8Array) => void> = {};
  const channels = new Map<string, PeerChannel>();
  for (const identity of peers) {
    const id = identity.deviceId;
    laneBytes[id] = 0; opened[id] = 0;
    channels.set(id, {
      remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'), send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay',
      ...(identity === plain ? {} : { sessionBodies: true }),
      declareSessions(features = []) { declared[id] = features; },
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => (identity === older ? ['presence-v1'] : ['presence-v1', AGENT_NET_SESSION_V2]),
      sessionWire: () => ({ bufferedAmount: 0, write: (_lane, bytes) => { laneBytes[id] += bytes.length; },
        onData: (handler) => { toLocal[id] = handler; },
        openBody: () => { opened[id]++; return { write() {}, finish() {}, abandon() {} }; } }),
    });
  }
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
      connect: async (entry: RosterEntry) => channels.get((entry.dial as { relayId: string }).relayId)! }) },
  });
  try {
    socket.useSessions({ laneFor: () => 'normal', handlers: (key) => ({
      onRequest: (request) => { socket.session(key)!.respond(request.id, { ok: true, result: 'r'.repeat(100_000) }); },
    }) });
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(declared).toEqual({ 'b-new': ['presence-v1', AGENT_NET_SESSION_V2], 'c-old': ['presence-v1', AGENT_NET_SESSION_V2], 'd-plain': ['presence-v1'] });
    for (const identity of peers) {
      const remote = new SessionLanes({ write: (lane, bytes) => toLocal[identity.deviceId](lane, bytes), deliver() {}, onError(error) { throw error; } });
      const before = laneBytes[identity.deviceId];
      remote.send('normal', 'request', { t: 'invoke', id: 'list-' + identity.deviceId, channel: 'test:list', args: [] });
      await Promise.resolve();
      laneBytes[identity.deviceId] -= before;
    }
    expect(opened).toEqual({ 'b-new': 1, 'c-old': 0, 'd-plain': 0 });
    expect(laneBytes['b-new']).toBeLessThan(1024);
    expect(laneBytes['c-old']).toBeGreaterThan(100_000);
    expect(laneBytes['d-plain']).toBeGreaterThan(100_000);
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：PortableSocket 的中转重连与 networkChanged（手机换网事件、Desktop 网络监听经 worker 都走这里）。
 *   中转断着、正在等退避时网络变了，马上重连，不等退避；连上后再通知一次传输层，断网期间发出的包立刻重发。
 *   正在进行的连接尝试不被打断；中转好好的时候换网只通知传输层，不重连。
 * - 规则依据：和 Device Link 客户端收到网络变化时的做法一致（绕过退避、不打断进行中的连接）。2026-11-20 真机换网
 *   22 次中转重连都在 0.2–3.6 秒内按原退避连上，没有遇到连续失败；连续失败时退避会翻倍到 15 秒，新网络通了也要等。
 * - 现有覆盖缺口：之前没有测试覆盖中转重连和网络变化的交互。
 * - 最小失败输入：中转断开、重连失败三次（下一次在 4 秒后），这时来一次网络变化。tier：unit，真实路由与证书，内存中转，假计时器。
 */
it('reconnects the relay at once when the network changes during its backoff', async () => {
  const local = generateIdentity('local'), remote = generateIdentity('remote');
  const { root, bootstrap } = createPrivateNetwork('Relay after network change', local);
  const device: DeviceView = { name: 'Remote', online: false, remoteControlEnabled: true, capabilities: [],
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' }) };
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const first = makeUplink(), second = makeUplink();
  let pending: ((uplink: ReturnType<typeof makeUplink>) => void) | null = null;
  const connect = vi.fn().mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    .mockImplementation(() => new Promise((resolve) => { pending = resolve; }));
  const networkChanged = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, networkChanged, close: async () => undefined,
      connect: async () => { throw new Error('No peer dial needed'); } }) },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    // The relay is up: a network change moves the transport only.
    socket.networkChanged();
    expect(networkChanged).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    // Lost, then three failed attempts (0.5 s, 1 s, 2 s): the next one would wait 4 s.
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500 + 1000 + 2000);
    expect(connect).toHaveBeenCalledTimes(4);
    socket.networkChanged();
    expect(connect).toHaveBeenCalledTimes(5);
    // A second change while that attempt is in flight keeps it.
    socket.networkChanged();
    expect(connect).toHaveBeenCalledTimes(5);
    expect(networkChanged).toHaveBeenCalledTimes(3);
    pending!(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(networkChanged).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connect).toHaveBeenCalledTimes(5);
  } finally { vi.useRealTimers(); socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：`AgentNetSocket` 的中转重连。① 中转连接一连上就断（本机拒收它发来的一帧、中转马上关掉）时，重连间隔
 *   照常翻倍（0.5、1、2 秒……），撑过 10 秒的连接断了才从 0.5 秒重来；② `restartRelay`（Desktop Main 的兜底）把还当作中转连接的
 *   死连接关掉并重连，正在进行却一直没结果的连接尝试也不再挡着。对端连接不受影响。
 * - Bug 依据：2026-11-25 一台 Mac 的中转连接被本机关掉后这一层没收到关闭、再没重连，4.5 小时后重启才恢复。修好以后同样的情况会
 *   重连；原来每次连上都把间隔重置成 0.5 秒，若中转每次连上都发来同样一帧，就会每半秒连一次。
 * - 现有覆盖缺口：「reconnects the relay at once …」只覆盖连接尝试失败时的退避，没有连上又马上断的；此前没有从外部让中转重连的入口。
 * - 最小失败输入：三条连上即断的连接，再一条撑过 10 秒的；一条从不报关闭的连接与一次永不返回的连接尝试。
 * - tier：unit，真实路由与证书，内存中转，假计时器。 */
it('backs off a relay connection that keeps ending as it opens, and restarts a relay connection on request', async () => {
  const local = generateIdentity('local');
  const { bootstrap } = createPrivateNetwork('Relay restart', local);
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close: vi.fn() });
  const uplinks = Array.from({ length: 6 }, makeUplink);
  const connect = vi.fn();
  for (const uplink of uplinks) connect.mockResolvedValueOnce(uplink);
  connect.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(makeUplink());
  vi.useFakeTimers();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
      connect: async () => { throw new Error('No peer dial needed'); } }) },
  });
  try {
    // Ended as soon as each opened: 0.5 s, then 1 s, then 2 s.
    for (const [index, delay] of [500, 1000, 2000].entries()) {
      uplinks[index].emit('close', 1006, undefined, 'INVALID_CONTROL');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connect).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(index + 2);
    }
    // One that lasted starts over at 0.5 s.
    await vi.advanceTimersByTimeAsync(10_000);
    uplinks[3].emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(5);
    expect(socket.relayConnected()).toBe(true);
    // A relay connection whose close never arrives: the socket still counts it until told to restart.
    await vi.advanceTimersByTimeAsync(10_000);
    socket.restartRelay();
    expect(uplinks[4].close).toHaveBeenCalledOnce();
    expect(socket.relayConnected()).toBe(false);
    // After the current backoff (1 s here, doubled when the 0.5 s reconnect was scheduled), as any other reconnect.
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(6);
    // An attempt that never settles no longer holds the next one back.
    await vi.advanceTimersByTimeAsync(10_000);
    uplinks[5].emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(7);
    socket.restartRelay();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(8);
    expect(socket.relayConnected()).toBe(true);
  } finally { vi.useRealTimers(); socket.close(); }
});

/** 生产入口：AgentNetSocket 收到中转 4409。仅使用 Agent-Net 时外层 socket 不关闭，
 * 宿主仍须收到事件；仅在确认身份冲突后延长中转重连，换网不提前重连。
 * 最小输入：同一设备身份接管前后各一次。tier：unit，内存中转、假时钟。 */
it('reports relay replacement and backs off only after the host confirms the identity conflict', async () => {
  const local = generateIdentity('local');
  const { bootstrap } = createPrivateNetwork('Duplicate identity', local);
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  const first = makeUplink(), second = makeUplink(), third = makeUplink();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  const onRelayReplaced = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject, onRelayReplaced,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
      connect: async () => { throw new Error('No peer dial needed'); } }) },
  });
  const closed = vi.fn();
  socket.on('close', closed);
  vi.useFakeTimers();
  try {
    first.emit('close', 4409);
    expect(onRelayReplaced).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(2);
    socket.setDuplicateIdentityCooldown(true);
    second.emit('close', 4409);
    socket.networkChanged();
    expect(onRelayReplaced).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_499);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_501);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(closed).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机物理换网时的 `replaceRelayConnection`（DeviceLinkContext → notifyMobileAgentNetNetworkChanged）。
 *   旧的中转连接被关掉、马上连新的，传输层被告知换网（中转回来后再告知一次）；和对端的加密连接不关、照常可用。
 *   中转本来就断着、正有一次连接在进行时不另起一次。
 * - Bug 依据：#11770 审查。手机换网不再重建 Agent-Net 主连接以后，旧网络上半开的中转 WebSocket 没人替换（React Native 的
 *   WebSocket 不能 ping，Device Link 的心跳由这个 socket 本地回答），只能等 TCP 自己报错，经 WebSocket 中转的消息一直卡住。
 * - 现有覆盖缺口：上一条只覆盖中转已经断开的情况。
 * - 最小失败输入：中转在线、已连上一台对端时换网一次；中转断开、连接进行中时再换网一次。tier：unit，真实路由与证书，内存中转与传输。
 */
it('replaces only the relay connection when the phone changes networks', async () => {
  const local = generateIdentity('a-local'), remote = generateIdentity('b-remote');
  const { root, bootstrap } = createPrivateNetwork('Relay on a route change', local);
  const device: DeviceView = { name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [],
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' }) };
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close: vi.fn() });
  const first = makeUplink(), second = makeUplink();
  let pending: ((uplink: ReturnType<typeof makeUplink>) => void) | null = null;
  const connect = vi.fn().mockResolvedValueOnce(first).mockImplementation(() => new Promise((resolve) => { pending = resolve; }));
  const networkChanged = vi.fn(), channelClose = vi.fn();
  const channel: PeerChannel = { remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'), send() {}, onData() {},
    onClose() {}, close: channelClose, path: () => 'relay' };
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, networkChanged, close: async () => undefined,
      connect: async () => channel }) },
  });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.waitFor(() => expect(socket.pathTo('b-remote')).toBe('relay'));
    socket.replaceRelayConnection();
    expect(first.close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(networkChanged).toHaveBeenCalledOnce();
    // A second change while the new relay connection is still being made keeps that attempt.
    socket.replaceRelayConnection();
    expect(connect).toHaveBeenCalledTimes(2);
    pending!(second);
    await vi.waitFor(() => expect(networkChanged).toHaveBeenCalledTimes(3));
    expect(channelClose).not.toHaveBeenCalled();
    expect(socket.pathTo('b-remote')).toBe('relay');
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机回前台时的 `AgentNetSocket.openWithBindings({ initialCandidates, deferRelay: true })`、
 *   `canConnectSession`、`connectSession` 与 `presence-changed` 投递。
 *   ① 无需等中转 WebSocket 建好即返回并按 350 ms 预算直拨记忆的局域网 UDP 候选，存活对端立即直连成功并上报 `onDirectAddress`；
 *   ② 拨号进行中及 `openingRelay` 未返回前不向业务层误发 `presence-changed { online: false }`，仅对确认离线或拨号最终失败的对端报离线；
 *   ③ 多对端故障隔离：某台记忆候选失效（端口变化）只退役该候选并回退中转重拨，不影响另一台已建立的直连。
 * - Bug／规则依据：2026-11-21 真机（Redmi K40）后台 20s 回前台：① 丢弃上次验证过的直连地址导致每次串行等待中转握手；
 *   ② `hello` 与 `dialRoster` 对正在首拨的对端先发 `online: false` 污染 `peerOfflineGate` 触发同步 `DEVICE_OFFLINE`。
 * - 现有覆盖缺口：已有测试未覆盖 `deferRelay` 并行中转握手、350 ms 记忆候选超时回退，以及首拨期间不误报离线的多对端隔离。
 * - 最小失败输入：存活直连 `b-live`、失效候选回退中转 `c-stale`、真实离线 `d-offline`、首拨失败 `e-fail` 四台对端。
 * - tier：unit，真实证书与路由，内存传输，无真实等待；约 15 毫秒。 */
it('dials remembered UDP candidates before the relay finishes, suppresses false initial offline events, and isolates stale candidates per peer', async () => {
  const local = generateIdentity('m-phone');
  const livePeer = generateIdentity('b-live');
  const stalePeer = generateIdentity('c-stale');
  const offlinePeer = generateIdentity('d-offline');
  const failPeer = generateIdentity('e-fail');
  const { root, bootstrap } = createPrivateNetwork('Fast resume socket', local);
  const makeView = (identity: typeof livePeer, online: boolean): DeviceView => ({
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member' }),
    name: identity.deviceId, online, remoteControlEnabled: true, capabilities: [],
  });
  const cached = [makeView(livePeer, false), makeView(stalePeer, false), makeView(offlinePeer, false), makeView(failPeer, false)];
  const liveDirectory = [makeView(livePeer, true), makeView(stalePeer, true), makeView(offlinePeer, false), makeView(failPeer, true)];
  let resolveRelay!: (uplink: any) => void;
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: liveDirectory, delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const keyOf = (identity: typeof livePeer) => Buffer.from(identity.transportKey, 'base64url').toString('hex');
  let rejectStaleUdp!: (error: Error) => void;
  let rejectFailDial!: (error: Error) => void;
  const liveClose = vi.fn();
  const connect = vi.fn((entry: RosterEntry): Promise<PeerChannel> => {
    const dial = entry.dial as { relayId?: string; udp?: { address: string; port: number }; preferUdp?: boolean; timeoutMs?: number };
    if (entry.id === keyOf(livePeer)) {
      return Promise.resolve({
        remoteId: entry.id, send() {}, onData() {}, onClose() {}, close: liveClose,
        path: () => 'direct', directAddress: () => ({ address: '192.168.1.10', port: 41000 }),
      });
    }
    if (entry.id === keyOf(stalePeer) && dial.preferUdp) {
      return new Promise((_, reject) => { rejectStaleUdp = reject; });
    }
    if (entry.id === keyOf(stalePeer)) {
      return Promise.resolve({ remoteId: entry.id, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' });
    }
    if (entry.id === keyOf(failPeer)) {
      return new Promise((_, reject) => { rejectFailDial = reject; });
    }
    throw new Error('Unexpected dial: ' + entry.id);
  });
  const recordedDirect = new Map<string, { address: string; port: number }>();
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, identity: local,
      connect: () => new Promise(resolve => { resolveRelay = resolve; }),
    },
    userId: bootstrap.ownerCertificate.subject,
    cachedDirectory: cached,
    directoryExpiresAt: Date.now() + 60_000,
    initialCandidates: new Map([
      ['b-live', { address: '192.168.1.10', port: 41000 }],
      ['c-stale', { address: '192.168.1.20', port: 42000 }],
    ]),
    deferRelay: true,
    onDirectAddress: (id, address) => { recordedDirect.set(id, address); },
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }) },
  });
  const offlineEvents: string[] = [];
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.kind === 'presence-changed' && frame.payload?.online === false) offlineEvents.push(frame.payload.deviceId);
  });
  try {
    await vi.waitFor(() => expect(socket.pathTo('b-live')).toBe('direct'));
    expect(recordedDirect.get('b-live')).toEqual({ address: '192.168.1.10', port: 41000 });
    expect(connect).toHaveBeenCalledWith({ id: keyOf(livePeer), dial: { relayId: 'b-live', udp: { address: '192.168.1.10', port: 41000 }, preferUdp: true, timeoutMs: 350 } });
    expect(connect).toHaveBeenCalledWith({ id: keyOf(stalePeer), dial: { relayId: 'c-stale', udp: { address: '192.168.1.20', port: 42000 }, preferUdp: true, timeoutMs: 350 } });
    expect(socket.supports('b-live')).toBe(true);
    expect(socket.supports('c-stale')).toBe(false);
    expect(socket.canConnectSession('c-stale')).toBe(true);
    expect(socket.canConnectSession('d-offline')).toBe(true);

    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false } }));
    expect(offlineEvents).toEqual([]);

    resolveRelay(uplink);
    await vi.waitFor(() => expect(offlineEvents).toEqual(['d-offline']));
    expect(socket.canConnectSession('d-offline')).toBe(false);

    rejectStaleUdp(new Error('NATIVE_CONNECT_TIMEOUT'));
    await vi.waitFor(() => expect(socket.pathTo('c-stale')).toBe('relay'));
    expect(connect).toHaveBeenCalledWith({ id: keyOf(stalePeer), dial: { relayId: 'c-stale' } });
    expect(socket.pathTo('b-live')).toBe('direct');
    expect(liveClose).not.toHaveBeenCalled();
    expect(offlineEvents).toEqual(['d-offline']);

    rejectFailDial(new Error('NATIVE_CONNECT_TIMEOUT'));
    await vi.waitFor(() => expect(offlineEvents).toEqual(['d-offline', 'e-fail']));
  } finally {
    socket.close();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`AgentNetSocket.openWithBindings` 经中转 1006 意外断开重连后通知 `transport.networkChanged()`，
 *   并在 `onLocalPortChanged(newPort, reason)` 回调时同步更新 `discovery.updatePort`、`transport.dial.udp.port` 与 `onUdpRebound`。
 * - Bug／规则依据：macOS 透明代理启停常触发中转 WS 1006 意外断线；此前重连后未触发 `networkChanged()`，且 UDP 换端口后
 *   局域网/Bonjour 发现仍广播旧端口。
 * - 现有覆盖缺口：已有测试未覆盖无显式 `networkChanged()` 时 1006 重连后的回调，也未覆盖 `onLocalPortChanged` → `discovery.updatePort`。
 * - 最小失败输入：1) 首条中转连接以无原因 1006 断开并重连；2) 传输层回调 `onLocalPortChanged(54321, 'udp-blackhole')`。
 * - tier：unit，内存中转与发现替身，假计时器。
 */
it('notifies transport on unexpected 1006 relay reconnect and syncs discovery port after UDP rebind', async () => {
  const local = generateIdentity('local');
  const { bootstrap } = createPrivateNetwork('Relay 1006 and rebind', local);
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const first = makeUplink(), second = makeUplink(), third = makeUplink();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  const networkChanged = vi.fn();
  const updatePort = vi.fn();
  const onUdpRebound = vi.fn();
  let emitPortChanged: TransportOptions['onLocalPortChanged'];
  const dial = { udp: { address: '0.0.0.0', port: 41000 } };
  vi.useFakeTimers();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject,
    onUdpRebound,
    bindings: {
      verifyCertificate,
      createTransport: async (opts) => {
        emitPortChanged = opts.onLocalPortChanged;
        return { id: 'local', dial, networkChanged, close: async () => undefined, connect: async () => { throw new Error('unused'); } };
      },
      createDiscovery: () => ({ start() {}, updatePort, close() {} }),
    },
  });
  try {
    // Unexpected 1006 without local reason triggers networkChanged once relay reconnects.
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(networkChanged).toHaveBeenCalledTimes(1);

    // Local-reason close (e.g. INVALID_CONTROL) does not spuriously trigger networkChanged.
    second.emit('close', 1006, undefined, 'INVALID_CONTROL');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(networkChanged).toHaveBeenCalledTimes(1);

    // UDP port change updates dial, discovery beacons, and rebound callback.
    emitPortChanged!(54321, 'udp-blackhole');
    expect(dial.udp.port).toBe(54321);
    expect(updatePort).toHaveBeenCalledWith(54321);
    expect(onUdpRebound).toHaveBeenCalledWith('udp-blackhole');
  } finally {
    vi.useRealTimers();
    socket.close();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：手机切换 Wi-Fi ↔ 5G 触发 `replaceRelayConnection()` 或 1006 退避重连期间，
 *   `canConnectSession` 保持为 true，且 `connectSession` 先等待新中转连接就绪再拨号，不在 `uplink === null` 时空发握手。
 * - Bug／规则依据：2026-12-01 真机日志显示 Wi-Fi 切 5G 后旧链路未等新中转建好就进入回退，造成旧单流 Device Link 粘滞。
 * - 现有覆盖缺口：已有测试只覆盖启动期 `openingRelay`（`deferRelay: true`），未覆盖 `replaceRelayConnection` 期间的 `connectingRelay`。
 * - 最小失败输入：中转首次连接后 peer 离线，调用 `replaceRelayConnection()` 启动新中转握手同时调用 `connectSession`。
 * - tier：unit，内存传输与中转替身，无真实等待。
 */
it('awaits an in-flight relay replacement before dialing in connectSession and keeps canConnectSession true', async () => {
  const local = generateIdentity('m-phone');
  const host = generateIdentity('h-mac');
  const { root, bootstrap } = createPrivateNetwork('Relay replace session wait', local);
  const makeView = (online: boolean): DeviceView => ({
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: host, role: 'member' }),
    name: 'Mac Studio', online, remoteControlEnabled: true, capabilities: [],
  });
  const firstUplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [makeView(false)], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  let resolveSecondRelay!: (uplink: typeof firstUplink) => void;
  const secondUplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [makeView(true)], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  let relayAttempt = 0;
  const dialOrder: string[] = [];
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, identity: local,
      connect: () => {
        relayAttempt += 1;
        if (relayAttempt === 1) return Promise.resolve(firstUplink);
        return new Promise((resolve) => { resolveSecondRelay = resolve; });
      },
    },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local', dial: {},
        connect: async (entry) => {
          dialOrder.push(`dial:${entry.dial && (entry.dial as { relayId?: string }).relayId}:relayAttempt=${relayAttempt}`);
          return { remoteId: entry.id, send() {}, onData() {}, onClose() {}, close() {}, path: () => 'relay' };
        },
        close: async () => undefined,
      }),
    },
  });
  try {
    socket.useSessions({ laneFor: () => 'normal', handlers: () => ({}) });
    expect(socket.canConnectSession('h-mac')).toBe(false);
    // Simulate Wi-Fi -> 5G route switch: relay replacement starts while peer has not re-dialed yet.
    socket.replaceRelayConnection();
    expect(socket.canConnectSession('h-mac')).toBe(true);
    const connecting = socket.connectSession('h-mac');
    // Must not dial before the replacement relay finishes connecting.
    await Promise.resolve();
    expect(dialOrder).toEqual([]);
    resolveSecondRelay(secondUplink);
    await expect(connecting).resolves.toBe(true);
    expect(dialOrder).toEqual(['dial:h-mac:relayAttempt=2']);
  } finally {
    socket.close();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：真实 PortableSocket.refreshDirectory() 走 directorySnapshot 补读新执行机证书与委托后，
 *   同时更新 worker 侧 roster/scopedPeerTarget 并通过 onDirectory / onDelegations 同步给 Main；旧中转省略 delegations
 *   字段时保留已有委托不清空。
 * - Bug 依据：GPT-6.1-Sol 审阅检出 refreshDirectory 误传 live=false 导致 onDirectory 被跳过、Main 侧 certificateFor 失步。
 * - 最小失败输入：不发 WS directory 推送，仅 REST 补读返回新增执行机证书与更新后的 delegation。tier：unit。
 */
it('publishes refreshed REST directory certificates and delegations to onDirectory/onDelegations and preserves delegations when omitted', async () => {
  const local = generateIdentity('host-a');
  const guest = generateIdentity('guest-laptop');
  const execNew = generateIdentity('executor-new');
  const { root, bootstrap } = createPrivateNetwork('REST directory refresh', local);
  const initialDelegation = createDelegation(local, bootstrap.ownerCertificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-acct', memberVersion: 1 }, guest,
  });
  const updatedDelegation = createDelegation(local, bootstrap.ownerCertificate, {
    id: initialDelegation.id, kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-acct', memberVersion: 1 }, guest,
    now: initialDelegation.issuedAt + 10,
  });
  const newExecCert = issueCertificate(root, {
    networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: execNew, role: 'member',
  });
  const selfView: DeviceView = { certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: true, capabilities: [] };
  const newExecView: DeviceView = { certificate: newExecCert, name: 'Executor New', online: true, remoteControlEnabled: true, capabilities: [] };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [selfView], delegations: [initialDelegation],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const snapshots: Array<{ devices: DeviceView[]; delegations?: Delegation[] }> = [
    { devices: [selfView, newExecView], delegations: [updatedDelegation] },
    { devices: [selfView, newExecView] }, // Older relay omitting `delegations`
  ];
  const onDirectory = vi.fn();
  const onDelegations = vi.fn();
  const guestPeer = providerShareGuestPeer('share-1', 'member-1', guest.deviceId);
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink,
      directorySnapshot: async () => snapshots.shift()!,
    },
    userId: bootstrap.ownerCertificate.subject,
    scoped: true,
    onDirectory,
    onDelegations,
    bindings: {
      verifyCertificate,
      verifyDelegation,
      createTransport: async () => ({
        id: 'local', dial: {},
        connect: async () => { throw new Error('no dial needed'); },
        close: async () => undefined,
      }),
    },
  });
  try {
    expect(socket.certificateFor('executor-new')).toBeUndefined();
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(initialDelegation.signature);
    onDirectory.mockClear();
    onDelegations.mockClear();

    // 1. Fresh REST snapshot delivers new executor certificate + updated delegation to both worker and onDirectory/onDelegations.
    await socket.refreshDirectory();
    expect(socket.certificateFor('executor-new')?.signature).toBe(newExecCert.signature);
    expect(onDirectory).toHaveBeenCalledTimes(1);
    expect(onDirectory.mock.calls[0][0].map((v: DeviceView) => v.certificate.deviceId)).toContain('executor-new');
    expect(onDelegations).toHaveBeenCalledTimes(1);
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(updatedDelegation.signature);

    // 2. Older relay omitting `delegations` still publishes devices and preserves existing delegations.
    onDirectory.mockClear();
    onDelegations.mockClear();
    await socket.refreshDirectory();
    expect(onDirectory).toHaveBeenCalledTimes(1);
    expect(onDelegations).not.toHaveBeenCalled();
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(updatedDelegation.signature);
  } finally {
    socket.close();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：`AgentNetSocket` 经 `adopt()` 接管同一对端的新连接通道时，旧通道关闭回调须以 `SESSION_REPLACED`
 *   而非 `DEVICE_OFFLINE` 结束旧 `SessionPeer`；真正无替代通道的断开仍报 `DEVICE_OFFLINE`。
 * - Bug／规则依据：生产 SLS `agent-net session closed code=DEVICE_OFFLINE hadLink=true` 与 `generation=1..16` 抖动根因（G5）：
 *   双端同时拨号或通道无缝换代时，旧通道 `onClose` 误报 `DEVICE_OFFLINE`，导致上层把在线对端置离线并触发整链重开风暴。
 * - 现有覆盖缺口：已有测试只覆盖单次连接与断开，未覆盖通道无缝换代时旧 `SessionPeer` 的关闭原因区分。
 * - 最小失败输入：同一已认证对端先建通道 A（挂一笔在途 `request`），对端入站通道 B 接管触发通道 A 关闭，随后通道 B 真正断开。
 * - tier：unit（内存传输替身）。
 */
it('disposes a superseded peer session with SESSION_REPLACED on channel takeover and DEVICE_OFFLINE on genuine close', async () => {
  const local = generateIdentity('b-local'), remote = generateIdentity('a-remote');
  const { root, bootstrap } = createPrivateNetwork('Session takeover reason', local);
  const remoteKey = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const device: DeviceView = {
    name: 'Remote', online: true, remoteControlEnabled: true, capabilities: [],
    certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member' }),
  };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [device], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });

  const makeChannel = () => {
    let closeCb: (() => void) | null = null;
    const close = vi.fn(() => { closeCb?.(); });
    const channel: PeerChannel = {
      remoteId: remoteKey,
      send() {},
      onData() {},
      onClose: (cb) => { closeCb = cb; },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ write() {}, bufferedAmount: 0, onData() {} }),
    };
    return { channel, triggerClose: () => { closeCb?.(); } };
  };

  const first = makeChannel();
  const second = makeChannel();
  let onIncoming: ((ch: PeerChannel) => void) | undefined;
  const socket = await AgentNetSocket.openWithBindings({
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
      createTransport: async (opts) => {
        onIncoming = opts.onIncoming;
        return {
          id: 'local',
          dial: {},
          close: async () => undefined,
          connect: async () => first.channel,
        };
      },
    },
  });

  const seenSessions: Array<{ session: ReturnType<AgentNetSocket['session']> }> = [];
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: () => ({}),
  });
  socket.onSession((_peer, session) => {
    seenSessions.push({ session });
  });

  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.waitFor(() => expect(socket.session('a-remote')).toBeTruthy());
    const sessionA = socket.session('a-remote')!;
    const reqA = sessionA.request('test:in-flight', [], { timeoutMs: 5_000 });

    // Inbound replacement channel takes over `a-remote`: old channel closes with SESSION_REPLACED.
    onIncoming!(second.channel);
    const outcomeA = await reqA;
    expect(outcomeA).toMatchObject({ ok: false, error: { code: 'SESSION_REPLACED' } });
    expect(sessionA.closedReason).toBe('SESSION_REPLACED');

    // Genuine close of the active replacement channel still disposes with DEVICE_OFFLINE.
    const sessionB = socket.session('a-remote')!;
    expect(sessionB).not.toBe(sessionA);
    const reqB = sessionB.request('test:genuine-close', [], { timeoutMs: 5_000 });
    second.triggerClose();
    const outcomeB = await reqB;
    expect(outcomeB).toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
    expect(sessionB.closedReason).toBe('DEVICE_OFFLINE');
    expect(seenSessions).toHaveLength(2);
  } finally {
    socket.close();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：`AgentNetSocket` 收到目录/委托更新后，`scopedPeerTarget` 热路径重复查询不再重复触发
 *   `verifyDelegation` 验签；委托过期或系统时钟回拨超出 `issuedAt - 30s` 窗口时立即重新校验并返回 `null`。
 * - Bug／规则依据：热路径 `scopedPeerTarget` 避免重复 Ed25519 验签，同时严格遵守过期时间与时钟回拨窗口。
 * - 现有覆盖缺口：原用例未验证 `updateDirectory` 预热缓存后热路径 0 次重复验签以及时钟回拨失效边界。
 * - 最小失败输入：连续调用 50 次 `scopedPeerTarget` 验证 `verifyDelegation` 仅被调用 1 次，再将 `Date.now()` 推进至过期或回拨至签发前。
 * - tier：unit（内存传输替身）。
 */
it('avoids redundant verifyDelegation calls on hot scopedPeerTarget lookups and enforces expiry and clock-rollback windows', async () => {
  const local = generateIdentity('host-cache-p'), guest = generateIdentity('guest-cache-p');
  const { root, bootstrap } = createPrivateNetwork('Delegation cache window', local);
  const now = Date.now();
  const delegation = createDelegation(local, bootstrap.ownerCertificate, {
    kind: 'provider-share', resourceId: 'share-cache', guest,
    scope: { memberId: 'member-cache', guestSubject: 'guest-sub', memberVersion: 1 },
    now, lifetimeMs: 120_000,
  });
  const { providerShareGuestPeer } = await import('@cindy/device-link');
  const guestPeer = providerShareGuestPeer('share-cache', 'member-cache', guest.deviceId);
  const verifyDelegationSpy = vi.fn((r: string, d: unknown, n?: number) => verifyDelegation(r, d, n ?? Date.now()));
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: true, capabilities: [] } as DeviceView],
    delegations: [delegation],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => uplink,
    },
    userId: bootstrap.ownerCertificate.subject,
    scoped: true,
    bindings: {
      verifyCertificate,
      verifyDelegation: (r, d, n): d is Delegation => verifyDelegationSpy(r, d, n),
      createTransport: async () => ({
        id: 'local', dial: {}, close: async () => undefined,
        connect: async () => { throw new Error('unused'); },
      }),
    },
  });
  const dateNowSpy = vi.spyOn(Date, 'now');
  try {
    dateNowSpy.mockReturnValue(now + 1_000);
    // Already verified once during initial updateDirectory; 50 hot lookups do 0 additional verifies.
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) {
      expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(delegation.signature);
    }
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(1);

    // Clock rollback before issuedAt - 30s immediately fails and re-checks.
    dateNowSpy.mockReturnValue(delegation.issuedAt - 30_001);
    expect(socket.scopedPeerTarget(guestPeer)).toBeNull();
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(2);

    // Valid again once clock returns; then expiry immediately returns null.
    dateNowSpy.mockReturnValue(now + 10_000);
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(delegation.signature);
    dateNowSpy.mockReturnValue(delegation.expiresAt);
    expect(socket.scopedPeerTarget(guestPeer)).toBeNull();
  } finally {
    dateNowSpy.mockRestore();
    socket.close();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：WASM `SendStream.drain()` 遇核心短写（`conn_send` 只接前 12 字节）后在下一轮前发生撤权，
 *   验证 `drain()` 直接调用 `core.conn_abandon`、不提交任何后缀字节、不触发 `Endpoint.call` 重入，且随后的 `flushPartialRevoke()`
 *   按序把替代帧与未撤权的后续帧回传给上层以便新建流恢复。
 * - Bug 依据：PR #15381 评审（#6184555863 第 2 项）及 WASM `Endpoint.call` 不可重入约束。
 * - 现有覆盖缺口：`nativeTransport.test.ts` 覆盖了原生 `NativeChannel` 短写撤权，此前缺少 WASM `SendStream` 路径直测。
 * - 最小失败输入：首轮 `conn_send` 返回 12 截断 64 字节受保护帧，撤权后再执行 `drain()` 与 `flushPartialRevoke()`。
 * - tier：unit，真实 `SendStream` 状态机 + 最小 WASM 导出替身。
 */
it('abandons WASM SendStream without submitting suffix or reentering Endpoint.call when revoked after a short write', () => {
  const sendStreams = new Map<number, SendStream>();
  const endpointCalls: string[] = [];
  const fakeConnection = {
    id: 7,
    closed: false,
    sendStreams,
    endpoint: {
      schedule() {},
      call() {
        endpointCalls.push('reentrant');
        throw new Error('reentrant call into agent-net core');
      },
    },
  };
  const stream = new SendStream(fakeConnection as unknown as ConstructorParameters<typeof SendStream>[0], 4);
  sendStreams.set(4, stream);

  let authorized = true;
  const secretFrame = Buffer.from('PREFIX_12345_SECRET_SUFFIX_NEVER_SENT_ON_WASM', 'utf8');
  const replacementFrame = Buffer.from('DISABLED_REPLACEMENT', 'utf8');
  const trailingDropFrame = Buffer.from('TRAILING_DATA_SECRET', 'utf8');
  const trailingKeepFrame = Buffer.from('KEEP_WRITE_REPLY', 'utf8');

  stream.write(secretFrame, { isAuthorized: () => authorized, replacement: replacementFrame });
  stream.write(trailingDropFrame, { isAuthorized: () => authorized, replacement: null });
  stream.write(trailingKeepFrame);

  let revokedItems: SendStreamResetItem[] | null = null;
  stream.onPartialRevoke((items) => {
    revokedItems = items;
  });

  const ioBuf = new Uint8Array(256);
  const submitted: Buffer[] = [];
  const abandoned: Array<[number, number]> = [];
  let acceptLimit = 12;
  const fakeCore = {
    conn_send(_connId: number, _now: number, _streamId: number, len: number) {
      const take = Math.min(len, acceptLimit);
      if (take > 0) submitted.push(Buffer.from(ioBuf.subarray(0, take)));
      return take;
    },
    conn_finish() { return 1; },
    conn_abandon(connId: number, streamId: number) {
      abandoned.push([connId, streamId]);
      return 0;
    },
  };

  // Turn 1: short write accepts only first 12 bytes -> offset = 12 > 0.
  expect(stream.drain(fakeCore as unknown as Parameters<SendStream['drain']>[0], () => ioBuf, 100)).toBe(true);
  expect(Buffer.concat(submitted).toString('utf8')).toBe('PREFIX_12345');

  // Revoke before turn 2 (even if conn_send now has unlimited space).
  authorized = false;
  acceptLimit = 1024;
  expect(stream.drain(fakeCore as unknown as Parameters<SendStream['drain']>[0], () => ioBuf, 200)).toBe(false);

  // Zero suffix submitted, core.conn_abandon invoked directly without reentering Endpoint.call, callback deferred until flush.
  expect(Buffer.concat(submitted).toString('utf8')).toBe('PREFIX_12345');
  expect(abandoned).toEqual([[7, 4]]);
  expect(endpointCalls).toEqual([]);
  expect(sendStreams.has(4)).toBe(false);
  expect(stream.pendingBytes).toBe(0);
  expect(revokedItems).toBeNull();

  // Flushing outside Endpoint.call delivers replacement + surviving unguarded frame (dropping trailing revoked push).
  stream.flushPartialRevoke();
  expect(revokedItems).not.toBeNull();
  expect(revokedItems!.map((item) => Buffer.from(item.bytes).toString('utf8'))).toEqual([
    'DISABLED_REPLACEMENT',
    'KEEP_WRITE_REPLY',
  ]);
});

/** 测试价值
 * - 生产入口与可观察结果：旧端回退路径触发 `onStreamReset` 后，验证：
 *   1) 首次重拨失败时不丢弃幸存帧、按退避重试在第二次拨通后完整交付幸存 `invoke` 请求、禁用回包与 `closed(disabled)` 推送；
 *   2) 重拨全部失败耗尽后保留原 `resend: false` 语义，对无法送达的 `invoke` 请求明确回报 `DEVICE_OFFLINE` 错误而非静默丢失。
 * - Bug 依据：PR #15381 评审（#6185010398 第 3 项），此前 `onStreamReset` 将收回帧全标为 `resend: true` 且首次重拨失败即清空队列。
 * - 现有覆盖缺口：此前重拨测试均在首次拨通时成功，未覆盖首败次胜与耗尽报错两条分支。
 * - 最小失败输入：向 `onStreamReset` 交回 3 条幸存帧（`invoke`、`invoke-result(disabled)`、`push(closed)`），注入首次或全部 `connect` 失败。
 * - tier：unit，真实 `AgentNetSocket` 状态机 + 假计时器 + 可控 `connect` 替身。
 */
it.each(['recover-on-second-dial', 'reject-after-exhausted-dials'] as const)(
  'handles stream-reset redial backoff and explicit failure reporting (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const local = generateIdentity('a-host-reset');
    const remote = generateIdentity('z-phone-reset');
    const { root, bootstrap } = createPrivateNetwork('Stream reset redial', local);
    const remoteView: DeviceView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: remote,
        role: 'member',
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [remoteView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    const makeChannel = () => {
      const events = new ChannelEvents();
      const sent: Array<{ kind: string; id?: string; payload?: unknown }> = [];
      let resetHandler: ((surviving: import('../types.js').PeerChannelResetItem[]) => void) | null = null;
      const channel: PeerChannel = {
        remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
        send(bytes) {
          sent.push(JSON.parse(Buffer.from(bytes).subarray(4).toString('utf8')));
        },
        onData(handler) { events.onData(handler); },
        onClose(handler) { events.onClose(handler); },
        onStreamReset(handler) { resetHandler = handler; },
        close() { events.close(); },
        path: () => 'relay',
      };
      return {
        channel,
        sent,
        triggerReset(surviving: import('../types.js').PeerChannelResetItem[]) {
          resetHandler?.(surviving);
          events.close();
        },
      };
    };

    const initial = makeChannel();
    const recovered = makeChannel();
    let connectAttempt = 0;
    let rejectFirstRedial: ((err: Error) => void) | null = null;
    const socket = await AgentNetSocket.openWithBindings({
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
        createTransport: async () => ({
          id: 'local',
          dial: {},
          connect: async () => {
            connectAttempt += 1;
            if (connectAttempt === 1) return initial.channel;
            if (connectAttempt === 2) {
              return new Promise<PeerChannel>((_resolve, reject) => {
                rejectFirstRedial = reject;
              });
            }
            if (mode === 'recover-on-second-dial') {
              return recovered.channel;
            }
            throw new Error('PERSISTENT_DIAL_FAILED');
          },
          close: async () => undefined,
        }),
      },
    });

    const delivered: Array<{ kind: string; id?: string; payload?: unknown }> = [];
    socket.on('message', (raw) => {
      delivered.push(JSON.parse(raw.toString()));
    });

    const frameBytes = (env: object) => {
      const body = Buffer.from(JSON.stringify(env), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(body.length, 0);
      return Buffer.concat([len, body]);
    };

    try {
      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'hello',
        payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
      }));
      await vi.advanceTimersByTimeAsync(10);
      expect(connectAttempt).toBe(1);

      const survivingInvoke = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-survive-1',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: [] },
      };
      const disabledReply = {
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: 'req-read-disabled',
        dst: remote.deviceId,
        payload: {
          ok: false,
          error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] disabled' },
        },
      };
      const closedPush = {
        v: PROTOCOL_VERSION,
        kind: 'push',
        dst: remote.deviceId,
        payload: {
          channel: 'device-link:remote-terminal:event:v1',
          payload: { sessionId: 'term-1', generation: 'g1', event: { type: 'closed', reason: 'disabled' } },
        },
      };

      // Trigger fallback stream-reset with original delivery semantics preserved (resend undefined/false).
      initial.triggerReset([
        { bytes: frameBytes(disabledReply) },
        { bytes: frameBytes(survivingInvoke) },
        { bytes: frameBytes(closedPush) },
      ]);
      await vi.advanceTimersByTimeAsync(1);
      expect(connectAttempt).toBe(2);
      expect(rejectFirstRedial).not.toBeNull();

      // Send a brand-new invoke via normal route() WHILE the first redial is still in flight!
      // It must share the single recovery owner and NOT register a separate catch that wipes pending.
      const concurrentInvoke = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-new-during-redial',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: ['during-redial'] },
      };
      socket.send(JSON.stringify(concurrentInvoke));

      // Now first redial fails; neither survivingInvoke nor concurrentInvoke may be prematurely rejected!
      rejectFirstRedial!(new Error('TRANSIENT_DIAL_FAILED'));
      await vi.advanceTimersByTimeAsync(10);
      expect(delivered.some((m) => m.kind === 'relay-error' && m.id === 'req-survive-1')).toBe(false);
      expect(delivered.some((m) => m.kind === 'relay-error' && m.id === 'req-new-during-redial')).toBe(false);

      // Also enqueue a second new invoke during the backoff wait window (between dial #1 fail and dial #2).
      const backoffInvoke = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-during-backoff',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: ['during-backoff'] },
      };
      socket.send(JSON.stringify(backoffInvoke));

      if (mode === 'recover-on-second-dial') {
        // Advance past first backoff timer -> second redial succeeds and flushes ALL 5 frames cleanly!
        await vi.advanceTimersByTimeAsync(2_000);
        expect(connectAttempt).toBe(3);
        expect(recovered.sent.some((m) => m.kind === 'invoke-result' && m.id === 'req-read-disabled')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-survive-1')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-new-during-redial')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-during-backoff')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'push' && (m.payload as { channel?: string })?.channel === 'device-link:remote-terminal:event:v1')).toBe(true);
        expect(delivered.some((m) => m.kind === 'relay-error')).toBe(false);
      } else {
        // Advance past bounded backoff retries (3 failed redials) -> ALL non-resend invokes get explicit DEVICE_OFFLINE!
        await vi.advanceTimersByTimeAsync(10_000);
        expect(connectAttempt).toBeGreaterThanOrEqual(4);
        for (const reqId of ['req-survive-1', 'req-new-during-redial', 'req-during-backoff']) {
          expect(delivered).toContainEqual(
            expect.objectContaining({
              kind: 'relay-error',
              id: reqId,
              payload: expect.objectContaining({ code: 'DEVICE_OFFLINE' }),
            }),
          );
        }
      }
    } finally {
      socket.close();
      vi.useRealTimers();
    }
  },
);

/** 测试价值
 * - 生产入口与可观察结果：后台自动拨号（如 LAN 发现或目录自动拨号，调用方吞掉错误）在途期间，
 *   `route()` 收到新的 `invoke` 请求并入队；当该拨号失败（例如 `CONNECTION_CLOSED` / `closed-before-admission`）时，
 *   由 `dial()` 自身统一结算待发队列，立即向该请求回报 `DEVICE_OFFLINE`，不再遗留至超时。
 * - Bug 依据：PR #15381 评审（#6185725419 第 1 项）及三平台 `native-host` CI `closed-before-admission` 失败。
 * - 现有覆盖缺口：前一测试仅覆盖 `onStreamReset` 触发的恢复拨号，未覆盖普通 LAN/自动拨号期间入队并失败的路径。
 * - 最小失败输入：挂起首次自动拨号、期间经 `socket.send` 入队 1 条 `invoke`，随后拒绝该拨号并断言立刻收到 `DEVICE_OFFLINE`。
 * - tier：unit，真实 `AgentNetSocket` 路由与 `dial()` 状态机。
 */
it.each(['connect-rejects', 'closed-before-admission'] as const)(
  'fails pending requests enqueued during an in-flight LAN or auto dial with DEVICE_OFFLINE (%s)',
  async (mode) => {
  const local = generateIdentity(`a-host-lan-${mode}`);
  const remote = generateIdentity(`z-phone-lan-${mode}`);
  const { root, bootstrap } = createPrivateNetwork('LAN dial fail', local);
  const remoteView: DeviceView = {
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
    name: 'Phone',
    online: false,
    remoteControlEnabled: true,
    capabilities: [],
  };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [remoteView],
    delegations: [],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });

  let resolveAutoDial: ((channel: PeerChannel) => void) | null = null;
  let rejectAutoDial: ((err: Error) => void) | null = null;
  const socket = await AgentNetSocket.openWithBindings({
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
      createTransport: async () => ({
        id: 'local',
        dial: {},
        connect: async () => new Promise<PeerChannel>((resolve, reject) => {
          resolveAutoDial = resolve;
          rejectAutoDial = reject;
        }),
        close: async () => undefined,
      }),
    },
  });

  const delivered: Array<{ kind: string; id?: string; payload?: unknown }> = [];
  socket.on('message', (raw) => {
    delivered.push(JSON.parse(raw.toString()));
  });

  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));

    // Simulate LAN discovery starting a dial and swallowing its rejection (portableSocket.ts:282).
    void socket.dial(remote.deviceId).catch(() => undefined);
    await vi.waitFor(() => { expect(rejectAutoDial).not.toBeNull(); });

    // A normal request arrives while that LAN auto-dial is in flight.
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-during-lan-dial',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));

    if (mode === 'connect-rejects') {
      rejectAutoDial!(new Error('DIAL_FAILED'));
    } else {
      // Simulate closed-before-admission: connect() resolves with a channel that already closed,
      // causing adopt() to invoke onClose synchronously and throw CONNECTION_CLOSED.
      const deadChannel: PeerChannel = {
        remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
        bufferedAmount: 0,
        send() {},
        onData() {},
        onClose(handler) { handler(); },
        close() {},
      };
      resolveAutoDial!(deadChannel);
    }

    await vi.waitFor(() => {
      expect(delivered).toContainEqual(
        expect.objectContaining({
          kind: 'relay-error',
          id: 'req-during-lan-dial',
          payload: expect.objectContaining({ code: 'DEVICE_OFFLINE' }),
        }),
      );
    });
  } finally {
    socket.close();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：经真实 `DeviceLinkClient` -> `AgentNetSocket` 核验活动通道底层断连触发 `onStreamReset` 移交时的在线态与退避收敛：
 *   1) 未被替换的活动通道断连（先 `onStreamReset` 后 `onClose`）且恢复重拨失败时，向 `DeviceLinkClient` 严格发一次 `presence-changed { online: false }`，
 *      不会让上层长期停留在在线态，并在退避耗尽后对非重发请求回报 `DEVICE_OFFLINE`；
 *   2) 已有新替换通道在线时，旧排空通道触发 `onStreamReset` + `onClose` 仅把幸存帧写入新通道，绝不向 `DeviceLinkClient` 误发 `presence-changed { online: false }`。
 * - Bug 依据：PR #15381 第 18 轮评审（#6187510861 第 2 项），此前 `onStreamReset` 删除当前 `peer` 时漏发 `presence(deviceId, false)`，
 *   导致随后的 `onClose` 提前返回，重拨失败后 `DeviceLinkClient` 永远收不到离线事件。
 * - 现有覆盖缺口：既有 `onStreamReset` 单测仅检查 `relay-error` 与帧交付，未接入 `DeviceLinkClient` 验证 `presence-changed` 次数与替换通道隔离。
 * - 最小失败输入：1 个已上线对端，分别测试「活动通道断连+重拨全败」与「替换通道已接管后旧通道断连」两条分支。
 * - tier：unit，真实 `DeviceLinkClient` + 真实 `AgentNetSocket` + 假计时器。
 */
it.each(['active-drop-redial-fails', 'replaced-draining-drop'] as const)(
  'emits presence offline exactly once on active channel handoff disconnect and never when replaced (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const local = generateIdentity(`a-host-pres-${mode}`);
    const remote = generateIdentity(`z-phone-pres-${mode}`);
    const { root, bootstrap } = createPrivateNetwork(`Presence handoff ${mode}`, local);
    const remoteView: DeviceView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: remote,
        role: 'member',
      }),
      name: 'Phone',
      online: true,
      remoteControlEnabled: true,
      capabilities: [],
    };
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [remoteView],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });

    const frameBytes = (env: object) => {
      const body = Buffer.from(JSON.stringify(env), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(body.length, 0);
      return Buffer.concat([len, body]);
    };

    const makeChannel = () => {
      const events = new ChannelEvents();
      const sent: Array<{ kind: string; id?: string; payload?: unknown }> = [];
      let resetHandler: ((surviving: import('../types.js').PeerChannelResetItem[]) => void) | null = null;
      const channel: PeerChannel = {
        remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
        send(bytes) {
          sent.push(JSON.parse(Buffer.from(bytes).subarray(4).toString('utf8')));
        },
        onData(handler) { events.onData(handler); },
        onClose(handler) { events.onClose(handler); },
        onStreamReset(handler) { resetHandler = handler; },
        close() { /* draining until underlying close */ },
        path: () => 'relay',
      };
      return {
        channel,
        sent,
        deliver(env: object) { events.data(frameBytes(env)); },
        triggerUnderlyingDisconnectWithHandoff(surviving: import('../types.js').PeerChannelResetItem[]) {
          resetHandler?.(surviving);
          events.close();
        },
      };
    };

    const first = makeChannel();
    const replacement = makeChannel();
    let incomingHandler: ((ch: PeerChannel) => void) | null = null;
    let connectAttempt = 0;
    let socket!: AgentNetSocket;

    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://agent-net.local',
      getToken: async () => 'local-token',
      getHello: () => ({
        deviceId: local.deviceId,
        deviceName: 'Host',
        platform: 'test',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [],
      }),
      createWebSocket: async () => {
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
            createTransport: async (opts) => {
              incomingHandler = opts.onIncoming;
              return {
                id: 'local',
                dial: {},
                connect: async () => {
                  connectAttempt += 1;
                  if (connectAttempt === 1) return first.channel;
                  throw new Error('REDIAL_UNREACHABLE');
                },
                close: async () => undefined,
              };
            },
          },
        });
        return socket;
      },
    });

    const presenceEvents: Array<{ deviceId: string; online: boolean }> = [];
    client.onPresenceChanged((snap) => {
      if (snap.deviceId === remote.deviceId) {
        presenceEvents.push({ deviceId: snap.deviceId, online: snap.online });
      }
    });

    const rawDelivered: Array<{ kind: string; id?: string; payload?: unknown }> = [];
    try {
      client.start();
      await vi.advanceTimersByTimeAsync(20);
      expect(connectAttempt).toBe(1);
      socket.on('message', (raw) => {
        rawDelivered.push(JSON.parse(raw.toString()));
      });

      // Peer announces online on first channel -> DeviceLinkClient marks peer online.
      first.deliver({
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: {
          deviceId: remote.deviceId,
          deviceName: 'Phone',
          platform: 'ios',
          appVersion: '1.0.0',
          online: true,
          remoteControlEnabled: true,
          busy: false,
        },
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(presenceEvents.at(-1)).toEqual({ deviceId: remote.deviceId, online: true });

      const handedOffFrame = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-handoff-pres',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: [] },
      };

      if (mode === 'active-drop-redial-fails') {
        // Long-lived connection (>= 30s) drops with pending handoff frame and all redials fail.
        await vi.advanceTimersByTimeAsync(31_000);
        first.triggerUnderlyingDisconnectWithHandoff([{ bytes: frameBytes(handedOffFrame) }]);
        await vi.advanceTimersByTimeAsync(15_000);

        const offlineEvents = presenceEvents.filter((e) => !e.online);
        expect(offlineEvents).toHaveLength(1);
        expect(presenceEvents.at(-1)).toEqual({ deviceId: remote.deviceId, online: false });
        expect(connectAttempt).toBeGreaterThanOrEqual(4);
        expect(rawDelivered).toContainEqual(
          expect.objectContaining({
            kind: 'relay-error',
            id: 'req-handoff-pres',
            payload: expect.objectContaining({ code: 'DEVICE_OFFLINE' }),
          }),
        );
      } else {
        // Replacement channel takes over first (past REDIAL_TAKEOVER_MS = 10_000ms), then old channel drops with handoff.
        await vi.advanceTimersByTimeAsync(11_000);
        incomingHandler!(replacement.channel);
        await vi.advanceTimersByTimeAsync(10);

        first.triggerUnderlyingDisconnectWithHandoff([{ bytes: frameBytes(handedOffFrame) }]);
        await vi.advanceTimersByTimeAsync(50);

        // Must route handed-off frame directly to replacement channel and NEVER emit offline presence!
        expect(presenceEvents.filter((e) => !e.online)).toHaveLength(0);
        expect(replacement.sent).toContainEqual(
          expect.objectContaining({ kind: 'invoke', id: 'req-handoff-pres' }),
        );
      }
    } finally {
      client.stop();
      vi.useRealTimers();
    }
  },
);

/** 测试价值（弱网优化 PR-5：networkChanged 探测活跃中转、高 RTT/重试拨号放宽超时及中转连接诊断回调）
 * - 生产入口与可观察结果：`AgentNetSocket.openWithBindings`、`networkChanged()`、`replaceRelayConnection()` 与 `dial()`。
 *   验证：1) `networkChanged()` 在 `uplink` 仍挂载时主动调 `uplink.probeRelay()` 排查半开；
 *   2) `replaceRelayConnection()` 复位累积的 15s 退避至 500ms；
 *   3) 中转拨号在重试阶梯或中转 RTT >= 500ms 时逐级传入 `timeoutMs: 6000 / 10000`（正常首拨保持省略）；
 *   4) `onRelayConnectFailed` / `onRelayConnected` 准确上报脱敏错误码、尝试次数与下次退避时长。
 * - Bug／规则依据：2026-12-07 航班弱网中转连接失败全程无日志、高 RTT 拨号撞死 3s 超时且 `networkChanged()` 对假活 `uplink` 无操作。
 * - 现有覆盖缺口：原有 `networkChanged` 与 `dial` 用例未覆盖活跃 `uplink.probeRelay()`、高 RTT 拨号超时阶梯与连接诊断回调。
 * - 最小失败输入：1) 活跃 `uplink` 调 `networkChanged()`；2) 2 次中转建连超时后成功；3) `relayRoute().rttMs = 950` 下首拨与重试。
 * - tier：unit（纯假时钟）。
 */
it('probes active uplink on networkChanged, adapts relayed dial timeout on retries/high RTT, and reports relay connect lifecycle', async () => {
  vi.useFakeTimers();
  const local = generateIdentity('a-phone'), remote = generateIdentity('z-mac');
  const { root, bootstrap } = createPrivateNetwork('Weak net socket', local);
  const remoteCert = issueCertificate(root, {
    networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: remote, role: 'member',
  });
  const devices = [
    { certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] },
    { certificate: remoteCert, name: 'Mac', online: true, remoteControlEnabled: true, capabilities: [] },
  ];
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices,
    delegations: [],
    probeRelay: vi.fn(),
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let connectAttempt = 0;
  let activeUplink = makeUplink();
  const connectRelay = vi.fn(async () => {
    connectAttempt += 1;
    if (connectAttempt <= 2) throw new Error('AGENT_NET_HANDSHAKE_TIMEOUT');
    activeUplink = makeUplink();
    return activeUplink;
  });
  let relayRttMs: number | null = null;
  let recentUdpRttMs: number | null = null;
  const dialCalls: Array<{ relayId?: string; timeoutMs?: number }> = [];
  const connectPeer = vi.fn(async (entry: { dial: unknown }) => {
    dialCalls.push(entry.dial as { relayId?: string; timeoutMs?: number });
    throw new Error('handshake timed out');
  });
  const failedEvents: Array<{ reason: string; attempt: number; retryMs: number }> = [];
  const connectedAttempts: number[] = [];

  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: connectRelay,
    },
    userId: bootstrap.ownerCertificate.subject,
    cachedDirectory: devices,
    directoryExpiresAt: Date.now() + 60_000,
    onRelayConnectFailed: (reason, attempt, retryMs) => failedEvents.push({ reason, attempt, retryMs }),
    onRelayConnected: (attempt) => connectedAttempts.push(attempt),
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local',
        dial: {},
        connect: connectPeer,
        relayRoute: () => (relayRttMs === null ? { via: 'websocket', rttMs: null } : { via: 'udp', rttMs: relayRttMs }),
        relayUdpRttMs: () => recentUdpRttMs,
        close: async () => undefined,
      }),
    },
  });
  try {
    // Attempt 1 failed during openWithBindings with retryMs=500 -> attempt 2 fails at +500ms with retryMs=1000 -> attempt 3 succeeds at +1000ms.
    expect(failedEvents).toEqual([{ reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 1, retryMs: 500 }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(failedEvents).toEqual([
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 1, retryMs: 500 },
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 2, retryMs: 1_000 },
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connectedAttempts).toEqual([3]);

    // With an active uplink, networkChanged() proactively probes the relay WS to catch half-open sockets.
    socket.networkChanged();
    expect(activeUplink.probeRelay).toHaveBeenCalledOnce();

    // Relayed dial attempt 0 on normal RTT omits timeoutMs (3s transport default); redials widen to 6s then 10s.
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[0]).toEqual({ relayId: remote.deviceId });

    // High relay RTT (>= 500ms) immediately bumps even step 0 to 6s.
    relayRttMs = 950;
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[1]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

    relayRttMs = null;
    recentUdpRttMs = 950;
    expect(socket.relayRoute()).toEqual({ via: 'websocket', rttMs: null });
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[2]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

    // Advance hello so scheduleRedial tracks redial steps -> step 1 with high RTT widens to 10s cap.
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceId: local.deviceId, deviceName: 'Phone', platform: 'ios', appVersion: '1.0.0', remoteControlEnabled: false, busy: false,
    } }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dialCalls.slice(3).some((d) => d.timeoutMs === 10_000)).toBe(true);

    // replaceRelayConnection() resets stale backoff to 500ms when the replacement attempt fails.
    connectRelay.mockRejectedValueOnce(new Error('AGENT_NET_SOCKET_ERROR'));
    failedEvents.length = 0;
    socket.replaceRelayConnection();
    await vi.advanceTimersByTimeAsync(0);
    expect(failedEvents).toEqual([{ reason: 'AGENT_NET_SOCKET_ERROR', attempt: 1, retryMs: 500 }]);
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});
