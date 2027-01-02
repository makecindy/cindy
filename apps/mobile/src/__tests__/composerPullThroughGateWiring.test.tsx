// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerPullThroughBridge } from '@/session/composerPullThrough';

const runtime = vi.hoisted(() => ({
  reactions: new Set<() => void>(),
  platform: 'android',
  enabledLog: new Array<{ gesture: string; enabled: boolean }>(),
  handlers: new Map<string, (...args: unknown[]) => void>(),
  measure: vi.fn(() => ({ pageY: 800 })),
  setNativeProps: vi.fn(),
}));

vi.mock('react-native', async () => {
  const { useEffect } = await import('react');
  return {
    Animated: { ScrollView: function AnimatedScrollView({ ref }: { ref: (node: unknown) => void }) {
      useEffect(() => { ref({ setNativeProps: runtime.setNativeProps }); }, [ref]);
      return null;
    } },
    Platform: { get OS() { return runtime.platform; } },
  };
});

vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    measure: runtime.measure,
    runOnJS: (fn: unknown) => fn,
    useAnimatedReaction: (prepare: () => unknown, react: (value: unknown, previous: unknown) => void) => {
      const latest = useRef({ prepare, react, previous: undefined as unknown, started: false, job: null as (() => void) | null });
      latest.current.prepare = prepare;
      latest.current.react = react;
      if (!latest.current.job) {
        const state = latest.current;
        state.job = () => {
          const value = state.prepare();
          const previous = state.started ? state.previous : undefined;
          state.started = true;
          state.previous = value;
          state.react(value, previous);
        };
        runtime.reactions.add(state.job);
      }
    },
    useAnimatedRef: () => ({ current: null }),
    useSharedValue: (initial: unknown) => useRef({ value: initial }).current,
  };
});

vi.mock('@/platform/gestureHandler', () => {
  const makeGesture = (name: string) => {
    const gesture: Record<string, unknown> = {
      enabled(enabled: boolean) {
        runtime.enabledLog.push({ gesture: name, enabled });
        return gesture;
      },
    };
    for (const method of ['onTouchesDown', 'onTouchesMove', 'onTouchesUp', 'onTouchesCancelled', 'onFinalize']) {
      gesture[method] = (callback: (...args: unknown[]) => void) => {
        if (name === 'manual') runtime.handlers.set(method, callback);
        return gesture;
      };
    }
    return gesture;
  };
  return {
    Gesture: {
      Manual: () => makeGesture('manual'),
      Native: () => makeGesture('native'),
      Simultaneous: (...gestures: unknown[]) => ({ gestures }),
    },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});

import { ComposerPullThroughScrollView, useComposerPullThroughBridge } from '@/session/composerPullThrough';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
const bridgeRef: { current: ComposerPullThroughBridge | null } = { current: null };
const flushFrame = () => act(() => { for (const job of [...runtime.reactions]) job(); });
const enabledSequence = () => runtime.enabledLog.map(({ gesture, enabled }) => `${gesture}:${enabled ? 1 : 0}`);

beforeEach(() => {
  runtime.reactions.clear();
  runtime.platform = 'android';
  runtime.enabledLog.length = 0;
  runtime.handlers.clear();
  runtime.measure.mockReturnValue({ pageY: 800 });
  runtime.setNativeProps.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

function Harness() {
  const bridge = useComposerPullThroughBridge();
  bridgeRef.current = bridge;
  return <ComposerPullThroughScrollView bridge={bridge} />;
}

describe('composer pull-through gesture gate wiring', () => {
  it('keeps the gesture enabled through a mid-handoff collapse and only releases it when the handoff settles', () => {
    act(() => root.render(<Harness />));
    expect(enabledSequence()).toEqual(['manual:0', 'native:0']);
    flushFrame();
    expect(enabledSequence()).toEqual(['manual:0', 'native:0']);

    act(() => { bridgeRef.current!.armed.value = true; });
    flushFrame();
    expect(enabledSequence()).toEqual(['manual:0', 'native:0', 'manual:1', 'native:1']);

    act(() => {
      bridgeRef.current!.armed.value = false;
      bridgeRef.current!.event.value = { id: 1, active: true, startY: 800, y: 900, successful: false };
    });
    flushFrame();
    expect(enabledSequence()).toEqual(['manual:0', 'native:0', 'manual:1', 'native:1']);

    act(() => {
      bridgeRef.current!.event.value = { id: 1, active: false, startY: 800, y: 900, successful: true };
    });
    flushFrame();
    expect(enabledSequence()).toEqual(['manual:0', 'native:0', 'manual:1', 'native:1', 'manual:0', 'native:0']);
  });

  it('releases native touches immediately when no composer handoff can start', () => {
    runtime.platform = 'ios';
    act(() => root.render(<Harness />));
    const fail = vi.fn(() => runtime.handlers.get('onFinalize')!());
    const touch = (y: number) => ({ numberOfTouches: 1, allTouches: [{ absoluteY: y }] });
    act(() => runtime.handlers.get('onTouchesDown')!(touch(300), { fail }));
    expect(fail).toHaveBeenCalledTimes(1);
    bridgeRef.current!.armed.value = true;
    act(() => runtime.handlers.get('onTouchesDown')!(touch(850), { fail }));
    expect(fail).toHaveBeenCalledTimes(2);
    expect(runtime.setNativeProps).not.toHaveBeenCalled();
    expect(bridgeRef.current!.event.value.id).toBe(0);
  });

  it('settles armed taps and preserves a completed pull-through handoff', () => {
    runtime.platform = 'ios';
    act(() => root.render(<Harness />));
    bridgeRef.current!.armed.value = true;
    const fail = vi.fn(() => runtime.handlers.get('onFinalize')!());
    const down = () => runtime.handlers.get('onTouchesDown')!(
      { numberOfTouches: 1, allTouches: [{ absoluteY: 300 }] }, { fail });
    act(down);
    expect(fail).not.toHaveBeenCalled();
    act(() => runtime.handlers.get('onTouchesUp')!({ changedTouches: [{ absoluteY: 300 }] }, { fail }));
    expect(fail).toHaveBeenCalledTimes(1);
    expect(runtime.setNativeProps).not.toHaveBeenCalled();
    act(down);
    act(() => runtime.handlers.get('onTouchesMove')!({ numberOfTouches: 1, allTouches: [{ absoluteY: 850 }] }));
    expect(runtime.setNativeProps).toHaveBeenLastCalledWith({ scrollEnabled: false });
    act(() => runtime.handlers.get('onTouchesUp')!({ changedTouches: [{ absoluteY: 900 }] }, { fail }));
    expect(fail).toHaveBeenCalledTimes(2);
    expect(runtime.setNativeProps).toHaveBeenLastCalledWith({ scrollEnabled: true });
    expect(bridgeRef.current!.event.value).toEqual({ id: 1, active: false, startY: 800, y: 900, successful: true });
  });

  it('gives the messages back when a second finger lands during a handoff', () => {
    act(() => root.render(<Harness />));
    act(() => { bridgeRef.current!.armed.value = true; });
    const fail = vi.fn(() => runtime.handlers.get('onFinalize')!());
    const down = (...ys: number[]) => act(() => runtime.handlers.get('onTouchesDown')!(
      { numberOfTouches: ys.length, allTouches: ys.map(absoluteY => ({ absoluteY })) }, { fail }));
    const move = (y: number) => act(() => runtime.handlers.get('onTouchesMove')!({ numberOfTouches: 1, allTouches: [{ absoluteY: y }] }));
    down(300);
    down(300, 200);
    expect(runtime.setNativeProps).not.toHaveBeenCalled();
    expect(bridgeRef.current!.event.value.id).toBe(0);
    down(300);
    move(850);
    move(900);
    expect(runtime.setNativeProps.mock.calls).toEqual([[{ scrollEnabled: false }]]);
    down(900, 300);
    expect(runtime.setNativeProps.mock.calls).toEqual([[{ scrollEnabled: false }], [{ scrollEnabled: true }]]);
    expect(bridgeRef.current!.event.value).toEqual({ id: 1, active: false, startY: 800, y: 900, successful: false });
    move(950);
    expect(bridgeRef.current!.event.value.active).toBe(false);
    down(300);
    move(850);
    expect(bridgeRef.current!.event.value).toMatchObject({ id: 2, active: true });
  });
});
