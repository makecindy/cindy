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
  const isVisibleHotWindowRow = (row: { role: string; content: string; agentMeta: string | null }): boolean => {
    if (row.role !== 'user' && row.role !== 'assistant') return false;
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
  const isMirroredCompanionRow = (row: { clientId: string; role: string; content: string; agentMeta: string | null }): boolean => {
    if (row.clientId.startsWith(COMPANION_DIRECT_CLIENT_PREFIX) || row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) return false;
    return isVisibleHotWindowRow(row);
  };
  const LOCAL_CARD_META_KEYS = [
    'voiceCall',
    'mcpApp',
    'botAuthorization',
    'botCollaboration',
    'botTaskResults',
    'botDirectMessage',
    'cindyMakeCompletion',
    'reviewRun',
  ] as const;
  const hasLocalStructuredCard = (row: { clientId: string; agentMeta: string | null }): boolean => {
    if (row.clientId.startsWith('question-reply:')) return true;
    const meta = parseObj(row.agentMeta);
    if (!meta) return false;
    return LOCAL_CARD_META_KEYS.some(key => {
      const value = meta[key];
      return value !== undefined && value !== null && value !== false;
    });
  };
  const hasLocalMediaOrAttachment = (rawContent: string): boolean => {
    if (
      rawContent.includes('cindy-media://')
      || rawContent.includes('xdt-file://')
      || rawContent.includes('xdt-image://')
      || rawContent.includes('xdt-video://')
      || rawContent.includes('xdt-audio://')
    ) {
      return true;
    }
    const parsed = parseContent(rawContent);
    if (hasAttachmentNames(parsed)) return true;
    if (Array.isArray(parsed)) {
      for (const block of parsed) {
        if (!block || typeof block !== 'object') continue;
        const blockType = (block as { type?: unknown }).type;
        if (
          blockType === 'image'
          || blockType === 'document'
          || blockType === 'file'
          || blockType === 'audio'
          || blockType === 'video'
        ) {
          return true;
        }
      }
    }
    return false;
  };
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const empty = (skipReason: 'no_boundary' | 'below_hot_window' | 'no_candidates'): PruneCompanionHotWindowResult => ({
    deletedCount: 0, scannedCount: 0, skippedGate6Count: 0, maxDeletedCreatedAt: null, nextCursor: null, hasMore: false, skipReason,
  });

  return db.transaction(() => {
    const sessionRow = db.prepare('SELECT status FROM sessions WHERE id = ? LIMIT 1').get(sessionId) as { status: string } | undefined;
    if (!sessionRow || sessionRow.status === 'deleted') return empty('no_candidates');
    const boundary = db.prepare(
      `SELECT created_at AS createdAt
         FROM messages
        WHERE session_id = ?
          AND role IN ('context_rebuild', 'agent_switch')
          AND role = 'context_rebuild'
        ORDER BY created_at DESC
        LIMIT 1`,
    ).get(sessionId) as { createdAt: number } | undefined;
    if (!boundary) return empty('no_boundary');

    const visibleChunkSize = Math.min(500, Math.max(keepVisibleMessages, 128));
    const selectVisibleFirst = db.prepare(
      `SELECT id, role, content, agent_meta AS agentMeta, created_at AS createdAt
         FROM messages
        WHERE session_id = ?
          AND role IN ('user', 'assistant')
          AND rewind_at IS NULL
        ORDER BY created_at DESC, +id DESC
        LIMIT ?`,
    );
    const selectVisibleNext = db.prepare(
      `SELECT id, role, content, agent_meta AS agentMeta, created_at AS createdAt
         FROM messages
        WHERE session_id = ?
          AND role IN ('user', 'assistant')
          AND rewind_at IS NULL
          AND created_at <= ?
          AND (created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, +id DESC
        LIMIT ?`,
    );
    let visibleCount = 0;
    let hotWindowCutoffMs: number | undefined;
    let descCursor: { createdAt: number; id: string } | null = null;
    for (;;) {
      const chunk = (
        descCursor
          ? selectVisibleNext.all(sessionId, descCursor.createdAt, descCursor.createdAt, descCursor.createdAt, descCursor.id, visibleChunkSize)
          : selectVisibleFirst.all(sessionId, visibleChunkSize)
      ) as Array<{ id: string; role: string; content: string; agentMeta: string | null; createdAt: number }>;
      if (chunk.length === 0) break;
      for (const candidate of chunk) {
        if (!isVisibleHotWindowRow(candidate)) continue;
        visibleCount += 1;
        if (visibleCount === keepVisibleMessages) {
          hotWindowCutoffMs = candidate.createdAt;
          break;
        }
      }
      if (hotWindowCutoffMs !== undefined || chunk.length < visibleChunkSize) break;
      const last = chunk[chunk.length - 1]!;
      descCursor = { createdAt: last.createdAt, id: last.id };
    }
    if (hotWindowCutoffMs === undefined) return empty('below_hot_window');

    const pruneBeforeMs = Math.min(boundary.createdAt, keepAfterMs, hotWindowCutoffMs);
    if (minCreatedAt !== undefined && minCreatedAt >= pruneBeforeMs) return empty('no_candidates');

    const clauses = [
      'session_id = ?', 'created_at < ?', 'created_at <= ?', '(created_at < ? OR (created_at = ? AND id <= ?))',
      "role IN ('user', 'assistant')",
      'rewind_at IS NULL',
    ];
    const params: unknown[] = [sessionId, pruneBeforeMs, mirrorCreatedAt, mirrorCreatedAt, mirrorCreatedAt, mirrorId];
    if (minCreatedAt !== undefined) { clauses.push('created_at >= ?'); params.push(minCreatedAt); }
    if (afterCursor) {
      clauses.push('created_at >= ?', '(created_at > ? OR (created_at = ? AND id > ?))');
      params.push(afterCursor.createdAt, afterCursor.createdAt, afterCursor.createdAt, afterCursor.id);
    }
    params.push(batchSize);
    const rows = db.prepare(
      `SELECT id, client_id AS clientId, role, content, agent_meta AS agentMeta, created_at AS createdAt FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, +id ASC LIMIT ?`,
    ).all(...params) as Array<{ id: string; clientId: string; role: string; content: string; agentMeta: string | null; createdAt: number }>;
    if (rows.length === 0) return empty('no_candidates');

    const protectedAnchorClientIds = new Set<string>();
    if (tableExists('bot_session_links')) {
      const threadPrefix = `dm-thread:${sessionId}:`;
      const anchorRows = db.prepare(
        `SELECT substr(route_key, ? + 1) AS anchorClientId
           FROM bot_session_links
          WHERE role = 'thread'
            AND archived_at IS NULL
            AND substr(route_key, 1, ?) = ?`,
      ).all(threadPrefix.length, threadPrefix.length, threadPrefix) as Array<{ anchorClientId: string | null }>;
      for (const anchor of anchorRows) {
        if (anchor.anchorClientId) protectedAnchorClientIds.add(anchor.anchorClientId);
      }
    }

    const mediaRefIds = new Set<string>();
    if (tableExists('media_refs')) {
      const candidateRefIds = [...new Set(rows.flatMap(row => [row.id, row.clientId]))];
      if (candidateRefIds.length > 0) {
        const refRows = db.prepare(
          `SELECT ref_id AS refId FROM media_refs WHERE ref_kind = 'message' AND ref_id IN (${candidateRefIds.map(() => '?').join(', ')})`,
        ).all(...candidateRefIds) as Array<{ refId: string }>;
        for (const refRow of refRows) mediaRefIds.add(refRow.refId);
      }
    }

    const shouldPreserve = (row: { id: string; clientId: string; role: string; content: string; agentMeta: string | null }): boolean => {
      if (!isMirroredCompanionRow(row)) return true;
      if (protectedAnchorClientIds.has(row.clientId)) return true;
      if (mediaRefIds.has(row.id) || mediaRefIds.has(row.clientId)) return true;
      if (hasLocalStructuredCard(row)) return true;
      return hasLocalMediaOrAttachment(row.content);
    };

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
