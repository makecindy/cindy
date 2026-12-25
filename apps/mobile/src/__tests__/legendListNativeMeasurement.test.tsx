// @vitest-environment jsdom
import { act, createElement as el, useImperativeHandle, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager = {};
  return { rowHeight: 60, viewport: 480, invalidRow: '', invalidReads: 0, layouts: new Map<Element, (event: unknown) => void>() };
});
const rowHeight = (node: Element) => node.querySelectorAll('[data-row]').length * native.rowHeight;

vi.mock('react-native', () => {
  function View({ children, onLayout, ref, style }: { children?: ReactNode; style?: unknown; onLayout?: (event: unknown) => void; ref?: React.Ref<unknown> }) {
    const node = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => ({
      measure: (done: (...frame: number[]) => void) => {
        const row = node.current!.querySelector('[data-row]')?.getAttribute('data-row');
        if (row === native.invalidRow && native.invalidReads > 0) {
          native.invalidReads -= 1;
          done(NaN, NaN, NaN, NaN, NaN, NaN);
        } else done(0, 0, 390, rowHeight(node.current!), 0, 0);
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
  function ScrollView({ children, onLayout, ref }: { children?: ReactNode; onLayout?: (event: unknown) => void; ref?: React.Ref<unknown> }) {
    const layout = useRef(onLayout);
    useImperativeHandle(ref, () => ({
      measure: (done: (...frame: number[]) => void) => done(0, 0, 390, native.viewport, 0, 0),
      scrollTo: () => {}, scrollToEnd: () => {},
    }));
    useLayoutEffect(() => {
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
  native.invalidRow = ''; native.invalidReads = 0; native.layouts.clear(); failures = [];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container, { onUncaughtError: error => { failures.push(error); } });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove(); vi.restoreAllMocks();
});

it.each([0, 1])('settles a bottom-aligned list after %i invalid native row measurements', async invalidReads => {
  const { LegendList } = await vi.importActual<typeof import('@legendapp/list/react-native')>(nativeEntry);
  native.invalidRow = 'b'; native.invalidReads = invalidReads;
  await act(async () => {
    root.render(el(LegendList<string>, {
      data: ['a', 'b', 'c'], keyExtractor: item => item, estimatedItemSize: 180, alignItemsAtEnd: true, recycleItems: false,
      renderItem: ({ item }) => el('p', { 'data-row': item }, item),
    }));
  });
  await act(async () => {
    for (const [node, onLayout] of [...native.layouts]) onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: rowHeight(node) } } });
  });
  expect(failures).toEqual([]);
  expect(native.invalidReads).toBe(0);
  expect([...container.querySelectorAll('[data-row]')].map(row => row.textContent).sort()).toEqual(['a', 'b', 'c']);
  const bottomAlignedGap = native.viewport - 3 * native.rowHeight;
  expect(container.querySelector(`[data-height="${bottomAlignedGap}"]`)).not.toBeNull();
  expect(container.querySelector('[data-opacity]')?.getAttribute('data-opacity')).toBe('1');
});
