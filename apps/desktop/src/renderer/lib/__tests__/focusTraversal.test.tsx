// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';

import { createPortal } from 'react-dom';
import { collectTabbables, handOffTabFromCard, handOffTabIntoCard } from '../focusTraversal';

function CardHarness({ extraInsideMiddle }: { extraInsideMiddle?: boolean }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <button type="button" id="usage-chip">用量明细</button>
      <div ref={setHost} data-testid="card-host">
        {host && (
          <div id="card-root" data-testid="card-root">
            <button type="button" id="card-region">卡内滚动区</button>
            {extraInsideMiddle && <button type="button" id="card-middle">卡内中间</button>}
            <button type="button" id="card-last">卡内最后一档</button>
          </div>
        )}
      </div>
      <button type="button" id="ctx-chip">任务上下文窗口</button>
      <button type="button" id="ring">点击压缩上下文</button>
    </>
  );
}

describe('handOffTabFromCard', () => {
  afterEach(() => {
    cleanup();
  });

  it('Tab 在卡内最后一个可 Tab 边缘时，把焦点交出卡外（下一枚 chip）', () => {
    render(<CardHarness />);
    const cardRoot = document.getElementById('card-root')!;
    const last = document.getElementById('card-last')!;
    const ctxChip = document.getElementById('ctx-chip')!;

    last.focus();
    const handled = handOffTabFromCard(cardRoot, { shiftKey: false });
    expect(handled).toBe(true);
    expect(document.activeElement).toBe(ctxChip);
  });

  it('Shift+Tab 在卡内第一个可 Tab 边缘时，把焦点交出卡外（上一枚 chip / 触发器）', () => {
    render(<CardHarness />);
    const cardRoot = document.getElementById('card-root')!;
    document.getElementById('card-region')!.focus();
    const usage = document.getElementById('usage-chip')!;

    expect(handOffTabFromCard(cardRoot, { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(usage);
  });

  it('卡内中间元素的 Tab 不接管（自然顺序继续走，且不触发全文档扫描）', () => {
    render(<CardHarness extraInsideMiddle />);
    const cardRoot = document.getElementById('card-root')!;
    document.getElementById('card-region')!.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false })).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('card-region'));
  });

  it('display:none 容器里的按钮不会被当成焦点目标（缓存不吞 Tab）', () => {
    render(
      <>
        <button type="button" id="usage-chip">用量明细</button>
        <div data-testid="card-host">
          <div id="card-root">
            <button type="button" id="card-last">卡内最后一档</button>
          </div>
        </div>
        <div style={{ display: 'none' }}>
          <div id="hidden-wrap">
            <button type="button" id="hidden-a">隐藏A</button>
            <button type="button" id="hidden-b">隐藏B</button>
          </div>
        </div>
        <button type="button" id="ctx-chip">任务上下文窗口</button>
      </>,
    );
    const cardRoot = document.getElementById('card-root')!;
    document.getElementById('card-last')!.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false })).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('ctx-chip'));
  });

  it('卡内中间的 Tab 只扫卡片子树，不扫全文档（长聊天记录下的键盘性能）', () => {
    render(<CardHarness extraInsideMiddle />);
    const cardRoot = document.getElementById('card-root')!;
    document.getElementById('card-region')!.focus();
    const walkerSpy = vi.spyOn(document, 'createTreeWalker');
    expect(handOffTabFromCard(cardRoot, { shiftKey: false })).toBe(false);
    for (const call of walkerSpy.mock.calls) {
      expect(call[0]).toBe(cardRoot);
    }
    walkerSpy.mockRestore();
  });

  it('焦点不在卡内时不做任何事', () => {
    render(<CardHarness />);
    const cardRoot = document.getElementById('card-root')!;
    document.getElementById('ctx-chip')!.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false })).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('ctx-chip'));
  });

  it('卡片挂到 document.body 时，按触发器 anchor 位置交出 Tab 与 Shift+Tab 焦点', () => {
    function PortaledCardHarness() {
      return (
        <>
          <button type="button" id="prev-chip">上一枚 chip</button>
          <button type="button" id="usage-chip">用量明细</button>
          <button type="button" id="ctx-chip">任务上下文窗口</button>
          {createPortal(
            <div id="portaled-card-root">
              <button type="button" id="portaled-first">卡内第一项</button>
              <button type="button" id="portaled-last">卡内最后一项</button>
            </div>,
            document.body,
          )}
        </>
      );
    }

    render(<PortaledCardHarness />);
    const trigger = document.getElementById('usage-chip')!;
    const ctxChip = document.getElementById('ctx-chip')!;
    const cardRoot = document.getElementById('portaled-card-root')!;
    const first = document.getElementById('portaled-first')!;
    const last = document.getElementById('portaled-last')!;

    last.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false }, trigger)).toBe(true);
    expect(document.activeElement).toBe(ctxChip);

    first.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: true }, trigger)).toBe(true);
    expect(document.activeElement).toBe(trigger);

    expect(handOffTabIntoCard(cardRoot, { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(trigger);

    expect(handOffTabIntoCard(cardRoot, { shiftKey: false })).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it('anchor 自身不可 Tab 时，Shift+Tab 交回 anchor 之前的可 Tab 控件', () => {
    render(
      <>
        <button type="button" id="prev-chip">上一枚 chip</button>
        <div id="non-tabbable-anchor" tabIndex={-1}>非 Tab 触发器</div>
        <button type="button" id="ctx-chip">任务上下文窗口</button>
        {createPortal(
          <div id="portaled-card-root">
            <button type="button" id="portaled-only">卡内唯一项</button>
          </div>,
          document.body,
        )}
      </>,
    );
    const anchor = document.getElementById('non-tabbable-anchor')!;
    const cardRoot = document.getElementById('portaled-card-root')!;
    document.getElementById('portaled-only')!.focus();

    expect(handOffTabFromCard(cardRoot, { shiftKey: true }, anchor)).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('prev-chip'));
  });

  it('折叠的 details 内部按钮不计入卡片边缘，在 summary 上按 Tab 直接交出卡外', () => {
    render(
      <>
        <button type="button" id="usage-chip">触发器</button>
        <button type="button" id="after-chip">下一控件</button>
        {createPortal(
          <div id="portaled-card-root">
            <button type="button" id="compact-btn">压缩上下文</button>
            <details id="options-details">
              <summary id="options-summary">调整窗口</summary>
              <div>
                <button type="button" id="hidden-tier">500K</button>
                <details id="nested-details" open>
                  <summary id="nested-summary">嵌套项</summary>
                  <button type="button" id="nested-btn">嵌套按钮</button>
                </details>
              </div>
            </details>
          </div>,
          document.body,
        )}
      </>,
    );
    const trigger = document.getElementById('usage-chip')!;
    const afterChip = document.getElementById('after-chip')!;
    const cardRoot = document.getElementById('portaled-card-root')!;
    const compactBtn = document.getElementById('compact-btn')!;
    const summary = document.getElementById('options-summary')!;
    const details = document.getElementById('options-details') as HTMLDetailsElement;

    expect(collectTabbables(cardRoot)).toEqual([compactBtn, summary]);

    summary.tabIndex = 0;
    summary.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false }, trigger)).toBe(true);
    expect(document.activeElement).toBe(afterChip);

    details.open = true;
    expect(collectTabbables(cardRoot)).toEqual([
      compactBtn,
      summary,
      document.getElementById('hidden-tier')!,
      document.getElementById('nested-summary')!,
      document.getElementById('nested-btn')!,
    ]);
    summary.focus();
    expect(handOffTabFromCard(cardRoot, { shiftKey: false }, trigger)).toBe(false);
    expect(document.activeElement).toBe(summary);
  });
});
