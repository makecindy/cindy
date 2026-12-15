CREATE TABLE `__new_agent_input_queue_snapshots` (
	`session_id` text,
	`payload` text NOT NULL,
	`updated_at` integer NOT NULL,
	`source` text,
	`message_id` text,
	`authority` text,
	`phase` text,
	`target_session_id` text,
	`target_client_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_inbox_owner_check" CHECK((
    "__new_agent_input_queue_snapshots"."session_id" IS NOT NULL AND "__new_agent_input_queue_snapshots"."source" IS NULL AND "__new_agent_input_queue_snapshots"."message_id" IS NULL AND "__new_agent_input_queue_snapshots"."authority" IS NULL AND "__new_agent_input_queue_snapshots"."phase" IS NULL AND "__new_agent_input_queue_snapshots"."target_session_id" IS NULL AND "__new_agent_input_queue_snapshots"."target_client_id" IS NULL
  ) OR (
    "__new_agent_input_queue_snapshots"."session_id" IS NULL AND "__new_agent_input_queue_snapshots"."source" IS NOT NULL AND "__new_agent_input_queue_snapshots"."message_id" IS NOT NULL AND "__new_agent_input_queue_snapshots"."authority" IS NOT NULL AND "__new_agent_input_queue_snapshots"."phase" IS NOT NULL
    AND "__new_agent_input_queue_snapshots"."phase" IN ('pending', 'claimed', 'settled')
    AND (("__new_agent_input_queue_snapshots"."target_session_id" IS NULL AND "__new_agent_input_queue_snapshots"."target_client_id" IS NULL) OR ("__new_agent_input_queue_snapshots"."phase" <> 'pending' AND "__new_agent_input_queue_snapshots"."target_session_id" IS NOT NULL AND "__new_agent_input_queue_snapshots"."target_client_id" IS NOT NULL))
  ))
);
--> statement-breakpoint
INSERT INTO `__new_agent_input_queue_snapshots`("session_id", "payload", "updated_at") SELECT "session_id", "payload", "updated_at" FROM `agent_input_queue_snapshots`;--> statement-breakpoint
DROP TRIGGER IF EXISTS sessions_purge_deleted_history;--> statement-breakpoint
DROP TABLE `agent_input_queue_snapshots`;--> statement-breakpoint
ALTER TABLE `__new_agent_input_queue_snapshots` RENAME TO `agent_input_queue_snapshots`;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_input_queue_snapshots_session_idx` ON `agent_input_queue_snapshots` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_inbox_ingress_key_idx` ON `agent_input_queue_snapshots` (`source`,`message_id`);--> statement-breakpoint
CREATE INDEX `task_inbox_ingress_pending_idx` ON `agent_input_queue_snapshots` (`source`,`phase`,`updated_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_inbox_receipt_idx` ON `agent_input_queue_snapshots` (`target_session_id`,`target_client_id`);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sessions_purge_deleted_history
AFTER UPDATE OF status ON sessions WHEN NEW.status = 'deleted'
BEGIN
  INSERT INTO deleted_chat_vector_rows (rowid)
    SELECT j.rowid FROM messages m JOIN embedding_jobs j ON j.source_id = m.id
    WHERE m.session_id = NEW.id AND j.source = 'chat';
  DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id IN (
    SELECT id FROM messages WHERE session_id = NEW.id
  );
  DELETE FROM auto_review_projections WHERE session_id = NEW.id OR lead_id = NEW.id;
  DELETE FROM mcp_app_view_states WHERE session_id = NEW.id;
  DELETE FROM messages WHERE session_id = NEW.id;
  DELETE FROM subagent_runs WHERE session_id = NEW.id;
  DELETE FROM session_goals WHERE session_id = NEW.id;
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE target_session_id = NEW.id AND phase = 'claimed';
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = NEW.id, 0)
        ELSE 0 END
      ELSE 0 END;
  DELETE FROM agent_input_queue_snapshots WHERE session_id = NEW.id;
  UPDATE sessions SET title = '', summary = NULL, list_preview = NULL, list_preview_role = NULL,
    list_message_count = 0, codex_plan_json = NULL, sdk_session_id = NULL WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_purge_pending_on_session_delete BEFORE DELETE ON sessions
BEGIN
  INSERT OR IGNORE INTO agent_input_queue_snapshots(source, message_id, authority, phase, payload, updated_at)
    VALUES ('task-inbox:deleted', OLD.id, OLD.id, 'settled', '[]', 0);
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE target_session_id = OLD.id AND phase = 'claimed';
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = OLD.id, 0)
        ELSE 0 END
      ELSE 0 END;
END;
--> statement-breakpoint
CREATE TRIGGER `agent_input_queue_snapshots_reject_deleted_task` BEFORE INSERT ON `agent_input_queue_snapshots`
WHEN (SELECT status FROM sessions WHERE id = NEW.session_id) = 'deleted'
BEGIN SELECT RAISE(ABORT, 'Cannot write history to a deleted task'); END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_pending_target_insert AFTER INSERT ON agent_input_queue_snapshots
WHEN (NEW.source GLOB 'im:*' OR NEW.source GLOB 'imessage:*' OR NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*') AND NEW.phase = 'pending' AND CASE
  WHEN json_valid(NEW.payload) THEN CASE
    WHEN json_valid(json_extract(NEW.payload, '$[0].value')) THEN
      json_type(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = 'text'
      AND (
        EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) AND status = 'deleted')
        OR EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE source = 'task-inbox:deleted' AND message_id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END))
        OR (NEW.source GLOB 'im:*' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId') AND status IS NOT 'deleted'))
      )
    ELSE 0 END
  ELSE 0 END
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]' WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_pending_target_update AFTER UPDATE OF payload, phase ON agent_input_queue_snapshots
WHEN (NEW.source GLOB 'im:*' OR NEW.source GLOB 'imessage:*' OR NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*') AND NEW.phase = 'pending' AND CASE
  WHEN json_valid(NEW.payload) THEN CASE
    WHEN json_valid(json_extract(NEW.payload, '$[0].value')) THEN
      json_type(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = 'text'
      AND (
        EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) AND status = 'deleted')
        OR EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE source = 'task-inbox:deleted' AND message_id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END))
        OR (NEW.source GLOB 'im:*' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId') AND status IS NOT 'deleted'))
      )
    ELSE 0 END
  ELSE 0 END
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]' WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER `task_inbox_snapshot_admit_insert` AFTER INSERT ON `agent_input_queue_snapshots`
WHEN NEW.session_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM agent_input_queue_snapshots WHERE target_session_id = NEW.session_id AND phase = 'claimed'
)
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE target_session_id = NEW.session_id AND phase = 'claimed' AND target_client_id IN (
    WITH candidates(item) AS (
      SELECT CASE WHEN json_extract(value, '$.type') = 'unsent-input'
        AND json_type(value, '$.item') = 'object'
        AND json_type(value, '$.generation') = 'text'
        AND length(json_extract(value, '$.generation')) BETWEEN 1 AND 64
        AND (SELECT count(*) FROM json_each(value)) = 3
        THEN json_extract(value, '$.item') ELSE value END
      FROM json_each(CASE WHEN json_valid(NEW.payload) AND json_type(CASE WHEN json_valid(NEW.payload) THEN NEW.payload ELSE '[]' END) = 'array' THEN NEW.payload ELSE '[]' END)
      WHERE type = 'object'
    ), admitted(item) AS (
      SELECT item FROM candidates WHERE json_type(item, '$.clientId') = 'text'
        AND length(json_extract(item, '$.clientId')) > 0
        AND json_type(item, '$.text') = 'text'
        AND json_type(item, '$.persistedContent') = 'text'
        AND json_type(item, '$.chatMessage') IN ('object', 'array')
        AND json_type(item, '$.createOpts') = 'object'
        AND json_extract(item, '$.createOpts.agentKind') IN ('claude-code', 'codex', 'pi')
    )
    SELECT json_extract(item, '$.clientId') FROM admitted
    UNION ALL
    SELECT aliases.value FROM admitted, json_each(item, '$.mergedDeliveryClientIds') AS aliases
    WHERE aliases.type = 'text' AND json_type(item, '$.mergedDeliveryClientIds') = 'array'
  );
END;
--> statement-breakpoint
CREATE TRIGGER `task_inbox_snapshot_admit_update` AFTER UPDATE OF payload ON `agent_input_queue_snapshots`
WHEN NEW.session_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM agent_input_queue_snapshots WHERE target_session_id = NEW.session_id AND phase = 'claimed'
)
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE target_session_id = NEW.session_id AND phase = 'claimed' AND target_client_id IN (
    WITH candidates(item) AS (
      SELECT CASE WHEN json_extract(value, '$.type') = 'unsent-input'
        AND json_type(value, '$.item') = 'object'
        AND json_type(value, '$.generation') = 'text'
        AND length(json_extract(value, '$.generation')) BETWEEN 1 AND 64
        AND (SELECT count(*) FROM json_each(value)) = 3
        THEN json_extract(value, '$.item') ELSE value END
      FROM json_each(CASE WHEN json_valid(NEW.payload) AND json_type(CASE WHEN json_valid(NEW.payload) THEN NEW.payload ELSE '[]' END) = 'array' THEN NEW.payload ELSE '[]' END)
      WHERE type = 'object'
    ), admitted(item) AS (
      SELECT item FROM candidates WHERE json_type(item, '$.clientId') = 'text'
        AND length(json_extract(item, '$.clientId')) > 0
        AND json_type(item, '$.text') = 'text'
        AND json_type(item, '$.persistedContent') = 'text'
        AND json_type(item, '$.chatMessage') IN ('object', 'array')
        AND json_type(item, '$.createOpts') = 'object'
        AND json_extract(item, '$.createOpts.agentKind') IN ('claude-code', 'codex', 'pi')
    )
    SELECT json_extract(item, '$.clientId') FROM admitted
    UNION ALL
    SELECT aliases.value FROM admitted, json_each(item, '$.mergedDeliveryClientIds') AS aliases
    WHERE aliases.type = 'text' AND json_type(item, '$.mergedDeliveryClientIds') = 'array'
  );
END;

--> statement-breakpoint
CREATE TABLE `task_inbox_observations` (
	`session_id` text NOT NULL,
	`wait_id` text NOT NULL,
	`event_id` text NOT NULL,
	`cleared_at` integer,
	`executor_id` text NOT NULL,
	`event_type` text NOT NULL,
	`result` text NOT NULL,
	`received_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `wait_id`, `event_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `task_inbox_waits` (
	`session_id` text NOT NULL,
	`wait_id` text NOT NULL,
	`cleared_at` integer,
	`executor_id` text NOT NULL,
	`event_type` text NOT NULL,
	`state` text NOT NULL,
	`matched_event_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `wait_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_inbox_wait_state_check" CHECK(("task_inbox_waits"."state" = 'waiting' AND "task_inbox_waits"."matched_event_id" IS NULL) OR ("task_inbox_waits"."state" = 'matched' AND "task_inbox_waits"."matched_event_id" IS NOT NULL) OR "task_inbox_waits"."state" = 'cancelled')
);
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_match_early AFTER INSERT ON task_inbox_waits
WHEN NEW.state = 'waiting'
BEGIN
  UPDATE task_inbox_waits SET state = 'matched', matched_event_id = (
    SELECT event_id FROM task_inbox_observations
    WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id AND cleared_at IS NEW.cleared_at
      AND executor_id = NEW.executor_id AND event_type = NEW.event_type
    ORDER BY rowid LIMIT 1
  )
  WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id
    AND EXISTS (SELECT 1 FROM task_inbox_observations
      WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id AND cleared_at IS NEW.cleared_at
        AND executor_id = NEW.executor_id AND event_type = NEW.event_type);
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_match_event AFTER INSERT ON task_inbox_observations
BEGIN
  UPDATE task_inbox_waits SET state = 'matched', matched_event_id = NEW.event_id
  WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id AND state = 'waiting'
    AND cleared_at IS NEW.cleared_at AND executor_id = NEW.executor_id AND event_type = NEW.event_type;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_admit_wake AFTER UPDATE OF state ON task_inbox_waits
WHEN OLD.state = 'waiting' AND NEW.state = 'matched'
BEGIN
  INSERT INTO agent_input_queue_snapshots (source, message_id, authority, payload, updated_at, phase)
  SELECT 'task-inbox:wait', json_array(NEW.session_id, NEW.wait_id), NEW.session_id,
    json_array(json_object('type', 'task-inbox-ingress', 'value', printf('%s', json_object(
      'sessionId', NEW.session_id, 'waitId', NEW.wait_id, 'clearedAt', NEW.cleared_at,
      'executorId', NEW.executor_id, 'eventType', NEW.event_type, 'eventId', NEW.matched_event_id
    )))), MAX(NEW.created_at, received_at), 'pending'
  FROM task_inbox_observations
  WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id AND event_id = NEW.matched_event_id;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_cancel_wake AFTER UPDATE OF state ON task_inbox_waits
WHEN OLD.state <> 'cancelled' AND NEW.state = 'cancelled'
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE source = 'task-inbox:wait' AND message_id = json_array(NEW.session_id, NEW.wait_id);
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_clear AFTER UPDATE OF cleared_at ON sessions
WHEN OLD.cleared_at IS NOT NEW.cleared_at
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE phase = 'claimed' AND target_session_id = NEW.id AND (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*');
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE phase = 'pending' AND (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = NEW.id, 0)
        ELSE 0 END
      ELSE 0 END;
  UPDATE task_inbox_waits SET state = 'cancelled', matched_event_id = NULL
  WHERE session_id = NEW.id;
  DELETE FROM task_inbox_observations WHERE session_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_delete AFTER UPDATE OF status ON sessions
WHEN NEW.status = 'deleted'
BEGIN
  DELETE FROM agent_input_queue_snapshots WHERE source = 'task-inbox:wait' AND authority = NEW.id;
  DELETE FROM task_inbox_waits WHERE session_id = NEW.id;
  DELETE FROM task_inbox_observations WHERE session_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_hard_delete BEFORE DELETE ON sessions
BEGIN
  DELETE FROM agent_input_queue_snapshots WHERE source = 'task-inbox:wait' AND authority = OLD.id;
  DELETE FROM task_inbox_waits WHERE session_id = OLD.id;
  DELETE FROM task_inbox_observations WHERE session_id = OLD.id;
END;
