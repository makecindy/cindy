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
  let fenced: Readonly<Round> | undefined;
  let attempt: Promise<void> | undefined;
  let unfinished: Promise<void> | undefined;
  let inbound: () => Promise<unknown>[] = () => [];

  const sameRound = (round: Round) => fenced?.operationId === round.operationId
    && fenced.epoch === round.epoch && fenced.generation === round.generation;
  const waiting = () => [...jobs, ...pending(), ...inbound()];
  const outstanding = () => connections().map(live => live.record.id).join(',') || 'queue';

  function assertEmpty() {
    if (waiting().length || connections().length) throw new Error('IM_TEAMMATES_NOT_DRAINED');
  }

  function check() {
    if (fenced) throw new Error('[PRECONDITION_FAILED] IM_TEAMMATES_FENCED');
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

  async function closeAll() {
    for (let queue = waiting(); queue.length; queue = waiting())
      await Promise.allSettled(queue);
    const results = await Promise.allSettled(connections().map(async live => {
      try { await release(live); }
      catch { throw new Error(`IM_TRANSPORT_CLOSE_UNCONFIRMED:${live.record.id}`); }
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    assertEmpty();
  }

  async function drain(round: Readonly<Round>, finish: () => Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = closeAll().then(finish);
    unfinished = work;
    const done = () => { if (unfinished === work) unfinished = undefined; };
    void work.then(done, done);
    try {
      await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`IM_TEAMMATES_DRAIN_TIMEOUT:${outstanding()}`)), 30_000);
      })]);
      assertEmpty();
      proof = round;
    } finally { clearTimeout(timer); }
  }

  return {
    guard, check,
    create<T>(current: () => void, factory: () => T) {
      return authority ? withConnectionRetryGuard(current, factory) : factory();
    },
    protect(transport: LiveInstance['transport'], current: () => void) {
      if (!authority) return transport;
      let closedFor: Readonly<Round> | undefined;
      const im = new Proxy(transport.im, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          if (key === 'dispose') return async (...args: unknown[]) => {
            const round = args[0] === true ? fenced : undefined;
            if (round && closedFor === round) return;
            await value.apply(target, args);
            closedFor = round;
          };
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
      if (fenced && !proof) throw new Error('IM_TEAMMATES_NOT_DRAINED');
      fenced = proof = undefined;
      inbound = () => [];
    },
    drain(round: Round, finish: () => Promise<void>, active: () => Promise<unknown>[] = () => []) {
      if (fenced && !sameRound(round)) {
        if (!proof || attempt || unfinished) return Promise.reject(new Error('IM_TEAMMATES_WRONG_ROUND'));
        fenced = undefined;
        proof = undefined;
      }
      if (attempt) return attempt;
      if (unfinished) return Promise.reject(new Error(`IM_TEAMMATES_STILL_DRAINING:${outstanding()}`));
      if (proof) return Promise.resolve().then(assertEmpty);
      if (!fenced) inbound = active;
      const original = fenced ??= Object.freeze({ ...round });
      const next = Promise.resolve().then(() => drain(original, finish));
      attempt = next;
      const done = () => { if (attempt === next) attempt = undefined; };
      void next.then(done, done);
      return next;
    },
    teammatesDrained: () => proof,
    assertDrained(receipt: Round) {
      if (!proof || !sameRound(receipt)) throw new Error('IM_TEAMMATES_NOT_DRAINED');
      assertEmpty();
    },
  };
}
