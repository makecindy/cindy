// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeChromeDrawer } from '@/session/HomeChromeDrawer';
import { HomeDrawerPreviewHost } from '@/session/HomeDrawerPreview';

const h = vi.hoisted(() => ({
  panelLayout: null as (() => void) | null,
  startSpring: vi.fn(),
  timing: [] as Array<(finished: boolean) => void>,
  emit: vi.fn(),
  modal: null as Record<string, any> | null,
  reduceMotion: false,
  platform: {
    OS: 'android' as 'android' | 'ios',
    select: (values: Record<string, unknown>) => values.android ?? values.default,
  },
  auth: {
    user: null as null | Record<string, unknown>,
    accountGeneration: 1,
    logout: vi.fn(),
    beginAddAccount: vi.fn(),
  },
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type Props = {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
    onLayout?: () => void;
    accessibilityState?: { busy?: boolean; disabled?: boolean };
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
  };
  const View = ({ children, testID, onPress, onLayout, pointerEvents, accessibilityElementsHidden, importantForAccessibility }: Props) => {
    if (testID === 'home.chromeMenu.panel') h.panelLayout = onLayout ?? null;
    return createElement('div', {
      'data-testid': testID,
      'data-pointer-events': pointerEvents,
      'aria-hidden': accessibilityElementsHidden,
      'data-important-for-accessibility': importantForAccessibility,
      onClick: (event: { currentTarget: HTMLElement }) => {
        if (!event.currentTarget.closest('[data-pointer-events="none"]')) onPress?.();
      },
    }, children);
  };
  return {
    View,
    ScrollView: View, Pressable: View,
    Image: () => null,
    AccessibilityInfo: { setAccessibilityFocus: vi.fn() },
    Alert: { alert: vi.fn() },
    DeviceEventEmitter: { emit: h.emit },
    findNodeHandle: () => null,
    Modal: ({ children, ...props }: Props & Record<string, unknown>) => {
      h.modal = props;
      return createElement('div', { 'data-testid': 'rn.modal' }, children);
    },
    Platform: h.platform,
    StyleSheet: {
      create: (value: unknown) => value,
      hairlineWidth: 1,
      absoluteFill: {},
    },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  const { View } = await import('react-native');
  return {
    default: { View },
    useSharedValue: (value: number) => useRef({ value }).current,
    useAnimatedStyle: () => ({}),
    Easing: { bezier: () => undefined },
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: (...args: never[]) => void) => fn,
    cancelAnimation: () => {},
    withSpring: (value: number, _config?: unknown, done?: (finished: boolean) => void) => {
      h.startSpring(value);
      if (done) h.timing.push(done);
      return value;
    },
    withTiming: (value: number, _config?: unknown, done?: (finished: boolean) => void) => {
      if (done) h.timing.push(done);
      return value;
    },
  };
});

vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('react-native-screens', async () => {
  const { createElement } = await import('react');
  return {
    FullWindowOverlay: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'rn.fullWindowOverlay' }, children),
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ left: 0, top: 0, bottom: 0 }),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('lucide-react-native', () => ({
  LogOut: () => null, Monitor: () => null, Search: () => null, Settings: () => null, Timer: () => null, UsersRound: () => null,
}));

vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).View }));

vi.mock('@/theme', () => ({ useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }) }));

vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion }));

vi.mock('@/platform/gestureHandler', () => {
  const chain = {
    enabled: () => chain, activeOffsetX: () => chain, failOffsetX: () => chain,
    failOffsetY: () => chain, onStart: () => chain, onUpdate: () => chain, onEnd: () => chain, onFinalize: () => chain,
  };
  return {
    Gesture: { Pan: () => chain },
    GestureDetector: ({ children }: { children?: ReactNode }) => children,
    GestureHandlerRootView: ({ children }: { children?: ReactNode }) => children,
  };
});

vi.mock('@/plugins/PluginMenuUnreadDot', () => ({ PluginMenuUnreadDot: () => null }));

vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('expo-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => vi.fn() }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: String }));
vi.mock('@/session/AccountSwitcherSheet', () => ({ AccountSwitcherSheet: () => null }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { subscribe: () => () => {}, getSessions: () => [], isSessionRunning: () => false },
}));

const drawerProps = (over: Partial<Parameters<typeof HomeChromeDrawer>[0]> = {}) => ({
  onClose: vi.fn(),
  onClosed: vi.fn(),
  onOpenSearch: vi.fn(),
  onOpenAccounts: vi.fn(),
  onOpenDevices: vi.fn(),
  onOpenSettings: vi.fn(),
  onLogout: vi.fn(),
  open: true,
  user: null,
  ...over,
});

const finishTiming = async () => {
  const pending = h.timing.splice(0);
  await act(async () => pending.forEach((done) => done(true)));
};

describe('Android home drawer window and close lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    h.modal = null;
    h.panelLayout = null;
    h.timing.splice(0);
    h.reduceMotion = false;
    h.platform.OS = 'android';
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it.each(['ios', 'android'] as const)('previews a pull without stealing focus or opening early on %s', async platform => {
    h.platform.OS = platform;
    const props = drawerProps({ open: false });
    act(() => root.render(<HomeChromeDrawer {...props} pulling />));
    const overlay = container.querySelector('[data-testid="home.chromeDrawer"]');
    expect(h.modal).toBeNull();
    expect(overlay?.getAttribute('data-pointer-events')).toBe('none');
    expect(overlay?.getAttribute('aria-hidden')).toBe('true');
    act(() => h.panelLayout!());
    expect(h.startSpring).not.toHaveBeenCalled();
    expect(h.timing).toHaveLength(0);
    act(() => root.render(<HomeChromeDrawer {...props} open />));
    expect(h.startSpring).toHaveBeenCalledWith(1);
    const opened = container.querySelector('[data-testid="home.chromeDrawer"]');
    expect(opened?.getAttribute('data-pointer-events')).toBe('auto');
    if (platform === 'android') {
      expect(opened?.closest('[data-testid="rn.modal"]')).toBeTruthy();
      act(() => root.render(<HomeChromeDrawer {...props} />));
      expect(container.querySelector('[data-testid="rn.modal"]')).not.toBeNull();
      await finishTiming();
      expect(container.querySelector('[data-testid="rn.modal"]')).toBeNull();
    } else {
      expect(opened).toBe(overlay);
    }
  });

  it('keeps an Android pull above the route until the cancelled preview finishes closing', async () => {
    const props = drawerProps({ open: false });
    const render = (pulling: boolean) => act(() => root.render(<HomeDrawerPreviewHost visible>
      <div data-route><HomeChromeDrawer {...props} pulling={pulling} /></div>
    </HomeDrawerPreviewHost>));
    render(true);
    const preview = container.querySelector('[data-testid="home.chromeDrawer"]');
    expect(preview?.parentElement).toBe(container);
    act(() => h.panelLayout!());
    render(false);
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).toBe(preview);
    expect(h.modal).toBeNull();
    await finishTiming();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).toBeNull();
  });

  it('releases a cancelled pull even before the panel is laid out', async () => {
    const props = drawerProps({ open: false });
    act(() => root.render(<HomeChromeDrawer {...props} pulling />));
    act(() => root.render(<HomeChromeDrawer {...props} />));
    expect(h.modal).toBeNull();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).not.toBeNull();
    await finishTiming();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
  });

  it('mounts the drawer in its own transparent window instead of an in-route overlay', async () => {
    await act(async () => root.render(<HomeChromeDrawer {...drawerProps()} />));
    expect(h.modal).toMatchObject({
      animationType: 'none',
      navigationBarTranslucent: true,
      statusBarTranslucent: true,
      transparent: true,
      visible: true,
    });
    expect(typeof h.modal!.onRequestClose).toBe('function');
    expect(container.querySelector('[data-testid="rn.modal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).not.toBeNull();
  });

  it('starts the iOS drawer directly on first layout without rebuilding the panel or restarting on resize', () => {
    h.platform.OS = 'ios';
    const props = drawerProps();
    act(() => root.render(<HomeChromeDrawer {...props} />));
    expect(h.startSpring).not.toHaveBeenCalled();
    act(() => {
      h.panelLayout!();
      expect(h.startSpring).toHaveBeenCalledWith(1);
    });
    act(() => h.panelLayout!());
    expect(h.startSpring).toHaveBeenCalledOnce();
    act(() => root.render(<HomeChromeDrawer {...props} open={false} />));
    act(() => h.timing.splice(0).forEach(done => done(true)));
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).toBeNull();
    act(() => root.render(<HomeChromeDrawer {...props} />));
    expect(h.startSpring).toHaveBeenCalledOnce();
    act(() => h.panelLayout!());
    expect(h.startSpring).toHaveBeenCalledTimes(2);
  });

  it('can reopen when the first panel layout arrives during an interrupted close', () => {
    h.platform.OS = 'ios';
    const props = drawerProps();
    act(() => root.render(<HomeChromeDrawer {...props} />));
    act(() => root.render(<HomeChromeDrawer {...props} open={false} />));
    act(() => h.panelLayout!());
    expect(h.startSpring).not.toHaveBeenCalled();
    act(() => root.render(<HomeChromeDrawer {...props} />));
    expect(h.startSpring).toHaveBeenCalledWith(1);
    act(() => h.timing.splice(0).forEach(done => done(true)));
    expect(props.onClosed).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).not.toBeNull();
  });

  it.each(['ios', 'android'] as const)('animates back in when a delayed exit completion and a reopen commit together on %s', platform => {
    h.platform.OS = platform;
    const props = drawerProps();
    act(() => root.render(<HomeChromeDrawer {...props} />));
    act(() => h.panelLayout!());
    act(() => root.render(<HomeChromeDrawer {...props} open={false} />));
    const panel = container.querySelector('[data-testid="home.chromeMenu.panel"]');
    act(() => {
      h.timing.splice(0).forEach(done => done(true));
      root.render(<HomeChromeDrawer {...props} />);
    });
    expect(container.querySelector('[data-testid="home.chromeMenu.panel"]')).toBe(panel);
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')!.getAttribute('data-pointer-events')).toBe('auto');
    expect(h.startSpring.mock.calls).toEqual([[1], [1]]);
    expect(props.onClosed).not.toHaveBeenCalled();
  });

  it('keeps iOS on the FullWindowOverlay window with no Modal', async () => {
    h.platform.OS = 'ios';
    await act(async () => root.render(<HomeChromeDrawer {...drawerProps()} />));
    expect(h.modal).toBeNull();
    expect(container.querySelector('[data-testid="rn.fullWindowOverlay"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).not.toBeNull();
  });

  it('turns Android back into close while open, but forwards it to the app during the exit animation', async () => {
    const props = drawerProps();
    await act(async () => root.render(<HomeChromeDrawer {...props} />));
    await act(async () => h.modal!.onRequestClose());
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(h.emit).not.toHaveBeenCalled();
    await act(async () => root.render(<HomeChromeDrawer {...props} open={false} />));
    await act(async () => h.modal!.onRequestClose());
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith('hardwareBackPress');
    expect(props.onClosed).not.toHaveBeenCalled();
  });

  it('keeps the drawer mounted until the exit animation ends, then reports onClosed after unmount', async () => {
    const props = drawerProps();
    await act(async () => root.render(<HomeChromeDrawer {...props} />));
    await act(async () => root.render(<HomeChromeDrawer {...props} open={false} />));
    expect(h.modal).not.toBeNull();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).not.toBeNull();
    expect(props.onClosed).not.toHaveBeenCalled();
    await finishTiming();
    expect(container.querySelector('[data-testid="rn.modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="home.chromeDrawer"]')).toBeNull();
    expect(props.onClosed).toHaveBeenCalledOnce();
  });

  it.each(['android', 'ios'] as const)('ignores backdrop and menu taps during %s exit without cancelling the queued action', async platform => {
    h.platform.OS = platform;
    const completed = vi.fn();
    let pending: (() => void) | null = null;
    const props = drawerProps({
      onOpenSearch: vi.fn(() => { pending = completed; }),
      onClose: vi.fn(() => { pending = null; }),
      onClosed: vi.fn(() => { const action = pending; pending = null; action?.(); }),
    });
    const click = async (id: string) => {
      await act(async () => (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click());
    };
    await act(async () => root.render(<HomeChromeDrawer {...props} />));
    await click('home.chromeDrawer.search');
    expect(props.onOpenSearch).toHaveBeenCalledOnce();
    await act(async () => root.render(<HomeChromeDrawer {...props} open={false} />));
    const overlay = container.querySelector('[data-testid="home.chromeDrawer"]')!;
    expect(overlay.getAttribute('data-pointer-events')).toBe('none');
    expect(overlay.getAttribute('aria-hidden')).toBe('true');
    expect(overlay.getAttribute('data-important-for-accessibility')).toBe('no-hide-descendants');
    for (const id of ['home.chromeMenu.backdrop', 'home.chromeDrawer.search', 'home.chromeDrawer.accounts', 'home.chromeDrawer.devices', 'devices.settingsButton', 'home.chromeDrawer.logout']) {
      await click(id);
    }
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onOpenSearch).toHaveBeenCalledOnce();
    expect(props.onOpenAccounts).not.toHaveBeenCalled();
    expect(props.onOpenDevices).not.toHaveBeenCalled();
    expect(props.onOpenSettings).not.toHaveBeenCalled();
    expect(props.onLogout).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    await finishTiming();
    expect(completed).toHaveBeenCalledOnce();
    await act(async () => root.render(<HomeChromeDrawer {...props} />));
    await click('home.chromeDrawer.accounts');
    expect(props.onOpenAccounts).toHaveBeenCalledOnce();
  });
});
