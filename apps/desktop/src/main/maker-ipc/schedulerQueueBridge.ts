import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { SchedulerQueuedPreparation } from './schedulerQueuedPreparation.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import { isPriorHeldInput, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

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
  onDiscarded?: () => void;
  onSteered?: () => void;
}

export type SchedulerEnqueueResult = { clientId: string; queuedBehindBusy?: boolean } | { duplicate: true } | { retry: true };

export interface SchedulerQueueBridge {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string, priorHeld?: ReadonlySet<string>): boolean;
  hasPendingInput(sessionId: string, priorHeld?: ReadonlySet<string>): boolean;
  hasQueuedPrompt(sessionId: string, scheduleId: string): boolean;
  enqueuePrompt(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  rejectStartup(sessionId: string, item: AgentInputQueuedMessage, message: string): void;
  modelFallbackAllowed(sessionId: string, item: AgentInputQueuedMessage): boolean;
  rearmModelPreparation(sessionId: string, item: AgentInputQueuedMessage): void;
  runSignalFor(sessionId: string, item: AgentInputQueuedMessage): AbortSignal | undefined;
  trackPrompt(clientId: string, req: SchedulerQueuedPromptRequest): SchedulerQueuedPromptRequest['onAccepted'];
  removeQueuedPrompt(sessionId: string, clientId: string): void;
  isPromptTracked(sessionId: string, clientId: string): boolean;
  notePromptSteered(sessionId: string, item: AgentInputQueuedMessage): void;
  recoverySourceClientId(sessionId: string, item: AgentInputQueuedMessage): string | undefined;
  onPersistedSendRejected(sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering?: boolean): void;
  releasePrompt(sessionId: string, clientId: string): void;
}

interface SchedulerQueueBridgeDeps<Meta> {
  coordinator: Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'isQueueRestored' | 'isQueuePaused' | 'hasPendingQueuedWork' | 'hasQueuedItemWhere' | 'remove'>;
  isSessionBusy(sessionId: string, priorHeld?: ReadonlySet<string>): boolean;
  getSessionMeta(sessionId: string): Promise<Meta | null>;
  getSessionRowSnapshot(sessionId: string): Promise<SessionRowSnapshot | null>;
  createId(): string;
  discardWatchers: Map<string, SchedulerQueuedPromptObserver>;
  preparations: Map<string, SchedulerQueuedPreparation>;
  discardAcceptedCallback?(clientId: string): void;
  enqueue(req: {
    targetSessionId: string; message: string; persistedContent: string; clientId: string;
    inheritTargetPlanMode?: boolean; meta: NonNullable<Meta>; dbRow: SessionRowSnapshot;
    onQueuedPermissions?: SchedulerQueuedPromptRequest['onQueuedPermissions'];
    onAccepted: SchedulerQueuedPromptRequest['onAccepted'];
    onAcceptedRollback?: SchedulerQueuedPromptRequest['onAcceptedRollback'];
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
    if (!inputCoordinator.hasQueuedItemWhere(sessionId, item => item.clientId === clientId, { includeRecovery: true, excludeSteered: true })) {
      deps.discardAcceptedCallback?.(clientId);
    }
  };
  const registerPreparation = (clientId: string, req: SchedulerQueuedPromptRequest, reason?: 'model-switched') => {
    const onPreparing = req.onPreparing;
    if (onPreparing) {
      schedulerQueuedPromptPreparations.set(clientId, {
        onPreparing: () => onPreparing(reason),
        onPreparationFailed: error => {
          awaitingAcceptance.delete(clientId);
          deps.discardAcceptedCallback?.(clientId);
          req.onPreparationFailed?.(error);
        },
      });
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
    registerPreparation(clientId, req);
    return async permissions => {
      awaitingAcceptance.delete(clientId);
      schedulerQueuedPromptDiscardWatchers.delete(clientId);
      schedulerQueuedPromptPreparations.delete(clientId);
      await req.onAccepted(permissions);
    };
  };
  const trackedPrompt = (sessionId: string, item: AgentInputQueuedMessage) => {
    const req = awaitingAcceptance.get(item.clientId);
    if (req?.sessionId === sessionId && item.origin?.kind === 'scheduler'
      && req.origin.scheduleId === item.origin.scheduleId && req.origin.runId === item.origin.runId) return req;
  };
  const fallbackPrompt = (sessionId: string, item: AgentInputQueuedMessage) => {
    const req = trackedPrompt(sessionId, item);
    return req && !req.explicitModelRoute && !req.signal?.aborted ? req : undefined;
  };
  return {
    runSignalFor: (sessionId, item) => trackedPrompt(sessionId, item)?.signal,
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
    trackPrompt,
    recoverySourceClientId,
    releasePrompt,
    notePromptSteered: (sessionId, item) => {
      const clientId = recoverySourceClientId(sessionId, item) ?? item.clientId;
      const req = clientId === item.clientId
        ? trackedPrompt(sessionId, item)
        : awaitingAcceptance.get(clientId);
      if (!req || req.sessionId !== sessionId) return;
      releasePrompt(sessionId, clientId);
      req.onSteered?.();
    },
    onPersistedSendRejected: (sessionId, message, item, recovering = false) => {
      if (!item) return;
      const clientId = recoverySourceClientId(sessionId, item) ?? item.clientId;
      const req = awaitingAcceptance.get(clientId);
      if (req?.sessionId !== sessionId) return;
      req.onPersistedFailure?.(schedulerFailureDetail(message), recovering);
      if (!recovering) releasePrompt(sessionId, clientId);
    },
    isSessionBusy: deps.isSessionBusy,
    hasPendingInput: (sessionId, priorHeld) => inputCoordinator.hasPendingQueuedWork(sessionId, priorHeld)
      || inputCoordinator.hasQueuedItemWhere(sessionId, item => !isPriorHeldInput(item, priorHeld), { includeRecovery: true }),
    ensureQueueRestored: async (sessionId) => {
      await inputCoordinator.ensureQueueRestored(sessionId).catch(() => undefined);
      return inputCoordinator.isQueueRestored(sessionId);
    },
    hasQueuedPrompt: (sessionId, scheduleId) =>
      inputCoordinator.hasQueuedItemWhere(
        sessionId,
        (item) => item.origin?.kind === 'scheduler' && item.origin.scheduleId === scheduleId,
        { includeRecovery: true, excludeSteered: true },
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
          { includeRecovery: true, excludeSteered: true },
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
          onQueuedPermissions: req.onQueuedPermissions,
          onAccepted,
          onAcceptedRollback: req.onAcceptedRollback,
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
        || recoverySourceClientId(sessionId, item) === clientId, { includeRecovery: true, excludeSteered: true }),
  };

}
