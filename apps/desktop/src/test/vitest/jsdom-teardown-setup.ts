import { afterAll } from 'vitest';

// Capture Node's real setImmediate before any test installs fake timers,
// matching how React's scheduler binds setImmediate at module load time.
const nativeSetImmediate = typeof setImmediate === 'function' ? setImmediate : null;
const DEFAULT_MAX_DRAIN_TURNS = 16;

function hasActiveImmediate(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.getActiveResourcesInfo === 'function' &&
    process.getActiveResourcesInfo().includes('Immediate')
  );
}

/**
 * Drain pending Node `check`-phase callbacks (such as React 19 scheduler's
 * `performWorkUntilDeadline`, which reads `window.event`) before Vitest tears
 * down jsdom globals. Vitest 3's teardown only awaits `setTimeout(0)`
 * (`timers` phase), which can fire before `setImmediate` under CI load and
 * delete `globalThis.window` first.
 *
 * Continues draining across subsequent turns (bounded by `maxTurns`) when a
 * callback yields and re-queues another `setImmediate` (e.g. React scheduler's
 * `hasMoreWork` continuation), while preventing an infinite hang on
 * pathological self-requeueing callbacks.
 */
export async function drainPendingJsdomImmediates(
  maxTurns = DEFAULT_MAX_DRAIN_TURNS,
): Promise<void> {
  if (typeof window === 'undefined' || !nativeSetImmediate || maxTurns <= 0) return;
  let turns = 0;
  do {
    await new Promise<void>((resolve) => {
      nativeSetImmediate(resolve);
    });
    turns += 1;
  } while (turns < maxTurns && hasActiveImmediate());
}

// Registered via setupFiles so Vitest's default LIFO (`stack`) hook order runs
// this after all test-file `afterAll` hooks and immediately before jsdom teardown.
afterAll(() => drainPendingJsdomImmediates());
