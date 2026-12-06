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

// Execute the real callbacks against React commits: the old history window and
// the latest window have different heights. A source-string contract would not
// detect measuring the old DOM before React finishes switching windows. The
// force-follow and manual-scroll callbacks are extracted from the same production
// component so no tail-return entry point can silently skip the leave guard.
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
const visitRailStatements = (node: ts.Node): void => {
  if (
    ts.isIfStatement(node) &&
    node.expression.getText(source).includes('!visibleRenderItems.some') &&
    node.getText(source).includes('blockAnnotationRenderWindowTrim') &&
    node.getText(source).includes('Re-anchoring outside the current window')
  ) {
    railReanchorStatement = node;
    return;
  }
  ts.forEachChild(node, visitRailStatements);
};
visitRailStatements(component.body!);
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

// 测试价值
// - 生产入口与可观察结果：真实 scrollToBottomSmooth 在无阻断预览时切到尾窗，
//   并按 React commit 后的最新高度滚动。
// - Bug／规则依据：#11952 round 34 review PRRT_kwDOTgdRUs6-BRkp。
// - 现有覆盖缺口：历史窗口锚点切换与 DOM 高度测量需要在同一次 React commit 中验证。
// - 最小失败输入：旧历史窗口 + 无阻断预览 -> 调用 jump；修复前测量旧高度。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实 scrollToBottomSmooth 在消息流内未保存标注预览时
//   保留历史窗口，不把持有预览的消息行裁掉；背景跳到底部不会静默卸载浮窗与笔迹。
// - Bug／规则依据：#11952 round 34 review PRRT_kwDOTgdRUs6-BRkp、用户 2026-11-20
//   「预览窗浮在原界面之上，背景消息保持可读/可滚动」以及未保存标注守卫。
// - 现有覆盖缺口：既有 jump 测试只验证切到尾窗后的测量高度，没有覆盖前景浮窗
//   与历史窗口裁剪的冲突。
// - 最小失败输入：历史窗口 + 消息流预览标记两个属性 -> 调用 jump；
//   修复前 firstVisibleItemKey 被清空。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实 scrollToBottomSmooth 在托盘父级已持有草稿时仍
//   正常跳到底部；消息流外的预览不再全局阻断滚动。
// - Bug／规则依据：#11952 round 37 review PRRT_kwDOTgdRUs6-XeXr。
// - 现有覆盖缺口：上一轮保护只按 data-preview-annotation-unsaved 全局查询，
//   会把不会被历史窗口裁剪卸载的托盘草稿也当作阻断条件。
// - 最小失败输入：历史窗口 + 仅有未保存标记的托盘预览（无消息流作用域标记）-> jump；
//   修复前 scrollTo 从未调用。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实发送消息的强制跟随 effect 在历史图片预览持有
//   viewer-local 未保存笔迹时保留历史窗口、不 pinToBottom。
// - Bug／规则依据：#11952 round 36 review PRRT_kwDOTgdRUs6-Eg6X。
// - 现有覆盖缺口：上一轮只保护了 scrollToBottomSmooth；发送入口直接清空
//   firstVisibleItemKey，绕过该守卫。
// - 最小失败输入：历史窗口 + clearHistoryWindowAnchor 返回 false；修复前
//   setFirstVisibleItemKey(null) 与 pinToBottom 都会执行并卸载消息行。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
it('keeps the historical window when force-follow would unmount an annotation preview', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let forceFollow: () => void = () => {};
  const setFirstVisibleItemKey = vi.fn();
  const pinToBottom = vi.fn();
  const clearHistoryWindowAnchor = vi.fn(() => false);
  try {
    function Fixture() {
      const [firstKey, setWindowKey] = useState<string | null>('old-history');
      const bindings = {
        prevFollowLatestRequestKeyRef: { current: null },
        followLatestRequestKey: 1,
        clearHistoryWindowAnchor,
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
    expect(host.firstElementChild?.getAttribute('data-window')).toBe('old-history');
    expect(clearHistoryWindowAnchor).toHaveBeenCalledTimes(1);
    expect(setFirstVisibleItemKey).not.toHaveBeenCalled();
    expect(pinToBottom).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

// 测试价值
// - 生产入口与可观察结果：真实 handleScroll 的手动滚回末尾分支在阻断预览存在时
//   保留历史窗口且不清空未读/跟随状态；无阻断时仍由唯一 clearHistoryWindowAnchor
//   入口清空锚点并恢复跟随。
// - Bug／规则依据：#11952 round 38 review PRRT_kwDOTgdRUs6-aNfB。
// - 现有覆盖缺口：上一轮只覆盖跳底按钮与发送 effect；handleScroll 仍直接
//   setFirstVisibleItemKey(null)。
// - 最小失败输入：effectiveNearBottom 从 false 变 true + 历史锚点 + 消息流未保存
//   预览；修复前直接清空锚点。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实轮次导航重锚分支在未保存标注预览存在时保留当前窗口；
//   无阻断预览时才重锚并恢复初始前向窗口。
// - Bug／规则依据：#11952 round 39 review PRRT_kwDOTgdRUs6-a4PI。
// - 现有覆盖缺口：上一轮只覆盖 anchor→null 的尾窗返回；轮次导航直接设置目标锚点。
// - 最小失败输入：目标不在 visibleRenderItems + blockAnnotationRenderWindowTrim 返回 true；
//   修复前 setFirstVisibleItemKey(targetKey) 直接卸载当前消息行。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实任务聚焦重锚分支在未保存标注预览存在时保留当前窗口；
//   无阻断预览时才把窗口锚定到任务目标并恢复初始前向窗口。
// - Bug／规则依据：#11952 round 60 review PRRT_kwDOTgdRUs7AG_TS。
// - 现有覆盖缺口：上一轮只保护轮次导航重锚，背景任务聚焦仍直接替换 firstVisibleItemKey。
// - 最小失败输入：目标不在 visibleRenderItems + blockAnnotationRenderWindowTrim 返回 true；
//   修复前 setFirstVisibleItemKey(targetKey) 直接卸载当前图片宿主。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：真实 blockAnnotationRenderWindowTrim 在默认尾窗
//   （firstVisibleItemKeyRef=null）且明确会裁剪当前宿主时仍聚焦未保存标注预览；
//   默认参数不裁剪时不聚焦。
// - Bug／规则依据：#11952 round 40 review PRRT_kwDOTgdRUs6-b5fn。
// - 现有覆盖缺口：上一轮把“已有历史锚点”当成唯一裁剪条件，默认尾窗出发的轮次
//   重锚直接跳过 DOM 查询。
// - 最小失败输入：默认尾窗 + 未保存预览 + hostWillBeTrimmed=true；修复前返回 false。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。

// 测试价值
// - 生产入口与可观察结果：focusBlockingAnnotationPreview 按 MessageStream 实例 id
//   匹配裁窗标记；分屏 A/B 各有一张未保存预览时，A 的导航不会聚焦 B 的预览。
// - Bug／规则依据：#11952 round 52 review PRRT_kwDOTgdRUs7AC6XV。
// - 现有覆盖缺口：上一轮 document.querySelector 命中任意裁窗预览，跨 pane 误拦截。
// - 最小失败输入：A/B 两个 trim-host 标记 + guard(true, STREAM_A)；修复前可能聚焦 B。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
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

// 测试价值
// - 生产入口与可观察结果：目标窗口保留了预览所属的 keyed 消息行时，裁窗守卫不再
//   误拦截；目标窗口移除该行时仍聚焦并保留未保存标注预览。
// - Bug／规则依据：#11952 round 61 review PRRT_kwDOTgdRUs7AHfVy。
// - 现有覆盖缺口：上一轮只按是否存在历史锚点判断是否裁窗，默认尾窗保留同一行也会被锁住。
// - 最小失败输入：row key 在 retainedRowKeys 中 -> 不聚焦；不在集合中 -> 聚焦。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 5s。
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
