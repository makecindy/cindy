import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { runSchedulerQueuedPreparation, type SchedulerQueuedPreparation } from './schedulerQueuedPreparation.js';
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
  sessionId: string, item: AgentInputQueuedMessage, signal?: AbortSignal, runSignal?: AbortSignal,
): Promise<void> {
  const effectiveSignal = runSignal && signal ? AbortSignal.any([signal, runSignal]) : signal;
  const anchor = typeof item.clientId === 'string' && item.clientId.length > 0 ? item.clientId : undefined;
  await (anchor
    ? snapshots?.onTurnStart(sessionId, effectiveSignal, { anchor })
    : snapshots?.onTurnStart(sessionId, effectiveSignal));
}

export interface QueuedRoutinePermissions {
  permissionMode?: string;
  planMode?: boolean;
}

export interface SchedulerQueuedPromptRequest {
  sessionId: string;
  clientId?: string;
  explicitModelRoute?: boolean;
  inheritTargetPlanMode?: boolean;
  text: string;
  persistedContent: string;
  origin: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string; replyRequest?: { sessionId: string; clientId: string } };
  signal?: AbortSignal;
  onQueuedPermissions?: (permissions: QueuedRoutinePermissions) => void;
  onPreparing?: (reason?: 'model-switched') => Promise<void>;
  onPreparationFailed?: (error: unknown) => void;
  onPersistedFailure?: (message: string, recovering: boolean) => void;
  onAccepted: (queuedPermissions?: QueuedRoutinePermissions & { recovered?: boolean }) => void | Promise<void>;
  onAcceptedRollback?: () => void | Promise<void>;
  onAcceptedCommit?: () => void | Promise<void>;
  assertDispatchCurrent?: () => void;
  findDeliveredClientId?: () => Promise<string | undefined>;
  onDiscarded?: () => void;
}

export type SchedulerEnqueueResult = { clientId: string; queuedBehindBusy?: boolean } | { duplicate: true; duplicateClientId?: string } | { retry: true };

export interface SchedulerQueueBridge {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  hasPendingInput(sessionId: string): boolean;
  hasQueuedPrompt(sessionId: string, scheduleId: string): boolean;
  enqueuePrompt(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  rejectStartup(sessionId: string, item: AgentInputQueuedMessage, message: string): void;
  modelFallbackAllowed(sessionId: string, item: AgentInputQueuedMessage): boolean;
  rearmModelPreparation(sessionId: string, item: AgentInputQueuedMessage): void;
  runSignalFor(sessionId: string, item: AgentInputQueuedMessage): AbortSignal | undefined;
  trackPrompt(clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'];
  removeQueuedPrompt(sessionId: string, clientId: string): void;
  isPromptTracked(sessionId: string, clientId: string): boolean;
  recoverySourceClientId(sessionId: string, item: AgentInputQueuedMessage): string | undefined;
  onPersistedSendRejected(sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering?: boolean): void;
  releasePrompt(sessionId: string, clientId: string): void;
  runSchedulerQueuedPreparation(sessionId: string, clientId: string | undefined): Promise<boolean>;
  hasPendingPreparation(clientId: string): boolean;
  prepareSnapshot(snapshots: Pick<GitSnapshotCoordinator, 'onTurnStart'> | null | undefined,
    sessionId: string, item: AgentInputQueuedMessage, signal?: AbortSignal): Promise<void>;
  onQueueAccepted(sessionId: string, clientId: string): void;
  takeQueueDiscarded(sessionId: string, clientId: string): (() => void) | undefined;
}

interface SchedulerQueueBridgeDeps<Meta> {
  coordinator: Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'isQueueRestored' | 'isQueuePaused' | 'hasPendingQueuedWork' | 'hasQueuedItemWhere' | 'remove'>;
  isSessionBusy(sessionId: string): boolean;
  getSessionMeta(sessionId: string): Promise<Meta | null>;
  getSessionRowSnapshot(sessionId: string): Promise<SessionRowSnapshot | null>;
  createId(): string;
  preparations?: Map<string, SchedulerQueuedPreparation>;
  discardWatchers?: Map<string, SchedulerQueuedPromptObserver>;
  discardAcceptedCallback?(clientId: string): void;
  enqueue(req: {
    targetSessionId: string; message: string; persistedContent: string; clientId: string;
    inheritTargetPlanMode?: boolean; meta: NonNullable<Meta>; dbRow: SessionRowSnapshot;
    onQueuedPermissions?: SchedulerQueuedPromptRequest['onQueuedPermissions'];
    onAccepted: SchedulerQueuedPromptRequest['onAccepted'];
    onAcceptedRollback?: SchedulerQueuedPromptRequest['onAcceptedRollback'];
    onAcceptedCommit?: SchedulerQueuedPromptRequest['onAcceptedCommit'];
    assertDispatchCurrent?: SchedulerQueuedPromptRequest['assertDispatchCurrent'];
    origin: SchedulerQueuedPromptRequest['origin'];
    manualUiSend?: boolean;
  }): Promise<void>;
}

export function createSchedulerQueueBridge<Meta>(deps: SchedulerQueueBridgeDeps<Meta>): SchedulerQueueBridge {
  const inputCoordinator = deps.coordinator;
  const awaitingAcceptance = new Map<string, { req: SchedulerQueuedPromptRequest; queued: boolean; preparationPending: boolean }>();
  const preparations = deps.preparations ?? new Map<string, SchedulerQueuedPreparation>();
  const find = (sessionId: string, clientId: string | undefined) => {
    const entry = clientId ? awaitingAcceptance.get(clientId) : undefined;
    return entry?.req.sessionId === sessionId ? entry : undefined;
  };
  const trackedPrompt = (sessionId: string, item: AgentInputQueuedMessage) => {
    const req = find(sessionId, item.clientId)?.req;
    if (req?.sessionId === sessionId && item.origin?.kind === 'scheduler'
      && req.origin.scheduleId === item.origin.scheduleId && req.origin.runId === item.origin.runId) return req;
  };
  const fallbackPrompt = (sessionId: string, item: AgentInputQueuedMessage) => {
    const req = trackedPrompt(sessionId, item);
    return req && !req.explicitModelRoute && !req.signal?.aborted ? req : undefined;
  };
  const recoverySourceClientId = (sessionId: string, item: AgentInputQueuedMessage): string | undefined => {
    if (!item.autoResume || !item.retrySourceClientId || item.origin?.kind !== 'scheduler') return;
    const req = find(sessionId, item.retrySourceClientId)?.req;
    if (req?.sessionId === sessionId && req.origin.runId && req.origin.runId === item.origin.runId
      && req.origin.scheduleId === item.origin.scheduleId) return item.retrySourceClientId;
  };
  const releasePrompt = (sessionId: string, clientId: string): void => {
    if (!find(sessionId, clientId)) return;
    awaitingAcceptance.delete(clientId);
    preparations.delete(clientId);
    if (!inputCoordinator.hasQueuedItemWhere(sessionId, item => item.clientId === clientId, { includeRecovery: true })) {
      deps.discardAcceptedCallback?.(clientId);
    }
  };
  const registerPreparation = (clientId: string, req: SchedulerQueuedPromptRequest, reason?: 'model-switched') => {
    const onPreparing = req.onPreparing;
    if (!onPreparing) return;
    const entry = awaitingAcceptance.get(clientId);
    if (entry) entry.preparationPending = true;
    preparations.set(clientId, {
      onPreparing: () => onPreparing(reason),
      onPreparationFailed: error => {
        if (awaitingAcceptance.get(clientId)?.req === req) {
          awaitingAcceptance.delete(clientId);
          deps.discardAcceptedCallback?.(clientId);
        }
        try { req.onPreparationFailed?.(error); } catch { }
      },
    });
  };
  const trackPrompt = (clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'] => {
    const entry = { req, queued: true, preparationPending: Boolean(req.onPreparing) };
    awaitingAcceptance.set(clientId, entry);
    registerPreparation(clientId, req);
    return async permissions => {
      if (awaitingAcceptance.get(clientId) === entry) awaitingAcceptance.delete(clientId);
      preparations.delete(clientId);
      await req.onAccepted(permissions);
    };
  };
  return {
    async runSchedulerQueuedPreparation(sessionId, clientId) {
      const entry = find(sessionId, clientId);
      if (!entry?.preparationPending) return false;
      entry.preparationPending = false;
      return await runSchedulerQueuedPreparation(clientId, preparations, () => {});
    },
    hasPendingPreparation: clientId => preparations.has(clientId),
    async prepareSnapshot(snapshots, sessionId, item, signal) {
      const entry = find(sessionId, item.clientId);
      const runSignal = entry?.queued ? entry.req.signal : undefined;
      await prepareQueuedPromptSnapshot(snapshots, sessionId, item, signal, runSignal);
    },
    onQueueAccepted(sessionId, clientId) {
      const entry = find(sessionId, clientId);
      if (entry) {
        entry.queued = false;
        entry.preparationPending = false;
      }
    },
    rejectStartup: (sessionId, item, message) => {
      const req = trackedPrompt(sessionId, item);
      if (!req?.origin.runId || req.signal?.aborted) return;
      releasePrompt(sessionId, item.clientId);
      if (req.onPersistedFailure) req.onPersistedFailure(schedulerFailureDetail(message), false);
      else req.onDiscarded?.();
      inputCoordinator.remove(sessionId, item.clientId);
    },
    modelFallbackAllowed: (sessionId, item) => !!fallbackPrompt(sessionId, item),
    rearmModelPreparation: (sessionId, item) => {
      const req = fallbackPrompt(sessionId, item);
      if (req) registerPreparation(item.clientId, req, 'model-switched');
    },
    takeQueueDiscarded(sessionId, clientId) {
      const entry = find(sessionId, clientId);
      if (!entry?.queued) return;
      awaitingAcceptance.delete(clientId);
      preparations.delete(clientId);
      return () => entry.req.onDiscarded?.();
    },
    runSignalFor: (sessionId, item) => trackedPrompt(sessionId, item)?.signal,
    trackPrompt,
    recoverySourceClientId,
    releasePrompt,
    onPersistedSendRejected: (sessionId, message, item, recovering = false) => {
      if (!item) return;
      const clientId = recoverySourceClientId(sessionId, item) ?? item.clientId;
      const req = find(sessionId, clientId)?.req;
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
      if (!req.findDeliveredClientId && inputCoordinator.isQueuePaused(req.sessionId)) return { retry: true as const };
      const deliveredClientId = req.findDeliveredClientId ? await req.findDeliveredClientId() : undefined;
      req.assertDispatchCurrent?.();
      if (deliveredClientId) return { duplicate: true as const, duplicateClientId: deliveredClientId };
      let duplicateClientId: string | undefined;
      if (
        inputCoordinator.hasQueuedItemWhere(
          req.sessionId,
          (item) => {
            if (item.origin?.kind !== 'scheduler' || item.origin.scheduleId !== req.origin.scheduleId) return false;
            duplicateClientId = item.clientId;
            return true;
          },
          { includeRecovery: true },
        )
      ) {
        return { duplicate: true as const, ...(req.clientId && duplicateClientId ? { duplicateClientId } : {}) };
      }
      if (inputCoordinator.isQueuePaused(req.sessionId)) return { retry: true as const };
      const clientId = req.clientId ?? deps.createId();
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
          onQueuedPermissions: req.onQueuedPermissions,
          onAccepted,
          onAcceptedRollback: req.onAcceptedRollback,
          onAcceptedCommit: req.onAcceptedCommit,
          assertDispatchCurrent: req.assertDispatchCurrent,
          origin: req.origin,
          manualUiSend: true,
        });
      } catch (err) {
        awaitingAcceptance.delete(clientId);
        preparations.delete(clientId);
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
