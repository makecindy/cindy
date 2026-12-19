import type Database from 'better-sqlite3';

export interface PruneCompanionHotWindowCursor { createdAt: number; id: string }
export interface PruneCompanionHotWindowArgs {
  sessionId: string; mirrorCreatedAt: number; mirrorId: string; minCreatedAt?: number;
  keepAfterMs: number; keepVisibleMessages: number; maxAttachmentBytes: number; batchSize: number;
  afterCursor?: PruneCompanionHotWindowCursor;
}
export interface PruneCompanionHotWindowResult {
  deletedCount: number; scannedCount: number; skippedGate6Count: number; maxDeletedCreatedAt: number | null;
  nextCursor: PruneCompanionHotWindowCursor | null; hasMore: boolean;
  skipReason?: 'no_boundary' | 'below_hot_window' | 'no_candidates';
}

export function runPruneCompanionHotWindow(db: Database.Database, rawArgs: unknown): PruneCompanionHotWindowResult {
  const invalid = (msg: string) => Object.assign(new Error(msg), { code: 'INVALID_ARGS' });
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw invalid('messages.pruneCompanionHotWindow args must be an object');
  const a = rawArgs as Record<string, unknown>;
  const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const sessionId = typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId : '';
  const mirrorCreatedAt = fin(a.mirrorCreatedAt) ? a.mirrorCreatedAt : 0;
  const mirrorId = typeof a.mirrorId === 'string' ? a.mirrorId : '';
  const minCreatedAt = fin(a.minCreatedAt) ? a.minCreatedAt : undefined;
  const keepAfterMs = fin(a.keepAfterMs) ? a.keepAfterMs : Number.NaN;
  const keepVisibleMessages = typeof a.keepVisibleMessages === 'number' && Number.isInteger(a.keepVisibleMessages) && a.keepVisibleMessages >= 1 ? a.keepVisibleMessages : 0;
  const maxAttachmentBytes = fin(a.maxAttachmentBytes) && a.maxAttachmentBytes >= 0 ? a.maxAttachmentBytes : Number.NaN;
  const rawBatchSize = fin(a.batchSize) ? Math.floor(a.batchSize) : 0;
  const batchSize = Math.max(1, Math.min(100, rawBatchSize));
  if (!sessionId || mirrorCreatedAt <= 0 || !Number.isFinite(keepAfterMs) || !keepVisibleMessages || !Number.isFinite(maxAttachmentBytes) || rawBatchSize <= 0) {
    throw invalid('messages.pruneCompanionHotWindow received invalid arguments');
  }
  let afterCursor: PruneCompanionHotWindowCursor | undefined;
  if (a.afterCursor !== undefined && a.afterCursor !== null) {
    const c = a.afterCursor as Record<string, unknown>;
    if (typeof c !== 'object' || Array.isArray(c) || !fin(c.createdAt) || typeof c.id !== 'string') throw invalid('messages.pruneCompanionHotWindow afterCursor is invalid');
    afterCursor = { createdAt: c.createdAt, id: c.id };
  }
  const parseObj = (raw: string | null): Record<string, unknown> | null => {
    if (!raw || !raw.trimStart().startsWith('{')) return null;
    try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; }
    catch { return null; }
  };
  const COMPANION_DIRECT_CLIENT_PREFIX = 'chat-direct:';
  const COMPANION_HISTORY_CLIENT_PREFIX = 'cloud-history:';
  const HIDDEN_INPUT_KEYS = ['botTaskCoordination', 'autoResume'] as const;
  const SUBAGENT_PARENT_ID_RE = /^(?:(?:toolu|call)[_-]|chatcmpl-tool-)/iu;
  const COMPAT_TOOL_USE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*_x*\d+(?:_dup\d+)?$/u;
  const isSubagentParentToolUseId = (value: string): boolean => {
    const trimmed = value.trim();
    return SUBAGENT_PARENT_ID_RE.test(trimmed) || COMPAT_TOOL_USE_ID_RE.test(trimmed);
  };
  const parseContent = (raw: string): unknown => {
    const trimmed = raw.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return raw;
    try { return JSON.parse(raw); } catch { return raw; }
  };
  const extractText = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join(' ');
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const preferred = [obj.text, obj.content, obj.message, obj.question, obj.plan].map(extractText).filter(Boolean).join(' ');
      if (preferred) return preferred;
      return Object.values(obj).map(extractText).filter(Boolean).join(' ');
    }
    return '';
  };
  const textBlocksText = (content: unknown): string => {
    if (!Array.isArray(content)) return '';
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
        parts.push((block as { text: string }).text);
      }
    }
    return parts.join('\n\n');
  };
  const preferredObjectText = (obj: Record<string, unknown>): string =>
    [obj.text, obj.content, obj.message, obj.question, obj.plan].map(extractText).filter(Boolean).join(' ');
  const userVisibleText = (content: unknown): string => {
    let raw = '';
    if (typeof content === 'string') raw = content;
    else {
      const blocks = textBlocksText(content);
      if (blocks) raw = blocks;
      else if (content && typeof content === 'object') {
        const obj = content as Record<string, unknown>;
        raw = typeof obj.text === 'string' ? obj.text : preferredObjectText(obj);
      }
    }
    return raw.startsWith('[UI_ACTION_TRIGGER]') ? '' : raw;
  };
  const assistantVisibleText = (content: unknown): string => {
    if (typeof content === 'string') return content;
    const blocks = textBlocksText(content);
    if (blocks) return blocks;
    if (content && typeof content === 'object' && (content as { type?: unknown }).type === 'text' && typeof (content as { text?: unknown }).text === 'string') {
      return (content as { text: string }).text;
    }
    return extractText(content);
  };
  const hasAttachmentNames = (content: unknown): boolean => {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
    const record = content as Record<string, unknown>;
    for (const field of ['images', 'files'] as const) {
      const list = record[field];
      if (Array.isArray(list) && list.length > 0) return true;
    }
    return false;
  };
  const isMirroredCompanionRow = (row: { clientId: string; role: string; content: string; agentMeta: string | null }): boolean => {
    if (row.role !== 'user' && row.role !== 'assistant') return false;
    if (row.clientId.startsWith(COMPANION_DIRECT_CLIENT_PREFIX) || row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) return false;
    const meta = parseObj(row.agentMeta) ?? {};
    if (row.role === 'assistant') {
      if (meta.samplingAttemptPending) return false;
      if (meta.botPrivateReply === true || meta.assistantPhase === 'commentary'
        || (meta.failedSamplingAttempt !== undefined && meta.failedSamplingAttempt !== null)
        || (meta.parentToolUseId ?? null) !== null || (meta.parent_tool_use_id ?? null) !== null
        || (typeof meta.parentUuid === 'string' && !!meta.parentUuid && isSubagentParentToolUseId(meta.parentUuid))) return false;
    } else {
      for (const key of HIDDEN_INPUT_KEYS) {
        if (meta[key] !== undefined && meta[key] !== null && meta[key] !== false) return false;
      }
      const autoReview = meta.autoReviewUserText;
      if (autoReview && typeof autoReview === 'object' && (autoReview as { kind?: string }).kind !== 'agent-request') return false;
    }
    const content = parseContent(row.content);
    const im = row.role === 'user' && meta.imSource && typeof meta.imSource === 'object' ? meta.imSource as Record<string, unknown> : null;
    const imText = row.role === 'user' && typeof im?.userText === 'string' && im.userText.trim() ? im.userText.trim() : '';
    if (row.role === 'user') {
      const typed = imText || userVisibleText(content).trim();
      if (typed) return true;
      return hasAttachmentNames(content);
    }
    const typed = assistantVisibleText(content);
    if (typed.includes('\uE200') || typed.includes('<|')) return false;
    return typed.trim().length > 0;
  };
  const shouldPreserve = (row: { clientId: string; role: string; content: string; agentMeta: string | null }): boolean => {
    if (!isMirroredCompanionRow(row)) return true;
    const body = parseObj(row.content);
    if (!body) return false;
    for (const field of ['images', 'files'] as const) {
      const list = body[field];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).size === 'number' && ((item as Record<string, unknown>).size as number) > maxAttachmentBytes) return true;
      }
    }
    return false;
  };
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const hasSessionColumn = (col: string) => (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).some(row => row.name === col);
  const readMessageText = (raw: string): string => {
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) return raw;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'string') {
        const inner = parseObj(parsed);
        return inner && typeof inner.text === 'string' ? inner.text : parsed;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const text = (parsed as Record<string, unknown>).text;
        return typeof text === 'string' ? text : '';
      }
      return raw;
    } catch { return raw; }
  };
  const empty = (skipReason: 'no_boundary' | 'below_hot_window' | 'no_candidates'): PruneCompanionHotWindowResult => ({
    deletedCount: 0, scannedCount: 0, skippedGate6Count: 0, maxDeletedCreatedAt: null, nextCursor: null, hasMore: false, skipReason,
  });

  return db.transaction(() => {
    const sessionHasClearedAt = hasSessionColumn('cleared_at');
    const sessionRow = (sessionHasClearedAt
      ? db.prepare('SELECT status, cleared_at AS clearedAt FROM sessions WHERE id = ? LIMIT 1').get(sessionId)
      : db.prepare('SELECT status, NULL AS clearedAt FROM sessions WHERE id = ? LIMIT 1').get(sessionId)) as { status: string; clearedAt: number | null } | undefined;
    if (!sessionRow || sessionRow.status === 'deleted') return empty('no_candidates');
    const sessionClearedAt = typeof sessionRow.clearedAt === 'number' && Number.isFinite(sessionRow.clearedAt) ? sessionRow.clearedAt : null;
    const boundary = db.prepare("SELECT created_at AS createdAt FROM messages WHERE session_id = ? AND role IN ('context_rebuild', 'agent_switch') ORDER BY created_at DESC LIMIT 1")
      .get(sessionId) as { createdAt: number } | undefined;
    if (!boundary) return empty('no_boundary');
    const nth = db.prepare("SELECT created_at AS createdAt FROM messages WHERE session_id = ? AND role IN ('user', 'assistant') AND rewind_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?")
      .get(sessionId, keepVisibleMessages - 1) as { createdAt: number } | undefined;
    if (!nth) return empty('below_hot_window');
    let pruneBeforeMs = Math.min(boundary.createdAt, keepAfterMs, nth.createdAt);
    if (tableExists('bot_session_links')) {
      const threadPrefix = `dm-thread:${sessionId}:`;
      const canonicalLink = db.prepare("SELECT bot_id AS botId FROM bot_session_links WHERE session_id = ? AND role = 'canonical' AND archived_at IS NULL LIMIT 1")
        .get(sessionId) as { botId: string } | undefined;
      const anchorVisibleSql = `m.role IN ('user', 'assistant') AND m.rewind_at IS NULL AND (m.role = 'user' OR m.agent_meta IS NULL OR CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta, '$.failedSamplingAttempt') IS NULL ELSE 0 END) AND (? IS NULL OR m.created_at > ?)`;
      const earliestAnchor = (canonicalLink
        ? db.prepare(
            `SELECT m.created_at AS createdAt, m.rowid AS rowid
               FROM bot_session_links l
               INNER JOIN sessions t ON t.id = l.session_id
               INNER JOIN messages m ON m.session_id = ? AND m.client_id = substr(l.route_key, length(?) + 1)
              WHERE l.bot_id = ?
                AND l.role = 'thread'
                AND l.archived_at IS NULL
                AND t.status = 'active'
                AND substr(l.route_key, 1, length(?)) = ?
                AND ${anchorVisibleSql}
              ORDER BY m.created_at ASC, m.rowid ASC
              LIMIT 1`,
          ).get(sessionId, threadPrefix, canonicalLink.botId, threadPrefix, threadPrefix, sessionClearedAt, sessionClearedAt)
        : db.prepare(
            `SELECT m.created_at AS createdAt, m.rowid AS rowid
               FROM bot_session_links l
               INNER JOIN sessions t ON t.id = l.session_id
               INNER JOIN messages m ON m.session_id = ? AND m.client_id = substr(l.route_key, length(?) + 1)
              WHERE l.role = 'thread'
                AND l.archived_at IS NULL
                AND t.status = 'active'
                AND substr(l.route_key, 1, length(?)) = ?
                AND ${anchorVisibleSql}
              ORDER BY m.created_at ASC, m.rowid ASC
              LIMIT 1`,
          ).get(sessionId, threadPrefix, threadPrefix, threadPrefix, sessionClearedAt, sessionClearedAt)) as { createdAt: number; rowid: number } | undefined;
      if (earliestAnchor && Number.isFinite(earliestAnchor.createdAt)) {
        let anchorBoundaryMs = earliestAnchor.createdAt;
        let scanCreatedAt = earliestAnchor.createdAt;
        let scanRowid = earliestAnchor.rowid;
        let inclusive = 1;
        let resolvedBoundary = false;
        const priorUserStmt = db.prepare(
          `SELECT created_at AS createdAt, rowid, content, agent_meta AS agentMeta
             FROM messages
            WHERE session_id = ?
              AND role = 'user'
              AND rewind_at IS NULL
              AND (? IS NULL OR created_at > ?)
              AND (created_at < ? OR (created_at = ? AND (rowid < ? OR (? = 1 AND rowid = ?))))
            ORDER BY created_at DESC, rowid DESC
            LIMIT 32`,
        );
        for (let pageIndex = 0; pageIndex < 16; pageIndex += 1) {
          const priorUsers = priorUserStmt.all(
            sessionId, sessionClearedAt, sessionClearedAt, scanCreatedAt, scanCreatedAt, scanRowid, inclusive, scanRowid,
          ) as Array<{ createdAt: number; rowid: number; content: string; agentMeta: string | null }>;
          for (const candidate of priorUsers) {
            const meta = parseObj(candidate.agentMeta);
            if (meta?.autoResume === true || meta?.delivery === 'steer') continue;
            if (readMessageText(candidate.content).startsWith('[UI_ACTION_TRIGGER]')) continue;
            anchorBoundaryMs = candidate.createdAt;
            resolvedBoundary = true;
            break;
          }
          if (resolvedBoundary) break;
          if (priorUsers.length < 32) {
            resolvedBoundary = true;
            break;
          }
          const oldest = priorUsers[priorUsers.length - 1]!;
          scanCreatedAt = oldest.createdAt;
          scanRowid = oldest.rowid;
          inclusive = 0;
        }
        if (!resolvedBoundary) return empty('no_candidates');
        pruneBeforeMs = Math.min(pruneBeforeMs, anchorBoundaryMs);
      }
    }
    if (minCreatedAt !== undefined && minCreatedAt >= pruneBeforeMs) return empty('no_candidates');

    const clauses = [
      'session_id = ?', 'created_at < ?', 'created_at <= ?', '(created_at < ? OR (created_at = ? AND id <= ?))',
      "role IN ('user', 'assistant')",
      "NOT (role IN ('user', 'assistant') AND rewind_at IS NOT NULL)",
    ];
    const params: unknown[] = [sessionId, pruneBeforeMs, mirrorCreatedAt, mirrorCreatedAt, mirrorCreatedAt, mirrorId];
    if (minCreatedAt !== undefined) { clauses.push('created_at >= ?'); params.push(minCreatedAt); }
    if (afterCursor) {
      clauses.push('created_at >= ?', '(created_at > ? OR (created_at = ? AND id > ?))');
      params.push(afterCursor.createdAt, afterCursor.createdAt, afterCursor.createdAt, afterCursor.id);
    }
    params.push(batchSize);
    const rows = db.prepare(
      `SELECT id, client_id AS clientId, role, content, agent_meta AS agentMeta, created_at AS createdAt FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(...params) as Array<{ id: string; clientId: string; role: string; content: string; agentMeta: string | null; createdAt: number }>;
    if (rows.length === 0) return empty('no_candidates');

    const toDelete = rows.filter(row => !shouldPreserve(row));
    let maxDeletedCreatedAt: number | null = null;
    if (toDelete.length > 0) {
      const ids = toDelete.map(row => row.id);
      const q = ids.map(() => '?').join(', ');
      if (tableExists('embedding_jobs')) {
        if (tableExists('deleted_chat_vector_rows')) {
          db.prepare(`INSERT OR IGNORE INTO deleted_chat_vector_rows (rowid) SELECT rowid FROM embedding_jobs WHERE source = 'chat' AND source_id IN (${q})`).run(...ids);
        }
        db.prepare(`DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id IN (${q})`).run(...ids);
      }
      if (tableExists('media_refs')) {
        const refIds = [...new Set(toDelete.flatMap(row => [row.id, row.clientId]))];
        db.prepare(`DELETE FROM media_refs WHERE ref_kind = 'message' AND ref_id IN (${refIds.map(() => '?').join(', ')})`).run(...refIds);
      }
      db.prepare(`DELETE FROM messages WHERE session_id = ? AND id IN (${q})`).run(sessionId, ...ids);
      db.prepare('UPDATE sessions SET list_message_count = NULL WHERE id = ?').run(sessionId);
      maxDeletedCreatedAt = toDelete.reduce((max, row) => Math.max(max, row.createdAt), toDelete[0]!.createdAt);
    }
    const tail = rows[rows.length - 1]!;
    return {
      deletedCount: toDelete.length, scannedCount: rows.length, skippedGate6Count: rows.length - toDelete.length,
      maxDeletedCreatedAt, nextCursor: { createdAt: tail.createdAt, id: tail.id }, hasMore: rows.length === batchSize,
    };
  }).immediate();
}
