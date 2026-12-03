// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HomeConnectionAvatar } from '@/components/HomeConnectionAvatar';
import type { AvatarConnection } from '@/session/homeAvatarConnection';

const motion = vi.hoisted(() => ({ allowed: true, launchReduced: false, loop: vi.fn(), sweepAndRebound: vi.fn() }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: (visible: boolean) => visible && motion.allowed }));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    default: { View: ({ children }: { children?: ReactNode }) => children, createAnimatedComponent: (component: unknown) => component },
    Easing: { bezier: () => undefined }, ReduceMotion: { System: 'system', Never: 'never' },
    useSharedValue: (initial: number) => useRef({ value: initial }).current,
    useAnimatedStyle: () => ({}), useAnimatedProps: () => ({}), useReducedMotion: () => motion.launchReduced,
    withTiming: (to: number) => to, withSequence: (...values: unknown[]) => values.at(-1),
    withDelay: motion.sweepAndRebound, withRepeat: motion.loop, cancelAnimation: vi.fn(),
  };
});
vi.mock('react-native-svg', () => ({
  default: ({ children }: { children?: ReactNode }) => createElement('svg', null, children),
  Circle: ({ stroke, strokeDasharray }: { stroke: string; strokeDasharray?: readonly number[] }) =>
    createElement('circle', { stroke, strokeDasharray: strokeDasharray?.join(' ') }),
}));
vi.mock('@/components/MobileUserAvatar', () => ({ AVATAR_DIMENSION: { compact: 32 }, MobileUserAvatar: () => null }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }) };
});

it('plays one visible confirmation, skips connected mounts and preserves distinct quiet states with reduced motion', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div');
  const root = createRoot(node);
  const render = (connection: AvatarConnection, visible = true, key = 'home') => act(async () => {
    root.render(<HomeConnectionAvatar key={key} size="compact" visible={visible} connection={connection} />);
  });
  try {
    await render('connecting');
    expect(motion.loop).toHaveBeenCalledOnce();
    await render('waiting');
    expect(motion.loop).toHaveBeenCalledOnce();
    await render('connected');
    await render('connected', true, 'drawer');
    expect(motion.sweepAndRebound).toHaveBeenCalledTimes(1);
    await render('waiting', false);
    await render('connected', false);
    await render('connected');
    expect(motion.sweepAndRebound).toHaveBeenCalledTimes(1);

    motion.allowed = false;
    motion.launchReduced = true;
    await render('waiting');
    expect(node.querySelector('circle[stroke="#F3A115"][stroke-dasharray]')).not.toBeNull();
    await render('connected');
    expect(node.querySelector('circle[stroke="#2AAE5B"]')?.hasAttribute('stroke-dasharray')).toBe(false);
    await render('offline');
    expect(node.querySelector('circle[stroke="#686864"][stroke-dasharray]')).not.toBeNull();
    expect(motion.sweepAndRebound).toHaveBeenCalledTimes(1);
    expect(motion.loop).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
