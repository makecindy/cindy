import { getColdStartScope, getColdStartValue, LAST_SESSION_WINDOW_MS, putColdStartValue } from './mobileColdStartCache';

type Source = 'link' | 'push' | 'share';
type Route = { deviceId: string; sessionId: string };

/** One navigation lifetime for a native process, independent of screen mounts. */
export function createSessionResume() {
  const checked = new Set<Source>();
  const listeners = new Set<() => void>();
  let finished = false;
  let visitedTask = false;
  let restoring: (Route & { scope: ReturnType<typeof getColdStartScope> }) | null = null;

  function subscribeResumeSources(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function finishColdStartNavigation() { finished = true; }
  function cancelColdStartRestore() { finished = true; restoring = null; }
  function resolveResumeSource(source: Source, explicit: boolean) {
    if (explicit) cancelColdStartRestore();
    if (checked.has(source)) return;
    checked.add(source);
    for (const listener of listeners) listener();
  }
  function claimLastSession(defaultHome: boolean) {
    if (!defaultHome) cancelColdStartRestore();
    const scope = getColdStartScope();
    if (finished || !scope?.hydrated || checked.size !== 3) return null;
    finished = true;
    const row = getColdStartValue('route', 'last');
    if (!row || row.accountKey !== scope.accountKey) return null;
    restoring = { deviceId: row.deviceId, sessionId: row.sessionId, scope };
    return { deviceId: row.deviceId, sessionId: row.sessionId };
  }
  function isRestoringSession(deviceId: string, sessionId: string) {
    return restoring?.scope === getColdStartScope() && restoring?.deviceId === deviceId && restoring.sessionId === sessionId;
  }
  function rememberFocusedSession(deviceId: string, sessionId: string) {
    if (!deviceId || !sessionId) return;
    visitedTask = true;
    finished = true;
    const scope = getColdStartScope();
    // Do not renew a restored record until its original target is confirmed.
    if (!scope || isRestoringSession(deviceId, sessionId)) return;
    restoring = null;
    const viewedAt = Date.now();
    putColdStartValue('route', 'last', { accountKey: scope.accountKey, deviceId, sessionId, viewedAt }, viewedAt + LAST_SESSION_WINDOW_MS);
  }
  function confirmRestoredSession(deviceId: string, sessionId: string) {
    if (!isRestoringSession(deviceId, sessionId)) return;
    restoring = null;
    rememberFocusedSession(deviceId, sessionId);
  }
  function discardMissingSession(deviceId: string, sessionId: string) {
    const autoOpened = isRestoringSession(deviceId, sessionId);
    const row = getColdStartValue('route', 'last');
    if (row?.deviceId === deviceId && row.sessionId === sessionId) putColdStartValue('route', 'last', null);
    if (autoOpened) restoring = null;
    return autoOpened;
  }
  function enterSessionList(explicitHome = false) {
    if (!visitedTask && !explicitHome) return;
    visitedTask = false;
    cancelColdStartRestore();
    putColdStartValue('route', 'last', null);
  }
  return {
    subscribeResumeSources, finishColdStartNavigation, cancelColdStartRestore,
    resolveResumeSource, claimLastSession, isRestoringSession,
    rememberFocusedSession, confirmRestoredSession, discardMissingSession,
    enterSessionList,
  };
}

export const {
  subscribeResumeSources, finishColdStartNavigation, cancelColdStartRestore,
  resolveResumeSource, claimLastSession, isRestoringSession,
  rememberFocusedSession, confirmRestoredSession, discardMissingSession,
  enterSessionList,
} = createSessionResume();
