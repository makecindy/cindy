import { AsyncLocalStorage } from 'node:async_hooks';

type Work = { active: boolean };
type Participant = { check(): void; pause?(): (() => void) | undefined };
type Freeze = { failed: boolean; ready?: PromiseWithResolvers<void> };
const current = new AsyncLocalStorage<Work>();
const participants = new Map<string, Participant>();
let freeze: Freeze | undefined;
let count = 0;

function blocked(): never {
  throw new Error('[PRECONDITION_FAILED] Provider writer not drained');
}

export function desktopProvidersPaused() {
  return freeze !== undefined && !current.getStore()?.active;
}

export function assertDesktopProviderOpen() {
  if (desktopProvidersPaused()) blocked();
}

export function holdDesktopProviderWork() {
  assertDesktopProviderOpen();
  return track();
}

function track() {
  count++;
  let released = false;
  return (failed = false) => {
    if (released) return;
    released = true;
    if (freeze && failed) freeze.failed = true;
    if (--count === 0) freeze?.ready?.resolve();
  };
}

export async function runDesktopProviderWork<T>(fn: () => Promise<T>): Promise<T> {
  const release = holdDesktopProviderWork();
  const work = { active: true };
  try {
    return await current.run(work, fn);
  } finally {
    work.active = false;
    release();
  }
}

export function guardProviderTask<A extends unknown[], R>(work: (...args: A) => Promise<R>) {
  return (...args: A) => runDesktopProviderWork(() => work(...args));
}

export function trackProviderRetirement(work: Promise<unknown> | null | undefined) {
  if (!work) return;
  const release = track();
  void work.then(() => release(), () => release(true));
}

export function requireProviderIdle(name: string, check: Participant['check'], pause?: Participant['pause']) {
  if (freeze || participants.has(name)) blocked();
  participants.set(name, { check, pause });
}

export function freezeDesktopProviders() {
  if (freeze || current.getStore()?.active) blocked();
  const gate: Freeze = { failed: false };
  const restarts: (() => void)[] = [];
  freeze = gate;
  let paused = false;
  let stopped = false;
  async function wait(abort: Promise<never>) {
    while (count) {
      gate.ready = Promise.withResolvers<void>();
      await Promise.race([gate.ready.promise, abort]);
    }
  }
  function assertDrained() {
    if (freeze !== gate || !stopped || gate.failed || count) blocked();
    for (const part of participants.values()) part.check();
    if (freeze !== gate || gate.failed || count) blocked();
  }
  return {
    async drain(signal: AbortSignal, verify: () => void) {
      signal.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const abort = () => aborted.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await wait(aborted.promise);
        signal.throwIfAborted();
        if (gate.failed || paused || gate !== freeze) blocked();
        verify();
        paused = true;
        try {
          for (const part of participants.values()) {
            const restart = part.pause?.();
            if (restart) restarts.push(restart);
          }
        } catch (error) {
          for (const restart of restarts.splice(0).reverse()) restart();
          paused = false;
          throw error;
        }
        stopped = true;
        await wait(aborted.promise);
        signal.throwIfAborted();
        assertDrained();
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
    assertDrained,
    resume() {
      if (freeze !== gate || (paused && (!stopped || count))) blocked();
      freeze = undefined;
      for (const restart of restarts.reverse()) restart();
    },
  };
}
