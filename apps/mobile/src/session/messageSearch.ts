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
    if (item.type === 'fork_origin' || item.type === 'bot_started_tasks') {
      continue;
    }
    if (item.type === 'pending_send') {
      continue;
    }
    if (item.type === 'subagent_group') {
      const hit = searchSubagentGroup(item, query);
      if (hit) hits.push(hit);
    } else {
      const [hit] = findMessageSearchHits([item], query);
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

function searchSubagentGroup(
  group: MobileSubagentGroupItem,
  query: string,
): MessageSearchHit | null {
  const [childHit] = findMobileMessageSearchHits(group.childItems, query);
  if (childHit) return { ...childHit, itemKey: group.key };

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
