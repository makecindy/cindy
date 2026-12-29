import { and, desc, eq, gt, gte, inArray, isNull, sql } from 'drizzle-orm';
import { hasPendingSessionInterruption, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';

import { getDbClient } from './client/current';
import type { DbClient } from './client/DbClient';
import { listInterruptedPendingRows, type InterruptedBotTaskLink } from './sessionActiveTurn';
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

export interface AwaitingAnswerDbSource {
  drizzle: DbClient['drizzle'];
}

const messageRowid = sql<number>`rowid`;
const AWAITING_ANSWER_LOOKUP_CONCURRENCY = 8;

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

async function hasAgentWorkAfter(db: DbClient['drizzle'], sessionId: string, after: number): Promise<boolean> {
  const rows = await db
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        isNull(messages.rewindAt),
        gt(messages.createdAt, after),
        inArray(messages.role, ['assistant', 'thinking', 'tool_use', 'ask_user', 'plan_review']),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(4);
  return rows.some((row) => row.role !== 'tool_use'
    || !isBlockingAskUserToolName(parseJsonRecord(row.content).toolName));
}

export async function findInterruptedAwaitingAnswerCards(
  rows: readonly { sessionId: string; startedAt: number }[],
  client?: DbClient | AwaitingAnswerDbSource,
): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map();
  const db = client ? client.drizzle : getDbClient().drizzle;
  const isBlockingAskCard = sql`CASE WHEN json_valid(${messages.content}) THEN
    COALESCE(json_extract(${messages.content}, '$.delivery') <> 'async', 1)
    AND COALESCE(json_extract(${messages.content}, '$.requestId') NOT GLOB 'async-question:*', 1)
    AND COALESCE(json_extract(${messages.content}, '$.requestId') NOT GLOB 'codex:*:async:*', 1)
    ELSE 0 END`;
  const matches: (readonly [string, string] | null)[] = [];
  for (let offset = 0; offset < rows.length; offset += AWAITING_ANSWER_LOOKUP_CONCURRENCY) {
    const batch = rows.slice(offset, offset + AWAITING_ANSWER_LOOKUP_CONCURRENCY);
    matches.push(...await Promise.all(batch.map(async ({ sessionId, startedAt }) => {
      const [card] = await db
        .select({ clientId: messages.clientId, content: messages.content, agentMeta: messages.agentMeta })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            isNull(messages.rewindAt),
            gte(messages.createdAt, startedAt),
            eq(messages.role, 'ask_user'),
            isBlockingAskCard,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messageRowid))
        .limit(1);
      if (!card) return null;
      const state = interruptedAskCardState(parseJsonRecord(card.content));
      if (state === 'settled') return null;
      if (state === 'open') return [sessionId, card.clientId] as const;
      const resolvedAt = readAskResolvedAt(card.agentMeta);
      if (resolvedAt !== null && (await hasAgentWorkAfter(db, sessionId, resolvedAt))) return null;
      return [sessionId, card.clientId] as const;
    })));
  }
  return new Map(matches.filter((match) => match !== null));
}

export async function listInterruptedAwaitingAnswer(client: DbClient): Promise<InterruptedAwaitingAnswer[]> {
  const rows = await listInterruptedPendingRows({ client, includeBotTasks: true });
  const cards = await findInterruptedAwaitingAnswerCards(rows, client);
  return Array.from(cards, ([sessionId, askClientId]) => ({ sessionId, askClientId }));
}

export async function markInterruptedAwaitingAnswerSessions<
  T extends { id: string; interruptedAwaitingAnswer?: boolean } & SessionInterruptionState,
>(sessions: readonly T[], client?: DbClient | AwaitingAnswerDbSource): Promise<T[]> {
  const interrupted = sessions.flatMap((session) => {
    const startedAt = session.interruptedTurnStartedAt;
    return typeof startedAt === 'number' && hasPendingSessionInterruption(session)
      ? [{ sessionId: session.id, startedAt }]
      : [];
  });
  if (interrupted.length === 0) return [...sessions];
  const awaiting = await findInterruptedAwaitingAnswerCards(interrupted, client);
  if (awaiting.size === 0) return [...sessions];
  return sessions.map((session) => (awaiting.has(session.id)
    ? { ...session, interruptedAwaitingAnswer: true }
    : session)) as T[];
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
        .where(inTurn)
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
