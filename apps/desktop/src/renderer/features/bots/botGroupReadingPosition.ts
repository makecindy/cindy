import type { BotGroupDetail, BotGroupMessageView } from '../../../shared/botGroupChat';
import type { DataOwnerGeneration } from '../../contexts/dataOwnerGeneration';

interface ReadingPosition {
  revision?: string;
  messageId: string;
  offset: number;
  sequence: string;
}

const positions = new WeakMap<DataOwnerGeneration, Map<string, ReadingPosition>>();
const MAX_GROUPS = 64;

export function groupReadingPosition(owner: DataOwnerGeneration, groupId: string, revision?: string) {
  const saved = positions.get(owner)?.get(groupId);
  return saved?.revision === revision ? saved : undefined;
}

export function saveGroupReadingPosition(
  owner: DataOwnerGeneration,
  group: BotGroupDetail,
  messages: readonly BotGroupMessageView[],
  element: HTMLElement,
  following: boolean,
) {
  const groups = positions.get(owner) ?? new Map<string, ReadingPosition>();
  groups.delete(group.id);
  if (following || !element.clientHeight) return;
  const viewport = element.getBoundingClientRect();
  for (const row of element.querySelectorAll<HTMLElement>('[data-bot-group-message-id]')) {
    const bounds = row.getBoundingClientRect();
    if (!bounds.height || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
    const message = messages.find(item => item.id === row.dataset.botGroupMessageId);
    if (!message || message.deleted) continue;
    groups.set(group.id, {
      revision: group.historyRevision, messageId: message.id, offset: bounds.top - viewport.top,
      sequence: message.serverSequence ?? String(message.sequence),
    });
    if (groups.size > MAX_GROUPS) groups.delete(groups.keys().next().value!);
    positions.set(owner, groups);
    return;
  }
}

export function groupReadingCursor(position: ReadingPosition | undefined, read: string | undefined) {
  if (!position || !read || !/^\d+$/.test(read) || BigInt(position.sequence) <= BigInt(read)) return read;
  return String(BigInt(position.sequence) - 1n);
}
