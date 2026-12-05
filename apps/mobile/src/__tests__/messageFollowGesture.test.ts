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

// Execute the production callbacks without mounting Markdown/media/native views. Unlike source
// assertions, this harness interleaves touch, native scroll, content-size, timers and frame delivery.
const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderer = source.statements.find((node): node is ts.FunctionDeclaration => (
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageRenderer'
));
const callbackNames = [
  'markProgrammaticScroll', 'clearProgrammaticScroll', 'markMobileMvcpSettle',
  'isUserControllingScroll', 'revealPositionedHistory', 'getTailFollower', 'scrollToEndProgrammatically', 'runStickToLatestVerify',
  'repinAfterViewportExpand',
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
    ts.isIdentifier(declaration.name) && callbackNames.includes(declaration.name.text as CallbackName)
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
  const state = {
    historyActiveRef: ref(true),
    historyPositioningRef: ref(true),
    nearBottomRef: ref(true), readingOlderRef: ref(false),
    inlineEditorCountRef: ref(0),
    isDraggingRef: ref(false), isMomentumScrollingRef: ref(false),
    pendingViewportExpandPreviousHeightRef: ref(0),
    historyTouchStartYRef: ref<number | null>(null), historyTouchTriggeredRef: ref(false),
    dragStartOffsetYRef: ref<number | null>(null), userScrollForOlderRef: ref(false),
    lastAutoLoadEarlierKeyRef: ref<string | null>(null),
    programmaticScrollGenerationRef: ref(0), programmaticScrollTimerRef: ref<unknown>(null),
    programmaticScrollInFlightRef: ref(false), programmaticAnimatedScrollInFlightRef: ref(false),
    programmaticScrollSettleAtRef: ref(0), mvcpSettleAtRef: ref(0),
    tailFollowerRef: ref(null),
    initialAnchorDoneRef: ref(true),
    reopeningAnchorRef: ref<{ anchor: { key: string; viewportOffset: number }; expires: number; corrections: number } | null>(null),
    reopeningFrameRef: ref<number | null>(null),
    readingPositionActiveRef: ref(() => true),
    initialRevealAnimationRef: ref<{ stop: () => void } | null>({ stop: vi.fn() }),
    historyPrependTransactionRef: ref(null), nativeScrollEventSequenceRef: ref(0),
    historyAnchorVerifyFrameRef: ref<number | null>(null), queuedLoadEarlierRef: ref(false),
    // Companion receipt behavior is covered by the mounted MessageRenderer tests.
    acknowledgeCompanionReadRef: ref(vi.fn()),
    messageListVisibility: { viewportChanged() {} },
    shareSelectionActiveRef: ref(false),
    itemsForStructureRef: ref([]),
    entryBookmarkRef: ref(null),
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
    remoteDeviceId: 'remote-device', scrollResetKey: 'session',
    readingPosition: { write: vi.fn() }, reopeningPosition: undefined,

    captureCurrentHistoryAnchor: vi.fn((): { key: string; viewportOffset: number } | null => null),
    getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 0),
    resolveMobileMessageHistoryAnchorOffset: vi.fn(() => 600),
    ...scrollModel, ...state, createMobileTailFollower, mobileDebugEnabled, mobileDebugLog,
    Platform: { OS: 'android' }, spacing,
    sampleScrollDebug: createScrollDebugSampler(),
    initialRevealProgress: { setValue: vi.fn() }, setListRevealed: vi.fn(),
    listRef: ref({
      getState: () => ({ scrollLength: 800, scroll: state.scrollMetricsRef.current.offsetY,
        ...(listContentLength.current !== undefined ? { contentLength: listContentLength.current } : {}),
        data: [{ key: 'saved' }], sizeAtIndex: () => 1000 }),
      scrollToEnd: tailScroll,
      scrollToIndex: vi.fn(),
      scrollToOffset: ({ offset, animated }: { offset: number; animated: boolean }) => {
        tailScroll({ animated });
        state.scrollMetricsRef.current.offsetY = offset;
      },
    }), bottomOverlayHeight: undefined,
    useCallback: (callback: unknown) => callback,
    attemptAutoLoadEarlier: vi.fn(), handoffHistoryPrependToUser: vi.fn(),
    scheduleHistoryPrependUserHandoffSettle: vi.fn(), scheduleQueuedLoadEarlierFlush: vi.fn(),
    refreshPreviousUserTarget: vi.fn(), scheduleStickyShareCheck: vi.fn(),
    scheduleHistoryAnchorRestore: vi.fn(), restoreHistoryAnchorOnce: vi.fn(),
    cancelHistoryPrependTransaction: vi.fn(),
    setIsAwayFromBottom: vi.fn(), setHasNewMessages: vi.fn(), setPreviousUserTarget: vi.fn(),
  };
  const callbacks = new Function(...Object.keys(environment), compiled)(
    ...Object.values(environment),
  ) as Record<CallbackName, (...args: unknown[]) => void>;
  const scrollEvent = (offsetY: number) => ({ nativeEvent: {
    contentSize: { height: state.scrollMetricsRef.current.contentHeight },
    contentOffset: { y: offsetY }, layoutMeasurement: { height: 800 },
  } });
  return {
    ...callbacks, state, listContentLength, tailScroll, scrollEvent, processViewport,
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

describe('late native positioning after task reentry', () => {
  it.each(['touch', 'drag', 'momentum'] as const)('releases an interrupted %s when the task hides', (kind) => {
    const h = harness();
    if (kind === 'touch') h.handleHistoryTouchStart(touch());
    if (kind === 'drag') h.handleScrollBeginDrag(h.scrollEvent(1200));
    if (kind === 'momentum') h.handleMomentumScrollBegin();
    h.setPositioning(false);
    // Late native begin callbacks from the detached surface cannot reacquire it.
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
    // The native size anchor lands after onContentSizeChange and its verifier.
    // No more content-size/layout event follows this scroll sample.
    h.handleScroll({ nativeEvent: { contentSize: { height: 111130 },
      contentOffset: { y: 73197.6667 }, layoutMeasurement: { height: 678 } } });
    settle();
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(110452);
    expect(h.tailScroll).toHaveBeenCalledTimes(1);
    // The correction acknowledgement must not start another scroll cycle.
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
  // Unit / #9249 r4500877064: actual hook + production handleScroll. The old
  // harness only mocked inspection and never reached the tail with sub-1pt steps.
  // 2000/800 range, inspect at1100, then1160->1198.5->1199->1200 must restore
  // follow so later2500pt content remains visible, without an explicit jump.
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

  // A layout-only tail sample cannot relinquish an existing browse intent. This executes
  // the production callback instead of asserting its historyBrowseIntent source expression.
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
    h.handleScroll(h.scrollEvent(900)); // Layout-only event during prepend.
    expect(h.readingPosition.write).not.toHaveBeenCalled();
  });
  it.each([true, false])('ends bookmark correction after native acknowledgment (focused=%s)', (focused) => {
    const h = harness();
    h.state.historyActiveRef.current = focused;
    h.state.nearBottomRef.current = false;
    h.state.reopeningAnchorRef.current = {
      anchor: { key: 'saved', viewportOffset: -20 }, expires: Date.now() + 1500, corrections: 0,
    };
    // Reveal timeout is not proof of positioning, and must not block later acknowledgment.
    h.state.initialRevealAnimationRef.current = null;
    h.handleScroll(h.scrollEvent(500));
    expect(h.state.reopeningAnchorRef.current).not.toBeNull();
    h.reconcileReopeningAnchor(); // A correction is already queued before native acknowledgment.
    h.handleScroll(h.scrollEvent(600));
    expect(h.state.reopeningAnchorRef.current).toBeNull();
    h.handleContentSize(400, 2600);
    settle();
    expect(h.tailScroll).not.toHaveBeenCalled();
  });
  // Native visibility is exercised by the mounted renderer regression in
  // messageSourceLabelsRender; a scalar opacity expression cannot prove it.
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
    expect(progress.value).toBe(0); // Native completion delivers its old hidden value.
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
    // Small upward drag (40px from bottom) unpins live streaming, but stays within bottom bookmark tolerance.
    h.handleScrollBeginDrag(h.scrollEvent(1200));
    h.handleScroll(h.scrollEvent(1160));
    h.handleScrollEndDrag();
    expect(h.state.nearBottomRef.current).toBe(false);
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'older', viewportOffset: -12 },
      atEnd: true,
    });
    // Scrolling genuinely up into history (800px from bottom) records a bookmark with a source tail.
    h.handleScrollBeginDrag(h.scrollEvent(1160));
    h.handleScroll(h.scrollEvent(400));
    h.handleScrollEndDrag();
    expect(h.readingPosition.write).toHaveBeenLastCalledWith({
      anchor: { key: 'older', viewportOffset: -12 },
      atEnd: false,
      readingTail: { clientId: 'latest' },
    });
  });
  // PR #14561: the scroll-only cases miss an image resize with no native scroll.
  // Unit: size growth alone must turn the provisional near-bottom save into a bookmark.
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
    // Native animation has not landed yet; command dispatch does not acknowledge its offset.
    h.tailScroll.mockImplementation(() => {});
    h.handleHistoryTouchStart(touch());
    if (releaseFirst) h.handleHistoryTouchEnd(touch());
    h.scrollToBottom();
    expect(h.tailScroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
    if (!releaseFirst) h.handleHistoryTouchEnd(touch());
    h.handleContentSize(400, 2200);
    const remaining = h.state.programmaticScrollSettleAtRef.current - Date.now();
    vi.advanceTimersByTime(remaining - 1);
    // Releasing the button and receiving new content must not truncate the animation.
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
    // End-drag carries the final offset even when the matching onScroll is delivered later.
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
    // MVCP may correct the visible anchor before the release verifier runs.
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

  // Android entry trace, unit/jsdom: the native viewport was already at its end, but the
  // virtual height retained one removed row gap. Unlike the stale-scroll case below, this
  // exact input must reveal the history without issuing a corrective scroll.
  it('reveals an Android history at the native end when the virtual height includes the last row gap', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 1702.48, offsetY: 788.19, viewportHeight: 914.29 };
    h.listContentLength.current = 1718.375;
    h.runStickToLatestVerify();
    vi.advanceTimersByTime(64);
    expect(h.tailScroll).not.toHaveBeenCalled();
    expect(h.setListRevealed).toHaveBeenCalledExactlyOnceWith(true);
  });

  // 测试价值：复现日志中滞后短列表 onScroll(ch=18618, oy=17662) 覆写 scrollMetricsRef 后
  // LegendList 已恢复真实高度(141834)的场景，确认 tailFollower 不假收敛并补滚到底，tier unit/jsdom。
  it('recovers when a delayed short-layout onScroll arrives after LegendList has already expanded', () => {
    const h = harness();
    h.state.scrollMetricsRef.current = { contentHeight: 141834, offsetY: 140878, viewportHeight: 956 };
    h.listContentLength.current = 141834 + spacing.lg;
    // Delayed native scroll sample from a transient short-list frame clamps offsetY to 17662.
    h.handleScroll({ nativeEvent: { contentSize: { height: 18618 },
      contentOffset: { y: 17662 }, layoutMeasurement: { height: 956 } } });
    settle();
    expect(h.state.nearBottomRef.current).toBe(true);
    expect(h.tailScroll).toHaveBeenCalled();
    expect(h.state.scrollMetricsRef.current.offsetY).toBe(140878);
  });

  // 测试价值：复现日志中键盘弹起(vh=608)微滑收键盘解除 nearBottom，随后视口扩大到 956 把列表贴回
  // 底端(dist=0)的场景；确认贴底时自动恢复 nearBottom 且后续新消息正常跟底，而真正翻看旧消息时仍保持解除，tier unit/jsdom。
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

  // Unit regression for PR #12757: native layout and scroll can report keyboard
  // dismissal in either order while a drag owns the list. The release sample
  // must restore follow only when the reader actually ends at the new tail.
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
    // The keyboard dismissal arrives before endDrag. The final sample is already clamped to
    // the expanded viewport's tail, but the active drag must defer repinning until release.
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

  // 测试价值：复现日志中底部过滚区(offsetY > endOffset)拖动回弹到 dist=0 时误解除跟随的问题，tier unit/jsdom。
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
