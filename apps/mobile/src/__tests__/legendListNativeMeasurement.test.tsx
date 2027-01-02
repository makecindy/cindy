// @vitest-environment jsdom
import { act, createElement as el, Fragment, StrictMode, useImperativeHandle, useLayoutEffect, useRef, type ElementType, type ReactNode } from 'react';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LegendListProps, LegendListRef } from '@legendapp/list/react-native';
import { estimateMobileEntryRowHeight, seekMobileMessageListEnd } from '@/session/messageScroll';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';

const native = vi.hoisted(() => {
  (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager = {};
  return { viewport: 480, offset: 0, heldReads: [] as (() => void)[], holdRetries: false, invalidRow: '', invalidReads: 0, reads: new Map<string, number>(), layouts: new Map<Element, (event: unknown) => void>() };
});
const heightOf = (row: string) => row === 'b' ? 100 : row.startsWith('reply') ? 900 : row === 'footer' ? 40 : 60;
const rowHeight = (node: Element) => [...node.querySelectorAll('[data-row]')].reduce((sum, row) => sum + heightOf(row.getAttribute('data-row')!), 0);

vi.mock('react-native', () => {
  function View({ children, onLayout, ref, style }: { children?: ReactNode; style?: unknown; onLayout?: (event: unknown) => void; ref?: React.Ref<unknown> }) {
    const node = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => ({
      measure: (done: (...frame: number[]) => void) => {
        const row = node.current!.querySelector('[data-row]')?.getAttribute('data-row') ?? '';
        native.reads.set(row, (native.reads.get(row) ?? 0) + 1);
        if (row === native.invalidRow && native.invalidReads > 0) {
          native.invalidReads -= 1;
          done(NaN, NaN, NaN, NaN, NaN, NaN);
        } else {
          const height = rowHeight(node.current!);
          if (native.holdRetries && row === native.invalidRow) native.heldReads.push(() => done(0, 0, 390, height, 0, 0));
          else done(0, 0, 390, height, 0, 0);
        }
      },
    }));
    useLayoutEffect(() => {
      const current = node.current!;
      if (onLayout) native.layouts.set(current, onLayout);
      return () => { native.layouts.delete(current); };
    }, [onLayout]);
    const { height, opacity } = Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) as { height?: number; opacity?: number };
    return el('div', { ref: node, 'data-height': height, 'data-opacity': opacity }, children);
  }
  function ScrollView({ children, onLayout, onScroll, contentOffset, ref }: { children?: ReactNode; onLayout?: (event: unknown) => void; onScroll?: (event: unknown) => void; contentOffset?: { y: number }; ref?: React.Ref<unknown> }) {
    const layout = useRef(onLayout);
    const scroll = useRef(onScroll);
    scroll.current = onScroll;
    const scrollTo = ({ y = 0 }: { y?: number }) => {
      native.offset = y;
      scroll.current?.({ nativeEvent: { contentOffset: { x: 0, y }, contentSize: { width: 390, height: 10_000 }, layoutMeasurement: { width: 390, height: native.viewport } } });
    };
    useImperativeHandle(ref, () => ({
      measure: (done: (...frame: number[]) => void) => done(0, 0, 390, native.viewport, 0, 0),
      scrollTo, scrollToEnd: () => {},
    }));
    useLayoutEffect(() => {
      native.offset = contentOffset?.y ?? 0;
      layout.current?.({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: native.viewport } } });
    }, []);
    return el('div', null, children);
  }
  class Value {
    constructor(private current: number) {}
    setValue(next: number) { this.current = next; }
    interpolate() { return this; }
    addListener() { return ''; }
    removeListener() {}
  }
  return {
    View, ScrollView, Text: View, RefreshControl: () => null,
    Animated: { View, ScrollView, Value, event: () => () => {}, add: (value: Value) => value },
    Platform: { OS: 'ios', select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default },
    StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) },
    Dimensions: { get: () => ({ width: 390, height: native.viewport }) },
    I18nManager: { isRTL: false }, PixelRatio: { get: () => 3 },
    unstable_batchedUpdates: (run: () => void) => run(),
  };
});

const entry = join(dirname(createRequire(import.meta.url).resolve('@legendapp/list/react-native')), 'react-native.mjs');
const nativeEntry = pathToFileURL(entry).href;
let container: HTMLDivElement;
let root: Root;
let failures: unknown[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  native.invalidRow = ''; native.invalidReads = 0; native.layouts.clear(); native.reads.clear(); failures = [];
  native.offset = 0; native.heldReads = []; native.holdRetries = false;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container, { onUncaughtError: error => { failures.push(error); } });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove(); vi.restoreAllMocks(); vi.useRealTimers();
});

type ListProps = Partial<LegendListProps<string>>;
const list: { current: LegendListRef | null } = { current: null };
const opacity = () => container.querySelector('[data-opacity]')?.getAttribute('data-opacity');
const sizeOfB = () => {
  const { positionAtIndex } = list.current!.getState();
  return positionAtIndex(2)! - positionAtIndex(1)!;
};
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function renderList(props: ListProps = {}, Wrapper: ElementType = Fragment) {
  const { LegendList } = await vi.importActual<typeof import('@legendapp/list/react-native')>(nativeEntry);
  await act(async () => {
    root.render(el(Wrapper, null, el(LegendList<string>, {
      ref: list, data: ['a', 'b', 'c'], keyExtractor: (item: string) => item, estimatedItemSize: 180, recycleItems: false,
      renderItem: ({ item }: { item: string }) => el('p', { 'data-row': item }, item),
      ...props,
    })));
  });
}

async function layoutRows(rows: string[], height?: number) {
  await act(async () => {
    for (const [node, onLayout] of [...native.layouts]) {
      const row = node.querySelector('[data-row]')?.getAttribute('data-row') ?? '';
      if (rows.includes(row)) {
        onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: height ?? heightOf(row) } } });
      }
    }
  });
}

it.each([0, 1])('settles a bottom-aligned list after %i invalid native row measurements', async invalidReads => {
  native.invalidRow = 'b'; native.invalidReads = invalidReads;
  await renderList({ alignItemsAtEnd: true });
  await layoutRows(['a', 'b', 'c']);
  expect(failures).toEqual([]);
  expect(native.invalidReads).toBe(0);
  expect([...container.querySelectorAll('[data-row]')].map(row => row.textContent).sort()).toEqual(['a', 'b', 'c']);
  const bottomAlignedGap = native.viewport - 60 - 100 - 60;
  expect(container.querySelector(`[data-height="${bottomAlignedGap}"]`)).not.toBeNull();
  expect(opacity()).toBe('1');
});

const placements: [string, ListProps][] = [
  ['top-aligned', {}],
  ['bottom-aligned', { alignItemsAtEnd: true }],
  ['opened at the end', { alignItemsAtEnd: true, initialScrollAtEnd: true }],
  ['opened at a row', { initialScrollIndex: 1 }],
];

it.each(placements)('re-measures one invalid row of a %s list without another layout event', async (_name, props) => {
  native.invalidRow = 'b'; native.invalidReads = 1;
  await renderList(props);
  await layoutRows(['a', 'c']);
  await advance(500);
  expect(failures).toEqual([]);
  expect(opacity()).toBe('1');
  expect(native.reads.get('b')).toBe(2);
  expect(sizeOfB()).toBe(100);
});

it.each(placements)('shows a %s list at the estimated size when a row never measures, then corrects it', async (_name, props) => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList(props);
  await layoutRows(['a', 'c']);
  await layoutRows(['b'], NaN);
  await advance(500);
  expect(failures).toEqual([]);
  expect(opacity()).toBe('1');
  expect(sizeOfB()).toBe(60);
  expect(list.current!.getState().sizes.has('b')).toBe(false);
  expect(native.reads.get('b')).toBe(4);
  await layoutRows(['b'], NaN);
  await advance(60_000);
  expect(native.reads.get('b')).toBe(4);
  await layoutRows(['b']);
  await advance(500);
  expect(sizeOfB()).toBe(100);
  expect(opacity()).toBe('1');
  expect(failures).toEqual([]);
});

it.each(placements)('does not re-measure valid rows of a %s list', async (_name, props) => {
  await renderList(props);
  await layoutRows(['a', 'b', 'c']);
  await advance(60_000);
  expect(opacity()).toBe('1');
  expect([...native.reads]).toEqual([['a', 1], ['b', 1], ['c', 1]]);
});

it('shows the list when the native re-measurement never answers', async () => {
  native.invalidRow = 'b'; native.invalidReads = 1; native.holdRetries = true;
  await renderList();
  await advance(60_000);
  expect(opacity()).toBe('1');
  expect(native.reads.get('b')).toBe(2);
  await act(async () => { native.heldReads.forEach(answer => { answer(); }); });
  expect(sizeOfB()).toBe(100);
});

it('cancels the re-measurement once a valid layout event arrives', async () => {
  native.invalidRow = 'b'; native.invalidReads = 1;
  await renderList();
  await layoutRows(['b']);
  await advance(60_000);
  expect(native.reads.get('b')).toBe(1);
  expect(sizeOfB()).toBe(100);
});

it('shows the list under StrictMode when a row never measures', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({}, StrictMode);
  await advance(60_000);
  expect(opacity()).toBe('1');
  const reads = native.reads.get('b');
  await advance(60_000);
  expect(native.reads.get('b')).toBe(reads);
  expect(failures).toEqual([]);
});

it.each([false, true])('re-measures a row that returns to the data with a fresh budget (recycled: %s)', async recycleItems => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ recycleItems });
  await advance(500);
  expect(native.reads.get('b')).toBe(4);
  await renderList({ recycleItems, data: ['a', 'x', 'c'] });
  await advance(500);
  expect(native.reads.get('x')).toBe(1);
  native.reads.clear(); native.invalidReads = 1;
  await renderList({ recycleItems, data: ['a', 'b', 'c'] });
  await advance(500);
  expect(native.reads.get('b')).toBe(2);
  expect(sizeOfB()).toBe(100);
  expect(opacity()).toBe('1');
});

it('stays visible after its size caches are cleared while a row is invalid', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList();
  await advance(500);
  await act(async () => { list.current!.clearCaches({ mode: 'full' }); });
  await advance(500);
  expect(opacity()).toBe('1');
  await layoutRows(['a', 'b', 'c']);
  expect(sizeOfB()).toBe(100);
  expect(failures).toEqual([]);
});

const longList = [...Array.from({ length: 20 }, (_, index) => `r${index}`), 'b', ...Array.from({ length: 5 }, (_, index) => `s${index}`)];
it.each([
  ['after one invalid read', false, 1],
  ['of a bottom-aligned list after one invalid read', true, 1],
  ['while a row never measures', false, Infinity],
  ['of a bottom-aligned list while a row never measures', true, Infinity],
])('opens a long list at the end %s', async (_name, alignItemsAtEnd, invalidReads) => {
  const distanceFromEnd = () => list.current!.getState().contentLength - native.viewport - native.offset;
  native.invalidRow = 'b'; native.invalidReads = invalidReads;
  await renderList({ data: longList, initialScrollAtEnd: true, alignItemsAtEnd });
  await advance(1_000);
  expect(opacity()).toBe('1');
  expect(native.offset).toBeGreaterThan(0);
  expect(distanceFromEnd()).toBe(0);
  await layoutRows(['b']);
  expect(list.current!.getState().sizes.get('b')).toBe(100);
  expect(failures).toEqual([]);
});

it.each([
  ['the list unmounts', async () => { await act(async () => { root.render(null); }); }],
  ['the row leaves the data', async () => {
    await renderList({ data: ['a', 'x', 'c'], recycleItems: true });
    await advance(500);
    expect(native.reads.get('x')).toBe(1);
    expect(opacity()).toBe('1');
  }],
] as const)('stops re-measuring an invalid row when %s', async (_name, leave) => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ recycleItems: true });
  const reads = native.reads.get('b');
  await leave();
  await advance(60_000);
  expect(native.reads.get('b')).toBe(reads);
  expect(failures).toEqual([]);
});

it.each([
  { recycleItems: false, invalidReads: 1, reads: 2, size: 100 },
  { recycleItems: true, invalidReads: 1, reads: 2, size: 100 },
  { recycleItems: false, invalidReads: Infinity, reads: 4, size: 60 },
  { recycleItems: true, invalidReads: Infinity, reads: 4, size: 60 },
])('gives an exhausted row a fresh, capped budget after the data is cleared and restored: %o', async ({ recycleItems, invalidReads, reads, size }) => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ recycleItems });
  await layoutRows(['a', 'c']);
  await advance(500);
  expect(native.reads.get('b')).toBe(4);
  await renderList({ recycleItems, data: [] });
  native.reads.clear(); native.invalidReads = invalidReads;
  await renderList({ recycleItems });
  await advance(60_000);
  expect(native.reads.get('b')).toBe(reads);
  expect(sizeOfB()).toBe(size);
  expect(opacity()).toBe('1');
  expect(failures).toEqual([]);
});

it('drops the pending re-measurement when the data is cleared before it runs', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList();
  await advance(10);
  await renderList({ data: [] });
  native.reads.clear();
  await renderList();
  await advance(10);
  expect(native.reads.get('b')).toBe(1);
  await advance(60_000);
  expect(native.reads.get('b')).toBe(4);
  expect(failures).toEqual([]);
});

const scrollingRows = Array.from({ length: 30 }, (_, index) => index === 1 ? 'b' : `r${index}`);
const scrollTo = (y: number) => act(async () => {
  (list.current!.getNativeScrollRef() as { scrollTo(target: { y: number }): void }).scrollTo({ y });
});
const isMounted = (row: string) => container.querySelector(`[data-row="${row}"]`) !== null;

it.each([5, 20, 60, 1_000])('shares one re-measurement budget across visits when scrolling rebinds an invalid row every %i ms', async dwell => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ data: scrollingRows, recycleItems: true, drawDistance: 0 });
  const visits = 20;
  for (let visit = 0; visit < visits; visit++) {
    await advance(dwell);
    await scrollTo(900);
    expect(isMounted('b')).toBe(false);
    await advance(dwell);
    await scrollTo(0);
    expect(isMounted('b')).toBe(true);
  }
  await advance(60_000);
  expect(native.reads.get('b')).toBe(1 + visits + 3);
  expect(opacity()).toBe('1');
  expect(failures).toEqual([]);
});

it('still re-measures a row after fast scrolling cancelled every earlier attempt', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ data: scrollingRows, recycleItems: true, drawDistance: 0 });
  for (let visit = 0; visit < 20; visit++) {
    await scrollTo(900);
    await advance(20);
    await scrollTo(0);
  }
  expect(native.reads.get('b')).toBe(21);
  native.invalidReads = 0;
  await advance(500);
  expect(native.reads.get('b')).toBe(22);
  expect(sizeOfB()).toBe(100);
});

it('restores the budget of a row that was scrolled away when the data was cleared', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  const props = { data: scrollingRows, recycleItems: true, drawDistance: 0 };
  await renderList(props);
  await advance(500);
  await scrollTo(900);
  expect(isMounted('b')).toBe(false);
  await renderList({ ...props, data: [] });
  native.reads.clear(); native.invalidReads = 1;
  await renderList(props);
  await scrollTo(0);
  await advance(500);
  expect(native.reads.get('b')).toBe(2);
  expect(sizeOfB()).toBe(100);
});

it('restores the budget of a row once it measures', async () => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList();
  await advance(500);
  await layoutRows(['b']);
  native.reads.clear();
  await layoutRows(['b'], NaN);
  await advance(60_000);
  expect(native.reads.get('b')).toBe(3);
  expect(sizeOfB()).toBe(100);
});

const otherRows = scrollingRows.map(row => row === 'b' ? row : `next-${row}`);

it.each([false, true])('gives a scrolled-away row a fresh budget when dataKey switches to another data set (recycled: %s)', async recycleItems => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ data: scrollingRows, dataKey: 'first', recycleItems, drawDistance: 0 });
  await advance(500);
  await scrollTo(900);
  await advance(500);
  expect(isMounted('b')).toBe(false);
  native.reads.clear(); native.invalidReads = 1;
  await renderList({ data: otherRows, dataKey: 'second', recycleItems, drawDistance: 0 });
  await scrollTo(0);
  await advance(60_000);
  expect(native.reads.get('b')).toBe(2);
  expect(sizeOfB()).toBe(100);
  expect(failures).toEqual([]);
});

it.each([
  { recycleItems: false, invalidReads: 0, reads: 1, size: 100 },
  { recycleItems: true, invalidReads: 0, reads: 1, size: 100 },
  { recycleItems: false, invalidReads: Infinity, reads: 3, size: 60 },
  { recycleItems: true, invalidReads: Infinity, reads: 3, size: 60 },
])('re-measures a row that stays mounted across a dataKey switch and keeps the list visible: %o', async ({ recycleItems, invalidReads, reads, size }) => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  await renderList({ data: scrollingRows, dataKey: 'first', recycleItems, drawDistance: 0 });
  await advance(500);
  native.reads.clear(); native.invalidReads = invalidReads;
  await renderList({ data: otherRows, dataKey: 'second', recycleItems, drawDistance: 0 });
  await advance(60_000);
  expect(opacity()).toBe('1');
  expect(native.reads.get('b')).toBe(reads);
  expect(sizeOfB()).toBe(size);
  expect(failures).toEqual([]);
});

it.each([undefined, 'thread'])('keeps one budget while the same data set keeps updating (dataKey: %s)', async dataKey => {
  native.invalidRow = 'b'; native.invalidReads = Infinity;
  const rows = ['a', 'b', 'c'];
  await renderList({ data: rows, dataKey });
  for (let update = 0; update < 20; update++) {
    rows.push(`streamed-${update}`);
    await renderList({ data: [...rows], dataKey });
    await advance(20);
  }
  await advance(60_000);
  expect(native.reads.get('b')).toBe(4);
  expect(opacity()).toBe('1');
  expect(failures).toEqual([]);
});

const longReply = (key: string) => ({ key, type: 'message', message: { kind: 'assistant', body: '一段会折行的正文。\n'.repeat(60) } }) as unknown as MobileMessageRenderItem;

it.each([
  ['top-aligned', false, false, 0],
  ['bottom-aligned with a footer', true, true, 40],
  ['bottom-aligned with a footer nobody has reported yet', true, true, 0],
])('opens a long %s history on its last reply without rendering the oldest ones', async (_name, alignItemsAtEnd, footer, footerSize) => {
  const replies = Array.from({ length: 30 }, (_, index) => `reply${index}`);
  const { LegendList } = await vi.importActual<typeof import('@legendapp/list/react-native')>(nativeEntry);
  const open = async (seek: () => void) => {
    const rendered = new Set<string>();
    function History() {
      useLayoutEffect(seek, []);
      return el(LegendList<string>, {
        ref: list, data: replies, keyExtractor: (item: string) => item, recycleItems: false, drawDistance: 400, alignItemsAtEnd,
        estimatedItemSize: estimateMobileEntryRowHeight(replies.map(longReply)),
        contentContainerStyle: { paddingBottom: 24 },
        ListFooterComponent: footer ? el('div', { 'data-row': 'footer' }) : undefined,
        renderItem: ({ item }: { item: string }) => { rendered.add(item); return el('p', { 'data-row': item }, item); },
      });
    }
    await act(async () => { root.render(el(History, { key: String(seek) })); });
    await advance(1_000);
    return { rendered, pastEnd: native.offset - (list.current!.getState().contentLength - native.viewport) };
  };
  const reference = await open(() => { void list.current!.scrollToEnd({ animated: false }); });
  const opened = await open(() => { void seekMobileMessageListEnd(list.current, false, { bottomPadding: 24, footerSize }); });
  expect(reference.rendered).toContain('reply0');
  expect([...opened.rendered].map(row => Number(row.slice(5))).sort((a, b) => a - b)[0]).toBeGreaterThanOrEqual(26);
  expect(opened.rendered).toContain('reply29');
  expect(reference.pastEnd).toBe(footer ? 40 : 0);
  expect(opened.pastEnd).toBe(footerSize);
  expect(failures).toEqual([]);
});

it('leaves later jumps to the end to the list once a row has been measured', async () => {
  await renderList({ data: scrollingRows });
  const handle = list.current!;
  const scrollToEnd = vi.fn(async () => {});
  const scrollToIndex = vi.fn(async () => {});
  const seek = () => seekMobileMessageListEnd({ getState: handle.getState, scrollToEnd, scrollToIndex }, false, { bottomPadding: 0, footerSize: 0 });
  await layoutRows(['b']);
  expect(handle.getState().sizes.size).toBeGreaterThan(0);
  await seek();
  expect(scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
  expect(scrollToIndex).not.toHaveBeenCalled();
});
