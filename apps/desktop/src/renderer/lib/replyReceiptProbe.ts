import { continuousCollectionEnabled, recordContinuousCollection } from './continuousCollection';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { parsePerformanceReplyReceipt } from '../../shared/performanceReplyReceipt';

type Pending = { sessionId: string; persistId: string; receivedAt: number };
let streamOperation = 0;
type StreamBatch = { operationId: string; sessionId: string; persistId: string; firstAt: number; lastAt: number;
  deltaCount: number; storeBatchCount: number };
const MAX_TRACKED = 512;
const MAX_AGE_MS = 120_000;
const pending = new Map<string, Pending>();
const seen = new Map<string, number>();
const streamIngress = new Map<string, StreamBatch>();
const streamReady = new Map<string, StreamBatch>();
// Delivery receipts are consumed by DOM commits. Parse provenance must survive
// that consumption for the same persisted message's final render, without keeping
// text or reviving receipts. Only real ingress populates this bounded owner map.
const streamParseOwners = new Map<string, { operationId: string; lastAt: number }>();
let scopeKey = '';

const key = (sessionId: string, persistId: string) => JSON.stringify([sessionId, persistId]);
const finalIngress = new Map<string, { receivedAt: number; row: WeakRef<Element> }>();
function liveReplyRow(persistId: string): Element | null {
  const rows = document.querySelectorAll(`[data-scroll-container] [data-message-client-id="${CSS.escape(persistId)}"]`);
  if (rows.length !== 1 || rows[0].closest('[data-message-placeholder],[aria-hidden="true"]')) return null;
  return rows[0];
}
const currentOwner = () => {
  const owner = getDataOwnerGeneration();
  const receiptApi = window.electronAPI?.performanceTrace;
  // The optional getter keeps old preload/test doubles usable. Production preload
  // returns null when stopped, so stale pending DOM work cannot cross recordings.
  const recordingId = receiptApi?.replyReceiptRecordingId?.();
  const next = JSON.stringify([owner.dataOwnerId, owner.generation, recordingId ?? null]);
  if (scopeKey !== next) {
    scopeKey = next;
    finalIngress.clear(); pending.clear(); seen.clear(); streamIngress.clear(); streamReady.clear(); streamParseOwners.clear();
  }
  return owner.dataOwnerId !== null
    && (continuousCollectionEnabled('D11','desktop.stream') || receiptApi?.replyReceiptRecordingId === undefined || recordingId !== null);
};
const send = (value: Parameters<NonNullable<typeof window.electronAPI.performanceTrace.replyReceipt>>[0]): boolean => {
  try { return window.electronAPI?.performanceTrace?.replyReceipt?.(value) === true; }
  catch { return false; } // Performance diagnostics must not affect a reply.
};
const prune = () => {
  const cutoff = performance.now() - MAX_AGE_MS;
  for (const [id, entry] of pending) if (entry.receivedAt < cutoff) pending.delete(id);
  for (const [id, at] of seen) if (at < cutoff) seen.delete(id);
  for (const [id, entry] of streamIngress) if (entry.lastAt < cutoff) streamIngress.delete(id);
  for (const [id, entry] of streamReady) if (entry.lastAt < cutoff) streamReady.delete(id);
  for (const [id, entry] of streamParseOwners) if (entry.lastAt < cutoff) streamParseOwners.delete(id);
};

/** Counts only nonempty live text deltas; no reply content is kept. */
export function noteReplyStreamDeltaIngress(sessionId: string, persistId: string): void {
  if (!currentOwner() || !parsePerformanceReplyReceipt({ stage: 'ingress', sessionId, persistId })) return;
  prune();
  const id = key(sessionId, persistId);
  const at = performance.now();
  const entry = streamIngress.get(id);
  if (entry) { entry.lastAt = at; entry.deltaCount += 1; }
  else if (streamIngress.size < MAX_TRACKED)
    streamIngress.set(id, { operationId: streamReady.get(id)?.operationId ?? streamParseOwners.get(id)?.operationId ?? `stream:${Math.trunc(performance.timeOrigin)}:${++streamOperation}`, sessionId, persistId, firstAt: at, lastAt: at,
      deltaCount: 1, storeBatchCount: 0 });
  const accepted = streamIngress.get(id);
  if (accepted && continuousCollectionEnabled('D11','desktop.stream')) {
    streamParseOwners.delete(id);
    streamParseOwners.set(id, { operationId: accepted.operationId, lastAt: at });
    if (streamParseOwners.size > MAX_TRACKED) streamParseOwners.delete(streamParseOwners.keys().next().value!);
  }
  recordContinuousCollection('stream.recv', { operationId: streamIngress.get(id)?.operationId, sessionId, persistId, count: 1 });
}

/** Called only after the matching text batch has been applied to the chat store. */
export function noteReplyStreamBatchApplied(sessionId: string, persistId: string | undefined): void {
  if (!persistId || !currentOwner()) return;
  const id = key(sessionId, persistId);
  const batch = streamIngress.get(id);
  if (!batch) return;
  recordContinuousCollection('stream.flush', { operationId: batch.operationId, durationMs: performance.now()-batch.firstAt, count: batch.deltaCount });
  streamIngress.delete(id);
  const ready = streamReady.get(id);
  if (ready) {
    ready.lastAt = batch.lastAt;
    ready.deltaCount += batch.deltaCount;
    ready.storeBatchCount += 1;
  } else if (streamReady.size < MAX_TRACKED)
    streamReady.set(id, { ...batch, storeBatchCount: 1 });
}

function noteReplyStreamDomCommitted(sessionId: string, persistId: string): void {
  if (!currentOwner()) return;
  const id = key(sessionId, persistId);
  const batch = streamReady.get(id);
  if (!batch) return;
  streamReady.delete(id);
  const at = performance.now();
  const oldestAgeMs = at - batch.firstAt;
  const latestAgeMs = at - batch.lastAt;
  if (oldestAgeMs < 0 || oldestAgeMs > MAX_AGE_MS || latestAgeMs < 0) return;
  recordContinuousCollection('stream.dom-proxy', { operationId: batch.operationId, durationMs: oldestAgeMs, latestAgeMs, count: batch.deltaCount, batchCount: batch.storeBatchCount });
  const recordingId=window.electronAPI?.performanceTrace?.replyReceiptRecordingId?.();
  if(recordingId)send({stage:'stream-commit',recordingId,sessionId,persistId,oldestAgeMs,latestAgeMs,
    deltaCount:batch.deltaCount,storeBatchCount:batch.storeBatchCount});
  try {
    window.electronAPI?.performanceTrace?.events?.([{
      at: performance.timeOrigin + batch.firstAt,
      kind: 'reply-stream', label: 'reply.stream.dom_commit', durationMs: oldestAgeMs,
      deltaCount: batch.deltaCount, storeBatchCount: batch.storeBatchCount,
      latestAgeMs,
    }]);
  } catch { /* Diagnostics must not affect chat rendering. */ }
}

function noteReplyStreamSkipped(sessionId: string, persistId: string,
  reason: 'hidden' | 'offscreen' | 'unmounted'): void {
  if (!currentOwner()) return;
  const id = key(sessionId, persistId);
  const batch = streamReady.get(id);
  if (!batch) return;
  streamReady.delete(id);
  recordContinuousCollection('stream.skipped', { operationId: batch.operationId, count: batch.deltaCount });
  try {
    window.electronAPI?.performanceTrace?.events?.([{
      at: performance.timeOrigin + performance.now(), kind: 'reply-stream',
      label: `reply.stream.skipped_${reason}`, durationMs: 0, latestAgeMs: 0,
      deltaCount: batch.deltaCount, storeBatchCount: batch.storeBatchCount,
    }]);
  } catch { /* Diagnostics must not affect chat rendering. */ }
}

/** Called only after makerChatStore accepts a local live text event for the current owner. */
export function noteReplyTextIngress(sessionId: string, persistId: string): void {
  if (!currentOwner()) return;
  const receipt = parsePerformanceReplyReceipt({ stage: 'ingress', sessionId, persistId });
  if (!receipt || receipt.stage !== 'ingress') return;
  prune();
  const id = key(sessionId, persistId);
  if (seen.has(id) || seen.size >= MAX_TRACKED) return;
  if (!send(receipt)) return;
  const at = performance.now();
  seen.set(id, at);
  pending.set(id, { sessionId, persistId, receivedAt: at });
}

/** Final-text ingress and this row's React layout effect share the document clock. */
export function noteFinalReplyIngress(sessionId: string, persistId: string): void {
  if (!currentOwner()) return;
  const at = performance.now();
  for (const [id, item] of finalIngress) if (at - item.receivedAt > MAX_AGE_MS) finalIngress.delete(id);
  if (finalIngress.size >= MAX_TRACKED) return;
  const row = liveReplyRow(persistId);
  if (!row) return;
  const id = key(sessionId, persistId);
  const recordingId = window.electronAPI?.performanceTrace?.replyReceiptRecordingId?.();
  if (recordingId && send({ stage: 'final-ingress', recordingId, sessionId, persistId })) finalIngress.set(id, { receivedAt: at, row: new WeakRef(row) });
}

export function hasFinalReplyIngress(sessionId: string, persistId: string): boolean {
  return finalIngress.size > 0 && window.electronAPI?.performanceTrace?.replyReceiptActive?.() === true
    && finalIngress.has(key(sessionId, persistId));
}

export function noteFinalReplyLayout(sessionId: string, persistId: string): void {
  const at = performance.now();
  if (!currentOwner()) return;
  const id = key(sessionId, persistId);
  const pendingFinal = finalIngress.get(id);
  if (!pendingFinal) return;
  finalIngress.delete(id);
  const start = pendingFinal.receivedAt;
  const row = pendingFinal.row.deref();
  if (at - start > MAX_AGE_MS || !row?.isConnected || liveReplyRow(persistId) !== row) return;
  const recordingId = window.electronAPI?.performanceTrace?.replyReceiptRecordingId?.();
  if (!recordingId) return;
  send({ stage: 'final-layout', recordingId, sessionId, persistId, rendererLagMs: at - start,
    commitEpochMs: performance.timeOrigin + at });
}

/** Only keys from current, live ingress can be considered for a DOM commit receipt. */
export function pendingReplyCommitIds(sessionId: string): string[] {
  if (!currentOwner()) return [];
  prune();
  return [...pending.values()].filter(item => item.sessionId === sessionId).map(item => item.persistId);
}

export function noteReplyDomCommitted(sessionId: string, persistId: string): void {
  if (!currentOwner()) return;
  const id = key(sessionId, persistId);
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  const rendererLagMs = performance.now() - entry.receivedAt;
  const receipt = parsePerformanceReplyReceipt({ stage: 'dom-commit', sessionId, persistId, rendererLagMs });
  if (receipt && receipt.stage === 'dom-commit') send(receipt);
}

/** Called in MessageStream's layout commit; a placeholder or off-viewport row is not evidence. */
export function reportReplyRowsCommittedInViewport(sessionId: string, scrollRoot: HTMLElement | null): void {
  if (!scrollRoot) return;
  const ids = new Set([...pendingReplyCommitIds(sessionId),
    ...[...streamReady.values()].filter(item => item.sessionId === sessionId).map(item => item.persistId)]);
  if (ids.size === 0) return;
  const viewport = scrollRoot.getBoundingClientRect();
  if (viewport.width <= 0 || viewport.height <= 0) {
    for (const persistId of ids) noteReplyStreamSkipped(sessionId, persistId, 'offscreen');
    return;
  }
  for (const persistId of ids) {
    const row = scrollRoot.querySelector<HTMLElement>(
      `[data-message-client-id="${CSS.escape(persistId)}"]`,
    );
    if (!row) { noteReplyStreamSkipped(sessionId, persistId, 'unmounted'); continue; }
    if (row.closest('[data-message-placeholder], [aria-hidden="true"]')) {
      noteReplyStreamSkipped(sessionId, persistId, 'hidden');
      continue;
    }
    const rect = row.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= viewport.top
      || rect.top >= viewport.bottom || rect.right <= viewport.left || rect.left >= viewport.right) {
      noteReplyStreamSkipped(sessionId, persistId, 'offscreen');
      continue;
    }
    noteReplyDomCommitted(sessionId, persistId);
    noteReplyStreamDomCommitted(sessionId, persistId);
  }
}

/** Reuses accepted ingress identity; no session/message identifiers cross collection IPC. */
export function noteReplyStreamStage(sessionId: string, persistId: string | undefined,
  name: 'stream.enqueue' | 'stream.store' | 'stream.terminal', durationMs?: number): void {
  if (!persistId || !currentOwner()) return;
  const batch = streamIngress.get(key(sessionId,persistId)) ?? streamReady.get(key(sessionId,persistId));
  if (batch || name === 'stream.terminal') recordContinuousCollection(name, { operationId: batch?.operationId, durationMs, terminal: name === 'stream.terminal' });
}

export function replyStreamOperation(sessionId: string | undefined, persistId: string | undefined): string | undefined {
  if (!sessionId || !persistId || !continuousCollectionEnabled('D11','desktop.stream') || !currentOwner()) return;
  prune();
  const id = key(sessionId,persistId);
  return (streamIngress.get(id) ?? streamReady.get(id) ?? streamParseOwners.get(id))?.operationId;
}
