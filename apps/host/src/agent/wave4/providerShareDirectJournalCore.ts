import { providerShareGuestPeer, type RemoteAgentRequest } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type {
  ProviderShareDirectReceiptRoute as Route, ProviderShareDirectTaskIdentity as Task, ProviderShareUsageStore as Store,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createShareLifecycleCore } from './providerShareLifecycleCore.js';
import type { ShareMemberEffects } from './providerShareMembershipCore.js';
import { createShareDirectQueue, directPairKey, directTaskKey } from './providerShareDirectQueueCore.js';

type Check = () => void;
type Receipt = Extract<RemoteAgentRequest, { op: 'direct-usage' }>;
type Forget = Extract<RemoteAgentRequest, { op: 'forget' }>;
type Guard = { check: Check; signal: AbortSignal };
type Lease = Pick<Route, 'generation' | 'expiresAt' | 'linkedShareAgentNet' | 'delegationSource'> & {
  settleRegistration(saved: boolean): void;
};

export interface ShareDirectJournalScope {
  ownerScope: string;
  ownerDeviceId: string;
  access: Pick<ProviderShareAccessPort, 'guestAccess' | 'modelAllowed'>;
  lifecycle: Pick<ReturnType<typeof createShareLifecycleCore>, 'captureExecutionGuest' | 'complete'>;
  signal: AbortSignal;
  captureOwner(): Check;
  captureWritable(): Check;
  policyRevision(): number;
  executorAllowed(deviceId: string): boolean;
  targetAllowed(route: Readonly<Route>): boolean;
  standbyLimit(route: Readonly<Route>): number | null | undefined;
  withWriter: ShareMemberEffects['withWriter'];
  openUsage(transactionCheck: Check): Store;
  transport: {
    forget(device: string, request: Forget, guard: Guard): Promise<boolean>;
    renew(previous: Readonly<Route>, guard: Guard): Promise<Lease>;
    grant(route: Readonly<Route>, cleanupEpoch: number, guard: Guard): Promise<void>;
    disarm(route: Readonly<Route>, guard: Guard): Promise<void>;
    revoke(route: Readonly<Route>, guard: Guard): Promise<void>;
    revokePair(route: Readonly<Route>, guard: Guard): Promise<void>;
  };
}

function requireCurrent(value: unknown): asserts value {
  if (!value) throw new Error('Direct share scope or permission expired');
}

const sameTask = (a: Task, b: Task) => directTaskKey(a) === directTaskKey(b);
const sameExecutor = (a: Route, b: Route) => sameTask(a, b) && a.executorDeviceId === b.executorDeviceId;
const sameRoute = (a: Route, b: Route) => sameExecutor(a, b) && a.generation === b.generation;

function committed(store: Store, route: Route) {
  if (route.committedAt === undefined) return false;
  if (route.standbyOnly) return true;
  const location = store.findDirectTaskLocation(route);
  return location?.generation === route.generation && location.providerId === route.providerId &&
    location.executorDeviceId === route.executorDeviceId && location.executorProviderId === route.executorProviderId &&
    location.agentKind === route.agentKind && location.model === route.model && location.memberKey === route.memberKey;
}

export function createShareDirectJournalCore(scope: ShareDirectJournalScope) {
  const { ownerScope, ownerDeviceId, signal, transport, access, lifecycle } = scope;
  const queue = createShareDirectQueue();
  const retry = new Map<string, { failures: number; after: number }>();
  const unregistered = new Map<string, { route: Route; owner: Check }>();
  const disarmed = new Set<string>();
  const generationKey = (route: Route) => JSON.stringify([directTaskKey(route), route.executorDeviceId, route.generation]);
  let reconciling: Promise<void> | undefined;

  function capture() {
    const owner = scope.captureOwner();
    const writable = scope.captureWritable();
    const revision = scope.policyRevision();
    const current = () => {
      signal.throwIfAborted();
      owner();
      requireCurrent(ownerScope && ownerDeviceId && scope.ownerScope === ownerScope && scope.ownerDeviceId === ownerDeviceId &&
        scope.transport === transport && scope.access === access && scope.lifecycle === lifecycle &&
        Number.isSafeInteger(revision) && scope.policyRevision() === revision);
    };
    const check = () => { current(); writable(); };
    check();
    return { check, current, signal };
  }

  async function transaction<T>(guard: ReturnType<typeof capture>,
    work: (store: Store, check: Check) => Promise<T>) {
    let done: { result: T } | undefined;
    guard.check();
    await scope.withWriter(async writable => {
      let active = true;
      const check = () => {
        requireCurrent(active);
        guard.check();
        writable();
      };
      try {
        check();
        const store = scope.openUsage(check);
        await store.preload();
        check();
        done = { result: await work(store, check) };
      } finally {
        active = false;
      }
    });
    guard.current();
    requireCurrent(done);
    return done.result;
  }

  const rows = (store: Store) => store.listActiveDirectReceiptRoutes(ownerScope)
    .filter(route => route.ownerDeviceId === ownerDeviceId)
    .map(route => {
      if (!route.standbyOnly && disarmed.has(generationKey(route))) delete route.standbyLimit;
      return route;
    });

  function allowed(route: Route, store: Store) {
    if (route.ownerScope !== ownerScope || route.ownerDeviceId !== ownerDeviceId || !route.memberJoinedAt ||
        route.expiresAt <= Date.now() || !scope.executorAllowed(route.executorDeviceId) ||
        store.pendingDirectCleanupFor(ownerScope, route) || !store.memberGenerationReady(route, route.memberJoinedAt)) return false;
    const peer = providerShareGuestPeer(route.shareId, route.memberId, route.guestDeviceId);
    const guest = access.guestAccess(peer);
    return guest?.shareId === route.shareId && guest.memberId === route.memberId && guest.providerId === route.providerId &&
      access.modelAllowed?.(peer, route.providerId, route.model) === true && scope.targetAllowed(route) &&
      (!route.standbyOnly || (route.standbyLimit !== undefined && route.standbyLimit === scope.standbyLimit(route)));
  }

  async function usage(controller: string, request: Receipt) {
    const guard = capture();
    const receipt = structuredClone(request);
    const assertExecutor = () => {
      guard.check();
      requireCurrent(controller && scope.executorAllowed(controller));
    };
    assertExecutor();
    await transaction({ ...guard, check: assertExecutor }, async (store, check) => {
      check();
      if (await store.recordDirectReceipt(ownerScope, ownerDeviceId, controller, receipt)) {
        check();
        assertExecutor();
        await store.flush();
      }
    });
    requireCurrent(scope.executorAllowed(controller));
  }

  const forgetDirect: ShareMemberEffects['forgetDirect'] = async (target, roster, abort) => {
    const guard = capture();
    const row = { ...target };
    const check = () => {
      guard.check();
      roster();
      abort.throwIfAborted();
      requireCurrent(row.ownerScope === ownerScope && row.pendingId && row.executorDeviceId);
    };
    check();
    const current = () => transaction(guard, async store => {
      check();
      const pending = store.pendingDirectCleanupFor(ownerScope, row);
      return pending?.pendingId === row.pendingId && pending.cleanupEpoch === row.cleanupEpoch;
    });
    return queue.pair({ ...row, ownerDeviceId }, async () => {
      if (!await current()) return false;
      check();
      const ok = await transport.forget(row.executorDeviceId, { op: 'forget', directGuest: {
        shareId: row.shareId, memberId: row.memberId, guestDeviceId: row.guestDeviceId,
        forgetId: row.pendingId, cleanupEpoch: row.cleanupEpoch,
      } }, { check, signal: AbortSignal.any([signal, abort]) });
      check();
      return ok === true && current();
    });
  };

  async function restore(identity: Task) {
    const guard = capture();
    const task = { ...identity };
    requireCurrent(task.ownerScope === ownerScope && task.ownerDeviceId === ownerDeviceId);
    const result = await queue.task(task, () => transaction(guard, async store => {
      const last = rows(store).filter(row => sameTask(row, task)).at(-1);
      if (!last || !committed(store, last) || !allowed(last, store)) return null;
      const peer = providerShareGuestPeer(last.shareId, last.memberId, last.guestDeviceId);
      return { last, guest: lifecycle.captureExecutionGuest(peer) };
    }));
    guard.current();
    if (!result) return null;
    const { guest, last } = result;
    const store = scope.openUsage(() => { throw new Error('Read-only direct restore'); });
    const latest = rows(store).filter(row => sameTask(row, task)).at(-1);
    if (!latest || !sameRoute(latest, last) || latest.memberJoinedAt !== last.memberJoinedAt ||
        !committed(store, latest) || !allowed(latest, store)) return null;
    guest.assertCurrent();
    guard.current();
    return latest;
  }

  async function revoke(group: Route[], initial: Route, guard: ReturnType<typeof capture>) {
    const retiring = new Set(group.map(generationKey));
    const sibling = await transaction(guard, async store => {
      requireCurrent(lifecycle.complete());
      return rows(store).some(other => directPairKey(other) === directPairKey(initial) &&
        !retiring.has(generationKey(other)) &&
        committed(store, other) && allowed(other, store));
    });
    const results = await Promise.allSettled([
      (async () => {
        const failed: unknown[] = [];
        for (const old of group) {
          guard.check();
          try { await transport.revoke(old, guard); }
          catch (error) { failed.push(error); }
        }
        if (failed.length) throw failed[0];
      })(),
      (async () => {
        if (sibling) return;
        guard.check();
        await transport.revokePair(initial, guard);
      })(),
    ]);
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function withdrawUnregistered(key: string, guard: ReturnType<typeof capture>) {
    const pending = unregistered.get(key);
    if (!pending) return;
    const { route, owner } = pending;
    if (!Number.isFinite(route.expiresAt) || route.expiresAt > Date.now()) {
      const check = () => { guard.check(); owner(); };
      const pin = { ...guard, check };
      const protectedPair = await transaction(pin, async store => {
        requireCurrent(lifecycle.complete());
        return rows(store).some(row => directPairKey(row) === directPairKey(route) &&
          committed(store, row) && allowed(row, store));
      });
      if (protectedPair) return;
      check();
      await transport.revokePair(route, pin);
    }
    unregistered.delete(key);
  }

  async function recover(previous: Route, provisional: Route, guard: ReturnType<typeof capture>) {
    const peer = providerShareGuestPeer(previous.shareId, previous.memberId, previous.guestDeviceId);
    const guest = lifecycle.captureExecutionGuest(peer);
    const check = () => {
      guard.check();
      guest.assertCurrent();
      requireCurrent(scope.executorAllowed(previous.executorDeviceId) && scope.targetAllowed(previous) &&
        access.modelAllowed?.(peer, previous.providerId, previous.model));
    };
    const pin = { ...guard, check };
    check();
    requireCurrent(unregistered.size < 512);
    const owner = scope.captureOwner();
    const lease = await transport.renew(previous, pin);
    const next: Route = {
      ...previous, generation: lease.generation, expiresAt: lease.expiresAt,
      delegationSource: lease.delegationSource,
      linkedShareAgentNet: lease.linkedShareAgentNet, createdAt: undefined, committedAt: undefined,
    };
    const key = generationKey(next);
    const fresh = lease.generation && lease.generation !== previous.generation &&
      lease.generation !== provisional.generation && !unregistered.has(key);
    let registered = false;
    let epoch: number;
    try {
      check();
      requireCurrent(typeof lease.settleRegistration === 'function');
      requireCurrent(fresh && Number.isFinite(next.expiresAt) && next.expiresAt > Date.now());
      if (next.standbyLimit !== scope.standbyLimit(next)) {
        requireCurrent(!next.standbyOnly);
        delete next.standbyLimit;
      }
      epoch = await transaction(pin, async store => {
        const task = rows(store).filter(r => sameTask(r, next));
        requireCurrent(task.at(-1)?.generation === provisional.generation &&
          task.some(r => sameRoute(r, previous)) && allowed(previous, store) && allowed(next, store));
        const cleanupEpoch = await store.registerDirectReceiptRoute(next);
        registered = true;
        return cleanupEpoch;
      });
    } catch (error) {
      if (typeof lease.settleRegistration === 'function') lease.settleRegistration(registered);
      else if (!registered && fresh) {
        unregistered.set(key, { route: next, owner });
        await withdrawUnregistered(key, guard);
      }
      throw error;
    }
    lease.settleRegistration(true);
    const admit = () => {
      check();
      requireCurrent(next.expiresAt > Date.now() && scope.targetAllowed(next) &&
        (next.standbyLimit === undefined || next.standbyLimit === scope.standbyLimit(next)));
    };
    const grantGuard = { ...guard, check: admit };
    let sent = false;
    let committing = false;
    try {
      admit();
      sent = true;
      await transport.grant(next, epoch, grantGuard);
      admit();
      committing = true;
      await transaction(grantGuard, async store => {
        const task = rows(store).filter(r => sameTask(r, next));
        requireCurrent(task.at(-1)?.generation === next.generation && allowed(next, store));
        await store.commitDirectReceiptRoute(next);
      });
      check();
    } catch (error) {
      guard.check();
      if (committing && await transaction(guard, async store =>
        rows(store).some(r => sameRoute(r, next) && r.committedAt !== undefined))) throw error;
      await revoke(sent ? [next] : [], next, guard);
      await transaction(guard, async store => store.markDirectReceiptRouteRevoked(next));
      throw error;
    }
    return next;
  }

  async function reconcileOne(initial: Route, guard: ReturnType<typeof capture>) {
    const state = await transaction(guard, async store => {
      requireCurrent(lifecycle.complete());
      const active = rows(store);
      const group = active.filter(r => sameExecutor(r, initial));
      const last = group.at(-1);
      if (!last || !sameRoute(last, initial)) return null;
      const task = active.filter(r => sameTask(r, last));
      const latest = task.at(-1);
      const previous = group.filter(r => committed(store, r) && allowed(r, store)).at(-1);
      const retained = latest === last || (latest?.committedAt === undefined &&
        task.filter(row => row.committedAt !== undefined).at(-1) === last);
      return { group, current: retained && committed(store, last) && allowed(last, store),
        repair: latest === last && last.committedAt === undefined && previous };
    });
    if (!state) return;
    const { group, repair, current } = state;
    guard.check();
    if (repair) {
      for (const pending of group) {
        if (pending.committedAt !== undefined) continue;
        guard.check();
        await transport.revoke(pending, guard);
      }
      await recover(repair, initial, guard);
    } else if (current) {
      if (initial.standbyLimit !== undefined && initial.standbyLimit !== scope.standbyLimit(initial)) {
        await transport.disarm(initial, guard);
        disarmed.add(generationKey(initial));
      }
      group.pop();
    } else {
      await revoke(group, initial, guard);
    }
    if (group.length) await transaction(guard, async (store, check) => {
      for (const old of group) {
        check();
        await store.markDirectReceiptRouteRevoked(old);
      }
    });
  }

  async function sweep() {
    const guard = capture();
    requireCurrent([
      access?.modelAllowed, access?.guestAccess, lifecycle?.captureExecutionGuest, lifecycle?.complete,
      transport?.revoke, transport?.revokePair, transport?.grant, transport?.renew, transport?.disarm,
    ].every(port => typeof port === 'function'));
    if (!lifecycle.complete()) return;
    const failures: unknown[] = [];
    for (const [key, { route }] of unregistered) {
      guard.check();
      try {
        await queue.task(route, () => queue.pair(route, () => withdrawUnregistered(key, guard)));
      } catch (error) {
        guard.check();
        failures.push(error);
      }
    }
    const groups = await transaction(guard, async store => {
      const byExecutor = new Map<string, Route>();
      const duplicates = new Set<string>();
      const previous = new Map<string, Route>();
      const latest = new Map<string, Route>();
      const active = rows(store);
      const generations = new Set(active.map(generationKey));
      for (const key of disarmed) if (!generations.has(key)) disarmed.delete(key);
      for (const route of active) {
        const key = JSON.stringify([directTaskKey(route), route.executorDeviceId]);
        if (byExecutor.has(key)) duplicates.add(key);
        byExecutor.set(key, route);
        latest.set(directTaskKey(route), route);
        if (committed(store, route)) previous.set(key, route);
      }
      const work = new Map<string, Route>();
      for (const [key, route] of byExecutor) {
        const candidate = previous.get(key);
        const attempt = candidate && latest.get(directTaskKey(route)) === route && allowed(candidate, store)
          ? route.committedAt === undefined ? 'restore' : 'keep'
          : 'retire';
        if (attempt === 'keep' && !duplicates.has(key) &&
            (route.standbyLimit === undefined || route.standbyLimit === scope.standbyLimit(route))) continue;
        work.set(JSON.stringify([key, route.generation, attempt]), route);
      }
      return work;
    });
    for (const id of retry.keys()) if (!groups.has(id)) retry.delete(id);
    for (const [id, row] of groups) {
      guard.check();
      const last = retry.get(id);
      if (last && last.after > performance.now()) continue;
      try {
        await queue.task(row, () => queue.pair(row, () => reconcileOne(row, guard)));
        retry.delete(id);
      } catch (error) {
        guard.check();
        const count = Math.min((last?.failures ?? 0) + 1, 6);
        const retryAt = error && typeof error === 'object' && 'retryAt' in error ? error.retryAt : 0;
        const delay = Math.min(300_000, 15_000 * 2 ** (count - 1));
        retry.set(id, { failures: count, after: performance.now() + Math.max(
          delay + Math.floor(Math.random() * delay * 0.2),
          typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt - Date.now() : 0,
        ) });
        failures.push(error);
      }
    }
    guard.current();
    if (failures.length) throw new AggregateError(failures, 'Direct journal reconciliation incomplete');
  }

  function reconcile() {
    if (!reconciling) reconciling = sweep().finally(() => { reconciling = undefined; });
    return reconciling;
  }

  const operations = { scope, capture, transaction, rows, allowed, committed, revoke };
  return { queue, restore, reconcile, usage, forgetDirect, operations };
}

export type DirectJournal = Omit<ReturnType<typeof createShareDirectJournalCore>, 'usage' | 'forgetDirect'>;
