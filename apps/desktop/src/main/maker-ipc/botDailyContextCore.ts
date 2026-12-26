export const dailyContextBoundarySql = `
  SELECT m.client_id AS clientId, m.created_at AS createdAt
  FROM bot_profiles p
  JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
  JOIN bot_session_links l ON l.bot_id = p.id AND l.session_id = p.canonical_session_id
  CROSS JOIN messages m ON m.session_id = l.session_id
  WHERE p.canonical_session_id = ? AND p.status = 'active' AND p.hidden_at IS NULL
    AND l.role = 'canonical' AND l.archived_at IS NULL
    AND CASE WHEN json_valid(v.capabilities_json)
      THEN json_type(v.capabilities_json, '$.dailyFreshContext') = 'true' ELSE 0 END
    AND m.created_at > ?
    AND NOT EXISTS (SELECT 1 FROM messages prior WHERE prior.session_id = l.session_id AND prior.client_id = ?)
    AND (
      (m.role = 'context_rebuild' AND (m.rewind_at IS NULL OR m.rewind_at = m.created_at))
      OR (m.role = 'agent_switch' AND m.rewind_at IS NULL)
      OR (
      m.role = 'user'
      AND m.rewind_at IS NULL
      AND CASE WHEN m.agent_meta IS NULL THEN 1 WHEN json_valid(m.agent_meta) THEN
        coalesce(json_extract(m.agent_meta, '$.origin.kind'), 'desktop') = 'desktop'
        AND json_extract(m.agent_meta, '$.sourcePlugin') IS NULL
        AND coalesce(json_extract(m.agent_meta, '$.autoResume'), 0) = 0
        AND coalesce(json_extract(m.agent_meta, '$.silentInput'), 0) = 0
        AND coalesce(json_extract(m.agent_meta, '$.delivery'), '') <> 'steer'
      ELSE 0 END
      AND ltrim(CASE WHEN json_valid(m.content) THEN
        CASE json_type(m.content)
          WHEN 'object' THEN coalesce(json_extract(m.content, '$.text'), '')
          WHEN 'text' THEN json_extract(m.content, '$')
          ELSE m.content END
        ELSE m.content END, char(9,10,11,12,13,32,160,12288)) NOT GLOB '/*'
      AND instr(substr(m.content, 1, 64), '[UI_ACTION_TRIGGER]') = 0
    ))
  ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`;

export type DailyContextBoundary = { clientId: string; createdAt: number };

export function previousLocalDay(boundary: DailyContextBoundary | undefined, now: number): boolean {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return !!boundary && boundary.createdAt > 0 && boundary.createdAt < today.getTime();
}

export async function startDailyContext(input: {
  readBoundary(): Promise<DailyContextBoundary | undefined>;
  blocked(): boolean | Promise<boolean>;
  close(): Promise<void>;
  commit(clientId: string): Promise<void>;
  signal: AbortSignal;
}): Promise<boolean> {
  const boundary = await input.readBoundary();
  if (!boundary || !previousLocalDay(boundary, Date.now()) || await input.blocked()) return false;
  input.signal.throwIfAborted();
  await input.close();
  input.signal.throwIfAborted();
  const latest = await input.readBoundary();
  if (latest?.clientId !== boundary.clientId || latest.createdAt !== boundary.createdAt || await input.blocked()) return false;
  input.signal.throwIfAborted();
  await input.commit(boundary.clientId);
  return true;
}
