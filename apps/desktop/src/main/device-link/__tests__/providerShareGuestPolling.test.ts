import { remoteSendFailureOf } from '../../remote-agent/sendDiagnostics';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer, type ProviderShareReceived, type ProviderShareRequestState } from '@cindy/device-link';
import { ExecutorGate } from '../../remote-agent/executor/gate';
import { ExecutorWorkspace } from '../../remote-agent/executor/workspace';
import { providerShareApi as api } from '../providerShareApi';
import * as prefs from '../providerShareGuestPrefs';
import * as continuity from '../providerMetadataContinuity';
import * as guest from '../providerShareGuest';

const state = vi.hoisted(() => ({
  authenticated: true,
  listed: [] as unknown[],
  listCalls: [] as number[],
  requests: new Map<string, ProviderShareRequestState['status'][]>(),
  requestReads: [] as string[],
  crossReceived: [] as ProviderShareReceived[],
  credentialConsentSkipped: false,
  consentInfo: vi.fn(),
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'cloud:owner:1',
  getDataOwnerLifetime: () => 0,
  isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: state.authenticated }),
  getActiveAuthRealm: () => 'global',
}));
vi.mock('../../logger.js', () => ({
  createLogger: (scope: string) => ({
    warn: vi.fn(), info: scope === 'provider-share:guest' ? state.consentInfo : vi.fn(), debug: vi.fn(),
  }),
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://device-link.test' }));
vi.mock('../providerShareApi.js', () => {
  const request = (requestId: string, status: ProviderShareRequestState['status']): ProviderShareRequestState =>
    ({ requestId, status, pairingCode: '1234', expiresAt: '2099-01-01T00:00:00.000Z' });
  return {
    providerShareApi: {
      listReceived: vi.fn(async () => {
        state.listCalls.push(Date.now());
        const next = state.listed.length > 1 ? state.listed.shift() : state.listed[0];
        if (next instanceof Error) throw next;
        return next ?? [];
      }),
      preview: vi.fn(async () => null),
      sendRequest: vi.fn(async (invitation: string) => request(invitation, 'pending')),
      getRequest: vi.fn(async (requestId: string) => {
        state.requestReads.push(requestId);
        return request(requestId, state.requests.get(requestId)?.shift() ?? 'pending');
      }),
      withdraw: vi.fn(async () => undefined),
      leave: vi.fn(async () => undefined),
    },
    fetchIdentityCard: vi.fn(async () => 'card'),
    sha256Hex: (value: string) => value,
    providerShareOwnerKey: () => 'cloud:owner:1',
    providerShareHiddenByEncryptedOnly: () => false,
    resolveAgentNetProviderShareLink: () => null,
  };
});
vi.mock('../providerShareCrossRegion.js', () => ({
  crossRegionGetRequest: vi.fn(), crossRegionLeave: vi.fn(async () => false), crossRegionOfIntent: vi.fn(async () => null),
  crossRegionPreview: vi.fn(), crossRegionSendRequest: vi.fn(), crossRegionWithdraw: vi.fn(),
  getCrossRegionReceived: () => state.crossReceived, isCrossRegionShareListUnavailable: () => false,
  hasUnconfirmedCrossRegionReceivedList: () => false, getMembershipConfirmedCrossRegionReceivedRegions: () => [],
  getUnavailableCrossRegionShareIds: () => [], getConfirmedCrossRegionRegionBudgets: () => ({}),
  getConfirmedCrossRegionReceivedRegions: () => ['cn'], isCrossRegionReceivedComplete: () => true,
  isCrossRegionReceivedReady: () => true, ensureCrossRegionReceivedForFavorites: vi.fn(),
  refreshProviderShareCrossRegion: vi.fn(), retryCrossRegionReceivedForShare: vi.fn(),
  restoreCrossRegionReceivedForRemoteGroup: vi.fn(async () => undefined), waitForCrossRegionReceived: vi.fn(async () => true),
  startProviderShareCrossRegion: vi.fn(), stopProviderShareCrossRegion: vi.fn(),
}));
vi.mock('../providerShareGuestPrefs.js', () => {
  const removal = vi.fn(async () => undefined);
  return {
    captureProviderShareGuestPrefsRemoval: vi.fn(() => removal),
    isProviderShareCredentialConsentSkipped: () => state.credentialConsentSkipped,
    pruneProviderShareGuestPrefs: vi.fn(),
  };
});
vi.mock('../providerMetadataContinuity.js', () => ({ invalidateProviderMetadataContinuity: vi.fn() }));
vi.mock('../providerShareAvailabilityBackoff.js', () => ({ resetStandbyCatalogBackoff: vi.fn() }));
vi.mock('../agentNetSharing.js', () => ({ hasAgentNetProviderGuestRoute: () => false }));

const share = (memberId: string, shareId = 'share-1'): ProviderShareReceived => ({
  shareId, memberId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'owner-mac',
  deviceName: 'Owner Mac', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status: 'active',
  hostOnline: true, hostCapable: true,
});
const failure = () => Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' });

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: 1_000_000 });
  state.authenticated = true;
  state.listed = [];
  state.listCalls = [];
  state.requests.clear();
  state.requestReads = [];
  state.crossReceived = [];
  state.credentialConsentSkipped = false;
});

describe('received share credential consent at remote startup', () => {
  const row = share('synthetic-private-member', 'share-fixture-for-consent');
  const target = `share:${row.shareId}`;
  const diagnostic = 'shared provider credential consent skip declined';
  const credentialRead = { kind: 'read' as const, path: path.join(os.tmpdir(), '.env') };

  function gateForStartup() {
    return new ExecutorGate(new ExecutorWorkspace({ workingDir: os.tmpdir() }), 'full', Date.now, {
      confirmCredentials: () => guest.skipsReceivedShareCredentialConsent(target) !== true,
    });
  }

  it('requires consent before the runtime starts and until the first directory response confirms the share', async () => {
    state.credentialConsentSkipped = true;
    const gate = gateForStartup();
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);

    const response = Promise.withResolvers<ProviderShareReceived[]>();
    vi.mocked(api.listReceived).mockImplementationOnce(() => response.promise);
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    response.resolve([row]);
    await guest.refreshReceivedShares('initial-list');

    expect(gate.needsCredentialConsent(credentialRead)).toBe(false);
    expect(state.consentInfo.mock.calls).toEqual([
      [diagnostic, { shareRef: 'share-fi', reason: 'not-current' }],
      [diagnostic, { shareRef: 'share-fi', reason: 'share-not-found' }],
    ]);
  });

  it('can resolve a retained trusted share while requiring consent and limiting the diagnostic to once per 30 seconds', async () => {
    state.credentialConsentSkipped = true;
    state.listed = [[row]];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await guest.refreshReceivedShares('initial-list');
    expect(gateForStartup().needsCredentialConsent(credentialRead)).toBe(false);

    state.listed = [Object.assign([row], { retainedShareIds: [row.shareId], authorityIncomplete: true as const })];
    await guest.refreshReceivedShares('retained-list');
    await expect(guest.resolveRemoteAgentTargetWhenReady(target)).resolves.toBe(providerShareHostPeer(row.shareId, row.hostDeviceId));
    const gate = gateForStartup();
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    expect(state.consentInfo.mock.calls).toEqual([[diagnostic, { shareRef: 'share-fi', reason: 'retained' }]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    expect(state.consentInfo).toHaveBeenCalledTimes(2);

    state.listed = [[row]];
    await guest.refreshReceivedShares('confirmed-list');
    expect(gate.needsCredentialConsent(credentialRead)).toBe(false);
    expect(state.consentInfo).toHaveBeenCalledTimes(2);
  });

  it('requires consent silently for an untrusted share before startup and in both confirmed and retained directory states', async () => {
    const gate = gateForStartup();
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);

    state.listed = [[row]];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await guest.refreshReceivedShares('initial-list');
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);

    state.listed = [Object.assign([row], { retainedShareIds: [row.shareId], authorityIncomplete: true as const })];
    await guest.refreshReceivedShares('retained-list');
    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    expect(state.consentInfo).not.toHaveBeenCalled();
  });

  it('requires consent and fails route lookup during a directory outage despite the saved trust', async () => {
    state.credentialConsentSkipped = true;
    state.listed = [[row], failure()];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await guest.refreshReceivedShares('initial-list');
    const gate = gateForStartup();
    expect(gate.needsCredentialConsent(credentialRead)).toBe(false);
    await guest.refreshReceivedShares('offline-list');

    expect(gate.needsCredentialConsent(credentialRead)).toBe(true);
    const resolution = guest.resolveRemoteAgentTargetWhenReady(target);
    await expect(resolution).rejects.toThrow('shared provider service is unavailable');
    await expect(resolution.catch(remoteSendFailureOf)).resolves.toEqual({ hop: 'local-to-host', stage: 'share-directory' });
    expect(state.consentInfo.mock.calls).toEqual([[diagnostic, { shareRef: 'share-fi', reason: 'share-not-found' }]]);
  });

  it.each([
    { reason: 'status-paused', candidate: { ...row, status: 'paused' as const } },
    { reason: 'member-mismatch', candidate: { ...row, memberId: 'synthetic-replacement-member' } },
  ])('requires consent for $reason and only logs the share prefix and reason', async ({ reason, candidate }) => {
    state.crossReceived = [row];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await guest.refreshReceivedShares('initial-list');
    state.crossReceived = [candidate];
    state.credentialConsentSkipped = true;

    expect(gateForStartup().needsCredentialConsent(credentialRead)).toBe(true);
    expect(state.consentInfo.mock.calls).toEqual([[diagnostic, { shareRef: 'share-fi', reason }]]);
  });
});

afterEach(() => {
  guest.stopProviderShareGuest();
  vi.useRealTimers();
});

describe('provider share guest polling (characterization of the received-list poller)', () => {
  it('polls idle every 5 min, every 60 s with shares, doubles failure backoff to 60 s and honours retryAfterMs', async () => {
    const cadence = share('m1', 'share-cadence');
    state.listed = [[], [cadence], failure(), failure(), failure(), failure(), failure(), failure(),
      Object.assign([cadence], { retryAfterMs: 7_000, authorityIncomplete: true as const }), [cadence]];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await settle();
    for (const delay of [300_000, 60_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 7_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await settle();
    }
    const gaps = state.listCalls.slice(1).map((at, i) => at - state.listCalls[i]);
    expect(gaps).toEqual([300_000, 60_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 7_000]);
  });

  it('keeps the observable change trace: access epochs, metadata invalidation, prefs pruning, snapshot and departures', async () => {
    state.listed = [[share('m1')], [share('m2')]];
    const changed = vi.fn();
    guest.startProviderShareGuest({ changed, settled: vi.fn() });
    await settle();
    const peer = providerShareHostPeer('share-1', 'owner-mac');
    const invalidated = () => vi.mocked(continuity.invalidateProviderMetadataContinuity).mock.calls.filter(([target]) => target === peer);
    const joined = guest.providerShareAccessEpoch('share-1');
    expect(joined).toBeGreaterThan(0);
    expect(invalidated()).toEqual([[peer]]);
    expect(vi.mocked(prefs.pruneProviderShareGuestPrefs).mock.calls).toEqual([[new Set(['share-1']), ['global']]]);
    expect(changed.mock.calls).toEqual([[[share('m1')], true]]);
    expect(guest.getReceivedSharesSnapshot()).toEqual({
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, receivedChangeSequence: expect.any(Number),
      confirmedRegions: ['global', 'cn'], received: [share('m1')], active: true,
      regionBudget: { global: { id: expect.stringMatching(/^local:global:/), order: expect.any(Number), remainingMs: expect.any(Number), generatedAt: 1_000_000 } },
    });

    await guest.refreshReceivedShares('member-change');
    expect(guest.providerShareAccessEpoch('share-1')).toBeGreaterThan(joined);
    expect(vi.mocked(prefs.captureProviderShareGuestPrefsRemoval).mock.calls).toEqual([['share-1']]);
    expect(invalidated()).toEqual([[peer], [peer]]);

    state.listed = [[]];
    await guest.leaveProviderShare('m2');
    expect(api.leave).toHaveBeenCalledWith('m2');
    const departed = guest.getReceivedSharesSnapshot();
    expect(departed).toMatchObject({ received: [], leftMemberIds: ['m2'], leftMemberRevision: expect.any(Number), active: true });
    expect(guest.providerShareAccessEpoch('share-1')).toBe(0);
    const cleaned = guest.getReceivedSharesSnapshot({ ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      cleanedLeftMemberRevision: departed.leftMemberRevision!, regions: [] });
    expect(cleaned).not.toHaveProperty('leftMemberIds');
  });

  it('polls a pending share request every 4 s through approval and stops after withdraw or stop', async () => {
    state.listed = [[]];
    const settled = vi.fn();
    guest.startProviderShareGuest({ changed: vi.fn(), settled });
    await settle();
    state.requests.set('approve-me', ['pending', 'approved']);
    await guest.sendProviderShareRequest({ invitation: 'approve-me', server: '' });
    await guest.sendProviderShareRequest({ invitation: 'withdraw-me', server: '' });
    await guest.sendProviderShareRequest({ invitation: 'stopped', server: '' });
    const listsBefore = state.listCalls.length;
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(state.requestReads.sort()).toEqual(['approve-me', 'stopped', 'withdraw-me']);
    await guest.withdrawProviderShareRequest('withdraw-me');
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(state.requestReads.sort()).toEqual(['approve-me', 'approve-me', 'stopped', 'stopped', 'withdraw-me']);
    expect(state.listCalls.length).toBe(listsBefore + 1);
    expect(settled.mock.calls.map(([request]) => [request.requestId, request.status])).toEqual([['approve-me', 'approved']]);
    guest.stopProviderShareGuest();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(state.requestReads.filter(id => id === 'stopped')).toHaveLength(2);
  });
  it('refuses share requests, withdrawals and leaving once the signed-in account is no longer current', async () => {
    state.listed = [[share('m1', 'share-signed-out')]];
    guest.startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await settle();
    state.authenticated = false;
    await expect(guest.sendProviderShareRequest({ invitation: 'late', server: '' })).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
    await expect(guest.withdrawProviderShareRequest('late')).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
    await expect(guest.leaveProviderShare('m1')).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
    expect(api.sendRequest).not.toHaveBeenCalled();
    expect(api.withdraw).not.toHaveBeenCalled();
    expect(api.leave).not.toHaveBeenCalled();
  });
});
