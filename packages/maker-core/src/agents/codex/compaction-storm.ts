export const COMPACTION_STORM_MAX_INEFFECTIVE = 3;

export const COMPACTION_STORM_EFFECTIVE_DROP_RATIO = 0.9;

export const COMPACTION_STORM_MAX_SKIPPED_USAGE = 5;

export const COMPACTION_STORM_CLEARLY_BELOW_WINDOW_RATIO = 0.8;

const COMPACTION_STORM_PRODUCTIVE_MAX_GROWTH_RATIO = 1.5;
const BRIEF_COMPACTION_MAX_MS = 1_000;
const BRIEF_COMPACTION_WINDOW_RATIO = 0.95;
const BRIEF_COMPACTION_MAX_GROWTH_RATIO = 1.05;

export interface CompactionStormUsageEvidence {
  reportedContextWindow?: number | null;
  outputTokens?: number;
}

interface CompactionBoundaryEvidence {
  durationMs?: number;
  autoCompactLimit?: number;
  modelSwitch?: { previousWindow: number | null } | null;
}

function briefCompactionLimit(window: number | null, evidence: CompactionBoundaryEvidence): number {
  const { durationMs, autoCompactLimit, modelSwitch } = evidence;
  if (window === null || durationMs === undefined || !Number.isSafeInteger(durationMs)
    || durationMs <= 0 || durationMs > BRIEF_COMPACTION_MAX_MS) return 0;
  if (modelSwitch && (modelSwitch.previousWindow === null || modelSwitch.previousWindow === window)) return 0;
  return Math.min(window * BRIEF_COMPACTION_WINDOW_RATIO, autoCompactLimit ?? Infinity);
}

function validReportedWindow(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export interface CompactionStormDecision {
  escalate: boolean;
  ineffectiveCount: number;
  contextTokens: number;
  preCompactionTokens: number;
  elapsedMs: number;
}

export class CompactionStormTracker {
  private lastUsageTokens: number | null = null;
  private lastUsageWindow: number | null = null;
  private pending: {
    pre: number;
    preWindow: number | null;
    briefLimit: number;
    hasNewToolWork: boolean;
    outputTokens: number;
    skipped: number;
  } | null = null;
  private ineffectiveCount = 0;
  private firstIneffectiveAt = 0;
  private segmentToolSignatures = new Set<string>();
  private seenToolSignatures = new Set<string>();
  private segmentOutputTokens = 0;

  noteToolCompletion(signature: string): void {
    const trimmed = typeof signature === 'string' ? signature.trim() : '';
    if (!trimmed) return;
    this.segmentToolSignatures.add(trimmed);
  }

  noteCompaction(evidence: CompactionBoundaryEvidence = {}): void {
    this.pending = this.lastUsageTokens === null ? null : {
      pre: this.lastUsageTokens,
      preWindow: this.lastUsageWindow,
      briefLimit: briefCompactionLimit(this.lastUsageWindow, evidence),
      hasNewToolWork: [...this.segmentToolSignatures]
        .some((signature) => !this.seenToolSignatures.has(signature)),
      outputTokens: this.segmentOutputTokens,
      skipped: 0,
    };
    for (const signature of this.segmentToolSignatures) {
      this.seenToolSignatures.add(signature);
    }
    this.segmentToolSignatures = new Set<string>();
    this.segmentOutputTokens = 0;
  }

  noteUsage(
    contextTokens: number,
    now: number,
    evidence?: CompactionStormUsageEvidence,
  ): CompactionStormDecision | null {
    const valid = Number.isFinite(contextTokens) && contextTokens > 0;
    if (!valid) {
      if (this.pending && ++this.pending.skipped > COMPACTION_STORM_MAX_SKIPPED_USAGE) {
        this.pending = null;
      }
      return null;
    }

    const reportedWindow = validReportedWindow(evidence?.reportedContextWindow);
    const outputTokens = typeof evidence?.outputTokens === 'number'
      && Number.isFinite(evidence.outputTokens) && evidence.outputTokens > 0
      ? evidence.outputTokens
      : 0;

    const pending = this.pending;
    this.pending = null;
    this.lastUsageTokens = contextTokens;
    this.lastUsageWindow = reportedWindow;
    this.segmentOutputTokens += outputTokens;
    if (!pending) return null;
    const { pre, preWindow, briefLimit } = pending;

    const effective = contextTokens < pre * COMPACTION_STORM_EFFECTIVE_DROP_RATIO;
    const postWindow = reportedWindow;
    const clearlyBelowWindow = preWindow !== null && postWindow !== null
      && pre <= preWindow * COMPACTION_STORM_CLEARLY_BELOW_WINDOW_RATIO
      && contextTokens <= postWindow * COMPACTION_STORM_CLEARLY_BELOW_WINDOW_RATIO;
    const briefWithHeadroom = preWindow === postWindow && pre < briefLimit && contextTokens < briefLimit
      && contextTokens <= pre * BRIEF_COMPACTION_MAX_GROWTH_RATIO;
    const normalHeadroom = clearlyBelowWindow && contextTokens <= pre * COMPACTION_STORM_PRODUCTIVE_MAX_GROWTH_RATIO;
    const productive = pending.hasNewToolWork && pending.outputTokens > 0 && (briefWithHeadroom || normalHeadroom);
    if (effective || productive) {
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
    this.lastUsageWindow = null;
    this.pending = null;
    this.ineffectiveCount = 0;
    this.firstIneffectiveAt = 0;
    this.segmentToolSignatures = new Set<string>();
    this.seenToolSignatures = new Set<string>();
    this.segmentOutputTokens = 0;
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
