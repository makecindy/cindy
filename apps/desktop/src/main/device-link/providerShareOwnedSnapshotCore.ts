import { parseProviderSharePeer, type ProviderShareListing, type ProviderShareOwned } from '@cindy/device-link';

import { ProviderShareListUnavailableError, type ProviderShareListContinuity, type publishProviderShareAuthorityObservation }
  from './providerShareListContinuity.js';
import type { ProviderShareMemberCommit } from './providerShareListAuthority.js';

export interface ProviderShareGuestAccess {
  shareId: string;
  memberId: string;
  providerId: string;
}

export interface OwnedShareMemberRef {
  shareId: string;
  memberId: string;
}

export type PrepareOwnedShareSnapshot = (shares: readonly ProviderShareOwned[], evidence: {
  complete: boolean;
  current(): boolean;
}) => Promise<boolean>;

export interface OwnedShareSnapshotEvents {
  prepareSnapshot?(shares: readonly ProviderShareOwned[]): Promise<void>;
  memberReady?(member: OwnedShareMemberRef & { joinedAt: string }): boolean;
  revoked(member: OwnedShareMemberRef, purge: boolean): void;
  reconcile(owned: ReadonlyMap<string, ReadonlySet<string>>): void;
}

export interface OwnedShareSnapshotState {
  events: OwnedShareSnapshotEvents;
  shares: ProviderShareOwned[];
  unavailable: ReadonlySet<string>;
  continuity: ProviderShareListContinuity;
  retryAfterMs?: number;
  fetchedAt: number;
  complete: boolean;
  completeFrom?: number;
  unprepared?: { shares: readonly ProviderShareOwned[]; from: number };
  reconciled: boolean;
  blockedMembers: Set<string>;
  authorityRevokedMembers: Set<string>;
  shareAuthorities: Map<string, string>;
  blockingRevision: number;
}

export interface OwnedShareSnapshotPorts<S extends OwnedShareSnapshotState> {
  prepareSnapshot?(shares: readonly ProviderShareOwned[], evidence: Parameters<PrepareOwnedShareSnapshot>[1]
    & { listing: ProviderShareListing<ProviderShareOwned> }): Promise<boolean>;
  current(rt: S): boolean;
  ownerScopeKey(): string;
  selfDeviceId(): string | null;
  listOwned(): Promise<ProviderShareListing<ProviderShareOwned>>;
  apply(rt: S, next: ProviderShareOwned[], prepared: boolean, completenessChanged: boolean): void;
  schedule(rt: S): void;
  bumpAccess(): void;
  notifyAccess(): void;
  notifySnapshot(): void;
  remoteControlEnabled(): boolean;
  providerRemote(providerId: string, shareId: string): boolean;
  warn(message: string, data?: Record<string, unknown>): void;
}

export type OwnedShareAuthorityObservation = Parameters<typeof publishProviderShareAuthorityObservation>[0];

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

export type OwnedShareGuestAccessCheck = { access: ProviderShareGuestAccess } | { denied: OwnedProviderShareGuestDenial };

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 60_000;
const GRACE_REFRESH_HEADROOM_MS = 15_000;
const GRACE_REFRESH_MIN_DELAY_MS = FAST_POLL_MS;

export const OWNED_SHARE_HOT_AFTER_LINK_MS = 6 * 60_000;

export function ownedSharePollDelay(rt: Pick<OwnedShareSnapshotState, 'retryAfterMs' | 'continuity' | 'unavailable'>, hot: boolean): number {
  const baseDelay = rt.retryAfterMs ?? (hot ? FAST_POLL_MS : SLOW_POLL_MS);
  const nextExpiryMs = rt.continuity.nextExpiryMs(rt.unavailable);
  return nextExpiryMs !== undefined
    ? Math.min(baseDelay, Math.max(GRACE_REFRESH_MIN_DELAY_MS, Math.floor(nextExpiryMs - GRACE_REFRESH_HEADROOM_MS)))
    : baseDelay;
}

export function revokeChangedShareMembers(rt: Pick<OwnedShareSnapshotState, 'events' | 'authorityRevokedMembers'>,
  previous: readonly ProviderShareOwned[], next: readonly ProviderShareOwned[], prepared: boolean): void {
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
}

export function withdrawOwnedShares<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S,
  unavailable: ReadonlySet<string>): void {
  const added = [...unavailable].filter(id => !rt.unavailable.has(id));
  const changed = added.length > 0 || [...rt.unavailable].some(id => !unavailable.has(id));
  rt.unavailable = unavailable;
  if (!changed) return;
  rt.blockingRevision++;
  ports.bumpAccess();
  for (const share of rt.shares) if (added.includes(share.shareId)) {
    for (const member of share.members) if (member.status === 'active') {
      rt.events.revoked({ shareId: share.shareId, memberId: member.memberId }, false);
    }
  }
  ports.notifyAccess();
}

export function observeOwnedShareAuthority<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S,
  event: OwnedShareAuthorityObservation): void {
  if (!event.received && ports.current(rt) && event.isCurrent()) {
    const wasComplete = rt.complete;
    const unavailable = new Set([...event.shareIds, ...(event.unavailableAll ? rt.shares.map(share => share.shareId) : []), ...[...rt.shareAuthorities]
      .filter(([, source]) => event.unavailableSources?.has(source)).map(([id]) => id)]);
    if (event.incomplete || unavailable.size) {
      rt.complete = false;
      rt.unprepared = undefined;
      withdrawOwnedShares(ports, rt, new Set([...rt.unavailable, ...unavailable]));
    }
    let reduced = false;
    if (event.owned) {
      const next = new Map(event.owned.shares.map(share => [share.shareId, share]));
      for (const share of rt.shares) if (event.owned.previousShareIds.has(share.shareId)
        || next.has(share.shareId) || rt.shareAuthorities.get(share.shareId) === event.owned.sourceKey) {
        const source = rt.shareAuthorities.get(share.shareId);
        if (source && source !== event.owned.sourceKey && next.has(share.shareId)) {
          rt.complete = false;
          withdrawOwnedShares(ports, rt, new Set([...rt.unavailable, share.shareId]));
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
        withdrawOwnedShares(ports, rt, new Set([...rt.unavailable].filter(id => !recovered.has(id))));
        ports.schedule(rt);
      }
    }
    if (reduced) { rt.complete = false; rt.blockingRevision++; ports.bumpAccess(); ports.notifyAccess(); }
    if (wasComplete && !rt.complete && !unavailable.size && !reduced) ports.notifySnapshot();
  }
}

export async function readOwnedShares<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S,
  reason: string): Promise<void> {
  while (ports.current(rt)) {
    let before = rt.shares;
    const requestedBlockingRevision = rt.blockingRevision;
    const requestedGeneration = ports.ownerScopeKey();
    let observedBlockingRevision = requestedBlockingRevision;
    const requestedWall = Date.now(), requestedMono = performance.now();
    let unprepared: (() => S['unprepared']) | undefined;
    try {
      const shares = await ports.listOwned();
      if (!ports.current(rt)) return;
      if (ports.ownerScopeKey() !== requestedGeneration) continue;
      if (rt.shares !== before || shares.authorityCurrent?.() === false
        || rt.blockingRevision !== requestedBlockingRevision && !shares.authorityCurrent) continue;
      rt.continuity.update(shares, requestedWall, requestedMono);
      rt.retryAfterMs = shares.retryAfterMs;
      const unavailable = new Set([...(shares.unavailableShareIds ?? []), ...rt.continuity.unavailable()]);
      const self = ports.selfDeviceId();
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
      withdrawOwnedShares(ports, rt, unavailable);
      const preparedBlockingRevision = rt.blockingRevision;
      observedBlockingRevision = preparedBlockingRevision;
      if (!shares.authorityIncomplete && unavailable.size === 0) {
        unprepared = () => shares.authorityCurrent?.() === false ? undefined : { shares: next, from: requestedMono };
      }
      let prepared = !!rt.events.prepareSnapshot;
      if (ports.prepareSnapshot) prepared = await ports.prepareSnapshot(next, {
        complete: !shares.authorityIncomplete && unavailable.size === 0 && !retained.size, listing: shares,
        current: () => ports.current(rt) && ports.ownerScopeKey() === requestedGeneration && rt.shares === before
          && rt.blockingRevision === preparedBlockingRevision && shares.authorityCurrent?.() !== false
          && !rt.continuity.unavailable().size,
      });
      else await rt.events.prepareSnapshot?.(next);
      if (!ports.current(rt)) return;
      if (ports.ownerScopeKey() !== requestedGeneration) continue;
      if (rt.shares !== before || rt.blockingRevision !== preparedBlockingRevision || shares.authorityCurrent?.() === false) continue;
      for (const id of rt.continuity.unavailable()) unavailable.add(id);
      withdrawOwnedShares(ports, rt, unavailable);
      const complete = !shares.authorityIncomplete && unavailable.size === 0;
      const completenessChanged = rt.complete !== complete;
      rt.complete = complete;
      rt.completeFrom = requestedMono;
      rt.unprepared = undefined;
      before = next;
      ports.apply(rt, next, prepared, completenessChanged);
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
      if (ports.ownerScopeKey() !== requestedGeneration) continue;
      const ownEvidence = error instanceof ProviderShareListUnavailableError && error.authorityCurrent?.() === true;
      if (ports.current(rt) && (rt.shares !== before || rt.blockingRevision !== observedBlockingRevision && !ownEvidence)) continue;
      if (ports.current(rt)) {
        rt.complete = false;
        rt.unprepared = unprepared?.();
        if (error instanceof ProviderShareListUnavailableError) {
          withdrawOwnedShares(ports, rt, new Set([...rt.unavailable, ...error.unavailableShareIds]));
        }
        rt.retryAfterMs = Math.min(60_000, (rt.retryAfterMs ?? 2_500) * 2);
        ports.warn('provider share snapshot refresh failed', { reason, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return;
  }
}

export function checkOwnedShareGuestAccess<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S,
  controller: string): OwnedShareGuestAccessCheck {
  const peer = parseProviderSharePeer(controller);
  if (!peer || peer.role !== 'guest') return { denied: 'not-guest-peer' };
  if (rt.unavailable.has(peer.shareId) || rt.continuity.isUnavailable(peer.shareId)) return { denied: 'snapshot-not-loaded' };
  const self = ports.selfDeviceId();
  const share = rt.shares.find((item) => item.shareId === peer.shareId);
  if (!share) return { denied: rt.fetchedAt === 0 || !rt.complete ? 'snapshot-not-loaded' : 'share-unknown' };
  if (self && share.hostDeviceId !== self) return { denied: 'share-on-other-device' };
  const member = share.members.find((item) => item.memberId === peer.memberId);
  if (!member || member.status !== 'active') return { denied: 'member-not-active' };
  if (rt.blockedMembers.has(JSON.stringify([share.shareId, member.memberId]))
    || rt.events.memberReady?.({ shareId: share.shareId, memberId: member.memberId, joinedAt: member.joinedAt }) === false) {
    return { denied: 'member-cleanup-pending' };
  }
  if (!ports.remoteControlEnabled()) return { denied: 'remote-control-off' };
  if (!ports.providerRemote(share.providerId, share.shareId)) {
    return { denied: 'provider-not-remote' };
  }
  return { access: { shareId: share.shareId, memberId: member.memberId, providerId: share.providerId } };
}

export function applyOwnedShareLinkRevocation<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S, linkId: string): void {
  ports.apply(rt, rt.shares.map((share) => share.links
    ? { ...share, links: share.links.filter((item) => item.linkId !== linkId) }
    : share), false, false);
}

export function applyOwnedShareRequestDecision<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S, requestId: string): void {
  ports.apply(rt, rt.shares.map((share) => ({ ...share, requests: share.requests.filter((item) => item.requestId !== requestId) })), false, false);
}

export function applyOwnedShareMemberChange<S extends OwnedShareSnapshotState>(ports: OwnedShareSnapshotPorts<S>, rt: S, memberId: string,
  status: 'active' | 'paused' | 'removed', proof?: ProviderShareMemberCommit): void {
  if (proof && (!proof.member || !proof.isCurrent())) return;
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
  ports.apply(rt, next, false, completenessChanged);
  if (unblocked && !statusChanged) { ports.bumpAccess(); ports.notifyAccess(); }
}
