import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Envelope, InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import { installSleepAware, type SleepAwareDeps } from '../../sleepAware';

const TOKEN = 'a'.repeat(43);
const CREDENTIAL = 'c'.repeat(43);
const LOCAL = 'https://device-link.cindy.com.cn';
const PEER = 'https://device-link.cindy.app';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; opts: Record<string, unknown> }>,
  responses: new Map<string, unknown>(),
  clients: [] as Array<{
    opts: Record<string, unknown>;
    started: boolean;
    stopped: boolean;
    onFrame?: (frame: Envelope) => void;
    onPeerStreamAccepted?: (peer: string, streamId?: string) => void;
  }>,
  localReceivedError: false,
  localHasGroupShare: false,
  extraLocalReceived: [] as ProviderShareReceived[],
  localReceivedReads: 0,
  localReceivedGate: null as Promise<void> | null,
  endpointsGate: null as Promise<void> | null,
  endpointHook: null as null | (() => Promise<void>),
  identityHook: null as null | ((purpose: string) => Promise<void>),
  cardOwners: [] as string[],
  userId: 'user-1',
  realm: 'cn' as 'cn' | 'global',
  identityCards: [] as string[],
  invokes: [] as Array<{ target: string; channel: string }>,
  invokeGate: null as Promise<void> | null,
  invokeEntered: null as null | (() => void),
  invokeError: null as Error | null,
  invokeResult: null as InvokeResultPayload | null,
  rethrowOverride: undefined as undefined | ((error: unknown) => never),
}));

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0-test' } }));
vi.mock('ws', () => ({ default: class {} }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  activeOwnerScopeKey: () => state.userId,
  isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.userId, ownerGeneration: 1 }),
}));
vi.mock('../../authManager.js', () => ({
  getActiveAuthRealm: () => state.realm,
  getAuthState: () => ({ isAuthenticated: true }),
  getCurrentUserId: () => state.userId,
  getDeviceId: () => 'device-1',
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => state.realm === 'cn' ? LOCAL : PEER,
  loadClientEndpointsForRealm: async () => { await state.endpointHook?.(); await state.endpointsGate; return {}; },
  getClientEndpointForRealm: (region: string) => (region === 'global' ? PEER : LOCAL),
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ createOutboundHttpAgent: async () => undefined }));
vi.mock('../deviceName.js', () => ({ deviceName: () => 'Laptop' }));
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: async (apiPath: string, opts: Record<string, unknown>) => {
    state.calls.push({ path: apiPath, opts });
    const key = apiPath.replace('/api/device-link/provider-shares/x', '');
    if (!state.responses.has(key)) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
    const entry = state.responses.get(key);
    const response = typeof entry === 'function' ? await (entry as (fetchOpts: Record<string, unknown>) => unknown)(opts) : await entry;
    if (response instanceof Error) throw response;
    return response;
  },
}));
vi.mock('../providerShareApi.js', () => ({
  providerShareOwnerKey: () => state.userId,
  providerShareApi: {
    listReceived: async () => {
      state.localReceivedReads += 1;
      await state.localReceivedGate;
      if (state.localReceivedError) throw new Error('local unavailable');
      return [
        { ...share, shareId: 'share-local', memberId: 'member-local', owner: { ...share.owner, region: state.realm } },
        ...(state.localHasGroupShare ? [{ ...share, owner: { ...share.owner, region: 'cn' } }] : []),
        ...state.extraLocalReceived,
      ];
    },
  },
  fetchIdentityCard: async (purpose: string, nonce: string) => {
    state.identityCards.push(purpose);
    state.cardOwners.push(state.userId);
    await state.identityHook?.(purpose);
    return `card:${purpose}:${nonce}`;
  },
  rethrowProviderShareError: (error: unknown) => {
    if (state.rethrowOverride) return state.rethrowOverride(error);
    throw error;
  },
  sha256Hex: (value: string) => `h(${value})`.padEnd(64, '0').slice(0, 64).replace(/[^a-f0-9]/g, 'a'),
}));
vi.mock('@cindy/device-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/device-link')>()),
  DeviceLinkClient: class {
    record: {
      opts: Record<string, unknown>;
      started: boolean;
      stopped: boolean;
      onFrame?: (frame: Envelope) => void;
      onPeerStreamAccepted?: (peer: string, streamId?: string) => void;
    };
    constructor(opts: Record<string, unknown>) {
      this.record = { opts, started: false, stopped: false };
      state.clients.push(this.record);
    }
    start() { this.record.started = true; }
    stop() { this.record.stopped = true; }
    onFrame(callback: (frame: Envelope) => void) { this.record.onFrame = callback; }
    onPeerStreamAccepted(callback: (peer: string, streamId?: string) => void) { this.record.onPeerStreamAccepted = callback; }
    async waitUntilOnline() {}
    hasOfflineDirectPath() { return false; }
    isLinkReady() { return false; }
    async openLink() {}
    async invoke(target: string, request: { channel: string }, _timeout?: number, options?: { preSend?: () => void; beforeDispatch?: () => void }) {
      state.invokeEntered?.();
      await state.invokeGate;
      options?.preSend?.();
      options?.beforeDispatch?.();
      state.invokes.push({ target, channel: request.channel });
      if (state.invokeError) throw state.invokeError;
      return state.invokeResult ?? { ok: true, result: { providers: [{ id: 'openai' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } };
    }
  },
}));

import {
  __testing,
  crossRegionAvailabilityRequest,
  crossRegionOfIntent,
  crossRegionInvoke,
  crossRegionLeave,
  crossRegionSendRequest,
  getCrossRegionReceived,
  getConfirmedCrossRegionRegionBudgets,
  getConfirmedCrossRegionReceivedRegions,
  getMembershipConfirmedCrossRegionReceivedRegions,
  getUnavailableCrossRegionShareIds,
  hasUnconfirmedCrossRegionReceivedList,
  isCrossRegionReceivedComplete,
  isCrossRegionReceivedReady,
  refreshProviderShareCrossRegion,
  restoreCrossRegionReceivedForRemoteGroup,
  waitForCrossRegionReceived,
  isCrossRegionProviderShareTarget,
  renewCrossRegionProviderShareLink,
  startProviderShareCrossRegion,
  stopProviderShareCrossRegion,
} from '../providerShareCrossRegion';
import { DeviceLinkError, PROVIDER_METADATA_TRUST_MS, REMOTE_CATALOG_FRESH_MS, providerShareHostPeer } from '@cindy/device-link';
import { sha256Hex } from '../providerShareApi';
import { captureProviderShareGroupRecovery, findReceivedShare, getConfirmedReceivedShareIds, getReceivedShares, getReceivedSharesSnapshot, onProviderSharePeerRestart, onProviderShareReceivedChanged, isReceivedSharesReady, previewProviderShare, providerShareDirectoryRegion, receivedShareRemoved, refreshReceivedShares, resolveRemoteAgentTarget, resolveRemoteAgentTargetWhenReady, sendProviderShareRequest, startProviderShareGuest, stopProviderShareGuest } from '../providerShareGuest';
import { createPeerRestartNoticeTracker, reconcileReceivedShareRestartState } from '../peerRestartNotice';
import { createProviderGroupRemoteClient } from '../../provider-group/remoteClient';
import { CROSS_REGION_PARITY_SCENARIOS, crossRegionParityFailure, crossRegionParityShare, normalizeCrossRegionParityMarker, runCrossRegionParityScenario, type CrossRegionParityRead } from './providerShareCrossRegionParity';
import { CROSS_REGION_PARITY_GOLDEN } from './providerShareCrossRegionParityGolden';

const share = {
  shareId: 'share-x', memberId: 'member-x', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: 'owner-pc',
  deviceName: 'Studio', owner: { displayName: 'Ann', avatarUrl: null, region: 'global' }, status: 'active',
  hostOnline: true, hostCapable: true,
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function startGuestAfterEmptyDiscovery(...args: Parameters<typeof startProviderShareGuest>) {
  const response = state.responses.get('/session');
  const endpointsGate = state.endpointsGate;
  const endpointHook = state.endpointHook;
  const identityHook = state.identityHook;
  const calls = state.calls.length;
  const cards = state.identityCards.length;
  state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
  state.endpointsGate = null;
  state.endpointHook = null;
  state.identityHook = null;
  try {
    startProviderShareGuest(...args);
    await refreshProviderShareCrossRegion('global');
    await refreshReceivedShares('test');
  } finally {
    if (response === undefined) state.responses.delete('/session');
    else state.responses.set('/session', response);
    state.endpointsGate = endpointsGate;
    state.endpointHook = endpointHook;
    state.identityHook = identityHook;
    state.calls.splice(calls);
    state.identityCards.splice(cards);
    state.cardOwners.splice(cards);
  }
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-x-'));
  __testing.setUserDataDir(dir);
  __testing.clearRateLimitCooldowns();
  state.calls = [];
  state.responses = new Map();
  state.clients = [];
  state.localReceivedError = false;
  state.localHasGroupShare = false;
  state.extraLocalReceived = [];
  state.localReceivedReads = 0;
  state.localReceivedGate = null;
  state.endpointsGate = null;
  state.endpointHook = null;
  state.identityHook = null;
  state.cardOwners = [];
  state.userId = 'user-1';
  state.realm = 'cn';
  state.identityCards = [];
  state.invokes = [];
  state.invokeGate = null;
  state.invokeEntered = null;
  state.invokeError = null;
  state.invokeResult = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  stopProviderShareGuest();
  stopProviderShareCrossRegion();
  __testing.clearRateLimitCooldowns();
  vi.useRealTimers();
  __testing.setUserDataDir(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cross-region provider share', () => {
  it.each([
    { fails: false, hasNeighbour: true },
    { fails: true, hasNeighbour: true },
    { fails: true, hasNeighbour: false },
  ])('retires a departed share despite a stale session reply ($fails, $hasNeighbour)', async ({ fails, hasNeighbour }) => {
    const neighbour = { ...share, shareId: 'share-y', memberId: 'member-y' };
    const remaining = hasNeighbour ? [neighbour] : [];
    const old = { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share, ...remaining] };
    state.responses.set('/session', old);
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const client = state.clients[0];
    const response = deferred<unknown>();
    state.responses.set('/session', response.promise);
    const polling = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(2));
    state.responses.set('/received/member-x/leave', {});
    state.responses.set('/session', fails ? new Error('temporarily unavailable') : { ...old, shares: remaining });
    const leaving = crossRegionLeave('member-x');
    try {
      await vi.waitFor(() => expect(getCrossRegionReceived()).toEqual(remaining));
      response.resolve(old);
      await Promise.all([polling, leaving]);
      expect(getCrossRegionReceived()).toEqual(remaining);
      expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(3);
      expect(client.stopped).toBe(!hasNeighbour);
      await expect(crossRegionInvoke(providerShareHostPeer('share-x', 'owner-pc'), 'maker:provider:list', []))
        .rejects.toThrow();
      if (hasNeighbour) {
        await expect(crossRegionInvoke(providerShareHostPeer('share-y', 'owner-pc'), 'maker:provider:list', []))
          .resolves.toMatchObject({ ok: true });
      }
    } finally { response.resolve(old); await Promise.all([polling, leaving]); }
  });

  it.each([
    { realm: 'cn', peer: 'global', record: 'missing' },
    { realm: 'global', peer: 'cn', record: 'empty' },
  ] as const)('automatically discovers $realm account shares with a $record local record', async ({ realm, peer, record }) => {
    state.realm = realm;
    if (record === 'empty') await __testing.writeMarker(sha256Hex(`${realm}:user-1`), peer, false, true);
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [{ ...share, owner: { ...share.owner, region: peer } }],
    });
    const changed = vi.fn();
    startProviderShareGuest({ changed, settled: vi.fn() }, { userDataDir: dir });
    await vi.waitFor(() => expect(getReceivedSharesSnapshot().received.map(item => item.shareId))
      .toEqual(['share-local', 'share-x']));
    await waitForCrossRegionReceived();
    expect(changed).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ shareId: 'share-x' })]), true);
    expect(state.calls.map(call => call.path)).toEqual(['/api/device-link/provider-shares/x/session']);
    expect(state.calls[0].opts).toMatchObject({ token: null, baseUrl: peer === 'global' ? PEER : LOCAL, skipSessionInvalidation: true });
    expect(state.clients).toHaveLength(1);
    expect(Object.values(__testing.readMarkers())).toEqual([[peer]]);
  });

  it('flags the change only when the list or its confirmation changes, keeping the event and local cleanup every poll', async () => {
    const event = vi.fn();
    const changed = { mock: { get calls() { return event.mock.calls.filter((call) => call[1] === true); } } };
    const groupCleanup = vi.fn();
    const offCleanup = onProviderShareReceivedChanged(groupCleanup);
    try {
      startProviderShareGuest({ changed: event, settled: vi.fn() });
      await vi.waitFor(() => expect(changed.mock.calls).toHaveLength(1));
      await refreshReceivedShares('poll');
      await refreshReceivedShares('poll');
      expect(event).toHaveBeenCalledTimes(3);
      expect(changed.mock.calls).toHaveLength(1);
      expect(groupCleanup).toHaveBeenCalledTimes(3);
      state.localHasGroupShare = true;
      await refreshReceivedShares('poll');
      expect(changed.mock.calls).toHaveLength(2);
      expect(changed.mock.calls[1][0]).toHaveLength(2);
    } finally {
      offCleanup();
      stopProviderShareGuest();
    }
  });

  it('flags a change once when only the cross-region confirmation completes', async () => {
    const event = vi.fn();
    const flagged = () => event.mock.calls.filter((call) => call[1] === true);
    const peer = deferred<unknown>();
    state.responses.set('/session', peer.promise);
    startProviderShareGuest({ changed: event, settled: vi.fn() }, { userDataDir: dir });
    const crossRegion = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(flagged()).toHaveLength(1));
    expect(getConfirmedReceivedShareIds()).toBeNull();
    peer.resolve({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [] });
    await crossRegion;
    await vi.waitFor(() => expect(flagged()).toHaveLength(2));
    expect(flagged()[1][0]).toHaveLength(1);
    expect(getConfirmedReceivedShareIds()).not.toBeNull();
    await refreshReceivedShares('poll');
    expect(flagged()).toHaveLength(2);
  });

  it.each([
    { random: 0, expectedMs: 30 * 60_000 },
    { random: 0.5, expectedMs: 45 * 60_000 },
  ])('spreads automatic empty discovery across 30-60m with jitter (random=$random)', async ({ random, expectedMs }) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    try {
      state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
      const changed = vi.fn();
      startProviderShareCrossRegion({ changed }, { userDataDir: dir });
      await refreshProviderShareCrossRegion('global');
      expect(changed).toHaveBeenCalledOnce();
      expect(state.clients).toEqual([]);
      expect(__testing.readMarkers()).toEqual({});
      state.responses.set('/session', {
        credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
      });
      const discovered = deferred();
      changed.mockImplementation(() => discovered.resolve());
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await discovered.promise;
      expect(getCrossRegionReceived()).toEqual([share]);
      expect(state.calls.map(call => call.path)).toEqual(Array(2).fill('/api/device-link/provider-shares/x/session'));
      expect(state.clients).toHaveLength(1);
    } finally {
      stopProviderShareCrossRegion();
      vi.useRealTimers();
    }
  });

  it.each([
    { label: 'no credential', credential: null, lifetimeMs: null, quietMs: 60 * 60_000 },
    { label: 'a credential shorter than the renewal margin', credential: CREDENTIAL, lifetimeMs: 30 * 60_000, quietMs: 60_000 - 1 },
    { label: 'a credential just past the renewal margin', credential: CREDENTIAL, lifetimeMs: 60 * 60_000 + 5_000, quietMs: 60_000 - 1 },
  ])('waits before renewing a session that returned shares with $label', async ({ credential, lifetimeMs, quietMs }) => {
    vi.useFakeTimers();
    try {
      state.responses.set('/session', {
        credential, expiresAt: lifetimeMs === null ? null : new Date(Date.now() + lifetimeMs).toISOString(), shares: [share],
      });
      startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
      await refreshProviderShareCrossRegion('global');
      await vi.advanceTimersByTimeAsync(quietMs);
      expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
    } finally {
      stopProviderShareCrossRegion();
      vi.useRealTimers();
    }
  });

  it('discards late automatic discovery after another account starts its own discovery', async () => {
    const oldResponse = deferred<unknown>();
    state.responses.set('/session', oldResponse.promise);
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const oldRefresh = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls).toHaveLength(1));
    state.userId = 'user-2';
    const nextShare = { ...share, shareId: 'other-share', memberId: 'other-member' };
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [nextShare],
    });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await vi.waitFor(() => expect(getCrossRegionReceived()).toEqual([nextShare]));
    oldResponse.resolve({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await oldRefresh;
    await waitForCrossRegionReceived();
    expect(getCrossRegionReceived()).toEqual([nextShare]);
    expect(__testing.readMarkers()).toEqual({ [sha256Hex('cn:user-2')]: ['global'] });
    expect(state.clients).toHaveLength(1);
    expect(state.cardOwners).toEqual(['user-1', 'user-2']);
  });

  it.each(['preview', 'send'] as const)('restores existing membership discovered during %s without applying again', async (action) => {
    const memberError = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    state.responses.set('/preview', action === 'preview' ? memberError : {
      ...share, state: 'unused', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    state.responses.set('/requests', memberError);
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    const changed = vi.fn();
    await startGuestAfterEmptyDiscovery({ changed, settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const invitation = { invitation: TOKEN, server: PEER };
    await expect(action === 'preview' ? previewProviderShare(invitation) : sendProviderShareRequest(invitation))
      .rejects.toBe(memberError);
    expect(getReceivedSharesSnapshot().received.map((item) => item.shareId)).toEqual(['share-local', 'share-x']);
    expect(changed).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ shareId: 'share-x' })]), true);
    expect(Object.values(__testing.readMarkers())).toEqual([['global']]);
    expect(state.calls.map((call) => call.path.replace('/api/device-link/provider-shares/x', '')))
      .toEqual(action === 'preview' ? ['/preview', '/session'] : ['/preview', '/requests', '/session']);
    expect(state.clients).toHaveLength(1);
    expect(await resolveRemoteAgentTargetWhenReady('share:share-local')).toBe(providerShareHostPeer('share-local', 'owner-pc'));
  });

  it.each(['preview', 'session'] as const)('ignores a late membership recovery %s after switching accounts', async (phase) => {
    const memberError = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    const response = deferred<unknown>();
    const session = { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] };
    state.responses.set('/preview', phase === 'preview' ? response.promise : memberError);
    state.responses.set('/session', phase === 'session' ? response.promise : session);
    const changed = vi.fn();
    await startGuestAfterEmptyDiscovery({ changed, settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const rejected = expect(previewProviderShare({ invitation: TOKEN, server: PEER })).rejects.toBe(memberError);
    await vi.waitFor(() => expect(state.calls.some((call) => call.path.endsWith(`/${phase}`))).toBe(true));
    const markersBeforeSwitch = __testing.readMarkers();
    changed.mockClear();
    state.userId = 'user-2';
    response.resolve(phase === 'preview' ? memberError : session);
    await rejected;
    expect(__testing.readMarkers()).toEqual(markersBeforeSwitch);
    expect(getCrossRegionReceived()).toEqual([]);
    expect(state.clients).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(state.calls).toHaveLength(phase === 'preview' ? 1 : 2);
  });

  it.each(['preview', 'send'] as const)('does not resume an old-account %s after asynchronous link resolution', async (action) => {
    const endpoints = deferred();
    state.endpointsGate = endpoints.promise;
    const memberError = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    state.responses.set('/preview', memberError);
    state.responses.set('/requests', memberError);
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const invitation = { invitation: TOKEN, server: PEER };
    const result = (action === 'preview' ? previewProviderShare(invitation) : sendProviderShareRequest(invitation))
      .catch((error: unknown) => error);
    state.userId = 'user-2';
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    endpoints.resolve();
    const error = await result;
    expect(__testing.readMarkers()).toEqual({});
    expect(getCrossRegionReceived()).toEqual([]);
    expect(state.calls).toEqual([]);
    expect(state.clients).toEqual([]);
    expect(error).toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
  });

  it('does not send an old-account application after its preview finishes under a new account', async () => {
    const preview = deferred<unknown>();
    state.responses.set('/preview', preview.promise);
    state.responses.set('/requests', Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' }));
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const result = sendProviderShareRequest({ invitation: TOKEN, server: PEER }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(state.calls.some((call) => call.path.endsWith('/preview'))).toBe(true));
    state.userId = 'user-2';
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    preview.resolve(Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' }));
    const error = await result;
    expect(__testing.readMarkers()).toEqual({});
    expect(getCrossRegionReceived()).toEqual([]);
    expect(state.calls.map((call) => call.path)).toEqual(['/api/device-link/provider-shares/x/preview']);
    expect(state.clients).toEqual([]);
    expect(error).toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
  });

  it('refreshes existing membership behind an obsolete empty list', async () => {
    const oldSession = deferred<unknown>();
    const memberError = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    state.responses.set('/session', oldSession.promise);
    state.responses.set('/preview', memberError);
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const oldRefresh = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.filter((call) => call.path.endsWith('/session'))).toHaveLength(1));
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    const rejected = expect(previewProviderShare({ invitation: TOKEN, server: PEER })).rejects.toBe(memberError);
    try {
      await vi.waitFor(() => expect(Object.values(__testing.readMarkers())).toEqual([['global']]));
    } finally {
      oldSession.resolve({ credential: null, expiresAt: null, shares: [] });
      await oldRefresh;
      await rejected;
    }
    expect(getCrossRegionReceived()).toEqual([share]);
    expect(Object.values(__testing.readMarkers())).toEqual([['global']]);
    expect(__testing.readMarkers('emptyAccounts')).toEqual({});
    expect(state.calls.filter((call) => call.path.endsWith('/session'))).toHaveLength(2);
  });

  it('remembers confirmed membership through a network failure and restores it on restart', async () => {
    const memberError = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    state.responses.set('/preview', memberError);
    state.responses.set('/session', new Error('network unavailable'));
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    await expect(previewProviderShare({ invitation: TOKEN, server: PEER })).rejects.toBe(memberError);
    expect(Object.values(__testing.readMarkers())).toEqual([['global']]);
    expect(isReceivedSharesReady()).toBe(false);
    await expect(resolveRemoteAgentTargetWhenReady('share:share-local')).resolves.toBe(providerShareHostPeer('share-local', 'owner-pc'));
    stopProviderShareGuest();
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived()).toEqual([share]);
    expect(state.calls.filter((call) => !call.path.endsWith('/session'))).toHaveLength(1);
  });

  it('does not restore membership for a used invitation without server confirmation', async () => {
    const usedError = Object.assign(new Error('link used'), { code: 'PROVIDER_SHARE_LINK_USED' });
    state.responses.set('/preview', usedError);
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await expect(previewProviderShare({ invitation: TOKEN, server: PEER })).rejects.toBe(usedError);
    expect(__testing.readMarkers()).toEqual({});
    expect(state.calls.map((call) => call.path)).toEqual(['/api/device-link/provider-shares/x/preview']);
    expect(state.clients).toEqual([]);
  });

  function remoteGroup(response?: Promise<unknown>) {
    const member = { key: 'share:share-x:openai', kind: 'share', agentDeviceId: 'share:share-x',
      providerId: 'openai', limit: 4, weight: 1, paused: false };
    const view = { providerId: 'openai', config: { strategy: 'expiring', autoSwitch: true, members: [member] },
      members: [{ ...member, label: 'Ann', state: 'available', running: 0 }] };
    const client = createProviderGroupRemoteClient(async (_device, _channel, args) => ({
      ok: true,
      result: response ? await response : (args[0] as { action: string }).action === 'pick'
        ? { kind: 'member', member, label: 'Ann' } : view,
    }), { captureShareRecovery: captureProviderShareGroupRecovery });
    return { client, view };
  }

  it.each(['view', 'pick'] as const)('restores an authorized cross-region group member on %s without another invitation', async (action) => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    expect(__testing.readMarkers()).toEqual({});
    const { client } = remoteGroup();
    if (action === 'view') await Promise.all([client.view('group-owner', 'openai'), client.view('group-owner', 'openai')]);
    else await client.pick('group-owner', { sessionId: 'task', providerId: 'openai', agentKind: 'codex', model: 'model', exclude: [] });
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    expect(target).toBe(providerShareHostPeer('share-x', 'owner-pc'));
    const catalog = await crossRegionInvoke(target, 'maker:provider:list', []);
    expect(catalog).toEqual({ ok: true, result: { providers: [{ id: 'openai' }],
      providerContinuity: { stale: false, remainingMs: expect.any(Number) } } });
    const remaining = (catalog as { result: { providerContinuity: { remainingMs: number } } }).result.providerContinuity.remainingMs;
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(30 * 60_000);
    expect(state.invokes).toEqual([{ target, channel: 'maker:provider:list' }]);
    expect(state.calls.map((call) => call.path)).toEqual(['/api/device-link/provider-shares/x/session']);
    expect(state.calls[0].opts).toMatchObject({ token: null, baseUrl: PEER, skipSessionInvalidation: true });
    expect(Object.values(__testing.readMarkers())).toEqual([['global']]);
    await client.view('group-owner', 'openai');
    expect(state.calls).toHaveLength(1);
  });

  it('withholds group removal evidence during discovery after an empty peer list', async () => {
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    expect(getConfirmedReceivedShareIds()?.has(share.shareId)).toBe(false);
    const response = deferred<unknown>();
    state.responses.set('/session', response.promise);
    const restoring = restoreCrossRegionReceivedForRemoteGroup([share.shareId]);
    try {
      await refreshReceivedShares('poll');
      expect(getConfirmedReceivedShareIds()).toBeNull();
    } finally {
      response.resolve({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
      await restoring;
    }
    expect(getConfirmedReceivedShareIds()?.has(share.shareId)).toBe(true);
  });

  it('refreshes a newly received same-region group share without contacting the peer region', async () => {
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    state.localHasGroupShare = true;
    await remoteGroup().client.view('group-owner', 'openai');
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    expect(target).toBe(providerShareHostPeer('share-x', 'owner-pc'));
    expect(isCrossRegionProviderShareTarget(target)).toBe(false);
    expect(state.calls).toEqual([]);
    expect(__testing.readMarkers()).toEqual({});
  });

  it('routes an approved cross-region executor through the share region and still stops on a pause', async () => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    await resolveRemoteAgentTargetWhenReady('share:share-x');
    const target = providerShareHostPeer('share-x', 'executor-m');
    await renewCrossRegionProviderShareLink(target);
    await expect(crossRegionInvoke(target, 'maker:remote-agent:v1', [{ op: 'caps' }])).resolves.toMatchObject({ ok: true });
    expect(state.invokes).toEqual([{ target, channel: 'maker:remote-agent:v1' }]);
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [{ ...share, status: 'paused' }] });
    await refreshProviderShareCrossRegion('global');
    await expect(renewCrossRegionProviderShareLink(target)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    await expect(crossRegionInvoke(target, 'maker:remote-agent:v1', [{ op: 'caps' }])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect(state.invokes).toHaveLength(1);
  });

  it.each(['preSend', 'beforeDispatch'] as const)('applies %s and share revocation guards at the cross-region send boundary', async guard => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    let checks = 0;
    const preSend = vi.fn(() => {
      checks += 1;
      if (checks > (guard === 'preSend' ? 1 : 0)) throw new Error('closed during wait');
    });
    await expect(crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['send-boundary'] }], undefined, { [guard]: preSend }))
      .rejects.toThrow();
    expect(preSend.mock.calls.length).toBeGreaterThan(guard === 'preSend' ? 1 : 0);
    expect(state.invokes).toEqual([]);

    await crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['cached-boundary'] }]);
    expect(state.invokes).toHaveLength(1);
    state.invokes = [];
    await expect(crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['cached-boundary'] }], undefined,
      { preSend: () => { throw new Error('closed before cached read'); } })).rejects.toThrow();
    expect(state.invokes).toEqual([]);

    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [{ ...share, status: 'paused' }] });
    await refreshProviderShareCrossRegion('global');
    await expect(crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['paused-share'] }]))
      .rejects.toThrow();
    expect(state.invokes).toEqual([]);
  });

  it('does not resume a queued cross-region send after an observed pause and reactivation', async () => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    const entered = deferred<void>();
    const gate = deferred<void>();
    state.invokeEntered = () => entered.resolve();
    state.invokeGate = gate.promise;
    const pending = crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['queued-after-revocation'] }]);
    await entered.promise;
    expect(state.invokes).toEqual([]);
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [{ ...share, status: 'paused' }] });
    await refreshProviderShareCrossRegion('global');
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await refreshProviderShareCrossRegion('global');
    gate.resolve();
    await expect(pending).rejects.toThrow();
    expect(state.invokes).toEqual([]);
  });

  it.each(['member', 'provider', 'host'] as const)('fences a queued send after an observed %s identity change', async field => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    const entered = deferred<void>();
    const gate = deferred<void>();
    state.invokeEntered = () => entered.resolve();
    state.invokeGate = gate.promise;
    const pending = crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: [`queued-${field}`] }]);
    await entered.promise;
    const changed = field === 'member' ? { ...share, memberId: 'member-y' }
      : field === 'provider' ? { ...share, providerId: 'other-provider' }
        : { ...share, hostDeviceId: 'owner-pc-2' };
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [changed] });
    await refreshProviderShareCrossRegion('global');
    gate.resolve();
    await expect(pending).rejects.toThrow();
    expect(state.invokes).toEqual([]);
  });

  it('does not fence a queued send when a normal refresh repeats the same share permissions', async () => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const target = await resolveRemoteAgentTargetWhenReady('share:share-x');
    const entered = deferred<void>();
    const gate = deferred<void>();
    state.invokeEntered = () => entered.resolve();
    state.invokeGate = gate.promise;
    const pending = crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['normal-refresh'] }]);
    await entered.promise;
    await refreshProviderShareCrossRegion('global');
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(state.invokes).toHaveLength(1);
  });

  it('keeps an unchanged queued share usable when a new share crosses the old epoch-map capacity', async () => {
    const shares = (count: number) => Array.from({ length: count }, (_, index) => ({
      ...share, shareId: `share-${index}`, memberId: `member-${index}`, hostDeviceId: 'owner-pc',
    }));
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: shares(1024) });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const target = providerShareHostPeer('share-0', 'owner-pc');
    const entered = deferred<void>();
    const gate = deferred<void>();
    state.invokeEntered = () => entered.resolve();
    state.invokeGate = gate.promise;
    const pending = crossRegionInvoke(target, 'maker:provider:list', [{ capabilities: ['large-share-set'] }]);
    await entered.promise;
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: shares(1025) });
    await refreshProviderShareCrossRegion('global');
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(state.invokes).toHaveLength(1);
  });

  it.each(['paused', 'removed'] as const)('does not turn a group reference into permission for a %s share', async (status) => {
    state.responses.set('/session', { credential: status === 'removed' ? null : CREDENTIAL,
      expiresAt: status === 'removed' ? null : new Date(Date.now() + 86_400_000).toISOString(),
      shares: status === 'removed' ? [] : [{ ...share, status }] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const { client } = remoteGroup();
    await client.view('group-owner', 'openai');
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x')).rejects.toThrow(
      status === 'paused' ? 'REMOTE_AGENT_SHARE_PAUSED' : 'REMOTE_AGENT_SHARE_REMOVED');
    expect(state.calls).toHaveLength(1);
    expect(state.invokes).toEqual([]);
    if (status === 'removed') expect(__testing.readMarkers()).toEqual({});
  });

  it('keeps a failed group recovery unavailable, respects retry backoff and leaves local shares usable', async () => {
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const { client } = remoteGroup();
    await client.view('group-owner', 'openai');
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    const localReads = state.localReceivedReads;
    await client.view('group-owner', 'openai');
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(state.localReceivedReads).toBe(localReads);
    expect(state.calls).toHaveLength(1);
    await expect(resolveRemoteAgentTargetWhenReady('share:share-local')).resolves.toBe(providerShareHostPeer('share-local', 'owner-pc'));
    expect(state.clients).toEqual([]);
  });

  it.each(['local', 'peer'] as const)('does not rediscover a known %s group member during a list failure', async (source) => {
    state.localHasGroupShare = source === 'local';
    if (source === 'peer') state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('initial');
    await refreshProviderShareCrossRegion('global');
    if (source === 'local') {
      state.localReceivedError = true;
      await refreshReceivedShares('failed');
    } else {
      state.responses.set('/session', Object.assign(new Error('unavailable'), { statusCode: 503 }));
      await refreshProviderShareCrossRegion('global');
    }
    const reads = [state.localReceivedReads, state.calls.length];
    await remoteGroup().client.view('group-owner', 'openai');
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect([state.localReceivedReads, state.calls.length]).toEqual(reads);
  });

  it('resolves a newly loaded local share while an unrelated cross-region recovery is pending', async () => {
    const local = deferred();
    const peer = deferred<unknown>();
    state.localReceivedGate = local.promise;
    state.responses.set('/session', peer.promise);
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await remoteGroup().client.view('group-owner', 'openai');
    let target: string | undefined;
    const route = resolveRemoteAgentTargetWhenReady('share:share-local').then((value) => { target = value; });
    const peerRoute = resolveRemoteAgentTargetWhenReady('share:share-x').catch(() => undefined);
    local.resolve();
    try {
      await vi.waitFor(() => expect(target).toBe(providerShareHostPeer('share-local', 'owner-pc')));
      expect(getCrossRegionReceived()).toEqual([]);
    } finally {
      peer.resolve({ credential: null, expiresAt: null, shares: [] });
      await Promise.all([route, peerRoute]);
    }
  });

  it.each(['group', 'session'] as const)('does not restore another account from a late %s response', async (phase) => {
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const response = deferred<unknown>();
    if (phase === 'session') state.responses.set('/session', response.promise);
    const { client, view } = remoteGroup(phase === 'group' ? response.promise : undefined);
    const pending = client.view('group-owner', 'openai');
    let route: Promise<string> | undefined;
    let rejected: Promise<void> | undefined;
    if (phase === 'session') {
      await pending;
      await vi.waitFor(() => expect(state.calls).toHaveLength(1));
      route = resolveRemoteAgentTargetWhenReady('share:share-x');
      rejected = expect(route).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    }
    const markersBeforeSwitch = __testing.readMarkers();
    state.userId = 'user-2';
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    response.resolve(phase === 'group' ? view : {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    await pending;
    await rejected;
    expect(state.calls).toHaveLength(phase === 'group' ? 0 : 1);
    expect(__testing.readMarkers()).toEqual(markersBeforeSwitch);
    expect(getCrossRegionReceived()).toEqual([]);
    expect(state.clients).toEqual([]);
  });

  it('serializes marker read-modify-write across accounts and regions', async () => {
    const firstAccount = 'a'.repeat(64);
    const secondAccount = 'b'.repeat(64);
    await __testing.writeMarker(firstAccount, 'global', true);
    const entered = deferred();
    const release = deferred();
    const rename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return rename(...args);
    });
    const first = __testing.writeMarker(firstAccount, 'global', false, true);
    await entered.promise;
    const second = __testing.writeMarker(secondAccount, 'cn', true);
    release.resolve();
    await Promise.all([first, second]);
    expect(__testing.readMarkers()).toEqual({ [secondAccount]: ['cn'] });
    expect(__testing.readMarkers('emptyAccounts')).toEqual({ [firstAccount]: ['global'] });
  });

  it('continues queued marker writes after a storage failure', async () => {
    const account = 'a'.repeat(64);
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('temporary storage failure'));
    const failed = __testing.writeMarker(account, 'global', false, true);
    const next = __testing.writeMarker(account, 'global', true);
    await expect(failed).rejects.toThrow('temporary storage failure');
    await next;
    expect(__testing.readMarkers()).toEqual({ [account]: ['global'] });
    expect(__testing.readMarkers('emptyAccounts')).toEqual({});
  });

  it.each(['response', 'write'] as const)('keeps a new application when the old empty %s completes late', async (phase) => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    const active = __testing.readMarkers();
    const oldResponse = deferred<unknown>();
    const freshResponse = deferred<unknown>();
    const writeEntered = deferred();
    const releaseWrite = deferred();
    state.responses.set('/session', oldResponse.promise);
    const changed = vi.fn();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    const oldRefresh = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.some((call) => call.path.endsWith('/session'))).toBe(true));
    if (phase === 'write') {
      const writeFile = fsp.writeFile.bind(fsp);
      vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        writeEntered.resolve();
        await releaseWrite.promise;
      });
      oldResponse.resolve({ credential: null, expiresAt: null, shares: [] });
      await writeEntered.promise;
    }
    state.responses.set('/session', freshResponse.promise);
    const application = crossRegionSendRequest('global', TOKEN);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
    if (phase === 'response') await application;
    oldResponse.resolve({ credential: null, expiresAt: null, shares: [] });
    releaseWrite.resolve();
    await Promise.all([application, oldRefresh]);
    expect(__testing.readMarkers()).toEqual(active);
    expect(__testing.readMarkers('emptyAccounts')).toEqual({});
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(state.calls.filter((call) => call.path.endsWith('/session'))).toHaveLength(1);
    freshResponse.resolve({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived()).toEqual([share]);
    expect(changed).toHaveBeenCalledOnce();
    expect(__testing.readMarkers()).toEqual(active);
    stopProviderShareCrossRegion();
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived()).toEqual([share]);
  });

  it('keeps existing membership confirmed and refreshes approval behind an obsolete request', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const staleResponse = deferred<unknown>();
    state.responses.set('/session', staleResponse.promise);
    const pending = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.filter((call) => call.path.endsWith('/session'))).toHaveLength(2));
    await crossRegionSendRequest('global', TOKEN);
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual(['global']);
    const newShare = { ...share, shareId: 'new-share', memberId: 'new-member' };
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share, newShare] });
    const approved = refreshProviderShareCrossRegion('global');
    const anotherWindow = refreshProviderShareCrossRegion('global');
    staleResponse.resolve({ credential: null, expiresAt: null, shares: [] });
    await Promise.all([pending, approved, anotherWindow]);
    expect(state.calls.filter((call) => call.path.endsWith('/session'))).toHaveLength(3);
    expect(getCrossRegionReceived()).toEqual([share, newShare]);
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual(['global']);
    expect(__testing.readMarkers('emptyAccounts')).toEqual({});
  });

  it('discovers the account once without letting favorite hints or old history add requests', async () => {
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    const probe = async () => {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await refreshReceivedShares('test');
      await refreshProviderShareCrossRegion('global');
      for (let i = 0; i < 3; i += 1) {
        getReceivedSharesSnapshot({ ownerStamp: { dataOwnerId: state.userId, ownerGeneration: 1 }, regions: ['global'] });
      }
      await expect(resolveRemoteAgentTargetWhenReady('share:unknown')).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.identityCards).toEqual(['share-session']);
      expect(state.calls.map(call => call.path)).toEqual(['/api/device-link/provider-shares/x/session']);
      expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn', 'global']);
      stopProviderShareGuest();
    };
    await probe();
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    const oldHistory = __testing.readMarkers();
    fs.writeFileSync(path.join(dir, 'remote-agent', 'provider-share-regions.json'), JSON.stringify({ version: 1, accounts: {}, knownAccounts: oldHistory }));
    state.calls = [];
    state.identityCards = [];
    await probe();
    state.userId = 'user-2';
    state.calls = [];
    state.identityCards = [];
    await probe();
  });

  it('rechecks a saved empty list on restart without adding favorite-triggered requests', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    fs.writeFileSync(path.join(dir, 'remote-agent', 'provider-share-regions.json'), JSON.stringify({ version: 1, accounts: __testing.readMarkers() }));
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    await refreshProviderShareCrossRegion('global');
    expect(__testing.readMarkers()).toEqual({});
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'remote-agent', 'provider-share-regions.json'), 'utf8'));
    expect(Object.values(saved.emptyAccounts)).toEqual([['global']]);
    expect(saved.knownAccounts).toBeUndefined();
    state.calls = [];
    state.identityCards = [];
    const recovery = { ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 1 }, regions: ['global'] as const };
    for (let restart = 0; restart < 3; restart += 1) {
      stopProviderShareGuest();
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await refreshReceivedShares('test');
      await refreshProviderShareCrossRegion('global');
      expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn', 'global']);
      expect(getReceivedSharesSnapshot(recovery).confirmedRegions).toEqual(['cn', 'global']);
      getReceivedSharesSnapshot(recovery);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.calls).toHaveLength(restart + 1);
      expect(state.identityCards).toEqual(Array.from({ length: restart + 1 }, () => 'share-session'));
      expect(state.clients).toEqual([]);
    }
    state.userId = 'user-2';
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn']);
  });

  it('invalidates a saved empty list on a new application and never infers revocation from missing credentials', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    await crossRegionSendRequest('global', TOKEN);
    state.responses.delete('/session');
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    await refreshProviderShareCrossRegion('global');
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn']);
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [share] });
    await refreshProviderShareCrossRegion('global');
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn']);
  });

  it('keeps network backoff when favorite recovery is requested repeatedly', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    state.calls = [];
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    const recovery = { ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 1 }, regions: ['global'] as const };
    getReceivedSharesSnapshot(recovery);
    await refreshProviderShareCrossRegion('global');
    expect(state.calls).toHaveLength(1);
    for (let i = 0; i < 5; i += 1) getReceivedSharesSnapshot(recovery);
    await Promise.resolve();
    expect(state.calls).toHaveLength(1);
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn']);
  });

  it.each(['local', 'peer'] as const)('confirms the available region independently when %s list loading fails', async (failed) => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    state.localReceivedError = failed === 'local';
    if (failed === 'local') state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    await refreshProviderShareCrossRegion('global');
    const snapshot = getReceivedSharesSnapshot();
    expect(isReceivedSharesReady()).toBe(false);
    expect(snapshot.confirmedRegions).toEqual([failed === 'local' ? 'global' : 'cn']);
    expect(snapshot.received.map((item) => item.shareId)).toEqual([failed === 'local' ? 'share-x' : 'share-local']);
    const usable = failed === 'local' ? 'share-x' : 'share-local';
    await expect(resolveRemoteAgentTargetWhenReady(`share:${usable}`)).resolves.toBe(providerShareHostPeer(usable, 'owner-pc'));
  });


  it.each([
    ['network', '[DEVICE_LINK_NOT_CONNECTED] Provider share service unreachable', 1],
    ['rate limit', '[PRECONDITION_FAILED] Provider share request rejected', 0],
  ])('bounds explicit catalog retries after a peer-region %s failure', async (_kind, message, expected) => {
    state.responses.set('/session', { shares: [share], credential: CREDENTIAL, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    state.responses.set('/session', new Error(message));
    await refreshProviderShareCrossRegion('global');
    const sessions = () => state.calls.filter(({ path }) => path.endsWith('/session')).length;
    const before = sessions();
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(sessions()).toBe(before);
    const retry = () => resolveRemoteAgentTargetWhenReady('share:share-x', { retryDirectory: true });
    await Promise.all([retry(), retry()].map(result => expect(result).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED')));
    await expect(retry()).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(sessions() - before).toBe(expected);
  });

  it('does not confirm an incomplete or failed peer list for favorite cleanup', async () => {
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
    await refreshProviderShareCrossRegion('global');
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
    state.responses.set('/session', { credential: null, expiresAt: null, deviceId: 'x:cn:abc', shares: [] });
    await refreshProviderShareCrossRegion('global');
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual(['global']);
    stopProviderShareCrossRegion();
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual([]);
  });

  it.each([true, false])('waits for account discovery before reporting received shares ready (empty=%s)', async (empty) => {
    expect(isCrossRegionReceivedReady()).toBe(true);
    const session = deferred<unknown>();
    state.responses.set('/session', session.promise);
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('test');
    expect(getReceivedSharesSnapshot().confirmedRegions).toEqual(['cn']);
    expect(isCrossRegionReceivedReady()).toBe(false);
    expect(isReceivedSharesReady()).toBe(false);
    const route = resolveRemoteAgentTargetWhenReady('share:share-x');
    const resolved = empty
      ? expect(route).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED')
      : expect(route).resolves.toBe(providerShareHostPeer('share-x', 'owner-pc'));
    session.resolve({
      credential: empty ? null : CREDENTIAL,
      expiresAt: empty ? null : new Date(Date.now() + 86_400_000).toISOString(),
      shares: empty ? [] : [share],
    });
    await refreshProviderShareCrossRegion('global');
    await resolved;
    expect(isCrossRegionReceivedReady()).toBe(true);
    expect(isReceivedSharesReady()).toBe(true);
    expect(getReceivedSharesSnapshot().received.map((item) => item.shareId))
      .toEqual(empty ? ['share-local'] : ['share-local', 'share-x']);
  });

  it('retires a denied peer list but keeps a later fresh confirmation usable', async () => {
    state.responses.set('/session', { credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    const events = { changed: vi.fn() };
    startProviderShareCrossRegion(events, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived().map(item => item.shareId)).toEqual(['share-x']);

    state.responses.set('/session', Object.assign(new Error('denied'),
      { code: 'PERMISSION_DENIED', statusCode: 403 }));
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived()).toEqual([]);
    expect(getConfirmedCrossRegionReceivedRegions()).toEqual(['global']);
    expect(events.changed).toHaveBeenCalled();
    expect(() => resolveRemoteAgentTarget('share:share-x')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);

    state.responses.set('/session', { credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived().map(item => item.shareId)).toEqual(['share-x']);
  });

  it('keeps an existing cross-region lease during an unavailable list refresh', async () => {
    state.responses.set('/session', { credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('initial');
    await refreshProviderShareCrossRegion('global');
    expect(findReceivedShare('share-x')).toMatchObject({ shareId: 'share-x' });

    state.responses.set('/session', Object.assign(new Error('unavailable'), { statusCode: 503 }));
    await refreshProviderShareCrossRegion('global');
    expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(2);
    expect(getCrossRegionReceived()).toMatchObject([{ shareId: 'share-x' }]);
    expect(findReceivedShare('share-x')).toBeNull();
    expect(findReceivedShare('share-x', { existingLease: true })).toMatchObject({ shareId: 'share-x' });
  });

  it('classifies an unconfirmed cross-region list as unavailable until both regions confirm absence', async () => {
    state.responses.set('/session', Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED', statusCode: 403 }));
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await refreshReceivedShares('local-ready');
    await refreshProviderShareCrossRegion('global');
    expect(getReceivedSharesSnapshot().confirmedRegions).toContain('cn');
    expect(() => resolveRemoteAgentTarget('share:share-x')).toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
    expect(receivedShareRemoved('share-x')).toBe(false);

    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    await refreshProviderShareCrossRegion('global');
    expect(() => resolveRemoteAgentTarget('share:share-x')).toThrow(/REMOTE_AGENT_SHARE_REMOVED/);
    expect(receivedShareRemoved('share-x')).toBe(true);
  });

  it('keeps the bounded peer directory when the cross-region switch is disabled', async () => {
    state.responses.set('/session', { credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived().map(item => item.shareId)).toEqual(['share-x']);

    state.responses.set('/session', Object.assign(new Error('disabled'),
      { code: 'PROVIDER_SHARE_CROSS_REGION_DISABLED' }));
    await refreshProviderShareCrossRegion('global');
    expect(getCrossRegionReceived().map(item => item.shareId)).toEqual(['share-x']);
  });

  it.each([false, true])('publishes live owner reachability without renewing credentials, directory trust or queued permissions (initiallyOnline=%s)', async (hostOnline) => {
    const offline = { ...share, hostOnline, hostCapable: false };
    const other = { ...offline, shareId: 'share-other', memberId: 'member-other' };
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [offline, other],
    });
    const changed = vi.fn();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const previous = getCrossRegionReceived();
    const budget = getConfirmedCrossRegionRegionBudgets().global;
    changed.mockClear();
    const peer = providerShareHostPeer(share.shareId, share.hostDeviceId);
    const entered = deferred();
    const release = deferred();
    state.invokeEntered = () => entered.resolve();
    state.invokeGate = release.promise;
    const queued = crossRegionInvoke(peer, 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    await entered.promise;
    state.invokeGate = null;
    await crossRegionInvoke(peer, 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    release.resolve();
    await expect(queued).resolves.toMatchObject({ ok: true });
    expect(getCrossRegionReceived()).toEqual([{ ...offline, hostOnline: true, hostCapable: true }, other]);
    expect(previous).toEqual([offline, other]);
    expect(changed).toHaveBeenCalledOnce();
    expect(getConfirmedCrossRegionRegionBudgets().global?.id).toBe(budget?.id);
    await crossRegionInvoke(providerShareHostPeer(other.shareId, 'delegate-pc'), 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    expect(getCrossRegionReceived()[1]).toEqual(other);
    expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0].stopped).toBe(false);
  });

  it('uses current owner pushes to correct offline display without reviving paused or retired shares', async () => {
    const offline = { ...share, hostOnline: false, hostCapable: false };
    const paused = { ...offline, shareId: 'paused', memberId: 'paused-member', status: 'paused' };
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [offline, paused],
    });
    const changed = vi.fn();
    const catalogChanged = vi.fn();
    startProviderShareCrossRegion({ changed, catalogChanged }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    changed.mockClear();
    const push = (shareId: string, deviceId = share.hostDeviceId): Envelope => ({
      v: 1, kind: 'push', src: providerShareHostPeer(shareId, deviceId),
      payload: { channel: 'maker:provider:changed', payload: {} },
    });
    const oldPush = state.clients[0].onFrame!;
    oldPush(push('unknown'));
    oldPush(push(paused.shareId));
    oldPush(push(share.shareId, 'delegate-pc'));
    expect(changed).not.toHaveBeenCalled();
    oldPush(push(share.shareId));
    expect(getCrossRegionReceived()).toEqual([{ ...offline, hostOnline: true, hostCapable: true }, paused]);
    expect(changed).toHaveBeenCalledOnce();
    expect(catalogChanged).toHaveBeenCalledExactlyOnceWith('share:share-x');
    const session = state.responses.get('/session');
    state.responses.set('/session', new Error('network unavailable'));
    await refreshProviderShareCrossRegion('global');
    oldPush(push(share.shareId));
    expect(catalogChanged).toHaveBeenCalledOnce();
    expect(state.clients[0].stopped).toBe(false);
    state.responses.set('/session', session);
    await refreshProviderShareCrossRegion('global');
    stopProviderShareCrossRegion();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    changed.mockClear();
    oldPush(push(share.shareId));
    expect(changed).not.toHaveBeenCalled();
    expect(getCrossRegionReceived()).toEqual([offline, paused]);
  });

  it.each(['offline-error', 'offline-result', 'timeout'] as const)('only explicit host-offline evidence changes display on %s', async (failure) => {
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    const changed = vi.fn();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    changed.mockClear();
    if (failure === 'offline-result') state.invokeResult = { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } };
    else state.invokeError = new DeviceLinkError(failure === 'offline-error' ? 'DEVICE_OFFLINE' : 'INVOKE_TIMEOUT', 'test transport failure');
    const peer = providerShareHostPeer(share.shareId, share.hostDeviceId);
    await crossRegionInvoke(peer, 'maker:provider:list', [], undefined, { liveProviderMetadata: true }).catch(() => undefined);
    expect(getCrossRegionReceived()).toEqual([{ ...share, hostOnline: failure === 'timeout' }]);
    expect(changed).toHaveBeenCalledTimes(failure === 'timeout' ? 0 : 1);
    state.invokeError = null;
    state.invokeResult = null;
    await crossRegionInvoke(peer, 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    expect(getCrossRegionReceived()).toEqual([share]);
  });

  it('keeps a cached model list from claiming the offline host is online', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share],
    });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const peer = providerShareHostPeer(share.shareId, share.hostDeviceId);
    await crossRegionInvoke(peer, 'maker:provider:list', []);
    vi.advanceTimersByTime(REMOTE_CATALOG_FRESH_MS);
    state.invokeError = new DeviceLinkError('DEVICE_OFFLINE', 'offline');
    await expect(crossRegionInvoke(peer, 'maker:provider:list', [])).resolves.toMatchObject({
      ok: true, result: { providerContinuity: { stale: true } },
    });
    expect(getCrossRegionReceived()).toEqual([{ ...share, hostOnline: false }]);
  });

  it.each([
    { membership: 'same', initiallyOnline: false },
    { membership: 'same', initiallyOnline: true },
    { membership: 'paused', initiallyOnline: false },
    { membership: 'replaced', initiallyOnline: false },
    { membership: 'removed', initiallyOnline: false },
  ])('merges live presence behind an older list (membership=$membership, initiallyOnline=$initiallyOnline)', async ({ membership, initiallyOnline }) => {
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [{ ...share, hostOnline: initiallyOnline, hostCapable: initiallyOnline }],
    });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const response = deferred<unknown>();
    state.responses.set('/session', response.promise);
    const refreshing = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(2));
    await crossRegionInvoke(providerShareHostPeer(share.shareId, share.hostDeviceId), 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    const received = membership === 'removed' ? [] : [{
      ...share, hostOnline: false, hostCapable: false,
      ...(membership === 'paused' ? { status: 'paused' } : {}),
      ...(membership === 'replaced' ? { memberId: 'replacement' } : {}),
    }];
    response.resolve({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: received });
    await refreshing;
    expect(getCrossRegionReceived()).toEqual(membership === 'same' ? [{ ...share, hostOnline: true }] : received);
  });

  it('lets a list requested after live presence replace that older observation', async () => {
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [{ ...share, hostOnline: false, hostCapable: false }],
    });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const entered = deferred();
    const release = deferred();
    state.identityHook = async () => { entered.resolve(); await release.promise; };
    const refreshing = refreshProviderShareCrossRegion('global');
    await entered.promise;
    await crossRegionInvoke(providerShareHostPeer(share.shareId, share.hostDeviceId), 'maker:provider:list', [], undefined, { liveProviderMetadata: true });
    expect(getCrossRegionReceived()[0].hostOnline).toBe(true);
    expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
    release.resolve();
    await refreshing;
    expect(getCrossRegionReceived()[0].hostOnline).toBe(false);
  });

  it('only accepts the two official regions', async () => {
    await expect(crossRegionOfIntent({ invitation: TOKEN, server: LOCAL }, LOCAL)).resolves.toBeNull();
    await expect(crossRegionOfIntent({ invitation: TOKEN, server: PEER }, LOCAL)).resolves.toBe('global');
    await expect(crossRegionOfIntent({ invitation: TOKEN, server: 'https://evil.example' }, LOCAL)).rejects.toThrow();
  });

  it('sends requests with an identity card only and remembers the region without secrets', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    const sent = await crossRegionSendRequest('global', TOKEN);
    expect(sent.requestToken).toBe(TOKEN);
    expect(state.calls[0].opts).toMatchObject({ token: null, skipAutoRefresh: true, skipSessionInvalidation: true, baseUrl: PEER });
    expect(state.calls[0].opts.headers).toBeUndefined();
    expect((state.calls[0].opts.body as { identityCard: string }).identityCard).toMatch(/^card:share-request:/);
    const markers = __testing.readMarkers();
    expect(Object.values(markers)).toEqual([['global']]);
    expect(fs.readFileSync(path.join(dir, 'remote-agent', 'provider-share-regions.json'), 'utf8')).not.toContain(TOKEN);
  });

  it('automatically connects with only the account share credential', async () => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), deviceId: 'x:cn:abc', shares: [share] });
    const changed = vi.fn();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(state.calls[0].path).toBe('/api/device-link/provider-shares/x/session');
    expect(state.calls[0].opts.token).toBeNull();
    expect(getCrossRegionReceived().map((item) => item.shareId)).toEqual(['share-x']);
    expect(isCrossRegionProviderShareTarget(providerShareHostPeer('share-x', 'owner-pc'))).toBe(true);
    expect(isCrossRegionProviderShareTarget(providerShareHostPeer('share-y', 'owner-pc'))).toBe(false);
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0].opts.authorizationScheme).toBe('ProviderShareGuest');
    await expect((state.clients[0].opts.getToken as () => Promise<string | null>)()).resolves.toBe(CREDENTIAL);
    expect((state.clients[0].opts.getHello as () => { remoteControlEnabled: boolean })().remoteControlEnabled).toBe(false);

    stopProviderShareCrossRegion();
    expect(state.clients[0].stopped).toBe(true);
    expect(getCrossRegionReceived()).toEqual([]);
  });

  it('forgets the region once the peer reports no shares', async () => {
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await crossRegionSendRequest('global', TOKEN);
    state.responses.set('/session', { credential: null, expiresAt: null, deviceId: 'x:cn:abc', shares: [] });
    const changed = vi.fn();
    startProviderShareCrossRegion({ changed }, { userDataDir: dir });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    await vi.waitFor(() => expect(__testing.readMarkers()).toEqual({}));
    expect(state.clients).toHaveLength(0);
  });
});

describe('cross-region identity request owner boundary', () => {
  it.each([
    { point: 'endpoint', switched: true },
    { point: 'identity', switched: true },
    { point: 'identity', switched: false },
  ] as const)('keeps membership recovery scoped at $point (switched=$switched)', async ({ point, switched }) => {
    const entered = deferred();
    const resume = deferred();
    let endpoints = 0;
    state.endpointHook = async () => {
      if (++endpoints === 3 && point === 'endpoint') { entered.resolve(); await resume.promise; }
    };
    state.identityHook = async purpose => {
      if (purpose === 'share-session' && point === 'identity') { entered.resolve(); await resume.promise; }
    };
    state.responses.set('/preview', Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' }));
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const result = previewProviderShare({ invitation: TOKEN, server: PEER }).catch(error => error);
    await entered.promise;
    if (switched) {
      state.userId = 'user-2';
      await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    }
    resume.resolve();
    expect(await result).toMatchObject({ code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    expect(state.cardOwners).toEqual(point === 'endpoint' ? ['user-1'] : ['user-1', 'user-1']);
    expect(state.calls.map(call => call.path.replace('/api/device-link/provider-shares/x', '')))
      .toEqual(switched ? ['/preview'] : ['/preview', '/session']);
    expect(state.clients).toHaveLength(switched ? 0 : 1);
    expect(getCrossRegionReceived().map(item => item.shareId)).toEqual(switched ? [] : ['share-x']);
  });

  it.each([
    { action: 'preview', point: 'endpoint' }, { action: 'preview', point: 'identity' },
    { action: 'send', point: 'endpoint' }, { action: 'send', point: 'identity' },
  ] as const)('rejects old-owner $action at its $point boundary', async ({ action, point }) => {
    const entered = deferred();
    const resume = deferred();
    let endpoints = 0;
    let cards = 0;
    state.endpointHook = async () => {
      if (++endpoints === (action === 'preview' ? 2 : 3) && point === 'endpoint') { entered.resolve(); await resume.promise; }
    };
    state.identityHook = async () => {
      if (++cards === (action === 'preview' ? 1 : 2) && point === 'identity') { entered.resolve(); await resume.promise; }
    };
    state.responses.set('/preview', { ...share, state: 'unused', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    state.responses.set('/requests', { requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString(), requestToken: TOKEN });
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    const input = { invitation: TOKEN, server: PEER };
    const result = (action === 'preview' ? previewProviderShare(input) : sendProviderShareRequest(input)).catch(error => error);
    await entered.promise;
    state.userId = 'user-2';
    await startGuestAfterEmptyDiscovery({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    resume.resolve();
    expect(await result).toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    const issued = (action === 'send' ? 1 : 0) + (point === 'identity' ? 1 : 0);
    expect(state.cardOwners).toEqual(Array.from({ length: issued }, () => 'user-1'));
    expect(state.calls.map(call => call.path.replace('/api/device-link/provider-shares/x', '')))
      .toEqual(action === 'preview' ? [] : ['/preview']);
    expect(__testing.readMarkers()).toEqual({});
    expect(state.clients).toHaveLength(0);
  });
  it.each([true, false])('keeps the directory visible beyond its original deadline only with read-only support (%s)', async (supported) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const gate = deferred();
      state.endpointsGate = gate.promise;
      state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share], directoryReadSupported: supported });
      state.responses.set('/directory', { shares: [{ ...share, providerLabel: 'Updated' }] });
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      gate.resolve();
      await refreshProviderShareCrossRegion('global');

      const first = getConfirmedCrossRegionRegionBudgets().global;
      expect(first?.id).toBeTruthy();
      expect(first?.order).toBeGreaterThan(0);
      expect(first?.remainingMs).toBeLessThanOrEqual(PROVIDER_METADATA_TRUST_MS - 10 * 60_000);
      const repeated = getConfirmedCrossRegionRegionBudgets().global;
      expect(repeated?.id).toBe(first?.id);
      expect(getReceivedSharesSnapshot().regionBudget?.global?.id).toBe(first?.id);
      await vi.advanceTimersByTimeAsync(PROVIDER_METADATA_TRUST_MS - 10 * 60_000);
      if (supported) await vi.waitFor(() => {
        const snapshot = getReceivedSharesSnapshot();
        expect(snapshot.received.find(item => item.shareId === share.shareId)?.providerLabel).toBe('Updated');
        expect(snapshot.regionBudget?.global?.order).toBeGreaterThan(first?.order ?? 0);
        expect(snapshot.regionBudget?.global?.remainingMs).toBeGreaterThan(0);
      });
      else expect(getConfirmedCrossRegionRegionBudgets().global?.remainingMs).toBe(0);
      expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
      const reads = state.calls.filter(call => call.path.endsWith('/directory'));
      expect(reads).toHaveLength(supported ? 1 : 0);
      if (supported) expect(reads[0].opts).toMatchObject({ token: null, headers: { Authorization: 'ProviderShareGuest ' + CREDENTIAL } });
      expect(state.identityCards).toEqual(['share-session']);
      expect(state.clients).toHaveLength(1);
      expect(state.clients[0].stopped).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cross-region display budget on awake time after sleep', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const crossRegionShare = { ...share, shareId: 'share-cross-wake', memberId: 'member-cross-wake',
      owner: { ...share.owner, region: 'global' }, status: 'active' };
    state.responses.set('/session', {
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [crossRegionShare],
    });
    const events = new EventEmitter();
    const tracker = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => {
        events.on(event, listener);
        return () => { events.off(event, listener); };
      },
      now: Date.now, getSystemIdleTime: () => Infinity, log: vi.fn(),
      startSampling: (sample, interval) => {
        const timer = setInterval(sample, interval);
        return () => clearInterval(timer);
      },
    } satisfies SleepAwareDeps);
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await refreshReceivedShares('initial');
      await refreshProviderShareCrossRegion('global');
      const initial = getConfirmedCrossRegionRegionBudgets().global!;
      expect(initial.remainingMs).toBe(PROVIDER_METADATA_TRUST_MS);
      expect(getReceivedSharesSnapshot().regionBudget?.global).toEqual(initial);
      state.responses.set('/session', new Error('temporarily unavailable'));
      await vi.advanceTimersByTimeAsync(60_000);
      events.emit('suspend');
      await vi.advanceTimersByTimeAsync(33 * 60_000);
      events.emit('resume');
      const woke = getReceivedSharesSnapshot().regionBudget?.global!;
      expect(woke.remainingMs).toBe(PROVIDER_METADATA_TRUST_MS - 60_000);
      expect(woke.id).not.toBe(initial.id);
      expect(woke.order).toBeGreaterThan(initial.order!);
      expect(getReceivedSharesSnapshot().regionBudget?.global).toEqual(woke);
    } finally {
      tracker();
      stopProviderShareGuest();
      stopProviderShareCrossRegion();
      vi.unstubAllGlobals();
    }
  });

  it.each(['timeout', 'rate-limit', 'denied', 'empty'] as const)('handles a %s directory response without rotating credentials or extending failed metadata', async (failure) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share], directoryReadSupported: true });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const anchor = getConfirmedCrossRegionRegionBudgets().global?.id;
    state.responses.set('/directory', failure === 'empty' ? { shares: [] }
      : failure === 'rate-limit' ? Object.assign(new Error('busy'), { statusCode: 429, retryAt: Date.now() + 40 * 60_000 })
      : failure === 'denied' ? Object.assign(new Error('denied'), { statusCode: 401 }) : new Error('timeout'));
    await refreshProviderShareCrossRegion('global');
    expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(1);
    expect(state.calls.filter(call => call.path.endsWith('/directory'))).toHaveLength(1);
    if (failure === 'empty' || failure === 'denied') {
      expect(getCrossRegionReceived()).toEqual([]);
      expect(state.clients[0].stopped).toBe(true);
    } else {
      expect(getConfirmedCrossRegionRegionBudgets().global?.id).toBe(anchor);
      expect(state.clients[0].stopped).toBe(false);
      if (failure === 'rate-limit') {
        await vi.advanceTimersByTimeAsync(31 * 60_000);
        expect(state.calls.filter(call => call.path.endsWith('/directory'))).toHaveLength(1);
        expect(getConfirmedCrossRegionRegionBudgets().global?.remainingMs).toBe(0);
      }
      state.responses.set('/directory', { shares: [share] });
      await refreshProviderShareCrossRegion('global');
      expect(getConfirmedCrossRegionRegionBudgets().global?.id).not.toBe(anchor);
      expect(getCrossRegionReceived()).toHaveLength(1);
    }
  });

  it('keeps the 12-hour credential renewal deadline across repeated successful directory reads', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    state.responses.set('/session', () => ({ credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [share], directoryReadSupported: true }));
    state.responses.set('/directory', { shares: [share] });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    for (let interval = 1; interval <= 36; interval++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await refreshProviderShareCrossRegion('global');
      expect(getConfirmedCrossRegionRegionBudgets().global?.remainingMs).toBeGreaterThan(0);
      expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(interval === 36 ? 2 : 1);
    }
    expect(state.identityCards).toEqual(['share-session', 'share-session']);
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0].stopped).toBe(false);
  });

  it('renews an expiring credential after an already pending directory read', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share], directoryReadSupported: true });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const gate = deferred<{ shares: typeof share[] }>();
    state.responses.set('/directory', gate.promise);
    const pending = refreshProviderShareCrossRegion('global');
    await vi.waitFor(() => expect(state.calls.filter(call => call.path.endsWith('/directory'))).toHaveLength(1));
    vi.setSystemTime(Date.now() + 23 * 60 * 60_000 + 1);
    const renewed = 'r'.repeat(43);
    state.responses.set('/session', { credential: renewed, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share], directoryReadSupported: true });
    const token = (state.clients[0].opts.getToken as () => Promise<string>)();
    gate.resolve({ shares: [share] });
    await pending;
    expect(await token).toBe(renewed);
    expect(state.calls.filter(call => call.path.endsWith('/session'))).toHaveLength(2);
  });

  it('discards a directory response after switching accounts', async () => {
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share], directoryReadSupported: true });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    const gate = deferred<{ shares: typeof share[] }>();
    state.responses.set('/directory', gate.promise);
    const pending = refreshProviderShareCrossRegion('global');
    state.userId = 'user-2';
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    gate.resolve({ shares: [share] });
    await pending;
    expect(getCrossRegionReceived()).toEqual([]);
    expect(state.clients[0].stopped).toBe(true);
  });

  it('maps peer-region shares polled by the local runtime to the active realm budget without extending cross-region V1', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const agentNetPeerShare: ProviderShareReceived = {
        ...share,
        shareId: 'share-an-global',
        memberId: 'member-an-global',
        owner: { displayName: 'Peer', avatarUrl: null, region: 'global' },
        status: 'active',
      };
      const crossRegionShare: ProviderShareReceived = {
        ...share,
        owner: { ...share.owner, region: 'global' },
        status: 'active',
      };
      state.extraLocalReceived = [agentNetPeerShare];
      state.responses.set('/session', {
        credential: CREDENTIAL,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        shares: [crossRegionShare],
      });
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await refreshReceivedShares('initial');
      await refreshProviderShareCrossRegion('global');

      await vi.advanceTimersByTimeAsync(PROVIDER_METADATA_TRUST_MS + 1_000);
      await refreshReceivedShares('renewed-local');

      const snapshot = getReceivedSharesSnapshot();
      expect(snapshot.regionBudget?.cn?.remainingMs).toBeGreaterThan(0);
      expect(snapshot.regionBudget?.global?.remainingMs).toBe(0);
      expect(snapshot.shareBudgetRegions).toEqual({ 'share-an-global': 'cn' });
      expect(providerShareDirectoryRegion(agentNetPeerShare)).toBe('cn');
      expect(providerShareDirectoryRegion(crossRegionShare)).toBe('global');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: 'initial 429 without Retry-After uses 5m+jitter then 10m+jitter',
      confirmedEmpty: false,
      makeError: () => Object.assign(new Error('[PRECONDITION_FAILED] Provider share request rejected'), {
        code: 'PRECONDITION_FAILED', statusCode: 429,
      }),
      firstDelayMs: 5 * 60_000 + Math.floor(0.5 * Math.round(5 * 60_000 * 0.25)),
      secondDelayMs: 10 * 60_000 + Math.floor(0.5 * Math.round(10 * 60_000 * 0.25)),
    },
    {
      name: '429 with Retry-After honors server deadline plus jitter',
      confirmedEmpty: false,
      makeError: () => Object.assign(new Error('[PRECONDITION_FAILED] Provider share request rejected'), {
        code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 15 * 60_000,
      }),
      firstDelayMs: 15 * 60_000 + Math.floor(0.5 * Math.round(15 * 60_000 * 0.25)),
      secondDelayMs: 15 * 60_000 + Math.floor(0.5 * Math.round(15 * 60_000 * 0.25)),
    },
    {
      name: '429 with far-future Retry-After caps at 60m plus jitter',
      confirmedEmpty: false,
      makeError: () => Object.assign(new Error('[PRECONDITION_FAILED] Provider share request rejected'), {
        code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 24 * 60 * 60_000,
      }),
      firstDelayMs: 60 * 60_000 + Math.floor(0.5 * 5 * 60_000),
      secondDelayMs: 60 * 60_000 + Math.floor(0.5 * 5 * 60_000),
    },
    {
      name: 'confirmed-empty region backs off at least 30m then 60m on 429',
      confirmedEmpty: true,
      makeError: () => Object.assign(new Error('[PRECONDITION_FAILED] Provider share request rejected'), {
        code: 'PRECONDITION_FAILED', statusCode: 429,
      }),
      firstDelayMs: 30 * 60_000 + Math.floor(0.5 * 5 * 60_000),
      secondDelayMs: 60 * 60_000 + Math.floor(0.5 * 5 * 60_000),
    },
    {
      name: 'header-only 429 observed via onRetryAfter enforces Retry-After',
      confirmedEmpty: false,
      makeError: (opts: Record<string, unknown>) => {
        (opts.onRetryAfter as ((retryAt: number, base: string) => void) | undefined)?.(Date.now() + 12 * 60_000, PEER);
        return new Error('[DEVICE_LINK_NOT_CONNECTED] Provider share service unreachable');
      },
      firstDelayMs: 12 * 60_000 + Math.floor(0.5 * Math.round(12 * 60_000 * 0.25)),
      secondDelayMs: 12 * 60_000 + Math.floor(0.5 * Math.round(12 * 60_000 * 0.25)),
    },
  ])('backs off cross-region discovery on 429 ($name)', async ({ confirmedEmpty, makeError, firstDelayMs, secondDelayMs }) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const sessions = () => state.calls.filter(call => call.path.endsWith('/session')).length;
    if (confirmedEmpty) {
      state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
      startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
      await waitForCrossRegionReceived();
      state.calls = [];
      state.responses.set('/session', (opts: Record<string, unknown>) => makeError(opts));
      await vi.advanceTimersByTimeAsync(45 * 60_000);
      await waitForCrossRegionReceived();
    } else {
      state.responses.set('/session', (opts: Record<string, unknown>) => makeError(opts));
      startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
      await waitForCrossRegionReceived();
    }
    expect(sessions()).toBe(1);
    await vi.advanceTimersByTimeAsync(firstDelayMs - 1);
    expect(sessions()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitForCrossRegionReceived();
    expect(sessions()).toBe(2);
    await vi.advanceTimersByTimeAsync(secondDelayMs - 1);
    expect(sessions()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitForCrossRegionReceived();
    expect(sessions()).toBe(3);
  });

  it('holds 429 cooldown across restarts and background triggers, honors rollback, and keeps explicit actions immediate', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const sessions = () => state.calls.filter(call => call.path.endsWith('/session')).length;
    state.responses.set('/session', () => Object.assign(
      new Error('[PRECONDITION_FAILED] Provider share request rejected'),
      { code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 12 * 60_000 },
    ));
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await waitForCrossRegionReceived();
    expect(sessions()).toBe(1);

    stopProviderShareGuest();
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    getReceivedSharesSnapshot({ ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 1 }, regions: ['global'] });
    await restoreCrossRegionReceivedForRemoteGroup([share.shareId]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessions()).toBe(1);

    state.userId = 'user-2';
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await waitForCrossRegionReceived();
    expect(sessions()).toBe(2);

    state.userId = 'user-1';
    state.responses.set('/session', () => ({
      credential: CREDENTIAL, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), shares: [share],
    }));
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    expect(sessions()).toBe(2);
    const realDateNow = Date.now();
    vi.setSystemTime(realDateNow - 2 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await waitForCrossRegionReceived();
    expect(sessions()).toBe(3);
    expect(getCrossRegionReceived()).toEqual([share]);

    state.responses.set('/session', () => Object.assign(
      new Error('[PRECONDITION_FAILED] Provider share request rejected'),
      { code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 10 * 60_000 },
    ));
    await refreshProviderShareCrossRegion('global');
    const afterCooldownStart = sessions();
    expect(afterCooldownStart).toBe(4);
    await expect(resolveRemoteAgentTargetWhenReady('share:share-x', { retryDirectory: true })).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    const getToken = state.clients[0].opts.getToken as () => Promise<string | null>;
    await expect(getToken()).resolves.toBe(CREDENTIAL);
    expect(sessions()).toBe(afterCooldownStart);

    state.responses.set('/session', () => new Error('[DEVICE_LINK_NOT_CONNECTED] Provider share service unreachable'));
    await refreshProviderShareCrossRegion('global');
    expect(sessions()).toBe(afterCooldownStart + 1);
    stopProviderShareGuest();
    startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(sessions()).toBe(afterCooldownStart + 1);

    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await refreshProviderShareCrossRegion('global');
    expect(sessions()).toBe(afterCooldownStart + 2);
    expect(getCrossRegionReceived()).toEqual([share]);

    state.responses.set('/session', () => Object.assign(
      new Error('[PRECONDITION_FAILED] Provider share request rejected'),
      { code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 10 * 60_000 },
    ));
    await refreshProviderShareCrossRegion('global');
    const beforePreview = sessions();
    const alreadyMember = Object.assign(new Error('already a member'), { code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    state.responses.set('/preview', alreadyMember);
    state.responses.set('/session', { credential: CREDENTIAL, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shares: [share] });
    await expect(previewProviderShare({ invitation: TOKEN, server: PEER })).rejects.toBe(alreadyMember);
    expect(sessions()).toBe(beforePreview + 1);

    state.responses.set('/session', () => Object.assign(
      new Error('[PRECONDITION_FAILED] Provider share request rejected'),
      { code: 'PRECONDITION_FAILED', statusCode: 429, retryAt: Date.now() + 10 * 60_000 },
    ));
    await refreshProviderShareCrossRegion('global');
    const beforeLeave = sessions();
    state.responses.set('/received/member-x/leave', {});
    state.responses.set('/session', { credential: null, expiresAt: null, shares: [] });
    await expect(crossRegionLeave('member-x')).resolves.toBe(true);
    expect(sessions()).toBe(beforeLeave + 1);
    expect(getCrossRegionReceived()).toEqual([]);
  });

  it('preserves 429 statusCode and retryAt in rethrowProviderShareError without altering IPC errors', async () => {
    const actual = await vi.importActual<typeof import('../providerShareApi.js')>('../providerShareApi.js');
    const retryAt = Date.now() + 90_000;
    const rateLimited = Object.assign(new Error('secret upstream body'), { code: 'RATE_LIMITED', statusCode: 429, retryAt });
    expect(() => actual.rethrowProviderShareError(rateLimited)).toThrow('[PRECONDITION_FAILED] Provider share request rejected');
    try {
      actual.rethrowProviderShareError(rateLimited);
    } catch (error) {
      expect(error).toMatchObject({ code: 'PRECONDITION_FAILED', statusCode: 429, retryAt });
      expect((error as Error).message).not.toContain('secret upstream body');
    }

    const aborted429 = Object.assign(new Error('aborted body'), { code: 'NETWORK_ERROR', httpStatus: 429, retryAt });
    try {
      actual.rethrowProviderShareError(aborted429);
    } catch (error) {
      expect(error).toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED', statusCode: 429, retryAt });
    }

    const conflict = Object.assign(new Error('conflict'), { code: 'CONFLICT', statusCode: 409 });
    try {
      actual.rethrowProviderShareError(conflict);
    } catch (error) {
      expect(error).toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(error).not.toHaveProperty('statusCode');
    }
  });

  it('forwards cross-region link-close shutdown/terminal and stream-accepted events while gating stale clients', async () => {
    state.responses.set('/session', {
      credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [share],
    });
    const observed: Array<{ type: string; peer: string }> = [];
    const peer = providerShareHostPeer('share-x', 'exec-cross-m');
    startProviderShareCrossRegion({
      changed: vi.fn(),
      peerRestart: (event: { type: string; peer: string }) => { observed.push(event); },
    } as Parameters<typeof startProviderShareCrossRegion>[0], { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    await crossRegionInvoke(peer, 'maker:remote-agent:v1', [{ op: 'caps' }], 5_000);

    const client = state.clients[0];
    expect(client?.onFrame).toBeTypeOf('function');
    expect(client?.onPeerStreamAccepted).toBeTypeOf('function');

    client!.onFrame!({ kind: 'link-close', src: peer, payload: { reason: 'shutdown' } } as unknown as Envelope);
    client!.onPeerStreamAccepted!(peer, 'stream-2');
    client!.onFrame!({ kind: 'link-close', src: peer, payload: { reason: 'revoked' } } as unknown as Envelope);
    client!.onFrame!({ kind: 'link-close', src: peer, payload: { reason: 'transport-timeout' } } as unknown as Envelope);

    expect(observed).toEqual([
      { type: 'restarting', peer },
      { type: 'recovered', peer },
      { type: 'terminally-closed', peer },
    ]);

    stopProviderShareCrossRegion();
    client!.onFrame!({ kind: 'link-close', src: peer, payload: { reason: 'shutdown' } } as unknown as Envelope);
    client!.onPeerStreamAccepted!(peer, 'stream-3');
    expect(observed).toHaveLength(3);
  });

  it('bridges cross-region shutdown through providerShareGuest and retains restart grace across transient REST failure', async () => {
    state.responses.set('/session', {
      credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [share],
    });
    const tracker = createPeerRestartNoticeTracker({ now: () => 0 });
    const lastObserved = new Map<string, boolean>();
    const offRestart = onProviderSharePeerRestart((event) => {
      if (event.type === 'restarting') tracker.noteRestarting(event.peer);
      else if (event.type === 'recovered') tracker.noteRecovered(event.peer);
      else if (event.type === 'terminally-closed') tracker.noteTerminallyClosed(event.peer);
    });
    const offChanged = onProviderShareReceivedChanged(() => {
      reconcileReceivedShareRestartState(
        tracker,
        lastObserved,
        getReceivedShares(),
        getReceivedShares({ retainUnavailable: true }),
        getConfirmedReceivedShareIds(),
      );
    });
    try {
      startProviderShareGuest({ changed: vi.fn(), settled: vi.fn() }, { userDataDir: dir });
      await refreshReceivedShares('initial');
      await refreshProviderShareCrossRegion('global');
      const peer = providerShareHostPeer('share-x', 'exec-cross-m');
      await crossRegionInvoke(peer, 'maker:remote-agent:v1', [{ op: 'caps' }], 5_000);

      state.clients[0]!.onFrame!({ kind: 'link-close', src: peer, payload: { reason: 'shutdown' } } as unknown as Envelope);
      expect(tracker.isRestarting(peer)).toBe(true);
      expect(tracker.wasRecentlyRestarted(peer)).toBe(true);

      state.localReceivedError = true;
      state.responses.set('/session', Object.assign(new Error('unavailable'), { statusCode: 503 }));
      await refreshReceivedShares('transient-failure');
      await refreshProviderShareCrossRegion('global');
      expect(getReceivedShares()).toEqual([]);
      expect(getReceivedShares({ retainUnavailable: true }).some(s => s.shareId === 'share-x')).toBe(true);
      expect(tracker.isRestarting(peer)).toBe(true);
      expect(tracker.wasRecentlyRestarted(peer)).toBe(true);
    } finally {
      offRestart();
      offChanged();
    }
  });

  it('preserves 409 statusCode and forwards expectedErrors in crossRegionAvailabilityRequest across rethrowProviderShareError', async () => {
    const actual = await vi.importActual<typeof import('../providerShareApi.js')>('../providerShareApi.js');
    state.responses.set('/session', {
      credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [share],
    });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    state.responses.set(
      '/availability/share-x/catalog',
      Object.assign(new Error('conflict'), { code: 'CONFLICT', statusCode: 409 }),
    );
    state.rethrowOverride = actual.rethrowProviderShareError;
    try {
      await expect(
        crossRegionAvailabilityRequest('share-x', 'catalog', {}, undefined, [{ status: 409 }]),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', statusCode: 409 });
      const req = state.calls.findLast(item => item.path.endsWith('/availability/share-x/catalog'));
      expect(req?.opts.expectedErrors).toEqual([{ status: 409 }]);
    } finally {
      state.rethrowOverride = undefined;
    }
  });

  it('runs beforeWrite before sending crossRegionAvailabilityRequest without rechecking after the reply', async () => {
    state.responses.set('/session', {
      credential: CREDENTIAL,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      shares: [share],
    });
    startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
    await refreshProviderShareCrossRegion('global');
    state.responses.set('/availability/share-x/allocate', { ok: true });
    const callsBefore = state.calls.length;
    let active = false;
    const check = vi.fn(() => {
      if (!active) throw new DOMException('turn ended', 'AbortError');
    });
    await expect(
      crossRegionAvailabilityRequest('share-x', 'allocate', {}, undefined, undefined, check),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(state.calls.length).toBe(callsBefore);

    active = true;
    const postSendCheck = vi.fn(() => {
      if (!active) throw new DOMException('turn ended', 'AbortError');
    });
    state.responses.set('/availability/share-x/allocate', () => {
      active = false;
      return { ok: true };
    });
    await expect(
      crossRegionAvailabilityRequest('share-x', 'allocate', {}, undefined, undefined, postSendCheck),
    ).resolves.toEqual({ ok: true });
  });

});

describe('cross-region list and marker parity with the shared Host core', () => {
  it.each(Object.keys(CROSS_REGION_PARITY_SCENARIOS))('matches the shared golden trace: %s', async (name) => {
    const respond = (read: CrossRegionParityRead, region: 'cn' | 'global') => {
      state.responses.set('/session', 'fail' in read ? crossRegionParityFailure(read.fail) : {
        credential: read.credential ? CREDENTIAL : null,
        expiresAt: read.credential ? new Date(Date.now() + 86_400_000).toISOString() : null,
        shares: read.ok.map(id => crossRegionParityShare(id, region)),
      });
    };
    const markerFile = path.join(dir, 'remote-agent', 'provider-share-regions.json');
    const trace = await runCrossRegionParityScenario(name, {
      async step(step, index) {
        respond(step.read, step.region);
        if (index === 0) {
          startProviderShareCrossRegion({ changed: vi.fn() }, { userDataDir: dir });
          await waitForCrossRegionReceived();
        } else {
          await refreshProviderShareCrossRegion(step.region);
        }
      },
      observe: () => ({
        received: getCrossRegionReceived().map(item => item.shareId),
        loaded: getConfirmedCrossRegionReceivedRegions(),
        membership: getMembershipConfirmedCrossRegionReceivedRegions(),
        unavailable: getUnavailableCrossRegionShareIds(),
        unconfirmed: hasUnconfirmedCrossRegionReceivedList(),
        complete: isCrossRegionReceivedComplete(),
        marker: normalizeCrossRegionParityMarker(fs.existsSync(markerFile) ? fs.readFileSync(markerFile, 'utf8') : null),
      }),
    });
    if (process.env.CINDY_PARITY_PRINT === '1') console.log('CROSS_REGION_PARITY ' + JSON.stringify([name, trace]));
    expect(trace).toEqual(CROSS_REGION_PARITY_GOLDEN[name]);
  });
});
