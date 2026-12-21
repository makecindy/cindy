// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileBrowserGridList } from '@/session/FileBrowserGridList';
import type { FileBrowserGridItem } from '@/session/fileBrowserGrid';

vi.mock('@legendapp/list/react-native', () => ({
  LegendList: ({ data, keyExtractor, maintainVisibleContentPosition, numColumns }: {
    data: FileBrowserGridItem[];
    keyExtractor: (item: FileBrowserGridItem, index: number) => string;
    maintainVisibleContentPosition: boolean;
    numColumns: number;
  }) => (
    <div data-columns={numColumns} data-maintain={maintainVisibleContentPosition}>
      {data.map((item, index) => <span key={keyExtractor(item, index)}>{item.name}</span>)}
    </div>
  ),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
const files = ['alpha', 'beta', 'gamma'].map((name): FileBrowserGridItem => ({
  key: 'file:' + name, name, relPath: name, kind: 'file', thumb: 'generic', metaLabel: '', sizeBytes: 0, mtimeMs: 0,
}));

function render(numColumns: number, directoryKey = 'first', data = files) {
  act(() => root.render(
    <FileBrowserGridList directoryKey={directoryKey} numColumns={numColumns} data={data} renderItem={() => null} />,
  ));
  return container.firstElementChild!;
}

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

describe('file grid column changes', () => {
  it('keeps the list and file identities when columns and indices change', () => {
    const grid = render(6);
    const beta = grid.children[1];
    expect(render(5, 'first', files.slice(1))).toBe(grid);
    expect(grid.getAttribute('data-columns')).toBe('5');
    expect(grid.getAttribute('data-maintain')).toBe('true');
    expect(grid.firstElementChild).toBe(beta);
    expect(render(6)).toBe(grid);
    expect(grid.children[1]).toBe(beta);
  });

  it('starts a fresh grid for a different directory', () => {
    const grid = render(6);
    expect(render(6, 'second')).not.toBe(grid);
  });
});
