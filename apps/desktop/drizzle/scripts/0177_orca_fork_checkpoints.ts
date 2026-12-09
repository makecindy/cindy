import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const stamp = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  const nativeAnchor = `json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END)`;
  const roster = `SELECT json_group_array(json_object(
    'workerId', w.id, 'sessionId', s.id, 'title', s.title, 'workspaceKind', s.workspace_kind, 'role', w.role, 'label', w.label,
    'executionDeviceId', w.execution_device_id, 'remoteSessionId', w.remote_session_id,
    'agentKind', s.agent_kind, 'model', s.model, 'providerId', s.provider_id,
    'sdkSessionId', s.sdk_session_id, 'agentDeviceId', s.agent_device_id,
    'remoteHostId', s.remote_host_id, 'workingDir', s.working_dir, 'projectDir', s.project_dir,
    'effort', s.effort, 'permissionMode', s.permission_mode, 'fastMode', s.fast_mode,
    'worktreePath', s.worktree_path, 'worktreeBranch', w.worktree_branch,
    'extraDirs', s.extra_dirs, 'writableDirs', s.writable_dirs,
    'botBound', EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id AND b.archived_at IS NULL),
    'emptyAtCut', s.sdk_session_id IS NULL AND s.cleared_at IS NULL
      AND s.active_turn_started_at IS NULL AND s.last_turn_ended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM messages seen WHERE seen.session_id=s.id),
    'planModeEnabled', s.plan_mode_enabled, 'clearedAt', s.cleared_at, 'anchor', (
      SELECT ${nativeAnchor} FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id`;
  const capture = (where: string, messageId = 'NULL') => `
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, ${messageId}, ${stamp},
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (${roster}), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT ${nativeAnchor} FROM messages m JOIN messages cut ON cut.id = ${messageId}
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND ${where};`;
  db.exec(`INSERT OR IGNORE INTO orca_fork_tracked_sessions SELECT lead_session_id,id FROM orca_teams WHERE status = 'active';
    INSERT OR IGNORE INTO orca_fork_tracked_sessions SELECT w.session_id,w.team_id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.status='active';
    CREATE TRIGGER orca_fork_track_team AFTER INSERT ON orca_teams BEGIN
      INSERT OR IGNORE INTO orca_fork_tracked_sessions VALUES(NEW.lead_session_id, NEW.id); END;
    CREATE TRIGGER orca_fork_track_worker AFTER INSERT ON orca_workers BEGIN
      INSERT OR IGNORE INTO orca_fork_tracked_sessions VALUES(NEW.session_id, NEW.team_id); END;`);
  const sealsReply = `OLD.role='assistant' AND NEW.role=OLD.role AND OLD.content IS NEW.content
    AND OLD.created_at=NEW.created_at AND OLD.client_id=NEW.client_id AND OLD.session_id=NEW.session_id
    AND OLD.rewind_at IS NEW.rewind_at AND OLD.tool_use_id IS NEW.tool_use_id AND OLD.agent_kind IS NEW.agent_kind
    AND json_valid(NEW.agent_meta) AND json_extract(NEW.agent_meta,'$.turnCompleted')=1
    AND coalesce(json_extract(CASE WHEN json_valid(OLD.agent_meta) THEN OLD.agent_meta END,'$.turnCompleted'),0)=0`;
  db.exec(`CREATE TRIGGER orca_fork_seal AFTER UPDATE OF agent_meta ON messages WHEN ${sealsReply}
    BEGIN UPDATE orca_fork_checkpoints SET roster=json_set(roster,'$.anchor',json((
      SELECT ${nativeAnchor} FROM messages m WHERE m.id=NEW.id
    ))) WHERE message_id=NEW.id; END`);
  const historyFields = ['content', 'role', 'agent_meta', 'agent_kind', 'tool_use_id', 'created_at', 'rewind_at', 'client_id', 'session_id'];
  for (const [name, event, changed] of [
    ['edit', 'UPDATE OF ' + historyFields.join(','), historyFields.map(field => 'OLD.' + field + ' IS NOT NEW.' + field).join(' OR ')],
    ['delete', 'DELETE', '1'],
  ]) {
    db.exec(`CREATE TRIGGER orca_fork_invalidate_${name} BEFORE ${event} ON messages
      WHEN (${changed}) AND EXISTS (SELECT 1 FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
      BEGIN DELETE FROM orca_fork_checkpoints WHERE team_id IN (
        SELECT team_id FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
        AND message_id IS NOT NULL ${name === 'edit' ? 'AND NOT (message_id=OLD.id AND coalesce((' + sealsReply + '),0))' : ''} AND OLD.rowid <= json_extract(roster,'$.watermark')
        AND ((lead_session_id=OLD.session_id AND EXISTS (SELECT 1 FROM messages a
          WHERE a.id=json_extract(roster,'$.anchor.id') AND a.created_at>=OLD.created_at))
          OR EXISTS (SELECT 1 FROM json_each(roster,'$.members') member JOIN messages a
            ON a.id=json_extract(member.value,'$.anchor.id')
            WHERE json_extract(member.value,'$.sessionId')=OLD.session_id AND a.created_at>=OLD.created_at));
      END`);
  }
  db.exec(capture("NOT EXISTS (SELECT 1 FROM orca_fork_checkpoints c WHERE c.team_id = t.id)"));
  for (const [name, event, where] of [
    ['team', 'INSERT ON orca_teams', 't.id = NEW.id'],
    ['permission', 'UPDATE OF worker_permission_mode ON orca_teams', 't.id = NEW.id'],
    ['join', 'INSERT ON orca_workers', 't.id = NEW.team_id'],
    ['leave', 'DELETE ON orca_workers', 't.id = OLD.team_id'],
    ['identity', 'UPDATE OF role,label ON orca_workers', 't.id = NEW.team_id'],
  ]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS orca_fork_${name} AFTER ${event}
      BEGIN ${capture(where)} END`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS orca_fork_message AFTER INSERT ON messages
    WHEN NEW.role IN ('user','assistant') AND NEW.rewind_at IS NULL
    BEGIN ${capture(`t.lead_session_id = NEW.session_id AND NEW.created_at >= (
      SELECT c.recorded_at FROM orca_fork_checkpoints c WHERE c.team_id = t.id
        AND c.message_id IS NULL ORDER BY c.id DESC LIMIT 1
    )`, 'NEW.id')} END`);
}

module.exports = { run };
