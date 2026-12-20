import Database from 'better-sqlite3';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { compactToolCardResult } from '../../shared/toolResultPersistCap.js';

import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory.js';
import type { DbSlimmingScanRequest, ScanAggregateRow } from './dbSlimmingProcessProtocol.js';
import { BOT_CONTEXT_BOUNDARIES_CTE_SQL, compactStoredToolResult } from './worker/opHandlers/toolResultCompactionTx.js';

export const DB_SLIMMING_TOOL_RESULT_MIN_BYTES = 8 * 1024;

export interface DbSlimmingAuxReclaimableSummary {
  chatCacheMessageCount: number;
  chatCacheBytes: number;
  compactableToolResultCount: number;
  compactableToolResultBytes: number;
  pruneableSubagentTranscriptCount: number;
  pruneableSubagentTranscriptBytes: number;
}

function readDbSlimmingAuxSummaryFromDb(
  db: Database.Database,
  options: { toolResultMinBytes?: number; excludeActiveUpdatedBeforeMs?: number } = {},
): DbSlimmingAuxReclaimableSummary {
  const minBytes = Math.max(0, Math.floor(options.toolResultMinBytes ?? DB_SLIMMING_TOOL_RESULT_MIN_BYTES));
  const hasTable = (name: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  const hasCol = (table: string, col: string) => hasTable(table)
    && (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some(c => c.name === col);
  const readPair = (sql: string, ...params: unknown[]) => {
    const row = db.prepare(sql).get(...params) as { count: number; bytes: number };
    return { count: Number(row.count ?? 0), bytes: Number(row.bytes ?? 0) };
  };
  const hasBotBoundaryCols = hasCol('sessions', 'source') && hasCol('messages', 'created_at');
  const excludeActiveBefore = options.excludeActiveUpdatedBeforeMs;
  const chatCache = hasTable('chat_cache_messages')
    ? readPair('SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM chat_cache_messages')
    : { count: 0, bytes: 0 };
  const toolResults = { count: 0, bytes: 0 };
  if (hasBotBoundaryCols) {
    const excludeTargetTasks = excludeActiveBefore !== undefined && hasCol('sessions', 'updated_at');
    const rows = db.prepare(
      `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
       SELECT m.content, length(CAST(m.content AS BLOB)) AS bytes
         FROM bot_boundaries b CROSS JOIN messages m ON m.session_id = b.session_id
         ${excludeTargetTasks ? 'JOIN sessions s ON s.id = b.session_id' : ''}
        WHERE m.role = 'tool_result' AND m.created_at < b.boundary_at
          AND length(CAST(m.content AS BLOB)) >= ?
          AND m.content NOT GLOB '{"type":"tool_result_compacted","version":1,*'
          ${excludeTargetTasks ? 'AND s.updated_at > ?' : ''}`,
    ).iterate(...(excludeTargetTasks ? [minBytes, excludeActiveBefore] : [minBytes])) as Iterable<{ content: string; bytes: number }>;
    const compactedAt = Date.now();
    for (const row of rows) {
      const projected = compactStoredToolResult(
        row.content, row.bytes, compactedAt, extractToolResultDiagnostics, true, compactToolCardResult,
      );
      if (projected === null) continue;
      const bytes = row.bytes - Buffer.byteLength(projected, 'utf8');
      if (bytes <= 0) continue;
      toolResults.count += 1;
      toolResults.bytes += bytes;
    }
  }
  const transcripts = hasBotBoundaryCols && hasTable('subagent_runs') && hasTable('subagent_transcript_entries')
    ? readPair(
      `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
       SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(e.entry AS BLOB))), 0) AS bytes
         FROM subagent_transcript_entries e
         JOIN subagent_runs r ON r.id = e.run_id
         JOIN bot_boundaries b ON b.session_id = r.session_id
        WHERE r.status IN ('completed', 'failed', 'stopped') AND COALESCE(r.ended_at, r.updated_at) < b.boundary_at`,
    )
    : { count: 0, bytes: 0 };
  return {
    chatCacheMessageCount: chatCache.count,
    chatCacheBytes: chatCache.bytes,
    compactableToolResultCount: toolResults.count,
    compactableToolResultBytes: toolResults.bytes,
    pruneableSubagentTranscriptCount: transcripts.count,
    pruneableSubagentTranscriptBytes: transcripts.bytes,
  };
}

export function readDbSlimmingScan({
  dbFilePath, archivedBeforeMs, includeActiveTasks,
}: DbSlimmingScanRequest): ScanAggregateRow {
  const db = new Database(dbFilePath, {
    readonly: true,
    fileMustExist: true,
    nativeBinding: resolveBetterSqliteNativeBinding(),
  });
  try {
    const base = db.prepare(DB_SLIMMING_SCAN_SQL).get(
      archivedBeforeMs, archivedBeforeMs, includeActiveTasks ? 1 : 0, archivedBeforeMs,
    ) as ScanAggregateRow;
    const aux = readDbSlimmingAuxSummaryFromDb(db, {
      toolResultMinBytes: DB_SLIMMING_TOOL_RESULT_MIN_BYTES,
      ...(includeActiveTasks ? { excludeActiveUpdatedBeforeMs: archivedBeforeMs } : {}),
    });
    const auxReclaimableCount =
      aux.chatCacheMessageCount + aux.compactableToolResultCount + aux.pruneableSubagentTranscriptCount;
    const auxReclaimableBytes =
      aux.chatCacheBytes + aux.compactableToolResultBytes + aux.pruneableSubagentTranscriptBytes;
    return auxReclaimableCount > 0 || auxReclaimableBytes > 0
      ? { ...base, auxReclaimableCount, auxReclaimableBytes }
      : base;
  } finally {
    db.close();
  }
}

export function readDbSlimmingAuxSummary(
  dbFilePath: string,
  options: { toolResultMinBytes?: number } = {},
): DbSlimmingAuxReclaimableSummary {
  const db = new Database(dbFilePath, {
    readonly: true,
    fileMustExist: true,
    nativeBinding: resolveBetterSqliteNativeBinding(),
  });
  try {
    return readDbSlimmingAuxSummaryFromDb(db, options);
  } finally {
    db.close();
  }
}

export const DB_SLIMMING_SCAN_SQL = `WITH target_sessions AS (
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
           (SELECT COUNT(*)
              FROM messages message
              JOIN target_sessions target ON target.id = message.session_id) AS messageCount,
           (SELECT COALESCE(SUM(
                     length(CAST(message.id AS BLOB)) +
                     length(CAST(message.client_id AS BLOB)) +
                     length(CAST(message.role AS BLOB)) +
                     length(CAST(message.content AS BLOB)) +
                     COALESCE(length(CAST(message.tool_use_id AS BLOB)), 0) +
                     COALESCE(length(CAST(message.agent_meta AS BLOB)), 0) +
                     COALESCE(length(CAST(message.agent_kind AS BLOB)), 0)
                   ), 0)
              FROM messages message
              JOIN target_sessions target ON target.id = message.session_id) AS estimatedMessageBytes`;
