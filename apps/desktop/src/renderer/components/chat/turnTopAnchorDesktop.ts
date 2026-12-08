import {
  findLatestTurnReplyKey,
  type TurnReplyCandidate,
  type TurnReplyItemKind,
} from '@cindy/maker-shared/turn-top-anchor';
import {
  type RenderItem,
  isAssistantAnswerCandidate,
} from './messageWorkGroups';

function isTurnEndGhostCardItem(item: RenderItem): boolean {
  if (item.type !== 'ghost_card') return false;
  const anyItem = item as any;
  if (
    anyItem.placement === 'turn-end' ||
    anyItem.dataGhostPlacement === 'turn-end' ||
    anyItem.ghostCardPlacement === 'turn-end' ||
    anyItem['data-ghost-placement'] === 'turn-end'
  ) return true;
  if (
    anyItem.card?.placement === 'turn-end' ||
    anyItem.card?.dataGhostPlacement === 'turn-end' ||
    anyItem.card?.ghostCardPlacement === 'turn-end' ||
    anyItem.card?.['data-ghost-placement'] === 'turn-end'
  ) return true;
  if (typeof anyItem.html === 'string' && anyItem.html.includes('data-ghost-placement="turn-end"')) return true;
  if (typeof anyItem.toolCall?.content === 'string' && anyItem.toolCall.content.includes('data-ghost-placement="turn-end"')) return true;
  return false;
}

export function selectLatestTurnReplyKeyFromRenderItems(
  renderItems: readonly RenderItem[],
): string | null {
  let hasSeenAssistantInTurn = false;
  const candidates: TurnReplyCandidate[] = renderItems.map((item) => {
    let kind: TurnReplyItemKind = 'other';
    if (item.type === 'message') {
      if (item.message.role === 'user') {
        kind = 'user';
        hasSeenAssistantInTurn = false;
      } else if (
        item.message.role === 'thinking' ||
        item.message.failedSamplingAttempt === true ||
        item.message.assistantPhase === 'commentary'
      ) {
        kind = 'work';
        hasSeenAssistantInTurn = false;
      } else if (
        isAssistantAnswerCandidate(item) &&
        item.message.assistantPhase !== 'commentary'
      ) {
        kind = 'assistant';
        hasSeenAssistantInTurn = true;
      }
    } else if (
      item.type === 'work_group' ||
      item.type === 'tool_segment' ||
      item.type === 'agent_task' ||
      item.type === 'agent_plan'
    ) {
      kind = 'work';
      hasSeenAssistantInTurn = false;
    } else if (item.type === 'ghost_card') {
      if (isTurnEndGhostCardItem(item)) {
        kind = 'other';
      } else {
        kind = 'work';
        hasSeenAssistantInTurn = false;
      }
    } else if (item.type === 'tool_media') {
      if (item.key.startsWith('turn-end-media-')) {
        kind = 'other';
      } else {
        kind = 'work';
        hasSeenAssistantInTurn = false;
      }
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
  while (
    endIdx + 1 < renderItems.length &&
    isAssistantAnswerCandidate(renderItems[endIdx + 1]) &&
    (renderItems[endIdx + 1].type !== 'message' || (renderItems[endIdx + 1] as any).message?.assistantPhase !== 'commentary')
  ) {
    endIdx += 1;
  }
  return {
    startKey: renderItems[startIdx].key,
    endKey: renderItems[endIdx].key,
  };
}
