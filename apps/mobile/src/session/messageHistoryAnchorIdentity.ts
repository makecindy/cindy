import type {
  MobileMessageRenderItem,
  MobileWorkChildItem,
} from '@/session/messageRenderModel';

type MobileHistoryAnchorItem = MobileMessageRenderItem | MobileWorkChildItem;

export function mobileMessageHistoryAnchorIdentity(
  item: MobileHistoryAnchorItem,
): string | undefined {
  switch (item.type) {
    case 'work_group':
      for (const child of item.children) {
        const identity = mobileMessageHistoryAnchorIdentity(child);
        if (identity) return identity;
      }
      return item.key;
    case 'tool_group':
    case 'tool_media':
      return item.tools[0]?.key ?? item.key;
    case 'subagent_group':
      for (const child of item.childItems) {
        const identity = mobileMessageHistoryAnchorIdentity(child);
        if (identity) return identity;
      }
      return item.key;
    case 'silent_turns': {
      const first = item.turns[0]?.items[0];
      return (first && mobileMessageHistoryAnchorIdentity(first)) ?? item.key;
    }
    default:
      return item.key;
  }
}

export function mobileMessageHistoryRowKeyByIdentity(
  items: readonly MobileMessageRenderItem[],
  identityKey: string,
): string | undefined {
  return items.find((item) => mobileMessageHistoryItemContainsIdentity(item, identityKey))?.key;
}

export function mobileMessageHistoryOnlyExpandedFirstWorkGroup(
  previousItems: readonly MobileMessageRenderItem[],
  nextItems: readonly MobileMessageRenderItem[],
): boolean {
  const previousFirst = previousItems[0];
  const nextFirst = nextItems[0];
  if (
    previousFirst?.type !== 'work_group'
    || nextFirst?.type !== 'work_group'
    || previousFirst.key === nextFirst.key
  ) return false;
  const identityKey = mobileMessageHistoryAnchorIdentity(previousFirst);
  return identityKey !== undefined
    && mobileMessageHistoryItemContainsIdentity(nextFirst, identityKey);
}

function mobileMessageHistoryItemContainsIdentity(
  item: MobileHistoryAnchorItem,
  identityKey: string,
): boolean {
  if (item.key === identityKey) return true;
  switch (item.type) {
    case 'work_group':
      return item.children.some((child) => (
        mobileMessageHistoryItemContainsIdentity(child, identityKey)
      ));
    case 'tool_group':
    case 'tool_media':
      return item.tools.some((tool) => tool.key === identityKey);
    case 'subagent_group':
      return item.childItems.some((child) => (
        mobileMessageHistoryItemContainsIdentity(child, identityKey)
      ));
    case 'silent_turns':
      return item.turns.some((turn) => turn.items.some((child) => (
        mobileMessageHistoryItemContainsIdentity(child, identityKey)
      )));
    default:
      return false;
  }
}
