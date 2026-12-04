/**
 * 断网／连通性故障持久化自动恢复 —— 当任务在快速退避耗尽、模型组/供应商组全候选因断网失败，
 * 或发送前预检因离线／代理不可达／远端执行电脑离线失败时，不再直接停死，而是挂入「等待网络恢复」：
 *
 * - **全进程共享感知（零风暴）**：平时零后台请求；只有至少 1 个任务在等待时才运行单发共享探针
 *   （15s → 30s → 1m → 2m → 5m 封顶），并优先响应事件立即唤醒（网卡/系统代理变化、休眠唤醒、
 *   device-link 重连、任意上游成功信号）。
 * - **错峰拉起**：确认恢复连通后，按固定步长错峰唤醒所有等待任务，避免同时起进程或打爆代理/上游。
 * - **严格止损**：最长等待 24 小时（跨重启保留首次失败时刻，不无限重置）；且在连通已确认可用的前提下
 *   连续失败且无实质产出达到上限后停下，保留错误横幅与手动重试入口。
 * - **与现有机制互补**：不接管账号用量上限（交给 usageLimitAutoResume）、鉴权/余额/安全拒绝/参数错误
 *   或用户显式停止/取消/清空/改模型/共享访客回合。
 */

import { isNetworkishErrorMessage } from '@cindy/maker-core';
import { isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  type AgentInputNetworkRecoveryReason,
  type AutoResumeInfo,
} from '../../shared/agentInputQueue.js';
import type { InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';

/** 最长等待时长：24 小时（覆盖过夜与长时间断网，避免数天后拉起过期任务）。 */
export const NETWORK_RECOVERY_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** 确认网络连通后仍连续失败且无实质产出的上限：防止单点业务故障在 24 小时内反复重试。 */
export const NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS = 3;

/** 共享单发探针的指数退避阶梯（仅在有等待任务时运行）。 */
export const NETWORK_RECOVERY_PROBE_BACKOFF_MS: readonly number[] = [
  15_000,
  30_000,
  60_000,
  120_000,
  300_000,
];

/** 事件触发（网卡变化 / 系统唤醒）后的短防抖窗口，等 DHCP 与本地代理完成就绪。 */
export const NETWORK_RECOVERY_EVENT_DEBOUNCE_MS = 1_500;

/** 连通恢复后多个等待任务的错峰步长与最大展开窗口。 */
export const NETWORK_RECOVERY_STAGGER_STEP_MS = 1_500;
export const NETWORK_RECOVERY_STAGGER_MAX_MS = 30_000;

/** 最近一次外部连通成功信号的免探针复用窗口。 */
const RECENT_CONNECTIVITY_GRACE_MS = 5_000;

/** 一个断网周期内累计的恢复预算（首次失败时刻 / 24h 截止 / 已用在线尝试）。 */
export interface NetworkRecoveryBudget {
  firstFailedAt: number;
  expiresAt: number;
  onlineAttempts: number;
}

/**
 * 退出时快照短退避任务要落盘的预算。
 * 已恢复过一次等待的任务在内存里保留原预算（持久化记录已被消费），复用它能防止
 * 反复重启刷新 24h 窗口与在线尝试上限；预算已过期或已用尽时返回 null，表示该
 * 中断轮次不应再被自动拉起。
 */
export function resolveQuitSnapshotBudget(
  existing: NetworkRecoveryBudget | null,
  now: number,
): NetworkRecoveryBudget | null {
  if (!existing) {
    return { firstFailedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0 };
  }
  if (now >= existing.expiresAt) return null;
  if (existing.onlineAttempts >= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS) return null;
  return {
    firstFailedAt: existing.firstFailedAt,
    expiresAt: existing.expiresAt,
    onlineAttempts: existing.onlineAttempts,
  };
}

export type NetworkRecoveryContinueOutcome = 'resumed' | 'superseded' | 'no-progress' | 'capacity-wait';

export interface NetworkRecoveryErrorSignals extends InterruptedTurnErrorSignals {
  /** Pre-accept / host send code such as `REMOTE_AGENT_DEVICE_UNREACHABLE`, `MODEL_SELECTION_UNAVAILABLE`, `LAZY_CREATE_FAILED`. */
  code?: string;
  /** True when the host already knows local outbound connectivity is currently down (e.g. `!net.isOnline()` or recent probe failure). */
  isOffline?: boolean;
}

const REMOTE_DEVICE_UNREACHABLE_RE =
  /\[REMOTE_AGENT_(?:DEVICE_)?UNREACHABLE\]|\[REMOTE_AGENT_UNAVAILABLE\]|computer that would run the agent is not reachable|computer running this agent is unreachable|remote device.{0,40}(?:offline|unreachable)/i;

const HARD_LOCAL_OFFLINE_RE =
  /outbound proxy\b[^\n]{0,120}\bunreachable|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|network is unreachable/i;

const NON_RECOVERABLE_AUTH_OR_REQUEST_RE =
  /\bno available oauth accounts\b|invalid (?:api[ _-]?key|token|x-api-key|access token)|unauthori[sz]ed|authentication (?:failed|error)|incorrect api key|credit balance (?:is )?too low|insufficient[_ -](?:quota|balance|credits?|funds)|402 payment required|余额不足|欠费|context.{0,20}(?:overflow|too long)|prompt too long|user (?:denied|rejected|cancelled|canceled)|approval (?:denied|required)|\[SUBSCRIPTION_ACCOUNT_(?:LOGIN_REQUIRED|SIGNING_IN)\]/i;

const OAUTH_POOL_UNAVAILABLE_RE = /\bno available oauth accounts\b/i;

/**
 * Pure allowlist classifier: returns whether this failure is a connectivity/network outage
 * that can safely wait for connectivity recovery, or null when it must stop for the user.
 */
export function classifyNetworkRecoveryReason(
  signals: NetworkRecoveryErrorSignals,
): AgentInputNetworkRecoveryReason | null {
  const message = typeof signals.message === 'string' ? signals.message : '';
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  const code = typeof signals.code === 'string' ? signals.code : '';
  const sdkError = typeof signals.sdkError === 'string' ? signals.sdkError : '';

  if (signals.toolLoop || signals.outputLimit) return null;
  if (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    signals.codexErrorInfo === 'sessionBudgetExceeded' ||
    signals.codexErrorInfo === 'contextWindowExceeded' ||
    sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(message, reason)
  ) {
    return null;
  }
  if (isAccountUsageLimitError(signals)) return null;
  if (
    signals.usageLimit === true ||
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.codexErrorInfo === 'rateLimitExceeded'
  ) {
    return null;
  }
  if (OAUTH_POOL_UNAVAILABLE_RE.test(message)) return null;
  if (
    [
      'authentication_failed',
      'authentication_error',
      'billing_error',
      'rate_limit',
      'invalid_request',
      'invalid_request_error',
      'permission_error',
      'insufficient_quota',
      'context_length_exceeded',
      'account_on_hold',
    ].includes(sdkError)
  ) {
    return null;
  }
  const status = signals.errorStatus;
  if (status !== undefined && status >= 400 && status < 500) return null;
  if (NON_RECOVERABLE_AUTH_OR_REQUEST_RE.test(message)) return null;

  // Remote execution computer unreachable (device-link offline or peer restarted).
  if (
    code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' ||
    reason === 'remote_agent_lost' ||
    reason === 'remote_agent_closed' ||
    REMOTE_DEVICE_UNREACHABLE_RE.test(message)
  ) {
    return 'remote-device';
  }

  // Known deterministic non-network host/control reasons must stay out.
  const ALLOWED_REASONS = new Set([
    '',
    'acp-request-failed',
    'acp-agent-exited',
    'pi-gateway-drop',
    'upstream-stream-interrupted',
    'empty-response',
    'turn_no_event_timeout',
    'upstream_response_idle_timeout',
    'codex_reconnect_stalled',
    'provider_server_error',
    'LAZY_CREATE_FAILED',
    'REHYDRATE_FAILED',
    'MODEL_SELECTION_UNAVAILABLE',
  ]);
  if (reason && !ALLOWED_REASONS.has(reason)) return null;

  if (status === 502 || status === 503 || status === 504) return 'network';
  if (message.length > 0 && isNetworkishErrorMessage(message)) return 'network';

  // Stream truncation / idle timeout / reconnect stall are transport-layer interruptions.
  if (
    reason === 'upstream-stream-interrupted' ||
    reason === 'turn_no_event_timeout' ||
    reason === 'upstream_response_idle_timeout' ||
    reason === 'codex_reconnect_stalled' ||
    reason === 'pi-gateway-drop'
  ) {
    return 'network';
  }

  // Pre-accept startup/catalog errors (e.g. MODEL_SELECTION_UNAVAILABLE right after boot while offline)
  // are only eligible when the host confirms we are currently offline or the message is networkish.
  if (
    signals.isOffline === true &&
    (code === 'MODEL_SELECTION_UNAVAILABLE' ||
      code === 'LAZY_CREATE_FAILED' ||
      code === 'REHYDRATE_FAILED' ||
      reason === 'MODEL_SELECTION_UNAVAILABLE' ||
      reason === 'LAZY_CREATE_FAILED' ||
      reason === 'REHYDRATE_FAILED' ||
      reason === 'acp-request-failed')
  ) {
    return 'network';
  }

  return null;
}

/**
 * True when the failure definitively indicates local network/proxy/remote-device unavailability
 * (as opposed to an upstream 502/timeout while local internet is working).
 */
export function isHardOfflineFailure(signals: NetworkRecoveryErrorSignals): boolean {
  if (signals.isOffline === true) return true;
  const message = typeof signals.message === 'string' ? signals.message : '';
  const code = typeof signals.code === 'string' ? signals.code : '';
  if (code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' || REMOTE_DEVICE_UNREACHABLE_RE.test(message)) {
    return true;
  }
  return HARD_LOCAL_OFFLINE_RE.test(message);
}

interface PendingNetworkWait {
  token: number;
  reason: AgentInputNetworkRecoveryReason;
  agentDeviceId: string | null;
  firstFailedAt: number;
  expiresAt: number;
  onlineAttempts: number;
  wakingTimer: unknown | null;
  firing: boolean;
}

type SessionAttemptTrack = NetworkRecoveryBudget;

export interface NetworkRecoveryAutoResumeDeps {
  now(): number;
  random(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** Whether this session is eligible for network-recovery waiting (excludes shared tasks, goal mode, paused, etc.). */
  isEligible(sessionId: string): Promise<boolean>;
  /** Read the persisted remote execution location for this session, if any. */
  getAgentDeviceId?(sessionId: string): Promise<string | null>;
  /** Map a stored location to its current peer, without refreshing the directory. */
  resolveRemoteDevicePeer?(agentDeviceId: string): string | null;
  /** Fast synchronous hint whether local OS/transport is known offline. */
  isLocallyOffline?(): boolean;
  /** Single shared lightweight connectivity probe (returns true when outbound connectivity works). */
  probeConnectivity(): Promise<boolean>;
  /** In-memory peer reachability check for `remote-device` waits (no network traffic). */
  isRemoteDeviceReachable?(agentDeviceId: string): boolean;
  /** Arm the coordinator's visible networkRecoveryWait state with the candidate token. */
  arm(
    sessionId: string,
    token: number,
    expiresAt: number,
    reason: AgentInputNetworkRecoveryReason,
  ): boolean;
  isCurrent(sessionId: string, token: number): boolean;
  saveWait?(
    sessionId: string,
    token: number,
    entry: {
      reason: AgentInputNetworkRecoveryReason;
      agentDeviceId: string | null;
      firstFailedAt: number;
      expiresAt: number;
      onlineAttempts: number;
    },
  ): Promise<boolean>;
  /** Cancel wait on expiry or ineligibility (keeps original error and manual Retry). */
  cancel(sessionId: string, token: number): void;
  continueSession(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
  ): Promise<NetworkRecoveryContinueOutcome>;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class NetworkRecoveryAutoResume {
  private readonly waits = new Map<string, PendingNetworkWait>();
  private readonly tracks = new Map<string, SessionAttemptTrack>();
  private readonly generations = new Map<string, number>();
  private probeTimer: unknown | null = null;
  /** Earliest scheduled probe; later signals must not push it back. */
  private probeDueAt: number | null = null;
  private probeInFlight = false;
  private probeStep = 0;
  private probeRequestedDuringFlight = false;
  private lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
  private recoveryProbeSample: { result: Promise<boolean>; validUntil: number } | null = null;
  private disposed = false;

  constructor(private readonly deps: NetworkRecoveryAutoResumeDeps) {}

  get waitingCount(): number {
    return this.waits.size;
  }

  hasWaitingSession(sessionId: string): boolean {
    return this.waits.has(sessionId);
  }

  /** 当前内存中的断网恢复预算；退出快照复用它，避免重启刷新窗口与次数。 */
  getRecoveryBudget(sessionId: string): NetworkRecoveryBudget | null {
    const track = this.tracks.get(sessionId);
    return track ? { ...track } : null;
  }

  async onRecoverableError(
    sessionId: string,
    signals: NetworkRecoveryErrorSignals,
    candidateToken: number,
  ): Promise<boolean> {
    if (this.disposed) return false;
    let isOffline = signals.isOffline ?? this.deps.isLocallyOffline?.() ?? false;
    let reason = classifyNetworkRecoveryReason({ ...signals, isOffline });
    // Pre-accept startup/catalog errors (e.g. MODEL_SELECTION_UNAVAILABLE when local proxy is down
    // while OS Wi-Fi still reports online): verify via the shared probe before giving up.
    if (
      !reason &&
      !isOffline &&
      (signals.code === 'MODEL_SELECTION_UNAVAILABLE' ||
        signals.code === 'LAZY_CREATE_FAILED' ||
        signals.code === 'REHYDRATE_FAILED' ||
        signals.reason === 'MODEL_SELECTION_UNAVAILABLE' ||
        signals.reason === 'LAZY_CREATE_FAILED' ||
        signals.reason === 'REHYDRATE_FAILED')
    ) {
      const online = await this.deps.probeConnectivity().catch(() => false);
      if (this.disposed) return false;
      if (!online) {
        isOffline = true;
        reason = classifyNetworkRecoveryReason({ ...signals, isOffline: true });
      }
    }
    if (!reason) {
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }

    const now = this.deps.now();
    const existingTrack = this.tracks.get(sessionId);
    const firstFailedAt = existingTrack ? existingTrack.firstFailedAt : now;
    const expiresAt = existingTrack ? existingTrack.expiresAt : now + NETWORK_RECOVERY_MAX_WAIT_MS;
    if (now >= expiresAt) {
      this.deps.log('network-recovery wait expired before arming', { sessionId, firstFailedAt, expiresAt });
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }

    const onlineAttempts = existingTrack ? existingTrack.onlineAttempts : 0;
    if (onlineAttempts >= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS) {
      this.deps.log('network-recovery online attempts exhausted', {
        sessionId,
        onlineAttempts,
        max: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
      });
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }

    const generation = this.bumpGeneration(sessionId);
    try {
      const armed = await this.armWait(sessionId, {
        token: candidateToken,
        generation,
        reason,
        firstFailedAt,
        expiresAt,
        onlineAttempts,
      });
      if (!armed) this.deps.cancel(sessionId, candidateToken);
      return armed;
    } catch (err) {
      this.deps.log('network-recovery arming failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }
  }

  private bumpGeneration(sessionId: string): number {
    const next = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  private async armWait(
    sessionId: string,
    input: {
      token: number;
      generation: number;
      reason: AgentInputNetworkRecoveryReason;
      firstFailedAt: number;
      expiresAt: number;
      onlineAttempts: number;
    },
  ): Promise<boolean> {
    if (!(await this.deps.isEligible(sessionId))) return false;
    const agentDeviceId =
      input.reason === 'remote-device'
        ? (await this.deps.getAgentDeviceId?.(sessionId).catch(() => null)) ?? null
        : null;
    if (this.disposed || this.generations.get(sessionId) !== input.generation) return false;
    if (!this.deps.arm(sessionId, input.token, input.expiresAt, input.reason)) return false;

    if (this.deps.saveWait) {
      const saved = await this.deps.saveWait(sessionId, input.token, {
        reason: input.reason,
        agentDeviceId,
        firstFailedAt: input.firstFailedAt,
        expiresAt: input.expiresAt,
        onlineAttempts: input.onlineAttempts,
      });
      if (!saved) return false;
    }
    if (
      this.disposed ||
      this.generations.get(sessionId) !== input.generation ||
      !this.deps.isCurrent(sessionId, input.token)
    ) {
      return false;
    }

    this.clearSessionWait(sessionId);
    this.tracks.set(sessionId, {
      firstFailedAt: input.firstFailedAt,
      expiresAt: input.expiresAt,
      onlineAttempts: input.onlineAttempts,
    });
    this.waits.set(sessionId, {
      token: input.token,
      reason: input.reason,
      agentDeviceId,
      firstFailedAt: input.firstFailedAt,
      expiresAt: input.expiresAt,
      onlineAttempts: input.onlineAttempts,
      wakingTimer: null,
      firing: false,
    });
    this.deps.log('network-recovery wait armed', {
      sessionId,
      reason: input.reason,
      agentDeviceId,
      expiresAt: input.expiresAt,
      onlineAttempts: input.onlineAttempts,
      waitingCount: this.waits.size,
    });
    this.ensureProbeScheduled();
    return true;
  }

  /** Restore a persisted wait after app restart or owner switch. */
  restore(
    sessionId: string,
    token: number,
    entry: {
      reason: AgentInputNetworkRecoveryReason;
      agentDeviceId?: string | null;
      firstFailedAt: number;
      expiresAt: number;
      onlineAttempts: number;
    },
  ): boolean {
    if (this.disposed) return false;
    const now = this.deps.now();
    if (now >= entry.expiresAt) return false;
    if (entry.onlineAttempts >= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS) return false;
    if (!this.deps.arm(sessionId, token, entry.expiresAt, entry.reason)) return false;

    this.bumpGeneration(sessionId);
    this.clearSessionWait(sessionId);
    this.tracks.set(sessionId, {
      firstFailedAt: entry.firstFailedAt,
      expiresAt: entry.expiresAt,
      onlineAttempts: entry.onlineAttempts,
    });
    this.waits.set(sessionId, {
      token,
      reason: entry.reason,
      agentDeviceId: entry.agentDeviceId ?? null,
      firstFailedAt: entry.firstFailedAt,
      expiresAt: entry.expiresAt,
      onlineAttempts: entry.onlineAttempts,
      wakingTimer: null,
      firing: false,
    });
    this.deps.log('network-recovery wait restored', {
      sessionId,
      reason: entry.reason,
      expiresAt: entry.expiresAt,
      onlineAttempts: entry.onlineAttempts,
    });
    // On restart, probe shortly after startup settles.
    this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    return true;
  }

  /** Called on OS network/proxy change or system wake: reset backoff and probe after a short settle delay. */
  notifyNetworkChanged(source: 'network-change' | 'system-resume' | 'device-link-connected' = 'network-change'): void {
    if (this.disposed) return;
    this.lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
    this.recoveryProbeSample = null;
    this.probeStep = 0;
    if (this.waits.size === 0) return;
    this.deps.log('network-recovery wake signal received', { source, waitingCount: this.waits.size });
    this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
  }

  /** Called when a specific remote device comes back online on device-link. */
  notifyRemoteDeviceOnline(agentDeviceId: string): void {
    if (this.disposed || !agentDeviceId || this.waits.size === 0) return;
    let matched = false;
    for (const wait of this.waits.values()) {
      if (wait.reason === 'remote-device' && (!wait.agentDeviceId || this.resolveRemoteDevicePeer(wait.agentDeviceId) === agentDeviceId)) {
        matched = true;
        break;
      }
    }
    if (!matched) return;
    this.deps.log('network-recovery remote device online', { agentDeviceId });
    this.scheduleProbeIn(500);
  }

  private resolveRemoteDevicePeer(agentDeviceId: string): string | null {
    return this.deps.resolveRemoteDevicePeer ? this.deps.resolveRemoteDevicePeer(agentDeviceId) : agentDeviceId;
  }

  private isRemoteDeviceReachable(agentDeviceId: string): boolean {
    const peer = this.resolveRemoteDevicePeer(agentDeviceId);
    return peer !== null && this.deps.isRemoteDeviceReachable?.(peer) === true;
  }

  /** Called when any healthy outbound request succeeds (heartbeat, relay, model response). */
  notifyConnectivityConfirmed(): void {
    if (this.disposed) return;
    this.lastConfirmedOnlineAt = this.deps.now();
    this.recoveryProbeSample = null;
    this.probeStep = 0;
    if (this.waits.size === 0) return;
    this.scheduleProbeIn(500);
  }

  probeWaitingConnectivity(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const now = this.deps.now();
    if (now - this.lastConfirmedOnlineAt <= RECENT_CONNECTIVITY_GRACE_MS) {
      return Promise.resolve(true);
    }
    const current = this.recoveryProbeSample;
    if (current && now < current.validUntil) return current.result;
    const sample = {
      validUntil: Number.POSITIVE_INFINITY,
      result: this.deps.probeConnectivity().catch(() => false).then((online) => {
        if (this.recoveryProbeSample !== sample) {
          return this.deps.now() - this.lastConfirmedOnlineAt <= RECENT_CONNECTIVITY_GRACE_MS;
        }
        this.probeStep = online ? 0 : Math.min(this.probeStep + 1, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1);
        const reuseMs = online
          ? NETWORK_RECOVERY_STAGGER_MAX_MS + NETWORK_RECOVERY_EVENT_DEBOUNCE_MS
          : NETWORK_RECOVERY_PROBE_BACKOFF_MS[this.probeStep];
        sample.validUntil = this.deps.now() + reuseMs;
        return online;
      }),
    };
    this.recoveryProbeSample = sample;
    return sample.result;
  }

  private ensureProbeScheduled(): void {
    if (this.disposed || this.waits.size === 0) return;
    if (this.probeTimer !== null || this.probeInFlight) return;
    const baseDelay =
      NETWORK_RECOVERY_PROBE_BACKOFF_MS[
        Math.min(this.probeStep, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1)
      ];
    const jitter = Math.round(baseDelay * (this.deps.random() * 0.2));
    this.scheduleProbeIn(baseDelay + jitter);
  }

  private scheduleProbeIn(delayMs: number): void {
    if (this.disposed || this.waits.size === 0) return;
    if (this.probeInFlight) {
      this.probeRequestedDuringFlight = true;
      return;
    }
    const dueAt = this.deps.now() + Math.max(0, delayMs);
    // Continuous healthy output emits confirmations, but must never postpone an
    // already scheduled earlier probe for other waiting sessions.
    if (this.probeTimer !== null && this.probeDueAt !== null && this.probeDueAt <= dueAt) {
      return;
    }
    if (this.probeTimer !== null) {
      this.deps.clearTimer(this.probeTimer);
      this.probeTimer = null;
    }
    this.probeDueAt = dueAt;
    this.probeTimer = this.deps.setTimer(() => {
      this.probeTimer = null;
      this.probeDueAt = null;
      void this.runProbePass();
    }, Math.max(0, delayMs));
  }

  private async runProbePass(): Promise<void> {
    if (this.disposed || this.waits.size === 0 || this.probeInFlight) return;
    this.probeInFlight = true;
    this.probeRequestedDuringFlight = false;
    try {
      const now = this.deps.now();
      // 1. Prune expired or superseded waits first.
      for (const [sessionId, wait] of [...this.waits]) {
        if (!this.deps.isCurrent(sessionId, wait.token)) {
          this.clearSessionWait(sessionId, wait);
          continue;
        }
        if (now >= wait.expiresAt) {
          this.deps.log('network-recovery wait expired (24h cap reached)', {
            sessionId,
            firstFailedAt: wait.firstFailedAt,
            expiresAt: wait.expiresAt,
          });
          this.clearSessionWait(sessionId, wait);
          this.tracks.delete(sessionId);
          this.deps.cancel(sessionId, wait.token);
        }
      }
      if (this.disposed || this.waits.size === 0) return;

      // 2. Partition remaining idle (not yet waking/firing) waits.
      const readyToWake: Array<{ sessionId: string; wait: PendingNetworkWait; countAsOnlineAttempt: boolean }> = [];
      let needsNetworkProbe = false;
      for (const [sessionId, wait] of this.waits) {
        if (wait.wakingTimer !== null || wait.firing) continue;
        if (wait.reason === 'remote-device') {
          if (wait.agentDeviceId && this.deps.isRemoteDeviceReachable) {
            if (this.isRemoteDeviceReachable(wait.agentDeviceId)) {
              readyToWake.push({ sessionId, wait, countAsOnlineAttempt: true });
            }
          } else {
            needsNetworkProbe = true;
          }
        } else {
          needsNetworkProbe = true;
        }
      }

      if (needsNetworkProbe) {
        const online = await this.probeWaitingConnectivity();
        if (this.disposed) return;
        if (online) {
          for (const [sessionId, wait] of this.waits) {
            if (wait.wakingTimer !== null || wait.firing) continue;
            if (wait.reason === 'network' || !wait.agentDeviceId || !this.deps.isRemoteDeviceReachable) {
              readyToWake.push({ sessionId, wait, countAsOnlineAttempt: true });
            }
          }
        }
      }

      // 3. Stagger-wake all ready sessions so many tasks never stampede at once.
      readyToWake.forEach((entry, index) => {
        const { sessionId, wait } = entry;
        if (this.waits.get(sessionId) !== wait || wait.wakingTimer !== null || wait.firing) return;
        const staggerMs = Math.min(index * NETWORK_RECOVERY_STAGGER_STEP_MS, NETWORK_RECOVERY_STAGGER_MAX_MS);
        wait.wakingTimer = this.deps.setTimer(() => {
          wait.wakingTimer = null;
          void this.fire(sessionId, wait.token, entry.countAsOnlineAttempt);
        }, staggerMs);
      });
    } finally {
      this.probeInFlight = false;
      if (!this.disposed && this.waits.size > 0) {
        if (this.probeRequestedDuringFlight) {
          this.probeRequestedDuringFlight = false;
          this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
        } else {
          this.ensureProbeScheduled();
        }
      }
    }
  }

  private async fire(sessionId: string, token: number, countAsOnlineAttempt: boolean): Promise<void> {
    const wait = this.waits.get(sessionId);
    if (!wait || wait.token !== token || wait.firing) return;
    if (this.disposed || !this.deps.isCurrent(sessionId, token)) {
      this.clearSessionWait(sessionId, wait);
      return;
    }
    const now = this.deps.now();
    if (now >= wait.expiresAt) {
      this.clearSessionWait(sessionId, wait);
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, token);
      return;
    }

    const generation = this.generations.get(sessionId);
    wait.firing = true;
    try {
      if (!(await this.deps.isEligible(sessionId))) {
        this.clearSessionWait(sessionId, wait);
        this.deps.cancel(sessionId, token);
        return;
      }
      if (this.disposed || this.generations.get(sessionId) !== generation || !this.deps.isCurrent(sessionId, token)) {
        this.clearSessionWait(sessionId, wait);
        return;
      }

      if (wait.reason === 'remote-device' && wait.agentDeviceId && this.deps.isRemoteDeviceReachable &&
        !this.isRemoteDeviceReachable(wait.agentDeviceId)) return;

      const nextAttempt = countAsOnlineAttempt ? wait.onlineAttempts + 1 : wait.onlineAttempts;
      this.tracks.set(sessionId, {
        firstFailedAt: wait.firstFailedAt,
        expiresAt: wait.expiresAt,
        onlineAttempts: nextAttempt,
      });

      let outcome: NetworkRecoveryContinueOutcome;
      try {
        outcome = await this.deps.continueSession(sessionId, token, {
          reason: NETWORK_RECOVERY_AUTO_RESUME_REASON,
          attempt: Math.max(1, nextAttempt),
          maxAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
          // 0 is never a valid interrupted-turn attempt token (same convention as usage-limit-reset).
          sessionTotal: 0,
        });
      } catch (err) {
        this.deps.log('network-recovery auto-resume failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        this.clearSessionWait(sessionId, wait);
        this.deps.cancel(sessionId, token);
        return;
      }

      if (outcome === 'capacity-wait') {
        // Scheduler concurrency is temporarily full: retain wait without burning an attempt.
        if (this.disposed || !this.deps.isCurrent(sessionId, token)) {
          this.clearSessionWait(sessionId, wait);
          return;
        }
        this.tracks.set(sessionId, {
          firstFailedAt: wait.firstFailedAt,
          expiresAt: wait.expiresAt,
          onlineAttempts: wait.onlineAttempts,
        });
        wait.firing = false;
        this.ensureProbeScheduled();
        return;
      }

      this.clearSessionWait(sessionId, wait);
      if (outcome !== 'resumed') {
        this.deps.cancel(sessionId, token);
      }
      this.deps.log('network-recovery auto-resume fired', { sessionId, outcome, attempt: nextAttempt });
    } finally {
      if (this.waits.get(sessionId) === wait) wait.firing = false;
    }
  }

  /** Substantive output resets the consecutive online-attempt budget and failure window. */
  noteProgress(sessionId: string): void {
    this.tracks.delete(sessionId);
  }

  /** Explicit user action (send, manual retry, cancel, clear, model switch) clears wait and budget. */
  noteUserAction(sessionId: string): void {
    this.tracks.delete(sessionId);
    this.bumpGeneration(sessionId);
    this.clearSessionWait(sessionId);
  }

  /** Explicit session close tears down any waiting timer for that session. */
  noteSessionClosed(sessionId: string): void {
    this.bumpGeneration(sessionId);
    this.clearSessionWait(sessionId);
  }

  /** App shutdown or account switch pauses memory timers while keeping durable records intact. */
  suspend(): void {
    for (const id of this.generations.keys()) this.bumpGeneration(id);
    for (const sessionId of [...this.waits.keys()]) this.clearSessionWait(sessionId);
    this.tracks.clear();
    if (this.probeTimer !== null) {
      this.deps.clearTimer(this.probeTimer);
      this.probeTimer = null;
    }
    this.probeDueAt = null;
    this.probeStep = 0;
    this.recoveryProbeSample = null;
    this.lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
  }

  clear(sessionId: string): void {
    this.clearSessionWait(sessionId);
  }

  private clearSessionWait(sessionId: string, expectedWait?: PendingNetworkWait): void {
    const existing = this.waits.get(sessionId);
    if (!existing) return;
    if (expectedWait !== undefined && existing !== expectedWait) return;
    if (existing.wakingTimer !== null) {
      this.deps.clearTimer(existing.wakingTimer);
      existing.wakingTimer = null;
    }
    this.waits.delete(sessionId);
    if (this.waits.size === 0 && this.probeTimer !== null) {
      this.deps.clearTimer(this.probeTimer);
      this.probeTimer = null;
      this.probeDueAt = null;
      this.probeStep = 0;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.suspend();
  }
}
