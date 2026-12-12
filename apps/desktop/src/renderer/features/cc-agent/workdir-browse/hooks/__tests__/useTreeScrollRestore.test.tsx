// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { DirEntry } from '../../hooks/useFileTree';
import { flattenTree, type TreeRow } from '../../lib/treeRows';
import {
  _resetTreeScrollAnchorsForTests,
  loadTreeScrollAnchor,
  makeTreeScrollScope,
  saveTreeScrollAnchor,
} from '../../lib/treeScrollStore';
import { useTreeScrollRestore } from '../useTreeScrollRestore';
import { installTreeViewportStub, resetTestViewportSize, setTestViewportSize } from '../../__tests__/treeViewportStub';

function file(name: string): DirEntry {
  return { name, relPath: name, type: 'file', size: 1, mtimeMs: 0 };
}

function makeRows(names: string[]): TreeRow[] {
  return flattenTree(
    new Map([['', names.map((n) => file(n))]]),
    new Set(['']),
    null,
  );
}

const rows5 = makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

const originalResizeObserver = globalThis.ResizeObserver;

beforeAll(installTreeViewportStub);

beforeEach(() => {
  _resetTreeScrollAnchorsForTests();
  resetTestViewportSize();
  FakeResizeObserver.instances = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
});

afterEach(() => {
  cleanup();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalResizeObserver;
});

function Harness({
  scope,
  treeKey,
  rows,
  active = true,
}: {
  scope: string;
  treeKey: string;
  rows: TreeRow[];
  active?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onScroll = useTreeScrollRestore(scope, treeKey, rows, ref, active);
  return <div ref={ref} onScroll={onScroll} data-testid="viewport" />;
}

function viewportOf(container: HTMLElement): HTMLDivElement {
  return container.querySelector<HTMLDivElement>('[data-testid="viewport"]')!;
}

describe('useTreeScrollRestore', () => {
  it('滚动时把「顶部行 + 行内偏移」写进锚点', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    const { container } = render(<Harness scope={scope} treeKey="/repo" rows={rows5} />);
    const el = viewportOf(container);

    el.scrollTop = 8 + 2 * 29 + 4;
    fireEvent.scroll(el);

    expect(loadTreeScrollAnchor(scope)).toEqual({ rowKey: 'c.ts', offset: 4 });
  });

  it('挂载时恢复锚点（赶在绘制前）', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'd.ts', offset: 3 });

    const { container } = render(<Harness scope={scope} treeKey="/repo" rows={rows5} />);

    expect(viewportOf(container).scrollTop).toBe(8 + 3 * 29 + 3);
  });

  it('锚点行稍后才进树（数据未到）时保持等待，行出现即恢复', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'e.ts', offset: 0 });

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={rows5.slice(0, 3)} />,
    );
    expect(viewportOf(container).scrollTop).toBe(0);

    rerender(<Harness scope={scope} treeKey="/repo" rows={rows5} />);
    expect(viewportOf(container).scrollTop).toBe(8 + 4 * 29);
  });

  it('scope 变化后恢复新 scope 的锚点', () => {
    const scopeA = makeTreeScrollScope('tab-1', '/repo');
    const scopeB = makeTreeScrollScope('tab-1', '/repo::reveal');
    saveTreeScrollAnchor(scopeA, { rowKey: 'a.ts', offset: 0 });
    saveTreeScrollAnchor(scopeB, { rowKey: 'e.ts', offset: 0 });

    const { container, rerender } = render(
      <Harness scope={scopeA} treeKey="/repo" rows={rows5} />,
    );
    expect(viewportOf(container).scrollTop).toBe(8);

    rerender(<Harness scope={scopeB} treeKey="/repo" rows={rows5} />);
    expect(viewportOf(container).scrollTop).toBe(8 + 4 * 29);
  });

  it('容器不可见时忽略 scroll（隐藏态 scrollTop 复位不算用户位置）', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'c.ts', offset: 2 });
    setTestViewportSize(0);

    const { container } = render(<Harness scope={scope} treeKey="/repo" rows={rows5} />);
    const el = viewportOf(container);
    el.scrollTop = 0;
    fireEvent.scroll(el);

    expect(loadTreeScrollAnchor(scope)).toEqual({ rowKey: 'c.ts', offset: 2 });
  });

  it('非激活 tab 不恢复；切回激活时恢复（RSB 多标签）', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'd.ts', offset: 2 });

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={rows5} active={false} />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(0);

    rerender(<Harness scope={scope} treeKey="/repo" rows={rows5} active />);
    expect(el.scrollTop).toBe(8 + 3 * 29 + 2);
  });

  it('重新可见（0 → 非 0）时恢复锚点', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'd.ts', offset: 1 });
    setTestViewportSize(0);

    const { container } = render(<Harness scope={scope} treeKey="/repo" rows={rows5} />);
    expect(viewportOf(container).scrollTop).toBe(0);

    setTestViewportSize(600);
    FakeResizeObserver.instances[0].trigger();

    expect(viewportOf(container).scrollTop).toBe(8 + 3 * 29 + 1);
  });

  it('首次切到没有历史锚点的 scope 时继承切换前的顶部行（评审 P2）', () => {
    const scopeA = makeTreeScrollScope('tab-1', '/repo');
    const scopeB = makeTreeScrollScope('tab-1', '/repo::reveal');
    const { container, rerender } = render(
      <Harness scope={scopeA} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts'])} />,
    );
    const el = viewportOf(container);

    el.scrollTop = 8 + 2 * 29;
    fireEvent.scroll(el);

    rerender(
      <Harness scope={scopeB} treeKey="/repo" rows={makeRows(['x.ts', 'y.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts'])} />,
    );

    expect(loadTreeScrollAnchor(scopeB)).toEqual({ rowKey: 'c.ts', offset: 0 });
    expect(el.scrollTop).toBe(8 + 4 * 29);
  });

  it('换树（切项目 / 换远端）不继承旧树位置；新树无记录时回到顶部（评审 P2）', () => {
    const scopeA = makeTreeScrollScope('tab-1', '/repo-a');
    const scopeB = makeTreeScrollScope('tab-1', '/repo-b');
    const { container, rerender } = render(
      <Harness scope={scopeA} treeKey="/repo-a" rows={rows5} />,
    );
    const el = viewportOf(container);

    el.scrollTop = 8 + 4 * 29;
    fireEvent.scroll(el);
    expect(loadTreeScrollAnchor(scopeA)).toEqual({ rowKey: 'e.ts', offset: 0 });

    rerender(<Harness scope={scopeB} treeKey="/repo-b" rows={rows5} />);
    expect(loadTreeScrollAnchor(scopeB)).toBeNull();
    expect(el.scrollTop).toBe(0);
  });

  it('换树后新树有自己的记录：恢复它自己的记录，而不是顶部或旧树位置（评审 P2）', () => {
    const scopeA = makeTreeScrollScope('tab-1', '/repo-a');
    const scopeB = makeTreeScrollScope('tab-1', '/repo-b');
    saveTreeScrollAnchor(scopeB, { rowKey: 'c.ts', offset: 2 });

    const { container, rerender } = render(
      <Harness scope={scopeA} treeKey="/repo-a" rows={rows5} />,
    );
    const el = viewportOf(container);
    el.scrollTop = 8 + 4 * 29;
    fireEvent.scroll(el);

    rerender(<Harness scope={scopeB} treeKey="/repo-b" rows={rows5} />);
    expect(el.scrollTop).toBe(8 + 2 * 29 + 2);
    expect(loadTreeScrollAnchor(scopeA)).toEqual({ rowKey: 'e.ts', offset: 0 });
  });

  it('用户接管后的普通 resize 不回拉过期锚点；重新可见时仍恢复（评审 P2）', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'c.ts', offset: 0 });
    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts'])} />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(8 + 2 * 29);

    fireEvent.pointerDown(el);
    rerender(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['x.ts', 'y.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts'])} />,
    );
    expect(el.scrollTop).toBe(8 + 2 * 29);

    FakeResizeObserver.instances[0].trigger();
    expect(el.scrollTop).toBe(8 + 2 * 29);

    setTestViewportSize(0);
    FakeResizeObserver.instances[0].trigger();
    setTestViewportSize(600);
    FakeResizeObserver.instances[0].trigger();
    expect(el.scrollTop).toBe(8 + 4 * 29);
  });

  it('锚点行因上方插入而位移时，视图继续跟随锚点行（直到用户滚动）', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'c.ts', offset: 0 });

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts'])} />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(8 + 2 * 29);

    rerender(<Harness scope={scope} treeKey="/repo" rows={makeRows(['x.ts', 'y.ts', 'a.ts', 'b.ts', 'c.ts'])} />);
    expect(el.scrollTop).toBe(8 + 4 * 29);
  });

  it('程序性恢复写入被钳位后触发的 scroll 事件不结束 pending', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'f.ts', offset: 0 });
    setTestViewportSize(100);

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'])} />,
    );
    const el = viewportOf(container);
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 190 });
    rerender(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'])} />,
    );
    expect(el.scrollTop).toBe(90);

    fireEvent.scroll(el);

    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 300 });
    rerender(
      <Harness
        scope={scope}
        treeKey="/repo"
        rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts', 'h.ts', 'i.ts', 'j.ts'])}
      />,
    );
    expect(el.scrollTop).toBe(8 + 5 * 29);
  });

  it('浏览器 scroll anchoring 微调（顶部仍是锚点行）不结束 pending', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'c.ts', offset: 10 });

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts', 'd.ts'])} />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(8 + 2 * 29 + 10);

    el.scrollTop = 8 + 2 * 29 + 2;
    fireEvent.scroll(el);

    rerender(<Harness scope={scope} treeKey="/repo" rows={makeRows(['x.ts', 'y.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts'])} />);
    expect(el.scrollTop).toBe(8 + 4 * 29 + 10);
  });

  it('用户点击行（pointerdown）后，后续 rows 变化不再回拉锚点', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'c.ts', offset: 0 });

    const { container, rerender } = render(
      <Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts', 'c.ts'])} />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(8 + 2 * 29);

    fireEvent.pointerDown(el);

    rerender(<Harness scope={scope} treeKey="/repo" rows={makeRows(['x.ts', 'y.ts', 'a.ts', 'b.ts', 'c.ts'])} />);
    expect(el.scrollTop).toBe(8 + 2 * 29);
  });

  it('用户滚动后，后续 rows 变化不再把视图拉回旧锚点', () => {
    const scope = makeTreeScrollScope('tab-1', '/repo');
    saveTreeScrollAnchor(scope, { rowKey: 'e.ts', offset: 0 });

    const { container, rerender } = render(<Harness scope={scope} treeKey="/repo" rows={rows5} />);
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(8 + 4 * 29);

    el.scrollTop = 0;
    fireEvent.scroll(el);
    rerender(<Harness scope={scope} treeKey="/repo" rows={makeRows(['a.ts', 'b.ts'])} />);

    expect(el.scrollTop).toBe(0);
    expect(loadTreeScrollAnchor(scope)).toEqual({ rowKey: 'a.ts', offset: 0 });
  });
});
