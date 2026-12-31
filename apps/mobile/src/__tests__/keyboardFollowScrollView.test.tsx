// @vitest-environment jsdom
import { act, useContext, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ScrollViewInstance, ScrollViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatContentMarker, ChatKeyboardContext, ChatKeyboardList, type ChatKeyboardFollow } from '@/session/chatKeyboardFollow';
import { KeyboardFollowScrollView } from '@/session/KeyboardFollowScrollView';

const native = vi.hoisted(() => ({
  window: 800,
  width: 400,
  rows: 2000,
  offset: 0,
  margin: 0,
  lift: 0,
  measured: true,
  screen: '',
  reactions: [] as Array<{ now: () => unknown; run: () => void }>,
  styles: [] as Array<() => { transform?: Array<{ translateY: number }>; paddingBottom?: number }>,
  props: null as ScrollViewProps | null,
  frames: [] as Array<() => void>,
  command: null as number | null,
  touch: null as ((event: { eventName: string }) => void) | null,
  appState: null as (() => void) | null,
}));
const viewport = () => native.window - native.margin;
const content = () => Math.max(viewport(), native.rows);
const clamp = (y: number) => Math.max(0, Math.min(y, content() - viewport()));

vi.mock('react-native', () => ({
  AppState: { addEventListener: (_event: string, run: () => void) => {
    native.appState = run;
    return { remove: () => { native.appState = null; } };
  } },
  Platform: { OS: 'android' },
  StyleSheet: { create: <T,>(value: T) => value, flatten: (value: unknown) => Object.assign({}, ...[value].flat(3)) },
}));
vi.mock('react-native-reanimated', async () => {
  const { useImperativeHandle, useRef } = await import('react');
  type Mock = ((node: unknown) => void) & { current: unknown; observe: (run: (tag: number) => () => void) => () => void };
  return {
    default: { View: ({ children, ref }: { children: ReactNode; ref?: Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({ kind: children ? 'frame' : 'marker', screen: native.screen }), []);
      return children;
    } },
    runOnJS: <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => run(...args),
    useSharedValue: <T,>(value: T) => useRef({ value }).current,
    useAnimatedRef: () => {
      const ref = useRef<Mock | null>(null);
      if (!ref.current) {
        const next = ((node: unknown) => { next.current = node; }) as Mock;
        next.observe = run => run(1);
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
    measure: (ref: { current: { kind?: string; screen?: string } | null }) => {
      if (!native.measured) return null;
      const at = (offset: number, height = 0) => ({ x: 0, y: 0, width: native.width, height, pageX: 0, pageY: offset - native.lift });
      const kind = ref.current?.kind;
      if (kind === 'frame') return at(0, native.window);
      if (kind === 'end') return at(-native.offset + native.rows - 24);
      if (kind === 'content') return at(-native.offset, content());
      if (kind === 'marker' && ref.current?.screen === 'other') return at(5000);
      if (kind === 'marker') return at(-native.offset + 60 + content() - native.rows);
      return at(0, viewport());
    },
    useEvent: (react: (event: { eventName: string }) => void) => ({ workletEventHandler: {
      registerForEvents: () => { native.touch = react; },
      unregisterFromEvents: () => { native.touch = null; },
    } }),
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
let questionStopTime: { value: number };
let pull: { value: { active: boolean } };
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
  const margin = native.styles[1]!().paddingBottom!;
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
function touch(event: 'BeginDrag' | 'MomentumEnd') {
  const { now, run } = native.reactions[0]!;
  const before = JSON.stringify(now());
  native.touch!({ eventName: event === 'BeginDrag' ? '1onScrollBeginDrag' : '1onMomentumScrollEnd' });
  if (JSON.stringify(now()) !== before) run();
}
function stopAtQuestion(y: number) {
  questionStopTime.value += 1;
  native.reactions[2]!.run();
  native.command = y;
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
  Object.assign(native, { window: 800, width: 400, rows: 2000, offset: 0, margin: 0, lift: 0, measured: true, command: null, touch: null,
    reactions: [], styles: [], frames: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { native.frames.push(run); return 0; });
  height = { value: 0 };
  settled = { value: false };
  followsLatest = { value: true };
  questionStopTime = { value: 0 };
  pull = { value: { active: false } };
  const marker = (kind: string) => Object.assign(() => undefined, { current: { kind } }) as never;
  keyboard = { height, settled, followsLatest: followsLatest as never, questionStopTime: questionStopTime as never, bottomAligned: shared(true), contentTop: marker('marker'), contentEnd: marker('end'),
    coveredHeight: { current: 0 } };
  layouts.mockReset();
  root = createRoot(document.createElement('div'));
  act(() => root.render(<ChatKeyboardContext.Provider value={keyboard}><KeyboardFollowScrollView bridge={{ event: pull } as never}
    ref={node => { list = node; }} contentContainerStyle={[{ paddingTop: 60 }, { paddingBottom: 24 }]} onLayout={layouts} onScroll={layouts} />
  </ChatKeyboardContext.Provider>));
  native.reactions[0]!.run();
  native.reactions[2]!.run();
  native.reactions[3]!.run();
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

it.each([
  ['a reply filled all', 900, [500, 510, 650, 800]],
  ['a reply filled part', 600, [500, 510, 600, 600]],
  ['the original message above the replies filled all', 1000, [500, 510, 650, 800]],
])('closes from the same place after %s of the empty space behind the keyboard', (_name, rows, seen) => {
  keyboard.bottomAligned.value = false;
  native.rows = 400;
  const last = () => native.rows - native.offset - native.lift;
  openKeyboard();
  expect([native.margin, native.offset, native.lift, last()]).toEqual([300, 0, 0, 400]);
  native.rows = rows;
  scrollNative(rows - 500);
  const positions = [last()];
  for (const value of [290, 150, 0]) {
    setKeyboard(value);
    positions.push(last());
  }
  expect(positions).toEqual(seen);
});

it('uses the empty space that is left when a reply arrives while the keyboard rises', () => {
  keyboard.bottomAligned.value = false;
  native.rows = 400;
  const last = () => native.rows - native.offset - native.lift;
  setKeyboard(200);
  expect(last()).toBe(400);
  native.rows = 650;
  setKeyboard(250);
  expect(last()).toBe(550);
  openKeyboard();
  expect([native.lift, last()]).toEqual([0, 500]);
});

it('stays on the row being read when the keyboard turns around before the list is laid out', () => {
  followsLatest.value = false;
  native.offset = 1100;
  const rest = readableRow();
  setKeyboard(300, true);
  native.frames.splice(0).forEach(run => run());
  height.value = 250;
  settled.value = false;
  native.reactions[0]!.run();
  draw();
  expect(readableRow()).toBe(rest);
  setKeyboard(0);
  expect(readableRow()).toBe(rest);
});

it('takes over after a drag on the messages ended as a pull on the composer', () => {
  native.offset = 1200;
  touch('BeginDrag');
  pull.value = { active: true };
  native.reactions[3]!.run();
  openKeyboard();
  expect([native.margin, native.lift]).toEqual([0, 300]);
  pull.value = { active: false };
  native.reactions[3]!.run();
  setKeyboard(300, true);
  takeOver();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1500, 0, 500]);
});

it('raises a short conversation by its own rows while another conversation stays behind it', () => {
  act(() => root.unmount());
  Object.assign(native, { rows: 400, reactions: [], styles: [] });
  const follows: Record<string, ChatKeyboardFollow> = {};
  const Conversation = ({ id }: { id: string }) => {
    native.screen = id;
    follows[id] = useContext(ChatKeyboardContext)!;
    return <><KeyboardFollowScrollView bridge={{ event: pull } as never} contentContainerStyle={{ paddingTop: 60 }} /><ChatContentMarker at="contentTop" /></>;
  };
  const show = (...ids: string[]) => {
    for (const id of ids) {
      const shown = ids.slice(0, ids.indexOf(id) + 1);
      act(() => root.render(shown.map(each => <ChatKeyboardList key={each} keyboard={{ height, settled } as never}><Conversation id={each} /></ChatKeyboardList>)));
    }
  };
  root = createRoot(document.createElement('div'));
  show('shown', 'other');
  native.reactions.forEach(reaction => reaction.run());
  draw();
  const rest = lastRow();
  const other = follows.other!;
  setKeyboard(200);
  other.followsLatest.value = false;
  other.bottomAligned.value = false;
  other.questionStopTime.value += 1;
  native.reactions[2]!.run();
  setKeyboard(250);
  expect(lastRow()).toBe(rest - 250);
  setKeyboard(300, true);
  takeOver();
  expect([native.margin, lastRow()]).toEqual([300, rest - 300]);
  show('shown');
  expect(follows.shown!.coveredHeight.current).toBe(300);
  for (const value of [250, 100, 0]) {
    setKeyboard(value);
    expect(lastRow()).toBe(rest - value);
  }
});

it('uses the real size after the window changes behind an open keyboard', () => {
  native.offset = 1200;
  openKeyboard();
  const rest = readableRow();
  native.window = 700;
  native.width = 260;
  draw();
  setKeyboard(300, true);
  takeOver();
  expect([native.margin, native.offset, native.lift, readableRow()]).toEqual([300, 1500, 0, rest]);
  setKeyboard(299);
  expect([native.margin, native.offset, readableRow()]).toEqual([0, 1300, rest]);
  setKeyboard(0);
  expect([native.offset, native.lift, lastRow()]).toEqual([1300, 0, 700]);
});

it.each([[850, [550]], [1200, [900]]])('lands on the last message when the window grows to %s while the list takes over', (window, seen) => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  native.window = window;
  const rows = new Set<number>();
  for (let count = 0; count < 40; count += 1) {
    frame();
    rows.add(lastRow());
  }
  expect([...rows]).toEqual(seen);
  expect([native.margin, native.lift, lastRow()]).toEqual([300, 0, window - 300]);
  expect(native.frames).toEqual([]);
});

it('lets a finger that starts dragging keep the list, and takes over once it rests', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  touch('BeginDrag');
  scrollNative(1190);
  draw();
  expect([native.lift, lastRow()]).toEqual([300, 510]);
  for (const moved of [20, 50, 90]) {
    scrollNative(1200 - moved);
    frame();
    expect([native.offset, native.lift, lastRow(), native.command]).toEqual([1200 - moved, 300, 500 + moved, null]);
  }
  expect([native.margin, keyboard.coveredHeight.current, native.frames]).toEqual([0, 0, []]);
  touch('MomentumEnd');
  expect(lastRow()).toBe(590);
  takeOver();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1410, 0, 590]);
});

it.each([['arrives', 500], ['is lost', 550]])('follows a finger that starts dragging just before a scroll request %s', (outcome, last) => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  native.frames.splice(0).forEach(run => run());
  expect(native.command).toBe(1500);
  native.command = null;
  touch('BeginDrag');
  scrollNative(1150);
  frame();
  expect(lastRow()).toBe(550);
  if (outcome === 'arrives') native.command = 1500;
  draw();
  expect(lastRow()).toBe(last);
  for (let count = 0; count < 6; count += 1) {
    frame();
    expect([lastRow(), native.command]).toEqual([last, null]);
  }
  expect(native.frames).toEqual([]);
  touch('MomentumEnd');
  takeOver();
  expect([native.margin, native.lift, lastRow()]).toEqual([300, 0, last]);
});

it.each([
  ['before the keyboard rises', () => undefined],
  ['while the keyboard rises', () => setKeyboard(120)],
  ['as the keyboard stops', () => setKeyboard(300, true)],
  ['before the list asks for its new position', () => { setKeyboard(300, true); frame(); }],
  ['while the list waits for its new position', () => {
    setKeyboard(300, true);
    frame();
    native.frames.splice(0).forEach(run => run());
    expect(native.command).toBe(1500);
  }],
])('keeps a question in place when the list stops at it %s', (_name, reach) => {
  native.offset = 1200;
  reach();
  stopAtQuestion(1190);
  const question = () => 1210 - native.offset - native.lift;
  expect(question()).toBe(20);
  setKeyboard(300, true);
  for (let count = 0; count < 8; count += 1) {
    frame();
    expect(question()).toBe(20);
  }
  expect([native.margin, native.offset, native.lift, native.frames]).toEqual([300, 1190, 0, []]);
  setKeyboard(0);
  expect([native.margin, native.offset, native.lift]).toEqual([0, 1190, 0]);
});

it.each([['rises', () => setKeyboard(200), 200], ['has stopped', () => { setKeyboard(300, true); frame(); }, 300]])(
  'does not pull the messages back when a finger moves away from the latest while the keyboard %s', (_name, reach, raised) => {
    native.offset = 1200;
    reach();
    touch('BeginDrag');
    scrollNative(1150);
    followsLatest.value = false;
    questionStopTime.value += 1;
    native.reactions[2]!.run();
    frame();
    expect([native.offset, native.lift, lastRow()]).toEqual([1150, raised, 850 - raised]);
    setKeyboard(300, true);
    touch('MomentumEnd');
    takeOver();
    expect([native.margin, native.lift, lastRow()]).toEqual([300, 0, 550]);
  });

it('stays with the raised messages when steps are opened while the list takes over', () => {
  native.offset = 1200;
  setKeyboard(300, true);
  frame();
  followsLatest.value = false;
  native.reactions[2]!.run();
  takeOver();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1500, 0, 500]);
});

it('takes over again after the phone was locked in the middle of a drag', () => {
  native.offset = 1200;
  touch('BeginDrag');
  native.appState!();
  openKeyboard();
  expect([native.margin, native.offset, native.lift, lastRow()]).toEqual([300, 1500, 0, 500]);
  act(() => root.unmount());
  expect(native.appState).toBeNull();
});

it('waits for a list that is still moving when the keyboard stops', () => {
  native.offset = 1200;
  touch('BeginDrag');
  setKeyboard(200);
  setKeyboard(300, true);
  takeOver();
  scrollNative(1000);
  expect([native.margin, native.offset, native.lift, native.command]).toEqual([0, 1000, 300, null]);
  expect(layouts).not.toHaveBeenCalled();
  touch('MomentumEnd');
  takeOver();
  expect([native.margin, native.offset, native.lift]).toEqual([300, 1300, 0]);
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

it.each([['before', 0], ['while', 1]])('stops looking for a list that cannot be measured %s it takes over', (_name, frames) => {
  native.offset = 1200;
  setKeyboard(300, true);
  for (let count = 0; count < frames; count += 1) frame();
  native.measured = false;
  for (let count = 0; count < 40; count += 1) frame();
  expect([native.margin, native.offset, native.lift, native.frames]).toEqual([0, 1200, 300, []]);
  expect(keyboard.coveredHeight.current).toBe(0);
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
