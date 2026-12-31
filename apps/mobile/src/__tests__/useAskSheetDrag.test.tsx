// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAskSheetDrag, type UseAskSheetDragInput } from '@/session/useAskSheetDrag';

type GestureCallbacks = {
  onBegin?: () => void;
  onUpdate?: (event: { translationY: number }) => void;
  onFinalize?: (event: { translationY: number; velocityY: number }, successful: boolean) => void;
};

const runtime = vi.hoisted(() => ({
  reduceMotion: false,
  gestures: [] as GestureCallbacks[],
  jsQueue: null as Array<() => void> | null,
  dismissKeyboard: vi.fn(),
}));

vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'bare' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}));
vi.mock('react-native', () => ({
  Keyboard: { dismiss: runtime.dismissKeyboard },
  PanResponder: { create: (handlers: unknown) => ({ panHandlers: handlers }) },
}));
vi.mock('@/hooks/useReduceMotion', () => ({
  useReduceMotionEnabled: () => runtime.reduceMotion,
}));
vi.mock('@/theme', () => ({
  motionDuration: { fast: 180 },
  motionEasing: { move: [0, 0, 1, 1] },
}));
vi.mock('@/platform/gestureHandler', () => ({
  Gesture: {
    Pan: () => {
      const callbacks: GestureCallbacks = {};
      runtime.gestures.push(callbacks);
      const gesture = {
        activeOffsetY: () => gesture,
        failOffsetX: () => gesture,
        onBegin: (fn: GestureCallbacks['onBegin']) => { callbacks.onBegin = fn; return gesture; },
        onUpdate: (fn: GestureCallbacks['onUpdate']) => { callbacks.onUpdate = fn; return gesture; },
        onFinalize: (fn: GestureCallbacks['onFinalize']) => { callbacks.onFinalize = fn; return gesture; },
      };
      return gesture;
    },
  },
}));
vi.mock('react-native-reanimated', () => ({
  useSharedValue: (value: unknown) => useRef({ value }).current,
  useAnimatedStyle: (calculate: () => unknown) => ({ get current() { return calculate(); } }),
  runOnJS: (fn: (...args: unknown[]) => void) => (...args: unknown[]) => {
    if (runtime.jsQueue) runtime.jsQueue.push(() => fn(...args));
    else fn(...args);
  },
  runOnUI: (fn: unknown) => fn,
  cancelAnimation: vi.fn(),
  withTiming: (value: number) => value,
  Easing: { bezier: vi.fn() },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
beforeEach(() => {
  runtime.reduceMotion = false;
  runtime.gestures = [];
  runtime.jsQueue = null;
  runtime.dismissKeyboard.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

function mountAskSheet(initialSnap: 'half' | 'full' = 'half') {
  let snap: 'half' | 'full' = initialSnap;
  const onSnapChange = vi.fn((next: 'half' | 'full') => {
    snap = next;
  });
  const onCollapse = vi.fn();
  const bounds = { half: 350, full: 720 };
  let result: ReturnType<typeof useAskSheetDrag>;
  function Harness() {
    const input: UseAskSheetDragInput = {
      bounds,
      snap,
      onSnapChange,
      onCollapse,
    };
    result = useAskSheetDrag(input);
    return null;
  }
  const rerender = () => act(() => root.render(createElement(Harness)));
  rerender();
  const dragGesture = () => runtime.gestures[0]!;
  const headerGesture = () => runtime.gestures[1]!;
  return {
    get snap() { return snap; },
    set snap(next: 'half' | 'full') { snap = next; },
    get maxHeight() { return (result!.animatedStyle as unknown as { current: { maxHeight: number } }).current.maxHeight; },
    onSnapChange,
    onCollapse,
    rerender,
    dragGesture,
    headerGesture,
    tapInside(gesture: GestureCallbacks, onPress: () => void, successful = false) {
      act(() => {
        gesture.onBegin?.();
        onPress();
        gesture.onFinalize?.({ translationY: 0, velocityY: 0 }, successful);
      });
      rerender();
    },
    drag(gesture: GestureCallbacks, translationY: number, velocityY = 0, successful = true) {
      act(() => {
        gesture.onBegin?.();
        gesture.onUpdate?.({ translationY });
        gesture.onFinalize?.({ translationY, velocityY }, successful);
      });
      rerender();
    },
  };
}

describe('useAskSheetDrag', () => {
  it.each([
    { initial: 'half', translation: -300 },
    { initial: 'full', translation: 300 },
  ] as const)('drops a queued drag from $initial when the next drag collapses the sheet', ({ initial, translation }) => {
    const sheet = mountAskSheet(initial);
    const queue: Array<() => void> = [];
    runtime.jsQueue = queue;
    sheet.drag(sheet.dragGesture(), translation);
    expect(sheet.maxHeight).toBe(initial === 'half' ? 720 : 350);
    sheet.drag(sheet.dragGesture(), 600, 2000);
    expect(sheet.maxHeight).toBe(56);

    runtime.jsQueue = null;
    for (const callback of queue) {
      act(() => callback());
      sheet.rerender();
      expect(sheet.maxHeight).toBe(56);
    }
    expect(sheet.onSnapChange).not.toHaveBeenCalled();
    expect(sheet.onCollapse).toHaveBeenCalledTimes(1);
    expect(sheet.snap).toBe(initial);
  });

  it('restores the deferred snap when a header touch interrupts collapse between JS callbacks', () => {
    const sheet = mountAskSheet();
    const queue: Array<() => void> = [];
    runtime.jsQueue = queue;
    sheet.drag(sheet.dragGesture(), -300);
    sheet.drag(sheet.dragGesture(), 600, 2000);
    const collapse = queue.pop()!;
    act(() => queue.splice(0).forEach(callback => callback()));
    sheet.rerender();
    expect(sheet.onSnapChange).not.toHaveBeenCalled();
    expect(sheet.maxHeight).toBe(56);

    runtime.jsQueue = null;
    sheet.drag(sheet.headerGesture(), 0, 0, false);
    act(() => collapse());
    sheet.rerender();
    expect(sheet.onCollapse).not.toHaveBeenCalled();
    expect(sheet.onSnapChange).toHaveBeenCalledExactlyOnceWith('full');
    expect(sheet.maxHeight).toBe(720);
  });

  it.each([
    { collapse: false },
    { collapse: true },
  ])('delivers a queued drag after a motionless header touch (intervening collapse: $collapse)', ({ collapse }) => {
    const sheet = mountAskSheet();
    const queue: Array<() => void> = [];
    runtime.jsQueue = queue;
    sheet.drag(sheet.dragGesture(), -300);
    if (collapse) sheet.drag(sheet.dragGesture(), 600, 2000);
    sheet.drag(sheet.headerGesture(), 0, 0, false);
    expect(sheet.snap).toBe('half');
    expect(sheet.maxHeight).toBe(720);

    runtime.jsQueue = null;
    act(() => queue.forEach(callback => callback()));
    sheet.rerender();
    expect(sheet.onCollapse).not.toHaveBeenCalled();
    expect(sheet.onSnapChange).toHaveBeenCalledExactlyOnceWith('full');
    expect(sheet.snap).toBe('full');
    expect(sheet.maxHeight).toBe(720);

    sheet.tapInside(sheet.headerGesture(), () => {
      sheet.snap = 'half';
    });
    expect(sheet.maxHeight).toBe(350);
  });

  it('does not revert grabber tap expansion when the pan gesture finalizes without movement', () => {
    const sheet = mountAskSheet('half');

    sheet.tapInside(sheet.dragGesture(), () => {
      sheet.onSnapChange('full');
    });

    expect(sheet.onSnapChange).toHaveBeenCalledExactlyOnceWith('full');
    expect(sheet.snap).toBe('full');
    expect(sheet.maxHeight).toBe(720);
  });

  it('does not revert a queue-switch reset to half when tapping a header button while full', () => {
    const sheet = mountAskSheet('full');

    sheet.tapInside(sheet.headerGesture(), () => {
      sheet.snap = 'half';
    }, true);

    expect(sheet.onSnapChange).not.toHaveBeenCalled();
    expect(sheet.snap).toBe('half');
    expect(sheet.maxHeight).toBe(350);
  });

  it('allows tapping back to full after previously dragging to full and collapsing to half', () => {
    const sheet = mountAskSheet('half');

    sheet.drag(sheet.dragGesture(), -300, -100);
    expect(sheet.snap).toBe('full');
    expect(sheet.maxHeight).toBe(720);

    sheet.tapInside(sheet.dragGesture(), () => {
      sheet.onSnapChange('half');
    });
    expect(sheet.snap).toBe('half');
    expect(sheet.maxHeight).toBe(350);

    sheet.tapInside(sheet.dragGesture(), () => {
      sheet.onSnapChange('full');
    });
    expect(sheet.snap).toBe('full');
    expect(sheet.maxHeight).toBe(720);
  });

  it('allows tapping back to full after a drag settles back to full and then resets to half', () => {
    const sheet = mountAskSheet('full');

    sheet.drag(sheet.dragGesture(), 20, -600);
    expect(sheet.snap).toBe('full');

    sheet.tapInside(sheet.headerGesture(), () => {
      sheet.snap = 'half';
    });
    expect(sheet.snap).toBe('half');
    expect(sheet.maxHeight).toBe(350);

    sheet.tapInside(sheet.dragGesture(), () => {
      sheet.onSnapChange('full');
    });
    expect(sheet.snap).toBe('full');
    expect(sheet.maxHeight).toBe(720);
  });
});
