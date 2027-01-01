vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/session/TaskDrawerPresentation', () => ({ useTaskDrawerPresentation: () => null }));
// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '../platform/windowGeometry';
import { beginPendingOpen, useShownSelection } from '../session/pendingOpen';
import { sessionPaneLayout } from '../session/sessionPaneLayout';
import BotGroupChatRoute from '../../app/companions/groups/[groupId]';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const state = vi.hoisted(() => ({ width: 1000, mounts: 0, unmounts: 0, drawer: null as any, setOptions: vi.fn(), backToTaskList: vi.fn(), nativeBackMatchesHome: true, screenOptions: null as any }));
const route = vi.hoisted(() => ({ sessionEntry: undefined as string | undefined, chatEntry: undefined as string | undefined }));
const geometry = (): WindowGeometry => ({
  width: state.width, height: 800, insets: { top: 0, right: 0, bottom: 0, left: 0 },
  regularWidth: state.width >= 600, regularHeight: true, barEdge: 'none', regions: [], reservedRegionsSupported: false,
});
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    Platform: { OS: 'ios' }, BackHandler: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (v: any) => v },
    useWindowDimensions: () => ({ width: state.width, height: 800 }),
    View: ({ children, style }: any) => {
      const flat = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
      return React.createElement('div', { 'data-margin-left': flat.marginLeft ?? 0, 'data-margin-right': flat.marginRight ?? 0 }, children);
    },
  };
});
vi.mock('react-native-reanimated', () => ({ default: {} }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: any) => children }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => geometry(), PaneViewportProvider: ({ children }: any) => children }));
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 44 }));
vi.mock('@/utils/useTaskListBack', () => ({
  useTaskListBack: () => state.backToTaskList,
  useTaskListNativeBackMatchesHome: (enabled = true) => !enabled || state.nativeBackMatchesHome,
}));
vi.mock('expo-router', () => ({
  Stack: { Screen: ({ options }: any) => { state.screenOptions = options; return null; } },
  useLocalSearchParams: () => ({ groupId: 'g1', deviceId: 'mac', deviceName: 'Mac', sessionEntry: route.sessionEntry }),
  useNavigation: () => ({ setOptions: state.setOptions }),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/session/ResidentHomeList', () => ({ useSessionSidebarWidthPreference: () => ({ width: null, setWidth() {} }), useSessionPaneLayout: () => sessionPaneLayout(geometry()) }));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: any) => children }));
vi.mock('@/session/SessionListDrawer', () => ({ useSessionListDrawerMotion: () => ({}), useSessionListDrawerOpenGesture: () => ({}), SessionListDrawer: (props: any) => { state.drawer = props; return null; } }));
vi.mock('@/session/BotGroupChatScreen', async () => {
  const React = await import('react');
  return { BotGroupChatScreen: ({ sessionEntry }: { sessionEntry?: string }) => {
    route.chatEntry = sessionEntry;
    React.useEffect(() => { state.mounts += 1; return () => { state.unmounts += 1; }; }, []);
    return React.createElement('section', { 'data-group': 'g1' });
  } };
});

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach(root => root.unmount()));
  state.width = 1000; state.mounts = 0; state.unmounts = 0; state.drawer = null;
  state.nativeBackMatchesHome = true; state.screenOptions = null;
  route.sessionEntry = undefined; route.chatEntry = undefined;
  state.setOptions.mockReset(); state.backToTaskList.mockReset();
});

it('keeps native source-link back in docked and single-pane layouts', () => {
  const root = createRoot(document.createElement('div')); roots.push(root);
  route.sessionEntry = 'drillDown';
  state.nativeBackMatchesHome = false;
  const render = () => act(() => root.render(<BotGroupChatRoute />));

  render();
  expect(route.chatEntry).toBe('drillDown');
  expect(state.screenOptions).toEqual({ gestureEnabled: true });
  state.width = 430;
  render();
  expect(state.screenOptions).toEqual({ gestureEnabled: true });
  state.width = 669;
  render();
  expect(state.drawer.resize?.home).toBeUndefined();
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
  expect(state.drawer.resize?.home?.width).toBe(669);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  try {
    act(() => state.drawer.resize.home.open());
    expect(state.setOptions).toHaveBeenCalledExactlyOnceWith({ animation: 'none' });
    act(() => frames.shift()!(0));
    expect(state.backToTaskList).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }

  state.width = 1000; state.nativeBackMatchesHome = false; render();
  expect(Number(pane().getAttribute('data-margin-left'))).toBe(wide.detail.x);
  expect(state.screenOptions).toEqual({ gestureEnabled: false });
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});

it.each([[1000, false], [430, true]])('turns the current task row dark for the next tap only with the list beside the group (width=%s)', (width, staysOn) => {
  state.width = width;
  vi.stubGlobal('requestAnimationFrame', () => 0);
  const root = createRoot(document.createElement('div')); roots.push(root);
  let shown: boolean | undefined;
  const CurrentRow = () => { shown = useShownSelection(true, { kind: 'task', id: 'a', deviceId: 'mac' }, false); return null; };
  act(() => root.render(<><BotGroupChatRoute /><CurrentRow /></>));
  expect(shown).toBe(true);
  let request: ReturnType<typeof beginPendingOpen>;
  act(() => { request = beginPendingOpen({ kind: 'group', id: 'g2', deviceId: 'mac' }); });
  expect(shown).toBe(staysOn);
  act(() => request!.cancel());
  expect(shown).toBe(true);
  vi.unstubAllGlobals();
});
