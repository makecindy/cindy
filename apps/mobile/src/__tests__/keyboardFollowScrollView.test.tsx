// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ScrollViewInstance, ScrollViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatKeyboardFollow } from '@/session/chatKeyboardFollow';
import { KeyboardFollowScrollView } from '@/session/KeyboardFollowScrollView';

const native = vi.hoisted(() => ({
  window: 800,
  width: 400,
  rows: 2000,
  offset: 0,
  margin: 0,
  lift: 0,
  measured: true,
  reactions: [] as Array<{ now: () => unknown; run: () => void }>,
  styles: [] as Array<() => { transform?: Array<{ translateY: number }>; marginBottom?: number }>,
  props: null as ScrollViewProps | null,
  frames: [] as Array<() => void>,
  command: null as number | null,
}));
const viewport = () => native.window - native.margin;
const content = () => Math.max(viewport(), native.rows);
const clamp = (y: number) => Math.max(0, Math.min(y, content() - viewport()));

vi.mock('react-native', () => ({
  StyleSheet: { create: <T,>(value: T) => value, flatten: (value: unknown) => Object.assign({}, ...[value].flat(3)) },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  type Mock = ((node: unknown) => void) & { current: unknown };
  return {
    default: { View: ({ children }: { children: ReactNode }) => children },
    runOnJS: <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => run(...args),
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
    useAnimatedReaction: (read: () => unknown, react: (now: unknown, before: unknown) => void) => {
      const before = useRef<unknown>(null);
      const slot = useRef(-1);
      if (slot.current < 0) slot.current = native.reactions.length;
      native.reactions[slot.current] = { now: read,
        run: () => { const now = read(); const previous = before.current; before.current = now; react(now, previous); } };
    },
    measure: (ref: { current: { kind?: string } | null }) => {
      if (!native.measured) return null;
      const at = (offset: number, height = 0) => ({ x: 0, y: 0, width: native.width, height, pageX: 0, pageY: offset - native.lift });
      const kind = ref.current?.kind;
      if (kind === 'content') return at(-native.offset, content());
      if (kind === 'marker') return at(-native.offset + 60 + content() - native.rows);
      return at(0, viewport());
    },
    scrollTo: (_ref: unknown, _x: number, y: number) => { native.command = y; },
    useScrollOffset: () => ({ get value() { return native.offset; } }),
  };
});
vi.mock('@/session/composerPullThrough', () => ({
  ComposerPullThroughScrollView: ({ ref, innerViewRef, ...props }: ScrollViewProps & { ref: Ref<unknown>; innerViewRef: (node: unknown) => void }) => {
    native.props = props;
    innerViewRef({ kind: 'content' });
    useImperativeHandle(ref, () => ({ kind: 'scroll' }), []);
    return null;
  },
}));

const shared = <T,>(value: T) => ({ value }) as never;
let height: { value: number };
let settled: { value: boolean };
let followsLatest: { value: boolean };
let keyboard: ChatKeyboardFollow;
let root: Root;
let list: ScrollViewInstance | null;
const layouts = vi.fn();

function scrollNative(y: number) {
  const next = clamp(y);
  if (next === native.offset) return;
  native.offset = next;
  native.reactions[1]!.run();
}
function draw() {
  if (native.command !== null) scrollNative(native.command);
  native.command = null;
  const margin = native.styles[1]!().marginBottom!;
  if (margin !== native.margin) {
    native.margin = margin;
    layouts(viewport());
  }
  scrollNative(native.offset);
  native.lift = -native.styles[0]!().transform![0]!.translateY;
}
function frame() {
  native.frames.splice(0).forEach(run => run());
  draw();
}
function setKeyboard(value: number, done = false) {
  height.value = value;
  settled.value = done;
  native.reactions[0]!.run();
  draw();
}
function takeOver() {
  for (let count = 0; count < 4; count += 1) frame();
}
function openKeyboard(value = 300) {
  setKeyboard(value, true);
  takeOver();
}
const readableRow = () => content() - native.rows - native.offset - native.lift;
const lastRow = () => readableRow() + native.rows;

beforeEach(() => {
  Object.assign(native, { window: 800, width: 400, rows: 2000, offset: 0, margin: 0, lift: 0, measured: true, command: null,
    reactions: [], styles: [], frames: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { native.frames.push(run); return 0; });
  height = { value: 0 };
  settled = { value: false };
  followsLatest = { value: true };
  const contentTop = Object.assign(() => undefined, { current: { kind: 'marker' } });
  keyboard = { height, settled, followsLatest: followsLatest as never, bottomAligned: shared(true), emptyBelow: shared(0), contentTop: contentTop as never,
    coveredHeight: { current: 0 } };
  layouts.mockReset();
  root = createRoot(document.createElement('div'));
  act(() => root.render(<KeyboardFollowScrollView keyboard={keyboard} bridge={{} as never}
    ref={node => { list = node; }} contentContainerStyle={{ paddingTop: 60 }} onLayout={layouts} onScroll={layouts} />));
  native.reactions[0]!.run();
  draw();
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('moves the latest message with every keyboard frame and resizes the list once each way', () => {
  native.offset = 1200;
  for (const value of [60, 180, 120, 240, 300]) {
    setKeyboard(value);
    expect(lastRow()).toBe(800 - value);
  }
  expect(layouts).not.toHaveBeenCalled();
  setKeyboard(300, true);
  expect(lastRow()).toBe(500);
  frame();
  expect(lastRow()).toBe(500);
  frame();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1500, 0, 500]);
  frame();
  for (const value of [290, 140, 0]) {
    setKeyboard(value);
    expect(lastRow()).toBe(800 - value);
  }
  expect([native.margin, native.offset, native.lift]).toEqual([0, 1200, 0]);
  expect(layouts.mock.calls).toEqual([[500], [800]]);
  expect(native.frames).toEqual([]);
});

it('gives the message list the real scroll view and its own events', () => {
  openKeyboard();
  expect(list).toEqual({ kind: 'scroll' });
  expect([native.props!.onLayout, native.props!.onScroll]).toEqual([layouts, layouts]);
});

it('leaves the row being read in place', () => {
  followsLatest.value = false;
  native.offset = 400;
  const rest = readableRow();
  for (const step of [() => setKeyboard(120), () => setKeyboard(300, true), frame, frame, () => setKeyboard(100), () => setKeyboard(0)]) {
    step();
    expect(readableRow()).toBe(rest);
  }
});

it('stays on the row read near the end until the keyboard is below it', () => {
  native.offset = 1200;
  openKeyboard();
  native.offset = 1400;
  const rest = readableRow();
  setKeyboard(280);
  expect(readableRow()).toBe(rest);
  setKeyboard(200);
  expect(readableRow()).toBe(rest);
  setKeyboard(50);
  expect(readableRow()).toBe(rest + 150);
});

it.each([['short', 400], ['medium', 700]])('keeps the last message of a %s conversation above the keyboard', (_name, rows) => {
  native.rows = rows;
  const rest = lastRow();
  openKeyboard();
  expect(lastRow()).toBe(rest - 300);
  for (const value of [250, 100, 0]) {
    setKeyboard(value);
    expect(lastRow()).toBe(rest - value);
  }
});

it('uses the real size after the window changes behind an open keyboard', () => {
  native.offset = 1200;
  openKeyboard();
  native.window = 700;
  native.width = 260;
  native.offset = 1600;
  const rest = lastRow();
  setKeyboard(300, true);
  takeOver();
  expect([native.margin, lastRow()]).toEqual([300, rest]);
  setKeyboard(299);
  expect([native.margin, native.offset, native.lift]).toEqual([0, 1300, 299]);
  setKeyboard(0);
  expect(lastRow()).toBe(700);
});

it('moves with a keyboard that changes height while open', () => {
  native.offset = 1200;
  openKeyboard(300);
  setKeyboard(360);
  expect(lastRow()).toBe(440);
  setKeyboard(400, true);
  takeOver();
  expect([native.margin, native.lift, lastRow()]).toEqual([400, 0, 400]);
  setKeyboard(250, true);
  expect(lastRow()).toBe(550);
  takeOver();
  expect([native.margin, native.lift, lastRow()]).toEqual([250, 0, 550]);
});

it('stays on the message when the list scrolls to the end by itself first', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  native.frames.splice(0).forEach(run => run());
  draw();
  scrollNative(1500);
  draw();
  expect([native.offset, native.lift, lastRow()]).toEqual([1500, 0, 500]);
  takeOver();
  expect([native.offset, native.lift, lastRow()]).toEqual([1500, 0, 500]);
  expect(native.frames).toEqual([]);
});

it('keeps the message in place while a scroll request is lost, then asks again', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  native.frames.splice(0).forEach(run => run());
  expect(native.command).toBe(1500);
  native.command = null;
  draw();
  expect([native.offset, native.lift, lastRow()]).toEqual([1200, 300, 500]);
  frame();
  expect([native.offset, native.lift, lastRow()]).toEqual([1500, 0, 500]);
});

it('gives up a position the list cannot reach', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  native.rows = 1900;
  for (let count = 0; count < 20; count += 1) frame();
  expect([native.offset, native.lift, lastRow()]).toEqual([1400, 0, 500]);
  expect(native.frames).toEqual([]);
});

it('turns around before the list took over', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  setKeyboard(220);
  frame();
  expect([native.margin, native.offset, lastRow()]).toEqual([0, 1200, 580]);
  openKeyboard();
  expect([native.margin, native.offset, native.lift]).toEqual([300, 1500, 0]);
});

it('tries again when the list cannot be measured yet', () => {
  native.offset = 1200;
  setKeyboard(300);
  native.measured = false;
  setKeyboard(300, true);
  frame();
  expect([native.margin, lastRow()]).toEqual([0, 500]);
  native.measured = true;
  takeOver();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1500, 0, 500]);
});

it('stops after the page is gone', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  native.measured = false;
  frame();
  expect(native.frames).toHaveLength(1);
  act(() => root.unmount());
  native.frames.splice(0).forEach(run => run());
  expect(native.frames).toEqual([]);
  expect([native.command, keyboard.coveredHeight.current]).toEqual([null, 0]);
});
