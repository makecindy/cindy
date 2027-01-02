import { describe, expect, it, beforeEach, vi } from 'vitest';

import { TurnDispatchUnconfirmedError } from '@cindy/maker-core';
import type { AgentEvent, SessionSendResult } from '@cindy/maker-core';

import {
  GoalController,
  GoalSessionRestoreError,
  GoalUpdateSupersededError,
  decideNextGoalState,
  deriveObjectiveFromAnswers,
  questionsLookLikeGoalClarification,
  type TurnOutcome,
  type GoalCounters,
} from '../controller';
import { buildContinuationDirective, buildFirstTurnDirective } from '../directive';
import { MAX_CONSECUTIVE_OVERLOAD_TURNS } from '../usageLimit';
import { onUiSessionIntervention, publishUiSessionIntervention, resetUiContinuationListenersForTest } from '../../maker-ipc/uiContinuationSignal';
import { createChannelTurnObserver, onChannelTurn } from '../../maker-ipc/channelTurnSignal';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../../maker-ipc/makerSteerTransaction';
import { createWireNoteMemory } from '../../maker-ipc/wireNoteMemory';
import { DEFAULT_CLASSICAL_REPLY_STYLE } from '@cindy/maker-shared/classical-reply';
import { MCP_APP_MESSAGE_GUARD } from '../../mcp-apps/message.js';
import type {
  AccountLimitInfo,
  GoalCompletionSummary,
  GoalControllerDeps,
  GoalLimits,
  GoalState,
  GoalStatusUpdate,
  GoalStorageLike,
  SessionLike,
} from '../types';

function productionSteer(
  session: FakeSession,
  deliver: (payload?: unknown) => Promise<void>,
  rejectBeforeDelivery = false,
  overrides: Record<string, unknown> = {},
) {
  const live = {
    ...session,
    capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => session.running,
    getTurnGeneration: () => session.generation,
    steer: deliver,
  };
  const deps = {
    maker: { getSession: () => live, getSessionMeta: async () => null },
    assertInputAllowed: async () => {},
    assertInputCurrent: () => { if (rejectBeforeDelivery) throw new Error('stale input generation'); },
    prepareUserMessageForAgent: async (_id: string, message: unknown) => message,
    readReplyQuoteNote: async () => null,
    readAutoReviewHistory: async () => [],
    readSessionSource: async () => null,
    getHostSourceDevice: () => ({ deviceId: 'fixture', platform: 'desktop' }),
    getResolvedMainLocale: () => null,
    getMainClassicalStyle: () => DEFAULT_CLASSICAL_REPLY_STYLE,
    wireNoteMemory: createWireNoteMemory(),
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => {},
    mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume() {} }),
    publishUiSessionIntervention,
    log: { info() {}, warn() {}, debug() {} },
    ...overrides,
  };
  return createMakerSteerTransaction(deps as unknown as MakerSteerTransactionDeps);
}

const BASE: GoalCounters = {
  status: 'active',
  turnsUsed: 0,
  tokensUsed: 0,
  noProgressStreak: 0,
  budgetTokens: null,
  maxTurns: null,
  noProgressLimit: null,
};

function outcome(partial: Partial<TurnOutcome>): TurnOutcome {
  return {
    origin: 'goal',
    sawToolUse: true,
    tokensThisTurn: 0,
    verdict: null,
    errored: false,
    ...partial,
  };
}

describe('decideNextGoalState', () => {
  it('continues after ordinary input without consuming Goal counters', () => {
    const d = decideNextGoalState(BASE, outcome({ origin: 'other', tokensThisTurn: 999,
      verdict: { status: 'complete', reason: 'unrelated' } }));
    expect(d).toMatchObject({ status: 'active', shouldFire: true, turnsUsed: 0, tokensUsed: 0, noProgressStreak: 0 });
  });

  it.each([
    { errorMessage: 'boom', status: 'blocked' },
    { errorMessage: 'AbortError: aborted', status: 'paused' },
    { errorKind: 'usage_limit', status: 'usageLimited' },
  ] as const)('keeps errors of ordinary turns on the existing stop path: $status', (error) => {
    const d = decideNextGoalState(BASE, outcome({ origin: 'other', errored: true, ...error }));
    expect(d).toMatchObject({ status: error.status, shouldFire: false, turnsUsed: 0, tokensUsed: 0 });
  });

  it('blocks on a terminal error', () => {
    const d = decideNextGoalState(BASE, outcome({ errored: true, errorMessage: 'boom' }));
    expect(d.status).toBe('blocked');
    expect(d.shouldFire).toBe(false);
    expect(d.lastReason).toContain('boom');
  });

  it('projects a tool-loop terminal error as a stable reason', () => {
    const d = decideNextGoalState(BASE, outcome({
      errored: true,
      errorMessage: '上游模型疑似陷入死循环: missing_required_field',
      errorReason: 'tool_use_loop_detected',
    }));
    expect(d.status).toBe('blocked');
    expect(d.lastReason).toBe('tool_use_loop_detected');
    expect(d.lastReason).not.toContain('missing_required_field');
  });

  it('pauses (not blocks) when the turn was aborted by the user', () => {
    const d = decideNextGoalState(BASE, outcome({ errored: true, errorMessage: 'AbortError: aborted' }));
    expect(d.status).toBe('paused');
    expect(d.shouldFire).toBe(false);
  });

  it('marks usageLimited (not blocked) on a usage-limit error', () => {
    const d = decideNextGoalState(BASE, outcome({ errored: true, errorKind: 'usage_limit', errorMessage: 'rate limit' }));
    expect(d.status).toBe('usageLimited');
    expect(d.shouldFire).toBe(false);
  });

  it('completes on a complete verdict', () => {
    const d = decideNextGoalState(BASE, outcome({ verdict: { status: 'complete', reason: 'done' } }));
    expect(d.status).toBe('complete');
    expect(d.shouldFire).toBe(false);
  });

  it('blocks on a blocked verdict', () => {
    const d = decideNextGoalState(BASE, outcome({ verdict: { status: 'blocked', reason: 'need key' } }));
    expect(d.status).toBe('blocked');
    expect(d.shouldFire).toBe(false);
  });

  it('holds (active, no fire) on a waiting verdict instead of looping idle turns', () => {
    const d = decideNextGoalState(BASE, outcome({ verdict: { status: 'waiting', reason: '等交单' } }));
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(false);
    expect(d.lastReason).toBe('waiting: 等交单');
    expect(d.turnsUsed).toBe(1);
  });

  it('budget guard wins over a waiting verdict', () => {
    const d = decideNextGoalState(
      { ...BASE, budgetTokens: 100 },
      outcome({ verdict: { status: 'waiting', reason: 'x' }, tokensThisTurn: 100 }),
    );
    expect(d.status).toBe('budgetLimited');
    expect(d.shouldFire).toBe(false);
  });

  it('continues + fires on a continue verdict', () => {
    const d = decideNextGoalState(BASE, outcome({ verdict: { status: 'continue', reason: 'wip' } }));
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(true);
    expect(d.turnsUsed).toBe(1);
  });

  it('treats a missing verdict as continue', () => {
    const d = decideNextGoalState(BASE, outcome({ verdict: null }));
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(true);
  });

  it('stops at the token budget when budgetTokens is set', () => {
    const prev: GoalCounters = { ...BASE, tokensUsed: 900, budgetTokens: 1000 };
    const d = decideNextGoalState(prev, outcome({ verdict: { status: 'continue', reason: '' }, tokensThisTurn: 150 }));
    expect(d.tokensUsed).toBe(1050);
    expect(d.status).toBe('budgetLimited');
    expect(d.shouldFire).toBe(false);
    expect(d.lastReason).toContain('token budget');
  });

  it('never hits budgetLimited when budgetTokens is null', () => {
    const prev: GoalCounters = { ...BASE, tokensUsed: 5_000_000, budgetTokens: null };
    const d = decideNextGoalState(prev, outcome({ verdict: { status: 'continue', reason: '' }, tokensThisTurn: 9_999_999 }));
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(true);
  });

  it('stops at max turns when maxTurns is set', () => {
    const prev: GoalCounters = { ...BASE, turnsUsed: 9, maxTurns: 10 };
    const d = decideNextGoalState(prev, outcome({ verdict: { status: 'continue', reason: '' } }));
    expect(d.turnsUsed).toBe(10);
    expect(d.status).toBe('budgetLimited');
    expect(d.lastReason).toContain('max turns');
  });

  it('has no turn cap when maxTurns is null — continues past arbitrarily many turns', () => {
    const prev: GoalCounters = { ...BASE, turnsUsed: 999, maxTurns: null };
    const d = decideNextGoalState(prev, outcome({ verdict: { status: 'continue', reason: '' } }));
    expect(d.turnsUsed).toBe(1000);
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(true);
  });

  it('increments no-progress streak on empty turns and pauses at noProgressLimit', () => {
    const prev: GoalCounters = { ...BASE, noProgressStreak: 2, noProgressLimit: 3 };
    const d = decideNextGoalState(prev, outcome({ sawToolUse: false, verdict: { status: 'continue', reason: '' } }));
    expect(d.noProgressStreak).toBe(3);
    expect(d.status).toBe('paused');
    expect(d.shouldFire).toBe(false);
  });

  it('resets no-progress streak when a turn uses tools', () => {
    const prev: GoalCounters = { ...BASE, noProgressStreak: 2, noProgressLimit: 3 };
    const d = decideNextGoalState(prev, outcome({ sawToolUse: true, verdict: { status: 'continue', reason: '' } }));
    expect(d.noProgressStreak).toBe(0);
    expect(d.status).toBe('active');
  });

  it('never pauses on empty turns when noProgressLimit is null', () => {
    const prev: GoalCounters = { ...BASE, noProgressStreak: 50, noProgressLimit: null };
    const d = decideNextGoalState(prev, outcome({ sawToolUse: false, verdict: { status: 'continue', reason: '' } }));
    expect(d.status).toBe('active');
    expect(d.shouldFire).toBe(true);
  });
});

describe('deriveObjectiveFromAnswers', () => {
  it('returns the single answer for a clean single-question single-select', () => {
    expect(deriveObjectiveFromAnswers({ '你想做什么?': '整理工作环境' })).toBe('整理工作环境');
  });
  it('returns null for multiple questions (ambiguous)', () => {
    expect(deriveObjectiveFromAnswers({ q1: 'a', q2: 'b' })).toBeNull();
  });
  it('returns null when all answers are empty / skipped', () => {
    expect(deriveObjectiveFromAnswers({ q1: '   ', q2: '' })).toBeNull();
    expect(deriveObjectiveFromAnswers({})).toBeNull();
  });
  it('returns null for a multi-select (JSON array) answer', () => {
    expect(deriveObjectiveFromAnswers({ q: '["a","b"]' })).toBeNull();
  });
  it('handles null / non-object', () => {
    expect(deriveObjectiveFromAnswers(null)).toBeNull();
    expect(deriveObjectiveFromAnswers(undefined)).toBeNull();
  });
});

describe('questionsLookLikeGoalClarification', () => {
  it('is true when some option label equals the current objective verbatim', () => {
    expect(
      questionsLookLikeGoalClarification(
        [{ options: [{ label: '想想' }, { label: '整理工作环境' }] }],
        '想想',
      ),
    ).toBe(true);
  });
  it('matches with surrounding whitespace trimmed on both sides', () => {
    expect(questionsLookLikeGoalClarification([{ options: [{ label: '  想想 ' }] }], ' 想想 ')).toBe(true);
  });
  it('is false for an arbitrary work question (no verbatim-goal option)', () => {
    expect(
      questionsLookLikeGoalClarification(
        [{ options: [{ label: 'staging' }, { label: 'prod' }] }],
        '修复登录 bug',
      ),
    ).toBe(false);
  });
  it('is false for missing / empty questions or empty objective', () => {
    expect(questionsLookLikeGoalClarification(undefined, '想想')).toBe(false);
    expect(questionsLookLikeGoalClarification([], '想想')).toBe(false);
    expect(questionsLookLikeGoalClarification([{ options: [{ label: '想想' }] }], '   ')).toBe(false);
    expect(questionsLookLikeGoalClarification([{}], '想想')).toBe(false);
  });
});

class FakeSession implements SessionLike {
  readonly id: string;
  readonly agentKind: SessionLike['agentKind'];
  readonly sends: Array<{ content: string; originKind?: string; executionActor?: unknown }> = [];
  private listener: ((event: AgentEvent) => void) | null = null;
  running = false;
  generation = 0;

  getTurnGeneration(): number {
    return this.generation;
  }

  constructor(id: string, agentKind: SessionLike['agentKind'] = 'claude-code') {
    this.id = id;
    this.agentKind = agentKind;
  }

  async send(
    message: { type: 'user'; content: string } | string,
    opts?: { origin?: { kind?: string }; executionActor?: unknown; onDispatching?: () => void; onAccepted?: () => void | Promise<void>; signal?: AbortSignal },
  ): Promise<SessionSendResult> {
    const content = typeof message === 'string' ? message : message.content;
    this.sends.push({ content, originKind: opts?.origin?.kind, executionActor: opts?.executionActor });
    opts?.onDispatching?.();
    const accepted = opts?.onAccepted?.();
    if (accepted) await accepted;
    return { accepted: true };
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  hasListener(): boolean {
    return this.listener !== null;
  }

  isTurnRunning(): boolean {
    return this.running;
  }

  async abort(): Promise<void> {
    this.running = false;
    this.emit({
      type: 'error',
      data: { isTerminal: true, message: 'AbortError: aborted' },
      source: 'claude-code',
      turnOrigin: { kind: 'goal' },
    } as never);
  }

  emit(event: AgentEvent): void {
    this.listener?.(event);
  }

  emitGoalTurn(opts: { toolUse?: boolean; verdictJson?: string; tokens?: number; origin?: 'goal' | 'user' }): void {
    const originKind = opts.origin ?? 'goal';
    if (opts.toolUse) {
      this.emit({ type: 'tool_use', data: { name: 'Bash' } });
    }
    if (opts.verdictJson) {
      this.emit({ type: 'text', data: { text: opts.verdictJson, isFinal: true } });
    }
    this.emit({ type: 'status', data: { isRunning: false, tokenUsage: opts.tokens ?? 0 } });
    this.emit({ type: 'done', data: {}, turnOrigin: { kind: originKind } as never });
  }

  emitErrorTurn(data: Record<string, unknown>): void {
    this.emit({
      type: 'error',
      data: { isTerminal: true, ...data },
      source: 'claude-code',
      turnOrigin: { kind: 'goal' },
    } as never);
  }
}

class FakeStorage implements GoalStorageLike {
  private rows = new Map<string, GoalState>();
  async get(sessionId: string): Promise<GoalState | null> {
    return this.rows.get(sessionId) ?? null;
  }
  async upsert(state: GoalState): Promise<void> {
    this.rows.set(state.sessionId, { ...state });
  }
  async update(sessionId: string, patch: Partial<GoalState>): Promise<GoalState | null> {
    const existing = this.rows.get(sessionId);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.rows.set(sessionId, next);
    return { ...next };
  }
  async clear(sessionId: string): Promise<void> {
    this.rows.delete(sessionId);
  }
  async listActive(): Promise<GoalState[]> {
    return [...this.rows.values()].filter((s) => s.status === 'active');
  }
  async listUsageLimited(): Promise<GoalState[]> {
    return [...this.rows.values()].filter((s) => s.status === 'usageLimited');
  }

  async set(state: GoalState): Promise<void> {
    this.rows.set(state.sessionId, { ...state });
  }
  async updateIf(expected: GoalState, patch: Partial<GoalState>): Promise<GoalState | null> {
    const existing = this.rows.get(expected.sessionId);
    if (!existing || JSON.stringify(existing) !== JSON.stringify(expected)) return null;
    return this.update(expected.sessionId, patch);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 10));

const DEFAULT_LIMITS: GoalLimits = { maxTurns: 20, budgetTokens: null, noProgressLimit: 3 };

function makeController(depOverrides: Partial<GoalControllerDeps> = {}) {
  const storage = new FakeStorage();
  const session = new FakeSession('s1');
  const updates: GoalStatusUpdate[] = [];
  const completions: Array<{ sessionId: string; summary: GoalCompletionSummary }> = [];
  const persistedLimits: GoalLimits[] = [];
  const notices: Array<{ sessionId: string; kind: string }> = [];
  const userMessages: Array<{ sessionId: string; content: string; updated?: boolean }> = [];
  const stopped = vi.fn();
  const userDispatched = vi.fn();
  let accountLimit: AccountLimitInfo | null = null;
  let hydratable = true;
  const deps: GoalControllerDeps = {
    storage,
    commitEdit: async ({ expected, normalized, at }, assertCurrent, noteCommitted) => {
      assertCurrent();
      const state = { ...expected, ...normalized };
      const over = (state.maxTurns !== null && state.turnsUsed >= state.maxTurns)
        || (state.budgetTokens !== null && state.tokensUsed >= state.budgetTokens);
      const retireTurn = expected.status === 'active' && over;
      const updated = await storage.update(expected.sessionId, { ...normalized, updatedAt: at,
        ...(retireTurn ? { status: 'budgetLimited', lastReason: 'budget limit lowered below current usage' } : {}),
      });
      if (!updated) throw new Error('Goal disappeared');
      const edited = normalized.objective !== undefined && normalized.objective !== expected.objective;
      if (edited) await deps.persistUserMessage?.(expected.sessionId, updated.objective, { goalObjective: { updated: true } });
      noteCommitted();
      return { state: updated, retireTurn, resume: edited && ['paused','blocked','usageLimited'].includes(updated.status)
        ? 'objective' : updated.status === 'budgetLimited' && !over ? 'budget' : null };
    },
    getSession: (id) => (id === 's1' ? session : undefined),
    ensureSession: async (id) => (hydratable && id === 's1' ? session : undefined),
    isSessionInTurn: () => false,
    stopActiveGoalTurn: () => {},
    emitStatus: (u) => updates.push(u),
    onGoalStopped: stopped,
    onGoalUserDispatched: userDispatched,
    getDefaults: () => ({ ...DEFAULT_LIMITS }),
    persistGoalSettingsOverride: (l) => persistedLimits.push(l),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => 1000,
    continuationDebounceMs: 0,
    persistGoalCompletion: async (sessionId, summary) => {
      completions.push({ sessionId, summary });
    },
    getAccountLimit: async () => accountLimit,
    persistGoalNotice: async (sessionId, kind) => {
      notices.push({ sessionId, kind });
    },
    persistUserMessage: async (sessionId, content, opts) => {
      userMessages.push({ sessionId, content, updated: opts?.goalObjective?.updated });
    },
    ...depOverrides,
  };
  const controller = new GoalController({ ...deps, onIntervention: onUiSessionIntervention });
  return {
    controller,
    storage,
    session,
    updates,
    completions,
    persistedLimits,
    notices,
    userMessages,
    stopped,
    userDispatched,
    setAccountLimit: (v: AccountLimitInfo | null) => {
      accountLimit = v;
    },
    setHydratable: (v: boolean) => {
      hydratable = v;
    },
  };
}

function seededGoal(partial: Partial<GoalState> = {}): GoalState {
  return {
    sessionId: 's1',
    objective: 'old objective',
    status: 'active',
    budgetTokens: null,
    maxTurns: null,
    noProgressLimit: null,
    turnsUsed: 0,
    tokensUsed: 0,
    noProgressStreak: 0,
    usageResetAt: null,
    networkFirstFailedAt: null,
    networkOnlineAttempts: 0,
    lastReason: null,
    agentKind: 'claude-code',
    startedAt: 100,
    updatedAt: 100,
    ...partial,
  };
}

function startGoal(h: ReturnType<typeof makeController>, objective = 'make tests pass'): Promise<GoalState | null> {
  return h.controller.setGoal({ sessionId: 's1', objective, agentKind: 'claude-code' });
}

describe('GoalController', () => {
  let h: ReturnType<typeof makeController>;
  beforeEach(() => {
    resetUiContinuationListenersForTest();
    h = makeController();
  });

  it('reports one handoff when a goal is cleared, not on its intermediate turns', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```' });
    await tick();
    expect(h.stopped).not.toHaveBeenCalled();
    await h.controller.clearGoal('s1');
    expect(h.stopped).toHaveBeenCalledExactlyOnceWith('s1', 1000);
    await h.controller.clearGoal('s1');
    expect(h.stopped).toHaveBeenCalledTimes(1);
  });

  it('reports accepted manual starts and resumes, but not intermediate goal rounds', async () => {
    try {
      await startGoal(h);
      expect(h.userDispatched).toHaveBeenCalledExactlyOnceWith('s1', 1000);
      h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```' });
      await tick();
      expect(h.session.sends).toHaveLength(2);
      expect(h.userDispatched).toHaveBeenCalledTimes(1);
      await h.controller.pauseGoal('s1');
      await h.controller.resumeGoal('s1');
      expect(h.session.sends).toHaveLength(3);
      expect(h.userDispatched).toHaveBeenCalledTimes(2);
    } finally { await h.controller.dispose(); }
  });

  it('blocks an unconfirmed dispatch without retrying duplicate Goal work', async () => {
    const local = makeController();
    vi.spyOn(local.session, 'send').mockImplementation(async (
      _message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ) => {
      opts?.onDispatching?.();
      throw new TurnDispatchUnconfirmedError('Pi prompt acceptance timed out');
    });

    await local.controller.setGoal({ sessionId: 's1', objective: 'finish the work' });

    expect(local.session.send).toHaveBeenCalledTimes(1);
    expect(local.userDispatched).not.toHaveBeenCalled();
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      turnsUsed: 0,
      lastReason: expect.stringContaining('Pi prompt acceptance timed out'),
    });
  });

  it('rejects a new Goal when its dormant agent session cannot be restored', async () => {
    const local = makeController();
    local.setHydratable(false);

    await expect(local.controller.setGoal({
      sessionId: 's1',
      objective: 'finish the work',
      agentKind: 'pi',
    })).rejects.toBeInstanceOf(GoalSessionRestoreError);

    expect(local.session.sends).toHaveLength(0);
    expect(await local.storage.get('s1')).toBeNull();
  });

  it('blocks and rejects a Goal edit when its session cannot be restored', async () => {
    const local = makeController();
    await local.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));
    local.setHydratable(false);

    await expect(local.controller.setGoal({
      sessionId: 's1',
      objective: 'new objective',
    })).rejects.toBeInstanceOf(GoalSessionRestoreError);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      objective: 'old objective',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('blocks a Goal edit when session restoration throws and preserves the old objective', async () => {
    const local = makeController({
      ensureSession: async () => {
        throw new Error('agent bootstrap failed');
      },
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));

    await expect(local.controller.setGoal({
      sessionId: 's1',
      objective: 'new objective',
    })).rejects.toBeInstanceOf(GoalSessionRestoreError);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      objective: 'old objective',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('surfaces a non-retryable first-turn send failure as blocked instead of active at zero turns', async () => {
    const local = makeController();
    vi.spyOn(local.session, 'send').mockRejectedValue(new Error('provider authentication failed'));

    await local.controller.setGoal({ sessionId: 's1', objective: 'finish the work' });

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      turnsUsed: 0,
      lastReason: expect.stringContaining('provider authentication failed'),
    });
  });

  it('keeps dispatch owners clean when the route-lock release throws', async () => {
    const releaseAgentSwitchLock = vi.fn(() => {
      throw new Error('route lock release failed');
    });
    const acquirePendingAgentSwitch = vi.fn(async () => releaseAgentSwitchLock);
    const local = makeController({ acquirePendingAgentSwitch });

    await local.controller.setGoal({ sessionId: 's1', objective: 'keep advancing' });
    expect(local.session.sends).toHaveLength(1);

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"next"}\n```',
      tokens: 10,
    });
    await vi.waitFor(() => {
      expect(local.session.sends).toHaveLength(2);
      expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2);
      expect(releaseAgentSwitchLock).toHaveBeenCalledTimes(2);
    });
  });

  it('propagates a typed restore error when the route switch closes the initially ensured session', async () => {
    const session = new FakeSession('s1', 'pi');
    let ensureCalls = 0;
    const local = makeController({
      getSession: () => session,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls === 1 ? session : undefined;
      },
      acquirePendingAgentSwitch: async () => () => {},
    });

    await expect(local.controller.setGoal({
      sessionId: 's1',
      objective: 'recover after the switch',
      agentKind: 'pi',
    })).rejects.toBeInstanceOf(GoalSessionRestoreError);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(session.sends).toHaveLength(0);
  });

  it('propagates a typed restore error when manual Resume loses its session after route switching', async () => {
    const session = new FakeSession('s1', 'pi');
    let ensureCalls = 0;
    const local = makeController({
      getSession: () => session,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls === 1 ? session : undefined;
      },
      acquirePendingAgentSwitch: async () => () => {},
    });
    await local.storage.set(seededGoal({ status: 'blocked', agentKind: 'pi' }));

    await expect(local.controller.resumeGoal('s1')).rejects.toBeInstanceOf(
      GoalSessionRestoreError,
    );

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(session.sends).toHaveLength(0);
  });

  it('setGoal creates a new goal directly with default limits and fires the first turn', async () => {
    await h.controller.setGoal({ sessionId: 's1', objective: 'ship the feature' });
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.objective).toBe('ship the feature');
    expect(st?.turnsUsed).toBe(0);
    expect(st?.maxTurns).toBe(DEFAULT_LIMITS.maxTurns);
    expect(st?.budgetTokens).toBe(DEFAULT_LIMITS.budgetTokens);
    expect(st?.noProgressLimit).toBe(DEFAULT_LIMITS.noProgressLimit);
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('[Goal] Work autonomously toward this goal');
    expect(h.session.sends[0].content).toContain('ship the feature');
    expect(h.session.sends[0].content).toContain('goal_status');
    expect(h.session.sends[0].content).not.toContain('goal_setup');
    expect(h.persistedLimits).toHaveLength(0);
  });

  it('applies a deferred agent switch before Goal sends and uses the refreshed live session', async () => {
    const oldSession = new FakeSession('s1', 'claude-code');
    const switchedSession = new FakeSession('s1', 'codex');
    let live = oldSession;
    const releaseAgentSwitchLock = vi.fn();
    const acquirePendingAgentSwitch = vi.fn(async () => {
      live = switchedSession;
      return releaseAgentSwitchLock;
    });
    const local = makeController({
      getSession: () => live,
      ensureSession: async () => live,
      acquirePendingAgentSwitch,
    });

    await local.controller.setGoal({
      sessionId: 's1',
      objective: 'continue on the selected engine',
      agentKind: 'claude-code',
    });

    expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('s1');
    expect(oldSession.sends).toHaveLength(0);
    expect(switchedSession.sends).toHaveLength(1);
    expect(switchedSession.sends[0].originKind).toBe('goal');
    expect(releaseAgentSwitchLock).toHaveBeenCalledTimes(1);
  });

  it('migrates the Goal listener to the switched session so the new engine turn can finalize (reviewer P1)', async () => {
    const oldSession = new FakeSession('s1', 'claude-code');
    const switchedSession = new FakeSession('s1', 'codex');
    let live: FakeSession = oldSession;
    const acquirePendingAgentSwitch = vi.fn(async () => {
      live = switchedSession;
      return () => {};
    });
    const local = makeController({
      getSession: () => live,
      ensureSession: async () => live,
      acquirePendingAgentSwitch,
    });

    await local.controller.setGoal({
      sessionId: 's1',
      objective: 'finish on the new engine',
      agentKind: 'claude-code',
    });
    expect(switchedSession.sends).toHaveLength(1);

    oldSession.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"stale"}\n```',
      tokens: 7,
    });
    await tick();
    expect(local.completions).toHaveLength(0);
    expect(await local.storage.get('s1')).not.toBeNull();

    switchedSession.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"green"}\n```',
      tokens: 42,
    });
    await tick();
    expect(local.completions).toHaveLength(1);
    expect(local.completions[0].summary.reason).toBe('green');
    expect(await local.storage.get('s1')).toBeNull();
  });

  it('backs off once after an explicit provider rejection, then accepts without duplicate dispatch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const order: string[] = [];
    const beforeDispatchUserTurn = vi.fn(async () => {
      order.push('baseline');
    });
    const onUndispatchedUserTurn = vi.fn(() => {
      order.push('abort');
    });
    const local = makeController({
      beforeDispatchUserTurn,
      onUndispatchedUserTurn,
      now: () => Date.now(),
      continuationDebounceMs: 150,
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      order.push('send');
      attempts += 1;
      await opts?.onAccepted?.();
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'ship the feature' });

      expect(order).toEqual(['baseline', 'send', 'abort']);
      expect(local.userDispatched).not.toHaveBeenCalled();
      expect(onUndispatchedUserTurn).toHaveBeenCalledWith('s1');
      expect(await local.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0 });

      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(499);
      expect(local.session.sends).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(order).toEqual(['baseline', 'send', 'abort', 'baseline', 'send']);
      expect(beforeDispatchUserTurn).toHaveBeenCalledTimes(2);
      expect(onUndispatchedUserTurn).toHaveBeenCalledTimes(1);
      expect(local.session.sends).toHaveLength(2);
      expect(local.userDispatched).toHaveBeenCalledExactlyOnceWith('s1', 1_500);
      expect(await local.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0 });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['create', 'edit'] as const)(
    'preserves the %s lifecycle when the final status read fails after provider rejection',
    async (mode) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const local = makeController({ now: () => Date.now() });
      const originalGet = local.storage.get.bind(local.storage);
      let failNextRead = false;
      vi.spyOn(local.storage, 'get').mockImplementation(async (sessionId) => {
        if (failNextRead) {
          failNextRead = false;
          throw new Error('final status read unavailable');
        }
        return originalGet(sessionId);
      });
      let attempts = 0;
      vi.spyOn(local.session, 'send').mockImplementation(async (
        message: Parameters<FakeSession['send']>[0],
        opts: Parameters<FakeSession['send']>[1],
      ): Promise<SessionSendResult> => {
        const content = typeof message === 'string' ? message : message.content;
        local.session.sends.push({ content, originKind: opts?.origin?.kind });
        attempts += 1;
        opts?.onDispatching?.();
        if (attempts === 1) {
          failNextRead = true;
          return { accepted: false, reason: 'provider-rejected-before-dispatch' };
        }
        return { accepted: true };
      });
      const internals = local.controller as unknown as {
        turns: Map<string, unknown>;
        timers: Map<string, ReturnType<typeof setTimeout>>;
        unsubscribers: Map<string, () => void>;
        dispatchRejectionRetries: Map<string, unknown>;
      };

      try {
        if (mode === 'edit') {
          await local.storage.set(seededGoal({ status: 'paused', objective: 'old objective' }));
        }

        await expect(
          local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' }),
        ).rejects.toThrow('final status read unavailable');

        expect(local.session.sends).toHaveLength(1);
        expect(internals.turns.has('s1')).toBe(true);
        expect(internals.timers.has('s1')).toBe(true);
        expect(internals.unsubscribers.has('s1')).toBe(true);
        expect(internals.dispatchRejectionRetries.has('s1')).toBe(true);
        expect(await originalGet('s1')).toMatchObject({
          status: 'active',
          objective: 'replacement objective',
          turnsUsed: 0,
        });

        await local.controller.resumeOnOpen('s1');
        expect(local.session.sends).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(499);
        expect(local.session.sends).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(local.session.sends).toHaveLength(2);
        expect(internals.dispatchRejectionRetries.has('s1')).toBe(false);
        expect(internals.unsubscribers.has('s1')).toBe(true);

        local.session.emitGoalTurn({
          toolUse: true,
          verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
          tokens: 10,
        });
        await vi.waitFor(async () => {
          expect(await originalGet('s1')).toBeNull();
        });
        expect(internals.turns.has('s1')).toBe(false);
        expect(internals.timers.has('s1')).toBe(false);
        expect(internals.unsubscribers.has('s1')).toBe(false);
      } finally {
        local.controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('backs off persistent provider rejection and blocks after four confirmed non-dispatches', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const beforeDispatchUserTurn = vi.fn(async () => {});
    const onUndispatchedUserTurn = vi.fn();
    const local = makeController({
      beforeDispatchUserTurn,
      onUndispatchedUserTurn,
      now: () => Date.now(),
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'ship the feature' });
      expect(local.session.sends).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(499);
      expect(local.session.sends).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(local.session.sends).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(999);
      expect(local.session.sends).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(local.session.sends).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(local.session.sends).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);

      expect(local.session.sends).toHaveLength(4);
      expect(beforeDispatchUserTurn).toHaveBeenCalledTimes(4);
      expect(onUndispatchedUserTurn).toHaveBeenCalledTimes(4);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked',
        turnsUsed: 0,
        tokensUsed: 0,
        lastReason: expect.stringContaining('provider repeatedly rejected attempts'),
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(local.session.sends).toHaveLength(4);
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('blocks when confirmed provider rejections exceed the retry time window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'ship the feature' });
      vi.setSystemTime(16_001);
      await vi.advanceTimersByTimeAsync(500);

      expect(local.session.sends).toHaveLength(1);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked',
        turnsUsed: 0,
        lastReason: expect.stringContaining('provider repeatedly rejected attempts'),
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('gives a replacement objective a fresh rejection budget during backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      await vi.advanceTimersByTimeAsync(500);
      expect(local.session.sends).toHaveLength(2);

      await local.controller.updateGoal('s1', { objective: 'replacement objective' });
      await vi.advanceTimersByTimeAsync(0);
      expect(local.session.sends).toHaveLength(3);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
      });

      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(local.session.sends).toHaveLength(6);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked',
        objective: 'replacement objective',
        turnsUsed: 0,
        lastReason: expect.stringContaining('provider repeatedly rejected attempts'),
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('fences the old rejection timer while setGoal replacement waits for hydration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let ensureCalls = 0;
    let releaseHydration!: (session: SessionLike | undefined) => void;
    const pendingHydration = new Promise<SessionLike | undefined>((resolve) => {
      releaseHydration = resolve;
    });
    const local = makeController({
      now: () => Date.now(),
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls === 3 ? pendingHydration : local.session;
      },
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const replacement = local.controller.setGoal({
        sessionId: 's1',
        objective: 'replacement objective',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureCalls).toBe(3);

      await vi.advanceTimersByTimeAsync(500);
      expect(local.session.sends).toHaveLength(1);

      releaseHydration(local.session);
      await replacement;
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('fences the old rejection timer while an objective marker is persisting', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releaseMarker!: () => void;
    const pendingMarker = new Promise<void>((resolve) => {
      releaseMarker = resolve;
    });
    const local = makeController({
      now: () => Date.now(),
      persistUserMessage: async (_sessionId, _content, opts) => {
        if (opts?.goalObjective?.updated) await pendingMarker;
      },
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const update = local.controller.updateGoal('s1', { objective: 'replacement objective' });
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(500);
      expect(local.session.sends).toHaveLength(1);

      releaseMarker();
      await update;
      await vi.advanceTimersByTimeAsync(0);
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('resets a rejected dispatch after an edit commits even when history publication fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    const committed = Promise.withResolvers<void>();
    const failPublication = Promise.withResolvers<void>();
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    });
    local.controller['deps'].commitEdit = async ({ expected, normalized, at }, assertCurrent, noteCommitted) => {
      assertCurrent();
      const updated = await local.storage.update(expected.sessionId, { ...normalized, updatedAt: at });
      if (!updated) throw new Error('Goal disappeared');
      noteCommitted();
      committed.resolve();
      await failPublication.promise;
      throw new Error('goal history publish failed');
    };

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const controllerState = local.controller as unknown as {
        dispatchRejectionRetries: Map<string, { attempts: number; firstRejectedAt: number; retryNotBefore: number }>;
        timers: Map<string, ReturnType<typeof setTimeout>>;
      };
      expect({
        sendCount: local.session.sends.length,
        storedObjective: (await local.storage.get('s1'))?.objective,
        retryAttempts: controllerState.dispatchRejectionRetries.get('s1')?.attempts,
        hasRetryTimer: controllerState.timers.has('s1'),
      }).toEqual({ sendCount: 1, storedObjective: 'old objective', retryAttempts: 1, hasRetryTimer: true });
      expect(controllerState.dispatchRejectionRetries.get('s1')?.attempts).toBe(1);
      const retryTimer = controllerState.timers.get('s1');
      expect(retryTimer).toBeDefined();
      clearTimeout(retryTimer);
      controllerState.timers.delete('s1');
      vi.setSystemTime(1_500);
      const update = local.controller.updateGoal('s1', { objective: 'new objective' });
      await committed.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(local.session.sends).toHaveLength(1);
      failPublication.resolve();
      await expect(update).rejects.toThrow('goal history publish failed');
      await vi.advanceTimersByTimeAsync(0);
      expect(local.session.sends.at(-1)?.content).toContain('new objective');
      expect(controllerState.dispatchRejectionRetries.get('s1')?.attempts).toBe(1);
    } finally {
      failPublication.resolve();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a rejected-goal retry after the post-failure state read is unavailable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releasePreflight!: () => void;
    const preflightGate = new Promise<boolean>((resolve) => {
      releasePreflight = () => resolve(true);
    });
    let markPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => {
      markPreflightStarted = resolve;
    });
    let gatePreflight = false;
    const local = makeController({
      now: () => Date.now(),
      ensureInputReady: async () => {
        if (!gatePreflight) return true;
        markPreflightStarted();
        return preflightGate;
      },
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });
    local.controller['deps'].commitEdit = async () => {
      throw new Error('goal transaction failed');
    };
    let retryAdvance: ReturnType<typeof vi.advanceTimersByTimeAsync> | undefined;

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      gatePreflight = true;
      retryAdvance = vi.advanceTimersByTimeAsync(500);
      await preflightStarted;
      const originalGet = local.storage.get.bind(local.storage);
      let stateReads = 0;
      vi.spyOn(local.storage, 'get').mockImplementation(async (sessionId) => {
        stateReads += 1;
        if (stateReads === 2) throw new Error('transient goal state read failure');
        return originalGet(sessionId);
      });

      await expect(local.controller.updateGoal('s1', { objective: 'replacement objective' }))
        .rejects.toThrow('goal transaction failed');
      expect(stateReads).toBe(2);
      releasePreflight();
      await retryAdvance;
      await vi.advanceTimersByTimeAsync(1_500);

      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('old objective');
      expect(await originalGet('s1')).toMatchObject({ status: 'active', objective: 'old objective' });
    } finally {
      releasePreflight();
      await retryAdvance;
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('fences a rejection retry awaiting input readiness when the objective changes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releasePreflight!: () => void;
    const preflightGate = new Promise<boolean>((resolve) => {
      releasePreflight = () => resolve(true);
    });
    let markPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => {
      markPreflightStarted = resolve;
    });
    let gatePreflight = false;
    const local = makeController({
      now: () => Date.now(),
      ensureInputReady: async () => {
        if (!gatePreflight) return true;
        markPreflightStarted();
        return preflightGate;
      },
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      gatePreflight = true;
      const retry = (local.controller as unknown as {
        fireTurn(sessionId: string): Promise<void>;
      }).fireTurn('s1');
      await preflightStarted;

      await local.controller.updateGoal('s1', { objective: 'replacement objective' });
      releasePreflight();
      await retry;
      await vi.advanceTimersByTimeAsync(500);

      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('restores the old objective retry budget when its update fails before commit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      vi.spyOn(local.storage, 'update').mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(
        local.controller.updateGoal('s1', { objective: 'replacement objective' }),
      ).rejects.toThrow('storage unavailable');

      await vi.advanceTimersByTimeAsync(499);
      expect(local.session.sends).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('old objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'old objective',
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('aborts a retry still inside the dispatch gate before replacing the Goal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    let markRetryStarted!: () => void;
    const retryStarted = new Promise<void>((resolve) => {
      markRetryStarted = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      if (attempts === 1) {
        opts?.onDispatching?.();
        return { accepted: false, reason: 'provider-rejected-before-dispatch' };
      }
      if (attempts === 2) {
        markRetryStarted();
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      }
      opts?.onDispatching?.();
      return { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const retryAdvance = vi.advanceTimersByTimeAsync(500);
      await retryStarted;

      const replacement = local.controller.setGoal({
        sessionId: 's1',
        objective: 'replacement objective',
      });
      await Promise.all([retryAdvance, replacement]);

      expect(local.session.sends).toHaveLength(3);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('aborts a retry after onDispatching before replacing the Goal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    let markRetryStarted!: () => void;
    let releaseRetry!: (result: SessionSendResult) => void;
    const retryStarted = new Promise<void>((resolve) => {
      markRetryStarted = resolve;
    });
    const pendingRetry = new Promise<SessionSendResult>((resolve) => {
      releaseRetry = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      if (attempts === 1) {
        return { accepted: false, reason: 'provider-rejected-before-dispatch' };
      }
      if (attempts === 2) {
        local.session.running = true;
        markRetryStarted();
        return pendingRetry;
      }
      return { accepted: true };
    });
    vi.spyOn(local.session, 'abort').mockImplementation(async () => {
      local.session.running = false;
      releaseRetry({ accepted: false, reason: 'cancelled-before-dispatch' });
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const retryAdvance = vi.advanceTimersByTimeAsync(500);
      await retryStarted;

      const replacement = local.controller.setGoal({
        sessionId: 's1',
        objective: 'replacement objective',
      });
      await Promise.all([retryAdvance, replacement]);

      expect(local.session.abort).toHaveBeenCalledTimes(1);
      expect(local.session.sends).toHaveLength(3);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects updateGoal while an old-objective retry acceptance is unresolved', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    let markRetryStarted!: () => void;
    let releaseRetry!: (result: SessionSendResult) => void;
    const retryStarted = new Promise<void>((resolve) => {
      markRetryStarted = resolve;
    });
    const pendingRetry = new Promise<SessionSendResult>((resolve) => {
      releaseRetry = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      if (attempts === 1) {
        return { accepted: false, reason: 'provider-rejected-before-dispatch' };
      }
      markRetryStarted();
      return pendingRetry;
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      const retryAdvance = vi.advanceTimersByTimeAsync(500);
      await retryStarted;

      await expect(
        local.controller.updateGoal('s1', { objective: 'replacement objective' }),
      ).rejects.toThrow('current goal dispatch is still being accepted');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'old objective',
      });

      releaseRetry({ accepted: true });
      await retryAdvance;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(local.session.sends).toHaveLength(2);
      expect(await local.storage.get('s1')).toMatchObject({ objective: 'old objective' });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('restores the old rejection owner when replacement state lookup fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      vi.spyOn(local.storage, 'get').mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(
        local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' }),
      ).rejects.toThrow('storage unavailable');

      await vi.advanceTimersByTimeAsync(500);
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('old objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'old objective',
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('restores the old retry when setGoal replacement fails before objective commit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      vi.spyOn(local.storage, 'update').mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(
        local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' }),
      ).rejects.toThrow('storage unavailable');

      await vi.advanceTimersByTimeAsync(500);
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('old objective');
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'old objective',
      });
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('continues the committed replacement when its objective marker fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({
      now: () => Date.now(),
      persistUserMessage: async (_sessionId, _content, opts) => {
        if (opts?.goalObjective?.updated) throw new Error('marker unavailable');
      },
    });
    let attempts = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      attempts += 1;
      opts?.onDispatching?.();
      return attempts === 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
        : { accepted: true };
    });

    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      await expect(
        local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' }),
      ).rejects.toThrow('marker unavailable');

      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(local.session.sends).toHaveLength(2);
      expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('setGoal create resolves agentKind from the ensured (resumed) session for a dormant Codex session (no claude-code fallback)', async () => {
    const storage = new FakeStorage();
    const codexSession = new FakeSession('s1', 'codex');
    const deps: GoalControllerDeps = {
      storage,
      getSession: () => undefined,
      ensureSession: async () => codexSession,
      isSessionInTurn: () => false,
      stopActiveGoalTurn: () => {},
      emitStatus: () => {},
      getDefaults: () => ({ ...DEFAULT_LIMITS }),
      persistGoalSettingsOverride: () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => 1000,
      continuationDebounceMs: 0,
      persistGoalCompletion: async () => {},
      getAccountLimit: async () => null,
      persistGoalNotice: async () => {},
      persistUserMessage: async () => {},
    };
    const controller = new GoalController({ ...deps, onIntervention: onUiSessionIntervention });
    await controller.setGoal({ sessionId: 's1', objective: '修一修' });
    expect((await storage.get('s1'))?.agentKind).toBe('codex');
  });

  it.each([
    { maxTurns: 8, budgetTokens: 1200, turnsUsed: 5, tokensUsed: 1000 },
    { maxTurns: 8, budgetTokens: null, turnsUsed: 5, tokensUsed: 900 },
    { maxTurns: null, budgetTokens: 1200, turnsUsed: 4, tokensUsed: 1000 },
  ])('setGoal raises only the supplied budgets without resetting usage: %j', async ({
    maxTurns, budgetTokens, turnsUsed, tokensUsed,
  }) => {
    const usage = { turnsUsed, tokensUsed, startedAt: 123 };
    await h.storage.set(seededGoal({
      ...usage, status: 'budgetLimited', maxTurns: 5, budgetTokens: 1000, noProgressLimit: 6,
    }));

    const limits = { maxTurns, budgetTokens, noProgressLimit: 3 };
    const result = await h.controller.setGoal({ sessionId: 's1', objective: 'finish the release', limits });
    const expected = {
      ...usage, maxTurns: maxTurns ?? 5, budgetTokens: budgetTokens ?? 1000, noProgressLimit: 6, status: 'active',
    };
    expect(result).toMatchObject(expected);
    expect(await h.storage.get('s1')).toMatchObject(expected);
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('finish the release');
    expect(h.persistedLimits).toHaveLength(0);
  });

  it.each([
    { maxTurns: null, budgetTokens: null, noProgressLimit: 3 },
    { maxTurns: null, budgetTokens: null, noProgressLimit: null },
    { maxTurns: 4, budgetTokens: null, noProgressLimit: 9 },
    { maxTurns: 8, budgetTokens: 900, noProgressLimit: 3 },
  ])('setGoal preserves exhausted budgets on text edits and respects lower limits: %j', async limits => {
    const usage = { turnsUsed: 5, tokensUsed: 1000, startedAt: 123 };
    await h.storage.set(seededGoal({
      ...usage, status: 'budgetLimited', maxTurns: 5, budgetTokens: 1100, noProgressLimit: 6,
    }));

    const result = await h.controller.setGoal({ sessionId: 's1', objective: 'new objective', limits });
    const expected = {
      ...usage, objective: 'new objective', status: 'budgetLimited',
      maxTurns: limits.maxTurns ?? 5, budgetTokens: limits.budgetTokens ?? 1100, noProgressLimit: 6,
    };
    expect(result).toMatchObject(expected);
    expect(await h.storage.get('s1')).toMatchObject(expected);
    expect(h.session.sends).toHaveLength(0);
    expect(h.persistedLimits).toHaveLength(0);
  });

  it('setGoal still stops when the explicit turn limit is already spent', async () => {
    await h.storage.set(seededGoal({ status: 'paused', turnsUsed: 5, maxTurns: 10 }));
    const limits = { maxTurns: 5, budgetTokens: null, noProgressLimit: 3 };
    const result = await h.controller.setGoal({ sessionId: 's1', objective: 'finish the release', limits });
    expect(result).toMatchObject({ status: 'budgetLimited', turnsUsed: 5, maxTurns: 5 });
    expect(h.session.sends).toHaveLength(0);
  });

  it('setGoal edits an existing goal directly, preserves counters/start, resets streak, and fires continuation', async () => {
    await h.storage.set(seededGoal({
      objective: 'previous objective',
      maxTurns: 10,
      budgetTokens: 1000,
      noProgressLimit: 3,
      turnsUsed: 3,
      tokensUsed: 400,
      noProgressStreak: 2,
      startedAt: 123,
      status: 'paused',
      usageResetAt: 999,
    }));
    await h.controller.setGoal({ sessionId: 's1', objective: 'new objective' });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('new objective');
    expect(st?.status).toBe('active');
    expect(st?.maxTurns).toBe(10);
    expect(st?.budgetTokens).toBe(1000);
    expect(st?.noProgressLimit).toBe(3);
    expect(st?.turnsUsed).toBe(3);
    expect(st?.tokensUsed).toBe(400);
    expect(st?.startedAt).toBe(123);
    expect(st?.noProgressStreak).toBe(0);
    expect(st?.usageResetAt).toBeNull();
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('new objective');
    expect(h.session.sends[0].content).toContain('[Goal] Continue working toward this goal');
    expect(h.persistedLimits).toHaveLength(0);
  });

  it('setGoal starts fresh from zero usage when storage holds a complete goal row', async () => {
    await h.storage.set(seededGoal({
      objective: 'finished objective',
      maxTurns: 3,
      budgetTokens: 500,
      noProgressLimit: 2,
      turnsUsed: 3,
      tokensUsed: 450,
      startedAt: 123,
      status: 'complete',
    }));
    await h.controller.setGoal({ sessionId: 's1', objective: 'brand new objective' });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('brand new objective');
    expect(st?.status).toBe('active');
    expect(st?.turnsUsed).toBe(0);
    expect(st?.tokensUsed).toBe(0);
    expect(st?.maxTurns).toBe(DEFAULT_LIMITS.maxTurns);
    expect(st?.budgetTokens).toBe(DEFAULT_LIMITS.budgetTokens);
    expect(st?.noProgressLimit).toBe(DEFAULT_LIMITS.noProgressLimit);
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('[Goal] Work autonomously toward this goal');
  });

  it('keeps a goal edit alive when a normal turn resets while session hydration is pending', async () => {
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls === 3 ? blockedEnsure : liveSession;
      },
      continuationDebounceMs: 60_000,
    });
    await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });

    const editPromise = local.controller.setGoal({ sessionId: 's1', objective: 'new objective' });
    await vi.waitFor(() => expect(ensureCalls).toBe(3));

    liveSession.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"normal turn finished"}\n```',
      tokens: 25,
    });
    await vi.waitFor(async () => {
      expect((await local.storage.get('s1'))?.turnsUsed).toBe(1);
    });

    releaseEnsure(liveSession);
    await expect(editPromise).resolves.toMatchObject({
      status: 'active',
      objective: 'new objective',
      turnsUsed: 1,
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'new objective',
      turnsUsed: 1,
    });
    expect(liveSession.sends.at(-1)?.content).toContain('new objective');
  });

  it('does not let a goal edit waiting for session hydration overwrite a later Stop', async () => {
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return blockedEnsure;
      },
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));

    const editPromise = local.controller.setGoal({ sessionId: 's1', objective: 'stale edit' });
    await vi.waitFor(() => expect(ensureCalls).toBe(1));
    await local.controller.pauseGoal('s1');
    releaseEnsure(liveSession);

    await expect(editPromise).resolves.toBeNull();
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'old objective',
    });
    expect(liveSession.sends).toHaveLength(0);
  });

  it('cancels goal creation when Stop lands while the new session is hydrating', async () => {
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return blockedEnsure;
      },
    });

    const createPromise = local.controller.setGoal({ sessionId: 's1', objective: 'do not resurrect' });
    await vi.waitFor(() => expect(ensureCalls).toBe(1));
    await local.controller.pauseGoal('s1');
    releaseEnsure(liveSession);

    await expect(createPromise).resolves.toBeNull();
    expect(await local.storage.get('s1')).toBeNull();
    expect(liveSession.sends).toHaveLength(0);
  });

  it('buildFirstTurnDirective tells the agent to use AskUserQuestion when concerned, mentions the budget, and keeps a blocked fallback', () => {
    const text = buildFirstTurnDirective('do the thing', { maxTurns: 20 });
    expect(text).toContain('AskUserQuestion');
    expect(text).toContain('20 turns');
    expect(text).toContain('"goal_status":"blocked"');
    expect(text).toContain('goal_status');
    expect(text).toContain('complete|continue|blocked|waiting');
    expect(text).toContain('NEVER use waiting to dodge work');
    expect(text).not.toContain('goal_assessment');
  });

  it('first plugin engine goal turn pursues the goal as written, without the clarification step', async () => {
    const pluginSession = new FakeSession('s1', 'acp');
    const local = makeController({ getSession: () => pluginSession, ensureSession: async () => pluginSession });
    await local.controller.setGoal({ sessionId: 's1', objective: 'ship the release notes' });
    await tick();
    expect((await local.storage.get('s1'))?.agentKind).toBe('acp');
    const first = pluginSession.sends[0]?.content ?? '';
    expect(first).toContain('ship the release notes');
    expect(first).toContain('goal_status');
    expect(first).not.toContain('AskUserQuestion');
    expect(first).not.toContain('refined_objective');
  });

  it('buildFirstTurnDirective omits the budget line when maxTurns is null', () => {
    const text = buildFirstTurnDirective('do the thing', { maxTurns: null });
    expect(text).toContain('AskUserQuestion');
    expect(text).not.toContain('turn budget');
  });

  it('buildFirstTurnDirective routes a vague goal to AskUserQuestion and reserves blocked for danger/credential', () => {
    const text = buildFirstTurnDirective('think about it', { maxTurns: null });
    expect(text).toContain('AskUserQuestion');
    expect(text.toLowerCase()).toContain('vague');
    expect(text).toContain('credential');
    expect(text).toContain('never a reason to block');
  });

  it('首轮裁决块模板带 refined_objective 字段;续轮不带', () => {
    const first = buildFirstTurnDirective('think about it', { maxTurns: null });
    expect(first).toContain('"refined_objective"');
    const cont = buildContinuationDirective('think about it', null);
    expect(cont).not.toContain('refined_objective');
    expect(cont).toContain('goal_status');
  });

  it('pauses a moved-away goal only when it still matches what was packed', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: 'old objective', turnsUsed: 2 }));
    const packed = (state: GoalState | null) => (state?.objective === 'old objective' ? 'pause' as const : 'keep' as const);
    expect(await h.controller.settleMovedGoal('s1', packed, 'paused: task moved to another computer')).toBe('paused');
    expect(await h.storage.get('s1')).toMatchObject({
      status: 'paused', objective: 'old objective', turnsUsed: 2, lastReason: 'paused: task moved to another computer',
    });
    expect(h.updates.at(-1)?.goal).toMatchObject({ status: 'paused' });

    const editOn = (call: number, objective: string) => {
      let calls = 0;
      return (state: GoalState | null) => {
        const decision = packed(state);
        if (++calls === call) void h.storage.update('s1', { objective });
        return decision;
      };
    };
    await h.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));
    expect(await h.controller.settleMovedGoal('s1', editOn(1, 'edited while stopping'), 'paused: task moved to another computer'))
      .toBe('kept');
    expect(await h.storage.get('s1')).toMatchObject({ status: 'active', objective: 'edited while stopping' });

    await h.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));
    await expect(h.controller.settleMovedGoal('s1', editOn(2, 'edited at the last moment'), 'paused: task moved to another computer'))
      .rejects.toThrow('MIGRATION_TASK_CHANGED');
    expect(await h.storage.get('s1')).toMatchObject({ status: 'active', objective: 'edited at the last moment' });
  });

  it('updateGoal changes objective on an active goal without changing counters or firing an extra turn', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: 'old objective', turnsUsed: 2, tokensUsed: 100 }));
    await h.controller.updateGoal('s1', { objective: 'updated objective' });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('updated objective');
    expect(st?.status).toBe('active');
    expect(st?.turnsUsed).toBe(2);
    expect(st?.tokensUsed).toBe(100);
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal resumes a paused goal when the objective changes', async () => {
    await h.storage.set(seededGoal({
      status: 'paused',
      objective: 'old objective',
      turnsUsed: 2,
      tokensUsed: 100,
      noProgressStreak: 2,
      lastReason: 'paused',
    }));
    await h.controller.updateGoal('s1', { objective: 'updated objective' });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('updated objective');
    expect(st?.status).toBe('active');
    expect(st?.turnsUsed).toBe(2);
    expect(st?.tokensUsed).toBe(100);
    expect(st?.noProgressStreak).toBe(0);
    expect(st?.lastReason).toBeNull();
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('[Goal] Continue working toward this goal');
    expect(h.session.sends[0].content).toContain('updated objective');
  });

  it('updateGoal does not resume a paused goal when only limits change', async () => {
    await h.storage.set(seededGoal({ status: 'paused', objective: 'same objective', maxTurns: 5 }));
    await h.controller.updateGoal('s1', { maxTurns: 8 });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('paused');
    expect(st?.maxTurns).toBe(8);
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal resumes a usageLimited goal when the objective changes', async () => {
    await h.storage.set(seededGoal({
      status: 'usageLimited',
      objective: 'old objective',
      usageResetAt: 5_000,
      noProgressStreak: 2,
      lastReason: 'usage limit reached',
    }));
    await h.controller.updateGoal('s1', { objective: 'updated after usage limit' });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('updated after usage limit');
    expect(st?.status).toBe('active');
    expect(st?.usageResetAt).toBeNull();
    expect(st?.noProgressStreak).toBe(0);
    expect(st?.lastReason).toBeNull();
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('updated after usage limit');
  });

  it('does not let an objective update consume a later Stop boundary', async () => {
    let persistCalls = 0;
    let releasePersist!: () => void;
    const blockedPersist = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    const local = makeController({
      persistUserMessage: async () => {
        persistCalls += 1;
        await blockedPersist;
      },
    });
    await local.storage.set(seededGoal({ status: 'paused', objective: 'old objective' }));

    const updatePromise = local.controller.updateGoal('s1', { objective: 'updated objective' });
    await vi.waitFor(() => expect(persistCalls).toBe(1));
    let stopSettled = false;
    const stopPromise = local.controller.pauseGoal('s1').then(() => {
      stopSettled = true;
    });
    await tick();
    expect(stopSettled).toBe(false);
    releasePersist();

    const [updated] = await Promise.all([updatePromise, stopPromise]);
    expect(updated).toMatchObject({
      status: 'paused',
      objective: 'updated objective',
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'updated objective',
    });
    expect(persistCalls).toBe(1);
    expect(local.updates.at(-1)?.goal).toMatchObject({
      status: 'paused',
      objective: 'updated objective',
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('reports a superseded update instead of GOAL_NOT_FOUND when Stop wins before the patch is written', async () => {
    const initial = seededGoal({ status: 'active', objective: 'old objective' });
    await h.storage.set(initial);
    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    const getSpy = vi.spyOn(h.storage, 'get').mockReturnValueOnce(blockedGet);

    const updatePromise = h.controller.updateGoal('s1', { objective: 'stale objective' });
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    await h.controller.pauseGoal('s1');
    releaseGet(initial);

    await expect(updatePromise).rejects.toBeInstanceOf(GoalUpdateSupersededError);
    expect(await h.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'old objective',
    });
    expect(h.userMessages).toHaveLength(0);
    expect(h.session.sends).toHaveLength(0);
  });

  it('keeps a later setGoal authoritative over a dormant objective update already writing', async () => {
    const local = makeController();
    await local.storage.set(seededGoal({ status: 'active', objective: 'old objective' }));
    const originalUpdate = local.storage.update.bind(local.storage);
    let markUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const blockedUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      markUpdateStarted();
      await blockedUpdate;
      return originalUpdate(sessionId, patch);
    });

    const staleUpdate = local.controller.updateGoal('s1', { objective: 'stale objective' });
    await updateStarted;
    const replacement = local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' });
    await tick();
    expect((await local.storage.get('s1'))?.objective).toBe('old objective');

    releaseUpdate();
    await Promise.allSettled([staleUpdate, replacement]);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
    });
    expect(local.session.sends.at(-1)?.content).toContain('replacement objective');
  });

  it('keeps a later setGoal authoritative over a clarification objective write', async () => {
    const local = makeController();
    await local.storage.set(seededGoal({ status: 'active', objective: 'old objective', turnsUsed: 0 }));
    const originalUpdate = local.storage.update.bind(local.storage);
    let markUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const blockedUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      markUpdateStarted();
      await blockedUpdate;
      return originalUpdate(sessionId, patch);
    });

    const clarification = local.controller.applyClarificationAnswer(
      's1',
      { q: 'clarified objective' },
      [{ options: [{ label: 'old objective' }, { label: 'clarified objective' }] }],
    );
    await updateStarted;
    const replacement = local.controller.setGoal({ sessionId: 's1', objective: 'replacement objective' });

    releaseUpdate();
    await Promise.allSettled([clarification, replacement]);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
    });
    expect(local.userMessages.map((message) => message.content)).toEqual([
      'clarified objective',
      'replacement objective',
    ]);
  });

  it('does not emit an old budgetLimited snapshot after a newer setGoal wins during its marker write', async () => {
    let releaseLimitedMarker!: () => void;
    const blockedLimitedMarker = new Promise<void>((resolve) => {
      releaseLimitedMarker = resolve;
    });
    let limitedMarkerStarted = false;
    const local = makeController({
      persistUserMessage: async (_sessionId, content, opts) => {
        if (opts?.goalObjective?.updated && content === 'limited objective') {
          limitedMarkerStarted = true;
          await blockedLimitedMarker;
        }
      },
    });
    await startGoal(local, 'old objective');
    const active = await local.storage.get('s1');
    await local.storage.set({ ...active!, turnsUsed: 5, maxTurns: 10 });

    const limitedUpdate = local.controller.updateGoal('s1', {
      objective: 'limited objective',
      maxTurns: 3,
    });
    await vi.waitFor(() => expect(limitedMarkerStarted).toBe(true));

    let replacementSettled = false;
    const replacement = local.controller
      .setGoal({ sessionId: 's1', objective: 'replacement objective' })
      .then((goal) => {
        replacementSettled = true;
        return goal;
      });
    await tick();
    expect(replacementSettled).toBe(false);
    releaseLimitedMarker();
    await replacement;
    const updatesAfterReplacement = local.updates.length;
    await expect(limitedUpdate).rejects.toBeInstanceOf(GoalUpdateSupersededError);

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'budgetLimited',
      objective: 'replacement objective',
    });
    expect(
      local.updates
        .slice(updatesAfterReplacement)
        .some((update) => update.goal?.objective === 'limited objective'),
    ).toBe(false);
    expect(local.updates.at(-1)?.goal).toMatchObject({
      status: 'budgetLimited',
      objective: 'replacement objective',
    });
  });

  it('returns the authoritative paused goal when Stop wins while a budget edit is hydrating the session', async () => {
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return blockedEnsure;
      },
    });
    await local.storage.set(seededGoal({
      status: 'budgetLimited',
      maxTurns: 5,
      turnsUsed: 5,
      lastReason: 'max turns reached',
    }));

    const updatePromise = local.controller.updateGoal('s1', { maxTurns: 6 });
    await vi.waitFor(() => expect(ensureCalls).toBe(1));
    await local.controller.pauseGoal('s1');
    releaseEnsure(liveSession);

    await expect(updatePromise).resolves.toMatchObject({
      status: 'paused',
      maxTurns: 6,
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      maxTurns: 6,
    });
    expect(local.updates.at(-1)?.goal).toMatchObject({ status: 'paused', maxTurns: 6 });
    expect(liveSession.sends).toHaveLength(0);
  });

  it('returns and re-emits the committed objective when a turn finalizes during marker persistence', async () => {
    let updatedMarkerCalls = 0;
    let releaseMarker!: () => void;
    const blockedMarker = new Promise<void>((resolve) => {
      releaseMarker = resolve;
    });
    const local = makeController({
      persistUserMessage: async (_sessionId, _content, opts) => {
        if (opts?.goalObjective?.updated) {
          updatedMarkerCalls += 1;
          await blockedMarker;
        }
      },
    });
    await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });

    const updatePromise = local.controller.updateGoal('s1', { objective: 'updated objective' });
    await vi.waitFor(() => expect(updatedMarkerCalls).toBe(1));
    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"keep going"}\n```',
      tokens: 25,
    });
    expect((await local.storage.get('s1'))?.turnsUsed).toBe(0);
    releaseMarker();

    await expect(updatePromise).resolves.toMatchObject({
      objective: 'updated objective',
      turnsUsed: 1,
    });
    expect(updatedMarkerCalls).toBe(1);
    expect(local.updates.at(-1)?.goal).toMatchObject({
      objective: 'updated objective',
      turnsUsed: 1,
    });
  });

  it('reports a committed goal edit when terminal settlement stalls in the account lookup', async () => {
    const written = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const local = makeController({
      persistUserMessage: async (_id, _content, options) => {
        if (options?.goalObjective?.updated) {
          written.resolve();
          await deliver.promise;
        }
      },
      getAccountLimit: async () => {
        lookup.resolve();
        await resume.promise;
        return null;
      },
    });
    await local.controller.setGoal({ sessionId: 's1', objective: 'old' });
    vi.useFakeTimers();
    try {
      const edit = local.controller.updateGoal('s1', { objective: 'new' });
      await written.promise;
      local.session.emitGoalTurn({ toolUse: true, tokens: 25 });
      deliver.resolve();
      await lookup.promise;
      const result = vi.fn();
      void edit.then(result, result);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(result.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect(result.mock.calls[0][0].message).toMatch(/edit committed.*refresh/i);
      expect((await local.storage.get('s1'))?.objective).toBe('new');
    } finally {
      resume.resolve();
      vi.useRealTimers();
      await local.controller.dispose();
    }
  });

  it('preserves a committed objective update when an obsolete turn reports refined_objective during marker persistence', async () => {
    let requestedMarkerCalls = 0;
    let refinedMarkerCalls = 0;
    let releaseRequestedMarker!: () => void;
    const blockedRequestedMarker = new Promise<void>((resolve) => {
      releaseRequestedMarker = resolve;
    });
    const local = makeController({
      persistUserMessage: async (_sessionId, content, opts) => {
        if (!opts?.goalObjective?.updated) return;
        if (content === 'requested objective') {
          requestedMarkerCalls += 1;
          await blockedRequestedMarker;
        } else if (content === 'refined by turn') {
          refinedMarkerCalls += 1;
        }
      },
    });
    await local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });

    const updatePromise = local.controller.updateGoal('s1', { objective: 'requested objective' });
    await vi.waitFor(() => expect(requestedMarkerCalls).toBe(1));
    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson:
        '```json\n{"goal_status":"continue","reason":"clarified","refined_objective":"refined by turn"}\n```',
      tokens: 25,
    });
    expect((await local.storage.get('s1'))?.turnsUsed).toBe(0);
    releaseRequestedMarker();

    await expect(updatePromise).resolves.toMatchObject({
      objective: 'requested objective',
      turnsUsed: 1,
    });
    expect(refinedMarkerCalls).toBe(0);
    expect(await local.storage.get('s1')).toMatchObject({
      objective: 'requested objective',
      turnsUsed: 1,
      lastReason: null,
    });
  });

  it('setGoal persists active state and fires the first turn (goal origin)', async () => {
    await startGoal(h);
    expect((await h.storage.get('s1'))?.status).toBe('active');
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].originKind).toBe('goal');
    expect(h.session.sends[0].content).toContain('make tests pass');
    expect(h.session.sends[0].content).toContain('goal_status');
  });

  it('does not drop the first turn when the session is busy at creation — retries until idle and still fires as a FIRST turn', async () => {
    h.session.running = true;
    await startGoal(h, 'think about it');
    await tick();
    expect(h.session.sends).toHaveLength(0);
    expect((await h.storage.get('s1'))?.status).toBe('active');
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(0);
    h.session.running = false;
    await tick();
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('[Goal] Work autonomously toward this goal');
    expect(h.session.sends[0].content).toContain('AskUserQuestion');
    expect(h.session.sends[0].content).not.toContain('[Goal] Continue working toward this goal');
    expect(h.userMessages.filter((m) => m.content === 'think about it').length).toBe(1);
  });

  it.each([false, true])('waits for the pre-existing user turn without counting its output (previous Stop: %s)', async (previousStop) => {
    if (previousStop) await h.controller.pauseGoal('s1');
    h.session.generation = 7;
    h.session.running = true;
    await startGoal(h);
    const oldEvent = (event: AgentEvent) => h.session.emit({ ...event, sessionTurnGeneration: 7 });
    oldEvent({ type: 'tool_use', data: { name: 'Bash' } });
    oldEvent({ type: 'text', data: { text: '```json\n{"goal_status":"complete"}\n```', isFinal: true } });
    oldEvent({ type: 'status', data: { isRunning: false, tokenUsage: 900 } });
    oldEvent({ type: 'done', data: {}, turnContinuationId: 1 });
    await tick();
    expect(h.session.sends).toHaveLength(0);

    h.session.running = false;
    oldEvent({ type: 'done', data: {} });
    await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
    expect(h.session.sends[0].content).toContain('[Goal] Work autonomously');
    expect(await h.storage.get('s1')).toMatchObject({
      status: 'active', turnsUsed: 0, tokensUsed: 0, noProgressStreak: 0, lastReason: null,
    });
    expect(h.userMessages).toHaveLength(1);
    expect(h.completions).toHaveLength(0);

    oldEvent({ type: 'done', data: {} });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    h.session.emitGoalTurn({ tokens: 12, verdictJson: '{"goal_status":"continue"}' });
    await vi.waitFor(() => expect(h.session.sends).toHaveLength(2));
    expect(await h.storage.get('s1')).toMatchObject({ turnsUsed: 1, tokensUsed: 12, noProgressStreak: 1 });
    await h.controller.dispose();
  });

  it.each([false, true])('preserves pending clear before creating a Goal (Stop again: %s)', async (stopAgain) => {
    let releaseClear!: () => void;
    const blockedClear = new Promise<void>((resolve) => { releaseClear = resolve; });
    const clear = h.storage.clear.bind(h.storage);
    const clearSpy = vi.spyOn(h.storage, 'clear').mockImplementation(async (sessionId) => {
      await blockedClear;
      await clear(sessionId);
    });
    const clearing = h.controller.clearGoal('s1');
    await vi.waitFor(() => expect(clearSpy).toHaveBeenCalledOnce());
    h.session.generation = 7;
    h.session.running = true;
    const upsertSpy = vi.spyOn(h.storage, 'upsert');
    const creating = startGoal(h);
    await tick();
    expect(upsertSpy).not.toHaveBeenCalled();
    const stopping = stopAgain ? h.controller.pauseGoal('s1') : Promise.resolve();
    releaseClear();
    await Promise.all([clearing, creating, stopping]);
    h.session.running = false;
    h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
    if (stopAgain) {
      await tick();
      expect(upsertSpy).not.toHaveBeenCalled();
      expect(await h.storage.get('s1')).toBeNull();
      expect(h.session.sends).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
      expect(await h.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0 });
    }
    await h.controller.dispose();
  });

  it.each(['pause', 'clear', 'dispose'] as const)(
    'does not start a Goal after %s while the pre-existing turn is running', async (action) => {
      await h.controller.pauseGoal('s1');
      h.session.generation = 7;
      h.session.running = true;
      await startGoal(h);
      if (action === 'pause') await h.controller.pauseGoal('s1');
      else if (action === 'clear') await h.controller.clearGoal('s1');
      else await h.controller.dispose();
      h.session.running = false;
      h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
      await tick();
      expect(h.session.sends).toHaveLength(0);
      if (action === 'pause') expect((await h.storage.get('s1'))?.status).toBe('paused');
      if (action === 'clear') expect(await h.storage.get('s1')).toBeNull();
      await h.controller.dispose();
    },
  );

  it.each(['same-turn steer', 'new turn'] as const)(
    'continues after a new user message after Goal creation (%s)', async (delivery) => {
      await h.controller.pauseGoal('s1');
      h.session.generation = 7;
      h.session.running = true;
      await startGoal(h);
      if (delivery === 'same-turn steer') publishUiSessionIntervention('s1');
      else h.session.generation = 8;
      h.session.running = false;
      h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: h.session.generation });
      await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
      expect(await h.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0, tokensUsed: 0 });
      expect(h.session.sends).toHaveLength(1);
      await h.controller.dispose();
    },
  );

  it.each([false, true])('uses the production steer boundary before a pre-existing turn ends (rejected: %s)', async (rejected) => {
    h.session.generation = 7;
    h.session.running = true;
    await startGoal(h);
    const finishOldTurn = () => {
      h.session.running = false;
      h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
    };
    const deliver = vi.fn(async () => {
      finishOldTurn();
      await tick();
    });
    const steer = productionSteer(h.session, deliver, rejected);
    if (rejected) {
      await expect(steer('s1', 'new direction')).rejects.toThrow('stale input generation');
      expect(deliver).not.toHaveBeenCalled();
      finishOldTurn();
      await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
      expect((await h.storage.get('s1'))?.status).toBe('active');
    } else {
      await steer('s1', 'new direction');
      expect(deliver).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
      expect(await h.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0, tokensUsed: 0 });
      expect(h.session.sends).toHaveLength(1);
    }
    await h.controller.dispose();
  });

  it('never rewrites a steered native command with the input handoff note, and drops the note instead of keeping it', async () => {
    const delivered = vi.fn();
    const payloads: unknown[] = [];
    h.session.running = true;
    const steer = productionSteer(h.session, async (payload) => { payloads.push(payload); }, false, {
      inputHandoffSteerNote: () => '[Card closed]',
      inputHandoffNoteDelivered: delivered,
    });
    await steer('s1', '/compact');
    expect(String(payloads[0])).not.toContain('[Card closed]');
    expect(delivered).toHaveBeenCalledOnce();
  });

  it.each([
    ['a shared-task guest', { sharedTaskAuthor: { accountId: 'guest' } }],
    ['a plugin', { sourcePlugin: 'some-plugin' }],
  ] as const)('does not close the owner\'s input handoff card for a steered message from %s', async (_who, sendOpts) => {
    const noteFor = vi.fn(() => '[Card closed]');
    const delivered = vi.fn();
    h.session.running = true;
    const steer = productionSteer(h.session, async () => {}, false, {
      inputHandoffSteerNote: noteFor,
      inputHandoffNoteDelivered: delivered,
    });
    await steer('s1', 'hello from someone else', sendOpts);
    expect(noteFor).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  });

  it('closes the owner\'s card for the owner\'s own steered message', async () => {
    const noteFor = vi.fn(() => '[Card closed]');
    h.session.running = true;
    const steer = productionSteer(h.session, async () => {}, false, {
      inputHandoffSteerNote: noteFor,
    });
    await steer('s1', 'my own message');
    expect(noteFor).toHaveBeenCalledOnce();
  });

  it.each(['new turn', 'same-turn steer'] as const)(
    'does not exempt input that arrives during Goal persistence (%s)', async (delivery) => {
      h.session.generation = 7;
      h.session.running = true;
      const upsert = h.storage.upsert.bind(h.storage);
      vi.spyOn(h.storage, 'upsert').mockImplementation(async (state) => {
        if (delivery === 'new turn') h.session.generation = 8;
        else publishUiSessionIntervention('s1');
        await upsert(state);
      });
      await startGoal(h);
      h.session.running = false;
      h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: h.session.generation });
      await vi.waitFor(() => expect(h.session.sends).toHaveLength(1));
      expect(await h.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0, tokensUsed: 0 });
      expect(h.session.sends).toHaveLength(1);
      await h.controller.dispose();
    },
  );

  it('does not confuse a replacement Session with the same generation for the pre-existing turn', async () => {
    const replacement = new FakeSession('s1');
    replacement.generation = 7;
    replacement.running = true;
    let live: FakeSession;
    const local = makeController({
      getSession: () => live,
      ensureSession: async () => (live = replacement),
    });
    live = local.session;
    live.generation = 7;
    live.running = true;
    await startGoal(local);
    replacement.running = false;
    replacement.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
    await vi.waitFor(() => expect(replacement.sends).toHaveLength(1));
    expect((await local.storage.get('s1'))?.status).toBe('active');
    await local.controller.dispose();
  });

  it('starts the first Goal turn if the pre-existing turn ends before the listener is attached', async () => {
    h.session.generation = 7;
    h.session.running = true;
    const upsert = h.storage.upsert.bind(h.storage);
    vi.spyOn(h.storage, 'upsert').mockImplementation(async (state) => {
      h.session.running = false;
      h.session.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
      await upsert(state);
    });
    await startGoal(h);
    expect(h.session.sends).toHaveLength(1);
    expect((await h.storage.get('s1'))?.status).toBe('active');
    await h.controller.dispose();
  });

  it('keeps terminal errors of the pre-existing turn on the existing stop path', async () => {
    h.session.generation = 7;
    h.session.running = true;
    await startGoal(h);
    h.session.running = false;
    h.session.emit({
      type: 'error', data: { isTerminal: true, message: 'AbortError: aborted' },
      sessionTurnGeneration: 7,
    });
    await vi.waitFor(async () => expect((await h.storage.get('s1'))?.status).toBe('paused'));
    expect(h.session.sends).toHaveLength(0);
    await h.controller.dispose();
  });

  it('continues to a second turn when the verdict is continue', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```', tokens: 100 });
    await vi.waitFor(() => expect(h.session.sends).toHaveLength(2));
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(1);
    expect((await h.storage.get('s1'))?.tokensUsed).toBe(100);
  });

  it('keeps a Goal turn open across claimed SDK boundaries and sums continuation usage', async () => {
    await startGoal(h);
    const internals = h.controller as unknown as { goalTurnsInFlight: Set<string> };

    h.session.emit({
      type: 'text',
      data: { text: 'background work still running', isFinal: true },
    } as never);
    h.session.emit({
      type: 'status',
      data: { status: 'Done', isRunning: false, tokenUsage: 60 },
      turnContinuationId: 1,
    } as never);
    h.session.emit({
      type: 'done',
      data: {},
      turnOrigin: { kind: 'goal' },
      turnContinuationId: 1,
    } as never);

    expect(internals.goalTurnsInFlight.has('s1')).toBe(true);
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(0);
    expect(h.session.sends).toHaveLength(1);

    h.session.emit({ type: 'status', data: { isRunning: true, status: 'Working' } } as never);
    h.session.emit({
      type: 'text',
      data: {
        text: '```json\n{"goal_status":"continue","reason":"wip"}\n```',
        isFinal: true,
      },
    } as never);
    h.session.emit({
      type: 'status',
      data: { status: 'Done', isRunning: false, tokenUsage: 40 },
    } as never);
    h.session.emit({
      type: 'done',
      data: {},
      turnOrigin: { kind: 'goal' },
    } as never);

    await vi.waitFor(() => expect(h.session.sends).toHaveLength(2));
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(1);
    expect((await h.storage.get('s1'))?.tokensUsed).toBe(100);
  });

  it('rewrites the objective when a goal turn reports refined_objective, persists an updated marker, and continues with the new goal', async () => {
    await startGoal(h, 'think about it');
    const sendsAfterFirst = h.session.sends.length;
    h.session.emitGoalTurn({
      toolUse: true,
      verdictJson:
        '```json\n{"goal_status":"continue","reason":"clarified with user","refined_objective":"梳理当前工作:列出待办并标注优先级"}\n```',
      tokens: 50,
    });
    await vi.waitFor(() => expect(h.session.sends).toHaveLength(sendsAfterFirst + 1));
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('梳理当前工作:列出待办并标注优先级');
    expect(st?.status).toBe('active');
    expect(st?.turnsUsed).toBe(1);
    expect(
      h.userMessages.some((m) => m.updated === true && m.content === '梳理当前工作:列出待办并标注优先级'),
    ).toBe(true);
    expect(h.session.sends.at(-1)?.content).toContain('梳理当前工作:列出待办并标注优先级');
  });

  it('does not let refined_objective overwrite a goal already clarified instantly by Option B (no double change)', async () => {
    await startGoal(h, '想想');
    await h.controller.applyClarificationAnswer('s1', { q: '整理工作环境' }, [
      { options: [{ label: '想想' }, { label: '整理工作环境' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('整理工作环境');
    const markersAfterB = h.userMessages.filter((m) => m.updated === true).length;
    h.session.emitGoalTurn({
      toolUse: true,
      verdictJson:
        '```json\n{"goal_status":"continue","reason":"x","refined_objective":"整理并归档所有 worktree"}\n```',
      tokens: 10,
    });
    await tick();
    expect((await h.storage.get('s1'))?.objective).toBe('整理工作环境');
    expect(h.userMessages.filter((m) => m.updated === true).length).toBe(markersAfterB);
  });

  it('does not rewrite the objective when refined_objective equals the current goal', async () => {
    await startGoal(h, 'ship the feature');
    const markersBefore = h.userMessages.filter((m) => m.updated === true).length;
    h.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"no change","refined_objective":"ship the feature"}\n```',
      tokens: 10,
    });
    await tick();
    expect((await h.storage.get('s1'))?.objective).toBe('ship the feature');
    expect(h.userMessages.filter((m) => m.updated === true).length).toBe(markersBefore);
  });

  it('enforces a per-goal maxTurns set at activation', async () => {
    await startGoal(h);
    await h.controller.updateGoal('s1', { maxTurns: 1 });
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('budgetLimited');
    expect(h.session.sends).toHaveLength(1);
  });

  it('Codex goal turn counts per-turn done.data.usage, not the cumulative status snapshot, against the token budget', async () => {
    await startGoal(h);
    h.session.emit({ type: 'tool_use', data: { name: 'Bash' } } as never);
    h.session.emit({ type: 'text', data: { text: '```json\n{"goal_status":"continue","reason":"wip"}\n```', isFinal: true } } as never);
    h.session.emit({ type: 'status', data: { status: 'Done', isRunning: false, tokenUsage: 100000 } } as never);
    h.session.emit({
      type: 'done',
      data: { type: 'codex/event/task_complete', usage: { promptTokens: 200, completionTokens: 50, reasoningTokens: 0, cachedTokens: 10 } },
      turnOrigin: { kind: 'goal' },
    } as never);
    await tick();
    expect((await h.storage.get('s1'))?.tokensUsed).toBe(250);
  });

  it('Claude goal turn (no per-turn usage on done) keeps the per-turn status.tokenUsage', async () => {
    await startGoal(h);
    h.session.emit({ type: 'tool_use', data: { name: 'Bash' } } as never);
    h.session.emit({ type: 'text', data: { text: '```json\n{"goal_status":"continue","reason":"wip"}\n```', isFinal: true } } as never);
    h.session.emit({ type: 'status', data: { status: 'Done', isRunning: false, tokenUsage: 777 } } as never);
    h.session.emit({ type: 'done', data: { usage: { input_tokens: 700, output_tokens: 77 } }, turnOrigin: { kind: 'goal' } } as never);
    await tick();
    expect((await h.storage.get('s1'))?.tokensUsed).toBe(777);
  });

  it.each(['done', 'error'] as const)('plugin engine goal turn counts its prompt-result usage on %s', async (type) => {
    await startGoal(h);
    await h.controller.updateGoal('s1', { budgetTokens: 1000 });
    h.session.emit({ type: 'tool_use', data: { name: 'edit' } } as never);
    h.session.emit({ type: 'text', data: { text: '```json\n{"goal_status":"continue","reason":"wip"}\n```', isFinal: true } } as never);
    h.session.emit({
      type,
      data: {
        type: 'acp/prompt_end',
        ...(type === 'error' ? { message: 'Verification failed', isTerminal: true } : { status: 'completed', stopReason: 'end_turn' }),
        usage: { inputTokens: 700, outputTokens: 200, cacheReadTokens: 100, cacheCreationTokens: 50 },
      },
      turnOrigin: { kind: 'goal' },
    } as never);
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.tokensUsed).toBe(1050);
    expect(st?.status).toBe(type === 'error' ? 'blocked' : 'budgetLimited');
  });

  it.each(['complete', 'continue', 'blocked', 'waiting'] as const)(
    'settles an in-flight goal turn as clean continue when the user replaced the objective before %s',
    async (verdict) => {
      await startGoal(h, 'first objective');
      expect(h.session.sends[0].content).toContain('first objective');
      await h.controller.updateGoal('s1', { objective: 'replacement objective' });
      expect(await h.storage.get('s1')).toMatchObject({ status: 'active', objective: 'replacement objective' });
      expect(h.session.sends).toHaveLength(1);
      h.session.emitGoalTurn({
        toolUse: true,
        tokens: 42,
        verdictJson: `\`\`\`json\n${JSON.stringify({
          goal_status: verdict,
          reason: 'stale first-objective note',
        })}\n\`\`\``,
      });
      await tick();
      expect(h.completions).toHaveLength(0);
      expect(h.updates.at(-1)?.goal).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
        lastReason: null,
      });
      expect(h.updates.at(-1)?.goal?.waitingSince).toBeNull();
      expect(await h.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
        turnsUsed: 1,
        tokensUsed: 42,
        lastReason: null,
      });
      expect(h.session.sends).toHaveLength(2);
      expect(h.session.sends[1]?.content).toContain('replacement objective');
      expect(h.session.sends[1]?.content).not.toContain('stale first-objective note');

      h.session.emitGoalTurn({
        toolUse: true,
        tokens: 18,
        verdictJson: '```json\n{"goal_status":"complete","reason":"replacement done"}\n```',
      });
      await tick();
      expect(await h.storage.get('s1')).toBeNull();
      expect(h.completions).toHaveLength(1);
      expect(h.completions[0].summary).toMatchObject({
        turnsUsed: 2,
        tokensUsed: 60,
        reason: 'replacement done',
      });
    },
  );

  it('does not let an obsolete continue turn refined_objective overwrite a user-replaced objective or leak its reason', async () => {
    await startGoal(h, 'first objective');
    expect(h.session.sends[0].content).toContain('first objective');
    await h.controller.updateGoal('s1', { objective: 'replacement objective' });
    const updatedMarkersAfterEdit = h.userMessages.filter((m) => m.updated === true).length;

    h.session.emitGoalTurn({
      toolUse: true,
      tokens: 30,
      verdictJson:
        '```json\n{"goal_status":"continue","reason":"old refinement reason","refined_objective":"first objective refined"}\n```',
    });
    await tick();

    expect(await h.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
      turnsUsed: 1,
      tokensUsed: 30,
      lastReason: null,
    });
    expect(h.userMessages.filter((m) => m.updated === true)).toHaveLength(updatedMarkersAfterEdit);
    expect(h.session.sends).toHaveLength(2);
    expect(h.session.sends[1]?.content).toContain('replacement objective');
    expect(h.session.sends[1]?.content).not.toContain('old refinement reason');
  });

  it('does not let an obsolete blocked verdict block a user-replaced objective, while blocking on the replacement turn still blocks', async () => {
    await startGoal(h, 'first objective');
    await h.controller.updateGoal('s1', { objective: 'replacement objective' });

    h.session.emitGoalTurn({
      toolUse: false,
      tokens: 20,
      verdictJson: '```json\n{"goal_status":"blocked","reason":"missing secret for first objective"}\n```',
    });
    await tick();

    expect(await h.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
      turnsUsed: 1,
      tokensUsed: 20,
      noProgressStreak: 0,
      lastReason: null,
    });
    expect(h.session.sends).toHaveLength(2);
    expect(h.session.sends[1]?.content).toContain('replacement objective');
    expect(h.session.sends[1]?.content).not.toContain('missing secret for first objective');

    h.session.emitGoalTurn({
      toolUse: false,
      tokens: 15,
      verdictJson: '```json\n{"goal_status":"blocked","reason":"missing secret for replacement objective"}\n```',
    });
    await tick();

    expect(await h.storage.get('s1')).toMatchObject({
      status: 'blocked',
      objective: 'replacement objective',
      turnsUsed: 2,
      tokensUsed: 35,
      lastReason: 'missing secret for replacement objective',
    });
    expect(h.session.sends).toHaveLength(2);
  });

  it.each(['complete', 'blocked'] as const)(
    'still enforces maxTurns and token budget when an obsolete %s turn finishes after objective replacement',
    async (verdict) => {
      await startGoal(h, 'first objective');
      await h.controller.updateGoal('s1', { objective: 'replacement objective', maxTurns: 1 });
      h.session.emitGoalTurn({
        toolUse: true,
        tokens: 42,
        verdictJson: `\`\`\`json\n${JSON.stringify({ goal_status: verdict, reason: 'old outcome' })}\n\`\`\``,
      });
      await tick();
      expect(h.completions).toHaveLength(0);
      expect(await h.storage.get('s1')).toMatchObject({
        status: 'budgetLimited',
        objective: 'replacement objective',
        turnsUsed: 1,
        tokensUsed: 42,
      });
      expect(h.session.sends).toHaveLength(1);
    },
  );

  it.each(['complete', 'none'] as const)(
    'does not pause a newly replaced objective on noProgressLimit from an obsolete turn without tools (verdict: %s)',
    async (verdictMode) => {
      await startGoal(h, 'first objective');
      await h.controller.updateGoal('s1', { objective: 'replacement objective', noProgressLimit: 1 });
      h.session.emitGoalTurn({
        toolUse: false,
        tokens: 15,
        ...(verdictMode === 'complete'
          ? { verdictJson: '```json\n{"goal_status":"complete","reason":"first done without tools"}\n```' }
          : {}),
      });
      await tick();
      expect(h.completions).toHaveLength(0);
      expect(await h.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'replacement objective',
        turnsUsed: 1,
        tokensUsed: 15,
        noProgressStreak: 0,
        lastReason: null,
      });
      expect(h.session.sends).toHaveLength(2);
      expect(h.session.sends[1]?.content).toContain('replacement objective');
    },
  );

  it('keeps clarification-refined first turn completion unaffected when user did not replace objective via updateGoal', async () => {
    await startGoal(h, '想想');
    await h.controller.applyClarificationAnswer('s1', { q: '整理工作环境' }, [
      { options: [{ label: '想想' }, { label: '整理工作环境' }] },
    ]);
    h.session.emitGoalTurn({
      toolUse: true,
      tokens: 25,
      verdictJson: '```json\n{"goal_status":"complete","reason":"clarified done"}\n```',
    });
    await tick();
    expect(await h.storage.get('s1')).toBeNull();
    expect(h.completions).toHaveLength(1);
    expect(h.completions[0].summary).toMatchObject({ turnsUsed: 1, tokensUsed: 25, reason: 'clarified done' });
  });

  it('on complete: persists a completion record, clears the row, emits null, no continuation', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"complete","reason":"green"}\n```', tokens: 42 });
    await tick();
    expect(await h.storage.get('s1')).toBeNull();
    expect(h.completions).toHaveLength(1);
    expect(h.completions[0]).toMatchObject({ sessionId: 's1' });
    expect(h.completions[0].summary.turnsUsed).toBe(1);
    expect(h.completions[0].summary.tokensUsed).toBe(42);
    expect(h.completions[0].summary.reason).toBe('green');
    expect(h.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
    expect(h.session.sends).toHaveLength(1);
    expect(h.stopped).toHaveBeenCalledExactlyOnceWith('s1', 1000);
  });

  it('pauseGoal pauses an active goal, preserves counters, and stops continuation', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```', tokens: 50 });
    await tick();
    await h.controller.pauseGoal('s1');
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('paused');
    expect(st?.turnsUsed).toBe(1);
    expect(st?.tokensUsed).toBe(50);
    const sendsAfterPause = h.session.sends.length;
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"x"}\n```' });
    await tick();
    expect(h.session.sends.length).toBe(sendsAfterPause);
    expect(h.stopped).toHaveBeenCalledExactlyOnceWith('s1', 1000);
  });

  it('waiting verdict: holds active without continuation, exposes waitingSince in payload', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"B3 交单前无事可做"}\n```', tokens: 30 });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.lastReason).toBe('waiting: B3 交单前无事可做');
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.hasListener()).toBe(true);
    const payload = h.updates.at(-1)?.goal;
    expect(payload?.status).toBe('active');
    expect(payload?.waitingSince).toBe(1000);
  });

  it('waiting goal wakes on session intervention (worker 回报 / 用户消息进队)', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等交单"}\n```' });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    publishUiSessionIntervention('s1');
    await tick();
    expect(h.session.sends).toHaveLength(2);
    expect(h.session.sends[1].originKind).toBe('goal');
    expect(h.updates.at(-1)?.goal?.waitingSince ?? null).toBeNull();
  });

  it('waiting goal re-checks itself after the safety interval even without events', async () => {
    const local = makeController({ waitingRecheckMs: 25 });
    await startGoal(local);
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"无变化"}\n```' });
    await tick();
    expect(local.session.sends).toHaveLength(1);
    await tick();
    await tick();
    expect(local.session.sends.length).toBeGreaterThan(1);
    expect(local.updates.at(-1)?.goal?.waitingSince ?? null).toBeNull();
  });

  it('resumeGoal wakes a waiting goal (manual wake)', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    await h.controller.resumeGoal('s1');
    await tick();
    expect(h.session.sends).toHaveLength(2);
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.lastReason).toBeNull();
  });

  it('editing a waiting goal objective wakes it (the new objective runs instead of waiting)', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"waiting","reason":"等交单"}\n```',
    });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    expect((await h.controller.getStatus('s1'))?.waitingSince).not.toBeNull();

    await h.controller.updateGoal('s1', { objective: '新目标:先把 B3 交单' });
    await tick();

    expect(h.session.sends.length).toBeGreaterThan(1);
    expect(h.session.sends.at(-1)?.content).toContain('新目标:先把 B3 交单');
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('新目标:先把 B3 交单');
    expect((await h.controller.getStatus('s1'))?.waitingSince ?? null).toBeNull();
  });

  it('pauseGoal cancels the waiting wake: a later intervention does not fire', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    await h.controller.pauseGoal('s1');
    expect((await h.storage.get('s1'))?.status).toBe('paused');
    const sendsAfterPause = h.session.sends.length;
    publishUiSessionIntervention('s1');
    await tick();
    expect(h.session.sends.length).toBe(sendsAfterPause);
  });

  it('idle observer does not wake a waiting goal (queue projections must not end the wait)', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    await h.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(h.session.sends).toHaveLength(1);
  });

  it('resumeGoal while busy defers the wake and completes it when idle', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    h.session.running = true;
    await h.controller.resumeGoal('s1');
    expect(h.session.sends).toHaveLength(1);
    expect((await h.controller.getStatus('s1'))?.waitingSince).not.toBeNull();
    h.session.running = false;
    await h.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(h.session.sends).toHaveLength(2);
    expect((await h.storage.get('s1'))?.lastReason).toBeNull();
  });

  it('wake that turns busy during ensureSession defers and restores the waiting marker', async () => {
    const busyDuringRestore = { on: false };
    const local = makeController({
      ensureSession: async (id) => {
        const s = local?.session;
        if (id === 's1' && busyDuringRestore.on && s) {
          s.running = true;
          busyDuringRestore.on = false;
        }
        return id === 's1' ? s : undefined;
      },
    });
    await startGoal(local);
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(local.session.sends).toHaveLength(1);
    busyDuringRestore.on = true;
    await local.controller.resumeGoal('s1');
    expect((await local.controller.getStatus('s1'))?.waitingSince).not.toBeNull();
    local.session.running = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(local.session.sends).toHaveLength(2);
    expect((await local.storage.get('s1'))?.lastReason).toBeNull();
  });

  it('intervention during a busy-deferred wake lets the deferred resume finish the wake', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    h.session.running = true;
    await h.controller.resumeGoal('s1');
    expect((await h.controller.getStatus('s1'))?.waitingSince).not.toBeNull();
    publishUiSessionIntervention('s1');
    await tick();
    expect((await h.controller.getStatus('s1'))?.waitingSince).not.toBeNull();
    expect(h.session.sends).toHaveLength(1);
    h.session.running = false;
    await h.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(h.session.sends).toHaveLength(2);
    expect((await h.storage.get('s1'))?.lastReason).toBeNull();
  });

  it('wake whose ensureSession throws keeps waiting semantics and the safety net alive', async () => {
    const local = makeController({
      waitingRecheckMs: 25,
      ensureSession: async (id) => {
        if (id === 's1' && wakeBoom.on) { wakeBoom.on = false; throw new Error('restore boom'); }
        return id === 's1' ? local?.session : undefined;
      },
    });
    const wakeBoom = { on: false };
    await startGoal(local);
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(local.session.sends).toHaveLength(1);
    wakeBoom.on = true;
    await expect(local.controller.resumeGoal('s1')).rejects.toBeInstanceOf(GoalSessionRestoreError);
    expect((await local.controller.getStatus('s1'))?.waitingSince).not.toBeNull();
    await tick();
    await tick();
    expect(local.session.sends.length).toBeGreaterThan(1);
  });

  it('wake losing ownership to a concurrent setGoal does not stamp waiting on the new goal', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holdOnce = { on: false };
    const local = makeController({
      ensureSession: async (id) => {
        if (id !== 's1') return undefined;
        if (holdOnce.on) {
          holdOnce.on = false;
          await gate;
          throw new Error('restore boom');
        }
        return local?.session;
      },
    });
    await startGoal(local);
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    holdOnce.on = true;
    const wake = local.controller.resumeGoal('s1').catch(() => {});
    await tick();
    await local.controller.setGoal({ sessionId: 's1', objective: 'brand new goal', agentKind: 'claude-code' });
    release();
    await tick();
    await tick();
    expect((await local.storage.get('s1'))?.objective).toBe('brand new goal');
    expect((await local.controller.getStatus('s1'))?.waitingSince ?? null).toBeNull();
    await wake;
  });

  it('resumeOnOpen wakes a waiting goal (opening the session re-checks)', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    await h.controller.resumeOnOpen('s1');
    await tick();
    expect(h.session.sends).toHaveLength(2);
    expect(h.updates.at(-1)?.goal?.waitingSince ?? null).toBeNull();
  });

  it('a wake landing during the waiting persist is not postponed by the safety timer', async () => {
    const local = makeController({ waitingRecheckMs: 25 });
    await startGoal(local);
    const realUpdate = local.storage.update.bind(local.storage);
    const spy = vi.spyOn(local.storage, 'update').mockImplementation(async (id, patch) => {
      spy.mockRestore();
      await local.controller.resumeOnOpen('s1');
      return realUpdate(id, patch);
    });
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    expect(local.session.sends).toHaveLength(2);
    expect((await local.controller.getStatus('s1'))?.waitingSince ?? null).toBeNull();
  });

  it('waiting persist failure still arms the safety net (self-heal after DB recovery)', async () => {
    const local = makeController({ waitingRecheckMs: 25 });
    await startGoal(local);
    const realUpdate = local.storage.update.bind(local.storage);
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    local.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"waiting","reason":"等"}\n```' });
    await tick();
    await tick();
    await vi.waitFor(() => expect(local.session.sends.length).toBeGreaterThan(1), { timeout: 1000 });
    expect((await local.controller.getStatus('s1'))?.waitingSince ?? null).toBeNull();
  });

  it('detaches goal continuation synchronously before pause persistence can block', async () => {
    await startGoal(h);
    const active = await h.storage.get('s1');
    expect(active?.status).toBe('active');

    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    vi.spyOn(h.storage, 'get').mockReturnValueOnce(blockedGet);

    const sendsBeforePause = h.session.sends.length;
    const pausePromise = h.controller.pauseGoal('s1');

    h.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"late done"}\n```',
    });
    await tick();
    expect(h.session.sends).toHaveLength(sendsBeforePause);

    await h.controller.resumeOnOpen('s1');
    expect(h.session.sends).toHaveLength(sendsBeforePause);

    releaseGet(active);
    await pausePromise;
    expect((await h.storage.get('s1'))?.status).toBe('paused');
  });

  it('keeps the Stop boundary fail-closed when paused persistence fails', async () => {
    await startGoal(h);
    const sendsBeforeStop = h.session.sends.length;
    const updateSpy = vi
      .spyOn(h.storage, 'update')
      .mockRejectedValueOnce(new Error('goal storage unavailable'));

    await expect(h.controller.pauseGoal('s1')).rejects.toThrow('goal storage unavailable');
    expect((await h.storage.get('s1'))?.status).toBe('active');

    await h.controller.resumeOnOpen('s1');
    expect(h.session.sends).toHaveLength(sendsBeforeStop);

    updateSpy.mockRestore();
    await h.controller.pauseGoal('s1');
    expect((await h.storage.get('s1'))?.status).toBe('paused');
  });

  it('keeps the Stop boundary fail-closed when reading Goal state fails', async () => {
    await startGoal(h);
    const sendsBeforeStop = h.session.sends.length;
    const getSpy = vi
      .spyOn(h.storage, 'get')
      .mockRejectedValueOnce(new Error('goal storage read unavailable'));

    await expect(h.controller.pauseGoal('s1')).rejects.toThrow('goal storage read unavailable');
    await h.controller.resumeOnOpen('s1');
    expect(h.session.sends).toHaveLength(sendsBeforeStop);

    getSpy.mockRestore();
    await h.controller.pauseGoal('s1');
    expect((await h.storage.get('s1'))?.status).toBe('paused');
  });

  it('persists an explicitly stopped usage-limited goal as paused so restart cannot auto-resume it', async () => {
    await h.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 9_999,
      lastReason: 'usage limit reached',
    }));

    await h.controller.pauseGoal('s1');

    expect(await h.storage.get('s1')).toMatchObject({
      status: 'paused',
      usageResetAt: null,
      lastReason: 'paused by user',
    });
  });

  it('cancels a goal fire that was already waiting across an async boundary', async () => {
    const liveSession = new FakeSession('s1');
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls <= 2 ? liveSession : blockedEnsure;
      },
    });
    await startGoal(local);
    expect(liveSession.sends).toHaveLength(1);
    (local.controller as unknown as { goalTurnsInFlight: Set<string> })
      .goalTurnsInFlight.delete('s1');

    const firePromise = (
      local.controller as unknown as { fireTurn(sessionId: string): Promise<void> }
    ).fireTurn('s1');
    await vi.waitFor(() => expect(ensureCalls).toBe(3));

    await local.controller.pauseGoal('s1');
    releaseEnsure(liveSession);
    await firePromise;

    expect(liveSession.sends).toHaveLength(1);
    expect((await local.storage.get('s1'))?.status).toBe('paused');
  });

  it('does not rehydrate a session after Stop cancels a fire waiting on the route lock', async () => {
    const liveSession = new FakeSession('s1');
    let acquireCalls = 0;
    let ensureCalls = 0;
    let releaseAcquire!: (release: () => void) => void;
    const blockedAcquire = new Promise<() => void>((resolve) => {
      releaseAcquire = resolve;
    });
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return liveSession;
      },
      acquirePendingAgentSwitch: async () => {
        acquireCalls += 1;
        return acquireCalls === 1 ? () => {} : blockedAcquire;
      },
    });
    await startGoal(local);
    expect(ensureCalls).toBe(2);
    (local.controller as unknown as { goalTurnsInFlight: Set<string> })
      .goalTurnsInFlight.delete('s1');

    const firePromise = (
      local.controller as unknown as { fireTurn(sessionId: string): Promise<void> }
    ).fireTurn('s1');
    await vi.waitFor(() => expect(acquireCalls).toBe(2));

    await local.controller.pauseGoal('s1');
    releaseAcquire(() => {});
    await firePromise;

    expect(ensureCalls).toBe(2);
    expect(liveSession.sends).toHaveLength(1);
    expect((await local.storage.get('s1'))?.status).toBe('paused');
  });

  it('does not let stale budget preflight cleanup delete the Stop boundary', async () => {
    const local = makeController();
    await startGoal(local);
    const active = await local.storage.get('s1');
    expect(active).not.toBeNull();
    await local.storage.set({ ...active!, turnsUsed: 1, maxTurns: 1 });

    const originalUpdate = local.storage.update.bind(local.storage);
    let markUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const blockedUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      const result = await originalUpdate(sessionId, patch);
      markUpdateStarted();
      await blockedUpdate;
      return result;
    });
    const internals = local.controller as unknown as {
      fireTurn(sessionId: string): Promise<void>;
      turns: Map<string, { cancelled: boolean }>;
    };

    const staleFire = internals.fireTurn('s1');
    await updateStarted;
    const pausePromise = local.controller.pauseGoal('s1');
    const stopBoundary = internals.turns.get('s1');
    expect(stopBoundary?.cancelled).toBe(true);

    releaseUpdate();
    await Promise.all([staleFire, pausePromise]);
    expect(internals.turns.get('s1')).toBe(stopBoundary);
    expect((await local.storage.get('s1'))?.status).toBe('budgetLimited');
    expect(local.session.sends).toHaveLength(1);
  });

  it('does not let an old fire cleanup clear the resumed generation firing owner', async () => {
    const liveSession = new FakeSession('s1');
    let acquireCalls = 0;
    let releaseOldAcquire!: (release: () => void) => void;
    let releaseNewAcquire!: (release: () => void) => void;
    const blockedOldAcquire = new Promise<() => void>((resolve) => {
      releaseOldAcquire = resolve;
    });
    const blockedNewAcquire = new Promise<() => void>((resolve) => {
      releaseNewAcquire = resolve;
    });
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => liveSession,
      acquirePendingAgentSwitch: async () => {
        acquireCalls += 1;
        if (acquireCalls === 1) return () => {};
        return acquireCalls === 2 ? blockedOldAcquire : blockedNewAcquire;
      },
    });
    await startGoal(local);
    const internals = local.controller as unknown as {
      fireTurn(sessionId: string): Promise<void>;
      firing: Map<string, object>;
      goalTurnsInFlight: Set<string>;
      goalDispatchAbortControllers: Map<string, { owner: object; controller: AbortController }>;
    };
    internals.goalTurnsInFlight.delete('s1');

    const oldFire = internals.fireTurn('s1');
    await vi.waitFor(() => expect(acquireCalls).toBe(2));
    await local.controller.pauseGoal('s1');

    const resumePromise = local.controller.resumeGoal('s1');
    await vi.waitFor(() => expect(acquireCalls).toBe(3));
    expect(internals.firing.has('s1')).toBe(true);
    const resumedDispatchCancellation = internals.goalDispatchAbortControllers.get('s1');
    expect(resumedDispatchCancellation).toBeDefined();

    releaseOldAcquire(() => {});
    await oldFire;
    expect(internals.firing.has('s1')).toBe(true);
    expect(internals.goalDispatchAbortControllers.get('s1')).toBe(resumedDispatchCancellation);

    releaseNewAcquire(() => {});
    await resumePromise;
    expect(liveSession.sends).toHaveLength(2);
  });

  it('does not let a stale send result erase the resumed goal turn marker', async () => {
    const local = makeController();
    let sendCalls = 0;
    let releaseOldSend!: (result: SessionSendResult) => void;
    const blockedOldSend = new Promise<SessionSendResult>((resolve) => {
      releaseOldSend = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      sendCalls += 1;
      return sendCalls === 2 ? blockedOldSend : { accepted: true };
    });
    await startGoal(local);
    const internals = local.controller as unknown as {
      fireTurn(sessionId: string): Promise<void>;
      goalTurnsInFlight: Set<string>;
    };
    internals.goalTurnsInFlight.delete('s1');

    const oldFire = internals.fireTurn('s1');
    await vi.waitFor(() => expect(sendCalls).toBe(2));
    await local.controller.pauseGoal('s1');
    await local.controller.resumeGoal('s1');
    expect(sendCalls).toBe(3);
    expect(internals.goalTurnsInFlight.has('s1')).toBe(true);

    releaseOldSend({ accepted: false, reason: 'cancelled-before-dispatch' });
    await oldFire;
    expect(internals.goalTurnsInFlight.has('s1')).toBe(true);
  });

  it('cancels an in-flight turn finalizer when Stop pauses the goal', async () => {
    let limitCalls = 0;
    let releaseLimit!: (limit: AccountLimitInfo | null) => void;
    const blockedLimit = new Promise<AccountLimitInfo | null>((resolve) => {
      releaseLimit = resolve;
    });
    const local = makeController({
      getAccountLimit: async () => {
        limitCalls += 1;
        return blockedLimit;
      },
    });
    await startGoal(local);
    const sendsBeforeStop = local.session.sends.length;

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"late finalize"}\n```',
      tokens: 20,
    });
    await vi.waitFor(() => expect(limitCalls).toBe(1));

    await local.controller.pauseGoal('s1');
    releaseLimit(null);
    await tick();

    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.session.sends).toHaveLength(sendsBeforeStop);
  });

  it('keeps repeated Stop behind an already-issued finalize write so paused wins last', async () => {
    const local = makeController();
    await startGoal(local);
    const originalUpdate = local.storage.update.bind(local.storage);
    let markFinalizeWriteStarted!: () => void;
    const finalizeWriteStarted = new Promise<void>((resolve) => {
      markFinalizeWriteStarted = resolve;
    });
    let releaseFinalizeWrite!: () => void;
    const blockedFinalizeWrite = new Promise<void>((resolve) => {
      releaseFinalizeWrite = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      markFinalizeWriteStarted();
      await blockedFinalizeWrite;
      return originalUpdate(sessionId, patch);
    });
    const sendsBeforeStop = local.session.sends.length;

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"late finalize"}\n```',
      tokens: 20,
    });
    await finalizeWriteStarted;

    const updatesBeforeStop = local.updates.length;
    let firstSettled = false;
    let secondSettled = false;
    const firstStop = local.controller.pauseGoal('s1');
    void firstStop.then(() => { firstSettled = true; });
    const secondStop = local.controller.pauseGoal('s1');
    void secondStop.then(() => { secondSettled = true; });
    await tick();
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);

    releaseFinalizeWrite();
    await Promise.all([firstStop, secondStop]);
    await tick();

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      turnsUsed: 1,
      tokensUsed: 20,
    });
    expect(local.session.sends).toHaveLength(sendsBeforeStop);
    expect(
      local.updates.slice(updatesBeforeStop).some((update) => update.goal?.status === 'active'),
    ).toBe(false);
  });

  it('lets Stop persist paused while completion-message persistence is still pending', async () => {
    let completionCalls = 0;
    let releaseCompletion!: () => void;
    const blockedCompletion = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    const local = makeController({
      persistGoalCompletion: async () => {
        completionCalls += 1;
        await blockedCompletion;
      },
    });
    await startGoal(local);

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
    });
    await vi.waitFor(() => expect(completionCalls).toBe(1));

    await local.controller.pauseGoal('s1');
    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.updates.filter((update) => update.goal === null)).toHaveLength(0);

    releaseCompletion();
    await tick();

    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
    expect(local.updates.filter((update) => update.goal === null)).toHaveLength(1);
  });

  it('drains a pending completion commit before controller disposal completes', async () => {
    let completionCalls = 0;
    let releaseCompletion!: () => void;
    const blockedCompletion = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    const local = makeController({
      persistGoalCompletion: async () => {
        completionCalls += 1;
        await blockedCompletion;
      },
    });
    const clear = vi.spyOn(local.storage, 'clear');
    await startGoal(local);

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
    });
    await vi.waitFor(() => expect(completionCalls).toBe(1));

    const disposing = local.controller.dispose();
    releaseCompletion();
    await disposing;
    await tick();

    expect(clear).toHaveBeenCalledWith('s1');
    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.filter((update) => update.goal === null)).toHaveLength(0);
  });

  it('drains an in-flight completion clear during disposal without publishing stale status', async () => {
    const local = makeController();
    const originalClear = local.storage.clear.bind(local.storage);
    let clearCalls = 0;
    let releaseClear!: () => void;
    const blockedClear = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    vi.spyOn(local.storage, 'clear').mockImplementation(async (sessionId) => {
      clearCalls += 1;
      await blockedClear;
      await originalClear(sessionId);
    });
    await startGoal(local);

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
    });
    await vi.waitFor(() => expect(clearCalls).toBe(1));

    const disposing = local.controller.dispose();
    releaseClear();
    await disposing;
    await tick();

    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.filter((update) => update.goal === null)).toHaveLength(0);
  });

  it('finishes the completion commit if Stop arrives while clearing goal storage', async () => {
    const local = makeController();
    const originalClear = local.storage.clear.bind(local.storage);
    let clearCalls = 0;
    let releaseClear!: () => void;
    const blockedClear = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    vi.spyOn(local.storage, 'clear').mockImplementation(async (sessionId) => {
      clearCalls += 1;
      await blockedClear;
      await originalClear(sessionId);
    });
    await startGoal(local);

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
    });
    await vi.waitFor(() => expect(clearCalls).toBe(1));

    await local.controller.pauseGoal('s1');
    expect((await local.storage.get('s1'))?.status).toBe('paused');
    releaseClear();
    await tick();

    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
  });

  it.each([
    { previousStop: false, intervention: 'none' },
    { previousStop: true, intervention: 'none' },
    { previousStop: false, intervention: 'same-turn steer' },
    { previousStop: false, intervention: 'new turn' },
    { previousStop: false, intervention: 'pause' },
    { previousStop: false, intervention: 'clear' },
  ] as const)('waits for an old completion clear before creating a replacement Goal ($previousStop, $intervention)', async ({ previousStop, intervention }) => {
    const local = makeController();
    const originalClear = local.storage.clear.bind(local.storage);
    let clearCalls = 0;
    let releaseClear!: () => void;
    const blockedClear = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    vi.spyOn(local.storage, 'clear').mockImplementation(async (sessionId) => {
      clearCalls += 1;
      await blockedClear;
      await originalClear(sessionId);
    });
    await startGoal(local, 'completed objective');

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
    });
    await vi.waitFor(() => expect(clearCalls).toBe(1));
    if (previousStop) await local.controller.pauseGoal('s1');
    local.session.generation = 7;
    local.session.running = true;

    let replacementSettled = false;
    const replacement = local.controller.setGoal({
      sessionId: 's1',
      objective: 'replacement objective',
    });
    void replacement.then(() => { replacementSettled = true; });
    await tick();
    expect(replacementSettled).toBe(false);
    expect((await local.storage.get('s1'))?.status).toBe(previousStop ? 'paused' : 'active');

    if (intervention === 'same-turn steer') publishUiSessionIntervention('s1');
    if (intervention === 'new turn') local.session.generation = 8;
    const stopping = intervention === 'pause' ? local.controller.pauseGoal('s1')
      : intervention === 'clear' ? local.controller.clearGoal('s1') : Promise.resolve();
    releaseClear();
    await stopping;
    if (intervention === 'pause' || intervention === 'clear') {
      await expect(replacement).resolves.toBeNull();
      local.session.running = false;
      local.session.emit({ type: 'done', data: {}, sessionTurnGeneration: 7 });
      await tick();
      expect(local.session.sends).toHaveLength(1);
      expect(await local.storage.get('s1')).toBeNull();
      await local.controller.dispose();
      return;
    }
    await expect(replacement).resolves.toMatchObject({
      status: 'active',
      objective: 'replacement objective',
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
    });
    expect(local.updates.at(-1)?.goal).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
    });
    expect(local.session.sends).toHaveLength(1);
    local.session.running = false;
    local.session.emit({ type: 'done', data: {}, sessionTurnGeneration: local.session.generation });
    await vi.waitFor(() => expect(local.session.sends).toHaveLength(2));
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 0, tokensUsed: 0 });
    await local.controller.dispose();
  });

  it('resumeGoal resumes a paused goal: preserves counters, fires a continuation', async () => {
    await startGoal(h);
    h.session.emitGoalTurn({ verdictJson: '```json\n{"goal_status":"continue","reason":""}\n```', tokens: 30 });
    await tick();
    await h.controller.pauseGoal('s1');
    const sendsBeforeResume = h.session.sends.length;
    await h.controller.resumeGoal('s1');
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.turnsUsed).toBe(1);
    expect(st?.tokensUsed).toBe(30);
    expect(st?.noProgressStreak).toBe(0);
    expect(h.session.sends.length).toBe(sendsBeforeResume + 1);
  });

  it('keeps Stop behind every active write from concurrent Resume calls', async () => {
    const local = makeController();
    await local.storage.set(seededGoal({ status: 'paused', lastReason: 'paused by user' }));
    const originalUpdate = local.storage.update.bind(local.storage);
    let activeWrites = 0;
    let releaseFirst!: () => void;
    const blockedFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const blockedSecond = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementation(async (sessionId, patch) => {
      if (patch.status === 'active') {
        activeWrites += 1;
        await (activeWrites === 1 ? blockedFirst : blockedSecond);
      }
      return originalUpdate(sessionId, patch);
    });

    const firstResume = local.controller.resumeGoal('s1');
    const secondResume = local.controller.resumeGoal('s1');
    await vi.waitFor(() => expect(activeWrites).toBe(2));
    releaseFirst();
    await firstResume;

    const updatesBeforeStop = local.updates.length;
    let stopSettled = false;
    const stop = local.controller.pauseGoal('s1');
    void stop.then(() => { stopSettled = true; });
    await tick();
    expect(stopSettled).toBe(false);

    releaseSecond();
    await Promise.all([secondResume, stop]);

    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(
      local.updates.slice(updatesBeforeStop).some((update) => update.goal?.status === 'active'),
    ).toBe(false);
  });

  it('does not bind Resume to the old vendor turn before Stop reaches idle', async () => {
    let sessionInTurn = false;
    const local = makeController({ isSessionInTurn: () => sessionInTurn });
    await startGoal(local);
    await local.controller.pauseGoal('s1');
    const sendsBeforeResume = local.session.sends.length;

    sessionInTurn = true;
    await local.controller.pauseGoal('s1');
    await local.controller.resumeGoal('s1');
    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.session.sends).toHaveLength(sendsBeforeResume);

    local.session.emitErrorTurn({ message: 'AbortError: interrupted' });
    sessionInTurn = false;
    await local.controller.resumeGoal('s1');

    expect((await local.storage.get('s1'))?.status).toBe('active');
    expect(local.session.sends).toHaveLength(sendsBeforeResume + 1);
  });

  it.each([
    ['normal completion', 'blocked', 'done'],
    ['terminal error', 'blocked', 'error'],
    ['abort', 'paused', 'abort'],
    ['provider close without a terminal event', 'paused', 'closed'],
  ] as const)(
    'honors one manual Resume for a %s turn while a %s goal waits for the old turn to settle',
    async (_label, status, terminalKind) => {
      let sessionInTurn = true;
      const local = makeController({ isSessionInTurn: () => sessionInTurn });
      await local.storage.set(seededGoal({ status, lastReason: 'waiting for old turn to settle' }));
      await local.controller.pauseGoal('s1');
      const sendsBeforeResume = local.session.sends.length;

      await local.controller.resumeGoal('s1');
      expect((await local.storage.get('s1'))?.status).toBe(status);
      expect(local.session.sends).toHaveLength(sendsBeforeResume);

      if (terminalKind === 'done') {
        local.session.emitGoalTurn({});
      } else if (terminalKind !== 'closed') {
        local.session.emitErrorTurn({
          message: terminalKind === 'abort' ? 'AbortError: interrupted' : 'old turn failed',
        });
      }
      sessionInTurn = false;
      await Promise.all([
        local.controller.maybeContinueActiveGoal('s1'),
        local.controller.maybeContinueActiveGoal('s1'),
        local.controller.maybeContinueActiveGoal('s1'),
      ]);
      await tick();

      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(sendsBeforeResume + 1);
    },
  );

  it('lets a later Stop cancel a deferred manual Resume', async () => {
    let sessionInTurn = true;
    const local = makeController({ isSessionInTurn: () => sessionInTurn });
    await local.storage.set(seededGoal({ status: 'blocked', lastReason: 'waiting for input' }));
    await local.controller.pauseGoal('s1');

    await local.controller.resumeGoal('s1');
    await local.controller.pauseGoal('s1');
    sessionInTurn = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await tick();

    expect((await local.storage.get('s1'))?.status).toBe('blocked');
    expect(local.session.sends).toHaveLength(0);
  });

  it('lets session teardown cancel a deferred Resume timer before a reused id goes idle', async () => {
    let sessionInTurn = true;
    const local = makeController({ isSessionInTurn: () => sessionInTurn });
    await local.storage.set(seededGoal({ status: 'paused', lastReason: 'old session settling' }));
    await local.controller.pauseGoal('s1');

    await local.controller.resumeGoal('s1');
    await local.controller.maybeContinueActiveGoal('s1');
    local.controller.cancelDeferredManualResume('s1');
    local.controller.cancelDeferredManualResume('s1');

    sessionInTurn = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await tick();

    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.session.sends).toHaveLength(0);
  });

  it('keeps the usage reset timer until a deferred manual Resume commits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let sessionInTurn = true;
    const local = makeController({
      isSessionInTurn: () => sessionInTurn,
      now: () => Date.now(),
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();

      await local.controller.resumeGoal('s1');
      expect((await local.storage.get('s1'))?.status).toBe('usageLimited');

      sessionInTurn = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(1);
      expect(local.notices).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
      expect(local.session.sends).toHaveLength(1);
      expect(local.notices).toEqual([]);
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('restores quota auto-resume when teardown cancels a deferred Resume after resetAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let sessionInTurn = true;
    const local = makeController({
      isSessionInTurn: () => sessionInTurn,
      now: () => Date.now(),
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      await local.controller.resumeGoal('s1');

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
      expect((await local.storage.get('s1'))?.status).toBe('usageLimited');
      expect(local.notices).toEqual([]);

      sessionInTurn = false;
      local.controller.cancelDeferredManualResume('s1', { restoreUsageResume: true });
      local.controller.cancelDeferredManualResume('s1', { restoreUsageResume: true });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.notices).toEqual([{ sessionId: 's1', kind: 'usage-resumed' }]);
      expect(local.session.sends).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(local.notices).toHaveLength(1);
      expect(local.session.sends).toHaveLength(1);
    } finally {
      local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'tracked turn', generation: 1, resumeFirst: false },
    { name: 'untracked turn', generation: 0, resumeFirst: false },
    { name: 'after a deferred manual Resume', generation: 1, resumeFirst: true },
  ])('keeps quota auto-resume after a busy /goal is rejected ($name)', async ({ generation, resumeFirst }) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      local.session.running = true;
      local.session.generation = generation;
      if (resumeFirst) await local.controller.resumeGoal('s1');

      await expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      local.session.running = false;
      await vi.advanceTimersByTimeAsync(999);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'usageLimited',
        objective: 'old objective',
        usageResetAt: 2_000,
      });
      expect(local.session.sends).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'old objective',
        usageResetAt: null,
      });
      expect(local.notices).toEqual([{ sessionId: 's1', kind: 'usage-resumed' }]);
      expect(local.session.sends).toHaveLength(1);
    } finally {
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['limits', 'failed edit', 'open', 'objective', 'pause', 'dispose'])(
    'handles a quota reset during an idle goal operation: %s',
    async (scenario) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const local = makeController({ now: () => Date.now() });
      try {
        await local.storage.set(seededGoal({
          status: 'usageLimited', usageResetAt: 2_000, lastReason: 'usage limit reached',
        }));
        await local.controller.resumeActiveGoals();
        const get = local.storage.get.bind(local.storage);
        const update = local.storage.update.bind(local.storage);
        if (scenario === 'open') {
          vi.spyOn(local.storage, 'get').mockImplementationOnce(async (id) => {
            entered.resolve();
            await gate.promise;
            return get(id);
          });
        } else {
          vi.spyOn(local.storage, 'update').mockImplementationOnce(async (id, patch) => {
            entered.resolve();
            await gate.promise;
            if (scenario === 'failed edit') throw new Error('save failed');
            return update(id, patch);
          });
        }
        const operation = scenario === 'open'
          ? local.controller.resumeOnOpen('s1')
          : local.controller.updateGoal('s1', scenario === 'limits' || scenario === 'failed edit'
            ? { maxTurns: 30, budgetTokens: 500 }
            : { objective: 'new objective' });
        await entered.promise;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(local.session.sends).toHaveLength(0);
        const stop = scenario === 'pause' ? local.controller.pauseGoal('s1')
          : scenario === 'dispose' ? local.controller.dispose() : undefined;
        gate.resolve();
        if (scenario === 'failed edit') await expect(operation).rejects.toThrow('save failed');
        else await operation;
        await stop;
        await vi.advanceTimersByTimeAsync(5_000);
        const state = await get('s1');
        if (scenario === 'limits') expect(state).toMatchObject({ maxTurns: 30, budgetTokens: 500 });
        if (scenario === 'objective') expect(state?.objective).toBe('new objective');
        expect(state?.status).toBe(scenario === 'pause' ? 'paused' : scenario === 'dispose' ? 'usageLimited' : 'active');
        expect(local.session.sends).toHaveLength(stop ? 0 : 1);
        expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(
          stop || scenario === 'objective' ? 0 : 1,
        );
      } finally {
        gate.resolve();
        await local.controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    'read failed',
    'ensure failed',
    'update failed',
    'update null',
    'clarification',
  ] as const)(
    'resumes once after quota reset fires during idle manual resume or clarification: %s',
    async (scenario) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let ensureCalls = 0;
      const local: ReturnType<typeof makeController> = makeController({
        now: () => Date.now(),
        ...(scenario === 'ensure failed'
          ? {
              ensureSession: async (id: string): Promise<SessionLike | undefined> => {
                ensureCalls += 1;
                if (ensureCalls === 1) {
                  entered.resolve();
                  await gate.promise;
                  throw new Error('restore failed');
                }
                return id === 's1' ? local.session : undefined;
              },
            }
          : {}),
      });
      try {
        await local.storage.set(seededGoal({
          status: 'usageLimited',
          usageResetAt: 2_000,
          lastReason: 'usage limit reached',
        }));
        await local.controller.resumeActiveGoals();
        const get = local.storage.get.bind(local.storage);
        if (scenario === 'read failed' || scenario === 'clarification') {
          vi.spyOn(local.storage, 'get').mockImplementationOnce(async (id) => {
            entered.resolve();
            await gate.promise;
            if (scenario === 'read failed') throw new Error('read failed');
            return get(id);
          });
        } else if (scenario === 'update failed' || scenario === 'update null') {
          vi.spyOn(local.storage, 'update').mockImplementationOnce(async () => {
            entered.resolve();
            await gate.promise;
            if (scenario === 'update failed') throw new Error('write failed');
            return null;
          });
        }
        const operation = scenario === 'clarification'
          ? local.controller.applyClarificationAnswer('s1', { q: 'clarified objective' }, [
              { options: [{ label: 'old objective' }, { label: 'clarified objective' }] },
            ])
          : local.controller.resumeGoal('s1');
        await entered.promise;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(local.session.sends).toHaveLength(0);
        gate.resolve();
        if (scenario === 'read failed') {
          await expect(operation).rejects.toThrow('read failed');
        } else if (scenario === 'ensure failed') {
          await expect(operation).rejects.toBeInstanceOf(GoalSessionRestoreError);
        } else if (scenario === 'update failed') {
          await expect(operation).rejects.toThrow('write failed');
        } else {
          await operation;
        }
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await get('s1')).toMatchObject({
          status: 'active',
          usageResetAt: null,
        });
        expect(local.session.sends).toHaveLength(1);
        expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(1);
      } finally {
        gate.resolve();
        await local.controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    'resume succeeded',
    'resume paused',
    'resume cleared',
    'resume disposing',
    'clarification paused',
    'clarification cleared',
    'clarification disposing',
  ] as const)(
    'does not trigger an extra quota auto-resume when operation succeeds, stops, or disposes: %s',
    async (scenario) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let ensureCalls = 0;
      const isResumeFailureStop =
        scenario === 'resume paused' ||
        scenario === 'resume cleared' ||
        scenario === 'resume disposing';
      const local: ReturnType<typeof makeController> = makeController({
        now: () => Date.now(),
        ...(isResumeFailureStop
          ? {
              ensureSession: async (id: string): Promise<SessionLike | undefined> => {
                ensureCalls += 1;
                if (ensureCalls === 1) {
                  entered.resolve();
                  await gate.promise;
                  throw new Error('restore failed');
                }
                return id === 's1' ? local.session : undefined;
              },
            }
          : {}),
      });
      try {
        await local.storage.set(seededGoal({
          status: 'usageLimited',
          usageResetAt: 2_000,
          lastReason: 'usage limit reached',
        }));
        await local.controller.resumeActiveGoals();
        const get = local.storage.get.bind(local.storage);
        const update = local.storage.update.bind(local.storage);
        if (scenario === 'resume succeeded') {
          vi.spyOn(local.storage, 'update').mockImplementationOnce(async (id, patch) => {
            entered.resolve();
            await gate.promise;
            return update(id, patch);
          });
        } else if (scenario.startsWith('clarification')) {
          vi.spyOn(local.storage, 'get').mockImplementationOnce(async (id) => {
            entered.resolve();
            await gate.promise;
            return get(id);
          });
        }
        const operation = scenario.startsWith('clarification')
          ? local.controller.applyClarificationAnswer('s1', { q: 'clarified objective' }, [
              { options: [{ label: 'old objective' }, { label: 'clarified objective' }] },
            ])
          : local.controller.resumeGoal('s1');
        await entered.promise;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(local.session.sends).toHaveLength(0);
        const stop =
          scenario === 'resume paused' || scenario === 'clarification paused'
            ? local.controller.pauseGoal('s1')
            : scenario === 'resume cleared' || scenario === 'clarification cleared'
              ? local.controller.clearGoal('s1')
              : scenario === 'resume disposing' || scenario === 'clarification disposing'
                ? local.controller.dispose()
                : undefined;
        gate.resolve();
        if (isResumeFailureStop) {
          await expect(operation).rejects.toBeInstanceOf(GoalSessionRestoreError);
        } else {
          await operation;
        }
        await stop;
        await vi.advanceTimersByTimeAsync(5_000);
        const state = await get('s1');
        if (scenario === 'resume succeeded') {
          expect(state?.status).toBe('active');
          expect(local.session.sends).toHaveLength(1);
        } else if (scenario === 'resume paused' || scenario === 'clarification paused') {
          expect(state?.status).toBe('paused');
          expect(local.session.sends).toHaveLength(0);
        } else if (scenario === 'resume cleared' || scenario === 'clarification cleared') {
          expect(state).toBeNull();
          expect(local.session.sends).toHaveLength(0);
        } else {
          expect(state?.status).toBe('usageLimited');
          expect(local.session.sends).toHaveLength(0);
        }
        expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(0);
      } finally {
        gate.resolve();
        await local.controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('attempts quota auto-resume only once after manual resume restore failure keeps failing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let ensureCalls = 0;
    const ensureSession = vi.fn(async (_id: string): Promise<SessionLike | undefined> => {
      ensureCalls += 1;
      if (ensureCalls === 1) {
        entered.resolve();
        await gate.promise;
      }
      throw new Error('restore still failing');
    });
    const local = makeController({
      now: () => Date.now(),
      ensureSession,
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      const operation = local.controller.resumeGoal('s1');
      await entered.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      gate.resolve();
      await expect(operation).rejects.toBeInstanceOf(GoalSessionRestoreError);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensureSession).toHaveBeenCalledTimes(2);
      expect((await local.storage.get('s1'))?.status).toBe('usageLimited');
      expect(local.session.sends).toHaveLength(0);
      expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(0);
    } finally {
      gate.resolve();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('does not duplicate or lose quota auto-resume when deferred manual resume fails after reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let ensureCalls = 0;
    const local: ReturnType<typeof makeController> = makeController({
      now: () => Date.now(),
      ensureSession: async (id: string): Promise<SessionLike | undefined> => {
        ensureCalls += 1;
        if (ensureCalls === 1) {
          entered.resolve();
          await gate.promise;
          throw new Error('restore failed');
        }
        return id === 's1' ? local.session : undefined;
      },
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      local.session.running = true;
      await local.controller.resumeGoal('s1');
      local.session.running = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(local.session.sends).toHaveLength(0);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        usageResetAt: null,
      });
      expect(local.session.sends).toHaveLength(1);
      expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(1);
    } finally {
      gate.resolve();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('resumes immediately once when quota is restored early while deferred manual resume write returns null', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const local = makeController({ now: () => Date.now() });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 10_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      local.session.running = true;
      await local.controller.resumeGoal('s1');
      vi.spyOn(local.storage, 'update').mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return null;
      });
      local.session.running = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      await entered.promise;
      await local.controller.resumeRestoredQuota(async (id) => id === 's1');
      expect(local.session.sends).toHaveLength(0);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(500);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        usageResetAt: null,
      });
      expect(local.session.sends).toHaveLength(1);
      expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(1);
    } finally {
      gate.resolve();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves due quota auto-resume when objective edit triggers resumeGoal and ensureSession fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let ensureCalls = 0;
    const local: ReturnType<typeof makeController> = makeController({
      now: () => Date.now(),
      ensureSession: async (id: string): Promise<SessionLike | undefined> => {
        ensureCalls += 1;
        if (ensureCalls === 1) {
          entered.resolve();
          await gate.promise;
          throw new Error('restore failed');
        }
        return id === 's1' ? local.session : undefined;
      },
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      const operation = local.controller.updateGoal('s1', { objective: 'new objective' });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(local.session.sends).toHaveLength(0);
      gate.resolve();
      await expect(operation).rejects.toBeInstanceOf(GoalSessionRestoreError);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'active',
        objective: 'new objective',
        usageResetAt: null,
      });
      expect(local.session.sends).toHaveLength(1);
      expect(local.notices.filter((n) => n.kind === 'usage-resumed')).toHaveLength(1);
    } finally {
      gate.resolve();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('restores quota auto-resume when resetAt passes while a busy /goal is being rejected', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => { releaseEnsure = resolve; });
    const ensureSession = vi.fn(async () => {
      await ensureGate;
      return local.session;
    });
    const local: ReturnType<typeof makeController> = makeController({
      ensureSession,
      now: () => Date.now(),
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 2_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      local.session.running = true;
      local.session.generation = 1;

      const rejected = expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(ensureSession).toHaveBeenCalledTimes(1);
      expect((await local.storage.get('s1'))?.status).toBe('usageLimited');

      releaseEnsure();
      await rejected;
      local.session.running = false;
      await vi.advanceTimersByTimeAsync(0);
      expect(await local.storage.get('s1')).toMatchObject({ status: 'active', objective: 'old objective' });
      expect(local.notices).toEqual([{ sessionId: 's1', kind: 'usage-resumed' }]);
      expect(local.session.sends).toHaveLength(1);
    } finally {
      releaseEnsure();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('leaves a manual Resume that is already saving alone when a busy /goal is rejected', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const local = makeController({ now: () => Date.now() });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 500_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      local.session.running = true;
      local.session.generation = 1;
      await local.controller.resumeGoal('s1');
      local.session.running = false;
      const save = local.storage.update.bind(local.storage);
      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
      const update = vi.spyOn(local.storage, 'update').mockImplementationOnce(async (...args) => {
        await saveGate;
        return save(...args);
      });
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect(update).toHaveBeenCalledTimes(1);

      local.session.running = true;
      await expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      releaseSave();
      await vi.advanceTimersByTimeAsync(0);
      local.session.running = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(1);
    } finally {
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves a concurrent manual Resume that adopted the /goal entry boundary while saving', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => { releaseEnsure = resolve; });
    let ensureCalls = 0;
    const ensureSession = vi.fn(async () => {
      ensureCalls += 1;
      if (ensureCalls === 1) await ensureGate;
      return local.session;
    });
    const local: ReturnType<typeof makeController> = makeController({
      ensureSession,
      now: () => Date.now(),
    });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 500_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();

      const rejected = expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureSession).toHaveBeenCalledTimes(1);

      const save = local.storage.update.bind(local.storage);
      const update = vi.spyOn(local.storage, 'update').mockImplementationOnce(async (...args) => {
        await saveGate;
        return save(...args);
      });
      const resumed = local.controller.resumeGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect(update).toHaveBeenCalledTimes(1);

      local.session.running = true;
      releaseEnsure();
      await rejected;
      releaseSave();
      await resumed;

      local.session.running = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(500_000);
      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(1);
    } finally {
      releaseEnsure();
      releaseSave();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves a concurrent manual Resume that adopted the /goal entry boundary before saving', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releaseSetGoalEnsure!: () => void;
    const setGoalEnsureGate = new Promise<void>((resolve) => { releaseSetGoalEnsure = resolve; });
    let releaseResumeEnsure!: () => void;
    const resumeEnsureGate = new Promise<void>((resolve) => { releaseResumeEnsure = resolve; });
    let ensureCalls = 0;
    const ensureSession = vi.fn(async () => {
      ensureCalls += 1;
      if (ensureCalls === 1) await setGoalEnsureGate;
      else if (ensureCalls === 2) await resumeEnsureGate;
      return local.session;
    });
    const local: ReturnType<typeof makeController> = makeController({
      ensureSession,
      now: () => Date.now(),
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 500_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();

      const rejected = expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureSession).toHaveBeenCalledTimes(1);

      const resumed = local.controller.resumeGoal('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect(ensureSession).toHaveBeenCalledTimes(2);

      local.session.running = true;
      releaseSetGoalEnsure();
      await rejected;

      releaseResumeEnsure();
      await resumed;

      local.session.running = false;
      await local.controller.maybeContinueActiveGoal('s1');
      await vi.advanceTimersByTimeAsync(200);
      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(1);
    } finally {
      releaseSetGoalEnsure();
      releaseResumeEnsure();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['limits edit', 'failed Resume'])('keeps quota auto-resume when a %s adopts the /goal entry boundary and finishes after the rejection', async (kind) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => { releaseEnsure = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    let ensureCalls = 0;
    const local: ReturnType<typeof makeController> = makeController({
      ensureSession: async () => {
        ensureCalls += 1;
        if (ensureCalls === 1) await ensureGate;
        return local.session;
      },
      now: () => Date.now(),
    });
    try {
      await local.storage.set(seededGoal({
        status: 'usageLimited',
        usageResetAt: 500_000,
        lastReason: 'usage limit reached',
      }));
      await local.controller.resumeActiveGoals();
      const rejected = expect(local.controller.setGoal({ sessionId: 's1', objective: 'new objective' }))
        .rejects.toThrow('still running');
      await vi.advanceTimersByTimeAsync(0);

      const save = local.storage.update.bind(local.storage);
      const update = vi.spyOn(local.storage, 'update').mockImplementationOnce(async (...args) => {
        await saveGate;
        if (kind === 'failed Resume') throw new Error('save failed');
        return save(...args);
      });
      const adopted = Promise.allSettled([
        kind === 'failed Resume' ? local.controller.resumeGoal('s1') : local.controller.updateGoal('s1', { maxTurns: 30 }),
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(update).toHaveBeenCalledTimes(1);

      local.session.running = true;
      releaseEnsure();
      await rejected;
      releaseSave();
      expect((await adopted)[0].status).toBe(kind === 'failed Resume' ? 'rejected' : 'fulfilled');
      expect((await local.storage.get('s1'))?.status).toBe('usageLimited');

      local.session.running = false;
      await vi.advanceTimersByTimeAsync(500_000);
      expect((await local.storage.get('s1'))?.status).toBe('active');
      expect(local.session.sends).toHaveLength(1);
    } finally {
      releaseEnsure();
      releaseSave();
      await local.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('lets clearGoal cancel a deferred manual Resume without reviving the old Goal', async () => {
    let sessionInTurn = true;
    const local = makeController({ isSessionInTurn: () => sessionInTurn });
    await local.storage.set(seededGoal({ status: 'blocked', lastReason: 'waiting for input' }));
    await local.controller.pauseGoal('s1');

    await local.controller.resumeGoal('s1');
    await local.controller.clearGoal('s1');
    sessionInTurn = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await tick();

    expect(await local.storage.get('s1')).toBeNull();
    expect(local.session.sends).toHaveLength(0);
  });

  it('lets dispose cancel a deferred manual Resume without starting a turn', async () => {
    let sessionInTurn = true;
    const local = makeController({ isSessionInTurn: () => sessionInTurn });
    await local.storage.set(seededGoal({ status: 'paused', lastReason: 'waiting for input' }));
    await local.controller.pauseGoal('s1');

    await local.controller.resumeGoal('s1');
    local.controller.dispose();
    sessionInTurn = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await tick();

    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.session.sends).toHaveLength(0);
  });

  it('does not let an older Resume consume the fresh boundary from a later Stop', async () => {
    await startGoal(h);
    await h.controller.pauseGoal('s1');
    const paused = await h.storage.get('s1');
    const sendsBeforeResume = h.session.sends.length;
    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    const getSpy = vi.spyOn(h.storage, 'get').mockReturnValueOnce(blockedGet);

    const olderResume = h.controller.resumeGoal('s1');
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    await h.controller.pauseGoal('s1');
    releaseGet(paused);
    await olderResume;

    expect((await h.storage.get('s1'))?.status).toBe('paused');
    expect(h.session.sends).toHaveLength(sendsBeforeResume);
  });

  it('blocks a manual Resume when the session cannot hydrate, then allows retry', async () => {
    await startGoal(h);
    await h.controller.pauseGoal('s1');
    const sendsBeforeResume = h.session.sends.length;

    h.setHydratable(false);
    await expect(h.controller.resumeGoal('s1')).rejects.toBeInstanceOf(
      GoalSessionRestoreError,
    );
    expect((await h.storage.get('s1'))?.status).toBe('blocked');
    expect((await h.storage.get('s1'))?.lastReason).toContain('unable to restore the agent session');
    expect(h.session.sends).toHaveLength(sendsBeforeResume);

    h.setHydratable(true);
    await h.controller.resumeGoal('s1');
    expect((await h.storage.get('s1'))?.status).toBe('active');
    expect(h.session.sends).toHaveLength(sendsBeforeResume + 1);
  });

  it('does not reattach or emit stale active when Stop cancels resume during ensureSession', async () => {
    const liveSession = new FakeSession('s1');
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls <= 2 ? liveSession : blockedEnsure;
      },
    });
    await startGoal(local);
    await local.controller.pauseGoal('s1');
    const sendsBeforeResume = liveSession.sends.length;

    const resumePromise = local.controller.resumeGoal('s1');
    await vi.waitFor(() => expect(ensureCalls).toBe(3));
    await local.controller.pauseGoal('s1');
    expect((await local.storage.get('s1'))?.status).toBe('paused');

    releaseEnsure(liveSession);
    await resumePromise;

    expect((await local.storage.get('s1'))?.status).toBe('paused');
    expect(local.updates.at(-1)?.goal?.status).toBe('paused');
    expect(liveSession.sends).toHaveLength(sendsBeforeResume);
  });

  it('resumeGoal is a no-op for a non-paused/blocked goal (e.g. active)', async () => {
    await startGoal(h);
    const sends = h.session.sends.length;
    await h.controller.resumeGoal('s1');
    expect(h.session.sends.length).toBe(sends);
  });

  it('resumeOnOpen can return after recovery while prompt acceptance remains pending', async () => {
    let markDispatchStarted!: () => void;
    let releaseDispatch!: (result: SessionSendResult) => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      markDispatchStarted = resolve;
    });
    const pendingDispatch = new Promise<SessionSendResult>((resolve) => {
      releaseDispatch = resolve;
    });
    const local = makeController();
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      markDispatchStarted();
      return pendingDispatch;
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'keep going' }));

    await expect(
      local.controller.resumeOnOpen('s1', { waitForDispatch: false }),
    ).resolves.toBeUndefined();
    await dispatchStarted;

    expect(local.session.sends).toHaveLength(1);
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active' });

    releaseDispatch({ accepted: true });
    await Promise.resolve();
  });

  it('converges a detached resume-on-open dispatch failure to blocked', async () => {
    let markDispatchStarted!: () => void;
    let releaseDispatch!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      markDispatchStarted = resolve;
    });
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const local = makeController();
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      markDispatchStarted();
      await dispatchGate;
      throw new Error('provider unavailable');
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'recover safely' }));

    await local.controller.resumeOnOpen('s1', { waitForDispatch: false });
    await dispatchStarted;
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active' });

    releaseDispatch();
    await vi.waitFor(async () => {
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked',
        lastReason: expect.stringContaining('provider unavailable'),
      });
    });
    expect(local.session.sends).toHaveLength(1);
  });

  it('converges a detached resume-on-open preflight read failure to blocked', async () => {
    const local = makeController();
    const active = seededGoal({ status: 'active', objective: 'recover safely' });
    await local.storage.set(active);
    vi.spyOn(local.storage, 'get')
      .mockResolvedValueOnce(active)
      .mockRejectedValueOnce(new Error('goal state read unavailable'));

    await local.controller.resumeOnOpen('s1', { waitForDispatch: false });

    await vi.waitFor(async () => {
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked',
        lastReason: expect.stringContaining('unable to read Goal state'),
      });
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('resumeOnOpen activates a dormant active goal (attach + fire) when the conversation is opened', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: 'keep going', turnsUsed: 0 }));
    expect(h.session.sends).toHaveLength(0);
    await h.controller.resumeOnOpen('s1');
    expect(h.session.sends.length).toBeGreaterThanOrEqual(1);
    expect(h.session.sends.at(-1)?.content).toContain('keep going');
  });

  it('blocks a dormant active goal when opening cannot restore its session', async () => {
    const local = makeController();
    local.setHydratable(false);
    await local.storage.set(seededGoal({ status: 'active', objective: 'cannot restore' }));

    await local.controller.resumeOnOpen('s1');

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('blocks and releases a dormant lifecycle boundary when agent-switch bootstrap rejects', async () => {
    let acquireCalls = 0;
    const acquirePendingAgentSwitch = vi.fn(async () => {
      acquireCalls += 1;
      if (acquireCalls === 1) throw new Error('agent switch bootstrap failed');
      return () => {};
    });
    const local = makeController({ acquirePendingAgentSwitch });
    await local.storage.set(seededGoal({ status: 'active', objective: 'recover safely' }));

    await local.controller.resumeOnOpen('s1');

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(local.session.sends).toHaveLength(0);

    await local.controller.resumeGoal('s1');

    expect((await local.storage.get('s1'))?.status).toBe('active');
    expect(local.session.sends).toHaveLength(1);
    expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2);
  });

  it('keeps a fail-closed owner when persisting a restore failure is unavailable', async () => {
    const acquirePendingAgentSwitch = vi.fn(async () => {
      throw new Error('agent switch bootstrap failed');
    });
    const local = makeController({ acquirePendingAgentSwitch });
    await local.storage.set(seededGoal({ status: 'active', objective: 'do not replay' }));
    const update = vi.spyOn(local.storage, 'update').mockRejectedValueOnce(
      new Error('goal storage unavailable'),
    );

    await expect(local.controller.resumeOnOpen('s1')).rejects.toBeInstanceOf(
      GoalSessionRestoreError,
    );
    await local.controller.resumeOnOpen('s1');

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      objective: 'do not replay',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(1);
    expect(local.session.sends).toHaveLength(0);
  });

  it('propagates an unpersisted second restore failure through resume-on-open', async () => {
    const session = new FakeSession('s1', 'pi');
    let ensureCalls = 0;
    const local = makeController({
      getSession: () => session,
      ensureSession: async () => {
        ensureCalls += 1;
        return ensureCalls === 1 ? session : undefined;
      },
      acquirePendingAgentSwitch: async () => () => {},
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'recover once' }));
    const update = vi.spyOn(local.storage, 'update').mockRejectedValueOnce(
      new Error('goal storage unavailable'),
    );

    await expect(local.controller.resumeOnOpen('s1')).rejects.toBeInstanceOf(
      GoalSessionRestoreError,
    );
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active' });

    await local.controller.resumeOnOpen('s1');

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'blocked',
      lastReason: expect.stringContaining('unable to restore the agent session'),
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(ensureCalls).toBe(2);
    expect(session.sends).toHaveLength(0);
  });

  it('does not let a late resume-on-open bootstrap failure overwrite a newer Stop boundary', async () => {
    let markBootstrapStarted!: () => void;
    const bootstrapStarted = new Promise<void>((resolve) => {
      markBootstrapStarted = resolve;
    });
    let rejectBootstrap!: (error: Error) => void;
    const bootstrap = new Promise<() => void>((_resolve, reject) => {
      rejectBootstrap = reject;
    });
    const local = makeController({
      acquirePendingAgentSwitch: () => {
        markBootstrapStarted();
        return bootstrap;
      },
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'stay paused' }));

    const resuming = local.controller.resumeOnOpen('s1');
    await bootstrapStarted;
    await local.controller.pauseGoal('s1');
    rejectBootstrap(new Error('late bootstrap failure'));
    await resuming;

    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      lastReason: 'paused by user',
    });
    expect(local.session.sends).toHaveLength(0);
  });

  it('does not let a stale startup active snapshot overwrite a concurrent Stop', async () => {
    const active = seededGoal({ status: 'active', objective: 'stay stopped' });
    await h.storage.set(active);
    let releaseList!: (states: GoalState[]) => void;
    const blockedList = new Promise<GoalState[]>((resolve) => {
      releaseList = resolve;
    });
    vi.spyOn(h.storage, 'listActive').mockReturnValueOnce(blockedList);

    const startupResume = h.controller.resumeActiveGoals();
    await h.controller.pauseGoal('s1');
    expect((await h.storage.get('s1'))?.status).toBe('paused');

    releaseList([active]);
    await startupResume;

    expect((await h.storage.get('s1'))?.status).toBe('paused');
    expect(h.updates.at(-1)?.goal?.status).toBe('paused');
    expect(h.session.sends).toHaveLength(0);
  });

  it('does not let a startup resume scan repopulate runtime state after disposal', async () => {
    const local = makeController();
    const active = seededGoal({ status: 'active', objective: 'old account goal' });
    await local.storage.set(active);
    let releaseList!: (states: GoalState[]) => void;
    const blockedList = new Promise<GoalState[]>((resolve) => {
      releaseList = resolve;
    });
    vi.spyOn(local.storage, 'listActive').mockReturnValueOnce(blockedList);

    const startupResume = local.controller.resumeActiveGoals();
    local.controller.dispose();
    releaseList([active]);
    await startupResume;

    expect(local.session.hasListener()).toBe(false);
    expect(local.session.sends).toHaveLength(0);
    expect(local.updates).toHaveLength(0);
  });

  it('does not let a per-goal startup lookup attach after disposal', async () => {
    const local = makeController();
    const active = seededGoal({ status: 'active', objective: 'old account goal' });
    await local.storage.set(active);
    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    vi.spyOn(local.storage, 'get').mockReturnValueOnce(blockedGet);

    const startupResume = local.controller.resumeActiveGoals();
    await vi.waitFor(() => expect(local.storage.get).toHaveBeenCalledWith('s1'));
    local.controller.dispose();
    releaseGet(active);
    await startupResume;

    expect(local.session.hasListener()).toBe(false);
    expect(local.session.sends).toHaveLength(0);
    expect(local.updates).toHaveLength(0);
  });

  it('auto-resumes dormant active goals on startup when shouldAutoResumeDormantGoal allows it and reports coverage', async () => {
    const dormantSession = new FakeSession('s1', 'claude-code');
    const liveSessions = new Map<string, FakeSession>();
    const local = makeController({
      getSession: (id) => liveSessions.get(id),
      ensureSession: async (id) => {
        if (id !== 's1') return undefined;
        liveSessions.set(id, dormantSession);
        return dormantSession;
      },
      shouldAutoResumeDormantGoal: async (id) => id === 's1',
    });
    await local.storage.set(seededGoal({ sessionId: 's1', status: 'active', objective: 'survive update' }));
    await local.storage.set(seededGoal({ sessionId: 's2', status: 'active', objective: 'stay dormant' }));

    await local.controller.resumeActiveGoals();
    await local.controller.whenStartupResumeSettled();

    expect(dormantSession.hasListener()).toBe(true);
    await vi.waitFor(() => expect(dormantSession.sends).toHaveLength(1));
    expect(local.controller.isCoveringStartupResume('s1')).toBe(true);
    expect(local.controller.isCoveringStartupResume('s2')).toBe(false);
    expect(local.controller.countStartupResumed()).toBe(1);
    await local.controller.dispose();
  });

  it('keeps other dormant active goals resuming when one dormant restore fails', async () => {
    const healthySession = new FakeSession('s2', 'claude-code');
    const liveSessions = new Map<string, FakeSession>();
    const local = makeController({
      getSession: (id) => liveSessions.get(id),
      ensureSession: async (id) => {
        if (id === 's1') throw new Error('restore failed');
        if (id !== 's2') return undefined;
        liveSessions.set(id, healthySession);
        return healthySession;
      },
      shouldAutoResumeDormantGoal: async () => true,
    });
    await local.storage.set(seededGoal({ sessionId: 's1', status: 'active', objective: 'broken goal' }));
    await local.storage.set(seededGoal({ sessionId: 's2', status: 'active', objective: 'healthy goal' }));

    await local.controller.resumeActiveGoals();

    expect(healthySession.hasListener()).toBe(true);
    expect(local.controller.isCoveringStartupResume('s1')).toBe(false);
    expect(local.controller.isCoveringStartupResume('s2')).toBe(true);
    expect(local.controller.countStartupResumed()).toBe(1);
    await vi.waitFor(() => expect(healthySession.sends).toHaveLength(1));
    expect((await local.storage.get('s1'))?.status).toBe('blocked');
    await local.controller.dispose();
  });

  it('resumeOnOpen 在释放 route 锁前挂 listener，并在会话随即关闭后迁移到重建会话', async () => {
    const firstSession = new FakeSession('s1', 'claude-code');
    const recreatedSession = new FakeSession('s1', 'claude-code');
    let live: FakeSession | undefined = firstSession;
    let acquireCount = 0;
    const acquirePendingAgentSwitch = vi.fn(async () => {
      acquireCount += 1;
      if (acquireCount === 1) {
        return () => {
          live = undefined;
        };
      }
      return () => {};
    });
    const local = makeController({
      getSession: () => live,
      ensureSession: async () => {
        if (!live) live = recreatedSession;
        return live;
      },
      acquirePendingAgentSwitch,
    });
    await local.storage.set(seededGoal({ status: 'active', objective: 'survive rewire' }));

    await local.controller.resumeOnOpen('s1');
    expect(recreatedSession.sends).toHaveLength(1);

    recreatedSession.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"rewired"}\n```',
      tokens: 5,
    });
    await tick();

    expect(local.completions).toHaveLength(1);
    expect(local.completions[0].summary.reason).toBe('rewired');
  });

  it('resumeOnOpen is a no-op for non-active goals and for goals already being managed', async () => {
    await h.storage.set(seededGoal({ status: 'paused', objective: 'p' }));
    await h.controller.resumeOnOpen('s1');
    expect(h.session.sends).toHaveLength(0);
    const h2 = makeController();
    await h2.controller.setGoal({ sessionId: 's1', objective: 'managed' });
    const n = h2.session.sends.length;
    await h2.controller.resumeOnOpen('s1');
    expect(h2.session.sends.length).toBe(n);
  });

  it('maybeContinueActiveGoal does not overlap an accepted Goal turn before provider running state arrives', async () => {
    await h.controller.maybeContinueActiveGoal('s1');
    expect(h.session.sends).toHaveLength(0);
    await startGoal(h);
    const before = h.session.sends.length;
    await h.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(h.session.sends.length).toBe(before);
    await h.controller.pauseGoal('s1');
    const afterPause = h.session.sends.length;
    await h.controller.maybeContinueActiveGoal('s1');
    await tick();
    expect(h.session.sends.length).toBe(afterPause);
  });

  it('reports an input restoration failure without sending or silently staying active', async () => {
    const local = makeController({ ensureInputReady: async () => { throw new Error('queue read failed'); } });
    await expect(startGoal(local)).rejects.toThrow('queue read failed');
    expect(await local.storage.get('s1')).toMatchObject({ status: 'blocked', lastReason: 'turn dispatch failed: unable to restore input queue' });
    expect(local.session.sends).toHaveLength(0);
    await local.controller.dispose();
  });

  it('yields to input arriving during the final pre-dispatch await, then sends once', async () => {
    let inputBlocked = false;
    let yielded = false;
    const rollback = vi.fn();
    const local = makeController({
      ensureInputReady: async () => !inputBlocked, isInputBlocked: () => inputBlocked,
      beforeDispatchUserTurn: async () => { if (!yielded) { inputBlocked = true; yielded = true; } }, onUndispatchedUserTurn: rollback,
    });
    await startGoal(local);
    expect(local.session.sends).toHaveLength(0);
    expect(rollback).toHaveBeenCalledOnce();
    inputBlocked = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await vi.waitFor(() => expect(local.session.sends).toHaveLength(1));
    await local.controller.dispose();
  });

  it('continues after queued ordinary input and counts only the Goal turn', async () => {
    let inputBlocked = false;
    const local = makeController({ ensureInputReady: async () => !inputBlocked, isInputBlocked: () => inputBlocked });
    await startGoal(local);
    inputBlocked = true;
    local.session.emitGoalTurn({ toolUse: true, tokens: 10 });
    await tick();
    expect(local.session.sends).toHaveLength(1);
    local.session.emitGoalTurn({ origin: 'user', toolUse: true, tokens: 900 });
    await tick();
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 1, tokensUsed: 10 });
    expect(local.session.sends).toHaveLength(1);
    inputBlocked = false;
    await Promise.all([local.controller.maybeContinueActiveGoal('s1'), local.controller.maybeContinueActiveGoal('s1')]);
    await vi.waitFor(() => expect(local.session.sends).toHaveLength(2));
    await tick();
    expect(local.session.sends).toHaveLength(2);
    await local.controller.dispose();
  });

  it.each(['pause', 'clear'] as const)('does not resume from a late queue release after %s', async action => {
    let inputBlocked = true;
    const ensureInputReady = vi.fn(async () => !inputBlocked);
    const local = makeController({ ensureInputReady, isInputBlocked: () => inputBlocked });
    await startGoal(local);
    const attempts = ensureInputReady.mock.calls.length;
    await tick();
    expect(ensureInputReady).toHaveBeenCalledTimes(attempts);
    expect(local.session.sends).toHaveLength(0);
    if (action === 'pause') await local.controller.pauseGoal('s1');
    else await local.controller.clearGoal('s1');
    inputBlocked = false;
    await local.controller.maybeContinueActiveGoal('s1');
    local.session.emit({ type: 'done', data: {}, turnOrigin: { kind: 'user' } });
    await tick();
    expect(local.session.sends).toHaveLength(0);
    await local.controller.dispose();
  });

  it('ignores background output and terminal tails instead of treating them as input or Goal work', async () => {
    await startGoal(h);
    h.session.emit({ type: 'text', turnScope: 'background', data: { text: '{"goal_status":"complete"}', isFinal: true } });
    h.session.emit({ type: 'done', turnScope: 'background', data: {} });
    await tick();
    expect(h.session.sends).toHaveLength(1);
    expect(h.completions).toHaveLength(0);
    h.session.emitGoalTurn({ toolUse: true, tokens: 15 });
    await vi.waitFor(() => expect(h.session.sends).toHaveLength(2));
    expect(await h.storage.get('s1')).toMatchObject({ status: 'active', turnsUsed: 1, tokensUsed: 15 });
  });

  it('applyClarificationAnswer rewrites the objective on the first turn, persists an updated marker, and emits', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: '想想', turnsUsed: 0 }));
    await h.controller.applyClarificationAnswer('s1', { '你想让我做什么?': '整理工作环境' }, [
      { options: [{ label: '想想' }, { label: '整理工作环境' }] },
    ]);
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('整理工作环境');
    expect(h.userMessages.some((m) => m.updated === true && m.content === '整理工作环境')).toBe(true);
    expect(h.updates.at(-1)?.goal?.objective).toBe('整理工作环境');
  });

  it('keeps a clarification objective and marker committed before a later Stop settles', async () => {
    const markers: string[] = [];
    let releaseMarker!: () => void;
    const blockedMarker = new Promise<void>((resolve) => {
      releaseMarker = resolve;
    });
    const local = makeController({
      persistUserMessage: async (_sessionId, content, opts) => {
        if (!opts?.goalObjective?.updated) return;
        markers.push(content);
        await blockedMarker;
      },
    });
    await local.storage.set(
      seededGoal({ status: 'active', objective: 'old objective', turnsUsed: 0 }),
    );

    const clarification = local.controller.applyClarificationAnswer(
      's1',
      { q: 'clarified objective' },
      [{ options: [{ label: 'old objective' }, { label: 'clarified objective' }] }],
    );
    await vi.waitFor(() => expect(markers).toEqual(['clarified objective']));
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'clarified objective',
    });

    let stopSettled = false;
    const stop = local.controller.pauseGoal('s1').then(() => {
      stopSettled = true;
    });
    await tick();
    expect(stopSettled).toBe(false);

    releaseMarker();
    await Promise.all([clarification, stop]);
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'clarified objective',
    });
    expect(markers).toEqual(['clarified objective']);

    await local.controller.resumeGoal('s1');
    await local.controller.applyClarificationAnswer(
      's1',
      { q: 'second objective' },
      [{ options: [{ label: 'clarified objective' }, { label: 'second objective' }] }],
    );
    expect((await local.storage.get('s1'))?.objective).toBe('clarified objective');
    expect(markers).toEqual(['clarified objective']);
  });

  it('releases only its own clarification claim when persistence fails after Stop takes over', async () => {
    const local = makeController();
    await local.storage.set(
      seededGoal({ status: 'active', objective: 'old objective', turnsUsed: 0 }),
    );
    let markUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const blockedUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async () => {
      markUpdateStarted();
      await blockedUpdate;
      throw new Error('clarification write failed');
    });

    const clarification = local.controller.applyClarificationAnswer(
      's1',
      { q: 'failed objective' },
      [{ options: [{ label: 'old objective' }, { label: 'failed objective' }] }],
    );
    await updateStarted;
    const stop = local.controller.pauseGoal('s1');
    releaseUpdate();

    await expect(clarification).rejects.toThrow('clarification write failed');
    await stop;
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'old objective',
    });

    await local.controller.resumeGoal('s1');
    await local.controller.applyClarificationAnswer(
      's1',
      { q: 'retry objective' },
      [{ options: [{ label: 'old objective' }, { label: 'retry objective' }] }],
    );
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'retry objective',
    });
    expect(local.userMessages.filter((message) => message.updated === true)).toEqual([
      { sessionId: 's1', content: 'retry objective', updated: true },
    ]);
  });

  it('ignores a clarification answer that arrives after its first turn has begun finalizing', async () => {
    const local = makeController();
    await startGoal(local, 'old objective');
    const initial = await local.storage.get('s1');
    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    const getSpy = vi.spyOn(local.storage, 'get').mockReturnValueOnce(blockedGet);

    const clarification = local.controller.applyClarificationAnswer(
      's1',
      { q: 'late objective' },
      [{ options: [{ label: 'old objective' }, { label: 'late objective' }] }],
    );
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"keep going"}\n```',
      tokens: 10,
    });
    await vi.waitFor(async () => expect((await local.storage.get('s1'))?.turnsUsed).toBe(1));

    releaseGet(initial);
    await clarification;
    expect(await local.storage.get('s1')).toMatchObject({
      turnsUsed: 1,
      objective: 'old objective',
    });
    expect(local.userMessages.filter((message) => message.updated === true)).toHaveLength(0);
  });

  it('allows only one concurrent clarification answer to commit per goal', async () => {
    const local = makeController();
    await startGoal(local, 'old objective');
    const initial = await local.storage.get('s1');
    let releaseFirstGet!: (state: GoalState | null) => void;
    let releaseSecondGet!: (state: GoalState | null) => void;
    const firstGet = new Promise<GoalState | null>((resolve) => {
      releaseFirstGet = resolve;
    });
    const secondGet = new Promise<GoalState | null>((resolve) => {
      releaseSecondGet = resolve;
    });
    const getSpy = vi
      .spyOn(local.storage, 'get')
      .mockReturnValueOnce(firstGet)
      .mockReturnValueOnce(secondGet);

    const first = local.controller.applyClarificationAnswer(
      's1',
      { q: 'first objective' },
      [{ options: [{ label: 'old objective' }, { label: 'first objective' }] }],
    );
    const second = local.controller.applyClarificationAnswer(
      's1',
      { q: 'second objective' },
      [{ options: [{ label: 'old objective' }, { label: 'second objective' }] }],
    );
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(2));
    releaseFirstGet(initial);
    releaseSecondGet(initial);
    await Promise.all([first, second]);

    expect((await local.storage.get('s1'))?.objective).toBe('first objective');
    expect(
      local.userMessages
        .filter((message) => message.updated === true)
        .map((message) => message.content),
    ).toEqual(['first objective']);
  });

  it('applyClarificationAnswer does NOT rewrite for an arbitrary first-turn work question (no verbatim-goal option)', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: '修复登录 bug', turnsUsed: 0 }));
    await h.controller.applyClarificationAnswer('s1', { '用哪个环境?': 'staging' }, [
      { options: [{ label: 'staging' }, { label: 'prod' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('修复登录 bug');
    expect(h.userMessages.some((m) => m.updated === true)).toBe(false);
    await h.controller.applyClarificationAnswer('s1', { q: '整理登录模块测试' }, [
      { options: [{ label: '修复登录 bug' }, { label: '整理登录模块测试' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('整理登录模块测试');
  });

  it('applyClarificationAnswer does NOT rewrite once the goal has run a turn (turnsUsed>0)', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: '原目标', turnsUsed: 2 }));
    await h.controller.applyClarificationAnswer('s1', { q: '一个中途的回答' }, [
      { options: [{ label: '原目标' }, { label: '一个中途的回答' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('原目标');
    expect(h.userMessages.some((m) => m.updated === true)).toBe(false);
  });

  it('applyClarificationAnswer is a no-op when the answer equals the current objective (keep-as-is)', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: '想想', turnsUsed: 0 }));
    await h.controller.applyClarificationAnswer('s1', { q: '想想' }, [
      { options: [{ label: '想想' }, { label: '整理一下' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('想想');
    expect(h.userMessages.some((m) => m.updated === true)).toBe(false);
  });

  it('applyClarificationAnswer rewrites only ONCE per goal (a second ask on the first turn cannot overwrite)', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: '想想', turnsUsed: 0 }));
    await h.controller.applyClarificationAnswer('s1', { q1: '整理工作环境' }, [
      { options: [{ label: '想想' }, { label: '整理工作环境' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('整理工作环境');
    await h.controller.applyClarificationAnswer('s1', { q2: '/some/dir' }, [
      { options: [{ label: '/some/dir' }, { label: '/other' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('整理工作环境');
    await h.controller.setGoal({ sessionId: 's1', objective: '新目标' });
    await h.controller.applyClarificationAnswer('s1', { q: '具体化的新目标' }, [
      { options: [{ label: '新目标' }, { label: '具体化的新目标' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('具体化的新目标');
  });

  it('applyClarificationAnswer is a no-op for a non-active goal', async () => {
    await h.storage.set(seededGoal({ status: 'paused', objective: '原目标', turnsUsed: 0 }));
    await h.controller.applyClarificationAnswer('s1', { q: '新方向' }, [
      { options: [{ label: '原目标' }, { label: '新方向' }] },
    ]);
    expect((await h.storage.get('s1'))?.objective).toBe('原目标');
  });

  it('clearGoal removes the row and emits a null goal', async () => {
    await startGoal(h);
    await h.controller.clearGoal('s1');
    expect(await h.storage.get('s1')).toBeNull();
    expect(h.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
  });

  it('clearGoal interrupts the in-flight goal turn before removing the goal', async () => {
    const stopActiveGoalTurn = vi.fn();
    const local = makeController({ stopActiveGoalTurn });
    await startGoal(local);

    await local.controller.clearGoal('s1');

    expect(stopActiveGoalTurn).toHaveBeenCalledOnce();
    expect(stopActiveGoalTurn).toHaveBeenCalledWith('s1');
    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
  });

  it('clearGoal interrupts a goal turn after vendor dispatch starts but before send resolves', async () => {
    const stopActiveGoalTurn = vi.fn();
    const local = makeController({ stopActiveGoalTurn });
    let releaseSend!: () => void;
    const sendPending = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      await sendPending;
      return { accepted: true };
    });

    const setPromise = startGoal(local);
    await vi.waitFor(() => expect(local.session.sends).toHaveLength(1));
    await local.controller.clearGoal('s1');

    expect(stopActiveGoalTurn).toHaveBeenCalledOnce();
    releaseSend();
    await setPromise;
    expect(await local.storage.get('s1')).toBeNull();
  });

  it('clearGoal cancels a goal send waiting before vendor dispatch', async () => {
    const stopActiveGoalTurn = vi.fn();
    const local = makeController({ stopActiveGoalTurn });
    let releasePreDispatchGate!: () => void;
    const preDispatchGate = new Promise<void>((resolve) => {
      releasePreDispatchGate = resolve;
    });
    let signal: AbortSignal | undefined;
    let vendorDispatches = 0;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      signal = opts?.signal;
      await preDispatchGate;
      if (signal?.aborted) {
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      }
      opts?.onDispatching?.();
      vendorDispatches += 1;
      return { accepted: true };
    });

    const setPromise = startGoal(local);
    await vi.waitFor(() => expect(local.session.sends).toHaveLength(1));
    await local.controller.clearGoal('s1');
    releasePreDispatchGate();
    await setPromise;

    expect(signal?.aborted).toBe(true);
    expect(vendorDispatches).toBe(0);
    expect(stopActiveGoalTurn).not.toHaveBeenCalled();
    expect(await local.storage.get('s1')).toBeNull();
  });

  it('clearGoal does not interrupt a non-goal turn', async () => {
    const stopActiveGoalTurn = vi.fn();
    const local = makeController({ stopActiveGoalTurn });
    await local.storage.set(seededGoal());
    local.session.running = true;

    await local.controller.clearGoal('s1');

    expect(stopActiveGoalTurn).not.toHaveBeenCalled();
    expect(await local.storage.get('s1')).toBeNull();
  });

  it.each(['done', 'error'] as const)(
    'clearGoal does not interrupt a queued user turn after the goal %s terminal event',
    async (terminalEvent) => {
      const stopActiveGoalTurn = vi.fn();
      const local = makeController({ stopActiveGoalTurn });
      await startGoal(local);
      const active = await local.storage.get('s1');
      let releaseFinalizeGet!: (state: GoalState | null) => void;
      const blockedFinalizeGet = new Promise<GoalState | null>((resolve) => {
        releaseFinalizeGet = resolve;
      });
      vi.spyOn(local.storage, 'get').mockImplementationOnce(() => blockedFinalizeGet);

      if (terminalEvent === 'done') {
        local.session.emitGoalTurn({
          toolUse: true,
          verdictJson: '```json\n{"goal_status":"continue","reason":"next"}\n```',
          origin: 'goal',
        });
      } else {
        local.session.emitErrorTurn({ message: 'goal turn failed' });
      }
      local.session.running = true;

      await local.controller.clearGoal('s1');

      expect(stopActiveGoalTurn).not.toHaveBeenCalled();
      expect(await local.storage.get('s1')).toBeNull();
      releaseFinalizeGet(active);
      await tick();
    },
  );

  it('does not re-mark a goal turn when its terminal event arrives before send resolves', async () => {
    const stopActiveGoalTurn = vi.fn();
    const local = makeController({ stopActiveGoalTurn });
    let releaseFinalizeGet!: (state: GoalState | null) => void;
    const blockedFinalizeGet = new Promise<GoalState | null>((resolve) => {
      releaseFinalizeGet = resolve;
    });
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      opts?.onDispatching?.();
      vi.spyOn(local.storage, 'get').mockImplementationOnce(() => blockedFinalizeGet);
      local.session.emitGoalTurn({
        toolUse: true,
        verdictJson: '```json\n{"goal_status":"continue","reason":"next"}\n```',
        origin: 'goal',
      });
      return { accepted: true };
    });

    await startGoal(local);
    const active = seededGoal({ objective: 'make tests pass' });
    local.session.running = true;

    await local.controller.clearGoal('s1');

    expect(stopActiveGoalTurn).not.toHaveBeenCalled();
    expect(await local.storage.get('s1')).toBeNull();
    releaseFinalizeGet(active);
    await tick();
  });

  it('does not cancel the send signal after the goal crosses the dispatch boundary', async () => {
    const local = makeController();
    let releaseSend!: () => void;
    const sendPending = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let signal: AbortSignal | undefined;
    vi.spyOn(local.session, 'send').mockImplementation(async (
      message: Parameters<FakeSession['send']>[0],
      opts: Parameters<FakeSession['send']>[1],
    ): Promise<SessionSendResult> => {
      const content = typeof message === 'string' ? message : message.content;
      local.session.sends.push({ content, originKind: opts?.origin?.kind });
      signal = opts?.signal;
      opts?.onDispatching?.();
      local.session.emitGoalTurn({
        toolUse: true,
        verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
        origin: 'goal',
      });
      await sendPending;
      return signal?.aborted
        ? { accepted: false, reason: 'cancelled-before-dispatch' }
        : { accepted: true };
    });

    const setPromise = startGoal(local);
    await vi.waitFor(() => expect(local.completions).toHaveLength(1));

    expect(signal?.aborted).toBe(false);
    releaseSend();
    await setPromise;
    expect(await local.storage.get('s1')).toBeNull();
  });

  it('clearGoal still removes persisted state when stopping the goal turn throws', async () => {
    const local = makeController({
      stopActiveGoalTurn: () => {
        throw new Error('stop coordinator unavailable');
      },
    });
    await startGoal(local);

    await expect(local.controller.clearGoal('s1')).resolves.toBeUndefined();

    expect(await local.storage.get('s1')).toBeNull();
    expect(local.updates.at(-1)).toEqual({ sessionId: 's1', goal: null });
  });

  it('updateGoal resumes a budgetLimited max-turns goal when the new maxTurns allows more turns', async () => {
    await h.storage.set(seededGoal({ status: 'budgetLimited', turnsUsed: 5, maxTurns: 5, lastReason: 'max turns reached' }));
    const updated = await h.controller.updateGoal('s1', { maxTurns: 6 });
    await tick();
    expect(updated?.status).toBe('active');
    expect((await h.storage.get('s1'))?.maxTurns).toBe(6);
    expect(h.session.sends).toHaveLength(1);
    expect(h.session.sends[0].content).toContain('[Goal] Continue working toward this goal');
    expect(h.persistedLimits).toHaveLength(0);
  });

  it('updateGoal resumes a budgetLimited token-budget goal when the new budget allows more tokens', async () => {
    await h.storage.set(seededGoal({ status: 'budgetLimited', tokensUsed: 1000, budgetTokens: 1000, lastReason: 'token budget reached' }));
    await h.controller.updateGoal('s1', { budgetTokens: 1200 });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.budgetTokens).toBe(1200);
    expect(h.session.sends).toHaveLength(1);
  });

  it('updateGoal keeps a budgetLimited goal stopped when only the objective changes and limits are still exceeded', async () => {
    await h.storage.set(seededGoal({
      status: 'budgetLimited',
      objective: 'old objective',
      turnsUsed: 5,
      maxTurns: 5,
      lastReason: 'max turns reached',
    }));
    await h.controller.updateGoal('s1', { objective: 'new objective' });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('new objective');
    expect(st?.status).toBe('budgetLimited');
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal changes active limits without firing an extra turn', async () => {
    await h.storage.set(seededGoal({ status: 'active', maxTurns: 5 }));
    await h.controller.updateGoal('s1', { maxTurns: 9, budgetTokens: null });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.maxTurns).toBe(9);
    expect(st?.budgetTokens).toBeNull();
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal transitions an active goal to budgetLimited (and stops it) when maxTurns is lowered below turnsUsed', async () => {
    await h.storage.set(seededGoal({ status: 'active', maxTurns: 10, turnsUsed: 5 }));
    const sendsBefore = h.session.sends.length;
    const res = await h.controller.updateGoal('s1', { maxTurns: 3 });
    await tick();
    expect(res?.status).toBe('budgetLimited');
    expect((await h.storage.get('s1'))?.status).toBe('budgetLimited');
    expect(h.session.sends.length).toBe(sendsBefore);
  });

  it('rechecks the latest counters before lowering an active maxTurns to budgetLimited', async () => {
    const local = makeController();
    await startGoal(local);
    const originalUpdate = local.storage.update.bind(local.storage);
    let markFinalizeWriteStarted!: () => void;
    const finalizeWriteStarted = new Promise<void>((resolve) => {
      markFinalizeWriteStarted = resolve;
    });
    let releaseFinalizeWrite!: () => void;
    const blockedFinalizeWrite = new Promise<void>((resolve) => {
      releaseFinalizeWrite = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      markFinalizeWriteStarted();
      await blockedFinalizeWrite;
      return originalUpdate(sessionId, patch);
    });

    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"one turn used"}\n```',
      tokens: 25,
    });
    await finalizeWriteStarted;

    const limitUpdate = local.controller.updateGoal('s1', { maxTurns: 1 });
    await tick();
    expect((await local.storage.get('s1'))?.turnsUsed).toBe(0);

    releaseFinalizeWrite();
    await expect(limitUpdate).resolves.toMatchObject({
      status: 'budgetLimited',
      maxTurns: 1,
      turnsUsed: 1,
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'budgetLimited',
      maxTurns: 1,
      turnsUsed: 1,
    });
  });

  it('rechecks budget limits when a turn finalizes after the edit read but before its write', async () => {
    const local = makeController();
    await startGoal(local);
    const originalUpdate = local.storage.update.bind(local.storage);
    let updateCalls = 0;
    let markLimitWriteStarted!: () => void;
    const limitWriteStarted = new Promise<void>((resolve) => {
      markLimitWriteStarted = resolve;
    });
    let releaseLimitWrite!: () => void;
    const blockedLimitWrite = new Promise<void>((resolve) => {
      releaseLimitWrite = resolve;
    });
    vi.spyOn(local.storage, 'update').mockImplementation(async (sessionId, patch) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        markLimitWriteStarted();
        await blockedLimitWrite;
      }
      return originalUpdate(sessionId, patch);
    });

    const limitUpdate = local.controller.updateGoal('s1', { maxTurns: 1 });
    await limitWriteStarted;
    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"continue","reason":"finished concurrently"}\n```',
      tokens: 25,
    });
    expect((await local.storage.get('s1'))?.turnsUsed).toBe(0);
    releaseLimitWrite();
    await expect(limitUpdate).resolves.toMatchObject({
      status: 'budgetLimited',
      maxTurns: 1,
      turnsUsed: 1,
    });
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'budgetLimited',
      maxTurns: 1,
      turnsUsed: 1,
    });
  });

  it('updateGoal transitions to budgetLimited when budgetTokens is lowered below tokensUsed', async () => {
    await h.storage.set(seededGoal({ status: 'active', budgetTokens: 5000, tokensUsed: 3000 }));
    const res = await h.controller.updateGoal('s1', { budgetTokens: 1000 });
    expect(res?.status).toBe('budgetLimited');
  });

  it('updateGoal keeps the goal active when the lowered limit still exceeds current usage', async () => {
    await h.storage.set(seededGoal({ status: 'active', maxTurns: 20, turnsUsed: 5 }));
    const res = await h.controller.updateGoal('s1', { maxTurns: 10 });
    expect(res?.status).toBe('active');
  });

  it('fireTurn preflight stops at budgetLimited instead of sending when the goal is already over a lowered budget', async () => {
    await h.storage.set(seededGoal({ status: 'active', maxTurns: 3, turnsUsed: 5 }));
    const sendsBefore = h.session.sends.length;
    await h.controller.setGoal({ sessionId: 's1', objective: '继续推进' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('budgetLimited');
    expect(h.session.sends.length).toBe(sendsBefore);
  });

  it('updateGoal updates objective and limits in the same patch without changing counters', async () => {
    await h.storage.set(seededGoal({ status: 'active', objective: 'old', turnsUsed: 4, tokensUsed: 700, startedAt: 333 }));
    await h.controller.updateGoal('s1', { objective: 'new combined objective', maxTurns: 12, budgetTokens: null });
    const st = await h.storage.get('s1');
    expect(st?.objective).toBe('new combined objective');
    expect(st?.maxTurns).toBe(12);
    expect(st?.budgetTokens).toBeNull();
    expect(st?.turnsUsed).toBe(4);
    expect(st?.tokensUsed).toBe(700);
    expect(st?.startedAt).toBe(333);
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal does not auto-resume usageLimited or blocked goals', async () => {
    await h.storage.set(seededGoal({ status: 'usageLimited', budgetTokens: 100, tokensUsed: 100, usageResetAt: 5000 }));
    await h.controller.updateGoal('s1', { budgetTokens: 200 });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
    expect(h.session.sends).toHaveLength(0);
    await h.storage.set(seededGoal({ status: 'blocked', maxTurns: 1, turnsUsed: 1 }));
    await h.controller.updateGoal('s1', { maxTurns: 3 });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('blocked');
    expect(h.session.sends).toHaveLength(0);
  });

  it('updateGoal rejects illegal values', async () => {
    await h.storage.set(seededGoal());
    await expect(h.controller.updateGoal('s1', { maxTurns: 0 })).rejects.toThrow('positive number');
    await expect(h.controller.updateGoal('s1', { budgetTokens: Number.NaN })).rejects.toThrow('positive number');
    await expect(h.controller.updateGoal('s1', { objective: '   ' })).rejects.toThrow('objective must not be empty');
    const internals = h.controller as unknown as { turns: Map<string, unknown> };
    expect(internals.turns.has('s1')).toBe(false);
  });

  it('updateGoal accepts null as no limit and can unblock budgetLimited', async () => {
    await h.storage.set(seededGoal({ status: 'budgetLimited', turnsUsed: 5, maxTurns: 5, tokensUsed: 1000, budgetTokens: 1000 }));
    await h.controller.updateGoal('s1', { maxTurns: null, budgetTokens: null });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.maxTurns).toBeNull();
    expect(st?.budgetTokens).toBeNull();
    expect(h.session.sends).toHaveLength(1);
  });

  it('a confirmed reset resumes an existing quota wait once before the natural reset time', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ sdkError: 'rate_limit', message: 'rate limit reached' });
    await tick();
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await h.controller.resumeRestoredQuota(async () => true);
    await tick();
    expect(h.session.sends).toHaveLength(2);
    await h.controller.resumeRestoredQuota(async () => true);
    expect(h.session.sends).toHaveLength(2);
  });

  it('a quota refresh does not shorten an overload wait', async () => {
    await startGoal(h);
    h.session.emitErrorTurn({ errorStatus: 529, message: 'overloaded_error' });
    await tick();
    await h.controller.resumeRestoredQuota(async () => true);
    expect(h.session.sends).toHaveLength(1);
  });

  it('reactive: a usage-limit turn error → usageLimited with resetAt, no continuation', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ sdkError: 'rate_limit', message: 'rate limit reached' });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(st?.usageResetAt).toBe(3_601_000);
    expect(h.session.sends).toHaveLength(1);
  });

  it('reactive: prefers the reset time carried by the error over the account snapshot', async () => {
    h.setAccountLimit(null);
    await startGoal(h);
    h.session.emitErrorTurn({ sdkError: 'rate_limit', message: "You've hit your session limit", usageResetAt: 7_201_000 });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(st?.usageResetAt).toBe(7_201_000);
    expect(h.session.sends).toHaveLength(1);
  });

  it('reads the account limit of the goal session so the subscription provider is respected', async () => {
    const getAccountLimit = vi.fn(async () => ({ limited: true, resetAtMs: 3_601_000 }));
    const local = makeController({ getAccountLimit });
    try {
      await startGoal(local);
      local.session.emitErrorTurn({ sdkError: 'rate_limit', message: 'rate limit reached' });
      await tick();
      expect(getAccountLimit).toHaveBeenCalledWith(
        expect.any(String),
        's1',
        expect.objectContaining({ sdkError: 'rate_limit' }),
      );
      expect((await local.storage.get('s1'))?.usageResetAt).toBe(3_601_000);
    } finally {
      await local.controller.dispose();
    }
  });

  it('reactive: ignores the snapshot reset time when the snapshot does not show the limit', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ errorStatus: 429, message: 'Too many requests' });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(st?.usageResetAt).toBeNull();
  });

  it('leaves the reset time written in the error text to the host (only trusted for subscriptions)', async () => {
    const getAccountLimit = vi.fn(async () => null);
    const local = makeController({ getAccountLimit });
    try {
      await startGoal(local);
      const error = { errorStatus: 429, message: 'Too many requests. Try again in ~2 min.' };
      local.session.emitErrorTurn(error);
      await tick();
      expect(getAccountLimit).toHaveBeenCalledWith(expect.any(String), 's1', expect.objectContaining(error));
      const st = await local.storage.get('s1');
      expect(st?.status).toBe('usageLimited');
      expect(st?.usageResetAt).toBeNull();
    } finally {
      await local.controller.dispose();
    }
  });

  it('shared task: a usage limit stays usageLimited without scheduling an auto resume', async () => {
    const local = makeController({ isSessionShared: () => true });
    try {
      local.setAccountLimit({ limited: true, resetAtMs: 1000 });
      await startGoal(local);
      local.session.emitErrorTurn({ sdkError: 'rate_limit', usageResetAt: 1000 });
      await tick();
      await tick();
      const st = await local.storage.get('s1');
      expect(st?.status).toBe('usageLimited');
      expect(st?.usageResetAt).toBeNull();
      expect(local.notices).toEqual([]);
      expect(local.session.sends).toHaveLength(1);
    } finally {
      await local.controller.dispose();
    }
  });

  it('shared task: a wait that becomes shared does not auto resume at the reset time', async () => {
    const isSessionShared = vi.fn(() => isSessionShared.mock.calls.length > 1);
    const local = makeController({ isSessionShared });
    try {
      local.setAccountLimit({ limited: true, resetAtMs: 1000 });
      await startGoal(local);
      local.session.emitErrorTurn({ sdkError: 'rate_limit' });
      await vi.waitFor(() => expect(isSessionShared).toHaveBeenCalledTimes(2));
      await tick();
      expect(local.notices).toEqual([]);
      expect(await local.storage.get('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: 1000 });
      expect(local.session.sends).toHaveLength(1);
    } finally {
      await local.controller.dispose();
    }
  });

  it('proactive: a would-be-continue turn flips to usageLimited when the account is limited', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, verdictJson: '```json\n{"goal_status":"continue","reason":"wip"}\n```' });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(h.session.sends).toHaveLength(1);
  });

  it.each([false, true])('auto-resumes at resetAt: posts a usage-resumed notice and continues (deferred hydration: %s)', async (deferHydration) => {
    let releaseEnsure!: () => void;
    const blockedEnsure = new Promise<void>((resolve) => { releaseEnsure = resolve; });
    let restoring = false;
    let ensurePending = false;
    const local = makeController({
      ensureSession: async () => {
        if (restoring && deferHydration) {
          ensurePending = true;
          await blockedEnsure;
        }
        return local.session;
      },
    });
    try {
      local.setAccountLimit({ limited: true, resetAtMs: 1000 });
      await startGoal(local);
      restoring = true;
      local.session.emitErrorTurn({ sdkError: 'rate_limit' });

      if (deferHydration) {
        await vi.waitFor(() => expect(ensurePending).toBe(true));
        await tick();
        expect(local.notices).toEqual([]);
        expect(await local.storage.get('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: 1000 });
        expect(local.session.sends).toHaveLength(1);
      }

      const resumed = vi.waitFor(async () => {
        expect(local.notices).toEqual([{ sessionId: 's1', kind: 'usage-resumed' }]);
        const st = await local.storage.get('s1');
        expect(st?.status).toBe('active');
        expect(st?.usageResetAt).toBeNull();
        expect(local.session.sends.length).toBeGreaterThanOrEqual(2);
      });
      releaseEnsure();
      await resumed;
      expect(local.userDispatched).toHaveBeenCalledExactlyOnceWith('s1', 1000);
    } finally {
      releaseEnsure();
      await local.controller.dispose();
    }
  });

  it('Stop cancels auto-resume while session hydration is pending without persisting a recovery notice', async () => {
    let ensureCalls = 0;
    let releaseEnsure!: (session: SessionLike | undefined) => void;
    const blockedEnsure = new Promise<SessionLike | undefined>((resolve) => {
      releaseEnsure = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => {
        ensureCalls += 1;
        return blockedEnsure;
      },
    });
    await local.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 1_000,
      lastReason: 'usage limit reached',
    }));

    const autoResume = (
      local.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await vi.waitFor(() => expect(ensureCalls).toBe(1));
    await local.controller.pauseGoal('s1');
    releaseEnsure(liveSession);
    await autoResume;

    expect(local.notices).toEqual([]);
    expect(await local.storage.get('s1')).toMatchObject({ status: 'paused' });
    expect(local.updates.at(-1)?.goal?.status).toBe('paused');
    expect(liveSession.sends).toHaveLength(0);
  });

  it('Stop prevents resume and dispatch when recovery notice persistence is pending', async () => {
    let noticeCalls = 0;
    let releaseNotice!: () => void;
    const blockedNotice = new Promise<void>((resolve) => {
      releaseNotice = resolve;
    });
    const liveSession = new FakeSession('s1');
    const local = makeController({
      getSession: () => liveSession,
      ensureSession: async () => liveSession,
      persistGoalNotice: async () => {
        noticeCalls += 1;
        await blockedNotice;
      },
    });
    await local.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 1_000,
      lastReason: 'usage limit reached',
    }));

    const autoResume = (
      local.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await vi.waitFor(() => expect(noticeCalls).toBe(1));
    await local.controller.pauseGoal('s1');
    releaseNotice();
    await autoResume;

    expect(await local.storage.get('s1')).toMatchObject({ status: 'paused' });
    expect(local.updates.at(-1)?.goal?.status).toBe('paused');
    expect(liveSession.sends).toHaveLength(0);
  });

  it('resumeGoal recovers a usageLimited goal (manual), preserving counts', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ sdkError: 'rate_limit' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
    const before = h.session.sends.length;
    await h.controller.resumeGoal('s1');
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('active');
    expect(st?.usageResetAt).toBeNull();
    expect(h.session.sends.length).toBe(before + 1);
  });

  it.each([
    'Check quota settings',
    'Your usage limit has been reached',
    'HTTP 529 overloaded_error',
    'Your subscription was cancelled. Check settings.',
  ])('blocks a goal without retrying when the plugin asks for action: %s', async (message) => {
    const session = new FakeSession('s1', 'acp');
    const tryModelGroupRecovery = vi.fn(async () => true);
    const local = makeController({ getSession: () => session, ensureSession: async () => session, tryModelGroupRecovery });
    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'Check the workspace' });
      session.emit({
        type: 'error', turnOrigin: { kind: 'goal' },
        data: {
          type: 'acp/prompt_end', isTerminal: true, reason: 'acp-action-required', message,
          actionRequired: { action: 'open-plugin-settings' },
        },
      });
      await tick();
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked', turnsUsed: 1, lastReason: `turn failed: ${message}`, usageResetAt: null,
      });
      await local.controller.resumeRestoredQuota(async () => true);
      expect(tryModelGroupRecovery).not.toHaveBeenCalled();
      expect(session.sends).toHaveLength(1);
      expect(session.sends[0]?.executionActor).toEqual({
        version: 1,
        kind: 'automation',
        surface: 'session-handoff',
      });
    } finally {
      await local.controller.dispose();
    }
  });

  it.each([
    'Policy denied due to quota rule',
    'Policy denied: rate limit policy triggered',
    'Policy denied: request timeout or overloaded_error',
    'Policy cancelled and stopped this guest turn',
  ])('blocks a goal without pausing or retrying on acp-policy-refusal: %s', async (message) => {
    const session = new FakeSession('s1', 'acp');
    const tryModelGroupRecovery = vi.fn(async () => true);
    const local = makeController({ getSession: () => session, ensureSession: async () => session, tryModelGroupRecovery });
    try {
      await local.controller.setGoal({ sessionId: 's1', objective: 'Check the workspace' });
      session.emit({
        type: 'error', turnOrigin: { kind: 'goal' },
        data: {
          type: 'acp/prompt_end', isTerminal: true, reason: 'acp-policy-refusal', message,
        },
      });
      await tick();
      expect(await local.storage.get('s1')).toMatchObject({
        status: 'blocked', turnsUsed: 1, lastReason: `turn failed: ${message}`, usageResetAt: null,
      });
      await local.controller.resumeRestoredQuota(async () => true);
      expect(tryModelGroupRecovery).not.toHaveBeenCalled();
      expect(session.sends).toHaveLength(1);
      expect(session.sends[0]?.executionActor).toEqual({
        version: 1,
        kind: 'automation',
        surface: 'session-handoff',
      });
    } finally {
      await local.controller.dispose();
    }
  });

  it('reactive: an upstream-capacity turn error → usageLimited with a short resume window', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await startGoal(h);
    h.session.emitErrorTurn({
      message: 'Selected model is at capacity. Please try a different model.',
    });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(st?.usageResetAt).toBe(1000 + 60_000);
    expect(st?.lastReason).toBe('model service at capacity');
    expect(h.session.sends).toHaveLength(1);
  });

  it('persists a stable reason for a tool-loop terminal error', async () => {
    await startGoal(h);
    h.session.emitErrorTurn({
      message: '上游模型疑似陷入死循环: missing_required_field',
      reason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('blocked');
    expect(st?.lastReason).toBe('tool_use_loop_detected');
    expect(st?.lastReason).not.toContain('missing_required_field');
  });

  it('prefers the overload window over the account snapshot for a 529 turn error', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ message: 'Authorization: [REDACTED]', errorStatus: 529 });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.status).toBe('usageLimited');
    expect(st?.usageResetAt).toBe(1000 + 60_000);
    expect(st?.usageResetAt).not.toBe(3_601_000);
  });

  it('stops auto-resuming after consecutive overload turns, even with no budget limits set', async () => {
    const noLimits = makeController({
      getDefaults: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
    });
    try {
      noLimits.setAccountLimit({ limited: false, resetAtMs: null });
      await noLimits.controller.setGoal({
        sessionId: 's1',
        objective: 'keep going',
        agentKind: 'claude-code',
      });
      const st0 = await noLimits.storage.get('s1');
      expect(st0?.maxTurns).toBeNull();
      expect(st0?.budgetTokens).toBeNull();
      expect(st0?.noProgressLimit).toBeNull();

      const overload = { message: 'Selected model is at capacity. Please try a different model.' };
      for (let i = 0; i < MAX_CONSECUTIVE_OVERLOAD_TURNS - 1; i += 1) {
        noLimits.session.emitErrorTurn(overload);
        await tick();
        expect((await noLimits.storage.get('s1'))?.status).toBe('usageLimited');
        await noLimits.controller.resumeGoal('s1', { auto: true });
        await tick();
      }
      noLimits.session.emitErrorTurn(overload);
      await tick();
      const st = await noLimits.storage.get('s1');
      expect(st?.status).toBe('blocked');
      expect(st?.usageResetAt).toBeNull();
    } finally {
      noLimits.controller.dispose();
    }
  });

  it('a manual resume clears the consecutive overload streak', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await startGoal(h);
    const overload = { message: 'Selected model is at capacity.' };

    for (let i = 0; i < MAX_CONSECUTIVE_OVERLOAD_TURNS; i += 1) {
      h.session.emitErrorTurn(overload);
      await tick();
      await h.controller.resumeGoal('s1', { auto: true });
      await tick();
    }
    h.session.emitErrorTurn(overload);
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('blocked');
    await h.controller.resumeGoal('s1');
    await tick();

    h.session.emitErrorTurn(overload);
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
  });

  it('announces capacity recovery, not a quota reset, after an overload backoff', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await startGoal(h);
    h.session.emitErrorTurn({ message: 'Selected model is at capacity.' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');

    await (
      h.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await tick();

    expect(h.notices).toEqual([{ sessionId: 's1', kind: 'capacity-resumed' }]);
    expect((await h.storage.get('s1'))?.status).toBe('active');
  });

  it('skips the resume notice when the goal budget is already exhausted', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await h.controller.setGoal({
      sessionId: 's1',
      objective: 'make tests pass',
      agentKind: 'claude-code',
      limits: { maxTurns: 1, budgetTokens: null, noProgressLimit: 3 },
    });
    h.session.emitErrorTurn({ message: 'Selected model is at capacity.' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(1);
    h.notices.length = 0;

    await (
      h.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await tick();

    expect(h.notices).toEqual([]);
    expect((await h.storage.get('s1'))?.status).toBe('budgetLimited');
  });

  it('keeps the goal usageLimited when the session cannot be hydrated at resume time', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await startGoal(h);
    h.session.emitErrorTurn({ message: 'Selected model is at capacity.' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
    const resetAtBefore = (await h.storage.get('s1'))?.usageResetAt ?? null;
    expect(resetAtBefore).not.toBeNull();
    h.notices.length = 0;

    h.setHydratable(false);
    await (
      h.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await tick();

    expect(h.notices).toEqual([]);
    const after = await h.storage.get('s1');
    expect(after?.status).toBe('usageLimited');
    expect(after?.usageResetAt).toBe(resetAtBefore);

    h.setHydratable(true);
    await (
      h.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await tick();
    expect(h.notices).toEqual([{ sessionId: 's1', kind: 'capacity-resumed' }]);
    expect((await h.storage.get('s1'))?.status).toBe('active');
  });

  it('finalizes an exhausted budget even when the session cannot be hydrated', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await h.controller.setGoal({
      sessionId: 's1',
      objective: 'make tests pass',
      agentKind: 'claude-code',
      limits: { maxTurns: 1, budgetTokens: null, noProgressLimit: 3 },
    });
    h.session.emitErrorTurn({ message: 'Selected model is at capacity.' });
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
    expect((await h.storage.get('s1'))?.turnsUsed).toBe(1);
    h.notices.length = 0;

    h.setHydratable(false);
    await (
      h.controller as unknown as { autoResumeFromUsageLimit(id: string): Promise<void> }
    ).autoResumeFromUsageLimit('s1');
    await tick();

    expect(h.notices).toEqual([]);
    expect((await h.storage.get('s1'))?.status).toBe('budgetLimited');
  });

  it('setGoal gives a replacement objective its own overload budget', async () => {
    h.setAccountLimit({ limited: false, resetAtMs: null });
    await startGoal(h);
    const overload = { message: 'Selected model is at capacity.' };

    for (let i = 0; i < MAX_CONSECUTIVE_OVERLOAD_TURNS; i += 1) {
      h.session.emitErrorTurn(overload);
      await tick();
      await h.controller.resumeGoal('s1', { auto: true });
      await tick();
    }
    h.session.emitErrorTurn(overload);
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('blocked');

    await h.controller.setGoal({ sessionId: 's1', objective: 'a fresh goal', agentKind: 'claude-code' });
    await tick();
    h.session.emitErrorTurn(overload);
    await tick();
    expect((await h.storage.get('s1'))?.status).toBe('usageLimited');
  });

  it('still treats a real account rate limit as a usage limit', async () => {
    h.setAccountLimit({ limited: true, resetAtMs: 3_601_000 });
    await startGoal(h);
    h.session.emitErrorTurn({ sdkError: 'rate_limit', message: 'rate limit reached' });
    await tick();
    const st = await h.storage.get('s1');
    expect(st?.usageResetAt).toBe(3_601_000);
    expect(st?.lastReason).toBe('usage limit reached');
  });

});

describe('GoalController moved goals', () => {
  it('keeps a moved goal with its progress, paused until the task continues, and never replaces one', async () => {
    const local = makeController();
    const moved = seededGoal({
      objective: 'ship the release',
      status: 'active',
      turnsUsed: 4,
      tokensUsed: 900,
      maxTurns: 20,
      usageResetAt: 5,
    });
    expect(await local.controller.importMovedGoal(moved)).toBe(true);
    expect(await local.storage.get('s1')).toMatchObject({
      objective: 'ship the release',
      status: 'paused',
      turnsUsed: 4,
      tokensUsed: 900,
      maxTurns: 20,
      usageResetAt: null,
      startedAt: 100,
    });
    expect(local.updates.at(-1)?.goal).toMatchObject({ status: 'paused', turnsUsed: 4 });
    expect(local.userMessages).toEqual([]);
    expect(local.session.sends).toEqual([]);
    expect(await local.controller.importMovedGoal({ ...moved, objective: 'other' })).toBe(false);
    expect((await local.storage.get('s1'))?.objective).toBe('ship the release');
  });

  it('never writes a moved goal after disposal, and disposal drains an import already writing', async () => {
    const moved = seededGoal({ objective: 'ship the release', status: 'active' });

    const switched = makeController();
    let releaseGet!: (state: GoalState | null) => void;
    const blockedGet = new Promise<GoalState | null>((resolve) => {
      releaseGet = resolve;
    });
    vi.spyOn(switched.storage, 'get').mockReturnValueOnce(blockedGet);
    const upsertSpy = vi.spyOn(switched.storage, 'upsert');
    const lateImport = switched.controller.importMovedGoal(moved);
    const switchedDisposal = switched.controller.dispose();
    releaseGet(null);
    await expect(lateImport).rejects.toThrow('GoalController has been disposed');
    await switchedDisposal;
    expect(upsertSpy).not.toHaveBeenCalled();

    const writing = makeController();
    const originalUpsert = writing.storage.upsert.bind(writing.storage);
    const releases: Array<() => void> = [];
    vi.spyOn(writing.storage, 'upsert').mockImplementation(async (state) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return originalUpsert(state);
    });
    const first = writing.controller.importMovedGoal(moved);
    const second = writing.controller.importMovedGoal({ ...moved, objective: 'ship the hotfix' });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0]();
    await expect(first).resolves.toBe(true);
    let drained = false;
    const writingDisposal = writing.controller.dispose().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).toBe(false);
    releases[1]();
    await writingDisposal;
    await expect(second).resolves.toBe(true);
    expect(await writing.storage.get('s1')).toMatchObject({ status: 'paused', objective: 'ship the hotfix' });
  });
});

describe('GoalController disposal', () => {
  it('setGoal rejects after dispose', async () => {
    const h = makeController();
    h.controller.dispose();
    await expect(
      h.controller.setGoal({ sessionId: 's1', objective: 'x', agentKind: 'claude-code' }),
    ).rejects.toThrow('GoalController has been disposed');
  });

  it('resumeGoal is no-op after dispose (auto)', async () => {
    const h = makeController();
    await startGoal(h);
    h.controller.dispose();
    await expect(h.controller.resumeGoal('s1', { auto: true })).resolves.toBeUndefined();
  });

  it('clearGoal is no-op after dispose', async () => {
    const h = makeController();
    await startGoal(h);
    h.controller.dispose();
    await expect(h.controller.clearGoal('s1')).resolves.toBeUndefined();
  });

  it('all public lifecycle entry points stay inert after dispose', async () => {
    const h = makeController();
    await h.storage.set(seededGoal({ status: 'paused' }));
    h.controller.dispose();

    await expect(h.controller.updateGoal('s1', { objective: 'later' })).resolves.toBeNull();
    await expect(h.controller.pauseGoal('s1')).resolves.toBeUndefined();
    await expect(h.controller.resumeGoal('s1')).resolves.toBeUndefined();
    await expect(h.controller.maybeContinueActiveGoal('s1')).resolves.toBeUndefined();
    await expect(h.controller.resumeOnOpen('s1')).resolves.toBeUndefined();
    await expect(h.controller.resumeActiveGoals()).resolves.toBeUndefined();
    await expect(h.controller.getStatus('s1')).resolves.toBeNull();
    await expect(
      h.controller.applyClarificationAnswer(
        's1',
        { objective: 'later' },
        [{ options: [{ label: 'task' }] }],
      ),
    ).resolves.toBeUndefined();

    expect(await h.storage.get('s1')).toMatchObject({
      status: 'paused',
      objective: 'old objective',
    });
    expect(h.session.sends).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('dispose clears turns and listeners', async () => {
    const h = makeController();
    await startGoal(h);
    h.session.emitGoalTurn({ toolUse: true, tokens: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const updatesBefore = h.updates.length;
    h.controller.dispose();
    h.session.emitGoalTurn({ toolUse: true, tokens: 200 });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.updates.length).toBe(updatesBefore);
  });

  it('dispose is idempotent', () => {
    const h = makeController();
    h.controller.dispose();
    h.controller.dispose();
  });

  it('drains a create marker before disposal completes', async () => {
    const h = makeController();
    const originalUpsert = h.storage.upsert.bind(h.storage);
    let markUpsertStarted!: () => void;
    const upsertStarted = new Promise<void>((resolve) => {
      markUpsertStarted = resolve;
    });
    let releaseUpsert!: () => void;
    const blockedUpsert = new Promise<void>((resolve) => {
      releaseUpsert = resolve;
    });
    vi.spyOn(h.storage, 'upsert').mockImplementationOnce(async (state) => {
      markUpsertStarted();
      await blockedUpsert;
      return originalUpsert(state);
    });

    const create = h.controller.setGoal({ sessionId: 's1', objective: 'outgoing objective' });
    await upsertStarted;
    const disposing = h.controller.dispose();
    releaseUpsert();
    await disposing;

    await expect(create).resolves.toBeNull();
    expect(await h.storage.get('s1')).toMatchObject({ status: 'active', objective: 'outgoing objective' });
    expect(h.userMessages).toHaveLength(1);
    expect(h.session.sends).toHaveLength(0);
  });

  it('drains an edit marker before disposal completes', async () => {
    const h = makeController();
    await h.storage.set(seededGoal({ status: 'paused', objective: 'old objective' }));
    const originalUpdate = h.storage.update.bind(h.storage);
    let markUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const blockedUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(h.storage, 'update').mockImplementationOnce(async (sessionId, patch) => {
      markUpdateStarted();
      await blockedUpdate;
      return originalUpdate(sessionId, patch);
    });

    const edit = h.controller.setGoal({ sessionId: 's1', objective: 'outgoing edit' });
    await updateStarted;
    const disposing = h.controller.dispose();
    releaseUpdate();
    await disposing;

    await expect(edit).resolves.toBeNull();
    expect(await h.storage.get('s1')).toMatchObject({ status: 'active', objective: 'outgoing edit' });
    expect(h.userMessages).toHaveLength(1);
    expect(h.session.sends).toHaveLength(0);
  });
});

it('settles a reservation acquired after a dispatch-window edit', async () => {
  const dispatchEntered = Promise.withResolvers<void>();
  const releaseDispatch = Promise.withResolvers<void>();
  let reservation: { session: FakeSession; generation: number; settled: Promise<void> } | undefined;
  let observe: ((event: AgentEvent) => void) | undefined;
  const local = makeController({
    beforeDispatchUserTurn: async () => {
      dispatchEntered.resolve();
      await releaseDispatch.promise;
    },
    withGoalTurn: (_id, signal, dispatch) => dispatch(
      local.session, signal, () => {}, () => {},
      (generation, listener) => {
        reservation = { session: local.session, generation, settled: Promise.resolve() };
        observe = listener;
        return reservation;
      },
    ),
  });
  const send = vi.spyOn(local.session, 'send').mockImplementation(async (message, rawOpts) => {
    const opts = rawOpts as {
      origin?: { kind?: string };
      onDispatching?: () => void;
      onTurnReserved?: (generation: number) => void;
    } | undefined;
    local.session.sends.push({
      content: typeof message === 'string' ? message : message.content,
      originKind: opts?.origin?.kind,
    });
    opts?.onDispatching?.();
    opts?.onTurnReserved?.(1);
    return { accepted: true };
  });
  try {
    await local.storage.set(seededGoal({ turnsUsed: 1 }));
    const starting = local.controller.setGoal({ sessionId: 's1', objective: 'old objective' });
    await dispatchEntered.promise;
    await local.controller.updateGoal('s1', { objective: 'new objective' });
    releaseDispatch.resolve();
    await starting;
    expect(reservation).toBeDefined();
    observe?.({
      type: 'done',
      data: { usage: { promptTokens: 1, completionTokens: 1 } },
      turnOrigin: { kind: 'goal', goalSessionId: 's1' },
      sessionTurnGeneration: 1,
      sessionInstanceId: undefined,
      turnScope: 'turn',
    } as AgentEvent);
    await tick();
    await tick();
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active', turnsUsed: 2, objective: 'new objective',
    });
    expect(local.session.sends).toHaveLength(2);
    expect(local.session.sends[1]?.content).toContain('new objective');
  } finally {
    releaseDispatch.resolve();
    send.mockRestore();
    await local.controller.dispose();
  }
});

it('rejects both concurrent busy /goal requests that share a usageLimited entry boundary', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const local = makeController({ now: () => Date.now() });
  try {
    await local.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 2_000,
      lastReason: 'usage limit reached',
    }));
    await local.controller.resumeActiveGoals();
    local.session.running = true;
    local.session.generation = 1;
    const read = local.storage.get.bind(local.storage);
    let started = 0;
    const gate = Promise.withResolvers<void>();
    vi.spyOn(local.storage, 'get').mockImplementation(async (sessionId) => {
      started += 1;
      await gate.promise;
      return read(sessionId);
    });
    const first = local.controller.setGoal({ sessionId: 's1', objective: 'first objective' });
    const second = local.controller.setGoal({ sessionId: 's1', objective: 'second objective' });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(2);
    gate.resolve();
    const results = await Promise.allSettled([first, second]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    for (const result of results) {
      expect(result.status === 'rejected' ? String(result.reason) : '').toContain('still running');
    }
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'usageLimited',
      objective: 'old objective',
    });
    local.session.running = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await local.storage.get('s1')).toMatchObject({ status: 'active', objective: 'old objective' });
    expect(local.session.sends).toHaveLength(1);
  } finally {
    await local.controller.dispose();
    vi.useRealTimers();
  }
});

it('keeps a busy manual Resume queued when /goal rejects the deferred boundary it shares', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  let sessionInTurn = true;
  const ensureGate = Promise.withResolvers<void>();
  let ensureStarted = false;
  const local = makeController({
    isSessionInTurn: () => sessionInTurn,
    ensureSession: async () => {
      if (!ensureStarted) {
        ensureStarted = true;
        await ensureGate.promise;
      }
      return local.session;
    },
    now: () => Date.now(),
  });
  try {
    await local.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 500_000,
      lastReason: 'usage limit reached',
    }));
    await local.controller.resumeActiveGoals();
    await local.controller.resumeGoal('s1');
    expect((await local.storage.get('s1'))?.status).toBe('usageLimited');

    const goal = local.controller.setGoal({ sessionId: 's1', objective: 'new objective' });
    const goalRejected = expect(goal).rejects.toThrow('still running');
    await vi.advanceTimersByTimeAsync(0);
    expect(ensureStarted).toBe(true);

    const read = local.storage.get.bind(local.storage);
    const resumeGetGate = Promise.withResolvers<void>();
    const resumeGetStarted = Promise.withResolvers<void>();
    vi.spyOn(local.storage, 'get').mockImplementationOnce(async (sessionId) => {
      resumeGetStarted.resolve();
      await resumeGetGate.promise;
      return read(sessionId);
    });
    const resumed = local.controller.resumeGoal('s1');
    await resumeGetStarted.promise;

    ensureGate.resolve();
    await goalRejected;
    resumeGetGate.resolve();
    await resumed;
    expect((await local.storage.get('s1'))?.status).toBe('usageLimited');

    sessionInTurn = false;
    await local.controller.maybeContinueActiveGoal('s1');
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect((await local.storage.get('s1'))?.status).toBe('active');
    expect(local.session.sends).toHaveLength(1);
  } finally {
    ensureGate.resolve();
    await local.controller.dispose();
    vi.useRealTimers();
  }
});

it.each([
  { maxTurns: null, status: 'active', lastReason: null },
  { maxTurns: 1, status: 'budgetLimited', lastReason: 'max turns reached (1/1)' },
])('settles an old refinement against the edited goal and budget ($status)', async ({ maxTurns, status, lastReason }) => {
  const entered = Promise.withResolvers<void>();
  const accountLimit = Promise.withResolvers<AccountLimitInfo | null>();
  const getAccountLimit = vi.fn(async (): Promise<AccountLimitInfo | null> => null);
  const local = makeController({ getAccountLimit });
  await startGoal(local, 'old objective');
  getAccountLimit.mockImplementationOnce(() => {
    entered.resolve();
    return accountLimit.promise;
  });
  local.session.emitGoalTurn({
    toolUse: true, tokens: 17,
    verdictJson: '```json\n{"goal_status":"continue","reason":"old reason","refined_objective":"old refinement"}\n```',
  });
  await entered.promise;
  const edit = local.controller.updateGoal('s1', { objective: 'new objective', maxTurns });
  void edit.catch(() => {});
  try {
    await vi.waitFor(async () => expect((await local.storage.get('s1'))?.objective).toBe('new objective'));
    accountLimit.resolve(null);
    await vi.waitFor(async () => expect(await local.storage.get('s1')).toMatchObject({
      objective: 'new objective', turnsUsed: 1, tokensUsed: 17, status, lastReason,
    }));
    await expect(edit).resolves.toMatchObject({ objective: 'new objective' });
    expect(local.userMessages.filter(message => message.updated).map(message => message.content)).toEqual(['new objective']);
  } finally {
    accountLimit.resolve(null);
    await edit.catch(() => {});
    await local.controller.dispose();
  }
});

it.each(['complete', 'blocked', 'waiting'] as const)(
  'settles a %s verdict against an edit committed during the first state read',
  async goalStatus => {
    const local = makeController();
    await startGoal(local, 'old objective');
    const snapshot = await local.storage.get('s1');
    const readStarted = Promise.withResolvers<void>();
    const firstRead = Promise.withResolvers<GoalState | null>();
    vi.spyOn(local.storage, 'get').mockImplementationOnce(() => {
      readStarted.resolve();
      return firstRead.promise;
    });
    local.session.emitGoalTurn({
      toolUse: true, tokens: 17,
      verdictJson: `\`\`\`json\n{"goal_status":"${goalStatus}","reason":"old reason"}\n\`\`\``,
    });
    await readStarted.promise;
    const edit = local.controller.updateGoal('s1', { objective: 'new objective' });
    void edit.catch(() => {});
    try {
      await vi.waitFor(async () => expect((await local.storage.get('s1'))?.objective).toBe('new objective'));
      firstRead.resolve(snapshot);
      await expect(edit).resolves.toMatchObject({
        objective: 'new objective', status: 'active', turnsUsed: 1, tokensUsed: 17, lastReason: null,
      });
      expect(local.completions).toEqual([]);
    } finally {
      firstRead.resolve(snapshot);
      await edit.catch(() => {});
      await local.controller.dispose();
    }
  },
);

it('does not commit a panel edit read while the goal is completing', async () => {
  const completing = Promise.withResolvers<void>();
  const finishCompletion = Promise.withResolvers<void>();
  const local = makeController({
    persistGoalCompletion: () => {
      completing.resolve();
      return finishCompletion.promise;
    },
  });
  await startGoal(local, 'old objective');
  const snapshot = await local.storage.get('s1');
  const readStarted = Promise.withResolvers<void>();
  const editRead = Promise.withResolvers<GoalState | null>();
  vi.spyOn(local.storage, 'get').mockImplementationOnce(() => {
    readStarted.resolve();
    return editRead.promise;
  });
  const edit = local.controller.updateGoal('s1', { objective: 'new objective' });
  void edit.catch(() => {});
  await readStarted.promise;
  local.session.emitGoalTurn({
    toolUse: true, tokens: 17,
    verdictJson: '```json\n{"goal_status":"complete","reason":"done"}\n```',
  });
  try {
    await completing.promise;
    editRead.resolve(snapshot);
    await tick();
    finishCompletion.resolve();
    await expect(edit).resolves.toBeNull();
    expect(local.userMessages.filter(message => message.updated)).toHaveLength(0);
  } finally {
    editRead.resolve(snapshot);
    finishCompletion.resolve();
    await edit.catch(() => {});
    await local.controller.dispose();
  }
});

it('keeps a clarification already writing when an old refinement settles', async () => {
  const local = makeController();
  await startGoal(local, 'old objective');
  const writeStarted = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  const update = local.storage.update.bind(local.storage);
  vi.spyOn(local.storage, 'update').mockImplementationOnce(async (id, patch) => {
    writeStarted.resolve();
    await finishWrite.promise;
    return update(id, patch);
  });
  const answer = local.controller.applyClarificationAnswer('s1', { q: 'clarified objective' }, [
    { options: [{ label: 'old objective' }, { label: 'clarified objective' }] },
  ]);
  try {
    await writeStarted.promise;
    local.session.emitGoalTurn({
      toolUse: true, tokens: 17,
      verdictJson: '```json\n{"goal_status":"continue","reason":"continue","refined_objective":"old refinement"}\n```',
    });
    await vi.waitFor(async () => expect(await local.storage.get('s1')).toMatchObject({
      objective: 'old objective', turnsUsed: 1, tokensUsed: 17,
    }));
    finishWrite.resolve();
    await answer;
    expect(await local.storage.get('s1')).toMatchObject({
      objective: 'clarified objective', turnsUsed: 1, tokensUsed: 17,
    });
    expect(local.userMessages.filter(message => message.updated).map(message => message.content))
      .toEqual(['clarified objective']);
  } finally {
    finishWrite.resolve();
    await answer;
    await local.controller.dispose();
  }
});

it('drops the stale verdict after a panel edit on a goal that auto-resumed from a rejected busy /goal', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const local = makeController({ now: () => Date.now() });
  try {
    await local.storage.set(seededGoal({
      status: 'usageLimited',
      usageResetAt: 2_000,
      lastReason: 'usage limit reached',
    }));
    await local.controller.resumeActiveGoals();
    local.session.running = true;
    local.session.generation = 1;
    await expect(local.controller.setGoal({ sessionId: 's1', objective: 'rejected objective' }))
      .rejects.toThrow('still running');
    local.session.running = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(local.session.sends).toHaveLength(1);
    expect(local.session.sends[0]?.content).toContain('old objective');

    await local.controller.updateGoal('s1', { objective: 'replacement objective' });
    local.session.emitGoalTurn({
      toolUse: true,
      verdictJson: '```json\n{"goal_status":"complete","reason":"stale"}\n```',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(local.completions).toHaveLength(0);
    expect(await local.storage.get('s1')).toMatchObject({
      status: 'active',
      objective: 'replacement objective',
      lastReason: null,
    });
    expect(local.session.sends).toHaveLength(2);
    expect(local.session.sends[1]?.content).toContain('replacement objective');
  } finally {
    await local.controller.dispose();
    vi.useRealTimers();
  }
});

describe('Goal settlement with a late objective edit boundary', () => {
  async function startPendingSettlement() {
    const entered = Promise.withResolvers<void>();
    const limit = Promise.withResolvers<AccountLimitInfo | null>();
    const getAccountLimit = vi.fn(async (): Promise<AccountLimitInfo | null> => null);
    const local = makeController({ getAccountLimit });
    await startGoal(local, 'old objective');
    const writes = vi.spyOn(local.storage, 'update');
    getAccountLimit.mockImplementationOnce(() => {
      entered.resolve();
      return limit.promise;
    });
    local.session.emitGoalTurn({
      toolUse: true,
      tokens: 17,
      verdictJson: '```json\n{"goal_status":"continue","reason":"still working"}\n```',
    });
    await entered.promise;
    return { local, limit, writes };
  }

  it.each([
    { scenario: 'an intervening ordinary terminal during a saved edit', editObjective: true, ordinaryTerminal: true },
    { scenario: 'only the Goal terminal during a saved edit', editObjective: true, ordinaryTerminal: false },
    { scenario: 'an intervening ordinary terminal without an edit', editObjective: false, ordinaryTerminal: true },
  ])('settles and continues after $scenario', async ({ editObjective, ordinaryTerminal }) => {
    const { local, limit, writes } = await startPendingSettlement();
    const objective = editObjective ? 'new objective' : 'old objective';
    const edit = editObjective ? local.controller.updateGoal('s1', { objective }) : undefined;
    void edit?.catch(() => {});
    try {
      await vi.waitFor(async () => expect(await local.storage.get('s1')).toMatchObject({
        objective, turnsUsed: 0, tokensUsed: 0,
      }));
      if (ordinaryTerminal) {
        local.session.emitGoalTurn({ origin: 'user', tokens: 83 });
        await tick();
        expect(await local.storage.get('s1')).toMatchObject({ objective, turnsUsed: 0, tokensUsed: 0 });
      }

      limit.resolve(null);
      await vi.waitFor(async () => expect({
        state: await local.storage.get('s1'), sent: local.session.sends.length,
      }).toMatchObject({
        state: { objective, status: 'active', turnsUsed: 1, tokensUsed: 17 },
        sent: 2,
      }));
      expect(local.session.sends[1]?.content).toContain(objective);
      if (edit) await expect(edit).resolves.toMatchObject({ objective });
      expect(writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined)).toEqual([
        ['s1', expect.objectContaining({ turnsUsed: 1, tokensUsed: 17 })],
      ]);
    } finally {
      limit.resolve(null);
      await edit?.catch(() => {});
      await local.controller.dispose();
    }
  });

  it.each(['pause', 'clear'] as const)('does not settle a late Goal terminal after %s following an edit', async (action) => {
    const { local, limit, writes } = await startPendingSettlement();
    const edit = local.controller.updateGoal('s1', { objective: 'new objective' });
    void edit.catch(() => {});
    try {
      await vi.waitFor(async () => expect(await local.storage.get('s1')).toMatchObject({ objective: 'new objective' }));
      local.session.emitGoalTurn({ origin: 'user', tokens: 83 });
      if (action === 'pause') await local.controller.pauseGoal('s1');
      else await local.controller.clearGoal('s1');

      limit.resolve(null);
      await edit.catch(() => {});
      await tick();
      if (action === 'pause') {
        expect(await local.storage.get('s1')).toMatchObject({
          objective: 'new objective', status: 'paused', turnsUsed: 0, tokensUsed: 0,
        });
      } else {
        expect(await local.storage.get('s1')).toBeNull();
      }
      expect(writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined)).toHaveLength(0);
      expect(local.session.sends).toHaveLength(1);
    } finally {
      limit.resolve(null);
      await edit.catch(() => {});
      await local.controller.dispose();
    }
  });

  it('keeps the first terminal usage while the objective marker is being saved', async () => {
    const entered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    const local = makeController({
      persistUserMessage: async (_sessionId, _content, options) => {
        if (options?.goalObjective?.updated) {
          entered.resolve();
          await releaseMarker.promise;
        }
      },
    });
    await startGoal(local, 'old objective');
    const writes = vi.spyOn(local.storage, 'update');
    const edit = local.controller.updateGoal('s1', { objective: 'new objective' });
    void edit.catch(() => {});
    try {
      await entered.promise;
      local.session.emitGoalTurn({ toolUse: true, tokens: 17 });
      await tick();
      local.session.emitGoalTurn({ origin: 'user', tokens: 83 });
      await tick();
      expect(await local.storage.get('s1')).toMatchObject({ turnsUsed: 0, tokensUsed: 0 });

      releaseMarker.resolve();
      await expect(edit).resolves.toMatchObject({
        objective: 'new objective', status: 'active', turnsUsed: 1, tokensUsed: 17,
      });
      await vi.waitFor(() => expect(local.session.sends).toHaveLength(2));
      expect(local.session.sends[1]?.content).toContain('new objective');
      expect(writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined)).toEqual([
        ['s1', expect.objectContaining({ turnsUsed: 1, tokensUsed: 17 })],
      ]);
    } finally {
      releaseMarker.resolve();
      await edit.catch(() => {});
      await local.controller.dispose();
    }
  });

  it.each([false, true])('keeps the second edit while waiting for account limits (limited: %s)', async (limited) => {
    const { local, limit, writes } = await startPendingSettlement();
    const edits: Promise<unknown>[] = [];
    try {
      for (const objective of ['first edit', 'second edit']) {
        const edit = local.controller.updateGoal('s1', { objective });
        edits.push(edit);
        void edit.catch(() => {});
        await vi.waitFor(async () => expect(await local.storage.get('s1')).toMatchObject({
          objective, turnsUsed: 0, tokensUsed: 0,
        }));
        local.session.emitGoalTurn({ origin: 'user', tokens: 83 });
        await tick();
      }

      limit.resolve(limited ? { limited: true, resetAtMs: Date.now() + 500_000 } : null);
      await Promise.allSettled(edits);
      await vi.waitFor(async () => expect({
        state: await local.storage.get('s1'), sent: local.session.sends.length,
      }).toMatchObject({
        state: {
          objective: 'second edit', status: limited ? 'usageLimited' : 'active', turnsUsed: 1, tokensUsed: 17,
        },
        sent: limited ? 1 : 2,
      }));
      expect(writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined)).toEqual([
        ['s1', expect.objectContaining({ turnsUsed: 1, tokensUsed: 17 })],
      ]);
      await expect(edits.at(-1)).resolves.toMatchObject({ objective: 'second edit' });
      if (!limited) expect(local.session.sends[1]?.content).toContain('second edit');
    } finally {
      limit.resolve(null);
      await Promise.allSettled(edits);
      await local.controller.dispose();
    }
  });
});

describe('goal usage that arrives at the end of a turn', () => {
  const goal = { turnOrigin: { kind: 'goal' }, sessionTurnGeneration: 1 } as const;
  const piUsage = (tokens: number) => ({
    inputTokens: tokens - 5, outputTokens: 5, cacheReadTokens: 100, cacheCreationTokens: 0,
  });
  const piDone = (tokens: number, status = 'completed') => ({
    ...goal, type: 'done', source: 'pi',
    data: { type: 'pi/agent_settled', status, result: '', usage: piUsage(tokens) },
  }) as AgentEvent;
  const piError = (tokens: number) => ({
    ...goal, type: 'error', source: 'pi',
    data: { isTerminal: true, message: 'request failed', usage: piUsage(tokens) },
  }) as AgentEvent;
  const idle = (source: 'pi' | 'codex', tokens: number, generation = 1) => ({
    type: 'status', source, sessionTurnGeneration: generation,
    data: { status: 'Done', isRunning: false, tokenUsage: tokens },
  }) as AgentEvent;
  const codexDone = (usage?: { promptTokens: number; completionTokens: number }) => ({
    ...goal, type: 'done', source: 'codex',
    data: { type: 'codex/event/task_complete', ...(usage ? { usage } : {}) },
  }) as AgentEvent;
  const codexError = {
    ...goal, type: 'error', source: 'codex',
    data: { isTerminal: true, message: 'request failed' },
  } as AgentEvent;

  it('stops at the token budget when Pi reports usage after the done event', async () => {
    const h = makeController();
    await startGoal(h);
    await h.controller.updateGoal('s1', { budgetTokens: 17 });
    h.session.emit(piDone(17));
    h.session.emit(idle('pi', 17));
    await vi.waitFor(async () => expect(await h.storage.get('s1')).toMatchObject({
      status: 'budgetLimited', turnsUsed: 1, tokensUsed: 17,
    }));
    await tick();
    expect(h.session.sends).toHaveLength(1);
    await h.controller.dispose();
  });

  it.each([
    { name: 'a Pi done that has no status after it', events: [piDone(17, 'cancelled')] },
    { name: 'a Pi error that has no status after it', events: [piError(17)] },
    { name: 'a Pi retry that ends in error, status and done', events: [piError(17), idle('pi', 17), piDone(17, 'failed')] },
    { name: 'a cancelled Codex turn whose status follows done', events: [codexDone(), idle('codex', 17)] },
    { name: 'a failed Codex turn whose done follows the error', events: [codexError, codexDone({ promptTokens: 12, completionTokens: 5 })] },
    {
      name: 'a failed Codex turn with a status before its done',
      events: [codexError, idle('codex', 900), codexDone({ promptTokens: 12, completionTokens: 5 })],
    },
    {
      name: 'a Codex turn that reports done twice',
      events: [codexDone({ promptTokens: 12, completionTokens: 5 }), codexDone({ promptTokens: 90, completionTokens: 9 })],
    },
  ])('counts the usage of $name once', async ({ events }) => {
    const h = makeController();
    await startGoal(h);
    const writes = vi.spyOn(h.storage, 'update');
    for (const event of events) h.session.emit(event);
    await vi.waitFor(async () => expect(await h.storage.get('s1')).toMatchObject({ turnsUsed: 1, tokensUsed: 17 }));
    await tick();
    expect(writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined)).toEqual([
      ['s1', expect.objectContaining({ turnsUsed: 1, tokensUsed: 17 })],
    ]);
    await h.controller.dispose();
  });

  it('does not take usage from a later turn for a turn that ended without any', async () => {
    const h = makeController();
    await startGoal(h);
    h.session.emit(codexDone());
    h.session.emit(idle('codex', 83, 2));
    await vi.waitFor(async () => expect(await h.storage.get('s1')).toMatchObject({ turnsUsed: 1, tokensUsed: 0 }));
    await h.controller.dispose();
  });

  it('counts only the old turn usage after the objective was replaced', async () => {
    const entered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    const h = makeController({
      persistUserMessage: async (_sessionId, _content, options) => {
        if (options?.goalObjective?.updated) {
          entered.resolve();
          await releaseMarker.promise;
        }
      },
    });
    await startGoal(h, 'old objective');
    const edit = h.controller.updateGoal('s1', { objective: 'new objective' });
    void edit.catch(() => {});
    try {
      await entered.promise;
      h.session.emit(piDone(17));
      h.session.emit(idle('pi', 17));
      h.session.emit({
        ...goal, type: 'text', source: 'pi',
        data: { text: '```json\n{"goal_status":"complete","reason":"late"}\n```', isFinal: true },
      } as AgentEvent);
      h.session.emit(idle('pi', 83, 2));
      h.session.emit({ ...piDone(83), turnOrigin: { kind: 'user' }, sessionTurnGeneration: 2 } as AgentEvent);
      releaseMarker.resolve();
      await expect(edit).resolves.toMatchObject({
        objective: 'new objective', status: 'active', turnsUsed: 1, tokensUsed: 17,
      });
      expect(h.completions).toEqual([]);
    } finally {
      releaseMarker.resolve();
      await edit.catch(() => {});
      await h.controller.dispose();
    }
  });
});

describe('goal usage of a Host silent-stop segment', () => {
  type Phase = 'segment' | 'settled-segment';
  const turn = (generation: number) => ({ sessionTurnGeneration: generation, turnScope: 'turn' as const });
  const piDone = (tokens: number | null, generation = 1) => ({
    ...turn(generation), type: 'done', source: 'pi', turnOrigin: { kind: 'goal' },
    data: { type: 'pi/agent_settled', status: 'completed', result: '', silentStop: true,
      ...(tokens === null ? {} : { usage: { inputTokens: tokens - 5, outputTokens: 5 } }) },
  }) as AgentEvent;
  const claudeDone = (generation = 1) => ({
    ...turn(generation), type: 'done', source: 'claude-code', turnOrigin: { kind: 'goal' },
    data: { silentStop: true },
  }) as AgentEvent;
  const idle = (source: 'pi' | 'claude-code', tokens: number, generation = 1) => ({
    ...turn(generation), type: 'status', source, data: { status: 'Done', isRunning: false, tokenUsage: tokens },
  }) as AgentEvent;

  async function run(events: Array<[AgentEvent, Phase?] | 'continue'>) {
    let generation = 1;
    let observe: ((event: AgentEvent, phase?: Phase) => void) | undefined;
    const h = makeController({
      getDefaults: () => ({ ...DEFAULT_LIMITS, budgetTokens: 25 }),
      withGoalTurn: (_id, signal, dispatch) => dispatch(h.session, signal, () => {}, () => {}, (_reserved, listener) => {
        observe = listener;
        return { session: h.session, get generation() { return generation; }, settled: Promise.resolve() };
      }),
    });
    vi.spyOn(h.session, 'send').mockImplementation(async (message, rawOpts) => {
      const opts = rawOpts as { onDispatching?: () => void; onTurnReserved?: (value: number) => void } | undefined;
      h.session.sends.push({ content: typeof message === 'string' ? message : message.content });
      opts?.onDispatching?.();
      opts?.onTurnReserved?.(generation);
      return { accepted: true };
    });
    await startGoal(h);
    const writes = vi.spyOn(h.storage, 'update');
    for (const step of events) {
      if (step === 'continue') generation += 1;
      else observe!(step[0], step[1]);
    }
    await vi.waitFor(async () => expect((await h.storage.get('s1'))?.turnsUsed).toBe(1));
    await tick();
    const recorded = writes.mock.calls.filter(([, patch]) => patch.turnsUsed !== undefined);
    const state = await h.storage.get('s1');
    await h.controller.dispose();
    return { tokens: state?.tokensUsed, status: state?.status, writes: recorded.length };
  }

  const settled = (event: AgentEvent): [AgentEvent, Phase] => [event, 'settled-segment'];
  it.each<{ name: string; tokens: number; events: Array<[AgentEvent, Phase?] | 'continue'> }>([
    { name: 'Pi: done, status, settled', tokens: 17,
      events: [[piDone(17), 'segment'], [idle('pi', 17)], settled(piDone(17))] },
    { name: 'Pi: status, done, settled', tokens: 17,
      events: [[idle('pi', 17)], [piDone(17), 'segment'], settled(piDone(17))] },
    { name: 'Pi: done, status twice, settled', tokens: 17,
      events: [[piDone(17), 'segment'], [idle('pi', 17)], [idle('pi', 17)], settled(piDone(17))] },
    { name: 'Pi: status, done, status, settled', tokens: 17,
      events: [[idle('pi', 17)], [piDone(17), 'segment'], [idle('pi', 17)], settled(piDone(17))] },
    { name: 'Pi: done without a status', tokens: 17,
      events: [[piDone(17), 'segment'], settled(piDone(17))] },
    { name: 'Pi: done without usage, then status', tokens: 17,
      events: [[piDone(null), 'segment'], [idle('pi', 17)], settled(piDone(null))] },
    { name: 'Pi: done, status, next segment', tokens: 22,
      events: [[piDone(17), 'segment'], [idle('pi', 17)], 'continue', [idle('pi', 5, 2)], [piDone(5, 2)]] },
    { name: 'Pi: done, status, next silent stop', tokens: 22,
      events: [[piDone(17), 'segment'], [idle('pi', 17)], 'continue',
        [piDone(5, 2), 'segment'], [idle('pi', 5, 2)], settled(piDone(5, 2))] },
    { name: 'Pi: done without a status, next segment with status only', tokens: 22,
      events: [[piDone(17), 'segment'], 'continue', [idle('pi', 5, 2)], [piDone(null, 2)]] },
    { name: 'Claude: status, done, settled', tokens: 17,
      events: [[idle('claude-code', 17)], [claudeDone(), 'segment'], settled(claudeDone())] },
    { name: 'Claude: status, done, next segment', tokens: 22,
      events: [[idle('claude-code', 17)], [claudeDone(), 'segment'], 'continue', [idle('claude-code', 5, 2)], [claudeDone(2)]] },
  ])('counts $name once', async ({ tokens, events }) => {
    expect(await run(events)).toEqual({ tokens, status: 'active', writes: 1 });
  });

  it('reserves local-only channel turn source on goal dispatches', async () => {
    const h = makeController();
    const observer = createChannelTurnObserver(h.session as unknown as Parameters<typeof createChannelTurnObserver>[0]);
    const observedSources: Array<string | undefined> = [];
    const unsubscribe = onChannelTurn((_session, phase, source) => {
      if (phase === 'starting') observedSources.push(source);
    });
    vi.spyOn(h.session, 'send').mockImplementation(async (message, rawOpts) => {
      const opts = rawOpts as { onTurnReserved?: (generation: number) => void } | undefined;
      h.session.sends.push({ content: typeof message === 'string' ? message : message.content });
      observer.onTurnReserved();
      opts?.onTurnReserved?.(1);
      await observer.beforeProviderStart();
      return { accepted: true };
    });
    try {
      await startGoal(h);
      expect(observedSources).toEqual(['local-only']);
    } finally {
      unsubscribe();
      await h.controller.dispose();
    }
  });
});
