// Reading bookmarks are view-local. Do not put this identity on the history wire.
import type { HistoryMessageSource, HistoryViewItem } from './historyView.js';

export interface HistoryReadingTail {
  clientId?: string;
  storedId?: string;
  /** Last known client identity before the chosen endpoint. */
  precedingClientId?: string;
  /** Last known stored identity before the chosen endpoint. */
  precedingStoredId?: string;
  /** Source range, independent of which detail rows are loaded. */
  range?: { key: string; firstId: string; anchorClientId?: string; count: number };
  /** Current window only. Bookmarks must not retain the outline. */
  hasEarlier?: (endpoint: HistoryReadingTail) => boolean;
}

export function bookmarkHistoryReadingTail(tail: HistoryReadingTail): HistoryReadingTail {
  if (!tail.hasEarlier) return tail;
  const { hasEarlier: _currentWindow, ...bookmark } = tail;
  return bookmark;
}

type TailRow = Pick<HistoryMessageSource, 'clientId'> & Partial<Pick<HistoryMessageSource, 'id'>>;

function sameIdentity(a: HistoryReadingTail, b: HistoryReadingTail): boolean | undefined {
  const client = a.clientId && b.clientId;
  const stored = a.storedId && b.storedId;
  if ((client && a.clientId === b.clientId) || (stored && a.storedId === b.storedId)) return true;
  if (client || stored) return false;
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
    precedingClientId: tail.precedingClientId ?? earlier.clientId ?? earlier.precedingClientId,
    precedingStoredId: tail.precedingStoredId ?? earlier.storedId ?? earlier.precedingStoredId,
  };
}

function rowTail(row: TailRow): HistoryReadingTail {
  return {
    clientId: row.clientId,
    ...(row.id && row.id !== row.clientId && !row.id.startsWith('history-live:') ? { storedId: row.id } : {}),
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

function outlineEndpoint<T extends HistoryMessageSource>(
  leaf: HistoryViewItem<T> | undefined,
  index = -1,
): HistoryReadingTail | undefined {
  if (!leaf) return;
  const visible = leaf.type === 'messages' ? leaf.messages.at(index) : undefined;
  const summary = leaf.type === 'work' ? leaf.summary
    : visible && visible.clientId === leaf.deferred?.anchorClientId ? leaf.deferred : undefined;
  if (!summary?.lastMessageId) return visible ? rowTail(visible) : undefined;
  const end = summary.lastMessageId;
  return {
    ...(end.startsWith('history-live:')
      ? { clientId: end.slice('history-live:'.length), precedingStoredId: summary.lastStoredMessageId }
      : { storedId: end }),
    range: { key: summary.key, firstId: summary.firstMessageId, anchorClientId: summary.anchorClientId,
      count: summary.messageCount },
  };
}

function outlineContainsEarlier<T extends HistoryMessageSource>(
  outline: readonly HistoryViewItem<T>[],
  previous: HistoryReadingTail,
  includeOutlineEnd: boolean,
): boolean {
  let beforeTail = includeOutlineEnd;
  for (const leaf of outlineFromEnd(outline)) {
    for (let index = leaf.type === 'messages' ? leaf.messages.length - 1 : 0; index >= 0; index--) {
      const candidate = outlineEndpoint(leaf, index);
      if (!candidate) continue;
      if (beforeTail && (sameIdentity(candidate, previous) === true
        || (previous.clientId && previous.clientId === candidate.range?.anchorClientId)
        || (candidate.range && previous.range && candidate.range.count >= previous.range.count
          && sameRangeStart(candidate.range, previous.range)))) return true;
      beforeTail = true;
    }
  }
  return false;
}

type TailRange = NonNullable<HistoryReadingTail['range']>;

function sameRangeStart(a: TailRange, b: TailRange): boolean {
  if (a.key !== b.key) return false;
  if (a.firstId === b.firstId) return true;
  if (!a.anchorClientId || a.anchorClientId !== b.anchorClientId) return false;
  const liveAnchor = `history-live:${a.anchorClientId}`;
  return a.firstId === liveAnchor || b.firstId === liveAnchor;
}

/** The outline and the rendered overlay supply order, never the device clock. */
export function resolveHistoryReadingTail<T extends HistoryMessageSource, R extends TailRow>(
  outline: readonly HistoryViewItem<T>[] | undefined,
  sourceRows: readonly R[],
  orderedOverlayTail?: TailRow,
  isEphemeral?: (row: R) => boolean,
): HistoryReadingTail | undefined {
  let end = sourceRows.length - 1;
  while (end >= 0 && isEphemeral?.(sourceRows[end])) end--;
  let beforeSource = end - 1;
  while (beforeSource >= 0 && isEphemeral?.(sourceRows[beforeSource])) beforeSource--;
  const raw = end >= 0 ? rowTail(sourceRows[end]) : undefined;
  const source = raw && beforeSource >= 0 ? carryOrder(raw, rowTail(sourceRows[beforeSource])) : raw;
  const leaves = outline && outlineFromEnd(outline);
  const leaf = leaves?.next().value || undefined;
  const endpoint = outlineEndpoint(leaf);
  const prior = (leaf?.type === 'messages' ? outlineEndpoint(leaf, -2) : undefined)
    ?? outlineEndpoint(leaves?.next().value || undefined);
  const ending = endpoint && prior ? carryOrder(endpoint, prior) : endpoint;
  const overlay = orderedOverlayTail ? rowTail(orderedOverlayTail) : undefined;
  if (!ending || !outline) return overlay ?? source;

  // Without displayed overlay order, only an alias or a proven raw append
  // may refine the endpoint of a confirmed outline.
  const alias = source && sameIdentity(source, ending) === true ? source : undefined;
  const append = overlay ?? (source && !alias && !hasPredecessor(ending, source)
    && hasPredecessor(source, ending) ? source : undefined);
  const refined = append ?? alias;
  const current = refined ? carryOrder(refined, ending) : ending;
  // Keep current-window evidence out of the value shape and bookmark copies.
  return Object.defineProperty(current, 'hasEarlier', {
    value: (previous: HistoryReadingTail) => outlineContainsEarlier(outline, previous, append !== undefined),
  });
}

/** Only compare endpoints of freshly confirmed windows, never their display times. */
export function historyReadingTailChanged(previous?: HistoryReadingTail, current?: HistoryReadingTail): boolean {
  if (!previous || !current) return false;
  const same = sameIdentity(previous, current);
  if (same === true || hasPredecessor(previous, current)) return false;
  if (hasPredecessor(current, previous)) return true;
  const before = previous.range;
  const after = current.range;
  if (before && after && after.count !== before.count && sameRangeStart(before, after)) {
    return after.count > before.count;
  }
  return same === false || current.hasEarlier?.(previous) === true;
}
