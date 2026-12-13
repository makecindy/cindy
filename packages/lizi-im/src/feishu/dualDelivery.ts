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
}

export type DualDeliveryDecision =
  | {
      kind: 'dispatch';
      commitUnpairedFlat?: () => boolean;
      isUnpairedFlatTakenOver?: () => boolean;
      abandonUnpairedFlat?: () => void;
      commitTopic?: () => boolean;
      abandonTopic?: () => void;
      retryAdmission?: () => void;
    }
  | { kind: 'suppress-main-copy' };

interface RecentFlatRecord {
  ts: number;
  state: 'pending' | 'committed' | 'taken-over' | 'abandoned';
}

const dual_SLOT = Symbol('feishu.dual');
function createDualState() {
  return {
    pending: new Map<string, PendingLogicalSend>(),
    topicLookups: new Map<string, Set<Promise<void>>>(),
    recentThreads: new Map<string, number>(),
    recentFlats: new Map<string, RecentFlatRecord>(),
    topicLeases: new Map<string, RecentFlatRecord>(),
    confirmed: new Map<string, number>(),
  };
}
const S = () => scopeSlot(dual_SLOT, createDualState);

export type LogicalSendIdentity = Omit<DualDeliveryInput, 'messageId' | 'threadId'>;

export function logicalSendKey(input: LogicalSendIdentity): string | null {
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

export function trackDualDeliveryTopicLookup(input: LogicalSendIdentity): (() => void) | undefined {
  const key = logicalSendKey(input);
  if (!key) return;
  const lookups = S().topicLookups.get(key) ?? new Set<Promise<void>>();
  S().topicLookups.set(key, lookups);
  const { promise, resolve } = Promise.withResolvers<void>();
  lookups.add(promise);
  return () => {
    lookups.delete(promise);
    if (!lookups.size && S().topicLookups.get(key) === lookups) S().topicLookups.delete(key);
    resolve();
  };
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

function rememberRecentFlat(key: string, now: number): RecentFlatRecord {
  const rec: RecentFlatRecord = { ts: now, state: 'pending' };
  S().recentFlats.delete(key);
  S().recentFlats.set(key, rec);
  pruneRecentFlats(now);
  return rec;
}

function commitUnpairedFlatRoute(key: string, rec: RecentFlatRecord): boolean {
  if (rec.state === 'taken-over' || rec.state === 'abandoned') return false;
  if (rec.state === 'committed') return true;
  rec.state = 'committed';
  rec.ts = Date.now();
  if (S().recentFlats.get(key) === rec) {
    S().recentFlats.delete(key);
    S().recentFlats.set(key, rec);
    pruneRecentFlats(rec.ts);
  }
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

function rememberTopicLease(key: string, now: number): RecentFlatRecord {
  const rec: RecentFlatRecord = { ts: now, state: 'pending' };
  S().topicLeases.delete(key);
  S().topicLeases.set(key, rec);
  pruneTopicLeases(now);
  return rec;
}

function commitTopicRoute(key: string, rec: RecentFlatRecord): boolean {
  if (rec.state !== 'pending') return false;
  rec.state = 'committed';
  rec.ts = Date.now();
  if (S().topicLeases.get(key) === rec) {
    S().topicLeases.delete(key);
    S().topicLeases.set(key, rec);
    pruneTopicLeases(rec.ts);
  }
  return true;
}

function abandonTopicRoute(key: string, rec: RecentFlatRecord): void {
  if (rec.state !== 'pending') return;
  rec.state = 'abandoned';
  rec.ts = Date.now();
  if (S().topicLeases.get(key) === rec) {
    S().topicLeases.delete(key);
    S().topicLeases.set(key, rec);
    pruneTopicLeases(rec.ts);
  }
}

function retryAdmission(key: string, lease: RecentFlatRecord): void {
  if (S().topicLeases.get(key) !== lease && S().recentFlats.get(key) !== lease) return;
  if (S().topicLeases.get(key) === lease) S().topicLeases.delete(key);
  if (S().recentFlats.get(key) === lease) S().recentFlats.delete(key);
  S().confirmed.delete(key);
  S().recentThreads.delete(key);
}

function topicRouteCallbacks(
  key: string,
  existingLease?: RecentFlatRecord,
): { commitTopic: () => boolean; abandonTopic: () => void; retryAdmission: () => void } {
  const existing = existingLease ?? S().topicLeases.get(key);
  const lease =
    existing?.state === 'pending' || existing?.state === 'committed'
      ? existing
      : rememberTopicLease(key, Date.now());
  return {
    commitTopic: () => commitTopicRoute(key, lease),
    abandonTopic: () => abandonTopicRoute(key, lease),
    retryAdmission: () => retryAdmission(key, lease),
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
}

function pruneConfirmed(now: number): void {
  for (const [key, ts] of S().confirmed) {
    if (now - ts <= CONFIRMED_TTL_MS && S().confirmed.size <= MAX_CONFIRMED) break;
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
  if (entry.threadMessageId) rememberRecent(S().recentThreads, key, now);
  else if (entry.flatMessageIds.size > 0) entry.flatLease = rememberRecentFlat(key, now);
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
  const settle = () => {
    if (S().pending.get(key) !== entry) return;
    S().pending.delete(key);
    settleUnpairedPending(key, entry);
  };
  const entry: PendingLogicalSend = {
    threadMessageId: null,
    flatMessageIds: new Set(),
    decision,
    resolveDecision,
    timer: setTimeout(() => {
      const lookups = entry.threadMessageId ? undefined : S().topicLookups.get(key);
      if (lookups?.size) void Promise.all(lookups).then(settle);
      else settle();
    }, PAIR_WINDOW_MS),
  };
  S().pending.set(key, entry);
  prunePending();
  return entry;
}

function confirmLogicalSend(key: string, now: number): void {
  S().confirmed.delete(key);
  S().confirmed.set(key, now);
  pruneConfirmed(now);
}

function confirmPair(key: string, entry: PendingLogicalSend): void {
  if (S().pending.get(key) === entry) S().pending.delete(key);
  clearTimeout(entry.timer);
  const now = Date.now();
  if (entry.threadMessageId) rememberRecent(S().recentThreads, key, now);
  confirmLogicalSend(key, now);
  entry.resolveDecision(true);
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
  if (S().confirmed.has(key)) {
    if (input.threadId) {
      const lease = S().topicLeases.get(key);
      if (lease?.state === 'pending') {
        return dispatchRoute(topicRouteCallbacks(key, lease));
      }
    }
    return { kind: 'suppress-main-copy' };
  }
  if (input.threadId && S().topicLeases.get(key)?.state === 'committed') {
    return { kind: 'suppress-main-copy' };
  }
  if (!input.threadId && S().recentThreads.has(key)) {
    S().recentThreads.delete(key);
    confirmLogicalSend(key, now);
    return { kind: 'suppress-main-copy' };
  }
  const recentFlat = S().recentFlats.get(key);
  if (input.threadId && recentFlat) {
    if (recentFlat.state === 'committed' || recentFlat.state === 'taken-over') {
      confirmLogicalSend(key, now);
      rememberRecent(S().recentThreads, key, now);
      return { kind: 'suppress-main-copy' };
    }
    recentFlat.state = 'taken-over';
    recentFlat.ts = now;
    S().recentFlats.delete(key);
    S().recentFlats.set(key, recentFlat);
    confirmLogicalSend(key, now);
    rememberRecent(S().recentThreads, key, now);
    return dispatchRoute(topicRouteCallbacks(key));
  }
  if (!input.threadId && recentFlat) {
    if (recentFlat.state === 'abandoned') {
      S().recentFlats.delete(key);
    } else {
      return { kind: 'suppress-main-copy' };
    }
  }

  let entry = S().pending.get(key);
  if (!entry) entry = createPending(key);

  if (input.threadId) {
    entry.threadMessageId ??= input.messageId;
    if (entry.flatMessageIds.size > 0) confirmPair(key, entry);
    return dispatchRoute(topicRouteCallbacks(key));
  }

  entry.flatMessageIds.add(input.messageId);
  if (entry.threadMessageId && entry.threadMessageId !== input.messageId) {
    confirmPair(key, entry);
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
        retryAdmission: () => retryAdmission(key, lease),
      })
    : dispatchRoute();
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
  S().topicLookups.clear();
  S().recentThreads.clear();
  S().recentFlats.clear();
  S().topicLeases.clear();
  S().confirmed.clear();
}
