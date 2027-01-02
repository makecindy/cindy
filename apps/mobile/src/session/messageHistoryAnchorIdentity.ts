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

export function mobileHistoryPageAddedRows(
  previousItems: readonly MobileMessageRenderItem[],
  nextItems: readonly MobileMessageRenderItem[],
): boolean {
  const visibleRows = (items: readonly MobileMessageRenderItem[]) =>
    items.reduce((count, item) => item.type === 'history_gap' ? count : count + 1, 0);
  return visibleRows(nextItems) > visibleRows(previousItems);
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
