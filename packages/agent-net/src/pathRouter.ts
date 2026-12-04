/**
 * 直连与中转之间怎么选路（2026-11-22 #12175，自动 / 直连 / 中转、双路往返）：两种传输共用这一份，WASM 的 `transport.ts` 和原生引擎的
 * `nativeTransport.ts`（手机与 2026-11-23 起的 Desktop）各自只提供怎么探测、怎么测速、怎么改代价。这里不依赖 Node，手机也能用。
 *
 * - 测速只验证一条路径并量往返、不换数据路径（核心的 `measure`）；探测验证通过就按代价换过去（`probe`）。
 * - 直连时定期测中转、优先中转时测直连，详情页因此有两路往返，自动模式也能察觉线路变化。
 * - 自动模式（第一性原理：优先选明显更快的路，仅留最小防抖滞回）：
 *   直连比中转慢至少 clamp(25ms, 中转×25%, 50ms) 时切中转；直连恢复到比中转慢 ≤ 15ms 时切回直连；
 *   常规切换 30 秒冷却，若当前线路严重劣化（慢 ≥ 2 倍且差 ≥ 100ms）则跳过冷却立即切换。
 * - 两条线路按同一口径比（2026-12-03 用户要求，Lizi 真机日志里直连 298ms、中转 92ms 却在两条线之间每 30 秒来回切）：
 *   在用线路的往返是带着真实流量量的、会含排队，备用线路是空着测的。所以两条都取最近一段时间里空闲时的最好值，
 *   在用线路最近一直在忙（连接收发超过 `AUTO_BUSY_BYTES_PER_SEC`）就不按往返换线，留给核心在线路真断时自己退。
 *   换线要隔至少 `AUTO_CONFIRM_MS` 再评估一次仍然这么判断才换；连接后的第一次判断和用户切回「自动」时立即生效。
 * - 自动选路要走中转、连接却在直连上（中转断了一下，核心自己退回了直连；或对端把连接拉了过去）：判断没变，原来不会再切，
 *   同一天真机上在慢 3 倍的直连上停了两个小时。现在每轮重验时发现就按 `RETURN_TO_RELAY_WAITS_MS` 等一会儿再验中转、通了换回去；
 *   本机和对端到中转的走法都至少稳定 `RELAY_LEG_STABLE_MS`。回去后很快又掉才越等越久，在中转上撑过 `RETURN_TO_RELAY_RESET_MS`
 *   就从头算：偶尔断一下的中转照样用，真不稳的中转不来回跳。
 * - 不是选路要中转、核心自己退到了中转时（直连连续超时，或跟着对端去了中转），约 1 秒后就把直连再验一轮，不等常规重探
 *   （`FALLBACK_REPROBE_MS`，2026-12-03）。
 * - 两端的偏好经控制流同步（`{"pathPreference":…,"autoRelay":…}`）：一端指定了就按它，两端都自动时任一端要中转就走中转。
 * - 两端各自到中转走 UDP 还是 WebSocket 也经控制流告诉对方（`{"relayVia":"udp"|"websocket"}`，2026-11-27 用户要求：
 *   拓扑图经中转的线上写对方那一段的走法，本机那一段写在本机到中转的线上）。控制流一准备好就说一次，之后每轮重验时
 *   发现变了再说；旧节点不认识这个字段，照旧忽略，这一端也就一直不知道对方那段怎么走。
 */
import {
  isPrivateCandidateAddress,
  type DirectConnectBlocker,
  type PathPreference,
  type PeerPathMetrics,
  type PeerRelayVia,
  type RelayRoute,
} from './types.js';

/** 备用路径（直连时测中转，或优先中转时测直连）的首次与定期测速间隔。 */
export const STANDBY_INITIAL_MEASURE_MS = 2_000;
/** 备用路径测速结果超过这么久未更新就视为过期，不再在详情里展示旧值。 */
export const PATH_RTT_STALE_MS = 120_000;
/** 自动选路切中转的最小/最大收益门槛与比例：clamp(25ms, relay*25%, 50ms)。 */
export const AUTO_RELAY_MIN_DELTA_MS = 25;
export const AUTO_RELAY_MAX_DELTA_MS = 50;
export const AUTO_RELAY_RATIO_MARGIN = 0.25;
/** 自动选路回切直连的滞回容忍：直连比中转慢 ≤ 15ms（或更快）即切回直连。 */
export const AUTO_DIRECT_RECOVER_DELTA_MS = 15;
/** 常规切换防抖冷却期（ms）。 */
export const AUTO_SWITCH_COOLDOWN_MS = 30_000;
/** 严重劣化破冷却门槛：当前线路慢 ≥ 2 倍且差 ≥ 100ms 时立即切换，不等冷却期。 */
export const AUTO_EMERGENCY_RATIO = 2;
export const AUTO_EMERGENCY_DELTA_MS = 100;
/** 兼容旧导出名。 */
export const AUTO_RELAY_RATIO = 1 + AUTO_RELAY_RATIO_MARGIN;
export const AUTO_RELAY_DELTA_MS = AUTO_RELAY_MIN_DELTA_MS;
export const AUTO_DIRECT_RECOVER_RATIO = 1;
/** 核心一次最多同时验证 4 条路径，再多会把先开始的挤掉，所以每轮最多验这么多个，下一轮接着验后面的。 */
export const PROBES_PER_ROUND = 4;
/** 持续走中转时直连重探的有界退避倍数（默认 10s → 20s → 40s → 60s），避免不可直连对端永久高频空探。 */
const REPROBE_BACKOFF_MULTIPLIERS = [1, 2, 4, 6] as const;
/**
 * 不是选路要中转、核心自己从直连退到了中转（直连连续超时，或空闲时跟着对端去了中转）后，过这么久就把刚才在用的直连再验一轮，
 * 不等常规重探（10 秒起、之后 20／40／60 秒）。同一段直连里接连再退，等待逐次翻倍，最多到常规重探间隔；直连稳定满
 * {@link FALLBACK_STREAK_RESET_MS} 后从头算。验证没通过不换路径，直连真断了也只是多几个验证小包。
 * 2026-12-03 局域网现场：旧端（v0.1.150）在约 200ms 内回到直连。空闲对端可能已跟到中转，要等下一轮重探才会再验直连。
 */
export const FALLBACK_REPROBE_MS = 1_000;
/** 直连连续用满这么久，上面的翻倍从头算。 */
export const FALLBACK_STREAK_RESET_MS = 60_000;

/**
 * 连接在一段时间里平均收发超过这么多（字节/秒）就算在忙：这时在用线路的往返含排队，不拿它和空测的备用线路比。
 * 远程任务的文字来往远低于这个量，传文件、同步大量数据时才会超过。
 */
export const AUTO_BUSY_BYTES_PER_SEC = 64 * 1024;
/** 判断忙不忙至少看这么长一段的收发量，界面频繁读取时不至于拿一两百毫秒的突发下结论。 */
export const AUTO_BUSY_WINDOW_MS = 5_000;
/** 比较时取最近这段时间里空闲时的最好往返：在用线路每轮重验（10 秒）取一次，备用线路约 30 秒测一次。 */
export const ACTIVE_RTT_WINDOW_MS = 30_000;
export const STANDBY_RTT_WINDOW_MS = 60_000;
/** 要换线时隔至少这么久再评估一次，仍然这么判断才换；一次偶然的高往返不换线。 */
export const AUTO_CONFIRM_MS = 5_000;
/**
 * 要走中转、却被退到了直连：等这么久再回中转。回去后不到 `RETURN_TO_RELAY_RESET_MS` 又掉，说明中转真的不稳，下一次等下一档。
 * 中转只是偶尔断一下（每次核心退回卡 1～2 秒），在慢得多的直连上久留反而让每条消息都多等：2026-12-03 模拟中转平均 4 分钟断
 * 一次、每次 1～15 秒时，原来的 60 秒起、在中转上稳 10 分钟才重算，只用上了中转更快时段的三成。
 */
export const RETURN_TO_RELAY_WAITS_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;
/** 回到中转后连续撑过这么久，就算这次回去成功，等待从第一档重新算。 */
export const RETURN_TO_RELAY_RESET_MS = 120_000;
/** 本机或对端到中转的走法（UDP / WebSocket）刚变过时，至少稳定这么久才回中转。 */
export const RELAY_LEG_STABLE_MS = 30_000;
/** 每条线路记的往返样本：在用线路的读数最多每秒记一条，超出备用窗口的丢掉。 */
const RTT_SAMPLE_MIN_GAP_MS = 1_000;

export function autoRelaySwitchMarginMs(relayRttMs: number): number {
  return Math.min(
    AUTO_RELAY_MAX_DELTA_MS,
    Math.max(AUTO_RELAY_MIN_DELTA_MS, relayRttMs * AUTO_RELAY_RATIO_MARGIN),
  );
}

export function decideAutoPreferRelay(input: {
  currentPreferRelay: boolean;
  directRttMs: number | null;
  relayRttMs: number | null;
  msSinceLastSwitch: number;
}): boolean {
  const { currentPreferRelay, directRttMs, relayRttMs, msSinceLastSwitch } = input;
  if (directRttMs === null || relayRttMs === null) return currentPreferRelay;
  if (!currentPreferRelay) {
    const severe =
      directRttMs >= relayRttMs * AUTO_EMERGENCY_RATIO &&
      directRttMs - relayRttMs >= AUTO_EMERGENCY_DELTA_MS;
    if (!severe && msSinceLastSwitch < AUTO_SWITCH_COOLDOWN_MS) return false;
    return directRttMs - relayRttMs >= autoRelaySwitchMarginMs(relayRttMs);
  }
  const severe =
    relayRttMs >= directRttMs * AUTO_EMERGENCY_RATIO &&
    relayRttMs - directRttMs >= AUTO_EMERGENCY_DELTA_MS;
  if (!severe && msSinceLastSwitch < AUTO_SWITCH_COOLDOWN_MS) return true;
  return !(directRttMs <= relayRttMs + AUTO_DIRECT_RECOVER_DELTA_MS);
}

export function isPathPreference(value: unknown): value is PathPreference {
  return value === 'auto' || value === 'direct' || value === 'relay';
}

/** A direct UDP address. */
export interface DirectAddress { address: string; port: number }
const sameAddress = (a: DirectAddress | null, b: DirectAddress | null): boolean =>
  a !== null && b !== null && a.address === b.address && a.port === b.port;

/**
 * What a transport's channel gives the router. `R` is how that transport names the relay path (the WASM driver's link address,
 * the engine's `{ link }`); direct paths are UDP addresses on both.
 */
export interface PathRoutePort<R> {
  /** The channel or its connection is closed: nothing more is sent. */
  closed(): boolean;
  path(): 'direct' | 'relay' | null;
  /** The peer's UDP address while the data path is direct. */
  directAddress(): DirectAddress | null;
  /** The data path's smoothed round trip, in ms. */
  activeRttMs(): number | null;
  /** This peer's relay path, when there is a relay. */
  relayAddress(): R | null;
  /** Validate a path and move data onto it when it passes and costs no more. */
  probe(address: DirectAddress | R): void;
  /** Validate a path and measure its round trip without moving data (a `probe-rtt` sample comes back). */
  measure(address: DirectAddress | R): void;
  /** Make the relay path cheaper than direct ones (or not), for this connection. */
  setPreferRelay(prefer: boolean): void;
  /** One line on the control stream. */
  writeControl(line: string): void;
  /** How this computer's relayed datagrams reach the relay now (types.ts `RelayRoute`); null without a relay. */
  localRelayVia?(): RelayRoute['via'] | null;
  /** Emitted at most once per blocker transition when a peer remains on relay (enums, counts, RTT ms only). */
  onRelayDiagnostics?(info: {
    reason: DirectConnectBlocker;
    peerPublicCandidates: number;
    peerLocalCandidates: number;
    directRttMs: number | null;
    relayRttMs: number | null;
  }): void;
  /**
   * Bytes this connection has put on and taken off the wire so far, on any path. Lets auto routing tell a busy data path,
   * whose round trip includes queueing, from an idle one. Without it every reading counts as idle (the old behavior).
   */
  wireBytes?(): number | null;
  /** Auto-route decisions and returns to the relay, for the log (enums, counts and RTT ms only). */
  onRouteEvent?(event: PathRouteEvent): void;
}

export type PathRouteEvent =
  | { kind: 'auto-switch'; to: 'direct' | 'relay'; directRttMs: number | null; relayRttMs: number | null }
  | { kind: 'return-to-relay'; attempt: number; offRelayMs: number; directRttMs: number | null; relayRttMs: number | null };

interface RttSample { at: number; rttMs: number; active: boolean; busy: boolean; address: DirectAddress | null }

function isPeerRelayVia(value: unknown): value is PeerRelayVia {
  return value === 'udp' || value === 'websocket' || value === 'webrtc';
}

export class PathRouter<R> {
  private candidates: DirectAddress[] = [];
  /** 下一轮从第几个候选地址验起。 */
  private nextCandidate = 0;
  private lastDirectAddress: DirectAddress | null = null;
  private lastObservedPath: 'direct' | 'relay' | null = null;
  private measuredDirectRttMs: number | null = null;
  private measuredDirectAt = 0;
  private measuredRelayRttMs: number | null = null;
  private measuredRelayAt = 0;
  private localPreference: PathPreference = 'auto';
  private peerPreference: PathPreference = 'auto';
  private autoPreferRelay = false;
  private peerAutoPreferRelay = false;
  private lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
  /** What this side last told the peer about its relay leg, and what the peer last told this side about its own. */
  private announcedRelayVia: RelayRoute['via'] | null = null;
  private peerRelayVia: PeerRelayVia | null = null;
  private reprobe: ReturnType<typeof setTimeout> | null = null;
  private reprobeStep = 0;
  private lastRelayDegradeProbeAt = Number.NEGATIVE_INFINITY;
  private running = false;
  /** 正在跑常规重探这一轮：这一轮自己会验直连，这时看到退回中转不另排快速回探。 */
  private reprobing = false;
  /** 见 FALLBACK_REPROBE_MS：快速回探的计时器、这段直连里已经接连退了几次、最近一次看到走直连从什么时候起。 */
  private fallbackReprobe: ReturnType<typeof setTimeout> | null = null;
  private fallbackStreak = 0;
  private directSince = Number.NEGATIVE_INFINITY;
  /** 路径变了、`pathMetrics` 还没据此补测备用路径：变化可能先由传输报来（observePath），不只在读状态时发现。 */
  private pathChangePending = false;
  private standbyMeasure: ReturnType<typeof setInterval> | null = null;
  private initialStandbyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sanitized direct-connect failure tracking (emitted at most once per distinct blocker reason). */
  private probeRoundsAttempted = 0;
  private directProbeAnswered = false;
  private relayReprobeTicks = 0;
  private lastReportedBlocker: DirectConnectBlocker | null = null;
  /** Round-trip samples per path (data-path readings and standby measurements), newest last. */
  private readonly samples: Record<'direct' | 'relay', RttSample[]> = { direct: [], relay: [] };
  /** The wire-byte count at the start of the current busy window, and whether the last full window was busy. */
  private trafficMark: { at: number; bytes: number } | null = null;
  private busy = false;
  /** An auto decision has been made with both round trips known; until then the first one applies at once. */
  private autoDecided = false;
  /** A switch the last evaluation wanted, waiting for a later one to agree. */
  private pendingAutoFlip: { preferRelay: boolean; since: number } | null = null;
  /** Relay is wanted: since when the data path has been off it (null while on it), and since when on it. */
  private offRelaySince: number | null = null;
  private onRelaySince: number | null = null;
  private returnAttempts = 0;
  /** Last time either side's relay leg changed between UDP and WebSocket. */
  private relayLegChangedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly port: PathRoutePort<R>,
    private readonly reprobeMs: number,
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = () => Math.random(),
  ) {}

  /** 还在走中转时按有界退避与抖动定期验证一轮，并定期轻测备用路径往返。连接关闭时调 `stop`。 */
  start(): void {
    this.running = true;
    this.reprobeStep = 0;
    this.scheduleReprobe();
    const standbyMs = this.reprobeMs * 3;
    this.initialStandbyTimer = setTimeout(() => {
      this.initialStandbyTimer = null;
      this.measureStandbyPath();
    }, Math.min(STANDBY_INITIAL_MEASURE_MS, standbyMs));
    (this.initialStandbyTimer as { unref?: () => void }).unref?.();
    this.standbyMeasure = setInterval(() => this.measureStandbyPath(), standbyMs);
    (this.standbyMeasure as { unref?: () => void }).unref?.();
  }
  stop(): void {
    this.running = false;
    if (this.reprobe) clearTimeout(this.reprobe);
    this.reprobe = null;
    if (this.standbyMeasure) clearInterval(this.standbyMeasure);
    this.standbyMeasure = null;
    if (this.initialStandbyTimer) clearTimeout(this.initialStandbyTimer);
    this.initialStandbyTimer = null;
    this.cancelFallbackReprobe();
  }

  /**
   * 传输看到数据路径变了（或者读状态时发现变了）时调。从直连退到中转、又不是选路要中转时，按 FALLBACK_REPROBE_MS 很快把直连再验一轮；
   * 回到直连时取消。返回路径是否和上次看到的不同。
   */
  observePath(active: 'direct' | 'relay' | null = this.port.path()): boolean {
    if (active === null || active === this.lastObservedPath) return false;
    const previous = this.lastObservedPath;
    this.lastObservedPath = active;
    this.pathChangePending = true;
    const now = this.now();
    if (active === 'direct') {
      this.cancelFallbackReprobe();
      this.directSince = now;
      const addr = this.port.closed() ? null : this.port.directAddress();
      if (addr) this.lastDirectAddress = addr;
    } else if (previous === 'direct') {
      this.scheduleFallbackReprobe(now);
    }
    return true;
  }

  private scheduleFallbackReprobe(now: number): void {
    if (!this.running || this.reprobing || this.port.closed() || this.effectivePreferRelay() || this.fallbackReprobe) return;
    if (now - this.directSince >= FALLBACK_STREAK_RESET_MS) this.fallbackStreak = 0;
    const delay = Math.min(this.reprobeMs, FALLBACK_REPROBE_MS * 2 ** Math.min(this.fallbackStreak, 16));
    this.fallbackStreak += 1;
    this.fallbackReprobe = setTimeout(() => {
      this.fallbackReprobe = null;
      if (!this.running || this.port.closed() || this.port.path() !== 'relay' || this.effectivePreferRelay()) return;
      const targets = this.pickDirectTargets();
      if (targets.length === 0) return;
      // 和常规重探一样：自动模式先只测速，测出直连不比中转明显慢才由 onProbeRtt 换过去。
      const measureFirst = this.localPreference === 'auto' && this.port.relayAddress() !== null;
      for (const target of targets) {
        if (measureFirst) this.port.measure(target);
        else this.port.probe(target);
      }
      this.scheduleReprobe();
    }, delay);
    (this.fallbackReprobe as { unref?: () => void }).unref?.();
  }

  private cancelFallbackReprobe(): void {
    if (this.fallbackReprobe) clearTimeout(this.fallbackReprobe);
    this.fallbackReprobe = null;
  }

  private scheduleReprobe(): void {
    if (!this.running || this.port.closed()) return;
    if (this.reprobe) clearTimeout(this.reprobe);
    const multiplier = REPROBE_BACKOFF_MULTIPLIERS[Math.min(this.reprobeStep, REPROBE_BACKOFF_MULTIPLIERS.length - 1)];
    const baseDelay = this.reprobeMs * multiplier;
    const delay = this.reprobeStep > 0 ? Math.max(1, Math.round(baseDelay * (0.85 + this.random() * 0.3))) : baseDelay;
    this.reprobe = setTimeout(() => {
      this.reprobe = null;
      if (!this.running || this.port.closed()) return;
      this.reprobing = true;
      try {
        const probedOnDegrade = this.announceRelayVia();
        const autoSwitchedToDirect = this.localPreference === 'auto' && this.evaluateAutoRoute(true) && !this.effectivePreferRelay();
        const current = this.port.path();
        this.observePath(current);
        if (current === 'direct') {
          this.resetRelayDiagnostics();
          this.reprobeStep = 0;
        } else if (current === 'relay' && !this.effectivePreferRelay() && !probedOnDegrade && !autoSwitchedToDirect && this.candidates.length > 0) {
          // 这一轮就验直连，先前排的快速回探不用再跑。
          this.cancelFallbackReprobe();
          this.probeCandidates();
          this.reprobeStep = Math.min(this.reprobeStep + 1, REPROBE_BACKOFF_MULTIPLIERS.length - 1);
        }
        if (current === 'relay') {
          this.relayReprobeTicks += 1;
          this.maybeReportRelayBlocker();
        }
      } finally {
        this.reprobing = false;
      }
      this.keepOnPreferredRelay();
      this.scheduleReprobe();
    }, delay);
    (this.reprobe as { unref?: () => void }).unref?.();
  }

  /**
   * Relay is wanted but the data path is direct: the relay path stopped answering and the core fell back, or the peer moved
   * the connection. The preference did not change, so nothing else would switch back. After a wait that grows when returning
   * keeps failing, and once both relay legs have been steady for a while, validate the relay path again; the core moves the
   * data back when it passes. Steady time on the relay resets the wait.
   */
  private keepOnPreferredRelay(): void {
    const now = this.now();
    const current = this.port.path();
    if (!this.effectivePreferRelay() || current === null) {
      this.offRelaySince = null;
      this.onRelaySince = null;
      return;
    }
    if (current === 'relay') {
      this.offRelaySince = null;
      this.onRelaySince ??= now;
      if (now - this.onRelaySince >= RETURN_TO_RELAY_RESET_MS) this.returnAttempts = 0;
      return;
    }
    this.onRelaySince = null;
    if (this.offRelaySince === null) {
      this.offRelaySince = now;
      return;
    }
    const wait = RETURN_TO_RELAY_WAITS_MS[Math.min(this.returnAttempts, RETURN_TO_RELAY_WAITS_MS.length - 1)];
    const offRelayMs = now - this.offRelaySince;
    if (offRelayMs < wait || now - this.relayLegChangedAt < RELAY_LEG_STABLE_MS) return;
    const relay = this.port.relayAddress();
    if (!relay) return;
    this.returnAttempts += 1;
    this.offRelaySince = now;
    const { directRttMs, relayRttMs } = this.pathMetrics('passive');
    this.port.onRouteEvent?.({ kind: 'return-to-relay', attempt: this.returnAttempts, offRelayMs, directRttMs, relayRttMs });
    this.port.probe(relay);
  }

  /** 中转腿从 UDP 退化到 WebSocket 时，立即解除旧 UDP RTT 的自动切路冷却并在节流保护下轻测直连，不中断现役会话。返回本轮是否已发出探测/测速。 */
  private onRelayDegradedToWebSocket(): boolean {
    if (this.port.closed()) return false;
    this.reprobeStep = 0;
    this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
    if (this.running) this.scheduleReprobe();
    if (this.port.path() !== 'relay') return false;
    const now = this.now();
    if (now - this.lastRelayDegradeProbeAt < this.reprobeMs) return false;
    if (this.effectivePreferRelay()) {
      this.lastRelayDegradeProbeAt = now;
      this.measureStandbyPath();
      return true;
    }
    if (this.candidates.length === 0) return false;
    this.lastRelayDegradeProbeAt = now;
    this.probeCandidates();
    return true;
  }

  /** The peer's candidate addresses, already filtered and ordered (public first). */
  setCandidates(candidates: DirectAddress[]): void {
    this.candidates = candidates;
    this.nextCandidate = 0;
    this.probeRoundsAttempted = 0;
    this.directProbeAnswered = false;
    if (candidates.length > 0 && this.lastReportedBlocker === 'no-peer-candidates') {
      this.lastReportedBlocker = null;
    }
    this.reprobeStep = 0;
    if (this.running) this.scheduleReprobe();
    // 对端换网或重新公布候选时，若当前未走直连且旧直连地址已不在新候选列表里，清掉旧缓存以便立即探测新候选。
    if (this.port.path() !== 'direct' && this.lastDirectAddress && !this.candidates.some((c) => sameAddress(c, this.lastDirectAddress))) {
      this.lastDirectAddress = null;
    }
    if (this.effectivePreferRelay()) this.measureStandbyPath();
    else this.probeCandidates();
  }

  /** A control-stream message: the peer's preference (`pathPreference`, `autoRelay`); other fields are not the router's. */
  onPeerPreference(message: { pathPreference?: unknown; autoRelay?: unknown }): void {
    if (!isPathPreference(message.pathPreference) && typeof message.autoRelay !== 'boolean') return;
    if (isPathPreference(message.pathPreference)) this.peerPreference = message.pathPreference;
    if (typeof message.autoRelay === 'boolean') this.peerAutoPreferRelay = message.autoRelay;
    this.applyRoutePreference(true);
  }

  /** A control-stream message: how the peer's datagrams reach the relay now (`relayVia`); other fields are not this. */
  onPeerRelayVia(message: { relayVia?: unknown }): void {
    if (!isPeerRelayVia(message.relayVia)) return;
    const previous = this.peerRelayVia;
    this.peerRelayVia = message.relayVia;
    if (previous !== message.relayVia) this.relayLegChangedAt = this.now();
    if (previous === 'udp' && message.relayVia === 'websocket') this.onRelayDegradedToWebSocket();
  }

  /**
   * Tells the peer how this side reaches the relay, when that changed since it was last told. The transport calls it once its
   * control stream is written (its first byte says what the stream is), then every reprobe round checks again.
   */
  announceRelayVia(): boolean {
    if (this.port.closed()) return false;
    const via = this.port.localRelayVia?.() ?? null;
    if (via === null || via === this.announcedRelayVia) return false;
    const previous = this.announcedRelayVia;
    this.announcedRelayVia = via;
    this.relayLegChangedAt = this.now();
    this.port.writeControl(`${JSON.stringify({ relayVia: via })}\n`);
    if (previous === 'udp' && via === 'websocket') return this.onRelayDegradedToWebSocket();
    return false;
  }

  private announcePathPreference(): void {
    if (this.port.closed()) return;
    this.port.writeControl(`${JSON.stringify({ pathPreference: this.localPreference, autoRelay: this.autoPreferRelay })}\n`);
  }

  effectivePreferRelay(): boolean {
    if (this.localPreference !== 'auto') return this.localPreference === 'relay';
    if (this.peerPreference !== 'auto') return this.peerPreference === 'relay';
    return this.autoPreferRelay || this.peerAutoPreferRelay;
  }

  effectivePreferDirect(): boolean {
    if (this.localPreference !== 'auto') return this.localPreference === 'direct';
    return this.peerPreference === 'direct';
  }

  private freshRtt(value: number | null, at: number, now: number): number | null {
    return value !== null && now - at <= PATH_RTT_STALE_MS ? value : null;
  }

  /** Re-judges `busy` from the wire bytes once a full `AUTO_BUSY_WINDOW_MS` has passed; frequent reads keep the last verdict. */
  private observeTraffic(now: number): void {
    const bytes = this.port.wireBytes?.() ?? null;
    // An engine that does not report the counters (older native engines) gives no number: every reading counts as idle.
    if (bytes === null || !Number.isFinite(bytes)) {
      this.trafficMark = null;
      this.busy = false;
      return;
    }
    const mark = this.trafficMark;
    if (!mark || bytes < mark.bytes || now < mark.at) {
      this.trafficMark = { at: now, bytes };
      return;
    }
    const elapsed = now - mark.at;
    if (elapsed < AUTO_BUSY_WINDOW_MS) return;
    this.busy = ((bytes - mark.bytes) * 1000) / elapsed >= AUTO_BUSY_BYTES_PER_SEC;
    this.trafficMark = { at: now, bytes };
  }

  /**
   * `active`: a reading of the data path's smoothed round trip; otherwise a standby measurement. `address`: the direct address
   * it was taken on (null for the relay). Readings of the data path are kept one per second: later readings in the same second
   * fold into it, keeping its start and its best value, so reads several times a second (each business frame reads the
   * metrics) still leave a sample per second instead of one sample that keeps moving forward.
   */
  private recordSample(path: 'direct' | 'relay', rttMs: number, now: number, active: boolean, address: DirectAddress | null): void {
    const list = this.samples[path];
    const busy = active && this.busy;
    const last = list[list.length - 1];
    const sameTarget = last ? (last.address === null ? address === null : sameAddress(last.address, address)) : false;
    if (active && last?.active && sameTarget && now - last.at < RTT_SAMPLE_MIN_GAP_MS) {
      last.rttMs = Math.min(last.rttMs, rttMs);
      last.busy ||= busy;
    } else {
      list.push({ at: now, rttMs, active, busy, address });
    }
    while (list.length > 0 && now - list[0].at > STANDBY_RTT_WINDOW_MS) list.shift();
  }

  /**
   * The best round trip measured on `path` while the connection was not busy, recently enough to compare. For the direct path
   * only readings on the address a switch would use count: a fast reading on an address that has since gone says nothing
   * about the one the data would move to.
   */
  private bestIdleRtt(path: 'direct' | 'relay', now: number): number | null {
    let best: number | null = null;
    for (const sample of this.samples[path]) {
      if (sample.busy || now - sample.at > (sample.active ? ACTIVE_RTT_WINDOW_MS : STANDBY_RTT_WINDOW_MS)) continue;
      if (path === 'direct' && !sameAddress(sample.address, this.lastDirectAddress)) continue;
      if (best === null || sample.rttMs < best) best = sample.rttMs;
    }
    return best;
  }

  /**
   * The round trips auto routing compares: for each path the best idle one recently seen (data-path readings and standby
   * measurements alike), else what the details show. While the connection has been busy for a whole window the data path's
   * reading includes queueing, so it gives none and the route stays as it is.
   */
  private decisionRtts(): { directRttMs: number | null; relayRttMs: number | null } {
    const metrics = this.pathMetrics();
    const now = this.now();
    const active = this.port.path();
    const pick = (path: 'direct' | 'relay', shown: number | null): number | null =>
      this.bestIdleRtt(path, now) ?? (path === active && this.busy ? null : shown);
    return { directRttMs: pick('direct', metrics.directRttMs), relayRttMs: pick('relay', metrics.relayRttMs) };
  }

  pathMetrics(mode?: 'passive'): PeerPathMetrics {
    const now = this.now();
    const active = this.port.path();
    const activeRtt = this.port.activeRttMs();
    if (mode !== 'passive') this.observePath(active);
    const pathChanged = mode !== 'passive' && active !== null && this.pathChangePending;
    if (pathChanged) this.pathChangePending = false;
    const activeDirectAddress = mode !== 'passive' && active === 'direct' && !this.port.closed() ? this.port.directAddress() : null;
    if (mode !== 'passive' && active !== null) {
      this.observeTraffic(now);
      if (activeRtt !== null) this.recordSample(active, activeRtt, now, true, activeDirectAddress);
    }
    if (active === 'direct') {
      if (mode !== 'passive') {
        const addr = activeDirectAddress;
        if (addr) this.lastDirectAddress = addr;
        if (activeRtt !== null) {
          this.measuredDirectRttMs = activeRtt;
          this.measuredDirectAt = now;
        }
      }
      const relayRttMs = this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now);
      if (pathChanged && relayRttMs === null) this.measureStandbyPath();
      return {
        directRttMs: activeRtt ?? this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now),
        relayRttMs,
        preference: this.localPreference,
        peerRelayVia: this.peerRelayVia,
      };
    }
    if (active === 'relay') {
      if (mode !== 'passive' && activeRtt !== null) {
        this.measuredRelayRttMs = activeRtt;
        this.measuredRelayAt = now;
      }
      const directRttMs = this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now);
      if (pathChanged && this.effectivePreferRelay() && directRttMs === null) this.measureStandbyPath();
      return {
        directRttMs,
        relayRttMs: activeRtt ?? this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now),
        preference: this.localPreference,
        peerRelayVia: this.peerRelayVia,
      };
    }
    return {
      directRttMs: this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now),
      relayRttMs: this.freshRtt(this.measuredRelayRttMs, this.measuredRelayAt, now),
      preference: this.localPreference,
      peerRelayVia: this.peerRelayVia,
    };
  }

  setPathPreference(preference: PathPreference): void {
    if (this.port.closed()) return;
    this.localPreference = preference;
    this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
    this.pendingAutoFlip = null;
    this.returnAttempts = 0;
    this.offRelaySince = null;
    if (preference !== 'auto') {
      this.autoPreferRelay = false;
    } else {
      this.evaluateAutoRoute(false, true);
    }
    this.announcePathPreference();
    this.applyRoutePreference(true);
  }

  /** 本机换网或重建 UDP 套接字后：清掉旧网络的直连测速缓存与自动切路冷却，若此刻走中转则立即重新探测直连。 */
  onLocalNetworkChanged(): void {
    if (this.port.closed()) return;
    this.lastAutoSwitchAt = Number.NEGATIVE_INFINITY;
    this.measuredDirectRttMs = null;
    this.measuredDirectAt = 0;
    // The old network's direct round trips say nothing now; the first decision on the new one applies at once.
    this.samples.direct = [];
    this.autoDecided = false;
    this.pendingAutoFlip = null;
    this.returnAttempts = 0;
    this.offRelaySince = null;
    this.nextCandidate = 0;
    this.resetRelayDiagnostics();
    this.reprobeStep = 0;
    this.cancelFallbackReprobe();
    this.fallbackStreak = 0;
    if (this.running) this.scheduleReprobe();
    if (this.port.path() === 'relay') {
      if (this.effectivePreferRelay()) this.measureStandbyPath();
      else this.probeCandidates();
    }
  }

  /** A `probe-rtt` sample: the round trip a validation measured on `address` (`relay`: it is this peer's relay path). */
  onProbeRtt(address: DirectAddress | R, relay: boolean, rttUs: number): void {
    if (this.port.closed()) return;
    const now = this.now();
    const rttMs = Math.max(0.1, rttUs / 1000);
    this.recordSample(relay ? 'relay' : 'direct', rttMs, now, false, relay ? null : address as DirectAddress);
    if (relay) {
      this.measuredRelayRttMs = rttMs;
      this.measuredRelayAt = now;
    } else {
      this.directProbeAnswered = true;
      const direct = address as DirectAddress;
      const existingFresh = this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now);
      // 同一轮多候选测速里保留更快的直连地址，避免慢公网回包覆盖刚测出的局域网低延迟直连。
      const keepExisting =
        this.lastDirectAddress !== null &&
        !sameAddress(this.lastDirectAddress, direct) &&
        existingFresh !== null &&
        now - this.measuredDirectAt < this.reprobeMs &&
        existingFresh < rttMs;
      if (!keepExisting) {
        this.lastDirectAddress = direct;
        this.measuredDirectRttMs = rttMs;
        this.measuredDirectAt = now;
      }
    }
    const autoChanged = this.evaluateAutoRoute(true);
    // 正在中转且自动模式测出直连不比中转明显慢：马上发起真正切换。正等着确认要走中转时不去直连。
    if (!autoChanged && !relay && this.port.path() === 'relay' && !this.effectivePreferRelay() && this.pendingAutoFlip?.preferRelay !== true) {
      this.port.probe(this.lastDirectAddress ?? (address as DirectAddress));
    }
  }

  /**
   * Re-decides auto routing. A change needs a later evaluation at least `AUTO_CONFIRM_MS` on that still wants it; the first
   * decision with both round trips known, and `immediate` (the user chose auto), apply at once.
   */
  private evaluateAutoRoute(applyAndNotify: boolean, immediate = false): boolean {
    if (this.localPreference !== 'auto') return false;
    const { directRttMs, relayRttMs } = this.decisionRtts();
    const now = this.now();
    const next = decideAutoPreferRelay({
      currentPreferRelay: this.autoPreferRelay,
      directRttMs,
      relayRttMs,
      msSinceLastSwitch: now - this.lastAutoSwitchAt,
    });
    if (next === this.autoPreferRelay) {
      this.pendingAutoFlip = null;
      if (directRttMs !== null && relayRttMs !== null) this.autoDecided = true;
      return false;
    }
    // Busy (a large transfer): no switch on round trips, not even one that idle readings from before asked for; a path that
    // really breaks is left to the core. The wait to confirm starts over once the connection is idle again.
    if (this.busy && this.autoDecided && !immediate) {
      this.pendingAutoFlip = null;
      return false;
    }
    if (this.autoDecided && !immediate) {
      const pending = this.pendingAutoFlip;
      if (pending?.preferRelay !== next) {
        this.pendingAutoFlip = { preferRelay: next, since: now };
        return false;
      }
      if (now - pending.since < AUTO_CONFIRM_MS) return false;
    }
    this.pendingAutoFlip = null;
    this.autoDecided = true;
    this.autoPreferRelay = next;
    this.lastAutoSwitchAt = now;
    this.port.onRouteEvent?.({ kind: 'auto-switch', to: next ? 'relay' : 'direct', directRttMs, relayRttMs });
    if (applyAndNotify) {
      this.announcePathPreference();
      this.applyRoutePreference(true);
    }
    return true;
  }

  private pickDirectTargets(): DirectAddress[] {
    const now = this.now();
    if (this.lastDirectAddress && this.freshRtt(this.measuredDirectRttMs, this.measuredDirectAt, now) === null) {
      this.lastDirectAddress = null;
    }
    const targets: DirectAddress[] = [];
    if (this.lastDirectAddress) targets.push(this.lastDirectAddress);
    const total = this.candidates.length;
    if (total > 0 && targets.length < PROBES_PER_ROUND) {
      let checked = 0;
      while (checked < total && targets.length < PROBES_PER_ROUND) {
        const candidate = this.candidates[this.nextCandidate % total];
        this.nextCandidate = (this.nextCandidate + 1) % total;
        checked++;
        if (!targets.some((item) => sameAddress(item, candidate))) targets.push(candidate);
      }
    }
    return targets;
  }

  private applyRoutePreference(triggerSwitch: boolean): void {
    if (this.port.closed()) return;
    const preferRelay = this.effectivePreferRelay();
    this.port.setPreferRelay(preferRelay);
    if (!triggerSwitch) return;
    const current = this.port.path();
    if (preferRelay && current === 'direct') {
      const relay = this.port.relayAddress();
      if (relay) this.port.probe(relay);
      this.reportRelayBlocker(this.relayPreferenceReason());
    } else if (preferRelay && current === 'relay') {
      this.reportRelayBlocker(this.relayPreferenceReason());
    } else if (!preferRelay && current === 'relay') {
      for (const target of this.pickDirectTargets()) this.port.probe(target);
    }
  }

  private relayPreferenceReason(): DirectConnectBlocker {
    if (this.localPreference === 'relay' || (this.localPreference === 'auto' && this.peerPreference === 'relay')) {
      return 'manual-prefer-relay';
    }
    return 'auto-prefer-relay';
  }

  private resetRelayDiagnostics(): void {
    this.probeRoundsAttempted = 0;
    this.directProbeAnswered = false;
    this.relayReprobeTicks = 0;
    this.lastReportedBlocker = null;
  }

  private reportRelayBlocker(reason: DirectConnectBlocker): void {
    if (!this.port.onRelayDiagnostics || this.port.closed() || this.lastReportedBlocker === reason) return;
    this.lastReportedBlocker = reason;
    let peerPublicCandidates = 0;
    let peerLocalCandidates = 0;
    for (const candidate of this.candidates) {
      if (isPrivateCandidateAddress(candidate.address)) peerLocalCandidates += 1;
      else peerPublicCandidates += 1;
    }
    const { directRttMs, relayRttMs } = this.pathMetrics();
    this.port.onRelayDiagnostics({
      reason,
      peerPublicCandidates,
      peerLocalCandidates,
      directRttMs,
      relayRttMs,
    });
  }

  private maybeReportRelayBlocker(): void {
    if (!this.port.onRelayDiagnostics || this.port.closed() || this.port.path() !== 'relay') return;
    if (this.effectivePreferRelay()) {
      this.reportRelayBlocker(this.relayPreferenceReason());
      return;
    }
    if (this.relayReprobeTicks < 2) return;
    if (this.candidates.length === 0) {
      this.reportRelayBlocker('no-peer-candidates');
    } else if (this.probeRoundsAttempted >= 2 && !this.directProbeAnswered) {
      this.reportRelayBlocker('probes-unanswered');
    }
  }

  private measureStandbyPath(): void {
    if (this.port.closed()) return;
    const current = this.port.path();
    if (current === 'direct') {
      const relay = this.port.relayAddress();
      if (relay) this.port.measure(relay);
    } else if (current === 'relay' && this.effectivePreferRelay()) {
      for (const target of this.pickDirectTargets()) this.port.measure(target);
    }
  }

  probeCandidates(): void {
    if (this.port.closed()) return;
    // 公网地址排在前面（查公网地址得到的那些），内网地址在后。装了 Docker 之类的机器有很多内网地址，
    // 2026-11-05 真实网络测试里公网地址排在第 9 个，被截掉了，两台本来能直连的电脑一直走中转。
    const count = Math.min(PROBES_PER_ROUND, this.candidates.length);
    if (count > 0) this.probeRoundsAttempted += 1;
    // 自动模式且走在中转上时，先仅测速验证直连往返，拿到 RTT 确认直连不明显慢于中转后再切，避免切到慢直连抖一下。
    const measureFirst = this.localPreference === 'auto' && this.port.path() === 'relay' && this.port.relayAddress() !== null;
    for (let i = 0; i < count; i++) {
      const target = this.candidates[(this.nextCandidate + i) % this.candidates.length];
      if (measureFirst) this.port.measure(target);
      else this.port.probe(target);
    }
    this.nextCandidate = (this.nextCandidate + count) % Math.max(1, this.candidates.length);
  }
}
