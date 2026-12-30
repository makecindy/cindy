import type { Logger } from '../../interfaces/logger.js';
import type { AgentKind } from '../../types/common.js';
import { captureEvidence, type ToolLoopEvidence, type ToolLoopGuard, type ToolLoopGuardVerdict } from './loop-guard.js';
import type { AutoReviewUserIntent } from './auto-review-decision.js';

export type HardToolLoopVerdict = Extract<ToolLoopGuardVerdict, { kind: 'hard' }>;

export class ToolLoopRedirectError extends Error {
  constructor(readonly code: 'timeout' | 'rpc_error' | 'unknown') {
    super('Tool loop redirect failed');
  }
}

export interface ToolLoopReviewRequest {
  sessionId: string;
  agentKind: AgentKind;
  model: string;
  userIntent?: AutoReviewUserIntent;
  assistantExplanation?: string;
  verdict: Pick<HardToolLoopVerdict, 'reason' | 'count' | 'toolName'>;
  evidence: readonly ToolLoopEvidence[];
}

export type ToolLoopReviewDecision = 'continue' | 'stop';

export type ToolLoopReviewer = (
  request: ToolLoopReviewRequest,
  opts: { signal: AbortSignal },
) => Promise<ToolLoopReviewDecision | 'no_candidate' | 'request_failed' | 'unparseable' | 'timeout'>;

const REVIEW_TIMEOUT_MS = 20_000;
const MAX_REVIEWS_PER_TURN = 3;
const REVIEW_GRACE_RESULTS = 20;

function shouldStopWithoutModel(verdict: HardToolLoopVerdict): boolean {
  return !!(verdict.repeatedInvalidArgs || verdict.repeatedIdenticalError);
}

function isSuccessfulCatalog(output: string | null): boolean {
  if (!output) return false;
  try {
    const result = JSON.parse(output);
    return result?.ok === true && Array.isArray(result.tools);
  } catch {
    return false;
  }
}

export interface ToolLoopReviewBudget {
  used: number;
}

export interface ToolLoopMonitorOptions {
  reviewer?: ToolLoopReviewer;
  reviewBudget?: ToolLoopReviewBudget;
  context: () => Pick<ToolLoopReviewRequest, 'sessionId' | 'agentKind' | 'model' | 'userIntent'>;
  redirectCatalogLoop?: () => Promise<void> | undefined;
  onReviewedStop: (verdict: HardToolLoopVerdict) => void;
  logger: Logger;
}

export class ToolLoopMonitor {
  private review: AbortController | null = null;
  private reviewedPattern: ReadonlySet<string> | null = null;
  private reviewingStopOnFallback = false;
  private redirectUsed = false;
  private redirected: { userIntent?: AutoReviewUserIntent; phase: 'pending' | 'delivered' | 'consumed' } | undefined;
  private readonly budget: ToolLoopReviewBudget;
  private assistantExplanation = '';
  private explanationBeforeTool = false;

  constructor(
    private readonly guard: ToolLoopGuard,
    private readonly opts: ToolLoopMonitorOptions,
  ) {
    this.budget = opts.reviewBudget ?? { used: 0 };
  }

  onToolUse(toolUseId: string, toolName: unknown, input: unknown): void {
    this.guard.onToolUse(toolUseId, toolName, input);
    this.explanationBeforeTool = true;
  }

  onAssistantText(text: string, isFinal = false): void {
    if (!text && !isFinal) return;
    if (this.explanationBeforeTool || isFinal) this.assistantExplanation = '';
    this.explanationBeforeTool = false;
    this.assistantExplanation = (this.assistantExplanation + text).slice(0, 4_001);
  }

  onToolResult(
    toolUseId: string,
    output: string | null,
    isError = false,
    toolResultBatchId?: string,
  ): ToolLoopGuardVerdict {
    const verdict = this.guard.onToolResult(toolUseId, output, isError, toolResultBatchId);
    if (this.review && this.guard.lastResultObserved && (verdict.kind !== 'hard'
      || this.reviewingStopOnFallback !== shouldStopWithoutModel(verdict)
      || !this.reviewedPattern?.has(this.guard.lastResultCallFingerprint ?? ''))) {
      this.cancelReview();
    }
    if (this.redirected && this.guard.lastResultObserved) {
      if (verdict.kind === 'hard' && verdict.reason === 'consecutive' && !verdict.final
        && this.redirected.userIntent === this.opts.context().userIntent
        && !this.guard.hasPendingCallOutside(this.guard.lastSuspectPattern)) {
        if (!isError && this.redirected.phase === 'pending') return { kind: 'ok' };
        if (!isError && this.redirected.phase === 'delivered') {
          this.redirected.phase = 'consumed';
          return { kind: 'ok' };
        }
        this.redirected = undefined;
        return verdict;
      }
      this.redirected = undefined;
    }
    if (verdict.kind !== 'hard') return verdict;
    if (verdict.final) {
      this.cancelReview();
      return verdict;
    }
    if (this.review) return { kind: 'ok' };
    if (!this.opts.reviewer || this.budget.used >= MAX_REVIEWS_PER_TURN) {
      const stop = shouldStopWithoutModel(verdict) && !this.guard.hasPendingCallOutside(this.guard.lastSuspectPattern);
      this.logDecision(verdict, this.opts.reviewer ? 'budget_exhausted' : 'no_reviewer', stop ? 'stop' : 'continue');
      if (stop) return verdict;
      this.guard.acceptCurrentPattern(REVIEW_GRACE_RESULTS);
      return { kind: 'ok' };
    }
    const catalog = !!this.opts.redirectCatalogLoop && !this.redirectUsed && !isError
      && verdict.reason === 'consecutive' && verdict.toolName === 'mcp:cindy_helper:list_tools'
      && isSuccessfulCatalog(output);
    this.startReview(verdict, this.opts.reviewer, catalog);
    return { kind: 'ok' };
  }

  resetTurn(): void {
    this.cancelReview();
    this.budget.used = 0;
    this.redirectUsed = false;
    this.redirected = undefined;
    this.guard.resetTurn();
    this.assistantExplanation = '';
    this.explanationBeforeTool = false;
  }

  dispose(): void {
    this.cancelReview();
    this.redirected = undefined;
  }

  private cancelReview(): void {
    this.review?.abort();
    this.review = null;
    this.reviewedPattern = null;
  }

  private redirectCatalogLoop(verdict: HardToolLoopVerdict, request: ToolLoopReviewRequest): boolean {
    if (this.guard.currentStreakHasError) return false;
    const delivery = this.opts.redirectCatalogLoop?.();
    if (!delivery) return false;
    this.redirectUsed = true;
    const redirect: NonNullable<typeof this.redirected> = { userIntent: request.userIntent, phase: 'pending' };
    this.redirected = redirect;
    void delivery.then(() => {
      if (this.redirected === redirect) redirect.phase = 'delivered';
    }, (error: unknown) => {
      this.opts.logger.warn('tool loop redirect failed', {
        operation: 'thread/inject_items', stage: 'delivery',
        code: error instanceof ToolLoopRedirectError ? error.code : 'unknown',
      });
      if (this.redirected !== redirect || redirect.userIntent !== this.opts.context().userIntent) return;
      this.redirected = undefined;
      if (this.guard.hasPendingCallOutside(this.guard.lastSuspectPattern)) return;
      this.stopReviewedLoop(verdict);
    });
    return true;
  }

  private logDecision(verdict: HardToolLoopVerdict, outcome: string, decision: ToolLoopReviewDecision | 'redirect'): void {
    const skipped = outcome === 'budget_exhausted' || outcome === 'no_reviewer';
    this.opts.logger.info(skipped ? 'tool loop review skipped' : 'tool loop review settled', {
      outcome, decision, timedOut: outcome === 'timeout',
      reason: verdict.reason, count: verdict.count, toolName: verdict.toolName,
    });
  }

  private startReview(verdict: HardToolLoopVerdict, reviewer: ToolLoopReviewer, catalog: boolean): void {
    const controller = new AbortController();
    this.review = controller;
    this.reviewingStopOnFallback = shouldStopWithoutModel(verdict);
    this.reviewedPattern = this.guard.lastSuspectPattern;
    this.budget.used += 1;
    const request: ToolLoopReviewRequest = {
      ...this.opts.context(),
      assistantExplanation: captureEvidence(this.assistantExplanation),
      verdict: { reason: verdict.reason, count: verdict.count, toolName: verdict.toolName },
      evidence: this.guard.recentEvidence(),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), REVIEW_TIMEOUT_MS);
    });
    void Promise.race([
      (async () => reviewer(request, { signal: controller.signal }))().catch(() => 'request_failed' as const),
      timeout,
    ]).then((outcome) => {
      clearTimeout(timer);
      if (this.review !== controller) return;
      const pattern = this.reviewedPattern;
      this.review = null;
      this.reviewedPattern = null;
      controller.abort();
      if (request.userIntent !== this.opts.context().userIntent) return;
      if (pattern && this.guard.hasPendingCallOutside(pattern)) {
        this.opts.logger.info('tool loop review discarded: pattern replaced by an in-flight call', {
          reason: verdict.reason,
        });
        return;
      }
      const fromModel = outcome === 'stop' || outcome === 'continue';
      const decision = outcome === 'stop' || (!fromModel && shouldStopWithoutModel(verdict)) ? 'stop' : 'continue';
      if (outcome === 'stop' && catalog && this.redirectCatalogLoop(verdict, request)) {
        this.logDecision(verdict, 'reviewer', 'redirect');
        return;
      }
      this.logDecision(verdict, fromModel ? 'reviewer' : outcome, decision);
      if (decision === 'continue') {
        this.guard.acceptCurrentPattern(REVIEW_GRACE_RESULTS);
        return;
      }
      this.stopReviewedLoop(verdict);
    });
  }

  private stopReviewedLoop(verdict: HardToolLoopVerdict): void {
    try {
      this.opts.onReviewedStop(verdict);
    } catch (error) {
      this.opts.logger.warn('tool loop reviewed stop handler threw', { error: String(error) });
    }
  }
}
