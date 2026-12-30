// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatKeyboardFollow, type ChatKeyboardFollow } from '@/session/chatKeyboardFollow';

const native = vi.hoisted(() => ({
  height: { value: 0 },
  state: { value: 0 },
  shown: false,
  listeners: new Map<string, (event: { endCoordinates: { height: number } }) => void>(),
  reactions: [] as Array<() => void>,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { absoluteFill: {} },
  Keyboard: {
    isVisible: () => native.shown,
    metrics: () => native.shown ? { height: 276, screenY: 500, screenX: 0, width: 400 } : undefined,
    addListener: (name: string, listener: (event: { endCoordinates: { height: number } }) => void) => {
      native.listeners.set(name, listener);
      return { remove: () => native.listeners.delete(name) };
    },
  },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    default: { View: 'div' },
    KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
    useAnimatedKeyboard: () => native,
    useAnimatedRef: () => useRef(null),
    useAnimatedStyle: (read: () => object) => read(),
    useSharedValue: <T,>(value: T) => useRef({ value }).current,
    useDerivedValue: <T,>(read: () => T) => {
      const latest = useRef(read);
      latest.current = read;
      return useRef({ get value() { return latest.current(); } }).current;
    },
    useAnimatedReaction: (read: () => number[], react: (now: number[], before: number[] | null) => void) => {
      const before = useRef<number[] | null>(null);
      native.reactions = [() => {
        const now = read();
        if (before.current && now.every((value, index) => value === before.current![index])) return;
        const previous = before.current;
        before.current = now;
        react(now, previous);
      }];
    },
  };
});

let follow: ChatKeyboardFollow | null;
let root: Root;
let container: HTMLDivElement;
function Harness({ enabled = true }: { enabled?: boolean }) {
  follow = useChatKeyboardFollow(enabled, 24);
  return null;
}
function move(state: number, height: number) {
  native.state.value = state;
  native.height.value = height;
  native.reactions[0]!();
}
function report(name: 'keyboardDidShow' | 'keyboardDidHide', height = 0) {
  native.listeners.get(name)!({ endCoordinates: { height } });
}
function mount(enabled = true) {
  act(() => root.render(<Harness enabled={enabled} />));
  native.reactions[0]!();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(native, { shown: false });
  native.height.value = 0;
  native.state.value = 0;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('follows every frame through opening, turning around and closing', () => {
  mount();
  move(1, 80);
  expect(follow!.height.value).toBe(80);
  report('keyboardDidShow', 276);
  vi.advanceTimersByTime(200);
  move(1, 220);
  expect([follow!.height.value, follow!.settled.value]).toEqual([220, false]);
  move(3, 150);
  expect(follow!.height.value).toBe(150);
  move(1, 190);
  move(2, 299);
  expect([follow!.height.value, follow!.settled.value]).toEqual([299, true]);
  report('keyboardDidHide');
  expect(follow!.height.value).toBe(299);
  move(3, 299);
  vi.advanceTimersByTime(200);
  expect([follow!.height.value, follow!.settled.value]).toEqual([299, false]);
  move(4, 0);
  expect([follow!.height.value, follow!.settled.value]).toEqual([0, false]);
});

it('uses the reported height when the keyboard was already open', () => {
  native.shown = true;
  mount();
  expect([follow!.height.value, follow!.settled.value]).toEqual([300, true]);
});

it('drops when the keyboard went away without an animation', () => {
  mount();
  move(1, 100);
  move(2, 300);
  report('keyboardDidHide');
  vi.advanceTimersByTime(200);
  expect([follow!.height.value, follow!.settled.value]).toEqual([0, false]);
});

it('follows a height change while the keyboard stays open', () => {
  mount();
  move(2, 300);
  report('keyboardDidShow', 276);
  vi.advanceTimersByTime(200);
  move(2, 340);
  expect([follow!.height.value, follow!.settled.value]).toEqual([340, true]);
});

it('stays at rest for inputs outside the composer', () => {
  mount(false);
  move(2, 300);
  expect([follow!.height.value, follow!.settled.value]).toEqual([0, false]);
});
