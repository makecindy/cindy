// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';
import {
  _resetTreeScrollAnchorsForTests,
  loadTreeScrollAnchor,
  makeTreeScrollScope,
  saveTreeScrollAnchor,
} from '../lib/treeScrollStore';
import {
  flushTreeVirtualizerScrollReset,
  installTreeViewportStub,
  resetTestViewportSize,
  setTestViewportSize,
} from './treeViewportStub';

beforeAll(installTreeViewportStub);

beforeEach(() => {
  _resetTreeScrollAnchorsForTests();
});

afterEach(async () => {
  await flushTreeVirtualizerScrollReset();
  cleanup();
  resetTestViewportSize();
});

function file(name: string, parent = ''): DirEntry {
  return {
    name,
    relPath: parent ? `${parent}/${name}` : name,
    type: 'file',
    size: 1,
    mtimeMs: 0,
  };
}

function directory(relPath: string): DirEntry {
  return { name: relPath, relPath, type: 'directory', size: 0, mtimeMs: 0 };
}

function makeTree(opts: {
  entries: Array<readonly [string, readonly DirEntry[]]>;
  expanded?: string[];
  storeKey?: string;
}): UseFileTreeReturn {
  const storeKey = opts.storeKey ?? 'workdir::hidden';
  return {
    entries: new Map(opts.entries),
    expanded: new Set(opts.expanded ?? ['']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    storeKey,
    treeIdentityKey: storeKey.split('::')[0],
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

function viewportOf(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement;
}

describe('FileTreeView 虚拟滚动', () => {
  it('长列表只渲染视口内的行（视口 300px / 200 行）', () => {
    setTestViewportSize(300);
    const entries: DirEntry[] = Array.from({ length: 200 }, (_, i) =>
      file(`f${String(i).padStart(3, '0')}.ts`),
    );
    const { container } = render(
      <FileTreeView
        tree={makeTree({ entries: [['', entries]] })}
        scrollScope="tab-a"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const el = viewportOf(container);

    const rendered = el.querySelectorAll('[data-relpath]');
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(entries.length);
    expect(rendered[0].getAttribute('data-relpath')).toBe('f000.ts');

    el.scrollTop = 200 * 29;
    fireEvent.scroll(el);
    const afterScroll = el.querySelectorAll('[data-relpath]');
    expect(
      [...afterScroll].some(
        (row) => row.getAttribute('data-relpath') === 'f199.ts',
      ),
    ).toBe(true);
    expect(
      [...afterScroll].some((row) => row.getAttribute('data-relpath') === 'f000.ts'),
    ).toBe(false);
  });

  it('首挂载即隐藏（active=false，滚动元素未交给虚拟器）不渲染任何行', () => {
    const entries: DirEntry[] = Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`));
    const { container } = render(
      <FileTreeView
        tree={makeTree({ entries: [['', entries]] })}
        scrollScope="tab-a"
        active={false}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(viewportOf(container).querySelectorAll('[data-relpath]')).toHaveLength(0);
  });

  it('可见过再隐藏（active 翻转）保留最后一个视口的行，且行数有界', () => {
    setTestViewportSize(300);
    const entries: DirEntry[] = Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`));
    const tree = makeTree({ entries: [['', entries]] });
    const { container, rerender } = render(
      <FileTreeView tree={tree} scrollScope="tab-a" active selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} />,
    );
    const el = viewportOf(container);
    expect(el.querySelectorAll('[data-relpath]').length).toBeGreaterThan(0);

    rerender(
      <FileTreeView
        tree={tree}
        scrollScope="tab-a"
        active={false}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const hiddenRows = el.querySelectorAll('[data-relpath]').length;
    expect(hiddenRows).toBeGreaterThan(0);
    expect(hiddenRows).toBeLessThan(60);
  });
});

describe('FileTreeView 滚动位置保持', () => {
  it('同一 store 上不同 tab（scrollScope）各自恢复各自的位置', () => {
    const storeKey = '/repo::hidden';
    const tree = makeTree({
      entries: [
        ['', [file('a.ts'), file('b.ts'), file('c.ts'), file('d.ts')]],
      ],
      storeKey,
    });
    saveTreeScrollAnchor(makeTreeScrollScope('tab-a', storeKey), {
      rowKey: 'c.ts',
      offset: 5,
    });

    const { container } = render(
      <>
        <div data-testid="tab-a">
          <FileTreeView
            tree={tree}
            scrollScope="tab-a"
            selectedPath={null}
            onSelectFile={vi.fn()}
            onRetry={vi.fn()}
          />
        </div>
        <div data-testid="tab-b">
          <FileTreeView
            tree={tree}
            scrollScope="tab-b"
            selectedPath={null}
            onSelectFile={vi.fn()}
            onRetry={vi.fn()}
          />
        </div>
      </>,
    );
    const elA = container.querySelector<HTMLElement>('[data-testid="tab-a"]')!
      .firstElementChild as HTMLElement;
    const elB = container.querySelector<HTMLElement>('[data-testid="tab-b"]')!
      .firstElementChild as HTMLElement;

    expect(elA.scrollTop).toBe(8 + 2 * 29 + 5);
    expect(elB.scrollTop).toBe(0);

    elB.scrollTop = 8 + 3 * 29;
    fireEvent.scroll(elB);
    expect(loadTreeScrollAnchor(makeTreeScrollScope('tab-b', storeKey))).toEqual({
      rowKey: 'd.ts',
      offset: 0,
    });
    expect(loadTreeScrollAnchor(makeTreeScrollScope('tab-a', storeKey))).toEqual({
      rowKey: 'c.ts',
      offset: 5,
    });
  });

  it('隐藏被忽略的目录再显示时，回到放行态原来的位置', () => {
    const hiddenKey = '/repo::hidden';
    const revealKey = '/repo::reveal';
    const hiddenTree = makeTree({
      entries: [['', [file('src.ts'), directory('node_modules')]]],
      expanded: [''],
      storeKey: hiddenKey,
    });
    const revealTree = makeTree({
      entries: [
        ['', [file('src.ts'), directory('node_modules')]],
        ['node_modules', [file('pkg.json', 'node_modules')]],
      ],
      expanded: ['', 'node_modules'],
      storeKey: revealKey,
    });

    const { container, rerender } = render(
      <FileTreeView
        tree={revealTree}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const el = viewportOf(container);

    el.scrollTop = 8 + 2 * 29;
    fireEvent.scroll(el);

    rerender(
      <FileTreeView
        tree={hiddenTree}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    el.scrollTop = 0;
    fireEvent.scroll(el);

    rerender(
      <FileTreeView
        tree={revealTree}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(el.scrollTop).toBe(8 + 2 * 29);
  });

  it('锚点行不存在（首帧数据未到）时不乱滚，行到达后恢复', () => {
    const storeKey = '/repo::reveal';
    saveTreeScrollAnchor(makeTreeScrollScope('tab-1', storeKey), {
      rowKey: 'e.ts',
      offset: 0,
    });

    const seedTree = makeTree({
      entries: [['', [file('a.ts')]]],
      storeKey,
    });
    const fullTree = makeTree({
      entries: [['', [file('a.ts'), file('b.ts'), file('c.ts'), file('d.ts'), file('e.ts')]]],
      storeKey,
    });

    const { container, rerender } = render(
      <FileTreeView
        tree={seedTree}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const el = viewportOf(container);
    expect(el.scrollTop).toBe(0);

    rerender(
      <FileTreeView
        tree={fullTree}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(el.scrollTop).toBe(8 + 4 * 29);
  });
});
