// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as scrollModel from '@/session/messageScroll';
import { createMobileTailFollower } from '@/session/messageTailFollower';
import { RichContentRuntime } from '@/session/richContentRuntime';
import { mobileDebugEnabled, mobileDebugLog, setMobileDebugSink } from '@/debug/mobileDebugLog';
import { createScrollDebugSampler } from '@/debug/scrollDebugSampler';
import { spacing } from '@/theme/tokens';

const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderer = source.statements.find((node): node is ts.FunctionDeclaration => (
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageRenderer'
));
const callbackNames = [
  'markProgrammaticScroll', 'clearProgrammaticScroll', 'markMobileMvcpSettle',
  'isUserControllingScroll', 'revealPositionedHistory', 'getTailFollower', 'resumeDisclosureFollow', 'scrollToEndProgrammatically', 'runStickToLatestVerify',
  'repinAfterViewportExpand', 'checkTurnTopAnchor', 'reconcileDisclosureViewportShrink', 'normalizeMessageScrollMetrics', 'holdForOpenDisclosure',
  'scrollToOffsetProgrammatically', 'scrollToIndexProgrammatically',
  'saveCurrentReadingPosition', 'refreshReadingPositionAfterResize', 'takeOverEntryPosition',
  'scrollToBottom', 'handleScroll', 'handleHistoryTouchStart', 'maybeTriggerHistoryTouch',
  'handleHistoryTouchMove', 'handleHistoryTouchEnd', 'handleHistoryTouchCancel',
  'handleScrollBeginDrag', 'handleScrollEndDrag', 'handleMomentumScrollBegin',
  'handleMomentumScrollEnd', 'handleListLayout', 'handleContentSize', 'reconcileReopeningAnchor',
] as const;
type CallbackName = typeof callbackNames[number];
const declarations = renderer!.body!.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && (declaration.name.text === 'checkTurnTopAnchorRef'
      || callbackNames.includes(declaration.name.text as CallbackName))
  ))
));
const constants = source.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && (/^MOBILE_PROGRAMMATIC_.*_MS$/.test(declaration.name.text)
      || declaration.name.text === 'WAITING_FOR_ENTRY_BOOKMARK')
  ))
));
const compiled = ts.transpileModule([
  ...constants.map((node) => node.getText(source)),
  ...declarations.map((node) => node.getText(source)),
  `return { ${callbackNames.join(', ')} };`,
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const visibilityEffect = renderer!.body!.statements.find(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression) && node.expression.arguments[0]?.getText(source).includes('if (!historyPositioning)')) as ts.ExpressionStatement;
const visibilityCallback = (visibilityEffect.expression as ts.CallExpression).arguments[0].getText(source);
const visibilityCompiled = ts.transpileModule(`return (${visibilityCallback})();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(richContent: RichContentRuntime | null = new RichContentRuntime(), inspection?: ReturnType<typeof useProcessDisclosureViewport>) {
  const ref = <T>(current: T) => ({ current });
  const listContentLength = ref<number | undefined>(undefined);
  const listScroll = ref<number | undefined>(undefined);
  const nativeScrollTo = vi.fn();
  const listData = [{ key: 'saved', type: 'message', message: { role: 'user', content: 'Question' } }];
  const state = {
    onUserScrollBeginRef: ref<(() => void) | undefined>(undefined), releaseYieldingHome: vi.fn(),
    historyActiveRef: ref(true),
    historyPositioningRef: ref(true),
    nearBottomRef: ref(true), readingOlderRef: ref(false),
    focusedItemKeyRef: ref<string | null>(null),
    disclosureResizePendingRef: ref(new Map<string, { row: string; step: 'opening' | 'open' | 'closed' }>()),
    disclosureFollowSuspendedRef: ref(false),
    disclosureViewportRef: ref<scrollModel.MessageScrollMetrics | null>(null),
    inlineEditorCountRef: ref(0),
    isDraggingRef: ref(false), isMomentumScrollingRef: ref(false),
    pendingViewportExpandPreviousHeightRef: ref(0),
    historyTouchStartYRef: ref<number | null>(null), historyTouchTriggeredRef: ref(false),
    dragStartOffsetYRef: ref<number | null>(null), userScrollForOlderRef: ref(false), openedRowHoldsHistoryRef: ref(false), foldedAwayRef: ref(false),
    lastAutoLoadEarlierKeyRef: ref<string | null>(null),
    programmaticScrollGenerationRef: ref(0), programmaticScrollTimerRef: ref<unknown>(null),
    programmaticScrollInFlightRef: ref(false), programmaticAnimatedScrollInFlightRef: ref(false),
    programmaticScrollSettleAtRef: ref(0), mvcpSettleAtRef: ref(0),
    legendListScrollPendingRef: ref(false),
    historyPrependNativeMvcpDisabledRef: ref(false),
    tailFollowerRef: ref(null),
    initialAnchorDoneRef: ref(true),
    reopeningAnchorRef: ref<{ anchor: { key: string; viewportOffset: number }; expires: number; corrections: number; source?: 'turn-top' } | null>(null),
    loadNewerNearEnd: vi.fn(), requestLoadNewer: vi.fn(), loadingNewerRef: { current: false }, lastLoadNewerKeyRef: { current: null }, detachedReadingRef: { current: false }, detachedReading: false, previousWindowDetachedRef: { current: false },
    reopeningFrameRef: ref<number | null>(null),
    readingPositionActiveRef: ref(() => true),
    initialRevealAnimationRef: ref<{ stop: () => void } | null>({ stop: vi.fn() }),
    historyPrependTransactionRef: ref(null), nativeScrollEventSequenceRef: ref(0),
    historyAnchorVerifyFrameRef: ref<number | null>(null), queuedLoadEarlierRef: ref(false),
    acknowledgeCompanionReadRef: ref(vi.fn()),
    messageListVisibility: { viewportChanged() {} },
    shareSelectionActiveRef: ref(false),
    itemsForStructureRef: ref([]),
    entryBookmarkRef: ref(null), companionEntryReleasedRef: ref(false),
    readingTailRef: ref<{ clientId: string } | undefined>(undefined),
    scrollMetricsRef: ref({ contentHeight: 2000, offsetY: 1200, viewportHeight: 800 }),
  };
  const tailScroll = vi.fn((_options: { animated: boolean }) => {
    const metrics = state.scrollMetricsRef.current;
    metrics.offsetY = metrics.contentHeight - metrics.viewportHeight;
  });
  const processViewport = inspection ?? {
    inspecting: ref(false),
    scroll: vi.fn(),
    resume: vi.fn(() => { processViewport.inspecting.current = false; }),
  };
  const environment = {
    richContent,
    processViewport,
    listBottomPaddingRef: ref(0),
    opensAwayFromEndRef: { current: false }, listMetricsRef: ref({ footerSize: 0, headerSize: 0 }),
    remoteDeviceId: 'remote-device', scrollResetKey: 'session',
    readingPosition: { write: vi.fn() }, reopeningPosition: undefined,

    captureCurrentHistoryAnchor: vi.fn((): { key: string; viewportOffset: number } | null => null),
    getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 0),
    resolveMobileMessageHistoryAnchorOffset: vi.fn(() => 600),
    ...scrollModel, ...state, createMobileTailFollower, mobileDebugEnabled, mobileDebugLog,
    Platform: { OS: 'android' }, spacing,
    CANCEL_LEGEND_LIST_SCROLL_SENTINEL: {},
    sampleScrollDebug: createScrollDebugSampler(),
    initialRevealProgress: { setValue: vi.fn() }, setListRevealed: vi.fn(), setSilentTurnsRevealedAtRef: { current: vi.fn() },
    listRef: ref({
      getState: () => ({ scrollLength: state.scrollMetricsRef.current.viewportHeight, scroll: listScroll.current ?? state.scrollMetricsRef.current.offsetY,
        ...(listContentLength.current !== undefined ? { contentLength: listContentLength.current } : {}),
        data: [{ key: 'saved' }], sizeAtIndex: () => 1000 }),
      getNativeScrollRef: () => ({ scrollTo: nativeScrollTo }),
      scrollToEnd: tailScroll,
      scrollToIndex: vi.fn(),
      scrollToOffset: ({ offset, animated }: { offset: number; animated: boolean }) => {
        tailScroll({ animated });
        state.scrollMetricsRef.current.offsetY = offset;
      },
    }), bottomOverlayHeight: undefined,
    useRef: ref, useCallback: (callback: unknown) => callback, useStableCallback: (callback: unknown) => callback,
    usePositionBoundHandler: (_position: unknown, run: (event: unknown, isCurrentPosition: boolean) => void) => (
      (event: unknown) => run(event, true)
    ),
    listData, listDataRef: ref(listData), previousItemKeysRef: ref(listData.map(item => item.key)),
    attemptAutoLoadEarlier: vi.fn(), handoffHistoryPrependToUser: vi.fn(),
    scheduleHistoryPrependUserHandoffSettle: vi.fn(), scheduleQueuedLoadEarlierFlush: vi.fn(),
    scheduleAndroidHistoryPrependCommitCheck: vi.fn(), noteAndroidNativeMvcpActivity: vi.fn(),
    refreshPreviousUserTarget: vi.fn(), scheduleStickyShareCheck: vi.fn(),
    scheduleHistoryAnchorRestore: vi.fn(),
    cancelHistoryPrependTransaction: vi.fn(),
    setIsAwayFromBottom: vi.fn(), setHasNewMessages: vi.fn(), setPreviousUserTarget: vi.fn(),
  };
  const callbacks = new Function(...Object.keys(environment), compiled)(
    ...Object.values(environment),
  ) as Record<CallbackName, (...args: unknown[]) => void>;
  const scrollEvent = (
    offsetY: number, contentHeight = state.scrollMetricsRef.current.contentHeight, viewportHeight = 800,
  ) => ({ nativeEvent: {
    contentSize: { height: contentHeight },
    contentOffset: { y: offsetY }, layoutMeasurement: { height: viewportHeight },
  } });
  return {
    ...callbacks, state, listContentLength, listScroll, nativeScrollTo, tailScroll, scrollEvent, processViewport,
    setPositioning: (enabled: boolean) => {
      state.historyPositioningRef.current = enabled;
      const bindings = { ...environment, ...callbacks, historyPositioning: enabled };
      new Function(...Object.keys(bindings), visibilityCompiled)(...Object.values(bindings));
    },
    readingPosition: environment.readingPosition,
    captureCurrentHistoryAnchor: environment.captureCurrentHistoryAnchor,
    initialRevealProgress: environment.initialRevealProgress,
    setListRevealed: environment.setListRevealed,
    handleScrollEndDrag: (event = scrollEvent(state.scrollMetricsRef.current.offsetY)) => (
      callbacks.handleScrollEndDrag(event)
    ),
  };
}
const touch = (pageY = 400) => ({ nativeEvent: { pageY } });
const settle = () => vi.advanceTimersByTime(4000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal('cancelAnimationFrame', (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
});
afterEach(() => { setMobileDebugSink(undefined); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('notifies the session when the user drags the message list without history positioning', () => {
  const h = harness();
  const onUserScrollBegin = vi.fn();
  h.state.onUserScrollBeginRef.current = onUserScrollBegin;
  h.state.historyPositioningRef.current = false;

  h.handleScrollBeginDrag(h.scrollEvent(1200));

  expect(onUserScrollBegin).toHaveBeenCalledTimes(1);
});

describe('late native positioning after task reentry', () => {
  it.each(['touch', 'drag', 'momentum'] as const)('releases an interrupted %s when the task hides', (kind) => {
    const h = harness();
    if (kind === 'touch') h.handleHistoryTouchStart(touch());
    if (kind === 'drag') h.handleScrollBeginDrag(h.scrollEvent(1200));
    if (kind === 'momentum') h.handleMomentumScrollBegin();
    h.setPositioning(false);
    h.handleMomentumScrollBegin();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleHistoryTouchStart(touch());
    h.handleContentSize(382, 2600);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.setPositioning(true);
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1800);
    expect(h.state.nearBottomRef.current).toBe(true);
  });

  it('keeps deliberate history reading across a hidden interrupted gesture', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(500));
    h.setPositioning(false);
    h.handleContentSize(382, 2600);
    h.setPositioning(true);
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('recovers a native jump after the resize follower has already settled', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 110350, offsetY: 109681, viewportHeight: 669 };
    h.runStickToLatestVerify();
    settle();
    h.handleContentSize(382, 111130);
    settle();
    h.tailScroll.mockClear();
    h.handleScroll({ nativeEvent: { contentSize: { height: 111130 },
      contentOffset: { y: 73197.6667 }, layoutMeasurement: { height: 678 } } });
    settle();
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(110452);
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
    h.handleScroll({ nativeEvent: { contentSize: { height: 111130 },
      contentOffset: { y: 110452 }, layoutMeasurement: { height: 678 } } });
    settle();
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
  });

  it.each(['history', 'touch', 'hidden'] as const)('does not reclaim the viewport from %s', (owner) => {
    const h = harness();
    if (owner === 'history') { h.state.nearBottomRef.current = false; h.state.userScrollForOlderRef.current = true; }
    if (owner === 'touch') h.handleHistoryTouchStart(touch());
    if (owner === 'hidden') h.state.historyPositioningRef.current = false;
    h.handleScroll(h.scrollEvent(200));
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
});

describe('streaming follow yields to the reader', () => {
  it('restores process follow when the final downward samples are smaller than 1pt', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    let viewport!: ReturnType<typeof useProcessDisclosureViewport>;
    let h!: ReturnType<typeof harness>;
    function Screen() {
      viewport = useProcessDisclosureViewport(() => h.state.scrollMetricsRef.current, () => {
        h.state.nearBottomRef.current = false;
        h.state.userScrollForOlderRef.current = true;
      });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      act(() => root.render(createElement(Screen)));
      h = harness(undefined, viewport);
      h.state.scrollMetricsRef.current.offsetY = 1100;
      act(() => viewport.inspect(0));
      h.handleScrollBeginDrag(h.scrollEvent(1100));
      act(() => { for (const y of [1160, 1198.5]) h.handleScroll(h.scrollEvent(y)); });
      expect(viewport.inspecting.current).toBe(true);
      expect(h.state.nearBottomRef.current).toBe(false);
      act(() => { for (const y of [1199, 1200]) h.handleScroll(h.scrollEvent(y)); });
      expect(viewport.inspecting.current).toBe(false);
      expect(h.state.nearBottomRef.current).toBe(true);
      expect(h.state.userScrollForOlderRef.current).toBe(false);
      h.handleScrollEndDrag();
      h.handleContentSize(400, 2500);
      settle();
      expect(h.tailScroll).toHaveBeenCalled();
      expect(h.state.scrollMetricsRef.current.offsetY).toBe(1700);
    } finally { act(() => root.unmount()); }
  });

  it.each(['history', 'process'] as const)('preserves %s browsing through a layout-only tail sample', (owner) => {
    const h = harness();
    h.state.nearBottomRef.current = false;
    h.state.userScrollForOlderRef.current = owner === 'history';
    h.processViewport.inspecting.current = owner === 'process';
    h.state.scrollMetricsRef.current.offsetY = 900;
    h.handleScroll(h.scrollEvent(1200));
    h.handleContentSize(400, 2500);
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('defers rich content during a drag without preventing reader ownership', () => {
    const richContent = new RichContentRuntime();
    const h = harness(richContent);
    const render = vi.fn();
    richContent.request(render);
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    vi.advanceTimersByTime(150);
    h.handleScroll(h.scrollEvent(1100));
    expect(h.state.nearBottomRef.current).toBe(false);
    vi.advanceTimersByTime(179);
    expect(render).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(render).toHaveBeenCalledOnce();
  });
  it('preserves reader ownership without an Android rich content runtime', () => {
    const h = harness(null);
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1100));
    h.handleScrollEndDrag();
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('ignores scroll and content growth while its retained task is hidden', () => {
    const h = harness();
    h.state.historyActiveRef.current = false;
    h.state.historyPositioningRef.current = false;
    h.handleScroll(h.scrollEvent(50));
    h.handleContentSize(400, 2600);
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1200);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('finishes preload geometry before focus without publishing the offscreen position', () => {
    const h = harness();
    h.state.historyActiveRef.current = false;
    h.handleScroll(h.scrollEvent(700));
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(700);
    h.handleContentSize(400, 2600);
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1800);
    expect(h.setListRevealed).toHaveBeenCalledWith(true);
    const calls = h.tailScroll.mock.calls.length;
    h.state.historyActiveRef.current = true;
    h.runStickToLatestVerify();
    settle();
    expect(h.tailScroll).toHaveBeenCalledTimes(calls);
  });
  it('saves user movement during an older-page request and its final momentum sample', () => {
    const h = harness();
    h.state.readingOlderRef.current = true;
    h.state.isMomentumScrollingRef.current = true;
    h.captureCurrentHistoryAnchor.mockImplementation(() => ({
      key: 'long', viewportOffset: -h.state.scrollMetricsRef.current.offsetY,
    }));
    h.handleScroll(h.scrollEvent(600));
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'long', viewportOffset: -600 }, atEnd: false,
    });
    h.handleMomentumScrollEnd(h.scrollEvent(650));
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'long', viewportOffset: -650 }, atEnd: false,
    });
    h.readingPosition.write.mockClear();
    h.handleScroll(h.scrollEvent(900));
    expect(h.readingPosition.write).not.toHaveBeenCalled();
  });
  it.each([true, false])('ends bookmark correction after native acknowledgment (focused=%s)', (focused) => {
    const h = harness();
    h.state.historyActiveRef.current = focused;
    h.state.nearBottomRef.current = false;
    h.state.reopeningAnchorRef.current = {
      anchor: { key: 'saved', viewportOffset: -20 }, expires: Date.now() + 1500, corrections: 0,
    };
    h.state.initialRevealAnimationRef.current = null;
    h.handleScroll(h.scrollEvent(500));
    expect(h.state.reopeningAnchorRef.current).not.toBeNull();
    expect(h.state.releaseYieldingHome).not.toHaveBeenCalled();
    h.reconcileReopeningAnchor();
    h.handleScroll(h.scrollEvent(600));
    expect(h.state.reopeningAnchorRef.current).toBeNull();
    expect(h.state.releaseYieldingHome).toHaveBeenCalledTimes(focused ? 1 : 0);
    h.handleContentSize(400, 2600);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  const openAtReplyTop = () => {
    const h = harness();
    h.state.nearBottomRef.current = false;
    h.state.reopeningAnchorRef.current = {
      anchor: { key: 'saved', viewportOffset: 16 }, expires: Date.now() + 1500, corrections: 0, source: 'turn-top',
    };
    h.listScroll.current = 600;
    return h;
  };
  it('moves on to the reply top when the native list stops partway while the list model already counts as arrived', () => {
    const h = openAtReplyTop();
    h.handleScroll(h.scrollEvent(960));
    vi.advanceTimersByTime(32);
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(h.nativeScrollTo).toHaveBeenCalledExactlyOnceWith({ y: 600, animated: false });
    expect(h.state.releaseYieldingHome).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(600));
    settle();
    expect(h.state.releaseYieldingHome).toHaveBeenCalledOnce();
    expect(h.state.reopeningAnchorRef.current).toBeNull();
    expect(h.nativeScrollTo).toHaveBeenCalledOnce();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('lets the sidebar go once the wait finds the list already at the reply top', () => {
    const h = openAtReplyTop();
    h.handleScroll(h.scrollEvent(960));
    h.state.scrollMetricsRef.current.offsetY = 600;
    vi.advanceTimersByTime(32);
    expect(h.state.releaseYieldingHome).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(h.state.releaseYieldingHome).toHaveBeenCalledOnce();
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
  });
  it('does not scroll again when the native list reaches the reply top within the same frame', () => {
    const h = openAtReplyTop();
    h.handleScroll(h.scrollEvent(960));
    h.handleScroll(h.scrollEvent(600));
    settle();
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('does not scroll again when the position from before the jump is reported while the jump is still on its way', () => {
    const h = openAtReplyTop();
    h.handleScroll(h.scrollEvent(3000));
    vi.advanceTimersByTime(32);
    h.handleScroll(h.scrollEvent(1820));
    vi.advanceTimersByTime(32);
    h.handleScroll(h.scrollEvent(600));
    settle();
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
    expect(h.state.reopeningAnchorRef.current).toBeNull();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('gives up on a missed reply top when its time runs out during the wait', () => {
    const h = openAtReplyTop();
    vi.advanceTimersByTime(1470);
    h.handleScroll(h.scrollEvent(960));
    settle();
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
    expect(h.state.reopeningAnchorRef.current).toBeNull();
  });
  it.each(['before', 'after', 'a moment after'])('leaves the list where a finger lands %s it stops short of the reply top', (order) => {
    const h = openAtReplyTop();
    if (order === 'before') h.handleHistoryTouchStart(touch());
    h.handleScroll(h.scrollEvent(960));
    if (order === 'a moment after') {
      vi.advanceTimersByTime(32);
      h.handleHistoryTouchStart(touch());
    }
    if (order === 'after') h.handleHistoryTouchStart(touch());
    settle();
    expect(h.nativeScrollTo).not.toHaveBeenCalled();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  it('keeps reveal state settled after a delayed native stop value and keyboard rerenders', () => {
    const h = harness();
    const progress = { value: 0 };
    let revealed = false;
    h.initialRevealProgress.setValue.mockImplementation((value: number) => { progress.value = value; });
    h.setListRevealed.mockImplementation((value: boolean) => { revealed = value; });
    h.state.initialRevealAnimationRef.current!.stop = () => {
      setTimeout(() => { progress.value = 0; }, 1);
    };
    expect(revealed).toBe(false);
    h.revealPositionedHistory();
    expect(progress.value).toBe(1);
    expect(revealed).toBe(true);
    vi.advanceTimersByTime(1);
    expect(progress.value).toBe(0);
    for (const viewportHeight of [500, 912]) {
      h.state.scrollMetricsRef.current.viewportHeight = viewportHeight;
      h.handleContentSize(400, 2000);
      expect(revealed).toBe(true);
    }
  });
  it.each(['off', 'on', 'failed'])('preserves reader ownership with Debug recording %s', (recording) => {
    const sink = vi.fn(() => { if (recording === 'failed') throw new Error('storage unavailable'); });
    setMobileDebugSink(recording === 'off' ? undefined : sink);
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1180));
    h.handleScrollEndDrag();
    h.handleContentSize(400, 2500);
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
    expect(sink.mock.calls.length > 0).toBe(recording !== 'off');
  });

  it('reveals positioned history immediately once, cancelling the fallback before opacity changes', () => {
    const h = harness();
    const stop = h.state.initialRevealAnimationRef.current!.stop;
    h.scrollToEndProgrammatically(false);
    vi.advanceTimersByTime(64);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(h.initialRevealProgress.setValue).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.setListRevealed).toHaveBeenCalledExactlyOnceWith(true);
    expect(vi.mocked(stop).mock.invocationCallOrder[0]).toBeLessThan(h.initialRevealProgress.setValue.mock.invocationCallOrder[0]);
    h.handleContentSize(400, 2500);
    vi.advanceTimersByTime(300);
    expect(h.setListRevealed).toHaveBeenCalledTimes(1);
  });

  it('does not reveal a not-yet-started initial history from unrelated layout callbacks', () => {
    const h = harness();
    h.state.initialAnchorDoneRef.current = false;
    h.runStickToLatestVerify();
    vi.advanceTimersByTime(300);
    expect(h.initialRevealProgress.setValue).not.toHaveBeenCalled();
  });

  it('saves atEnd: true within bottom tolerance and records the source tail only for genuine history scroll', () => {
    const h = harness();
    h.state.readingTailRef.current = { clientId: 'latest' };
    h.captureCurrentHistoryAnchor.mockReturnValue({ key: 'older', viewportOffset: -12 });
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1160));
    h.handleScrollEndDrag();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'older', viewportOffset: -12 },
      atEnd: true,
    });
    h.handleScrollBeginDrag(h.scrollEvent(1160));
    h.handleScroll(h.scrollEvent(400));
    h.handleScrollEndDrag();
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'older', viewportOffset: -12 },
      atEnd: false,
      readingTail: { clientId: 'latest' },
    });
  });
  it('saves the reading anchor when content grows after a near-bottom drag without another scroll', () => {
    const h = harness();
    h.state.readingTailRef.current = { clientId: 'latest' };
    h.captureCurrentHistoryAnchor.mockReturnValue({ key: 'older', viewportOffset: -12 });
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1160));
    h.handleScrollEndDrag();
    expect(h.readingPosition.write.mock.lastCall?.[0]).toMatchObject({ atEnd: true });

    h.handleContentSize(400, 2200);
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'older', viewportOffset: -12 },
      atEnd: false,
      readingTail: { clientId: 'latest' },
    });
  });

  it.each([1196, 1180].flatMap((offset) => ['missing', 'before-verify', 'after-verify'].map((end) => ({ offset, end }))))(
    'releases a cancelled drag at $offset with end event $end', ({ offset, end }) => {
      const h = harness();
      h.handleHistoryTouchStart(touch());
      h.handleScrollBeginDrag(h.scrollEvent(1200));
      h.handleScroll(h.scrollEvent(end === 'missing' ? offset : 1196));
      h.handleContentSize(400, 2500);
      h.handleHistoryTouchCancel();
      h.handleHistoryTouchCancel();
      if (end === 'after-verify') {
        settle();
        expect(h.tailScroll).toHaveBeenCalledTimes(1);
        h.tailScroll.mockClear();
      }
      if (end !== 'missing') h.handleScrollEndDrag(h.scrollEvent(offset));
      settle();
      expect(h.state.nearBottomRef.current).toBe(offset === 1196);
      expect(h.tailScroll).toHaveBeenCalledTimes(offset === 1196 ? 1 : 0);
      expect(h.state.isDraggingRef.current).toBe(false);
      if (end !== 'missing') expect(h.state.dragStartOffsetYRef.current).toBeNull();
    },
  );

  it('consumes a late final sample even after a no-op cancellation verification', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleHistoryTouchCancel();
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScrollEndDrag(h.scrollEvent(1180));
    h.handleContentSize(400, 2500);
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('ignores layout corrections after cancel but consumes the final drag sample', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleContentSize(400, 2500);
    h.handleHistoryTouchCancel();
    h.handleScroll(h.scrollEvent(900));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleScrollEndDrag(h.scrollEvent(1180));
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it.each(['end', 'index'])('discards the cancelled drag sample when explicit %s takes over', (target) => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleHistoryTouchCancel();
    if (target === 'end') h.scrollToBottom();
    else h.scrollToIndexProgrammatically(10, 0.45);
    h.handleScrollEndDrag(h.scrollEvent(1180));
    expect(h.state.nearBottomRef.current).toBe(true);
    if (target === 'end') expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it('keeps the cancelled drag sample through automatic offset compensation', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleHistoryTouchCancel();
    h.scrollToOffsetProgrammatically(900, false);
    h.handleScroll(h.scrollEvent(900));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleScrollEndDrag(h.scrollEvent(1180));
    expect(h.state.nearBottomRef.current).toBe(false);
  });

  it('can return to the bottom in the final drag sample after cancellation', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1180));
    h.handleHistoryTouchCancel();
    h.handleScrollEndDrag(h.scrollEvent(1200));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleContentSize(400, 2500);
    settle();
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
  });

  it('allows native scrolling to take ownership after Android cancels the JS touch', () => {
    const h = harness();
    h.handleHistoryTouchStart(touch());
    h.handleHistoryTouchCancel();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleContentSize(400, 2500);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(1180));
    h.handleScrollEndDrag();
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('waits for independently reported momentum after cancelling a touch', () => {
    const h = harness();
    h.handleHistoryTouchStart(touch());
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleMomentumScrollBegin();
    h.handleHistoryTouchCancel();
    h.handleContentSize(400, 2500);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleMomentumScrollEnd();
    settle();
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
  });

  it('keeps an active drag when another finger touches the list', () => {
    const h = harness();
    h.handleHistoryTouchStart(touch());
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleHistoryTouchStart(touch());
    h.handleContentSize(400, 2500);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(1180));
    h.handleHistoryTouchEnd(touch());
    h.handleScrollEndDrag();
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves an explicit animated jump when touchEnd precedes onPress: %s', (releaseFirst) => {
    const h = harness();
    h.state.nearBottomRef.current = false;
    h.state.scrollMetricsRef.current.offsetY = 300;
    h.tailScroll.mockImplementation(() => {});
    h.handleHistoryTouchStart(touch());
    if (releaseFirst) h.handleHistoryTouchEnd(touch());
    h.scrollToBottom();
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
    if (!releaseFirst) h.handleHistoryTouchEnd(touch());
    h.handleContentSize(400, 2200);
    const remaining = h.state.programmaticScrollSettleAtRef.current - Date.now();
    vi.advanceTimersByTime(remaining - 1);
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
    h.handleScroll(h.scrollEvent(1400));
    settle();
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it('lets a new upward drag interrupt verification after an explicit animated jump', () => {
    const h = harness();
    h.scrollToBottom();
    h.handleHistoryTouchStart(touch());
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1180));
    h.handleContentSize(400, 2200);
    h.handleHistoryTouchEnd(touch(420));
    h.handleScrollEndDrag();
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it('allows an upward drag to unpin while content grows before the first scroll event', () => {
    const h = harness();
    h.handleHistoryTouchStart(touch());
    h.handleContentSize(400, 2040);
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleContentSize(400, 2080);
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(1180));
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleHistoryTouchEnd(touch(420));
    h.handleScrollEndDrag();
    h.handleMomentumScrollBegin();
    h.handleContentSize(400, 2200);
    h.handleMomentumScrollEnd();
    settle();
    h.handleContentSize(400, 2240);
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.scrollToBottom();
    expect(h.tailScroll).toHaveBeenLastCalledWith({ animated: true });
  });

  it.each(['handleHistoryTouchEnd', 'handleHistoryTouchCancel'] as const)(
    'catches up after %s when output ended during a stationary touch', (release) => {
      const h = harness();
      h.handleHistoryTouchStart(touch());
      h.handleContentSize(400, 2300);
      settle();
      expect(h.tailScroll).not.toHaveBeenCalled();
      h[release](touch());
      settle();
      expect(h.tailScroll).toHaveBeenCalledTimes(1);
      expect(h.state.scrollMetricsRef.current.offsetY).toBe(1500);
    },
  );

  it.each([1196, 1194, 1192, 1190])('applies the cumulative drag threshold to a trailing offset of %i after large growth', (trailingOffset) => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleContentSize(400, 2500);
    h.handleScrollEndDrag(h.scrollEvent(trailingOffset));
    h.handleScroll(h.scrollEvent(trailingOffset));
    expect(h.state.nearBottomRef.current).toBe(trailingOffset >= 1192);
    settle();
    if (trailingOffset < 1192) {
      expect(h.tailScroll).not.toHaveBeenCalled();
      return;
    }
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
    h.handleScroll(h.scrollEvent(1700));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleContentSize(400, 2540);
    expect(h.tailScroll).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('unpins a trailing drag across momentum-start ordering: %s', (momentumFirst) => {
    const h = harness();
    h.handleHistoryTouchStart(touch());
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleHistoryTouchEnd(touch());
    h.handleScrollEndDrag(h.scrollEvent(1190));
    if (momentumFirst) h.handleMomentumScrollBegin();
    h.handleScroll(h.scrollEvent(1190));
    if (!momentumFirst) h.handleMomentumScrollBegin();
    h.handleMomentumScrollEnd();
    h.handleContentSize(400, 2500);
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('retires a completed drag after a no-op release verification', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1200));
    h.handleScrollEndDrag();
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(1190));
    h.handleContentSize(400, 2500);
    settle();
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
  });

  it.each([1180, 900])('preserves a short drag through a post-release layout correction to %i', (offset) => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleContentSize(400, 2500);
    h.handleScrollEndDrag(h.scrollEvent(1196));
    h.handleScroll(h.scrollEvent(offset));
    expect(h.state.nearBottomRef.current).toBe(true);
    settle();
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: false });
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1700);
  });

  it('can unpin again after returning to the bottom within the same drag', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1180));
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleScroll(h.scrollEvent(1200));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleScroll(h.scrollEvent(1180));
    expect(h.state.nearBottomRef.current).toBe(false);
  });

  it('forgets the previous drag when an explicit command owns native scroll events', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleScrollEndDrag();
    h.scrollToBottom();
    h.handleScroll(h.scrollEvent(1190));
    expect(h.state.nearBottomRef.current).toBe(true);
  });

  it('measures a new drag from its own starting offset', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleScrollEndDrag();
    h.handleHistoryTouchStart(touch());
    h.handleScrollBeginDrag(h.scrollEvent(1196));
    h.handleScroll(h.scrollEvent(1190));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleScroll(h.scrollEvent(1186));
    expect(h.state.nearBottomRef.current).toBe(false);
  });

  it('pauses already queued verification and waits for momentum to end before catching up', () => {
    const h = harness();
    h.state.scrollMetricsRef.current.contentHeight = 2200;
    h.runStickToLatestVerify();
    h.handleHistoryTouchStart(touch());
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleHistoryTouchEnd(touch());
    h.handleMomentumScrollBegin();
    h.handleContentSize(400, 2300);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleMomentumScrollEnd();
    settle();
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
  });

  it('keeps the drag dead zone authoritative when the tail grows beyond the distance threshold', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleContentSize(400, 2500);
    h.handleScroll(h.scrollEvent(1194));
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleScroll(h.scrollEvent(1190));
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleScrollEndDrag();
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('still unpins a real momentum fling after a short drag', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1196));
    h.handleScrollEndDrag();
    h.handleMomentumScrollBegin();
    h.handleScroll(h.scrollEvent(900));
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleContentSize(400, 2500);
    h.handleMomentumScrollEnd();
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('blocks a previously scheduled circuit recovery while the finger owns the viewport', () => {
    const h = harness();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 12; i++) h.handleContentSize(400, i % 2 ? 2100 : 2200);
    expect(console.warn).toHaveBeenCalledTimes(1);
    h.tailScroll.mockClear();
    h.handleHistoryTouchStart(touch());
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    h.handleHistoryTouchEnd(touch());
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1300);
  });

  it('does not resume tail follow while a history page owns the anchor', () => {
    const h = harness();
    h.state.readingOlderRef.current = true;
    h.state.nearBottomRef.current = false;
    h.handleHistoryTouchStart(touch());
    h.handleContentSize(400, 2500);
    h.handleHistoryTouchEnd(touch());
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('reveals an Android history at the native end when the virtual height includes the last row gap', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 1702.48, offsetY: 788.19, viewportHeight: 914.29 };
    h.listContentLength.current = 1718.375;
    h.runStickToLatestVerify();
    vi.advanceTimersByTime(64);
    expect(h.tailScroll).not.toHaveBeenCalled();
    expect(h.setListRevealed).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('recovers when a delayed short-layout onScroll arrives after LegendList has already expanded', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 141834, offsetY: 140878, viewportHeight: 956 };
    h.listContentLength.current = 141834 + spacing.lg;
    h.handleScroll({ nativeEvent: { contentSize: { height: 18618 },
      contentOffset: { y: 17662 }, layoutMeasurement: { height: 956 } } });
    settle();
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.tailScroll).toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(140878);
  });

  function readHistory(contentHeight: number, viewportHeight: number, offsetY: number) {
    const h = harness();
    const end = contentHeight - viewportHeight;
    h.state.scrollMetricsRef.current = { contentHeight, offsetY: end, viewportHeight };
    h.handleScrollBeginDrag(h.scrollEvent(end, contentHeight, viewportHeight));
    h.handleScrollEndDrag(h.scrollEvent(offsetY, contentHeight, viewportHeight));
    expect(h.state.nearBottomRef.current).toBe(false);
    return h;
  }

  it.each([
    { order: ['layout', 'scroll', 'content'], listHeight: 3400 },
    { order: ['scroll', 'layout', 'content'], listHeight: 3400 },
    { order: ['content', 'layout', 'scroll'], listHeight: 3400 },
    { order: ['layout', 'content'], listHeight: 2400 },
    { order: ['layout', 'stale', 'scroll', 'content'], listHeight: 3400 },
    { order: ['layout', 'content', 'stale', 'scroll'], listHeight: 2400 },
  ] as const)('keeps history reading through reflow ($order)', ({ order, listHeight }) => {
    const h = readHistory(2400, 420, 1680);
    h.listContentLength.current = listHeight;
    const events = {
      layout: () => h.handleListLayout({ nativeEvent: { layout: { height: 800 } } }),
      scroll: () => h.handleScroll(h.scrollEvent(1680, 3400)),
      stale: () => h.handleScroll(h.scrollEvent(1600, 2400)),
      content: () => h.handleContentSize(390, 3400),
    };
    for (const event of order) events[event]();
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1680);
    expect(h.state.userScrollForOlderRef.current).toBe(true);
  });

  it.each([
    { gap: scrollModel.MOBILE_FOLLOW_REPIN_END_TOLERANCE, repin: true },
    { gap: scrollModel.MOBILE_FOLLOW_REPIN_END_TOLERANCE + 1, repin: false },
  ])('excludes the Android last row spacing from a $gap pt gap after viewport expansion', ({ gap, repin }) => {
    const h = readHistory(2400, 420, 1680);
    h.listContentLength.current = 2400 + spacing.lg + gap;
    h.handleListLayout({ nativeEvent: { layout: { height: 800 } } });
    h.handleScroll(h.scrollEvent(1600, 2400));
    expect(h.state.nearBottomRef.current).toBe(repin);
    expect(h.state.userScrollForOlderRef.current).toBe(!repin);
  });

  it('accepts a real clamp after a delayed short list sample', () => {
    const h = readHistory(2400, 420, 1680);
    h.listContentLength.current = 2400;
    h.handleListLayout({ nativeEvent: { layout: { height: 800 } } });
    h.handleScroll(h.scrollEvent(1200, 2000));
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleScroll(h.scrollEvent(1600, 2400));
    h.handleContentSize(390, 2500);
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1700);
    expect(h.state.userScrollForOlderRef.current).toBe(false);
  });

  it.each(['layout-first', 'content-first'])('keeps a 300pt tail gap when content and viewport grow equally (%s)', (order) => {
    const h = readHistory(1800, 500, 1000);
    if (order === 'content-first') h.handleContentSize(390, 2100);
    h.handleListLayout({ nativeEvent: { layout: { height: 800 } } });
    expect(h.state.nearBottomRef.current).toBe(false);
    if (order === 'layout-first') h.handleContentSize(390, 2100);
    h.handleContentSize(390, 2200);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1000);
  });

  it.each(['button', 'drag'])('waits for a return to the end by %s when layout alone matches the tail', (action) => {
    const h = readHistory(1800, 500, 1000);
    h.handleListLayout({ nativeEvent: { layout: { height: 800 } } });
    settle();
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleContentSize(390, 1900);
    expect(h.tailScroll).not.toHaveBeenCalled();
    if (action === 'button') h.scrollToBottom(false);
    else {
      h.handleScrollBeginDrag(h.scrollEvent(1000));
      h.handleScrollEndDrag(h.scrollEvent(1100));
    }
    h.handleContentSize(390, 2000);
    settle();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1200);
    expect(h.state.userScrollForOlderRef.current).toBe(false);
  });

  it.each(['layout-first', 'scroll-first'] as const)('re-pins follow when keyboard dismissal clamps back to the end (%s)', (order) => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 142106, offsetY: 141498, viewportHeight: 608 };
    h.handleScrollBeginDrag({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141498 }, layoutMeasurement: { height: 608 } } });
    h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141456 }, layoutMeasurement: { height: 608 } } });
    h.handleScrollEndDrag({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141456 }, layoutMeasurement: { height: 608 } } });
    expect(h.state.nearBottomRef.current).toBe(false);
    if (order === 'layout-first') {
      h.handleListLayout({ nativeEvent: { layout: { height: 956 } } });
      h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141150 }, layoutMeasurement: { height: 956 } } });
    } else {
      h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141150 }, layoutMeasurement: { height: 956 } } });
      h.handleListLayout({ nativeEvent: { layout: { height: 956 } } });
    }
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.state.userScrollForOlderRef.current).toBe(false);
    h.tailScroll.mockClear();
    h.handleContentSize(440, 142800);
    settle();
    expect(h.tailScroll).toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(141844);
  });

  it.each([
    { order: 'layout-first', finalOffset: 141150, follows: true },
    { order: 'scroll-first', finalOffset: 141150, follows: true },
    { order: 'layout-first', finalOffset: 140000, follows: false },
  ])('checks the tail at drag release ($order, follows=$follows)', ({ order, finalOffset, follows }) => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 142106, offsetY: 141498, viewportHeight: 608 };
    h.handleScrollBeginDrag({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141498 }, layoutMeasurement: { height: 608 } } });
    h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141456 }, layoutMeasurement: { height: 608 } } });
    expect(h.state.nearBottomRef.current).toBe(false);
    const tailSample = { nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141150 }, layoutMeasurement: { height: 956 } } };
    if (order === 'layout-first') h.handleListLayout({ nativeEvent: { layout: { height: 956 } } });
    h.handleScroll(tailSample);
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleScrollEndDrag({ nativeEvent: { ...tailSample.nativeEvent, contentOffset: { y: finalOffset } } });
    h.handleContentSize(440, 142800);
    settle();
    expect(h.state.nearBottomRef.current).toBe(follows);
    expect(h.state.userScrollForOlderRef.current).toBe(!follows);
    expect(h.tailScroll.mock.calls.length > 0).toBe(follows);
  });

  it('keeps deliberate history position unpinned when keyboard dismissal does not reach the end', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 142106, offsetY: 141498, viewportHeight: 608 };
    h.handleScrollBeginDrag({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 141498 }, layoutMeasurement: { height: 608 } } });
    h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 140000 }, layoutMeasurement: { height: 608 } } });
    h.handleScrollEndDrag({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 140000 }, layoutMeasurement: { height: 608 } } });
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleListLayout({ nativeEvent: { layout: { height: 956 } } });
    h.handleScroll({ nativeEvent: { contentSize: { height: 142106 }, contentOffset: { y: 140000 }, layoutMeasurement: { height: 956 } } });
    expect(h.state.nearBottomRef.current).toBe(false);
    h.handleContentSize(440, 142800);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });

  it('stays pinned through a bottom overscroll drag bounce back to the tail edge', () => {
    const h = harness();
    h.handleScrollBeginDrag(h.scrollEvent(1240));
    h.handleScroll(h.scrollEvent(1210));
    h.handleScrollEndDrag(h.scrollEvent(1200));
    expect(h.state.nearBottomRef.current).toBe(true);
    h.handleContentSize(400, 2500);
    settle();
    expect(h.tailScroll).toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(1700);
  });
});
