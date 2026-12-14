import { withConnectionRetryGuard } from '@cindy/im/connection-retry';
import { setTimeout as delay } from 'node:timers/promises';
import type { RegionalReceipt } from './regionalOwnershipCore.js';
import type { LiveInstance } from './shared/botImConnectionRuntimeCore.js';

type Round = Pick<RegionalReceipt, 'operationId' | 'epoch' | 'generation'>;
type Session = { turnRunner?: { hasActiveWork(): boolean }; disposeAllSessions(): Promise<void> };

export async function finishRegionalSessions(session: Session) {
  const deadline = performance.now() + 25_000;
  while (session.turnRunner?.hasActiveWork()) {
    if (performance.now() >= deadline) throw new Error('IM_SESSION_DRAIN_TIMEOUT');
    await delay(10);
  }
  await session.disposeAllSessions();
  if (session.turnRunner?.hasActiveWork()) throw new Error('IM_SESSION_STILL_ACTIVE');
}

export function createRegionalTeammateDrain(
  connections: () => LiveInstance[], release: (live: LiveInstance) => Promise<void>,
  pending: () => Promise<unknown>[] = () => [],
) {
  const jobs = new Set<Promise<unknown>>();
  let authority: (() => void) | undefined;
  let proof: Readonly<Round> | undefined;
  let draining: Promise<void> | undefined;

  function check() {
    if (draining) throw new Error('[PRECONDITION_FAILED] IM_TEAMMATES_FENCED');
    authority?.();
  }

  function guard<A extends unknown[], R>(action: (...args: A) => Promise<R>) {
    return (...args: A): Promise<R> => {
      if (!authority) return action(...args);
      try { check(); } catch (error) { return Promise.reject(error); }
      const job = Promise.resolve().then(() => { check(); return action(...args); });
      jobs.add(job);
      const done = () => jobs.delete(job);
      void job.then(done, done);
      return job;
    };
  }

  async function closeAll(inbound: () => Promise<unknown>[]) {
    const waiting = () => [...jobs, ...pending(), ...inbound()];
    for (let queue = waiting(); queue.length; queue = waiting())
      await Promise.allSettled(queue);
    await Promise.all(connections().map(async live => {
      try { await release(live); }
      catch { throw new Error(`IM_TRANSPORT_CLOSE_UNCONFIRMED:${live.record.id}`); }
    }));
    if (connections().length) throw new Error('IM_TEAMMATES_NOT_DRAINED');
  }

  async function drain(round: Round, finish: () => Promise<void>, inbound: () => Promise<unknown>[]) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([closeAll(inbound).then(finish), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `IM_TEAMMATES_DRAIN_TIMEOUT:${connections().map(live => live.record.id).join(',') || 'queue'}`,
        )), 30_000);
      })]);
      proof = Object.freeze({ ...round });
    } finally { clearTimeout(timer); }
  }

  return {
    guard, check,
    create<T>(current: () => void, factory: () => T) {
      return authority ? withConnectionRetryGuard(current, factory) : factory();
    },
    protect(transport: LiveInstance['transport'], current: () => void) {
      if (!authority) return transport;
      const im = new Proxy(transport.im, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          if (['init', 'initStrict', 'reconnect', 'setConfig', 'setOnline', 'saveCredentials'].includes(String(key)))
            return guard(async (...args: unknown[]) => {
              current();
              return withConnectionRetryGuard(() => { check(); current(); }, () => value.apply(target, args));
            });
          return value.bind(target);
        },
      });
      return new Proxy(transport, { get: (target, key) => key === 'im' ? im : Reflect.get(target, key) });
    },
    enable(assertLocal: () => void) {
      if (authority || connections().length || pending().length) throw new Error('IM_TEAMMATES_ALREADY_STARTED');
      authority = assertLocal;
    },
    enabled: () => !!authority,
    resume() {
      authority?.();
      if (draining && !proof) throw new Error('IM_TEAMMATES_NOT_DRAINED');
      draining = undefined;
      proof = undefined;
    },
    drain(round: Round, finish: () => Promise<void>, inbound: () => Promise<unknown>[] = () => []) {
      return draining ??= drain(round, finish, inbound);
    },
    teammatesDrained: () => proof,
    assertDrained(receipt: Round) {
      if (!proof || proof.operationId !== receipt.operationId || proof.epoch !== receipt.epoch
        || proof.generation !== receipt.generation || jobs.size || connections().length)
        throw new Error('IM_TEAMMATES_NOT_DRAINED');
    },
  };
}
