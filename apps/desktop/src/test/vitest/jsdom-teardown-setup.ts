import { afterAll } from 'vitest';

// Capture Node's real setImmediate before any test installs fake timers,
// matching how React's scheduler binds setImmediate at module load time.
const nativeSetImmediate = typeof setImmediate === 'function' ? setImmediate : null;

/**
 * Drain pending Node `check`-phase callbacks (such as React 19 scheduler's
 * `performWorkUntilDeadline`, which reads `window.event`) before Vitest tears
 * down jsdom globals. Vitest 3's teardown only awaits `setTimeout(0)`
 * (`timers` phase), which can fire before `setImmediate` under CI load and
 * delete `globalThis.window` first.
 */
export async function drainPendingJsdomImmediates(): Promise<void> {
  if (typeof window === 'undefined' || !nativeSetImmediate) return;
  await new Promise<void>((resolve) => {
    nativeSetImmediate(resolve);
  });
}

// Registered via setupFiles so Vitest's default LIFO (`stack`) hook order runs
// this after all test-file `afterAll` hooks and immediately before jsdom teardown.
afterAll(drainPendingJsdomImmediates);
