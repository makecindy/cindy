import type { Schedule, ScheduleRun, ScheduleClosureFailure, ListFilter } from '../types.js';
import type { TransientPrecheckOutageState } from '../precheck-transient.js';

/** Thrown by persistent stores when an automatic claim's `insertRun` executes after the
 * schedule row no longer holds that `claimedRevision` (e.g. reclaimed by another instance). */
export class ScheduleClaimLostError extends Error {
  readonly scheduleId: string;
  readonly claimedRevision: number;

  constructor(scheduleId: string, claimedRevision: number) {
    super(`Automatic claim lost for schedule ${scheduleId} (claimedRevision=${claimedRevision})`);
    this.name = 'ScheduleClaimLostError';
    this.scheduleId = scheduleId;
    this.claimedRevision = claimedRevision;
  }
}

export interface ScheduleStorage {
  /** Keep a stalled claim's DB work within its per-schedule budget, including
   * requests whose caller timed out before the storage worker acknowledged them. */
  withReplanRequestLimit?<T>(scheduleId: string, limit: number, work: () => Promise<T>): Promise<T>;
  list(filter?: ListFilter): Promise<Schedule[]>;
  listActive(): Promise<Schedule[]>;
  get(id: string): Promise<Schedule | null>;
  insert(schedule: Schedule): Promise<Schedule>;
  /** Numeric lastFinishedAt writes atomically retain the greater completion time.
   * With expected, atomically match the snapshot's timing and scheduling
   * fields (lastFiredAt, nextFireAt, status, recurring, manual, cronExpr,
   * timezone, intervalMs, expireAt, plus scheduleRevision / claimedRevision);
   * return null on mismatch without applying the patch.
   * With mode === 'preserve-claim', persistent stores keep scheduleRevision,
   * claimedRevision, and claimedAt unchanged while an active automatic claim holds
   * the row (status='active', manual=false, nextFireAt=undefined,
   * claimedRevision=scheduleRevision) so mid-run metadata/deadline/recurring edits
   * or concurrent manual runNow do not revoke that claim's completion ownership.
   * With mode === 'preserve-claim-unsettled', behaves like 'preserve-claim' while
   * additionally requiring `NOT EXISTS` an executed terminal run (`'success'`, `'failed'`,
   * `'skipped'`) for `(id, expected.claimedRevision)` so edits settle a just-finished claim
   * instead of preserving an already-completed claim.
   * With mode === 'reclaim-stale-claim', persistent stores additionally require
   * `claimedAt IS expected.claimedAt` and `NOT EXISTS` any `'running'`, `'success'`,
   * `'failed'`, or `'skipped'` run for `(id, expected.claimedRevision)`.
   * With mode === 'reclaim-stale-claim-no-run', persistent stores additionally require
   * `claimedAt IS expected.claimedAt` and `NOT EXISTS` any run row at all for
   * `(id, expected.claimedRevision)` so a concurrent `insertRun` linearizes against reclaim.
   * With mode === 'expire-without-executed-claim', persistent stores atomically verify
   * `NOT EXISTS` an executed terminal run (`'success'`, `'failed'`, `'skipped'`) — and for
   * one-shots (`!(patch.recurring ?? expected.recurring)`), also no `'running'` run — for
   * `(id, expected.claimedRevision)`.
   * With `options.matchDefinition === true`, persistent stores also match all persisted
   * schedule definition columns against `expected` so approval-guarded writes fail
   * atomically if another instance changed metadata (e.g. `prompt`) before commit. */
  update(
    id: string,
    patch: Partial<Schedule>,
    expected?: Schedule,
    mode?:
      | 'replan'
      | 'preserve-claim'
      | 'preserve-claim-unsettled'
      | 'reclaim-stale-claim'
      | 'reclaim-stale-claim-no-run'
      | 'expire-without-executed-claim',
    options?: { matchDefinition?: boolean },
  ): Promise<Schedule | null>;
  delete(id: string): Promise<void>;
  latestClosureFailure?(scheduleId: string, sessionId: string): Promise<ScheduleClosureFailure | undefined>;

  /**
   * 跨进程"认领"一次到点触发(多个 app 实例——如 dev / release 双开——共用同一
   * DB 时的互斥核心)。实现必须是**单条原子 compare-and-swap**:仅当该 schedule
   * 仍为 active 且 nextFireAt 仍等于 expectedNextFireAt(调用方内存里看到的值)
   * 时,把 nextFireAt 置空并返回更新后的行;否则(已被另一实例认领 / 已被改期 /
   * 已暂停删除)不做任何修改并返回 null,调用方据此放弃本次触发。
   * 认领后的 nextFireAt 由引擎在 run 结束时按 recurring 语义重排;进程中途崩溃
   * 留下的空 nextFireAt 由任一实例下次 start() 的归一逻辑重新排期。
   */
  /** Match the definition timestamp too when the launcher validated its execution capabilities. */
  claimDueFire(
    id: string,
    expectedNextFireAt: number,
    expectedUpdatedAt?: number,
    claimedAt?: number,
  ): Promise<Schedule | null>;

  /** Refresh `claimedAt` for still-owned automatic claims (`status='active'`, `manual=false`,
   * `nextFireAt=undefined`, `claimedRevision=scheduleRevision`) so other instances' startup
   * normalization and stale-run sweeps do not revoke an in-flight claim during pre-insertRun
   * or post-updateRun settlement gaps. */
  touchClaimLeases?(
    leases: readonly { scheduleId: string; claimedRevision: number }[],
    heartbeatAt: number,
  ): Promise<void>;

  /** Atomically confirm before invoking `runner.fire()` that this automatic claim still owns
   * the schedule row AND its `'running'` run row for `claimedRevision`, while refreshing
   * `claimedAt = heartbeatAt`. Linearizes pre-dispatch confirmation against concurrent stale-claim
   * reclaim on the same SQLite write lock. Returns `true` iff the conditional write matched. */
  confirmClaimDispatch?(
    scheduleId: string,
    runId: string,
    claimedRevision: number,
    heartbeatAt: number,
  ): Promise<boolean>;

  /** Persist a run row. When `run.claimedRevision !== undefined` (automatic claim),
   * persistent stores atomically verify that the schedule row still holds that exact
   * active automatic claim (`status='active'`, `manual=false`, `nextFireAt=undefined`,
   * `claimedRevision=scheduleRevision=run.claimedRevision`) and throw
   * `ScheduleClaimLostError` without inserting if ownership was already revoked. */
  insertRun(run: ScheduleRun): Promise<ScheduleRun>;
  updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null>;
  listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]>;
  /** Return the run row created for a specific automatic claim revision, if any.
   * Manual runNow / webhook / watch runs have no claimedRevision and are excluded. */
  findRunByClaimRevision?(scheduleId: string, claimedRevision: number): Promise<ScheduleRun | null>;
  /** Atomically claim one interrupted agent run whose last turn still belongs
   * to it. Hosts must exclude paused/deleted schedules, taken-over sessions and
   * sessions owned by another running attempt. Optional for stores without session history. */
  claimInterruptedRun?(sessionId: string, heartbeatAt: number): Promise<ScheduleRun | null>;
  /** Returns the deleted run for callers that want to know its scheduleId, or null if not found. */
  deleteRun(id: string, options?: { excludeBotSchedules?: boolean }): Promise<ScheduleRun | null>;

  /**
   * 僵尸 run 清理：把**心跳已过期**的 'running' run 改写为 'interrupted'。
   * 触发场景：app 在 run 跑到一半时被关闭/崩溃，进程被杀但 DB 行未走完
   * fireOne 的 finally 分支，残留 status='running'。Scheduler.start() 与
   * 运行期周期清扫都调本方法。
   *
   * 多实例共库安全约束（实现必须遵守）：
   *   - 只回收 `COALESCE(heartbeatAt, firedAt) < staleBefore` 的行——心跳仍新鲜
   *     说明另一个活实例正在执行，绝不能标 interrupted（会在对方 UI 里制造
   *     假失败红点 + errorMsg 残留）。
   *   - `excludeRunIds`（本进程 in-flight 的 runId）无条件跳过，作为"自己绝不
   *     清自己"的兜底——即使本进程心跳续期因挂起/卡顿而停摆。
   *   - `legacyStaleBefore` 控制 heartbeatAt 为 NULL 的行（老版本实例写入，它
   *     活着也永远不会续心跳）的独立过期窗口：设了 → NULL 行仅在
   *     `firedAt < legacyStaleBefore` 时回收（运行期清扫用远大于心跳窗口的阈值，
   *     避免把跨版本双开时对方正在跑的 run 误判成僵尸，同时保证真僵尸有界回收，
   *     不会永久卡死 busy probe——见 RUN_LEGACY_STALE_MS）；不设 → NULL 行按
   *     firedAt 与 `staleBefore` 兜底判定（启动清理，与老版本"启动收尸"对齐）。
   *   - 改写必须在 UPDATE 的 WHERE 里重查 status='running' + 过期条件（不能只凭
   *     先前 SELECT 的快照），避免与 owner 实例的正常收口写入竞态时把已完成的
   *     run 改回 interrupted。
   * 返回受影响 run 所属的 scheduleId 列表（已去重），调用方据此广播事件刷 UI。
   */
  markRunningAsInterrupted(
    staleBefore: number,
    excludeRunIds?: readonly string[],
    opts?: { legacyStaleBefore?: number },
  ): Promise<string[]>;

  /**
   * 为本进程 in-flight 的 run 续心跳（幂等，只动仍是 'running' 的行）。
   * 执行实例周期性调用；见 ScheduleRun.heartbeatAt。
   */
  touchRunHeartbeats(runIds: readonly string[], heartbeatAt: number): Promise<void>;

  /**
   * 是否存在 status='running' 的 run 行；传 scheduleId 则只查该 schedule 名下。
   * 清扫善后的"是否仍有活 run"不变量必须用本方法（无上限、按状态过滤），
   * 不能用 listRuns 的历史展示查询——它带条数上限，活跃 claim run 被更新的
   * runNow/终态行挤出窗口时会漏判（codex review P2）。
   */
  hasRunningRuns(scheduleId?: string): Promise<boolean>;
  /** A claimed run whose owner still refreshes its heartbeat blocks startup re-planning. */
  hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean>;
  /** A running owner or an interrupted run with persisted accepted input
   * consumes a Once trigger. An interrupted pre-accept attempt does not.
   * Query without a history-display row limit; later user input must not
   * make an already accepted prompt eligible for automatic replay. */
  hasUnfinishedRuns(scheduleId: string): Promise<boolean>;
  /**
   * Inspect unrecovered transient precheck failures for this schedule (excluding `excludeRunId`)
   * so short-lived rate-limit / network check failures stay quiet until they persist past 24 hours.
   */
  getTransientPrecheckOutageState?(
    scheduleId: string,
    excludeRunId: string,
  ): Promise<TransientPrecheckOutageState>;
}
