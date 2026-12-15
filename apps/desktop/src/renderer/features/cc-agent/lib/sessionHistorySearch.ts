import { findTextSearchHit, resolveUserDisplayText } from '@cindy/maker-shared/message-search';
import { isSubagentInternalMessage } from '@cindy/maker-shared/message-render';
import { markdownPreviewText } from '../../../../shared/markdownPreviewText';
import { aroundMessagesFor, listMessagesFor } from '@/lib/makerTransport';
import { mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';

export function isSessionHistorySearchMessage(message: ChatMessage, botConversation?: boolean): message is ChatMessage & { role: 'user' | 'assistant' } {
  return (message.role === 'user' || message.role === 'assistant') && !isSubagentInternalMessage(message)
    && !(botConversation && message.role === 'assistant' && message.botPrivateReply && !message.systemCardType);
}

export interface SessionHistoryHit {
  messageId: string;
  messageClientId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  preview: string;
}

export interface SessionHistoryDateRange {
  fromMsInclusive?: number;
  toMsExclusive?: number;
}

export async function* searchSessionHistory(
  sessionId: string,
  query: string,
  signal: AbortSignal,
  {
    fromMsInclusive,
    toMsExclusive,
    botConversation,
  }: SessionHistoryDateRange & { botConversation?: boolean } = {},
) {
  const keyword = query.trim();
  if (!keyword && fromMsInclusive === undefined && toMsExclusive === undefined) return;
  if (
    (fromMsInclusive !== undefined && !Number.isFinite(fromMsInclusive)) ||
    (toMsExclusive !== undefined && !Number.isFinite(toMsExclusive)) ||
    (fromMsInclusive !== undefined &&
      toMsExclusive !== undefined &&
      fromMsInclusive >= toMsExclusive)
  )
    return;
  const limit = 100;
  let before: string | undefined;
  const cursors = new Set<string>();
  let incomplete = false;
  while (!signal.aborted) {
    const rows = await listMessagesFor(
      sessionId,
      before === undefined && toMsExclusive !== undefined
        ? { limit, beforeTs: toMsExclusive }
        : { limit, before },
    );
    if (signal.aborted) return;
    if (!rows.length) break;
    const hits: SessionHistoryHit[] = [];
    const candidates = rows.filter((row) => {
      if (row.role !== 'user' && row.role !== 'assistant') return false;
      const timestamp = Date.parse(row.createdAt);
      return (
        (fromMsInclusive === undefined || timestamp >= fromMsInclusive) &&
        (toMsExclusive === undefined || timestamp < toMsExclusive)
      );
    });
    for (const [index, row] of candidates.entries()) {
      if (!row.agentMeta?.remoteContentTruncated) continue;
      const detail = await aroundMessagesFor(sessionId, row.id, { radius: 0 });
      if (signal.aborted) return;
      const full = detail.find(
        (item) => item.id === row.id && !item.agentMeta?.remoteContentTruncated,
      );
      if (full) candidates[index] = full;
      else incomplete = true;
    }
    const messages = mapServerMessages(candidates);
    for (const message of messages.reverse()) {
      if (
        !isSessionHistorySearchMessage(message, botConversation) ||
        !message.id ||
        !message.createdAt
      )
        continue;
      const text = message.role === 'user'
        ? resolveUserDisplayText(message)
        : markdownPreviewText(message.content);
      const preview = keyword
        ? findTextSearchHit(
            { itemKey: message.id, sourceKey: message.clientId, label: message.role, text },
            keyword,
          )?.preview
        : text.trim().replace(/\s+/g, ' ').slice(0, 100);
      if (preview === undefined) continue;
      hits.push({
        messageId: message.id,
        messageClientId: message.clientId,
        role: message.role,
        createdAt: message.createdAt,
        preview,
      });
    }
    if (hits.length) yield hits;
    if (rows.length < limit && !rows.some((row) => row.agentMeta?.remoteRowsTrimmed)) break;
    const oldest = rows[rows.length - 1];
    if (fromMsInclusive !== undefined && Date.parse(oldest.createdAt) < fromMsInclusive) break;
    before = oldest.id;
    if (cursors.has(before)) return;
    cursors.add(before);
  }
  if (incomplete && !signal.aborted) throw new Error('Incomplete remote message history');
}
