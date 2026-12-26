import {
  findLatestTurnAnchor,
  type TurnReplyCandidate,
  type TurnReplyItemKind,
} from '@cindy/maker-shared/turn-top-anchor';
import {
  type RenderItem,
  isAssistantAnswerCandidate,
  isCompletedAssistantMessage,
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

function isCompletedAssistantItem(item: RenderItem): boolean {
  if (item.type !== 'message') return false;
  const msg = item.message;
  if (!msg || msg.role !== 'assistant') return false;
  return Boolean(
    msg.turnCompleted === true ||
    (msg as any).isTurnFinalAssistant === true ||
    (item as any).isTurnFinalAssistant === true ||
    isCompletedAssistantMessage(msg)
  );
}

function isNewTurnAssistantItem(item: RenderItem, previousCompleted: boolean): boolean {
  if (previousCompleted) return true;
  if (item.type !== 'message') return false;
  const msg = item.message as any;
  if (!msg) return false;
  if (msg.isSyntheticTrigger === true || msg.isSynthetic === true || msg.source?.synthetic === true) return true;
  if (msg.source?.agentMeta?.synthetic === true || msg.agentMeta?.synthetic === true) return true;
  return false;
}

function buildTurnReplyCandidatesFromRenderItems(
  renderItems: readonly RenderItem[],
): TurnReplyCandidate[] {
  const candidates: TurnReplyCandidate[] = [];
  let previousAssistantWasCompleted = false;

  for (let i = 0; i < renderItems.length; i += 1) {
    const item = renderItems[i];
    let kind: TurnReplyItemKind = 'other';
    let hasContent = false;

    if (item.type === 'message') {
      if (item.message.role === 'user') {
        kind = 'user';
        hasContent = item.message.isSyntheticTrigger !== true;
        previousAssistantWasCompleted = false;
      } else if (
        item.message.role === 'thinking' ||
        item.message.role === 'ask_user' ||
        item.message.role === 'plan_review' ||
        item.message.failedSamplingAttempt === true ||
        item.message.assistantPhase === 'commentary'
      ) {
        kind = 'work';
        previousAssistantWasCompleted = false;
      } else if (
        isAssistantAnswerCandidate(item) &&
        item.message.assistantPhase !== 'commentary'
      ) {
        if (isNewTurnAssistantItem(item, previousAssistantWasCompleted)) {
          candidates.push({
            key: `synthetic-turn-boundary-${item.key}`,
            kind: 'user',
            hasContent: false,
          });
        }
        kind = 'assistant';
        hasContent = true;
        previousAssistantWasCompleted = isCompletedAssistantItem(item);
      }
    } else if (
      item.type === 'work_group' ||
      item.type === 'tool_segment' ||
      item.type === 'agent_task' ||
      item.type === 'subagent_batch' ||
      item.type === 'agent_plan' ||
      (item as any).type === 'interaction' ||
      (item as any).type === 'ask_user' ||
      (item as any).type === 'plan_review'
    ) {
      kind = 'work';
      previousAssistantWasCompleted = false;
    } else if (item.type === 'ghost_card') {
      if (isTurnEndGhostCardItem(item)) {
        kind = 'other';
      } else {
        kind = 'work';
        previousAssistantWasCompleted = false;
      }
    } else if (item.type === 'tool_media') {
      if (item.key.startsWith('turn-end-media-')) {
        kind = 'other';
      } else {
        kind = 'work';
        previousAssistantWasCompleted = false;
      }
    }

    candidates.push({
      key: item.key,
      kind,
      hasContent,
    });
  }

  return candidates;
}

export function selectLatestTurnReplyKeyFromRenderItems(
  renderItems: readonly RenderItem[],
): string | null {
  return findLatestTurnAnchor(buildTurnReplyCandidatesFromRenderItems(renderItems))?.replyKey ?? null;
}

export function selectLatestTurnReplySpanFromRenderItems(
  renderItems: readonly RenderItem[],
): { startKey: string; endKey: string; questionKey: string | null } | null {
  const anchor = findLatestTurnAnchor(buildTurnReplyCandidatesFromRenderItems(renderItems));
  if (!anchor) return null;
  const startKey = anchor.replyKey;
  const startIdx = renderItems.findIndex((item) => item.key === startKey);
  if (startIdx < 0) return null;
  let endIdx = startIdx;
  while (endIdx + 1 < renderItems.length) {
    if (isCompletedAssistantItem(renderItems[endIdx])) break;
    const nextItem = renderItems[endIdx + 1];
    if (
      isAssistantAnswerCandidate(nextItem) &&
      !isNewTurnAssistantItem(nextItem, false) &&
      (nextItem.type !== 'message' || (nextItem as any).message?.assistantPhase !== 'commentary')
    ) {
      endIdx += 1;
      continue;
    }
    let probeIdx = endIdx + 1;
    while (
      probeIdx < renderItems.length &&
      (renderItems[probeIdx].type === 'bot_started_tasks' ||
        renderItems[probeIdx].type === 'ghost_card' ||
        renderItems[probeIdx].type === 'agent_task' ||
        renderItems[probeIdx].type === 'subagent_batch' ||
        (renderItems[probeIdx].type === 'message' && (
          (renderItems[probeIdx] as any).message?.systemCardType === 'bot-session-task' ||
          (renderItems[probeIdx] as any).message?.systemCardType === 'bot-session-task-result' ||
          (renderItems[probeIdx] as any).message?.systemCardType === 'bot-session-task-message' ||
          (renderItems[probeIdx] as any).message?.systemCardType === 'bot-direct-message' ||
          (renderItems[probeIdx] as any).message?.systemCardType === 'bot-task'
        )))
    ) {
      probeIdx += 1;
    }
    if (
      probeIdx > endIdx + 1 &&
      probeIdx < renderItems.length &&
      isAssistantAnswerCandidate(renderItems[probeIdx]) &&
      !isNewTurnAssistantItem(renderItems[probeIdx], false) &&
      (renderItems[probeIdx].type !== 'message' || (renderItems[probeIdx] as any).message?.assistantPhase !== 'commentary')
    ) {
      endIdx = probeIdx;
      continue;
    }
    break;
  }
  return {
    startKey: renderItems[startIdx].key,
    endKey: renderItems[endIdx].key,
    questionKey: anchor.questionKey,
  };
}
