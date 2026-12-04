/**
 * Live and post-turn token speed measurement for ACP plugin engines.
 *
 * Uses the same `CalibratedTokenSpeedMeter` and `attachLiveGeneration` contract as
 * Claude Code, Codex and Pi:
 * - Visible (`agent_message_chunk`) and thinking (`agent_thought_chunk`) deltas drive
 *   live sliding-window rates and provisional counts.
 * - Tool calls, permission approvals, elicitation forms and account verification pause
 *   the generation clock so non-model waits are excluded.
 * - Optional per-request usage (`usage_update._meta.cindy.requestUsage`) settles
 *   individual model calls mid-turn (including silent tool-call requests).
 * - Otherwise `PromptResponse.usage` settles at turn end when every step in the turn
 *   can be paired with generation time; mixed unstreamed-tool turns without per-request
 *   usage keep accurate streamed readings and fail closed on whole-turn `durationMs`.
 *
 * Display only: never feeds billing, cache or context accounting.
 */

import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import type { UsageSnapshot } from '../../types/events.js';
import {
  CalibratedTokenSpeedMeter,
  CLAUDE_SUMMARY_LEAD_TOKENS,
  CLAUDE_THINKING_SUMMARY_SCALE,
  estimateWordTokens,
} from '../shared/calibrated-token-speed.js';
import { attachLiveGeneration } from '../shared/live-generation-snapshot.js';
import type {
  AcpCindyRequestUsage,
  AcpToolCallStatus,
  AcpTurnTiming,
  AcpTurnUsage,
} from './protocol.js';

const ACP_GENERATION_HEARTBEAT_MS = 5_000;
const ACP_GENERATION_SUSPEND_GAP_MS = 30_000;
/**
 * Maximum gap between one tool call finishing and the next tool call starting
 * within the same LLM response (matches CalibratedTokenSpeedMeter's NEW_REQUEST_PAUSE_MS).
 * Agents like Antigravity execute multi-tool responses sequentially (`tool_call ->
 * tool_call_update(completed) -> 10-100ms -> next tool_call`) without streaming text
 * between calls; a real LLM round-trip cannot complete within this window.
 */
const ACP_SAME_STEP_TOOL_CONTINUATION_GAP_MS = 500;

/**
 * Models whose `agent_thought_chunk` stream is a compressed summary rather than
 * verbatim reasoning tokens. Matches Pi's heuristic plus Gemini models, whose
 * ACP thought chunks arrive as multi-second summary bursts.
 */
export function isAcpSummarizedThinkingModel(model?: string): boolean {
  if (!model) return false;
  return /claude/i.test(model)
    || /gemini/i.test(model)
    || /(?:^|\/)(?:gpt-(?!image)[56]|codex-gpt|o[134](?:-|$))/i.test(model);
}

function createAcpSpeedMeter(model?: string): CalibratedTokenSpeedMeter {
  const summarized = isAcpSummarizedThinkingModel(model);
  const isClaude = Boolean(model && /claude/i.test(model));
  return new CalibratedTokenSpeedMeter({
    estimate: estimateWordTokens,
    ...(isClaude
      ? { summaryLeadTokens: CLAUDE_SUMMARY_LEAD_TOKENS, thinkingScale: CLAUDE_THINKING_SUMMARY_SCALE, summarizedThinking: true }
      : summarized
        ? { summarizedThinking: true }
        : { thinkingScale: 1, summarizedThinking: false }),
  });
}

export class AcpGenerationTiming {
  private readonly now: () => number;
  private readonly onInvalidated: () => void;
  private model: string;
  private meter: CalibratedTokenSpeedMeter;

  private active = false;
  private reliable = true;
  private turnStartedAt = 0;
  private requestStartedAt = 0;
  /** Unpaused active model wall time accumulated since the last settled request. */
  private unsettledActiveWallMs = 0;
  private pauseStartedAt: number | null = null;
  private reportedOutputTokens = 0;
  private settledRequestOutput = 0;
  private settledRequestCount = 0;
  private settledRequestThoughtTokens = 0;
  private allSettledRequestsReportedThought = true;
  private stepStreamed = false;
  private stepSettledByRequestUsage = false;
  private stepPairedByContinuation = false;
  private currentStepUnstreamed = false;
  private unpairedSteps = 0;
  private observedSteps = 0;
  private lastToolBoundaryAt: number | null = null;
  private lastToolStepPaired = false;
  private interactionContinuedToolBatch = false;
  private lastUnpairedStep: { wallEnd: number; requestWallMs: number } | null = null;
  private publishedSpeed = false;
  private hadLiveRate = false;

  private readonly pendingToolIds = new Set<string>();
  private readonly settledToolIds = new Set<string>();
  private readonly pendingInteractionIds = new Set<string>();

  private heartbeatAt: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(model = '', now: () => number = Date.now, onInvalidated: () => void = () => {}) {
    this.now = now;
    this.onInvalidated = onInvalidated;
    this.model = model;
    this.meter = createAcpSpeedMeter(model);
  }

  /** Reconfigures the meter when the session switches models. */
  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    if (!this.active) {
      // Drop learned token ratios from the previous model so the new model calibrates cleanly.
      this.meter = createAcpSpeedMeter(model);
      return;
    }
    const summarized = isAcpSummarizedThinkingModel(model);
    if (model && /claude/i.test(model)) {
      this.meter.assumeThinkingSummaryScale(CLAUDE_THINKING_SUMMARY_SCALE, true);
    } else if (summarized) {
      this.meter.setSummarizedThinking(true);
    } else {
      this.meter.assumeThinkingSummaryScale(1, false);
    }
  }

  /** Resets per-turn timing state while keeping learned model calibration scales. */
  beginTurn(now = this.now()): void {
    this.stopHeartbeat();
    this.meter.reset();
    this.active = true;
    this.reliable = true;
    this.turnStartedAt = now;
    this.requestStartedAt = now;
    this.unsettledActiveWallMs = 0;
    this.pauseStartedAt = null;
    this.reportedOutputTokens = 0;
    this.settledRequestOutput = 0;
    this.settledRequestCount = 0;
    this.settledRequestThoughtTokens = 0;
    this.allSettledRequestsReportedThought = true;
    this.stepStreamed = false;
    this.stepSettledByRequestUsage = false;
    this.stepPairedByContinuation = false;
    this.currentStepUnstreamed = false;
    this.unpairedSteps = 0;
    this.observedSteps = 0;
    this.lastToolBoundaryAt = null;
    this.lastToolStepPaired = false;
    this.interactionContinuedToolBatch = false;
    this.lastUnpairedStep = null;
    this.publishedSpeed = false;
    this.hadLiveRate = false;
    this.pendingToolIds.clear();
    this.settledToolIds.clear();
    this.pendingInteractionIds.clear();
    this.startHeartbeat(now);
  }

  /**
   * Feeds a streamed `agent_message_chunk` or `agent_thought_chunk` delta.
   * Returns true when a live `status` refresh carrying a non-empty speed snapshot is due.
   */
  observeChunk(kind: 'visible' | 'thinking', text: string, now = this.now()): boolean {
    if (!this.active || !text) return false;
    this.sampleClock(now);
    if (!this.reliable) return false;
    // Waiting on an interactive permission/elicitation card cannot be model streaming.
    if (this.pendingInteractionIds.size > 0) return false;
    // Some ACP agents leave background/async tools open while the model starts its next step.
    // Streaming text/thinking proves the model is actively generating again.
    if (this.pendingToolIds.size > 0) {
      for (const toolId of this.pendingToolIds) this.settledToolIds.add(toolId);
      this.pendingToolIds.clear();
      this.closeToolPauseBoundary(now, false);
    }
    this.ensureHeartbeat(now);
    this.lastToolBoundaryAt = null;
    this.lastToolStepPaired = false;
    this.lastUnpairedStep = null;
    this.stepStreamed = true;
    this.stepSettledByRequestUsage = false;
    this.stepPairedByContinuation = false;
    this.currentStepUnstreamed = false;
    const due = this.meter.recordDelta(text, now, kind);
    const firstLive = !this.hadLiveRate && this.meter.hasLiveRate;
    if (firstLive) this.hadLiveRate = true;
    if (!due && !firstLive) return false;
    const snapshot = this.meter.snapshot(now);
    if (!snapshot) return false;
    this.publishedSpeed = true;
    return true;
  }

  /**
   * Pauses generation while a tool executes and re-arms request timing once all open
   * tools and interactive prompts finish. Returns true when a status refresh should
   * reflect the transition to `streaming: false`.
   */
  observeToolCall(toolCallId: string, status: AcpToolCallStatus | undefined, now = this.now()): boolean {
    if (!this.active || !toolCallId) return false;
    this.sampleClock(now);
    const terminal = status === 'completed' || status === 'failed';
    if (terminal) {
      const wasPending = this.pendingToolIds.delete(toolCallId);
      this.settledToolIds.add(toolCallId);
      if (wasPending && !this.isPaused()) {
        this.closeToolPauseBoundary(now, true);
        this.startHeartbeat(now);
      }
      return false;
    }
    if (this.pendingToolIds.has(toolCallId) || this.settledToolIds.has(toolCallId)) return false;
    if (!this.isPaused()) {
      const continuation = this.isWithinSameStepToolGap(now);
      if (!continuation) {
        this.lastUnpairedStep = null;
        if (!this.stepSettledByRequestUsage) {
          this.unsettledActiveWallMs += Math.max(0, now - this.requestStartedAt);
        }
      }
      this.lastToolBoundaryAt = null;
      if (!this.stepStreamed && !this.stepSettledByRequestUsage) {
        if (continuation) {
          this.stepPairedByContinuation = true;
        } else {
          this.lastToolStepPaired = false;
          this.currentStepUnstreamed = true;
        }
      } else {
        this.lastToolStepPaired = false;
      }
      this.meter.pause(now);
      this.pauseStartedAt = now;
      this.stopHeartbeat();
      this.pendingToolIds.add(toolCallId);
      return this.publishedSpeed && this.reliable;
    }
    this.pendingToolIds.add(toolCallId);
    return false;
  }

  /** Pauses generation during a permission approval, elicitation form, or verification wait. */
  pauseInteraction(id: string, now = this.now()): boolean {
    if (!this.active || !id || this.pendingInteractionIds.has(id)) return false;
    this.sampleClock(now);
    const wasIdle = !this.isPaused();
    this.pendingInteractionIds.add(id);
    if (!wasIdle) return false;
    this.interactionContinuedToolBatch = this.isWithinSameStepToolGap(now);
    if (!this.interactionContinuedToolBatch) {
      this.unsettledActiveWallMs += Math.max(0, now - this.requestStartedAt);
    }
    this.meter.pause(now);
    this.pauseStartedAt = now;
    this.stopHeartbeat();
    return this.publishedSpeed && this.reliable;
  }

  /** Resumes the model request clock after an interactive wait resolves. */
  resumeInteraction(id: string, now = this.now()): void {
    if (!this.active || !this.pendingInteractionIds.delete(id)) return;
    if (!this.isPaused()) {
      this.pauseStartedAt = null;
      this.requestStartedAt = now;
      if (this.interactionContinuedToolBatch) {
        // Carry the tool-batch window across human approval time so a subsequent
        // tool call from the same LLM response is not misclassified as a new step.
        this.lastToolBoundaryAt = now;
        this.interactionContinuedToolBatch = false;
      }
      this.startHeartbeat(now);
    }
  }

  /**
   * Pauses generation at an accepted same-turn steer boundary so wait time before the
   * steered reply starts streaming is excluded.
   */
  noteSteerInjected(now = this.now()): void {
    if (!this.active) return;
    this.sampleClock(now);
    this.meter.pause(now);
    this.lastToolBoundaryAt = null;
    this.lastToolStepPaired = false;
    this.requestStartedAt = now;
  }

  /**
   * Settles one completed LLM request reported via `usage_update._meta.cindy.requestUsage`.
   * Returns true when a live `status` refresh should publish the settled reading.
   */
  observeRequestUsage(requestUsage: AcpCindyRequestUsage, now = this.now()): boolean {
    if (!this.active) return false;
    this.sampleClock(now);
    if (!this.reliable) return false;
    const settlingLastUnpaired = !this.stepStreamed
      && !this.stepSettledByRequestUsage
      && this.lastUnpairedStep !== null
      && (!this.isPaused() || this.stepPairedByContinuation);
    const nextTotal = this.settledRequestOutput + requestUsage.outputTokens;
    const wallEnd = settlingLastUnpaired
      ? this.lastUnpairedStep!.wallEnd
      : (this.pauseStartedAt ?? now);
    const requestWallMs = settlingLastUnpaired
      ? this.lastUnpairedStep!.requestWallMs
      : this.unsettledActiveWallMs + (this.isPaused() ? 0 : Math.max(0, wallEnd - this.requestStartedAt));
    const server = requestUsage.durationMs !== undefined
      ? { tokens: requestUsage.outputTokens, ms: requestUsage.durationMs }
      : undefined;
    this.meter.settle(nextTotal, wallEnd, requestUsage.thoughtTokens, requestWallMs, server);
    this.settledRequestOutput = nextTotal;
    this.settledRequestCount += 1;
    this.reportedOutputTokens = nextTotal;
    if (requestUsage.thoughtTokens !== undefined) {
      this.settledRequestThoughtTokens += requestUsage.thoughtTokens;
    } else {
      this.allSettledRequestsReportedThought = false;
    }
    if (settlingLastUnpaired) {
      this.unsettledActiveWallMs = Math.max(0, this.unsettledActiveWallMs - this.lastUnpairedStep!.requestWallMs);
      this.unpairedSteps = Math.max(0, this.unpairedSteps - 1);
      this.lastUnpairedStep = null;
      this.lastToolStepPaired = true;
      if (this.isPaused()) {
        this.stepSettledByRequestUsage = true;
        this.currentStepUnstreamed = false;
      }
    } else {
      if (this.stepSettledByRequestUsage && this.unpairedSteps > 0) {
        this.unpairedSteps -= 1;
      }
      this.unsettledActiveWallMs = 0;
      this.lastUnpairedStep = null;
      this.lastToolBoundaryAt = null;
      this.lastToolStepPaired = false;
      this.stepSettledByRequestUsage = true;
      this.stepPairedByContinuation = false;
      this.currentStepUnstreamed = false;
      this.stepStreamed = false;
      if (!this.isPaused()) {
        this.requestStartedAt = now;
      }
    }
    const snapshot = this.meter.snapshot(now);
    if (!snapshot) return false;
    this.publishedSpeed = true;
    return true;
  }

  /**
   * Settles an intermediate `session/prompt` response inside the same turn (e.g. before
   * account verification recovery runs a continuation prompt).
   */
  observeIntermediatePromptUsage(
    usage: AcpTurnUsage | undefined,
    thoughtTokens: number | undefined,
    now = this.now(),
  ): void {
    if (!this.active || !usage || !this.reliable) return;
    this.sampleClock(now);
    if (!this.reliable) return;
    const remaining = usage.outputTokens - this.settledRequestOutput;
    if (remaining <= 0) return;
    if (this.hasUnpairedSteps()) {
      this.unpairedSteps = Math.max(1, this.unpairedSteps);
      this.meter.pause(now);
      return;
    }
    const stepThought = this.resolveFinalThoughtTokens(thoughtTokens);
    const requestWallMs = this.unsettledActiveWallMs
      + (this.isPaused() ? 0 : Math.max(0, now - this.requestStartedAt));
    this.meter.settle(usage.outputTokens, now, stepThought, requestWallMs);
    this.unsettledActiveWallMs = 0;
    this.lastUnpairedStep = null;
    this.settledRequestOutput = usage.outputTokens;
    this.settledRequestCount += 1;
    this.reportedOutputTokens = usage.outputTokens;
    if (stepThought !== undefined) this.settledRequestThoughtTokens += stepThought;
    else this.allSettledRequestsReportedThought = false;
    this.stepSettledByRequestUsage = true;
    this.stepPairedByContinuation = false;
    this.currentStepUnstreamed = false;
    this.stepStreamed = false;
    if (!this.isPaused()) {
      this.requestStartedAt = now;
    }
  }

  /**
   * Finalizes the turn and returns timing metadata for `acp/prompt_end` plus whether
   * a final settled `status` snapshot should be pushed before `done`.
   */
  finishTurn(
    usage: AcpTurnUsage | undefined,
    thoughtTokens: number | undefined,
    now = this.now(),
  ): { timing: AcpTurnTiming; publishFinalStatus: boolean } {
    const wasActive = this.active;
    this.sampleClock(now);
    this.stopHeartbeat();
    const turnDurationMs = wasActive ? Math.max(0, now - this.turnStartedAt) : 0;
    const hadUnpaired = this.hasUnpairedSteps();

    if (!wasActive || !this.reliable) {
      this.meter.invalidate();
      this.active = false;
      return {
        timing: turnDurationMs > 0 ? { turnDurationMs } : {},
        publishFinalStatus: false,
      };
    }

    const finalOutput = usage?.outputTokens;
    let settledFinalStep = false;
    if (finalOutput !== undefined && finalOutput > this.settledRequestOutput && !hadUnpaired) {
      const stepThought = this.resolveFinalThoughtTokens(thoughtTokens);
      const requestWallMs = this.unsettledActiveWallMs
        + (this.isPaused() ? 0 : Math.max(0, now - this.requestStartedAt));
      this.meter.settle(finalOutput, now, stepThought, requestWallMs);
      this.unsettledActiveWallMs = 0;
      this.settledRequestOutput = finalOutput;
      this.reportedOutputTokens = finalOutput;
      settledFinalStep = true;
    } else if (this.settledRequestCount > 0 && this.stepStreamed) {
      this.meter.finishUnreportedRequest(now);
    }
    this.meter.stop(hadUnpaired ? undefined : finalOutput, now);
    // Preserve provider-reported whole-turn thoughtTokens when intermediate steps lacked
    // per-request thought splits (e.g. Antigravity requestUsage or unpaired tool steps),
    // without fabricating per-request strokes on `marks`.
    const coveredByPerRequestThought = thoughtTokens !== undefined && (
      (settledFinalStep && (this.settledRequestCount === 0 || this.allSettledRequestsReportedThought))
      || (!hadUnpaired && this.settledRequestCount > 0 && this.allSettledRequestsReportedThought
        && finalOutput !== undefined && finalOutput <= this.settledRequestOutput)
    );
    if (thoughtTokens !== undefined && finalOutput !== undefined && finalOutput > 0 && !coveredByPerRequestThought) {
      const fallbackRequests = Math.max(
        1,
        this.observedSteps + (this.stepStreamed || this.currentStepUnstreamed ? 1 : 0),
      );
      this.meter.setTurnThinkingSummary(thoughtTokens, finalOutput, fallbackRequests);
    }

    const finalSnapshot = this.meter.snapshot(now);
    const trace = this.meter.trace();
    const hasMeasuredAverage = finalSnapshot?.measurement?.average !== null
      && finalSnapshot?.measurement?.average !== undefined;
    const durationMs = finalOutput !== undefined
      && finalOutput > 0
      && !hadUnpaired
      && hasMeasuredAverage
      && finalSnapshot
      && finalSnapshot.elapsedMs > 0
      ? Math.round(finalSnapshot.elapsedMs)
      : undefined;

    const timing: AcpTurnTiming = {
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(turnDurationMs > 0 ? { turnDurationMs } : {}),
      ...(trace ? { generationTrace: trace } : {}),
    };
    const publishFinalStatus = Boolean(
      finalSnapshot && (this.publishedSpeed || finalSnapshot.measurement?.latest !== null || hasMeasuredAverage),
    );
    this.active = false;
    return { timing, publishFinalStatus };
  }

  /** Builds a `status` payload attaching live generation timing and `tokenSpeed`. */
  statusData(usage: UsageSnapshot, now = this.now()): UsageSnapshot {
    const tokenSpeed: TokenSpeedSnapshot | undefined = this.reliable ? this.meter.snapshot(now) : undefined;
    const elapsedMs = tokenSpeed?.elapsedMs ?? 0;
    return attachLiveGeneration(usage, {
      ...(tokenSpeed ? { tokenSpeed } : {}),
      outputTokens: this.reportedOutputTokens,
      durationMs: elapsedMs,
      openStartedAt: this.active && !this.isPaused()
        ? this.requestStartedAt
        : null,
      reliable: this.reliable,
    });
  }

  /** Releases heartbeat timers when the session closes. */
  dispose(): void {
    this.stopHeartbeat();
    this.active = false;
  }

  private isPaused(): boolean {
    return this.pendingToolIds.size > 0 || this.pendingInteractionIds.size > 0;
  }

  private currentStepIsUnpaired(): boolean {
    return this.currentStepUnstreamed
      && !this.stepSettledByRequestUsage
      && !this.stepPairedByContinuation;
  }

  private hasUnpairedSteps(): boolean {
    return this.unpairedSteps > 0 || this.currentStepIsUnpaired();
  }

  private isWithinSameStepToolGap(now: number): boolean {
    return !this.stepStreamed
      && !this.stepSettledByRequestUsage
      && this.lastToolBoundaryAt !== null
      && now >= this.lastToolBoundaryAt
      && now - this.lastToolBoundaryAt < ACP_SAME_STEP_TOOL_CONTINUATION_GAP_MS;
  }

  private closeToolPauseBoundary(now: number, allowContinuation: boolean): void {
    const wasUnpaired = this.currentStepIsUnpaired();
    if (!this.stepPairedByContinuation) {
      this.observedSteps += 1;
    }
    if (wasUnpaired) {
      this.unpairedSteps += 1;
      this.lastUnpairedStep = {
        wallEnd: this.pauseStartedAt ?? now,
        requestWallMs: this.unsettledActiveWallMs,
      };
    } else if (!this.stepPairedByContinuation || this.stepSettledByRequestUsage) {
      this.lastUnpairedStep = null;
    }
    const stepPaired = this.stepPairedByContinuation
      ? (this.lastToolStepPaired || this.stepSettledByRequestUsage)
      : !wasUnpaired;
    this.lastToolStepPaired = allowContinuation && stepPaired;
    this.lastToolBoundaryAt = allowContinuation ? now : null;
    this.interactionContinuedToolBatch = false;
    this.stepStreamed = false;
    this.stepSettledByRequestUsage = false;
    this.stepPairedByContinuation = false;
    this.currentStepUnstreamed = false;
    this.pauseStartedAt = null;
    this.requestStartedAt = now;
  }

  private resolveFinalThoughtTokens(turnThoughtTokens: number | undefined): number | undefined {
    if (turnThoughtTokens === undefined) return undefined;
    if (this.settledRequestCount === 0) return turnThoughtTokens;
    if (this.allSettledRequestsReportedThought) {
      return Math.max(0, turnThoughtTokens - this.settledRequestThoughtTokens);
    }
    return undefined;
  }

  private sampleClock(now: number): void {
    if (!this.reliable) return;
    if (this.heartbeatAt !== null) {
      if (now < this.heartbeatAt || now - this.heartbeatAt > ACP_GENERATION_HEARTBEAT_MS + ACP_GENERATION_SUSPEND_GAP_MS) {
        this.reliable = false;
        this.meter.invalidate();
        this.stopHeartbeat();
        if (this.active && this.publishedSpeed) this.onInvalidated();
        return;
      }
      this.heartbeatAt = now;
    }
  }

  private ensureHeartbeat(now: number): void {
    if (this.heartbeatTimer !== null || !this.reliable) return;
    this.startHeartbeat(now);
  }

  private startHeartbeat(now: number): void {
    this.stopHeartbeat();
    if (!this.reliable) return;
    this.heartbeatAt = now;
    const timer = setInterval(() => this.sampleClock(this.now()), ACP_GENERATION_HEARTBEAT_MS);
    timer.unref?.();
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.heartbeatAt = null;
  }
}
