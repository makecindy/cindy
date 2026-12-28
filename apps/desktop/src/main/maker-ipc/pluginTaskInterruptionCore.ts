import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { findInterruptedAwaitingAnswerCards } from '../localDb/interruptedResumeCandidates.js';
import { messages, sessions } from '../localDb/schema.js';

function isPluginTaskContinuation(item: AgentInputQueuedMessage): boolean {
  const receipt = item.autoReviewUserText;
  return item.originalSyntheticTrigger === 'continue' && item.text === CONTINUE_AFTER_APP_EXIT_PROMPT
    && typeof receipt === 'object' && receipt?.kind === 'delegated-continuation' && receipt.interrupted === true
    && !item.origin && !item.sourcePlugin && !item.sharedTaskAuthor && !item.botTaskCoordination
    && !item.peerInbox && !item.channelGuestInput && !item.feishuGuestScope
    && !item.autoResume && !item.retrySourceClientId && !item.supersedesUserClientId;
}

export async function readInterruptedPluginInput(
  db: DbClient, sessionId: string, bootAt: number, continuation?: AgentInputQueuedMessage,
): Promise<string | undefined> {
  if (continuation && !isPluginTaskContinuation(continuation)) return;
  const inputs = await db.drizzle.select({
    clientId: messages.clientId, createdAt: messages.createdAt, rewindAt: messages.rewindAt,
    startedAt: sessions.activeTurnStartedAt, endedAt: sessions.lastTurnEndedAt,
    clearedAt: sessions.clearedAt, hiddenAt: sessions.hiddenAt, status: sessions.status,
  }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), eq(sessions.source, 'plugin')))
    .orderBy(desc(messages.createdAt), desc(sql`messages.rowid`)).limit(continuation ? 2 : 1);
  const input = inputs[continuation ? 1 : 0];
  if (!input || input.rewindAt != null || input.startedAt == null || input.startedAt >= bootAt
    || input.createdAt > input.startedAt || input.createdAt <= (input.clearedAt ?? 0)) return;
  const endedAt = input.endedAt ?? 0;
  if (endedAt < bootAt && input.createdAt <= endedAt) return;
  if (continuation) {
    const current = inputs[0];
    if (input.status !== 'active' || current.clientId !== continuation.clientId || current.rewindAt != null
      || current.createdAt < bootAt || endedAt >= input.startedAt) return;
  } else if (endedAt < bootAt) {
    const hiddenAtExit = input.status === 'active' && input.hiddenAt != null && input.hiddenAt < bootAt;
    if (!hiddenAtExit && input.status !== 'archived') return;
    const awaiting = await findInterruptedAwaitingAnswerCards([{ sessionId, startedAt: input.startedAt }], db);
    if (awaiting.has(sessionId)) return;
  }
  return input.clientId;
}
