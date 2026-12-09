import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';

import { getDbClient } from './client/current';
import { listInterruptedPendingRows, type InterruptedBotTaskLink } from './sessionActiveTurn';
import { messages } from './schema';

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

export async function listInterruptedResumeCandidateRows(
  canResumeBotTask: (task: InterruptedBotTaskLink) => boolean,
  includeNonBotTasks = true,
): Promise<InterruptedResumeCandidateRow[]> {
  const pending = (await listInterruptedPendingRows({ includeBotTasks: true })).filter(
    (row) => row.botTask ? canResumeBotTask(row.botTask) : includeNonBotTasks,
  );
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
