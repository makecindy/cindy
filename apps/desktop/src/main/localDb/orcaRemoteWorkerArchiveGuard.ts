export const ACTIVE_REMOTE_WORKER_PROXY_SQL = `SELECT 1 FROM orca_workers AS worker
  JOIN orca_teams AS team ON team.id = worker.team_id
  WHERE worker.session_id = ? AND team.status = 'active'
    AND worker.execution_device_id IS NOT NULL AND worker.remote_stop_confirmed_at IS NULL
  LIMIT 1`;

export const ATTACHED_OWNED_REMOTE_WORKER_SQL = `SELECT 1 FROM sessions
  WHERE id = ? AND CASE WHEN json_valid(orca_remote_lead) THEN json_extract(orca_remote_lead, '$.ownedWorktree') END = 1`;

export function activeRemoteWorkerArchiveError(sessionId: string): Error {
  return Object.assign(new Error(
    `Task ${sessionId} is a Worker on another computer in an active collaboration team. `
    + 'Archive it with archive_worker from its Lead so that computer can confirm the Worker has stopped. No tasks were archived.',
  ), { code: 'PRECONDITION_FAILED' });
}
