// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderShareReceived } from '@cindy/device-link';
import { PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useDevicesPluginEngines } from '@/hooks/usePluginEngines';

import type { ProviderShareReceivedSnapshot } from '../../../../shared/providerShare';
import { ProviderShareUnreachableNote } from '../ProviderShareUnreachableNote';
import { resetProviderShareStoreForTests, useProviderShareReceived } from '../providerShareStore';
import { useProviderShareAgentDevices } from '../useProviderShareAgentDevices';

const localeState = vi.hoisted(() => ({ language: 'en' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: localeState,
    t: (key: string, options?: { name?: string; names?: string; total?: number; count?: number; index?: number }) =>
      key === 'providerShare.received.fromOwner'
        ? `from ${options?.name}`
        : key === 'providerShare.picker.numbered'
          ? `${options?.name} (${options?.index})`
          : key === 'providerShare.picker.offline'
            ? `${options?.name} · offline`
            : key === 'providerShare.picker.unreachable'
              ? `${options?.name} · unreachable`
              : key === 'providerShare.picker.unreachableNoteSingle'
                ? `single:${options?.name}`
                : key === 'providerShare.picker.unreachableNoteMany'
                  ? `many:${options?.names}|total=${options?.total}|count=${options?.count}`
                  : key === 'providerShare.picker.unreachableNote'
                    ? `list:${options?.names}`
                    : key,
  }),
}));

const catalog = vi.hoisted(() => ({
  refresh: vi.fn<(deviceId: string, notification?: unknown) => Promise<void>>(async () => undefined),
  cached: new Set<string>(),
  subscriptions: new Set<string>(),
  stale: new Set<string>(),
}));
vi.mock('@/lib/remoteCatalogSnapshot', () => ({ refreshRemoteCatalogSnapshot: catalog.refresh }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  hasDeviceProvidersInterest: (deviceId: string) => catalog.cached.has(deviceId),
  getCachedDeviceProviders: (deviceId: string) => (catalog.cached.has(deviceId) ? {
    providers: catalog.subscriptions.has(deviceId) ? [{ subscriptionFastPolicy: { allowFast: false } }] : [],
  } : null),
  isSubscriptionShareCatalogStale: (deviceId: string) => catalog.stale.has(deviceId),
  hasSubscriptionShareCatalog: (deviceId: string) => catalog.subscriptions.has(deviceId),
}));

function share(partial: Partial<ProviderShareReceived>): ProviderShareReceived {
  return {
    shareId: 's1',
    memberId: 'm1',
    providerId: 'xd',
    providerLabel: 'Cindy AI',
    hostDeviceId: 'host-1',
    deviceName: "Magi's Mac Mini",
    owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    ...partial,
  };
}

let push: ((list: ProviderShareReceived[]) => void) | null = null;
let catalogPush: ((event: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
let initial: ProviderShareReceived[] = [];
let linkStatus: ((payload: { status: 'online' | 'connecting' | 'stopped' }) => void) | null = null;
let linkPresence: ((payload: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | null = null;
let linkPeerReset: ((payload: { deviceId: string }) => void) | null = null;
let linkControlTarget: ((payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void) | null = null;
const invoke = vi.fn();
const unavailablePresence = [
  { label: 'offline', online: false, remoteControlEnabled: true },
  { label: 'remote control disabled', online: true, remoteControlEnabled: false },
];

function hostShares(...entries: Array<{ shareId: string; status?: 'active' | 'paused' }>) {
  return { shares: entries.map((entry) => ({
    ...share(entry), agentDeviceId: `share:${entry.shareId}`, catalog: null,
  })) };
}

beforeEach(() => {
  resetProviderShareStoreForTests();
  catalog.refresh.mockClear();
  catalog.cached.clear();
  catalog.subscriptions.clear();
  catalog.stale.clear();
  catalogPush = null;
  push = null;
  initial = [];
  linkStatus = null;
  linkPresence = null;
  linkPeerReset = null;
  linkControlTarget = null;
  invoke.mockReset().mockResolvedValue(hostShares());
  setDataOwnerGeneration('owner', 1);
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke,
        onRemotePush: (callback: typeof catalogPush) => { catalogPush = callback; return () => { catalogPush = null; }; },
        onStatusChanged: (callback: typeof linkStatus) => {
          linkStatus = callback;
          return () => { linkStatus = null; };
        },
        onPresenceChanged: (callback: typeof linkPresence) => {
          linkPresence = callback;
          return () => { linkPresence = null; };
        },
        onPeerLinkReset: (callback: typeof linkPeerReset) => {
          linkPeerReset = callback;
          return () => { linkPeerReset = null; };
        },
        onControlTargetChanged: (callback: typeof linkControlTarget) => {
          linkControlTarget = callback;
          return () => { linkControlTarget = null; };
        },
      },
      providerShare: {
        command: vi.fn(async () => initial),
        onReceivedChanged: (cb: (list: ProviderShareReceived[]) => void) => {
          push = cb;
          return () => undefined;
        },
      },
    },
  });
});

afterEach(() => cleanup());

describe('shares behind a temporary directory outage', () => {
  const lost = share({ shareId: 'lost' });
  const healthy = share({ shareId: 'healthy', owner: { displayName: 'Ada', avatarUrl: null, region: 'global' } });
  const snapshotOf = (partial: Partial<ProviderShareReceivedSnapshot>): ProviderShareReceivedSnapshot => ({
    ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 }, confirmedRegions: [], received: [lost, healthy], active: true, ...partial,
  });
  let snapshot: ProviderShareReceivedSnapshot;
  const publish = async (partial: Partial<ProviderShareReceivedSnapshot>) => {
    snapshot = snapshotOf(partial);
    await act(async () => { push?.([]); await Promise.resolve(); await Promise.resolve(); });
  };
  const open = async () => {
    snapshot = snapshotOf({ confirmedRegions: ['global'] });
    vi.mocked(window.electronAPI.providerShare.command).mockImplementation(async () => snapshot as never);
    const view = renderHook(() => ({ store: useProviderShareReceived(), agents: useProviderShareAgentDevices(['share:lost']) }));
    await waitFor(() => expect(view.result.current.agents.devices.map((device) => device.name)).toEqual(['from Magi', 'from Ada']));
    return view.result;
  };
  const outage = { unavailableShareIds: ['lost'], unreachableShareIds: ['lost'] };
  const ids = (list: readonly ProviderShareReceived[] | undefined) => list?.map((item) => item.shareId);

  it('keeps the share out of the received list and only renames the current selection', async () => {
    const result = await open();
    await publish(outage);
    await publish(outage);
    expect(ids(result.current.store.received)).toEqual(['healthy']);
    expect(ids(result.current.store.unreachable)).toEqual(['lost']);
    expect(result.current.agents.isReceived('share:lost')).toBe(false);
    expect(result.current.agents.isKnown('share:lost')).toBe(false);
    expect(result.current.agents.nameFor('share:lost')).toBe('from Magi · unreachable');
    expect(result.current.agents.devices).toEqual([
      { deviceId: 'share:healthy', name: 'from Ada' }, { deviceId: 'share:lost', name: 'from Magi · unreachable' },
    ]);

    await publish({ confirmedRegions: ['global'] });
    expect(result.current.store.unreachable).toBeUndefined();
    expect(result.current.agents.nameFor('share:lost')).toBe('from Magi');
  });

  it.each([
    { label: 'refused', next: { unavailableShareIds: ['lost'] } },
    { label: 'revoked', next: { received: [healthy], confirmedRegions: ['global' as const] } },
    { label: 'paused', next: { received: [{ ...lost, status: 'paused' as const }, healthy], ...outage } },
    { label: 'usable again', next: { unreachableShareIds: ['lost'] } },
    { label: 'signed out', next: { ...outage, received: [], active: false } },
  ])('forgets a share that is $label', async ({ next }) => {
    const result = await open();
    await publish(outage);
    expect(ids(result.current.store.unreachable)).toEqual(['lost']);
    await publish(next);
    expect(result.current.store.unreachable).toBeUndefined();
  });

  it('does not carry the share over to another account', async () => {
    const result = await open();
    await publish(outage);
    act(() => { setDataOwnerGeneration('other-owner', 2); });
    await publish(outage);
    expect(result.current.store).toMatchObject({ received: [] });
    expect(result.current.store.unreachable).toBeUndefined();
    expect(result.current.agents.nameFor('share:lost')).not.toBe('from Magi · unreachable');
  });

  it('keeps the explanation after the received list outlives its retention', async () => {
    const result = await open();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      await publish({ ...outage, regionBudget: { global: { id: 'outage', order: 1, remainingMs: 1_000, generatedAt: Date.now() } } });
      expect(ids(result.current.store.received)).toEqual(['healthy']);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(result.current.store.received).toEqual([]);
      expect(ids(result.current.store.unreachable)).toEqual(['lost']);
    } finally { vi.useRealTimers(); }
  });

  it('ignores local unreachable shares when controlling another computer', async () => {
    snapshot = snapshotOf({ confirmedRegions: ['global'] });
    vi.mocked(window.electronAPI.providerShare.command).mockImplementation(async () => snapshot as never);
    const view = renderHook(() => ({
      store: useProviderShareReceived(),
      controlled: useProviderShareAgentDevices(['share:lost'], 'remote-computer'),
    }));
    await waitFor(() => expect(view.result.current.store.received).toHaveLength(2));
    await publish(outage);
    expect(ids(view.result.current.store.unreachable)).toEqual(['lost']);
    expect(view.result.current.controlled.nameFor('share:lost')).toBe('providerShare.picker.unavailable');
    expect(view.result.current.controlled.devices).not.toContainEqual({
      deviceId: 'share:lost',
      name: 'from Magi · unreachable',
    });
  });

  it('formats single, multi, and over-three unreachable notices naturally without +N in ListFormat', async () => {
    const names = ['Alex', 'Sam', 'Magi', 'Lin', 'Noah'];
    const five = names.map((displayName, index) => share({
      shareId: `lost-${index}`,
      owner: { displayName, avatarUrl: null, region: 'global' },
    }));
    const setOutage = async (items: ProviderShareReceived[]) => {
      const shareIds = items.map((item) => item.shareId);
      await publish({ received: items, unavailableShareIds: shareIds, unreachableShareIds: shareIds });
    };
    const result = await open();
    try {
      localeState.language = 'en';
      await setOutage(five.slice(0, 1));
      const view = render(<ProviderShareUnreachableNote />);
      expect(screen.getByRole('status').textContent).toBe('single:Alex');

      await setOutage(five.slice(0, 2));
      expect(screen.getByRole('status').textContent).toBe('list:Alex and Sam');

      await setOutage(five);
      expect(screen.getByRole('status').textContent).toBe('many:Alex, Sam, Magi|total=5|count=2');

      localeState.language = 'zh-CN';
      view.rerender(<ProviderShareUnreachableNote />);
      expect(screen.getByRole('status').textContent).toBe('many:Alex、Sam、Magi|total=5|count=2');
      for (const item of five) expect(ids(result.current.store.received)).not.toContain(item.shareId);
    } finally {
      localeState.language = 'en';
    }
  });
});

describe('useProviderShareAgentDevices', () => {
  it('refreshes an authorized subscription share on catalog invalidation and ignores custom API shares and unrelated peers', async () => {
    initial = [share({ shareId: 'subscription', providerId: 'openai' }), share({ shareId: 'api' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    catalog.refresh.mockClear();
    catalog.cached.add('share:subscription'); catalog.cached.add('share:api');
    catalog.subscriptions.add('share:subscription');
    act(() => {
      catalogPush?.({ deviceId: 'share:subscription', channel: 'maker:provider:changed', payload: {} });
      catalogPush?.({ deviceId: 'share:api', channel: 'maker:provider:changed', payload: {} });
      catalogPush?.({ deviceId: 'share:unknown', channel: 'maker:provider:changed', payload: {} });
      catalogPush?.({ deviceId: 'share:subscription', channel: 'maker:event', payload: {} });
    });
    expect(catalog.refresh.mock.calls).toEqual([['share:subscription', {}]]);
    catalog.cached.delete('share:subscription');
    act(() => catalogPush?.({ deviceId: 'share:subscription', channel: 'maker:provider:changed', payload: {} }));
    expect(catalog.refresh.mock.calls).toEqual([['share:subscription', {}], ['share:subscription', {}]]);
  });

  it('forwards an expired-directory notification for every active share, excluding paused and unknown shares', async () => {
    initial = [share({ shareId: 'subscription' }), share({ shareId: 'api' }), share({ shareId: 'paused', status: 'paused' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    catalog.refresh.mockClear(); catalog.subscriptions.add('share:subscription');
    const payload = { providerContinuity: { stale: true, remainingMs: 0 } };
    act(() => {
      for (const id of ['subscription', 'api', 'paused', 'unknown'])
        catalogPush?.({ deviceId: `share:${id}`, channel: 'maker:provider:changed', payload });
    });
    expect(catalog.refresh.mock.calls).toEqual([
      ['share:subscription', payload, { retireOnly: true }],
      ['share:api', payload, { retireOnly: true }],
    ]);
  });

  it('refreshes stale subscription catalogs even when a membership snapshot has no changes', async () => {
    initial = [share({ shareId: 'subscription', providerId: 'openai' }), share({ shareId: 'api' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    catalog.refresh.mockClear();
    catalog.cached.add('share:subscription');
    catalog.subscriptions.add('share:subscription');
    catalog.stale.add('share:subscription');
    await act(async () => { push?.(initial); await Promise.resolve(); await Promise.resolve(); });
    expect(catalog.refresh.mock.calls).toEqual([
      ['share:subscription'],
      ['share:api', undefined, { retireOnly: true }],
    ]);
  });
  it('only offers new shares that the controlled host has loaded, even if the controller has more cross-region shares', async () => {
    initial = [share({ shareId: 'both' }), share({ shareId: 'controller-only' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }, { shareId: 'host-only' }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']));
    expect(invoke).toHaveBeenCalledWith('host-b', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, [
      { includeCatalog: false },
    ]);
    expect(result.current.isReceived('share:controller-only')).toBe(true);
  });

  it('retries a not-yet-ready controlled host instead of caching its transient empty list', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValueOnce({ ready: false, shares: [] }).mockResolvedValueOnce(hostShares({ shareId: 'both' }));
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.devices).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps controlled-host shares past the 64-entry catalog limit', async () => {
    initial = Array.from({ length: 130 }, (_, i) => share({ shareId: `s${i}` }));
    invoke.mockResolvedValue(hostShares(
      ...initial.slice(0, 129).map(({ shareId }, i) => ({ shareId, status: i === 65 ? 'paused' as const : 'active' as const })),
      { shareId: 'host-only' },
    ));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices.map((d) => d.deviceId)).toEqual(
      initial.slice(0, 129).filter((_, i) => i !== 65).map(({ shareId }) => `share:${shareId}`),
    ));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('uses only known active share identities and never reads the host catalog', async () => {
    initial = ['valid', 'paused', 'unknown-status', 'mismatched', 'missing-status', 'controller-only']
      .map((shareId) => share({ shareId }));
    const readCatalog = vi.fn(() => { throw new Error('Catalog must not be read for identity discovery'); });
    const valid = { shareId: 'valid', agentDeviceId: 'share:valid', status: 'active' };
    Object.defineProperty(valid, 'catalog', { get: readCatalog });
    invoke.mockResolvedValue({ ready: true, shares: [
      null, [], 42, {}, valid,
      { shareId: 'paused', agentDeviceId: 'share:paused', status: 'paused' },
      { shareId: 'unknown-status', agentDeviceId: 'share:unknown-status', status: 'unknown' },
      { shareId: 'mismatched', agentDeviceId: 'share:valid', status: 'active' },
      { shareId: 'missing-status', agentDeviceId: 'share:missing-status' },
      { shareId: 'host-only', agentDeviceId: 'share:host-only', status: 'active' },
    ] });
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:valid']));
    expect(readCatalog).not.toHaveBeenCalled();
  });

  it('caps readiness backoff and clears the pending retry after recovery', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue({ ready: false, shares: [] });
    vi.useFakeTimers();
    try {
      const { result, unmount } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(invoke).toHaveBeenCalledTimes(1);
      let calls = 1;
      for (const delay of [250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay - 1); });
        expect(invoke).toHaveBeenCalledTimes(calls);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(invoke).toHaveBeenCalledTimes(++calls);
      }
      invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      expect(invoke).toHaveBeenCalledTimes(++calls);
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(invoke).toHaveBeenCalledTimes(calls);

      invoke.mockResolvedValue({ ready: false, shares: [] });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(invoke).toHaveBeenCalledTimes(++calls);
      await act(async () => { await vi.advanceTimersByTimeAsync(249); });
      expect(invoke).toHaveBeenCalledTimes(calls);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(invoke).toHaveBeenCalledTimes(++calls);
      act(() => linkStatus?.({ status: 'stopped' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(invoke).toHaveBeenCalledTimes(calls);
      await act(async () => { linkStatus?.({ status: 'online' }); });
      expect(invoke).toHaveBeenCalledTimes(++calls);
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(invoke).toHaveBeenCalledTimes(calls);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it.each(['local', 'cross-region'])('offers loaded %s shares while another region is not ready', async (available) => {
    const delayed = available === 'local' ? 'cross-region' : 'local';
    initial = [available, delayed, 'controller-only', 'paused'].map((shareId) => share({ shareId }));
    invoke.mockResolvedValue({
      ready: false,
      ...hostShares({ shareId: available }, { shareId: 'paused', status: 'paused' }),
    });
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:' + available]);
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:' + available]);

      invoke.mockResolvedValue({ ready: false, ...hostShares({ shareId: available, status: 'paused' }) });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(result.current.devices).toEqual([]);
      invoke.mockResolvedValue({ ready: true, ...hostShares({ shareId: delayed }) });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:' + delayed]);
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(invoke).toHaveBeenCalledTimes(4);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('keeps current/pending shares while excluding new shares paused or unknown on the controlled host', async () => {
    initial = ['current', 'pending', 'paused', 'unknown'].map((shareId) => share({ shareId }));
    invoke.mockResolvedValue(hostShares({ shareId: 'paused', status: 'paused' }));
    const { result } = renderHook(() => useProviderShareAgentDevices(['share:current', 'share:pending'], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:current', 'share:pending']);
  });

  it.each(['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_NOT_CONNECTED'])('does not fall back to controller shares after %s; retries on focus', async (code) => {
    initial = [share({ shareId: 'both' })];
    invoke.mockRejectedValueOnce(new Error(`[${code}] host unavailable`));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(result.current.devices).toEqual([]);
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    invoke.mockResolvedValue(hostShares());
    act(() => push?.([...initial]));
    await waitFor(() => expect(result.current.devices).toEqual([]));
  });

  it.each([
    ['[DEVICE_LINK_TIMEOUT] slow host', 1],
    ['[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host', 0],
  ] as const)('keeps the confirmed host list only through a temporary failure (%s)', async (failure, kept) => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    invoke.mockRejectedValueOnce(new Error(failure));
    const calls = invoke.mock.calls.length;
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(invoke.mock.calls.length).toBe(calls + 1));
    await act(async () => { await Promise.resolve(); });
    expect(result.current.devices).toHaveLength(kept);
  });

  it('does not use another host’s result or a late disconnected response', async () => {
    initial = [share({ shareId: 'both' })];
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result, rerender } = renderHook(({ host }) => useProviderShareAgentDevices([], host), { initialProps: { host: 'host-b' } });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    rerender({ host: 'host-c' });
    await act(async () => finish(hostShares({ shareId: 'both' })));
    expect(result.current.devices).toEqual([]);
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => linkStatus?.({ status: 'stopped' }));
    await act(async () => finish(hostShares({ shareId: 'both' })));
    expect(result.current.devices).toEqual([]);
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    act(() => linkStatus?.({ status: 'online' }));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
  });

  it.each(['DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_PEER_RESET'])('recovers from %s when only the controlled host comes online', async (code) => {
    initial = [share({ shareId: 'both' })];
    invoke.mockRejectedValueOnce(new Error(`[${code}] host unavailable`));
    const { result, unmount } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(result.current.devices).toEqual([]);
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    await act(async () => {
      linkPresence?.({ deviceId: 'host-c', online: false, remoteControlEnabled: true });
      linkPresence?.({ deviceId: 'host-c', online: true, remoteControlEnabled: true });
      linkPresence?.({ deviceId: 'host-b', online: false, remoteControlEnabled: true });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    expect(invoke).toHaveBeenCalledTimes(2);
    unmount();
    expect(linkPresence).toBeNull();
    expect(linkStatus).toBeNull();
  });

  it.each(unavailablePresence)('ignores an old response after the controlled host recovers from $label', async ({ online, remoteControlEnabled }) => {
    initial = [share({ shareId: 'old' }), share({ shareId: 'new' })];
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    act(() => linkPresence?.({ deviceId: 'host-b', online, remoteControlEnabled }));
    invoke.mockResolvedValue(hostShares({ shareId: 'new' }));
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:new']);
    await act(async () => finish(hostShares({ shareId: 'old' })));
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:new']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each(unavailablePresence)('pauses readiness retries while the controlled host is $label and resumes on presence', async ({ online, remoteControlEnabled }) => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue({ ready: false, ...hostShares({ shareId: 'both' }) });
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      act(() => linkPresence?.({ deviceId: 'host-b', online, remoteControlEnabled }));
      expect(result.current.devices).toEqual([]);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
      await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('invalidates and reloads shares when remote control is toggled while the host stays online', async () => {
    initial = [share({ shareId: 'old' }), share({ shareId: 'new' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'old' }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:old']));
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    invoke.mockClear();
    await act(async () => {
      linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: false });
      linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: false });
      window.dispatchEvent(new Event('focus'));
    });
    expect(result.current.devices).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValue(hostShares({ shareId: 'new' }));
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:new']);
    await act(async () => { linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true }); });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('rejects an in-flight result after an account generation change', async () => {
    initial = [share({ shareId: 'both' })];
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    setDataOwnerGeneration('another-owner', 2);
    await act(async () => finish(hostShares({ shareId: 'both' })));
    expect(result.current.devices).toEqual([]);
  });

  it('retries a failed share query on peer reset without relay or presence changes', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_PEER_RESET] peer reset'));
    const { result, unmount } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    await act(async () => {
      linkPeerReset?.({ deviceId: 'host-c' });
      linkControlTarget?.({ deviceId: 'host-c', enabled: false, disabledControlDeviceIds: ['host-c'] });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { linkPeerReset?.({ deviceId: 'host-b' }); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
    expect(invoke).toHaveBeenCalledTimes(2);
    unmount();
    expect(linkPeerReset).toBeNull();
    expect(linkControlTarget).toBeNull();
  });

  it.each(['peer reset', 'local control disabled'])('ignores an old share response after %s recovery', async (reason) => {
    initial = [share({ shareId: 'old' }), share({ shareId: 'new' })];
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    invoke.mockResolvedValue(hostShares({ shareId: 'new' }));
    await act(async () => {
      if (reason === 'peer reset') linkPeerReset?.({ deviceId: 'host-b' });
      else {
        linkControlTarget?.({ deviceId: 'host-b', enabled: false, disabledControlDeviceIds: ['host-b'] });
        linkControlTarget?.({ deviceId: 'host-b', enabled: true, disabledControlDeviceIds: [] });
      }
    });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:new']);
    await act(async () => finish(hostShares({ shareId: 'old' })));
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:new']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('pauses queries while local control is disabled and resumes when enabled', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue({ ready: false, ...hostShares({ shareId: 'both' }) });
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      act(() => linkControlTarget?.({ deviceId: 'host-b', enabled: false, disabledControlDeviceIds: ['host-b'] }));
      expect(result.current.devices).toEqual([]);
      for (const list of [[...initial], [], [...initial]]) {
        await act(async () => { push?.(list); });
        expect(result.current.devices).toEqual([]);
        expect(invoke).toHaveBeenCalledTimes(1);
      }
      await act(async () => {
        linkPeerReset?.({ deviceId: 'host-b' });
        linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true });
        linkStatus?.({ status: 'online' });
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
      await act(async () => {
        linkControlTarget?.({ deviceId: 'host-b', enabled: true, disabledControlDeviceIds: [] });
      });
      expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
      await act(async () => {
        linkControlTarget?.({ deviceId: 'host-b', enabled: true, disabledControlDeviceIds: [] });
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('observes local control re-enabled while the received list is empty', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    act(() => linkControlTarget?.({ deviceId: 'host-b', enabled: false, disabledControlDeviceIds: ['host-b'] }));
    await act(async () => { push?.([]); });
    await act(async () => {
      linkControlTarget?.({ deviceId: 'host-b', enabled: true, disabledControlDeviceIds: [] });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { push?.([...initial]); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('does not carry a disabled control target to another device', async () => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    const { result, rerender } = renderHook(
      ({ deviceId }) => useProviderShareAgentDevices([], deviceId),
      { initialProps: { deviceId: 'host-b' } },
    );
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    act(() => linkControlTarget?.({ deviceId: 'host-b', enabled: false, disabledControlDeviceIds: ['host-b'] }));
    expect(result.current.devices).toEqual([]);
    await act(async () => { rerender({ deviceId: 'host-c' }); });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('host-c', PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, [{ includeCatalog: false }]);
  });

  it.each(['relay offline', 'peer unavailable'])('does not query on peer reset or local enable while %s', async (reason) => {
    initial = [share({ shareId: 'both' })];
    invoke.mockResolvedValue(hostShares({ shareId: 'both' }));
    const { result } = renderHook(() => useProviderShareAgentDevices([], 'host-b'));
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    await act(async () => {
      if (reason === 'relay offline') linkStatus?.({ status: 'connecting' });
      else linkPresence?.({ deviceId: 'host-b', online: false, remoteControlEnabled: true });
      linkPeerReset?.({ deviceId: 'host-b' });
      linkControlTarget?.({ deviceId: 'host-b', enabled: true, disabledControlDeviceIds: [] });
      window.dispatchEvent(new Event('focus'));
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.current.devices).toEqual([]);
    await act(async () => {
      if (reason === 'relay offline') linkStatus?.({ status: 'online' });
      else linkPresence?.({ deviceId: 'host-b', online: true, remoteControlEnabled: true });
    });
    expect(result.current.devices.map((d) => d.deviceId)).toEqual(['share:both']);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('names shares by owner only (numbering repeats), never by the sharer’s computer', async () => {
    initial = [
      share({ shareId: 'a' }),
      share({ shareId: 'b', status: 'paused', deviceName: 'Studio' }),
      share({ shareId: 'c', providerLabel: 'Anthropic', deviceName: 'Laptop' }),
    ];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.devices).toEqual([
      { deviceId: 'share:a', name: 'from Magi' },
      { deviceId: 'share:c', name: 'from Magi' },
    ]);
    expect(result.current.nameFor('share:b')).toBe('from Magi (2)');
    expect(JSON.stringify(result.current.devices)).not.toMatch(/Mac Mini|Studio|Laptop/);
    expect(result.current.nameFor('device-123')).toBeNull();
    expect(result.current.isKnown('share:b')).toBe(true);
    expect(result.current.isKnown('share:zzz')).toBe(false);
    expect(result.current.isReceived('share:b')).toBe(true);
    expect(result.current.isReceived('share:zzz')).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps a share listed and marked while its owner computer is temporarily offline', async () => {
    initial = [share({ shareId: 'a' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => { push?.([share({ shareId: 'a', hostOnline: false, hostCapable: false })]); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.devices).toEqual([{ deviceId: 'share:a', name: 'from Magi · offline' }]);
    expect(result.current.nameFor('share:a')).toBe('from Magi · offline');
    await act(async () => { push?.([share({ shareId: 'a', hostOnline: false, standbyOnline: true })]); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.devices).toEqual([{ deviceId: 'share:a', name: 'from Magi' }]);
    await act(async () => { push?.([share({ shareId: 'a' })]); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.devices).toEqual([{ deviceId: 'share:a', name: 'from Magi' }]);
  });

  it('keeps the current paused or removed share so the task can see and leave it', async () => {
    initial = [share({ shareId: 'paused', status: 'paused' })];
    const { result } = renderHook(() => useProviderShareAgentDevices(['share:paused', 'share:gone', 'device-1']));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.devices.map((device) => device.deviceId)).toEqual(['share:paused', 'share:gone']);
    expect(result.current.devices[1].name).toBe('providerShare.picker.unavailable');
  });

  it('does not treat the not-yet-loaded list as removed', () => {
    Object.assign(window.electronAPI.providerShare, { command: vi.fn(() => new Promise(() => undefined)) });
    const { result } = renderHook(() => useProviderShareAgentDevices(['share:x']));
    expect(result.current.loaded).toBe(false);
    expect(result.current.isKnown('share:x')).toBe(true);
    expect(result.current.isReceived('share:x')).toBe(false);
    expect(result.current.devices).toEqual([]);
  });

  it('treats the empty list pushed on disconnect as temporarily unknown, not removed', async () => {
    initial = [share({ shareId: 'a' })];
    const { result } = renderHook(() => useProviderShareAgentDevices(['share:a']));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    catalog.cached.add('share:a');
    await act(async () => { push?.([]); await Promise.resolve(); await Promise.resolve(); });
    expect(catalog.refresh).not.toHaveBeenCalled();
    expect(result.current.isKnown('share:a')).toBe(true);
  });

  it('refreshes catalogs of shares whose availability changed and of cached removed shares', async () => {
    initial = [share({ shareId: 'a' }), share({ shareId: 'b' }), share({ shareId: 'c' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    catalog.cached.add('share:c');
    await act(async () => {
      push?.([share({ shareId: 'a' }), share({ shareId: 'b', hostOnline: false })]);
      await Promise.resolve(); await Promise.resolve();
    });
    expect(catalog.refresh.mock.calls.map(([deviceId]) => deviceId).sort()).toEqual(['share:a', 'share:b', 'share:c']);
    expect(catalog.refresh.mock.calls.find(([deviceId]) => deviceId === 'share:a'))
      .toEqual(['share:a', undefined, { retireOnly: true }]);
    expect(result.current.devices.map((device) => device.deviceId)).toEqual(['share:a', 'share:b']);
  });

  it('clears paused and removed share catalogs immediately', async () => {
    initial = [share({ shareId: 'a' }), share({ shareId: 'b' }), share({ shareId: 'c' })];
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => {
      push?.([share({ shareId: 'a' }), share({ shareId: 'b', status: 'paused' })]);
      await Promise.resolve(); await Promise.resolve();
    });
    const revoked = { providerContinuity: { stale: true, remainingMs: 0 } };
    expect(catalog.refresh).toHaveBeenCalledWith('share:b', revoked);
    expect(catalog.refresh).toHaveBeenCalledWith('share:c', revoked, { retireOnly: true });
    expect(catalog.refresh).not.toHaveBeenCalledWith('share:a', expect.anything());
  });

  it('separates plugin engine shares into pluginEngineDevices and refreshes a loaded picker when catalog push arrives', async () => {
    initial = [
      share({ shareId: 'builtin', providerId: 'anthropic', providerLabel: 'Anthropic' }),
      share({ shareId: 'plugin', providerId: 'acp-plugin:dsh-acp:dsh', providerLabel: 'DeepSeek Harness' }),
    ];
    let offeredModels = [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }];
    invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'share:plugin' && channel === 'maker:list-plugin-engines') {
        return [{
          key: 'dsh-acp:dsh',
          providerId: 'acp-plugin:dsh-acp:dsh',
          ghostId: 'dsh-acp',
          harnessId: 'dsh',
          name: 'DeepSeek Harness',
          availability: { state: 'available' },
          models: offeredModels,
          permissionModes: [{ id: 'ask', displayName: 'Ask' }],
          defaultPermissionMode: 'ask',
          remoteUse: { supported: true, shareSupported: true, enabled: true },
        }];
      }
      return null;
    });
    const { result } = renderHook(() => useProviderShareAgentDevices());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.devices).toEqual([{ deviceId: 'share:builtin', name: 'from Magi' }]);
    expect(result.current.pluginEngineDevices).toEqual([{ deviceId: 'share:plugin', name: 'from Magi' }]);
    expect(result.current.nameFor('share:plugin')).toBe('from Magi');
    expect(result.current.isKnown('share:plugin')).toBe(true);
    expect(result.current.isReceived('share:plugin')).toBe(true);

    const picker = renderHook(() => useDevicesPluginEngines(['share:plugin']));
    await act(async () => {
      catalogPush?.({ deviceId: 'share:plugin', channel: 'maker:provider:changed', payload: {} });
      await Promise.resolve();
    });
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => { picker.result.current.read(); });
    await waitFor(() => expect(picker.result.current.catalogues.get('share:plugin')?.[0]?.models).toEqual(offeredModels));
    offeredModels = [{ id: 'deepseek-v4-lite', displayName: 'DeepSeek V4 Lite' }];
    await act(async () => {
      catalogPush?.({ deviceId: 'share:plugin', channel: 'maker:provider:changed', payload: {} });
    });
    await waitFor(() => expect(picker.result.current.catalogues.get('share:plugin')?.[0]?.models).toEqual(offeredModels));
  });
});
