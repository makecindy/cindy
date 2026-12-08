import {
  findLatestTurnReplyKey,
  type TurnReplyCandidate,
  type TurnReplyItemKind,
} from '@cindy/maker-shared/turn-top-anchor';
import {
  type RenderItem,
  isAssistantAnswerCandidate,
} from './messageWorkGroups';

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

export function selectLatestTurnReplySpanFromRenderItems(
  renderItems: readonly RenderItem[],
): { startKey: string; endKey: string } | null {
  const startKey = selectLatestTurnReplyKeyFromRenderItems(renderItems);
  if (!startKey) return null;
  const startIdx = renderItems.findIndex((item) => item.key === startKey);
  if (startIdx < 0) return null;
  let endIdx = startIdx;
  while (endIdx + 1 < renderItems.length && isAssistantAnswerCandidate(renderItems[endIdx + 1])) {
    endIdx += 1;
  }
  return {
    startKey: renderItems[startIdx].key,
    endKey: renderItems[endIdx].key,
  };
}
