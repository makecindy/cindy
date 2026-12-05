import { makerChatStore } from '@/lib/makerChatStore';
import { acknowledgeGroupReply } from '@/lib/sessionAttentionStore';
import type { BotGroupDetail, BotGroupMessageView } from '../../../shared/botGroupChat';
import { getCompanionCloudSnapshot } from './companionCloudStore';

/** Both timelines consume the same local result identity, never the whole task. */
export function acknowledgeVisibleGroupTaskResults(
  group: BotGroupDetail,
  messages: readonly BotGroupMessageView[],
  element: HTMLElement,
): void {
  const selfDevice = getCompanionCloudSnapshot().selfDeviceId;
  if (!selfDevice) return;
  const candidates = new Map(messages.filter(message => {
    const ref = message.process;
    return ref && ref.groupId === group.id && ref.deviceId === selfDevice
      && !message.deleted && message.authorKind === 'bot' && message.kind === 'message'
      && ['group-cindy:', 'group-task:'].some(prefix => ref.clientId.startsWith(prefix + ref.executionId + ':'))
      && group.members.some(member => member.botId === message.authorBotId && (member.isOwned || member.assistant));
  }).map(message => [message.id, message]));
  if (!candidates.size) return;
  const viewport = element.getBoundingClientRect();
  for (const row of element.querySelectorAll<HTMLElement>('[data-bot-group-message-id]')) {
    const message = candidates.get(row.dataset.botGroupMessageId ?? '');
    const ref = message?.process;
    if (!message || !ref) continue;
    const bounds = row.getBoundingClientRect();
    if (!bounds.height || bounds.bottom <= viewport.top || bounds.bottom > viewport.bottom) continue;
    const source = makerChatStore.getLastGroupTaskReply(ref.sessionId);
    if (source?.clientId === ref.clientId && source.content === message.content) {
      acknowledgeGroupReply(ref.sessionId, source);
    }
  }
}
