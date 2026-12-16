DROP TRIGGER orca_fork_invalidate_edit;
--> statement-breakpoint
CREATE TRIGGER orca_fork_invalidate_edit BEFORE UPDATE OF content,role,agent_meta,agent_kind,tool_use_id,created_at,rewind_at,client_id,session_id ON messages
      WHEN (OLD.content IS NOT NEW.content OR OLD.role IS NOT NEW.role OR
        (OLD.agent_meta IS NOT NEW.agent_meta AND CASE
          WHEN json_valid(OLD.agent_meta) AND json_valid(NEW.agent_meta)
          THEN NOT (OLD.role IS 'assistant' AND OLD.agent_kind IS 'codex'
            AND json_type(OLD.agent_meta,'$.samplingAttemptPending.runtimeId') IS 'text'
            AND json_type(NEW.agent_meta,'$.samplingAttemptPending') IS 'false'
            AND json_remove(OLD.agent_meta,'$.samplingAttemptPending') = json_remove(NEW.agent_meta,'$.samplingAttemptPending'))
            AND json_remove(OLD.agent_meta,'$.turnCost','$.turnCostIsEstimate','$.turnCostUsd','$.userTurnCost','$.userTurnCostIsEstimate','$.userTurnCostUsd','$.turnUsageDetails')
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
