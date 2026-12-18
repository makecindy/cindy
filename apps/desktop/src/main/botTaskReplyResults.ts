import { getDbClient } from './localDb/client/current.js';
import type { DbClient } from './localDb/client/DbClient.js';
import { botTaskResultKey, readBotCollaborationMeta, readBotTaskResults, taskResultClientIdForInput, type BotCollaborationMeta } from '../shared/botCollaboration.js';
import { recordBotCompletionWakeSnapshot } from './botCompletionWakeDiagnostics.js';

type ResultInput = { inputClientId: string; receiptId: string };

function toResultInputs(inputClientIds: readonly string[]): ResultInput[] {
  return [...new Set(inputClientIds)].flatMap(inputClientId => {
    const receiptId = taskResultClientIdForInput(inputClientId);
    return receiptId ? [{ inputClientId, receiptId }] : [];
  });
}

const COMPLETION_ROUND_BOUNDARY_CONDITIONS = `((b.role = 'user'
            AND (b.client_id NOT GLOB 'bot-delegation-completion:*'
              OR json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.botCompletionRoundEnded') = 1))
          OR (b.role = 'error'
            AND json_extract(CASE WHEN json_valid(b.content) THEN b.content ELSE '{}' END, '$.turnScope') IS NULL)
          OR (b.role = 'assistant'
            AND json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.turnCompleted') IS NOT NULL
            AND json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.failedSamplingAttempt') IS NULL))`;

async function recoverCompletionInputIds(
  sessionId: string,
  reply: { createdAt: number; rowid: number },
  clearedAt: number | null,
  db: Pick<DbClient, 'query'>,
): Promise<string[]> {
  const rows = await db.query<{ clientId: string }>(`
    WITH boundary AS (
      SELECT b.created_at AS createdAt, b.rowid AS rowid
      FROM messages b
      WHERE b.session_id = ? AND b.rewind_at IS NULL
        AND b.created_at <= ?
        AND NOT (b.created_at = ? AND b.rowid >= ?)
        AND ${COMPLETION_ROUND_BOUNDARY_CONDITIONS}
      ORDER BY b.created_at DESC, b.rowid DESC
      LIMIT 1
    )
    SELECT input.client_id AS clientId
    FROM messages input
    LEFT JOIN boundary ON 1 = 1
    WHERE input.session_id = ? AND input.role = 'user' AND input.rewind_at IS NULL
      AND input.created_at >= COALESCE((SELECT createdAt FROM boundary), 0)
      AND input.created_at <= ?
      AND NOT (input.created_at = ? AND input.rowid >= ?)
      AND (boundary.rowid IS NULL OR input.created_at > boundary.createdAt
        OR (input.created_at = boundary.createdAt AND input.rowid > boundary.rowid))
      AND input.client_id GLOB 'bot-delegation-completion:*'
      AND COALESCE(json_extract(CASE WHEN json_valid(input.agent_meta) THEN input.agent_meta ELSE '{}' END, '$.botCompletionNotDispatched'), 0) <> 1
      AND (? IS NULL OR input.created_at > ?)
  `, [
    sessionId,
    reply.createdAt, reply.createdAt, reply.rowid,
    sessionId,
    reply.createdAt, reply.createdAt, reply.rowid,
    clearedAt, clearedAt,
  ]);
  return rows.map(row => row.clientId);
}

export async function findLatestCompletionWakeInCurrentRound(
  sessionId: string,
  db: Pick<DbClient, 'query'>,
  now: number = Date.now(),
): Promise<string[]> {
  const rows = await db.query<{ clientId: string }>(`
    WITH boundary AS (
      SELECT b.created_at AS createdAt, b.rowid AS rowid
      FROM messages b
      WHERE b.session_id = ? AND b.rewind_at IS NULL
        AND b.created_at <= ?
        AND ${COMPLETION_ROUND_BOUNDARY_CONDITIONS}
      ORDER BY b.created_at DESC, b.rowid DESC
      LIMIT 1
    )
    SELECT input.client_id AS clientId
    FROM messages input
    LEFT JOIN boundary ON 1 = 1
    WHERE input.session_id = ? AND input.role = 'user' AND input.rewind_at IS NULL
      AND input.created_at >= COALESCE((SELECT createdAt FROM boundary), 0)
      AND input.created_at <= ?
      AND (boundary.rowid IS NULL OR input.created_at > boundary.createdAt
        OR (input.created_at = boundary.createdAt AND input.rowid > boundary.rowid))
      AND input.client_id GLOB 'bot-delegation-completion:*'
      AND COALESCE(json_extract(CASE WHEN json_valid(input.agent_meta) THEN input.agent_meta ELSE '{}' END, '$.botCompletionNotDispatched'), 0) <> 1
    ORDER BY input.created_at DESC, input.rowid DESC
    LIMIT 1
  `, [sessionId, now, sessionId, now]);
  return rows.map(row => row.clientId);
}

export async function findLateCompletionWakes(
  sessionId: string,
  replyClientId: string,
  inputClientIds: readonly string[],
  db: Pick<DbClient, 'queryOne' | 'query'> = getDbClient(),
): Promise<string[]> {
  const consumed = [...new Set(inputClientIds)].filter(id => taskResultClientIdForInput(id) !== null);
  if (!consumed.length) return [];
  const reply = await db.queryOne<{ createdAt: number; rowid: number }>(`
    SELECT created_at AS createdAt, rowid FROM messages
    WHERE session_id = ? AND client_id = ? AND role = 'assistant' AND rewind_at IS NULL
  `, [sessionId, replyClientId]);
  if (!reply) return [];
  const rows = await db.query<{ clientId: string }>(`
    SELECT client_id AS clientId FROM messages
    WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL
      AND client_id IN (${consumed.map(() => '?').join(',')})
      AND (created_at > ? OR (created_at = ? AND rowid >= ?))
  `, [sessionId, ...consumed, reply.createdAt, reply.createdAt, reply.rowid]);
  return rows.map(row => row.clientId);
}

export async function readTaskResultsForReply(
  sessionId: string, replyClientId: string, inputClientIds: readonly string[],
  db: Pick<DbClient, 'queryOne' | 'query'> = getDbClient(),
): Promise<BotCollaborationMeta[]> {
  const reply = await db.queryOne<{
    botId: string; content: string; agentMeta: string | null; createdAt: number; rowid: number; clearedAt: number | null;
    followedByTool: number;
  }>(`
    SELECT b.bot_id AS botId, m.content, m.agent_meta AS agentMeta, m.created_at AS createdAt, m.rowid,
      s.cleared_at AS clearedAt,
      EXISTS (SELECT 1 FROM messages later WHERE later.session_id = m.session_id
        AND later.rewind_at IS NULL AND later.role IN ('tool_use', 'tool_result')
        AND (later.created_at > m.created_at OR (later.created_at = m.created_at AND later.rowid > m.rowid))) AS followedByTool
    FROM messages m JOIN sessions s ON s.id = m.session_id
    JOIN bot_session_links b ON b.session_id = s.id
    WHERE m.session_id = ? AND m.client_id = ? AND m.role = 'assistant'
      AND m.rewind_at IS NULL AND s.source = 'bot' AND b.role IN ('canonical', 'history')
  `, [sessionId, replyClientId]);
  if (!reply) return [];
  const snapshot = [...new Set(inputClientIds)];
  const inputs = toResultInputs(snapshot.length
    ? snapshot
    : await recoverCompletionInputIds(sessionId, reply, reply.clearedAt, db));
  if (inputs.length) {
    recordBotCompletionWakeSnapshot({
      sessionId,
      clientIds: inputs.map(input => input.inputClientId),
      snapshotSize: snapshot.length,
    });
  }
  if (reply.followedByTool) return [];
  if (!inputs.length) return [];
  let meta: Record<string, unknown>;
  let content: unknown;
  try { meta = JSON.parse(reply.agentMeta ?? '{}'); } catch { return []; }
  try { content = JSON.parse(reply.content); } catch { content = reply.content; }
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
