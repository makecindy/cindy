// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { registerMobileDeviceRejoin } from '@/device-link/deviceRejoin';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import type { DeviceLinkStatus } from '@cindy/device-link';

vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('react-native', () => ({
  Alert: { alert: () => {} },
  ActivityIndicator: () => null,
  View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@/components/ConnectionNoticeOverlay', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ConnectionNoticeOverlay')>(),
  ConnectionNoticeOverlay: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('lucide-react-native', () => ({ LoaderCircle: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children: ReactNode; testID: string }) => createElement('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { onPress(): void; testID: string } }) =>
    createElement('button', { onClick: action.onPress, 'data-testid': action.testID }),
  StatusDot: () => null,
}));
vi.mock('@/theme', () => ({ fontWeight: {}, useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));

let root: Root;
let container: HTMLDivElement;
let visible = false;
beforeEach(async () => {
  localNetworkStore.update();
  await i18n.changeLanguage('zh-CN');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });
function Probe({ status, error, issue, unresponsive }: {
  status: DeviceLinkStatus; recovery?: 'syncing' | 'recovered'; error?: string;
  issue?: { kind: 'auth-failed' | 'device-removed' | 'replaced' | 'too-many-connections' | 'version-mismatch' | 'unstable'; at: number } | null;
  unresponsive?: boolean;
}) {
  const active = useShowConnectionBanner(status, error ?? null, issue ?? null, unresponsive);
  visible = useDelayedConnectionNotice(active);
  return null;
}
function render(
  status: DeviceLinkStatus,
  recovery?: 'syncing' | 'recovered',
  error?: string,
  unresponsive?: boolean,
  issue?: { kind: 'auth-failed' | 'device-removed' | 'replaced' | 'too-many-connections' | 'version-mismatch' | 'unstable'; at: number } | null,
) {
  act(() => root.render(createElement(Probe, { status, recovery, error, unresponsive, issue })));
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

function banner(status: DeviceLinkStatus, cachedOnly = false, deviceUnresponsive = false) {
  act(() => root.render(createElement(ConnectionBanner, {
    status, cachedOnly, deviceUnresponsive, loading: false, error: null,
    lastSyncedAt: null, onSync: () => {},
  })));
  advance(3_000);
  return container.querySelector('[data-testid="connection.title"]')?.textContent;
}
it('stays quiet when the phone loses network even if stale cachedOnly or unresponsive flags are present', () => {
  act(() => localNetworkStore.update({ type: 'NONE', isConnected: false }));
  expect(banner('online', false, true)).toBeUndefined();
  expect(banner('online', true)).toBeUndefined();
  expect(banner('stopped', true)).toBeUndefined();
  act(() => localNetworkStore.update({ type: 'WIFI', isConnected: true }));
  expect(banner('online', true)).toBe('电脑未连接');
  expect(banner('online', false)).toBeUndefined();
  expect(container.textContent).toBe('');
});
it('shows only confirmed offline computers, staying quiet for service loss and unresponsive probes', () => {
  expect(banner('stopped', true)).toBeUndefined();
  expect(banner('connecting', true)).toBeUndefined();
  expect(banner('online', true)).toBe('电脑未连接');
  expect(banner('online', false, true)).toBeUndefined();
});

it('restores history retry after the computer reconnects for a retained non-network error', () => {
  const onSync = vi.fn();
  const props = {
    status: 'online' as const, loading: false, error: '[INTERNAL] history query failed',
    requestErrorAutoRecovering: false, lastSyncedAt: null, onSync,
  };
  act(() => root.render(createElement(ConnectionBanner, { ...props, cachedOnly: true })));
  advance(3_000);
  expect(container.querySelector('[data-testid="connection.title"]')?.textContent).toBe('电脑未连接');
  expect(container.querySelector('button')).toBeNull();
  act(() => root.render(createElement(ConnectionBanner, { ...props, cachedOnly: false })));
  expect(container.querySelector('[data-testid="connection.title"]')?.textContent).toBe(i18n.t('deviceLink.syncFailed'));
  const button = container.querySelector<HTMLButtonElement>('[data-testid="connection.syncButton"]');
  expect(button).not.toBeNull();
  act(() => button!.click());
  expect(onSync).toHaveBeenCalledOnce();

  act(() => root.render(createElement(ConnectionBanner, {
    ...props, error: '[DEVICE_OFFLINE] unavailable', cachedOnly: false,
  })));
  advance(3_000);
  expect(container.textContent).toBe('');
});

it('offers rejoin for this phone’s removal on the official network only', async () => {
  const run = vi.fn(async () => ({ agentNet: 'rejoined' as const }));
  const dispose = registerMobileDeviceRejoin(run);
  const show = () => {
    act(() => root.render(createElement(ConnectionBanner, {
      status: 'stopped', issue: { kind: 'device-removed', at: Date.now() }, loading: false, error: null,
      lastSyncedAt: null, onSync: () => {},
    })));
    advance(3_000);
    return {
      copy: container.querySelector('[data-testid="connection.copy"]')?.textContent,
      rejoin: container.querySelector<HTMLButtonElement>('[data-testid="connection.rejoinButton"]'),
    };
  };
  try {
    const official = show();
    expect(official.copy).toBe(i18n.t('deviceLink.deviceRemovedHint'));
    expect(container.querySelector('[data-testid="connection.syncButton"]')).toBeNull();
    await act(async () => { official.rejoin!.click(); for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(run).toHaveBeenCalledOnce();

    setActiveSelfHostedRelay({ relayId: 'relay-1', name: 'Home', baseUrl: 'https://relay.example.test', credential: 'relay-credential', signing: null });
    const selfHosted = show();
    expect(selfHosted.copy).toBe(i18n.t('relay.issue.removedHint'));
    expect(selfHosted.rejoin).toBeNull();
  } finally {
    act(() => dispose());
    setActiveSelfHostedRelay(null);
  }
});

it('keeps repeated online task loads quiet, even when content takes several seconds', () => {
  for (let visit = 0; visit < 3; visit++) {
    render('online', 'syncing'); advance(5_000); expect(visible).toBe(false);
    render('online', 'recovered'); advance(500); expect(visible).toBe(false);
  }
});
it('clears a blocking connection issue when online without showing a content repair or completion banner', () => {
  const authIssue = { kind: 'auth-failed' as const, at: Date.now() };
  render('stopped', 'syncing', undefined, false, authIssue); advance(2_999); expect(visible).toBe(false);
  advance(1); expect(visible).toBe(true);
  render('online', 'syncing', undefined, false, authIssue); expect(visible).toBe(false);
  advance(5_000); expect(visible).toBe(false);
  render('online', 'recovered'); expect(visible).toBe(false);
  render('online', 'syncing'); advance(5_000); expect(visible).toBe(false);
});
it('does not promote a brief connection blip into a long content recovery banner', () => {
  render('connecting', 'syncing'); advance(300);
  render('online', 'syncing'); advance(5_000); expect(visible).toBe(false);
});
it('keeps transient timeouts and unresponsive probes quiet, while showing actionable remote errors after the shared delay', () => {
  render('online', 'syncing', 'INVOKE_TIMEOUT'); advance(5_000); expect(visible).toBe(false);
  render('online', 'syncing', undefined, true); advance(5_000); expect(visible).toBe(false);
  render('stopped', 'syncing', undefined, false, { kind: 'replaced', at: Date.now() }); advance(5_000); expect(visible).toBe(false);
  render('online', 'syncing', undefined, false, { kind: 'unstable', at: Date.now() }); advance(5_000); expect(visible).toBe(false);

  render('online', 'syncing', '[INTERNAL] failed'); expect(visible).toBe(false);
  advance(2_999); expect(visible).toBe(false);
  advance(1); expect(visible).toBe(true);
  render('online', 'recovered'); expect(visible).toBe(false);
  advance(2_000); expect(visible).toBe(false);
});

it('tells the user to open the app on the other computer and clears once it is back', () => {
  const props = { status: 'online' as const, loading: false, lastSyncedAt: null, onSync: () => {} };
  const title = () => container.querySelector('[data-testid="connection.title"]')?.textContent;
  const copy = '这台电脑上的 Cindy 没有运行，请在那台电脑上打开。';
  act(() => root.render(createElement(ConnectionBanner, { ...props, density: 'compact', error: '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED' })));
  advance(2_999);
  expect(title()).toBeUndefined();
  advance(1);
  expect(title()).toBe(copy);
  expect(container.querySelector('[data-testid="connection.syncButton"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="connection.recoveryProgress"]')).toBeNull();
  act(() => root.render(createElement(ConnectionBanner, { ...props, error: '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED' })));
  expect(container.querySelector('[data-testid="connection.copy"]')?.textContent).toBe(copy);
  act(() => root.render(createElement(ConnectionBanner, { ...props, error: null })));
  expect(container.textContent).toBe('');
});
