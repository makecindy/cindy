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

export function schedulerFailureDetail(message: string): string {
  return redactSensitiveText(message)
    .replace(/\r?\n\s*at\s[^\r\n]*/g, '')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/|~[\\/])[^\r\n]*?\1/g, '<path>')
    .replace(/(?<![\w.+~\/-])(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:Users|home|tmp|var|private)\/)[^\s"'<>]*/g, '<path>')
    .replace(/\s+/g, ' ').trim().slice(0, 1024);
}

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
  inheritTargetPlanMode?: boolean;
  text: string;
  persistedContent: string;
  origin: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  signal?: AbortSignal;
  onPreparing?: () => Promise<void>;
  onPreparationFailed?: (error: unknown) => void;
  onPersistedFailure?: (message: string, recovering: boolean) => void;
  onAccepted: (queuedPermissions?: { permissionMode?: string; planMode?: boolean }) => void | Promise<void>;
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

export type SchedulerEnqueueResult = { clientId: string; queuedBehindBusy?: boolean } | { duplicate: true } | { retry: true };

export interface SchedulerQueueBridge {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  hasPendingInput(sessionId: string): boolean;
  hasQueuedPrompt(sessionId: string, scheduleId: string): boolean;
  enqueuePrompt(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  runSignalFor(sessionId: string, item: AgentInputQueuedMessage): AbortSignal | undefined;
  trackPrompt(clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'];
  removeQueuedPrompt(sessionId: string, clientId: string): void;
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

export function createSchedulerQueueBridge<Meta>(deps: SchedulerQueueBridgeDeps<Meta>): SchedulerQueueBridge {
  const inputCoordinator = deps.coordinator;
  const schedulerQueuedPromptDiscardWatchers = deps.discardWatchers;
  const schedulerQueuedPromptPreparations = deps.preparations;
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
      await inputCoordinator.ensureQueueRestored(req.sessionId).catch(() => undefined);
      if (!inputCoordinator.isQueueRestored(req.sessionId)) {
        return { retry: true as const };
      }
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
      inputCoordinator.remove(sessionId, clientId);
    },
    isPromptTracked: (sessionId, clientId) =>
      inputCoordinator.hasQueuedItemWhere(sessionId, item => item.clientId === clientId
        || recoverySourceClientId(sessionId, item) === clientId, { includeRecovery: true }),
  };

}
