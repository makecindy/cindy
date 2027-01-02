import { parseProviderSharePeer, type RemoteAgentRequest } from '@cindy/device-link';
import {
  sharedTaskFailureReason, sharedTaskRecoveryError, sharedTaskRecoveryReason,
  type SharedTaskRecoveryReason, type SharedTaskRecoveryStage,
} from '../../../../desktop/src/shared/sharedTaskRecovery.js';
import type {
  ProviderShareDirectReceiptRoute as Route, ProviderShareDirectTaskIdentity as Task,
  ProviderShareUsageStore as Store,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { RemoteAgentHostDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import type { DirectJournal } from './providerShareDirectJournalCore.js';
import { directTaskKey } from './providerShareDirectQueueCore.js';

type Allocation = Extract<RemoteAgentRequest, { op: 'allocate' | 'standby-prepare' }>;
type Load = { release(): void; setRunning(value: boolean): void };
type Choice = Pick<Route, 'executorDeviceId' | 'executorProviderId' | 'memberKey'>;
type Guard = ReturnType<DirectJournal['operations']['capture']>;
type Caps = { directGuestExecution?: boolean; guestRelay?: boolean; directGuestStandby?: boolean;
  linkedShareExecutor?: boolean; subscriptionFastPolicyCache?: boolean };
type Lease = Pick<Route, 'generation' | 'expiresAt' | 'linkedShareAgentNet' | 'delegationSource'> & {
  settleRegistration?(saved: boolean): void;
};
type Live = { route: Route; load: Load; at: number };

export type DirectGuest = NonNullable<RemoteAgentHostDeps['directGuestExecution']>;
export interface DirectAllocationPorts {
  delegated(controller: string, providerId: string, model: string): boolean;
  group(providerId: string): { autoSwitch?: boolean; active: readonly Choice[] } | null;
  sharing(shareId: string, linked: boolean): boolean;
  plan(providerId: string, request: Readonly<Allocation>, exclude: ReadonlySet<string>, reserve: boolean,
    guard: Guard): Promise<(Choice & { sameAccount: boolean; load?: Load }) | null>;
  track(providerId: string, memberKey: string): Load;
  caps(deviceId: string, guard: Guard): Promise<Caps>;
  authorize(task: Readonly<Task & Choice>, linked: boolean, guard: Guard): Promise<Lease>;
  verify(route: Readonly<Route>, guard: Guard): Promise<void>;
  bindPolicy(route: Readonly<Route>, cached: boolean, guard: Guard): Promise<void>;
  temporary(error: unknown): boolean;
}

function requireAccess(value: unknown, reason: SharedTaskRecoveryReason = 'denied'): asserts value {
  if (!value) throw sharedTaskRecoveryError('authorization', reason);
}

const sameTarget = (a: Choice, b: Choice) => a.executorDeviceId === b.executorDeviceId &&
  a.executorProviderId === b.executorProviderId && a.memberKey === b.memberKey;
const maxima = { routes: 4096, standby: 512, perExecutor: 128, preparations: 16 };

export function createShareDirectAllocationCore(journal: DirectJournal, ports: DirectAllocationPorts,
  limits: Partial<typeof maxima> = {}) {
  const { queue, operations } = journal;
  const { capture, transaction, rows, allowed, committed, scope, revoke } = operations;
  const { ownerScope, ownerDeviceId } = scope;
  const live = new Map<string, Live>();
  const retired = new Map<string, Route[]>();
  const reserved = new Map<string, { standby: boolean; device?: string }>();
  const limit = (kind: keyof typeof maxima) => Math.min(maxima[kind], limits[kind] ?? maxima[kind]);
  const routes = (store: Store, key: string) => rows(store).filter(r => directTaskKey(r) === key);

  function pin(controller: string, sessionId: string) {
    const guard = capture();
    const peer = parseProviderSharePeer(controller);
    requireAccess(peer?.role === 'guest' && peer.deviceId !== ownerDeviceId && sessionId);
    const guest = scope.lifecycle.captureExecutionGuest(controller);
    const { memberId, shareId, providerId } = guest.access;
    requireAccess(peer.memberId === memberId && peer.shareId === shareId);
    const task = { ownerScope, ownerDeviceId, shareId, memberId, guestDeviceId: peer.deviceId, sessionId };
    const key = directTaskKey(task);
    const joinedAt = scope.lifecycle.complete()?.find(row => row.shareId === shareId &&
      row.hostDeviceId === ownerDeviceId && row.providerId === providerId)?.members
      .find(member => member.memberId === memberId && member.status === 'active')?.joinedAt;
    requireAccess(joinedAt, 'authorization');
    const current = () => {
      guard.current();
      guest.assertCurrent();
      requireAccess(scope.executorAllowed(peer.deviceId));
      const access = scope.access.guestAccess(controller);
      requireAccess(access?.shareId === shareId && access.memberId === memberId && access.providerId === providerId);
    };
    const check = () => { guard.check(); current(); };
    const auth = { ...guard, current, check };
    const read = (store: Store) => {
      current();
      requireAccess(store.memberGenerationReady(task, joinedAt), 'authorization');
      const location = store.findDirectTaskLocation(task);
      requireAccess(!location || (location.providerId === providerId &&
        !store.pendingDirectCleanupFor(ownerScope, location)), 'history');
      const active = routes(store, key);
      const last = active.at(-1);
      return { location, active, last };
    };
    const model = (name: string, onPolicy?: (delegable: boolean) => void) => {
      current();
      requireAccess(scope.access.modelAllowed?.(controller, providerId, name), 'model');
      const delegable = ports.delegated(controller, providerId, name);
      onPolicy?.(delegable);
      requireAccess(delegable, 'policy');
    };
    check();
    return { key, task, guard, auth, providerId, joinedAt, read, model };
  }

  function drop(key: string) {
    const old = live.get(key);
    live.delete(key);
    old?.load.release();
  }

  function expire() {
    for (const [key, entry] of live) {
      if (entry.route.expiresAt <= Date.now()) drop(key);
    }
  }

  function prune() {
    const guard = capture();
    const store = scope.openUsage(() => { throw new Error('Read-only direct sweep'); });
    const latest = new Map(rows(store).map(r => [directTaskKey(r), r]));
    guard.check();
    for (const [key, entry] of live) {
      const route = latest.get(key);
      if (!route || route.generation !== entry.route.generation || !committed(store, route) || !allowed(route, store)) {
        drop(key);
      } else if (Date.now() - entry.at > 150_000) entry.load.setRunning(false);
    }
  }

  function stop() {
    retired.clear();
    for (const key of live.keys()) drop(key);
  }

  scope.signal.addEventListener('abort', stop, { once: true });

  function retain(route: Route, load?: Load) {
    const key = directTaskKey(route);
    const old = live.get(key);
    if (old && sameTarget(old.route, route) && old.route.providerId === route.providerId &&
      old.route.model === route.model && old.route.agentKind === route.agentKind &&
      old.route.memberJoinedAt === route.memberJoinedAt) {
      old.route = route;
      load?.release();
      return old;
    }
    drop(key);
    const entry = { route, load: load ?? ports.track(route.providerId, route.memberKey), at: Date.now() };
    live.set(key, entry);
    entry.load.setRunning(false);
    return entry;
  }

  function capacity(store: Store) {
    const slots = new Map(reserved);
    for (const row of rows(store)) {
      if (row.committedAt !== undefined) slots.set(directTaskKey(row),
        { standby: !!row.standbyOnly, device: row.executorDeviceId });
    }
    const waiting = [...slots.values()].filter(slot => slot.standby);
    return {
      slots, waiting,
      full: (device: string) => waiting.filter(slot => slot.device === device).length >= limit('perExecutor'),
    };
  }

  type Context = ReturnType<typeof pin>;
  const locate: DirectGuest['locate'] = async (controller, { sessionId }) => {
    const ctx = pin(controller, sessionId);
    const location = await queue.task(ctx.task, () =>
      transaction(ctx.auth, async store => ctx.read(store).location));
    ctx.auth.current();
    return location ? { deviceId: location.executorDeviceId } : null;
  };

  async function notify(group: Route[], guard: Guard) {
    const latest = group.at(-1)!;
    const id = JSON.stringify([directTaskKey(latest), latest.executorDeviceId, latest.generation]);
    try {
      await revoke(group, latest, guard);
      retired.delete(id);
    } catch {
      guard.current();
      if (retired.size >= maxima.routes) retired.delete(retired.keys().next().value!);
      retired.set(id, group);
    }
  }

  async function retryRetired() {
    const guard = capture();
    for (const [id, group] of [...retired]) {
      const latest = group.at(-1)!;
      if (latest.expiresAt <= Date.now()) {
        retired.delete(id);
        continue;
      }
      await queue.task(latest, () => queue.pair(latest, async () => {
        if (retired.get(id) !== group) return;
        guard.check();
        await notify(group, guard);
      }));
    }
  }

  async function retire(ctx: Context, generation: string, relay: boolean) {
    const { task, key, auth, read } = ctx;
    const before = await transaction(auth, async store => read(store));
    if (before.last && (before.last.committedAt === undefined || before.last.generation !== generation)) return false;
    if (relay ? before.location?.generation !== generation : !before.last) return false;
    const groups = new Map<string, Route[]>();
    for (const row of before.active) {
      const group = groups.get(row.executorDeviceId) ?? [];
      group.push(row);
      groups.set(row.executorDeviceId, group);
    }
    for (const group of groups.values()) {
      await queue.pair(group.at(-1)!, async () => {
        await transaction(auth, async (store, check) => {
          const { active } = read(store);
          for (const row of group) {
            check();
            if (active.some(r => r.generation === row.generation && sameTarget(r, row))) {
              await store.markDirectReceiptRouteRevoked(row);
            }
          }
        });
        drop(key);
        await notify(group, auth);
      });
    }
    if (relay) await transaction(auth, async store => {
      requireAccess(read(store).location?.generation === generation, 'history');
      requireAccess(await store.markDirectTaskRelayed(task, generation), 'history');
    });
    drop(key);
    auth.current();
    return true;
  }

  const release: DirectGuest['release'] = async (controller, { sessionId, generation }) => {
    const ctx = pin(controller, sessionId);
    await queue.task(ctx.task, () => retire(ctx, generation, false));
    ctx.auth.current();
  };

  const acceptRelay: DirectGuest['acceptRelay'] = async (controller, sessionId, hasNativeHistory) => {
    const ctx = pin(controller, sessionId);
    let releaseLocation: (() => void) | null = null;
    await queue.task(ctx.task, async () => {
      try {
        const location = await transaction(ctx.auth, async store => {
          const { location } = ctx.read(store);
          if (!location) return null;
          requireAccess(!hasNativeHistory, 'history');
          releaseLocation = await store.reserveDirectTaskLocation(location);
          requireAccess(releaseLocation, 'history');
          return location;
        });
        if (location) requireAccess(await retire(ctx, location.generation, true), 'history');
      } finally {
        releaseLocation?.();
      }
    });
    ctx.auth.current();
  };

  const status: DirectGuest['status'] = (controller, request) => {
    const ctx = pin(controller, request.sessionId);
    const store = scope.openUsage(() => { throw new Error('Read-only direct status'); });
    const { last } = ctx.read(store);
    if (!last || last.standbyOnly || !committed(store, last) || !allowed(last, store) ||
        (request.generation !== undefined && last.generation !== request.generation)) return;
    ctx.model(last.model);
    ctx.auth.check();
    expire();
    if (!live.has(ctx.key) && live.size >= limit('routes')) return;
    const entry = retain(last);
    entry.load.setRunning(request.running);
    entry.at = Date.now();
  };

  const allocate: DirectGuest['allocate'] = async (controller, input, onPolicy) => {
    const request = structuredClone(input);
    const preparing = request.op === 'standby-prepare';
    const requested = request.op === 'allocate' ? request.preferredExecutorDeviceId : undefined;
    const retryStandby = request.op === 'allocate' && request.prepareStandby;
    const unavailable = (reason: SharedTaskRecoveryReason, stage: SharedTaskRecoveryStage = 'allocation'): null => {
      if (requested) throw sharedTaskRecoveryError(stage, reason);
      return null;
    };
    let stage: SharedTaskRecoveryStage = 'allocation';
    try {
      const ctx = pin(controller, request.sessionId);
      const { auth, task, key, providerId, joinedAt, guard } = ctx;
      const model = () => ctx.model(request.model);
      let releaseLocation: (() => void) | null = null;
      const run = async () => {
        ctx.model(request.model, onPolicy);
        expire();
        const start = await transaction(auth, async store => {
          const { location, last } = ctx.read(store);
          if (last && (!committed(store, last) || last.standbyOnly)) return unavailable('history');
          if (preparing && location) return null;
          const { slots, waiting, full } = capacity(store);
          if (!slots.has(key) && slots.size >= limit('routes')) return unavailable('capacity');
          if (preparing && (waiting.length >= limit('standby') ||
              [...reserved.values()].filter(row => row.standby).length >= limit('preparations'))) return null;
          reserved.set(key, { standby: preparing });
          if (location) {
            releaseLocation = await store.reserveDirectTaskLocation(location);
            requireAccess(releaseLocation, 'history');
          }
          return { location, last, full };
        });
        if (!start) return null;
        const { location, last, full } = start;
        const preferred = location?.executorDeviceId ?? requested;
        const sharing = () => ports.sharing(task.shareId, !!request.linkedShareExecutor);
        const group = () => ports.group(providerId);
        if (location && (request.agentKind !== location.agentKind ||
          (requested && requested !== location.executorDeviceId))) return unavailable('history');
        if (preferred && !scope.executorAllowed(preferred)) return unavailable('denied');
        if (preparing && !sharing()) return null;
        const failures = new Set<string>();
        const eligible = (row: Choice) => !failures.has(row.executorDeviceId) &&
          (!preferred || preferred === row.executorDeviceId) &&
          (request.op !== 'standby-prepare' || (row.executorDeviceId !== request.excludeExecutorDeviceId &&
            !full(row.executorDeviceId)));
        const canPrepare = (except?: string) => retryStandby && sharing() &&
          group()?.active.some(row => row.executorDeviceId !== except);
        for (let attempt = 0; attempt < 3; attempt++) {
          auth.check();
          model();
          const candidates = group()?.active ?? [];
          if (location && !candidates.some(row => sameTarget(row, location))) return unavailable('history');
          if (!candidates.some(eligible)) return unavailable('history');
          const exclude = new Set(candidates.filter(row => !eligible(row)).map(row => row.memberKey));
          const selected = location
            ? { ...location, sameAccount: true, load: undefined }
            : await ports.plan(providerId, request, exclude, !preparing, auth);
          let load = selected?.load;
          let fallback = false;
          try {
            auth.check();
            model();
            if (!selected?.sameAccount || !eligible(selected) || !group()?.active.some(row => sameTarget(row, selected))) {
              if (!preferred && !attempt && canPrepare()) return { canPrepareStandby: true as const };
              return unavailable('history');
            }
            const { executorDeviceId, executorProviderId, memberKey } = selected;
            const target = { ...task, executorDeviceId, executorProviderId, memberKey };
            const current = () => {
              model();
              requireAccess(scope.executorAllowed(executorDeviceId));
              requireAccess(group()?.active.some(row => sameTarget(row, target)), 'history');
              requireAccess(!preparing || sharing(), 'policy');
            };
            const check = () => { auth.check(); current(); };
            const bound = { ...auth, check, current };
            check();
            if (preparing) {
              const admitted = await transaction(bound, async store => {
                if (capacity(store).full(executorDeviceId)) return false;
                reserved.set(key, { standby: true, device: executorDeviceId });
                return true;
              });
              if (!admitted) return null;
            }
            stage = 'capability';
            check();
            fallback = true;
            const caps = await ports.caps(executorDeviceId, bound);
            fallback = false;
            check();
            if (!caps.directGuestExecution || !caps.guestRelay || (preparing && !caps.directGuestStandby)) {
              if (!preferred && canPrepare(executorDeviceId)) return { canPrepareStandby: true as const };
              return unavailable('unsupported', 'capability');
            }
            stage = 'authorization';
            return await queue.pair(target, async () => {
              const valid = (store: Store, expected?: string) => {
                const state = ctx.read(store);
                requireAccess(state.location?.generation === location?.generation &&
                  state.last?.generation === expected, 'history');
                requireAccess(!store.pendingDirectCleanupFor(ownerScope, target), 'authorization');
              };
              await transaction(bound, async store => valid(store, last?.generation));
              check();
              const linked = !!request.linkedShareExecutor && !!caps.linkedShareExecutor;
              let route: Route | undefined;
              let registration: Lease['settleRegistration'];
              let registered = false;
              let committing = false;
              let network = true;
              try {
                const lease = await ports.authorize(target, linked, bound);
                registration = lease.settleRegistration;
                requireAccess(lease.generation && lease.generation !== location?.generation &&
                  lease.expiresAt > Date.now() && (!lease.linkedShareAgentNet || linked), 'authorization');
                route = { ...target, model: request.model, providerId, agentKind: request.agentKind,
                  memberJoinedAt: joinedAt, generation: lease.generation, expiresAt: lease.expiresAt,
                  delegationSource: lease.delegationSource,
                  linkedShareAgentNet: lease.linkedShareAgentNet, standbyOnly: preparing ? true : undefined };
                const next = route;
                check();
                if (caps.directGuestStandby && sharing()) next.standbyLimit = scope.standbyLimit(next);
                requireAccess(!preparing || next.standbyLimit !== undefined, 'policy');
                requireAccess(scope.targetAllowed(next));
                network = false;
                const permitted = () => {
                  current();
                  requireAccess(next.expiresAt > Date.now() && scope.targetAllowed(next) &&
                    (next.standbyLimit === undefined || (sharing() && next.standbyLimit === scope.standbyLimit(next))));
                };
                const permission = { ...bound, current: permitted, check: () => { auth.check(); permitted(); } };
                const epoch = await transaction(permission, async store => {
                  valid(store, last?.generation);
                  const cleanupEpoch = await store.registerDirectReceiptRoute(next);
                  registered = true;
                  registration?.(true);
                  return cleanupEpoch;
                });
                permission.check();
                network = true;
                await ports.verify(next, permission);
                network = false;
                permission.check();
                await ports.bindPolicy(next, !!caps.subscriptionFastPolicyCache, permission);
                permission.check();
                fallback = true;
                await scope.transport.grant(next, epoch, permission);
                fallback = false;
                permission.check();
                committing = true;
                await transaction(permission, async store => {
                  valid(store, next.generation);
                  requireAccess(allowed(next, store));
                  await store.commitDirectReceiptRoute(next);
                });
                permitted();
                if (!preparing) {
                  retain(next, load);
                  load = undefined;
                }
                return { deviceId: executorDeviceId, generation: next.generation,
                  ...(next.linkedShareAgentNet ? { linkedShareExecutor: true as const } : {}),
                  ...(next.standbyLimit !== undefined ? { standby: true as const } : {}),
                  ...(canPrepare(executorDeviceId) ? { canPrepareStandby: true as const } : {}),
                  leaseDurationMs: Math.min(1_800_000, Math.floor(next.expiresAt - Date.now())) };
              } catch (error) {
                if (!registered) registration?.(false);
                const failed = route;
                if (failed) {
                  guard.check();
                  if (committing && await transaction(guard, async store =>
                    routes(store, key).some(r => r.generation === failed.generation && committed(store, r)))) throw error;
                  if (registered && last) throw error;
                  const retry = fallback;
                  fallback = false;
                  await revoke([failed], failed, guard);
                  if (registered) await transaction(guard, async store => store.markDirectReceiptRouteRevoked(failed));
                  fallback = retry;
                }
                check();
                if (network && retryStandby && !preferred && sharing() && ports.temporary(error)) {
                  return { standbyRetry: true as const };
                }
                throw error;
              }
            });
          } catch (error) {
            auth.check();
            if (!fallback || preferred || !selected || group()?.autoSwitch === false ||
              !['offline', 'timeout', 'relay', 'service'].includes(sharedTaskFailureReason(error))) throw error;
            failures.add(selected.executorDeviceId);
          } finally {
            load?.release();
          }
        }
        return null;
      };
      const result = await queue.task(task, async () => {
        try { return await run(); }
        finally {
          releaseLocation?.();
          reserved.delete(key);
        }
      });
      auth.current();
      model();
      return result;
    } catch (error) {
      if (requested) {
        if (error instanceof Error && sharedTaskRecoveryReason(error.message)) throw error;
        throw sharedTaskRecoveryError(stage, sharedTaskFailureReason(error), error);
      }
      return null;
    }
  };

  const direct = { allocate, locate, acceptRelay, status, release };
  return { direct, retryRetired, state: { pin, live, retire, journal, ports, prune, stop } };
}

export type DirectAllocation = ReturnType<typeof createShareDirectAllocationCore>;
