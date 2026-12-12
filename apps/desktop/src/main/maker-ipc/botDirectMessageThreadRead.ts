import { asc, eq } from 'drizzle-orm';

import type { DbClient } from '../localDb/client/DbClient.js';
import { botDirectMessages, botDirectMessageThreads, botProfiles } from '../localDb/schema.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { BotDirectMessageThreadResult, BotDirectMessageThreadView } from '../../shared/botDirectMessage.js';

export function requireBotDirectMessageThreadArgs(threadId: unknown, viewerBotId: unknown): [string, string] {
  if (typeof threadId !== 'string' || !threadId || threadId.length > 128) {
    throwIpcError('INVALID_PARAMS', 'threadId required');
  }
  if (typeof viewerBotId !== 'string' || !viewerBotId || viewerBotId.length > 128) {
    throwIpcError('INVALID_PARAMS', 'viewerBotId required');
  }
  return [threadId, viewerBotId];
}

export async function readBotDirectMessageThread(
  db: DbClient['drizzle'],
  threadId: string,
  viewerBotId: string,
  now: number,
): Promise<BotDirectMessageThreadResult> {
  const [thread] = await db
    .select()
    .from(botDirectMessageThreads)
    .where(eq(botDirectMessageThreads.id, threadId))
    .limit(1);
  if (!thread || (thread.botAId !== viewerBotId && thread.botBId !== viewerBotId)) {
    return { ok: false, errorCode: 'NOT_FOUND', message: '找不到这条伙伴对话' };
  }
  const [profiles, rows] = await Promise.all([
    db.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles),
    db
      .select()
      .from(botDirectMessages)
      .where(eq(botDirectMessages.threadId, threadId))
      .orderBy(asc(botDirectMessages.sequence)),
  ]);
  const nameOf = (botId: string): string =>
    profiles.find((profile) => profile.id === botId)?.name
    ?? rows.find((row) => row.senderBotId === botId)?.senderName
    ?? rows.find((row) => row.recipientBotId === botId)?.recipientName ?? botId;
  const expired = thread.status === 'active' && thread.expiresAt <= now;
  const visibleRows = rows.filter((row) => row.deliveryStatus === 'delivered');
  const view: BotDirectMessageThreadView = {
    id: thread.id,
    botAId: thread.botAId,
    botAName: nameOf(thread.botAId),
    botBId: thread.botBId,
    botBName: nameOf(thread.botBId),
    status: expired ? 'closed' : thread.status,
    closeReason: expired ? 'idle-timeout' : thread.closeReason,
    messageCount: visibleRows.length,
    maxMessages: thread.maxMessages,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    closedAt: expired ? thread.expiresAt : thread.closedAt,
    messages: visibleRows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      senderBotId: row.senderBotId,
      senderBotName: nameOf(row.senderBotId),
      recipientBotId: row.recipientBotId,
      recipientBotName: nameOf(row.recipientBotId),
      content: row.content,
      createdAt: row.createdAt,
    })),
  };
  return { ok: true, thread: view };
}
