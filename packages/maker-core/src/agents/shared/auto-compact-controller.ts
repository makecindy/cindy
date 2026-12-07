import type { Logger } from '../../interfaces/logger.js';
import { isContextOverflowErrorMessage } from './context-overflow-error.js';

const MIN_THRESHOLD_PCT = 50;
const MAX_THRESHOLD_PCT = 95;

const EMPTY_SUMMARY_RE = /summarization produced empty response/i;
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

  constructor(private readonly deps: AutoCompactControllerDeps) {}

  onUsageUpdate(contextTokens: number, contextWindow: number): void {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
    if (!Number.isFinite(contextTokens) || contextTokens < 0) return;
    this.latest = {
      ratio: contextTokens / contextWindow,
      contextTokens,
      contextWindow,
    };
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
  }

  onCompactBoundary(): void {
    const wasFired = this.fired;
    this.fired = false;
    this.latest = null;
    if (!wasFired) return;
    this.deps.logger.debug('auto-compact fired flag reset (compact_boundary)', {
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
  }

  onCompactCanceled(reason: string): void {
    const wasFired = this.fired;
    this.fired = false;
    if (!wasFired) return;
    this.deps.logger.debug('auto-compact fired flag reset (compact canceled)', {
      reason,
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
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

  private normalizeThreshold(value: number | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isFinite(value)) return undefined;
    const rounded = Math.round(value);
    if (rounded < MIN_THRESHOLD_PCT || rounded > MAX_THRESHOLD_PCT) return undefined;
    return rounded;
  }
}
