import {
  findMessageSearchHits,
  findTextSearchHit,
  type MessageSearchHit,
} from '@cindy/maker-shared/message-search';
import type { MobileMessageRenderItem, MobileSubagentGroupItem } from '@/session/messageRenderModel';

export {
  nextMessageSearchIndex,
  normalizeMessageSearchIndex,
  type MessageSearchHit as MobileMessageSearchHit,
} from '@cindy/maker-shared/message-search';

export function findMobileMessageSearchHits(
  items: readonly MobileMessageRenderItem[],
  query: string,
): MessageSearchHit[] {
  if (!query.trim()) return [];
  const hits: MessageSearchHit[] = [];
  for (const item of items) {
    const hit = searchMobileItem(item, query);
    if (hit) hits.push(hit);
  }
  return hits;
}

function searchMobileItem(item: MobileMessageRenderItem, query: string): MessageSearchHit | null {
  if (item.type === 'fork_origin' || item.type === 'history_gap' || item.type === 'bot_started_tasks' || item.type === 'turn_changes' || item.type === 'pending_send') {
    return null;
  }
  if (item.type === 'subagent_group') return searchSubagentGroup(item, query);
  if (item.type === 'silent_turns') {
    for (const child of item.turns.flatMap(turn => turn.items)) {
      const hit = searchMobileItem(child, query);
      if (hit) return hit;
    }
    return null;
  }
  return findMessageSearchHits([item], query)[0] ?? null;
}

function searchSubagentGroup(
  group: MobileSubagentGroupItem,
  query: string,
): MessageSearchHit | null {
  for (const child of group.childItems) {
    const hit = searchMobileItem(child, query);
    if (hit) return { ...hit, itemKey: group.key };
  }

  if (group.summary) {
    const summaryHit = findTextSearchHit(
      {
        itemKey: group.key,
        sourceKey: group.key,
        label: group.header.subagentType ?? 'subagent',
        text: group.summary,
      },
      query,
    );
    if (summaryHit) return summaryHit;
  }

  if (group.header.description) {
    const headerHit = findTextSearchHit(
      {
        itemKey: group.key,
        sourceKey: group.key,
        label: group.header.subagentType ?? 'subagent',
        text: group.header.description,
      },
      query,
    );
    if (headerHit) return headerHit;
  }

  return null;
}
