import {
  ProviderShareScopeChangedError,
  createProviderShareApi,
  type ProviderShareLinkPreview,
  type ProviderShareListing,
  type ProviderShareOwned,
  type ProviderShareReceived,
  type ProviderShareRequestState,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { ProviderShareFavoriteRecovery } from '../../../desktop/src/shared/providerShare.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  ProviderShareListUnavailableError,
  onProviderShareAuthorityObservation,
  publishProviderShareAuthorityObservation,
} from '../../../desktop/src/main/device-link/providerShareListContinuity.js';
import { PROVIDER_SHARE_ACTIONABLE_CODES, captureProviderShareMemberCommitFrom, isTransientProviderListFailure, remainingAuthorityGraceMs }
  from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { directoryRetryDeadline, directoryThrottleMembershipOf, recordDirectoryRetryDeadline }
  from '../../../desktop/src/main/device-link/directoryThrottle.js';
import { classifyAgentNetSharingError } from '../../../desktop/src/main/device-link/agentNetSharingDiagnostics.js';
import { createProviderShareGuestCore, type ProviderShareGuestCrossRegion } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { createHostServerApi } from '../server-api.js';

const OWNED_PATH = '/api/device-link/provider-shares';
const RECEIVED_PATH = OWNED_PATH + '/received';
const ALLOWED_REDACTED_CODES = Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES);
const log = createLogger('provider-share:host-received');

type Region = 'cn' | 'global';
type Confirmed = { wall: number; mono: number; expired?: true };
interface Health { revision: number; evidenceRevision?: number; invalidatedRevision?: number; confirmed?: Confirmed; failed?: Confirmed; failures: number }
type Listed = ProviderShareReceived[] | ProviderShareOwned[];
type Settled = { status: 'fulfilled'; value: Listed } | { status: 'rejected'; reason: unknown };

export interface HostReceivedSharesDeps {
  serverApi: ReturnType<typeof createHostServerApi>;
  endpoint(): string;
  authorityOwnerKey(): string;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  ownerPushStamp(): DataOwnerPushStamp;
  shareOwnerKey(): string;
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  authRealm(): Region;
  encryptedSharing(): boolean;
  sharingPolicyGeneration(): number;
  guestPrefs?: {
    isCredentialConsentSkipped(shareId: string, mode?: 'diagnostic'): boolean;
    retryRemovals(): Promise<void> | void;
  };
  guestEvents?: {
    settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
  };
}

export type HostReceivedShareState = 'unavailable' | 'confirmed';

const unconfirmedCrossRegion: ProviderShareGuestCrossRegion = {
  received: () => [],
  isShareListUnavailable: () => false,
  hasUnconfirmedReceivedList: () => true,
  membershipConfirmedRegions: () => [],
  unavailableShareIds: () => [],
  confirmedRegionBudgets: () => ({}),
  confirmedRegions: () => [],
  isReceivedComplete: () => false,
  isReceivedReady: () => false,
  ensureReceivedForFavorites: () => {},
  retryReceivedForShare: () => undefined,
  restoreReceivedForRemoteGroup: async () => {},
  waitForReceived: async () => false,
  start: () => {},
  stop: () => {},
};

export function createHostReceivedShareAuthority(deps: HostReceivedSharesDeps) {
  type Policy = { generation: number; seen: number; encrypted: boolean };
  let authority: { key: string; lists: Map<string, Listed>; health: Map<string, Health>; unqueried: Map<string, number>;
    freshPolicy?: Policy } | null = null;
  const state = () => {
    const key = deps.authorityOwnerKey();
    if (authority?.key !== key) authority = { key, lists: new Map(), health: new Map(), unqueried: new Map() };
    return authority;
  };
  let seenEncrypted = deps.encryptedSharing(), seenChanges = 0;
  const policy = (): Policy => {
    const encrypted = deps.encryptedSharing();
    if (encrypted !== seenEncrypted) { seenEncrypted = encrypted; seenChanges++; }
    return { generation: deps.sharingPolicyGeneration(), seen: seenChanges, encrypted };
  };
  const samePolicy = (a: Policy | undefined, b: Policy) => a !== undefined && a.generation === b.generation && a.seen === b.seen
    && a.encrypted === b.encrypted;
  const captureScope = () => {
    const key = deps.ownerScopeKey(), endpoint = deps.endpoint(), captured = policy();
    return {
      policy: captured,
      isCurrent: () => deps.isAuthenticated() && !deps.isBoundaryPending() && deps.ownerScopeKey() === key
        && deps.endpoint() === endpoint && samePolicy(captured, policy()),
    };
  };
  const ids = (items: readonly { shareId: string }[] | undefined) => new Set((items ?? []).map(item => item.shareId));

  async function aggregate(received: boolean, legacy: () => Promise<unknown>): Promise<unknown> {
    const path = received ? RECEIVED_PATH : OWNED_PATH;
    const requested = { wall: Date.now(), mono: performance.now() };
    const current = state(), scope = captureScope();
    const assertListScope = () => {
      if (authority !== current || !scope.isCurrent() || deps.authorityOwnerKey() !== current.key) throw new Error('AGENT_NET_OWNER_CHANGED');
    };
    const listed = (key: string) => key.startsWith(path + ':');
    const expected = () => new Set([...current.lists].filter(([key, items]) => items.length > 0 && listed(key)).map(([key]) => key));
    const authorityCurrentWhen = (check: () => boolean) => () => { try { assertListScope(); } catch { return false; } return check(); };
    if (deps.encryptedSharing()) {
      const unavailableSources = expected(), refused = new Set<string>();
      for (const key of unavailableSources) for (const id of ids(current.lists.get(key))) refused.add(id);
      const isCurrent = authorityCurrentWhen(() => true);
      publishProviderShareAuthorityObservation({ received, shareIds: refused, unavailableSources, unavailableAll: true, incomplete: true, isCurrent });
      throw new ProviderShareListUnavailableError([...refused], isCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    }
    const key = path + ':legacy:' + deps.endpoint();
    const started = current.health.get(key) ?? { failures: 0, revision: 0 };
    started.revision++;
    current.health.set(key, started);
    const revision = started.revision;
    const complete = (input: Settled): Settled => {
      assertListScope();
      const health = current.health.get(key);
      if (!health) return { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_FORGOTTEN') };
      if (revision < (health.evidenceRevision ?? 0)) return { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED') };
      const previous = current.lists.get(key) ?? [];
      let result = input;
      if (result.status === 'fulfilled') {
        const seen = new Set<string>();
        for (const row of result.value) {
          if (seen.has(row.shareId)) { result = { status: 'rejected', reason: new Error('AGENT_NET_SHARING_ROUTE_CONFLICT') }; break; }
          seen.add(row.shareId);
        }
      }
      const next: Health = { ...health };
      if (result.status === 'fulfilled') {
        next.confirmed = requested; next.failed = undefined; next.failures = 0; next.evidenceRevision = revision;
      } else {
        next.failed ??= requested; next.failures++;
        if (!isTransientProviderListFailure(result.reason)) { next.confirmed = undefined; next.evidenceRevision = revision; }
        log.warn('provider share authority read failed', { source: 'device-link', received,
          failureDurationMs: Math.max(0, Date.now() - next.failed.wall, performance.now() - next.failed.mono),
          retainedSnapshot: remainingAuthorityGraceMs(next.confirmed) > 0, ...classifyAgentNetSharingError(result.reason) });
      }
      current.health.set(key, next);
      if (result.status === 'fulfilled') current.lists.set(key, result.value);
      const remaining = remainingAuthorityGraceMs(next.confirmed);
      const isCurrent = authorityCurrentWhen(() => current.health.get(key) === next);
      publishProviderShareAuthorityObservation({ received, shareIds: remaining ? new Set() : ids(current.lists.get(key)),
        unavailableSources: remaining ? new Set() : new Set([key]), incomplete: result.status === 'rejected' || !remaining, isCurrent,
        ...(received && result.status === 'rejected' && remaining ? { retainedShareIds: ids(previous) } : {}) });
      if (result.status === 'fulfilled') {
        const snapshot = { sourceKey: key, confirmedAt: next.confirmed, previousShareIds: ids(previous) };
        publishProviderShareAuthorityObservation({ received, shareIds: new Set(), incomplete: !remaining, isCurrent,
          ...(received ? { receivedList: { ...snapshot, shares: result.value as ProviderShareReceived[] } }
            : { owned: { ...snapshot, shares: result.value as ProviderShareOwned[] } }) });
      }
      return result;
    };
    let settled: Settled;
    const throttleOwner = directoryThrottleMembershipOf(deps.ownerScopeKey());
    if (directoryRetryDeadline(throttleOwner, key)) settled = complete({ status: 'rejected', reason: { status: 429 } });
    else {
      try {
        assertListScope();
        const value = await legacy();
        const parser = createProviderShareApi({ captureScope: () => ({ isCurrent: () => { assertListScope(); return true; } }),
          request: async () => value });
        settled = complete({ status: 'fulfilled', value: received ? await parser.listReceived() : await parser.listOwned() });
      } catch (reason) {
        const failure = reason as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
        const status = failure?.statusCode ?? failure?.status;
        if (status !== 401 && status !== 403 && (status === 429 || failure?.code === 'RATE_LIMITED')) {
          assertListScope();
          const retryAt = failure?.retryAt;
          recordDirectoryRetryDeadline(throttleOwner, key, typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000);
        }
        settled = complete({ status: 'rejected', reason });
      }
    }
    assertListScope();
    const health = current.health.get(key);
    if (health && revision < (health.evidenceRevision ?? 0)) settled = { status: 'rejected', reason: new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED') };
    const active = health !== undefined;
    let retryAfterMs = 60_000;
    let usable = false, failed = false, budget = 0;
    if (health) {
      const requestedBudget = remainingAuthorityGraceMs(health.confirmed, requested);
      usable = Math.min(remainingAuthorityGraceMs(health.confirmed), requestedBudget) > 0;
      const unconfirmedCommit = (health.invalidatedRevision ?? 0) > (health.evidenceRevision ?? 0);
      if (health.failed || unconfirmedCommit) {
        failed = true;
        if (!health.failed && unconfirmedCommit) retryAfterMs = Math.min(retryAfterMs, 5_000);
        if (health.failed) retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, Math.max(0, health.failures - 1)));
      }
      budget = usable ? requestedBudget : 0;
    }
    const expectedSources = expected();
    const authorityCurrent = (sourceKey?: string) => {
      try { assertListScope(); } catch { return false; }
      if (sourceKey !== undefined) return sourceKey === key && current.health.get(key) === health;
      const now = expected();
      return now.size === expectedSources.size && [...now].every(item => expectedSources.has(item)) && current.health.get(key) === health;
    };
    const unavailableSources = new Set(active && !usable ? [key] : []);
    if (active) current.unqueried.delete(key);
    for (const stale of [...current.unqueried.keys()]) if (listed(stale) && !expectedSources.has(stale)) current.unqueried.delete(stale);
    for (const other of expectedSources) if (!active || other !== key) {
      unavailableSources.add(other);
      const failures = (current.unqueried.get(other) ?? 0) + 1;
      current.unqueried.set(other, failures);
      retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, failures - 1));
    }
    const authorityIncomplete = failed || unavailableSources.size > 0;
    const refused = active && !usable ? ids(current.lists.get(key)) : new Set<string>();
    const publishUnavailable = (shareIds: ReadonlySet<string>) => publishProviderShareAuthorityObservation({ received, shareIds,
      incomplete: authorityIncomplete, unavailableSources, isCurrent: authorityCurrent });
    publishUnavailable(refused);
    if ((!active || settled.status === 'rejected') && !(active && current.lists.has(key))) {
      throw new ProviderShareListUnavailableError([...refused], authorityCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    }
    const items = active ? current.lists.get(key) ?? [] : [];
    const itemIds = ids(items);
    if (items.length > 10_000) {
      publishUnavailable(itemIds);
      throw new ProviderShareListUnavailableError([...itemIds], authorityCurrent);
    }
    assertListScope();
    if (received && settled.status === 'fulfilled') current.freshPolicy = scope.policy;
    return { shares: items, unavailableShareIds: usable ? [] : items.map(item => item.shareId),
      shareBudgets: items.map(item => ({ shareId: item.shareId, remainingMs: budget })),
      authorityCurrent,
      authoritySource: (shareId: string) => itemIds.has(shareId) ? key : undefined,
      authorityConfirmed: (sourceKey: string) => sourceKey === key && usable && !failed,
      ...(authorityIncomplete ? { authorityIncomplete: true, retainedShareIds: failed ? items.map(item => item.shareId) : [], retryAfterMs } : {}) };
  }

  let deferredUnauthorized: string | null = null;
  const readList = async (path: string, options: { method?: string; body?: unknown; isCurrent(): boolean }) => {
    const identity = deps.ownerScopeKey();
    if (!deps.isProfileHeld() && deferredUnauthorized !== null) deferredUnauthorized = null;
    const assertCurrent = () => { if (!options.isCurrent()) throw new ProviderShareScopeChangedError(); };
    try {
      return await deps.serverApi<unknown>(path, {
        method: options.method, body: options.body,
        baseUrl: () => { assertCurrent(); return deps.endpoint(); },
        beforeDispatch: assertCurrent,
        authAdmission: () => !deps.isProfileHeld() && deps.ownerScopeKey() === identity && options.isCurrent(),
        timeoutMs: 1500, transientGatewayRetries: 1, cache: 'no-store', logLabel: '/api/device-link/provider-shares',
        redactErrorDetails: true, allowedRedactedErrorCodes: ALLOWED_REDACTED_CODES,
      });
    } catch (error) {
      const failure = error as { status?: number; statusCode?: number } | null | undefined;
      if ((failure?.statusCode ?? failure?.status) === 401 && deps.isProfileHeld() && deps.ownerScopeKey() === identity) {
        deferredUnauthorized = identity;
      }
      throw error;
    }
  };
  const listingApi = createProviderShareApi({ captureScope, request: async (path, options) => {
    if (path !== RECEIVED_PATH && path !== OWNED_PATH || (options.method ?? 'GET') !== 'GET') throw new Error('PROVIDER_SHARE_HOST_READ_ONLY');
    return aggregate(path === RECEIVED_PATH, () => readList(path, options));
  } });

  function invalidate(path: string): void {
    const current = authority;
    if (!current || current.key !== deps.authorityOwnerKey()) return;
    const now = { wall: Date.now(), mono: performance.now() };
    for (const [key, health] of current.health) if (key.startsWith(path + ':')) {
      const revision = health.revision + 1;
      current.health.set(key, { ...health, confirmed: undefined, failed: health.failed ?? now,
        failures: health.failures + 1, revision, evidenceRevision: revision, invalidatedRevision: revision });
    }
  }

  async function readListing<T>(received: boolean, read: () => Promise<T>): Promise<T> {
    const scope = captureScope();
    try { return await read(); }
    catch (error) {
      if (!scope.isCurrent() || error instanceof ProviderShareListUnavailableError || error instanceof ProviderShareScopeChangedError
        || error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED') throw error;
      invalidate(received ? RECEIVED_PATH : OWNED_PATH);
      publishProviderShareAuthorityObservation({ received, shareIds: new Set(), unavailableAll: true, incomplete: true, isCurrent: scope.isCurrent });
      throw new ProviderShareListUnavailableError([], scope.isCurrent);
    }
  }

  return {
    deferredUnauthorized: () => deferredUnauthorized,
    policyEpoch: () => { const current = policy(); return current.generation + current.seen; },
    policyConfirmed: () => authority !== null && authority.key === deps.authorityOwnerKey() && samePolicy(authority.freshPolicy, policy()),
    listReceived: () => readListing(true, () => listingApi.listReceived()),
    listOwned: () => readListing(false, () => listingApi.listOwned()),
    captureMemberCommit(memberId: string) {
      const current = authority;
      return captureProviderShareMemberCommitFrom(current && current.key === deps.authorityOwnerKey() ? {
        key: OWNED_PATH + ':legacy:' + deps.endpoint(),
        state: { lists: current.lists, providerListHealth: current.health },
        current: () => authority === current && current.key === deps.authorityOwnerKey(),
      } : undefined, memberId);
    },
  };
}

export function createHostProviderShareGuest(deps: HostReceivedSharesDeps, authority = createHostReceivedShareAuthority(deps)) {
  const unconfirmedByPolicy = () => !authority.policyConfirmed();
  const guest = createProviderShareGuestCore({
    isAuthenticated: deps.isAuthenticated,
    authRealm: deps.authRealm,
    isBoundaryPending: deps.isBoundaryPending,
    ownerScopeKey: deps.ownerScopeKey,
    ownerLifetime: deps.ownerLifetime,
    ownerPushStamp: deps.ownerPushStamp,
    shareOwnerKey: deps.shareOwnerKey,
    hiddenByEncryptedOnly: () => false,
    listReceived: authority.listReceived,
    onAuthorityObservation: onProviderShareAuthorityObservation,
    crossRegion: unconfirmedCrossRegion,
    prefs: deps.guestPrefs
      ? { isCredentialConsentSkipped: (shareId, mode) => deps.guestPrefs!.isCredentialConsentSkipped(shareId, mode),
        retryRemovals: () => deps.guestPrefs!.retryRemovals() }
      : { isCredentialConsentSkipped: () => false, retryRemovals: () => {} },
    invalidateMetadata: () => {},
    resetStandbyBackoff: () => {},
    hasGuestRoute: () => false,
  });
  return {
    start: () => guest.startProviderShareGuest({ changed: () => {}, settled: (state, preview) => deps.guestEvents?.settled(state, preview) }),
    stop: guest.stopProviderShareGuest,
    refresh: guest.refreshReceivedShares,
    refreshAfterAccessFailure: guest.refreshAfterProviderShareAccessFailure,
    snapshot(recovery?: ProviderShareFavoriteRecovery) {
      const snapshot = guest.getReceivedSharesSnapshot(recovery);
      if (!unconfirmedByPolicy()) return snapshot;
      const unavailable = new Set([...snapshot.unavailableShareIds ?? [], ...snapshot.received.map(share => share.shareId)]);
      return { ...snapshot, confirmedRegions: [], ...(unavailable.size ? { unavailableShareIds: [...unavailable] } : {}) };
    },
    list: (options?: { retainUnavailable: true }) => !options?.retainUnavailable && unconfirmedByPolicy() ? [] : guest.getReceivedShares(options),
    accessEpoch: (shareId: string) => guest.providerShareAccessEpoch(shareId) + authority.policyEpoch(),
    onChanged: guest.onProviderShareReceivedChanged,
    requests: {
      notifies: () => deps.guestEvents !== undefined,
      session: () => guest.requireSession(),
      refresh: (reason: string) => guest.refreshReceivedShares(reason),
      refreshAfterCurrent: (reason: string) => guest.refreshReceivedSharesAfterCurrent(reason),
      find: (shareId: string) => unconfirmedByPolicy() ? null : guest.findReceivedShare(shareId),
      directoryRegion: (share: ProviderShareReceived) => guest.providerShareDirectoryRegion(share),
    },
    reads: {
      changeSequence: () => guest.providerShareReceivedChangeSequence(),
      resolveWhenReady: (agentDeviceId: string, options: { retryDirectory: true }) =>
        guest.resolveRemoteAgentTargetWhenReady(agentDeviceId, options),
    },
    state(): HostReceivedShareState {
      if (unconfirmedByPolicy()) return 'unavailable';
      const snapshot = guest.getReceivedSharesSnapshot();
      return snapshot.active && snapshot.confirmedRegions.includes(deps.authRealm()) && !snapshot.unavailableShareIds?.length
        ? 'confirmed' : 'unavailable';
    },
  };
}

export type HostProviderShareGuest = ReturnType<typeof createHostProviderShareGuest>;
