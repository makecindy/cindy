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

export function listRunningSessions(maker, options, getSessionActivityMap, listProvisioningSnapshots, listHeldProbeRows) {
  const activityMap = getSessionActivityMap ? getSessionActivityMap() : null;
  const provisioningList = listProvisioningSnapshots ? listProvisioningSnapshots() : [];
  const provisioningById = new Map(provisioningList.map((snap) => [snap.sessionId, snap]));
  const activeIds = new Set();
  const sessions = (maker?.listActiveSessions() ?? []).map(session => {
    activeIds.add(session.id);
    const activity = activityMap ? activityMap.get(session.id) : undefined;
    const prov = provisioningById.get(session.id);
    return {
      sessionId: session.id,
      agentKind: session.agentKind,
      workDir: session.workDir,
      capabilities: session.capabilities,
      isTurnRunning: session.isTurnRunning(),
      ...(activityMap ? {
        activityPhase: prov
          ? (prov.status === 'provisioning' ? 'running' : 'error')
          : (activity?.phase ?? 'idle'),
        activityAttention: prov ? prov.status === 'failed' : (activity?.attention ?? false),
...(!prov && typeof activity?.startedAtMs === 'number' ? { activityStartedAtMs: activity.startedAtMs } : {}),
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
  for (const row of listHeldProbeRows ? listHeldProbeRows() : []) {
    if (!row || typeof row !== 'object') continue;
    if (activeIds.has(row.sessionId) || provisioningById.has(row.sessionId)) continue;
    sessions.push(row);
  }
  return options?.summary === true && options?.snapshotVersion === 2
    ? { format: 'active-sessions-v2', sessions }
    : sessions;
}
