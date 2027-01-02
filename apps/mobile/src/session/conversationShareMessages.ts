import { splitGhostDirective } from '@cindy/maker-shared/ghost-command';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type {
  MobileMessageRenderItem,
  MobileWorkChildItem,
} from '@/session/messageRenderModel';
import { projectConversationShareMessage } from '@/session/conversationShareProjection';
import type { ConversationShareMessage } from '@/session/conversationShareWebViewHtml';
import { isShareableMessage } from '@/session/shareSelectionStore';
import {
  AUTOMATION_USER_MESSAGE_COLLAPSED_LINES,
  AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  LONG_USER_MESSAGE_COLLAPSED_LINES,
  LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE,
  canFoldPluginDirective,
  mayExceedVisualLineThreshold,
} from '@/session/userMessageCollapse';

type ConversationShareRenderItem =
  MobileMessageRenderItem | MobileWorkChildItem;

export function collectConversationShareBlockIds(
  items: readonly MobileMessageRenderItem[],
): string[] {
  const blockIds: string[] = [];
  const visit = (item: ConversationShareRenderItem): void => {
    if (item.type === 'work_group') {
      blockIds.push(item.key);
      item.children.forEach(visit);
      return;
    }
    if (item.type === 'subagent_group') {
      blockIds.push(item.key);
      item.childItems.forEach(visit);
    }
  };
  items.forEach(visit);
  return blockIds;
}

export interface CollectConversationShareMessagesOptions {
  preserveFullContent?: boolean;
  resolveAuthorName?: (message: NormalizedRemoteMessage) => string | undefined;
}

export function collectConversationShareMessages(
  items: readonly MobileMessageRenderItem[],
  isBlockExpanded: (blockId: string) => boolean,
  isOwnUserMessage?: (message: NormalizedRemoteMessage) => boolean,
  companion = false,
  options?: CollectConversationShareMessagesOptions,
): ConversationShareMessage[] {
  const preserveFullContent = options?.preserveFullContent === true;
  const messages: ConversationShareMessage[] = [];
  const visit = (item: ConversationShareRenderItem): void => {
    if (item.type === 'message') {
      if (!isShareableMessage(item.message)) return;
      const clientId =
        item.message.source.clientId ||
        item.message.source.id ||
        item.message.key;
      const collapseThreshold = item.message.automationOrigin
        ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD
        : LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD;
      const ghostSplit = canFoldPluginDirective(item.message, companion)
        ? splitGhostDirective(item.message.body)
        : null;
      const visibleMessage = ghostSplit ? { ...item.message, body: ghostSplit.body } : item.message;
      const sourceMessage =
        preserveFullContent && !companion && visibleMessage.replyQuote
          ? { ...visibleMessage, replyQuote: undefined }
          : visibleMessage;
      const maxVisibleLines = !preserveFullContent
        && item.message.kind === 'user'
        && mayExceedVisualLineThreshold(visibleMessage.body, collapseThreshold)
        ? item.message.automationOrigin
          ? AUTOMATION_USER_MESSAGE_COLLAPSED_LINES
          : LONG_USER_MESSAGE_COLLAPSED_LINES
        : undefined;
      const projected = projectConversationShareMessage(clientId, sourceMessage, {
        maxVisibleLines,
        visualLineCapacity: maxVisibleLines ? MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE : undefined,
        preserveFullContent,
      });
      if (projected?.kind === 'user' && !item.message.hookSource && isOwnUserMessage?.(item.message)) {
        projected.ownUserBubble = true;
      }
      if (projected) {
        const authorName = options?.resolveAuthorName?.(item.message)?.trim();
        if (authorName) {
          projected.author = {
            key: `${item.message.kind}:${authorName}`,
            name: authorName,
            avatarText: Array.from(authorName)[0] ?? '',
          };
        }
        projected.richStateKey = item.message.source.clientId ?? item.message.key;
        messages.push(projected);
      }
      return;
    }
    if (item.type === 'work_group') {
      if (isBlockExpanded(item.key)) item.children.forEach(visit);
      return;
    }
    if (item.type === 'subagent_group' && isBlockExpanded(item.key)) {
      item.childItems.forEach(visit);
    }
  };
  items.forEach(visit);
  return messages;
}
