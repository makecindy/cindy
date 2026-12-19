import type Database from 'better-sqlite3';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { projectToolResultPresentation } from '@cindy/maker-shared/tool-result-compaction';
import type { CompactSessionToolResultsResult } from '../../client/tx/types.js';

export function createVisibleToolImageCheck(
  project: typeof projectToolResultPresentation,
  mediaKind: typeof managedToolMediaKind,
) {
  const isImageRef = (url: unknown) => typeof url === 'string'
    && (/^cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+$/.test(url) || /^xdt-image:\/\/\S+$/.test(url));
  return (content: string): boolean => {
    if (!content.includes('xdt_') && !content.includes('\\u')) return false;
    let value: unknown = content;
    try {
      for (let layer = 0; layer < 2 && typeof value === 'string'; layer += 1) value = JSON.parse(value);
    } catch { return false; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const result = project(value as Record<string, unknown>);
    if (result._xdt_render_image === false) return false;
    return isImageRef(result.xdt_image_url)
      || (Array.isArray(result.xdt_image_urls) && result.xdt_image_urls.some(isImageRef))
      || (Array.isArray(result.xdt_media_produced) && result.xdt_media_produced.some(url => mediaKind(url) === 'image'));
  };
}

export const hasVisibleToolImage = createVisibleToolImageCheck(projectToolResultPresentation, managedToolMediaKind);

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
  hasVisibleImage: (content: string) => boolean,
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
      if (input.allowActive && hasVisibleImage(row.content)) continue;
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

export const BOT_CONTEXT_BOUNDARIES_CTE_SQL = `WITH bot_boundaries AS (
  SELECT m.session_id, MAX(m.created_at) AS boundary_at
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
   WHERE s.status = 'active' AND s.source = 'bot' AND m.role = 'context_rebuild'
   GROUP BY m.session_id
)`;

export interface OfflineBotSlimmingResult {
  compactedToolResultRows: number;
  compactedToolResultOriginalBytes: number;
  prunedSubagentTranscriptRows: number;
}

export function* compactableOfflineBotToolResults(db: Database.Database, minBytes: number) {
  const rows = db.prepare<[number], { rowid: number; content: string }>(
    `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
     SELECT m.rowid, m.content
       FROM messages m
       JOIN bot_boundaries b ON b.session_id = m.session_id
      WHERE m.role = 'tool_result'
        AND m.created_at < b.boundary_at
        AND length(CAST(m.content AS BLOB)) >= ?
        AND m.content NOT GLOB '{"type":"tool_result_compacted","version":1,*'`,
  ).iterate(minBytes);
  for (const row of rows) {
    if (!hasVisibleToolImage(row.content)) yield row;
  }
}

export function compactOfflineBotHistoryAndTranscripts(
  db: Database.Database,
  options: {
    compactedAt: number;
    toolResultMinBytes: number;
    includeTempTargets?: boolean;
    extractDiagnostics: (content: unknown) => unknown;
  },
): OfflineBotSlimmingResult {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  const hasCol = (table: string, col: string): boolean => hasTable(table)
    && (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some(c => c.name === col);
  const hasBotBoundaryCols = hasCol('sessions', 'source') && hasCol('messages', 'created_at');

  let compactedToolResultRows = 0;
  let compactedToolResultOriginalBytes = 0;
  if (hasBotBoundaryCols) {
    const compactableRows = [...compactableOfflineBotToolResults(db, options.toolResultMinBytes)];
    if (compactableRows.length > 0) {
      const updateToolResult = db.prepare('UPDATE messages SET content = ? WHERE rowid = ?');
      for (const row of compactableRows) {
        const originalBytes = Buffer.byteLength(row.content, 'utf8');
        const diagnostics = options.extractDiagnostics(row.content);
        const nextContent = JSON.stringify(
          diagnostics
            ? { type: 'tool_result_compacted', version: 1, originalBytes, compactedAt: options.compactedAt, diagnostics }
            : { type: 'tool_result_compacted', version: 1, originalBytes, compactedAt: options.compactedAt },
        );
        updateToolResult.run(nextContent, row.rowid);
        compactedToolResultRows += 1;
        compactedToolResultOriginalBytes += originalBytes;
      }
    }
  }

  let prunedSubagentTranscriptRows = 0;
  if (hasTable('subagent_transcript_entries') && hasTable('subagent_runs')) {
    if (options.includeTempTargets) {
      prunedSubagentTranscriptRows += db.prepare(
        `DELETE FROM subagent_transcript_entries
          WHERE run_id IN (SELECT r.id FROM subagent_runs r JOIN temp.db_slimming_targets t ON t.id = r.session_id)`,
      ).run().changes;
    }
    if (hasBotBoundaryCols) {
      prunedSubagentTranscriptRows += db.prepare(
        `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
         DELETE FROM subagent_transcript_entries
          WHERE run_id IN (
            SELECT r.id FROM subagent_runs r JOIN bot_boundaries b ON b.session_id = r.session_id
             WHERE r.status IN ('completed', 'failed', 'stopped') AND COALESCE(r.ended_at, r.updated_at) < b.boundary_at
          )`,
      ).run().changes;
    }
  }
  return { compactedToolResultRows, compactedToolResultOriginalBytes, prunedSubagentTranscriptRows };
}
