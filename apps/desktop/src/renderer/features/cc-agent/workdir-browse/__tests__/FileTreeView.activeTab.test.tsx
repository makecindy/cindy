// @vitest-environment jsdom

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';
import {
  flushTreeVirtualizerScrollReset,
  installTreeViewportStub,
  resetTestViewportSize,
} from './treeViewportStub';

beforeAll(installTreeViewportStub);

const entries: DirEntry[] = [
  { name: 'index.ts', relPath: 'index.ts', type: 'file', size: 10, mtimeMs: 1 },
  { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 2 },
];

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([['', entries]]),
    expanded: new Set(['']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    storeKey: 'test-store',
    treeIdentityKey: 'test-store',
    showIgnoredDirsSupported: true,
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

describe('FileTreeView active prop（隐藏 tab 不渲染行，容器保留）', () => {
  it('active 翻转时滚动容器同一节点，scrollTop 跨隐藏存活（评审 P2）', async () => {
    const { container, rerender } = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const scroller = container.querySelector('.tree-hscroll') as HTMLElement;
    expect(scroller).not.toBeNull();
    scroller.scrollTop = 200;

    rerender(
      <FileTreeView
        active={false}
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const hiddenScroller = container.querySelector('.tree-hscroll') as HTMLElement;
    expect(hiddenScroller).not.toBeNull();
    expect(hiddenScroller).toBe(scroller);
    expect(hiddenScroller.scrollTop).toBe(200);

    rerender(
      <FileTreeView
        active
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('[data-relpath]')).toHaveLength(2);
    expect((container.querySelector('.tree-hscroll') as HTMLElement).scrollTop).toBe(200);
  });

  it('不传 active（doc 侧栏等单宿主场景）与 active=true 都照常渲染', () => {
    const defaulted = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(defaulted.container.querySelectorAll('[data-relpath]')).toHaveLength(2);
    cleanup();

    const explicit = render(
      <FileTreeView
        active
        tree={makeTree()}
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(explicit.container.querySelectorAll('[data-relpath]')).toHaveLength(2);
  });
});