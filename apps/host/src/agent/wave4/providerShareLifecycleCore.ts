import { parseProviderSharePeer, type ProviderShareOwned } from '@cindy/device-link';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import type {
  OwnedShareGuestAccessCheck, OwnedShareMemberRef,
} from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { ProviderShareMemberCommit } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createShareMembership, matchesShareMember, type ShareMemberEffects, type ScopedShareSnapshotEvents } from './providerShareMembershipCore.js';

const log = createLogger('provider-share:lifecycle');

type Unsubscribe = () => void;
type Check = () => void;
type Member = OwnedShareMemberRef & { joinedAt: string; providerId: string; status: string };
type MemberStatus = 'active' | 'paused' | 'removed';

export interface ShareLifecycleSources {
  effects: ShareMemberEffects;
  userDataDir: string;
  connected(): boolean;
  onBoundary(listener: () => void): Unsubscribe;
  onMembershipChange(listener: (member: OwnedShareMemberRef) => void): Unsubscribe;
}

interface Scope {
  key: string;
  ownerScope: string;
  deviceId: string;
}

interface Snapshot {
  refresh(reason: string): Promise<void>;
  loaded(): readonly ProviderShareOwned[] | null;
  complete(): readonly ProviderShareOwned[] | null;
  memberBlocked(shareId: string, memberId: string): boolean;
  guestAccess(controller: string): OwnedShareGuestAccessCheck;
  onChanged(listener: () => void): Unsubscribe;
  revision(): number;
  markActive(durationMs?: number): void;
  applyLinkRevocation(linkId: string): void;
  applyRequestDecision(requestId: string): void;
  applyMemberChange(memberId: string, status: MemberStatus, proof?: ProviderShareMemberCommit): void;
  captureMemberCommit?(memberId: string, route: AgentNetSharingRoute | null): (status: MemberStatus) => ProviderShareMemberCommit;
  stop(): void;
}

export type ShareUsageReader = Pick<ProviderShareUsageStore, 'preload' | 'query' | 'history' | 'memberTokenSnapshot'>;

export interface ShareOwnerHandle {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  complete(): readonly ProviderShareOwned[] | null;
  captureMemberWrite(memberId: string, providerId: string): () => void;
  captureMemberCommit(memberId: string, route?: AgentNetSharingRoute | null): (status: MemberStatus) => ProviderShareMemberCommit;
  markActive(durationMs?: number): void;
  usage(): ShareUsageReader | null;
  applyLinkRevocation(linkId: string): void;
  applyRequestDecision(requestId: string): void;
  applyMemberChange(memberId: string, status: MemberStatus, proof?: ProviderShareMemberCommit): void;
}

function memberKey({ shareId, memberId }: OwnedShareMemberRef) {
  return JSON.stringify([shareId, memberId]);
}

interface Runtime {
  executions: Map<string, { providerId: string; hostDeviceId: string; joinedAt: string }>;
  current(): boolean;
  snapshot: Snapshot;
  membership: ReturnType<typeof createShareMembership>;
  detach: Unsubscribe;
  controller: AbortController;
  owner?: ShareOwnerHandle;
}

export interface ShareLifecycleHooks {
  events: ScopedShareSnapshotEvents;
  current(): boolean;
  schedule(delay: number | undefined, reset: boolean): void;
}

function membersOf(shares: readonly ProviderShareOwned[]) {
  const rows = shares.flatMap(share => share.members.map(({ memberId, joinedAt, status }) => ({
    shareId: share.shareId, providerId: share.providerId, memberId, joinedAt, status,
  })));
  return rows.sort((a, b) => a.shareId.localeCompare(b.shareId) || a.memberId.localeCompare(b.memberId));
}

export function createShareLifecycleCore(input: ShareLifecycleSources & {
  scope(): Scope | null;
  openUsage(check: Check): ProviderShareUsageStore;
  openSnapshot(hooks: ShareLifecycleHooks): Snapshot;
}) {
  let running = false;
  let live: Runtime | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let pending: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let requested: string | undefined;
  let revision = 0;
  let retryAbort = false;
  let guestsPossible = false;
  let lastMembers: string | undefined;
  const listeners = new Set<(members: readonly Member[] | null) => void>();
  const subscriptions: Unsubscribe[] = [];
  const retiring = new Set<Promise<void>>();

  function publish(members: readonly Member[] | null) {
    const fingerprint = JSON.stringify(members);
    if (lastMembers === fingerprint) return;
    lastMembers = fingerprint;
    const token = revision;
    for (const listener of listeners) {
      if (revision !== token || (members && !live?.current())) return;
      try { listener(members && structuredClone(members)); }
      catch { log.warn('share membership listener failed'); }
    }
  }

  function cancelTimer() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delay: number | undefined, reset: boolean) {
    if (!running) return;
    if (delay === undefined) {
      if (reset) cancelTimer();
      return;
    }
    const next = performance.now() + delay;
    if (!reset && timer && due <= next) return;
    cancelTimer();
    due = next;
    timer = setTimeout(() => {
      timer = undefined;
      requested ??= 'poll';
      void refresh(requested);
    }, delay);
    timer.unref?.();
  }

  function retire(member?: OwnedShareMemberRef) {
    cancelTimer();
    const previous = live;
    live = undefined;
    revision++;
    if (!previous && !guestsPossible) return;
    if (!member) guestsPossible = false;
    previous?.controller.abort();
    previous?.detach();
    previous?.snapshot.stop();
    const match = member ? matchesShareMember(member)
      : (controller: string) => parseProviderSharePeer(controller)?.role === 'guest';
    const work = (async () => {
      try { await input.effects.abortControllers(match); }
      catch { retryAbort = true; log.warn('share controller retirement failed'); }
      await previous?.membership.drain();
    })().finally(() => retiring.delete(work));
    retiring.add(work);
    publish(null);
  }

  async function drainRetired() {
    while (retiring.size) await Promise.all([...retiring]);
  }

  function open(scope: Scope): Runtime {
    let expired = false;
    const current = () => {
      if (expired || !running || live !== runtime) return false;
      expired = input.scope()?.key !== scope.key;
      return !expired;
    };
    const controller = new AbortController();
    const membership = createShareMembership({
      signal: controller.signal,
      effects: input.effects, current, ownerScope: scope.ownerScope, deviceId: scope.deviceId,
      userDataDir: input.userDataDir, openUsage: input.openUsage,
      invalidate() { revision++; publish(null); },
    });
    const executions: Runtime['executions'] = new Map();
    const snapshot = input.openSnapshot({
      events: {
        ...membership.events,
        revoked(member, purge) {
          executions.delete(memberKey(member));
          membership.events.revoked(member, purge);
        },
      }, current,
      schedule(delay, reset) { if (current()) schedule(delay, reset); },
    });
    const runtime: Runtime = { snapshot, current, membership, controller, executions, detach: snapshot.onChanged(() => {
      if (executions.size) {
        const stale = new Set(executions.keys());
        for (const share of snapshot.loaded() ?? []) for (const member of share.members) {
          const key = memberKey({ shareId: share.shareId, memberId: member.memberId });
          const active = executions.get(key);
          if (active && active.providerId === share.providerId && active.hostDeviceId === share.hostDeviceId &&
            member.status === 'active' && member.joinedAt === active.joinedAt) stale.delete(key);
        }
        for (const key of stale) executions.delete(key);
      }
      if (current() && !snapshot.complete()) publish(null);
    }) };
    return runtime;
  }

  async function run(reason: string) {
    if (live && !live.current()) retire();
    await drainRetired();
    if (!running) return;
    if (retryAbort) {
      await input.effects.abortControllers(peer => parseProviderSharePeer(peer)?.role === 'guest');
      retryAbort = false;
    }
    if (!running || requested) return;
    const scope = input.scope();
    if (!scope) return;
    const rt = live ??= open(scope);
    guestsPossible = true;
    await rt.snapshot.refresh(reason);
    if (!rt.current()) {
      if (rt === live) {
        retire();
        requested = 'scope-changed';
      }
      return;
    }
    await rt.membership.settle(rt.snapshot.complete);
    if (!rt.current()) return;
    const more = await rt.membership.retryDirectCleanup(rt.snapshot.complete);
    if (!rt.current()) return;
    if (more) schedule(60_000, false);
    const complete = rt.snapshot.complete();
    if (complete && rt.membership.ready()) publish(membersOf(complete));
    else publish(null);
  }

  async function pump() {
    while (running && requested) {
      const reason = requested;
      requested = undefined;
      cancelTimer();
      try { await run(reason); }
      catch {
        if (!running) break;
        log.warn('owned share refresh requires retry');
        retire();
        schedule(5_000, true);
      }
    }
  }

  function refresh(reason = 'manual'): Promise<void> {
    if (!running) return Promise.resolve();
    if (pending) return pending;
    requested = reason;
    pending = Promise.resolve().then(pump).finally(() => {
      pending = undefined;
      if (running && requested) return refresh(requested);
    });
    return pending;
  }

  function restart(member?: OwnedShareMemberRef) {
    if (!running) return;
    retire(member);
    requested = member ? 'membership' : 'boundary';
    void refresh(requested);
  }

  function start() {
    if (closing) throw new Error('Share lifecycle has stopped');
    if (running) return pending ?? Promise.resolve();
    running = true;
    try {
      subscriptions.push(input.onBoundary(() => restart()));
      subscriptions.push(input.onMembershipChange(member => restart(member)));
    } catch (error) {
      void stop();
      throw error;
    }
    return refresh('start');
  }

  function stop(): Promise<void> {
    if (closing) return closing;
    running = false;
    requested = undefined;
    closing = Promise.resolve().then(async () => {
      await pending;
      await drainRetired();
      listeners.clear();
      if (retryAbort) await input.effects.abortControllers(peer => parseProviderSharePeer(peer)?.role === 'guest');
    });
    for (const off of subscriptions.splice(0)) {
      try { off(); } catch { log.warn('share subscription release failed'); }
    }
    retire();
    return closing;
  }

  function readable() {
    return live?.current() && live.membership.ready() ? live.snapshot : undefined;
  }

  function guestAccess(peer: string): OwnedShareGuestAccessCheck {
    return readable()?.guestAccess(peer) ?? { denied: 'host-not-running' };
  }

  function captureGuest(peer: string) {
    const snapshot = readable();
    const result = snapshot?.guestAccess(peer);
    if (!snapshot || !result || !('access' in result)) throw new Error('Share guest unavailable');
    const epoch = revision, access = snapshot.revision();
    const assertCurrent = () => {
      if (revision !== epoch || readable() !== snapshot || snapshot.revision() !== access ||
          !('access' in snapshot.guestAccess(peer))) throw new Error('Share guest authorization expired');
    };
    return { access: result.access, assertCurrent };
  }

  function captureMemberWrite(memberId: string, providerId: string) {
    const runtime = live;
    const epoch = revision;
    const share = readable()?.complete()?.find(row => row.providerId === providerId && row.members.some(m => m.memberId === memberId));
    const original = share?.members.find(m => m.memberId === memberId);
    if (!runtime || !share || !original) throw new Error('Share member unavailable');
    const check = () => {
      const row = readable()?.complete()?.find(item => item.shareId === share.shareId);
      const member = row?.members.find(m => m.memberId === memberId);
      if (live !== runtime || revision !== epoch || !row || row.providerId !== providerId || row.hostDeviceId !== share.hostDeviceId ||
          member?.joinedAt !== original.joinedAt || runtime.snapshot.memberBlocked(share.shareId, memberId) ||
          !runtime.membership.events.memberReady({
            shareId: share.shareId, memberId, joinedAt: original.joinedAt,
          })) throw new Error('Share membership expired');
    };
    check();
    return check;
  }

  function owner(): ShareOwnerHandle | null {
    const rt = live;
    if (!running || !rt?.current()) return null;
    const bound = () => (live === rt && rt.current() ? rt.snapshot : undefined);
    const unbound = () => () => ({ isCurrent: () => false, allowsResume: () => false });
    return rt.owner ??= {
      running: () => running && live === rt && rt.current(),
      refresh: reason => refresh(reason),
      complete: () => (live === rt && rt.current() && rt.membership.ready() ? structuredClone(rt.snapshot.complete()) : null),
      captureMemberWrite(memberId, providerId) {
        if (live !== rt) throw new Error('Share member unavailable');
        return captureMemberWrite(memberId, providerId);
      },
      captureMemberCommit: (memberId, route) => bound()?.captureMemberCommit?.(memberId, route ?? null) ?? unbound(),
      markActive: durationMs => bound()?.markActive(durationMs),
      usage() {
        const store = live === rt && rt.current() ? rt.membership.usage() : null;
        if (!store) return null;
        const check = () => {
          if (live !== rt || !rt.current()) throw new Error('Share usage expired');
        };
        return {
          async preload() { check(); await store.preload(); check(); },
          query(shareIds, range) { check(); return store.query(shareIds, range); },
          history(shareIds, options) { check(); return store.history(shareIds, options); },
          memberTokenSnapshot(...args) { check(); return store.memberTokenSnapshot(...args); },
        };
      },
      applyLinkRevocation: linkId => bound()?.applyLinkRevocation(linkId),
      applyRequestDecision: requestId => bound()?.applyRequestDecision(requestId),
      applyMemberChange: (memberId, status, proof) => bound()?.applyMemberChange(memberId, status, proof),
    };
  }

  function captureExecutionGuest(peer: string) {
    const runtime = live;
    const { access } = captureGuest(peer);
    const key = memberKey(access);
    const share = runtime?.snapshot.loaded()?.find(row => row.shareId === access.shareId);
    const member = share?.members.find(row => row.memberId === access.memberId);
    if (!runtime || !share || !member || member.status !== 'active' || share.providerId !== access.providerId) {
      throw new Error('Share member unavailable');
    }
    const token = runtime.executions.get(key) ?? {
      providerId: share.providerId, hostDeviceId: share.hostDeviceId, joinedAt: member.joinedAt,
    };
    runtime.executions.set(key, token);
    const assertCurrent = () => {
      if (live !== runtime || runtime.executions.get(key) !== token || !('access' in guestAccess(peer))) {
        throw new Error('Share execution authorization expired');
      }
    };
    return { access, assertCurrent };
  }

  return {
    start, stop, refresh, guestAccess, captureGuest, captureExecutionGuest, owner, captureMemberWrite,
    accessStamp() {
      const snapshot = readable();
      return snapshot ? `${revision}:${snapshot.revision()}` : null;
    },
    memberExists(providerId: string, memberId: string) {
      const snapshot = readable();
      return !!snapshot?.complete()?.some(row => row.providerId === providerId && !snapshot.memberBlocked(row.shareId, memberId)
        && row.members.some(m => m.memberId === memberId));
    },
    loaded: () => structuredClone(readable()?.loaded() ?? null),
    complete: () => structuredClone(readable()?.complete() ?? null),
    onMembersChanged(listener: (members: readonly Member[] | null) => void) {
      if (closing) throw new Error('Share lifecycle has stopped');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
