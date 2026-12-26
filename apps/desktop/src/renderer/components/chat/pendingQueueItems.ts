import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { insertUnsentInputs } from '@cindy/maker-shared/agent-input-projection';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { RenderItem } from './messageWorkGroups';

export function isPendingQueueEntryRetainedInDensity(
  entry: {
    origin?: unknown;
    sourcePlugin?: ChatMessage['sourcePlugin'];
    held?: boolean;
    remoteDelivery?: unknown;
    chatMessage: ChatMessage;
  },
  displayDensity: 'minimal' | 'standard' | 'detailed',
): boolean {
  if (displayDensity === 'detailed'
    || Boolean(entry.held)
    || Boolean(entry.remoteDelivery)
    || Boolean(entry.chatMessage.blockedByGhost)
    || entry.chatMessage.askUserStatus === 'pending') return true;
  if (entry.origin) return false;
  const sourcePlugin = entry.sourcePlugin ?? entry.chatMessage.sourcePlugin;
  return !sourcePlugin || sourcePlugin.relay?.sender.isOwner === true;
}

export function appendPendingQueueItems(
  rendered: RenderItem[],
  pending: readonly ChatMessage[],
  history: readonly ChatMessage[],
): RenderItem[] {
  if (pending.length === 0) return rendered;
  const seen = new Set(history.map((message) => message.clientId));
  for (const item of rendered) if (item.type === 'message') seen.add(item.message.clientId);
  const extra: RenderItem[] = [];
  const unsent: RenderItem[] = [];
  for (const message of pending) {
    if (isHiddenPendingQueueClientId(message.clientId) || seen.has(message.clientId)) continue;
    seen.add(message.clientId);
    const rows = message.unsentInputReceivedAt === undefined ? extra : unsent;
    rows.push({ type: 'message', key: `msg-${message.clientId}`, message, pending: true });
  }
  if (!extra.length && !unsent.length) return rendered;
  const timeline = insertUnsentInputs(rendered, unsent,
    row => row.type === 'message' && row.message.role === 'user' && !row.pending
      ? Date.parse(row.message.createdAt ?? '') : NaN,
    row => row.type === 'message' ? row.message.unsentInputReceivedAt ?? NaN : NaN);
  return [...timeline, ...extra];
}
