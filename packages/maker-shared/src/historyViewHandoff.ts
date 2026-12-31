import { historyViewLeaves, historyWorkSummaries, historyCacheReceiptFollows, isHistoryCacheReceipt, type HistoryMessageSource } from './historyView.js';
import { historyLoadedItems, type HistoryViewSnapshot } from './historyViewController.js';

export function liveContentWithHistoryOrder<T extends HistoryMessageSource>(live: T, history: T): T {
  if (live.createdAt === history.createdAt && live.rowid === history.rowid) return live;
  return { ...live, createdAt: history.createdAt, rowid: history.rowid };
}

export function historyViewEndMs<T extends HistoryMessageSource>(snapshot: Pick<HistoryViewSnapshot<T>, 'items'>): number {
  let endMs = 0;
  for (const item of historyViewLeaves(snapshot.items)) {
    if (item.type !== 'messages') continue;
    for (const row of item.messages) {
      const ms = Date.parse(row.createdAt);
      if (Number.isFinite(ms)) endMs = Math.max(endMs, ms);
    }
  }
  for (const summary of historyWorkSummaries(snapshot.items)) endMs = Math.max(endMs, summary.endedAtMs);
  return endMs;
}

const EMPTY = new Set<string>();

function bodyText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  const text = content && typeof content === 'object' ? (content as { text?: unknown }).text : undefined;
  return typeof text === 'string' ? text : null;
}

function interactionStatus(row: HistoryMessageSource): unknown {
  if (row.role !== 'ask_user' && row.role !== 'plan_review') return undefined;
  return row.content && typeof row.content === 'object' ? (row.content as { status?: unknown }).status : undefined;
}

function resolvesSavedInteraction(live: HistoryMessageSource, saved: HistoryMessageSource | undefined): boolean {
  if (!saved || interactionStatus(saved) !== 'pending') return false;
  const status = interactionStatus(live);
  return typeof status === 'string' && status !== 'pending';
}

function savedBodyIsPrefixOf(saved: unknown, live: unknown): boolean {
  const savedText = bodyText(saved);
  const liveText = bodyText(live);
  return savedText !== null && liveText !== null
    && savedText.length < liveText.length && liveText.startsWith(savedText);
}

export class HistoryViewHandoff<T extends HistoryMessageSource> {
  private readonly pending = new Set<string>();
  private readonly tail = new Set<string>();
  private ready = false;

  constructor(private readonly streaming: (row: T) => boolean) {}

  reconcile(snapshot: HistoryViewSnapshot<T>, raw: readonly T[]) {
    if (this.ready && !snapshot.ready) { this.pending.clear(); this.tail.clear(); }
    this.ready = snapshot.ready;
    const available = historyViewLeaves(historyLoadedItems(snapshot)).flatMap((item) => item.type === 'messages' ? item.messages : []);
    for (const detail of snapshot.details.values()) {
      for (const message of detail.messages) available.push(message);
    }
    const history = new Map(available.map(row => [row.clientId, row]));
    const receivedAfterRead = (row: T) => historyCacheReceiptFollows(row.cacheReceipt, snapshot.readReceipt, snapshot.stale);
    const cleared = snapshot.ready && !snapshot.stale && !snapshot.hasMore && snapshot.items.length === 0;
    const supersededByEmptyRead = (row: T) => cleared
      && isHistoryCacheReceipt(row.cacheReceipt) && isHistoryCacheReceipt(snapshot.readReceipt)
      && !receivedAfterRead(row);
    const current = new Set(raw.map(row => row.clientId));
    for (const id of this.pending) if (!current.has(id)) this.pending.delete(id);
    for (const row of raw) {
      if (row.role !== 'assistant') continue;
      if (supersededByEmptyRead(row)) this.pending.delete(row.clientId);
      else if (this.streaming(row)) this.pending.add(row.clientId);
      else {
        const saved = history.get(row.clientId);
        if (saved && !this.streaming(saved) && !savedBodyIsPrefixOf(saved.content, row.content)) {
          this.pending.delete(row.clientId);
        }
      }
    }
    const pending = new Set(this.pending);
    if (!snapshot.ready) return { messages: raw, pending, tail: EMPTY };
    for (const row of raw) if (pending.has(row.clientId)) {
      const known = history.get(row.clientId);
      history.set(row.clientId, known ? liveContentWithHistoryOrder(row, known) : row);
    }
    const rawById = new Map(raw.map(row => [row.clientId, row]));
    for (const id of this.tail) {
      const row = rawById.get(id);
      if (!row || supersededByEmptyRead(row)
        || (history.has(id) && !receivedAfterRead(row) && !resolvesSavedInteraction(row, history.get(id)))) {
        this.tail.delete(id);
      }
    }
    const endMs = snapshot.stale ? historyViewEndMs(snapshot) : 0;
    for (const row of raw) {
      if (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'ask_user' && row.role !== 'plan_review') continue;
      const known = history.get(row.clientId);
      if (known) {
        if (receivedAfterRead(row) || resolvesSavedInteraction(row, known)) {
          this.tail.add(row.clientId);
          history.set(row.clientId, liveContentWithHistoryOrder(row, known));
        }
        continue;
      }
      if (receivedAfterRead(row) || (!isHistoryCacheReceipt(row.cacheReceipt)
        && snapshot.stale && Date.parse(row.createdAt) > endMs)) this.tail.add(row.clientId);
      if (this.tail.has(row.clientId)) history.set(row.clientId, row);
    }
    const tail = this.tail.size ? new Set(this.tail) : EMPTY;
    const messages = [...history.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.rowid ?? 0) - (b.rowid ?? 0));
    return { messages, pending, tail };
  }
}
