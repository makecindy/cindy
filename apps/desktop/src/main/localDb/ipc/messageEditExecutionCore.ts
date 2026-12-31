import type { DbClient } from '../client/DbClient.js';
import type { messages } from '../schema.js';
import { messageToCamel, extractMessagePreview } from '../mapper.js';
import { parseAgentMetaRecord } from '../messageMutations.js';
import { latestVisiblePreviewRow } from '../latestMessageText.js';
import { isEmptyAssistantContent } from '../sessionListProjection.sql.js';
import { reconcileUpdatedMessagePrRefs, reconcileUpdatedToolResultCards } from '../messagePrRefs.js';
import { assertAccountMessageContentAvailable } from './accountRecordActionsCore.js';
import { createLogger } from '../../logger.js';

const log = createLogger('localDb/messages');
type MessageRow = typeof messages.$inferSelect;
type Check = () => void;

export interface MessageEditEffects {
  mediaCommitted?: true;
  restore(client: DbClient, rows: MessageRow[], guard?: Check): Promise<MessageRow[]>;
  invalidate(id: string): void;
  preview(id: string, value: ReturnType<typeof extractMessagePreview>): void;
}

function isVisibleSessionListPreviewRow(row: MessageRow): boolean {
  if (row.role !== 'user' && row.role !== 'assistant') return false;
  if (row.rewindAt != null) return false;
  if (row.role === 'user' && isAutoResumeUserRow(row.agentMeta)) return false;
  return true;
}

export async function publishMessagePreview(
  client: DbClient | undefined,
  sessionId: string,
  row: MessageRow,
  publish: MessageEditEffects['preview'],
  isCurrent?: () => boolean,
): Promise<void> {
  if (isCurrent?.() === false || !isVisibleSessionListPreviewRow(row)) return;
  let latest: Awaited<ReturnType<typeof latestVisiblePreviewRow>>;
  try {
    latest = await latestVisiblePreviewRow(sessionId, client);
  } catch (err) {
    log.warn('session list preview latest-row check failed (swallowed)', {
      sessionId,
      clientId: row.clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const emptyRow = row.role === 'assistant' && isEmptyAssistantContent(row.content);
  if (isCurrent?.() === false || (!emptyRow && latest?.clientId !== row.clientId)) return;
  const preview = emptyRow
    ? extractMessagePreview(latest?.content, latest?.role)
    : extractMessagePreview(row.content, row.role);
  publish(sessionId, preview);
}

function isAutoResumeUserRow(agentMetaJson: string | null): boolean {
  if (!agentMetaJson) return false;
  try {
    const parsed: unknown = JSON.parse(agentMetaJson);
    return Boolean(
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as { autoResume?: unknown }).autoResume === true,
    );
  } catch {
    return false;
  }
}

export async function finishMessageEdit(
  dbClient: DbClient, sessionId: string, updated: MessageRow | null | undefined,
  effects: MessageEditEffects, isCurrent: () => boolean, guard?: Check, previewCurrent?: () => boolean,
  local?: { commit(row: MessageRow): void; reconcileAssistant?(): Promise<void> },
) {
  if (guard && !effects.mediaCommitted) assertAccountMessageContentAvailable(updated?.content ?? '');
  const row = updated ? (guard
    ? await effects.restore(dbClient, [updated], guard)
    : await effects.restore(dbClient, [updated]))[0] : undefined;
  if (!effects.mediaCommitted) guard?.();
  if (row && (!previewCurrent || isCurrent())) {
    if (row.rewindAt === null && (row.agentKind === 'cc' || row.agentKind === null)
      && typeof parseAgentMetaRecord(row.agentMeta)?.parentUuid === 'string') {
      effects.invalidate(sessionId);
    }
    local?.commit(row);
    await publishMessagePreview(local ? undefined : dbClient, sessionId, row, effects.preview, previewCurrent);
  }
  if (local?.reconcileAssistant) await local.reconcileAssistant();
  else if (row && (row.role === 'user' || row.role === 'assistant')) {
    if (guard) await reconcileUpdatedMessagePrRefs(dbClient, sessionId, row.id, isCurrent, guard);
    else await reconcileUpdatedMessagePrRefs(dbClient, sessionId, row.id, isCurrent);
  } else if (row && row.role === 'tool_result' && isCurrent()) {
    if (guard) await reconcileUpdatedToolResultCards(row, { client: dbClient, guard });
    else await reconcileUpdatedToolResultCards(row);
  }
  return row ? messageToCamel(row) : null;
}

export function createMessageEditExecutor(client: DbClient, check: Check, effects: MessageEditEffects) {
  return async (raw: unknown, deliver: Check, write: Check) => {
    const row = raw as MessageRow;
    const current = () => { check(); deliver(); return true; };
    const guard = () => { current(); write(); };
    current();
    try {
      return await finishMessageEdit(client, row.sessionId, row, effects, current, guard, current);
    } catch (error) {
      current();
      try { write(); } catch { return messageToCamel(row); }
      throw error;
    } finally { current(); }
  };
}
