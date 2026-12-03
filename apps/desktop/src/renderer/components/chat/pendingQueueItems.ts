import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { insertUnsentInputs } from '@cindy/maker-shared/agent-input-projection';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { RenderItem } from './messageWorkGroups';

/** Append after grouping: queued input must never close the current assistant turn. */
export function appendPendingQueueItems(
  rendered: RenderItem[],
  pending: readonly ChatMessage[],
  history: readonly ChatMessage[],
): RenderItem[] {
  const seen = new Set(history.map((message) => message.clientId));
  for (const item of rendered) if (item.type === 'message') seen.add(item.message.clientId);
  const extra: RenderItem[] = [];
  const unsent: RenderItem[] = [];
  for (const message of pending) {
    // Skip hidden queue items (answered async question already on its card, or
    // internal cindy_exec background-command wakeup).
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
