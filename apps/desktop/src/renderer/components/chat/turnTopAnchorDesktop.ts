/**
 * Desktop integration helper for turn-top-anchor reading mode.
 */

import {
  findLatestTurnReplyKey,
  type TurnReplyCandidate,
  type TurnReplyItemKind,
} from '@cindy/maker-shared/turn-top-anchor';
import {
  type RenderItem,
  isAssistantAnswerCandidate,
} from './messageWorkGroups';

/**
 * Maps desktop RenderItem list into TurnReplyCandidate list and delegates
 * to the shared findLatestTurnReplyKey state machine.
 */
export function selectLatestTurnReplyKeyFromRenderItems(
  renderItems: readonly RenderItem[],
): string | null {
  const candidates: TurnReplyCandidate[] = renderItems.map((item) => {
    let kind: TurnReplyItemKind = 'other';
    if (item.type === 'message') {
      if (item.message.role === 'user') {
        kind = 'user';
      } else if (item.message.role === 'thinking' || item.message.failedSamplingAttempt === true) {
        kind = 'work';
      } else if (isAssistantAnswerCandidate(item)) {
        kind = 'assistant';
      }
    } else if (
      item.type === 'work_group' ||
      item.type === 'tool_segment' ||
      item.type === 'agent_task' ||
      item.type === 'tool_media' ||
      item.type === 'ghost_card'
    ) {
      kind = 'work';
    }
    return {
      key: item.key,
      kind,
      hasContent: kind === 'assistant',
    };
  });
  return findLatestTurnReplyKey(candidates);
}
