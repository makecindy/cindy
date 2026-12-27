import type { HistoryEarlierWindow, HistoryMessageSource, HistoryViewItem, HistoryViewSnapshot } from './messageWindow.js';

function itemsAfter<T extends HistoryMessageSource>(
  source: readonly HistoryViewItem<T>[],
  boundary: number,
): { items: HistoryViewItem<T>[]; reachedBoundary: boolean } {
  let reachedBoundary = false;
  const filter = (items: readonly HistoryViewItem<T>[]): HistoryViewItem<T>[] => items.flatMap<HistoryViewItem<T>>(item => {
    if (item.type === 'messages') {
      const messages = item.messages.filter(message => isAfter(message, boundary));
      if (messages.length !== item.messages.length) reachedBoundary = true;
      return messages.length ? [{ ...item, messages }] : [];
    }
    if (item.summary.endedAtMs < boundary) {
      reachedBoundary = true;
      return [];
    }
    return [{ ...item, children: item.children ? filter(item.children) : undefined }];
  });
  return { items: filter(source), reachedBoundary };
}

function isAfter(message: HistoryMessageSource, boundary: number): boolean {
  return new Date(message.createdAt).getTime() >= boundary;
}

export function earlierHistoryAfter<T extends HistoryMessageSource>(
  snapshot: HistoryViewSnapshot<T>,
  boundary: number | null | undefined,
): HistoryViewSnapshot<T> {
  if (!snapshot.earlier || boundary == null) return snapshot;
  const windows = snapshot.earlier.windows.flatMap<HistoryEarlierWindow<T>>((window) => {
    const { items, reachedBoundary } = itemsAfter(window.items, boundary);
    if (!reachedBoundary) return [window];
    return items.length ? [{ items, hasMore: false, nextCursor: null }] : [];
  });
  return { ...snapshot, earlier: windows.length ? { ...snapshot.earlier, windows } : undefined };
}

export function historyAfter<T extends HistoryMessageSource>(
  snapshot: HistoryViewSnapshot<T> | null,
  boundary: number | undefined,
): HistoryViewSnapshot<T> | null {
  if (!snapshot || boundary === undefined) return snapshot;
  const { items, reachedBoundary } = itemsAfter(snapshot.items, boundary);
  return {
    ...earlierHistoryAfter(snapshot, boundary), items,
    details: new Map([...snapshot.details].map(([key, detail]) =>
      [key, { ...detail, messages: detail.messages.filter(message => isAfter(message, boundary)) }])),
    hasMore: snapshot.hasMore && !reachedBoundary,
    nextCursor: reachedBoundary ? null : snapshot.nextCursor,
  };
}
