import type { ProviderGroupBoundTimers } from '../agent/wave4/providerGroup/boundedSourceCore.js';

export function manualTimers() {
  const queue = new Map<number, { run: () => void; ms: number }>();
  let next = 0;
  const timers: ProviderGroupBoundTimers = {
    set(run, ms) { queue.set(++next, { run, ms }); return next; },
    clear(handle) { queue.delete(handle as number); },
  };
  return {
    timers,
    fire(ms: number) { for (const [key, entry] of [...queue]) if (entry.ms === ms) { queue.delete(key); entry.run(); } },
    pending: () => queue.size,
  };
}
