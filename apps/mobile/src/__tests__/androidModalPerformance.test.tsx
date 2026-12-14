// @vitest-environment jsdom
import { act, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compositeAndroidBlurBackdropColor, darkColors, lightColors } from '@/theme/tokens';
import { useDrawerEntranceSettled } from '@/session/drawerEntranceContext';
import { BlurBackdrop } from '@/session/BlurBackdrop';
import { HomeChromeDrawer } from '@/session/HomeChromeDrawer';
import { RenameDeviceModal } from '@/session/RenameDeviceModal';
import { SheetModal } from '@/session/SheetModal';
import { useContextSheetDrag } from '@/session/useContextSheetDrag';

const runtime = vi.hoisted(() => ({
  platform: { OS: 'android' },
  layout: undefined as (() => void) | undefined,
  spring: undefined as ((finished: boolean) => void) | undefined,
  reduceMotion: false,
  renderDrawer: false,
  boost: vi.fn(),
  timing: vi.fn((value: number) => value),
  show: undefined as (() => void) | undefined,
}));

vi.mock('@/platform/androidFrameRate', () => ({ boostAndroidWindowFrameRate: runtime.boost }));
vi.mock('expo-blur', () => ({ BlurView: () => <div data-blur /> }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'native' }, ExecutionEnvironment: { StoreClient: 'store' } }));
vi.mock('react-native', () => ({
  Platform: runtime.platform,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>, Pressable: () => null, ScrollView: ({ children }: { children: ReactNode }) => children, KeyboardAvoidingView: 'div',
  Modal: ({ onShow, children }: { onShow?: () => void; children?: ReactNode }) => {
    runtime.show = onShow;
    return runtime.renderDrawer ? children : null;
  },
  Animated: { View: 'div' },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  useWindowDimensions: () => ({ width: 840, height: 900 }),
}));
vi.mock('react-native-reanimated', () => ({
  default: {
    View: ({ children, onLayout }: { children: ReactNode; onLayout?: () => void }) => {
      if (onLayout) runtime.layout = onLayout;
      return children;
    },
  },
  runOnJS: (fn: unknown) => fn,
  withSpring: (value: number, _config: unknown, done: typeof runtime.spring) => {
    runtime.spring = done;
    return value;
  },
  useSharedValue: (value: unknown) => useRef({ value }).current,
  useAnimatedStyle: () => ({}),
  runOnUI: (fn: unknown) => fn,
  cancelAnimation: vi.fn(),
  withTiming: runtime.timing,
  Easing: { bezier: vi.fn() },
}));
vi.mock('@/platform/gestureHandler', () => {
  const pan = {
    enabled: () => pan, activeOffsetX: () => pan, activeOffsetY: () => pan,
    failOffsetX: () => pan, failOffsetY: () => pan, onStart: () => pan, onBegin: () => pan,
    onUpdate: () => pan, onEnd: () => pan, onFinalize: () => pan,
  };
  return { Gesture: { Pan: () => pan }, GestureDetector: ({ children }: { children: ReactNode }) => children, GestureHandlerRootView: ({ children }: { children: ReactNode }) => children };
});
vi.mock('@/theme', () => ({
  useThemedStyles: () => ({}), useTheme: () => ({ colors: { overlay: 'black' } }),
  motionDuration: { fast: 180 }, motionEasing: { move: [0, 0, 1, 1] },
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => runtime.reduceMotion }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ left: 0, top: 0, bottom: 0 }) }));
vi.mock('react-native-screens', () => ({ FullWindowOverlay: 'div' }));
vi.mock('lucide-react-native', () => ({
  Building2: 'i', LogOut: 'i', Monitor: 'i', Plug: 'i', Search: 'i', Settings: 'i', Timer: 'i', UsersRound: 'i',
}));
vi.mock('@/components/AppText', () => ({ Text: () => null, TextInput: 'input' }));
vi.mock('@/components/MobileUserAvatar', () => ({ MobileUserAvatar: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionGroup: 'div' }));
vi.mock('@/platform/ModalContentArea', () => ({ ModalContentArea: 'div' }));
vi.mock('@/plugins/PluginMenuUnreadDot', () => ({ PluginMenuUnreadDot: 'div' }));
vi.mock('@/update/testFlightUpdateStore', () => ({ shouldShowTestFlightDrawerCard: () => false, useTestFlightUpdateState: vi.fn() }));
vi.mock('@/update/TestFlightUpdateIndicators', () => ({ TestFlightSettingsUpdateDot: 'div' }));
vi.mock('@/update/TestFlightUpdateDrawerCard', () => ({ TestFlightUpdateDrawerCard: () => null }));
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/session/useModalFadeLifecycle', () => ({
  useModalFadeLifecycle: () => ({ mounted: true, progress: { interpolate: () => 0 }, onShowStartIn: vi.fn() }),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ height: 900, width: 840, regions: [] }),
  PaneViewportProvider: 'div', FloatingSheetContext: { Provider: 'div' },
}));
vi.mock('@/platform/modalLayout', () => ({
  modalLayout: () => ({ floating: true, region: { x: 0, y: 0, width: 840, height: 900 } }),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  runtime.platform.OS = 'android';
  runtime.show = undefined;
  runtime.layout = undefined;
  runtime.spring = undefined;
  runtime.renderDrawer = false;
  runtime.reduceMotion = false;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

it('omits the blur layer on Android and keeps it on iOS', () => {
  act(() => root.render(<BlurBackdrop />));
  expect(container.querySelector('[data-blur]')).toBeNull();
  runtime.platform.OS = 'ios';
  act(() => root.render(<BlurBackdrop />));
  expect(container.querySelector('[data-blur]')).toBeTruthy();
});

it('only animates when the snap height changes meaningfully', () => {
  function Sheet({ half }: { half: number }) {
    useContextSheetDrag({ heights: { half, full: 800 }, snap: 'half', onSnapChange: vi.fn(), onDismiss: vi.fn() });
    return null;
  }
  act(() => root.render(<Sheet half={400} />));
  act(() => root.render(<Sheet half={400.25} />));
  expect(runtime.timing).not.toHaveBeenCalled();
  act(() => root.render(<Sheet half={450} />));
  expect(runtime.timing).toHaveBeenCalledWith(450, expect.objectContaining({ duration: 180 }));
});

it.each([
  ['floating sheet', <SheetModal visible nativePresentation onRequestClose={vi.fn()} onBackdropPress={vi.fn()}>content</SheetModal>],
  ['home drawer', <HomeChromeDrawer open user={null} onClose={vi.fn()} onOpenSearch={vi.fn()} onOpenAccounts={vi.fn()}
    onOpenDevices={vi.fn()} onOpenSettings={vi.fn()} onLogout={vi.fn()} />],
  ['rename dialog', <RenameDeviceModal visible draft="device" error={null} saving={false}
    onCancel={vi.fn()} onChangeDraft={vi.fn()} onConfirm={vi.fn()} />],
] as const)('requests a refresh rate boost when the %s window appears', (_, element) => {
  act(() => root.render(element));
  expect(runtime.boost).not.toHaveBeenCalled();
  act(() => runtime.show?.());
  expect(runtime.boost).toHaveBeenCalledOnce();
});

it('preserves the dark Android fallback tint under both theme scrims', () => {
  expect(compositeAndroidBlurBackdropColor('dark', 50, lightColors.overlay)).toBe('rgba(33, 33, 33, 0.57425)');
  expect(compositeAndroidBlurBackdropColor('dark', 50, darkColors.overlay)).toBe('rgba(7, 7, 7, 0.63975)');
});

it('composites hex and functional colors, clamps tint strength and passes through unsupported colors', () => {
  expect(compositeAndroidBlurBackdropColor('light', 110, '#ffffff00')).toBe('rgba(249, 249, 249, 0.78)');
  expect(compositeAndroidBlurBackdropColor('light', 50, '#abc')).toBe('rgba(170, 187, 204, 1)');
  expect(compositeAndroidBlurBackdropColor('dark', 50, '#123456')).toBe('rgba(18, 52, 86, 1)');
  expect(compositeAndroidBlurBackdropColor('dark', 50, 'rgb(1,2,3)')).toBe('rgba(1, 2, 3, 1)');
  expect(compositeAndroidBlurBackdropColor('light', -5, 'rgba(1,2,3,.5)')).toBe('rgba(1, 2, 3, 0.5)');
  expect(compositeAndroidBlurBackdropColor('light', 50, 'transparent')).toBe('transparent');
});

function Footer() {
  return <output>{String(useDrawerEntranceSettled())}</output>;
}

function renderDrawer(open: boolean) {
  runtime.renderDrawer = true;
  act(() => root.render(<HomeChromeDrawer open={open} user={null} onClose={vi.fn()} onOpenSearch={vi.fn()}
    onOpenAccounts={vi.fn()} onOpenDevices={vi.fn()} onOpenSettings={vi.fn()} onLogout={vi.fn()} footer={<Footer />} />));
}

it('defers the footer until the opening spring finishes and resets when reopened', () => {
  act(() => root.render(<Footer />));
  expect(container.textContent).toBe('true');
  renderDrawer(true);
  expect(container.textContent).toBe('false');
  act(() => runtime.layout?.());
  act(() => runtime.spring?.(false));
  expect(container.textContent).toBe('false');
  act(() => runtime.spring?.(true));
  expect(container.textContent).toBe('true');
  renderDrawer(false);
  renderDrawer(true);
  expect(container.textContent).toBe('false');
});

it('allows the footer immediately with reduced motion', () => {
  runtime.reduceMotion = true;
  renderDrawer(true);
  expect(container.textContent).toBe('true');
});
