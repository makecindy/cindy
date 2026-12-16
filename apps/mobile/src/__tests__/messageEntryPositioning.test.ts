import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { shouldRestoreMobileReadingPosition } from '@/session/messageReadingPosition';
import { MOBILE_ANCHOR_VERIFY_TOLERANCE, mobileMessageListEndOffset } from '@/session/messageScroll';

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
function fixture(focused: string | null = null, saved?: object) {
  const state = { revealed: false, away: false };
  const bindings: Record<string, any> = {
    Platform: { OS: 'ios' },
    historyPositioning: true, initialAnchorDoneRef: ref(false), initialRevealGenerationRef: ref(0),
    initialRevealAnimationRef: ref(null), initialRevealProgress: { setValue: vi.fn() },
    setListRevealed: (value: boolean) => { state.revealed = value; },
    setIsAwayFromBottom: (value: boolean) => { state.away = value; },
    Animated: { timing: () => ({ start: vi.fn(), stop: vi.fn() }) },
    Easing: { step1: 'step1' }, MOBILE_INITIAL_REVEAL_MAX_MS: 300,
    focusedItemKeyRef: ref(focused), reopeningAnchorRef: ref(null),
    nativeInitialBookmarkRef: ref(null),
    nativeInitialTailRef: ref(null), historyPositioningRef: ref(true),
    scrollMetricsRef: ref({ contentHeight: 0, viewportHeight: 0, offsetY: 0 }),
    scrollToOffsetProgrammatically: vi.fn(), mobileMessageListEndOffset, MOBILE_ANCHOR_VERIFY_TOLERANCE,
    anchoredTurnTopKeyRef: ref(null),
    readingPosition: { read: () => saved, isHydrating: () => false }, entryBookmarkRef: ref(undefined),
    listData: [{ key: 'older' }, { key: 'latest' }], nearBottomRef: ref(true),
    markProgrammaticScroll: vi.fn(), dragStartOffsetYRef: ref(null),
    listRef: ref({ scrollToIndex: vi.fn(() => Promise.resolve()) }),
    scrollToEndProgrammatically: vi.fn(), reconcileReopeningAnchor: vi.fn(),
    shouldRestoreMobileReadingPosition, canUseReadingTail: () => true, readingTailRef: ref({ clientId: 'latest' }),
    mobileMessageHistoryRowKeyByIdentity: vi.fn(),
    lastAppliedFocusKeyRef: ref(null), userScrollForOlderRef: ref(false), lastAutoLoadEarlierKeyRef: ref(null),
    focusRunKey: focused ? `request:${focused}` : null, focusedItemKey: focused,
  };
  bindings.listDataRef = ref(bindings.listData);
  bindings.revealPositionedHistory = callback('if (!initialAnchorDoneRef.current || !animation)', bindings);
  bindings.getTailFollower = () => ({ reconcile: bindings.revealPositionedHistory });
  bindings.positionInitialTail = callback("tail.lastNativeScroll = metrics", bindings);
  bindings.seekReadingBookmark = callback('if (!saved?.anchor || !shouldRestoreMobileReadingPosition', bindings);
  bindings.scrollToIndexProgrammatically = callback('return listRef.current?.scrollToIndex', bindings);
  const layout = () => callback('if (initialAnchorDoneRef.current) return', bindings)();
  const focus = () => callback('if (!focusedItemKey || !focusRunKey)', { ...bindings, listRevealed: state.revealed })();
  return { state, bindings, layout, focus };
}

describe('message entry lifecycle', () => {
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

  it('does not seek again when the native list initializes at the saved bookmark', () => {
    const h = fixture(null, { atEnd: false, anchor: { key: 'older', viewportOffset: 24 } });
    h.bindings.nativeInitialBookmarkRef.current = { key: 'older', index: 0, viewOffset: 24, pending: true };
    h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).not.toHaveBeenCalled();
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    expect(h.bindings.reopeningAnchorRef.current).toMatchObject({ source: 'bookmark', nativeSeeded: true });
  });

  it('seeks a replacement bookmark when it differs from the native initial position', () => {
    const h = fixture(null, { atEnd: false, anchor: { key: 'older', viewportOffset: 40 } });
    h.bindings.nativeInitialBookmarkRef.current = { key: 'older', index: 0, viewOffset: 24, pending: true };
    h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      animated: false, index: 0, viewPosition: 0, viewOffset: 40,
    });
    expect(h.bindings.reopeningAnchorRef.current?.nativeSeeded).toBeUndefined();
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
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, viewPosition: 0.45, animated: false });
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

  it('does not race a native cold entry with an imperative tail seek', () => {
    const h = fixture();
    h.bindings.nativeInitialTailRef.current = { pending: true };
    h.layout();
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    expect(h.bindings.nearBottomRef.current).toBe(true);
    expect(h.state.revealed).toBe(false);
  });
  it('does not release the cold tail cover on the independent animation deadline', () => {
    const h = fixture();
    h.bindings.nativeInitialTailRef.current = { pending: true };
    const start = vi.fn();
    h.bindings.Animated.timing = () => ({ start, stop: vi.fn() });
    h.layout();
    expect(start).not.toHaveBeenCalled();
    expect(h.state.revealed).toBe(false);
  });

  it('only reveals after the native offset matches the latest measured tail', () => {
    const h = fixture();
    h.bindings.nativeInitialTailRef.current = { pending: true, contentHeight: 0 };
    h.layout();

    h.bindings.scrollMetricsRef.current = { contentHeight: 1211, viewportHeight: 874, offsetY: 0 };
    h.bindings.positionInitialTail('content');
    expect(h.bindings.scrollToOffsetProgrammatically).toHaveBeenLastCalledWith(337, false);

    h.bindings.scrollMetricsRef.current = { contentHeight: 1271, viewportHeight: 874, offsetY: 337 };
    h.bindings.positionInitialTail('content');
    expect(h.bindings.scrollToOffsetProgrammatically).toHaveBeenLastCalledWith(397, false);

    h.bindings.scrollMetricsRef.current = { contentHeight: 1211, viewportHeight: 874, offsetY: 337 };
    h.bindings.positionInitialTail('scroll');
    expect(h.state.revealed).toBe(false);

    h.bindings.scrollMetricsRef.current = { contentHeight: 1271, viewportHeight: 874, offsetY: 397 };
    h.bindings.positionInitialTail('scroll');
    expect(h.state.revealed).toBe(true);
    expect(h.bindings.nativeInitialTailRef.current.pending).toBe(false);
  });

  it('reveals measured short history without waiting for a nonzero scroll event', () => {
    const h = fixture();
    h.bindings.nativeInitialTailRef.current = { pending: true, contentHeight: 0 };
    h.bindings.listRef.current.getState = () => ({ contentLength: 600 });
    h.layout();
    h.bindings.scrollMetricsRef.current = { contentHeight: 874, viewportHeight: 874, offsetY: 0 };
    h.bindings.positionInitialTail('content');
    expect(h.state.revealed).toBe(true);
    expect(h.bindings.scrollToOffsetProgrammatically).not.toHaveBeenCalled();
  });

  it('restores deliberate history reading and lets an explicit link override the bookmark', () => {
    const saved = { atEnd: false, anchor: { key: 'older', viewportOffset: 24 } };
    const h = fixture(null, saved); h.layout();
    expect(h.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 0, viewPosition: 0, viewOffset: 24, animated: false });
    expect(h.bindings.scrollToEndProgrammatically).not.toHaveBeenCalled();
    const linked = fixture('latest', saved); linked.layout(); linked.focus();
    expect(linked.bindings.listRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, viewPosition: 0.45, animated: false });
  });

  it.each([
    { revealed: false, active: true, nearBottom: true, streaming: false, expected: undefined },
    { revealed: true, active: false, nearBottom: true, streaming: false, expected: undefined },
    { revealed: true, active: true, nearBottom: false, streaming: false, expected: undefined },
    { revealed: true, active: true, nearBottom: true, streaming: true, expected: undefined },
    { revealed: true, active: true, nearBottom: true, streaming: false, expected: 100 },
  ])('advances the unread receipt only for visible settled replies (%j)', ({ revealed, active, nearBottom, streaming, expected }) => {
    const onCompanionReadThrough = vi.fn();
    callback('for (const key of visibleCompanionReplyKeysRef.current)', {
      companion: true,
      onCompanionReadThrough,
      listRevealed: revealed,
      initialAnchorDoneRef: ref(true),
      historyActiveRef: ref(active),
      nearBottomRef: ref(nearBottom),
      isSessionStreaming: streaming,
      isReadingPositionActive: () => true,
      scrollMetricsRef: ref({ contentHeight: 1200, offsetY: 400, viewportHeight: 800 }),
      mobileMessageListNearBottomThreshold: () => 100,
      bottomOverlayHeight: 150,
      visibleCompanionReplyKeysRef: ref(new Set(['visible'])),
      companionReplyTimes: new Map([['visible', 100], ['offscreen', 200]]),
    })();
    expect(onCompanionReadThrough.mock.calls).toEqual(expected === undefined ? [] : [[expected]]);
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
    const bindings = {
      scrollMetricsRef: metrics, nearBottomRef: nearBottom, readingOlderRef: readingOlder,
      focusedItemKeyRef: ref<string | null>(null),
      disclosureResizePendingRef: ref(new Map<string, boolean>()),
      disclosureFollowSuspendedRef: ref(false),
      disclosureViewportRef: ref(null), listRef: ref(null),
      processViewport: { inspecting: ref(false) },
      clearProgrammaticScroll: vi.fn(), setIsAwayFromBottom: vi.fn(),
      scrollToOffsetProgrammatically: (offset: number) => correct(offset),
      isUserControllingScroll: () => false,
      MOBILE_ANCHOR_VERIFY_TOLERANCE, mobileMessageListEndOffset,
      isDraggingRef: ref(false),
      pendingViewportExpandPreviousHeightRef: ref(0),
      historyPrependTransactionRef: ref(null),
      initialRevealAnimationRef: ref(null), nativeInitialTailRef: ref(null),
      acknowledgeCompanionReadRef: ref(vi.fn()),
      messageListVisibility: { viewportChanged() {} },
      reconcileReopeningAnchor: vi.fn(), markMobileMvcpSettle: vi.fn(),
      refreshReadingPositionAfterResize: vi.fn(),
      getTailFollower: () => follower, runStickToLatestVerify: () => follower.reconcile(),
    };
    Object.assign(bindings, { normalizeMessageScrollMetrics: callback('const listContentLength = listRef.current?.getState()?.contentLength', bindings) });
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

it('re-enables automatic ownership before checking turn-top anchor when a stale bookmark is invalidated by a completed reply', () => {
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
    entryBookmarkRef: ref(saved),
    WAITING_FOR_ENTRY_BOOKMARK: 'waiting',
    bookmarkHydrating: false,
    readingPositionActiveRef: ref(() => true),
    readingPosition: { read: () => saved, write: vi.fn() },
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
