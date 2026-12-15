// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { HomeChromeDrawer } from '@/session/HomeChromeDrawer';

const h = vi.hoisted(() => ({
  window: { width: 390, height: 844 },
  left: 0,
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
    accessibilityState?: { busy?: boolean; disabled?: boolean };
    style?: unknown;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
  };
  const View = ({ children, testID, onPress, style, pointerEvents, accessibilityElementsHidden, importantForAccessibility }: Props) => {
    const frame = Object.assign({}, ...[style].flat(2));
    return createElement('div', {
      'data-left': frame.left,
      'data-width': frame.width,
      'data-overflow': frame.overflow,
      'data-padding-left': frame.paddingLeft,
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
    useWindowDimensions: () => h.window,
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
  useSafeAreaInsets: () => ({ left: h.left, top: 0, bottom: 0 }),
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
    h.window = { width: 390, height: 844 };
    h.left = 0;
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

  const renderWindow = async (props: ReturnType<typeof drawerProps>, width: number, regions: WindowGeometry['regions'], left = 0) => {
    h.window = { width, height: 760 };
    h.left = left;
    const geometry: WindowGeometry = {
      ...h.window, insets: { left, right: 16, top: 20, bottom: 16 },
      regularWidth: width >= 600, regularHeight: true, barEdge: 'none', regions, reservedRegionsSupported: true,
    };
    await act(async () => root.render(
      <GeometryContext.Provider value={geometry}><HomeChromeDrawer {...props} /></GeometryContext.Provider>,
    ));
    const panel = container.querySelector<HTMLElement>('[data-testid="home.chromeMenu.panel"]')!;
    const clip = panel.closest<HTMLElement>('[data-overflow="hidden"]');
    return {
      left: Number(clip?.dataset.left ?? 0),
      width: Number(panel.dataset.width),
      padding: Number(panel.firstElementChild?.getAttribute('data-padding-left')),
    };
  };

  it('keeps the open Android navigation drawer on one side of a changing vertical hinge', async () => {
    const props = drawerProps();
    const hinge = { kind: 'division' as const, x: 240, y: 0, width: 40, height: 760 };
    expect(await renderWindow(props, 1000, [], 20)).toEqual({ left: 0, width: 340, padding: 20 });
    const search = container.querySelector<HTMLElement>('[data-testid="home.chromeDrawer.search"]')!;
    expect(await renderWindow(props, 1000, [hinge], 20)).toEqual({ left: 280, width: 320, padding: 0 });
    expect(await renderWindow(props, 1000, [{ ...hinge, x: 360 }], 20)).toEqual({ left: 0, width: 340, padding: 20 });
    expect(container.querySelector('[data-testid="home.chromeDrawer.search"]')).toBe(search);
    await act(async () => search.click());
    expect(props.onOpenSearch).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => h.modal!.onRequestClose());
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it.each([
    [300, 40, 0, 300, 12],
    [236, 40, 276, 308, 0],
    [260, 0, 260, 320, 0],
  ])('fits the drawer to a split pane at x=%i with a %idp separating fold', async (x, width, left, expected, padding) => {
    const region = { kind: 'division' as const, x, y: 0, width, height: 760 };
    expect(await renderWindow(drawerProps(), 600, [region], 12)).toEqual({ left, width: expected, padding });
  });

  it.each(['android', 'ios'] as const)('retains ordinary %s drawer sizing outside Android vertical folds', async platform => {
    h.platform.OS = platform;
    const props = drawerProps();
    expect(await renderWindow(props, 360, [])).toEqual({ left: 0, width: 295, padding: 0 });
    const region = { kind: 'division' as const, x: 0, y: 320, width: 960, height: 28 };
    expect(await renderWindow(props, 960, [region])).toEqual({ left: 0, width: 320, padding: 0 });
    const vertical = { ...region, x: 200, y: 0, width: 30, height: 760 };
    expect(await renderWindow(props, 960, [{ ...vertical, kind: 'occlusion' }])).toEqual({ left: 0, width: 320, padding: 0 });
    if (platform === 'ios') expect(await renderWindow(props, 960, [vertical])).toEqual({ left: 0, width: 320, padding: 0 });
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
