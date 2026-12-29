import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMobileHistoryAnchorSettled, mobileHistoryAnchorCorrectionStatus } from '@/session/messageHistoryAnchor';
import { MOBILE_ANCHOR_VERIFY_TOLERANCE, shouldAutoLoadEarlier } from '@/session/messageScroll';
import { callbackExpression } from './fixtures/callbackExpression';

const source = ts.createSourceFile('renderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callbackSource = '';
let progressKeySource = '';
let anchorRestoreSource = '';
const pagingCallbacks = new Map<string, string>();
function visit(node: ts.Node) {
  const callback = ts.isVariableDeclaration(node) ? callbackExpression(node.initializer) : undefined;
  if (ts.isVariableDeclaration(node) && callback
    && ['requestLoadNewer', 'loadNewerNearEnd', 'requestLoadEarlier', 'flushQueuedLoadEarlier', 'scheduleQueuedLoadEarlierFlush', 'releaseAndroidPrependViewportOwnership', 'handoffHistoryPrependToUser', 'scheduleHistoryPrependUserHandoffSettle', 'maybeFinishHistoryPrependTransaction', 'finishHistoryPrependTransaction'].includes(node.name.getText(source))) {
    pagingCallbacks.set(node.name.getText(source), callback.getText(source));
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'attemptAutoLoadEarlier'
    && callback) {
    callbackSource = callback.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'scheduleHistoryAnchorRestore'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    anchorRestoreSource = node.initializer.arguments[0].getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'historyProgressKey'
    && node.initializer) {
    progressKeySource = node.initializer.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);

function fixture() {
  const requestLoadEarlier = vi.fn();
  const bindings = {
    historyActiveRef: { current: true },
    historyPositioningRef: { current: true },
    onLoadEarlier: () => {},
    readingOlderRef: { current: false },
    queuedLoadEarlierRef: { current: false },
    userScrollForOlderRef: { current: false },
    openedRowHoldsHistoryRef: { current: false },
    listRevealed: true,
    detachedReading: false,
    initialHistoryAutofillRemainingRef: { current: 3 },
    regroupedHistoryContinuationRef: { current: false },
    firstItemKey: 'local-notice',
    loadEarlierProgressKey: 'host-80' as string | null,
    lastAutoLoadEarlierKeyRef: { current: null as string | null },
    listRef: { current: { getState: () => ({ isAtEnd: true, isAtStart: true, isNearStart: true }) } },
    loadEarlierAction: { visible: true, disabled: false },
    reopeningAnchorRef: { current: null as { source?: string } | null },
    programmaticScrollInFlightRef: { current: false },
    focusedItemKeyRef: { current: null as string | null },
    shouldAutoLoadEarlier,
    requestLoadEarlier,
  };
  const attempt = () => {
    if (!callbackSource || !progressKeySource) throw new Error('Missing production paging code');
    const compiled = ts.transpileModule(`const historyProgressKey = ${progressKeySource};
const callback = ${callbackSource};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function(...Object.keys(bindings), `${compiled}\nreturn callback;`)(...Object.values(bindings))();
  };
  return { bindings, attempt, requestLoadEarlier };
}

describe('history autofill production callback', () => {
  it('pauses hidden retained lists without consuming the paging budget', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.historyActiveRef.current = false;
    attempt();
    expect(requestLoadEarlier).not.toHaveBeenCalled();
    expect(bindings.initialHistoryAutofillRemainingRef.current).toBe(3);
    bindings.historyActiveRef.current = true;
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(1);
  });
  it('waits after a row is opened until the user scrolls', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.userScrollForOlderRef.current = true;
    bindings.openedRowHoldsHistoryRef.current = true;
    attempt();
    expect(requestLoadEarlier).not.toHaveBeenCalled();
    bindings.openedRowHoldsHistoryRef.current = false;
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(1);
  });
  it('leaves a detached reading window alone until the user scrolls toward older messages', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.detachedReading = true;
    attempt();
    expect(requestLoadEarlier).not.toHaveBeenCalled();
    expect(bindings.initialHistoryAutofillRemainingRef.current).toBe(3);
    bindings.userScrollForOlderRef.current = true;
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledOnce();
  });

  it('defers automatic load-earlier while a focus jump or focus anchor calibration is active', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.userScrollForOlderRef.current = true;
    bindings.reopeningAnchorRef.current = { source: 'focus' };
    attempt();
    expect(requestLoadEarlier).not.toHaveBeenCalled();

    bindings.reopeningAnchorRef.current = null;
    bindings.programmaticScrollInFlightRef.current = true;
    bindings.focusedItemKeyRef.current = 'target-q';
    attempt();
    expect(requestLoadEarlier).not.toHaveBeenCalled();

    bindings.programmaticScrollInFlightRef.current = false;
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledOnce();
  });

  it('continues through host pages behind an unchanged first rendered row, within the cold-open budget', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(1);
    bindings.loadEarlierProgressKey = 'host-60';
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(2);
    bindings.loadEarlierProgressKey = 'host-40';
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(3);
    bindings.loadEarlierProgressKey = 'host-20';
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(3);
  });

  it('does not repeat failed/duplicate pages just because streaming changes the first rendered row', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    attempt();
    bindings.firstItemKey = 'changed-render-item';
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it('falls back to the first rendered row only when no host cursor is available', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.loadEarlierProgressKey = null;
    attempt();
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(1);
    bindings.firstItemKey = 'earlier-render-item';
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(2);
  });

  it('uses the same cursor progress for user-driven regroup continuation', () => {
    const { bindings, attempt, requestLoadEarlier } = fixture();
    bindings.userScrollForOlderRef.current = true;
    attempt();
    bindings.loadEarlierProgressKey = 'host-60';
    bindings.regroupedHistoryContinuationRef.current = true;
    attempt();
    expect(requestLoadEarlier).toHaveBeenCalledTimes(2);
    expect(bindings.initialHistoryAutofillRemainingRef.current).toBe(3);
  });
});

describe('history prefetch during a gesture', () => {
  function pagingFixture(appOwnedAnchor: boolean) {
    const frames: Array<() => void> = [];
    const bindings = {
      MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR: appOwnedAnchor,
      historyActiveRef: { current: true },
      historyPositioningRef: { current: true },
      onLoadEarlier: vi.fn(),
      beginLoadEarlier: vi.fn(),
      readingOlderRef: { current: false },
      queuedLoadEarlierRef: { current: false },
      queuedLoadEarlierFlushFrameRef: { current: null as number | null },
      userScrollForOlderRef: { current: true },
      nearBottomRef: { current: false },
      setIsAwayFromBottom: vi.fn(),
      isDraggingRef: { current: false },
      isMomentumScrollingRef: { current: false },
      historyTouchStartYRef: { current: null as number | null },
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
    };
    const compiled = ts.transpileModule([...pagingCallbacks].filter(([name]) => ['requestLoadEarlier', 'flushQueuedLoadEarlier', 'scheduleQueuedLoadEarlierFlush'].includes(name)).map(([name, body]) =>
      `const ${name} = ${body};`).join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const callbacks = new Function(...Object.keys(bindings), `${compiled}
return { requestLoadEarlier, flushQueuedLoadEarlier };`)(...Object.values(bindings));
    return { bindings, callbacks, frame: () => frames.shift()?.() };
  }

  it.each(['drag', 'momentum', 'touch'])('starts iOS prefetch without waiting for %s to end', (gesture) => {
    const h = pagingFixture(false);
    h.bindings.isDraggingRef.current = gesture === 'drag';
    h.bindings.isMomentumScrollingRef.current = gesture === 'momentum';
    h.bindings.historyTouchStartYRef.current = gesture === 'touch' ? 100 : null;
    h.callbacks.requestLoadEarlier();
    h.callbacks.requestLoadEarlier();
    h.frame();
    expect(h.bindings.beginLoadEarlier).toHaveBeenCalledTimes(1);
    h.callbacks.requestLoadEarlier();
    h.frame();
    expect(h.bindings.beginLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it.each(['drag', 'momentum', 'touch'])('starts Android prefetch during %s while deferring MVCP handoff until commit', (gesture) => {
    const h = pagingFixture(true);
    h.bindings.isDraggingRef.current = gesture === 'drag';
    h.bindings.isMomentumScrollingRef.current = gesture === 'momentum';
    h.bindings.historyTouchStartYRef.current = gesture === 'touch' ? 100 : null;
    h.callbacks.requestLoadEarlier();
    h.callbacks.requestLoadEarlier();
    h.frame();
    expect(h.bindings.beginLoadEarlier).toHaveBeenCalledTimes(1);
    h.callbacks.requestLoadEarlier();
    h.frame();
    expect(h.bindings.beginLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it('does not start a queued request invalidated before the next frame', () => {
    const h = pagingFixture(false);
    h.callbacks.requestLoadEarlier();
    h.bindings.queuedLoadEarlierRef.current = false;
    h.frame();
    expect(h.bindings.beginLoadEarlier).not.toHaveBeenCalled();
  });
});

describe('history pagination across interrupted gestures', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  function fixture(pageCommitted: boolean, promiseSettled = true, eol = '\n') {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16));
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    const transaction = { generation: 1, anchor: null as { key: string; viewportOffset: number } | null,
      pageCommitted, promiseSettled, userHandoffPending: false,
      userControlledAfterCommit: false, userControlledDuringRequest: false, anchorStable: false,
      pendingCorrection: null, verifyDeadlineAt: 0, continueAfterRegroup: false, userInitiated: true };
    const bindings: Record<string, any> = {
      historyPositioning: true, historyPositioningRef: { current: true }, historyActiveRef: { current: true },
      MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR: true,
      historyPrependTransactionRef: { current: transaction }, historyAnchorVerifyFrameRef: { current: null },
      readingOlderRef: { current: true }, loadingEarlierRef: { current: !promiseSettled },
      isDraggingRef: { current: true }, isMomentumScrollingRef: { current: false },
      pendingViewportExpandPreviousHeightRef: { current: 0 },
      historyTouchStartYRef: { current: 100 }, historyTouchTriggeredRef: { current: true }, dragStartOffsetYRef: { current: 500 },
      nearBottomRef: { current: false }, userScrollForOlderRef: { current: true },
      tailFollowerRef: { current: { reset: vi.fn() } }, getTailFollower: () => ({ reconcile: vi.fn() }),
      captureCurrentHistoryAnchor: () => ({ key: 'reading', viewportOffset: 15 }), clearProgrammaticScroll: vi.fn(),
      reopeningAnchorRef: { current: null }, reconcileReopeningAnchor: vi.fn(),
      regroupedHistoryContinuationRef: { current: false },
      androidPrependStageRef: {
        current: pageCommitted ? { generation: 1, phase: 'committing' as const } : null as { generation: number; phase: 'disabling-mvcp' | 'committing' } | null,
      },
      holdingAndroidHistoryPrependRef: { current: false },
      clearAndroidPrependDrainCapTimer: vi.fn(),
      advanceAndroidHistoryPrependCommitRef: { current: vi.fn() },
      setLoadEarlierEvaluationVersion: vi.fn(), scheduleHistoryAnchorRestore: vi.fn(),
      queuedLoadEarlierRef: { current: false }, queuedLoadEarlierFlushFrameRef: { current: null },
      historyPrependNativeMvcpDisabledRef: { current: pageCommitted }, onLoadEarlier: vi.fn(), beginLoadEarlier: vi.fn(),
    };
    bindings.setAndroidPrependStage = vi.fn((update: unknown) => {
      const next = typeof update === 'function'
        ? (update as (prev: unknown) => unknown)(bindings.androidPrependStageRef.current)
        : update;
      bindings.androidPrependStageRef.current = next;
      bindings.historyPrependNativeMvcpDisabledRef.current = next !== null;
    });
    const visibilitySource = ts.createSourceFile('renderer.tsx', source.text.replace(/\r?\n/g, eol),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let visibility = '';
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(visibilitySource) === 'useEffect'
        && node.arguments[0]?.getText(visibilitySource).includes('if (!historyPositioning)')
        && node.arguments[0].getText(visibilitySource).includes('tailFollowerRef.current?.reset()')) {
        visibility = node.arguments[0].getText(visibilitySource);
      }
      ts.forEachChild(node, visit);
    }
    visit(visibilitySource);
    if (!visibility) throw new Error('Missing production visibility effect');
    const compile = ts.transpileModule([...pagingCallbacks].filter(([name]) => name !== 'requestLoadEarlier')
      .map(([name, body]) => `const ${name} = ${body};`).join('\n')
      + `\nreturn { ${[...pagingCallbacks.keys()].filter(name => name !== 'requestLoadEarlier').join(', ')}, visibility: ${visibility} };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const callbacks = () => new Function(...Object.keys(bindings), compile)(...Object.values(bindings));
    const setVisible = (value: boolean) => {
      bindings.historyPositioning = value; bindings.historyPositioningRef.current = value;
      bindings.historyActiveRef.current = value;
      callbacks().visibility();
    };
    return { bindings, transaction, callbacks, setVisible };
  }
  function correctionFixture() {
    const h = fixture(true);
    const screen = { offsetY: 0, target: 700 };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.bindings.isDraggingRef.current = false;
    h.bindings.historyTouchStartYRef.current = null;
    if (!anchorRestoreSource) throw new Error('Missing production anchor restore');
    const nativeScrollEventSequenceRef = { current: 0 };
    const environment = {
      historyPositioningRef: h.bindings.historyPositioningRef,
      historyPrependTransactionRef: h.bindings.historyPrependTransactionRef,
      historyAnchorVerifyFrameRef: h.bindings.historyAnchorVerifyFrameRef,
      MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR: true,
      MOBILE_HISTORY_ANCHOR_VERIFY_MAX_MS: 3000,
      MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES: 180,
      MOBILE_HISTORY_ANCHOR_STABLE_FRAMES: 2,
      MOBILE_ANCHOR_VERIFY_TOLERANCE,
      isMobileHistoryAnchorSettled,
      mobileHistoryAnchorCorrectionStatus,
      markMobileMvcpSettle: vi.fn(),
      getCurrentHistoryTopOffsetAdjustment: () => 0,
      listRef: { current: { getState: () => ({}) } },
      resolveMobileMessageHistoryAnchorOffset: () => screen.target,
      scrollMetricsRef: { current: screen },
      nativeScrollEventSequenceRef,
      scrollToOffsetProgrammatically: (offset: number) => {
        screen.offsetY = offset;
        nativeScrollEventSequenceRef.current += 1;
      },
      maybeFinishHistoryPrependTransaction: (generation: number) => (
        h.callbacks().maybeFinishHistoryPrependTransaction(generation)
      ),
    };
    h.transaction.anchor = { key: 'reading', viewportOffset: 15 };
    h.bindings.scheduleHistoryAnchorRestore = new Function(...Object.keys(environment),
      ts.transpileModule(`return ${anchorRestoreSource};`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText)(...Object.values(environment));
    return { ...h, screen, warn };
  }
  it('keeps correcting the reading position when the arriving page replaces the paging callbacks', () => {
    const h = correctionFixture();
    h.bindings.scheduleHistoryAnchorRestore(1);
    expect(h.screen.offsetY).toBe(700);
    h.setVisible(true);
    h.screen.target = 1025;
    vi.advanceTimersByTime(16 * 6);
    expect(h.screen.offsetY).toBe(1025);
    expect(h.bindings.readingOlderRef.current).toBe(false);
    expect(h.warn).not.toHaveBeenCalled();
  });
  it('gives the correction a fresh time limit after the task was hidden past the old one', () => {
    const h = correctionFixture();
    h.bindings.scheduleHistoryAnchorRestore(1);
    h.setVisible(false);
    vi.advanceTimersByTime(10_000);
    h.screen.target = 1025;
    h.setVisible(true);
    vi.advanceTimersByTime(16 * 6);
    expect(h.screen.offsetY).toBe(1025);
    expect(h.bindings.readingOlderRef.current).toBe(false);
    expect(h.warn).not.toHaveBeenCalled();
  });
  it.each([true, false].flatMap(committed => ['\n', '\r\n'].map(eol => ({ committed, eol }))))(
    'resumes a handed-off page after hiding (committed=$committed, eol=$eol)', ({ committed, eol }) => {
    const h = fixture(committed, true, eol);
    h.callbacks().handoffHistoryPrependToUser(false);
    h.setVisible(false);
    h.callbacks().scheduleHistoryPrependUserHandoffSettle();
    vi.advanceTimersByTime(64);
    expect(h.bindings.scheduleHistoryAnchorRestore).not.toHaveBeenCalled();
    expect(h.bindings.readingOlderRef.current).toBe(true);
    h.setVisible(true); h.setVisible(true);
    vi.advanceTimersByTime(64);
    if (committed) {
      expect(h.transaction.userControlledAfterCommit).toBe(false);
      expect(h.bindings.scheduleHistoryAnchorRestore).toHaveBeenCalledWith(1);
      h.transaction.anchorStable = true;
      h.callbacks().maybeFinishHistoryPrependTransaction(1);
    }
    expect(h.bindings.readingOlderRef.current).toBe(false);
    expect(h.bindings.nearBottomRef.current).toBe(false);
    expect(h.bindings.androidPrependStageRef.current).toBeNull();
  });
  it('resumes a committed page whose anchor frame was suspended without a gesture handoff', () => {
    const h = fixture(true);
    h.bindings.isDraggingRef.current = false;
    h.bindings.historyTouchStartYRef.current = null;
    const staleFrame = vi.fn();
    h.bindings.historyAnchorVerifyFrameRef.current = requestAnimationFrame(staleFrame);
    h.setVisible(false);
    vi.advanceTimersByTime(64);
    expect(staleFrame).not.toHaveBeenCalled();
    h.setVisible(true);
    expect(h.bindings.scheduleHistoryAnchorRestore).toHaveBeenCalledWith(1);
    h.transaction.anchorStable = true;
    h.callbacks().maybeFinishHistoryPrependTransaction(1);
    expect(h.bindings.readingOlderRef.current).toBe(false);
  });
  it('keeps an in-flight request until it settles after reentry', () => {
    const h = fixture(false, false);
    h.callbacks().handoffHistoryPrependToUser();
    h.setVisible(false); h.setVisible(true);
    vi.advanceTimersByTime(64);
    expect(h.bindings.readingOlderRef.current).toBe(true);
    h.transaction.promiseSettled = true;
    h.bindings.loadingEarlierRef.current = false;
    h.callbacks().scheduleHistoryPrependUserHandoffSettle();
    vi.advanceTimersByTime(64);
    expect(h.bindings.readingOlderRef.current).toBe(false);
  });
  it('restarts an interrupted queued request only after returning, once', () => {
    const h = fixture(false);
    h.bindings.historyPrependTransactionRef.current = null;
    h.bindings.queuedLoadEarlierRef.current = true;
    h.setVisible(false);
    h.callbacks().scheduleQueuedLoadEarlierFlush();
    vi.advanceTimersByTime(64);
    expect(h.bindings.beginLoadEarlier).not.toHaveBeenCalled();
    h.setVisible(true); h.setVisible(true);
    vi.advanceTimersByTime(64);
    expect(h.bindings.beginLoadEarlier).toHaveBeenCalledOnce();
  });
  it('releases Android MVCP ownership immediately on drag takeover without fighting the user on reentry', () => {
    const h = fixture(true, true);
    h.callbacks().handoffHistoryPrependToUser(true);
    expect(h.transaction.anchorStable).toBe(true);
    expect(h.bindings.androidPrependStageRef.current).toBeNull();
    expect(h.bindings.clearProgrammaticScroll).toHaveBeenCalledTimes(1);
    h.callbacks().handoffHistoryPrependToUser(false);
    expect(h.transaction.anchorStable).toBe(true);
    h.setVisible(false);
    h.setVisible(true);
    vi.advanceTimersByTime(64);
    expect(h.bindings.scheduleHistoryAnchorRestore).not.toHaveBeenCalled();
    expect(h.bindings.readingOlderRef.current).toBe(false);
  });
});

describe('loading messages after a jump', () => {
  function setup() {
    const load = vi.fn(async () => {});
    const bindings = {
      onLoadNewerRef: { current: load as typeof load | undefined },
      loadingNewerRef: { current: null as { owner: string } | null },
      focusOwnershipKeyRef: { current: 'jump:1' },
      lastLoadNewerKeyRef: { current: null as string | null },
      historyActiveRef: { current: true },
      reopeningAnchorRef: { current: null as Record<string, string> | null },
      scrollMetricsRef: { current: { contentHeight: 2000, offsetY: 0, viewportHeight: 600 } },
      listRef: { current: { getState: () => ({ data: ['q1', 'q2', 'q3'] }) } },
    };
    const compiled = ts.transpileModule([...pagingCallbacks].filter(([name]) => ['requestLoadNewer', 'loadNewerNearEnd'].includes(name))
      .map(([name, body]) => `const ${name} = ${body};`).join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const nearEnd = () => (new Function(...Object.keys(bindings), `${compiled}\nreturn loadNewerNearEnd;`)(
      ...Object.values(bindings)) as () => void)();
    return { bindings, load, nearEnd };
  }

  it('loads only within one screen of the end, once per content size', async () => {
    const h = setup();
    h.nearEnd();
    expect(h.load).not.toHaveBeenCalled();
    h.bindings.scrollMetricsRef.current.offsetY = 900;
    h.nearEnd();
    h.nearEnd();
    expect(h.load).toHaveBeenCalledOnce();
    await Promise.resolve();
    await Promise.resolve();
    h.nearEnd();
    expect(h.load).toHaveBeenCalledOnce();
    h.bindings.scrollMetricsRef.current.contentHeight = 2100;
    h.nearEnd();
    expect(h.load).toHaveBeenCalledTimes(2);
  });

  it('does not let a request from the previous jump block the next one', async () => {
    const h = setup();
    const stale = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    h.load.mockReturnValueOnce(stale.promise).mockReturnValueOnce(next.promise);
    h.bindings.scrollMetricsRef.current.offsetY = 900;
    h.nearEnd();
    h.bindings.focusOwnershipKeyRef.current = 'jump:2';
    h.bindings.lastLoadNewerKeyRef.current = null;
    h.nearEnd();
    expect(h.load).toHaveBeenCalledTimes(2);
    stale.resolve();
    await stale.promise;
    await Promise.resolve();
    h.bindings.scrollMetricsRef.current.contentHeight = 2100;
    h.nearEnd();
    expect(h.load).toHaveBeenCalledTimes(2);
    next.resolve();
  });

  it('waits for a jump to finish positioning and does nothing in the live tail', () => {
    const h = setup();
    h.bindings.scrollMetricsRef.current.offsetY = 1400;
    h.bindings.reopeningAnchorRef.current = { source: 'focus' };
    h.nearEnd();
    h.bindings.reopeningAnchorRef.current = null;
    h.bindings.onLoadNewerRef.current = undefined;
    h.nearEnd();
    expect(h.load).not.toHaveBeenCalled();
  });
});
