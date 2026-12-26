import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalController } from '../controller.js';
import {
  GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS,
  OVERLOAD_LAST_REASON,
} from '../usageLimit.js';
import type { GoalState, GoalStorageLike, SessionLike } from '../types.js';

const SESSION_ID = 'goal-usage-retry';
const START = 1_000_000;
const RESET_DELAY = 1_000;
const RESTORE_FAILED_REASON = 'turn dispatch failed: unable to restore the agent session';

function createHarness(lastReason = 'usage limit reached') {
  let row: GoalState | null = {
    sessionId: SESSION_ID,
    objective: 'finish work',
    status: 'usageLimited',
    agentKind: 'codex',
    maxTurns: 5,
    turnsUsed: 1,
    budgetTokens: null,
    tokensUsed: 0,
    noProgressLimit: null,
    noProgressStreak: 0,
    usageResetAt: START + RESET_DELAY,
    networkFirstFailedAt: null,
    networkOnlineAttempts: 0,
    lastReason,
    startedAt: START,
    updatedAt: START,
  };
  const storage: GoalStorageLike = {
    get: async () => (row ? { ...row } : null),
    upsert: async (state) => { row = { ...state }; },
    update: async (_sessionId, patch) => {
      if (!row) return null;
      row = { ...row, ...patch };
      return { ...row };
    },
    clear: async () => { row = null; },
    listActive: async () => (row?.status === 'active' ? [{ ...row }] : []),
    listUsageLimited: async () => (row?.status === 'usageLimited' ? [{ ...row }] : []),
  };
  let running = false;
  const send = vi.fn<SessionLike['send']>(async (_message, opts) => {
    running = true;
    opts?.onDispatching?.();
    await opts?.onAccepted?.();
    return { kind: 'session-dispatch', dispatched: true } as unknown as Awaited<ReturnType<SessionLike['send']>>;
  });
  const session: SessionLike = {
    id: SESSION_ID,
    agentKind: 'codex',
    send,
    onEvent: () => () => {},
    isTurnRunning: () => running,
    abort: async () => { running = false; },
  };
  const ensureSession = vi.fn<(sessionId: string) => Promise<SessionLike | undefined>>()
    .mockResolvedValue(session);
  const persistGoalNotice = vi.fn(async () => {});
  const controller = new GoalController({
    storage,
    getSession: () => session,
    ensureSession,
    isSessionInTurn: () => running,
    stopActiveGoalTurn: () => {},
    emitStatus: () => {},
    getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
    logger: { info() {}, warn() {}, error() {} },
    continuationDebounceMs: 0,
    persistGoalNotice,
  });
  return { controller, ensureSession, persistGoalNotice, send, session, state: () => row };
}

describe('GoalController usage resume launch retry', () => {
  let h: ReturnType<typeof createHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    h = createHarness();
  });

  afterEach(async () => {
    await h.controller.dispose();
    vi.useRealTimers();
  });

  it.each([
    ['returns no session', 'usage limit reached', 'usage-resumed', async () => undefined],
    ['throws', 'usage limit reached', 'usage-resumed', async () => { throw new Error('launch failed'); }],
    ['fails after an overload wait', OVERLOAD_LAST_REASON, 'capacity-resumed', async () => undefined],
  ])('retries with backoff until launch succeeds when launch %s', async (_label, lastReason, notice, fail) => {
    h = createHarness(lastReason);
    h.ensureSession.mockImplementationOnce(fail).mockImplementationOnce(fail);
    await h.controller.resumeActiveGoals();
    await vi.advanceTimersByTimeAsync(RESET_DELAY);
    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    expect(h.state()).toMatchObject({
      status: 'usageLimited',
      lastReason,
      usageResetAt: Date.now() + GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[0],
    });

    await vi.advanceTimersByTimeAsync(GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[0] - 1);
    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.ensureSession).toHaveBeenCalledTimes(2);
    expect(h.state()?.usageResetAt).toBe(Date.now() + GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[1]);
    expect(h.persistGoalNotice).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[1]);
    expect(h.state()).toMatchObject({ status: 'active', usageResetAt: null, lastReason: null });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.persistGoalNotice).toHaveBeenCalledExactlyOnceWith(SESSION_ID, notice);
  });

  it.each([
    ['returns no session', async () => undefined],
    ['throws', async () => { throw new Error('launch failed'); }],
  ])('retries without repeating the notice when the second session check %s', async (_label, fail) => {
    h.ensureSession.mockResolvedValueOnce(h.session).mockImplementationOnce(fail);
    await h.controller.resumeActiveGoals();
    await vi.advanceTimersByTimeAsync(RESET_DELAY);
    expect(h.persistGoalNotice).toHaveBeenCalledTimes(1);
    expect(h.state()?.status).toBe('usageLimited');
    expect(h.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[0]);
    expect(h.state()?.status).toBe('active');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.persistGoalNotice).toHaveBeenCalledTimes(1);
  });

  it('blocks the goal and leaves no timer once the retry limit is reached', async () => {
    h.ensureSession.mockResolvedValue(undefined);
    await h.controller.resumeActiveGoals();
    await vi.advanceTimersByTimeAsync(RESET_DELAY);
    for (const [index, delay] of GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS.entries()) {
      expect(h.state()?.status).toBe('usageLimited');
      await vi.advanceTimersByTimeAsync(delay);
      expect(h.ensureSession).toHaveBeenCalledTimes(index + 2);
    }
    expect(h.state()).toMatchObject({
      status: 'blocked',
      lastReason: RESTORE_FAILED_REASON,
      usageResetAt: null,
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(h.ensureSession).toHaveBeenCalledTimes(GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS.length + 1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['pause', 'paused', () => h.controller.pauseGoal(SESSION_ID)],
    ['clear', undefined, () => h.controller.clearGoal(SESSION_ID)],
    ['account teardown', 'usageLimited', () => h.controller.dispose()],
  ])('stops a pending retry on %s', async (_label, status, stop) => {
    h.ensureSession.mockResolvedValue(undefined);
    await h.controller.resumeActiveGoals();
    await vi.advanceTimersByTimeAsync(RESET_DELAY);
    expect(vi.getTimerCount()).toBe(1);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    expect(h.state()?.status).toBe(status);
  });

  it('does not schedule a retry when the goal is paused while launch is pending', async () => {
    let release!: (session: SessionLike | undefined) => void;
    h.ensureSession.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await h.controller.resumeActiveGoals();
    await vi.advanceTimersByTimeAsync(RESET_DELAY);
    await h.controller.pauseGoal(SESSION_ID);
    release(undefined);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(h.state()?.status).toBe('paused');
    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('spends only one attempt per quota restored signal', async () => {
    h.ensureSession.mockResolvedValue(undefined);
    await h.controller.resumeActiveGoals();
    await h.controller.resumeRestoredQuota(async () => true);
    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    expect(h.state()?.usageResetAt).toBe(START + GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[0]);
    expect(vi.getTimerCount()).toBe(1);
  });
});
