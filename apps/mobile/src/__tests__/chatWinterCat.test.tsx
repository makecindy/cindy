// @vitest-environment jsdom
import { act, createElement, createRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { ChatWinterCat, type ChatWinterCatHandle } from '@/session/ChatWinterCat';

const mock = vi.hoisted(() => ({ animating: true }));
vi.mock('react-native-reanimated', () => ({
  default: { View: ({ children }: { children: ReactNode }) => children },
  useAnimatedStyle: () => ({}),
  cancelAnimation: vi.fn(),
  withTiming: (value: number) => value,
  Easing: { bezier: vi.fn() },
}));
vi.mock('react-native-worklets', () => ({}));
vi.mock('@/platform/gestureHandler', () => ({}));
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ mode: 'light' }) }));
vi.mock('@/theme/chatWinterCatPreference', () => ({ useChatWinterCatActive: () => true }));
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
  ChatWinterCatArt: ({ eyes, gaze }: {
    eyes: string;
    gaze: { x: number };
  }) => createElement('output', {}, [eyes, gaze.x].join(' ')),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('sleeps until the caret moves and follows it in either direction', () => {
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  const ref = createRef<ChatWinterCatHandle>();
  const anchor = createRef() as ComponentProps<typeof ChatWinterCat>['anchor'];
  const pose = {
    doze: { value: 0 }, carryX: { value: 0 }, carryY: { value: 0 }, carryTilt: { value: 0 },
  } as ComponentProps<typeof ChatWinterCat>['pose'];
  const render = () => act(() => root.render(createElement(ChatWinterCat, { ref, anchor, pose })));
  const status = () => container.querySelector('output')!.textContent!.split(' ');

  try {
    render();
    act(() => vi.advanceTimersByTime(12_420));
    expect(status()[0]).toBe('asleep');
    expect(pose.doze.value).toBe(1);
    act(() => vi.advanceTimersByTime(4_600));
    expect(status()[0]).toBe('asleep');

    act(() => ref.current!.lookAtCaret({ x: 42, y: 358 }, true));
    expect(status()[0]).toBe('open');
    expect(Number(status()[1])).toBeLessThan(0);
    expect(pose.doze.value).toBe(0);
    act(() => ref.current!.lookAtCaret({ x: 290, y: 358 }, true));
    expect(Number(status()[1])).toBeGreaterThan(0);

    act(() => ref.current!.pet({ x: 37, y: 42 }));
    expect(status()[0]).toBe('smile');

    mock.animating = false;
    render();
    act(() => vi.advanceTimersByTime(15_000));
    expect(status()).toEqual(['open', '0']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    act(() => root.unmount());
    mock.animating = true;
    vi.useRealTimers();
  }
});
