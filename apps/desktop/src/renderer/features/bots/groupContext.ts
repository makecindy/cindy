import { BOT_GROUP_MESSAGE_MAX_CHARS, canPostNewBotGroupTopic, type BotGroupSummary } from '@cindy/maker-shared/botGroupChat';
import { isActiveBotGroupMember } from '@cindy/maker-shared/botGroupPresentation';
import { stripChatQuoteMarkerLines } from '@cindy/maker-shared/chat-quotes';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { isSubagentInternalMessage } from '@cindy/maker-shared/message-render';
import { resolveUserDisplayText } from '@cindy/maker-shared/message-search';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import { isShareableMessage } from '@/components/chat/shareSelectionStore';
import { stripStarterOptionList } from '../../../shared/botStarterOptions';

export function canForwardToGroup(group: BotGroupSummary): boolean {
  return group.serverBacked === true && group.conversationKind !== 'direct' && !group.archived && !group.dissolvedAt
    && !group.migrationPending && group.members.some(isActiveBotGroupMember) && canPostNewBotGroupTopic({
      chatMode: group.chatMode,
      topicPostPermission: group.topicPostPermission,
      viewerRole: group.members.find(member => member.isSelf && isActiveBotGroupMember(member))?.role,
    });
}

export function groupContextText(items: readonly RenderItem[], selectedIds: readonly string[] | undefined, userLabel: string) {
  const selected = selectedIds && new Set(selectedIds);
  const included = new Set<string>();
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== 'message' || item.pending) continue;
    const row = item.message;
    if (!row.clientId || included.has(row.clientId) || (selected && !selected.has(row.clientId))) continue;
    if (!isShareableMessage(row) || isSubagentInternalMessage(row) || row.botPrivateReply
      || row.isStreaming || row.isPendingPersist || row.isContinuationTrigger || row.diagnosticOnly
      || row.isLocalSystemCard || row.failedSamplingAttempt || row.ghostReplyPending) continue;
    const content = row.role === 'user'
      ? stripChatQuoteMarkerLines(resolveUserDisplayText(row))
      : richAnswerText(stripStarterOptionList(stripGoalVerdictBlock(row.content), row.botStarterOptions ?? []));
    const text = redactSensitiveText(content).trim();
    if (!text) continue;
    included.add(row.clientId);
    parts.push(`[${row.role === 'user' ? userLabel : 'AI'}]\n${text}`);
  }
  const text = parts.join('\n\n');
  if (!selected && text.length > BOT_GROUP_MESSAGE_MAX_CHARS) {
    let start = parts.length;
    let remaining = BOT_GROUP_MESSAGE_MAX_CHARS;
    while (start > 0 && parts[start - 1].length <= remaining) {
      remaining -= parts[--start].length + 2;
    }
    return { text, recent: parts.slice(start).join('\n\n'), incomplete: false };
  }
  return { text, incomplete: !!selected && selected.size !== included.size };
}
