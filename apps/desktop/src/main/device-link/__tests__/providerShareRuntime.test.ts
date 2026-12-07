import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

// This fixture exercises owner/delegation access without a cloud standby registration.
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
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://device-link.cindy.app' }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (id: string) => state.allowed.has(id),
  remoteProviderAccessEpoch: () => '1',
}));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: { allows: () => true } }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => { state.settingsReads(); return { remoteControlEnabled: state.remoteControl, revokedControllers: state.revokedControllers }; } }));
vi.mock('../providerShareApi.js', () => ({
  providerShareApi: {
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

import { providerShareApi } from '../providerShareApi';
import { ProviderShareListUnavailableError, publishProviderShareAuthorityObservation } from '../providerShareListContinuity';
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
  getReceivedSharesSnapshot,
  getReceivedShares,
  refreshReceivedShares,
  findReceivedShare,
  findReceivedShareForExecution,
  providerShareAccessEpoch,
  skipsReceivedShareCredentialConsent,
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

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-share-runtime-'));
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
afterEach(() => {
  clearProviderShareDelegations();
  stopProviderShareHost();
  stopProviderShareGuest();
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = '';
  }
});

describe('delegated executor access', () => {
  // G8 / unit: real Guest refresh -> visible directory/target resolution.
  // Existing tests only marked failed rows immediately unavailable. A retained
  // row must stay selectable briefly, then expire without another list response.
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
  // GPT-6.1-Sol G8 review / unit: real Guest refresh and existing-lease reader.
  // Previous denial tests returned a normal 401; this error combines a known
  // refusal with another origin's failed route validation. A signed old
  // transport must not reopen the refused share, while another share survives.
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
    // A completed old success cannot clear the same denial merely because the
    // repeated refusal did not add a new ID to the unavailable set.
    vi.spyOn(providerShareApi, 'listReceived')
      .mockResolvedValueOnce(Object.assign([row, healthy], { authorityCurrent: () => false }))
      .mockResolvedValueOnce(Object.assign([row, healthy], { authorityIncomplete: true as const, unavailableShareIds: [row.shareId] }));
    await refreshReceivedShares('superseded-before-install');
    expect(findReceivedShareForExecution(row.shareId, { existingLease: true })).toBeNull();
    expect(findReceivedShareForExecution(healthy.shareId, { existingLease: true })).toEqual(healthy);
  });
  // GPT-6.1-Sol G8 review / unit: the actual cold Guest retry timer. All sources
  // failing used to choose the five-minute empty-directory polling interval.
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
  // GPT-6.1-Sol G8 review / unit: public refresh + grant-generation verification
  // while durable preparation is deferred. Reference-only guards missed this
  // fence because verify blocks a member without replacing the shares array.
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
  // G8 / unit: public owner refresh with a source omitted from a partial list.
  // Old tests only gated reconcile(), not the earlier durable prepare hook.
  // One cached share followed by incomplete [] must stop access without purge.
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
  // G8 / unit: a slow successful REST response can arrive after its authority
  // budget expired. Earlier completeness tests covered failed sources only;
  // an expired first snapshot must not trigger irreversible roster cleanup.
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
  // G8 review / unit: recovery changes availability before durable preparation.
  // A rejected preparation must use scheduled backoff, not mistake its own
  // revision change for a competing read and immediately fetch another list.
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
  // Unit: query throttling must not turn an unavailable check into a renewal.
  // Existing expiry coverage did not attempt a rate-limited renewal on the live task.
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

  // One share member can run two tasks on one M whose group entries point at
  // different local providers. Each task must retain its own source and model (unit tier).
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

  // A turn can finish just after its 30-minute lease ends. The production M→O
  // metering path needs its original generation, while guest admission must close (unit tier).
  // Unit regression (2026-11-30 executor diagnostics): on a delegated executor that does not own the share,
  // providerShareGuestDenial previously only queried owned shares and misreported every refusal as share-unknown.
  // Minimal failing input: non-owner executor with a delegated lease/proof/block/expiry queried through providerShareGuestDenial.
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

      // No delegation record or proof yet -> genuinely unknown.
      expect(delegatedProviderShareGuestDenial(peer)).toBeNull();
      expect(providerShareGuestDenial(peer)).toBe('share-unknown');

      // Signed executor proof present without an installed lease -> delegation-missing.
      state.executorProof = { ownerDeviceId: 'owner-pc', expiresAt: Date.now() + 60_000, generation, delegation: { id: 'proof-1' } };
      expect(providerShareGuestDenial(peer)).toBe('delegation-missing');
      state.executorProof = null;

      // Grant in flight -> delegation-pending.
      let releaseCheck!: (value: { active: boolean; ownerDeviceId: string; generation: string; expiresAt: number }) => void;
      const granting = applyProviderShareDelegation('owner-pc', grant, () => new Promise((resolve) => {
        releaseCheck = resolve;
      }));
      expect(providerShareGuestDenial(peer)).toBe('delegation-pending');
      releaseCheck({ active: true, ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000 });
      await granting;

      // Admitted via delegation -> providerShareGuestDenial is null while O-only denial stays share-unknown.
      expect(providerShareGuestAccess(peer)).toEqual({ shareId: 'delegated-share', memberId: 'm1', providerId: 'anthropic' });
      expect(providerShareGuestDenial(peer)).toBeNull();
      expect(ownedProviderShareGuestDenial(peer)).toBe('share-unknown');

      // Local toggles on the executor must surface accurately.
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

      // 30-minute expiry -> delegation-expired.
      vi.advanceTimersByTime(30 * 60_000 + 1);
      expect(providerShareGuestAccess(peer)).toBeNull();
      expect(providerShareGuestDenial(peer)).toBe('delegation-expired');

      // Fresh grant clears history; explicit invalidation -> delegation-revoked.
      await applyProviderShareDelegation('owner-pc', grant, async () => ({
        active: true, ownerDeviceId: 'owner-pc', generation, expiresAt: Date.now() + 30 * 60_000,
      }));
      expect(providerShareGuestDenial(peer)).toBeNull();
      const [live] = delegatedProviderShareLeases();
      invalidateProviderShareDelegation(peer, grant.sessionId, live.lease.nonce);
      expect(providerShareGuestDenial(peer)).toBe('delegation-revoked');

      // Owner forget/block -> delegation-blocked.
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

  // Unit: the production admission uses the M-local signed scope and the live
  // capacity count. The legacy standby tests only exercise the server allocator.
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

  // Unit: linked V1 share executor leases carry linkedShareAgentNet: true and verify against linkedProviderShareExecutorProof.
  // Regression: locallyProvenProviderShareDelegation ignored linkedShareAgentNet, forcing unnecessary cloud lookups on task open.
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

  // Both O's explicit revoke and M's server recheck can race with a completed
  // turn's done event. They close execution immediately but preserve its receipt (unit tier).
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

  // Permission boundary: two tasks on one guest device must not revoke each other or acquire owner permissions.
  it('binds concurrent task leases to their approved models and stops on revocation or account change', async () => {
    const peer = guest('m1');
    // The delegated gate itself must fail closed when a caller forgets its
    // host-level authorization check. O's owned-share path is handled there.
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

  // Unit: executor M must cap standby-only anchor leases at 128 across multiple
  // owner hosts and concurrent in-flight grants, while preserving primary grant headroom.
  it('caps standby-only leases at 128 across issuers and concurrent grants while allowing renewals and primary grants', async () => {
    const generation = '77777777-7777-4777-8777-777777777777';
    const expiresAt = Date.now() + 30 * 60_000;
    const approve = (ownerDeviceId: string) => vi.fn(async () => ({
      active: true, ownerDeviceId, generation, expiresAt, proofId: 'signed-route',
    }));

    // Fill 127 standby-only slots across two distinct owner hosts and guest peers.
    for (let i = 0; i < 127; i++) {
      const owner = i % 2 === 0 ? 'owner-pc-1' : 'owner-pc-2';
      const memberId = i % 2 === 0 ? 'm1' : 'm2';
      await applyProviderShareDelegation(owner, {
        op: 'delegate', action: 'grant', shareId: `share-${i % 2}`, memberId,
        guestDeviceId: 'laptop', providerId: 'anthropic', sessionId: `standby-${i}`,
        model: 'model-one', generation, standby: { agentKind: 'codex', limit: 2, only: true },
      }, approve(owner));
    }

    // Two concurrent standby-only grants racing for the 128th slot: only the first enters
    // check() while the second fails closed immediately before issuing a server check.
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

    // 129th standby-only grant from either owner is rejected, while renewing an existing
    // standby-only lease and granting a primary task both succeed.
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
  // Unit: a list started before a successful pause/removal must not reopen access.
  // Existing revocation tests only refreshed after the local change had settled.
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

  // Unit / real snapshot publication: access-default migration waits for all
  // authorities, even if the recovered service contributes an empty list.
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
  // Unit / real snapshot publication. Polling identical snapshots used to start
  // authorization repair and reshare fanout; prior tests only checked admission.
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
  // Unit tier: server grant may race a deletion after O's last poll. Its new
  // server epoch does not prove O cleaned the old guest data.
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

  // Production snapshot entry; a removed member can be reapproved with the same ID
  // while O misses both transitions. Status-only comparison kept the old history (unit).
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

  // #10848, unit: actual authorization collapses cleanup and revocation to null.
  // Recovery must consult its bounded local verdict rather than call null a
  // definite denial. Existing log tests did not flip the memberReady fence.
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

  // PR #10150 review: the one-time revert of the 11-10 default must not run on a partial read,
  // or providers shared during that window would stay closed after the service recovers.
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

// provider-sharing.md §4.1 第 4 步：审批弹窗跟着生成链接的电脑。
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

    // 窗口期过后才发现的申请照旧由本机弹。
    vi.setSystemTime(new Date(Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS + 1));
    state.owned = [share([member('m1')], [pendingRequest('r1'), pendingRequest('r2')])];
    await refreshProviderShareHost('late');
    expect(ev.requested).toHaveBeenLastCalledWith(pendingRequest('r2'), expect.anything(), false);

    // 处理掉的申请不再记作静默。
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

    // 不让本测试的短期归属影响后续测试。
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

    // 不让本测试的短期归属影响后续测试。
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
    // 没有生成过链接：别的电脑上的申请这里不弹。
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
    // 只用于弹窗：不进本机快照，不放行受邀者。
    expect(getProviderShareHostSnapshot().map((item) => item.shareId)).toEqual(['share-1']);
    expect(ev.requested).not.toHaveBeenCalled();

    // 本机处理后立即移除；处理前发出的那次拉取还带着它也不再弹、不再加回。
    forgetWatchedProviderShareRequest('w1');
    await refreshProviderShareHost('stale');
    expect(getProviderShareWatchedRequests().map((item) => item.request.requestId)).toEqual(['w0']);
    expect(ev.watchedRequested).toHaveBeenCalledTimes(2);

    // 在别处处理、撤回或过期：从快照里消失即移除。
    state.remoteOwned = [otherShare([])];
    await refreshProviderShareHost('gone');
    expect(getProviderShareWatchedRequests()).toEqual([]);

    // 窗口期过后不再关注。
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
  // Unit regression from the Windows 0.1.145 logs: the model picker retries a known share after a
  // failed membership read. Existing tests recover by calling the background poll directly.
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


  // Unit: a manual retry uses fresh membership, and a continuing failure cannot start a second read.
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

  // Codex P1 / unit: a same-owner projection repair bumps request generation
  // without restarting Device Link. Existing account-switch tests do not cover
  // this boundary; retain selection after release, then apply a fresh real pause.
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

  // Greptile P1 symmetric guest path / unit: the real source observation renews
  // one received share before the aggregate settles. The other source's budget
  // must still expire; previous guest tests checked only final list responses.
  // The directory event must arrive even when its old expiry callback is late.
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

  // G8 source recovery / unit: the real Guest listener must remove only the
  // matching source's withdrawal; prior tests only renewed a still-usable row.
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

  // Same recovery family / unit: confirm can synchronously publish expiry of a
  // third source. Every emitted directory must already exclude a paused peer.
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

  // Codex 4763344214 symmetric Guest path / unit: a clock jump hides an idle
  // directory via its notification, without another REST read or access check.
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

  // G8 expiry / unit: a wall jump observed by either the timer or an access
  // read is terminal for that receipt, including a later retained projection.
  // Previous clock tests never corrected the clock after observing expiry.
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

  // G8 metadata / unit: the IPC region projection must not renew a retained
  // same-region source. Existing standby coverage used explicit unavailable IDs,
  // not a retained row that is still inside its two-minute authority budget.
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

  // Unit: successful leave is authoritative even if its follow-up list fails.
  // Previous tests checked preference cleanup, not the stale list/routing race.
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
      await leaveDone.promise;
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
    // Bug (2026-11-10): 「仅使用 Agent-Net」hid a V1 share and the running task said its owner removed it.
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
    let dir: string;
    const prefsFile = () => path.join(dir, state.scope === 'cloud:owner:1' ? 'account-a' : 'account-b', 'provider-share-guest-prefs.json');
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-guest-prefs-'));
      configureProviderShareGuestPrefs({ resolvePath: prefsFile });
    });
    afterEach(async () => {
      await flushProviderShareGuestPrefs();
      resetProviderShareGuestPrefsForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // A completed transient source failure must not relax consent while an
    // unrelated source keeps the aggregate pending; execution stays available.
    it('keeps credential consent strict as soon as its source becomes retained', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('loaded');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(true);
      publishProviderShareAuthorityObservation({ received: true, shareIds: new Set(), incomplete: true,
        retainedShareIds: new Set(['share-1']), isCurrent: () => true });
      expect(findReceivedShareForExecution('share-1')).not.toBeNull();
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
    });

    it('survives a failed refresh and a pause, and goes away once the owner removed the share', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);

      state.receivedError = true;
      await refreshReceivedShares('test');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);

      state.receivedError = false;
      state.received = [received('paused')];
      await refreshReceivedShares('test');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);

      state.received = [];
      await refreshReceivedShares('test');
      expect(skipsReceivedShareCredentialConsent('share:share-1')).toBe(false);
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
    });

    // 测试价值（unit）：refreshReceivedShares 经真实偏好存储验证原分享恢复后仍受信任。
    // 依据：0.1.141 现场名单 GET 返回 401 后出现凭证确认卡。相邻用例覆盖普通断网和
    // 真实移除，未覆盖一次认证拒绝和完整空名单的差异。最小输入为一条已信任的分享。
    // 单文件实测 4.62 秒。
    it.each([[401, true], [403, true], [200, false]] as const)('preserves existing trust after %s only when membership was not confirmed (%s)', async (statusCode, retained) => {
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
      expect(skipsReceivedShareCredentialConsent(`share:${original.shareId}`)).toBe(false);

      state.received = [original];
      await refreshReceivedShares('recovered');
      expect(getReceivedSharesSnapshot().received).toEqual([original]);
      const prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
      expect({ onDisk: prefs.shares[original.shareId], trusted: isProviderShareCredentialConsentSkipped(original.shareId) })
        .toEqual({ onDisk: retained ? { region: original.owner.region, skipCredentialConsent: true } : undefined, trusted: retained });
    });

    it('is forgotten when the guest leaves the share', async () => {
      state.received = [received('active')];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('test');
      await setProviderShareCredentialConsent('share-1', 'global', true);

      await leaveProviderShare('m1');
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(false);
      expect(getReceivedSharesSnapshot().leftMemberIds).toEqual(['m1']);
    });

    // Unit: a denied list followed by a different member must end old consent.
    // Successful writes alone miss the gap where a single failed rename leaves
    // it on disk even after the next poll confirms the same replacement member.
    it('keeps replacement member trust disabled and retries a failed removal on the next poll', async () => {
      const original = received('active');
      state.received = [original];
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
      await refreshReceivedShares('initial');
      await setProviderShareCredentialConsent(original.shareId, original.owner.region, true);
      vi.spyOn(providerShareApi, 'listReceived').mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { statusCode: 401 }));
      await refreshReceivedShares('denied');
      state.received = [{ ...original, memberId: 'replacement' }];
      vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk unavailable'));
      await refreshReceivedShares('replacement');
      await flushProviderShareGuestPrefs();
      expect(skipsReceivedShareCredentialConsent(`share:${original.shareId}`)).toBe(false);
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toHaveProperty(original.shareId);
      await refreshReceivedShares('poll');
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).shares).toEqual({});
    });

    // Unit: the existing share preference does not store member IDs. Verify the
    // accepted restart case and the owner boundary with the same share ID in both files.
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
      expect(skipsReceivedShareCredentialConsent(target)).toBe(false);

      stopProviderShareGuest();
      state.received = [{ ...original, memberId: 'replacement' }];
      startProviderShareGuest(events);
      await refreshReceivedShares('same-account');
      expect(skipsReceivedShareCredentialConsent(target)).toBe(true);

      stopProviderShareGuest();
      state.scope = 'cloud:other:2';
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
      state.scope = 'cloud:other:2';
      await setProviderShareCredentialConsent('share-1', 'global', true);
      finishCheck(false);

      await expect(leaving).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
      expect(providerShareApi.leave).not.toHaveBeenCalled();
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
      state.scope = 'cloud:owner:1';
      expect(isProviderShareCredentialConsentSkipped('share-1')).toBe(true);
    });

    it.each([false, true])('cleans the initiating account after switching accounts during leave (cross-region: %s)', async (crossRegion) => {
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

  // 测试价值
  // - 生产入口与可观察结果：真实 Guest 启动、名单刷新和远程目标解析入口。
  // - Bug／规则依据：本次运行第一次名单被拒绝时没有历史 ID 可供判断，未确认不能报已删除。
  // - 现有覆盖缺口：已有拒绝用例先成功加载过分享，无法覆盖重启后首次 401/403。
  // - 最小失败输入：运行时首次收到 401，随后收到完整空名单。
  // - tier：unit；覆盖本区名单拒绝、恢复和删除分类。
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

  // 测试价值
  // - 生产入口与可观察结果：真实 Guest 名单刷新入口产生 authorityIncomplete，再解析保存任务目标。
  // - Bug／规则依据：不完整回包漏行时不能把缺行解释成分享已删除。
  // - 现有覆盖缺口：已有 partial-list 用例只检查可用目录，没有检查未知缺行的错误分类。
  // - 最小失败输入：首次回包标记 authorityIncomplete 且不包含目标分享，随后完整空名单。
  // - tier：unit；覆盖不完整名单与完整名单的分类边界。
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

  // 测试价值
  // - 生产入口与可观察结果：真实 Guest 启动、leaveProviderShare 退出（含其后的名单刷新）和远程目标解析入口。
  // - Bug／规则依据：用户在本机成功退出的分享已经确认不在了；退出后的名单刷新即使失败，也不能把它报成“暂不可用”（Greptile 审阅指出）。
  // - 现有覆盖缺口：已有退出用例只检查偏好清理和 leftMemberIds，没有检查任务里看到的错误分类。
  // - 最小失败输入：完整名单含 share-1，退出成功，退出后的那次名单刷新失败。
  // - tier：unit。
  it('keeps the removed verdict for a share left on this computer when the next list refresh fails', async () => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('initial');
    state.receivedError = true;
    await leaveProviderShare('m1');
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    // An explicit exit stays ahead of the encrypted-only answer (Codex review): switching it off cannot restore a left share.
    state.legacyHidden.add('share-1');
    try {
      expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    } finally {
      state.legacyHidden.clear();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 Guest 退出、重新获准后的名单刷新，以及远程目标解析入口。
  // - Bug／规则依据：退出后又重新加入同一个分享时，服务端会复用 shareId；新的成员身份应取代旧的退出记录，
  //   之后名单失败时仍报“暂不可用”（Greptile、Codex 审阅指出）。
  // - 现有覆盖缺口：退出用例只覆盖退出后刷新失败，没有覆盖重新加入。
  // - 最小失败输入：退出 → 名单重新包含该分享 → 下一次刷新失败。
  // - tier：unit。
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

  // 测试价值：「仅使用 Agent-Net」隐藏旧版分享是本机设置给出的确定答案，名单暂时未确认时也要报
  // LEGACY_DISABLED，告诉用户关掉开关即可恢复（Codex 审阅指出）。最小失败输入：首次名单 401 + 该分享被本机设置隐藏。tier：unit。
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
      // The ten minutes spent waiting for the response came out of the same
      // request-start window; a completion timestamp would incorrectly leave 30.
      expect(first?.remainingMs).toBeLessThanOrEqual(PROVIDER_METADATA_TRUST_MS - 10 * 60_000);
      const repeated = getReceivedSharesSnapshot().regionBudget?.global;
      expect(repeated?.id).toBe(first?.id);
      expect(repeated?.remainingMs).toBeLessThanOrEqual(first?.remainingMs ?? 0);

      // Confirmation order must come from Main's request chain, not wall time:
      // a successful refresh after a wall-clock rollback is still the newer
      // source even though generatedAt is lower.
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

  // Final G8 review / unit: synchronous routing must reject the previous
  // runtime even before the next background refresh observes the boundary.
  it('does not resolve a saved target through a previous owner runtime', async () => {
    state.received = [received('active')];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() });
    await refreshReceivedShares('loaded');
    state.scope = 'cloud:owner:next-generation';
    expect(findReceivedShare('share-1')).toBeNull();
    expect(() => resolveRemoteAgentTarget('share:share-1')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
  });

  // Real Guest authority event -> synchronous target and existing-lease gates.
  // The source completes before another source; no aggregate result is installed.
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

  // Unit: a partial multi-origin refresh renews the healthy share's budget only.
  // Earlier directory tests used one origin at a time.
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

// Unit: real common guest access reader. Two checks for one peer share one settings check,
// another member cannot borrow it, and a later phase must observe remote-control revocation.
// Incident: poll metadata amplification; previous access tests did not count repeated config checks.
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

// Unit (server-channel-review / sh-prod /prepare 404 storm): ensureProviderSharePeerKnown
// used to call prepareShareAvailability even on the share owner device (for paused/unknown
// guests) and when remote control was disabled, and without opportunistic backoff flags.
it('skips standby prepare on the share owner device or when remote control is off, and flags executor probes opportunistic', async () => {
  state.owned = [share([member('m1', 'paused')])];
  startProviderShareHost(events());
  await refreshProviderShareHost('test');
  vi.mocked(prepareShareAvailability).mockClear();

  // Owner device receiving link-open for a paused member of its own share must never hit /prepare.
  await ensureProviderSharePeerKnown(guest('m1'));
  expect(prepareShareAvailability).not.toHaveBeenCalled();

  // Executor device with remoteControlEnabled=false must also skip /prepare.
  state.remoteControl = false;
  await ensureProviderSharePeerKnown(providerShareGuestPeer('other-share', 'm2', 'laptop'));
  expect(prepareShareAvailability).not.toHaveBeenCalled();

  // Executor device with remoteControlEnabled=true probes with opportunistic link-open options.
  state.remoteControl = true;
  await ensureProviderSharePeerKnown(providerShareGuestPeer('other-share', 'm2', 'laptop'));
  expect(prepareShareAvailability).toHaveBeenCalledExactlyOnceWith(
    providerShareGuestPeer('other-share', 'm2', 'laptop'),
    { opportunistic: true, forLinkOpen: true },
  );
});

// 依据：PR #16077 Greptile/Codex P1（同区 maker:provider:changed 经 index.ts 直接调用
// notifyReceivedShareCatalogChanged，不经过 providerShareRuntime.catalogChanged）。
// 覆盖缺口：此前清退避只挂在跨区 catalogChanged 回调，同区目录推送不会解除退避。
// 最小失败输入（unit）：真实 notifyReceivedShareCatalogChanged 对 share-1 触发通知时，
// 必须在 listener 运行前清 share-1 退避并推进重置代次，同时保留 share-2 退避。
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
    // Non-share device IDs must not disturb share backoff.
    notifyReceivedShareCatalogChanged('plain-device');
    expect(standbyCatalogBackoff.remaining(key1)).toBeGreaterThan(0);
    expect(standbyCatalogBackoff.remaining(key2)).toBeGreaterThan(0);

    // Same-region / cross-region shared notification clears only share-1 before listeners run.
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

// 依据：线上远程管理页 / 远程审批监听每 5s 触发 markProviderShareHostActive(60_000)，
// 旧 schedule(rt) 无条件 clearTimeout 重排 5s 定时，导致健康 Host 超过 120s 不拉取名单并触发 authority grace expired。
// 最小失败输入（unit）：真实 Host 轮询 + 120s 租约，每 4.5s 调用一次 markProviderShareHostActive 持续 >120s。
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

// 覆盖缺口：禁止 schedule(rt) 推迟已有定时后，仍须保留从 60s 慢轮询切到 5s 快轮询的立即加速语义。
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

// 覆盖缺口：上游瞬态故障进入 retryAfterMs 退避（如 20s）期间，高频 markProviderShareHostActive 不得推迟也不得打穿退避。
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
