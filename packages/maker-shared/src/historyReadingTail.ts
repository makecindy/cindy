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
  /** Source range, independent of which detail rows are loaded. */
  range?: { key: string; firstId: string; count: number };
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
  sourcePredecessor?: TailRow,
  orderedOverlayTail?: TailRow,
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
  const ending = summary && summaryEnd
    ? {
        ...(summaryEnd.startsWith('history-live:')
          ? { clientId: summaryEnd.slice('history-live:'.length), precedingStoredId: summary?.lastStoredMessageId }
          : { storedId: summaryEnd }),
        time: summary.endedAtMs,
        range: { key: summary.key, firstId: summary.firstMessageId, count: summary.messageCount },
        ...(precedingClientId ? { precedingClientId } : {}),
      }
    : visible ? rowTail(visible) : undefined;
  if (orderedOverlayTail) {
    const overlay = rowTail(orderedOverlayTail);
    return ending ? carryOrder(overlay, ending) : overlay;
  }
  if (!ending || !source) return ending ?? source;

  // The raw row can add an identity and a closer predecessor to the same
  // folded endpoint. Keep the range's time so hydration cannot advance it.
  if (sameIdentity(source, ending) === true) {
    return { ...carryOrder(source, ending), time: ending.time ?? source.time };
  }
  // The mirror may only contain part of the outline. Prefer known row order
  // over time (live clocks can be clamped to the previous row's timestamp).
  if (hasPredecessor(ending, source)) return ending;
  if (hasPredecessor(source, ending)
    || (source.time !== undefined && ending.time !== undefined && source.time > ending.time)) {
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
  const before = previous.range;
  const after = current.range;
  if (before && after && before.key === after.key && before.firstId === after.firstId
    && after.count > before.count) return true;
  if (previous.time !== undefined && current.time !== undefined && current.time < previous.time) return false;
  return same === false;
}
