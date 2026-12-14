// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { UsageCardAccount } from '@/components/status/usageCardModel';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const mocks = vi.hoisted(() => ({
  local: [] as unknown[],
  byDevice: {} as Record<string, unknown[]>,
  deviceReads: [] as Array<string | undefined>,
  cardReads: [] as Array<[string | undefined, string | null]>,
  cards: {} as Record<string, { title: string }>,
  devices: [] as Array<{ deviceId: string; online: boolean; remoteControlEnabled: boolean; controlEnabled: boolean }> | null,
  directoryStatus: 'ready' as 'ready' | 'loading' | 'error',
  presence: new Set<(snapshot: DeviceLinkPresenceSnapshot) => void>(),
  control: new Set<(snapshot: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void>(),
  status: new Set<(snapshot: { status: string }) => void>(),
  getState: vi.fn(),
  poolCommand: vi.fn(),
  remotePush: new Set<(push: { deviceId: string; channel: string; payload?: { providerId: string } }, stamp?: unknown) => void>(),
  poolChanged: new Set<(event: { providerId: string }) => void>(),
  remoteInvoke: vi.fn(),
  realCard: false,
  catalogState: 'ready' as 'ready' | 'loading' | 'error',
  shares: [] as unknown[],
  navigate: vi.fn(),
}));

vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: mocks.local }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderShareReceived: () => ({ received: mocks.shares, loaded: true }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
  useDeviceLinkDeviceListRequestState: () => ({ status: mocks.directoryStatus, error: mocks.directoryStatus === 'error' ? 'offline' : null }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: (deviceId?: string) => {
    mocks.deviceReads.push(deviceId);
    return { providers: deviceId && mocks.catalogState === 'ready' ? (mocks.byDevice[deviceId] ?? []) : [],
      loading: !!deviceId && mocks.catalogState === 'loading',
      error: deviceId && mocks.catalogState === 'error' ? 'catalog unavailable' : null, unsupported: false };
  },
}));
vi.mock('@/components/settings/useProviderSubscriptionCard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/settings/useProviderSubscriptionCard')>();
  return { ...actual, useDeviceProviderSubscriptionCard: (...args: Parameters<typeof actual.useDeviceProviderSubscriptionCard>) => {
    if (mocks.realCard) return actual.useDeviceProviderSubscriptionCard(...args);
    const [provider, deviceId] = args;
    mocks.cardReads.push([provider?.id, deviceId]);
    return provider ? (mocks.cards[`${deviceId ?? 'local'}:${provider.id}`] ?? null) : null;
  } };
});
vi.mock('@/components/status/QuotaHoverCard', async () => ({
  QUOTA_WINDOW_COLUMNS: 'grid-cols-test',
  QuotaWindowSubgridContext: (await import('react')).createContext(false),
  QuotaHoverCard: ({ account, hideIdentity }: { account: UsageCardAccount; hideIdentity?: boolean }) => (
    <div data-testid="quota-card" data-hide-identity={String(Boolean(hideIdentity))}
      data-usage={JSON.stringify(account.windows?.map(window => window.window.utilization))}
      data-notices={JSON.stringify(account.notices)}>
      {account.title}
    </div>
  ),
}));

import { GroupMemberQuota, groupMemberQuotaTarget, type GroupMemberQuotaTarget } from '../GroupMemberQuota';
import { useGroupMemberAccounts } from '../GroupMemberAccounts';

const receivedShare = { shareId: 's1', memberId: 'm-s1', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host-s1',
  deviceName: 'David PC', owner: { displayName: 'David', avatarUrl: null, region: 'cn' }, status: 'active', hostOnline: true, hostCapable: true };
const claude = (id: string) => ({ id, name: 'Anthropic', source: 'builtin', connected: true, auth: { method: 'oauth', native: 'claude' } });
const apiKey = (id: string) => ({ id, name: 'OpenRouter', source: 'user', connected: true, auth: { method: 'api-key' } });
const claudeUsage = (fiveHour: number) => ({
  claude: { source: 'oauth-endpoint', updatedAt: Date.now(), subscriptionType: 'max', fiveHour: { utilization: fiveHour, resetsAt: null }, sevenDay: null, scoped: [] },
});
function poolAccount(id: string, patch: Record<string, unknown> = {}) {
  return { id, paused: false, limit: 4, weight: 1, directory: `/${id}`, status: 'ready', running: 0, ...patch };
}
const pool = (accounts: unknown[], providerId = 'anthropic') => ({ providerId, configured: true, strategy: 'expiring', accounts });

async function mountQuota(view: ReactElement) {
  const mounted = render(view);
  await act(async () => {});
  return mounted;
}

async function show(target: GroupMemberQuotaTarget, offline = false) {
  return mountQuota(<GroupMemberQuota id="quota" target={target} offline={offline} />);
}

beforeEach(() => {
  mocks.realCard = false;
  mocks.catalogState = 'ready';
  setDataOwnerGeneration('quota-owner');
  mocks.presence.clear();
  mocks.status.clear();
  mocks.control.clear();
  mocks.getState.mockReset().mockResolvedValue({ linkStatus: 'online' });
  mocks.poolChanged.clear();
  mocks.remotePush.clear();
  mocks.poolCommand.mockReset().mockRejectedValue(new Error('unsupported'));
  mocks.remoteInvoke.mockReset().mockRejectedValue(new Error('unsupported'));
  vi.stubGlobal('electronAPI', { subscriptionAccounts: {
    command: mocks.poolCommand,
    onChanged: (listener: (event: { providerId: string }) => void) => {
      mocks.poolChanged.add(listener);
      return () => mocks.poolChanged.delete(listener);
    },
  }, deviceLink: {
    invoke: mocks.remoteInvoke,
    onRemotePush: (listener: (push: { deviceId: string; channel: string; payload?: { providerId: string } }, stamp?: unknown) => void) => {
      mocks.remotePush.add(listener);
      return () => mocks.remotePush.delete(listener);
    },
    getState: mocks.getState,
    onControlTargetChanged: (listener: (snapshot: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void) => {
      mocks.control.add(listener);
      return () => mocks.control.delete(listener);
    },
    onPresenceChanged: (listener: (snapshot: DeviceLinkPresenceSnapshot) => void) => {
      mocks.presence.add(listener);
      return () => mocks.presence.delete(listener);
    },
    onStatusChanged: (listener: (snapshot: { status: string }) => void) => {
      mocks.status.add(listener);
      return () => mocks.status.delete(listener);
    },
  } });
  mocks.directoryStatus = 'ready';
  mocks.devices = ['mini', 'pc'].map(deviceId => ({ deviceId, online: true, remoteControlEnabled: true, controlEnabled: true }));
  mocks.local = [claude('anthropic')];
  mocks.byDevice = { mini: [claude('anthropic-1a2b')], pc: [apiKey('openrouter')] };
  mocks.deviceReads.length = 0;
  mocks.cardReads.length = 0;
  mocks.cards = { 'local:anthropic': { title: 'This computer’s Claude' }, 'mini:anthropic-1a2b': { title: 'Mini’s Claude' } };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GroupMemberQuota', () => {
  it('coalesces account change bursts and polling behind the pending account RPC', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const finishes: Array<(value: unknown) => void> = [];
    mocks.remoteInvoke.mockImplementation((device: string) => device === 'mini'
      ? new Promise(resolve => { finishes.push(resolve); })
      : Promise.resolve(pool([poolAccount('healthy')])));
    const slow = renderHook(() => useGroupMemberAccounts('anthropic', 'mini', true));
    const healthy = renderHook(() => useGroupMemberAccounts('anthropic', 'pc', true));
    await act(async () => {
      for (let index = 0; index < 3; index++) mocks.remotePush.forEach(listener => listener({
        deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' },
      }));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const slowCalls = () => mocks.remoteInvoke.mock.calls.filter(([device]) => device === 'mini').length;
    expect(slowCalls()).toBe(1);
    expect(healthy.result.current.accounts?.[0].account.id).toBe('healthy');
    await act(async () => finishes[0](pool([poolAccount('obsolete')])));
    expect(slowCalls()).toBe(2);
    expect(slow.result.current.accounts).toBeNull();
    await act(async () => finishes[1](pool([poolAccount('current')])));
    expect(slow.result.current.accounts?.[0].account.id).toBe('current');
    expect(slowCalls()).toBe(2);
  });

  it.each(['unmount', 'hidden', 'owner', 'target'] as const)('discards queued account refresh after %s', async boundary => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const finishes: Array<(value: unknown) => void> = [];
    mocks.remoteInvoke.mockImplementation((device: string) => device === 'mini'
      ? new Promise(resolve => { finishes.push(resolve); })
      : Promise.resolve(pool([poolAccount('other')])));
    const view = renderHook(({ device }) => useGroupMemberAccounts('anthropic', device, true),
      { initialProps: { device: 'mini' } });
    act(() => mocks.remotePush.forEach(listener => listener({
      deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' },
    })));
    if (boundary === 'unmount') view.unmount();
    if (boundary === 'hidden') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      act(() => document.dispatchEvent(new Event('visibilitychange')));
    }
    if (boundary === 'owner') act(() => { setDataOwnerGeneration('other-owner'); view.rerender({ device: 'mini' }); });
    if (boundary === 'target') view.rerender({ device: 'pc' });
    await act(async () => finishes[0](pool([poolAccount('old')])));
    expect(mocks.remoteInvoke.mock.calls.filter(([device]) => device === 'mini')).toHaveLength(boundary === 'owner' ? 2 : 1);
    if (boundary === 'owner') {
      expect(view.result.current.accounts).toBeNull();
      await act(async () => finishes[1](pool([poolAccount('new-owner')])));
      expect(view.result.current.accounts?.[0].account.id).toBe('new-owner');
    }
    if (boundary === 'target') expect(view.result.current.accounts?.[0].account.id).toBe('other');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('keeps the account RPC shared across reconnect effects and refreshes once after it settles', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const finishes: Array<(value: unknown) => void> = [];
    mocks.remoteInvoke.mockImplementation(() => new Promise(resolve => { finishes.push(resolve); }));
    const view = renderHook(() => useGroupMemberAccounts('anthropic', 'mini', true));
    act(() => mocks.status.forEach(listener => listener({ status: 'connecting' })));
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: false } as DeviceLinkPresenceSnapshot)));
    act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: true } as DeviceLinkPresenceSnapshot)));
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(1);
    await act(async () => finishes[0](pool([poolAccount('old')])));
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(2);
    expect(view.result.current.accounts).toBeNull();
    await act(async () => finishes[1](pool([poolAccount('fresh')])));
    expect(view.result.current.accounts?.[0].account.id).toBe('fresh');
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(2);
  });

  it.each(['kimi', 'opencode-go'].flatMap(source =>
    (['presence', 'directory', 'catalog', 'revocation'] as const).map(recovery => ({ source, recovery }))))(
    'retains pending $source quota through group recovery via $recovery', async ({ source, recovery }) => {
    const opencode = source === 'opencode-go';
    const providerId = opencode ? 'opencode-go' : 'kimi-code';
    const channel = opencode ? 'maker:usage:opencode-go' : 'maker:usage:kimi-coding';
    vi.useFakeTimers();
    mocks.realCard = true;
    mocks.getState.mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
    mocks.byDevice.mini = [{ ...apiKey(providerId), auth: { method: 'apiKey' },
      routing: { codex: { upstream: opencode ? 'https://opencode.ai/zen/go/v1' : 'https://api.kimi.com/coding/v1' } } }];
    const value = (usedPercent: number) => ({ status: 'ready', stale: false, snapshot: {
      kind: opencode ? 'opencode-go-quota' : 'kimi-coding-quota', fetchedAt: Date.now(), windows: [{ id: opencode ? 'weekly' : 'limit_7d', limited: false, usedPercent, resetsAt: null }],
    } });
    let finish!: (result: ReturnType<typeof value>) => void;
    const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValue(new Error('recovery reread failed'));
    Object.assign(window.electronAPI.deviceLink, { invoke });
    let offline = false;
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId }} offline={offline} />;
    const mounted = await mountQuota(view());
    expect(invoke).toHaveBeenCalledTimes(1);
    offline = true;
    mocks.directoryStatus = 'error';
    mounted.rerender(view());
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    expect(mocks.deviceReads.at(-1)).toBeUndefined();
    await act(async () => vi.advanceTimersByTime(45_000));
    expect(invoke).toHaveBeenCalledTimes(1);
    if (recovery === 'catalog') mocks.catalogState = 'loading';
    if (recovery === 'revocation') act(() => mocks.control.forEach(listener => listener({
      deviceId: 'mini', enabled: false, disabledControlDeviceIds: ['mini'],
    })));
    if (recovery === 'directory') {
      mocks.directoryStatus = 'ready';
      mocks.devices = [...mocks.devices!];
      mounted.rerender(view());
    } else act(() => mocks.presence.forEach(listener => listener({
      deviceId: 'mini', online: true, remoteControlEnabled: true,
    } as DeviceLinkPresenceSnapshot)));
    expect(invoke).toHaveBeenCalledTimes(1);
    if (recovery === 'catalog') {
      mocks.catalogState = 'error';
      mounted.rerender(view());
      await act(async () => finish(value(38)));
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(invoke).toHaveBeenCalledTimes(1);
      mocks.catalogState = 'ready';
      mounted.rerender(view());
      await act(async () => {});
    } else {
      await act(async () => finish(value(38)));
    }
    if (recovery === 'revocation') {
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('quota-card')).toBeNull();
      invoke.mockResolvedValue(value(76));
      await act(async () => mocks.control.forEach(listener => listener({
        deviceId: 'mini', enabled: true, disabledControlDeviceIds: [],
      })));
      expect(invoke).toHaveBeenCalledTimes(2);
    } else {
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('quota-card').getAttribute('data-usage')).toBe('[38]');
      expect(screen.getByTestId('quota-card').getAttribute('data-notices')).toContain('providerAccountUsage.kimi.stale');
      invoke.mockResolvedValue(value(76));
      await act(async () => vi.advanceTimersByTime(15_000));
      expect(invoke).toHaveBeenCalledTimes(3);
    }
    expect(screen.getByTestId('quota-card').getAttribute('data-usage')).toBe('[76]');
    expect(invoke.mock.calls.every(call => call[0] === 'mini' && call[1] === channel)).toBe(true);
  });

  it.each([
    { status: 'error', recovery: 'presence' },
    { status: 'loading', recovery: 'directory' },
  ] as const)('fences an initial online seed with a $status directory until $recovery', async ({ status, recovery }) => {
    mocks.getState.mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
    mocks.directoryStatus = status;
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    const emit = (deviceId: string) => act(() => mocks.presence.forEach(listener => listener({
      deviceId, online: true, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    emit('other');
    unread();
    if (recovery === 'presence') emit('mini');
    else {
      mocks.directoryStatus = 'ready';
      mocks.devices = [...mocks.devices!];
      mounted.rerender(view());
    }
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it.each(['presence', 'directory'] as const)('waits for fresh peer %s after relay recovery', async (recovery) => {
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    act(() => mocks.status.forEach(listener => listener({ status: 'connecting' })));
    mocks.devices = [...mocks.devices!];
    mounted.rerender(view());
    mocks.directoryStatus = 'error';
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    const emit = (deviceId: string) => act(() => mocks.presence.forEach(listener => listener({
      deviceId, online: true, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    emit('other');
    unread();
    if (recovery === 'presence') emit('mini');
    else {
      mocks.directoryStatus = 'ready';
      mocks.devices = [...mocks.devices!];
      mounted.rerender(view());
    }
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mocks.directoryStatus = 'error';
    mounted.rerender(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it.each(['push', 'seed'] as const)('restores quota from the current local control %s despite a stale disabled row', async (source) => {
    mocks.devices = [{ deviceId: 'mini', online: true, remoteControlEnabled: true, controlEnabled: false }];
    mocks.directoryStatus = 'error';
    if (source === 'seed') mocks.getState.mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: ['other'] });
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' });
    act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: true, remoteControlEnabled: true } as DeviceLinkPresenceSnapshot)));
    if (source === 'push') {
      expect(screen.queryByTestId('quota-card')).toBeNull();
      act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: true, disabledControlDeviceIds: ['other'] })));
    }
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    expect(mocks.cardReads.at(-1)).toEqual(['anthropic-1a2b', 'mini']);
    act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: false, disabledControlDeviceIds: ['mini', 'other'] })));
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
  });

  it('stops reads on local control revocation even when the directory refresh fails', async () => {
    let finishSeed!: (state: { linkStatus: string; disabledControlDeviceIds: string[] }) => void;
    mocks.getState.mockReturnValue(new Promise(resolve => { finishSeed = resolve; }));
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    const control = (deviceId: string, enabled: boolean, disabledControlDeviceIds: string[]) => act(() => {
      mocks.control.forEach(listener => listener({ deviceId, enabled, disabledControlDeviceIds }));
    });
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    control('other', false, ['other']);
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mocks.directoryStatus = 'loading';
    control('mini', false, ['mini', 'other']);
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    await act(async () => finishSeed({ linkStatus: 'online', disabledControlDeviceIds: [] }));
    unread();
    mocks.directoryStatus = 'error';
    mounted.rerender(view());
    act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: true, remoteControlEnabled: true } as DeviceLinkPresenceSnapshot)));
    unread();
    mocks.devices = [...mocks.devices!];
    mocks.directoryStatus = 'ready';
    mounted.rerender(view());
    unread();
    control('mini', true, ['other']);
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mounted.unmount();
    expect(mocks.control.size).toBe(0);
  });

  it.each(['push', 'directory'] as const)('requires current control evidence after a failed seed until %s recovery', async recovery => {
    mocks.getState.mockRejectedValue(new Error('state unavailable'));
    mocks.directoryStatus = 'error';
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    act(() => mocks.presence.forEach(listener => listener({
      deviceId: 'mini', online: true, remoteControlEnabled: true,
    } as DeviceLinkPresenceSnapshot)));
    const unread = () => {
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    if (recovery === 'push') {
      act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: false, disabledControlDeviceIds: ['mini'] })));
      unread();
      act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: true, disabledControlDeviceIds: [] })));
    } else {
      mocks.directoryStatus = 'ready';
      mocks.devices = mocks.devices!.map(row => ({ ...row, controlEnabled: false }));
      mounted.rerender(view());
      unread();
      mocks.devices = mocks.devices!.map(row => ({ ...row, controlEnabled: true }));
      mounted.rerender(view());
    }
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it.each(['initial', 'recovered'] as const)('retains the %s ready target across unrelated directory refreshes', async phase => {
    if (phase === 'recovered') mocks.devices = mocks.devices!.map(row => ({ ...row, online: row.deviceId !== 'mini' }));
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />;
    const mounted = await mountQuota(view());
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    const readable = () => {
      expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
      expect(mocks.deviceReads.at(-1)).toBe('mini');
      expect(mocks.cardReads.at(-1)).toEqual(['anthropic-1a2b', 'mini']);
    };
    if (phase === 'recovered') {
      unread();
      mocks.devices = mocks.devices!.map(row => ({ ...row, online: true }));
      mounted.rerender(view());
    }
    readable();
    for (const status of ['loading', 'error'] as const) {
      mocks.directoryStatus = status;
      mounted.rerender(view());
      readable();
    }
    mocks.devices = mocks.devices!.map(row => row.deviceId === 'mini' ? row : { ...row, online: false });
    mounted.rerender(view());
    readable();
    const emit = (online: boolean) => act(() => mocks.presence.forEach(listener => listener({
      deviceId: 'mini', online, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    emit(false);
    unread();
    mocks.devices = [...mocks.devices!];
    mounted.rerender(view());
    unread();
    mocks.directoryStatus = 'ready';
    mocks.devices = [...mocks.devices!];
    mounted.rerender(view());
    readable();
    mocks.directoryStatus = 'error';
    mounted.rerender(view());
    act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: false, disabledControlDeviceIds: ['mini'] })));
    unread();
    act(() => mocks.control.forEach(listener => listener({ deviceId: 'mini', enabled: true, disabledControlDeviceIds: [] })));
    readable();
    act(() => mocks.status.forEach(listener => listener({ status: 'connecting' })));
    unread();
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    unread();
    emit(true);
    readable();
  });

  it.each([
    { status: 'loading', recovery: 'directory' },
    { status: 'error', recovery: 'presence' },
    { status: 'ready', recovery: 'directory' },
    { status: 'ready', recovery: 'presence' },
  ] as const)('invalidates older peer evidence on a new offline group state during $status', async ({ status, recovery }) => {
    let offline = false;
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={offline} />;
    const mounted = await mountQuota(view());
    const readable = () => expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    const emit = (deviceId: string) => act(() => mocks.presence.forEach(listener => listener({
      deviceId, online: true, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    readable();
    if (recovery === 'presence') emit('mini');
    mocks.directoryStatus = status;
    mounted.rerender(view());
    readable();
    mocks.deviceReads.length = 0;
    mocks.cardReads.length = 0;
    offline = true;
    mounted.rerender(view());
    unread();
    expect(mocks.deviceReads.every(id => id === undefined)).toBe(true);
    expect(mocks.cardReads.every(([provider, id]) => provider === undefined && id === null)).toBe(true);
    emit('other');
    mounted.rerender(view());
    unread();
    if (recovery === 'presence') emit('mini');
    else {
      mocks.directoryStatus = 'ready';
      mocks.devices = [...mocks.devices!];
      mounted.rerender(view());
    }
    readable();
    offline = false;
    mocks.directoryStatus = 'error';
    mounted.rerender(view());
    readable();
    offline = true;
    mounted.rerender(view());
    unread();
  });

  it.each(['error', 'loading'] as const)('keeps a stale-online directory unread while its request is %s', async (status) => {
    mocks.getState.mockResolvedValue({ linkStatus: 'online', disabledControlDeviceIds: [] });
    mocks.directoryStatus = status;
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />;
    const mounted = await mountQuota(view());
    const unread = () => {
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    const emit = (deviceId: string, online: boolean) => act(() => mocks.presence.forEach(listener => listener({
      deviceId, online, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    emit('other', true);
    unread();
    emit('mini', true);
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    emit('mini', false);
    unread();
    mocks.directoryStatus = 'ready';
    mocks.devices = [...mocks.devices!];
    mounted.rerender(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it('requires directory permissions before reading and clears quota when the target row disappears', async () => {
    mocks.devices = null;
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    const unread = () => {
      expect(screen.queryByTestId('quota-card')).toBeNull();
      expect(mocks.deviceReads.at(-1)).toBeUndefined();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    };
    unread();
    const online = { deviceId: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true };
    const emitOnline = () => act(() => mocks.presence.forEach(listener => listener({
      deviceId: 'mini', online: true, remoteControlEnabled: true,
      deviceName: 'Mini', platform: 'darwin', appVersion: 'test', lastSeenAt: 1, busy: false,
    })));
    for (const directory of [[], [{ ...online, deviceId: 'other' }]]) {
      mocks.devices = directory;
      mounted.rerender(view());
      emitOnline();
      unread();
    }
    mocks.devices = [online];
    mounted.rerender(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    for (const directory of [null, []]) {
      mocks.devices = directory;
      mounted.rerender(view());
      emitOnline();
      unread();
    }
    mocks.devices = [{ ...online, controlEnabled: false }];
    mounted.rerender(view());
    emitOnline();
    unread();
    mocks.devices = [online];
    mounted.rerender(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it.each(['stopped', 'unavailable'] as const)('waits for the initial relay state and keeps %s targets unread', async (state) => {
    vi.useFakeTimers();
    let resolve!: (state: { linkStatus: string }) => void;
    let reject!: (error: Error) => void;
    mocks.getState.mockReturnValue(new Promise((done, fail) => { resolve = done; reject = fail; }));
    const mounted = await mountQuota(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />);
    expect(screen.queryByTestId('quota-card')).toBeNull();
    expect(mocks.deviceReads.every(deviceId => deviceId === undefined)).toBe(true);
    expect(mocks.cardReads.every(([providerId, deviceId]) => providerId === undefined && deviceId === null)).toBe(true);
    await act(async () => {
      if (state === 'stopped') resolve({ linkStatus: 'stopped' });
      else reject(new Error('state temporarily unavailable'));
    });
    if (state === 'unavailable') act(() => vi.advanceTimersByTime(8_000));
    expect(screen.getByText(state === 'stopped' ? 'providerGroup.member.quota.offline' : 'providerGroup.member.quota.unavailable')).toBeTruthy();
    expect(screen.queryByTestId('quota-card')).toBeNull();
    expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    if (state === 'stopped') {
      expect(screen.queryByTestId('quota-card')).toBeNull();
      act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: true, remoteControlEnabled: true } as DeviceLinkPresenceSnapshot)));
    }
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mounted.unmount();
  });

  it.each([
    ['stopped', 'online', false],
    ['online', 'stopped', true],
  ] as const)('keeps the newer %s push when an older %s seed arrives', async (push, seed, readable) => {
    let resolve!: (state: { linkStatus: string }) => void;
    mocks.getState.mockReturnValue(new Promise(done => { resolve = done; }));
    await mountQuota(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />);
    expect(screen.queryByTestId('quota-card')).toBeNull();
    act(() => mocks.status.forEach(listener => listener({ status: push })));
    await act(async () => resolve({ linkStatus: seed }));
    expect(Boolean(screen.queryByTestId('quota-card'))).toBe(readable);
    if (!readable) expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
  });

  it('discards an initial relay reply from the previous owner', async () => {
    const replies: Array<(state: { linkStatus: string }) => void> = [];
    mocks.getState.mockImplementation(() => new Promise(resolve => replies.push(resolve)));
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(view());
    setDataOwnerGeneration('next-owner');
    await act(async () => mounted.rerender(view()));
    await act(async () => replies[0]({ linkStatus: 'online' }));
    expect(screen.queryByTestId('quota-card')).toBeNull();
    await act(async () => replies[1]({ linkStatus: 'stopped' }));
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    expect(screen.queryByTestId('quota-card')).toBeNull();
    mocks.devices = [...mocks.devices!];
    mounted.rerender(view());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it.each(['stopped', 'connecting'] as const)('stops remote quota reads when relay is %s despite stale online group and directory snapshots', async (status) => {
    const online = [{ deviceId: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true }];
    mocks.devices = online;
    const remote = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />;
    const mounted = await mountQuota(remote());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    act(() => mocks.status.forEach(listener => listener({ status })));
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    expect(mocks.deviceReads.at(-1)).toBeUndefined();
    for (const directory of [null, [...online]]) {
      mocks.devices = directory;
      mounted.rerender(remote());
      act(() => mocks.presence.forEach(listener => listener({ deviceId: 'mini', online: true, remoteControlEnabled: true } as DeviceLinkPresenceSnapshot)));
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    }
    mounted.rerender(<GroupMemberQuota id="quota" target={{ kind: 'local', providerId: 'anthropic' }} offline={false} />);
    await act(async () => {});
    expect(screen.getByTestId('quota-card').textContent).toBe('This computer’s Claude');
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    mocks.devices = [...online];
    mounted.rerender(remote());
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mounted.unmount();
    expect(mocks.status.size).toBe(0);
    expect(mocks.presence.size).toBe(0);
  });

  it('recovers from target presence while the device directory remains stale after a failed refresh', async () => {
    const device = { deviceId: 'mini', online: false, remoteControlEnabled: true, controlEnabled: true };
    mocks.devices = [device];
    const view = () => <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />;
    const mounted = await mountQuota(view());
    const emit = (deviceId: string, remoteControlEnabled = true) => act(() => {
      const snapshot = { deviceId, online: true, remoteControlEnabled } as DeviceLinkPresenceSnapshot;
      mocks.presence.forEach(listener => listener(snapshot));
    });
    emit('other');
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    emit('mini', false);
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    emit('mini');
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    expect(mocks.devices).toEqual([device]);
    mounted.rerender(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'other', providerId: 'anthropic-1a2b' }} offline />);
    mounted.rerender(view());
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    emit('mini');
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    mocks.devices = [{ ...device, controlEnabled: false }];
    mounted.rerender(view());
    emit('mini');
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    mocks.devices = [device];
    mounted.rerender(view());
    emit('mini');
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    act(() => mocks.status.forEach(listener => listener({ status: 'stopped' })));
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    emit('mini');
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    act(() => mocks.status.forEach(listener => listener({ status: 'online' })));
    emit('mini');
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    setDataOwnerGeneration('another-owner');
    mounted.rerender(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />);
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    mounted.unmount();
    expect(mocks.presence.size).toBe(0);
    expect(mocks.status.size).toBe(0);
  });

  it('recovers quota reads from live device presence without waiting for the cached group status', async () => {
    vi.useFakeTimers();
    mocks.devices = [];
    const view = <GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />;
    const mounted = await mountQuota(view);
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    expect(mocks.deviceReads.every(deviceId => deviceId === undefined)).toBe(true);
    mocks.devices = [{ deviceId: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true }];
    mounted.rerender(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline />);
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    for (const unavailable of [
      { online: false, remoteControlEnabled: true, controlEnabled: true },
      { online: true, remoteControlEnabled: false, controlEnabled: true },
      { online: true, remoteControlEnabled: true, controlEnabled: false },
    ]) {
      mocks.devices = [{ deviceId: 'mini', ...unavailable }];
      mounted.rerender(<GroupMemberQuota id="quota" target={{ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }} offline={false} />);
      expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
      expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    }
  });

  it('reads this computer’s account for this computer', async () => {
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(screen.getByTestId('quota-card').textContent).toBe('This computer’s Claude');
    expect(screen.getByTestId('quota-card').getAttribute('data-hide-identity')).toBe('true');
    expect(mocks.deviceReads.every((deviceId) => deviceId === undefined)).toBe(true);
  });

  it('reads a self member locally despite the remote owner’s stale offline state', async () => {
    const target = groupMemberQuotaTarget({ kind: 'device', agentDeviceId: 'this-computer', providerId: 'anthropic' }, 'group-owner', 'this-computer');
    expect(target).toEqual({ kind: 'local', providerId: 'anthropic' });
    mocks.devices = null;
    mocks.directoryStatus = 'error';
    const view = () => <GroupMemberQuota id="quota" target={target} offline />;
    const mounted = await mountQuota(view());
    const readable = () => {
      expect(screen.getByTestId('quota-card').textContent).toBe('This computer’s Claude');
      expect(mocks.cardReads.at(-1)).toEqual(['anthropic', null]);
      expect(mocks.deviceReads.every(id => id === undefined)).toBe(true);
    };
    readable();
    for (const status of ['connecting', 'stopped', 'online']) {
      act(() => mocks.status.forEach(listener => listener({ status })));
      readable();
    }
    expect(mocks.getState).not.toHaveBeenCalled();
    mocks.local = [claude('another-account')];
    mounted.rerender(view());
    expect(screen.queryByTestId('quota-card')).toBeNull();
    expect(mocks.cardReads.at(-1)).toEqual([undefined, null]);
    mocks.local = [claude('anthropic')];
    mounted.rerender(view());
    await act(async () => {});
    readable();
  });

  it('reads my other computer’s own account through its directory', async () => {
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' });
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
    expect(mocks.cardReads.at(-1)).toEqual(['anthropic-1a2b', 'mini']);
  });

  it.each([
    { kind: 'local' as const, delay: 100 },
    { kind: 'device' as const, delay: 300 },
  ])('waits for the $kind account list before revealing cached quota', async ({ kind, delay }) => {
    vi.useFakeTimers();
    mocks.byDevice.mini = [claude('anthropic')];
    mocks.cards['mini:anthropic'] = { title: 'Mini’s Claude' };
    let finish!: (result: ReturnType<typeof pool>) => void;
    const command = kind === 'local' ? mocks.poolCommand : mocks.remoteInvoke;
    command.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await show(kind === 'local'
      ? { kind, providerId: 'anthropic' }
      : { kind, deviceId: 'mini', providerId: 'anthropic' });
    expect(screen.queryByTestId('quota-card')).toBeNull();
    expect(screen.queryByText('providerGroup.member.quota.loading')).toBeNull();
    act(() => vi.advanceTimersByTime(delay));
    expect(screen.queryByText('providerGroup.member.quota.loading') !== null).toBe(delay >= 200);
    expect(screen.queryByTestId('quota-card')).toBeNull();
    await act(async () => finish(pool([
      poolAccount('default', { identity: 'first@example.com', usage: claudeUsage(90) }),
      poolAccount('work', { identity: 'second@example.com', usage: claudeUsage(25) }),
    ])));
    expect(screen.getAllByTestId('provider-group-member-account')).toHaveLength(2);
    expect(screen.queryByText('providerGroup.member.quota.loading')).toBeNull();
  });

  it('reveals the cached default quota if the first account list does not reply within the grace period', async () => {
    vi.useFakeTimers();
    mocks.poolCommand.mockReturnValue(new Promise(() => {}));
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(screen.queryByTestId('quota-card')).toBeNull();
    act(() => vi.advanceTimersByTime(8_000));
    expect(screen.getByTestId('quota-card').textContent).toBe('This computer’s Claude');
    expect(screen.queryByText('providerGroup.member.quota.loading')).toBeNull();
  });

  it('lists each account with its own quota instead of borrowing the provider card', async () => {
    mocks.poolCommand.mockResolvedValue(pool([
      poolAccount('default', { identity: 'first@example.com', usage: claudeUsage(90) }),
      poolAccount('work', { identity: 'second@example.com', usage: claudeUsage(25) }),
    ]));
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(mocks.poolCommand).toHaveBeenCalledWith({ action: 'read', providerId: 'anthropic' });
    const rows = screen.getAllByTestId('provider-group-member-account');
    expect(rows.map(row => row.querySelector('[title]')?.textContent)).toEqual(['first@example.com', 'second@example.com']);
    expect(rows.map(row => row.querySelector('[data-testid="quota-card"]')?.getAttribute('data-usage'))).toEqual(['[90]', '[25]']);
    expect(rows[1].querySelector('[data-testid="quota-card"]')?.textContent).not.toBe('This computer’s Claude');
  });

  it('reads the accounts of my other computer over device link', async () => {
    mocks.byDevice.mini = [claude('anthropic')];
    mocks.cards = { 'mini:anthropic': { title: 'Mini’s Claude' } };
    mocks.remoteInvoke.mockResolvedValue(pool([
      poolAccount('default', { identity: 'first@example.com' }),
      poolAccount('work', { usage: claudeUsage(25) }),
    ]));
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic' });
    expect(mocks.remoteInvoke).toHaveBeenCalledWith('mini', 'maker:subscription-accounts', [{ action: 'read', providerId: 'anthropic' }]);
    expect(mocks.poolCommand).not.toHaveBeenCalled();
    const rows = screen.getAllByTestId('provider-group-member-account');
    expect(rows[1].querySelector('[title]')?.textContent).toBe('providerGroup.member.accountFallback');
  });

  it('applies remote account pauses immediately on a current device push', async () => {
    mocks.byDevice.mini = [claude('anthropic')];
    mocks.remoteInvoke.mockResolvedValue(pool([poolAccount('work', { usage: claudeUsage(25) })]));
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic' });
    expect(screen.getByTestId('quota-card').getAttribute('data-usage')).toBe('[25]');
    mocks.remoteInvoke.mockResolvedValue(pool([poolAccount('work', { paused: true, usage: claudeUsage(25) })]));
    await act(async () => mocks.remotePush.forEach(listener => listener({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'openai' } })));
    expect(mocks.remoteInvoke).toHaveBeenCalledOnce();
    await act(async () => mocks.remotePush.forEach(listener => listener(
      { deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, { dataOwnerId: 'someone-else', ownerGeneration: 1 },
    )));
    expect(mocks.remoteInvoke).toHaveBeenCalledOnce();
    await act(async () => mocks.remotePush.forEach(listener => listener({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } })));
    expect(screen.queryByTestId('quota-card')).toBeNull();
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(2);
  });

  it('keeps the single card when the other computer cannot list its accounts', async () => {
    mocks.byDevice.mini = [claude('anthropic')];
    mocks.cards = { 'mini:anthropic': { title: 'Mini’s Claude' } };
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic' });
    expect(mocks.remoteInvoke).toHaveBeenCalled();
    expect(screen.queryByTestId('provider-group-member-account')).toBeNull();
    expect(screen.getByTestId('quota-card').textContent).toBe('Mini’s Claude');
  });

  it('hides the name but retains its own quota when only the CLI-origin account remains', async () => {
    mocks.poolCommand.mockResolvedValue(pool([poolAccount('default', { identity: 'me@example.com', usage: claudeUsage(44) })]));
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(mocks.poolCommand).toHaveBeenCalled();
    expect(screen.queryByText('me@example.com')).toBeNull();
    expect(screen.getByTestId('quota-card').getAttribute('data-usage')).toBe('[44]');
  });

  it.each(['anthropic', 'openai'])('lists %s accounts even when all logins need renewal', async (providerId) => {
    mocks.local = [{ ...claude(providerId), connected: providerId === 'openai',
      ...(providerId === 'openai' ? { openAiAccount: { reconnectRequired: true } } : {}) }];
    mocks.cards = {};
    mocks.poolCommand.mockResolvedValue(pool([
      poolAccount('default', { identity: 'first@example.com', status: 'signed-out' }),
      poolAccount('work', { identity: 'second@example.com', status: 'signed-out' }),
    ], providerId));
    await show({ kind: 'local', providerId });
    const rows = screen.getAllByTestId('provider-group-member-account');
    expect(rows.map(row => row.querySelector('[title]')?.textContent)).toEqual(['first@example.com', 'second@example.com']);
    expect(rows.every(row => row.textContent?.includes('subscriptionAccounts.signedOut'))).toBe(true);
  });

  it.each(['ready', 'signed-out'])('shows a single added %s account without its name', async (state) => {
    mocks.poolCommand.mockResolvedValue(pool([
      poolAccount('default', { status: 'signed-out' }),
      poolAccount('work', { identity: 'second@example.com', paused: state === 'paused',
        status: state === 'signed-out' ? 'signed-out' : 'ready',
        usage: state === 'signed-out' ? undefined : claudeUsage(25) }),
    ]));
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(screen.queryByText('second@example.com')).toBeNull();
    if (state === 'signed-out') {
      expect(screen.getByText('subscriptionAccounts.signedOut')).toBeTruthy();
      expect(screen.queryByTestId('quota-card')).toBeNull();
    } else {
      expect(screen.getByTestId('quota-card').textContent).not.toBe('This computer’s Claude');
    }
  });

  it('says why enabled accounts have no bars and excludes paused accounts', async () => {
    mocks.poolCommand.mockResolvedValue(pool([
      poolAccount('default', { identity: 'first@example.com', status: 'signed-out' }),
      poolAccount('work', { identity: 'second@example.com', paused: true, usage: claudeUsage(25) }),
      poolAccount('new', { identity: 'third@example.com' }),
    ]));
    mocks.cards = {};
    await show({ kind: 'local', providerId: 'anthropic' });
    const rows = screen.getAllByTestId('provider-group-member-account');
    expect(rows[0].textContent).toContain('subscriptionAccounts.signedOut');
    expect(rows[0].querySelector('[data-testid="quota-card"]')).toBeNull();
    expect(rows).toHaveLength(2);
    expect(screen.queryByText('second@example.com')).toBeNull();
    expect(rows[1].textContent).toContain('quotaCard.noWindows');
    expect(rows[1].querySelector('[data-testid="quota-card"]')).toBeNull();
  });

  it('removes quota when every account is paused and restores it on enable', async () => {
    mocks.poolCommand.mockResolvedValue(pool([poolAccount('default', { paused: true })]));
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(screen.queryByTestId('quota-card')).toBeNull();
    mocks.poolCommand.mockResolvedValue(pool([poolAccount('default', { usage: claudeUsage(44) })]));
    await act(async () => mocks.poolChanged.forEach(listener => listener({ providerId: 'anthropic' })));
    expect(screen.getByTestId('quota-card').getAttribute('data-usage')).toBe('[44]');
  });

  it('rereads the accounts when they change on this computer', async () => {
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(screen.queryByTestId('provider-group-member-account')).toBeNull();
    mocks.poolCommand.mockResolvedValue(pool([
      poolAccount('default', { identity: 'first@example.com' }),
      poolAccount('work', { identity: 'second@example.com', usage: claudeUsage(25) }),
    ]));
    await act(async () => {
      mocks.poolChanged.forEach(listener => listener({ providerId: 'anthropic' }));
    });
    expect(screen.getAllByTestId('provider-group-member-account')).toHaveLength(2);
  });

  it('does not list accounts for a named or API-key connection', async () => {
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' });
    await show({ kind: 'device', deviceId: 'pc', providerId: 'openrouter' });
    mocks.local = [apiKey('anthropic')];
    await show({ kind: 'local', providerId: 'anthropic' });
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    expect(mocks.poolCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['opened quota and usage', { quota: true, usage: true }, null],
    ['kept quota private', { quota: false, usage: false }, 'providerShare.insights.notShared'],
    ['left the received list', null, 'providerShare.insights.denied'],
  ] as const)('shows only what a sharer allows when they %s', async (_name, capabilities, note) => {
    mocks.shares = capabilities ? [receivedShare] : [];
    const command = vi.fn(async () => ({ version: 1, capabilities, usage: null,
      status: { quota: capabilities?.quota ? 'ready' : 'disabled', usage: capabilities?.usage ? 'not-requested' : 'disabled' },
      quota: capabilities?.quota ? { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
        windows: [{ kind: 'week', label: null, remainingPercent: 70, resetsAt: Date.now() + 86_400_000, windowMinutes: 10_080 }] }] } : null }));
    Object.assign(window.electronAPI, { providerShare: { command, onReceivedChanged: () => () => undefined } });
    await show({ kind: 'share', shareId: 's1' });
    if (note) expect(screen.getByText(note)).toBeTruthy();
    else {
      expect(screen.getByTestId('quota-card').dataset.usage).toBe('[30]');
      act(() => screen.getByRole('button', { name: 'providerShare.insights.usageTitle' }).click());
      expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=providers&receivedShare=s1');
    }
    if (capabilities) expect(command).toHaveBeenCalledWith({ action: 'insights', shareId: 's1', includeUsage: false });
    else expect(command).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'providerShare.insights.usageTitle' }) === null).toBe(note !== null);
    expect(mocks.deviceReads.every((deviceId) => deviceId === undefined)).toBe(true);
    expect(mocks.poolCommand).not.toHaveBeenCalled();
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it('does not read an offline computer', async () => {
    mocks.devices = [{ deviceId: 'mini', online: false, remoteControlEnabled: true, controlEnabled: true }];
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' }, true);
    expect(screen.getByText('providerGroup.member.quota.offline')).toBeTruthy();
    expect(mocks.deviceReads.every((deviceId) => deviceId === undefined)).toBe(true);
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  });

  it('says a provider without a subscription quota has none', async () => {
    await show({ kind: 'device', deviceId: 'pc', providerId: 'openrouter' });
    expect(screen.getByText('providerGroup.member.quota.none')).toBeTruthy();
  });

  it.each([
    { family: 'anthropic', providerId: 'anthropic-sub-0000abcd' },
    { family: 'openai', providerId: 'openai-sub-0000abcd' },
  ] as const)('does not poll per-provider usage for a created $family provider', async ({ family, providerId }) => {
    vi.useFakeTimers();
    mocks.realCard = true;
    mocks.byDevice.mini = [{ id: providerId, name: providerId, source: 'builtin', connected: true,
      auth: { method: 'oauth' }, access: { kind: 'subscription', product: 'test' }, subscriptionPool: family }];
    await show({ kind: 'device', deviceId: 'mini', providerId });
    await act(async () => vi.advanceTimersByTime(45_000));
    expect(screen.getByText('providerGroup.member.quota.none')).toBeTruthy();
    expect(screen.queryByText('providerGroup.member.quota.unavailable')).toBeNull();
    expect(mocks.remoteInvoke.mock.calls.filter(([, channel]) => String(channel).startsWith('maker:usage:'))).toEqual([]);
  });

  it('stops saying it is reading when the quota never arrives', async () => {
    vi.useFakeTimers();
    mocks.cards = {};
    await show({ kind: 'device', deviceId: 'mini', providerId: 'anthropic-1a2b' });
    expect(screen.queryByText('providerGroup.member.quota.loading')).toBeNull();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByText('providerGroup.member.quota.loading')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(8_000);
    });
    expect(screen.getByText('providerGroup.member.quota.unavailable')).toBeTruthy();
  });
});

describe('groupMemberQuotaTarget', () => {
  const member = (kind: 'local' | 'device' | 'share', agentDeviceId: string | null, providerId = 'p') => ({ kind, agentDeviceId, providerId });

  it('reads the group computer for its own entry and this computer for itself', () => {
    expect(groupMemberQuotaTarget(member('local', null), null, 'self')).toEqual({ kind: 'local', providerId: 'p' });
    expect(groupMemberQuotaTarget(member('device', 'mini'), null, 'self')).toEqual({ kind: 'device', deviceId: 'mini', providerId: 'p' });
    expect(groupMemberQuotaTarget(member('local', null), 'studio', 'self')).toEqual({ kind: 'device', deviceId: 'studio', providerId: 'p' });
    expect(groupMemberQuotaTarget(member('device', 'self'), 'studio', 'self')).toEqual({ kind: 'local', providerId: 'p' });
    expect(groupMemberQuotaTarget(member('share', 'share:s1'), 'studio', 'self')).toEqual({ kind: 'share', shareId: 's1' });
  });
});
