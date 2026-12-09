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

import { listWorkerAgentLocations, readWorkerAgentLocations } from '../workerAgentLocations.js';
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
});
