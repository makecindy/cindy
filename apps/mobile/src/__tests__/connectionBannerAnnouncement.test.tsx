// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { ConnectionNoticeOverlay, ConnectionNoticeProvider } from '@/components/ConnectionNoticeOverlay';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { i18n } from '@/i18n';

const announce = vi.hoisted(() => vi.fn());
const focus = vi.hoisted(() => ({ run: null as (() => () => void) | null, blur: null as (() => void) | null }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useFocusEffect: (effect: () => () => void) => useEffect(() => {
      focus.run = effect;
      focus.blur = effect();
      return () => { focus.blur?.(); focus.blur = null; focus.run = null; };
    }, [effect]),
  };
});
type LayoutHost = { measureLayout(host: unknown, done: (x: number, y: number, width: number) => void): void };
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({ children, testID, ref }: { children?: ReactNode; testID?: string; ref?: { current: LayoutHost | null } }) => createElement('div', {
    'data-testid': testID,
    ref: (element: HTMLDivElement | null) => {
      if (!ref) return;
      ref.current = element && Object.assign(element, {
        measureLayout: (_host: unknown, done: (x: number, y: number, width: number) => void) => done(0, 0, 358),
      });
    },
  }, children);
  return {
    AccessibilityInfo: { announceForAccessibility: announce },
    ActivityIndicator: () => null,
    StyleSheet: { create: (styles: unknown) => styles },
    View: view,
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
  };
});
vi.mock('lucide-react-native', () => ({ LoaderCircle: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID: string }) => createElement('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { onPress(): void; testID: string } }) =>
    createElement('button', { onClick: action.onPress, 'data-testid': action.testID }),
  StatusDot: () => null,
}));
vi.mock('@/theme', () => ({ fontWeight: {}, useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  localNetworkStore.update();
  announce.mockClear();
  await i18n.changeLanguage('zh-CN');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

const base = { status: 'online' as const, loading: false, error: null, lastSyncedAt: null, onSync: () => {} };
const failed = { error: '[INTERNAL] history query failed', requestErrorAutoRecovering: false };
function present(children: ReactNode) {
  act(() => root.render(createElement(ConnectionNoticeProvider, null, children)));
}
function show(props: Partial<ComponentProps<typeof ConnectionBanner>> = {}) {
  present(createElement(ConnectionBanner, { ...base, ...props }));
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const node = (testID: string) => container.querySelector(`[data-testid="${testID}"]`);
const shownMessage = () => `${node('connection.title')?.textContent}. ${node('connection.copy')?.textContent}`;

it('announces the shown title and copy once the banner is revealed, and stays quiet on unrelated re-renders', () => {
  show({ cachedOnly: true });
  advance(2_999);
  expect(node('connection.banner')).toBeNull();
  expect(announce).not.toHaveBeenCalled();
  advance(1);
  expect(node('connection.banner')).not.toBeNull();
  expect(announce).toHaveBeenCalledTimes(1);
  expect(announce).toHaveBeenCalledWith(shownMessage());
  show({ cachedOnly: true, loading: true, onSync: vi.fn() });
  advance(5_000);
  show({ cachedOnly: true });
  expect(node('connection.banner')).not.toBeNull();
  expect(announce).toHaveBeenCalledTimes(1);
});

it('announces again when the shown message changes while the banner stays up', () => {
  show({ cachedOnly: true });
  advance(3_000);
  expect(announce).toHaveBeenCalledTimes(1);
  const first = announce.mock.calls[0][0];
  show(failed);
  expect(node('connection.banner')).not.toBeNull();
  expect(announce).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith(shownMessage());
  expect(announce.mock.calls[1][0]).not.toBe(first);
});

it('stays silent while its screen is covered and speaks again once the notice is shown again', () => {
  show({ cachedOnly: true });
  advance(3_000);
  expect(announce).toHaveBeenCalledTimes(1);
  act(() => focus.blur!());
  expect(node('connection.banner')).toBeNull();
  show(failed);
  expect(node('connection.banner')).toBeNull();
  expect(announce).toHaveBeenCalledTimes(1);
  act(() => { focus.blur = focus.run!(); });
  expect(node('connection.banner')).not.toBeNull();
  expect(announce).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith(shownMessage());
});

it('announces nothing while the phone itself is offline, matching the banner that stays hidden', () => {
  act(() => localNetworkStore.update({ type: 'NONE', isConnected: false }));
  show({ cachedOnly: true });
  advance(3_000);
  show({ status: 'stopped', issue: { kind: 'auth-failed', at: 1 } });
  advance(3_000);
  expect(node('connection.banner')).toBeNull();
  expect(announce).not.toHaveBeenCalled();
});

it('keeps overlays without an announcement silent and says nothing when the banner leaves', () => {
  present(createElement(ConnectionNoticeOverlay, null, createElement('span', null, 'syncing')));
  expect(container.textContent).toBe('syncing');
  expect(announce).not.toHaveBeenCalled();
  show({ cachedOnly: true });
  advance(3_000);
  expect(announce).toHaveBeenCalledTimes(1);
  act(() => localNetworkStore.update({ type: 'NONE', isConnected: false }));
  expect(node('connection.banner')).toBeNull();
  expect(announce).toHaveBeenCalledTimes(1);
});
