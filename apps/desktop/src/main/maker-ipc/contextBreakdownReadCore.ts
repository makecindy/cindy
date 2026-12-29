import type { DbClient } from '../localDb/client/DbClient.js';
import { isDbClientNotReadyError } from '../localDb/client/current.js';
import { computeContextBreakdown, type ContextBreakdownMessageRow } from './contextBreakdownCore.js';

export interface ReadSessionContextBreakdownOptions {
  reportedContextTokens?: number;
  reportedContextWindow?: number;
}

function reported(value: number | undefined, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export async function readContextBreakdown(db: Pick<DbClient, 'query'>, sessionId: string, opts?: ReadSessionContextBreakdownOptions | null) {
  try {
    const rows = await db.query<ContextBreakdownMessageRow & { contextTokens: number | null; contextWindow: number | null }>(
      `SELECT s.context_tokens AS contextTokens, s.context_window AS contextWindow,
              m.id, m.client_id AS clientId, m.role, m.content, m.agent_meta AS agentMeta,
              m.tool_use_id AS toolUseId, m.created_at AS createdAt
         FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
          AND (m.rewind_at IS NULL OR m.role = 'context_rebuild')
          AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        WHERE s.id = ? ORDER BY m.created_at, m.id`, [sessionId]);
    const first = rows[0];
    if (!first) return null;
    return computeContextBreakdown({
      sessionId, messages: first.id == null ? [] : rows,
      reportedContextTokens: reported(opts?.reportedContextTokens, first.contextTokens ?? 0),
      reportedContextWindow: reported(opts?.reportedContextWindow, first.contextWindow ?? 200_000),
    });
  } catch (error) {
    if (isDbClientNotReadyError(error)) return null;
    throw error;
  }
}
