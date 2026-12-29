import { createHash } from 'node:crypto';
import { scopeSlot } from './moduleScope.js';

const PAIR_WINDOW_MS = 1_000;
const LATE_COPY_TTL_MS = 25_000;
const CONFIRMED_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_PENDING = 512;
const MAX_RECENT = 1_000;
const MAX_CONFIRMED = 2_000;

interface PendingLogicalSend {
  threadMessageId: string | null;
  flatMessageIds: Set<string>;
  flatAbandonCallbacks: Array<() => void>;
  decision: Promise<boolean>;
  resolveDecision: (confirmed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  flatLease?: RecentFlatRecord;
}

export interface DualDeliveryInput {
  appId: string;
  chatId: string;
  senderOpenId: string;
  createTime: string;
  messageType: string;
  rawContent: string;
  messageId: string;
  threadId: string;
  onSuppressedAbandon?: () => void;
}

export type DualDeliveryDecision =
  | {
      kind: 'dispatch';
      commitUnpairedFlat?: () => boolean;
      isUnpairedFlatTakenOver?: () => boolean;
      abandonUnpairedFlat?: () => void;
      commitTopic?: () => boolean;
      abandonTopic?: () => void;
      detachTopicHolder?: () => void;
    }
  | { kind: 'suppress-main-copy' };

interface RecentFlatRecord {
  ts: number;
  state: 'pending' | 'committed' | 'taken-over' | 'abandoned';
  suppressedAbandonCallbacks: Array<() => void>;
}

interface TopicLeaseRecord {
  appId: string;
  ts: number;
  state: 'pending' | 'committed' | 'abandoned';
  holders: Set<symbol>;
  abandonRequested: boolean;
  suppressedAbandonCallbacks: Array<() => void>;
}

interface ConfirmedRecord {
  ts: number;
  committed: boolean;
}

const dual_SLOT = Symbol('feishu.dual');
function createDualState() {
  return {
    pending: new Map<string, PendingLogicalSend>(),
    recentThreads: new Map<string, number>(),
    recentFlats: new Map<string, RecentFlatRecord>(),
    topicLeases: new Map<string, TopicLeaseRecord>(),
    confirmed: new Map<string, ConfirmedRecord>(),
  };
}
const S = () => scopeSlot(dual_SLOT, createDualState);

function logicalSendKey(input: DualDeliveryInput): string | null {
  if (!input.createTime) return null;
  return createHash('sha256')
    .update(input.appId)
    .update('\0')
    .update(input.chatId)
    .update('\0')
    .update(input.senderOpenId)
    .update('\0')
    .update(input.createTime)
    .update('\0')
    .update(input.messageType)
    .update('\0')
    .update(input.rawContent)
    .digest('hex');
}

function invokeCallbacks(callbacks: Array<() => void>): void {
  const list = callbacks.splice(0, callbacks.length);
  for (const cb of list) {
    try {
      cb();
    } catch {
      continue;
    }
  }
}

function pruneTtlMap(map: Map<string, number>, now: number): void {
  for (const [key, ts] of map) {
    if (now - ts <= LATE_COPY_TTL_MS && map.size <= MAX_RECENT) break;
    map.delete(key);
  }
}

function rememberRecent(map: Map<string, number>, key: string, now: number): void {
  map.delete(key);
  map.set(key, now);
  pruneTtlMap(map, now);
}

function pruneRecentFlats(now: number): void {
  for (const [key, rec] of S().recentFlats) {
    if (rec.state === 'pending') continue;
    if (now - rec.ts > LATE_COPY_TTL_MS) {
      S().recentFlats.delete(key);
    }
  }
  if (S().recentFlats.size <= MAX_RECENT) return;
  for (const [key, rec] of S().recentFlats) {
    if (S().recentFlats.size <= MAX_RECENT) break;
    if (rec.state === 'pending') continue;
    S().recentFlats.delete(key);
  }
}

function rememberRecentFlat(
  key: string,
  now: number,
  suppressedAbandonCallbacks: Array<() => void> = [],
): RecentFlatRecord {
  const rec: RecentFlatRecord = {
    ts: now,
    state: 'pending',
    suppressedAbandonCallbacks: [...suppressedAbandonCallbacks],
  };
  S().recentFlats.delete(key);
  S().recentFlats.set(key, rec);
  pruneRecentFlats(now);
  return rec;
}

function clearPendingEntry(key: string, decisionValue: boolean): void {
  const entry = S().pending.get(key);
  if (!entry) return;
  S().pending.delete(key);
  clearTimeout(entry.timer);
  entry.resolveDecision(decisionValue);
}

function commitUnpairedFlatRoute(key: string, rec: RecentFlatRecord): boolean {
  if (rec.state === 'taken-over' || rec.state === 'abandoned') return false;
  if (rec.state === 'committed') return true;
  if (S().confirmed.get(key)?.committed) return false;
  if (S().topicLeases.get(key)?.state === 'committed') return false;
  rec.state = 'committed';
  rec.ts = Date.now();
  rec.suppressedAbandonCallbacks.length = 0;
  if (S().recentFlats.get(key) === rec) {
    S().recentFlats.delete(key);
    S().recentFlats.set(key, rec);
    pruneRecentFlats(rec.ts);
  }
  const activeTopic = S().topicLeases.get(key);
  if (activeTopic?.state === 'pending') {
    activeTopic.state = 'abandoned';
    activeTopic.ts = rec.ts;
    activeTopic.abandonRequested = false;
    activeTopic.holders.clear();
    activeTopic.suppressedAbandonCallbacks.length = 0;
    pruneTopicLeases(rec.ts);
  }
  clearPendingEntry(key, true);
  confirmLogicalSend(key, rec.ts, true);
  return true;
}

function isUnpairedFlatTakenOver(rec: RecentFlatRecord): boolean {
  return rec.state === 'taken-over';
}

function pruneTopicLeases(now: number): void {
  for (const [key, rec] of S().topicLeases) {
    if (rec.state === 'pending') continue;
    if (now - rec.ts > LATE_COPY_TTL_MS) S().topicLeases.delete(key);
  }
  if (S().topicLeases.size <= MAX_RECENT) return;
  for (const [key, rec] of S().topicLeases) {
    if (S().topicLeases.size <= MAX_RECENT) break;
    if (rec.state === 'pending') continue;
    S().topicLeases.delete(key);
  }
}

function rememberTopicLease(key: string, now: number, appId: string): TopicLeaseRecord {
  const rec: TopicLeaseRecord = {
    appId,
    ts: now,
    state: 'pending',
    holders: new Set(),
    abandonRequested: false,
    suppressedAbandonCallbacks: [],
  };
  S().topicLeases.delete(key);
  S().topicLeases.set(key, rec);
  pruneTopicLeases(now);
  return rec;
}

function attachSuppressedCallbackToTopic(key: string, cb?: () => void): void {
  if (!cb) return;
  const lease = S().topicLeases.get(key);
  if (lease?.state === 'pending') {
    lease.suppressedAbandonCallbacks.push(cb);
  }
}

function finalizeAbandonedTopicLease(key: string, rec: TopicLeaseRecord): void {
  rec.state = 'abandoned';
  rec.ts = Date.now();
  rec.abandonRequested = false;
  rec.holders.clear();
  S().topicLeases.delete(key);
  S().topicLeases.set(key, rec);
  pruneTopicLeases(rec.ts);

  const confirmed = S().confirmed.get(key);
  if (confirmed && !confirmed.committed) {
    S().confirmed.delete(key);
  }
  S().recentThreads.delete(key);
  const recentFlat = S().recentFlats.get(key);
  if (recentFlat?.state === 'taken-over') {
    S().recentFlats.delete(key);
  }
  const pendingEntry = S().pending.get(key);
  if (pendingEntry?.threadMessageId) {
    const callbacks = pendingEntry.flatAbandonCallbacks.splice(0, pendingEntry.flatAbandonCallbacks.length);
    clearPendingEntry(key, false);
    invokeCallbacks(callbacks);
  }
  invokeCallbacks(rec.suppressedAbandonCallbacks);
}

function commitTopicRoute(key: string, rec: TopicLeaseRecord, holder: symbol): boolean {
  if (rec.state !== 'pending') return false;
  if (!rec.holders.has(holder)) return false;
  if (S().topicLeases.get(key) !== rec) return false;
  if (S().confirmed.get(key)?.committed) return false;
  if (S().recentFlats.get(key)?.state === 'committed') return false;
  rec.state = 'committed';
  rec.ts = Date.now();
  rec.abandonRequested = false;
  rec.holders.clear();
  rec.suppressedAbandonCallbacks.length = 0;
  S().topicLeases.delete(key);
  S().topicLeases.set(key, rec);
  pruneTopicLeases(rec.ts);
  const activeFlat = S().recentFlats.get(key);
  if (activeFlat?.state === 'pending') {
    activeFlat.state = 'taken-over';
    activeFlat.ts = rec.ts;
    activeFlat.suppressedAbandonCallbacks.length = 0;
  }
  clearPendingEntry(key, true);
  confirmLogicalSend(key, rec.ts, true);
  return true;
}

function detachTopicRouteHolder(key: string, rec: TopicLeaseRecord, holder: symbol): void {
  if (rec.state !== 'pending') return;
  if (!rec.holders.has(holder)) return;
  if (S().topicLeases.get(key) !== rec) return;
  rec.holders.delete(holder);
  if (rec.holders.size === 0 && rec.abandonRequested) {
    finalizeAbandonedTopicLease(key, rec);
  }
}

function abandonTopicRoute(key: string, rec: TopicLeaseRecord, holder: symbol): void {
  if (rec.state !== 'pending') return;
  if (!rec.holders.has(holder)) return;
  if (S().topicLeases.get(key) !== rec) return;
  rec.holders.delete(holder);
  rec.abandonRequested = true;
  if (rec.holders.size > 0) return;
  finalizeAbandonedTopicLease(key, rec);
}

function topicRouteCallbacks(
  key: string,
  appId: string,
  existingLease?: TopicLeaseRecord,
  inheritedCallbacks?: Array<() => void>,
): {
  commitTopic: () => boolean;
  abandonTopic: () => void;
  detachTopicHolder: () => void;
} {
  const existing = existingLease ?? S().topicLeases.get(key);
  const lease =
    existing?.state === 'pending' || existing?.state === 'committed'
      ? existing
      : rememberTopicLease(key, Date.now(), appId);
  const holder = Symbol('feishu.dual.topicHolder');
  if (lease.state === 'pending') {
    lease.holders.add(holder);
    lease.abandonRequested = false;
    if (inheritedCallbacks && inheritedCallbacks.length > 0) {
      lease.suppressedAbandonCallbacks.push(...inheritedCallbacks);
    }
  }
  return {
    commitTopic: () => commitTopicRoute(key, lease, holder),
    abandonTopic: () => abandonTopicRoute(key, lease, holder),
    detachTopicHolder: () => detachTopicRouteHolder(key, lease, holder),
  };
}

function abandonUnpairedFlatRoute(key: string, rec: RecentFlatRecord): void {
  if (rec.state !== 'pending') return;
  rec.state = 'abandoned';
  rec.ts = Date.now();
  if (S().recentFlats.get(key) === rec) {
    S().recentFlats.delete(key);
    S().recentFlats.set(key, rec);
    pruneRecentFlats(rec.ts);
  }
  invokeCallbacks(rec.suppressedAbandonCallbacks);
}

function pruneConfirmed(now: number): void {
  for (const [key, rec] of S().confirmed) {
    if (now - rec.ts <= CONFIRMED_TTL_MS && S().confirmed.size <= MAX_CONFIRMED) break;
    S().confirmed.delete(key);
  }
}

function dispatchRoute(
  extra: Omit<Extract<DualDeliveryDecision, { kind: 'dispatch' }>, 'kind'> = {},
): DualDeliveryDecision {
  return {
    kind: 'dispatch',
    ...extra,
  };
}

function settleUnpairedPending(key: string, entry: PendingLogicalSend): void {
  const now = Date.now();
  if (entry.threadMessageId) {
    rememberRecent(S().recentThreads, key, now);
  } else if (entry.flatMessageIds.size > 0) {
    const callbacks = entry.flatAbandonCallbacks.splice(0, entry.flatAbandonCallbacks.length);
    entry.flatLease = rememberRecentFlat(key, now, callbacks);
  }
  entry.resolveDecision(false);
}

function prunePending(): void {
  while (S().pending.size > MAX_PENDING) {
    const oldestKey = S().pending.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    const entry = S().pending.get(oldestKey);
    S().pending.delete(oldestKey);
    if (entry) {
      clearTimeout(entry.timer);
      settleUnpairedPending(oldestKey, entry);
    }
  }
}

function createPending(key: string): PendingLogicalSend {
  let resolveDecision!: (confirmed: boolean) => void;
  const decision = new Promise<boolean>((resolve) => {
    resolveDecision = resolve;
  });
  const entry: PendingLogicalSend = {
    threadMessageId: null,
    flatMessageIds: new Set(),
    flatAbandonCallbacks: [],
    decision,
    resolveDecision,
    timer: setTimeout(() => {
      if (S().pending.get(key) !== entry) return;
      S().pending.delete(key);
      settleUnpairedPending(key, entry);
    }, PAIR_WINDOW_MS),
  };
  S().pending.set(key, entry);
  prunePending();
  return entry;
}

function confirmLogicalSend(key: string, now: number, committed = false): void {
  const existing = S().confirmed.get(key);
  const nextCommitted = committed || existing?.committed === true;
  S().confirmed.delete(key);
  S().confirmed.set(key, { ts: now, committed: nextCommitted });
  pruneConfirmed(now);
}

function confirmPair(key: string, entry: PendingLogicalSend): Array<() => void> {
  if (S().pending.get(key) === entry) S().pending.delete(key);
  clearTimeout(entry.timer);
  const now = Date.now();
  if (entry.threadMessageId) rememberRecent(S().recentThreads, key, now);
  confirmLogicalSend(key, now, false);
  const callbacks = entry.flatAbandonCallbacks.splice(0, entry.flatAbandonCallbacks.length);
  entry.resolveDecision(true);
  return callbacks;
}

export async function coordinateDualDelivery(
  input: DualDeliveryInput,
): Promise<DualDeliveryDecision> {
  const key = logicalSendKey(input);
  if (!key) return { kind: 'dispatch' };

  const now = Date.now();
  pruneTtlMap(S().recentThreads, now);
  pruneRecentFlats(now);
  pruneTopicLeases(now);
  pruneConfirmed(now);

  const confirmed = S().confirmed.get(key);
  if (confirmed) {
    if (!confirmed.committed) {
      const lease = S().topicLeases.get(key);
      if (input.threadId && lease?.state === 'pending') {
        return dispatchRoute(topicRouteCallbacks(key, input.appId, lease));
      }
      if (!input.threadId && lease?.state === 'pending') {
        attachSuppressedCallbackToTopic(key, input.onSuppressedAbandon);
      }
    }
    return { kind: 'suppress-main-copy' };
  }
  if (input.threadId && S().topicLeases.get(key)?.state === 'committed') {
    return { kind: 'suppress-main-copy' };
  }
  if (!input.threadId && S().recentThreads.has(key)) {
    S().recentThreads.delete(key);
    confirmLogicalSend(key, now, false);
    attachSuppressedCallbackToTopic(key, input.onSuppressedAbandon);
    return { kind: 'suppress-main-copy' };
  }
  const recentFlat = S().recentFlats.get(key);
  if (input.threadId && recentFlat) {
    if (recentFlat.state === 'committed' || recentFlat.state === 'taken-over') {
      confirmLogicalSend(key, now, recentFlat.state === 'committed');
      rememberRecent(S().recentThreads, key, now);
      return { kind: 'suppress-main-copy' };
    }
    const inherited = recentFlat.suppressedAbandonCallbacks.splice(
      0,
      recentFlat.suppressedAbandonCallbacks.length,
    );
    recentFlat.state = 'taken-over';
    recentFlat.ts = now;
    S().recentFlats.delete(key);
    S().recentFlats.set(key, recentFlat);
    confirmLogicalSend(key, now, false);
    rememberRecent(S().recentThreads, key, now);
    return dispatchRoute(topicRouteCallbacks(key, input.appId, undefined, inherited));
  }
  if (!input.threadId && recentFlat) {
    if (recentFlat.state === 'abandoned') {
      S().recentFlats.delete(key);
    } else {
      if (recentFlat.state === 'pending' && input.onSuppressedAbandon) {
        recentFlat.suppressedAbandonCallbacks.push(input.onSuppressedAbandon);
      } else if (recentFlat.state === 'taken-over') {
        attachSuppressedCallbackToTopic(key, input.onSuppressedAbandon);
      }
      return { kind: 'suppress-main-copy' };
    }
  }

  let entry = S().pending.get(key);
  if (!entry) entry = createPending(key);

  if (input.threadId) {
    entry.threadMessageId ??= input.messageId;
    const inherited = entry.flatMessageIds.size > 0 ? confirmPair(key, entry) : undefined;
    return dispatchRoute(topicRouteCallbacks(key, input.appId, undefined, inherited));
  }

  entry.flatMessageIds.add(input.messageId);
  if (input.onSuppressedAbandon) {
    entry.flatAbandonCallbacks.push(input.onSuppressedAbandon);
  }
  if (entry.threadMessageId && entry.threadMessageId !== input.messageId) {
    const callbacks = confirmPair(key, entry);
    const lease = S().topicLeases.get(key);
    if (lease?.state === 'pending' && callbacks.length > 0) {
      lease.suppressedAbandonCallbacks.push(...callbacks);
    }
    return { kind: 'suppress-main-copy' };
  }

  if (await entry.decision) return { kind: 'suppress-main-copy' };
  if (entry.flatMessageIds.values().next().value !== input.messageId) {
    return { kind: 'suppress-main-copy' };
  }
  const lease = entry.flatLease;
  return lease
    ? dispatchRoute({
        commitUnpairedFlat: () => commitUnpairedFlatRoute(key, lease),
        isUnpairedFlatTakenOver: () => isUnpairedFlatTakenOver(lease),
        abandonUnpairedFlat: () => abandonUnpairedFlatRoute(key, lease),
      })
    : dispatchRoute();
}

export function abandonDetachedTopicLeases(filter: { appId: string }): void {
  for (const [key, rec] of [...S().topicLeases.entries()]) {
    if (rec.state !== 'pending') continue;
    if (rec.holders.size > 0) continue;
    if (rec.appId !== filter.appId) continue;
    finalizeAbandonedTopicLease(key, rec);
  }
}

export function pendingTopicLeaseCountForTest(): number {
  let count = 0;
  for (const rec of S().topicLeases.values()) {
    if (rec.state === 'pending') count += 1;
  }
  return count;
}

export function resetDualDeliveryForTest(): void {
  for (const entry of S().pending.values()) {
    clearTimeout(entry.timer);
    entry.resolveDecision(false);
  }
  S().pending.clear();
  S().recentThreads.clear();
  S().recentFlats.clear();
  S().topicLeases.clear();
  S().confirmed.clear();
}
