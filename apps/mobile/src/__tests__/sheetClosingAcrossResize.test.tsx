// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { SheetModal } from '@/session/SheetModal';
import { SideChatsSheet } from '@/session/SideChatsSheet';
import type { RemoteSession } from '@/session/types';

const boundary = vi.hoisted(() => ({
  os: 'android',
  size: { width: 420, height: 760, scale: 2, fontScale: 1 },
  native: [] as (() => void)[],
  compatible: [] as (() => void)[],
  frames: new Map<number, FrameRequestCallback>(),
  nextFrame: 0,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Animated: {
    Value: class { interpolate() { return 0; } },
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    timing: (_value: unknown, options: { toValue: number }) => ({
      start: (finish?: (result: { finished: boolean }) => void) => {
        if (options.toValue === 0 && finish) boundary.compatible.push(() => finish({ finished: true }));
      },
    }),
  },
  Easing: { bezier: () => (n: number) => n },
  Platform: { get OS() { return boundary.os; } },
  StyleSheet: { create: (styles: unknown) => styles },
  Modal: ({ visible, onRequestClose, children }: {
    visible: boolean; onRequestClose(): void; children: ReactNode;
  }) => visible ? <div data-host="compatible"><button data-testid="system-back" onClick={onRequestClose} />{children}</div> : null,
  Pressable: ({ onPress, children, testID, disabled }: {
    onPress(): void; children: ReactNode; testID?: string; disabled?: boolean;
  }) => <button onClick={onPress} data-testid={testID} disabled={disabled}>{children}</button>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => boundary.size,
}));
vi.mock('@/session/NativeBottomSheet', async () => await import('@/session/NativeBottomSheet.android'));
vi.mock('@expo/ui/jetpack-compose', async () => {
  const React = await import('react');
  return {
    Host: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    RNHostView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    ModalBottomSheet: React.forwardRef(({ children, onDismissRequest }: {
      children: ReactNode; onDismissRequest(): void;
    }, ref) => {
      React.useImperativeHandle(ref, () => ({
        hide: () => new Promise<void>(resolve => boundary.native.push(resolve)),
        expand: () => Promise.resolve(),
      }), []);
      return <div data-host="native"><button data-testid="system-back" onClick={onDismissRequest} />{children}</div>;
    }),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const React = await import('react');
  return {
    SafeAreaInsetsContext: React.createContext(null),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('lucide-react-native', () => ({ X: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: {
    testID?: string; label: string; disabled?: boolean; onPress(): void;
  } }) => <button data-testid={action.testID} disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
}));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/SessionDetailsNative', () => ({ SessionDetailsNative: () => null, SessionDetailsNativeActions: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/session/nativeModalPresentation', () => ({
  useNativeSheetPresentation: () => ({ markShown() {}, markDismissed() {}, markCloseRequested() {} }),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/theme', () => ({
  iconSize: {}, iconStroke: {}, fontWeight: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {}, mode: 'light' }),
  useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/theme/tokens', () => ({
  motionEasing: { out: [0, 0, 1, 1], in: [0, 0, 1, 1] },
  motionDuration: { enter: 1, exit: 1 }, navigationChrome: {}, spacing: {},
}));

const parent = { id: 'parent', status: 'active' } as RemoteSession;
const child = { id: 'child', status: 'active', source: 'side-chat', parentSessionId: parent.id } as RemoteSession;
const maker = { listSideChats: async () => [child], getSession: async (id: string) => id === parent.id ? parent : child };
const onSelect = vi.fn();
const onClosed = vi.fn();
const commitCurrentClose = vi.fn();
const onCloseSideChat = async (_row: RemoteSession, options?: { deferCommit?: (commit: () => void) => void }) => {
  options?.deferCommit?.(commitCurrentClose);
  return 'closed' as const;
};
let root: Root;
let host: HTMLDivElement;
let rootMounted: boolean;

function Scenario({ plain = false, currentChild = false, retainHost = false }: {
  plain?: boolean; currentChild?: boolean; retainHost?: boolean;
}) {
  const [open, setOpen] = useState(true);
  return <>
    <button data-testid="reopen" onClick={() => setOpen(true)} />
    {plain
      ? <SheetModal nativePresentation retainAndroidHostOnClose={retainHost} visible={open} onClosed={onClosed}
          onRequestClose={() => setOpen(false)} onBackdropPress={() => setOpen(false)}>
          <span>content</span>
        </SheetModal>
      : <SideChatsSheet visible={open} session={currentChild ? child : parent}
          maker={maker} onClose={() => setOpen(false)} onCreate={async () => null}
          onCloseSideChat={currentChild ? onCloseSideChat : undefined} onSelect={onSelect} />}
  </>;
}
type WindowSize = readonly [number, number];
const narrow = [420, 760] as const;
const wide = [840, 420] as const;

async function render(size: WindowSize, options: { route?: string; plain?: boolean; hinge?: boolean; currentChild?: boolean; retainHost?: boolean } = {}) {
  const [width, height] = size;
  boundary.size = { ...boundary.size, width, height };
  const geometry: WindowGeometry = {
    width, height, insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularWidth: width >= 600, regularHeight: height >= 600, barEdge: 'none', reservedRegionsSupported: true,
    regions: options.hinge ? [{ x: 0, y: 375, width, height: 10, kind: 'division' }] : [],
  };
  await act(async () => root.render(
    <GeometryContext.Provider value={geometry}><Scenario key={options.route} plain={options.plain} currentChild={options.currentChild} retainHost={options.retainHost} /></GeometryContext.Provider>,
  ));
}
const activeHost = () => host.querySelector('[data-host]')?.getAttribute('data-host');
async function press(id: string) {
  const button = host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(!!button).toBe(true);
  await act(async () => button!.click());
}
function finishFrames() {
  act(() => {
    const callbacks = [...boundary.frames.values()];
    boundary.frames.clear();
    callbacks.forEach(callback => callback(0));
  });
}
async function finishDismissal() {
  const complete = [...boundary.native.splice(0), ...boundary.compatible.splice(0)];
  await act(async () => {
    for (const finish of complete) { finish(); finish(); }
  });
  finishFrames();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++boundary.nextFrame; boundary.frames.set(id, callback); return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { boundary.frames.delete(id); });
  boundary.os = 'android';
  boundary.native.length = boundary.compatible.length = 0;
  boundary.frames.clear();
  onSelect.mockClear(); onClosed.mockClear(); commitCurrentClose.mockClear();
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host); rootMounted = true;
});
afterEach(() => {
  if (rootMounted) act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('delivers a chosen Android side chat after native dismissal crosses into short split view', async () => {
  await render(narrow);
  expect(activeHost()).toBe('native');
  await press('session.sideChat.open.child');
  expect(onSelect.mock.calls).toEqual([]);
  await render(wide);
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([[child]]);
  expect(activeHost()).toBe(undefined);
});

it('delivers a chosen Android side chat after compatible dismissal crosses into the native host size', async () => {
  await render(wide);
  expect(activeHost()).toBe('compatible');
  await press('session.sideChat.open.child');
  await render(narrow);
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([[child]]);
});

it('retains the closing host when a hinge appears without changing Android window size', async () => {
  await render(narrow);
  await press('session.sideChat.open.child');
  await render(narrow, { hinge: true });
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([[child]]);
  await press('reopen');
  expect(activeHost()).toBe('compatible');
});

it('delivers one real cancel completion even after Android resize and a repeated close signal', async () => {
  await render(wide, { plain: true, retainHost: true });
  await press('system-back');
  await render(narrow, { plain: true, retainHost: true });
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([[]]);
  expect(onSelect.mock.calls).toEqual([]);
});

it('commits closing the current Android side chat exactly once after the presentation switches', async () => {
  await render(wide, { currentChild: true });
  await press('session.sideChat.close.child');
  expect(commitCurrentClose.mock.calls).toEqual([]);
  await render(narrow, { currentChild: true });
  await finishDismissal();
  expect(commitCurrentClose.mock.calls).toEqual([[]]);
  expect(onSelect.mock.calls).toEqual([]);
});

it('does not select on a genuine Android cancel even when the viewport resizes', async () => {
  await render(narrow);
  await press('system-back');
  await render(wide);
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([]);
  expect(activeHost()).toBe(undefined);
});

it('a rapid reopen uses the new host, ignores the old exit, and allows a fresh selection', async () => {
  await render(narrow);
  await press('session.sideChat.open.child');
  await render(wide);
  await press('reopen');
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([]);
  expect(activeHost()).toBe('compatible');
  await press('session.sideChat.open.child');
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([[child]]);
});

it('does not deliver navigation from a previous Android task after its sheet unmounts', async () => {
  await render(narrow, { route: 'first' });
  await press('session.sideChat.open.child');
  await render(wide, { route: 'another' });
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([]);
  expect(activeHost()).toBe('compatible');
  act(() => root.unmount());
  rootMounted = false;
  await finishDismissal();
  expect(onSelect.mock.calls).toEqual([]);
});

it('still selects the compatible presentation immediately when an open Android sheet resizes', async () => {
  await render(narrow, { plain: true });
  expect(activeHost()).toBe('native');
  await render(wide, { plain: true });
  expect(activeHost()).toBe('compatible');
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([]);
});

it('does not change presentation behavior for Android callers without the explicit opt-in', async () => {
  await render(narrow, { plain: true });
  await press('system-back');
  await render(wide, { plain: true });
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([]);
  await press('reopen');
  expect(activeHost()).toBe('compatible');
  await press('system-back');
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([[]]);
});

it('does not change the existing compatible sheet dismissal on iOS', async () => {
  boundary.os = 'ios';
  await render(narrow, { plain: true });
  expect(activeHost()).toBe('compatible');
  await press('system-back');
  await render(wide, { plain: true });
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([[]]);
  expect(boundary.native).toEqual([]);
});

async function renderControlled(size: WindowSize, visible: boolean, callback?: () => void) {
  const [width, height] = size;
  boundary.size = { ...boundary.size, width, height };
  const geometry: WindowGeometry = {
    width, height, insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularWidth: width >= 600, regularHeight: height >= 600, barEdge: 'none',
    reservedRegionsSupported: true, regions: [],
  };
  await act(async () => root.render(
    <GeometryContext.Provider value={geometry}>
      <SheetModal nativePresentation retainAndroidHostOnClose visible={visible} onClosed={callback}
        onRequestClose={() => {}} onBackdropPress={() => {}}><span>controlled</span></SheetModal>
    </GeometryContext.Provider>,
  ));
}

it('accepts an initially hidden callback-free mount and records the first subsequent visible host', async () => {
  await renderControlled(narrow, false);
  await renderControlled(wide, false);
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([]);
  expect(activeHost()).toBe(undefined);
  await renderControlled(wide, true, onClosed);
  expect(activeHost()).toBe('compatible');
  await renderControlled(narrow, false, onClosed);
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([[]]);
});

it('keeps the native callback alive between hide resolution and its scheduled frame across resize', async () => {
  await renderControlled(narrow, true, onClosed);
  await renderControlled(narrow, false, onClosed);
  await act(async () => { for (const finish of boundary.native.splice(0)) finish(); });
  expect(boundary.frames.size).toBe(1);
  expect(onClosed.mock.calls).toEqual([]);
  await renderControlled(wide, false, onClosed);
  finishFrames();
  expect(onClosed.mock.calls).toEqual([[]]);
  await renderControlled(narrow, false, onClosed);
  await renderControlled(wide, false, onClosed);
  await finishDismissal();
  expect(onClosed.mock.calls).toEqual([[]]);
  await renderControlled(wide, true, onClosed);
  expect(activeHost()).toBe('compatible');
});
