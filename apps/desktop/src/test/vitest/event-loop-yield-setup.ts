import { afterEach } from 'vitest';

const nativeSetImmediate = globalThis.setImmediate;

function nextCheckPhase(): Promise<void> {
  return new Promise((resolve) => {
    nativeSetImmediate(resolve);
  });
}

export async function yieldThroughPollPhase(): Promise<void> {
  await nextCheckPhase();
  await nextCheckPhase();
}

afterEach(yieldThroughPollPhase);
