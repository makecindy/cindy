// @vitest-environment jsdom
import { useEffect } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appState: 'active',
  focused: true,
  listeners: new Set<(state: string) => void>(),
  os: 'ios',
  prefetch: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return h.os; } } }));
vi.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => {
    const focused = h.focused;
    useEffect(() => (focused ? effect() : undefined), [effect, focused]);
  },
}));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => h.appState,
  subscribeAppForegroundState: (listener: (state: string) => void) => {
    h.listeners.add(listener);
    return { remove: () => h.listeners.delete(listener) };
  },
}));
vi.mock('@/session/useContextSheetMediaAssets', () => ({ prefetchContextSheetMediaAssets: h.prefetch }));

import { useRecentPhotosPrefetch } from '@/session/useRecentPhotosPrefetch';

function moveAppTo(...states: string[]) {
  for (const state of states) {
    h.appState = state;
    for (const listener of [...h.listeners]) listener(state);
  }
}

beforeEach(() => {
  h.appState = 'active';
  h.focused = true;
  h.os = 'ios';
  h.prefetch.mockReset();
});

afterEach(() => {
  cleanup();
  expect(h.listeners.size).toBe(0);
});

it('进入页面读一次，每次回到前台再读一次', () => {
  renderHook(() => useRecentPhotosPrefetch());
  expect(h.prefetch.mock.calls).toEqual([['recent']]);
  moveAppTo('inactive', 'background');
  expect(h.prefetch).toHaveBeenCalledTimes(1);
  moveAppTo('active', 'active');
  expect(h.prefetch).toHaveBeenCalledTimes(2);
});

it('页面被盖住时不读，重新露出时补读', () => {
  const screen = renderHook(() => useRecentPhotosPrefetch());
  h.focused = false;
  screen.rerender();
  expect(h.listeners.size).toBe(0);
  moveAppTo('background', 'active');
  expect(h.prefetch).toHaveBeenCalledTimes(1);
  h.focused = true;
  screen.rerender();
  expect(h.prefetch).toHaveBeenCalledTimes(2);
});

it('在后台挂载时等回到前台才读', () => {
  h.appState = 'background';
  renderHook(() => useRecentPhotosPrefetch());
  expect(h.prefetch).not.toHaveBeenCalled();
  moveAppTo('active');
  expect(h.prefetch).toHaveBeenCalledOnce();
});

it('Android 不读取也不监听', () => {
  h.os = 'android';
  renderHook(() => useRecentPhotosPrefetch());
  expect(h.prefetch).not.toHaveBeenCalled();
  expect(h.listeners.size).toBe(0);
});
