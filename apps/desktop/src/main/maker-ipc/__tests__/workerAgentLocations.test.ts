import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';

const io = vi.hoisted(() => ({
  canUseDeviceLink: true,
  boundaryPending: false,
  revokedByRemote: new Set<string>(),
  handleListDevices: vi.fn(),
  getReceivedShares: vi.fn(() => [] as Array<{
    shareId: string;
    status: 'active' | 'paused';
    providerLabel: string;
    memberId?: string;
    providerId?: string;
    owner: { displayName: string; region?: 'global' | 'cn' };
  }>),
  providerShareAgentDeviceId: vi.fn((id: string) => `share:${id}`),
}));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseDeviceLink: io.canUseDeviceLink }),
}));
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => io.boundaryPending,
  onAppSessionInvalidated: () => () => {},
  onAppSessionCommitted: () => () => {},
}));
vi.mock('../../device-link/ipc.js', () => ({
  handleListDevices: io.handleListDevices,
  defaultDeps: vi.fn(() => ({})),
}));
vi.mock('../../device-link/index.js', () => ({
  isAccessRevokedByPeer: (id: string) => io.revokedByRemote.has(id),
}));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  getReceivedShares: io.getReceivedShares,
  providerShareAgentDeviceId: io.providerShareAgentDeviceId,
}));

import {
  createCachedWorkerAgentLocationsReader,
  listWorkerAgentLocations,
  readWorkerAgentLocations,
} from '../workerAgentLocations.js';
import { createGhostAgentModelsCache } from '../../cindy-brain/ghostAgentModels.js';

function device(overrides: Partial<DeviceLinkDeviceView>): DeviceLinkDeviceView {
  return {
    deviceId: 'mac-mini',
    name: 'Mac mini',
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

describe('listWorkerAgentLocations', () => {
  beforeEach(() => {
    io.canUseDeviceLink = true;
    io.boundaryPending = false;
    io.revokedByRemote.clear();
    io.handleListDevices.mockReset();
    io.getReceivedShares.mockReset();
    io.providerShareAgentDeviceId.mockClear();
    io.handleListDevices.mockResolvedValue({ devices: [] });
    io.getReceivedShares.mockReturnValue([]);
  });

  it('uses the outbound grant when an online directory arrives after revocation', async () => {
    const directory = { devices: [device({}), device({ deviceId: 'other', name: 'Other' })] };
    let finish!: (value: typeof directory) => void;
    io.handleListDevices.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    io.handleListDevices.mockResolvedValue(directory);
    const pending = listWorkerAgentLocations();
    io.revokedByRemote.add('mac-mini');
    finish(directory);
    const other = { agentDeviceId: 'other', name: 'Other' };
    await expect(pending).resolves.toEqual([other]);
    await expect(listWorkerAgentLocations()).resolves.toEqual([other]);
    io.revokedByRemote.delete('mac-mini');
    await expect(listWorkerAgentLocations()).resolves.toEqual([{ agentDeviceId: 'mac-mini', name: 'Mac mini' }, other]);
  });

  it.each([
    { label: 'signed-out or local mode', boundaryPending: false, expectedStatus: 'complete' as const },
    { label: 'owner boundary switch', boundaryPending: true, expectedStatus: 'degraded' as const },
  ])('skips device directory and shares when Device Link is unavailable ($label)', async ({ boundaryPending, expectedStatus }) => {
    io.canUseDeviceLink = false;
    io.boundaryPending = boundaryPending;
    io.handleListDevices.mockResolvedValue({ devices: [device({})] });
    io.getReceivedShares.mockReturnValue([
      { shareId: 's1', status: 'active', providerLabel: 'Claude API', owner: { displayName: 'Ann' } },
    ]);

    await expect(readWorkerAgentLocations()).resolves.toEqual({
      status: expectedStatus,
      locations: [],
    });
    expect(io.handleListDevices).not.toHaveBeenCalled();
    expect(io.getReceivedShares).not.toHaveBeenCalled();
  });

  it.each(['stale', 'partial'] as const)('marks a $flag directory as degraded', async flag => {
    io.handleListDevices.mockResolvedValue({ devices: [], [flag]: true });

    await expect(readWorkerAgentLocations()).resolves.toEqual({ status: 'degraded', locations: [] });
  });

  it('projects minimal favorite identity only when explicitly requested', async () => {
    io.getReceivedShares.mockReturnValue([{ shareId: 's1', memberId: 'm1', providerId: 'p1',
      status: 'active', providerLabel: 'Provider', owner: { displayName: 'Owner', region: 'global' } }]);
    const identity = { shareId: 's1', memberId: 'm1', providerId: 'p1', owner: { region: 'global' } };
    expect((await readWorkerAgentLocations({ favoriteSources: true })).locations).toEqual([
      { agentDeviceId: 'share:s1', name: 'Provider · Owner', favoriteSource: identity },
    ]);
    expect((await readWorkerAgentLocations()).locations).toEqual([
      { agentDeviceId: 'share:s1', name: 'Provider · Owner' },
    ]);
  });

  it('lists online remote-control computers and active shares, excluding this computer', async () => {
    io.handleListDevices.mockResolvedValue({
      devices: [
        device({}),
        device({ deviceId: 'self', name: 'This Mac', isSelf: true }),
        device({ deviceId: 'offline', name: 'Offline', online: false }),
        device({ deviceId: 'phone', name: 'iPhone', platform: 'ios' }),
      ],
    });
    io.getReceivedShares.mockReturnValue([
      { shareId: 's1', status: 'active', providerLabel: 'Claude API', owner: { displayName: 'Ann' } },
      { shareId: 's2', status: 'paused', providerLabel: 'Paused', owner: { displayName: 'Bob' } },
    ]);
    await expect(listWorkerAgentLocations()).resolves.toEqual([
      { agentDeviceId: 'mac-mini', name: 'Mac mini' },
      { agentDeviceId: 'share:s1', name: 'Claude API · Ann' },
    ]);
  });

  it('omits computers when the device list fails and still returns active shares', async () => {
    io.handleListDevices.mockRejectedValue(new Error('cloud down'));
    io.getReceivedShares.mockReturnValue([
      { shareId: 's1', status: 'active', providerLabel: 'Claude API', owner: { displayName: 'Ann' } },
    ]);
    await expect(listWorkerAgentLocations()).resolves.toEqual([
      { agentDeviceId: 'share:s1', name: 'Claude API · Ann' },
    ]);
  });

  it('does not cache fallback locations after a failed device read and recovers on retry', async () => {
    const cache = createGhostAgentModelsCache();
    io.handleListDevices
      .mockRejectedValueOnce(new Error('cloud down'))
      .mockResolvedValueOnce({ devices: [device({})] });
    io.getReceivedShares.mockReturnValue([
      { shareId: 's1', status: 'active', providerLabel: 'Claude API', owner: { displayName: 'Ann' } },
    ]);

    await expect(cache.locations('owner', readWorkerAgentLocations)).resolves.toBeUndefined();
    await expect(cache.locations('owner', readWorkerAgentLocations)).resolves.toEqual([
      { agentDeviceId: 'mac-mini', name: 'Mac mini' },
      { agentDeviceId: 'share:s1', name: 'Claude API · Ann' },
    ]);
    expect(io.handleListDevices).toHaveBeenCalledTimes(2);
  });

  it('shares an in-flight location read for the same owner and retries after failure', async () => {
    const cache = createGhostAgentModelsCache();
    io.handleListDevices
      .mockRejectedValueOnce(new Error('cloud down'))
      .mockResolvedValueOnce({ devices: [device({})] });

    const first = cache.locations('owner', readWorkerAgentLocations);
    const second = cache.locations('owner', readWorkerAgentLocations);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBeUndefined();
    expect(secondResult).toBeUndefined();
    expect(io.handleListDevices).toHaveBeenCalledTimes(1);

    await expect(cache.locations('owner', readWorkerAgentLocations)).resolves.toEqual([
      { agentDeviceId: 'mac-mini', name: 'Mac mini' },
    ]);
    expect(io.handleListDevices).toHaveBeenCalledTimes(2);
  });

  it('caches complete device directories with SWR, live revocation/share filtering, and owner/generation invalidation', async () => {
    let now = 1_000;
    let owner = 'owner-a';
    let dirGen = 1;
    let fetchCount = 0;
    let currentDevices = [device({ deviceId: 'win-a', name: 'Win A' })];
    const deferredRefreshes: Array<PromiseWithResolvers<{ devices: typeof currentDevices }>> = [];
    const listDevices = vi.fn(() => {
      fetchCount += 1;
      if (fetchCount === 2) {
        const pending = Promise.withResolvers<{ devices: typeof currentDevices }>();
        deferredRefreshes.push(pending);
        return pending.promise;
      }
      return Promise.resolve({ devices: currentDevices });
    });
    const reader = createCachedWorkerAgentLocationsReader({
      captureOwner: () => owner,
      directoryGeneration: () => dirGen,
      now: () => now,
      freshMs: 30_000,
      swrMs: 120_000,
      listDevices,
    });

    const cold = await reader.read({ favoriteSources: true });
    expect(cold).toEqual({ status: 'complete', locations: [{ agentDeviceId: 'win-a', name: 'Win A' }] });
    expect(listDevices).toHaveBeenCalledTimes(1);

    now += 15_000;
    io.revokedByRemote.add('win-a');
    io.getReceivedShares.mockReturnValue([
      { shareId: 's-live', memberId: 'm1', providerId: 'p1', status: 'active', providerLabel: 'Claude', owner: { displayName: 'Bob', region: 'cn' } },
    ]);
    const warm = await reader.read({ favoriteSources: true });
    expect(warm.status).toBe('complete');
    expect(warm.locations.map(l => l.agentDeviceId)).toEqual(['share:s-live']);
    expect(listDevices).toHaveBeenCalledTimes(1);

    io.revokedByRemote.delete('win-a');
    io.getReceivedShares.mockReturnValue([]);
    now += 20_000;
    const swr1 = await reader.read();
    const swr2 = await reader.read();
    expect(swr1).toEqual({ status: 'complete', locations: [{ agentDeviceId: 'win-a', name: 'Win A' }] });
    expect(swr2).toEqual({ status: 'complete', locations: [{ agentDeviceId: 'win-a', name: 'Win A' }] });
    expect(listDevices).toHaveBeenCalledTimes(2);

    currentDevices = [device({ deviceId: 'win-b', name: 'Win B' })];
    deferredRefreshes[0]!.resolve({ devices: currentDevices });
    await Promise.resolve();
    await Promise.resolve();
    const afterBg = await reader.read();
    expect(afterBg).toEqual({ status: 'complete', locations: [{ agentDeviceId: 'win-b', name: 'Win B' }] });
    expect(listDevices).toHaveBeenCalledTimes(2);

    owner = 'owner-b';
    currentDevices = [device({ deviceId: 'win-owner-b', name: 'Win Owner B' })];
    const switched = await reader.read();
    expect(switched).toEqual({ status: 'complete', locations: [{ agentDeviceId: 'win-owner-b', name: 'Win Owner B' }] });
    expect(listDevices).toHaveBeenCalledTimes(3);

    dirGen += 1;
    await reader.read();
    expect(listDevices).toHaveBeenCalledTimes(4);

    reader.invalidate();
    await reader.read();
    expect(listDevices).toHaveBeenCalledTimes(5);
  });

  it.each(['stale', 'partial'] as const)('does not cache a $flag directory result and retries after recovery', async flag => {
    let now = 1_000;
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [], [flag]: true })
      .mockResolvedValueOnce({ devices: [device({ deviceId: 'recovered', name: 'Recovered' })] });
    const reader = createCachedWorkerAgentLocationsReader({
      captureOwner: () => 'owner',
      now: () => now,
      freshMs: 30_000,
      swrMs: 120_000,
      listDevices,
    });

    await expect(reader.read()).resolves.toEqual({ status: 'degraded', locations: [] });
    now += 1;
    await expect(reader.read()).resolves.toEqual({
      status: 'complete', locations: [{ agentDeviceId: 'recovered', name: 'Recovered' }],
    });
    expect(listDevices).toHaveBeenCalledTimes(2);
  });
});
