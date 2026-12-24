import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import { findInterruptedAwaitingAnswerCards } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.ts';
import type { SessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import {
  isStartupResumableBotSession,
  type CompanionFailoverSnapshot,
} from '../../../desktop/src/main/maker-ipc/automaticContinueEligibility.ts';
import type { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import {
  hasStartupAutoResumeStoppedIn,
  isPersistedStartupContinuation,
  OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS,
  startupContinueQueuedItem,
} from '../../../desktop/src/main/maker-ipc/startupResumeRules.ts';
import type { StartupResumeDispatcher, StartupResumeOutcome, StartupResumeReceipt } from './startupResumeCore.ts';

export type StartupResumeCoordinator = Pick<
  AgentInputCoordinator,
  'canResumeStartupInterruptedTurn' | 'getGeneration'
>;

export interface StartupScheduledResume {
  completion: Promise<unknown>;
}

type CancelStartupWait = (id: string, assertWritable: () => void) => Promise<void>;

export interface StartupResumeDispatcherPorts {
  bindCancelStartupWait?(cancel: CancelStartupWait): void;
  coordinator(): StartupResumeCoordinator | null;
  ensureQueueRestored(sessionId: string): Promise<void>;
  isTurnRunning(sessionId: string): boolean;
  readRow(sessionId: string): Promise<SessionRowSnapshot | null>;
  networkWaits(): Pick<ReturnType<typeof createNetworkRecoveryStore>, 'readAll' | 'readAllStrict' | 'take'>;
  usageLimitWaits(): Pick<ReturnType<typeof createUsageLimitRecoveryStore>, 'readAllStrict' | 'take'>;
  isSharedTaskActive(sessionId: string): boolean;
  goalOwnsProbe(sessionId: string): Promise<boolean>;
  companionShadow(): ((botId: string) => boolean) | null;
  readCompanion(sessionId: string, isShadowed: (botId: string) => boolean): Promise<CompanionFailoverSnapshot | null>;
  readQueue(sessionId: string): Promise<readonly AgentInputQueuedMessage[]>;
  scope(): string;
  isBoundaryPending(): boolean;
  resumeScheduled(
    sessionId: string,
    item: AgentInputQueuedMessage,
    isCurrent: () => boolean,
    enqueue: (item: AgentInputQueuedMessage) => Promise<void>,
  ): Promise<StartupScheduledResume | 'deferred' | null>;
  enqueue(sessionId: string, item: AgentInputQueuedMessage, isCurrent: () => boolean): Promise<boolean>;
  releaseRestored(sessionId: string): Promise<boolean>;
  probeUrl(): string | null;
  fetch(url: string, init: { method: 'HEAD'; signal: AbortSignal; cache: 'no-store' }): Promise<{ status: number }>;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface StartupResumeInputQueue {
  bindCancelStartupWait(cancel: CancelStartupWait): void;
  orcaCoordinator(): StartupResumeCoordinator | null;
  ensureQueueRestored(sessionId: string): Promise<unknown>;
  isTurnRunning(sessionId: string): boolean;
  resumeStartupScheduledContinuation: StartupResumeDispatcherPorts['resumeScheduled'];
  enqueueStartupContinuation: StartupResumeDispatcherPorts['enqueue'];
  resumeRestoredQueueForStartup(sessionId: string): boolean;
}

export type StartupResumeQueuePorts = Pick<StartupResumeDispatcherPorts,
  'bindCancelStartupWait' | 'coordinator' | 'ensureQueueRestored' | 'isTurnRunning' | 'resumeScheduled' | 'enqueue' | 'releaseRestored'>;

export function startupResumeQueuePorts(queue: StartupResumeInputQueue): StartupResumeQueuePorts {
  return {
    bindCancelStartupWait: cancel => queue.bindCancelStartupWait(cancel),
    coordinator: () => queue.orcaCoordinator(),
    ensureQueueRestored: async (sessionId) => { await queue.ensureQueueRestored(sessionId); },
    isTurnRunning: sessionId => queue.isTurnRunning(sessionId),
    resumeScheduled: (sessionId, item, isCurrent, enqueue) => queue.resumeStartupScheduledContinuation(sessionId, item, isCurrent, enqueue),
    enqueue: (sessionId, item, isCurrent) => queue.enqueueStartupContinuation(sessionId, item, isCurrent),
    releaseRestored: async sessionId => queue.resumeRestoredQueueForStartup(sessionId),
  };
}

export function createStartupResumeDispatcher(ports: StartupResumeDispatcherPorts): StartupResumeDispatcher {
  const hasSavedWait = (sessionId: string): boolean => {
    try {
      return ports.usageLimitWaits().readAllStrict().some(wait => wait.sessionId === sessionId)
        || ports.networkWaits().readAllStrict().some(wait => wait.sessionId === sessionId && wait.autoResumeStoppedAt === undefined);
    } catch {
      return true;
    }
  };

  const eligible = async (sessionId: string): Promise<boolean> => {
    const coordinator = ports.coordinator();
    if (!coordinator) return false;
    if (ports.isTurnRunning(sessionId)) return false;
    if (!coordinator.canResumeStartupInterruptedTurn(sessionId)) return false;
    if (hasSavedWait(sessionId)) return false;
    const row = await ports.readRow(sessionId);
    if (!row || row.status !== 'active' || !row.workingDir) return false;
    if (typeof row.activeTurnStartedAt !== 'number' || row.activeTurnStartedAt <= (row.lastTurnEndedAt ?? 0)) {
      return false;
    }
    if (parseOrcaRemoteLead(row.orcaRemoteLead)) return false;
    if (ports.isSharedTaskActive(sessionId)) return false;
    if (row.orcaRole === 'worker') return false;
    if (row.source === 'bot') {
      const isShadowed = ports.companionShadow();
      if (!isShadowed) return false;
      if (!isStartupResumableBotSession(await ports.readCompanion(sessionId, isShadowed))) return false;
    }
    return !(await ports.goalOwnsProbe(sessionId).catch(() => true));
  };

  const settle = (accepted: boolean, isCurrentBatch: () => boolean): StartupResumeOutcome => {
    if (accepted) return 'accepted';
    return isCurrentBatch() ? 'rejected' : 'superseded';
  };

  return {
    bindSessionCancellation(cancelSession) {
      ports.bindCancelStartupWait?.(async (id, assertWritable) => {
        assertWritable();
        cancelSession(id);
        const usageStore = ports.usageLimitWaits();
        const networkStore = ports.networkWaits();
        const usage = usageStore.readAllStrict().find(row => row.sessionId === id);
        const network = networkStore.readAllStrict().find(row => row.sessionId === id);
        const interruptedAt = network?.startupInterruptedAt;
        let stoppedAt: number | undefined;
        if (network && interruptedAt !== undefined) {
          const row = await ports.readRow(id);
          assertWritable();
          if (row?.status === 'active' && row.activeTurnStartedAt === interruptedAt
            && (row.lastTurnEndedAt ?? 0) < interruptedAt && (row.clearedAt ?? 0) < interruptedAt
            && (row.userSendAt ?? 0) <= network.savedAt) stoppedAt = network.autoResumeStoppedAt ?? Date.now();
        }
        if (usage) await usageStore.take(id, usage.id, assertWritable);
        if (network) await networkStore.take(id, network.id, assertWritable, stoppedAt);
      });
    },
    async receipt(sessionId): Promise<StartupResumeReceipt | null> {
      const item = (await ports.readQueue(sessionId)).find(isPersistedStartupContinuation);
      return item ? { kind: 'queued', id: item.clientId } : null;
    },

    async isEligible(sessionId) {
      await ports.ensureQueueRestored(sessionId);
      return eligible(sessionId);
    },

    isStopped(sessionId) {
      return hasStartupAutoResumeStoppedIn(ports.networkWaits().readAll(), sessionId, id => ports.readRow(id));
    },

    async probeConnectivity() {
      const url = ports.probeUrl();
      if (!url) return true;
      try {
        const response = await ports.fetch(url, {
          method: 'HEAD',
          signal: AbortSignal.timeout(OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS),
          cache: 'no-store',
        });
        return response.status !== 502 && response.status !== 503 && response.status !== 504;
      } catch {
        return false;
      }
    },

    async resume(sessionId, itemId, isCurrentBatch, onAbandoned, scheduledOnly) {
      const coordinator = ports.coordinator();
      if (!coordinator) return 'rejected';
      const scope = ports.scope();
      await ports.ensureQueueRestored(sessionId);
      if (scope !== ports.scope() || !isCurrentBatch()) return settle(false, isCurrentBatch);
      if (!(await eligible(sessionId))) return settle(false, isCurrentBatch);
      const row = await ports.readRow(sessionId);
      if (!row || row.status !== 'active' || !row.workingDir || scope !== ports.scope()) {
        return settle(false, isCurrentBatch);
      }
      if (scheduledOnly && typeof row.activeTurnStartedAt === 'number'
        && (await findInterruptedAwaitingAnswerCards([{ sessionId, startedAt: row.activeTurnStartedAt }])).size > 0) {
        return settle(false, isCurrentBatch);
      }
      if (scope !== ports.scope() || !isCurrentBatch()) return settle(false, isCurrentBatch);
      const generation = coordinator.getGeneration(sessionId);
      const isCurrent = () => isCurrentBatch() && ports.coordinator() === coordinator && scope === ports.scope()
        && coordinator.getGeneration(sessionId) === generation && !ports.isBoundaryPending()
        && coordinator.canResumeStartupInterruptedTurn(sessionId);
      const item = startupContinueQueuedItem(row, itemId);
      let enqueued = false;
      const enqueue = async (continuation: AgentInputQueuedMessage) => {
        if (!isCurrent() || !(await ports.enqueue(sessionId, continuation, isCurrent))) {
          throw new Error('Startup continuation was superseded');
        }
        enqueued = true;
      };
      if (!isCurrent()) return settle(false, isCurrentBatch);
      const scheduled = await ports.resumeScheduled(sessionId, item, isCurrent, enqueue);
      if (scheduled === 'deferred') return 'deferred';
      if (scheduled) {
        void scheduled.completion.then(() => {
          if (!enqueued) onAbandoned?.();
        }, (error) => {
          ports.log('startup auto-resume scheduled continuation failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          if (!enqueued) onAbandoned?.();
        });
        return 'accepted';
      }
      if (scheduledOnly || !isCurrent()) return settle(false, isCurrentBatch);
      return settle(await ports.enqueue(sessionId, item, isCurrent), isCurrentBatch);
    },

    async park() {
      return 'rejected';
    },

    async releaseRestored(sessionId, isCurrentBatch) {
      const coordinator = ports.coordinator();
      const scope = ports.scope();
      const isCurrent = () => coordinator !== null && ports.coordinator() === coordinator
        && scope === ports.scope() && isCurrentBatch() && !ports.isBoundaryPending();
      if (!coordinator || !isCurrent()) return 'superseded';
      await ports.ensureQueueRestored(sessionId);
      if (!isCurrent()) return 'superseded';
      const generation = coordinator.getGeneration(sessionId);
      const canRelease = await eligible(sessionId);
      if (!isCurrent() || coordinator.getGeneration(sessionId) !== generation) return 'superseded';
      if (!canRelease) return 'ineligible';
      return await ports.releaseRestored(sessionId) ? 'released' : 'refused';
    },
  };
}
