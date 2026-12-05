import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { SchedulerQueuedPreparation } from './schedulerQueuedPreparation.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export interface SchedulerQueuedPromptObserver {
  onDiscarded(): void;
  signal?: AbortSignal;
}

/** Bounded diagnostic text, never an Error stack or an arbitrary object dump. */
export function schedulerFailureDetail(message: string): string {
  return redactSensitiveText(message)
    .replace(/\r?\n\s*at\s[^\r\n]*/g, '')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/|~[\\/])[^\r\n]*?\1/g, '<path>')
    // A local path starts a token. URLs keep their host and path: `https://`
    // is not a drive letter and `example.com/Users/` is not a home directory.
    .replace(/(?<![\w.+~\/-])(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:Users|home|tmp|var|private)\/)[^\s"'<>]*/g, '<path>')
    .replace(/\s+/g, ' ').trim().slice(0, 1024);
}

/**
 * Both chat Stop and schedule pause/delete fence the same pre-vendor reservation.
 * A pause/delete therefore ends a stalled snapshot as a cancellation, never as
 * the local deadline that scheduler auto-resume (#10834) may retry with backoff.
 */
export async function prepareQueuedPromptSnapshot(
  snapshots: Pick<GitSnapshotCoordinator, 'onTurnStart'> | null | undefined,
  watchers: Map<string, SchedulerQueuedPromptObserver>,
  sessionId: string, item: AgentInputQueuedMessage, signal?: AbortSignal,
): Promise<void> {
  const runSignal = watchers.get(item.clientId)?.signal;
  await snapshots?.onTurnStart(sessionId, runSignal && signal ? AbortSignal.any([signal, runSignal]) : signal);
}

export interface SchedulerQueuedPromptRequest {
  sessionId: string;
  /** Routine dispatch preserves the teammate's current planning preference. */
  inheritTargetPlanMode?: boolean;
  /** 发给 agent 的正文(可含静默运行隐藏协议后缀)。 */
  text: string;
  /** 落库与队列气泡展示的用户原始 prompt(不含隐藏协议)。 */
  persistedContent: string;
  origin: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  /** In-memory run lifetime; never persisted or sent over the wire. */
  signal?: AbortSignal;
  /** Runs under the send lock before the live session is captured or a user row is written. */
  onPreparing?: () => Promise<void>;
  /** Reject the queued run if preparation fails before dispatch. */
  onPreparationFailed?: (error: unknown) => void;
  /** The row exists but preparation/send failed; recovering retains this run. */
  onPersistedFailure?: (message: string, recovering: boolean) => void;
  /** 排队项被 drain 派发、turn 已被会话接受时回调(等价直发路径的 send onAccepted)。 */
  onAccepted: (queuedPermissions?: { permissionMode?: string; planMode?: boolean }) => void | Promise<void>;
  /** 派发已 accept 但最终未成为运行 turn(取消/回滚)时回调。 */
  onAcceptedRollback?: () => void | Promise<void>;
  /**
   * turn 被会话不可逆接爱（已派发且不会回滚）后触发一次。比「快照落盘」更强的
   * 持久交接证明：报告已进入会话运行，调用方可释放自己手里的投递责任凭证。
   * 空闲会话的入队会当场派发，这类会话可能再也不写快照，只有此通道能收尾。
   */
  onAcceptedCommit?: () => void | Promise<void>;
  /** 排队项未派发即被丢弃(用户删除队列行 / stop 清队列 / 会话清理)时回调。 */
  onDiscarded?: () => void;
  /**
   * 含本条排队项的队列快照成功写盘后触发一次(内存受理 ≠ 落盘)。排队方据此决定
   * 何时可以删掉自己手里的投递责任凭证;写失败不触发,由协调器有界重试补上。
   */
  onSnapshotPersisted?: () => void | Promise<void>;
}

/**
 * enqueuePrompt 的结果:成功入队;或命中同任务既有排队/待重试项(去重);
 * 或崩溃恢复快照尚未成功读回(retry —— 恢复完成前不能做持久化去重,调用方
 * 顺延本次 fire 稍后再试,防止恢复后与快照里的同任务项双份派发)。
 */
export type SchedulerEnqueueResult = { clientId: string; queuedBehindBusy?: boolean } | { duplicate: true } | { retry: true };

export interface SchedulerQueueBridge {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  /** Actual accepted work, including preparing and recovery, independent of admission locks. */
  hasPendingInput(sessionId: string): boolean;
  hasQueuedPrompt(sessionId: string, scheduleId: string): boolean;
  enqueuePrompt(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  /** Capture the matching run's cancellation before acceptance releases its queue registration. */
  runSignalFor(sessionId: string, item: AgentInputQueuedMessage): AbortSignal | undefined;
  /** Manual Continue uses its existing input id but shares failure/recovery ownership. */
  trackPrompt(clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'];
  removeQueuedPrompt(sessionId: string, clientId: string): void;
  /** 排队项(含派发中 / 可重试 recovery)是否仍被 coordinator 跟踪 —— runner 派发等待的存活探测。 */
  isPromptTracked(sessionId: string, clientId: string): boolean;
  recoverySourceClientId(sessionId: string, item: AgentInputQueuedMessage): string | undefined;
  onPersistedSendRejected(sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering?: boolean): void;
  releasePrompt(sessionId: string, clientId: string): void;
}

interface SchedulerQueueBridgeDeps<Meta> {
  coordinator: Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'isQueueRestored' | 'isQueuePaused' | 'hasPendingQueuedWork' | 'hasQueuedItemWhere' | 'remove'>;
  isSessionBusy(sessionId: string): boolean;
  getSessionMeta(sessionId: string): Promise<Meta | null>;
  getSessionRowSnapshot(sessionId: string): Promise<SessionRowSnapshot | null>;
  createId(): string;
  discardWatchers: Map<string, SchedulerQueuedPromptObserver>;
  preparations: Map<string, SchedulerQueuedPreparation>;
  discardAcceptedCallback?(clientId: string): void;
  enqueue(req: {
    targetSessionId: string; message: string; persistedContent: string; clientId: string;
    inheritTargetPlanMode?: boolean; meta: NonNullable<Meta>; dbRow: SessionRowSnapshot;
    onAccepted: SchedulerQueuedPromptRequest['onAccepted'];
    onAcceptedRollback?: SchedulerQueuedPromptRequest['onAcceptedRollback'];
    onAcceptedCommit?: SchedulerQueuedPromptRequest['onAcceptedCommit'];
    onSnapshotPersisted?: SchedulerQueuedPromptRequest['onSnapshotPersisted'];
    origin: SchedulerQueuedPromptRequest['origin'];
    manualUiSend?: boolean;
  }): Promise<void>;
}

/** Restore-before-dedup and pause semantics shared by Desktop and the Node host. */
export function createSchedulerQueueBridge<Meta>(deps: SchedulerQueueBridgeDeps<Meta>): SchedulerQueueBridge {
  const inputCoordinator = deps.coordinator;
  const schedulerQueuedPromptDiscardWatchers = deps.discardWatchers;
  const schedulerQueuedPromptPreparations = deps.preparations;
  // Callback ownership only; recovery and its lifetime remain in the coordinator.
  const awaitingAcceptance = new Map<string, SchedulerQueuedPromptRequest>();
  const recoverySourceClientId = (sessionId: string, item: AgentInputQueuedMessage): string | undefined => {
    if (!item.autoResume || !item.retrySourceClientId || item.origin?.kind !== 'scheduler') return;
    const req = awaitingAcceptance.get(item.retrySourceClientId);
    if (req?.sessionId === sessionId && req.origin.runId && req.origin.runId === item.origin.runId
      && req.origin.scheduleId === item.origin.scheduleId) return item.retrySourceClientId;
  };
  const releasePrompt = (sessionId: string, clientId: string): void => {
    if (awaitingAcceptance.get(clientId)?.sessionId !== sessionId) return;
    awaitingAcceptance.delete(clientId);
    schedulerQueuedPromptDiscardWatchers.delete(clientId);
    schedulerQueuedPromptPreparations.delete(clientId);
    // A timeout may race an original active send: keep its cancellation gate.
    if (!inputCoordinator.hasQueuedItemWhere(sessionId, item => item.clientId === clientId, { includeRecovery: true })) {
      deps.discardAcceptedCallback?.(clientId);
    }
  };
  const trackPrompt = (clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'] => {
    awaitingAcceptance.set(clientId, req);
    schedulerQueuedPromptDiscardWatchers.set(clientId, {
      signal: req.signal,
      onDiscarded: () => {
        awaitingAcceptance.delete(clientId);
        req.onDiscarded?.();
      },
    });
    if (req.onPreparing) {
      schedulerQueuedPromptPreparations.set(clientId, {
        onPreparing: req.onPreparing,
        onPreparationFailed: error => {
          awaitingAcceptance.delete(clientId);
          deps.discardAcceptedCallback?.(clientId);
          req.onPreparationFailed?.(error);
        },
      });
    }
    return async permissions => {
      awaitingAcceptance.delete(clientId);
      schedulerQueuedPromptDiscardWatchers.delete(clientId);
      schedulerQueuedPromptPreparations.delete(clientId);
      await req.onAccepted(permissions);
    };
  };
  return {
    runSignalFor: (sessionId, item) => {
      const req = awaitingAcceptance.get(item.clientId);
      if (req?.sessionId === sessionId && item.origin?.kind === 'scheduler'
        && req.origin.scheduleId === item.origin.scheduleId && req.origin.runId === item.origin.runId) {
        return req.signal;
      }
    },
    trackPrompt,
    recoverySourceClientId,
    releasePrompt,
    onPersistedSendRejected: (sessionId, message, item, recovering = false) => {
      if (!item) return;
      const clientId = recoverySourceClientId(sessionId, item) ?? item.clientId;
      const req = awaitingAcceptance.get(clientId);
      if (req?.sessionId !== sessionId) return;
      req.onPersistedFailure?.(schedulerFailureDetail(message), recovering);
      if (!recovering) releasePrompt(sessionId, clientId);
    },
    isSessionBusy: deps.isSessionBusy,
    hasPendingInput: sessionId => inputCoordinator.hasPendingQueuedWork(sessionId)
      || inputCoordinator.hasQueuedItemWhere(sessionId, () => true, { includeRecovery: true }),
    ensureQueueRestored: async (sessionId) => {
      await inputCoordinator.ensureQueueRestored(sessionId).catch(() => undefined);
      return inputCoordinator.isQueueRestored(sessionId);
    },
    hasQueuedPrompt: (sessionId, scheduleId) =>
      inputCoordinator.hasQueuedItemWhere(
        sessionId,
        (item) => item.origin?.kind === 'scheduler' && item.origin.scheduleId === scheduleId,
        { includeRecovery: true },
      ),
    enqueuePrompt: async (req) => {
      const [meta, dbRow] = await Promise.all([
        deps.getSessionMeta(req.sessionId).catch(() => null),
        deps.getSessionRowSnapshot(req.sessionId),
      ]);
      if (!meta || !dbRow) {
        throw new Error(`scheduler enqueue: session ${req.sessionId} not found`);
      }
      if (dbRow.status === 'archived' || dbRow.status === 'deleted') {
        throw new Error(`scheduler enqueue: session ${req.sessionId} is ${dbRow.status}`);
      }
      // 去重必须在崩溃恢复快照读回**之后**做:重启后快照未恢复时内存队列是空的,
      // 只查内存会漏掉快照里的同任务心跳,恢复完成后两条都派发(PR #972 review P1)。
      // ensureQueueRestored 读快照失败时内部吞错并保持未恢复态(等下次入口重试),
      // 所以必须再以 isQueueRestored 确认:未恢复就不入队,返回 retry 让 runner
      // 顺延本次 fire —— 恢复成功前持久化去重无从谈起,宁可晚一轮不留双份。
      await inputCoordinator.ensureQueueRestored(req.sessionId).catch(() => undefined);
      if (!inputCoordinator.isQueueRestored(req.sessionId)) {
        return { retry: true as const };
      }
      // 暂停中的队列(用户 Stop / 崩溃恢复出用户草稿的恢复暂停)不入队:暂停队列
      // 永不 drain、只有用户显式操作解除,塞进去的心跳 accepted 永远不来,run 会
      // 永久挂 running(review P1/P2)。返回 retry 让 runner 顺延,90s 轮询直到
      // 用户恢复/清空队列后再正常排队或直发。
      if (inputCoordinator.isQueuePaused(req.sessionId)) {
        return { retry: true as const };
      }
      if (
        inputCoordinator.hasQueuedItemWhere(
          req.sessionId,
          (item) =>
            item.origin?.kind === 'scheduler' && item.origin.scheduleId === req.origin.scheduleId,
          { includeRecovery: true },
        )
      ) {
        return { duplicate: true as const };
      }
      const clientId = deps.createId();
      // Captured after ensureQueueRestored (cold-restarted persisted queues are now visible)
      // and before deps.enqueue appends this item so runner knows whether it waits behind a
      // prior turn or dispatches immediately on an idle session.
      const queuedBehindBusy = deps.isSessionBusy(req.sessionId);
      const onAccepted = trackPrompt(clientId, req);
      try {
        await deps.enqueue({
          targetSessionId: req.sessionId,
          message: req.text,
          persistedContent: req.persistedContent,
          inheritTargetPlanMode: req.inheritTargetPlanMode,
          clientId,
          meta,
          dbRow,
          onAccepted,
          onAcceptedRollback: req.onAcceptedRollback,
          onAcceptedCommit: req.onAcceptedCommit,
          onSnapshotPersisted: req.onSnapshotPersisted,
          origin: req.origin,
          manualUiSend: true,
        });
      } catch (err) {
        awaitingAcceptance.delete(clientId);
        schedulerQueuedPromptDiscardWatchers.delete(clientId);
        schedulerQueuedPromptPreparations.delete(clientId);
        throw err;
      }
      return { clientId, queuedBehindBusy };
    },
    removeQueuedPrompt: (sessionId, clientId) => {
      // remove 只作用于 pending 行;已进入派发(activeTurn)的项 no-op —— 调用方
      // (runner abort 路径)对此已有兜底(转 session.abort)。
      inputCoordinator.remove(sessionId, clientId);
    },
    isPromptTracked: (sessionId, clientId) =>
      inputCoordinator.hasQueuedItemWhere(sessionId, item => item.clientId === clientId
        || recoverySourceClientId(sessionId, item) === clientId, { includeRecovery: true }),
  };

}
