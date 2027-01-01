import type { beginBackgroundWork } from '@/notifications/backgroundWork';
import { isDurableOutboxHandedOff, isDurableOutboxSettled, type DurableOutboxRecord } from './durableOutbox';

const ATTACHMENT_BACKGROUND_BUDGET_MS = 25_000;

export function isPendingAttachmentOutboxRecord(record: DurableOutboxRecord): boolean {
  return !record.chat
    && !record.suspended
    && !record.cancelRequested
    && !isDurableOutboxSettled(record)
    && !isDurableOutboxHandedOff(record)
    && record.uploads.length > 0
    && (record.state === 'queued' || record.state === 'sending' || record.state === 'confirming');
}

export interface AttachmentBackgroundContinuationController {
  activate(records: readonly DurableOutboxRecord[], refresh?: boolean): boolean;
  sync(records: readonly DurableOutboxRecord[], isBackground: boolean): void;
  canContinue(record: DurableOutboxRecord): boolean;
  dispose(): void;
}

export function createAttachmentBackgroundContinuation(deps: {
  holdConnection?: () => () => void;
  requestWork: typeof beginBackgroundWork;
  onIdle?: () => void;
  budgetMs?: number;
}): AttachmentBackgroundContinuationController {
  const maxBudgetMs = deps.budgetMs ?? ATTACHMENT_BACKGROUND_BUDGET_MS;
  let active = false;
  let until = 0;
  let releaseConnection: (() => void) | null = null;
  let releaseWork: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  const stop = (notifyIdle: boolean) => {
    const wasActive = active;
    active = false;
    until = 0;
    generation += 1;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const endConn = releaseConnection;
    const endWork = releaseWork;
    releaseConnection = null;
    releaseWork = null;
    endConn?.();
    endWork?.();
    if (wasActive && notifyIdle) {
      deps.onIdle?.();
    }
  };

  const activate = (records: readonly DurableOutboxRecord[], refresh = false): boolean => {
    if (!records.some(isPendingAttachmentOutboxRecord)) return false;
    if (!refresh && active && until > Date.now()) return true;
    stop(false);
    active = true;
    const currentGen = ++generation;
    const startedAt = Date.now();
    until = startedAt + maxBudgetMs;
    releaseConnection = deps.holdConnection?.() ?? null;
    timer = setTimeout(() => {
      if (generation === currentGen) stop(false);
    }, maxBudgetMs);
    void deps.requestWork(maxBudgetMs).then((work) => {
      if (!active || generation !== currentGen) {
        work.end();
        return;
      }
      releaseWork = work.end;
      const nextUntil = startedAt + Math.max(0, work.budgetMs);
      until = Math.min(until, nextUntil);
      if (timer !== null) clearTimeout(timer);
      const remaining = until - Date.now();
      if (remaining <= 0) {
        stop(false);
      } else {
        timer = setTimeout(() => {
          if (generation === currentGen) stop(false);
        }, remaining);
      }
    }).catch(() => undefined);
    return true;
  };

  const sync = (records: readonly DurableOutboxRecord[], isBackground: boolean) => {
    if (!isBackground) {
      if (active) stop(false);
      return;
    }
    if (!records.some(isPendingAttachmentOutboxRecord)) {
      if (active) stop(true);
      return;
    }
    if (!active) {
      activate(records);
    }
  };

  const canContinue = (record: DurableOutboxRecord): boolean =>
    active && until > Date.now() && isPendingAttachmentOutboxRecord(record);

  return {
    activate,
    sync,
    canContinue,
    dispose: () => stop(false),
  };
}
