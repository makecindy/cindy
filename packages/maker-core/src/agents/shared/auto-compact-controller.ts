import type { Logger } from '../../interfaces/logger.js';
import { isContextOverflowErrorMessage } from './context-overflow-error.js';

const MIN_THRESHOLD_PCT = 50;
const MAX_THRESHOLD_PCT = 95;
const EFFECTIVE_COMPACT_DROP_RATIO = 0.9;
const MAX_CONSECUTIVE_INEFFECTIVE_COMPACTIONS = 2;

const EMPTY_SUMMARY_RE =
  /summarization produced empty response|error during compaction:\s*no assistant message in summarization response\b/i;
const COMPACTION_TURN_RE = /error during compaction|pi compact failed/i;
const INVALID_REQUEST_RE = /invalid_request_error|invalid-argument|invalid_argument/i;

interface UsageSnapshot {
  ratio: number;
  contextTokens: number;
  contextWindow: number;
}

export interface AutoCompactControllerDeps {
  logger: Logger;
  workdir: string;
  agentKind: string;
  getThresholdPct: () => number | undefined;
  compactWhenFull?: boolean;
}

export function isDeterministicHostCompactFailure(message: string): boolean {
  if (!message) return false;
  if (EMPTY_SUMMARY_RE.test(message)) return true;
  if (!COMPACTION_TURN_RE.test(message)) return false;
  if (INVALID_REQUEST_RE.test(message)) return true;
  return isContextOverflowErrorMessage(message);
}

export class AutoCompactController {
  private latest: UsageSnapshot | null = null;
  private fired = false;
  private rolloverLatched = false;
  private lastTriggeredPreTokens: number | null = null;
  private lastTriggeredWindow: number | null = null;
  private lastCompactedPreTokens: number | null = null;
  private awaitingPostCompactUsage = false;
  private consecutiveIneffectiveCompactions = 0;
  private nonConvergingLatched = false;

  constructor(private readonly deps: AutoCompactControllerDeps) {}

  onUsageUpdate(contextTokens: number, contextWindow: number): void {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
    if (!Number.isFinite(contextTokens) || contextTokens < 0) return;
    this.latest = {
      ratio: contextTokens / contextWindow,
      contextTokens,
      contextWindow,
    };
    if (this.awaitingPostCompactUsage) {
      this.evaluateCompactConvergence(contextTokens, contextWindow);
      return;
    }
    this.maybeResetNonConvergingLatchForCurrentUsage();
  }

  shouldCompactNow(): boolean {
    const thresholdPct = this.normalizeThreshold(this.deps.getThresholdPct());
    if (thresholdPct === undefined || this.latest === null || this.fired) return false;
    if (this.rolloverLatched) {
      this.deps.logger.debug('auto-compact skipped: compact failure needs rollover', {
        contextTokens: this.latest.contextTokens,
        contextWindow: this.latest.contextWindow,
        workdir: this.deps.workdir,
        agentKind: this.deps.agentKind,
      });
      return false;
    }
    if (this.nonConvergingLatched) {
      this.deps.logger.debug('auto-compact skipped: consecutive compactions did not shrink context', {
        consecutiveIneffectiveCompactions: this.consecutiveIneffectiveCompactions,
        contextTokens: this.latest.contextTokens,
        contextWindow: this.latest.contextWindow,
        workdir: this.deps.workdir,
        agentKind: this.deps.agentKind,
      });
      return false;
    }
    if (this.latest.ratio >= 1 && this.deps.compactWhenFull !== true) {
      this.deps.logger.debug('auto-compact skipped: context is already full', {
        contextTokens: this.latest.contextTokens,
        contextWindow: this.latest.contextWindow,
        workdir: this.deps.workdir,
        agentKind: this.deps.agentKind,
      });
      return false;
    }
    if (this.latest.ratio < thresholdPct / 100) return false;
    this.fired = true;
    this.lastTriggeredPreTokens = this.latest.contextTokens;
    this.lastTriggeredWindow = this.latest.contextWindow;
    this.deps.logger.debug('auto-compact threshold crossed', {
      thresholdPct,
      ratio: Number(this.latest.ratio.toFixed(3)),
      contextTokens: this.latest.contextTokens,
      contextWindow: this.latest.contextWindow,
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
    return true;
  }

  onContextWindowChanged(contextWindow: number): void {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
    if (this.latest === null) return;
    this.latest = {
      ratio: this.latest.contextTokens / contextWindow,
      contextTokens: this.latest.contextTokens,
      contextWindow,
    };
    this.maybeResetNonConvergingLatchForCurrentUsage();
  }

  onCompactBoundary(postTokens?: number): void {
    const wasFired = this.fired;
    const preTokens = this.lastTriggeredPreTokens;
    const contextWindow = this.lastTriggeredWindow ?? this.latest?.contextWindow ?? null;
    this.fired = false;
    this.latest = null;
    this.lastTriggeredPreTokens = null;
    this.lastTriggeredWindow = null;
    if (!wasFired) {
      this.resetNonConvergingState();
      return;
    }
    this.lastCompactedPreTokens = preTokens;
    if (
      typeof postTokens === 'number' &&
      Number.isFinite(postTokens) &&
      postTokens > 0 &&
      contextWindow !== null &&
      contextWindow > 0
    ) {
      this.evaluateCompactConvergence(postTokens, contextWindow);
    } else {
      this.awaitingPostCompactUsage = true;
    }
    this.deps.logger.debug('auto-compact fired flag reset (compact_boundary)', {
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
  }

  onCompactCanceled(reason: string): void {
    const wasFired = this.fired;
    this.fired = false;
    this.lastTriggeredPreTokens = null;
    this.lastTriggeredWindow = null;
    if (!wasFired) return;
    this.deps.logger.debug('auto-compact fired flag reset (compact canceled)', {
      reason,
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
  }

  onUserInputAccepted(): void {
    this.lastCompactedPreTokens = null;
    this.awaitingPostCompactUsage = false;
  }

  markNeedsRollover(reason: string): void {
    this.fired = false;
    this.rolloverLatched = true;
    this.deps.logger.info('auto-compact failure latched for rollover', {
      reason,
      contextTokens: this.latest?.contextTokens,
      contextWindow: this.latest?.contextWindow,
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
  }

  needsRollover(): boolean {
    return this.rolloverLatched;
  }

  getLatestSnapshot(): UsageSnapshot | null {
    return this.latest ? { ...this.latest } : null;
  }

  getCurrentThresholdPct(): number | undefined {
    return this.normalizeThreshold(this.deps.getThresholdPct());
  }

  private resetNonConvergingState(): void {
    this.lastCompactedPreTokens = null;
    this.awaitingPostCompactUsage = false;
    this.consecutiveIneffectiveCompactions = 0;
    this.nonConvergingLatched = false;
  }

  private maybeResetNonConvergingLatchForCurrentUsage(): void {
    if (!this.nonConvergingLatched && this.consecutiveIneffectiveCompactions === 0) return;
    if (this.latest === null) return;
    const thresholdPct = this.normalizeThreshold(this.deps.getThresholdPct());
    if (thresholdPct !== undefined && this.latest.ratio < thresholdPct / 100) {
      this.resetNonConvergingState();
    }
  }

  private evaluateCompactConvergence(postTokens: number, contextWindow: number): void {
    const preTokens = this.lastCompactedPreTokens;
    this.lastCompactedPreTokens = null;
    this.awaitingPostCompactUsage = false;
    const thresholdPct = this.normalizeThreshold(this.deps.getThresholdPct());
    const ratio = postTokens / contextWindow;
    const belowThreshold = thresholdPct !== undefined && ratio < thresholdPct / 100;
    const meaningfullyShrank =
      preTokens !== null && preTokens > 0 && postTokens <= preTokens * EFFECTIVE_COMPACT_DROP_RATIO;
    if (belowThreshold || meaningfullyShrank) {
      this.consecutiveIneffectiveCompactions = 0;
      this.nonConvergingLatched = false;
      return;
    }
    this.consecutiveIneffectiveCompactions += 1;
    if (this.consecutiveIneffectiveCompactions >= MAX_CONSECUTIVE_INEFFECTIVE_COMPACTIONS) {
      this.nonConvergingLatched = true;
      this.deps.logger.info('auto-compact latched: consecutive compactions did not shrink context', {
        consecutiveIneffectiveCompactions: this.consecutiveIneffectiveCompactions,
        preTokens,
        postTokens,
        contextWindow,
        thresholdPct,
        workdir: this.deps.workdir,
        agentKind: this.deps.agentKind,
      });
    }
  }

  private normalizeThreshold(value: number | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isFinite(value)) return undefined;
    const rounded = Math.round(value);
    if (rounded < MIN_THRESHOLD_PCT || rounded > MAX_THRESHOLD_PCT) return undefined;
    return rounded;
  }
}
