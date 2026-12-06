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

/**
 * 轮次边界的判定条件。恢复查询与「本轮最近一条完成唤醒」查询共用同一份口径，
 * 两处不能各写一份 —— 边界口径一变，结果卡的归属就会在两条路径上不一致。
 *
 * - 普通 user 行：新一轮的人工提问。完成唤醒行本身不算边界（它是这一轮唯一的落库
 *   痕迹），除非盖了「本轮已结束」印记。
 * - 终态 error 行：没产出任何 assistant 文本就失败的一轮只落一条 error 行（没有
 *   turnCompleted 印记）。**后台轮次的终态错误不是前台边界** —— 它落库时带
 *   content.turnScope='background'，算进边界会把前台空闲唤醒的恢复提前截断，结果卡
 *   又挂不上。
 * - 带 turnCompleted 印记的助手行：已 seal 的回复，或 turnCompleted:false 的失败轮次。
 */
const COMPLETION_ROUND_BOUNDARY_CONDITIONS = `((b.role = 'user'
            AND (b.client_id NOT GLOB 'bot-delegation-completion:*'
              OR json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.botCompletionRoundEnded') = 1))
          OR (b.role = 'error'
            AND json_extract(CASE WHEN json_valid(b.content) THEN b.content ELSE '{}' END, '$.turnScope') IS NULL)
          OR (b.role = 'assistant'
            AND json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.turnCompleted') IS NOT NULL
            AND json_extract(CASE WHEN json_valid(b.agent_meta) THEN b.agent_meta ELSE '{}' END, '$.failedSamplingAttempt') IS NULL))`;

/**
 * 伙伴空闲时的完成唤醒直发，绕过 AgentInputCoordinator，没有登记 activeTurn，输入
 * 快照必然为空。改从持久化行恢复本轮的 completion 输入：canonical 伙伴会话里
 * role='user' 且 client_id 形如 bot-delegation-completion:<delegationId>[:<run>] 的行。
 *
 * 只认最近一轮：普通 user 行（新一轮的人工提问）、带 turnCompleted 印记的助手行
 * （已 seal 的回复，或 turnCompleted:false 的失败轮次）、终态 error 行（没产出任何
 * assistant 文本就失败的轮次只落一条 role='error'，没有 turnCompleted 印记）、
 * 盖了「本轮已结束」印记的完成唤醒行（成功 done 却没有 assistant 正文的一轮既没有
 * seal 行也没有 error 行，印记跟着这一轮唯一的落库痕迹走）都是轮次边界，跨过边界
 * 就会把上一轮的旧唤醒挂到新回复上。采样重试（failedSamplingAttempt）留在同一轮里，
 * 不算边界。/clear 之前的行已被会话隐藏，也不参与恢复。
 *
 * 查询形状贴着 (session_id, created_at) 索引：边界从回复时间点倒序限量读，唤醒行只读
 * 边界之后的一小段，不扫整段历史里的完成输入。
 */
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

/**
 * 本轮里最近的一条完成唤醒行（伙伴空闲时的完成唤醒直发就是它）。
 *
 * 只看**当前轮**：从最近一条轮次边界往后找。反过来（从会话末尾往前找任意一条完成
 * 唤醒）会把上一轮的旧唤醒当成本轮消费掉的那一条，给一条与本轮无关的唤醒盖上「本轮
 * 已结束」印记 —— 印记本身是恢复查询的边界，盖错会让下一轮的恢复提前截断，本来该
 * 挂上结果卡的那一轮反而挂不上。空快照的普通直发轮（不是完成唤醒）也因此不再误盖。
 *
 * 边界化的反向限量读把扫描范围收在本轮内：会话里兼容唤醒很多时，不会每遇到一个纯
 * tool / 空回复轮就线性扫一遍全部完成唤醒行。
 */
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
    ORDER BY input.created_at DESC, input.rowid DESC
    LIMIT 1
  `, [sessionId, now, sessionId, now]);
  return rows.map(row => row.clientId);
}

/** Called inside the durable message FIFO. Never changes receipts, order or execution. */
export async function readTaskResultsForReply(
  sessionId: string, replyClientId: string, inputClientIds: readonly string[],
  db: Pick<DbClient, 'queryOne' | 'query'> = getDbClient(),
): Promise<BotCollaborationMeta[]> {
  // Only canonical teammate conversations participate; ordinary tasks/group lanes do not.
  const reply = await db.queryOne<{
    botId: string; content: string; agentMeta: string | null; createdAt: number; rowid: number; clearedAt: number | null;
  }>(`
    SELECT b.bot_id AS botId, m.content, m.agent_meta AS agentMeta, m.created_at AS createdAt, m.rowid,
      s.cleared_at AS clearedAt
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
  // 快照非空 = 本轮消费了这些输入，结果只从其中认领；快照为空 = 伙伴空闲时的完成唤醒
  // 直发，从持久化行恢复本轮的完成唤醒输入。
  const inputs = toResultInputs(snapshot.length
    ? snapshot
    : await recoverCompletionInputIds(sessionId, reply, reply.clearedAt, db));
  // 投递分支证据：快照项数是 done 时刻未过滤的输入快照，唤醒 id 是本轮消费掉的那些。
  // 快照为空说明这一轮没有登记 activeTurn（直发），快照非空说明走了输入协调器。
  // 两样都没有 = 普通直发、本轮没有完成唤醒，记下来只会污染验收统计（对不上任何唤醒）。
  if (inputs.length) {
    recordBotCompletionWakeSnapshot({
      sessionId,
      clientIds: inputs.map(input => input.inputClientId),
      snapshotSize: snapshot.length,
    });
  }
  if (!inputs.length) return [];
  let meta: Record<string, unknown>;
  let content: unknown;
  try { meta = JSON.parse(reply.agentMeta ?? '{}'); content = JSON.parse(reply.content); } catch { return []; }
  if (typeof content !== 'string' || !content.trim() || meta.assistantPhase === 'commentary'
    || meta.parentUuid || meta.botPrivateReply || meta.botCollaboration || meta.botDirectMessage) return [];
  // A replayed seal may carry only part of the consumed inputs. Preserve its existing attachments.
  const results = meta.turnCompleted === true ? readBotTaskResults(meta.botTaskResults) : [];
  const attached = new Set(results.map(botTaskResultKey));
  for (const { inputClientId, receiptId } of inputs) {
    // The accepted input's durable row is a conservative lower boundary. Assistant timestamps
    // retain the first text event, even when a pre-steer block is flushed after the user row.
    // Require both orders strictly; missing/equal-time/rewound inputs keep their standalone receipt.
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
    // Retry/replayed wakes cannot attach the same execution to a second unrelated reply.
    // Guard JSON at the function argument: WHERE evaluation order must not let an unrelated
    // corrupt history row (or a legacy scalar attachment) abort this new reply's association.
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
