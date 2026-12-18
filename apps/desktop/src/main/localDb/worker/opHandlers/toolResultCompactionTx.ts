import type Database from 'better-sqlite3';
import type { CompactSessionToolResultsResult } from '../../client/tx/types.js';

export interface CompactSessionToolResultsExtendedInput {
  sessionId: string;
  now: number;
  allowActive: boolean;
  beforeCreatedAt?: number;
  afterCreatedAt: number;
  afterRowid: number;
  maxScanRows: number;
  maxCompactRows: number;
  skipMessageScan: boolean;
  pruneSubagentTranscripts: boolean;
  maxDeleteTranscriptRows: number;
}

export function isBotGroupIdleArchiveEligible(
  db: Database.Database,
  sessionId: string,
  cutoffMs: number,
): boolean {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  if (!hasTable('bot_session_links')) return false;
  const candidate = db.prepare(`
    SELECT l.route_key AS routeKey
      FROM sessions s
      INNER JOIN bot_session_links l ON l.session_id = s.id
     WHERE s.id = ?
       AND s.status = 'active'
       AND s.source = 'bot'
       AND s.pinned_at IS NULL
       AND COALESCE(s.last_activity_at, s.updated_at, s.created_at) < ?
       AND COALESCE(s.active_turn_started_at, 0) <= COALESCE(s.last_turn_ended_at, 0)
       AND l.role = 'group'
       AND l.archived_at IS NULL
       AND (
         l.route_key LIKE '%:thread:%'
         OR l.route_key LIKE '%:talk:%'
         OR l.route_key LIKE '%:plan:%'
         OR l.route_key LIKE '%:personal-digest'
       )
     LIMIT 1
  `).get(sessionId, cutoffMs) as { routeKey: string | null } | undefined;
  if (!candidate || typeof candidate.routeKey !== 'string') return false;

  if (
    hasTable('schedules')
    && db.prepare("SELECT 1 FROM schedules WHERE target_session_id = ? AND status = 'active' LIMIT 1").get(sessionId)
  ) {
    return false;
  }

  if (
    hasTable('bot_delegations')
    && db.prepare(
      "SELECT 1 FROM bot_delegations WHERE (parent_session_id = ? OR child_session_id = ?) AND status IN ('queued', 'running', 'waiting') LIMIT 1",
    ).get(sessionId, sessionId)
  ) {
    return false;
  }

  const planMatch = /:(?:plan|talk):([^:]+)$/.exec(candidate.routeKey);
  if (
    planMatch
    && hasTable('bot_group_plans')
    && db.prepare(
      "SELECT 1 FROM bot_group_plans WHERE id = ? AND status IN ('proposed', 'running', 'waiting') LIMIT 1",
    ).get(planMatch[1])
  ) {
    return false;
  }

  return true;
}

export function runCompactSessionToolResultsExtended(
  db: Database.Database,
  input: CompactSessionToolResultsExtendedInput,
  extractDiagnostics: (content: unknown) => unknown,
): CompactSessionToolResultsResult {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

  const isAlreadyCompacted = (raw: string): boolean => {
    if (!raw.startsWith('{"type":"tool_result_compacted","version":1,')) return false;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      return Boolean(
        parsed
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && parsed.type === 'tool_result_compacted'
        && parsed.version === 1
        && typeof parsed.originalBytes === 'number'
        && Number.isFinite(parsed.originalBytes)
        && parsed.originalBytes >= 0
        && typeof parsed.compactedAt === 'number'
        && Number.isFinite(parsed.compactedAt)
        && parsed.compactedAt >= 0,
      );
    } catch {
      return false;
    }
  };

  return db.transaction((): CompactSessionToolResultsResult => {
    if (input.allowActive) {
      if (
        input.beforeCreatedAt === undefined
        || !Number.isFinite(input.beforeCreatedAt)
        || input.beforeCreatedAt <= 0
      ) {
        return { compactedRows: 0, originalBytes: 0, deletedSubagentTranscriptRows: 0, hasMore: false };
      }
      const session = db.prepare(
        "SELECT id FROM sessions WHERE id = ? AND status = 'active' AND source = 'bot' LIMIT 1",
      ).get(input.sessionId) as { id: string } | undefined;
      if (!session) {
        return { compactedRows: 0, originalBytes: 0, deletedSubagentTranscriptRows: 0, hasMore: false };
      }
      const boundary = db.prepare(
        `SELECT 1
           FROM messages
          WHERE session_id = ?
            AND role IN ('context_rebuild', 'agent_switch')
            AND role = 'context_rebuild'
            AND created_at >= ?
          LIMIT 1`,
      ).get(input.sessionId, input.beforeCreatedAt);
      if (!boundary) {
        return { compactedRows: 0, originalBytes: 0, deletedSubagentTranscriptRows: 0, hasMore: false };
      }
    } else {
      const session = db.prepare(
        "SELECT id FROM sessions WHERE id = ? AND status IN ('archived', 'deleted') LIMIT 1",
      ).get(input.sessionId) as { id: string } | undefined;
      if (!session) {
        return { compactedRows: 0, originalBytes: 0, deletedSubagentTranscriptRows: 0, hasMore: false };
      }
    }

    const scanRows = (
      input.skipMessageScan
        ? []
        : input.beforeCreatedAt !== undefined
          ? db.prepare(`
            SELECT rowid, created_at AS createdAt, role, content
              FROM messages
             WHERE session_id = ?
               AND created_at >= ?
               AND created_at < ?
               AND (created_at > ? OR rowid > ?)
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?
          `).all(
              input.sessionId,
              input.afterCreatedAt,
              input.beforeCreatedAt,
              input.afterCreatedAt,
              input.afterRowid,
              input.maxScanRows,
            )
          : db.prepare(`
            SELECT rowid, created_at AS createdAt, role, content
              FROM messages
             WHERE session_id = ?
               AND created_at >= ?
               AND (created_at > ? OR rowid > ?)
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?
          `).all(
              input.sessionId,
              input.afterCreatedAt,
              input.afterCreatedAt,
              input.afterRowid,
              input.maxScanRows,
            )
    ) as Array<{ rowid: number; createdAt: number; role: string; content: string }>;

    const updateMessage = db.prepare('UPDATE messages SET content = ? WHERE rowid = ?');
    let compactedRows = 0;
    let originalBytes = 0;
    let lastCreatedAt: number | undefined;
    let lastRowid: number | undefined;
    let stoppedOnCompactBudget = false;

    for (const row of scanRows) {
      lastCreatedAt = row.createdAt;
      lastRowid = row.rowid;
      if (row.role !== 'tool_result') continue;
      if (isAlreadyCompacted(row.content)) continue;
      const rowBytes = Buffer.byteLength(row.content, 'utf8');
      const diagnostics = extractDiagnostics(row.content);
      const nextContent = JSON.stringify(
        diagnostics
          ? {
              type: 'tool_result_compacted',
              version: 1,
              originalBytes: rowBytes,
              compactedAt: input.now,
              diagnostics,
            }
          : {
              type: 'tool_result_compacted',
              version: 1,
              originalBytes: rowBytes,
              compactedAt: input.now,
            },
      );
      updateMessage.run(nextContent, row.rowid);
      compactedRows += 1;
      originalBytes += rowBytes;
      if (compactedRows >= input.maxCompactRows) {
        stoppedOnCompactBudget = true;
        break;
      }
    }

    const messageHasMore = stoppedOnCompactBudget || scanRows.length >= input.maxScanRows;

    let deletedSubagentTranscriptRows = 0;
    if (
      input.pruneSubagentTranscripts
      && hasTable('subagent_transcript_entries')
      && hasTable('subagent_runs')
    ) {
      deletedSubagentTranscriptRows =
        input.beforeCreatedAt !== undefined
          ? db.prepare(`
              DELETE FROM subagent_transcript_entries
               WHERE sequence IN (
                 SELECT e.sequence
                   FROM subagent_transcript_entries e
                   INNER JOIN subagent_runs r ON r.id = e.run_id
                  WHERE r.session_id = ?
                    AND r.status IN ('completed', 'failed', 'stopped')
                    AND COALESCE(r.ended_at, r.updated_at) < ?
                  LIMIT ?
               )
            `).run(input.sessionId, input.beforeCreatedAt, input.maxDeleteTranscriptRows).changes
          : db.prepare(`
              DELETE FROM subagent_transcript_entries
               WHERE sequence IN (
                 SELECT e.sequence
                   FROM subagent_transcript_entries e
                   INNER JOIN subagent_runs r ON r.id = e.run_id
                  WHERE r.session_id = ?
                    AND r.status IN ('completed', 'failed', 'stopped')
                  LIMIT ?
               )
            `).run(input.sessionId, input.maxDeleteTranscriptRows).changes;
    }

    const transcriptHasMore = deletedSubagentTranscriptRows >= input.maxDeleteTranscriptRows;
    return {
      compactedRows,
      originalBytes,
      deletedSubagentTranscriptRows,
      hasMore: messageHasMore || transcriptHasMore,
      ...(messageHasMore && lastCreatedAt !== undefined && lastRowid !== undefined
        ? { nextAfterCreatedAt: lastCreatedAt, nextAfterRowid: lastRowid }
        : {}),
    };
  })();
}
