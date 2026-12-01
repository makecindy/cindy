// Reading bookmarks are view-local. Do not put this identity on the history wire.
import type { HistoryMessageSource, HistoryViewItem } from './historyView.js';

export interface HistoryReadingTail {
  clientId?: string;
  storedId?: string;
  time?: number;
}

type TailRow = Pick<HistoryMessageSource, 'clientId'> & Partial<Pick<HistoryMessageSource, 'id' | 'createdAt'>>;

function rowTail(row: TailRow): HistoryReadingTail {
  const time = Date.parse(row.createdAt ?? '');
  return {
    clientId: row.clientId,
    ...(row.id && row.id !== row.clientId && !row.id.startsWith('history-live:') ? { storedId: row.id } : {}),
    ...(Number.isFinite(time) ? { time } : {}),
  };
}

function lastOutlineLeaf<T extends HistoryMessageSource>(items: readonly HistoryViewItem<T>[]): HistoryViewItem<T> | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === 'messages') {
      if (item.messages.length) return item;
    } else if (!item.children) {
      return item;
    } else {
      const child = lastOutlineLeaf(item.children);
      if (child) return child;
    }
  }
  return undefined;
}

/** A collapsed range supplies the same endpoint before and after reading any of its details. */
export function resolveHistoryReadingTail<T extends HistoryMessageSource>(
  outline: readonly HistoryViewItem<T>[] | undefined,
  sourceTail: TailRow | undefined,
  liveSource = false,
): HistoryReadingTail | undefined {
  const source = sourceTail ? rowTail(sourceTail) : undefined;
  const leaf = outline && lastOutlineLeaf(outline);
  if (!leaf) return source;

  const visible = leaf.type === 'messages' ? leaf.messages.at(-1) : undefined;
  const summary = leaf.type === 'work' ? leaf.summary
    : visible?.clientId === leaf.deferred?.anchorClientId ? leaf.deferred : undefined;
  const summaryEnd = summary?.lastMessageId;
  const ending = summaryEnd
    ? {
        ...(summaryEnd.startsWith('history-live:')
          ? { clientId: summaryEnd.slice('history-live:'.length) }
          : { storedId: summaryEnd }),
        time: summary?.endedAtMs,
      }
    : visible ? rowTail(visible) : undefined;
  if (!ending) return source;

  // The mirror can contain only part of the outline. Prefer the outline unless
  // a source row is newer than its range, or a live row follows a plain row
  // with the same timestamp. Detail hydration itself never advances the tail.
  if (source && source.time !== undefined && ending.time !== undefined
    && (source.time > ending.time
      || (!summary && liveSource && source.time === ending.time && source.clientId !== ending.clientId))) {
    return source;
  }
  return ending;
}

/** Compare only like IDs. A client-only live row and a stored-only range can be the same message. */
export function historyReadingTailChanged(previous?: HistoryReadingTail, current?: HistoryReadingTail): boolean {
  if (!previous || !current) return false;
  if (previous.time !== undefined && current.time !== undefined && current.time < previous.time) return false;
  if (previous.clientId && current.clientId) return previous.clientId !== current.clientId;
  return !!previous.storedId && !!current.storedId && previous.storedId !== current.storedId;
}
