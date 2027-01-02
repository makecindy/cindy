// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';
import { _resetTreeScrollAnchorsForTests } from '../lib/treeScrollStore';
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

const children: DirEntry[] = Array.from({ length: 200 }, (_, i) =>
  file(`f${String(i).padStart(3, '0')}.ts`, 'd'),
);

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', [directory('d')]],
      ['d', children],
    ]),
    expanded: new Set(['', 'd']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    storeKey: '/repo::hidden',
    treeIdentityKey: '/repo',
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

describe('FileTreeView 行内编辑不受虚拟化回收影响', () => {
  it('重命名行不在视口内也渲染：滚走不丢草稿、不重挂载抢焦点', () => {
    setTestViewportSize(300);
    const onRenameSubmit = vi.fn();
    const onRenameCancel = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
        renamingPath="d/f150.ts"
        onRenameSubmit={onRenameSubmit}
        onRenameCancel={onRenameCancel}
      />,
    );

    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    expect(input?.value).toBe('f150.ts');
    expect(document.activeElement).toBe(input);

    fireEvent.change(input!, { target: { value: 'renamed.ts' } });
    const scroller = container.firstElementChild as HTMLElement;
    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);

    const afterScroll = container.querySelector<HTMLInputElement>('input');
    expect(afterScroll).toBe(input);
    expect(afterScroll?.value).toBe('renamed.ts');
    expect(document.activeElement).toBe(afterScroll);

    fireEvent.keyDown(afterScroll!, { key: 'Enter' });
    expect(onRenameSubmit).toHaveBeenCalledWith('renamed.ts');
    expect(onRenameCancel).not.toHaveBeenCalled();
  });

  it('新建行同样被钉住：滚动后输入保留并可提交', () => {
    setTestViewportSize(300);
    const onPendingSubmit = vi.fn();
    const onPendingCancel = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
        pendingCreate={{ kind: 'file', parentRel: 'd' }}
        onPendingSubmit={onPendingSubmit}
        onPendingCancel={onPendingCancel}
      />,
    );
    const input = () => container.querySelector<HTMLInputElement>('input');
    expect(input()?.placeholder).toBe('untitled');
    expect(document.activeElement).toBe(input());

    const scroller = container.firstElementChild as HTMLElement;
    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);
    expect(input()).not.toBeNull();

    fireEvent.change(input()!, { target: { value: 'notes.md' } });
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    expect(input()?.value).toBe('notes.md');

    fireEvent.keyDown(input()!, { key: 'Enter' });
    expect(onPendingSubmit).toHaveBeenCalledWith('notes.md');
    expect(onPendingCancel).not.toHaveBeenCalled();
  });

  it('普通行照旧按视口回收（钉住的只有编辑行）', () => {
    setTestViewportSize(300);
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        scrollScope="tab-1"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onRetry={vi.fn()}
        renamingPath="d/f150.ts"
        onRenameSubmit={vi.fn()}
        onRenameCancel={vi.fn()}
      />,
    );
    const scroller = container.firstElementChild as HTMLElement;
    const rendered = () => scroller.querySelectorAll('[data-relpath]').length;

    expect(rendered()).toBeLessThan(60);
    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);
    expect(rendered()).toBeLessThan(60);
  });
});

describe('FileTreeView 重命名输入法 Escape', () => {
  it('keeps draft on composing Escape, then cancels once after composition ends', () => {
    const onCancel = vi.fn();
    const { container } = render(<FileTreeView tree={makeTree()} scrollScope="tab-1" selectedPath={null} onSelectFile={vi.fn()} onRetry={vi.fn()} renamingPath="d/f150.ts" onRenameSubmit={vi.fn()} onRenameCancel={onCancel} />);
    const input = container.querySelector<HTMLInputElement>('input')!;
    fireEvent.change(input, { target: { value: '新名称.ts' } }); fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true }); fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect.soft(container.querySelector('input')).toBe(input); expect.soft(input.value).toBe('新名称.ts'); expect.soft(onCancel).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
