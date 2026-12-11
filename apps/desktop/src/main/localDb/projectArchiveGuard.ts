export interface ProjectArchiveGuard {
  workingDir: string | null;
  projectDir: string | null;
  workspaceKind: string;
  remoteHostId: string | null;
}

export const PROJECT_ARCHIVE_GUARD_SQL = `SELECT 1 FROM sessions s
  WHERE id = ? AND working_dir IS ? AND project_dir IS ? AND workspace_kind = ? AND remote_host_id IS ?
    AND hidden_at IS NULL AND status = ?
    AND (status = 'archived' OR (pinned_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM im_bindings b WHERE b.target_session_id = s.id)))`;
