import { prepareShareAvailability } from './providerShareAvailability.js';
import {
  parseProviderSharePeer,
  type ProviderShareOwned,
  type ProviderShareRequestItem,
} from '@cindy/device-link';

import { activeOwnerScopeKey, getDataOwnerLifetime, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getAuthState, getDeviceId } from '../authManager.js';
import { createLogger } from '../logger.js';
import { isPluginEngineOfferedToGuests } from '../maker-host/pluginEngineRemoteUse.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { providerShareApi, providerShareOwnerKey } from './providerShareApi.js';
import type { ProviderShareMemberCommit } from './agentNetSharing.js';
import {
  delegatedProviderShareGuestAccess,
  delegatedProviderShareGuestDenial,
  locallyProvenProviderShareDelegation,
  type DelegatedProviderShareGuestDenial,
} from './providerShareDelegatedAccess.js';
import {
  PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS,
  readProviderShareApprovalWindows,
  updateProviderShareApprovalWindows,
} from './providerShareApprovalWindows.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { ProviderShareListContinuity, ProviderShareListUnavailableError, onProviderShareAuthorityObservation } from './providerShareListContinuity.js';

export { PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS } from './providerShareApprovalWindows.js';

const log = createLogger('provider-share:host');

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 60_000;
const GRACE_REFRESH_HEADROOM_MS = 15_000;
const GRACE_REFRESH_MIN_DELAY_MS = FAST_POLL_MS;
const HOT_AFTER_LINK_MS = 6 * 60_000;
const ON_DEMAND_MIN_INTERVAL_MS = 5_000;
export interface ProviderShareGuestAccess {
  shareId: string;
  memberId: string;
  providerId: string;
}

export interface ProviderShareHostEvents {
  prepareSnapshot?(shares: readonly ProviderShareOwned[]): Promise<void>;
  memberReady?(member: ProviderShareMemberRef & { joinedAt: string }): boolean;
  changed(shares: readonly ProviderShareOwned[]): void;
  requested(request: ProviderShareRequestItem, share: ProviderShareOwned, quiet: boolean): void;
  watchedRequested(item: ProviderShareWatchedRequest): void;
  revoked(member: ProviderShareMemberRef, purge: boolean): void;
  reconcile(owned: ReadonlyMap<string, ReadonlySet<string>>): void;
}

export interface ProviderShareMemberRef {
  shareId: string;
  memberId: string;
}

export interface ProviderShareWatchedRequest {
  request: ProviderShareRequestItem;
  share: { shareId: string; providerId: string; providerLabel: string };
  hostDeviceId: string;
}

export type ProviderShareWatchedSnapshot = Pick<ProviderShareOwned, 'shareId' | 'providerId' | 'providerLabel' | 'requests'>;

interface RemoteLinkWatch {
  hostDeviceId: string;
  providerId: string;
  linkId?: string;
  until: number;
  readShares(): Promise<readonly ProviderShareWatchedSnapshot[]>;
}

interface Runtime {
  ownerLifetime: number;
  events: ProviderShareHostEvents;
  scope: string | null;
  shares: ProviderShareOwned[];
  unavailable: ReadonlySet<string>;
  continuity: ProviderShareListContinuity;
  stopAuthority?: () => void;
  retryAfterMs?: number;
  fetchedAt: number;
  complete: boolean;
  hotUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
  timerDueAt: number | null;
  refreshing: Promise<void> | null;
  remoteRefreshing: Map<string, Promise<void>>;
  lastOnDemandAt: number;
  knownRequests: Set<string>;
  reconciled: boolean;
  stopped: boolean;
  blockedMembers: Set<string>;
  authorityRevokedMembers: Set<string>;
  shareAuthorities: Map<string, string>;
  blockingRevision: number;
  quietUntil: Map<string, number>;
  quietLinks: Map<string, number>;
  quietRequests: Set<string>;
  watches: RemoteLinkWatch[];
  watched: Map<string, ProviderShareWatchedRequest>;
  watchedSeen: Set<string>;
}

interface RetainedRemoteLinkState {
  watches: RemoteLinkWatch[];
  watched: Map<string, ProviderShareWatchedRequest>;
  watchedSeen: Set<string>;
}

let runtime: Runtime | null = null;
let accessRevision = 0;
export function providerShareAccessRevision(): number { return accessRevision; }
const snapshotListeners = new Set<() => void>();
const accessListeners = new Set<() => void>();
const refreshListeners = new Set<() => void>();

function accessFacts(shares: readonly ProviderShareOwned[]): string {
  return JSON.stringify(shares.map(share => [share.shareId, share.providerId, share.hostDeviceId,
    share.members.map(member => [member.memberId, member.status, member.joinedAt]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

const retainedQuietUntilByScope = new Map<string, Map<string, number>>();
const retainedQuietLinksByScope = new Map<string, Map<string, number>>();
const retainedRemoteLinkStateByScope = new Map<string, RetainedRemoteLinkState>();

function activeQuietUntil(source: ReadonlyMap<string, number>): Map<string, number> {
  const now = Date.now();
  return new Map([...source].filter(([, until]) => until > now));
}

function retainQuietUntil(rt: Runtime): void {
  if (rt.scope === null) return;
  const active = activeQuietUntil(rt.quietUntil);
  if (active.size > 0) retainedQuietUntilByScope.set(rt.scope, active);
  else retainedQuietUntilByScope.delete(rt.scope);
  const activeLinks = activeQuietUntil(rt.quietLinks);
  if (activeLinks.size > 0) retainedQuietLinksByScope.set(rt.scope, activeLinks);
  else retainedQuietLinksByScope.delete(rt.scope);
}

function restoreQuietUntil(scope: string | null): Map<string, number> {
  if (scope === null) return new Map();
  const retained = retainedQuietUntilByScope.get(scope);
  retainedQuietUntilByScope.delete(scope);
  return retained ? activeQuietUntil(retained) : new Map();
}

function restoreQuietLinks(scope: string | null): Map<string, number> {
  if (scope === null) return new Map();
  const retained = retainedQuietLinksByScope.get(scope);
  retainedQuietLinksByScope.delete(scope);
  return retained ? activeQuietUntil(retained) : new Map();
}

function activeRemoteLinkWatches(source: readonly RemoteLinkWatch[]): RemoteLinkWatch[] {
  const now = Date.now();
  return source.filter((watch) => watch.until > now);
}

function retainRemoteLinkState(rt: Runtime): void {
  if (rt.scope === null) return;
  const watches = activeRemoteLinkWatches(rt.watches);
  const watched = new Map(rt.watched);
  const watchedSeen = new Set(rt.watchedSeen);
  if (watches.length > 0) {
    retainedRemoteLinkStateByScope.set(rt.scope, { watches, watched, watchedSeen });
  } else {
    retainedRemoteLinkStateByScope.delete(rt.scope);
  }
}

function restoreRemoteLinkState(scope: string | null): RetainedRemoteLinkState {
  if (scope === null) return { watches: [], watched: new Map(), watchedSeen: new Set() };
  const retained = retainedRemoteLinkStateByScope.get(scope);
  retainedRemoteLinkStateByScope.delete(scope);
  if (!retained) return { watches: [], watched: new Map(), watchedSeen: new Set() };
  return {
    watches: activeRemoteLinkWatches(retained.watches),
    watched: new Map(retained.watched),
    watchedSeen: new Set(retained.watchedSeen),
  };
}

function current(rt: Runtime): boolean {
  return runtime === rt && !rt.stopped && getAuthState().isAuthenticated && !isAppSessionBoundaryPending()
    && providerShareOwnerKey() === rt.scope && getDataOwnerLifetime() === rt.ownerLifetime;
}

export function providerShareMemberMatcher(member: ProviderShareMemberRef): (controller: string) => boolean {
  return (controller) => {
    const peer = parseProviderSharePeer(controller);
    return !!peer && peer.role === 'guest' && peer.shareId === member.shareId && peer.memberId === member.memberId;
  };
}

function schedule(rt: Runtime, reset = false): void {
  if (runtime !== rt || rt.stopped) {
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = null;
    rt.timerDueAt = null;
    return;
  }
  const pending = rt.shares.some((share) => share.requests.length > 0) || rt.watched.size > 0;
  const hot = Date.now() < rt.hotUntil || pending || rt.watches.some((watch) => watch.until > Date.now());
  if (!hot && rt.shares.length === 0 && rt.fetchedAt > 0 && !rt.retryAfterMs) {
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = null;
    rt.timerDueAt = null;
    return;
  }
  const baseDelay = rt.retryAfterMs ?? (hot ? FAST_POLL_MS : SLOW_POLL_MS);
  const nextExpiryMs = rt.continuity.nextExpiryMs(rt.unavailable);
  const delay = nextExpiryMs !== undefined
    ? Math.min(baseDelay, Math.max(GRACE_REFRESH_MIN_DELAY_MS, Math.floor(nextExpiryMs - GRACE_REFRESH_HEADROOM_MS)))
    : baseDelay;
  const dueAt = performance.now() + delay;
  if (!reset && rt.timer && rt.timerDueAt !== null && rt.timerDueAt <= dueAt) return;
  if (rt.timer) clearTimeout(rt.timer);
  rt.timerDueAt = dueAt;
  rt.timer = setTimeout(() => {
    rt.timer = null;
    rt.timerDueAt = null;
    void refreshProviderShareHost('poll');
  }, delay);
  (rt.timer as { unref?: () => void }).unref?.();
}

function applySnapshot(rt: Runtime, next: ProviderShareOwned[], prepared = false, completenessChanged = false): void {
  const previous = rt.shares;
  const changed = rt.fetchedAt === 0 || JSON.stringify(previous) !== JSON.stringify(next);
  const accessChanged = rt.fetchedAt === 0 || accessFacts(previous) !== accessFacts(next);
  if (changed) accessRevision++;
  rt.shares = next;
  rt.fetchedAt = Date.now();
  for (const share of previous) {
    for (const member of share.members) {
      const after = next.find((item) => item.shareId === share.shareId)?.members.find((item) => item.memberId === member.memberId);
      if (!after || after.joinedAt !== member.joinedAt) {
        if (!prepared) rt.events.revoked({ shareId: share.shareId, memberId: member.memberId }, true);
      }
      else if (member.status === 'active' && after.status !== 'active'
        && !rt.authorityRevokedMembers.has(JSON.stringify([share.shareId, member.memberId]))) {
        rt.events.revoked({ shareId: share.shareId, memberId: member.memberId }, false);
      }
    }
  }
  const now = Date.now();
  const pendingIds = new Set<string>();
  for (const share of next) {
    for (const request of share.requests) {
      pendingIds.add(request.requestId);
      if (rt.knownRequests.has(request.requestId)) continue;
      rt.knownRequests.add(request.requestId);
      const quiet = request.linkId
        ? (rt.quietLinks.get(`${share.providerId}:${request.linkId}`) ?? 0) > now
        : (rt.quietUntil.get(share.providerId) ?? 0) > now;
      if (quiet) rt.quietRequests.add(request.requestId);
      rt.events.requested(request, share, quiet);
    }
  }
  for (const requestId of rt.quietRequests) {
    if (!pendingIds.has(requestId)) rt.quietRequests.delete(requestId);
  }
  for (const [providerId, until] of rt.quietUntil) {
    if (until <= now) rt.quietUntil.delete(providerId);
  }
  for (const [key, until] of rt.quietLinks) {
    if (until <= now) rt.quietLinks.delete(key);
  }
  rt.events.changed(next);
  for (const listener of [...(changed || completenessChanged ? snapshotListeners : []),
    ...(accessChanged ? accessListeners : []), ...refreshListeners]) {
    try {
      listener();
    } catch (error) {
      log.warn('provider share snapshot listener failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

export function onProviderShareHostChanged(listener: () => void,
  options: { accessOnly?: boolean; refreshed?: boolean } = {}): () => void {
  const listeners = options.refreshed ? refreshListeners : options.accessOnly ? accessListeners : snapshotListeners;
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getProviderShareHostLoadedSnapshot(): readonly ProviderShareOwned[] | null {
  const rt = runtime;
  if (!rt || rt.fetchedAt === 0 || !current(rt)) return null;
  return rt.shares;
}

export function getProviderShareHostCompleteSnapshot(): readonly ProviderShareOwned[] | null {
  const rt = runtime;
  return rt && rt.complete && rt.unavailable.size === 0 && rt.continuity.unavailable().size === 0
    ? getProviderShareHostLoadedSnapshot() : null;
}

function applyWatched(rt: Runtime, hostDeviceId: string, shares: readonly ProviderShareWatchedSnapshot[]): void {
  const now = Date.now();
  const present = new Set<string>();
  for (const share of shares) {
    for (const request of share.requests) present.add(request.requestId);
  }
  for (const [requestId, item] of rt.watched) {
    if (item.hostDeviceId === hostDeviceId && !present.has(requestId)) rt.watched.delete(requestId);
  }
  for (const share of shares) {
    const watches = rt.watches.filter((watch) => watch.hostDeviceId === hostDeviceId && watch.providerId === share.providerId && watch.until > now);
    if (watches.length === 0) continue;
    for (const request of share.requests) {
      if (!watches.some((watch) => watch.linkId === request.linkId)) continue;
      if (rt.watchedSeen.has(request.requestId)) continue;
      rt.watchedSeen.add(request.requestId);
      const item: ProviderShareWatchedRequest = {
        request,
        share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
        hostDeviceId,
      };
      rt.watched.set(request.requestId, item);
      rt.events.watchedRequested(item);
    }
  }
}

export function startProviderShareHost(events: ProviderShareHostEvents, options: {
  readWatchedShares?: (hostDeviceId: string) => Promise<readonly ProviderShareWatchedSnapshot[]>;
} = {}): void {
  stopProviderShareHost();
  const scope = providerShareOwnerKey();
  const remoteLinkState = restoreRemoteLinkState(scope);
  const saved = scope === null ? null : readProviderShareApprovalWindows();
  const retainedQuiet = restoreQuietUntil(scope);
  const retainedQuietLinks = restoreQuietLinks(scope);
  if (saved) {
    remoteLinkState.watches = saved.watches.flatMap((watch) => {
      const retained = remoteLinkState.watches.find((item) => item.hostDeviceId === watch.hostDeviceId
        && item.providerId === watch.providerId && item.linkId === watch.linkId);
      const readShares = options.readWatchedShares
        ? () => options.readWatchedShares!(watch.hostDeviceId)
        : retained?.readShares;
      return readShares ? [{ ...watch, readShares }] : [];
    });
  }
  const rt: Runtime = {
    ownerLifetime: getDataOwnerLifetime(),
    events,
    scope,
    shares: [],
    unavailable: new Set(),
    continuity: new ProviderShareListContinuity(() => {
      if (current(rt)) {
        const expired = rt.continuity.unavailable();
        if (![...expired].some(id => !rt.unavailable.has(id))) return;
        log.warn('provider share authority grace expired', {
          retainedSnapshot: false,
          pollAgeMs: rt.fetchedAt > 0 ? Math.max(0, Date.now() - rt.fetchedAt) : null,
          refreshing: Boolean(rt.refreshing),
          hot: Date.now() < rt.hotUntil,
          retryAfterMs: rt.retryAfterMs ?? null,
        });
        withdrawUnavailable(rt, new Set([...rt.unavailable, ...expired]));
      }
    }),
    fetchedAt: 0,
    complete: false,
    hotUntil: 0,
    timer: null,
    timerDueAt: null,
    refreshing: null,
    remoteRefreshing: new Map(),
    lastOnDemandAt: 0,
    knownRequests: new Set(),
    reconciled: false,
    stopped: false,
    blockedMembers: new Set(),
    authorityRevokedMembers: new Set(),
    shareAuthorities: new Map(),
    blockingRevision: 0,
    quietUntil: saved ? new Map(Object.entries(saved.quietUntil)) : retainedQuiet,
    quietLinks: saved
      ? new Map((saved.quietLinks ?? []).map((item) => [`${item.providerId}:${item.linkId}`, item.until]))
      : retainedQuietLinks,
    quietRequests: new Set(),
    watches: remoteLinkState.watches,
    watched: remoteLinkState.watched,
    watchedSeen: remoteLinkState.watchedSeen,
  };
  runtime = rt;
  rt.stopAuthority = onProviderShareAuthorityObservation(event => {
    if (!event.received && current(rt) && event.isCurrent()) {
      const wasComplete = rt.complete;
      const unavailable = new Set([...event.shareIds, ...(event.unavailableAll ? rt.shares.map(share => share.shareId) : []), ...[...rt.shareAuthorities]
        .filter(([, source]) => event.unavailableSources?.has(source)).map(([id]) => id)]);
      if (event.incomplete || unavailable.size) {
        rt.complete = false;
        withdrawUnavailable(rt, new Set([...rt.unavailable, ...unavailable]));
      }
      let reduced = false;
      if (event.owned) {
        const next = new Map(event.owned.shares.map(share => [share.shareId, share]));
        for (const share of rt.shares) if (event.owned.previousShareIds.has(share.shareId)
          || next.has(share.shareId) || rt.shareAuthorities.get(share.shareId) === event.owned.sourceKey) {
          const source = rt.shareAuthorities.get(share.shareId);
          if (source && source !== event.owned.sourceKey && next.has(share.shareId)) {
            rt.complete = false;
            withdrawUnavailable(rt, new Set([...rt.unavailable, share.shareId]));
            continue;
          }
          const after = next.get(share.shareId), members = new Map(after?.members.map(member => [member.memberId, member]));
          for (const member of share.members) if (member.status === 'active') {
            const saved = members.get(member.memberId), key = JSON.stringify([share.shareId, member.memberId]);
            if (after?.providerId === share.providerId && after.hostDeviceId === share.hostDeviceId
              && saved?.status === 'active' && saved.joinedAt === member.joinedAt) continue;
            rt.blockedMembers.add(key);
            if (rt.authorityRevokedMembers.has(key)) continue;
            rt.authorityRevokedMembers.add(key);
            reduced = true;
            rt.events.revoked({ shareId: share.shareId, memberId: member.memberId }, false);
          }
        }
        if (event.owned.confirmedAt) {
          const renewed = rt.shares.filter(share => {
            const after = next.get(share.shareId);
            return rt.shareAuthorities.get(share.shareId) === event.owned!.sourceKey
              && after?.providerId === share.providerId && after.hostDeviceId === share.hostDeviceId;
          }).map(share => share.shareId);
          rt.continuity.confirm(renewed, event.owned.confirmedAt);
          const recovered = new Set(renewed.filter(id => !rt.continuity.isUnavailable(id)));
          withdrawUnavailable(rt, new Set([...rt.unavailable].filter(id => !recovered.has(id))));
          schedule(rt);
        }
      }
      if (reduced) { rt.complete = false; rt.blockingRevision++; accessRevision++; notifyAccessChange(); }
      if (wasComplete && !rt.complete && !unavailable.size && !reduced) for (const listener of snapshotListeners) {
        try { listener(); } catch { log.warn('provider share completeness listener failed'); }
      }
    }
  });
  void refreshProviderShareHost('start');
}

export function stopProviderShareHost(): void {
  accessRevision++;
  const rt = runtime;
  if (!rt) return;
  rt.stopped = true;
  if (rt.timer) clearTimeout(rt.timer);
  rt.timer = null;
  rt.timerDueAt = null;
  rt.continuity.stop();
  rt.stopAuthority?.();
  retainQuietUntil(rt);
  retainRemoteLinkState(rt);
  runtime = null;
}

export function refreshProviderShareHost(reason: string): Promise<void> {
  const rt = runtime;
  if (!rt) return Promise.resolve();
  if (getDataOwnerLifetime() !== rt.ownerLifetime) {
    rt.complete = false;
    withdrawUnavailable(rt, new Set(rt.shares.map(share => share.shareId)));
    return Promise.resolve();
  }
  const readLocal = async () => {
    while (current(rt)) {
      let before = rt.shares;
      const requestedBlockingRevision = rt.blockingRevision;
      const requestedGeneration = activeOwnerScopeKey();
      let observedBlockingRevision = requestedBlockingRevision;
      const requestedWall = Date.now(), requestedMono = performance.now();
      try {
        const shares = await providerShareApi.listOwned();
        if (!current(rt)) return;
        if (activeOwnerScopeKey() !== requestedGeneration) continue;
        if (rt.shares !== before || shares.authorityCurrent?.() === false
          || rt.blockingRevision !== requestedBlockingRevision && !shares.authorityCurrent) continue;
        rt.continuity.update(shares, requestedWall, requestedMono);
        rt.retryAfterMs = shares.retryAfterMs;
        const unavailable = new Set([...(shares.unavailableShareIds ?? []), ...rt.continuity.unavailable()]);
        const self = getDeviceId();
        const retained = new Set(shares.retainedShareIds);
        const next = shares.filter((share) => !self || share.hostDeviceId === self).map(share => {
          const source = shares.authoritySource?.(share.shareId), previousSource = rt.shareAuthorities.get(share.shareId);
          if (source && previousSource && source !== previousSource) {
            unavailable.add(share.shareId);
            return before.find(old => old.shareId === share.shareId) ?? share;
          }
          if (source) rt.shareAuthorities.set(share.shareId, source);
          return retained.has(share.shareId) ? before.find(old => old.shareId === share.shareId) ?? share : share;
        });
        if (shares.authorityIncomplete || shares.authorityConfirmed) {
          const present = new Set(next.map(share => share.shareId));
          for (const share of before) if (!present.has(share.shareId)) {
            const source = rt.shareAuthorities.get(share.shareId);
            const confirmed = source ? shares.authorityConfirmed?.(source) : undefined;
            if (confirmed === true || confirmed === undefined && !shares.authorityIncomplete) continue;
            next.push(share);
            unavailable.add(share.shareId);
          }
        }
        for (const share of before) for (const member of share.members) {
          const afterShare = next.find((item) => item.shareId === share.shareId);
          const after = afterShare?.members.find((item) => item.memberId === member.memberId);
          if (afterShare?.providerId !== share.providerId || !after || after.status !== 'active' || after.joinedAt !== member.joinedAt) {
            rt.blockedMembers.add(JSON.stringify([share.shareId, member.memberId]));
          }
        }
        withdrawUnavailable(rt, unavailable);
        const preparedBlockingRevision = rt.blockingRevision;
        observedBlockingRevision = preparedBlockingRevision;
        await rt.events.prepareSnapshot?.(next);
        if (!current(rt)) return;
        if (activeOwnerScopeKey() !== requestedGeneration) continue;
        if (rt.shares !== before || rt.blockingRevision !== preparedBlockingRevision || shares.authorityCurrent?.() === false) continue;
        for (const id of rt.continuity.unavailable()) unavailable.add(id);
        withdrawUnavailable(rt, unavailable);
        const complete = !shares.authorityIncomplete && unavailable.size === 0;
        const completenessChanged = rt.complete !== complete;
        rt.complete = complete;
        before = next;
        applySnapshot(rt, next, !!rt.events.prepareSnapshot, completenessChanged);
        if (complete) { rt.blockedMembers.clear(); rt.authorityRevokedMembers.clear(); }
        else {
          const fresh = new Set(next.filter(share => !retained.has(share.shareId) && !unavailable.has(share.shareId)
            && shares.shareBudgets?.some(item => item.shareId === share.shareId && item.remainingMs > 0)).map(share => share.shareId));
          for (const key of rt.blockedMembers) {
            const [shareId] = JSON.parse(key) as [string, string];
            if (fresh.has(shareId)) rt.blockedMembers.delete(key);
          }
          for (const key of rt.authorityRevokedMembers) {
            const [shareId] = JSON.parse(key) as [string, string];
            if (fresh.has(shareId)) rt.authorityRevokedMembers.delete(key);
          }
        }
        if (complete) {
          const present = new Set(next.map(share => share.shareId));
          for (const id of rt.shareAuthorities.keys()) if (!present.has(id)) rt.shareAuthorities.delete(id);
        }
        if (!rt.reconciled && complete) {
          rt.reconciled = true;
          rt.events.reconcile(new Map(rt.shares.map((share) => [share.shareId, new Set(share.members.map((member) => member.memberId))])));
        }
      } catch (error) {
        if (activeOwnerScopeKey() !== requestedGeneration) continue;
        const ownEvidence = error instanceof ProviderShareListUnavailableError && error.authorityCurrent?.() === true;
        if (current(rt) && (rt.shares !== before || rt.blockingRevision !== observedBlockingRevision && !ownEvidence)) continue;
        if (current(rt)) {
          rt.complete = false;
          if (error instanceof ProviderShareListUnavailableError) {
            withdrawUnavailable(rt, new Set([...rt.unavailable, ...error.unavailableShareIds]));
          }
          rt.retryAfterMs = Math.min(60_000, (rt.retryAfterMs ?? 2_500) * 2);
          log.warn('provider share snapshot refresh failed', { reason, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return;
    }
  };
  const local = rt.refreshing ?? readLocal().finally(() => {
    rt.refreshing = null;
    schedule(rt, true);
  });
  rt.refreshing = local;
  schedule(rt);
  const pendingHosts = new Set([...rt.watched.values()].map((item) => item.hostDeviceId));
  rt.watches = rt.watches.filter((watch) => watch.until > Date.now() || pendingHosts.has(watch.hostDeviceId));
  const readers = new Map(rt.watches.map((watch) => [watch.hostDeviceId, watch.readShares]));
  const remote = [...readers].flatMap(([hostDeviceId, readShares]) => {
    if (rt.remoteRefreshing.has(hostDeviceId)) return [];
    const read = (async () => {
      try {
        if (!current(rt)) return;
        const shares = await readShares();
        if (current(rt)) applyWatched(rt, hostDeviceId, shares);
      } catch {
        if (current(rt)) log.warn('provider share watched snapshot refresh failed', { reason, hostDeviceId });
      }
    })().finally(() => { rt.remoteRefreshing.delete(hostDeviceId); });
    rt.remoteRefreshing.set(hostDeviceId, read);
    return [read];
  });
  return Promise.all([local, ...remote]).then(() => undefined);
}

function withdrawUnavailable(rt: Runtime, unavailable: ReadonlySet<string>): void {
  const added = [...unavailable].filter(id => !rt.unavailable.has(id));
  const changed = added.length > 0 || [...rt.unavailable].some(id => !unavailable.has(id));
  rt.unavailable = unavailable;
  if (!changed) return;
  rt.blockingRevision++;
  accessRevision++;
  for (const share of rt.shares) if (added.includes(share.shareId)) {
    for (const member of share.members) if (member.status === 'active') {
      rt.events.revoked({ shareId: share.shareId, memberId: member.memberId }, false);
    }
  }
  notifyAccessChange();
}

function notifyAccessChange(): void {
  for (const listener of [...snapshotListeners, ...accessListeners]) {
    try { listener(); } catch { log.warn('provider share availability listener failed'); }
  }
}

export function markProviderShareHostActive(durationMs = HOT_AFTER_LINK_MS): void {
  const rt = runtime;
  if (!rt) return;
  rt.hotUntil = Math.max(rt.hotUntil, Date.now() + durationMs);
  schedule(rt);
}

export function getProviderShareHostSnapshot(): readonly ProviderShareOwned[] {
  return runtime?.shares ?? [];
}

export async function verifyProviderShareMemberGeneration(member: ProviderShareMemberRef & { joinedAt: string }): Promise<void> {
  const rt = runtime;
  if (!rt || !current(rt)) throw new Error('Provider share owner changed');
  const shares = await providerShareApi.listOwned().catch(error => {
    if (current(rt)) {
      rt.complete = false;
      if (error instanceof ProviderShareListUnavailableError) {
        withdrawUnavailable(rt, new Set([...rt.unavailable, ...error.unavailableShareIds]));
      }
    }
    throw error;
  });
  if (!current(rt)) throw new Error('Provider share owner changed');
  const source = shares.authoritySource?.(member.shareId), previousSource = rt.shareAuthorities.get(member.shareId);
  if (shares.authorityCurrent?.(source) === false) throw new Error('[SERVICE_UNAVAILABLE] Provider share authority superseded');
  if (shares.authorityIncomplete) {
    rt.complete = false;
    withdrawUnavailable(rt, new Set([...rt.unavailable, ...(shares.unavailableShareIds ?? [])]));
  }
  const saved = shares.find((share) => share.shareId === member.shareId && share.hostDeviceId === getDeviceId())
    ?.members.find((entry) => entry.memberId === member.memberId);
  const unavailable = shares.unavailableShareIds?.includes(member.shareId);
  const retained = shares.retainedShareIds?.includes(member.shareId);
  const targetConfirmed = shares.shareBudgets?.some(item => item.shareId === member.shareId && item.remainingMs > 0);
  if (unavailable || retained || source && previousSource && source !== previousSource
    || shares.authorityIncomplete && (!saved || !targetConfirmed)) {
    throw new Error('[SERVICE_UNAVAILABLE] Provider share authority unavailable');
  }
  if (!saved || saved.status !== 'active' || saved.joinedAt !== member.joinedAt) {
    rt.blockedMembers.add(JSON.stringify([member.shareId, member.memberId]));
    rt.blockingRevision++;
    void refreshProviderShareHost('membership-generation');
    throw new Error('Provider share membership changed during grant');
  }
}

export async function quietProviderShareRequests(providerId: string, linkId?: string): Promise<void> {
  const rt = runtime;
  assertApprovalWindowCurrent(rt);
  const assertCurrent = () => assertApprovalWindowCurrent(rt);
  const until = Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  await updateProviderShareApprovalWindows((value) => linkId
    ? {
      ...value,
      quietLinks: [...(value.quietLinks ?? []).filter((item) => item.providerId !== providerId || item.linkId !== linkId),
        { providerId, linkId, until }],
    }
    : { ...value, quietUntil: { ...value.quietUntil, [providerId]: until } }, assertCurrent);
  if (linkId) rt.quietLinks.set(`${providerId}:${linkId}`, until);
  else rt.quietUntil.set(providerId, until);
}

export async function clearProviderShareRequestQuiet(providerId: string): Promise<void> {
  const rt = runtime;
  assertApprovalWindowCurrent(rt);
  const assertCurrent = () => assertApprovalWindowCurrent(rt);
  await updateProviderShareApprovalWindows((value) => {
    const quietUntil = { ...value.quietUntil };
    delete quietUntil[providerId];
    return { ...value, quietUntil };
  }, assertCurrent);
  rt.quietUntil.delete(providerId);
}

export async function watchProviderShareRequests(
  hostDeviceId: string,
  providerId: string,
  linkIdOrReadShares: string | RemoteLinkWatch['readShares'],
  maybeReadShares?: RemoteLinkWatch['readShares'],
): Promise<void> {
  const rt = runtime;
  assertApprovalWindowCurrent(rt);
  const assertCurrent = () => assertApprovalWindowCurrent(rt);
  const until = Date.now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
  const linkId = typeof linkIdOrReadShares === 'string' ? linkIdOrReadShares : undefined;
  const readShares = typeof linkIdOrReadShares === 'function' ? linkIdOrReadShares : maybeReadShares;
  if (!readShares) throwIpcError('PRECONDITION_FAILED', 'Provider share approval reader is unavailable');
  await updateProviderShareApprovalWindows((value) => ({
    ...value,
    watches: [...value.watches.filter((watch) => watch.hostDeviceId !== hostDeviceId || watch.providerId !== providerId || watch.linkId !== linkId),
      { hostDeviceId, providerId, ...(linkId ? { linkId } : {}), until }],
  }), assertCurrent);
  rt.watches = [
    ...rt.watches.filter((watch) => watch.hostDeviceId !== hostDeviceId || watch.providerId !== providerId || watch.linkId !== linkId),
    { hostDeviceId, providerId, ...(linkId ? { linkId } : {}), until, readShares },
  ];
  markProviderShareHostActive(PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS);
}

function assertApprovalWindowCurrent(rt: Runtime | null): asserts rt is Runtime {
  if (!rt || !current(rt)) throwIpcError('PRECONDITION_FAILED', 'The account or runtime changed during provider share approval setup');
}

export function forgetWatchedProviderShareRequest(requestId: string): void {
  runtime?.watched.delete(requestId);
}

export function getProviderShareQuietRequestIds(): string[] {
  return [...(runtime?.quietRequests ?? [])];
}

export function getProviderShareWatchedRequests(): ProviderShareWatchedRequest[] {
  return [...(runtime?.watched.values() ?? [])];
}

export type OwnedProviderShareGuestDenial =
  | 'host-not-running'
  | 'host-scope-stale'
  | 'not-guest-peer'
  | 'snapshot-not-loaded'
  | 'share-unknown'
  | 'share-on-other-device'
  | 'member-not-active'
  | 'member-cleanup-pending'
  | 'remote-control-off'
  | 'provider-not-remote';

export type ProviderShareGuestDenial = OwnedProviderShareGuestDenial | DelegatedProviderShareGuestDenial;

type GuestAccessCheck = { access: ProviderShareGuestAccess } | { denied: OwnedProviderShareGuestDenial };

let guestAccessSnapshot: Map<string, GuestAccessCheck> | undefined;
export function withProviderShareGuestAccessSnapshot<T>(read: () => T): T {
  const previous = guestAccessSnapshot;
  guestAccessSnapshot = new Map();
  try { return read(); }
  finally { guestAccessSnapshot = previous; }
}

function checkGuestAccess(controller: string): GuestAccessCheck {
  const cached = guestAccessSnapshot?.get(controller);
  if (cached) return cached;
  const result = readGuestAccess(controller);
  guestAccessSnapshot?.set(controller, result);
  return result;
}

function readGuestAccess(controller: string): GuestAccessCheck {
  const rt = runtime;
  if (!rt || rt.stopped || runtime !== rt) return { denied: 'host-not-running' };
  if (!current(rt)) return { denied: 'host-scope-stale' };
  const peer = parseProviderSharePeer(controller);
  if (!peer || peer.role !== 'guest') return { denied: 'not-guest-peer' };
  if (rt.unavailable.has(peer.shareId) || rt.continuity.isUnavailable(peer.shareId)) return { denied: 'snapshot-not-loaded' };
  const self = getDeviceId();
  const share = rt.shares.find((item) => item.shareId === peer.shareId);
  if (!share) return { denied: rt.fetchedAt === 0 || !rt.complete ? 'snapshot-not-loaded' : 'share-unknown' };
  if (self && share.hostDeviceId !== self) return { denied: 'share-on-other-device' };
  const member = share.members.find((item) => item.memberId === peer.memberId);
  if (!member || member.status !== 'active') return { denied: 'member-not-active' };
  if (rt.blockedMembers.has(JSON.stringify([share.shareId, member.memberId]))
    || rt.events.memberReady?.({ shareId: share.shareId, memberId: member.memberId, joinedAt: member.joinedAt }) === false) {
    return { denied: 'member-cleanup-pending' };
  }
  if (!readDeviceLinkSettings(false, 60_000).remoteControlEnabled) return { denied: 'remote-control-off' };
  if (pluginEngineKeyFromProviderId(share.providerId)
    ? !isPluginEngineOfferedToGuests(share.providerId)
    : !isRemoteProviderInvocationAllowed(share.providerId)) {
    return { denied: 'provider-not-remote' };
  }
  return { access: { shareId: share.shareId, memberId: member.memberId, providerId: share.providerId } };
}

export function providerShareGuestAccess(controller: string): ProviderShareGuestAccess | null {
  const result = checkGuestAccess(controller);
  return 'access' in result ? result.access : delegatedProviderShareGuestAccess(controller);
}

export function ownedProviderShareGuestAccess(controller: string): ProviderShareGuestAccess | null {
  const result = checkGuestAccess(controller);
  return 'access' in result ? result.access : null;
}

export function ownedProviderShareGuestDenial(controller: string): OwnedProviderShareGuestDenial | null {
  const result = checkGuestAccess(controller);
  return 'denied' in result ? result.denied : null;
}

export function providerShareGuestDenial(controller: string): ProviderShareGuestDenial | null {
  const result = checkGuestAccess(controller);
  if ('access' in result) return null;
  if (delegatedProviderShareGuestAccess(controller)) return null;
  if (
    result.denied === 'share-unknown'
    || result.denied === 'share-on-other-device'
    || result.denied === 'host-not-running'
    || result.denied === 'snapshot-not-loaded'
  ) {
    return delegatedProviderShareGuestDenial(controller) ?? result.denied;
  }
  return result.denied;
}

export async function ensureProviderSharePeerKnown(controller: string): Promise<void> {
  const rt = runtime;
  if (!rt || ownedProviderShareGuestAccess(controller) || locallyProvenProviderShareDelegation(controller)) return;
  if (!readDeviceLinkSettings().remoteControlEnabled) return;
  const peer = parseProviderSharePeer(controller);
  const selfDeviceId = getDeviceId();
  const ownedShareOnThisDevice = peer?.role === 'guest' && rt.shares.some(
    share => share.shareId === peer.shareId && (!selfDeviceId || !share.hostDeviceId || share.hostDeviceId === selfDeviceId),
  );
  if (!ownedShareOnThisDevice) {
    try { await prepareShareAvailability(controller, { opportunistic: true, forLinkOpen: true }); } catch { }
  }
  if (providerShareGuestAccess(controller)) return;
  const now = Date.now();
  if (now - rt.lastOnDemandAt < ON_DEMAND_MIN_INTERVAL_MS) {
    await rt.refreshing;
    return;
  }
  rt.lastOnDemandAt = now;
  await refreshProviderShareHost('peer');
}

export function applyLocalMemberChange(memberId: string, status: 'active' | 'paused' | 'removed', proof?: ProviderShareMemberCommit): void {
  const rt = runtime;
  if (!rt || proof && (!proof.member || !proof.isCurrent())) return;
  const identity = proof?.member;
  const mayResume = !proof || proof.allowsResume();
  let unblocked = false, statusChanged = false;
  const next = rt.shares.map((share) => identity && (rt.shareAuthorities.get(share.shareId) !== identity.sourceKey
    || share.shareId !== identity.shareId || share.providerId !== identity.providerId || share.hostDeviceId !== identity.hostDeviceId) ? share : ({
    ...share,
    members: share.members.flatMap((member) => {
      if (member.memberId !== memberId || identity && member.joinedAt !== identity.joinedAt || status === 'active' && !mayResume) return [member];
      statusChanged ||= member.status !== status;
      if (status === 'active') {
        const key = JSON.stringify([share.shareId, memberId]);
        unblocked = rt.blockedMembers.delete(key) || unblocked;
        unblocked = rt.authorityRevokedMembers.delete(key) || unblocked;
      }
      return status === 'removed' ? [] : [{ ...member, status }];
    }),
  }));
  const completenessChanged = !!proof && rt.complete;
  if (proof) rt.complete = false;
  applySnapshot(rt, next, false, completenessChanged);
  if (unblocked && !statusChanged) { accessRevision++; notifyAccessChange(); }
}

export function applyLocalRequestDecision(requestId: string): void {
  const rt = runtime;
  if (!rt) return;
  applySnapshot(rt, rt.shares.map((share) => ({ ...share, requests: share.requests.filter((item) => item.requestId !== requestId) })));
}

export function applyLocalLinkRevocation(linkId: string): void {
  const rt = runtime;
  if (!rt) return;
  applySnapshot(rt, rt.shares.map((share) => share.links
    ? { ...share, links: share.links.filter((item) => item.linkId !== linkId) }
    : share));
}
