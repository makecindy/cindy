import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { mobileRowIndexForItemKey } from '@/session/companionSilentTurns';
import { MOBILE_FOCUS_SETTLE_MAX_MS } from '@/session/messageHistoryAnchor';
import { shouldRestoreMobileReadingPosition } from '@/session/messageReadingPosition';
import {
  computeMobileFocusViewportOffset,
  MOBILE_ANCHOR_VERIFY_TOLERANCE,
  mobileMessageListEffectiveContentHeight,
  mobileMessageListEndOffset,
  shouldAnimateMobileFocusScroll,
} from '@/session/messageScroll';
import { spacing } from '@/theme/tokens';

const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function callback(marker: string, bindings: Record<string, unknown>) {
  let expression: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ['useCallback', 'useLayoutEffect', 'useEffect'].includes(node.expression.getText(source))
      && node.arguments[0]?.getText(source).includes(marker)) expression = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error(`Missing production callback: ${marker}`);
  const compiled = ts.transpileModule(`const callback = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}; return callback;`)(...Object.values(bindings));
}
const ref = <T>(current: T) => ({ current });
function awaitingMessages(listData: unknown[], syncingWhileEmpty: boolean): boolean {
  let value = '';
  (function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'awaitingMessages') value = node.initializer!.getText(source);
    ts.forEachChild(node, visit);
  })(source);
  return new Function('listData', 'syncingWhileEmpty', `return ${value};`)(listData, syncingWhileEmpty);
}
function fixture(focused: string | null = null, saved?: object) {
  const state = { revealed: false, away: false };
  const bindings: Record<string, any> = {
    historyPositioning: true, companion: false, initialAnchorDoneRef: ref(false), initialRevealGenerationRef: ref(0),
    initialRevealAnimationRef: ref(null), initialRevealProgress: { setValue: vi.fn() },
    setSilentTurnsRevealedAtRef: { current: vi.fn() }, mobileRowIndexForItemKey,
    setListRevealed: (value: boolean) => { state.revealed = value; },
    setIsAwayFromBottom: (value: boolean) => { state.away = value; },
    Animated: { timing: () => ({ start: vi.fn(), stop: vi.fn() }) },
    Easing: { step1: 'step1' }, MOBILE_INITIAL_REVEAL_MAX_MS: 300, SILENT_TURN_FOLD_RENDER_MS: 100,
    focusedItemKeyRef: ref(focused), reopeningAnchorRef: ref(null),
    anchoredTurnTopKeyRef: ref(null),
    readingPosition: { read: () => saved, isHydrating: () => false }, entryBookmarkRef: ref(undefined),
    listData: [{ key: 'older' }, { key: 'latest' }], nearBottomRef: ref(true),
    markProgrammaticScroll: vi.fn(), dragStartOffsetYRef: ref(null),
    programmaticScrollGenerationRef: ref(0),
    isDraggingRef: ref(false), isMomentumScrollingRef: ref(false), historyTouchStartYRef: ref(null),
    scrollMetricsRef: ref({ contentHeight: 0, offsetY: 0, viewportHeight: 0 }),
    topOverlayHeightRef: ref(0), bottomOverlayHeightRef: ref(0),
    computeMobileFocusViewportOffset, shouldAnimateMobileFocusScroll, MOBILE_FOCUS_SETTLE_MAX_MS,
    resolveMobileMessageHistoryAnchorOffset: vi.fn(() => null),
    getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 0),
    mobileMessageHistoryAnchorIdentity: undefined,
    listRef: ref({
      scrollToIndex: vi.fn(() => Promise.resolve()),
      getState: () => ({ scrollLength: 0, contentLength: 0, scroll: 0, data: [], sizeAtIndex: () => undefined }),
    }),
    scrollToEndProgrammatically: vi.fn(), reconcileReopeningAnchor: vi.fn(),
    shouldRestoreMobileReadingPosition, canUseReadingTail: () => true, readingTailRef: ref({ clientId: 'latest' }),
    mobileMessageHistoryRowKeyByIdentity: vi.fn(),
    lastAppliedFocusKeyRef: ref(null), userScrollForOlderRef: ref(false), lastAutoLoadEarlierKeyRef: ref(null),
    lastLoadNewerKeyRef: ref(null),
    focusRunKey: focused ? `request:${focused}` : null, focusedItemKey: focused,
  };
  bindings.listDataRef = ref(bindings.listData);
  bindings.revealPositionedHistory = callback('if (!initialAnchorDoneRef.current || !animation)', bindings);
  bindings.seekReadingBookmark = callback('if (!saved?.anchor || !shouldRestoreMobileReadingPosition', bindings);
  bindings.scrollToIndexProgrammatically = callback('return listRef.current?.scrollToIndex', bindings);
  const layout = () => callback('if (initialAnchorDoneRef.current) return', bindings)();
  const focus = () => callback('if (!focusedItemKey || !focusRunKey)', { ...bindings, listRevealed: state.revealed })();
  return { state, bindings, layout, focus };
}

describe('message entry lifecycle', () => {
  it.each([
    ['waits for the first messages of a task that is still loading', true, false],
    ['lets the sidebar go at once in a task that has no messages', false, true],
  ])('%s', (_name, syncingWhileEmpty, releasedWhileEmpty) => {
    const releaseYieldingHome = vi.fn(), hide = vi.fn(), stop = vi.fn(), trackShownBody = vi.fn(() => hide);
    let ready = () => false;
    const releaseYieldingHomeWhen = (check: () => boolean) => {
      ready = check;
      if (check()) releaseYieldingHome();
      return stop;
    };
    const show = (listData: unknown[], opening: Record<string, unknown> = {}) => callback('trackShownBody()', {
      historyActive: true, historyPositioning: true, listRevealed: true, reopeningAnchorRef: ref(null), releaseYieldingHomeWhen, trackShownBody,
      awaitingMessages: awaitingMessages(listData, syncingWhileEmpty), ...opening,
    })();
    show([]);
    expect(releaseYieldingHome).toHaveBeenCalledTimes(releasedWhileEmpty ? 1 : 0);
    expect(trackShownBody).toHaveBeenCalledTimes(releasedWhileEmpty ? 1 : 0);
    releaseYieldingHome.mockClear();
    for (const hidden of ['historyActive', 'historyPositioning', 'listRevealed']) expect(show([{ key: 'latest' }], { [hidden]: false })).toBeUndefined();
    const reopeningAnchorRef = ref<object | null>({ anchor: { key: 'latest' } });
    const leave = show([{ key: 'latest' }], { reopeningAnchorRef });
    expect(releaseYieldingHome).not.toHaveBeenCalled();
    expect(ready()).toBe(false);
    reopeningAnchorRef.current = null;
    expect(ready()).toBe(true);
    hide.mockClear();
    stop.mockClear();
    leave();
    expect(stop).toHaveBeenCalledOnce();
    expect(hide).toHaveBeenCalledOnce();
    show([{ key: 'latest' }]);
    expect(releaseYieldingHome).toHaveBeenCalledOnce();
  });
  it('does not consume initial bookmark positioning while the history is hidden', () => {
    const h = fixture(null, { atEnd: false, anchor: { key: 'older', viewportOffset: 24 } });
    h.bindings.historyPositioning = false;
    h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).not.toHaveBeenCalled();
    expect(h.bindings.initialAnchorDoneRef.current).toBe(false);
    h.bindings.historyPositioning = true;
    h.layout(); h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, viewPosition: 0, viewOffset: 24, animated: false });
  });

  it('relinquishes top-anchor ownership when restoring an eligible saved bookmark', () => {
    const h = fixture(null, { atEnd: false, anchor: { key: 'older', viewportOffset: 24 } });
    h.bindings.anchoredTurnTopKeyRef.current = 'latest';
    h.layout();
    expect(h.bindings.anchoredTurnTopKeyRef.current).toBeNull();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 0,
      viewPosition: 0,
      viewOffset: 24,
      animated: false,
    });
  });

  it('defers an explicit message seek while the task is hidden and applies it once on return', async () => {
    const h = fixture('older');
    h.bindings.historyPositioning = false;
    h.focus();
    expect(h.bindings.listRef.current.scrollToIndex).not.toHaveBeenCalled();
    h.bindings.historyPositioning = true;
    h.focus(); await Promise.resolve(); h.focus();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('reveals the current history when native animation settles (finished=%s)', (finished) => {
    const h = fixture();
    let settle!: (result: { finished: boolean }) => void;
    h.bindings.Animated.timing = () => ({ start: (done: typeof settle) => { settle = done; }, stop: vi.fn() });
    h.layout();
    expect(h.state.revealed).toBe(false);
    settle({ finished });
    h.layout();
    expect(h.state.revealed).toBe(true);
    expect(h.bindings.scrollToEndProgrammatically).toHaveBeenCalledTimes(1);
  });
  it('shows a just-sent first message immediately but still covers a task that has history', () => {
    const sent = { key: 'sent', type: 'pending_send' };
    const fresh = fixture();
    fresh.bindings.listData = [sent];
    fresh.layout();
    expect(fresh.state.revealed).toBe(true);
    expect(fresh.bindings.scrollToEndProgrammatically).toHaveBeenCalledTimes(1);
    const withHistory = fixture();
    withHistory.bindings.listData = [{ key: 'older', type: 'message' }, sent];
    withHistory.layout();
    expect(withHistory.state.revealed).toBe(false);
  });
  it.each([true, false])('ignores an old native animation after changing histories (finished=%s)', (finished) => {
    const h = fixture();
    let settle!: (result: { finished: boolean }) => void;
    h.bindings.Animated.timing = () => ({ start: (done: typeof settle) => { settle = done; }, stop: vi.fn() });
    h.layout();
    h.bindings.initialRevealGenerationRef.current++;
    settle({ finished });
    expect(h.state.revealed).toBe(false);
  });
  it('positions explicit navigation first and reveals on seek completion without visiting the tail', async () => {
    const h = fixture('older');
    let finish!: () => void;
    h.bindings.listRef.current.scrollToIndex.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    h.layout(); h.focus();
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 0,
      viewPosition: 0,
      viewOffset: 16,
      animated: false,
    });
    expect(h.bindings.reopeningAnchorRef.current?.source).toBe('focus');
    expect(h.state.revealed).toBe(false);
    finish(); await Promise.resolve();
    expect(h.state.revealed).toBe(true);
    h.focus();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(h.bindings.nearBottomRef.current).toBe(false);
  });
  it('waits for a missing linked row without first scrolling to the latest row', async () => {
    const h = fixture('not-loaded'); h.layout(); h.focus();
    expect(h.bindings.listRef.current.scrollToIndex).not.toHaveBeenCalled();
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    h.bindings.listData.unshift({ key: 'not-loaded' });
    h.focus(); await Promise.resolve();
    expect(h.state.revealed).toBe(true);
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
  });
  it('does not reveal another teammate from an old asynchronous positioning completion', async () => {
    const h = fixture('older');
    let finish!: () => void;
    h.bindings.listRef.current.scrollToIndex.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    h.layout(); h.focus();
    h.bindings.initialRevealGenerationRef.current++;
    finish(); await Promise.resolve();
    expect(h.state.revealed).toBe(false);
  });
  it('opens normal histories at the latest row once, including a previously empty cache', () => {
    const h = fixture();
    h.bindings.listData = []; h.layout();
    expect(h.state.revealed).toBe(true);
    h.bindings.listData = [{ key: 'latest' }]; h.layout(); h.layout();
    expect(h.bindings.scrollToEndProgrammatically).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.bindings.nearBottomRef.current).toBe(true);
  });
  it('restores deliberate history reading and lets an explicit link override the bookmark', () => {
    const saved = { atEnd: false, anchor: { key: 'older', viewportOffset: 24 } };
    const h = fixture(null, saved); h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, viewPosition: 0, viewOffset: 24, animated: false });
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    const linked = fixture('latest', saved); linked.layout(); linked.focus();
    expect(linked.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 1,
      viewPosition: 0,
      viewOffset: 16,
      animated: false,
    });
    expect(linked.bindings.reopeningAnchorRef.current?.source).toBe('focus');
  });
});

it('reconciles late attachment, composer and keyboard measurements through the production list callbacks without stealing history reading', async () => {
  const { createMobileTailFollower } = await import('@/session/messageTailFollower');
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  try {
    const metrics = ref({ contentHeight: 1200, offsetY: 356, viewportHeight: 844 });
    const nearBottom = ref(true), readingOlder = ref(false);
    const correct = vi.fn((offset: number) => { metrics.current.offsetY = offset; });
    const follower = createMobileTailFollower({
      read: () => ({ metrics: metrics.current, stickToLatest: nearBottom.current,
        preservingHistory: readingOlder.current, userControllingScroll: false,
        layoutSettleAt: 0, animatedScrollUntil: 0 }),
      seekEnd: vi.fn(), correctOffset: correct,
    });
    const disclosure = {
      nearBottomRef: nearBottom,
      previousItemKeysRef: ref(['latest']), listDataRef: ref([{ key: 'latest' }]),
      disclosureResizePendingRef: ref(new Map<string, { row: string; step: 'opening' | 'open' | 'closed' }>()),
      disclosureViewportRef: ref(null),
    };
    const bindings = {
      ...disclosure,
      scrollMetricsRef: metrics, readingOlderRef: readingOlder,
      focusedItemKeyRef: ref<string | null>(null),
      disclosureFollowSuspendedRef: ref(false),
      loadNewerNearEnd: vi.fn(), requestLoadNewer: vi.fn(), loadingNewerRef: { current: false }, lastLoadNewerKeyRef: { current: null }, detachedReadingRef: { current: false }, detachedReading: false, previousWindowDetachedRef: { current: false },
      listRef: ref(null),
      processViewport: { inspecting: ref(false) },
      clearProgrammaticScroll: vi.fn(), setIsAwayFromBottom: vi.fn(),
      scrollToOffsetProgrammatically: (offset: number) => correct(offset),
      isUserControllingScroll: () => false,
      MOBILE_ANCHOR_VERIFY_TOLERANCE, mobileMessageListEndOffset,
      mobileMessageListEffectiveContentHeight, Platform: { OS: 'ios' }, spacing,
      isDraggingRef: ref(false),
      pendingViewportExpandPreviousHeightRef: ref(0),
      historyPrependTransactionRef: ref(null),
      historyPrependNativeMvcpDisabledRef: ref(false),
      acknowledgeCompanionReadRef: ref(vi.fn()),
      messageListVisibility: { viewportChanged() {} },
      reconcileReopeningAnchor: vi.fn(), markMobileMvcpSettle: vi.fn(),
      noteAndroidNativeMvcpActivity: vi.fn(),
      refreshReadingPositionAfterResize: vi.fn(),
      getTailFollower: () => follower, runStickToLatestVerify: () => follower.reconcile(),
    };
    Object.assign(bindings, { normalizeMessageScrollMetrics: callback('const contentHeight = mobileMessageListEffectiveContentHeight', bindings) });
    const resize = callback('contentHeight: height', bindings);
    Object.assign(bindings, { reconcileDisclosureViewportShrink: callback('const endOffset = mobileMessageListEndOffset(metrics)', bindings) });
    const layout = callback('const viewportHeight = event.nativeEvent.layout.height', bindings);
    resize(390, 1800);
    expect(correct).toHaveBeenLastCalledWith(956);
    layout({ nativeEvent: { layout: { height: 534 } } });
    await vi.advanceTimersByTimeAsync(200);
    expect(correct).toHaveBeenLastCalledWith(1266);
    resize(390, 1980);
    expect(correct).toHaveBeenLastCalledWith(1446);
    layout({ nativeEvent: { layout: { height: 844 } } });
    await vi.advanceTimersByTimeAsync(200);
    expect(correct).toHaveBeenLastCalledWith(1136);
    nearBottom.current = false;
    correct.mockClear();
    resize(390, 2280);
    readingOlder.current = true;
    resize(390, 3280);
    layout({ nativeEvent: { layout: { height: 534 } } });
    await vi.advanceTimersByTimeAsync(200);
    expect(correct).not.toHaveBeenCalled();
    follower.reset();
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it.each([false, true])('rechecks turn-top on a fresh tail after reentry (no saved bookmark: %s)', (noBookmark) => {
  const nearBottomRef = ref(false);
  const userScrollForOlderRef = ref(true);
  const scrollToBottom = vi.fn();
  const checkTurnTopAnchor = vi.fn((contentHeight: number) => {
    expect(nearBottomRef.current).toBe(true);
    expect(userScrollForOlderRef.current).toBe(false);
    expect(contentHeight).toBe(1800);
    nearBottomRef.current = false;
    return 'anchor-reply-top';
  });
  const saved = {
    atEnd: false,
    anchor: { key: 'older', viewportOffset: 24 },
    readingTail: { clientId: 'old-tail' },
  };
  const effect = callback('if (entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK)', {
    historyActive: true,
    historyPositioning: true,
    initialAnchorDoneRef: ref(true),
    focusedItemKeyRef: ref(null),
    entryBookmarkRef: ref(noBookmark ? undefined : saved),
    WAITING_FOR_ENTRY_BOOKMARK: 'waiting',
    bookmarkHydrating: false,
    readingPositionActiveRef: ref(() => true),
    readingPosition: { read: () => noBookmark ? undefined : saved, write: vi.fn() },
    seekReadingBookmark: vi.fn(),
    anchoredTurnTopKeyRef: ref(null),
    canUseReadingTail: () => true,
    shouldRestoreMobileReadingPosition,
    readingTailRef: ref({ clientId: 'new-completed-reply' }),
    nearBottomRef,
    userScrollForOlderRef,
    checkTurnTopAnchorRef: ref(checkTurnTopAnchor),
    scrollMetricsRef: ref({ contentHeight: 1800, offsetY: 200, viewportHeight: 800 }),
    scrollToBottom,
  });
  effect();
  expect(checkTurnTopAnchor).toHaveBeenCalledExactlyOnceWith(1800);
  expect(scrollToBottom).not.toHaveBeenCalled();

  const holdNearBottomRef = ref(false);
  const holdCheckTurnTopAnchor = vi.fn(() => {
    expect(holdNearBottomRef.current).toBe(false);
    return 'hold-reply-top';
  });
  const holdEffect = callback('if (entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK)', {
    historyActive: true,
    historyPositioning: true,
    initialAnchorDoneRef: ref(true),
    focusedItemKeyRef: ref(null),
    entryBookmarkRef: ref(saved),
    WAITING_FOR_ENTRY_BOOKMARK: 'waiting',
    bookmarkHydrating: false,
    readingPositionActiveRef: ref(() => true),
    readingPosition: { read: () => saved, write: vi.fn() },
    seekReadingBookmark: vi.fn(),
    anchoredTurnTopKeyRef: ref('new-completed-reply'),
    canUseReadingTail: () => true,
    shouldRestoreMobileReadingPosition,
    readingTailRef: ref({ clientId: 'new-completed-reply' }),
    nearBottomRef: holdNearBottomRef,
    userScrollForOlderRef: ref(false),
    checkTurnTopAnchorRef: ref(holdCheckTurnTopAnchor),
    scrollMetricsRef: ref({ contentHeight: 1800, offsetY: 200, viewportHeight: 800 }),
    scrollToBottom,
  });
  holdEffect();
  expect(holdCheckTurnTopAnchor).toHaveBeenCalledExactlyOnceWith(1800);
  expect(holdNearBottomRef.current).toBe(false);
  expect(scrollToBottom).not.toHaveBeenCalled();
});

describe('leaving a task after its older reading place was superseded', () => {
  function visitTask(store: { value?: any }, options: {
    tail: string; precedingTail?: string; turnTop?: boolean; missingRow?: boolean; tapBeforeSync?: boolean;
  }) {
    const h = fixture();
    let fresh = false;
    const tail = { clientId: options.tail, ...(options.precedingTail ? { precedingClientId: options.precedingTail } : {}) };
    Object.assign(h.bindings, {
      historyActive: true, bookmarkHydrating: false, WAITING_FOR_ENTRY_BOOKMARK: Symbol('waiting'),
      readingPosition: { isHydrating: () => false, read: () => store.value, write: (next: object) => { store.value = next; } },
      canUseReadingTail: () => fresh, readingTailRef: ref(tail), readingTail: tail,
      readingPositionActiveRef: ref(() => true), readingVisitRef: ref(null), companionEntryReleasedRef: ref(false),
      checkTurnTopAnchorRef: ref(() => {
        if (!options.turnTop || !fresh) return 'follow-bottom';
        h.bindings.nearBottomRef.current = false;
        h.bindings.anchoredTurnTopKeyRef.current = 'latest';
        return 'anchor-reply-top';
      }),
      scrollToBottom: vi.fn(() => {
        h.bindings.nearBottomRef.current = true;
        store.value = { anchor: null, atEnd: true };
      }),
    });
    if (options.missingRow) h.bindings.listData = h.bindings.listDataRef.current = [{ key: 'latest' }];
    h.bindings.seekReadingBookmark = callback('if (!saved?.anchor || !shouldRestoreMobileReadingPosition', h.bindings);
    const commit = () => {
      h.layout();
      callback('if (entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK) {', h.bindings)();
      callback('visit.bookmark = bookmark', h.bindings)();
    };
    const leave = callback('const visit: NonNullable<typeof readingVisitRef.current>', h.bindings)();
    commit();
    const openedAtOlder = h.bindings.listRef.current.scrollToIndex.mock.calls
      .some(([target]: [{ index: number }]) => h.bindings.listData[target.index].key === 'older');
    if (options.tapBeforeSync) callback('entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK && !readingPosition?.isHydrating()', h.bindings)();
    fresh = true;
    commit();
    leave();
    return { openedAtOlder };
  }
  const olderPlace = () => ({
    atEnd: false, anchor: { key: 'older', viewportOffset: 24 }, readingTail: { clientId: 'old-tail' },
  });

  it.each([true, false])('reopens at the latest reply (long reply shown from its top=%s)', (turnTop) => {
    const store = { value: olderPlace() };
    visitTask(store, { tail: 'new-reply', turnTop });
    expect(visitTask(store, { tail: 'new-reply', turnTop }).openedAtOlder).toBe(false);
  });

  it('reopens at the latest reply when the older row never loaded and the reader only tapped', () => {
    const store = { value: olderPlace() };
    visitTask(store, { tail: 'new-reply', missingRow: true, tapBeforeSync: true });
    expect(visitTask(store, { tail: 'new-reply' }).openedAtOlder).toBe(false);
  });

  it('keeps a saved place that is still loading when the reader touches the list early', () => {
    const write = vi.fn();
    const entryBookmarkRef = ref<unknown>(undefined);
    const WAITING_FOR_ENTRY_BOOKMARK = Symbol('waiting');
    entryBookmarkRef.current = WAITING_FOR_ENTRY_BOOKMARK;
    const take = callback('entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK && !readingPosition?.isHydrating()', {
      entryBookmarkRef, companionEntryReleasedRef: ref(false), reopeningAnchorRef: ref(null), WAITING_FOR_ENTRY_BOOKMARK,
      readingPosition: { isHydrating: () => true, write },
    });
    take();
    expect(write).not.toHaveBeenCalled();
    expect(entryBookmarkRef.current).toBeNull();
  });

  it('opens straight at the latest reply when the cached history already has one after the saved place', () => {
    const store: { value?: any } = { value: olderPlace() };
    expect(visitTask(store, { tail: 'new-reply', precedingTail: 'old-tail' }).openedAtOlder).toBe(false);
    expect(store.value).toEqual({ anchor: null, atEnd: true });
  });

  it('keeps the saved place when the cached history is older than it', () => {
    const store = { value: { ...olderPlace(), readingTail: { clientId: 'new-reply', precedingClientId: 'old-tail' } } };
    expect(visitTask(store, { tail: 'old-tail' }).openedAtOlder).toBe(true);
  });

  it('still returns to a deliberate place while nothing new has arrived', () => {
    const store = { value: olderPlace() };
    visitTask(store, { tail: 'old-tail', turnTop: true });
    expect(visitTask(store, { tail: 'old-tail', turnTop: true }).openedAtOlder).toBe(true);
  });
});
