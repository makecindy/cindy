import type { DatabaseConstructor } from './worker/runtime.js';

export interface DbSlimmingScanRequest {
  dbFilePath: string;
  archivedBeforeMs: number;
  includeActiveTasks: boolean;
}

export interface DbSlimmingScanCounts {
  activeTaskCount: number;
  deletedTaskCount: number;
  archivedTaskCount: number;
  messageCount: number;
  estimatedMessageBytes: number;
}

export const DB_SLIMMING_SCAN_SQL = `
  WITH target_sessions AS (
    SELECT id, status
      FROM sessions
     WHERE ((status = 'deleted' AND updated_at <= ?)
        OR (status = 'archived' AND updated_at <= ?)
        OR (? = 1 AND status = 'active' AND updated_at <= ?))
       AND EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id)
  )
  SELECT
    (SELECT COUNT(*) FROM target_sessions WHERE status = 'active') AS activeTaskCount,
    (SELECT COUNT(*) FROM target_sessions WHERE status = 'deleted') AS deletedTaskCount,
    (SELECT COUNT(*) FROM target_sessions WHERE status = 'archived') AS archivedTaskCount,
    COUNT(*) AS messageCount,
    COALESCE(SUM(
      octet_length(message.id) +
      octet_length(message.client_id) +
      octet_length(message.role) +
      octet_length(message.content) +
      COALESCE(octet_length(message.tool_use_id), 0) +
      COALESCE(octet_length(message.agent_meta), 0) +
      COALESCE(octet_length(message.agent_kind), 0)
    ), 0) AS estimatedMessageBytes
    FROM messages message
    JOIN target_sessions target ON target.id = message.session_id`;

export function dbSlimmingScanParams({ archivedBeforeMs, includeActiveTasks }: DbSlimmingScanRequest) {
  return [archivedBeforeMs, archivedBeforeMs, includeActiveTasks ? 1 : 0, archivedBeforeMs];
}

export function readDbSlimmingScan(
  input: DbSlimmingScanRequest,
  Database: DatabaseConstructor,
  nativeBinding?: string,
): DbSlimmingScanCounts {
  const db = new Database(input.dbFilePath, { readonly: true, fileMustExist: true, nativeBinding });
  try {
    db.pragma('query_only = ON');
    if (db.pragma('journal_mode', { simple: true }) !== 'wal') {
      throw new Error('database scan requires WAL mode');
    }
    return db.prepare(DB_SLIMMING_SCAN_SQL).get(...dbSlimmingScanParams(input)) as DbSlimmingScanCounts;
  } finally {
    db.close();
  }
}
