/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { expect, it, vi } from 'vitest';

// Execute the real callback against React commits: the old history window and
// the latest window have different heights. A source-string contract would not
// detect measuring the old DOM before React finishes switching windows.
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

it('measures the latest window after its React commit when jumping out of history', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let jump: () => void = () => {};
  const scroll = vi.fn();
  function Fixture() {
    const [firstKey, setFirstVisibleItemKey] = useState<string | null>('old-history');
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
    };
    jump = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    return <div ref={scrollRef} data-window={firstKey ?? 'latest'} />;
  }
  try {
    await act(async () => root.render(<Fixture />));
    const element = host.firstElementChild as HTMLDivElement;
    Object.defineProperty(element, 'scrollHeight', { get: () => element.dataset.window === 'latest' ? 8000 : 3000 });
    element.scrollTo = scroll;
    await act(async () => jump());
    expect(element.dataset.window).toBe('latest');
    expect(scroll).toHaveBeenCalledWith({ top: 8000, behavior: 'smooth' });
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.clearAllTimers(); vi.useRealTimers();
  }
});

// 测试价值
// - 生产入口与可观察结果：真实 scrollToBottomSmooth 在已有未保存标注浮窗时保留
//   历史窗口，不把持有预览的消息行裁掉；背景跳到底部不会静默卸载浮窗与笔迹。
// - Bug／规则依据：#11952 round 34 review PRRT_kwDOTgdRUs6-BRkp、主人 2026-11-20
//   「预览窗浮在原界面之上，背景消息保持可读/可滚动」以及未保存标注守卫。
// - 现有覆盖缺口：既有 jump 测试只验证切到尾窗后的测量高度，没有覆盖前景浮窗
//   与历史窗口裁剪的冲突。
// - 最小失败输入：历史窗口 + data-preview-annotation-unsaved=true -> 调用 jump；
//   修复前 firstVisibleItemKey 被清空。
// - tier：unit；复用现有 jsdom 文件，单独运行低于 10s。
it('keeps the historical window while an image preview has unsaved annotation', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const preview = document.body.appendChild(document.createElement('div'));
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.tabIndex = -1;
  const root = createRoot(host);
  let jump: () => void = () => {};
  const scroll = vi.fn();
  function Fixture() {
    const [firstKey, setFirstVisibleItemKey] = useState<string | null>('old-history');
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
    };
    jump = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    return <div ref={scrollRef} data-window={firstKey ?? 'latest'} />;
  }
  try {
    await act(async () => root.render(<Fixture />));
    const element = host.firstElementChild as HTMLDivElement;
    Object.defineProperty(element, 'scrollHeight', { get: () => 8000 });
    element.scrollTo = scroll;
    await act(async () => jump());
    expect(element.dataset.window).toBe('old-history');
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview);
  } finally {
    await act(async () => root.unmount()); host.remove(); preview.remove(); vi.clearAllTimers(); vi.useRealTimers();
  }
});
