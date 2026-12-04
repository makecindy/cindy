// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HomeConnectionAvatar } from '@/components/HomeConnectionAvatar';
import type { AvatarConnection } from '@/session/homeAvatarConnection';
import { motionDuration, resolveHomeAvatarRingPalette, resolveThemeColors, type ThemeMode } from '@/theme/tokens';

const motion = vi.hoisted(() => ({
  allowed: true,
  launchReduced: false,
  loop: vi.fn(() => 99),
  rebound: vi.fn(),
  cancel: vi.fn(),
  timing: vi.fn((to: number) => to),
}));
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark', colorBlindFriendly: false }));
const avatarProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: (visible: boolean) => visible && motion.allowed }));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
}));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    default: { View: ({ children }: { children?: ReactNode }) => children },
    Easing: { bezier: () => undefined, linear: 'linear' }, ReduceMotion: { System: 'system', Never: 'never' },
    useSharedValue: (initial: number) => useRef({ value: initial }).current,
    useAnimatedStyle: () => ({}), useReducedMotion: () => motion.launchReduced,
    withTiming: motion.timing, withSequence: (...values: unknown[]) => values.at(-1),
    withDelay: motion.rebound, withRepeat: motion.loop, cancelAnimation: motion.cancel,
  };
});
vi.mock('react-native-svg', () => ({
  default: ({ children }: { children?: ReactNode }) => createElement('svg', null, children),
  Defs: ({ children }: { children?: ReactNode }) => createElement('defs', null, children),
  LinearGradient: ({ id, children }: { id: string; children?: ReactNode }) => createElement('linearGradient', { id }, children),
  RadialGradient: ({ id, children }: { id: string; children?: ReactNode }) => createElement('radialGradient', { id }, children),
  Stop: ({ stopColor, stopOpacity }: { stopColor: string; stopOpacity?: number }) =>
    createElement('stop', { stopColor, stopOpacity }),
  Circle: ({ stroke, fill, strokeDasharray }: { stroke?: string; fill?: string; strokeDasharray?: readonly number[] }) =>
    createElement('circle', { stroke, fill, strokeDasharray: strokeDasharray?.join(' ') }),
}));
vi.mock('@/components/MobileUserAvatar', () => ({
  AVATAR_DIMENSION: { compact: 32, regular: 44 },
  MobileUserAvatar: (props: Record<string, unknown>) => {
    avatarProps.last = props;
    return null;
  },
}));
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

// Covers the full-bleed B2-Subtle lifecycle (DESIGN.md §2, exceptions/motion.md):
// - connecting spins the 3.4s rainbow comet;
// - waiting -> connected keeps the comet mounted to fade out over 400ms settle while playing one rebound, then unmounts it;
// - already-connected mounts, hidden transitions and reduced-motion skip loops and settle timers;
// - offline dims photos with a dual-stroke dashed ring and keeps plain textTertiary dashes on initials.
it('runs the 3.4s comet loop, settles smoothly on connect, skips idle mounts and preserves quiet reduced-motion & offline states', async () => {
  vi.useFakeTimers();
  motion.loop.mockClear();
  motion.rebound.mockClear();
  motion.timing.mockClear();
  const { node, root, unmount } = mount();
  const render = (connection: AvatarConnection, visible = true, key = 'home', imageUrl?: string | null) => act(async () => {
    root.render(
      <HomeConnectionAvatar
        key={key}
        size="regular"
        surface="glass"
        imageUrl={imageUrl}
        visible={visible}
        connection={connection}
      />,
    );
  });
  try {
    await render('connecting');
    expect(motion.loop).toHaveBeenCalledOnce();
    expect(motion.timing).toHaveBeenCalledWith(1, expect.objectContaining({ duration: motionDuration.homeAvatarBeamCycle }));
    expect(avatarProps.last).toMatchObject({ inset: 0, bordered: false, transparentSurface: true, dimImage: false });
    expect(node.querySelector('radialGradient[id^="home-avatar-bloom-"]')).not.toBeNull();

    await render('waiting');
    expect(motion.loop).toHaveBeenCalledOnce();

    // Waiting -> connected keeps the comet mounted briefly while it fades out alongside the jade wash.
    await render('connected');
    expect(motion.rebound).toHaveBeenCalledTimes(1);
    expect(node.querySelector('radialGradient[id^="home-avatar-bloom-"]')).not.toBeNull();
    expect(node.querySelector('circle[stroke^="url(#home-avatar-connected-"]')).not.toBeNull();
    expect(node.querySelector('circle[fill^="url(#home-avatar-wash-"]')).not.toBeNull();

    // After the 400ms settle window, the comet unmounts so idle connected avatars keep zero loop layers.
    motion.cancel.mockClear();
    await act(async () => { vi.advanceTimersByTime(motionDuration.base * 2 + 10); });
    expect(node.querySelector('radialGradient[id^="home-avatar-bloom-"]')).toBeNull();
    expect(motion.cancel).toHaveBeenCalledWith(expect.objectContaining({ value: 0 }));

    // Reconnecting from connected must start the loop without a stale effect cleanup cancelling turn.
    motion.cancel.mockClear();
    await render('connecting');
    expect(motion.loop).toHaveBeenCalledTimes(2);
    expect(motion.cancel).not.toHaveBeenCalledWith(expect.objectContaining({ value: 99 }));
    await render('connected');
    await act(async () => { vi.advanceTimersByTime(motionDuration.base * 2 + 10); });

    // Mounting already connected or transitioning while hidden never replays confirmation.
    await render('connected', true, 'drawer');
    await render('waiting', false);
    await render('connected', false);
    await render('connected');
    expect(motion.rebound).toHaveBeenCalledTimes(2);

    // Reduced motion renders static comet/connected/offline states without starting a loop or settle.
    motion.allowed = false;
    motion.launchReduced = true;
    await render('waiting');
    expect(node.querySelector('radialGradient[id^="home-avatar-bloom-"]')).not.toBeNull();
    await render('connected');
    expect(node.querySelector('radialGradient[id^="home-avatar-bloom-"]')).toBeNull();
    expect(node.querySelector('circle[stroke^="url(#home-avatar-connected-"]')).not.toBeNull();
    expect(node.querySelector('circle[stroke^="url(#home-avatar-sheen-"]')).not.toBeNull();

    // Offline monogram uses flat textTertiary dashed ring without dimming text; photo uses dual-stroke high-contrast dashes.
    await render('offline', true, 'home', null);
    expect(node.querySelector('circle[stroke="#686864"][stroke-dasharray]')).not.toBeNull();
    expect(node.querySelectorAll('circle[stroke-dasharray]')).toHaveLength(1);
    await render('offline', true, 'home', 'https://example.com/user.png');
    expect(avatarProps.last).toMatchObject({ dimImage: true });
    expect(node.querySelectorAll('circle[stroke-dasharray]')).toHaveLength(2);
    expect(node.querySelector('circle[stroke="#FFFFFF"][stroke-dasharray]')).not.toBeNull();

    expect(motion.rebound).toHaveBeenCalledTimes(2);
    expect(motion.loop).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    motion.allowed = true;
    motion.launchReduced = false;
    await unmount();
  }
});

// The toolbar and drawer avatars can mount at the same time on the home screen.
// Every SVG paint id must remain instance-unique so renderers resolving url(#id) document-wide never collide.
it('gives simultaneously mounted toolbar and drawer avatars their own gradient ids', async () => {
  const { node, root, unmount } = mount();
  try {
    await act(async () => {
      root.render(<>
        <HomeConnectionAvatar size="regular" surface="glass" visible connection="connected" />
        <HomeConnectionAvatar size="regular" visible connection="connected" />
      </>);
    });
    const ids = Array.from(node.querySelectorAll('[id^="home-avatar-"]')).map((gradient) => gradient.id);
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);
    expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
    for (const svg of Array.from(node.querySelectorAll('svg'))) {
      for (const circle of Array.from(svg.querySelectorAll('circle[stroke^="url(#"], circle[fill^="url(#"]'))) {
        const attr = circle.getAttribute('stroke')?.startsWith('url(#')
          ? circle.getAttribute('stroke')!
          : circle.getAttribute('fill')!;
        const id = attr.slice('url(#'.length, -1);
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

      await act(async () => root.render(<HomeConnectionAvatar size="regular" visible connection="connecting" />));
      const bloomStops = gradientStops(node, 'home-avatar-bloom-');
      expect(bloomStops).toEqual([ring.comet.headRim, ring.comet.headBloom, ring.comet.headBloom]);
    } finally {
      Object.assign(theme, { mode: 'light', colorBlindFriendly: false });
      await unmount();
    }
  },
);
