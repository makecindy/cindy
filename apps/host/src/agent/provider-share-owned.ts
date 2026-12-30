import type { ScopedShareSnapshotEvents } from './wave4/providerShareMembershipCore.js';
import type { ProviderShareListing, ProviderShareOwned } from '@cindy/device-link';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { ProviderShareListContinuity, onProviderShareAuthorityObservation }
  from '../../../desktop/src/main/device-link/providerShareListContinuity.js';
import type { ProviderShareMemberCommit } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import {
  applyOwnedShareLinkRevocation, applyOwnedShareMemberChange, applyOwnedShareRequestDecision, OWNED_SHARE_HOT_AFTER_LINK_MS,
  ownedSharePollDelay, revokeChangedShareMembers,
  checkOwnedShareGuestAccess, observeOwnedShareAuthority, readOwnedShares, withdrawOwnedShares,
  type OwnedShareGuestAccessCheck, type OwnedShareMemberRef, type OwnedShareSnapshotPorts, type OwnedShareSnapshotState,
} from '../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';

const log = createLogger('provider-share:host-owned');

export interface HostOwnedSharesDeps {
  lifecycle?: {
    events: ScopedShareSnapshotEvents;
    schedule(delay: number | undefined, reset: boolean): void;
  };
  listOwned(): Promise<ProviderShareListing<ProviderShareOwned>>;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  shareOwnerKey(): string;
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  profileHoldGeneration(): number;
  selfDeviceId(): string | null;
  remoteControlEnabled(): boolean;
  providerRemote(providerId: string, shareId: string): boolean;
  memberReady(member: OwnedShareMemberRef & { joinedAt: string }): boolean;
}

type OwnedShareListing = ProviderShareListing<ProviderShareOwned>;

interface Snapshot extends OwnedShareSnapshotState {
  scope: string;
  lifetime: number;
  hold: number;
  stopped: boolean;
  hotUntil: number;
  refreshing: Promise<void> | null;
  reading: number;
  applied: number;
  lastRead: number;
  listed: { sequence: number; from: OwnedShareListing } | null;
  stopAuthority(): void;
}

export const HOST_OWNED_SHARE_READ_NOTES = {
  finished: '读取序号只记在本次读取确实把一份完整名单应用到快照上的时候：失败、中途因快照短暂失效提前返回、名单不完整（缺授权、有不可用或沿用旧行的分享）、或者读取所属的快照代次已经退役，都不记。合并进已在进行的读取时，拿到的是那次读取开始时的序号。',
  reachable: '有来源读不到时，读到的那些来源另记一份：只含这次读取里确认过、之后也没有失效的来源，连同它们的分享。撤回旧分享用它，免得一个来源连不上拖住其他来源；其余场合仍要求名单完整。',
} as const;

let readSequence = 0;

export function providerShareOwnedReadSequence(): number {
  return readSequence;
}

export function createHostOwnedShareSnapshot(deps: HostOwnedSharesDeps) {
  let snapshot: Snapshot | null = null;
  let revision = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try { listener(); } catch { log.warn('owned share snapshot listener failed'); }
    }
  };
  const admitted = () => deps.isAuthenticated() && !deps.isBoundaryPending() && !deps.isProfileHeld();
  const current = (rt: Snapshot) => snapshot === rt && !rt.stopped && admitted() && deps.shareOwnerKey() === rt.scope
    && deps.ownerLifetime() === rt.lifetime && deps.profileHoldGeneration() === rt.hold;
  function schedule(rt: Snapshot, reset: boolean) {
    if (!deps.lifecycle || !current(rt)) return;
    const hot = Date.now() < rt.hotUntil || rt.shares.some(share => share.requests.length > 0);
    const idle = !hot && rt.fetchedAt > 0 && rt.complete && !rt.shares.length && !rt.retryAfterMs;
    deps.lifecycle.schedule(idle ? undefined : ownedSharePollDelay(rt, hot), reset);
  }
  const readLists = new WeakMap<readonly ProviderShareOwned[], { complete: boolean; from: OwnedShareListing }>();
  const ports: OwnedShareSnapshotPorts<Snapshot> = {
    async prepareSnapshot(next, evidence) {
      readLists.set(next, { complete: evidence.complete, from: evidence.listing });
      return deps.lifecycle ? deps.lifecycle.events.prepareSnapshot(next, evidence) : false;
    },
    current, ownerScopeKey: deps.ownerScopeKey, selfDeviceId: deps.selfDeviceId, listOwned: deps.listOwned,
    apply(rt, next, prepared) {
      const read = readLists.get(next);
      if (rt.reading && read) {
        rt.listed = { sequence: rt.reading, from: read.from };
        if (read.complete && rt.complete) rt.applied = rt.reading;
      }
      const previous = rt.shares;
      if (rt.fetchedAt === 0 || JSON.stringify(rt.shares) !== JSON.stringify(next)) revision++;
      rt.shares = next;
      rt.fetchedAt = Date.now();
      if (deps.lifecycle) revokeChangedShareMembers(rt, previous, next, prepared);
      notify();
    },
    schedule: rt => schedule(rt, false),
    bumpAccess: () => { revision++; },
    notifyAccess: notify,
    notifySnapshot: notify,
    remoteControlEnabled: deps.remoteControlEnabled,
    providerRemote: deps.providerRemote,
    warn: (message, data) => log.warn(message, data),
  };

  function retire(rt: Snapshot | null) {
    if (!rt || rt.stopped) return;
    rt.stopped = true;
    rt.continuity.stop();
    rt.stopAuthority();
    if (snapshot === rt) snapshot = null;
    revision++;
  }

  function open(): Snapshot | null {
    if (snapshot && current(snapshot)) return snapshot;
    retire(snapshot);
    if (!admitted()) return null;
    const rt: Snapshot = {
      events: {
        memberReady: member => deps.memberReady(member),
        revoked: (member, purge) => deps.lifecycle?.events.revoked(member, purge),
        reconcile: roster => deps.lifecycle?.events.reconcile(roster),
      },
      shares: [], unavailable: new Set(), fetchedAt: 0, complete: false, reconciled: false,
      blockedMembers: new Set(), authorityRevokedMembers: new Set(), shareAuthorities: new Map(), blockingRevision: 0,
      continuity: new ProviderShareListContinuity(() => {
        if (current(rt)) withdrawOwnedShares(ports, rt, new Set([...rt.unavailable, ...rt.continuity.unavailable()]));
      }),
      scope: deps.shareOwnerKey(), lifetime: deps.ownerLifetime(), hold: deps.profileHoldGeneration(),
      stopped: false, hotUntil: 0, refreshing: null, reading: 0, applied: 0, lastRead: 0, listed: null, stopAuthority: () => {},
    };
    snapshot = rt;
    rt.stopAuthority = onProviderShareAuthorityObservation(event => observeOwnedShareAuthority(ports, rt, event));
    return rt;
  }

  function live(): Snapshot | null {
    const rt = snapshot;
    if (!rt) return null;
    if (current(rt)) return rt;
    retire(rt);
    return null;
  }

  return {
    refresh(reason = 'host-read'): Promise<void> {
      const rt = open();
      if (!rt) return Promise.resolve();
      if (!rt.refreshing) {
        const sequence = ++readSequence;
        rt.reading = sequence;
        rt.refreshing = readOwnedShares(ports, rt, reason).then(() => {
          if (rt.applied === sequence) rt.lastRead = sequence;
        }).finally(() => {
          rt.refreshing = null;
          schedule(rt, true);
        });
      }
      return rt.refreshing;
    },
    loaded(): readonly ProviderShareOwned[] | null {
      const rt = live();
      return rt && rt.fetchedAt > 0 ? rt.shares : null;
    },
    complete(): readonly ProviderShareOwned[] | null {
      const rt = live();
      return rt && rt.fetchedAt > 0 && rt.complete && rt.unavailable.size === 0 && rt.continuity.unavailable().size === 0
        ? rt.shares : null;
    },
    reachable() {
      const rt = live();
      if (!rt?.listed) return null;
      const { sequence, from } = rt.listed;
      const sourceOf = (shareId: string) => from.authoritySource?.(shareId) ?? rt.shareAuthorities.get(shareId);
      const hidden = new Set([...rt.unavailable, ...rt.continuity.unavailable()]);
      const lost = new Set(rt.shares.filter(share => hidden.has(share.shareId)).map(share => sourceOf(share.shareId)));
      const confirmed = (source: string) => !lost.has(source) && from.authorityConfirmed?.(source) === true;
      const shares = rt.shares.filter(share => {
        const source = sourceOf(share.shareId);
        return source !== undefined && confirmed(source);
      });
      return { sequence, shares, sourceOf, confirmed };
    },
    memberBlocked(shareId: string, memberId: string) {
      const rt = live();
      return !rt || rt.blockedMembers.has(JSON.stringify([shareId, memberId]));
    },
    guestAccess(controller: string): OwnedShareGuestAccessCheck {
      const rt = snapshot;
      if (!rt || rt.stopped) return { denied: 'host-not-running' };
      if (!current(rt)) { retire(rt); return { denied: 'host-scope-stale' }; }
      if (!deps.selfDeviceId()) return { denied: 'snapshot-not-loaded' };
      return checkOwnedShareGuestAccess(ports, rt, controller);
    },
    revision: () => revision,
    lastReadFinished: () => live()?.lastRead ?? 0,
    onChanged(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    markActive(durationMs = OWNED_SHARE_HOT_AFTER_LINK_MS) {
      const rt = live();
      if (!rt) return;
      rt.hotUntil = Math.max(rt.hotUntil, Date.now() + durationMs);
      schedule(rt, false);
    },
    applyLinkRevocation(linkId: string) {
      const rt = live();
      if (rt) applyOwnedShareLinkRevocation(ports, rt, linkId);
    },
    applyRequestDecision(requestId: string) {
      const rt = live();
      if (rt) applyOwnedShareRequestDecision(ports, rt, requestId);
    },
    applyMemberChange(memberId: string, status: 'active' | 'paused' | 'removed', proof?: ProviderShareMemberCommit) {
      const rt = live();
      if (rt) applyOwnedShareMemberChange(ports, rt, memberId, status, proof);
    },
    stop: () => retire(snapshot),
  };
}

export type HostOwnedShareSnapshot = ReturnType<typeof createHostOwnedShareSnapshot>;
