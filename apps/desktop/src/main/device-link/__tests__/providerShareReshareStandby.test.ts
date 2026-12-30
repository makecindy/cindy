import { beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { providerShareGuestPeer } from '@cindy/device-link';
import { reshareKeyFor } from '../../remote-agent/host/groupRelay.js';
import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import { acceptShareAvailability, beginShareAvailabilityTurn, prepareShareAvailability } from '../providerShareAvailability.js';
import {
  clearProviderShareDelegations, delegatedProviderShareGuestAccess, delegatedProviderShareModelAllowed,
  delegatedProviderShareReceiptAuthority, delegatedProviderShareSessionAllowed, delegatedProviderShareTaskAccess, revokeStandbyReshares,
} from '../providerShareDelegatedAccess.js';

const f = vi.hoisted(() => ({
  request: vi.fn(), receive: vi.fn(), approvals: vi.fn(), owned: true, limit: true, model: true, member: 'active',
  revoked: [] as string[], joinedAt: 1000,
}));
vi.mock('../providerShareAvailabilityTransport.js', () => ({ shareAvailabilityRequest: f.request, disableShareAvailability: vi.fn() }));
vi.mock('../providerShareCrossRegion.js', () => ({ isCrossRegionShare: () => false }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({}));
vi.mock('../../provider-group/runtime.js', () => ({}));
vi.mock('../providerShareGuest.js', () => ({}));
vi.mock('../providerShareAvailabilityGuests.js', () => ({
  reconcileStandbyGuest: async () => {}, standbyGuestFenceState: () => 'clean',
}));
vi.mock('../providerShareAvailabilityPolicy.js', () => ({}));
vi.mock('../providerShareReshareStore.js', () => ({ listProviderShareReshares: f.approvals }));
vi.mock('../providerShareBudgetRuntime.js', () => ({ ownerTokenLimitAllows: () => f.limit }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'executor' }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://example.invalid' }));
vi.mock('../../serverApiClient.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => () => {} }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'account' }));
vi.mock('../../provider-group/store.js', () => ({}));
vi.mock('../../provider-group/fastPolicyStore.js', () => ({ groupFastPolicyStore: { receive: f.receive, requireOrigin: vi.fn() } }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true }));
vi.mock('../providerShareUsageStore.js', () => ({}));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: {
  allowsDelegatedExecution: (provider: string, model: string, member: string) =>
    f.model && provider === 'local' && model === 'allowed' && member === 'pool-member',
} }));
vi.mock('../agentNetSharing.js', () => ({}));
vi.mock('../agentNetLinkedShares.js', () => ({}));
vi.mock('../remoteControlAccess.js', () => ({}));
vi.mock('../settings-store.desktop.js', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: f.revoked }),
}));
vi.mock('../providerShareApi.js', () => ({
  providerShareOwnerKey: () => 'owner', isAgentNetProviderShare: () => false, isLegacyProviderShareAvailabilityAllowed: () => true,
}));
vi.mock('../../maker-host/subscription-fast-policy.js', () => ({ notifySubscriptionFastPolicyChanged: async () => {} }));
vi.mock('../providerShareHost.js', () => ({
  ownedProviderShareGuestAccess: (peer: string) => f.owned && [upstream, otherUpstream].includes(peer) ? { providerId: 'local' } : null,
  getProviderShareHostLoadedSnapshot: () => ['upstream', 'other'].map(shareId => ({ shareId, members: [{
    memberId: 'pool-member', status: f.member, joinedAt: new Date(f.joinedAt).toISOString(),
  }] })),
}));

const upstream = providerShareGuestPeer('upstream', 'pool-member', 'pool-pc');
const otherUpstream = providerShareGuestPeer('other', 'pool-member', 'pool-pc');
const downstream = providerShareGuestPeer('pool', 'visitor', 'guest');
const approval = { shareId: 'upstream', memberId: 'pool-member', deviceId: 'pool-pc', key: reshareKeyFor('pool', 'visitor'),
  state: 'approved', requestedAt: 1500 };
beforeEach(() => {
  clearProviderShareDelegations();
  f.owned = f.limit = f.model = true;
  f.member = 'active';
  f.joinedAt = 1000;
  f.revoked = [];
  f.approvals.mockReset().mockReturnValue([approval]);
  f.receive.mockReset();
  f.request.mockReset().mockResolvedValue(preparation());
});

function preparation() {
  return {
    joinedAt: 2000, ownerDeviceId: 'pool-pc', groupProviderId: 'group', allowFast: true, revision: 5,
    assignments: [{
      shareId: 'pool', memberId: 'visitor', guestDeviceId: 'guest', executorDeviceId: 'executor',
      providerId: 'local', sessionId: 'task', model: 'allowed', kind: 'codex', generation: 'lease', expiresAt: Date.now() + 60_000,
      reshare: { shareId: 'upstream', memberId: 'pool-member', joinedAt: 1000 },
    }],
  };
}

it('accepts only the approved model, agent and session and attributes both sides of the share', async () => {
  await prepareShareAvailability(downstream);
  expect(delegatedProviderShareGuestAccess(downstream)).toEqual({ providerId: 'local', shareId: 'pool', memberId: 'visitor' });
  expect(delegatedProviderShareSessionAllowed(downstream, 'task', 'codex')).toBe(true);
  expect(delegatedProviderShareSessionAllowed(downstream, 'task', 'pi')).toBe(false);
  expect(delegatedProviderShareModelAllowed(downstream, 'allowed', 'task')).toBe(true);
  expect(delegatedProviderShareModelAllowed(downstream, 'hidden', 'task')).toBe(false);
  expect(delegatedProviderShareModelAllowed(downstream, 'allowed', 'other')).toBe(false);
  expect(f.receive.mock.calls[0][1].allowFast).toBe(false);
  await acceptShareAvailability(downstream, 'task');
  const capture = vi.fn();
  await beginShareAvailabilityTurn(downstream, 'task', 'turn', capture);
  await capture.mock.calls[0][0]();
  expect(f.request.mock.calls.map(([, action]) => action)).toEqual(['prepare', 'accept', 'accept', 'complete']);
  expect(revokeStandbyReshares(peer => peer === upstream, 'unrelated').size).toBe(0);
  expect(revokeStandbyReshares(peer => peer === upstream, approval.key)).toEqual(new Map([[downstream, new Set(['task'])]]));
  expect(delegatedProviderShareGuestAccess(downstream)).toBeNull();
  expect(delegatedProviderShareReceiptAuthority(downstream, 'task')).toMatchObject({ upstream, availability: true });
});

it.each(['withdrawn', 'old approval', 'different recipient', 'paused', 'rejoined', 'model', 'limit', 'device', 'owner'])(
  'rejects a stale placement locally after %s even before the next server refresh', async reason => {
    await prepareShareAvailability(downstream);
    expect(delegatedProviderShareSessionAllowed(downstream, 'task')).toBe(true);
    if (reason === 'withdrawn') f.approvals.mockReturnValue([]);
    if (reason === 'old approval') f.approvals.mockReturnValue([{ ...approval, requestedAt: 999 }]);
    if (reason === 'different recipient') f.approvals.mockReturnValue([{ ...approval, key: reshareKeyFor('pool', 'other') }]);
    if (reason === 'paused') f.member = 'paused';
    if (reason === 'rejoined') f.joinedAt++;
    if (reason === 'model') f.model = false;
    if (reason === 'limit') f.limit = false;
    if (reason === 'device') f.revoked = [upstream];
    if (reason === 'owner') f.owned = false;
    expect(delegatedProviderShareGuestAccess(downstream)).toBeNull();
    await expect(beginShareAvailabilityTurn(downstream, 'task', 'turn', vi.fn())).rejects.toThrow('ACCESS_REVOKED');
    await prepareShareAvailability(downstream);
    expect(delegatedProviderShareSessionAllowed(downstream, 'task')).toBe(false);
    expect(f.request.mock.calls.map(([, action]) => action)).toEqual(['prepare', 'prepare']);
  },
);

it('keeps a concurrent guest session running when only the other upstream share is revoked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-reshare-'));
  const send = vi.fn(async () => {});
  const stops: Array<() => void> = [];
  const host = createRemoteAgentHost({
    runsRoot: root, isAgentAvailable: () => true, checkHostedReserve: async () => 'ok',
    captureOwner: () => 'executor', isOwnerCurrent: scope => scope === 'executor',
    controllerTrust: () => 'guest', isControllerAuthorized: peer => !!delegatedProviderShareGuestAccess(peer),
    providerAccess: {
      resolve: async (_kind, model, _providerId, peer, session) => delegatedProviderShareModelAllowed(peer, model, session) ? 'local' : null,
      isAllowed: (id, peer, model, session) => id === 'local' && delegatedProviderShareModelAllowed(peer, model ?? '', session),
    },
    bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: ['allowed'], release: () => {} }),
    directGuestExecution: {
      ownerScope: () => 'executor', sessionAllowed: delegatedProviderShareSessionAllowed,
      sessionDelegated: (peer, session) => !!delegatedProviderShareTaskAccess(peer, session),
      prepareDelegatedOpen: peer => prepareShareAvailability(peer), acceptDelegated: acceptShareAvailability,
      beginDelegatedTurn: beginShareAvailabilityTurn, allocate: async () => null, status: () => {},
      release: async () => {}, switch: async () => ({}), usage: () => {}, delegate: async () => false, forget: () => true,
    },
    startHosted: async input => {
      const stopped = Promise.withResolvers<void>();
      stops.push(stopped.resolve);
      return {
        id: randomUUID(), agentKind: input.kind, model: input.options.model, send, steer: async () => {}, setModel: async () => {},
        events: async function* () { await stopped.promise; }, abort: async () => {}, close: async () => { stopped.resolve(); },
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }), setInteractionResolver() {},
      };
    },
  });
  async function open(sessionId: string) {
    const runId = randomUUID();
    await host.handle(downstream, { op: 'open', runId, agentKind: 'codex', payload: { json: {
      sessionId, virtualWorkspace: true, options: { model: 'allowed', providerId: 'group' },
      workspace: { workingDir: '/guest/project', platform: 'linux', shell: 'bash' },
      projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
    } } });
    await vi.waitFor(async () => {
      const poll = await host.handle(downstream, { op: 'poll', runs: [{ runId, cursor: 0 }], waitMs: 0 }) as { runs: Array<{ data?: string }> };
      expect(Buffer.from(poll.runs[0]?.data ?? '', 'base64').toString('utf8')).toContain('"t":"started"');
    }, { timeout: 10_000 });
    return () => host.handle(downstream, { op: 'call', runId, callId: randomUUID(), method: 'send',
      payload: { json: [{ content: 'hello', attachments: [] }] } });
  }
  try {
    const prepared = preparation();
    const first = prepared.assignments[0];
    prepared.assignments.push({ ...first, sessionId: 'other-task', generation: 'other-lease',
      reshare: { ...first.reshare, shareId: 'other' } });
    const otherApproval = { ...approval, shareId: 'other' };
    f.request.mockResolvedValue(prepared);
    f.approvals.mockReturnValue([approval, otherApproval]);
    await prepareShareAvailability(downstream);
    const dispatch = await open('task');
    await dispatch();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(f.request.mock.calls.map(([, action]) => action)).toEqual(['prepare', 'prepare', 'accept', 'accept', 'complete']);
    const otherDispatch = await open('other-task');
    expect(host.runCount()).toBe(2);
    f.approvals.mockReturnValue([otherApproval]);
    const sessions = revokeStandbyReshares(peer => peer === upstream, approval.key);
    expect(sessions).toEqual(new Map([[downstream, new Set(['task'])]]));
    await host.abortSessions(sessions);
    expect(host.runCount()).toBe(1);
    await expect(dispatch()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    await otherDispatch();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    f.approvals.mockReturnValue([]);
    await expect(otherDispatch()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    for (const stop of stops) stop();
    await host.dispose();
    await rm(root, { force: true, recursive: true });
  }
});
