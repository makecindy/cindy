import { randomUUID } from 'node:crypto';
import { createGoalEditBoundary } from './goalEditCore.js';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';
import type { AgentEvent } from '@cindy/maker-core';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { resolveExecutionActorFromTurnContext } from '../policy/executionPolicyBridgeCore.js';

import { buildContinuationDirective, buildFirstTurnDirective } from './directive';
import { prependHandoffToUserMessage } from '../maker-ipc/agentHandoff';
import {
  GOAL_NETWORK_RECOVERY_BACKOFF_MS,
  GOAL_NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
  GOAL_NETWORK_RECOVERY_MAX_WAIT_MS,
  MAX_CONSECUTIVE_OVERLOAD_TURNS,
  NETWORK_OUTAGE_LAST_REASON,
  OVERLOAD_LAST_REASON,
  OVERLOAD_RESUME_DELAY_MS,
  classifyTurnNetworkOutage,
  classifyTurnOverload,
  classifyTurnUsageLimit,
  readStructuredUsageResetAt,
  GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS,
} from './usageLimit';
import { parseVerdict, type GoalVerdict } from './verdict';
import {
  TERMINAL_GOAL_STATUSES,
  type AccountLimitInfo,
  type GoalControllerDeps,
  type GoalTurnReservation,
  type GoalTurnEventObserver,
  type GoalState,
  type GoalStatus,
  type GoalStatusPayload,
  type SessionLike,
  type GoalUpdatePatch,
  type SetGoalInput,
} from './types';

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_WAITING_RECHECK_MS = 30 * 60 * 1000;
const DISPATCH_REJECTION_BASE_DELAY_MS = 500;
const DISPATCH_REJECTION_MAX_DELAY_MS = 4_000;
const DISPATCH_REJECTION_MAX_ATTEMPTS = 4;
const DISPATCH_REJECTION_MAX_WINDOW_MS = 15_000;
const DISPATCH_REJECTION_BLOCK_REASON =
  'turn dispatch failed: provider repeatedly rejected attempts before accepting work';

export class GoalControllerInputError extends Error {
  readonly code = 'INVALID_PARAMS';
}

export class GoalControllerDisposedError extends Error {
  readonly code = 'GONE';

  constructor() {
    super('GoalController has been disposed');
    this.name = 'GoalControllerDisposedError';
  }
}

export class GoalSessionRestoreError extends Error {
  readonly code = 'PRECONDITION_FAILED';

  constructor(cause?: unknown) {
    super(
      'unable to restore the agent session for Goal',
      cause === undefined ? undefined : { cause },
    );
    this.name = 'GoalSessionRestoreError';
  }
}

export class GoalUpdateSupersededError extends Error {
  readonly code = 'PRECONDITION_FAILED';

  constructor() {
    super('goal changed while the update was being saved; review the latest state and try again');
    this.name = 'GoalUpdateSupersededError';
  }
}

function resolveLimitPatchValue(value: number | null | undefined): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  throw new GoalControllerInputError('goal limit must be a positive number or null');
}

function pluginEngineTurnTokens(data: unknown): number | null {
  if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'acp/prompt_end') return null;
  const usage = (data as { usage?: Record<string, unknown> }).usage;
  if (!usage || typeof usage !== 'object') return null;
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  return count(usage.inputTokens) + count(usage.outputTokens)
    + count(usage.cacheReadTokens) + count(usage.cacheCreationTokens);
}

function nativeTurnTokens(event: AgentEvent): number | null {
  const usage = (event.data as { usage?: {
    promptTokens?: number; completionTokens?: number; inputTokens?: number; outputTokens?: number;
  } } | null)?.usage;
  if (!usage) return null;
  if (event.type === 'done' &&
    (typeof usage.promptTokens === 'number' || typeof usage.completionTokens === 'number')) {
    return Math.max(0, (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0));
  }
  if (event.source === 'pi' && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') {
    return Math.max(0, usage.inputTokens + usage.outputTokens);
  }
  return null;
}

function countNativeUsage(
  turn: TurnAccumulator, event: AgentEvent, phase?: Parameters<GoalTurnEventObserver>[1],
): void {
  const tokens = nativeTurnTokens(event);
  if (phase !== 'settled-segment' && tokens !== null) turn.tokensThisTurn = turn.continuationTokens + tokens;
}

function countStatusUsage(turn: TurnAccumulator, event: AgentEvent): void {
  const d = event.data as { isRunning?: boolean; tokenUsage?: number } | null;
  if (d && d.isRunning === false && typeof d.tokenUsage === 'number') {
    if (isTurnContinuationBoundaryEvent(event)) {
      turn.continuationTokens += Math.max(0, d.tokenUsage);
    } else {
      turn.tokensThisTurn = turn.continuationTokens + Math.max(0, d.tokenUsage);
    }
  }
}

function countTailUsage(turn: TurnAccumulator, event: AgentEvent): void {
  const tail = turn.usageTail;
  if (!tail || event.sessionTurnGeneration !== tail.turnGeneration || isTurnContinuationBoundaryEvent(event)) return;
  if (event.type === 'status' && turn.tokensThisTurn === turn.continuationTokens) {
    countStatusUsage(turn, event);
  } else if (event.type === 'done' && tail.awaitsDone) {
    tail.awaitsDone = false;
    countNativeUsage(turn, event);
  }
}

export function deriveObjectiveFromAnswers(answers: Record<string, string> | null | undefined): string | null {
  if (!answers || typeof answers !== 'object') return null;
  const values = Object.values(answers)
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v !== '');
  if (values.length !== 1) return null;
  const only = values[0];
  if (only.startsWith('[')) {
    try {
      if (Array.isArray(JSON.parse(only))) return null;
    } catch {
    }
  }
  return only;
}

export interface GoalClarifyQuestion {
  options?: Array<{ label?: string } | null | undefined>;
}

export function questionsLookLikeGoalClarification(
  questions: readonly GoalClarifyQuestion[] | undefined,
  objective: string,
): boolean {
  if (!questions || questions.length === 0) return false;
  const target = objective.trim();
  if (!target) return false;
  return questions.some((q) =>
    (q?.options ?? []).some((o) => typeof o?.label === 'string' && o.label.trim() === target),
  );
}

export function normalizeGoalUpdatePatch(patch: GoalUpdatePatch): GoalUpdatePatch {
  const next: GoalUpdatePatch = {};
  if ('objective' in patch) {
    const objective = patch.objective?.trim();
    if (!objective) throw new GoalControllerInputError('objective must not be empty');
    next.objective = objective;
  }
  if ('maxTurns' in patch) next.maxTurns = resolveLimitPatchValue(patch.maxTurns);
  if ('budgetTokens' in patch) next.budgetTokens = resolveLimitPatchValue(patch.budgetTokens);
  if ('noProgressLimit' in patch) next.noProgressLimit = resolveLimitPatchValue(patch.noProgressLimit);
  return next;
}

function goalStateMatchesPatch(state: GoalState, patch: GoalUpdatePatch): boolean {
  return (
    (!('objective' in patch) || state.objective === patch.objective) &&
    (!('maxTurns' in patch) || state.maxTurns === patch.maxTurns) &&
    (!('budgetTokens' in patch) || state.budgetTokens === patch.budgetTokens) &&
    (!('noProgressLimit' in patch) || state.noProgressLimit === patch.noProgressLimit)
  );
}

function exceedsGoalBudget(state: Pick<GoalState, 'maxTurns' | 'turnsUsed' | 'budgetTokens' | 'tokensUsed'>): boolean {
  return (
    (state.maxTurns != null && state.turnsUsed >= state.maxTurns) ||
    (state.budgetTokens != null && state.tokensUsed >= state.budgetTokens)
  );
}

export interface TurnOutcome {
  origin: 'goal' | 'other';
  sawToolUse: boolean;
  tokensThisTurn: number;
  verdict: GoalVerdict | null;
  errored: boolean;
  errorMessage?: string;
  errorReason?: string;
  errorData?: unknown;
  errorKind?: 'usage_limit' | 'overload' | 'network';
}

export interface GoalDecision {
  status: GoalStatus;
  lastReason: string | null;
  turnsUsed: number;
  tokensUsed: number;
  noProgressStreak: number;
  shouldFire: boolean;
}

export interface GoalCounters {
  status: GoalStatus;
  turnsUsed: number;
  tokensUsed: number;
  noProgressStreak: number;
  budgetTokens: number | null;
  maxTurns: number | null;
  noProgressLimit: number | null;
}

export function decideNextGoalState(prev: GoalCounters, outcome: TurnOutcome): GoalDecision {
  const goalTurn = outcome.origin === 'goal';
  const turnsUsed = prev.turnsUsed + (goalTurn ? 1 : 0);
  const tokensUsed = prev.tokensUsed + (goalTurn ? Math.max(0, outcome.tokensThisTurn) : 0);

  if (outcome.errored) {
    const msg = outcome.errorMessage ?? 'unknown error';
    if (
      outcome.errorKind === 'usage_limit' ||
      outcome.errorKind === 'overload' ||
      outcome.errorKind === 'network'
    ) {
      return {
        status: 'usageLimited',
        lastReason:
          outcome.errorKind === 'overload'
            ? OVERLOAD_LAST_REASON
            : outcome.errorKind === 'network'
              ? NETWORK_OUTAGE_LAST_REASON
              : 'usage limit reached',
        turnsUsed: outcome.errorKind === 'network' ? prev.turnsUsed : turnsUsed,
        tokensUsed,
        noProgressStreak: prev.noProgressStreak,
        shouldFire: false,
      };
    }
    const stoppedByUser =
      outcome.errorReason !== ACP_ACTION_REQUIRED_REASON &&
      outcome.errorReason !== ACP_POLICY_REFUSAL_REASON &&
      /abort|cancel|interrupt|stopped/i.test(msg);
    return {
      status: stoppedByUser ? 'paused' : 'blocked',
      lastReason:
        stoppedByUser
          ? 'paused: stopped by user'
          : outcome.errorReason === 'tool_use_loop_detected'
            ? 'tool_use_loop_detected'
            : `turn failed: ${msg}`,
      turnsUsed,
      tokensUsed,
      noProgressStreak: prev.noProgressStreak,
      shouldFire: false,
    };
  }

  if (!goalTurn) {
    return {
      status: 'active', lastReason: null, turnsUsed, tokensUsed,
      noProgressStreak: prev.noProgressStreak, shouldFire: true,
    };
  }

  if (outcome.verdict?.status === 'complete') {
    return {
      status: 'complete',
      lastReason: outcome.verdict.reason || 'goal achieved',
      turnsUsed,
      tokensUsed,
      noProgressStreak: prev.noProgressStreak,
      shouldFire: false,
    };
  }
  if (outcome.verdict?.status === 'blocked') {
    return {
      status: 'blocked',
      lastReason: outcome.verdict.reason || 'agent reported blocked',
      turnsUsed,
      tokensUsed,
      noProgressStreak: prev.noProgressStreak,
      shouldFire: false,
    };
  }

  const noProgressStreak = outcome.sawToolUse ? 0 : prev.noProgressStreak + 1;

  if (prev.budgetTokens != null && tokensUsed >= prev.budgetTokens) {
    return {
      status: 'budgetLimited',
      lastReason: `token budget reached (${tokensUsed}/${prev.budgetTokens})`,
      turnsUsed,
      tokensUsed,
      noProgressStreak,
      shouldFire: false,
    };
  }
  if (prev.maxTurns != null && turnsUsed >= prev.maxTurns) {
    return {
      status: 'budgetLimited',
      lastReason: `max turns reached (${turnsUsed}/${prev.maxTurns})`,
      turnsUsed,
      tokensUsed,
      noProgressStreak,
      shouldFire: false,
    };
  }

  if (outcome.verdict?.status === 'waiting') {
    return {
      status: 'active',
      lastReason: `waiting: ${outcome.verdict.reason || 'waiting for external events'}`,
      turnsUsed,
      tokensUsed,
      noProgressStreak,
      shouldFire: false,
    };
  }
  if (prev.noProgressLimit != null && noProgressStreak >= prev.noProgressLimit) {
    return {
      status: 'paused',
      lastReason: `paused: ${noProgressStreak} turns with no tool use`,
      turnsUsed,
      tokensUsed,
      noProgressStreak,
      shouldFire: false,
    };
  }
  return {
    status: 'active',
    lastReason: outcome.verdict?.reason || null,
    turnsUsed,
    tokensUsed,
    noProgressStreak,
    shouldFire: true,
  };
}

interface TurnAccumulator {
  usageResumeDue?: boolean;
  editTerminal?: Promise<void>;
  terminalRevision?: number;
  editing?: { generation: number; gate: ReturnType<typeof createGoalEditBoundary> };
  reservation?: GoalTurnReservation;
  terminalSubmitted?: boolean;
  usageTail?: { turnGeneration: number | undefined; awaitsDone: boolean };
  countedSegment?: { turnGeneration: number | undefined };
  userDispatchPending: boolean;
  precedingTurn: { session: SessionLike; generation: number } | null;
  text: string;
  sawToolUse: boolean;
  tokensThisTurn: number;
  continuationTokens: number;
  finalized: boolean;
  generation: number;
  rejectionRetryEpoch: number;
  objectiveEditEpoch: number;
  dispatchedObjective?: string;
  dispatchedObjectiveEditEpoch?: number;
  adoptedByLifecycle: number;
  releaseRejectedEntry?: () => void;
  cancelled: boolean;
  pendingPersistence: Promise<void> | null;
  pendingCompletion: Promise<void> | null;
  cancelModelRecoveryWakeWait?: () => void;
}

interface GoalTurnSettlement {
  event: AgentEvent;
  errored: boolean;
  sleepInterrupted: boolean;
  editing: TurnAccumulator['editing'];
  accountLimit?: AccountLimitInfo | null;
  modelGroupRecovered?: boolean;
}

function freshTurn(
  cancelled = false,
  pendingPersistence: Promise<void> | null = null,
  pendingCompletion: Promise<void> | null = null,
): TurnAccumulator {
  return {
    userDispatchPending: false,
    precedingTurn: null,
    text: '',
    sawToolUse: false,
    tokensThisTurn: 0,
    continuationTokens: 0,
    finalized: false,
    generation: 0,
    rejectionRetryEpoch: 0,
    objectiveEditEpoch: 0,
    adoptedByLifecycle: 0,
    cancelled,
    pendingPersistence,
    pendingCompletion,
  };
}

export class GoalController {
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly listenerSessions = new Map<string, SessionLike>();
  private readonly turns = new Map<string, TurnAccumulator>();
  private readonly unpersistedDispatchFailures = new Map<
    string,
    { boundary: TurnAccumulator; lastReason: string }
  >();
  private readonly firing = new Map<string, {
    sendStarted: boolean;
    continueAfterOrdinaryTurn: boolean;
  }>();
  private readonly goalDispatchAbortControllers = new Map<
    string,
    { owner: object; controller: AbortController }
  >();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly goalTurnsInFlight = new Set<string>();
  private readonly dispatchRejectionRetries = new Map<
    string,
    { attempts: number; firstRejectedAt: number; retryNotBefore: number }
  >();
  private readonly clarificationApplied = new Map<string, object>();
  private readonly usageResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly usageResumeLaunchRetries = new Map<
    string,
    { attempts: number; noticePosted: boolean }
  >();
  private readonly deferredManualResumes = new Set<string>();
  private readonly deferredManualResumeTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly deferredManualResumeContexts = new Map<
    string,
    { boundary: TurnAccumulator; usageResetAt: number | null }
  >();
  private readonly consecutiveOverloadTurns = new Map<string, number>();
  private readonly networkOutageState = new Map<
    string,
    { firstFailedAt: number | null; step: number; onlineAttempts: number }
  >();
  private readonly waitingSessions = new Map<string, { sinceMs: number }>();
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly waitingRecheckMs: number;
  private disposed = false;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private readonly pendingImportWrites = new Set<Promise<void>>();
  private readonly unsubscribeIntervention: (() => void) | undefined;
  private readonly acceptingGoals = new Map<string, { terminal?: () => void }>();
  private startupResumePromise: Promise<void> | null = null;
  private readonly startupResumedSessionIds = new Set<string>();
  private readonly startupCoveredSessionIds = new Set<string>();

  private assertActive(): void {
    if (this.disposed || this.disposing) throw new GoalControllerDisposedError();
  }

  constructor(private readonly deps: GoalControllerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.debounceMs = deps.continuationDebounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.waitingRecheckMs = deps.waitingRecheckMs ?? DEFAULT_WAITING_RECHECK_MS;
    this.unsubscribeIntervention = deps.onIntervention?.((sessionId) => {
      const turn = this.turns.get(sessionId);
      if (turn) turn.precedingTurn = null;
      this.wakeWaitingGoal(sessionId);
    });
  }

  private wakeWaitingGoal(sessionId: string): void {
    if (!this.waitingSessions.has(sessionId)) return;
    if (this.deferredManualResumes.has(sessionId)) return;
    this.waitingSessions.delete(sessionId);
    this.scheduleContinuation(sessionId);
    void this.deps.storage
      .get(sessionId)
      .then((state) => {
        if (state && !this.waitingSessions.has(sessionId)) this.emit(state);
      })
      .catch(() => {});
  }

  async setGoal(input: SetGoalInput): Promise<GoalState | null> {
    const sharedBoundary = this.turns.get(input.sessionId);
    if (sharedBoundary) sharedBoundary.adoptedByLifecycle += 1;
    try {
      return await this.setGoalEntry(input);
    } finally {
      if (sharedBoundary) this.releaseAdoptedBoundary(sharedBoundary);
    }
  }

  private async setGoalEntry(input: SetGoalInput): Promise<GoalState | null> {
    this.assertActive();
    const sessionId = input.sessionId;
    const objective = input.objective.trim();
    if (!objective) throw new GoalControllerInputError('objective must not be empty');
    const deferredResume = this.deferredManualResumeContexts.get(sessionId);
    const wasAwaitingUsageReset =
      this.usageResumeTimers.has(sessionId) || deferredResume?.usageResetAt != null;
    const resumeIsDeferred = this.deferredManualResumes.has(sessionId);
    this.cancelDeferredManualResume(sessionId);
    let entryBoundary = this.turns.get(sessionId);
    const ownsEntryBoundary =
      !entryBoundary || (resumeIsDeferred && entryBoundary === deferredResume?.boundary);
    const entrySession = this.deps.getSession(sessionId);
    const entryGeneration = entrySession?.getTurnGeneration?.();
    if (
      (!entryBoundary || entryBoundary.cancelled || entryBoundary.pendingCompletion)
      && entrySession && entryGeneration != null && entryGeneration > 0
      && this.isBusy(sessionId)
    ) {
      entryBoundary ??= freshTurn();
      entryBoundary.precedingTurn = { session: entrySession, generation: entryGeneration };
      this.turns.set(sessionId, entryBoundary);
    }
    let rejectionTakeover:
      | {
          retry: { attempts: number; firstRejectedAt: number; retryNotBefore: number };
          previousBoundary: TurnAccumulator;
          hadGoalTurn: boolean;
          hadFiring: boolean;
        }
      | undefined;
    const rejectionRetry = this.dispatchRejectionRetries.get(sessionId);
    if (rejectionRetry && entryBoundary) {
      rejectionTakeover = {
        retry: { ...rejectionRetry },
        previousBoundary: entryBoundary,
        hadGoalTurn: this.goalTurnsInFlight.has(sessionId),
        hadFiring: this.firing.has(sessionId),
      };
      const previousBoundary = entryBoundary;
      this.stopSession(sessionId);
      entryBoundary = freshTurn(
        true,
        previousBoundary.pendingPersistence,
        previousBoundary.pendingCompletion,
      );
      this.turns.set(sessionId, entryBoundary);
    }
    this.consecutiveOverloadTurns.delete(sessionId);
    this.networkOutageState.delete(sessionId);
    if (entryBoundary?.pendingCompletion) {
      const takeoverBoundary = freshTurn(
        false,
        entryBoundary.pendingPersistence,
        entryBoundary.pendingCompletion,
      );
      takeoverBoundary.precedingTurn = entryBoundary.precedingTurn;
      this.stopSession(sessionId);
      this.turns.set(sessionId, takeoverBoundary);
      await this.awaitPendingLifecycle(takeoverBoundary);
      if (this.turns.get(sessionId) !== takeoverBoundary) return null;
      entryBoundary = takeoverBoundary;
    }
    let existing: GoalState | null;
    try {
      existing = await this.deps.storage.get(sessionId);
    } catch (error) {
      if (
        rejectionTakeover &&
        this.turns.get(sessionId) === entryBoundary
      ) {
        this.turns.set(sessionId, rejectionTakeover.previousBoundary);
        this.dispatchRejectionRetries.set(sessionId, rejectionTakeover.retry);
        if (rejectionTakeover.hadGoalTurn) this.goalTurnsInFlight.add(sessionId);
        this.attachListener(sessionId);
        if (!rejectionTakeover.hadFiring) this.scheduleContinuation(sessionId);
      }
      throw error;
    }
    if (this.turns.get(sessionId) !== entryBoundary) return null;
    this.assertActive();
    const ts = this.now();

    if (shouldPreserveExistingGoal(existing)) {
      const failureBoundary = entryBoundary ?? freshTurn();
      if (!entryBoundary) {
        entryBoundary = failureBoundary;
        this.turns.set(sessionId, failureBoundary);
      }
      let session: SessionLike | undefined;
      try {
        session = await this.deps.ensureSession(sessionId);
        this.assertActive();
      } catch (error) {
        if (this.turns.get(sessionId) !== failureBoundary) return null;
        this.deps.logger.warn('[goal] setGoal edit: session restore failed', {
          sessionId,
          error: String(error),
        });
        await this.blockDispatchFailure(
          sessionId,
          failureBoundary,
          'turn dispatch failed: unable to restore the agent session',
          () => this.turns.get(sessionId) === failureBoundary,
        );
        throw new GoalSessionRestoreError(error);
      }
      if (this.turns.get(sessionId) !== entryBoundary) return null;
      if (!session) {
        this.deps.logger.warn('[goal] setGoal edit: no live session', { sessionId });
        await this.blockDispatchFailure(
          sessionId,
          failureBoundary,
          'turn dispatch failed: unable to restore the agent session',
          () => this.turns.get(sessionId) === failureBoundary,
        );
        throw new GoalSessionRestoreError();
      }
      const sessionWasBusy =
        rejectionTakeover?.hadGoalTurn === true || this.isBusy(sessionId);
      if (sessionWasBusy) {
        if (
          rejectionTakeover?.hadGoalTurn !== true &&
          !this.goalTurnsInFlight.has(sessionId)
        ) {
          if (
            existing.status === 'usageLimited' &&
            ownsEntryBoundary &&
            entryBoundary
          ) {
            const rejectedBoundary = entryBoundary;
            const { usageResetAt } = existing;
            const release = (): void => {
              if (
                this.disposed ||
                this.disposing ||
                this.turns.get(sessionId) !== rejectedBoundary ||
                this.deferredManualResumeContexts.get(sessionId)?.boundary === rejectedBoundary
              ) return;
              this.turns.delete(sessionId);
              if (wasAwaitingUsageReset && !this.usageResumeTimers.has(sessionId)) {
                this.scheduleUsageResume(sessionId, usageResetAt);
              }
            };
            rejectedBoundary.releaseRejectedEntry = release;
            this.releaseRejectedEntryWhenSettled(rejectedBoundary);
          }
          throw new GoalControllerInputError('current conversation is still running; edit the goal after it becomes idle');
        }
      }
      const previousBoundary = this.turns.get(sessionId);
      this.stopSession(sessionId);
      const editBoundary = freshTurn(
        false,
        previousBoundary?.pendingPersistence ?? null,
        previousBoundary?.pendingCompletion ?? null,
      );
      editBoundary.userDispatchPending = true;
      this.turns.set(sessionId, editBoundary);
      let editObjectivePersisted = false;
      let updatedState: GoalState | null = null;
      try {
        if (sessionWasBusy) {
          await session.abort();
          if (this.turns.get(sessionId) !== editBoundary) return null;
        }
        await this.awaitPendingLifecycle(editBoundary);
        if (this.turns.get(sessionId) !== editBoundary) return null;
        this.cancelUsageResume(sessionId);
        const updated = await this.trackPersistence(
          editBoundary,
          this.deps.storage.update(sessionId, {
            objective,
            status: 'active',
            noProgressStreak: 0,
            usageResetAt: null,
            lastReason: null,
            updatedAt: ts,
          }),
          async (persisted) => {
            if (!persisted) return;
            editObjectivePersisted = true;
            this.clarificationApplied.delete(sessionId);
            await this.deps.persistUserMessage?.(sessionId, objective, {
              goalObjective: { updated: true },
            });
          },
        );
        if (this.turns.get(sessionId) !== editBoundary) return null;
        if (!updated) {
          this.turns.delete(sessionId);
          return null;
        }
        updatedState = updated;
        this.resetTurn(sessionId);
        const activeBoundary = this.turns.get(sessionId);
        this.attachListener(sessionId);
        this.emit(updated);
        if (this.turns.get(sessionId) === activeBoundary) {
          await this.fireTurn(sessionId, { throwOnRestoreFailure: true });
        }
      } catch (error) {
        if (this.turns.get(sessionId) === editBoundary) {
          if (rejectionTakeover) {
            if (!editObjectivePersisted) {
              this.dispatchRejectionRetries.set(sessionId, rejectionTakeover.retry);
            }
            this.attachListener(sessionId);
            this.scheduleContinuation(sessionId);
          } else {
            this.turns.delete(sessionId);
          }
        }
        throw error;
      }
      return (await this.deps.storage.get(sessionId)) ?? updatedState;
    }

    const limits = input.limits ?? this.deps.getDefaults();
    const previousBoundary = this.turns.get(sessionId);
    this.stopSession(sessionId);
    const createBoundary = freshTurn(
      false,
      previousBoundary?.pendingPersistence ?? null,
      previousBoundary?.pendingCompletion ?? null,
    );
    createBoundary.userDispatchPending = true;
    createBoundary.precedingTurn = previousBoundary?.precedingTurn ?? null;
    this.turns.set(sessionId, createBoundary);
    let createdState: GoalState | null = null;
    try {
      let ensured: SessionLike | undefined;
      try {
        ensured = await this.deps.ensureSession(sessionId);
      } catch (error) {
        throw new GoalSessionRestoreError(error);
      }
      if (this.turns.get(sessionId) !== createBoundary) return null;
      if (!ensured) throw new GoalSessionRestoreError();
      await this.awaitPendingLifecycle(createBoundary);
      if (this.turns.get(sessionId) !== createBoundary) return null;
      const agentKind = input.agentKind ?? ensured?.agentKind ?? this.deps.getSession(sessionId)?.agentKind ?? 'claude-code';
      const state = newGoalState(sessionId, objective, agentKind, limits, ts);
      createdState = state;
      await this.trackPersistence(createBoundary, this.deps.storage.upsert(state), async () => {
        this.clarificationApplied.delete(sessionId);
        await this.deps.persistUserMessage?.(sessionId, objective, {
          goalObjective: { updated: false },
        });
      });
      if (this.turns.get(sessionId) !== createBoundary) return null;
      this.resetTurn(sessionId);
      const activeBoundary = this.turns.get(sessionId);
      this.attachListener(sessionId);
      this.emit(state);
      if (this.turns.get(sessionId) === activeBoundary) {
        await this.fireTurn(sessionId, { throwOnRestoreFailure: true });
      }
    } catch (error) {
      if (this.turns.get(sessionId) === createBoundary) this.turns.delete(sessionId);
      throw error;
    }
    return (await this.deps.storage.get(sessionId)) ?? createdState;
  }

  managesGoal(sessionId: string): boolean {
    return this.acceptingGoals.has(sessionId) || this.unsubscribers.has(sessionId)
      || this.usageResumeTimers.has(sessionId);
  }

  async startGoal(input: SetGoalInput & { agentKind: GoalState['agentKind'] }, signal: AbortSignal): Promise<void> {
    this.assertActive();
    const { sessionId } = input;
    const objective = input.objective.trim();
    if (!objective) throw new GoalControllerInputError('objective must not be empty');
    if (this.managesGoal(sessionId) || this.isBusy(sessionId)) {
      throw new GoalUpdateSupersededError();
    }
    const previous = this.turns.get(sessionId);
    this.stopSession(sessionId);
    const boundary = freshTurn(false, previous?.pendingPersistence, previous?.pendingCompletion);
    boundary.userDispatchPending = true;
    this.turns.set(sessionId, boundary);
    const accepting: { terminal?: () => void } = {};
    this.acceptingGoals.set(sessionId, accepting);
    let accepted = false;
    try {
      await this.awaitPendingLifecycle(boundary);
      signal.throwIfAborted();
      if (this.turns.get(sessionId) !== boundary) throw new GoalUpdateSupersededError();
      const existing = await this.deps.storage.get(sessionId);
      signal.throwIfAborted();
      if (this.turns.get(sessionId) !== boundary) throw new GoalUpdateSupersededError();
      const preserved = shouldPreserveExistingGoal(existing) ? existing : null;
      const now = this.now();
      const state: GoalState = preserved
        ? {
            ...preserved,
            objective,
            status: 'active',
            ...(input.limits ?? {}),
            agentKind: input.agentKind,
            noProgressStreak: 0,
            usageResetAt: null,
            networkFirstFailedAt: null,
            networkOnlineAttempts: 0,
            lastReason: null,
            updatedAt: now,
          }
        : newGoalState(sessionId, objective, input.agentKind, input.limits ?? this.deps.getDefaults(), now);
      if (exceedsGoalBudget(state)) {
        const limited: GoalState = {
          ...state,
          status: 'budgetLimited',
          lastReason: 'budget limit reached',
        };
        const saved = await this.trackPersistence(
          boundary,
          preserved ? this.persistPreservedGoal(preserved, limited) : this.deps.storage.upsert(limited).then(() => true),
          async (ok) => {
            if (!ok) return;
            this.clarificationApplied.delete(sessionId);
            await this.deps.persistUserMessage?.(sessionId, objective, {
              goalObjective: { updated: Boolean(preserved) },
              createdAt: now,
            });
          },
        );
        if (!saved) throw new GoalUpdateSupersededError();
        if (this.turns.get(sessionId) === boundary) {
          this.emit(limited, preserved?.status);
          this.stopSession(sessionId);
        }
        return;
      }
      accepted = (await this.fireTurn(sessionId, {
        first: {
          state,
          signal,
          expected: preserved,
          publishTerminal: () => {
            this.acceptingGoals.delete(sessionId);
            accepting.terminal?.();
          },
        },
      })) === true;
      if (!accepted) throw new GoalSessionRestoreError();
    } finally {
      if (this.acceptingGoals.get(sessionId) === accepting) this.acceptingGoals.delete(sessionId);
      if (!accepted && this.turns.get(sessionId) === boundary) this.stopSession(sessionId);
    }
  }

  async updateGoal(sessionId: string, patch: GoalUpdatePatch): Promise<GoalState | null> {
    let committed = false;
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(committed
          ? 'Goal edit committed; settlement is pending. Refresh the goal before editing again.'
          : 'Goal edit outcome pending. Refresh the goal before editing again.');
        deadline.abort(error);
        reject(error);
      }, 10_000);
    });
    try {
      return await Promise.race([
        this.applyGoalUpdate(sessionId, patch, deadline.signal, () => { committed = true; }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async applyGoalUpdate(
    sessionId: string, patch: GoalUpdatePatch, deadline: AbortSignal, noteCommitted: () => void,
  ): Promise<GoalState | null> {
    if (this.disposed || this.disposing) return null;
    const normalized = normalizeGoalUpdatePatch(patch);
    const existingBoundary = this.turns.get(sessionId);
    const operationBoundary = existingBoundary ?? freshTurn();
    const ownsOperationBoundary = existingBoundary === undefined;
    if (ownsOperationBoundary) {
      this.turns.set(sessionId, operationBoundary);
    } else {
      operationBoundary.adoptedByLifecycle += 1;
    }
    let entryGeneration = operationBoundary.generation;
    let objectiveChanged = false;
    let rejectionFence = false;
    let fencedEpoch: number | null = null;
    const entryChanged = (): boolean => {
      const current = this.turns.get(sessionId);
      return current !== operationBoundary || current.generation !== entryGeneration;
    };

    const reconcileLifecycleChange = async (): Promise<GoalState | null> => {
      const readSettledState = async (): Promise<GoalState | null> => {
        while (true) {
          if (this.disposed) return null;
          const boundary = this.turns.get(sessionId);
          await this.awaitPendingLifecycle(boundary);
          if (this.disposed) return null;
          if (this.turns.get(sessionId) !== boundary) continue;
          const current = await this.deps.storage.get(sessionId);
          if (this.disposed) return null;
          if (this.turns.get(sessionId) === boundary) return current;
        }
      };
      const current = await readSettledState();
      if (!current) return null;
      if (!goalStateMatchesPatch(current, normalized)) {
        throw new GoalUpdateSupersededError();
      }
      if (current.status === 'active' && exceedsGoalBudget(current)) {
        const boundary = this.turns.get(sessionId) ?? freshTurn();
        if (!this.turns.has(sessionId)) this.turns.set(sessionId, boundary);
        const limited = await this.commitEdit(boundary, current, {}, noteCommitted);
        this.emit(limited.state, current.status);
        return limited.state;
      }
      this.emit(current);
      return current;
    };

    try {
      await this.awaitPendingLifecycle(operationBoundary);
      if (this.turns.get(sessionId) !== operationBoundary) return reconcileLifecycleChange();
      entryGeneration = operationBoundary.generation;
      const state = await this.deps.storage.get(sessionId);
      if (entryChanged() || operationBoundary.pendingCompletion) return reconcileLifecycleChange();
      if (!state) return null;
      objectiveChanged =
        normalized.objective != null && normalized.objective !== state.objective;
      if (objectiveChanged && state.status === 'active') {
        const rejectionRetry = this.dispatchRejectionRetries.get(sessionId);
        if (rejectionRetry && this.firing.has(sessionId)) {
          throw new GoalControllerInputError(
            'current goal dispatch is still being accepted; retry the update after it settles',
          );
        }
        if (rejectionRetry) {
          operationBoundary.rejectionRetryEpoch += 1;
          fencedEpoch = operationBoundary.rejectionRetryEpoch;
          rejectionFence = true;
        }
      }
      const beforeTerminal = operationBoundary.terminalRevision;
      let objectiveEditRecorded = false;
      const recordObjectiveEdit = () => {
        if (objectiveChanged && !objectiveEditRecorded) {
          objectiveEditRecorded = true;
          operationBoundary.objectiveEditEpoch += 1;
        }
      };
      const markEditCommitted = () => {
        recordObjectiveEdit();
        noteCommitted();
        if (rejectionFence && objectiveChanged) {
          this.dispatchRejectionRetries.delete(sessionId);
          this.scheduleContinuation(sessionId);
        }
      };
      let committed;
      try {
        committed = await this.commitEdit(operationBoundary, state, normalized, markEditCommitted, deadline);
        recordObjectiveEdit();
      } catch (error) {
        const retryTargetIsCurrent = (): boolean =>
          rejectionFence &&
          this.turns.get(sessionId) === operationBoundary &&
          operationBoundary.generation === entryGeneration &&
          operationBoundary.rejectionRetryEpoch === fencedEpoch &&
          !operationBoundary.cancelled &&
          !operationBoundary.finalized &&
          this.dispatchRejectionRetries.has(sessionId) &&
          !this.timers.has(sessionId);
        if (retryTargetIsCurrent()) {
          let current: GoalState | null;
          try {
            current = await this.deps.storage.get(sessionId);
          } catch {
            if (retryTargetIsCurrent()) this.scheduleContinuation(sessionId, 1_500);
            throw error;
          }
          if (current?.status === 'active' && retryTargetIsCurrent()) {
            this.scheduleContinuation(sessionId);
          }
        }
        throw error;
      }
      if (operationBoundary.editTerminal || operationBoundary.terminalRevision !== beforeTerminal) {
        await operationBoundary.editTerminal;
        return reconcileLifecycleChange();
      }
      const changed = committed.state;
      if (entryChanged() && !(committed.retireTurn && !this.turns.has(sessionId))) {
        return reconcileLifecycleChange();
      }
      if (objectiveChanged && changed.status === 'active' && this.dispatchRejectionRetries.delete(sessionId)) {
        this.scheduleContinuation(sessionId);
      }
      let next = changed;
      if (committed.resume === 'budget') {
        const previousBoundary = this.turns.get(sessionId);
        this.stopSession(sessionId);
        const resumeBoundary = freshTurn(
          false,
          previousBoundary?.pendingPersistence ?? null,
          previousBoundary?.pendingCompletion ?? null,
        );
        this.turns.set(sessionId, resumeBoundary);
        await this.awaitPendingLifecycle(resumeBoundary);
        if (this.turns.get(sessionId) !== resumeBoundary) return reconcileLifecycleChange();
        const resumed = await this.trackPersistence(
          resumeBoundary,
          this.deps.storage.update(sessionId, {
            status: 'active',
            lastReason: null,
            updatedAt: this.now(),
          }),
        );
        if (this.turns.get(sessionId) !== resumeBoundary) return reconcileLifecycleChange();
        if (resumed) {
          next = resumed;
          this.resetTurn(sessionId);
          await this.deps.ensureSession(sessionId);
          if (this.turns.get(sessionId) !== resumeBoundary) return reconcileLifecycleChange();
          this.attachListener(sessionId);
        } else if (this.turns.get(sessionId) === resumeBoundary) {
          this.turns.delete(sessionId);
        }
      }
      if (committed.resume === 'objective') {
        await this.resumeGoal(sessionId);
        return reconcileLifecycleChange();
      }
      if (objectiveChanged && changed.status === 'active' && this.waitingSessions.has(sessionId)) {
        this.wakeWaitingGoal(sessionId);
      }
      this.emit(next, state.status);
      if (
        next.status === 'active' &&
        state.status === 'budgetLimited' &&
        !this.isBusy(sessionId)
      ) {
        this.scheduleContinuation(sessionId);
      }
      return next;
    } finally {
      if (!ownsOperationBoundary) this.releaseAdoptedBoundary(operationBoundary);
      if (ownsOperationBoundary) this.releaseIdleBoundary(sessionId, operationBoundary);
    }
  }

  private releaseIdleBoundary(sessionId: string, boundary: TurnAccumulator): void {
    if (this.turns.get(sessionId) !== boundary) return;
    this.turns.delete(sessionId);
    if (boundary.usageResumeDue && !this.disposing && !this.usageResumeTimers.has(sessionId)) {
      this.scheduleUsageResume(sessionId, this.now());
    }
  }

  private commitEdit(
    turn: TurnAccumulator, expected: GoalState, normalized: GoalUpdatePatch, noteCommitted: () => void, deadline?: AbortSignal,
  ) {
    const { sessionId } = expected;
    const generation = turn.generation;
    const reservation = turn.reservation;
    const isCurrent = () => !this.disposed && !this.disposing && this.turns.get(sessionId) === turn
      && turn.generation === generation;
    const assertCurrent = () => {
      deadline?.throwIfAborted();
      if (!isCurrent()) throw new GoalUpdateSupersededError();
    };
    const commit = this.deps.commitEdit;
    if (!commit) throw new Error('Goal edit storage is unavailable');
    if (turn.editing?.generation !== generation) {
      turn.editing = { generation, gate: createGoalEditBoundary(
        () => this.turns.get(sessionId) === turn,
        () => isCurrent() && (reservation === undefined || turn.reservation === reservation),
        () => this.stopSession(sessionId),
      ) };
    }
    const operation = turn.editing.gate.edit(() => commit(
      { expected, normalized, clientId: randomUUID(), at: this.now() }, assertCurrent, noteCommitted,
    ));
    return this.trackPersistence(turn, operation);
  }

  async applyClarificationAnswer(
    sessionId: string,
    answers: Record<string, string>,
    questions?: readonly GoalClarifyQuestion[],
  ): Promise<void> {
    if (this.disposed || this.disposing) return;
    if (this.clarificationApplied.has(sessionId)) return;
    const next = deriveObjectiveFromAnswers(answers);
    if (!next) return;
    const existingBoundary = this.turns.get(sessionId);
    const operationBoundary = existingBoundary ?? freshTurn();
    const ownsOperationBoundary = existingBoundary === undefined;
    if (ownsOperationBoundary) {
      this.turns.set(sessionId, operationBoundary);
    } else {
      operationBoundary.adoptedByLifecycle += 1;
    }
    const entryGeneration = operationBoundary.generation;
    const isCurrentOperation = (): boolean =>
      this.turns.get(sessionId) === operationBoundary &&
      operationBoundary.generation === entryGeneration &&
      !operationBoundary.cancelled &&
      !operationBoundary.finalized;
    const clarificationClaim = {};
    const releaseClarificationClaim = (): void => {
      if (this.clarificationApplied.get(sessionId) === clarificationClaim) {
        this.clarificationApplied.delete(sessionId);
      }
    };
    let objectiveCommitted = false;
    try {
      await this.awaitPendingLifecycle(operationBoundary);
      if (!isCurrentOperation()) return;
      const state = await this.deps.storage.get(sessionId);
      if (!isCurrentOperation()) return;
      if (!state || state.status !== 'active') return;
      if (state.turnsUsed !== 0) return;
      if (!questionsLookLikeGoalClarification(questions, state.objective)) return;
      if (this.clarificationApplied.has(sessionId)) return;
      this.clarificationApplied.set(sessionId, clarificationClaim);
      if (next === state.objective) {
        return;
      }
      const updated = await this.trackPersistence(
        operationBoundary,
        this.deps.storage.update(sessionId, { objective: next, updatedAt: this.now() }),
        async (persisted) => {
          if (!persisted) return;
          objectiveCommitted = true;
          await this.deps.persistUserMessage?.(sessionId, next, {
            goalObjective: { updated: true },
          });
        },
      );
      if (!updated) {
        releaseClarificationClaim();
        return;
      }
      if (!isCurrentOperation()) return;
      if (updated) this.emit(updated);
    } catch (error) {
      if (!objectiveCommitted) releaseClarificationClaim();
      throw error;
    } finally {
      if (!ownsOperationBoundary) this.releaseAdoptedBoundary(operationBoundary);
      if (ownsOperationBoundary && this.turns.get(sessionId) === operationBoundary) {
        this.turns.delete(sessionId);
      }
    }
  }

  async importMovedGoal(state: GoalState): Promise<boolean> {
    this.assertActive();
    const { sessionId } = state;
    if (await this.deps.storage.get(sessionId)) return false;
    this.assertActive();
    const now = this.now();
    const imported: GoalState = {
      ...state,
      status: 'paused',
      usageResetAt: null,
      networkFirstFailedAt: null,
      networkOnlineAttempts: 0,
      updatedAt: now,
    };
    const write = this.deps.storage.upsert(imported);
    const settled = write.then(() => undefined, () => undefined);
    this.pendingImportWrites.add(settled);
    void settled.then(() => this.pendingImportWrites.delete(settled));
    await write;
    this.emit(imported);
    return true;
  }

  async clearGoal(sessionId: string): Promise<void> {
    if (this.disposed || this.disposing) return;
    this.clarificationApplied.delete(sessionId);
    this.consecutiveOverloadTurns.delete(sessionId);
    this.networkOutageState.delete(sessionId);
    this.cancelDeferredManualResume(sessionId);
    this.cancelUsageResume(sessionId);
    const hasActiveGoalTurn = this.goalTurnsInFlight.has(sessionId);
    const previousBoundary = this.turns.get(sessionId);
    this.stopSession(sessionId);
    const clearBoundary = freshTurn(
      true,
      previousBoundary?.pendingPersistence ?? null,
      previousBoundary?.pendingCompletion ?? null,
    );
    this.turns.set(sessionId, clearBoundary);
    if (hasActiveGoalTurn) {
      try {
        this.deps.stopActiveGoalTurn(sessionId);
      } catch (error) {
        this.deps.logger.warn('[goal] failed to stop active turn while clearing goal', {
          sessionId,
          error: String(error),
        });
      }
    }
    await this.awaitPendingLifecycle(clearBoundary);
    if (this.turns.get(sessionId) !== clearBoundary) return;
    const previousGoal = await this.deps.storage.get(sessionId);
    if (this.turns.get(sessionId) !== clearBoundary) return;
    await this.trackPersistence(clearBoundary, this.deps.storage.clear(sessionId));
    if (this.turns.get(sessionId) !== clearBoundary) return;
    this.deps.emitStatus({ sessionId, goal: null });
    if (previousGoal) this.deps.onGoalStopped?.(sessionId, this.now());
    this.turns.delete(sessionId);
  }

  async settleMovedGoal(
    sessionId: string, decide: (state: GoalState | null) => 'pause' | 'keep', reason: string,
  ): Promise<'paused' | 'kept'> {
    this.assertActive();
    const updateIf = this.deps.storage.updateIf?.bind(this.deps.storage);
    if (!updateIf) throw new Error('MIGRATION_HOST_NOT_READY');
    const observed = await this.deps.storage.get(sessionId);
    this.assertActive();
    if (decide(observed) === 'keep' || !observed) return 'kept';
    this.cancelDeferredManualResume(sessionId);
    this.cancelUsageResume(sessionId);
    const previousBoundary = this.turns.get(sessionId);
    this.stopSession(sessionId);
    const pauseBoundary = freshTurn(
      true,
      previousBoundary?.pendingPersistence ?? null,
      previousBoundary?.pendingCompletion ?? null,
    );
    this.turns.set(sessionId, pauseBoundary);
    await this.awaitPendingPersistence(pauseBoundary);
    if (this.turns.get(sessionId) !== pauseBoundary) throw new Error('MIGRATION_TASK_CHANGED');
    const state = await this.deps.storage.get(sessionId);
    if (this.turns.get(sessionId) !== pauseBoundary) throw new Error('MIGRATION_TASK_CHANGED');
    if (decide(state) === 'keep' || !state) return 'kept';
    const updated = await this.trackPersistence(pauseBoundary, updateIf(state, {
      status: 'paused',
      ...(state.status === 'usageLimited' && { usageResetAt: null, networkFirstFailedAt: null, networkOnlineAttempts: 0 }),
      lastReason: reason,
      updatedAt: this.now(),
    }));
    if (!updated) throw new Error('MIGRATION_TASK_CHANGED');
    if (this.turns.get(sessionId) === pauseBoundary) this.emit(updated, state.status);
    return 'paused';
  }

  async pauseGoal(sessionId: string, reason?: string): Promise<void> {
    if (this.disposed || this.disposing) return;
    this.cancelDeferredManualResume(sessionId);
    this.cancelUsageResume(sessionId);
    const previousBoundary = this.turns.get(sessionId);
    this.stopSession(sessionId);
    const pauseBoundary = freshTurn(
      true,
      previousBoundary?.pendingPersistence ?? null,
      previousBoundary?.pendingCompletion ?? null,
    );
    this.turns.set(sessionId, pauseBoundary);
    await this.awaitPendingPersistence(pauseBoundary);
    if (this.turns.get(sessionId) !== pauseBoundary) return;
    const state = await this.deps.storage.get(sessionId);
    if (this.turns.get(sessionId) !== pauseBoundary) return;
    if (!state) return;
    if (state.status === 'usageLimited') {
      const updated = await this.trackPersistence(
        pauseBoundary,
        this.deps.storage.update(sessionId, {
          status: 'paused',
          usageResetAt: null,
          networkFirstFailedAt: null,
          networkOnlineAttempts: 0,
          lastReason: reason ?? 'paused by user',
          updatedAt: this.now(),
        }),
      );
      if (this.turns.get(sessionId) !== pauseBoundary) return;
      if (updated) this.emit(updated);
      return;
    }
    if (state.status !== 'active') return;
    const updated = await this.trackPersistence(
      pauseBoundary,
      this.deps.storage.update(sessionId, {
        status: 'paused',
        lastReason: reason ?? 'paused by user',
        updatedAt: this.now(),
      }),
    );
    if (this.turns.get(sessionId) !== pauseBoundary) return;
    if (updated) this.emit(updated, state.status);
  }

  async whenGoalSettled(sessionId: string): Promise<void> {
    let turn: TurnAccumulator | undefined;
    do {
      turn = this.turns.get(sessionId);
      await this.awaitPendingLifecycle(turn);
    } while (this.turns.get(sessionId) !== turn);
  }

  async resumeGoal(sessionId: string, opts?: { auto?: boolean }): Promise<void> {
    if (this.disposed || this.disposing) return;
    let existingBoundary = this.turns.get(sessionId);
    let state: GoalState | null | undefined;
    if (existingBoundary?.cancelled) {
      if (opts?.auto) return;
      const cancelledBoundary = existingBoundary;
      cancelledBoundary.adoptedByLifecycle += 1;
      try {
        await this.awaitPendingLifecycle(cancelledBoundary);
        if (this.turns.get(sessionId) !== cancelledBoundary) return;
        state = await this.deps.storage.get(sessionId);
        if (this.turns.get(sessionId) !== cancelledBoundary) return;
        const wakingRetry =
          state?.status === 'active' && this.waitingSessions.has(state.sessionId);
        if (
          !state ||
          (state.status !== 'paused' &&
            state.status !== 'blocked' &&
            state.status !== 'usageLimited' &&
            !wakingRetry)
        ) {
          this.cancelDeferredManualResume(sessionId);
          return;
        }
        if (this.isBusy(sessionId)) {
          this.deferManualResumeUntilIdle(sessionId, cancelledBoundary, state);
          return;
        }
        this.turns.delete(sessionId);
        existingBoundary = undefined;
      } finally {
        this.releaseAdoptedBoundary(cancelledBoundary);
      }
    }
    const lookupBoundary = existingBoundary ?? freshTurn();
    const ownsLookupBoundary = existingBoundary === undefined;
    if (ownsLookupBoundary) {
      this.turns.set(sessionId, lookupBoundary);
    } else {
      lookupBoundary.adoptedByLifecycle += 1;
    }
    try {
      await this.runResumeGoal(sessionId, lookupBoundary, ownsLookupBoundary, state, opts);
    } finally {
      if (!ownsLookupBoundary) this.releaseAdoptedBoundary(lookupBoundary);
    }
  }

  private async runResumeGoal(
    sessionId: string,
    lookupBoundary: TurnAccumulator,
    ownsLookupBoundary: boolean,
    state: GoalState | null | undefined,
    opts?: { auto?: boolean },
  ): Promise<void> {
    if (!opts?.auto) this.rebindDeferredManualResumeBoundary(sessionId, lookupBoundary);
    await this.awaitPendingLifecycle(lookupBoundary);
    if (this.turns.get(sessionId) !== lookupBoundary) return;
    if (state === undefined) {
      try {
        state = await this.deps.storage.get(sessionId);
      } catch (error) {
        if (!opts?.auto) {
          this.cancelDeferredManualResume(sessionId, { restoreUsageResume: true });
        }
        if (ownsLookupBoundary && this.turns.get(sessionId) === lookupBoundary) {
          this.turns.delete(sessionId);
        }
        throw error;
      }
    }
    if (this.turns.get(sessionId) !== lookupBoundary) return;
    const wakingTargeted =
      state?.status === 'active' && this.waitingSessions.has(state.sessionId);
    if (
      !state ||
      (state.status !== 'paused' &&
        state.status !== 'blocked' &&
        state.status !== 'usageLimited' &&
        !wakingTargeted)
    ) {
      if (!opts?.auto) this.cancelDeferredManualResume(sessionId);
      if (ownsLookupBoundary && this.turns.get(sessionId) === lookupBoundary) {
        this.turns.delete(sessionId);
      }
      return;
    }
    if (!opts?.auto && this.isBusy(sessionId)) {
      this.deferManualResumeUntilIdle(sessionId, lookupBoundary, state);
      if (wakingTargeted) this.waitingSessions.set(sessionId, { sinceMs: this.now() });
      return;
    }
    if (wakingTargeted) this.waitingSessions.delete(state.sessionId);
    if (!opts?.auto) this.claimDeferredManualResume(sessionId, lookupBoundary);
    if (!opts?.auto) {
      this.consecutiveOverloadTurns.delete(sessionId);
      this.networkOutageState.delete(sessionId);
      this.dispatchRejectionRetries.delete(sessionId);
      this.usageResumeLaunchRetries.delete(sessionId);
    }
    const budgetAlreadyExhausted = exceedsGoalBudget(state);
    const adoptedGeneration = lookupBoundary.generation;
    if (!budgetAlreadyExhausted) {
      let ensured: SessionLike | undefined;
      try {
        ensured = await this.deps.ensureSession(sessionId);
      } catch (error) {
        const stillOwner =
          this.turns.get(sessionId) === lookupBoundary && lookupBoundary.generation === adoptedGeneration;
        if (wakingTargeted && stillOwner) {
          this.waitingSessions.set(sessionId, { sinceMs: this.now() });
        } else if (stillOwner) {
          if (opts?.auto) await this.retryUsageResumeLaunch(sessionId, state, lookupBoundary, true);
          if (this.turns.get(sessionId) === lookupBoundary) this.turns.delete(sessionId);
        }
        if (!opts?.auto) {
          this.cancelDeferredManualResume(sessionId, { restoreUsageResume: true });
        }
        throw new GoalSessionRestoreError(error);
      }
      if (this.turns.get(sessionId) !== lookupBoundary) return;
      if (!ensured) {
        if (opts?.auto) {
          await this.retryUsageResumeLaunch(sessionId, state, lookupBoundary, true);
          if (this.turns.get(sessionId) === lookupBoundary) this.turns.delete(sessionId);
          return;
        }
        this.completeDeferredManualResume(sessionId);
        this.cancelUsageResume(sessionId);
        await this.blockDispatchFailure(
          sessionId,
          lookupBoundary,
          'turn dispatch failed: unable to restore the agent session',
          () => this.turns.get(sessionId) === lookupBoundary,
        );
        throw new GoalSessionRestoreError();
      }
      if (!opts?.auto && this.isBusy(sessionId)) {
        this.deferManualResumeUntilIdle(sessionId, lookupBoundary, state);
        if (wakingTargeted) this.waitingSessions.set(sessionId, { sinceMs: this.now() });
        return;
      }
    }
    let updated: GoalState | null;
    try {
      updated = await this.trackPersistence(
        lookupBoundary,
        this.deps.storage.update(sessionId, {
          status: 'active',
          noProgressStreak: 0,
          usageResetAt: null,
          ...(opts?.auto ? {} : { networkFirstFailedAt: null, networkOnlineAttempts: 0 }),
          lastReason: null,
          updatedAt: this.now(),
        }),
      );
    } catch (error) {
      const stillOwner =
        this.turns.get(sessionId) === lookupBoundary && lookupBoundary.generation === adoptedGeneration;
      if (wakingTargeted && stillOwner) {
        this.waitingSessions.set(sessionId, { sinceMs: this.now() });
      } else if (stillOwner && ownsLookupBoundary) {
        this.turns.delete(sessionId);
      }
      if (!opts?.auto) {
        this.cancelDeferredManualResume(sessionId, { restoreUsageResume: true });
      }
      throw error;
    }
    if (this.turns.get(sessionId) !== lookupBoundary) return;
    if (!updated) {
      if (!opts?.auto) {
        this.cancelDeferredManualResume(sessionId, { restoreUsageResume: true });
      }
      if (ownsLookupBoundary && this.turns.get(sessionId) === lookupBoundary) {
        this.turns.delete(sessionId);
      }
      return;
    }
    if (!opts?.auto) this.completeDeferredManualResume(sessionId);
    this.cancelUsageResume(sessionId);
    this.usageResumeLaunchRetries.delete(sessionId);
    const resumedBoundary = freshTurn(
      false,
      lookupBoundary.pendingPersistence,
      lookupBoundary.pendingCompletion,
    );
    resumedBoundary.userDispatchPending = !opts?.auto;
    this.turns.set(sessionId, resumedBoundary);
    this.attachListener(sessionId);
    this.emit(updated);
    if (!this.isBusy(sessionId)) {
      await this.fireTurn(sessionId, { throwOnRestoreFailure: !opts?.auto });
    }
  }

  async maybeContinueActiveGoal(sessionId: string): Promise<void> {
    if (this.disposed) return;
    if (this.deferredManualResumes.has(sessionId)) {
      this.scheduleDeferredManualResume(sessionId);
      return;
    }
    if (this.waitingSessions.has(sessionId)) return;
    if (!this.unsubscribers.has(sessionId)) return;
    if (this.firing.has(sessionId)) return;
    const turn = this.turns.get(sessionId);
    if (turn?.reservation && !turn.finalized) return;
    const state = await this.deps.storage.get(sessionId);
    if (this.disposed) return;
    if (!state || state.status !== 'active') return;
    this.scheduleContinuation(sessionId);
  }

  cancelDeferredManualResume(
    sessionId: string,
    opts?: { restoreUsageResume?: boolean },
  ): void {
    this.clearDeferredManualResumeRetry(sessionId);
    const context = this.deferredManualResumeContexts.get(sessionId);
    this.deferredManualResumeContexts.delete(sessionId);
    if (!context) return;
    if (
      opts?.restoreUsageResume &&
      this.turns.get(sessionId) === context.boundary
    ) {
      this.turns.delete(sessionId);
    }
    if (
      opts?.restoreUsageResume &&
      context.usageResetAt != null &&
      !this.usageResumeTimers.has(sessionId)
    ) {
      this.scheduleUsageResume(sessionId, context.usageResetAt);
    }
  }

  waitingSince(sessionId: string): number | null {
    return this.waitingSessions.get(sessionId)?.sinceMs ?? null;
  }

  async getStatus(sessionId: string): Promise<GoalStatusPayload | null> {
    if (this.disposed || this.disposing) return null;
    const state = await this.deps.storage.get(sessionId);
    if (this.disposed) return null;
    return state ? toPayload(state, this.waitingSince(sessionId)) : null;
  }

  async resumeOnOpen(
    sessionId: string,
    opts?: { waitForDispatch?: boolean },
  ): Promise<void> {
    if (this.disposed || this.disposing) return;
    const pendingFailure = this.unpersistedDispatchFailures.get(sessionId);
    if (pendingFailure) {
      const persisted = await this.blockDispatchFailure(
        sessionId,
        pendingFailure.boundary,
        pendingFailure.lastReason,
        () => this.turns.get(sessionId) === pendingFailure.boundary,
      );
      if (this.disposed) return;
      if (!persisted) throw new GoalSessionRestoreError();
      return;
    }
    if (this.unsubscribers.has(sessionId) || this.turns.has(sessionId)) {
      if (this.waitingSessions.has(sessionId)) this.wakeWaitingGoal(sessionId);
      return;
    }
    const lifecycleBoundary = freshTurn();
    this.turns.set(sessionId, lifecycleBoundary);
    let state: GoalState | null;
    try {
      state = await this.deps.storage.get(sessionId);
    } catch (error) {
      this.releaseIdleBoundary(sessionId, lifecycleBoundary);
      throw error;
    }
    if (this.disposed || this.disposing) return;
    if (this.turns.get(sessionId) !== lifecycleBoundary) return;
    if (!state || state.status !== 'active') {
      this.releaseIdleBoundary(sessionId, lifecycleBoundary);
      return;
    }
    let releaseAgentSwitchLock = (): void => {};
    let session: SessionLike | undefined;
    let restoreFailed = false;
    let restoreError: unknown;
    try {
      releaseAgentSwitchLock =
        (await this.deps.acquirePendingAgentSwitch?.(sessionId)) ?? (() => {});
      if (this.disposed) return;
      if (this.turns.get(sessionId) !== lifecycleBoundary) return;
      session = await this.deps.ensureSession(sessionId);
      if (this.disposed) return;
      if (this.turns.get(sessionId) !== lifecycleBoundary) return;
      if (session) {
        this.attachListener(sessionId);
      }
    } catch (error) {
      restoreFailed = true;
      restoreError = error;
    } finally {
      try {
        releaseAgentSwitchLock();
      } catch (error) {
        restoreFailed = true;
        restoreError ??= error;
      }
    }
    if (restoreFailed) {
      this.deps.logger.warn('[goal] resumeOnOpen: session restore failed', {
        sessionId,
        error: String(restoreError),
      });
      const persisted = await this.blockDispatchFailure(
        sessionId,
        lifecycleBoundary,
        'turn dispatch failed: unable to restore the agent session',
        () => this.turns.get(sessionId) === lifecycleBoundary,
      );
      if (this.disposed) return;
      if (!persisted) throw new GoalSessionRestoreError(restoreError);
      return;
    }
    if (!session) {
      const persisted = await this.blockDispatchFailure(
        sessionId,
        lifecycleBoundary,
        'turn dispatch failed: unable to restore the agent session',
        () => this.turns.get(sessionId) === lifecycleBoundary,
      );
      if (this.disposed) return;
      if (!persisted) throw new GoalSessionRestoreError();
      return;
    }
    if (this.turns.get(sessionId) !== lifecycleBoundary) return;
    this.emit(state);
    if (!this.isBusy(sessionId)) {
      const dispatch = this.fireTurn(sessionId, {
        throwOnUnpersistedRestoreFailure: true,
      });
      if (opts?.waitForDispatch === false) {
        void dispatch.catch((error) => {
          this.deps.logger.warn('[goal] detached resume-on-open fire failed', {
            sessionId,
            error: String(error),
          });
        });
      } else {
        await dispatch;
      }
    }
  }

  whenStartupResumeSettled(): Promise<void> {
    return this.startupResumePromise ?? Promise.resolve();
  }

  isCoveringStartupResume(sessionId: string): boolean {
    if (!this.startupCoveredSessionIds.has(sessionId)) return false;
    return this.unsubscribers.has(sessionId)
      || this.turns.has(sessionId)
      || this.usageResumeTimers.has(sessionId);
  }

  countStartupResumed(): number {
    let activeCount = 0;
    for (const sessionId of this.startupResumedSessionIds) {
      if (this.unsubscribers.has(sessionId) || this.turns.has(sessionId) || this.usageResumeTimers.has(sessionId)) {
        activeCount += 1;
      }
    }
    return activeCount;
  }

  async resumeActiveGoals(): Promise<void> {
    const run = this.runResumeActiveGoals();
    this.startupResumePromise = run;
    return run;
  }

  private async runResumeActiveGoals(): Promise<void> {
    if (this.disposed || this.disposing) return;
    const active = await this.deps.storage.listActive();
    if (this.disposed || this.disposing) return;
    let resumed = 0;
    for (const snapshot of active) {
      if (this.disposed || this.disposing) return;
      if (this.turns.has(snapshot.sessionId)) continue;
      const state = await this.deps.storage.get(snapshot.sessionId);
      if (this.disposed || this.disposing) return;
      if (!state || state.status !== 'active' || this.turns.has(snapshot.sessionId)) continue;
      const session = this.deps.getSession(state.sessionId);
      if (!session) {
        let shouldAutoResume = false;
        if (this.deps.shouldAutoResumeDormantGoal) {
          try {
            shouldAutoResume = await this.deps.shouldAutoResumeDormantGoal(state.sessionId);
          } catch {
            shouldAutoResume = false;
          }
        }
        if (this.disposed || this.disposing) return;
        if (this.turns.has(state.sessionId)) continue;
        if (!shouldAutoResume) {
          this.deps.logger.info('[goal] active goal session not live; dormant until next /goal', {
            sessionId: state.sessionId,
          });
          continue;
        }
        try {
          await this.resumeOnOpen(state.sessionId, { waitForDispatch: false });
          if (this.disposed || this.disposing) return;
          if (
            this.unsubscribers.has(state.sessionId)
            || this.turns.has(state.sessionId)
            || this.usageResumeTimers.has(state.sessionId)
          ) {
            this.startupResumedSessionIds.add(state.sessionId);
            this.startupCoveredSessionIds.add(state.sessionId);
            resumed += 1;
          }
        } catch (error) {
          this.deps.logger.warn('[goal] startup dormant goal auto-resume failed', {
            sessionId: state.sessionId,
            error: String(error),
          });
        }
        continue;
      }
      this.turns.set(state.sessionId, freshTurn());
      this.attachListener(state.sessionId);
      this.emit(state);
      this.startupResumedSessionIds.add(state.sessionId);
      this.startupCoveredSessionIds.add(state.sessionId);
      resumed += 1;
      if (!this.isBusy(state.sessionId)) {
        void this.fireTurn(state.sessionId).catch((error) => {
          this.deps.logger.warn('[goal] detached startup fire failed', {
            sessionId: state.sessionId,
            error: String(error),
          });
        });
      }
    }
    if (active.length > 0) {
      this.deps.logger.info('[goal] resumed active goals', { total: active.length, resumed });
    }

    if (this.disposed || this.disposing) return;
    const limited = await this.deps.storage.listUsageLimited();
    if (this.disposed || this.disposing) return;
    let rescheduled = 0;
    for (const g of limited) {
      if (this.disposed || this.disposing) return;
      if (g.usageResetAt == null) continue;
      if (g.lastReason === NETWORK_OUTAGE_LAST_REASON) {
        const firstFailedAt = await this.readNetworkOutageStart(g, this.now());
        if (this.disposed || this.disposing) return;
        this.networkOutageState.set(g.sessionId, {
          firstFailedAt,
          step: 0,
          onlineAttempts: Math.max(0, g.networkOnlineAttempts ?? 0),
        });
      }
      this.scheduleUsageResume(g.sessionId, g.usageResetAt);
      this.startupCoveredSessionIds.add(g.sessionId);
      rescheduled += 1;
    }
    if (limited.length > 0) {
      this.deps.logger.info('[goal] rescheduled usage-limited goals', { total: limited.length, rescheduled });
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposing = true;
    this.unsubscribeIntervention?.();
    const pendingWrites = [
      ...[...this.turns.values()].flatMap((turn) =>
        [turn.pendingPersistence, turn.pendingCompletion].filter(
          (pending): pending is Promise<void> => Boolean(pending),
        ),
      ),
      ...this.pendingImportWrites,
    ];
    for (const sessionId of new Set([
      ...this.unsubscribers.keys(),
      ...this.turns.keys(),
    ])) {
      this.stopSession(sessionId);
    }
    for (const sessionId of [...this.usageResumeTimers.keys()]) {
      this.cancelUsageResume(sessionId);
    }
    this.waitingSessions.clear();
    for (const sessionId of [...this.deferredManualResumeTimers.keys()]) {
      this.cancelDeferredManualResume(sessionId);
    }
    this.deferredManualResumes.clear();
    this.deferredManualResumeContexts.clear();
    this.unpersistedDispatchFailures.clear();
    this.startupResumedSessionIds.clear();
    this.startupCoveredSessionIds.clear();
    this.consecutiveOverloadTurns.clear();
    this.networkOutageState.clear();
    this.usageResumeLaunchRetries.clear();
    this.dispatchRejectionRetries.clear();
    this.disposePromise = Promise.allSettled(pendingWrites).then(() => {
      this.disposed = true;
      this.turns.clear();
    });
    return this.disposePromise;
  }

  private stopSession(sessionId: string): void {
    this.turns.get(sessionId)?.cancelModelRecoveryWakeWait?.();
    const off = this.unsubscribers.get(sessionId);
    if (off) {
      try { off(); } catch { }
      this.unsubscribers.delete(sessionId);
    }
    this.listenerSessions.delete(sessionId);
    const timer = this.timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(sessionId);
    }
    this.waitingSessions.delete(sessionId);
    const pendingDispatch = this.goalDispatchAbortControllers.get(sessionId);
    if (pendingDispatch) {
      this.goalDispatchAbortControllers.delete(sessionId);
      pendingDispatch.controller.abort();
    }
    this.firing.delete(sessionId);
    this.goalTurnsInFlight.delete(sessionId);
    this.dispatchRejectionRetries.delete(sessionId);
    this.unpersistedDispatchFailures.delete(sessionId);
    this.usageResumeLaunchRetries.delete(sessionId);
    this.turns.delete(sessionId);
  }

  private resetTurn(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.cancelled) return;
    turn.cancelModelRecoveryWakeWait?.();
    turn.reservation = undefined;
    turn.terminalSubmitted = false;
    turn.usageTail = undefined;
    turn.countedSegment = undefined;
    turn.text = '';
    turn.sawToolUse = false;
    turn.tokensThisTurn = 0;
    turn.continuationTokens = 0;
    turn.finalized = false;
    turn.dispatchedObjective = undefined;
    turn.dispatchedObjectiveEditEpoch = undefined;
    turn.generation += 1;
  }

  private releaseAdoptedBoundary(boundary: TurnAccumulator): void {
    boundary.adoptedByLifecycle -= 1;
    this.releaseRejectedEntryWhenSettled(boundary);
  }

  private releaseRejectedEntryWhenSettled(boundary: TurnAccumulator): void {
    if (!boundary.releaseRejectedEntry || boundary.adoptedByLifecycle > 0) return;
    if (boundary.pendingPersistence || boundary.pendingCompletion) {
      void this.awaitPendingLifecycle(boundary).then(() => this.releaseRejectedEntryWhenSettled(boundary));
      return;
    }
    const release = boundary.releaseRejectedEntry;
    boundary.releaseRejectedEntry = undefined;
    release();
  }

  private trackPersistence<T>(
    turn: TurnAccumulator,
    operation: Promise<T>,
    afterPersist?: (value: T) => void | Promise<void>,
  ): Promise<T> {
    const committed = operation.then(async (value) => {
      if (this.disposed) return value;
      await afterPersist?.(value);
      return value;
    });
    const settled = committed.then(
      () => undefined,
      () => undefined,
    );
    const previous = turn.pendingPersistence;
    const barrier = previous
      ? Promise.all([previous, settled]).then(() => undefined)
      : settled;
    turn.pendingPersistence = barrier;
    void barrier.then(() => {
      if (turn.pendingPersistence === barrier) turn.pendingPersistence = null;
    });
    return committed;
  }

  private async awaitPendingPersistence(turn: TurnAccumulator | undefined): Promise<void> {
    while (turn?.pendingPersistence) {
      const pending = turn.pendingPersistence;
      await pending;
      if (turn.pendingPersistence === pending) {
        turn.pendingPersistence = null;
        return;
      }
    }
  }

  private trackCompletion<T>(turn: TurnAccumulator, operation: Promise<T>): Promise<T> {
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    const previous = turn.pendingCompletion;
    const barrier = previous
      ? Promise.all([previous, settled]).then(() => undefined)
      : settled;
    turn.pendingCompletion = barrier;
    void barrier.then(() => {
      if (turn.pendingCompletion === barrier) turn.pendingCompletion = null;
    });
    return operation;
  }

  private async awaitPendingLifecycle(turn: TurnAccumulator | undefined): Promise<void> {
    while (turn?.pendingPersistence || turn?.pendingCompletion) {
      const persistence = turn.pendingPersistence;
      const completion = turn.pendingCompletion;
      await Promise.all([
        persistence ?? Promise.resolve(),
        completion ?? Promise.resolve(),
      ]);
      if (turn.pendingPersistence === persistence) turn.pendingPersistence = null;
      if (turn.pendingCompletion === completion) turn.pendingCompletion = null;
    }
  }

  private isBusy(sessionId: string): boolean {
    if (this.firing.has(sessionId)) return true;
    if (this.goalTurnsInFlight.has(sessionId)) return true;
    if (this.deps.isSessionInTurn(sessionId)) return true;
    const session = this.deps.getSession(sessionId);
    return session ? session.isTurnRunning() : false;
  }

  private emit(state: GoalState, previousStatus?: GoalState['status']): void {
    if (this.disposed || this.disposing) return;
    this.deps.emitStatus({
      sessionId: state.sessionId,
      goal: toPayload(state, this.waitingSince(state.sessionId)),
    });
    if (previousStatus === 'active' && state.status !== 'active') {
      this.deps.onGoalStopped?.(state.sessionId, state.updatedAt);
    }
  }

  private attachListener(sessionId: string): void {
    if (this.disposed || this.disposing) return;
    const session = this.deps.getSession(sessionId);
    if (!session) return;
    if (this.unsubscribers.has(sessionId)) {
      if (this.listenerSessions.get(sessionId) === session) return;
      try { this.unsubscribers.get(sessionId)?.(); } catch { }
    }
    const off = this.deps.withGoalTurn ? () => {} : session.onEvent(this.observeTurnEvents(session));
    this.unsubscribers.set(sessionId, off);
    this.listenerSessions.set(sessionId, session);
  }

  private observeTurnEvents(session: SessionLike): GoalTurnEventObserver {
    return (event, phase) => {
      try {
        this.onEvent(session, event, phase);
      } catch (error) {
        this.deps.logger.error('[goal] event handler threw', { sessionId: session.id, error: String(error) });
      }
    };
  }

  private onEvent(session: SessionLike, event: AgentEvent, phase?: Parameters<GoalTurnEventObserver>[1]): void {
    if (this.disposed || event.turnScope === 'background') return;
    const sessionId = session.id;
    let turn = this.turns.get(sessionId);
    if (!turn) {
      turn = freshTurn();
      this.turns.set(sessionId, turn);
    }
    if (turn.cancelled) return;
    if (this.deps.withGoalTurn) {
      const reservation = turn.reservation;
      if (!reservation || turn.terminalSubmitted || reservation.session !== session
        || this.deps.getSession(sessionId) !== session
        || event.sessionInstanceId !== session.instanceId
        || event.sessionTurnGeneration !== reservation.generation) return;
    }
    const terminalError = isTerminalAgentErrorEvent(event);
    const preceding = turn.precedingTurn;
    if (
      preceding && this.listenerSessions.get(sessionId) === preceding.session
      && event.sessionTurnGeneration === preceding.generation
      && !terminalError
    ) {
      if (event.type === 'done' && !isTurnContinuationBoundaryEvent(event)) {
        this.scheduleContinuation(sessionId);
      }
      return;
    }
    if (event.turnOrigin?.kind === 'goal' && (terminalError ||
      (event.type === 'done' && phase !== 'segment' && !isTurnContinuationBoundaryEvent(event)))) {
      this.goalTurnsInFlight.delete(sessionId);
    }
    if (turn.terminalSubmitted || turn.finalized) {
      countTailUsage(turn, event);
      return;
    }

    switch (event.type) {
      case 'text': {
        const d = event.data as { text?: string; isFinal?: boolean } | null;
        if (d && typeof d.text === 'string') {
          if (d.isFinal) turn.text = d.text;
          else turn.text += d.text;
          if (d.text.trim()) this.networkOutageState.delete(sessionId);
        }
        return;
      }
      case 'tool_use': {
        turn.sawToolUse = true;
        this.networkOutageState.delete(sessionId);
        return;
      }
      case 'status': {
        if (turn.countedSegment && event.sessionTurnGeneration === turn.countedSegment.turnGeneration
          && !isTurnContinuationBoundaryEvent(event)) return;
        countStatusUsage(turn, event);
        return;
      }
      case 'done': {
        if (isTurnContinuationBoundaryEvent(event)) return;
        countNativeUsage(turn, event, phase);
        if (phase === 'segment') {
          if (turn.tokensThisTurn > turn.continuationTokens) {
            turn.countedSegment = { turnGeneration: event.sessionTurnGeneration };
          }
          turn.continuationTokens = turn.tokensThisTurn;
          return;
        }
        this.settleTerminal(sessionId, turn, event, false);
        return;
      }
      default: {
        if (terminalError) {
          countNativeUsage(turn, event);
          this.settleTerminal(sessionId, turn, event, true);
        }
        return;
      }
    }
  }

  private settleTerminal(sessionId: string, turn: TurnAccumulator, event: AgentEvent, errored: boolean): void {
    const generation = turn.generation;
    const reservation = turn.reservation;
    const sleepInterrupted = errored && this.deps.sleepGate?.isHeld() === true;
    turn.terminalSubmitted = true;
    turn.usageTail = {
      turnGeneration: event.sessionTurnGeneration,
      awaitsDone: errored && nativeTurnTokens(event) === null,
    };
    const settle = async (editing: TurnAccumulator['editing']) => {
      if (this.turns.get(sessionId) === turn && turn.generation === generation && turn.reservation === reservation) {
        await this.finalizeTurn(sessionId, { event, errored, sleepInterrupted, editing });
      }
    };
    const submit = () => {
      const completion = Promise.withResolvers<void>();
      turn.terminalRevision = (turn.terminalRevision ?? 0) + 1;
      turn.editTerminal = completion.promise;
      const clear = () => {
        if (turn.editTerminal === completion.promise) turn.editTerminal = undefined;
      };
      void completion.promise.then(clear, clear);
      const finish = async () => {
        try {
          const editing = turn.editing;
          if (editing?.generation === generation) await editing.gate.done(() => settle(editing));
          else await settle(undefined);
          completion.resolve();
        } catch (error) {
          completion.reject(error);
          throw error;
        }
      };
      if (reservation && this.deps.afterTurnPersistence) this.deps.afterTurnPersistence(reservation, finish);
      else void finish().catch(error => this.deps.logger.error('[goal] terminal settlement failed', { error: String(error) }));
    };
    const pending = this.acceptingGoals.get(sessionId);
    if (pending) pending.terminal ??= submit;
    else submit();
  }

  private async finalizeTurn(sessionId: string, settlement: GoalTurnSettlement): Promise<void> {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.cancelled || turn.finalized) return;
    turn.finalized = true;
    const acpUsage = pluginEngineTurnTokens(settlement.event.data);
    if (acpUsage !== null) turn.tokensThisTurn = turn.continuationTokens + acpUsage;
    await this.settleFinalizedTurn(sessionId, turn, settlement);
  }

  private async settleFinalizedTurn(
    sessionId: string, turn: TurnAccumulator, settlement: GoalTurnSettlement,
  ): Promise<void> {
    const { event, errored, sleepInterrupted } = settlement;
    const origin = event.turnOrigin?.kind === 'goal' ? 'goal' : 'other';
    const generation = turn.generation;
    const isCurrentTurn = (): boolean =>
      this.turns.get(sessionId) === turn && turn.generation === generation;

    const settleAfterLateEdit = (): Promise<void> | undefined => {
      const editing = turn.editing;
      if (errored || origin !== 'goal' || editing?.generation !== generation || editing === settlement.editing) return;
      settlement.editing = editing;
      return editing.gate.done(async () => {
        if (isCurrentTurn()) await this.settleFinalizedTurn(sessionId, turn, settlement);
      });
    };

    const state = await this.deps.storage.get(sessionId);
    if (!isCurrentTurn()) return;
    const afterRead = settleAfterLateEdit();
    if (afterRead) return afterRead;
    if (!state) {
      this.stopSession(sessionId);
      return;
    }
    if (state.status !== 'active') {
      this.resetTurn(sessionId);
      this.stopSession(sessionId);
      return;
    }

    const errorMessage = errored ? extractErrorMessage(event.data) : undefined;
    const errorReason = errored ? extractErrorReason(event.data) : undefined;
    const heldForSleep = errored && (classifyTurnNetworkOutage(event.data) || classifyTurnOverload(event.data)) &&
      (sleepInterrupted
        ? await this.isLocalSleepExecution(sessionId)
        : await this.isSleepHeldFor(sessionId));
    if (!isCurrentTurn()) return;
    const isOverloadTurn = errored && !heldForSleep && classifyTurnOverload(event.data);
    const isUsageLimitTurn = errored && !heldForSleep && !isOverloadTurn && classifyTurnUsageLimit(event.data);
    const isNetworkOutageTurn =
      heldForSleep || (errored && !isOverloadTurn && !isUsageLimitTurn && classifyTurnNetworkOutage(event.data));
    if (!isOverloadTurn) {
      this.consecutiveOverloadTurns.delete(sessionId);
    }
    if (!isNetworkOutageTurn) {
      this.networkOutageState.delete(sessionId);
    }
    const overloadStreak = isOverloadTurn
      ? (this.consecutiveOverloadTurns.get(sessionId) ?? 0) + 1
      : 0;
    if (isOverloadTurn) this.consecutiveOverloadTurns.set(sessionId, overloadStreak);
    const overloadBudgetExhausted = overloadStreak >= MAX_CONSECUTIVE_OVERLOAD_TURNS;
    if (overloadBudgetExhausted) {
      this.deps.logger.warn('[goal] consecutive overload turns exhausted — stopping auto-resume', {
        sessionId,
        overloadStreak,
        max: MAX_CONSECUTIVE_OVERLOAD_TURNS,
      });
    }
    let networkOutageResetAt: number | null = null;
    let networkOutageExhausted = false;
    let networkOutageTrack: { firstFailedAt: number | null; onlineAttempts: number } | null = null;
    if (isNetworkOutageTurn) {
      const now = this.now();
      const prevNet = this.networkOutageState.get(sessionId);
      const sawProgress = Boolean(turn?.sawToolUse || turn?.text.trim());
      const firstFailedAt = sawProgress ? now : prevNet?.firstFailedAt ?? state.networkFirstFailedAt ?? now;
      const onlineAttempts = sawProgress
        ? 0
        : prevNet?.onlineAttempts ?? Math.max(0, state.networkOnlineAttempts ?? 0);
      const step = prevNet ? prevNet.step : 0;
      if (
        !heldForSleep && (now - firstFailedAt >= GOAL_NETWORK_RECOVERY_MAX_WAIT_MS ||
        onlineAttempts >= GOAL_NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS)
      ) {
        networkOutageExhausted = true;
        this.networkOutageState.delete(sessionId);
        this.deps.logger.warn('[goal] network-outage recovery exhausted — stopping auto-resume', {
          sessionId,
          onlineAttempts,
          elapsedMs: now - firstFailedAt,
        });
      } else {
        const delay =
          GOAL_NETWORK_RECOVERY_BACKOFF_MS[
            Math.min(step, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1)
          ];
        const outageStart = heldForSleep ? null : firstFailedAt;
        this.networkOutageState.set(sessionId, {
          firstFailedAt: outageStart,
          step: Math.min(step + 1, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1),
          onlineAttempts,
        });
        networkOutageTrack = { firstFailedAt: outageStart, onlineAttempts };
        networkOutageResetAt = now + delay;
      }
    }
    const parsedVerdict = origin === 'goal' ? parseVerdict(turn?.text ?? '') : null;
    const objectiveReplaced =
      origin === 'goal' &&
      !errored &&
      turn.objectiveEditEpoch > (turn.dispatchedObjectiveEditEpoch ?? 0) &&
      (turn.dispatchedObjective === undefined || turn.dispatchedObjective !== state.objective);
    const outcome: TurnOutcome = {
      origin,
      sawToolUse: objectiveReplaced ? true : (turn?.sawToolUse ?? false),
      tokensThisTurn: turn?.tokensThisTurn ?? 0,
      verdict: objectiveReplaced ? { status: 'continue', reason: '' } : parsedVerdict,
      errored,
      errorMessage,
      errorReason,
      errorData: errored ? event.data : undefined,
      ...(errored && isOverloadTurn
        ? overloadBudgetExhausted
          ? {}
          : { errorKind: 'overload' as const }
        : isUsageLimitTurn
          ? { errorKind: 'usage_limit' as const }
          : isNetworkOutageTurn && !networkOutageExhausted
            ? { errorKind: 'network' as const }
            : {}),
    };
    const decision = decideNextGoalState(
      {
        status: state.status,
        turnsUsed: state.turnsUsed,
        tokensUsed: state.tokensUsed,
        noProgressStreak: state.noProgressStreak,
        budgetTokens: state.budgetTokens,
        maxTurns: state.maxTurns,
        noProgressLimit: state.noProgressLimit,
      },
      outcome,
    );

    if (decision.status === 'complete') {
      const elapsedMs = Math.max(0, this.now() - state.startedAt);
      await this.trackCompletion(
        turn,
        (async () => {
          if (this.disposed) return;
          if (this.deps.persistGoalCompletion) {
            try {
              await this.deps.persistGoalCompletion(sessionId, {
                turnsUsed: decision.turnsUsed,
                tokensUsed: decision.tokensUsed,
                elapsedMs,
                reason: decision.lastReason,
              });
            } catch (e) {
              this.deps.logger.warn('[goal] persistGoalCompletion failed', { sessionId, error: String(e) });
            }
          }
          if (this.disposed) return;
          await this.deps.storage.clear(sessionId);
          if (this.disposed || this.disposing) return;
          this.deps.emitStatus({ sessionId, goal: null });
          this.deps.onGoalStopped?.(sessionId, this.now());
        })(),
      );
      if (isCurrentTurn()) this.stopSession(sessionId);
      return;
    }

    let status = decision.status;
    let lastReason = decision.lastReason;
    let shouldFire = decision.shouldFire;
    let usageResetAt: number | null = null;
    const reportedResetAt =
      outcome.errorKind === 'usage_limit' ? readStructuredUsageResetAt(event.data) : null;
    if (status === 'usageLimited' && outcome.errorKind === 'overload') {
      usageResetAt = this.now() + OVERLOAD_RESUME_DELAY_MS;
      shouldFire = false;
    } else if (status === 'usageLimited' && outcome.errorKind === 'network') {
      usageResetAt = networkOutageResetAt;
      shouldFire = false;
    } else if (status === 'usageLimited' && reportedResetAt != null) {
      usageResetAt = reportedResetAt;
      shouldFire = false;
    } else if (status === 'usageLimited' || shouldFire) {
      const limit = settlement.accountLimit !== undefined ? settlement.accountLimit : this.deps.getAccountLimit
        ? await this.deps
            .getAccountLimit(
              event.source ?? this.listenerSessions.get(sessionId)?.agentKind ?? state.agentKind,
              sessionId,
              status === 'usageLimited' && outcome.errorKind === 'usage_limit' ? event.data : undefined,
            )
            .catch(() => null)
        : null;
      if (!isCurrentTurn()) return;
      settlement.accountLimit = limit;
      const afterLimit = settleAfterLateEdit();
      if (afterLimit) return afterLimit;
      if (status === 'usageLimited') {
        usageResetAt = limit?.limited ? limit.resetAtMs : null;
        shouldFire = false;
      } else if (limit?.limited) {
        status = 'usageLimited';
        lastReason = 'usage limit reached';
        usageResetAt = limit.resetAtMs;
        shouldFire = false;
      }
    }

    if (
      status === 'usageLimited' &&
      outcome.errorKind !== 'overload' &&
      usageResetAt !== null &&
      this.deps.isSessionShared?.(sessionId)
    ) {
      usageResetAt = null;
    }

    let switchedByModelGroup = false;
    if (!heldForSleep && errorReason !== ACP_ACTION_REQUIRED_REASON && errorReason !== ACP_POLICY_REFUSAL_REASON &&
      (status === 'usageLimited' || (status === 'blocked' && outcome.errored)) &&
      this.deps.tryModelGroupRecovery) {
      const sleepGate = this.deps.sleepGate;
      while (sleepGate?.isHeld() && await this.isSleepHeldFor(sessionId)) {
        if (!isCurrentTurn()) return;
        await new Promise<void>(resolve => {
          const finishWait = () => {
            unsubscribe();
            turn.cancelModelRecoveryWakeWait = undefined;
            resolve();
          };
          const unsubscribe = sleepGate.subscribeAwake(finishWait);
          turn.cancelModelRecoveryWakeWait = finishWait;
          if (!sleepGate.isHeld()) finishWait();
        });
        if (!isCurrentTurn()) return;
      }
      if (!isCurrentTurn()) return;
      const recovered = settlement.modelGroupRecovered ?? await this.deps
        .tryModelGroupRecovery(sessionId, {
          message: lastReason ?? undefined,
          errorKind: outcome.errorKind,
          usageLimit: status === 'usageLimited',
          reason: outcome.errorReason ?? undefined,
          errorData: outcome.errorData,
        })
        .catch(() => false);
      if (!isCurrentTurn()) return;
      settlement.modelGroupRecovered = recovered;
      const afterRecovery = settleAfterLateEdit();
      if (afterRecovery) return afterRecovery;
      if (recovered) {
        switchedByModelGroup = true;
        status = 'active';
        shouldFire = true;
        usageResetAt = null;
        lastReason = 'model group switched source';
      }
    }

    const refined = outcome.verdict?.refinedObjective?.trim();
    const objectiveRewrite =
      shouldFire && refined && refined !== state.objective && !this.clarificationApplied.has(sessionId)
        ? refined
        : null;

    const waitingEntry =
      !shouldFire && status === 'active' && outcome.verdict?.status === 'waiting';
    if (waitingEntry) this.waitingSessions.set(sessionId, { sinceMs: this.now() });
    if (!isCurrentTurn()) return;
    let updated: GoalState | null;
    try {
      updated = await this.trackPersistence(
        turn,
        this.deps.storage.update(sessionId, {
          ...(status === 'active' ? {} : { status }),
          lastReason,
          turnsUsed: decision.turnsUsed,
          tokensUsed: decision.tokensUsed,
          noProgressStreak: switchedByModelGroup ? 0 : decision.noProgressStreak,
          usageResetAt: status === 'usageLimited' ? usageResetAt : null,
          networkFirstFailedAt:
            status === 'usageLimited' && lastReason === NETWORK_OUTAGE_LAST_REASON
              ? networkOutageTrack?.firstFailedAt ?? null
              : null,
          networkOnlineAttempts:
            status === 'usageLimited' && lastReason === NETWORK_OUTAGE_LAST_REASON
              ? networkOutageTrack?.onlineAttempts ?? 0
              : 0,
          ...(objectiveRewrite ? { objective: objectiveRewrite } : {}),
          updatedAt: this.now(),
        }),
        async (persisted) => {
          if (objectiveRewrite && persisted) {
            await this.deps.persistUserMessage?.(sessionId, objectiveRewrite, {
              goalObjective: { updated: true },
            });
          }
        },
      );
    } catch (error) {
      this.deps.logger.error('[goal] failed to persist goal turn state', {
        sessionId,
        waiting: waitingEntry,
        error: String(error),
      });
      if (!this.deps.afterTurnPersistence && isCurrentTurn()) {
        this.resetTurn(sessionId);
        if (waitingEntry && this.waitingSessions.has(sessionId)) {
          this.scheduleContinuation(sessionId, this.waitingRecheckMs);
        }
      }
      throw error;
    }
    if (!isCurrentTurn()) return;
    if (updated) this.emit(updated, state.status);

    this.resetTurn(sessionId);

    if (shouldFire && updated?.status === 'active') {
      const firing = origin === 'other' ? this.firing.get(sessionId) : undefined;
      if (firing && !firing.sendStarted) {
        firing.continueAfterOrdinaryTurn = true;
      } else {
        this.scheduleContinuation(sessionId);
      }
    } else if (waitingEntry) {
      if (this.waitingSessions.has(sessionId)) {
        this.scheduleContinuation(sessionId, this.waitingRecheckMs);
      }
    } else {
      this.stopSession(sessionId);
      if (status === 'usageLimited') this.scheduleUsageResume(sessionId, usageResetAt);
    }
  }

  private async deferNetworkOutageDispatchFailure(
    sessionId: string,
    state: GoalState,
    boundary: TurnAccumulator,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!isCurrent()) return true;
    const now = this.now();
    const prevNet = this.networkOutageState.get(sessionId);
    const firstFailedAt = prevNet?.firstFailedAt
      ?? state.networkFirstFailedAt
      ?? now;
    const onlineAttempts = prevNet?.onlineAttempts
      ?? Math.max(0, state.networkOnlineAttempts ?? 0);
    const step = prevNet ? prevNet.step : 0;
    if (
      now - firstFailedAt >= GOAL_NETWORK_RECOVERY_MAX_WAIT_MS ||
      onlineAttempts >= GOAL_NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS
    ) {
      this.networkOutageState.delete(sessionId);
      return false;
    }
    const delay =
      GOAL_NETWORK_RECOVERY_BACKOFF_MS[
        Math.min(step, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1)
      ];
    this.networkOutageState.set(sessionId, {
      firstFailedAt,
      step: Math.min(step + 1, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1),
      onlineAttempts,
    });
    const usageResetAt = now + delay;
    try {
      const updated = await this.trackPersistence(
        boundary,
        this.deps.storage.update(sessionId, {
          status: 'usageLimited',
          lastReason: NETWORK_OUTAGE_LAST_REASON,
          usageResetAt,
          networkFirstFailedAt: firstFailedAt,
          networkOnlineAttempts: onlineAttempts,
          updatedAt: now,
        }),
      );
      if (!isCurrent()) return true;
      if (updated) this.emit(updated, 'active');
    } catch (persistError) {
      this.deps.logger.error('[goal] failed to persist network-outage wait', {
        sessionId,
        error: String(persistError),
      });
      return false;
    }
    if (isCurrent()) {
      this.stopSession(sessionId);
      this.scheduleUsageResume(sessionId, usageResetAt);
    }
    return true;
  }

  private async blockDispatchFailure(
    sessionId: string,
    boundary: TurnAccumulator,
    lastReason: string,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!isCurrent()) return true;
    try {
      const blocked = await this.trackPersistence(
        boundary,
        this.deps.storage.update(sessionId, {
          status: 'blocked',
          lastReason,
          networkFirstFailedAt: null,
          networkOnlineAttempts: 0,
          updatedAt: this.now(),
        }),
      );
      if (!isCurrent()) return true;
      if (blocked) this.emit(blocked, 'active');
    } catch (persistError) {
      this.deps.logger.error('[goal] failed to persist dispatch failure', {
        sessionId,
        error: String(persistError),
      });
      if (isCurrent()) {
        const failClosedBoundary = freshTurn(
          true,
          boundary.pendingPersistence,
          boundary.pendingCompletion,
        );
        this.stopSession(sessionId);
        this.turns.set(sessionId, failClosedBoundary);
        this.unpersistedDispatchFailures.set(sessionId, {
          boundary: failClosedBoundary,
          lastReason,
        });
      }
      return false;
    }
    if (isCurrent()) this.stopSession(sessionId);
    return true;
  }

  private scheduleContinuation(sessionId: string, minimumDelayMs = 0): void {
    if (this.disposed) return;
    const existing = this.timers.get(sessionId);
    if (existing) clearTimeout(existing);
    const rejectionRetry = this.dispatchRejectionRetries.get(sessionId);
    const delayMs = Math.max(
      minimumDelayMs,
      rejectionRetry ? Math.max(this.debounceMs, rejectionRetry.retryNotBefore - this.now()) : this.debounceMs,
    );
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      const turn = this.turns.get(sessionId);
      const fire = async () => {
        if (turn?.editing && turn.pendingPersistence) {
          await this.awaitPendingPersistence(turn);
          if (this.turns.get(sessionId) !== turn || this.timers.has(sessionId)) return;
        }
        return this.fireTurn(sessionId);
      };
      void fire().catch((error) => {
        this.deps.logger.warn('[goal] detached continuation fire failed', {
          sessionId,
          error: String(error),
        });
      });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(sessionId, timer);
  }

  private deferManualResumeUntilIdle(
    sessionId: string,
    boundary: TurnAccumulator,
    state: Pick<GoalState, 'status' | 'usageResetAt'>,
  ): void {
    if (this.turns.get(sessionId) !== boundary) return;
    let deferredBoundary = boundary;
    if (!boundary.cancelled) {
      deferredBoundary = freshTurn(
        true,
        boundary.pendingPersistence,
        boundary.pendingCompletion,
      );
      this.stopSession(sessionId);
      this.turns.set(sessionId, deferredBoundary);
    }
    this.deferredManualResumes.add(sessionId);
    this.deferredManualResumeContexts.set(sessionId, {
      boundary: deferredBoundary,
      usageResetAt: state.status === 'usageLimited' ? state.usageResetAt : null,
    });
    if (!this.isBusy(sessionId)) this.scheduleDeferredManualResume(sessionId);
  }

  private rebindDeferredManualResumeBoundary(
    sessionId: string,
    boundary: TurnAccumulator,
  ): void {
    const context = this.deferredManualResumeContexts.get(sessionId);
    if (!context) return;
    this.deferredManualResumeContexts.set(sessionId, { ...context, boundary });
  }

  private claimDeferredManualResume(sessionId: string, boundary: TurnAccumulator): void {
    if (!this.deferredManualResumeContexts.has(sessionId)) return;
    this.clearDeferredManualResumeRetry(sessionId);
    this.rebindDeferredManualResumeBoundary(sessionId, boundary);
  }

  private completeDeferredManualResume(sessionId: string): void {
    this.clearDeferredManualResumeRetry(sessionId);
    this.deferredManualResumeContexts.delete(sessionId);
  }

  private clearDeferredManualResumeRetry(sessionId: string): void {
    this.deferredManualResumes.delete(sessionId);
    const timer = this.deferredManualResumeTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.deferredManualResumeTimers.delete(sessionId);
  }

  private scheduleDeferredManualResume(sessionId: string): void {
    if (this.disposed) return;
    if (!this.deferredManualResumes.has(sessionId)) return;
    const existing = this.deferredManualResumeTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.deferredManualResumeTimers.delete(sessionId);
      if (!this.deferredManualResumes.has(sessionId)) return;
      void this.resumeGoal(sessionId).catch((error) => {
        this.deps.logger.warn('[goal] deferred manual resume failed', {
          sessionId,
          error: String(error),
        });
      });
    }, this.debounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.deferredManualResumeTimers.set(sessionId, timer);
  }

  async resumeRestoredQuota(matches: (sessionId: string) => Promise<boolean>): Promise<void> {
    for (const [sessionId, timer] of [...this.usageResumeTimers]) {
      const state = await this.deps.storage.get(sessionId).catch(() => null);
      if (
        state?.status !== 'usageLimited' ||
        state.lastReason === OVERLOAD_LAST_REASON ||
        state.lastReason === NETWORK_OUTAGE_LAST_REASON
      ) {
        continue;
      }
      if (!await matches(sessionId) || this.usageResumeTimers.get(sessionId) !== timer) continue;
      clearTimeout(timer);
      await this.autoResumeFromUsageLimit(sessionId);
    }
  }

  async notifyConnectivityRecovered(): Promise<void> {
    if (this.disposed || this.disposing || this.usageResumeTimers.size === 0) return;
    const pendingSessionIds = [...this.usageResumeTimers.keys()];
    const targets: string[] = [];
    for (const sessionId of pendingSessionIds) {
      const state = await this.deps.storage.get(sessionId).catch(() => null);
      if (this.disposed || this.disposing) return;
      if (
        this.usageResumeTimers.has(sessionId) &&
        state?.status === 'usageLimited' &&
        state.lastReason === NETWORK_OUTAGE_LAST_REASON &&
        !await this.isSleepHeldFor(sessionId)
      ) {
        targets.push(sessionId);
      }
    }
    targets.forEach((sessionId, index) => {
      if (!this.usageResumeTimers.has(sessionId)) return;
      const existing = this.networkOutageState.get(sessionId);
      if (existing) {
        this.networkOutageState.set(sessionId, { ...existing, step: 0 });
      }
      const staggerMs = 1_500 + Math.min(index * 1_500, 30_000);
      this.scheduleUsageResume(sessionId, this.now() + staggerMs);
    });
  }

  private scheduleUsageResume(sessionId: string, resetAtMs: number | null): void {
    this.cancelUsageResume(sessionId);
    if (this.disposed) return;
    if (resetAtMs == null) return;
    const delay = Math.min(Math.max(0, resetAtMs - this.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      if (resetAtMs > this.now()) {
        this.scheduleUsageResume(sessionId, resetAtMs);
        return;
      }
      void this.autoResumeFromUsageLimit(sessionId).catch((error) => {
        this.deps.logger.warn('[goal] detached usage resume failed', {
          sessionId,
          error: String(error),
        });
      });
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    this.usageResumeTimers.set(sessionId, timer);
  }

  private cancelUsageResume(sessionId: string): void {
    const t = this.usageResumeTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.usageResumeTimers.delete(sessionId);
    }
  }

  private isLocalSleepExecution(sessionId: string): boolean | Promise<boolean> {
    return this.deps.isLocalSleepExecution?.(sessionId) ?? true;
  }

  private async isSleepHeldFor(sessionId: string): Promise<boolean> {
    const gate = this.deps.sleepGate;
    return gate?.isHeld() === true && await this.isLocalSleepExecution(sessionId) && gate.isHeld();
  }

  private async readNetworkOutageStart(state: GoalState, now: number): Promise<number | null> {
    if (state.networkFirstFailedAt != null) return state.networkFirstFailedAt;
    if (this.deps.sleepGate?.isEnforcing?.() && await this.isLocalSleepExecution(state.sessionId)) return null;
    return Number.isFinite(state.updatedAt) && state.updatedAt > 0 ? state.updatedAt : now;
  }

  private async retryUsageResumeLaunch(
    sessionId: string,
    state: GoalState,
    boundary: TurnAccumulator,
    noticePosted: boolean,
  ): Promise<void> {
    const isCurrent = (): boolean =>
      !this.disposed && !this.disposing && this.turns.get(sessionId) === boundary;
    if (!isCurrent() || state.status !== 'usageLimited') return;
    const previous = this.usageResumeLaunchRetries.get(sessionId);
    const attempts = previous?.attempts ?? 0;
    const now = this.now();
    if (attempts >= GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS.length) {
      this.usageResumeLaunchRetries.delete(sessionId);
      this.networkOutageState.delete(sessionId);
      this.deps.logger.warn('[goal] auto resume launch retries exhausted', { sessionId, attempts });
      try {
        const blocked = await this.trackPersistence(
          boundary,
          this.deps.storage.update(sessionId, {
            status: 'blocked',
            lastReason: 'turn dispatch failed: unable to restore the agent session',
            usageResetAt: null,
            networkFirstFailedAt: null,
            networkOnlineAttempts: 0,
            updatedAt: now,
          }),
        );
        if (isCurrent() && blocked) this.emit(blocked, 'usageLimited');
      } catch (error) {
        this.deps.logger.error('[goal] failed to persist exhausted auto resume', {
          sessionId,
          error: String(error),
        });
      }
      return;
    }
    const nextResetAt = now + GOAL_RESUME_LAUNCH_RETRY_BACKOFF_MS[attempts];
    this.usageResumeLaunchRetries.set(sessionId, {
      attempts: attempts + 1,
      noticePosted: noticePosted || previous?.noticePosted === true,
    });
    const rescheduled = await this.trackPersistence(
      boundary,
      this.deps.storage.update(sessionId, { usageResetAt: nextResetAt }),
    ).catch(() => null);
    if (!isCurrent()) return;
    if (rescheduled) this.emit(rescheduled, 'usageLimited');
    this.scheduleUsageResume(sessionId, nextResetAt);
  }

  private async autoResumeFromUsageLimit(sessionId: string): Promise<void> {
    this.usageResumeTimers.delete(sessionId);
    if (this.disposed || this.disposing) return;
    const boundary = this.turns.get(sessionId);
    if (boundary) {
      boundary.usageResumeDue = true;
      return;
    }
    const lifecycleBoundary = freshTurn();
    this.turns.set(sessionId, lifecycleBoundary);
    const isCurrent = (): boolean => this.turns.get(sessionId) === lifecycleBoundary;

    try {
      const sleepHeld = await this.isSleepHeldFor(sessionId);
      if (!isCurrent()) return;
      if (sleepHeld) { this.scheduleUsageResume(sessionId, this.now() + 1_500); return; }
      const state = await this.deps.storage.get(sessionId).catch(() => null);
      if (!isCurrent()) return;
      if (!state || state.status !== 'usageLimited') return;
      const heldAfterLoad = await this.isSleepHeldFor(sessionId);
      if (!isCurrent()) return;
      if (heldAfterLoad) { this.scheduleUsageResume(sessionId, this.now() + 1_500); return; }
      if (state.lastReason !== OVERLOAD_LAST_REASON && this.deps.isSessionShared?.(sessionId)) {
        this.deps.logger.info('[goal] skipped usage auto resume — task is shared', { sessionId });
        return;
      }
      let networkOutageTrack: { firstFailedAt: number; step: number; onlineAttempts: number } | null = null;
      const rescheduleNetworkOutage = async (
        track: { firstFailedAt: number; step: number; onlineAttempts: number },
      ): Promise<void> => {
        const delay =
          GOAL_NETWORK_RECOVERY_BACKOFF_MS[
            Math.min(track.step, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1)
          ];
        this.networkOutageState.set(sessionId, {
          ...track,
          step: Math.min(track.step + 1, GOAL_NETWORK_RECOVERY_BACKOFF_MS.length - 1),
        });
        const nextResetAt = this.now() + delay;
        const rescheduled = await this.deps.storage
          .update(sessionId, {
            usageResetAt: nextResetAt,
            networkFirstFailedAt: track.firstFailedAt,
            networkOnlineAttempts: track.onlineAttempts,
          })
          .catch(() => null);
        if (isCurrent()) {
          if (rescheduled) this.emit(rescheduled, 'usageLimited');
          this.scheduleUsageResume(sessionId, nextResetAt);
        }
      };
      if (state.lastReason === NETWORK_OUTAGE_LAST_REASON) {
        const now = this.now();
        const previous = this.networkOutageState.get(sessionId);
        const firstFailedAt = previous ? previous.firstFailedAt : await this.readNetworkOutageStart(state, now);
        if (!isCurrent()) return;
        networkOutageTrack = {
          firstFailedAt: firstFailedAt ?? now,
          step: previous?.step ?? 0,
          onlineAttempts: previous?.onlineAttempts ?? Math.max(0, state.networkOnlineAttempts ?? 0),
        };
        if (now - networkOutageTrack.firstFailedAt >= GOAL_NETWORK_RECOVERY_MAX_WAIT_MS) {
          this.networkOutageState.delete(sessionId);
          const blocked = await this.deps.storage.update(sessionId, {
            status: 'blocked',
            lastReason: 'network unavailable (24h wait expired)',
            usageResetAt: null,
            networkFirstFailedAt: null,
            networkOnlineAttempts: 0,
            updatedAt: now,
          });
          if (isCurrent() && blocked) this.emit(blocked, 'usageLimited');
          return;
        }
        if (this.deps.probeConnectivity) {
          const online = await this.deps.probeConnectivity().catch(() => false);
          if (!isCurrent()) return;
          if (!online) {
            await rescheduleNetworkOutage(networkOutageTrack);
            return;
          }
        }
      }
      const budgetAlreadyExhausted = exceedsGoalBudget(state);
      const liveSession = budgetAlreadyExhausted
        ? null
        : await this.deps.ensureSession(sessionId).catch(() => null);
      if (!isCurrent()) return;
      if (!budgetAlreadyExhausted && !liveSession) {
        this.deps.logger.warn('[goal] skipped auto resume — no live session; staying usageLimited', {
          sessionId,
          lastReason: state.lastReason ?? null,
        });
        if (networkOutageTrack) {
          await rescheduleNetworkOutage(networkOutageTrack);
        } else {
          await this.retryUsageResumeLaunch(sessionId, state, lifecycleBoundary, false);
        }
        return;
      }
      const heldBeforeResume = await this.isSleepHeldFor(sessionId);
      if (!isCurrent()) return;
      if (heldBeforeResume) { this.scheduleUsageResume(sessionId, this.now() + 1_500); return; }
      if (networkOutageTrack) {
        const nextTrack = {
          ...networkOutageTrack,
          step: 0,
          onlineAttempts: networkOutageTrack.onlineAttempts + 1,
        };
        this.networkOutageState.set(sessionId, nextTrack);
        await this.trackPersistence(
          lifecycleBoundary,
          this.deps.storage.update(sessionId, {
            networkFirstFailedAt: nextTrack.firstFailedAt,
            networkOnlineAttempts: nextTrack.onlineAttempts,
          }),
        );
        if (!isCurrent()) return;
      }
      if (
        this.deps.persistGoalNotice &&
        !budgetAlreadyExhausted &&
        !this.usageResumeLaunchRetries.get(sessionId)?.noticePosted
      ) {
        const noticeKind =
          state.lastReason === OVERLOAD_LAST_REASON
            ? 'capacity-resumed'
            : state.lastReason === NETWORK_OUTAGE_LAST_REASON
              ? 'network-resumed'
              : 'usage-resumed';
        try {
          await this.deps.persistGoalNotice(sessionId, noticeKind);
        } catch (e) {
          this.deps.logger.warn('[goal] persistGoalNotice failed', { sessionId, error: String(e) });
        }
        if (!isCurrent()) return;
      } else if (budgetAlreadyExhausted) {
        this.deps.logger.info('[goal] skipped resume notice — budget already exhausted', {
          sessionId,
        });
      }
      await this.resumeGoal(sessionId, { auto: true });
    } finally {
      if (isCurrent()) this.turns.delete(sessionId);
    }
  }

  private async fireTurn(
    sessionId: string,
    opts?: {
      throwOnRestoreFailure?: boolean;
      throwOnUnpersistedRestoreFailure?: boolean;
      first?: { state: GoalState; signal: AbortSignal; expected?: GoalState | null; publishTerminal: () => void };
    },
  ): Promise<true | void> {
    if (this.disposed) return;
    const lifecycleBoundary = this.turns.get(sessionId);
    if (!lifecycleBoundary || lifecycleBoundary.cancelled || lifecycleBoundary.finalized) return;
    const lifecycleGeneration = lifecycleBoundary.generation;
    const lifecycleRejectionRetryEpoch = lifecycleBoundary.rejectionRetryEpoch;
    const isCurrentLifecycle = (): boolean =>
      this.turns.get(sessionId) === lifecycleBoundary &&
      lifecycleBoundary.generation === lifecycleGeneration &&
      lifecycleBoundary.rejectionRetryEpoch === lifecycleRejectionRetryEpoch &&
      !lifecycleBoundary.finalized;
    if (!opts?.first && await this.isSleepHeldFor(sessionId)) {
      if (isCurrentLifecycle()) this.scheduleContinuation(sessionId, 1_500);
      return;
    }
    if (!isCurrentLifecycle()) return;
    const readObjectiveEditEpoch = lifecycleBoundary.objectiveEditEpoch;
    let state: GoalState | null;
    try {
      state = opts?.first?.state ?? await this.deps.storage.get(sessionId);
    } catch (error) {
      this.deps.logger.warn('[goal] fireTurn preflight state read failed', {
        sessionId,
        error: String(error),
      });
      const persisted = await this.blockDispatchFailure(
        sessionId,
        lifecycleBoundary,
        'turn dispatch failed: unable to read Goal state',
        isCurrentLifecycle,
      );
      if (!persisted && opts?.throwOnUnpersistedRestoreFailure) throw error;
      return;
    }
    if (
      !state ||
      state.status !== 'active' ||
      !isCurrentLifecycle()
    ) return;
    if (exceedsGoalBudget(state)) {
      if (opts?.first) return;
      const limited = await this.trackPersistence(
        lifecycleBoundary,
        this.deps.storage.update(sessionId, {
          status: 'budgetLimited',
          lastReason: 'budget limit reached',
          updatedAt: this.now(),
        }),
      );
      if (!isCurrentLifecycle()) return;
      this.stopSession(sessionId);
      if (limited) this.emit(limited, state.status);
      return;
    }
    const rejectionRetry = this.dispatchRejectionRetries.get(sessionId);
    if (
      rejectionRetry &&
      Math.max(0, this.now() - rejectionRetry.firstRejectedAt) >=
        DISPATCH_REJECTION_MAX_WINDOW_MS
    ) {
      this.deps.logger.warn('[goal] provider rejection retry window expired', {
        sessionId,
        attempts: rejectionRetry.attempts,
      });
      await this.blockDispatchFailure(
        sessionId,
        lifecycleBoundary,
        DISPATCH_REJECTION_BLOCK_REASON,
        isCurrentLifecycle,
      );
      return;
    }
    if (this.firing.has(sessionId)) return;
    if (this.waitingSessions.delete(sessionId)) this.emit(state);
    try {
      if (this.deps.ensureInputReady && !await this.deps.ensureInputReady(sessionId)) return;
    } catch (error) {
      if (opts?.first) throw error;
      if (!isCurrentLifecycle()) return;
      const persisted = await this.blockDispatchFailure(
        sessionId, lifecycleBoundary,
        'turn dispatch failed: unable to restore input queue', isCurrentLifecycle,
      );
      if (opts?.throwOnRestoreFailure || (!persisted && opts?.throwOnUnpersistedRestoreFailure)) throw error;
      return;
    }
    if (!isCurrentLifecycle()) return;
    if (!opts?.first && await this.isSleepHeldFor(sessionId)) {
      if (isCurrentLifecycle()) this.scheduleContinuation(sessionId, 1_500);
      return;
    }
    if (!isCurrentLifecycle()) return;
    const kind: 'first' | 'continuation' = state.turnsUsed === 0 ? 'first' : 'continuation';
    if (this.isBusy(sessionId)) {
      this.deps.logger.info('[goal] session busy, retry fire soon', { sessionId, kind });
      if (!opts?.first) this.scheduleContinuation(sessionId);
      return;
    }
    const firingOwner = { sendStarted: false, continueAfterOrdinaryTurn: false };
    this.firing.set(sessionId, firingOwner);
    const dispatchAbortController = new AbortController();
    this.goalDispatchAbortControllers.set(sessionId, {
      owner: firingOwner,
      controller: dispatchAbortController,
    });
    let dispatchBoundary: TurnAccumulator | undefined;
    let dispatchGeneration: number | undefined;
    const isCurrentDispatch = (): boolean =>
      dispatchBoundary != null &&
      dispatchGeneration != null &&
      this.turns.get(sessionId) === dispatchBoundary &&
      dispatchBoundary.generation === dispatchGeneration;
    let releaseAgentSwitchLock = (): void => {};
    let restoringSession = true;
    let baselineStarted = false;
    let firstAccepted = false;
    try {
      releaseAgentSwitchLock =
        (await this.deps.acquirePendingAgentSwitch?.(sessionId)) ?? (() => {});
      if (!isCurrentLifecycle()) return;
      if (await this.deps.recyclePiRuntimeIfResourcesDrifted?.(sessionId)) {
        this.deps.logger.info?.('[goal] project resources drifted, recycled runtime before dispatch', { sessionId });
      }
      const dispatch = async (
        session: SessionLike, signal: AbortSignal, assertCurrent: () => void,
        noteAccepted?: () => void,
        noteReserved?: (generation: number, observe: GoalTurnEventObserver) => GoalTurnReservation,
      ) => {
        if (!isCurrentLifecycle()) return;
        restoringSession = false;
        if (!this.deps.withGoalTurn && this.deps.isInputBlocked?.(sessionId)) return;
        if (opts?.first || this.unsubscribers.has(sessionId)) {
          this.attachListener(sessionId);
        }

        this.resetTurn(sessionId);
        const accumulator = this.turns.get(sessionId);
        if (!accumulator) return;
        accumulator.dispatchedObjective = state.objective;
        accumulator.dispatchedObjectiveEditEpoch = readObjectiveEditEpoch;
        dispatchBoundary = accumulator;
        dispatchGeneration = accumulator.generation;
        const content =
          kind === 'first'
            ? buildFirstTurnDirective(state.objective, {
                maxTurns: state.maxTurns,
                clarify: session.agentKind !== 'acp',
              })
            : buildContinuationDirective(state.objective, state.lastReason);

        if (this.deps.beforeDispatchUserTurn) {
          await this.deps.beforeDispatchUserTurn(sessionId, dispatchAbortController.signal);
          baselineStarted = true;
        }
        const pendingHandoff = await this.deps.pendingHandoff?.peek(sessionId);
        if (!isCurrentDispatch() || (!this.deps.withGoalTurn && this.deps.isInputBlocked?.(sessionId))) {
          if (baselineStarted) {
            this.deps.onUndispatchedUserTurn?.(sessionId);
            baselineStarted = false;
          }
          return;
        }
        const outgoing = pendingHandoff
          ? prependHandoffToUserMessage({ type: 'user', content }, pendingHandoff)
          : { type: 'user' as const, content };
        const userDispatchAt = this.now();
        const noteUserDispatched = () => {
          if (!dispatchBoundary?.userDispatchPending) return;
          dispatchBoundary.userDispatchPending = false;
          this.deps.onGoalUserDispatched?.(sessionId, userDispatchAt);
        };
        assertCurrent();
        firingOwner.sendStarted = true;
        const result = await session.send(
          outgoing as { type: 'user'; content: string },
          {
            origin: { kind: 'goal', goalSessionId: sessionId },
            executionActor: resolveExecutionActorFromTurnContext({ sessionId, originKind: 'goal' }),
            planMode: false,
            onTurnReserved: noteReserved && (generation => {
              if (!isCurrentDispatch()) throw new GoalUpdateSupersededError();
              accumulator.reservation = noteReserved(generation, this.observeTurnEvents(session));
            }),
            onDispatching: () => {
              assertCurrent();
              if (!isCurrentDispatch()) {
                if (this.deps.withGoalTurn) throw new GoalUpdateSupersededError();
                return;
              }
              this.goalTurnsInFlight.add(sessionId);
              if (this.goalDispatchAbortControllers.get(sessionId)?.owner === firingOwner) {
                this.goalDispatchAbortControllers.delete(sessionId);
              }
            },
            signal,
          },
        );
        if (result.accepted) noteAccepted?.();
        if (result.accepted && opts?.first && isCurrentDispatch()) {
          const acceptedState = { ...state, agentKind: session.agentKind };
          const expected = opts.first.expected ?? null;
          const persisted = await this.trackPersistence(
            dispatchBoundary,
            expected
              ? this.persistPreservedGoal(expected, acceptedState)
              : this.deps.storage.upsert(acceptedState).then(() => true),
            async (ok) => {
              if (!ok) return;
              try {
                await this.deps.persistUserMessage?.(sessionId, state.objective, {
                  goalObjective: { updated: Boolean(expected) }, createdAt: userDispatchAt - 1,
                });
              } catch (error) {
                if (isCurrentDispatch()) {
                  try {
                    const blocked = await this.deps.storage.update(sessionId, {
                      status: 'blocked', lastReason: 'failed to save goal objective', updatedAt: this.now(),
                    });
                    if (blocked && isCurrentDispatch()) this.emit(blocked);
                  } catch (persistError) {
                    this.deps.logger.error('[goal] failed to record objective write failure', {
                      sessionId, error: String(persistError),
                    });
                  }
                }
                throw error;
              }
            },
          );
          if (!persisted) {
            if (isCurrentDispatch()) {
              this.deps.stopActiveGoalTurn?.(sessionId);
              this.stopSession(sessionId);
            }
            throw new GoalUpdateSupersededError();
          }
          firstAccepted = true;
          if (isCurrentDispatch()) {
            this.emit(acceptedState);
            opts.first.publishTerminal();
          }
        }
        if (result.accepted) noteUserDispatched();
        if (pendingHandoff && result.accepted) {
          this.deps.pendingHandoff?.consume(sessionId);
        }
        return result;
      };
      const signal = opts?.first
        ? AbortSignal.any([dispatchAbortController.signal, opts.first.signal])
        : dispatchAbortController.signal;
      const result = this.deps.withGoalTurn
        ? await this.deps.withGoalTurn(sessionId, signal, dispatch)
        : await dispatch(await this.deps.ensureSession(sessionId).then(session => {
          if (!session) throw new GoalSessionRestoreError();
          return session;
        }), signal, () => {});
      if (!result) return;
      if (opts?.first) return firstAccepted ? true : undefined;
      if (!result.accepted) {
        if (baselineStarted) {
          this.deps.onUndispatchedUserTurn?.(sessionId);
          baselineStarted = false;
        }
        if (!isCurrentDispatch()) return;
        this.goalTurnsInFlight.delete(sessionId);

        if (result.reason === 'provider-rejected-before-dispatch') {
          const rejectedAt = this.now();
          const previousRetry = this.dispatchRejectionRetries.get(sessionId);
          const firstRejectedAt = previousRetry?.firstRejectedAt ?? rejectedAt;
          const attempts = (previousRetry?.attempts ?? 0) + 1;
          const elapsedMs = Math.max(0, rejectedAt - firstRejectedAt);

          if (dispatchBoundary && (
            attempts >= DISPATCH_REJECTION_MAX_ATTEMPTS ||
            elapsedMs >= DISPATCH_REJECTION_MAX_WINDOW_MS
          )) {
            this.deps.logger.warn('[goal] provider rejection retry limit reached', {
              sessionId,
              kind,
              attempts,
              elapsedMs,
            });
            await this.blockDispatchFailure(
              sessionId,
              dispatchBoundary,
              DISPATCH_REJECTION_BLOCK_REASON,
              isCurrentDispatch,
            );
            return;
          }

          const remainingWindowMs = DISPATCH_REJECTION_MAX_WINDOW_MS - elapsedMs;
          const retryDelayMs = Math.min(
            DISPATCH_REJECTION_BASE_DELAY_MS * (2 ** (attempts - 1)),
            DISPATCH_REJECTION_MAX_DELAY_MS,
            remainingWindowMs,
          );
          const retryNotBefore = rejectedAt + retryDelayMs;
          this.dispatchRejectionRetries.set(sessionId, {
            attempts,
            firstRejectedAt,
            retryNotBefore,
          });
          this.deps.logger.warn('[goal] provider rejected dispatch; retrying with backoff', {
            sessionId,
            kind,
            attempts,
            retryDelayMs,
          });
          this.scheduleContinuation(sessionId);
          return;
        }

        this.deps.logger.warn('[goal] send not accepted', { sessionId, kind, reason: result.reason });
        this.scheduleContinuation(sessionId);
      } else {
        if (!isCurrentDispatch()) {
          baselineStarted = false;
          return;
        }
        this.dispatchRejectionRetries.delete(sessionId);
        baselineStarted = false;
      }
    } catch (e) {
      if (baselineStarted) {
        this.deps.onUndispatchedUserTurn?.(sessionId);
        baselineStarted = false;
      }
      if (opts?.first) throw e;
      const failureBoundary = dispatchBoundary ?? lifecycleBoundary;
      const isCurrentFailure = (): boolean =>
        dispatchBoundary ? isCurrentDispatch() : isCurrentLifecycle();
      if (isCurrentFailure()) {
        this.goalTurnsInFlight.delete(sessionId);
      }
      this.deps.logger.warn('[goal] fireTurn send failed', { sessionId, kind, error: String(e) });
      if (!isCurrentFailure()) return;

      if ((e as { code?: unknown } | null)?.code === 'SESSION_RUNNING') {
        this.scheduleContinuation(sessionId);
        return;
      }

      const errorMessage = e instanceof Error ? e.message : String(e);
      if (
        classifyTurnNetworkOutage({ message: errorMessage }) &&
        !this.deps.isSessionShared?.(sessionId)
      ) {
        const deferred = await this.deferNetworkOutageDispatchFailure(
          sessionId,
          state,
          failureBoundary,
          isCurrentFailure,
        );
        if (deferred) return;
      }
      const persisted = await this.blockDispatchFailure(
        sessionId,
        failureBoundary,
        `turn dispatch failed: ${errorMessage}`,
        isCurrentFailure,
      );
      if (
        restoringSession &&
        (opts?.throwOnRestoreFailure ||
          (!persisted && opts?.throwOnUnpersistedRestoreFailure))
      ) {
        throw e instanceof GoalSessionRestoreError
          ? e
          : new GoalSessionRestoreError(e);
      }
    } finally {
      try {
        releaseAgentSwitchLock();
      } catch (error) {
        this.deps.logger.warn('[goal] failed to release agent switch lock', {
          sessionId,
          error: String(error),
        });
      }
      if (this.goalDispatchAbortControllers.get(sessionId)?.owner === firingOwner) {
        this.goalDispatchAbortControllers.delete(sessionId);
      }
      if (this.firing.get(sessionId) === firingOwner) {
        this.firing.delete(sessionId);
        if (firingOwner.continueAfterOrdinaryTurn && !this.timers.has(sessionId)) {
          this.scheduleContinuation(sessionId);
        }
      }
    }
  }
  private async persistPreservedGoal(expected: GoalState, next: GoalState): Promise<boolean> {
    if (this.deps.storage.updateIf) {
      return (await this.deps.storage.updateIf(expected, next)) !== null;
    }
    const current = await this.deps.storage.get(expected.sessionId);
    if (
      !current ||
      !Object.entries(expected).every(([key, value]) => current[key as keyof GoalState] === value)
    ) {
      return false;
    }
    await this.deps.storage.upsert(next);
    return true;
  }
}

function shouldPreserveExistingGoal(existing: GoalState | null): existing is GoalState {
  return existing !== null && existing.status !== 'complete';
}

function newGoalState(
  sessionId: string, objective: string, agentKind: GoalState['agentKind'],
  limits: ReturnType<GoalControllerDeps['getDefaults']>, now: number,
): GoalState {
  return {
    sessionId, objective, status: 'active', ...limits, agentKind,
    turnsUsed: 0, tokensUsed: 0, noProgressStreak: 0, usageResetAt: null,
    networkFirstFailedAt: null, networkOnlineAttempts: 0, lastReason: null,
    startedAt: now, updatedAt: now,
  };
}

export function toPayload(state: GoalState, waitingSince: number | null = null): GoalStatusPayload {
  return {
    sessionId: state.sessionId,
    status: state.status,
    objective: state.objective,
    turnsUsed: state.turnsUsed,
    tokensUsed: state.tokensUsed,
    maxTurns: state.maxTurns,
    noProgressLimit: state.noProgressLimit,
    budgetTokens: state.budgetTokens,
    usageResetAt: state.usageResetAt,
    startedAt: state.startedAt,
    lastReason: state.lastReason,
    waitingSince,
  };
}

function extractErrorMessage(data: unknown): string {
  if (data && typeof data === 'object' && 'message' in data) {
    return String((data as { message: unknown }).message);
  }
  return String(data);
}

function extractErrorReason(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || !('reason' in data)) return undefined;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : undefined;
}

export { TERMINAL_GOAL_STATUSES };
