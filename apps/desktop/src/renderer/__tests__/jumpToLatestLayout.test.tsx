/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { expect, it, vi } from 'vitest';

import { focusBlockingAnnotationPreview } from '../components/chat/messageStreamAnnotationGuard';

const STREAM_A = 'message-stream-A';
const STREAM_B = 'message-stream-B';

const source = ts.createSourceFile('MessageStream.tsx', readFileSync(
  resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageStream')!;
const statement = component.body!.statements.find(node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(d => d.name.getText(source) === 'scrollToBottomSmooth'))!;
const code = ts.transpileModule(statement.getText(source) + '\nreturn scrollToBottomSmooth;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const forceFollowStatement = component.body!.statements.find(
  (node): node is ts.ExpressionStatement =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'useLayoutEffect' &&
    node.getText(source).includes('prevFollowLatestRequestKeyRef.current === followLatestRequestKey') &&
    node.getText(source).includes('pinToBottom(true)'),
)!;
const forceFollowCallback = (forceFollowStatement.expression as ts.CallExpression).arguments[0];
const forceFollowCode = ts.transpileModule(
  `return (${forceFollowCallback.getText(source)});`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

let manualTailStatement: ts.IfStatement | undefined;
const visitStatements = (node: ts.Node): void => {
  if (
    ts.isIfStatement(node) &&
    node.expression.getText(source).includes('effectiveNearBottom !== isNearBottomRef.current') &&
    node.getText(source).includes('clearHistoryWindowAnchor')
  ) {
    manualTailStatement = node;
    return;
  }
  ts.forEachChild(node, visitStatements);
};
visitStatements(component.body!);
const manualTailCode = ts.transpileModule(manualTailStatement!.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

let railReanchorStatement: ts.IfStatement | undefined;
const railEffectStatement = component.body!.statements.find(
  (node): node is ts.ExpressionStatement =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'useLayoutEffect' &&
    node.getText(source).includes('lastAppliedRailJumpRef.current === railJumpRequest.seq'),
)!;
const railEffectCallback = (railEffectStatement.expression as ts.CallExpression).arguments[0];
const visitRailStatements = (node: ts.Node): void => {
  if (
    ts.isIfStatement(node) &&
    node.expression.getText(source).includes('!visibleRenderItems.some') &&
    node.getText(source).includes('blockAnnotationRenderWindowTrim')
  ) {
    railReanchorStatement = node;
    return;
  }
  ts.forEachChild(node, visitRailStatements);
};
visitRailStatements(railEffectCallback);
const railReanchorCode = ts.transpileModule(railReanchorStatement!.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

let focusReanchorStatement: ts.IfStatement | undefined;
const focusEffectStatement = component.body!.statements.find(
  (node): node is ts.ExpressionStatement =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'useLayoutEffect' &&
    node.getText(source).includes('lastAppliedFocusRef.current === focusRequestKey'),
)!;
const focusEffectCallback = (focusEffectStatement.expression as ts.CallExpression).arguments[0];
const visitFocusStatements = (node: ts.Node): void => {
  if (
    ts.isIfStatement(node) &&
    node.expression.getText(source).includes('!visibleRenderItems.some') &&
    node.getText(source).includes('blockAnnotationRenderWindowTrim')
  ) {
    focusReanchorStatement = node;
    return;
  }
  ts.forEachChild(node, visitFocusStatements);
};
visitFocusStatements(focusEffectCallback);
const focusReanchorCode = ts.transpileModule(focusReanchorStatement!.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const trimGuardStatement = component.body!.statements.find(node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(d =>
    d.name.getText(source) === 'blockAnnotationRenderWindowTrim'))!;
const trimGuardCode = ts.transpileModule(
  trimGuardStatement.getText(source) + '\nreturn blockAnnotationRenderWindowTrim;',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function mountJumpFixture(
  preview: HTMLElement | null,
  firstKey: string,
  scrollHeight: number,
) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let jump: () => void = () => {};
  const scroll = vi.fn();
  function Fixture() {
    const [windowKey, setFirstVisibleItemKey] = useState<string | null>(firstKey);
    const scrollRef = useRef<HTMLDivElement>(null);
    const bindings = {
      useCallback: (callback: () => void) => callback, flushSync, scrollRef,
      contentRef: { current: null },
      restoringRef: { current: false }, cancelFocusJump: vi.fn(),
      chipJumpGenerationRef: { current: null }, finishChipJump: vi.fn(),
      setUnreadKeys: vi.fn(), NO_UNREAD_KEYS: new Set(), setIsNearBottom: vi.fn(), isNearBottomRef: { current: false },
      beginProgrammaticScroll: () => 1, setFirstVisibleItemKey,
      syncMessageViewport: vi.fn(),
      finishProgrammaticScroll: () => false, refreshViewportAnchor: vi.fn(), CHIP_JUMP_SAFETY_MS: 1000,
      clearHistoryWindowAnchor: (sync = false) => {
        if (focusBlockingAnnotationPreview(windowKey !== null, STREAM_A)) return false;
        if (sync) flushSync(() => setFirstVisibleItemKey(null));
        else setFirstVisibleItemKey(null);
        return true;
      },
    };
    jump = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    return <div ref={scrollRef} data-window={windowKey ?? 'latest'} />;
  }
  return {
    host,
    root,
    scroll,
    async render() {
      await act(async () => root.render(<Fixture />));
      const element = host.firstElementChild as HTMLDivElement;
      Object.defineProperty(element, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      element.scrollTo = scroll;
      return element;
    },
    jump: () => jump(),
    async cleanup() {
      await act(async () => root.unmount());
      host.remove();
      preview?.remove();
      vi.clearAllTimers();
      vi.useRealTimers();
    },
  };
}

it('measures the latest window after its React commit when jumping out of history', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const fixture = mountJumpFixture(null, 'old-history', 8000);
  try {
    const element = await fixture.render();
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      get: () => element.dataset.window === 'latest' ? 8000 : 3000,
    });
    await act(async () => fixture.jump());
    expect(element.dataset.window).toBe('latest');
    expect(fixture.scroll).toHaveBeenCalledWith({ top: 8000, behavior: 'smooth' });
  } finally {
    await fixture.cleanup();
  }
});

it('keeps the historical window while a message image preview has unsaved annotation', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.dataset.previewAnnotationTrimHost = STREAM_A;
  preview.tabIndex = -1;
  const fixture = mountJumpFixture(preview, 'old-history', 8000);
  try {
    const element = await fixture.render();
    await act(async () => fixture.jump());
    expect(element.dataset.window).toBe('old-history');
    expect(fixture.scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview);
  } finally {
    await fixture.cleanup();
  }
});

it('does not let a composer-owned tray draft block jump-to-bottom', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  const fixture = mountJumpFixture(preview, 'old-history', 8000);
  try {
    const element = await fixture.render();
    await act(async () => fixture.jump());
    expect(element.dataset.window).toBe('latest');
    expect(fixture.scroll).toHaveBeenCalledWith({ top: 8000, behavior: 'smooth' });
  } finally {
    await fixture.cleanup();
  }
});

it.each([true, false])('force-follow resumes the timeline only if the annotation guard allows it (blocked=%s)', async (blocked) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let forceFollow: () => void = () => {};
  const setFirstVisibleItemKey = vi.fn();
  const pinToBottom = vi.fn();
  const clearHistoryWindowAnchor = vi.fn(() => !blocked);
  const onResumeTimeline = vi.fn();
  try {
    function Fixture() {
      const [firstKey, setWindowKey] = useState<string | null>('old-history');
      const bindings = {
        prevFollowLatestRequestKeyRef: { current: null },
        followLatestRequestKey: 1,
        clearHistoryWindowAnchor: () => {
          if (!clearHistoryWindowAnchor()) return false;
          setWindowKey(null);
          return true;
        },
        section: {},
        onResumeTimeline,
        explicitBottomOverrideKeyRef: { current: null },
        latestTurnReplyKeyRef: { current: null },
        cancelFocusJump: vi.fn(),
        chipJumpGenerationRef: { current: null }, finishChipJump: vi.fn(),
        setHighlightMessageClientId: vi.fn(),
        lastAppliedFocusRef: { current: null },
        focusMessageClientId: null, focusMessageRequestId: null,
        lastMissingFocusRef: { current: null },
        restoreCancelledRef: { current: false },
        setFirstVisibleItemKey: (next: string | null) => {
          setFirstVisibleItemKey(next);
          setWindowKey(next);
        },
        restoringRef: { current: false },
        isNearBottomRef: { current: false }, setIsNearBottom: vi.fn(),
        setUnreadKeys: vi.fn(), NO_UNREAD_KEYS: new Set(),
        contentRef: { current: null }, pinToBottom,
      };
      forceFollow = new Function(...Object.keys(bindings), forceFollowCode)(
        ...Object.values(bindings),
      );
      return <div data-window={firstKey ?? 'latest'} />;
    }
    await act(async () => root.render(<Fixture />));
    await act(async () => forceFollow());
    expect(host.firstElementChild?.getAttribute('data-window')).toBe(blocked ? 'old-history' : 'latest');
    expect(clearHistoryWindowAnchor).toHaveBeenCalledTimes(1);
    expect(setFirstVisibleItemKey).not.toHaveBeenCalled();
    expect(onResumeTimeline).toHaveBeenCalledTimes(blocked ? 0 : 1);
    expect(pinToBottom).toHaveBeenCalledTimes(blocked ? 0 : 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('guards the manual scroll-to-tail render-window trim', () => {
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.dataset.previewAnnotationTrimHost = STREAM_A;
  preview.tabIndex = -1;
  const setFirstVisibleItemKey = vi.fn();
  const setIsNearBottom = vi.fn();
  const setUnreadKeys = vi.fn();
  const clearHistoryWindowAnchor = vi.fn(() => {
    if (focusBlockingAnnotationPreview(true, STREAM_A)) return false;
    setFirstVisibleItemKey(null);
    return true;
  });
  const bindings = {
    effectiveNearBottom: true,
    isNearBottomRef: { current: false },
    setIsNearBottom,
    setUnreadKeys,
    NO_UNREAD_KEYS: new Set(),
    firstVisibleItemKey: 'old-history',
    windowCoversEnd: true,
    clearHistoryWindowAnchor,
  };
  try {
    new Function(
      ...Object.keys(bindings),
      `return (() => { ${manualTailCode} })();`,
    )(...Object.values(bindings));
    expect(clearHistoryWindowAnchor).toHaveBeenCalledTimes(1);
    expect(setFirstVisibleItemKey).not.toHaveBeenCalled();
    expect(setIsNearBottom).not.toHaveBeenCalled();
    expect(setUnreadKeys).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview);

    preview.remove();
    setFirstVisibleItemKey.mockClear();
    setIsNearBottom.mockClear();
    setUnreadKeys.mockClear();
    clearHistoryWindowAnchor.mockClear();
    bindings.isNearBottomRef.current = false;
    new Function(
      ...Object.keys(bindings),
      `return (() => { ${manualTailCode} })();`,
    )(...Object.values(bindings));
    expect(clearHistoryWindowAnchor).toHaveBeenCalledTimes(1);
    expect(setFirstVisibleItemKey).toHaveBeenCalledWith(null);
    expect(setIsNearBottom).toHaveBeenCalledWith(true);
    expect(setUnreadKeys).toHaveBeenCalled();
  } finally {
    preview.remove();
  }
});

it('guards rail navigation re-anchor outside the current window', () => {
  const setFirstVisibleItemKey = vi.fn();
  const setAnchoredForwardItems = vi.fn();
  const blockAnnotationRenderWindowTrim = vi.fn(() => true);
  const bindings = {
    visibleRenderItems: [] as Array<{ key: string }>,
    targetKey: 'target',
    blockAnnotationRenderWindowTrim,
    retainedWindowKeysRef: { current: () => new Set<string>() },
    setFirstVisibleItemKey,
    setAnchoredForwardItems,
    RENDER_WINDOW_FIRST_PAINT_ITEMS: 15,
  };
  const runReanchor = () =>
    new Function(
      ...Object.keys(bindings),
      `return (() => { ${railReanchorCode} })();`,
    )(...Object.values(bindings));

  runReanchor();
  expect(blockAnnotationRenderWindowTrim).toHaveBeenCalledTimes(1);
  expect(blockAnnotationRenderWindowTrim).toHaveBeenCalledWith(true, expect.any(Set));
  expect(setFirstVisibleItemKey).not.toHaveBeenCalled();
  expect(setAnchoredForwardItems).not.toHaveBeenCalled();

  blockAnnotationRenderWindowTrim.mockReturnValue(false);
  setFirstVisibleItemKey.mockClear();
  setAnchoredForwardItems.mockClear();
  runReanchor();
  expect(setFirstVisibleItemKey).toHaveBeenCalledWith('target');
  expect(setAnchoredForwardItems).toHaveBeenCalledWith(15);
});

it('guards task-focus re-anchor outside the current window', () => {
  const setFirstVisibleItemKey = vi.fn();
  const setAnchoredForwardItems = vi.fn();
  const blockAnnotationRenderWindowTrim = vi.fn(() => true);
  const bindings = {
    visibleRenderItems: [] as Array<{ key: string }>,
    targetKey: 'focus-target',
    blockAnnotationRenderWindowTrim,
    retainedWindowKeysRef: { current: () => new Set<string>() },
    setFirstVisibleItemKey,
    setAnchoredForwardItems,
    RENDER_WINDOW_FIRST_PAINT_ITEMS: 15,
  };
  const runReanchor = () =>
    new Function(
      ...Object.keys(bindings),
      `return (() => { ${focusReanchorCode} })();`,
    )(...Object.values(bindings));

  runReanchor();
  expect(blockAnnotationRenderWindowTrim).toHaveBeenCalledTimes(1);
  expect(blockAnnotationRenderWindowTrim).toHaveBeenCalledWith(true, expect.any(Set));
  expect(setFirstVisibleItemKey).not.toHaveBeenCalled();
  expect(setAnchoredForwardItems).not.toHaveBeenCalled();

  blockAnnotationRenderWindowTrim.mockReturnValue(false);
  setFirstVisibleItemKey.mockClear();
  setAnchoredForwardItems.mockClear();
  runReanchor();
  expect(setFirstVisibleItemKey).toHaveBeenCalledWith('focus-target');
  expect(setAnchoredForwardItems).toHaveBeenCalledWith(15);
});

it('matches only the initiating message stream instance', () => {
  const makePreview = (streamId: string) => {
    const preview = document.body.appendChild(document.createElement('div'));
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewAnnotationTrimHost = streamId;
    preview.tabIndex = -1;
    return preview;
  };
  const previewA = makePreview(STREAM_A);
  const previewB = makePreview(STREAM_B);
  try {
    expect(focusBlockingAnnotationPreview(true, STREAM_A)).toBe(true);
    expect(document.activeElement).toBe(previewA);
    expect(focusBlockingAnnotationPreview(true, STREAM_B)).toBe(true);
    expect(document.activeElement).toBe(previewB);
    expect(focusBlockingAnnotationPreview(true, 'message-stream-C')).toBe(false);
  } finally {
    previewA.remove();
    previewB.remove();
  }
});

it('exempts preview rows retained by the target window', () => {
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.dataset.previewAnnotationTrimHost = STREAM_A;
  preview.dataset.previewAnnotationRowKey = 'row:retained';
  preview.tabIndex = -1;
  try {
    expect(focusBlockingAnnotationPreview(true, STREAM_A, new Set(['row:retained']))).toBe(false);
    expect(document.activeElement).not.toBe(preview);
    expect(focusBlockingAnnotationPreview(true, STREAM_A, new Set(['row:other']))).toBe(true);
    expect(document.activeElement).toBe(preview);
  } finally {
    preview.remove();
  }
});

it('guards host-trimming navigation from the default tail window', () => {
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.dataset.previewAnnotationTrimHost = STREAM_A;
  preview.tabIndex = -1;
  const bindings = {
    useCallback: (callback: () => unknown) => callback,
    focusBlockingAnnotationPreview,
    streamInstanceId: STREAM_A,
    firstVisibleItemKeyRef: { current: null },
    defaultTailKeysRef: { current: new Set<string>() },
  };
  try {
    const guard = new Function(
      ...Object.keys(bindings),
      trimGuardCode,
    )(...Object.values(bindings)) as (hostWillBeTrimmed?: boolean) => boolean;
    expect(guard(true)).toBe(true);
    expect(document.activeElement).toBe(preview);
    expect(guard()).toBe(false);
  } finally {
    preview.remove();
  }
});
