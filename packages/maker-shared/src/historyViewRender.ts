import { historyViewLeaves, historyWorkSummaries, type HistoryFileArtifact, type HistoryMessageSource, type HistoryWorkSummary, type DeferredHistoryWork } from './historyView.js';
import type { HistoryViewController, HistoryViewSnapshot } from './historyViewController.js';
import { liveContentWithHistoryOrder } from './historyViewHandoff.js';

const historyArtifactsByItems = new WeakMap<object, readonly HistoryFileArtifact[]>();

function historyArtifactsFor<T extends HistoryMessageSource>(snapshot: HistoryViewSnapshot<T>): readonly HistoryFileArtifact[] {
  const key = snapshot.items;
  let cached = historyArtifactsByItems.get(key);
  if (!cached) {
    cached = historyWorkSummaries(key).flatMap((summary) => summary.artifacts ?? []);
    historyArtifactsByItems.set(key, cached);
  }
  return cached;
}

/** The original renderer owns all grouping. References only substitute unread bodies. */
export function renderHistoryView<T extends HistoryMessageSource, TItem>(options: {
  view: HistoryViewController<T>;
  snapshot: HistoryViewSnapshot<T>;
  liveMessages: readonly T[];
  build(messages: readonly T[], streaming: boolean, artifacts?: readonly HistoryFileArtifact[]): TItem[];
  streaming: boolean;
  isLive?(message: T): boolean;
  /** Already displayed assistant identities in observation order, awaiting history. */
  pendingHandoff?: ReadonlySet<string>;
  /** A message overlay at the end of the actual source order, before UI grouping. */
  onOrderedOverlayTail?(row: T): void;
  /** Local send-time evidence for assistant rows still missing from history. */
  precedingAssistantIds?(message: T): readonly string[] | undefined;
  /** Durable rows newer than a stale snapshot (`HistoryViewHandoff` tail), awaiting history. */
  staleTail?: ReadonlySet<string>;
  isLocalUser?(message: T): boolean;
  /** Ephemeral UI rows that never enter persisted history; retain their local position. */
  isLocalMessage?(message: T): boolean;
  structure: {
    placeholder(summary: HistoryWorkSummary): T;
    children(item: TItem): readonly TItem[] | undefined;
    sourceIds(item: TItem): readonly string[];
    rebuild(item: TItem, children: TItem[], deferred?: DeferredHistoryWork): TItem;
  };
}): TItem[] {
  const { view, snapshot, structure } = options;
  // An expanded full range owns the display. A running range read can split into
  // a group that requests the folded preview; if that request switched this range
  // to the preview, the split group would vanish, release it and reappear (React #185).
  const readsPreview = (summary: HistoryWorkSummary, current: HistoryViewSnapshot<T>) => {
    const preview = summary.preview;
    if (!preview || current.expanded.has(summary.key)) return false;
    if (current.expanded.has(preview.key)) return true;
    // A card can replace the last activity in a group and release its preview
    // hold. Keep the finished read visible so the placeholder cannot remount
    // the group and start the same cycle again. New revisions still need a hold.
    const cached = current.details.get(preview.key);
    return summary.isStreaming && !summary.lines && cached?.complete === true
      && cached.revision === preview.revision;
  };
  const rows: T[] = [];
  const seen = new Set<string>();
  const placeholders = new Set<string>();
  const references = new Map<string, HistoryWorkSummary>();
  const isPendingHandoff = (row: T) => row.role === 'assistant' && options.pendingHandoff?.has(row.clientId) === true;
  const isEphemeral = (row: T) => options.isLocalMessage?.(row) === true;
  const isLocal = (row: T) => (row.role === 'user' && options.isLocalUser?.(row) === true)
    || isEphemeral(row);
  const isStaleTail = (row: T) => options.staleTail?.has(row.clientId) === true && !isLocal(row);
  const isLive = (row: T) => options.isLive?.(row) || isPendingHandoff(row) || isStaleTail(row);
  const live = new Map(options.liveMessages.filter(isLive).map((row) => [row.clientId, row]));
  const leaves = historyViewLeaves(snapshot.items);
  const sourceIds = new Set(leaves.flatMap((item) => item.type === 'messages' ? item.messages.map((row) => row.clientId) : []));
  let endMs = 0;
  for (const item of leaves) {
    if (item.type === 'messages') {
      for (const row of item.messages) {
        const current = live.get(row.clientId);
        rows.push(current ? liveContentWithHistoryOrder(current, row) : row);
        seen.add(row.clientId);
        endMs = Math.max(endMs, Date.parse(row.createdAt));
      }
      if (item.deferred) {
        references.set(item.deferred.anchorClientId ?? item.key, item.deferred);
        const summary = item.deferred;
        const cached = snapshot.details.get(summary.key)?.messages ?? [];
        const matches = (row: T, id: string) => row.id === id
          || (id.startsWith('history-live:') && row.clientId === id.slice('history-live:'.length));
        const first = cached.findIndex((row) => matches(row, summary.firstMessageId));
        const last = cached.findIndex((row) => matches(row, summary.lastMessageId));
        const body = first < 0 ? [] : cached.slice(first, last < first ? undefined : last + 1);
        for (const row of body) {
          if (!sourceIds.has(row.clientId) && !seen.has(row.clientId)) {
            rows.push(row); seen.add(row.clientId);
          }
        }
      }
      continue;
    }
    const summary = item.summary;
    const full = snapshot.details.get(summary.key);
    const preview = !(full?.complete && full.revision === summary.revision)
      && readsPreview(summary, snapshot);
    const range = preview ? summary.preview! : summary;
    const state = snapshot.details.get(range.key);
    const cached = state?.messages ?? [];
    const matchesReference = (row: T, id: string) => row.id === id
      || (id.startsWith('history-live:') && row.clientId === id.slice('history-live:'.length));
    const first = cached.findIndex((row) => matchesReference(row, range.firstMessageId));
    const last = cached.findIndex((row) => matchesReference(row, range.lastMessageId));
    // A running preview is a sliding tail: new activities move both endpoints
    // past the cached window. Until that tail is read, keep showing the previous
    // window — a partial slice would collapse the live list for one read and
    // shift a bottom-pinned stream up and down.
    const slidingPreview = preview && last < 0 && cached.length > 0;
    // A visible result can split a previously cached range. Retain only this
    // reference's prefix while its replacement pages are being fetched.
    const body = (slidingPreview ? cached : first < 0 ? [] : cached.slice(first, last < first ? undefined : last + 1))
      .filter((row) => !sourceIds.has(row.clientId));
    const placeholder = structure.placeholder(summary);
    if (!body.some((row) => row.clientId === placeholder.clientId)) {
      rows.push(placeholder);
      placeholders.add(placeholder.clientId);
    }
    references.set(placeholder.clientId, summary);
    for (const row of body) {
      rows.push(row);
      references.set(row.clientId, summary);
      seen.add(row.clientId);
    }
    endMs = Math.max(endMs, summary.endedAtMs);
  }
  // Durable pushes can change a pending row's provisional timestamp before the
  // history page includes it. Preserve the handoff's observation order for those
  // rows, without moving other live rows or changing authoritative history order.
  const pendingTail = [...(options.pendingHandoff ?? [])].flatMap((id) => {
    const row = live.get(id);
    return row?.role === 'assistant' && !seen.has(id) ? [row] : [];
  });
  let pendingIndex = 0;
  const beforeAnchor = new Map<string, string>();
  if (options.precedingAssistantIds) {
    for (const user of options.liveMessages) {
      if (user.role !== 'user' || !seen.has(user.clientId)) continue;
      const preceding = options.precedingAssistantIds(user);
      if (!preceding) continue;
      let anchor = user.clientId;
      for (let i = preceding.length - 1; i >= 0; i--) {
        const id = preceding[i];
        if (seen.has(id)) anchor = id;
        else if (live.get(id)?.role === 'assistant' && !beforeAnchor.has(id)) beforeAnchor.set(id, anchor);
      }
    }
  }
  const orderedLiveMessages = options.liveMessages.map((source) =>
    isPendingHandoff(source) && !seen.has(source.clientId)
      ? pendingTail[pendingIndex++] : source);
  for (const row of orderedLiveMessages) {
    if (!isLive(row) || seen.has(row.clientId)) continue;
    const createdAt = Date.parse(row.createdAt);
    const anchor = beforeAnchor.get(row.clientId);
    if (anchor !== undefined) {
      rows.splice(rows.findIndex(known => known.clientId === anchor), 0, row);
    } else if (isStaleTail(row) && !isPendingHandoff(row) && createdAt < endMs) {
      // The receipt already proves this body arrived after the page read. A
      // delayed/persisted timestamp cannot veto that proof. Insert missing durable
      // rows in time order without reordering the authoritative page itself.
      const before = rows.findIndex((known) => Date.parse(known.createdAt) > createdAt);
      rows.splice(before < 0 ? rows.length : before, 0, row);
    } else if (isStaleTail(row) || createdAt >= endMs || isPendingHandoff(row)) rows.push(row);
  }
  // Local pending/blocked user bubbles and ephemeral UI rows belong to the
  // current UI store, not persisted history. Anchor them to the reordered slots,
  // without trusting device clocks or changing their order relative to each other.
  const renderedIds = new Set(rows.map((row) => row.clientId));
  let beforeClientId: string | undefined;
  for (let index = orderedLiveMessages.length - 1; index >= 0; index--) {
    const row = orderedLiveMessages[index];
    if (renderedIds.has(row.clientId)) {
      beforeClientId = row.clientId;
    } else if (isLocal(row)) {
      const before = beforeClientId === undefined ? -1 : rows.findIndex((item) => item.clientId === beforeClientId);
      rows.splice(before < 0 ? rows.length : before, 0, row);
      renderedIds.add(row.clientId);
      beforeClientId = row.clientId;
    }
  }
  if (options.onOrderedOverlayTail) {
    let index = rows.length - 1;
    while (index >= 0 && isEphemeral(rows[index])) index--;
    const tail = rows[index];
    if (tail && !seen.has(tail.clientId) && !placeholders.has(tail.clientId)) {
      options.onOrderedOverlayTail(tail);
    }
  }
  const bind = (item: TItem): TItem => {
    const children = structure.children(item);
    if (!children) return item;
    const refs = new Map<string, HistoryWorkSummary>();
    for (const id of structure.sourceIds(item)) {
      const summary = references.get(id);
      if (summary) refs.set(summary.key, summary);
    }
    const next: TItem[] = [];
    for (const child of children) {
      if (structure.children(child)) { next.push(bind(child)); continue; }
      const ids = structure.sourceIds(child);
      for (const id of ids) {
        const summary = references.get(id);
        // A platform that only shows a subagent summary has no child-detail
        // surface. Its enclosing work group must not fetch those hidden bodies.
        if (summary && !summary.parentToolUseId) refs.set(summary.key, summary);
      }
      if (!ids.some((id) => placeholders.has(id))) next.push(child);
    }
    if (!refs.size) return structure.rebuild(item, next);
    const summaries = [...refs.values()];
    const expanded = summaries.some((summary) => snapshot.expanded.has(summary.key));
    const states = summaries.map((summary) => snapshot.details.get(
      readsPreview(summary, snapshot) ? summary.preview!.key : summary.key));
    const lines = [...summaries].reverse().find((summary) => summary.lines)?.lines;
    // A read preview can end in prose that seals this group in the regrouped render.
    // Deciding from that render would collapse and reopen the preview without end.
    const livePreview = !lines && summaries.some((summary) => summary.isStreaming && summary.preview);
    const setVisible = (full: boolean, preview: boolean) => view.retainExpanded(summaries.flatMap((summary) =>
      full ? [summary.key]
        : preview && livePreview && summary.isStreaming && summary.preview ? [summary.preview.key] : []));
    return structure.rebuild(item, next, {
      owner: view, key: summaries.map((summary) => summary.key).join('|'), expanded,
      revision: summaries.map((summary) => summary.revision).join('|'),
      previewComplete: summaries.every((summary) => summary.preview?.firstMessageId === summary.firstMessageId),
      ...(lines ? { lines } : {}),
      livePreview,
      awaitingDetails: states.some((state) => !state?.complete && !state?.messages.length),
      loading: states.some((state) => state?.loading), failed: states.some((state) => !!state?.error),
      setVisible,
      toggle: () => { for (const summary of summaries) view.setExpanded(summary.key, !expanded); },
      retry: () => { for (const summary of summaries) void view.loadDetails(
        readsPreview(summary, view.getSnapshot()) ? summary.preview! : summary); },
    });
  };
  return options.build(rows, options.streaming, historyArtifactsFor(snapshot)).map(bind);
}
