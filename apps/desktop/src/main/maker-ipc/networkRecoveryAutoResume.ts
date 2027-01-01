import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE,
  parseAgentErrorCode,
} from '@cindy/maker-shared/error-redaction';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { isNetworkishErrorMessage } from '@cindy/maker-core';
import { isProviderSafetyRefusalError, UPSTREAM_SERVER_ERROR_REASON } from '@cindy/maker-shared/error-redaction';
import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  type AgentInputNetworkRecoveryReason,
  type AutoResumeInfo,
} from '../../shared/agentInputQueue.js';
import type { InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';
import type { ObserveSleepDecision, SleepWorkGate } from '../sleepAware.js';
import { recordSendDiagnostic, sendDiagnosticRef } from '../remote-agent/sendDiagnostics.js';

export const NETWORK_RECOVERY_MAX_WAIT_MS = 24 * 60 * 60 * 1000;

export const NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS = 3;

export const NETWORK_RECOVERY_PROBE_BACKOFF_MS: readonly number[] = [
  15_000,
  30_000,
  60_000,
  120_000,
  300_000,
];

export const NETWORK_RECOVERY_EVENT_DEBOUNCE_MS = 1_500;

export const NETWORK_RECOVERY_STAGGER_STEP_MS = 1_500;
export const NETWORK_RECOVERY_STAGGER_MAX_MS = 30_000;

const RECENT_CONNECTIVITY_GRACE_MS = 5_000;
const REMOTE_DEVICE_PROBE_VALID_MS = NETWORK_RECOVERY_STAGGER_MAX_MS + RECENT_CONNECTIVITY_GRACE_MS;

export interface NetworkRecoveryBudget {
  firstFailedAt: number;
  expiresAt: number;
  onlineAttempts: number;
}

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
  code?: string;
  isOffline?: boolean;
}

const REMOTE_DEVICE_UNREACHABLE_RE =
  /\[REMOTE_AGENT_(?:DEVICE_)?UNREACHABLE\]|\[REMOTE_AGENT_UNAVAILABLE\]|computer that would run the agent is not reachable|computer running this agent is unreachable|remote device.{0,40}(?:offline|unreachable)/i;

const SHARED_PROVIDER_UNAVAILABLE_RE = /\[REMOTE_AGENT_SHARE_UNAVAILABLE\]/;
const SHARED_PROVIDER_NOT_ALLOWED_RE = /\[REMOTE_AGENT_PROVIDER_NOT_ALLOWED\]/;

export function isSharedProviderUnavailableMessage(message: string | null | undefined): boolean {
  return typeof message === 'string'
    && SHARED_PROVIDER_UNAVAILABLE_RE.test(message) && !SHARED_PROVIDER_NOT_ALLOWED_RE.test(message);
}

const HARD_LOCAL_OFFLINE_RE =
  /outbound proxy\b[^\n]{0,120}\bunreachable|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|network is unreachable/i;

const NON_RECOVERABLE_AUTH_OR_REQUEST_RE =
  /\bno available oauth accounts\b|invalid (?:api[ _-]?key|token|x-api-key|access token)|unauthori[sz]ed|authentication (?:failed|error)|incorrect api key|credit balance (?:is )?too low|insufficient[_ -](?:quota|balance|credits?|funds)|402 payment required|余额不足|欠费|context.{0,20}(?:overflow|too long)|prompt too long|user (?:denied|rejected|cancelled|canceled)|approval (?:denied|required)|\[SUBSCRIPTION_ACCOUNT_(?:LOGIN_REQUIRED|SIGNING_IN)\]/i;

const OAUTH_POOL_UNAVAILABLE_RE = /\bno available oauth accounts\b/i;

export function isBoundCodexSubscriptionConflict(signals: NetworkRecoveryErrorSignals): boolean {
  if (signals.reason === 'BOUND_CODEX_SUBSCRIPTION') return true;
  if (typeof signals.message !== 'string' || !signals.message.includes(ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE)) return false;
  const parsed = parseAgentErrorCode(signals.message);
  return parsed?.code === 'MODEL_SELECTION_UNAVAILABLE' && parsed.fallback.trim() === ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE;
}

export function classifyNetworkRecoveryReason(
  signals: NetworkRecoveryErrorSignals,
): AgentInputNetworkRecoveryReason | null {
  const message = typeof signals.message === 'string' ? signals.message : '';
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  const code = typeof signals.code === 'string' ? signals.code : '';
  const sdkError = typeof signals.sdkError === 'string' ? signals.sdkError : '';

  if (isBoundCodexSubscriptionConflict(signals)) return null;
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON || reason === REMOTE_RUN_MANUAL_RECOVERY_REASON || signals.toolLoop || signals.outputLimit) return null;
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

  if (
    code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' ||
    reason === 'remote_agent_lost' ||
    reason === 'remote_agent_closed' ||
    reason === REMOTE_RUN_ENDED_REASON ||
    REMOTE_DEVICE_UNREACHABLE_RE.test(message) ||
    (signals.waitForSharedProvider === true && isSharedProviderUnavailableMessage(message)) ||
    ((code === 'LAZY_CREATE_FAILED' ||
      code === 'REHYDRATE_FAILED' ||
      reason === 'LAZY_CREATE_FAILED' ||
      reason === 'REHYDRATE_FAILED') &&
      /\bno link-accept\b/i.test(message))
  ) {
    return 'remote-device';
  }

  const ALLOWED_REASONS = new Set([
    '',
    'acp-request-failed',
    'acp-agent-exited',
    'pi-gateway-drop',
    'upstream-stream-interrupted',
    UPSTREAM_SERVER_ERROR_REASON,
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

  if (
    reason === 'upstream-stream-interrupted' ||
    reason === 'turn_no_event_timeout' ||
    reason === 'upstream_response_idle_timeout' ||
    reason === 'codex_reconnect_stalled' ||
    reason === 'pi-gateway-drop'
  ) {
    return 'network';
  }

  if (
    signals.isOffline === true &&
    (code === 'MODEL_SELECTION_UNAVAILABLE' ||
      code === 'LAZY_CREATE_FAILED' ||
      code === 'REHYDRATE_FAILED' ||
      reason === 'MODEL_SELECTION_UNAVAILABLE' ||
      reason === 'LAZY_CREATE_FAILED' ||
      reason === 'REHYDRATE_FAILED' ||
      reason === 'acp-request-failed' ||
      reason === UPSTREAM_SERVER_ERROR_REASON)
  ) {
    return 'network';
  }

  return null;
}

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
  sleepHeld?: boolean;
  wakingTimer: unknown | null;
  firing: boolean;
  needsFreshPeerProbe?: boolean;
}

type SessionAttemptTrack = NetworkRecoveryBudget;

interface RemoteDeviceProbeSample {
  epoch: number;
  failureStep: number;
  online?: boolean;
  validUntil: number;
}

export interface NetworkRecoveryAutoResumeDeps {
  observeSleepDecision?: ObserveSleepDecision;
  sleepGate?: SleepWorkGate;
  remoteWakeGate?: SleepWorkGate;
  isEndedRemoteRun?(sessionId: string, token: number): boolean;
  isLocalSleepExecution?(sessionId: string, token: number): boolean;
  now(): number;
  random(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  isEligible(sessionId: string, waitToken?: number, sleepHeld?: boolean): Promise<boolean>;
  getAgentDeviceId?(sessionId: string): Promise<string | null>;
  resolveRemoteDevicePeer?(agentDeviceId: string): string | null;
  isLocallyOffline?(): boolean;
  isSystemReportedOffline?(): boolean;
  probeConnectivity(): Promise<boolean>;
  isRemoteDeviceReachable?(agentDeviceId: string): boolean;
  remoteDeviceProbe?: {
    isRequired?(sessionId: string, token: number): boolean;
    authorizationEpoch(sessionId: string, token: number, peer: string): number | null;
    probe(peer: string): Promise<boolean>;
  };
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
      sleepHeld?: boolean;
    },
  ): Promise<boolean>;
  cancel(sessionId: string, token: number): void;
  continueSession(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    connectivityCheckedAt: number,
  ): Promise<NetworkRecoveryContinueOutcome>;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class NetworkRecoveryAutoResume {
  private readonly waits = new Map<string, PendingNetworkWait>();
  private readonly tracks = new Map<string, SessionAttemptTrack>();
  private readonly generations = new Map<string, number>();
  private probeTimer: unknown | null = null;
  private probeDueAt: number | null = null;
  private probeInFlight = false;
  private probeStep = 0;
  private outboundProbeGeneration = 0;
  private probeRequestedDuringFlight = false;
  private lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
  private recoveryProbeSample: {
    result: Promise<boolean>;
    generation: number;
    validUntil: number;
    online?: boolean;
  } | null = null;
  private readonly remoteDeviceProbeSamples = new Map<string, RemoteDeviceProbeSample>();
  private suspendEpoch = 0;
  private disposed = false;

  constructor(private readonly deps: NetworkRecoveryAutoResumeDeps) {}

  get waitingCount(): number {
    return this.waits.size;
  }

  hasWaitingSession(sessionId: string): boolean {
    return this.waits.has(sessionId);
  }

  getRecoveryBudget(sessionId: string): NetworkRecoveryBudget | null {
    const track = this.tracks.get(sessionId);
    return track ? { ...track } : null;
  }

  async onRecoverableError(
    sessionId: string,
    signals: NetworkRecoveryErrorSignals,
    candidateToken: number,
    sleepHeld = false,
  ): Promise<boolean> {
    if (this.disposed) return false;
    if (isBoundCodexSubscriptionConflict(signals)) {
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }
    const suspendEpoch = this.suspendEpoch;
    let isOffline = signals.isOffline ?? this.deps.isLocallyOffline?.() ?? false;
    let reason = sleepHeld ? 'network' as const : classifyNetworkRecoveryReason({ ...signals, isOffline });
    let generation: number | null = null;
    if (
      !reason &&
      !isOffline &&
      (signals.code === 'MODEL_SELECTION_UNAVAILABLE' ||
        signals.code === 'LAZY_CREATE_FAILED' ||
        signals.code === 'REHYDRATE_FAILED' ||
        signals.reason === 'MODEL_SELECTION_UNAVAILABLE' ||
        signals.reason === 'LAZY_CREATE_FAILED' ||
        signals.reason === 'REHYDRATE_FAILED' ||
        (signals.isOffline === undefined &&
          this.deps.isSystemReportedOffline?.() === true &&
          classifyNetworkRecoveryReason({ ...signals, isOffline: true }) !== null))
    ) {
      generation = this.bumpGeneration(sessionId);
      const online = await this.deps.probeConnectivity().catch(() => false);
      if (this.disposed || this.suspendEpoch !== suspendEpoch) return false;
      if (this.generations.get(sessionId) !== generation) {
        this.deps.cancel(sessionId, candidateToken);
        return false;
      }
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
    const expiresAt = existingTrack?.expiresAt ?? now + NETWORK_RECOVERY_MAX_WAIT_MS;
    if (!sleepHeld && now >= expiresAt) {
      this.deps.log('network-recovery wait expired before arming', { sessionId, firstFailedAt, expiresAt });
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }

    const onlineAttempts = existingTrack ? existingTrack.onlineAttempts : 0;
    if (!sleepHeld && onlineAttempts >= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS) {
      this.deps.log('network-recovery online attempts exhausted', {
        sessionId,
        onlineAttempts,
        max: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
      });
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }

    const armedGeneration = generation ?? this.bumpGeneration(sessionId);
    try {
      const armed = await this.armWait(sessionId, {
        token: candidateToken,
        generation: armedGeneration,
        reason,
        firstFailedAt,
        expiresAt,
        onlineAttempts,
        sleepHeld,
      });
      if (!armed && !this.disposed && this.suspendEpoch === suspendEpoch) {
        this.deps.cancel(sessionId, candidateToken);
      }
      return armed;
    } catch (err) {
      this.deps.log('network-recovery arming failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!this.disposed && this.suspendEpoch === suspendEpoch) {
        this.deps.cancel(sessionId, candidateToken);
      }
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
      sleepHeld?: boolean;
    },
  ): Promise<boolean> {
    if (!(await (input.sleepHeld ? this.deps.isEligible(sessionId, input.token, true) : this.deps.isEligible(sessionId)))) return false;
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
        ...(input.sleepHeld ? { sleepHeld: true } : {}),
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
      sleepHeld: input.sleepHeld,
      needsFreshPeerProbe: this.deps.remoteWakeGate?.isHeld() === true
        && this.deps.isEndedRemoteRun?.(sessionId, input.token),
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
    if (input.sleepHeld) this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    else this.ensureProbeScheduled();
    recordSendDiagnostic('network recovery armed', input.reason, () => ({
      source: 'armed', reason: input.reason, attempt: input.onlineAttempts + 1,
    }), sendDiagnosticRef(`${sessionId}:${input.token}`));
    return true;
  }

  restore(
    sessionId: string,
    token: number,
    entry: {
      reason: AgentInputNetworkRecoveryReason;
      agentDeviceId?: string | null;
      firstFailedAt: number;
      expiresAt: number;
      onlineAttempts: number;
      sleepHeld?: boolean;
    },
  ): boolean {
    if (this.disposed) return false;
    const now = this.deps.now();
    if (!entry.sleepHeld && now >= entry.expiresAt) return false;
    if (!entry.sleepHeld && entry.onlineAttempts >= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS) return false;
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
      sleepHeld: entry.sleepHeld,
      needsFreshPeerProbe: this.deps.remoteWakeGate?.isHeld() === true
        && this.deps.isEndedRemoteRun?.(sessionId, token),
      wakingTimer: null,
      firing: false,
    });
    this.deps.log('network-recovery wait restored', {
      sessionId,
      reason: entry.reason,
      expiresAt: entry.expiresAt,
      onlineAttempts: entry.onlineAttempts,
    });
    this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    recordSendDiagnostic('network recovery armed', entry.reason, () => ({
      source: 'restored', reason: entry.reason, attempt: entry.onlineAttempts + 1,
    }), sendDiagnosticRef(`${sessionId}:${token}`));
    return true;
  }

  notifySleepHeld(): void {
    if (this.disposed) return;
    const held = [...this.waits].filter(([sessionId, wait]) => this.isWaitHeld(sessionId, wait));
    if (held.length === 0) return;
    if (held.length === this.waits.size) {
      this.lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
      this.recoveryProbeSample = null;
      if (this.probeTimer !== null) this.deps.clearTimer(this.probeTimer);
      this.probeTimer = null;
      this.probeDueAt = null;
    }
    for (const [sessionId, wait] of held) {
      if (this.deps.isEndedRemoteRun?.(sessionId, wait.token) && wait.agentDeviceId) {
        wait.needsFreshPeerProbe = true;
        const peer = this.resolveRemoteDevicePeer(wait.agentDeviceId);
        if (peer) this.remoteDeviceProbeSamples.delete(peer);
      }
      if (wait.wakingTimer !== null) this.deps.clearTimer(wait.wakingTimer);
      wait.wakingTimer = null;
    }
    this.deps.observeSleepDecision?.('would-defer', { source: 'sleep', waitingCount: held.length });
  }

  notifyRemoteWake(): void {
    let waiting = false;
    for (const [sessionId, wait] of this.waits) {
      if (!this.deps.isEndedRemoteRun?.(sessionId, wait.token)) continue;
      waiting = true;
      if (wait.needsFreshPeerProbe && wait.agentDeviceId) {
        const peer = this.resolveRemoteDevicePeer(wait.agentDeviceId);
        if (peer) this.remoteDeviceProbeSamples.delete(peer);
      }
    }
    if (waiting) this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
  }

  canContinueEndedRun(sessionId: string, token: number): boolean {
    const wait = this.waits.get(sessionId);
    return wait?.token === token && !this.isWaitHeld(sessionId, wait)
      && this.isRemoteDeviceReachable(sessionId, wait);
  }

  notifyNetworkChanged(source: 'network-change' | 'system-resume' | 'device-link-connected' = 'network-change'): void {
    if (this.disposed) return;
    this.outboundProbeGeneration += 1;
    this.lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
    this.recoveryProbeSample = null;
    this.probeStep = 0;
    for (const sample of this.remoteDeviceProbeSamples.values()) this.resetRemoteDeviceProbeBackoff(sample);
    if (this.waits.size === 0) return;
    this.cancelOutboundWakes();
    if (source === 'system-resume') {
      this.deps.observeSleepDecision?.('would-defer', { source, waitingCount: this.waits.size });
    }
    if (!this.hasRunnableWaits()) return;
    this.deps.log('network-recovery wake signal received', { source, waitingCount: this.waits.size });
    this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
  }

  notifyOutboundOffline(): void {
    if (this.disposed) return;
    this.outboundProbeGeneration += 1;
    this.lastConfirmedOnlineAt = Number.NEGATIVE_INFINITY;
    const wakesCancelled = this.cancelOutboundWakes();
    if (this.recoveryProbeSample?.online) this.recoveryProbeSample = null;
    if (wakesCancelled) this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    else this.ensureProbeScheduled();
  }

  notifyOutboundProbeSucceeded(): void {
    const sample = this.recoveryProbeSample;
    if (sample && sample.online === undefined) sample.generation = this.outboundProbeGeneration;
  }

  private cancelOutboundWakes(): boolean {
    let cancelled = false;
    for (const wait of this.waits.values()) {
      if (wait.wakingTimer === null || !this.needsOutboundProbe(wait)) continue;
      this.deps.clearTimer(wait.wakingTimer);
      wait.wakingTimer = null;
      cancelled = true;
    }
    return cancelled;
  }

  notifyRemoteDeviceOnline(agentDeviceId: string): void {
    if (this.disposed || !agentDeviceId || this.waits.size === 0) return;
    const sample = this.remoteDeviceProbeSamples.get(agentDeviceId);
    if (sample) this.resetRemoteDeviceProbeBackoff(sample);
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

  private resetRemoteDeviceProbeBackoff(sample: RemoteDeviceProbeSample): void {
    sample.failureStep = 0;
    if (sample.online === false) sample.validUntil = 0;
  }

  private isRemoteDeviceReachable(sessionId: string, wait: PendingNetworkWait, allowProbe = false): boolean {
    const observe = (outcome: 'directory-unavailable' | 'target-unreachable' | 'ready'): boolean => {
      recordSendDiagnostic('network recovery check', outcome, () => ({
        outcome, source: allowProbe ? 'scheduled-check' : 'before-continue',
        attempt: wait.onlineAttempts + 1,
      }), sendDiagnosticRef(`${sessionId}:${wait.token}`));
      return outcome === 'ready';
    };
    const peer = wait.agentDeviceId ? this.resolveRemoteDevicePeer(wait.agentDeviceId) : null;
    if (!peer) return observe('directory-unavailable');
    const probeRequired = wait.needsFreshPeerProbe
      || this.deps.remoteDeviceProbe?.isRequired?.(sessionId, wait.token) === true;
    if ((!probeRequired || !this.deps.remoteDeviceProbe)
      && this.deps.isRemoteDeviceReachable?.(peer) === true) return observe('ready');
    const probe = this.deps.remoteDeviceProbe;
    if (!probe) return observe('target-unreachable');
    const epoch = probe.authorizationEpoch(sessionId, wait.token, peer);
    if (epoch === null) return observe('target-unreachable');

    const now = this.deps.now();
    const cached = this.remoteDeviceProbeSamples.get(peer);
    if (cached?.validUntil === Number.POSITIVE_INFINITY) return observe('target-unreachable');
    const previous = cached?.epoch === epoch ? cached : undefined;
    if (previous && previous.validUntil > now) return observe(previous.online === true ? 'ready' : 'target-unreachable');
    if (allowProbe) {
      const sample: RemoteDeviceProbeSample = {
        epoch, failureStep: previous?.failureStep ?? 0, validUntil: Number.POSITIVE_INFINITY,
      };
      this.remoteDeviceProbeSamples.set(peer, sample);
      void probe.probe(peer).catch(() => false).then(online => {
        if (this.remoteDeviceProbeSamples.get(peer) !== sample) return;
        if (this.waits.size === 0) {
          this.remoteDeviceProbeSamples.delete(peer);
          return;
        }
        sample.online = online;
        const delay = online ? REMOTE_DEVICE_PROBE_VALID_MS : NETWORK_RECOVERY_PROBE_BACKOFF_MS[sample.failureStep];
        sample.validUntil = this.deps.now() + delay;
        sample.failureStep = online ? 0 : Math.min(sample.failureStep + 1, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1);
        if (online && this.waits.size > 0) {
          this.deps.log('network-recovery remote device probe succeeded', { agentDeviceId: peer });
          this.scheduleProbeIn(0);
        }
      });
    }
    return observe('target-unreachable');
  }

  notifyConnectivityConfirmed(): void {
    if (this.disposed) return;
    this.lastConfirmedOnlineAt = this.deps.now();
    this.recoveryProbeSample = null;
    this.probeStep = 0;
    if (this.waits.size === 0) return;
    this.scheduleProbeIn(500);
  }

  private hasRecentConfirmation(): boolean {
    return this.deps.now() - this.lastConfirmedOnlineAt <= RECENT_CONNECTIVITY_GRACE_MS;
  }

  probeWaitingConnectivity(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.hasRecentConfirmation()) return Promise.resolve(true);
    const current = this.recoveryProbeSample;
    if (current && this.deps.now() < current.validUntil) return current.result;
    const sample: NonNullable<typeof this.recoveryProbeSample> = {
      generation: this.outboundProbeGeneration,
      validUntil: Number.POSITIVE_INFINITY,
      result: this.deps.probeConnectivity().catch(() => false).then((online) => {
        if (this.recoveryProbeSample !== sample) return this.hasRecentConfirmation();
        if (online && sample.generation !== this.outboundProbeGeneration) {
          this.recoveryProbeSample = null;
          return false;
        }
        this.probeStep = online || this.waits.size === 0
          ? 0
          : Math.min(this.probeStep + 1, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1);
        const reuseMs = online
          ? NETWORK_RECOVERY_STAGGER_MAX_MS + NETWORK_RECOVERY_EVENT_DEBOUNCE_MS
          : NETWORK_RECOVERY_PROBE_BACKOFF_MS[this.probeStep];
        sample.validUntil = this.deps.now() + reuseMs;
        sample.online = online;
        return online;
      }),
    };
    this.recoveryProbeSample = sample;
    return sample.result;
  }

  private needsOutboundProbe(wait: PendingNetworkWait): boolean {
    return !wait.sleepHeld && (wait.reason !== 'remote-device' || !wait.agentDeviceId || !this.deps.isRemoteDeviceReachable);
  }

  private isWaitHeld(sessionId: string, wait: PendingNetworkWait): boolean {
    if (this.deps.remoteWakeGate && this.deps.isEndedRemoteRun?.(sessionId, wait.token)) {
      return this.deps.remoteWakeGate.isHeld();
    }
    return this.deps.sleepGate?.isHeld() === true &&
      (this.deps.isLocalSleepExecution?.(sessionId, wait.token) ?? wait.reason !== 'remote-device');
  }

  private hasRunnableWaits(): boolean {
    return [...this.waits].some(([sessionId, wait]) => !this.isWaitHeld(sessionId, wait));
  }

  private ensureProbeScheduled(): void {
    if (this.disposed || !this.hasRunnableWaits()) return;
    if (this.probeTimer !== null || this.probeInFlight) return;
    const baseDelay =
      NETWORK_RECOVERY_PROBE_BACKOFF_MS[
        Math.min(this.probeStep, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1)
      ];
    const jitter = Math.round(baseDelay * (this.deps.random() * 0.2));
    this.scheduleProbeIn(baseDelay + jitter);
  }

  private scheduleProbeIn(delayMs: number): void {
    if (this.disposed || !this.hasRunnableWaits()) return;
    if (this.probeInFlight) {
      this.probeRequestedDuringFlight = true;
      return;
    }
    const dueAt = this.deps.now() + Math.max(0, delayMs);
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
    if (this.disposed || this.probeInFlight || !this.hasRunnableWaits()) return;
    this.probeInFlight = true;
    this.probeRequestedDuringFlight = false;
    try {
      const now = this.deps.now();
      for (const [sessionId, wait] of [...this.waits]) {
        if (this.isWaitHeld(sessionId, wait)) continue;
        if (!this.deps.isCurrent(sessionId, wait.token)) {
          this.clearSessionWait(sessionId, wait);
          continue;
        }
        if (!wait.sleepHeld && now >= wait.expiresAt) {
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
      if (this.remoteDeviceProbeSamples.size > 0) {
        const waitingPeers = new Set([...this.waits.values()].map(wait =>
          wait.agentDeviceId && this.resolveRemoteDevicePeer(wait.agentDeviceId)));
        for (const [peer, sample] of this.remoteDeviceProbeSamples) {
          if (sample.online !== undefined && !waitingPeers.has(peer)) this.remoteDeviceProbeSamples.delete(peer);
        }
      }

      const readyToWake: Array<{ sessionId: string; wait: PendingNetworkWait; countAsOnlineAttempt: boolean }> = [];
      let needsNetworkProbe = false;
      for (const [sessionId, wait] of this.waits) {
        if (wait.wakingTimer !== null || wait.firing || this.isWaitHeld(sessionId, wait)) continue;
        if (wait.sleepHeld) {
          readyToWake.push({ sessionId, wait, countAsOnlineAttempt: false });
        } else if (this.needsOutboundProbe(wait)) {
          needsNetworkProbe = true;
        } else if (this.isRemoteDeviceReachable(sessionId, wait, true)) {
          readyToWake.push({ sessionId, wait, countAsOnlineAttempt: true });
        }
      }

      if (needsNetworkProbe) {
        const generation = this.outboundProbeGeneration;
        const online = await this.probeWaitingConnectivity()
          && (this.recoveryProbeSample?.online === true || this.hasRecentConfirmation());
        if (this.disposed) return;
        if (!online && generation !== this.outboundProbeGeneration && !this.recoveryProbeSample) {
          this.probeRequestedDuringFlight = true;
        }
        recordSendDiagnostic('network recovery check', online ? 'network-online' : 'network-offline', () => ({
          source: 'general-connectivity', outcome: online ? 'network-online' : 'network-offline',
        }));
        if (online) {
          for (const [sessionId, wait] of this.waits) {
            if (wait.wakingTimer !== null || wait.firing || this.isWaitHeld(sessionId, wait)) continue;
            if (this.needsOutboundProbe(wait)) readyToWake.push({ sessionId, wait, countAsOnlineAttempt: true });
          }
        }
      }

      const connectivityCheckedAt = this.deps.now();
      readyToWake.forEach((entry, index) => {
        const { sessionId, wait } = entry;
        if (this.waits.get(sessionId) !== wait || wait.wakingTimer !== null || wait.firing || this.isWaitHeld(sessionId, wait)) return;
        const staggerMs = Math.min(index * NETWORK_RECOVERY_STAGGER_STEP_MS, NETWORK_RECOVERY_STAGGER_MAX_MS);
        wait.wakingTimer = this.deps.setTimer(() => {
          wait.wakingTimer = null;
          void this.fire(sessionId, wait.token, entry.countAsOnlineAttempt, connectivityCheckedAt);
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
      } else {
        this.probeRequestedDuringFlight = false;
        this.probeStep = 0;
      }
    }
  }

  private async fire(sessionId: string, token: number, countAsOnlineAttempt: boolean, connectivityCheckedAt: number): Promise<void> {
    const wait = this.waits.get(sessionId);
    if (!wait || wait.token !== token || wait.firing || this.isWaitHeld(sessionId, wait)) return;
    if (this.disposed || !this.deps.isCurrent(sessionId, token)) {
      this.clearSessionWait(sessionId, wait);
      return;
    }
    const now = this.deps.now();
    if (!wait.sleepHeld && now >= wait.expiresAt) {
      this.clearSessionWait(sessionId, wait);
      this.tracks.delete(sessionId);
      this.deps.cancel(sessionId, token);
      return;
    }

    const generation = this.generations.get(sessionId);
    const suspendEpoch = this.suspendEpoch;
    const isStale = () =>
      this.disposed ||
      this.suspendEpoch !== suspendEpoch ||
      this.generations.get(sessionId) !== generation ||
      this.waits.get(sessionId) !== wait;
    const outboundProbeGeneration = this.outboundProbeGeneration;
    wait.firing = true;
    try {
      if (!(await (wait.sleepHeld ? this.deps.isEligible(sessionId, token, true) : this.deps.isEligible(sessionId, token)))) {
        const stale = isStale();
        this.clearSessionWait(sessionId, wait);
        if (!stale) this.deps.cancel(sessionId, token);
        return;
      }
      if (isStale() || !this.deps.isCurrent(sessionId, token)) {
        this.clearSessionWait(sessionId, wait);
        return;
      }

      if (this.isWaitHeld(sessionId, wait)) return;
      if (this.needsOutboundProbe(wait) && outboundProbeGeneration !== this.outboundProbeGeneration) {
        this.scheduleProbeIn(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
        return;
      }
      if (wait.reason === 'remote-device' && wait.agentDeviceId && this.deps.isRemoteDeviceReachable &&
        !this.isRemoteDeviceReachable(sessionId, wait)) return;

      const nextAttempt = countAsOnlineAttempt ? wait.onlineAttempts + 1 : wait.onlineAttempts;
      if (countAsOnlineAttempt) {
        this.deps.observeSleepDecision?.('would-defer', { sessionId, source: 'online-attempt', attempt: nextAttempt });
      }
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
          sessionTotal: 0,
        }, connectivityCheckedAt);
      } catch (err) {
        this.deps.log('network-recovery auto-resume failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        const stale = isStale();
        this.clearSessionWait(sessionId, wait);
        if (!stale) this.deps.cancel(sessionId, token);
        return;
      }

      if (isStale()) {
        this.clearSessionWait(sessionId, wait);
        return;
      }

      if (outcome === 'capacity-wait') {
        if (!this.deps.isCurrent(sessionId, token)) {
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

  noteProgress(sessionId: string): void {
    this.tracks.delete(sessionId);
  }

  noteUserAction(sessionId: string): void {
    this.tracks.delete(sessionId);
    this.bumpGeneration(sessionId);
    this.clearSessionWait(sessionId);
  }

  noteSessionClosed(sessionId: string): void {
    this.bumpGeneration(sessionId);
    this.clearSessionWait(sessionId);
  }

  suspend(): void {
    this.suspendEpoch += 1;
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
    this.remoteDeviceProbeSamples.clear();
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
    if (this.waits.size === 0) {
      for (const [peer, sample] of this.remoteDeviceProbeSamples) {
        if (sample.online !== undefined) this.remoteDeviceProbeSamples.delete(peer);
      }
      if (this.probeTimer !== null) {
        this.deps.clearTimer(this.probeTimer);
        this.probeTimer = null;
        this.probeDueAt = null;
      }
      this.probeStep = 0;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.suspend();
  }
}
