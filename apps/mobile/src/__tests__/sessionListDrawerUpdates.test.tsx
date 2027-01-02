vi.mock('@/platform/AdaptiveWindowContext', () => ({ PaneViewportProvider: ({ children }: { children: ReactNode }) => children, useAdaptiveWindow: () => ({
  regularWidth: true, regularHeight: true, barEdge: 'none', regions: [], reservedRegionsSupported: false,
  insets: { top: 0, bottom: 0, left: 0, right: 0 }, ...native.window,
}) }));
vi.mock('expo-router', () => ({ useSegments: () => native.segments }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ AnimationVisibilityProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/remoteSessionStore', () => ({ RemoteSessionStoreSubscriptionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/TaskDrawerPresentation', async () => {
  const actual = await vi.importActual<typeof import('@/session/TaskDrawerPresentation')>('@/session/TaskDrawerPresentation');
  return {
    TaskDrawerPresentationProvider: actual.TaskDrawerPresentationProvider,
    useTaskDrawerPresentation: () => (native.presentationEnabled ? actual.useTaskDrawerPresentation() : null),
    TaskDrawerPresentation: (props: Parameters<typeof actual.TaskDrawerPresentation>[0]) =>
      native.presentationEnabled ? actual.TaskDrawerPresentation(props) : null,
  };
});
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/session/SessionOptionsExpoSheet', () => ({ SessionOptionsPresenter: () => null }));
vi.mock('@/session/RenameSessionModal', () => ({ RenameSessionModal: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
// @vitest-environment jsdom
import { act, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rubberBand, SessionListDrawer, useSessionListDrawerMotion, useSessionListDrawerOpenGesture } from '@/session/SessionListDrawer';
import { ConversationTaskDrawerGesture } from '@/session/ConversationTaskDrawerGesture';
import { useConversationTaskDrawer } from '@/session/useConversationTaskDrawer';
import { SessionFloatingDrawer, SessionTaskDrawerProvider } from '@/session/SessionTaskDrawer';
import { useThemedStyles } from '@/theme';
import { motionDuration } from '@/theme/tokens';
import { setMobileDebugSink, type MobileDebugLevel, type MobileDebugScope } from '@/debug/mobileDebugLog';
import type { MobileHomeProps } from '@/session/HomeSurface';
import type { useSessionPaneDivider } from '@/session/SessionPaneDivider';
import { ResidentHomeList, ResidentHomeListProvider, useResidentHomeList } from '@/session/ResidentHomeList';
import { TaskDrawerPresentationProvider } from '@/session/TaskDrawerPresentation';
import { SharedTaskListProvider } from '@/session/SharedTaskList';
import { NewSessionLayout } from '@/session/NewSessionLayout';
import { useHomePopupState } from '@/session/homePopupState';
import { collectGarbage, treesThatReplaceAClosedPage } from './fixtures/collectGarbage';
const native = vi.hoisted(() => ({ popup: null as null | readonly [string | null, (value: string | null) => void], uiQueue: null as null | (() => void)[], segments: ['sessions', '[sessionId]'], platform: 'ios', isPad: false, presentationEnabled: false, window: { width: 669, height: 951 }, home: null as MobileHomeProps | null, widths: [] as number[], mounts: 0, unmounts: 0, instances: 0, modalMounts: 0, modalUnmounts: 0, modalVisible: null as boolean | null, modalOnShow: null as (() => void) | null, modalOnDismiss: null as (() => void) | null, residentAvailable: true, sharedAvailable: true, handoffAvailable: false, dock: null as (() => void) | null, activeEffects: 0, reduceMotion: true,
  attachedGestures: new Set<unknown>(), routeFocused: true, routeListeners: {} as Record<string, Set<() => void>>,
  timings: [] as { to: number; config: { duration: number }; done?: (finished: boolean) => void }[], values: [] as { value: any }[], divider: null as any, pans: {} as Record<string, Record<string, (...args: any[]) => void>>, gesture: {} as Record<string, (event?: any) => void>, cancel: vi.fn(), keptByNative: [] as unknown[], reactions: [] as WeakRef<{ prepare: () => unknown; react: (value: unknown, previous: unknown) => void; previous: unknown }>[] }));
vi.mock('@/session/HomeSurface', async () => {
  const { useCallback, useContext, useEffect, useState, useSyncExternalStore } = await import('react');
  const { NavigationContext } = await import('expo-router/react-navigation');
  return { MobileHome: (props: MobileHomeProps) => {
    const navigation = useContext(NavigationContext);
    const resident = useResidentHomeList(props.width !== undefined);
    const subscribe = useCallback((callback: () => void) => {
      const a = navigation?.addListener('focus', callback);
      const b = navigation?.addListener('blur', callback);
      return () => { a?.(); b?.(); };
    }, [navigation]);
    const focused = useSyncExternalStore(subscribe, () => navigation?.isFocused() ?? false);
    useEffect(() => { if (!focused) return; native.activeEffects++; return () => { native.activeEffects--; }; }, [focused]);
    useState(() => ++native.instances);
    native.home = props; native.widths.push(props.width!);
    native.popup = useHomePopupState<string | null>(null);
    useEffect(() => { native.mounts++; return () => { native.unmounts++; }; }, []);
    const list = <><input data-testid="home.retainedSearch" defaultValue="" />
      <button onClick={() => props.onSelectSession?.({ session: { id: 's9' } } as Parameters<NonNullable<MobileHomeProps['onSelectSession']>>[0])}>Task nine</button></>;
    return resident.enabled ? <ResidentHomeList focused={focused} top={0} left={0} right={0}>{list}</ResidentHomeList> : list;
  } };
});
vi.mock('expo-router/react-navigation', async () => {
  const { createContext } = await import('react');
  return { useIsFocused: () => native.routeFocused, NavigationContext: createContext({ isFocused: () => native.routeFocused,
    addListener: (event: string, listener: () => void) => {
      const set = native.routeListeners[event] ??= new Set();
      set.add(listener); return () => { set.delete(listener); };
    } }), NavigationRouteContext: createContext({ key: 'route-1', name: 'sessions/[sessionId]' }) };
});
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/NativeResidentHistory', async () => {
  const { View } = await import('react-native');
  const Slot = (props: any) => { if (props.onDock) native.dock = props.onDock; return <View testID="native.sharedSlot" {...props} />; };
  return { get taskDrawerHandoffAvailable() { return native.handoffAvailable; }, get NativeHistoryHost() { return native.residentAvailable ? View : null; },
    get NativeTaskDrawerHost() { return native.sharedAvailable ? View : null; },
    get NativeHistorySlot() { return native.residentAvailable ? Slot : null; } };
});
vi.mock('@/session/SessionPaneDivider', async () => {
  const { useRef } = await import('react');
  const { PaneEdgeInsetProvider, usePaneEdgeInset, PANE_DIVIDER_BAND } = await vi.importActual<typeof import('@/session/SessionPaneDivider')>('@/session/SessionPaneDivider');
  return { PaneEdgeInsetProvider, usePaneEdgeInset, PANE_DIVIDER_BAND,
    useSessionPaneDivider: (props: Parameters<typeof useSessionPaneDivider>[0]) => {
      const gesture = useRef({}).current;
      native.divider = props;
      return { gesture, edge: props.enabled ? <div data-testid="session.paneDivider" /> : null, rowInset: props.enabled ? 24 : 0 };
    } };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("react-native", async () => {
  const { createElement, useImperativeHandle, useRef } = await import("react");
  type Props = {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
    accessibilityState?: { selected?: boolean };
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
    ref?: import("react").Ref<HTMLDivElement>;
    onLayout?: () => void;
  };
  const View = ({
    children,
    testID,
    onPress,
    accessibilityState,
    pointerEvents,
    accessibilityElementsHidden,
    importantForAccessibility,
    ref,
    onLayout,
  }: Props) => {
    const element = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => Object.assign(element.current!, {
      measureInWindow: (callback: (x: number, y: number, width: number, height: number) => void) => callback(0, 0, 400, 800),
    }), []);
    useEffect(() => { onLayout?.(); }, [onLayout]);
    return createElement(
      "div",
      {
        "data-testid": testID,
        onClick: onPress,
        "aria-selected": accessibilityState?.selected,
        "data-pointer-events": pointerEvents,
        "data-accessibility-hidden": accessibilityElementsHidden,
        "data-accessibility-importance": importantForAccessibility,
        ref: element,
      },
      children,
    );
  };
  const Modal = ({ children, visible, onShow, onDismiss }: { children: ReactNode; visible: boolean; onShow?: () => void; onDismiss?: () => void }) => {
    native.modalVisible = visible;
    native.modalOnShow = onShow ?? null;
    native.modalOnDismiss = onDismiss ?? null;
    useEffect(() => {
      native.modalMounts++;
      return () => { native.modalUnmounts++; };
    }, []);
    return visible ? <div data-testid="native.modal">{children}</div> : null;
  };
  return {
    View,
    Pressable: View,
    Modal,
    AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
    AppState: {
      get currentState() { return 'active'; },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        return { remove() {} };
      },
    },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    findNodeHandle: () => null,
    StyleSheet: {
      create: (value: unknown) => value,
      hairlineWidth: 1,
      absoluteFill: {},
    },
    Platform: {
      get OS() { return native.platform; },
      get isPad() { return native.isPad; },
      select: (values: Record<string, unknown>) => values[native.platform] ?? values.default,
    },
  };
});
vi.mock("react-native-reanimated", async () => {
  const { useRef } = await import("react");
  const { View } = await import("react-native");
  return {
    default: { View },
    useSharedValue: (value: number) => {
      const ref = useRef({ value });
      if (!native.values.includes(ref.current)) native.values.push(ref.current);
      return ref.current;
    },
    useDerivedValue: (read: () => unknown) => ({ get value() { return read(); } }),
    useAnimatedStyle: () => ({}),
    useAnimatedReaction: (prepare: () => unknown, react: (value: unknown, previous: unknown) => void) => {
      const entry = useRef({ prepare, react, previous: null as unknown }).current;
      entry.prepare = prepare; entry.react = react;
      if (!native.reactions.some(ref => ref.deref() === entry)) native.reactions.push(new WeakRef(entry));
    },
    Easing: { bezier: () => undefined },
    cancelAnimation: native.cancel,
    runOnJS: (fn: unknown) => { native.keptByNative.push(fn); return fn; },
    runOnUI: <Args extends unknown[]>(fn: (...args: Args) => void) => (...args: Args) => {
      if (native.uiQueue) native.uiQueue.push(() => fn(...args));
      else fn(...args);
    },
    withRepeat: (value: number) => value,
    withSpring: (value: number, config: { duration?: number; velocity?: number; overshootClamping?: boolean; stiffness?: number }, done?: (finished: boolean) => void) => { native.timings.push({ to: value, config: { duration: config?.duration ?? 0, ...(config as Record<string, unknown>) }, done }); return value; },
    withTiming: (value: number, config: { duration: number }, done?: (finished: boolean) => void) => { native.timings.push({ to: value, config, done }); return value; },
  };
});
vi.mock("@/platform/gestureHandler", async () => {
  const { useLayoutEffect } = await import('react');
  return {
  GestureDetector: ({ children, gesture }: { children: ReactNode; gesture: unknown }) => {
    useLayoutEffect(() => {
      if (native.attachedGestures.has(gesture)) throw new Error('Gesture attached to two containers');
      native.attachedGestures.add(gesture);
      return () => { native.attachedGestures.delete(gesture); };
    }, [gesture]);
    return children;
  },
  GestureHandlerRootView: ({ children, style }: { children: ReactNode; style: unknown }) => {
    const geometry = Object.assign({}, ...[style].flat());
    return <div data-testid="drawer.window" style={{ width: geometry.width, height: geometry.height }}>{children}</div>;
  },
  Gesture: {
    Pan: () => {
      const handlers: Record<string, any> = {};
      const chain = {
        enabled: () => chain,
        hitSlop: (slop: unknown) => { handlers.hitSlop = slop; return chain; },
        onTouchesDown: (callback: (...args: any[]) => void) => { handlers.touchesDown = callback; return chain; },
        activeOffsetX: (offset: number | number[]) => {
          const kind = Array.isArray(offset) ? 'scrim' : offset < 0 ? 'panel' : 'open';
          if (kind === 'panel') native.gesture = handlers; else native.pans[kind] = handlers;
          return chain;
        },
        failOffsetX: () => chain,
        failOffsetY: () => chain,
        onStart: (callback: (event?: any) => void) => { handlers.start = callback; return chain; },
        onUpdate: (callback: (event: any) => void) => { handlers.update = callback; return chain; },
        onEnd: (callback: (event: any) => void) => { handlers.end = callback; return chain; },
        onFinalize: (callback: () => void) => { handlers.finalize = callback; return chain; },
      };
      return chain;
    },
  },
}; });
vi.mock("lucide-react-native", () => ({
  ChevronDown: () => null, ChevronRight: () => null, Folder: () => null, FolderOpen: () => null, MessagesSquare: () => null,
  House: () => null,
  LoaderCircle: () => null,
  SquarePen: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ left: 0, top: 0, bottom: 0 }),
}));
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).View,
}));
vi.mock("@/theme", () => ({
  useThemedStyles: vi.fn(() => ({})),
  useTheme: () => ({ colors: {} }),
}));
vi.mock("@/hooks/useReduceMotion", () => ({
  useReduceMotionEnabled: () => native.reduceMotion,
}));

describe('shared Home drawer host', () => {
  let root: Root;
  let container: HTMLDivElement;
  const props = { currentSessionId: 's1', onClose: vi.fn(), onClosed: vi.fn(),
    onSelectSession: vi.fn(), runNavigation: vi.fn((action: () => void) => action()), open: true, width: 320 };
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    native.segments = ['sessions', '[sessionId]'];
    native.platform = 'ios'; native.isPad = false; native.presentationEnabled = false; native.window = { width: 669, height: 951 };
    native.home = null; native.widths = []; native.mounts = 0; native.unmounts = 0; native.instances = 0; native.modalMounts = 0; native.modalUnmounts = 0; native.modalVisible = null; native.modalOnShow = null; native.modalOnDismiss = null; native.residentAvailable = true; native.sharedAvailable = true; native.handoffAvailable = false; native.dock = null; native.activeEffects = 0;
    native.attachedGestures = new Set(); native.routeFocused = true; native.routeListeners = {};
    native.uiQueue = null; native.reactions = []; native.values = []; native.gesture = {}; native.divider = null; native.pans = {};
    native.reduceMotion = true; native.timings = [];
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => setTimeout(callback, 0));
    vi.stubGlobal('cancelIdleCallback', (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  it.each([
    { platform: 'ios', retainedHeight: undefined, nativeHost: true, presentation: false, destination: 'panel' },
    { platform: 'ios', retainedHeight: undefined, nativeHost: true, presentation: true, destination: 'panel' },
    { platform: 'ios', retainedHeight: 800, nativeHost: false, presentation: false, destination: 'panel' },
    { platform: 'ios', retainedHeight: 800, nativeHost: true, presentation: false, destination: 'retainedHost' },
    { platform: 'android', retainedHeight: undefined, nativeHost: false, presentation: false, destination: 'root' },
  ])('keeps selectable tasks and search in $destination on $platform (height=$retainedHeight, native=$nativeHost, presentation=$presentation)', async ({ platform, retainedHeight, nativeHost, presentation, destination }) => {
    native.platform = platform; native.presentationEnabled = presentation; native.window = { width: 1194, height: 834 };
    native.residentAvailable = nativeHost; native.sharedAvailable = nativeHost;
    const render = (currentSessionId: string) => {
      const drawer = <SessionListDrawer {...props} currentSessionId={currentSessionId} persistent width={400} retainedHeight={retainedHeight} />;
      return root.render(<ResidentHomeListProvider>
        {presentation ? <TaskDrawerPresentationProvider>{drawer}</TaskDrawerPresentationProvider> : drawer}
      </ResidentHomeListProvider>);
    };
    await act(async () => render('s1'));
    const panel = container.querySelector('[data-testid="sessionDrawer.panel"]')!;
    const retained = container.querySelector('[data-testid="sessionDrawer.retainedHost"]');
    const search = container.querySelector<HTMLInputElement>('[data-testid="home.retainedSearch"]')!;
    expect(search).not.toBeNull();
    expect(panel.contains(search)).toBe(destination === 'panel');
    expect(retained?.contains(search) ?? false).toBe(destination === 'retainedHost');
    search.value = 'kept filter';
    await act(async () => (container.querySelector('button') as HTMLButtonElement).click());
    expect(props.onSelectSession).toHaveBeenCalledWith({ session: { id: 's9' } });
    await act(async () => render('s2'));
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(search);
    expect(search.value).toBe('kept filter');
  });
  it.each([
    { platform: 'ios', isPad: true, persistent: true, expected: true },
    { platform: 'ios', isPad: true, persistent: false, expected: false },
    { platform: 'ios', isPad: false, persistent: false, expected: false },
    { platform: 'ios', isPad: false, persistent: true, expected: false },
    { platform: 'android', isPad: false, persistent: true, expected: false },
  ])('enables sidebar highlights only on iPad split view ($platform, pad=$isPad, persistent=$persistent)', async ({ platform, isPad, persistent, expected }) => {
    native.platform = platform; native.isPad = isPad;
    await act(async () => root.render(<SessionListDrawer {...props} persistent={persistent} currentDeviceId="mac" currentBotId="bot" />));
    expect(native.home?.highlightSidebarSelection).toBe(expected);
    await act(async () => root.render(<SessionListDrawer {...props} persistent={!persistent} currentDeviceId="mac" currentBotId="bot" />));
    expect(native.home?.highlightSidebarSelection).toBe(platform === 'ios' && isPad && !persistent);
  });
  it.each(['show', 'timeout', 'cancel'])('resumes shared list work only after iOS presents the drawer (%s)', async phase => {
    native.presentationEnabled = true;
    const render = (open: boolean) => root.render(<ResidentHomeListProvider>
      <SharedTaskListProvider>
        <SessionListDrawer {...props} open={open} aboveSystemBar retainedHeight={900} />
      </SharedTaskListProvider>
    </ResidentHomeListProvider>);
    await act(async () => render(false));
    await act(async () => vi.advanceTimersByTime(0));
    expect(native.mounts).toBe(1);
    await act(async () => render(true));
    expect(native.modalVisible).toBe(true);
    expect(native.activeEffects).toBe(0);
    const content = () => container.querySelector('[data-testid="sessionDrawer.retainedSlot"]')?.parentElement;
    expect(content()?.getAttribute('data-pointer-events')).toBe('none');
    expect(content()?.getAttribute('data-accessibility-hidden')).toBe('true');
    if (phase === 'cancel') await act(async () => render(false));
    if (phase === 'timeout') await act(async () => vi.advanceTimersByTime(601));
    else await act(async () => native.modalOnShow?.());
    expect(native.activeEffects).toBe(phase === 'cancel' ? 0 : 1);
    if (phase === 'cancel') expect(content()).toBeFalsy();
    else {
      expect(content()?.getAttribute('data-pointer-events')).toBe('auto');
      expect(content()?.getAttribute('data-accessibility-hidden')).toBe('false');
      expect(content()?.getAttribute('data-accessibility-importance')).toBe('auto');
    }
    expect(native.mounts).toBe(1);
  });
  it.each([
    { platform: 'ios', shared: true },
    { platform: 'ios', shared: false },
    { platform: 'android', shared: false },
  ])('closes popups with the floating drawer and ignores late opens on $platform (shared=$shared)', async ({ platform, shared }) => {
    native.platform = platform;
    native.residentAvailable = native.sharedAvailable = platform === 'ios';
    native.presentationEnabled = shared;
    const render = (open: boolean) => {
      const drawer = <SessionListDrawer {...props} open={open} aboveSystemBar={platform === 'ios'} retainedHeight={900} />;
      return root.render(<ResidentHomeListProvider>
        {shared ? <SharedTaskListProvider>{drawer}</SharedTaskListProvider> : drawer}
      </ResidentHomeListProvider>);
    };
    const show = async () => {
      await act(async () => render(true));
      await act(async () => native.modalOnShow?.());
    };
    await show();
    await act(async () => native.popup![1]('rename'));
    expect(native.popup![0]).toBe('rename');
    await act(async () => { render(false); });
    if (platform === 'ios') {
      expect(native.popup![0]).toBeNull();
      await act(async () => native.popup![1]('late rename'));
      expect(native.popup![0]).toBeNull();
      await act(async () => native.modalOnDismiss?.());
    }
    await show();
    expect(native.popup![0]).toBeNull();
    await act(async () => native.popup![1]('next rename'));
    expect(native.popup![0]).toBe('next rename');
  });
  it.each([false, true])('keeps popups usable while the iOS drawer is presenting and after a reopen (shared=%s)', async shared => {
    native.residentAvailable = native.sharedAvailable = true;
    native.presentationEnabled = shared;
    const render = (open: boolean) => {
      const drawer = <SessionListDrawer {...props} open={open} aboveSystemBar retainedHeight={900} />;
      return root.render(<ResidentHomeListProvider>
        {shared ? <SharedTaskListProvider>{drawer}</SharedTaskListProvider> : drawer}
      </ResidentHomeListProvider>);
    };
    await act(async () => render(true));
    if (!shared) {
      await act(async () => native.popup![1]('early'));
      expect(native.popup![0]).toBe('early');
    }
    await act(async () => native.modalOnShow?.());
    await act(async () => native.popup![1]('shown'));
    expect(native.popup![0]).toBe('shown');
    await act(async () => render(false));
    await act(async () => native.modalOnDismiss?.());
    expect(native.popup![0]).toBeNull();
    await act(async () => render(true));
    if (!shared) {
      await act(async () => native.popup![1]('early again'));
      expect(native.popup![0]).toBe('early again');
    } else {
      await act(async () => native.popup![1]('too early'));
      expect(native.popup![0]).toBeNull();
    }
    await act(async () => native.modalOnShow?.());
    await act(async () => native.popup![1]('shown again'));
    expect(native.popup![0]).toBe('shown again');
  });
  it.each([false, true])('drops a late popup after a first open is cancelled before it finishes presenting (shared=%s)', async shared => {
    native.residentAvailable = native.sharedAvailable = true;
    native.presentationEnabled = shared;
    const render = (open: boolean) => {
      const drawer = <SessionListDrawer {...props} open={open} aboveSystemBar retainedHeight={900} />;
      return root.render(<ResidentHomeListProvider>
        {shared ? <SharedTaskListProvider>{drawer}</SharedTaskListProvider> : drawer}
      </ResidentHomeListProvider>);
    };
    await act(async () => render(true));
    await act(async () => render(false));
    await act(async () => native.modalOnDismiss?.());
    await act(async () => native.popup![1]('late'));
    expect(native.popup![0]).toBeNull();
  });
  it('drops a popup requested in the same frame that closes the drawer', async () => {
    native.reduceMotion = false;
    const render = (open: boolean) => root.render(<ResidentHomeListProvider>
      <SessionListDrawer {...props} open={open} aboveSystemBar retainedHeight={900} />
    </ResidentHomeListProvider>);
    await act(async () => render(true));
    await act(async () => native.modalOnShow?.());
    await act(async () => { native.popup![1]('rename'); render(false); });
    expect(container.querySelector('[data-testid="native.modal"]')).not.toBeNull();
    expect(native.popup![0]).toBeNull();
  });
  it('keeps a sidebar popup across rotation until the floating drawer is used', async () => {
    const render = (persistent: boolean, open = persistent) => root.render(<ResidentHomeListProvider>
      <SessionListDrawer {...props} persistent={persistent} open={open} aboveSystemBar={!persistent} retainedHeight={900} />
    </ResidentHomeListProvider>);
    await act(async () => render(true));
    await act(async () => native.popup![1]('draft'));
    await act(async () => render(false));
    expect(native.popup![0]).toBe('draft');
    await act(async () => render(true));
    expect(native.popup![0]).toBe('draft');
    await act(async () => render(false));
    await act(async () => render(false, true));
    await act(async () => native.modalOnShow?.());
    expect(native.popup![0]).toBe('draft');
    await act(async () => render(true));
    await act(async () => native.modalOnDismiss?.());
    expect(native.popup![0]).toBe('draft');
    await act(async () => render(false, true));
    await act(async () => native.modalOnShow?.());
    await act(async () => render(false));
    expect(native.popup![0]).toBeNull();
  });
  it('keeps the same native sidebar and its search when opening a task from the new task pane', async () => {
    native.window = { width: 951, height: 669 };
    native.presentationEnabled = true;
    const creatingRef = { current: false };
    const show = async (isNew: boolean) => {
      native.segments = ['sessions', isNew ? 'new' : '[sessionId]'];
      await act(async () => root.render(<ResidentHomeListProvider>
        <SharedTaskListProvider>
          {isNew
            ? <NewSessionLayout creatingRef={creatingRef}><textarea /></NewSessionLayout>
            : <SessionListDrawer {...props} yieldsToBody persistent width={400} retainedHeight={669} />}
        </SharedTaskListProvider>
      </ResidentHomeListProvider>));
    };
    await show(true);
    const navigate = vi.fn();
    creatingRef.current = true;
    native.home?.runNavigation?.(navigate);
    expect(navigate).not.toHaveBeenCalled();
    creatingRef.current = false;
    native.home?.runNavigation?.(navigate);
    expect(navigate).toHaveBeenCalledOnce();
    const input = container.querySelector<HTMLInputElement>('[data-testid="home.retainedSearch"]')!;
    const slot = container.querySelector('[data-testid="native.sharedSlot"]');
    expect(input).not.toBeNull();
    expect(slot).not.toBeNull();
    input.value = 'kept search';
    for (const isNew of [false, true, false]) {
      await show(isNew);
      expect(native.home?.currentSessionId).toBe(isNew ? '' : 's1');
      expect(native.home?.yieldsToBody).toBe(isNew ? undefined : true);
      expect(container.querySelector('[data-testid="native.sharedSlot"]')).toBe(slot);
      expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(input);
      expect(input.value).toBe('kept search');
      expect(native.mounts).toBe(1);
      expect(native.unmounts).toBe(0);
    }
  });
  it('keeps the local new task sidebar without native sharing and hides it on a narrow screen', async () => {
    native.segments = ['sessions', 'new'];
    native.sharedAvailable = false;
    native.presentationEnabled = true;
    const show = async (width: number) => {
      native.window = { width, height: 669 };
      await act(async () => root.render(<ResidentHomeListProvider>
        <SharedTaskListProvider>
          <NewSessionLayout creatingRef={{ current: false }}><textarea /></NewSessionLayout>
        </SharedTaskListProvider>
      </ResidentHomeListProvider>));
    };
    await show(951);
    expect(container.querySelector('[data-testid="sessionDrawer.panel"] input')).not.toBeNull();
    expect(container.querySelector('[data-testid="native.sharedSlot"]')).toBeNull();
    await show(466);
    expect(container.querySelector('[data-testid="sessionDrawer.panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="native.sharedSlot"]')).toBeNull();
  });
  it('sizes the first floating frame from the live window, including reopen after rotation', async () => {
    const render = (open: boolean) => root.render(<SessionListDrawer {...props} aboveSystemBar open={open} />);
    await act(async () => render(true));
    const window = () => container.querySelector<HTMLElement>('[data-testid="drawer.window"]')!;
    expect([window().style.width, window().style.height]).toEqual(['669px', '951px']);
    await act(async () => render(false));
    native.window = { width: 951, height: 669 };
    await act(async () => render(true));
    expect([window().style.width, window().style.height]).toEqual(['951px', '669px']);
  });
  it('does not rerender Home for unchanged drawer controls but applies changed width', async () => {
    const render = (width = 320) => root.render(<SessionListDrawer {...props} width={width} />);
    await act(async () => render());
    const renders = native.widths.length;
    await act(async () => render());
    expect(native.widths).toHaveLength(renders);
    await act(async () => render(400));
    expect(native.home?.width).toBe(400);
  });
  it('keeps the departing column mounted on blur and pauses its work', async () => {
    const render = (focused: boolean) => root.render(
      <SessionTaskDrawerProvider enabled focused={focused} windowHeight={900} topInset={0} floatingWidth={400}
        column={<SessionListDrawer {...props} persistent open width={400} />}>
        {null}
      </SessionTaskDrawerProvider>,
    );
    await act(async () => render(true));
    const home = container.querySelector('[data-testid="home.retainedSearch"]');
    await act(async () => {
      native.routeFocused = false;
      for (const listener of native.routeListeners.blur ?? []) listener();
      render(false);
    });
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(home);
    expect(native.instances).toBe(1);
    expect(native.unmounts).toBe(0);
    expect(native.activeEffects).toBe(0);
  });
  it('keeps separate presentations on binaries without cross-controller docking', async () => {
    native.sharedAvailable = false;
    const render = (persistent: boolean) => root.render(
      <SessionTaskDrawerProvider enabled focused windowHeight={900} topInset={0} floatingWidth={400}
        column={<SessionListDrawer {...props} persistent={persistent} open={persistent} width={300} />}>
        {!persistent ? <SessionFloatingDrawer {...props} aboveSystemBar retainedHeight={900}
          width={400} open overlayMounted /> : null}
      </SessionTaskDrawerProvider>,
    );
    await act(async () => render(false));
    const floating = container.querySelector('[data-testid="home.retainedSearch"]');
    await act(async () => render(true));
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).not.toBe(floating);
    expect(native.instances).toBe(2);
    expect(native.unmounts).toBe(1);
  });
  it('uses one Home across task changes and column/floating ownership handoffs', async () => {
    const columnSelect = vi.fn();
    const floatingSelect = vi.fn();
    const render = (persistent: boolean, open = false, overlayMounted = open, session = 's1') => root.render(
      <SessionTaskDrawerProvider enabled focused windowHeight={persistent ? 600 : 900} topInset={0} floatingWidth={400}
        column={<SessionListDrawer {...props} currentSessionId={session} persistent={persistent} open={persistent}
          width={persistent ? 300 : 0} onSelectSession={columnSelect} />}>
        {!persistent || overlayMounted ? <SessionFloatingDrawer key={session} {...props} currentSessionId={session}
          aboveSystemBar width={400} open={open} overlayMounted={overlayMounted} onSelectSession={floatingSelect} /> : null}
      </SessionTaskDrawerProvider>,
    );
    await act(async () => render(true));
    const search = container.querySelector<HTMLInputElement>('[data-testid="home.retainedSearch"]')!;
    search.value = 'kept filter';
    const item = { session: { id: 's9' } } as Parameters<NonNullable<MobileHomeProps['onSelectSession']>>[0];
    const selectedBy = (owner: typeof columnSelect) => {
      columnSelect.mockClear(); floatingSelect.mockClear();
      native.home!.onSelectSession!(item);
      return owner.mock.calls.length === 1 && columnSelect.mock.calls.length + floatingSelect.mock.calls.length === 1;
    };
    expect(selectedBy(columnSelect)).toBe(true);
    await act(async () => render(false));
    expect(native.activeEffects).toBe(0);
    await act(async () => render(false, true));
    expect(selectedBy(floatingSelect)).toBe(true);
    props.onClosed.mockClear();
    await act(async () => render(true, false, true));
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(native.home?.newSessionInHeader).toBe(false);
    await act(async () => render(true));
    expect(selectedBy(columnSelect)).toBe(true);
    await act(async () => render(false, true, true, 's2'));
    expect(native.home?.currentSessionId).toBe('s2');
    expect(selectedBy(floatingSelect)).toBe(true);
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(search);
    expect(search.value).toBe('kept filter');
    expect(native.instances).toBe(1);
    expect(native.unmounts).toBe(0);
    expect(container.querySelectorAll('[data-testid="sessionDrawer.retainedHost"]')).toHaveLength(1);
  });
  it.each([false, true])('renders the retained list once on focus without extra renders for its swipe area (resizable=%s)', async resizable => {
    const resize = resizable ? { bounds: { min: 300, max: 648 }, onResize: vi.fn() } : undefined;
    const owners = [{ select: vi.fn(), run: vi.fn() }, { select: vi.fn(), run: vi.fn() }];
    const render = (open: boolean, owner = 0) => root.render(
      <SessionTaskDrawerProvider enabled focused windowHeight={900} topInset={0} floatingWidth={400}
        column={<SessionListDrawer {...props} persistent={false} open={false} width={0} />}>
        <SessionFloatingDrawer {...props} aboveSystemBar width={400} retainedHeight={900} open={open} overlayMounted={open} resize={resize}
          onSelectSession={owners[owner]!.select} runNavigation={owners[owner]!.run} />
      </SessionTaskDrawerProvider>,
    );
    await act(async () => render(false));
    await act(async () => { vi.runAllTimers(); });
    const prepared = native.widths.length;
    expect(prepared).toBeGreaterThan(0);
    await act(async () => render(false));
    expect(native.widths.length).toBe(prepared);
    await act(async () => render(true, 1));
    expect(native.widths.length).toBe(prepared + 1);
    const item = { session: { id: 's9' } } as Parameters<NonNullable<MobileHomeProps['onSelectSession']>>[0], action = () => undefined;
    native.home!.onSelectSession!(item); native.home!.runNavigation!(action);
    expect(owners[1]!.select).toHaveBeenCalledWith(item); expect(owners[1]!.run).toHaveBeenCalledWith(action);
    expect(owners[0]!.select).not.toHaveBeenCalled(); expect(owners[0]!.run).not.toHaveBeenCalled();
    expect(native.instances).toBe(1);
  });
  it.each([true, false])('docks immediately with open=%s, without an exit animation or focus gap', async openAtRotation => {
    native.reduceMotion = false;
    let motion!: ReturnType<typeof useSessionListDrawerMotion>;
    function Scene({ persistent, open }: { persistent: boolean; open: boolean }) {
      motion = useSessionListDrawerMotion(1);
      return (
        <SessionTaskDrawerProvider enabled focused windowHeight={900} topInset={0} floatingWidth={400}
          column={<SessionListDrawer {...props} persistent={persistent} open={persistent} width={300} />}>
          <SessionFloatingDrawer {...props} aboveSystemBar width={400} open={open} overlayMounted motion={motion} />
        </SessionTaskDrawerProvider>
      );
    }
    const render = (persistent: boolean, open = true) => root.render(<Scene persistent={persistent} open={open} />);
    await act(async () => render(false));
    motion.dragX.value = -20;
    motion.tracking.value = true;
    motion.settling.value = true;
    const list = container.querySelector('[data-testid="home.retainedSearch"]');
    native.timings = [];
    await act(async () => render(true, openAtRotation));
    expect(container.querySelector('[data-testid="sessionDrawer.scrim"]')).toBeNull();
    expect(native.home?.width).toBe(300);
    expect(native.activeEffects).toBe(1);
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(motion.progress.value).toBe(0);
    expect(motion.tracking.value).toBe(false);
    expect(motion.settling.value).toBe(false);
    await act(async () => render(true, false));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit + motionDuration.enter));
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(native.timings.filter(timing => timing.to === 0)).toHaveLength(0);
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(list);
    expect(native.instances).toBe(1);
    expect(native.unmounts).toBe(0);
    await act(async () => render(false, false));
    await act(async () => render(false));
    await act(async () => render(true));
    expect(props.onClosed).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(list);
  });
  it.each([true, false])('keeps the original Modal until native docking, including an interrupted close (open=%s)', async openAtRotation => {
    native.handoffAvailable = true;
    const render = (persistent: boolean, open = true) => root.render(
      <SessionTaskDrawerProvider enabled focused windowHeight={900} topInset={0} floatingWidth={400}
        column={<SessionListDrawer {...props} persistent={persistent} open={persistent} width={300} />}>
        <SessionFloatingDrawer {...props} aboveSystemBar width={400} open={open} overlayMounted />
      </SessionTaskDrawerProvider>,
    );
    await act(async () => render(false));
    const modal = container.querySelector('[data-testid="native.modal"]');
    const slot = modal?.querySelector('[data-testid="sessionDrawer.retainedSlot"]');
    const list = container.querySelector('[data-testid="home.retainedSearch"]');
    await act(async () => render(true, openAtRotation));
    expect(container.querySelector('[data-testid="native.modal"]')).toBe(modal);
    expect(modal?.querySelector('[data-testid="sessionDrawer.retainedSlot"]')).toBe(slot);
    expect(container.querySelectorAll('[data-testid="sessionDrawer.retainedSlot"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="sessionDrawer.scrim"]')).toBeNull();
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => native.dock!());
    expect(container.querySelector('[data-testid="native.modal"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    await act(async () => native.dock!());
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="home.retainedSearch"]')).toBe(list);
    expect(native.instances).toBe(1);
    expect(native.unmounts).toBe(0);
    expect(native.activeEffects).toBe(1);
  });
  it('ignores a late column acknowledgment after rotating back or beginning a newer handoff', async () => {
    native.handoffAvailable = true;
    const render = (persistent: boolean) => root.render(<SessionListDrawer {...props}
      persistent={persistent} aboveSystemBar={!persistent} retainedHeight={900} />);
    await act(async () => render(false));
    await act(async () => native.modalOnShow?.());
    await act(async () => render(true));
    const dock = native.dock!;
    await act(async () => render(false));
    await act(async () => dock());
    expect(container.querySelector('[data-testid="native.modal"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="sessionDrawer.retainedSlot"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="sessionDrawer.scrim"]')).not.toBeNull();
    expect(native.instances).toBe(1);
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => render(true));
    await act(async () => dock());
    expect(container.querySelector('[data-testid="native.modal"]')).not.toBeNull();
    await act(async () => native.dock!());
    expect(container.querySelector('[data-testid="native.modal"]')).toBeNull();
  });
  it('keeps the same Home instance when its native slot moves between Modal and column', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} aboveSystemBar retainedHeight={900} />));
    const instances = native.instances;
    for (const persistent of [true, false, true, false]) {
      await act(async () => root.render(<SessionListDrawer {...props} persistent={persistent}
        aboveSystemBar={!persistent} retainedHeight={persistent ? 600 : 900} width={persistent ? 300 : 400} />));
      expect(native.instances).toBe(instances);
      expect(native.unmounts).toBe(0);
      expect(native.home?.width).toBe(persistent ? 300 : 400);
      expect(container.querySelectorAll('[data-testid="sessionDrawer.retainedHost"]')).toHaveLength(1);
    }
  });
  it('prepares one native Home with background work paused and reuses it after closing', async () => {
    const render = (open: boolean, currentSessionId = 's1') => root.render(
      <SessionListDrawer {...props} open={open} currentSessionId={currentSessionId} aboveSystemBar retainedHeight={900} />,
    );
    await act(async () => render(false));
    expect(native.instances).toBe(0);
    await act(async () => vi.advanceTimersByTime(0));
    expect(native.instances).toBe(1);
    expect(native.mounts).toBe(1);
    expect(native.activeEffects).toBe(0);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    vi.mocked(useThemedStyles).mockClear();
    await act(async () => render(true));
    expect(useThemedStyles).toHaveBeenCalledTimes(2);
    expect(native.instances).toBe(1);
    expect(native.mounts).toBe(1);
    expect(container.querySelector('[data-testid="sessionDrawer.retainedSlot"]')).not.toBeNull();
    await act(async () => render(false));
    expect(native.unmounts).toBe(0);
    expect(native.activeEffects).toBe(0);
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    await act(async () => render(true, 's2'));
    expect(native.instances).toBe(1);
    expect(native.home?.currentSessionId).toBe('s2');
    expect(native.mounts - native.unmounts).toBe(1);
    expect(native.activeEffects).toBe(1);
  });
  it('releases the prepared Home when inner-screen eligibility ends', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} aboveSystemBar retainedHeight={900} />));
    await act(async () => root.render(<SessionListDrawer {...props} open={false} aboveSystemBar retainedHeight={900} />));
    expect(native.instances).toBe(1);
    await act(async () => root.render(<SessionListDrawer {...props} open={false} aboveSystemBar />));
    expect(container.querySelector('[data-testid="sessionDrawer.retainedHost"]')).toBeNull();
    await act(async () => root.render(<SessionListDrawer {...props} aboveSystemBar retainedHeight={900} />));
    expect(native.instances).toBe(2);
  });
  it('pauses retained Home on route blur and ignores task focus while the drawer is closed', async () => {
    const focus = async (focused: boolean) => act(async () => {
      native.routeFocused = focused;
      for (const listener of [...(native.routeListeners[focused ? 'focus' : 'blur'] ?? [])]) listener();
    });
    await act(async () => root.render(<SessionListDrawer {...props} aboveSystemBar retainedHeight={900} />));
    expect(native.activeEffects).toBe(1);
    await focus(false);
    expect(native.activeEffects).toBe(0);
    await focus(true);
    expect(native.activeEffects).toBe(1);
    await act(async () => root.render(<SessionListDrawer {...props} open={false} aboveSystemBar retainedHeight={900} />));
    await focus(false);
    await focus(true);
    expect(native.activeEffects).toBe(0);
    expect(native.instances).toBe(1);
  });
  it('keeps on-demand mounting on older binaries without a native host', async () => {
    native.residentAvailable = false;
    await act(async () => root.render(<SessionListDrawer {...props} open={false} aboveSystemBar retainedHeight={900} />));
    expect(native.instances).toBe(0);
    await act(async () => root.render(<SessionListDrawer {...props} aboveSystemBar retainedHeight={900} />));
    expect(native.instances).toBe(1);
  });
  it.each([false, true])('mounts the drawer in the opening commit (above system bar: %s)', async (aboveSystemBar) => {
    const firstCommit: boolean[] = [];
    function Probe({ open }: { open: boolean }) {
      useLayoutEffect(() => { if (open) firstCommit.push(!!container.querySelector('[data-testid="sessionDrawer.panel"]')); }, [open]);
      return <SessionListDrawer {...props} open={open} aboveSystemBar={aboveSystemBar} />;
    }
    await act(async () => root.render(<Probe open={false} />));
    await act(async () => root.render(<Probe open />));
    expect(firstCommit).toEqual([true]);
    expect(native.mounts).toBe(1);
  });
  it('pops a linked task only on a committed swipe without moving the drawer', async () => {
    const onSwipeBack = vi.fn(), onOpen = vi.fn();
    function Probe() {
      useSessionListDrawerOpenGesture({ motion: useSessionListDrawerMotion(), enabled: true, overlayMounted: false,
        width: 320, onSwipeBack, onOpen, onCancel: vi.fn(), onSettle: vi.fn() });
      return null;
    }
    await act(async () => root.render(<Probe />));
    const swipe = native.pans.open!;
    swipe.start?.({ translationX: 20 });
    swipe.end!({ translationX: 30, velocityX: 0 }, true);
    swipe.end!({ translationX: 220, velocityX: 0 }, false);
    expect(onSwipeBack).not.toHaveBeenCalled();
    swipe.end!({ translationX: 220, velocityX: 0 }, true);
    expect(onSwipeBack).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
  });
  it.each([true, false])('discards an uncommitted pull before the next short swipe (released=%s)', async released => {
    let drawer!: ReturnType<typeof useConversationTaskDrawer>;
    function Probe() {
      drawer = useConversationTaskDrawer({ enabled: true, persistent: false, width: 320 });
      return <ConversationTaskDrawerGesture options={drawer.drawerGestureOptions}><div /></ConversationTaskDrawerGesture>;
    }
    await act(async () => root.render(<Probe />));
    for (const translationX of [80, 40]) {
      const event = { translationX, velocityX: 0 };
      const pull = native.pans.open!;
      act(() => {
        pull.start!(event);
        pull.end!(event, released);
        pull.finalize!(event, released);
      });
      expect(drawer.sessionListDrawerOverlayMounted).toBe(false);
      expect(drawer.sessionListDrawerMotion.progress.value).toBe(0);
    }
    act(() => drawer.openSessionListDrawer());
    expect(drawer.sessionListDrawerOpen).toBe(true);
  });
  it('samples the live finger position on the UI thread even if a pull overtakes a button open', async () => {
    native.reduceMotion = false;
    const queue: (() => void)[] = [];
    native.uiQueue = queue;
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe({ open }: { open: boolean }) {
      motion = useSessionListDrawerMotion();
      return <SessionListDrawer {...props} open={open} motion={motion} aboveSystemBar />;
    }
    await act(async () => root.render(<Probe open={false} />));
    const reads = vi.fn();
    for (const field of Object.values(motion!)) {
      let current: number | boolean = field.value;
      Object.defineProperty(field, 'value', {
        get() { reads(); return current; },
        set(value) { current = value; },
      });
    }
    await act(async () => root.render(<Probe open />));
    expect(native.modalVisible).toBe(true);
    expect(queue).toHaveLength(0);
    await act(async () => native.modalOnShow?.());
    expect(reads).not.toHaveBeenCalled();
    expect(queue).toHaveLength(1);
    motion!.tracking.value = true;
    motion!.progress.value = 0.42;
    await act(async () => queue.shift()!());
    expect(motion!.progress.value).toBe(0.42);
    expect(native.timings).toHaveLength(0);
  });
  describe('opening the floating drawer from the button', () => {
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    const openings = () => native.timings.filter(timing => timing.to === 1);
    function Scene({ open }: { open: boolean }) {
      motion = useSessionListDrawerMotion();
      return (
        <SharedTaskListProvider>
          <SessionListDrawer {...props} open={open} motion={motion} aboveSystemBar retainedHeight={900} />
        </SharedTaskListProvider>
      );
    }
    const render = (open: boolean) => act(async () => root.render(<Scene open={open} />));
    const interactive = () => container.querySelector('[data-testid="sessionDrawer.panel"] > div')?.getAttribute('data-pointer-events');
    beforeEach(async () => {
      native.reduceMotion = false;
      await render(false);
      await act(async () => vi.advanceTimersByTime(0));
    });
    it('starts the slide once the Modal is on screen, so no frame plays behind it', async () => {
      await render(true);
      expect(native.modalVisible).toBe(true);
      expect(openings()).toHaveLength(0);
      expect(motion.progress.value).toBe(0);
      await act(async () => native.modalOnShow?.());
      expect(openings()).toHaveLength(1);
    });
    it('accepts touches during the slide and resumes list work only after it finishes', async () => {
      await render(true);
      await act(async () => native.modalOnShow?.());
      expect(interactive()).toBe('auto');
      expect(native.activeEffects).toBe(0);
      await act(async () => openings()[0]!.done!(true));
      expect(native.activeEffects).toBe(1);
      expect(native.instances).toBe(1);
    });
    it('resumes list work when a drag interrupts the slide', async () => {
      await render(true);
      await act(async () => native.modalOnShow?.());
      await act(async () => openings()[0]!.done!(false));
      expect(native.activeEffects).toBe(1);
    });
    it('still slides in and resumes list work when native callbacks never arrive', async () => {
      await render(true);
      await act(async () => vi.advanceTimersByTime(600));
      expect(openings()).toHaveLength(1);
      expect(native.activeEffects).toBe(0);
      await act(async () => vi.advanceTimersByTime(1000));
      expect(native.activeEffects).toBe(1);
    });
    it('ignores the finished slide of an earlier opening', async () => {
      await render(true);
      await act(async () => native.modalOnShow?.());
      const earlier = openings()[0]!;
      await render(false);
      await act(async () => vi.advanceTimersByTime(motionDuration.exit));
      await act(async () => native.modalOnDismiss?.());
      motion.progress.value = 0;
      await render(true);
      await act(async () => native.modalOnShow?.());
      expect(openings()).toHaveLength(2);
      await act(async () => earlier.done!(true));
      expect(native.activeEffects).toBe(0);
      await act(async () => openings()[1]!.done!(true));
      expect(native.activeEffects).toBe(1);
    });
    const runReactions = () => native.reactions.forEach(ref => {
      const entry = ref.deref();
      if (!entry) return;
      const value = entry.prepare();
      entry.react(value, entry.previous);
      entry.previous = value;
    });
    it('keeps list work paused until a drag or fling that opened the drawer ends', async () => {
      runReactions();
      motion.tracking.value = true;
      await render(true);
      await act(async () => native.modalOnShow?.());
      runReactions();
      expect(openings()).toHaveLength(0);
      expect(native.activeEffects).toBe(0);
      motion.tracking.value = false;
      motion.settling.value = true;
      runReactions();
      await act(async () => vi.advanceTimersByTime(0));
      expect(native.activeEffects).toBe(0);
      motion.settling.value = false;
      await act(async () => runReactions());
      expect(native.activeEffects).toBe(1);
    });
    it('pauses list work again when the drawer reopens during its close animation', async () => {
      await render(true);
      await act(async () => native.modalOnShow?.());
      await act(async () => openings()[0]!.done!(true));
      expect(native.activeEffects).toBe(1);
      await render(false);
      await render(true);
      expect(openings()).toHaveLength(2);
      expect(native.activeEffects).toBe(0);
      await act(async () => openings()[1]!.done!(true));
      expect(native.activeEffects).toBe(1);
    });
    it('shows the list at once when motion is reduced', async () => {
      native.reduceMotion = true;
      await render(true);
      expect(motion.progress.value).toBe(1);
      await act(async () => native.modalOnShow?.());
      expect(openings()).toHaveLength(0);
      expect(native.activeEffects).toBe(1);
    });
    it('does not pause the list when the open drawer is resized', async () => {
      function WidthScene() {
        const [width, setWidth] = useState(320);
        motion = useSessionListDrawerMotion();
        return (
          <SharedTaskListProvider>
            <SessionListDrawer {...props} open width={width} motion={motion} aboveSystemBar retainedHeight={900}
              resize={{ bounds: { min: 300, max: 648 }, onResize: setWidth }} />
          </SharedTaskListProvider>
        );
      }
      await act(async () => root.render(<WidthScene />));
      await act(async () => native.modalOnShow?.());
      await act(async () => openings()[0]!.done!(true));
      expect(native.activeEffects).toBe(1);
      native.uiQueue = [];
      await act(async () => { native.divider.onResize(400); });
      expect(native.home?.width).toBe(400);
      expect(native.activeEffects).toBe(1);
      await act(async () => { while (native.uiQueue!.length) native.uiQueue!.shift()!(); });
      expect(native.activeEffects).toBe(1);
    });
  });
  it('drops a queued open animation once the drawer is closed again and samples the exit on the UI thread', async () => {
    native.reduceMotion = false;
    const queue: (() => void)[] = [];
    native.uiQueue = queue;
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe({ open }: { open: boolean }) {
      motion = useSessionListDrawerMotion();
      return <SessionListDrawer {...props} open={open} motion={motion} />;
    }
    await act(async () => root.render(<Probe open={false} />));
    await act(async () => root.render(<Probe open />));
    expect(queue).toHaveLength(1);
    motion!.progress.value = 0.5;
    const reads = vi.fn();
    let current = motion!.progress.value;
    Object.defineProperty(motion!.progress, 'value', {
      get() { reads(); return current; },
      set(value) { current = value; },
    });
    native.timings.length = 0;
    await act(async () => root.render(<Probe open={false} />));
    expect(reads).not.toHaveBeenCalled();
    expect(queue).toHaveLength(2);
    queue.shift()!();
    expect(native.timings).toHaveLength(0);
    queue.shift()!();
    expect(native.timings).toHaveLength(1);
    expect(native.timings[0]).toMatchObject({ to: 0 });
  });
  it.each(['running', 'finished'])('does not replay a fast pull when React opens after its native animation is %s', async (phase) => {
    native.reduceMotion = false;
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe({ open }: { open: boolean }) {
      motion = useSessionListDrawerMotion();
      useSessionListDrawerOpenGesture({ motion, enabled: true, overlayMounted: open, width: 320,
        onOpen: () => {}, onCancel: () => {}, onSettle: () => {} });
      return <SessionListDrawer {...props} open={open} motion={motion} />;
    }
    await act(async () => root.render(<Probe open={false} />));
    const pull = native.pans.open!;
    pull.start!({ translationX: 20 });
    pull.update!({ translationX: 256 });
    pull.end!({ translationX: 256, velocityX: 1200 });
    pull.finalize!();
    motion!.progress.value = phase === 'running' ? 0.85 : 1;
    if (phase === 'finished') native.timings[0]!.done!(true);
    const count = native.timings.length;
    await act(async () => root.render(<Probe open />));
    expect(native.timings).toHaveLength(count);
    expect(motion!.progress.value).toBe(phase === 'running' ? 0.85 : 1);
    expect((native.timings[0]!.config as { velocity?: number }).velocity).toBeCloseTo(1200 / 320);
    expect((native.timings[0]!.config as { overshootClamping?: boolean }).overshootClamping).toBe(true);
  });
  it.each([false, true, null])('uses the release position and respects reduced motion (%s)', async (preference) => {
    native.reduceMotion = preference as boolean;
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    const onCancel = vi.fn();
    function Probe() {
      motion = useSessionListDrawerMotion();
      useSessionListDrawerOpenGesture({ motion, enabled: true, overlayMounted: true, width: 320,
        onOpen: () => {}, onCancel, onSettle: () => {} });
      return null;
    }
    await act(async () => root.render(<Probe />));
    const pull = native.pans.open!;
    pull.start!({ translationX: 20 });
    pull.update!({ translationX: 60 });
    pull.end!({ translationX: 256, velocityX: 0 });
    expect(onCancel).not.toHaveBeenCalled();
    expect(motion!.progress.value).toBe(1);
    expect(native.timings).toHaveLength(preference === false ? 1 : 0);
    if (preference === false) {
      expect((native.timings[0]!.config as { velocity?: number }).velocity).toBe(0);
      expect((native.timings[0]!.config as { overshootClamping?: boolean }).overshootClamping).toBe(true);
    }
  });
  it('takes over an unfinished rebound on horizontal activation and still closes a full left swipe', async () => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} />));
    const [progress, dragX] = native.values;
    native.gesture.start!();
    native.gesture.update!({ translationX: -40 });
    native.gesture.end!({ translationX: -40, velocityX: 0 });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(dragX!.value).toBe(0);
    progress!.value = 0.9;
    native.cancel.mockClear();
    native.gesture.start!();
    expect(native.cancel).toHaveBeenCalledWith(progress);
    expect(native.cancel).toHaveBeenCalledWith(dragX);
    expect(progress!.value).toBe(0.9);
    native.gesture.update!({ translationX: -24 });
    expect((progress!.value - 1) * props.width + dragX!.value).toBeCloseTo(-56);
    native.gesture.end!({ translationX: -24, velocityX: 0 });
    expect(progress!.value).toBe(1);
    expect(dragX!.value).toBe(0);
    expect(props.onClose).not.toHaveBeenCalled();
    native.gesture.start!();
    native.gesture.update!({ translationX: -160 });
    native.gesture.end!({ translationX: -160, velocityX: 0 });
    expect(props.onClose).toHaveBeenCalledOnce();
  });
  it.each([
    { translationX: -40, velocityX: 0, closes: true },
    { translationX: -20, velocityX: 0, closes: false },
    { translationX: -20, velocityX: -900, closes: true },
  ])('uses the inherited rebound position when releasing a second swipe ($translationX, $velocityX)', async ({ translationX, velocityX, closes }) => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} />));
    const [progress, dragX] = native.values;
    native.gesture.start!();
    native.gesture.update!({ translationX: -100 });
    native.gesture.end!({ translationX: -100, velocityX: 0 });
    expect(props.onClose).not.toHaveBeenCalled();
    progress!.value = 0.75;
    native.gesture.start!();
    native.gesture.update!({ translationX });
    native.gesture.end!({ translationX, velocityX });
    expect(props.onClose).toHaveBeenCalledTimes(closes ? 1 : 0);
    if (!closes) {
      expect(progress!.value).toBe(1);
      expect(dragX!.value).toBe(0);
    }
  });
  it('resizes the floating drawer from its edge and drops the handle when docked or closing', async () => {
    native.reduceMotion = false;
    const onResize = vi.fn();
    const resize = { bounds: { min: 300, max: 648 }, onResize };
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} />));
    const divider = container.querySelector('[data-testid="session.paneDivider"]');
    expect(divider).not.toBeNull();
    expect(container.querySelector('[data-testid="sessionDrawer.panel"]')?.contains(divider)).toBe(false);
    expect(native.divider).toMatchObject({ enabled: true, width: 320, left: 320, bounds: resize.bounds });
    native.divider.onResize(480);
    expect(onResize).toHaveBeenCalledWith(480);
    expect(native.gesture.hitSlop).toEqual({ right: -24 });
    const [progress, dragX] = native.values;
    progress!.value = 0.75;
    dragX!.value = -20;
    expect(native.divider.getLeft()).toBe(220);
    const fail = vi.fn();
    native.pans.scrim.touchesDown({ allTouches: [{ x: 230 }] }, { fail });
    expect(fail).toHaveBeenCalledOnce();
    fail.mockClear();
    native.pans.scrim.touchesDown({ allTouches: [{ x: 250 }] }, { fail });
    expect(fail).not.toHaveBeenCalled();
    native.pans.scrim.touchesDown({ allTouches: [{ x: 320 }] }, { fail });
    expect(fail).not.toHaveBeenCalled();
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} open={false} />));
    expect(native.divider.enabled).toBe(false);
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} persistent />));
    expect(native.divider.enabled).toBe(false);
    expect(container.querySelector('[data-testid="session.paneDivider"]')).toBeNull();
  });
  it('stretches elastically from the edge and springs back without leaving', async () => {
    const resize = { bounds: { min: 300, max: 529 }, onResize: vi.fn(), home: { width: 669, open: vi.fn() } };
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} />));
    const stretch = native.values[4]!;
    native.divider.elastic.onStretch(60);
    expect(stretch.value).toBeCloseTo(rubberBand(60));
    expect(rubberBand(60)).toBeGreaterThan(0);
    expect(rubberBand(60)).toBeLessThan(60);
    expect(rubberBand(10_000)).toBeLessThan(120);
    expect(rubberBand(-60)).toBeCloseTo(-rubberBand(60));
    native.divider.elastic.onSettle();
    expect(stretch.value).toBe(0);
    expect(resize.home.open).not.toHaveBeenCalled();
  });
  it('turns the list into Home mid-drag on the dimmed area, without a slide-out', async () => {
    native.reduceMotion = false;
    const openHome = vi.fn();
    const resize = { bounds: { min: 300, max: 529 }, onResize: vi.fn(), home: { width: 669, open: openHome } };
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} />));
    const [progress, dragX, , , stretch] = native.values;
    const scrim = native.pans.scrim!;
    scrim.start!({ absoluteX: 400, translationX: 0 });
    scrim.update!({ translationX: 40 });
    expect(stretch!.value).toBeCloseTo(rubberBand(40));
    expect(dragX!.value).toBe(0);
    expect(openHome).not.toHaveBeenCalled();
    await act(async () => scrim.update!({ translationX: 100 }));
    expect(openHome).toHaveBeenCalledOnce();
    expect(native.home?.width).toBe(669);
    scrim.update!({ translationX: 140 });
    scrim.end!({ translationX: 140, velocityX: 0 });
    expect(openHome).toHaveBeenCalledOnce();
    expect(progress!.value).toBe(1);
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} open={false} />));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} />));
    expect(native.home?.width).toBe(320);
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} open={false} />));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
  });
  it('slides away left on the dimmed area and settles back after a short drag either way', async () => {
    const resize = { bounds: { min: 300, max: 529 }, onResize: vi.fn(), home: { width: 669, open: vi.fn() } };
    await act(async () => root.render(<SessionListDrawer {...props} resize={resize} />));
    const [progress, dragX, , , stretch] = native.values;
    const scrim = native.pans.scrim!;
    scrim.start!({ absoluteX: 600, translationX: 0 });
    scrim.update!({ translationX: -20 });
    expect(dragX!.value).toBe(-20);
    scrim.end!({ translationX: -20, velocityX: 0 });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(progress!.value).toBe(1);
    expect(dragX!.value).toBe(0);
    scrim.start!({ absoluteX: 600, translationX: 0 });
    scrim.update!({ translationX: 30 });
    scrim.end!({ translationX: 30, velocityX: 0 });
    expect(stretch!.value).toBe(0);
    expect(resize.home.open).not.toHaveBeenCalled();
    scrim.start!({ absoluteX: 600, translationX: 0 });
    scrim.update!({ translationX: -150 });
    scrim.end!({ translationX: -150, velocityX: 0 });
    expect(props.onClose).toHaveBeenCalledOnce();
  });
  it('leaves nothing of a closed task page behind in the callbacks native code still keeps', async () => {
    const usePage = async () => {
      const page = { events: [] as string[] };
      const resize = { bounds: { min: 300, max: 529 }, onResize: () => undefined,
        home: { width: 669, open: () => { page.events.push('home'); } } };
      await act(async () => root.render(<SessionListDrawer {...props} resize={resize} onClose={() => { page.events.push('close'); }} />));
      const scrim = native.pans.scrim!;
      scrim.start!({ absoluteX: 600, translationX: 0 });
      scrim.update!({ translationX: -150 });
      scrim.end!({ translationX: -150, velocityX: 0 });
      scrim.start!({ absoluteX: 400, translationX: 0 });
      await act(async () => scrim.update!({ translationX: 100 }));
      expect(page.events).toEqual(['close', 'home']);
      return new WeakRef(page);
    };
    native.keptByNative = [];
    const page = await usePage();
    for (const tree of treesThatReplaceAClosedPage) await act(async () => root.render(tree));
    native.values = []; native.timings = []; native.gesture = {}; native.pans = {}; native.divider = null; native.home = null; native.popup = null;
    native.modalOnShow = null; native.modalOnDismiss = null; native.dock = null; native.attachedGestures = new Set();
    await collectGarbage();
    expect(native.keptByNative.length).toBeGreaterThan(0);
    expect(page.deref()).toBeUndefined();
  });
  it('keeps a selected-task exit visible until the slide finishes, then releases navigation once', async () => {
    native.reduceMotion = false;
    const onClosed = vi.fn(() => expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull());
    await act(async () => root.render(<SessionListDrawer {...props} onClosed={onClosed} />));
    await act(async () => root.render(<SessionListDrawer {...props} onClosed={onClosed} open={false} />));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    expect(onClosed).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(motionDuration.exit - 1));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onClosed).toHaveBeenCalledOnce();
    await act(async () => vi.runAllTimers());
    expect(onClosed).toHaveBeenCalledOnce();
  });
  it.each([
    { surface: 'panel', velocityX: -10, finishes: true },
    { surface: 'scrim', velocityX: 0, finishes: false },
  ])('keeps a slow $surface swipe visible until the exit spring finishes or loses its completion', async ({ surface, velocityX, finishes }) => {
    native.reduceMotion = false;
    const overlay = () => container.querySelector('[data-testid="sessionDrawer.overlay"]');
    const onClosed = vi.fn(() => expect(overlay()).toBeNull());
    const render = (open: boolean) => root.render(<SessionListDrawer {...props} open={open} onClosed={onClosed} />);
    await act(async () => render(true));
    const gesture = surface === 'panel' ? native.gesture : native.pans.scrim!;
    gesture.start!({ absoluteX: 400, translationX: 0 });
    gesture.update!({ translationX: -128 });
    gesture.end!({ translationX: -128, velocityX });
    expect(props.onClose).toHaveBeenCalledOnce();
    await act(async () => render(false));

    await act(async () => vi.advanceTimersByTime(motionDuration.base + 1));
    expect(overlay()).not.toBeNull();
    expect(onClosed).not.toHaveBeenCalled();
    const exit = native.timings.find(timing => timing.to === 0 && timing.done);
    expect(exit?.config).toMatchObject({ velocity: velocityX / props.width });
    await act(async () => exit!.done!(finishes));
    if (!finishes) {
      expect(overlay()).not.toBeNull();
      await act(async () => vi.runAllTimers());
    }
    expect(overlay()).toBeNull();
    expect(onClosed).toHaveBeenCalledOnce();
    await act(async () => vi.runAllTimers());
    expect(onClosed).toHaveBeenCalledOnce();
  });
  it('ignores a previous exit spring completion during a newer close', async () => {
    native.reduceMotion = false;
    const render = (open: boolean) => root.render(<SessionListDrawer {...props} open={open} />);
    const swipe = () => {
      native.gesture.start!();
      native.gesture.update!({ translationX: -128 });
      native.gesture.end!({ translationX: -128, velocityX: -10 });
    };
    await act(async () => render(true));
    swipe();
    await act(async () => render(false));
    const firstExit = native.timings.at(-1)?.done;
    await act(async () => render(true));
    swipe();
    await act(async () => render(false));
    const secondExit = native.timings.at(-1)?.done;

    await act(async () => firstExit!(true));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => secondExit!(true));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
  });
  it('releases a quarter-open cancelled pull before a full exit would finish', async () => {
    native.reduceMotion = false;
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe({ open }: { open: boolean }) {
      motion = useSessionListDrawerMotion(1);
      return <SessionListDrawer {...props} open={open} motion={motion} />;
    }
    await act(async () => root.render(<Probe open />));
    motion!.progress.value = 0.25;
    await act(async () => root.render(<Probe open={false} />));
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(50));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
  });
  it('settles a timed exit via animation completion without waiting for starved timers', async () => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} />));
    await act(async () => root.render(<SessionListDrawer {...props} open={false} />));
    const exit = native.timings.find(timing => timing.to === 0 && timing.done);
    expect(exit).toBeDefined();
    await act(async () => exit!.done!(true));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
    await act(async () => vi.runAllTimers());
    expect(props.onClosed).toHaveBeenCalledOnce();
  });
  it('holds the floating modal visible until onShow when cancelled early, then dismisses cleanly', async () => {
    native.reduceMotion = false;
    const onModalDismissed = vi.fn();
    const render = (open: boolean) => root.render(
      <SessionListDrawer {...props} open={open} aboveSystemBar onModalDismissed={onModalDismissed} />,
    );
    await act(async () => render(true));
    expect(native.modalVisible).toBe(true);
    await act(async () => render(false));
    expect(native.modalVisible).toBe(true);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
    expect(onModalDismissed).not.toHaveBeenCalled();
    await act(async () => native.modalOnShow?.());
    expect(native.modalVisible).toBe(false);
    expect(onModalDismissed).not.toHaveBeenCalled();
    await act(async () => native.modalOnDismiss?.());
    expect(onModalDismissed).toHaveBeenCalledOnce();
  });
  it('recovers via show-timeout and dismiss-timeout if native callbacks never arrive after an early cancel', async () => {
    native.reduceMotion = false;
    const onModalDismissed = vi.fn();
    const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
    const render = (open: boolean) => root.render(
      <SessionListDrawer {...props} open={open} aboveSystemBar onModalDismissed={onModalDismissed} />,
    );
    try {
      await act(async () => render(true));
      await act(async () => render(false));
      expect(native.modalVisible).toBe(true);
      await act(async () => vi.advanceTimersByTime(600));
      expect(native.modalVisible).toBe(false);
      expect(onModalDismissed).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTime(600));
      expect(onModalDismissed).toHaveBeenCalledOnce();
      const events = logs
        .filter(entry => entry.scope === 'lifecycle' && entry.args[0] === 'task drawer modal')
        .map(entry => (entry.args[1] as { event?: string })?.event);
      expect(events).toEqual(['present', 'show-timeout', 'hide', 'dismiss-timeout']);
    } finally {
      setMobileDebugSink(undefined);
    }
  });
  it('waits for onDismiss before re-presenting on rapid reopen and ignores stale onDismiss once presented', async () => {
    native.reduceMotion = false;
    const render = (open: boolean) => root.render(<SessionListDrawer {...props} open={open} aboveSystemBar />);
    await act(async () => render(true));
    await act(async () => native.modalOnShow?.());
    await act(async () => render(false));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit));
    expect(native.modalVisible).toBe(false);
    await act(async () => render(true));
    expect(native.modalVisible).toBe(false);
    await act(async () => native.modalOnDismiss?.());
    expect(native.modalVisible).toBe(true);
    await act(async () => native.modalOnShow?.());
    await act(async () => native.modalOnDismiss?.());
    native.timings = [];
    await act(async () => render(false));
    expect(native.modalVisible).toBe(true);
    expect(native.timings.some(timing => timing.to === 0)).toBe(true);
  });
  it('re-presents via dismiss-timeout if onDismiss is dropped during a rapid reopen', async () => {
    native.reduceMotion = false;
    const render = (open: boolean) => root.render(<SessionListDrawer {...props} open={open} aboveSystemBar />);
    await act(async () => render(true));
    await act(async () => native.modalOnShow?.());
    await act(async () => render(false));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit));
    expect(native.modalVisible).toBe(false);
    await act(async () => render(true));
    expect(native.modalVisible).toBe(false);
    await act(async () => vi.advanceTimersByTime(600));
    expect(native.modalVisible).toBe(true);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
  });
  it('holds rotation handoff Modal until onShow arrives when dock completes before onShow', async () => {
    native.handoffAvailable = true;
    const render = (persistent: boolean) => root.render(<SessionListDrawer {...props}
      persistent={persistent} aboveSystemBar={!persistent} retainedHeight={900} />);
    await act(async () => render(false));
    expect(native.modalVisible).toBe(true);
    await act(async () => render(true));
    await act(async () => native.dock!());
    expect(native.modalVisible).toBe(true);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    await act(async () => native.modalOnShow?.());
    expect(native.modalVisible).toBe(false);
  });
  it('removes a rotation handoff Modal that iOS never presented, then hosts a new one on the next open', async () => {
    native.handoffAvailable = true;
    const render = (persistent: boolean, open: boolean) => root.render(<SessionListDrawer {...props}
      open={open} persistent={persistent} aboveSystemBar={!persistent} retainedHeight={900} />);
    await act(async () => render(false, false));
    expect(native.modalMounts).toBe(0);
    await act(async () => render(true, true));
    expect(native.modalMounts).toBe(1);
    expect(native.modalVisible).toBe(true);
    await act(async () => native.dock!());
    await act(async () => vi.advanceTimersByTime(600));
    expect(native.modalVisible).toBe(false);
    expect(native.modalUnmounts).toBe(0);
    await act(async () => vi.advanceTimersByTime(600));
    expect(native.modalUnmounts).toBe(1);
    await act(async () => render(false, false));
    expect(native.modalMounts).toBe(1);
    await act(async () => render(false, true));
    expect(native.modalMounts).toBe(2);
    expect(native.modalVisible).toBe(true);
    await act(async () => native.modalOnShow?.());
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
  });
  it('settles immediately when immediateExit is requested on a visible modal', async () => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} open aboveSystemBar />));
    await act(async () => native.modalOnShow?.());
    native.timings = [];
    await act(async () => root.render(<SessionListDrawer {...props} open={false} aboveSystemBar immediateExit />));
    expect(native.modalVisible).toBe(false);
    expect(native.timings).toHaveLength(0);
    expect(props.onClosed).toHaveBeenCalledOnce();
  });
  it('unmounts the invisible blocker even when the animation never calls completion', async () => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} />));
    const content = () => container.querySelector('[data-testid="sessionDrawer.panel"]')!.firstElementChild!;
    expect(content().getAttribute('data-pointer-events')).toBe('auto');
    await act(async () => root.render(<SessionListDrawer {...props} open={false} />));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    expect(content().getAttribute('data-pointer-events')).toBe('none');
    expect(content().getAttribute('data-accessibility-hidden')).toBe('true');
    expect(content().getAttribute('data-accessibility-importance')).toBe('no-hide-descendants');
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(motionDuration.exit));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(native.unmounts).toBe(1);
    expect(props.onClosed).toHaveBeenCalledOnce();
  });
  it('cancels pending close settlement when reopened, then closes the new presentation once', async () => {
    native.reduceMotion = false;
    await act(async () => root.render(<SessionListDrawer {...props} />));
    await act(async () => root.render(<SessionListDrawer {...props} open={false} />));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit / 2));
    await act(async () => root.render(<SessionListDrawer {...props} />));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit));
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).not.toBeNull();
    const content = container.querySelector('[data-testid="sessionDrawer.panel"]')!.firstElementChild!;
    expect(content.getAttribute('data-pointer-events')).toBe('auto');
    expect(content.getAttribute('data-accessibility-hidden')).toBe('false');
    expect(content.getAttribute('data-accessibility-importance')).toBe('auto');
    expect(props.onClosed).not.toHaveBeenCalled();
    await act(async () => root.render(<SessionListDrawer {...props} open={false} />));
    await act(async () => vi.advanceTimersByTime(motionDuration.exit));
    expect(props.onClosed).toHaveBeenCalledOnce();
    expect(native.unmounts).toBe(1);
  });
  it('hosts the complete Home with container width, selection and the navigation coordinator', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} persistent newSessionInSystemBar />));
    expect(native.home).toMatchObject({ width: 320, currentSessionId: 's1', newSessionInSystemBar: true });
    const item = { session: { id: 's9' } } as Parameters<NonNullable<MobileHomeProps['onSelectSession']>>[0], action = vi.fn();
    native.home!.onSelectSession!(item); native.home!.runNavigation!(action);
    expect(props.onSelectSession).toHaveBeenCalledWith(item); expect(props.runNavigation).toHaveBeenCalledWith(action);
    expect(container.querySelector('[data-testid="sessionDrawer.home"]')).toBeNull();
    expect(container.querySelector('[data-testid="sessionDrawer.scrim"]')).toBeNull();
  });
  it('keeps the Home menu in the temporary panel, puts New task in its header, and closes from the scrim', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} />));
    expect(container.querySelector('[data-testid="sessionDrawer.home"]')).toBeNull();
    expect(native.home).not.toHaveProperty('onDismiss');
    expect(native.home?.newSessionInHeader).toBe(true);
    (container.querySelector('[data-testid="sessionDrawer.scrim"]') as HTMLElement).click();
    expect(props.onClose).toHaveBeenCalledOnce();
  });
  it('keeps Home mounted while changing task, width, or drawer presentation', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} currentDeviceId="mac-1" currentBotId="cindy" persistent />));
    expect(native.home).toMatchObject({ currentSessionId: 's1', currentDeviceId: 'mac-1', currentBotId: 'cindy' });
    await act(async () => root.render(<SessionListDrawer {...props} currentSessionId="s2" currentDeviceId="mac-2" currentGroupId="g1" width={360} persistent={false} />));
    expect(native.home).toMatchObject({ width: 360, currentSessionId: 's2', currentDeviceId: 'mac-2', currentGroupId: 'g1' });
    expect(native.mounts).toBe(1); expect(native.unmounts).toBe(0);
  });
  it('collapses a persistent column without a modal exit or a leftover scrim', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} persistent />));
    await act(async () => root.render(<SessionListDrawer {...props} persistent={false} open={false} width={0} />));
    expect(native.widths.every(width => width >= 320)).toBe(true);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
    expect(props.onClosed).not.toHaveBeenCalled();
    expect(native.unmounts).toBe(1);
  });
  it('finishes an overlay exit after unmount so queued navigation cannot race its native views', async () => {
    await act(async () => root.render(<SessionListDrawer {...props} />));
    await act(async () => root.render(<SessionListDrawer {...props} open={false} />));
    expect(native.unmounts).toBe(1);
    expect(props.onClosed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="sessionDrawer.overlay"]')).toBeNull();
  });
  it('keeps the floating Modal mounted and dismisses via visible=false across close and handoff', async () => {
    native.handoffAvailable = true;
    const logs: Array<{ level: MobileDebugLevel; scope: MobileDebugScope; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
    const render = (open: boolean, persistent = false) => root.render(
      <SessionListDrawer {...props} open={open} persistent={persistent} aboveSystemBar={!persistent} retainedHeight={900} />,
    );
    try {
      await act(async () => render(false));
      expect(native.modalMounts).toBe(0);

      await act(async () => render(true));
      expect(native.modalMounts).toBe(1);
      expect(native.modalUnmounts).toBe(0);
      expect(native.modalVisible).toBe(true);
      await act(async () => native.modalOnShow?.());

      await act(async () => render(false));
      expect(native.modalMounts).toBe(1);
      expect(native.modalUnmounts).toBe(0);
      expect(native.modalVisible).toBe(false);
      expect(container.querySelector('[data-testid="native.modal"]')).toBeNull();
      expect(props.onClosed).toHaveBeenCalledTimes(1);
      await act(async () => native.modalOnDismiss?.());

      await act(async () => render(true, false));
      expect(native.modalMounts).toBe(1);
      expect(native.modalVisible).toBe(true);
      await act(async () => native.modalOnShow?.());
      await act(async () => render(true, true));
      expect(native.modalVisible).toBe(true);
      await act(async () => native.dock?.());
      expect(native.modalMounts).toBe(1);
      expect(native.modalUnmounts).toBe(0);
      expect(native.modalVisible).toBe(false);

      const modalEvents = logs
        .filter(entry => entry.scope === 'lifecycle' && entry.args[0] === 'task drawer modal')
        .map(entry => (entry.args[1] as { event?: string })?.event);
      expect(modalEvents).toEqual(['present', 'show', 'hide', 'dismiss', 'present', 'show', 'hide']);
    } finally {
      setMobileDebugSink(undefined);
    }
  });
});

describe('pulling the floating list out from the task', () => {
  it('follows the finger, opens past a third or a flick, and otherwise cancels', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    native.values = []; native.pans = {};
    const onOpen = vi.fn(), onCancel = vi.fn(), onSettle = vi.fn();
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe() {
      motion = useSessionListDrawerMotion();
      useSessionListDrawerOpenGesture({ motion, enabled: true, overlayMounted: true, width: 320, onOpen, onCancel, onSettle });
      return null;
    }
    const host = document.createElement('div'), probeRoot = createRoot(host);
    await act(async () => probeRoot.render(<Probe />));
    const pull = native.pans.open!;
    pull.start!({ translationX: 24 });
    expect(motion!.progress.value).toBeCloseTo(24 / 320);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(motion!.tracking.value).toBe(true);
    pull.update!({ translationX: 96 });
    expect(motion!.progress.value).toBeCloseTo(0.3);
    pull.end!({ translationX: 96, velocityX: 0 });
    pull.finalize!();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSettle).toHaveBeenCalledOnce();
    pull.start!({ translationX: 16 });
    pull.update!({ translationX: 200 });
    pull.end!({ translationX: 200, velocityX: 0 });
    expect(motion!.progress.value).toBe(1);
    expect(onCancel).toHaveBeenCalledOnce();
    pull.start!({ translationX: 16 });
    pull.update!({ translationX: 40 });
    pull.end!({ translationX: 40, velocityX: 1200 });
    expect(motion!.progress.value).toBe(1);
    pull.start!({ translationX: 16 });
    pull.finalize!();
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onSettle).toHaveBeenCalledTimes(4);
    expect(onSettle.mock.calls).toEqual([[false], [true], [true], [false]]);
    pull.start!({ translationX: 16 });
    pull.update!({ translationX: 180 });
    pull.finalize!();
    expect(motion!.progress.value).toBe(1);
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onSettle.mock.calls.at(-1)).toEqual([true]);
    motion!.progress.value = 0.5;
    pull.start!({ translationX: 16 });
    expect(motion!.progress.value).toBeCloseTo(0.55);
    pull.end!({ translationX: 16, velocityX: 0 });
    expect(motion!.progress.value).toBe(1);
    await act(async () => probeRoot.unmount());
  });
  it.each(['finalize only', 'cancelled', 'released'])('cancels when disabled mid-pull (%s)', async (termination) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    native.values = []; native.pans = {};
    const onOpen = vi.fn(), onCancel = vi.fn(), onSettle = vi.fn();
    let motion: ReturnType<typeof useSessionListDrawerMotion>;
    function Probe({ enabled }: { enabled: boolean }) {
      motion = useSessionListDrawerMotion();
      useSessionListDrawerOpenGesture({ motion, enabled, overlayMounted: true, width: 320, onOpen, onCancel, onSettle });
      return null;
    }
    const host = document.createElement('div'), probeRoot = createRoot(host);
    await act(async () => probeRoot.render(<Probe enabled />));
    const pull = native.pans.open!;
    pull.start!({ translationX: 16 });
    pull.update!({ translationX: 180 });
    await act(async () => probeRoot.render(<Probe enabled={false} />));
    const event = { translationX: 180, velocityX: 0 };
    if (termination !== 'finalize only') pull.end!(event, termination === 'released');
    pull.finalize!(event, termination === 'released');
    expect(motion!.progress.value).toBeCloseTo(180 / 320);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSettle.mock.calls).toEqual([[false]]);
    await act(async () => probeRoot.unmount());
  });
});
