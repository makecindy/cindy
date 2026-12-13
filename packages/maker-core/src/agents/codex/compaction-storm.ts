export const COMPACTION_STORM_MAX_INEFFECTIVE = 3;

export const COMPACTION_STORM_EFFECTIVE_DROP_RATIO = 0.9;

export const COMPACTION_STORM_MAX_SKIPPED_USAGE = 5;

export interface CompactionStormDecision {
  escalate: boolean;
  ineffectiveCount: number;
  contextTokens: number;
  preCompactionTokens: number;
  elapsedMs: number;
}

export class CompactionStormTracker {
  private lastUsageTokens: number | null = null;
  private pendingPre: number | null = null;
  private awaitingPost = false;
  private skippedSinceCompaction = 0;
  private ineffectiveCount = 0;
  private firstIneffectiveAt = 0;

  noteCompaction(): void {
    this.pendingPre = this.lastUsageTokens;
    this.awaitingPost = true;
    this.skippedSinceCompaction = 0;
  }

  noteUsage(contextTokens: number, now: number): CompactionStormDecision | null {
    const valid = Number.isFinite(contextTokens) && contextTokens > 0;
    if (!valid) {
      if (this.awaitingPost) {
        this.skippedSinceCompaction += 1;
        if (this.skippedSinceCompaction > COMPACTION_STORM_MAX_SKIPPED_USAGE) {
          this.awaitingPost = false;
          this.pendingPre = null;
        }
      }
      return null;
    }

    if (!this.awaitingPost) {
      this.lastUsageTokens = contextTokens;
      return null;
    }

    this.awaitingPost = false;
    const pre = this.pendingPre;
    this.pendingPre = null;
    this.lastUsageTokens = contextTokens;
    if (pre === null || pre <= 0) return null;

    const effective = contextTokens < pre * COMPACTION_STORM_EFFECTIVE_DROP_RATIO;
    if (effective) {
      this.ineffectiveCount = 0;
      this.firstIneffectiveAt = 0;
      return null;
    }

    if (this.ineffectiveCount === 0) this.firstIneffectiveAt = now;
    this.ineffectiveCount += 1;
    return {
      escalate: this.ineffectiveCount >= COMPACTION_STORM_MAX_INEFFECTIVE,
      ineffectiveCount: this.ineffectiveCount,
      contextTokens,
      preCompactionTokens: pre,
      elapsedMs: now - this.firstIneffectiveAt,
    };
  }

  reset(): void {
    this.lastUsageTokens = null;
    this.pendingPre = null;
    this.awaitingPost = false;
    this.skippedSinceCompaction = 0;
    this.ineffectiveCount = 0;
    this.firstIneffectiveAt = 0;
  }
}

export const COMPACTION_STORM_REASON = 'codex_compaction_not_converging';
export const COMPACTION_STORM_REASON_MODEL_SWITCH =
  'codex_compaction_not_converging_model_switch';

export interface CompactionStormTerminalError {
  reason: string;
  message: string;
}

export function buildCompactionStormTerminalError(opts: {
  ineffectiveCount: number;
  contextTokens: number;
  elapsedMs: number;
  switchedModel?: { from: string; to: string } | null;
}): CompactionStormTerminalError {
  const elapsedS = Math.round(opts.elapsedMs / 1000);
  const head =
    `Codex kept compacting the context without making progress — ` +
    `${opts.ineffectiveCount} compactions over ${elapsedS}s; the latest reported input size was about ` +
    `${opts.contextTokens} tokens. ` +
    `It was interrupted automatically to stop the loop.`;
  if (opts.switchedModel) {
    return {
      reason: COMPACTION_STORM_REASON_MODEL_SWITCH,
      message:
        `${head}\nThis session switched model from "${opts.switchedModel.from}" to ` +
        `"${opts.switchedModel.to}" mid-conversation, and Codex keeps evaluating the ` +
        `context limit against the previous model's window. Switch back to ` +
        `"${opts.switchedModel.from}" to continue here, or start a new task with ` +
        `"${opts.switchedModel.to}".`,
    };
  }
  return {
    reason: COMPACTION_STORM_REASON,
    message:
      `${head}\nCompaction did not sufficiently reduce the reported context size. ` +
      `The cause has not been determined.`,
  };
}
