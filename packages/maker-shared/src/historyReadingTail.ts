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
  range?: { key: string; firstId: string; count: number };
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
    range: { key: summary.key, firstId: summary.firstMessageId, count: summary.messageCount },
  };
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
  if (orderedOverlayTail) {
    const overlay = rowTail(orderedOverlayTail);
    return ending ? carryOrder(overlay, ending) : overlay;
  }
  if (!ending || !source) return ending ?? source;

  // A mirror row is useful only if it aliases the endpoint or its raw
  // predecessor proves an append. Unordered mirror rows cannot displace it.
  if (sameIdentity(source, ending) === true) return carryOrder(source, ending);
  if (hasPredecessor(ending, source)) return ending;
  return hasPredecessor(source, ending) ? carryOrder(source, ending) : ending;
}

/** Only compare endpoints of freshly confirmed windows, never their display times. */
export function historyReadingTailChanged(previous?: HistoryReadingTail, current?: HistoryReadingTail): boolean {
  if (!previous || !current) return false;
  const same = sameIdentity(previous, current);
  if (same === true || hasPredecessor(previous, current)) return false;
  if (hasPredecessor(current, previous)) return true;
  const before = previous.range;
  const after = current.range;
  if (before && after && before.key === after.key && before.firstId === after.firstId
    && after.count !== before.count) return after.count > before.count;
  return same === false;
}
