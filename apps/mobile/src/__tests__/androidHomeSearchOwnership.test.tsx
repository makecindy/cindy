// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { HomeViewSession } from '@/session/homeViewSession';
import { ResidentHomeListProvider, useSessionPaneLayout } from '@/session/ResidentHomeList';
import { SessionListDrawer } from '@/session/SessionListDrawer';
import { SessionFloatingDrawer, SessionTaskDrawerProvider } from '@/session/SessionTaskDrawer';
import { useConversationTaskDrawer } from '@/session/useConversationTaskDrawer';

const fixture = vi.hoisted(() => ({
  geometry: {} as WindowGeometry,
  focused: true,
  focusListeners: new Set<() => void>(),
  measure: false,
  measureAnchors: new Set<() => void>(),
  retained: null as HomeViewSession | null,
  requests: [] as [deviceId: string, query: string][],
}));
vi.mock('expo-router', () => ({ useSegments: () => ['sessions', '[sessionId]'] }));
vi.mock('expo-router/react-navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    fixture.focusListeners.add(listener);
    return () => { fixture.focusListeners.delete(listener); };
  };
  return { useIsFocused: () => useSyncExternalStore(subscribe, () => fixture.focused) };
});
vi.mock('react-native', async () => {
  const React = await import('react');
  type FixtureStyle = { marginTop?: number; marginLeft?: number };
  type FixtureView = { style?: FixtureStyle; children?: React.ReactNode; onLayout?: () => void; testID?: string };
  const View = React.forwardRef(({ style, children, onLayout, testID }: FixtureView, ref) => {
    const anchor = Boolean(onLayout && style?.marginTop !== undefined && style.marginLeft !== undefined);
    React.useImperativeHandle(ref, () => ({
      measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
        if (!anchor) callback(0, 0, fixture.geometry.width, fixture.geometry.height);
        else if (fixture.measure) callback(0, 75, 260, 420);
      },
    }), [anchor]);
    React.useLayoutEffect(() => {
      if (anchor && onLayout) {
        fixture.measureAnchors.add(onLayout);
        return () => { fixture.measureAnchors.delete(onLayout); };
      }
    }, [anchor, onLayout]);
    return <div data-testid={testID}>{children}</div>;
  });
  return {
    Platform: { OS: 'android', isPad: false }, View, Pressable: View,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? children : null,
    AccessibilityInfo: { setAccessibilityFocus() {} }, findNodeHandle: () => null,
    BackHandler: { addEventListener: () => ({ remove() {} }) },
  };
});
vi.mock('react-native-reanimated', async () => {
  const React = await import('react');
  const { View } = await import('react-native');
  return {
    default: { View }, Easing: { bezier: () => () => 0 }, cancelAnimation() {},
    useSharedValue: <T,>(value: T) => React.useRef({ value }).current,
    useDerivedValue: <T,>(read: () => T) => ({ get value() { return read(); } }),
    useAnimatedStyle: () => ({}), runOnJS: (fn: unknown) => fn,
    withSpring: (value: number) => value, withTiming: (value: number) => value,
  };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => fixture.geometry.insets }));
vi.mock('react-i18next', async (load) => {
  const live = await load<typeof import('react-i18next')>();
  const t = (key: string) => key;
  return { ...live, useTranslation: () => ({ t }) };
});
vi.mock('@/platform/gestureHandler', () => {
  const inert = () => {
    const chain: object = new Proxy({}, { get: () => () => chain });
    return chain;
  };
  const Wrapper = ({ children }: { children: React.ReactNode }) => children;
  return { Gesture: { Pan: inert, Tap: inert, Simultaneous: inert, Race: inert, Exclusive: inert },
    GestureDetector: Wrapper, GestureHandlerRootView: Wrapper };
});
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => fixture.geometry }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ AnimationVisibilityProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none' }) }));
vi.mock('@/theme/tokens', () => ({
  mobileDrawerSpring: {}, motionDuration: { enter: 200, exit: 150, fast: 180 },
  motionEasing: { in: [0, 0, 1, 1], out: [0, 0, 1, 1] }, spacing: {}, navigationChrome: {},
}));
vi.mock('@/platform/haptics', () => ({ playHaptic() {} }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog() {} }));
vi.mock('@/session/TaskDrawerPresentation', () => ({ useTaskDrawerPresentation: () => null }));
vi.mock('@/session/SharedTaskList', () => ({ useSharedTaskList: () => null }));
vi.mock('@/session/SessionPaneDivider', () => ({
  PaneEdgeInsetProvider: ({ children }: { children: React.ReactNode }) => children,
  usePaneEdgeInset: () => 0, useSessionPaneDivider: () => ({ rowInset: 0, gesture: {}, edge: null }),
}));
vi.mock('@/session/NativeResidentHistory', () => ({
  NativeHistoryHost: null, NativeHistorySlot: null, NativeTaskDrawerHost: null,
  taskDrawerHandoffAvailable: false,
}));
vi.mock('@/session/HomePresentationFocus', () => ({ HomePresentationFocus: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/session/nativeModalPresentation', () => ({
  getActiveNativeModalCount: () => 0, hasActiveNativeModal: () => false, useHasActiveNativeModal: () => false,
}));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [] },
  RemoteSessionStoreSubscriptionGate: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => 'test-owner' }));
vi.mock('@/device-link/useDeviceLinkActions', () => {
  const invoke = vi.fn();
  return { useDeviceLinkActions: () => ({ invoke }) };
});
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({ unresponsiveDevicesStore: { has: () => false } }));
vi.mock('@/session/conversationSearch', async (load) => {
  const live = await load<typeof import('@/session/conversationSearch')>();
  const searchConversationsAcrossDevices: typeof live.searchConversationsAcrossDevices = async (origins, request) => {
    for (const origin of origins) fixture.requests.push([origin.deviceId, request.query]);
    return { query: request.query, vectorUsed: false, vectorSkipReason: null, poolCapped: false, results: [] };
  };
  return { ...live, searchConversationsAcrossDevices };
});
vi.mock('@/session/HomeSurface', async () => {
  const { useConversationSearch } = await import('@/session/useConversationSearch');
  const { ResidentHomeList, useResidentHomeList } = await import('@/session/ResidentHomeList');
  const { useIsFocused } = await import('expo-router/react-navigation');
  const origins = [{ deviceId: 'mac', deviceName: 'Mac', reachable: true },
    { deviceId: 'other', deviceName: 'Other', reachable: true }];
  return { MobileHome: ({ currentSessionId, searchPaused, width }: {
    currentSessionId: string; searchPaused?: boolean; width?: number;
  }) => {
    const focused = useIsFocused();
    const search = useConversationSearch({
      enabled: true, paused: !focused || Boolean(searchPaused),
      retainedState: fixture.retained ?? undefined, origins,
    });
    const slot = useResidentHomeList(width !== undefined);
    const list = <article data-results={currentSessionId}>{search.status}</article>;
    return <section data-owner={currentSessionId}>
      <header>{search.query}</header>
      {slot.enabled ? <ResidentHomeList focused={focused} top={10} left={0} right={0}>{list}</ResidentHomeList> : list}
    </section>;
  } };
});

const noAction = () => {};
const base = { onClose: noAction, onClosed: noAction, runNavigation: noAction, width: 320 };

function TaskRoute({ uncoveredFloating }: { uncoveredFloating: boolean }) {
  const pane = useSessionPaneLayout();
  const drawer = useConversationTaskDrawer({ enabled: true, persistent: pane.persistent, width: 320 });
  if (uncoveredFloating) return <SessionListDrawer {...base} currentSessionId="floating" open />;
  return <SessionTaskDrawerProvider enabled={false} focused={fixture.focused} windowHeight={fixture.geometry.height}
    topInset={0} floatingWidth={320}
    column={<SessionListDrawer {...base} currentSessionId="column" width={pane.sidebarWidth}
      persistent={pane.persistent} open={pane.persistent} />}>
    <button id="open" onClick={drawer.openSessionListDrawer} />
    {(!pane.persistent || drawer.sessionListDrawerOverlayMounted) ? <SessionFloatingDrawer
      {...base} currentSessionId="floating" overlayMounted={drawer.sessionListDrawerOverlayMounted}
      open={drawer.sessionListDrawerOpen} onClose={drawer.closeSessionListDrawer}
      onClosed={drawer.handleSessionListDrawerClosed} motion={drawer.sessionListDrawerMotion} /> : null}
  </SessionTaskDrawerProvider>;
}

let root: Root;
let host: HTMLDivElement;
function render(height: number, uncoveredFloating = false) {
  fixture.geometry = {
    width: 840, height, insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularWidth: true, regularHeight: height >= 600, barEdge: 'none',
    regions: [], reservedRegionsSupported: false,
  };
  act(() => root.render(<ResidentHomeListProvider><TaskRoute uncoveredFloating={uncoveredFloating} /></ResidentHomeListProvider>));
}
function setFocused(focused: boolean) {
  act(() => {
    fixture.focused = focused;
    fixture.focusListeners.forEach(listener => listener());
  });
}
function publishMeasuredOwner() {
  fixture.measure = true;
  act(() => [...fixture.measureAnchors].forEach(onLayout => onLayout()));
}
function writeQuery(query: string) {
  act(() => fixture.retained!.write('search.query', query));
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const expected = (query: string) => [['mac', query], ['other', query]];
const owner = (name: string) => host.querySelector(`section[data-owner="${name}"]`);
const list = (name: string) => host.querySelector(`article[data-results="${name}"]`);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.stubEnv('EXPO_OS', 'android');
  fixture.focused = true;
  fixture.measure = false;
  fixture.measureAnchors.clear();
  fixture.retained = new HomeViewSession();
  fixture.requests.length = 0;
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('cold Android task entry searches a hydrated query while the column has no published frame, without mounting a closed drawer', async () => {
  writeQuery('cold retained');
  render(530);
  expect(!!owner('column')).toBe(true);
  expect(owner('floating')).toBeNull();
  expect(list('column')).toBeNull();
  await advance(250);
  expect(fixture.requests).toEqual(expected('cold retained'));
  publishMeasuredOwner();
  expect(list('column')?.textContent).toBe('ready');
  await advance(250);
  expect(fixture.requests).toEqual(expected('cold retained'));
});

it('does not pause the only open Android overlay just because a future column fits the viewport', async () => {
  render(530, true);
  expect(list('floating')).toBeNull();
  writeQuery('visible without column');
  await advance(250);
  expect(fixture.requests).toEqual(expected('visible without column'));
  publishMeasuredOwner();
  expect(list('floating')?.textContent).toBe('ready');
});

it('cancels the old pending search when the real Android drawer closes on resize, and searches once in the new column', async () => {
  render(420);
  act(() => host.querySelector<HTMLButtonElement>('#open')!.click());
  expect(!!owner('floating')).toBe(true);
  writeQuery('entered before split');
  await advance(220);
  render(530);
  expect(!!owner('floating')).toBe(true);
  expect(!!owner('column')).toBe(true);
  expect(list('column')).toBeNull();
  await advance(30);
  expect(fixture.requests).toEqual([]);
  await advance(220);
  expect(fixture.requests).toEqual(expected('entered before split'));
  expect(owner('floating')).toBeNull();
  publishMeasuredOwner();
  expect(list('column')?.textContent).toBe('ready');
});

it('does not start a pending Android lookup when focus leaves before debounce, but keeps its query on return', async () => {
  render(530);
  writeQuery('focus handoff');
  await advance(220);
  setFocused(false);
  await advance(300);
  expect(fixture.requests).toEqual([]);
  setFocused(true);
  await advance(250);
  expect(fixture.requests).toEqual(expected('focus handoff'));
  expect(owner('column')?.textContent).toContain('focus handoff');
});
