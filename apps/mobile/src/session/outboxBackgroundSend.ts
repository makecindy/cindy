import type { beginBackgroundWork } from '@/notifications/backgroundWork';
import type { DurableOutboxRecord } from './durableOutbox';

export const OUTBOX_BACKGROUND_SEND_MS = 8_000;
const SEND_BUDGET_MS = OUTBOX_BACKGROUND_SEND_MS;
const pending = new Map<string, { until: number; end(): void }>();
type OutboxSendIdentity = Pick<DurableOutboxRecord, 'accountId' | 'deviceId'> & {
  item: Pick<DurableOutboxRecord['item'], 'sessionId' | 'clientId'>;
};
const keyFor = (r: OutboxSendIdentity) =>
  JSON.stringify([r.accountId, r.deviceId, r.item.sessionId, r.item.clientId]);

export function isPendingPlainText(record: DurableOutboxRecord): boolean {
  return !record.creation && !record.chat && (!record.resourceRef || record.resourceRef.kind === 'bot') && !record.suspended
    && !record.cancelRequested && !record.cleanupOutcome && !record.historyConfirmed
    && (record.state === 'queued' || record.state === 'sending' || record.state === 'confirming')
    && !record.uploads.length && !record.item.attachmentSlots.length
    && !record.item.sessionRefs?.length && !record.item.slashCommandRanges?.length;
}

export function isPendingChatSend(record: DurableOutboxRecord): boolean {
  return !!record.chat && !record.suspended && !record.cancelRequested
    && (record.state === 'queued' || record.state === 'sending' || record.state === 'confirming');
}

export function beginOutboxBackgroundSend(record: OutboxSendIdentity, hold: () => () => void,
  requestWork: typeof beginBackgroundWork) {
  const key = keyFor(record);
  pending.get(key)?.end();
  const release = hold();
  const until = Date.now() + SEND_BUDGET_MS;
  let grant: Awaited<ReturnType<typeof beginBackgroundWork>> | undefined;
  const entry = { until, end };
  let timer = setTimeout(end, SEND_BUDGET_MS);
  function end() {
    if (pending.get(key) !== entry) return;
    pending.delete(key);
    clearTimeout(timer);
    release();
    grant?.end();
  }
  pending.set(key, entry);
  void requestWork(SEND_BUDGET_MS).then(work => {
    if (pending.get(key) !== entry) return work.end();
    grant = work;
    entry.until = Math.min(until, Date.now() + work.budgetMs);
    clearTimeout(timer);
    timer = setTimeout(end, Math.max(0, entry.until - Date.now()));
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
  const live = new Set(records.filter(isPendingPlainText).map(keyFor));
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
  return leftInBackground.has(keyFor(record)) && isPendingPlainText(record);
}

export function subscribeOutboxLeftInBackground(listener: () => void) {
  leftListeners.add(listener);
  return () => { leftListeners.delete(listener); };
}

export const getOutboxLeftInBackgroundVersion = () => leftVersion;
