import { useMemo, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isSharedTaskPeer } from '@cindy/device-link';
import { SESSION_ERROR_ATTENTION_TTL_MS } from '@cindy/maker-shared/session-activity';

import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
  withTransientRemoteRetry,
} from '@cindy/maker-shared/device-link-contract';

import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  acknowledgeRemoteSessionActivity,
  acknowledgeSharedTaskCompletion,
  getRemoteSessionActivity,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  readPersistedSessionAttentionDone,
  updatePersistedSessionAttentionDone,
} from './sessionAttentionPersistence';

export type AttentionKind = 'done' | 'awaiting' | 'error';

export type AttentionClearIntent = 'explicit' | 'passive';

type ViewedSource = {
  source: string | null;
  owner: DataOwnerGeneration;
  visible: boolean;
  deviceId: string | null;
};
const viewedSources = new Map<string, Set<ViewedSource>>();
const viewedSourceListeners = new Set<() => void>();
const activeViewedTokens = new Map<string, Set<symbol>>();
const manualUnreadHeldRows = new Set<string>();
const manualUnreadRemoteRows = new Set<string>();

function sessionAttentionRowKey(sessionId: string, deviceId?: string | null): string {
  return `${deviceId ?? ''}:${sessionId}`;
}

function isSessionCurrentlyViewed(sessionId: string, deviceId?: string | null): boolean {
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  if ((activeViewedTokens.get(rowKey)?.size ?? 0) > 0) return true;
  const normalizedDeviceId = deviceId || null;
  for (const entry of viewedSources.get(sessionId) ?? []) {
    if (
      entry.visible &&
      entry.deviceId === normalizedDeviceId &&
      isDataOwnerGenerationCurrent(entry.owner)
    ) {
      return true;
    }
  }
  return false;
}

export function registerActiveViewedSession(
  sessionId: string,
  deviceId?: string | null,
): () => void {
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  const token = Symbol('active-viewed-session');
  let tokens = activeViewedTokens.get(rowKey);
  if (!tokens) {
    tokens = new Set();
    activeViewedTokens.set(rowKey, tokens);
  }
  tokens.add(token);
  return () => {
    tokens.delete(token);
    if (tokens.size === 0) activeViewedTokens.delete(rowKey);
    if (!isSessionCurrentlyViewed(sessionId, deviceId)) {
      manualUnreadHeldRows.delete(rowKey);
    }
  };
}

export function isManualUnreadHeld(sessionId: string, deviceId?: string | null): boolean {
  return manualUnreadHeldRows.has(sessionAttentionRowKey(sessionId, deviceId));
}

export function releaseManualUnreadHold(sessionId: string, deviceId?: string | null): void {
  manualUnreadHeldRows.delete(sessionAttentionRowKey(sessionId, deviceId));
}

export function registerViewedSessionSource(
  sessionId: string,
  source: string | null,
  owner: DataOwnerGeneration,
  options?: { visible?: boolean; deviceId?: string | null },
) {
  const normalizedDeviceId = options?.deviceId || null;
  const visible = options?.visible !== false;
  const entries = viewedSources.get(sessionId) ?? new Set<ViewedSource>();
  const entry: ViewedSource = { source, owner, visible, deviceId: normalizedDeviceId };
  entries.add(entry);
  viewedSources.set(sessionId, entries);
  if (!visible && !isSessionCurrentlyViewed(sessionId, normalizedDeviceId)) {
    manualUnreadHeldRows.delete(sessionAttentionRowKey(sessionId, normalizedDeviceId));
  }
  for (const notify of viewedSourceListeners) notify();
  return () => {
    entries.delete(entry);
    if (entries.size === 0) viewedSources.delete(sessionId);
    if (!isSessionCurrentlyViewed(sessionId, normalizedDeviceId)) {
      manualUnreadHeldRows.delete(sessionAttentionRowKey(sessionId, normalizedDeviceId));
    }
    for (const notify of viewedSourceListeners) notify();
  };
}

function subscribeViewedSessionSource(notify: () => void) {
  viewedSourceListeners.add(notify);
  const unsubscribeOwner = subscribeDataOwnerGeneration(notify);
  return () => {
    viewedSourceListeners.delete(notify);
    unsubscribeOwner();
  };
}

export function useViewedSessionSource(sessionId: string | undefined): string | null | undefined {
  return useSyncExternalStore(subscribeViewedSessionSource, () => {
    if (!sessionId) return undefined;
    for (const entry of viewedSources.get(sessionId) ?? []) {
      if (isDataOwnerGenerationCurrent(entry.owner)) return entry.source;
    }
    return undefined;
  });
}

const listeners = new Set<() => void>();
const attentionMap = new Map<string, AttentionKind>();
const errorAttentionExpiresAt = new Map<string, number>();
const MAX_ERROR_EXPIRY_TIMER_MS = 2_147_483_647;
let errorExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let idSnapshot: ReadonlySet<string> = new Set();
let kindSnapshot: ReadonlyMap<string, AttentionKind> = new Map();
let manualUnreadRemoteRowKeySnapshot: ReadonlySet<string> = new Set();

function clearErrorExpiryTimer(): void {
  if (errorExpiryTimer === null) return;
  clearTimeout(errorExpiryTimer);
  errorExpiryTimer = null;
}

function expireStaleErrorAttention(now: number = Date.now()): void {
  clearErrorExpiryTimer();
  const expired: string[] = [];
  for (const [sessionId, expiresAt] of errorAttentionExpiresAt) {
    if (expiresAt <= now) expired.push(sessionId);
  }
  for (const sessionId of expired) {
    errorAttentionExpiresAt.delete(sessionId);
    if (attentionMap.get(sessionId) === 'error') {
      clearSessionAttention(sessionId, { intent: 'explicit' });
    }
  }
  scheduleErrorExpiryTimer();
}

function scheduleErrorExpiryTimer(): void {
  clearErrorExpiryTimer();
  if (errorAttentionExpiresAt.size === 0) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const expiresAt of errorAttentionExpiresAt.values()) {
    if (expiresAt < earliest) earliest = expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.min(MAX_ERROR_EXPIRY_TIMER_MS, Math.max(0, earliest - Date.now()));
  errorExpiryTimer = setTimeout(() => {
    errorExpiryTimer = null;
    expireStaleErrorAttention();
  }, delay);
}

function dropErrorExpiry(sessionId: string): void {
  if (!errorAttentionExpiresAt.delete(sessionId)) return;
  scheduleErrorExpiryTimer();
}

function emit(): void {
  idSnapshot = new Set(attentionMap.keys());
  kindSnapshot = new Map(attentionMap);
  manualUnreadRemoteRowKeySnapshot = new Set(manualUnreadRemoteRows);
  for (const l of listeners) l();
}

const hydratedAttentionOwners = new Set<string>();

function persistDoneState(sessionIds: Iterable<string>): void {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  if (!ownerId) return;
  const changes = new Map<string, boolean>();
  for (const sessionId of sessionIds) {
    changes.set(
      sessionId,
      attentionMap.get(sessionId) === 'done' && getSessionDeviceId(sessionId) === undefined,
    );
  }
  updatePersistedSessionAttentionDone(ownerId, changes);
}

export function hydrateSessionAttentionForOwner(ownerId: string | null): void {
  if (!ownerId || hydratedAttentionOwners.has(ownerId)) return;
  hydratedAttentionOwners.add(ownerId);
  let changed = false;
  for (const sessionId of readPersistedSessionAttentionDone(ownerId)) {
    if (attentionMap.has(sessionId)) continue;
    attentionMap.set(sessionId, 'done');
    changed = true;
  }
  if (changed) emit();
}

function markSystemAttention(sessionId: string): void {
  if (typeof window === 'undefined') return;
  const mark = window.electronAPI?.notificationMarkSessionAttention;
  if (!mark) return;
  void mark(sessionId).catch(() => undefined);
}

type RemoteReceiptClass = 'explicit-action' | 'passive';

const RECEIPT_CLASS_RANK: Record<RemoteReceiptClass, number> = {
  'explicit-action': 1,
  passive: 0,
};

interface PendingRemoteReceipt {
  receiptClass: RemoteReceiptClass;
  releaseGen: number;
  transportRetry?: { deviceId: string; era: number };
}
interface RemoteReceiptSyncGen {
  startedGen: number;
  completedGen: number;
}
const remoteReceiptReadySessionIds = new Set<string>();
const pendingRemoteReceipts = new Map<string, PendingRemoteReceipt>();
const remoteReceiptSyncGens = new Map<string, RemoteReceiptSyncGen>();

const pendingActivitySigSeen = new Map<string, string>();
const attentionEraBySession = new Map<string, number>();
const inflightReceiptSessions = new Map<string, {
  deviceId: string;
  era: number;
  ownsSuppression: boolean;
}>();
const receiptFlushSeqByDevice = new Map<string, number>();

const RECEIPT_SUPERSEDED = 'RECEIPT_SUPERSEDED';
const RECEIPT_TARGET_UNINDEXED = Symbol('RECEIPT_TARGET_UNINDEXED');

let remoteTerminalErrorProbe: ((sessionId: string) => boolean) | null = null;

export function setRemoteTerminalErrorProbe(probe: ((sessionId: string) => boolean) | null): void {
  remoteTerminalErrorProbe = probe;
}

function attentionEraOf(sessionId: string): number {
  return attentionEraBySession.get(sessionId) ?? 0;
}

function remoteActivitySigOf(sessionId: string, deviceId = getSessionDeviceId(sessionId)): string {
  const activity = getRemoteSessionActivity(sessionId, deviceId);
  if (!activity) return 'none';
  return `${activity.phase}\u0000${activity.attention ? 1 : 0}\u0000${activity.completionToken ?? ''}\u0000${activity.compactDetail}`;
}

function rebasePendingReceiptsOnNewAttention(
  changedDeviceId?: string,
  changedSessionId?: string,
): void {
  const watched = new Set([...pendingRemoteReceipts.keys(), ...inflightReceiptSessions.keys()]);
  for (const sessionId of watched) {
    if (changedSessionId && sessionId !== changedSessionId) continue;
    const deviceId = getSessionDeviceId(sessionId) ?? changedDeviceId;
    const attention = getRemoteSessionActivity(sessionId, deviceId)?.attention === true;
    const sig = remoteActivitySigOf(sessionId, deviceId);
    const prevSig = pendingActivitySigSeen.get(sessionId) ?? sig;
    if (attention && sig !== prevSig) {
      attentionEraBySession.set(sessionId, attentionEraOf(sessionId) + 1);
      const pending = pendingRemoteReceipts.get(sessionId);
      if (pending?.transportRetry) {
        pendingRemoteReceipts.delete(sessionId);
      } else if (pending?.receiptClass === 'explicit-action') {
        pendingRemoteReceipts.set(sessionId, {
          receiptClass: 'passive',
          releaseGen: syncGenOf(sessionId).startedGen + 1,
        });
      }
    }
    pendingActivitySigSeen.set(sessionId, sig);
  }
  for (const sessionId of [...pendingActivitySigSeen.keys()]) {
    if (!watched.has(sessionId)) {
      pendingActivitySigSeen.delete(sessionId);
      attentionEraBySession.delete(sessionId);
    }
  }
}

if (typeof window !== 'undefined') {
  subscribeRemoteSessionActivity(rebasePendingReceiptsOnNewAttention);
}

function syncGenOf(sessionId: string): RemoteReceiptSyncGen {
  let gen = remoteReceiptSyncGens.get(sessionId);
  if (!gen) {
    gen = { startedGen: 0, completedGen: 0 };
    remoteReceiptSyncGens.set(sessionId, gen);
  }
  return gen;
}

export function noteRemoteSessionSyncStarted(sessionId: string): number {
  const gen = syncGenOf(sessionId);
  gen.startedGen += 1;
  return gen.startedGen;
}

export function noteRemoteSessionSyncCompleted(sessionId: string, startToken: number): void {
  const gen = syncGenOf(sessionId);
  if (startToken > gen.completedGen) gen.completedGen = startToken;
  flushPendingRemoteReceipt(sessionId);
}

export function setRemoteReceiptDisplayReady(sessionId: string, ready: boolean): void {
  if (!ready) {
    remoteReceiptReadySessionIds.delete(sessionId);
    return;
  }
  remoteReceiptReadySessionIds.add(sessionId);
  flushPendingRemoteReceipt(sessionId);
}

function flushPendingRemoteReceipt(sessionId: string): void {
  const pending = pendingRemoteReceipts.get(sessionId);
  if (!pending) return;
  const deviceId = getSessionDeviceId(sessionId);
  if (deviceId === undefined) return;
  if (pending.transportRetry && remoteReceiptTargetState(sessionId, pending.transportRetry) === 'stale') {
    pendingRemoteReceipts.delete(sessionId);
    return;
  }
  if (pending.transportRetry && unresponsiveDevicesStore.has(deviceId)) return;
  const gen = syncGenOf(sessionId);
  if (pending.receiptClass === 'passive') {
    if (!pending.transportRetry && !remoteReceiptReadySessionIds.has(sessionId)) return;
    if (gen.completedGen < pending.releaseGen) return;
    const activity = getRemoteSessionActivity(sessionId, getSessionDeviceId(sessionId));
    const errorUnread = activity
      ? activity.phase === 'error' && activity.attention
      : remoteTerminalErrorProbe?.(sessionId) === true;
    if (errorUnread) return;
  }
  pendingRemoteReceipts.delete(sessionId);
  sendRemoteReceipt(sessionId, pending.receiptClass);
}

function remoteReceiptTargetState(sessionId: string, target: { deviceId: string; era: number }): 'current' | 'unindexed' | 'stale' {
  if (attentionEraOf(sessionId) !== target.era) return 'stale';
  const deviceId = getSessionDeviceId(sessionId);
  if (deviceId === undefined) return 'unindexed';
  return deviceId === target.deviceId ? 'current' : 'stale';
}

function sendRemoteReceipt(sessionId: string, receiptClass: RemoteReceiptClass): void {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return;
  if (isSharedTaskPeer(deviceId)) {
    acknowledgeSharedTaskCompletion(sessionId, deviceId);
    return;
  }
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  const owner = getDataOwnerGeneration();
  const flushSeqBefore = receiptFlushSeqByDevice.get(deviceId) ?? 0;
  const active = inflightReceiptSessions.get(sessionId);
  if (active?.ownsSuppression && active.deviceId === deviceId && active.era === attentionEraOf(sessionId)
    && !getRemoteSessionActivity(sessionId, deviceId)) return;
  const wireIntent: AttentionClearIntent = receiptClass === 'passive' ? 'passive' : 'explicit';
  const settleActivity = acknowledgeRemoteSessionActivity(sessionId, deviceId, wireIntent);
  const eraAtSend = attentionEraOf(sessionId);
  const attempt = { deviceId, era: eraAtSend, ownsSuppression: settleActivity !== undefined };
  inflightReceiptSessions.set(sessionId, attempt);
  pendingActivitySigSeen.set(sessionId, remoteActivitySigOf(sessionId, deviceId));
  const isCurrentAttempt = (): boolean => isDataOwnerGenerationCurrent(owner)
    && inflightReceiptSessions.get(sessionId) === attempt;
  const releaseInflight = (): boolean => {
    if (!isCurrentAttempt()) return false;
    inflightReceiptSessions.delete(sessionId);
    return true;
  };
  void withTransientRemoteRetry(() => {
    if (!isDataOwnerGenerationCurrent(owner)) {
      throw new Error('OWNER_CHANGED');
    }
    const target = remoteReceiptTargetState(sessionId, attempt);
    if (!isCurrentAttempt() || target === 'stale') {
      throw new Error(RECEIPT_SUPERSEDED);
    }
    if (target === 'unindexed') throw RECEIPT_TARGET_UNINDEXED;
    return invoke(deviceId, 'notification:clear-session-attention', [sessionId, wireIntent]);
  }).then(
    () => {
      if (!releaseInflight() || remoteReceiptTargetState(sessionId, attempt) === 'stale') return;
      settleActivity?.(true);
    },
    (err) => {
      if (!releaseInflight()) return;
      if (remoteReceiptTargetState(sessionId, attempt) === 'stale' || String(err).includes(RECEIPT_SUPERSEDED)) return;
      if (
        err !== RECEIPT_TARGET_UNINDEXED &&
        !isTransientRemoteError(err) &&
        !isDeviceUnresponsiveRemoteError(err)
      ) {
        settleActivity?.(formatRemoteError(err).includes('CHANNEL_NOT_ALLOWED'));
        return;
      }
      const prev = pendingRemoteReceipts.get(sessionId);
      if (prev && !prev.transportRetry) return;
      pendingRemoteReceipts.set(sessionId, {
        receiptClass:
          prev && RECEIPT_CLASS_RANK[prev.receiptClass] > RECEIPT_CLASS_RANK[receiptClass]
            ? prev.receiptClass
            : receiptClass,
        releaseGen: 0,
        transportRetry: { deviceId, era: eraAtSend },
      });
      if ((receiptFlushSeqByDevice.get(deviceId) ?? 0) !== flushSeqBefore && !unresponsiveDevicesStore.has(deviceId)) {
        flushPendingRemoteReceipt(sessionId);
      }
    },
  );
}

export function flushPendingRemoteReceiptsForDevice(deviceId: string): void {
  if (!deviceId || unresponsiveDevicesStore.has(deviceId)) return;
  receiptFlushSeqByDevice.set(deviceId, (receiptFlushSeqByDevice.get(deviceId) ?? 0) + 1);
  for (const sessionId of [...pendingRemoteReceipts.keys()]) {
    if (getSessionDeviceId(sessionId) === deviceId) {
      flushPendingRemoteReceipt(sessionId);
    }
  }
}

export function clearSystemSessionAttention(
  sessionId: string,
  intent: AttentionClearIntent = 'passive',
  deviceId?: string | null,
): void {
  const explicitDeviceId = deviceId || undefined;
  const indexedDeviceId = getSessionDeviceId(sessionId);
  const resolvedDeviceId = explicitDeviceId ?? indexedDeviceId;
  const rowKey = sessionAttentionRowKey(sessionId, resolvedDeviceId);
  if (intent === 'passive' && manualUnreadHeldRows.has(rowKey)) return;
  if (intent === 'explicit') manualUnreadHeldRows.delete(rowKey);
  if (typeof window === 'undefined') return;
  if (!explicitDeviceId || !attentionMap.has(sessionId)) {
    const clear = window.electronAPI?.notificationClearSessionAttention;
    if (clear) void clear(sessionId, intent).catch(() => undefined);
  }
  if (explicitDeviceId && indexedDeviceId && indexedDeviceId !== explicitDeviceId) return;
  const pending = pendingRemoteReceipts.get(sessionId);
  const knownRemote =
    indexedDeviceId !== undefined
    || pending !== undefined
    || inflightReceiptSessions.has(sessionId)
    || remoteReceiptReadySessionIds.has(sessionId)
    || remoteReceiptSyncGens.has(sessionId);
  if (!knownRemote) return;
  const receiptClass: RemoteReceiptClass = intent === 'explicit' ? 'explicit-action' : 'passive';
  const releaseGen = syncGenOf(sessionId).startedGen + 1;
  const retryState = pending?.transportRetry && remoteReceiptTargetState(sessionId, pending.transportRetry);
  if (intent === 'explicit' && indexedDeviceId === undefined) {
    inflightReceiptSessions.delete(sessionId);
  }
  const prev = retryState === 'stale' || (retryState === 'unindexed' && intent === 'explicit') ? undefined : pending;
  pendingRemoteReceipts.set(sessionId, {
    receiptClass:
      prev && RECEIPT_CLASS_RANK[prev.receiptClass] > RECEIPT_CLASS_RANK[receiptClass]
        ? prev.receiptClass
        : receiptClass,
    releaseGen: prev?.transportRetry ? prev.releaseGen : Math.max(prev?.releaseGen ?? 0, releaseGen),
    transportRetry: prev?.transportRetry,
  });
  if (!pendingActivitySigSeen.has(sessionId)) {
    pendingActivitySigSeen.set(sessionId, remoteActivitySigOf(sessionId));
  }
  flushPendingRemoteReceipt(sessionId);
}

function clearSystemAttention(
  sessionId: string,
  intent: AttentionClearIntent,
  deviceId?: string | null,
): void {
  clearSystemSessionAttention(sessionId, intent, deviceId);
}

export function subscribeSessionAttention(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSessionAttentionSnapshot(): ReadonlySet<string> {
  return idSnapshot;
}

export function getSessionAttentionKinds(): ReadonlyMap<string, AttentionKind> {
  return kindSnapshot;
}

export function getManualUnreadRemoteRowKeys(): ReadonlySet<string> {
  return manualUnreadRemoteRowKeySnapshot;
}

export function useManualUnreadRemoteRowKeys(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeSessionAttention,
    getManualUnreadRemoteRowKeys,
    getManualUnreadRemoteRowKeys,
  );
}

export function getSessionAttentionKind(
  sessionId: string,
  deviceId?: string | null,
): AttentionKind | undefined {
  if (deviceId) {
    return manualUnreadRemoteRows.has(sessionAttentionRowKey(sessionId, deviceId))
      ? 'done'
      : undefined;
  }
  return attentionMap.get(sessionId);
}

export function useSessionAttentionSnapshot(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeSessionAttention, getSessionAttentionSnapshot, getSessionAttentionSnapshot);
}

export function useSessionAttentionKinds(): ReadonlyMap<string, AttentionKind> {
  return useSyncExternalStore(subscribeSessionAttention, getSessionAttentionKinds, getSessionAttentionKinds);
}

export function useSessionAttentionKind(
  sessionId: string,
  deviceId?: string | null,
): AttentionKind | undefined {
  return useSyncExternalStore(
    subscribeSessionAttention,
    () => getSessionAttentionKind(sessionId, deviceId),
    () => getSessionAttentionKind(sessionId, deviceId),
  );
}

export function useSessionsAttentionKindMap(
  sessionIds: readonly string[],
): ReadonlyMap<string, AttentionKind> {
  const getSnapshot = (): string => {
    let key = '';
    for (const id of sessionIds) {
      const kind = attentionMap.get(id);
      if (kind) key += `${id}:${kind}|`;
    }
    return key;
  };
  const key = useSyncExternalStore(subscribeSessionAttention, getSnapshot, getSnapshot);
  return useMemo(() => {
    const map = new Map<string, AttentionKind>();
    for (const pair of key.split('|')) {
      if (!pair) continue;
      const sep = pair.lastIndexOf(':');
      map.set(pair.slice(0, sep), pair.slice(sep + 1) as AttentionKind);
    }
    return map;
  }, [key]);
}

export function hasSessionAttention(sessionId: string): boolean {
  return attentionMap.has(sessionId);
}

type GroupReply = { clientId: string; content: string };
const groupReplyAttention = new Map<string, GroupReply>();
const readGroupReplies = new WeakSet<GroupReply>();
subscribeDataOwnerGeneration(() => {
  groupReplyAttention.clear();
  manualUnreadHeldRows.clear();
  const hadRemoteManualUnread = manualUnreadRemoteRows.size > 0;
  manualUnreadRemoteRows.clear();
  errorAttentionExpiresAt.clear();
  clearErrorExpiryTimer();
  pendingRemoteReceipts.clear();
  remoteReceiptReadySessionIds.clear();
  remoteReceiptSyncGens.clear();
  attentionEraBySession.clear();
  inflightReceiptSessions.clear();
  pendingActivitySigSeen.clear();
  receiptFlushSeqByDevice.clear();
  if (hadRemoteManualUnread) emit();
});

export function acknowledgeGroupReply(sessionId: string, source: GroupReply): void {
  readGroupReplies.add(source);
  if (attentionMap.get(sessionId) === 'done' && groupReplyAttention.get(sessionId) === source) {
    clearSessionAttention(sessionId);
  }
}

export function addSessionAttention(
  sessionId: string,
  kind: AttentionKind = 'done',
  reply?: GroupReply,
  options?: { occurredAtMs?: number; expires?: false },
): void {
  if (reply && kind === 'done' && readGroupReplies.has(reply)) {
    if (!attentionMap.has(sessionId)) clearSystemAttention(sessionId, 'passive');
    return;
  }
  if (reply && kind === 'done' && !attentionMap.has(sessionId)) groupReplyAttention.set(sessionId, reply);
  else if (!reply || groupReplyAttention.get(sessionId) !== reply) groupReplyAttention.delete(sessionId);
  if (kind !== 'error' || options?.expires === false) {
    dropErrorExpiry(sessionId);
  } else if (attentionMap.get(sessionId) !== 'error' || errorAttentionExpiresAt.has(sessionId)) {
    const now = Date.now();
    if (options?.occurredAtMs !== undefined && Number.isFinite(options.occurredAtMs)) {
      const expiresAt = options.occurredAtMs + SESSION_ERROR_ATTENTION_TTL_MS;
      if (expiresAt <= now) {
        dropErrorExpiry(sessionId);
        if (attentionMap.get(sessionId) === 'error') clearSessionAttention(sessionId, { intent: 'explicit' });
        return;
      }
      errorAttentionExpiresAt.set(sessionId, expiresAt);
      scheduleErrorExpiryTimer();
    } else if (attentionMap.get(sessionId) !== 'error') {
      errorAttentionExpiresAt.set(sessionId, now + SESSION_ERROR_ATTENTION_TTL_MS);
      scheduleErrorExpiryTimer();
    }
  }
  if (attentionMap.get(sessionId) === kind) return;
  attentionMap.set(sessionId, kind);
  emit();
  markSystemAttention(sessionId);
  persistDoneState([sessionId]);
}

export function markSessionUnread(
  sessionId: string,
  options?: { deviceId?: string | null; holdWhileViewed?: boolean },
): boolean {
  if (!sessionId) return false;
  const deviceId = options?.deviceId || undefined;
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  if (deviceId) {
    if (manualUnreadRemoteRows.has(rowKey)) return false;
    if (options?.holdWhileViewed || isSessionCurrentlyViewed(sessionId, deviceId)) {
      manualUnreadHeldRows.add(rowKey);
    }
    if (getSessionDeviceId(sessionId) === deviceId) {
      pendingRemoteReceipts.delete(sessionId);
    }
    manualUnreadRemoteRows.add(rowKey);
    emit();
    return true;
  }
  if (attentionMap.has(sessionId)) return false;
  if (options?.holdWhileViewed || isSessionCurrentlyViewed(sessionId)) {
    manualUnreadHeldRows.add(rowKey);
  }
  pendingRemoteReceipts.delete(sessionId);
  addSessionAttention(sessionId, 'done');
  return true;
}

export function clearSessionAttention(
  sessionId: string,
  options: {
    intent?: AttentionClearIntent;
    deviceId?: string | null;
    releaseManualHold?: boolean;
  } = {},
): boolean {
  const intent = options.intent ?? 'passive';
  const deviceId = options.deviceId || undefined;
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  const releaseManualHold = options.releaseManualHold === true;
  if (deviceId) {
    if (intent === 'passive' && !releaseManualHold && manualUnreadHeldRows.has(rowKey)) {
      return false;
    }
    manualUnreadHeldRows.delete(rowKey);
    const removedRemoteUnread = manualUnreadRemoteRows.delete(rowKey);
    if (removedRemoteUnread) emit();
    if (intent === 'explicit') {
      clearSystemAttention(sessionId, intent, deviceId);
    }
    return removedRemoteUnread;
  }
  if (
    intent === 'passive' &&
    (attentionMap.get(sessionId) === 'error' ||
      (!releaseManualHold && manualUnreadHeldRows.has(rowKey)))
  ) {
    return false;
  }
  manualUnreadHeldRows.delete(rowKey);
  groupReplyAttention.delete(sessionId);
  dropErrorExpiry(sessionId);
  const removed = attentionMap.delete(sessionId);
  if (removed) emit();
  if (removed || intent === 'explicit') persistDoneState([sessionId]);
  if (removed || intent === 'explicit') {
    clearSystemAttention(sessionId, intent);
  }
  return removed;
}

export function applyMainSessionAttentionCleared(sessionId: string, intent: AttentionClearIntent): void {
  const rowKey = sessionAttentionRowKey(sessionId);
  if (intent === 'passive' && (attentionMap.get(sessionId) === 'error' || manualUnreadHeldRows.has(rowKey))) {
    return;
  }
  manualUnreadHeldRows.delete(rowKey);
  groupReplyAttention.delete(sessionId);
  dropErrorExpiry(sessionId);
  if (attentionMap.delete(sessionId)) emit();
  persistDoneState([sessionId]);
}

function parseAttentionClearedPayload(
  payload: unknown,
): { sessionId: string; intent: AttentionClearIntent } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { sessionId, intent } = payload as { sessionId?: unknown; intent?: unknown };
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  return { sessionId, intent: intent === 'explicit' ? 'explicit' : 'passive' };
}

const unsubscribeMainAttentionCleared = (() => {
  if (typeof window === 'undefined') return null;
  const subscribe = window.electronAPI?.onSessionAttentionCleared;
  if (!subscribe) return null;
  return subscribe((payload: unknown) => {
    const parsed = parseAttentionClearedPayload(payload);
    if (!parsed) return;
    applyMainSessionAttentionCleared(parsed.sessionId, parsed.intent);
  });
})();

const unsubscribeErrorExpiryWake = (() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const onWake = () => {
    if (document.visibilityState === 'hidden') return;
    if (errorAttentionExpiresAt.size > 0) expireStaleErrorAttention();
  };
  window.addEventListener('focus', onWake);
  document.addEventListener('visibilitychange', onWake);
  return () => {
    window.removeEventListener('focus', onWake);
    document.removeEventListener('visibilitychange', onWake);
  };
})();

if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(() => {
    unsubscribeMainAttentionCleared?.();
    unsubscribeErrorExpiryWake?.();
    clearErrorExpiryTimer();
  });
}

export function clearSessionAttentionMany(
  sessionIds: Iterable<string>,
  options: {
    intent?: AttentionClearIntent;
    deviceId?: string | null;
    releaseManualHold?: boolean;
  } = {},
): number {
  const intent = options.intent ?? 'passive';
  const deviceId = options.deviceId || undefined;
  const releaseManualHold = options.releaseManualHold === true;
  let changed = 0;
  let errorExpiryRemoved = false;
  const bridgeSessionIds: string[] = [];
  for (const sessionId of sessionIds) {
    const rowKey = sessionAttentionRowKey(sessionId, deviceId);
    if (deviceId) {
      if (intent === 'passive' && !releaseManualHold && manualUnreadHeldRows.has(rowKey)) {
        continue;
      }
      manualUnreadHeldRows.delete(rowKey);
      const removed = manualUnreadRemoteRows.delete(rowKey);
      if (removed) changed += 1;
      if (intent === 'explicit') bridgeSessionIds.push(sessionId);
      continue;
    }
    if (intent === 'passive' && attentionMap.get(sessionId) === 'error') continue;
    if (intent === 'passive' && !releaseManualHold && manualUnreadHeldRows.has(rowKey)) {
      continue;
    }
    manualUnreadHeldRows.delete(rowKey);
    groupReplyAttention.delete(sessionId);
    if (errorAttentionExpiresAt.delete(sessionId)) errorExpiryRemoved = true;
    const removed = attentionMap.delete(sessionId);
    if (removed) changed += 1;
    if (removed || intent === 'explicit') bridgeSessionIds.push(sessionId);
  }
  if (errorExpiryRemoved) scheduleErrorExpiryTimer();
  if (changed > 0) emit();
  if (!deviceId && bridgeSessionIds.length > 0) persistDoneState(bridgeSessionIds);
  for (const sessionId of bridgeSessionIds) clearSystemAttention(sessionId, intent, deviceId);
  return changed;
}
