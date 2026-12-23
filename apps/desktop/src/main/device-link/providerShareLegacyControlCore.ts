import { throwIpcError } from '../utils/ipcValidate.js';

export interface ProviderShareLegacyRetireHooks {
  stop?(): void;
  flush?(): Promise<void> | void;
}

export interface ProviderShareLegacyControlOptions {
  initialActive?: boolean;
}

export function createProviderShareLegacyControl(options: ProviderShareLegacyControlOptions = {}) {
  let active = options.initialActive ?? true;
  let generation = 0;
  let retiring: Promise<void> | null = null;
  let flushed = false;
  const inFlight = new Set<Promise<void>>();

  function assertActive(): void {
    if (!active) {
      throwIpcError('PRECONDITION_FAILED', 'Provider sharing is managed by Host');
    }
  }

  function capture(): () => void {
    assertActive();
    const captured = generation;
    return () => {
      if (!active || generation !== captured) {
        throwIpcError('PRECONDITION_FAILED', 'Provider sharing is managed by Host');
      }
    };
  }

  function track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined);
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
    return work;
  }

  async function drainInFlight(): Promise<void> {
    while (inFlight.size > 0) {
      const pending = [...inFlight];
      await Promise.allSettled(pending);
    }
  }

  return {
    isActive: (): boolean => active,
    assertActive,
    capture,
    track,
    async guardCommand<T>(run: (assertCurrent: () => void) => Promise<T>): Promise<T> {
      const check = capture();
      return track(run(check));
    },
    retire(hooks: ProviderShareLegacyRetireHooks = {}): Promise<void> {
      if (retiring) {
        try { hooks.stop?.(); } catch { }
        return retiring;
      }
      active = false;
      generation += 1;
      try { hooks.stop?.(); } catch { }
      const run = (async () => {
        await drainInFlight();
        if (hooks.flush && !flushed) {
          flushed = true;
          await hooks.flush();
        }
      })();
      const settled = run.finally(() => {
        if (retiring === settled) retiring = null;
      });
      retiring = settled;
      return settled;
    },
  };
}

export type ProviderShareLegacyControl = ReturnType<typeof createProviderShareLegacyControl>;
