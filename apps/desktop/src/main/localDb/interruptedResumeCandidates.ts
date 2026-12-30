import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';

import { getDbClient } from './client/current';
import type { DbClient } from './client/DbClient';
import { listInterruptedPendingRows, type InterruptedBotTaskLink } from './sessionActiveTurn';
import { nonTerminalBoundaryMessage, nonTerminalBoundaryMessageSql } from './sessionTerminal';
import { messages } from './schema';
import { interruptedAskCardState, isBlockingAskUserToolName, type InterruptedAwaitingAnswer } from '../../shared/interruptedTurn';

export interface InterruptedTurnToolUse {
  toolName: string;
  input: unknown;
}

export interface InterruptedResumeCandidateRow {
  sessionId: string;
  interruptedAt: number;
  lastToolUse: InterruptedTurnToolUse | null;
}

const messageRowid = sql<number>`rowid`;

function parseToolUse(raw: string | null): InterruptedTurnToolUse | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const { toolName, input } = parsed as { toolName?: unknown; input?: unknown };
    return typeof toolName === 'string' && toolName ? { toolName, input } : null;
  } catch {
    return null;
  }
}

function parseJsonRecord(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readAskResolvedAt(agentMeta: string | null): number | null {
  const review = parseJsonRecord(agentMeta).autoReviewUserText;
  const acceptedAt = review && typeof review === 'object' ? (review as Record<string, unknown>).acceptedAt : null;
  return typeof acceptedAt === 'number' ? acceptedAt : null;
}

export async function findInterruptedAwaitingAnswerCards(
  rows: readonly { sessionId: string; startedAt: number }[],
  client?: DbClient,
): Promise<Map<string, string>> {
  const matches = new Map<string, string>();
  if (!rows.length) return matches;
  const db = client ?? getDbClient();
  const cards = await db.query<{ sessionId: string; clientId: string; content: string; agentMeta: string | null }>(`
    SELECT card.session_id AS sessionId, card.client_id AS clientId, card.content, card.agent_meta AS agentMeta
    FROM json_each(?) AS turn CROSS JOIN messages AS card
    WHERE card.rowid = (
      SELECT m.rowid FROM messages AS m
      WHERE m.session_id = json_extract(turn.value, '$.sessionId')
        AND m.created_at >= json_extract(turn.value, '$.startedAt')
        AND m.rewind_at IS NULL AND m.role = 'ask_user'
        AND CASE WHEN json_valid(m.content) THEN
          COALESCE(json_extract(m.content, '$.delivery') <> 'async', 1)
          AND COALESCE(json_extract(m.content, '$.requestId') NOT GLOB 'async-question:*', 1)
          AND COALESCE(json_extract(m.content, '$.requestId') NOT GLOB 'codex:*:async:*', 1)
          ELSE 0 END
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    )`, [JSON.stringify(rows.map(({ sessionId, startedAt }) => ({ sessionId, startedAt })))]);
  const closed: { sessionId: string; resolvedAt: number }[] = [];
  for (const card of cards) {
    const state = interruptedAskCardState(parseJsonRecord(card.content));
    if (state === 'settled') continue;
    matches.set(card.sessionId, card.clientId);
    const resolvedAt = state === 'closed' ? readAskResolvedAt(card.agentMeta) : null;
    if (resolvedAt !== null) closed.push({ sessionId: card.sessionId, resolvedAt });
  }
  if (!closed.length) return matches;
  const work = await db.query<{ sessionId: string; role: string; content: string | null }>(`
    SELECT work.session_id AS sessionId, work.role, CASE WHEN work.role = 'tool_use' THEN work.content END AS content
    FROM json_each(?) AS card CROSS JOIN messages AS work
    WHERE work.rowid IN (
      SELECT m.rowid FROM messages AS m
      WHERE m.session_id = json_extract(card.value, '$.sessionId')
        AND m.created_at > json_extract(card.value, '$.resolvedAt')
        AND m.rewind_at IS NULL AND m.role IN ('assistant', 'thinking', 'tool_use', 'ask_user', 'plan_review')
        AND ${nonTerminalBoundaryMessageSql('m')}
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 4
    )`, [JSON.stringify(closed)]);
  for (const row of work) {
    if (row.role !== 'tool_use' || !isBlockingAskUserToolName(parseJsonRecord(row.content).toolName)) {
      matches.delete(row.sessionId);
    }
  }
  return matches;
}

export async function listInterruptedAwaitingAnswer(client: DbClient): Promise<InterruptedAwaitingAnswer[]> {
  const rows = await listInterruptedPendingRows({ client, includeBotTasks: true });
  const cards = await findInterruptedAwaitingAnswerCards(rows, client);
  return Array.from(cards, ([sessionId, askClientId]) => ({ sessionId, askClientId }));
}

export async function listInterruptedResumeCandidateRows(
  canResumeBotTask: (task: InterruptedBotTaskLink) => boolean,
  includeNonBotTasks = true,
): Promise<InterruptedResumeCandidateRow[]> {
  const interrupted = (await listInterruptedPendingRows({ includeBotTasks: true })).filter(
    (row) => row.botTask ? canResumeBotTask(row.botTask) : includeNonBotTasks,
  );
  if (interrupted.length === 0) return [];
  const awaitingAnswer = await findInterruptedAwaitingAnswerCards(interrupted);
  const pending = interrupted.filter((row) => !awaitingAnswer.has(row.sessionId));
  if (pending.length === 0) return [];
  const db = getDbClient().drizzle;
  return Promise.all(
    pending.map(async ({ sessionId, startedAt }) => {
      const inTurn = and(
        eq(messages.sessionId, sessionId),
        isNull(messages.rewindAt),
        gte(messages.createdAt, startedAt),
      );
      const [lastMessage] = await db
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(and(inTurn, nonTerminalBoundaryMessage()))
        .orderBy(desc(messages.createdAt), desc(messageRowid))
        .limit(1);
      const [lastTool] = await db
        .select({ content: messages.content })
        .from(messages)
        .where(and(inTurn, eq(messages.role, 'tool_use')))
        .orderBy(desc(messages.createdAt), desc(messageRowid))
        .limit(1);
      return {
        sessionId,
        interruptedAt: lastMessage?.createdAt ?? startedAt,
        lastToolUse: parseToolUse(lastTool?.content ?? null),
      };
    }),
  );
}
