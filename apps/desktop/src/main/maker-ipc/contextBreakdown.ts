/**
 * Session Context Breakdown IPC & query service.
 *
 * Provides breakdown of context window usage across categories (user, assistant,
 * tools, media, system) and identifies the largest contributors.
 */

import { tryGetDbClient, isDbClientNotReadyError } from '../localDb/client/current.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { requireString } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import {
  computeContextBreakdown,
  type ContextBreakdownMessageRow,
} from './contextBreakdownCore.js';
import type { ContextBreakdownResult } from '../../shared/contextBreakdown.js';

export interface ReadSessionContextBreakdownOptions {
  reportedContextTokens?: number;
  reportedContextWindow?: number;
}

/**
 * Reads session context breakdown from local SQLite database.
 * Returns null if the session is not found or the database is not ready.
 */
export async function readSessionContextBreakdown(
  sessionId: string,
  opts?: ReadSessionContextBreakdownOptions,
): Promise<ContextBreakdownResult | null> {
  const dbClient = tryGetDbClient();
  if (!dbClient) return null;

  try {
    const sessionRow = await dbClient.queryOne<{
      id: string;
      clearedAt: number | null;
      contextTokens: number | null;
      contextWindow: number | null;
    }>(
      `SELECT id, cleared_at AS clearedAt, context_tokens AS contextTokens, context_window AS contextWindow FROM sessions WHERE id = ?`,
      [sessionId],
    );

    if (!sessionRow) return null;

    let sql: string;
    let params: unknown[];
    if (sessionRow.clearedAt != null) {
      sql = `SELECT id, client_id AS clientId, role, content, agent_meta AS agentMeta, tool_use_id AS toolUseId, created_at AS createdAt FROM messages WHERE session_id = ? AND (rewind_at IS NULL OR role = 'context_rebuild') AND created_at > ? ORDER BY created_at ASC, id ASC`;
      params = [sessionId, sessionRow.clearedAt];
    } else {
      sql = `SELECT id, client_id AS clientId, role, content, agent_meta AS agentMeta, tool_use_id AS toolUseId, created_at AS createdAt FROM messages WHERE session_id = ? AND (rewind_at IS NULL OR role = 'context_rebuild') ORDER BY created_at ASC, id ASC`;
      params = [sessionId];
    }

    const messages = await dbClient.query<ContextBreakdownMessageRow>(sql, params);

    const reportedContextTokens =
      typeof opts?.reportedContextTokens === 'number' && opts.reportedContextTokens > 0
        ? opts.reportedContextTokens
        : (sessionRow.contextTokens ?? 0);

    const reportedContextWindow =
      typeof opts?.reportedContextWindow === 'number' && opts.reportedContextWindow > 0
        ? opts.reportedContextWindow
        : (sessionRow.contextWindow ?? 200_000);

    return computeContextBreakdown({
      sessionId,
      reportedContextTokens,
      reportedContextWindow,
      messages,
    });
  } catch (error) {
    if (isDbClientNotReadyError(error)) return null;
    throw error;
  }
}

/**
 * Registers `maker:get-context-breakdown` IPC handler on ipcMain.
 */
export function registerContextBreakdownIpc(ipcMain: {
  handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) => void;
}): void {
  ipcMain.handle(
    MAKER_INVOKE.GET_CONTEXT_BREAKDOWN,
    async (event, sessionId: unknown, opts?: unknown): Promise<ContextBreakdownResult | null> => {
      // Reject remote device-link invokes cleanly
      if (isDeviceLinkInvoke()) return null;

      // Verify that caller is the trusted app renderer
      assertTrustedAppRendererEvent(event as never);

      const validSessionId = requireString(sessionId, 'sessionId');
      const validOpts =
        opts && typeof opts === 'object' && !Array.isArray(opts)
          ? (opts as ReadSessionContextBreakdownOptions)
          : undefined;

      return await readSessionContextBreakdown(validSessionId, validOpts);
    },
  );
}
