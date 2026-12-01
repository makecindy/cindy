import { getDbClient } from './localDb/client/current.js';
import type { DbClient } from './localDb/client/DbClient.js';
import { botTaskResultKey, readBotCollaborationMeta, readBotTaskResults, taskResultClientIdForInput, type BotCollaborationMeta } from '../shared/botCollaboration.js';

type ResultInput = { inputClientId: string; receiptId: string };

function toResultInputs(inputClientIds: readonly string[]): ResultInput[] {
  return [...new Set(inputClientIds)].flatMap(inputClientId => {
    const receiptId = taskResultClientIdForInput(inputClientId);
    return receiptId ? [{ inputClientId, receiptId }] : [];
  });
}

async function recoverCompletionInputIds(
  sessionId: string,
  reply: { createdAt: number; rowid: number },
  db: Pick<DbClient, 'query'>,
): Promise<string[]> {
  const rows = await db.query<{ clientId: string }>(`
    SELECT input.client_id AS clientId
    FROM messages input
    JOIN sessions s ON s.id = input.session_id
    JOIN bot_session_links b ON b.session_id = s.id
    WHERE input.session_id = ? AND input.role = 'user' AND input.rewind_at IS NULL
      AND input.client_id GLOB 'bot-delegation-completion:*'
      AND s.source = 'bot' AND b.role IN ('canonical', 'history')
      AND input.created_at < ? AND input.rowid < ?
      AND NOT EXISTS (SELECT 1 FROM messages sealed
        WHERE sealed.session_id = input.session_id AND sealed.role = 'assistant' AND sealed.rewind_at IS NULL
          AND json_extract(CASE WHEN json_valid(sealed.agent_meta) THEN sealed.agent_meta ELSE '{}' END, '$.turnCompleted') = 1
          AND (sealed.created_at > input.created_at OR (sealed.created_at = input.created_at AND sealed.rowid > input.rowid))
          AND (sealed.created_at < ? OR (sealed.created_at = ? AND sealed.rowid < ?)))
  `, [
    sessionId,
    reply.createdAt, reply.rowid,
    reply.createdAt, reply.createdAt, reply.rowid,
  ]);
  return rows.map(row => row.clientId);
}

export async function readTaskResultsForReply(
  sessionId: string, replyClientId: string, inputClientIds: readonly string[],
  db: Pick<DbClient, 'queryOne' | 'query'> = getDbClient(),
): Promise<BotCollaborationMeta[]> {
  const reply = await db.queryOne<{
    botId: string; content: string; agentMeta: string | null; createdAt: number; rowid: number;
  }>(`
    SELECT b.bot_id AS botId, m.content, m.agent_meta AS agentMeta, m.created_at AS createdAt, m.rowid
    FROM messages m JOIN sessions s ON s.id = m.session_id
    JOIN bot_session_links b ON b.session_id = s.id
    WHERE m.session_id = ? AND m.client_id = ? AND m.role = 'assistant'
      AND m.rewind_at IS NULL AND s.source = 'bot' AND b.role IN ('canonical', 'history')
      AND NOT EXISTS (SELECT 1 FROM messages later WHERE later.session_id = m.session_id
        AND later.rewind_at IS NULL AND later.role IN ('tool_use', 'tool_result')
        AND (later.created_at > m.created_at OR (later.created_at = m.created_at AND later.rowid > m.rowid)))
  `, [sessionId, replyClientId]);
  if (!reply) return [];
  const snapshot = [...new Set(inputClientIds)];
  const inputs = toResultInputs(snapshot.length ? snapshot : await recoverCompletionInputIds(sessionId, reply, db));
  if (!inputs.length) return [];
  let meta: Record<string, unknown>;
  let content: unknown;
  try { meta = JSON.parse(reply.agentMeta ?? '{}'); content = JSON.parse(reply.content); } catch { return []; }
  if (typeof content !== 'string' || !content.trim() || meta.assistantPhase === 'commentary'
    || meta.parentUuid || meta.botPrivateReply || meta.botCollaboration || meta.botDirectMessage) return [];
  const results = meta.turnCompleted === true ? readBotTaskResults(meta.botTaskResults) : [];
  const attached = new Set(results.map(botTaskResultKey));
  for (const { inputClientId, receiptId } of inputs) {
    const row = await db.queryOne<{ agentMeta: string }>(`
      SELECT receipt.agent_meta AS agentMeta FROM messages receipt
      JOIN messages input ON input.session_id = receipt.session_id AND input.client_id = ?
        AND input.role = 'user' AND input.rewind_at IS NULL
        AND input.created_at < ? AND input.rowid < ?
      WHERE receipt.session_id = ? AND receipt.client_id = ?
        AND receipt.role = 'assistant' AND receipt.rewind_at IS NULL
    `, [inputClientId, reply.createdAt, reply.rowid, sessionId, receiptId]);
    if (!row) continue;
    let card: BotCollaborationMeta | null;
    try { card = readBotCollaborationMeta(JSON.parse(row.agentMeta).botCollaboration); } catch { continue; }
    if (card?.role !== 'delegation-result' || !card.result || card.parentSessionId !== sessionId
      || card.fromBotId !== reply.botId || botTaskResultKey(card) !== receiptId) continue;
    const existing = await db.queryOne<{ found: number }>(`
      WITH historic_replies AS (
        SELECT CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END AS meta
        FROM messages
        WHERE session_id = ? AND client_id != ? AND role = 'assistant' AND rewind_at IS NULL
      )
      SELECT 1 AS found FROM historic_replies, json_each(meta, '$.botTaskResults') r
      WHERE json_extract(meta, '$.turnCompleted') = 1
        AND json_extract(CASE WHEN r.type = 'object' THEN r.value ELSE '{}' END, '$.delegationId') = ?
        AND json_extract(CASE WHEN r.type = 'object' THEN r.value ELSE '{}' END, '$.result.runSequence') = ?
      LIMIT 1
    `, [sessionId, replyClientId, card.delegationId, card.result.runSequence]);
    if (!existing && !attached.has(receiptId)) {
      results.push(card);
      attached.add(receiptId);
    }
  }
  return results;
}
