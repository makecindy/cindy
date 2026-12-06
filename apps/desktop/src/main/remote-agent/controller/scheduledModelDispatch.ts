import { AsyncLocalStorage } from 'node:async_hooks';

type ScheduledModelDispatch = { signal?: AbortSignal; assertCurrent?: () => void };

const dispatch = new AsyncLocalStorage<ScheduledModelDispatch>();

/** Only the scheduled call chain inherits this context, not other sends on the same task. */
export function withScheduledModelDispatch<T>(options: ScheduledModelDispatch, run: () => T): T {
  const outer = dispatch.getStore();
  return dispatch.run({
    signal: outer?.signal && options.signal
      ? AbortSignal.any([outer.signal, options.signal])
      : options.signal ?? outer?.signal,
    assertCurrent: () => { outer?.assertCurrent?.(); options.assertCurrent?.(); },
  }, run);
}

/** Compensation restores state rather than continuing a cancelled scheduled switch. */
export function withoutScheduledModelDispatch<T>(run: () => T): T {
  return dispatch.exit(run);
}

export function currentScheduledModelDispatch(): ScheduledModelDispatch | undefined {
  return dispatch.getStore();
}
