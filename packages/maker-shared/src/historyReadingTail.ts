// Reading bookmarks are view-local. Do not put this identity on the history wire.
import type { HistoryMessageSource, HistoryViewItem } from './historyView.js';

export interface HistoryReadingTail {
  clientId?: string;
  storedId?: string;
  time?: number;
  /** Last known client identity before the chosen endpoint. */
  precedingClientId?: string;
  /** Last known stored identity before the chosen endpoint. */
  precedingStoredId?: string;
}

type TailRow = Pick<HistoryMessageSource, 'clientId'> & Partial<Pick<HistoryMessageSource, 'id' | 'createdAt'>>;

function sameIdentity(a: HistoryReadingTail, b: HistoryReadingTail): boolean | undefined {
  if (a.clientId && b.clientId) return a.clientId === b.clientId;
  if (a.storedId && b.storedId) return a.storedId === b.storedId;
}

function hasPredecessor(tail: HistoryReadingTail, earlier: HistoryReadingTail): boolean {
  return !!((earlier.clientId && tail.precedingClientId === earlier.clientId)
    || (earlier.storedId && tail.precedingStoredId === earlier.storedId));
}

function carryOrder(tail: HistoryReadingTail, earlier: HistoryReadingTail): HistoryReadingTail {
  if (sameIdentity(tail, earlier) === true) return {
    ...earlier, ...tail,
    precedingClientId: tail.precedingClientId ?? earlier.precedingClientId,
    precedingStoredId: tail.precedingStoredId ?? earlier.precedingStoredId,
  };
  return {
    ...tail,
    precedingClientId: earlier.clientId ?? earlier.precedingClientId ?? tail.precedingClientId,
    precedingStoredId: earlier.storedId ?? earlier.precedingStoredId ?? tail.precedingStoredId,
  };
}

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
  sourcePredecessor?: TailRow,
): HistoryReadingTail | undefined {
  const raw = sourceTail ? rowTail(sourceTail) : undefined;
  const source = raw && sourcePredecessor ? carryOrder(raw, rowTail(sourcePredecessor)) : raw;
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
    && !hasPredecessor(ending, source)
    && (source.time > ending.time
      || (!summary && liveSource && source.time === ending.time && source.clientId !== ending.clientId))) {
    // When the raw overlay wins, preserve the projected order that established
    // where it is. A hydrated copy of the same row inherits, not extends, that order.
    return carryOrder(source, ending);
  }
  return ending;
}

/** Compare identities or an explicit outline predecessor, never a range's end time alone. */
export function historyReadingTailChanged(previous?: HistoryReadingTail, current?: HistoryReadingTail): boolean {
  if (!previous || !current) return false;
  const same = sameIdentity(previous, current);
  if (same === true) return false;
  // Outline order proves advancement even if live and stored timestamps differ.
  if (hasPredecessor(current, previous)) return true;
  if (previous.time !== undefined && current.time !== undefined && current.time < previous.time) return false;
  return same === false;
}
