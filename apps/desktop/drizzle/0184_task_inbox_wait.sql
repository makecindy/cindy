CREATE TRIGGER IF NOT EXISTS `agent_input_queue_snapshots_reject_deleted_task` BEFORE INSERT ON `agent_input_queue_snapshots`
WHEN (SELECT status FROM sessions WHERE id = NEW.session_id) = 'deleted'
BEGIN SELECT RAISE(ABORT, 'Cannot write history to a deleted task'); END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `task_inbox_observations` (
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
CREATE TABLE IF NOT EXISTS `task_inbox_waits` (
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
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_match_early AFTER INSERT ON task_inbox_waits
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
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_match_event AFTER INSERT ON task_inbox_observations
BEGIN
  UPDATE task_inbox_waits SET state = 'matched', matched_event_id = NEW.event_id
  WHERE session_id = NEW.session_id AND wait_id = NEW.wait_id AND state = 'waiting'
    AND cleared_at IS NEW.cleared_at AND executor_id = NEW.executor_id AND event_type = NEW.event_type;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_admit_wake AFTER UPDATE OF state ON task_inbox_waits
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
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_cancel_wake AFTER UPDATE OF state ON task_inbox_waits
WHEN OLD.state <> 'cancelled' AND NEW.state = 'cancelled'
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE source = 'task-inbox:wait' AND message_id = json_array(NEW.session_id, NEW.wait_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_clear AFTER UPDATE OF cleared_at ON sessions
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
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_delete AFTER UPDATE OF status ON sessions
WHEN NEW.status = 'deleted'
BEGIN
  DELETE FROM agent_input_queue_snapshots WHERE source = 'task-inbox:wait' AND authority = NEW.id;
  DELETE FROM task_inbox_waits WHERE session_id = NEW.id;
  DELETE FROM task_inbox_observations WHERE session_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_hard_delete BEFORE DELETE ON sessions
BEGIN
  DELETE FROM agent_input_queue_snapshots WHERE source = 'task-inbox:wait' AND authority = OLD.id;
  DELETE FROM task_inbox_waits WHERE session_id = OLD.id;
  DELETE FROM task_inbox_observations WHERE session_id = OLD.id;
END;
