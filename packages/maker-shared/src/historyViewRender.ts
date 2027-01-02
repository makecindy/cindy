import { historyDetailRevision, historyViewLeaves, historyWorkSummaries, type HistoryFileArtifact, type HistoryMessageSource, type HistoryWorkSummary, type DeferredHistoryWork } from './historyView.js';
import type { HistoryViewController, HistoryViewSnapshot } from './historyViewController.js';
import { latestWorkFoldImages } from './toolProcessMedia.js';
import { liveContentWithHistoryOrder } from './historyViewHandoff.js';

const historyArtifactsByItems = new WeakMap<object, readonly HistoryFileArtifact[]>();

function queueBefore<T>(pending: Map<string | undefined, T[]>, anchor: string | undefined, row: T): void {
  const batch = pending.get(anchor);
  if (batch) batch.push(row);
  else pending.set(anchor, [row]);
}

function insertQueuedMessages<T extends HistoryMessageSource>(rows: T[], pending: Map<string | undefined, T[]>): T[] {
  if (pending.size === 1) {
    const [anchor, batch] = pending.entries().next().value!;
    if (batch.length === 1) {
      const index = anchor === undefined ? rows.length : rows.findIndex(item => item.clientId === anchor);
      rows.splice(index, 0, batch[0]);
      pending.clear();
      return rows;
    }
  }
  for (const row of pending.get(undefined) ?? []) rows.push(row);
  pending.delete(undefined);
  if (!pending.size) return rows;
  const merged: T[] = [];
  rows.reverse();
  while (rows.length) {
    const id = rows[rows.length - 1].clientId;
    const batch = pending.get(id);
    if (!batch) {
      merged.push(rows.pop()!);
      continue;
    }
    pending.delete(id);
    for (let i = batch.length - 1; i >= 0; i--) rows.push(batch[i]);
  }
  return merged;
}

type Arrival<T> = { row: T; time: number; anchor?: string; chronological: boolean };

function mergeInterleavedMessages<T extends HistoryMessageSource>(rows: T[], arrivals: Arrival<T>[]): T[] {
  const anchors = new Map<string | undefined, { count: number; next: number; target: number }>();
  for (const { anchor, chronological } of arrivals) {
    if (chronological) continue;
    const position = anchors.get(anchor);
    if (position) position.count++;
    else anchors.set(anchor, { count: 1, next: -1, target: -1 });
  }
  const slots: (T | undefined)[] = [];
  function reserve(row?: T) {
    const position = anchors.get(row?.clientId);
    if (position && position.next < 0) {
      position.next = slots.length;
      position.target = slots.length + position.count;
      slots.length = position.target;
    }
    slots.push(row);
  }
  for (const row of rows) reserve(row);
  reserve();

  const base = 2 ** Math.ceil(Math.log2(slots.length));
  const latest = new Float64Array(base * 2).fill(-Infinity);
  const validTime = (time: number) => Number.isNaN(time) ? -Infinity : time;
  slots.forEach((row, index) => {
    if (row) latest[base + index] = validTime(Date.parse(row.createdAt));
  });
  latest[base + slots.length - 1] = Infinity;
  for (let i = base - 1; i > 0; i--) latest[i] = Math.max(latest[i * 2], latest[i * 2 + 1]);
  function firstLater(time: number) {
    let i = 1;
    while (i < base) i = latest[i * 2] > time ? i * 2 : i * 2 + 1;
    return i - base;
  }

  const before = new Map<number, Arrival<T>[]>();
  for (const arrival of arrivals) {
    if (arrival.chronological) {
      const index = firstLater(arrival.time);
      const batch = before.get(index);
      if (batch) batch.push(arrival);
      else before.set(index, [arrival]);
    } else {
      const position = anchors.get(arrival.anchor)!;
      const index = position.next++;
      slots[index] = arrival.row;
      let max = validTime(arrival.time);
      const prior = before.get(position.target);
      if (prior) {
        before.delete(position.target);
        before.set(index, prior);
        for (const item of prior) max = Math.max(max, item.time);
      }
      for (let i = index + base; i && latest[i] < max; i = Math.floor(i / 2)) latest[i] = max;
    }
  }

  const merged: T[] = [];
  for (let index = 0; index < slots.length; index++) {
    const batch = before.get(index);
    if (batch) for (const item of batch.sort((a, b) => a.time - b.time)) merged.push(item.row);
    const row = slots[index];
    if (row) merged.push(row);
  }
  return merged;
}

function mergeEarlierMessages<T extends HistoryMessageSource>(rows: T[], earlier: { row: T; time: number }[]): T[] {
  if (earlier.length === 1) {
    const { row, time } = earlier[0];
    const before = rows.findIndex(known => Date.parse(known.createdAt) > time);
    rows.splice(before < 0 ? rows.length : before, 0, row);
    return rows;
  }
  earlier.sort((a, b) => a.time - b.time);
  const merged: T[] = [];
  let next = 0;
  for (const known of rows) {
    if (next < earlier.length) {
      const time = Date.parse(known.createdAt);
      while (next < earlier.length && earlier[next].time < time) merged.push(earlier[next++].row);
    }
    merged.push(known);
  }
  while (next < earlier.length) merged.push(earlier[next++].row);
  return merged;
}

function historyArtifactsFor<T extends HistoryMessageSource>(snapshot: HistoryViewSnapshot<T>): readonly HistoryFileArtifact[] {
  const key = snapshot.items;
  let cached = historyArtifactsByItems.get(key);
  if (!cached) {
    cached = historyWorkSummaries(key).flatMap((summary) => summary.artifacts ?? []);
    historyArtifactsByItems.set(key, cached);
  }
  return cached;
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
  preserveWorkDetailAnchor?(message: T): boolean;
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
  let rows: T[] = [];
  const seen = new Set<string>();
  const placeholders = new Set<string>();
  const references = new Map<string, HistoryWorkSummary>();
  const partialWorkBySourceId = new Map<string, HistoryWorkSummary>();
  const isPendingHandoff = (row: T) => row.role === 'assistant' && options.pendingHandoff?.has(row.clientId) === true;
  const isEphemeral = (row: T) => options.isLocalMessage?.(row) === true;
  const isLocalUserRow = (row: T) => row.role === 'user' && options.isLocalUser?.(row) === true;
  const isLocal = (row: T) => isLocalUserRow(row) || isEphemeral(row);
  const isStaleTail = (row: T) => options.staleTail?.has(row.clientId) === true && !isLocal(row);
  const isLive = (row: T) => options.isLive?.(row) || isPendingHandoff(row) || isStaleTail(row);
  const live = new Map<string, T>();
  for (const row of options.liveMessages) if (isLive(row)) live.set(row.clientId, row);
  const leaves = historyViewLeaves(snapshot.items);
  const sourceIds = new Set<string>();
  if (snapshot.details.size || options.placeBeforeLaterWork) {
    for (const item of leaves) {
      if (item.type === 'messages') for (const row of item.messages) sourceIds.add(row.clientId);
    }
  }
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
  const pendingTail: T[] = [];
  if (options.pendingHandoff) {
    for (const id of options.pendingHandoff) {
      const row = live.get(id);
      if (row?.role === 'assistant' && !seen.has(id)) pendingTail.push(row);
    }
  }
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
  let orderedLiveMessages = options.liveMessages;
  if (pendingTail.length) {
    const remaining = new Set(pendingTail.map(row => row.clientId));
    const ordered: T[] = [];
    let pendingIndex = 0;
    for (const row of options.liveMessages) {
      if (!isPendingHandoff(row) || seen.has(row.clientId)) ordered.push(row);
      else if (remaining.delete(row.clientId)) ordered.push(pendingTail[pendingIndex++]);
    }
    orderedLiveMessages = ordered;
  }
  const arrivals: Arrival<T>[] = [];
  let chronological = 0;
  let deferredTail = false;
  for (const row of orderedLiveMessages) {
    if (!isLive(row) || seen.has(row.clientId)) continue;
    const time = Date.parse(row.createdAt);
    const anchor = beforeAnchor.get(row.clientId);
    if (anchor === undefined) {
      if (time >= endMs) {
        if (!deferredTail) {
          rows.push(row);
          continue;
        }
      } else if (!isPendingHandoff(row)) {
        if (!isStaleTail(row)) continue;
        if (time < endMs) {
          arrivals.push({ row, time, chronological: true });
          chronological++;
          continue;
        }
      }
      deferredTail = true;
    }
    arrivals.push({ row, time, anchor, chronological: false });
  }
  const queued = new Map<string | undefined, T[]>();
  if (chronological && chronological === arrivals.length) rows = mergeEarlierMessages(rows, arrivals);
  else if (chronological) rows = mergeInterleavedMessages(rows, arrivals);
  else if (arrivals.length) {
    for (const { row, anchor } of arrivals) queueBefore(queued, anchor, row);
    rows = insertQueuedMessages(rows, queued);
  }
  const renderedIds = new Set<string>();
  const localMessages = options.isLocalUser || options.isLocalMessage ? orderedLiveMessages : [];
  if (localMessages.length) for (const row of rows) renderedIds.add(row.clientId);
  const isEphemeralCard = (row: T) => isEphemeral(row) && !isFoldableWorkRole(row.role);
  let beforeClientId: string | undefined;
  let beforeNonCardClientId: string | undefined;
  const anchoredBefore = new Map<string, string>();
  const laterLiveRowsByLocal = new Map<string, T[]>();
  const trailingNonLocal: T[] = [];
  for (let index = localMessages.length - 1; index >= 0; index--) {
    const row = localMessages[index];
    if (renderedIds.has(row.clientId)) {
      beforeClientId = row.clientId;
      beforeNonCardClientId = row.clientId;
      trailingNonLocal.length = 0;
    } else if (isLocal(row)) {
      queueBefore(queued, beforeClientId, row);
      renderedIds.add(row.clientId);
      if (beforeNonCardClientId !== undefined) anchoredBefore.set(row.clientId, beforeNonCardClientId);
      if (isLocalUserRow(row)) {
        trailingNonLocal.length = 0;
      } else if (trailingNonLocal.length > 0) {
        laterLiveRowsByLocal.set(row.clientId, [...trailingNonLocal]);
      }
      if (!isEphemeralCard(row)) {
        beforeNonCardClientId = row.clientId;
      }
      beforeClientId = row.clientId;
    } else if (row.role === 'user') {
      trailingNonLocal.length = 0;
    } else {
      trailingNonLocal.push(row);
    }
  }
  if (queued.size) rows = insertQueuedMessages(rows, queued);
  if (localMessages.length && options.placeBeforeLaterWork && references.size > 0) {
    let precedingNonWorkClientId: string | undefined;
    let precedingLocalUserClientId: string | undefined;
    for (const row of orderedLiveMessages) {
      if (renderedIds.has(row.clientId) && !isLocal(row) && !references.has(row.clientId)) {
        precedingNonWorkClientId = row.clientId;
      }
      if (renderedIds.has(row.clientId) && isLocalUserRow(row)) {
        precedingLocalUserClientId = row.clientId;
      }
      if (!isLocal(row) || !options.placeBeforeLaterWork(row)) continue;
      const current = rows.findIndex(item => item.clientId === row.clientId);
      if (current < 0) continue;
      const preserveInline = options.preserveWorkDetailAnchor?.(row) === true;
      const anchoredId = anchoredBefore.get(row.clientId);
      if (preserveInline && anchoredId !== undefined && references.has(anchoredId)) continue;
      const time = Date.parse(row.createdAt);
      const laterLiveRows = laterLiveRowsByLocal.get(row.clientId) ?? [];
      const hasLaterWorkRow = laterLiveRows.some((later) => isFoldableWorkRole(later.role));
      const historyMinIndex = findHistoryMinIndex(rows, current, time, sourceIds);
      const overlayMinIndex =
        preserveInline && !hasLaterWorkRow && precedingNonWorkClientId !== undefined
          ? rows.findIndex(item => item.clientId === precedingNonWorkClientId)
          : -1;
      const localUserMinIndex =
        precedingLocalUserClientId !== undefined
          ? rows.findIndex(item => item.clientId === precedingLocalUserClientId)
          : -1;
      const minIndex = Math.max(historyMinIndex, overlayMinIndex, localUserMinIndex);
      const beforeWork = findWorkPlacementIndex({
        rows,
        current,
        minIndex,
        localUserMinIndex,
        time,
        laterLiveRows,
        hasLaterWorkRow,
        preserveInline,
        isLocal,
        isEphemeral,
        sourceIds,
        references,
        placeholders,
        expanded: snapshot.expanded,
      });
      if (beforeWork >= 0 && beforeWork < current) {
        let chainStart = current;
        while (chainStart > beforeWork && isEphemeralCard(rows[chainStart - 1])) {
          chainStart--;
        }
        if (beforeWork < chainStart) {
          const moved = rows.slice(chainStart, current + 1);
          rows.copyWithin(beforeWork + moved.length, beforeWork, chainStart);
          for (const [offset, movedRow] of moved.entries()) rows[beforeWork + offset] = movedRow;
        }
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

function isFoldableWorkRole(role: string): boolean {
  return role === 'thinking' || role === 'tool_use' || role === 'tool_result';
}

function summaryMatchesLiveRow<T extends HistoryMessageSource>(
  summary: HistoryWorkSummary,
  row: T,
): boolean {
  if (summary.anchorClientId === row.clientId) return true;
  if (summary.lastMessageId === row.id || summary.lastMessageId === row.clientId) return true;
  if (summary.firstMessageId === row.id || summary.firstMessageId === row.clientId) return true;
  if (summary.liveMessageIds?.includes(row.clientId) === true) return true;
  return summary.lines?.some(
    (line) => line.key === row.clientId || line.key.startsWith(`${row.clientId}:action:`),
  ) === true;
}

function findHistoryMinIndex<T extends HistoryMessageSource>(
  rows: readonly T[],
  current: number,
  time: number,
  sourceIds: ReadonlySet<string>,
): number {
  if (!Number.isFinite(time)) return -1;
  let minIndex = -1;
  for (let index = 0; index < current; index++) {
    const item = rows[index];
    if (!sourceIds.has(item.clientId)) continue;
    const itemTime = Date.parse(item.createdAt);
    if (Number.isFinite(itemTime) && itemTime <= time) {
      minIndex = index;
    }
  }
  return minIndex;
}

function findInlinePlacementInSummary<T extends HistoryMessageSource>({
  rows,
  startIndex,
  current,
  time,
  summary,
  isLocal,
  sourceIds,
  references,
  placeholders,
}: {
  rows: readonly T[];
  startIndex: number;
  current: number;
  time: number;
  summary: HistoryWorkSummary;
  isLocal: (row: T) => boolean;
  sourceIds: ReadonlySet<string>;
  references: ReadonlyMap<string, HistoryWorkSummary>;
  placeholders: ReadonlySet<string>;
}): number {
  let lastDetailIndex = -1;
  let inlineIndex = -1;
  for (let cursor = startIndex; cursor < current; cursor++) {
    const candidate = rows[cursor];
    if (sourceIds.has(candidate.clientId) || references.get(candidate.clientId) !== summary) continue;
    if (placeholders.has(candidate.clientId)) continue;
    lastDetailIndex = cursor;
    if (inlineIndex < 0 && Number.isFinite(time) && Date.parse(candidate.createdAt) > time) {
      inlineIndex = cursor;
    }
  }
  if (lastDetailIndex >= 0) {
    if (inlineIndex >= 0) return inlineIndex;
    let afterDetailIndex = lastDetailIndex + 1;
    while (afterDetailIndex < current && isLocal(rows[afterDetailIndex])) {
      afterDetailIndex++;
    }
    return afterDetailIndex;
  }
  return startIndex;
}

function findWorkPlacementIndex<T extends HistoryMessageSource>({
  rows,
  current,
  minIndex,
  localUserMinIndex,
  time,
  laterLiveRows,
  hasLaterWorkRow,
  preserveInline,
  isLocal,
  isEphemeral,
  sourceIds,
  references,
  placeholders,
  expanded,
}: {
  rows: readonly T[];
  current: number;
  minIndex: number;
  localUserMinIndex: number;
  time: number;
  laterLiveRows: readonly T[];
  hasLaterWorkRow: boolean;
  preserveInline: boolean;
  isLocal: (row: T) => boolean;
  isEphemeral: (row: T) => boolean;
  sourceIds: ReadonlySet<string>;
  references: ReadonlyMap<string, HistoryWorkSummary>;
  placeholders: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
}): number {
  if (!preserveInline) {
    return rows.findIndex((item, index) => {
      if (index <= minIndex || index >= current || sourceIds.has(item.clientId)) return false;
      const summary = references.get(item.clientId);
      return summary !== undefined && !expanded.has(summary.key) && time < summary.endedAtMs;
    });
  }
  if (laterLiveRows.length > 0) {
    const visitedMatches = new Set<string>();
    for (let index = Math.max(0, localUserMinIndex + 1); index < current; index++) {
      const item = rows[index];
      if (sourceIds.has(item.clientId)) continue;
      const summary = references.get(item.clientId);
      if (!summary || visitedMatches.has(summary.key)) continue;
      visitedMatches.add(summary.key);
      if (!laterLiveRows.some((later) => summaryMatchesLiveRow(summary, later))) continue;
      const placed = findInlinePlacementInSummary({
        rows,
        startIndex: index,
        current,
        time,
        summary,
        isLocal,
        sourceIds,
        references,
        placeholders,
      });
      if (placed >= 0) return placed;
    }
  }
  let contiguousWorkSummaryKey: string | undefined;
  for (let index = current - 1; index > minIndex; index--) {
    const item = rows[index];
    if (sourceIds.has(item.clientId)) continue;
    const summary = references.get(item.clientId);
    if (summary) {
      contiguousWorkSummaryKey = summary.key;
      break;
    }
    if (!isEphemeral(item)) break;
  }
  const visitedSummaries = new Set<string>();
  for (let index = minIndex + 1; index < current; index++) {
    const item = rows[index];
    if (sourceIds.has(item.clientId)) continue;
    const summary = references.get(item.clientId);
    if (!summary || visitedSummaries.has(summary.key)) continue;
    visitedSummaries.add(summary.key);
    const timeBeforeEnd = Number.isFinite(time) && time < summary.endedAtMs;
    const matchesContiguousLaterWork = hasLaterWorkRow && summary.key === contiguousWorkSummaryKey;
    if (!timeBeforeEnd && !matchesContiguousLaterWork) continue;
    const placed = findInlinePlacementInSummary({
      rows,
      startIndex: index,
      current,
      time,
      summary,
      isLocal,
      sourceIds,
      references,
      placeholders,
    });
    if (placed >= 0) return placed;
  }
  return -1;
}
