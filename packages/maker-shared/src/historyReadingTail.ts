// Reading bookmarks are view-local. Do not put this identity on the history wire.
import type { HistoryMessageSource, HistoryViewItem } from './historyView.js';

export interface HistoryReadingTail {
  clientId?: string;
  storedId?: string;
  time?: number;
  /** Last visible message before the lazy tail, proven by outline order. */
  precedingClientId?: string;
  /** Last stored message before a live tail in the same range. */
  precedingStoredId?: string;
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

function* outlineFromEnd<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[],
): Generator<HistoryViewItem<T>, void> {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === 'work' && item.children) yield* outlineFromEnd(item.children);
    else if (item.type === 'work' || item.messages.length) yield item;
  }
}

/** A collapsed range supplies the same endpoint before and after reading any of its details. */
export function resolveHistoryReadingTail<T extends HistoryMessageSource>(
  outline: readonly HistoryViewItem<T>[] | undefined,
  sourceTail: TailRow | undefined,
  liveSource = false,
): HistoryReadingTail | undefined {
  const source = sourceTail ? rowTail(sourceTail) : undefined;
  const leaves = outline && outlineFromEnd(outline);
  const leaf = leaves?.next().value;
  if (!leaf) return source;

  const visible = leaf.type === 'messages' ? leaf.messages.at(-1) : undefined;
  const summary = leaf.type === 'work' ? leaf.summary
    : visible?.clientId === leaf.deferred?.anchorClientId ? leaf.deferred : undefined;
  const summaryEnd = summary?.lastMessageId;
  let precedingClientId: string | undefined;
  if (summaryEnd && leaf.type === 'work' && leaves) {
    for (const earlier of leaves) {
      if (earlier.type !== 'messages') continue;
      precedingClientId = earlier.messages.at(-1)?.clientId;
      break;
    }
  }
  const ending = summaryEnd
    ? {
        ...(summaryEnd.startsWith('history-live:')
          ? { clientId: summaryEnd.slice('history-live:'.length), precedingStoredId: summary?.lastStoredMessageId }
          : { storedId: summaryEnd }),
        time: summary?.endedAtMs,
        ...(precedingClientId ? { precedingClientId } : {}),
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

/** Compare identities or an explicit outline predecessor, never a range's end time alone. */
export function historyReadingTailChanged(previous?: HistoryReadingTail, current?: HistoryReadingTail): boolean {
  if (!previous || !current) return false;
  const same = previous.clientId && current.clientId ? previous.clientId === current.clientId
    : previous.storedId && current.storedId ? previous.storedId === current.storedId : undefined;
  if (same === true) return false;
  // Outline order proves advancement even if live and stored timestamps differ.
  if ((previous.clientId && current.precedingClientId === previous.clientId)
    || (previous.storedId && current.precedingStoredId === previous.storedId)) return true;
  if (previous.time !== undefined && current.time !== undefined && current.time < previous.time) return false;
  return same === false;
}
