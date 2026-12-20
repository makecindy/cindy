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
import { checkOwnedShareGuestAccess, observeOwnedShareAuthority, readOwnedShares, withdrawOwnedShares, type OwnedProviderShareGuestDenial,
  type OwnedShareGuestAccessCheck, type OwnedShareSnapshotPorts, type ProviderShareGuestAccess } from './providerShareOwnedSnapshotCore.js';

export { PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS } from './providerShareApprovalWindows.js';

const log = createLogger('provider-share:host');

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 60_000;
const GRACE_REFRESH_HEADROOM_MS = 15_000;
const GRACE_REFRESH_MIN_DELAY_MS = FAST_POLL_MS;
const HOT_AFTER_LINK_MS = 6 * 60_000;
const ON_DEMAND_MIN_INTERVAL_MS = 5_000;
export type { OwnedProviderShareGuestDenial, ProviderShareGuestAccess } from './providerShareOwnedSnapshotCore.js';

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
  rt.stopAuthority = onProviderShareAuthorityObservation(event => observeOwnedShareAuthority(ownedPorts, rt, event));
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
  const readLocal = () => readOwnedShares(ownedPorts, rt, reason);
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
  withdrawOwnedShares(ownedPorts, rt, unavailable);
}

const ownedPorts: OwnedShareSnapshotPorts<Runtime> = {
  current, ownerScopeKey: () => activeOwnerScopeKey(), selfDeviceId: () => getDeviceId(), listOwned: () => providerShareApi.listOwned(),
  apply: applySnapshot, schedule: rt => schedule(rt), bumpAccess: () => { accessRevision++; }, notifyAccess: notifyAccessChange,
  notifySnapshot() {
    for (const listener of snapshotListeners) {
      try { listener(); } catch { log.warn('provider share completeness listener failed'); }
    }
  },
  remoteControlEnabled: () => readDeviceLinkSettings(false, 60_000).remoteControlEnabled,
  providerRemote: providerId => pluginEngineKeyFromProviderId(providerId)
    ? isPluginEngineOfferedToGuests(providerId) : isRemoteProviderInvocationAllowed(providerId),
  warn: (message, data) => log.warn(message, data),
};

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

export type ProviderShareGuestDenial = OwnedProviderShareGuestDenial | DelegatedProviderShareGuestDenial;

let guestAccessSnapshot: Map<string, OwnedShareGuestAccessCheck> | undefined;
export function withProviderShareGuestAccessSnapshot<T>(read: () => T): T {
  const previous = guestAccessSnapshot;
  guestAccessSnapshot = new Map();
  try { return read(); }
  finally { guestAccessSnapshot = previous; }
}

function checkGuestAccess(controller: string): OwnedShareGuestAccessCheck {
  const cached = guestAccessSnapshot?.get(controller);
  if (cached) return cached;
  const result = readGuestAccess(controller);
  guestAccessSnapshot?.set(controller, result);
  return result;
}

function readGuestAccess(controller: string): OwnedShareGuestAccessCheck {
  const rt = runtime;
  if (!rt || rt.stopped || runtime !== rt) return { denied: 'host-not-running' };
  if (!current(rt)) return { denied: 'host-scope-stale' };
  return checkOwnedShareGuestAccess(ownedPorts, rt, controller);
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
