import type { ToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import type Database from 'better-sqlite3';
import type { CompactSessionToolResultsResult } from '../../client/tx/types.js';

export const ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES = 8 * 1024;

type CompactCardResult = (
  text: string, limit: number, diagnostics?: ToolResultDiagnostics, preservePresentation?: boolean,
) => string | null;

export function compactStoredToolResult(
  content: string,
  originalBytes: number,
  compactedAt: number,
  extractDiagnostics: (content: unknown) => ToolResultDiagnostics | undefined,
  preservePresentation: boolean,
  compactCardResult?: CompactCardResult,
): string | null {
  const diagnostics = extractDiagnostics(content);
  const richMarker = /xdt_(?:card_id|anchor_card_id|card_turn_end|image_urls?|video_urls?|audio_urls?|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)/;
  if (preservePresentation) {
    if (content.includes('cindy_process_media') || content.includes('xdt-file://')) return null;
    if (content.includes('target_session_id') && content.includes('wake_kind')) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown> | null;
        if (parsed && !Array.isArray(parsed) && parsed.ok === true
          && typeof parsed.target_session_id === 'string' && typeof parsed.wake_kind === 'string') {
          return null;
        }
      } catch {
      }
    }
    const mediaUrls = content.includes('cindy-media://')
      ? [...new Set(content.match(/cindy-media:\/\/[^\s"'<>\\)\]]+/g) ?? [])]
      : [];
    if (richMarker.test(content)) {
      const projected = compactCardResult?.(content, ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES, diagnostics, true);
      if (!projected || Buffer.byteLength(projected, 'utf8') >= originalBytes) return null;
      if (mediaUrls.length > 0) {
        try {
          const parsedProjected = JSON.parse(projected) as Record<string, unknown>;
          delete parsedProjected.preview;
          const structuredProjected = JSON.stringify(parsedProjected);
          if (mediaUrls.some(url => !structuredProjected.includes(url))) return null;
        } catch {
          return null;
        }
      }
      return projected;
    }
    if (mediaUrls.length > 0) return null;
    if (content.includes('\\u')) {
      const hasPresentationKey = (value: unknown): boolean =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).some(key => richMarker.exec(key)?.[0] === key);
      try {
        const first = JSON.parse(content);
        const payload = typeof first === 'string' ? JSON.parse(first) : first;
        if (hasPresentationKey(payload) || (payload?.ok === true && hasPresentationKey(payload.result))) return null;
      } catch {
      }
    }
  }
  return JSON.stringify({ type: 'tool_result_compacted', version: 1, originalBytes, compactedAt,
    ...(diagnostics ? { diagnostics } : {}) });
}

export interface CompactSessionToolResultsExtendedInput {
  sessionId: string;
  now: number;
  allowActive: boolean;
  beforeCreatedAt?: number;
  afterCreatedAt: number;
  afterRowid: number;
  maxScanRows: number;
  maxCompactRows: number;
  minBytes?: number;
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
  extractDiagnostics: (content: unknown) => ToolResultDiagnostics | undefined,
  compactCardResult?: CompactCardResult,
): CompactSessionToolResultsResult {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  const effectiveMinBytes = input.minBytes !== undefined && Number.isFinite(input.minBytes)
    ? Math.max(0, Math.floor(input.minBytes))
    : (input.allowActive ? ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES : 0);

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
    let preservePresentation = input.allowActive;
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
        "SELECT id, status FROM sessions WHERE id = ? AND status IN ('archived', 'deleted') LIMIT 1",
      ).get(input.sessionId) as { id: string; status: string } | undefined;
      if (!session) {
        return { compactedRows: 0, originalBytes: 0, deletedSubagentTranscriptRows: 0, hasMore: false };
      }
      preservePresentation = session.status === 'archived';
    }

    const scanRows = (
      input.skipMessageScan
        ? []
        : input.beforeCreatedAt !== undefined
          ? db.prepare(`
            SELECT rowid, created_at AS createdAt, role,
                   CASE WHEN role = 'tool_result' THEN content ELSE '' END AS content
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
            SELECT rowid, created_at AS createdAt, role,
                   CASE WHEN role = 'tool_result' THEN content ELSE '' END AS content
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
      if (effectiveMinBytes > 0 && rowBytes < effectiveMinBytes) continue;
      const nextContent = compactStoredToolResult(
        row.content, rowBytes, input.now, extractDiagnostics, preservePresentation, compactCardResult,
      );
      if (nextContent === null) continue;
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

export const BOT_CONTEXT_BOUNDARIES_CTE_SQL = `WITH bot_boundaries AS (
  SELECT m.session_id, MAX(m.created_at) AS boundary_at
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
   WHERE s.status = 'active'
     AND s.source = 'bot'
     AND m.role IN ('context_rebuild', 'agent_switch')
     AND m.role = 'context_rebuild'
   GROUP BY m.session_id
)`;

export interface OfflineBotSlimmingResult {
  compactedToolResultRows: number;
  compactedToolResultOriginalBytes: number;
  prunedSubagentTranscriptRows: number;
  prunedBotTranscriptRows: number;
}

export function compactOfflineBotHistoryAndTranscripts(
  db: Database.Database,
  options: {
    compactedAt: number;
    toolResultMinBytes: number;
    includeTempTargets?: boolean;
    extractDiagnostics: (content: unknown) => ToolResultDiagnostics | undefined;
    compactCardResult?: CompactCardResult;
    batchSize?: number;
  },
): OfflineBotSlimmingResult {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  const hasCol = (table: string, col: string): boolean => hasTable(table)
    && (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some(c => c.name === col);
  const hasBotBoundaryCols = hasCol('sessions', 'source') && hasCol('messages', 'created_at');
  const batchLimit = Math.max(1, Math.min(200, Math.floor(options.batchSize ?? 50)));

  let compactedToolResultRows = 0;
  let compactedToolResultOriginalBytes = 0;
  let prunedTargetTranscriptRows = 0;
  let prunedBotTranscriptRows = 0;
  let createdTempBoundaries = false;

  try {
    let boundaries: Array<{ sessionId: string; boundaryAt: number }> = [];
    if (hasBotBoundaryCols) {
      db.exec('DROP TABLE IF EXISTS temp.db_slimming_bot_boundaries');
      db.exec('CREATE TEMP TABLE db_slimming_bot_boundaries (session_id TEXT PRIMARY KEY, boundary_at INTEGER NOT NULL)');
      createdTempBoundaries = true;
      db.exec(
        `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
         INSERT INTO temp.db_slimming_bot_boundaries (session_id, boundary_at)
         SELECT session_id, boundary_at FROM bot_boundaries WHERE boundary_at IS NOT NULL`,
      );
      boundaries = db.prepare(
        `SELECT session_id AS sessionId, boundary_at AS boundaryAt FROM temp.db_slimming_bot_boundaries
         ${options.includeTempTargets ? 'WHERE session_id NOT IN (SELECT id FROM temp.db_slimming_targets)' : ''}
         ORDER BY session_id ASC`,
      ).all() as Array<{ sessionId: string; boundaryAt: number }>;

      if (boundaries.length > 0) {
        const selectBatch = db.prepare(`
          SELECT rowid, created_at AS createdAt, content
            FROM messages
           WHERE session_id = ?
             AND created_at >= ?
             AND created_at < ?
             AND (created_at > ? OR rowid > ?)
             AND role = 'tool_result'
             AND length(CAST(content AS BLOB)) >= ?
             AND content NOT GLOB '{"type":"tool_result_compacted","version":1,*'
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?
        `);
        const updateToolResult = db.prepare('UPDATE messages SET content = ? WHERE rowid = ?');

        for (const boundary of boundaries) {
          let afterCreatedAt = -1;
          let afterRowid = 0;
          for (;;) {
            const batch = selectBatch.all(
              boundary.sessionId,
              afterCreatedAt,
              boundary.boundaryAt,
              afterCreatedAt,
              afterRowid,
              options.toolResultMinBytes,
              batchLimit,
            ) as Array<{ rowid: number; createdAt: number; content: string }>;
            if (batch.length === 0) break;

            for (const row of batch) {
              afterCreatedAt = row.createdAt;
              afterRowid = row.rowid;
              const originalBytes = Buffer.byteLength(row.content, 'utf8');
              const nextContent = compactStoredToolResult(
                row.content, originalBytes, options.compactedAt, options.extractDiagnostics, true, options.compactCardResult,
              );
              if (nextContent === null) continue;
              updateToolResult.run(nextContent, row.rowid);
              compactedToolResultRows += 1;
              compactedToolResultOriginalBytes += originalBytes;
            }
            if (batch.length < batchLimit) break;
          }
        }
      }
    }

    if (hasTable('subagent_transcript_entries') && hasTable('subagent_runs')) {
      if (createdTempBoundaries) {
        prunedBotTranscriptRows = db.prepare(
          `DELETE FROM subagent_transcript_entries
            WHERE run_id IN (
              SELECT r.id FROM subagent_runs r JOIN temp.db_slimming_bot_boundaries b ON b.session_id = r.session_id
               WHERE r.status IN ('completed', 'failed', 'stopped') AND COALESCE(r.ended_at, r.updated_at) < b.boundary_at
            )`,
        ).run().changes;
      }
      if (options.includeTempTargets) {
        prunedTargetTranscriptRows = db.prepare(
          `DELETE FROM subagent_transcript_entries
            WHERE run_id IN (SELECT r.id FROM subagent_runs r JOIN temp.db_slimming_targets t ON t.id = r.session_id)`,
        ).run().changes;
      }
    }
  } finally {
    if (createdTempBoundaries) {
      db.exec('DROP TABLE IF EXISTS temp.db_slimming_bot_boundaries');
    }
  }

  return {
    compactedToolResultRows,
    compactedToolResultOriginalBytes,
    prunedSubagentTranscriptRows: prunedTargetTranscriptRows + prunedBotTranscriptRows,
    prunedBotTranscriptRows,
  };
}
