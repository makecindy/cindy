import { HISTORY_GAP_SPLIT_MS } from "./historyGap.js";

interface LegacyContextCard {
  clientId: string;
  systemCardType?: string;
  systemCardData?: Readonly<Record<string, unknown>>;
}

export function collapseLegacyIdleGapCards<T extends object>(
  items: readonly T[],
  readCard: (item: T) => LegacyContextCard | undefined,
): (T & { collapsedClientIds?: readonly string[] })[] {
  const visible: (T & { collapsedClientIds?: readonly string[] })[] = [];
  let previous: LegacyContextCard | undefined;
  let collapsedClientIds: string[] | undefined;
  for (const item of items) {
    const card = readCard(item);
    const current = card?.systemCardType === 'context-rebuild' && card.systemCardData?.reason === 'idle-gap'
      ? card : undefined;
    if (previous && current
      && previous.systemCardData?.handoff === current.systemCardData?.handoff
      && previous.systemCardData?.handoffCoverage === current.systemCardData?.handoffCoverage) {
      collapsedClientIds ??= [];
      collapsedClientIds.push(previous.clientId);
      visible[visible.length - 1] = { ...item, collapsedClientIds };
    } else {
      visible.push(item);
      collapsedClientIds = undefined;
    }
    previous = current;
  }
  return visible;
}

export interface WorkProcessFoldState {
  openTail: number;
  running: boolean;
  activeTurn?: boolean;
}

export interface WorkRunGroupingAdapter<TItem, TChild extends TItem> {
  isUserBoundary(item: TItem): boolean;
  isContinuationBoundary?(item: TItem): boolean;
  isAnswer(item: TItem): boolean;
  canPrependToAnswer?(item: TItem): boolean;
  isSealedAnswer(item: TItem): boolean;
  isCompactBoundary(item: TItem): boolean;
  isActivity(item: TItem): item is TChild;
  isArchivable(item: TItem): item is TChild;
  startTimestamp(item: TItem): number | null;
  endTimestamp(item: TItem): number | null;
  boundaryTimestamp(item: TItem | undefined): number | null;
  userBoundaryEnd(item: TItem, previousEnd: number | null): number | null;
  createGroup(
    run: TChild[],
    next: TItem | undefined,
    streaming: boolean,
    boundary: number | null,
    activeTurn?: boolean,
  ): TItem;
  createCompletedGroup(
    run: TChild[],
    next: TItem | undefined,
    boundary: number | null,
  ): TItem;
  activeStandalone?(item: TItem, afterCompletedBoundary: boolean): TItem;
  createProcessFold?(
    children: TItem[],
    next: TItem | undefined,
    boundary: number | null,
    state: WorkProcessFoldState,
  ): TItem;
  joinsProcessFold?(item: TItem): boolean;
  foldAnswerTail?: boolean;
}

export function groupWorkRuns<TItem, TChild extends TItem>(
  items: readonly TItem[],
  isSessionStreaming: boolean,
  adapter: WorkRunGroupingAdapter<TItem, TChild>,
): TItem[] {
  const out: TItem[] = [];
  const emit = (rows: readonly TItem[]) => {
    for (const row of rows) out.push(row);
  };
  let turn: TItem[] = [];
  let turnStart: number | null = null;
  let previousEnd: number | null = null;
  const flushTurn = (activeTail: boolean, resumed = false) => {
    if (turn.length === 0) return;
    if (activeTail && isSessionStreaming) {
      let completedIndex = -1;
      for (let index = turn.length - 1; index >= 0; index--) {
        if (adapter.isAnswer(turn[index]) && adapter.isSealedAnswer(turn[index])) {
          completedIndex = index;
          break;
        }
      }
      const activeStart =
        completedIndex >= 0
          ? adapter.boundaryTimestamp(turn[completedIndex])
          : turnStart;
      if (completedIndex >= 0) {
        const completed = turn.slice(0, completedIndex + 1);
        emit(groupAnsweredTurn(completed, turnStart, adapter) ?? completed);
      }
      emit(
        groupActivityRuns(
          turn.slice(completedIndex + 1),
          activeStart,
          true,
          adapter,
        ),
      );
      turn = [];
      return;
    }
    emit(
      groupAnsweredTurn(turn, turnStart, adapter, resumed) ??
        groupActivityRuns(turn, turnStart, false, adapter),
    );
    turn = [];
  };
  for (const item of items) {
    const start = adapter.startTimestamp(item);
    if (
      previousEnd !== null &&
      start !== null &&
      start - previousEnd > HISTORY_GAP_SPLIT_MS
    ) {
      flushTurn(false);
      turnStart = null;
    }
    if (adapter.isUserBoundary(item)) {
      flushTurn(false, adapter.isContinuationBoundary?.(item) === true);
      out.push(item);
      previousEnd = adapter.userBoundaryEnd(item, previousEnd);
      turnStart = start;
      continue;
    }
    turn.push(item);
    const end = adapter.endTimestamp(item);
    if (end !== null)
      previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
  }
  flushTurn(true);
  return out;
}

function groupActivityRuns<TItem, TChild extends TItem>(
  items: readonly TItem[],
  turnStart: number | null,
  active: boolean,
  adapter: WorkRunGroupingAdapter<TItem, TChild>,
): TItem[] {
  let lastCompletedBoundary = -1;
  let streamingActivityIndex = -1;
  if (active) {
    for (let index = items.length - 1; index >= 0; index--) {
      if (
        adapter.isAnswer(items[index]) ||
        adapter.isCompactBoundary(items[index])
      ) {
        lastCompletedBoundary = index;
        break;
      }
      if (streamingActivityIndex === -1 && adapter.isActivity(items[index])) {
        streamingActivityIndex = index;
      }
    }
  }
  const out: TItem[] = [];
  const groups = new Set<TItem>();
  let run: TChild[] = [];
  let runLastIndex = -1;
  let previousBoundary = turnStart;
  const flushRun = (next?: TItem) => {
    if (run.length === 0) return;
    const group = adapter.createGroup(
      run,
      next,
      runLastIndex === streamingActivityIndex,
      previousBoundary,
      active,
    );
    groups.add(group);
    out.push(group);
    run = [];
  };
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (adapter.isActivity(item)) {
      run.push(item);
      runLastIndex = index;
    } else {
      flushRun(item);
      out.push(
        active && adapter.activeStandalone
          ? adapter.activeStandalone(item, index > lastCompletedBoundary)
          : item,
      );
      previousBoundary = adapter.boundaryTimestamp(item);
    }
  }
  flushRun();
  return adapter.createProcessFold
    ? foldProcessPhases(out, groups, turnStart, active, adapter)
    : out;
}

function foldProcessPhases<TItem, TChild extends TItem>(
  items: TItem[],
  groups: ReadonlySet<TItem>,
  turnStart: number | null,
  active: boolean,
  adapter: WorkRunGroupingAdapter<TItem, TChild>,
): TItem[] {
  const createFold = adapter.createProcessFold;
  if (!createFold || groups.size === 0) return items;
  const answer = new Set<number>();
  let end = items.length - 1;
  while (end >= 0 && !groups.has(items[end]) && !adapter.isAnswer(items[end])) end--;
  for (; end >= 0 && !groups.has(items[end]) && adapter.isAnswer(items[end]); end--) answer.add(end);
  const folds = (index: number) =>
    groups.has(items[index]) || (!answer.has(index)
      && (adapter.isArchivable(items[index]) || adapter.joinsProcessFold?.(items[index]) === true));
  let lastWork = -1;
  for (let index = items.length - 1; index >= 0 && lastWork < 0; index--) {
    if (folds(index)) lastWork = index;
  }

  const out: TItem[] = [];
  let start = 0;
  const flush = (stop: number) => {
    const children = items.slice(start, stop);
    if (children.length === 0) return;
    let openTail = 0;
    if (answer.size === 0 && stop - 1 === lastWork && groups.has(children[children.length - 1])) {
      openTail = 1;
      while (openTail < children.length && !groups.has(children[children.length - 1 - openTail])) {
        openTail++;
      }
    }
    if (children.length < 2 || openTail >= children.length || !children.some((child) => groups.has(child))) {
      for (const child of children) out.push(child);
      return;
    }
    const boundary = start === 0 ? turnStart : adapter.boundaryTimestamp(items[start - 1]);
    out.push(createFold(children, items[stop], boundary, {
      openTail,
      running: active && stop - 1 === lastWork,
      activeTurn: active,
    }));
  };
  for (let index = 0; index < items.length; index++) {
    if (folds(index)) continue;
    flush(index);
    out.push(items[index]);
    start = index + 1;
  }
  flush(items.length);
  return out;
}

function groupAnsweredTurn<TItem, TChild extends TItem>(
  items: readonly TItem[],
  turnStart: number | null,
  adapter: WorkRunGroupingAdapter<TItem, TChild>,
  resumed = false,
): TItem[] | null {
  const answers = new Set<number>();
  const sealed: number[] = [];
  let lastAnswer = -1;
  for (let index = 0; index < items.length; index++) {
    if (!adapter.isAnswer(items[index])) continue;
    lastAnswer = index;
    if (adapter.isSealedAnswer(items[index])) sealed.push(index);
  }
  if (lastAnswer < 0) return null;

  if (sealed.length > 0) {
    let segmentStart = 0;
    for (const sealedIndex of sealed) {
      let lastActivity = -1;
      for (let index = sealedIndex - 1; index >= segmentStart; index--) {
        if (adapter.isActivity(items[index])) {
          lastActivity = index;
          break;
        }
      }
      let answerStart = sealedIndex;
      while (
        answerStart > lastActivity + 1 &&
        answerStart > segmentStart &&
        adapter.isAnswer(items[answerStart - 1]) &&
        adapter.canPrependToAnswer?.(items[answerStart - 1]) !== false
      ) {
        answerStart--;
      }
      let keep = !resumed && sealedIndex === sealed[sealed.length - 1];
      for (let index = answerStart; index <= sealedIndex && !keep; index++) {
        keep =
          adapter.isAnswer(items[index]) && !adapter.isArchivable(items[index]);
      }
      if (keep) {
        for (let index = answerStart; index <= sealedIndex; index++) {
          if (adapter.isAnswer(items[index])) answers.add(index);
        }
      }
      segmentStart = sealedIndex + 1;
    }
  } else if (!resumed) {
    if (
      items.some(
        (item, index) => index > lastAnswer && adapter.isActivity(item),
      )
    )
      return null;
    let lastActivity = -1;
    for (let index = lastAnswer - 1; index >= 0; index--) {
      if (adapter.isActivity(items[index])) {
        lastActivity = index;
        break;
      }
    }
    let answerStart = lastAnswer;
    if (lastActivity >= 0) {
      while (
        answerStart > lastActivity + 1 &&
        adapter.isAnswer(items[answerStart - 1]) &&
        adapter.canPrependToAnswer?.(items[answerStart - 1]) !== false
      )
        answerStart--;
    }
    for (let index = answerStart; index <= lastAnswer; index++) {
      if (adapter.isAnswer(items[index])) answers.add(index);
    }
  }

  const out: TItem[] = [];
  let run: TChild[] = [];
  let previousBoundary = turnStart;
  let beforeAnswer: {
    index: number;
    run: TChild[];
    next: TItem;
    boundary: number | null;
    answerMs: number | null;
  } | null = null;
  const foldTail = (tail: TChild[]): boolean => {
    const target = beforeAnswer;
    if (target === null || target.answerMs === null || adapter.foldAnswerTail === false) return false;
    for (const child of tail) {
      const startMs = adapter.startTimestamp(child);
      if (startMs === null || startMs > target.answerMs) return false;
    }
    out[target.index] = adapter.createCompletedGroup(
      [...target.run, ...tail],
      target.next,
      target.boundary,
    );
    beforeAnswer = null;
    return true;
  };
  const flushRun = (next?: TItem): TChild[] => {
    const flushed = run;
    run = [];
    if (flushed.length === 0) return flushed;
    if (!foldTail(flushed)) {
      out.push(adapter.createCompletedGroup(flushed, next, previousBoundary));
    }
    return flushed;
  };
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!answers.has(index) && adapter.isArchivable(item)) {
      run.push(item);
      continue;
    }
    const groupIndex = out.length;
    const flushed = flushRun(item);
    const grouped = out.length > groupIndex;
    out.push(item);
    if (!answers.has(index)) {
      beforeAnswer = null;
    } else if (grouped) {
      beforeAnswer = {
        index: groupIndex,
        run: flushed,
        next: item,
        boundary: previousBoundary,
        answerMs: adapter.boundaryTimestamp(item),
      };
    } else if (beforeAnswer !== null) {
      beforeAnswer.answerMs = adapter.boundaryTimestamp(item);
    }
    previousBoundary = adapter.boundaryTimestamp(item);
  }
  flushRun();
  return out;
}


export function groupTeammateProcess<T extends { key: string }>(
  items: readonly T[],
  adapter: {
    isProgress(item: T): boolean;
    isRecovery(item: T): boolean;
    children(item: T): readonly T[] | undefined;
    start(item: T): number | null;
    end(item: T): number | null;
    streaming(item: T): boolean;
    create(children: T[], key: string, streaming: boolean, start: number | null, end: number | null): T;
    isReply?(item: T): boolean;
    isBoundaryStart?(item: T): boolean;
    isHiddenBoundary?(item: T): boolean;
    onHiddenTurnStart?(first: T): void;
  },
): T[] {
  const result: T[] = [];
  let pending: T[] = [];
  let previousEnd: number | null = null;
  let anchor: string | undefined;
  let boundaryStart: number | null = null;
  let hiddenTurnStart = false;
  const emit = (item: T) => {
    if (hiddenTurnStart) adapter.onHiddenTurnStart?.(item);
    hiddenTurnStart = false;
    result.push(item);
  };
  const firstKey = (item: T): string => item.key.replace(/^work-(?:summary-)?/, '').replace(/^(?:msg|thinking|tools)-/, '');
  const flush = (nextReplyStart: number | null = null) => {
    if (!pending.length) return;
    const starts = pending.map(adapter.start).filter((v): v is number => v !== null);
    const hasLeadingGroupStart = Boolean(adapter.children(pending[0]!)) && adapter.start(pending[0]!) !== null;
    const earliestStart = starts.length ? starts.reduce((a, b) => Math.min(a, b)) : null;
    const minStart = !hasLeadingGroupStart && boundaryStart !== null
      && (earliestStart === null || boundaryStart <= earliestStart) ? boundaryStart : earliestStart;
    const ends = pending.map(adapter.end).filter((v): v is number => v !== null);
    if (nextReplyStart !== null && (minStart === null || nextReplyStart >= minStart)) {
      ends.push(nextReplyStart);
    }
    emit(adapter.create(
      pending,
      `work-journal-${anchor ?? firstKey(pending[0]!)}`,
      pending.some(adapter.streaming),
      minStart,
      ends.length ? ends.reduce((a, b) => Math.max(a, b)) : null,
    ));
    pending = [];
    boundaryStart = null;
  };
  for (const item of items) {
    const start = adapter.start(item);
    if (previousEnd !== null && start !== null && start - previousEnd > HISTORY_GAP_SPLIT_MS) {
      flush();
      anchor = undefined;
      boundaryStart = null;
    }
    const hiddenBoundary = adapter.isHiddenBoundary?.(item) === true;
    if (!hiddenBoundary && (adapter.children(item) || adapter.isProgress(item) || adapter.isRecovery(item))) {
      pending.push(item);
    } else {
      flush(!hiddenBoundary && adapter.isReply?.(item) ? start : null);
      if (hiddenBoundary) hiddenTurnStart = true;
      else emit(item);
      anchor = item.key;
      boundaryStart = hiddenBoundary || adapter.isBoundaryStart?.(item) ? start : null;
    }
    const end = adapter.end(item);
    if (end !== null) previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
  }
  flush();
  return result;
}
