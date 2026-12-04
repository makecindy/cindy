// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HomeConnectionAvatar } from '@/components/HomeConnectionAvatar';
import type { AvatarConnection } from '@/session/homeAvatarConnection';
import { resolveHomeAvatarRingPalette, resolveThemeColors, type ThemeMode } from '@/theme/tokens';

const motion = vi.hoisted(() => ({ allowed: true, launchReduced: false, loop: vi.fn(), sweepAndRebound: vi.fn() }));
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark', colorBlindFriendly: false }));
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
  Defs: ({ children }: { children?: ReactNode }) => createElement('defs', null, children),
  LinearGradient: ({ id, children }: { id: string; children?: ReactNode }) => createElement('linearGradient', { id }, children),
  Stop: ({ stopColor }: { stopColor: string }) => createElement('stop', { stopColor }),
  Circle: ({ stroke, strokeDasharray }: { stroke: string; strokeDasharray?: readonly number[] }) =>
    createElement('circle', { stroke, strokeDasharray: strokeDasharray?.join(' ') }),
}));
vi.mock('@/components/MobileUserAvatar', () => ({ AVATAR_DIMENSION: { compact: 32, regular: 44 }, MobileUserAvatar: () => null }));
vi.mock('@/theme', async () => {
  const { resolveThemeColors: colorsFor } = await import('@/theme/tokens');
  return { useTheme: () => ({ ...theme, colors: colorsFor(theme.mode, theme.colorBlindFriendly) }) };
});

function mount() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div');
  const root = createRoot(node);
  return { node, root, unmount: () => act(async () => root.unmount()) };
}

const gradientStops = (node: Element, prefix: string) =>
  Array.from(node.querySelector(`[id^="${prefix}"]`)?.children ?? []).map((stop) => stop.getAttribute('stop-color'));

it('plays one visible confirmation, skips connected mounts and preserves distinct quiet states with reduced motion', async () => {
  const { node, root, unmount } = mount();
  const ring = resolveHomeAvatarRingPalette('light', false);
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
    expect(node.querySelector(`circle[stroke="${ring.connecting.core}"][stroke-dasharray]`)).not.toBeNull();
    expect(node.querySelector('circle[stroke^="url(#home-avatar-connecting-"]')).not.toBeNull();
    await render('connected');
    const solid = node.querySelector('circle[stroke^="url(#home-avatar-connected-"]');
    expect(solid?.hasAttribute('stroke-dasharray')).toBe(false);
    expect(node.querySelector('circle[stroke^="url(#home-avatar-sheen-"]')?.hasAttribute('stroke-dasharray')).toBe(false);
    await render('offline');
    expect(node.querySelector('circle[stroke="#686864"][stroke-dasharray]')).not.toBeNull();
    expect(node.querySelector('circle[stroke^="url(#"]')).toBeNull();
    expect(motion.sweepAndRebound).toHaveBeenCalledTimes(1);
    expect(motion.loop).toHaveBeenCalledOnce();
  } finally {
    motion.allowed = true;
    motion.launchReduced = false;
    await unmount();
  }
});

// The toolbar (32pt) and drawer (44pt) avatars are mounted at the same time on the home screen.
// A shared gradient id would let one ring paint with the other's stops (or none) on renderers
// that resolve url(#id) document-wide, so every instance must own distinct, resolvable ids.
it('gives simultaneously mounted toolbar and drawer avatars their own gradient ids', async () => {
  const { node, root, unmount } = mount();
  try {
    await act(async () => {
      root.render(<>
        <HomeConnectionAvatar size="compact" visible connection="connected" />
        <HomeConnectionAvatar size="regular" visible connection="connected" />
      </>);
    });
    const ids = Array.from(node.querySelectorAll('[id^="home-avatar-"]')).map((gradient) => gradient.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
    for (const svg of Array.from(node.querySelectorAll('svg'))) {
      for (const circle of Array.from(svg.querySelectorAll('circle[stroke^="url(#"]'))) {
        const id = circle.getAttribute('stroke')!.slice('url(#'.length, -1);
        expect(svg.querySelector(`[id="${id}"]`), id).not.toBeNull();
      }
    }
  } finally {
    await unmount();
  }
});

it.each([
  ['light', false], ['dark', false], ['light', true], ['dark', true],
] as const satisfies readonly (readonly [ThemeMode, boolean])[])(
  'paints the %s ring from the matching palette (color-blind friendly: %s)',
  async (mode, colorBlindFriendly) => {
    Object.assign(theme, { mode, colorBlindFriendly });
    const { node, root, unmount } = mount();
    try {
      await act(async () => root.render(<HomeConnectionAvatar size="regular" visible connection="connected" />));
      const ring = resolveHomeAvatarRingPalette(mode, colorBlindFriendly);
      const inks = resolveThemeColors(mode, colorBlindFriendly);
      expect(gradientStops(node, 'home-avatar-connected-')).toEqual(
        [ring.connected.deep, inks.statusDone, ring.connected.mid, ring.connected.highlight]);
      expect(gradientStops(node, 'home-avatar-connecting-')).toEqual(
        [ring.connecting.deep, inks.warningFg, ring.connecting.mid, ring.connecting.highlight]);
    } finally {
      Object.assign(theme, { mode: 'light', colorBlindFriendly: false });
      await unmount();
    }
  },
);
