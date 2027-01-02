import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider, BUNDLED_CATALOG, type ProviderRuntimeModelConfig, type CatalogModel } from '@cindy/model-providers';
import { deriveAvailableModels } from '../../maker-host/catalog-to-descriptors.js';
import { providerShareGuestPeer, ProviderShareScopeChangedError, type ProviderShareOwned } from '@cindy/device-link';
import { syncProviderShareReshare, decideProviderShareReshare } from '../providerShareReshareStore.js';
import { reshareKeyFor } from '../../remote-agent/host/groupRelay.js';
const f = vi.hoisted(() => ({
  received: null as { shareId: string; hostDeviceId: string; providerId: string; memberId: string; status: string } | null,
  ownerQuota: true as boolean | ((providerId: string) => boolean),
  extraProviderIds: [] as string[],
  root: '', endpoint: 'https://fake.invalid', usage: null as any, connected: true, scope: 'owner', epoch: 0, self: 'owner-pc', remote: true, budget: false,
  invoke: vi.fn(), netFetch: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, request: vi.fn(), remember: vi.fn(), reconcile: vi.fn(), apply: vi.fn(), invalidate: vi.fn(),
  members: [] as any[], leases: [] as any[], group: { allowFast: false } as { allowFast: boolean } | undefined,
  fast: { revision: 7, allowFast: false }, subscription: false, agentNetShares: new Set<string>(), crossRegionShares: new Set<string>(), crossRegionRequest: vi.fn(), legacyAllowed: true,
}));
vi.mock('electron', () => ({ net: { fetch: (...args: any[]) => f.netFetch(...args) } }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
vi.mock('../../logger.js', () => ({ createLogger: () => f.log }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => f.self, getAccessToken: () => null }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => f.root,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(f.root, ...parts),
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => f.endpoint }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: (...args: any[]) => f.request(...args) }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => {
  const scope = f.scope; return () => { if (scope !== f.scope) throw new Error('account changed'); };
} }));
vi.mock('../providerShareApi.js', () => ({ providerShareOwnerKey: () => f.scope,
  isLegacyProviderShareAvailabilityAllowed: () => f.legacyAllowed,
  isAgentNetProviderShare: (shareId: string | undefined) => !!shareId && f.agentNetShares.has(shareId) }));
vi.mock('../providerShareAvailabilityPolicy.js', () => ({ withAvailabilityPolicyLock: (work: () => unknown) => work(), rememberAvailabilityShare: (...args: any[]) => f.remember(...args) }));
vi.mock('../providerShareAvailabilityGuests.js', () => ({
  knownStandbyGuests: () => realGuests.knownStandbyGuests(),
  pendingCleanupStandbyGuests: () => realGuests.pendingCleanupStandbyGuests(),
  standbyGuestFenceState: (controller: string) => realGuests.standbyGuestFenceState(controller),
  reconcileStandbyGuest: (...args: any[]) => f.reconcile(...args),
}));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: () => f.group }));
vi.mock('../../provider-group/fastPolicyStore.js', () => ({ groupFastPolicyStore: { receive: async () => {}, requireOrigin: () => {}, outgoing: () => ({ group: f.fast }) } }));
vi.mock('../../provider-group/runtime.js', () => ({ getProviderGroupDirectory: () => ({ resolveMembers: async () => f.members }) }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true,
  isProviderShareInvocationAllowed: () => true }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => ({ listProviders: async () => ['group', ...f.extraProviderIds].map(id => ({ id, auth: { method: f.subscription ? 'oauth' : 'api-key', native: 'codex' }, connected: f.connected, models: { codex: [{ id: 'allowed' }] } })) }) }));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: { allowsDelegatedExecution: (_p: string, model: string) => !f.budget && model === 'allowed' } }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ remoteControlEnabled: f.remote, disabledControlDeviceIds: [], revokedControllers: [] }) }));
vi.mock('../providerShareCrossRegion.js', () => ({
  isCrossRegionShare: (shareId: string) => f.crossRegionShares.has(shareId),
  crossRegionAvailabilityRequest: (...args: any[]) => f.crossRegionRequest(...args),
}));
vi.mock('../providerShareGuest.js', () => ({ findReceivedShare: () => f.received ?? { standbyOnline: true }, providerShareAccessEpoch: () => f.epoch }));
vi.mock('../providerShareBudgetRuntime.js', () => ({ ownerTokenLimitAllows: (providerId: string) => (typeof f.ownerQuota === 'function' ? f.ownerQuota(providerId) : f.ownerQuota) }));
vi.mock('../providerShareDelegatedAccess.js', () => ({ applyProviderShareDelegation: (...args: any[]) => f.apply(...args), delegatedProviderShareLeases: () => f.leases,
  invalidateProviderShareDelegation: (...args: any[]) => f.invalidate(...args) }));
vi.mock('../../maker-host/subscription-fast-policy.js', () => ({ notifySubscriptionFastPolicyChanged: async () => {} }));
vi.mock('../providerShareUsageStore.js', async importOriginal => ({ ...await importOriginal<object>(), getProviderShareUsageStore: () => f.usage }));
import { createProviderShareUsageStore } from '../providerShareUsageStore.js';
import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import { publishShareAvailability, prepareShareAvailability, refreshStandbyGuests, allocateShareAvailability, lookupShareAvailability, readShareAvailabilityCatalog, beginShareAvailabilityTurn } from '../providerShareAvailability.js';
import {
  resetAllStandbySyncBackoff,
  resetStandbyCatalogBackoff,
  resetStandbyPublishBackoff,
  resetStandbyUsageBackoff,
} from '../providerShareAvailabilityBackoff.js';
import { flushStandbyUsage, importStandbyUsage, recordStandbyUsage } from '../providerShareAvailabilityUsage.js';
import { readDeviceProviderCatalog } from '../../remote-agent/controller/deviceCatalog.js';
import { readRemoteProviderRoute } from '../../remote-agent/controller/deviceCatalog.desktop.js';
import { remoteAgentProviders } from '../../../renderer/components/new-chat/unifiedModelSelection.js';
vi.mock('../../device-link', () => ({ remoteBackgroundInvoke: (...args: unknown[]) => f.invoke(...args) }));
const realApi = await vi.importActual<typeof import('../../serverApiClient.desktop.js')>('../../serverApiClient.desktop.js');
const realDelegation = await vi.importActual<typeof import('../providerShareDelegatedAccess.js')>('../providerShareDelegatedAccess.js');
const realGuests = await vi.importActual<typeof import('../providerShareAvailabilityGuests.js')>('../providerShareAvailabilityGuests.js');
let dir: string;
const model = { id: 'allowed', name: 'Fake model', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' };
const owned = { shareId: 'share', hostDeviceId: 'owner-pc', providerId: 'group', members: [{ memberId: 'member', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }] } as ProviderShareOwned;
  beforeEach(async () => {
  vi.clearAllMocks();
  f.received = null;
  f.ownerQuota = true;
  f.extraProviderIds = [];
  resetAllStandbySyncBackoff();
  f.group = { allowFast: false }; f.fast = { revision: 7, allowFast: false }; f.subscription = false; f.agentNetShares.clear(); f.crossRegionShares.clear(); f.crossRegionRequest.mockReset(); f.legacyAllowed = true;
  realDelegation.clearProviderShareDelegations(); f.apply.mockReset(); f.reconcile.mockReset(); f.invalidate.mockReset();
  f.endpoint = 'https://fake.invalid';
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-availability-'));
  f.root = dir;
  f.usage = createProviderShareUsageStore(path.join(dir, 'usage.json'));
  await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [owned]);
  f.connected = true; f.scope = 'owner'; f.epoch = 0; f.self = 'owner-pc'; f.remote = true; f.budget = false; f.leases = [];
  f.members = [{ member: { kind: 'device', agentDeviceId: 'standby', providerId: 'local', limit: 2 }, state: 'ok', view: { connected: true, models: { codex: [model, { ...model, id: 'hidden', disabled: true }] } } }];
  f.request.mockImplementation(async (path: string) => path.endsWith('/policy') ? { revision: 5, executors: [] } : {});
});
afterEach(() => { realDelegation.clearProviderShareDelegations(); fs.rmSync(dir, { recursive: true, force: true }); });
describe('standby client production entry points (all identities/providers are local fakes)', () => {
  it('advertises reshared executors separately and reuses only the same upstream membership while offline', async () => {
    const upstream = { shareId: 'upstream', memberId: 'pool-owner', providerId: 'local', hostDeviceId: 'other-account', status: 'active' };
    f.received = upstream;
    f.members[0].member = { ...f.members[0].member, kind: 'share', agentDeviceId: 'share:upstream', hostDeviceId: upstream.hostDeviceId };
    const policy = async () => {
      f.request.mockClear();
      await publishShareAvailability([owned]);
      return f.request.mock.calls.find(([url]) => url.endsWith('/publish'))![1].body.policy;
    };
    const legacy = await policy();
    expect(legacy).not.toHaveProperty('reshareExecutors');
    expect(legacy).not.toHaveProperty('reshareGrants');
    expect(legacy.executors).toEqual([]);
    expect(legacy.members[0].models).toEqual([]);
    let registered: unknown[] = [];
    f.request.mockImplementation(async (url: string) => url.endsWith('/policy')
      ? { revision: 5, reshareSupported: true, executors: [], reshareExecutors: registered } : {});
    const first = await policy();
    expect(first.executors).toEqual([]);
    expect(first.reshareExecutors).toMatchObject([{ deviceId: 'other-account', providerId: 'local', limit: 2,
      reshare: { shareId: 'upstream', memberId: 'pool-owner' }, models: [{ id: 'allowed', kind: 'codex' }] }]);
    expect(first.members[0].models).toEqual(['allowed']);
    registered = first.reshareExecutors;
    f.members[0].state = 'offline';
    expect((await policy()).reshareExecutors).toEqual(registered);
    f.received = { ...upstream, memberId: 'replacement' };
    expect((await policy()).reshareExecutors).toEqual([]);
    f.received = upstream;
    f.crossRegionShares.add('upstream');
    expect((await policy()).reshareExecutors).toEqual([]);
    f.crossRegionShares.clear();
    f.agentNetShares.add('upstream');
    expect((await policy()).reshareExecutors).toEqual([]);
  });
  it('publishes approvals without a local group, withdraws them on revocation and can resume after disabled convergence', async () => {
    const joinedAt = Date.parse(owned.members[0].joinedAt);
    const peer = { shareId: 'share', memberId: 'member', deviceId: 'pool-host' };
    const key = reshareKeyFor('downstream', 'other-guest');
    f.group = undefined;
    const synced = await syncProviderShareReshare(peer, [{ key, name: 'Guest' }], joinedAt + 1);
    const id = synced.added[0].id;
    f.request.mockImplementation(async (url: string) => url.endsWith('/policy')
      ? { revision: 5, reshareSupported: true, executors: [] } : {});
    const actions = async () => {
      f.request.mockClear();
      await publishShareAvailability([owned]);
      return f.request.mock.calls.map(([url]) => url.split('/').pop());
    };
    expect(await actions()).toEqual(['policy', 'disable']);
    expect(await actions()).toEqual([]);
    await decideProviderShareReshare(id, 'approve', joinedAt + 2);
    expect(await actions()).toEqual(['policy', 'publish']);
    const published = () => f.request.mock.calls[1][1].body.policy;
    expect(published().executors).toEqual([]);
    expect(published().reshareGrants).toEqual([{ memberId: 'member', joinedAt, deviceId: 'pool-host', key, models: ['allowed'] }]);
    expect(f.remember).toHaveBeenCalledWith('share', 'group');
    f.budget = true;
    expect(await actions()).toEqual(['policy', 'publish']);
    expect(published().reshareGrants).toEqual([]);
    f.budget = false;
    f.ownerQuota = false;
    expect(await actions()).toEqual(['policy', 'publish']);
    expect(published().reshareGrants).toEqual([]);
    f.ownerQuota = true;
    f.connected = false;
    expect(await actions()).toEqual(['policy', 'publish']);
    expect(published().reshareGrants).toEqual([]);
    await decideProviderShareReshare(id, 'reject', joinedAt + 3);
    f.request.mockImplementation(async (url: string) => url.endsWith('/policy')
      ? { revision: 0, reshareSupported: true, hasReshareGrants: true, executors: [] } : {});
    expect(await actions()).toEqual(['policy', 'disable']);
    expect(await actions()).toEqual([]);
  });
  it('clears reshareGrants and keeps syncing healthy shares when one provider owner quota is unreadable', async () => {
    const joinedAt = Date.parse('2026-11-08T00:00:00Z');
    const brokenShare = {
      shareId: 'share-broken',
      hostDeviceId: 'owner-pc',
      providerId: 'group-broken',
      members: [{ memberId: 'member-1', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    const healthyShare = {
      shareId: 'share-healthy',
      hostDeviceId: 'owner-pc',
      providerId: 'group',
      members: [{ memberId: 'member-2', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    f.extraProviderIds = ['group-broken'];
    await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [brokenShare, healthyShare]);
    const brokenKey = reshareKeyFor('downstream-broken', 'guest-1');
    const healthyKey = reshareKeyFor('downstream-healthy', 'guest-2');
    const brokenSynced = await syncProviderShareReshare(
      { shareId: 'share-broken', memberId: 'member-1', deviceId: 'pool-host-1' },
      [{ key: brokenKey, name: 'Guest 1' }],
      joinedAt + 1,
    );
    await decideProviderShareReshare(brokenSynced.added[0].id, 'approve', joinedAt + 2);
    const healthySynced = await syncProviderShareReshare(
      { shareId: 'share-healthy', memberId: 'member-2', deviceId: 'pool-host-2' },
      [{ key: healthyKey, name: 'Guest 2' }],
      joinedAt + 1,
    );
    await decideProviderShareReshare(healthySynced.added[0].id, 'approve', joinedAt + 2);
    f.ownerQuota = (providerId: string) => {
      if (providerId === 'group-broken') {
        throw Object.assign(new Error('[PRECONDITION_FAILED] Owner token limit could not be read'), {
          code: 'PRECONDITION_FAILED',
        });
      }
      return true;
    };
    f.request.mockImplementation(async (url: string) => url.endsWith('/policy')
      ? { revision: 5, reshareSupported: true, hasReshareGrants: true, executors: [] } : { revision: 6 });

    await expect(publishShareAvailability([brokenShare, healthyShare])).resolves.toBeUndefined();

    expect(f.request.mock.calls.map(([url]) => url)).toEqual([
      '/api/device-link/provider-shares/availability/share-broken/policy',
      '/api/device-link/provider-shares/availability/share-broken/publish',
      '/api/device-link/provider-shares/availability/share-healthy/policy',
      '/api/device-link/provider-shares/availability/share-healthy/publish',
    ]);
    const brokenPublish = f.request.mock.calls.find(([url]) => url.endsWith('/share-broken/publish'))![1].body.policy;
    const healthyPublish = f.request.mock.calls.find(([url]) => url.endsWith('/share-healthy/publish'))![1].body.policy;
    expect(brokenPublish.reshareGrants).toEqual([]);
    expect(healthyPublish.reshareGrants).toEqual([
      { memberId: 'member-2', joinedAt, deviceId: 'pool-host-2', key: healthyKey, models: ['allowed'] },
    ]);
  });
  it('still aborts availability sync when the account or endpoint scope changes mid-batch', async () => {
    const joinedAt = Date.parse('2026-11-08T00:00:00Z');
    const brokenShare = {
      shareId: 'share-broken',
      hostDeviceId: 'owner-pc',
      providerId: 'group-broken',
      members: [{ memberId: 'member-1', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    const healthyShare = {
      shareId: 'share-healthy',
      hostDeviceId: 'owner-pc',
      providerId: 'group',
      members: [{ memberId: 'member-2', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    f.extraProviderIds = ['group-broken'];
    await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [brokenShare, healthyShare]);
    const brokenKey = reshareKeyFor('downstream-broken', 'guest-1');
    const brokenSynced = await syncProviderShareReshare(
      { shareId: 'share-broken', memberId: 'member-1', deviceId: 'pool-host-1' },
      [{ key: brokenKey, name: 'Guest 1' }],
      joinedAt + 1,
    );
    await decideProviderShareReshare(brokenSynced.added[0].id, 'approve', joinedAt + 2);
    f.ownerQuota = (providerId: string) => {
      if (providerId === 'group-broken') {
        throw Object.assign(new Error('[PRECONDITION_FAILED] Owner token limit could not be read'), {
          code: 'PRECONDITION_FAILED',
        });
      }
      return true;
    };
    f.request.mockImplementation(async (url: string) => {
      if (url.endsWith('/share-broken/policy')) {
        return { revision: 5, reshareSupported: true, hasReshareGrants: true, executors: [] };
      }
      if (url.endsWith('/share-broken/publish')) {
        f.scope = 'other-owner';
        return { revision: 6 };
      }
      return { revision: 6 };
    });

    await expect(publishShareAvailability([brokenShare, healthyShare])).rejects.toThrow('account changed');
    expect(f.request.mock.calls.some(([url]) => url.includes('/share-healthy/'))).toBe(false);

    f.scope = 'owner';
    resetAllStandbySyncBackoff();
    f.request.mockClear();
    f.request.mockImplementation(async (url: string) => {
      if (url.endsWith('/share-broken/policy')) {
        f.endpoint = 'https://other-endpoint.invalid';
        return { revision: 5, reshareSupported: true, hasReshareGrants: true, executors: [] };
      }
      return { revision: 6 };
    });

    await expect(publishShareAvailability([brokenShare, healthyShare])).rejects.toBeInstanceOf(ProviderShareScopeChangedError);
    expect(f.request.mock.calls.some(([url]) => url.includes('/share-healthy/'))).toBe(false);
  });
  it('throttles controlled warnings for unreadable owner quota, ignores normal exhaustion, and rethrows scope changes without warning', async () => {
    const joinedAt = Date.parse('2026-11-08T00:00:00Z');
    const brokenShareA = {
      shareId: 'share-broken-a',
      hostDeviceId: 'owner-pc',
      providerId: 'group-broken',
      members: [{ memberId: 'member-1', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    const brokenShareB = {
      shareId: 'share-broken-b',
      hostDeviceId: 'owner-pc',
      providerId: 'group-broken',
      members: [{ memberId: 'member-2', status: 'active', joinedAt: '2026-11-08T00:00:00Z' }],
    } as ProviderShareOwned;
    f.extraProviderIds = ['group-broken'];
    await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [brokenShareA, brokenShareB]);
    const keyA = reshareKeyFor('downstream-a', 'guest-1');
    const keyB = reshareKeyFor('downstream-b', 'guest-2');
    const syncedA = await syncProviderShareReshare(
      { shareId: 'share-broken-a', memberId: 'member-1', deviceId: 'pool-host-1' },
      [{ key: keyA, name: 'Guest 1' }],
      joinedAt + 1,
    );
    await decideProviderShareReshare(syncedA.added[0].id, 'approve', joinedAt + 2);
    const syncedB = await syncProviderShareReshare(
      { shareId: 'share-broken-b', memberId: 'member-2', deviceId: 'pool-host-2' },
      [{ key: keyB, name: 'Guest 2' }],
      joinedAt + 1,
    );
    await decideProviderShareReshare(syncedB.added[0].id, 'approve', joinedAt + 2);
    f.request.mockImplementation(async (url: string) => url.endsWith('/policy')
      ? { revision: 5, reshareSupported: true, hasReshareGrants: true, executors: [] } : { revision: 6 });

    f.ownerQuota = () => false;
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();
    expect(f.log.warn).not.toHaveBeenCalled();

    f.ownerQuota = () => {
      throw Object.assign(new Error('raw error text /private/remote-model-access.json broken-limit-body'), {
        code: 'PRECONDITION_FAILED',
      });
    };
    await expect(publishShareAvailability([brokenShareA, brokenShareB])).resolves.toBeUndefined();
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();

    expect(f.log.warn).toHaveBeenCalledTimes(1);
    expect(f.log.warn).toHaveBeenNthCalledWith(1, 'shared standby owner quota unreadable', {
      providerId: 'group-broken',
      code: 'PRECONDITION_FAILED',
    });
    const serializedFirst = JSON.stringify(f.log.warn.mock.calls);
    expect(serializedFirst).not.toContain('raw error text');
    expect(serializedFirst).not.toContain('remote-model-access.json');
    expect(serializedFirst).not.toContain('broken-limit-body');

    f.ownerQuota = () => true;
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();
    expect(f.log.warn).toHaveBeenCalledTimes(1);

    f.ownerQuota = () => {
      throw new Error('unexpected json token /private/other.json');
    };
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();
    expect(f.log.warn).toHaveBeenCalledTimes(2);
    expect(f.log.warn).toHaveBeenNthCalledWith(2, 'shared standby owner quota unreadable', {
      providerId: 'group-broken',
      code: 'UNKNOWN',
    });
    const serializedSecond = JSON.stringify(f.log.warn.mock.calls);
    expect(serializedSecond).not.toContain('unexpected json token');
    expect(serializedSecond).not.toContain('/private/other.json');

    f.ownerQuota = () => true;
    await expect(publishShareAvailability([brokenShareA])).resolves.toBeUndefined();
    f.ownerQuota = () => {
      throw new ProviderShareScopeChangedError();
    };
    await expect(publishShareAvailability([brokenShareA])).rejects.toBeInstanceOf(ProviderShareScopeChangedError);
    expect(f.log.warn).toHaveBeenCalledTimes(2);
  });
  it.each(['mixed', 'pure image', 'explicit image', 'other provider'] as const)(
    'preserves only locally confirmed chat eligibility for an authorized %s standby model', async variant => {
      const baseUrl = variant === 'other provider' ? 'https://models.example/v1' : 'https://openrouter.ai/api/v1';
      const saved: ProviderRuntimeModelConfig = {
        id: 'allowed', name: 'Prism',
        ...(variant === 'explicit image' && { mode: 'image_generation' }),
        discoveredMetadata: {
          mode: 'image_generation',
          modalities: { input: ['text'], output: variant === 'pure image' ? ['image'] : ['text', 'image'] },
        },
      };
      const local = buildUserProvider({ id: 'studio', name: 'Studio', runtimes: {
        codex: { baseUrl, models: [saved, { ...saved, id: 'private' }] },
      } });
      const chat = variant === 'mixed';
      expect(deriveAvailableModels({ ...BUNDLED_CATALOG, providers: [local] }, 'codex').map(m => m.id))
        .toEqual(chat ? ['allowed', 'private'] : []);
      f.members[0].view = { ...local, connected: true };
      let memberModels: string[] = [];
      let rows: Array<{ id: string; metadata?: Partial<CatalogModel> }> = [];
      f.request.mockImplementation(async (endpoint, payload) => {
        if (endpoint.endsWith('/policy')) return { revision: 5, executors: [] };
        if (endpoint.endsWith('/publish')) {
          const { executors, members } = payload.body.policy;
          memberModels = members[0].models;
          rows = executors[0].models;
        }
        if (endpoint.endsWith('/catalog')) return {
          providerId: 'group', providerLabel: 'Studio', models: rows.filter(m => memberModels.includes(m.id)),
        };
        return {};
      });
      const readChat = async () => {
        const { providers } = await readShareAvailabilityCatalog('share');
        expect(providers[0].models.codex?.map(m => m.id) ?? []).toEqual(memberModels);
        return deriveAvailableModels({ ...BUNDLED_CATALOG, providers }, 'codex').map(m => m.id);
      };
      await publishShareAvailability([owned]);
      expect(memberModels).toEqual(['allowed']);
      expect(await readChat()).toEqual(chat ? ['allowed'] : []);
      expect(rows.find(m => m.id === 'allowed')?.metadata).not.toHaveProperty('supportsChatOutput');
      f.budget = true;
      await publishShareAvailability([owned]);
      expect(memberModels).toEqual([]);
      expect(await readChat()).toEqual([]);
    },
  );
  it('skips dormant historical guests in background refresh while keeping live leases and foreground reapproval cleanup fresh', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    f.self = 'standby';
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    f.reconcile.mockImplementation(realGuests.reconcileStandbyGuest);
    const cleanup = vi.fn(async () => {});
    realGuests.configureStandbyGuestCleanup(cleanup);
    const dormant = providerShareGuestPeer('dormant', 'member', 'guest');
    const active = providerShareGuestPeer('active', 'member', 'guest');
    await realGuests.reconcileStandbyGuest(dormant, 1);
    await realGuests.reconcileStandbyGuest(active, 1);
    await realDelegation.applyProviderShareDelegation('owner-pc', {
      op: 'delegate', action: 'grant', shareId: 'active', memberId: 'member', guestDeviceId: 'guest',
      sessionId: 'task-1', providerId: 'local', model: 'allowed', generation: 'generation',
    }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 600_000 }), true);
    f.leases = realDelegation.delegatedProviderShareLeases();
    f.request.mockImplementation(realApi.serverApiFetch);
    let activeRevoked = false;
    let dormantJoinedAt = 1;
    f.netFetch.mockImplementation(async (url: string) => {
      if (url.includes('/active/')) {
        return activeRevoked
          ? Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
          : Response.json({
            joinedAt: 1, ownerDeviceId: 'owner-pc', groupProviderId: 'group', allowFast: false, revision: 1,
            assignments: [{ shareId: 'active', memberId: 'member', guestDeviceId: 'guest', sessionId: 'task-1',
              executorDeviceId: 'standby', providerId: 'local', kind: 'codex', model: 'allowed',
              generation: 'generation', expiresAt: Date.now() + 600_000 }],
          });
      }
      return Response.json({ joinedAt: dormantJoinedAt, assignments: [] });
    });
    const count = (share: string) => f.netFetch.mock.calls.filter(([url]) => String(url).includes(`/${share}/`)).length;
    try {
      await refreshStandbyGuests();
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshStandbyGuests();
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshStandbyGuests();
      expect(count('dormant')).toBe(0);
      expect(count('active')).toBe(3);
      expect(realGuests.knownStandbyGuests()).toEqual([dormant, active]);

      activeRevoked = true;
      await refreshStandbyGuests();
      expect(count('active')).toBe(4);
      expect(realDelegation.delegatedProviderShareSessionAllowed(active, 'task-1')).toBe(false);
      f.leases = realDelegation.delegatedProviderShareLeases();
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshStandbyGuests();
      expect(count('active')).toBe(4);
      expect(count('dormant')).toBe(0);

      dormantJoinedAt = 2;
      await prepareShareAvailability(dormant);
      expect(count('dormant')).toBe(1);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(dormant, true);
    } finally { vi.useRealTimers(); }
  });
  it.each(['account', 'endpoint', 'generation', 'transient'] as const)(
    'retries pendingCleanup guests with scope-isolated backoff across %s', async boundary => {
      const peer = providerShareGuestPeer('share', 'member', 'guest');
      const setPendingCleanup = () => {
        fs.writeFileSync(
          path.join(f.root, 'provider-share-standby-members.json'),
          JSON.stringify({ members: { [peer]: { joinedAt: 2, pendingCleanup: true } } }),
        );
      };
      setPendingCleanup();
      f.request.mockRejectedValue(Object.assign(new Error('absent'), { code: boundary === 'transient' ? 'TIMEOUT' : 'NOT_FOUND' }));
      await refreshStandbyGuests();
      if (boundary === 'account') f.scope = 'other';
      if (boundary === 'endpoint') f.endpoint = 'https://other.invalid';
      if (boundary === 'generation') {
        f.root = `${dir}/new-generation`;
        fs.mkdirSync(f.root, { recursive: true });
        setPendingCleanup();
      }
      f.request.mockResolvedValue({ joinedAt: 2, assignments: [] });
      await refreshStandbyGuests();
      expect(f.request).toHaveBeenCalledTimes(2);
    },
  );
  it('paces failing pendingCleanup retries with backoff and stops polling after cleanup finishes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    f.reconcile.mockImplementation(realGuests.reconcileStandbyGuest);
    const cleanup = vi.fn(async () => {});
    realGuests.configureStandbyGuestCleanup(cleanup);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    fs.writeFileSync(
      path.join(f.root, 'provider-share-standby-members.json'),
      JSON.stringify({ members: { [peer]: { joinedAt: 2, pendingCleanup: true } } }),
    );
    f.request.mockImplementation(realApi.serverApiFetch);
    let recovered = false;
    f.netFetch.mockImplementation(async () => recovered
      ? Response.json({ joinedAt: 2, assignments: [] })
      : Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
    try {
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(1);
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(1);
      expect(f.apply).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-12-01T00:01:00Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(new Date('2026-12-01T00:02:59Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(2);

      recovered = true;
      vi.setSystemTime(new Date('2026-12-01T00:03:00Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(3);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(peer, true);
      expect(realGuests.pendingCleanupStandbyGuests()).toEqual([]);
      expect(realGuests.knownStandbyGuests()).toEqual([peer]);

      vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
  it.each(['account', 'endpoint', 'generation'] as const)('discards a late failed pendingCleanup probe after %s changes', async boundary => {
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const setPendingCleanup = () => {
      fs.writeFileSync(
        path.join(f.root, 'provider-share-standby-members.json'),
        JSON.stringify({ members: { [peer]: { joinedAt: 2, pendingCleanup: true } } }),
      );
    };
    setPendingCleanup();
    const response = Promise.withResolvers<unknown>();
    f.request.mockReturnValueOnce(response.promise);
    const old = refreshStandbyGuests();
    const rejected = expect(old).rejects.toThrow();
    if (boundary === 'account') f.scope = 'other';
    if (boundary === 'endpoint') f.endpoint = 'https://other.invalid';
    if (boundary === 'generation') {
      f.root = `${dir}/new-generation`;
      fs.mkdirSync(f.root, { recursive: true });
      setPendingCleanup();
    }
    f.request.mockResolvedValue({ joinedAt: 2, assignments: [] });
    await prepareShareAvailability(peer);
    response.reject(Object.assign(new Error('old 404'), { code: 'NOT_FOUND' }));
    await rejected;
    await refreshStandbyGuests();
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.invalidate).not.toHaveBeenCalled();
  });
  it.each(['live', 'expired', 'revoked'] as const)('keeps the %s standby lease boundary in refreshStandbyGuests', async state => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    f.self = 'standby';
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    await realGuests.reconcileStandbyGuest(peer, 1);
    try {
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 1_000 }), true);
      if (state === 'expired') await vi.advanceTimersByTimeAsync(1_001);
      if (state === 'revoked') {
        const [item] = realDelegation.delegatedProviderShareLeases();
        realDelegation.invalidateProviderShareDelegation(peer, 'task', item.lease.nonce);
      }
      f.leases = realDelegation.delegatedProviderShareLeases();
      f.request.mockResolvedValue({ joinedAt: 1, assignments: [] });
      await refreshStandbyGuests();
      expect(f.request).toHaveBeenCalledTimes(state === 'live' ? 1 : 0);
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'task')).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it.each([false, true])('publishes effective subscription Fast restrictions without changing snapshots (offline=%s)', async offline => {
    f.subscription = true;
    const entries = [true, false, undefined].map(supportsFastMode => ({ ...model,
      ...(supportsFastMode === undefined ? {} : { supportsFastMode, supportsUltrafastMode: supportsFastMode }) }));
    f.members = entries.map((entry, index) => ({
      member: { kind: 'device', agentDeviceId: `standby-${index}`, providerId: 'local', limit: index + 1 },
      state: offline && index === 0 ? 'offline' : 'ok', view: { connected: true, models: { codex: [entry, { ...entry, id: 'extra' }] } },
    }));
    const registered = { deviceId: 'standby-0', providerId: 'local', limit: 9,
      models: [model, { ...model, id: 'extra' }].map(entry => ({ ...entry, kind: 'codex', metadata: { supportsFastMode: true, supportsUltrafastMode: true } })) };
    const snapshot = structuredClone({ members: f.members, registered });
    f.request.mockImplementation(async (path: string) => path.endsWith('/policy') ? { revision: 5, executors: [registered] } : {});
    for (const [groupAllows, outgoingAllows] of [[false, true], [true, false], [true, true]]) {
      f.group!.allowFast = groupAllows; f.fast.allowFast = outgoingAllows;
      f.request.mockClear();
      await publishShareAvailability([owned]);
      const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
      expect(policy).toMatchObject({ revision: 5, fastRevision: 7, allowFast: groupAllows && outgoingAllows,
        members: [{ memberId: 'member', joinedAt: Date.parse(owned.members[0].joinedAt), models: ['allowed'] }] });
      expect(policy.executors.map((row: any) => [row.deviceId, row.providerId, row.limit, row.models.map((m: any) => m.id)]))
        .toEqual(entries.map((_, index) => [`standby-${index}`, 'local', index + 1, ['allowed', 'extra']]));
      expect(policy.executors.map((row: any) => row.models[0].metadata?.supportsFastMode))
        .toEqual(policy.allowFast ? [true, false, undefined] : [false, false, false]);
      expect(policy.executors.map((row: any) => row.models[0].metadata?.supportsUltrafastMode))
        .toEqual(policy.allowFast ? [true, false, undefined] : [false, false, false]);
      expect(f.request).toHaveBeenCalledTimes(2);
    }
    expect({ members: f.members, registered }).toEqual(snapshot);
  });
  it.each(['api', 'no-group', 'remote-disabled'] as const)('does not extend subscription projection or permission to %s', async scenario => {
    f.subscription = scenario !== 'api';
    if (scenario === 'no-group') f.group = undefined;
    if (scenario === 'remote-disabled') f.remote = false;
    f.members[0].view.models.codex = [{ ...model, supportsFastMode: true, supportsUltrafastMode: true }];
    await publishShareAvailability([owned]);
    if (scenario === 'api') {
      const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
      expect(policy.executors[0].models[0].metadata).toEqual({ supportsFastMode: true, supportsUltrafastMode: true });
    } else {
      expect(f.request.mock.calls.map(([reqPath]) => reqPath)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/disable',
      ]);
    }
  });
  it('revokes only standby grants on NOT_FOUND and retains history until verified reapproval', async () => {
    f.self = 'standby';
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const digest = createHash('sha256').update(peer).digest('hex').slice(0, 32);
    const runsRoot = path.join(dir, 'remote-agent');
    const home = path.join(runsRoot, 'guest-homes', digest.slice(0, 16));
    const history = path.join(home, 'history');
    const index = path.join(runsRoot, 'guest-sessions.json');
    const memberFile = path.join(dir, 'provider-share-standby-members.json');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(history, 'fake native history');
    fs.writeFileSync(index, JSON.stringify({ [digest]: { controller: peer, hostSessionIds: [], nativeIds: ['fake-native'] } }));
    const purge = vi.fn(async () => {});
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      startHosted: async () => { throw new Error('no engine in cleanup regression'); },
      isAgentAvailable: () => true, isControllerAuthorized: () => false,
      captureOwner: () => f.scope, isOwnerCurrent: owner => owner === f.scope,
      runsRoot, purgeHostedTranscripts: purge,
    });
    realGuests.configureStandbyGuestCleanup(controller => host.purgeControllers(value => value === controller, true));
    f.reconcile.mockImplementation(realGuests.reconcileStandbyGuest);
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    await realGuests.reconcileStandbyGuest(peer, 1);
    for (const availability of [false, true]) {
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: availability ? 'standby-task' : 'direct-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60000 }), availability);
    }
    f.leases = realDelegation.delegatedProviderShareLeases();
    f.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'private member details' } }), { status: 404 }));
    f.request.mockImplementation(realApi.serverApiFetch);
    try {
      await expect(prepareShareAvailability(peer)).rejects.toMatchObject({ code: 'NOT_FOUND', message: '请求失败 (404)' });
      expect(fs.existsSync(history)).toBe(true);
      expect(JSON.parse(fs.readFileSync(index, 'utf8'))[digest].nativeIds).toEqual(['fake-native']);
      expect(JSON.parse(fs.readFileSync(memberFile, 'utf8')).members[peer]).toEqual({ joinedAt: 1 });
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'standby-task')).toBe(false);
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(true);
      expect(f.apply).not.toHaveBeenCalled();
      expect(JSON.stringify(f.log.warn.mock.calls)).not.toContain('private member details');

      f.request.mockResolvedValue({ joinedAt: 1, assignments: [] });
      await prepareShareAvailability(peer);
      expect(fs.readFileSync(history, 'utf8')).toBe('fake native history');
      expect(purge).not.toHaveBeenCalled();
      f.request.mockResolvedValue({ joinedAt: 2, assignments: [] });
      await prepareShareAvailability(peer);
      expect(fs.existsSync(home)).toBe(false);
      expect(JSON.parse(fs.readFileSync(index, 'utf8'))).toEqual({});
      expect(JSON.parse(fs.readFileSync(memberFile, 'utf8')).members[peer]).toEqual({ joinedAt: 2 });
      expect(purge).toHaveBeenCalledWith([], ['fake-native']);
    } finally { await host.dispose(); }
  });
  it('does not clean the new account when an old-scope NOT_FOUND arrives late', async () => {
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    f.leases = [{ peer, sessionId: 'task', lease: { availability: true, nonce: 'new-account' } }];
    f.netFetch.mockImplementation(async () => {
      f.scope = 'new-account';
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 });
    });
    f.request.mockImplementation(realApi.serverApiFetch);
    await expect(prepareShareAvailability(peer)).rejects.toThrow('account changed');
    expect(f.invalidate).not.toHaveBeenCalled();
    expect(f.reconcile).not.toHaveBeenCalled();
  });
  it.each([false, true])('captures completion before admission and retains it after revocation (lost response=%s)', async lost => {
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    f.leases = [{ peer, sessionId: 'task', lease: { availability: true, generation: 'assignment-a' } }];
    let complete: (() => Promise<void>) | undefined;
    f.request.mockImplementation(async (path: string) => {
      expect(complete).toBeTypeOf('function');
      if (lost && path.endsWith('/accept')) throw new Error('admission response lost');
      return {};
    });
    const admission = beginShareAvailabilityTurn(peer, 'task', 'turn-a', receipt => { complete = receipt; });
    if (lost) await expect(admission).rejects.toThrow('admission response lost');
    else await admission;
    expect(f.request).toHaveBeenLastCalledWith(expect.stringMatching(/\/accept$/), expect.objectContaining({
      body: { memberId: 'member', guestDeviceId: 'guest', sessionId: 'task', generation: 'assignment-a', executionId: 'turn-a' },
    }));
    f.leases = [];
    await complete!();
    expect(f.request).toHaveBeenLastCalledWith(expect.stringMatching(/\/complete$/), expect.objectContaining({
      body: { sessionId: 'task', generation: 'assignment-a', executionId: 'turn-a' },
    }));
    const count = f.request.mock.calls.length;
    f.scope = 'other-account';
    await expect(complete!()).rejects.toThrow('account changed');
    expect(f.request).toHaveBeenCalledTimes(count);
  });
  it.each(['between-grants', 'cleanup', 'approval-endpoint', 'unchanged'] as const)('keeps preparation grants in their initiating scope at %s', async boundary => {
    f.self = 'standby';
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const row = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest', executorDeviceId: 'standby',
      providerId: 'local', kind: 'codex', model: 'allowed', generation: '11111111-1111-4111-8111-111111111111', expiresAt: Date.now() + 60000 };
    f.request.mockResolvedValue({ ownerDeviceId: 'owner-pc', joinedAt: 1, groupProviderId: 'group', revision: 7,
      allowFast: false, assignments: [{ ...row, sessionId: 'first' }, { ...row, sessionId: 'second' }] });
    const switchAccount = () => { f.scope = 'account-b'; realDelegation.clearProviderShareDelegations(); };
    if (boundary === 'cleanup') f.reconcile.mockImplementationOnce(switchAccount);
    f.apply.mockImplementation(async (owner, grant, approve, availability) => {
      if (boundary === 'approval-endpoint') f.endpoint = 'https://other.invalid';
      const result = await realDelegation.applyProviderShareDelegation(owner, grant, approve, availability);
      if (boundary === 'between-grants' && grant.sessionId === 'first') switchAccount();
      return result;
    });
    if (boundary === 'unchanged') {
      await prepareShareAvailability(peer);
      expect(realDelegation.delegatedProviderShareLeases().map(item => [item.sessionId, item.lease.ownerScope]))
        .toEqual([['first', 'owner'], ['second', 'owner']]);
    } else {
      await expect(prepareShareAvailability(peer)).rejects.toThrow();
      expect(realDelegation.delegatedProviderShareLeases()).toEqual([]);
    }
  });
  it('publishes a reapproved member only after local and executor cleanup', async () => {
    const route = { ownerScope: 'owner', ownerDeviceId: 'owner-pc', shareId: 'share', memberId: 'member',
      guestDeviceId: 'guest', sessionId: 'old-task', executorDeviceId: 'standby', providerId: 'local',
      model: 'allowed', agentKind: 'codex', generation: '11111111-1111-4111-8111-111111111111',
      executorProviderId: 'local', memberKey: 'device:standby', memberJoinedAt: owned.members[0].joinedAt, expiresAt: Date.now() + 60000 };
    await f.usage.registerDirectReceiptRoute(route);
    const updated = { ...owned, members: [{ ...owned.members[0], joinedAt: '2026-11-08T01:00:00Z' }] };
    const [pending] = await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [updated]);
    f.usage = createProviderShareUsageStore(path.join(dir, 'usage.json'));
    const published = async () => {
      f.request.mockClear(); await publishShareAvailability([updated]);
      return f.request.mock.calls.find(([url]) => url.endsWith('/publish'))![1].body.policy.members;
    };
    expect(await published()).toEqual([]);
    await f.usage.acknowledgeMemberCleanup(pending);
    expect(await published()).toEqual([]);
    await f.usage.acknowledgeDirectCleanup(f.usage.listPendingDirectCleanup('owner')[0]);
    expect(await published()).toEqual([{ memberId: 'member', joinedAt: Date.parse(updated.members[0].joinedAt), models: ['allowed'] }]);
  });
  it.each([undefined, 1_000_000])('publishes local provider mapping with source budget %s and exact permission', async (limit) => {
    f.members[0].view.models.codex[0] = { ...model, contextWindowOverride: limit };
    await publishShareAvailability([owned]);
    const body = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
    expect(body).toMatchObject({ revision: 5, allowFast: false, fastRevision: 7,
      executors: [{ deviceId: 'standby', providerId: 'local', limit: 2, models: [{ ...model, contextWindow: limit ?? model.contextWindow, kind: 'codex' }] }],
      members: [{ memberId: 'member', models: ['allowed'] }] });
    expect(f.remember).toHaveBeenCalledWith('share', 'group');
  });
  it('keeps healthy group executors and member restrictions when the owner provider is logged out', async () => {
    f.connected = false;
    await publishShareAvailability([owned]);
    const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
    expect(policy.executors.map((row: any) => row.deviceId)).toEqual(['standby']);
    expect(policy.members[0].models).toEqual(['allowed']);
    expect(f.request.mock.calls.some(([path]) => path.endsWith('/disable'))).toBe(false);
  });
  it.each([false, true])('publishes compatible old/new model descriptions without dropping routes (offline=%s)', async offline => {
    const common = { ...model, efforts: ['low', 'high'], defaultEffort: 'low',
      supportsImageInput: true, supportsFastMode: true, status: 'active' };
    const rich = { ...common, defaultEffort: 'high', mode: 'chat',
      modalities: { input: ['text', 'image'], output: ['text'] } };
    const registered = { deviceId: 'old', providerId: 'local', limit: 3, models: [{
      ...model, efforts: common.efforts, defaultEffort: 'low', kind: 'codex',
      metadata: { supportsImageInput: true, supportsFastMode: true, status: 'active' },
    }] };
    const original = JSON.parse(JSON.stringify(registered));
    f.request.mockImplementation(async (path: string) => path.endsWith('/policy') ? { revision: 5, executors: [registered] } : {});
    f.members = [
      { member: { kind: 'device', agentDeviceId: 'new', providerId: 'local', limit: 2 }, state: 'ok',
        view: { connected: true, models: { codex: [rich, { ...rich, id: 'only-new' }], pi: [{ ...model, contextWindow: 100000 }] } } },
      { member: { kind: 'device', agentDeviceId: 'old', providerId: 'local', limit: 4 }, state: offline ? 'offline' : 'ok',
        view: { connected: true, models: { codex: [common] } } },
    ];
    for (const members of [f.members, [...f.members].reverse()]) {
      f.members = members;
      f.request.mockClear();
      await publishShareAvailability([owned]);
      const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
      const shared = policy.executors.map((row: any) => row.models.find((m: any) => m.kind === 'codex' && m.id === 'allowed'));
      expect(shared).toEqual([original.models[0], original.models[0]]);
      expect(policy.executors.find((row: any) => row.deviceId === 'new').models.map((m: any) => [m.kind, m.id]))
        .toEqual([['codex', 'allowed'], ['codex', 'only-new'], ['pi', 'allowed']]);
      expect(policy.executors.find((row: any) => row.deviceId === 'old').limit).toBe(4);
      expect(policy.members).toEqual([{ memberId: 'member', joinedAt: Date.parse(owned.members[0].joinedAt), models: ['allowed'] }]);
      expect(f.request.mock.calls).toHaveLength(2);
    }
    expect(registered).toEqual(original);
    expect(rich.defaultEffort).toBe('high');
    expect(rich.modalities.input).toEqual(['text', 'image']);
  });
  it.each([
    { contextWindow: 100000 }, { efforts: ['low'] }, { supportsImageInput: false },
    { reasoningRequired: true }, { mode: 'audio_speech' },
    { modalities: { input: ['text'], output: ['text'] } },
  ])('does not disguise incompatible standby capabilities %j', async difference => {
    const first = { ...model, efforts: ['low', 'high'], defaultEffort: 'high', supportsImageInput: true,
      mode: 'chat', modalities: { input: ['text', 'image'], output: ['text'] } };
    const second = { ...first, defaultEffort: 'low', ...difference };
    const sparse = { ...model, efforts: ['low', 'high'], defaultEffort: 'low', supportsImageInput: true };
    f.members = [first, second, sparse].map((entry, index) => ({
      member: { kind: 'device', agentDeviceId: `standby-${index}`, providerId: 'local', limit: 2 },
      state: 'ok', view: { connected: true, models: { codex: [entry] } },
    }));
    await publishShareAvailability([owned]);
    const rows = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy.executors;
    expect(rows.map((row: any) => row.models[0].defaultEffort)).toEqual(['high', 'low', 'low']);
    expect(rows[0].models[0]).toMatchObject({ contextWindow: first.contextWindow, efforts: first.efforts });
    expect(rows[1].models[0]).toMatchObject({ contextWindow: second.contextWindow, efforts: second.efforts });
    for (const field of ['supportsImageInput', 'reasoningRequired', 'mode', 'modalities'] as const) {
      expect(rows[1].models[0].metadata[field]).toEqual((second as Record<string, unknown>)[field]);
    }
  });
  it.each([false, true])('uses a stable existing default and never constructs a mixed description (differentDescriptions=%s)', async differentDescriptions => {
    const entries = [
      { ...model, efforts: ['low', 'high'], defaultEffort: 'high', ...(differentDescriptions ? { group: 'gpt' } : {}) },
      { ...model, efforts: ['low', 'high'], defaultEffort: 'low', ...(differentDescriptions ? { icon: 'openai' } : {}) },
    ];
    for (const order of [entries, [...entries].reverse()]) {
      f.members = order.map((entry, index) => ({ member: { kind: 'device', agentDeviceId: `standby-${index}`, providerId: 'local', limit: 2 },
        state: 'ok', view: { connected: true, models: { codex: [entry] } } }));
      f.request.mockClear();
      await publishShareAvailability([owned]);
      const rows = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy.executors;
      expect(rows.map((row: any) => row.models[0].defaultEffort))
        .toEqual(differentDescriptions ? order.map(entry => entry.defaultEffort) : ['high', 'high']);
      expect(rows.map((row: any) => row.models[0].metadata))
        .toEqual(differentDescriptions ? order.map(entry => 'group' in entry ? { group: 'gpt' } : { icon: 'openai' }) : [undefined, undefined]);
    }
  });
  it.each([
    { mode: 'audio_speech' }, { modalities: { input: ['text'], output: ['image'] } },
  ])('does not erase media descriptions missing from an older catalog %j', async description => {
    const sparse = { ...model, efforts: ['low', 'high'], defaultEffort: 'low', supportsImageInput: true };
    const rich = { ...sparse, defaultEffort: 'high', ...description };
    f.members = [sparse, rich].map((entry, index) => ({
      member: { kind: 'device', agentDeviceId: `standby-${index}`, providerId: 'local', limit: 2 },
      state: 'ok', view: { connected: true, models: { codex: [entry] } },
    }));
    await publishShareAvailability([owned]);
    const rows = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy.executors;
    expect(rows.map((row: any) => row.models[0].defaultEffort)).toEqual(['low', 'high']);
    expect(rows[1].models[0].metadata).toMatchObject(description);
  });
  it('does not register third-party shares and denies unverifiable personal budgets', async () => {
    f.members.push({ ...f.members[0], member: { kind: 'share', agentDeviceId: 'foreign', providerId: 'foreign' } });
    f.budget = true;
    await publishShareAvailability([owned]);
    const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
    expect(policy.executors).toHaveLength(1);
    expect(policy.members[0].models).toEqual([]);
  });
  it('rejects an account change before publishing', async () => {
    f.request.mockImplementation(async () => { f.scope = 'different-account'; return { revision: 5, executors: [] }; });
    await expect(publishShareAvailability([owned])).rejects.toThrow('account changed');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('preserves model selection metadata and validates cloud task identity', async () => {
    f.request.mockResolvedValue({ providerId: 'group', providerLabel: 'Fake', models: [{ ...model, kind: 'codex' }] });
    expect((await readShareAvailabilityCatalog('share')).providers[0].models.codex?.[0]).toEqual(model);
    f.request.mockResolvedValue({ shareId: 'other', sessionId: 'task', kind: 'codex', model: 'allowed', executorDeviceId: 'standby', generation: '11111111-1111-4111-8111-111111111111', expiresAt: Date.now() + 60_000 });
    await expect(allocateShareAvailability('share', 'task', 'codex', 'allowed')).rejects.toThrow('Invalid');
  });
  it('coalesces concurrent catalog downloads but retries after success and failure', async () => {
    const value = { providerId: 'group', providerLabel: 'Fake', models: [{ ...model, kind: 'codex' }] };
    let resolve!: (value: unknown) => void;
    f.request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const reads = Array.from({ length: 4 }, () => readShareAvailabilityCatalog('share'));
    expect(f.request).toHaveBeenCalledTimes(1);
    resolve(value);
    for (const result of await Promise.all(reads)) expect(result.providers[0].models.codex).toEqual([model]);
    f.request.mockRejectedValueOnce(new Error('offline'));
    await expect(readShareAvailabilityCatalog('share')).rejects.toThrow('offline');
    f.request.mockResolvedValueOnce(value);
    expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
    expect(f.request).toHaveBeenCalledTimes(3);
  });
  it.each(['account', 'access', 'endpoint'] as const)('isolates an in-flight catalog after %s changes', async change => {
    let resolve!: (value: unknown) => void;
    const value = { providerId: 'group', providerLabel: 'Fake', models: [{ ...model, kind: 'codex' }] };
    f.request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const pending = readShareAvailabilityCatalog('share');
    const rejected = expect(pending).rejects.toThrow();
    if (change === 'account') f.scope = 'other';
    else if (change === 'access') f.epoch += 1;
    else f.endpoint = 'https://other.invalid';
    f.request.mockResolvedValueOnce(value);
    expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
    expect(f.request).toHaveBeenCalledTimes(2);
    resolve(value);
    await rejected;
  });
  it.each(['menu', 'main', 'scheduled'] as const)('keeps authorized standby models usable by %s', async consumer => {
    f.request.mockImplementation(realApi.serverApiFetch);
    f.netFetch.mockResolvedValue(new Response(JSON.stringify({ providerId: 'group', providerLabel: 'Fake',
      models: [{ ...model, kind: 'codex' }] }), { status: 200 }));
    const catalog = await readShareAvailabilityCatalog('share');
    f.invoke.mockResolvedValue({ ok: true, result: JSON.parse(JSON.stringify(catalog)) });
    if (consumer === 'menu') {
      const views = remoteAgentProviders(catalog.providers);
      expect(views.map(view => view.id)).toEqual(['group']);
      expect(views[0].models.codex).toEqual([model]);
    } else if (consumer === 'main') {
      const { views } = await readDeviceProviderCatalog(f.invoke, 'share:share');
      expect(views.map(view => view.id)).toEqual(['group']);
      expect(views[0].models.codex).toEqual([model]);
    } else {
      const route = await readRemoteProviderRoute({ agentDeviceId: 'share:share', agentKind: 'codex', providerId: 'group', model: 'allowed' });
      expect(route.provider.id).toBe('group');
      expect(route.model).toEqual(model);
      await expect(readRemoteProviderRoute({ agentDeviceId: 'share:share', agentKind: 'codex', providerId: 'group', model: 'hidden' }))
        .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    }
  });
  it('binds only server-verified tasks to this executor and clears revoked cloud leases', async () => {
    f.self = 'standby';
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const row = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest', sessionId: 'task', executorDeviceId: 'standby', providerId: 'local', kind: 'codex', model: 'allowed', generation: '11111111-1111-4111-8111-111111111111', expiresAt: Date.now() + 60000 };
    f.request.mockResolvedValue({ ownerDeviceId: 'owner-pc', joinedAt: 1, groupProviderId: 'group', revision: 7, allowFast: false, assignments: [row] });
    await prepareShareAvailability(peer);
    expect(f.apply).toHaveBeenCalledWith('owner-pc', expect.objectContaining({ providerId: 'local', model: 'allowed', sessionId: 'task' }), expect.any(Function), true);
    f.leases = [{ peer, sessionId: 'task', lease: { availability: true, nonce: 'nonce' } }];
    f.request.mockRejectedValue(Object.assign(new Error('removed'), { code: 'NOT_FOUND' }));
    await expect(prepareShareAvailability(peer)).rejects.toThrow('removed');
    expect(f.invalidate).toHaveBeenCalledWith(peer, 'task', 'nonce');
    expect(f.reconcile).toHaveBeenCalledTimes(1);
    expect(f.reconcile).toHaveBeenLastCalledWith(peer, 1);
  });
  it.each(['not_found', 'bad_request'] as const)('backs off publish on %s (1m→30m), suppresses repeat WARNs, and isolates healthy shares', async failureKind => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let clock = Date.parse('2026-11-30T00:00:00Z');
    vi.setSystemTime(clock);
    const advance = (ms: number) => { clock += ms; vi.setSystemTime(clock); };
    const failing = { ...owned, shareId: 'failing-share' } as ProviderShareOwned;
    const healthy = { ...owned, shareId: 'healthy-share' } as ProviderShareOwned;
    await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [failing, healthy]);
    let recovered = false;
    f.request.mockImplementation(realApi.serverApiFetch);
    f.netFetch.mockImplementation(async (url: string) => {
      if (url.includes('/failing-share/') && !recovered) {
        if (failureKind === 'not_found') return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        if (url.endsWith('/policy')) return Response.json({ revision: 5, executors: [] });
        return Response.json({ error: { code: 'INVALID_PARAMS' } }, { status: 400 });
      }
      if (url.endsWith('/policy')) return Response.json({ revision: 5, executors: [] });
      return Response.json({ revision: 6 });
    });
    const failingCalls = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/failing-share/')).length;
    const healthyPublishCalls = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/healthy-share/publish')).length;
    const callsPerAttempt = failureKind === 'not_found' ? 1 : 2;
    try {
      await publishShareAvailability([failing, healthy]);
      expect(failingCalls()).toBe(callsPerAttempt);
      expect(healthyPublishCalls()).toBe(1);
      const initialWarnCount = f.log.warn.mock.calls.length;
      expect(initialWarnCount).toBe(2);

      await publishShareAvailability([failing, healthy]);
      expect(failingCalls()).toBe(callsPerAttempt);
      expect(healthyPublishCalls()).toBe(2);

      const delays = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];
      for (let i = 0; i < delays.length; i++) {
        advance(delays[i] - 1_000);
        await publishShareAvailability([failing]);
        expect(failingCalls()).toBe((i + 1) * callsPerAttempt);
        advance(1_000);
        await publishShareAvailability([failing]);
        expect(failingCalls()).toBe((i + 2) * callsPerAttempt);
      }
      expect(f.log.warn).toHaveBeenCalledTimes(initialWarnCount);
      expect(f.log.debug).toHaveBeenCalled();

      advance(1_800_000 - 1_000);
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt);
      advance(1_000);
      recovered = true;
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt + 2);
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt + 4);
    } finally { vi.useRealTimers(); }
  });
  it('bypasses bad_request backoff on local revocation, respects reset, and keeps disable fail-closed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    f.request.mockImplementation(async (url: string) => {
      if (url.endsWith('/policy')) return { revision: 5, executors: [] };
      if (url.endsWith('/publish')) throw Object.assign(new Error('bad policy'), { statusCode: 400, code: 'HTTP_400' });
      return {};
    });
    try {
      await publishShareAvailability([owned]);
      expect(f.request).toHaveBeenCalledTimes(2);
      await publishShareAvailability([owned]);
      expect(f.request).toHaveBeenCalledTimes(2);

      f.remote = false;
      f.request.mockImplementation(async (url: string) => url.endsWith('/policy') ? { revision: 5, executors: [] } : { disabled: true });
      await publishShareAvailability([owned]);
      expect(f.request).toHaveBeenCalledTimes(4);
      expect(f.request.mock.calls.slice(2).map(([url]) => url)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/disable',
      ]);

      f.remote = true;
      const missingShare = { ...owned, shareId: 'missing-share' } as ProviderShareOwned;
      const badShare = { ...owned, shareId: 'bad-share' } as ProviderShareOwned;
      f.request.mockImplementation(async (url: string) => {
        if (url.includes('/missing-share/')) throw Object.assign(new Error('missing'), { statusCode: 404, code: 'NOT_FOUND' });
        if (url.endsWith('/policy')) return { revision: 5, executors: [] };
        throw Object.assign(new Error('bad policy'), { statusCode: 400, code: 'HTTP_400' });
      });
      await publishShareAvailability([missingShare, badShare]);
      f.request.mockClear();
      resetStandbyPublishBackoff({ kind: 'bad_request' });
      await publishShareAvailability([missingShare, badShare]);
      expect(f.request.mock.calls.some(([url]) => String(url).includes('/missing-share/'))).toBe(false);
      expect(f.request.mock.calls.some(([url]) => String(url).includes('/bad-share/'))).toBe(true);

      vi.setSystemTime(new Date('2026-11-29T23:00:00Z'));
      f.request.mockClear();
      await publishShareAvailability([missingShare]);
      expect(f.request.mock.calls.some(([url]) => String(url).includes('/missing-share/'))).toBe(true);

      resetAllStandbySyncBackoff();
      f.request.mockRejectedValueOnce(Object.assign(new Error('server error'), { statusCode: 500, code: 'HTTP_500' }));
      await expect(publishShareAvailability([owned])).rejects.toThrow('server error');

      resetAllStandbySyncBackoff();
      f.request.mockImplementation(async (url: string) => {
        if (url.endsWith('/policy')) return { revision: 5, executors: [] };
        if (url.endsWith('/disable')) throw Object.assign(new Error('gone'), { statusCode: 404, code: 'NOT_FOUND' });
        return {};
      });
      await expect(publishShareAvailability([{ ...owned, providerId: 'missing-provider' } as ProviderShareOwned])).rejects.toThrow('gone');
    } finally { vi.useRealTimers(); }
  });
  it('backs off usage-read and usage-report on 404/400 without starving healthy entries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let clock = Date.parse('2026-11-30T00:00:00Z');
    vi.setSystemTime(clock);
    f.request.mockImplementation(realApi.serverApiFetch);
    let importRecovered = false;
    f.netFetch.mockImplementation(async (url: string) => {
      if (url.includes('/usage-read')) {
        if (url.includes('/missing/') && !importRecovered) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        return Response.json([]);
      }
      if (url.includes('/usage-report')) {
        if (url.includes('/stale-share/')) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
        return Response.json({ ok: true });
      }
      return Response.json({});
    });
    try {
      await importStandbyUsage('missing');
      await importStandbyUsage('missing');
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/missing/usage-read'))).toHaveLength(1);
      const warnsAfterFirstImport = f.log.warn.mock.calls.length;
      clock += 60_000;
      vi.setSystemTime(clock);
      await importStandbyUsage('missing');
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/missing/usage-read'))).toHaveLength(2);
      expect(f.log.warn.mock.calls.length).toBe(warnsAfterFirstImport);
      importRecovered = true;
      resetStandbyUsageBackoff({ shareId: 'missing' });
      await importStandbyUsage('missing');
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/missing/usage-read'))).toHaveLength(3);

      await recordStandbyUsage(
        { shareId: 'stale-share', memberId: 'm1', guestDeviceId: 'g1', sessionId: 's1', generation: 'gen-1' },
        [{ model: 'allowed', turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
      );
      await recordStandbyUsage(
        { shareId: 'good-share', memberId: 'm2', guestDeviceId: 'g2', sessionId: 's2', generation: 'gen-2' },
        [{ model: 'allowed', turns: 1, inputTokens: 20, outputTokens: 8, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
      );
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report'))).toHaveLength(1);
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/good-share/usage-report'))).toHaveLength(1);
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report'))).toHaveLength(1);
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/good-share/usage-report'))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it('escalates backoff on later usage-read page failures and prevents outbox backlog eviction or starvation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let clock = Date.parse('2026-11-30T00:00:00Z');
    vi.setSystemTime(clock);
    f.request.mockImplementation(realApi.serverApiFetch);
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i.toString(16).padStart(64, '0'), memberId: 'member', guestDeviceId: 'g1', sessionId: 's1',
      generation: 'gen-1', executorDeviceId: 'standby', providerId: 'group', kind: 'codex',
      day: '2026-11-30', model: 'allowed', sequence: 1,
      totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
    }));
    let page2Fails = true;
    f.netFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/paged/usage-read')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { cursor?: string };
        if (!body.cursor) return Response.json(page1);
        if (page2Fails) return Response.json({ error: { code: 'INVALID_PARAMS' } }, { status: 400 });
        return Response.json([]);
      }
      if (url.includes('/usage-report')) {
        if (url.includes('/good-share/')) return Response.json({ ok: true });
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      return Response.json({});
    });
    try {
      await importStandbyUsage('paged');
      const pageReads = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/paged/usage-read')).length;
      expect(pageReads()).toBe(2);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      clock += 60_000; vi.setSystemTime(clock);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(4);
      expect(f.log.warn.mock.calls.length).toBe(warnsAfterFirst);
      clock += 60_000; vi.setSystemTime(clock);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(4);
      clock += 60_000; vi.setSystemTime(clock);
      page2Fails = false;
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(6);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(8);

      const outboxFile = path.join(dir, 'provider-share-standby-usage.json');
      const seeded: Record<string, unknown> = {};
      for (let i = 0; i < 360; i++) {
        const key = JSON.stringify(['stale-share', `gen-${i}`, '2026-11-30', 'allowed']);
        seeded[key] = {
          shareId: 'stale-share', memberId: 'm1', guestDeviceId: 'g1', sessionId: `s-${i}`,
          generation: `gen-${i}`, day: '2026-11-30', model: 'allowed', sequence: 1,
          id: '', kind: '', providerId: '', executorDeviceId: '',
          totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
        };
      }
      const goodKey = JSON.stringify(['good-share', 'gen-good', '2026-11-30', 'allowed']);
      seeded[goodKey] = {
        shareId: 'good-share', memberId: 'm2', guestDeviceId: 'g2', sessionId: 's-good',
        generation: 'gen-good', day: '2026-11-30', model: 'allowed', sequence: 1,
        id: '', kind: '', providerId: '', executorDeviceId: '',
        totals: { turns: 1, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
      };
      fs.writeFileSync(outboxFile, JSON.stringify({ entries: seeded }));
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/good-share/usage-report'))).toHaveLength(1);
      for (let pass = 0; pass < 4; pass++) await flushStandbyUsage();
      const staleCallsAfterDrain = f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report')).length;
      expect(staleCallsAfterDrain).toBe(360);
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report'))).toHaveLength(360);
    } finally { vi.useRealTimers(); }
  });
  it('skips legacy availability requests for native Agent-Net shares across prepare, publish, and usage-read', async () => {
    const agentNetOwned = { ...owned, shareId: 'agent-net-share' };
    f.agentNetShares.add(agentNetOwned.shareId);
    const agentNetGuest = providerShareGuestPeer(agentNetOwned.shareId, 'member', 'guest');
    const legacyGuest = providerShareGuestPeer(owned.shareId, 'member', 'guest');
    f.leases = [
      { peer: agentNetGuest, sessionId: 'task-a', lease: { availability: true, nonce: 'a' } },
      { peer: legacyGuest, sessionId: 'task-b', lease: { availability: true, nonce: 'b' } },
    ];
    f.request.mockImplementation(async (reqPath: string) => {
      if (reqPath.endsWith('/policy')) return { revision: 5, executors: [] };
      if (reqPath.endsWith('/prepare')) return { joinedAt: 1, assignments: [] };
      return [];
    });

    await prepareShareAvailability(agentNetGuest);
    await refreshStandbyGuests();
    await publishShareAvailability([agentNetOwned, owned]);
    await importStandbyUsage(agentNetOwned.shareId);

    expect(f.request.mock.calls.map(([reqPath]) => reqPath)).toEqual([
      '/api/device-link/provider-shares/availability/share/prepare',
      '/api/device-link/provider-shares/availability/share/policy',
      '/api/device-link/provider-shares/availability/share/publish',
    ]);
    expect(f.remember).toHaveBeenCalledTimes(1);
    expect(f.remember).toHaveBeenCalledWith('share', 'group');
  });

  it('retries read-only availability requests once on 502 without retrying mutating 502 or read-only app-503', async () => {
    vi.useFakeTimers();
    try {
      f.request.mockImplementation(realApi.serverApiFetch);
      f.netFetch
        .mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          providerId: 'group', providerLabel: 'Fake', models: [{ ...model, kind: 'codex' }],
        }), { status: 200 }));
      const catalogPending = readShareAvailabilityCatalog('share');
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await catalogPending).providers[0].id).toBe('group');
      expect(f.netFetch).toHaveBeenCalledTimes(2);

      f.netFetch.mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }));
      const allocatePending = allocateShareAvailability('share', 'session-1', 'codex', 'allowed').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await allocatePending).toMatchObject({ statusCode: 502 });
      expect(f.netFetch).toHaveBeenCalledTimes(3);

      f.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'The assigned executor is busy' },
      }), { status: 503 }));
      const structured503Pending = readShareAvailabilityCatalog('share').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await structured503Pending).toMatchObject({ statusCode: 503 });
      expect(f.netFetch).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates unchanged publishes, retries one transient CAS 409, and backs off persistent 409 without blocking healthy shares', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    let revision = 5;
    f.request.mockImplementation(async (reqPath: string, opts?: { body?: { policy?: { revision?: number } } }) => {
      if (reqPath.endsWith('/policy')) return { revision, executors: [] };
      if (reqPath.endsWith('/publish')) {
        expect(opts?.body?.policy?.revision).toBe(revision);
        revision += 1;
        return { revision };
      }
      return {};
    });
    try {
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/publish',
      ]);

      f.request.mockClear();
      f.remember.mockClear();
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
      ]);
      expect(f.remember).not.toHaveBeenCalled();

      revision = 9;
      f.request.mockClear();
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/publish',
      ]);

      revision = 12;
      let casConflictOnce = true;
      f.request.mockClear();
      f.request.mockImplementation(async (reqPath: string) => {
        if (reqPath.endsWith('/policy')) return { revision, executors: [] };
        if (reqPath.endsWith('/publish')) {
          if (casConflictOnce) {
            casConflictOnce = false;
            revision = 13;
            throw Object.assign(new Error('revision conflict'), { statusCode: 409, code: 'HTTP_409' });
          }
          revision += 1;
          return { revision };
        }
        return {};
      });
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/publish',
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/publish',
      ]);

      const conflicting = { ...owned, shareId: 'conflict-share' } as ProviderShareOwned;
      const healthy = { ...owned, shareId: 'healthy-share' } as ProviderShareOwned;
      await f.usage.reconcileMemberGenerations('owner', 'owner-pc', [conflicting, healthy]);
      f.request.mockClear();
      f.request.mockImplementation(async (reqPath: string) => {
        if (reqPath.includes('/conflict-share/')) {
          if (reqPath.endsWith('/policy')) return { revision: 20, executors: [] };
          throw Object.assign(new Error('persistent conflict'), { statusCode: 409, code: 'HTTP_409' });
        }
        return reqPath.endsWith('/policy') ? { revision: 1, executors: [] } : { revision: 2 };
      });
      await publishShareAvailability([conflicting, healthy]);
      expect(f.request.mock.calls.filter(([p]) => String(p).includes('/conflict-share/publish'))).toHaveLength(1);
      expect(f.request.mock.calls.filter(([p]) => String(p).includes('/healthy-share/publish'))).toHaveLength(1);

      f.request.mockClear();
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      f.remote = false;
      f.request.mockImplementation(async () => {
        throw Object.assign(new Error('disabled conflict'), { statusCode: 409, code: 'HTTP_409' });
      });
      await publishShareAvailability([conflicting]);
      expect(f.request.mock.calls.filter(([p]) => String(p).endsWith('/policy'))).toHaveLength(1);

      f.request.mockClear();
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      vi.setSystemTime(new Date('2026-12-01T00:00:59Z'));
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      vi.setSystemTime(new Date('2026-12-01T00:01:00Z'));
      f.request.mockImplementation(async (reqPath: string) => reqPath.endsWith('/policy') ? { revision: 20, executors: [] } : { disabled: true });
      await publishShareAvailability([conflicting]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/conflict-share/policy',
        '/api/device-link/provider-shares/availability/conflict-share/disable',
      ]);
    } finally { vi.useRealTimers(); }
  });

  it('enforces the persisted standby cleanup fence across direct delegation and open admission', async () => {
    f.self = 'standby';
    f.reconcile.mockImplementation(realGuests.reconcileStandbyGuest);
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const memberFile = path.join(f.root, 'provider-share-standby-members.json');
    const grant = {
      op: 'delegate' as const, action: 'grant' as const, shareId: 'share', memberId: 'member',
      guestDeviceId: 'guest', sessionId: 'direct-task', providerId: 'local', model: 'allowed',
      generation: 'generation',
    };
    const approve = async () => ({ active: true as const, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 });

    fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 2, pendingCleanup: true } } }));
    await expect(realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false))
      .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();
    expect(realDelegation.locallyProvenProviderShareDelegation(peer)).toBe(false);

    fs.writeFileSync(memberFile, '{corrupted');
    await expect(realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false))
      .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();

    fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
    await realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false);
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toMatchObject({ shareId: 'share', memberId: 'member' });
    expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(true);
    expect(realDelegation.locallyProvenProviderShareDelegation(peer)).toBe(false);

    realGuests.configureStandbyGuestCleanup(async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    f.request.mockResolvedValueOnce({ joinedAt: 2, assignments: [] });
    try { await prepareShareAvailability(peer); } catch { }
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();
    expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(false);
  });

  it('converges locally disabled shares to zero background policy/usage 404 probes until re-enabled', async () => {
    f.group = undefined;
    f.request.mockImplementation(async () => {
      throw Object.assign(new Error('not found'), { statusCode: 404, code: 'NOT_FOUND' });
    });

    await publishShareAvailability([owned]);
    await importStandbyUsage(owned.shareId);
    expect(f.request.mock.calls.map(([p]) => p)).toEqual([
      '/api/device-link/provider-shares/availability/share/policy',
      '/api/device-link/provider-shares/availability/share/usage-read',
    ]);
    expect(f.remember).not.toHaveBeenCalled();

    f.request.mockClear();
    await publishShareAvailability([owned]);
    await importStandbyUsage(owned.shareId);
    expect(f.request).not.toHaveBeenCalled();

    f.group = { allowFast: false };
    f.request.mockImplementation(async (reqPath: string) => {
      if (reqPath.endsWith('/policy')) return { revision: 1, executors: [] };
      if (reqPath.endsWith('/publish')) return { revision: 2 };
      return [];
    });
    await publishShareAvailability([owned]);
    await importStandbyUsage(owned.shareId);
    expect(f.request.mock.calls.map(([p]) => p)).toEqual([
      '/api/device-link/provider-shares/availability/share/policy',
      '/api/device-link/provider-shares/availability/share/publish',
      '/api/device-link/provider-shares/availability/share/usage-read',
    ]);
  });

  it('aborts offline-share standby catalog HTTP retry before hitting transport when preSend is revoked during backoff', async () => {
    vi.useFakeTimers();
    try {
      let authorized = true;
      const firstAttempt = Promise.withResolvers<void>();
      f.request.mockImplementation((...args: Parameters<typeof realApi.serverApiFetch>) =>
        realApi.serverApiFetch(...args));
      f.netFetch.mockImplementation(async () => {
        firstAttempt.resolve();
        return new Response(JSON.stringify({ code: 'GATEWAY_ERROR', message: 'bad gateway' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      });

      const pending = readShareAvailabilityCatalog('share', {
        preSend: () => {
          if (!authorized) throw new Error('PLUGIN_REVOKED');
        },
      });
      const rejection = expect(pending).rejects.toThrow('PLUGIN_REVOKED');

      await firstAttempt.promise;
      await vi.advanceTimersByTimeAsync(1);
      authorized = false;
      await vi.advanceTimersByTimeAsync(10_000);

      await rejection;
      expect(f.netFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off opportunistic prepare probes, skips direct task leases without a fence, handles HTTP_404, and respects encrypted-only mode', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    f.self = 'standby';
    f.request.mockImplementation(realApi.serverApiFetch);
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const prepareCalls = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/share/prepare')).length;
    try {
      f.netFetch.mockImplementation(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404, code: 'HTTP_404' });
      expect(prepareCalls()).toBe(1);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      await prepareShareAvailability(peer, { opportunistic: true, sessionId: 'other-task' });
      expect(prepareCalls()).toBe(1);

      vi.setSystemTime(new Date('2026-12-03T00:01:00Z'));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(2);
      expect(f.log.warn.mock.calls.length).toBe(warnsAfterFirst);
      vi.setSystemTime(new Date('2026-12-03T00:02:59Z'));
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      expect(prepareCalls()).toBe(2);

      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'standby-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 }), true);
      f.leases = realDelegation.delegatedProviderShareLeases();
      await expect(prepareShareAvailability(peer)).rejects.toMatchObject({ statusCode: 404, code: 'HTTP_404' });
      expect(prepareCalls()).toBe(3);
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'standby-task')).toBe(false);
      await expect(lookupShareAvailability('share', 'standby-task')).resolves.toBeNull();

      resetAllStandbySyncBackoff();
      f.netFetch.mockClear();
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'direct-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 }), false);
      f.leases = realDelegation.delegatedProviderShareLeases();
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      await prepareShareAvailability(peer, { opportunistic: true, sessionId: 'direct-task' });
      expect(prepareCalls()).toBe(0);
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, sessionId: 'second-task' })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(1);
      resetAllStandbySyncBackoff();
      fs.writeFileSync(path.join(f.root, 'provider-share-standby-members.json'), JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, sessionId: 'direct-task' })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(2);

      resetAllStandbySyncBackoff();
      f.netFetch.mockClear();
      f.remote = false;
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      expect(f.netFetch).not.toHaveBeenCalled();

      f.remote = true;
      f.self = 'owner-pc';
      f.legacyAllowed = false;
      await recordStandbyUsage(
        { shareId: 'share', memberId: 'member', guestDeviceId: 'guest', sessionId: 's1', generation: 'gen-1' },
        [{ model: 'allowed', turns: 1, inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
      );
      await publishShareAvailability([owned]);
      await prepareShareAvailability(peer);
      await importStandbyUsage('share');
      await flushStandbyUsage();
      await expect(lookupShareAvailability('share', 's1')).resolves.toBeNull();
      expect(f.netFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bypasses opportunistic prepare backoff for a dormant clean fence once a direct lease exists and fails closed on EBUSY cleanup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    f.self = 'standby';
    f.request.mockImplementation(realApi.serverApiFetch);
    f.reconcile.mockImplementation(realGuests.reconcileStandbyGuest);
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const memberFile = path.join(f.root, 'provider-share-standby-members.json');
    const prepareCalls = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/share/prepare')).length;
    try {
      fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(1);
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      expect(prepareCalls()).toBe(1);

      vi.setSystemTime(new Date('2026-12-03T00:00:10Z'));
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'direct-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 }), false);
      f.leases = realDelegation.delegatedProviderShareLeases();
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(true);

      realGuests.configureStandbyGuestCleanup(async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
      f.netFetch.mockResolvedValueOnce(Response.json({
        ownerDeviceId: 'owner-pc', groupProviderId: 'group', revision: 1, allowFast: false, joinedAt: 2, assignments: [],
      }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, sessionId: 'direct-task' })).rejects.toThrow('busy');
      expect(prepareCalls()).toBe(2);
      expect(realGuests.standbyGuestFenceState(peer)).toBe('pending_cleanup');
      expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off deterministic catalog 404s with expectedErrors noise reduction, enforces route guards, and resets on scope or recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-06T12:00:00Z').getTime();
    let now = start;
    const advance = (ms: number) => { now += ms; vi.setSystemTime(now); };
    vi.setSystemTime(now);
    f.request.mockImplementation(realApi.serverApiFetch);
    const catalogPayload = { providerId: 'group', providerLabel: 'Fake', models: [{ ...model, kind: 'codex' }] };
    const catalogCalls = (shareId = 'share') => f.netFetch.mock.calls.filter(([url]) => String(url).includes(`/${shareId}/catalog`)).length;
    try {
      f.netFetch.mockImplementation(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      const burst = await Promise.allSettled([
        readShareAvailabilityCatalog('share'),
        readShareAvailabilityCatalog('share'),
      ]);
      expect(burst.every(entry => entry.status === 'rejected')).toBe(true);
      expect(catalogCalls()).toBe(1);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      expect(warnsAfterFirst).toBeGreaterThan(0);

      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      await expect(readShareAvailabilityCatalog('share', { preSend: () => {} })).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      expect(catalogCalls()).toBe(1);
      await expect(readShareAvailabilityCatalog('share', {
        preSend: () => { throw new Error('CALLER_CANCELLED'); },
      })).rejects.toThrow('CALLER_CANCELLED');
      expect(catalogCalls()).toBe(1);

      const delays = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];
      for (let i = 0; i < delays.length; i++) {
        advance(delays[i] - 1_000);
        await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404 });
        expect(catalogCalls()).toBe(i + 1);
        advance(1_000);
        await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404 });
        expect(catalogCalls()).toBe(i + 2);
      }
      expect(f.log.warn).toHaveBeenCalledTimes(warnsAfterFirst);
      expect(f.log.debug).toHaveBeenCalled();

      advance(1_800_000);
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(delays.length + 3);

      f.netFetch.mockClear();
      f.netFetch.mockResolvedValueOnce(Response.json({ code: 'UNAUTHORIZED', message: 'denied' }, { status: 401 }));
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 401 });
      f.netFetch.mockResolvedValueOnce(Response.json({ code: 'INTERNAL_ERROR', message: 'boom' }, { status: 500 }));
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 500 });
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(3);

      for (const boundary of ['account', 'endpoint', 'epoch', 'generation', 'resetShare', 'resetAll'] as const) {
        resetAllStandbySyncBackoff();
        f.netFetch.mockClear();
        f.netFetch.mockResolvedValueOnce(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
        await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404 });
        if (boundary === 'account') f.scope = 'owner-next';
        else if (boundary === 'endpoint') f.endpoint = 'https://next.invalid';
        else if (boundary === 'epoch') f.epoch += 1;
        else if (boundary === 'generation') f.root = `${dir}/next-gen`;
        else if (boundary === 'resetShare') resetStandbyCatalogBackoff({ shareId: 'share' });
        else resetAllStandbySyncBackoff();
        f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
        expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
        expect(catalogCalls()).toBe(2);
      }

      resetAllStandbySyncBackoff();
      f.netFetch.mockClear();
      f.agentNetShares.add('v2-share');
      await expect(readShareAvailabilityCatalog('v2-share')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      expect(f.netFetch).not.toHaveBeenCalled();

      f.legacyAllowed = false;
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      expect(f.netFetch).not.toHaveBeenCalled();

      f.crossRegionShares.add('xregion-share');
      f.crossRegionRequest.mockResolvedValueOnce(catalogPayload);
      expect((await readShareAvailabilityCatalog('xregion-share')).providers[0].id).toBe('group');
      expect(f.crossRegionRequest).toHaveBeenCalledTimes(1);

      f.crossRegionRequest.mockReset();
      const mappedCrossRegion409 = () => Object.assign(new Error('[PRECONDITION_FAILED] Provider share request rejected'), {
        code: 'PRECONDITION_FAILED',
        statusCode: 409,
      });
      f.crossRegionRequest.mockRejectedValueOnce(mappedCrossRegion409());
      await expect(readShareAvailabilityCatalog('xregion-share')).rejects.toMatchObject({ statusCode: 409 });
      expect(f.crossRegionRequest).toHaveBeenCalledTimes(1);
      await expect(readShareAvailabilityCatalog('xregion-share')).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
      expect(f.crossRegionRequest).toHaveBeenCalledTimes(1);
      advance(60_000);
      f.crossRegionRequest.mockRejectedValueOnce(mappedCrossRegion409());
      await expect(readShareAvailabilityCatalog('xregion-share')).rejects.toMatchObject({ statusCode: 409 });
      expect(f.crossRegionRequest).toHaveBeenCalledTimes(2);
      expect(f.crossRegionRequest.mock.calls[1]?.[4]).toEqual([{ status: 409 }]);

      resetAllStandbySyncBackoff();
      f.legacyAllowed = true;
      f.netFetch.mockClear();
      const staleAttempt = Promise.withResolvers<Response>();
      f.netFetch.mockImplementationOnce(() => staleAttempt.promise);
      const staleRead = readShareAvailabilityCatalog('share').catch((error: unknown) => error);
      expect(catalogCalls()).toBe(1);

      resetStandbyCatalogBackoff({ shareId: 'share' });
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(2);

      staleAttempt.resolve(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
      expect(await staleRead).toMatchObject({ statusCode: 404 });

      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('converges locally disabled shares without calling publish when untouched or via disable when a policy exists', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const untouched = { ...owned, shareId: 'untouched-disabled' } as ProviderShareOwned;
    const active = { ...owned, shareId: 'active-disabled' } as ProviderShareOwned;
    const gone = { ...owned, shareId: 'gone-disabled' } as ProviderShareOwned;
    const proxyDisableFail = { ...owned, shareId: 'proxy-404-disable' } as ProviderShareOwned;
    const proxyPolicyFail = { ...owned, shareId: 'proxy-404-policy' } as ProviderShareOwned;
    const conflictDisableFail = { ...owned, shareId: 'conflict-409-disable' } as ProviderShareOwned;
    const siblingActive = { ...owned, shareId: 'sibling-disabled' } as ProviderShareOwned;
    const transientFail = { ...owned, shareId: 'transient-500-disabled' } as ProviderShareOwned;
    const scopeShift = { ...owned, shareId: 'scope-shift-disabled' } as ProviderShareOwned;

    f.remote = false;
    f.request.mockImplementation(async (reqPath: string) => {
      if (reqPath.includes('/untouched-disabled/policy')) return { revision: 0, executors: [] };
      if (reqPath.includes('/active-disabled/policy')) return { revision: 12, executors: [{ deviceId: 'standby', providerId: 'local', models: [], limit: 2 }] };
      if (reqPath.includes('/proxy-404-policy/policy')) {
        throw Object.assign(new Error('Proxy not found'), { statusCode: 404, code: 'HTTP_404' });
      }
      if (reqPath.endsWith('/policy')) return { revision: 4, executors: [] };
      if (reqPath.includes('/publish')) {
        throw Object.assign(new Error('Only the online owner can register executors'), { statusCode: 409, code: 'CONFLICT' });
      }
      if (reqPath.includes('/gone-disabled/disable')) {
        throw Object.assign(new Error('Not found'), { statusCode: 404, code: 'NOT_FOUND' });
      }
      if (reqPath.includes('/proxy-404-disable/disable')) {
        throw Object.assign(new Error('Proxy not found'), { statusCode: 404, code: 'HTTP_404' });
      }
      if (reqPath.includes('/conflict-409-disable/disable')) {
        throw Object.assign(new Error('Disable conflict'), { statusCode: 409, code: 'HTTP_409' });
      }
      if (reqPath.includes('/transient-500-disabled/disable')) {
        throw Object.assign(new Error('Server unavailable'), { statusCode: 500, code: 'HTTP_500' });
      }
      if (reqPath.includes('/scope-shift-disabled/disable')) {
        f.endpoint = 'https://other-endpoint.invalid';
        return { disabled: true };
      }
      return { disabled: true };
    });

    try {
      await publishShareAvailability([untouched, active, gone]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/untouched-disabled/policy',
        '/api/device-link/provider-shares/availability/active-disabled/policy',
        '/api/device-link/provider-shares/availability/active-disabled/disable',
        '/api/device-link/provider-shares/availability/gone-disabled/policy',
        '/api/device-link/provider-shares/availability/gone-disabled/disable',
      ]);

      f.request.mockClear();
      await publishShareAvailability([untouched, active, gone]);
      expect(f.request).not.toHaveBeenCalled();

      await publishShareAvailability([proxyDisableFail, proxyPolicyFail, conflictDisableFail, siblingActive]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/proxy-404-disable/policy',
        '/api/device-link/provider-shares/availability/proxy-404-disable/disable',
        '/api/device-link/provider-shares/availability/proxy-404-policy/policy',
        '/api/device-link/provider-shares/availability/conflict-409-disable/policy',
        '/api/device-link/provider-shares/availability/conflict-409-disable/disable',
        '/api/device-link/provider-shares/availability/sibling-disabled/policy',
        '/api/device-link/provider-shares/availability/sibling-disabled/disable',
      ]);

      f.request.mockClear();
      await publishShareAvailability([proxyDisableFail, proxyPolicyFail, conflictDisableFail, siblingActive]);
      expect(f.request).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-12-03T00:01:00Z'));
      await publishShareAvailability([proxyDisableFail, proxyPolicyFail, conflictDisableFail, siblingActive]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/proxy-404-disable/policy',
        '/api/device-link/provider-shares/availability/proxy-404-disable/disable',
        '/api/device-link/provider-shares/availability/proxy-404-policy/policy',
        '/api/device-link/provider-shares/availability/conflict-409-disable/policy',
        '/api/device-link/provider-shares/availability/conflict-409-disable/disable',
      ]);

      f.request.mockClear();
      await expect(publishShareAvailability([transientFail])).rejects.toMatchObject({ statusCode: 500, code: 'HTTP_500' });
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/transient-500-disabled/policy',
        '/api/device-link/provider-shares/availability/transient-500-disabled/disable',
      ]);

      f.request.mockClear();
      await expect(publishShareAvailability([scopeShift])).rejects.toBeInstanceOf(ProviderShareScopeChangedError);
      f.endpoint = 'https://fake.invalid';
      f.request.mockClear();
      f.request.mockImplementation(async (reqPath: string) => reqPath.endsWith('/policy') ? { revision: 4, executors: [] } : { disabled: true });
      await publishShareAvailability([scopeShift]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/scope-shift-disabled/policy',
        '/api/device-link/provider-shares/availability/scope-shift-disabled/disable',
      ]);

      f.remote = true;
      f.request.mockClear();
      f.request.mockImplementation(async (reqPath: string) => reqPath.endsWith('/policy') ? { revision: 0, executors: [] } : { revision: 1 });
      await publishShareAvailability([untouched]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/untouched-disabled/policy',
        '/api/device-link/provider-shares/availability/untouched-disabled/publish',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
