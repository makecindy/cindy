import { historyDetailRevision, historyViewLeaves, historyWorkSummaries, type HistoryFileArtifact, type HistoryMessageSource, type HistoryWorkSummary, type DeferredHistoryWork } from './historyView.js';
import type { HistoryViewController, HistoryViewSnapshot } from './historyViewController.js';
import { latestWorkFoldImages } from './toolProcessMedia.js';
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

export function precedingAssistantAnchors<T extends Pick<HistoryMessageSource, 'clientId' | 'role'>>(
  liveMessages: readonly T[],
  historyIds: ReadonlySet<string>,
  precedingAssistantIds: (message: T) => readonly string[] | undefined,
  isLiveAssistant: (id: string) => boolean,
): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const user of liveMessages) {
    if (user.role !== 'user' || !historyIds.has(user.clientId)) continue;
    const preceding = precedingAssistantIds(user);
    if (!preceding) continue;
    let anchor = user.clientId;
    for (let i = preceding.length - 1; i >= 0; i -= 1) {
      const id = preceding[i];
      if (id === undefined) continue;
      if (historyIds.has(id)) anchor = id;
      else if (isLiveAssistant(id) && !anchors.has(id)) anchors.set(id, anchor);
    }
  }
  return anchors;
}

export function orderPendingHandoffLiveMessages<T extends Pick<HistoryMessageSource, 'clientId' | 'role'>>(
  liveMessages: readonly T[],
  pendingHandoff: ReadonlySet<string> | undefined,
  live: ReadonlyMap<string, T>,
  seen: ReadonlySet<string>,
): T[] {
  const isPendingHandoff = (row: T) => row.role === 'assistant' && pendingHandoff?.has(row.clientId) === true;
  const pendingTail = [...(pendingHandoff ?? [])].flatMap((id) => {
    const row = live.get(id);
    return row?.role === 'assistant' && !seen.has(id) ? [row] : [];
  });
  let pendingIndex = 0;
  return liveMessages.map((source) =>
    isPendingHandoff(source) && !seen.has(source.clientId)
      ? pendingTail[pendingIndex++] : source);
}

export function renderHistoryView<T extends HistoryMessageSource, TItem>(options: {
  view: HistoryViewController<T>;
  snapshot: HistoryViewSnapshot<T>;
  liveMessages: readonly T[];
  build(
    messages: readonly T[],
    streaming: boolean,
    artifacts: readonly HistoryFileArtifact[],
    partialWorkBySourceId: ReadonlyMap<string, HistoryWorkSummary>,
  ): TItem[];
  streaming: boolean;
  isLive?(message: T): boolean;
  pendingHandoff?: ReadonlySet<string>;
  onOrderedOverlayTail?(row: T): void;
  precedingAssistantIds?(message: T): readonly string[] | undefined;
  staleTail?: ReadonlySet<string>;
  isLocalUser?(message: T): boolean;
  isLocalMessage?(message: T): boolean;
  placeBeforeLaterWork?(message: T): boolean;
  structure: {
    placeholder(summary: HistoryWorkSummary): T;
    children(item: TItem): readonly TItem[] | undefined;
    sourceIds(item: TItem): readonly string[];
    rebuild(item: TItem, children: TItem[], deferred?: DeferredHistoryWork): TItem;
  };
}): TItem[] {
  const { view, snapshot, structure } = options;
  const hasAuthoritativeLines = (summary: HistoryWorkSummary): boolean =>
    summary.isStreaming ? summary.lines !== undefined : (summary.lines?.length ?? 0) > 0;
  const readsPreview = (summary: HistoryWorkSummary, current: HistoryViewSnapshot<T>) => {
    const preview = summary.preview;
    if (!preview || current.expanded.has(summary.key)) return false;
    if (current.expanded.has(preview.key)) return true;
    const cached = current.details.get(preview.key);
    return (summary.isStreaming || summary.hasRunningTools === true) && !hasAuthoritativeLines(summary)
      && cached?.complete === true && cached.revision === historyDetailRevision(preview);
  };
  const rows: T[] = [];
  const seen = new Set<string>();
  const placeholders = new Set<string>();
  const references = new Map<string, HistoryWorkSummary>();
  const partialWorkBySourceId = new Map<string, HistoryWorkSummary>();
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
    const preview = !(full?.complete && full.revision === historyDetailRevision(summary))
      && readsPreview(summary, snapshot);
    const range = preview ? summary.preview! : summary;
    const state = snapshot.details.get(range.key);
    const cached = state?.messages ?? [];
    const matchesReference = (row: T, id: string) => row.id === id
      || (id.startsWith('history-live:') && row.clientId === id.slice('history-live:'.length));
    const first = cached.findIndex((row) => matchesReference(row, range.firstMessageId));
    const last = cached.findIndex((row) => matchesReference(row, range.lastMessageId));
    const slidingPreview = preview && last < 0 && cached.length > 0;
    const body = (slidingPreview ? cached : first < 0 ? [] : cached.slice(first, last < first ? undefined : last + 1))
      .filter((row) => !sourceIds.has(row.clientId));
    const placeholder = structure.placeholder(summary);
    if (!body.some((row) => row.clientId === placeholder.clientId)) {
      rows.push(placeholder);
      placeholders.add(placeholder.clientId);
    }
    references.set(placeholder.clientId, summary);
    const partial = !summary.isStreaming && last < first
      && !(state?.complete && state.revision === historyDetailRevision(range));
    for (const row of body) {
      rows.push(row);
      references.set(row.clientId, summary);
      if (partial) partialWorkBySourceId.set(row.clientId, summary);
      seen.add(row.clientId);
    }
    endMs = Math.max(endMs, summary.endedAtMs);
  }
  const beforeAnchor = options.precedingAssistantIds
    ? precedingAssistantAnchors(
      options.liveMessages,
      seen,
      options.precedingAssistantIds,
      (id) => live.get(id)?.role === 'assistant',
    )
    : new Map<string, string>();
  const orderedLiveMessages = orderPendingHandoffLiveMessages(
    options.liveMessages,
    options.pendingHandoff,
    live,
    seen,
  );
  for (const row of orderedLiveMessages) {
    if (!isLive(row) || seen.has(row.clientId)) continue;
    const createdAt = Date.parse(row.createdAt);
    const anchor = beforeAnchor.get(row.clientId);
    if (anchor !== undefined) {
      rows.splice(rows.findIndex(known => known.clientId === anchor), 0, row);
    } else if (isStaleTail(row) && !isPendingHandoff(row) && createdAt < endMs) {
      const before = rows.findIndex((known) => Date.parse(known.createdAt) > createdAt);
      rows.splice(before < 0 ? rows.length : before, 0, row);
    } else if (isStaleTail(row) || createdAt >= endMs || isPendingHandoff(row)) rows.push(row);
  }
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
  if (options.placeBeforeLaterWork && placeholders.size > 0) {
    for (const row of orderedLiveMessages) {
      if (!isLocal(row) || !options.placeBeforeLaterWork(row)) continue;
      const current = rows.findIndex(item => item.clientId === row.clientId);
      const time = Date.parse(row.createdAt);
      const beforeWork = rows.findIndex((item, index) => {
        if (index >= current || !placeholders.has(item.clientId)) return false;
        const summary = references.get(item.clientId);
        return summary && !snapshot.expanded.has(summary.key) && time < summary.endedAtMs;
      });
      if (beforeWork >= 0) {
        const [moved] = rows.splice(current, 1);
        rows.splice(beforeWork, 0, moved);
      }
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
    const summarizedIds = new Set<string>();
    for (const child of children) {
      if (structure.children(child)) { next.push(bind(child)); continue; }
      const ids = structure.sourceIds(child);
      for (const id of ids) {
        const summary = references.get(id);
        if (summary && !summary.parentToolUseId) { refs.set(summary.key, summary); summarizedIds.add(id); }
      }
      if (!ids.some((id) => placeholders.has(id))) next.push(child);
    }
    if (!refs.size) return structure.rebuild(item, next);
    const summaries = [...refs.values()];
    const expanded = summaries.some((summary) => snapshot.expanded.has(summary.key));
    const states = summaries.map((summary) => snapshot.details.get(
      readsPreview(summary, snapshot) ? summary.preview!.key : summary.key));
    const lines = [...summaries].reverse().find((summary) => hasAuthoritativeLines(summary))?.lines;
    const hasRunningTools = summaries.some((summary) => summary.hasRunningTools === true);
    const livePreview = !lines
      && summaries.some((summary) => (summary.isStreaming || summary.hasRunningTools === true) && summary.preview);
    const images = latestWorkFoldImages(summaries.flatMap((summary) => summary.images ?? []));
    const setVisible = (full: boolean, preview: boolean) => view.retainExpanded(summaries.flatMap((summary) =>
      full ? [summary.key]
        : preview && livePreview && (summary.isStreaming || summary.hasRunningTools === true) && summary.preview
          ? [summary.preview.key]
          : []));
    return structure.rebuild(item, next, {
      owner: view, key: summaries.map((summary) => summary.key).join('|'), expanded,
      revision: summaries.map(historyDetailRevision).join('|'),
      timelineBoundaries: summaries,
      previewComplete: summaries.every((summary) => summary.preview?.firstMessageId === summary.firstMessageId),
      ...(lines ? { lines } : {}),
      ...(images.length ? { images, imageCallIds: summarizedIds } : {}),
      ...(hasRunningTools ? { hasRunningTools: true } : {}),
      livePreview,
      awaitingDetails: states.some((state) => !state?.complete && !state?.messages.length),
      loading: states.some((state) => state?.loading), failed: states.some((state) => !!state?.error),
      setVisible,
      toggle: () => { for (const summary of summaries) view.setExpanded(summary.key, !expanded); },
      retry: () => { for (const summary of summaries) void view.loadDetails(
        readsPreview(summary, view.getSnapshot()) ? summary.preview! : summary); },
    });
  };
  return options.build(rows, options.streaming, historyArtifactsFor(snapshot), partialWorkBySourceId).map(bind);
}
