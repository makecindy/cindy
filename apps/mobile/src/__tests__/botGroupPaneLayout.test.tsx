vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/session/TaskDrawerPresentation', () => ({ useTaskDrawerPresentation: () => null }));
// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '../platform/windowGeometry';
import { sessionPaneLayout } from '../session/sessionPaneLayout';
import BotGroupChatRoute from '../../app/companions/groups/[groupId]';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const state = vi.hoisted(() => ({ width: 1000, mounts: 0, unmounts: 0, drawer: null as any }));
const screen = vi.hoisted(() => ({
  os: 'ios',
  regions: [] as WindowGeometry['regions'],
  viewport: null as { x: number; y: number; width: number; height: number } | null,
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
}));
const geometry = (): WindowGeometry => ({
  width: state.width, height: 800, insets: screen.insets,
  regularWidth: state.width >= 600, regularHeight: true, barEdge: 'none', regions: screen.regions, reservedRegionsSupported: screen.os === 'android',
});
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    Platform: { get OS() { return screen.os; } }, BackHandler: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (v: any) => v },
    useWindowDimensions: () => ({ width: state.width, height: 800 }),
    View: ({ children, style }: any) => {
      const flat = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
      return React.createElement('div', { 'data-margin-left': flat.marginLeft ?? 0, 'data-margin-right': flat.marginRight ?? 0 }, children);
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: any) => children }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => geometry(),
  PaneViewportProvider: ({ value, children }: React.PropsWithChildren<{ value: typeof screen.viewport }>) => {
    screen.viewport = value;
    return children;
  },
}));
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 44 }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, useLocalSearchParams: () => ({ groupId: 'g1', deviceId: 'mac', deviceName: 'Mac' }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/session/ResidentHomeList', () => ({ useSessionSidebarWidthPreference: () => ({ width: null, setWidth() {} }), useSessionPaneLayout: () => sessionPaneLayout(geometry()) }));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: any) => children }));
vi.mock('@/session/SessionListDrawer', () => ({ useSessionListDrawerMotion: () => ({}), useSessionListDrawerOpenGesture: () => ({}), SessionListDrawer: (props: any) => { state.drawer = props; return null; } }));
vi.mock('@/session/BotGroupChatScreen', async () => {
  const React = await import('react');
  return { BotGroupChatScreen: () => {
    React.useEffect(() => { state.mounts += 1; return () => { state.unmounts += 1; }; }, []);
    return React.createElement('section', { 'data-group': 'g1' });
  } };
});

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach(root => root.unmount()));
  state.width = 1000; state.mounts = 0; state.unmounts = 0; state.drawer = null;
  screen.os = 'ios'; screen.regions = []; screen.viewport = null;
  screen.insets = { top: 0, right: 0, bottom: 0, left: 0 };
});

it('places the routed group chat beside a persistent sidebar and keeps it mounted through fold and unfold', () => {
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<BotGroupChatRoute />));
  const pane = () => host.querySelector('[data-group]')!.parentElement!;
  render();
  const wide = sessionPaneLayout(geometry());
  expect(wide.persistent).toBe(true);
  expect(Number(pane().getAttribute('data-margin-left'))).toBe(wide.detail.x);
  expect(Number(pane().getAttribute('data-margin-right'))).toBe(1000 - wide.detail.x - wide.detail.width);
  expect(state.drawer).toMatchObject({
    persistent: true,
    open: true,
    width: wide.sidebarWidth,
    currentGroupId: 'g1',
    currentDeviceId: 'mac',
  });
  expect(state.drawer.onSelectSession).toBeUndefined();
  expect(state.drawer.topInset).toBeUndefined();

  state.width = 430; state.drawer = null; render();
  expect(pane().getAttribute('data-margin-left')).toBe('0');
  expect(state.drawer).toMatchObject({ persistent: false, open: false });
  expect(state.drawer.retainedHeight).toBeUndefined();

  state.width = 669; state.drawer = null; render();
  expect(state.drawer).toMatchObject({ persistent: false, open: false });
  expect(state.drawer.retainedHeight).toBeGreaterThan(0);

  state.width = 1000; render();
  expect(Number(pane().getAttribute('data-margin-left'))).toBe(wide.detail.x);
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});

it('keeps the Android group chat and viewport on one side of the hinge when the task list no longer fits', () => {
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  screen.os = 'android';
  screen.insets = { top: 24, right: 12, bottom: 20, left: 8 };
  const render = (width: number, regions: WindowGeometry['regions']) => {
    state.width = width;
    screen.regions = regions;
    act(() => root.render(<BotGroupChatRoute />));
    const pane = host.querySelector('[data-group]')!.parentElement!;
    return [Number(pane.dataset.marginLeft), Number(pane.dataset.marginRight)];
  };
  const hinge = (x: number, width: number) => [{ kind: 'division' as const, x, y: 0, width, height: 800 }];
  expect(render(800, hinge(344, 24))).toEqual([368, 12]);
  expect(state.drawer.persistent).toBe(true);
  expect(render(660, hinge(334, 32))).toEqual([0, 314]);
  expect(screen.viewport).toMatchObject({ x: 8, width: 326 });
  expect(state.drawer.persistent).toBe(false);
  expect(render(660, hinge(228, 20))).toEqual([240, 0]);
  expect(screen.viewport).toMatchObject({ x: 248, width: 400 });
  expect(render(660, hinge(228, 0))).toEqual([220, 0]);
  expect(render(660, [{ kind: 'division', x: 0, y: 400, width: 660, height: 20 }])).toEqual([0, 0]);
  expect(render(660, [])).toEqual([0, 0]);
  expect(screen.viewport).toMatchObject({ x: 8, width: 640 });
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});

it('leaves an ordinary Android phone group conversation full width', () => {
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  screen.os = 'android';
  state.width = 390;
  act(() => root.render(<BotGroupChatRoute />));
  const pane = host.querySelector('[data-group]')!.parentElement!;
  expect(pane.dataset.marginLeft).toBe('0');
  expect(pane.dataset.marginRight).toBe('0');
  expect(screen.viewport).toMatchObject({ x: 0, width: 390 });
  expect(state.drawer.persistent).toBe(false);
});
