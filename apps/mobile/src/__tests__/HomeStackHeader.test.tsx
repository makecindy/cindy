// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ options: {} as any, dark: false, layout: null as null | (() => void), menuFrame: [22, 44] as [number, number] }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value }, Image: ({ source, style }: any) => el('i', { 'data-artwork': source, style }),
  View: ({ children, testID, onLayout, ref }: any) => {
    if (onLayout) h.layout = onLayout;
    // The window frame UIKit has settled on, as measureInWindow reports it on device.
    const attach = (node: any) => {
      if (ref && node) ref.current = Object.assign(node, { measureInWindow: (cb: any) => cb(h.menuFrame[0], 0, h.menuFrame[1], 44) });
    };
    return el('div', { 'data-testid': testID, ref: attach }, children);
  },
}));
vi.mock('expo-router', () => ({ Stack: {
  Screen: ({ options }: any) => { h.options = options; return options.headerTitle(); },
  Header: () => null,
  Toolbar: Object.assign(({ children }: any) => children, {
    View: ({ children }: any) => el('div', { 'data-testid': 'custom-toolbar-item' }, children),
    Button: ({ children, icon, onPress, accessibilityLabel }: any) => el('button', {
      'data-icon': icon, 'aria-label': accessibilityLabel, onClick: onPress,
    }, children),
  }),
} }));
vi.mock('@/platform/chrome/homeMenuIcon', () => ({ homeMenuIcon: 'narrow-home-menu', homeMenuArtworkSize: 26 }));
vi.mock('@/theme', async () => {
  const { lightColors, darkColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: h.dark ? darkColors : lightColors }) };
});
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: ({ onPress, testID, accessibilityLabel, accessibilityValue, artworkSize, children }: any) =>
  el('button', { onClick: onPress, 'data-testid': testID, 'aria-label': accessibilityLabel, 'aria-valuetext': accessibilityValue, 'data-artwork-size': artworkSize }, children) }));
import { HomeStackHeader } from '@/platform/chrome/HomeStackHeader';
import { darkColors, lightColors, navigationChrome } from '@/theme/tokens';

let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.dark = false;
  node = document.createElement('div'); root = createRoot(node);
});
afterEach(async () => { await act(async () => root.unmount()); });

it.each([false, true])('keeps the native menu and title content across themes (dark=%s)', async dark => {
  h.dark = dark;
  const open = vi.fn();
  await act(async () => root.render(el(HomeStackHeader, {
    title: el('span', null, 'All tasks'), menuA11y: 'Open menu', menuTestID: 'home.chromeMenu', onOpenMenu: open,
  })));
  expect(node.textContent).toContain('All tasks');
  expect(h.options.headerTransparent).toBe(true);
  expect(h.options.headerTintColor).toBe((dark ? darkColors : lightColors).textPrimary);
  expect(node.querySelector('button')?.getAttribute('data-icon')).toBe('narrow-home-menu');
  expect(node.querySelector('[data-testid="custom-toolbar-item"]')).toBeNull();
  expect(node.querySelector('button')?.getAttribute('aria-label')).toBe('Open menu');
  await act(async () => node.querySelector('button')!.click());
  expect(open).toHaveBeenCalledOnce();
});

it('keeps the Duo custom menu within the native toolbar and preserves its action', async () => {
  const open = vi.fn();
  await act(async () => root.render(el(HomeStackHeader, {
    title: el('span', null, 'All tasks'), menuA11y: 'Open menu', menuTestID: 'home.chromeMenu', onOpenMenu: open,
    keepMenuTopLeft: true,
  })));
  const toolbar = node.querySelector('[data-testid="custom-toolbar-item"]')!;
  expect(toolbar.querySelector('[data-artwork]')?.getAttribute('data-artwork')).toBe('narrow-home-menu');
  await act(async () => toolbar.querySelector('button')!.click());
  expect(open).toHaveBeenCalledOnce();
});

it('exposes the signed-in avatar and its live connection value on the native menu action', async () => {
  const open = vi.fn();
  const render = (value: string) => act(async () => root.render(el(HomeStackHeader, {
    title: 'All tasks', menuA11y: 'Open menu', menuTestID: 'home.chromeMenu', onOpenMenu: open,
    menuAvatar: { artwork: el('span', null, 'V'), value },
  })));
  await render('Connecting');
  const menu = node.querySelector('button')!;
  expect(menu.textContent).toBe('V');
  expect(menu.getAttribute('aria-label')).toBe('Open menu');
  expect(menu.getAttribute('aria-valuetext')).toBe('Connecting');
  // Full-bleed 44pt toolbar avatar avoids nested circular rings inside the 44pt Liquid Glass shell.
  expect(menu.getAttribute('data-artwork-size')).toBe(String(navigationChrome.target));
  await render('Connected to a computer');
  expect(menu.getAttribute('aria-valuetext')).toBe('Connected to a computer');
  await act(async () => menu.click());
  expect(open).toHaveBeenCalledOnce();
});

// The Duo menu's window frame is read only once the row has been still for a moment: UIKit animates
// rebuilt bar items without a new layout pass, so a read right after layout can be stale.
it('reports the Duo menu frame after layout settles, restarts the wait on each layout and cancels on unmount', async () => {
  vi.useFakeTimers();
  try {
    const onMenuFrame = vi.fn();
    await act(async () => root.render(el(HomeStackHeader, {
      title: el('span', null, 'All tasks'), menuA11y: 'Open menu', menuTestID: 'home.chromeMenu', onOpenMenu: vi.fn(),
      keepMenuTopLeft: true, onMenuFrame,
    })));
    act(() => { h.layout!(); vi.advanceTimersByTime(200); });
    expect(onMenuFrame).not.toHaveBeenCalled();
    act(() => { h.layout!(); vi.advanceTimersByTime(200); });
    expect(onMenuFrame).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(60); });
    expect(onMenuFrame).toHaveBeenCalledExactlyOnceWith(22, 44);
    act(() => { h.layout!(); });
    await act(async () => root.unmount());
    act(() => { vi.advanceTimersByTime(500); });
    expect(onMenuFrame).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    root = createRoot(node);
  }
});
