import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, expect, it, vi } from 'vitest';
import type { UsageHistoryDevice } from '@/hooks/useUsageHistory';
import { readDesktopRecapConnections } from '../recapConnections';

const mocks = vi.hoisted(() => ({ local: vi.fn(), peer: vi.fn(), engines: vi.fn() }));
vi.mock('@/hooks/useDeviceProviders', () => ({ prefetchDeviceProviders: mocks.peer }));
vi.mock('@/hooks/usePluginEngines', () => ({ revalidateRemotePluginEngines: mocks.engines }));
vi.mock('@/lib/providersSnapshotStore', () => ({ loadProvidersSnapshot: mocks.local }));
vi.mock('../UsageDeviceSelect', () => ({ USAGE_DEVICE_ALL: 'all', USAGE_DEVICE_LOCAL: 'local' }));

const device = (
  deviceId: string,
  status: UsageHistoryDevice['status'] = 'ok',
): UsageHistoryDevice => ({
  deviceId,
  status,
  platform: 'darwin',
  name: deviceId,
  syncedAt: 1,
  isSelf: deviceId === 'me',
});
const roster = [
  device('me'),
  device('share:other'),
  device('peer'),
  device('peer'),
  device('offline', 'offline'),
  device('blocked', 'remote-disabled'),
  device(sharedTaskHostPeer('task', 'shared')),
  { ...device('phone'), platform: 'ios' },
  { ...device('harmony-phone'), platform: 'harmonyos' },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('reads just the selected computer and uses its plugin subscription pool', async () => {
  const providerId = 'acp-plugin:cindy-antigravity-acp:agy';
  const invoke = vi
    .fn()
    .mockResolvedValue({ providerId, accounts: [{ status: 'ready', identity: 'a@example.test' }] });
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
  mocks.peer.mockResolvedValue({
    providers: [{ id: 'xai', connected: true, subscriptionAccountKeys: ['xai:test'] }],
  });
  mocks.engines.mockResolvedValue({
    kind: 'current',
    engines: [{ providerId, accounts: {}, availability: { state: 'available' } }],
  });
  const result = await readDesktopRecapConnections('peer', roster, () => true);
  expect(result).toEqual({ counts: { providers: 2, accounts: 2 }, partial: false });
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.peer).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('peer', 'maker:subscription-accounts', [
    { action: 'read', providerId },
  ]);
});

it('combines only permitted computers and ignores a local snapshot from another account', async () => {
  vi.stubGlobal('window', { electronAPI: { maker: { listPluginEngines: async () => [] } } });
  mocks.local.mockResolvedValue({
    dataOwnerId: 'previous',
    ownerGeneration: 10,
    providers: [{ id: 'old', connected: true }],
  });
  mocks.peer.mockResolvedValue({ providers: [{ id: 'api', connected: true }] });
  mocks.engines.mockResolvedValue({ kind: 'current', engines: [] });
  const result = await readDesktopRecapConnections('all', roster, () => true);
  expect(result).toEqual({ counts: { providers: 1, accounts: 0 }, partial: true });
  expect(mocks.peer.mock.calls.map(([id]) => id)).toEqual(['peer']);
  expect(mocks.engines.mock.calls.map(([id]) => id)).toEqual(['peer']);
});
