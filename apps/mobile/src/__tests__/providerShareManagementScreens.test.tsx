// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PROVIDER_GROUP_REMOTE_CHANNEL, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL } from '@cindy/device-link';
import ProviderShareLinkScreen from '../../app/provider-share';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { receiveProviderShareLinkIntent } from '@/device-link/providerShareLinkIntent';
import { setActiveSelfHostedRelay, setSelfHostedRelayLoading } from '@/device-link/selfHostedRelayRouting';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearAllDeviceProviders, markDeviceProvidersStale } from '@/device-link/deviceProvidersCache';
import ProviderShareDetailScreen from '@/provider-share/ProviderShareDetailScreen';
import ProviderSharePickScreen from '@/provider-share/ProviderSharePickScreen';
import ProviderSharesScreen from '@/provider-share/ProviderSharesScreen';
import { invalidateProviderShareOverviewCache } from '@/provider-share/useProviderShareOverview';

type Command = { action: string; providerId?: string; requestId?: string };

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  readDeviceList: vi.fn(),
  focused: true,
  push: vi.fn(),
  share: vi.fn(async () => undefined),
  alert: vi.fn(),
  diagnostic: vi.fn(),
  clipboard: vi.fn(async () => undefined),
  params: {} as Record<string, string>,
  catalog: { providers: [] as unknown[], ready: false, error: null as string | null },
  realCatalog: false,
  maker: { listProviders: vi.fn() },
  link: {
    connectionEpoch: 1, status: 'online', recoveringDeviceIds: new Set<string>(),
    invoke: null as null | ((...args: unknown[]) => Promise<unknown>),
  },
  appState: { current: 'active', listeners: new Set<(state: string) => void>() },
  focused: true,
}));

vi.mock('react-native', () => {
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>;
  return {
    View,
    ScrollView: ({ children, refreshControl, testID }: { children?: ReactNode; refreshControl?: ReactNode; testID?: string }) => (
      <div data-testid={testID}>{refreshControl}{children}</div>
    ),
    ActivityIndicator: () => null,
    Alert: { alert: mocks.alert },
    RefreshControl: ({ onRefresh }: { onRefresh?: () => void }) => <button data-testid="pullToRefresh" onClick={onRefresh} />,
    Share: { share: mocks.share },
    StyleSheet: { create: (value: unknown) => value },
    Platform: { OS: 'ios' },
    AccessibilityInfo: { announceForAccessibility: vi.fn(), announceForAccessibilityWithOptions: vi.fn() },
    AppState: {
      get currentState() { return mocks.appState.current; },
      addEventListener: (_type: string, listener: (state: string) => void) => {
        mocks.appState.listeners.add(listener);
        return { remove: () => { mocks.appState.listeners.delete(listener); } };
      },
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({}),
  useIsFocused: () => mocks.focused,
  useLocalSearchParams: () => mocks.params,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, params?: Record<string, string>) => {
  if (key === 'providerShare.link.heading') return params?.owner + ' / ' + params?.provider;
  if (key === 'providerShare.link.body') return params?.device;
  if (key === 'providerShare.link.pending') return params?.code;
  return key;
} }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), monoFont: 'monospace' }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { label: string; onPress?: () => void; busy?: boolean; disabled?: boolean; testID?: string } }) => (
    <button data-testid={action.testID} disabled={action.busy || action.disabled} onClick={action.onPress}>{action.label}</button>
  ),
  MainWindowEmptyState: ({ title, testID }: { title: string; testID?: string }) => <div data-testid={testID}>{title}</div>,
  StatusDot: () => null,
}));
vi.mock('@/components/MobileUserAvatar', () => ({ MobileUserAvatar: () => null }));
vi.mock('@/components/ErrorNotice', () => ({
  ErrorNotice: ({ message, children }: { message: string; children?: ReactNode }) => <div role="alert">{message}{children}</div>,
}));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({
  SimpleStackHeader: ({ syncing, title }: { syncing?: boolean; title: string }) => (
    <h1 data-syncing={syncing ? 'true' : 'false'}>{title}</h1>
  ),
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children, footer, messages, testID, title }: {
    children?: ReactNode; footer?: string; messages?: ReadonlyArray<{ text: string; testID?: string } | null>; testID?: string; title?: string;
  }) => (
    <section data-testid={testID}>
      <h2>{title}</h2>
      {children}
      <p>{footer}</p>
      {messages?.map((message) => message ? <p data-testid={message.testID} key={message.text}>{message.text}</p> : null)}
    </section>
  ),
  ActionInfoRow: ({ disabled, label, onPress, testID, value }: {
    disabled?: boolean; label: string; onPress?: () => void; testID?: string; value?: string;
  }) => <button data-testid={testID} disabled={disabled} onClick={onPress}>{label}{value ? ` | ${value}` : ''}</button>,
  useSettingsRowStyles: () => ({}),
}));
vi.mock('@/session/ModelQuotaBar', () => ({
  ModelQuotaBar: ({ remaining }: { remaining: number }) => <div aria-valuenow={remaining} role="progressbar" />,
}));
vi.mock('@/session/messageActions', () => ({ writeClipboardText: mocks.clipboard }));
vi.mock('@/session/sessionUsagePresentation', () => ({
  formatQuotaResetCountdown: () => '3h',
  formatSessionUsageMoney: () => '$1.00',
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ ...mocks.link, invoke: mocks.link.invoke ?? mocks.invoke, readDeviceList: mocks.readDeviceList }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => mocks.maker }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/device-link/useDeviceProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/device-link/useDeviceProviders')>();
  return {
    useDeviceProviders: (...args: Parameters<typeof actual.useDeviceProviders>) =>
      mocks.realCatalog ? actual.useDeviceProviders(...args) : mocks.catalog,
  };
});
vi.mock('@/device-link/devices', () => ({
  toDeviceListItems: (devices: Array<{ deviceId: string; name: string; online: boolean; remoteControlEnabled: boolean }>) =>
    devices.map((device) => ({ device, canOpen: device.online && device.remoteControlEnabled })),
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: mocks.diagnostic }));
vi.mock('lucide-react-native', () => ({ Laptop: () => null }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => mocks.push }));

const LINK_ID = 'b'.repeat(64);
const LINK = 'https://cindy.example.invalid/provider-share#one-time-secret';
const anthropic = {
  id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, remoteInvocationEnabled: true, auth: { method: 'oauth' },
};
const pending = (requestId: string, linkId?: string) => ({
  requestId, displayName: 'Mallory', avatarUrl: null, region: 'global', pairingCode: '4821',
  createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), ...(linkId ? { linkId } : {}),
});
const member = { memberId: 'm-1', displayName: 'Bob', avatarUrl: null, region: 'global', status: 'active', joinedAt: '2026-11-01T00:00:00.000Z' };
const ownedShare = (providerId: string, members: unknown[], requests: unknown[]) => ({
  shareId: `share-${providerId}`, providerId, providerLabel: providerId === 'anthropic' ? 'Anthropic' : providerId,
  createdAt: '2026-11-01T00:00:00.000Z', members, requests,
});

function host(handlers: Partial<Record<string, (command: Command, deviceId: string) => unknown>>) {
  const received: Array<{ deviceId: string; command: Command }> = [];
  mocks.invoke.mockImplementation(async (deviceId: string, _channel: string, args: unknown[]) => {
    const request = args[0] as { action: string; providerId?: string; command?: Command };
    const command = request.action === 'view' ? { action: 'view', providerId: request.providerId } : request.command!;
    received.push({ deviceId, command });
    const handler = handlers[command.action];
    if (!handler) throw new Error(`[INVALID_PARAMS] Unknown command ${command.action}`);
    const result = await handler(command, deviceId);
    return command.action === 'view' ? result : { result, respondedAt: Date.now() };
  });
  return { received, count: (action: string) => received.filter((entry) => entry.command.action === action).length };
}

const noGroup = () => ({ providerId: 'anthropic', config: null, members: [] });
const groupOf = (deviceIds: string[]) => ({
  providerId: 'anthropic',
  config: {
    strategy: 'least',
    autoSwitch: true,
    members: deviceIds.map((deviceId) => ({
      key: `device:${deviceId}:anthropic`, kind: 'device', agentDeviceId: deviceId, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
    })),
  },
  members: deviceIds.map((deviceId) => ({
    key: `device:${deviceId}:anthropic`, kind: 'device', label: `Mac ${deviceId}`, state: 'available', running: 0, limit: 4, weight: 1, paused: false,
  })),
});
const weekQuota = () => ({
  state: 'ready', updatedAt: Date.now(), balance: null,
  windows: [{ kind: 'week', label: null, remainingPercent: 40, resetsAt: Date.now() + 3_600_000, windowMinutes: 10_080 }],
});

function setAppState(state: 'active' | 'background') {
  mocks.appState.current = state;
  act(() => { for (const listener of [...mocks.appState.listeners]) listener(state); });
}

beforeEach(() => {
  vi.clearAllMocks();
  setMobileAuthOwner('test-account');
  mocks.params = { deviceId: 'studio', deviceName: 'Mac Studio', providerId: 'anthropic', label: 'Anthropic' };
  mocks.catalog = { providers: [anthropic], ready: true, error: null };
  mocks.appState.current = 'active';
  mocks.focused = true;
});

afterEach(() => {
  cleanup();
  setActiveSelfHostedRelay(null);
  setSelfHostedRelayLoading(false);
  vi.useRealTimers();
  setMobileAuthOwner(null);
  clearAllDeviceProviders();
  revokedDevicesStore.clearAll();
  mocks.realCatalog = false;
  mocks.link.status = 'online';
  mocks.link.invoke = null;
});

const incomingShare = 'https://relay.example.test/provider-share/join#' + 'A'.repeat(43);
const online = { deviceId: 'studio', name: 'Mac Studio', online: true, remoteControlEnabled: true };
const preview = { status: 'preview', owner: 'River', provider: 'Anthropic' };

function openInvitation(devices = [online]) {
  mocks.readDeviceList.mockResolvedValue({ devices });
  receiveProviderShareLinkIntent(incomingShare);
  return render(<ProviderShareLinkScreen />);
}

it('keeps a cold-start invitation until the saved relay is restored', async () => {
  setSelfHostedRelayLoading(true);
  mocks.invoke.mockResolvedValueOnce(preview);
  openInvitation();
  await act(async () => {});
  expect(mocks.readDeviceList).not.toHaveBeenCalled();
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(screen.queryByText('providerShare.link.invalid')).toBeNull();
  act(() => {
    setActiveSelfHostedRelay({
      relayId: 'saved-relay', name: 'Saved relay', baseUrl: 'https://relay.example.test',
      credential: null, signing: null,
    });
    setSelfHostedRelayLoading(false);
  });
  await screen.findByTestId('providerShare.accept');
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('studio', PROVIDER_GROUP_REMOTE_CHANNEL,
    [{ action: 'receive-share', operation: 'preview', link: incomingShare }], expect.objectContaining({ noResultCache: true }));
});

it('previews on the only reachable computer, accepts once on confirmation and refreshes its model catalog', async () => {
  const reply = Promise.withResolvers<unknown>();
  mocks.invoke.mockResolvedValueOnce(preview).mockReturnValueOnce(reply.promise)
    .mockResolvedValueOnce({ ready: true, shares: [] });
  openInvitation([online, { ...online, deviceId: 'off', name: 'Offline laptop', online: false }]);
  const accept = await screen.findByTestId('providerShare.accept');
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledWith('studio', PROVIDER_GROUP_REMOTE_CHANNEL,
    [{ action: 'receive-share', operation: 'preview', link: incomingShare }], expect.objectContaining({ noResultCache: true }));
  expect(screen.getByText('River / Anthropic')).toBeDefined();
  expect(screen.getByText('Mac Studio')).toBeDefined();
  expect(document.body.textContent).not.toContain(incomingShare);
  fireEvent.click(accept);
  fireEvent.click(accept);
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
  expect(mocks.invoke.mock.calls[1][2]).toEqual([{ action: 'receive-share', operation: 'accept', link: incomingShare }]);
  reply.resolve({ status: 'approved' });
  await screen.findByText('providerShare.link.approved');
  await waitFor(() => expect(mocks.invoke.mock.calls[2]?.slice(0, 2)).toEqual(['studio', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL]));
});

it('sends the invitation only to the selected computer and shows the legacy pairing code', async () => {
  mocks.invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
    status: 'pending', pairingCode: '4712', requestId: 'legacy-request', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  openInvitation([online, { ...online, deviceId: 'other' }]);
  fireEvent.click(await screen.findByText('Mac Studio (1)'));
  fireEvent.click(await screen.findByTestId('providerShare.accept'));
  await screen.findByText('4712');
  expect(mocks.invoke.mock.calls.map(call => call[0])).toEqual(['other', 'other']);
  expect(screen.queryByText('providerShare.link.approved')).toBeNull();
});

it.each(['approved', 'rejected', 'expired', 'withdrawn'] as const)(
  'settles a legacy invitation on the phone when the computer reports %s',
  async status => {
    vi.useFakeTimers();
    mocks.invoke.mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        status: 'pending', pairingCode: '4712', requestId: 'legacy-request',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status });
    if (status === 'approved') mocks.invoke.mockResolvedValueOnce({ ready: true, shares: [] });
    await act(async () => openInvitation());
    await act(async () => fireEvent.click(screen.getByTestId('providerShare.accept')));
    expect(screen.getByText('4712')).toBeDefined();
    setAppState('background');
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    setAppState('active');
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText('4712')).toBeDefined();
    expect(mocks.invoke).toHaveBeenNthCalledWith(3, 'studio', PROVIDER_GROUP_REMOTE_CHANNEL,
      [{ action: 'receive-share', operation: 'status', requestId: 'legacy-request' }],
      expect.objectContaining({ noResultCache: true }));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText(status === 'approved' ? 'providerShare.link.approved' : 'providerShare.link.invalid')).toBeDefined();
    expect(screen.queryByText('4712')).toBeNull();
    if (status === 'approved') expect(mocks.invoke.mock.calls[4]?.slice(0, 2))
      .toEqual(['studio', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL]);
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(mocks.invoke).toHaveBeenCalledTimes(status === 'approved' ? 5 : 4);
  },
);

it('preserves pending approval progress and pauses status polling while blurred, then resumes on return', async () => {
  vi.useFakeTimers();
  mocks.invoke
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({
      status: 'pending', pairingCode: '4712', requestId: 'legacy-request',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    .mockResolvedValueOnce({ status: 'approved' })
    .mockResolvedValueOnce({ ready: true, shares: [] });
  let page!: ReturnType<typeof render>;
  await act(async () => { page = openInvitation([online, { ...online, deviceId: 'other' }]); });
  await act(async () => { fireEvent.click(screen.getByText('Mac Studio (1)')); });
  await act(async () => { fireEvent.click(screen.getByTestId('providerShare.accept')); });
  expect(screen.getByText('4712')).toBeDefined();
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledTimes(2);

  mocks.focused = false;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(mocks.invoke).toHaveBeenCalledTimes(2);

  mocks.focused = true;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  expect(screen.getByText('4712')).toBeDefined();
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(mocks.invoke).toHaveBeenNthCalledWith(3, 'other', PROVIDER_GROUP_REMOTE_CHANNEL,
    [{ action: 'receive-share', operation: 'status', requestId: 'legacy-request' }],
    expect.objectContaining({ noResultCache: true }));
  expect(screen.getByText('providerShare.link.approved')).toBeDefined();
  expect(mocks.invoke.mock.calls[3]?.slice(0, 2)).toEqual(['other', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL]);
});

it('keeps an in-flight accept settling to pending while blurred and starts polling only after refocus', async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<unknown>();
  mocks.invoke
    .mockResolvedValueOnce(preview)
    .mockReturnValueOnce(reply.promise)
    .mockResolvedValueOnce({ status: 'approved' })
    .mockResolvedValueOnce({ ready: true, shares: [] });
  let page!: ReturnType<typeof render>;
  await act(async () => { page = openInvitation(); });
  await act(async () => { fireEvent.click(screen.getByTestId('providerShare.accept')); });

  mocks.focused = false;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  await act(async () => {
    reply.resolve({
      status: 'pending', pairingCode: '9081', requestId: 'req-blur',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(mocks.invoke).toHaveBeenCalledTimes(2);

  mocks.focused = true;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  expect(screen.getByText('9081')).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(mocks.invoke).toHaveBeenNthCalledWith(3, 'studio', PROVIDER_GROUP_REMOTE_CHANNEL,
    [{ action: 'receive-share', operation: 'status', requestId: 'req-blur' }],
    expect.objectContaining({ noResultCache: true }));
  expect(screen.getByText('providerShare.link.approved')).toBeDefined();
});

it('keeps an in-flight status approval result when focus leaves before the reply arrives', async () => {
  vi.useFakeTimers();
  const statusReply = Promise.withResolvers<unknown>();
  mocks.invoke
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({
      status: 'pending', pairingCode: '3321', requestId: 'req-inflight',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    .mockReturnValueOnce(statusReply.promise)
    .mockResolvedValueOnce({ ready: true, shares: [] });
  let page!: ReturnType<typeof render>;
  await act(async () => { page = openInvitation(); });
  await act(async () => { fireEvent.click(screen.getByTestId('providerShare.accept')); });
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(mocks.invoke).toHaveBeenCalledTimes(3);

  mocks.focused = false;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  await act(async () => { statusReply.resolve({ status: 'approved' }); });
  mocks.focused = true;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
  expect(screen.getByText('providerShare.link.approved')).toBeDefined();
  expect(mocks.invoke).toHaveBeenCalledTimes(4);
  expect(mocks.invoke.mock.calls[3]?.slice(0, 2)).toEqual(['studio', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL]);
});

it('stops waiting when the selected computer is revoked during an approval status read', async () => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<unknown>();
  mocks.invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
    status: 'pending', pairingCode: '4712', requestId: 'legacy-request',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }).mockReturnValueOnce(response.promise);
  await act(async () => openInvitation());
  await act(async () => fireEvent.click(screen.getByTestId('providerShare.accept')));
  expect(screen.getByText('4712')).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(mocks.invoke).toHaveBeenCalledTimes(3);
  await act(async () => revokedDevicesStore.markRevoked('studio'));
  expect(screen.getByText('providerShare.link.uncertain')).toBeDefined();
  await act(async () => response.resolve({ status: 'approved' }));
  expect(screen.queryByText('providerShare.link.approved')).toBeNull();
  expect(screen.queryByText('4712')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(mocks.invoke).toHaveBeenCalledTimes(3);
});

it('retains the copy fallback with no online computer and on older desktop versions', async () => {
  openInvitation([]);
  await screen.findByText('providerShare.link.offline');
  expect(mocks.invoke).not.toHaveBeenCalled();
  mocks.readDeviceList.mockResolvedValue({ devices: [online] });
  mocks.invoke.mockRejectedValueOnce(new Error('[INVALID_PARAMS] unknown provider group action'));
  fireEvent.click(screen.getByText('devices.management.retry'));
  await screen.findByText('providerShare.link.update');
  fireEvent.click(screen.getByTestId('providerShare.copyLink'));
  await screen.findByText('providerShare.link.copied');
  expect(mocks.clipboard).toHaveBeenCalledWith(incomingShare);
  expect(screen.queryByTestId('providerShare.accept')).toBeNull();
});

it('lets signed-out users copy without sending and previews only after login', async () => {
  setMobileAuthOwner(null);
  mocks.invoke.mockResolvedValueOnce(preview);
  openInvitation();
  fireEvent.click(screen.getByTestId('providerShare.copyLink'));
  await screen.findByText('providerShare.link.copied');
  expect(mocks.clipboard).toHaveBeenCalledWith(incomingShare);
  expect(mocks.readDeviceList).not.toHaveBeenCalled();
  act(() => setMobileAuthOwner('test-account'));
  await screen.findByTestId('providerShare.accept');
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  act(() => setMobileAuthOwner(null));
  expect(screen.queryByTestId('providerShare.copyLink')).toBeNull();
});

it('never redirects an invitation to another computer when the selected one is revoked', async () => {
  mocks.invoke.mockResolvedValueOnce(preview);
  openInvitation([online, { ...online, deviceId: 'other', name: 'Laptop' }]);
  fireEvent.click(await screen.findByText('Laptop'));
  await screen.findByTestId('providerShare.accept');
  act(() => revokedDevicesStore.markRevoked('other'));
  await screen.findByText('providerShare.link.offline');
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('providerShare.accept')).toBeNull();
});

it('retires a queued acceptance when the account changes and ignores the late reply', async () => {
  const reply = Promise.withResolvers<unknown>();
  mocks.invoke.mockResolvedValueOnce(preview).mockReturnValueOnce(reply.promise);
  openInvitation();
  fireEvent.click(await screen.findByTestId('providerShare.accept'));
  const guard = mocks.invoke.mock.calls[1][3].preSend;
  act(() => setMobileAuthOwner('other'));
  expect(guard).toThrow();
  await act(async () => { reply.resolve({ status: 'approved' }); });
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('providerShare.link.approved')).toBeNull();
});

it('does not let an earlier preview replace a newer expired invitation', async () => {
  const reply = Promise.withResolvers<unknown>();
  mocks.invoke.mockReturnValueOnce(reply.promise).mockResolvedValueOnce({ status: 'invalid' });
  openInvitation();
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
  act(() => { receiveProviderShareLinkIntent(incomingShare.replace('A'.repeat(43), 'B'.repeat(43))); });
  await screen.findByText('providerShare.link.invalid');
  await act(async () => { reply.resolve(preview); });
  expect(screen.queryByTestId('providerShare.accept')).toBeNull();
});

it('keeps the confirmed membership and logs only a controlled code if catalog refresh fails', async () => {
  mocks.invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({ status: 'approved' })
    .mockRejectedValueOnce(new Error(incomingShare));
  openInvitation();
  fireEvent.click(await screen.findByTestId('providerShare.accept'));
  await screen.findByText('providerShare.link.approved');
  await waitFor(() => expect(mocks.diagnostic).toHaveBeenCalledWith('warn', 'device-link',
    'provider share invitation failed', { stage: 'catalog', code: 'failed' }));
  expect(JSON.stringify(mocks.diagnostic.mock.calls)).not.toContain(incomingShare);
  expect(mocks.invoke).toHaveBeenCalledTimes(3);
});

it('does not retry a write when the confirmation is lost', async () => {
  mocks.invoke.mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'));
  openInvitation();
  fireEvent.click(await screen.findByTestId('providerShare.accept'));
  await screen.findByText('providerShare.link.uncertain');
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId('providerShare.accept')).toBeNull();
});

it('shows the applicant, pairing code and Claude email notice, then approves on the provider computer', async () => {
  let handled = false;
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], handled ? [] : [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
    approve: () => { handled = true; return { ok: true }; },
  });
  render(<ProviderShareDetailScreen />);

  expect((await screen.findByTestId('providerShareDetail.pairingCode.req-1')).textContent).toBe('4821');
  expect(screen.getByTestId('providerShareDetail.claudeEmail.req-1')).toBeDefined();
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('40');

  fireEvent.click(screen.getByTestId('providerShareDetail.approve.req-1'));
  expect((await screen.findByTestId('providerShareDetail.notice')).textContent).toBe('providerShare.manage.pending.approved');
  expect(computer.received.filter((entry) => entry.command.action === 'approve')).toEqual([
    { deviceId: 'studio', command: { action: 'approve', requestId: 'req-1' } },
  ]);
  await waitFor(() => expect(computer.count('owned')).toBeGreaterThan(1));
  expect(screen.queryByTestId('providerShareDetail.request.req-1')).toBeNull();
});

it('keeps approval closed until the provider is found on that computer, while declining stays possible', async () => {
  mocks.catalog = { providers: [], ready: false, error: null };
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [], [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
    reject: () => ({ ok: true }),
  });
  render(<ProviderShareDetailScreen />);

  const approve = await screen.findByTestId('providerShareDetail.approve.req-1') as HTMLButtonElement;
  expect(approve.disabled).toBe(true);
  expect(screen.getByTestId('providerShareDetail.approvalBlocked').textContent).toBe('providerShare.manage.pending.checking');
  expect(screen.queryByTestId('providerShareDetail.createLink')).toBeNull();
  fireEvent.click(approve);
  expect(computer.count('approve')).toBe(0);

  fireEvent.click(screen.getByTestId('providerShareDetail.reject.req-1'));
  expect((await screen.findByTestId('providerShareDetail.notice')).textContent).toBe('providerShare.manage.pending.rejected');
  expect(computer.count('reject')).toBe(1);
});

it('reads the provider list again when the computer comes back while the page is open', async () => {
  mocks.realCatalog = true;
  mocks.maker.listProviders.mockResolvedValue({ providers: [anthropic] });
  host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [], [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
  });
  const page = render(<ProviderShareDetailScreen />);
  const approve = () => screen.getByTestId('providerShareDetail.approve.req-1') as HTMLButtonElement;
  await waitFor(() => expect(approve().disabled).toBe(false));
  expect(mocks.maker.listProviders).toHaveBeenCalledTimes(1);

  mocks.link.status = 'offline';
  act(() => { markDeviceProvidersStale('studio'); });
  page.rerender(<ProviderShareDetailScreen />);
  expect(approve().disabled).toBe(true);
  expect(screen.getByTestId('providerShareDetail.approvalBlocked').textContent).toBe('providerShare.manage.pending.checking');
  expect(mocks.maker.listProviders).toHaveBeenCalledTimes(1);

  mocks.link.status = 'online';
  page.rerender(<ProviderShareDetailScreen />);
  await waitFor(() => expect(approve().disabled).toBe(false));
  expect(mocks.maker.listProviders).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId('providerShareDetail.approvalBlocked')).toBeNull();
  expect(screen.getByTestId('providerShareDetail.createLink')).toBeDefined();
});

it('lists the providers again when the computer comes back while picking one to share', async () => {
  mocks.realCatalog = true;
  mocks.params = { deviceId: 'studio', deviceName: 'Mac Studio' };
  mocks.maker.listProviders.mockResolvedValue({ providers: [anthropic] });
  const page = render(<ProviderSharePickScreen />);
  await screen.findByTestId('providerSharePick.provider.anthropic');

  mocks.link.status = 'offline';
  act(() => { markDeviceProvidersStale('studio'); });
  page.rerender(<ProviderSharePickScreen />);
  expect(screen.queryByTestId('providerSharePick.provider.anthropic')).toBeNull();

  mocks.link.status = 'online';
  page.rerender(<ProviderSharePickScreen />);
  expect(await screen.findByTestId('providerSharePick.provider.anthropic')).toBeDefined();
  expect(mocks.maker.listProviders).toHaveBeenCalledTimes(2);
});

it('describes the request by the group state just read from the computer, not a catalog that still has the group', async () => {
  mocks.catalog = { providers: [{ ...anthropic, group: { members: [{ key: 'device:a:anthropic' }] } }], ready: true, error: null };
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [], [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
  });
  render(<ProviderShareDetailScreen />);
  const request = await screen.findByTestId('providerShareDetail.request.req-1');
  await waitFor(() => expect(request.textContent).not.toContain('providerShare.manage.pending.calloutGroup'));
  expect(request.textContent).toContain('providerShare.manage.pending.callout');
  expect(computer.count('view')).toBe(1);
});

it('drops a request that was already handled elsewhere instead of reporting a failure', async () => {
  host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [], [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
    approve: () => { throw new Error('[NOT_FOUND] The share request or member is no longer on this computer'); },
  });
  render(<ProviderShareDetailScreen />);
  fireEvent.click(await screen.findByTestId('providerShareDetail.approve.req-1'));
  expect((await screen.findByTestId('providerShareDetail.notice')).textContent).toBe('providerShare.manage.pending.gone');
  await waitFor(() => expect(screen.queryByTestId('providerShareDetail.request.req-1')).toBeNull());
});

it('creates a 24h link without a waiting-for-approval spinner, and handles legacy pending requests on refresh', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let requested = false;
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], requested ? [pending('req-9', LINK_ID)] : [])] }),
    view: noGroup,
    'quota-account': weekQuota,
    'create-link': () => ({ link: LINK, linkId: LINK_ID, expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() }),
  });
  render(<ProviderShareDetailScreen />);
  const create = await screen.findByTestId('providerShareDetail.createLink');

  const idle = computer.count('owned');
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(computer.count('owned')).toBe(idle);

  fireEvent.click(create);
  expect((await screen.findByTestId('providerShareDetail.linkText')).textContent).toBe(LINK);
  expect(screen.getByTestId('providerShareDetail.countdown').textContent).toContain('providerShare.manage.link.expiresInHours');
  expect(screen.queryByText('providerShare.manage.link.waiting')).toBeNull();
  expect(computer.received.filter((entry) => entry.command.action === 'create-link')).toEqual([
    { deviceId: 'studio', command: { action: 'create-link', providerId: 'anthropic' } },
  ]);
  fireEvent.click(screen.getByTestId('providerShareDetail.sendLink'));
  expect(mocks.share).toHaveBeenCalledWith({ message: LINK });

  await waitFor(() => expect(computer.count('owned')).toBeGreaterThan(idle));
  const afterCreate = computer.count('owned');
  requested = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(computer.count('owned')).toBe(afterCreate + 1);
  expect((await screen.findByTestId('providerShareDetail.pairingCode.req-9')).textContent).toBe('4821');
  expect(screen.queryByTestId('providerShareDetail.linkText')).toBeNull();
  expect(screen.queryByTestId('providerShareDetail.linkExpired')).toBeNull();
  expect(screen.getByTestId('providerShareDetail.createLink').textContent).toBe('providerShare.manage.link.create');
});

it('keeps refreshing shares on the normal interval while the group status is still on its way', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let requested = false;
  let answerView: (value: unknown) => void = () => undefined;
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], requested ? [pending('req-9', LINK_ID)] : [])] }),
    view: () => new Promise((resolve) => { answerView = resolve; }),
    'quota-account': weekQuota,
    'create-link': () => ({ link: LINK, linkId: LINK_ID, expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() }),
  });
  render(<ProviderShareDetailScreen />);
  fireEvent.click(await screen.findByTestId('providerShareDetail.createLink'));
  await screen.findByTestId('providerShareDetail.linkText');

  await waitFor(() => expect(computer.count('owned')).toBeGreaterThan(1));
  const afterCreate = computer.count('owned');
  requested = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(computer.count('owned')).toBe(afterCreate + 1);
  expect((await screen.findByTestId('providerShareDetail.pairingCode.req-9')).textContent).toBe('4821');
  expect(computer.count('view')).toBe(1);
  expect(computer.count('quota-account')).toBe(0);

  await act(async () => { answerView(groupOf(['a'])); });
  await waitFor(() => expect(computer.count('quota-account')).toBe(1));
});

it('revokes unused links and pauses or removes members directly from the phone', async () => {
  let links = [{ linkId: LINK_ID, createdAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() }];
  let members = [{ ...member }];
  mocks.alert.mockReset();
  const computer = host({
    owned: () => ({
      ready: true,
      shares: [{
        ...ownedShare('anthropic', members, []),
        links,
      }],
    }),
    view: noGroup,
    'quota-account': weekQuota,
    'revoke-link': (command) => {
      links = links.filter((entry) => entry.linkId !== (command as { linkId?: string }).linkId);
      return { ok: true };
    },
    'set-member': (command) => {
      const cmd = command as { memberId?: string; status?: 'pause' | 'resume' | 'remove' };
      if (cmd.status === 'remove') members = members.filter((entry) => entry.memberId !== cmd.memberId);
      else members = members.map((entry) => entry.memberId === cmd.memberId ? { ...entry, status: cmd.status === 'pause' ? 'paused' : 'active' } : entry);
      return { ok: true };
    },
  });
  render(<ProviderShareDetailScreen />);
  const revokeBtn = await screen.findByTestId(`providerShareDetail.revokeLink.${LINK_ID}`);
  fireEvent.click(revokeBtn);
  await waitFor(() => expect(screen.queryByTestId(`providerShareDetail.unusedLink.${LINK_ID}`)).toBeNull());
  expect((await screen.findByTestId('providerShareDetail.notice')).textContent).toBe('providerShare.manage.link.revoked');

  const toggleBtn = await screen.findByTestId('providerShareDetail.toggleMember.m-1');
  fireEvent.click(toggleBtn);
  await waitFor(() => expect(screen.getByTestId('providerShareDetail.toggleMember.m-1').textContent).toBe('providerShare.manage.members.resume'));

  fireEvent.click(screen.getByTestId('providerShareDetail.removeMember.m-1'));
  expect(mocks.alert).toHaveBeenCalledTimes(1);
  const buttons = mocks.alert.mock.calls[0][2] as Array<{ style?: string; onPress?: () => void }>;
  await act(async () => { buttons.find((btn) => btn.style === 'destructive')?.onPress?.(); });
  await waitFor(() => expect(screen.queryByTestId('providerShareDetail.member.m-1')).toBeNull());
  expect(computer.received.some((entry) => entry.command.action === 'set-member')).toBe(true);
});

it('shows a link that expired while the app was in the background as expired, and lets the owner create a new one', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
    view: noGroup,
    'quota-account': weekQuota,
    'create-link': () => ({ link: LINK, linkId: LINK_ID, expiresAt: new Date(Date.now() + 295_000).toISOString() }),
  });
  render(<ProviderShareDetailScreen />);
  fireEvent.click(await screen.findByTestId('providerShareDetail.createLink'));
  expect((await screen.findByTestId('providerShareDetail.linkText')).textContent).toBe(LINK);

  setAppState('background');
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
  setAppState('active');

  await waitFor(() => expect(screen.queryByTestId('providerShareDetail.linkText')).toBeNull());
  expect(screen.queryByTestId('providerShareDetail.sendLink')).toBeNull();
  expect(screen.getByTestId('providerShareDetail.linkExpired').textContent).toBe('providerShare.manage.link.expired');
  const regenerate = screen.getByTestId('providerShareDetail.createLink') as HTMLButtonElement;
  expect(regenerate.textContent).toBe('providerShare.manage.link.regenerate');
  expect(regenerate.disabled).toBe(false);

  fireEvent.click(regenerate);
  expect((await screen.findByTestId('providerShareDetail.linkText')).textContent).toBe(LINK);
  expect(computer.count('create-link')).toBe(2);
});

it('stops asking the remaining computers for quota once the app is in the background, and asks them after it returns', async () => {
  const waiting: Array<(value: unknown) => void> = [];
  const release = () => act(async () => { for (const resolve of waiting.splice(0)) resolve(weekQuota()); });
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
    view: () => groupOf(['a', 'b', 'c', 'd', 'e', 'f']),
    'quota-account': () => new Promise((resolve) => { waiting.push(resolve); }),
  });
  const asked = () => computer.received.filter((entry) => entry.command.action === 'quota-account').map((entry) => entry.deviceId);
  render(<ProviderShareDetailScreen />);
  await waitFor(() => expect(asked()).toEqual(['a', 'b', 'c']));

  setAppState('background');
  await release();
  await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(3));
  expect(asked()).toEqual(['a', 'b', 'c']);

  setAppState('active');
  await waitFor(() => expect(waiting).toHaveLength(3));
  await release();
  await waitFor(() => expect(waiting).toHaveLength(3));
  await release();
  await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(6));
  expect(asked().slice(3).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
});

it('does not start another quota round when the owner pulls to refresh and leaves before the answers come back', async () => {
  let held: Array<() => void> | null = null;
  const answer = <T,>(value: T) => held ? new Promise<T>((resolve) => { held!.push(() => resolve(value)); }) : value;
  const computer = host({
    owned: () => answer({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
    view: () => answer(groupOf(['a', 'b'])),
    'quota-account': weekQuota,
  });
  const page = render(<ProviderShareDetailScreen />);
  await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2));
  expect(computer.count('quota-account')).toBe(2);

  held = [];
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await waitFor(() => expect(held).toHaveLength(2));
  page.unmount();
  await act(async () => { for (const resolve of held!.splice(0)) resolve(); });
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });

  expect(computer.count('quota-account')).toBe(2);
});

it('still lists the group and reads its other computers when a shared-in computer is gone from the provider computer', async () => {
  const group = groupOf(['a']);
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
    view: () => ({
      ...group,
      config: {
        ...group.config,
        members: [...group.config.members, {
          key: 'share:gone:anthropic', kind: 'share', agentDeviceId: 'share:gone', providerId: 'anthropic', limit: 4, weight: 1, paused: false,
        }],
      },
      members: [...group.members, {
        key: 'share:gone:anthropic', kind: 'share', label: '', state: 'unavailable', reason: 'share-removed', running: 0, limit: 4, weight: 1, paused: false,
      }],
    }),
    'quota-account': weekQuota,
  });
  render(<ProviderShareDetailScreen />);
  await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(1));
  expect(computer.received.filter((entry) => entry.command.action === 'quota-account').map((entry) => entry.deviceId)).toEqual(['a']);
  expect(screen.getByTestId('providerShareDetail.computer.device:a:anthropic').textContent).toContain('Mac a');
  expect(screen.getByTestId('providerShareDetail.computer.share:gone:anthropic').textContent)
    .toContain('providerShare.manage.computers.shareComputerUnknown');
});

it('sends one write at a time: approving and declining wait while a link is being created', async () => {
  let finish: (value: unknown) => void = () => undefined;
  host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [pending('req-1')])] }),
    view: noGroup,
    'quota-account': weekQuota,
    'create-link': () => new Promise((resolve) => { finish = resolve; }),
  });
  render(<ProviderShareDetailScreen />);
  const button = (name: string) => screen.getByTestId(`providerShareDetail.${name}.req-1`) as HTMLButtonElement;
  await screen.findByTestId('providerShareDetail.approve.req-1');
  expect(button('approve').disabled).toBe(false);

  fireEvent.click(screen.getByTestId('providerShareDetail.createLink'));
  await waitFor(() => expect(button('approve').disabled).toBe(true));
  expect(button('reject').disabled).toBe(true);

  await act(async () => { finish({ link: LINK, linkId: LINK_ID, expiresAt: new Date(Date.now() + 295_000).toISOString() }); });
  await waitFor(() => expect(button('approve').disabled).toBe(false));
  expect(button('reject').disabled).toBe(false);
});

it('explains why a link cannot be created when remote use is off, without offering the action', async () => {
  mocks.catalog = { providers: [{ ...anthropic, remoteInvocationEnabled: false }], ready: true, error: null };
  host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
    view: noGroup,
    'quota-account': weekQuota,
  });
  render(<ProviderShareDetailScreen />);
  expect((await screen.findByTestId('providerShareDetail.linkGate')).textContent).toBe('providerShare.manage.link.gateInvocation');
  expect(screen.queryByTestId('providerShareDetail.createLink')).toBeNull();
  expect(await screen.findByTestId('providerShareDetail.member.m-1')).toBeDefined();
});

it('lists the shares it could read per computer and says why the other computers are missing', async () => {
  mocks.params = {};
  mocks.readDeviceList.mockResolvedValue({
    devices: [
      { deviceId: 'studio', name: 'Mac Studio', online: true, remoteControlEnabled: true },
      { deviceId: 'macbook', name: 'MacBook Pro', online: false, remoteControlEnabled: true },
      { deviceId: 'old', name: 'Old Mac', online: true, remoteControlEnabled: true },
    ],
  });
  host({
    owned: (_command, deviceId) => {
      if (deviceId === 'old') throw Object.assign(new Error("channel 'provider-group:remote' not allowed"), { code: 'CHANNEL_NOT_ALLOWED' });
      return {
        ready: true,
        shares: [
          ownedShare('anthropic', [member], [pending('req-1')]),
          ownedShare('acp-plugin:demo:engine', [member], []),
          ownedShare('link-only', [], []),
        ],
      };
    },
  });
  render(<ProviderSharesScreen />);

  const row = await screen.findByTestId('providerShares.share.share-anthropic');
  expect(row.textContent).toBe('Anthropic | providerShare.manage.list.pendingCount');
  expect(screen.queryByTestId('providerShares.share.share-acp-plugin:demo:engine')).toBeNull();
  expect(screen.queryByTestId('providerShares.share.share-link-only')).toBeNull();
  expect(screen.getByTestId('providerShares.shareOther.studio')).toBeDefined();
  expect(screen.queryByTestId('providerShares.computer.macbook')).toBeNull();
  expect(screen.getByTestId('providerShares.unreachable').textContent).toBe('providerShare.manage.list.unreachable');
  expect((await screen.findByTestId('providerShares.outdated')).textContent).toBe('providerShare.manage.list.needsUpdate');
  expect(mocks.invoke.mock.calls.some(([deviceId]) => deviceId === 'macbook')).toBe(false);

  fireEvent.click(row);
  expect(mocks.push).toHaveBeenCalledWith({
    pathname: '/provider-shares/detail',
    params: { deviceId: 'studio', deviceName: 'Mac Studio', providerId: 'anthropic', label: 'Anthropic' },
  });
});

const overviewTtlMs = 5 * 60 * 1000;
const syncing = () => screen.getByRole('heading', { level: 1 }).dataset.syncing;

function openOverview(devices = [online]) {
  mocks.params = {};
  mocks.readDeviceList.mockResolvedValue({ devices });
  const computer = host({
    owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }),
  });
  const page = render(<ProviderSharesScreen />);
  const leave = () => {
    mocks.focused = false;
    page.rerender(<ProviderSharesScreen />);
  };
  const regain = async () => {
    mocks.focused = true;
    page.rerender(<ProviderSharesScreen />);
    await act(async () => {});
  };
  return { computer, leave, page, regain, refocus: async () => { leave(); await regain(); } };
}

async function overviewRead() {
  await screen.findByTestId('providerShares.share.share-anthropic');
  await waitFor(() => expect(syncing()).toBe('false'));
}

it('does not read the roster or the shares again when the list regains focus with a fresh cached overview', async () => {
  const { computer, leave, page } = openOverview();
  await overviewRead();
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
  expect(computer.count('owned')).toBe(1);

  leave();
  mocks.focused = true;
  page.rerender(<ProviderSharesScreen />);

  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
  expect(syncing()).toBe('false');
  await act(async () => {});
  expect(computer.count('owned')).toBe(1);
  expect(screen.getByTestId('providerShares.share.share-anthropic').textContent).toBe('Anthropic | providerShare.manage.list.membersCount');
});

it('does not read again when the app returns to the foreground with a fresh cached overview', async () => {
  const { computer } = openOverview();
  await overviewRead();

  setAppState('background');
  await act(async () => {});
  setAppState('active');
  await act(async () => {});

  expect(computer.count('owned')).toBe(1);
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(1);
});

it('reads the roster and the shares again when the list regains focus after the cached overview expired', async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const { computer, refocus } = openOverview();
    await overviewRead();
    now += overviewTtlMs + 1;
    await refocus();
    expect(mocks.readDeviceList).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(computer.count('owned')).toBe(2));
    expect(syncing()).toBe('false');
  } finally {
    clock.mockRestore();
  }
});

it('reads the roster and the shares again when the list regains focus after a share write on that computer', async () => {
  const { computer, refocus } = openOverview();
  await overviewRead();
  act(() => { invalidateProviderShareOverviewCache('studio'); });
  await refocus();
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(computer.count('owned')).toBe(2));
});

it('still reads when the owner pulls to refresh while the cached overview is fresh', async () => {
  const { computer } = openOverview();
  await overviewRead();
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await waitFor(() => expect(mocks.readDeviceList).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(computer.count('owned')).toBe(2));
  expect(syncing()).toBe('false');
});

it('reads again when the list regains focus after a roster read failed, and keeps the failure visible until a read succeeds', async () => {
  const { computer, refocus } = openOverview();
  await overviewRead();
  mocks.readDeviceList.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await screen.findByTestId('providerShares.retry');
  expect(screen.getByTestId('providerShares.share.share-anthropic')).toBeDefined();
  expect(computer.count('owned')).toBe(1);

  await refocus();

  expect(mocks.readDeviceList).toHaveBeenCalledTimes(3);
  expect(screen.queryByTestId('providerShares.retry')).toBeNull();
  await waitFor(() => expect(computer.count('owned')).toBe(2));
});

it('reads again when the list regains focus after a computer could not list its shares', async () => {
  const { refocus } = openOverview();
  await overviewRead();
  host({ owned: () => { throw new Error('DEVICE_OFFLINE'); } });
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await screen.findByTestId('providerShares.unread');

  const recovered = host({ owned: () => ({ ready: true, shares: [ownedShare('anthropic', [member], [])] }) });
  await refocus();

  expect(mocks.readDeviceList).toHaveBeenCalledTimes(3);
  await waitFor(() => expect(recovered.count('owned')).toBe(1));
  expect(screen.queryByTestId('providerShares.unread')).toBeNull();
});

it('reads again when the list regains focus after a read in flight was discarded', async () => {
  const { computer, leave, page } = openOverview();
  await overviewRead();
  const roster = Promise.withResolvers<{ devices: unknown[] }>();
  mocks.readDeviceList.mockReturnValueOnce(roster.promise);
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await waitFor(() => expect(mocks.readDeviceList).toHaveBeenCalledTimes(2));

  leave();
  await act(async () => { roster.resolve({ devices: [online] }); });
  expect(computer.count('owned')).toBe(1);
  mocks.focused = true;
  page.rerender(<ProviderSharesScreen />);
  await act(async () => {});

  expect(mocks.readDeviceList).toHaveBeenCalledTimes(3);
  await waitFor(() => expect(computer.count('owned')).toBe(2));
});

it('reads again when the app returns to the foreground after a read in flight was discarded', async () => {
  const { computer } = openOverview();
  await overviewRead();
  const roster = Promise.withResolvers<{ devices: unknown[] }>();
  mocks.readDeviceList.mockReturnValueOnce(roster.promise);
  fireEvent.click(screen.getByTestId('pullToRefresh'));
  await waitFor(() => expect(mocks.readDeviceList).toHaveBeenCalledTimes(2));

  setAppState('background');
  await act(async () => { roster.resolve({ devices: [online] }); });
  expect(computer.count('owned')).toBe(1);
  setAppState('active');
  await act(async () => {});

  expect(mocks.readDeviceList).toHaveBeenCalledTimes(3);
  await waitFor(() => expect(computer.count('owned')).toBe(2));
});

it('reads again when the device link hands out new actions while the list is open, so computers that came back are listed', async () => {
  const { computer, page } = openOverview([{ ...online, online: false }]);
  await screen.findByTestId('providerShares.empty');
  await waitFor(() => expect(syncing()).toBe('false'));
  expect(computer.count('owned')).toBe(0);

  mocks.readDeviceList.mockResolvedValue({ devices: [online] });
  mocks.link.invoke = vi.fn((...args: unknown[]) => mocks.invoke(...args));
  page.rerender(<ProviderSharesScreen />);

  expect(await screen.findByTestId('providerShares.share.share-anthropic')).toBeDefined();
  expect(mocks.readDeviceList).toHaveBeenCalledTimes(2);
  expect(computer.count('owned')).toBe(1);
});
