import { describe, expect, it, vi } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import {
  INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
  InterruptedTurnAutoResumeGuard,
} from '../interruptedTurnAutoResume.js';
import { createInterruptedTurnAutoResumeHooks } from '../interruptedTurnAutoResumeHooks.js';

const SKIP_LOG_MESSAGE = 'interrupted-turn auto-resume skipped';
const PRIVATE_ERROR_TEXT = 'SECRET_PATH=/Users/private/repo/token.env';

function makeItem(overrides: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage {
  return {
    clientId: 'c-30106',
    text: 'run long task',
    createOpts: { providerId: 'acp-plugin:cindy-antigravity-acp:agy' },
    enqueuedAt: 1,
    ...overrides,
  } as AgentInputQueuedMessage;
}

function createHarness(options: {
  enabled?: boolean;
  autoRetryOutcome?: 'resumed' | 'superseded' | 'no-progress';
  fallbackOutcome?: 'unchanged' | 'failed' | 'exhausted';
  withHook?: boolean;
} = {}) {
  const sid = 'sess-30106-log';
  const runtime = { agentKind: 'acp' };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  let running = false;
  let paused = false;
  let scheduled: ((attempt: { isCurrent(): boolean }) => Promise<void>) | undefined;
  let attemptToken: number | undefined;
  let now = Date.now() + 1_000;

  const guard = new InterruptedTurnAutoResumeGuard({
    isEnabled: () => options.enabled !== false,
    log,
    now: () => now,
    random: () => 0.5,
  });

  const inputCoordinator = {
    isExecutionPaused: () => paused,
    isAutoResumeAttemptCurrent: () => true,
    autoRetryLastError: vi.fn(async () => options.autoRetryOutcome ?? 'resumed'),
  };

  const hooks = createInterruptedTurnAutoResumeHooks({
    inputCoordinator,
    interruptedTurnAutoResumeGuard: guard,
    autoResumeBookkeeping: {
      beginAttempt: vi.fn(),
      finalizeSuppressedError: vi.fn(() => true),
      schedule: (_id: string, token: number, _delay: number, run: typeof scheduled) => {
        attemptToken = token;
        scheduled = run;
      },
    },
    botFallbackInputs: { has: () => false },
    saveTurnStartedAtForDeferred: vi.fn(),
    beginSchedulerAutoResume: vi.fn(),
    getStableSessionForTurnBoundary: () => runtime,
    pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    maybeApplySessionRuntimeFallback: vi.fn(async () => ({
      session: null,
      outcome: options.fallbackOutcome ?? 'unchanged',
    })),
    providerGroupHeldErrors: { stash: vi.fn() },
    providerGroupHeldTerminals: { stash: vi.fn() },
    pendingSchedulerAutoResumeRunBySession: new Map(),
    notifySchedulerAutoResumeFailed: vi.fn(),
    autoResumeAttemptToken: () => attemptToken ?? null,
    log,
  } as never);

  const coordinator = new AgentInputCoordinator({
    sendToAgent: vi.fn(async () => {
      running = true;
      return { kind: 'session-dispatch' as const, source: 'acp', dispatched: true as const };
    }),
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => { running = false; }),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'acp',
    getSdkSessionId: async () => 'native-30106',
    getTurnSessionIdentity: () => runtime,
    closeSessionForRebuild: vi.fn(async () => {}),
    hasAssistantProgressAfter: async () => false,
    isResumableTurnErrorCandidate: (...args) => hooks.canRecoverTurn(...args),
    ...(options.withHook === false ? {} : { onResumableTurnError: (...args) => hooks.onResumableTurnError!(...args) }),
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    emitProjection: vi.fn(),
  });

  const skipCalls = () => log.info.mock.calls.filter(([msg]) => msg === SKIP_LOG_MESSAGE);

  return {
    sid,
    log,
    guard,
    hooks,
    coordinator,
    inputCoordinator,
    skipCalls,
    setPaused: (value: boolean) => { paused = value; },
    setRunning: (value: boolean) => { running = value; },
    advance: (ms: number) => { now += ms; },
    getAttemptToken: () => attemptToken,
    runScheduled: async (isCurrent = () => true) => {
      const fn = scheduled;
      scheduled = undefined;
      if (fn) await fn({ isCurrent });
    },
  };
}

describe('turn_no_event_timeout auto-resume skip info logging', () => {
  it.each([
    ['disabled', { enabled: false }, () => {}, 'disabled'],
    ['execution-paused', {}, (h: ReturnType<typeof createHarness>) => h.setPaused(true), 'execution-paused'],
  ] as const)('logs info once with whitelist fields for gate=%s', (_label, opts, setup, gate) => {
    const h = createHarness(opts);
    setup(h);
    const result = h.hooks.onResumableTurnError!(
      h.sid,
      { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
      makeItem(),
    );
    expect(result).toBeNull();
    expect(h.skipCalls()).toHaveLength(1);
    const [, meta] = h.skipCalls()[0]!;
    expect(meta).toEqual({
      sessionId: h.sid,
      reason: 'turn_no_event_timeout',
      gate,
    });
    expect(Object.keys(meta).sort()).toEqual(['gate', 'reason', 'sessionId']);
    expect(JSON.stringify(meta)).not.toContain('SECRET_PATH');
  });

  it('logs pending and superseded guard skips at info level without leaking private text', () => {
    const h = createHarness();
    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).not.toBeNull();
    expect(h.skipCalls()).toHaveLength(0);
    expect(h.log.info).toHaveBeenCalledWith(
      'interrupted-turn auto-resume scheduled',
      expect.objectContaining({ sessionId: h.sid }),
    );

    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).toBeNull();
    expect(h.skipCalls()).toEqual([
      [SKIP_LOG_MESSAGE, { sessionId: h.sid, reason: 'turn_no_event_timeout', gate: 'pending' }],
    ]);

    h.guard.noteAttemptSettled(h.sid, h.getAttemptToken()!);
    h.guard.noteUserSend(h.sid);
    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).toBeNull();
    expect(h.skipCalls()).toEqual([
      [SKIP_LOG_MESSAGE, { sessionId: h.sid, reason: 'turn_no_event_timeout', gate: 'pending' }],
      [SKIP_LOG_MESSAGE, { sessionId: h.sid, reason: 'turn_no_event_timeout', gate: 'superseded' }],
    ]);
  });

  it('does not duplicate the existing guard warn on exhausted budget', () => {
    const h = createHarness();
    for (let i = 0; i < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i += 1) {
      const res = h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      );
      expect(res).not.toBeNull();
      h.guard.noteAttemptSettled(h.sid, h.getAttemptToken()!);
      h.advance(1_000);
    }
    const exhausted = h.hooks.onResumableTurnError!(
      h.sid,
      { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
      makeItem(),
    );
    expect(exhausted).toBeNull();
    expect(h.log.warn).toHaveBeenCalledWith(
      'interrupted-turn auto-resume exhausted',
      expect.objectContaining({ sessionId: h.sid, reason: 'consecutive' }),
    );
    expect(h.skipCalls()).toHaveLength(0);
  });

  it.each([
    ['no-progress', 'not-dispatched-no-progress'],
    ['superseded', 'not-dispatched-superseded'],
  ] as const)('logs info once when scheduled resume is not dispatched (%s)', async (outcome, gate) => {
    const h = createHarness({ autoRetryOutcome: outcome });
    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).not.toBeNull();
    await h.runScheduled();
    expect(h.skipCalls()).toEqual([
      [SKIP_LOG_MESSAGE, { sessionId: h.sid, reason: 'turn_no_event_timeout', gate }],
    ]);
  });

  it('logs info once when scheduled resume completion is superseded', async () => {
    const h = createHarness();
    let checks = 0;
    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'turn_no_event_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).not.toBeNull();
    await h.runScheduled(() => ++checks < 4);
    expect(h.skipCalls()).toEqual([
      [SKIP_LOG_MESSAGE, { sessionId: h.sid, reason: 'turn_no_event_timeout', gate: 'completion-superseded' }],
    ]);
  });

  it('leaves other error reasons unchanged (debug only, no skip info log)', () => {
    const h = createHarness({ enabled: false });
    expect(
      h.hooks.onResumableTurnError!(
        h.sid,
        { reason: 'upstream_response_idle_timeout', message: PRIVATE_ERROR_TEXT },
        makeItem(),
      ),
    ).toBeNull();
    expect(h.skipCalls()).toHaveLength(0);
    expect(h.log.debug).toHaveBeenCalledWith(
      'interrupted-turn auto-resume not granted',
      expect.objectContaining({ sessionId: h.sid, action: 'skip' }),
    );
  });
});
