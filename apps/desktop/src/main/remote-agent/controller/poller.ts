/**
 * 远程 Agent 事件拉取(控制端，每台运行 Agent 的电脑一个)。
 *
 * 同一台电脑上的全部任务共用一个拉取器：每个 `poll` 最多携带 64 个任务的游标，按整批轮转，
 * 对方没有新数据时挂起最多 READ_WAIT_MS。新任务登记时可另发一个 poll，长等待同时在途最多两个；
 * 两个都被旧任务的长等待占着时，再留一个名额给没有在途 poll 覆盖的任务(排在最前)，
 * 否则新任务要等旧长等待超时(恰好等于 Codex 执行环境握手的 10 秒上限)才有人拉。
 * 几个 poll 返回的数据可能重叠，按 from 去重，游标只前进不后退。
 *
 * 链路抖动：poll 按游标幂等，可恢复的错误退避后重拉；对方长时间不可达时结束全部任务。
 */
import {
  REMOTE_AGENT_MAX_POLL_RUNS,
  REMOTE_AGENT_POLL_MAX_BYTES,
  REMOTE_AGENT_POLL_MIN_BYTES,
  REMOTE_AGENT_READ_WAIT_MS,
  parseRemoteAgentPollResult,
  type RemoteAgentWalkApproval,
  type RemoteAgentErrorInfo,
  type RemoteAgentPollResult,
} from '@cindy/device-link';
import { runTaskActionRequest } from '../../maker-ipc/taskActionAuthorization.js';

/** 经设备互联调用对方；失败时抛出带 `code` 的错误(与 remoteBackgroundInvoke 一致)。 */
export type RemoteAgentInvoke = (args: unknown[], options?: { beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal }) => Promise<unknown>;

/** 对方不可达时持续重拉的最长时间。 */
export const REMOTE_AGENT_READ_GIVE_UP_MS = 2 * 60_000;
/** 对方仍在持续回传其它业务帧(慢网大回包堵住 poll)时,重拉的最长总上限。 */
export const REMOTE_AGENT_CONGESTED_GIVE_UP_MS = 5 * 60_000;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 5_000;
/** 同时在途的 poll 上限：一个长等待 + 一个覆盖新任务的。 */
const MAX_INFLIGHT_POLLS = 2;
/** 有任务没有被在途 poll 覆盖时，多留一个补位名额，直到普通 poll 接手。 */
const FRESH_RUN_EXTRA_POLLS = 1;
/** 补位不要变成长等待，否则第四个新任务仍会被三个旧 poll 挡住。 */
const FRESH_RUN_WAIT_MS = 1_000;
/** 对方连续几次立刻返回、却没有任何新数据时，放慢重拉(防止对方行为异常时空转)。 */
const EMPTY_FAST_STREAK = 3;
const EMPTY_FAST_MS = 50;
const EMPTY_FAST_DELAY_MS = 1_000;
/**
 * 一次 poll 的回包按实测的回程速度要这么久能传完（poll 的 `maxBytes`）：请求时限 30 秒，扣掉对方最长 10 秒的挂起
 * 和往返还有余量。不按速度要的话，慢线路上一次 1.5MB 的回包传不完，超时后按同一游标重拉同样大小，一直卡住，
 * 2 分钟后任务被结束（2026-11-19 按代码推出，日志里还没见到）。
 */
const POLL_TARGET_TRANSFER_MS = 10_000;

/** 超时这一类失败：回包可能是太大、传不完。 */
function isTimeoutError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (code === 'INVOKE_TIMEOUT' || code === 'TIMEOUT') return true;
  return /TIMEOUT|timed out/i.test(error instanceof Error ? error.message : String(error));
}

export interface PolledRun {
  readonly runId: string;
  /** 收到从当前游标开始的新数据(已去重)；done 表示对方的流已结束且读完。 */
  onData(data: Buffer, done: boolean): void;
  /** 任务已不能再拉取(对方不认识这个任务、协议错误或对方长时间不可达)。 */
  onLost(reason: string, error: RemoteAgentErrorInfo): void;
  /** 本机还有这个任务的工作在进行、对方看不到(拉取时报 hold，对方不按闲置收回)。 */
  holdsRemote?(): boolean;
  walkApproval?(): RemoteAgentWalkApproval | undefined;
  /** Revalidate a direct-share grant through its owner, only during an existing outage. */
  recoverAuthorization?(options?: { force?: boolean }): Promise<void>;
  /** True only when this run can genuinely reinstall a direct-share grant (active share + same executor + unexpired lease). */
  canRecoverAuthorization?(): boolean;
}

interface Entry {
  run: PolledRun;
  cursor: number;
}

/**
 * 可恢复的链路错误：重拉即可。
 * DEVICE_UNRESPONSIVE 是本机熔断器在连续超时后的快速失败，不碰网络；熔断自己探测恢复，
 * 这里照常退避重拉，由 REMOTE_AGENT_READ_GIVE_UP_MS 兜底，避免一次抖动直接结束远程任务。
 */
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

/** The executor no longer holds this task's in-memory delegation grant. */
export function isSharedTaskAuthorizationDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\[REMOTE_AGENT_INVALID\] this shared task is not authorized on this computer/i.test(message);
}

function isAuthoritativeShareAuthRevocation(error: unknown): boolean {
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

export class RemoteAgentPoller {
  private readonly entries = new Map<string, Entry>();
  private inflight = 0;
  /** 有任务还没被任何在途 poll 覆盖。 */
  private needFresh = false;
  private unreachableSince: number | null = null;
  private congestedSince: number | null = null;
  private attempt = 0;
  private readonly recoveringAuthorization = new WeakSet<PolledRun>();
  private readonly completedForcedReauth = new WeakMap<PolledRun, number>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private rotation = 0;
  private emptyFastStreak = 0;
  /** 下一次 poll 要的最多字节（`maxBytes`），见 POLL_TARGET_TRANSFER_MS。 */
  private pollBytes = REMOTE_AGENT_POLL_MAX_BYTES;
  /** 在途的 poll 各自覆盖哪些任务(判断有没有任务没人在拉)。 */
  private readonly inflightCoverage = new Set<ReadonlySet<string>>();
  private unsubscribeRecovery: (() => void) | null = null;

  constructor(
    readonly invoke: RemoteAgentInvoke,
    private readonly log?: { warn(message: string, meta?: Record<string, unknown>): void },
    private readonly now: () => number = Date.now,
    private readonly isPeerDelivering?: () => boolean,
    private readonly isPeerRestarting?: () => boolean,
    private readonly onPeerRecovered?: (listener: () => void) => () => void,
    private readonly onPollSucceeded?: () => void,
    private readonly onAuthoritativeShareRevoked?: () => void,
  ) {}

  /** 开始拉取一个任务(游标从 0 开始)。 */
  register(run: PolledRun): void {
    if (this.entries.has(run.runId)) return;
    const wasEmpty = this.entries.size === 0;
    this.entries.set(run.runId, { run, cursor: 0 });
    if (wasEmpty && this.onPeerRecovered && !this.unsubscribeRecovery) {
      this.unsubscribeRecovery = this.onPeerRecovered(() => this.wake());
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
    this.congestedSince = null;
    this.attempt = 0;
    this.unsubscribeRecovery?.();
    this.unsubscribeRecovery = null;
  }

  /** 对端重启后重新上线或建链完成：立刻结束当前退避等待并重拉。 */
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
    // 共享拉取循环服务该对端上的全部远程任务：清除触发 register() 的调用方任务动作上下文，
    // 避免 send_to_session 等已过期授权经共享 poll 泄漏到其它会话的事件、反向请求与后台唤醒中。
    void runTaskActionRequest(() => this.pollOnce());
  }

  private snapshot() {
    const all = [...this.entries.values()].map((entry) => {
      let hold = false;
      let walkApproval: RemoteAgentWalkApproval | undefined;
      try {
        hold = entry.run.holdsRemote?.() === true;
        walkApproval = entry.run.walkApproval?.();
      } catch {
        // 判断失败时照常拉取，不报 hold。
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
      // 按整批推进，避免大量空闲任务在下次被拉取前超过 host 的存活期限；没有在途覆盖的任务排在最前。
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
    const wanted = this.snapshot();
    const startedAt = this.now();
    const coverage: ReadonlySet<string> = new Set(wanted.map((item) => item.runId));
    const waitMs = this.inflight >= MAX_INFLIGHT_POLLS ? FRESH_RUN_WAIT_MS : REMOTE_AGENT_READ_WAIT_MS;
    this.inflight += 1;
    this.inflightCoverage.add(coverage);
    let raw: unknown;
    let failure: unknown = null;
    try {
      raw = await this.invoke([{ op: 'poll', runs: wanted, waitMs, maxBytes: this.pollBytes }]);
    } catch (error) {
      failure = error;
      if (isTimeoutError(error)) this.pollBytes = Math.max(REMOTE_AGENT_POLL_MIN_BYTES, Math.floor(this.pollBytes / 2));
    } finally {
      this.inflight -= 1;
      this.inflightCoverage.delete(coverage);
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
        // 另一个在途的 poll 成功了：链路已恢复，不必等退避。
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.unreachableSince = null;
      this.congestedSince = null;
      this.attempt = 0;
      for (const { runId } of wanted) {
        const entry = this.entries.get(runId);
        if (entry) this.completedForcedReauth.delete(entry.run);
      }
      this.onPollSucceeded?.();
      const delivered = this.apply(wanted, result);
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
    this.handleFailure(wanted, failure);
  }

  /**
   * 按这次回包的大小和用时估回程速度，定下一次要多少（POLL_TARGET_TRANSFER_MS 内传得完）。回包太小时不估：
   * 那多半是对方挂起等到的零星事件，用时里大半是等待。
   */
  private measureDelivery(result: RemoteAgentPollResult, elapsedMs: number): void {
    let bytes = 0;
    for (const item of result.runs) if (typeof item.data === 'string') bytes += Buffer.byteLength(item.data, 'base64');
    if (bytes < REMOTE_AGENT_POLL_MIN_BYTES || elapsedMs <= 0) return;
    const target = Math.floor(bytes / elapsedMs * POLL_TARGET_TRANSFER_MS);
    this.pollBytes = Math.min(REMOTE_AGENT_POLL_MAX_BYTES, Math.max(REMOTE_AGENT_POLL_MIN_BYTES, target));
  }

  private ensureAfterReturn(): void {
    // 这个 poll 回来了：没有其它在途的就再发一个；有任务没被仍在途的 poll 覆盖时也发——否则新登记的
    // 任务在覆盖它的那个 poll 带回第一段数据后，要等旧的长等待超时(最长 READ_WAIT_MS)才有人再拉它。
    if (this.inflight === 0 || this.hasUncoveredRun()) this.needFresh = true;
    this.ensure();
  }

  private hasUncoveredRun(): boolean {
    for (const runId of this.entries.keys()) {
      if (!this.isCovered(runId)) return true;
    }
    return false;
  }

  private isCovered(runId: string): boolean {
    for (const coverage of this.inflightCoverage) {
      if (coverage.has(runId)) return true;
    }
    return false;
  }

  /** 处理一次 poll 的结果；返回是否交付了任何新数据或状态变化。 */
  private apply(wanted: ReadonlyArray<{ runId: string; cursor: number }>, result: RemoteAgentPollResult): boolean {
    const requested = new Map(wanted.map((item) => [item.runId, item.cursor]));
    let delivered = false;
    for (const item of result.runs) {
      const entry = this.entries.get(item.runId);
      const requestedCursor = requested.get(item.runId);
      if (!entry || requestedCursor === undefined) continue;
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
        // 数据与游标对不上，或在本机游标之后留了空洞：流已不可信。
        delivered = true;
        this.lose(entry, 'invalid-stream', {
          code: 'REMOTE_AGENT_INVALID',
          message: 'The other computer sent an invalid event stream.',
        });
        continue;
      }
      // 另一个 poll 已经交付过这一段。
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

  private handleFailure(wanted: ReadonlyArray<{ runId: string; cursor: number }>, error: unknown): void {
    if (!wanted.some(({ runId }) => this.entries.has(runId))) {
      this.ensureAfterReturn();
      return;
    }
    // An unconfirmed share list can be the first sign of a temporary outage.
    // Unlike an explicit denial, UNAVAILABLE alone may start the existing read grace.
    // A restarting executor's ACCESS_REVOKED still needs an established outage;
    // never bypass the owner or reset the original deadline.
    // remoteAgentInvoker may prefix a rejection with UNAVAILABLE while preserving
    // the authoritative transport code on the Error, so check both.
    const shareRefusal = (code: unknown) => code === 'ACCESS_REVOKED' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE';
    const code = (error as { code?: unknown })?.code;
    const reportedCode = remoteAgentErrorFrom(error).code;
    const ownerRefused = code === 'REMOTE_DISABLED'
      || /\[REMOTE_AGENT_PROVIDER_NOT_ALLOWED\]/.test(error instanceof Error ? error.message : String(error));
    const shareRefused = shareRefusal(reportedCode) || shareRefusal(code);
    const temporaryShareUnavailable = (reportedCode === 'REMOTE_AGENT_SHARE_UNAVAILABLE' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE')
      && (code === undefined || code === 'IPC_ERROR' || code === 'REMOTE_AGENT_SHARE_UNAVAILABLE');
    // A peer that sent `link-close('shutdown')` can restart fast enough that the
    // first poll hits the new process (which lost its in-memory task grant) before
    // any offline/timeout error occurred. Restrict that ACCESS_REVOKED reauthorization
    // exemption strictly to runs that can actually reinstall a direct-share grant;
    // explicit revocation on a same-account device must terminate immediately instead
    // of spinning for 2 minutes on `unreachableSince`.
    const affected = wanted.filter(({ runId }) => this.entries.has(runId));
    const hasRecoverableShareRun = affected.some(({ runId }) => {
      const run = this.entries.get(runId)?.run;
      if (!run?.recoverAuthorization) return false;
      return run.canRecoverAuthorization ? run.canRecoverAuthorization() : true;
    });
    const peerRestarting = this.isPeerRestarting?.() === true;
    const accessRevoked = (reportedCode === 'ACCESS_REVOKED' || code === 'ACCESS_REVOKED') && !temporaryShareUnavailable;
    const nonRetryableShareRefusal = accessRevoked
      ? (!hasRecoverableShareRun || (this.unreachableSince === null && !peerRestarting))
      : (this.unreachableSince === null && !temporaryShareUnavailable && !peerRestarting);
    if (ownerRefused || (shareRefused ? nonRetryableShareRefusal : !isRetryableLinkError(error))) {
      // 对方拒绝整个 poll(远程控制已关、版本不支持等)：涉及的任务都无法继续。
      const info = remoteAgentErrorFrom(error);
      this.log?.warn('remote agent poller terminating runs after non-retryable poll failure', {
        reason: 'read-failed',
        code: info.code,
        runCount: affected.length,
      });
      for (const { runId } of affected) {
        const entry = this.entries.get(runId);
        if (entry) this.lose(entry, 'read-failed', info);
      }
      this.ensureAfterReturn();
      return;
    }
    const now = this.now();
    this.congestedSince ??= now;
    if (!shareRefused && this.isPeerDelivering?.() === true) {
      this.unreachableSince = now;
    } else {
      this.unreachableSince ??= now;
    }
    if (
      now - this.unreachableSince > REMOTE_AGENT_READ_GIVE_UP_MS
      || now - this.congestedSince > REMOTE_AGENT_CONGESTED_GIVE_UP_MS
    ) {
      const unreachableMs = now - this.unreachableSince;
      const congestedMs = now - this.congestedSince;
      this.unreachableSince = null;
      this.congestedSince = null;
      this.attempt = 0;
      // The outage deadline does not prove the peer is offline. Keep the final
      // timeout/backpressure/breaker cause for both live and persisted errors.
      const info = remoteAgentErrorFrom(error);
      const affected = [...this.entries.values()];
      this.log?.warn('remote agent poller giving up after prolonged outage', {
        reason: 'unreachable',
        code: info.code,
        runCount: affected.length,
        unreachableMs,
        congestedMs,
      });
      for (const entry of affected) {
        this.lose(entry, 'unreachable', info);
      }
      return;
    }
    if (shareRefused) {
      for (const { runId } of wanted) {
        const run = this.entries.get(runId)?.run;
        if (!run?.recoverAuthorization || this.recoveringAuthorization.has(run)) continue;
        const forceReauth = accessRevoked
          && (this.completedForcedReauth.get(run) ?? 0) < MAX_COMPLETED_FORCED_REAUTH_PER_OUTAGE;
        if (accessRevoked && !forceReauth) continue;
        this.recoveringAuthorization.add(run);
        // Do not await authorization: the poll deadline and per-task lease expiry
        // must still fire if O or M never answers. A grant alone is not poll success.
        void Promise.resolve().then(() => {
          if (this.entries.get(runId)?.run === run) {
            return run.recoverAuthorization!(forceReauth ? { force: true } : undefined);
          }
        }).then(() => {
          if (!forceReauth || this.entries.get(runId)?.run !== run) return;
          this.completedForcedReauth.set(run, (this.completedForcedReauth.get(run) ?? 0) + 1);
          this.wake();
        }).catch((authErr: unknown) => {
          const entry = this.entries.get(runId);
          if (!entry || entry.run !== run) return;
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
