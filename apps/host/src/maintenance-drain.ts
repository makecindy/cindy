import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

const categories = ['turn', 'queue-write', 'interaction', 'scheduler', 'terminal', 'background', 'pi', 'collaboration', 'ghost', 'slot', 'remote'] as const;
export type MaintenanceCategory = typeof categories[number];
export type MaintenanceCount = number | null;
type TurnSources = { count: number; devices: { name: string; count: number }[] };
export type MaintenanceActivity = Record<Exclude<MaintenanceCategory, 'turn'>, () => MaintenanceCount> & {
  turn: () => MaintenanceCount | TurnSources;
};
export type MaintenanceBlocker = { category: MaintenanceCategory; count: MaintenanceCount; devices?: TurnSources['devices'] };
export type MaintenanceDrain = ReturnType<typeof createMaintenanceDrain>;

export const maintenanceRetryMessage = 'MAINTENANCE_RETRY: This attempt did not enqueue new work. If you already sent this request, check its delivery before retrying.';

export function createMaintenanceDrain(
  sources: MaintenanceActivity,
  wakeQueues: () => void,
  clock = {
    now: () => performance.now(),
    schedule: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clear: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  },
) {
  let active: symbol | undefined;
  let epoch = 0;
  let invalidate: (() => void) | undefined;
  function blockers(): MaintenanceBlocker[] {
    const result: MaintenanceBlocker[] = [];
    for (const category of categories) {
      let count: MaintenanceCount = null;
      let devices: TurnSources['devices'] | undefined;
      try {
        const reading = sources[category]();
        const byDevice = reading !== null && typeof reading === 'object' ? reading : undefined;
        devices = byDevice?.devices;
        const value = byDevice ? byDevice.count : reading;
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) count = value;
      } catch {}
      if (count !== 0) result.push({ category, count, ...(devices?.length && { devices }) });
    }
    return result;
  }

  function assertAccepting(expectedEpoch = epoch) {
    if (active || expectedEpoch !== epoch) throwIpcError('PRECONDITION_FAILED', maintenanceRetryMessage);
  }

  function prepare(signal: AbortSignal) {
    assertAccepting();
    signal.throwIfAborted();
    const token = Symbol();
    active = token;
    epoch++;
    const deadline = clock.now() + 15_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: MaintenanceBlocker[] = [];
    let ready = false;
    const result = Promise.withResolvers<'drained' | 'deferred'>();
    function cleanup() {
      if (timer !== undefined) clock.clear(timer);
      timer = undefined;
      signal.removeEventListener('abort', cancel);
      invalidate = undefined;
    }
    function cancel() {
      if (active !== token) return;
      cleanup();
      active = undefined;
      result.resolve('deferred');
      wakeQueues();
    }
    function check() {
      last = blockers();
      if (clock.now() >= deadline || signal.aborted || last.some(b => b.count === null || b.category === 'interaction')) {
        cancel();
        return;
      }
      if (!last.length) {
        ready = true;
        result.resolve('drained');
      }
      timer = clock.schedule(ready ? cancel : check, Math.min(deadline - clock.now(), ready ? 15_000 : 100));
    }
    invalidate = cancel;
    signal.addEventListener('abort', cancel, { once: true });
    check();
    return {
      result: result.promise,
      get blockers() { return structuredClone(last); },
      cancel,
      commitIfDrained(commit: () => boolean) {
        if (active !== token || !ready || signal.aborted) return false;
        last = blockers();
        try {
          if (last.length || clock.now() >= deadline || !commit()) return false;
          cleanup();
          active = Symbol();
          return true;
        } finally {
          if (active === token) cancel();
        }
      },
    };
  }
  return {
    prepare,
    assertAccepting,
    invalidate() { invalidate?.(); },
    captureAdmission() {
      assertAccepting();
      const current = epoch;
      return () => assertAccepting(current);
    },
    get closed() { return active !== undefined; },
  };
}

export function hostMaintenanceSources(
  sources: Omit<MaintenanceActivity, 'ghost' | 'slot'>,
): MaintenanceActivity {
  return {
    ...sources,
    terminal: () => sources.terminal() || null,
    ghost: () => null,
    slot: () => null,
  };
}
