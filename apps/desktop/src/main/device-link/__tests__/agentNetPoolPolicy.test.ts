import { beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import { buildAgentNetPoolPolicy, syncAgentNetPoolPolicy, disableAgentNetPoolPolicy } from '../agentNetPoolPolicy.js';

const f = vi.hoisted(() => ({
  list: vi.fn(), request: vi.fn(), remember: vi.fn(), current: vi.fn(), registered: false,
  sign: vi.fn(() => ({ signature: 'signed', certificate: { deviceId: 'A' } })),
  ownerRestricted: false, remoteAllowed: true, ready: true, cleanup: false,
  group: { members: [{ kind: 'share', agentDeviceId: 'share:up', hostDeviceId: 'B', providerId: 'upstream', paused: false, limit: 2 }] },
  settings: { remoteControlEnabled: true, agentNetEnabled: true, disabledControlDeviceIds: [] as string[], revokedControllers: [] as string[] },
  route: { v: 2, networkId: 'account:a', server: 'https://test.invalid', hostDeviceId: 'A', resourceId: 'down', rootPublicKey: 'root' },
  upstream: { v: 2, networkId: 'account:b', server: 'https://test.invalid', hostDeviceId: 'B', resourceId: 'up', memberId: 'a' },
}));

vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'A' }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => ({ listProviders: f.list }) }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isProviderShareInvocationAllowed: () => f.remoteAllowed }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => f.current }));
vi.mock('../../provider-group/store.js', () => ({
  listProviderGroupReshareCleanups: () => f.cleanup ? { 'share:up': 'pending' } : {}, readProviderGroup: () => f.group,
}));
vi.mock('../agentNetSharing.js', () => ({
  agentNetSharingRoute: (_: string, id: string) => id === 'down' ? f.route : id === 'up' ? f.upstream : null,
  ownedProviderShareSource: () => 'source', requestAgentNetSharing: f.request, signAgentNetPoolRoute: f.sign,
}));
vi.mock('../providerShareApi.js', () => ({ providerShareOwnerKey: () => 'current' }));
vi.mock('../providerShareAvailabilityPolicy.js', () => ({
  hasAgentNetPoolRegistration: () => f.registered, rememberAvailabilityShare: f.remember, withAvailabilityPolicyLock: (work: () => unknown) => work(),
}));
vi.mock('../providerShareGuest.js', () => ({
  findReceivedShare: () => ({ status: 'active', shareId: 'up', memberId: 'a', providerId: 'upstream', hostDeviceId: 'B' }),
}));
vi.mock('../providerShareUsageStore.js', () => ({ getProviderShareUsageStore: () => ({ memberGenerationReady: () => f.ready }) }));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: {
  read: () => ({ ownerTokenLimit: { enabled: f.ownerRestricted } }),
  allowsDelegatedExecution: (_: string, id: string, member: string) => id !== 'hidden' && member !== 'budget',
} }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => f.settings }));

const owned: ProviderShareOwned = {
  shareId: 'down', hostDeviceId: 'A', providerId: 'group', providerLabel: 'group', createdAt: '', requests: [],
  members: ['c', 'budget', 'paused'].map(memberId => ({
    memberId, status: memberId === 'paused' ? 'paused' : 'active', joinedAt: '2026-10-01T00:00:00Z',
    displayName: 'Guest', avatarUrl: null, region: 'cn',
  })),
};
const entry = { memberId: 'c', sourceShareId: 'up', sourceMemberId: 'a', limit: 2, models: ['allowed'],
  pin: { signature: 'signed', certificate: { deviceId: 'A' } } };

describe('native pool publication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.ownerRestricted = f.registered = f.cleanup = false;
    f.remoteAllowed = f.ready = f.settings.remoteControlEnabled = f.settings.agentNetEnabled = true;
    f.settings.disabledControlDeviceIds = [];
    f.settings.revokedControllers = [];
    Object.assign(f.group.members[0], { limit: 2, paused: false, hostDeviceId: 'B' });
    Object.assign(f.upstream, { v: 2, memberId: 'a', server: f.route.server });
    f.list.mockResolvedValue([{ id: 'group', models: { codex: [{ id: 'allowed' }, { id: 'hidden' }, { id: 'off', disabled: true },
      { id: 'retired', status: 'retired' }, { id: 'paid', availability: 'requires_payment' }] } }]);
  });

  it('publishes only the active authorized guest and models, recording native revocation before signing', async () => {
    await syncAgentNetPoolPolicy(owned, f.current);
    expect(f.sign).toHaveBeenCalledWith(f.route, 'c', f.upstream, 'upstream');
    expect(f.remember).toHaveBeenCalledWith('down', 'group', 'agent-net');
    expect(f.remember.mock.invocationCallOrder[0]).toBeLessThan(f.request.mock.invocationCallOrder[0]);
    expect(f.request).toHaveBeenCalledWith(f.route, '/api/device-link/provider-shares/pool/publish',
      expect.objectContaining({ method: 'POST', body: { shareId: 'down', entries: [entry] } }));
    f.group.members[0].limit = 4;
    expect(await buildAgentNetPoolPolicy(owned)).toEqual([{ ...entry, limit: null }]);
  });

  it.each([
    () => { f.settings.remoteControlEnabled = false; },
    () => { f.settings.agentNetEnabled = false; },
    () => { f.settings.revokedControllers = [providerShareGuestPeer('down', 'c', 'guest-device')]; },
    () => { f.settings.disabledControlDeviceIds = ['B']; },
    () => { f.group.members[0].paused = true; },
    () => { f.group.members[0].hostDeviceId = 'other'; },
    () => { f.upstream.server = 'https://other.invalid'; },
    () => { f.upstream.memberId = 'new'; },
    () => { f.upstream.v = 3; },
    () => { f.cleanup = true; },
    () => { f.ownerRestricted = true; },
    () => { f.ready = false; },
    () => { f.remoteAllowed = false; },
    () => { f.list.mockRejectedValueOnce(new Error('unreadable')); },
    () => { f.list.mockResolvedValueOnce([{ id: 'group', models: { pi: Array.from({ length: 64 }, (_, i) => ({ id: i + 'a'.repeat(300) })) } }]); },
  ])('clears a previous native policy on loss of eligibility %#', async deny => {
    f.registered = true;
    deny();
    await syncAgentNetPoolPolicy(owned, f.current);
    expect(f.request.mock.calls[0][2].body).toEqual({ shareId: 'down', entries: [] });
  });

  it('aborts a publication when the runtime changes while recording the registration', async () => {
    f.remember.mockImplementationOnce(() => f.current.mockImplementationOnce(() => { throw new Error('changed'); }));
    await expect(syncAgentNetPoolPolicy(owned, f.current)).rejects.toThrow('changed');
    expect(f.request).not.toHaveBeenCalled();
  });

  it('never disables a missing native route via a legacy transport', async () => {
    await expect(disableAgentNetPoolPolicy('unknown')).rejects.toThrow();
    expect(f.request).not.toHaveBeenCalled();
    await disableAgentNetPoolPolicy('down');
    expect(f.request.mock.calls[0][2].body).toEqual({ shareId: 'down', entries: [] });
  });
});
