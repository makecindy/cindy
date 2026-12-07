import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
const f = vi.hoisted(() => ({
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
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => ({ listProviders: async () => [{ id: 'group', auth: { method: f.subscription ? 'oauth' : 'api-key', native: 'codex' }, connected: f.connected, models: { codex: [{ id: 'allowed' }] } }] }) }));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: { allowsDelegatedExecution: (_p: string, model: string) => !f.budget && model === 'allowed' } }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ remoteControlEnabled: f.remote, disabledControlDeviceIds: [], revokedControllers: [] }) }));
vi.mock('../providerShareCrossRegion.js', () => ({
  isCrossRegionShare: (shareId: string) => f.crossRegionShares.has(shareId),
  crossRegionAvailabilityRequest: (...args: any[]) => f.crossRegionRequest(...args),
}));
vi.mock('../providerShareGuest.js', () => ({ findReceivedShare: () => ({ standbyOnline: true }), providerShareAccessEpoch: () => f.epoch }));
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
  // Unit (G3): dormant historical guests in provider-share-standby-members.json
  // used to trigger /prepare every 60s + every event (~715k/day per share).
  // Minimal input: one dormant guest, one live standby lease holder, and one
  // foreground reapproval (joinedAt 1 -> 2). Dormant gets 0 background probes,
  // live lease stays fresh and revokes promptly, and foreground admission still
  // triggers cleanup before granting.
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

      // Live lease revocation on 404 takes effect immediately and stops further polling.
      activeRevoked = true;
      await refreshStandbyGuests();
      expect(count('active')).toBe(4);
      expect(realDelegation.delegatedProviderShareSessionAllowed(active, 'task-1')).toBe(false);
      f.leases = realDelegation.delegatedProviderShareLeases();
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshStandbyGuests();
      expect(count('active')).toBe(4);
      expect(count('dormant')).toBe(0);

      // Foreground admission for the dormant guest still verifies fresh and cleans up on joinedAt change.
      dormantJoinedAt = 2;
      await prepareShareAvailability(dormant);
      expect(count('dormant')).toBe(1);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(dormant, true);
    } finally { vi.useRealTimers(); }
  });
  // Unit (G3): interrupted cleanup (pendingCleanup === true after EBUSY/restart)
  // must keep retrying in refreshStandbyGuests with 1m->30m backoff on 404/400/409,
  // respect account/endpoint/generation boundaries, and stop once cleanup finishes.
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
      // Immediate retry stays in 1m backoff window.
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(1);
      expect(f.apply).not.toHaveBeenCalled();

      // Advance past 1m window -> second probe fails and doubles backoff to 2m.
      vi.setSystemTime(new Date('2026-12-01T00:01:00Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(new Date('2026-12-01T00:02:59Z'));
      await refreshStandbyGuests();
      expect(f.netFetch).toHaveBeenCalledTimes(2);

      // Recovery after 2m window runs cleanup, clears pendingCleanup, and stops future background polls.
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
    await prepareShareAvailability(peer); // cannot join the old in-flight scope
    response.reject(Object.assign(new Error('old 404'), { code: 'NOT_FOUND' }));
    await rejected;
    await refreshStandbyGuests();
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.invalidate).not.toHaveBeenCalled();
  });
  // Real lease store prunes both wall and monotonic deadlines. Only a live
  // standby lease is refreshed in background; expired/revoked leases leave
  // livePeers immediately and trigger zero background /prepare probes.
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
      // A live grant gets a fresh read; the empty server assignment revokes it.
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'task')).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  // Unit: mixed per-executor Fast overrides caused publish HTTP 400 despite the
  // effective group policy already denying Fast. Prior rollout fixtures agreed
  // on Fast. Exercise the real publisher with true/false/missing and offline rows.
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
    const policy = f.request.mock.calls.find(([path]) => path.endsWith('/publish'))![1].body.policy;
    if (scenario === 'api') expect(policy.executors[0].models[0].metadata)
      .toEqual({ supportsFastMode: true, supportsUltrafastMode: true });
    else expect(policy).toMatchObject({ executors: [], members: [], allowFast: false });
  });
  // Unit: NOT_FOUND is not proof of membership removal. The old mock-only
  // assertion required purging history shared by owner-direct and standby runs.
  // Real HTTP error + durable membership + runHost purge expose that data loss.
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
    const host = createRemoteAgentHost({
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

      // Recovery at the same approval retains the native ID. A confirmed new
      // approval still purges it before installing any new-generation grants.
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
  // Unit: 4505570024. Real preparation + delegation; switch after the first
  // installed assignment or during cleanup, beyond the HTTP wrapper's guard.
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
  // Unit: 4505570030. Production durable ledger and publisher, real pending
  // local cleanup and executor ACKs, rather than a mocked readiness boolean.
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
  // #9501 unit: publish the executor's effective window using the existing wire
  // field; prior coverage only had a default and missed advanced-settings overrides.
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
  // Unit: publishShareAvailability must satisfy the server's same-(kind,id)
  // definition contract during additive catalog rollouts. Existing fixtures had
  // only one executor and missed default/optional-description drift. Fake peers.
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
    // A third, older description must not hide a disagreement between two newer ones.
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
  // #10826 / server-channel-review: the provider + three capability reads must
  // share one in-flight HTTP download. Existing projection tests read serially.
  // Unit: four concurrent public reads; neither settled results nor old grants survive a refresh.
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
  // Production projection and consumers, with only HTTP/IPC transport replaced.
  // A populated cloud catalog must survive the existing remote permission filters.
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
  // Unit: periodic publish / usage-read / usage-report retried 404/400 every 60s
  // without backoff and starved healthy shares. Real serverApiFetch decoding +
  // fake timers cover the 1m→30m curve, single WARN, healthy isolation & recovery.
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
      // 1st failure emits WARN once from serverApiFetch + once from publisher.
      const initialWarnCount = f.log.warn.mock.calls.length;
      expect(initialWarnCount).toBe(2);

      // Immediate retry inside 1m window skips failing share, keeps healthy share fresh.
      await publishShareAvailability([failing, healthy]);
      expect(failingCalls()).toBe(callsPerAttempt);
      expect(healthyPublishCalls()).toBe(2);

      // Walk the full 1m → 2m → 4m → 8m → 16m → 30m cap schedule.
      const delays = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];
      for (let i = 0; i < delays.length; i++) {
        advance(delays[i] - 1_000);
        await publishShareAvailability([failing]);
        expect(failingCalls()).toBe((i + 1) * callsPerAttempt);
        advance(1_000);
        await publishShareAvailability([failing]);
        expect(failingCalls()).toBe((i + 2) * callsPerAttempt);
      }
      // Repeat probes with the same failure kind must not emit extra WARNs.
      expect(f.log.warn).toHaveBeenCalledTimes(initialWarnCount);
      expect(f.log.debug).toHaveBeenCalled();

      // Still capped at 30m on subsequent attempt.
      advance(1_800_000 - 1_000);
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt);
      advance(1_000);
      recovered = true;
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt + 2);
      // Recovery clears backoff immediately.
      await publishShareAvailability([failing]);
      expect(failingCalls()).toBe((delays.length + 1) * callsPerAttempt + 4);
    } finally { vi.useRealTimers(); }
  });
  // Unit: revocation and substantive local policy edits cannot be trapped behind
  // a prior 400 payload rejection, and explicit disable stays fail-closed.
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
      // Still backed off while locally enabled.
      await publishShareAvailability([owned]);
      expect(f.request).toHaveBeenCalledTimes(2);

      // Disabling remote control locally bypasses bad_request backoff to publish empty policy.
      f.remote = false;
      f.request.mockImplementation(async (url: string) => url.endsWith('/policy') ? { revision: 5, executors: [] } : { revision: 6 });
      await publishShareAvailability([owned]);
      expect(f.request).toHaveBeenCalledTimes(4);
      const published = f.request.mock.calls.findLast(([url]) => String(url).endsWith('/publish'))![1].body.policy;
      expect(published).toMatchObject({ executors: [], members: [], allowFast: false });

      // Policy change reset clears only bad_request, leaving a separate not_found share backed off.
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

      // Clock step backward does not trap backoff past its window.
      vi.setSystemTime(new Date('2026-11-29T23:00:00Z'));
      f.request.mockClear();
      await publishShareAvailability([missingShare]);
      expect(f.request.mock.calls.some(([url]) => String(url).includes('/missing-share/'))).toBe(true);

      // Transient 500 is never swallowed into backoff.
      resetAllStandbySyncBackoff();
      f.request.mockRejectedValueOnce(Object.assign(new Error('server error'), { statusCode: 500, code: 'HTTP_500' }));
      await expect(publishShareAvailability([owned])).rejects.toThrow('server error');

      // Explicit disable when source is missing/suspended stays fail-closed even on 404.
      resetAllStandbySyncBackoff();
      f.request.mockImplementation(async (url: string) => {
        if (url.endsWith('/policy')) return { revision: 5, executors: [] };
        if (url.endsWith('/disable')) throw Object.assign(new Error('gone'), { statusCode: 404, code: 'NOT_FOUND' });
        return {};
      });
      await expect(publishShareAvailability([{ ...owned, providerId: 'missing-provider' } as ProviderShareOwned])).rejects.toThrow('gone');
    } finally { vi.useRealTimers(); }
  });
  // Unit: standby usage import/report must back off 404/400 independently per
  // share/entry so a stale share never blocks healthy standby usage delivery.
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

      // Flush two pending outbox entries: first fails with 404, second must still deliver.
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
      // Immediate second flush skips cooled-down stale-share and does not resend sent good-share.
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report'))).toHaveLength(1);
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/good-share/usage-report'))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  // Unit: PR #14086 review — page-2 failure must escalate backoff instead of
  // resetting on page-1 success; a >356 failing backlog must not evict active
  // backoff entries or starve a trailing healthy share.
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
      // Failure #1 (1m backoff): page 1 succeeds, page 2 returns 400.
      await importStandbyUsage('paged');
      const pageReads = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/paged/usage-read')).length;
      expect(pageReads()).toBe(2);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      // After 60s -> Failure #2 escalates to 120s (not reset to 60s by page 1!).
      clock += 60_000; vi.setSystemTime(clock);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(4);
      expect(f.log.warn.mock.calls.length).toBe(warnsAfterFirst);
      // At +60s inside the 120s window, must still be skipped!
      clock += 60_000; vi.setSystemTime(clock);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(4);
      // At +120s, recovery completes all pages and clears backoff.
      clock += 60_000; vi.setSystemTime(clock);
      page2Fails = false;
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(6);
      await importStandbyUsage('paged');
      expect(pageReads()).toBe(8);

      // Seed 360 failing outbox entries for stale-share + 1 trailing healthy entry for good-share.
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
      // Pass 1 delivers good-share immediately despite 360 stale-share entries ahead of it.
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/good-share/usage-report'))).toHaveLength(1);
      // Four more passes cool down all 360 stale entries without evicting earlier ones.
      for (let pass = 0; pass < 4; pass++) await flushStandbyUsage();
      const staleCallsAfterDrain = f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report')).length;
      expect(staleCallsAfterDrain).toBe(360);
      // An immediate next pass must make ZERO requests (no eviction-induced retry storm).
      await flushStandbyUsage();
      expect(f.netFetch.mock.calls.filter(([url]) => String(url).includes('/stale-share/usage-report'))).toHaveLength(360);
    } finally { vi.useRealTimers(); }
  });
  // Unit: server-channel-review / follow-up to #14086. #14086 filtered native
  // Agent-Net shares in queueAvailabilityPublish, but direct executor admission
  // (prepareShareAvailability / refreshStandbyGuests) and direct publish/usage
  // callers still hit legacy /api/device-link/provider-shares/availability/* and 404.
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

  // Unit: read-only availability actions recover from a single transient gateway 502,
  // while mutating actions (allocate encountering plain 502) and read-only actions
  // encountering structured app 503 (SERVICE_UNAVAILABLE) are tested independently and never retry.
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

      // Mutating action + plain gateway 502: independently guards the write no-retry boundary.
      f.netFetch.mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }));
      const allocatePending = allocateShareAvailability('share', 'session-1', 'codex', 'allowed').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await allocatePending).toMatchObject({ statusCode: 502 });
      expect(f.netFetch).toHaveBeenCalledTimes(3);

      // Read-only action + structured application 503: independently guards the app-503 no-retry boundary.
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

  // Unit (G3): publishShareAvailability used to rewrite identical policies every
  // 60s and abort the loop on 409 without retry or backoff. Minimal input: one
  // share with server-returned revision, transient CAS 409, and persistent 409.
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

      // Unchanged policy at the same server revision skips /publish and rememberAvailabilityShare.
      f.request.mockClear();
      f.remember.mockClear();
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
      ]);
      expect(f.remember).not.toHaveBeenCalled();

      // External server revision bump (e.g. disable) invalidates dedupe and republishes.
      revision = 9;
      f.request.mockClear();
      await publishShareAvailability([owned]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/share/policy',
        '/api/device-link/provider-shares/availability/share/publish',
      ]);

      // Transient CAS 409: server advances revision between /policy and /publish -> retries once with fresh revision and succeeds.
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

      // Persistent 409 (same revision on re-read): backs off without a redundant second publish and does not block healthy shares.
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

      // Inside 1m backoff window, conflicting share is skipped while local revocation (!enabledLocally) bypasses 409 backoff once.
      f.request.mockClear();
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      f.remote = false;
      f.request.mockImplementation(async (reqPath: string) => {
        if (reqPath.endsWith('/policy')) return { revision: 20, executors: [] };
        throw Object.assign(new Error('disabled conflict'), { statusCode: 409, code: 'HTTP_409' });
      });
      await publishShareAvailability([conflicting]);
      expect(f.request.mock.calls.filter(([p]) => String(p).endsWith('/publish'))).toHaveLength(1);

      // Repeated disabled-mode 409 must obey exponential backoff rather than bypassing every minute.
      f.request.mockClear();
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      vi.setSystemTime(new Date('2026-12-01T00:00:59Z'));
      await publishShareAvailability([conflicting]);
      expect(f.request).not.toHaveBeenCalled();
      vi.setSystemTime(new Date('2026-12-01T00:01:00Z'));
      f.request.mockImplementation(async (reqPath: string) => reqPath.endsWith('/policy') ? { revision: 20, executors: [] } : { revision: 21 });
      await publishShareAvailability([conflicting]);
      expect(f.request.mock.calls.map(([p]) => p)).toEqual([
        '/api/device-link/provider-shares/availability/conflict-share/policy',
        '/api/device-link/provider-shares/availability/conflict-share/publish',
      ]);
    } finally { vi.useRealTimers(); }
  });

  // Unit (G3 review P1): direct/linked-share delegation must fail closed on
  // persisted pendingCleanup or unreadable standby-members file, and a dormant
  // standby fence must prevent locallyProvenProviderShareDelegation from skipping
  // foreground prepareShareAvailability / reapproval cleanup on open.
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

    // 1) pendingCleanup === true blocks direct delegation installation and access.
    fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 2, pendingCleanup: true } } }));
    await expect(realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false))
      .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();
    expect(realDelegation.locallyProvenProviderShareDelegation(peer)).toBe(false);

    // 2) Unreadable standby-members file also fails closed for direct delegation.
    fs.writeFileSync(memberFile, '{corrupted');
    await expect(realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false))
      .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();

    // 3) Clean dormant fence allows direct lease installation, keeps
    // locallyProvenProviderShareDelegation false so open still runs prepareShareAvailability,
    // and fails closed if reapproval cleanup fails with EBUSY (even when caller catches prepare).
    fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
    await realDelegation.applyProviderShareDelegation('owner-pc', grant, approve, false);
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toMatchObject({ shareId: 'share', memberId: 'member' });
    expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(true);
    expect(realDelegation.locallyProvenProviderShareDelegation(peer)).toBe(false);

    realGuests.configureStandbyGuestCleanup(async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    f.request.mockResolvedValueOnce({ joinedAt: 2, assignments: [] });
    try { await prepareShareAvailability(peer); } catch { /* dispatch open catches prepare errors */ }
    expect(realDelegation.delegatedProviderShareGuestAccess(peer)).toBeNull();
    expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(false);
  });

  // Unit (G3): locally disabled shares (no provider group or remote disabled)
  // used to poll policy/publish/usage-read every 60s or 30m forever. Minimal input:
  // one share with f.group = undefined hitting 404, then re-enabling the group.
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

    // Converged disabled: repeated ticks send zero policy/usage-read requests.
    f.request.mockClear();
    await publishShareAvailability([owned]);
    await importStandbyUsage(owned.shareId);
    expect(f.request).not.toHaveBeenCalled();

    // Re-enabling a provider group immediately clears convergence and resumes sync.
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

  // 依据：PR #14634 第六轮复审 P2 回归（离线分享备用目录 HTTP 网关错误退避重试期间停用插件，重试发包前必须拦截且不再调用传输层）。
  // 覆盖缺口：此前 readShareAvailabilityCatalog 未将插件 preSend 传入 shareAvailabilityRequest 的 baseUrl 动态钩子。
  // 最小失败输入（unit）：首次目录 HTTP 返回 503 进入退避等待，等待期间撤销 preSend，推进计时器后断言 net.fetch 仅被调用 1 次。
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
      // Plugin permission is revoked while serverApiFetch is waiting in transient gateway retry backoff.
      authorized = false;
      await vi.advanceTimersByTimeAsync(10_000);

      await rejection;
      expect(f.netFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Unit (server-channel-review / sh-prod 404 polling): foreground link-open and
  // task-open callers hit /prepare on every retry and every V1 direct task open
  // without backoff, plain HTTP_404 skipped standby lease invalidation / lookup
  // null fallback, and encrypted-only mode still hit legacy availability endpoints.
  it('backs off opportunistic prepare probes, skips direct task leases without a fence, handles HTTP_404, and respects encrypted-only mode', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    f.self = 'standby';
    f.request.mockImplementation(realApi.serverApiFetch);
    f.invalidate.mockImplementation(realDelegation.invalidateProviderShareDelegation);
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const prepareCalls = () => f.netFetch.mock.calls.filter(([url]) => String(url).includes('/share/prepare')).length;
    try {
      // 1) Opportunistic probe on plain HTTP 404 (without NOT_FOUND business code) backs off 1m -> 2m and suppresses repeat WARNs.
      f.netFetch.mockImplementation(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404, code: 'HTTP_404' });
      expect(prepareCalls()).toBe(1);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      // Inside 1m backoff window: repeated link-open / open probes send zero HTTP requests.
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      await prepareShareAvailability(peer, { opportunistic: true, sessionId: 'other-task' });
      expect(prepareCalls()).toBe(1);

      // At 1m boundary: second probe fails and escalates to 2m without extra WARNs.
      vi.setSystemTime(new Date('2026-12-03T00:01:00Z'));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(2);
      expect(f.log.warn.mock.calls.length).toBe(warnsAfterFirst);
      vi.setSystemTime(new Date('2026-12-03T00:02:59Z'));
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      expect(prepareCalls()).toBe(2);

      // 2) Non-opportunistic prepare (active standby lease recheck) still probes live and invalidates on plain HTTP_404.
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'standby-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 }), true);
      f.leases = realDelegation.delegatedProviderShareLeases();
      await expect(prepareShareAvailability(peer)).rejects.toMatchObject({ statusCode: 404, code: 'HTTP_404' });
      expect(prepareCalls()).toBe(3);
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'standby-task')).toBe(false);
      await expect(lookupShareAvailability('share', 'standby-task')).resolves.toBeNull();

      // 3) Valid direct non-availability lease skips opportunistic /prepare for that session (or link-open)
      // when no legacy standby fence exists, but still probes unleased sessions or when a clean fence exists.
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
      // Unleased second task still probes once.
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, sessionId: 'second-task' })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(1);
      // Dormant clean legacy fence forces live probe on first open despite direct lease.
      resetAllStandbySyncBackoff();
      fs.writeFileSync(path.join(f.root, 'provider-share-standby-members.json'), JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, sessionId: 'direct-task' })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(2);

      // 4) Remote control off skips opportunistic prepare; encrypted-only mode skips all legacy availability sync/probes.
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

  // Unit (provider-sharing-direct-execution / reapproval fence): a guest with a
  // dormant clean standby fence that previously entered opportunistic /prepare
  // backoff without leases must bypass backoff once a direct lease arrives, so
  // member reapproval still triggers reconcileStandbyGuest and fails closed if
  // cleanup fails with EBUSY. Minimal failing input: clean fence + 404 backoff +
  // direct lease within the 1m backoff window + joinedAt bump with EBUSY cleanup.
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
      // 1) Dormant clean fence with no leases hits 404 -> enters 1m backoff and skips repeat link-open probes.
      fs.writeFileSync(memberFile, JSON.stringify({ members: { [peer]: { joinedAt: 1 } } }));
      f.netFetch.mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }));
      await expect(prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true })).rejects.toMatchObject({ statusCode: 404 });
      expect(prepareCalls()).toBe(1);
      await prepareShareAvailability(peer, { opportunistic: true, forLinkOpen: true });
      expect(prepareCalls()).toBe(1);

      // 2) Still inside the 1m backoff window (+10s), O grants a direct non-availability lease.
      vi.setSystemTime(new Date('2026-12-03T00:00:10Z'));
      await realDelegation.applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'direct-task', providerId: 'local', model: 'allowed', generation: 'generation',
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation: 'generation', expiresAt: Date.now() + 60_000 }), false);
      f.leases = realDelegation.delegatedProviderShareLeases();
      expect(realDelegation.delegatedProviderShareSessionAllowed(peer, 'direct-task')).toBe(true);

      // 3) Opportunistic prepare on open MUST bypass backoff, verify joinedAt live, persist pendingCleanup, and fail closed.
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

  // 依据：sh-prod SLS 实测 `/availability/:shareId/catalog` 6h 产生 1,941 次 404（占全部 availability 404 的 33%），
  // PR #15083 遗漏了 catalog 入口的退避、路由阻断与 404 expectedErrors 降噪。
  // 覆盖缺口：此前 readShareAvailabilityCatalog 仅对 in-flight 去重，404 结束后立即删除并无退避/路由门禁。
  // 最小失败输入（unit）：真实 readShareAvailabilityCatalog + serverApiFetch 对 404 连续请求、preSend 取消、
  // 401/500 透传、scope/epoch/reset 恢复以及 Agent-Net/仅加密模式路由阻断。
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
      // 1) First 404 (plain HTTP_404) enters 1m -> 2m -> ... -> 30m cap backoff; concurrent callers coalesce into 1 hit.
      f.netFetch.mockImplementation(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      const burst = await Promise.allSettled([
        readShareAvailabilityCatalog('share'),
        readShareAvailabilityCatalog('share'),
      ]);
      expect(burst.every(entry => entry.status === 'rejected')).toBe(true);
      expect(catalogCalls()).toBe(1);
      const warnsAfterFirst = f.log.warn.mock.calls.length;
      expect(warnsAfterFirst).toBeGreaterThan(0);

      // Inside 1m window: both coalesced and preSend callers short-circuit with terminal 404 ServerApiError and zero HTTP requests.
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      await expect(readShareAvailabilityCatalog('share', { preSend: () => {} })).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      expect(catalogCalls()).toBe(1);
      // Caller preSend cancellation still executes at entry before backoff short-circuit.
      await expect(readShareAvailabilityCatalog('share', {
        preSend: () => { throw new Error('CALLER_CANCELLED'); },
      })).rejects.toThrow('CALLER_CANCELLED');
      expect(catalogCalls()).toBe(1);

      // Walk 1m -> 2m -> 4m -> 8m -> 16m -> 30m cap; repeat probes pass expectedErrors so zero extra WARNs are emitted.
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

      // Recovery after backoff window immediately clears backoff.
      advance(1_800_000);
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(delays.length + 3);

      // 2) Non-404 errors (401 denial, 500 transient) are never swallowed into backoff.
      f.netFetch.mockClear();
      f.netFetch.mockResolvedValueOnce(Response.json({ code: 'UNAUTHORIZED', message: 'denied' }, { status: 401 }));
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 401 });
      f.netFetch.mockResolvedValueOnce(Response.json({ code: 'INTERNAL_ERROR', message: 'boom' }, { status: 500 }));
      await expect(readShareAvailabilityCatalog('share')).rejects.toMatchObject({ statusCode: 500 });
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(3);

      // 3) Scope boundaries (account, endpoint, epoch, generation) and explicit resets immediately bypass/clear backoff.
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

      // 4) Route guard blocks Agent-Net shares and same-region shares in encrypted-only mode without HTTP traffic,
      // while still allowing non-Agent-Net cross-region shares.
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

      // 5) Cross-region 409 CONFLICT (PRECONDITION_FAILED with preserved statusCode 409 from peerRequest)
      // enters 1m backoff, short-circuits inside window, and forwards expectedErrors=[{ status: 409 }] on next probe.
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

      // 6) In-flight pre-reset catalog read is fenced: after resetStandbyCatalogBackoff, a new caller does NOT reuse
      // the stale in-flight promise, and a late pre-reset 404 does NOT reinstall backoff.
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

      // Stale 404 settled after reset must NOT have reinstalled backoff.
      f.netFetch.mockResolvedValueOnce(Response.json(catalogPayload));
      expect((await readShareAvailabilityCatalog('share')).providers[0].id).toBe('group');
      expect(catalogCalls()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
