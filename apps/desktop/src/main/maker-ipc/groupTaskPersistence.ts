import { messageSourceSenderFromMeta, parseSourceSessionTarget, sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { and, eq } from 'drizzle-orm';
import type { getDbClient } from '../localDb/client/current.js';
import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure.js';
import { messages } from '../localDb/schema.js';

export async function readPersistedReplyText(client: ReturnType<typeof getDbClient>, sessionId: string, messageClientId: string): Promise<string | null> {
  const [row] = await client
    .drizzle.select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, messageClientId), eq(messages.role, 'assistant')))
    .limit(1);
  const text = visibleMessageTextForConversationSearch('assistant', row?.content ?? '').trim();
  return text || null;
}

export interface PersistedInputSender {
  sessionId: string;
  messageClientId?: string;
}

export async function readPersistedInputSender(
  client: ReturnType<typeof getDbClient>,
  sessionId: string,
  messageClientId: string,
): Promise<PersistedInputSender | null> {
  const [row] = await client
    .drizzle.select({ agentMeta: messages.agentMeta })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, messageClientId), eq(messages.role, 'user')))
    .limit(1);
  let meta: unknown = row?.agentMeta;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { return null; } }
  const sender = messageSourceSenderFromMeta(meta);
  const target = sender?.kind === 'session' ? parseSourceSessionTarget(sender.sessionId) : null;
  if (!target || target.deviceId) return null;
  const origin = meta && typeof meta === 'object' && !Array.isArray(meta)
    ? (meta as { origin?: { senderMessageClientId?: unknown } }).origin : undefined;
  const senderMessageClientId = sanitizeSourceMessageClientId(origin?.senderMessageClientId);
  return {
    sessionId: target.sessionId,
    ...(senderMessageClientId ? { messageClientId: senderMessageClientId } : {}),
  };
}

export async function readPersistedInputSenderTask(client: ReturnType<typeof getDbClient>, sessionId: string, messageClientId: string): Promise<string | null> {
  return (await readPersistedInputSender(client, sessionId, messageClientId))?.sessionId ?? null;
}
