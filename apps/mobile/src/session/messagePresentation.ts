import type { MessageRenderItem } from '@cindy/maker-shared/message-render';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import {
  type MobileMessageRenderItem,
} from '@/session/messageRenderModel';
import {
  buildMessageActionBarPresentation,
  countMessageRenderItemDiffs,
  formatToolRowText,
  isToolErrorLike,
  summarizeMessageBubblePresentation,
  summarizeTodoCardPresentation,
  summarizeToolGroupPresentation,
  summarizeToolRowPresentation,
  summarizeWorkGroupPresentation,
  todoStatusPresentation,
  type MessageActionBarItemId,
  type MessageActionBarPresentation,
  type MessageActionBarPresentationInput,
  type MessageBubbleDensity,
  type MessageBubblePresentation,
  type MessageBubblePresentationInput,
  type MessageFoldHeaderChevronPosition,
  type MessageFoldHeaderPresentation,
  type MessageFoldHeaderVariant,
  type TodoCardPresentation,
  type TodoStatusPresentation,
  type ToolGroupPresentation,
  type ToolRowPresentation,
  type ToolRowPresentationOptions,
  type ToolRowStatus,
  type WorkGroupPresentation,
} from '@cindy/maker-shared/message-presentation';

export {
  buildMessageActionBarPresentation,
  formatToolRowText,
  isToolErrorLike,
  summarizeMessageBubblePresentation,
  summarizeTodoCardPresentation,
  summarizeToolGroupPresentation,
  summarizeToolRowPresentation,
  summarizeWorkGroupPresentation,
  todoStatusPresentation,
  type MessageActionBarItemId,
  type MessageActionBarPresentation,
  type MessageActionBarPresentationInput,
  type MessageBubbleDensity,
  type MessageBubblePresentation,
  type MessageBubblePresentationInput,
  type MessageFoldHeaderChevronPosition,
  type MessageFoldHeaderPresentation,
  type MessageFoldHeaderVariant,
  type TodoCardPresentation,
  type TodoStatusPresentation,
  type ToolGroupPresentation,
  type ToolRowPresentation,
  type ToolRowPresentationOptions,
  type ToolRowStatus,
  type WorkGroupPresentation,
};

export function countMobileRenderItemDiffs(items: readonly MobileMessageRenderItem[]): number {
  let nested = 0;
  const sharedItems: MessageRenderItem<NormalizedRemoteMessage>[] = [];
  for (const item of items) {
    if (item.type === 'subagent_group') {
      nested += countMobileRenderItemDiffs(item.childItems);
    } else if (item.type === 'silent_turns') {
      nested += countMobileRenderItemDiffs(item.turns.flatMap(turn => turn.items));
    } else if (item.type === 'fork_origin' || item.type === 'history_gap' || item.type === 'bot_started_tasks' || item.type === 'turn_changes') {
    } else if (item.type === 'pending_send') {
    } else {
      sharedItems.push(item);
    }
  }
  return nested + countMessageRenderItemDiffs(sharedItems);
}
