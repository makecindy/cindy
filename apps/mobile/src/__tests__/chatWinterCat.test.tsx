// @vitest-environment jsdom
import { act, createElement, createRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { NativeTouchEvent } from 'react-native';
import { ChatWinterCat, type ChatWinterCatHandle } from '@/session/ChatWinterCat';

const mock = vi.hoisted(() => ({ animating: true }));
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ mode: 'light' }) }));
vi.mock('@/theme/chatSnowPreference', () => ({ useChatSnowActive: () => true }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => mock.animating }));
vi.mock('react-native', async () => {
  const { useImperativeHandle } = await import('react');
  class AnimatedValue {
    constructor(public value: number) {}
    setValue(value: number) { this.value = value; }
    stopAnimation() {}
  }
  type Animation = { start: () => void };
  const group = (animations: Animation[]) => ({ start: () => animations.forEach((animation) => animation.start()) });
  return {
    Easing: { ease: vi.fn(), inOut: vi.fn(), out: vi.fn(), linear: vi.fn(), bezier: vi.fn() },
    Animated: {
      Value: AnimatedValue,
      timing: (value: AnimatedValue, { toValue }: { toValue: number }) => ({ start: () => value.setValue(toValue) }),
      loop: () => ({ start() {}, stop() {} }),
      delay: () => ({ start() {}, stop() {} }),
      parallel: (items: Animation[]) => ({ ...group(items), stop() {} }),
      sequence: group,
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
    View: ({ children, ref }: { children: ReactNode; ref?: React.Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({
        measureInWindow: (done: (...rect: number[]) => void) => done(170, 290, 52, 44),
      }));
      return children;
    },
  };
});
vi.mock('@/session/ChatWinterCatArt', () => ({
  winterCatSize: { width: 44, height: 59 },
  winterCatPerchHeight: 59,
  hitsWinterCatFace: (x: number, y: number) => x >= 6 && x <= 30 && y > 4 && y < 32,
  ChatWinterCatArt: ({ eyes, gaze, headSnow, backSnow, powder }: {
    eyes: string;
    gaze: { x: number };
    headSnow: { value: number };
    backSnow: { value: number };
    powder: { value: number };
  }) => createElement('output', {}, [eyes, gaze.x, headSnow.value, backSnow.value, powder.value].join(' ')),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('lets head snow settle before back snow and wakes toward either side of the actual caret', () => {
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  const ref = createRef<ChatWinterCatHandle>();
  const render = () => act(() => root.render(createElement(ChatWinterCat, { ref })));
  const status = () => container.querySelector('output')!.textContent!.split(' ');

  try {
    render();
    act(() => vi.advanceTimersByTime(12_420));
    expect(status()[0]).toBe('asleep');
    act(() => vi.advanceTimersByTime(3_100));
    render();
    expect(status().slice(2, 4)).toEqual(['1', '0']);
    act(() => vi.advanceTimersByTime(1_500));
    render();
    expect(status().slice(2, 4)).toEqual(['1', '1']);

    act(() => ref.current!.lookAtCaret({ x: 42, y: 358 }, true));
    expect(status()[0]).toBe('open');
    expect(Number(status()[1])).toBeLessThan(0);
    expect(status().slice(2)).toEqual(['0', '0', '1']);
    act(() => ref.current!.lookAtCaret({ x: 290, y: 358 }, true));
    expect(Number(status()[1])).toBeGreaterThan(0);

    function touch(x: number, y: number, down: boolean): NativeTouchEvent {
      const point: NativeTouchEvent = {
        identifier: 1, locationX: x, locationY: y, pageX: x, pageY: y, target: undefined,
        timestamp: Date.now(), touches: [], changedTouches: [],
      };
      return down ? { ...point, touches: [point] } : point;
    }
    act(() => {
      ref.current!.observeTouch('start', touch(190, 312, true));
      ref.current!.observeTouch('move', touch(190, 326, true));
      ref.current!.observeTouch('end', touch(190, 312, false));
    });
    expect(status()[0]).toBe('open');
    act(() => {
      ref.current!.observeTouch('start', touch(190, 338, true));
      ref.current!.observeTouch('end', touch(190, 338, false));
    });
    expect(status()[0]).toBe('open');
    act(() => {
      ref.current!.observeTouch('start', touch(190, 312, true));
      ref.current!.observeTouch('end', touch(190, 312, false));
    });
    expect(status()[0]).toBe('smile');

    mock.animating = false;
    render();
    act(() => vi.advanceTimersByTime(15_000));
    expect(status().slice(0, 4)).toEqual(['open', '0', '0', '0']);
    expect(status()[0]).toBe('open');
  } finally {
    act(() => root.unmount());
    mock.animating = true;
    vi.useRealTimers();
  }
});
