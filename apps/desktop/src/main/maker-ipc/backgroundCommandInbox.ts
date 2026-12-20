import { TaskEventInbox, type TaskEvent } from './task-event-inbox.js';
import { getTaskInboxIngress, type InboxIngressRecord } from '../localDb/taskInboxIngress.js';
import type { BackgroundCommandPendingReport, BackgroundCommandReportRequest } from '../maker-host/background-commands.js';
import type { SchedulerEnqueueResult, SchedulerQueuedPromptRequest } from './schedulerQueueBridge.js';

const source = 'background-command';
type Report = Pick<SchedulerQueuedPromptRequest, 'sessionId' | 'text' | 'persistedContent' | 'origin' | 'inheritTargetPlanMode'> & Pick<BackgroundCommandReportRequest, 'commandPreview' | 'terminalOutcome' | 'sessionClearedAt'>;
type ReportWake = TaskEvent & { status: BackgroundCommandPendingReport };

export function createBackgroundCommandInbox(options: {
  authority: string;
  assertCurrent(): void;
  captureBoundary?(sessionId: string): () => void;
  subscribeBoundaryReady?(listener: () => void): () => void;
  enqueue(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  persist(sessionId: string): Promise<void>;
  restoreArchived(sessionId: string, beforeWrite: () => void): Promise<void>;
  log: { warn(message: string, data?: Record<string, unknown>): void };
}) {
  const inbox = getTaskInboxIngress();
  let closed = false;
  const check = () => {
    if (closed) throw new Error('Background command inbox closed');
    options.assertCurrent();
  };
  const schedule = (row: InboxIngressRecord) => {
    if (row.authority !== options.authority || row.phase === 'settled') return;
    const report = JSON.parse(row.payload) as Report;
    wake.defer({ sessionId: report.sessionId, clientId: row.messageId, isCurrent: () => !closed,
      status: { runId: row.messageId.slice('bgcmd:'.length), sessionId: report.sessionId,
        textPreview: report.commandPreview ?? report.persistedContent, attempts: 0, state: 'retrying', sinceMs: row.acceptedAt },
    });
    wake.notifyAvailability(report.sessionId);
  };
  const wake = new TaskEventInbox<ReportWake>({
    settleMs: 60_000, availabilitySettleMs: 0, maxAttempts: 1, log: options.log,
    fallbackDelayMs: event => Math.min(60_000 * 2 ** Math.max(0, event.status.attempts - 1), 300_000),
    policy: {
      eligible: () => !closed,
      async deliver(event) {
        try {
          event.status.attempts++;
          event.status.state = 'retrying';
          check();
          let row = await inbox.read(source, event.clientId);
          if (!row || row.phase === 'settled' || row.authority !== options.authority) return { ok: true };
          const report = JSON.parse(row.payload) as Report;
          const boundary = options.captureBoundary?.(report.sessionId);
          const assertDelivery = () => { check(); boundary?.(); };
          assertDelivery();
          const target = { sessionId: report.sessionId, clientId: row.messageId };
          const targetRow = await inbox.backgroundReportTarget(target.sessionId, row.messageId);
          assertDelivery();
          if (!targetRow || targetRow.status === 'deleted' ||
              (report.sessionClearedAt !== undefined && report.sessionClearedAt !== targetRow.clearedAt)) {
            await inbox.settleRecord(row, assertDelivery);
            return { ok: true };
          }
          if (row.phase === 'pending') {
            if (!await inbox.claim(row, assertDelivery, row.payload, target)) throw new Error('Background report claim changed');
            row = { ...row, phase: 'claimed' };
          }
          if (await inbox.settleIfDelivered(row, target, assertDelivery) ||
              (targetRow.clientId && await inbox.settleIfDelivered(row, { ...target, clientId: targetRow.clientId }, assertDelivery))) return { ok: true };
          if (targetRow.status === 'archived') await options.restoreArchived(target.sessionId, assertDelivery);
          assertDelivery();
          const result = await options.enqueue({ ...report, clientId: target.clientId, onAccepted: () => {}, assertDispatchCurrent: assertDelivery,
            findDeliveredClientId: async () => (await inbox.backgroundReportTarget(target.sessionId, target.clientId))?.clientId });
          if ('retry' in result) {
            if (event.status.attempts === 1) options.log.warn('Background command report waiting for input queue', { clientId: event.clientId });
            wake.defer(event);
            return { ok: true };
          }
          await options.persist(target.sessionId);
          const receiptClientId = 'duplicate' in result ? result.duplicateClientId ?? target.clientId : result.clientId;
          if ((await inbox.read(source, row.messageId))?.phase !== 'settled' &&
              !await inbox.settleIfDelivered(row, { ...target, clientId: receiptClientId }, assertDelivery)) {
            throw new Error('Background report receipt unavailable');
          }
        } catch {
          event.status.state = 'failed';
          if (!closed) {
            if (event.status.attempts === 1) options.log.warn('Background command report delivery deferred', { clientId: event.clientId });
            wake.defer(event);
          }
        }
        return { ok: true };
      },
    },
  });
  const unsubscribeBoundary = options.subscribeBoundaryReady?.(() => {
    for (const event of wake.pendingEvents()) wake.notifyAvailability(event.sessionId);
  });
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreAttempts = 0;
  const restore = async () => {
    try {
      check();
      const rows = await inbox.pending(source, true);
      check();
      for (const row of rows) {
        try { schedule(row); }
        catch { options.log.warn('Invalid background command inbox record', { clientId: row.messageId }); }
      }
      restoreAttempts = 0;
    } catch {
      if (closed) return;
      if (restoreAttempts === 0) options.log.warn('Background command inbox restoration failed');
      restoreTimer = setTimeout(() => { restoreTimer = undefined; void restore(); }, Math.min(1_000 * 2 ** Math.min(restoreAttempts++, 8), 300_000));
      restoreTimer.unref?.();
    }
  };
  void restore();
  return {
    async retain(req: BackgroundCommandReportRequest): Promise<SchedulerEnqueueResult> {
      check();
      req.assertDispatchCurrent?.();
      const { sessionId, text, persistedContent, origin, inheritTargetPlanMode, commandPreview, terminalOutcome, sessionClearedAt } = req;
      const row = await inbox.retain(source, origin.scheduleId, options.authority,
        JSON.stringify({ sessionId, text, persistedContent, origin, inheritTargetPlanMode, commandPreview, terminalOutcome, sessionClearedAt } satisfies Report));
      check();
      req.onSnapshotPersisted?.();
      schedule(row);
      return { clientId: row.messageId };
    },
    status: () => wake.pendingEvents().map(event => ({ ...event.status })),
    close() { closed = true; clearTimeout(restoreTimer); unsubscribeBoundary?.(); wake.clear(); },
  };
}
