import { isPiPlan, PiPlan } from './plan.js';
import { markPiResponsesCompletion, type PiResponsesCompletion } from './responses-completion.js';
import { piToolMarkupProjection } from './tool-markup-projection.js';
import { isReasoningDominatedOutputLimit, parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { parseChineseTimeOfDayResetAt } from '@cindy/maker-shared/usage-limit-reset';
import { nativeToolMediaFields } from '@cindy/maker-shared/tool-process-media';

import { randomUUID } from 'node:crypto';
import { modelRetryCounts, OPEN_CODE_GO_REGION_GUIDANCE } from '@cindy/maker-shared/agent-input-projection';
import { formatTerminalRateLimitRetryMessage, TERMINAL_RATE_LIMIT_RETRY_REASON } from '../codex/terminal-rate-limit-retry.js';
import { PI_NATIVE_SUBAGENT_DISPLAY_NAME } from './session-tree.js';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import type { StartSessionOptions } from '../base-agent.js';
import type { Logger } from '../../interfaces/logger.js';
import { PI_SUBAGENT_RUNTIME_TOOL_NAME, PI_SUBAGENT_TOOL_NAME, subagentSpawnResultIndicatesRunning } from '@cindy/maker-shared/agent-task';
import {
  extractNonSecretErrorSignals,
  extractProviderSafetyRefusalCategory,
  isProviderSafetyRefusalError,
  isSafetyRefusalStopReason,
  isTlsCertificateError,
  TLS_CERTIFICATE_ERROR_REASON,
  matchesDeterministicUsageExhaustionText,
  matchesProviderRecoveryText,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
  type NonSecretErrorSignals,
} from '@cindy/maker-shared/error-redaction';
import {
  holdStandaloneStopTokenDelta,
  stripInternalWebCitations,
  type StandaloneStopTokenHold,
} from '@cindy/maker-shared/internal-citation';
import type { AgentEvent, AgentTaskUpdateEventData, UsageSnapshot } from '../../types/index.js';
import type { AsyncQueue } from '../shared/async-queue.js';
import { attachLiveGeneration } from '../shared/live-generation-snapshot.js';
import { CalibratedTokenSpeedMeter, estimateWordTokens } from '../shared/calibrated-token-speed.js';
import { RequestUsageTracker, type UsageSegment } from '../shared/usage-tracker.js';
import { createModelRequestIdentity, MODEL_REQUEST_USAGE, MODEL_SUBAGENT_USAGE, type ModelRequestIdentity } from '../shared/tool-lifecycle.js';
import {
  UPSTREAM_OVERLOAD_REASON,
  formatOverloadRetryMessage,
  parseOverloadError,
} from '../shared/overload-error.js';
import {
  CONTEXT_OVERFLOW_REASON,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
  isContextOverflowErrorMessage,
  llamaContextSizeRejection,
} from '@cindy/maker-shared/context-overflow-error';
import {
  UPSTREAM_STREAM_INTERRUPTED_REASON,
  isStreamInterruptedErrorMessage,
} from '../shared/stream-interrupt-error.js';
import {
  UNSUPPORTED_REQUEST_OPTION_REASON,
  isUnsupportedRequestOptionErrorMessage,
} from '../shared/unsupported-request-option-error.js';
import { isNetworkishErrorMessage, PI_GATEWAY_DROP_REASON } from '../shared/network-error.js';
import { isContextModeDoctorToolName } from './context-mode-doctor-path.js';
import type { PiRpcEvent } from './rpc-client.js';
import {
  parsePiSubagentProgress,
  type PiSubagentUsage,
  type PiSubagentUsageSegment,
} from './subagent-progress.js';

interface PiUsage {
  reasoning?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
  cacheWrite1h?: number;
  service_tier?: string;
}

export function piSubagentUsage(taskId: string, segmentId: string, includedInTurnTotal: boolean) {
  const childId = JSON.stringify([taskId, segmentId.replace(/:\d+$/, '')]);
  return { [MODEL_SUBAGENT_USAGE]: { childId, includedInTurnTotal } };
}

interface PiUsageReceipt extends UsageSegment {
  recordedAt: number;
  unpriced?: boolean;
}

interface PiAssistantMessage {
  cindyCacheRecoveryHandled?: boolean;
  role: 'assistant';
  api?: string;
  provider?: string;
  content?: Array<Record<string, unknown>>;
  usage?: PiUsage;
  duration?: number;
  timestamp?: number;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}

export interface PiRequestModelLimits {
  provider?: string;
  model?: string;
  contextWindow?: number;
  workingContextWindow?: number;
  maxOutputTokens?: number;
}

interface PiPendingAssistantError {
  message: string;
  sdkError: string;
  piCacheCompatibility?: import('./cache-compatibility.js').PiCacheCompatibility;
  usageResetAt?: number;
  errorStatus?: number;
  suppressReported400?: true;
  usageLimit?: true;
  refusalCategory?: string;
  reason?:
    | NonSecretErrorSignals['reason']
    | typeof UPSTREAM_OVERLOAD_REASON
    | typeof CONTEXT_OVERFLOW_REASON
    | typeof UPSTREAM_STREAM_INTERRUPTED_REASON
    | typeof PI_GATEWAY_DROP_REASON
    | typeof TLS_CERTIFICATE_ERROR_REASON
    | typeof UNSUPPORTED_REQUEST_OPTION_REASON
    | typeof PROVIDER_SAFETY_REFUSAL_REASON;
}

interface PiThinkingBlock {
  blockId: string;
  startedAt: number;
  redacted: boolean;
}

export interface PiTranslateContext {
  getCacheCompatibility?: () => import('./cache-compatibility.js').PiCacheCompatibility | undefined;
  cacheRecoveryHasOutput?: boolean;
  cacheRecoveryHandled?: boolean;
  logger: Logger;
  currentModel?: string;
  currentApi?: string;
  activeMessageApi?: string;
  activeMessageProvider?: string;
  activeMessageModel?: string;
  activeMessageHasThinking: boolean;
  activeMessageRequestLimits?: PiRequestModelLimits;
  pendingDispatchedRequestLimits?: PiRequestModelLimits;
  finalAssistantRequestApi?: string;
  finalAssistantRequestContextTokens?: number;
  finalAssistantRequestLimits?: PiRequestModelLimits;
  resolveRequestModelLimits?: (
    provider: string | undefined,
    model: string | undefined,
  ) => PiRequestModelLimits | undefined;
  getPriceVariant?: () => 'standard' | 'priority';
  resolveUsagePriceVariant?: StartSessionOptions['resolveUsagePriceVariant'];
  contextWindow: number;
  workingContextWindow?: number;
  maxOutputTokens?: number;
  turnTokens: number;
  turnInput: number;
  turnOutput: number;
  turnReasoning: number | undefined;
  finalAssistantUsage: OutputLimitDetails | undefined;
  turnMainOutput: number;
  turnMainOutputUsageComplete: boolean;
  unreportedEstimatedOutput: number;
  lastCalibratedTokens: number;
  turnCacheRead: number;
  turnCacheWrite: number;
  requestUsageTracker: RequestUsageTracker;
  pendingModelRequest?: ModelRequestIdentity | 'ambiguous';
  turnUsageSegments: (UsageSegment & { [MODEL_REQUEST_USAGE]?: ModelRequestIdentity })[];
  turnUsageSegmentsComplete: boolean;
  turnUsageSegmentSeq: number;
  pendingPriceVariants: Array<'standard' | 'priority'>;
  pendingRequestStartedAt?: number;
  pendingMessageStartedAt: number[];
  turnSettled: boolean;
  usageSettlementId: string;
  usageReceipts: PiUsageReceipt[];
  usageReceiptCursor: number;
  contextTokens: number;
  contextMeasured: boolean;
  preserveUnmeasuredContext?: boolean;
  costUsd: number;
  isStreaming: boolean;
  turnGeneration: number;
  pendingHostTurnStartToken: symbol | null;
  hostAbortRequestGeneration: number | null;
  hostAbortRequestTokens: Set<symbol>;
  hostAbortAfterReply: boolean;
  thinkingIdPrefix: string;
  thinkingSeq: number;
  thinkingBlocks: Map<number, PiThinkingBlock>;
  streamStopTokenByIndex: Map<number, StandaloneStopTokenHold>;
  finalAssistantText: string;
  finalAssistantStopReason: string | null;
  replyPhase: 'delivered' | 'agent-ended' | 'threshold-compaction' | null;
  pendingAssistantError: PiPendingAssistantError | null;
  pluginBlockedTurn: boolean;
  requestWindowExceeded?: boolean | { estimatedInput: number; contextWindow: number; outputReserve: number };
  terminalAssistantErrorEmitted: boolean;
  turnWallClockStartedAt: number;
  tokenSpeed: CalibratedTokenSpeedMeter;
  lastRunningStatus: string;
  turnStartPhraseActive: boolean;
  lastStatusPushAt: number;
  streamPhase: 'thinking' | 'generating' | null;
  deferredStatusText: string | null;
  deferredStatusTimer: ReturnType<typeof setTimeout> | null;
  activeToolStatusById: Map<string, string>;
  generationDurationMs: number;
  generationOpenAt: number;
  generationTimingReliable: boolean;
  generationHeartbeatAt: number;
  generationHeartbeatTimer: ReturnType<typeof setInterval> | null;
  generationHeartbeatReliable: boolean;
  delegatedUsage: Map<string, PiSubagentUsage>;
  delegatedUsageSegmentIds: Set<string>;
  delegatedUsageIncompleteTaskIds: Set<string>;
  subagentToolCalls: Map<string, AgentTaskUpdateEventData>;
  rewriteToolResultText?: (text: string) => string;
  toolNamesByCallId: Map<string, string>;
  plan: PiPlan;
  pendingPlans: Map<string, unknown>;
  pendingWorkerDispatches: Set<string>;
  workerDispatched: boolean;
  worktreeRequest?: StartSessionOptions['imProjectQuery'];
  activeCompaction: { generation: number; background: boolean; model?: string } | null;
}

const OPENAI_RESPONSES_APIS = new Set([
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
]);

const PI_RESPONSES_MIN_OUTPUT_TOKENS = 16;

export function isPiSummarizedThinkingModel(model?: string, api?: string): boolean {
  if (api && OPENAI_RESPONSES_APIS.has(api)) return true;
  if (!model) return false;
  return /claude/i.test(model) || /(?:^|\/)(?:gpt-(?!image)[56]|codex-gpt|o[134](?:-|$))/i.test(model);
}

export function setPiTranslateModel(
  ctx: PiTranslateContext,
  model?: string,
  api?: string,
): void {
  if (typeof model === 'string' && model.trim().length > 0) {
    ctx.currentModel = model.trim();
  }
  if (typeof api === 'string' && api.trim().length > 0) {
    ctx.currentApi = api.trim();
  }
  ctx.tokenSpeed.setSummarizedThinking(isPiSummarizedThinkingModel(model, api));
}

export const PI_DEFAULT_RUNNING_STATUS = 'Working…';

const PI_STATUS_THINKING = 'Thinking...';
const PI_STATUS_GENERATING = 'Generating...';
const PI_STATUS_EDITING_FILES = 'Editing files...';
const PI_STATUS_SEARCHING_WEB = 'Searching web...';
const PI_STATUS_GENERATING_IMAGE = 'Generating image...';
const PI_STATUS_SPAWNING_AGENT = 'Spawning agent...';
const PI_STATUS_COMPACTING = 'Compacting...';

const PI_STATUS_MIN_DWELL_MS = 300;

const PI_EDIT_FILE_TOOLS = new Set(['write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'applypatch']);

const PI_WEB_TOOLS = new Set(['web_fetch', 'web_search', 'webfetch', 'websearch', 'fetch', 'search']);

const PI_IMAGE_TOOLS = new Set(['generate_image', 'image_generation', 'imagegen', 'generateimage']);

export function createPiTranslateContext(
  logger: Logger,
  options?: { model?: string; api?: string },
): PiTranslateContext {
  return {
    logger,
    ...(typeof options?.model === 'string' && options.model.trim().length > 0
      ? { currentModel: options.model.trim() }
      : {}),
    getPriceVariant: undefined,
    contextWindow: 0,
    turnTokens: 0,
    turnInput: 0,
    turnOutput: 0,
    turnReasoning: undefined,
    finalAssistantUsage: undefined,
    activeMessageApi: undefined,
    activeMessageProvider: undefined,
    activeMessageModel: undefined,
    activeMessageHasThinking: false,
    activeMessageRequestLimits: undefined,
    pendingDispatchedRequestLimits: undefined,
    finalAssistantRequestApi: undefined,
    finalAssistantRequestContextTokens: undefined,
    finalAssistantRequestLimits: undefined,
    turnMainOutput: 0,
    turnMainOutputUsageComplete: true,
    unreportedEstimatedOutput: 0,
    lastCalibratedTokens: 0,
    turnCacheRead: 0,
    turnCacheWrite: 0,
    requestUsageTracker: new RequestUsageTracker(),
    turnUsageSegments: [],
    turnUsageSegmentsComplete: true,
    turnUsageSegmentSeq: 0,
    pendingPriceVariants: [],
    pendingRequestStartedAt: undefined,
    pendingMessageStartedAt: [],
    turnSettled: false,
    usageSettlementId: randomUUID(),
    usageReceipts: [],
    usageReceiptCursor: 0,
    contextTokens: 0,
    contextMeasured: false,
    costUsd: 0,
    isStreaming: false,
    turnGeneration: 0,
    pendingHostTurnStartToken: null,
    hostAbortRequestGeneration: null,
    hostAbortRequestTokens: new Set(),
    hostAbortAfterReply: false,
    thinkingIdPrefix: `pi-think-${randomUUID()}`,
    thinkingSeq: 0,
    thinkingBlocks: new Map(),
    streamStopTokenByIndex: new Map(),
    finalAssistantText: '',
    finalAssistantStopReason: null,
    replyPhase: null,
    turnWallClockStartedAt: 0,
    tokenSpeed: new CalibratedTokenSpeedMeter({
      estimate: estimateWordTokens,
      thinkingScale: 1,
      summarizedThinking: isPiSummarizedThinkingModel(options?.model, options?.api),
    }),
    lastRunningStatus: PI_DEFAULT_RUNNING_STATUS,
    turnStartPhraseActive: false,
    lastStatusPushAt: 0,
    streamPhase: null,
    deferredStatusText: null,
    deferredStatusTimer: null,
    activeToolStatusById: new Map(),
    generationDurationMs: 0,
    generationOpenAt: 0,
    generationTimingReliable: true,
    generationHeartbeatAt: 0,
    generationHeartbeatTimer: null,
    generationHeartbeatReliable: true,
    delegatedUsage: new Map(),
    delegatedUsageSegmentIds: new Set(),
    delegatedUsageIncompleteTaskIds: new Set(),
    subagentToolCalls: new Map(),
    toolNamesByCallId: new Map(),
    plan: new PiPlan(),
    pendingPlans: new Map(),
    pendingWorkerDispatches: new Set(),
    workerDispatched: false,
    pendingAssistantError: null,
    pluginBlockedTurn: false,
    terminalAssistantErrorEmitted: false,
    activeCompaction: null,
  };
}

export type PiHostAbortRequestToken = symbol;
export type PiHostTurnStartToken = symbol;

export function markPiHostTurnStartPending(ctx: PiTranslateContext): PiHostTurnStartToken {
  const token = Symbol('pi-host-turn-start');
  ctx.pendingHostTurnStartToken = token;
  return token;
}

export function rollbackPiHostTurnStart(
  ctx: PiTranslateContext,
  token: PiHostTurnStartToken,
): void {
  if (ctx.pendingHostTurnStartToken !== token) return;
  ctx.pendingHostTurnStartToken = null;
  if (ctx.hostAbortRequestGeneration === ctx.turnGeneration + 1) {
    clearPiHostAbortRequests(ctx);
  }
}

export function markPiHostAbortRequested(ctx: PiTranslateContext, afterReply = false): PiHostAbortRequestToken {
  const targetGeneration = !ctx.isStreaming && ctx.pendingHostTurnStartToken !== null
    ? ctx.turnGeneration + 1
    : ctx.turnGeneration;
  if (ctx.hostAbortRequestGeneration !== targetGeneration) {
    clearPiHostAbortRequests(ctx);
    ctx.hostAbortRequestGeneration = targetGeneration;
  }
  if (afterReply) ctx.hostAbortAfterReply = true;
  const token = Symbol('pi-host-abort-request');
  ctx.hostAbortRequestTokens.add(token);
  return token;
}

export function rollbackPiHostAbortRequest(
  ctx: PiTranslateContext,
  token: PiHostAbortRequestToken,
): void {
  ctx.hostAbortRequestTokens.delete(token);
  if (ctx.hostAbortRequestTokens.size === 0) clearPiHostAbortRequests(ctx);
}

export function isCurrentTurnHostAbortRequested(
  ctx: PiTranslateContext,
  includePendingTurn = false,
): boolean {
  return ctx.hostAbortRequestTokens.size > 0 && (
    ctx.hostAbortRequestGeneration === ctx.turnGeneration ||
    (includePendingTurn && !ctx.isStreaming && ctx.pendingHostTurnStartToken !== null &&
      ctx.hostAbortRequestGeneration === ctx.turnGeneration + 1)
  );
}

function clearPiHostAbortRequests(ctx: PiTranslateContext): void {
  ctx.hostAbortRequestTokens.clear();
  ctx.hostAbortRequestGeneration = null;
  ctx.hostAbortAfterReply = false;
}

const PI_GENERATION_HEARTBEAT_MS = 5_000;
const PI_GENERATION_SUSPEND_GAP_MS = 30_000;

function stopPiGenerationHeartbeat(ctx: PiTranslateContext): void {
  if (ctx.generationHeartbeatTimer !== null) clearInterval(ctx.generationHeartbeatTimer);
  ctx.generationHeartbeatTimer = null;
  ctx.generationHeartbeatAt = 0;
  ctx.generationOpenAt = 0;
}

export function pushPiTerminal(queue: AsyncQueue<AgentEvent>, ctx: PiTranslateContext, event: AgentEvent): void {
  if (event.type === 'done' && (event.data as { status?: string })?.status === 'cancelled') {
    const clear = ctx.plan.clear();
    if (clear) queue.push(clear);
  }
  ctx.plan = new PiPlan();
  queue.push(event);
}

function settlePiRun(ctx: PiTranslateContext): void {
  ctx.pendingPlans.clear();
  ctx.turnSettled = true;
  ctx.worktreeRequest = undefined;
  ctx.isStreaming = false;
  ctx.pendingModelRequest = undefined;
  ctx.pendingPriceVariants = [];
  ctx.pendingRequestStartedAt = undefined;
  ctx.pendingMessageStartedAt = [];
  ctx.tokenSpeed.stop(ctx.turnMainOutput + ctx.unreportedEstimatedOutput);
  stopPiGenerationHeartbeat(ctx);
  clearDeferredPhaseStatus(ctx);
  ctx.activeToolStatusById.clear();
  ctx.turnStartPhraseActive = false;
  ctx.streamPhase = null;
  ctx.lastRunningStatus = PI_DEFAULT_RUNNING_STATUS;
}

export function disposePiTranslateContext(ctx: PiTranslateContext): void {
  stopPiGenerationHeartbeat(ctx);
  clearDeferredPhaseStatus(ctx);
  ctx.activeToolStatusById.clear();
  ctx.isStreaming = false;
  ctx.pendingHostTurnStartToken = null;
  clearPiHostAbortRequests(ctx);
  ctx.pendingAssistantError = null;
  ctx.terminalAssistantErrorEmitted = false;
  ctx.activeCompaction = null;
  ctx.subagentToolCalls.clear();
  ctx.toolNamesByCallId.clear();
  ctx.pendingPlans.clear();
  ctx.pendingWorkerDispatches.clear();
  ctx.workerDispatched = false;
  ctx.worktreeRequest = undefined;
}

function samplePiGenerationHeartbeat(ctx: PiTranslateContext, now = Date.now()): void {
  if (
    ctx.generationHeartbeatAt > 0 &&
    now - ctx.generationHeartbeatAt >
      PI_GENERATION_HEARTBEAT_MS + PI_GENERATION_SUSPEND_GAP_MS
  ) {
    ctx.generationHeartbeatReliable = false;
    ctx.tokenSpeed.invalidate();
  }
  ctx.generationHeartbeatAt = now;
}

function startPiGenerationHeartbeat(ctx: PiTranslateContext): void {
  stopPiGenerationHeartbeat(ctx);
  ctx.generationHeartbeatReliable = true;
  ctx.generationHeartbeatAt = Date.now();
  ctx.generationOpenAt = ctx.generationHeartbeatAt;
  const timer = setInterval(() => samplePiGenerationHeartbeat(ctx), PI_GENERATION_HEARTBEAT_MS);
  timer.unref?.();
  ctx.generationHeartbeatTimer = timer;
}

export function usageSnapshotOf(ctx: PiTranslateContext): UsageSnapshot {
  return attachLiveGeneration(
    {
      requestUsage: ctx.requestUsageTracker.snapshot(),
      tokenUsage: ctx.turnTokens,
      contextTokens: ctx.contextTokens,
      contextWindow: ctx.workingContextWindow && ctx.workingContextWindow > 0
        ? Math.min(ctx.workingContextWindow, ctx.contextWindow) : ctx.contextWindow,
      costUsd: ctx.costUsd,
    },
    {
      tokenSpeed: ctx.tokenSpeed.snapshot(),
      outputTokens: ctx.turnOutput,
      durationMs: ctx.generationDurationMs,
      openStartedAt: ctx.generationOpenAt > 0 ? ctx.generationOpenAt : null,
      reliable: ctx.generationTimingReliable && ctx.generationHeartbeatReliable,
    },
  );
}

export function piDoneUsageSnapshot(
  ctx: PiTranslateContext,
): Omit<UsageSnapshot, 'contextTokens'> & { contextTokens?: number } {
  const snapshot = usageSnapshotOf(ctx);
  if (!ctx.preserveUnmeasuredContext || ctx.contextMeasured) return snapshot;
  const { contextTokens, ...remaining } = snapshot;
  return remaining;
}

export function pushPiTurnStartStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  text: string,
): void {
  const current = usageSnapshotOf(ctx);
  ctx.turnStartPhraseActive = true;
  ctx.lastStatusPushAt = Date.now();
  pushStatus(queue, ctx, text, true, {
    snapshot: {
      requestUsage: current.requestUsage,
      tokenUsage: 0,
      contextTokens: current.contextTokens,
      contextWindow: current.contextWindow,
      costUsd: current.costUsd,
    },
  });
}

export function pushPiTurnStartReset(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
): void {
  ctx.lastRunningStatus = PI_DEFAULT_RUNNING_STATUS;
  ctx.turnStartPhraseActive = false;
  pushStatus(queue, ctx, 'Done', false);
}

function clearDeferredPhaseStatus(ctx: PiTranslateContext): void {
  if (ctx.deferredStatusTimer) {
    clearTimeout(ctx.deferredStatusTimer);
    ctx.deferredStatusTimer = null;
  }
  ctx.deferredStatusText = null;
}

function scheduleDeferredPhaseStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  text: string,
  delayMs: number,
): void {
  clearDeferredPhaseStatus(ctx);
  ctx.deferredStatusText = text;
  const timer = setTimeout(() => {
    ctx.deferredStatusTimer = null;
    const pending = ctx.deferredStatusText;
    ctx.deferredStatusText = null;
    if (!pending || ctx.lastRunningStatus === pending) return;
    ctx.lastStatusPushAt = Date.now();
    pushStatus(queue, ctx, pending, true);
  }, delayMs);
  const unref = (timer as { unref?: () => void }).unref;
  if (typeof unref === 'function') unref.call(timer);
  ctx.deferredStatusTimer = timer;
}

function pushPiPhaseStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  text: string,
): void {
  if (ctx.lastRunningStatus === text && !ctx.turnStartPhraseActive) {
    clearDeferredPhaseStatus(ctx);
    return;
  }
  if (!ctx.turnStartPhraseActive) {
    const elapsed = Date.now() - ctx.lastStatusPushAt;
    if (elapsed < PI_STATUS_MIN_DWELL_MS) {
      scheduleDeferredPhaseStatus(queue, ctx, text, PI_STATUS_MIN_DWELL_MS - elapsed);
      return;
    }
  }
  clearDeferredPhaseStatus(ctx);
  ctx.turnStartPhraseActive = false;
  ctx.lastStatusPushAt = Date.now();
  pushStatus(queue, ctx, text, true);
}

function piToolStatusText(toolName: string): string {
  const name = toolName.toLowerCase();
  if (PI_EDIT_FILE_TOOLS.has(name)) return PI_STATUS_EDITING_FILES;
  if (PI_WEB_TOOLS.has(name)) return PI_STATUS_SEARCHING_WEB;
  if (PI_IMAGE_TOOLS.has(name)) return PI_STATUS_GENERATING_IMAGE;
  if (name === PI_SUBAGENT_RUNTIME_TOOL_NAME || name === PI_SUBAGENT_TOOL_NAME) {
    return PI_STATUS_SPAWNING_AGENT;
  }
  return `Running ${toolName}…`;
}

function pushStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  text: string,
  isRunning: boolean,
  extras?: Pick<AgentEvent, 'turnScope'> & {
    contextSnapshotAuthoritative?: true;
    snapshot?: UsageSnapshot;
  },
): void {
  if (isRunning) ctx.lastRunningStatus = text;
  else clearDeferredPhaseStatus(ctx);
  const snapshot = extras?.snapshot
    ?? (text === 'Done' && !isRunning ? piDoneUsageSnapshot(ctx) : usageSnapshotOf(ctx));
  queue.push({
    type: 'status',
    data: {
      status: text, ...snapshot, isRunning,
      ...(extras?.contextSnapshotAuthoritative ? { contextSnapshotAuthoritative: true } : {}),
    },
    source: 'pi',
    ...(extras?.turnScope ? { turnScope: extras.turnScope } : {}),
  });
}

export function recordPiRequestStartedAt(ctx: PiTranslateContext, startedAt: number = Date.now()): void {
  if (Number.isFinite(startedAt) && startedAt > 0) {
    ctx.pendingRequestStartedAt = startedAt;
  }
}

export function beginPiModelRequest(ctx: PiTranslateContext): ModelRequestIdentity {
  const identity = createModelRequestIdentity();
  ctx.pendingModelRequest = ctx.pendingModelRequest === undefined ? identity : 'ambiguous';
  return identity;
}

function applyUsage(
  ctx: PiTranslateContext,
  usage: PiUsage | undefined,
  model?: string,
  priceVariant?: 'standard' | 'priority',
  observedRequestedAt?: number,
): void {
  const identity = ctx.pendingModelRequest;
  if (identity !== 'ambiguous') ctx.pendingModelRequest = undefined;
  const dispatchedAt = ctx.pendingRequestStartedAt;
  ctx.pendingRequestStartedAt = undefined;
  const messageStartedAt = ctx.pendingMessageStartedAt.shift();
  const requestedAt =
    dispatchedAt ??
    observedRequestedAt ??
    (identity && identity !== 'ambiguous' ? identity.requestStartedAt : undefined) ??
    messageStartedAt;
  if (!usage) return;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  ctx.turnTokens += input + output;
  ctx.turnInput += input;
  ctx.turnOutput += output;
  const reasoning = parseOutputLimitDetails({
    outputTokens: output, reasoningTokens: usage.reasoning,
  })?.reasoningTokens;
  if (reasoning !== undefined) ctx.turnReasoning = (ctx.turnReasoning ?? 0) + reasoning;
  ctx.turnMainOutput += output;
  ctx.turnCacheRead += cacheRead;
  ctx.turnCacheWrite += cacheWrite;
  const requestContextTokens = input + cacheRead + cacheWrite;
  if (requestContextTokens > 0) {
    ctx.contextTokens = requestContextTokens;
    ctx.contextMeasured = true;
  }
  const cost = usage.cost?.total;
  if (typeof cost === 'number' && Number.isFinite(cost)) ctx.costUsd += cost;
  ctx.requestUsageTracker.ingest({ model, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreateTokens: cacheWrite });
  ctx.turnUsageSegments.push({
    id: `pi:${++ctx.turnUsageSegmentSeq}`,
    ...(model ? { model } : {}),
    inputTokens: input,
    outputTokens: output,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    cacheReadTokens: cacheRead,
    cacheCreateTokens: cacheWrite,
    ...(typeof cost === 'number' && Number.isFinite(cost) ? { costUsd: cost } : {}),
    ...(priceVariant ? { priceVariant } : {}),
    ...(requestedAt !== undefined && Number.isFinite(requestedAt) && requestedAt > 0
      ? { requestedAt }
      : {}),
  });
  ctx.usageReceipts.push({ ...ctx.turnUsageSegments.at(-1)!, recordedAt: Date.now() });
  if (identity && identity !== 'ambiguous') ctx.turnUsageSegments.at(-1)![MODEL_REQUEST_USAGE] = identity;
}

export function piTurnUsageOf(ctx: PiTranslateContext) {
  return {
    settlementId: ctx.usageSettlementId,
    inputTokens: ctx.turnInput, outputTokens: ctx.turnOutput,
    ...(ctx.turnReasoning !== undefined ? { reasoningTokens: ctx.turnReasoning } : {}),
    cacheReadTokens: ctx.turnCacheRead, cacheCreationTokens: ctx.turnCacheWrite,
    segments: ctx.turnUsageSegments.map(segment => ({ ...segment })),
    segmentsComplete: ctx.turnUsageSegmentsComplete,
    receipts: ctx.usageReceipts.map(receipt => ({ ...receipt })),
  };
}

function publishUsageReceipts(queue: AsyncQueue<AgentEvent>, ctx: PiTranslateContext): void {
  const receipts = ctx.usageReceipts.slice(ctx.usageReceiptCursor);
  if (!receipts.length) return;
  ctx.usageReceiptCursor = ctx.usageReceipts.length;
  queue.push({ type: 'account_usage', source: 'pi', data: {
    type: 'pi/request_usage', usage: {
      settlementId: ctx.usageSettlementId, receipts,
      inputTokens: receipts.reduce((sum, r) => sum + r.inputTokens, 0),
      outputTokens: receipts.reduce((sum, r) => sum + r.outputTokens, 0),
      cacheReadTokens: receipts.reduce((sum, r) => sum + (r.cacheReadTokens ?? 0), 0),
      cacheCreationTokens: receipts.reduce((sum, r) => sum + (r.cacheCreateTokens ?? 0), 0),
      segments: receipts.filter(r => !r.unpriced),
      segmentsComplete: receipts.every(r => !r.unpriced),
    },
  } });
}

function priceVariantFromServiceTier(value: unknown): 'standard' | 'priority' | undefined {
  if (value === 'priority') return 'priority';
  if (value === 'default' || value === 'standard') return 'standard';
  return undefined;
}

function applyDelegatedUsage(
  ctx: PiTranslateContext,
  taskId: string,
  cumulative: PiSubagentUsage | undefined,
  segments: PiSubagentUsageSegment[] | undefined,
): void {
  if (!taskId) return;
  const segmentTotals = segments?.reduce<PiSubagentUsage>(
    (sum, segment) => ({
      input: sum.input + segment.input,
      output: sum.output + segment.output,
      cacheRead: sum.cacheRead + segment.cacheRead,
      cacheWrite: sum.cacheWrite + segment.cacheWrite,
      cost: sum.cost + segment.cost,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  );
  const segmentsMatchCumulative =
    cumulative === undefined ||
    (segmentTotals !== undefined &&
      segmentTotals.input === cumulative.input &&
      segmentTotals.output === cumulative.output &&
      segmentTotals.cacheRead === cumulative.cacheRead &&
      segmentTotals.cacheWrite === cumulative.cacheWrite &&
      Math.abs(segmentTotals.cost - cumulative.cost) < 1e-9);
  if (
    segments?.length &&
    segmentsMatchCumulative &&
    !ctx.delegatedUsageIncompleteTaskIds.has(taskId)
  ) {
    for (const segment of segments) {
      const identity = `${taskId}:${segment.id}`;
      if (ctx.delegatedUsageSegmentIds.has(identity)) continue;
      ctx.delegatedUsageSegmentIds.add(identity);
      const previous = ctx.delegatedUsage.get(taskId);
      ctx.delegatedUsage.set(taskId, {
        input: (previous?.input ?? 0) + segment.input,
        output: (previous?.output ?? 0) + segment.output,
        cacheRead: (previous?.cacheRead ?? 0) + segment.cacheRead,
        cacheWrite: (previous?.cacheWrite ?? 0) + segment.cacheWrite,
        cost: (previous?.cost ?? 0) + segment.cost,
      });
      ctx.turnTokens += segment.input + segment.output;
      ctx.turnInput += segment.input;
      ctx.turnOutput += segment.output;
      ctx.turnCacheRead += segment.cacheRead;
      ctx.turnCacheWrite += segment.cacheWrite;
      ctx.costUsd += segment.cost;
      ctx.requestUsageTracker.ingest({ model: segment.model, inputTokens: segment.input, outputTokens: segment.output, cacheReadTokens: segment.cacheRead, cacheCreateTokens: segment.cacheWrite });
      const childSegment = {
        id: `pi-child:${identity}`,
        ...(segment.model ? { model: segment.model } : {}),
        inputTokens: segment.input,
        outputTokens: segment.output,
        cacheReadTokens: segment.cacheRead,
        cacheCreateTokens: segment.cacheWrite,
        ...(segment.cost > 0 ? { costUsd: segment.cost } : {}),
        ...(segment.requestedAt !== undefined && Number.isFinite(segment.requestedAt) && segment.requestedAt > 0
          ? { requestedAt: segment.requestedAt }
          : {}),
      };
      ctx.usageReceipts.push({ ...childSegment, recordedAt: Date.now() });
      ctx.turnUsageSegments.push({ ...childSegment, ...piSubagentUsage(taskId, segment.id, true) });
      if (segment.output > 0) ctx.generationTimingReliable = false;
    }
    return;
  }
  if (segments?.length && !segmentsMatchCumulative) {
    ctx.delegatedUsageIncompleteTaskIds.add(taskId);
    ctx.turnUsageSegmentsComplete = false;
  }
  if (!cumulative) return;
  const previous = ctx.delegatedUsage.get(taskId);
  const delta = {
    input: Math.max(0, cumulative.input - (previous?.input ?? 0)),
    output: Math.max(0, cumulative.output - (previous?.output ?? 0)),
    cacheRead: Math.max(0, cumulative.cacheRead - (previous?.cacheRead ?? 0)),
    cacheWrite: Math.max(0, cumulative.cacheWrite - (previous?.cacheWrite ?? 0)),
    cost: Math.max(0, cumulative.cost - (previous?.cost ?? 0)),
  };
  ctx.requestUsageTracker.ingest({ inputTokens: delta.input, outputTokens: delta.output, cacheReadTokens: delta.cacheRead, cacheCreateTokens: delta.cacheWrite });
  ctx.delegatedUsage.set(taskId, {
    input: (previous?.input ?? 0) + delta.input,
    output: (previous?.output ?? 0) + delta.output,
    cacheRead: (previous?.cacheRead ?? 0) + delta.cacheRead,
    cacheWrite: (previous?.cacheWrite ?? 0) + delta.cacheWrite,
    cost: (previous?.cost ?? 0) + delta.cost,
  });
  ctx.turnTokens += delta.input + delta.output;
  ctx.turnInput += delta.input;
  ctx.turnOutput += delta.output;
  ctx.turnCacheRead += delta.cacheRead;
  ctx.turnCacheWrite += delta.cacheWrite;
  ctx.costUsd += delta.cost;
  if (delta.input || delta.output || delta.cacheRead || delta.cacheWrite || delta.cost) {
    ctx.turnUsageSegmentsComplete = false;
    ctx.delegatedUsageIncompleteTaskIds.add(taskId);
    ctx.usageReceipts.push({
      id: `pi-unattributed:${ctx.usageReceipts.length}`, model: 'unknown', unpriced: true,
      inputTokens: delta.input, outputTokens: delta.output,
      cacheReadTokens: delta.cacheRead, cacheCreateTokens: delta.cacheWrite,
      recordedAt: Date.now(),
    });
  }
  if (delta.output > 0) ctx.generationTimingReliable = false;
}

function assistantTextOf(message: PiAssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const visible = stripInternalWebCitations(block.text);
      if (visible.length > 0) parts.push(visible);
    }
  }
  return parts.join('\n\n');
}

function isPiAbortedRequest(error: string): boolean {
  return /^Request was aborted[.!]?$/i.test(error.trim());
}

function isPiTransportError(message: string): boolean {
  return isNetworkishErrorMessage(message) || isStreamInterruptedErrorMessage(message) || isPiAbortedRequest(message);
}

const PI_ERROR_MAX_DEPTH = 2;

function piErrorObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function parsePiErrorObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    return piErrorObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function piErrorFields(body: Record<string, unknown>) {
  const error = piErrorObject(body.error);
  const details: unknown[] = [error?.message, body.message, error?.detail, body.detail];
  return { error, details };
}

const PI_MODEL_TOOLS_UNSUPPORTED_RE = /^(?:model\s+)?\S+ does not support tools[.!]?$/i;

function extractPiNestedErrorText(value: unknown, depth = 0): string | undefined {
  if (depth > 12 || value == null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      const nested = parsePiErrorObject(trimmed.slice(start, end + 1));
      if (nested) {
        const inner = extractPiNestedErrorText(nested, depth + 1);
        if (inner) return inner;
      }
    }
    return trimmed;
  }
  const obj = piErrorObject(value);
  if (!obj) return undefined;
  if (typeof obj.user_message === 'string' && obj.user_message.trim()) return obj.user_message.trim();
  return (obj.error && typeof obj.error === 'object' ? extractPiNestedErrorText(obj.error, depth + 1) : undefined)
    ?? extractPiNestedErrorText(obj.message, depth + 1)
    ?? extractPiNestedErrorText(obj.detail, depth + 1)
    ?? (typeof obj.error === 'string' ? extractPiNestedErrorText(obj.error, depth + 1) : undefined);
}

function isPiModelToolsUnsupported(root: Record<string, unknown>, rawError: string): boolean {
  if (rawError.length > 64_000) return false;
  const explanation = extractPiNestedErrorText(root);
  return !!explanation && PI_MODEL_TOOLS_UNSUPPORTED_RE.test(explanation);
}

function canShortenPiError(body: Record<string, unknown>, detail: string, modelUnavailable: boolean, depth = 0): boolean {
  const { error } = piErrorFields(body);
  return (error ? [body, error] : [body]).every(record => Object.entries(record).every(([field, value]) => {
    if (value == null || value === '') return true;
    if (record === body && field === 'error' && error) return true;
    if (field === 'type' || field === 'code') {
      return value === 'invalid_request_error' || (field === 'type' && value === 'error')
        || (modelUnavailable && value === 'model_not_found');
    }
    if (field === 'object') return value === 'error';
    if (field === 'param' || field === 'request_id') return typeof value === 'string';
    if (field !== 'message' && field !== 'detail' && field !== 'error') return false;
    if (typeof value === 'string' && value.trim() === detail) return true;
    if (depth === PI_ERROR_MAX_DEPTH) return false;
    const nested = typeof value === 'string' ? parsePiErrorObject(value.trim()) : piErrorObject(value);
    return !!nested && canShortenPiError(nested, detail, modelUnavailable, depth + 1);
  }));
}

const PI_ERROR_STATUS_KEYS = new Set(['code', 'status', 'statuscode', 'statustext', 'httpcode', 'httpstatus', 'httpstatuscode', 'errorcode']);
const PI_ERROR_IGNORED_KEYS = new Set(['param', 'params', 'parameter', 'requestid', 'id', 'traceid', 'correlationid', 'object']);
const PI_RECOVERABLE_STATUS_TEXT = /^(?:401|402|403|404|408|410|429|5\d{2})(?:$|[\s:])/;
const PI_EXPLICIT_RECOVERABLE_HTTP_STATUS_TEXT =
  /(?:^(?:401|402|403|404|408|410|429|5\d{2})\s*:|\b(?:http(?:\/\d(?:\.\d)?)?(?:[\s_-]?(?:status(?:[\s_-]?code)?|code|error))?|status(?:[\s_-]?code)?)["']?(?:[:=(]\s*|\s+(?:[:=(]\s*)?)["']?(?:401|402|403|404|408|410|429|5\d{2})\b(?!\.\d)|\b(?:error|request\s+rejected)\s*\(\s*(?:401|402|403|404|408|410|429|5\d{2})\s*\)|\bapi\s+error\s*:\s*(?:401|402|403|404|408|410|429|5\d{2})\b(?!\.\d)|\b(?:401|402|403|404|408|410|429|5\d{2})\s+status\s+code\b)/i;
const PI_SERVER_ERROR_TEXT = /\b(?:internal[\s_-]?server[\s_-]?error|upstream[\s_-]?server[\s_-]?error|server[\s_-]?error|request[\s_-]?timeout)\b/i;
const PI_RECOVERY_MAX_DEPTH = 12;
const PI_RECOVERY_MAX_NODES = 128;
const PI_RECOVERY_MAX_ARRAY_ITEMS = 16;

function normalizePiErrorKey(key: string): string {
  return key.toLowerCase().replace(/[-_ ]/g, '');
}

function parsePiRecoveryContainer(text: string): Record<string, unknown> | unknown[] | undefined {
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> | unknown[] : undefined;
  } catch {
    return undefined;
  }
}

function hasPiRecoveryText(text: string, isStatusKey: boolean): boolean {
  return (isStatusKey && PI_RECOVERABLE_STATUS_TEXT.test(text))
    || PI_EXPLICIT_RECOVERABLE_HTTP_STATUS_TEXT.test(text)
    || PI_SERVER_ERROR_TEXT.test(text)
    || matchesProviderRecoveryText(text)
    || isPiTransportError(text)
    || isTlsCertificateError(text)
    || parseOverloadError(text) !== null;
}

function mayContainPiRecoverySignal(root: Record<string, unknown>): boolean {
  const queue: Array<{ value: unknown; depth: number; isStatusKey: boolean }> = [
    { value: root, depth: 0, isStatusKey: false },
  ];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { value, depth, isStatusKey } = queue[cursor]!;
    if (value == null) continue;
    if (typeof value === 'number') {
      if (isStatusKey && PI_RECOVERABLE_STATUS_TEXT.test(String(value))) return true;
      continue;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) continue;
      const nested = parsePiRecoveryContainer(text);
      if (nested) {
        if (queue.length >= PI_RECOVERY_MAX_NODES) return true;
        queue.push({ value: nested, depth, isStatusKey: false });
        continue;
      }
      if (hasPiRecoveryText(text, isStatusKey)) return true;
      continue;
    }
    if (typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      if (value.length > PI_RECOVERY_MAX_ARRAY_ITEMS) return true;
      for (const entry of value) {
        if (entry == null) continue;
        if (depth >= PI_RECOVERY_MAX_DEPTH || queue.length >= PI_RECOVERY_MAX_NODES) return true;
        queue.push({ value: entry, depth: depth + 1, isStatusKey: false });
      }
      continue;
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalized = normalizePiErrorKey(key);
      if (PI_ERROR_IGNORED_KEYS.has(normalized) || entry == null) continue;
      if (depth >= PI_RECOVERY_MAX_DEPTH || queue.length >= PI_RECOVERY_MAX_NODES) return true;
      queue.push({ value: entry, depth: depth + 1, isStatusKey: PI_ERROR_STATUS_KEYS.has(normalized) });
    }
  }
  return false;
}

function isLegacyPiColonRequest(body: Record<string, unknown>): boolean {
  if (body.type === 'invalid_request_error') return true;
  const upstream = !body.error && typeof body.message === 'string'
    ? parsePiErrorObject(body.message.trim()) : body;
  return piErrorObject(upstream?.error)?.type === 'invalid_request_error';
}

function pi400ErrorEnvelope(rawError: string, signals: NonSecretErrorSignals) {
  const prefix = /^\s*400([:\s])/.exec(rawError);
  if (!prefix) return undefined;
  const root = parsePiErrorObject(rawError.slice(prefix[0].length).trim());
  if (!root) return undefined;
  let invalidRequest = false;
  let body: Record<string, unknown> | undefined = root;
  let code: unknown;
  let type: unknown;
  let detail: string | undefined;
  for (let depth = 0; body; depth++) {
    const { error, details } = piErrorFields(body);
    code = error?.code ?? body.code ?? code;
    type = (error ?? body).type ?? type;
    invalidRequest ||= body.type === 'invalid_request_error' || type === 'invalid_request_error';

    const text = details.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
    detail = text ?? detail;
    if (depth === PI_ERROR_MAX_DEPTH) break;
    const rawErrorField: unknown = (error ?? body).error;
    const nestedError: Record<string, unknown> | undefined = typeof rawErrorField === 'string'
      ? parsePiErrorObject(rawErrorField.trim())
      : piErrorObject(rawErrorField);
    body = (text ? parsePiErrorObject(text) : undefined) ?? nestedError;
  }
  const modelUnavailable = (code ?? type) === 'model_not_found';
  if (!invalidRequest && !modelUnavailable) return undefined;
  const whitespaceDelimited = prefix[1] !== ':';
  const legacyRequest = !whitespaceDelimited && isLegacyPiColonRequest(root);
  if (!legacyRequest && !modelUnavailable && (signals.usageLimit || mayContainPiRecoverySignal(root))) {
    return { suppressReported400: true };
  }
  const canShortenModelUnavailable = !modelUnavailable
    || signals.errorStatus === undefined
    || signals.errorStatus === 400
    || signals.errorStatus === 404;
  return {
    errorStatus: 400,
    modelUnavailable,
    message: whitespaceDelimited && detail && !detail.startsWith('{')
      && canShortenModelUnavailable && canShortenPiError(root, detail, modelUnavailable)
      && !isPiModelToolsUnsupported(root, rawError)
      ? '400: ' + detail : undefined,
  };
}

function piModelNotFoundEnvelopeStatus(rawError: string): 400 | 404 | undefined {
  if (rawError.length > 64 * 1024) return undefined;
  const trimmed = rawError.trim();
  const match = /^(?:HTTP\s+)?(400|404)\s*:/i.exec(trimmed);
  if (!match) return undefined;
  const status = Number(match[1]) as 400 | 404;
  try {
    const body = JSON.parse(trimmed.slice(match[0].length));
    const readCode = (obj: unknown): unknown => {
      if (!obj || typeof obj !== 'object') return undefined;
      const rec = obj as { code?: unknown; type?: unknown; error?: { code?: unknown; type?: unknown } };
      return rec.error?.code ?? rec.code ?? rec.error?.type ?? rec.type;
    };
    if (readCode(body) === 'model_not_found') return status;
    if (typeof body?.message === 'string' && !body.error) {
      if (readCode(JSON.parse(body.message)) === 'model_not_found') return status;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isOpenCodeGoRegionRejection(error: string): boolean {
  if (error.length > 64 * 1024) return false;
  const prefix = /^(?:400(?::\s*|\s+)|opencode-go API error \(400\):\s*)(?=\{)/.exec(error);
  if (!prefix) return false;
  try {
    const body = JSON.parse(error.slice(prefix[0].length));
    const detail = body?.error ?? body;
    return detail?.type === 'invalid_request_error' && typeof detail.message === 'string'
      && detail.message.replace(/^Upstream request failed: /, '').startsWith(OPEN_CODE_GO_REGION_GUIDANCE);
  } catch {
    return false;
  }
}

function isPiConcurrencyLimit(message: string): boolean {
  return /^(?:(?:1302|429|concurrency_limit_exceeded|rate_limit_exceeded):|.{1,128} API error \(429\):)/i.test(message)
    && /并发.{0,12}(?:超限|过高|达到上限)|too many concurrent requests|concurrency limit exceeded/i.test(message)
    && !matchesDeterministicUsageExhaustionText(message);
}

const PI_ABSOLUTE_RESET_KEYS = new Set([
  'usageresetat',
  'usageresetatms',
  'usage_reset_at',
  'resetat',
  'resetatms',
  'reset_at',
  'resetsat',
  'resets_at',
]);
const PI_RETRY_AFTER_MS_KEYS = new Set(['retryafterms', 'retry_after_ms']);
const PI_RETRY_AFTER_SECONDS_KEYS = new Set([
  'retryafter',
  'retryafterseconds',
  'retry_after',
  'retry_after_seconds',
  'retry-after',
]);

function parsePiZonedResetDate(value: string, nowMs: number): number | null {
  const text = value.trim();
  if (!/(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})|\d{2}:\d{2}:\d{2}\s+GMT)$/i.test(text)) return null;
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) && timestamp > nowMs ? timestamp : null;
}

function piAbsoluteResetAt(value: unknown, nowMs: number): number | null {
  let numeric: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    numeric = value;
  } else if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    numeric = Number(value.trim());
  }
  if (numeric !== null) {
    const timestamp = Math.round(numeric >= 100_000_000_000 ? numeric : numeric * 1000);
    return Number.isSafeInteger(timestamp) && timestamp > nowMs ? timestamp : null;
  }
  return typeof value === 'string' ? parsePiZonedResetDate(value, nowMs) : null;
}

function piRetryAfterResetAt(value: unknown, nowMs: number, unit: 'ms' | 'seconds'): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const timestamp = Math.round(nowMs + value * (unit === 'ms' ? 1 : 1000));
    return Number.isSafeInteger(timestamp) ? timestamp : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const delay = Number(trimmed);
      if (delay > 0) {
        const timestamp = Math.round(nowMs + delay * (unit === 'ms' ? 1 : 1000));
        return Number.isSafeInteger(timestamp) ? timestamp : null;
      }
    }
    return parsePiZonedResetDate(trimmed, nowMs);
  }
  return null;
}

function readPiUsageResetAt(value: unknown, nowMs: number, depth = 0, seen = new Set<unknown>()): number | null {
  if (!value || typeof value !== 'object' || depth > 2 || seen.has(value)) return null;
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const [rawKey, entry] of Object.entries(record)) {
    const key = rawKey.toLowerCase();
    const parsed = PI_ABSOLUTE_RESET_KEYS.has(key)
      ? piAbsoluteResetAt(entry, nowMs)
      : PI_RETRY_AFTER_MS_KEYS.has(key)
        ? piRetryAfterResetAt(entry, nowMs, 'ms')
        : PI_RETRY_AFTER_SECONDS_KEYS.has(key)
          ? piRetryAfterResetAt(entry, nowMs, 'seconds')
          : null;
    if (parsed !== null) return parsed;
  }
  for (const entry of Object.values(record)) {
    const nested = readPiUsageResetAt(entry, nowMs, depth + 1, seen);
    if (nested !== null) return nested;
  }
  return null;
}

function parsePiErrorJsonPayload(text: string, start: number, end: number): unknown {
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

function piUsageResetAtFromMessage(rawMessage: string, nowMs: number): number | null {
  const trimmed = rawMessage.trim();
  if (!trimmed) return null;
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const structured = readPiUsageResetAt(
      parsePiErrorJsonPayload(trimmed, firstBrace, lastBrace),
      nowMs,
    );
    if (structured !== null) return structured;
  }
  return parseChineseTimeOfDayResetAt(trimmed, nowMs);
}

function piReportedHttpStatus(message: string): number | undefined {
  const status = /^\s*(?:HTTP\s+([45]\d{2})\b|([45]\d{2})\s*:|.{1,128}? API error \(([45]\d{2})\):)/i.exec(message);
  return status ? Number(status[1] ?? status[2] ?? status[3]) : undefined;
}

function isPiUsageResetError(message: string, errorStatus: number | undefined, usageLimit: boolean): boolean {
  return !isProviderSafetyRefusalError(message)
    && (errorStatus === 429
      || (errorStatus === undefined && usageLimit && !parseOverloadError(message)));
}

function piAssistantErrorOf(rawError: string, api?: string): PiPendingAssistantError {
  const signals = extractNonSecretErrorSignals(rawError);
  const envelope = pi400ErrorEnvelope(rawError, signals);
  const modelNotFoundStatus = envelope ? undefined : piModelNotFoundEnvelopeStatus(rawError);
  const errorStatus = signals.errorStatus ?? envelope?.errorStatus ?? modelNotFoundStatus;
  const reportedStatus = piReportedHttpStatus(rawError) ?? errorStatus;
  const redactedError = redactSensitiveText(rawError);
  const readableError = envelope?.message ? redactSensitiveText(envelope.message) : redactedError;
  const isSafetyRefusal = isProviderSafetyRefusalError(rawError);
  const refusalCategory = isSafetyRefusal ? extractProviderSafetyRefusalCategory(rawError) : undefined;
  const usageResetAt = isPiUsageResetError(rawError, reportedStatus, signals.usageLimit)
    ? piUsageResetAtFromMessage(rawError, Date.now()) : null;
  const fallbackReason = api === 'openai-responses' && isPiConcurrencyLimit(rawError)
    ? UPSTREAM_OVERLOAD_REASON
    : (errorStatus === 400 || errorStatus === 404) && (envelope?.modelUnavailable || modelNotFoundStatus !== undefined)
      ? 'model_unavailable'
      : (errorStatus === 404 || signals.reason === 'model_unavailable') ? signals.reason : undefined;
  return {
    message: readableError,
    sdkError: redactedError,
    ...(envelope?.suppressReported400 ? { suppressReported400: true } : {}),
    ...(usageResetAt !== null ? { usageResetAt } : {}),
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(!isSafetyRefusal && signals.usageLimit ? { usageLimit: true } : {}),
    ...(isSafetyRefusal
      ? {
          reason: PROVIDER_SAFETY_REFUSAL_REASON,
          ...(refusalCategory ? { refusalCategory } : {}),
        }
      : isContextOverflowErrorMessage(redactedError)
        ? { reason: CONTEXT_OVERFLOW_REASON }
        : isUnsupportedRequestOptionErrorMessage(redactedError)
          ? { reason: UNSUPPORTED_REQUEST_OPTION_REASON }
          : isStreamInterruptedErrorMessage(redactedError) || isPiAbortedRequest(redactedError)
            ? { reason: UPSTREAM_STREAM_INTERRUPTED_REASON }
            : fallbackReason ? { reason: fallbackReason } : {}),
  };
}

function piTerminalAssistantError({ suppressReported400, ...error }: PiPendingAssistantError, reportedStatus?: number) {
  if (reportedStatus !== undefined && !(reportedStatus === 400 && suppressReported400)) {
    error.errorStatus = reportedStatus;
  }
  return error;
}

const PI_COMPLETIONS_CONTEXT_OVERFLOW_MAX_OUTPUT_TOKENS = 2_048;

const PI_PLUGIN_BLOCKED_TERMINAL_ERROR = {
  message: 'Model request blocked by task plugin',
  sdkError: 'Pi request blocked by task plugin model control',
} as const;

function hasReportedThinkingContent(message: PiAssistantMessage): boolean {
  return Array.isArray(message.content) && message.content.some(
    (block) => block.type === 'thinking' && (
      block.redacted === true
      || (typeof block.thinking === 'string' && block.thinking.trim().length > 0)
      || (typeof block.text === 'string' && block.text.trim().length > 0)
    ),
  );
}

function requestContextTokensOf(usage: PiUsage | undefined): number | undefined {
  if (!usage) return undefined;
  const parts = [usage.input, usage.cacheRead, usage.cacheWrite];
  if (!parts.some((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) {
    return undefined;
  }
  return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function dispatchedLimitsMatchMessage(
  limits: PiRequestModelLimits | undefined,
  provider: string | undefined,
  model: string | undefined,
): limits is PiRequestModelLimits {
  if (!limits) return false;
  if (limits.provider && provider && limits.provider !== provider) return false;
  if (limits.model && model && limits.model !== model) return false;
  return true;
}

function mergeRequestModelLimits(
  resolved: PiRequestModelLimits | undefined,
  dispatched: PiRequestModelLimits | undefined,
): PiRequestModelLimits | undefined {
  if (!resolved && !dispatched) return undefined;
  return {
    provider: dispatched?.provider ?? resolved?.provider,
    model: dispatched?.model ?? resolved?.model,
    contextWindow: dispatched?.contextWindow ?? resolved?.contextWindow,
    workingContextWindow: dispatched?.workingContextWindow ?? resolved?.workingContextWindow,
    maxOutputTokens: dispatched?.maxOutputTokens ?? resolved?.maxOutputTokens,
  };
}

function isPiCompletionsContextOverflowLength(ctx: PiTranslateContext): boolean {
  if (ctx.finalAssistantRequestApi !== 'openai-completions') return false;
  const requestContextTokens = ctx.finalAssistantRequestContextTokens;
  const outputTokens = ctx.finalAssistantUsage?.outputTokens;
  if (requestContextTokens === undefined || outputTokens === undefined) return false;
  const limits = ctx.finalAssistantRequestLimits;
  const nativeWindow = limits ? (limits.contextWindow ?? 0) : ctx.contextWindow;
  const rawWorkingWindow = limits ? limits.workingContextWindow : ctx.workingContextWindow;
  const workingWindow = rawWorkingWindow && rawWorkingWindow > 0
    ? rawWorkingWindow
    : undefined;
  const hitNativeWindow = nativeWindow > 0 && requestContextTokens + outputTokens >= nativeWindow;
  const exceededWorkingWindow = workingWindow !== undefined && requestContextTokens >= workingWindow;
  if (!hitNativeWindow && !exceededWorkingWindow) return false;
  const referenceWindow = hitNativeWindow ? nativeWindow : workingWindow!;
  const windowHeadroom = Math.min(
    Math.ceil(referenceWindow / 8),
    PI_COMPLETIONS_CONTEXT_OVERFLOW_MAX_OUTPUT_TOKENS,
  );
  const rawMaxOutputTokens = limits ? limits.maxOutputTokens : ctx.maxOutputTokens;
  const maxOutputCap = typeof rawMaxOutputTokens === 'number'
    && Number.isSafeInteger(rawMaxOutputTokens)
    && rawMaxOutputTokens > 0
    ? Math.floor(rawMaxOutputTokens / 2)
    : undefined;
  const ceiling = maxOutputCap !== undefined
    ? Math.min(windowHeadroom, maxOutputCap)
    : windowHeadroom;
  return outputTokens < ceiling;
}

function applyRejectedContext(ctx: PiTranslateContext, error: { reason?: string; message: string; sdkError?: string }): void {
  if (error.reason !== CONTEXT_OVERFLOW_REASON) return;
  const measured = llamaContextSizeRejection(error.sdkError ?? error.message);
  if (!measured) return;
  ctx.contextTokens = measured.promptTokens;
  ctx.contextWindow = measured.contextWindow;
  ctx.contextMeasured = true;
}

function isPiResponsesContextOverflowOutputLimit(ctx: PiTranslateContext): boolean {
  const api = ctx.finalAssistantRequestApi;
  if (!api || !OPENAI_RESPONSES_APIS.has(api)) return false;
  const contextWindow = ctx.workingContextWindow && ctx.workingContextWindow > 0
    ? Math.min(ctx.workingContextWindow, ctx.contextWindow)
    : ctx.contextWindow;
  const outputTokens = ctx.finalAssistantUsage?.outputTokens;
  return contextWindow > 0
    && ctx.finalAssistantRequestContextTokens !== undefined
    && ctx.finalAssistantRequestContextTokens >= contextWindow
    && outputTokens !== undefined
    && outputTokens <= PI_RESPONSES_MIN_OUTPUT_TOKENS
    && ctx.finalAssistantUsage !== undefined
    && isReasoningDominatedOutputLimit(ctx.finalAssistantUsage);
}

function isPiTransientAssistantFailure(message: PiAssistantMessage): boolean {
  if (message.stopReason === 'error') return true;
  if (message.stopReason !== 'aborted') return false;
  return isPiTransportError(message.errorMessage?.trim() ?? '');
}

function toolResultFullText(result: unknown): string {
  if (typeof result !== 'object' || result === null) return '';
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text);
      else if (rec.type === 'image') parts.push('[image]');
    }
  }
  return parts.join('\n');
}

function confirmsWorkerDispatch(text: string): boolean {
  try {
    const receipt = JSON.parse(text);
    return receipt?.ok === true && ['resumed', 'already-active', 'queued'].includes(receipt.wake_kind);
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isWorkerDispatchCall(toolArgs: Record<string, unknown>): boolean {
  if (toolArgs.server !== 'cindy_orca') return false;
  if (toolArgs.tool === 'send_to_worker') return true;
  if (toolArgs.tool !== 'call_tool') return false;
  const envelope = toolArgs.args;
  if (!isPlainObject(envelope)) return false;
  if (!Object.keys(envelope).every((key) => key === 'name' || key === 'args')) return false;
  if (envelope.name !== 'send_to_worker') return false;
  return envelope.args === undefined || isPlainObject(envelope.args);
}

function isRedactedThinkingDelta(delta: Record<string, unknown>, contentIndex: number): boolean {
  const partial = delta.partial;
  if (typeof partial === 'object' && partial !== null) {
    const content = (partial as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const block = content[contentIndex];
      if (
        typeof block === 'object'
        && block !== null
        && (block as { type?: unknown }).type === 'thinking'
        && (block as { redacted?: unknown }).redacted === true
      ) {
        return true;
      }
    }
  }
  return delta.content === '[Reasoning redacted]';
}

export function isFailedOrAbortedPiCompaction(event: Pick<PiRpcEvent, 'type'> & {
  aborted?: unknown;
  result?: unknown;
}): boolean {
  if (event.type !== 'compaction_end') return false;
  if (event.aborted === true) return true;
  return event.result == null;
}

export function translatePiEvent(
  event: PiRpcEvent,
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  responsesCompletion?: PiResponsesCompletion,
): void {
  const projection = piToolMarkupProjection(ctx);
  const message = event.message as PiAssistantMessage | undefined;
  if (event.type === 'auto_retry_start') projection.beginSample(queue);
  if (event.type === 'message_start' && (!message || message.role === 'assistant')) projection.beginSample(queue);
  const preserve = message?.stopReason === 'error' || message?.stopReason === 'aborted'
    || message?.stopReason === 'length' || isCurrentTurnHostAbortRequested(ctx);
  if (event.type === 'message_end' && message?.role === 'assistant') projection.setMessage(message.content, preserve);
  const generation = ctx.turnGeneration;
  const sink = responsesCompletion ? { push: (terminal: AgentEvent) => {
    const result = terminal.data as { status?: string; silentStop?: boolean; result?: string } | null;
    if (terminal.type === 'done' && result?.status === 'completed' && !result.silentStop && result.result?.trim()) {
      markPiResponsesCompletion(terminal, responsesCompletion);
    }
    return queue.push(terminal);
  } } : queue;
  translatePiEventInternal(event, projection.queue(sink) as AsyncQueue<AgentEvent>, ctx);
  if (ctx.turnGeneration !== generation) projection.resetTurn(queue);
  if (event.type === 'message_end' && message?.role === 'assistant') projection.finish(queue, preserve);
}

function translatePiEventInternal(
  event: PiRpcEvent,
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
): void {
  switch (event.type) {
    case 'extension_ui_request': {
      if (ctx.isStreaming && !isCurrentTurnHostAbortRequested(ctx) &&
          event.method === 'setWidget' && event.widgetKey === 'plan-todos') {
        const snapshot = ctx.plan.widget(event.widgetLines);
        if (snapshot) queue.push(snapshot);
      }
      return;
    }
    case 'agent_start': {
      ctx.requestWindowExceeded = false;
      ctx.pendingModelRequest = undefined;
      ctx.replyPhase = null;
      ctx.activeMessageApi = undefined;
      ctx.activeMessageProvider = undefined;
      ctx.activeMessageModel = undefined;
      ctx.activeMessageHasThinking = false;
      ctx.activeMessageRequestLimits = undefined;
      ctx.pendingDispatchedRequestLimits = undefined;
      ctx.finalAssistantRequestApi = undefined;
      ctx.finalAssistantRequestContextTokens = undefined;
      ctx.finalAssistantRequestLimits = undefined;
      if (ctx.isStreaming && !ctx.turnSettled && !ctx.terminalAssistantErrorEmitted
          && ctx.pendingHostTurnStartToken === null) {
        ctx.hostAbortAfterReply = false;
        ctx.pendingAssistantError = null;
        ctx.finalAssistantText = '';
        ctx.finalAssistantStopReason = null;
        ctx.pendingPriceVariants = [];
        ctx.pendingRequestStartedAt = undefined;
        ctx.pendingMessageStartedAt = [];
        return;
      }
      ctx.turnGeneration += 1;
      ctx.currentApi = undefined;
      ctx.plan = new PiPlan();
      ctx.pendingPlans.clear();
      ctx.cacheRecoveryHasOutput = false;
      ctx.cacheRecoveryHandled = false;
      ctx.pendingHostTurnStartToken = null;
      if (ctx.hostAbortRequestGeneration !== ctx.turnGeneration) {
        clearPiHostAbortRequests(ctx);
      }
      ctx.isStreaming = true;
      ctx.turnTokens = 0;
      ctx.turnInput = 0;
      ctx.turnOutput = 0;
      ctx.turnReasoning = undefined;
      ctx.finalAssistantUsage = undefined;
      ctx.turnMainOutput = 0;
      ctx.turnMainOutputUsageComplete = true;
      ctx.unreportedEstimatedOutput = 0;
      ctx.lastCalibratedTokens = 0;
      ctx.turnCacheRead = 0;
      ctx.turnCacheWrite = 0;
      ctx.turnUsageSegments = [];
      ctx.turnUsageSegmentsComplete = true;
      ctx.turnUsageSegmentSeq = 0;
      ctx.pendingPriceVariants = [];
      ctx.pendingRequestStartedAt = undefined;
      ctx.pendingMessageStartedAt = [];
      ctx.turnSettled = false;
      ctx.usageSettlementId = randomUUID();
      ctx.usageReceipts = [];
      ctx.usageReceiptCursor = 0;
      ctx.finalAssistantText = '';
      ctx.finalAssistantStopReason = null;
      ctx.pendingAssistantError = null;
      ctx.pluginBlockedTurn = false;
      ctx.terminalAssistantErrorEmitted = false;
      ctx.turnWallClockStartedAt = Date.now();
      ctx.tokenSpeed.reset();
      ctx.generationDurationMs = 0;
      ctx.generationTimingReliable = true;
      stopPiGenerationHeartbeat(ctx);
      ctx.delegatedUsage.clear();
      ctx.delegatedUsageSegmentIds.clear();
      ctx.delegatedUsageIncompleteTaskIds.clear();
      ctx.subagentToolCalls.clear();
      ctx.toolNamesByCallId.clear();
      ctx.pendingWorkerDispatches.clear();
      ctx.workerDispatched = false;
      ctx.worktreeRequest = undefined;
      ctx.streamStopTokenByIndex.clear();
      ctx.streamPhase = null;
      if (!ctx.turnStartPhraseActive) pushPiPhaseStatus(queue, ctx, PI_STATUS_THINKING);
      return;
    }

    case 'turn_start':
      ctx.pendingModelRequest = undefined;
      ctx.pendingRequestStartedAt = undefined;
      ctx.pendingDispatchedRequestLimits = undefined;
      ctx.replyPhase = null;
      return;

    case 'message_start': {
      ctx.replyPhase = null;
      const role = (event.message as { role?: string } | undefined)?.role;
      if (role && role !== 'assistant') return;
      ctx.thinkingBlocks.clear();
      ctx.streamStopTokenByIndex.clear();
      ctx.activeMessageHasThinking = false;
      const message = event.message as { usage?: PiUsage; timestamp?: number; model?: string; api?: string; provider?: string } | undefined;
      ctx.activeMessageApi = typeof message?.api === 'string' && message.api.trim().length > 0
        ? message.api.trim()
        : undefined;
      ctx.activeMessageProvider = typeof message?.provider === 'string' && message.provider.trim().length > 0
        ? message.provider.trim()
        : undefined;
      ctx.activeMessageModel = typeof message?.model === 'string' && message.model.trim().length > 0
        ? message.model.trim()
        : undefined;
      const dispatchedAtStart = ctx.pendingDispatchedRequestLimits;
      ctx.pendingDispatchedRequestLimits = undefined;
      ctx.activeMessageRequestLimits = dispatchedLimitsMatchMessage(
        dispatchedAtStart,
        ctx.activeMessageProvider,
        ctx.activeMessageModel,
      )
        ? dispatchedAtStart
        : undefined;
      if (
        (typeof message?.model === 'string' && message.model.trim().length > 0) ||
        (typeof message?.api === 'string' && message.api.trim().length > 0)
      ) {
        setPiTranslateModel(ctx, message?.model, message?.api);
      }
      const bridgedPriceVariant = priceVariantFromServiceTier(message?.usage?.service_tier);
      ctx.pendingPriceVariants.push(bridgedPriceVariant ?? ctx.getPriceVariant?.() ?? 'standard');
      const messageStartedAt =
        typeof message?.timestamp === 'number' && Number.isFinite(message.timestamp) && message.timestamp > 0
          ? message.timestamp
          : Date.now();
      ctx.pendingMessageStartedAt.push(messageStartedAt);
      startPiGenerationHeartbeat(ctx);
      ctx.streamPhase = null;
      const requestStartStatus = ctx.deferredStatusText ?? ctx.lastRunningStatus;
      clearDeferredPhaseStatus(ctx);
      pushStatus(queue, ctx, requestStartStatus, true);
      return;
    }

    case 'message_update': {
      const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!delta || typeof delta.type !== 'string') return;
      if (['text_delta', 'thinking_delta', 'toolcall_start', 'toolcall_delta'].includes(delta.type)) ctx.cacheRecoveryHasOutput = true;
      observePiTokenSpeed(delta, queue, ctx);
      if (delta.type === 'thinking_delta' && typeof delta.delta === 'string' && delta.delta.trim().length > 0) {
        ctx.activeMessageHasThinking = true;
      }
      if (delta.type === 'thinking_delta' && ctx.streamPhase !== 'thinking') {
        ctx.streamPhase = 'thinking';
        pushPiPhaseStatus(queue, ctx, PI_STATUS_THINKING);
      } else if (delta.type === 'text_delta' && ctx.streamPhase !== 'generating') {
        ctx.streamPhase = 'generating';
        pushPiPhaseStatus(queue, ctx, PI_STATUS_GENERATING);
      }
      handleAssistantDelta(delta, queue, ctx);
      return;
    }

    case 'message_end': {
      const message = event.message as PiAssistantMessage | undefined;
      if (!message || message.role !== 'assistant') return;
      const requestApi = typeof message.api === 'string' && message.api.trim().length > 0
        ? message.api.trim()
        : ctx.activeMessageApi;
      const requestProvider = typeof message.provider === 'string' && message.provider.trim().length > 0
        ? message.provider.trim()
        : ctx.activeMessageProvider;
      const requestModel = typeof message.model === 'string' && message.model.trim().length > 0
        ? message.model.trim()
        : ctx.activeMessageModel;
      if (requestApi) {
        ctx.currentApi = requestApi;
      }
      ctx.finalAssistantRequestApi = requestApi;
      ctx.finalAssistantRequestContextTokens = requestContextTokensOf(message.usage);
      const pendingDispatched = ctx.activeMessageRequestLimits ?? ctx.pendingDispatchedRequestLimits;
      ctx.pendingDispatchedRequestLimits = undefined;
      const matchedDispatched = dispatchedLimitsMatchMessage(pendingDispatched, requestProvider, requestModel)
        ? pendingDispatched
        : undefined;
      const resolvedLimits = ctx.resolveRequestModelLimits?.(requestProvider, requestModel);
      ctx.finalAssistantRequestLimits = mergeRequestModelLimits(resolvedLimits, matchedDispatched);
      const messageHasThinking = ctx.activeMessageHasThinking || hasReportedThinkingContent(message);
      ctx.activeMessageApi = undefined;
      ctx.activeMessageProvider = undefined;
      ctx.activeMessageModel = undefined;
      ctx.activeMessageHasThinking = false;
      ctx.activeMessageRequestLimits = undefined;
      const normalizedUsage = message.usage && message.usage.reasoning === 0 && messageHasThinking
        ? { ...message.usage, reasoning: undefined }
        : message.usage;
      if (message.cindyCacheRecoveryHandled === true) ctx.cacheRecoveryHandled = true;
      const pendingPriceVariant = ctx.pendingPriceVariants.shift();
      const reportedPriceVariant = priceVariantFromServiceTier(normalizedUsage?.service_tier);
      const observed = normalizedUsage && ctx.resolveUsagePriceVariant?.({
        inputTokens: (normalizedUsage.input ?? 0) + (normalizedUsage.cacheRead ?? 0) + (normalizedUsage.cacheWrite ?? 0),
        outputTokens: normalizedUsage.output ?? 0,
        cacheReadTokens: normalizedUsage.cacheRead ?? 0,
      });
      const priceVariant =
        (typeof observed === 'object' ? observed.priceVariant : observed) ?? pendingPriceVariant ?? reportedPriceVariant ?? ctx.getPriceVariant?.() ?? 'standard';
      const observedRequestedAt = typeof observed === 'object' ? observed.requestedAt : undefined;
      applyUsage(
        ctx,
        normalizedUsage,
        message.model || (typeof observed === 'object' ? observed.model : undefined),
        priceVariant,
        observedRequestedAt,
      );
      publishUsageReceipts(queue, ctx);
      const hadGenerationHeartbeat = ctx.generationHeartbeatAt > 0;
      samplePiGenerationHeartbeat(ctx);
      const messageDurationMs =
        typeof message.duration === 'number' &&
        Number.isFinite(message.duration) &&
          message.duration > 0
          ? message.duration
          : hadGenerationHeartbeat &&
              ctx.generationHeartbeatReliable &&
              typeof message.timestamp === 'number' &&
              Number.isFinite(message.timestamp) &&
              message.timestamp > 0
            ? Date.now() - message.timestamp
            : 0;
      stopPiGenerationHeartbeat(ctx);
      if (messageDurationMs > 0) {
        ctx.generationDurationMs += messageDurationMs;
      } else if ((message.usage?.output ?? 0) > 0) {
        ctx.generationTimingReliable = false;
      }
      ctx.finalAssistantUsage = parseOutputLimitDetails({
        outputTokens: normalizedUsage?.output, reasoningTokens: normalizedUsage?.reasoning,
      });
      const fullText = assistantTextOf(message);
      if (fullText.length > 0 || message.content?.some((block) => block.type === 'thinking' || block.type === 'toolCall')) ctx.cacheRecoveryHasOutput = true;
      ctx.finalAssistantStopReason = typeof message.stopReason === 'string'
        ? message.stopReason
        : null;
      const hostInitiatedAbort = message.stopReason === 'aborted'
        && isCurrentTurnHostAbortRequested(ctx);
      const transientAssistantFailure = !hostInitiatedAbort
        && isPiTransientAssistantFailure(message);
      if (transientAssistantFailure) {
        const rawError = message.errorMessage?.trim() || fullText.trim() || 'Pi agent request failed';
        ctx.pendingAssistantError = piAssistantErrorOf(rawError, message.api);
        if (ctx.pendingAssistantError.reason === UNSUPPORTED_REQUEST_OPTION_REASON) {
          const receipt = ctx.getCacheCompatibility?.();
          if (receipt) ctx.pendingAssistantError.piCacheCompatibility = { ...receipt };
        }
      } else {
        ctx.pendingAssistantError = null;
      }
      if (!transientAssistantFailure && message.stopReason === 'stop') {
        ctx.finalAssistantText = fullText;
      }
      ctx.replyPhase = !transientAssistantFailure && message.stopReason === 'stop' && fullText.trim()
        ? 'delivered' : null;
      if (!transientAssistantFailure && fullText.length > 0) {
        ctx.finalAssistantText = fullText;
        queue.push({
          type: 'text',
          data: { text: fullText, isFinal: true, isFullText: true },
          source: 'pi',
          agentMeta: {
            model: message.model,
            stopReason: message.stopReason,
            usage: message.usage,
          },
        });
      }
      ctx.tokenSpeed.pause();
      const meterTokens = ctx.tokenSpeed.snapshot()?.tokens ?? 0;
      const messageEstimate = Math.max(0, meterTokens - ctx.lastCalibratedTokens);
      if (typeof normalizedUsage?.output === 'number') {
        const targetTokens = ctx.turnMainOutput + ctx.unreportedEstimatedOutput;
        ctx.tokenSpeed.settle(targetTokens, Date.now(), normalizedUsage.reasoning,
          messageDurationMs > 0 ? messageDurationMs : undefined);
        ctx.lastCalibratedTokens = targetTokens;
      } else {
        ctx.turnMainOutputUsageComplete = false;
        ctx.unreportedEstimatedOutput += messageEstimate;
        ctx.tokenSpeed.finishUnreportedRequest();
        ctx.lastCalibratedTokens = meterTokens;
      }
      const settledStatusText = ctx.deferredStatusText ?? ctx.lastRunningStatus;
      clearDeferredPhaseStatus(ctx);
      pushStatus(queue, ctx, settledStatusText, true);
      return;
    }

    case 'tool_execution_start': {
      ctx.tokenSpeed.pause();
      ctx.cacheRecoveryHasOutput = true;
      const toolUseId = String(event.toolCallId ?? '');
      const toolName = String(event.toolName ?? 'tool');
      const toolArgs = (event.args as Record<string, unknown>) ?? {};
      if (toolUseId) ctx.toolNamesByCallId.set(toolUseId, toolName);
      if (toolName === 'update_plan' && event.cindyPlanCall === true && !event.parentToolCallId && toolUseId) {
        ctx.pendingPlans.set(toolUseId, toolArgs);
        return;
      }
      if (toolUseId && toolName === 'cindy_mcp_call_tool' && isWorkerDispatchCall(toolArgs)) {
        ctx.pendingWorkerDispatches.add(toolUseId);
      }
      queue.push({
        type: 'tool_use',
        data: {
          toolUseId,
          ...parseMessageToolUse({
            role: 'tool_use',
            content: {
              toolName: toolName === PI_SUBAGENT_TOOL_NAME ? PI_NATIVE_SUBAGENT_DISPLAY_NAME
                : toolName === 'update_plan' ? 'pi:update_plan' : toolName,
              input: toolArgs,
            },
            toolUseId,
          }),
        },
        source: 'pi',
      });
      if (toolName === PI_SUBAGENT_RUNTIME_TOOL_NAME && toolUseId && (toolArgs.action === undefined || toolArgs.action === 'run')) {
        const rawTitle = toolArgs.title;
        const taskFallback = typeof toolArgs.task === 'string' && toolArgs.task.trim()
          ? toolArgs.task.trim().replace(/\s+/g, ' ').slice(0, 120)
          : Array.isArray(toolArgs.tasks)
            ? toolArgs.tasks
                .map((task) => {
                  if (!task || typeof task !== 'object') return '';
                  const item = task as Record<string, unknown>;
                  const value = typeof item.title === 'string' && item.title.trim()
                    ? item.title
                    : item.task;
                  return typeof value === 'string'
                    ? value.trim().replace(/\s+/g, ' ').slice(0, 60)
                    : '';
                })
                .filter(Boolean)
                .join(' · ')
                .slice(0, 120)
            : '';
        const title = typeof rawTitle === 'string' && rawTitle.trim()
          ? rawTitle.trim().slice(0, 120)
          : taskFallback || undefined;
        const update: AgentTaskUpdateEventData = {
          provider: 'pi',
          taskId: toolUseId,
          parentToolUseId: toolUseId,
          status: 'running',
          ...(title ? { title } : {}),
          ...(toolArgs.async === true ? { taskType: 'pi_subagent' } : {}),
          subagentObservation: {
            kind: 'spawn',
            logicalSubagentId: toolUseId,
            parentToolUseId: toolUseId,
          },
        };
        ctx.subagentToolCalls.set(toolUseId, update);
        queue.push({ type: 'agent_task_update', data: update, source: 'pi' });
      }
      const toolStatusText = piToolStatusText(toolName);
      if (toolUseId) ctx.activeToolStatusById.set(toolUseId, toolStatusText);
      pushPiPhaseStatus(queue, ctx, toolStatusText);
      ctx.streamPhase = null;
      return;
    }

    case 'tool_execution_update': {
      const progress = parsePiSubagentProgress(event.partialResult);
      if (progress) {
        const previousUpdate = ctx.subagentToolCalls.get(progress.update.taskId);
        const update = {
          ...progress.update,
          ...(previousUpdate?.title ? { title: previousUpdate.title } : {}),
        };
        if (previousUpdate) {
          ctx.subagentToolCalls.set(progress.update.taskId, {
            ...previousUpdate,
            ...update,
          });
        }
        applyDelegatedUsage(
          ctx,
          progress.update.taskId,
          progress.delegatedUsage,
          progress.delegatedUsageSegments,
        );
        publishUsageReceipts(queue, ctx);
        queue.push({ type: 'agent_task_update', data: update, source: 'pi' });
      }
      return;
    }

    case 'tool_execution_end': {
      const toolUseId = String(event.toolCallId ?? '');
      const finishedToolStatus = toolUseId ? ctx.activeToolStatusById.get(toolUseId) : undefined;
      if (toolUseId) ctx.activeToolStatusById.delete(toolUseId);
      if (finishedToolStatus && ![...ctx.activeToolStatusById.values()].includes(finishedToolStatus)) {
        const cancelledDeferred = ctx.deferredStatusText === finishedToolStatus;
        if (cancelledDeferred) clearDeferredPhaseStatus(ctx);
        if (cancelledDeferred || ctx.lastRunningStatus === finishedToolStatus) {
          const nextToolStatus = [...ctx.activeToolStatusById.values()].at(-1);
          if (nextToolStatus) pushPiPhaseStatus(queue, ctx, nextToolStatus);
          else ctx.lastRunningStatus = PI_STATUS_THINKING;
        }
      }
      const isError = event.isError === true;
      const rawText = toolResultFullText(event.result);
      const toolName = String(
        event.toolName
          ?? (toolUseId ? ctx.toolNamesByCallId.get(toolUseId) : undefined)
          ?? '',
      );
      if (toolUseId) ctx.toolNamesByCallId.delete(toolUseId);
      if (toolName === 'update_plan' && ctx.pendingPlans.has(toolUseId)) {
        const input = ctx.pendingPlans.get(toolUseId);
        ctx.pendingPlans.delete(toolUseId);
        const plan = (event.result as { details?: { cindyPlan?: unknown } } | undefined)?.details?.cindyPlan;
        if (!isError && isPiPlan(plan)) {
          if (ctx.isStreaming && !isCurrentTurnHostAbortRequested(ctx) && !event.parentToolCallId) {
            const snapshot = ctx.plan.update(plan);
            if (snapshot) queue.push(snapshot);
          }
          return;
        }
        queue.push({ type: 'tool_use', source: 'pi', data: { toolName: 'pi:update_plan', toolUseId, input } });
      }
      if (ctx.pendingWorkerDispatches.delete(toolUseId) && toolName === 'cindy_mcp_call_tool'
          && !isError && confirmsWorkerDispatch(rawText)) {
        ctx.workerDispatched = true;
      }
      const fullText = isContextModeDoctorToolName(toolName) && ctx.rewriteToolResultText
        ? ctx.rewriteToolResultText(rawText)
        : rawText;
      queue.push({
        type: 'tool_result_full',
        data: { toolUseId, fullText, isError, ...nativeToolMediaFields((event.result as { content?: unknown } | null)?.content) },
        source: 'pi',
      });
      queue.push({
        type: 'tool_result',
        data: { summary: isError ? 'failed' : 'done', toolUseIds: [toolUseId] },
        source: 'pi',
      });
      const subagentToolCall = ctx.subagentToolCalls.get(toolUseId);
      if (subagentToolCall) {
        ctx.subagentToolCalls.delete(toolUseId);
        const status = subagentToolCall.status === 'running'
          && !subagentSpawnResultIndicatesRunning(PI_SUBAGENT_TOOL_NAME, fullText)
          ? (isError ? 'failed' : 'completed')
          : subagentToolCall.status;
        queue.push({
          type: 'agent_task_update',
          data: {
            ...subagentToolCall,
            provider: 'pi',
            taskId: toolUseId,
            parentToolUseId: toolUseId,
            status,
            subagentObservation: {
              kind: 'terminal',
              logicalSubagentId: toolUseId,
              parentToolUseId: toolUseId,
            },
          },
          source: 'pi',
        });
      }
      return;
    }

    case 'turn_end': {
      const message = event.message as PiAssistantMessage | undefined;
      if (message?.role === 'assistant' && !message.usage) return;
      return;
    }

    case 'agent_end':
      ctx.replyPhase = ctx.replyPhase === 'delivered' ? 'agent-ended' : null;
      return;

    case 'agent_settled': {
      if (ctx.turnSettled) return;
      const request = ctx.worktreeRequest;
      const worktreeRequested = request?.requested && request.snapshot && !request.snapshot.activated;
      settlePiRun(ctx);
      const calibratedElapsedMs = ctx.tokenSpeed.snapshot()?.elapsedMs;
      const generationTrace = ctx.tokenSpeed.trace();
      const usageDurationMs =
        typeof calibratedElapsedMs === 'number' && Number.isFinite(calibratedElapsedMs) && calibratedElapsedMs > 0
          ? Math.round(calibratedElapsedMs)
          : ctx.generationDurationMs;
      const hostAbortRequested = isCurrentTurnHostAbortRequested(ctx);
      const preflight = ctx.requestWindowExceeded;
      let preflightMessage = PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE;
      if (typeof preflight === 'object') {
        const { estimatedInput, contextWindow, outputReserve } = preflight;
        const availableInput = Math.max(0, contextWindow - outputReserve);
        preflightMessage += ` Estimated input: ${estimatedInput} tokens. Available input: ${availableInput} tokens (${contextWindow} window, ${outputReserve} reserved for output).`;
      }
      const pendingAssistantError: PiPendingAssistantError | null = hostAbortRequested ? null : preflight ? {
        message: preflightMessage,
        sdkError: 'Pi estimated context overflow before sending the request',
        reason: CONTEXT_OVERFLOW_REASON,
      } : ctx.pendingAssistantError;
      ctx.requestWindowExceeded = false;
      const pluginBlockedTurn = ctx.pluginBlockedTurn;
      ctx.pluginBlockedTurn = false;
      const contextOverflowedLength = !hostAbortRequested
        && !ctx.terminalAssistantErrorEmitted
        && ctx.finalAssistantStopReason === 'length'
        && (isPiResponsesContextOverflowOutputLimit(ctx) || isPiCompletionsContextOverflowLength(ctx));
      const outputLimited = !hostAbortRequested
        && !ctx.terminalAssistantErrorEmitted
        && ctx.finalAssistantStopReason === 'length'
        && !contextOverflowedLength;
      const safetyRefusalStopped = !hostAbortRequested
        && !ctx.terminalAssistantErrorEmitted
        && isSafetyRefusalStopReason(ctx.finalAssistantStopReason);
      const usage = {
        ...piTurnUsageOf(ctx),
        ...(ctx.generationTimingReliable && usageDurationMs > 0
          ? { durationMs: usageDurationMs }
          : {}),
        ...(ctx.turnWallClockStartedAt > 0
          ? { turnDurationMs: Math.max(0, Date.now() - ctx.turnWallClockStartedAt) }
          : {}),
        ...(generationTrace ? { generationTrace } : {}),
      };
      const terminalError = !hostAbortRequested && pluginBlockedTurn
        ? { ...PI_PLUGIN_BLOCKED_TERMINAL_ERROR, usage }
        : pendingAssistantError
          ? piTerminalAssistantError(pendingAssistantError)
          : (contextOverflowedLength ? {
        message: 'Pi request exceeded the configured context window.',
        sdkError: 'Pi request exceeded the configured context window',
        reason: CONTEXT_OVERFLOW_REASON,
        result: ctx.finalAssistantText,
        usage,
      } : outputLimited ? {
        message: 'Pi reached the model output limit. The response may be incomplete.',
        sdkError: 'Pi response stopped at the model output limit',
        reason: 'output-limit',
        ...(ctx.finalAssistantUsage ? { outputLimit: ctx.finalAssistantUsage } : {}),
        result: ctx.finalAssistantText,
        usage,
      } : safetyRefusalStopped ? {
        message: 'The model provider blocked this response under its safety policy.',
        sdkError: `Pi response stopped with ${ctx.finalAssistantStopReason}`,
        reason: PROVIDER_SAFETY_REFUSAL_REASON,
        ...(ctx.finalAssistantStopReason ? { refusalCategory: ctx.finalAssistantStopReason.toLowerCase() } : {}),
        result: ctx.finalAssistantText,
        usage,
      } : null);
      const outcome = terminalError || ctx.terminalAssistantErrorEmitted
        ? 'failed'
        : hostAbortRequested || ctx.finalAssistantStopReason === 'aborted'
          ? 'cancelled'
          : 'completed';
      const replyDelivered = outcome === 'cancelled' && ctx.hostAbortAfterReply;
      ctx.pendingAssistantError = null;
      clearPiHostAbortRequests(ctx);
      if (terminalError) {
        applyRejectedContext(ctx, terminalError);
        queue.push({
          type: 'error',
          data: {
            ...terminalError,
            usage,
            piCacheRecoverySafe: ctx.cacheRecoveryHasOutput === false,
            ...(ctx.cacheRecoveryHandled ? { piCacheRecoveryHandled: true } : {}),
            isTerminal: true,
          },
          source: 'pi',
        });
      }
      const silentStop = outcome === 'completed'
        && !ctx.workerDispatched
        && !worktreeRequested
        && !hostAbortRequested
        && !safetyRefusalStopped
        && pendingAssistantError === null
        && !ctx.terminalAssistantErrorEmitted
        && ctx.finalAssistantText.trim().length === 0;
      if (silentStop) {
        ctx.logger.warn('pi turn settled without a user-facing assistant reply', {
          turnGeneration: ctx.turnGeneration,
          inputTokens: ctx.turnInput,
          outputTokens: ctx.turnOutput,
        });
      }
      pushPiTerminal(queue, ctx, {
        type: 'done',
        data: {
          type: 'pi/agent_settled',
          requestUsage: ctx.requestUsageTracker.snapshot(),
          result: outputLimited || outcome === 'completed' ? ctx.finalAssistantText : '',
          status: outcome,
          ...(replyDelivered ? { replyDelivered } : {}),
          ...(silentStop ? { silentStop: true } : {}),
          usage,
        },
        source: 'pi',
      });
      pushStatus(queue, ctx, 'Done', false);
      return;
    }

    case 'auto_retry_start': {
      ctx.requestWindowExceeded = false;
      ctx.pendingModelRequest = undefined;
      ctx.replyPhase = null;
      ctx.tokenSpeed.pause();
      ctx.pendingPriceVariants = [];
      ctx.pendingRequestStartedAt = undefined;
      ctx.pendingMessageStartedAt = [];
      if (isCurrentTurnHostAbortRequested(ctx)) return;
      const progress = modelRetryCounts(event.attempt, event.maxAttempts);
      const rawRetryError = typeof event.errorMessage === 'string' ? event.errorMessage.trim() : '';
      if (isOpenCodeGoRegionRejection(rawRetryError || ctx.pendingAssistantError?.sdkError || ctx.pendingAssistantError?.message || '')) {
        queue.push({
          type: 'error',
          source: 'pi',
          data: {
            message: JSON.stringify({ message: OPEN_CODE_GO_REGION_GUIDANCE }),
            errorStatus: 400, isTerminal: false, willRetry: true,
            ...(progress ? { retryAttempt: progress.attempt, maxRetries: progress.maxAttempts } : {}),
          },
        });
        return;
      }
      const sdkError = typeof event.errorMessage === 'string' ? redactSensitiveText(event.errorMessage) : undefined;
      const pendingError = rawRetryError ? null : ctx.pendingAssistantError;
      const rawMessage = rawRetryError || pendingError?.sdkError || pendingError?.message || '';
      const messageForDisplay = sdkError?.trim() || pendingError?.message || '';
      const signals = extractNonSecretErrorSignals(rawMessage);
      const errorStatus = piReportedHttpStatus(rawMessage) ?? signals.errorStatus ?? pendingError?.errorStatus;
      const concurrency = isPiConcurrencyLimit(rawMessage);
      const overload = parseOverloadError(rawMessage, errorStatus) !== null;
      const network = isNetworkishErrorMessage(rawMessage) || rawMessage === 'Stream ended without finish_reason';
      const nowMs = Date.now();
      const usageResetAt = isPiUsageResetError(rawMessage, errorStatus, signals.usageLimit)
        ? readPiUsageResetAt(event, nowMs)
          ?? pendingError?.usageResetAt
          ?? piUsageResetAtFromMessage(rawMessage, nowMs)
        : null;
      let message = messageForDisplay || 'Retrying the model request…';
      if (progress) {
        if (concurrency) message = formatTerminalRateLimitRetryMessage(messageForDisplay, progress.attempt, progress.maxAttempts);
        else if (overload) message = formatOverloadRetryMessage(messageForDisplay, progress.attempt, progress.maxAttempts);
        else if (network) message = `Reconnecting... ${progress.attempt}/${progress.maxAttempts}`;
      }
      queue.push({
        type: 'error',
        data: {
          message, isTerminal: false, willRetry: true,
          ...(overload && !concurrency && (!progress || progress.attempt === 1) ? { retryProgressOnly: true } : {}),
          ...(concurrency ? { reason: TERMINAL_RATE_LIMIT_RETRY_REASON } : overload ? { reason: UPSTREAM_OVERLOAD_REASON } : {}),
          ...(progress ? { retryAttempt: progress.attempt, maxRetries: progress.maxAttempts } : {}),
          ...(sdkError ? { sdkError } : {}),
          ...(errorStatus !== undefined ? { errorStatus } : {}),
          ...(usageResetAt !== null ? { usageResetAt } : {}),
        },
        source: 'pi',
      });
      return;
    }

    case 'auto_retry_end': {
      if (ctx.turnSettled) return;
      if (event.success === true) {
        ctx.pendingAssistantError = null;
        return;
      }
      const hostAbortRequested = isCurrentTurnHostAbortRequested(ctx);
      settlePiRun(ctx);
      if (hostAbortRequested) {
        ctx.pendingAssistantError = null;
        clearPiHostAbortRequests(ctx);
        pushStatus(queue, ctx, 'Done', false);
        pushPiTerminal(queue, ctx, {
          type: 'done',
          data: { type: 'pi/auto_retry_end', status: 'cancelled', usage: piTurnUsageOf(ctx) },
          source: 'pi',
        });
        return;
      }
      const rawFinalError = typeof event.finalError === 'string' && event.finalError.trim()
        ? event.finalError.trim()
        : null;
      const pendingError = ctx.pendingAssistantError;
      const finalError = rawFinalError
        ? piAssistantErrorOf(rawFinalError)
        : pendingError ?? piAssistantErrorOf('pi auto-retry failed');
      const finalMessage = rawFinalError ?? finalError.sdkError ?? finalError.message;
      const reportedStatus = piReportedHttpStatus(finalMessage) ?? finalError.errorStatus;
      if (finalError.usageResetAt === undefined
        && isPiUsageResetError(finalMessage, reportedStatus, finalError.usageLimit === true)) {
        const eventResetAt = readPiUsageResetAt(event, Date.now());
        if (eventResetAt !== null) finalError.usageResetAt = eventResetAt;
      }
      ctx.pendingAssistantError = null;
      ctx.terminalAssistantErrorEmitted = true;
      applyRejectedContext(ctx, finalError);
      if (finalError.reason === UPSTREAM_OVERLOAD_REASON) delete finalError.reason;
      if ((!finalError.reason || finalError.reason === 'upstream-http-error') && isTlsCertificateError(finalError.message)) {
        finalError.reason = TLS_CERTIFICATE_ERROR_REASON;
      }
      const exhaustedReason = (!finalError.reason || finalError.reason === 'upstream-http-error') && isNetworkishErrorMessage(finalError.message)
        ? PI_GATEWAY_DROP_REASON
        : undefined;
      queue.push({
        type: 'error',
        data: {
          ...piTerminalAssistantError(finalError, reportedStatus),
          usage: piTurnUsageOf(ctx),
          ...(finalError.reason === UNSUPPORTED_REQUEST_OPTION_REASON ? {
            piCacheCompatibility: ctx.getCacheCompatibility?.(),
            piCacheRecoverySafe: ctx.cacheRecoveryHasOutput === false,
            ...(ctx.cacheRecoveryHandled ? { piCacheRecoveryHandled: true } : {}),
          } : {}),
          isTerminal: true,
          ...(exhaustedReason ? { reason: exhaustedReason } : {}),
        },
        source: 'pi',
      });
      pushStatus(queue, ctx, 'Done', false);
      pushPiTerminal(queue, ctx, {
        type: 'done',
        data: {
          type: 'pi/auto_retry_end', status: 'failed', result: '',
          requestUsage: ctx.requestUsageTracker.snapshot(), usage: piTurnUsageOf(ctx),
        },
        source: 'pi',
      });
      return;
    }

    case 'compaction_start': {
      ctx.replyPhase = event.reason === 'threshold' && ctx.replyPhase === 'agent-ended'
        ? 'threshold-compaction' : null;
      const background = !ctx.isStreaming;
      ctx.activeCompaction = { generation: ctx.turnGeneration, background, model: ctx.currentModel };
      clearDeferredPhaseStatus(ctx);
      ctx.lastStatusPushAt = Date.now();
      pushStatus(queue, ctx, PI_STATUS_COMPACTING, true, background ? { turnScope: 'background' } : undefined);
      return;
    }

    case 'compaction_end': {
      const compact = ctx.activeCompaction;
      ctx.activeCompaction = null;
      if (ctx.lastRunningStatus === PI_STATUS_COMPACTING) ctx.lastRunningStatus = PI_STATUS_THINKING;
      const belongsToCurrentTurn = !compact || compact.generation === ctx.turnGeneration;
      const background = !belongsToCurrentTurn || (compact?.background ?? !ctx.isStreaming);
      const compactScope = background ? { turnScope: 'background' as const } : undefined;
      const appendToTurn = !background && ctx.isStreaming;
      if (belongsToCurrentTurn && !background) ctx.replyPhase = null;
      if (isFailedOrAbortedPiCompaction(event)) {
        if (belongsToCurrentTurn && !ctx.isStreaming) {
          pushStatus(queue, ctx, 'Done', false, compactScope);
        } else if (appendToTurn) {
          pushStatus(queue, ctx, ctx.lastRunningStatus, true);
        }
        return;
      }
      if (belongsToCurrentTurn && !background) ctx.requestWindowExceeded = false;
      const result = event.result as {
        tokensBefore?: number;
        estimatedTokensAfter?: number;
        usage?: PiUsage;
        model?: string;
      } | null;
      const compactUsage = result?.usage;
      if (compactUsage && typeof compactUsage === 'object') {
        const input = typeof compactUsage.input === 'number' && Number.isFinite(compactUsage.input) && compactUsage.input > 0 ? compactUsage.input : 0;
        const output = typeof compactUsage.output === 'number' && Number.isFinite(compactUsage.output) && compactUsage.output > 0 ? compactUsage.output : 0;
        const cacheRead = typeof compactUsage.cacheRead === 'number' && Number.isFinite(compactUsage.cacheRead) && compactUsage.cacheRead > 0 ? compactUsage.cacheRead : 0;
        const cacheWrite = typeof compactUsage.cacheWrite === 'number' && Number.isFinite(compactUsage.cacheWrite) && compactUsage.cacheWrite > 0 ? compactUsage.cacheWrite : 0;
        const cacheWrite1h = typeof compactUsage.cacheWrite1h === 'number' && Number.isFinite(compactUsage.cacheWrite1h) && compactUsage.cacheWrite1h > 0 ? compactUsage.cacheWrite1h : undefined;
        const reasoning = parseOutputLimitDetails({
          outputTokens: output, reasoningTokens: compactUsage.reasoning,
        })?.reasoningTokens;
        const cost = compactUsage.cost?.total;
        const hasBillableCompactUsage = input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0;
        if (hasBillableCompactUsage) {
          const reportedModel = typeof result?.model === 'string' ? result.model.trim() : '';
          const compactModel = reportedModel || (compact ? compact.model : ctx.currentModel);
          const recordedAt = Date.now();
          ctx.requestUsageTracker.ingest({
            model: compactModel,
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheCreateTokens: cacheWrite,
          });
          const compactSegment: UsageSegment = {
            id: appendToTurn ? `pi-compact:${++ctx.turnUsageSegmentSeq}` : 'pi-compact:1',
            ...(compactModel ? { model: compactModel } : {}),
            modelConfirmed: Boolean(reportedModel),
            inputTokens: input,
            outputTokens: output,
            ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
            cacheReadTokens: cacheRead,
            cacheCreateTokens: cacheWrite,
            ...(cacheWrite1h !== undefined ? { cacheCreate1hTokens: cacheWrite1h } : {}),
            ...(typeof cost === 'number' && Number.isFinite(cost) ? { costUsd: cost } : {}),
            priceVariant: 'standard',
          };
          if (appendToTurn) {
            ctx.turnTokens += input + output;
            ctx.turnInput += input;
            ctx.turnOutput += output;
            if (reasoning !== undefined) ctx.turnReasoning = (ctx.turnReasoning ?? 0) + reasoning;
            ctx.turnCacheRead += cacheRead;
            ctx.turnCacheWrite += cacheWrite;
            if (typeof cost === 'number' && Number.isFinite(cost)) ctx.costUsd += cost;
            ctx.turnUsageSegments.push(compactSegment);
            ctx.usageReceipts.push({ ...compactSegment, recordedAt });
            publishUsageReceipts(queue, ctx);
          } else {
            const receipt: PiUsageReceipt = { ...compactSegment, recordedAt };
            queue.push({
              type: 'account_usage',
              source: 'pi',
              turnScope: 'background',
              data: {
                type: 'pi/request_usage',
                usage: {
                  settlementId: `pi-compact:${randomUUID()}`,
                  receipts: [receipt],
                  inputTokens: input,
                  outputTokens: output,
                  cacheReadTokens: cacheRead,
                  cacheCreationTokens: cacheWrite,
                  segments: [receipt],
                  segmentsComplete: true,
                },
              },
            });
          }
        }
      }
      const postTokens = result?.estimatedTokensAfter;
      const hasCurrentSnapshot = belongsToCurrentTurn
        && typeof postTokens === 'number' && Number.isFinite(postTokens) && postTokens >= 0;
      if (hasCurrentSnapshot) {
        ctx.contextTokens = postTokens;
        if (postTokens > 0) ctx.contextMeasured = true;
      }
      queue.push({
        type: 'compact_boundary',
        data: {
          boundaryId: `pi-compact:${randomUUID()}`,
          trigger: event.reason === 'manual' ? 'manual' : 'auto',
          preTokens: result?.tokensBefore,
          ...(hasCurrentSnapshot ? { postTokens } : {}),
        },
        source: 'pi',
        ...compactScope,
      });
      if (belongsToCurrentTurn && (background || event.reason === 'manual') && !ctx.isStreaming) {
        pushStatus(queue, ctx, 'Done', false, {
          ...compactScope,
          ...(hasCurrentSnapshot ? { contextSnapshotAuthoritative: true } : {}),
        });
      } else if (hasCurrentSnapshot && appendToTurn) {
        pushStatus(queue, ctx, ctx.lastRunningStatus, true, { contextSnapshotAuthoritative: true });
      } else if (appendToTurn) {
        pushStatus(queue, ctx, ctx.lastRunningStatus, true);
      }
      return;
    }

    case 'queue_update':
    case 'entry_appended':
    case 'session_info_changed':
    case 'thinking_level_changed':
    case 'summarization_retry_scheduled':
    case 'summarization_retry_attempt_start':
    case 'summarization_retry_finished':
    case 'bash_execution_update':
    case 'session_compact_failed':
      return;

    case 'extension_error': {
      ctx.logger.warn('pi extension error', {
        extensionPath: event.extensionPath,
        event: event.event,
        error: event.error,
      });
      return;
    }

    default:
      ctx.logger.warn('pi translator: unhandled event dropped', { type: event.type });
  }
}

function observePiTokenSpeed(
  delta: Record<string, unknown>,
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
): void {
  if (!ctx.isStreaming) return;
  switch (delta.type) {
    case 'text_start':
    case 'thinking_start':
    case 'toolcall_start':
      ctx.tokenSpeed.start(Date.now(), delta.type === 'thinking_start' ? 'thinking' : 'visible');
      return;
    case 'toolcall_delta':
    case 'text_delta':
    case 'thinking_delta':
      if (typeof delta.delta === 'string' &&
        ctx.tokenSpeed.recordDelta(delta.delta, Date.now(), delta.type === 'thinking_delta' ? 'thinking' : 'visible')) {
        pushStatus(queue, ctx, ctx.lastRunningStatus, true);
      }
      return;
    case 'toolcall_end':
      ctx.tokenSpeed.pause();
      return;
  }
}

function handleAssistantDelta(
  delta: Record<string, unknown>,
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
): void {
  const contentIndex = typeof delta.contentIndex === 'number' ? delta.contentIndex : 0;

  switch (delta.type) {
    case 'text_delta': {
      if (typeof delta.delta === 'string' && delta.delta.length > 0) {
        const buffer = ctx.streamStopTokenByIndex.get(contentIndex)
          ?? { pending: '', emitted: false };
        const visible = holdStandaloneStopTokenDelta(buffer, delta.delta);
        ctx.streamStopTokenByIndex.set(contentIndex, buffer);
        if (visible && visible.length > 0) {
          queue.push({ type: 'text', data: { text: visible, isFinal: false }, source: 'pi' });
        }
      }
      return;
    }

    case 'thinking_start': {
      ensureThinkingBlock(
        contentIndex,
        queue,
        ctx,
        isRedactedThinkingDelta(delta, contentIndex),
      );
      return;
    }

    case 'thinking_delta': {
      const redacted = isRedactedThinkingDelta(delta, contentIndex);
      const block = ensureThinkingBlock(contentIndex, queue, ctx, redacted);
      if (redacted && !block.redacted) {
        block.redacted = true;
        queue.push({
          type: 'thinking',
          data: { stage: 'redacted', blockId: block.blockId },
          source: 'pi',
        });
        return;
      }
      if (block.redacted) return;
      if (typeof delta.delta === 'string' && delta.delta.length > 0) {
        queue.push({
          type: 'thinking',
          data: { stage: 'delta', blockId: block.blockId, text: delta.delta },
          source: 'pi',
        });
      }
      return;
    }

    case 'thinking_end': {
      const redacted = isRedactedThinkingDelta(delta, contentIndex);
      const block = ensureThinkingBlock(contentIndex, queue, ctx, redacted);
      ctx.thinkingBlocks.delete(contentIndex);
      if (redacted || block.redacted) {
        queue.push({
          type: 'thinking',
          data: { stage: 'redacted', blockId: block.blockId },
          source: 'pi',
        });
        return;
      }
      queue.push({
        type: 'thinking',
        data: {
          stage: 'final',
          blockId: block.blockId,
          text: typeof delta.content === 'string' ? delta.content : '',
          durationMs: Date.now() - block.startedAt,
        },
        source: 'pi',
      });
      return;
    }

    case 'start':
    case 'text_start':
    case 'text_end':
    case 'toolcall_start':
    case 'toolcall_delta':
    case 'toolcall_end':
    case 'done':
    case 'error':
      return;

    default:
      ctx.logger.warn('pi translator: unhandled assistant delta', { type: delta.type });
  }
}

function ensureThinkingBlock(
  contentIndex: number,
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  redacted = false,
): PiThinkingBlock {
  const existing = ctx.thinkingBlocks.get(contentIndex);
  if (existing) return existing;
  const block = {
    blockId: `${ctx.thinkingIdPrefix}-${++ctx.thinkingSeq}`,
    startedAt: Date.now(),
    redacted,
  };
  ctx.thinkingBlocks.set(contentIndex, block);
  if (!redacted) {
    queue.push({
      type: 'thinking',
      data: { stage: 'start', blockId: block.blockId, startedAt: block.startedAt },
      source: 'pi',
    });
  }
  return block;
}
