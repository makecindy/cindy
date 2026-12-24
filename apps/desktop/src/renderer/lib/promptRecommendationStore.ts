import { useSyncExternalStore } from 'react';

import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import {
  getPromptRecommendationPreference,
  PROMPT_RECOMMENDATION_KEY,
  subscribePromptRecommendationPreference,
  syncPromptRecommendationPreferenceFromStorageValue,
} from '@/hooks/usePromptRecommendationPreference';
import { makerChatStore } from '@/lib/makerChatStore';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';

export interface PromptRecommendationSnapshot {
  revision: number;
  phase: 'candidate' | 'predicting' | 'ready';
  prompt: string | null;
  requestSeq: number;
}

const COMPLETION_SETTLE_MS = 500;
const MAX_GROUP_COMPLETION_STATES = 256;
const entries = new Map<string, PromptRecommendationSnapshot>();
const sessionListeners = new Map<string, Set<() => void>>();
const runningSessionIds = new Set<string>();
const eligibleTurnSessionIds = new Set<string>();
const suppressedSessionIds = new Set<string>();
const consumedCompletionRevisions = new Map<string, number>();
const runStartedAtBySession = new Map<string, number>();
const pendingCompletionRevisions = new Map<string, number>();
const handledCompletionRevisions = new Map<string, number>();
const groupCompletionKeys = new Set<string>();
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
let nextRequestSeq = 0;
let initialized = false;
let ownerKey: string | null = null;
const globalUnsubscribers: Array<() => void> = [];

function observedRunStartedAt(sessionId: string): number | null {
  return getStickySessionDeviceId(sessionId)
    ? null
    : makerChatStore.getPromptRecommendationRunStartedAt(sessionId);
}

function emitSession(sessionId: string): void {
  for (const listener of sessionListeners.get(sessionId) ?? []) listener();
}

function deleteEntry(sessionId: string): void {
  if (!entries.delete(sessionId)) return;
  emitSession(sessionId);
}

function clearSettleTimer(sessionId: string): void {
  const timer = settleTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  settleTimers.delete(sessionId);
}

function clearRuntimeState(): void {
  const changedSessionIds = [...entries.keys()];
  for (const timer of settleTimers.values()) clearTimeout(timer);
  entries.clear();
  runningSessionIds.clear();
  eligibleTurnSessionIds.clear();
  suppressedSessionIds.clear();
  consumedCompletionRevisions.clear();
  runStartedAtBySession.clear();
  pendingCompletionRevisions.clear();
  handledCompletionRevisions.clear();
  groupCompletionKeys.clear();
  settleTimers.clear();
  for (const sessionId of changedSessionIds) emitSession(sessionId);
}

function handlePreferenceChanged(enabled: boolean): void {
  if (!enabled) {
    const changedSessionIds = [...entries.keys()];
    entries.clear();
    pendingCompletionRevisions.clear();
    eligibleTurnSessionIds.clear();
    runStartedAtBySession.clear();
    for (const timer of settleTimers.values()) clearTimeout(timer);
    settleTimers.clear();
    for (const sessionId of changedSessionIds) emitSession(sessionId);
    return;
  }
  for (const sessionId of runningSessionIds) {
    eligibleTurnSessionIds.add(sessionId);
    suppressedSessionIds.delete(sessionId);
    const startedAt = observedRunStartedAt(sessionId);
    if (startedAt != null) runStartedAtBySession.set(sessionId, startedAt);
  }
}

function scheduleCompletionSettle(sessionId: string): void {
  clearSettleTimer(sessionId);
  const timer = setTimeout(() => {
    settleTimers.delete(sessionId);
    settleCompletion(sessionId);
  }, COMPLETION_SETTLE_MS);
  settleTimers.set(sessionId, timer);
}

export function recoverPromptRecommendation(sessionId: string, revision: number): void {
  if (!Number.isSafeInteger(revision) || revision <= 0 || runningSessionIds.has(sessionId)
    || revision <= (handledCompletionRevisions.get(sessionId) ?? 0)
    || revision <= (consumedCompletionRevisions.get(sessionId) ?? 0)
    || revision < (pendingCompletionRevisions.get(sessionId) ?? 0)) return;
  if (suppressedSessionIds.has(sessionId)) {
    if (!handledCompletionRevisions.has(sessionId) && !consumedCompletionRevisions.has(sessionId)) return;
    suppressedSessionIds.delete(sessionId);
  }
  pendingCompletionRevisions.set(sessionId, revision);
  eligibleTurnSessionIds.add(sessionId);
  settleCompletion(sessionId);
}

function settleCompletion(sessionId: string): void {
  if (runningSessionIds.has(sessionId)) return;
  const revision = pendingCompletionRevisions.get(sessionId);
  if (revision == null || !eligibleTurnSessionIds.has(sessionId) || suppressedSessionIds.has(sessionId)) return;

  const previousHandled = handledCompletionRevisions.get(sessionId) ?? 0;
  if (revision <= previousHandled) return;

  const status = makerChatStore.getPromptRecommendationCompletionStatus(sessionId);
  if (!status || status.hasBackgroundAgentWork || status.hasAutoDrainingQueue) return;
  const eligible =
    getPromptRecommendationPreference() &&
    !status.turnStoppedByUser &&
    !status.hasTerminalError &&
    !status.sideTask;

  handledCompletionRevisions.set(sessionId, revision);

  if (!eligible) {
    pendingCompletionRevisions.delete(sessionId);
    eligibleTurnSessionIds.delete(sessionId);
    runStartedAtBySession.delete(sessionId);
    deleteEntry(sessionId);
    return;
  }

  publishCandidate(sessionId, revision);
}

function publishCandidate(sessionId: string, revision: number): void {
  entries.set(sessionId, {
    revision,
    phase: 'candidate',
    prompt: null,
    requestSeq: 0,
  });
  emitSession(sessionId);
}

function pruneGroupCompletionStates(): void {
  for (const key of [...groupCompletionKeys]) {
    if (groupCompletionKeys.size <= MAX_GROUP_COMPLETION_STATES) break;
    if (sessionListeners.has(key)) continue;
    groupCompletionKeys.delete(key);
    entries.delete(key);
    handledCompletionRevisions.delete(key);
    consumedCompletionRevisions.delete(key);
    pendingCompletionRevisions.delete(key);
    eligibleTurnSessionIds.delete(key);
    suppressedSessionIds.delete(key);
    runStartedAtBySession.delete(key);
  }
}

function rememberGroupCompletion(key: string): void {
  groupCompletionKeys.delete(key);
  groupCompletionKeys.add(key);
  pruneGroupCompletionStates();
}

// Groups have no maker session. The composer provides a scoped, settled message
// identity, while request ownership, consumption and stale-result checks stay shared.
export function observeGroupCompletion(key: string, revision: number): () => void {
  if (!entries.has(key) && !handledCompletionRevisions.has(key) && !settleTimers.has(key)) {
    settleTimers.set(key, setTimeout(() => {
      settleTimers.delete(key);
      if (!getPromptRecommendationPreference()) return;
      handledCompletionRevisions.set(key, revision);
      rememberGroupCompletion(key);
      publishCandidate(key, revision);
    }, COMPLETION_SETTLE_MS));
  }
  return () => {
    queueMicrotask(() => {
      if (sessionListeners.has(key)) return;
      const snapshot = entries.get(key);
      if (snapshot?.phase === 'predicting') deleteEntry(key);
    });
  };
}

function applyRunningSnapshot(snapshot: ReadonlyMap<string, { isRunning: boolean }>): void {
  const nextRunning = new Set<string>();
  for (const [sessionId, info] of snapshot) {
    if (info.isRunning) nextRunning.add(sessionId);
  }

  for (const sessionId of nextRunning) {
    const startedAt = observedRunStartedAt(sessionId);
    if (runningSessionIds.has(sessionId)) {
      if (startedAt != null) {
        const previousStartedAt = runStartedAtBySession.get(sessionId);
        const pendingRevision = pendingCompletionRevisions.get(sessionId);
        const underlyingTurnChanged =
          (previousStartedAt != null && previousStartedAt !== startedAt) ||
          (previousStartedAt == null && pendingRevision != null && pendingRevision <= startedAt);
        runStartedAtBySession.set(sessionId, startedAt);
        if (underlyingTurnChanged) {
          pendingCompletionRevisions.delete(sessionId);
          clearSettleTimer(sessionId);
          deleteEntry(sessionId);
        }
      }
      continue;
    }
    runningSessionIds.add(sessionId);
    eligibleTurnSessionIds.add(sessionId);
    suppressedSessionIds.delete(sessionId);
    handledCompletionRevisions.delete(sessionId);
    if (startedAt != null) runStartedAtBySession.set(sessionId, startedAt);
    else runStartedAtBySession.delete(sessionId);
    const pendingRevision = pendingCompletionRevisions.get(sessionId);
    if (startedAt != null && pendingRevision != null && pendingRevision <= startedAt) {
      pendingCompletionRevisions.delete(sessionId);
    }
    clearSettleTimer(sessionId);
    deleteEntry(sessionId);
  }

  for (const sessionId of [...runningSessionIds]) {
    if (nextRunning.has(sessionId)) continue;
    runningSessionIds.delete(sessionId);
    scheduleCompletionSettle(sessionId);
  }
  for (const [sessionId, revision] of pendingCompletionRevisions) {
    if (!runningSessionIds.has(sessionId) && eligibleTurnSessionIds.has(sessionId) &&
        !suppressedSessionIds.has(sessionId) && !settleTimers.has(sessionId) &&
        revision > (handledCompletionRevisions.get(sessionId) ?? 0)) {
      scheduleCompletionSettle(sessionId);
    }
  }
}

function noteTurnEnded(sessionId: string, revision: number): void {
  if (!Number.isFinite(revision) || revision <= 0) return;
  if (!getPromptRecommendationPreference()) return;
  if (revision <= (consumedCompletionRevisions.get(sessionId) ?? 0)) return;
  const runStartedAt = getStickySessionDeviceId(sessionId) ? undefined : runStartedAtBySession.get(sessionId);
  if (runStartedAt != null && revision <= runStartedAt) return;
  const handled = handledCompletionRevisions.get(sessionId) ?? 0;
  const pending = pendingCompletionRevisions.get(sessionId) ?? 0;
  if (revision <= handled || revision <= pending) return;
  pendingCompletionRevisions.set(sessionId, revision);
  deleteEntry(sessionId);
  if (suppressedSessionIds.has(sessionId)) return;
  scheduleCompletionSettle(sessionId);
}

export function initializePromptRecommendationStore(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  applyRunningSnapshot(makerChatStore.getRunningSnapshot());
  globalUnsubscribers.push(
    makerChatStore.subscribeAll(() => {
      applyRunningSnapshot(makerChatStore.getRunningSnapshot());
    }),
  );

  const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
  if (sessionsPush) {
    globalUnsubscribers.push(
      sessionsPush.onPatched(({ sessionId, patch }, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        if (patch.status === 'deleted') {
          clearPromptRecommendationSession(sessionId);
          return;
        }
        if (typeof patch.lastTurnEndedAt === 'number') {
          noteTurnEnded(sessionId, patch.lastTurnEndedAt);
        }
      }),
    );
  }

  globalUnsubscribers.push(subscribePromptRecommendationPreference(handlePreferenceChanged));
  const remotePush = window.electronAPI?.deviceLink?.onRemotePush;
  if (remotePush) {
    globalUnsubscribers.push(remotePush((push, ownerStamp) => {
      if (push.channel !== 'local-db:sessions:patched' ||
          !isDeviceLinkRemotePushCurrent(push, ownerStamp)) return;
      const payload = push.payload as { sessionId?: string; patch?: Record<string, unknown> } | null;
      if (!payload?.sessionId || getStickySessionDeviceId(payload.sessionId) !== push.deviceId) return;
      if (payload.patch?.status === 'deleted') {
        clearPromptRecommendationSession(payload.sessionId);
      } else if (typeof payload.patch?.lastTurnEndedAt === 'number') {
        noteTurnEnded(payload.sessionId, payload.patch.lastTurnEndedAt);
      }
    }));
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== PROMPT_RECOMMENDATION_KEY) return;
    syncPromptRecommendationPreferenceFromStorageValue(event.newValue);
  };
  window.addEventListener('storage', onStorage);
  globalUnsubscribers.push(() => window.removeEventListener('storage', onStorage));
}

export function setPromptRecommendationOwner(nextOwnerKey: string): void {
  if (ownerKey === nextOwnerKey) return;
  ownerKey = nextOwnerKey;
  clearRuntimeState();
}

function subscribeSession(sessionId: string | undefined, listener: () => void): () => void {
  if (!sessionId) return () => undefined;
  let listeners = sessionListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    sessionListeners.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) sessionListeners.delete(sessionId);
  };
}

export function getSessionSnapshot(
  sessionId: string | undefined,
): PromptRecommendationSnapshot | undefined {
  return sessionId ? entries.get(sessionId) : undefined;
}

export function usePromptRecommendation(
  sessionId: string | undefined,
): PromptRecommendationSnapshot | undefined {
  return useSyncExternalStore(
    (listener) => subscribeSession(sessionId, listener),
    () => getSessionSnapshot(sessionId),
    () => getSessionSnapshot(sessionId),
  );
}

export function beginPromptRecommendationPrediction(
  sessionId: string,
  revision: number,
): number | null {
  const current = entries.get(sessionId);
  if (!current || current.revision !== revision || current.phase !== 'candidate') return null;
  const requestSeq = ++nextRequestSeq;
  entries.set(sessionId, {
    ...current,
    phase: 'predicting',
    requestSeq,
  });
  emitSession(sessionId);
  return requestSeq;
}

export function resolvePromptRecommendationPrediction(
  sessionId: string,
  revision: number,
  requestSeq: number,
  prompt: string | null,
): void {
  const current = entries.get(sessionId);
  if (
    !current ||
    current.revision !== revision ||
    current.requestSeq !== requestSeq ||
    current.phase !== 'predicting'
  ) {
    return;
  }
  if (!prompt) {
    deleteEntry(sessionId);
    return;
  }
  eligibleTurnSessionIds.delete(sessionId);
  suppressedSessionIds.add(sessionId);
  runStartedAtBySession.delete(sessionId);
  entries.set(sessionId, {
    ...current,
    phase: 'ready',
    prompt,
  });
  emitSession(sessionId);
}

export function dismissPromptRecommendation(sessionId: string, revision?: number): void {
  const current = entries.get(sessionId);
  if (revision != null && current?.revision !== revision) return;
  if (!runningSessionIds.has(sessionId)) {
    suppressedSessionIds.add(sessionId);
    const consumed = Math.max(
      consumedCompletionRevisions.get(sessionId) ?? 0,
      current?.revision ?? 0,
      pendingCompletionRevisions.get(sessionId) ?? 0,
      handledCompletionRevisions.get(sessionId) ?? 0,
    );
    if (consumed > 0) consumedCompletionRevisions.set(sessionId, consumed);
    if (sessionId.startsWith('["group",')) rememberGroupCompletion(sessionId);
    clearSettleTimer(sessionId);
    pendingCompletionRevisions.delete(sessionId);
    eligibleTurnSessionIds.delete(sessionId);
    runStartedAtBySession.delete(sessionId);
  }
  deleteEntry(sessionId);
}

export function isPromptRecommendationPredictionCurrent(
  sessionId: string, revision: number, requestSeq: number,
): boolean {
  const current = entries.get(sessionId);
  return current?.phase === 'predicting' && current.revision === revision &&
    current.requestSeq === requestSeq;
}

export function clearPromptRecommendationSession(sessionId: string): void {
  clearSettleTimer(sessionId);
  runningSessionIds.delete(sessionId);
  eligibleTurnSessionIds.delete(sessionId);
  suppressedSessionIds.delete(sessionId);
  consumedCompletionRevisions.delete(sessionId);
  runStartedAtBySession.delete(sessionId);
  pendingCompletionRevisions.delete(sessionId);
  handledCompletionRevisions.delete(sessionId);
  groupCompletionKeys.delete(sessionId);
  deleteEntry(sessionId);
}

export const __testing = {
  applyRunningSnapshot,
  noteTurnEnded,
  settleCompletion,
  getSessionSnapshot,
  reset(): void {
    for (const unsubscribe of globalUnsubscribers.splice(0)) unsubscribe();
    initialized = false;
    ownerKey = null;
    nextRequestSeq = 0;
    clearRuntimeState();
    sessionListeners.clear();
  },
};
