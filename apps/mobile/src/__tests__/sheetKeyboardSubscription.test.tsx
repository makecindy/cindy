// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SheetModal } from '@/session/SheetModal';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  reduceMotion: false as boolean | null,
  transition: vi.fn(),
  keyboard: vi.fn((enabled: boolean) => ({ height: enabled ? 300 : 0 })),
  finish: undefined as undefined | ((result: { finished: boolean }) => void),
  onShow: undefined as undefined | (() => void),
}));
vi.mock('react-native', () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View, KeyboardAvoidingView: View, Pressable: View,
    Modal: ({ visible, children, onShow }: { visible: boolean; children: ReactNode; onShow: () => void }) => {
      native.onShow = onShow;
      return visible ? <div>{children}</div> : null;
    },
    Platform: native.platform,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    StyleSheet: { absoluteFill: {} },
    Easing: { bezier: () => 0 },
    Animated: {
      View,
      Value: class {
        constructor(public value: number) {}
        interpolate() { return 0; }
      },
      timing: (progress: { value: number }, options: { toValue: number; duration: number }) => ({
        start: (finish: typeof native.finish) => {
          native.transition(progress.value, options.toValue, options.duration);
          native.finish = finish;
        },
      }),
    },
  };
});
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: native.keyboard }));
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => native.reduceMotion }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ height: 844, width: 390, regions: [], barEdge: 'none', insets: { left: 0, right: 0 } }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
  FloatingSheetContext: { Provider: ({ children }: { children: ReactNode }) => children },
}));
vi.mock('@/platform/modalLayout', () => ({ modalLayout: () => ({ region: { x: 0, y: 0, width: 390, height: 844 }, floating: false }) }));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = 'ios';
  native.reduceMotion = false;
  native.transition.mockClear();
  native.keyboard.mockClear();
  native.finish = undefined;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));
function render(visible: boolean, keyboardAvoiding = true) {
  act(() => root.render(<SheetModal visible={visible} keyboardAvoiding={keyboardAvoiding}
    onRequestClose={() => {}} onBackdropPress={() => {}}>content</SheetModal>));
}
function enabled() { return native.keyboard.mock.calls.at(-1)?.[0]; }

it.each([false, true, null])('presents a lazily mounted Android sheet with reduce motion %s', reduceMotion => {
  native.platform.OS = 'android';
  native.reduceMotion = reduceMotion;
  render(true);
  expect(native.transition).not.toHaveBeenCalled();
  act(() => native.onShow?.());
  const [from, to, duration] = native.transition.mock.calls[0];
  expect(to).toBe(1);
  if (reduceMotion === false) {
    expect(from).toBe(0);
    expect(duration).toBeGreaterThan(0);
  } else {
    expect(from).toBe(1);
    expect(duration).toBe(0);
  }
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
