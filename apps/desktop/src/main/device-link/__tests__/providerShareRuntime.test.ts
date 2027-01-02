import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import {
  PROVIDER_METADATA_TRUST_MS,
  providerShareGuestPeer,
  providerShareHostPeer,
  type ProviderShareOwned,
  type ProviderShareReceived,
} from '@cindy/device-link';

const state = vi.hoisted(() => ({
  authenticated: true,
  scope: 'cloud:owner:1',
  projection: 0,
  settingsReads: vi.fn(),
  remoteControl: true,
  revokedControllers: [] as string[],
  allowed: new Set<string>(['anthropic']),
  owned: [] as ProviderShareOwned[],
  ownedError: false,
  ownedIncomplete: false,
  remoteOwned: [] as ProviderShareOwned[],
  received: [] as ProviderShareReceived[],
  receivedError: false,
  receivedDenied: false,
  unavailableReceived: [] as string[],
  receivedTransport: false,
  boundaryPending: false,
  legacyHidden: new Set<string>(),
  executorProof: null as null | { ownerDeviceId: string; expiresAt: number; generation: string; delegation: { id: string } },
  linkedExecutorProof: null as null | { ownerDeviceId: string; expiresAt: number; generation: string; delegation: { id: string } },
}));

vi.mock('../providerShareAvailability.js', () => ({ prepareShareAvailability: vi.fn(async () => null) }));
vi.mock('../agentNetSharing.js', () => ({ agentNetProviderExecutorProof: () => state.executorProof,
  hasAgentNetProviderGuestRoute: () => state.receivedTransport }));
vi.mock('../agentNetLinkedShares.js', () => ({
  linkedProviderShareExecutorProof: () => state.linkedExecutorProof,
  linkReceivedProviderShares: vi.fn(),
  reconcileLinkedProviderShares: vi.fn(),
  revokeLinkedProviderShareGuests: vi.fn(),
}));
let tempRoot = '';
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.scope + ':' + state.projection,
  getDataOwnerLifetime: () => 0,
  isAppSessionBoundaryPending: () => state.boundaryPending,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.scope, ownerGeneration: 1 }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tempRoot, state.scope.replace(/[^a-zA-Z0-9_-]/g, '_'), ...parts),
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: state.authenticated }),
  getActiveAuthRealm: () => 'global',
  getDeviceId: () => 'host-device',
}));
const guestWarning = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: guestWarning, info: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://device-link.cindy.app' }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (id: string) => state.allowed.has(id),
  isProviderShareInvocationAllowed: (id: string) => state.allowed.has(id),
  remoteProviderAccessEpoch: () => '1',
}));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: { allows: () => true } }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => { state.settingsReads(); return { remoteControlEnabled: state.remoteControl, revokedControllers: state.revokedControllers }; } }));
vi.mock('../providerShareApi.js', () => ({
  resolveAgentNetProviderShareLink: vi.fn(() => null),
  providerShareApi: {
    preview: vi.fn(),
    sendRequest: vi.fn(),
    listOwned: async () => {
      if (state.ownedError) throw new Error('offline');
      return state.ownedIncomplete ? Object.assign([...state.owned], { authorityIncomplete: true }) : state.owned;
    },
    listReceived: async () => {
      if (state.receivedDenied) throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED', statusCode: 401 });
      if (state.receivedError) throw new Error('offline');
      return state.unavailableReceived.length ? Object.assign([...state.received],
        { unavailableShareIds: state.unavailableReceived, authorityIncomplete: true }) : state.received;
    },
    acceptInvitation: vi.fn(),
    leave: vi.fn(async (memberId: string) => {
      state.received = state.received.filter((share) => share.memberId !== memberId);
    }),
  },
  fetchIdentityCard: vi.fn(),
  sha256Hex: (value: string) => value,
  providerShareOwnerKey: () => state.scope,
  providerShareHiddenByEncryptedOnly: (shareId: string) => state.legacyHidden.has(shareId),
  checkProviderShareDelegation: vi.fn(async () => ({ active: false })),
}));
vi.mock('../providerShareCrossRegion.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providerShareCrossRegion.js')>(),
  crossRegionLeave: vi.fn(async () => false),
}));

import { createIpcError } from '../../../shared/ipc-errors';
import { providerShareApi, resolveAgentNetProviderShareLink } from '../providerShareApi';
import { ProviderShareListContinuity, ProviderShareListUnavailableError, publishProviderShareAuthorityObservation } from '../providerShareListContinuity';
import { crossRegionLeave } from '../providerShareCrossRegion';
import {
  admitAgentNetProviderStandby, applyProviderShareDelegation, beginAgentNetStandbyTurn, clearProviderShareDelegations,
  delegatedProviderShareGuestDenial, delegatedProviderShareLeases, delegatedProviderShareModelAllowed,
  delegatedProviderShareReceiptAuthority, delegatedProviderShareSessionAllowed,
  delegatedProviderShareTaskAccess, invalidateProviderShareDelegation, locallyProvenProviderShareDelegation,
  releaseUnusedAgentNetStandby,
  revokeDelegatedProviderShareGuest,
} from '../providerShareDelegatedAccess';

import { prepareShareAvailability } from '../providerShareAvailability';
import {
  resetAllStandbySyncBackoff,
  standbyCatalogBackoff,
  standbyCatalogBackoffGeneration,
} from '../providerShareAvailabilityBackoff';
import {
  applyLocalMemberChange,
  clearProviderShareRequestQuiet,
  ensureProviderSharePeerKnown,
  forgetWatchedProviderShareRequest,
  getProviderShareHostCompleteSnapshot,
  getProviderShareHostLoadedSnapshot,
  getProviderShareHostSnapshot,
  getProviderShareHostUnpreparedShares,
  getProviderShareQuietRequestIds,
  getProviderShareWatchedRequests,
  markProviderShareHostActive,
  PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS,
  providerShareGuestAccess,
  ownedProviderShareGuestAccess,
  ownedProviderShareGuestDenial,
  withProviderShareGuestAccessSnapshot,
  providerShareGuestDenial,
  providerShareMemberMatcher,
  quietProviderShareRequests,
  refreshProviderShareHost,
  startProviderShareHost,
  stopProviderShareHost,
  watchProviderShareRequests,
  verifyProviderShareMemberGeneration,
  onProviderShareHostChanged,
} from '../providerShareHost';
import {
  isProviderShareRefusal,
  leaveProviderShare,
  noteProviderShareAccessFailure,
  notifyReceivedShareCatalogChanged,
  onReceivedShareCatalogChanged,
  parseProviderShareAgentDeviceId,
  providerShareAgentDeviceId,
  resolveRemoteAgentTarget,
  resolveRemoteAgentTargetWhenReady,
  startProviderShareGuest,
  stopProviderShareGuest,
  previewProviderShare,
  receiveRemoteProviderShare,
  sendProviderShareRequest,
  getReceivedSharesSnapshot,
  getReceivedShares,
  refreshReceivedShares,
  findReceivedShare,
  findReceivedShareForExecution,
  providerShareAccessEpoch,
  receivedShareCredentialTrustInfo,
  skipsReceivedShareCredentialConsent,
  trustReceivedShareCredentialConsent,
} from '../providerShareGuest';
import { captureProviderMetadataContinuityScope } from '../providerMetadataContinuity';
import {
  configureProviderShareGuestPrefs,
  flushProviderShareGuestPrefs,
  isProviderShareCredentialConsentSkipped,
  resetProviderShareGuestPrefsForTests,
  setProviderShareCredentialConsent,
} from '../providerShareGuestPrefs';

const person = { displayName: 'Lizi', avatarUrl: null, region: 'global' as const };
const share = (members: ProviderShareOwned['members'], requests: ProviderShareOwned['requests'] = []): ProviderShareOwned => ({
  shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host-device', createdAt: '2026-10-01T00:00:00.000Z',
  members, requests,
});
const member = (memberId: string, status: 'active' | 'paused' = 'active') => ({ ...person, memberId, status, joinedAt: '2026-10-01T00:00:00.000Z' });
const guest = (memberId: string, device = 'laptop') => providerShareGuestPeer('share-1', memberId, device);

function events() {
  return { changed: vi.fn(), requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn() };
}
const pendingRequest = (requestId: string) => ({ ...person, requestId, pairingCode: '0427', createdAt: 'x', expiresAt: 'y' });
const otherShare = (requests: ProviderShareOwned['requests'], providerId = 'anthropic'): ProviderShareOwned => ({
  shareId: `share-${providerId}-group`, providerId, providerLabel: 'Anthropic', hostDeviceId: 'group-host',
  createdAt: '2026-10-01T00:00:00.000Z', members: [member('g1')], requests,
});
const readWatchedShares = vi.fn(async (hostDeviceId: string) => state.remoteOwned.filter((item) => item.hostDeviceId === hostDeviceId));
const watchShare = (hostDeviceId: string, providerId: string) =>
  watchProviderShareRequests(hostDeviceId, providerId, () => readWatchedShares(hostDeviceId));
const prefsFile = () => path.join(tempRoot, state.scope === 'cloud:owner:1' ? 'account-a' : 'account-b', 'provider-share-guest-prefs.json');

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-share-runtime-'));
  configureProviderShareGuestPrefs({ resolvePath: prefsFile });
  state.authenticated = true;
  state.scope = 'cloud:owner:1';
  state.projection = 0;
  state.remoteControl = true;
  state.revokedControllers = [];
  state.allowed = new Set(['anthropic']);
  state.owned = [];
  state.ownedError = false;
  state.ownedIncomplete = false;
  state.remoteOwned = [];
  readWatchedShares.mockReset().mockImplementation(async (hostDeviceId) =>
    state.remoteOwned.filter((item) => item.hostDeviceId === hostDeviceId));
  state.received = [];
  state.receivedError = false;
  state.receivedDenied = false;
  state.unavailableReceived = [];
  state.receivedTransport = false;
  state.executorProof = null;
  state.boundaryPending = false;
  vi.mocked(crossRegionLeave).mockReset().mockResolvedValue(false);
  vi.mocked(providerShareApi.leave).mockReset().mockImplementation(async (memberId) => {
    state.received = state.received.filter((entry) => entry.memberId !== memberId);
  });
});
afterEach(async () => {
  clearProviderShareDelegations();
  stopProviderShareHost();
  stopProviderShareGuest();
  await flushProviderShareGuestPrefs();
  resetProviderShareGuestPrefsForTests();
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = '';
  }
});

describe('delegated executor access', () => {
  it('keeps a retained guest directory visible only for its original authority budget', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const row: ProviderShareReceived = { shareId: 'share-1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Fixture',
        hostDeviceId: 'remote-host', deviceName: 'Fixture', owner: person, status: 'active', hostOnline: true, hostCapable: true };
      state.received = [row];
      const changed = vi.fn();
      startProviderShareGuest({ changed, settled: vi.fn() });
      await refreshReceivedShares('loaded');
      vi.spyOn(providerShareApi, 'listReceived').mockResolvedValueOnce(Object.assign([row], {
        authorityIncomplete: true as const, retainedShareIds: [row.shareId], shareBudgets: [{ shareId: row.shareId, remainingMs: 1_000 }],
      }));
      await refreshReceivedShares('transient');
      expect(getReceivedShares()).toEqual([row]);
      expect(resolveRemoteAgentTarget('share:share-1')).toBe(providerShareHostPeer(row.shareId, row.hostDeviceId));
      expect(getReceivedSharesSnapshot().confirmedRegions).not.toContain('global');
      await vi.advanceTimersByTimeAsync(1_001);
      expect(getReceivedShares()).toEqual([]);
      expect(changed.mock.calls.at(-1)?.[0]).toEqual([]);
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
      expect(getReceivedSharesSnapshot().received).toEqual([row]);
    } finally { stopProviderShareGuest(); vi.useRealTimers(); }
  });
  it('keeps an explicit per-share refusal ahead of existing-lease transport fallback', async () => {
    const row: ProviderShareReceived = { shareId: 'share-1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Fixture',
      hostDeviceId: 'remote-host', deviceName: 'Fixture', owner: person, status: 'active', hostOnline: true, hostCapable: true };
    const healthy = { ...row, shareId: 'healthy-share' };
    state.received = [row, healthy]; state.receivedTransport = true;
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('loaded');
    vi.spyOn(providerShareApi, 'listReceived').mockRejectedValueOnce(new ProviderShareListUnavailableError([row.shareId]));
    await refreshReceivedShares('denial-with-invalid-origin');
    expect(findReceivedShareForExecution(row.shareId, { existingLease: true })).toBeNull();
    expect(findReceivedShareForExecution(healthy.shareId, { existingLease: true })).toEqual(healthy);
    expect(getReceivedShares()).toEqual([healthy]);
    vi.spyOn(providerShareApi, 'listReceived')
      .mockResolvedValueOnce(Object.assign([row, healthy], { authorityCurrent: () => false }))
      .mockResolvedValueOnce(Object.assign([row, healthy], { authorityIncomplete: true as const, unavailableShareIds: [row.shareId] }));
    await refreshReceivedShares('superseded-before-install');
    expect(findReceivedShareForExecution(row.shareId, { existingLease: true })).toBeNull();
    expect(findReceivedShareForExecution(healthy.shareId, { existingLease: true })).toEqual(healthy);
  });
  it('retries a cold failed guest list after five seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      state.receivedError = true;
      const list = vi.spyOn(providerShareApi, 'listReceived');
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('cold');
      const calls = list.mock.calls.length;
      state.receivedError = false;
      state.received = [{ shareId: 'share-1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Fixture',
        hostDeviceId: 'remote-host', deviceName: 'Fixture', owner: person, status: 'active', hostOnline: true, hostCapable: true }];
      await vi.advanceTimersByTimeAsync(4_999);
      expect(list).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(getReceivedShares()).toEqual(state.received);
    } finally { stopProviderShareGuest(); vi.useRealTimers(); }
  });
  it.each([false, true])('does not clear a newer generation fence when older preparation completes (retained follow-up: %s)', async retained => {
    const old = member('m1'), newer = { ...old, joinedAt: '2026-12-02T00:00:00.000Z' };
    state.owned = [share([old])];
    const callbacks = events(), prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>(async () => undefined);
    startProviderShareHost({ ...callbacks, prepareSnapshot, memberReady: entry => entry.joinedAt === old.joinedAt });
    await refreshProviderShareHost('loaded');
    const preparing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    prepareSnapshot.mockImplementationOnce(async () => { preparing.resolve(); await release.promise; });
    const pending = refreshProviderShareHost('old-generation');
    try {
      await preparing.promise;
      state.owned = [share([newer])];
      await expect(verifyProviderShareMemberGeneration({ shareId: 'share-1', memberId: 'm1', joinedAt: old.joinedAt })).rejects.toThrow('membership changed');
      expect(providerShareGuestAccess(guest('m1'))).toBeNull();
      if (retained) vi.spyOn(providerShareApi, 'listOwned').mockResolvedValueOnce(Object.assign([share([newer])], {
        authorityIncomplete: true as const, retainedShareIds: ['share-1'], shareBudgets: [{ shareId: 'share-1', remainingMs: 60_000 }],
      }));
      release.resolve(); await pending;
      expect(providerShareGuestAccess(guest('m1'))).toBeNull();
      if (retained) await refreshProviderShareHost('confirmed-new-generation');
      expect(getProviderShareHostLoadedSnapshot()?.[0].members[0].joinedAt).toBe(newer.joinedAt);
      expect(providerShareGuestAccess(guest('m1'))).toBeNull();
    } finally { release.resolve(); await pending; }
  });
  it('keeps unproven deletions out of durable snapshot preparation', async () => {
    state.owned = [share([member('m1')])];
    const callbacks = events(), prepareSnapshot = vi.fn<(shares: readonly ProviderShareOwned[]) => Promise<void>>(async () => undefined);
    startProviderShareHost({ ...callbacks, prepareSnapshot });
    await refreshProviderShareHost('loaded');
    callbacks.reconcile.mockClear();
    state.owned = [];
    state.ownedIncomplete = true;
    await refreshProviderShareHost('omitted-origin');
    expect(providerShareGuestDenial(guest('m1'))).toBe('snapshot-not-loaded');
    expect(prepareSnapshot.mock.calls.at(-1)?.[0]).toEqual([share([member('m1')])]);
    expect(callbacks.revoked).toHaveBeenCalledExactlyOnceWith({ shareId: 'share-1', memberId: 'm1' }, false);
    expect(callbacks.reconcile).not.toHaveBeenCalled();
  });
  it.each([false, true])('waits for a fresh complete snapshot before reconciling an expired successful list (expires in preparation: %s)', async inPreparation => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      state.owned = [share([member('m1')])];
      vi.spyOn(providerShareApi, 'listOwned').mockResolvedValueOnce(Object.assign([...state.owned], {
        unavailableShareIds: inPreparation ? [] : ['share-1'], shareBudgets: [{ shareId: 'share-1', remainingMs: inPreparation ? 1_000 : 0 }],
      }));
      const callbacks = events();
      startProviderShareHost({ ...callbacks, prepareSnapshot: async () => { if (inPreparation) vi.setSystemTime(Date.now() + 1_001); } });
      await refreshProviderShareHost('expired-response');
      expect(providerShareGuestDenial(guest('m1'))).toBe('snapshot-not-loaded');
      expect(callbacks.reconcile).not.toHaveBeenCalled();
      await refreshProviderShareHost('fresh-response');
      expect(callbacks.reconcile).toHaveBeenCalledTimes(1);
    } finally { stopProviderShareHost(); vi.useRealTimers(); }
  });
  it('backs off a preparation failure after restoring source availability', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      state.owned = [share([member('m1')])];
      const list = vi.spyOn(providerShareApi, 'listOwned');
      list.mockResolvedValueOnce(Object.assign([...state.owned], { unavailableShareIds: ['share-1'], authorityIncomplete: true as const }));
      const prepareSnapshot = vi.fn(async () => undefined);
      startProviderShareHost({ ...events(), prepareSnapshot });
      await refreshProviderShareHost('initially-unavailable');
      prepareSnapshot.mockRejectedValueOnce(new Error('storage unavailable'));
      const calls = list.mock.calls.length;
      await refreshProviderShareHost('recovering');
      expect(list).toHaveBeenCalledTimes(calls + 1);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(list).toHaveBeenCalledTimes(calls + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledTimes(calls + 2);
    } finally { stopProviderShareHost(); vi.useRealTimers(); }
  });
  it('hands out a complete list that could not be prepared only until something newer is known', async () => {
    state.owned = [];
    const prepareSnapshot = vi.fn(async () => undefined);
    const unprepared = async () => {
      prepareSnapshot.mockRejectedValueOnce(new Error('storage unavailable'));
      await refreshProviderShareHost('unprepared');
      return getProviderShareHostUnpreparedShares();
    };
    startProviderShareHost({ ...events(), prepareSnapshot });
    await refreshProviderShareHost('loaded');
    expect(getProviderShareHostUnpreparedShares()).toBeNull();
    expect(await unprepared()).toEqual([]);
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    expect(getProviderShareHostUnpreparedShares(performance.now() + 1)).toBeNull();
    publishProviderShareAuthorityObservation({ received: false, incomplete: true, shareIds: new Set(), isCurrent: () => true });
    expect(getProviderShareHostUnpreparedShares()).toBeNull();
    expect(await unprepared()).toEqual([]);
    await refreshProviderShareHost('prepared');
    expect(getProviderShareHostUnpreparedShares()).toBeNull();
    vi.spyOn(providerShareApi, 'listOwned').mockResolvedValueOnce(Object.assign([], {
      authorityCurrent: () => prepareSnapshot.mock.settledResults.at(-1)?.type !== 'rejected',
    }));
    expect(await unprepared()).toBeNull();
    expect(await unprepared()).toEqual([]);
    stopProviderShareHost();
    expect(getProviderShareHostUnpreparedShares()).toBeNull();
  });
  it('keeps the original lease deadline after a renewal is rate limited', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      const peer = guest('m1');
      const generation = '11111111-1111-4111-8111-111111111111';
      const grant = { op: 'delegate' as const, action: 'grant' as const,
        shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        sessionId: 'limited_task', model: 'model-one', generation };
      const expiresAt = Date.now() + 30 * 60_000;
      await applyProviderShareDelegation('owner-pc', grant, async () => ({ active: true,
        ownerDeviceId: 'owner-pc', generation, expiresAt }));
      vi.setSystemTime(Date.now() + 20 * 60_000);
      await expect(applyProviderShareDelegation('owner-pc', grant, async () => {
        throw Object.assign(new Error('rate limited'), { statusCode: 429, retryAt: Date.now() + 60_000 });
      })).rejects.toThrow('rate limited');
      expect(delegatedProviderShareSessionAllowed(peer, grant.sessionId)).toBe(true);
      expect(delegatedProviderShareLeases()[0].lease.wallUntil).toBe(expiresAt);
      vi.setSystemTime(expiresAt);
      expect(delegatedProviderShareSessionAllowed(peer, grant.sessionId)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('closes every old direct task immediately after owner deletion, then admits a fresh grant', async () => {
    const peer = guest('m1');
    const other = guest('m2');
    const generation = '55555555-5555-4555-8555-555555555555';
    const grant = { op: 'delegate' as const, action: 'grant' as const,
      shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
      model: 'model-one', generation, cleanupEpoch: 1 };
    const check = async () => ({ active: true, ownerDeviceId: 'owner-pc', generation,
      expiresAt: Date.now() + 30 * 60_000 });
    await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'old_one' }, check);
    await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'old_two' }, check);
    await applyProviderShareDelegation('owner-pc', { ...grant, memberId: 'm2', sessionId: 'other' }, check);
    revokeDelegatedProviderShareGuest('another-owner', peer, 1);
    expect(delegatedProviderShareSessionAllowed(peer, 'old_one')).toBe(true);
    await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'new_one', cleanupEpoch: 2 }, check);
    expect(revokeDelegatedProviderShareGuest('owner-pc', peer, 1, true)).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'new_one')).toBe(true);
    expect(revokeDelegatedProviderShareGuest('owner-pc', peer, 2, true)).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'old_one')).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'old_two')).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'new_one')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'model-one', 'old_one')).toBe(false);
    expect(delegatedProviderShareReceiptAuthority(peer, 'old_one')).toBeNull();
    expect(delegatedProviderShareSessionAllowed(other, 'other')).toBe(true);
    await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'newer_one', cleanupEpoch: 3 }, check);
    expect(delegatedProviderShareSessionAllowed(peer, 'newer_one')).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'old_one')).toBe(false);
  });

  it('keeps concurrent task providers and models isolated on the same guest peer', async () => {
    state.allowed.add('openai');
    const peer = guest('m1');
    const generation = '44444444-4444-4444-8444-444444444444';
    const base = { op: 'delegate' as const, action: 'grant' as const,
      shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', generation };
    const check = async () => ({ active: true, ownerDeviceId: 'owner-pc', generation,
      expiresAt: Date.now() + 30 * 60_000 });
    await applyProviderShareDelegation('owner-pc', { ...base, providerId: 'anthropic',
      sessionId: 'claude_task', model: 'claude-opus' }, check);
    await applyProviderShareDelegation('owner-pc', { ...base, providerId: 'openai',
      sessionId: 'gpt_task', model: 'gpt-5' }, check);
    expect(delegatedProviderShareTaskAccess(peer, 'claude_task')?.providerId).toBe('anthropic');
    expect(delegatedProviderShareTaskAccess(peer, 'gpt_task')?.providerId).toBe('openai');
    expect(delegatedProviderShareTaskAccess(peer, 'unknown_task')).toBeNull();
    expect(delegatedProviderShareModelAllowed(peer, 'claude-opus', 'gpt_task')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'gpt-5', 'claude_task')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'gpt-5', 'gpt_task')).toBe(true);
    state.allowed.delete('anthropic');
    expect(delegatedProviderShareTaskAccess(peer, 'claude_task')).toBeNull();
    expect(delegatedProviderShareTaskAccess(peer, 'gpt_task')?.providerId).toBe('openai');
    expect(providerShareGuestAccess(peer)?.providerId).toBe('openai');
  });

  it('reports accurate delegated executor denial reasons instead of misreporting share-unknown', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      state.owned = [];
      startProviderShareHost(events());
      await refreshProviderShareHost('executor-boot');
      const peer = providerShareGuestPeer('delegated-share', 'm1', 'laptop');
      const generation = '77777777-7777-4777-8777-777777777777';
      const grant = { op: 'delegate' as const, action: 'grant' as const,
        shareId: 'delegated-share', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        sessionId: 'diag_task', model: 'model-one', generation };

      expect(delegatedProviderShareGuestDenial(peer)).toBeNull();
      expect(providerShareGuestDenial(peer)).toBe('share-unknown');

      state.executorProof = { ownerDeviceId: 'owner-pc', expiresAt: Date.now() + 60_000, generation, delegation: { id: 'proof-1' } };
      expect(providerShareGuestDenial(peer)).toBe('delegation-missing');
      state.executorProof = null;

      let releaseCheck!: (value: { active: boolean; ownerDeviceId: string; generation: string; expiresAt: number }) => void;
      const granting = applyProviderShareDelegation('owner-pc', grant, () => new Promise((resolve) => {
        releaseCheck = resolve;
      }));
      expect(providerShareGuestDenial(peer)).toBe('delegation-pending');
      releaseCheck({ active: true, ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000 });
      await granting;

      expect(providerShareGuestAccess(peer)).toEqual({ shareId: 'delegated-share', memberId: 'm1', providerId: 'anthropic' });
      expect(providerShareGuestDenial(peer)).toBeNull();
      expect(ownedProviderShareGuestDenial(peer)).toBe('share-unknown');

      state.remoteControl = false;
      expect(providerShareGuestDenial(peer)).toBe('remote-control-off');
      state.remoteControl = true;
      state.revokedControllers = ['owner-pc'];
      expect(providerShareGuestDenial(peer)).toBe('delegation-owner-revoked');
      state.revokedControllers = [];
      state.allowed.clear();
      expect(providerShareGuestDenial(peer)).toBe('provider-not-remote');
      state.allowed.add('anthropic');
      expect(providerShareGuestDenial(peer)).toBeNull();

      vi.advanceTimersByTime(30 * 60_000 + 1);
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(providerShareGuestDenial(peer)).toBe('delegation-expired');

      await applyProviderShareDelegation('owner-pc', grant, async () => ({
        active: true, ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000,
      }));
      expect(providerShareGuestDenial(peer)).toBeNull();
      const [live] = delegatedProviderShareLeases();
      invalidateProviderShareDelegation(peer, grant.sessionId, live.lease.nonce);
      expect(providerShareGuestDenial(peer)).toBe('delegation-revoked');

      revokeDelegatedProviderShareGuest('owner-pc', peer, 1, true);
      expect(providerShareGuestDenial(peer)).toBe('delegation-blocked');
    } finally {
      state.executorProof = null;
      vi.useRealTimers();
    }
  });

  it('keeps only short-lived accounting authority after a task lease expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'));
      const peer = guest('m1');
      const generation = '11111111-1111-4111-8111-111111111111';
      const grant = { op: 'delegate' as const, action: 'grant' as const,
        shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        sessionId: 'long_task', model: 'model-one', generation };
      await applyProviderShareDelegation('owner-pc', grant, async () => ({ active: true,
        ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000 }));
      state.remoteControl = false;
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation });
      state.remoteControl = true;
      state.allowed.clear();
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation });
      state.allowed.add('anthropic');
      vi.setSystemTime(new Date(Date.now() + 30 * 60_000 + 1));
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(delegatedProviderShareLeases()).toEqual([]);
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation });
      expect(delegatedProviderShareReceiptAuthority(peer, 'other_task')).toBeNull();
      vi.setSystemTime(new Date(Date.now() + 5 * 60_000 + 1));
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('retains the cloud accounting destination after standby execution expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const peer = guest('m1');
      const generation = '44444444-4444-4444-8444-444444444444';
      await applyProviderShareDelegation('owner-pc', { op: 'delegate', action: 'grant',
        shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        sessionId: 'cloud_task', model: 'model-one', generation }, async () => ({ active: true,
        ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000 }), true);
      vi.setSystemTime(new Date(Date.now() + 30 * 60_000 + 1));
      expect(delegatedProviderShareLeases()).toEqual([]);
      expect(delegatedProviderShareReceiptAuthority(peer, 'cloud_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation, availability: true });
      expect(delegatedProviderShareSessionAllowed(peer, 'cloud_task')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('admits only the prepared guest and model, reserves the last slot and ends standby on revocation', async () => {
    const peer = guest('m1'), generation = '55555555-5555-4555-8555-555555555555';
    const grant = { op: 'delegate' as const, action: 'grant' as const, shareId: 'share-1', memberId: 'm1',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'anchor', model: 'model-one', generation,
      standby: { agentKind: 'codex' as const, limit: 1 } };
    const expiresAt = Date.now() + 60_000;
    const check = vi.fn(async () => ({ active: true, ownerDeviceId: 'owner-pc', generation, expiresAt, proofId: 'signed-route' }));
    await applyProviderShareDelegation('owner-pc', grant, check);
    state.executorProof = { ownerDeviceId: 'owner-pc', generation, expiresAt, delegation: { id: 'signed-route' } };
    const admissionId = '66666666-6666-4666-8666-666666666666';
    const request = { op: 'standby-admit' as const, sourceSessionId: 'anchor', sessionId: 'child', admissionId, agentKind: 'codex' as const, model: 'model-one' };
    const readLoad = vi.fn(async () => new Map<string, number>());
    await expect(admitAgentNetProviderStandby(guest('other'), request, readLoad)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    await expect(admitAgentNetProviderStandby(peer, { ...request, model: 'other' }, readLoad)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(readLoad).not.toHaveBeenCalled();
    const [first, second] = await Promise.allSettled([
      admitAgentNetProviderStandby(peer, request, readLoad),
      admitAgentNetProviderStandby(peer, { ...request, sessionId: 'sibling' }, readLoad),
    ]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { generation: admissionId, leaseDurationMs: expect.any(Number) } });
    expect(second).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('REMOTE_AGENT_BUSY') }) });
    expect(delegatedProviderShareModelAllowed(peer, request.model, 'child')).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'child', 'claude-code')).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'child', 'codex')).toBe(true);
    expect(releaseUnusedAgentNetStandby(peer, 'child', generation)).toBe(false);
    expect(locallyProvenProviderShareDelegation(peer)).toBe(true);
    expect(delegatedProviderShareReceiptAuthority(peer, 'child')).toMatchObject({ generation, receiptSessionId: 'anchor' });
    await expect(beginAgentNetStandbyTurn(peer, 'child', async () => new Map([['anthropic', 1]]), vi.fn()))
      .rejects.toThrow('REMOTE_AGENT_BUSY');
    const complete = vi.fn<(done: () => Promise<void>, countsLocally?: true) => void>();
    await beginAgentNetStandbyTurn(peer, 'child', readLoad, complete);
    expect(complete).toHaveBeenCalledWith(expect.any(Function), true);
    await complete.mock.calls[0][0]();
    expect(check).toHaveBeenCalledTimes(1);

    const proof = state.executorProof;
    state.executorProof = null;
    expect(delegatedProviderShareSessionAllowed(peer, 'child')).toBe(false);
    state.executorProof = proof;
    expect(await applyProviderShareDelegation('owner-pc', { ...grant, action: 'disarm-standby' })).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'child')).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'anchor')).toBe(true);
    await expect(admitAgentNetProviderStandby(peer, { ...request, sessionId: 'sibling' }, readLoad)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });

  it('recognizes locally proven linked-share Agent-Net executor leases without a native V2 route', async () => {
    const peer = guest('m-linked'), generation = '77777777-7777-4777-8777-777777777777';
    const expiresAt = Date.now() + 60_000;
    state.executorProof = null;
    state.linkedExecutorProof = { ownerDeviceId: 'owner-pc', generation, expiresAt, delegation: { id: 'linked-grant' } };
    try {
      await applyProviderShareDelegation('owner-pc', {
        op: 'delegate', action: 'grant', shareId: 'share-1', memberId: 'm-linked',
        guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'linked-task',
        model: 'model-one', generation, linkedShareAgentNet: true,
      }, async () => ({ active: true, ownerDeviceId: 'owner-pc', generation, expiresAt, proofId: 'linked-grant' }));
      expect(locallyProvenProviderShareDelegation(peer)).toBe(true);
      state.linkedExecutorProof = null;
      expect(locallyProvenProviderShareDelegation(peer)).toBe(false);
    } finally {
      state.linkedExecutorProof = null;
    }
  });

  it('clears an expired task accounting authority on account change', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'));
      const peer = guest('m1');
      const generation = '22222222-2222-4222-8222-222222222222';
      await applyProviderShareDelegation('owner-pc', { op: 'delegate', action: 'grant',
        shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        sessionId: 'long_task', model: 'model-one', generation }, async () => ({ active: true,
        ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000 }));
      vi.setSystemTime(new Date(Date.now() + 30 * 60_000 + 1));
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task')).not.toBeNull();
      state.scope = 'cloud:another:1';
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task')).toBeNull();
      state.scope = 'cloud:owner:1';
      expect(delegatedProviderShareReceiptAuthority(peer, 'long_task')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('keeps accounting authority briefly when a delegated task is revoked or invalidated', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'));
      const peer = guest('m1');
      const generation = '33333333-3333-4333-8333-333333333333';
      const grant = { op: 'delegate' as const, action: 'grant' as const,
        shareId: 'share-1', memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic',
        model: 'model-one', generation };
      const check = async () => ({ active: true, ownerDeviceId: 'owner-pc', generation,
        expiresAt: Date.now() + 30 * 60_000 });
      await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'revoke_task' }, check);
      await applyProviderShareDelegation('owner-pc', { ...grant, sessionId: 'invalid_task' }, check);
      const invalidNonce = delegatedProviderShareLeases().find((entry) => entry.sessionId === 'invalid_task')!.lease.nonce;
      state.remoteControl = false;
      expect(await applyProviderShareDelegation('owner-pc', { ...grant, action: 'revoke', sessionId: 'revoke_task' }))
        .toBe(true);
      invalidateProviderShareDelegation(peer, 'invalid_task', invalidNonce);
      state.remoteControl = true;
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(delegatedProviderShareLeases()).toEqual([]);
      expect(delegatedProviderShareReceiptAuthority(peer, 'revoke_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation });
      expect(delegatedProviderShareReceiptAuthority(peer, 'invalid_task'))
        .toEqual({ ownerDeviceId: 'owner-pc', generation });
      vi.setSystemTime(new Date(Date.now() + 5 * 60_000 + 1));
      expect(delegatedProviderShareReceiptAuthority(peer, 'revoke_task')).toBeNull();
      expect(delegatedProviderShareReceiptAuthority(peer, 'invalid_task')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('binds concurrent task leases to their approved models and stops on revocation or account change', async () => {
    const peer = guest('m1');
    expect(delegatedProviderShareSessionAllowed(peer, 'task_one')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'model-one', 'task_one')).toBe(false);
    const generation = '11111111-1111-4111-8111-111111111111';
    const base = { op: 'delegate' as const, action: 'grant' as const, shareId: 'share-1',
      memberId: 'm1', guestDeviceId: 'laptop', providerId: 'anthropic', generation };
    const check = async () => ({ active: true, ownerDeviceId: 'owner-pc', expiresAt: Date.now() + 30 * 60_000,
      generation });
    await expect(applyProviderShareDelegation('owner-pc', { ...base, generation: '22222222-2222-4222-8222-222222222222',
      sessionId: 'task_invalid', model: 'model-one' }, check)).rejects.toThrow('[REMOTE_AGENT_INVALID] delegation generation mismatch');
    await expect(applyProviderShareDelegation('owner-pc', { ...base, sessionId: 'task_inactive', model: 'model-one' },
      async () => ({ active: false }))).rejects.toThrow('[REMOTE_AGENT_INVALID] delegation is not active');
    await expect(applyProviderShareDelegation('owner-pc', { ...base, sessionId: 'task_wrong_owner', model: 'model-one' },
      async () => ({ active: true, ownerDeviceId: 'other-owner', expiresAt: Date.now() + 30 * 60_000, generation })))
      .rejects.toThrow('[REMOTE_AGENT_INVALID] delegation owner device mismatch');
    await expect(applyProviderShareDelegation('owner-pc', { ...base, sessionId: 'task_expired', model: 'model-one' },
      async () => ({ active: true, ownerDeviceId: 'owner-pc', expiresAt: Date.now() - 1, generation })))
      .rejects.toThrow('[REMOTE_AGENT_INVALID] delegation has expired');
    await applyProviderShareDelegation('owner-pc', { ...base, sessionId: 'task_one', model: 'model-one' }, check);
    await applyProviderShareDelegation('owner-pc', { ...base, sessionId: 'task_two', model: 'model-two' }, check);
    expect(providerShareGuestAccess(peer)).toMatchObject({ providerId: 'anthropic', memberId: 'm1' });
    expect(delegatedProviderShareSessionAllowed(peer, 'task_one')).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'unassigned')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'model-one', 'task_one')).toBe(true);
    expect(delegatedProviderShareModelAllowed(peer, 'model-two', 'task_two')).toBe(true);
    expect(delegatedProviderShareModelAllowed(peer, 'model-two', 'task_one')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'model-one', 'task_two')).toBe(false);
    expect(delegatedProviderShareModelAllowed(peer, 'other', 'task_one')).toBe(false);
    const renewal = '33333333-3333-4333-8333-333333333333';
    await applyProviderShareDelegation('owner-pc', { ...base, generation: renewal,
      sessionId: 'task_one', model: 'model-one' }, async () => ({ active: true,
      ownerDeviceId: 'owner-pc', expiresAt: Date.now() + 30 * 60_000, generation: renewal }));
    expect(await applyProviderShareDelegation('owner-pc', { ...base, action: 'revoke',
      sessionId: 'task_one', model: 'model-one' })).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'task_one')).toBe(true);
    expect(await applyProviderShareDelegation('owner-pc', { ...base, action: 'revoke', generation: renewal,
      sessionId: 'task_one', model: 'model-one' })).toBe(true);
    expect(delegatedProviderShareSessionAllowed(peer, 'task_one')).toBe(false);
    expect(delegatedProviderShareSessionAllowed(peer, 'task_two')).toBe(true);
    expect(providerShareGuestAccess(peer)).not.toBeNull();
    state.remoteControl = false;
    expect(providerShareGuestAccess(peer)).toBeNull();
    state.remoteControl = true;
    state.scope = 'cloud:another:1';
    expect(providerShareGuestAccess(peer)).toBeNull();
  });

  it('caps standby-only leases at 128 across issuers and concurrent grants while allowing renewals and primary grants', async () => {
    const generation = '77777777-7777-4777-8777-777777777777';
    const expiresAt = Date.now() + 30 * 60_000;
    const approve = (ownerDeviceId: string) => vi.fn(async () => ({
      active: true, ownerDeviceId, generation, expiresAt, proofId: 'signed-route',
    }));

    for (let i = 0; i < 127; i++) {
      const owner = i % 2 === 0 ? 'owner-pc-1' : 'owner-pc-2';
      const memberId = i % 2 === 0 ? 'm1' : 'm2';
      await applyProviderShareDelegation(owner, {
        op: 'delegate', action: 'grant', shareId: `share-${i % 2}`, memberId,
        guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: `standby-${i}`,
        model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
      }, approve(owner));
    }

    let releaseCheck!: () => void;
    const checkGate = new Promise<void>(resolve => { releaseCheck = resolve; });
    let checkEntered!: () => void;
    const entered = new Promise<void>(resolve => { checkEntered = resolve; });
    const gatedCheck = vi.fn(async () => {
      checkEntered();
      await checkGate;
      return { active: true, ownerDeviceId: 'owner-pc-1', generation, expiresAt, proofId: 'signed-route' };
    });
    const blockedCheck = vi.fn(async () => ({
      active: true, ownerDeviceId: 'owner-pc-2', generation, expiresAt, proofId: 'signed-route',
    }));

    const slot128 = applyProviderShareDelegation('owner-pc-1', {
      op: 'delegate', action: 'grant', shareId: 'share-0', memberId: 'm1',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'standby-127',
      model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
    }, gatedCheck);
    await entered;
    await expect(applyProviderShareDelegation('owner-pc-2', {
      op: 'delegate', action: 'grant', shareId: 'share-1', memberId: 'm2',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'standby-128-race',
      model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
    }, blockedCheck)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(blockedCheck).not.toHaveBeenCalled();

    releaseCheck();
    await slot128;

    await expect(applyProviderShareDelegation('owner-pc-1', {
      op: 'delegate', action: 'grant', shareId: 'share-0', memberId: 'm1',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'standby-overflow',
      model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
    }, approve('owner-pc-1'))).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');

    await applyProviderShareDelegation('owner-pc-1', {
      op: 'delegate', action: 'grant', shareId: 'share-0', memberId: 'm1',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'standby-0',
      model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
    }, approve('owner-pc-1'));

    await applyProviderShareDelegation('owner-pc-2', {
      op: 'delegate', action: 'grant', shareId: 'share-1', memberId: 'm2',
      guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: 'primary-after-standby-cap',
      model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2 },
    }, approve('owner-pc-2'));
    expect(delegatedProviderShareSessionAllowed(
      providerShareGuestPeer('share-1', 'm2', 'laptop'),
      'primary-after-standby-cap',
    )).toBe(true);
  });
});

describe('provider share host snapshot', () => {
  it.each(['paused', 'removed'] as const)('does not revive a %s member from an in-flight snapshot', async (status) => {
    state.owned = [share([member('m1'), member('m2')])];
    const ev = { ...events(), prepareSnapshot: vi.fn(async () => undefined) };
    startProviderShareHost(ev);
    await refreshProviderShareHost('loaded');
    const old = state.owned;
    let finish!: (value: ProviderShareOwned[]) => void;
    const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      const polling = refreshProviderShareHost('poll');
      applyLocalMemberChange('m1', status);
      state.owned = [share(status === 'removed' ? [member('m2')] : [member('m1', status), member('m2')])];
      ev.changed.mockClear();
      ev.prepareSnapshot.mockClear();
      const readers = Array.from({ length: 80 }, () => refreshProviderShareHost('member'));
      finish(old);
      await Promise.all([polling, ...readers]);
      expect(providerShareGuestAccess(guest('m1'))).toBeNull();
      expect(providerShareGuestAccess(guest('m2'))).not.toBeNull();
      expect(ev.prepareSnapshot).toHaveBeenCalledExactlyOnceWith(state.owned);
      expect(ev.changed).toHaveBeenCalledExactlyOnceWith(state.owned);
      expect(list).toHaveBeenCalledTimes(2);
    } finally { list.mockRestore(); }
  });

  it('publishes completion of an unchanged partial snapshot without restarting permission repair', async () => {
    state.owned = [share([member('m1')])];
    state.ownedIncomplete = true;
    const published: Array<readonly ProviderShareOwned[] | null> = [];
    const access = vi.fn();
    const refreshed = vi.fn();
    const stop = onProviderShareHostChanged(() => published.push(getProviderShareHostCompleteSnapshot()));
    const stopAccess = onProviderShareHostChanged(access, { accessOnly: true });
    const stopRefresh = onProviderShareHostChanged(refreshed, { refreshed: true });
    try {
      startProviderShareHost(events());
      await refreshProviderShareHost('partial');
      expect(published).toEqual([null]);
      state.ownedIncomplete = false;
      await refreshProviderShareHost('complete');
      expect(published).toEqual([null, state.owned]);
      await refreshProviderShareHost('identical-complete');
      expect(published).toHaveLength(2);
      expect(access).toHaveBeenCalledTimes(1);
      expect(refreshed).toHaveBeenCalledTimes(3);
    } finally { stop(); stopAccess(); stopRefresh(); }
  });
  it('publishes real changes once and separates permission facts from request/display refreshes', async () => {
    state.owned = [share([member('m1'), member('m2')])];
    const changed = vi.fn(), access = vi.fn();
    const stop = onProviderShareHostChanged(changed);
    const stopAccess = onProviderShareHostChanged(access, { accessOnly: true });
    try {
      startProviderShareHost(events());
      await refreshProviderShareHost('first');
      await refreshProviderShareHost('identical');
      expect(changed).toHaveBeenCalledTimes(1);
      expect(access).toHaveBeenCalledTimes(1);
      state.owned = [{ ...state.owned[0], providerLabel: 'Updated', members: [...state.owned[0].members].reverse() }];
      await refreshProviderShareHost('display');
      expect(changed).toHaveBeenCalledTimes(2);
      expect(access).toHaveBeenCalledTimes(1);
      applyLocalMemberChange('m1', 'paused');
      expect(access).toHaveBeenCalledTimes(2);
      expect(providerShareGuestAccess(guest('m1'))).toBeNull();
    } finally { stop(); stopAccess(); }
  });
  it('rejects a post-grant incarnation mismatch and fails closed when the fresh read is offline', async () => {
    state.owned = [share([member('g1')])];
    const callbacks = events();
    startProviderShareHost(callbacks);
    await refreshProviderShareHost('test');
    const expected = { shareId: 'share-1', memberId: 'g1', joinedAt: member('g1').joinedAt };
    await expect(verifyProviderShareMemberGeneration(expected)).resolves.toBeUndefined();
    state.ownedError = true;
    await expect(verifyProviderShareMemberGeneration(expected)).rejects.toThrow('offline');
    state.ownedError = false;
    state.owned = [share([{ ...member('g1'), joinedAt: '2026-10-28T01:00:00.000Z' }])];
    await expect(verifyProviderShareMemberGeneration(expected)).rejects.toThrow('membership changed');
    await refreshProviderShareHost('test');
    expect(callbacks.revoked).toHaveBeenCalledWith({ shareId: 'share-1', memberId: 'g1' }, true);
  });

  it('purges when the server reuses a member ID with a different joinedAt, even if both snapshots are active', async () => {
    state.owned = [share([member('m1')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('g1');
    state.ownedError = true;
    await refreshProviderShareHost('offline');
    state.ownedError = false;
    state.owned = [share([{ ...member('m1'), joinedAt: '2026-10-02T00:00:00.000Z' }])];
    await refreshProviderShareHost('g2');
    expect(ev.revoked).toHaveBeenCalledWith({ shareId: 'share-1', memberId: 'm1' }, true);
  });

  it.each(['laptop', 'host-device'])('admits only active members while remote control and remote use stay on (%s)', async (deviceId) => {
    state.owned = [share([member('m1'), member('m2', 'paused')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    const activeGuest = guest('m1', deviceId);
    expect(providerShareGuestAccess(activeGuest)).toEqual({ shareId: 'share-1', memberId: 'm1', providerId: 'anthropic' });
    expect(providerShareGuestAccess(guest('m2', deviceId))).toBeNull();
    expect(providerShareGuestAccess(providerShareHostPeer('share-1', 'laptop'))).toBeNull();
    expect(providerShareGuestAccess('laptop')).toBeNull();
    state.allowed.clear();
    expect(providerShareGuestAccess(activeGuest)).toBeNull();
    state.allowed.add('anthropic');
    state.remoteControl = false;
    expect(providerShareGuestAccess(activeGuest)).toBeNull();
    state.remoteControl = true;
    state.scope = 'cloud:other:2';
    expect(providerShareGuestAccess(activeGuest)).toBeNull();
  });

  it('preserves readiness diagnostics when the real owner access projection is null', async () => {
    state.owned = [share([member('m1')])];
    let ready = true;
    startProviderShareHost({ ...events(), memberReady: () => ready });
    await refreshProviderShareHost('test');
    expect(ownedProviderShareGuestAccess(guest('m1'))).not.toBeNull();
    ready = false;
    expect(ownedProviderShareGuestAccess(guest('m1'))).toBeNull();
    expect(providerShareGuestDenial(guest('m1'))).toBe('member-cleanup-pending');
    ready = true;
    expect(ownedProviderShareGuestAccess(guest('m1'))).not.toBeNull();
    applyLocalMemberChange('m1', 'paused');
    expect(ownedProviderShareGuestAccess(guest('m1'))).toBeNull();
    expect(providerShareGuestDenial(guest('m1'))).toBe('member-not-active');
  });

  it('names the reason a guest is refused, for the diagnostic log', async () => {
    expect(providerShareGuestDenial(guest('m1'))).toBe('host-not-running');
    state.owned = [share([member('m1'), member('m2', 'paused')])];
    startProviderShareHost(events());
    expect(providerShareGuestDenial(guest('m1'))).toBe('snapshot-not-loaded');
    await refreshProviderShareHost('test');
    expect(providerShareGuestDenial(guest('m1'))).toBeNull();
    expect(providerShareGuestDenial(guest('m2'))).toBe('member-not-active');
    expect(providerShareGuestDenial(providerShareGuestPeer('share-9', 'm1', 'laptop'))).toBe('share-unknown');
    expect(providerShareGuestDenial(guest('m2', 'host-device'))).toBe('member-not-active');
    state.allowed.clear();
    expect(providerShareGuestDenial(guest('m1'))).toBe('provider-not-remote');
    state.allowed.add('anthropic');
    state.remoteControl = false;
    expect(providerShareGuestDenial(guest('m1'))).toBe('remote-control-off');
    state.remoteControl = true;
    state.scope = 'cloud:other:2';
    expect(providerShareGuestDenial(guest('m1'))).toBe('host-scope-stale');
  });

  it('offers the complete snapshot only after every share service was read', async () => {
    state.owned = [share([member('m1')])];
    state.ownedIncomplete = true;
    startProviderShareHost(events());
    await refreshProviderShareHost('partial');
    expect(getProviderShareHostLoadedSnapshot()).toHaveLength(1);
    expect(getProviderShareHostCompleteSnapshot()).toBeNull();
    state.ownedIncomplete = false;
    await refreshProviderShareHost('recovered');
    expect(getProviderShareHostCompleteSnapshot()?.map((item) => item.providerId)).toEqual([share([]).providerId]);
  });

  it('announces pending requests once and reconciles stale guests on the first snapshot', async () => {
    const request = { ...person, requestId: 'r1', pairingCode: '0427', createdAt: 'x', expiresAt: 'y' };
    state.owned = [share([member('m1')], [request])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    await refreshProviderShareHost('again');
    expect(ev.requested).toHaveBeenCalledTimes(1);
    expect(ev.requested.mock.calls[0][0]).toEqual(request);
    expect(ev.requested.mock.calls[0][2]).toBe(false);
    expect(ev.reconcile).toHaveBeenCalledTimes(1);
    const owned = ev.reconcile.mock.calls[0][0] as Map<string, Set<string>>;
    expect([...owned.get('share-1')!]).toEqual(['m1']);
  });

  it('revokes on pause and purges on removal, locally and from the server snapshot', async () => {
    state.owned = [share([member('m1'), member('m2'), member('m3')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    applyLocalMemberChange('m1', 'paused');
    expect(ev.revoked).toHaveBeenLastCalledWith({ shareId: 'share-1', memberId: 'm1' }, false);
    expect(providerShareGuestAccess(guest('m1'))).toBeNull();
    expect(providerShareGuestDenial(guest('m1', 'host-device'))).toBe('member-not-active');
    applyLocalMemberChange('m2', 'removed');
    expect(ev.revoked).toHaveBeenLastCalledWith({ shareId: 'share-1', memberId: 'm2' }, true);
    state.owned = [share([member('m1', 'paused')])];
    await refreshProviderShareHost('left');
    expect(ev.revoked).toHaveBeenLastCalledWith({ shareId: 'share-1', memberId: 'm3' }, true);
    const match = providerShareMemberMatcher({ shareId: 'share-1', memberId: 'm3' });
    expect(match(guest('m3', 'desktop-2'))).toBe(true);
    expect(match(guest('m1'))).toBe(false);
    expect(match('m3')).toBe(false);
  });
});

describe('provider share host purge after pause', () => {
  it('still purges a member that was paused before being removed or leaving', async () => {
    state.owned = [share([member('m1'), member('m2')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    applyLocalMemberChange('m1', 'paused');
    applyLocalMemberChange('m1', 'removed');
    expect(ev.revoked.mock.calls).toEqual([
      [{ shareId: 'share-1', memberId: 'm1' }, false],
      [{ shareId: 'share-1', memberId: 'm1' }, true],
    ]);
    applyLocalMemberChange('m2', 'paused');
    state.owned = [share([])];
    await refreshProviderShareHost('left');
    expect(ev.revoked).toHaveBeenLastCalledWith({ shareId: 'share-1', memberId: 'm2' }, true);
  });
});

describe('provider share approval follows the computer that generated the link', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps this computer quiet for requests on a link another computer generated, within the window only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    state.owned = [share([member('m1')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');

    await quietProviderShareRequests('anthropic');
    state.owned = [share([member('m1')], [pendingRequest('r1')])];
    await refreshProviderShareHost('remote-link');
    expect(ev.requested).toHaveBeenLastCalledWith(pendingRequest('r1'), expect.objectContaining({ shareId: 'share-1' }), true);
    expect(getProviderShareQuietRequestIds()).toEqual(['r1']);

    vi.setSystemTime(new Date(Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1));
    state.owned = [share([member('m1')], [pendingRequest('r1'), pendingRequest('r2')])];
    await refreshProviderShareHost('late');
    expect(ev.requested).toHaveBeenLastCalledWith(pendingRequest('r2'), expect.anything(), false);

    state.owned = [share([member('m1')], [pendingRequest('r2')])];
    await refreshProviderShareHost('handled');
    expect(getProviderShareQuietRequestIds()).toEqual([]);
  });

  it('resumes prompting here once this computer generates its own link', async () => {
    state.owned = [share([member('m1')])];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    await quietProviderShareRequests('anthropic');
    await clearProviderShareRequestQuiet('anthropic');
    state.owned = [share([member('m1')], [pendingRequest('r1')])];
    await refreshProviderShareHost('local-link');
    expect(ev.requested).toHaveBeenLastCalledWith(pendingRequest('r1'), expect.anything(), false);
    expect(getProviderShareQuietRequestIds()).toEqual([]);
  });

  it('keeps the quiet approval ownership across a host runtime restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    state.owned = [share([member('m1')])];
    const first = events();
    startProviderShareHost(first);
    await refreshProviderShareHost('test');
    await quietProviderShareRequests('anthropic');

    stopProviderShareHost();
    const restarted = events();
    startProviderShareHost(restarted);
    await refreshProviderShareHost('restart');
    state.owned = [share([member('m1')], [pendingRequest('after-restart')])];
    await refreshProviderShareHost('after-restart');

    expect(restarted.requested).toHaveBeenLastCalledWith(
      pendingRequest('after-restart'),
      expect.objectContaining({ shareId: 'share-1' }),
      true,
    );
    expect(getProviderShareQuietRequestIds()).toEqual(['after-restart']);

    vi.setSystemTime(new Date(Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1));
    stopProviderShareHost();
  });

  it('keeps watched approval ownership and de-duplication across a host runtime restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    state.owned = [share([member('m1')])];
    state.remoteOwned = [otherShare([])];
    const first = events();
    startProviderShareHost(first);
    await refreshProviderShareHost('test');
    await watchShare('group-host', 'anthropic');

    state.remoteOwned = [otherShare([pendingRequest('before-restart')])];
    await refreshProviderShareHost('before-restart');
    expect(first.watchedRequested).toHaveBeenCalledTimes(1);

    stopProviderShareHost();
    const restarted = events();
    startProviderShareHost(restarted);
    await refreshProviderShareHost('restart');
    expect(restarted.watchedRequested).not.toHaveBeenCalled();

    state.remoteOwned = [otherShare([pendingRequest('before-restart'), pendingRequest('after-restart')])];
    await refreshProviderShareHost('after-restart');
    expect(restarted.watchedRequested.mock.calls.map(([item]) => item.request.requestId)).toEqual(['after-restart']);

    vi.setSystemTime(new Date(Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1));
    stopProviderShareHost();
  });

  it('prompts here for a watched share on another computer without letting it into this computer\'s snapshot', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    state.owned = [share([member('m1')])];
    state.remoteOwned = [otherShare([pendingRequest('w0')]), otherShare([pendingRequest('o1')], 'openai')];
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('test');
    expect(ev.watchedRequested).not.toHaveBeenCalled();

    await watchShare('group-host', 'anthropic');
    state.remoteOwned = [otherShare([pendingRequest('w0'), pendingRequest('w1')]), otherShare([pendingRequest('o1')], 'openai')];
    await refreshProviderShareHost('watch');
    await refreshProviderShareHost('again');
    expect(ev.watchedRequested.mock.calls.map(([item]) => item.request.requestId)).toEqual(['w0', 'w1']);
    expect(ev.watchedRequested.mock.calls[1][0]).toEqual({
      request: pendingRequest('w1'),
      share: { shareId: 'share-anthropic-group', providerId: 'anthropic', providerLabel: 'Anthropic' },
      hostDeviceId: 'group-host',
    });
    expect(getProviderShareHostSnapshot().map((item) => item.shareId)).toEqual(['share-1']);
    expect(ev.requested).not.toHaveBeenCalled();

    forgetWatchedProviderShareRequest('w1');
    await refreshProviderShareHost('stale');
    expect(getProviderShareWatchedRequests().map((item) => item.request.requestId)).toEqual(['w0']);
    expect(ev.watchedRequested).toHaveBeenCalledTimes(2);

    state.remoteOwned = [otherShare([])];
    await refreshProviderShareHost('gone');
    expect(getProviderShareWatchedRequests()).toEqual([]);

    vi.setSystemTime(new Date(Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1));
    state.remoteOwned = [otherShare([pendingRequest('w2')])];
    await refreshProviderShareHost('late');
    expect(ev.watchedRequested).toHaveBeenCalledTimes(2);
  });

  it('continues polling a watched computer after reconnect even when this computer owns no shares', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    startProviderShareHost(events());
    await refreshProviderShareHost('start');
    await watchShare('group-host', 'anthropic');
    stopProviderShareHost();

    const restarted = events();
    startProviderShareHost(restarted);
    await refreshProviderShareHost('restart');
    state.remoteOwned = [otherShare([pendingRequest('after-reconnect')])];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(restarted.watchedRequested).toHaveBeenCalledWith(expect.objectContaining({
      request: pendingRequest('after-reconnect'), hostDeviceId: 'group-host',
    }));
    expect(getProviderShareHostSnapshot()).toEqual([]);
    stopProviderShareHost();
  });

  it('reads watched requests even when the local REST snapshot cannot be fetched', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    await watchShare('group-host', 'anthropic');
    state.ownedError = true;
    state.remoteOwned = [otherShare([pendingRequest('remote-only')])];
    await refreshProviderShareHost('local-offline');
    expect(ev.watchedRequested).toHaveBeenCalledWith(expect.objectContaining({ request: pendingRequest('remote-only') }));
  });

  it('continues remote polling while a local REST read is still pending', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    let finishLocal!: (shares: ProviderShareOwned[]) => void;
    const localRead = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(() =>
      new Promise((resolve) => { finishLocal = resolve; }));
    const ev = events();
    startProviderShareHost(ev);
    await watchShare('group-host', 'anthropic');
    state.remoteOwned = [otherShare([pendingRequest('local-still-pending')])];
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ev.watchedRequested).toHaveBeenCalledWith(expect.objectContaining({ request: pendingRequest('local-still-pending') }));
      expect(localRead).toHaveBeenCalledTimes(1);
    } finally {
      finishLocal([]);
      await refreshProviderShareHost('finish-local');
      localRead.mockRestore();
      stopProviderShareHost();
    }
  });

  it('keeps pending requests on a failed computer while applying successful updates from another computer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    await watchShare('group-host', 'anthropic');
    await watchShare('another-host', 'anthropic');
    state.remoteOwned = [
      otherShare([pendingRequest('keep-offline')]),
      { ...otherShare([pendingRequest('remove-online')]), hostDeviceId: 'another-host' },
    ];
    await refreshProviderShareHost('both-online');
    readWatchedShares.mockImplementation(async (hostDeviceId) => {
      if (hostDeviceId === 'group-host') throw new Error('offline');
      return [{ ...otherShare([pendingRequest('new-online')]), hostDeviceId }];
    });
    await refreshProviderShareHost('one-offline');
    expect(getProviderShareWatchedRequests().map((item) => item.request.requestId).sort()).toEqual(['keep-offline', 'new-online']);
  });

  it('does not let one pending remote read delay local requests or another watched computer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    await watchShare('group-host', 'anthropic');
    await watchShare('another-host', 'anthropic');
    let finishOffline!: (shares: ProviderShareOwned[]) => void;
    let onlineRequest = 'online';
    readWatchedShares.mockImplementation((hostDeviceId) => hostDeviceId === 'group-host'
      ? new Promise((resolve) => { finishOffline = resolve; })
      : Promise.resolve([{ ...otherShare([pendingRequest(onlineRequest)]), hostDeviceId }]));
    state.owned = [share([], [pendingRequest('local')])];
    const refreshing = refreshProviderShareHost('slow-peer');
    try {
      await vi.waitFor(() => {
        expect(ev.requested).toHaveBeenCalledWith(pendingRequest('local'), expect.anything(), false);
        expect(ev.watchedRequested).toHaveBeenCalledWith(expect.objectContaining({ request: pendingRequest('online') }));
      });
      state.owned = [share([], [pendingRequest('local-next')])];
      onlineRequest = 'online-next';
      await refreshProviderShareHost('next-round-with-slow-peer');
      expect(ev.requested).toHaveBeenLastCalledWith(pendingRequest('local-next'), expect.anything(), false);
      expect(ev.watchedRequested).toHaveBeenLastCalledWith(expect.objectContaining({ request: pendingRequest('online-next') }));
      expect(readWatchedShares.mock.calls.filter(([hostDeviceId]) => hostDeviceId === 'group-host')).toHaveLength(1);
    } finally {
      finishOffline([]);
      await refreshing;
    }
  });

  it('discards a watched snapshot that completes after an account switch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00.000Z'));
    const ev = events();
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    await watchShare('group-host', 'anthropic');
    let finish!: (shares: ProviderShareOwned[]) => void;
    readWatchedShares.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const refreshing = refreshProviderShareHost('before-switch');
    state.scope = 'cloud:other:2';
    finish([otherShare([pendingRequest('old-owner')])]);
    await refreshing;
    expect(ev.watchedRequested).not.toHaveBeenCalled();
    expect(getProviderShareWatchedRequests()).toEqual([]);
  });
});

describe('provider share guest routing', () => {
  it('rechecks a missing share on explicit catalog retry without refreshing ordinary lookups', async () => {
    state.received = [];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const list = vi.spyOn(providerShareApi, 'listReceived').mockClear();
    state.received = [received('active')];
    await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).rejects.toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    expect(list).not.toHaveBeenCalled();
    const retry = () => resolveRemoteAgentTargetWhenReady('share:share-1', { retryDirectory: true });
    const target = providerShareHostPeer('share-1', 'owner-mac');
    await expect(Promise.all([retry(), retry()])).resolves.toEqual([target, target]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('recovers an unavailable share on an explicit catalog retry and joins concurrent retries', async () => {
    state.received = [received('active')];
    const list = vi.spyOn(providerShareApi, 'listReceived');
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    state.receivedError = true;
    await refreshReceivedShares('poll');
    list.mockClear();
    await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
    expect(list).not.toHaveBeenCalled();
    state.receivedError = false;
    const retry = () => resolveRemoteAgentTargetWhenReady('share:share-1', { retryDirectory: true });
    const target = providerShareHostPeer('share-1', 'owner-mac');
    await expect(Promise.all([retry(), retry()])).resolves.toEqual([target, target]);
    expect(list).toHaveBeenCalledTimes(1);
    await expect(retry()).resolves.toBe(target);
    expect(list).toHaveBeenCalledTimes(1);
  });


  it.each([
    ['offline', 'DEVICE_LINK_NOT_CONNECTED'],
    ['removed', 'REMOTE_AGENT_SHARE_REMOVED'],
    ['paused', 'REMOTE_AGENT_SHARE_PAUSED'],
  ])('does not route an explicitly retried share when the refreshed list says %s', async (status, error) => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    state.receivedError = true;
    await refreshReceivedShares('poll');
    const list = vi.spyOn(providerShareApi, 'listReceived');
    state.receivedError = status === 'offline';
    state.received = status === 'paused' ? [received('paused')] : [];
    const retry = () => resolveRemoteAgentTargetWhenReady('share:share-1', { retryDirectory: true });
    await expect(retry()).rejects.toThrow(error);
    await expect(retry()).rejects.toThrow(error);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('distinguishes an authoritative empty membership list from startup, failure, disconnect and account switch', async () => {
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual([]);
    state.receivedError = true;
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual([]);
    state.receivedError = false;
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot()).toMatchObject({ confirmedRegions: ['global'], received: [], ownerStamp: { dataOwnerId: state.scope } });
    state.scope = 'cloud:other:2';
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual([]);
    stopProviderShareGuest();
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual([]);
  });
  const received = (status: 'active' | 'paused'): ProviderShareReceived => ({
    shareId: 'share-1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'owner-mac',
    deviceName: "Magi's Mac Mini", owner: { displayName: 'Magi', avatarUrl: null, region: 'global' }, status,
    hostOnline: true, hostCapable: true,
  });

  it('previews a remote invitation without joining and returns only display fields, then joins on acceptance', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const link = 'https://device-link.cindy.app/provider-share/join#' + 'B'.repeat(43);
    const preview = { ...received('active'), state: 'unused' as const, expiresAt: '2027-01-01T00:00:00Z' };
    vi.mocked(providerShareApi.preview).mockResolvedValueOnce(preview).mockResolvedValueOnce(preview);
    const send = vi.mocked(providerShareApi.sendRequest).mockClear().mockResolvedValueOnce({
      status: 'approved', requestId: 'r1', pairingCode: '0000', expiresAt: preview.expiresAt, shareId: 'share-1', memberId: 'm1',
    });
    await expect(receiveRemoteProviderShare({ operation: 'preview', link })).resolves.toEqual({
      status: 'preview', owner: 'Magi', provider: 'Anthropic',
    });
    expect(send).not.toHaveBeenCalled();
    state.received = [received('active')];
    await expect(receiveRemoteProviderShare({ operation: 'accept', link })).resolves.toEqual({ status: 'approved' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(findReceivedShare('share-1')?.memberId).toBe('m1');
  });

  it.each(['preview', 'accept'] as const)('tells the phone whether the joined share is paused on %s', async (operation) => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    const encryptedLink = buildAgentNetSharingInvitation({
      v: 2, kind: 'provider-share', invitation: 'C'.repeat(43), networkId: 'network-1', rootPublicKey: 'A'.repeat(43),
      resourceId: 'share-1', hostDeviceId: 'owner-mac', region: 'global',
    }, 'https://device-link.cindy.app');
    const alreadyMember = async () => { throw createIpcError('PROVIDER_SHARE_ALREADY_MEMBER', 'member'); };
    const publicLink = 'https://device-link.cindy.app/provider-share/join#' + 'D'.repeat(43);
    const agentNetApi = { ...providerShareApi, preview: alreadyMember, sendRequest: alreadyMember };
    vi.mocked(resolveAgentNetProviderShareLink).mockImplementation(link => link === encryptedLink
      ? { invitation: 'C'.repeat(43), api: agentNetApi } : null);
    try {
      state.received = [received('active')];
      await refreshReceivedShares('initial');
      state.received = [received('paused')];
      await expect(receiveRemoteProviderShare({ operation, link: encryptedLink })).resolves.toEqual({ status: 'member', memberStatus: 'paused' });
      state.received = [received('active')];
      await expect(receiveRemoteProviderShare({ operation, link: encryptedLink })).resolves.toEqual({ status: 'member', memberStatus: 'active' });
      state.received = [];
      await expect(receiveRemoteProviderShare({ operation, link: encryptedLink })).resolves.toEqual({ status: 'member' });
      state.received = [received('paused')];
      vi.mocked(providerShareApi.preview).mockImplementationOnce(alreadyMember);
      if (operation === 'accept') vi.mocked(providerShareApi.sendRequest).mockImplementationOnce(alreadyMember);
      await expect(receiveRemoteProviderShare({ operation, link: publicLink })).resolves.toEqual({ status: 'member' });
    } finally {
      vi.mocked(resolveAgentNetProviderShareLink).mockImplementation(() => null);
    }
  });

  it.each([
    { operation: 'preview', failure: 'retained row' },
    { operation: 'accept', failure: 'retained row' },
    { operation: 'preview', failure: 'failed list' },
    { operation: 'accept', failure: 'failed list' },
  ] as const)('omits an outdated member status on $operation after a $failure refresh', async ({ operation, failure }) => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    const active = received('active');
    state.received = [active];
    await refreshReceivedShares('initial');
    const link = buildAgentNetSharingInvitation({
      v: 2, kind: 'provider-share', invitation: 'C'.repeat(43), networkId: 'network-1', rootPublicKey: 'A'.repeat(43),
      resourceId: 'share-1', hostDeviceId: 'owner-mac', region: 'global',
    }, 'https://device-link.cindy.app');
    const alreadyMember = async () => { throw createIpcError('PROVIDER_SHARE_ALREADY_MEMBER', 'member'); };
    const api = { ...providerShareApi, sendRequest: alreadyMember, preview: operation === 'preview' ? alreadyMember
      : async () => ({ ...active, state: 'unused' as const, expiresAt: '2027-01-01T00:00:00Z' }) };
    vi.mocked(resolveAgentNetProviderShareLink).mockReturnValue({ invitation: 'C'.repeat(43), identityCard: 'card', api });
    try {
      state.received = [received('paused')];
      const list = vi.spyOn(providerShareApi, 'listReceived');
      if (failure === 'failed list') list.mockRejectedValueOnce(new Error('unavailable'));
      else list.mockResolvedValueOnce(Object.assign([active], {
        authorityIncomplete: true as const, retainedShareIds: ['share-1'], shareBudgets: [{ shareId: 'share-1', remainingMs: 60_000 }],
      }));
      await expect(receiveRemoteProviderShare({ operation, link })).resolves.toEqual({ status: 'member' });
      expect(findReceivedShare('share-1')?.status).toBe(failure === 'retained row' ? 'active' : undefined);
      await expect(receiveRemoteProviderShare({ operation, link })).resolves.toEqual({ status: 'member', memberStatus: 'paused' });
    } finally {
      vi.mocked(resolveAgentNetProviderShareLink).mockImplementation(() => null);
    }
  });

  it('keeps only the controlled cause code when an invitation fails', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    const link = 'https://device-link.cindy.app/provider-share/join#' + 'F'.repeat(43);
    vi.mocked(providerShareApi.preview).mockRejectedValueOnce(Object.assign(new Error(link), {
      code: 'PROVIDER_SHARE_IDENTITY_INVALID',
    }));
    guestWarning.mockClear();
    await expect(receiveRemoteProviderShare({ operation: 'preview', link })).rejects.toMatchObject({
      code: 'SHARE_UNAVAILABLE', message: expect.not.stringContaining(link),
    });
    expect(guestWarning).toHaveBeenCalledWith('remote provider share failed', {
      operation: 'preview', code: 'PROVIDER_SHARE_IDENTITY_INVALID',
    });
    expect(JSON.stringify(guestWarning.mock.calls)).not.toContain(link);
  });

  it('rejects unrelated commands, malformed links and used invitations without sending requests', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    const send = vi.mocked(providerShareApi.sendRequest).mockClear();
    const link = 'https://device-link.cindy.app/provider-share/join#' + 'C'.repeat(43);
    await expect(receiveRemoteProviderShare({ operation: 'leave', link })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(receiveRemoteProviderShare({ operation: 'accept', link: '' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(receiveRemoteProviderShare({ operation: 'preview', link: 'bogus' })).resolves.toEqual({ status: 'invalid' });
    vi.mocked(providerShareApi.preview).mockResolvedValueOnce({
      ...received('active'), state: 'used', expiresAt: '2027-01-01T00:00:00Z',
    });
    await expect(receiveRemoteProviderShare({ operation: 'preview', link })).resolves.toEqual({ status: 'invalid' });
    expect(send).not.toHaveBeenCalled();
  });

  it('reports an unavailable invitation as invalid instead of a retryable failure', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    const link = 'https://device-link.cindy.app/provider-share/join#' + 'D'.repeat(43);
    vi.mocked(providerShareApi.preview).mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'NOT_FOUND' }));
    await expect(receiveRemoteProviderShare({ operation: 'preview', link })).resolves.toEqual({ status: 'invalid' });
    vi.mocked(providerShareApi.preview).mockResolvedValueOnce({
      ...received('active'), state: 'unused', expiresAt: '2027-01-01T00:00:00Z',
    });
    vi.mocked(providerShareApi.sendRequest).mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'NOT_FOUND' }));
    await expect(receiveRemoteProviderShare({ operation: 'accept', link })).resolves.toEqual({ status: 'invalid' });
  });

  it.each(['preview', 'send'] as const)('reads the current membership after a same-region %s reports already joined', async (action) => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const oldList = Promise.withResolvers<ProviderShareReceived[]>();
    const list = vi.spyOn(providerShareApi, 'listReceived').mockReturnValueOnce(oldList.promise);
    const pendingRead = refreshReceivedShares('poll');
    const membershipError = Object.assign(new Error('Already joined'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    const reply = Promise.withResolvers<void>();
    const rejectMembership = async () => {
      reply.resolve();
      throw membershipError;
    };
    const invitation = { invitation: 'a'.repeat(43), server: 'https://device-link.cindy.app' };
    if (action === 'send') {
      vi.mocked(providerShareApi.preview).mockResolvedValueOnce({
        ...received('active'), state: 'unused', expiresAt: '2027-01-01T00:00:00Z',
      });
      vi.mocked(providerShareApi.sendRequest).mockImplementationOnce(rejectMembership);
    } else vi.mocked(providerShareApi.preview).mockImplementationOnce(rejectMembership);
    state.received = [received('active')];
    const joining = action === 'preview' ? previewProviderShare(invitation) : sendProviderShareRequest(invitation);
    const result = expect(joining).rejects.toBe(membershipError);
    await reply.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    oldList.resolve([]);
    await Promise.all([pendingRead, result]);
    expect(getReceivedSharesSnapshot().received).toEqual(state.received);
    expect(findReceivedShare('share-1')?.memberId).toBe('m1');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('keeps a late membership reply scoped to the guest who opened the link', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    const reply = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    vi.mocked(providerShareApi.preview).mockImplementationOnce(() => {
      started.resolve();
      return reply.promise;
    });
    const result = previewProviderShare({ invitation: 'a'.repeat(43), server: 'https://device-link.cindy.app' });
    await started.promise;
    state.scope = 'cloud:other:2';
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('new-account');
    const list = vi.spyOn(providerShareApi, 'listReceived');
    const readsBeforeReply = list.mock.calls.length;
    reply.reject(Object.assign(new Error('Already joined'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' }));
    await expect(result).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    expect(list).toHaveBeenCalledTimes(readsBeforeReply);
    expect(getReceivedSharesSnapshot()).toMatchObject({ ownerStamp: { dataOwnerId: state.scope }, received: [] });
  });

  it.each(['success', 'denial'])('keeps guest routing after projection repair, discards a late %s and still applies a fresh pause', async outcome => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('before-repair');
    const pending = Promise.withResolvers<ProviderShareReceived[]>();
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementationOnce(() => pending.promise);
    const oldRead = refreshReceivedShares('old-projection');
    try {
      state.boundaryPending = true;
      expect(findReceivedShare('share-1')).toBeNull();
      state.projection++;
      state.boundaryPending = false;
      expect(findReceivedShare('share-1')?.status).toBe('active');
      if (outcome === 'denial') pending.reject({ status: 403 });
      else pending.resolve([received('paused')]);
      await oldRead;
      expect(findReceivedShare('share-1')?.status).toBe('active');
      state.received = [received('paused')];
      await refreshReceivedShares('real-pause');
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_PAUSED/);
    } finally {
      pending.resolve([]);
      await oldRead;
      list.mockRestore();
    }
  });

  it.each([false, true])('publishes expiry of a guest source while another renews (old timer delayed: %s)', async delayed => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const rows = [received('active'), { ...received('active'), shareId: 'other-share', memberId: 'other-member' }];
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([...rows], {
      shareBudgets: rows.map(row => ({ shareId: row.shareId, remainingMs: 5_000 })),
      authoritySource: (id: string) => id,
    }));
    const changed = vi.fn();
    try {
      startProviderShareGuest({ changed, settled: vi.fn() });
      await refreshReceivedShares('near-deadline');
      changed.mockClear();
      if (delayed) vi.setSystemTime(Date.now() + 5_001);
      publishProviderShareAuthorityObservation({ received: true, incomplete: false, shareIds: new Set(), isCurrent: () => true,
        receivedList: { sourceKey: 'share-1', previousShareIds: new Set(['share-1']), shares: [rows[0]],
          confirmedAt: { wall: Date.now(), mono: performance.now() } } });
      if (!delayed) await vi.advanceTimersByTimeAsync(5_001);
      expect(findReceivedShare('share-1')).not.toBeNull();
      expect(findReceivedShare('other-share')).toBeNull();
      expect(getReceivedSharesSnapshot().unavailableShareIds).toEqual(['other-share']);
      await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith([rows[0]], true));
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it('restores a refused guest source before aggregation and retains its refused neighbour', async () => {
    const rows = [received('active'), { ...received('active'), shareId: 'other-share', memberId: 'other-member' }];
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([...rows], {
      shareBudgets: rows.map(row => ({ shareId: row.shareId, remainingMs: 120_000 })), authoritySource: (id: string) => id,
    }));
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('loaded');
      publishProviderShareAuthorityObservation({ received: true, incomplete: true, shareIds: new Set(rows.map(row => row.shareId)), isCurrent: () => true });
      expect(findReceivedShare('share-1')).toBeNull();
      publishProviderShareAuthorityObservation({ received: true, incomplete: false, shareIds: new Set(), isCurrent: () => true,
        receivedList: { sourceKey: 'share-1', previousShareIds: new Set(['share-1']), shares: [rows[0]],
          confirmedAt: { wall: Date.now(), mono: performance.now() } } });
      expect(findReceivedShare('share-1')).not.toBeNull();
      expect(findReceivedShare('other-share')).toBeNull();
      expect(getReceivedSharesSnapshot().confirmedRegions).toEqual([]);
    } finally { stopProviderShareGuest(); list.mockRestore(); }
  });

  it('installs Guest reductions before a recovery publishes another source expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const rows = [received('active'), { ...received('active'), shareId: 'paused-peer', memberId: 'peer' },
      { ...received('active'), shareId: 'expired-source', memberId: 'expired' }];
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([...rows], {
      shareBudgets: rows.map(row => ({ shareId: row.shareId, remainingMs: row.shareId === 'expired-source' ? 1_000 : 120_000 })),
      authoritySource: (id: string) => id === 'expired-source' ? id : 'recovering-source',
    }));
    const changed = vi.fn();
    try {
      startProviderShareGuest({ changed, settled: vi.fn() }); await refreshReceivedShares('loaded');
      changed.mockClear(); vi.setSystemTime(Date.now() + 1_001);
      publishProviderShareAuthorityObservation({ received: true, incomplete: false, shareIds: new Set(), isCurrent: () => true,
        receivedList: { sourceKey: 'recovering-source', previousShareIds: new Set(['share-1', 'paused-peer']),
          shares: [rows[0], { ...rows[1], status: 'paused' }], confirmedAt: { wall: Date.now(), mono: performance.now() } } });
      expect(changed).toHaveBeenCalled();
      expect(changed.mock.calls.every(([shown]) => shown.every((row: ProviderShareReceived) => row.shareId === 'share-1'))).toBe(true);
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it('publishes idle Guest expiry within a clock recheck after a wall jump', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const row = received('active');
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([row], {
      shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }], authoritySource: () => 'fixture',
    }));
    const changed = vi.fn();
    try {
      startProviderShareGuest({ changed, settled: vi.fn() });
      await refreshReceivedShares('loaded');
      changed.mockClear(); list.mockClear();
      vi.setSystemTime(Date.now() + 120_001);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(changed).toHaveBeenLastCalledWith([], true);
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
      expect(list).not.toHaveBeenCalled();
      changed.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(changed).not.toHaveBeenCalled();
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it.each(['timer', 'read'] as const)('latches Guest authority expiry after a wall rollback (%s)', async observation => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const row = received('active');
    let retained = false;
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([row], {
      shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }], authoritySource: () => 'fixture',
      ...(retained ? { authorityIncomplete: true as const, retainedShareIds: [row.shareId] } : {}),
    }));
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }); await refreshReceivedShares('loaded');
      const before = Date.now();
      vi.setSystemTime(before + 120_001);
      if (observation === 'timer') await vi.advanceTimersByTimeAsync(1_000);
      else expect(findReceivedShare(row.shareId)).toBeNull();
      vi.setSystemTime(before);
      expect(findReceivedShare(row.shareId)).toBeNull();
      expect(getReceivedSharesSnapshot().unavailableShareIds).toContain(row.shareId);
      retained = true;
      await refreshReceivedShares('retained-after-rollback');
      expect(findReceivedShare(row.shareId)).toBeNull();
      retained = false;
      await refreshReceivedShares('fresh-after-rollback');
      expect(findReceivedShare(row.shareId)).not.toBeNull();
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it('charges slow retained Guest refreshes once and expires only the failed source at its original deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const rows = [received('active'), { ...received('active'), shareId: 'healthy-share', memberId: 'healthy' }];
    const initialWall = Date.now();
    const list = vi.spyOn(providerShareApi, 'listReceived').mockResolvedValue(Object.assign([...rows], {
      shareBudgets: rows.map(row => ({ shareId: row.shareId, remainingMs: 120_000 })), authoritySource: (id: string) => id,
    }));
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }); await refreshReceivedShares('initial');
      for (let attempt = 0; attempt < 3; attempt++) {
        await vi.advanceTimersByTimeAsync(20_000);
        const remainingMs = 120_000 - (Date.now() - initialWall);
        const pending = Promise.withResolvers<ProviderShareReceived[]>();
        list.mockImplementationOnce(() => pending.promise);
        const refreshing = refreshReceivedShares('slow-source');
        await vi.advanceTimersByTimeAsync(5_000);
        publishProviderShareAuthorityObservation({ received: true, incomplete: false, shareIds: new Set(), isCurrent: () => true,
          receivedList: { sourceKey: 'healthy-share', previousShareIds: new Set(['healthy-share']), shares: [rows[1]],
            confirmedAt: { wall: Date.now(), mono: performance.now() } } });
        await vi.advanceTimersByTimeAsync(5_000);
        pending.resolve(Object.assign([...rows], { authorityIncomplete: true as const, retainedShareIds: ['share-1'],
          shareBudgets: [{ shareId: 'share-1', remainingMs }, { shareId: 'healthy-share', remainingMs: 120_000 }],
          authoritySource: (id: string) => id }));
        await refreshing;
        expect(findReceivedShare('share-1')).not.toBeNull();
        expect(findReceivedShare('healthy-share')).not.toBeNull();
      }
      await vi.advanceTimersByTimeAsync(29_999);
      expect(findReceivedShare('share-1')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(findReceivedShare('share-1')).toBeNull();
      expect(findReceivedShare('healthy-share')).not.toBeNull();
      expect(list).toHaveBeenCalledTimes(4);
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it.each(['wall', 'mono'] as const)('bounds retained budgets across slow refreshes and independent %s clock changes', clock => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const continuity = new ProviderShareListContinuity(vi.fn());
    const initialWall = Date.now(), initialMono = performance.now();
    const listing = (remainingMs: number, retained = false) => Object.assign([], {
      shareBudgets: [{ shareId: 'share-1', remainingMs }], ...(retained ? { retainedShareIds: ['share-1'] } : {}),
    });
    const mono = vi.spyOn(performance, 'now');
    const at = (elapsed: number) => {
      vi.setSystemTime(initialWall + (clock === 'wall' ? elapsed : -elapsed));
      mono.mockReturnValue(initialMono + (clock === 'mono' ? elapsed : 0));
    };
    try {
      continuity.update(listing(120_000), initialWall, initialMono);
      at(60_000);
      const requested = { wall: Date.now(), mono: performance.now() };
      at(90_000);
      continuity.update(listing(60_000, true), requested.wall, requested.mono);
      expect(continuity.isUnavailable('share-1')).toBe(false);
      at(120_000);
      expect(continuity.isUnavailable('share-1')).toBe(true);
      at(0);
      continuity.update(listing(120_000, true), initialWall, initialMono);
      expect(continuity.isUnavailable('share-1')).toBe(true);
    } finally { continuity.stop(); mono.mockRestore(); vi.useRealTimers(); }
  });

  it('keeps a mixed-source metadata projection on the oldest usable confirmation', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const rows = [received('active'), { ...received('active'), shareId: 'healthy-share', memberId: 'healthy' }];
    let partial = false;
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => Object.assign([...rows], {
      shareBudgets: rows.map(row => ({ shareId: row.shareId, remainingMs: 120_000 })),
      authoritySource: (id: string) => id,
      ...(partial ? { authorityIncomplete: true as const, retainedShareIds: ['share-1'] } : {}),
    }));
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }); await refreshReceivedShares('initial');
      const initial = getReceivedSharesSnapshot().regionBudget!.global!;
      partial = true;
      await vi.advanceTimersByTimeAsync(1_000); await refreshReceivedShares('partial');
      const mixed = getReceivedSharesSnapshot().regionBudget!.global!;
      expect(mixed.id).toBe(initial.id);
      expect(mixed.remainingMs).toBeLessThanOrEqual(initial.remainingMs - 1_000);
      expect(findReceivedShare('healthy-share')).not.toBeNull();
      partial = false;
      await refreshReceivedShares('all-fresh');
      expect(getReceivedSharesSnapshot().regionBudget!.global!.order).toBeGreaterThan(initial.order!);
    } finally { stopProviderShareGuest(); list.mockRestore(); vi.useRealTimers(); }
  });

  it('removes a departed share before a pending list settles and retains its neighbour', async () => {
    const neighbour = { ...received('active'), shareId: 'share-2', memberId: 'm2' };
    state.received = [received('active'), neighbour];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('loaded');
    const old = state.received;
    let finish!: (value: ProviderShareReceived[]) => void;
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const leaveDone = Promise.withResolvers<void>();
    vi.mocked(providerShareApi.leave).mockImplementationOnce(async () => {
      state.received = [neighbour];
      state.receivedError = true;
      leaveDone.resolve();
    });
    try {
      const polling = refreshReceivedShares('poll');
      const leaving = leaveProviderShare('m1');
      await Promise.race([leaveDone.promise, leaving]);
      await Promise.resolve();
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
      finish(old);
      await Promise.all([polling, leaving]);
      expect(getReceivedSharesSnapshot().received).toEqual([neighbour]);
      expect(getReceivedSharesSnapshot().unavailableShareIds).toEqual(['share-2']);
      state.receivedError = false;
      await refreshReceivedShares('recovered');
      expect(resolveRemoteAgentTarget('share:share-2')).toBe(providerShareHostPeer('share-2', 'owner-mac'));
      expect(list).toHaveBeenCalledTimes(3);
    } finally { finish(old); list.mockRestore(); }
  });

  it.each(['account', 'logout', 'boundary', 'stopped'])('does not expose a loaded snapshot after %s invalidation', async (reason) => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().received).toEqual(state.received);
    if (reason === 'account') state.scope = 'cloud:other:2';
    else if (reason === 'logout') state.authenticated = false;
    else if (reason === 'boundary') state.boundaryPending = true;
    else stopProviderShareGuest();
    expect(getReceivedSharesSnapshot().received).toEqual([]);
  });

  it('keeps task ids within the device id limit and maps them to the owner computer', async () => {
    expect(providerShareAgentDeviceId('share-1')).toBe('share:share-1');
    expect(() => providerShareAgentDeviceId('x'.repeat(123))).toThrow();
    expect(parseProviderShareAgentDeviceId('share:share-1')).toBe('share-1');
    expect(parseProviderShareAgentDeviceId('owner-mac')).toBeNull();
    expect(resolveRemoteAgentTarget('owner-mac')).toBe('owner-mac');

    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).resolves.toBe(providerShareHostPeer('share-1', 'owner-mac'));
    expect(() => resolveRemoteAgentTarget('share:share-2')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    state.legacyHidden.add('share-2');
    expect(() => resolveRemoteAgentTarget('share:share-2')).toThrow(/^\[REMOTE_AGENT_SHARE_LEGACY_DISABLED\]/);
    state.legacyHidden.clear();
  });

  it('retires only the changed share metadata target, not its neighbour', async () => {
    const other: ProviderShareReceived = { ...received('active'), shareId: 'share-2', memberId: 'm2',
      providerId: 'other-provider', providerLabel: 'Other', hostDeviceId: 'other-mac' };
    state.received = [received('active'), other];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('test');
    const changed = captureProviderMetadataContinuityScope(providerShareHostPeer('share-1', 'owner-mac'));
    const neighbour = captureProviderMetadataContinuityScope(providerShareHostPeer('share-2', 'other-mac'));
    expect(changed()).toBe(true);
    expect(neighbour()).toBe(true);

    state.received = [received('paused'), other];
    await refreshReceivedShares('test');
    expect(changed()).toBe(false);
    expect(neighbour()).toBe(true);

    noteProviderShareAccessFailure('share-2');
    expect(neighbour()).toBe(false);
    expect(changed()).toBe(false);
  });

  it('keeps an unchanged share access epoch when another share crosses the old capacity', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => ({
      ...received('active'), shareId: `share-${index}`, memberId: `member-${index}`,
    }));
    state.received = many(1024);
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('test');
    const epoch = providerShareAccessEpoch('share-0');
    expect(epoch).not.toBe(0);

    state.received = many(1025);
    await refreshReceivedShares('test');
    expect(providerShareAccessEpoch('share-0')).toBe(epoch);
  });

  it('reports a paused share instead of routing to it', async () => {
    state.received = [received('paused')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).rejects.toThrow(/REMOTE_AGENT_SHARE_PAUSED/);
  });

  it('treats a missing runtime as not connected rather than removed', async () => {
    await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
  });

  describe('local credential-consent preference', () => {
    it('honors saved trust when the source becomes retained without allowing a new trust write', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('loaded');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
      publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: true,
        retainedShareIds: new Set(['share-1']), isCurrent: () => true });
      expect(findReceivedShareForExecution('share-1')).not.toBeNull();
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
      expect(receivedShareCredentialTrustInfo('share:share-1')).toBeNull();
      await expect(trustReceivedShareCredentialConsent('share:share-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('exposes verified trust metadata and persists share trust only while the share is active and confirmed', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');

      expect(receivedShareCredentialTrustInfo('share:share-1')).toEqual({
        ownerName: 'Magi',
        providerLabel: 'Anthropic',
      });
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);

      await trustReceivedShareCredentialConsent('share:share-1');
      await flushProviderShareGuestPrefs();
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);

      state.received = [received('paused')];
      await refreshReceivedShares('paused');
      expect(receivedShareCredentialTrustInfo('share:share-1')).toBeNull();
      await expect(trustReceivedShareCredentialConsent('share:share-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(trustReceivedShareCredentialConsent('not-a-share')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('keeps trust through refresh failure, pause and owner removal', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);

      state.receivedError = true;
      await refreshReceivedShares('test');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);

      state.receivedError = false;
      state.received = [received('paused')];
      await refreshReceivedShares('test');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);

      state.received = [];
      await refreshReceivedShares('test');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      await expect(resolveRemoteAgentTargetWhenReady('share:share-1')).rejects.toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    });

    it.each([401, 403, 200])('preserves existing trust after a %s response leaves the share absent', async (statusCode) => {
      const original = received('active');
      state.received = [original];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('initial');
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, true);

      if (statusCode !== 200) {
        vi.spyOn(providerShareApi, 'listReceived').mockRejectedValueOnce(
          Object.assign(new Error('Share list not authorized'), { statusCode }),
        );
      }
      state.received = [];
      await refreshReceivedShares('temporary-unavailability');
      await flushProviderShareGuestPrefs();
      expect(getReceivedSharesSnapshot().received).toEqual([]);
      expect(skipsReceivedShareCredentialConsent(`share:${original.shareId}`)).toBe(true);

      state.received = [original];
      await refreshReceivedShares('recovered');
      expect(getReceivedSharesSnapshot().received).toEqual([original]);
      const prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
      expect({ onDisk: prefs.shares[original.shareId], trusted: isProviderShareCredentialConsentSkipped(original.shareId) })
        .toEqual({ onDisk: { region: original.owner.region, skipCredentialConsent: true }, trusted: true });
    });

    it('requires consent after the guest leaves and rejoins the same share', async () => {
      const original = received('active');
      const events = { changed: vi.fn(), settled: vi.fn() };
      state.received = [original];
      startProviderShareGuest(events);
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);

      state.received = [];
      await leaveProviderShare('m1');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
      expect(getReceivedSharesSnapshot().leftMemberIds).toEqual(['m1']);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);

      stopProviderShareGuest();
      configureProviderShareGuestPrefs({ resolvePath: prefsFile });
      state.received = [original];
      startProviderShareGuest(events);
      await refreshReceivedShares('rejoined-same-member');
      expect(getReceivedSharesSnapshot().received).toEqual([original]);
      expect(receivedShareCredentialTrustInfo('share:share-1')?.ownerName).toBe('Magi');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
    });

    it('finds the member from the local directory and revokes trust on disk before leaving', async () => {
      const original = received('active');
      const events = { changed: vi.fn(), settled: vi.fn() };
      await setProviderShareCredentialConsent('share-1', 'global', true);
      await setProviderShareCredentialConsent('unrelated-share', 'global', true);
      startProviderShareGuest(events);
      await refreshReceivedShares('empty-at-start');
      expect(getReceivedSharesSnapshot().received).toEqual([]);

      state.received = [original];
      vi.mocked(providerShareApi.leave).mockImplementationOnce(async () => {
        expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toEqual({
          'unrelated-share': { region: 'global', skipCredentialConsent: true },
        });
        state.received = [];
      });
      await leaveProviderShare('m1');
      expect(providerShareApi.leave).toHaveBeenCalledExactlyOnceWith('m1');
      expect(getReceivedSharesSnapshot().leftMemberIds).toEqual(['m1']);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
      expect(isProviderShareCredentialConsentSkipped('unrelated-share')).toBe(true);

      stopProviderShareGuest();
      resetProviderShareGuestPrefsForTests();
      configureProviderShareGuestPrefs({ resolvePath: prefsFile });
      state.received = [original];
      startProviderShareGuest(events);
      await refreshReceivedShares('rejoined-after-restart');
      expect(getReceivedSharesSnapshot().received).toEqual([original]);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
    });

    it.each(['read', 'rename'] as const)('rejects leave before a remote request if the preferences cannot %s', async (operation) => {
      const original = received('active');
      const events = { changed: vi.fn(), settled: vi.fn() };
      state.received = [original];
      startProviderShareGuest(events);
      await refreshReceivedShares('loaded');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      const readFile = fs.readFileSync;
      const rename = fsp.rename;
      const blocker = path.join(tempRoot, 'rename-blocker');
      fs.mkdirSync(blocker);
      fs.writeFileSync(path.join(blocker, 'keep'), 'unrelated');
      const fault = operation === 'read'
        ? vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
          if (file === prefsFile()) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
          return readFile(file, options);
        })
        : vi.spyOn(fsp, 'rename').mockImplementation((source, dest) =>
          rename(source, dest === prefsFile() ? blocker : dest));
      try {
        await expect(leaveProviderShare('m1')).rejects.toMatchObject({ code: 'INTERNAL' });
        expect(crossRegionLeave).not.toHaveBeenCalled();
        expect(providerShareApi.leave).not.toHaveBeenCalled();
        expect(getReceivedSharesSnapshot().received).toEqual([original]);
        configureProviderShareGuestPrefs({ resolvePath: prefsFile });
        expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
      } finally {
        fault.mockRestore();
      }

      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toHaveProperty('share-1');
      await flushProviderShareGuestPrefs();
      await refreshReceivedShares('retry-local-revocation');
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toEqual({});
      stopProviderShareGuest();
      resetProviderShareGuestPrefsForTests();
      configureProviderShareGuestPrefs({ resolvePath: prefsFile });
      startProviderShareGuest(events);
      await refreshReceivedShares('after-restart');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
      expect(providerShareApi.leave).not.toHaveBeenCalled();
    });

    it.each([false, true])('blocks a new trust setting until leave finishes (cross-region: %s)', async (crossRegion) => {
      const original = received('active');
      state.received = [original];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('loaded');
      const response = Promise.withResolvers<void>();
      if (crossRegion) {
        vi.mocked(crossRegionLeave).mockImplementationOnce(async () => {
          await response.promise;
          return true;
        });
      } else {
        vi.mocked(providerShareApi.leave).mockReturnValueOnce(response.promise);
      }
      const leaving = leaveProviderShare('m1');
      await vi.waitFor(() => expect(crossRegion ? crossRegionLeave : providerShareApi.leave).toHaveBeenCalledOnce());
      try {
        await setProviderShareCredentialConsent('share-1', 'global', true);
        await setProviderShareCredentialConsent('unrelated-share', 'global', true);
        expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
        expect(isProviderShareCredentialConsentSkipped('unrelated-share')).toBe(true);
        expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toEqual({
          'unrelated-share': { region: 'global', skipCredentialConsent: true },
        });
      } finally {
        state.received = [];
        response.resolve();
        await leaving;
      }

      state.received = [{ ...original, memberId: 'm2' }];
      await refreshReceivedShares('rejoined');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
      await trustReceivedShareCredentialConsent('share:share-1');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
    });

    it('keeps trust blocked when the first of two overlapping leaves fails', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('loaded');
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      vi.mocked(providerShareApi.leave).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const attempt = leaveProviderShare('m1');
      await vi.waitFor(() => expect(providerShareApi.leave).toHaveBeenCalledOnce());
      const retry = leaveProviderShare('m1');
      await vi.waitFor(() => expect(providerShareApi.leave).toHaveBeenCalledTimes(2));
      first.reject(new Error('leave unavailable'));
      await expect(attempt).rejects.toThrow('leave unavailable');
      try {
        await setProviderShareCredentialConsent('share-1', 'global', true);
        expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
      } finally {
        second.reject(new Error('leave unavailable'));
        await expect(retry).rejects.toThrow('leave unavailable');
      }
      await trustReceivedShareCredentialConsent('share:share-1');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
    });

    it('keeps revocation on disk when the remote leave fails', async () => {
      const events = { changed: vi.fn(), settled: vi.fn() };
      state.received = [received('active')];
      startProviderShareGuest(events);
      await refreshReceivedShares('loaded');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      vi.mocked(providerShareApi.leave).mockRejectedValueOnce(new Error('leave unavailable'));
      const before = getReceivedSharesSnapshot();

      await expect(leaveProviderShare('m1')).rejects.toThrow('leave unavailable');
      expect(getReceivedSharesSnapshot().received).toEqual(before.received);
      expect(getReceivedSharesSnapshot().leftMemberRevision).toBe(before.leftMemberRevision);

      stopProviderShareGuest();
      resetProviderShareGuestPrefsForTests();
      configureProviderShareGuestPrefs({ resolvePath: prefsFile });
      startProviderShareGuest(events);
      await refreshReceivedShares('after-restart');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
    });

    it('keeps trust when the member identity cannot be resolved and no leave was sent', async () => {
      await setProviderShareCredentialConsent('share-1', 'global', true);
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('empty-at-start');

      await expect(leaveProviderShare('m1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(providerShareApi.leave).not.toHaveBeenCalled();
      expect(crossRegionLeave).not.toHaveBeenCalled();
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
    });

    it('honors trust when the same share returns with a different member ID', async () => {
      const original = received('active');
      state.received = [original];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('initial');
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, true);
      vi.spyOn(providerShareApi, 'listReceived').mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { statusCode: 401 }));
      await refreshReceivedShares('denied');
      state.received = [{ ...original, memberId: 'replacement' }];
      await refreshReceivedShares('replacement');
      await flushProviderShareGuestPrefs();
      expect(skipsReceivedShareCredentialConsent(`share:${original.shareId}`)).toBe(true);
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toHaveProperty(original.shareId);
      await refreshReceivedShares('poll');
      expect(skipsReceivedShareCredentialConsent(`share:${original.shareId}`)).toBe(true);
    });

    it('retains a denied share trust across runtime restart for the same account only', async () => {
      const original = received('active');
      const target = `share:${original.shareId}`;
      const events = { changed: vi.fn(), settled: vi.fn() };
      state.received = [original];
      startProviderShareGuest(events);
      await refreshReceivedShares('initial');
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, true);
      vi.spyOn(providerShareApi, 'listReceived').mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { statusCode: 401 }));
      await refreshReceivedShares('denied');
      expect(skipsReceivedShareCredentialConsent(target)).toBe(true);

      stopProviderShareGuest();
      state.received = [{ ...original, memberId: 'replacement' }];
      startProviderShareGuest(events);
      await refreshReceivedShares('same-account');
      expect(skipsReceivedShareCredentialConsent(target)).toBe(true);

      state.boundaryPending = true;
      expect(skipsReceivedShareCredentialConsent(target)).toBe(false);
      state.scope = 'cloud:other:2';
      state.boundaryPending = false;
      expect(skipsReceivedShareCredentialConsent(target)).toBe(false);
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, true);
      expect(skipsReceivedShareCredentialConsent(target)).toBe(true);
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, false);

      stopProviderShareGuest();
      startProviderShareGuest(events);
      await refreshReceivedShares('other-account');
      expect(skipsReceivedShareCredentialConsent(target)).toBe(false);
    });

    it('does not dispatch a same-region leave using the account that replaced the initiating account', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      let finishCheck!: (crossRegion: boolean) => void;
      vi.mocked(crossRegionLeave).mockReturnValueOnce(new Promise<boolean>((resolve) => { finishCheck = resolve; }));
      const leaving = leaveProviderShare('m1');
      await vi.waitFor(() => expect(crossRegionLeave).toHaveBeenCalledOnce());
      state.scope = 'cloud:other:2';
      await setProviderShareCredentialConsent('share-1', 'global', true);
      finishCheck(false);

      await expect(leaving).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      expect(providerShareApi.leave).not.toHaveBeenCalled();
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      state.scope = 'cloud:owner:1';
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
    });

    it.each([false, true])('revokes trust for the initiating account before the leave request (cross-region: %s)', async (crossRegion) => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      const initiatingFile = prefsFile();
      let finishLeave!: () => void;
      const response = new Promise<void>((resolve) => { finishLeave = resolve; });
      if (crossRegion) {
        vi.mocked(crossRegionLeave).mockImplementationOnce(async () => {
          await response;
          return true;
        });
      } else {
        vi.mocked(providerShareApi.leave).mockImplementationOnce(() => response);
      }
      const leaving = leaveProviderShare('m1');
      await vi.waitFor(() => expect(crossRegion ? crossRegionLeave : providerShareApi.leave)
        .toHaveBeenCalledWith(...(crossRegion ? ['m1', expect.any(Function)] : ['m1'])));
      expect(JSON.parse(fs.readFileSync(initiatingFile, 'utf8')).shares).toEqual({});

      stopProviderShareGuest();
      state.scope = 'cloud:other:2';
      const currentEvents = { changed: vi.fn(), settled: vi.fn() };
      startProviderShareGuest(currentEvents);
      await refreshReceivedShares('new-account');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      currentEvents.changed.mockClear();
      finishLeave();
      await leaving;
      await flushProviderShareGuestPrefs();

      expect(JSON.parse(fs.readFileSync(initiatingFile, 'utf8')).shares).toEqual({});
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toEqual({
        'share-1': { region: 'global', skipCredentialConsent: true },
      });
      expect(currentEvents.changed).not.toHaveBeenCalled();
    });
  });

  it('recognises the owner computer refusing a guest, including remote control turned off', () => {
    expect(isProviderShareRefusal('ACCESS_REVOKED', '')).toBe(true);
    expect(isProviderShareRefusal('REMOTE_DISABLED', 'remote control disabled')).toBe(true);
    expect(isProviderShareRefusal('IPC_ERROR', '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] off')).toBe(true);
    expect(isProviderShareRefusal('IPC_ERROR', 'boom')).toBe(false);
    expect(isProviderShareRefusal('DEVICE_OFFLINE', '')).toBe(false);
    expect(isProviderShareRefusal('TIMEOUT', '')).toBe(false);
  });
  it('retires only the denied local list and restores it on a fresh confirmation', async () => {
    state.received = [received('active')];
    const changed = vi.fn();
    startProviderShareGuest({ changed, settled: vi.fn() });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().received.map(item => item.shareId)).toEqual(['share-1']);

    state.receivedDenied = true;
    await refreshReceivedShares('denied');
    const denied = getReceivedSharesSnapshot();
    expect(denied.received).toEqual([]);
    expect(denied.confirmedRegions).toContain('global');
    expect(changed).toHaveBeenCalled();
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);

    state.receivedDenied = false;
    await refreshReceivedShares('recovered');
    expect(getReceivedSharesSnapshot().received.map(item => item.shareId)).toEqual(['share-1']);
    expect(resolveRemoteAgentTarget('share:share-1')).toBe(providerShareHostPeer('share-1', 'owner-mac'));
  });

  it('classifies a first local list denial as unavailable until a complete empty list confirms removal', async () => {
    state.receivedDenied = true;
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('first-denial');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);

    state.receivedDenied = false;
    state.received = [];
    await refreshReceivedShares('confirmed-empty');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
  });

  it('classifies a first incomplete local list that omits a share as unavailable', async () => {
    state.unavailableReceived = ['missing-share'];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('incomplete');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);

    state.unavailableReceived = [];
    state.received = [];
    await refreshReceivedShares('confirmed-empty');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
  });

  it('keeps the removed verdict for a share left on this computer when the next list refresh fails', async () => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    state.receivedError = true;
    await leaveProviderShare('m1');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    state.legacyHidden.add('share-1');
    try {
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    } finally {
      state.legacyHidden.clear();
    }
  });

  it('drops the exit marker once a later list includes the share again', async () => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    await leaveProviderShare('m1');
    state.received = [received('active')];
    await refreshReceivedShares('rejoined');
    state.receivedError = true;
    await refreshReceivedShares('failed');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
  });

  it('keeps the encrypted-only answer while the list is unconfirmed', async () => {
    state.receivedDenied = true;
    state.legacyHidden.add('share-1');
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('first-denial');
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/^\[REMOTE_AGENT_SHARE_LEGACY_DISABLED\]/);
    } finally {
      state.legacyHidden.clear();
    }
  });

  it('keeps the local directory budget from the list request start and does not renew it after a failure', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      state.received = [received('active')];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementationOnce(async () => {
        await gate;
        return state.received;
      });
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      release();
      await refreshReceivedShares('test');

      const first = getReceivedSharesSnapshot().regionBudget?.global;
      expect(first?.id).toBeTruthy();
      expect(first?.remainingMs).toBeLessThanOrEqual(PROVIDER_METADATA_TRUST_MS - 10 * 60_000);
      const repeated = getReceivedSharesSnapshot().regionBudget?.global;
      expect(repeated?.id).toBe(first?.id);
      expect(repeated?.remainingMs).toBeLessThanOrEqual(first?.remainingMs ?? 0);

      const firstGeneratedAt = first?.generatedAt ?? Date.now();
      const firstOrder = first?.order ?? 0;
      vi.setSystemTime(firstGeneratedAt - 5 * 60_000);
      await refreshReceivedShares('rollback');
      const afterRollback = getReceivedSharesSnapshot().regionBudget?.global;
      expect(afterRollback?.order).toBeGreaterThan(firstOrder);
      expect(afterRollback?.generatedAt).toBeLessThan(firstGeneratedAt);

      state.receivedError = true;
      await refreshReceivedShares('failed');
      const afterFailure = getReceivedSharesSnapshot().regionBudget?.global;
      expect(afterFailure?.id).toBe(afterRollback?.id);
      expect(afterFailure?.remainingMs).toBeLessThanOrEqual(afterRollback?.remainingMs ?? 0);
      list.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resolve a saved target through a previous owner runtime', async () => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('loaded');
    state.scope = 'cloud:owner:next-generation';
    expect(findReceivedShare('share-1')).toBeNull();
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
  });

  it.each(['paused', 'removed'])('withdraws completed %s Guest evidence before the aggregate returns', async status => {
    state.received = [received('active')];
    const changed = vi.fn();
    startProviderShareGuest({ changed, settled: vi.fn() });
    await refreshReceivedShares('loaded');
    publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: false, isCurrent: () => true,
      receivedList: { sourceKey: 'fixture-source', previousShareIds: new Set(['share-1']),
        shares: status === 'paused' ? [received('paused')] : [] },
    });
    expect(findReceivedShare('share-1')).toBeNull();
    expect(findReceivedShareForExecution('share-1', { existingLease: true })).toBeNull();
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
    await vi.waitFor(() => expect(changed.mock.calls.at(-1)?.[0]).toEqual([]));
  });

  it('requires a current same-source removal receipt and discards it when the share returns', async () => {
    const row = received('active');
    const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () =>
      Object.assign([row], { authoritySource: () => 'original' }));
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('initial-grant');
      const confirmedAt = { wall: Date.now(), mono: performance.now() };
      const snapshot = (sourceKey: string, shares: typeof row[], isCurrent = () => true, known = true) =>
        publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: false, isCurrent,
          receivedList: { sourceKey, previousShareIds: new Set(known ? [row.shareId] : []), shares,
            confirmedAt, previouslyListedShareIds: new Set(known ? [row.shareId] : []),
            previousConfirmation: known ? confirmedAt : undefined } });
      const target = providerShareAgentDeviceId(row.shareId);
      snapshot('unrelated', []);
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      let current = true;
      snapshot('original', [], () => current);
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
      current = false;
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: true,
        unavailableSources: new Set(['unrelated']), isCurrent: () => true });
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: false, isCurrent: () => true,
        receivedList: { sourceKey: 'original', shares: [], previousShareIds: new Set(), previouslyListedShareIds: new Set(),
          previousConfirmation: confirmedAt, confirmedAt: { wall: Date.now(), mono: performance.now() } } });
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
      snapshot('original', [], () => true, false);
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      snapshot('original', []);
      snapshot('replacement', [{ ...row, memberId: 'new-member' }]);
      await expect(resolveRemoteAgentTargetWhenReady(target)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      snapshot('original', [{ ...row, memberId: 'new-member' }]);
      list.mockResolvedValue(Object.assign([{ ...row, memberId: 'new-member' }], { authoritySource: () => 'original' }));
      await refreshReceivedShares('reapproved');
      expect(await resolveRemoteAgentTargetWhenReady(target)).toBe(providerShareHostPeer(row.shareId, row.hostDeviceId));
    } finally { stopProviderShareGuest(); list.mockRestore(); }
  });

  it('retains a signed standby directory only for the affected share’s original budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      state.received = [received('active'), { ...received('active'), shareId: 'healthy-share' }];
      state.receivedTransport = true;
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('initial');
      const initial = getReceivedSharesSnapshot().regionBudget!.global!;
      state.unavailableReceived = ['share-1'];
      vi.setSystemTime(Date.now() + PROVIDER_METADATA_TRUST_MS - 1000);
      await refreshReceivedShares('partial');
      expect(findReceivedShareForExecution('share-1')).not.toBeNull();
      expect(getReceivedSharesSnapshot().regionBudget!.global!.order).toBeGreaterThan(initial.order ?? 0);
      vi.setSystemTime(Date.now() + 1001);
      expect(findReceivedShareForExecution('share-1')).toBeNull();
      expect(findReceivedShareForExecution('healthy-share')).not.toBeNull();
      expect(getReceivedSharesSnapshot().unavailableShareIds).toEqual(['share-1']);
      expect(getReceivedSharesSnapshot().regionBudget!.global!.remainingMs).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

});

it.each(['remote-control', 'owner', 'provider'] as const)('reuses common access only within a synchronous phase and isolates members (%s)', async change => {
  state.owned = [share([member('m1'), member('m2', 'paused')])];
  startProviderShareHost(events());
  await refreshProviderShareHost('test');
  state.settingsReads.mockClear();
  withProviderShareGuestAccessSnapshot(() => {
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    expect(ownedProviderShareGuestAccess(guest('m1'))).not.toBeNull();
    expect(ownedProviderShareGuestAccess(guest('m2'))).toBeNull();
  });
  expect(state.settingsReads).toHaveBeenCalledTimes(1);
  if (change === 'remote-control') state.remoteControl = false;
  else if (change === 'owner') state.scope = 'cloud:other:2';
  else state.allowed.clear();
  withProviderShareGuestAccessSnapshot(() => expect(ownedProviderShareGuestAccess(guest('m1'))).toBeNull());
  expect(state.settingsReads).toHaveBeenCalledTimes(change === 'owner' ? 1 : 2);
});

it('skips standby prepare on the share owner device or when remote control is off, and flags executor probes opportunistic', async () => {
  state.owned = [share([member('m1', 'paused')])];
  startProviderShareHost(events());
  await refreshProviderShareHost('test');
  vi.mocked(prepareShareAvailability).mockClear();

  await ensureProviderSharePeerKnown(guest('m1'), prepareShareAvailability);
  expect(prepareShareAvailability).not.toHaveBeenCalled();

  state.remoteControl = false;
  await ensureProviderSharePeerKnown(providerShareGuestPeer('other-share', 'm2', 'laptop'), prepareShareAvailability);
  expect(prepareShareAvailability).not.toHaveBeenCalled();

  state.remoteControl = true;
  await ensureProviderSharePeerKnown(providerShareGuestPeer('other-share', 'm2', 'laptop'), prepareShareAvailability);
  expect(prepareShareAvailability).toHaveBeenCalledExactlyOnceWith(
    providerShareGuestPeer('other-share', 'm2', 'laptop'),
    { opportunistic: true, forLinkOpen: true },
  );
});

it('clears standby catalog backoff and bumps reset generation in shared notifyReceivedShareCatalogChanged before listeners run', () => {
  resetAllStandbySyncBackoff();
  const key1 = JSON.stringify(['owner-a', 'owner-a', 'https://api.example.test', 'share-1', 0]);
  const key2 = JSON.stringify(['owner-a', 'owner-a', 'https://api.example.test', 'share-2', 0]);
  standbyCatalogBackoff.fail(key1, 'not_found');
  standbyCatalogBackoff.fail(key2, 'not_found');
  const genBefore = standbyCatalogBackoffGeneration('share-1');
  let remainingDuringListener: number | undefined;
  let generationDuringListener: number | undefined;
  const off = onReceivedShareCatalogChanged(() => {
    remainingDuringListener = standbyCatalogBackoff.remaining(key1);
    generationDuringListener = standbyCatalogBackoffGeneration('share-1');
  });
  try {
    notifyReceivedShareCatalogChanged('plain-device');
    expect(standbyCatalogBackoff.remaining(key1)).toBeGreaterThan(0);
    expect(standbyCatalogBackoff.remaining(key2)).toBeGreaterThan(0);

    notifyReceivedShareCatalogChanged('share:share-1');
    expect(remainingDuringListener).toBe(0);
    expect(generationDuringListener).toBeGreaterThan(genBefore);
    expect(standbyCatalogBackoff.remaining(key1)).toBe(0);
    expect(standbyCatalogBackoff.remaining(key2)).toBeGreaterThan(0);
  } finally {
    off();
    resetAllStandbySyncBackoff();
  }
});

it('does not starve Host polling or expire the 120s authority lease during repeated markProviderShareHostActive calls', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([row], {
    shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
    authoritySource: () => 'fixture',
  }));
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    list.mockClear();
    ev.revoked.mockClear();

    for (let i = 0; i < 30; i += 1) {
      markProviderShareHostActive(60_000);
      await vi.advanceTimersByTimeAsync(4_500);
    }

    expect(list.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(ev.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    expect(ownedProviderShareGuestDenial(guest('m1'))).toBeNull();
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('accelerates a pending slow Host poll when markProviderShareHostActive is called', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([row], {
    shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
    authoritySource: () => 'fixture',
  }));
  try {
    startProviderShareHost(events());
    await refreshProviderShareHost('start');
    list.mockClear();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).not.toHaveBeenCalled();

    markProviderShareHostActive(60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('does not postpone Host failure retry backoff during repeated markProviderShareHostActive calls', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([row], {
    authorityIncomplete: true as const,
    retainedShareIds: [row.shareId],
    shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
    retryAfterMs: 20_000,
    authoritySource: () => 'fixture',
  }));
  try {
    startProviderShareHost(events());
    await refreshProviderShareHost('start');
    list.mockClear();

    for (let i = 0; i < 4; i += 1) {
      markProviderShareHostActive(60_000);
      await vi.advanceTimersByTimeAsync(4_500);
    }
    expect(list).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('exposes remaining grace deadline via ProviderShareListContinuity.nextExpiryMs with exclusion support', () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const continuity = new ProviderShareListContinuity(vi.fn());
  try {
    expect(continuity.nextExpiryMs()).toBeUndefined();
    const wall = Date.now(), mono = performance.now();
    continuity.update(
      Object.assign([], {
        shareBudgets: [
          { shareId: 'share-short', remainingMs: 25_000 },
          { shareId: 'share-long', remainingMs: 120_000 },
        ],
      }),
      wall,
      mono,
    );
    expect(continuity.nextExpiryMs()).toBe(25_000);
    expect(continuity.nextExpiryMs(new Set(['share-short']))).toBe(120_000);
    vi.advanceTimersByTime(10_000);
    expect(continuity.nextExpiryMs()).toBe(15_000);
    expect(continuity.nextExpiryMs(new Set(['share-short']))).toBe(110_000);
    vi.advanceTimersByTime(15_000);
    expect(continuity.nextExpiryMs()).toBe(95_000);
    expect(continuity.nextExpiryMs(new Set(['share-long']))).toBeUndefined();
  } finally {
    continuity.stop();
    vi.useRealTimers();
  }
});

it('proactively refreshes retained Host shares before 120s grace expires even when listing retryAfterMs is 60s', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  let phase: 'healthy' | 'retained' | 'recovered' = 'healthy';
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => {
    if (phase === 'retained') {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return Object.assign([row], {
        authorityIncomplete: true as const,
        retainedShareIds: [row.shareId],
        shareBudgets: [{ shareId: row.shareId, remainingMs: 59_000 }],
        retryAfterMs: 60_000,
        authoritySource: () => 'fixture',
      });
    }
    return Object.assign([row], {
      shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
      authoritySource: () => 'fixture',
    });
  });
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    list.mockClear();
    ev.revoked.mockClear();

    phase = 'retained';
    await vi.advanceTimersByTimeAsync(61_000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(ev.revoked).not.toHaveBeenCalled();

    phase = 'recovered';
    await vi.advanceTimersByTimeAsync(65_000);
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(ev.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    expect(ownedProviderShareGuestDenial(guest('m1'))).toBeNull();
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('clamps Host transient failure backoff before 120s grace expires so a recovering authority does not revoke active guests', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  let offline = false;
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => {
    if (offline) throw new Error('offline');
    return Object.assign([row], {
      shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
      authoritySource: () => 'fixture',
    });
  });
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    list.mockClear();
    ev.revoked.mockClear();

    offline = true;
    await vi.advanceTimersByTimeAsync(100_000);
    expect(list).toHaveBeenCalledTimes(4);
    expect(ev.revoked).not.toHaveBeenCalled();

    offline = false;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(list).toHaveBeenCalledTimes(5);
    expect(ev.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
    expect(ownedProviderShareGuestDenial(guest('m1'))).toBeNull();
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('revokes fail-closed after full 120s grace during prolonged outage with bounded retry cadence', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  let offline = false;
  const callTimes: number[] = [];
  const startWall = Date.now();
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => {
    callTimes.push(Date.now() - startWall);
    if (offline) throw new Error('offline');
    return Object.assign([row], {
      shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
      authoritySource: () => 'fixture',
    });
  });
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    callTimes.length = 0;
    ev.revoked.mockClear();

    offline = true;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ev.revoked).toHaveBeenCalledExactlyOnceWith({ shareId: row.shareId, memberId: 'm1' }, false);
    expect(providerShareGuestAccess(guest('m1'))).toBeNull();
    expect(callTimes.length).toBeLessThanOrEqual(8);
    for (let i = 1; i < callTimes.length; i += 1) {
      expect(callTimes[i]! - callTimes[i - 1]!).toBeGreaterThanOrEqual(5_000);
    }

    const callsAtExpiry = callTimes.length;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(callTimes.length - callsAtExpiry).toBe(3);
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('keeps healthy idle Host polling at 60s with zero extra polls, honours explicit revocation, and stops timers on stop', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let currentRow = share([member('m1')]);
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([currentRow], {
    shareBudgets: [{ shareId: currentRow.shareId, remainingMs: 120_000 }],
    authoritySource: () => 'fixture',
  }));
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    list.mockClear();
    ev.revoked.mockClear();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(list).toHaveBeenCalledTimes(5);
    expect(ev.revoked).not.toHaveBeenCalled();

    currentRow = share([member('m1', 'paused')]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ev.revoked).toHaveBeenCalledExactlyOnceWith({ shareId: 'share-1', memberId: 'm1' }, false);
    expect(providerShareGuestAccess(guest('m1'))).toBeNull();

    stopProviderShareHost();
    list.mockClear();
    ev.revoked.mockClear();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(list).not.toHaveBeenCalled();
    expect(ev.revoked).not.toHaveBeenCalled();
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('ignores already-unavailable shares when clamping Host grace refresh delay', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const healthy = share([member('m1')]);
  const unavailableRow = { ...share([member('m2')]), shareId: 'share-unavailable' };
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([healthy, unavailableRow], {
    authorityIncomplete: true as const,
    unavailableShareIds: [unavailableRow.shareId],
    shareBudgets: [
      { shareId: healthy.shareId, remainingMs: 120_000 },
      { shareId: unavailableRow.shareId, remainingMs: 10_000 },
    ],
    authoritySource: (id: string) => id,
  }));
  try {
    startProviderShareHost(events());
    await refreshProviderShareHost('start');
    list.mockClear();

    await vi.advanceTimersByTimeAsync(59_999);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('pulls a pending slow Host poll earlier when an authority observation narrows remaining grace', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const row = share([member('m1')]);
  const list = vi.spyOn(providerShareApi, 'listOwned').mockImplementation(async () => Object.assign([row], {
    shareBudgets: [{ shareId: row.shareId, remainingMs: 120_000 }],
    authoritySource: () => 'fixture',
  }));
  const ev = events();
  try {
    startProviderShareHost(ev);
    await refreshProviderShareHost('start');
    list.mockClear();
    ev.revoked.mockClear();

    publishProviderShareAuthorityObservation({
      received: false,
      incomplete: false,
      shareIds: new Set(),
      isCurrent: () => true,
      owned: {
        sourceKey: 'fixture',
        previousShareIds: new Set([row.shareId]),
        shares: [row],
        confirmedAt: { wall: Date.now() - 85_000, mono: performance.now() - 85_000 },
      },
    });

    await vi.advanceTimersByTimeAsync(19_999);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(ev.revoked).not.toHaveBeenCalled();
    expect(providerShareGuestAccess(guest('m1'))).not.toBeNull();
  } finally {
    stopProviderShareHost();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('keeps guest invitations isolated from received shares and refreshes on accept or decline', async () => {
  const {
    acceptProviderShareInvitation,
    findReceivedShare,
    getReceivedShares,
    getReceivedSharesSnapshot,
    leaveProviderShare,
    refreshReceivedShares,
    startProviderShareGuest,
    stopProviderShareGuest,
  } = await import('../providerShareGuest.js');
  const invitation = {
    shareId: 'share-inv-main',
    memberId: 'mem-inv-main',
    providerId: 'anthropic',
    providerLabel: 'Claude',
    hostDeviceId: 'host-1',
    deviceName: 'Cindy',
    owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' as const },
    invitedAt: '2026-12-28T00:00:00.000Z',
    ownerPaused: false,
  };
  let accepted = false;
  let declined = false;
  const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => {
    const shares = accepted ? [{
      shareId: invitation.shareId,
      memberId: invitation.memberId,
      providerId: invitation.providerId,
      providerLabel: invitation.providerLabel,
      hostDeviceId: invitation.hostDeviceId,
      deviceName: invitation.deviceName,
      owner: invitation.owner,
      status: 'active' as const,
      hostOnline: true,
      hostCapable: true,
    }] : [];
    const listing = [...shares];
    Object.defineProperty(listing, 'invitations', {
      value: !accepted && !declined ? [invitation] : [],
      enumerable: false,
    });
    return listing;
  });
  const acceptSpy = vi.spyOn(providerShareApi, 'acceptInvitation').mockImplementation(async (memberId) => {
    accepted = true;
    return { shareId: invitation.shareId, memberId, status: 'active' as const, ownerPaused: false };
  });
  const leaveMock = vi.mocked(providerShareApi.leave).mockImplementation(async () => {
    declined = true;
  });
  try {
    startProviderShareGuest({ changed: () => undefined, settled: () => undefined });
    await refreshReceivedShares('test');
    expect(getReceivedShares()).toEqual([]);
    expect(findReceivedShare(invitation.shareId)).toBeNull();
    expect(getReceivedSharesSnapshot().received).toEqual([]);
    expect(getReceivedSharesSnapshot().invitations).toEqual([invitation]);

    const result = await acceptProviderShareInvitation(invitation.memberId);
    expect(result).toEqual({ shareId: invitation.shareId, memberId: invitation.memberId, status: 'active', ownerPaused: false });
    expect(acceptSpy).toHaveBeenCalledWith(invitation.memberId);
    expect(getReceivedShares().map((s) => s.shareId)).toEqual([invitation.shareId]);
    expect(getReceivedSharesSnapshot().invitations).toBeUndefined();

    accepted = false;
    declined = false;
    await refreshReceivedShares('test-decline');
    expect(getReceivedSharesSnapshot().invitations).toEqual([invitation]);
    await leaveProviderShare(invitation.memberId);
    expect(leaveMock).toHaveBeenCalledWith(invitation.memberId);
    expect(getReceivedSharesSnapshot().invitations).toBeUndefined();
  } finally {
    stopProviderShareGuest();
    list.mockRestore();
    acceptSpy.mockRestore();
  }
});

it('retains cached invitations when offline expiry omits invitations and clears them on authoritative reconnect', async () => {
  const invitation = {
    shareId: 'share-inv-offline',
    memberId: 'mem-inv-offline',
    providerId: 'anthropic',
    providerLabel: 'Claude',
    hostDeviceId: 'host-1',
    deviceName: 'Cindy',
    owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' as const },
    invitedAt: '2026-12-28T00:00:00.000Z',
    ownerPaused: false,
  };
  let phase: 'initial' | 'expired' | 'reconnected' = 'initial';
  const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => {
    const listing: ProviderShareReceived[] = [];
    if (phase === 'initial') {
      Object.defineProperty(listing, 'invitations', { value: [invitation], enumerable: false });
    } else if (phase === 'reconnected') {
      Object.defineProperty(listing, 'invitations', { value: [], enumerable: false });
    }
    return listing;
  });
  const invitationsChanged = vi.fn();
  try {
    startProviderShareGuest({ changed: () => undefined, invitationsChanged, settled: () => undefined });
    await refreshReceivedShares('initial');
    expect(getReceivedSharesSnapshot().invitations).toEqual([invitation]);
    expect(invitationsChanged).toHaveBeenCalledTimes(1);
    expect(invitationsChanged).toHaveBeenLastCalledWith([invitation]);

    phase = 'expired';
    await refreshReceivedShares('offline-expired');
    expect(getReceivedSharesSnapshot().invitations).toEqual([invitation]);
    expect(invitationsChanged).toHaveBeenCalledTimes(1);

    phase = 'reconnected';
    await refreshReceivedShares('reconnected');
    expect(getReceivedSharesSnapshot().invitations).toBeUndefined();
    expect(invitationsChanged).toHaveBeenCalledTimes(2);
    expect(invitationsChanged).toHaveBeenLastCalledWith([]);
  } finally {
    stopProviderShareGuest();
    list.mockRestore();
  }
});

it('completes received refresh without retry storm when invitationsChanged throws', async () => {
  const invitation = {
    shareId: 'share-inv-throw',
    memberId: 'mem-inv-throw',
    providerId: 'anthropic',
    providerLabel: 'Claude',
    hostDeviceId: 'host-1',
    deviceName: 'Cindy',
    owner: { displayName: 'Chen', avatarUrl: null, region: 'cn' as const },
    invitedAt: '2026-12-28T00:00:00.000Z',
    ownerPaused: false,
  };
  const list = vi.spyOn(providerShareApi, 'listReceived').mockImplementation(async () => {
    const listing: ProviderShareReceived[] = [];
    Object.defineProperty(listing, 'invitations', { value: [invitation], enumerable: false });
    return listing;
  });
  const changed = vi.fn();
  const invitationsChanged = vi.fn(() => {
    throw new Error('notification listener failed');
  });
  try {
    startProviderShareGuest({ changed, invitationsChanged, settled: () => undefined });
    await refreshReceivedShares('throw-guard');
    expect(list).toHaveBeenCalledTimes(1);
    expect(invitationsChanged).toHaveBeenCalledTimes(1);
    expect(getReceivedSharesSnapshot().invitations).toEqual([invitation]);
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['global']);
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    stopProviderShareGuest();
    list.mockRestore();
  }
});
