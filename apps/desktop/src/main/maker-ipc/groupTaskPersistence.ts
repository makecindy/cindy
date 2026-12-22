import { messageSourceSenderFromMeta, parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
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

export async function readPersistedInputSenderTask(client: ReturnType<typeof getDbClient>, sessionId: string, messageClientId: string): Promise<string | null> {
  const [row] = await client
    .drizzle.select({ agentMeta: messages.agentMeta })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, messageClientId), eq(messages.role, 'user')))
    .limit(1);
  let meta: unknown = row?.agentMeta;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { return null; } }
  const sender = messageSourceSenderFromMeta(meta);
  const target = sender?.kind === 'session' ? parseSourceSessionTarget(sender.sessionId) : null;
  return target && !target.deviceId ? target.sessionId : null;
}
