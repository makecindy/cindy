import {
  ProviderShareScopeChangedError,
  createProviderShareApi,
  type ProviderShareInvitation,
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
import { PROVIDER_SHARE_ACTIONABLE_CODES } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { createProviderShareGuestCore, type ProviderShareGuestCrossRegion } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { createHostServerApi } from '../server-api.js';
import {
  PROVIDER_SHARE_OWNED_PATH as OWNED_PATH,
  PROVIDER_SHARE_RECEIVED_PATH as RECEIVED_PATH,
  createProviderShareListMerge,
  type ProviderShareListAgentNet,
} from './wave4/providerShareListMergeCore.js';

const ALLOWED_REDACTED_CODES = Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES);
const log = createLogger('provider-share:host-received');

type Region = 'cn' | 'global';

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
  agentNet?(check: () => void): ProviderShareListAgentNet | null;
  guestPrefs?: {
    isCredentialConsentSkipped(shareId: string, mode?: 'diagnostic'): boolean;
    retryRemovals(): Promise<void> | void;
  };
  guestEvents?: {
    settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
    catalogChanged?(agentDeviceId: string): void;
    invitationsChanged?(invitations: readonly ProviderShareInvitation[]): void;
  };
  crossRegion?: ProviderShareGuestCrossRegion;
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
  const lists = createProviderShareListMerge({ authorityOwnerKey: deps.authorityOwnerKey, ownerScopeKey: deps.ownerScopeKey,
    endpoint: deps.endpoint, encryptedSharing: deps.encryptedSharing, agentNet: deps.agentNet, log });
  const fresh = new Map<string, { epoch: object; policy: Policy }>();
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
  const sourceConfirmed = (source: string) => {
    const entry = fresh.get(source);
    return entry !== undefined && entry.epoch === lists.epoch() && samePolicy(entry.policy, policy());
  };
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
    const scope = captureScope();
    return lists.aggregate(path === RECEIVED_PATH, () => readList(path, options), scope, sources => {
      const epoch = lists.epoch();
      if (!epoch) return;
      for (const [key, entry] of fresh) if (entry.epoch !== epoch) fresh.delete(key);
      for (const key of sources) fresh.set(key, { epoch, policy: scope.policy });
    });
  } });

  async function readListing<T>(received: boolean, read: () => Promise<T>): Promise<T> {
    const scope = captureScope();
    try { return await read(); }
    catch (error) {
      if (!scope.isCurrent() || error instanceof ProviderShareListUnavailableError || error instanceof ProviderShareScopeChangedError
        || error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED') throw error;
      lists.invalidate(received);
      publishProviderShareAuthorityObservation({ received, shareIds: new Set(), unavailableAll: true, incomplete: true, isCurrent: scope.isCurrent });
      throw new ProviderShareListUnavailableError([], scope.isCurrent);
    }
  }

  return {
    deferredUnauthorized: () => deferredUnauthorized,
    policyEpoch: () => { const current = policy(); return current.generation + current.seen; },
    policyConfirmed: () => [...fresh.keys()].some(sourceConfirmed),
    confirmedShares: () => {
      const owners = lists.sources(true), confirmed = new Map<string, boolean>();
      return (shareId: string) => {
        const source = owners.get(shareId);
        if (source === undefined) return false;
        if (!confirmed.has(source)) confirmed.set(source, sourceConfirmed(source));
        return confirmed.get(source)!;
      };
    },
    ownedListSource: (shareId: string) => lists.sourceRoute(false, shareId),
    listReceived: () => readListing(true, () => listingApi.listReceived()),
    listOwned: () => readListing(false, () => listingApi.listOwned()),
    forgetMember: lists.forgetMember,
    captureMemberCommit: lists.captureMemberCommit,
  };
}

export function createHostProviderShareGuest(deps: HostReceivedSharesDeps, authority = createHostReceivedShareAuthority(deps)) {
  const unconfirmedByPolicy = () => !authority.policyConfirmed();
  const crossConfirmed = (shareId: string) => !!deps.crossRegion
    && deps.crossRegion.confirmedRegions().length > 0
    && !deps.crossRegion.unavailableShareIds().includes(shareId)
    && deps.crossRegion.received().some(share => share.shareId === shareId);
  const visibility = () => {
    if (unconfirmedByPolicy()) return () => true;
    const confirmed = authority.confirmedShares();
    return (shareId: string) => !confirmed(shareId) && !crossConfirmed(shareId);
  };
  const snapshot = (recovery?: ProviderShareFavoriteRecovery) => {
    const current = guest.getReceivedSharesSnapshot(recovery);
    const unconfirmed = unconfirmedByPolicy(), hidden = visibility();
    const held = current.received.filter(share => hidden(share.shareId)).map(share => share.shareId);
    if (!unconfirmed && !held.length) return current;
    const unavailable = new Set([...current.unavailableShareIds ?? [], ...held]);
    return { ...current, ...(unconfirmed ? { confirmedRegions: [] } : {}), ...(unavailable.size ? { unavailableShareIds: [...unavailable] } : {}) };
  };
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
    crossRegion: deps.crossRegion ?? unconfirmedCrossRegion,
    prefs: deps.guestPrefs
      ? { isCredentialConsentSkipped: (shareId, mode) => deps.guestPrefs!.isCredentialConsentSkipped(shareId, mode),
        retryRemovals: () => deps.guestPrefs!.retryRemovals() }
      : { isCredentialConsentSkipped: () => false, retryRemovals: () => {} },
    invalidateMetadata: () => {},
    resetStandbyBackoff: () => {},
    hasGuestRoute: () => false,
  });
  function state(): HostReceivedShareState {
    if (unconfirmedByPolicy()) return 'unavailable';
    const current = snapshot();
    return current.active && current.confirmedRegions.includes(deps.authRealm()) && !current.unavailableShareIds?.length
      ? 'confirmed' : 'unavailable';
  }
  return {
    start: (options?: { userDataDir?: string }) => guest.startProviderShareGuest({
      changed: () => {},
      invitationsChanged: invitations => deps.guestEvents?.invitationsChanged?.(invitations),
      settled: (state, preview) => deps.guestEvents?.settled(state, preview),
      catalogChanged: deviceId => deps.guestEvents?.catalogChanged?.(deviceId),
    }, options),
    stop: guest.stopProviderShareGuest,
    refresh: guest.refreshReceivedShares,
    refreshAfterAccessFailure: guest.refreshAfterProviderShareAccessFailure,
    snapshot,
    list: (options?: { retainUnavailable: true }) => options?.retainUnavailable ? guest.getReceivedShares(options)
      : unconfirmedByPolicy() ? [] : (hidden => guest.getReceivedShares().filter(share => !hidden(share.shareId)))(visibility()),
    accessEpoch: (shareId: string) => guest.providerShareAccessEpoch(shareId) + authority.policyEpoch(),
    confirmedIds: (): ReadonlySet<string> | null => unconfirmedByPolicy() ? null : guest.getConfirmedReceivedShareIds(),
    onChanged: guest.onProviderShareReceivedChanged,
    notifyCatalogChanged: guest.notifyReceivedShareCatalogChanged,
    onCatalogChanged: guest.onReceivedShareCatalogChanged,
    requests: {
      notifies: () => deps.guestEvents !== undefined,
      session: () => guest.requireSession(),
      refresh: (reason: string) => guest.refreshReceivedShares(reason),
      refreshAfterCurrent: (reason: string) => guest.refreshReceivedSharesAfterCurrent(reason),
      find: (shareId: string) => visibility()(shareId) ? null : guest.findReceivedShare(shareId),
      directoryRegion: (share: ProviderShareReceived) => guest.providerShareDirectoryRegion(share),
    },
    reads: {
      changeSequence: () => guest.providerShareReceivedChangeSequence(),
      resolveWhenReady: (agentDeviceId: string, options: { retryDirectory: true }) =>
        guest.resolveRemoteAgentTargetWhenReady(agentDeviceId, options),
    },
    state,
    removed: (shareId: string) => guest.receivedShareRemoved(shareId)
      || (state() === 'confirmed' && !guest.getReceivedShares({ retainUnavailable: true }).some(share => share.shareId === shareId)),
  };
}

export type HostProviderShareGuest = ReturnType<typeof createHostProviderShareGuest>;
