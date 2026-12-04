export async function ownedIdle(page, sid) {
  return page.evaluate(async id => {
    const maker = window.electronAPI.maker;
    const q = await maker.input.getProjection(id);
    const active = (await maker.listActive()).filter(s => s.sessionId === id);
    if(q.sessionId !== id || active.length > 1) throw Error('session-ownership');
    return { at: new Date().toISOString(), hostTurn: q.turnInProgress ?? null,
      queue: q.pendingQueue.length, abortPending:q.queueAbortPending, steering:q.steeringQueueClientIds.length,
      recoveryWaiting: Boolean(q.autoResumePending || q.credentialSwitchWait), activeSessions:active.length,
      sdkTurn:active[0]?.isTurnRunning ?? null, agentPid:null,
      settled:q.turnInProgress===false && !q.pendingQueue.length && !q.steeringQueueClientIds.length &&
        q.queueAbortPending===false && !q.autoResumePending && !q.credentialSwitchWait &&
        (active.length===0 || active[0].isTurnRunning===false) };
  },sid);
}
