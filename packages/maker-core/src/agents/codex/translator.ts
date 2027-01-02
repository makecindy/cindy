import { nativeToolMediaFields, type NativeToolMedia } from '@cindy/maker-shared/tool-process-media';

import {
  UPSTREAM_SERVER_ERROR_REASON,
  REQUEST_BUDGET_EXCEEDED_REASON,
  extractNonSecretErrorSignals,
  extractProviderSafetyRefusalCategory,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import {
  stableInternalWebCitationBoundary,
  stableStandaloneModelStopTokenBoundary,
  stripInternalWebCitations,
} from '@cindy/maker-shared/internal-citation';
import { formatWaitDuration } from '@cindy/maker-shared/tool-use-descriptor';
import { unwrapProgressiveCallTool } from './cindy-call-tool.js';

import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { sampleGenerationDuration } from '../shared/live-generation-snapshot.js';
import {
  CalibratedTokenSpeedMeter,
  estimateWordTokens,
  type SpeedCalibrationReport,
} from '../shared/calibrated-token-speed.js';
import type { AgentEvent, AgentTaskStatus, AgentTaskUpdateEventData, GeneratedImageEventData } from '../../types/events.js';
import { normalizeAccountRateLimitSnapshot } from '../../types/account-rate-limits.js';
import type { AsyncQueue } from '../shared/async-queue.js';
import type { CodexDownshiftModelRejection } from '../base-agent.js';
import { stripTerminalControlSequences } from '../shared/terminal-output.js';
import { parseReconnectAttemptMessage } from '../shared/network-error.js';
import {
  UPSTREAM_OVERLOAD_REASON,
  formatOverloadRetryMessage,
  parseOverloadError,
} from '../shared/overload-error.js';
import {
  CONTEXT_OVERFLOW_REASON,
  isContextOverflowErrorMessage,
} from '../shared/context-overflow-error.js';
import {
  UPSTREAM_STREAM_INTERRUPTED_REASON,
  isStreamInterruptedErrorMessage,
} from '../shared/stream-interrupt-error.js';
import { isUpstreamAccountModelDenial } from '../shared/upstream-account-model-denial.js';
import {
  CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON, PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON,
  codexCompactProxyLimit, type LocalRequestBodyLimit,
} from '@cindy/maker-shared/context-overflow-error';
import { isRemoteCompactEncryptedContentError, REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON } from '../shared/remote-compact-encrypted-error.js';
import { commandExecutionDisplayInput, type CommandExecutionDisplayInput } from './command-display.js';
import { annotateSandboxInitFailure } from './sandbox-init-failure.js';
import { codexResponseSampledTokens } from './app-server/response-timing.js';
import { codexErrorInfoTag } from './app-server/protocol.js';
import {
  formatTerminalRateLimitRetryMessage,
  TERMINAL_RATE_LIMIT_RETRY_REASON,
} from './terminal-rate-limit-retry.js';
import type {
  ItemCompletedNotification,
  ItemStartedNotification,
  ItemUpdatedNotification,
  AgentMessageDeltaNotification,
  TurnPlanUpdatedNotification,
  ErrorNotification,
  ReasoningSummaryTextDeltaNotification,
  ReasoningSummaryPartAddedNotification,
  ReasoningTextDeltaNotification,
  AccountRateLimitsUpdatedNotification,
  CodexErrorInfo,
} from './app-server/protocol.js';

export interface CodexRuntimeState {
  collabToolItems: Map<string, CollabAgentToolCallItem>;
  samplingSegments: Map<string, { threadId: string; turnId: string; attempt: number; itemIds: Set<string> }>;
  reasoningStartedAt: Map<string, number>;
  reasoningTextLen: Map<string, number>;
  reasoningSpeedParts: Map<string, {
    source: 'summary' | 'content';
    parts: Map<number, { deltaLength: number; measuredLength: number }>;
  }>;
  itemTextLen: Map<string, number>;
  tokenSpeed: CalibratedTokenSpeedMeter;
  speedOutputTokens: number;
  unpairedOutputTokens: number;
  generationSegmentComplete: boolean;
  generationStartedAt: number | null;
  generationPendingToolIds: Set<string>;
  generationStreamItemIds: Set<string>;
  generationDurationMs: number;
  generationOutputDurationMs: number;
  generationOutputTokens: number;
  generationTurnId: string | null;
  responseEndSignals: boolean;
  pendingServerTimings: Array<{ turnId: string; tokens: number; samplingMs: number }>;
  serverTimingTotal: number;
  lastSettledResponse: { turnId: string; outputTokens: number; requestIndex: number } | null;
  generationTimingReliable: boolean;
  generationHeartbeatAt: number | null;
  generationHeartbeatTimer: ReturnType<typeof setInterval> | null;
  itemRawText: Map<string, string>;
  itemTextProgress: Map<string, { rawOffset: number; pending: string; fullScan: boolean }>;
  itemDeltaText: Map<string, string>;
  itemSnapshotText: Map<string, string>;
  itemMessagePhase: Map<string, 'commentary' | 'final_answer'>;
  emittedToolUse: Set<string>;
  pendingWebSearchInput: Map<string, WebSearchInput>;
  emittedWebSearchInput: Map<string, WebSearchInput>;
  emittedSleepDurationMs: Map<string, number | undefined>;
  subagentNamesByThreadId: Map<string, string>;
  activeSubagentThreadIds: Set<string>;
  lastAuthErrorKey: string | null;
  networkRetryNotice: { key: string; capacityNoticePending: boolean } | null;
}

export function newCodexRuntimeState(): CodexRuntimeState {
  return {
    collabToolItems: new Map(),
    samplingSegments: new Map(),
    reasoningStartedAt: new Map(),
    reasoningTextLen: new Map(),
    reasoningSpeedParts: new Map(),
    itemTextLen: new Map(),
    tokenSpeed: new CalibratedTokenSpeedMeter({ estimate: estimateWordTokens, thinkingScale: 1, summarizedThinking: true }),
    speedOutputTokens: 0,
    unpairedOutputTokens: 0,
    generationSegmentComplete: true,
    generationStartedAt: null,
    generationPendingToolIds: new Set(),
    generationStreamItemIds: new Set(),
    generationDurationMs: 0,
    generationOutputDurationMs: 0,
    generationOutputTokens: 0,
    generationTurnId: null,
    responseEndSignals: false,
    pendingServerTimings: [],
    serverTimingTotal: 0,
    lastSettledResponse: null,
    generationTimingReliable: true,
    generationHeartbeatAt: null,
    generationHeartbeatTimer: null,
    itemRawText: new Map(),
    itemTextProgress: new Map(),
    itemDeltaText: new Map(),
    itemSnapshotText: new Map(),
    itemMessagePhase: new Map(),
    emittedToolUse: new Set(),
    pendingWebSearchInput: new Map(),
    emittedWebSearchInput: new Map(),
    emittedSleepDurationMs: new Map(),
    subagentNamesByThreadId: new Map(),
    activeSubagentThreadIds: new Set(),
    lastAuthErrorKey: null,
    networkRetryNotice: null,
  };
}

const CODEX_GENERATION_HEARTBEAT_MS = 5_000;
const CODEX_GENERATION_SUSPEND_GAP_MS = 30_000;

function stopCodexGenerationHeartbeat(rt: CodexRuntimeState): void {
  if (rt.generationHeartbeatTimer !== null) clearInterval(rt.generationHeartbeatTimer);
  rt.generationHeartbeatTimer = null;
  rt.generationHeartbeatAt = null;
}

function sampleCodexGenerationHeartbeat(rt: CodexRuntimeState, now = Date.now()): void {
  const previous = rt.generationHeartbeatAt;
  if (
    previous !== null &&
    now - previous > CODEX_GENERATION_HEARTBEAT_MS + CODEX_GENERATION_SUSPEND_GAP_MS
  ) {
    rt.generationTimingReliable = false;
    rt.tokenSpeed.invalidate();
  }
  rt.generationHeartbeatAt = now;
}

function startCodexGenerationHeartbeat(rt: CodexRuntimeState): void {
  stopCodexGenerationHeartbeat(rt);
  rt.generationHeartbeatAt = Date.now();
  const timer = setInterval(() => {
    sampleCodexGenerationHeartbeat(rt);
  }, CODEX_GENERATION_HEARTBEAT_MS);
  timer.unref?.();
  rt.generationHeartbeatTimer = timer;
}

export function resetCodexSpeed(rt: CodexRuntimeState): void {
  rt.tokenSpeed.reset();
  rt.speedOutputTokens = 0;
  rt.unpairedOutputTokens = 0;
}

export function codexUsageRefreshDue(
  rt: CodexRuntimeState, lastRefreshAt: number, hadLiveRate: boolean, now = Date.now(),
): boolean {
  return now - lastRefreshAt >= 500 || (!hadLiveRate && rt.generationTimingReliable && rt.tokenSpeed.hasLiveRate);
}

export function codexSpeedSnapshot(rt: CodexRuntimeState, now = Date.now()): TokenSpeedSnapshot | undefined {
  if (!rt.generationTimingReliable) return undefined;
  const speed = rt.tokenSpeed.snapshot(now);
  return speed && rt.unpairedOutputTokens > 0
    ? { ...speed, totalOutputTokens: speed.tokens + rt.unpairedOutputTokens }
    : speed;
}

export function settleCodexSpeedUsage(
  rt: CodexRuntimeState,
  last: { outputTokens: number; reasoningOutputTokens?: number },
  now = Date.now(),
): SpeedCalibrationReport | undefined {
  rt.generationStreamItemIds.clear();
  rt.generationOutputTokens += last.outputTokens;
  const pairedDurationMs = sampleGenerationDuration(rt.generationDurationMs, rt.generationStartedAt, now);
  const responseWallMs = pairedDurationMs - rt.generationOutputDurationMs;
  rt.generationOutputDurationMs = pairedDurationMs;
  if (responseWallMs <= 0) rt.generationSegmentComplete = false;
  if (!rt.generationTimingReliable) {
    rt.tokenSpeed.invalidate();
    return undefined;
  }
  if (responseWallMs <= 0) {
    rt.unpairedOutputTokens += last.outputTokens;
    rt.tokenSpeed.discardRequest(now);
    return undefined;
  }
  rt.speedOutputTokens += last.outputTokens;
  const turnId = rt.generationTurnId;
  const index = rt.pendingServerTimings.findIndex((entry) => entry.turnId === turnId && entry.tokens === last.outputTokens);
  const timing = index >= 0 ? rt.pendingServerTimings[index] : undefined;
  if (index >= 0) rt.pendingServerTimings.splice(0, index + 1);
  const report = rt.tokenSpeed.settle(rt.speedOutputTokens, now, last.reasoningOutputTokens, responseWallMs,
    timing ? { tokens: last.outputTokens, ms: timing.samplingMs } : undefined);
  rt.lastSettledResponse = turnId && report && !timing
    ? { turnId, outputTokens: last.outputTokens, requestIndex: rt.tokenSpeed.lastRequestIndex }
    : null;
  return report;
}

export function noteCodexResponseEnded(rt: CodexRuntimeState, turnId: string, endedAt = Date.now()): void {
  if (rt.generationTurnId !== turnId) return;
  rt.responseEndSignals = true;
  rt.generationStreamItemIds.clear();
  rt.tokenSpeed.pause(endedAt);
}

const MAX_PENDING_SERVER_TIMINGS = 16;

export function noteCodexResponseTiming(
  rt: CodexRuntimeState,
  timing: { turnId: string; sampledTokensTotal: number; samplingMs: number },
): boolean {
  if (!rt.generationTimingReliable || rt.generationTurnId !== timing.turnId) return false;
  const tokens = codexResponseSampledTokens(timing.sampledTokensTotal, rt.serverTimingTotal);
  rt.serverTimingTotal = timing.sampledTokensTotal;
  const settled = rt.lastSettledResponse;
  if (settled && settled.turnId === timing.turnId && settled.outputTokens === tokens && rt.pendingServerTimings.length === 0) {
    rt.lastSettledResponse = null;
    return rt.tokenSpeed.applyServerTiming(settled.requestIndex, timing.samplingMs);
  }
  rt.pendingServerTimings.push({ turnId: timing.turnId, tokens, samplingMs: timing.samplingMs });
  if (rt.pendingServerTimings.length > MAX_PENDING_SERVER_TIMINGS) rt.pendingServerTimings.shift();
  return false;
}

export function resetCodexGenerationTiming(rt: CodexRuntimeState, preserveSpeed = false): void {
  stopCodexGenerationHeartbeat(rt);
  rt.reasoningSpeedParts.clear();
  if (preserveSpeed) rt.tokenSpeed.reopen();
  else resetCodexSpeed(rt);
  rt.generationSegmentComplete = true;
  rt.generationStartedAt = null;
  rt.generationPendingToolIds.clear();
  rt.generationStreamItemIds.clear();
  rt.generationDurationMs = 0;
  rt.generationOutputDurationMs = 0;
  rt.generationOutputTokens = 0;
  rt.generationTurnId = null;
  rt.pendingServerTimings = [];
  rt.serverTimingTotal = 0;
  rt.lastSettledResponse = null;
  rt.generationTimingReliable = true;
}

function closeCodexGenerationInterval(rt: CodexRuntimeState, endedAt: number): void {
  const startedAt = rt.generationStartedAt;
  rt.generationStartedAt = null;
  sampleCodexGenerationHeartbeat(rt);
  stopCodexGenerationHeartbeat(rt);
  if (startedAt === null) return;
  if (endedAt < startedAt) {
    rt.generationTimingReliable = false;
    rt.tokenSpeed.invalidate();
    return;
  }
  rt.generationDurationMs += endedAt - startedAt;
}

export function beginCodexGenerationTurn(
  rt: CodexRuntimeState,
  turnId: string,
  startedAt = Date.now(),
): void {
  if (rt.generationTurnId !== turnId) {
    resetCodexGenerationTiming(rt, true);
    rt.generationTurnId = turnId;
  }
  if (rt.generationStartedAt === null && rt.generationPendingToolIds.size === 0) {
    rt.generationStartedAt = startedAt;
    startCodexGenerationHeartbeat(rt);
  }
}

export function finalizeCodexGenerationTurn(
  rt: CodexRuntimeState,
  turnId: string,
  completedAt = Date.now(),
): void {
  if (rt.generationTurnId !== turnId) return;
  if (rt.generationPendingToolIds.size > 0) {
    rt.generationTimingReliable = false;
    rt.generationStartedAt = null;
    stopCodexGenerationHeartbeat(rt);
    return;
  }
  closeCodexGenerationInterval(rt, completedAt);
}

export function codexGenerationDurationMs(rt: CodexRuntimeState): number | undefined {
  return rt.generationTimingReliable && rt.generationDurationMs > 0
    ? rt.generationDurationMs
    : undefined;
}

export function pauseCodexGeneration(
  rt: CodexRuntimeState,
  turnId: string,
  pauseId: string,
  pausedAt = Date.now(),
): void {
  if (rt.generationTurnId !== turnId) {
    beginCodexGenerationTurn(rt, turnId, pausedAt);
    rt.generationTimingReliable = false;
  }
  if (!pauseId) {
    rt.generationTimingReliable = false;
    return;
  }
  if (rt.generationPendingToolIds.has(pauseId)) return;
  if (rt.generationPendingToolIds.size === 0) closeCodexGenerationInterval(rt, pausedAt);
  rt.generationPendingToolIds.add(pauseId);
  rt.tokenSpeed.pause(pausedAt);
}

export function resumeCodexGeneration(
  rt: CodexRuntimeState,
  turnId: string,
  pauseId: string,
  resumedAt = Date.now(),
): void {
  if (rt.generationTurnId !== turnId || !rt.generationPendingToolIds.delete(pauseId)) {
    rt.generationTimingReliable = false;
    return;
  }
  if (rt.generationPendingToolIds.size === 0) rt.generationStartedAt = resumedAt;
  if (rt.generationPendingToolIds.size === 0) startCodexGenerationHeartbeat(rt);
}

const CODEX_GENERATION_PAUSE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'commandExecution',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageGeneration',
  'imageView',
  'contextCompaction',
  'sleep',
]);

function noteCodexGenerationBoundary(
  rt: CodexRuntimeState,
  phase: ItemPhase,
  item: { id?: unknown; type?: unknown },
  notification: { turnId?: unknown },
): void {
  const turnId = notification.turnId;
  if (typeof turnId !== 'string') return;
  const receivedAt = Date.now();
  if (rt.generationTurnId !== turnId) {
    beginCodexGenerationTurn(rt, turnId, receivedAt);
    rt.generationTimingReliable = false;
  }
  if (phase === 'started' && rt.generationPendingToolIds.size === 0) {
    if (item.type === 'reasoning' || item.type === 'agentMessage') {
      if (typeof item.id === 'string') rt.generationStreamItemIds.add(item.id);
      rt.tokenSpeed.start(receivedAt, item.type === 'reasoning' ? 'thinking' : 'visible');
    }
  }
  if (
    typeof item.type !== 'string' ||
    !CODEX_GENERATION_PAUSE_ITEM_TYPES.has(item.type)
  ) {
    return;
  }
  if (typeof item.id !== 'string' || item.id.length === 0) {
    rt.generationTimingReliable = false;
    return;
  }
  const pauseId = `item:${item.id}`;
  if (phase === 'started') {
    pauseCodexGeneration(rt, turnId, pauseId, receivedAt);
    return;
  }
  if (phase !== 'completed') return;
  resumeCodexGeneration(rt, turnId, pauseId, receivedAt);
}

interface TranslatorLog {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  debug(msg: string, ctx?: Record<string, unknown>): void;
}

export interface CodexTranslateContext {
  rt: CodexRuntimeState;
  log: TranslatorLog;
  background?: boolean;
  approvalDenialReason?: string;
  compacting?: boolean;
  observedUpstreamServerError?: boolean;
  observedRequestBudgetExceeded?: boolean;
  observedLocalRequestBodyLimit?: LocalRequestBodyLimit;
  previousCompactionModelRejection?: CodexDownshiftModelRejection;
  onSamplingAttemptFailed?: () => void;
  onCapacityRetry?: (info: { errorStatus?: number; turnId?: string }) => void;
  onCompactBoundary?: () => void;
  onItemBoundary?: () => void;
  compactTrigger?: 'auto' | 'manual';
  tryTakeOverOverload?: () => { attempt: number; maxAttempts: number } | null;
  tryTakeOverTerminalRateLimit?: () => {
    attempt: number;
    maxAttempts: number;
  } | null;
  resolveCollabTargets?: (
    tool: string,
    receiverThreadIds: readonly string[],
  ) => {
    targets: string[];
    targetCount: number;
    namesByThreadId?: ReadonlyMap<string, string>;
  };
}

type ItemPhase = 'started' | 'updated' | 'completed';
const SAMPLING_ACCEPTED_TOOL_TYPES = new Set([
  'commandExecution', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'fileChange', 'sleep',
]);

function isStreamEndedBeforeResponseCompleted(message: string): boolean {
  for (const line of message.split(/[\r\n\u2028\u2029]/)) {
    const start = /stream ended before/i.exec(line);
    if (start && /response\.completed/i.test(line.slice(start.index + start[0].length))) {
      return true;
    }
  }
  return false;
}

function isSamplingStreamFailure(error: CodexErrorInput | null | undefined): boolean {
  const tag = codexErrorInfoTag(error?.codexErrorInfo);
  const message = error?.message ?? '';
  return tag === 'responseStreamDisconnected' ||
    tag === 'responseTooManyFailedAttempts' ||
    /stream disconnected|retrying sampling request/i.test(message) ||
    isStreamEndedBeforeResponseCompleted(message);
}

function samplingSegment(rt: CodexRuntimeState, threadId: string, turnId: string) {
  const key = JSON.stringify([threadId, turnId]);
  let segment = rt.samplingSegments.get(key);
  if (!segment) {
    segment = { threadId, turnId, attempt: 1, itemIds: new Set<string>() };
    rt.samplingSegments.set(key, segment);
  }
  return segment;
}

function failSamplingSegment(rt: CodexRuntimeState, threadId: string, turnId: string) {
  const segment = rt.samplingSegments.get(JSON.stringify([threadId, turnId]));
  if (!segment) return undefined;
  const agentMessageIds = [...segment.itemIds];
  segment.itemIds.clear();
  const attempt = segment.attempt++;
  return agentMessageIds.length ? { threadId, turnId, attempt, agentMessageIds } : undefined;
}

export function finishCodexSamplingTurn(
  rt: CodexRuntimeState, threadId: string, turnId: string, status: string,
  error?: Parameters<typeof classifyCodexError>[0],
) {
  const key = JSON.stringify([threadId, turnId]);
  const segment = rt.samplingSegments.get(key);
  const failure = status !== 'completed' && segment &&
    (segment.attempt > 1 || isSamplingStreamFailure(error))
    ? failSamplingSegment(rt, threadId, turnId) : undefined;
  rt.samplingSegments.delete(key);
  return failure;
}

export function translateItemNotification(
  phase: ItemPhase,
  notification:
    | ItemStartedNotification['params']
    | ItemUpdatedNotification['params']
    | ItemCompletedNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const item = notification.item;
  if (!item || typeof item !== 'object') {
    ctx.log.warn('item notification missing item field', { phase });
    return;
  }
  const itemType = (item as { type?: unknown }).type;
  if (typeof itemType !== 'string') {
    ctx.log.warn('item missing type field', { phase, itemKeys: Object.keys(item) });
    return;
  }
  if (itemType === 'agentMessage') {
    samplingSegment(ctx.rt, notification.threadId, notification.turnId).itemIds.add(item.id);
  } else if (phase === 'completed' &&
    SAMPLING_ACCEPTED_TOOL_TYPES.has(itemType)) {
    const key = JSON.stringify([notification.threadId, notification.turnId]);
    const accepted = ctx.rt.samplingSegments.get(key);
    if (accepted?.itemIds.size) {
      const target = queue;
      const agentMessageIds = [...accepted.itemIds];
      let attached = false;
      queue = {
        ...target,
        get pending() { return target.pending; },
        push(event) {
          if (!attached && (event.type === 'tool_result_full' || event.type === 'tool_result')) {
            attached = true;
            return target.push({ ...event, data: { ...(event.data as Record<string, unknown>),
              assistantSamplingAccepted: { agentMessageIds } } });
          }
          return target.push(event);
        },
      };
    }
    ctx.rt.samplingSegments.delete(key);
  }
  if (!ctx.background) {
    noteCodexGenerationBoundary(
      ctx.rt,
      phase,
      item as { id?: unknown; type?: unknown },
      notification as { turnId?: unknown },
    );
  }

  ctx.onItemBoundary?.();
  switch (itemType) {
    case 'agentMessage':
    case 'reasoning': {
      if (itemType === 'agentMessage') handleAgentMessage(phase, item as unknown as AgentMessageItem, queue, ctx);
      else handleReasoning(phase, item as ReasoningItem, queue, ctx);
      if (!ctx.background && phase === 'completed' && ctx.rt.generationStreamItemIds.delete(item.id) &&
          ctx.rt.generationStreamItemIds.size === 0 && !ctx.rt.responseEndSignals) ctx.rt.tokenSpeed.pause();
      return;
    }
    case 'commandExecution':
      handleCommandExecution(phase, item as unknown as CommandExecutionItem, queue, ctx);
      return;
    case 'mcpToolCall':
      handleMcpToolCall(phase, item as unknown as McpToolCallItem, queue, ctx);
      return;
    case 'dynamicToolCall':
      handleDynamicToolCall(phase, item as unknown as DynamicToolCallItem, queue, ctx);
      return;
    case 'collabAgentToolCall':
      handleCollabAgentToolCall(phase, item as unknown as CollabAgentToolCallItem, queue, ctx);
      return;
    case 'webSearch':
      handleWebSearch(phase, item as unknown as WebSearchItem, queue, ctx);
      return;
    case 'fileChange':
      handleFileChange(phase, item as unknown as FileChangeItem, queue, ctx);
      return;
    case 'plan':
      handlePlan(phase, item as unknown as PlanItem, queue, ctx);
      return;
    case 'imageView':
      handleImageView(phase, item as unknown as ImageViewItem, queue);
      return;
    case 'imageGeneration':
      handleImageGeneration(phase, item as unknown as ImageGenerationItem, queue, notification);
      return;
    case 'contextCompaction':
      handleContextCompaction(phase, item as unknown as ContextCompactionItem, queue, ctx);
      return;
    case 'subAgentActivity':
      handleSubAgentActivity(phase, item as unknown as SubAgentActivityItem, queue, ctx);
      return;
    case 'sleep':
      handleSleep(phase, item as unknown as SleepItem, queue, ctx);
      return;
    case 'userMessage':
    case 'hookPrompt':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return;
    default:
      ctx.log.warn('unhandled item type', { phase, itemType });
      return;
  }
}

const OMITTED_ITEM_RESULT = 'Result omitted: too large to display.';

export function translateOmittedItem(
  phase: ItemPhase,
  notification: { threadId: string; turnId: string; item: { id?: string; type?: string; status?: string } },
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): CollabAgentToolCallItem | undefined {
  const { item } = notification;
  if (!ctx.background) noteCodexGenerationBoundary(ctx.rt, phase, item, notification);
  if (phase !== 'completed' || !item.id) return;
  const id = item.id;
  let accepted: string[] | undefined;
  if (item.type && SAMPLING_ACCEPTED_TOOL_TYPES.has(item.type)) {
    const key = JSON.stringify([notification.threadId, notification.turnId]);
    const segment = ctx.rt.samplingSegments.get(key);
    if (segment?.itemIds.size) accepted = [...segment.itemIds];
    ctx.rt.samplingSegments.delete(key);
  }
  for (const byItem of [
    ctx.rt.itemTextLen,
    ctx.rt.itemRawText,
    ctx.rt.itemDeltaText,
    ctx.rt.itemSnapshotText,
    ctx.rt.itemMessagePhase,
    ctx.rt.reasoningStartedAt,
    ctx.rt.reasoningTextLen,
    ctx.rt.reasoningSpeedParts,
    ctx.rt.pendingWebSearchInput,
    ctx.rt.emittedWebSearchInput,
    ctx.rt.emittedSleepDurationMs,
  ]) {
    byItem.delete(id);
  }
  const collab = ctx.rt.collabToolItems.get(id);
  ctx.rt.collabToolItems.delete(id);
  if (!ctx.rt.emittedToolUse.delete(id)) return;
  const terminalCollab: CollabAgentToolCallItem | undefined = collab && (item.status === 'completed' || item.status === 'failed')
    ? { ...collab, status: item.status } : undefined;
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: id, fullText: OMITTED_ITEM_RESULT, outputOmitted: 'oversized',
      isError: item.status === 'failed',
      ...(accepted ? { assistantSamplingAccepted: { agentMessageIds: accepted } } : {}) },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: OMITTED_ITEM_RESULT, toolUseIds: [id] },
    source: 'codex',
  });
  if (terminalCollab && isSpawnCollabTool(terminalCollab.tool)) {
    queue.push({ type: 'agent_task_update', source: 'codex',
      data: toCodexTaskUpdate(terminalCollab, terminalCollab.status === 'failed' ? 'failed' : 'completed', OMITTED_ITEM_RESULT) });
  }
  return terminalCollab;
}

export function isAuthMissingErrorMessage(message: string, errorStatus?: number): boolean {
  return errorStatus === 401 || /\b401\b|Missing bearer/i.test(message);
}

export function isAuthRelatedErrorMessage(message: string, errorStatus?: number): boolean {
  if (isAuthMissingErrorMessage(message, errorStatus)) return true;
  return /\bauthentication_(?:error|failed)\b|\binvalid[\s_-]*api[\s_-]*key\b|\bapi key not valid\b/i
    .test(message);
}

export interface ClassifiedCodexError {
  message: string;
  errorStatus?: number;
  errorInfoTag?: string;
  usageLimit: boolean;
  isCapacityError: boolean;
  reason?: string;
  data: Record<string, unknown> & { message: string };
}

type CodexErrorInput = {
  message?: string;
  additionalDetails?: unknown;
  codexErrorInfo?: CodexErrorInfo | null;
};

export const CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON = 'codex_compaction_model_unavailable';
export const CODEX_MODEL_UNAVAILABLE_REASON = 'model_unavailable';
export const CODEX_MODEL_UNAVAILABLE_MESSAGE =
  '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection. Choose another available model and retry.';
export const CODEX_CHATGPT_ROUTE_MODEL_UNAVAILABLE_MESSAGE =
  '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this ChatGPT account connection because it uses a third-party route prefix. Switch to the corresponding custom provider or choose a native OpenAI model and retry.';
export { CODEX_MODEL_ACCESS_DENIED_MESSAGE };

const CHATGPT_UNSUPPORTED_MODEL_PATTERN =
  /\bThe '([^'\r\n]{1,128})' model is not supported when using Codex with a ChatGPT account\b/i;

export const CODEX_ACCOUNT_ACCESS_DENIED_REASON = 'account_access_denied';
const NATIVE_PROVIDER_BAD_REQUEST =
  /^\s*(?:stream disconnected before completion:\s*)?Native provider request failed\s+\[phase=(?:adapter-event|stream-read); HTTP 400; category=request_rejected(?:; reason=context_length_exceeded)?; request=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\]\s*$/;

function accountAccessDenial(value: unknown, depth = 0): { message: string } | null {
  if (depth > 8) return null;
  if (typeof value === 'string') {
    if (value.length > 8192) return null;
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start < 0 || end < start) return null;
    try { return accountAccessDenial(JSON.parse(value.slice(start, end + 1)), depth + 1); }
    catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.code === 'ACCOUNT_SHARING_ACCESS_DENIED') {
    const message = typeof body.message === 'string' && body.message.length <= 1500
      ? redactSensitiveText(body.message) : 'The upstream account does not have access to this model.';
    return { message };
  }
  return accountAccessDenial(body.error, depth + 1) ?? accountAccessDenial(body.message, depth + 1);
}

function codexAccountAccessDenial(error: CodexErrorInput | null | undefined): { message: string } | null {
  const tag = codexErrorInfoTag(error?.codexErrorInfo);
  if (tag && !['other', 'httpConnectionFailed', 'responseStreamConnectionFailed',
    'responseStreamDisconnected', 'responseTooManyFailedAttempts'].includes(tag)) return null;
  const info = error?.codexErrorInfo;
  const status = info && typeof info === 'object'
    ? (Object.values(info)[0] as { httpStatusCode?: number | null })?.httpStatusCode : undefined;
  const message = typeof error?.message === 'string' ? error.message : '';
  const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails : '';
  const textStatus = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/i;
  const match = textStatus.exec(message.slice(0, 8192)) ?? textStatus.exec(details.slice(0, 8192));
  const effectiveStatus = status ?? (match ? Number(match[1]) : undefined);
  if (effectiveStatus !== undefined && ![400, 403, 407].includes(effectiveStatus)) return null;
  if (isAuthRelatedErrorMessage(message) || isAuthRelatedErrorMessage(details)) return null;
  return accountAccessDenial(message) ?? accountAccessDenial(details);
}

export function isCodexAccessRejectedError(
  error: CodexErrorInput | null | undefined,
  previousCompactionModelRejection?: CodexDownshiftModelRejection,
): boolean {
  return codexAccountAccessDenial(error) !== null
    || isCodexModelUnavailableError(error, previousCompactionModelRejection);
}

function extractChatgptUnsupportedModel(error: CodexErrorInput | null | undefined): string | null {
  const message = typeof error?.message === 'string' ? error.message.slice(0, 8192) : '';
  const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails.slice(0, 8192) : '';
  return CHATGPT_UNSUPPORTED_MODEL_PATTERN.exec(message)?.[1]
    ?? CHATGPT_UNSUPPORTED_MODEL_PATTERN.exec(details)?.[1]
    ?? null;
}

function isThirdPartyRoutePrefixedModel(modelId: string | null): boolean {
  if (!modelId) return false;
  const slash = modelId.indexOf('/');
  if (slash <= 0) return false;
  const prefix = modelId.slice(0, slash).toLowerCase();
  return prefix !== 'openai' && prefix !== 'chatgpt';
}

function hasModelRejection(text: string, status: number | undefined): boolean {
  if (status === 403 && /\buser not allowed to access model\b/i.test(text)) return true;
  if ((status === 400 || status === 403) && isUpstreamAccountModelDenial(text)) return true;
  if (status !== 403 && CHATGPT_UNSUPPORTED_MODEL_PATTERN.test(text)) return true;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return false;
  try {
    const body = JSON.parse(text.slice(start, end + 1)) as {
      code?: unknown; type?: unknown; error?: { code?: unknown; type?: unknown };
    } | null;
    const error = body?.error ?? body;
    if (error?.code === 'user_model_access_denied' || error?.type === 'user_model_access_denied') return true;
    return status !== 403 && (body?.error?.code === 'model_not_found' || body?.code === 'model_not_found');
  } catch {
    return false;
  }
}

export function isCodexModelUnavailableError(
  error: CodexErrorInput | null | undefined,
  previousCompactionModelRejection?: CodexDownshiftModelRejection,
): boolean {
  const message = typeof error?.message === 'string' ? error.message.slice(0, 8192) : '';
  const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails.slice(0, 8192) : '';

  const info = error?.codexErrorInfo;
  const tag = codexErrorInfoTag(info);
  if (tag === 'unauthorized' || tag === 'usageLimitExceeded' || tag === 'rateLimitExceeded'
    || tag === 'sessionBudgetExceeded' || tag === 'serverOverloaded' || tag === 'internalServerError'
    || tag === 'contextWindowExceeded' || tag === 'cyberPolicy'
    || tag === 'misalignmentPolicyViolation') return false;
  if (isProviderSafetyRefusalError(message) || isProviderSafetyRefusalError(details)) return false;
  const httpInfo: { httpStatusCode?: number | null } | undefined =
    info && typeof info === 'object' && (tag === 'httpConnectionFailed' ||
      tag === 'responseStreamConnectionFailed' || tag === 'responseStreamDisconnected' ||
      tag === 'responseTooManyFailedAttempts') ? Object.values(info)[0] : undefined;
  const textStatus = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/i;
  const match = textStatus.exec(message) ?? textStatus.exec(details);
  const status = httpInfo?.httpStatusCode ?? (match ? Number(match[1]) : undefined);
  if (status !== undefined && status !== 400 && status !== 403 && status !== 404) return false;
  const wrappedBridgeError = /\bupstream_error\b|\bNative provider request failed \[phase=(?:adapter-event|stream-read); HTTP (?:400|403|404);/;
  if (previousCompactionModelRejection?.transport === 'bridge'
    && (wrappedBridgeError.test(message) || wrappedBridgeError.test(details))) return true;
  if (isAuthRelatedErrorMessage(message) || isAuthRelatedErrorMessage(details)) return false;
  return hasModelRejection(message, status) || hasModelRejection(details, status);
}

export function codexErrorHttpStatus(info: CodexErrorInput['codexErrorInfo']): unknown {
  const tag = codexErrorInfoTag(info);
  const httpInfo = info && typeof info === 'object' &&
    (tag === 'httpConnectionFailed' || tag === 'responseStreamConnectionFailed' ||
      tag === 'responseStreamDisconnected' || tag === 'responseTooManyFailedAttempts')
    ? Object.values(info)[0] as { httpStatusCode?: unknown } | undefined : undefined;
  return httpInfo?.httpStatusCode;
}

function codexModelUnavailableHttpStatus(
  error: CodexErrorInput | null | undefined,
): number | undefined {
  const structured = codexErrorHttpStatus(error?.codexErrorInfo);
  if (typeof structured === 'number') return structured;
  const textStatus = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/i;
  const message = typeof error?.message === 'string' ? error.message.slice(0, 8192) : '';
  const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails.slice(0, 8192) : '';
  const match = textStatus.exec(message) ?? textStatus.exec(details);
  return match ? Number(match[1]) : undefined;
}

function hasExplicitModelAccessDenial(text: string): boolean {
  if (/\buser not allowed to access model\b/i.test(text) || isUpstreamAccountModelDenial(text)) return true;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return false;
  try {
    const body = JSON.parse(text.slice(start, end + 1)) as {
      code?: unknown; type?: unknown; error?: { code?: unknown; type?: unknown };
    } | null;
    const error = body?.error ?? body;
    return error?.code === 'user_model_access_denied' || error?.type === 'user_model_access_denied';
  } catch {
    return false;
  }
}

function isExplicitCodexModelAccessDenied(error: CodexErrorInput | null | undefined): boolean {
  const message = typeof error?.message === 'string' ? error.message.slice(0, 8192) : '';
  const details = typeof error?.additionalDetails === 'string' ? error.additionalDetails.slice(0, 8192) : '';
  return hasExplicitModelAccessDenial(message) || hasExplicitModelAccessDenial(details);
}

const GENERIC_BAD_REQUEST = /^(?:(?:unexpected status|HTTP)\s+)?400(?: Bad Request)?[.:]?$/i;
const CONFLICTING_HTTP_STATUS = /\b(?:(?:HTTP(?:\/\d(?:\.\d)?)?(?:[-_ ]?status)?|status)(?:[-_ ]?code)?|code)["']?\s*[:=]?\s*["']?(?!400\b)[45]\d\d\b/i;
const CONFLICTING_HTTP_ERROR = /\b(?:unauthorized|forbidden|payment required|not found|payload too large|bad gateway|service unavailable|gateway timeout|internal server error)\b/i;

function hasContextOverflowDetails(message: string, details: string): boolean {
  if (!details || details.length > 8192 || !GENERIC_BAD_REQUEST.test(message.trim())) return false;
  let body: { error?: Record<string, unknown> } | null;
  try {
    body = JSON.parse(details);
  } catch {
    return false;
  }
  const error = body?.error;
  if (!body || error?.code !== PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON || Object.keys(body).length !== 1) return false;
  if (Object.keys(error).some(key => !['code', 'type', 'message', 'param'].includes(key))) return false;
  if (error.type != null && error.type !== 'invalid_request_error' && error.type !== PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON) return false;
  if (error.param != null && typeof error.param !== 'string') return false;
  const detail = error.message ?? '';
  if (typeof detail !== 'string' || CONFLICTING_HTTP_STATUS.test(detail) || CONFLICTING_HTTP_ERROR.test(detail)) return false;
  const signals = extractNonSecretErrorSignals(detail);
  const textWithoutCounts = detail.replace(/\b\d+\b/g, '#');
  return !signals.usageLimit && (signals.errorStatus == null || signals.errorStatus === 400)
    && !isAuthRelatedErrorMessage(textWithoutCounts) && !parseOverloadError(textWithoutCounts);
}

export function classifyCodexError(
  error: CodexErrorInput | null | undefined,
  previousCompactionModelRejection?: CodexDownshiftModelRejection,
  observedUpstreamServerError = false,
  observedRequestBudgetExceeded = false,
  terminal = false,
  compacting = false,
  observedLocalRequestBodyLimit?: LocalRequestBodyLimit,
): ClassifiedCodexError {
  if (observedRequestBudgetExceeded) {
    const message = 'This request exceeds the available budget.';
    const reason = REQUEST_BUDGET_EXCEEDED_REASON;
    return { message, reason, usageLimit: false, isCapacityError: false, data: { message, reason, errorStatus: 429, willRetry: false } };
  }
  const errorInfoTag = codexErrorInfoTag(error?.codexErrorInfo);
  if (observedUpstreamServerError && (!errorInfoTag || errorInfoTag === 'other')
    && !error?.additionalDetails && error?.message === 'stream disconnected before completion: The response stream failed before completion.') {
    const message = 'The upstream model service returned a server error.';
    const reason = UPSTREAM_SERVER_ERROR_REASON;
    return { message, reason, usageLimit: false, isCapacityError: false, data: { message, reason } };
  }
  const accountDenial = codexAccountAccessDenial(error);
  if (accountDenial) {
    const message = JSON.stringify({ error: { code: 'ACCOUNT_SHARING_ACCESS_DENIED', message: accountDenial.message } });
    return {
      message, usageLimit: false, isCapacityError: false,
      reason: CODEX_ACCOUNT_ACCESS_DENIED_REASON,
      data: { message, reason: CODEX_ACCOUNT_ACCESS_DENIED_REASON, willRetry: false },
    };
  }
  if (isCodexModelUnavailableError(error, previousCompactionModelRejection)) {
    const reason = previousCompactionModelRejection ? CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON : CODEX_MODEL_UNAVAILABLE_REASON;
    const errorStatus = previousCompactionModelRejection
      ? undefined : codexModelUnavailableHttpStatus(error);
    const unsupportedChatgptModel = previousCompactionModelRejection ? null : extractChatgptUnsupportedModel(error);
    const message = previousCompactionModelRejection
      ? '[CONTEXT_COMPACTION_MODEL_UNAVAILABLE] Context compaction failed during the switch because this connection cannot use the previous model.'
      : isExplicitCodexModelAccessDenied(error)
        ? CODEX_MODEL_ACCESS_DENIED_MESSAGE
        : isThirdPartyRoutePrefixedModel(unsupportedChatgptModel)
          ? CODEX_CHATGPT_ROUTE_MODEL_UNAVAILABLE_MESSAGE
        : CODEX_MODEL_UNAVAILABLE_MESSAGE;
    return {
      message,
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(errorInfoTag !== undefined ? { errorInfoTag } : {}),
      usageLimit: false,
      isCapacityError: false,
      reason,
      data: {
        message,
        reason,
        ...(errorStatus !== undefined ? { errorStatus } : {}),
        ...(errorInfoTag !== undefined ? { codexErrorInfo: errorInfoTag } : {}),
      },
    };
  }
  if (terminal === true && error?.codexErrorInfo === 'other'
    && (error.additionalDetails == null || error.additionalDetails === '')
    && error.message === 'stream disconnected before completion: Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.') {
    const reason = 'codex-unrecoverable-tool-call';
    const message = error.message;
    return { message, errorInfoTag: 'other', usageLimit: false, isCapacityError: false, reason,
      data: { message, codexErrorInfo: 'other', reason } };
  }
  const rawMessage = error?.message ?? 'codex error';
  const hasMissingBearer = /\bMissing bearer\b/i.test(rawMessage);
  const hasAuthErrorMarker =
    /\bauthentication_(?:error|failed)\b|\binvalid[\s_-]*api[\s_-]*key\b|\bapi key not valid\b/i.test(
      rawMessage,
    );
  const gatewayStatus = codexErrorHttpStatus(error?.codexErrorInfo);
  const upstreamStatus = gatewayStatus === 402 || gatewayStatus === 502 || gatewayStatus === 503 || gatewayStatus === 504
    ? gatewayStatus : undefined;
  const safeMessage = redactSensitiveText(rawMessage);
  const message = upstreamStatus !== undefined && !new RegExp(`\\b${upstreamStatus}\\b`).test(safeMessage)
    ? `${safeMessage} (HTTP ${upstreamStatus})` : safeMessage;
  const signals = extractNonSecretErrorSignals(rawMessage);
  const nativeProviderStatus = (gatewayStatus == null || gatewayStatus === 400)
    && NATIVE_PROVIDER_BAD_REQUEST.test(rawMessage) ? 400 : undefined;
  const errorStatus =
    signals.errorStatus ?? upstreamStatus ?? (hasMissingBearer || hasAuthErrorMarker ? 401 : nativeProviderStatus);
  const additionalDetails =
    typeof error?.additionalDetails === 'string' ? error.additionalDetails : '';
  const compactClassifyText = additionalDetails ? `${message}\n${additionalDetails}` : message;
  const isSafetyRefusal =
    errorInfoTag === 'cyberPolicy' ||
    errorInfoTag === 'misalignmentPolicyViolation' ||
    isProviderSafetyRefusalError(message) ||
    isProviderSafetyRefusalError(additionalDetails);
  const refusalCategory = isSafetyRefusal
    ? (errorInfoTag === 'cyberPolicy'
        ? 'cyber'
        : errorInfoTag === 'misalignmentPolicyViolation'
          ? 'misalignment_policy_violation'
          : (extractProviderSafetyRefusalCategory(message) ?? extractProviderSafetyRefusalCategory(additionalDetails)))
    : undefined;
  const overload = isSafetyRefusal
    ? null
    : parseOverloadError(message, signals.errorStatus, errorInfoTag);
  const isCapacityError = overload?.kind === 'capacity';
  const usageLimit = !isSafetyRefusal && signals.usageLimit && overload === null;
  const reason = isSafetyRefusal
    ? PROVIDER_SAFETY_REFUSAL_REASON
    : isCapacityError
      ? UPSTREAM_OVERLOAD_REASON
      : isRemoteCompactEncryptedContentError(compactClassifyText)
        ? REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON
        : errorInfoTag === 'contextWindowExceeded' || isContextOverflowErrorMessage(message)
          || (terminal && error?.codexErrorInfo === 'badRequest' && hasContextOverflowDetails(rawMessage, additionalDetails))
          ? CONTEXT_OVERFLOW_REASON
          : rawMessage.trim() === 'Incomplete response returned, reason: max_output_tokens'
            ? 'output-limit'
          : rawMessage === 'stream disconnected before completion' && errorInfoTag === 'responseTooManyFailedAttempts' && gatewayStatus === 529
            && errorStatus === undefined && !usageLimit && !hasMissingBearer && !hasAuthErrorMarker
            ? 'UPSTREAM_OVERLOADED'
          : isStreamInterruptedErrorMessage(message)
            && errorStatus === undefined && !usageLimit && !hasMissingBearer && !hasAuthErrorMarker
            ? UPSTREAM_STREAM_INTERRUPTED_REASON
            : undefined;
  const canClassifyProxyLimit = terminal && !reason && !usageLimit && (gatewayStatus == null || gatewayStatus === 413)
    && (!errorInfoTag || errorInfoTag === 'other' || errorInfoTag === 'httpConnectionFailed');
  const proxyLimit = canClassifyProxyLimit ? codexCompactProxyLimit(compactClassifyText, compacting) : undefined;
  if (canClassifyProxyLimit && !compacting && !proxyLimit && (errorStatus == null || errorStatus === 413) && observedLocalRequestBodyLimit) {
    const { observedBytes, limitBytes, measurement } = observedLocalRequestBodyLimit;
    const observed = measurement === 'lower-bound' ? `≥${observedBytes}` : String(observedBytes);
    const message = `request body too large: ${observed} bytes exceeds proxy limit of ${limitBytes} bytes`;
    const reason = CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON;
    return { message, errorStatus: 413, reason, usageLimit: false, isCapacityError: false,
      data: { message, reason, errorStatus: 413, willRetry: false } };
  }
  const terminalMessage = proxyLimit
    ? `Error running remote compact task: unexpected status 413 Payload Too Large: request body too large: ${proxyLimit.observed} bytes exceeds proxy limit of ${proxyLimit.limit} bytes`
    : message;
  return {
    message: terminalMessage,
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(errorInfoTag !== undefined ? { errorInfoTag } : {}),
    usageLimit,
    isCapacityError,
    ...(reason ? { reason } : {}),
    data: {
      message: terminalMessage,
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(usageLimit ? { usageLimit: true } : {}),
      ...(errorInfoTag !== undefined ? { codexErrorInfo: errorInfoTag } : {}),
      ...(reason ? { reason } : {}),
      ...(refusalCategory ? { refusalCategory } : {}),
    },
  };
}

export function translateErrorNotification(
  params: ErrorNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const classified = classifyCodexError(params.error, ctx.previousCompactionModelRejection, !params.willRetry && ctx.observedUpstreamServerError,
    !params.willRetry && ctx.observedRequestBudgetExceeded, params.willRetry === false, ctx.compacting, ctx.observedLocalRequestBodyLimit);
  const safeMessage = classified.message;
  const errorStatus = classified.errorStatus;
  const isCapacityError = classified.isCapacityError;
  const safeErrorData = classified.data;
  const segment = ctx.rt.samplingSegments.get(JSON.stringify([params.threadId, params.turnId]));
  const streamFailed = isSamplingStreamFailure(params.error) || (!params.willRetry && (segment?.attempt ?? 1) > 1);
  const assistantAttemptFailure = streamFailed
    ? failSamplingSegment(ctx.rt, params.threadId, params.turnId) : undefined;
  if (assistantAttemptFailure) {
    Object.assign(safeErrorData, { assistantAttemptFailure });
    ctx.onSamplingAttemptFailed?.();
  }
  const isAuthMissing = isAuthMissingErrorMessage(safeMessage, errorStatus);
  if (params.willRetry && !isAuthMissing) {
    ctx.log.warn('codex error (will retry)', {
      message: safeMessage,
      threadId: params.threadId,
      turnId: params.turnId,
      ...(classified.errorInfoTag ? { codexErrorInfo: classified.errorInfoTag } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(classified.reason ? { reason: classified.reason } : {}),
    });
    if (isCapacityError) {
      ctx.onCapacityRetry?.({
        ...(errorStatus !== undefined ? { errorStatus } : {}),
        ...(params.turnId ? { turnId: params.turnId } : {}),
      });
    }
    if (assistantAttemptFailure || parseReconnectAttemptMessage(safeMessage)) {
      queue.push({
        type: 'error',
        data: { ...safeErrorData, isTerminal: false, willRetry: true },
        source: 'codex',
      });
      return;
    }
    const key = `${params.threadId ?? ''}|${params.turnId ?? ''}|${isCapacityError ? 'capacity' : 'retry'}`;
    const first = ctx.rt.networkRetryNotice?.key !== key;
    if (first || ctx.rt.networkRetryNotice?.capacityNoticePending) {
      const earlyCapacity = first && isCapacityError;
      ctx.rt.networkRetryNotice = { key, capacityNoticePending: earlyCapacity };
      queue.push({
        type: 'error',
        data: { ...safeErrorData, isTerminal: false, willRetry: true, ...(earlyCapacity ? { retryProgressOnly: true } : {}) },
        source: 'codex',
      });
    }
    return;
  }
  if (params.willRetry && isAuthMissing) {
    const key = `${params.threadId ?? ''}|${params.turnId ?? ''}`;
    if (ctx.rt.lastAuthErrorKey === key) {
      ctx.log.debug('codex auth retry-loop dropped (already surfaced this turn)', { message: safeMessage, threadId: params.threadId, turnId: params.turnId });
      return;
    }
    ctx.rt.lastAuthErrorKey = key;
  }
  const overloadReason = isCapacityError ? { reason: UPSTREAM_OVERLOAD_REASON } : {};
  if (!params.willRetry && isCapacityError) {
    const progress = ctx.tryTakeOverOverload?.();
    if (progress) {
      queue.push({
        type: 'error',
        data: {
          ...safeErrorData,
          ...overloadReason,
          message: formatOverloadRetryMessage(safeMessage, progress.attempt, progress.maxAttempts),
          isTerminal: false,
          willRetry: true,
        },
        source: 'codex',
      });
      return;
    }
  }
  if (!params.willRetry && !isCapacityError && !ctx.observedRequestBudgetExceeded) {
    const progress = ctx.tryTakeOverTerminalRateLimit?.();
    if (progress) {
      queue.push({
        type: 'error',
        data: {
          ...safeErrorData,
          reason: TERMINAL_RATE_LIMIT_RETRY_REASON,
          message: formatTerminalRateLimitRetryMessage(
            safeMessage,
            progress.attempt,
            progress.maxAttempts,
          ),
          isTerminal: false,
          willRetry: true,
        },
        source: 'codex',
      });
      return;
    }
  }
  ctx.log.warn('codex turn error', { message: safeMessage, willRetry: params.willRetry, isAuthMissing, threadId: params.threadId, turnId: params.turnId });
  queue.push({
    type: 'error',
    data: {
      ...safeErrorData,
      ...overloadReason,
      isTerminal: !params.willRetry,
      willRetry: params.willRetry,
    },
    source: 'codex',
  });
  if (!params.willRetry) {
    ctx.rt.samplingSegments.delete(JSON.stringify([params.threadId, params.turnId]));
  }
}

export function translatePlanUpdatedNotification(
  params: TurnPlanUpdatedNotification['params'],
  queue: AsyncQueue<AgentEvent>,
): void {
  queue.push({
    type: 'tool_use',
    data: {
      toolUseId: `plan:${params.turnId}`,
      toolName: 'update_plan',
      runtimeActivity: 'snapshot',
      input: {
        ...(params.explanation ? { explanation: params.explanation } : {}),
        plan: params.plan,
      },
    },
    source: 'codex',
  });
}

interface RolloutUpdatePlanFunctionCall {
  type: 'function_call';
  name: 'update_plan';
  call_id?: string;
  arguments?: string;
  internal_chat_message_metadata_passthrough?: {
    turn_id?: string;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseRolloutUpdatePlanFunctionCall(entry: unknown): RolloutUpdatePlanFunctionCall | null {
  const record = asRecord(entry);
  if (!record) return null;
  const payload = asRecord(record.payload);
  const item = payload?.type === 'function_call' ? payload : record;
  if (item.type !== 'function_call' || item.name !== 'update_plan') return null;
  return item as unknown as RolloutUpdatePlanFunctionCall;
}

export function translateRolloutUpdatePlanFunctionCall(
  entry: unknown,
  queue: AsyncQueue<AgentEvent>,
  fallbackTurnId?: string,
  opts?: { requireTurnId?: boolean },
): { callId: string | null; turnId: string | null } | null {
  const parsed = extractRolloutUpdatePlanFunctionCallEvent(entry, fallbackTurnId, opts);
  if (!parsed) return null;
  queue.push(parsed.event);
  return { callId: parsed.callId, turnId: parsed.turnId };
}

export function extractRolloutUpdatePlanFunctionCallEvent(
  entry: unknown,
  fallbackTurnId?: string,
  opts?: { requireTurnId?: boolean },
): { event: AgentEvent; callId: string | null; turnId: string | null } | null {
  const item = parseRolloutUpdatePlanFunctionCall(entry);
  if (!item) return null;
  const turnId = item.internal_chat_message_metadata_passthrough?.turn_id ?? fallbackTurnId ?? null;
  if (opts?.requireTurnId && !turnId) return null;
  let input: Record<string, unknown>;
  try {
    const parsed = item.arguments ? JSON.parse(item.arguments) as unknown : {};
    input = asRecord(parsed) ?? { text: String(item.arguments ?? '') };
  } catch {
    input = { text: String(item.arguments ?? '') };
  }
  return {
    event: {
      type: 'tool_use',
      data: {
        toolUseId: turnId ? `plan:${turnId}` : `plan-call:${item.call_id ?? 'unknown'}`,
        toolName: 'update_plan',
        runtimeActivity: 'snapshot',
        input,
      },
      source: 'codex',
    },
    callId: item.call_id ?? null,
    turnId,
  };
}

interface AgentMessageItem {
  type: 'agentMessage';
  id: string;
  text: string;
  phase?: 'commentary' | 'final_answer';
}

interface ReasoningItem {
  type: 'reasoning';
  id: string;
  summary?: string[];
  content?: string[];
}

type CommandExecutionStatus = 'inProgress' | 'completed' | 'failed' | 'declined';

interface CommandExecutionItem {
  type: 'commandExecution';
  id: string;
  command: string;
  cwd?: string;
  status: CommandExecutionStatus;
  commandActions?: unknown[];
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
}

function commandExecutionInput(item: CommandExecutionItem): CommandExecutionDisplayInput {
  const input = commandExecutionDisplayInput(item.command, item.cwd);
  if (Array.isArray(item.commandActions) && item.commandActions.length > 0) {
    input.commandActions = item.commandActions;
  }
  return input;
}

type McpToolCallStatus = 'inProgress' | 'completed' | 'failed';

interface McpToolCallResult {
  content?: unknown[];
  structuredContent?: unknown;
  _meta?: unknown;
}

interface McpToolCallItem {
  type: 'mcpToolCall';
  id: string;
  server: string;
  tool: string;
  status: McpToolCallStatus;
  arguments?: unknown;
  result?: McpToolCallResult | null;
  error?: { message?: string; [k: string]: unknown } | null;
}

type WebSearchAction =
  | { type: 'search'; query?: string | null; queries?: string[] | null }
  | { type: 'open_page' | 'openPage'; url?: string | null }
  | { type: 'find_in_page' | 'findInPage'; url?: string | null; pattern?: string | null }
  | { type: string; [k: string]: unknown };

interface WebSearchItem {
  type: 'webSearch';
  id: string;
  query: string;
  action?: WebSearchAction | null;
}

interface WebSearchInput {
  query: string;
  action?: WebSearchAction;
}

type PatchApplyStatus = 'inProgress' | 'completed' | 'failed' | 'declined';
type PatchChangeKind = { type: 'add' } | { type: 'delete' } | { type: 'update'; [k: string]: unknown } | { type: string; [k: string]: unknown };

interface FileUpdateChange {
  path: string;
  kind: PatchChangeKind;
  diff: string;
}

interface FileChangeItem {
  type: 'fileChange';
  id: string;
  changes: FileUpdateChange[];
  status: PatchApplyStatus;
}

interface PlanItem {
  type: 'plan';
  id: string;
  text: string;
}

type DynamicToolCallStatus = 'inProgress' | 'completed' | 'failed';
type DynamicToolCallContentItem =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string }
  | { type: string; [k: string]: unknown };

interface DynamicToolCallItem {
  type: 'dynamicToolCall';
  id: string;
  namespace?: string | null;
  tool: string;
  arguments?: unknown;
  status: DynamicToolCallStatus;
  contentItems?: DynamicToolCallContentItem[] | null;
  success?: boolean | null;
  durationMs?: number | null;
}

type CollabAgentTool = 'spawnAgent' | 'sendInput' | 'resumeAgent' | 'wait' | 'closeAgent';
type CollabAgentToolCallStatus = 'inProgress' | 'completed' | 'failed';

interface CollabAgentToolCallItem {
  type: 'collabAgentToolCall';
  id: string;
  tool: CollabAgentTool;
  status: CollabAgentToolCallStatus;
  senderThreadId: string;
  receiverThreadIds: string[];
  prompt?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  agentsStates: Record<string, unknown>;
}

interface ImageViewItem {
  type: 'imageView';
  id: string;
  path: string;
}

interface SleepItem {
  type: 'sleep';
  id: string;
  durationMs?: number | null;
  duration_ms?: number | null;
}

interface ImageGenerationItem {
  type: 'imageGeneration';
  id: string;
  status: string;
  revisedPrompt?: string | null;
  result: string;
  savedPath?: string | null;
}

interface ContextCompactionItem {
  type: 'contextCompaction';
  id: string;
}

const CODEX_FILE_CITATION_OPEN = ':codex-file-citation{';

function inlineCodePath(path: string): string {
  const longestRun = path.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  const fence = '`'.repeat(longestRun + 1);
  const symmetricSpace = path.startsWith(' ') && path.endsWith(' ') && path.trim().length > 0;
  const pad = path.startsWith('`') || path.endsWith('`') || symmetricSpace ? ' ' : '';
  return `${fence}${pad}${path}${pad}${fence}`;
}

export function normalizeCodexFileCitations(text: string): string {
  if (!text.includes(CODEX_FILE_CITATION_OPEN)) return text;
  const dead = new Uint8Array(text.length);
  const scanClose = (start: number): number => {
    let inQuote = false;
    for (let i = start; i < text.length; i += 1) {
      const mask = inQuote ? 2 : 1;
      if (dead[i]! & mask) return -1;
      const ch = text[i]!;
      if (inQuote && ch === '\\') {
        if (i + 1 >= text.length || text[i + 1] === '\n' || text[i + 1] === '\r') return -1;
        i += 1;
      } else if (ch === '"') {
        inQuote = !inQuote;
      } else if (!inQuote && ch === '}') {
        return i;
      } else if (!inQuote && ch === '{') {
        return -1;
      }
    }
    return -1;
  };
  const markDead = (start: number): void => {
    let inQuote = false;
    for (let i = start; i < text.length; i += 1) {
      const mask = inQuote ? 2 : 1;
      if (dead[i]! & mask) return;
      dead[i] = dead[i]! | mask;
      const ch = text[i]!;
      if (inQuote && ch === '\\') {
        if (i + 1 >= text.length || text[i + 1] === '\n' || text[i + 1] === '\r') return;
        i += 1;
      } else if (ch === '"') {
        inQuote = !inQuote;
      } else if (!inQuote && (ch === '}' || ch === '{')) {
        return;
      }
    }
  };
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf(CODEX_FILE_CITATION_OPEN, from);
    if (open === -1) return out + text.slice(from);
    const attrsStart = open + CODEX_FILE_CITATION_OPEN.length;
    const close = scanClose(attrsStart);
    if (close === -1) {
      markDead(attrsStart);
      out += text.slice(from, attrsStart);
      from = attrsStart;
    } else {
      const path = extractCitationPath(text.slice(attrsStart, close));
      out += text.slice(from, open) + (path ? inlineCodePath(path) : '');
      from = close + 1;
    }
  }
}

function extractCitationPath(attrs: string): string | undefined {
  const raw = /(?:^|\s)path="((?:[^"\\]|\\.)*)"/.exec(attrs)?.[1];
  if (raw === undefined) return undefined;
  const nativeUnc = raw.startsWith('\\\\') && raw[2] !== '\\';
  const head = nativeUnc ? '\\\\' : '';
  const tail = (nativeUnc ? raw.slice(2) : raw).replace(/\\([\\"])/g, '$1');
  return head + tail;
}

const CITATION_UNFINISHED = -1;
const CITATION_POISONED = -2;

function findCitationClose(text: string, attrsStart: number): number {
  let inQuote = false;
  for (let i = attrsStart; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote && ch === '\\') {
      i += 1;
    } else if (ch === '"') {
      inQuote = !inQuote;
    } else if (!inQuote && ch === '}') {
      return i;
    } else if (!inQuote && ch === '{') {
      return CITATION_POISONED;
    }
  }
  return CITATION_UNFINISHED;
}

function findUnfinishedCitationOpen(text: string): number {
  let from = 0;
  for (;;) {
    const open = text.indexOf(CODEX_FILE_CITATION_OPEN, from);
    if (open === -1) return -1;
    const close = findCitationClose(text, open + CODEX_FILE_CITATION_OPEN.length);
    if (close === CITATION_UNFINISHED) return open;
    from = close === CITATION_POISONED ? open + CODEX_FILE_CITATION_OPEN.length : close + 1;
  }
}

export function finalizeCodexCitationText(text: string): string {
  const fileOpenAt = findUnfinishedCitationOpen(text);
  const fileStableEnd = fileOpenAt === -1 ? text.length : fileOpenAt;
  const stableEnd = Math.min(fileStableEnd, stableInternalWebCitationBoundary(text));
  return stripInternalWebCitations(normalizeCodexFileCitations(text.slice(0, stableEnd)));
}

export function stableCitationBoundary(text: string): number {
  const stopTokenEnd = stableStandaloneModelStopTokenBoundary(text);
  const open = findUnfinishedCitationOpen(text);
  if (open !== -1) {
    return Math.min(open, stableInternalWebCitationBoundary(text), stopTokenEnd);
  }
  const maxProbe = Math.min(text.length, CODEX_FILE_CITATION_OPEN.length - 1);
  for (let k = maxProbe; k > 0; k -= 1) {
    if (text.endsWith(CODEX_FILE_CITATION_OPEN.slice(0, k))) {
      return Math.min(text.length - k, stableInternalWebCitationBoundary(text), stopTokenEnd);
    }
  }
  return Math.min(stableInternalWebCitationBoundary(text), stopTokenEnd);
}

function hasOverlappingCitationSyntax(text: string): boolean {
  if (!text.includes('\uE200')) return false;
  let from = 0;
  for (;;) {
    const open = text.indexOf(CODEX_FILE_CITATION_OPEN, from);
    if (open === -1) return false;
    const close = findCitationClose(text, open + CODEX_FILE_CITATION_OPEN.length);
    const end = close < 0 ? text.length : close + 1;
    const web = text.indexOf('\uE200', from);
    if (web !== -1 && web < end) {
      const webClose = text.indexOf('\uE201', web);
      if (web >= open || webClose === -1 || webClose >= open) return true;
      from = webClose + 1;
    } else {
      from = end;
    }
  }
}

function emitAgentMessageProgress(
  itemId: string,
  rawText: string,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
  appendedText?: string,
): void {
  const previousRawText = ctx.rt.itemRawText.get(itemId) ?? '';
  if (appendedText === undefined && !rawText.startsWith(previousRawText)) return;

  const prevLen = ctx.rt.itemTextLen.get(itemId) ?? 0;
  const progress = ctx.rt.itemTextProgress.get(itemId)
    ?? { rawOffset: 0, pending: '', fullScan: false };
  const newlyReceived = appendedText ?? rawText.slice(previousRawText.length);
  if (!ctx.background && ctx.rt.generationPendingToolIds.size === 0) {
    ctx.rt.tokenSpeed.recordDelta(newlyReceived);
  }
  progress.pending += newlyReceived;

  if (!progress.fullScan && hasOverlappingCitationSyntax(progress.pending)) {
    progress.fullScan = true;
  }
  const prefix = progress.rawOffset > 0 ? 'x' : '';
  let end = 0;
  let normalized = '';
  if (!progress.fullScan) {
    const pending = prefix + progress.pending;
    end = stableCitationBoundary(pending);
    normalized = normalizeCodexFileCitations(pending.slice(0, end));
    if (stableInternalWebCitationBoundary(normalized) < normalized.length) progress.fullScan = true;
  }
  let delta: string;
  let emittedLength: number;
  if (progress.fullScan) {
    const emitted = stripInternalWebCitations(
      normalizeCodexFileCitations(rawText.slice(0, stableCitationBoundary(rawText))),
    );
    delta = emitted.slice(prevLen);
    emittedLength = emitted.length;
    progress.pending = '';
  } else {
    const emitted = stripInternalWebCitations(normalized).slice(prefix.length);
    delta = prefix ? emitted : emitted.slice(prevLen);
    emittedLength = prefix ? prevLen + emitted.length : emitted.length;
    if (prefix || (emitted.length > 0 && stableStandaloneModelStopTokenBoundary(emitted) > 0)) {
      const consumed = end - prefix.length;
      progress.rawOffset += consumed;
      progress.pending = progress.pending.slice(consumed);
    }
  }
  ctx.rt.itemTextProgress.set(itemId, progress);
  ctx.rt.itemRawText.set(itemId, rawText);
  ctx.rt.itemTextLen.set(itemId, emittedLength);
  if (delta.length === 0) return;
  queue.push({
    type: 'text',
    data: { text: delta, isFinal: false, agentMessageId: itemId,
      ...(ctx.rt.itemMessagePhase.has(itemId) ? { phase: ctx.rt.itemMessagePhase.get(itemId) } : {}),
    },
    source: 'codex',
  });
}

function reconcileAgentMessageProgress(
  itemId: string,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const deltaText = ctx.rt.itemDeltaText.get(itemId);
  const snapshotText = ctx.rt.itemSnapshotText.get(itemId);
  const currentText = ctx.rt.itemRawText.get(itemId) ?? '';

  let candidate: string | undefined;
  if (deltaText === undefined) {
    candidate = snapshotText;
  } else if (snapshotText === undefined) {
    candidate = deltaText;
  } else if (deltaText.startsWith(snapshotText)) {
    candidate = deltaText;
  } else if (snapshotText.startsWith(deltaText)) {
    candidate = snapshotText;
  } else if (deltaText.startsWith(currentText)) {
    candidate = deltaText;
  } else if (snapshotText.startsWith(currentText)) {
    candidate = snapshotText;
  }

  if (candidate !== undefined) emitAgentMessageProgress(itemId, candidate, queue, ctx);
}

export function translateAgentMessageDelta(
  params: AgentMessageDeltaNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (!params.delta) return;
  samplingSegment(ctx.rt, params.threadId, params.turnId).itemIds.add(params.itemId);
  const currentText = ctx.rt.itemRawText.get(params.itemId) ?? '';
  const previousDeltaText = ctx.rt.itemDeltaText.get(params.itemId) ?? '';
  const snapshotLength = ctx.rt.itemSnapshotText.get(params.itemId)?.length ?? 0;
  if (currentText === previousDeltaText && snapshotLength <= currentText.length) {
    const rawText = previousDeltaText + params.delta;
    ctx.rt.itemDeltaText.set(params.itemId, rawText);
    emitAgentMessageProgress(params.itemId, rawText, queue, ctx, params.delta);
    return;
  }
  let rawText: string;
  if (currentText.length > previousDeltaText.length && currentText.startsWith(previousDeltaText)) {
    const snapshotGap = currentText.slice(previousDeltaText.length);
    if (snapshotGap.startsWith(params.delta)) {
      rawText = previousDeltaText + params.delta;
    } else if (params.delta.startsWith(snapshotGap)) {
      rawText = currentText + params.delta.slice(snapshotGap.length);
    } else {
      rawText = currentText + params.delta;
    }
  } else {
    rawText = previousDeltaText + params.delta;
  }
  ctx.rt.itemDeltaText.set(params.itemId, rawText);
  reconcileAgentMessageProgress(params.itemId, queue, ctx);
}

function handleAgentMessage(
  phase: ItemPhase,
  item: AgentMessageItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const rawText = item.text ?? '';
  if (item.phase) ctx.rt.itemMessagePhase.set(item.id, item.phase);

  if (phase === 'completed') {
    ctx.rt.itemTextLen.delete(item.id);
    ctx.rt.itemRawText.delete(item.id);
    ctx.rt.itemTextProgress.delete(item.id);
    ctx.rt.itemDeltaText.delete(item.id);
    ctx.rt.itemSnapshotText.delete(item.id);
    ctx.rt.itemMessagePhase.delete(item.id);
    queue.push({
      type: 'text',
      data: {
        text: finalizeCodexCitationText(rawText),
        isFinal: true,
        isFullText: true,
        agentMessageId: item.id,
        ...(item.phase ? { phase: item.phase } : {}),
      },
      source: 'codex',
    });
    return;
  }

  ctx.rt.itemSnapshotText.set(item.id, rawText);
  reconcileAgentMessageProgress(item.id, queue, ctx);
}

function joinReasoningText(item: ReasoningItem): string {
  if (item.summary && item.summary.length > 0) return item.summary.join('\n\n');
  if (item.content && item.content.length > 0) return item.content.join('\n\n');
  return '';
}

function recordReasoningProgress(
  ctx: CodexTranslateContext, itemId: string, source: 'summary' | 'content',
  index: number, text: string, cumulative: boolean,
): void {
  if (!text || ctx.background) return;
  let item = ctx.rt.reasoningSpeedParts.get(itemId);
  if (!item) {
    item = { source, parts: new Map() };
    ctx.rt.reasoningSpeedParts.set(itemId, item);
  }
  if (item.source !== source) return;
  let part = item.parts.get(index);
  if (!part) {
    part = { deltaLength: 0, measuredLength: 0 };
    item.parts.set(index, part);
  }
  const start = cumulative ? 0 : part.deltaLength;
  const end = start + text.length;
  if (!cumulative) part.deltaLength = end;
  if (end <= part.measuredLength) return;
  const previousLength = part.measuredLength;
  part.measuredLength = end;
  if (ctx.rt.generationPendingToolIds.size > 0) return;
  const delta = text.slice(Math.max(0, previousLength - start));
  if (source === 'summary') ctx.rt.tokenSpeed.recordDelta(delta, Date.now(), 'thinking');
  else ctx.rt.tokenSpeed.recordTokens(estimateWordTokens(delta), Date.now(), 'thinking');
}

function handleReasoning(
  phase: ItemPhase,
  item: ReasoningItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (phase === 'completed') {
    ctx.rt.reasoningSpeedParts.delete(item.id);
  } else {
    const source = item.summary?.some(Boolean) ? 'summary' : 'content';
    item[source]?.forEach((part, index) => recordReasoningProgress(ctx, item.id, source, index, part, true));
  }
  const text = joinReasoningText(item);

  if (phase === 'started') {
    if (text.length === 0) return;
    ensureReasoningStarted(item.id, queue, ctx);
    ctx.rt.reasoningTextLen.set(item.id, text.length);
    queue.push({
      type: 'thinking',
      data: { stage: 'delta', blockId: item.id, text },
      source: 'codex',
    });
    return;
  }

  if (phase === 'updated') {
    const prevLen = ctx.rt.reasoningTextLen.get(item.id) ?? 0;
    const delta = text.slice(prevLen);
    if (delta.length === 0) return;
    ensureReasoningStarted(item.id, queue, ctx);
    ctx.rt.reasoningTextLen.set(item.id, text.length);
    queue.push({
      type: 'thinking',
      data: { stage: 'delta', blockId: item.id, text: delta },
      source: 'codex',
    });
    return;
  }

  const alreadyStarted = ctx.rt.reasoningStartedAt.has(item.id);
  if (text.length === 0 && !alreadyStarted) return;
  if (!alreadyStarted) ensureReasoningStarted(item.id, queue, ctx);
  const startedAt = ctx.rt.reasoningStartedAt.get(item.id) ?? Date.now();
  const durationMs = Date.now() - startedAt;
  ctx.rt.reasoningStartedAt.delete(item.id);
  ctx.rt.reasoningTextLen.delete(item.id);
  queue.push({
    type: 'thinking',
    data: { stage: 'final', blockId: item.id, text, durationMs },
    source: 'codex',
  });
}

function ensureReasoningStarted(
  itemId: string,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (ctx.rt.reasoningStartedAt.has(itemId)) return;
  const startedAt = Date.now();
  ctx.rt.reasoningStartedAt.set(itemId, startedAt);
  ctx.rt.reasoningTextLen.set(itemId, 0);
  queue.push({
    type: 'thinking',
    data: { stage: 'start', blockId: itemId, startedAt },
    source: 'codex',
  });
}

export function translateReasoningSummaryTextDelta(
  params: ReasoningSummaryTextDeltaNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (!params.delta) return;
  recordReasoningProgress(ctx, params.itemId, 'summary', params.summaryIndex, params.delta, false);
  ensureReasoningStarted(params.itemId, queue, ctx);
  const prevLen = ctx.rt.reasoningTextLen.get(params.itemId) ?? 0;
  ctx.rt.reasoningTextLen.set(params.itemId, prevLen + params.delta.length);
  queue.push({
    type: 'thinking',
    data: { stage: 'delta', blockId: params.itemId, text: params.delta },
    source: 'codex',
  });
}

export function translateReasoningSummaryPartAdded(
  params: ReasoningSummaryPartAddedNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (params.summaryIndex === 0) return;
  if (!ctx.rt.reasoningStartedAt.has(params.itemId)) return;
  const prevLen = ctx.rt.reasoningTextLen.get(params.itemId) ?? 0;
  ctx.rt.reasoningTextLen.set(params.itemId, prevLen + 2);
  queue.push({
    type: 'thinking',
    data: { stage: 'delta', blockId: params.itemId, text: '\n\n' },
    source: 'codex',
  });
}

export function translateReasoningTextDelta(
  params: ReasoningTextDeltaNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (!params.delta) return;
  recordReasoningProgress(ctx, params.itemId, 'content', params.contentIndex, params.delta, false);
  ensureReasoningStarted(params.itemId, queue, ctx);
  const prevLen = ctx.rt.reasoningTextLen.get(params.itemId) ?? 0;
  ctx.rt.reasoningTextLen.set(params.itemId, prevLen + params.delta.length);
  queue.push({
    type: 'thinking',
    data: { stage: 'delta', blockId: params.itemId, text: params.delta },
    source: 'codex',
  });
}

function handleCommandExecution(
  phase: ItemPhase,
  item: CommandExecutionItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const input = commandExecutionInput(item);

  if (phase === 'started') {
    if (ctx.rt.emittedToolUse.has(item.id)) return;
    ctx.rt.emittedToolUse.add(item.id);
    queue.push({
      type: 'tool_use',
      data: {
        toolUseId: item.id,
        toolName: 'exec',
        input,
      },
      source: 'codex',
    });
    return;
  }

  if (phase === 'updated') {
    if (!ctx.rt.emittedToolUse.has(item.id)) {
      ctx.rt.emittedToolUse.add(item.id);
      queue.push({
        type: 'tool_use',
        data: {
          toolUseId: item.id,
          toolName: 'exec',
          input,
        },
        source: 'codex',
      });
    }
    return;
  }

  const execEmitted = ctx.rt.emittedToolUse.has(item.id);
  ctx.rt.emittedToolUse.delete(item.id);
  if (!execEmitted) {
    queue.push({
      type: 'tool_use',
      data: {
        toolUseId: item.id,
        toolName: 'exec',
        input,
      },
      source: 'codex',
    });
  }
  const isError = item.status === 'failed' || item.status === 'declined';
  queue.push({
    type: 'tool_result_full',
    data: {
      toolUseId: item.id,
      fullText: annotateSandboxInitFailure(
        [
          ...(isError && ctx.approvalDenialReason ? [ctx.approvalDenialReason] : []),
          stripTerminalControlSequences(item.aggregatedOutput ?? ''),
        ].filter(Boolean).join('\n\n') || (isError
          ? item.status === 'declined'
            ? 'Command execution was declined. No rejection reason was provided.'
            : 'Command execution failed without output.'
          : ''),
        isError,
        item.command,
      ),
      isError,
    },
    source: 'codex',
  });
  const exitLabel = item.exitCode != null ? `Exit ${item.exitCode}` : item.status;
  queue.push({
    type: 'tool_result',
    data: { summary: exitLabel, toolUseIds: [item.id] },
    source: 'codex',
  });
}

function handleMcpToolCall(
  phase: ItemPhase,
  item: McpToolCallItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const unwrapped = unwrapProgressiveCallTool(item.server, item.tool, item.arguments);
  const toolName = unwrapped ? `mcp:${unwrapped.server}:${unwrapped.name}` : `mcp:${item.server}:${item.tool}`;
  const input = unwrapped?.args ?? (item.arguments as Record<string, unknown>) ?? {};

  if (phase === 'started') {
    if (ctx.rt.emittedToolUse.has(item.id)) return;
    ctx.rt.emittedToolUse.add(item.id);
    queue.push({
      type: 'tool_use',
      data: {
        toolUseId: item.id,
        toolName,
        input,
      },
      source: 'codex',
    });
    return;
  }

  if (phase === 'updated') {
    if (!ctx.rt.emittedToolUse.has(item.id)) {
      ctx.rt.emittedToolUse.add(item.id);
      queue.push({
        type: 'tool_use',
        data: { toolUseId: item.id, toolName, input },
        source: 'codex',
      });
    }
    return;
  }

  ctx.rt.emittedToolUse.delete(item.id);
  const isError = item.status === 'failed' || !!item.error;
  let fullText = '';
  if (isError && ctx.approvalDenialReason) {
    fullText = ctx.approvalDenialReason;
  } else if (item.error?.message) {
    fullText = item.error.message;
  } else if (item.result) {
    fullText = mcpToolCallResultToFullText(item.result);
  }
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText, isError, ...nativeToolMediaFields(item.result?.content) },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: isError ? 'failed' : item.status, toolUseIds: [item.id] },
    source: 'codex',
  });
}

function mcpToolCallResultToFullText(result: McpToolCallResult): string {
  const textParts = mcpContentTextParts(result.content);
  if (textParts.length > 0) return textParts.join('\n');

  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent, null, 2);
    } catch {
      return String(result.structuredContent);
    }
  }

  if (result.content !== undefined) {
    try {
      return JSON.stringify(result.content, null, 2);
    } catch {
      return String(result.content);
    }
  }

  return '';
}

function mcpContentTextParts(content: unknown[] | undefined): string[] {
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    }
  }
  return parts;
}

function nonEmptyWebSearchText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function quoteWebSearchText(value: string): string {
  return `'${value.replace(/['\\]/g, (char) => `\\${char}`)}'`;
}

function webSearchActionDetail(action: WebSearchAction | null | undefined): string {
  if (!action) return '';
  switch (action.type) {
    case 'search': {
      const query = nonEmptyWebSearchText(action.query);
      if (query) return query;
      const queries = Array.isArray(action.queries)
        ? action.queries.map(nonEmptyWebSearchText).filter(Boolean)
        : [];
      if (queries.length === 0) return '';
      return queries.length > 1 ? `${queries[0]} ...` : queries[0];
    }
    case 'open_page':
    case 'openPage':
      return nonEmptyWebSearchText(action.url);
    case 'find_in_page':
    case 'findInPage': {
      const url = nonEmptyWebSearchText(action.url);
      const pattern = nonEmptyWebSearchText(action.pattern);
      if (pattern && url) return `${quoteWebSearchText(pattern)} in ${url}`;
      if (pattern) return quoteWebSearchText(pattern);
      return url;
    }
    default:
      return '';
  }
}

function webSearchInput(
  item: WebSearchItem,
  actionDetail = webSearchActionDetail(item.action),
): WebSearchInput {
  const query = actionDetail || nonEmptyWebSearchText(item.query);
  return {
    query,
    ...(item.action ? { action: item.action } : {}),
  };
}

function rememberWebSearchInput(
  item: WebSearchItem,
  input: WebSearchInput,
  actionDetail: string,
  ctx: CodexTranslateContext,
): WebSearchInput {
  const pending = ctx.rt.pendingWebSearchInput.get(item.id);
  if (input.query && (actionDetail || !webSearchActionDetail(pending?.action))) {
    ctx.rt.pendingWebSearchInput.set(item.id, input);
    return input;
  }
  return pending ?? input;
}

function emitWebSearchToolUse(
  item: WebSearchItem,
  input: WebSearchInput,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  ctx.rt.emittedToolUse.add(item.id);
  ctx.rt.emittedWebSearchInput.set(item.id, input);
  queue.push({
    type: 'tool_use',
    data: {
      toolUseId: item.id,
      toolName: 'web_search',
      input,
    },
    source: 'codex',
  });
}

function handleWebSearch(
  phase: ItemPhase,
  item: WebSearchItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const actionDetail = webSearchActionDetail(item.action);
  const currentInput = webSearchInput(item, actionDetail);
  const input = rememberWebSearchInput(item, currentInput, actionDetail, ctx);

  if (phase === 'started') {
    if (ctx.rt.emittedToolUse.has(item.id)) return;
    if (!actionDetail) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    return;
  }
  if (phase === 'updated') {
    if (ctx.rt.emittedToolUse.has(item.id) || !actionDetail) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    return;
  }

  const toolUseEmitted = ctx.rt.emittedToolUse.has(item.id);
  const emittedInput = ctx.rt.emittedWebSearchInput.get(item.id);
  ctx.rt.emittedToolUse.delete(item.id);
  ctx.rt.pendingWebSearchInput.delete(item.id);
  ctx.rt.emittedWebSearchInput.delete(item.id);
  if (!toolUseEmitted) {
    if (!input.query) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    ctx.rt.emittedToolUse.delete(item.id);
    ctx.rt.emittedWebSearchInput.delete(item.id);
  } else if (input.query && JSON.stringify(input) !== JSON.stringify(emittedInput)) {
    emitWebSearchToolUse(item, input, queue, ctx);
    ctx.rt.emittedToolUse.delete(item.id);
    ctx.rt.emittedWebSearchInput.delete(item.id);
  }
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText: '', isError: false },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: 'done', toolUseIds: [item.id] },
    source: 'codex',
  });
}

function handleFileChange(
  phase: ItemPhase,
  item: FileChangeItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (phase !== 'completed') return;
  queue.push({
    type: 'tool_use',
    data: {
      toolUseId: item.id,
      toolName: 'file_change',
      input: { changes: item.changes },
    },
    source: 'codex',
  });
  const isError = item.status === 'failed' || item.status === 'declined';
  const summary = item.changes.map((c) => `${c.kind.type} ${c.path}`).join('\n');
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText: [
      ...(isError && ctx.approvalDenialReason ? [ctx.approvalDenialReason] : []),
      summary,
    ].filter(Boolean).join('\n\n') || (isError ? 'File change failed without a reported reason.' : ''), isError },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: {
      summary: `${item.changes.length} file(s) ${item.status}`,
      toolUseIds: [item.id],
    },
    source: 'codex',
  });
}

function handlePlan(
  phase: ItemPhase,
  item: PlanItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  void ctx;
  queue.push({
    type: 'tool_use',
    data: {
      toolUseId: item.id,
      toolName: 'update_plan',
      input: { text: item.text },
    },
    source: 'codex',
  });
  if (phase !== 'completed') return;
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText: item.text, isError: false },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: 'plan updated', toolUseIds: [item.id] },
    source: 'codex',
  });
}

function dynamicContentItemsToText(items: DynamicToolCallContentItem[] | null | undefined): string {
  if (!items || items.length === 0) return '';
  const parts: string[] = [];
  for (const it of items) {
    if (it.type === 'inputText' && typeof (it as { text?: unknown }).text === 'string') {
      parts.push((it as { text: string }).text);
    } else if (it.type === 'inputImage' && typeof (it as { imageUrl?: unknown }).imageUrl === 'string') {
      parts.push(`<image: ${(it as { imageUrl: string }).imageUrl}>`);
    }
  }
  return parts.join('\n');
}

function handleDynamicToolCall(
  phase: ItemPhase,
  item: DynamicToolCallItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const ns = item.namespace ?? '';
  const toolName = ns ? `dynamic:${ns}:${item.tool}` : `dynamic:${item.tool}`;

  if (phase === 'started') {
    if (ctx.rt.emittedToolUse.has(item.id)) return;
    ctx.rt.emittedToolUse.add(item.id);
    queue.push({
      type: 'tool_use',
      data: {
        toolUseId: item.id,
        toolName,
        input: (item.arguments as Record<string, unknown>) ?? {},
      },
      source: 'codex',
    });
    return;
  }

  if (phase === 'updated') {
    if (!ctx.rt.emittedToolUse.has(item.id)) {
      ctx.rt.emittedToolUse.add(item.id);
      queue.push({
        type: 'tool_use',
        data: { toolUseId: item.id, toolName, input: (item.arguments as Record<string, unknown>) ?? {} },
        source: 'codex',
      });
    }
    return;
  }

  ctx.rt.emittedToolUse.delete(item.id);
  const isError = item.status === 'failed' || item.success === false;
  const fullText = dynamicContentItemsToText(item.contentItems);
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText, isError, ...nativeToolMediaFields(item.contentItems) },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: isError ? 'failed' : item.status, toolUseIds: [item.id] },
    source: 'codex',
  });
}

function isSpawnCollabTool(tool: string): boolean {
  return tool.toLowerCase().startsWith('spawn');
}

function formatCodexAgentStateLabel(state: unknown): string | undefined {
  if (typeof state === 'string') {
    const trimmed = state.trim();
    return trimmed || undefined;
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;

  const record = state as Record<string, unknown>;
  for (const key of ['status', 'state', 'phase']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  for (const key of ['error', 'message', 'summary']) {
    const value = record[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const oneLine = value.replace(/\s+/g, ' ').trim();
    return oneLine.length > 180 ? `${oneLine.slice(0, 179)}…` : oneLine;
  }
  return undefined;
}

const MAX_TRACKED_SUBAGENT_NAMES = 128;

function formatCodexSubagentDisplayName(agentPath: string | undefined): string | undefined {
  const trimmed = agentPath?.trim();
  if (!trimmed) return undefined;
  const leaf = /^\/root(?:\/[^/\s]+)+\/?$/.test(trimmed)
    ? (trimmed.split('/').filter(Boolean).at(-1) ?? trimmed)
    : trimmed;
  if (!leaf || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaf)) {
    return undefined;
  }
  return leaf;
}

function rememberCodexSubagentName(
  rt: CodexRuntimeState,
  threadId: string | undefined,
  agentPath: string | undefined,
): void {
  if (!threadId) return;
  if (!rt.activeSubagentThreadIds.has(threadId) && rt.activeSubagentThreadIds.size >= MAX_TRACKED_SUBAGENT_NAMES) {
    const oldest = rt.activeSubagentThreadIds.values().next();
    if (!oldest.done) rt.activeSubagentThreadIds.delete(oldest.value);
  }
  rt.activeSubagentThreadIds.add(threadId);
  const name = formatCodexSubagentDisplayName(agentPath);
  if (!name) return;
  if (!rt.subagentNamesByThreadId.has(threadId) && rt.subagentNamesByThreadId.size >= MAX_TRACKED_SUBAGENT_NAMES) {
    const oldest = rt.subagentNamesByThreadId.keys().next();
    if (!oldest.done) rt.subagentNamesByThreadId.delete(oldest.value);
  }
  rt.subagentNamesByThreadId.set(threadId, name);
}

function isTerminalCodexAgentStateLabel(label: string | undefined): boolean {
  if (!label) return false;
  const lower = label.trim().toLowerCase();
  return lower === 'completed'
    || lower === 'complete'
    || lower === 'succeeded'
    || lower === 'done'
    || lower === 'failed'
    || lower === 'error'
    || lower === 'stopped'
    || lower === 'interrupted'
    || lower === 'cancelled';
}

function resolveCollabTargetsFromState(
  ctx: CodexTranslateContext,
  item: CollabAgentToolCallItem,
  phase: ItemPhase,
): {
  targets: string[];
  targetCount: number;
  namesByThreadId: ReadonlyMap<string, string>;
} {
  const fromTracker = ctx.resolveCollabTargets?.(item.tool, item.receiverThreadIds);
  const mergedNames = new Map<string, string>(ctx.rt.subagentNamesByThreadId);
  if (fromTracker?.namesByThreadId) {
    for (const [threadId, name] of fromTracker.namesByThreadId) {
      mergedNames.set(threadId, name);
    }
  }

  let targets: string[] = fromTracker?.targets ? [...fromTracker.targets] : [];
  let targetCount = fromTracker?.targetCount ?? 0;

  if (!fromTracker) {
    const sourceThreadIds = item.receiverThreadIds.length > 0
      ? item.receiverThreadIds
      : [...ctx.rt.activeSubagentThreadIds];
    const seen = new Set<string>();
    for (const threadId of sourceThreadIds) {
      const name = mergedNames.get(threadId);
      if (name && !seen.has(name)) {
        seen.add(name);
        targets.push(name);
      }
    }
    targetCount = sourceThreadIds.length;
  } else if (item.receiverThreadIds.length > 0 && targets.length === 0) {
    const seen = new Set<string>();
    for (const threadId of item.receiverThreadIds) {
      const name = mergedNames.get(threadId);
      if (name && !seen.has(name)) {
        seen.add(name);
        targets.push(name);
      }
    }
  }

  if (targetCount === 0 && phase === 'completed' && item.agentsStates) {
    const stateThreadIds = Object.keys(item.agentsStates);
    if (stateThreadIds.length > 0) {
      const seen = new Set<string>();
      targets = [];
      for (const threadId of stateThreadIds) {
        const name = mergedNames.get(threadId);
        if (name && !seen.has(name)) {
          seen.add(name);
          targets.push(name);
        }
      }
      targetCount = stateThreadIds.length;
    }
  }

  return {
    targets: targets.slice(0, 8),
    targetCount,
    namesByThreadId: mergedNames,
  };
}

function formatCodexAgentStatesSummary(
  states: Record<string, unknown> | null | undefined,
  namesByThreadId?: ReadonlyMap<string, string>,
): string | undefined {
  const entries = Object.entries(states ?? {});
  if (entries.length === 0) return undefined;
  return entries
    .map(([threadId, state]) => {
      const displayThread = namesByThreadId?.get(threadId) ?? threadId;
      const label = formatCodexAgentStateLabel(state);
      return label ? `${displayThread}: ${label}` : displayThread;
    })
    .join('\n');
}

function handleCollabAgentToolCall(
  phase: ItemPhase,
  item: CollabAgentToolCallItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const toolName = `collab:${item.tool}`;
  const isSpawn = isSpawnCollabTool(item.tool);
  const hasSpawnReceiver = !isSpawn || item.receiverThreadIds.length > 0;
  if (phase !== 'completed' && hasSpawnReceiver) {
    ctx.rt.collabToolItems.set(item.id, {
      type: item.type, id: item.id, tool: item.tool, status: item.status,
      senderThreadId: item.senderThreadId, receiverThreadIds: [...item.receiverThreadIds], agentsStates: {},
    });
  } else if (phase === 'completed') {
    ctx.rt.collabToolItems.delete(item.id);
  }
  const resolved = resolveCollabTargetsFromState(ctx, item, phase);
  const input: Record<string, unknown> = {
    senderThreadId: item.senderThreadId,
    receiverThreadIds: item.receiverThreadIds,
  };
  if (resolved.targets.length > 0) input.targets = resolved.targets;
  if (resolved.targetCount > 0) input.targetCount = resolved.targetCount;
  if (item.prompt) input.prompt = item.prompt;
  if (item.model) input.model = item.model;
  if (item.reasoningEffort) input.reasoningEffort = item.reasoningEffort;

  if (phase === 'started') {
    if (!hasSpawnReceiver) return;
    if (ctx.rt.emittedToolUse.has(item.id)) return;
    ctx.rt.emittedToolUse.add(item.id);
    queue.push({
      type: 'tool_use',
      data: { toolUseId: item.id, toolName, input },
      source: 'codex',
    });
    if (!isSpawn) return;
    queue.push({
      type: 'agent_task_update',
      data: toCodexTaskUpdate(item, 'running'),
      source: 'codex',
    });
    return;
  }

  if (phase === 'updated') {
    if (!hasSpawnReceiver) return;
    if (!ctx.rt.emittedToolUse.has(item.id)) {
      ctx.rt.emittedToolUse.add(item.id);
      queue.push({
        type: 'tool_use',
        data: { toolUseId: item.id, toolName, input },
        source: 'codex',
      });
    }
    if (!isSpawn) return;
    queue.push({
      type: 'agent_task_update',
      data: toCodexTaskUpdate(item, 'running'),
      source: 'codex',
    });
    return;
  }

  const hadToolUse = ctx.rt.emittedToolUse.has(item.id);
  if (!hadToolUse) {
    ctx.rt.emittedToolUse.add(item.id);
    queue.push({
      type: 'tool_use',
      data: { toolUseId: item.id, toolName, input },
      source: 'codex',
    });
  }
  ctx.rt.emittedToolUse.delete(item.id);
  const lowerTool = item.tool.trim().toLowerCase();
  if (lowerTool === 'close' || lowerTool === 'closeagent' || lowerTool === 'close_agent') {
    for (const threadId of item.receiverThreadIds) {
      ctx.rt.activeSubagentThreadIds.delete(threadId);
    }
  }
  if (item.agentsStates) {
    for (const [threadId, state] of Object.entries(item.agentsStates)) {
      if (isTerminalCodexAgentStateLabel(formatCodexAgentStateLabel(state))) {
        ctx.rt.activeSubagentThreadIds.delete(threadId);
      }
    }
  }
  const isError = item.status === 'failed';
  const statesSummary = formatCodexAgentStatesSummary(item.agentsStates, resolved.namesByThreadId);
  const fullText = statesSummary ?? (isError ? 'failed' : (isSpawn ? item.status : ''));
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText, isError },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: isError ? 'failed' : item.status, toolUseIds: [item.id] },
    source: 'codex',
  });
  if (!isSpawn) return;
  queue.push({
    type: 'agent_task_update',
    data: toCodexTaskUpdate(
      item,
      isError ? 'failed' : 'completed',
      fullText,
      !hadToolUse,
    ),
    source: 'codex',
  });
}

interface SubAgentActivityItem {
  type: 'subAgentActivity';
  id: string;
  kind: string;
  agentThreadId?: string;
  agentPath?: string;
  model?: string;
  reasoningEffort?: string | null;
}

export function readCodexSubagentSpawnRegistration(item: unknown): {
  taskId: string;
  childThreadIds: string[];
  agentPath?: string;
  model?: string;
  failed?: boolean;
} | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  const taskId = typeof record.id === 'string' && record.id ? record.id : null;
  if (!taskId) return null;

  if (record.type === 'subAgentActivity') {
    if (record.kind !== 'started') return null;
    const childThreadId = typeof record.agentThreadId === 'string' ? record.agentThreadId : '';
    if (!childThreadId) return null;
    return {
      taskId,
      childThreadIds: [childThreadId],
      ...(typeof record.agentPath === 'string' && record.agentPath ? { agentPath: record.agentPath } : {}),
      ...(typeof record.model === 'string' && record.model ? { model: record.model } : {}),
    };
  }

  if (record.type === 'collabAgentToolCall') {
    const tool = typeof record.tool === 'string' ? record.tool : '';
    if (!tool.toLowerCase().startsWith('spawn')) return null;
    const receivers = Array.isArray(record.receiverThreadIds)
      ? record.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    if (receivers.length === 0) return null;
    return {
      taskId,
      childThreadIds: receivers,
      ...(typeof record.model === 'string' && record.model ? { model: record.model } : {}),
      ...(record.status === 'failed' ? { failed: true } : {}),
    };
  }

  return null;
}

function handleSubAgentActivity(
  phase: ItemPhase,
  item: SubAgentActivityItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (item.kind !== 'started' || phase === 'updated') return;
  if (ctx.rt.emittedToolUse.has(item.id)) {
    if (phase === 'completed') ctx.rt.emittedToolUse.delete(item.id);
    return;
  }
  if (phase === 'started') ctx.rt.emittedToolUse.add(item.id);
  const agentPath = typeof item.agentPath === 'string' ? item.agentPath : undefined;
  rememberCodexSubagentName(ctx.rt, item.agentThreadId, agentPath);
  const model = typeof item.model === 'string' && item.model ? item.model : undefined;
  const reasoningEffort = typeof item.reasoningEffort === 'string' && item.reasoningEffort
    ? item.reasoningEffort
    : undefined;
  const input: Record<string, unknown> = {};
  if (agentPath) input.name = agentPath;
  if (item.agentThreadId) input.agentThreadId = item.agentThreadId;
  if (model) input.model = model;
  if (reasoningEffort) input.reasoningEffort = reasoningEffort;
  queue.push({
    type: 'tool_use',
    data: { toolUseId: item.id, toolName: 'collab:spawn', input },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result_full',
    data: { toolUseId: item.id, fullText: agentPath ?? '', isError: false },
    source: 'codex',
  });
  queue.push({
    type: 'tool_result',
    data: { summary: 'started', toolUseIds: [item.id] },
    source: 'codex',
  });
  queue.push({
    type: 'agent_task_update',
    data: {
      provider: 'codex',
      taskId: item.id,
      parentToolUseId: item.id,
      status: 'running',
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: item.id,
        parentToolUseId: item.id,
        ...(item.agentThreadId ? { providerRunIds: [item.agentThreadId] } : {}),
      },
      ...(item.agentThreadId ? { receiverThreadIds: [item.agentThreadId] } : {}),
      ...(agentPath ? { title: agentPath } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    source: 'codex',
  });
}

function toCodexTaskUpdate(
  item: CollabAgentToolCallItem,
  status: AgentTaskStatus,
  summary?: string,
  completedOnly = false,
): AgentTaskUpdateEventData {
  const isSpawn = isSpawnCollabTool(item.tool);
  const subagentObservation = isSpawn
    && item.receiverThreadIds.length > 0
    && (status !== 'completed' || completedOnly)
    ? {
        kind: status === 'running' || completedOnly ? 'spawn' as const : 'terminal' as const,
        logicalSubagentId: item.id,
        parentToolUseId: item.id,
        ...(status === 'running' || completedOnly
          ? { providerRunIds: item.receiverThreadIds }
          : {}),
      }
    : undefined;
  return {
    provider: 'codex',
    taskId: item.id,
    parentToolUseId: item.id,
    status,
    title: item.tool,
    ...(item.prompt ? { description: item.prompt } : {}),
    ...(summary ? { summary } : {}),
    ...(item.model ? { model: item.model } : {}),
    ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
    receiverThreadIds: item.receiverThreadIds,
    ...(subagentObservation ? { subagentObservation } : {}),
    raw: { tool: item.tool, agentsStates: item.agentsStates },
  };
}

function handleImageView(
  phase: ItemPhase,
  item: ImageViewItem,
  queue: AsyncQueue<AgentEvent>,
): void {
  if (phase !== 'completed') return;
  queue.push({ type: 'tool_use', source: 'codex',
    data: { toolUseId: item.id, toolName: 'view_image', input: { path: item.path } } });
  queue.push({ type: 'tool_result_full', source: 'codex',
    data: { toolUseId: item.id, fullText: item.path,
      processMedia: [{ kind: 'image', path: item.path } satisfies NativeToolMedia] } });
  queue.push({ type: 'tool_result', source: 'codex',
    data: { toolUseIds: [item.id], summary: 'done' } });
}

function sleepItemDurationMs(item: SleepItem): number | undefined {
  const raw = item.durationMs ?? item.duration_ms;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

function handleSleep(
  phase: ItemPhase,
  item: SleepItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const durationMs = sleepItemDurationMs(item);
  const input = durationMs !== undefined ? { durationMs } : {};
  if (phase === 'started' || phase === 'updated') {
    if (!ctx.rt.emittedToolUse.has(item.id)) {
      ctx.rt.emittedToolUse.add(item.id);
      ctx.rt.emittedSleepDurationMs.set(item.id, durationMs);
      queue.push({
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: item.id, toolName: 'sleep', input },
      });
      return;
    }
    if (durationMs !== undefined && ctx.rt.emittedSleepDurationMs.get(item.id) !== durationMs) {
      ctx.rt.emittedSleepDurationMs.set(item.id, durationMs);
      queue.push({
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: item.id, toolName: 'sleep', input },
      });
    }
    return;
  }

  const toolUseEmitted = ctx.rt.emittedToolUse.delete(item.id);
  const prevDurationMs = ctx.rt.emittedSleepDurationMs.get(item.id);
  ctx.rt.emittedSleepDurationMs.delete(item.id);
  const effectiveDurationMs = durationMs ?? prevDurationMs;
  const effectiveInput = effectiveDurationMs !== undefined ? { durationMs: effectiveDurationMs } : {};
  if (!toolUseEmitted || (effectiveDurationMs !== undefined && effectiveDurationMs !== prevDurationMs)) {
    queue.push({
      type: 'tool_use',
      source: 'codex',
      data: { toolUseId: item.id, toolName: 'sleep', input: effectiveInput },
    });
  }
  const summary = effectiveDurationMs !== undefined ? formatWaitDuration(effectiveDurationMs) : 'done';
  queue.push({
    type: 'tool_result_full',
    source: 'codex',
    data: { toolUseId: item.id, fullText: '', isError: false },
  });
  queue.push({
    type: 'tool_result',
    source: 'codex',
    data: { toolUseIds: [item.id], summary },
  });
}

function isUrlLike(s: string): boolean {
  return /^(https?:|data:)/i.test(s);
}

function handleImageGeneration(
  phase: ItemPhase,
  item: ImageGenerationItem,
  queue: AsyncQueue<AgentEvent>,
  identity: { threadId: string; turnId: string },
): void {
  if (phase !== 'completed') return;
  const data: GeneratedImageEventData = {
    kind: 'generation',
    blockId: item.id,
    threadId: identity.threadId,
    turnId: identity.turnId,
    status: item.status,
  };
  if (item.revisedPrompt) data.revisedPrompt = item.revisedPrompt;
  if (item.savedPath) data.path = item.savedPath;
  if (item.result) {
    if (isUrlLike(item.result)) data.url = item.result;
    else if (/^(?:[A-Za-z]:[\\/]|\.\.?[\\/])/.test(item.result)
      || /\.(?:png|jpe?g|gif|webp)$/i.test(item.result)) data.path ??= item.result;
    else data.data = item.result;
  }
  queue.push({ type: 'image', data, source: 'codex' });
}

function handleContextCompaction(
  phase: ItemPhase,
  item: ContextCompactionItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  if (phase !== 'completed') return;
  ctx.log.info('codex ◾ contextCompaction', { id: item.id });
  queue.push({
    type: 'compact_boundary',
    ...(ctx.compactTrigger === 'manual' ? { turnScope: 'background' as const } : {}),
    data: {
      boundaryId: item.id,
      trigger: ctx.compactTrigger ?? 'auto',
      preTokens: 0,
      postTokens: 0,
      durationMs: 0,
    },
    source: 'codex',
  });
  ctx.onCompactBoundary?.();
}

export function translateAccountRateLimitsUpdated(
  params: AccountRateLimitsUpdatedNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  void ctx;
  queue.push({
    type: 'account_usage',
    data: normalizeAccountRateLimitSnapshot(params.rateLimits),
    source: 'codex',
  });
}
