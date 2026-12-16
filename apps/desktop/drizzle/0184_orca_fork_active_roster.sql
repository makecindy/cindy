CREATE TRIGGER orca_fork_capture_active_roster AFTER INSERT ON orca_fork_checkpoints
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.roster,'$.members') m JOIN sessions s ON s.id=json_extract(m.value,'$.sessionId')
  WHERE s.status <> 'active'
)
BEGIN
  UPDATE orca_fork_checkpoints SET roster=json_set(NEW.roster,'$.members',(
    SELECT json_group_array(json(m.value) ORDER BY m.key) FROM json_each(NEW.roster,'$.members') m
    JOIN sessions s ON s.id=json_extract(m.value,'$.sessionId') WHERE s.status='active'
  )) WHERE id=NEW.id;
END;
