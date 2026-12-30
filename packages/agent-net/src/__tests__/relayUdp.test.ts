import { afterEach, expect, it, vi } from 'vitest';
import { UDP_RELAY_PROBE_BYTES, encodeUdpDown, encodeUdpProbeAck, encodeUdpRegisterAck, verifyUdpProbe, verifyUdpRegister, verifyUdpUp,
  type UdpRelayCredentials } from '@cindy/agent-net-relay';
import { UDP_RELAY_DOWN, UDP_RELAY_REGISTER_ACK, udpRelayPeerHash } from '@cindy/agent-net-relay/client';
import { RELAY_UDP_DATA_COOLDOWNS_MS, RELAY_UDP_PROBE_COOLDOWNS_MS, RelaySendCounters, RelayUdpPath, selectRelayServerAddress, type RelayUdpOptions } from '../relayUdp.js';
import { SessionPeer } from '../session/peer.js';
import { AgentNetSessionLinks } from '../session/sessionLinks.js';
import type { SessionLane } from '../session/lanes.js';
import { StunClient, isFakeIp, parseDohIpv4, resolveUdpHost, resolveUdpHosts } from '../stun.js';
import { PathRouter, type DirectAddress, type PathRoutePort } from '../pathRouter.js';
import { AUTO_SWITCH_COOLDOWN_MS, decideAutoPreferRelay } from '../transport.js';

const paths: RelayUdpPath[] = [];
afterEach(() => { for (const path of paths.splice(0)) path.close(); vi.useRealTimers(); });

function open(credentials: UdpRelayCredentials, options: Partial<RelayUdpOptions> = {}) {
  const sent: Uint8Array[] = [];
  const sentAt: number[] = [];
  const path = new RelayUdpPath({
    sendUdp: (_to, datagram) => { sent.push(datagram); sentAt.push(performance.now()); },
    server: '127.0.0.1:9',
    credentials: () => credentials,
    peers: () => ['member'],
    deliver: () => undefined,
    resolveHost: async (host) => host,
    ...options,
  });
  paths.push(path);
  const registrations = (from = 0) => sent.slice(from).map((packet, i) => {
    const registration = verifyUdpRegister(packet, credentials.key);
    return registration && { ...registration, at: sentAt[from + i] };
  }).filter((r) => r !== null);
  return { path, sent, registrations };
}

const fakeTimers = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
const COOKIE = Buffer.alloc(16, 3);

it('leaves every core and STUN packet to the core and claims only relay packets', () => {
  const { path } = open({ session: new Uint8Array(8), key: new Uint8Array(32) });
  const packet = (first: number) => { const bytes = new Uint8Array(64); bytes[0] = first; return bytes; };
  const claimed = [];
  for (let first = 0x80; first <= 0xbf; first++) if (path.intercept(packet(first))) claimed.push(first.toString(16));
  for (let first = 0x00; first <= 0x03; first++) if (path.intercept(packet(first))) claimed.push(first.toString(16));
  expect(claimed).toEqual([]);
  expect(path.intercept(packet(UDP_RELAY_DOWN))).toBe(true);
  expect(path.intercept(packet(UDP_RELAY_REGISTER_ACK))).toBe(true);
});

it('falls back to the WebSocket within seconds when relay acks stop, tells the relay, and returns when they resume', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(7), key: new Uint8Array(32).fill(9) };
  const { path, registrations } = open(credentials);
  const ackFor = (counter: bigint) => encodeUdpRegisterAck(credentials, counter, true, COOKIE);
  const ackLatest = () => { const ack = ackFor(registrations().at(-1)!.counter); path.intercept(ack); return ack; };
  const datagram = new Uint8Array(100);

  await vi.waitFor(() => expect(registrations()).toHaveLength(1));
  expect(registrations()[0].receiving).toBe(false);
  expect(path.send('member', datagram)).toBe(false);
  ackLatest();
  expect(registrations().at(-1)).toMatchObject({ receiving: true, cookie: COOKIE });
  const lastAck = ackLatest();
  expect(path.send('member', datagram)).toBe(true);

  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(true);
  expect(registrations().length).toBeGreaterThan(2);
  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(true);
  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(registrations().at(-1)!.receiving).toBe(false);

  path.intercept(lastAck);
  expect(path.send('member', datagram)).toBe(false);
  vi.advanceTimersByTime(500);
  const late = registrations().find((r) => performance.now() - r.at >= 4_000 && performance.now() - r.at < 5_000)!;
  expect(registrations().some((r) => r.counter > late.counter && performance.now() - r.at < 4_000)).toBe(true);
  path.intercept(ackFor(late.counter));
  expect(path.send('member', datagram)).toBe(false);

  ackLatest();
  expect(registrations().at(-1)!.receiving).toBe(true);
  expect(path.send('member', datagram)).toBe(true);
});

it('measures the UDP round trip from each registration to its ack, and reports none once UDP is down (2026-11-18)', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(5), key: new Uint8Array(32).fill(6) };
  const { path, registrations } = open(credentials);
  await vi.waitFor(() => expect(registrations()).toHaveLength(1));
  expect(path.rttMs).toBeNull();
  const waited = performance.now() - registrations()[0].at;
  vi.advanceTimersByTime(37);
  path.intercept(encodeUdpRegisterAck(credentials, 1n, true, COOKIE));
  expect(path.rttMs).toBe(Math.round(waited + 37));
  expect(registrations()).toHaveLength(2);
  vi.advanceTimersByTime(12);
  path.intercept(encodeUdpRegisterAck(credentials, 2n, true, COOKIE));
  expect(path.rttMs).toBe(12);
  vi.advanceTimersByTime(20_000);
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.rttMs).toBeNull();
});

it('registers again at once with the new cookie when the relay has not taken its new address', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(1), key: new Uint8Array(32).fill(2) };
  const { path, registrations } = open(credentials);
  await vi.waitFor(() => expect(registrations()).toHaveLength(1));
  path.intercept(encodeUdpRegisterAck(credentials, 1n, false, COOKIE));
  path.intercept(encodeUdpRegisterAck(credentials, 2n, true, COOKIE));
  expect(registrations()).toHaveLength(2);
  vi.advanceTimersByTime(16_000);
  expect(registrations()).toHaveLength(3);
  const moved = Buffer.alloc(16, 4);
  path.intercept(encodeUdpRegisterAck(credentials, 3n, false, moved));
  expect(registrations()).toHaveLength(4);
  expect(registrations()[3].cookie).toEqual(moved);
  path.intercept(encodeUdpRegisterAck(credentials, 4n, false, moved));
  expect(registrations()).toHaveLength(4);
});

it('preserves registration and upload counters when DNS points the same credentials to a new address', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8), key: new Uint8Array(32).fill(1) };
  let address = '192.0.2.1';
  const packets: { address: string; bytes: Uint8Array }[] = [];
  const { path } = open(credentials, {
    resolveHost: async () => address,
    sendUdp: (to, bytes) => { packets.push({ address: to.address, bytes }); },
  });
  await vi.advanceTimersByTimeAsync(0);
  const registerCounter = () => verifyUdpRegister(packets.at(-1)!.bytes, credentials.key)!.counter;
  path.intercept(encodeUdpRegisterAck(credentials, registerCounter(), true, COOKIE));
  expect(path.send('member', new Uint8Array(64))).toBe(true);
  const priorUpload = verifyUdpUp(packets.at(-1)!.bytes, credentials.key)!.counter;
  address = '192.0.2.2';
  await vi.advanceTimersByTimeAsync(29_000);
  const priorRegister = registerCounter();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(packets.at(-1)?.address).toBe(address);
  expect(registerCounter()).toBeGreaterThan(priorRegister);
  path.intercept(encodeUdpRegisterAck(credentials, registerCounter(), true, COOKIE));
  expect(path.send('member', new Uint8Array(64))).toBe(true);
  expect(verifyUdpUp(packets.at(-1)!.bytes, credentials.key)!.counter).toBeGreaterThan(priorUpload);
});

it('backs off early lookups when UDP is down and DNS cannot refresh the relay address', async () => {
  fakeTimers();
  const lookups: number[] = [];
  open({ session: new Uint8Array(8), key: new Uint8Array(32) }, {
    resolveHost: async () => {
      lookups.push(performance.now());
      if (lookups.length > 1) throw new Error('ENOTFOUND');
      return '192.0.2.1';
    },
  });
  await vi.advanceTimersByTimeAsync(39_000);
  expect(lookups).toEqual([0, 30_000, 32_000, 36_000]);
});

it('keeps resolving the relay address after a failed lookup and then registers', async () => {
  fakeTimers();
  let reachable = false;
  const lookups: string[] = [];
  const { registrations } = open({ session: new Uint8Array(8).fill(5), key: new Uint8Array(32).fill(6) }, {
    server: 'relay.example.test:3479',
    resolveHost: async (host) => { lookups.push(host); if (!reachable) throw new Error('ENOTFOUND'); return '192.0.2.7'; },
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(lookups.length).toBeGreaterThan(1);
  expect(registrations()).toEqual([]);
  reachable = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(registrations().length).toBeGreaterThan(0);
});

async function upWithAckingRelay(fill: number, options: Partial<RelayUdpOptions> = {}) {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(fill), key: new Uint8Array(32).fill(fill + 1) };
  const opened = open(credentials, options);
  let inspectedPackets = 0;
  const ackAll = () => {
    const pending = opened.registrations(inspectedPackets);
    inspectedPackets = opened.sent.length;
    for (const r of pending) {
      opened.path.intercept(encodeUdpRegisterAck(credentials, r.counter, true, COOKIE));
    }
  };
  const step = (ms: number) => { for (let t = 0; t < ms; t += 250) { vi.advanceTimersByTime(250); ackAll(); } };
  await vi.waitFor(() => expect(opened.registrations()).toHaveLength(1));
  ackAll();
  ackAll();
  expect(opened.path.send('member', new Uint8Array(100))).toBe(true);
  const reply = () => opened.path.intercept(encodeUdpDown(credentials.key, udpRelayPeerHash('member'), new Uint8Array(64)));
  return { ...opened, step, reply };
}
function resendUnanswered(path: RelayUdpPath, step: (ms: number) => void) {
  for (let i = 0; i < 3; i++) { step(1_000); path.send('member', new Uint8Array(1_350)); }
}

it('leaves relay UDP when registrations are acked but no data comes back, tells the relay, and retries after a growing cooldown', async () => {
  const { path, registrations, step } = await upWithAckingRelay(3);
  resendUnanswered(path, step);
  step(2_000);
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'data-silence', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  const before = registrations().length;
  step(10_000);
  expect(registrations().length - before).toBeLessThanOrEqual(1);

  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(registrations().at(-1)!.receiving).toBe(true);

  resendUnanswered(path, step);
  step(2_000);
  expect(path.suspension?.cooldownMs).toBe(RELAY_UDP_DATA_COOLDOWNS_MS[1]);
});

it('stays on relay UDP for an unanswered pure ACK, and while replies keep arriving over UDP or the WebSocket', async () => {
  const { path, step, reply } = await upWithAckingRelay(5);
  step(10_000);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(path.suspension).toBeNull();

  for (let i = 0; i < 8; i++) {
    step(1_000);
    path.send('member', new Uint8Array(1_350));
    if (i % 2 === 0) reply(); else path.noteInbound(false);
  }
  step(1_000);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(path.suspension).toBeNull();
});

it('leaves relay UDP after two session request timeouts within a minute even while data keeps arriving', async () => {
  const { path, registrations, step, reply } = await upWithAckingRelay(7);
  const arriving = () => { for (let i = 0; i < 4; i++) { step(1_000); path.send('member', new Uint8Array(1_350)); reply(); } };
  arriving();
  path.noteStall();
  arriving();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  step(60_000);
  path.noteStall();
  expect(path.suspension).toBeNull();
  path.noteStall();
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'request-timeouts', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);
  path.noteStall();
  expect(path.suspension?.cooldownMs).toBe(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
});

it('requests relay fallback for two silent control handshakes while registrations are healthy', async () => {
  const { path, registrations, step, reply } = await upWithAckingRelay(48, { peers: () => ['member', 'other'] });
  const held: Array<() => void> = [];
  const offers: string[] = [];
  const servers: SessionPeer[] = [];
  function createSession(dst: string) {
    let toCaller!: (lane: SessionLane, bytes: Uint8Array) => void;
    let toHost!: (lane: SessionLane, bytes: Uint8Array) => void;
    const caller = new SessionPeer({ role: 'call', laneFor: () => 'control', wire: {
      bufferedAmount: 0, onData: cb => { toCaller = cb; }, write: (lane, bytes) => toHost(lane, bytes),
    } });
    const host: SessionPeer = new SessionPeer({ role: 'serve', laneFor: () => 'control', wire: {
      bufferedAmount: 0, onData: cb => { toHost = cb; },
      write: (lane, bytes) => { held.push(() => toCaller(lane, bytes)); },
    }, onOpen(id) { offers.push(dst); host.accept(id, { ok: true }); } });
    servers.push(host);
    return caller;
  }
  const sessions = new Map(['member', 'other'].map(dst => [dst, createSession(dst)]));
  const stalled = vi.fn((dst: string) => path.noteStall(dst));
  const links = new AgentNetSessionLinks({
    session: dst => sessions.get(dst) ?? null, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => 'relay', rttMs: () => 220, onRelayStall: stalled,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  try {
    const first = links.openLink('member', {}, 15_000);
    const joined = links.openLink('member', {}, 15_000);
    step(250);
    const second = links.openLink('other', {}, 15_000);
    const pending = Promise.all([first, joined, second]);
    expect(offers).toEqual(['member', 'other']);
    step(3_750);
    expect(stalled.mock.calls).toEqual([['member']]);
    expect(path.suspension).toBeNull();
    reply();
    step(250);
    expect(stalled.mock.calls).toEqual([['member'], ['other']]);
    expect(path.suspension?.reason).toBe('request-timeouts');
    expect(registrations().at(-1)!.receiving).toBe(false);
    expect(path.send('member', new Uint8Array(100))).toBe(false);
    for (const deliver of held) deliver();
    await expect(pending).resolves.toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(offers).toEqual(['member', 'other']);
    expect(links.isLinkReady('member')).toBe(true);
    expect(links.isLinkReady('other')).toBe(true);
  } finally {
    links.stop();
    for (const peer of [...sessions.values(), ...servers]) peer.dispose('test-end');
  }
});

it('recovers two unanswered reads through relay fallback while UDP registrations and other traffic still arrive', async () => {
  const { path, step, reply } = await upWithAckingRelay(47);
  let toCaller!: (lane: SessionLane, bytes: Uint8Array) => void;
  let toHost!: (lane: SessionLane, bytes: Uint8Array) => void;
  const held: Array<() => void> = [];
  const received: string[] = [];
  const caller = new SessionPeer({ laneFor: () => 'normal', wire: {
    bufferedAmount: 0, onData: handler => { toCaller = handler; }, write: (lane, bytes) => toHost(lane, bytes),
  } });
  const host: SessionPeer = new SessionPeer({ laneFor: () => 'normal', wire: {
    bufferedAmount: 0, onData: handler => { toHost = handler; },
    write: (lane, bytes) => { held.push(() => toCaller(lane, bytes)); },
  }, onRequest: request => {
    received.push(request.channel);
    host.respond(request.id, { ok: true, result: { ok: true, result: request.channel } });
  } });
  const links = new AgentNetSessionLinks({
    session: () => caller, connectionEpoch: () => 1, selfDeviceId: () => 'self',
    path: () => 'relay', rttMs: () => 220, onRelayStall: dst => path.noteStall(dst),
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  try {
    const channels = ['maker:model-catalog:read', 'maker:remote-resources:list'];
    const pending = Promise.all(channels.map(channel => links.invoke('member', { channel, args: [] }, 30_000)));
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toEqual(channels);
    step(4_000);
    reply();
    expect(path.suspension).toBeNull();
    step(4_000);
    expect(path.suspension?.reason).toBe('request-timeouts');
    expect(path.send('member', new Uint8Array(100))).toBe(false);
    for (const deliver of held) deliver();
    await expect(pending).resolves.toEqual(channels.map(result => ({ ok: true, result })));
    expect(received).toEqual(channels);
  } finally {
    links.stop();
    caller.dispose('test-end');
    host.dispose('test-end');
  }
});

it('backs off repeated uplink loss despite incoming UDP, then resets after sustained acknowledged traffic', async () => {
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, registrations, step, reply } = await upWithAckingRelay(9, { relayedSendCounters: () => ({ ...counters }) });
  const receiving = (retransmitted: number, sent: number) => {
    for (let i = 0; i < 6; i++) {
      step(1_000); reply(); path.send('member', new Uint8Array(1_350));
      counters.retransmitted += retransmitted; counters.sent += sent;
    }
  };
  receiving(2, 20);
  expect(path.suspension).toBeNull();
  counters.retransmitted = 0; counters.sent = 0;
  step(1_000);
  expect(path.suspension).toBeNull();
  receiving(2, 4);
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  reply();
  counters.acknowledgedBytes += 32_000;
  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  for (let i = 0; i < 12; i++) receiving(0, 1);
  counters.acknowledgedBytes += 100;
  receiving(0, 1);
  receiving(2, 4);
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[1] });
  expect(path.send('member', new Uint8Array(100))).toBe(false);

  const exchangeAcknowledgedTraffic = (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      expect(path.send('member', new Uint8Array(1_350))).toBe(true);
      counters.sent++;
      counters.acknowledgedBytes += 1_350;
      reply();
      step(1_000);
    }
  };

  step(RELAY_UDP_DATA_COOLDOWNS_MS[1]);
  exchangeAcknowledgedTraffic(30);
  receiving(2, 4);
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[2] });

  step(RELAY_UDP_DATA_COOLDOWNS_MS[2]);
  exchangeAcknowledgedTraffic(70);
  receiving(2, 4);
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});

it('counts only the growth a connection made while it stayed on the relay, not its history from a direct path', () => {
  const counters = new RelaySendCounters();
  const relayed = {}, direct = {};
  const onRelay = { key: relayed, relay: true, retransmitted: 3, sent: 100, acknowledgedBytes: 800 };
  const offRelay = { key: direct, relay: false, retransmitted: 400, sent: 1_000, acknowledgedBytes: 4_000 };
  expect(counters.sample([onRelay, offRelay])).toEqual({ retransmitted: 0, sent: 0, acknowledgedBytes: 0 });
  expect(counters.sample([
    { ...onRelay, retransmitted: 4, sent: 120, acknowledgedBytes: 850 },
    { ...offRelay, retransmitted: 410, sent: 1_050, acknowledgedBytes: 5_000 },
  ])).toEqual({ retransmitted: 1, sent: 20, acknowledgedBytes: 50 });
  const switched = { ...offRelay, relay: true, retransmitted: 410, sent: 1_060, acknowledgedBytes: 5_100 };
  const steady = { ...onRelay, retransmitted: 4, sent: 140, acknowledgedBytes: 850 };
  expect(counters.sample([steady, switched])).toEqual({ retransmitted: 1, sent: 40, acknowledgedBytes: 50 });
  expect(counters.sample([{ ...steady, sent: 160 }, { ...switched, retransmitted: 418, sent: 1_070, acknowledgedBytes: 5_140 }]))
    .toEqual({ retransmitted: 9, sent: 70, acknowledgedBytes: 90 });
  expect(counters.sample([{ ...steady, sent: 180 }, { ...switched, relay: false, retransmitted: 500, sent: 1_200, acknowledgedBytes: 8_000 }]))
    .toEqual({ retransmitted: 9, sent: 90, acknowledgedBytes: 90 });
});

it('detects RFC 2544 Fake-IP addresses and parses real IPv4 answers from DoH JSON', () => {
  expect([
    isFakeIp('198.18.0.1'),
    isFakeIp('198.18.38.213'),
    isFakeIp('198.19.255.254'),
    isFakeIp('198.17.255.255'),
    isFakeIp('198.20.0.1'),
    isFakeIp('106.15.77.85'),
    isFakeIp('not-an-ip'),
  ]).toEqual([true, true, true, false, false, false, false]);

  expect(parseDohIpv4(JSON.stringify({
    Status: 0,
    Answer: [
      { type: 5, data: 'nlb.example.test.' },
      { type: 1, data: '198.18.0.2' },
      { type: 1, data: '106.15.77.85' },
      { type: 1, data: '47.102.146.103' },
    ],
  }))).toBe('106.15.77.85');
  expect(parseDohIpv4(JSON.stringify({ Status: 3, Answer: [{ type: 1, data: '106.15.77.85' }] }))).toBeNull();
  expect(parseDohIpv4('{bad-json')).toBeNull();
});

it('bypasses Fake-IP via real-IP lookup, deduplicates concurrent lookups, and falls back when unavailable', async () => {
  const resolveReal = vi.fn(async () => '47.102.146.103');
  const systemLookup = vi.fn(async () => '106.15.77.85');
  expect(await resolveUdpHost('106.15.77.85', { systemLookup, resolveReal })).toBe('106.15.77.85');
  expect(systemLookup).not.toHaveBeenCalled();
  expect(await resolveUdpHost('stun.example.test', { systemLookup, resolveReal })).toBe('106.15.77.85');
  expect(resolveReal).not.toHaveBeenCalled();

  let release!: (ip: string | null) => void;
  const concurrentReal = vi.fn(() => new Promise<string | null>((resolve) => { release = resolve; }));
  const fakeLookup = async () => '198.18.38.213';
  const a = resolveUdpHost('agent-net-stun.example.test', { systemLookup: fakeLookup, resolveReal: concurrentReal });
  const b = resolveUdpHost('agent-net-stun.example.test', { systemLookup: fakeLookup, resolveReal: concurrentReal });
  await vi.waitFor(() => expect(concurrentReal).toHaveBeenCalledTimes(1));
  release('47.102.146.103');
  expect(await Promise.all([a, b])).toEqual(['47.102.146.103', '47.102.146.103']);

  expect(await resolveUdpHost('private.lan', { systemLookup: fakeLookup, resolveReal: async () => null })).toBe('198.18.38.213');
  expect(await resolveUdpHost('private.lan', { systemLookup: fakeLookup, resolveReal: async () => '198.19.1.2' })).toBe('198.18.38.213');
});

it('sends STUN binding requests to the resolved real IP instead of a Fake-IP and parses XOR-MAPPED-ADDRESS', async () => {
  const sentTo: Array<{ address: string; port: number }> = [];
  let client!: StunClient;
  client = new StunClient((to, datagram) => {
    sentTo.push(to);
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(12, 2);
    reply.writeUInt32BE(0x2112a442, 4);
    Buffer.from(datagram.buffer, datagram.byteOffset + 8, 12).copy(reply, 8);
    reply.writeUInt16BE(0x0020, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 0x01;
    reply.writeUInt16BE(18024 ^ 0x2112, 26);
    reply.writeUInt32BE(((114 << 24) | (86 << 16) | (77 << 8) | 98) >>> 0 ^ 0x2112a442, 28);
    queueMicrotask(() => client.intercept(reply));
  }, (host) => resolveUdpHost(host, {
    systemLookup: async () => '198.18.38.213',
    resolveReal: async () => '106.15.77.85',
  }));

  const mapped = await client.query('agent-net-stun.example.test:3479');
  expect(sentTo).toEqual([{ address: '106.15.77.85', port: 3479 }]);
  expect(mapped).toEqual({ address: '114.86.77.98', port: 18024 });
  client.close();
});

it('selects faster path in auto mode with capped margin, hysteresis, cooldown, and severe-degradation bypass', () => {
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 220, relayRttMs: null, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: null, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 25, relayRttMs: 15, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 45, relayRttMs: 15, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 95, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 120, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 220, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 190, relayRttMs: 160, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 205, relayRttMs: 160, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 295, relayRttMs: 240, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 60, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS - 1 })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 110, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 100, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 298, relayRttMs: 81, msSinceLastSwitch: 1_000 })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 80, relayRttMs: 298, msSinceLastSwitch: 1_000 })).toBe(false);
});

it('gates relay UDP admission on full-size probe, never blames hop 1 when probe passes, and recovers via probe or networkChanged', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(11), key: new Uint8Array(32).fill(12), probe: true };
  let answerProbes = false;
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, sent, registrations } = open(credentials, { relayedSendCounters: () => ({ ...counters }) });
  let cursor = 0;
  const pump = () => {
    const batch = sent.slice(cursor);
    cursor = sent.length;
    for (const packet of batch) {
      const reg = verifyUdpRegister(packet, credentials.key);
      if (reg) {
        const proven = !!reg.cookie && Buffer.from(reg.cookie).equals(COOKIE);
        path.intercept(encodeUdpRegisterAck(credentials, reg.counter, proven, COOKIE));
        continue;
      }
      const probe = verifyUdpProbe(packet, credentials.key);
      if (probe && answerProbes) {
        expect(probe.size).toBe(UDP_RELAY_PROBE_BYTES);
        path.intercept(encodeUdpProbeAck(credentials, probe.counter, probe.size));
      }
    }
  };
  const step = (ms: number) => { for (let t = 0; t < ms; t += 250) { vi.advanceTimersByTime(250); pump(); } };

  await vi.waitFor(() => expect(registrations().length).toBeGreaterThanOrEqual(1));
  pump(); pump();
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  answerProbes = true;
  step(RELAY_UDP_PROBE_COOLDOWNS_MS[0] + 1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(registrations().at(-1)!.receiving).toBe(true);

  step(4_000);
  for (let i = 0; i < 4; i++) { path.send('member', new Uint8Array(1_200)); step(1_000); }
  step(2_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  step(4_000);
  path.noteStall(); path.noteStall();
  step(1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  step(4_000);
  for (let i = 0; i < 6; i++) {
    step(1_000);
    path.send('member', new Uint8Array(1_200));
    counters.retransmitted += 2; counters.sent += 4;
  }
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  answerProbes = false;
  step(4_000);
  path.noteStall(); path.noteStall();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[1] });
  expect(path.send('member', new Uint8Array(100))).toBe(false);

  answerProbes = true;
  path.networkChanged();
  expect(path.unackedDurationMs()).toBeLessThan(100);
  step(1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(path.unackedDurationMs()).toBe(0);
  expect(path.verifiedAt).toBeGreaterThan(0);

  step(1_000);
  const beforeProbe = registrations().length;
  path.probeRegistrationNow();
  expect(registrations().length).toBe(beforeProbe + 1);
  expect(path.unackedDurationMs()).toBeGreaterThanOrEqual(0);
  step(250);
  expect(path.unackedDurationMs()).toBe(0);
});

it('does not suspend legacy relay UDP when one peer stalls while another relayed peer acknowledges cleanly, and resets backoff across idle gaps', async () => {
  const relaySends = new RelaySendCounters();
  const healthyPeer = {}, dyingPeer = {};
  const healthy = { key: healthyPeer, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const dying = { key: dyingPeer, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, step, reply } = await upWithAckingRelay(15, {
    relayedSendCounters: () => relaySends.sampleDetailed([healthy, dying]),
  });

  for (let i = 0; i < 8; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 4; healthy.acknowledgedBytes += 4_800;
    dying.sent += 4; dying.retransmitted += 4;
  }
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  path.noteStall();
  path.noteStall();
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  for (let i = 0; i < 6; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 2; healthy.retransmitted += 2;
    dying.sent += 2; dying.retransmitted += 2;
  }
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  const poll = () => {
    for (let i = 0; i < 6; i++) {
      step(1_000);
      reply();
      path.send('member', new Uint8Array(1_200));
      healthy.sent += 2; healthy.acknowledgedBytes += 2_400;
    }
  };
  poll();
  step(15_000);
  poll();
  step(45_000);
  poll();

  for (let i = 0; i < 6; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 2; healthy.retransmitted += 2;
    dying.sent += 2; dying.retransmitted += 2;
  }
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});

it('launches post-cooldown full-size hop-1 probe even when timer jitter puts ack age past KEEPALIVE_MS', async () => {
  fakeTimers();
  const cred: UdpRelayCredentials = { session: new Uint8Array(8).fill(21), key: new Uint8Array(32).fill(22), probe: true };
  let answerProbes = false;
  let answerRegisters = true;
  const { path, sent } = open(cred);
  let cursor = 0;
  const pump = () => {
    const batch = sent.slice(cursor);
    cursor = sent.length;
    for (const frame of batch) {
      const reg = verifyUdpRegister(frame, cred.key);
      if (reg) {
        if (answerRegisters) {
          const proven = !!reg.cookie && Buffer.from(reg.cookie).equals(COOKIE);
          path.intercept(encodeUdpRegisterAck(cred, reg.counter, proven, COOKIE));
        }
        continue;
      }
      const probe = verifyUdpProbe(frame, cred.key);
      if (probe && answerProbes) {
        expect(probe.size).toBe(UDP_RELAY_PROBE_BYTES);
        path.intercept(encodeUdpProbeAck(cred, probe.counter, probe.size));
      }
    }
  };
  const step = (ms: number) => { vi.advanceTimersByTime(ms); pump(); };

  await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
  pump(); pump();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });

  answerRegisters = false;
  answerProbes = true;
  step(RELAY_UDP_PROBE_COOLDOWNS_MS[0] + 1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
});

it('backs off relay reprobe with bounded jitter and triggers throttled direct recovery when relay degrades from udp to websocket', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  let currentPath: 'direct' | 'relay' = 'relay';
  let localVia: 'udp' | 'websocket' = 'udp';
  const probes: Array<DirectAddress | string> = [];
  const measures: Array<DirectAddress | string> = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? { address: '198.51.100.1', port: 41000 } : null),
    activeRttMs: () => (currentPath === 'relay' ? 80 : 12),
    relayAddress: () => 'relay-link',
    probe: (addr) => { probes.push(addr); },
    measure: (addr) => { measures.push(addr); },
    setPreferRelay: () => undefined,
    writeControl: () => undefined,
    localRelayVia: () => localVia,
  };

  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  vi.advanceTimersByTime(30_000);
  expect(measures).toHaveLength(0);
  router.setCandidates([{ address: '198.51.100.1', port: 41000 }]);
  expect(measures).toHaveLength(1);

  vi.advanceTimersByTime(9_999);
  expect(measures).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(2);

  vi.advanceTimersByTime(19_999);
  expect(measures).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(3);

  vi.advanceTimersByTime(39_999);
  expect(measures).toHaveLength(3);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(4);

  vi.advanceTimersByTime(59_999);
  expect(measures).toHaveLength(4);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(5);

  currentPath = 'direct';
  vi.advanceTimersByTime(60_000);
  const afterDirect = measures.length;
  currentPath = 'relay';
  vi.advanceTimersByTime(10_000);
  expect(measures).toHaveLength(afterDirect + 1);

  router.announceRelayVia();
  const beforeDegrade = measures.length;
  localVia = 'websocket';
  router.announceRelayVia();
  expect(measures).toHaveLength(beforeDegrade + 1);

  localVia = 'udp';
  router.announceRelayVia();
  localVia = 'websocket';
  router.announceRelayVia();
  expect(measures).toHaveLength(beforeDegrade + 1);

  localVia = 'udp';
  router.announceRelayVia();
  router.setCandidates([
    { address: '198.51.100.1', port: 41001 },
    { address: '198.51.100.2', port: 41002 },
    { address: '198.51.100.3', port: 41003 },
    { address: '198.51.100.4', port: 41004 },
    { address: '198.51.100.5', port: 41005 },
    { address: '198.51.100.6', port: 41006 },
  ]);
  const beforeTickDegrade = measures.length;
  localVia = 'websocket';
  vi.advanceTimersByTime(10_000);
  expect(measures).toHaveLength(beforeTickDegrade + 4);

  router.stop();
  expect(probes).toEqual([]);
});

it('re-validates the direct path about a second after the core falls back to the relay, backing off when it keeps falling back', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const lan = { address: '192.0.2.10', port: 41000 };
  let currentPath: 'direct' | 'relay' = 'direct';
  const probes: Array<DirectAddress | string> = [];
  const measures: Array<DirectAddress | string> = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? lan : null),
    activeRttMs: () => (currentPath === 'relay' ? 360 : 5),
    relayAddress: () => 'relay-link',
    probe: (addr) => { probes.push(addr); },
    measure: (addr) => { measures.push(addr); },
    setPreferRelay: () => undefined,
    writeControl: () => undefined,
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([7, 8, 9, 10].map((host) => ({ address: `203.0.113.${host}`, port: 41000 })).concat(lan));
  router.observePath();
  router.pathMetrics();
  vi.advanceTimersByTime(8_900);
  router.onProbeRtt('relay-link', true, 360_000);
  measures.length = 0; probes.length = 0;

  const fallBack = () => {
    currentPath = 'relay';
    expect(router.observePath()).toBe(true);
    const before = measures.length;
    for (let elapsed = 1; elapsed <= 10_000; elapsed++) {
      vi.advanceTimersByTime(1);
      if (measures.length > before) return { elapsed, targets: measures.slice(before) };
    }
    return { elapsed: Infinity, targets: [] };
  };
  const backToDirect = () => { currentPath = 'direct'; expect(router.observePath()).toBe(true); };

  const first = fallBack();
  expect(first.elapsed).toBe(1_000);
  expect(first.targets).toHaveLength(4);
  expect(first.targets[0]).toEqual(lan);
  const sent = measures.length;
  vi.advanceTimersByTime(100);
  expect(measures).toHaveLength(sent);
  router.onProbeRtt(lan, false, 5_000);
  expect(probes).toEqual([lan]);
  backToDirect();

  vi.advanceTimersByTime(3_000);
  expect(fallBack().elapsed).toBe(2_000);
  backToDirect();
  vi.advanceTimersByTime(3_000);
  expect(fallBack().elapsed).toBe(4_000);
  backToDirect();

  vi.advanceTimersByTime(60_000);
  router.pathMetrics();
  expect(fallBack().elapsed).toBe(1_000);

  const unanswered = measures.length; probes.length = 0;
  vi.advanceTimersByTime(2_500);
  expect(probes).toEqual([]);
  expect(measures).toHaveLength(unanswered);
  backToDirect();

  router.onPeerPreference({ autoRelay: true });
  currentPath = 'relay';
  router.observePath();
  const preferred = measures.length;
  vi.advanceTimersByTime(1_400);
  expect(measures).toHaveLength(preferred);
  expect(probes).toEqual(['relay-link']);
  router.stop();
});

it('returns to the preferred relay after the core fell back to direct, waiting longer only when returns keep failing and once the relay leg is steady', () => {
  fakeTimers();
  const t0 = performance.now();
  const sec = () => Math.round((performance.now() - t0) / 1000);
  const until = (seconds: number) => vi.advanceTimersByTime(t0 + seconds * 1000 - performance.now());
  let currentPath: 'direct' | 'relay' = 'direct';
  let localVia: 'udp' | 'websocket' = 'udp';
  const relayProbes: number[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? { address: '198.51.100.1', port: 41000 } : null),
    activeRttMs: () => (currentPath === 'relay' ? 92 : 298),
    relayAddress: () => 'relay-link',
    probe: (address) => { if (address === 'relay-link') relayProbes.push(sec()); },
    measure: () => undefined,
    setPreferRelay: () => undefined,
    writeControl: () => undefined,
    localRelayVia: () => localVia,
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([{ address: '198.51.100.1', port: 41000 }]);
  router.onProbeRtt('relay-link', true, 92_000);
  expect(relayProbes).toEqual([0]);
  currentPath = 'relay';

  until(15);
  currentPath = 'direct';
  until(45);
  localVia = 'websocket';
  until(55);
  localVia = 'udp';
  until(89);
  expect(relayProbes).toEqual([0]);
  until(90);
  expect(relayProbes).toEqual([0, 90]);

  until(149);
  expect(relayProbes).toEqual([0, 90]);
  until(150);
  expect(relayProbes).toEqual([0, 90, 150]);

  until(155);
  currentPath = 'relay';
  until(165);
  currentPath = 'direct';
  until(289);
  expect(relayProbes).toEqual([0, 90, 150]);
  until(290);
  expect(relayProbes).toEqual([0, 90, 150, 290]);

  until(295);
  currentPath = 'relay';
  until(425);
  currentPath = 'direct';
  until(459);
  expect(relayProbes).toEqual([0, 90, 150, 290]);
  until(460);
  expect(relayProbes).toEqual([0, 90, 150, 290, 460]);
  router.stop();
});

it('compares both paths by idle round trips: ignores a short spike under frequent reads, holds the route while busy, and switches after a confirmed idle slowdown', () => {
  fakeTimers();
  const t0 = performance.now();
  const sec = () => Math.round((performance.now() - t0) / 1000);
  const direct = { address: '198.51.100.1', port: 41000 };
  let relayRtt = 90;
  let bytesPerSecond = 1_000;
  let wire = 0;
  const preferRelay: Array<[number, boolean]> = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => 'relay',
    directAddress: () => null,
    activeRttMs: () => relayRtt,
    relayAddress: () => 'relay-link',
    probe: () => undefined,
    measure: () => undefined,
    setPreferRelay: (prefer) => { preferRelay.push([sec(), prefer]); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
    wireBytes: () => wire,
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);
  router.onProbeRtt(direct, false, 298_000);
  expect(preferRelay).toEqual([[0, true]]);

  for (let half = 1; half <= 1_460; half++) {
    const s = half / 2;
    if (s === 130) relayRtt = 700;
    if (s === 142) relayRtt = 90;
    if (s === 195) bytesPerSecond = 1_000_000;
    if (s === 200) relayRtt = 400;
    if (s === 500) { bytesPerSecond = 1_000; relayRtt = 90; }
    if (s === 600) relayRtt = 400;
    if (s === 632) bytesPerSecond = 1_000_000;
    if (s === 700) bytesPerSecond = 1_000;
    wire += bytesPerSecond / 2;
    vi.advanceTimersByTime(500);
    router.pathMetrics();
    if (s % 30 === 0) router.onProbeRtt(direct, false, 298_000);
    if (s === 700) expect(preferRelay).toEqual([[0, true]]);
  }
  expect(preferRelay).toEqual([[0, true], [720, false]]);
  router.stop();
});

it('compares direct round trips only on the direct address a switch would use', () => {
  fakeTimers();
  const t0 = performance.now();
  const sec = () => Math.round((performance.now() - t0) / 1000);
  const fast = { address: '192.0.2.10', port: 41000 };
  const slow = { address: '198.51.100.1', port: 41000 };
  const directProbes: Array<[number, string]> = [];
  const preferRelay: Array<[number, boolean]> = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => 'relay',
    directAddress: () => null,
    activeRttMs: () => 90,
    relayAddress: () => 'relay-link',
    probe: (address) => { if (typeof address !== 'string') directProbes.push([sec(), address.address]); },
    measure: () => undefined,
    setPreferRelay: (prefer) => { preferRelay.push([sec(), prefer]); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([fast, slow]);
  router.onProbeRtt('relay-link', true, 90_000);
  router.onProbeRtt(fast, false, 10_000);
  expect(directProbes).toEqual([[0, '192.0.2.10']]);

  vi.advanceTimersByTime(15_000);
  router.onProbeRtt(slow, false, 300_000);
  vi.advanceTimersByTime(15_000);
  expect(directProbes).toEqual([[0, '192.0.2.10']]);
  expect(preferRelay).toEqual([[30, true]]);
  router.stop();
});

it('escalates probe-supported relay UDP backoff across short flaps, resets only after sustained multi-window progress or networkChanged', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(31), key: new Uint8Array(32).fill(32), probe: true };
  const memberHash = udpRelayPeerHash('member');
  let answerProbes = false;
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, sent, registrations } = open(credentials, { relayedSendCounters: () => ({ ...counters }) });
  let cursor = 0;
  const pump = () => {
    const batch = sent.slice(cursor);
    cursor = sent.length;
    for (const packet of batch) {
      const reg = verifyUdpRegister(packet, credentials.key);
      if (reg) {
        const proven = !!reg.cookie && Buffer.from(reg.cookie).equals(COOKIE);
        path.intercept(encodeUdpRegisterAck(credentials, reg.counter, proven, COOKIE));
        continue;
      }
      const probe = verifyUdpProbe(packet, credentials.key);
      if (probe && answerProbes) {
        path.intercept(encodeUdpProbeAck(credentials, probe.counter, probe.size));
      }
    }
  };
  const step = (ms: number) => { for (let t = 0; t < ms; t += 250) { vi.advanceTimersByTime(250); pump(); } };
  const reply = () => path.intercept(encodeUdpDown(credentials.key, memberHash, Uint8Array.of(9)));

  await vi.waitFor(() => expect(registrations().length).toBeGreaterThanOrEqual(1));
  pump(); pump();

  for (let tier = 0; tier < RELAY_UDP_PROBE_COOLDOWNS_MS.length; tier++) {
    answerProbes = false;
    if (tier > 0) {
      step(4_000);
      path.noteStall(); path.noteStall();
    }
    step(3_000);
    expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[tier] });

    answerProbes = true;
    step(RELAY_UDP_PROBE_COOLDOWNS_MS[tier] + 1_000);
    expect(path.suspension).toBeNull();
    expect(path.send('member', new Uint8Array(1_200))).toBe(true);
    for (let s = 0; s < 10; s++) {
      step(1_000);
      path.send('member', new Uint8Array(1_200));
      counters.sent += 2;
      counters.acknowledgedBytes += 2_400;
      reply();
    }
  }

  for (let s = 0; s < 65; s++) {
    step(1_000);
    path.send('member', new Uint8Array(1_200));
    counters.sent += 2;
    counters.acknowledgedBytes += 2_400;
    reply();
  }
  answerProbes = false;
  step(4_000);
  path.noteStall(); path.noteStall();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });

  answerProbes = true;
  step(RELAY_UDP_PROBE_COOLDOWNS_MS[0] + 1_000);
  answerProbes = false;
  step(4_000);
  path.noteStall(); path.noteStall();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[1] });

  path.networkChanged();
  expect(path.suspension).toBeNull();
  pump(); pump();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });
});

it('refuses to reset relay UDP backoff on degraded high-retransmit windows or fewer than 3 distinct healthy windows', async () => {
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, step, reply } = await upWithAckingRelay(33, { relayedSendCounters: () => ({ ...counters }) });
  const tripUnacked = () => {
    for (let i = 0; i < 6; i++) {
      step(1_000);
      reply();
      path.send('member', new Uint8Array(1_200));
      counters.sent += 4;
      counters.retransmitted += 2;
    }
  };
  const healthyBurst = (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      step(1_000);
      reply();
      path.send('member', new Uint8Array(1_200));
      counters.sent += 4;
      counters.acknowledgedBytes += 4_800;
    }
  };

  tripUnacked();
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  healthyBurst(6);
  step(58_000);
  healthyBurst(2);
  tripUnacked();
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[1] });

  step(RELAY_UDP_DATA_COOLDOWNS_MS[1]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  healthyBurst(11);
  step(50_000);
  step(1_000);
  reply();
  path.send('member', new Uint8Array(1_200));
  counters.sent += 12;
  counters.retransmitted += 6;
  counters.acknowledgedBytes += 600;
  healthyBurst(6);
  tripUnacked();
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[2] });
});

it('keeps the probe retry and deadline fixed when a faster registration ACK arrives mid-probe', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(39), key: new Uint8Array(32).fill(40), probe: true };
  const { path, sent, registrations } = open(credentials);
  const probes = () => sent.map(packet => verifyUdpProbe(packet, credentials.key)).filter(probe => probe !== null);

  await vi.waitFor(() => expect(registrations()).toHaveLength(1));
  vi.advanceTimersByTime(2_100);
  const slow = registrations()[0]!;
  const fast = registrations().at(-1)!;
  expect(fast.counter).toBeGreaterThan(slow.counter);
  path.intercept(encodeUdpRegisterAck(credentials, slow.counter, true, COOKIE));
  expect(probes()).toHaveLength(1);
  expect(path.rttMs).toBeNull();
  expect(path.recentRttMs).toBeGreaterThanOrEqual(1_000);

  path.intercept(encodeUdpRegisterAck(credentials, fast.counter, true, COOKIE));
  const fastRtt = path.recentRttMs;
  expect(fastRtt).toBeLessThan(500);
  vi.advanceTimersByTime(2_100);
  expect(probes()).toHaveLength(1);
  vi.advanceTimersByTime(1_100);
  expect(path.suspension).toBeNull();
  expect(probes().length).toBeGreaterThan(1);

  const probe = probes()[0]!;
  path.intercept(encodeUdpProbeAck(credentials, probe.counter, probe.size));
  expect(path.up).toBe(true);
  expect(path.rttMs).toBe(fastRtt);
  expect(path.recentRttMs).toBe(fastRtt);
  path.networkChanged();
  expect(path.recentRttMs).toBeNull();
});

it('keeps the newer probe RTT when an older registration ACK arrives after it', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(41), key: new Uint8Array(32).fill(42), probe: true };
  const { path, sent, registrations } = open(credentials);

  await vi.waitFor(() => expect(registrations()).toHaveLength(1));
  vi.advanceTimersByTime(2_100);
  const first = registrations()[0]!;
  const pending = registrations().at(-1)!;
  expect(pending.counter).toBeGreaterThan(first.counter);
  path.intercept(encodeUdpRegisterAck(credentials, first.counter, true, COOKIE));
  const probe = verifyUdpProbe(sent.at(-1)!, credentials.key)!;
  vi.advanceTimersByTime(100);
  path.intercept(encodeUdpProbeAck(credentials, probe.counter, probe.size));
  expect(path.rttMs).toBe(100);

  vi.advanceTimersByTime(700);
  expect(performance.now() - pending.at).toBeGreaterThan(500);
  path.intercept(encodeUdpRegisterAck(credentials, pending.counter, true, COOKIE));
  expect(path.verifiedAt).toBe(performance.now());
  expect(path.rttMs).toBe(100);
  expect(path.recentRttMs).toBe(100);

  const fresh = registrations().at(-1)!;
  expect(fresh.counter).toBeGreaterThan(pending.counter);
  path.intercept(encodeUdpRegisterAck(credentials, fresh.counter, true, COOKIE));
  expect(path.recentRttMs).toBe(Math.round(performance.now() - fresh.at));
  expect(path.recentRttMs).toBeGreaterThan(500);
});

it('adapts probe timeout and requires two degraded windows before suspending on ~1000ms high-RTT links', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(35), key: new Uint8Array(32).fill(36), probe: true };
  const memberHash = udpRelayPeerHash('member');
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, sent, registrations } = open(credentials, { relayedSendCounters: () => ({ ...counters }) });
  let cursor = 0;
  const delayedReplies: Array<{ at: number; packet: Uint8Array }> = [];
  let probeDelayMs = 3_200;
  let answerProbes = true;
  const pump = () => {
    const now = performance.now();
    const batch = sent.slice(cursor);
    cursor = sent.length;
    for (const packet of batch) {
      const reg = verifyUdpRegister(packet, credentials.key);
      if (reg) {
        const proven = !!reg.cookie && Buffer.from(reg.cookie).equals(COOKIE);
        delayedReplies.push({ at: now + 1_000, packet: encodeUdpRegisterAck(credentials, reg.counter, proven, COOKIE) });
        continue;
      }
      const probe = verifyUdpProbe(packet, credentials.key);
      if (probe && answerProbes) {
        delayedReplies.push({ at: now + probeDelayMs, packet: encodeUdpProbeAck(credentials, probe.counter, probe.size) });
      }
    }
    for (let i = delayedReplies.length - 1; i >= 0; i--) {
      if (delayedReplies[i]!.at <= now) {
        const due = delayedReplies.splice(i, 1)[0]!;
        path.intercept(due.packet);
      }
    }
  };
  const step = (ms: number) => { for (let t = 0; t < ms; t += 250) { vi.advanceTimersByTime(250); pump(); } };

  await vi.waitFor(() => expect(registrations().length).toBeGreaterThanOrEqual(1));
  pump();
  step(2_500);
  step(2_750);
  expect(path.suspension).toBeNull();
  step(1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(1_200))).toBe(true);
  expect(path.rttMs).toBeGreaterThanOrEqual(1_000);

  const legacyCreds: UdpRelayCredentials = { session: new Uint8Array(8).fill(37), key: new Uint8Array(32).fill(38) };
  const highRttCounters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const legacy = open(legacyCreds, { relayedSendCounters: () => ({ ...highRttCounters }) });
  let legacyCursor = 0;
  const legacyReplies: Array<{ at: number; packet: Uint8Array }> = [];
  const pumpLegacy = () => {
    const now = performance.now();
    const batch = legacy.sent.slice(legacyCursor);
    legacyCursor = legacy.sent.length;
    for (const packet of batch) {
      const reg = verifyUdpRegister(packet, legacyCreds.key);
      if (reg) {
        const proven = !!reg.cookie && Buffer.from(reg.cookie).equals(COOKIE);
        legacyReplies.push({ at: now + 1_000, packet: encodeUdpRegisterAck(legacyCreds, reg.counter, proven, COOKIE) });
      }
    }
    for (let i = legacyReplies.length - 1; i >= 0; i--) {
      if (legacyReplies[i]!.at <= now) {
        const due = legacyReplies.splice(i, 1)[0]!;
        legacy.path.intercept(due.packet);
      }
    }
  };
  const stepLegacy = (ms: number) => { for (let t = 0; t < ms; t += 250) { vi.advanceTimersByTime(250); pumpLegacy(); } };
  await vi.waitFor(() => expect(legacy.registrations().length).toBeGreaterThanOrEqual(1));
  pumpLegacy();
  stepLegacy(2_250);
  expect(legacy.path.send('member', new Uint8Array(100))).toBe(true);
  expect(legacy.path.rttMs).toBeGreaterThanOrEqual(1_000);

  for (let i = 0; i < 6; i++) {
    stepLegacy(1_000);
    legacy.path.intercept(encodeUdpDown(legacyCreds.key, memberHash, Uint8Array.of(1)));
    legacy.path.send('member', new Uint8Array(1_200));
    highRttCounters.sent += 3;
    highRttCounters.retransmitted += 2;
  }
  expect(legacy.path.suspension).toBeNull();
  for (let i = 0; i < 6; i++) {
    stepLegacy(1_000);
    legacy.path.intercept(encodeUdpDown(legacyCreds.key, memberHash, Uint8Array.of(1)));
    legacy.path.send('member', new Uint8Array(1_200));
    highRttCounters.sent += 3;
    highRttCounters.retransmitted += 2;
  }
  expect(legacy.path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});

it('does not let tiny keepalives or one healthy peer veto multi-peer stalls on legacy relay UDP', async () => {
  const idleCounters = new RelaySendCounters();
  const idlePeer = {}, stalledPeer = {};
  const idle = { key: idlePeer, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const stalled = { key: stalledPeer, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const idleCase = await upWithAckingRelay(41, {
    relayedSendCounters: () => idleCounters.sampleDetailed([idle, stalled]),
  });
  for (let i = 0; i < 12; i++) {
    idleCase.step(1_000);
    idleCase.reply();
    idleCase.path.send('member', new Uint8Array(1_200));
    idle.sent += 1; idle.acknowledgedBytes += 100;
    stalled.sent += 4; stalled.retransmitted += 4;
  }
  expect(idleCase.path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  const multiCounters = new RelaySendCounters();
  const healthyKey = {}, bad1Key = {}, bad2Key = {};
  const healthy = { key: healthyKey, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const bad1 = { key: bad1Key, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const bad2 = { key: bad2Key, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const multiCase = await upWithAckingRelay(43, {
    relayedSendCounters: () => multiCounters.sampleDetailed([healthy, bad1, bad2]),
  });
  for (let i = 0; i < 6; i++) {
    multiCase.step(1_000);
    multiCase.reply();
    multiCase.path.send('member', new Uint8Array(1_200));
    healthy.sent += 4; healthy.acknowledgedBytes += 4_800;
    bad1.sent += 4; bad1.retransmitted += 4;
  }
  multiCase.path.noteStall('home-mini');
  multiCase.path.noteStall('home-mini');
  expect(multiCase.path.suspension).toBeNull();
  multiCase.path.noteStall('magi-mini');
  expect(multiCase.path.suspension).toEqual({ reason: 'request-timeouts', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  const twoBadCounters = new RelaySendCounters();
  const h2 = { key: {}, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const b1 = { key: {}, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const b2 = { key: {}, relay: true, retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const twoBadCase = await upWithAckingRelay(45, {
    relayedSendCounters: () => twoBadCounters.sampleDetailed([h2, b1, b2]),
  });
  for (let i = 0; i < 12; i++) {
    twoBadCase.step(1_000);
    twoBadCase.reply();
    twoBadCase.path.send('member', new Uint8Array(1_200));
    h2.sent += 4; h2.acknowledgedBytes += 4_800;
    b1.sent += 4; b1.retransmitted += 4;
    b2.sent += 4; b2.retransmitted += 4;
  }
  expect(twoBadCase.path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});

it('keeps a healthy multi-IP relay UDP address across DNS round-robin and rotates to an alternate after suspension', async () => {
  expect(selectRelayServerAddress(null, ['106.15.77.85', '47.102.146.103'], false)).toBe('106.15.77.85');
  expect(selectRelayServerAddress('106.15.77.85', ['47.102.146.103', '106.15.77.85'], false)).toBe('106.15.77.85');
  const step1 = selectRelayServerAddress('106.15.77.85', ['106.15.77.85', '47.102.146.103', '198.51.100.7'], true);
  const step2 = selectRelayServerAddress(step1, ['47.102.146.103', '106.15.77.85', '198.51.100.7'], true);
  const step3 = selectRelayServerAddress(step2, ['198.51.100.7', '47.102.146.103', '106.15.77.85'], true);
  expect(new Set([step1, step2, step3])).toEqual(new Set(['106.15.77.85', '47.102.146.103', '198.51.100.7']));
  expect(step3).toBe('106.15.77.85');
  expect(selectRelayServerAddress('106.15.77.85', ['198.51.100.7'], false)).toBe('198.51.100.7');

  expect(await resolveUdpHosts('relay.example.test', {
    systemLookupAll: async () => ['106.15.77.85', '47.102.146.103', '106.15.77.85'],
  })).toEqual(['106.15.77.85', '47.102.146.103']);
  expect(await resolveUdpHosts('fake-ip-multi.example.test', {
    systemLookupAll: async () => ['198.18.0.42'],
    resolveAllReal: async () => ['43.133.149.152', '129.226.153.55', '43.133.149.152'],
  })).toEqual(['43.133.149.152', '129.226.153.55']);

  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(51), key: new Uint8Array(32).fill(52) };
  let candidates = ['106.15.77.85', '47.102.146.103'];
  const packets: { address: string; bytes: Uint8Array }[] = [];
  let cursor = 0;
  const { path } = open(credentials, {
    server: 'agent-net-stun.example.test:3479',
    resolveHost: undefined,
    resolveHosts: async () => candidates,
    sendUdp: (to, bytes) => { packets.push({ address: to.address, bytes }); },
  });
  const answerRegisters = () => {
    const batch = packets.slice(cursor);
    cursor = packets.length;
    for (const pkt of batch) {
      const reg = verifyUdpRegister(pkt.bytes, credentials.key);
      if (reg) path.intercept(encodeUdpRegisterAck(credentials, reg.counter, true, COOKIE));
    }
  };
  await vi.advanceTimersByTimeAsync(0);
  answerRegisters();
  expect(path.up).toBe(true);
  expect(packets.at(-1)?.address).toBe('106.15.77.85');

  candidates = ['47.102.146.103', '106.15.77.85'];
  for (let i = 0; i < 310; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    answerRegisters();
  }
  expect(path.up).toBe(true);
  expect(packets.every((p) => p.address === '106.15.77.85')).toBe(true);

  path.noteStall('home-mini');
  path.noteStall('magi-mini');
  expect(path.suspension).toEqual({ reason: 'request-timeouts', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  for (let i = 0; i < 35; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    answerRegisters();
  }
  expect(packets.at(-1)?.address).toBe('47.102.146.103');
});

it('switches stalled direct connections back to relay temporarily and restores direct after cooldown', () => {
  fakeTimers();
  let currentPath: 'direct' | 'relay' = 'direct';
  const direct = { address: '198.51.100.1', port: 41000 };
  const probes: Array<DirectAddress | string> = [];
  const preferRelayCalls: boolean[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? direct : null),
    activeRttMs: () => (currentPath === 'relay' ? 200 : null),
    relayAddress: () => 'relay-link',
    probe: (address) => { probes.push(address); },
    measure: () => undefined,
    setPreferRelay: (prefer) => { preferRelayCalls.push(prefer); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);

  expect(router.onDirectStalled()).toBe(true);
  expect(router.effectivePreferRelay()).toBe(true);
  expect(preferRelayCalls.at(-1)).toBe(true);
  expect(probes).toContain('relay-link');

  currentPath = 'relay';
  vi.advanceTimersByTime(30_000);
  expect(router.effectivePreferRelay()).toBe(false);
  expect(preferRelayCalls.at(-1)).toBe(false);
  router.stop();
});

it('reapplies route preference on port when local network change clears an active direct-stall hold', () => {
  fakeTimers();
  let currentPath: 'direct' | 'relay' = 'direct';
  const direct = { address: '198.51.100.11', port: 41000 };
  const probes: Array<DirectAddress | string> = [];
  const measures: Array<DirectAddress | string> = [];
  const preferRelayCalls: boolean[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? direct : null),
    activeRttMs: () => (currentPath === 'relay' ? 200 : null),
    relayAddress: () => 'relay-link',
    probe: (address) => { probes.push(address); },
    measure: (address) => { measures.push(address); },
    setPreferRelay: (prefer) => { preferRelayCalls.push(prefer); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);

  expect(router.onDirectStalled()).toBe(true);
  expect(router.effectivePreferRelay()).toBe(true);
  expect(preferRelayCalls.at(-1)).toBe(true);

  currentPath = 'relay';
  vi.advanceTimersByTime(5_000);
  router.onLocalNetworkChanged();
  expect(router.effectivePreferRelay()).toBe(false);
  expect(preferRelayCalls.at(-1)).toBe(false);
  expect(measures).toContainEqual(direct);

  router.onProbeRtt(direct, false, 12_000);
  expect(probes).toContainEqual(direct);
  router.stop();
});

it('preserves active direct-stall relay fallback when local network change arrives while still on direct', () => {
  fakeTimers();
  let currentPath: 'direct' | 'relay' = 'direct';
  const direct = { address: '198.51.100.12', port: 41000 };
  const probes: Array<DirectAddress | string> = [];
  const preferRelayCalls: boolean[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? direct : null),
    activeRttMs: () => (currentPath === 'relay' ? 200 : null),
    relayAddress: () => 'relay-link',
    probe: (address) => { probes.push(address); },
    measure: () => undefined,
    setPreferRelay: (prefer) => { preferRelayCalls.push(prefer); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);

  expect(router.onDirectStalled()).toBe(true);
  expect(preferRelayCalls).toEqual([true]);
  probes.length = 0;

  vi.advanceTimersByTime(1_000);
  router.onLocalNetworkChanged();
  expect(router.effectivePreferRelay()).toBe(true);
  expect(preferRelayCalls).toEqual([true]);
  expect(probes).toEqual(['relay-link']);

  currentPath = 'relay';
  router.onLocalNetworkChanged();
  expect(router.effectivePreferRelay()).toBe(false);
  expect(preferRelayCalls).toEqual([true, false]);
  router.stop();
});

it('clears direct-stall hold and does not probe relay on network change after peer prefers direct', () => {
  fakeTimers();
  const direct = { address: '198.51.100.13', port: 41000 };
  const probes: Array<DirectAddress | string> = [];
  const preferRelayCalls: boolean[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => 'direct',
    directAddress: () => direct,
    activeRttMs: () => null,
    relayAddress: () => 'relay-link',
    probe: (address) => { probes.push(address); },
    measure: () => undefined,
    setPreferRelay: (prefer) => { preferRelayCalls.push(prefer); },
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);

  expect(router.onDirectStalled()).toBe(true);
  expect(preferRelayCalls).toEqual([true]);
  probes.length = 0;

  router.onPeerPreference({ pathPreference: 'direct' });
  expect(router.effectivePreferRelay()).toBe(false);
  expect(preferRelayCalls).toEqual([true, false]);

  vi.advanceTimersByTime(1_000);
  router.onLocalNetworkChanged();
  expect(router.effectivePreferRelay()).toBe(false);
  expect(probes).toEqual([]);
  expect(preferRelayCalls).toEqual([true, false]);

  router.onPeerPreference({ pathPreference: 'auto' });
  expect(router.effectivePreferRelay()).toBe(false);
  expect(preferRelayCalls.at(-1)).toBe(false);
  router.stop();
});

it('breaks sticky peer auto-prefer-relay when local direct measurements are clearly faster than relay', () => {
  fakeTimers();
  const direct = { address: '198.51.100.2', port: 41000 };
  const controls: string[] = [];
  const probes: Array<DirectAddress | string> = [];
  const measures: Array<DirectAddress | string> = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => 'relay',
    directAddress: () => null,
    activeRttMs: () => 520,
    relayAddress: () => 'relay-link',
    probe: (address) => { probes.push(address); },
    measure: (address) => { measures.push(address); },
    setPreferRelay: () => undefined,
    writeControl: (line) => { controls.push(line); },
    localRelayVia: () => 'udp',
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);
  router.onPeerPreference({ pathPreference: 'auto', autoRelay: true });
  expect(router.effectivePreferRelay()).toBe(true);

  router.onProbeRtt('relay-link', true, 520_000);
  router.onProbeRtt(direct, false, 280_000);
  expect(controls.some((line) => line.includes('"reevaluateAuto":true'))).toBe(true);

  vi.advanceTimersByTime(125_000);
  router.onProbeRtt('relay-link', true, 520_000);
  router.onProbeRtt(direct, false, 280_000);
  vi.advanceTimersByTime(6_000);
  router.onProbeRtt(direct, false, 280_000);
  expect(router.effectivePreferRelay()).toBe(false);
  expect(probes).toContainEqual(direct);
  router.stop();
});

it('triggers standby measurement on peer reevaluateAuto hint and escalates auto-switch cooldown on repeated flips', () => {
  fakeTimers();
  const direct = { address: '198.51.100.3', port: 41000 };
  let relayRtt = 250;
  let directRtt = 310;
  const measures: Array<DirectAddress | string> = [];
  const events: string[] = [];
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => 'relay',
    directAddress: () => null,
    activeRttMs: () => relayRtt,
    relayAddress: () => 'relay-link',
    probe: () => undefined,
    measure: (address) => { measures.push(address); },
    setPreferRelay: () => undefined,
    writeControl: () => undefined,
    localRelayVia: () => 'udp',
    onRouteEvent: (event) => { if (event.kind === 'auto-switch') events.push(event.to); },
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  router.setCandidates([direct]);
  router.onProbeRtt(direct, false, directRtt * 1_000);
  expect(events).toEqual(['relay']);

  const beforeHint = measures.length;
  router.onPeerPreference({ reevaluateAuto: true });
  expect(measures.length).toBeGreaterThan(beforeHint);

  vi.advanceTimersByTime(31_000);
  directRtt = 240;
  router.onProbeRtt(direct, false, directRtt * 1_000);
  vi.advanceTimersByTime(6_000);
  router.onProbeRtt(direct, false, directRtt * 1_000);
  expect(events).toEqual(['relay', 'direct']);

  vi.advanceTimersByTime(35_000);
  directRtt = 310;
  router.onProbeRtt(direct, false, directRtt * 1_000);
  vi.advanceTimersByTime(6_000);
  router.onProbeRtt(direct, false, directRtt * 1_000);
  expect(events).toEqual(['relay', 'direct']);

  vi.advanceTimersByTime(30_000);
  router.onProbeRtt(direct, false, directRtt * 1_000);
  vi.advanceTimersByTime(6_000);
  router.onProbeRtt(direct, false, directRtt * 1_000);
  expect(events).toEqual(['relay', 'direct', 'relay']);
  router.stop();
});

it('scales relay UDP unacked tolerance under high RTT to avoid transient 4s drops', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(61), key: new Uint8Array(32).fill(62) };
  const { path, sent } = open(credentials);
  await vi.advanceTimersByTimeAsync(0);
  const firstReg = verifyUdpRegister(sent[0]!, credentials.key)!;
  vi.advanceTimersByTime(750);
  path.intercept(encodeUdpRegisterAck(credentials, firstReg.counter, true, COOKIE));
  expect(path.up).toBe(true);
  expect(path.rttMs).toBe(750);
  expect(sent.length).toBeGreaterThanOrEqual(2);
  const secondReg = verifyUdpRegister(sent[1]!, credentials.key)!;
  vi.advanceTimersByTime(750);
  path.intercept(encodeUdpRegisterAck(credentials, secondReg.counter, true, COOKIE));

  const beforeKeepalive = sent.length;
  vi.advanceTimersByTime(15_000);
  expect(sent.length).toBeGreaterThan(beforeKeepalive);
  vi.advanceTimersByTime(4_500);
  expect(path.up).toBe(true);
  vi.advanceTimersByTime(2_000);
  expect(path.up).toBe(false);
});

it.each([false, true])('does not choose a now slower relay using an earlier 625 ms sample (network changed: %s)', changed => {
  let now = 0;
  let latency = 625;
  const direct = { address: '192.0.2.1', port: 41000 };
  const router = new PathRouter<string>({
    closed: () => false, path: () => 'relay', directAddress: () => null, relayAddress: () => 'relay',
    activeRttMs: () => latency, probe() {}, measure() {}, setPreferRelay() {}, writeControl() {},
  }, 10_000, () => now, () => 0.5);
  try {
    router.pathMetrics();
    now += 2000;
    if (changed) router.onLocalNetworkChanged();
    latency = 1849;
    router.onProbeRtt(direct, false, 967000);
    expect(router.effectivePreferRelay()).toBe(false);
    latency = 300;
    now += 6000;
    router.onProbeRtt(direct, false, 967000);
    now += 6000;
    router.onProbeRtt(direct, false, 967000);
    expect(router.effectivePreferRelay()).toBe(true);
  } finally { router.stop(); }
});

it('backs off direct-stall relay hold progressively and preserves auto-switch hysteresis across repeated UDP-to-WS flaps', () => {
  fakeTimers();
  let currentPath: 'direct' | 'relay' = 'direct';
  let localVia: 'udp' | 'websocket' = 'udp';
  const direct = { address: '198.51.100.44', port: 41000 };
  const port: PathRoutePort<string> = {
    closed: () => false,
    path: () => currentPath,
    directAddress: () => (currentPath === 'direct' ? direct : null),
    activeRttMs: () => (currentPath === 'relay' ? 12 : 40),
    relayAddress: () => 'relay-link',
    probe: () => undefined,
    measure: () => undefined,
    setPreferRelay: () => undefined,
    writeControl: () => undefined,
    localRelayVia: () => localVia,
  };
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  try {
    router.start();
    router.setCandidates([direct]);

    expect(router.onDirectStalled()).toBe(true);
    expect(router.effectivePreferRelay()).toBe(true);
    currentPath = 'relay';
    vi.advanceTimersByTime(30_000);
    expect(router.effectivePreferRelay()).toBe(false);

    currentPath = 'direct';
    router.observePath('direct');
    vi.advanceTimersByTime(5_000);
    expect(router.onDirectStalled()).toBe(true);
    currentPath = 'relay';
    vi.advanceTimersByTime(30_000);
    expect(router.effectivePreferRelay()).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(router.effectivePreferRelay()).toBe(false);

    router.onProbeRtt(direct, false, 100_000);
    router.onProbeRtt('relay-link', true, 10_000);
    vi.advanceTimersByTime(6_000);
    router.onProbeRtt(direct, false, 100_000);
    expect(router.effectivePreferRelay()).toBe(true);

    localVia = 'udp';
    router.announceRelayVia();
    vi.advanceTimersByTime(5_000);
    localVia = 'websocket';
    router.announceRelayVia();
    localVia = 'udp';
    router.announceRelayVia();
    vi.advanceTimersByTime(5_000);
    localVia = 'websocket';
    router.announceRelayVia();

    router.onProbeRtt(direct, false, 10_000);
    vi.advanceTimersByTime(6_000);
    router.onProbeRtt(direct, false, 10_000);
    expect(router.effectivePreferRelay()).toBe(true);
  } finally {
    router.stop();
  }
});

it('suspends relay UDP with progressive backoff after repeated unacked flaps within two minutes', async () => {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(71), key: new Uint8Array(32).fill(72) };
  const sent: Buffer[] = [];
  const path = new RelayUdpPath({
    sendUdp: (_to, datagram) => { sent.push(Buffer.from(datagram)); },
    server: '203.0.113.77:3478',
    credentials: () => credentials,
    peers: () => ['peer-a'],
    deliver: () => undefined,
    resolveHost: async () => '203.0.113.77',
  });
  paths.push(path);
  await vi.advanceTimersByTimeAsync(0);

  const ackLatest = () => {
    const latest = verifyUdpRegister(sent.at(-1)!, credentials.key)!;
    path.intercept(encodeUdpRegisterAck(credentials, latest.counter, true, COOKIE));
  };

  ackLatest();
  expect(path.up).toBe(true);
  vi.advanceTimersByTime(1_000);

  for (let flap = 0; flap < 3; flap++) {
    vi.advanceTimersByTime(15_000);
    vi.advanceTimersByTime(5_000);
    expect(path.up).toBe(false);
    if (flap < 2) {
      ackLatest();
      expect(path.up).toBe(true);
      vi.advanceTimersByTime(1_000);
    }
  }

  expect(path.suspension).toMatchObject({ reason: 'unacked-sends' });
  expect(path.suspension!.cooldownMs).toBeGreaterThanOrEqual(30_000);
  ackLatest();
  expect(path.up).toBe(false);

  path.networkChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(path.suspension).toBeNull();
});

it('stops sending and accepting old UDP datagrams as soon as the relay credentials change', async () => {
  fakeTimers();
  const first = { session: Buffer.alloc(8, 1), key: Buffer.alloc(32, 2) };
  const second = { session: Buffer.alloc(8, 3), key: Buffer.alloc(32, 4) };
  let active = first;
  const deliver = vi.fn();
  const { path, sent } = open(first, { credentials: () => active, deliver });
  await vi.advanceTimersByTimeAsync(500);
  const ack = verifyUdpRegister(sent.at(-1)!, first.key)!;
  path.intercept(encodeUdpRegisterAck(first, ack.counter, true, COOKIE));
  const down = encodeUdpDown(first.key, udpRelayPeerHash('member'), Buffer.alloc(500, 5));
  path.intercept(down);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(path.up).toBe(true);
  active = second;
  expect(path.send('member', Buffer.alloc(500))).toBe(false);
  path.intercept(down);
  expect(deliver).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(500);
  const renewed = verifyUdpRegister(sent.at(-1)!, second.key)!;
  path.intercept(encodeUdpRegisterAck(second, renewed.counter, true, COOKIE));
  expect(path.send('member', Buffer.alloc(500))).toBe(true);
  expect(verifyUdpUp(sent.at(-1)!, second.key)).toBeTruthy();
  path.close();
  expect(vi.getTimerCount()).toBe(0);
});
