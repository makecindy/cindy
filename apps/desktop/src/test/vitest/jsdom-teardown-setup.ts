import { afterAll } from 'vitest';

const nativeSetImmediate = typeof setImmediate === 'function' ? setImmediate : null;
const DEFAULT_MAX_DRAIN_TURNS = 16;

function hasActiveImmediate(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.getActiveResourcesInfo === 'function' &&
    process.getActiveResourcesInfo().includes('Immediate')
  );
}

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

afterAll(() => drainPendingJsdomImmediates());
