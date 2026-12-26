import type {
  RecentOutputItem,
  RecentOutputsCursor,
  RecentOutputsPage,
} from '../../../shared/recentOutputs';

export interface RecentOutputsList {
  items: RecentOutputItem[];
  hiddenKeys: ReadonlySet<string>;
  cursor: RecentOutputsCursor | null;
}

export const EMPTY_RECENT_OUTPUTS: RecentOutputsList = {
  items: [],
  hiddenKeys: new Set(),
  cursor: null,
};

function itemsNotCovered(
  newer: RecentOutputsList,
  older: readonly RecentOutputItem[],
): RecentOutputItem[] {
  const keys = new Set(newer.items.map((item) => item.key));
  return older.filter(
    (item) => !keys.has(item.key) && (item.delivered || !newer.hiddenKeys.has(item.key)),
  );
}

export function appendOlderPage(list: RecentOutputsList, page: RecentOutputsPage): RecentOutputsList {
  return {
    items: [...list.items, ...itemsNotCovered(list, page.items)],
    hiddenKeys: new Set([...list.hiddenKeys, ...page.supersededKeys]),
    cursor: page.nextCursor,
  };
}

export function replaceNewest(list: RecentOutputsList, newest: RecentOutputsList): RecentOutputsList {
  const reached = newest.cursor;
  if (!reached) return newest;
  return {
    items: [
      ...newest.items,
      ...itemsNotCovered(newest, list.items.filter((item) => item.createdAt <= reached.createdAt)),
    ],
    hiddenKeys: new Set([...list.hiddenKeys, ...newest.hiddenKeys]),
    cursor: list.cursor,
  };
}

export interface RecentOutputsDay {
  key: string;
  date: Date;
  daysAgo: number;
  items: RecentOutputItem[];
}

function dayOrdinal(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function groupOutputsByDay(
  items: readonly RecentOutputItem[],
  now: Date = new Date(),
): RecentOutputsDay[] {
  const days: RecentOutputsDay[] = [];
  for (const item of items) {
    const made = new Date(item.createdAt);
    const ordinal = dayOrdinal(made);
    const key = String(ordinal);
    const last = days[days.length - 1];
    if (last?.key === key) last.items.push(item);
    else {
      days.push({
        key,
        date: new Date(made.getFullYear(), made.getMonth(), made.getDate()),
        daysAgo: Math.max(0, dayOrdinal(now) - ordinal),
        items: [item],
      });
    }
  }
  return days;
}
