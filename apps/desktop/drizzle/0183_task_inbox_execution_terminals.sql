CREATE TABLE IF NOT EXISTS task_inbox_execution_terminals (
  session_id text NOT NULL,
  executor_id text NOT NULL,
  event_id text NOT NULL,
  cleared_at integer,
  result text NOT NULL,
  received_at integer NOT NULL,
  PRIMARY KEY(session_id, executor_id, event_id),
  FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE cascade
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_terminal_reject_conflict BEFORE INSERT ON task_inbox_execution_terminals
WHEN EXISTS (SELECT 1 FROM task_inbox_execution_terminals
  WHERE session_id = NEW.session_id AND executor_id = NEW.executor_id AND event_id = NEW.event_id
    AND (cleared_at IS NOT NEW.cleared_at OR result <> NEW.result))
BEGIN
  SELECT RAISE(ABORT, 'Execution terminal ID already bound to another event');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_terminal_to_waits AFTER INSERT ON task_inbox_execution_terminals
BEGIN
  INSERT OR IGNORE INTO task_inbox_observations(session_id, wait_id, cleared_at, executor_id, event_type, event_id, result, received_at)
  SELECT session_id, wait_id, cleared_at, executor_id, 'execution:terminal', NEW.event_id, NEW.result, NEW.received_at
  FROM task_inbox_waits WHERE session_id = NEW.session_id AND executor_id = NEW.executor_id
    AND cleared_at IS NEW.cleared_at AND event_type = 'execution:terminal' AND state = 'waiting';
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_wait_from_terminal AFTER INSERT ON task_inbox_waits
WHEN NEW.event_type = 'execution:terminal' AND NEW.state = 'waiting'
BEGIN
  INSERT OR IGNORE INTO task_inbox_observations(session_id, wait_id, cleared_at, executor_id, event_type, event_id, result, received_at)
  SELECT session_id, NEW.wait_id, cleared_at, executor_id, 'execution:terminal', event_id, result, received_at
  FROM task_inbox_execution_terminals WHERE session_id = NEW.session_id AND executor_id = NEW.executor_id
    AND cleared_at IS NEW.cleared_at ORDER BY received_at, rowid LIMIT 1;
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE source = 'task-inbox:wait' AND message_id = json_array(NEW.session_id, NEW.wait_id)
    AND EXISTS (SELECT 1 FROM agent_input_queue_snapshots report
      WHERE report.source = 'background-command' AND report.message_id = 'bgcmd:' || NEW.executor_id
        AND COALESCE(report.target_session_id, json_extract(json_extract(report.payload, '$[0].value'), '$.sessionId')) = NEW.session_id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_terminal_clear AFTER UPDATE OF cleared_at ON sessions
WHEN OLD.cleared_at IS NOT NEW.cleared_at
BEGIN
  DELETE FROM task_inbox_execution_terminals WHERE session_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_terminal_delete AFTER UPDATE OF status ON sessions
WHEN NEW.status = 'deleted'
BEGIN
  DELETE FROM task_inbox_execution_terminals WHERE session_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_terminal_hard_delete BEFORE DELETE ON sessions
BEGIN
  DELETE FROM task_inbox_execution_terminals WHERE session_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_inbox_background_terminal AFTER INSERT ON agent_input_queue_snapshots
WHEN NEW.source = 'background-command' AND NEW.phase = 'pending'
  AND NEW.message_id LIKE 'bgcmd:%' AND length(NEW.message_id) > 6
  AND json_valid(json_extract(NEW.payload, '$[0].value'))
  AND json_type(json_extract(NEW.payload, '$[0].value'), '$.sessionClearedAt') IN ('integer', 'null')
  AND json_extract(json_extract(NEW.payload, '$[0].value'), '$.terminalOutcome') IN ('completed', 'failed', 'timeout', 'cancelled', 'abnormal-exit', 'observation-lost')
BEGIN
  INSERT INTO task_inbox_execution_terminals(session_id, executor_id, event_id, cleared_at, result, received_at)
  SELECT s.id, substr(NEW.message_id, 7), 'terminal', s.cleared_at,
    json_object('outcome', json_extract(json_extract(NEW.payload, '$[0].value'), '$.terminalOutcome'),
      'result', substr(COALESCE(json_extract(json_extract(NEW.payload, '$[0].value'), '$.persistedContent'), json_extract(json_extract(NEW.payload, '$[0].value'), '$.text')), 1, 2048)), NEW.updated_at
  FROM sessions s WHERE s.id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId')
    AND s.cleared_at IS json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionClearedAt')
    AND s.status <> 'deleted'
  ON CONFLICT(session_id, executor_id, event_id) DO NOTHING;
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
  WHERE source = 'task-inbox:wait' AND message_id IN (
    SELECT json_array(session_id, wait_id) FROM task_inbox_waits
    WHERE session_id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId')
      AND executor_id = substr(NEW.message_id, 7) AND event_type = 'execution:terminal'
      AND cleared_at IS json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionClearedAt') AND state = 'matched');
END;
