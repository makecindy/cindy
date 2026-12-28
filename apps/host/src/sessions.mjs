/**
 * @param {{list(): Promise<Array<any>>, getStatus?(id: string): Promise<string | null>}} storage
 * @returns {Promise<Array<{id: string, title: string, agentKind: string, model: string, workDir: string, updatedAt: number}>>}
 */
export async function listActiveSessions(storage) {
  const rows = await storage.list();
  const withStatus = await Promise.all(rows.map(async (session) => ({
    session,
    status: storage.getStatus ? await storage.getStatus(session.id) : 'active',
  })));
  return withStatus
    .filter((entry) => entry.status === 'active')
    .map(({ session }) => ({
      id: session.id,
      title: session.title,
      agentKind: session.agentKind,
      model: session.model,
      workDir: session.workDir,
      updatedAt: session.updatedAt,
    }));
}

function isPublishableActivitySummary(activity) {
  return Boolean(activity) && (
    activity.phase === 'running'
    || activity.phase === 'needs-interaction'
    || activity.attention === true
  );
}

export function listRunningSessions(
  maker,
  options,
  getSessionActivityMap,
  listProvisioningSnapshots,
  getPublishableActivityMap,
) {
  const complete = options?.summary === true && options?.snapshotVersion === 2;
  const activityMap = getSessionActivityMap ? getSessionActivityMap() : null;
  const publishableMap = complete && getPublishableActivityMap ? getPublishableActivityMap() : null;
  const provisioningList = listProvisioningSnapshots ? listProvisioningSnapshots() : [];
  const provisioningById = new Map(provisioningList.map((snap) => [snap.sessionId, snap]));
  const activeIds = new Set();
  const sessions = (maker?.listActiveSessions() ?? []).map(session => {
    activeIds.add(session.id);
    const baseActivity = activityMap ? activityMap.get(session.id) : undefined;
    const heldActivity = publishableMap?.get(session.id);
    const useHeldRunning = Boolean(
      heldActivity?.phase === 'running'
      && baseActivity?.phase !== 'running'
      && baseActivity?.phase !== 'needs-interaction'
      && baseActivity?.attention !== true,
    );
    const activity = useHeldRunning ? heldActivity : baseActivity;
    const prov = provisioningById.get(session.id);
    return {
      sessionId: session.id,
      agentKind: session.agentKind,
      workDir: session.workDir,
      capabilities: session.capabilities,
      isTurnRunning: session.isTurnRunning(),
      ...(activityMap || publishableMap ? {
        activityPhase: prov
          ? (prov.status === 'provisioning' ? 'running' : 'error')
          : (activity?.phase ?? 'idle'),
        activityAttention: prov ? prov.status === 'failed' : (activity?.attention ?? false),
        ...(!prov && activity?.completionToken ? { activityCompletionToken: activity.completionToken } : {}),
        ...(!prov && activity?.lastActivityAtMs !== undefined ? { activityLastActivityAtMs: activity.lastActivityAtMs } : {}),
        ...(!prov && typeof activity?.currentActionSummary === 'string' && activity.currentActionSummary.trim()
          ? { activityCurrentActionSummary: activity.currentActionSummary.trim() } : {}),
      } : {}),
      ...(prov ? {
        worktreeProvisioningStatus: prov.status,
        ...(prov.stage ? { worktreeProvisioningStage: prov.stage } : {}),
        worktreeProvisioningStartedAt: prov.startedAt,
        ...(prov.error ? { worktreeProvisioningError: prov.error } : {}),
      } : {}),
    };
  });
  for (const [sessionId, prov] of provisioningById) {
    if (activeIds.has(sessionId)) continue;
    activeIds.add(sessionId);
    sessions.push({
      sessionId,
      agentKind: 'claude-code',
      workDir: '',
      capabilities: undefined,
      isTurnRunning: false,
      activityPhase: prov.status === 'provisioning' ? 'running' : 'error',
      activityAttention: prov.status === 'failed',
      worktreeProvisioningStatus: prov.status,
      ...(prov.stage ? { worktreeProvisioningStage: prov.stage } : {}),
      worktreeProvisioningStartedAt: prov.startedAt,
      ...(prov.error ? { worktreeProvisioningError: prov.error } : {}),
    });
  }
  const extraActivityMap = publishableMap ?? activityMap;
  if (complete && extraActivityMap) {
    for (const [sessionId, activity] of extraActivityMap) {
      if (!sessionId || activeIds.has(sessionId) || !isPublishableActivitySummary(activity)) continue;
      activeIds.add(sessionId);
      sessions.push({
        sessionId,
        ...(typeof activity.agentKind === 'string' && activity.agentKind ? { agentKind: activity.agentKind } : {}),
        workDir: '',
        capabilities: undefined,
        isTurnRunning: false,
        activityPhase: activity.phase,
        activityAttention: activity.attention,
        ...(activity.completionToken ? { activityCompletionToken: activity.completionToken } : {}),
        ...(activity.lastActivityAtMs !== undefined ? { activityLastActivityAtMs: activity.lastActivityAtMs } : {}),
        ...(typeof activity.currentActionSummary === 'string' && activity.currentActionSummary.trim()
          ? { activityCurrentActionSummary: activity.currentActionSummary.trim() } : {}),
      });
    }
  }
  return complete ? { format: 'active-sessions-v2', sessions } : sessions;
}
