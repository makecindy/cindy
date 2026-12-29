import type { beginBackgroundWork } from '@/notifications/backgroundWork';
import type { DurableOutboxRecord } from './durableOutbox';

export const OUTBOX_BACKGROUND_SEND_BUDGET_MS = 25_000;
const pending = new Map<string | symbol, { until: number; end(): void }>();
type OutboxSendIdentity = Pick<DurableOutboxRecord, 'accountId' | 'deviceId'> & {
  item: Pick<DurableOutboxRecord['item'], 'sessionId' | 'clientId'>;
};
const keyFor = (r: OutboxSendIdentity) =>
  JSON.stringify([r.accountId, r.deviceId, r.item.sessionId, r.item.clientId]);

export function isPendingBackgroundSend(record: DurableOutboxRecord): boolean {
  return !record.chat && !record.suspended
    && !record.cancelRequested && !record.cleanupOutcome && !record.historyConfirmed
    && (record.state === 'queued' || record.state === 'sending' || record.state === 'confirming');
}

export function isPendingChatSend(record: DurableOutboxRecord): boolean {
  return !!record.chat && !record.suspended && !record.cancelRequested
    && (record.state === 'queued' || record.state === 'sending' || record.state === 'confirming');
}

export const isPendingPlainText = isPendingBackgroundSend;

export function beginOutboxBackgroundSend(record: OutboxSendIdentity, hold: () => () => void,
  requestWork: typeof beginBackgroundWork) {
  return beginBoundedConnectionWork(hold, requestWork, OUTBOX_BACKGROUND_SEND_BUDGET_MS, keyFor(record));
}

export function beginBoundedConnectionWork(hold: () => () => void, requestWork: typeof beginBackgroundWork,
  maxMs: number, key: string | symbol = Symbol()) {
  pending.get(key)?.end();
  const release = hold();
  const until = Date.now() + maxMs;
  let grant: Awaited<ReturnType<typeof beginBackgroundWork>> | undefined;
  const entry = { until, end };
  let timer = setTimeout(end, maxMs);
  function end() {
    if (pending.get(key) !== entry) return;
    pending.delete(key);
    clearTimeout(timer);
    release();
    grant?.end();
  }
  pending.set(key, entry);
  void requestWork(maxMs).then(work => {
    if (pending.get(key) !== entry) return work.end();
    grant = work;
    entry.until = Math.min(until, Date.now() + Math.max(0, work.budgetMs));
    clearTimeout(timer);
    const remaining = entry.until - Date.now();
    if (remaining <= 0) end();
    else timer = setTimeout(end, remaining);
  }).catch(end);
  return end;
}

export function hasOutboxBackgroundSend(record: DurableOutboxRecord): boolean {
  const entry = pending.get(keyFor(record));
  return !!entry && entry.until > Date.now() && (isPendingPlainText(record) || isPendingChatSend(record));
}

export function endOutboxBackgroundSend(record: DurableOutboxRecord) {
  pending.get(keyFor(record))?.end();
}

const leftInBackground = new Set<string>();
const leftListeners = new Set<() => void>();
let leftVersion = 0;

export function syncOutboxLeftInBackground(records: readonly DurableOutboxRecord[], inBackground: boolean) {
  const live = new Set(records.filter(isPendingBackgroundSend).map(keyFor));
  let changed = false;
  for (const key of leftInBackground) {
    if (!live.has(key)) { leftInBackground.delete(key); changed = true; }
  }
  if (inBackground) {
    for (const key of live) {
      if (!leftInBackground.has(key)) { leftInBackground.add(key); changed = true; }
    }
  }
  if (!changed) return;
  leftVersion += 1;
  for (const listener of leftListeners) listener();
}

export function isPendingDeliveryAfterLeaving(record: DurableOutboxRecord): boolean {
  return leftInBackground.has(keyFor(record)) && isPendingBackgroundSend(record);
}

export function subscribeOutboxLeftInBackground(listener: () => void) {
  leftListeners.add(listener);
  return () => { leftListeners.delete(listener); };
}

export const getOutboxLeftInBackgroundVersion = () => leftVersion;
