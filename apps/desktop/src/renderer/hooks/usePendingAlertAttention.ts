import { useEffect, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { getCindyMakeMessageAttention } from '../../shared/cindyMakeAttention';
import {
  addSessionAttention,
  applyMainSessionAttentionCleared,
  clearSessionAttention,
  getSessionAttentionKind,
} from '../lib/sessionAttentionStore';
import { createLogger } from '../lib/logger';
import { isWindowHidden } from '../lib/hiddenAnimationGate';

const log = createLogger('pending-alert-attention');

const MAX_INITIAL_ATTEMPTS = 5;
const ERROR_TAIL_EXPIRY_CHECK_INTERVAL_MS = 60_000;
const awaitingAnswerListeners = new Set<() => void>();

function createPendingAlerts(owner: DataOwnerGeneration) {
  return {
    owner,
    started: false,
    interrupted: new Set<string>(),
    awaitingAnswer: new Map<string, string>(),
    errorTail: new Set<string>(),
    errorTailRefreshTimer: null as ReturnType<typeof setTimeout> | null,
    refreshInFlight: null as Promise<void> | null,
    refreshDirty: false,
    queryGen: 0,
    appliedGen: 0,
    initialQueryGen: 0,
    interruptedAckedEarly: new Set<string>(),
  };
}

type PendingAlerts = ReturnType<typeof createPendingAlerts>;
let pendingAlerts = createPendingAlerts(getDataOwnerGeneration());
let canPollErrorTail: (() => boolean) | undefined;

function clearErrorTailRefreshTimer(state: PendingAlerts): void {
  if (state.errorTailRefreshTimer === null) return;
  clearTimeout(state.errorTailRefreshTimer);
  state.errorTailRefreshTimer = null;
}

function syncErrorTailExpiryTimer(state: PendingAlerts): void {
  clearErrorTailRefreshTimer(state);
  if (!canPollErrorTail?.() || state.owner !== getDataOwnerGeneration() || state.errorTail.size === 0) return;
  state.errorTailRefreshTimer = setTimeout(() => {
    state.errorTailRefreshTimer = null;
    if (!canPollErrorTail?.() || state.owner !== getDataOwnerGeneration() || state.errorTail.size === 0) return;
    void refreshPendingAlerts();
  }, ERROR_TAIL_EXPIRY_CHECK_INTERVAL_MS);
}

function currentPendingAlerts(): PendingAlerts {
  const owner = getDataOwnerGeneration();
  if (pendingAlerts.owner === owner) return pendingAlerts;
  const previous = pendingAlerts;
  clearErrorTailRefreshTimer(previous);
  pendingAlerts = createPendingAlerts(owner);
  for (const id of previous.awaitingAnswer.keys()) {
    if (getSessionAttentionKind(id) === 'awaiting') applyMainSessionAttentionCleared(id, 'passive');
  }
  for (const id of new Set([...previous.interrupted, ...previous.errorTail])) {
    if (getSessionAttentionKind(id) === 'error') applyMainSessionAttentionCleared(id, 'explicit');
  }
  return pendingAlerts;
}

export function _resetPendingAlertAttentionForTests(): void {
  clearErrorTailRefreshTimer(pendingAlerts);
  pendingAlerts = createPendingAlerts(getDataOwnerGeneration());
}

function getInterruptedAskClientId(sessionId: string): string | null {
  if (pendingAlerts.owner !== getDataOwnerGeneration()) return null;
  return pendingAlerts.awaitingAnswer.get(sessionId) ?? null;
}

function subscribeAwaitingAnswers(notify: () => void): () => void {
  awaitingAnswerListeners.add(notify);
  const unsubscribeOwner = subscribeDataOwnerGeneration(notify);
  return () => {
    awaitingAnswerListeners.delete(notify);
    unsubscribeOwner();
  };
}

export function useInterruptedAskClientId(sessionId: string | undefined): string | null {
  return useSyncExternalStore(subscribeAwaitingAnswers, () => sessionId ? getInterruptedAskClientId(sessionId) : null);
}

export function isInterruptedAwaitingAnswer(sessionId: string): boolean {
  return getInterruptedAskClientId(sessionId) !== null;
}

function markAwaitingAnswer(state: PendingAlerts, sessionId: string, askClientId: string): void {
  const changed = state.awaitingAnswer.get(sessionId) !== askClientId;
  state.awaitingAnswer.set(sessionId, askClientId);
  state.interrupted.delete(sessionId);
  addSessionAttention(sessionId, 'awaiting');
  if (changed) for (const notify of awaitingAnswerListeners) notify();
}

function markAlert(sessionId: string): void {
  addSessionAttention(sessionId, 'error');
}

function markInterruptedAlert(sessionId: string): void {
  addSessionAttention(sessionId, 'error', undefined, { expires: false });
}

function clearAlertIfStillError(sessionId: string): void {
  if (getSessionAttentionKind(sessionId) !== 'error') return;
  clearSessionAttention(sessionId, { intent: 'explicit' });
}

async function reconcileErrorTail(state: PendingAlerts): Promise<void> {
  const gen = ++state.queryGen;
  const ids = await window.electronAPI.localDb.sessions.errorTailPending();
  if (state.owner !== getDataOwnerGeneration() || gen < state.appliedGen) return;
  state.appliedGen = gen;
  const next = new Set(ids);

  for (const id of next) {
    state.errorTail.add(id);
    markAlert(id);
  }

  for (const id of state.interrupted) markInterruptedAlert(id);

  for (const id of [...state.errorTail]) {
    if (next.has(id)) continue;
    state.errorTail.delete(id);
    if (state.interrupted.has(id)) continue;
    clearAlertIfStillError(id);
  }
}

export function refreshPendingAlerts(): Promise<void> {
  const state = currentPendingAlerts();
  if (state.refreshInFlight) {
    state.refreshDirty = true;
    return state.refreshInFlight;
  }
  const run = reconcileErrorTail(state)
    .catch((err) => {
      log.warn('error-tail refresh failed:', err);
    })
    .then(() => {
      state.refreshInFlight = null;
      if (state.refreshDirty && state.owner === getDataOwnerGeneration()) {
        state.refreshDirty = false;
        return refreshPendingAlerts();
      }
      syncErrorTailExpiryTimer(state);
      return undefined;
    });
  state.refreshInFlight = run;
  return run;
}

function noteInterruptedAck(state: PendingAlerts, sessionId: string): void {
  state.interruptedAckedEarly.add(sessionId);
  if (state.awaitingAnswer.delete(sessionId)) {
    if (getSessionAttentionKind(sessionId) === 'awaiting') clearSessionAttention(sessionId);
    for (const notify of awaitingAnswerListeners) notify();
  }
  if (!state.interrupted.delete(sessionId)) return;
  if (state.errorTail.has(sessionId)) return;
  clearAlertIfStillError(sessionId);
}

function refreshIfErrorTailMayHaveChanged(sessionId: string): void {
  const state = currentPendingAlerts();
  if (state.errorTail.has(sessionId) || state.refreshInFlight || state.initialQueryGen > state.appliedGen) {
    void refreshPendingAlerts();
  }
}

export function noteSessionTurnStartedForAlerts(sessionId: string): void {
  refreshIfErrorTailMayHaveChanged(sessionId);
}

async function initialFetch(state: PendingAlerts): Promise<void> {
  const gen = ++state.queryGen;
  state.initialQueryGen = gen;
  const sessions = window.electronAPI.localDb.sessions;
  const [interrupted, errorTail, awaitingAnswer] = await Promise.all([
    sessions.interruptedPending(),
    sessions.errorTailPending(),
    sessions.interruptedAwaitingAnswer?.().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (
        extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY'
        || message.includes('No handler registered')
        || message.includes('CHANNEL_NOT_ALLOWED')
      ) return [];
      throw error;
    }),
  ]);
  if (state.owner !== getDataOwnerGeneration()) return;
  for (const { sessionId, askClientId } of awaitingAnswer ?? []) {
    if (!state.interruptedAckedEarly.has(sessionId)) markAwaitingAnswer(state, sessionId, askClientId);
  }
  for (const id of interrupted) {
    if (state.interruptedAckedEarly.has(id) || state.awaitingAnswer.has(id)) continue;
    state.interrupted.add(id);
    markInterruptedAlert(id);
  }
  state.interruptedAckedEarly.clear();
  if (gen < state.appliedGen) return;
  state.appliedGen = gen;
  for (const id of errorTail) {
    state.errorTail.add(id);
    markAlert(id);
  }
  syncErrorTailExpiryTimer(state);
  const total = new Set([...interrupted, ...errorTail]).size;
  if (total > 0) log.info(`marked ${total} session(s) with pending alerts`);
}

export function usePendingAlertAttention(): void {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  useEffect(() => {
    if (owner !== getDataOwnerGeneration()) return;
    const state = currentPendingAlerts();
    if (state.started || !owner.dataOwnerId) return;
    state.started = true;
    const tryFetch = (attempt: number): void => {
      if (owner !== getDataOwnerGeneration()) return;
      initialFetch(state).catch((err) => {
        if (owner !== getDataOwnerGeneration()) return;
        if (attempt >= MAX_INITIAL_ATTEMPTS) {
          log.warn('pending-alerts initial fetch gave up:', err);
          return;
        }
        setTimeout(() => tryFetch(attempt + 1), 2000 * attempt);
      }).finally(() => { state.initialQueryGen = 0; });
    };
    tryFetch(1);
  }, [owner]);

  useEffect(() => {
    const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
    if (!sessionsPush) return;
    return sessionsPush.onPatched(({ sessionId, patch }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (!patch || typeof patch !== 'object') return;
      const state = currentPendingAlerts();
      if (patch.status === 'archived' || patch.status === 'deleted' || typeof patch.hiddenAt === 'string'
        || (patch.autoContinuePending === true && patch.interruptedTurnStartedAt === null)) {
        noteInterruptedAck(state, sessionId);
        return;
      }
      if (typeof patch.interruptedTurnStartedAt === 'number' && !('lastTurnEndedAt' in patch)) {
        const askClientId = state.awaitingAnswer.get(sessionId);
        if (askClientId !== undefined) {
          markAwaitingAnswer(state, sessionId, askClientId);
          return;
        }
        state.interruptedAckedEarly.delete(sessionId);
        state.interrupted.add(sessionId);
        markInterruptedAlert(sessionId);
        return;
      }
      if ('lastTurnEndedAt' in patch || (patch.autoContinuePending === false && typeof patch.clearedAt === 'string')) {
        noteInterruptedAck(state, sessionId);
        refreshIfErrorTailMayHaveChanged(sessionId);
      }
    });
  }, []);

  useEffect(() => {
    const onErrorPersisted = window.electronAPI?.localDb?.messages?.onErrorPersisted;
    if (!onErrorPersisted) return;
    return onErrorPersisted((_payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      void refreshPendingAlerts();
    });
  }, []);

  useEffect(() => {
    const onCreated = window.electronAPI?.localDb?.messages?.onCreated;
    if (!onCreated) return;
    return onCreated(({ sessionId, message }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const state = currentPendingAlerts();
      const makeAttention = message && getCindyMakeMessageAttention(message);
      if (
        message?.role === 'error' ||
        (makeAttention &&
          (makeAttention.kind !== 'running' || state.errorTail.has(sessionId) || state.refreshInFlight))
      ) {
        void refreshPendingAlerts();
        return;
      }
      if (message?.role === 'user') {
        refreshIfErrorTailMayHaveChanged(sessionId);
      }
    });
  }, []);

  useEffect(() => {
    let windowHidden = isWindowHidden();
    const canPoll = () => !windowHidden && document.visibilityState !== 'hidden';
    canPollErrorTail = canPoll;
    const refreshOnWake = () => {
      const state = currentPendingAlerts();
      if (!canPoll()) {
        clearErrorTailRefreshTimer(state);
        return;
      }
      if (state.errorTail.size > 0) void refreshPendingAlerts();
    };
    const unsubscribeHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      windowHidden = hidden;
      refreshOnWake();
    });
    refreshOnWake();
    window.addEventListener('focus', refreshOnWake);
    document.addEventListener('visibilitychange', refreshOnWake);
    return () => {
      canPollErrorTail = undefined;
      unsubscribeHidden?.();
      window.removeEventListener('focus', refreshOnWake);
      document.removeEventListener('visibilitychange', refreshOnWake);
      clearErrorTailRefreshTimer(pendingAlerts);
    };
  }, []);
}
