// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareReceivedSnapshot } from '../../shared/providerShare';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resetProviderShareStoreForTests, useProviderShareReceived } from '@/features/provider-share/providerShareStore';

vi.mock('@/hooks/useDeviceProviders', () => ({
  hasDeviceProvidersInterest: () => false, getCachedDeviceProviders: () => null,
  isSubscriptionShareCatalogStale: () => false, hasSubscriptionShareCatalog: () => false,
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({ hasDeviceCapabilitiesInterest: () => false }));
vi.mock('@/lib/remoteCatalogSnapshot', () => ({
  refreshRemoteCatalogSnapshot: vi.fn(async () => {}), wasShareCatalogRecovered: () => false,
}));

const share: ProviderShareReceived = {
  shareId: 's1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Shared Anthropic',
  hostDeviceId: 'host', deviceName: 'Host', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};
const display = { shareId: share.shareId, providerLabel: share.providerLabel, owner: share.owner };
let snapshot: ProviderShareReceivedSnapshot;
let push: (value: readonly ProviderShareReceived[]) => void;
const fresh = (order = 1): ProviderShareReceivedSnapshot => ({
  ownerStamp: { dataOwnerId: 'recipient', ownerGeneration: 1 }, received: [share],
  active: true, confirmedRegions: ['global'],
  regionBudget: { global: { id: 'source-' + order, order, remainingMs: 100, generatedAt: Date.now() } },
});
const publish = async (next: ProviderShareReceivedSnapshot) => {
  snapshot = next;
  await act(async () => { push(next.received); });
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  resetProviderShareStoreForTests();
  window.localStorage.clear();
  setDataOwnerGeneration('recipient', 1);
  snapshot = fresh();
  Object.assign(window, { electronAPI: { providerShare: {
    command: async () => snapshot,
    onReceivedChanged: (listener: typeof push) => { push = listener; return () => {}; },
  } } });
});
afterEach(() => { cleanup(); resetProviderShareStoreForTests(); vi.useRealTimers(); });

it('keeps only display metadata for an unavailable share, and restores it only after fresh authority', async () => {
  const hook = renderHook(() => useProviderShareReceived());
  await act(async () => {});
  expect(hook.result.current.received).toEqual([share]);
  await publish({ ...snapshot, confirmedRegions: [], unavailableShareIds: [share.shareId] });
  expect(hook.result.current.received).toEqual([]);
  expect(hook.result.current.unavailableReceived).toEqual([display]);
  expect(hook.result.current.unavailableReceived?.[0]).not.toHaveProperty('memberId');
  expect(hook.result.current.unavailableReceived?.[0]).not.toHaveProperty('status');
  await publish(fresh(2));
  expect(hook.result.current.received).toEqual([share]);
  expect(hook.result.current.unavailableReceived).toBeUndefined();
});

it('turns a timed-out display lease into an unavailable row without retaining usable membership', async () => {
  const hook = renderHook(() => useProviderShareReceived());
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(101); });
  expect(hook.result.current.received).toEqual([]);
  expect(hook.result.current.unavailableReceived).toEqual([display]);
  await publish({ ...fresh(2), received: [] });
  expect(hook.result.current.unavailableReceived).toBeUndefined();
});

it('removes unavailable display metadata on an authoritative empty list, sign-out, or owner switch', async () => {
  const hook = renderHook(() => useProviderShareReceived());
  await act(async () => {});
  await publish({ ...snapshot, confirmedRegions: [], unavailableShareIds: [share.shareId] });
  expect(hook.result.current.unavailableReceived).toEqual([display]);
  await publish({ ...fresh(2), received: [] });
  expect(hook.result.current.unavailableReceived).toBeUndefined();
  await publish({ ...fresh(3), confirmedRegions: [], unavailableShareIds: [share.shareId] });
  await publish({ ...snapshot, active: false, received: [] });
  expect(hook.result.current.unavailableReceived).toBeUndefined();
  await publish({ ...fresh(4), confirmedRegions: [], unavailableShareIds: [share.shareId] });
  await act(async () => { setDataOwnerGeneration('other', 2); hook.rerender(); });
  expect(hook.result.current.received).toEqual([]);
  expect(hook.result.current.unavailableReceived).toBeUndefined();
});

it.each(['unavailable', 'expired'] as const)('clears peer-region display metadata only when its own directory confirms removal (%s)', async failure => {
  snapshot = { ...fresh(), confirmedRegions: ['cn'], shareBudgetRegions: { s1: 'cn' },
    regionBudget: { cn: { id: 'cn-1', order: 1, remainingMs: 100, generatedAt: Date.now() } } };
  const hook = renderHook(() => useProviderShareReceived());
  await act(async () => {});
  if (failure === 'unavailable') {
    await publish({ ...snapshot, confirmedRegions: [], unavailableShareIds: ['s1'] });
  } else {
    await act(async () => { await vi.advanceTimersByTimeAsync(101); });
  }
  expect(hook.result.current.received).toEqual([]);
  expect(hook.result.current.unavailableReceived?.map(share => share.shareId)).toEqual(['s1']);
  await publish({ ...fresh(2), received: [] });
  expect(hook.result.current.unavailableReceived?.map(share => share.shareId)).toEqual(['s1']);
  await publish({ ...fresh(3), received: [], confirmedRegions: ['cn'],
    regionBudget: { cn: { id: 'cn-2', order: 2, remainingMs: 100, generatedAt: Date.now() } } });
  expect(hook.result.current.unavailableReceived).toBeUndefined();
});
