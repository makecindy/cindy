import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export interface AnalyticsWriterLease {
  readonly profile: string;
  readonly generation: object;
  assertExclusive(): void;
  drainPrevious(ticket: string, signal: AbortSignal, check: () => void): Promise<string>;
  stopAndDrain(ticket: string): Promise<string>;
}

const writers = new Map<string, object>();
const generations = new WeakSet<object>();
let legacyActive = false;
let managed = false;

function deny(): never {
  throwIpcError('PRECONDITION_FAILED', 'Statistics writer unavailable');
}

type Operation<T> = (track: (work: Promise<unknown>) => void) => Promise<T>;

export async function waitForReporter<T>(signal: AbortSignal, track: (work: Promise<unknown>) => void, call: () => Promise<T>) {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const pending = Promise.resolve().then(() => { signal.throwIfAborted(); return call(); });
    track(pending);
    const result = await Promise.race([aborted.promise, pending]);
    signal.throwIfAborted();
    return result;
  } finally { signal.removeEventListener('abort', stop); }
}

function serial() {
  let tail = Promise.resolve();
  function enqueue<T>(work: Operation<T>) {
    const pending: Promise<unknown>[] = [];
    const next = tail.then(() => work(call => pending.push(call)));
    const settled = async () => { await Promise.allSettled(pending); };
    tail = next.then(settled, settled);
    return next;
  }
  return { enqueue, drained: () => tail };
}

const internal = serial();

export function internalAnalyticsWrite<T>(_request: AbortSignal, verify: () => void, work: Operation<T>) {
  if (managed) deny();
  verify();
  legacyActive = true;
  const result = internal.enqueue(work);
  const tail = internal.drained();
  void tail.then(() => { if (internal.drained() === tail) legacyActive = false; });
  return result;
}

export function createAnalyticsWriterCore(lease: AnalyticsWriterLease) {
  const root = realpathSync.native(getUserDataDir());
  const { identity } = captureProfileDirectory(root);
  const generation = lease?.generation;
  if (!generation || typeof generation !== 'object' || generations.has(generation) || legacyActive ||
      writers.has(identity) || writers.has(root) || typeof lease.stopAndDrain !== 'function' ||
      typeof lease.drainPrevious !== 'function' || typeof lease.assertExclusive !== 'function' ||
      realpathSync.native(lease.profile) !== root) deny();
  const queue = serial(), life = new AbortController();
  let draining: Promise<void> | undefined;
  let ready = false;
  function current() {
    if (life.signal.aborted || lease.generation !== generation || writers.get(identity) !== generation ||
        writers.get(root) !== generation || realpathSync.native(lease.profile) !== root ||
        realpathSync.native(getUserDataDir()) !== root || captureProfileDirectory(root).identity !== identity) deny();
    lease.assertExclusive();
  }
  function schedule<T>(request: AbortSignal, verify: () => void, work: Operation<T>) {
    const check = () => { request.throwIfAborted(); current(); verify(); };
    check();
    return queue.enqueue(async track => {
      check();
      if (!ready) {
        const ticket = randomUUID();
        let active = true;
        try {
          const signal = AbortSignal.any([life.signal, request, AbortSignal.timeout(12_000)]);
          const receipt = await waitForReporter(signal, track, () => {
            const before = () => {
              signal.throwIfAborted();
              if (!active) deny();
              check();
            };
            before();
            return lease.drainPrevious(ticket, signal, before);
          });
          if (receipt !== ticket) deny();
          check();
          ready = true;
        } finally { active = false; }
      }
      return work(track);
    });
  }
  function retire(): Promise<void> {
    if (draining) return draining;
    draining = Promise.resolve().then(async () => {
      await queue.drained();
      const ticket = randomUUID();
      if (lease.generation !== generation || await lease.stopAndDrain(ticket) !== ticket ||
          lease.generation !== generation) deny();
      writers.delete(identity);
      writers.delete(root);
    });
    void draining.catch(() => { draining = undefined; });
    life.abort();
    return draining;
  }
  managed = true;
  generations.add(generation);
  writers.set(identity, generation);
  writers.set(root, generation);
  return { schedule, current, retire, signal: life.signal };
}
