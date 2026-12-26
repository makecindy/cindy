import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Endpoint } from '@cindy/agent-net-core/node';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { AgentNetSocket } from '../socket.js';
import { ChannelEvents, type PeerChannel, type TransportOptions } from '../types.js';
import { SingleHopControl, type ControlFrame } from '../singleHopControl.js';
import { CONTROL_BYTES, ControlExchange } from '../singleHopProbe.js';
import * as transport from '../transport.js';

const ids = ['source', 'target', 'via'] as const;
const core = new WebAssembly.Module(readFileSync(createRequire(import.meta.url).resolve('@cindy/agent-net-core/prebuilt/core.wasm')));
type Id = typeof ids[number];
type Packet = { from: Id; to: Id; frame: ControlFrame };
const sockets: AgentNetSocket[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Endpoint.prototype, 'now').mockImplementation(() => Math.round(performance.now() * 1000));
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function network(options: {
  disabled?: Id; different?: Id; crossAccount?: Id; denied?: Id; manual?: boolean; short?: boolean; noControl?: boolean;
  coreChannels?: boolean; foreignNetwork?: Id; scoped?: Id; overlong?: boolean;
} = {}) {
  const keys = { source: generateIdentity('source'), via: generateIdentity('via'), target: generateIdentity('target') };
  const { root, bootstrap } = createPrivateNetwork('Control', keys.source);
  const grant = { id: 'a'.repeat(32), source: 'source', via: 'via', target: 'target', expiresAt: Date.now() + (options.short ? 200 : 100_000) };
  const directory = ids.map(id => ({
    certificate: id === 'source' ? bootstrap.ownerCertificate : issueCertificate(root, {
      networkId: options.foreignNetwork === id ? 'different' : bootstrap.networkId,
      subject: options.crossAccount === id ? 'another' : bootstrap.ownerCertificate.subject,
      identity: keys[id], role: 'member',
    }),
    capabilities: [], name: id, online: false, remoteControlEnabled: true,
  }));
  const ports = new Map<string, TransportOptions>();
  const dial = vi.fn(async (): Promise<PeerChannel> => { throw new Error('unexpected dial'); });
  const create = transport.createCoreTransport;
  const receivers = new Map<string, (from: string, data: Uint8Array) => void>();
  vi.spyOn(transport, 'createCoreTransport').mockImplementation(async opts => {
    const id = opts.relay!.deviceId;
    if (options.coreChannels) {
      const classify = (channel: PeerChannel) => {
        if (id === 'via' || opts.relayIdOf?.(channel.remoteId) === 'via') {
          const path = channel.path!.bind(channel);
          channel.path = () => path() ? 'direct' : null;
          channel.usesSharedRelay = () => false;
        }
        return channel;
      };
      const real = await create({ ...opts, udp: false, onIncoming: channel => opts.onIncoming(classify(channel)) });
      return { ...real, connect: async entry => classify(await real.connect(entry)) };
    }
    ports.set(id, opts);
    return { id, dial: {}, connect: dial, close: async () => {} };
  });
  const members = {} as Record<Id, AgentNetSocket>;
  const signals = { source: new AbortController(), target: new AbortController(), via: new AbortController() };
  const delivered: string[] = [];
  for (const id of ids) {
    const client = new AgentNetClient('https://relay.example.test', keys[id], directory[ids.indexOf(id)].certificate, bootstrap.rootPublicKey);
    const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net', devices: directory, delegations: [],
      send(to: string, data: Uint8Array) {
        setTimeout(() => receivers.get(to)?.(id, data), id === 'via' || to === 'via' ? 5 : 60);
      },
      onDatagram(fn: (from: string, data: Uint8Array) => void) { receivers.set(id, fn); },
      presence() {}, close() {} });
    vi.spyOn(client, 'connect').mockResolvedValue(uplink as unknown as Awaited<ReturnType<AgentNetClient['connect']>>);
    const socket = await AgentNetSocket.open({
      client, userId: client.certificate.subject, udp: false, lanDiscovery: false, module: core, scoped: options.scoped === id,
      peerRule: options.denied === id ? { allowed: null, refused: [id === 'source' ? 'via' : 'source'] } : undefined,
      singleHopControl: options.disabled === id ? undefined : {
        ...grant, id: options.different === id ? 'b'.repeat(32) : grant.id, signal: signals[id].signal,
        expiresAt: options.overlong ? Date.now() + 121_000 : grant.expiresAt,
      },
      initialPeerPathPreferences: options.manual && id === 'source' ? { target: 'relay' } : undefined,
    });
    sockets.push(socket);
    members[id] = socket;
    socket.useSessions({ laneFor: () => 'normal', handlers: () => ({}) });
    socket.on('message', raw => delivered.push(JSON.parse(raw.toString()).kind));
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: id, platform: 'test', appVersion: '1', remoteControlEnabled: id === 'target' && !options.noControl, busy: true,
    } }));
  }
  const seen: Packet[] = [];
  const links = new Map<string, ChannelEvents>();
  const features = new Map<string, readonly string[]>();
  const net = { delay: 60, reverse: 5, stalled: false, congested: false, corrupt: false, direct: false };
  const encode = (frame: object) => {
    const data = Buffer.from(JSON.stringify(frame)), prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(data.length);
    return Buffer.concat([prefix, data]);
  };
  for (const from of ids) for (const to of ids) {
    if (from === to || options.coreChannels) continue;
    const events = new ChannelEvents();
    links.set(from + to, events);
    const leg = from === 'via' || to === 'via';
    ports.get(from)!.onIncoming({
      remoteId: Buffer.from(keys[to].transportKey, 'base64url').toString('hex'),
      get bufferedAmount() { return net.congested && from === 'via' ? 1_000_000 : 0; },
      declareSessions: list => { features.set(from + to, list ?? []); },
      sessionFeatures: () => features.get(to + from) ?? [],
      path: () => leg || net.direct ? 'direct' : 'relay',
      onData: fn => events.onData(fn), onClose: fn => events.onClose(fn), close: () => events.close(),
      send(bytes, guard) {
        const frame = JSON.parse(Buffer.from(bytes).subarray(4).toString()) as ControlFrame;
        if (frame.kind !== 'single-hop-control-v1') return;
        seen.push({ from, to, frame });
        if (net.stalled && from === 'via' && to === 'source') return;
        if (net.corrupt && from === 'via') {
          const packet = Buffer.from(frame.packet, 'base64url');
          packet[packet.length - 1] ^= 1;
          frame.packet = packet.toString('base64url');
        }
        setTimeout(() => {
          if (!guard || guard.isAuthorized()) links.get(to + from)?.data(encode(frame));
        }, !leg ? net.delay : from === 'via' && to === 'source' ? net.reverse : 5);
      },
    });
  }
  async function advance<T>(request: Promise<T>, ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    return request;
  }
  if (options.coreChannels) {
    await advance(Promise.all([members.source.dial('via'), members.target.dial('via'), members.source.dial('target')]), 1000);
  }
  return { ...members, net, seen, signals, delivered, dial, links,
    inject: (from: Id, to: Id, frame: object) => links.get(to + from)!.data(encode(frame)),
    measure: () => advance(members.source.measureSingleHopControl(), 2600),
    read: () => advance(members.source.readControlStatus(), 1300),
  };
}

it('delivers open to the caller after asynchronous single-hop initialization', async () => {
  const create = Endpoint.create.bind(Endpoint);
  vi.spyOn(Endpoint, 'create').mockImplementationOnce(async options => {
    await vi.advanceTimersByTimeAsync(1);
    return create(options);
  });
  const n = await network();
  const opened = vi.fn();
  n.source.on('open', opened);
  await vi.advanceTimersByTimeAsync(1);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(await n.read()).toEqual({ path: 'original', busy: true });
});

it('does not initialize single-hop control on a scoped socket even with a grant', async () => {
  const create = vi.spyOn(SingleHopControl, 'create');
  const n = await network({ scoped: 'source' });
  expect(create.mock.calls.map(([, ports]) => ports.local)).not.toContain('source');
  expect(await n.read()).toBeNull();
  expect(n.seen).toHaveLength(0);
});

it('cancels an in-flight probe and suppresses open when the socket closes', async () => {
  const n = await network();
  const opened = vi.fn();
  n.source.on('open', opened);
  const pending = n.source.measureSingleHopControl();
  expect(n.seen.some(packet => packet.from === 'source')).toBe(true);
  n.source.close();
  await expect(pending).resolves.toBeNull();
  n.seen.length = 0;
  await vi.advanceTimersByTimeAsync(2600);
  expect(opened).not.toHaveBeenCalled();
  expect(await n.read()).toBeNull();
  expect(n.seen).toHaveLength(0);
});

it('measures both directions over the admitted channels before using the encrypted status exchange', async () => {
  const n = await network();
  expect((await n.measure())?.preferred).toBe('original');
  expect((await n.measure())?.preferred).toBe('original');
  const sample = await n.measure();
  expect(sample?.original.outboundRttMs).toBe(120);
  expect(sample?.original.returnRttMs).toBe(120);
  expect(sample?.candidate.outboundRttMs).toBeLessThan(40);
  expect(sample?.candidate.returnRttMs).toBeLessThan(40);
  expect(sample?.preferred).toBe('single-hop');
  n.seen.length = 0;
  n.target.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-set', payload: { busy: false } }));
  expect(await n.read()).toEqual({ path: 'single-hop', busy: false });
  expect(n.seen[0]).toMatchObject({ from: 'source', to: 'via', frame: { leg: 'upload' } });
  expect(n.seen.filter(p => p.frame.leg === 'delivery').map(p => p.to)).toEqual(expect.arrayContaining(['source', 'target']));
  expect(n.delivered).not.toContain('single-hop-control-v1');
  expect(n.dial).not.toHaveBeenCalled();
});

it.each([
  ['no source consent', { disabled: 'source' }],
  ['old bridge', { disabled: 'via' }],
  ['old target', { disabled: 'target' }],
  ['different lease', { different: 'target' }],
  ['different account', { crossAccount: 'via' }],
  ['different network', { foreignNetwork: 'target' }],
  ['scoped socket', { scoped: 'target' }],
  ['excessive lifetime', { overlong: true }],
  ['blocked by source', { denied: 'source' }],
  ['blocked by bridge', { denied: 'via' }],
  ['blocked by target', { denied: 'target' }],
] as const)('does not start a candidate with %s', async (_name, options) => {
  const n = await network(options);
  expect(await n.measure()).toBeNull();
  expect(n.seen).toHaveLength(0);
  expect(n.dial).not.toHaveBeenCalled();
});

it('promotes a fast hop when each original round trip fits but the complete probe takes over a second', async () => {
  const n = await network();
  n.net.delay = 300;
  for (const preferred of ['original', 'original', 'single-hop']) {
    expect(await n.measure()).toMatchObject({
      original: { outboundRttMs: 600, returnRttMs: 600 }, preferred,
    });
  }
  expect(await n.read()).toEqual({ path: 'single-hop', busy: true });
});

it('keeps the per-round-trip deadline for late reports and ordinary status reads', async () => {
  const n = await network();
  const pending = n.source.measureSingleHopControl();
  await vi.advanceTimersByTimeAsync(121);
  n.net.delay = 950;
  await vi.advanceTimersByTimeAsync(1100);
  expect(await pending).toBeNull();
  n.net.delay = 550;
  expect(await n.read()).toBeNull();
});

it('respects an existing user override and a new override on the live route', async () => {
  const n = await network({ manual: true });
  expect(await n.measure()).toBeNull();
  expect(await n.read()).toEqual({ path: 'original', busy: true });
  expect(n.seen.every(p => p.frame.leg === 'original')).toBe(true);
  n.source.setPeerPathPreference('target', 'auto');
  await n.measure();
  await n.measure();
  expect((await n.measure())?.preferred).toBe('single-hop');
  n.source.setPeerPathPreference('target', 'direct');
  expect((await n.read())?.path).toBe('original');
});

it('preserves record boundaries when a path change cancels a fragmented reply on a live connection', async () => {
  const n = await network();
  await n.measure();
  await n.measure();
  expect((await n.measure())?.preferred).toBe('single-hop');
  const receive = ControlExchange.prototype.receive;
  vi.spyOn(ControlExchange.prototype, 'receive').mockImplementationOnce(receive)
    .mockImplementationOnce(function (this: ControlExchange, bytes) {
      expect(bytes).toHaveLength(CONTROL_BYTES);
      receive.call(this, bytes.subarray(0, 10));
      n.source.setPeerPathPreference('target', 'direct');
      n.source.setPeerPathPreference('target', 'auto');
      receive.call(this, bytes.subarray(10));
    });
  expect(await n.read()).toEqual({ path: 'original', busy: true });
  await vi.advanceTimersByTimeAsync(30_000);
  for (const preferred of ['original', 'original', 'single-hop']) expect((await n.measure())?.preferred).toBe(preferred);
  expect(await n.read()).toEqual({ path: 'single-hop', busy: true });
});

it.each(['path change', 'ineligible chunk', 'new stream'] as const)(
  'only answers the next complete authorized record after a %s', async mode => {
    const requests = vi.fn((_packet: Buffer) => true);
    const source = new ControlExchange(true, requests, () => null);
    const replies = vi.fn((packet: Buffer) => { source.receive(packet); return true; });
    const target = new ControlExchange(false, replies, () => true);
    const first = source.request('status');
    const packet = requests.mock.calls[0][0];
    target.receive(packet.subarray(0, 10), mode !== 'ineligible chunk');
    if (mode === 'path change') target.cancelPending();
    if (mode === 'new stream') target.clear();
    source.cancelPending();
    expect(await first).toBeNull();
    const next = source.request('status');
    const bytes = requests.mock.calls[1][0];
    target.receive(mode === 'new stream' ? bytes : Buffer.concat([packet.subarray(10), bytes]));
    expect(replies).toHaveBeenCalledTimes(1);
    expect(replies.mock.calls[0][0].subarray(1)).toEqual(bytes.subarray(1));
    expect(await next).toBe(true);
  },
);

it('discards a completed candidate sample if the path changes while waiting on the original', async () => {
  const n = await network();
  await n.measure();
  const pending = n.source.measureSingleHopControl();
  await vi.advanceTimersByTimeAsync(110);
  n.source.setPeerPathPreference('target', 'direct');
  n.source.setPeerPathPreference('target', 'auto');
  await vi.advanceTimersByTimeAsync(2600);
  expect(await pending).toBeNull();
  for (const preferred of ['original', 'original', 'single-hop']) expect((await n.measure())?.preferred).toBe(preferred);
});

it('keeps a faster direct connection, rejects an asymmetric detour and does not flap', async () => {
  const n = await network();
  n.net.direct = true;
  n.net.delay = 3;
  for (let i = 0; i < 3; i++) expect((await n.measure())?.preferred).toBe('original');
  n.net.delay = 60;
  for (const delay of [5, 130, 5, 130, 5]) {
    n.net.reverse = delay;
    expect((await n.measure())?.preferred).toBe('original');
  }
  await n.measure();
  expect((await n.measure())?.preferred).toBe('single-hop');
  n.net.reverse = 130;
  expect((await n.measure())?.preferred).toBe('single-hop');
  await vi.advanceTimersByTimeAsync(25_000);
  await n.measure();
  await n.measure();
  expect((await n.measure())?.preferred).toBe('original');
  expect((await n.read())?.path).toBe('original');
});

it.each(['congestion', 'lost reply', 'corrupt', 'disconnect', 'bridge withdrawal'] as const)(
  'falls back to an authenticated read on %s, without sending any invoke', async mode => {
    const n = await network();
    await n.measure();
    await n.measure();
    expect((await n.measure())?.preferred).toBe('single-hop');
    if (mode === 'congestion') n.net.congested = true;
    if (mode === 'lost reply') n.net.stalled = true;
    if (mode === 'corrupt') n.net.corrupt = true;
    if (mode === 'disconnect') n.links.get('sourcevia')!.close();
    if (mode === 'bridge withdrawal') n.signals.via.abort();
    n.seen.length = 0;
    expect(await n.read()).toEqual({ path: 'original', busy: true });
    if (mode === 'lost reply') expect(n.seen.some(p => p.from === 'target' && p.to === 'via')).toBe(true);
    expect(n.delivered).not.toContain('invoke');
    expect(n.delivered).not.toContain('single-hop-control-v1');
  },
);

it('does not serve control status over either route while the target refuses control', async () => {
  const n = await network({ noControl: true });
  expect(await n.measure()).toBeNull();
  expect(await n.read()).toBeNull();
  expect(n.seen.some(p => p.from === 'target')).toBe(false);
});

it('revokes an in-flight measurement and denies old grants even on the original channel', async () => {
  const n = await network();
  const probe = n.measure();
  n.signals.source.abort();
  expect(await probe).toBeNull();
  expect(await n.read()).toBeNull();
  const seen = n.seen.length;
  expect(await n.measure()).toBeNull();
  expect(n.seen).toHaveLength(seen);
});

it('expires independently of traffic', async () => {
  const n = await network({ short: true });
  await vi.advanceTimersByTimeAsync(201);
  expect(await n.read()).toBeNull();
  expect(await n.measure()).toBeNull();
  expect(n.seen).toHaveLength(0);
});

it('never forwards terminal, misdirected, shared or stale frames, even from a valid peer', async () => {
  const n = await network();
  await n.measure();
  const upload = n.seen.find(p => p.from === 'source' && p.to === 'via')!.frame;
  n.seen.length = 0;
  for (const patch of [
    { leg: 'delivery' }, { dst: 'target' }, { sharedTask: {} }, { tag: 'retired' }, { address: 'invalid', port: 1 },
    { leg: 'original' }, { packet: 'a'.repeat(1900) },
  ]) n.inject('source', 'via', { ...upload, ...patch });
  n.inject('via', 'target', { ...upload, dst: 'target' });
  expect(n.seen).toHaveLength(0);
  n.source.restrictPeers({ allowed: null, refused: ['target'] });
  expect(await n.read()).toBeNull();
  expect(await n.measure()).toBeNull();
});

it('negotiates on real encrypted Agent-Net session channels with in-memory links and no UDP', async () => {
  const n = await network({ coreChannels: true });
  for (let i = 0; i < 3; i++) {
    expect(await n.read()).toEqual({ path: 'original', busy: true });
    await vi.advanceTimersByTimeAsync(1500);
  }
  expect(await n.read()).toEqual({ path: 'single-hop', busy: true });
  n.signals.via.abort();
  expect(await n.read()).toEqual({ path: 'original', busy: true });
  expect(n.source.pathTo('target')).toBe('relay');
});

it('bounds per-peer forwarding during a burst and cannot use a terminal as a second bridge', async () => {
  const n = await network();
  const probe = n.source.measureSingleHopControl();
  await vi.advanceTimersByTimeAsync(1);
  const frame = n.seen.find(p => p.from === 'source' && p.to === 'via')!.frame;
  n.seen.length = 0;
  for (let i = 0; i < 50; i++) n.inject('source', 'via', frame);
  expect(n.seen).toHaveLength(24);
  expect(n.seen.every(p => p.from === 'via' && p.to === 'target' && p.frame.leg === 'delivery')).toBe(true);
  n.signals.via.abort();
  n.signals.source.abort();
  expect(await probe).toBeNull();
  await vi.advanceTimersByTimeAsync(1100);
  n.inject('source', 'via', frame);
  expect(n.seen).toHaveLength(24);
});

it('requires fresh consent after the target turns control off and back on', async () => {
  const n = await network();
  for (const enabled of [false, true]) n.target.send(JSON.stringify({
    v: PROTOCOL_VERSION, kind: 'presence-set', payload: { remoteControlEnabled: enabled },
  }));
  expect(await n.read()).toBeNull();
  expect(n.seen.some(p => p.from === 'target')).toBe(false);
});

it('limits active measurements and discards a failed round before promoting the route', async () => {
  const n = await network();
  const first = n.measure();
  expect(await n.source.measureSingleHopControl()).toBeNull();
  expect((await first)?.preferred).toBe('original');
  expect((await n.measure())?.preferred).toBe('original');
  n.net.stalled = true;
  expect(await n.measure()).toBeNull();
  n.net.stalled = false;
  expect((await n.measure())?.preferred).toBe('original');
  expect((await n.measure())?.preferred).toBe('original');
  expect((await n.measure())?.preferred).toBe('single-hop');
});
