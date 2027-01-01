// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView, type FileTreeViewHandle } from '../FileTreeView';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';
import {
  flushTreeVirtualizerScrollReset,
  installTreeViewportStub,
  resetTestViewportSize,
  setTestViewportSize,
} from './treeViewportStub';

beforeAll(installTreeViewportStub);

const globalsSrc = readFileSync(
  resolve(__dirname, '..', '..', '..', '..', 'styles', 'globals.css'),
  'utf8',
);

const rootEntries: DirEntry[] = [
  { name: 'cat.png', relPath: 'cat.png', type: 'file', size: 10, mtimeMs: 1 },
  { name: 'deep', relPath: 'deep', type: 'directory', size: 0, mtimeMs: 2 },
];
const deepEntries: DirEntry[] = [
  { name: 'l2', relPath: 'deep/l2', type: 'directory', size: 0, mtimeMs: 3 },
];
const deeperEntries: DirEntry[] = [
  { name: 'l3', relPath: 'deep/l2/l3', type: 'directory', size: 0, mtimeMs: 4 },
];
const otherEntries: DirEntry[] = [
  { name: 'l2', relPath: 'other/l2', type: 'directory', size: 0, mtimeMs: 5 },
];
const otherDeeperEntries: DirEntry[] = [
  { name: 'l3', relPath: 'other/l2/l3', type: 'directory', size: 0, mtimeMs: 6 },
];

function makeFarTargetsTree(): UseFileTreeReturn {
  const many: DirEntry[] = Array.from({ length: 120 }, (_, i) => ({
    name: `f${i}.ts`,
    relPath: `f${i}.ts`,
    type: 'file',
    size: 1,
    mtimeMs: 0,
  }));
  return {
    entries: new Map([
      ['', [...many, rootEntries[1], { name: 'other', relPath: 'other', type: 'directory', size: 0, mtimeMs: 5 }]],
      ['deep', deepEntries],
      ['deep/l2', deeperEntries],
      ['other', otherEntries],
      ['other/l2', otherDeeperEntries],
    ]),
    expanded: new Set(['', 'deep', 'deep/l2', 'other', 'other/l2']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    storeKey: 'test-store',
    treeIdentityKey: 'test-store',
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', rootEntries],
      ['deep', deepEntries],
      ['deep/l2', deeperEntries],
    ]),
    expanded: new Set(['', 'deep', 'deep/l2']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    showIgnoredDirsSupported: true,
    storeKey: 'test-store',
    treeIdentityKey: 'test-store',
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

afterEach(async () => {
  await flushTreeVirtualizerScrollReset();
  cleanup();
  resetTestViewportSize();
});

function rect(left: number, right: number): DOMRect {
  return {
    left,
    right,
    top: 0,
    bottom: 28,
    width: right - left,
    height: 28,
    x: left,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('FileTreeView 横向滚动契约', () => {
  it('滚动容器承接横向溢出，并挂常显横条样式钩子（tree-hscroll）', () => {
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    const scroll = container.firstElementChild as HTMLElement;
    expect(scroll.className).toContain('overflow-auto');
    expect(scroll.className).toContain('tree-hscroll');
  });

  it('文件行 / 重命名行 / 新建行都按内容撑宽（min-w-max），深层缩进不再挤没内容', () => {
    render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
        renamingPath="cat.png"
        onRenameSubmit={vi.fn()}
        onRenameCancel={vi.fn()}
        pendingCreate={{ kind: 'file', parentRel: '' }}
        onPendingSubmit={vi.fn()}
        onPendingCancel={vi.fn()}
      />,
    );

    const deepRow = screen.getByText('l3').closest('[data-relpath]');
    expect(deepRow?.className).toContain('min-w-max');

    const renameRow = screen.getByDisplayValue('cat.png').parentElement;
    expect(renameRow?.className).toContain('min-w-max');

    const pendingRow = screen.getByPlaceholderText('untitled').parentElement;
    expect(pendingRow?.className).toContain('min-w-max');
  });

  it('reveal 目标行时把横轴也拉进可见区（深层宽行不会停在视口右侧外面）', () => {
    const ref = createRef<FileTreeViewHandle>();
    const { container } = render(
      <FileTreeView
        ref={ref}
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    const scroll = container.firstElementChild as HTMLElement;
    const row = scroll.querySelector<HTMLElement>('[data-relpath="deep/l2/l3"]');
    expect(row).toBeTruthy();

    scroll.getBoundingClientRect = () => rect(0, 200);
    row!.getBoundingClientRect = () => rect(40, 320);

    ref.current?.scrollToPath('deep/l2/l3');

    expect(scroll.scrollLeft).toBe(120);
  });

  it('目标行还没进虚拟窗口时，挂载后仍会把横轴对齐（不依赖固定时刻的尝试）', async () => {
    setTestViewportSize(300);
    const ref = createRef<FileTreeViewHandle>();
    const { container } = render(
      <FileTreeView
        ref={ref}
        tree={makeFarTargetsTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const scroll = container.firstElementChild as HTMLElement;
    expect(scroll.querySelector('[data-relpath="deep/l2/l3"]')).toBeNull();

    ref.current?.scrollToPath('deep/l2/l3');

    scroll.scrollTop = 122 * 29;
    fireEvent.scroll(scroll);
    const row = scroll.querySelector<HTMLElement>('[data-relpath="deep/l2/l3"]');
    expect(row).toBeTruthy();

    scroll.getBoundingClientRect = () => rect(0, 200);
    row!.getBoundingClientRect = () => rect(40, 320);

    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

    expect(scroll.scrollLeft).toBe(120);
  });

  it('连续两次导航时，旧目标挂载不会把横轴从最新目标拉回去', async () => {
    setTestViewportSize(300);
    const ref = createRef<FileTreeViewHandle>();
    const { container } = render(
      <FileTreeView
        ref={ref}
        tree={makeFarTargetsTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const scroll = container.firstElementChild as HTMLElement;

    ref.current?.scrollToPath('deep/l2/l3');
    ref.current?.scrollToPath('other/l2/l3');

    scroll.scrollTop = 122 * 29;
    fireEvent.scroll(scroll);
    const staleRow = scroll.querySelector<HTMLElement>('[data-relpath="deep/l2/l3"]');
    expect(staleRow).toBeTruthy();
    scroll.getBoundingClientRect = () => rect(0, 200);
    staleRow!.getBoundingClientRect = () => rect(40, 700);

    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

    expect(scroll.scrollLeft).toBe(0);
  });

  it('随后导航到树里不存在的路径，也会作废上一次的对齐任务', async () => {
    setTestViewportSize(300);
    const ref = createRef<FileTreeViewHandle>();
    const { container } = render(
      <FileTreeView
        ref={ref}
        tree={makeFarTargetsTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const scroll = container.firstElementChild as HTMLElement;

    ref.current?.scrollToPath('deep/l2/l3');
    ref.current?.scrollToPath('nope/missing.ts');

    scroll.scrollTop = 122 * 29;
    fireEvent.scroll(scroll);
    const staleRow = scroll.querySelector<HTMLElement>('[data-relpath="deep/l2/l3"]');
    expect(staleRow).toBeTruthy();
    scroll.getBoundingClientRect = () => rect(0, 200);
    staleRow!.getBoundingClientRect = () => rect(40, 700);

    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

    expect(scroll.scrollLeft).toBe(0);
  });
});

describe('globals.css 里的 .tree-hscroll 规则', () => {
  it('横向 thumb 用 --msg-scrollbar（不是透明）', () => {
    expect(globalsSrc).toMatch(
      /\.tree-hscroll::-webkit-scrollbar-thumb:horizontal\s*\{\s*background-color:\s*var\(--msg-scrollbar\);\s*\}/,
    );
  });

  it('横向槽厚 12px，与全局纵向槽宽对齐', () => {
    expect(globalsSrc).toMatch(
      /\.tree-hscroll::-webkit-scrollbar:horizontal\s*\{\s*height:\s*12px;\s*\}/,
    );
    expect(globalsSrc).toMatch(/::-webkit-scrollbar\s*\{\s*width:\s*12px;\s*\}/);
  });

  it('回收宽行不缩小横向范围；换 storeKey 当轮不测量，旧占位宽不写回', () => {
    let contentWidth = 200;
    const { container, rerender } = render(
      <FileTreeView tree={makeTree()} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    const inner = container.querySelector<HTMLElement>('div.relative.w-full')!;
    Object.defineProperty(inner, 'scrollWidth', {
      configurable: true,
      get() {
        const spacer = inner.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]');
        const spacerWidth = spacer ? parseInt(spacer.style.width, 10) || 0 : 0;
        return Math.max(contentWidth, spacerWidth);
      },
    });

    contentWidth = 500;
    rerender(
      <FileTreeView tree={makeTree()} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(
      container.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]')?.style.width,
    ).toBe('500px');

    contentWidth = 200;
    rerender(
      <FileTreeView tree={makeTree()} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(
      container.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]')?.style.width,
    ).toBe('500px');

    contentWidth = 200;
    const toggledTree = { ...makeTree(), storeKey: 'test-store::reveal', treeIdentityKey: 'test-store' };
    rerender(
      <FileTreeView tree={toggledTree} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(
      container.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]')?.style.width,
    ).toBe('200px');

    contentWidth = 800;
    const switchedTree = { ...makeFarTargetsTree(), storeKey: 'test-store-2', treeIdentityKey: 'test-store-2' };
    rerender(
      <FileTreeView tree={switchedTree} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(
      container.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]')?.style.width,
    ).toBe('800px');
  });

  it('视口宽度不算内容宽：短名不产生占位，缩窄面板后没有空白横滚', () => {
    const { container, rerender } = render(
      <FileTreeView tree={makeTree()} scrollScope="tab-vw" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    const inner = container.querySelector<HTMLElement>('div.relative.w-full')!;
    Object.defineProperty(inner, 'scrollWidth', { configurable: true, value: 400 });
    Object.defineProperty(inner, 'clientWidth', { configurable: true, value: 400 });
    rerender(
      <FileTreeView tree={makeTree()} scrollScope="tab-vw" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(container.querySelector('[data-testid="tree-horizontal-extent"]')).toBeNull();

    Object.defineProperty(inner, 'scrollWidth', { configurable: true, value: 200 });
    Object.defineProperty(inner, 'clientWidth', { configurable: true, value: 200 });
    rerender(
      <FileTreeView tree={makeTree()} scrollScope="tab-vw" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(container.querySelector('[data-testid="tree-horizontal-extent"]')).toBeNull();

    Object.defineProperty(inner, 'scrollWidth', { configurable: true, value: 500 });
    rerender(
      <FileTreeView tree={makeTree()} scrollScope="tab-vw" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(
      container.querySelector<HTMLElement>('[data-testid="tree-horizontal-extent"]')?.style.width,
    ).toBe('500px');
  });
});
