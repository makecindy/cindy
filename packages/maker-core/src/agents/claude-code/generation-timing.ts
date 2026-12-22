import {
  CalibratedTokenSpeedMeter,
  CLAUDE_SUMMARY_LEAD_TOKENS,
  CLAUDE_THINKING_SUMMARY_SCALE,
  CLAUDE_TOOL_CALL_OVERHEAD_TOKENS,
  type SpeedCalibrationReport,
} from '../shared/calibrated-token-speed.js';

const CLAUDE_GENERATION_HEARTBEAT_MS = 5_000;
const CLAUDE_GENERATION_SUSPEND_GAP_MS = 30_000;

export interface ClaudeGenerationState {
  tokenSpeed: CalibratedTokenSpeedMeter;
  tokenSpeedToolByIndex: Map<number, string>;
  startedAt: number | null;
  durationMs: number;
  outputDurationMs: number;
  pendingToolIds: Set<string>;
  settledPauseIds: Set<string>;
  reliable: boolean;
  sawSubagent: boolean;
  parentStreamedOutputIncomplete: boolean;
  heartbeatAt: number | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

export function newClaudeGenerationState(): ClaudeGenerationState {
  return {
    tokenSpeed: new CalibratedTokenSpeedMeter({ summaryLeadTokens: CLAUDE_SUMMARY_LEAD_TOKENS }),
    tokenSpeedToolByIndex: new Map(),
    startedAt: null,
    durationMs: 0,
    outputDurationMs: 0,
    pendingToolIds: new Set(),
    settledPauseIds: new Set(),
    reliable: true,
    sawSubagent: false,
    parentStreamedOutputIncomplete: false,
    heartbeatAt: null,
    heartbeatTimer: null,
  };
}

function stopHeartbeat(state: ClaudeGenerationState): void {
  if (state.heartbeatTimer !== null) clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
  state.heartbeatAt = null;
}

function sampleHeartbeat(state: ClaudeGenerationState, now = Date.now()): void {
  const previous = state.heartbeatAt;
  if (
    previous !== null &&
    now - previous > CLAUDE_GENERATION_HEARTBEAT_MS + CLAUDE_GENERATION_SUSPEND_GAP_MS
  ) {
    state.reliable = false;
    state.tokenSpeed.invalidate();
  }
  state.heartbeatAt = now;
}

function startHeartbeat(state: ClaudeGenerationState): void {
  stopHeartbeat(state);
  state.heartbeatAt = Date.now();
  const timer = setInterval(() => sampleHeartbeat(state), CLAUDE_GENERATION_HEARTBEAT_MS);
  timer.unref?.();
  state.heartbeatTimer = timer;
}

function closeInterval(state: ClaudeGenerationState, endedAt: number): void {
  const startedAt = state.startedAt;
  state.startedAt = null;
  sampleHeartbeat(state);
  stopHeartbeat(state);
  if (startedAt === null) return;
  if (endedAt < startedAt) {
    state.reliable = false;
    state.tokenSpeed.invalidate();
    return;
  }
  state.durationMs += endedAt - startedAt;
}

export function resetClaudeGenerationTiming(state: ClaudeGenerationState): void {
  stopHeartbeat(state);
  state.tokenSpeed.reset();
  state.tokenSpeedToolByIndex.clear();
  state.startedAt = null;
  state.pendingToolIds.clear();
  state.settledPauseIds.clear();
  state.durationMs = 0;
  state.outputDurationMs = 0;
  state.reliable = true;
  state.sawSubagent = false;
  state.parentStreamedOutputIncomplete = false;
}

export function beginClaudeGeneration(state: ClaudeGenerationState, startedAt = Date.now()): void {
  if (state.startedAt === null && state.pendingToolIds.size === 0) {
    state.startedAt = startedAt;
    startHeartbeat(state);
  }
}

export function beginClaudeGenerationAtRequestStart(
  state: ClaudeGenerationState,
  startedAt = Date.now(),
): void {
  for (const pauseId of state.pendingToolIds) state.settledPauseIds.add(pauseId);
  state.pendingToolIds.clear();
  beginClaudeGeneration(state, startedAt);
}

export function pauseClaudeGeneration(
  state: ClaudeGenerationState,
  pauseId: string,
  pausedAt = Date.now(),
): void {
  if (!pauseId) {
    state.reliable = false;
    return;
  }
  if (state.pendingToolIds.has(pauseId)) return;
  if (state.settledPauseIds.has(pauseId)) return;
  if (state.pendingToolIds.size === 0) {
    if (state.startedAt === null) state.reliable = false;
    else closeInterval(state, pausedAt);
  }
  state.pendingToolIds.add(pauseId);
}

export function resumeClaudeGeneration(
  state: ClaudeGenerationState,
  pauseId: string,
  resumedAt = Date.now(),
): void {
  if (state.settledPauseIds.has(pauseId)) return;
  if (!state.pendingToolIds.delete(pauseId)) {
    state.reliable = false;
    return;
  }
  state.settledPauseIds.add(pauseId);
  if (state.pendingToolIds.size === 0) {
    state.startedAt = resumedAt;
    startHeartbeat(state);
  }
}

export function finalizeClaudeGeneration(
  state: ClaudeGenerationState,
  completedAt = Date.now(),
): void {
  if (state.pendingToolIds.size > 0) {
    state.reliable = false;
    state.startedAt = null;
    stopHeartbeat(state);
    return;
  }
  closeInterval(state, completedAt);
}

export function markClaudeGenerationUnreliable(state: ClaudeGenerationState): void {
  state.reliable = false;
}

export function noteClaudeSubagent(state: ClaudeGenerationState): void {
  state.sawSubagent = true;
}

export function noteClaudeParentStreamedOutputIncomplete(state: ClaudeGenerationState): void {
  state.parentStreamedOutputIncomplete = true;
}

export interface ClaudeSpeedStreamEvent {
  type?: string;
  index?: number;
  delta?: Record<string, unknown>;
  content_block?: { type?: string; name?: string };
  message?: { model?: string };
}

export function observeClaudeSpeedEvent(
  state: ClaudeGenerationState,
  event: ClaudeSpeedStreamEvent,
  now = Date.now(),
): boolean {
  const speed = state.tokenSpeed;
  const tools = state.tokenSpeedToolByIndex;
  const index = typeof event.index === 'number' ? event.index : 0;
  switch (event.type) {
    case 'message_start': {
      tools.clear();
      const isClaudeModel = /claude/i.test(event.message?.model ?? '');
      speed.assumeThinkingSummaryScale(
        isClaudeModel ? CLAUDE_THINKING_SUMMARY_SCALE : 1,
        isClaudeModel,
      );
      return false;
    }
    case 'content_block_start': {
      const type = event.content_block?.type;
      speed.start(now, type === 'thinking' || type === 'redacted_thinking' ? 'thinking' : 'visible');
      if (type !== 'tool_use') return false;
      tools.set(index, event.content_block?.name ?? '');
      return speed.recordTokens(CLAUDE_TOOL_CALL_OVERHEAD_TOKENS, now, 'visible');
    }
    case 'content_block_delta': {
      const delta = event.delta;
      if (delta?.type === 'thinking_delta') {
        if (typeof delta.estimated_tokens === 'number') return speed.recordTokens(delta.estimated_tokens, now);
        return typeof delta.thinking === 'string' ? speed.recordDelta(delta.thinking, now, 'thinking') : false;
      }
      const text = delta?.type === 'input_json_delta' ? (tools.has(index) ? delta.partial_json : undefined) : delta?.text;
      return typeof text === 'string' ? speed.recordDelta(text, now) : false;
    }
    case 'content_block_stop':
      if (tools.has(index)) speed.pause(now);
      return false;
    default:
      return false;
  }
}

export function settleClaudeSpeedRequest(
  state: ClaudeGenerationState,
  turnOutputTokens: number,
  usage: { output_tokens?: unknown; output_tokens_details?: unknown } | undefined,
  now = Date.now(),
): SpeedCalibrationReport | undefined {
  if (typeof usage?.output_tokens !== 'number') return undefined;
  const details = usage?.output_tokens_details as { thinking_tokens?: unknown } | undefined;
  const thinkingTokens = typeof details?.thinking_tokens === 'number' ? details.thinking_tokens : undefined;
  return state.tokenSpeed.settle(turnOutputTokens, now, thinkingTokens);
}
