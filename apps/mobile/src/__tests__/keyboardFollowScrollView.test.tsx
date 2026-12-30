// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ScrollViewInstance, ScrollViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatKeyboardFollow } from '@/session/chatKeyboardFollow';
import { KeyboardFollowScrollView } from '@/session/KeyboardFollowScrollView';

const native = vi.hoisted(() => ({
  view: 800,
  rows: 2000,
  offset: 0,
  reactions: [] as Array<() => void>,
  styles: [] as Array<() => { transform?: Array<{ translateY: number }>; marginBottom?: number }>,
  props: null as ScrollViewProps | null,
  frames: [] as Array<() => void>,
  later: [] as Array<() => void>,
  commit: () => undefined as void,
}));
const raised = () => -native.styles[0]!().transform![0]!.translateY;
const trimmed = () => native.styles[1]!().marginBottom!;
const viewport = () => native.view - trimmed();
const content = () => Math.max(viewport(), native.rows);
const top = () => -raised();

vi.mock('react-native', () => ({
  StyleSheet: { create: <T,>(value: T) => value, flatten: (value: unknown) => Object.assign({}, ...[value].flat(3)) },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  type Mock = ((node: unknown) => void) & { current: unknown };
  return {
    default: { View: ({ children }: { children: ReactNode }) => children },
    runOnJS: <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => run(...args),
    runOnUI: <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => { native.later.push(() => run(...args)); },
    withTiming: (value: number) => value,
    useSharedValue: <T,>(value: T) => useRef({ value }).current,
    useAnimatedRef: () => {
      const ref = useRef<Mock | null>(null);
      if (!ref.current) {
        const next = ((node: unknown) => { next.current = node; }) as Mock;
        ref.current = next;
      }
      return ref.current;
    },
    useAnimatedStyle: (read: () => object) => {
      const slot = useRef(-1);
      if (slot.current < 0) slot.current = native.styles.length;
      native.styles[slot.current] = read;
      return {};
    },
    useAnimatedReaction: (read: () => object, react: (now: object, before: object | null) => void) => {
      const before = useRef<object | null>(null);
      native.reactions = [() => { const now = read(); const previous = before.current; before.current = now; react(now, previous); }];
    },
    measure: (ref: { current: { kind?: string } | null }) => {
      const y = (offset: number) => ({ x: 0, y: 0, width: 400, height: 0, pageX: 0, pageY: top() + offset });
      const kind = ref.current?.kind;
      if (kind === 'content') return { ...y(-native.offset), height: content() };
      if (kind === 'marker') return y(-native.offset + 60 + content() - native.rows);
      return { ...y(0), height: viewport() };
    },
    scrollTo: (_ref: unknown, _x: number, y: number) => { native.commit = () => scrollNative(y); },
    useScrollOffset: () => ({ get value() { return native.offset; } }),
  };
});
vi.mock('@/session/composerPullThrough', () => ({
  ComposerPullThroughScrollView: ({ ref, innerViewRef, ...props }: ScrollViewProps & { ref: Ref<unknown>; innerViewRef: (node: unknown) => void }) => {
    native.props = props;
    innerViewRef({ kind: 'content' });
    useImperativeHandle(ref, () => ({
      kind: 'scroll',
      scrollTo: ({ y }: { y: number }) => scrollNative(y),
      scrollToEnd: () => scrollNative(Infinity),
      measureInWindow: (callback: (...frame: number[]) => void) => callback(0, top(), 400, viewport()),
    }), []);
    return null;
  },
}));

function scrollEvent() {
  return { nativeEvent: { contentOffset: { x: 0, y: native.offset }, contentSize: { width: 400, height: content() },
    layoutMeasurement: { width: 400, height: viewport() } } } as Parameters<NonNullable<ScrollViewProps['onScroll']>>[0];
}
function scrollNative(y: number) {
  const next = Math.max(0, Math.min(y, content() - viewport()));
  if (next === native.offset) return;
  native.offset = next;
  native.props!.onScroll!(scrollEvent());
}
function reportNative() {
  native.props!.onLayout!({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: viewport() } } } as never);
  native.props!.onContentSizeChange!(400, content());
}

const shared = <T,>(value: T) => ({ value }) as never;
let height: { value: number };
let settled: { value: boolean };
let followsLatest: { value: boolean };
let keyboard: ChatKeyboardFollow;
let root: Root;
let list: ScrollViewInstance;
const seen = { viewport: 0, offset: 0, content: 0 };
const layouts = vi.fn();

function setKeyboard(value: number, done = false) {
  height.value = value;
  settled.value = done;
  native.reactions[0]!();
}
const readableRow = () => top() - native.offset + (content() - native.rows);

beforeEach(() => {
  Object.assign(native, { view: 800, rows: 2000, offset: 0, reactions: [], styles: [], frames: [], later: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { native.frames.push(run); return 0; });
  height = { value: 0 };
  settled = { value: false };
  followsLatest = { value: true };
  const contentTop = Object.assign(() => undefined, { current: { kind: 'marker' } });
  keyboard = { height, settled, followsLatest: followsLatest as never, bottomAligned: shared(true), emptyBelow: shared(0), contentTop: contentTop as never,
    listResized: { current: false } };
  layouts.mockReset();
  root = createRoot(document.createElement('div'));
  act(() => root.render(<KeyboardFollowScrollView keyboard={keyboard} bridge={{} as never}
    ref={node => { if (node) list = node; }} contentContainerStyle={{ paddingTop: 60 }}
    onLayout={event => { seen.viewport = event.nativeEvent.layout.height; layouts(seen.viewport); }}
    onContentSizeChange={(_, next) => { seen.content = next; }}
    onScroll={event => { seen.offset = event.nativeEvent.contentOffset.y; seen.viewport = event.nativeEvent.layoutMeasurement.height; }} />));
  native.reactions[0]!();
  reportNative();
  layouts.mockReset();
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('moves the latest message with every keyboard frame and resizes the list once', () => {
  scrollNative(1200);
  const rest = readableRow();
  const shifts = [60, 180, 120, 240, 300].map(value => { setKeyboard(value); return rest - readableRow(); });
  expect(shifts).toEqual([60, 180, 120, 240, 300]);
  expect(layouts).not.toHaveBeenCalled();
  setKeyboard(300, true);
  expect(rest - readableRow()).toBe(300);
  expect(layouts.mock.calls).toEqual([[500]]);
  expect(seen).toEqual({ viewport: 500, offset: 1500, content: 2000 });
  setKeyboard(300);
  expect(rest - readableRow()).toBe(300);
  setKeyboard(140);
  expect(rest - readableRow()).toBe(140);
  expect(seen).toEqual({ viewport: 500, offset: 1500, content: 2000 });
  expect(layouts.mock.calls).toEqual([[500]]);
  setKeyboard(0);
  expect(readableRow()).toBe(rest);
  expect(layouts.mock.calls).toEqual([[500], [800]]);
  expect(seen.offset).toBe(1200);
});

it('leaves the row being read in place', () => {
  followsLatest.value = false;
  scrollNative(400);
  const rest = readableRow();
  for (const value of [120, 300]) { setKeyboard(value); expect(readableRow()).toBe(rest); }
  setKeyboard(300, true);
  expect(readableRow()).toBe(rest);
  expect(seen).toEqual({ viewport: 500, offset: 400, content: 2000 });
  setKeyboard(100);
  expect(readableRow()).toBe(rest);
});

it('shows the end when asked while an older message is open', () => {
  followsLatest.value = false;
  scrollNative(400);
  setKeyboard(300, true);
  list.scrollToEnd({ animated: false });
  native.later.shift()!();
  native.commit();
  expect([native.offset, raised(), seen.offset]).toEqual([1200, 300, 1500]);
  list.scrollTo({ y: 700, animated: false });
  native.later.shift()!();
  native.commit();
  expect([native.offset + raised(), seen.offset]).toEqual([700, 700]);
});

it('keeps an opened step in place, then keeps it there while the keyboard closes', () => {
  scrollNative(1200);
  setKeyboard(300, true);
  const rest = readableRow();
  native.rows += 600;
  native.props!.onContentSizeChange!(400, content());
  expect(readableRow()).toBe(rest);
  setKeyboard(300);
  expect(native.frames).toHaveLength(0);
  setKeyboard(290);
  expect([native.offset, raised()]).toEqual([1200, 300]);
  setKeyboard(240);
  expect([native.offset, raised()]).toEqual([1200, 300]);
  native.frames.shift()!();
  expect([native.offset, raised()]).toEqual([1200, 300]);
  native.commit();
  native.frames.shift()!();
  expect([native.offset, raised()]).toEqual([1500, 0]);
  expect(readableRow()).toBe(rest);
  expect(seen.offset).toBe(1500);
  setKeyboard(0);
  expect(readableRow()).toBe(rest);
  expect(seen).toEqual({ viewport: 800, offset: 1500, content: 2600 });
});

it('hands a short conversation to the shorter list without moving it', () => {
  native.rows = 800;
  setKeyboard(300, true);
  const rest = readableRow();
  native.rows = 620;
  const visibleRow = readableRow();
  expect(visibleRow).toBe(rest + 180);
  native.frames.shift()!();
  expect(trimmed()).toBe(300);
  expect(readableRow()).toBe(visibleRow);
  native.rows += 200;
  expect(readableRow()).toBe(visibleRow);
});

it('reports the readable part of the list to window measurements', () => {
  scrollNative(1200);
  setKeyboard(300, true);
  const frame = vi.fn();
  list.measureInWindow(frame);
  expect(frame).toHaveBeenCalledWith(0, 0, 400, 500);
});

it('keeps the keyboard-open list when the keyboard turns around before it is gone', () => {
  scrollNative(1200);
  const rest = readableRow();
  setKeyboard(300, true);
  setKeyboard(120);
  setKeyboard(220);
  setKeyboard(300, true);
  expect(rest - readableRow()).toBe(300);
  expect(layouts.mock.calls).toEqual([[500]]);
  expect(seen).toEqual({ viewport: 500, offset: 1500, content: 2000 });
});
