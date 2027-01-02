import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { stepMobileFocusSettle, type MobileFocusSettleSample } from '@/session/messageHistoryAnchor';
import { shouldRestoreMobileReadingPosition } from '@/session/messageReadingPosition';

const source = ts.createSourceFile('renderer.tsx', readFileSync(resolve(process.cwd(),
  'src/session/MessageRenderer.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effect = '';
let seek = '';
let correction = '';
let paddingEffect = '';
let holdEffect = '';
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0]?.getText(source).includes('const prev = prevTopPaddingRef.current;')) {
    paddingEffect = node.arguments[0].getText(source);
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect'
    && node.arguments[0]?.getText(source).includes('if (initialAnchorDoneRef.current) return')) {
    effect = node.arguments[0].getText(source);
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect'
    && node.arguments[0]?.getText(source).includes('committedReadingRowsRef.current = readingRows')) {
    holdEffect = node.arguments[0].getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'seekReadingBookmark'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    seek = node.initializer.arguments[0].getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'reconcileReopeningAnchor'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    correction = node.initializer.arguments[0].getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);

function restore(
  focused: string | null = null,
  key = 'message',
  options?: { listData?: Array<{ key: string }>; tailKey?: string },
) {
  const scrollToIndex = vi.fn();
  const scrollToEndProgrammatically = vi.fn();
  const listData = options?.listData ?? [{ key: 'message' }];
  const bindings = {
    historyPositioning: true, companion: false,
    initialAnchorDoneRef: { current: false },
    listData, listDataRef: { current: listData },
    initialRevealProgress: { setValue: vi.fn() },
    setSilentTurnsRevealedAtRef: { current: vi.fn() },
    setListRevealed: vi.fn(),
    initialRevealGenerationRef: { current: 0 },
    initialRevealAnimationRef: { current: null },
    Animated: { timing: () => ({ start: vi.fn() }) },
    MOBILE_INITIAL_REVEAL_MAX_MS: 300, SILENT_TURN_FOLD_RENDER_MS: 100,
    Easing: { step1: vi.fn() },
    focusedItemKeyRef: { current: focused },
    readingPosition: { isHydrating: () => false, read: () => ({
      atEnd: false,
      anchor: { key, viewportOffset: -37 },
      ...(options?.tailKey ? { readingTail: { clientId: options.tailKey } } : {}),
    }) },
    entryBookmarkRef: { current: undefined },
    WAITING_FOR_ENTRY_BOOKMARK: Symbol(),
    shouldRestoreMobileReadingPosition, canUseReadingTail: () => true,
    readingTailRef: { current: { clientId: options?.listData?.at(-1)?.key ?? 'message' } },
    mobileMessageHistoryRowKeyByIdentity: vi.fn(),
    nearBottomRef: { current: true },
    setIsAwayFromBottom: vi.fn(),
    markProgrammaticScroll: vi.fn(),
    reopeningAnchorRef: { current: null },
    reconcileReopeningAnchor: vi.fn(),
    listRef: { current: { scrollToIndex } },
    scrollToEndProgrammatically,
  };
  if (!effect || !seek) throw new Error('Missing production initial-position effect or bookmark seek');
  const compiled = ts.transpileModule(`const seekReadingBookmark = ${seek}; const run = ${effect};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function(...Object.keys(bindings), `${compiled}\nrun();`)(...Object.values(bindings));
  return { ...bindings, scrollToIndex };
}

describe('initial reading position', () => {
  it('restores the saved message offset without first jumping to the end', () => {
    const result = restore();
    expect(result.scrollToIndex).toHaveBeenCalledWith({ animated: false, index: 0,
      viewPosition: 0, viewOffset: -37 });
    expect(result.scrollToEndProgrammatically).not.toHaveBeenCalled();
    expect(result.nearBottomRef.current).toBe(false);
  });
  it('leaves explicit message-link navigation in control', () => {
    expect(restore('link-target').scrollToIndex).not.toHaveBeenCalled();
  });
  it('falls back to latest when the saved row is no longer in cached history', () => {
    const result = restore(null, 'removed');
    expect(result.scrollToIndex).not.toHaveBeenCalled();
    expect(result.scrollToEndProgrammatically).toHaveBeenCalledWith(false);
    expect(result.nearBottomRef.current).toBe(true);
  });
  it('opens at latest when newer messages arrived after the bookmark was saved', () => {
    const result = restore(null, 'older', {
      listData: [{ key: 'older' }, { key: 'new-reply' }],
      tailKey: 'older',
    });
    expect(result.scrollToIndex).not.toHaveBeenCalled();
    expect(result.scrollToEndProgrammatically).toHaveBeenCalledWith(false);
    expect(result.nearBottomRef.current).toBe(true);
  });


});

describe('reading position after real row measurements', () => {
  function setup() {
    let frame: (() => void) | undefined;
    const scrollToOffset = vi.fn();
    const list = { scrollLength: 600, scroll: 200, data: [{ key: 'saved' }], sizeAtIndex: vi.fn((): number | undefined => undefined) };
    const bindings = {
      historyPositioningRef: { current: true },
      reopeningAnchorRef: { current: { anchor: { key: 'saved', viewportOffset: -30 }, expires: Date.now() + 1500, corrections: 0 } as null | { anchor: object; expires: number; corrections: number } },
      reopeningFrameRef: { current: null as number | null },
      scrollMetricsRef: { current: { offsetY: 200, contentHeight: 1400, viewportHeight: 600 } },
      stepMobileFocusSettle,
      loadNewerNearEnd: vi.fn(), requestLoadNewer: vi.fn(), loadingNewerRef: { current: null }, focusOwnershipKeyRef: { current: 'jump' }, lastLoadNewerKeyRef: { current: null }, detachedReadingRef: { current: false }, detachedReading: false, previousWindowDetachedRef: { current: false },
      requestAnimationFrame: vi.fn((callback: () => void) => { frame = callback; return 1; }),
      listRef: { current: { getState: () => list, scrollToOffset } },
      mobileMessageHistoryRowKeyByIdentity: vi.fn(),
      resolveMobileMessageHistoryAnchorOffset: vi.fn(() => 830),
      getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 32),
      MOBILE_ANCHOR_VERIFY_TOLERANCE: 2,
      markProgrammaticScroll: vi.fn(), releaseYieldingHome: vi.fn(),
    };
    const compiled = ts.transpileModule(`const run = ${correction};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const run = new Function(...Object.keys(bindings), `${compiled}\nreturn run;`)(...Object.values(bindings));
    return { ...bindings, list, run, scrollToOffset, flush: () => { const callback = frame; frame = undefined; callback?.(); } };
  }
  it('waits for measurements, coalesces layout events, and stops commanding once aligned', () => {
    const r = setup();
    r.run(); r.flush(); expect(r.scrollToOffset).not.toHaveBeenCalled();
    r.list.sizeAtIndex.mockReturnValue(1000);
    r.run(); r.run(); r.flush();
    expect(r.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 830, animated: false });
    r.list.scroll = 830;
    r.run(); r.flush(); expect(r.scrollToOffset).toHaveBeenCalledTimes(1);
  });
  it('lets the sidebar go once the phone itself is at the saved place, even when it never had to scroll', () => {
    const r = setup(); r.list.sizeAtIndex.mockReturnValue(1000);
    r.list.scroll = 830;
    r.run(); r.flush();
    expect(r.releaseYieldingHome).not.toHaveBeenCalled();
    r.scrollMetricsRef.current.offsetY = 830;
    r.run();
    for (let frame = 0; frame < 40; frame++) r.flush();
    expect(r.releaseYieldingHome).toHaveBeenCalledOnce();
    expect(r.scrollToOffset).not.toHaveBeenCalled();
  });
  it('does not fight a user gesture or keep correcting later dynamic content', () => {
    const r = setup(); r.list.sizeAtIndex.mockReturnValue(1000);
    r.run(); r.reopeningAnchorRef.current = null; r.flush();
    expect(r.scrollToOffset).not.toHaveBeenCalled();
    r.reopeningAnchorRef.current = { anchor: { key: 'saved' }, expires: Date.now() - 1, corrections: 0 };
    r.run(); r.flush(); expect(r.scrollToOffset).not.toHaveBeenCalled();
    expect(r.reopeningAnchorRef.current).toBeNull();
  });
  const focusing = (r: ReturnType<typeof setup>) => {
    r.reopeningAnchorRef.current = {
      anchor: { key: 'saved', viewportOffset: 120 },
      expires: Date.now() + 10_000,
      corrections: 0,
      source: 'focus',
    } as { anchor: object; expires: number; corrections: number; source: string; settle?: MobileFocusSettleSample };
  };
  it('converges focus anchors even before the target row itself measures and clamps near the bottom', () => {
    const r = setup();
    focusing(r);
    r.resolveMobileMessageHistoryAnchorOffset.mockReturnValue(950);
    r.run(); r.flush();
    expect(r.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 800, animated: false });
    r.scrollMetricsRef.current.offsetY = 800;
    r.flush(); r.flush();
    expect(r.scrollToOffset).toHaveBeenCalledTimes(1);
  });
  it('keeps following a focus target while rows above it are still being measured', () => {
    const r = setup();
    focusing(r);
    r.list.sizeAtIndex.mockReturnValue(100);
    r.scrollMetricsRef.current.contentHeight = 9000;
    r.run();
    for (let batch = 0; batch < 30; batch++) {
      const target = 5000 - batch * 100;
      r.resolveMobileMessageHistoryAnchorOffset.mockReturnValue(target);
      r.flush();
      expect(r.scrollToOffset).toHaveBeenLastCalledWith({ offset: target, animated: false });
      r.list.scroll = target;
      r.scrollMetricsRef.current.offsetY = target;
    }
    expect(r.reopeningAnchorRef.current).not.toBeNull();
    expect(r.releaseYieldingHome).not.toHaveBeenCalled();
    for (let frame = 0; frame < 40; frame++) r.flush();
    expect(r.reopeningAnchorRef.current).toBeNull();
    expect(r.releaseYieldingHome).toHaveBeenCalledOnce();
    expect(r.scrollToOffset).toHaveBeenCalledTimes(30);
  });
  it('trusts the native offset when the list has only updated its own scroll position', () => {
    const r = setup();
    focusing(r);
    r.list.sizeAtIndex.mockReturnValue(100);
    r.resolveMobileMessageHistoryAnchorOffset.mockReturnValue(700);
    r.list.scroll = 700;
    r.run(); r.flush();
    expect(r.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 700, animated: false });
  });
  const holding = (r: ReturnType<typeof setup>) => {
    r.reopeningAnchorRef.current = {
      anchor: { key: 'saved', viewportOffset: 40 }, expires: Date.now() + 10_000, corrections: 0, source: 'focus', held: true,
    } as { anchor: object; expires: number; corrections: number; source: string; held: boolean };
    r.list.sizeAtIndex.mockReturnValue(100);
  };
  it('puts the row being read back when the native view fell behind the list', () => {
    const r = setup();
    holding(r);
    r.scrollMetricsRef.current.offsetY = 2455;
    r.scrollMetricsRef.current.contentHeight = 2494;
    r.list.scroll = 3491;
    r.resolveMobileMessageHistoryAnchorOffset.mockReturnValue(3491);
    r.run(); r.flush();
    expect(r.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1894, animated: false });
    expect(r.requestLoadNewer).not.toHaveBeenCalled();
    r.scrollMetricsRef.current.contentHeight = 5985;
    r.flush();
    expect(r.scrollToOffset).toHaveBeenLastCalledWith({ offset: 3491, animated: false });
  });
  it('gives up a focus target as soon as the user takes over', () => {
    const r = setup();
    focusing(r);
    r.run(); r.flush();
    r.scrollToOffset.mockClear();
    r.reopeningAnchorRef.current = null;
    r.flush(); r.flush();
    expect(r.scrollToOffset).not.toHaveBeenCalled();
  });
});


describe('top padding during bookmark restoration', () => {
  function run(restoring: boolean, sequence = 1, nearBottom = false, historyPositioning = true) {
    const bindings = {
      historyPositioning, prevTopPaddingRef: { current: 0 }, topPadding: 90,
      nearBottomRef: { current: nearBottom }, readingOlderRef: { current: false },
      reopeningAnchorRef: { current: restoring ? { anchor: {} } : null },
      reconcileReopeningAnchor: vi.fn(), initialAnchorDoneRef: { current: true },
      nativeScrollEventSequenceRef: { current: sequence },
      scrollMetricsRef: { current: { offsetY: sequence ? 600 : 0 } },
      scrollToOffsetProgrammatically: vi.fn(),
    };
    if (!paddingEffect) throw new Error('Missing production top-padding effect');
    const compiled = ts.transpileModule(`const run = ${paddingEffect};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function(...Object.keys(bindings), `${compiled}\nrun();`)(...Object.values(bindings));
    expect(bindings.prevTopPaddingRef.current).toBe(historyPositioning ? 90 : 0);
    return bindings;
  }
  it('defers hidden chrome compensation without consuming the padding delta', () => {
    const r = run(false, 1, false, false);
    expect(r.scrollToOffsetProgrammatically).not.toHaveBeenCalled();
    expect(r.prevTopPaddingRef.current).toBe(0);
  });
  it('lets the bookmark resolver own positioning instead of cancelling its index seek', () => {
    const r = run(true, 0);
    expect(r.reconcileReopeningAnchor).toHaveBeenCalledOnce();
    expect(r.scrollToOffsetProgrammatically).not.toHaveBeenCalled();
  });
  it('does not compensate using an unobserved native offset', () => {
    expect(run(false, 0).scrollToOffsetProgrammatically).not.toHaveBeenCalled();
  });
  it('still compensates a measured reading position after restoration', () => {
    expect(run(false).scrollToOffsetProgrammatically).toHaveBeenCalledWith(690, false);
  });
  it('leaves latest-message positioning to the tail follower', () => {
    expect(run(false, 1, true).scrollToOffsetProgrammatically).not.toHaveBeenCalled();
  });
});

describe('holding the row being read across a history change', () => {
  function commit(options: { active?: { source: string; held?: boolean } | null } = {}) {
    const anchor = { key: 'reading', viewportOffset: 12 };
    const bindings = {
      readingRows: { detached: false },
      committedReadingRowsRef: { current: { detached: true } },
      heldReadingRowRef: { current: anchor as typeof anchor | null },
      reopeningAnchorRef: { current: (options.active ?? null) as Record<string, unknown> | null },
      MOBILE_FOCUS_SETTLE_MAX_MS: 10_000,
      reconcileReopeningAnchor: vi.fn(),
    };
    if (!holdEffect) throw new Error('Missing production reading-row effect');
    const compiled = ts.transpileModule(`const run = ${holdEffect};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    new Function(...Object.keys(bindings), `${compiled}\nrun();`)(...Object.values(bindings));
    return { ...bindings, anchor };
  }
  it('keeps the captured row in place after the new rows are committed', () => {
    const h = commit();
    expect(h.reopeningAnchorRef.current).toMatchObject({ anchor: h.anchor, source: 'focus', held: true });
    expect(h.reconcileReopeningAnchor).toHaveBeenCalledOnce();
    expect(h.heldReadingRowRef.current).toBeNull();
    expect(h.committedReadingRowsRef.current).toBe(h.readingRows);
  });
  it('lets a jump that is still aligning finish on its target', () => {
    const jumping = { source: 'focus' };
    const h = commit({ active: jumping });
    expect(h.reopeningAnchorRef.current).toBe(jumping);
    expect(h.reconcileReopeningAnchor).not.toHaveBeenCalled();
    expect(commit({ active: { source: 'focus', held: true } }).reconcileReopeningAnchor).toHaveBeenCalledOnce();
  });
});
