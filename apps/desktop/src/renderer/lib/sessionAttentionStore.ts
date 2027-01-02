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
  applyRemoteSessionActivity,
  clearRemoteSessionActivitySuppression,
  getRemoteSessionActivity,
  rollbackOptimisticRemoteSessionActivity,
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
const localManualUnreadTokens = new Map<string, string>();
const localManualUnreadRequestIds = new Map<string, number>();
const inflightReceiptPromises = new Map<string, Promise<unknown>>();
const inflightMarkUnreadPromises = new Map<string, Promise<string | undefined>>();
let optimisticManualUnreadSeq = 0;
let localManualUnreadRequestSeq = 0;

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
      if (pendingWindowsRemoteConfirm.get(sessionId)?.deviceId === (deviceId || undefined)) {
        pendingWindowsRemoteConfirm.delete(sessionId);
      }
    }
  };
}

export function isDeviceSessionViewed(deviceId: string): boolean {
  const rowPrefix = sessionAttentionRowKey('', deviceId);
  for (const rowKey of activeViewedTokens.keys()) {
    if (rowKey.startsWith(rowPrefix)) return true;
  }
  for (const entries of viewedSources.values()) {
    for (const entry of entries) {
      if (entry.visible && entry.deviceId === deviceId && isDataOwnerGenerationCurrent(entry.owner)) return true;
    }
  }
  return false;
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
const completionListeners = new Set<(sessionId: string) => void>();
const attentionMap = new Map<string, AttentionKind>();
const errorAttentionExpiresAt = new Map<string, number>();
const MAX_ERROR_EXPIRY_TIMER_MS = 2_147_483_647;
let errorExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let idSnapshot: ReadonlySet<string> = new Set();
let kindSnapshot: ReadonlyMap<string, AttentionKind> = new Map();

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
  const listManualUnread = typeof window !== 'undefined'
    ? window.electronAPI?.notificationListManualUnread
    : undefined;
  if (!listManualUnread) return;
  const owner = getDataOwnerGeneration();
  void listManualUnread()
    .then((sessionIds) => {
      if (!Array.isArray(sessionIds) || !isDataOwnerGenerationCurrent(owner) || owner.dataOwnerId !== ownerId) {
        return;
      }
      const added: string[] = [];
      for (const sessionId of sessionIds) {
        if (typeof sessionId !== 'string' || !sessionId || attentionMap.has(sessionId)) continue;
        attentionMap.set(sessionId, 'done');
        added.push(sessionId);
      }
      if (added.length > 0) {
        emit();
        persistDoneState(added);
      }
    })
    .catch(() => undefined);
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
  transportRetry?: { deviceId: string; era: number; expectedCompletionToken?: string };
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
const pendingWindowsRemoteConfirm = new Map<string, {
  deviceId: string;
  completionToken: string;
  era: number;
  mode: 'deferred-send' | 'pending-local-dismiss';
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
  const watched = new Set([...pendingRemoteReceipts.keys(), ...inflightReceiptSessions.keys(), ...pendingWindowsRemoteConfirm.keys()]);
  for (const sessionId of watched) {
    if (changedSessionId && sessionId !== changedSessionId) continue;
    const deviceId = getSessionDeviceId(sessionId) ?? changedDeviceId;
    const attention = getRemoteSessionActivity(sessionId, deviceId)?.attention === true;
    const sig = remoteActivitySigOf(sessionId, deviceId);
    const prevSig = pendingActivitySigSeen.get(sessionId) ?? sig;
    if (attention && sig !== prevSig) {
      attentionEraBySession.set(sessionId, attentionEraOf(sessionId) + 1);
      pendingWindowsRemoteConfirm.delete(sessionId);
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

function handleRemoteActivityChanged(
  changedDeviceId?: string,
  changedSessionId?: string,
): void {
  if (changedDeviceId && changedSessionId) {
    const phase = getRemoteSessionActivity(changedSessionId, changedDeviceId)?.phase;
    if (phase === 'running') {
      manualUnreadHeldRows.delete(sessionAttentionRowKey(changedSessionId, changedDeviceId));
    }
  }
  rebasePendingReceiptsOnNewAttention(changedDeviceId, changedSessionId);
}

if (typeof window !== 'undefined') {
  subscribeRemoteSessionActivity(handleRemoteActivityChanged);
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
  sendRemoteReceipt(
    sessionId,
    pending.receiptClass,
    pending.transportRetry?.expectedCompletionToken,
  );
}

function remoteReceiptTargetState(sessionId: string, target: { deviceId: string; era: number }): 'current' | 'unindexed' | 'stale' {
  if (attentionEraOf(sessionId) !== target.era) return 'stale';
  const deviceId = getSessionDeviceId(sessionId);
  if (deviceId === undefined) return 'unindexed';
  return deviceId === target.deviceId ? 'current' : 'stale';
}

const OPTIMISTIC_MANUAL_UNREAD_PREFIX = 'manual-pending:';

function sendExplicitDirectRemoteClear(
  sessionId: string,
  deviceId: string,
  intent: AttentionClearIntent,
): void {
  if (isSharedTaskPeer(deviceId)) {
    acknowledgeSharedTaskCompletion(sessionId, deviceId);
    return;
  }
  const owner = getDataOwnerGeneration();
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  const currentActivity = getRemoteSessionActivity(sessionId, deviceId);
  const rawToken =
    currentActivity?.phase === 'completed' ? currentActivity.completionToken : undefined;
  const expectedCompletionToken =
    rawToken && !rawToken.startsWith(OPTIMISTIC_MANUAL_UNREAD_PREFIX) ? rawToken : undefined;
  let settleActivity = acknowledgeRemoteSessionActivity(sessionId, deviceId, intent);
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  const priorMark = inflightMarkUnreadPromises.get(rowKey);
  const dispatch = (token?: string) =>
    invoke(
      deviceId,
      'notification:clear-session-attention',
      token ? [sessionId, intent, token] : [sessionId, intent],
    );
  const promise = priorMark
    ? priorMark.catch(() => undefined).then((confirmedToken) => {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (
          !expectedCompletionToken &&
          confirmedToken &&
          getRemoteSessionActivity(sessionId, deviceId)?.completionToken === confirmedToken
        ) {
          settleActivity = acknowledgeRemoteSessionActivity(sessionId, deviceId, intent) ?? settleActivity;
        }
        return dispatch(expectedCompletionToken ?? confirmedToken);
      })
    : dispatch(expectedCompletionToken);
  const run = promise.then(
    () => {
      if (isDataOwnerGenerationCurrent(owner)) settleActivity?.(true);
    },
    (err) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      settleActivity?.(formatRemoteError(err).includes('CHANNEL_NOT_ALLOWED'));
    },
  );
  inflightReceiptPromises.set(rowKey, run);
  void run.finally(() => {
    if (inflightReceiptPromises.get(rowKey) === run) {
      inflightReceiptPromises.delete(rowKey);
    }
  });
}

function sendRemoteReceipt(
  sessionId: string,
  receiptClass: RemoteReceiptClass,
  retryExpectedCompletionToken?: string,
): void {
  const deviceId = getSessionDeviceId(sessionId);
  if (!deviceId) return;
  if (isSharedTaskPeer(deviceId)) {
    acknowledgeSharedTaskCompletion(sessionId, deviceId);
    return;
  }
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  const owner = getDataOwnerGeneration();
  const rowKey = sessionAttentionRowKey(sessionId, deviceId);
  const flushSeqBefore = receiptFlushSeqByDevice.get(deviceId) ?? 0;
  const active = inflightReceiptSessions.get(sessionId);
  if (!pendingWindowsRemoteConfirm.has(sessionId) && active?.ownsSuppression && active.deviceId === deviceId && active.era === attentionEraOf(sessionId)
    && !getRemoteSessionActivity(sessionId, deviceId)) return;
  const wireIntent: AttentionClearIntent = receiptClass === 'passive' ? 'passive' : 'explicit';
  const deferredConfirm = pendingWindowsRemoteConfirm.get(sessionId);
  if (
    deferredConfirm &&
    (deferredConfirm.deviceId !== deviceId || deferredConfirm.era !== attentionEraOf(sessionId))
  ) {
    pendingWindowsRemoteConfirm.delete(sessionId);
  } else if (
    deferredConfirm &&
    wireIntent === 'passive' &&
    window.electronAPI?.platform === 'win32' &&
    document.hasFocus() &&
    remoteReceiptReadySessionIds.has(sessionId) &&
    isSessionCurrentlyViewed(sessionId, deviceId)
  ) {
    pendingWindowsRemoteConfirm.delete(sessionId);
    const replayFlag = deferredConfirm.mode === 'pending-local-dismiss'
      ? { confirmDeferred: true }
      : { reportCleared: true };
    const replayOwner = getDataOwnerGeneration();
    void invoke(
      deviceId,
      'notification:clear-session-attention',
      [sessionId, 'passive', deferredConfirm.completionToken, replayFlag],
    ).then((res) => {
      if (!isDataOwnerGenerationCurrent(replayOwner)) return;
      if (deferredConfirm.era !== attentionEraOf(sessionId)) return;
      if (getSessionDeviceId(sessionId) !== deviceId) return;
      const r = res && typeof res === 'object' ? (res as { deferred?: unknown; pendingForegroundDismiss?: unknown }) : null;
      if (r?.deferred === true) {
        pendingWindowsRemoteConfirm.set(sessionId, deferredConfirm);
      } else if (r?.pendingForegroundDismiss === true) {
        pendingWindowsRemoteConfirm.set(sessionId, { ...deferredConfirm, mode: 'pending-local-dismiss' });
      }
    }).catch(() => undefined);
    return;
  }
  const currentActivity = getRemoteSessionActivity(sessionId, deviceId);
  const rawToken =
    currentActivity?.phase === 'completed'
      ? currentActivity.completionToken
      : retryExpectedCompletionToken;
  let effectiveCompletionToken =
    rawToken && !rawToken.startsWith(OPTIMISTIC_MANUAL_UNREAD_PREFIX) ? rawToken : undefined;
  let settleActivity = acknowledgeRemoteSessionActivity(sessionId, deviceId, wireIntent);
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
  const priorMark = inflightMarkUnreadPromises.get(rowKey);
  const run = withTransientRemoteRetry(() => {
    const attemptInvoke = (token?: string) => {
      if (!isDataOwnerGenerationCurrent(owner)) {
        throw new Error('OWNER_CHANGED');
      }
      const target = remoteReceiptTargetState(sessionId, attempt);
      if (!isCurrentAttempt() || target === 'stale') {
        throw new Error(RECEIPT_SUPERSEDED);
      }
      if (target === 'unindexed') throw RECEIPT_TARGET_UNINDEXED;
      const confirmRead = !!token && wireIntent === 'passive' && window.electronAPI?.platform === 'win32'
        && document.hasFocus() && remoteReceiptReadySessionIds.has(sessionId)
        && isSessionCurrentlyViewed(sessionId, deviceId);
      return invoke(
        deviceId,
        'notification:clear-session-attention',
        confirmRead
          ? [sessionId, wireIntent, token, { reportCleared: true }]
          : token ? [sessionId, wireIntent, token] : [sessionId, wireIntent],
      );
    };
    if (priorMark) {
      return priorMark.catch(() => undefined).then((confirmedToken) => {
        if (!effectiveCompletionToken && confirmedToken) {
          effectiveCompletionToken = confirmedToken;
          if (
            isCurrentAttempt() &&
            getSessionDeviceId(sessionId) === deviceId &&
            getRemoteSessionActivity(sessionId, deviceId)?.completionToken === confirmedToken
          ) {
            settleActivity =
              acknowledgeRemoteSessionActivity(sessionId, deviceId, wireIntent) ?? settleActivity;
            attempt.ownsSuppression = settleActivity !== undefined;
            attempt.era = attentionEraOf(sessionId);
            pendingActivitySigSeen.set(sessionId, remoteActivitySigOf(sessionId, deviceId));
          }
        }
        return attemptInvoke(effectiveCompletionToken);
      });
    }
    return attemptInvoke(effectiveCompletionToken);
  }).then(
    (res) => {
      if (!releaseInflight() || remoteReceiptTargetState(sessionId, attempt) === 'stale') return;
      const r = res && typeof res === 'object' ? (res as { deferred?: unknown; pendingForegroundDismiss?: unknown }) : null;
      if (effectiveCompletionToken && wireIntent === 'passive' && r?.deferred === true) {
        pendingWindowsRemoteConfirm.set(sessionId, {
          deviceId,
          completionToken: effectiveCompletionToken,
          era: attempt.era,
          mode: 'deferred-send',
        });
      } else if (effectiveCompletionToken && wireIntent === 'passive' && r?.pendingForegroundDismiss === true) {
        pendingWindowsRemoteConfirm.set(sessionId, {
          deviceId,
          completionToken: effectiveCompletionToken,
          era: attempt.era,
          mode: 'pending-local-dismiss',
        });
      }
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
        transportRetry: {
          deviceId,
          era: attempt.era,
          ...(effectiveCompletionToken ? { expectedCompletionToken: effectiveCompletionToken } : {}),
        },
      });
      if ((receiptFlushSeqByDevice.get(deviceId) ?? 0) !== flushSeqBefore && !unresponsiveDevicesStore.has(deviceId)) {
        flushPendingRemoteReceipt(sessionId);
      }
    },
  );
  inflightReceiptPromises.set(rowKey, run);
  void run.finally(() => {
    if (inflightReceiptPromises.get(rowKey) === run) {
      inflightReceiptPromises.delete(rowKey);
    }
  });
}

export function hasPendingRemoteReceiptRetry(deviceId: string): boolean {
  for (const pending of pendingRemoteReceipts.values()) {
    if (pending.transportRetry?.deviceId === deviceId) return true;
  }
  return false;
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
  options?: { dismissReadCompletions?: boolean; expectedCompletionToken?: string },
): void {
  const explicitDeviceId = deviceId || undefined;
  const indexedDeviceId = getSessionDeviceId(sessionId);
  const resolvedDeviceId = explicitDeviceId ?? indexedDeviceId;
  const rowKey = sessionAttentionRowKey(sessionId, resolvedDeviceId);
  if (intent === 'passive' && manualUnreadHeldRows.has(rowKey)) return;
  if (intent === 'explicit') manualUnreadHeldRows.delete(rowKey);
  if (typeof window === 'undefined') return;
  if (!explicitDeviceId) {
    const clear = window.electronAPI?.notificationClearSessionAttention;
    if (clear) {
      const request = options?.dismissReadCompletions && indexedDeviceId === undefined
        ? clear(sessionId, intent, options.expectedCompletionToken, { dismissReadCompletions: true })
        : clear(sessionId, intent);
      void request.catch(() => undefined);
    }
  }
  if (explicitDeviceId && indexedDeviceId !== explicitDeviceId) {
    if (intent === 'explicit' || getRemoteSessionActivity(sessionId, explicitDeviceId)?.attention) {
      sendExplicitDirectRemoteClear(sessionId, explicitDeviceId, intent);
    }
    return;
  }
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
  options?: { dismissReadCompletions?: boolean; expectedCompletionToken?: string },
): void {
  clearSystemSessionAttention(sessionId, intent, deviceId, options);
}

export function subscribeSessionCompletion(listener: (sessionId: string) => void): () => void {
  completionListeners.add(listener);
  return () => { completionListeners.delete(listener); };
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

export function getSessionAttentionKind(
  sessionId: string,
  deviceId?: string | null,
): AttentionKind | undefined {
  if (deviceId) return undefined;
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
  localManualUnreadTokens.clear();
  localManualUnreadRequestIds.clear();
  inflightReceiptPromises.clear();
  inflightMarkUnreadPromises.clear();
  errorAttentionExpiresAt.clear();
  clearErrorExpiryTimer();
  pendingRemoteReceipts.clear();
  remoteReceiptReadySessionIds.clear();
  remoteReceiptSyncGens.clear();
  attentionEraBySession.clear();
  inflightReceiptSessions.clear();
  pendingWindowsRemoteConfirm.clear();
  pendingActivitySigSeen.clear();
  receiptFlushSeqByDevice.clear();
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
  if (kind === 'done') {
    for (const listener of completionListeners) listener(sessionId);
  }
  if (attentionMap.get(sessionId) === kind) return;
  localManualUnreadRequestIds.delete(sessionId);
  localManualUnreadTokens.delete(sessionId);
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
    if (getRemoteSessionActivity(sessionId, deviceId) !== undefined) return false;
    const hold = Boolean(options?.holdWhileViewed || isSessionCurrentlyViewed(sessionId, deviceId));
    if (hold) manualUnreadHeldRows.add(rowKey);
    attentionEraBySession.set(sessionId, attentionEraOf(sessionId) + 1);
    pendingWindowsRemoteConfirm.delete(sessionId);
    if (getSessionDeviceId(sessionId) === deviceId) {
      pendingRemoteReceipts.delete(sessionId);
    }
    clearRemoteSessionActivitySuppression(sessionId, deviceId);
    const optimisticToken = `${OPTIMISTIC_MANUAL_UNREAD_PREFIX}${++optimisticManualUnreadSeq}`;
    applyRemoteSessionActivity(deviceId, {
      sessionId,
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: optimisticToken,
      completionNotification: 'silent',
    });
    const invoke = typeof window !== 'undefined' ? window.electronAPI?.deviceLink?.invoke : undefined;
    if (invoke) {
      const owner = getDataOwnerGeneration();
      const priorClear = inflightReceiptPromises.get(rowKey);
      const run = (async (): Promise<string | undefined> => {
        if (priorClear) await priorClear.catch(() => undefined);
        if (!isDataOwnerGenerationCurrent(owner)) return undefined;
        if (getRemoteSessionActivity(sessionId, deviceId)?.completionToken !== optimisticToken) return undefined;
        try {
          const raw = await invoke(deviceId, 'notification:mark-session-unread', [sessionId]);
          if (!isDataOwnerGenerationCurrent(owner)) return undefined;
          const result =
            raw && typeof raw === 'object'
              ? (raw as { marked?: unknown; completionToken?: unknown })
              : null;
          if (result?.marked === false) {
            if (rollbackOptimisticRemoteSessionActivity(sessionId, deviceId, optimisticToken)) {
              manualUnreadHeldRows.delete(rowKey);
            }
            return undefined;
          }
          const confirmedToken =
            typeof result?.completionToken === 'string' && result.completionToken.length > 0
              ? result.completionToken
              : undefined;
          if (
            confirmedToken &&
            getRemoteSessionActivity(sessionId, deviceId)?.completionToken === optimisticToken
          ) {
            applyRemoteSessionActivity(deviceId, {
              sessionId,
              phase: 'completed',
              attention: true,
              compactDetail: '',
              completionToken: confirmedToken,
              completionNotification: 'silent',
            });
          }
          return confirmedToken;
        } catch {
          if (!isDataOwnerGenerationCurrent(owner)) return undefined;
          if (rollbackOptimisticRemoteSessionActivity(sessionId, deviceId, optimisticToken)) {
            manualUnreadHeldRows.delete(rowKey);
          }
          return undefined;
        }
      })();
      inflightMarkUnreadPromises.set(rowKey, run);
      void run.finally(() => {
        if (inflightMarkUnreadPromises.get(rowKey) === run) {
          inflightMarkUnreadPromises.delete(rowKey);
        }
      });
    }
    return true;
  }
  if (attentionMap.has(sessionId)) return false;
  const requestId = ++localManualUnreadRequestSeq;
  localManualUnreadRequestIds.set(sessionId, requestId);
  localManualUnreadTokens.delete(sessionId);
  if (options?.holdWhileViewed || isSessionCurrentlyViewed(sessionId)) {
    manualUnreadHeldRows.add(rowKey);
  }
  pendingRemoteReceipts.delete(sessionId);
  attentionMap.set(sessionId, 'done');
  emit();
  persistDoneState([sessionId]);
  const markUnread =
    typeof window !== 'undefined' ? window.electronAPI?.notificationMarkSessionUnread : undefined;
  if (markUnread) {
    const owner = getDataOwnerGeneration();
    void markUnread(sessionId)
      .then((result) => {
        if (
          !isDataOwnerGenerationCurrent(owner) ||
          localManualUnreadRequestIds.get(sessionId) !== requestId
        ) {
          return;
        }
        if (result?.marked === false) {
          localManualUnreadRequestIds.delete(sessionId);
          manualUnreadHeldRows.delete(rowKey);
          localManualUnreadTokens.delete(sessionId);
          if (attentionMap.delete(sessionId)) emit();
          persistDoneState([sessionId]);
          return;
        }
        if (
          typeof result?.completionToken === 'string' &&
          result.completionToken.length > 0 &&
          attentionMap.get(sessionId) === 'done'
        ) {
          localManualUnreadTokens.set(sessionId, result.completionToken);
        }
      })
      .catch(() => {
        if (
          !isDataOwnerGenerationCurrent(owner) ||
          localManualUnreadRequestIds.get(sessionId) !== requestId
        ) {
          return;
        }
        localManualUnreadRequestIds.delete(sessionId);
        manualUnreadHeldRows.delete(rowKey);
        localManualUnreadTokens.delete(sessionId);
        if (attentionMap.delete(sessionId)) emit();
        persistDoneState([sessionId]);
      });
  } else {
    markSystemAttention(sessionId);
  }
  return true;
}

export function clearSessionAttention(
  sessionId: string,
  options: {
    intent?: AttentionClearIntent;
    deviceId?: string | null;
    releaseManualHold?: boolean;
    dismissReadCompletions?: boolean;
    expectedCompletionToken?: string;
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
    const hadRemoteActivity = getRemoteSessionActivity(sessionId, deviceId)?.attention === true;
    if (intent === 'explicit' || hadRemoteActivity) {
      clearSystemAttention(sessionId, intent, deviceId);
    }
    return hadRemoteActivity;
  }
  if (
    intent === 'passive' &&
    (attentionMap.get(sessionId) === 'error' ||
      (!releaseManualHold && manualUnreadHeldRows.has(rowKey)))
  ) {
    return false;
  }
  manualUnreadHeldRows.delete(rowKey);
  localManualUnreadRequestIds.delete(sessionId);
  localManualUnreadTokens.delete(sessionId);
  groupReplyAttention.delete(sessionId);
  dropErrorExpiry(sessionId);
  const removed = attentionMap.delete(sessionId);
  if (removed) emit();
  if (removed || intent === 'explicit') persistDoneState([sessionId]);
  if (removed || intent === 'explicit') {
    clearSystemAttention(
      sessionId,
      intent,
      undefined,
      options.dismissReadCompletions ? options : undefined,
    );
  }
  return removed;
}

export function applyMainSessionAttentionMarked(
  sessionId: string,
  completionToken?: string,
): void {
  if (!sessionId) return;
  const existing = attentionMap.get(sessionId);
  if (existing === 'awaiting' || existing === 'error') return;
  if (existing === 'done') {
    if (completionToken) localManualUnreadTokens.set(sessionId, completionToken);
    return;
  }
  if (isSessionCurrentlyViewed(sessionId)) {
    manualUnreadHeldRows.add(sessionAttentionRowKey(sessionId));
  }
  if (completionToken) localManualUnreadTokens.set(sessionId, completionToken);
  attentionMap.set(sessionId, 'done');
  emit();
  persistDoneState([sessionId]);
}

export function applyMainSessionAttentionCleared(
  sessionId: string,
  intent: AttentionClearIntent,
  options?: { completionToken?: string; fromRemote?: boolean },
): void {
  const rowKey = sessionAttentionRowKey(sessionId);
  if (intent === 'passive' && attentionMap.get(sessionId) === 'error') {
    return;
  }
  const currentManualToken = localManualUnreadTokens.get(sessionId);
  if (
    options?.completionToken &&
    currentManualToken &&
    options.completionToken !== currentManualToken
  ) {
    return;
  }
  if (intent === 'passive' && manualUnreadHeldRows.has(rowKey)) {
    const token = options?.completionToken;
    const confirmedCrossDeviceClear =
      options?.fromRemote === true &&
      Boolean(token) &&
      (!currentManualToken || token === currentManualToken);
    const confirmedMatchingTokenClear =
      Boolean(token) &&
      currentManualToken !== undefined &&
      token === currentManualToken;
    if (!confirmedCrossDeviceClear && !confirmedMatchingTokenClear) {
      return;
    }
  }
  manualUnreadHeldRows.delete(rowKey);
  localManualUnreadRequestIds.delete(sessionId);
  localManualUnreadTokens.delete(sessionId);
  groupReplyAttention.delete(sessionId);
  dropErrorExpiry(sessionId);
  if (attentionMap.delete(sessionId)) emit();
  persistDoneState([sessionId]);
}

function parseAttentionClearedPayload(
  payload: unknown,
): {
  sessionId: string;
  intent: AttentionClearIntent;
  completionToken?: string;
  fromRemote?: boolean;
} | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { sessionId, intent, completionToken, fromRemote } = payload as {
    sessionId?: unknown;
    intent?: unknown;
    completionToken?: unknown;
    fromRemote?: unknown;
  };
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  return {
    sessionId,
    intent: intent === 'explicit' ? 'explicit' : 'passive',
    ...(typeof completionToken === 'string' && completionToken.length > 0
      ? { completionToken }
      : {}),
    ...(fromRemote === true ? { fromRemote: true } : {}),
  };
}

function parseAttentionMarkedPayload(
  payload: unknown,
): { sessionId: string; completionToken?: string } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { sessionId, completionToken } = payload as {
    sessionId?: unknown;
    completionToken?: unknown;
  };
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  return {
    sessionId,
    ...(typeof completionToken === 'string' && completionToken.length > 0
      ? { completionToken }
      : {}),
  };
}

const unsubscribeMainAttentionCleared = (() => {
  if (typeof window === 'undefined') return null;
  const subscribe = window.electronAPI?.onSessionAttentionCleared;
  if (!subscribe) return null;
  return subscribe((payload: unknown) => {
    const parsed = parseAttentionClearedPayload(payload);
    if (!parsed) return;
    applyMainSessionAttentionCleared(parsed.sessionId, parsed.intent, {
      ...(parsed.completionToken ? { completionToken: parsed.completionToken } : {}),
      ...(parsed.fromRemote ? { fromRemote: true } : {}),
    });
  });
})();

const unsubscribeMainAttentionMarked = (() => {
  if (typeof window === 'undefined') return null;
  const subscribe = window.electronAPI?.onSessionAttentionMarked;
  if (!subscribe) return null;
  return subscribe((payload: unknown) => {
    const parsed = parseAttentionMarkedPayload(payload);
    if (!parsed) return;
    applyMainSessionAttentionMarked(parsed.sessionId, parsed.completionToken);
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
    unsubscribeMainAttentionMarked?.();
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
      const hadRemoteActivity = getRemoteSessionActivity(sessionId, deviceId)?.attention === true;
      if (hadRemoteActivity) changed += 1;
      if (intent === 'explicit' || hadRemoteActivity) bridgeSessionIds.push(sessionId);
      continue;
    }
    if (intent === 'passive' && attentionMap.get(sessionId) === 'error') continue;
    if (intent === 'passive' && !releaseManualHold && manualUnreadHeldRows.has(rowKey)) {
      continue;
    }
    manualUnreadHeldRows.delete(rowKey);
    localManualUnreadRequestIds.delete(sessionId);
    localManualUnreadTokens.delete(sessionId);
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
