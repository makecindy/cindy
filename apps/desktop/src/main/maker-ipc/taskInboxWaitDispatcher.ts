import { AsyncLocalStorage } from 'node:async_hooks';
import {
  getTaskInboxIngress, onTaskInboxWaitAdmission, onTaskInboxWaitCancellation, WAIT_WAKE_SOURCE,
  type InboxWaitWake,
} from '../localDb/taskInboxIngress.js';
import { TaskEventInbox, type TaskEvent } from './task-event-inbox.js';
import type { SchedulerEnqueueResult, SchedulerQueuedPromptRequest } from './schedulerQueueBridge.js';

type WaitEvent = TaskEvent & { messageId: string; attempts: number };

interface WaitDispatcherOptions {
  assertCurrent(): void;
  captureBoundary(sessionId: string): () => void;
  subscribeBoundaryReady?(listener: () => void): () => void;
  enqueue(req: SchedulerQueuedPromptRequest): Promise<SchedulerEnqueueResult>;
  persist(sessionId: string): Promise<void>;
  restoreArchived(sessionId: string, beforeWrite: () => void): Promise<void>;
  log: { warn(message: string, data?: Record<string, unknown>): void };
}

export function createTaskInboxWaitDispatcher(options: WaitDispatcherOptions) {
  const inbox = getTaskInboxIngress();
  const inOwnerContext = AsyncLocalStorage.snapshot();
  let closed = false;
  const check = () => {
    if (closed) throw new Error('Task inbox wait dispatcher closed');
    options.assertCurrent();
  };

  const events = new TaskEventInbox<WaitEvent>({
    settleMs: 60_000, availabilitySettleMs: 0, maxAttempts: 1, log: options.log,
    fallbackDelayMs: event => Math.min(60_000 * 2 ** Math.max(0, event.attempts - 1), 300_000),
    policy: {
      eligible: () => !closed,
      async deliver(event) {
        const complete = () => {
          events.notifyAvailability(event.sessionId);
          return { ok: true };
        };
        let cancelled = false;
        const unsubscribeCancellation = onTaskInboxWaitCancellation(scope => {
          if (JSON.stringify([scope.sessionId, scope.waitId]) === event.messageId) cancelled = true;
        });
        try {
          event.attempts++;
          check();
          const boundary = options.captureBoundary(event.sessionId);
          const assertDelivery = () => {
            check();
            boundary();
            if (cancelled) throw new Error('Task inbox wait cancelled during delivery');
          };
          const readCurrent = async (): Promise<InboxWaitWake | undefined> => {
            assertDelivery();
            const [wake] = await inbox.pendingWaitWakes(event.messageId);
            assertDelivery();
            return wake;
          };
          let wake = await readCurrent();
          if (!wake) return complete();
          const { target, observation } = wake;
          const targetRow = await inbox.backgroundReportTarget(target.sessionId, target.clientId);
          assertDelivery();
          if (!targetRow || targetRow.status === 'deleted' || targetRow.clearedAt !== observation.clearedAt) {
            return complete();
          }
          if (wake.row.phase === 'pending') {
            if (!await inbox.claim(wake.row, assertDelivery, wake.row.payload, target)) throw new Error('Wait wake claim changed');
            wake = { ...wake, row: { ...wake.row, phase: 'claimed' } };
          }
          if (await inbox.settleIfDelivered(wake.row, target, assertDelivery)) return complete();
          if (targetRow.status === 'archived') await options.restoreArchived(target.sessionId, assertDelivery);
          assertDelivery();
          const result = await inbox.readWaitObservation(observation, observation.eventId);
          if (!result || !await readCurrent()) return complete();
          assertDelivery();
          const text = `Task wait matched. Resume the task with the following event result.\n${JSON.stringify({
            waitId: result.waitId, executorId: result.executorId, eventType: result.eventType,
            eventId: result.eventId, result: result.result,
          })}`;
          const receipt = await options.enqueue({
            sessionId: target.sessionId, clientId: target.clientId,
            text, persistedContent: text, inheritTargetPlanMode: true,
            origin: { kind: 'scheduler', scheduleId: target.clientId, scheduleName: 'Task wait' },
            onAccepted: () => {}, assertDispatchCurrent: assertDelivery,
            findDeliveredClientId: async () => {
              const row = await inbox.backgroundReportTarget(target.sessionId, target.clientId);
              if (!await readCurrent()) throw new Error('Task inbox wait no longer pending');
              assertDelivery();
              return row?.clientId ?? undefined;
            },
          });
          if ('retry' in receipt) {
            events.defer(event);
            return { ok: true };
          }
          await options.persist(target.sessionId);
          const receiptClientId = 'duplicate' in receipt ? receipt.duplicateClientId ?? target.clientId : receipt.clientId;
          if ((await inbox.read(WAIT_WAKE_SOURCE, wake.row.messageId))?.phase !== 'settled' &&
              !await inbox.settleIfDelivered(wake.row, { ...target, clientId: receiptClientId }, assertDelivery)) {
            throw new Error('Wait wake receipt unavailable');
          }
          return complete();
        } catch {
          if (!closed) {
            if (event.attempts === 1) options.log.warn('Task inbox wait delivery deferred', { clientId: event.clientId });
            events.defer(event);
          }
        } finally {
          unsubscribeCancellation();
        }
        return { ok: true };
      },
    },
  });

  let scanRequested = false;
  let scanning: Promise<void> | undefined;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let scanAttempts = 0;
  const runScan = async () => {
    while (scanRequested && !closed) {
      scanRequested = false;
      try {
        check();
        const pending = await inbox.pendingWaitWakes();
        check();
        clearTimeout(scanTimer);
        scanTimer = undefined;
        scanAttempts = 0;
        const scheduled = new Set(events.pendingEvents().map(event => event.clientId));
        for (const { row, target } of pending) {
          if (scheduled.has(target.clientId)) continue;
          events.defer({
            ...target, messageId: row.messageId, attempts: 0, isCurrent: () => !closed,
          });
          events.notifyAvailability(target.sessionId);
        }
      } catch {
        if (closed) return;
        if (scanAttempts === 0) options.log.warn('Task inbox wait scan failed');
        if (!scanTimer) {
          scanTimer = setTimeout(() => { scanTimer = undefined; void scan(); }, Math.min(1_000 * 2 ** Math.min(scanAttempts++, 8), 300_000));
          scanTimer.unref?.();
        }
      }
    }
  };
  function scan(): Promise<void> {
    if (closed) return Promise.resolve();
    scanRequested = true;
    scanning ??= inOwnerContext(() => runScan()).finally(() => {
      scanning = undefined;
      if (scanRequested && !closed) void scan();
    });
    return scanning;
  }
  const unsubscribeAdmission = onTaskInboxWaitAdmission(() => { void scan(); });
  const unsubscribeBoundary = options.subscribeBoundaryReady?.(() => {
    void scan();
    for (const event of events.pendingEvents()) events.notifyAvailability(event.sessionId);
  });
  void scan();
  return {
    scan,
    close() {
      closed = true;
      clearTimeout(scanTimer);
      unsubscribeAdmission();
      unsubscribeBoundary?.();
      events.clear();
    },
  };
}
