import { parseSubscriptionSessionAccountView } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import type { ProviderShareDirectTaskLocation as Location } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { DirectAllocation, DirectGuest } from './providerShareDirectAllocationCore.js';

type Context = ReturnType<DirectAllocation['state']['pin']>;
type Guard = Context['auth'];
type Choice = { kind: 'local' } | { kind: 'member'; deviceId: string; providerId: string; memberKey: string };
type Ticket = {
  at: number;
  token: string;
  current(): void;
  route: Location;
  confirmed: boolean;
  retryAccount: boolean;
};
type Delegation = Required<Pick<DirectGuest, 'prepareDelegatedOpen' | 'acceptDelegated' | 'beginDelegatedTurn' |
  'admitStandby' | 'releaseStandby' | 'delegate' | 'forget' | 'sessionAllowed' | 'sessionDelegated'>>;
type DelegationPorts = {
  [K in keyof Delegation]: K extends 'sessionAllowed' | 'sessionDelegated' ? Delegation[K] :
    (...args: [...Parameters<Delegation[K]>, Guard]) => ReturnType<Delegation[K]>;
};

export interface DirectSwitchPorts {
  delegation: DelegationPorts;
  account(controller: string, route: Readonly<Location>, guard: Guard): Promise<unknown>;
  plan(controller: string, route: Readonly<Location>, exclude: ReadonlySet<string>, guard: Guard): Promise<Choice | null>;
  available(kind: string): boolean;
  issue(controller: string, sessionId: string, exclude: ReadonlySet<string>, retryAccount: boolean): string | null;
}

const same = (a: Location, b: Location) => a.generation === b.generation && a.memberJoinedAt === b.memberJoinedAt &&
  a.providerId === b.providerId && a.executorDeviceId === b.executorDeviceId && a.model === b.model &&
  a.memberKey === b.memberKey && a.executorProviderId === b.executorProviderId && a.agentKind === b.agentKind;

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('Direct switch no longer authorized');
}

export function createShareDirectSwitchCore(allocation: DirectAllocation, ports: DirectSwitchPorts) {
  const { pin, journal, live, retire } = allocation.state;
  const { queue, operations: { scope, allowed, committed, transaction } } = journal;
  const issued = new Map<string, Ticket>();
  const recognized = new Map<string, number>();
  const attempts = new Map<string, number>();
  const pending = new Map<string, ReturnType<DirectGuest['switch']>>();
  const { signal, ownerScope, ownerDeviceId } = scope;
  const currentOwner = scope.captureOwner();
  const current = () => {
    signal.throwIfAborted();
    currentOwner();
    ensure(scope.ownerScope === ownerScope && scope.ownerDeviceId === ownerDeviceId);
  };
  const valid = (ticket: Ticket) => Date.now() - ticket.at < (ticket.confirmed ? 600_000 : 120_000);

  signal.addEventListener('abort', () => {
    issued.clear();
    recognized.clear();
    attempts.clear();
  }, { once: true });

  function inspect(ctx: Context) {
    ctx.auth.check();
    const store = scope.openUsage(() => { throw new Error('Read-only direct switch'); });
    const { location, active, last } = ctx.read(store);
    const cached = live.get(ctx.key)?.route;
    if (!location) {
      ensure(!last && !cached);
      return null;
    }
    ensure(!location.standbyOnly && location.memberJoinedAt === ctx.joinedAt);
    ensure(!cached || (cached.generation === location.generation && cached.executorDeviceId === location.executorDeviceId));
    ensure(!last || (!last.standbyOnly && committed(store, last) && last.memberJoinedAt === ctx.joinedAt));
    ensure(!active.some(row => row.committedAt === undefined && row.executorDeviceId !== location.executorDeviceId));
    ctx.model(location.model);
    const group = allocation.state.ports.group(ctx.providerId);
    ensure(group?.autoSwitch === true);
    const keys = group.active.filter(m => m.executorDeviceId === location.executorDeviceId).map(m => m.memberKey);
    const exclude = new Set(keys.length ? keys : [location.memberKey]);
    const current = !!last && allowed(last, store);
    ctx.auth.check();
    return { location, current, exclude };
  }

  async function account(controller: string, route: Location, guard: Guard) {
    const id = route.executorProviderId;
    if (id !== 'openai' && id !== 'anthropic') return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        ports.account(controller, route, guard),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
      ]);
      const view = parseSubscriptionSessionAccountView(result, id);
      return view?.state === 'bound'
        ? (view.account.blocked || view.account.paused) && view.account.switchAvailable === true &&
          (!view.replacementProviderId || view.replacementProviderId === id)
        : view?.state === 'unavailable' && view.routeProviderId === id && view.replacementProviderId === id;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function offer(ctx: Context, controller: string, generation: string): ReturnType<DirectGuest['switch']> {
    const { auth, task, key } = ctx;
    const target = inspect(ctx);
    ensure(target && target.location.generation === generation);
    const route = Object.freeze({ ...target.location });
    const recheck = () => {
      const latest = inspect(ctx);
      ensure(latest && same(latest.location, route) && (!target.current || latest.current));
      ensure(latest.exclude.size === target.exclude.size && [...latest.exclude].every(k => target.exclude.has(k)));
      return latest;
    };
    const guard = { ...auth, check() { recheck(); } };
    for (const [token, until] of recognized) if (until <= Date.now()) recognized.delete(token);
    for (const [k, ticket] of issued) if (!valid(ticket)) issued.delete(k);
    const prior = issued.get(key);
    if (prior && !prior.confirmed && (!prior.retryAccount || target.current) && same(prior.route, route)) {
      try {
        prior.current();
        return { token: prior.token, generation: route.generation };
      } catch {
        issued.delete(key);
      }
    }
    for (const [k, at] of attempts) if (Date.now() - at >= 120_000) attempts.delete(k);
    const last = attempts.get(key);
    ensure(last === undefined || Date.now() - last >= 10_000);
    if (attempts.size >= 512) attempts.delete(attempts.keys().next().value!);
    attempts.set(key, Date.now());
    const retry = target.current && await account(controller, route, guard);
    const plan = async (exclude: ReadonlySet<string>) => {
      recheck();
      const choice = await ports.plan(controller, route, new Set(exclude), guard);
      recheck();
      return choice;
    };
    const issue = async (retryAccount: boolean) => {
      recheck();
      const issueBy = await transaction(auth, store => store.protectDirectTaskSwitch(task, route.generation));
      recheck();
      ensure(Date.now() < issueBy);
      ensure(recognized.size < 512);
      const token = ports.issue(controller, task.sessionId, new Set(target.exclude), retryAccount);
      if (!token) return;
      recognized.set(token, Date.now() + 600_000);
      auth.current();
      issued.set(key, { route, token, at: Date.now(), confirmed: false, retryAccount, current: auth.current });
      return { token, generation: route.generation };
    };
    let next = await plan(retry ? new Set() : target.exclude);
    if (retry && next?.kind === 'member' && next.deviceId === route.executorDeviceId) {
      if (next.providerId === route.executorProviderId) {
        const token = await issue(true);
        if (token) return token;
      }
      next = await plan(target.exclude);
    }
    ensure(next && (next.kind === 'local' ? ports.available(route.agentKind) :
      next.kind === 'member' && next.deviceId !== route.executorDeviceId && !target.exclude.has(next.memberKey) &&
      allocation.state.ports.group(ctx.providerId)?.active.some(m => m.memberKey === next.memberKey &&
        m.executorDeviceId === next.deviceId && m.executorProviderId === next.providerId)));
    return await issue(false) ?? {};
  }

  const requestSwitch: DirectGuest['switch'] = async (controller, { sessionId, generation }) => {
    try {
      current();
      const ctx = pin(controller, sessionId);
      const { key } = ctx;
      const previous = pending.get(key);
      if (!previous && pending.size >= 32) return {};
      let releaseLocation: (() => void) | null = null;
      const work = previous ?? queue.task(ctx.task, async () => {
        try {
          const reservedGeneration = await transaction(ctx.auth, async store => {
            const { location } = ctx.read(store);
            ensure(location && (generation === undefined || location.generation === generation));
            releaseLocation = await store.reserveDirectTaskLocation(location);
            ensure(releaseLocation);
            return location.generation;
          });
          return await offer(ctx, controller, reservedGeneration);
        } finally {
          releaseLocation?.();
        }
      });
      pending.set(key, work);
      try {
        const result = await work;
        ctx.auth.current();
        if (generation !== undefined && generation !== result.generation) return {};
        return result;
      } finally {
        if (pending.get(key) === work) pending.delete(key);
      }
    } catch {
      return {};
    }
  };

  const switched: DirectGuest['switched'] = async (controller, sessionId, token) => {
    current();
    const ctx = pin(controller, sessionId);
    return queue.task(ctx.task, async () => {
      const ticket = issued.get(ctx.key);
      if (!ticket || ticket.token !== token) {
        ensure(!recognized.has(token));
        return false;
      }
      ticket.current();
      await transaction(ctx.auth, async store => ctx.read(store));
      const target = inspect(ctx);
      if (!target) return ticket.confirmed && valid(ticket);
      ensure(!ticket.confirmed && !(ticket.retryAccount && !target.current) &&
        same(ticket.route, target.location) && valid(ticket));
      ticket.current();
      ensure(await retire(ctx, ticket.route.generation, true));
      ticket.confirmed = true;
      attempts.delete(ctx.key);
      ctx.auth.current();
      return true;
    });
  };

  const delegated = ports.delegation;
  const session = (controller: string, id: string, delegatedOnly: boolean, kind?: Parameters<DirectGuest['sessionAllowed']>[2]) => {
    try {
      current();
      const local = !delegatedOnly && !!scope.access.guestAccess(controller);
      const accepted = local || (delegatedOnly ? delegated.sessionDelegated(controller, id) :
        delegated.sessionAllowed(controller, id, kind));
      current();
      return accepted === true;
    } catch {
      return false;
    }
  };

  async function apply<T>(work: (guard: Guard) => Promise<T>) {
    current();
    const guard = journal.operations.capture();
    const result = await work(guard);
    guard.current();
    return result;
  }

  function sync(work: (guard: Guard) => boolean) {
    current();
    const guard = journal.operations.capture();
    const result = work(guard);
    guard.current();
    return result;
  }

  return {
    prepareDelegatedOpen: (controller, sessionId) => apply(guard => delegated.prepareDelegatedOpen(controller, sessionId, guard)),
    acceptDelegated: (controller, sessionId) => apply(guard => delegated.acceptDelegated(controller, sessionId, guard)),
    beginDelegatedTurn: (controller, id, run, complete) =>
      apply(guard => delegated.beginDelegatedTurn(controller, id, run, complete, guard)),
    admitStandby: (controller, request) => apply(guard => delegated.admitStandby(controller, request, guard)),
    releaseStandby: (controller, request) => sync(guard => delegated.releaseStandby(controller, request, guard)),
    delegate: (controller, request) => apply(guard => delegated.delegate(controller, request, guard)),
    forget: (device, guest, epoch, confirmed) => sync(guard => delegated.forget(device, guest, epoch, confirmed, guard)),
    ownerScope() { current(); return ownerScope; },
    switch: requestSwitch,
    switched,
    sessionAllowed: (controller, id, kind) => session(controller, id, false, kind),
    sessionDelegated: (controller, id) => session(controller, id, true),
  } satisfies Delegation & Pick<DirectGuest, 'ownerScope' | 'switch' | 'switched' | 'sessionAllowed' | 'sessionDelegated'>;
}
