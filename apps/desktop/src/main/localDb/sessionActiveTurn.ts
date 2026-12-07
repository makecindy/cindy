/**
 * interrupted-turn-resume — 会话级「疑似中断」检测(简化版)。
 *
 * 需求:app 退出(崩溃 / ⌘Q)时在飞的任务,重启后在会话里给出「继续任务 / 忽略」
 * 提示,不再靠用户口头输入"继续"。
 *
 * 设计(2026-07-06 产品决策的简化重构,替代早期的多进程标记所有权协议):
 *  - sessions 上两个 **append-only 覆盖写**的时间戳,没有"清除"操作:
 *      · active_turn_started_at —— turn 启动(status:isRunning=true)时写 now;
 *      · last_turn_ended_at     —— turn 正常收尾(done / terminal error / close /
 *        stop / reconcile)或用户确认「继续 / 忽略」旧中断时写 now。
 *  - 「疑似中断」= 纯读判定:startedAt > endedAt(且 > cleared_at,且会话空闲)。
 *    崩溃 / 强杀没有机会写 ended;⌘Q 由退出编排的 freeze 挡住 shutdown close
 *    触发的 ended 写 —— 两者重启后都满足 startedAt > endedAt。
 *  - **不往消息流插任何行**:提示是纯 UI 态(renderer 打开会话时读 session 行
 *    判定,InterruptedTurnBanner 展示);「忽略」立即写 ended，「继续」在 vendor
 *    dispatch 成功后用 dispatch 前冻结的时间戳写 ended。旧版本
 *    插入的 reason='app-exit-interrupted' 历史行仍由 renderer 按尾部错误行优雅
 *    展示。「继续」先把续跑项插到队首，真正 dispatch 后才确认旧中断；续跑
 *    turn 启动会写新的 startedAt，因此再次中断仍能被识别。
 *
 * 为什么这样够了(与早期协议版的取舍):
 *  - 没有 clear 操作 → 不存在清标与 mark / sweep / error 持久化的并发交错,
 *    CAS / 所有权 / defer / 扫尾 / peer 探测整族问题不存在;
 *  - 没有中断消息行 → 不存在 createdAt 锚定 / 外部导入重排 / 双卡问题;
 *  - dev/release 双开共库降级为**尽力而为**:两实例写同一行时间戳可能互踩,
 *    最坏多一张或少一张"继续?"提示(点继续时模型自查 transcript 后会说明
 *    实际进度,无副作用)。双开是开发者场景,不为它引入跨进程协议。
 *
 * 写序:started / ended 都是 fire-and-forget 异步写,per-session 一条极简
 * promise 链保证落库顺序(极短 turn 的 ended 不会先于 started 落库,否则会
 * 留下 startedAt > endedAt 的假中断)。普通写为 UPDATE；桌面静默续跑读旧值后
 * 条件推进 started，未派发时才按所写的值撤销。
 *
 * ended 落库后广播(2026-07-07 假阳性修复):renderer 的 session 快照(serverSession /
 * sessions 列表缓存)可能是在 turn 飞行中或「done → ended 落库」的空窗里取的,天然
 * 呈 startedAt > endedAt;此前只有用户点「忽略」的 ack 路径会广播 lastTurnEndedAt
 * patch,正常收尾是静默写 —— 快照永不纠正,导致任务正常结束后切回会话仍弹「应用
 * 退出中断」。结束时间落库后由注入的回调发出 sessions:patched，使用同一行的
 * 开始和结束时间校正缓存中的中断状态与旧自动化告警。轮次开始时无需单独推送，
 * 真正的中断检测在重启后的全量读取中完成。
 *
 * 写入范围:本机与 SSH remote(session.remoteHostId 非空)会话都写 —— 后者
 * session 行在本地 DB、事件流走本进程,只是 agent 跑在远端;device-link 被控
 * 会话不进本进程 maker-core,天然不经过。
 *
 * 写入频率:每个 turn 起止各一次 UPDATE,不在事件热路径,对 maker-core 四指标
 * 无影响(规则 10)。默认写入吞错落日志,不阻塞桌面 turn 主流程。Host 的显式
 * durable 启动入口把本次失败返回调用方,用于在 provider 启动前确认落盘。
 */

import type { AgentEvent } from '@cindy/maker-core';
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';

import type { DbClient } from './client/DbClient.js';
import { getDbClient, onCurrentDbClientInstalled } from './client/current';
import { listCindyMakePendingFailureSessionIds } from './cindyMakeAttention';
import { undismissedSidebarError } from './sessionTerminal.js';
import {
  getSessionInterruptionBootAt,
  setSessionInterruptionBootAtForTests,
} from './sessionInterruptionBoot';
import { botProfiles, botSessionLinks, messages, sessions } from './schema';
import { createLogger } from '../logger';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { boundedSummary } from '../maker-ipc/recoveryCoordinator.js';

const log = createLogger('session-active-turn');

/**
 * 退出冻结:app 退出编排(quit chain)一启动就置 true,此后新发起的时间戳写
 * 全部 no-op。语义:⌘Q / SIGTERM 时 shutdown-maker 会批量 close 所有 session,
 * 若不冻结,close 触发的 ended 写会把"退出时还在飞的 turn"伪装成正常收尾,
 * 重启后就没有中断提示了。冻结只在入队时刻判定,freeze 前已入队的写照常落盘。
 */
let _quitFrozen = false;

/** app 退出编排 sync 阶段调用(bootstrap-electron onQuit),此后时间戳只读。 */
export function freezeSessionActiveTurnMarkers(): void {
  _quitFrozen = true;
}

/**
 * 数据 owner 边界(切账号 / 登出)的**有作用域** ended 写抑制 —— 与 _quitFrozen
 * 同一语义:边界 teardown 的 maker.shutdown 会批量 close 所有本地会话,close
 * teardown 触发的 ended 写会把"边界时还在飞的 turn"伪装成正常收尾,被切换打断
 * 的任务既无中断横幅也无红点,呈现为"卡住且无报错"(2026-08-11 实报:凭证跨区
 * 误判触发账号切换,busy Codex 会话被静默孤儿化)。与 quit freeze 的差别只有一个:
 * 边界后进程继续服务新 owner,必须可释放。计数器支持重入;返回的释放函数幂等。
 *
 * 残余竞态说明:close 触发的 ended 写来自 session status listener 的 async handler,
 * 不被 maker.shutdown 的 await 覆盖,理论上可能晚于释放时刻。调用方靠「持有到
 * teardown 尾部(DB dispose 之后)」把窗口压到极小;真漏网的迟到写会撞上已
 * dispose 的 DbClient,由写链吞错落日志,不会污染时间戳。
 */
let _endedWriteSuppressions = 0;

export function beginSessionTurnEndedSuppression(): () => void {
  _endedWriteSuppressions += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _endedWriteSuppressions -= 1;
  };
}

/** ended 写抑制判定:quit freeze 或任一在持有的 owner 边界抑制。 */
export function isEndedWriteSuppressed(): boolean {
  return _quitFrozen || _endedWriteSuppressions > 0;
}

/**
 * ended 落库后的通知回调(见文件头「ended 落库后广播」)。由 localDb/ipc/sessions.ts
 * 在 registerSessionIpc 时注入 broadcastSessionPatched —— 本模块不直接 import 它,
 * 因为 ipc/sessions.ts 已 import 本模块(ack 路径),反向依赖会成环;注入也让单测
 * 无需 mock electron。回调异常吞掉,绝不影响写链。
 */
const turnTimingFields = {
  activeTurnStartedAt: sessions.activeTurnStartedAt,
  lastTurnEndedAt: sessions.lastTurnEndedAt,
};
type PersistedTurnTiming = { activeTurnStartedAt: number | null; lastTurnEndedAt: number | null };
type TurnEndedListener = (sessionId: string, patch: PersistedTurnTiming & { lastTurnEndedAt: number }, context: unknown) => void;

let _onTurnEndedPersisted: TurnEndedListener | null = null;
let _captureTurnEndedPersistedContext: (() => unknown) | null = null;

/** 注入 ended 落库后的广播回调(传 null 清除;测试与 registerSessionIpc 用)。 */
export function setOnSessionTurnEndedPersisted(
  fn: TurnEndedListener | null,
  captureContext: (() => unknown) | null = null,
): void {
  _onTurnEndedPersisted = fn;
  _captureTurnEndedPersistedContext = fn ? captureContext : null;
}

function captureTurnEndedPersistedContext(): unknown {
  try {
    return _captureTurnEndedPersistedContext?.();
  } catch (err) {
    log.warn('capture turn-ended notify context failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

function notifyTurnEndedPersisted(sessionId: string, row: PersistedTurnTiming | undefined, context: unknown): void {
  if (!_onTurnEndedPersisted || row?.lastTurnEndedAt == null) return;
  try {
    _onTurnEndedPersisted(sessionId, {
      activeTurnStartedAt: row.activeTurnStartedAt,
      lastTurnEndedAt: row.lastTurnEndedAt,
    }, context);
  } catch (notifyErr) {
    log.warn('onTurnEndedPersisted notify failed', {
      sessionId,
      error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
    });
  }
}

/** 按任务串行化起止标记和静默续跑的条件撤销。 */
const _writeChains = new Map<string, Promise<void>>();
// Captured synchronously at the running edge, before either durable queue can
// stall. Notification delivery uses this turn boundary when its DB preview is
// unavailable; a later turn must never inherit the previous turn's dedupe key.
interface NotificationTurn {
  startedAt: number;
  sequence: number;
  endedAt?: number;
}

interface SilentContinuationMarker {
  instanceId: string;
  generation: number;
  getOwnerDb(): DbClient | null;
  writtenDb: DbClient;
  startedAt: number;
  previousStartedAt: number | null;
  logicalStartedAt: number | null;
  logicalEndedAt: number | null;
  product: NotificationTurn | undefined;
  endedAt?: number;
  hideProjection?: boolean;
  locallySettled?: boolean;
  previous?: SilentContinuationMarker;
  stopRollbackRetry?: () => void;
}
const continuationMarkers = new Map<string, SilentContinuationMarker>();
type MarkerTerminal = Pick<AgentEvent, 'sessionInstanceId' | 'sessionTurnGeneration' | 'turnScope'>;

function retireContinuationMarker(sessionId: string): void {
  continuationMarkers.get(sessionId)?.stopRollbackRetry?.();
  continuationMarkers.delete(sessionId);
}

const _notificationTurns = new Map<string, NotificationTurn>();
let _notificationTurnSequence = 0;

export function getSessionNotificationTurnSignal(sessionId: string): { id: string; fallbackEventId: string; ended: boolean } | undefined {
  const turn = _notificationTurns.get(sessionId);
  if (!turn) return undefined;
  return {
    id: `signal:${turn.sequence}`,
    ended: turn.endedAt !== undefined,
    // The mobile deduper can reconcile an anonymous scheduler completion by
    // terminal time even while SQLite is unavailable.
    fallbackEventId: `turn:${turn.startedAt}:${turn.endedAt ?? turn.startedAt}:signal-${turn.sequence}`,
  };
}

/** Capture the first real completion before a persistence barrier can delay it. */
function captureSessionTurnEnd(sessionId: string, endedAt: number): number {
  const turn = _notificationTurns.get(sessionId);
  // A delayed previous-turn completion must not freeze the new turn's clock.
  if (!turn || endedAt < turn.startedAt) return endedAt;
  turn.endedAt ??= endedAt;
  return turn.endedAt;
}

/** Wait for the turn-marker writes already queued for this session. */
export function drainSessionActiveTurnWrites(sessionId: string): Promise<void> {
  return _writeChains.get(sessionId) ?? Promise.resolve();
}

/** Serialize writes; default callers swallow failures, durable callers receive their own rejection. */
function chainWrite(sessionId: string, op: () => Promise<void>, propagateFailure = false): Promise<void> {
  // Turn start / end / silent continuation mutations change activeTurnStartedAt /
  // lastTurnEndedAt / turnElapsedMs returned by sessions:get. Fence both at queue
  // admission and around the actual DB write so post-write reads never join pre-write flights.
  invalidateSessionGetFlight(sessionId);
  const prev = _writeChains.get(sessionId) ?? Promise.resolve();
  const pending = prev.then(async () => {
    invalidateSessionGetFlight(sessionId);
    try {
      await op();
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  });
  const next = pending.catch(() => undefined);
  _writeChains.set(sessionId, next);
  return propagateFailure ? pending : next;
}

/** Freeze the writer at admission, before a queue/barrier can outlive its owner. */
function captureMarkerDb() {
  try { return getDbClient().drizzle; }
  catch { return null; }
}

/** turn 启动:写 active_turn_started_at = now。fire-and-forget,失败只落日志。 */
export function markSessionTurnStarted(sessionId: string): void {
  void queueSessionTurnStarted(sessionId, false);
}

/** Host requires durable evidence before starting a provider; Desktop remains best effort. */
export function markSessionTurnStartedDurable(sessionId: string, assertAdmission?: () => void): Promise<void> {
  return queueSessionTurnStarted(sessionId, true, assertAdmission);
}

function queueSessionTurnStarted(sessionId: string, durable: boolean, assertAdmission?: () => void): Promise<void> {
  if (_quitFrozen) return durable ? Promise.reject(new Error('Turn markers are frozen')) : Promise.resolve();
  const startedAt = Date.now();
  const db = captureMarkerDb();
  retireContinuationMarker(sessionId);
  _notificationTurns.set(sessionId, { startedAt, sequence: ++_notificationTurnSequence });
  return chainWrite(sessionId, async () => {
    try {
      if (!db) {
        if (durable) throw new Error('DbClient not ready');
        return;
      }
      const update = db.update(sessions)
        .set({ activeTurnStartedAt: startedAt })
        .where(eq(sessions.id, sessionId));
      if (assertAdmission) {
        assertAdmission();
        update.run();
      } else {
        await update;
      }
    } catch (err) {
      log.warn('markSessionTurnStarted failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (durable) throw err;
    }
  }, durable);
}

/**
 * Record a new durable segment without allocating a product notification turn.
 * Only an UPDATE that actually lands yields a receipt for conditional undo.
 */
export async function markSessionSilentContinuationStarted(
  sessionId: string,
  instanceId: string,
  generation: number,
  getOwnerDb: () => DbClient | null,
  isCurrent: () => boolean,
  warn: (error: unknown) => void,
): Promise<(() => void) | undefined> {
  if (isEndedWriteSuppressed()) return;
  const startedAt = Date.now();
  const product = _notificationTurns.get(sessionId);
  let marker: SilentContinuationMarker | undefined;
  await chainWrite(sessionId, async () => {
    try {
      const db = getOwnerDb();
      if (!db || !isCurrent() || _notificationTurns.get(sessionId) !== product) return;
      const [prior] = await db.drizzle.select({
        start: sessions.activeTurnStartedAt, end: sessions.lastTurnEndedAt,
      }).from(sessions).where(eq(sessions.id, sessionId));
      const current = getOwnerDb();
      if (!current || !isCurrent() || _notificationTurns.get(sessionId) !== product) return;
      if (!prior) {
        warn('marker row not available');
        return;
      }
      const result = await current.drizzle.update(sessions)
        .set({ activeTurnStartedAt: startedAt })
        .where(and(
          eq(sessions.id, sessionId),
          sql`${sessions.activeTurnStartedAt} IS ${prior.start}`,
          sql`${sessions.lastTurnEndedAt} IS ${prior.end}`,
          lt(sql`COALESCE(${sessions.activeTurnStartedAt}, 0)`, startedAt),
          lt(sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`, startedAt),
        )).run();
      if (result.changes !== 1) {
        warn('marker row did not advance');
        return;
      }
      const activeDb = getOwnerDb();
      if (!activeDb || _notificationTurns.get(sessionId) !== product) return;
      const previous = continuationMarkers.get(sessionId);
      const sameProduct = previous?.instanceId === instanceId && previous.product === product
        && previous.startedAt === prior.start && previous.getOwnerDb() === activeDb;
      const logicalEndedAt = (prior.end ?? 0) >= (prior.start ?? 0) ? prior.end : product?.endedAt ?? prior.end;
      marker = {
        instanceId, generation, getOwnerDb, writtenDb: current, startedAt, previousStartedAt: prior.start, product,
        logicalStartedAt: sameProduct ? previous.logicalStartedAt : prior.start,
        logicalEndedAt: sameProduct ? previous.logicalEndedAt : logicalEndedAt,
        hideProjection: !isCurrent(),
        previous: sameProduct && previous.endedAt !== undefined && !previous.hideProjection ? previous : undefined,
      };
      retireContinuationMarker(sessionId);
      continuationMarkers.set(sessionId, marker);
    } catch (error) {
      warn(error);
    }
  });

  const written = marker;
  if (!written) return;
  const restore = () => {
    void chainWrite(sessionId, async () => {
      if (continuationMarkers.get(sessionId) !== written || written.endedAt !== undefined) return;
      const db = written.getOwnerDb();
      if (!db) return; // The receipt remains eligible when this account's connection returns.
      try {
        const result = await db.drizzle.update(sessions)
          .set({ activeTurnStartedAt: written.previousStartedAt })
          .where(and(eq(sessions.id, sessionId), eq(sessions.activeTurnStartedAt, written.startedAt))).run();
        if (continuationMarkers.get(sessionId) !== written) return;
        retireContinuationMarker(sessionId);
        if (result.changes === 1 && written.previous) {
          written.previous.locallySettled = true;
          continuationMarkers.set(sessionId, written.previous);
        }
      } catch (error) {
        log.warn('silent continuation marker restore failed', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };
  return () => {
    if (continuationMarkers.get(sessionId) !== written || written.endedAt !== undefined) return;
    written.stopRollbackRetry ??= onCurrentDbClientInstalled(restore);
    restore();
  };
}

export function noteSilentContinuationSettled(sessionId: string, instanceId: string, generation: number): void {
  const marker = continuationMarkers.get(sessionId);
  if (marker?.instanceId === instanceId && marker.generation === generation) marker.locallySettled = true;
}

export function forgetSilentContinuationProjection(sessionId: string, instanceId: string): void {
  const marker = continuationMarkers.get(sessionId);
  if (marker?.instanceId !== instanceId) return;
  if (marker.endedAt !== undefined) {
    retireContinuationMarker(sessionId);
  } else {
    // Keep the rollback receipt if the failed Session closes before reporting its result.
    marker.hideProjection = true;
    marker.previous = undefined;
  }
}

export function clearSilentContinuationMarkers(): void {
  for (const marker of continuationMarkers.values()) marker.stopRollbackRetry?.();
  continuationMarkers.clear();
}

export function getSilentContinuationTiming(
  sessionId: string, persistedStart: number | null, client: DbClient,
): { startedAt: number | null; endedAt: number | null; settledEndAt?: number | null } | undefined {
  const marker = continuationMarkers.get(sessionId);
  if (marker && !marker.hideProjection && marker.startedAt === persistedStart &&
    marker.getOwnerDb() === client && _notificationTurns.get(sessionId) === marker.product) {
    const endedAt = marker.logicalEndedAt ?? marker.product?.endedAt ?? null;
    return { startedAt: marker.logicalStartedAt, endedAt, ...(marker.locallySettled && { settledEndAt: endedAt }) };
  }
}

/** Only the exact Session terminal may complete the extra recovery segment. */
function endSilentContinuation(
  sessionId: string, event: MarkerTerminal | undefined, observedAt: number,
  barrier: Promise<unknown>, notifyContext: unknown,
): boolean {
  const marker = continuationMarkers.get(sessionId);
  if (!marker || !event || event.turnScope === 'background' || marker.instanceId !== event.sessionInstanceId ||
    marker.generation !== event.sessionTurnGeneration) return false;
  const admittedDb = marker.getOwnerDb() ?? marker.writtenDb;
  if (marker.endedAt !== undefined) return true;
  const endedAt = Math.max(observedAt, marker.startedAt);
  marker.endedAt = endedAt;
  marker.previous = undefined;
  marker.stopRollbackRetry?.();
  // Advertise this write immediately to the existing notification drain. Only
  // the marked segment waits inside the chain; ordinary terminals retain their order.
  void chainWrite(sessionId, async () => {
    await barrier.catch(() => undefined);
    // A genuine end admitted before teardown may finish on its original file,
    // like an ordinary end. A replacement connection is usable only for the same account.
    const db = marker.getOwnerDb() ?? admittedDb;
    if (_notificationTurns.get(sessionId) !== marker.product) return;
    try {
      const [row] = await db.drizzle.update(sessions)
        .set({ lastTurnEndedAt: sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(and(
          eq(sessions.id, sessionId),
          eq(sessions.activeTurnStartedAt, marker.startedAt),
          lt(sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`, marker.startedAt),
        )).returning(turnTimingFields);
      if (marker.getOwnerDb()) notifyTurnEndedPersisted(sessionId, row, notifyContext);
    } catch (error) {
      log.warn('silent continuation marker end failed', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return true;
}

/**
 * turn 正常收尾 / 用户确认继续或忽略中断提示:写 last_turn_ended_at。幂等,
 * fire-and-forget。frozen 后 no-op(见 _quitFrozen)。
 *
 * endedAtOverride:调用方需要把写入延后(如等 error 行 durable 后再写,见
 * register.ts terminal error 路径)时,先在逻辑收尾时刻定格时间戳再延后调用 ——
 * 若延后期间用户已启动新 turn,新 started 定格晚于本值,不会被本次写伪装成
 * 已结束。不传时取 now;未来值 clamp 到 now(跨设备 ack 的时钟偏移防御)。
 *
 * 写入用 MAX 守卫(单语句原子,非读改写):延后的写可能晚于后续 turn 的正常
 * 收尾写入队,盲写会把更新的 ended 回退成旧定格值,让"已正常完成的后续 turn"
 * 在重启后误判为中断。只允许时间戳前进。已完成的当前轮次保留首次结束时刻，
 * 后续重复终态或空闲关闭不会把空闲时间计入本轮耗时；显式确认仍走 MAX 语义。
 */
export function markSessionTurnEnded(sessionId: string, endedAtOverride?: number, event?: MarkerTerminal): void {
  if (isEndedWriteSuppressed()) return;
  const notifyContext = captureTurnEndedPersistedContext();
  const observedAt = Math.min(endedAtOverride ?? Date.now(), Date.now());
  const endedAt = captureSessionTurnEnd(sessionId, observedAt);
  if (event && endSilentContinuation(sessionId, event, observedAt, Promise.resolve(), notifyContext)) return;
  enqueueEndedWrite(
    sessionId,
    endedAt,
    notifyContext,
    undefined,
    true,
  );
}

/** The Host's Goal receipt requires a committed marker under the same turn's lease. */
export function markGoalTurnEndedDurable(
  sessionId: string, endedAt: number, assertAdmission: () => void,
): Promise<void> {
  assertAdmission();
  if (isEndedWriteSuppressed()) throw new Error('Turn markers are frozen');
  return enqueueEndedWrite(
    sessionId, captureSessionTurnEnd(sessionId, endedAt), captureTurnEndedPersistedContext(),
    captureMarkerDb(), true, assertAdmission,
  );
}

/**
 * barrier 版收尾打标(register.ts 的 markTurnEndedAfterPersistDrain 用):
 * **freeze 判定与时间戳定格都在调用时刻**,barrier(persist queue 排空)完成后
 * 直接入链写、不再看 freeze —— 调用时未冻结 = turn 真实逻辑收尾,即使 barrier
 * 等待期间 ⌘Q 置了 freeze,该写也必须落盘,否则已完成的 turn 会因 ended 缺失在
 * 重启后误报"应用退出中断"(假阳性)。shutdown close 触发的收尾事件到达时
 * freeze 已置位,在调用时刻即被挡,不会经 barrier 漏进来 —— 与文件头「冻结只在
 * 入队时刻判定」的语义一致(barrier 版的"入队时刻"= 本函数调用时刻)。
 */
export function markSessionTurnEndedAfterBarrier(
  sessionId: string, barrier: Promise<unknown>, event?: MarkerTerminal,
): void {
  if (isEndedWriteSuppressed()) return;
  const observedAt = Date.now();
  const endedAt = captureSessionTurnEnd(sessionId, observedAt);
  const notifyContext = captureTurnEndedPersistedContext();
  if (endSilentContinuation(sessionId, event, observedAt, barrier, notifyContext)) return;
  const db = captureMarkerDb();
  void barrier.then(
    () => enqueueEndedWrite(sessionId, endedAt, notifyContext, db, true),
    () => enqueueEndedWrite(sessionId, endedAt, notifyContext, db, true),
  );
}

/**
 * 用户显式确认「继续 / 忽略」中断提示的 awaited 版收尾打标:与
 * markSessionTurnEnded 同一落库路径(链 + MAX 守卫),但**等本次 UPDATE
 * 真正落库(含排在前面的链上写)后
 * 才 resolve** —— 调用入口需要在返回 / 广播 sessions:patched 之前确认持久化,
 * 否则用户确认后立刻退出,写还在内存链上,重启后同一提示复现(review P2)。
 * 写失败吞错落日志照旧(本地 SQLite UPDATE 失败极罕见,不为它扩 UI 错误面),
 * 但 resolve 时"写已尝试完成"的时序保证成立。
 */
export async function ackSessionTurnEndedDurable(
  sessionId: string,
  endedAtOverride?: number,
): Promise<number> {
  const endedAt = Math.min(endedAtOverride ?? Date.now(), Date.now());
  const notifyContext = captureTurnEndedPersistedContext();
  if (!_quitFrozen) await enqueueEndedWrite(sessionId, endedAt, notifyContext);
  return endedAt;
}

/**
 * 批量处置专用的**条件** ended 写:只在 active_turn_started_at 仍等于捕获值时落库,
 * 并返回是否真的写进去了。
 *
 * 为什么需要它(PR #879 review P1):批量处置先用 listInterruptedPendingSessionIds
 * 取快照,再逐个 ack。快照之后、轮到某会话之前,自动化可能已经启动了新 turn(写了新的
 * activeTurnStartedAt)。此时盲写 ended 会把**刚启动的活跃 turn** 记成已收尾 ——
 * 它真被中断时下次启动就检测不到了。bootAt 守卫只保证「查询时刻」正确,盖不住这段
 * TOCTOU 窗口,所以把捕获的 startedAt 带进 WHERE 做 CAS。
 *
 * 仍走 per-session 写链(保序)与 MAX 守卫(ended 只前进),语义与普通 ended 写一致。
 */
export async function ackSessionTurnEndedIfUnchanged(
  sessionId: string,
  expectedStartedAt: number,
): Promise<boolean> {
  if (_quitFrozen) return false;
  const endedAt = Date.now();
  const notifyContext = captureTurnEndedPersistedContext();
  const db = captureMarkerDb();
  let landed = false;
  await chainWrite(sessionId, async () => {
    try {
      if (!db) return;
      await db
        .update(sessions)
        .set({ lastTurnEndedAt: sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(and(eq(sessions.id, sessionId), eq(sessions.activeTurnStartedAt, expectedStartedAt)));
      // 读回校验:CAS 未命中(新 turn 已启动)或写失败都算未处置,调用方据此回报 failed。
      const [row] = await db
        .select(turnTimingFields)
        .from(sessions)
        .where(eq(sessions.id, sessionId));
      landed =
        row?.activeTurnStartedAt === expectedStartedAt &&
        row.lastTurnEndedAt != null &&
        row.lastTurnEndedAt >= expectedStartedAt;
      if (landed) notifyTurnEndedPersisted(sessionId, row, notifyContext);
    } catch (err) {
      log.warn('ackSessionTurnEndedIfUnchanged failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  return landed;
}

/** Normal terminal duplicates preserve the first completion; explicit acknowledgements retain MAX semantics. */
function enqueueEndedWrite(
  sessionId: string, endedAt: number, notifyContext: unknown, db = captureMarkerDb(),
  preserveCompleted = false, assertAdmission?: () => void,
): Promise<void> {
  return chainWrite(sessionId, async () => {
    try {
      if (!db) {
        if (assertAdmission) throw new Error('DbClient not ready');
        return;
      }
      const update = db
        .update(sessions)
        .set({ lastTurnEndedAt: preserveCompleted
          ? sql`CASE WHEN ${sessions.activeTurnStartedAt} IS NOT NULL
              AND ${sessions.lastTurnEndedAt} >= ${sessions.activeTurnStartedAt}
            THEN ${sessions.lastTurnEndedAt}
            ELSE MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt}) END`
          : sql`MAX(COALESCE(${sessions.lastTurnEndedAt}, 0), ${endedAt})` })
        .where(eq(sessions.id, sessionId));
      if (assertAdmission) {
        assertAdmission();
        if (update.run().changes !== 1) throw new Error('Goal turn marker is missing');
      } else {
        await update;
      }
      if (_onTurnEndedPersisted) {
        // 读取同一快照中的两个时间戳。MAX 可能保留更新的结束时间，
        // 侧栏也需要实际的开始时间来判断缓存里的旧自动化失败是否已恢复。
        const [row] = await db
          .select(turnTimingFields)
          .from(sessions)
          .where(eq(sessions.id, sessionId));
        notifyTurnEndedPersisted(sessionId, row, notifyContext);
      }
    } catch (err) {
      log.warn('markSessionTurnEnded failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (assertAdmission) throw err;
    }
  }, Boolean(assertAdmission));
}

/**
 * 本进程启动时刻(模块加载即定格)。「中断」的完整定义需要它:
 * startedAt > endedAt 只说明「有个 turn 没收尾」,**正在跑的 turn 同样满足**;
 * 真正的中断还要求这个 turn **开始于本进程启动之前** —— 那才只能是上一个进程留下的。
 *
 * 早先这条约束只写在注释里(「只在启动首拉时消费」),于是任何运行时调用都会把
 * 正在跑的会话误判为中断:红点侧会给运行中的会话亮红点,批量处置侧更糟 —— 会对
 * 活跃 turn 写 lastTurnEndedAt,把它伪装成已收尾,导致这个 turn 真被中断时下次启动
 * 检测不到(PR #879 review P1,两个 reviewer 独立指出)。现在把边界下沉进查询本身,
 * 调用时机不再影响正确性。
 */
/** 测试专用:定格「本进程启动时刻」,让中断判定不依赖真实时钟。 */
export function _setBootAtMsForTests(ms: number): void {
  setSessionInterruptionBootAtForTests(ms);
}

/**
 * 「疑似中断」的 active 会话 id:turn 开始于本进程启动之前、至今未收尾,且未被
 * /clear 越过,来源在桌面可见白名单内。继续 / 忽略都会写 ended,自然不再命中。
 *
 * 这是红点派生的两条腿之一(另一条是 listErrorTailPendingSessionIds)。红点侧只在
 * 启动首拉消费它(见下方两条腿消费周期的说明);但 startedAt < bootAt 的守卫让它
 * 在任何时刻调用都不会把运行中的会话算进来,批量处置因此也可以安全复用。
 */
export interface InterruptedBotTaskLink {
  botId: string;
  role: string;
  profileStatus: string;
}

export async function listInterruptedPendingRows(
  options: { includeBotTasks?: boolean; sessionId?: string } = {},
): Promise<{ sessionId: string; startedAt: number; botTask?: InterruptedBotTaskLink }[]> {
  const db = getDbClient().drizzle;
  // 只统计桌面 sidebar 可见来源(含 feishu/slack 等 IM 渠道)——
  // 不可见来源的红点无处展示也无法清除。
  const listedSource = inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES);
  // 伙伴任务只给启动弹窗用(includeBotTasks):范围只收有页面 / 列在普通任务列表的角色
  // (主对话、委派、例行、渠道);group 与私聊话题专线是隐藏专线,history 只读。能不能
  // 真正继续(伙伴启用、未降级)不在这里重写判据,由调用方用发送路径同一套守卫判定。
  const visibleBotRole = inArray(botSessionLinks.role, [
    'canonical',
    'delegation',
    'routine',
    'channel',
  ]);
  const rows = await db
    .select({
      id: sessions.id,
      source: sessions.source,
      startedAt: sessions.activeTurnStartedAt,
      botId: botSessionLinks.botId,
      botRole: botSessionLinks.role,
      botStatus: botProfiles.status,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(
      and(
        options.sessionId === undefined ? undefined : eq(sessions.id, options.sessionId),
        eq(sessions.status, 'active'),
        isNull(sessions.hiddenAt),
        options.includeBotTasks
          ? or(listedSource, and(eq(sessions.source, 'bot'), visibleBotRole))
          : listedSource,
        gt(sessions.activeTurnStartedAt, sql`COALESCE(${sessions.lastTurnEndedAt}, 0)`),
        gt(sessions.activeTurnStartedAt, sql`COALESCE(${sessions.clearedAt}, 0)`),
        // 只认「开始于本进程启动之前」的 turn —— 排除正在跑的(见 _bootAtMs 注释)。
        lt(sessions.activeTurnStartedAt, getSessionInterruptionBootAt()),
      ),
    );
  // startedAt 必非 null(上面的 gt/lt 比较已排除),类型收窄用于批量处置的 CAS。
  return rows.flatMap((r) =>
    r.startedAt == null
      ? []
      : [
          {
            sessionId: r.id,
            startedAt: r.startedAt,
            ...(r.source === 'bot' && r.botId && r.botRole && r.botStatus
              ? { botTask: { botId: r.botId, role: r.botRole, profileStatus: r.botStatus } }
              : {}),
          },
        ],
  );
}

/** 同上,只要会话 id —— 红点首拉用。 */
export async function listInterruptedPendingSessionIds(): Promise<string[]> {
  const rows = await listInterruptedPendingRows();
  return rows.map((r) => r.sessionId);
}

/**
 * 「尾部停在未处理错误行」的 active 会话 id —— 红点派生的第二条腿。
 *
 * 为什么需要它(2026-07 红点与横幅统一):侧栏红点此前只认 renderer 内存态
 * (makerChatStore 的 state.error),而那份内存态有两个不可靠处 —— LRU 上限会驱逐
 * 整条会话 slice;错误行落库后「会话不在活跃视图」时会主动清掉 live error。两者
 * 都会让红点消失而输入框上方的 error-tail banner 仍在。banner 的判定
 * (CCAgentSessionView 的 errorTailMsg)依赖已加载的 messages[],只有打开过的会话
 * 算得出来,所以必须在 main 侧补一份对任意会话都成立的持久判定。
 *
 * 判定 = 会话未被 rewind 的**最后一条**消息是 role='error' 且未 dismissed。turn 一
 * 旦重新跑起来就会插入新的 user 行,该 error 行不再是尾行,查询自然不再命中 ——
 * 与 banner「会话空闲才展示」的条件天然对齐,不需要额外的 running 判定。
 *
 * ⚠️ 四个必须照做的点(踩过的坑):
 *  1. content 是 TEXT 列而非 JSON 列,可能存非法 JSON(见 mergeDismissedIntoErrorContent
 *     的 fallback 分支)。json_extract 遇非法 JSON 直接抛 malformed JSON,故先用
 *     json_valid 守卫,非法内容按「未 dismissed」处理 —— 宁可多提示一次,不吞掉报错。
 *  2. 「最后一条」按 (created_at DESC, rowid DESC) 取一行,同毫秒靠插入序区分,
 *     必须过滤 rewind_at IS NULL —— 漏掉会把已被 rewind 截断的历史行当成尾行。口径与
 *     hasAssistantProgressAfterMessage 完全一致。
 *  3. **必须带 /clear 可见性边界**(created_at > cleared_at):`/clear` 不删消息行,
 *     只推进 sessions.cleared_at,消息读取路径靠它把旧历史挡在视图外。漏掉这条会
 *     让 clear 之前的 error 行继续被判为「未处理告警」—— 横幅根本不显示(消息已不
 *     可见),红点却挂着且无法处置,批量处置还会去改已隐藏的历史行。中断态那条腿
 *     (listInterruptedPendingSessionIds)一直有同款 cleared_at 守卫。
 *  4. 必须走 `.select().from()` builder(同上函数的 ⚠️):生产 worker 模式的
 *     drizzleProxy 只路由带 toSQL 的 builder,裸 `.all(sql)` 会被静默吞掉。
 */
export async function listErrorTailPendingRows(): Promise<
  { sessionId: string; clientId: string }[]
> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ sessionId: messages.sessionId, clientId: messages.clientId })
    .from(sessions)
    // 从每个可见会话按既有 (session_id, created_at) 索引取尾行,再用 rowid 定点读取。
    // 不能从全局 error 候选出发:SQLite 可能选 rewind_at 索引扫描全部未 rewind 消息 (#6513)。
    .innerJoin(messages, sql`${sql.raw('"messages"."rowid"')} = (
      SELECT tail.rowid FROM messages tail
      WHERE tail.session_id = ${sessions.id}
        AND tail.rewind_at IS NULL
        AND tail.created_at > COALESCE(${sessions.clearedAt}, 0)
      ORDER BY tail.created_at DESC, tail.rowid DESC
      LIMIT 1
    )`)
    .where(
      and(
        eq(sessions.status, 'active'),
        inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
        isNull(sessions.hiddenAt),
        // 先取可见尾行,再判 role/dismissed;不能回退到更早的未处理 error。
        eq(messages.role, 'error'),
        // 顶层 dismissed:true = 用户点过「忽略」(mergeDismissedIntoErrorContent 写入)。
        undismissedSidebarError(),
      ),
    );
  // 尾行判定保证每会话最多一行(同毫秒同 rowid 不可能并存)。
  return rows;
}

/** Native Make failures use the same unresolved-alert projection, not synthetic error rows. */
export async function listErrorTailPendingSessionIds(): Promise<string[]> {
  const [rows, makeFailures] = await Promise.all([
    listErrorTailPendingRows(),
    listCindyMakePendingFailureSessionIds(),
  ]);
  return [...new Set([...rows.map((r) => r.sessionId), ...makeFailures])];
}

/**
 * ⚠️ 两条腿语义不同,**不要**再提供一个「合集」入口:
 * 中断是「上一个进程留下的未收尾 turn」,一次性、只增不减(用户 ack 后永久消失);
 * 错误尾行是「当前消息流的尾部状态」,会随 turn 起落自然变化。renderer 因此分开
 * 消费:中断腿只在启动首拉一次并由 lastTurnEndedAt patch 收敛,错误尾行腿参与每轮
 * 重算。批量处置需要 clientId,直接用 listErrorTailPendingRows。
 *
 * 正确性不再依赖调用时机:中断腿自带 startedAt < bootAt 守卫(见 _bootAtMs),
 * 运行中的会话在任何时刻都不会被它算进来。
 */

// SQL counterpart of isEmptyModelChangeMarker: exclude only a known divider,
// before COUNT/LIMIT. Invalid metadata and nonempty assistant output remain progress.
function notEmptyModelChangeMarker() {
  return sql`CASE
    WHEN ${messages.role} = 'assistant' AND ${messages.content} IN ('', '""')
      AND json_valid(${messages.agentMeta})
    THEN CASE WHEN json_type(${messages.agentMeta}, '$.modelChange') = 'object'
      AND json_type(${messages.agentMeta}, '$.modelChange.fromModel') = 'text'
      AND json_type(${messages.agentMeta}, '$.modelChange.toModel') = 'text'
      AND json_type(${messages.agentMeta}, '$.modelChange.modelOnly') = 'true'
    THEN 0 ELSE 1 END
    ELSE 1 END`;
}

/**
 * 错误重试续跑判定(agent-input-coordinator 的 hasAssistantProgressAfter dep):
 * 某条已派发 user 消息之后,agent 是否已产出内容(assistant / tool_use / thinking /
 * ask_user / plan_review 持久化行,rewind 软删的不算)。找不到该 user 行(失败
 * 早于持久化 / 已被 rewind)按无产出处理 —— 重发原文是安全兜底。
 *
 * 单条 SQL 完成:"之后"的边界用 (created_at, rowid) 双键严格大于(同毫秒共存
 * 行靠插入序区分);user 行查询与产出判定在同一语句内(EXISTS,SQLite 单语句
 * 一致性),无两查询间被 rewind 的竞态。
 *
 * ⚠️ 必须走 `.select().from()` query builder,禁止 root db 裸 `.all(sql)`:
 * 生产 worker 模式的 drizzleProxy 只路由带 toSQL 的 builder,裸终端方法直接抛错
 * 且被调用方 catch 吞掉,打包版会静默退化为"永远重发原文"。
 */
export async function hasAssistantProgressAfterMessage(
  sessionId: string,
  userClientId: string,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ found: sql<number>`1` })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        inArray(messages.role, ['assistant', 'tool_use', 'thinking', 'ask_user', 'plan_review']),
        notEmptyModelChangeMarker(),
        isNull(messages.rewindAt),
        sql`EXISTS (
          SELECT 1 FROM messages u
          WHERE u.session_id = ${sessionId}
            AND u.client_id = ${userClientId}
            AND u.rewind_at IS NULL
            AND (${messages.createdAt} > u.created_at
              OR (${messages.createdAt} = u.created_at AND ${sql.raw('"messages"."rowid"')} > u.rowid))
        )`,
      ),
    )
    .limit(1);
  return Boolean(row?.found);
}

/**
 * Read the small durable handoff used by retry recovery. This intentionally
 * does not copy tool results or the transcript: the model can still inspect
 * the real history, while this marker prevents a repeated retry from looking
 * like a brand-new task after a context compaction.
 */
export async function getRecoveryContextSnapshot(
  sessionId: string,
  userClientId: string,
): Promise<{
  contextTokens: number;
  contextWindow: number;
  progressCount: number;
  recentProgress: Array<{
    role: 'assistant' | 'tool_use' | 'thinking' | 'ask_user' | 'plan_review';
    summary: string;
  }>;
}> {
  const db = getDbClient().drizzle;
  const progressRoles = ['assistant', 'tool_use', 'thinking', 'ask_user', 'plan_review'] as const;
  const afterUser = sql`EXISTS (
    SELECT 1 FROM messages u
    WHERE u.session_id = ${sessionId}
      AND u.client_id = ${userClientId}
      AND u.rewind_at IS NULL
      AND (${messages.createdAt} > u.created_at
        OR (${messages.createdAt} = u.created_at AND ${sql.raw('"messages"."rowid"')} > u.rowid))
  )`;
  const visibleProgress = and(
    eq(messages.sessionId, sessionId),
    inArray(messages.role, progressRoles),
    notEmptyModelChangeMarker(),
    isNull(messages.rewindAt),
    afterUser,
  );
  const [session, countRow, recentRows] = await Promise.all([
    db
      .select({ contextTokens: sessions.contextTokens, contextWindow: sessions.contextWindow })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1),
    db
      .select({ count: sql<number>`COUNT(*)` })
      .from(messages)
      .where(visibleProgress),
    db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(visibleProgress)
      .orderBy(desc(messages.createdAt), desc(sql.raw('"messages"."rowid"')))
      .limit(6),
  ]);

  return {
    contextTokens: session[0]?.contextTokens ?? 0,
    contextWindow: session[0]?.contextWindow ?? 0,
    progressCount: Number(countRow[0]?.count ?? 0),
    recentProgress: recentRows.reverse().map((row) => ({
      role: normalizeRecoveryRole(row.role),
      summary: summarizeRecoveryContent(row.content),
    })),
  };
}

function normalizeRecoveryRole(
  role: string,
): 'assistant' | 'tool_use' | 'thinking' | 'ask_user' | 'plan_review' {
  if (
    role === 'tool_use' ||
    role === 'thinking' ||
    role === 'ask_user' ||
    role === 'plan_review'
  ) return role;
  return 'assistant';
}

function summarizeRecoveryContent(raw: string): string {
  let value: unknown = raw;
  try {
    value = JSON.parse(raw);
  } catch {
    // Keep legacy/plain content as-is.
  }
  let summary = '';
  if (typeof value === 'string') {
    summary = value;
  } else if (Array.isArray(value)) {
    summary = value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const record = part as Record<string, unknown>;
        if (typeof record.text === 'string') return record.text;
        if (typeof record.toolName === 'string') return `tool ${record.toolName}`;
        if (typeof record.name === 'string') return `tool ${record.name}`;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  } else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.toolName === 'string') summary = `tool ${record.toolName}`;
    else if (typeof record.name === 'string') summary = `tool ${record.name}`;
    else if (typeof record.text === 'string') summary = record.text;
    else if (typeof record.summary === 'string') summary = record.summary;
    else if (typeof record.command === 'string') summary = `command ${record.command}`;
  }
  return boundedSummary(summary);
}

/** 测试专用:重置模块内存态。 */
export function _resetSessionActiveTurnStateForTests(): void {
  _writeChains.clear();
  _notificationTurns.clear();
  clearSilentContinuationMarkers();
  _notificationTurnSequence = 0;
  _quitFrozen = false;
  _endedWriteSuppressions = 0;
  _onTurnEndedPersisted = null;
  // bootAt 一并重置:它在模块 import 时定格,而用例常以「相对 now 的 startedAt」
  // 造数据 —— 文件内前置用例的累计耗时一旦超过该相对差,后续用例的中断判定就会
  // 因 startedAt >= bootAt 静默翻转(时钟脆弱)。每个用例重新定基消除顺序耦合。
  setSessionInterruptionBootAtForTests(Date.now());
}
