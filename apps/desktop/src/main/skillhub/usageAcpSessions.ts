import type { SkillUsageTranscriptStreamAnalyzer } from './usageAnalyzer';

export type UsageRowReader = <T>(sql: string, params: unknown[]) => Promise<T[]>;

export interface AcpSessionRow {
  sessionId: string;
  sdkSessionId: string | null;
  mtimeMs: number;
  sizeBytes: number;
}

interface AcpMessageRow {
  position: number;
  role: string;
  content: string;
  toolUseId: string | null;
  isError: number | null;
  createdAt: number;
}

const MESSAGE_PAGE_SIZE = 200;
const ACP_SOURCE_PREFIX = 'cindy-session:';

export const ACP_SESSIONS_SQL = `
  WITH candidates AS (
    SELECT id, sdk_session_id AS sdkSessionId
    FROM sessions
    WHERE agent_kind = 'acp' AND remote_host_id IS NULL AND agent_device_id IS NULL
    UNION
    SELECT id, NULL AS sdkSessionId
    FROM sessions
    WHERE agent_kind <> 'acp' AND remote_host_id IS NULL AND agent_device_id IS NULL
      AND id IN (SELECT session_id FROM messages WHERE role IN ('context_rebuild', 'agent_switch'))
  )
  SELECT
    candidates.id AS sessionId,
    candidates.sdkSessionId AS sdkSessionId,
    MAX(messages.created_at) AS mtimeMs,
    COUNT(*) AS sizeBytes
  FROM candidates
  JOIN messages ON messages.session_id = candidates.id
  GROUP BY candidates.id
  HAVING mtimeMs >= ?
`;

const ACP_MESSAGES_SQL = `
  SELECT
    messages.rowid AS position,
    messages.role AS role,
    CASE
      WHEN messages.role = 'tool_result' AND messages.content NOT LIKE '%name:%' THEN '""'
      ELSE messages.content
    END AS content,
    messages.tool_use_id AS toolUseId,
    CASE WHEN json_valid(messages.agent_meta)
      THEN json_extract(messages.agent_meta, '$.toolResultIsError')
    END AS isError,
    messages.created_at AS createdAt
  FROM messages
  JOIN sessions ON sessions.id = messages.session_id
  WHERE messages.session_id = ?
    AND (messages.created_at, messages.rowid) > (?, ?)
    AND messages.role IN ('user', 'tool_use', 'tool_result')
    AND COALESCE(messages.agent_kind, sessions.agent_kind) = 'acp'
  ORDER BY messages.created_at, messages.rowid
  LIMIT ${MESSAGE_PAGE_SIZE}
`;

export function acpSourcePath(sessionId: string): string {
  return `${ACP_SOURCE_PREFIX}${sessionId}`;
}

export function listRecentAcpSessions(read: UsageRowReader, recentSince: number): Promise<AcpSessionRow[]> {
  return read<AcpSessionRow>(ACP_SESSIONS_SQL, [recentSince]);
}

export async function analyzeAcpSession(
  read: UsageRowReader,
  analyzer: SkillUsageTranscriptStreamAnalyzer,
  sessionId: string,
  recentSince: number,
): Promise<void> {
  let createdAt = recentSince - 1;
  let position = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = await read<AcpMessageRow>(ACP_MESSAGES_SQL, [sessionId, createdAt, position]);
    for (const row of rows) {
      analyzer.pushRecord({
        role: row.role,
        content: parseContent(row.content),
        toolUseId: row.toolUseId,
        isError: row.isError === 1,
        timestamp: row.createdAt,
      });
    }
    const last = rows.at(-1);
    if (!last || rows.length < MESSAGE_PAGE_SIZE) return;
    ({ createdAt, position } = last);
  }
}

function parseContent(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
