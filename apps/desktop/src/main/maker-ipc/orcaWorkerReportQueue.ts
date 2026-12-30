import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { rebuildQueuedOrcaWorkerMessage } from './orcaInterAgentDispatcher.js';
import { isOrcaCollaborationMessage } from './orcaQueueNote.js';
import type { WorkerReportWithdrawalStanding } from './orcaTeamService.js';
import {
  createSessionQueueControlService,
  type SessionQueueControlDeps,
} from './sessionQueueControl.js';

function autoBridgeReportCount(item: AgentInputQueuedMessage): number {
  if (item.origin?.kind !== 'orca') return 1;
  const count = item.origin.autoBridgeBatchCount;
  return count !== undefined && Number.isSafeInteger(count) && count > 0 ? count : 1;
}

export type WorkerReportQueueFailureCode =
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'NOT_YOUR_MESSAGE'
  | 'MESSAGE_CONSUMING'
  | 'LAST_REPORT'
  | 'QUEUE_CHANGED'
  | 'INVALID_ARGS'
  | 'INTERNAL';

export interface WorkerReportQueueIdentity {
  workerId: string;
  workerSessionId: string;
  leadSessionId: string;
}

export interface WorkerQueuedReport {
  queuedMessageId: string;
  position: number;
  content: string;
  consuming: boolean;
}

export interface WorkerReportQueueStatus {
  leadIsWorking: boolean;
  willQueue: boolean;
  queuePaused: boolean;
  queuedCount: number;
  reports: WorkerQueuedReport[];
}

export type WorkerReportQueueFailure = {
  ok: false;
  errorCode: WorkerReportQueueFailureCode;
  message: string;
  status?: WorkerReportQueueStatus;
};

export type WorkerReportQueueControlResult =
  | { ok: true; queuedMessageId: string }
  | WorkerReportQueueFailure;

export type WorkerReportQueueMergeResult =
  | { ok: true; queuedMessageId: string; status: WorkerReportQueueStatus }
  | WorkerReportQueueFailure;

export interface WorkerQueuedReportIdentity {
  queuedMessageId: string;
  mergedDeliveryClientIds?: readonly string[];
}

export interface OrcaWorkerReportQueueDeps
  extends Pick<SessionQueueControlDeps, 'replaceQueuedMessage' | 'removeQueuedMessage'> {
  getSessionQueueSnapshot(sessionId: string): Promise<{
    pendingQueue: AgentInputQueuedMessage[];
    consumingClientIds: string[];
    isWorking: boolean;
    willQueue: boolean;
    queuePaused: boolean;
  }>;
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  mergeQueuedMessages(
    sessionId: string,
    clientIds: readonly string[],
    buildReplacement: (
      targets: readonly AgentInputQueuedMessage[],
    ) => AgentInputQueuedMessage | null,
  ): boolean;
  resolveWorkerRole(workerId: string): Promise<string | undefined>;
  reportWithdrawalStanding(
    workerSessionId: string,
    queuedMessageId: string,
    liveQueuedReports?: readonly WorkerQueuedReportIdentity[],
  ): WorkerReportWithdrawalStanding | Promise<WorkerReportWithdrawalStanding>;
  adoptQueuedReport(
    workerSessionId: string,
    queuedMessageId: string,
    absorbedQueuedMessageIds?: readonly string[],
  ): void | Promise<void>;
  log: { info: (message: string, meta?: Record<string, unknown>) => void };
}

export interface OrcaWorkerReportQueue {
  list(identity: WorkerReportQueueIdentity): Promise<WorkerReportQueueStatus>;
  update(
    params: WorkerReportQueueIdentity & { queuedMessageId: string; message: string },
  ): Promise<WorkerReportQueueControlResult>;
  cancel(
    params: WorkerReportQueueIdentity & { queuedMessageId: string },
  ): Promise<WorkerReportQueueControlResult>;
  merge(
    params: WorkerReportQueueIdentity & { queuedMessageIds: string[]; message: string },
  ): Promise<WorkerReportQueueMergeResult>;
}

export function createOrcaWorkerReportQueue(deps: OrcaWorkerReportQueueDeps): OrcaWorkerReportQueue {
  const queueControl = createSessionQueueControlService({
    getSnapshot: deps.getSessionQueueSnapshot,
    replaceQueuedMessage: deps.replaceQueuedMessage,
    removeQueuedMessage: deps.removeQueuedMessage,
    steerQueuedMessage: async () => ({ kind: 'gone' }),
    moveQueuedMessage: () => null,
    holdQueuedMessage: () => undefined,
    releaseQueueHold: () => undefined,
  });
  const mutationTails = new Map<string, Promise<unknown>>();

  function serialized<T>(workerSessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = mutationTails.get(workerSessionId) ?? Promise.resolve();
    const current = previous.then(task, task);
    const tail = current.catch(() => undefined);
    mutationTails.set(workerSessionId, tail);
    void tail.then(() => {
      if (mutationTails.get(workerSessionId) === tail) mutationTails.delete(workerSessionId);
    });
    return current;
  }

  function isOwnReport(item: AgentInputQueuedMessage, identity: WorkerReportQueueIdentity): boolean {
    return (
      isOrcaCollaborationMessage(item) &&
      item.origin.followUpEvent !== true &&
      autoBridgeReportCount(item) === 1 &&
      item.origin.senderSessionId === identity.workerSessionId
    );
  }

  function authorizeOwnReport(identity: WorkerReportQueueIdentity, queuedMessageId: string) {
    return (item: AgentInputQueuedMessage): { ok: true } | { ok: false; message: string } =>
      isOwnReport(item, identity)
        ? { ok: true }
        : {
            ok: false,
            message: `queued message ${queuedMessageId} was not sent by this worker`,
          };
  }

  function mapFailure(failure: {
    ok: false;
    errorCode: string;
    message: string;
  }): WorkerReportQueueFailure {
    return {
      ok: false,
      errorCode:
        failure.errorCode === 'NOT_AUTHORIZED'
          ? 'NOT_YOUR_MESSAGE'
          : (failure.errorCode as WorkerReportQueueFailureCode),
      message: failure.message,
    };
  }

  async function readOwnQueueView(identity: WorkerReportQueueIdentity): Promise<{
    status: WorkerReportQueueStatus;
    liveOwnReports: WorkerQueuedReportIdentity[];
  }> {
    const snapshot = await deps.getSessionQueueSnapshot(identity.leadSessionId);
    const reports: WorkerQueuedReport[] = [];
    const liveOwnReports: WorkerQueuedReportIdentity[] = [];
    snapshot.pendingQueue.forEach((item, index) => {
      if (!isOwnReport(item, identity) || !isOrcaCollaborationMessage(item)) return;
      reports.push({
        queuedMessageId: item.clientId,
        position: index,
        content: item.origin.displayText ?? item.text,
        consuming: snapshot.consumingClientIds.includes(item.clientId),
      });
      liveOwnReports.push({
        queuedMessageId: item.clientId,
        ...(item.mergedDeliveryClientIds?.length
          ? { mergedDeliveryClientIds: [...item.mergedDeliveryClientIds] }
          : {}),
      });
    });
    return {
      status: {
        leadIsWorking: snapshot.isWorking,
        willQueue: snapshot.willQueue,
        queuePaused: snapshot.queuePaused,
        queuedCount: snapshot.pendingQueue.length,
        reports,
      },
      liveOwnReports,
    };
  }

  async function list(identity: WorkerReportQueueIdentity): Promise<WorkerReportQueueStatus> {
    const { status } = await readOwnQueueView(identity);
    return status;
  }

  return {
    list,

    update(params) {
      return serialized(params.workerSessionId, async () => {
        const role = await deps.resolveWorkerRole(params.workerId);
        const controlled = await queueControl.update({
          sessionId: params.leadSessionId,
          queuedMessageId: params.queuedMessageId,
          message: params.message,
          authorize: authorizeOwnReport(params, params.queuedMessageId),
          rebuild: (entry, message) =>
            rebuildQueuedOrcaWorkerMessage(entry, message, params.workerId, role),
        });
        if (!controlled.ok) return mapFailure(controlled);
        deps.log.info('orca worker updated queued report', {
          workerId: params.workerId,
          leadSessionId: params.leadSessionId,
          queuedMessageId: params.queuedMessageId,
        });
        return { ok: true, queuedMessageId: params.queuedMessageId };
      });
    },

    cancel(params) {
      return serialized(params.workerSessionId, async () => {
        const { status, liveOwnReports } = await readOwnQueueView(params);
        const isQueuedReport = status.reports.some(
          (report) => report.queuedMessageId === params.queuedMessageId,
        );
        const standing = isQueuedReport
          ? await deps.reportWithdrawalStanding(
              params.workerSessionId,
              params.queuedMessageId,
              liveOwnReports,
            )
          : null;
        if (standing === 'last' || (standing === 'untracked' && status.reports.length === 1)) {
          return {
            ok: false,
            errorCode: 'LAST_REPORT',
            message:
              'this is the only report of yours the Lead will receive; rewrite it with update_queued_report instead of withdrawing it',
          };
        }
        const controlled = await queueControl.cancel({
          sessionId: params.leadSessionId,
          queuedMessageId: params.queuedMessageId,
          authorize: authorizeOwnReport(params, params.queuedMessageId),
        });
        if (!controlled.ok) return mapFailure(controlled);
        deps.log.info('orca worker cancelled queued report', {
          workerId: params.workerId,
          leadSessionId: params.leadSessionId,
          queuedMessageId: params.queuedMessageId,
        });
        return { ok: true, queuedMessageId: params.queuedMessageId };
      });
    },

    merge(params) {
      return serialized(params.workerSessionId, async () => {
        if (
          params.queuedMessageIds.length < 2 ||
          new Set(params.queuedMessageIds).size !== params.queuedMessageIds.length ||
          params.message.trim().length === 0
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message:
              'queued_message_ids must contain at least two unique ids and message must not be empty',
          };
        }
        if (!(await deps.ensureQueueRestored(params.leadSessionId))) {
          return {
            ok: false,
            errorCode: 'INTERNAL',
            message: 'lead queue could not be restored; no messages were changed',
          };
        }
        const role = await deps.resolveWorkerRole(params.workerId);
        const { liveOwnReports } = await readOwnQueueView(params);
        let carriesCurrentAssignment = false;
        for (const id of params.queuedMessageIds) {
          const standing = await deps.reportWithdrawalStanding(
            params.workerSessionId,
            id,
            liveOwnReports,
          );
          if (standing === 'covered' || standing === 'last') {
            carriesCurrentAssignment = true;
          }
        }
        const merged = deps.mergeQueuedMessages(
          params.leadSessionId,
          params.queuedMessageIds,
          (targets) => {
            if (targets.some((item) => !isOwnReport(item, params))) return null;
            const survivor = targets[0]!;
            const mergedFiles = [
              ...(survivor.files ?? []),
              ...targets.slice(1).flatMap((item) => item.files ?? []),
            ];
            return rebuildQueuedOrcaWorkerMessage(
              mergedFiles.length > 0 ? { ...survivor, files: mergedFiles } : survivor,
              params.message,
              params.workerId,
              role,
            );
          },
        );
        const status = await list(params);
        if (!merged) {
          return {
            ok: false,
            errorCode: 'QUEUE_CHANGED',
            message:
              'no reports were changed: they must all be yours, still waiting, listed in queue order and next to each other in the Lead queue (consecutive positions); re-check the latest queue, or rewrite one with update_queued_report and withdraw the others',
            status,
          };
        }
        if (carriesCurrentAssignment) {
          await deps.adoptQueuedReport(
            params.workerSessionId,
            params.queuedMessageIds[0]!,
            params.queuedMessageIds.slice(1),
          );
        }
        deps.log.info('orca worker merged queued reports', {
          workerId: params.workerId,
          leadSessionId: params.leadSessionId,
          survivorQueuedMessageId: params.queuedMessageIds[0],
          mergedCount: params.queuedMessageIds.length,
        });
        return { ok: true, queuedMessageId: params.queuedMessageIds[0]!, status };
      });
    },
  };
}
