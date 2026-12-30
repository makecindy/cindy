// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SheetModal, type SheetModalProps } from '@/session/SheetModal';

const runtime = vi.hoisted(() => ({
  platform: { OS: 'android' }, avoiding: '', width: 390, height: 800, divided: false, hide: vi.fn<() => Promise<void>>(), finishFade: undefined as (() => void) | undefined,
}));
const insets = { top: 0, bottom: 0, left: 0, right: 0 };
vi.mock('react-native', () => {
  const View = ({ children }: any) => <div>{children}</div>;
  return {
    Platform: runtime.platform, View, Pressable: () => null,
    KeyboardAvoidingView: ({ children, enabled, behavior }: any) => {
      runtime.avoiding = `${enabled ? 'on' : 'off'} ${behavior}`;
      return <div>{children}</div>;
    },
    StyleSheet: { create: (s: unknown) => s },
    useWindowDimensions: () => ({ width: runtime.width, height: runtime.height }),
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
  useAdaptiveWindow: () => ({
    width: runtime.width, height: runtime.height, insets, barEdge: 'none',
    regions: runtime.divided ? [{ kind: 'division', x: runtime.width / 2, y: 0, width: 0, height: runtime.height }] : [],
  }),
  PaneViewportProvider: ({ children }: any) => children, FloatingSheetContext: React.createContext(false),
}));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: any) => children }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}), useTheme: () => ({ colors: {}, mode: 'light' }) }));

let dom: HTMLDivElement;
let root: Root;
let finishHide: (() => void) | undefined;
const frames = new Map<number, FrameRequestCallback>();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let next = 0;
  frames.clear();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frames.set(++next, fn); return next; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  Object.assign(runtime, { avoiding: '', width: 390, height: 800, divided: false, finishFade: undefined });
  runtime.platform.OS = 'android';
  finishHide = undefined;
  runtime.hide.mockReset().mockImplementation(() => new Promise(resolve => { finishHide = resolve; }));
  dom = document.createElement('div');
  root = createRoot(dom);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

function NameField() {
  const [name, setName] = useState('');
  return <><input value={name} readOnly /><button onClick={() => setName(value => value + 'tag')}>type</button></>;
}
const onClosed = vi.fn();
const render = (visible = true, nativePresentation = true) => act(() => root.render(
  <SheetModal visible={visible} nativePresentation={nativePresentation} onClosed={onClosed} onRequestClose={vi.fn()} onBackdropPress={vi.fn()}><NameField /></SheetModal>,
));
const resize = (width: number, height = 800, divided = false, visible = true) => { Object.assign(runtime, { width, height, divided }); render(visible); };
const typeName = () => act(() => dom.querySelector('button')!.click());
const name = () => dom.querySelector('input')?.value;
const host = () => dom.querySelector('[data-testid="native-host"]') ? 'native' : dom.querySelector('[data-testid="floating-host"]') ? 'floating' : null;
const finishClosing = async () => {
  await act(async () => { finishHide?.(); runtime.finishFade?.(); });
  act(() => { for (const fn of frames.values()) fn(0); frames.clear(); });
};

it.each([
  ['unfolded', 390, 820, 'native', 'floating'],
  ['folded', 820, 390, 'floating', 'native'],
] as const)('keeps unsaved text while the phone is %s and chooses again at the next opening', async (_name, before, after, first, next) => {
  onClosed.mockReset();
  resize(before);
  expect(host()).toBe(first);
  typeName();
  resize(after);
  expect(name()).toBe('tag');
  typeName();
  resize(before);
  resize(after);
  expect(name()).toBe('tagtag');
  expect(host()).toBe(first);
  expect(onClosed).not.toHaveBeenCalled();
  render(false);
  expect(host()).toBe(first);
  await finishClosing();
  expect(host()).toBeNull();
  expect(onClosed).toHaveBeenCalledOnce();
  render(true);
  expect(host()).toBe(next);
  expect(name()).toBe('');
});

it.each([
  ['unfolds', 390, 820, 'native', 'floating'],
  ['folds', 820, 390, 'floating', 'native'],
] as const)('finishes closing in the same host when the phone %s midway', async (_name, before, after, first, next) => {
  onClosed.mockReset();
  resize(before);
  typeName();
  render(false);
  resize(1210 - before, 800, true, false);
  expect(host()).toBe(first);
  resize(after, 800, false, false);
  expect(host()).toBe(first);
  expect(name()).toBe('tag');
  expect(onClosed).not.toHaveBeenCalled();
  await finishClosing();
  expect(host()).toBeNull();
  expect(onClosed).toHaveBeenCalledOnce();
  render(true);
  expect(host()).toBe(next);
  await finishClosing();
  expect(onClosed).toHaveBeenCalledOnce();
});

it.each([390, 820])('keeps unsaved text while a half-open hinge divides a %s wide window', width => {
  resize(width);
  const first = host();
  typeName();
  resize(width, 800, true);
  expect(name()).toBe('tag');
  resize(1210 - width, 800, true);
  resize(1210 - width);
  expect(name()).toBe('tag');
  expect(host()).toBe(first);
});

it('keeps unsaved text when the phone is rotated', () => {
  resize(390, 580);
  typeName();
  resize(580, 390);
  resize(390, 580);
  expect(name()).toBe('tag');
});

it('opens above a divided window in the floating host', () => {
  resize(390, 800, true);
  expect(host()).toBe('floating');
});

it('follows a page that asks for the other host while open', () => {
  render();
  expect(host()).toBe('native');
  render(true, false);
  expect(host()).toBe('floating');
});

const renderForm = (props: Partial<SheetModalProps> = {}) => act(() => root.render(
  <SheetModal visible nativePresentation keyboardAvoiding onRequestClose={vi.fn()} onBackdropPress={vi.fn()} {...props}><NameField /></SheetModal>,
));

it('makes room for the keyboard once a sheet opened on the unfolded phone is folded', () => {
  runtime.width = 820;
  renderForm();
  expect(runtime.avoiding).toMatch(/^off/);
  typeName();
  runtime.width = 390;
  renderForm();
  expect(host()).toBe('floating');
  expect(runtime.avoiding).toBe('on padding');
  expect(name()).toBe('tag');
  runtime.width = 820;
  renderForm();
  expect(runtime.avoiding).toMatch(/^off/);
});

it.each<[string, 'android' | 'ios', Partial<SheetModalProps>, string]>([
  ['a sheet that chose its own way', 'android', { keyboardAvoidingBehavior: 'height' }, 'off height'],
  ['a sheet that never uses the native host', 'android', { nativePresentation: false }, 'off undefined'],
  ['a sheet without a text field', 'android', { keyboardAvoiding: false }, 'off'],
  ['iOS', 'ios', {}, 'on undefined'],
])('leaves the keyboard handling of %s alone', (_name, os, props, expected) => {
  runtime.platform.OS = os;
  runtime.width = 820;
  renderForm(props);
  runtime.width = 390;
  renderForm(props);
  expect(host()).toBe('floating');
  expect(runtime.avoiding).toContain(expected);
});
