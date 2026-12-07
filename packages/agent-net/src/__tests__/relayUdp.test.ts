/**
 * 测试价值
 * - 生产入口与结果：RelayUdpPath 是 transport.ts 决定中转数据报走 UDP 还是 WebSocket 的地方：`intercept` 认领的包不再
 *   交给核心，`send` 返回 false 时改走 WebSocket，登记包里的「收得到」和地址凭证决定中转往下发走哪条路。
 * - Bug／规则依据：2026-11-14 初版中转 UDP 的类型字节 0xA1–0xA4 与核心数据包首字节 0xA0–0xBF（`101` + 逐包确认位 +
 *   连接号高 4 位，见 agent-net-core/src/wire.rs、secure.rs）重叠，连接号高 4 位为 1–4 的直连包会被当成中转包丢掉。
 *   同版初稿要 40 秒没确认才判断 UDP 不通，中转也要 45 秒才退回 WebSocket，期间两个方向都往收不到的地方发
 *   （docs/dev-rules/remote-and-mobile-adaptation.md「中转数据报走 UDP」的故障半径三问）。
 *   2026-11-17 审查：重放或晚到的旧确认会让本机以为 UDP 还通；中转要地址凭证后，换了地址的设备要马上带上新凭证；
 *   中转地址启动时解析失败就一直不再解析。
 *   2026-11-18 用户要求：中转走 UDP 时远程连接页显示 UDP 的往返（`rttMs`，登记到确认），原来显示的是 WebSocket 心跳的。
 *   2026-11-22：VPN 透明代理接管了到中继 UDP 端口的流量，登记照常确认、会话数据几个小时一个都没回来，本机一直不退回
 *   WebSocket，与同账号所有设备的会话都超时；关掉 VPN 立即恢复。
 * - 覆盖缺口：中转集成测试只验证中转一侧；压测只交换公网地址，不会出现直连包；连接号随机，集成测试不一定撞上。
 * - 最小失败输入：首字节 0xA1 的核心数据包；确认中断 4 秒；一个过期的确认；一个没认定地址的确认；一次解析失败；
 *   一次登记晚 37 毫秒确认（往返要是 37，确认断了以后不再报旧值）；登记一直被确认、数据发了 4 次跨 3 秒却一个都没回来；
 *   对端一直重发（总有数据进来）而本机发往它的请求 60 秒内超时两次；本机只被控、请求一直进得来，自己发出的结果在
 *   中转连接上 5 秒里重传 10 个分片、占发出包数一半（审查 P1：只切控制端，被控端仍沿坏掉的上行回结果）；
 *   一条发过 1000 包、重传过 400 个分片的长期直连切到中转（审查 P2：生命周期累计不该算成最近 5 秒的中转重传）。
 *   2026-11-22 真机（Surge/Clash Fake-IP 透明网关）：系统 DNS 与普通 UDP/53 都把 `agent-net-stun.cindy.com.cn` 解析到
 *   `198.18.0.0/15`，STUN 走 Fake-IP 分配的外部端口与真实 IP 探测对端的 NAT 端口不同，对端在端口受限锥形 NAT 后无法直连。
 *   最小失败输入：`systemLookup` 返回 `198.18.38.213`，`resolveUdpHost` / `StunClient` 须改走真实 IP（拿不到再回退）。
 * - tier：unit；本机约 130 毫秒（假计时器）。
 */
import { afterEach, expect, it, vi } from 'vitest';
import { UDP_RELAY_PROBE_BYTES, encodeUdpDown, encodeUdpProbeAck, encodeUdpRegisterAck, verifyUdpProbe, verifyUdpRegister, verifyUdpUp,
  type UdpRelayCredentials } from '@cindy/agent-net-relay';
import { UDP_RELAY_DOWN, UDP_RELAY_REGISTER_ACK, udpRelayPeerHash } from '@cindy/agent-net-relay/client';
import { RELAY_UDP_DATA_COOLDOWNS_MS, RELAY_UDP_PROBE_COOLDOWNS_MS, RelaySendCounters, RelayUdpPath, type RelayUdpOptions } from '../relayUdp.js';
import { StunClient, isFakeIp, parseDohIpv4, resolveUdpHost } from '../stun.js';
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
  // 核心：握手 0x81–0x83（`100`），数据包 0xA0–0xBF（`101`）；STUN：首字节高两位为 0。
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
  // 刚通就马上告诉中继收得到，并带上中继给的地址凭证。
  expect(registrations().at(-1)).toMatchObject({ receiving: true, cookie: COOKIE });
  const lastAck = ackLatest();
  expect(path.send('member', datagram)).toBe(true);

  // 正在发数据：每 2–3 秒刷新一次登记；之后确认不再回来。
  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(true);
  expect(registrations().length).toBeGreaterThan(2);
  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(true);
  vi.advanceTimersByTime(3_000);
  expect(path.send('member', datagram)).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(registrations().at(-1)!.receiving).toBe(false);

  // 重放的旧确认、扣下来超过 4 秒才放的确认都不能让 UDP 看起来又通了（后面那次登记才发出 3.5 秒，认了就会显示通）。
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
  // 刚通马上又登记一次（带「收得到」）；它 12 毫秒后确认，往返跟着更新。
  expect(registrations()).toHaveLength(2);
  vi.advanceTimersByTime(12);
  path.intercept(encodeUdpRegisterAck(credentials, 2n, true, COOKIE));
  expect(path.rttMs).toBe(12);
  // 之后的保活登记不再被确认：退回 WebSocket，不再报 UDP 的旧往返。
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
  // 空闲保活时 NAT 换了端口：中继没认定新地址，给了新地址的凭证。
  vi.advanceTimersByTime(16_000);
  expect(registrations()).toHaveLength(3);
  const moved = Buffer.alloc(16, 4);
  path.intercept(encodeUdpRegisterAck(credentials, 3n, false, moved));
  expect(registrations()).toHaveLength(4);
  expect(registrations()[3].cookie).toEqual(moved);
  // 带着同一个凭证还没被认定：不来回空转，等下一次定时登记。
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

/** A relay whose UDP port answers every registration at once but never forwards data back (2026-11-22 VPN proxy). */
async function upWithAckingRelay(fill: number, options: Partial<RelayUdpOptions> = {}) {
  fakeTimers();
  const credentials = { session: new Uint8Array(8).fill(fill), key: new Uint8Array(32).fill(fill + 1) };
  const opened = open(credentials, options);
  let inspectedPackets = 0;
  const ackAll = () => {
    // Only decode new packets. A simulated cooldown can span thousands of timer steps.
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
/** The core keeps resending an unanswered packet: three more sends across three seconds. */
function resendUnanswered(path: RelayUdpPath, step: (ms: number) => void) {
  for (let i = 0; i < 3; i++) { step(1_000); path.send('member', new Uint8Array(1_350)); }
}

it('leaves relay UDP when registrations are acked but no data comes back, tells the relay, and retries after a growing cooldown', async () => {
  const { path, registrations, step } = await upWithAckingRelay(3);
  resendUnanswered(path, step);
  // Checked on the 1 s tick: a 4 s silence is acted on within 5 s of the first unanswered send.
  step(2_000);
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'data-silence', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  // While suspended the acks must not bounce registrations back and forth at round-trip speed.
  const before = registrations().length;
  step(10_000);
  expect(registrations().length - before).toBeLessThanOrEqual(1);

  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(registrations().at(-1)!.receiving).toBe(true);

  // Still no data: the next cooldown is longer.
  resendUnanswered(path, step);
  step(2_000);
  expect(path.suspension?.cooldownMs).toBe(RELAY_UDP_DATA_COOLDOWNS_MS[1]);
});

it('stays on relay UDP for an unanswered pure ACK, and while replies keep arriving over UDP or the WebSocket', async () => {
  const { path, step, reply } = await upWithAckingRelay(5);
  // A single packet nobody answers (an ACK-only datagram) is not evidence of a broken path.
  step(10_000);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(path.suspension).toBeNull();

  // Replies coming back over UDP, or relayed over the WebSocket instead, keep UDP in use.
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
  // Peers keep resending, so data arrives; only this side's requests go unanswered (2026-11-22: rx 30 MB, tx 2.6 MB).
  const arriving = () => { for (let i = 0; i < 4; i++) { step(1_000); path.send('member', new Uint8Array(1_350)); reply(); } };
  arriving();
  path.noteStall();
  arriving();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  // Two timeouts more than a minute apart do not count together.
  step(60_000);
  path.noteStall();
  expect(path.suspension).toBeNull();
  path.noteStall();
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'request-timeouts', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);
  // A timeout reported while UDP is not in use is not about UDP.
  path.noteStall();
  expect(path.suspension?.cooldownMs).toBe(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
});

// Unit regression: a peer can keep sending UDP data while every upload times out. Exercise the
// second outage and recovery through the relay path; checking just the first fallback misses the loop.
it('backs off repeated uplink loss despite incoming UDP, then resets after sustained acknowledged traffic', async () => {
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, registrations, step, reply } = await upWithAckingRelay(9, { relayedSendCounters: () => ({ ...counters }) });
  // Requests keep arriving (so the silence check stays clear) and this side never sends a request of its own.
  const receiving = (retransmitted: number, sent: number) => {
    for (let i = 0; i < 6; i++) {
      step(1_000); reply(); path.send('member', new Uint8Array(1_350));
      counters.retransmitted += retransmitted; counters.sent += sent;
    }
  };
  // Lossy but working: 10 resent in 5 s is enough segments, yet only a tenth of what was sent, so UDP stays.
  receiving(2, 20);
  expect(path.suspension).toBeNull();
  // A connection closing makes the sums drop: start counting again rather than reading a negative delta.
  counters.retransmitted = 0; counters.sent = 0;
  step(1_000);
  expect(path.suspension).toBeNull();
  // The results this host sends back are never acknowledged: the core resends half of what it sends.
  receiving(2, 4);
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  // A late UDP datagram and work completed on the fallback WebSocket cannot bless the next UDP attempt.
  reply();
  counters.acknowledgedBytes += 32_000;
  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  // Registration works and the peer keeps sending for longer than the recovery window,
  // but only one old acknowledgement makes it through.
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

  // One healthy window isn't enough. Thirty seconds of confirmed traffic
  // followed by another outage must still advance to the longest cooldown.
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
  // The core's per-connection stats are lifetime totals and survive a path change.
  const onRelay = { key: relayed, relay: true, retransmitted: 3, sent: 100, acknowledgedBytes: 800 };
  const offRelay = { key: direct, relay: false, retransmitted: 400, sent: 1_000, acknowledgedBytes: 4_000 };
  expect(counters.sample([onRelay, offRelay])).toEqual({ retransmitted: 0, sent: 0, acknowledgedBytes: 0 });
  expect(counters.sample([
    { ...onRelay, retransmitted: 4, sent: 120, acknowledgedBytes: 850 },
    { ...offRelay, retransmitted: 410, sent: 1_050, acknowledgedBytes: 5_000 },
  ])).toEqual({ retransmitted: 1, sent: 20, acknowledgedBytes: 50 });
  // The long-lived direct connection falls back to the relay: its 400+ past resends must not land in the window.
  const switched = { ...offRelay, relay: true, retransmitted: 410, sent: 1_060, acknowledgedBytes: 5_100 };
  const steady = { ...onRelay, retransmitted: 4, sent: 140, acknowledgedBytes: 850 };
  expect(counters.sample([steady, switched])).toEqual({ retransmitted: 1, sent: 40, acknowledgedBytes: 50 });
  // From then on its growth on the relay counts; once it leaves the relay it stops counting.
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
  // IPv4 literal and normal DNS answers never touch the DoH path.
  expect(await resolveUdpHost('106.15.77.85', { systemLookup, resolveReal })).toBe('106.15.77.85');
  expect(systemLookup).not.toHaveBeenCalled();
  expect(await resolveUdpHost('stun.example.test', { systemLookup, resolveReal })).toBe('106.15.77.85');
  expect(resolveReal).not.toHaveBeenCalled();

  // Fake-IP triggers real-IP lookup, shared between concurrent STUN + relay UDP calls for the same host.
  let release!: (ip: string | null) => void;
  const concurrentReal = vi.fn(() => new Promise<string | null>((resolve) => { release = resolve; }));
  const fakeLookup = async () => '198.18.38.213';
  const a = resolveUdpHost('agent-net-stun.example.test', { systemLookup: fakeLookup, resolveReal: concurrentReal });
  const b = resolveUdpHost('agent-net-stun.example.test', { systemLookup: fakeLookup, resolveReal: concurrentReal });
  await vi.waitFor(() => expect(concurrentReal).toHaveBeenCalledTimes(1));
  release('47.102.146.103');
  expect(await Promise.all([a, b])).toEqual(['47.102.146.103', '47.102.146.103']);

  // Unreachable DoH or a Fake-IP answer falls back to the system result without breaking private relays.
  expect(await resolveUdpHost('private.lan', { systemLookup: fakeLookup, resolveReal: async () => null })).toBe('198.18.38.213');
  expect(await resolveUdpHost('private.lan', { systemLookup: fakeLookup, resolveReal: async () => '198.19.1.2' })).toBe('198.18.38.213');
});

it('sends STUN binding requests to the resolved real IP instead of a Fake-IP and parses XOR-MAPPED-ADDRESS', async () => {
  const sentTo: Array<{ address: string; port: number }> = [];
  let client!: StunClient;
  client = new StunClient((to, datagram) => {
    sentTo.push(to);
    // Reply with a minimal RFC 5389 Binding Success carrying XOR-MAPPED-ADDRESS = 114.86.77.98:18024.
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

// 自动选路第一性原理规则：优先走明显更快的路径（切中转需快 clamp(25ms, relay*25%, 50ms)，
// 回直连需追近到 <= relay + 15ms），常规切换 30s 冷却，严重劣化（慢 >=2x 且 >=100ms）跳过冷却秒切。tier: unit。
it('selects faster path in auto mode with capped margin, hysteresis, cooldown, and severe-degradation bypass', () => {
  // Missing sample preserves current path
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 220, relayRttMs: null, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: null, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  // Low-RTT direct bias: 10ms gain stays direct; 30ms gain (>=25ms min margin) switches to relay
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 25, relayRttMs: 15, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 45, relayRttMs: 15, msSinceLastSwitch: Infinity })).toBe(true);
  // Mid-RTT: 9ms stays direct; 34ms (>=25ms) switches to relay; 220 vs 86 switches
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 95, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 120, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 220, relayRttMs: 86, msSinceLastSwitch: Infinity })).toBe(true);
  // High-RTT capped margin: relay 160ms -> margin 40ms (not old 1.5x = 240ms); 205ms switches cleanly
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 190, relayRttMs: 160, msSinceLastSwitch: Infinity })).toBe(false);
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 205, relayRttMs: 160, msSinceLastSwitch: Infinity })).toBe(true);
  // Relay 240ms -> margin caps at 50ms; 295ms switches (old 1.5x waited until 360ms)
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 295, relayRttMs: 240, msSinceLastSwitch: Infinity })).toBe(true);
  // Normal cooldown protects against mild flapping
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 60, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS - 1 })).toBe(true);
  // Hysteresis on recovery: direct must get within relay + 15ms
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 110, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 100, relayRttMs: 86, msSinceLastSwitch: AUTO_SWITCH_COOLDOWN_MS })).toBe(false);
  // Severe degradation (>=2x and >=100ms worse) bypasses cooldown immediately in both directions
  expect(decideAutoPreferRelay({ currentPreferRelay: false, directRttMs: 298, relayRttMs: 81, msSinceLastSwitch: 1_000 })).toBe(true);
  expect(decideAutoPreferRelay({ currentPreferRelay: true, directRttMs: 80, relayRttMs: 298, msSinceLastSwitch: 1_000 })).toBe(false);
});

// 测试价值（2026-11-25 治本回归：满尺寸第 1 跳探针与单对端隔离）
// - 生产入口与可观察结果：RelayUdpPath（transport.ts）在支持 udp-relay-probe-v1 时于准入、异常复核与恢复期直测 1350B UDP；
//   不支持探针的旧中继下按连接隔离重传，并允许间歇正常流量重置退避档位。
// - Bug／规则依据：2026-11-25 Lizi 真机日志（50B 登记正常、本机 UDP 健康，但单台经中转对端抖动/离线触发全局 unacked-sends，
//   且空闲窗口清空 healthySince 导致退避一路锁死 1800s WS）。
// - 现有覆盖缺口：原有用例仅测无探针的旧中继全员断流与连续 70s 持续流量，未覆盖满尺寸探针、单对端健康否决与间歇轮询清零。
// - 最小失败输入：1) 50B 登记全通但 1350B 探针被吞（VPN 黑洞）；2) 1350B 探针秒回时出现静默/超时/重传（对端问题）；
//   3) 旧中继下两台经中转设备一台健康、一台重传；4) 间隔 15s 空闲的双向确认跨过 60s。tier: unit（假计时器）。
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

  // VPN swallows 1350B packets while answering 50B registrations: never enters broken UDP, suspends with probe-failed.
  await vi.waitFor(() => expect(registrations().length).toBeGreaterThanOrEqual(1));
  pump(); pump();
  expect(path.send('member', new Uint8Array(100))).toBe(false);
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });
  expect(registrations().at(-1)!.receiving).toBe(false);

  // When probe starts succeeding at cooldown expiry, UDP turns on seamlessly without dumping traffic blindly.
  answerProbes = true;
  step(RELAY_UDP_PROBE_COOLDOWNS_MS[0] + 1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(registrations().at(-1)!.receiving).toBe(true);

  // Wait past PROBE_FRESH_MS, then simulate peer-side silence, timeouts, and retransmits while hop-1 probe succeeds: UDP stays up.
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

  // Now hop 1 actually breaks (VPN enabled mid-session): anomaly triggers probe, probe fails -> switches to WS immediately.
  // Less than STALL_WINDOW_MS (60s) of sustained bidirectional progress passed since the previous suspension,
  // so the probe ACK must NOT have wiped the backoff tier — cooldown escalates to tier 1 (30s).
  answerProbes = false;
  step(4_000);
  path.noteStall(); path.noteStall();
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[1] });
  expect(path.send('member', new Uint8Array(100))).toBe(false);

  // Turning VPN off (networkChanged) immediately clears suspension and re-probes back to UDP within 1s.
  answerProbes = true;
  path.networkChanged();
  expect(path.unackedDurationMs()).toBeLessThan(100);
  step(1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  expect(path.unackedDurationMs()).toBe(0);
  expect(path.verifiedAt).toBeGreaterThan(0);

  // Explicit lightweight probe sends a registration even while idle without suspending UDP.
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

  // Dying peer retransmits 100% with 0 ACK while healthy peer keeps acknowledging cleanly -> hop 1 is healthy, no suspension.
  for (let i = 0; i < 8; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 4; healthy.acknowledgedBytes += 4_800;
    dying.sent += 4; dying.retransmitted += 4;
  }
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  // Even two request timeouts on the dying peer must not suspend legacy relay UDP while the healthy peer is acknowledging.
  path.noteStall();
  path.noteStall();
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);

  // Both peers stop acknowledging (real hop-1 outage) -> suspends after 5s window.
  for (let i = 0; i < 6; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 2; healthy.retransmitted += 2;
    dying.sent += 2; dying.retransmitted += 2;
  }
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  // After cooldown, intermittent bidirectional traffic with 15s idle gaps across 65s must reset cooldown back to tier 0.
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
  step(15_000); // Purely idle window must not erase healthy progress.
  poll();
  step(45_000);
  poll();

  // Next outage must start at the shortest cooldown (30s), not escalate to 300s.
  for (let i = 0; i < 6; i++) {
    step(1_000);
    reply();
    path.send('member', new Uint8Array(1_200));
    healthy.sent += 2; healthy.retransmitted += 2;
    dying.sent += 2; dying.retransmitted += 2;
  }
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});

/** 测试价值
 * - 生产入口与可观察结果：`RelayUdpPath` 在 probe 冷却到期时，即便定时器轻微抖动使距上次登记确认略超 `KEEPALIVE_MS`（16s < 40s `ACK_FRESH_MS`），
 *   仍应立即发出全尺寸 hop-1 probe 升回中转 UDP，而不是错过窗口白等下一轮保活。
 * - Bug／规则依据：供应商组 9 机实测退化到 WS 中转后恢复缓慢（G5）；`relayUdp.ts` 原条件 `now - ackedAt < KEEPALIVE_MS` 与 15s 冷却同频。
 * - 现有覆盖缺口：已有 probe 冷却测试在每次 `step` 时同步应答登记包，未覆盖冷却到期时 `now - ackedAt` 落在 `(15s, 40s)` 抖动区间。
 * - 最小失败输入：probe 失败进入 15s 冷却后，最后一次登记确认距冷却到期已过 16s，此时开启 probe 应答并推进 1s。
 * - tier：unit（假时钟）。
 */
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
  // Initial probe fails -> enters 15s cooldown while registration was acked at t=0.
  step(3_000);
  expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[0] });

  // Simulate timer jitter / delayed keepalive ack so ack age reaches ~18s (past 15s KEEPALIVE_MS, within 40s ACK_FRESH_MS)
  // right when the 15s probe cooldown expires, while hop-1 probes now succeed.
  answerRegisters = false;
  answerProbes = true;
  step(RELAY_UDP_PROBE_COOLDOWNS_MS[0] + 1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(100))).toBe(true);
});

/** 测试价值
 * - 生产入口与可观察结果：`PathRouter` 在持续走中转时按有界退避 + ±15% 抖动调度直连重探（1x → 2x → 4x → 6x），
 *   回到直连、候选变化或本地换网时立即重置退避；当任一端中转从 `udp` 退化到 `websocket` 时，立即清除过期自动选路冷却并触发一次节流无感直连探测/测速。
 * - Bug／规则依据：供应商组 9 机实测退化到 WS 中转后长期停在 WS 且固定间隔重探引发抖动（G5）。
 * - 现有覆盖缺口：已有测试未直接覆盖 `PathRouter` 的重探退避序列及 `udp → websocket` 降级时的无感恢复探测。
 * - 最小失败输入：1) 持续走中转触发 4 轮重探断言间隔单调退避并触顶 6x，切回直连后再回中转断言重置到 1x；
 *   2) `announceRelayVia` 从 `udp` 切到 `websocket` 触发单次直连探测且 10s 内二次降级被节流。
 * - tier：unit（假时钟 + 内存 `PathRoutePort`）。
 */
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

  // Inject deterministic random()=0.5 (1.0x jitter) so exact backoff multiples 1x -> 2x -> 4x -> 6x are asserted.
  // In auto mode on relay, `probeCandidates()` uses non-disruptive `measure()` first so slow direct never flaps.
  const router = new PathRouter(port, 10_000, () => performance.now(), () => 0.5);
  router.start();
  // Ticks before any candidates arrive must not burn backoff steps.
  vi.advanceTimersByTime(30_000);
  expect(measures).toHaveLength(0);
  router.setCandidates([{ address: '198.51.100.1', port: 41000 }]);
  expect(measures).toHaveLength(1);

  // Round 1: 10s (1x)
  vi.advanceTimersByTime(9_999);
  expect(measures).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(2);

  // Round 2: 20s (2x)
  vi.advanceTimersByTime(19_999);
  expect(measures).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(3);

  // Round 3: 40s (4x)
  vi.advanceTimersByTime(39_999);
  expect(measures).toHaveLength(3);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(4);

  // Round 4: 60s (6x cap)
  vi.advanceTimersByTime(59_999);
  expect(measures).toHaveLength(4);
  vi.advanceTimersByTime(1);
  expect(measures).toHaveLength(5);

  // Returning to direct resets backoff on the next tick; falling back to relay starts again at 1x (10s).
  currentPath = 'direct';
  vi.advanceTimersByTime(60_000); // observes 'direct', resets reprobeStep to 0 and schedules next tick at 10s
  const afterDirect = measures.length;
  currentPath = 'relay';
  vi.advanceTimersByTime(10_000);
  expect(measures).toHaveLength(afterDirect + 1);

  // Relay degrades udp -> websocket: immediately triggers one throttled non-disruptive direct measure and resets backoff.
  router.announceRelayVia(); // already 'udp' from timer ticks
  const beforeDegrade = measures.length;
  localVia = 'websocket';
  router.announceRelayVia();
  expect(measures).toHaveLength(beforeDegrade + 1);

  // Second degradation within 10s throttle window does not burst duplicate probes.
  localVia = 'udp';
  router.announceRelayVia();
  localVia = 'websocket';
  router.announceRelayVia();
  expect(measures).toHaveLength(beforeDegrade + 1);

  // When a scheduled reprobe tick itself observes udp -> websocket with >4 candidates,
  // it must emit at most ONE batch (4 measures), never two overlapping batches (8) that evict each other.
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

/** 测试价值
 * - 生产入口与可观察结果：`PathRouter.observePath`（原生传输看到数据路径变了时调，WASM 传输经每秒读状态的 `pathMetrics`）。
 *   核心自己从直连退到中转（不是选路要中转）后约 1 秒就再验一轮刚在用的直连，验通就换回；同一段直连里接连再退时等待翻倍
 *   （1 → 2 → 4 秒，最多到常规重探间隔），直连稳定满 60 秒后从头算；选路要中转（含对端要中转）时不回探；直连真断了只多一轮验证、不换路径。
 * - Bug／规则依据：2026-12-03 局域网现场，旧端（v0.1.150）退到中转约 200ms 即回。空闲对端可能已跟到中转，要等常规重探才再验直连。
 *   日志里「整整 30 秒」是路径日志的限频间隔。见 docs/dev-rules/remote-and-mobile-adaptation.md「核心退到中转后快速回探直连」。
 * - 现有覆盖缺口：上一条只测常规重探的退避和中转降级，退回中转后的回探时机没有用例。
 * - 最小失败输入：自动模式走着局域网直连，核心退到中转并报一次路径变化；修复前 1 秒内没有任何测速，要等 10 秒的常规重探。
 *   PR #15013 审查：五个候选，快速回探在常规计时器前 100ms 发出，旧调度立即再发一批测速，抢占核心的四个验证位置。
 * - tier：unit（假时钟 + 内存 `PathRoutePort`）。
 */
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

  /** The core falls back to the relay; the transport reports it. Returns when the first direct measurement went out after it. */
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

  // About a second after the fall back, the direct address in use is measured first; a direct round trip close to the
  // relay's moves data back (probe), as on a regular reprobe round.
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

  // Falling back again within the same stretch of direct: 2 s, then 4 s.
  vi.advanceTimersByTime(3_000);
  expect(fallBack().elapsed).toBe(2_000);
  backToDirect();
  vi.advanceTimersByTime(3_000);
  expect(fallBack().elapsed).toBe(4_000);
  backToDirect();

  // Direct held for a minute: the next fall back is reprobed after a second again.
  vi.advanceTimersByTime(60_000);
  router.pathMetrics();
  expect(fallBack().elapsed).toBe(1_000);

  // Direct really gone: the measurements go unanswered, nothing moves, and no further quick rounds are sent.
  const unanswered = measures.length; probes.length = 0;
  vi.advanceTimersByTime(2_500);
  expect(probes).toEqual([]);
  expect(measures).toHaveLength(unanswered);
  backToDirect();

  // The router itself wants the relay (here the peer asked for it): no quick direct reprobe (the regular standby
  // measurement every 30 s still runs, the next one at 90 s).
  router.onPeerPreference({ autoRelay: true });
  currentPath = 'relay';
  router.observePath();
  const preferred = measures.length;
  vi.advanceTimersByTime(1_400);
  expect(measures).toHaveLength(preferred);
  expect(probes).toEqual(['relay-link']);
  router.stop();
});

/** 测试价值
 * - 生产入口与可观察结果：`PathRouter` 自动选路判断走中转、核心却把数据退回了直连时，等 30 秒重新验证中转（`probe(relay)`，
 *   核心验证通过就换回）；本机或对端到中转的走法刚在 UDP / WebSocket 间变过时，先等它稳定 30 秒；回去后不到 2 分钟又掉，
 *   下一次依次等 60、120、300、600 秒；在中转上撑过 2 分钟，等待从 30 秒重新算。
 * - Bug 依据：2026-12-03 Lizi 真机日志，对 Magi's Mac Mini 直连 298ms、中转 92ms；10:53 中转短暂不通，核心退回直连，
 *   自动选路的判断没变，就再没回中转，在慢 3 倍的直连上停了近两个小时。
 * - 现有覆盖缺口：上面的用例只覆盖走中转时重探直连的退避，没有「要走中转却在直连上」的回切，也没有回切的防抖。
 * - 最小失败输入：判断已是中转、核心退回直连后时钟前进 2 分钟；修复前不会再出现 `probe(relay)`。
 * - tier：unit（假时钟 + 内存 `PathRoutePort`）。
 */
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
  // The first relay measurement decides at once (206 ms faster) and moves the data there.
  router.onProbeRtt('relay-link', true, 92_000);
  expect(relayProbes).toEqual([0]);
  currentPath = 'relay';

  // The relay stops answering for a moment and the core falls back to direct; the decision is still relay.
  until(15);
  currentPath = 'direct';
  // The relay leg flips to the WebSocket and back meanwhile (seen at 50 s and 60 s): the return waits until it has been
  // steady for 30 s, at 90 s instead of 50 s.
  until(45);
  localVia = 'websocket';
  until(55);
  localVia = 'udp';
  until(89);
  expect(relayProbes).toEqual([0]);
  until(90);
  expect(relayProbes).toEqual([0, 90]);

  // That return did not take: the next one waits 60 s.
  until(149);
  expect(relayProbes).toEqual([0, 90]);
  until(150);
  expect(relayProbes).toEqual([0, 90, 150]);

  // It took, but the relay dropped again 10 s later: 120 s.
  until(155);
  currentPath = 'relay';
  until(165);
  currentPath = 'direct';
  until(289);
  expect(relayProbes).toEqual([0, 90, 150]);
  until(290);
  expect(relayProbes).toEqual([0, 90, 150, 290]);

  // This one held for more than two minutes, so the next hiccup is waited out for 30 s again.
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

/** 测试价值
 * - 生产入口与可观察结果：`PathRouter` 自动选路两条线路都按最近空闲时的最好往返比：在用线路短暂变慢不换线（界面和业务帧
 *   每半秒读一次路径指标时也一样）；连接收发很忙（含排队）时不按往返换线，空闲时已在等确认的换线遇到繁忙也作废；
 *   空闲时线路真的变慢，隔一次确认后才换（`setPreferRelay(false)` 的时刻）。
 * - Bug 依据：2026-12-03 Lizi 真机日志，同一对端 10:08:48 → 10:09:18 → 10:09:48 每 30 秒来回切一次，
 *   中转在用时量到 711ms，空测只有 85～148ms；原来拿在用线路带流量的一次读数和备用线路的空测直接比。
 *   PR #15252 审阅补充：每半秒读一次指标时样本一直被覆盖、留不下最近 30 秒；等确认期间开始传大文件仍会用旧空闲读数换线。
 * - 现有覆盖缺口：`decideAutoPreferRelay` 的表驱动用例只测阈值本身，不覆盖喂给它的往返从哪来、什么时候换线。
 * - 最小失败输入：中转 90ms、直连 298ms，每半秒读一次指标，中转连续 12 秒读到 700ms；修复前第 140 秒切到直连。
 * - tier：unit（假时钟 + 内存 `PathRoutePort`，收发字节由测试推进）。
 */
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
    if (s === 130) relayRtt = 700; // the relay is slow for 12 s
    if (s === 142) relayRtt = 90;
    if (s === 195) bytesPerSecond = 1_000_000; // a large transfer: the data path queues
    if (s === 200) relayRtt = 400;
    if (s === 500) { bytesPerSecond = 1_000; relayRtt = 90; }
    if (s === 600) relayRtt = 400; // idle, and the relay really got slower than direct + 15 ms
    if (s === 632) bytesPerSecond = 1_000_000; // a transfer starts while that switch waits to be confirmed
    if (s === 700) bytesPerSecond = 1_000;
    wire += bytesPerSecond / 2;
    vi.advanceTimersByTime(500);
    router.pathMetrics(); // what each business frame and the details view read
    if (s % 30 === 0) router.onProbeRtt(direct, false, 298_000); // standby measurements of direct
    if (s === 700) expect(preferRelay).toEqual([[0, true]]);
  }
  // 630 s: the last idle 90 ms reading has left the 30 s window and the switch waits; at 640 s the transfer makes it lapse.
  // Idle again from 705 s: wanted at 710 s, confirmed at 720 s.
  expect(preferRelay).toEqual([[0, true], [720, false]]);
  router.stop();
});

/** 测试价值
 * - 生产入口与可观察结果：`PathRouter` 比较直连往返时只算换线真正会去的那个直连地址的读数：先测到的快地址后来不通了、
 *   换成慢地址后，不再拿快地址的旧读数去比，不探测慢地址，确认后留在中转（`probe` 与 `setPreferRelay` 的调用）。
 * - Bug 依据：PR #15252 审阅：直连样本只存往返不存地址，最近 60 秒里快地址 A 的 10ms 会让路由去探测并切到 300ms 的地址 B。
 * - 现有覆盖缺口：上面的用例只有一个直连地址。
 * - 最小失败输入：中转 90ms，地址 A 测得 10ms，15 秒后只有地址 B 回应、测得 300ms；修复前第 15 秒探测 B。
 * - tier：unit（假时钟 + 内存 `PathRoutePort`）。
 */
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
  // Direct on A is far faster: the router asks the core to validate A, which never answers again.
  expect(directProbes).toEqual([[0, '192.0.2.10']]);

  // Only B answers from now on, at 300 ms: relay is the faster path. The switch waits for the next re-check (backed off to
  // 20 s after the round at 10 s) to confirm it.
  vi.advanceTimersByTime(15_000);
  router.onProbeRtt(slow, false, 300_000);
  vi.advanceTimersByTime(15_000);
  expect(directProbes).toEqual([[0, '192.0.2.10']]);
  expect(preferRelay).toEqual([[30, true]]);
  router.stop();
});

/** 测试价值（弱网优化 PR-5：中转 UDP 震荡退避与多窗持续健康复位）
 * - 生产入口与可观察结果：`RelayUdpPath` 在支持 `udp-relay-probe-v1` 的中继下，单次探针成功仅恢复试跑不清零退避档位；
 *   反复短暂恢复后再次失败时，冷却必须沿 `RELAY_UDP_PROBE_COOLDOWNS_MS`（15s→30s→60s→120s→300s）逐级拉长；
 *   只有持续跨过 60 秒且至少 3 个互不重叠健康窗口的双向确认，或显式 `networkChanged()`，才允许清零退避档位。
 * - Bug／规则依据：2026-12-07 航班弱网日志实测 Mac Studio 3 小时内切换中转 UDP 47 次、46 次因 unacked-sends 退回 WS，
 *   周期 ~30s；根因是 `acknowledgeProbe()` 立刻清零 `suspensions = 0` 且 `observeSendWindow()` 在高重传窗口落入健康推进分支。
 * - 现有覆盖缺口：已有用例仅测旧中继（无探针）下的 60s 恢复，未覆盖带探针中继的连续阶梯拉长、高重传窗口打断、
 *   以及孤立单次突发不误重置。
 * - 最小失败输入：1) 带探针中继反复 probe-ack 后 <60s 再次探针失败；2) 60s 内 3 个独立 5s 双向健康窗口；3) 最高档下调 `networkChanged()`。
 * - tier：unit（假计时器）。
 */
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

  // Repeated brief probe recoveries followed by quick failure must escalate through every tier up to 300s.
  for (let tier = 0; tier < RELAY_UDP_PROBE_COOLDOWNS_MS.length; tier++) {
    answerProbes = false;
    if (tier > 0) {
      step(4_000);
      path.noteStall(); path.noteStall();
    }
    step(3_000);
    expect(path.suspension).toEqual({ reason: 'probe-failed', cooldownMs: RELAY_UDP_PROBE_COOLDOWNS_MS[tier] });

    // Recover via probe at cooldown expiry, send a short 10s healthy burst (< 60s), then fail again on next loop.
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

  // While at max tier (300s), sustained bidirectional progress across >= 3 distinct 5s windows spanning >= 60s resets to tier 0.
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

  // Escalate to tier 1 (30s), then verify networkChanged() immediately clears suspension and resets backoff to tier 0.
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

/** 测试价值（弱网优化 PR-5：劣化高重传窗口与孤立单次突发不得清零退避）
 * - 生产入口与可观察结果：`RelayUdpPath.observeSendWindow` 遇到 `highRetransmit && acked > 0` 的劣化窗口时必须清零
 *   健康恢复累计并直接返回，且 1 秒 tick 对同一 5 秒滑窗的重复采样不得凑齐多个健康窗口。
 * - Bug／规则依据：修复前 `observeSendWindow` 在首轮 `highRetransmit && acked > 0` 分支未 `return` 且未清健康计时，
 *   劣化窗口可直接推进 `healthyProgressWindows` 并在触发 `unacked-sends` 前一刻把 `suspensions` 归零。
 * - 现有覆盖缺口：已有测试未覆盖「单次短突发 + 55s 空闲 + 1 笔确认」与「健康累计中途穿插 highRetransmit && acked > 0」。
 * - 最小失败输入：1) 首次暂停后在 t=5s 与 t=65s 各 1 笔确认（仅 2 个独立窗口 < 3）；2) 2 个健康窗口后穿插 1 个高重传劣化窗。
 * - tier：unit（假计时器）。
 */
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

  // First outage -> tier 0 (30s).
  tripUnacked();
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });

  // Recover, send ONE short 2s burst + 58s idle + ONE 1s burst (only 2 distinct 5s windows < 3) -> must NOT reset backoff.
  step(RELAY_UDP_DATA_COOLDOWNS_MS[0]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  healthyBurst(6); // establishes baseline + window #1 (ticks within <5s must not double-count into multiple windows).
  step(58_000);
  healthyBurst(2); // window #2 across >=60s span, still < 3 distinct windows.
  tripUnacked();
  expect(path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[1] });

  // Recover at tier 1 (5m), build 2 distinct healthy windows, then hit a degraded highRetransmit window WITH acked > 0.
  // That degraded window MUST clear healthy progress instead of falling through and resetting backoff.
  step(RELAY_UDP_DATA_COOLDOWNS_MS[1]);
  expect(path.send('member', new Uint8Array(100))).toBe(true);
  healthyBurst(11); // window #1 and #2.
  step(50_000);
  // Single degraded window with acked > 0 (retransmitted = 6, sent = 12 => 50% share, acked = 600 > 0).
  step(1_000);
  reply();
  path.send('member', new Uint8Array(1_200));
  counters.sent += 12;
  counters.retransmitted += 6;
  counters.acknowledgedBytes += 600;
  // Next healthy burst starts a fresh timer (span 0s < 60s), so an outage immediately escalates to tier 2 (30m).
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

/** 测试价值（弱网优化 PR-5：高 RTT ~1000ms 机载/卫星链路探针超时与单窗零确认宽容）
 * - 生产入口与可观察结果：`RelayUdpPath` 在实测 RTT >= 500ms（如 1000ms 航班 Wi-Fi）时，满尺寸探针超时自动放宽至 ~4.5s
 *   （不在固定 2.5s 误杀重试中的探针），且单个 5 秒零确认抖动窗口不立刻熔断，连续两个窗口（10 秒）仍恶化才熔断。
 * - Bug／规则依据：2026-12-07 航班弱网 ~1000ms RTT 实测下，固定 1s 重试 + 2.5s 超时与 5s 单窗零确认门槛过于激进。
 * - 现有覆盖缺口：已有测试均使用 0ms~37ms 瞬时应答，未覆盖 ~1000ms 高 RTT 链路行为。
 * - 最小失败输入：1) 登记 ACK 延迟 1000ms 后发 1350B 探针、3200ms 后收到探针 ACK；2) 1000ms RTT 下单个 5s 零确认窗后恢复与连续两窗失败。
 * - tier：unit（假计时器）。
 */
it('adapts probe timeout and requires two degraded windows before suspending on ~1000ms high-RTT links', async () => {
  fakeTimers();
  const credentials: UdpRelayCredentials = { session: new Uint8Array(8).fill(35), key: new Uint8Array(32).fill(36), probe: true };
  const memberHash = udpRelayPeerHash('member');
  const counters = { retransmitted: 0, sent: 0, acknowledgedBytes: 0 };
  const { path, sent, registrations } = open(credentials, { relayedSendCounters: () => ({ ...counters }) });
  let cursor = 0;
  const delayedReplies: Array<{ at: number; packet: Uint8Array }> = [];
  let probeDelayMs = 3_200; // Exceeds legacy fixed 2500ms PROBE_TIMEOUT_MS, fits within 1000ms-RTT adapted 4500ms timeout.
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
  // First reg ACK arrives at +1000ms (rtt=1000ms), second proven reg ACK at +2000ms starts full-size probe.
  step(2_500);
  // At 2750ms after probe start (past old 2500ms timeout), probe must STILL be pending, not suspended!
  step(2_750);
  expect(path.suspension).toBeNull();
  // Probe ACK lands at +3200ms -> UDP comes up with measured high RTT.
  step(1_000);
  expect(path.suspension).toBeNull();
  expect(path.send('member', new Uint8Array(1_200))).toBe(true);
  expect(path.rttMs).toBeGreaterThanOrEqual(1_000);

  // Under high RTT (~1000ms), a single 5s unacked high-retransmit window must NOT immediately suspend;
  // recovering ACKs in the next window keeps UDP alive.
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

  // One 5s zero-ack fade -> must tolerate (not suspend after 1st window).
  for (let i = 0; i < 6; i++) {
    stepLegacy(1_000);
    legacy.path.intercept(encodeUdpDown(legacyCreds.key, memberHash, Uint8Array.of(1)));
    legacy.path.send('member', new Uint8Array(1_200));
    highRttCounters.sent += 3;
    highRttCounters.retransmitted += 2;
  }
  expect(legacy.path.suspension).toBeNull();
  // Sustained second consecutive degraded window (10s total) -> suspends cleanly!
  for (let i = 0; i < 6; i++) {
    stepLegacy(1_000);
    legacy.path.intercept(encodeUdpDown(legacyCreds.key, memberHash, Uint8Array.of(1)));
    legacy.path.send('member', new Uint8Array(1_200));
    highRttCounters.sent += 3;
    highRttCounters.retransmitted += 2;
  }
  expect(legacy.path.suspension).toEqual({ reason: 'unacked-sends', cooldownMs: RELAY_UDP_DATA_COOLDOWNS_MS[0] });
});
