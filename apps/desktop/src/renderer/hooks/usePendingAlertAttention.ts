
import { useEffect } from 'react';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { getCindyMakeMessageAttention } from '../../shared/cindyMakeAttention';
import {
  addSessionAttention,
  clearSessionAttention,
  getSessionAttentionKind,
} from '../lib/sessionAttentionStore';
import { createLogger } from '../lib/logger';

const log = createLogger('pending-alert-attention');

const MAX_INITIAL_ATTEMPTS = 5;
let _startedThisWindow = false;
const _interruptedOwned = new Set<string>();
const _awaitingAnswerOwned = new Set<string>();
const _errorTailOwned = new Set<string>();
let _refreshInFlight: Promise<void> | null = null;
let _refreshDirty = false;
let _queryGen = 0;
let _appliedGen = 0;
let _initialQueryGen = 0;
const _interruptedAckedEarly = new Set<string>();

export function _resetPendingAlertAttentionForTests(): void {
  _startedThisWindow = false;
  _interruptedOwned.clear();
  _awaitingAnswerOwned.clear();
  _errorTailOwned.clear();
  _interruptedAckedEarly.clear();
  _refreshInFlight = null;
  _refreshDirty = false;
  _queryGen = 0;
  _appliedGen = 0;
  _initialQueryGen = 0;
}

export function isInterruptedAwaitingAnswer(sessionId: string): boolean {
  return _awaitingAnswerOwned.has(sessionId);
}

function markAwaitingAnswer(sessionId: string): void {
  _awaitingAnswerOwned.add(sessionId);
  _interruptedOwned.delete(sessionId);
  addSessionAttention(sessionId, 'awaiting');
}

function markAlert(sessionId: string): void {
  addSessionAttention(sessionId, 'error');
}

function clearAlertIfStillError(sessionId: string): void {
  if (getSessionAttentionKind(sessionId) !== 'error') return;
  clearSessionAttention(sessionId, { intent: 'explicit' });
}

async function reconcileErrorTail(): Promise<void> {
  const gen = ++_queryGen;
  const ids = await window.electronAPI.localDb.sessions.errorTailPending();
  if (gen < _appliedGen) return;
  _appliedGen = gen;
  const next = new Set(ids);

  for (const id of next) {
    _errorTailOwned.add(id);
    markAlert(id);
  }

  for (const id of _interruptedOwned) markAlert(id);

  for (const id of [..._errorTailOwned]) {
    if (next.has(id)) continue;
    _errorTailOwned.delete(id);
    if (_interruptedOwned.has(id)) continue;
    clearAlertIfStillError(id);
  }
}

export function refreshPendingAlerts(): Promise<void> {
  if (_refreshInFlight) {
    _refreshDirty = true;
    return _refreshInFlight;
  }
  const run = reconcileErrorTail()
    .catch((err) => {
      log.warn('error-tail refresh failed:', err);
    })
    .then(() => {
      _refreshInFlight = null;
      if (_refreshDirty) {
        _refreshDirty = false;
        return refreshPendingAlerts();
      }
      return undefined;
    });
  _refreshInFlight = run;
  return run;
}

function noteInterruptedAck(sessionId: string): void {
  _interruptedAckedEarly.add(sessionId);
  if (_awaitingAnswerOwned.delete(sessionId) && getSessionAttentionKind(sessionId) === 'awaiting') {
    clearSessionAttention(sessionId);
  }
  if (!_interruptedOwned.delete(sessionId)) return;
  if (_errorTailOwned.has(sessionId)) return;
  clearAlertIfStillError(sessionId);
}

function refreshIfErrorTailMayHaveChanged(sessionId: string): void {
  if (_errorTailOwned.has(sessionId) || _refreshInFlight || _initialQueryGen > _appliedGen) {
    void refreshPendingAlerts();
  }
}

export function noteSessionTurnStartedForAlerts(sessionId: string): void {
  refreshIfErrorTailMayHaveChanged(sessionId);
}

async function initialFetch(): Promise<void> {
  const gen = ++_queryGen;
  _initialQueryGen = gen;
  const sessions = window.electronAPI.localDb.sessions;
  const [interrupted, errorTail, awaitingAnswer] = await Promise.all([
    sessions.interruptedPending(),
    sessions.errorTailPending(),
    Promise.resolve(sessions.interruptedAwaitingAnswer?.())
      .then((ids) => new Set(ids ?? []))
      .catch(() => new Set<string>()),
  ]);
  for (const id of awaitingAnswer) {
    if (!_interruptedAckedEarly.has(id)) markAwaitingAnswer(id);
  }
  for (const id of interrupted) {
    if (_interruptedAckedEarly.has(id) || awaitingAnswer.has(id)) continue;
    _interruptedOwned.add(id);
    markAlert(id);
  }
  _interruptedAckedEarly.clear();
  if (gen < _appliedGen) return;
  _appliedGen = gen;
  for (const id of errorTail) {
    _errorTailOwned.add(id);
    markAlert(id);
  }
  const total = new Set([...interrupted, ...errorTail]).size;
  if (total > 0) log.info(`marked ${total} session(s) with pending alerts`);
}

export function usePendingAlertAttention(): void {
  useEffect(() => {
    if (_startedThisWindow) return;
    _startedThisWindow = true;
    const tryFetch = (attempt: number): void => {
      initialFetch().catch((err) => {
        if (attempt >= MAX_INITIAL_ATTEMPTS) {
          log.warn('pending-alerts initial fetch gave up:', err);
          return;
        }
        setTimeout(() => tryFetch(attempt + 1), 2000 * attempt);
      }).finally(() => { _initialQueryGen = 0; });
    };
    tryFetch(1);
  }, []);

  useEffect(() => {
    const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
    if (!sessionsPush) return;
    return sessionsPush.onPatched(({ sessionId, patch }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (!patch || typeof patch !== 'object') return;
      if (patch.status === 'archived' || patch.status === 'deleted' || typeof patch.hiddenAt === 'string'
        || (patch.autoContinuePending === true && patch.interruptedTurnStartedAt === null)) {
        noteInterruptedAck(sessionId);
        return;
      }
      if (typeof patch.interruptedTurnStartedAt === 'number' && !('lastTurnEndedAt' in patch)) {
        if (_awaitingAnswerOwned.has(sessionId)) {
          markAwaitingAnswer(sessionId);
          return;
        }
        _interruptedAckedEarly.delete(sessionId);
        _interruptedOwned.add(sessionId);
        markAlert(sessionId);
        return;
      }
      if ('lastTurnEndedAt' in patch || (patch.autoContinuePending === false && typeof patch.clearedAt === 'string')) {
        noteInterruptedAck(sessionId);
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
      const makeAttention = message && getCindyMakeMessageAttention(message);
      if (
        message?.role === 'error' ||
        (makeAttention &&
          (makeAttention.kind !== 'running' || _errorTailOwned.has(sessionId) || _refreshInFlight))
      ) {
        void refreshPendingAlerts();
        return;
      }
      if (message?.role === 'user') {
        refreshIfErrorTailMayHaveChanged(sessionId);
      }
    });
  }, []);
}
