CREATE TABLE `orca_fork_checkpoints` (
	`id` integer PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`lead_session_id` text NOT NULL,
	`message_id` text,
	`recorded_at` integer NOT NULL,
	`worker_permission_mode` text NOT NULL,
	`roster` text NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_orca_fork_message` ON `orca_fork_checkpoints` (`message_id`);--> statement-breakpoint
CREATE INDEX `idx_orca_fork_team` ON `orca_fork_checkpoints` (`team_id`,`id`);
--> statement-breakpoint
CREATE TABLE `orca_fork_tracked_sessions` (
  `session_id` text NOT NULL,
  `team_id` text NOT NULL,
  PRIMARY KEY(`session_id`, `team_id`),
  FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT OR IGNORE INTO orca_fork_tracked_sessions SELECT lead_session_id,id FROM orca_teams WHERE status = 'active';
--> statement-breakpoint
INSERT OR IGNORE INTO orca_fork_tracked_sessions SELECT w.session_id,w.team_id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.status='active';
--> statement-breakpoint
CREATE TRIGGER orca_fork_track_team AFTER INSERT ON orca_teams BEGIN
  INSERT OR IGNORE INTO orca_fork_tracked_sessions VALUES(NEW.lead_session_id, NEW.id); END;
--> statement-breakpoint
CREATE TRIGGER orca_fork_track_worker AFTER INSERT ON orca_workers BEGIN
  INSERT OR IGNORE INTO orca_fork_tracked_sessions VALUES(NEW.session_id, NEW.team_id); END;
--> statement-breakpoint
CREATE TRIGGER orca_fork_seal AFTER UPDATE OF agent_meta ON messages WHEN OLD.role='assistant' AND NEW.role=OLD.role AND OLD.content IS NEW.content
    AND OLD.created_at=NEW.created_at AND OLD.client_id=NEW.client_id AND OLD.session_id=NEW.session_id
    AND OLD.rewind_at IS NEW.rewind_at AND OLD.tool_use_id IS NEW.tool_use_id AND OLD.agent_kind IS NEW.agent_kind
    AND json_valid(NEW.agent_meta) AND json_extract(NEW.agent_meta,'$.turnCompleted')=1
    AND coalesce(json_extract(CASE WHEN json_valid(OLD.agent_meta) THEN OLD.agent_meta END,'$.turnCompleted'),0)=0
    BEGIN UPDATE orca_fork_checkpoints SET roster=json_set(roster,'$.anchor',json((
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.id=NEW.id
    ))) WHERE message_id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER orca_fork_invalidate_edit BEFORE UPDATE OF content,role,agent_meta,agent_kind,tool_use_id,created_at,rewind_at,client_id,session_id ON messages
      WHEN (OLD.content IS NOT NEW.content OR OLD.role IS NOT NEW.role OR
        (OLD.agent_meta IS NOT NEW.agent_meta AND CASE
          WHEN json_valid(OLD.agent_meta) AND json_valid(NEW.agent_meta)
          THEN json_remove(OLD.agent_meta,'$.turnCost','$.turnCostIsEstimate','$.turnCostUsd','$.userTurnCost','$.userTurnCostIsEstimate','$.userTurnCostUsd','$.turnUsageDetails')
            IS NOT json_remove(NEW.agent_meta,'$.turnCost','$.turnCostIsEstimate','$.turnCostUsd','$.userTurnCost','$.userTurnCostIsEstimate','$.userTurnCostUsd','$.turnUsageDetails')
          ELSE 1 END) OR OLD.agent_kind IS NOT NEW.agent_kind OR OLD.tool_use_id IS NOT NEW.tool_use_id OR OLD.created_at IS NOT NEW.created_at OR OLD.rewind_at IS NOT NEW.rewind_at OR OLD.client_id IS NOT NEW.client_id OR OLD.session_id IS NOT NEW.session_id) AND EXISTS (SELECT 1 FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
      BEGIN DELETE FROM orca_fork_checkpoints WHERE team_id IN (
        SELECT team_id FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
        AND message_id IS NOT NULL AND NOT (message_id=OLD.id AND coalesce((OLD.role='assistant' AND NEW.role=OLD.role AND OLD.content IS NEW.content
    AND OLD.created_at=NEW.created_at AND OLD.client_id=NEW.client_id AND OLD.session_id=NEW.session_id
    AND OLD.rewind_at IS NEW.rewind_at AND OLD.tool_use_id IS NEW.tool_use_id AND OLD.agent_kind IS NEW.agent_kind
    AND json_valid(NEW.agent_meta) AND json_extract(NEW.agent_meta,'$.turnCompleted')=1
    AND coalesce(json_extract(CASE WHEN json_valid(OLD.agent_meta) THEN OLD.agent_meta END,'$.turnCompleted'),0)=0),0)) AND OLD.rowid <= json_extract(roster,'$.watermark')
        AND ((lead_session_id=OLD.session_id AND EXISTS (SELECT 1 FROM messages a
          WHERE a.id=json_extract(roster,'$.anchor.id') AND a.created_at>=OLD.created_at))
          OR EXISTS (SELECT 1 FROM json_each(roster,'$.members') member JOIN messages a
            ON a.id=json_extract(member.value,'$.anchor.id')
            WHERE json_extract(member.value,'$.sessionId')=OLD.session_id AND a.created_at>=OLD.created_at));
      END;
--> statement-breakpoint
CREATE TRIGGER orca_fork_invalidate_delete BEFORE DELETE ON messages
      WHEN (1) AND EXISTS (SELECT 1 FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
      BEGIN DELETE FROM orca_fork_checkpoints WHERE team_id IN (
        SELECT team_id FROM orca_fork_tracked_sessions WHERE session_id=OLD.session_id)
        AND message_id IS NOT NULL  AND OLD.rowid <= json_extract(roster,'$.watermark')
        AND ((lead_session_id=OLD.session_id AND EXISTS (SELECT 1 FROM messages a
          WHERE a.id=json_extract(roster,'$.anchor.id') AND a.created_at>=OLD.created_at))
          OR EXISTS (SELECT 1 FROM json_each(roster,'$.members') member JOIN messages a
            ON a.id=json_extract(member.value,'$.anchor.id')
            WHERE json_extract(member.value,'$.sessionId')=OLD.session_id AND a.created_at>=OLD.created_at));
      END;
--> statement-breakpoint
INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND NOT EXISTS (SELECT 1 FROM orca_fork_checkpoints c WHERE c.team_id = t.id);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_team AFTER INSERT ON orca_teams
      BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.id = NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_permission AFTER UPDATE OF worker_permission_mode ON orca_teams
      BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.id = NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_join AFTER INSERT ON orca_workers
      BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.id = NEW.team_id; END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_leave AFTER DELETE ON orca_workers
      BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.id = OLD.team_id; END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_identity AFTER UPDATE OF role,label ON orca_workers
      BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NULL, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NULL
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.id = NEW.team_id; END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS orca_fork_message AFTER INSERT ON messages
    WHEN NEW.role IN ('user','assistant') AND NEW.rewind_at IS NULL
    BEGIN
    INSERT INTO orca_fork_checkpoints
      (team_id, lead_session_id, message_id, recorded_at, worker_permission_mode, roster)
    SELECT t.id, t.lead_session_id, NEW.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
      coalesce(t.worker_permission_mode, 'auto'), json_object('members', (SELECT json_group_array(json_object(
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
      SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (coalesce(s.active_turn_started_at, 0) <= coalesce(s.last_turn_ended_at, 0)
          OR m.created_at < s.active_turn_started_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )
  )) FROM orca_workers w JOIN sessions s ON s.id = w.session_id
  WHERE w.team_id = t.id), 'watermark', (SELECT max(rowid) FROM messages),
        'anchor', (SELECT json_object('id',m.id,'uuid',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.uuid') END,'sdkSessionId',CASE WHEN json_valid(m.agent_meta)
    THEN json_extract(m.agent_meta,'$.sdkSessionId') END,
    'piTimestamp',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.piNativeTimestamp') END,
    'turnId',CASE WHEN json_valid(m.agent_meta) THEN CASE WHEN json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.nativeForkAnchor.agentKind')='codex' AND json_extract(m.agent_meta,'$.nativeForkAnchor.kind')='turn'
      THEN json_extract(m.agent_meta,'$.nativeForkAnchor.id') END END,
    'threadId',CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta,'$.nativeForkAnchor.sdkSessionId') END) FROM messages m JOIN messages cut ON cut.id = NEW.id
          WHERE m.session_id = cut.session_id AND m.rewind_at IS NULL AND
          (m.created_at < cut.created_at OR (m.created_at = cut.created_at AND
            (m.rowid < cut.rowid OR (m.rowid = cut.rowid AND cut.role = 'assistant'))))
          ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1), 'lead', (
        SELECT json_object('workspaceKind', workspace_kind, 'model', model, 'sdkSessionId', sdk_session_id, 'providerId', provider_id,
          'workingDir', working_dir, 'agentKind', agent_kind, 'permissionMode', permission_mode, 'effort', effort,
          'projectDir', project_dir, 'fastMode', fast_mode, 'clearedAt', cleared_at)
        FROM sessions WHERE id = t.lead_session_id
      ))
    FROM orca_teams t WHERE t.status = 'active' AND t.lead_session_id = NEW.session_id AND NEW.created_at >= (
      SELECT c.recorded_at FROM orca_fork_checkpoints c WHERE c.team_id = t.id
        AND c.message_id IS NULL ORDER BY c.id DESC LIMIT 1
    ); END;
