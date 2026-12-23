// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MessageActionSheet } from '@/session/MessageActionSheet';

const runtime = vi.hoisted(() => ({
  width: 390, hide: vi.fn<() => Promise<void>>(), finishFade: undefined as (() => void) | undefined,
}));
const insets = { top: 0, bottom: 0, left: 0, right: 0 };
vi.mock('react-native', () => {
  const View = ({ children, testID }: any) => <div data-testid={testID}>{children}</div>;
  return {
    Platform: { OS: 'android' }, View, KeyboardAvoidingView: View, StyleSheet: { create: (s: unknown) => s },
    useWindowDimensions: () => ({ width: runtime.width, height: 800 }),
    Pressable: ({ children, testID, onPress, disabled }: any) => <button data-testid={testID} onClick={onPress} disabled={disabled}>{children}</button>,
    Modal: ({ children, visible }: any) => visible ? <div data-testid="floating-host">{children}</div> : null,
    Animated: { Value: class { interpolate() { return 0; } }, View, timing: (_: unknown, { toValue }: any) => ({
      start: (done?: (r: { finished: boolean }) => void) => { if (toValue === 0 && done) runtime.finishFade = () => done({ finished: true }); },
    }) }, Easing: { bezier: () => (v: number) => v },
  };
});
vi.mock('@expo/ui/jetpack-compose', () => {
  const Wrapper = ({ children }: any) => children;
  return { Host: Wrapper, RNHostView: Wrapper, ModalBottomSheet: ({ ref, children }: any) => {
    React.useImperativeHandle(ref, () => ({ hide: runtime.hide, expand: async () => {} }), []);
    return <div data-testid="native-host">{children}</div>;
  } };
});
vi.mock('@/session/NativeBottomSheet', () => import('@/session/NativeBottomSheet.android'));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: runtime.width, height: 800, insets, regions: [], barEdge: 'none' }),
  PaneViewportProvider: ({ children }: any) => children, FloatingSheetContext: React.createContext(false),
}));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: any) => children }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => insets }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => <span>{children}</span> }));
vi.mock('@/theme', async () => ({
  ...(await import('@/theme/tokens')), useThemedStyles: () => ({}), useTheme: () => ({ colors: {}, mode: 'light' }),
}));
vi.mock('lucide-react-native', () => Object.fromEntries(['Link2','MessageSquarePlus','Pencil','Trash2','Undo2','Square','Volume2'].map(key => [key, () => null])));

afterEach(() => vi.unstubAllGlobals());
it.each([
  [390, 820, 'selected'], [820, 390, 'selected'],
  [390, 820, 'cancel'], [820, 390, 'cancel'],
  [390, 820, 'reopen'], [820, 390, 'reopen'],
] as const)('handles Android sheet resize from %s to %s during dismissal (%s)', async (before, after, operation) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++next, fn); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  runtime.width = before;
  runtime.finishFade = undefined;
  let endNative: (() => void) | undefined;
  runtime.hide.mockReset().mockImplementation(() => new Promise(resolve => { endNative = resolve; }));
  const onAction = vi.fn();
  function Host() {
    const [open, setOpen] = useState(true);
    return <><button data-testid="reopen" onClick={() => setOpen(true)}>Open</button>
      <MessageActionSheet visible={open} items={[{ id: 'copy-link', label: 'Copy link', image: 'link' }]} onClose={() => setOpen(false)} onAction={onAction} /></>;
  }
  const dom = document.createElement('div'), root = createRoot(dom);
  const button = (id: string) => dom.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  try {
    act(() => root.render(<Host />));
    act(() => button(operation === 'cancel' ? 'message.actions.cancel' : 'message.actions.copy-link').click());
    expect(onAction).not.toHaveBeenCalled();
    const finish = before < 600 ? endNative : runtime.finishFade;
    expect(finish).toBeTypeOf('function');
    runtime.width = after;
    act(() => root.render(<Host />));
    if (operation === 'reopen') act(() => button('reopen').click());
    await act(async () => { finish!(); });
    act(() => { for (const fn of frames.values()) fn(0); frames.clear(); });
    if (operation === 'selected') expect(onAction).toHaveBeenCalledExactlyOnceWith('copy-link');
    else expect(onAction).not.toHaveBeenCalled();
    if (operation !== 'reopen') act(() => button('reopen').click());
    expect(button(after < 600 ? 'native-host' : 'floating-host')).not.toBeNull();
  } finally { act(() => root.unmount()); }
});
