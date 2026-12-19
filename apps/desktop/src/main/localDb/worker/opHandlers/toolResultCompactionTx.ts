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
         OR l.route_key LIKE '%:plan:%'
         OR l.route_key LIKE '%:personal-digest'
       )
       AND l.route_key NOT LIKE '%:talk:%'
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

  if (candidate.routeKey.includes(':talk:')) {
    return false;
  }

  if (candidate.routeKey.includes(':plan:')) {
    const localPlanMatch = /^group:([^:]+):plan:([^:]+)$/.exec(candidate.routeKey);
    if (!localPlanMatch || !hasTable('bot_group_plans')) {
      return false;
    }
    const terminalPlan = db.prepare(
      "SELECT 1 FROM bot_group_plans WHERE id = ? AND group_id = ? AND status IN ('done', 'stopped', 'dismissed', 'superseded') LIMIT 1",
    ).get(localPlanMatch[2], localPlanMatch[1]);
    if (!terminalPlan) {
      return false;
    }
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

  const shouldPreserveActiveToolResult = (rawContent: string, rawAgentMeta: string | null): boolean => {
    if (typeof rawAgentMeta === 'string' && rawAgentMeta.includes('mcpApp')) {
      try {
        const meta = JSON.parse(rawAgentMeta) as Record<string, unknown> | null;
        if (meta && typeof meta === 'object' && !Array.isArray(meta) && Boolean(meta.mcpApp)) {
          return true;
        }
      } catch {
        return true;
      }
    }

    const asPlainObject = (value: unknown): Record<string, unknown> | null =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;

    const projectPresentation = (outer: Record<string, unknown>): Record<string, unknown> => {
      if (outer.ok !== true) return outer;
      const inner = asPlainObject(outer.result);
      if (!inner) return outer;
      return {
        ...inner,
        ...outer,
        ...(inner._xdt_render_image === false ? { _xdt_render_image: false } : {}),
      };
    };

    const isManagedMediaUrl = (value: unknown): boolean =>
      typeof value === 'string'
      && (
        value.startsWith('xdt-image://')
        || value.startsWith('xdt-video://')
        || value.startsWith('xdt-audio://')
        || value.startsWith('cindy-media://')
      );

    const hasNonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

    const hasNestedFileUri = (root: unknown): boolean => {
      if (!rawContent.includes('xdt-file:') && !rawContent.includes('\\u')) return false;
      const pending: unknown[] = [root];
      let visited = 0;
      while (pending.length > 0) {
        if (visited >= 2048) return true;
        visited += 1;
        const current = pending.pop();
        if (typeof current === 'string') {
          if (current.includes('xdt-file://') && /xdt-file:\/\/[^\s"<>\\)]+/.test(current)) {
            return true;
          }
          continue;
        }
        if (Array.isArray(current)) {
          for (const item of current) pending.push(item);
          continue;
        }
        const record = asPlainObject(current);
        if (record) {
          for (const val of Object.values(record)) pending.push(val);
        }
      }
      return false;
    };

    const hasOrcaDispatchResult = (list: unknown): boolean => {
      if (!Array.isArray(list)) return false;
      for (const entry of list) {
        const item = asPlainObject(entry);
        if (item && typeof item.worker_session_id === 'string' && item.worker_session_id.length > 0) {
          return true;
        }
      }
      return false;
    };

    const hasVisibleObject = (outer: Record<string, unknown>): boolean => {
      if (Boolean(outer.mcpApp) || Boolean(outer.mcpAppHistory)) return true;
      const projected = projectPresentation(outer);
      const outerData = asPlainObject(outer.data);
      const projectedData = asPlainObject(projected.data);
      if (
        (typeof projected.xdt_card_id === 'string' && projected.xdt_card_id.length > 0)
        || (typeof projected.xdt_anchor_card_id === 'string' && projected.xdt_anchor_card_id.length > 0)
        || projected.xdt_card_turn_end === true
      ) {
        return true;
      }
      if (
        (outer.ok === true && typeof outer.target_session_id === 'string' && outer.target_session_id.length > 0)
        || (projected.ok === true && typeof projected.target_session_id === 'string' && projected.target_session_id.length > 0)
        || (outer.ok === true && outer.status === 'in_progress' && typeof outer.batch_id === 'string' && outer.batch_id.length > 0)
        || (projected.ok === true && projected.status === 'in_progress' && typeof projected.batch_id === 'string' && projected.batch_id.length > 0)
        || (typeof outer.worker_session_id === 'string' && outer.worker_session_id.length > 0)
        || (typeof projected.worker_session_id === 'string' && projected.worker_session_id.length > 0)
        || (typeof outerData?.worker_session_id === 'string' && outerData.worker_session_id.length > 0)
        || (typeof projectedData?.worker_session_id === 'string' && projectedData.worker_session_id.length > 0)
        || outer.reply_access_prompt === true
        || projected.reply_access_prompt === true
        || outerData?.reply_access_prompt === true
        || projectedData?.reply_access_prompt === true
        || hasOrcaDispatchResult(outer.results)
        || hasOrcaDispatchResult(projected.results)
        || hasOrcaDispatchResult(outerData?.results)
        || hasOrcaDispatchResult(asPlainObject(outerData?.data)?.results)
        || hasOrcaDispatchResult(projectedData?.results)
      ) {
        return true;
      }
      const batches = Array.isArray(outer.creation_batches)
        ? outer.creation_batches
        : Array.isArray(projected.creation_batches)
          ? projected.creation_batches
          : null;
      if (batches) {
        for (const batch of batches) {
          if (hasOrcaDispatchResult(asPlainObject(batch)?.results)) return true;
        }
      }
      if (hasNonEmptyArray(projected.cindy_process_media) || hasNonEmptyArray(outer.cindy_process_media)) {
        return true;
      }
      const delivery = asPlainObject(projected.native_image_delivery) ?? asPlainObject(outer.native_image_delivery);
      if ((projected.kind === 'generation' || outer.kind === 'generation') && delivery?.state === 'failed') {
        return true;
      }
      if (projected._xdt_render_image !== false) {
        if (
          isManagedMediaUrl(projected.xdt_image_url)
          || isManagedMediaUrl(projected.xdt_video_url)
          || isManagedMediaUrl(projected.xdt_audio_url)
          || hasNonEmptyArray(projected.xdt_image_urls)
          || hasNonEmptyArray(projected.xdt_video_urls)
          || hasNonEmptyArray(projected.xdt_audio_urls)
          || hasNonEmptyArray(projected.xdt_audio_tracks)
          || hasNonEmptyArray(projected._xdt_audio_tracks)
          || hasNonEmptyArray(projected.xdt_media_produced)
          || hasNonEmptyArray(projected._xdt_model_files)
        ) {
          return true;
        }
        const actions = asPlainObject(projected._xdt_actions);
        if (actions && hasNonEmptyArray(actions.buttons)) {
          return true;
        }
        if (hasNestedFileUri(outer)) {
          return true;
        }
      }
      return false;
    };

    const hasVisibleString = (text: string, depth: number): boolean => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      if (
        !trimmed.includes('xdt_')
        && !trimmed.includes('xdt-')
        && !trimmed.includes('cindy-media:')
        && !trimmed.includes('cindy_process_media')
        && !trimmed.includes('native_image_delivery')
        && !trimmed.includes('target_session_id')
        && !trimmed.includes('worker_session_id')
        && !trimmed.includes('batch_id')
        && !trimmed.includes('reply_access_prompt')
        && !trimmed.includes('mcpApp')
        && !trimmed.includes('\\u')
        && !trimmed.includes('image')
        && !trimmed.includes('video')
        && !trimmed.includes('inputImage')
        && !trimmed.includes('resource')
      ) {
        return false;
      }
      const unwrapped = trimmed.startsWith('<tool_use_error>') && trimmed.endsWith('</tool_use_error>')
        ? trimmed.slice('<tool_use_error>'.length, -'</tool_use_error>'.length).trim()
        : trimmed;
      if (!unwrapped) return false;
      if (/^(?:cindy-media|xdt-file|xdt-image|xdt-video|xdt-audio):\/\/\S+$/.test(unwrapped)) {
        return true;
      }
      if (/xdt-file:\/\/[^\s"<>\\)]+/.test(unwrapped)) {
        return true;
      }
      if (depth >= 8) return false;
      const first = unwrapped[0];
      if (first !== '{' && first !== '[' && first !== '"') return false;
      try {
        const parsed = JSON.parse(unwrapped) as unknown;
        return hasVisibleValue(parsed, depth + 1);
      } catch {
        return false;
      }
    };

    const hasVisibleValue = (value: unknown, depth: number): boolean => {
      if (typeof value === 'string') {
        return hasVisibleString(value, depth);
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (hasVisibleValue(item, depth + 1)) return true;
        }
        return false;
      }
      const obj = asPlainObject(value);
      if (!obj) return false;
      if (
        obj.type === 'image'
        || obj.type === 'video'
        || obj.type === 'inputImage'
        || obj.type === 'resource'
      ) {
        return true;
      }
      if (hasVisibleObject(obj)) return true;
      if (depth >= 8) return false;
      if (typeof obj.text === 'string' && hasVisibleString(obj.text, depth + 1)) {
        return true;
      }
      if (obj.content !== undefined && hasVisibleValue(obj.content, depth + 1)) {
        return true;
      }
      return false;
    };

    if (
      !rawContent.includes('xdt_')
      && !rawContent.includes('xdt-')
      && !rawContent.includes('cindy-media:')
      && !rawContent.includes('cindy_process_media')
      && !rawContent.includes('native_image_delivery')
      && !rawContent.includes('target_session_id')
      && !rawContent.includes('worker_session_id')
      && !rawContent.includes('batch_id')
      && !rawContent.includes('reply_access_prompt')
      && !rawContent.includes('mcpApp')
      && !rawContent.includes('\\u')
      && !rawContent.includes('image')
      && !rawContent.includes('video')
      && !rawContent.includes('inputImage')
      && !rawContent.includes('resource')
    ) {
      return false;
    }

    try {
      const parsed = JSON.parse(rawContent) as unknown;
      return hasVisibleValue(parsed, 0);
    } catch {
      return hasVisibleString(rawContent, 0);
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
            SELECT rowid, created_at AS createdAt, role, content, agent_meta AS agentMeta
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
            SELECT rowid, created_at AS createdAt, role, content, agent_meta AS agentMeta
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
    ) as Array<{ rowid: number; createdAt: number; role: string; content: string; agentMeta: string | null }>;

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
      if (input.allowActive && shouldPreserveActiveToolResult(row.content, row.agentMeta)) continue;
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
    const compactableRows = db.prepare(
      `${BOT_CONTEXT_BOUNDARIES_CTE_SQL}
       SELECT m.rowid, m.content
         FROM messages m
         JOIN bot_boundaries b ON b.session_id = m.session_id
        WHERE m.role = 'tool_result'
          AND m.created_at < b.boundary_at
          AND length(CAST(m.content AS BLOB)) >= ?
          AND m.content NOT GLOB '{"type":"tool_result_compacted","version":1,*'`,
    ).all(options.toolResultMinBytes) as Array<{ rowid: number; content: string }>;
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
