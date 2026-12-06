/**
 * agent-net 核心的 Node 驱动：UDP 套接字、单调时钟和加密算法由 Node 自带模块提供，
 * 连接逻辑在编译成 WebAssembly 的核心里（`wasm/src/lib.rs`，接口约定见那里的模块说明）。
 *
 * 不带任何产品专属的东西：身份、接受规则、传什么都由调用方决定。
 *
 * - 一个 {@link Endpoint} 是一个本地 UDP 端口，上面跑多条加密连接。套件固定为 X25519、AES-256-GCM 和 SHA-256。
 * - 长期私钥是调用方给的 `KeyObject`，只在这里做 X25519，不进 WebAssembly。
 * - 对称密钥导入成 `KeyObject`：Node 每次加密都用原始字节作密钥的话，一个包要 20 微秒，`KeyObject` 只要 4 微秒
 *   （2026-11-05，Windows）。代价是密钥字节在 Node 那边要等垃圾回收才释放，不能在丢弃时立即清零。
 * - 收到的数据报立刻交给核心；读数据、发确认、发数据攒到同一轮事件循环末尾一起做（`setImmediate`），
 *   计时器按核心给的下一次唤醒时间设。Windows 上 Node 的计时器按系统时钟节拍走，`setTimeout(1)` 实际要等约 15 毫秒，
 *   发送节奏、延迟确认和重传都会被拖慢；所以有连接正快速发送时，短于一个节拍的等待改成每轮事件循环看一次时间，长的等待提前一个节拍醒来。
 *   慢的时候照旧交给计时器、醒来补发攒下的包：一直看时间要占满一个 CPU 核，慢速传输时省不出速度（见 `TIMER_GRANULARITY_US`）。
 * - 流和核心一样是单向的：{@link Connection.openStream} 开一条发往对端的流，对端开的流从 `stream` 事件拿到。
 *   连接还带一条不用开的默认流（{@link Connection.write} 和 `data` 事件），它不能结束。
 * - 除了 UDP 地址，还可以用上层自己的通道（{@link Endpoint.createLink}，比如经中继转发）：端点把发往通道的数据报交给上层，
 *   上层把从通道收到的数据报交回来。通道有代价，直连和通道都通时优先代价小的，见核心的 `SecureConnection::set_path_cost`。
 * - 打洞：上层经已建好的连接交换候选地址，用 {@link Connection.probe} 主动验证。查公网地址这类和数据共用一个 UDP 端口的包，
 *   用 `intercept` 截下、用 {@link Endpoint.sendUdp} 发出，不经过核心。
 */
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  createSecretKey,
  diffieHellman,
  generateKeyPairSync,
  randomFillSync,
  type KeyObject,
} from 'node:crypto';

/** X25519 公钥的 SPKI DER 前缀，后面接 32 字节公钥。 */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PUBLIC_KEY_LEN = 32;
const IO_LEN = 65_536;
const ADDR_LEN = 24;
const FINISHED_FLAG = 4_294_967_296;
const STATE_EXISTS = 1;
const STATE_ESTABLISHED = 2;
const STATE_DEAD = 4;
const STATE_UNACKED = 8;
const STATE_PEER_CLOSED = 16;
/**
 * 计时器的实际精度（微秒）：短于它的等待不交给 `setTimeout`。Windows 的系统时钟节拍是 15.6 毫秒（Electron 里也一样，
 * `setTimeout(1)` 和 worker 里的 `Atomics.wait` 实测都要约 15.5 毫秒，2026-11-16）。
 *
 * 短于它的等待要么每轮事件循环看一次时间（准，代价是这段时间一直占着一个 CPU 核），要么交给计时器、醒来补发攒下的包。
 * 哪条连接等不起由核心判断（`fine_timer`：有数据等着发、按发送速率一个周期要攒下 64 KB 以上）。
 * 判断放在核心里，是因为传输一开始核心就知道要按起步速率发；在驱动里先量出收发速率再切，起步那一段已经按计时器走完了，
 * 往返十几毫秒、一两秒就传完的快线路上慢一到两成。2026-11-16 同一时段交替对比（见 `sim/results/2026-11-16-jitter-window`）：
 * 真实线路上和一直看时间一样快；每秒 1 MB 时 CPU 每 MB 1.8 秒 → 0.2 秒，每秒 250 KB 时 6.4 秒 → 0.5 秒（同一进程两端合计）。
 */
const TIMER_GRANULARITY_US = process.platform === 'win32' ? 16_000 : 1_000;
/**
 * 最近这么久（微秒）收到过数据报，就不为短等待一轮一轮看时间：数据在传时对端每两个包回一个确认，每个到达的包都会带着核心
 * 走一轮、把到点的包发出去，这些到达本身就是比计时器细的时钟；计时器照设，只在到达停了的时候兜底。
 * 没有它时，只要有连接在快速发送，驱动所在的线程就整段时间占满一个 CPU 核。2026-11-21（Windows，Electron 42，20 MiB、
 * 512 KiB 一块、4 块在途）：家宽档每 MiB 的 CPU 139–155 → 96–109 毫秒，跨地区档 223–248 → 114–134 毫秒，线路利用率不变
 * （91% / 79%）。剩下的是每一阵开头、第一个确认回来之前的那一个往返，那一段没有到达可依靠，照旧看时间。
 */
export const INBOUND_CLOCK_US = 2_000;

/**
 * 核心下一次要在 `delayUs` 微秒后醒来时驱动怎么等，见 {@link TIMER_GRANULARITY_US} 与 {@link INBOUND_CLOCK_US}。
 * - `now`：已经到点，这一轮事件循环末尾就处理。
 * - `poll`：短于计时器精度、等不起，又没有到达的包可依靠：每轮事件循环看一次时间。
 * - 数字：交给计时器的毫秒数。长的等待提前一个精度醒来；短的等待有到达的包带着走，计时器只兜底。
 * `fine`：短于计时器精度的等待等不等得起（核心的 `fine_timer`，或者计时器本来就准）。
 */
export function wakePlan(delayUs: number, granularityUs: number, fine: () => boolean, sinceInboundUs: number): 'now' | 'poll' | number {
  if (delayUs <= 0) return 'now';
  if (delayUs >= granularityUs || !fine()) return Math.max(1, Math.floor((delayUs - granularityUs) / 1000) + 1);
  return sinceInboundUs >= INBOUND_CLOCK_US ? 'poll' : 1;
}
/**
 * 关端点时最多等这么久（毫秒），让已经交给套接字的包（各条连接的关闭包）发出去再关套接字。
 * UDP 发送是异步的：发完立刻关套接字，还没发出的包会被丢掉，Windows 和 macOS 上都是全丢（2026-11-16 实测 0/50）；
 * 直连的对端收不到关闭包，就要等约 30 秒判断断开。平常几毫秒就发完。
 */
const CLOSE_DRAIN_MS = 250;

export interface Address {
  address: string;
  port: number;
}

/** 上层自己的通道，见 {@link Endpoint.createLink}。 */
export interface LinkAddress {
  link: number;
}

export type PeerAddress = Address | LinkAddress;

export const isLinkAddress = (address: PeerAddress): address is LinkAddress => 'link' in address;

export type Priority = 'interactive' | 'normal' | 'background';
const PRIORITY_CODE: Record<Priority, number> = { interactive: 0, normal: 1, background: 2 };
/**
 * 八档优先级里的一档，0 最急（核心的 `Priority::level`）；`interactive`、`normal`、`background` 是其中的 1、3、6，0 和 1 按交互流对待。
 * 只认三档的旧核心（没有 `conn_open_stream_level`）上开流会抛错，调用方先看 {@link Connection.supportsLevels}。
 */
export const PRIORITY_LEVELS = 8;
export const PRIORITY_LEVEL: Record<Priority, number> = { interactive: 1, normal: 3, background: 6 };

/** 一条发出的流的进展，见核心的 `Connection::stream_progress`。 */
export interface StreamProgress {
  /** 累计被对端确认的字节，含流头。 */
  ackedBytes: number;
  /** 还在核心发送缓冲里的字节，不含还排在这里没交给核心的（{@link SendStream.pendingBytes}）。 */
  bufferedBytes: number;
  /** 有字节在等时，距上一次有字节被确认（或开始等）过了多少微秒；没有字节在等时是 0。 */
  stalledUs: number;
}

/** 一条连接发送方向的进展，见核心的 `Connection::send_progress`。 */
export interface SendProgress {
  /** 每一档还在核心发送缓冲里的字节，下标是档。 */
  queued: number[];
  /** 有数据没被确认时，距上一次有数据被确认（或开始等）过了多少微秒。 */
  stalledUs: number;
}

export interface EndpointOptions {
  /** 本机长期身份，X25519 私钥。 */
  identity: KeyObject;
  /** 两端必须完全一致，可以放协议名和版本。 */
  prologue: Uint8Array | string;
  /** 默认 `0.0.0.0:0`。地址含冒号时开 IPv6 套接字。 */
  bind?: Partial<Address>;
  /** 收到的单个 UDP 载荷的上限，默认 1400。比它长的包当坏包丢掉，两端必须一致。 */
  maxPacketSize?: number;
  /** 这一端发出的单个 UDP 载荷的上限，默认同 `maxPacketSize`，不超过它。经隧道、中转时调小，见核心的 `Config::send_packet_size`。 */
  sendPacketSize?: number;
  recovery?: 'auto' | 'lean' | 'fast';
  bandwidthShare?: 'full' | 'fair';
  /** 不给就不接受别人发起的连接。 */
  accept?: {
    /** 回复里附带的数据。 */
    payload?: Uint8Array;
    /** 看过对方的长期公钥、附带数据和来源地址后决定接不接受。只能做判断，不能调用这个端点。 */
    admit: (peer: { publicKey: Uint8Array; payload: Uint8Array; from: PeerAddress }) => boolean;
  };
  /** 线上每个数据报（UDP 和通道）都会经过这里，测试用来检查有没有明文。 */
  tap?: (direction: 'in' | 'out', datagram: Uint8Array, address: PeerAddress) => void;
  /** Optional socket-level payload counters [sent, received], shared with the Node host. */
  udpTraffic?: BigUint64Array;
  /** 先看收到的 UDP 数据报：返回 `true` 表示这是上层自己的（比如查公网地址的回复），不交给核心。 */
  intercept?: (datagram: Uint8Array, from: Address) => boolean;
  /** 底层 UDP 套接字发送报错时的通知（如透明代理/VPN 切换导致旧 fd 失效）。 */
  onUdpSendError?: (error: Error, info: { consecutiveErrors: number; totalErrors: number }) => void;
  /** `false` 时不开 UDP 套接字，只走通道，发往 UDP 地址的包直接丢掉：和 UDP 全被挡一样。默认 `true`。 */
  udp?: boolean;
  /** 已编译的核心；不给就读本仓库 `target` 下的 release 产物。 */
  module?: WebAssembly.Module;
}

export interface ConnectionStats {
  srttUs: number;
  minRttUs: number;
  bandwidth: number;
  packetsSent: number;
  packetsReceived: number;
  wireBytesSent: number;
  wireBytesReceived: number;
  retransmittedSegments: number;
  handshakeRttUs: number;
  unauthenticatedPackets: number;
  replayedPackets: number;
  pathChallenges: number;
  migrations: number;
  pathProbes: number;
  fallbackProbes: number;
  alternatesKept: number;
  /** 对端忙时回了 cookie、这一端带着它重发的次数。 */
  cookiesReceived: number;
  connectionIdRotations: number;
  connectionIdExhaustions: number;
  connectionIdsRetired: number;
  connectionIdPackets: number;
  connectionIdRetransmissions: number;
  /** 发出的包里已被对端确认的累计字节数。旧核心不提供时为零。 */
  acknowledgedBytes: number;
}

export interface EndpointStats {
  datagramsReceived: number;
  bytesReceived: number;
  datagramsSent: number;
  bytesSent: number;
  unknownDestination: number;
  rejectedInitiations: number;
  /** mac1 不对、没做 DH 就丢掉的握手请求：发的人不知道这一端的公钥。 */
  badMac1: number;
  /** 忙的时候回出去的 cookie。 */
  cookieReplies: number;
  /** 忙的时候超过限额、没做 DH 就丢掉的握手请求。 */
  throttledInitiations: number;
  sendErrors: number;
}

interface Exports {
  memory: WebAssembly.Memory;
  io_ptr(): number;
  addr_ptr(): number;
  init(maxPacketSize: number, sendPacketSize: number, recovery: number, share: number): number;
  listen(prologueLen: number, payloadLen: number): number;
  connect(now: number, prologueLen: number, payloadLen: number): number;
  datagram(now: number, len: number): void;
  transmit(now: number): number;
  tick(now: number): void;
  next_wake(): number;
  fine_timer(granularity: number): number;
  accept(): number;
  close(id: number): number;
  local_address_change(now: number): void;
  probe(id: number, now: number): number;
  /** 下面三个是 2026-11-22 加的（仅测速探测、动态切换中继优先级、取路径探测往返），旧核心没有。 */
  measure_probe?(id: number, now: number): number;
  conn_set_prefer_relay?(id: number, prefer: number): number;
  conn_poll_probe_rtt?(id: number): number;
  conn_state(id: number): number;
  conn_remote_static(id: number): number;
  conn_remote_payload(id: number): number;
  conn_peer(id: number): number;
  conn_open_stream(id: number, priority: number): number;
  conn_send(id: number, now: number, stream: number, len: number): number;
  /** 一条流还在核心发送缓冲里的字节；没有这个导出的核心（旧版）不提供。 */
  conn_stream_buffered?(id: number, stream: number): number;
  conn_finish(id: number, stream: number): number;
  /** 下面四个是 2026-11-22 加的（八档优先级、放弃流、进展），旧核心没有。 */
  conn_open_stream_level?(id: number, level: number): number;
  conn_set_level?(id: number, stream: number, level: number): number;
  conn_abandon?(id: number, stream: number): number;
  conn_stream_progress?(id: number, now: number, stream: number): number;
  conn_send_progress?(id: number, now: number): number;
  conn_recv(id: number, now: number, stream: number): number;
  conn_poll_event(id: number): number;
  conn_stats(id: number): number;
  stats(): number;
}

const DEFAULT_MODULE_URL = new URL('../dist/core.wasm', import.meta.url);
let defaultModule: WebAssembly.Module | null = null;

/**
 * 读编好的核心：默认是 `build.mjs` 校验并暂存的分发产物 `dist/core.wasm`，无需本机编译 Rust，
 * 环境变量 `AGENT_NET_WASM` 可以指定别的文件（打包成单个脚本、放到别的机器上跑时用）。
 */
export function loadModule(): WebAssembly.Module {
  defaultModule ??= new WebAssembly.Module(readFileSync(process.env.AGENT_NET_WASM ?? DEFAULT_MODULE_URL));
  return defaultModule;
}

export function generateIdentity(): KeyObject {
  return generateKeyPairSync('x25519').privateKey;
}

export function publicKeyOf(identity: KeyObject): Uint8Array {
  const der = createPublicKey(identity).export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - PUBLIC_KEY_LEN));
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

// ---- 地址：和核心约定的 24 字节编码 ----

/** 命名的 IPv6 作用域（`fe80::1%en0`）编成 2^31 以上的号；Windows 给的是数字，原样用。 */
const scopeNames: string[] = [];

function scopeOf(name: string): number {
  if (/^\d+$/.test(name)) return Number(name) >>> 0;
  let index = scopeNames.indexOf(name);
  if (index < 0) index = scopeNames.push(name) - 1;
  return (0x8000_0000 + index) >>> 0;
}

function scopeName(id: number): string {
  return id >= 0x8000_0000 ? (scopeNames[id - 0x8000_0000] ?? '') : String(id);
}

function parseIPv6(text: string, out: Uint8Array): void {
  let head = text;
  let tail: number[] | null = null;
  const last = text.slice(text.lastIndexOf(':') + 1);
  if (last.includes('.')) {
    tail = last.split('.').map(Number);
    head = `${text.slice(0, text.lastIndexOf(':') + 1)}0:0`;
  }
  const split = head.split('::');
  const left = split[0] ? split[0].split(':') : [];
  const right = split.length > 1 && split[1] ? split[1].split(':') : [];
  const groups = split.length > 1 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8) throw new Error(`invalid IPv6 address: ${text}`);
  groups.forEach((group, index) => {
    const value = parseInt(group, 16);
    out[index * 2] = value >> 8;
    out[index * 2 + 1] = value & 0xff;
  });
  if (tail) out.set(tail, 12);
}

const LINK_FAMILY = 0x4c;

/** `linkCost` 是通道地址的代价，UDP 地址不用。 */
function encodeAddress(view: Uint8Array, peer: PeerAddress, linkCost = 0): void {
  view.fill(0);
  if (isLinkAddress(peer)) {
    view[0] = LINK_FAMILY;
    view[1] = linkCost;
    new DataView(view.buffer, view.byteOffset).setUint32(4, peer.link >>> 0, true);
    return;
  }
  const { address, port } = peer;
  view[2] = port & 0xff;
  view[3] = port >> 8;
  if (isIPv4(address)) {
    view[0] = 4;
    view.set(address.split('.').map(Number), 8);
    return;
  }
  const percent = address.indexOf('%');
  const scope = percent >= 0 ? scopeOf(address.slice(percent + 1)) : 0;
  view[0] = 6;
  new DataView(view.buffer, view.byteOffset).setUint32(4, scope, true);
  parseIPv6(percent >= 0 ? address.slice(0, percent) : address, view.subarray(8, 24));
}

function decodeAddress(view: Uint8Array): PeerAddress {
  if (view[0] === LINK_FAMILY) return { link: new DataView(view.buffer, view.byteOffset).getUint32(4, true) };
  const port = view[2] | (view[3] << 8);
  if (view[0] === 4) return { address: `${view[8]}.${view[9]}.${view[10]}.${view[11]}`, port };
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) groups.push(((view[8 + i * 2] << 8) | view[9 + i * 2]).toString(16));
  const scope = new DataView(view.buffer, view.byteOffset).getUint32(4, true);
  return { address: groups.join(':') + (scope ? `%${scopeName(scope)}` : ''), port };
}

// ---- 连接和流 ----

export interface SendStreamGuard {
  isAuthorized(): boolean;
  replacement: Uint8Array | null;
}

export interface SendStreamResetItem {
  bytes: Uint8Array;
  guard?: SendStreamGuard;
  resend?: boolean;
  handoffOnClose?: boolean;
}

interface QueuedSendChunk {
  bytes: Uint8Array;
  offset: number;
  guard?: SendStreamGuard;
  resend?: boolean;
  handoffOnClose?: boolean;
}

/** 发往对端的一条流。写入的数据先排队，核心的发送缓冲有空位时再交进去。 */
export class SendStream {
  private readonly queue: QueuedSendChunk[] = [];
  private queued = 0;
  private finishing = false;
  private finished = false;
  private abandoned = false;
  private partialRevokeHandler?: (surviving: SendStreamResetItem[]) => void;
  private pendingPartialRevoke: SendStreamResetItem[] | null = null;

  constructor(
    private readonly connection: Connection,
    readonly id: number,
  ) {}

  onPartialRevoke(handler: (surviving: SendStreamResetItem[]) => void): void {
    this.partialRevokeHandler = handler;
  }

  /** @internal Invoked by Endpoint.service() outside `Endpoint.call()` to avoid WASM core reentrancy. */
  flushPartialRevoke(): void {
    const surviving = this.pendingPartialRevoke;
    if (!surviving) return;
    this.pendingPartialRevoke = null;
    this.partialRevokeHandler?.(surviving);
  }

  /** 还没交给核心的字节数。 */
  get pendingBytes(): number {
    return this.queued;
  }

  /**
   * 交给了核心、还在核心缓冲里的字节：没发出的加上发出了还没确认的。连接关了、核心不提供时为 0。和 {@link pendingBytes} 加起来是
   * 这条流排着的全部。
   */
  get coreBufferedBytes(): number {
    if (this.connection.closed) return 0;
    return this.connection.endpoint.call((core) => (core.conn_stream_buffered ? Math.max(0, core.conn_stream_buffered(this.connection.id, this.id)) : 0));
  }

  /** 写入的数据和结束标记都已交给核心。 */
  get handedOver(): boolean {
    return this.queued === 0 && (!this.finishing || this.finished);
  }

  write(data: Uint8Array, guard?: SendStreamGuard, resend?: boolean, handoffOnClose?: boolean): void {
    if (this.finishing) throw new Error('stream finished');
    if (guard && !guard.isAuthorized()) {
      if (!guard.replacement || guard.replacement.length === 0) return;
      data = guard.replacement;
      guard = undefined;
      handoffOnClose = true;
    }
    if (data.length === 0) return;
    this.queue.push({
      bytes: data,
      offset: 0,
      ...(guard ? { guard } : {}),
      ...(resend ? { resend: true } : {}),
      ...(handoffOnClose ? { handoffOnClose: true } : {}),
    });
    this.queued += data.length;
    this.connection.endpoint.schedule();
  }

  /**
   * Drains complete sanitized replacement frames still incomplete in this stream's JS queue
   * (`offset < bytes.length`, whether 0 bytes or only a prefix was accepted by the core), plus
   * replacements for any queued guarded frames already revoked when the connection closes.
   */
  takeIncompleteReplacements(): SendStreamResetItem[] {
    if (this.queue.length === 0) return [];
    const handoff: SendStreamResetItem[] = [];
    for (const item of this.queue) {
      if (item.offset >= item.bytes.length) continue;
      if (item.handoffOnClose) {
        handoff.push({ bytes: item.bytes, ...(item.resend ? { resend: true } : {}), handoffOnClose: true });
      } else if (item.guard && !item.guard.isAuthorized()) {
        const replacement = item.guard.replacement;
        if (replacement && replacement.length > 0) {
          handoff.push({ bytes: replacement, ...(item.resend ? { resend: true } : {}), handoffOnClose: true });
        }
      }
    }
    this.queue.length = 0;
    this.queued = 0;
    return handoff;
  }

  /** 不再写了。之前写入的数据发完后，对端会收到 `end`。默认流不能结束。 */
  finish(): void {
    this.finishing = true;
    this.connection.endpoint.schedule();
  }

  /**
   * 放弃这条流：排在这里的和核心里还没发出的字节都不再发，流随即结束；已经发出、还没确认的照常送到（见核心的 `abandon_stream`）。
   * 对端看到的是一条提前结束的流，要自己看出内容不全。`finish` 之后也能放弃：结束标记还没发出时，核心里没发的字节照样丢掉。
   * 返回丢掉的字节数；核心没有这个能力（旧版）、已经放弃过、结束标记已经发出、流不在了或连接关了时返回 `null`，这时什么都没改。
   */
  abandon(): number | null {
    if (this.connection.closed || this.abandoned) return null;
    const dropped = this.connection.endpoint.call((core) => (core.conn_abandon ? core.conn_abandon(this.connection.id, this.id) : -3));
    const local = this.queued;
    if (dropped === -3 || (dropped < 0 && local === 0)) return null;
    this.abandoned = true;
    this.queue.length = 0;
    this.queued = 0;
    this.finishing = true;
    this.finished = true;
    this.connection.sendStreams.delete(this.id);
    this.connection.endpoint.schedule();
    return Math.max(0, dropped) + local;
  }

  /** 这条流的进展；核心不提供（旧版）、连接关了时是 `null`；写完并全部被确认后是 `null`（流在核心里已经不在了）。 */
  progress(): StreamProgress | null {
    if (this.connection.closed) return null;
    return this.connection.endpoint.call((core, io) => {
      if (!core.conn_stream_progress) return null;
      const count = core.conn_stream_progress(this.connection.id, this.connection.endpoint.now(), this.id);
      if (count < 3) return null;
      const view = io();
      const v = new Float64Array(view.buffer.slice(view.byteOffset, view.byteOffset + count * 8));
      return { ackedBytes: v[0], bufferedBytes: v[1], stalledUs: v[2] };
    });
  }

  /** 调到八档里的第 `level` 档（见 {@link PRIORITY_LEVELS}），下一个分片起生效。核心不支持或流不在了时返回 false。 */
  setLevel(level: number): boolean {
    if (this.connection.closed || !Number.isInteger(level) || level < 0 || level >= PRIORITY_LEVELS) return false;
    return this.connection.endpoint.call((core) => (core.conn_set_level ? core.conn_set_level(this.connection.id, this.id, level) === 1 : false));
  }

  /** @internal 尽量把排队的数据交给核心，返回是否交出了数据。 */
  drain(core: Exports, io: () => Uint8Array, now: number): boolean {
    let moved = false;
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head.offset > 0 && head.guard && !head.guard.isAuthorized()) {
        // A prefix was already accepted by the WASM core before revocation: never submit the suffix.
        // Abandon this stream and hand surviving/replacement frames back so the channel can reset cleanly.
        const surviving: SendStreamResetItem[] = [];
        if (head.guard.replacement && head.guard.replacement.length > 0) {
          surviving.push({ bytes: head.guard.replacement, ...(head.resend ? { resend: true } : {}), handoffOnClose: true });
        }
        for (let i = 1; i < this.queue.length; i++) {
          const item = this.queue[i]!;
          if (item.guard && !item.guard.isAuthorized()) {
            if (item.guard.replacement && item.guard.replacement.length > 0) {
              surviving.push({ bytes: item.guard.replacement, ...(item.resend ? { resend: true } : {}), handoffOnClose: true });
            }
          } else {
            surviving.push({
              bytes: item.bytes,
              ...(item.guard ? { guard: item.guard } : {}),
              ...(item.resend ? { resend: true } : {}),
              ...(item.handoffOnClose ? { handoffOnClose: true } : {}),
            });
          }
        }
        this.abandoned = true;
        this.queue.length = 0;
        this.queued = 0;
        this.finishing = true;
        this.finished = true;
        this.connection.sendStreams.delete(this.id);
        core.conn_abandon?.(this.connection.id, this.id);
        this.pendingPartialRevoke = surviving;
        return false;
      }
      if (head.offset === 0 && head.guard && !head.guard.isAuthorized()) {
        this.queued -= head.bytes.length;
        if (head.guard.replacement && head.guard.replacement.length > 0) {
          head.bytes = head.guard.replacement;
          head.guard = undefined;
          head.handoffOnClose = true;
          this.queued += head.bytes.length;
        } else {
          this.queue.shift();
          continue;
        }
      }
      const remaining = head.bytes.length - head.offset;
      const chunk = head.bytes.subarray(head.offset, head.offset + Math.min(remaining, IO_LEN));
      io().set(chunk);
      const accepted = core.conn_send(this.connection.id, now, this.id, chunk.length);
      if (accepted <= 0) break;
      moved = true;
      this.queued -= accepted;
      head.offset += accepted;
      if (head.offset >= head.bytes.length) this.queue.shift();
      if (accepted < chunk.length) break;
    }
    if (this.queue.length === 0 && this.finishing && !this.finished) {
      this.finished = core.conn_finish(this.connection.id, this.id) === 1;
    }
    // 交完了：这里再没有它的事（进度、缓冲和放弃都按流号直接问核心），不再留在连接的表里。会话一条大消息一条流，
    // 长连着的连接上流越来越多，每一轮都要过一遍这张表（2026-11-22）。
    if (this.finished && this.queue.length === 0) this.connection.sendStreams.delete(this.id);
    return moved;
  }
}

/** 对端开的一条流：`data` 按序给出到达的数据，`end` 表示对端写完了、数据也全读走了。 */
export class RecvStream extends EventEmitter {
  constructor(readonly id: number) {
    super();
  }
}

/** `local` 这一端关的，`peer` 对端发来了关闭包，`dead` 超时或认证失败判死，`endpoint` 整个端点关了。 */
export type CloseReason = 'local' | 'peer' | 'dead' | 'endpoint';

/**
 * 一条加密连接。事件：`established`（握手完成）、`stream`（对端开了流，给出 {@link RecvStream}）、
 * `data`（默认流的数据）、`drain`（发送流里排队的数据交给了核心，{@link SendStream.pendingBytes} 变小）、
 * `close`（{@link CloseReason}）。关闭时会告诉对端（对端的原因是 `peer`），但关闭是立刻的：
 * 还没送到的数据不再重传，要对端收全，先结束流、等确认再关（{@link Connection.closeWhenDrained}）。
 */
export class Connection extends EventEmitter {
  established = false;
  closed = false;
  /** @internal */
  readonly sendStreams = new Map<number, SendStream>();
  /** @internal */
  readonly recvStreams = new Map<number, RecvStream>();
  private defaultStream: SendStream | null = null;

  constructor(
    /** @internal */
    readonly endpoint: Endpoint,
    readonly id: number,
    readonly initiator: boolean,
    readonly remotePublicKey: Uint8Array,
  ) {
    super();
  }

  /** 核心认八档优先级（{@link PRIORITY_LEVELS}）、能放弃流、报进展：2026-11-22 以后的核心。 */
  get supportsLevels(): boolean {
    return this.endpoint.call((core) => typeof core.conn_open_stream_level === 'function');
  }

  /**
   * 开一条发往对端的流。`priority` 是三档的名字，或八档里的第几档（只在 {@link supportsLevels} 时）。流数到了上限、
   * 档不合法或核心不认八档时抛错。
   */
  openStream(priority: Priority | number = 'normal'): SendStream {
    const id = this.endpoint.call((core) => {
      if (typeof priority === 'string') return core.conn_open_stream(this.id, PRIORITY_CODE[priority]);
      if (!core.conn_open_stream_level || !Number.isInteger(priority) || priority < 0 || priority >= PRIORITY_LEVELS) return 0;
      return core.conn_open_stream_level(this.id, priority);
    }) >>> 0;
    if (id === 0) throw new Error('cannot open stream');
    const stream = new SendStream(this, id);
    this.sendStreams.set(id, stream);
    return stream;
  }

  /** 写入默认流。 */
  write(data: Uint8Array): void {
    if (!this.defaultStream) {
      this.defaultStream = new SendStream(this, 0);
      this.sendStreams.set(0, this.defaultStream);
    }
    this.defaultStream.write(data);
  }

  /** 这一端写入的数据和结束标记是否都已交给核心并被对端确认。 */
  get drained(): boolean {
    if (this.closed) return true;
    if ([...this.sendStreams.values()].some((stream) => !stream.handedOver)) return false;
    return (this.endpoint.call((core) => core.conn_state(this.id)) & STATE_UNACKED) === 0;
  }

  /** 立即关掉，不再收发。 */
  close(): void {
    this.endpoint.closeConnection(this, 'local');
  }

  /** 等写入的数据都被对端确认再关，最多等 `timeoutMs`。 */
  async closeWhenDrained(timeoutMs = 2_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!this.closed && !this.drained && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    this.close();
  }

  /** 对端握手时附带的数据，握手完成前没有。 */
  remotePayload(): Uint8Array | null {
    return this.endpoint.call((core, io) => {
      const len = core.conn_remote_payload(this.id);
      return len < 0 ? null : io().slice(0, len);
    });
  }

  /** 数据现在发往的地址。 */
  peerAddress(): PeerAddress | null {
    return this.endpoint.call((core, _io, addr) => (core.conn_peer(this.id) === 1 ? decodeAddress(addr()) : null));
  }

  /**
   * 主动验证到 `address` 的路径（打洞时验证对端的候选地址，或者手动退回中继），通过了按代价决定换不换过去。
   * 地址要来自已认证的对端或这一端自己。开始了新一轮验证时返回 `true`。
   */
  probe(address: PeerAddress): boolean {
    const started = this.endpoint.call((core, _io, addr) => {
      this.endpoint.encode(addr(), address);
      return core.probe(this.id, this.endpoint.now());
    });
    this.endpoint.schedule();
    return started === 1;
  }

  /** 仅探测到 `address` 的可达性与往返时间（不切数据路径）；结果经 `probe-rtt` 事件通知。 */
  measure(address: PeerAddress): boolean {
    const started = this.endpoint.call((core, _io, addr) => {
      if (!core.measure_probe) return 0;
      this.endpoint.encode(addr(), address);
      return core.measure_probe(this.id, this.endpoint.now());
    });
    this.endpoint.schedule();
    return started === 1;
  }

  /** 动态切换这条连接是否优先走中继（不改变当前活动路径，需再 `probe` 目标路径以切换）。 */
  setPreferRelay(prefer: boolean): void {
    this.endpoint.call((core) => {
      core.conn_set_prefer_relay?.(this.id, prefer ? 1 : 0);
    });
  }

  /** 发送方向的进展；核心不提供（旧版）或连接关了时是 `null`。 */
  sendProgress(): SendProgress | null {
    if (this.closed) return null;
    return this.endpoint.call((core, io) => {
      if (!core.conn_send_progress) return null;
      const count = core.conn_send_progress(this.id, this.endpoint.now());
      if (count !== PRIORITY_LEVELS + 1) return null;
      const view = io();
      const v = new Float64Array(view.buffer.slice(view.byteOffset, view.byteOffset + count * 8));
      return { queued: Array.from(v.subarray(0, PRIORITY_LEVELS)), stalledUs: v[PRIORITY_LEVELS] };
    });
  }

  stats(): ConnectionStats | null {
    return this.endpoint.call((core, io) => {
      const count = core.conn_stats(this.id);
      if (count < 0) return null;
      const view = io();
      const v = new Float64Array(view.buffer.slice(view.byteOffset, view.byteOffset + count * 8));
      return {
        srttUs: v[0],
        minRttUs: v[1],
        bandwidth: v[2],
        packetsSent: v[3],
        packetsReceived: v[4],
        wireBytesSent: v[5],
        wireBytesReceived: v[6],
        retransmittedSegments: v[7],
        handshakeRttUs: v[8],
        unauthenticatedPackets: v[9],
        replayedPackets: v[10],
        pathChallenges: v[11],
        migrations: v[12],
        pathProbes: v[13],
        fallbackProbes: v[14],
        alternatesKept: v[15],
        cookiesReceived: v[16],
        connectionIdRotations: v[17],
        connectionIdExhaustions: v[18],
        connectionIdsRetired: v[19],
        connectionIdPackets: v[20],
        connectionIdRetransmissions: v[21],
        acknowledgedBytes: v[22] ?? 0,
      };
    });
  }
}

/**
 * 上层自己的通道（经中继转发等）。端点把发往它的数据报交给创建时给的 `send`，从通道收到的数据报用 {@link Link.deliver} 交回来。
 * 通道不保证送到，和 UDP 一样，可靠和加密都在核心里。
 */
export class Link {
  closed = false;

  constructor(
    private readonly endpoint: Endpoint,
    readonly id: number,
    readonly cost: number,
    private readonly sendDatagram: (datagram: Uint8Array) => void,
  ) {}

  get address(): LinkAddress {
    return { link: this.id };
  }

  /** 从这个通道收到了一个数据报。 */
  deliver(datagram: Uint8Array): void {
    if (!this.closed) this.endpoint.receiveLink(this, datagram);
  }

  /** @internal */
  send(datagram: Uint8Array): void {
    if (!this.closed) this.sendDatagram(datagram);
  }

  /** 不再用这个通道：之后发往它的包都丢掉，连接会自己退回别的路径或者判死。 */
  close(): void {
    this.closed = true;
  }
}

/**
 * 一个本地 UDP 端口和上面的所有连接。事件：`connection`（接受了别人发起的连接）、
 * `error`（核心出错，端点已经关掉）。
 */
export class Endpoint extends EventEmitter {
  private readonly core: Exports;
  private readonly connections = new Map<number, Connection>();
  private readonly epoch = performance.now();
  private readonly ephemerals = new Map<number, KeyObject>();
  private readonly keys = new Map<number, KeyObject>();
  private readonly links = new Map<number, Link>();
  private nextLink = 1;
  private nextHandle = 1;
  private socket: dgram.Socket | null = null;
  /** 交给套接字、还没回调的 UDP 发送数，见 {@link CLOSE_DRAIN_MS}。 */
  private pendingSends = 0;
  private drained: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private immediate: NodeJS.Immediate | null = null;
  /** 最近一次把收到的数据报交给核心的时刻（{@link now} 的微秒数），见 {@link INBOUND_CLOCK_US}。 */
  private inboundAtUs = Number.NEGATIVE_INFINITY;
  private busy = false;
  private broken: Error | null = null;
  private panicMessage = '';
  private sendErrors = 0;
  private consecutiveSendErrors = 0;
  private rebinding: Promise<void> | null = null;
  private readonly ioOffset: number;
  private readonly addrOffset: number;
  readonly publicKey: Uint8Array;

  private constructor(private readonly options: EndpointOptions) {
    super();
    this.publicKey = publicKeyOf(options.identity);
    const instance = new WebAssembly.Instance(options.module ?? loadModule(), { host: this.hostImports() });
    this.core = instance.exports as unknown as Exports;
    this.ioOffset = this.core.io_ptr();
    this.addrOffset = this.core.addr_ptr();
  }

  static async create(options: EndpointOptions): Promise<Endpoint> {
    const endpoint = new Endpoint(options);
    endpoint.start();
    if (options.udp !== false) {
      endpoint.socket = await endpoint.createBoundSocket(options.bind?.address ?? '0.0.0.0', options.bind?.port ?? 0);
    }
    return endpoint;
  }

  /** 当前时间：从建这个端点起的微秒数，单调递增。 */
  now(): number {
    return Math.floor((performance.now() - this.epoch) * 1000);
  }

  /** 本地 UDP 地址。没开 UDP（`udp: false`）时抛错。 */
  address(): Address {
    if (!this.socket) throw new Error('this endpoint has no UDP socket');
    const { address, port } = this.socket.address();
    return { address, port };
  }

  /** 开一条通道，见 {@link Link}。`cost` 越小越优先，UDP 地址是 0，经中继转发一般给 1。 */
  createLink(send: (datagram: Uint8Array) => void, cost = 1): Link {
    if (!Number.isInteger(cost) || cost < 0 || cost > 255) throw new Error('link cost must be 0-255');
    const link = new Link(this, this.nextLink++, cost, send);
    this.links.set(link.id, link);
    return link;
  }

  /** 从本地 UDP 端口发一个不经核心的数据报，比如查公网地址的请求。没开 UDP 时什么也不做。 */
  sendUdp(to: Address, datagram: Uint8Array): void {
    const socket = this.socket;
    if (!socket) return;
    const bytes = datagram.byteLength;
    this.pendingSends += 1;
    let settled = false;
    const done = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      if (socket === this.socket && !this.broken) {
        if (error) {
          this.sendErrors += 1;
          this.consecutiveSendErrors += 1;
          this.options.onUdpSendError?.(error, {
            consecutiveErrors: this.consecutiveSendErrors,
            totalErrors: this.sendErrors,
          });
        } else {
          this.consecutiveSendErrors = 0;
          if (this.options.udpTraffic) Atomics.add(this.options.udpTraffic, 0, BigInt(bytes));
        }
      }
      this.pendingSends -= 1;
      if (this.pendingSends === 0) this.drained?.();
    };
    try {
      socket.send(datagram, to.port, to.address, done);
    } catch (error) {
      done(error as Error);
    }
  }

  /** 向 `peer` 发起加密连接。握手在后台进行，完成时连接发出 `established`。 */
  connect(remotePublicKey: Uint8Array, peer: PeerAddress, payload: Uint8Array = new Uint8Array()): Connection {
    const prologue = this.prologueBytes();
    const id =
      this.call((core, io, addr) => {
        const view = io();
        view.set(remotePublicKey.subarray(0, PUBLIC_KEY_LEN));
        view.set(prologue, PUBLIC_KEY_LEN);
        view.set(payload, PUBLIC_KEY_LEN + prologue.length);
        this.encode(addr(), peer);
        return core.connect(this.now(), prologue.length, payload.length);
      }) >>> 0;
    if (id === 0) throw new Error('handshake could not start (payload too large?)');
    const connection = new Connection(this, id, true, new Uint8Array(remotePublicKey));
    this.connections.set(id, connection);
    this.schedule();
    return connection;
  }

  /** 这一端换了网络（换了网卡或重新绑定了端口）：让每条连接马上发包，对端跟过来。 */
  localAddressChanged(): void {
    this.call((core) => core.local_address_change(this.now()));
    this.schedule();
  }

  /**
   * 换一个本地地址重新绑定底层 UDP 套接字：先绑好新套接字再切换并关闭旧套接字，清零错误计数，
   * 不中断已建立的连接与中转通道（复用同一 Rust 核心实例）。并发调用合并为同一次重绑。`notify` 见 {@link localAddressChanged}。
   */
  async rebind(bind: Partial<Address> = {}, notify = true): Promise<void> {
    if (this.broken) throw this.broken;
    if (this.options.udp === false) throw new Error('this endpoint has no UDP socket');
    if (this.rebinding) return this.rebinding;
    const run = (async () => {
      let fallbackAddress = this.options.bind?.address ?? '0.0.0.0';
      let currentPort = 0;
      if (this.socket) {
        try {
          const current = this.socket.address();
          if (!bind.address) fallbackAddress = current.address;
          currentPort = current.port;
        } catch { /* 旧套接字可能已失效 */ }
      }
      const targetAddress = bind.address ?? fallbackAddress;
      const targetPort = bind.port ?? 0;
      const old = this.socket;
      // 固定端口重绑时须先释放旧套接字占用，否则会 EADDRINUSE；随机端口（0）则先绑好新套接字再关闭旧套接字实现无中断切换。
      if (old && targetPort > 0 && currentPort === targetPort) {
        this.socket = null;
        await new Promise<void>((resolve) => {
          try { old.close(() => resolve()); } catch { resolve(); }
        });
        if (this.broken) throw this.broken;
      }
      const next = await this.createBoundSocket(targetAddress, targetPort);
      if (this.broken) {
        try { next.close(); } catch { /* 端点在绑定途中已关闭 */ }
        throw this.broken;
      }
      const previous = this.socket;
      this.socket = next;
      this.sendErrors = 0;
      this.consecutiveSendErrors = 0;
      if (previous && previous !== next) {
        try { previous.close(); } catch { /* 旧套接字可能已关闭 */ }
      }
      if (notify && !this.broken) this.localAddressChanged();
    })();
    this.rebinding = run;
    try { await run; } finally { if (this.rebinding === run) this.rebinding = null; }
  }

  stats(): EndpointStats {
    return this.call((core, io) => {
      const count = core.stats();
      const view = io();
      const v = new Float64Array(view.buffer.slice(view.byteOffset, view.byteOffset + count * 8));
      return {
        datagramsReceived: v[0],
        bytesReceived: v[1],
        datagramsSent: v[2],
        bytesSent: v[3],
        unknownDestination: v[4],
        rejectedInitiations: v[5],
        badMac1: v[6],
        cookieReplies: v[7],
        throttledInitiations: v[8],
        sendErrors: this.sendErrors,
      };
    });
  }

  /**
   * 关掉端点：各条连接发出关闭包，对端马上知道。返回的 Promise 在套接字真正关掉后完成：
   * 先等关闭包发出去（最多 {@link CLOSE_DRAIN_MS}），线程或进程要在这之后再结束。
   */
  close(): Promise<void> {
    if (!this.socket && this.broken) return Promise.resolve();
    return this.stop(null);
  }

  // ---- 内部 ----

  private prologueBytes(): Uint8Array {
    const { prologue } = this.options;
    return typeof prologue === 'string' ? Buffer.from(prologue) : prologue;
  }

  private start(): void {
    const { maxPacketSize = 1400, recovery = 'auto', bandwidthShare = 'full', accept } = this.options;
    const sendPacketSize = Math.min(this.options.sendPacketSize ?? maxPacketSize, maxPacketSize);
    const recoveryCode = { auto: 0, lean: 1, fast: 2 }[recovery];
    const shareCode = { full: 0, fair: 1 }[bandwidthShare];
    this.call((core, io) => {
      io().set(this.publicKey);
      if (core.init(maxPacketSize, sendPacketSize, recoveryCode, shareCode) !== 0) throw new Error('invalid endpoint options');
      if (!accept) return;
      const prologue = this.prologueBytes();
      const payload = accept.payload ?? new Uint8Array();
      io().set(prologue);
      io().set(payload, prologue.length);
      core.listen(prologue.length, payload.length);
    });
  }

  private createBoundSocket(address: string, port: number): Promise<dgram.Socket> {
    const socket = dgram.createSocket(address.includes(':') ? 'udp6' : 'udp4');
    socket.on('message', (message, remote) => this.onMessage(socket, message, remote));
    // 发往已关闭端口的包换回的 ICMP、网络不可达都不是致命错误，可靠层会重传。
    socket.on('error', () => undefined);
    return new Promise((resolve, reject) => {
      const onBindError = (error: Error) => {
        try { socket.close(); } catch { /* ignore */ }
        reject(error);
      };
      socket.once('error', onBindError);
      socket.bind(port, address, () => {
        socket.off('error', onBindError);
        if (this.broken) {
          try { socket.close(); } catch { /* ignore */ }
          reject(this.broken);
          return;
        }
        resolve(socket);
      });
    });
  }

  private onMessage(socket: dgram.Socket, message: Buffer, remote: dgram.RemoteInfo): void {
    if (socket !== this.socket || this.broken || message.length > IO_LEN) return;
    this.consecutiveSendErrors = 0;
    if (this.options.udpTraffic) Atomics.add(this.options.udpTraffic, 1, BigInt(message.byteLength));
    const from = { address: remote.address, port: remote.port };
    if (this.options.intercept?.(message, from)) return;
    this.input(message, from);
  }

  /** @internal 从通道收到的数据报。 */
  receiveLink(link: Link, datagram: Uint8Array): void {
    if (this.broken || datagram.length > IO_LEN || this.links.get(link.id) !== link) return;
    this.input(datagram, link.address);
  }

  private input(datagram: Uint8Array, from: PeerAddress): void {
    this.options.tap?.('in', datagram, from);
    try {
      const now = this.now();
      this.inboundAtUs = now;
      this.call((core, io, addr) => {
        io().set(datagram);
        this.encode(addr(), from);
        core.datagram(now, datagram.length);
      });
    } catch (error) {
      this.fail(error);
      return;
    }
    this.schedule();
  }

  /** @internal 写一个地址给核心，通道带上它的代价。 */
  encode(view: Uint8Array, address: PeerAddress): void {
    encodeAddress(view, address, isLinkAddress(address) ? (this.links.get(address.link)?.cost ?? 1) : 0);
  }

  /** @internal 在这一轮事件循环末尾处理一次。 */
  schedule(): void {
    if (this.immediate || this.broken) return;
    this.immediate = setImmediate(() => {
      this.immediate = null;
      this.pump();
    });
  }

  private pump(): void {
    if (this.broken) return;
    try {
      const now = this.now();
      this.call((core) => core.tick(now));
      for (;;) {
        const id = this.call((core) => core.accept()) >>> 0;
        if (id === 0) break;
        const key = this.call((core, io) => (core.conn_remote_static(id) === PUBLIC_KEY_LEN ? io().slice(0, PUBLIC_KEY_LEN) : null));
        if (!key) continue;
        const connection = new Connection(this, id, false, key);
        this.connections.set(id, connection);
        this.emit('connection', connection);
      }
      for (const connection of [...this.connections.values()]) this.service(connection, now);
      this.flush(now);
      this.armTimer();
    } catch (error) {
      this.fail(error);
    }
  }

  private service(connection: Connection, now: number): void {
    for (let rounds = 0; !connection.closed; rounds++) {
      const state = this.call((core) => core.conn_state(connection.id));
      if ((state & STATE_EXISTS) === 0 || (state & STATE_DEAD) !== 0) {
        this.closeConnection(connection, (state & STATE_PEER_CLOSED) !== 0 ? 'peer' : 'dead');
        return;
      }
      if (!connection.established && (state & STATE_ESTABLISHED) !== 0) {
        connection.established = true;
        connection.emit('established');
        continue;
      }
      let progressed = false;
      for (;;) {
        const event = this.call((core) => core.conn_poll_event(connection.id));
        if (event < 0) break;
        progressed = true;
        if (event >= FINISHED_FLAG) {
          const id = event - FINISHED_FLAG;
          const stream = connection.recvStreams.get(id);
          connection.recvStreams.delete(id);
          stream?.emit('end');
        } else if (!connection.recvStreams.has(event)) {
          const stream = new RecvStream(event);
          connection.recvStreams.set(event, stream);
          connection.emit('stream', stream);
        }
      }
      if (this.core?.conn_poll_probe_rtt) {
        for (;;) {
          if (connection.closed) return;
          const sample = this.call((core, _io, addr) => {
            const rttUs = core.conn_poll_probe_rtt!(connection.id);
            return rttUs >= 0 ? { address: decodeAddress(addr()), rttUs } : null;
          });
          if (!sample) break;
          progressed = true;
          connection.emit('probe-rtt', sample.address, sample.rttUs);
        }
      }
      for (const id of [0, ...connection.recvStreams.keys()]) {
        for (;;) {
          if (connection.closed) return;
          const data = this.call((core, io) => {
            const len = core.conn_recv(connection.id, now, id);
            return len > 0 ? io().slice(0, len) : null;
          });
          if (!data) break;
          progressed = true;
          if (id === 0) connection.emit('data', data);
          else connection.recvStreams.get(id)?.emit('data', data);
        }
      }
      let drained = false;
      for (const stream of [...connection.sendStreams.values()]) {
        if (connection.closed) return;
        if (this.call((core, io) => stream.drain(core, io, now))) drained = true;
        stream.flushPartialRevoke();
      }
      if (drained) {
        progressed = true;
        // 排队的数据交给了核心，`pendingBytes` 变小了：按积压控制写入的上层可以接着写，不用等自己的定时器。
        connection.emit('drain');
      }
      // 应用在回调里写了数据、读完了一条流，都可能带出新的事件或数据；没有进展就停。
      if (!progressed || rounds > 64) return;
    }
  }

  private flush(now: number): void {
    for (;;) {
      const packet = this.call((core, io, addr) => {
        const len = core.transmit(now);
        return len < 0 ? null : { data: io().slice(0, len), to: decodeAddress(addr()) };
      });
      if (!packet) return;
      this.options.tap?.('out', packet.data, packet.to);
      if (isLinkAddress(packet.to)) this.links.get(packet.to.link)?.send(packet.data);
      else this.sendUdp(packet.to, packet.data);
    }
  }

  /**
   * 短于计时器精度的等待由核心判断等不等得起，计时器准的系统（Linux、macOS，精度 1 毫秒）也一样。原来这些系统一律当作等不起：
   * 两毫秒没有包到达就一轮一轮看时间，按速率发包的整段传输都占满一个核（2026-11-22，Linux、Electron 42、20 Mbit 的 4G 线路：
   * 每 MiB 285–470 毫秒 CPU，Device Link 43–46）。按 1 毫秒的计时器醒来时，核心把这期间攒下的包补发（最多一毫秒的量）。
   */
  private needsFineTimer(): boolean {
    return this.call((core) => core.fine_timer(TIMER_GRANULARITY_US)) === 1;
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const at = this.call((core) => core.next_wake());
    if (at < 0) return;
    const now = this.now();
    // 短于计时器精度的等待放到下一轮事件循环再看（计时器本来就准，或者核心说有连接等不起），长的提前一个精度醒来，剩下的同样一轮一轮看。
    // 否则交给计时器，迟到的部分核心醒来时补发。数据在传、不断有包到达时不看时间，见 INBOUND_CLOCK_US。
    const plan = wakePlan(at - now, TIMER_GRANULARITY_US, () => this.needsFineTimer(), now - this.inboundAtUs);
    if (typeof plan === 'number') this.timer = setTimeout(() => this.pump(), plan);
    else this.schedule();
  }

  /** @internal */
  closeConnection(connection: Connection, reason: CloseReason): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection.id);
    if (!this.broken) {
      this.call((core) => core.close(connection.id));
      // 核心排好了告诉对端的关闭包，这一轮末尾发出去。
      this.schedule();
    }
    connection.emit('close', reason);
  }

  /** @internal 调核心。核心出错（WebAssembly 陷阱）后实例的状态不可信，整个端点关掉。 */
  call<T>(run: (core: Exports, io: () => Uint8Array, addr: () => Uint8Array) => T): T {
    if (this.broken) throw this.broken;
    if (this.busy) throw new Error('agent-net endpoint re-entered from a callback');
    this.busy = true;
    try {
      return run(this.core, this.io, this.addr);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        const wrapped = new Error(`agent-net core trapped: ${this.panicMessage || error.message}`);
        this.busy = false;
        this.fail(wrapped);
        throw wrapped;
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private readonly io = () => new Uint8Array(this.core.memory.buffer, this.ioOffset, IO_LEN);
  private readonly addr = () => new Uint8Array(this.core.memory.buffer, this.addrOffset, ADDR_LEN);

  private fail(error: unknown): void {
    if (this.broken) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    void this.stop(failure);
    if (this.listenerCount('error') > 0) this.emit('error', failure);
  }

  private stop(failure: Error | null): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    if (this.immediate) clearImmediate(this.immediate);
    this.timer = null;
    this.immediate = null;
    for (const connection of [...this.connections.values()]) {
      if (failure) this.broken ??= failure;
      this.closeConnection(connection, 'endpoint');
    }
    // 正常关掉端点时，把各条连接的关闭包在套接字关掉之前发出去。
    if (!this.broken) this.flush(this.now());
    if (this.immediate) clearImmediate(this.immediate);
    this.immediate = null;
    this.broken ??= failure ?? new Error('endpoint closed');
    const socket = this.socket;
    this.socket = null;
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.keys.clear();
    this.ephemerals.clear();
    if (!socket) return Promise.resolve();
    if (failure || this.pendingSends === 0) {
      socket.close();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.drained = null;
        socket.close();
        resolve();
      };
      const timer = setTimeout(finish, CLOSE_DRAIN_MS);
      this.drained = finish;
    });
  }

  private hostImports(): Record<string, (...args: number[]) => number | void> {
    const memory = () => new Uint8Array(this.core.memory.buffer);
    const bytes = (ptr: number, len: number) => new Uint8Array(this.core.memory.buffer, ptr, len);
    const nonceOf = (high: number, low: number) => {
      // AESGCM：4 个零字节加 8 字节大端计数。
      const nonce = Buffer.alloc(12);
      nonce.writeUInt32BE(high >>> 0, 4);
      nonce.writeUInt32BE(low >>> 0, 8);
      return nonce;
    };
    const handle = () => this.nextHandle++;
    const keyOf = (id: number) => {
      const key = this.keys.get(id);
      if (!key) throw new Error(`unknown key ${id}`);
      return key;
    };
    return {
      random: (ptr, len) => {
        randomFillSync(bytes(ptr, len));
      },
      panic: (ptr, len) => {
        this.panicMessage = Buffer.from(bytes(ptr, len)).toString('utf8');
      },
      ephemeral_new: (publicOut) => {
        const { privateKey, publicKey } = generateKeyPairSync('x25519');
        const der = publicKey.export({ format: 'der', type: 'spki' });
        memory().set(der.subarray(der.length - PUBLIC_KEY_LEN), publicOut);
        const id = handle();
        this.ephemerals.set(id, privateKey);
        return id;
      },
      ephemeral_drop: (id) => {
        this.ephemerals.delete(id);
      },
      dh_static: (peer, out) => this.x25519(this.options.identity, bytes(peer, PUBLIC_KEY_LEN), out),
      dh_ephemeral: (id, peer, out) => {
        const secret = this.ephemerals.get(id);
        return secret ? this.x25519(secret, bytes(peer, PUBLIC_KEY_LEN), out) : 0;
      },
      sha256: (ptr, len, out) => {
        memory().set(createHash('sha256').update(bytes(ptr, len)).digest(), out);
      },
      hmac_sha256: (key, ptr, len, out) => {
        memory().set(createHmac('sha256', bytes(key, 32)).update(bytes(ptr, len)).digest(), out);
      },
      key_new: (ptr) => {
        const id = handle();
        const raw = Buffer.from(bytes(ptr, 32));
        this.keys.set(id, createSecretKey(raw));
        raw.fill(0);
        return id;
      },
      key_drop: (id) => {
        this.keys.delete(id);
      },
      seal: (id, high, low, ad, adLen, buffer, len, tagOut) => {
        const cipher = createCipheriv('aes-256-gcm', keyOf(id), nonceOf(high, low), { authTagLength: 16 });
        cipher.setAAD(bytes(ad, adLen));
        const sealed = cipher.update(bytes(buffer, len));
        cipher.final();
        memory().set(sealed, buffer);
        memory().set(cipher.getAuthTag(), tagOut);
      },
      open: (id, high, low, ad, adLen, buffer, len, tag) => {
        const decipher = createDecipheriv('aes-256-gcm', keyOf(id), nonceOf(high, low), { authTagLength: 16 });
        decipher.setAAD(bytes(ad, adLen));
        decipher.setAuthTag(bytes(tag, 16));
        const opened = decipher.update(bytes(buffer, len));
        try {
          decipher.final();
        } catch {
          return 0;
        }
        memory().set(opened, buffer);
        return 1;
      },
      admit: (remote, payload, payloadLen, address) => {
        const admit = this.options.accept?.admit;
        if (!admit) return 0;
        try {
          const peer = {
            publicKey: bytes(remote, PUBLIC_KEY_LEN).slice(),
            payload: bytes(payload, payloadLen).slice(),
            from: decodeAddress(bytes(address, ADDR_LEN).slice()),
          };
          return admit(peer) ? 1 : 0;
        } catch {
          return 0;
        }
      },
    };
  }

  private x25519(privateKey: KeyObject, peer: Uint8Array, out: number): number {
    try {
      const shared = diffieHellman({ privateKey, publicKey: publicKeyObject(peer) });
      new Uint8Array(this.core.memory.buffer).set(shared, out);
      return 1;
    } catch {
      return 0;
    }
  }
}
