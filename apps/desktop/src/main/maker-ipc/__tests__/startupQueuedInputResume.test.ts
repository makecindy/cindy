// Standard tier: pure startup queued-input auto-resume runner (staggered unlock, eligibility re-check, cancellation).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STARTUP_QUEUED_RESUME_STAGGER_STEP_MS,
  StartupQueuedInputResumeRunner,
  type StartupQueuedInputResumeDeps,
} from '../startupQueuedInputResume.js';

function createDeps(overrides: Partial<StartupQueuedInputResumeDeps> = {}) {
  const resumed: string[] = [];
  const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const deps: StartupQueuedInputResumeDeps = {
    isCurrent: () => true,
    listCandidateSessionIds: async () => [],
    ensureQueueRestored: async () => {},
    isEligible: async () => true,
    resumeSessionQueue: (sessionId) => {
      resumed.push(sessionId);
      return true;
    },
    setTimer: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: (message, fields) => logs.push({ message, fields }),
    ...overrides,
  };
  return { deps, resumed, logs };
}

describe('StartupQueuedInputResumeRunner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('unlocks the first eligible session immediately and staggers remaining sessions', async () => {
    const { deps, resumed } = createDeps({
      listCandidateSessionIds: async () => ['s1', 's2', 's3'],
    });
    const runner = new StartupQueuedInputResumeRunner(deps);

    const summary = await runner.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(summary).toEqual({ scheduledCount: 3 });
    expect(resumed).toEqual(['s1']);

    await vi.advanceTimersByTimeAsync(STARTUP_QUEUED_RESUME_STAGGER_STEP_MS);
    expect(resumed).toEqual(['s1', 's2']);

    await vi.advanceTimersByTimeAsync(STARTUP_QUEUED_RESUME_STAGGER_STEP_MS);
    expect(resumed).toEqual(['s1', 's2', 's3']);
  });

  it('skips sessions that lose eligibility during stagger or fail restore without blocking others', async () => {
    let s2Eligible = true;
    const { deps, resumed } = createDeps({
      listCandidateSessionIds: async () => ['broken', 's1', 's2'],
      ensureQueueRestored: async (sessionId) => {
        if (sessionId === 'broken') throw new Error('db transient');
      },
      isEligible: async (sessionId) => (sessionId === 's2' ? s2Eligible : true),
    });
    const runner = new StartupQueuedInputResumeRunner(deps);

    const summary = await runner.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(summary).toEqual({ scheduledCount: 2 });
    expect(resumed).toEqual(['s1']);

    s2Eligible = false;
    await vi.advanceTimersByTimeAsync(STARTUP_QUEUED_RESUME_STAGGER_STEP_MS);
    expect(resumed).toEqual(['s1']);
  });

  it('cancels pending staggered unlocks on account switch or shutdown', async () => {
    let current = true;
    const { deps, resumed } = createDeps({
      isCurrent: () => current,
      listCandidateSessionIds: async () => ['s1', 's2', 's3'],
    });
    const runner = new StartupQueuedInputResumeRunner(deps);

    await runner.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(resumed).toEqual(['s1']);

    runner.cancel();
    current = false;
    await vi.advanceTimersByTimeAsync(STARTUP_QUEUED_RESUME_STAGGER_STEP_MS * 5);
    expect(resumed).toEqual(['s1']);
  });
});
