import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { SendStream, type SendStreamResetItem } from '@cindy/agent-net-core/node';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import type { Delegation, DeviceView } from '@cindy/agent-net-protocol';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { DeviceLinkClient, LINK_OPEN_LOST, providerShareGuestPeer, SERVER_CAPABILITY_NOTIFY } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { delegatedPeerKey } from '../scopedRoutes.js';
import { SessionLanes } from '../session/lanes.js';
import type { PeerDialReport } from '../socketPorts.js';
import { AGENT_NET_SESSION_V2, ChannelEvents, type PeerChannel, type RosterEntry, type TransportOptions } from '../types.js';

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
      if (mode === 'closed-dial') {
        preferred.deliver({ ...request, id: 'closed-channel-open' });
        preferred.finish();
      }
      const preferredDial = sameDirection ? undefined : socket.dial(remote.deviceId);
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

it.each(['recovered', 'stuck', 'offline', 'fatal'])('recovers a lost peer after a network change: %s', async mode => {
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
  let fatal!: () => void;
  const close = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local,
      connect: async () => uplink },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async options => {
      fatal = options.onFatal!;
      return { id: 'local', dial: {}, connect, close: async () => undefined };
    } },
  });
  socket.on('close', close);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.pathTo('b-remote')).toBe('relay');
    if (mode === 'fatal') {
      fatal();
      fatal();
    } else {
      drops[0]();
      if (mode !== 'recovered') connect.mockImplementation(() => new Promise<PeerChannel>(() => {}));
      socket.networkChanged();
      socket.networkChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(connect).toHaveBeenCalledTimes(2);
      if (mode === 'offline') {
        device.online = false;
        uplink.emit('directory');
      }
      if (mode === 'recovered') expect(socket.pathTo('b-remote')).toBe('relay');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(close).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    if (mode === 'stuck' || mode === 'fatal') {
      expect(close).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledWith(1006, '');
    } else expect(close).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); socket.close(); }
});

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
        expect(connect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(500);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(connect.mock.calls.map(([entry]) => entry.id)).toEqual([keyOf(remote)]);
      expect(socket.pathTo('b-remote')).toBe('relay');
      uplink.devices = [device, { ...second, online: true }];
      uplink.emit('directory');
      await vi.advanceTimersByTimeAsync(700);
      expect(connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(600);
      expect(connect.mock.calls.map(([entry]) => entry.id)).toEqual([keyOf(remote), keyOf(later)]);
    } finally { vi.useRealTimers(); socket.close(); }
  });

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
      await vi.advanceTimersByTimeAsync(700);
      expect(connect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(connect).toHaveBeenCalledTimes(dialsIn ? 0 : 1);
      expect(socket.pathTo('b-remote')).toBe('relay');
    } finally { vi.useRealTimers(); socket.close(); }
  });

it.each([['listed first', true], ['listed last', false]] as const)(
  'keeps only the latest certificate of a transport key when the earlier one is %s', async (_name, staleFirst) => {
    const local = generateIdentity('a-local'), device = generateIdentity('m-renamed-device');
    const { root, bootstrap } = createPrivateNetwork('Duplicate transport key', local);
    const issued = Date.now();
    const view = (identity: Pick<typeof device, 'deviceId' | 'signingKey' | 'transportKey'>, now: number, online: boolean): DeviceView => ({
      certificate: issueCertificate(root, { networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity, role: 'member', now }),
      name: identity.deviceId, online, remoteControlEnabled: true, capabilities: [] });
    const stale = view({ ...device, deviceId: 'm-earlier-device-id' }, issued - 60_000, false), current = view(device, issued, true);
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
      expect([socket.knowsPeer('m-renamed-device'), socket.knowsPeer('m-earlier-device-id'), socket.knowsPeer('z-carries-the-local-key')]).toEqual([true, true, true]);
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));
      await vi.waitFor(() => expect(socket.pathTo('m-renamed-device')).toBe('relay'));
      expect(socket.pathTo('m-earlier-device-id')).toBeNull();
      expect(connect).toHaveBeenCalledOnce();
    } finally { socket.close(); }
  });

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
    await vi.waitFor(() => expect(socket.peerSnapshot('b-remote')).toMatchObject({ path: 'relay' }));
    const sent = (channel: { send: ReturnType<typeof vi.fn> }) =>
      channel.send.mock.calls.map(([bytes]) => JSON.parse(Buffer.from(bytes).subarray(4).toString()) as { kind: string; id?: string });
    const request = (kind: 'link-open' | 'invoke', id: string) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind, id,
      dst: 'b-remote', payload: kind === 'invoke' ? { channel: 'test:echo', args: [] } : {} }));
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
    const redial = redialAfter(1_000);
    expect(redial.close).not.toHaveBeenCalled();
    expect(first.close).toHaveBeenCalled();
    expect(requests(redial)).toEqual([]);
    expect(lostNotices()).toEqual(['lost-open']);
    request('link-open', 'lost-open');
    expect(requests(redial)).toEqual(['lost-open']);
    request('link-open', 'answered-open');
    redial.reply({ kind: 'link-accept', id: 'answered-open', payload: {} });
    redialAfter(10_000);
    expect(lostNotices()).toEqual(['lost-open']);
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
    const answered = client.openLink('b-remote', {}, 10_000);
    await vi.waitFor(() => expect(linkOpens(first)).toHaveLength(1));
    first.reply({ kind: 'link-accept', id: linkOpens(first)[0], payload: accept });
    await expect(answered).resolves.toMatchObject(accept);
    let settled: unknown;
    void client.openLink('b-remote', {}, 10_000).then(value => { settled = value; }, error => { settled = error; });
    await vi.waitFor(() => expect(linkOpens(first)).toHaveLength(2));
    const lostId = linkOpens(first)[1];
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
    second.drop();
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'queued-open', dst: 'b-remote', payload: {} }));
    const third = makeChannel();
    incoming(third.channel);
    expect(linkOpens(third)).toEqual(['queued-open']);
    expect(lostNotices).toEqual([lostId]);
    expect(linkOpens(second)).toEqual([lostId]);
  } finally { client.stop(); }
});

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
  const refreshLocalCandidates = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey, certificate: bootstrap.ownerCertificate, identity: local, connect },
    userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, createTransport: async () => ({ id: 'local', dial: {}, networkChanged, refreshLocalCandidates, close: async () => undefined,
      connect: async () => { throw new Error('No peer dial needed'); } }) },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    socket.networkChanged();
    expect(networkChanged).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500 + 1000 + 2000);
    expect(connect).toHaveBeenCalledTimes(4);
    socket.refreshLocalCandidates();
    expect(refreshLocalCandidates).toHaveBeenCalledOnce();
    expect(networkChanged).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(4);
    socket.networkChanged();
    expect(connect).toHaveBeenCalledTimes(5);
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
    for (const [index, delay] of [500, 1000, 2000].entries()) {
      uplinks[index].emit('close', 1006, undefined, 'INVALID_CONTROL');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connect).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(index + 2);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    uplinks[3].emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(5);
    expect(socket.relayConnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    socket.restartRelay();
    expect(uplinks[4].close).toHaveBeenCalledOnce();
    expect(socket.relayConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(6);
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
    expect(networkChanged).toHaveBeenNthCalledWith(1, undefined);
    socket.replaceRelayConnection();
    expect(connect).toHaveBeenCalledTimes(2);
    pending!(second);
    await vi.waitFor(() => expect(networkChanged).toHaveBeenCalledTimes(3));
    expect(networkChanged).toHaveBeenNthCalledWith(3, { resetWebRtcBackoff: false });
    expect(channelClose).not.toHaveBeenCalled();
    expect(socket.pathTo('b-remote')).toBe('relay');
  } finally { socket.close(); }
});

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
  const failDialRejectors: Array<(error: Error) => void> = [];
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
      return new Promise((_, reject) => { failDialRejectors.push(reject); });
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

    await vi.waitFor(() => expect(failDialRejectors).toHaveLength(1));
    failDialRejectors[0]!(new Error('NATIVE_CONNECT_TIMEOUT'));
    await Promise.resolve();
    expect(offlineEvents).toEqual(['d-offline']);

    await vi.waitFor(() => expect(failDialRejectors).toHaveLength(2), { timeout: 3_000 });
    expect(connect).toHaveBeenCalledWith({ id: keyOf(failPeer), dial: { relayId: 'e-fail', timeoutMs: 6_000 } });
    expect(socket.isRetryingPeer('e-fail')).toBe(true);
    failDialRejectors[1]!(new Error('NATIVE_CONNECT_TIMEOUT'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(offlineEvents).toEqual(['d-offline']);
    expect(socket.isRetryingPeer('e-fail')).toBe(true);

    uplink.devices = [makeView(livePeer, true), makeView(stalePeer, true), makeView(offlinePeer, false), makeView(failPeer, false)];
    uplink.emit('directory');
    await vi.waitFor(() => expect(offlineEvents).toContain('e-fail'));
    expect(offlineEvents.filter((id) => id === 'e-fail')).toHaveLength(1);
    expect(socket.isRetryingPeer('e-fail')).toBe(false);
  } finally {
    socket.close();
  }
});

it('refreshes transport after unexpected 1006, avoids renegotiation on 1012, and syncs discovery after UDP rebind', async () => {
  const local = generateIdentity('local');
  const { bootstrap } = createPrivateNetwork('Relay 1006 and rebind', local);
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [], delegations: [],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const first = makeUplink(), second = makeUplink(), third = makeUplink();
  const connect = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third).mockResolvedValueOnce(makeUplink());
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
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(networkChanged).toHaveBeenCalledTimes(1);
    expect(networkChanged).toHaveBeenCalledWith({ resetWebRtcBackoff: false });

    second.emit('close', 1006, undefined, 'INVALID_CONTROL');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(networkChanged).toHaveBeenCalledTimes(1);

    third.emit('close', 1012, 'network moved');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connect).toHaveBeenCalledTimes(4);
    expect(socket.relayConnected()).toBe(true);
    expect(networkChanged).toHaveBeenCalledTimes(1);

    emitPortChanged!(54321, 'udp-blackhole');
    expect(dial.udp.port).toBe(54321);
    expect(updatePort).toHaveBeenCalledWith(54321);
    expect(onUdpRebound).toHaveBeenCalledWith('udp-blackhole');
  } finally {
    vi.useRealTimers();
    socket.close();
  }
});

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
    socket.replaceRelayConnection();
    expect(socket.canConnectSession('h-mac')).toBe(true);
    const connecting = socket.connectSession('h-mac');
    await Promise.resolve();
    expect(dialOrder).toEqual([]);
    resolveSecondRelay(secondUplink);
    await expect(connecting).resolves.toBe(true);
    expect(dialOrder).toEqual(['dial:h-mac:relayAttempt=2']);
  } finally {
    socket.close();
  }
});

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
    { devices: [selfView, newExecView] },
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

    await socket.refreshDirectory();
    expect(socket.certificateFor('executor-new')?.signature).toBe(newExecCert.signature);
    expect(onDirectory).toHaveBeenCalledTimes(1);
    expect(onDirectory.mock.calls[0][0].map((v: DeviceView) => v.certificate.deviceId)).toContain('executor-new');
    expect(onDelegations).toHaveBeenCalledTimes(1);
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(updatedDelegation.signature);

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

    onIncoming!(second.channel);
    const outcomeA = await reqA;
    expect(outcomeA).toMatchObject({ ok: false, error: { code: 'SESSION_REPLACED' } });
    expect(sessionA.closedReason).toBe('SESSION_REPLACED');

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
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) {
      expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(delegation.signature);
    }
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(1);

    dateNowSpy.mockReturnValue(delegation.issuedAt - 30_001);
    expect(socket.scopedPeerTarget(guestPeer)).toBeNull();
    expect(verifyDelegationSpy).toHaveBeenCalledTimes(2);

    dateNowSpy.mockReturnValue(now + 10_000);
    expect(socket.scopedPeerTarget(guestPeer)?.delegation.signature).toBe(delegation.signature);
    dateNowSpy.mockReturnValue(delegation.expiresAt);
    expect(socket.scopedPeerTarget(guestPeer)).toBeNull();
  } finally {
    dateNowSpy.mockRestore();
    socket.close();
  }
});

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

  expect(stream.drain(fakeCore as unknown as Parameters<SendStream['drain']>[0], () => ioBuf, 100)).toBe(true);
  expect(Buffer.concat(submitted).toString('utf8')).toBe('PREFIX_12345');

  authorized = false;
  acceptLimit = 1024;
  expect(stream.drain(fakeCore as unknown as Parameters<SendStream['drain']>[0], () => ioBuf, 200)).toBe(false);

  expect(Buffer.concat(submitted).toString('utf8')).toBe('PREFIX_12345');
  expect(abandoned).toEqual([[7, 4]]);
  expect(endpointCalls).toEqual([]);
  expect(sendStreams.has(4)).toBe(false);
  expect(stream.pendingBytes).toBe(0);
  expect(revokedItems).toBeNull();

  stream.flushPartialRevoke();
  expect(revokedItems).not.toBeNull();
  expect(revokedItems!.map((item) => Buffer.from(item.bytes).toString('utf8'))).toEqual([
    'DISABLED_REPLACEMENT',
    'KEEP_WRITE_REPLY',
  ]);
});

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

      initial.triggerReset([
        { bytes: frameBytes(disabledReply) },
        { bytes: frameBytes(survivingInvoke) },
        { bytes: frameBytes(closedPush) },
      ]);
      await vi.advanceTimersByTimeAsync(1);
      expect(connectAttempt).toBe(2);
      expect(rejectFirstRedial).not.toBeNull();

      const concurrentInvoke = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-new-during-redial',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: ['during-redial'] },
      };
      socket.send(JSON.stringify(concurrentInvoke));

      rejectFirstRedial!(new Error('TRANSIENT_DIAL_FAILED'));
      await vi.advanceTimersByTimeAsync(10);
      expect(delivered.some((m) => m.kind === 'relay-error' && m.id === 'req-survive-1')).toBe(false);
      expect(delivered.some((m) => m.kind === 'relay-error' && m.id === 'req-new-during-redial')).toBe(false);

      const backoffInvoke = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-during-backoff',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: ['during-backoff'] },
      };
      socket.send(JSON.stringify(backoffInvoke));

      if (mode === 'recover-on-second-dial') {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(connectAttempt).toBe(3);
        expect(recovered.sent.some((m) => m.kind === 'invoke-result' && m.id === 'req-read-disabled')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-survive-1')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-new-during-redial')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'invoke' && m.id === 'req-during-backoff')).toBe(true);
        expect(recovered.sent.some((m) => m.kind === 'push' && (m.payload as { channel?: string })?.channel === 'device-link:remote-terminal:event:v1')).toBe(true);
        expect(delivered.some((m) => m.kind === 'relay-error')).toBe(false);
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(connectAttempt).toBeGreaterThanOrEqual(4);
        for (const reqId of ['req-survive-1', 'req-new-during-redial', 'req-during-backoff']) {
          expect(delivered).toContainEqual(
            expect.objectContaining({
              kind: 'relay-error',
              id: reqId,
              payload: expect.objectContaining({ code: 'PEER_UNREACHABLE' }),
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

    void socket.dial(remote.deviceId).catch(() => undefined);
    await vi.waitFor(() => { expect(rejectAutoDial).not.toBeNull(); });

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
        close() { },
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
            payload: expect.objectContaining({ code: 'PEER_UNREACHABLE' }),
          }),
        );
      } else {
        await vi.advanceTimersByTimeAsync(11_000);
        incomingHandler!(replacement.channel);
        await vi.advanceTimersByTimeAsync(10);

        first.triggerUnderlyingDisconnectWithHandoff([{ bytes: frameBytes(handedOffFrame) }]);
        await vi.advanceTimersByTimeAsync(50);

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
    expect(failedEvents).toEqual([{ reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 1, retryMs: 500 }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(failedEvents).toEqual([
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 1, retryMs: 500 },
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 2, retryMs: 1_000 },
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connectedAttempts).toEqual([3]);

    socket.networkChanged();
    expect(activeUplink.probeRelay).toHaveBeenCalledOnce();

    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[0]).toEqual({ relayId: remote.deviceId });

    relayRttMs = 950;
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[1]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

    relayRttMs = null;
    recentUdpRttMs = 950;
    expect(socket.relayRoute()).toEqual({ via: 'websocket', rttMs: null });
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[2]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceId: local.deviceId, deviceName: 'Phone', platform: 'ios', appVersion: '1.0.0', remoteControlEnabled: false, busy: false,
    } }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dialCalls.slice(3).some((d) => d.timeoutMs === 10_000)).toBe(true);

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

it('widens initial relay dial timeout after a slow WebSocket relay connect and tracks uplink relayRttMs', async () => {
  vi.useFakeTimers();
  const local = generateIdentity('slow-ws-local');
  const remote = generateIdentity('slow-ws-remote');
  const { root, bootstrap } = createPrivateNetwork('Slow WS relay dial', local);
  const remoteView: DeviceView = {
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
    name: 'Studio',
    online: true,
    remoteControlEnabled: true,
    capabilities: [],
  };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [remoteView],
    delegations: [],
    relayRttMs: null as number | null,
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  const dialCalls: Array<{ relayId?: string; timeoutMs?: number }> = [];
  const openPromise = AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: () => new Promise((resolve) => { setTimeout(() => resolve(uplink), 1_200); }),
    },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local',
        dial: {},
        connect: async (entry: RosterEntry) => {
          dialCalls.push(entry.dial as { relayId?: string; timeoutMs?: number });
          throw new Error('handshake timed out');
        },
        relayRoute: () => ({ via: 'websocket', rttMs: null }),
        close: async () => undefined,
      }),
    },
  });
  await vi.advanceTimersByTimeAsync(1_200);
  const socket = await openPromise;
  try {
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[0]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

    uplink.relayRttMs = 120;
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[1]).toEqual({ relayId: remote.deviceId });

    uplink.relayRttMs = 700;
    await expect(socket.dial(remote.deviceId)).rejects.toThrow('handshake timed out');
    expect(dialCalls[2]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});

it.each(['retry-succeeds', 'retry-fails'] as const)(
  'keeps a directory-online peer out of offline presence while its initial dials time out (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const local = generateIdentity(`m-phone-init-${mode}`);
    const remote = generateIdentity(`a-studio-init-${mode}`);
    const { root, bootstrap } = createPrivateNetwork(`Initial dial retry ${mode}`, local);
    const remoteView: DeviceView = {
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity: remote,
        role: 'member',
      }),
      name: 'Mac Studio',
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
    const dialCalls: Array<{ relayId?: string; timeoutMs?: number }> = [];
    const pendingConnects: Array<{ resolve: (ch: PeerChannel) => void; reject: (err: Error) => void }> = [];
    const sentFrames: Array<{ kind: string; id?: string }> = [];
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
          connect: (entry: RosterEntry) => {
            dialCalls.push(entry.dial as { relayId?: string; timeoutMs?: number });
            return new Promise<PeerChannel>((resolve, reject) => {
              pendingConnects.push({ resolve, reject });
            });
          },
          relayRoute: () => ({ via: 'websocket', rttMs: null }),
          close: async () => undefined,
        }),
      },
    });
    const delivered: Array<{ kind: string; id?: string; payload?: { deviceId?: string; online?: boolean; code?: string } }> = [];
    socket.on('message', (raw) => {
      delivered.push(JSON.parse(raw.toString()));
    });
    try {
      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'hello',
        payload: { deviceName: 'iPhone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false },
      }));
      expect(pendingConnects).toHaveLength(1);
      expect(dialCalls[0]).toEqual({ relayId: remote.deviceId });

      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-initial-1',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: [] },
      }));

      pendingConnects[0]!.reject(new Error('NATIVE_CONNECT_TIMEOUT'));
      await vi.advanceTimersByTimeAsync(0);

      expect(delivered.filter((m) => m.kind === 'presence-changed' && m.payload?.online === false)).toEqual([]);
      expect(delivered.filter((m) => m.kind === 'relay-error')).toEqual([]);

      socket.send(JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'req-initial-2',
        dst: remote.deviceId,
        payload: { channel: 'device-link:ping', args: [] },
      }));
      expect(pendingConnects).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_300);
      expect(pendingConnects).toHaveLength(2);
      expect(dialCalls[1]).toEqual({ relayId: remote.deviceId, timeoutMs: 6_000 });

      if (mode === 'retry-succeeds') {
        const channel: PeerChannel = {
          remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
          send(bytes) { sentFrames.push(JSON.parse(Buffer.from(bytes).subarray(4).toString('utf8'))); },
          onData() {},
          onClose() {},
          close() {},
          path: () => 'relay',
        };
        pendingConnects[1]!.resolve(channel);
        await vi.advanceTimersByTimeAsync(0);

        expect(sentFrames.filter((f) => f.kind === 'invoke').map((f) => f.id)).toEqual(['req-initial-1', 'req-initial-2']);
        expect(delivered.filter((m) => m.kind === 'presence-changed' && m.payload?.online === false)).toEqual([]);
        expect(delivered.filter((m) => m.kind === 'relay-error')).toEqual([]);
      } else {
        pendingConnects[1]!.reject(new Error('NATIVE_CONNECT_TIMEOUT'));
        await vi.advanceTimersByTimeAsync(0);

        expect(delivered.filter((m) => m.kind === 'presence-changed' && m.payload?.online === false)).toEqual([]);
        expect(delivered.filter((m) => m.kind === 'relay-error').map((m) => [m.id, m.payload?.code])).toEqual([
          ['req-initial-1', 'PEER_UNREACHABLE'],
          ['req-initial-2', 'PEER_UNREACHABLE'],
        ]);

        await vi.advanceTimersByTimeAsync(3_000);
        expect(pendingConnects.length).toBeGreaterThanOrEqual(3);
        pendingConnects[2]!.reject(new Error('NATIVE_CONNECT_TIMEOUT'));
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered.filter((m) => m.kind === 'presence-changed' && m.payload?.online === false)).toEqual([]);

        remoteView.online = false;
        uplink.emit('directory');
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered.filter((m) => m.kind === 'presence-changed' && m.payload?.online === false)).toHaveLength(1);
      }
    } finally {
      socket.close();
      vi.useRealTimers();
    }
  },
);

it('suppresses duplicate hello-ack frames when the relay uplink drops and reconnects with unchanged capabilities', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('ios-phone');
  const { bootstrap } = createPrivateNetwork('Hello ack dedup', local);
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [] as DeviceView[],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  const uplinks = [makeUplink(), makeUplink()];
  let connectIndex = 0;
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => uplinks[Math.min(connectIndex++, uplinks.length - 1)]!,
    },
    userId: bootstrap.ownerCertificate.subject,
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local',
        dial: {},
        connect: async () => { throw new Error('unused'); },
        relayRoute: () => ({ via: 'websocket', rttMs: null }),
        close: async () => undefined,
      }),
    },
  });
  const helloAcks: Array<{ capabilities?: string[] }> = [];
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as { kind: string; payload?: { capabilities?: string[] } };
    if (frame.kind === 'hello-ack') helloAcks.push(frame.payload ?? {});
  });
  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'iPhone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false },
    }));
    expect(helloAcks).toHaveLength(1);

    uplinks[0]!.emit('close');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(connectIndex).toBe(2);
    expect(helloAcks).toHaveLength(1);
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});

it('resetSessionsAfterSuspend disposes attached peer sessions and replaces the relay uplink', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('ios-phone');
  const remote = generateIdentity('mac-studio');
  const { root, bootstrap } = createPrivateNetwork('Suspend reset', local);
  const remoteView: DeviceView = {
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
    name: 'Mac Studio',
    online: true,
    remoteControlEnabled: true,
    capabilities: [],
  };
  let uplinkCloses = 0;
  let uplinkConnects = 0;
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [remoteView],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() { uplinkCloses += 1; },
  });
  let channelCloses = 0;
  const makeChannel = (): PeerChannel => {
    const events = new ChannelEvents();
    return {
      remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
      send() {},
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      close() { channelCloses += 1; events.close(); },
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
  };
  const pathChanges: Array<[string, 'direct' | 'relay' | null]> = [];
  const networkChanged = vi.fn();
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => { uplinkConnects += 1; return makeUplink(); },
    },
    userId: bootstrap.ownerCertificate.subject,
    onPathChanged: (id, path) => { pathChanges.push([id, path]); },
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local',
        dial: {},
        connect: async () => makeChannel(),
        networkChanged,
        relayRoute: () => ({ via: 'websocket', rttMs: null }),
        close: async () => undefined,
      }),
    },
  });
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: () => ({}),
  });
  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'iPhone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false },
    }));
    await vi.advanceTimersByTimeAsync(0);
    const session = socket.session(remote.deviceId);
    expect(session).not.toBeNull();
    expect(session!.closedReason).toBeNull();

    pathChanges.length = 0;
    socket.resetSessionsAfterSuspend();
    expect(networkChanged).toHaveBeenCalledWith({ resetWebRtcBackoff: false });
    expect(session!.closedReason).toBe('DEVICE_OFFLINE');
    expect(socket.session(remote.deviceId)).toBeNull();
    expect(channelCloses).toBe(1);
    expect(uplinkCloses).toBe(1);
    expect(pathChanges).toContainEqual([remote.deviceId, null]);

    await vi.advanceTimersByTimeAsync(50);
    expect(uplinkConnects).toBeGreaterThanOrEqual(2);

    networkChanged.mockClear();
    socket.resetSessionsAfterSuspend({ resetWebRtcBackoff: true });
    expect(networkChanged).toHaveBeenCalledWith({ resetWebRtcBackoff: true });
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});

it('clears tracked sentRequests on relay-error and evicts expired entries monotonically', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('local-sr');
  const remote = generateIdentity('remote-sr');
  const { root, bootstrap } = createPrivateNetwork('SentRequests cleanup', local);
  const remoteView: DeviceView = {
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
    name: 'Remote Mac',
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
  let onChannelData: ((bytes: Uint8Array) => void) | undefined;
  const socket = await AgentNetSocket.openWithBindings({
    userId: bootstrap.ownerCertificate.subject,
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => uplink,
    },
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'local-sr',
        dial: {},
        connect: async () => ({
          remoteId: Buffer.from(remote.transportKey, 'base64url').toString('hex'),
          send() {},
          onData(handler) { onChannelData = handler; },
          onClose() {},
          close() {},
          path: () => 'direct',
        }),
        relayRoute: () => ({ via: 'websocket', rttMs: null }),
        close: async () => undefined,
      }),
    },
  });
  const sentMap = (socket as unknown as { sentRequests: Map<string, Record<string, unknown>> }).sentRequests;
  const delivered: Array<{ kind: string; id?: string; payload?: { code?: string; dst?: string } }> = [];
  socket.on('message', (raw) => delivered.push(JSON.parse(raw.toString())));
  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Mac', platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    await vi.advanceTimersByTimeAsync(0);

    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-prune-old',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: ['x'.repeat(4_096)] },
    }));
    expect(sentMap.has('req-prune-old')).toBe(true);
    expect(sentMap.get('req-prune-old')).not.toHaveProperty('frame');

    await vi.advanceTimersByTimeAsync(16 * 60 * 1_000);
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-prune-fresh',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));
    expect(sentMap.has('req-prune-old')).toBe(false);
    expect(sentMap.has('req-prune-fresh')).toBe(true);

    const errBody = Buffer.from(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: 'req-prune-fresh',
      payload: { code: 'REMOTE_DISABLED', message: 'disabled' },
    }));
    const framed = Buffer.alloc(4 + errBody.length);
    framed.writeUInt32BE(errBody.length, 0);
    errBody.copy(framed, 4);
    onChannelData?.(new Uint8Array(framed));
    expect(sentMap.has('req-prune-fresh')).toBe(false);
    expect(delivered.some((m) => m.kind === 'relay-error' && m.id === 'req-prune-fresh' && m.payload?.dst === remote.deviceId)).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-order-1',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-order-2',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-order-3',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));

    await vi.advanceTimersByTimeAsync(14 * 60 * 1_000 - 2_000);
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-order-1',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: ['retransmit'] },
    }));

    await vi.advanceTimersByTimeAsync(2 * 60 * 1_000);
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'req-order-4',
      dst: remote.deviceId,
      payload: { channel: 'device-link:ping', args: [] },
    }));

    expect(sentMap.has('req-order-2')).toBe(false);
    expect(sentMap.has('req-order-3')).toBe(false);
    expect(sentMap.has('req-order-1')).toBe(true);
    expect(sentMap.has('req-order-4')).toBe(true);
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});

it.each([
  { status: 401, refusalCode: null, callbackMode: 'absent', expectedClose: 1006, expectedCallbackReason: null },
  { status: 403, refusalCode: null, callbackMode: 'false', expectedClose: 1006, expectedCallbackReason: 'AGENT_NET_UPGRADE_403' },
  { status: 4401, refusalCode: null, callbackMode: 'absent', expectedClose: 1006, expectedCallbackReason: null },
  { status: 4403, refusalCode: null, callbackMode: 'false', expectedClose: 1006, expectedCallbackReason: 'AGENT_NET_CLOSED_4403' },
  { status: 4410, refusalCode: null, callbackMode: 'absent', expectedClose: 4410, expectedCallbackReason: null },
  { status: 401, refusalCode: 'PROOF_INVALID', callbackMode: 'absent', expectedClose: 1006, expectedCallbackReason: null },
  { status: 403, refusalCode: 'PROOF_INVALID', callbackMode: 'absent', expectedClose: 1006, expectedCallbackReason: null },
  { status: 403, refusalCode: 'CERTIFICATE_INVALID', callbackMode: 'false', expectedClose: 1006, expectedCallbackReason: 'AGENT_NET_UPGRADE_403' },
  { status: 403, refusalCode: 'DEVICE_UNKNOWN', callbackMode: 'true', expectedClose: 1006, expectedCallbackReason: 'AGENT_NET_UPGRADE_403' },
  { status: 403, refusalCode: 'DEVICE_REVOKED', callbackMode: 'absent', expectedClose: 4410, expectedCallbackReason: null },
  { status: 403, refusalCode: 'DEVICE_REVOKED', callbackMode: 'false', expectedClose: 4410, expectedCallbackReason: 'AGENT_NET_CLOSED_4410' },
  { status: 403, refusalCode: 'DEVICE_REVOKED', callbackMode: 'true', expectedClose: 1006, expectedCallbackReason: 'AGENT_NET_CLOSED_4410' },
] as const)(
  'reserves close code 4410 for confirmed revocation ($status, directory=$refusalCode, callback=$callbackMode)',
  async ({ status, refusalCode, callbackMode, expectedClose, expectedCallbackReason }) => {
    vi.useFakeTimers();
    const local = generateIdentity('a-host');
    const { bootstrap } = createPrivateNetwork('Refusal close code', local);
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [],
      delegations: [],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });
    let connects = 0;
    const onIdentityRefused = callbackMode === 'absent'
      ? undefined
      : vi.fn((_reason: string) => callbackMode === 'true');
    const directory = vi.fn(async () => {
      if (refusalCode === null) return [];
      throw Object.assign(new Error(refusalCode), { code: refusalCode });
    });
    const reconnect = status === 401 || status === 403;
    const socket = await AgentNetSocket.openWithBindings({
      client: {
        base: 'https://relay.example.test',
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate,
        identity: local,
        connect: async () => {
          connects += 1;
          if (connects === 1) return uplink;
          throw new Error('AGENT_NET_UPGRADE_' + status);
        },
        directory,
      },
      userId: bootstrap.ownerCertificate.subject,
      verifyUpgradeRefusal: !reconnect || refusalCode !== null,
      ...(onIdentityRefused ? { onIdentityRefused } : {}),
      bindings: {
        verifyCertificate,
        createTransport: async () => ({
          id: 'local',
          dial: {},
          connect: async () => { throw new Error('unused'); },
          close: async () => undefined,
        }),
      },
    });
    const closed: number[] = [];
    socket.on('close', (code: number) => closed.push(code));
    try {
      uplink.emit('close', reconnect ? 1006 : status, '');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(closed).toEqual([expectedClose]);
      expect(directory).toHaveBeenCalledTimes(refusalCode === null ? 0 : 1);
      if (onIdentityRefused) {
        expect(onIdentityRefused).toHaveBeenCalledExactlyOnceWith(expectedCallbackReason);
      }
    } finally {
      socket.close();
      vi.useRealTimers();
    }
  },
);

it('stops reconnecting a guest socket on 4401/4403/4408 and expired delegations, forwarding grant metadata to onRelayClosed', async () => {
  vi.useFakeTimers();
  const host = generateIdentity('guest-test-host');
  const guest = generateIdentity('guest-test-device');
  const { bootstrap } = createPrivateNetwork('Guest auth close', host);
  const makeDelegation = (lifetimeMs: number) => createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'shared-task', resourceId: 'task-1', guest,
    scope: { memberId: 'member-1', guestSubject: 'guest-sub', memberVersion: 1 }, now: Date.now(), lifetimeMs,
  });
  const liveDelegation = makeDelegation(600_000);
  const expiredDelegation = makeDelegation(1_000);
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [], delegations: [liveDelegation],
    send() {}, presence() {}, onDatagram() {}, close: vi.fn(),
  });
  const makeBindings = () => ({
    verifyCertificate,
    createTransport: async () => ({
      id: 'guest-local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined,
    }),
  });
  try {
    for (const closeCode of [4401, 4403, 4408] as const) {
      const uplink = makeUplink();
      const connect = vi.fn(async () => uplink);
      const onRelayClosed = vi.fn();
      const socket = await AgentNetSocket.openWithBindings({
        client: {
          base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
          certificate: bootstrap.ownerCertificate, identity: guest, delegation: liveDelegation, connect,
        },
        userId: 'guest-sub',
        onRelayClosed,
        bindings: makeBindings(),
      });
      const closed: number[] = [];
      socket.on('close', (code: number) => closed.push(code));
      uplink.emit('close', closeCode, 'credential expired');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(closed).toEqual([1006]);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(onRelayClosed).toHaveBeenCalledWith(closeCode, 'credential expired', undefined, { id: liveDelegation.id, expiresAt: liveDelegation.expiresAt });
      socket.close();
    }

    const firstUplink = makeUplink();
    let reconnectCalls = 0;
    const reconnectRelayClosed = vi.fn();
    const reconnectSocket = await AgentNetSocket.openWithBindings({
      client: {
        base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, identity: guest, delegation: liveDelegation,
        connect: async () => {
          reconnectCalls += 1;
          if (reconnectCalls === 1) return firstUplink;
          throw new Error('AGENT_NET_UPGRADE_401');
        },
      },
      userId: 'guest-sub',
      onRelayClosed: reconnectRelayClosed,
      bindings: makeBindings(),
    });
    const reconnectClosed: number[] = [];
    reconnectSocket.on('close', (code: number) => reconnectClosed.push(code));
    firstUplink.emit('close', 1006, '');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reconnectCalls).toBe(2);
    expect(reconnectClosed).toEqual([1006]);
    expect(reconnectRelayClosed).toHaveBeenCalledWith(4401, undefined, 'AGENT_NET_UPGRADE_401', { id: liveDelegation.id, expiresAt: liveDelegation.expiresAt });
    reconnectSocket.close();

    vi.advanceTimersByTime(2_000);
    const expiredConnect = vi.fn(async () => makeUplink());
    const expiredDir = vi.fn(async () => []);
    await expect(AgentNetSocket.openWithBindings({
      client: {
        base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, identity: guest, delegation: expiredDelegation,
        connect: expiredConnect, directory: expiredDir,
      },
      userId: 'guest-sub',
      bindings: makeBindings(),
    })).rejects.toThrow('AGENT_NET_DELEGATION_EXPIRED');
    expect(expiredConnect).not.toHaveBeenCalled();

    const dirUplink = makeUplink();
    const dirSocket = await AgentNetSocket.openWithBindings({
      client: {
        base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
        certificate: bootstrap.ownerCertificate, identity: guest, delegation: makeDelegation(10_000),
        connect: async () => dirUplink, directory: expiredDir,
      },
      userId: 'guest-sub',
      bindings: makeBindings(),
    });
    const dirClosed: number[] = [];
    dirSocket.on('close', (code: number) => dirClosed.push(code));
    vi.advanceTimersByTime(15_000);
    dirSocket.refreshDirectory();
    await vi.advanceTimersByTimeAsync(0);
    expect(expiredDir).not.toHaveBeenCalled();
    expect(dirClosed).toEqual([1006]);
    dirSocket.close();
  } finally {
    vi.useRealTimers();
  }
});

it('rejects replaceClient with AGENT_NET_SOCKET_CLOSED when the socket closes concurrently during connectRelay', async () => {
  const host = generateIdentity('replace-host');
  const guest = generateIdentity('replace-guest');
  const { bootstrap } = createPrivateNetwork('Replace race', host);
  const firstGrant = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'shared-task', resourceId: 'task-r', guest,
    scope: { memberId: 'member-r', guestSubject: 'guest-sub', memberVersion: 1 }, lifetimeMs: 600_000,
  });
  const secondGrant = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'shared-task', resourceId: 'task-r', guest,
    scope: { memberId: 'member-r', guestSubject: 'guest-sub', memberVersion: 1 }, lifetimeMs: 900_000,
  });
  const makeUplink = () => Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const, devices: [], delegations: [firstGrant],
    send() {}, presence() {}, onDatagram() {}, close: vi.fn(),
  });
  const secondUplink = makeUplink();
  let resolveNext!: (uplink: ReturnType<typeof makeUplink>) => void;
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate, identity: guest, delegation: firstGrant,
      connect: async () => makeUplink(),
    },
    userId: 'guest-sub',
    bindings: {
      verifyCertificate,
      createTransport: async () => ({
        id: 'guest-local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined,
      }),
    },
  });
  const replacing = socket.replaceClient({
    base: 'https://relay.example.test', rootPublicKey: bootstrap.rootPublicKey,
    certificate: bootstrap.ownerCertificate, identity: guest, delegation: secondGrant,
    connect: () => new Promise(resolve => { resolveNext = resolve; }),
  });
  await Promise.resolve();
  socket.close();
  resolveNext(secondUplink);
  await expect(replacing).rejects.toThrow('AGENT_NET_SOCKET_CLOSED');
  expect(secondUplink.close).toHaveBeenCalled();
});

it('settles delegated and rotated-key sessions immediately on directory updates even when channel.close delays onClose', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const host = generateIdentity('deleg-host-863');
  const guest = generateIdentity('deleg-guest-863');
  const { root, bootstrap } = createPrivateNetwork('Revoke and rotate sessions', host);
  const delegation = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'shared-task',
    resourceId: 'task-863',
    guest,
    scope: { memberId: 'member-863', guestSubject: 'guest-sub-863', memberVersion: 1 },
    lifetimeMs: 600_000,
  });
  const delegatedKey = delegatedPeerKey(delegation, 'host', host.deviceId)!;
  expect(delegatedKey).not.toBe(host.deviceId);
  const hostKeyHex = Buffer.from(host.transportKey, 'base64url').toString('hex');

  const makeDelayedChannel = (remoteId: string) => {
    const events = new ChannelEvents();
    const close = vi.fn();
    const channel: PeerChannel = {
      remoteId,
      send() {},
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return { channel, close, triggerClose: () => events.close() };
  };

  const hostView: DeviceView = {
    certificate: bootstrap.ownerCertificate,
    name: 'Host',
    online: false,
    remoteControlEnabled: true,
    capabilities: [],
  };
  const delegatedChannel = makeDelayedChannel(hostKeyHex);
  const guestUplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [hostView],
    delegations: [delegation] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let guestOnIncoming!: (ch: PeerChannel) => void;
  const guestSocket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: guest,
      delegation,
      connect: async () => guestUplink,
    },
    userId: 'guest-sub-863',
    bindings: {
      verifyCertificate,
      verifyDelegation,
      createTransport: async (opts) => {
        guestOnIncoming = opts.onIncoming;
        return { id: 'guest-local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
      },
    },
  });
  const guestBroken: string[] = [];
  guestSocket.useSessions({
    laneFor: () => 'normal',
    handlers: () => ({ onBroken: (code) => { guestBroken.push(code); } }),
  });

  const remoteOld = generateIdentity('remote-rotate-863');
  const remoteNew = generateIdentity('remote-rotate-863');
  const memberView = (identity: typeof remoteOld): DeviceView => ({
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity,
      role: 'member',
    }),
    name: 'Remote',
    online: false,
    remoteControlEnabled: true,
    capabilities: [],
  });
  const oldChannel = makeDelayedChannel(Buffer.from(remoteOld.transportKey, 'base64url').toString('hex'));
  const newChannel = makeDelayedChannel(Buffer.from(remoteNew.transportKey, 'base64url').toString('hex'));
  const hostDelegChannel = makeDelayedChannel(Buffer.from(guest.transportKey, 'base64url').toString('hex'));
  const hostDelegKey = delegatedPeerKey(delegation, 'guest', guest.deviceId)!;
  expect(hostDelegKey).not.toBe('guest:' + delegation.id);
  const hostUplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [memberView(remoteOld)],
    delegations: [delegation] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let hostOnIncoming!: (ch: PeerChannel) => void;
  const hostSocket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: host,
      connect: async () => hostUplink,
    },
    userId: bootstrap.ownerCertificate.subject,
    scoped: true,
    bindings: {
      verifyCertificate,
      verifyDelegation,
      createTransport: async (opts) => {
        hostOnIncoming = opts.onIncoming;
        return { id: 'host-local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
      },
    },
  });
  const hostBroken = new Map<string, string[]>();
  hostSocket.useSessions({
    laneFor: () => 'normal',
    handlers: (key) => ({
      onBroken: (code) => {
        hostBroken.set(key, [...(hostBroken.get(key) ?? []), code]);
      },
    }),
  });

  try {
    guestOnIncoming(delegatedChannel.channel);
    const delegatedSession = guestSocket.session(delegatedKey);
    expect(delegatedSession).not.toBeNull();
    expect(guestSocket.session(host.deviceId)).toBeNull();
    const delegatedReq = delegatedSession!.request('test:delegated', [], { timeoutMs: 60_000 });

    hostOnIncoming(oldChannel.channel);
    hostOnIncoming(hostDelegChannel.channel);
    const normalSession = hostSocket.session(remoteOld.deviceId);
    const hostDelegSession = hostSocket.session(hostDelegKey);
    expect(normalSession).not.toBeNull();
    expect(hostDelegSession).not.toBeNull();
    const normalReq = normalSession!.request('test:normal', [], { timeoutMs: 60_000 });

    guestUplink.delegations = [];
    guestUplink.emit('directory');
    expect(guestSocket.session(delegatedKey)).toBeNull();
    expect(delegatedSession!.closedReason).toBe('UNAUTHORIZED');
    expect(delegatedChannel.close).toHaveBeenCalledTimes(1);
    expect(delegatedChannel.close).toHaveBeenCalledWith({ drain: false });
    await expect(delegatedReq).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });

    hostUplink.devices = [memberView(remoteNew)];
    hostUplink.delegations = [];
    hostUplink.emit('directory');
    expect(hostSocket.session(remoteOld.deviceId)).toBeNull();
    expect(hostSocket.session(hostDelegKey)).toBeNull();
    expect(normalSession!.closedReason).toBe('DEVICE_OFFLINE');
    expect(hostDelegSession!.closedReason).toBe('UNAUTHORIZED');
    expect(oldChannel.close).toHaveBeenCalledTimes(1);
    expect(oldChannel.close).toHaveBeenCalledWith({ drain: false });
    expect(hostDelegChannel.close).toHaveBeenCalledTimes(1);
    expect(hostDelegChannel.close).toHaveBeenCalledWith({ drain: false });
    await expect(normalReq).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });

    hostOnIncoming(newChannel.channel);
    const reconnectedSession = hostSocket.session(remoteNew.deviceId);
    expect(reconnectedSession).not.toBeNull();
    expect(reconnectedSession).not.toBe(normalSession);
    expect(reconnectedSession!.closedReason).toBeNull();

    delegatedChannel.triggerClose();
    oldChannel.triggerClose();
    hostDelegChannel.triggerClose();
    expect(guestBroken).toHaveLength(1);
    expect(hostBroken.get(remoteOld.deviceId)).toHaveLength(1);
    expect(hostBroken.get(hostDelegKey)).toHaveLength(1);
    expect(hostSocket.session(remoteNew.deviceId)).toBe(reconnectedSession);
    expect(reconnectedSession!.closedReason).toBeNull();
  } finally {
    guestSocket.close();
    hostSocket.close();
    vi.useRealTimers();
  }
});

it.each(['throw', 'reenter'] as const)(
  'removes both revoked peers and closes channels with drain:false once even when the first onBroken %s',
  async (mode) => {
    const local = generateIdentity('local-revoke-863');
    const peerA = generateIdentity('peer-a-863');
    const peerB = generateIdentity('peer-b-863');
    const { root, bootstrap } = createPrivateNetwork('Dual revoke isolation', local);
    const memberView = (identity: typeof peerA): DeviceView => ({
      certificate: issueCertificate(root, {
        networkId: bootstrap.networkId,
        subject: bootstrap.ownerCertificate.subject,
        identity,
        role: 'member',
      }),
      name: identity.deviceId,
      online: false,
      remoteControlEnabled: true,
      capabilities: [],
    });
    const makeDelayedChannel = (identity: typeof peerA) => {
      const events = new ChannelEvents();
      const closeArgs: unknown[] = [];
      const close = vi.fn((options?: { drain?: boolean }) => {
        closeArgs.push(options);
      });
      const channel: PeerChannel = {
        remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'),
        send() {},
        onData(handler) { events.onData(handler); },
        onClose(handler) { events.onClose(handler); },
        close,
        path: () => 'relay',
        declareSessions() {},
        onSessionCapable(handler) { handler(); },
        sessionFeatures: () => ['presence-v1'],
        sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
      };
      return { channel, close, closeArgs, triggerClose: () => events.close() };
    };
    const channelA = makeDelayedChannel(peerA);
    const channelB = makeDelayedChannel(peerB);
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [memberView(peerA), memberView(peerB)],
      delegations: [] as Delegation[],
      send() {},
      presence() {},
      onDatagram() {},
      close() {},
    });
    let onIncoming!: (ch: PeerChannel) => void;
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
          return { id: 'local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
        },
      },
    });
    const brokenCalls: Array<[string, string]> = [];
    let observedInFirstBroken: {
      pathA: 'direct' | 'relay' | null;
      pathB: 'direct' | 'relay' | null;
      closesA: unknown[];
      closesB: unknown[];
    } | null = null;
    socket.useSessions({
      laneFor: () => 'normal',
      handlers: (key) => ({
        onBroken: (code) => {
          brokenCalls.push([key, code]);
          if (key === peerA.deviceId) {
            observedInFirstBroken = {
              pathA: socket.pathTo(peerA.deviceId),
              pathB: socket.pathTo(peerB.deviceId),
              closesA: [...channelA.closeArgs],
              closesB: [...channelB.closeArgs],
            };
            if (mode === 'throw') throw new Error('onBroken-failure');
            socket.restrictPeers({ allowed: null, refused: [peerA.deviceId, peerB.deviceId] });
            uplink.emit('directory');
          }
        },
      }),
    });

    try {
      onIncoming(channelA.channel);
      onIncoming(channelB.channel);
      const sessionA = socket.session(peerA.deviceId)!;
      const sessionB = socket.session(peerB.deviceId)!;
      const reqA = sessionA.request('test:a', [], { timeoutMs: 60_000 });
      const reqB = sessionB.request('test:b', [], { timeoutMs: 60_000 });

      uplink.devices = [];
      uplink.emit('directory');

      expect(observedInFirstBroken).toEqual({
        pathA: null,
        pathB: null,
        closesA: [{ drain: false }],
        closesB: [{ drain: false }],
      });
      expect(channelA.closeArgs).toEqual([{ drain: false }]);
      expect(channelB.closeArgs).toEqual([{ drain: false }]);
      expect(socket.session(peerA.deviceId)).toBeNull();
      expect(socket.session(peerB.deviceId)).toBeNull();
      expect(sessionA.closedReason).toBe('UNAUTHORIZED');
      expect(sessionB.closedReason).toBe('UNAUTHORIZED');
      await expect(reqA).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
      await expect(reqB).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
      expect(brokenCalls).toEqual([
        [peerA.deviceId, 'UNAUTHORIZED'],
        [peerB.deviceId, 'UNAUTHORIZED'],
      ]);

      channelA.triggerClose();
      channelB.triggerClose();
      expect(brokenCalls).toHaveLength(2);
      expect(channelA.closeArgs).toEqual([{ drain: false }]);
      expect(channelB.closeArgs).toEqual([{ drain: false }]);
    } finally {
      socket.close();
    }
  },
);

it('marks closed before abandoning long dials and settles both delayed and sync-close sessions on socket.close', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const local = generateIdentity('z-local-close-863');
  const peerLong = generateIdentity('a-long-863');
  const peerDelayed = generateIdentity('b-delayed-863');
  const peerSync = generateIdentity('c-sync-863');
  const { root, bootstrap } = createPrivateNetwork('Close settles sessions and dials', local);
  const memberView = (identity: typeof peerLong, online: boolean): DeviceView => ({
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity,
      role: 'member',
    }),
    name: identity.deviceId,
    online,
    remoteControlEnabled: true,
    capabilities: [],
  });
  const longKeyHex = Buffer.from(peerLong.transportKey, 'base64url').toString('hex');
  const makeChannel = (identity: typeof peerLong, syncClose: boolean) => {
    const events = new ChannelEvents();
    const close = vi.fn(() => {
      if (syncClose) events.close();
    });
    const channel: PeerChannel = {
      remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'),
      send() {},
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return { channel, close, triggerClose: () => events.close() };
  };
  const delayedCh = makeChannel(peerDelayed, false);
  const syncCh = makeChannel(peerSync, true);
  const lateCh = makeChannel(peerLong, false);

  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [memberView(peerLong, true), memberView(peerDelayed, true), memberView(peerSync, true)],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let onIncoming!: (ch: PeerChannel) => void;
  let resolveLongConnect!: (ch: PeerChannel) => void;
  const connectCalls: string[] = [];
  const dialReports: Array<[string, PeerDialReport]> = [];
  const socket = await AgentNetSocket.openWithBindings({
    client: {
      base: 'https://relay.example.test',
      rootPublicKey: bootstrap.rootPublicKey,
      certificate: bootstrap.ownerCertificate,
      identity: local,
      connect: async () => uplink,
    },
    userId: bootstrap.ownerCertificate.subject,
    onPeerDial: (deviceId, report) => { dialReports.push([deviceId, report]); },
    bindings: {
      verifyCertificate,
      createTransport: async (opts) => {
        onIncoming = opts.onIncoming;
        return {
          id: 'local',
          dial: {},
          relayRoute: () => ({ via: 'websocket', rttMs: 4_000 }),
          connect: (entry: RosterEntry) => {
            connectCalls.push(entry.id);
            if (entry.id === longKeyHex) {
              return new Promise<PeerChannel>((resolve) => {
                resolveLongConnect = resolve;
              });
            }
            return Promise.reject(new Error('unexpected dial'));
          },
          close: async () => undefined,
        };
      },
    },
  });
  const brokenCounts = new Map<string, number>();
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: (key) => ({
      onBroken: () => {
        brokenCounts.set(key, (brokenCounts.get(key) ?? 0) + 1);
      },
    }),
  });
  const closeCodes: number[] = [];
  socket.on('close', (code: number) => closeCodes.push(code));

  try {
    onIncoming(delayedCh.channel);
    onIncoming(syncCh.channel);
    const sessionDelayed = socket.session(peerDelayed.deviceId)!;
    const sessionSync = socket.session(peerSync.deviceId)!;
    const reqDelayed = sessionDelayed.request('test:delayed', [], { timeoutMs: 60_000 });
    const reqSync = sessionSync.request('test:sync', [], { timeoutMs: 60_000 });

    let longDialOutcome: string | null = null;
    const longDial = socket.dial(peerLong.deviceId).then(
      () => { longDialOutcome = 'resolved'; },
      (error: unknown) => { longDialOutcome = error instanceof Error ? error.message : String(error); },
    );
    expect(connectCalls).toEqual([longKeyHex]);

    socket.close(1000);
    expect(socket.session(peerDelayed.deviceId)).toBeNull();
    expect(socket.session(peerSync.deviceId)).toBeNull();
    expect(sessionDelayed.closedReason).toBe('DEVICE_OFFLINE');
    expect(sessionSync.closedReason).toBe('DEVICE_OFFLINE');
    await expect(reqDelayed).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
    await expect(reqSync).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });

    await longDial;
    expect(longDialOutcome).toBe('RELAY_REPLACED');
    expect(dialReports).toEqual([]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectCalls).toEqual([longKeyHex]);
    expect(closeCodes).toEqual([1000]);

    resolveLongConnect(lateCh.channel);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateCh.close).toHaveBeenCalledTimes(1);

    delayedCh.triggerClose();
    expect(brokenCounts.get(peerDelayed.deviceId)).toBe(1);
    expect(brokenCounts.get(peerSync.deviceId)).toBe(1);
  } finally {
    socket.close();
    vi.useRealTimers();
  }
});

it('attaches fresh sessions for both peers and suppresses stale offline presence when A.onBroken restores authorization and reconnects A and B', async () => {
  const local = generateIdentity('local-reconn-863');
  const peerA = generateIdentity('peer-a-reconn-863');
  const peerB = generateIdentity('peer-b-reconn-863');
  const { root, bootstrap } = createPrivateNetwork('Dual revoke reconnect', local);
  const memberView = (identity: typeof peerA): DeviceView => ({
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity,
      role: 'member',
    }),
    name: identity.deviceId,
    online: false,
    remoteControlEnabled: true,
    capabilities: [],
  });
  const makeDelayedChannel = (identity: typeof peerA) => {
    const events = new ChannelEvents();
    const closeArgs: unknown[] = [];
    const close = vi.fn((options?: { drain?: boolean }) => {
      closeArgs.push(options);
    });
    const channel: PeerChannel = {
      remoteId: Buffer.from(identity.transportKey, 'base64url').toString('hex'),
      send() {},
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return { channel, close, closeArgs, triggerClose: () => events.close() };
  };
  const oldA = makeDelayedChannel(peerA);
  const oldB = makeDelayedChannel(peerB);
  const newA = makeDelayedChannel(peerA);
  const newB = makeDelayedChannel(peerB);
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [memberView(peerA), memberView(peerB)],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  let onIncoming!: (ch: PeerChannel) => void;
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
        return { id: 'local', dial: {}, connect: async () => { throw new Error('unused'); }, close: async () => undefined };
      },
    },
  });
  const offlinePresence: string[] = [];
  socket.on('message', (raw: { toString(): string }) => {
    const frame = JSON.parse(raw.toString()) as { kind?: string; payload?: { deviceId?: string; online?: boolean } };
    if (frame.kind === 'presence-changed' && frame.payload?.online === false && frame.payload.deviceId) {
      offlinePresence.push(frame.payload.deviceId);
    }
  });
  const brokenCalls: Array<[string, string]> = [];
  let reconnected = false;
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: (key) => ({
      onBroken: (code) => {
        brokenCalls.push([key, code]);
        if (key === peerA.deviceId && !reconnected) {
          reconnected = true;
          uplink.devices = [memberView(peerA), memberView(peerB)];
          uplink.emit('directory');
          onIncoming(newA.channel);
          onIncoming(newB.channel);
          offlinePresence.length = 0;
        }
      },
    }),
  });

  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    onIncoming(oldA.channel);
    onIncoming(oldB.channel);
    const oldSessionA = socket.session(peerA.deviceId)!;
    const oldSessionB = socket.session(peerB.deviceId)!;
    const reqA = oldSessionA.request('test:old-a', [], { timeoutMs: 60_000 });
    const reqB = oldSessionB.request('test:old-b', [], { timeoutMs: 60_000 });
    offlinePresence.length = 0;

    uplink.devices = [];
    uplink.emit('directory');

    await expect(reqA).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
    await expect(reqB).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
    expect(oldSessionA.closedReason).toBe('UNAUTHORIZED');
    expect(oldSessionB.closedReason).toBe('UNAUTHORIZED');
    expect(oldA.closeArgs).toEqual([{ drain: false }]);
    expect(oldB.closeArgs).toEqual([{ drain: false }]);
    expect(brokenCalls).toEqual([
      [peerA.deviceId, 'UNAUTHORIZED'],
      [peerB.deviceId, 'UNAUTHORIZED'],
    ]);
    expect(socket.pathTo(peerA.deviceId)).toBe('relay');
    expect(socket.pathTo(peerB.deviceId)).toBe('relay');
    const freshA = socket.session(peerA.deviceId);
    const freshB = socket.session(peerB.deviceId);
    expect(freshA).not.toBeNull();
    expect(freshB).not.toBeNull();
    expect(freshA).not.toBe(oldSessionA);
    expect(freshB).not.toBe(oldSessionB);
    expect(freshA!.closedReason).toBeNull();
    expect(freshB!.closedReason).toBeNull();
    expect(offlinePresence).toEqual([]);

    oldA.triggerClose();
    oldA.triggerClose();
    oldB.triggerClose();
    oldB.triggerClose();
    expect(socket.session(peerA.deviceId)).toBe(freshA);
    expect(socket.session(peerB.deviceId)).toBe(freshB);
    expect(freshA!.closedReason).toBeNull();
    expect(freshB!.closedReason).toBeNull();
    expect(brokenCalls).toHaveLength(2);
    expect(offlinePresence).toEqual([]);
  } finally {
    socket.close();
  }
});

it('attaches the replacement session immediately and settles the old session with SESSION_REPLACED when old channel.close delays onClose', async () => {
  const local = generateIdentity('b-local-replace-863');
  const remote = generateIdentity('a-remote-replace-863');
  const { root, bootstrap } = createPrivateNetwork('Delayed replacement close', local);
  const remoteKey = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const device: DeviceView = {
    name: 'Remote',
    online: true,
    remoteControlEnabled: true,
    capabilities: [],
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
  };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [device],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  const makeDelayedChannel = () => {
    const events = new ChannelEvents();
    const close = vi.fn();
    const channel: PeerChannel = {
      remoteId: remoteKey,
      send() {},
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return { channel, close, triggerClose: () => events.close() };
  };
  const first = makeDelayedChannel();
  const second = makeDelayedChannel();
  let onIncoming!: (ch: PeerChannel) => void;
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
        return { id: 'local', dial: {}, connect: async () => first.channel, close: async () => undefined };
      },
    },
  });
  const brokenCodes: string[] = [];
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: () => ({
      onBroken: (code) => { brokenCodes.push(code); },
    }),
  });

  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    await vi.waitFor(() => expect(socket.session(remote.deviceId)).toBeTruthy());
    const sessionA = socket.session(remote.deviceId)!;
    const reqA = sessionA.request('test:replace-delayed', [], { timeoutMs: 5_000 });

    onIncoming(second.channel);
    await expect(reqA).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_REPLACED' } });
    expect(sessionA.closedReason).toBe('SESSION_REPLACED');
    expect(first.close).toHaveBeenCalledTimes(1);
    const sessionB = socket.session(remote.deviceId);
    expect(sessionB).not.toBeNull();
    expect(sessionB).not.toBe(sessionA);
    expect(sessionB!.closedReason).toBeNull();
    expect(brokenCodes).toEqual(['SESSION_REPLACED']);

    first.triggerClose();
    first.triggerClose();
    expect(socket.session(remote.deviceId)).toBe(sessionB);
    expect(sessionB!.closedReason).toBeNull();
    expect(brokenCodes).toEqual(['SESSION_REPLACED']);
  } finally {
    socket.close();
  }
});

it('unbinds and settles the old session on onStreamReset so a redialed channel attaches immediately and survives delayed old onClose while preserving frame recovery', async () => {
  const local = generateIdentity('z-local-reset-863');
  const remote = generateIdentity('a-remote-reset-863');
  const { root, bootstrap } = createPrivateNetwork('Stream reset session handoff', local);
  const remoteKey = Buffer.from(remote.transportKey, 'base64url').toString('hex');
  const device: DeviceView = {
    name: 'Remote',
    online: true,
    remoteControlEnabled: true,
    capabilities: [],
    certificate: issueCertificate(root, {
      networkId: bootstrap.networkId,
      subject: bootstrap.ownerCertificate.subject,
      identity: remote,
      role: 'member',
    }),
  };
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [device],
    delegations: [] as Delegation[],
    send() {},
    presence() {},
    onDatagram() {},
    close() {},
  });
  const makeChannel = () => {
    const events = new ChannelEvents();
    let streamResetCb: ((surviving: SendStreamResetItem[]) => void) | undefined;
    const sent: Array<{ kind: string; id?: string }> = [];
    const close = vi.fn();
    const channel: PeerChannel = {
      remoteId: remoteKey,
      send(bytes) {
        sent.push(JSON.parse(Buffer.from(bytes).subarray(4).toString('utf8')));
      },
      onData(handler) { events.onData(handler); },
      onClose(handler) { events.onClose(handler); },
      onStreamReset(handler) { streamResetCb = handler; },
      close,
      path: () => 'relay',
      declareSessions() {},
      onSessionCapable(handler) { handler(); },
      sessionFeatures: () => ['presence-v1'],
      sessionWire: () => ({ bufferedAmount: 0, write() {}, onData() {} }),
    };
    return {
      channel,
      sent,
      close,
      triggerClose: () => events.close(),
      triggerStreamReset: (items: SendStreamResetItem[]) => streamResetCb?.(items),
    };
  };
  const oldCh = makeChannel();
  const newCh = makeChannel();
  let onIncoming!: (ch: PeerChannel) => void;
  let connectCount = 0;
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
          connect: async () => {
            connectCount += 1;
            return newCh.channel;
          },
          close: async () => undefined,
        };
      },
    },
  });
  const offlinePresence: string[] = [];
  socket.on('message', (raw: { toString(): string }) => {
    const frame = JSON.parse(raw.toString()) as { kind?: string; payload?: { deviceId?: string; online?: boolean } };
    if (frame.kind === 'presence-changed' && frame.payload?.online === false && frame.payload.deviceId) {
      offlinePresence.push(frame.payload.deviceId);
    }
  });
  const brokenCodes: string[] = [];
  socket.useSessions({
    laneFor: () => 'normal',
    handlers: () => ({
      onBroken: (code) => { brokenCodes.push(code); },
    }),
  });

  try {
    socket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      payload: { deviceName: 'Local', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false },
    }));
    onIncoming(oldCh.channel);
    const oldSession = socket.session(remote.deviceId)!;
    const reqOld = oldSession.request('test:stream-reset', [], { timeoutMs: 5_000 });
    offlinePresence.length = 0;

    const recoveredBody = Buffer.from(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'recovered-invoke-863',
      dst: remote.deviceId,
      payload: { channel: 'test:recovered', args: [] },
    }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(recoveredBody.length);
    const framed = Buffer.concat([header, recoveredBody]);

    oldCh.triggerStreamReset([{ bytes: framed, resend: false, handoffOnClose: false }]);
    await expect(reqOld).resolves.toMatchObject({ ok: false, error: { code: 'DEVICE_OFFLINE' } });
    expect(oldSession.closedReason).toBe('DEVICE_OFFLINE');
    expect(brokenCodes).toEqual(['DEVICE_OFFLINE']);

    await vi.waitFor(() => {
      const fresh = socket.session(remote.deviceId);
      expect(fresh).not.toBeNull();
      expect(fresh).not.toBe(oldSession);
    });
    const newSession = socket.session(remote.deviceId)!;
    expect(newSession.closedReason).toBeNull();
    expect(newCh.sent.some((frame) => frame.kind === 'invoke' && frame.id === 'recovered-invoke-863')).toBe(true);
    expect(connectCount).toBe(1);
    const offlineAfterReset = offlinePresence.length;

    oldCh.triggerClose();
    oldCh.triggerClose();
    expect(socket.session(remote.deviceId)).toBe(newSession);
    expect(newSession.closedReason).toBeNull();
    expect(brokenCodes).toEqual(['DEVICE_OFFLINE']);
    expect(offlinePresence).toHaveLength(offlineAfterReset);
    expect(connectCount).toBe(1);
  } finally {
    socket.close();
  }
});
