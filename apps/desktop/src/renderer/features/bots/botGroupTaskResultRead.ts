import { makerChatStore } from '@/lib/makerChatStore';
import { acknowledgeGroupReply } from '@/lib/sessionAttentionStore';
import type { BotGroupDetail, BotGroupMemberView, BotGroupMessageView } from '../../../shared/botGroupChat';
import { getCompanionCloudSnapshot } from './companionCloudStore';

export function isLocalGroupTaskResult(groupId: string, members: readonly BotGroupMemberView[],
  message: BotGroupMessageView, selfDevice = getCompanionCloudSnapshot().selfDeviceId) {
  if (!selfDevice) return false;
  const ref = message.process;
  return ref && ref.groupId === groupId && ref.deviceId === selfDevice
    && !message.deleted && message.authorKind === 'bot' && message.kind === 'message'
    && ['group-cindy:', 'group-task:'].some(prefix => ref.clientId.startsWith(prefix + ref.executionId + ':'))
    && members.some(member => member.botId === message.authorBotId && (member.isOwned || member.assistant));
}

export function localGroupTaskIdentity(
  groupId: string,
  members: readonly BotGroupMemberView[],
  messages: readonly BotGroupMessageView[],
  message: BotGroupMessageView,
  selfDevice = getCompanionCloudSnapshot().selfDeviceId,
) {
  if (!isLocalGroupTaskResult(groupId, members, message, selfDevice)) return null;
  const childSessionId = message.process?.sessionId;
  if (!childSessionId) return null;
  const threadRootId = message.threadRootId ?? undefined;
  const matches = messages.filter((candidate) => {
    const meta = candidate.task?.meta;
    return (candidate.threadRootId ?? undefined) === threadRootId
      && candidate.task?.state === 'completed'
      && meta?.role === 'delegation-request'
      && meta.childSessionId === childSessionId
      && meta.delegationId
      && (meta.toBotId ?? meta.fromBotId) === message.authorBotId;
  });
  const delegationIds = new Set(matches.map(candidate => candidate.task!.meta.delegationId));
  if (delegationIds.size !== 1) return null;
  const delegationId = [...delegationIds][0]!;
  return { childSessionId, delegationId, partnerBotId: message.authorBotId! };
}

export function acknowledgeVisibleGroupTaskResults(
  group: BotGroupDetail,
  messages: readonly BotGroupMessageView[],
  element: HTMLElement,
): void {
  const selfDevice = getCompanionCloudSnapshot().selfDeviceId;
  if (!selfDevice) return;
  const candidates = new Map(messages.filter(message => {
    return isLocalGroupTaskResult(group.id, group.members, message, selfDevice);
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
