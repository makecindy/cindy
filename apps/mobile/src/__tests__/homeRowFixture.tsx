import { cloneElement, useReducer, useState, type ReactElement } from 'react';

type Touches = { numberOfTouches: number };
type Handler = (touches: Touches, manager: { fail(): void }) => void;
type RecordedGesture = Record<'enabled' | 'shouldCancelWhenOutside', boolean> & Record<'onTouchesDown' | 'onTouchesUp' | 'onTouchesCancelled' | 'onFinalize', Handler | undefined>;

export const rowMotion = { reduced: false };
const gestures = new Map<string, RecordedGesture>();

function manualGesture() {
  const recorded = { enabled: true, shouldCancelWhenOutside: false } as RecordedGesture;
  const builder: unknown = new Proxy({}, {
    get: (_target, name: string) => name === 'recorded' ? recorded
      : (value: never) => { recorded[name as keyof RecordedGesture] = value; return builder; },
  });
  return builder;
}

export const rowGestureModule = {
  Gesture: { Manual: manualGesture },
  GestureDetector: ({ gesture, children }: { gesture: { recorded: RecordedGesture }; children: ReactElement<{ testID?: string }> }) => {
    if (children.props.testID) gestures.set(children.props.testID, gesture.recorded);
    return cloneElement(children);
  },
};

export function touchRow(testID: string) {
  const gesture = gestures.get(testID)!;
  let live = false;
  const end = (name: 'onTouchesCancelled' | 'onFinalize') => {
    if (live) gesture[name]?.({ numberOfTouches: 0 }, { fail() {} });
    live = false;
  };
  const finish = () => end('onFinalize');
  const send = (name: 'onTouchesDown' | 'onTouchesUp', numberOfTouches: number) => {
    if (live) gesture[name]?.({ numberOfTouches }, { fail: finish });
  };
  return {
    gesture,
    down(fingers = 1) { live = gesture.enabled; send('onTouchesDown', fingers); },
    up() { send('onTouchesUp', 0); },
    cancelled() { end('onTouchesCancelled'); },
    finalized: finish,
    leave() { if (gesture.shouldCancelWhenOutside) finish(); },
  };
}

type Delayed = { delay: number; to: unknown; reduceMotion?: string };

export function rowReanimatedModule(View: unknown) {
  return {
    default: { View, createAnimatedComponent: (component: unknown) => component },
    ReduceMotion: { Never: 'never', System: 'system' },
    withTiming: (to: unknown) => to,
    withDelay: (delay: number, to: unknown, reduceMotion?: string): Delayed => ({ delay, to, reduceMotion }),
    useAnimatedStyle: (style: () => object) => style(),
    useSharedValue: (initial: unknown) => {
      const [, render] = useReducer((count: number) => count + 1, 0);
      return useState(() => {
        let current = initial, timer: ReturnType<typeof setTimeout> | undefined;
        return {
          get value() { return current; },
          set value(next: unknown) {
            clearTimeout(timer);
            const later = next as Delayed;
            if (typeof later?.delay !== 'number') current = next;
            else if (rowMotion.reduced && later.reduceMotion !== 'never') current = later.to;
            else timer = setTimeout(() => { current = later.to; render(); }, later.delay);
            render();
          },
          modify(modifier: (value: unknown) => unknown) {
            if (!/["']worklet["']/.test(String(modifier))) throw new Error('modify runs on the UI thread and needs a worklet');
            this.value = modifier(current);
          },
        };
      })[0];
    },
  };
}
