import { parseProviderSharePeer, type ProviderShareOwned } from '@cindy/device-link';
import type {
  OwnedShareMemberRef, OwnedShareSnapshotEvents, PrepareOwnedShareSnapshot,
} from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import type { ProviderShareDirectCleanupTarget, ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createProviderShareMemberPurger } from '../../../../desktop/src/main/remote-agent/host/providerShareMemberPurgeCore.js';

export interface ScopedShareSnapshotEvents extends Required<Omit<OwnedShareSnapshotEvents, 'prepareSnapshot'>> {
  prepareSnapshot: PrepareOwnedShareSnapshot;
}

type Match = (peer: string) => boolean;
type Roster = ReadonlyMap<string, ReadonlySet<string>>;
type Member = OwnedShareMemberRef & { joinedAt: string };
type Check = () => void;

export interface ShareMemberEffects {
  activeControllers(): readonly string[];
  abortControllers(match: Match): Promise<void>;
  purgeControllers(match: Match, strict: boolean, check: Check): Promise<void>;
  pruneReshares(match: (member: OwnedShareMemberRef) => boolean, check: Check): Promise<void>;
  reconcileLinked(owned: Roster, check: Check): Promise<void>;
  forgetDirect(target: Readonly<ProviderShareDirectCleanupTarget> & { pendingId: string }, check: Check, signal: AbortSignal): Promise<boolean>;
  withWriter(work: (assertWritable: Check) => Promise<void>): Promise<void>;
}

export function matchesShareMember(member: OwnedShareMemberRef): Match {
  return controller => {
    const peer = parseProviderSharePeer(controller);
    return peer?.role === 'guest' && peer.shareId === member.shareId && peer.memberId === member.memberId;
  };
}

export function createShareMembership(input: {
  effects: ShareMemberEffects;
  ownerScope: string;
  deviceId: string;
  userDataDir: string;
  signal: AbortSignal;
  openUsage(check: Check): ProviderShareUsageStore;
  current(): boolean;
  invalidate(): void;
}) {
  const { effects, ownerScope, deviceId } = input;
  let usage: ProviderShareUsageStore | undefined;
  let reconcilePending = false;
  let failed = false;
  let cursor = 0;
  const aborting = new Set<Promise<void>>();

  function checkCurrent() {
    if (!input.current()) throw new Error('Share membership scope expired');
  }

  function abort(match: Match) {
    let done: Promise<void>;
    try {
      done = effects.abortControllers(match);
    } catch {
      failed = true;
      return;
    }
    const pending = done.catch(() => { failed = true; }).finally(() => aborting.delete(pending));
    aborting.add(pending);
  }

  async function drain() {
    while (aborting.size) await Promise.all([...aborting]);
  }

  async function write(current: () => boolean, work: (check: Check) => Promise<void>) {
    checkCurrent();
    let completed = false;
    await effects.withWriter(async writable => {
      let open = true;
      const check = () => {
        if (!open || !current()) throw new Error('Share membership update expired');
        checkCurrent();
        writable();
      };
      try {
        check();
        await work(check);
        check();
        completed = true;
      } finally {
        open = false;
      }
    });
    checkCurrent();
    if (!completed) throw new Error('Share membership writer unavailable');
  }

  const events: ScopedShareSnapshotEvents = {
    async prepareSnapshot(shares, evidence) {
      if (!evidence.complete) return false;
      await drain();
      checkCurrent();
      if (failed) throw new Error('Share controller revocation failed');
      await write(evidence.current, async check => {
        const store = input.openUsage(check);
        const pending = await store.reconcileMemberGenerations(ownerScope, deviceId, shares);
        check();
        if (pending.length) {
          const purge = createProviderShareMemberPurger({
            userDataDir: input.userDataDir, usage: store, ownerScope: () => ownerScope, ownerDeviceId: () => deviceId,
            current: {
              activeControllers: () => effects.activeControllers(),
              purgeControllers: (match, strict) => effects.purgeControllers(match, strict, check),
            },
            isCurrent: () => { check(); return true; },
            hasAccess: () => false,
          });
          for (const member of pending) {
            check();
            const match = matchesShareMember(member);
            await effects.abortControllers(match);
            check();
            await effects.pruneReshares(row => row.shareId === member.shareId && row.memberId === member.memberId, check);
            check();
            await purge(match, true);
          }
        }
        check();
        usage = store;
      });
      return true;
    },
    memberReady(member: Member) {
      return !!usage && !failed && input.current() && usage.memberGenerationReady({
        ownerScope, ownerDeviceId: deviceId, shareId: member.shareId, memberId: member.memberId,
      }, member.joinedAt);
    },
    revoked(member) {
      if (!input.current()) return;
      abort(matchesShareMember(member));
      input.invalidate();
    },
    reconcile() { reconcilePending = true; },
  };

  async function retryDirectCleanup(complete: () => readonly ProviderShareOwned[] | null) {
    const shares = complete();
    if (!usage || !shares) return false;
    const check = () => {
      checkCurrent();
      if (complete() !== shares) throw new Error('Share roster expired');
    };
    const batch = usage.listPendingDirectCleanup(ownerScope, 32, cursor);
    cursor += batch.length;
    const confirmed: ProviderShareDirectCleanupTarget[] = [];
    for (let index = 0; index < batch.length; index += 4) {
      check();
      await Promise.allSettled(batch.slice(index, index + 4).map(async target => {
        if (!target.pendingId) return;
        check();
        if (await effects.forgetDirect({ ...target, pendingId: target.pendingId }, check, input.signal)) {
          check();
          confirmed.push(target);
        }
      }));
    }
    check();
    if (confirmed.length) {
      await write(() => complete() === shares, async assertWritable => {
        const store = input.openUsage(assertWritable);
        for (const target of confirmed) {
          assertWritable();
          await store.acknowledgeDirectCleanup(target);
        }
        assertWritable();
        usage = store;
      });
    }
    return usage.listPendingDirectCleanup(ownerScope, 1).length > 0;
  }

  async function settle(complete: () => readonly ProviderShareOwned[] | null) {
    await drain();
    checkCurrent();
    if (failed) throw new Error('Share controller revocation failed');
    const shares = complete();
    if (!reconcilePending || !shares) return;
    const roster = new Map(shares.map(share => [share.shareId, new Set(share.members.map(member => member.memberId))]));
    const missing = (peer: string) => {
      const parsed = parseProviderSharePeer(peer);
      if (parsed?.role !== 'guest') return false;
      const members = roster.get(parsed.shareId);
      return !!members && !members.has(parsed.memberId);
    };
    await write(() => complete() === shares, async check => {
      await effects.abortControllers(missing);
      check();
      await effects.purgeControllers(missing, true, check);
      check();
      await effects.pruneReshares(row => !roster.get(row.shareId)?.has(row.memberId), check);
      check();
      await effects.reconcileLinked(roster, check);
    });
    reconcilePending = false;
  }

  const ready = () => !failed && !reconcilePending && !!usage;
  return { events, settle, retryDirectCleanup, drain, ready, usage: () => (ready() ? usage ?? null : null) };
}
