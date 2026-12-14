// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SheetModal } from '@/session/SheetModal';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  keyboard: vi.fn((enabled: boolean) => ({ height: enabled ? 300 : 0 })),
  finish: undefined as undefined | ((result: { finished: boolean }) => void),
  onShow: undefined as undefined | (() => void),
  dialogLayout: undefined as undefined | ((event: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } }) => void),
  panel: undefined as undefined | { top: number; height: number },
  showNativeSheet: vi.fn(),
  window: { width: 390, height: 844 },
}));
vi.mock('react-native', () => {
  const View = ({ children, style, pointerEvents }: { children?: ReactNode; style?: unknown; pointerEvents?: string }) => {
    if (pointerEvents === 'box-none' && style && typeof style === 'object'
      && 'position' in style && style.position === 'absolute'
      && 'top' in style && typeof style.top === 'number'
      && 'height' in style && typeof style.height === 'number') {
      native.panel = { top: style.top, height: style.height };
    }
    return <div>{children}</div>;
  };
  return {
    View, KeyboardAvoidingView: View, Pressable: View,
    Modal: ({ visible, children, onShow }: { visible: boolean; children: ReactNode; onShow: () => void }) => {
      native.onShow = onShow;
      return visible ? <div>{children}</div> : null;
    },
    Platform: native.platform,
    useWindowDimensions: () => native.window,
    StyleSheet: { absoluteFill: {} },
    Easing: { bezier: () => 0 },
    Animated: {
      View,
      Value: class { interpolate() { return 0; } },
      timing: () => ({ start: (finish: typeof native.finish) => { native.finish = finish; } }),
    },
  };
});
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: native.keyboard }));
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => { native.showNativeSheet(); return null; } }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ ...native.window, regularWidth: native.window.width >= 600, regularHeight: native.window.height >= 600,
    regions: [], barEdge: 'none', reservedRegionsSupported: false, insets: { top: 0, right: 0, bottom: 0, left: 0 } }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
  FloatingSheetContext: { Provider: ({ children }: { children: ReactNode }) => children },
}));
vi.mock('@/platform/gestureHandler', () => ({
  GestureHandlerRootView: ({ children, onLayout }: { children: ReactNode; onLayout?: typeof native.dialogLayout }) => {
    native.dialogLayout = onLayout;
    return children;
  },
}));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = 'ios';
  native.keyboard.mockClear();
  native.finish = undefined;
  native.window = { width: 390, height: 844 };
  native.panel = undefined;
  native.dialogLayout = undefined;
  native.showNativeSheet.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));
function render(visible: boolean, keyboardAvoiding = true) {
  act(() => root.render(<SheetModal visible={visible} keyboardAvoiding={keyboardAvoiding}
    onRequestClose={() => {}} onBackdropPress={() => {}}>content</SheetModal>));
}
function enabled() { return native.keyboard.mock.calls.at(-1)?.[0]; }

function resizeAndroidDialog(width: number, height: number) {
  act(() => native.dialogLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width, height } } }));
}

function panelBottom() {
  return native.panel ? native.panel.top + native.panel.height : undefined;
}

it('keeps an Android tablet form above a keyboard that resizes only the dialog', () => {
  native.platform.OS = 'android';
  native.window = { width: 1024, height: 760 };
  render(true);
  const originalBottom = panelBottom()!;
  expect(originalBottom).toBeGreaterThan(440);

  resizeAndroidDialog(1024, 440);
  expect(panelBottom()).toBeLessThanOrEqual(440);
  expect(native.panel?.height).toBeGreaterThan(0);
  expect(enabled()).toBe(false);

  const resizedBottom = panelBottom();
  native.window = { width: 1024, height: 440 };
  render(true);
  expect(panelBottom()).toBe(resizedBottom); // Do not subtract twice when both windows resize.

  native.window = { width: 1024, height: 760 };
  render(true);
  resizeAndroidDialog(1024, 760);
  expect(panelBottom()).toBe(originalBottom);
});

it('uses the resized Android split-window dialog, not a measurement from before rotation', () => {
  native.platform.OS = 'android';
  native.window = { width: 1000, height: 720 };
  render(true);
  resizeAndroidDialog(1000, 390);
  expect(panelBottom()).toBeLessThanOrEqual(390);

  native.window = { width: 680, height: 990 };
  render(true);
  expect(panelBottom()).toBeGreaterThan(570);
  resizeAndroidDialog(680, 570);
  expect(panelBottom()).toBeLessThanOrEqual(570);
});

it('leaves the compact Android bottom sheet and iOS floating keyboard handling alone', () => {
  native.platform.OS = 'android';
  render(true);
  expect(native.panel).toBeUndefined();
  expect(native.dialogLayout).toBeUndefined();
  expect(enabled()).toBe(false);
  native.showNativeSheet.mockClear();
  act(() => root.render(<SheetModal visible nativePresentation keyboardAvoiding
    onRequestClose={() => {}} onBackdropPress={() => {}}>form</SheetModal>));
  expect(native.showNativeSheet).toHaveBeenCalledOnce();

  native.platform.OS = 'ios';
  native.window = { width: 1024, height: 760 };
  render(true);
  expect(enabled()).toBe(true);
  expect(panelBottom()).toBeLessThanOrEqual(460);
  expect(native.dialogLayout).toBeUndefined();
});

it('subscribes only for an avoiding sheet, through closing and rapid reopening', () => {
  render(false);
  expect(enabled()).toBe(false);
  render(true);
  expect(enabled()).toBe(true);
  render(false);
  expect(enabled()).toBe(true);
  const oldFinish = native.finish;
  render(true);
  act(() => oldFinish?.({ finished: true }));
  expect(enabled()).toBe(true);
  render(false);
  act(() => native.finish?.({ finished: true }));
  expect(enabled()).toBe(false);
});

it('never subscribes action-only sheets or Android native-resize sheets', () => {
  render(true, false);
  expect(enabled()).toBe(false);
  native.platform.OS = 'android';
  render(true);
  expect(enabled()).toBe(false);
});

it('waits for the Android dialog to show before requesting form focus', () => {
  native.platform.OS = 'android';
  const focus = vi.fn();
  act(() => root.render(<SheetModal visible onShow={focus}
    onRequestClose={() => {}} onBackdropPress={() => {}}>form</SheetModal>));
  expect(focus).not.toHaveBeenCalled();
  act(() => native.onShow?.());
  expect(focus).toHaveBeenCalledOnce();
});
