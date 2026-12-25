import {
  REMOTE_AGENT_MAX_POLL_RUNS,
  REMOTE_AGENT_POLL_MAX_BYTES,
  REMOTE_AGENT_POLL_MIN_BYTES,
  REMOTE_AGENT_READ_WAIT_MS,
  parseRemoteAgentPollResult,
  type InvokeRequestTiming,
  type RemoteAgentWalkApproval,
  type RemoteAgentErrorInfo,
  type RemoteAgentPollResult,
} from '@cindy/device-link';
import { runTaskActionRequest } from '../../maker-ipc/taskActionAuthorization.js';

export type RemoteAgentInvoke = (args: unknown[], options?: {
  preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void;
  onRequestTiming?: (timing: InvokeRequestTiming) => void;
  assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal;
}) => Promise<unknown>;

export const REMOTE_AGENT_READ_GIVE_UP_MS = 2 * 60_000;
export const REMOTE_AGENT_CONGESTED_GIVE_UP_MS = 5 * 60_000;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 5_000;
const WAKE_RECONNECT_GRACE_MS = 15_000;
const MAX_INFLIGHT_POLLS = 2;
const FRESH_RUN_EXTRA_POLLS = 1;
const FRESH_RUN_WAIT_MS = 1_000;
const EMPTY_FAST_STREAK = 3;
const EMPTY_FAST_MS = 50;
const EMPTY_FAST_DELAY_MS = 1_000;
const POLL_TARGET_TRANSFER_MS = 10_000;

function isTimeoutError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (code === 'INVOKE_TIMEOUT' || code === 'TIMEOUT') return true;
  return /TIMEOUT|timed out/i.test(error instanceof Error ? error.message : String(error));
}

export interface PolledRun {
  readonly runId: string;
  readonly awaitingStart?: boolean;
  onData(data: Buffer, done: boolean): void;
  onLost(reason: string, error: RemoteAgentErrorInfo): void;
  holdsRemote?(): boolean;
  walkApproval?(): RemoteAgentWalkApproval | undefined;
  recoverAuthorization?(options?: { force?: boolean }): Promise<void>;
  canRecoverAuthorization?(): boolean;
  onReadInterrupted?(cursor: number): boolean;
  onReadRestored?(): void;
}

interface RemoteReadSleepGate {
  now(): number;
  shareRefusalNow?(): number;
  hold(): boolean;
  subscribeAwake(listener: () => void): () => void;
}

interface OutageTime {
  transport: number;
  shareRefusal: number;
}

interface PollAdmission {
  current(): void;
  admit(): void;
}

interface Entry {
  admission?: PollAdmission;
  run: PolledRun;
  cursor: number;
  interruptedAt?: number;
}

export function isRetryableLinkError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code === 'string' && [
    'PEER_RESET', 'TIMEOUT', 'INVOKE_TIMEOUT', 'LINK_TIMEOUT', 'BACKPRESSURE', 'DEVICE_OFFLINE', 'SESSION_REPLACED',
    'LINK_CLOSED', 'LINK_NOT_OPEN', 'NOT_CONNECTED', 'DEVICE_UNRESPONSIVE',
    'AGENT_NET_SOCKET_CLOSED', 'AGENT_NET_SESSION_CLOSED', 'AGENT_NET_TRANSPORT_BACKPRESSURE',
    'NATIVE_CONNECTION_CLOSED', 'NATIVE_CONNECT_TIMEOUT', 'NATIVE_TRANSPORT_BACKPRESSURE',
    'ECONNRESET', 'ETIMEDOUT',
  ].includes(code)) {
    return true;
  }
  return /PEER_RESET|TIMEOUT|BACKPRESSURE|OFFLINE|NOT_CONNECTED|LINK_CLOSED|SESSION_REPLACED|AGENT_NET_SOCKET_CLOSED|AGENT_NET_SESSION_CLOSED|NATIVE_CONNECTION_CLOSED|ECONNRESET|ETIMEDOUT|timed out/i.test(message)
    && !/REMOTE_AGENT_(NOT_FOUND|INVALID|UNSUPPORTED|ACCOUNT_CHANGED)/.test(message);
}

export function remoteAgentErrorFrom(error: unknown, fallbackCode = 'REMOTE_AGENT_UNAVAILABLE'): RemoteAgentErrorInfo {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown })?.code;
  return {
    code: /\[([A-Z_]+)\]/.exec(message)?.[1] ?? (typeof code === 'string' && code ? code : fallbackCode),
    message,
  };
}

export function isSharedTaskAuthorizationDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\[REMOTE_AGENT_INVALID\] this shared task is not authorized on this computer/i.test(message);
}

export function isAuthoritativeShareAuthRevocation(error: unknown): boolean {
  const info = remoteAgentErrorFrom(error);
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' && rawCode !== 'IPC_ERROR' ? rawCode : info.code;
  if (
    code === 'ACCESS_REVOKED'
    || code === 'REMOTE_DISABLED'
    || code === 'REMOTE_AGENT_ACCESS_DENIED'
    || code === 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'
    || code === 'REMOTE_AGENT_SHARE_PAUSED'
    || code === 'REMOTE_AGENT_SHARE_REMOVED'
    || code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
    || code === 'REMOTE_AGENT_EXPIRED'
    || code === 'SHARED_TASK_RECOVERY_denied'
  ) {
    return true;
  }
  return /\[(?:ACCESS_REVOKED|REMOTE_DISABLED|REMOTE_AGENT_ACCESS_DENIED|REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_SHARE_PAUSED|REMOTE_AGENT_SHARE_REMOVED|REMOTE_AGENT_SHARE_LEGACY_DISABLED|REMOTE_AGENT_EXPIRED|SHARED_TASK_RECOVERY_denied)\]/i.test(
    info.message,
  );
}

const MAX_COMPLETED_FORCED_REAUTH_PER_OUTAGE = 2;
export const MAX_REMOTE_READ_RECOVERY_MS = 24 * 60 * 60_000;

export class RemoteAgentPoller {
  private readonly entries = new Map<string, Entry>();
  private inflight = 0;
  private needFresh = false;
  private unreachableSince: OutageTime | null = null;
  private upgradeOnlyOutage = false;
  private congestedSince: OutageTime | null = null;
  private attempt = 0;
  private readonly recoveringAuthorization = new WeakSet<PolledRun>();
  private readonly completedForcedReauth = new WeakMap<PolledRun, number>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private rotation = 0;
  private emptyFastStreak = 0;
  private pollBytes = REMOTE_AGENT_POLL_MAX_BYTES;
  private readonly inflightCoverage = new Set<ReadonlySet<string>>();
  private unsubscribeRecovery: (() => void) | null = null;
  private wakeReconnectUntil = 0;
  private unsubscribeAwake: (() => void) | null = null;

  constructor(
    readonly invoke: RemoteAgentInvoke,
    private readonly log?: { warn(message: string, meta?: Record<string, unknown>): void },
    private readonly now: () => number = Date.now,
    private readonly isPeerDelivering?: () => boolean,
    private readonly isPeerRestarting?: () => boolean,
    private readonly onPeerRecovered?: (listener: () => void) => () => void,
    private readonly onPollSucceeded?: () => void,
    private readonly onAuthoritativeShareRevoked?: () => void,
    private readonly sleepGate?: RemoteReadSleepGate,
  ) {}

  register(run: PolledRun, admission?: PollAdmission): void {
    if (this.entries.has(run.runId)) return;
    const wasEmpty = this.entries.size === 0;
    this.entries.set(run.runId, { run, cursor: 0, admission });
    if (wasEmpty && this.onPeerRecovered && !this.unsubscribeRecovery) {
      this.unsubscribeRecovery = this.onPeerRecovered(() => this.wake());
    }
    if (wasEmpty && this.sleepGate) {
      this.unsubscribeAwake = this.sleepGate.subscribeAwake(() => {
        this.wakeReconnectUntil = this.now() + WAKE_RECONNECT_GRACE_MS;
        this.wake();
      });
    }
    this.needFresh = true;
    this.ensure();
  }

  unregister(runId: string): void {
    this.entries.delete(runId);
    this.cleanupIfEmpty();
  }

  private cleanupIfEmpty(): void {
    if (this.entries.size > 0) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.unreachableSince = null;
    this.upgradeOnlyOutage = false;
    this.congestedSince = null;
    this.attempt = 0;
    this.unsubscribeRecovery?.();
    this.unsubscribeRecovery = null;
    this.unsubscribeAwake?.();
    this.unsubscribeAwake = null;
    this.wakeReconnectUntil = 0;
  }

  wake(): void {
    if (this.entries.size === 0 || !this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.needFresh = true;
    this.ensure();
  }

  get size(): number {
    return this.entries.size;
  }

  private ensure(): void {
    if (this.entries.size === 0 || this.retryTimer) return;
    if (this.inflight > 0 && !this.needFresh) return;
    const limit = this.hasUncoveredRun() ? MAX_INFLIGHT_POLLS + FRESH_RUN_EXTRA_POLLS : MAX_INFLIGHT_POLLS;
    if (this.inflight >= limit) return;
    this.needFresh = false;
    void runTaskActionRequest(() => this.pollOnce());
  }

  private current(entry: Entry): boolean {
    if (this.entries.get(entry.run.runId) !== entry) return false;
    if (!entry.admission) return true;
    try {
      entry.admission.current();
      return this.entries.get(entry.run.runId) === entry;
    } catch {
      this.lose(entry, 'expired', {
        code: 'REMOTE_AGENT_EXPIRED',
        message: '[REMOTE_AGENT_EXPIRED] The task is no longer available.',
      });
      return false;
    }
  }

  private admitted(entry: Entry): boolean {
    try {
      entry.admission?.admit();
      return this.entries.get(entry.run.runId) === entry;
    } catch {
      return false;
    }
  }

  private snapshot(selected: Map<string, Entry>) {
    const all = [...this.entries.values()].filter(entry => this.current(entry) && this.admitted(entry)).map((entry) => {
      selected.set(entry.run.runId, entry);
      let hold = false;
      let walkApproval: RemoteAgentWalkApproval | undefined;
      try {
        hold = entry.run.holdsRemote?.() === true;
        walkApproval = entry.run.walkApproval?.();
      } catch {
      }
      return {
        runId: entry.run.runId,
        cursor: entry.cursor,
        ...(hold ? { hold: true as const } : {}),
        ...(walkApproval ? { walkApproval } : {}),
      };
    });
    let wanted = all;
    if (all.length > REMOTE_AGENT_MAX_POLL_RUNS) {
      const start = this.rotation % all.length;
      const ordered = [...all.slice(start), ...all.slice(0, start)];
      const uncovered = new Set(all.filter((item) => !this.isCovered(item.runId)).map((item) => item.runId));
      const fresh = ordered.filter((item) => uncovered.has(item.runId)).slice(0, REMOTE_AGENT_MAX_POLL_RUNS);
      const rotated = ordered
        .filter((item) => !uncovered.has(item.runId))
        .slice(0, REMOTE_AGENT_MAX_POLL_RUNS - fresh.length);
      this.rotation = (start + fresh.length + rotated.length) % all.length;
      this.needFresh = true;
      wanted = [...fresh, ...rotated];
    }
    return wanted;
  }

  private async pollOnce(): Promise<void> {
    const selected = new Map<string, Entry>();
    const requested = this.snapshot(selected);
    if (!requested.length) {
      if (this.entries.size) this.retryLater(RETRY_BASE_MS);
      return;
    }
    const guarded = requested.some(({ runId }) => selected.get(runId)?.admission);
    let paused = false;
    const check = () => {
      for (const { runId } of requested) {
        const entry = selected.get(runId)!;
        if (entry.admission && !this.admitted(entry)) {
          paused = true;
          throw new Error('Remote poll admission changed');
        }
      }
    };
    const startedAt = this.now();
    const coverage: ReadonlySet<string> = new Set(requested.map((item) => item.runId));
    const waitMs = this.inflight >= MAX_INFLIGHT_POLLS ? FRESH_RUN_WAIT_MS : REMOTE_AGENT_READ_WAIT_MS;
    this.inflight += 1;
    this.inflightCoverage.add(coverage);
    let raw: unknown;
    let failure: unknown = null;
    try {
      const args = [{ op: 'poll', runs: requested, waitMs, maxBytes: this.pollBytes }];
      if (guarded) {
        check();
        raw = await this.invoke(args, { beforeDispatch: check, preSend: check });
      } else {
        raw = await this.invoke(args);
      }
    } catch (error) {
      failure = error;
      if (isTimeoutError(error)) this.pollBytes = Math.max(REMOTE_AGENT_POLL_MIN_BYTES, Math.floor(this.pollBytes / 2));
    } finally {
      this.inflight -= 1;
      this.inflightCoverage.delete(coverage);
    }
    const wanted = requested.filter(({ runId }) => this.current(selected.get(runId)!));
    if (paused) {
      if (this.entries.size) this.retryLater(RETRY_BASE_MS);
      return;
    }
    if (!wanted.length) {
      this.ensureAfterReturn();
      return;
    }
    let result: RemoteAgentPollResult | null = null;
    if (!failure) {
      try {
        result = parseRemoteAgentPollResult(raw);
      } catch {
        failure = Object.assign(new Error('[REMOTE_AGENT_INVALID] The other computer sent an invalid event stream.'), {
          code: 'REMOTE_AGENT_INVALID',
        });
      }
    }
    if (result) {
      this.measureDelivery(result, this.now() - startedAt);
      if (this.retryTimer && this.attempt > 0) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.unreachableSince = null;
      this.upgradeOnlyOutage = false;
      this.congestedSince = null;
      this.attempt = 0;
      for (const { runId } of wanted) {
        const entry = this.entries.get(runId);
        if (entry) this.completedForcedReauth.delete(entry.run);
      }
      this.onPollSucceeded?.();
      const delivered = this.apply(wanted, result, selected);
      for (const { runId } of wanted) {
        const entry = this.entries.get(runId);
        if (entry?.interruptedAt !== undefined && selected.get(runId) === entry && this.current(entry)) {
          delete entry.interruptedAt;
          entry.run.onReadRestored?.();
        }
      }
      if (!delivered && this.now() - startedAt < EMPTY_FAST_MS) this.emptyFastStreak += 1;
      else this.emptyFastStreak = 0;
      if (this.emptyFastStreak >= EMPTY_FAST_STREAK) {
        this.emptyFastStreak = 0;
        this.retryLater(EMPTY_FAST_DELAY_MS);
        return;
      }
      this.ensureAfterReturn();
      return;
    }
    this.handleFailure(wanted.map(({ runId }) => selected.get(runId)!), failure);
  }

  private measureDelivery(result: RemoteAgentPollResult, elapsedMs: number): void {
    let bytes = 0;
    for (const item of result.runs) if (typeof item.data === 'string') bytes += Buffer.byteLength(item.data, 'base64');
    if (bytes < REMOTE_AGENT_POLL_MIN_BYTES || elapsedMs <= 0) return;
    const target = Math.floor(bytes / elapsedMs * POLL_TARGET_TRANSFER_MS);
    this.pollBytes = Math.min(REMOTE_AGENT_POLL_MAX_BYTES, Math.max(REMOTE_AGENT_POLL_MIN_BYTES, target));
  }

  private ensureAfterReturn(): void {
    if (this.inflight === 0 || this.hasUncoveredRun()) this.needFresh = true;
    this.ensure();
  }

  private hasUncoveredRun(): boolean {
    for (const [runId, entry] of this.entries) {
      if (!this.isCovered(runId) && this.admitted(entry)) return true;
    }
    return false;
  }

  private isCovered(runId: string): boolean {
    for (const coverage of this.inflightCoverage) {
      if (coverage.has(runId)) return true;
    }
    return false;
  }

  private apply(wanted: ReadonlyArray<{ runId: string; cursor: number }>, result: RemoteAgentPollResult,
    selected: ReadonlyMap<string, Entry>): boolean {
    const requested = new Map(wanted.map((item) => [item.runId, item.cursor]));
    let delivered = false;
    for (const item of result.runs) {
      const entry = this.entries.get(item.runId);
      const requestedCursor = requested.get(item.runId);
      if (!entry || requestedCursor === undefined || selected.get(item.runId) !== entry || !this.current(entry)) continue;
      if (item.missing) {
        delivered = true;
        this.lose(entry, 'missing', {
          code: 'REMOTE_AGENT_EXPIRED',
          message: '[REMOTE_AGENT_EXPIRED] The task is no longer running on the other computer.',
        });
        continue;
      }
      const from = item.from ?? requestedCursor;
      const data = item.data ? Buffer.from(item.data, 'base64') : Buffer.alloc(0);
      if (from < requestedCursor || from + data.length !== item.cursor || from > entry.cursor) {
        delivered = true;
        this.lose(entry, 'invalid-stream', {
          code: 'REMOTE_AGENT_INVALID',
          message: 'The other computer sent an invalid event stream.',
        });
        continue;
      }
      if (item.cursor < entry.cursor || (item.cursor === entry.cursor && !item.done)) continue;
      delivered = true;
      const fresh = data.subarray(entry.cursor - from);
      entry.cursor = item.cursor;
      if (item.done) {
        this.entries.delete(item.runId);
        this.cleanupIfEmpty();
      }
      try {
        entry.run.onData(fresh, item.done === true);
      } catch (error) {
        this.log?.warn('remote agent: event handler failed', { runId: item.runId, error: String(error) });
      }
    }
    return delivered;
  }

  private handleFailure(wanted: readonly Entry[], error: unknown): void {
    const affected = wanted.filter(entry => this.current(entry));
    if (!affected.length) {
      this.ensureAfterReturn();
      return;
    }
    const shareRefusal = (code: unknown) => code === 'ACCESS_REVOKED' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE';
    const code = (error as { code?: unknown })?.code;
    const { code: reportedCode, message } = remoteAgentErrorFrom(error);
    const ownerRefused = code === 'REMOTE_DISABLED'
      || /\[REMOTE_AGENT_PROVIDER_NOT_ALLOWED\]/.test(error instanceof Error ? error.message : String(error));
    const shareRefused = shareRefusal(reportedCode) || shareRefusal(code);
    const temporaryShareUnavailable = (reportedCode === 'REMOTE_AGENT_SHARE_UNAVAILABLE' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE')
      && (code === undefined || code === 'IPC_ERROR' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE');
    const hasRecoverableShareRun = affected.some(({ run }) => {
      if (!run?.recoverAuthorization) return false;
      return run.canRecoverAuthorization ? run.canRecoverAuthorization() : true;
    });
    const peerRestarting = this.isPeerRestarting?.() === true;
    const accessRevoked = (reportedCode === 'ACCESS_REVOKED' || code === 'ACCESS_REVOKED') && !temporaryShareUnavailable;
    const hadLinkOutage = this.unreachableSince !== null && !this.upgradeOnlyOutage;
    const nonRetryableShareRefusal = accessRevoked
      ? (!hasRecoverableShareRun || (!hadLinkOutage && !peerRestarting))
      : (!hadLinkOutage && !temporaryShareUnavailable && !peerRestarting);
    const upstreamUpgrading = (code === undefined || code === 'IPC_ERROR' || code === 'CINDY_APP_UPGRADING')
      && /^(?:\[REMOTE_AGENT_UNAVAILABLE\] )?CINDY_APP_UPGRADING(?:$|\nrequestedTarget=)/.test(message);
    const retryableRead = upstreamUpgrading || isRetryableLinkError(error);
    const terminating = ownerRefused || (shareRefused ? nonRetryableShareRefusal : !retryableRead)
      ? affected
      : upstreamUpgrading ? affected.filter(({ run }) => run.awaitingStart) : [];
    if (terminating.length) {
      const info = { code: reportedCode, message };
      this.log?.warn('remote agent poller terminating runs after non-retryable poll failure', {
        reason: 'read-failed',
        code: info.code,
        runCount: terminating.length,
      });
      for (const entry of terminating) {
        if (this.current(entry)) this.lose(entry, 'read-failed', info);
      }
      if (terminating.length === affected.length) {
        this.ensureAfterReturn();
        return;
      }
    }
    const wallNow = this.now();
    const transport = this.sleepGate?.now() ?? wallNow;
    const now: OutageTime = { transport, shareRefusal: this.sleepGate?.shareRefusalNow?.() ?? transport };
    this.congestedSince ??= now;
    this.upgradeOnlyOutage = upstreamUpgrading && (this.unreachableSince === null || this.upgradeOnlyOutage);
    if (!upstreamUpgrading && !shareRefused && this.isPeerDelivering?.() === true) {
      this.unreachableSince = now;
    } else {
      this.unreachableSince ??= now;
    }
    const clock = shareRefused ? 'shareRefusal' : 'transport';
    const unreachableMs = now[clock] - this.unreachableSince[clock];
    const congestedMs = now[clock] - this.congestedSince[clock];
    if (
      (unreachableMs > REMOTE_AGENT_READ_GIVE_UP_MS || congestedMs > REMOTE_AGENT_CONGESTED_GIVE_UP_MS)
      && (shareRefused || (!this.sleepGate?.hold() && wallNow >= this.wakeReconnectUntil))
    ) {
      this.unreachableSince = null;
      this.upgradeOnlyOutage = false;
      this.congestedSince = null;
      this.attempt = 0;
      const info = remoteAgentErrorFrom(error);
      const affected = [...this.entries.values()].filter(entry =>
        (!entry.admission || wanted.includes(entry)) && (!upstreamUpgrading || !entry.run.awaitingStart));
      this.log?.warn('remote agent poller giving up after prolonged outage', {
        reason: 'unreachable',
        code: info.code,
        runCount: affected.length,
        unreachableMs,
        congestedMs,
      });
      let waiting = false;
      for (const entry of affected) {
        if (!this.current(entry)) continue;
        if (!shareRefused && (entry.interruptedAt !== undefined
          ? this.now() - entry.interruptedAt < MAX_REMOTE_READ_RECOVERY_MS
          : entry.run.onReadInterrupted?.(entry.cursor))) {
          entry.interruptedAt ??= this.now();
          waiting = true;
          continue;
        }
        this.lose(entry, 'unreachable', info);
      }
      if (waiting) this.retryLater(RETRY_MAX_MS);
      else if (this.entries.size) this.ensureAfterReturn();
      return;
    }
    if (shareRefused) {
      for (const entry of affected) {
        const { run } = entry;
        if (!run.recoverAuthorization || this.recoveringAuthorization.has(run)) continue;
        const forceReauth = accessRevoked
          && (this.completedForcedReauth.get(run) ?? 0) < MAX_COMPLETED_FORCED_REAUTH_PER_OUTAGE;
        if (accessRevoked && !forceReauth) continue;
        this.recoveringAuthorization.add(run);
        void Promise.resolve().then(async () => {
          if (!this.current(entry) || !this.admitted(entry)) return;
          await run.recoverAuthorization!(forceReauth ? { force: true } : undefined);
          if (!forceReauth || !this.current(entry)) return;
          this.completedForcedReauth.set(run, (this.completedForcedReauth.get(run) ?? 0) + 1);
          this.wake();
        }).catch((authErr: unknown) => {
          if (!this.current(entry)) return;
          if (isAuthoritativeShareAuthRevocation(authErr) || run.canRecoverAuthorization?.() === false) {
            this.onAuthoritativeShareRevoked?.();
            this.lose(entry, 'read-failed', remoteAgentErrorFrom(authErr));
            this.ensureAfterReturn();
          }
        }).finally(() => this.recoveringAuthorization.delete(run));
      }
    }
    this.attempt += 1;
    this.retryLater(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.attempt, 4)));
  }

  private retryLater(delayMs: number): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.needFresh = true;
      this.ensure();
    }, delayMs);
  }

  private lose(entry: Entry, reason: string, error: RemoteAgentErrorInfo): void {
    if (this.entries.get(entry.run.runId) !== entry) return;
    this.entries.delete(entry.run.runId);
    this.cleanupIfEmpty();
    try {
      entry.run.onLost(reason, error);
    } catch (handlerError) {
      this.log?.warn('remote agent: close handler failed', { runId: entry.run.runId, error: String(handlerError) });
    }
  }
}
