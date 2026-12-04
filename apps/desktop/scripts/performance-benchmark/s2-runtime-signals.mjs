/** Installed before enqueue in a fresh, single-attempt session. Store no reply content. */
export function installS2Signals({sid, engine}) {
  const state = {sid, signals: [], firstTextAt: null, stopIssued: false};
  state.off = window.electronAPI.maker.onEvent(envelope => {
    const event = envelope?.event;
    if (envelope?.sessionId !== sid || event?.source !== engine || event.turnScope === 'background' ||
        event.hostProjection || event.runtimeRecovery) return;
    const data = event.data ?? {};
    if (event.type === 'text' && envelope.persistId && typeof data.text === 'string' && data.text.length &&
        !data.isFullText && !data.isFinal && !state.signals.length) {
      state.firstTextAt ??= performance.now();
    }
    if (event.type === 'done' || (event.type === 'error' && data.isTerminal === true)) {
      state.signals.push(event.type === 'error' || data.is_error || data.status === 'failed' ? 'failed' :
        data.cancelled || data.interrupted || data.stopped || data.status === 'cancelled' || data.status === 'interrupted' ? 'cancelled' : 'success');
    }
  });
  window.__s2Live = state;
  window.__foregroundTurnReply.start();
}

export async function stopAfterS2Text(sid) {
  const state = window.__s2Live;
  if (state.sid !== sid || state.stopIssued) throw Error('ambiguous stop scope');
  const firstTextAt = state.firstTextAt;
  if (state.signals.length || firstTextAt === null) return {issued:false,firstTextAt};
  state.stopIssued = true;
  const requestedAt = performance.now();
  let q;
  try { q = await window.electronAPI.maker.input.stop(sid,{keepQueue:false}); }
  catch { return {issued:true,firstTextAt,requestedAt,rejectedAt:performance.now()}; }
  return {issued:true,firstTextAt,requestedAt,returnedAt:performance.now(),sessionMatches:q.sessionId===sid,
    hostTurn:q.turnInProgress??null,pending:q.pendingQueue.length,abortPending:q.queueAbortPending};
}
