import { isDeepStrictEqual } from 'node:util';
import { collectNativeToolMedia, type NativeToolMedia } from '@cindy/maker-shared/tool-process-media';

import type { AgentEvent, AgentTaskStatus, AgentTaskUsage, AgentTaskUpdateEventData, UsageSnapshot } from '../../types/events.js';
import { normalizeWorkflowProgressEntries } from '@cindy/maker-shared/agent-task';
import {
  CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  extractNonSecretErrorSignals,
  extractProviderSafetyRefusalCategory,
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isCindyGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isSafetyRefusalStopReason,
  normalizeRefusalCategory,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import {
  holdStandaloneStopTokenDelta,
  stripInternalWebCitations,
  type StandaloneStopTokenHold,
} from '@cindy/maker-shared/internal-citation';
import type { createAsyncQueue } from '../shared/async-queue.js';
import { isNetworkishErrorMessage } from '../shared/network-error.js';
import { stripTerminalControlSequences } from '../shared/terminal-output.js';
import {
  detectLeakedToolCallMarkup,
  type LeakedToolMarkupHit,
} from '../shared/leaked-tool-markup.js';
import { modelRetryCounts } from '@cindy/maker-shared/agent-input-projection';
import { formatOverloadRetryMessage, parseOverloadError } from '../shared/overload-error.js';
import {
  CONTEXT_OVERFLOW_REASON,
  isContextOverflowErrorMessage,
  llamaContextSizeRejection,
} from '../shared/context-overflow-error.js';
import type { ClaudeSubagentTaskUsage } from '../base-agent.js';
import { CLAUDE_SUBAGENT_PROMPT_ESTIMATE, MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '../shared/tool-lifecycle.js';
import type { UsageSegment, UsageTracker } from '../shared/usage-tracker.js';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '../shared/stream-interrupt-error.js';
import { isModelAccessDenied } from './model-access-error.js';
import { attachLiveGeneration, sampleGenerationDuration } from '../shared/live-generation-snapshot.js';
import {
  beginClaudeGenerationAtRequestStart,
  finalizeClaudeGeneration,
  markClaudeGenerationUnreliable,
  newClaudeGenerationState,
  noteClaudeParentStreamedOutputIncomplete,
  noteClaudeSubagent,
  observeClaudeSpeedEvent,
  pauseClaudeGeneration,
  resetClaudeGenerationTiming,
  resumeClaudeGeneration,
  settleClaudeSpeedRequest,
  type ClaudeGenerationState,
  type ClaudeSpeedStreamEvent,
} from './generation-timing.js';

export interface TurnState {
  subagentTasks?: Map<string, {
    startedAt: number;
    taskId?: string;
    completion?: { taskId: string; totalTokens: number } | null;
  }>;
  messageIdBySegment?: Map<string, string>;
  assistantOnlyUsage?: Set<string>;
  mainAssistantCachePresence?: { segmentId: string; read: boolean; create: boolean };
  text: string;
  toolUses: number;
  apiCalls: number;
  sawCompactBoundary: boolean;
  compactingStatusActive?: boolean;
  hasEmittedText: boolean;
  uiEmittedText: string;
  pendingApiError: {
    message: string;
    sdkError: string;
    agentMeta?: Record<string, unknown>;
    errorStatus?: number | null;
    usageLimit?: boolean;
    modelAccessDenied?: boolean;
    sessionLoginMismatch?: boolean;
    safetyRefusal?: boolean;
    refusalFallbackError?: string;
    refusalCategory?: string;
    retryAttempt?: number;
    maxRetries?: number;
    retryParentKey?: string;
  } | null;
  pendingRefusalFallback?: { model: string; category?: string } | null;
  pendingRefusal?: {
    category?: string;
    originalModel?: string;
    refusedUserMessageUuid?: string;
  } | null;
  rejectedSubscriptionWindows?: Map<string, number>;
  interruptRequested: boolean;
  generation: number;
  interruptGeneration: number;
  lastAssistantMsgHadSubstance: boolean;
  lastRootMaxTokensStop?: {
    outputTokens: number | undefined;
    thinkingChars: number;
    hadSubstance: boolean;
  };
  sawUnparsedToolInput?: boolean;
  unparsedToolUseIds?: Set<string>;
  nextRequestPriceVariant?: 'standard' | 'priority';
  lastAssistantRequestId?: string;
}

export interface RuntimeState {
  currentThinking: { blockId: string; startedAt: number; text: string } | null;
  toolUseIdToName: Map<string, string>;
  mainRequestToolUseIds: Set<string>;
  pendingStreamingToolStarts: Map<string, { toolName: unknown; input: unknown; parentToolUseId?: string }>;
  streamModelByParentToolUseId: Map<string, string>;
  resolvedSubagentModelByParentToolUseId: Map<string, string>;
  publishedSubagentModelByParentToolUseId: Map<string, string>;
  subagentStatusByParentToolUseId: Map<string, AgentTaskStatus>;
  subagentParentToolUseIdByTaskId: Map<string, string>;
  confirmedSubagentTaskIds: Set<string>;
  excludedSubagentTaskIds: Set<string>;
  lastAssistantMeta: Record<string, unknown> | null;
  lastResultUsageAggregate: ResultUsageAggregate | null;
  settledProxyUsage?: {
    sessionId: string;
    requests: Map<string, { model: string; baseline?: number[] }>;
  };
  streamStopTokenByKey: Map<string, StandaloneStopTokenHold>;
  streamRequestIdByParent: Map<string, string>;
  activeUsageSegmentByParent: Map<string, string>;
  usageSegmentIdByRequest: Map<string, { segmentId: string; generation: number; streamModel?: string }>;
  mainOpenRequest: { requestId?: string; sawAssistant: boolean } | null;
  activeUsagePriceVariantByParent: Map<string, 'standard' | 'priority'>;
  pendingUsagePriceVariantByParent: Map<string, 'standard' | 'priority'>;
  activeUsageRequestedAtBySegment: Map<string, number>;
  toolResultBatchSeq: number;
  usageSegmentSeq: number;
  generation: ClaudeGenerationState;
  rateLimitRejectedResetAtMs: Map<string, number>;
}

export function newRuntimeState(): RuntimeState {
  return {
    currentThinking: null,
    toolUseIdToName: new Map(),
    mainRequestToolUseIds: new Set(),
    pendingStreamingToolStarts: new Map(),
    streamModelByParentToolUseId: new Map(),
    resolvedSubagentModelByParentToolUseId: new Map(),
    publishedSubagentModelByParentToolUseId: new Map(),
    subagentStatusByParentToolUseId: new Map(),
    subagentParentToolUseIdByTaskId: new Map(),
    confirmedSubagentTaskIds: new Set(),
    excludedSubagentTaskIds: new Set(),
    lastAssistantMeta: null,
    lastResultUsageAggregate: null,
    streamStopTokenByKey: new Map(),
    streamRequestIdByParent: new Map(),
    activeUsageSegmentByParent: new Map(),
    usageSegmentIdByRequest: new Map(),
    mainOpenRequest: null,
    activeUsagePriceVariantByParent: new Map(),
    pendingUsagePriceVariantByParent: new Map(),
    activeUsageRequestedAtBySegment: new Map(),
    toolResultBatchSeq: 0,
    usageSegmentSeq: 0,
    generation: newClaudeGenerationState(),
    rateLimitRejectedResetAtMs: new Map(),
  };
}

const CLAUDE_MAIN_USAGE_PARENT = '__main__';
const sdkParent = (id: string) => id.slice(id.indexOf(':', 'claude:'.length) + 1);

export function tagClaudeUsageSegment(
  segment: UsageSegment,
  turn: TurnState,
  origin?: { parent: string; messageId: string },
  includedInTurnTotal?: boolean,
): UsageSegment {
  const id = segment.id;
  if (!id) return segment;
  const parent = origin?.parent ?? (/^claude:\d+:/.test(id) ? sdkParent(id) : undefined);
  if (!parent) return segment;
  const messageId = origin?.messageId ?? turn.messageIdBySegment?.get(id);
  return {
    ...segment,
    ...(parent !== CLAUDE_MAIN_USAGE_PARENT ? {
      [MODEL_SUBAGENT_USAGE]: { childId: parent, includedInTurnTotal },
    } : {}),
    ...(messageId ? { [MODEL_REQUEST_SOURCE]: { agent: 'claude-code', messageId } } : {}),
  };
}

function isMainUsageSegmentId(segmentId: string | undefined): boolean {
  return typeof segmentId === 'string' && segmentId.endsWith(`:${CLAUDE_MAIN_USAGE_PARENT}`);
}

function mainTurnOutputTokens(tracker: UsageTracker): number {
  let output = 0;
  for (const segment of tracker.getTurnUsageSegments()) {
    if (isMainUsageSegmentId(segment.id)) output += segment.outputTokens;
  }
  return output;
}

function mainActiveSegmentHasOutput(ctx: TranslateContext): boolean {
  const segmentId = ctx.rt.activeUsageSegmentByParent.get(CLAUDE_MAIN_USAGE_PARENT);
  if (!segmentId) return false;
  for (const segment of ctx.tracker.getTurnUsageSegments()) {
    if (segment.id === segmentId) return segment.outputTokens > 0;
  }
  return false;
}

function settleMainRequest(ctx: TranslateContext): void {
  const open = ctx.rt.mainOpenRequest;
  if (!open) return;
  if (open.sawAssistant && !mainActiveSegmentHasOutput(ctx)) {
    noteClaudeParentStreamedOutputIncomplete(ctx.rt.generation);
  }
  ctx.rt.activeUsageSegmentByParent.delete(CLAUDE_MAIN_USAGE_PARENT);
  ctx.rt.mainOpenRequest = null;
}

function clearUsageSegmentRequestsForParent(ctx: TranslateContext, parentStreamKey: string): void {
  const prefix = `${parentStreamKey}:`;
  for (const key of ctx.rt.usageSegmentIdByRequest.keys()) {
    if (key.startsWith(prefix)) ctx.rt.usageSegmentIdByRequest.delete(key);
  }
}

function observeMainAssistant(ctx: TranslateContext, requestId: string | undefined): void {
  const open = ctx.rt.mainOpenRequest;
  if (open && (!requestId || !open.requestId || open.requestId === requestId)) {
    open.sawAssistant = true;
    return;
  }
  settleMainRequest(ctx);
  noteClaudeParentStreamedOutputIncomplete(ctx.rt.generation);
}

function applySubagentLiveReliability(ctx: TranslateContext): void {
  if (!ctx.rt.generation.sawSubagent) return;
  if (ctx.rt.generation.parentStreamedOutputIncomplete) {
    markClaudeGenerationUnreliable(ctx.rt.generation);
  }
}

function liveParentOutputTokens(
  ctx: TranslateContext,
  resultOutput?: number,
  streamedOutputMatchesResult = false,
): number {
  const mainOutput = mainTurnOutputTokens(ctx.tracker);
  if (ctx.rt.generation.sawSubagent) {
    if (!streamedOutputMatchesResult) {
      markClaudeGenerationUnreliable(ctx.rt.generation);
    }
    return mainOutput;
  }
  if (typeof resultOutput === 'number' && Number.isFinite(resultOutput)) {
    if (!streamedOutputMatchesResult) markClaudeGenerationUnreliable(ctx.rt.generation);
    return Math.max(0, resultOutput);
  }
  return mainOutput;
}

function ccLiveStatus(
  ctx: TranslateContext,
  status: string,
  isRunning: boolean,
): { status: string; isRunning: boolean } & ReturnType<UsageTracker['snapshot']> {
  applySubagentLiveReliability(ctx);
  return {
    status,
    ...attachLiveGeneration(ctx.tracker.snapshot(), {
      tokenSpeed: ctx.rt.generation.tokenSpeed.snapshot(),
      outputTokens: mainTurnOutputTokens(ctx.tracker),
      durationMs: ctx.rt.generation.outputDurationMs,
      openStartedAt: ctx.rt.generation.startedAt,
      reliable: ctx.rt.generation.reliable,
    }),
    requestUsage: ctx.tracker.getRequestMetering(),
    isRunning,
  };
}

function matchesConfirmedReceipt(receipt: UsageSegment, sdk: UsageSegment, assistantOnly: boolean): boolean {
  const estimate = receipt[CLAUDE_SUBAGENT_PROMPT_ESTIMATE];
  if (!estimate || !receipt.complete || receipt.model !== sdk.model || receipt.priceVariant !== sdk.priceVariant ||
      sdk.ambiguousPriceVariant || sdk.requestBoundaryUnknown || sdk.outputTokens > receipt.outputTokens) return false;
  const expected = assistantOnly ? estimate : receipt;
  return (assistantOnly || sdk.outputTokens === receipt.outputTokens) &&
    expected.inputTokens === sdk.inputTokens && expected.cacheReadTokens === sdk.cacheReadTokens &&
    expected.cacheCreateTokens === sdk.cacheCreateTokens &&
    (expected.cacheCreate1hTokens ?? 0) === (sdk.cacheCreate1hTokens ?? 0);
}

function hasConfirmedChildTotal(
  turn: TurnState, child: UsageSegment, parent: string | undefined,
): boolean {
  const task = parent ? turn.subagentTasks?.get(parent) : undefined;
  const estimate = child[CLAUDE_SUBAGENT_PROMPT_ESTIMATE];
  if (!task?.completion || task.taskId !== task.completion.taskId || !estimate) return false;
  const reported = child.outputTokens + Math.max(child.inputTokens, estimate.inputTokens) +
    Math.max(child.cacheReadTokens ?? 0, estimate.cacheReadTokens) +
    Math.max(child.cacheCreateTokens ?? 0, estimate.cacheCreateTokens);
  return task.completion.totalTokens === reported;
}

function compatibleReceiptCounts(receipt: UsageSegment, sdk: UsageSegment): boolean {
  return (['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const).every(key => {
    const proxyCount = receipt[key] ?? 0;
    const sdkCount = sdk[key] ?? 0;
    return (!receipt.complete || proxyCount >= sdkCount) && (!sdk.complete || sdkCount >= proxyCount);
  });
}

const MAX_SETTLED_PROXY_REQUESTS = 256;
const modelCounters = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const;

function modelSnapshot(raw: Record<string, unknown> | undefined): number[] | undefined {
  const values = modelCounters.map(key => raw?.[key]);
  return values.every((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
    ? values : undefined;
}

function requestFingerprint(parent: string, messageId: string, s: UsageSegment): string {
  return JSON.stringify([parent, messageId, s.model, s.inputTokens, s.outputTokens, s.cacheReadTokens ?? 0,
    s.cacheCreateTokens ?? 0, s.cacheCreate1hTokens ?? 0, s.priceVariant]);
}

function reconcileSettledProxyUsage(
  ctx: TranslateContext, segments: UsageSegment[], complete: boolean,
  origins: Map<string, { parent: string; messageId: string }>,
  modelUsage: Record<string, Record<string, unknown>> | undefined,
): { usageSegments: UsageSegment[]; usageSegmentsComplete: boolean } {
  const sessionId = ctx.getSdkSessionId();
  if (ctx.rt.settledProxyUsage?.sessionId !== sessionId) ctx.rt.settledProxyUsage = undefined;
  if (!sessionId || (!origins.size && !ctx.rt.settledProxyUsage)) {
    return { usageSegments: segments, usageSegmentsComplete: complete };
  }
  const ledger = ctx.rt.settledProxyUsage ??= { sessionId, requests: new Map() };
  const uncertain = new Set<UsageSegment>();
  const retained = segments.filter(segment => {
    if (!segment.id || !segment.model || !ctx.turn.assistantOnlyUsage?.has(segment.id)) return true;
    const parent = sdkParent(segment.id);
    const messageId = ctx.turn.messageIdBySegment?.get(segment.id);
    if (!messageId || ctx.turn.subagentTasks?.has(parent)) return true;
    const record = ledger.requests.get(requestFingerprint(parent, messageId, segment));
    if (!record) return true;
    const current = modelSnapshot(modelUsage?.[segment.model]);
    if (current && record.baseline) {
      const previous = record.baseline;
      const delta = current.map((value, index) => value - previous[index]!);
      if (segment.complete && delta.every(value => value === 0)) return false;
      const sameModel = segments.filter(s => s.model === segment.model);
      const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
      if (fields.every((key, index) => delta[index]! >= sameModel.reduce((n, s) => n + (s[key] ?? 0), 0))) return true;
    }
    uncertain.add(segment);
    return true;
  });
  const observedModels = new Set(segments.map(segment => segment.model));
  for (const record of ledger.requests.values()) {
    const report = modelUsage?.[record.model];
    if (report !== undefined || observedModels.has(record.model)) record.baseline = modelSnapshot(report);
  }
  for (const segment of segments) {
    const origin = segment.id && origins.get(segment.id);
    if (!origin || !segment.model || (!complete && !segment.complete)) continue;
    const key = requestFingerprint(origin.parent, origin.messageId, segment);
    ledger.requests.delete(key);
    ledger.requests.set(key, { model: segment.model, baseline: modelSnapshot(modelUsage?.[segment.model]) });
    if (ledger.requests.size > MAX_SETTLED_PROXY_REQUESTS) ledger.requests.delete(ledger.requests.keys().next().value!);
  }
  return uncertain.size ? {
    usageSegments: retained.map(s => uncertain.has(s) ? { ...s, complete: false, requestBoundaryUnknown: true }
      : complete ? { ...s, complete: true } : s),
    usageSegmentsComplete: false,
  } : { usageSegments: retained, usageSegmentsComplete: complete };
}

function mergeProxyUsage(
  ctx: TranslateContext, sdk: UsageSegment[], origins: Map<string, { parent: string; messageId: string }>,
): UsageSegment[] {
  if (!ctx.turn.subagentTasks?.size) return sdk;
  const merged = [...sdk];
  const segmentsByMessageId = new Map<string, string[]>();
  for (const [segmentId, messageId] of ctx.turn.messageIdBySegment ?? []) {
    const ids = segmentsByMessageId.get(messageId);
    if (ids) ids.push(segmentId);
    else segmentsByMessageId.set(messageId, [segmentId]);
  }
  const indexBySegment = new Map(sdk.map((segment, index) => [segment.id, index]));
  const soleParentByTask = new Map<string, string | undefined>();
  for (const [parent, { taskId }] of ctx.turn.subagentTasks) {
    if (!taskId) continue;
    soleParentByTask.set(taskId, soleParentByTask.has(taskId) ? undefined : parent);
  }

  const anonymousParents = new Set(sdk.flatMap(s => s.id && !ctx.turn.messageIdBySegment?.has(s.id) ? [sdkParent(s.id)] : []));
  const anonymousOwners = new Set([...anonymousParents]
    .filter(parent => parent !== CLAUDE_MAIN_USAGE_PARENT)
    .map(parent => ctx.turn.subagentTasks?.get(parent)?.taskId));
  for (const [taskId, onlyParent] of soleParentByTask) {
    const billing = ctx.getSubagentTaskUsage?.(taskId, ctx.getSdkSessionId())?.billing;
    if (!billing || billing.sdkSessionId !== ctx.getSdkSessionId()) continue;
    if (anonymousOwners.has(taskId) || anonymousOwners.has(undefined)) continue;
    const candidates = new Map<string, UsageSegment[]>();
    const requestedAtById = new Map<string, number>();
    for (const { reservedAt, parentToolUseId, requestedAt, ...request } of billing.segments) {
      if (!request.id) continue;
      const sameId = segmentsByMessageId.get(request.id) ?? [];
      const possible = sameId.filter(id => {
        const parent = sdkParent(id);
        if (parent === CLAUDE_MAIN_USAGE_PARENT) return false;
        const owner = ctx.turn.subagentTasks?.get(parent)?.taskId;
        return !owner || owner === taskId;
      });
      if (possible.length > 1) continue;
      const sdkId = possible[0];
      if (sdkId && ctx.turn.subagentTasks.get(sdkParent(sdkId))?.taskId !== taskId) continue;
      const parent = sdkId ? sdkParent(sdkId) : onlyParent;
      if (!parent) continue;
      const invocation = ctx.turn.subagentTasks.get(parent);
      if (!invocation || invocation.taskId !== taskId || !(reservedAt > invocation.startedAt)) continue;
      if (parentToolUseId && parentToolUseId !== parent) {
        const latest = ctx.turn.subagentTasks.get(parentToolUseId);
        if (!sdkId || latest?.taskId !== taskId || latest.startedAt <= invocation.startedAt) continue;
      }
      const id = sdkId ?? `claude:proxy/${request.id}:${parent}`;
      if (!sdkId) origins.set(id, { parent, messageId: request.id });
      if (!requestedAtById.has(id) && typeof requestedAt === 'number' && Number.isFinite(requestedAt) && requestedAt > 0) {
        requestedAtById.set(id, requestedAt);
      }
      const group = candidates.get(id);
      if (group) group.push(request);
      else candidates.set(id, [request]);
    }
    for (const [id, group] of candidates) {
      if (billing.requestCount !== 1 || group.length > 1) {
        for (const receipt of group) delete receipt[CLAUDE_SUBAGENT_PROMPT_ESTIMATE];
      }
      const request = group[0]!;
      const index = indexBySegment.get(id);
      if (group.some(receipt => receipt !== request && !isDeepStrictEqual(receipt, request))) {
        if (index === undefined) continue;
        const observed = sdk[index]!;
        if (group.some(receipt => receipt.model === observed.model && receipt.priceVariant !== observed.priceVariant &&
            compatibleReceiptCounts(receipt, observed))) {
          merged[index] = { ...observed, ambiguousPriceVariant: true };
        }
        continue;
      }
      const resolveProxyRequestedAt = () =>
        (request.id ? ctx.resolveRequestStartedAt?.(request.id) : undefined) ?? requestedAtById.get(id);
      if (index === undefined) {
        const proxyRequestedAt = resolveProxyRequestedAt();
        merged.push({ ...request, id, ...(proxyRequestedAt !== undefined ? { requestedAt: proxyRequestedAt } : {}) });
      } else if (matchesConfirmedReceipt(request, sdk[index]!, ctx.turn.assistantOnlyUsage?.has(id) === true)) {
        const mergedRequestedAt = sdk[index]!.requestedAt ?? resolveProxyRequestedAt();
        merged[index] = { ...request, id, ...(mergedRequestedAt !== undefined ? { requestedAt: mergedRequestedAt } : {}) };
      } else if (!merged[index]?.complete) {
        const previous = merged[index]!;
        const sdk1h = previous.cacheCreate1hTokens ?? 0;
        const proxy1h = request.cacheCreate1hTokens ?? 0;
        const sdk5m = (previous.cacheCreateTokens ?? 0) - sdk1h;
        const proxy5m = (request.cacheCreateTokens ?? 0) - proxy1h;
        if (request.model !== previous.model || request.priceVariant !== previous.priceVariant ||
            proxy1h < sdk1h || proxy5m < sdk5m) continue;
        if (!compatibleReceiptCounts(request, previous)) continue;
        const mergedRequestedAt = previous.requestedAt ?? resolveProxyRequestedAt();
        merged[index] = request.complete ? {
          ...request,
          id,
          ...(mergedRequestedAt !== undefined ? { requestedAt: mergedRequestedAt } : {}),
        } : {
          ...request, id,
          ...(mergedRequestedAt !== undefined ? { requestedAt: mergedRequestedAt } : {}),
          inputTokens: Math.max(previous.inputTokens, request.inputTokens),
          outputTokens: Math.max(previous.outputTokens, request.outputTokens),
          cacheReadTokens: Math.max(previous.cacheReadTokens ?? 0, request.cacheReadTokens ?? 0),
          cacheCreateTokens: Math.max(previous.cacheCreateTokens ?? 0, request.cacheCreateTokens ?? 0),
          cacheCreate1hTokens: Math.max(previous.cacheCreate1hTokens ?? 0, request.cacheCreate1hTokens ?? 0),
        };
      }
    }
  }
  return merged;
}

function resetTurnState(turn: TurnState): void {
  turn.subagentTasks?.clear();
  turn.messageIdBySegment?.clear();
  turn.assistantOnlyUsage?.clear();
  turn.mainAssistantCachePresence = undefined;
  turn.text = '';
  turn.toolUses = 0;
  turn.apiCalls = 0;
  turn.sawCompactBoundary = false;
  turn.compactingStatusActive = false;
  turn.hasEmittedText = false;
  turn.uiEmittedText = '';
  turn.pendingApiError = null;
  turn.pendingRefusal = null;
  turn.pendingRefusalFallback = null;
  turn.rejectedSubscriptionWindows = undefined;
  turn.interruptRequested = false;
  turn.lastAssistantMsgHadSubstance = true;
  turn.lastRootMaxTokensStop = undefined;
  turn.sawUnparsedToolInput = undefined;
  turn.unparsedToolUseIds = undefined;
  turn.lastAssistantRequestId = undefined;
}

type ResultUsageAggregate = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
};

function cacheCreate1hTokensFromUsage(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const split = (usage as { cache_creation?: unknown }).cache_creation;
  if (!split || typeof split !== 'object') return undefined;
  const value = (split as { ephemeral_1h_input_tokens?: unknown }).ephemeral_1h_input_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resultUsageToTurnDelta(
  previous: ResultUsageAggregate | null,
  current: ResultUsageAggregate,
): ResultUsageAggregate {
  if (!previous) return current;
  const aggregateReset =
    current.inputTokens < previous.inputTokens ||
    current.outputTokens < previous.outputTokens ||
    (
      current.cacheReadTokens !== undefined &&
      previous.cacheReadTokens !== undefined &&
      current.cacheReadTokens < previous.cacheReadTokens
    ) ||
    (
      current.cacheCreateTokens !== undefined &&
      previous.cacheCreateTokens !== undefined &&
      current.cacheCreateTokens < previous.cacheCreateTokens
    );
  if (aggregateReset) return current;
  return {
    inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
    cacheReadTokens: current.cacheReadTokens === undefined
      ? undefined
      : Math.max(0, current.cacheReadTokens - (previous.cacheReadTokens ?? 0)),
    cacheCreateTokens: current.cacheCreateTokens === undefined
      ? undefined
      : Math.max(0, current.cacheCreateTokens - (previous.cacheCreateTokens ?? 0)),
  };
}

function normalizeModelForContextWindow(model: string): string {
  return model.replace(/\[1m\]$/, '');
}

function modelIdsMatchForContextWindow(a: string, b: string): boolean {
  const left = normalizeModelForContextWindow(a);
  const right = normalizeModelForContextWindow(b);
  return left === right || left.startsWith(right) || right.startsWith(left);
}

export function extractAssistantMeta(rawMsg: unknown): Record<string, unknown> {
  const msg = rawMsg as {
    uuid?: string;
    parentUuid?: string;
    parent_uuid?: string;
    session_id?: string;
    parent_tool_use_id?: string | null;
    message?: {
      id?: string;
      model?: string;
      stop_reason?: string | null;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
  };
  const meta: Record<string, unknown> = {};
  if (typeof msg.uuid === 'string') meta.uuid = msg.uuid;
  if (typeof msg.session_id === 'string') meta.sdkSessionId = msg.session_id;
  if (typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id) {
    meta.parentUuid = msg.parent_tool_use_id;
  }
  const transcriptParentUuid =
    (typeof msg.parentUuid === 'string' && msg.parentUuid)
      ? msg.parentUuid
      : (typeof msg.parent_uuid === 'string' && msg.parent_uuid)
          ? msg.parent_uuid
          : undefined;
  if (transcriptParentUuid) meta.transcriptParentUuid = transcriptParentUuid;
  const inner = msg.message;
  if (inner) {
    if (typeof inner.model === 'string') meta.model = inner.model;
    if (typeof inner.stop_reason === 'string') meta.stopReason = inner.stop_reason;
    if (typeof inner.id === 'string') meta.requestId = inner.id;
    if (inner.usage) {
      meta.usage = {
        inputTokens: inner.usage.input_tokens,
        outputTokens: inner.usage.output_tokens,
        cacheReadInputTokens: inner.usage.cache_read_input_tokens,
        cacheCreationInputTokens: inner.usage.cache_creation_input_tokens,
      };
    }
  }
  return meta;
}

const TERMINAL_OUTPUT_TOOL_NAMES = new Set(['Bash', 'PowerShell']);

interface ToolResultPair {
  processMedia: NativeToolMedia[];
  toolUseId: string;
  fullText: string;
  isError: boolean;
}

function normalizeToolResultFullText(
  pair: ToolResultPair,
  rt: RuntimeState,
): ToolResultPair {
  const toolName = rt.toolUseIdToName.get(pair.toolUseId);
  if (!toolName || !TERMINAL_OUTPUT_TOOL_NAMES.has(toolName)) return pair;
  return {
    ...pair,
    fullText: stripTerminalControlSequences(pair.fullText),
    isError: pair.isError,
  };
}

function extractToolResultFullText(
  message: { content?: unknown } | undefined,
  rt: RuntimeState,
): ToolResultPair[] {
  if (!message?.content || typeof message.content === 'string') return [];
  if (!Array.isArray(message.content)) return [];
  const out: ToolResultPair[] = [];
  for (const block of message.content as unknown[]) {
    const pair = readToolResultFullText(block);
    if (pair) {
      const normalized = normalizeToolResultFullText(pair, rt);
      if (normalized.fullText.length > 0 || normalized.processMedia.length > 0) out.push(normalized);
    }
  }
  return out;
}

function readToolResultFullText(blockRaw: unknown): ToolResultPair | null {
  if (!blockRaw || typeof blockRaw !== 'object') return null;
  const b = blockRaw as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
  if (b.type !== 'tool_result') return null;
  if (typeof b.tool_use_id !== 'string' || b.tool_use_id.length === 0) return null;
  const inner = b.content;
  let fullText = '';
  if (typeof inner === 'string') {
    fullText = inner;
  } else if (Array.isArray(inner)) {
    const parts: string[] = [];
    for (const sub of inner) {
      if (sub && typeof sub === 'object' && (sub as { type?: unknown }).type === 'text') {
        const t = (sub as { text?: unknown }).text;
        if (typeof t === 'string') parts.push(t);
      }
    }
    fullText = parts.join('\n');
  }
  return { toolUseId: b.tool_use_id, fullText, isError: b.is_error === true, processMedia: collectNativeToolMedia(inner) };
}

interface SubagentToolResult {
  agentId?: string;
  taskId: string;
  parentToolUseId: string;
  prompt?: string;
  model?: string;
  status: 'running' | 'completed';
  usage?: AgentTaskUsage;
}

function readResultNumber(
  result: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): number | undefined {
  const value = result[camelKey] ?? result[snakeKey];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractSubagentToolResult(
  msg: {
    message?: { content?: unknown };
    tool_use_result?: unknown;
    toolUseResult?: unknown;
  },
): SubagentToolResult | null {
  const rawResult = msg.tool_use_result ?? msg.toolUseResult;
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null;
  const result = rawResult as Record<string, unknown>;
  const isAsync = result.isAsync === true || result.is_async === true;
  const status = result.status;
  const rawAgentId = result.agentId ?? result.agent_id;
  const agentId = typeof rawAgentId === 'string' && rawAgentId ? rawAgentId : undefined;
  const isAsyncLaunch = isAsync || status === 'async_launched';
  const isCompletedAgent = status === 'completed' && Boolean(agentId);
  if (!isAsyncLaunch && !isCompletedAgent) return null;

  const model = typeof result.resolvedModel === 'string'
    ? result.resolvedModel
    : typeof result.resolved_model === 'string'
      ? result.resolved_model
      : undefined;
  const content = msg.message?.content;
  let toolResult: { toolUseId: string; fullText: string } | null = null;
  if (Array.isArray(content)) {
    for (const block of content) {
      toolResult = readToolResultFullText(block);
      if (toolResult) break;
    }
  }
  if (!toolResult) return null;

  const taskId = agentId ?? toolResult.toolUseId;
  const prompt = typeof result.prompt === 'string' && result.prompt
    ? result.prompt
    : undefined;
  const usage: AgentTaskUsage = {};
  const totalTokens = readResultNumber(result, 'totalTokens', 'total_tokens');
  const toolUses = readResultNumber(result, 'totalToolUseCount', 'total_tool_use_count');
  const durationMs = readResultNumber(result, 'totalDurationMs', 'total_duration_ms');
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  if (toolUses !== undefined) usage.toolUses = toolUses;
  if (durationMs !== undefined) usage.durationMs = durationMs;
  return {
    taskId, agentId,
    parentToolUseId: toolResult.toolUseId,
    model,
    prompt,
    status: isCompletedAgent ? 'completed' : 'running',
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

function formatCacheBucket(b: {
  read: number;
  create: number;
  uncachedInput: number;
  apiCalls: number;
  hitRate: number | null;
}): {
  hitRate: string;
  read: number;
  create: number;
  uncached: number;
  apiCalls: number;
} {
  return {
    hitRate: b.hitRate === null ? 'n/a' : `${(b.hitRate * 100).toFixed(1)}%`,
    read: b.read,
    create: b.create,
    uncached: b.uncachedInput,
    apiCalls: b.apiCalls,
  };
}

const TURN_END_LOGGER_KEY = 'SDK ◀ turn end (result)';
void TURN_END_LOGGER_KEY;

type EventQueue = ReturnType<typeof createAsyncQueue<AgentEvent>>;
interface TranslatorLog {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

interface TranslateContext {
  rt: RuntimeState;
  turn: TurnState;
  log: TranslatorLog;
  getModel: () => string;
  getProviderId?: () => string | null;
  nativeSubscription?: boolean;
  getModelContextWindow?: () => number | undefined;
  getEffort: () => string;
  getPermissionMode: () => string;
  getFastMode?: () => boolean;
  resolveRequestStartedAt?: (messageId: string) => number | undefined;
  onSessionId: (sdkSessionId: string | undefined) => void;
  getSdkSessionId: () => string | undefined;
  modelUsageCumulativeStartsAtZero?: () => boolean;
  getLogTitle: () => string | undefined;
  tracker: UsageTracker;
  preserveUnmeasuredContext?: boolean;
  onTurnEnd?: () => void;
  onToolUseStart?: (
    toolUseId: string,
    toolName?: unknown,
    input?: unknown,
    parentToolUseId?: string,
    inputStreaming?: boolean,
  ) => void;
  onToolResultDone?: (
    toolUseId: string,
    output: string,
    parentToolUseId?: string,
    isError?: boolean,
    toolResultBatchId?: string,
  ) => void;
  onSubagentTaskLaunched?: (task: {
    taskId: string;
    parentToolUseId: string;
    prompt: string;
    model?: string;
  }) => void;
  getSubagentTaskUsage?: (taskId: string, sdkSessionId?: string) => (AgentTaskUsage & Pick<ClaudeSubagentTaskUsage, 'billing'>) | undefined;
  onUsageUpdate?: (contextTokens: number, contextWindow: number) => void;
  onCompactBoundary?: (postTokens?: number) => void;
}

export function claudeDoneUsageSnapshot(
  tracker: UsageTracker,
  preserveUnmeasuredContext?: boolean,
  snapshot = tracker.snapshot(),
): Omit<UsageSnapshot, 'contextTokens'> & { contextTokens?: number } {
  if (!preserveUnmeasuredContext || tracker.hasMeasuredContext) return snapshot;
  const { contextTokens, ...remainingUsage } = snapshot;
  return remainingUsage;
}

export function translateSdkMessage(
  rawMsg: unknown,
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  const msg = rawMsg as {
    type?: string;
    subtype?: string;
    session_id?: string;
    parent_tool_use_id?: string | null;
    model?: string;
    message?: { content?: Array<Record<string, unknown>>; role?: string };
    event?: Record<string, unknown>;
    summary?: string;
    preceding_tool_use_ids?: string[];
    tool_name?: string;
    error?: string;
    stop_reason?: string;
    is_error?: boolean;
    duration_ms?: number;
    duration_api_ms?: number;
    num_turns?: number;
    total_cost_usd?: number;
    terminal_reason?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; costUSD?: number }>;
    result?: string;
    [k: string]: unknown;
  };

  switch (msg.type) {
    case 'system': {
      handleSystem(msg, queue, ctx);
      return;
    }

    case 'assistant': {
      handleAssistant(msg, queue, ctx);
      return;
    }

    case 'user': {
      const parentToolUseId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id
        ? msg.parent_tool_use_id
        : undefined;
      const rawContent = msg.message?.content;
      const content = Array.isArray(rawContent)
        ? rawContent.filter((blockRaw) => !isUnparsedToolInputValidationBlock(blockRaw, ctx))
        : rawContent;
      const hasToolResult = Array.isArray(content)
        && content.some((blockRaw) => readToolResultFullText(blockRaw) !== null);
      if (hasToolResult) {
        clearUsageSegmentRequestsForParent(ctx, parentToolUseId ?? CLAUDE_MAIN_USAGE_PARENT);
      }
      const toolResultBatchId = hasToolResult
        ? `tool-result-batch-${++ctx.rt.toolResultBatchSeq}`
        : undefined;
      const fullPairs = extractToolResultFullText(
        Array.isArray(content) ? { content } : undefined,
        ctx.rt,
      );
      for (const pair of fullPairs) {
        queue.push({
          type: 'tool_result_full',
          data: { toolUseId: pair.toolUseId, fullText: pair.fullText, isError: pair.isError, ...(pair.processMedia.length ? { processMedia: pair.processMedia } : {}) },
          source: 'claude-code',
          ...(parentToolUseId ? { agentMeta: { parentUuid: parentToolUseId } } : {}),
        });
      }
      const subagentResult = extractSubagentToolResult(msg);
      if (subagentResult) {
        const { taskId, parentToolUseId, model, prompt, status, usage } = subagentResult;
        const actualModel = model
          ?? ctx.rt.resolvedSubagentModelByParentToolUseId.get(parentToolUseId)
          ?? ctx.rt.streamModelByParentToolUseId.get(parentToolUseId);
        ctx.rt.subagentParentToolUseIdByTaskId.set(taskId, parentToolUseId);
        ctx.rt.confirmedSubagentTaskIds.add(taskId);
        ctx.rt.excludedSubagentTaskIds.delete(taskId);
        const previousStatus = ctx.rt.subagentStatusByParentToolUseId.get(parentToolUseId);
        const isTerminal = previousStatus === 'completed'
          || previousStatus === 'failed'
          || previousStatus === 'stopped';
        const effectiveStatus = status === 'running' && isTerminal
          ? previousStatus!
          : status;
        ctx.rt.subagentStatusByParentToolUseId.set(parentToolUseId, effectiveStatus);
        if (model) {
          ctx.rt.resolvedSubagentModelByParentToolUseId.set(parentToolUseId, model);
        }
        if (actualModel) {
          ctx.rt.publishedSubagentModelByParentToolUseId.set(parentToolUseId, actualModel);
        }
        const invocation = ctx.turn.subagentTasks?.get(parentToolUseId);
        if (invocation && subagentResult.agentId) invocation.taskId = subagentResult.agentId;
        if (status === 'running' && prompt && !isTerminal) {
          ctx.onSubagentTaskLaunched?.({ taskId, parentToolUseId, prompt, model: actualModel });
        }
        queue.push({
          type: 'agent_task_update',
          data: {
            provider: 'claude-code',
            taskId,
            parentToolUseId,
            status: effectiveStatus,
            subagentObservation: {
              kind: 'spawn',
              logicalSubagentId: taskId,
              parentToolUseId,
            },
            ...(actualModel ? { model: actualModel } : {}),
            ...(usage ? { usage } : {}),
          },
          source: 'claude-code',
        });
      }
      const completedToolUseIds = new Set(fullPairs.map((pair) => pair.toolUseId));
      if (ctx.onToolResultDone) {
        if (Array.isArray(content)) {
          for (const blockRaw of content as unknown[]) {
            const rawPair = readToolResultFullText(blockRaw);
            const pair = rawPair ? normalizeToolResultFullText(rawPair, ctx.rt) : null;
            if (!pair) continue;
            completedToolUseIds.add(pair.toolUseId);
            ctx.onToolResultDone(
              pair.toolUseId,
              pair.fullText,
              parentToolUseId,
              pair.isError,
              toolResultBatchId,
            );
          }
        }
      } else if (Array.isArray(content)) {
        for (const blockRaw of content as unknown[]) {
          const pair = readToolResultFullText(blockRaw);
          if (pair) completedToolUseIds.add(pair.toolUseId);
        }
      }
      for (const toolUseId of completedToolUseIds) {
        if (!parentToolUseId) resumeClaudeGeneration(ctx.rt.generation, toolUseId);
        ctx.rt.toolUseIdToName.delete(toolUseId);
      }
      if (completedToolUseIds.size > 0) {
        ctx.rt.pendingUsagePriceVariantByParent.set(
          parentToolUseId ?? CLAUDE_MAIN_USAGE_PARENT,
          ctx.getFastMode?.() ? 'priority' : 'standard',
        );
      }
      return;
    }

    case 'stream_event': {
      handleStreamEvent(msg, queue, ctx);
      return;
    }

    case 'tool_use_summary': {
      queue.push({
        type: 'tool_result',
        data: {
          summary: msg.summary,
          toolUseIds: msg.preceding_tool_use_ids,
        },
        source: 'claude-code',
      });
      return;
    }

    case 'tool_progress': {
      queue.push({
        type: 'status',
        data: {
          status: `${msg.tool_name ?? 'tool'} running...`,
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        },
        source: 'claude-code',
      });
      return;
    }

    case 'result': {
      handleResult(msg, queue, ctx);
      return;
    }

    case 'rate_limit_event': {
      const info = (rawMsg as {
        rate_limit_info?: { status?: unknown; resetsAt?: unknown; rateLimitType?: unknown };
      }).rate_limit_info;
      if (typeof info?.status !== 'string') return;
      const windowKey = typeof info.rateLimitType === 'string' ? info.rateLimitType : '';
      const resetsAt = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0
        ? info.resetsAt : null;
      if (info.status === 'rejected' && resetsAt != null) {
        const resetAtMs = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
        ctx.rt.rateLimitRejectedResetAtMs.set(windowKey, resetAtMs);
        if (ctx.nativeSubscription && !ctx.turn.interruptRequested &&
            /^(?:five_hour|seven_day(?:_opus|_sonnet|_overage_included)?)$/.test(windowKey)) {
          (ctx.turn.rejectedSubscriptionWindows ??= new Map()).set(windowKey, resetAtMs);
        }
        ctx.log.info('SDK ▷ rate limit rejected', { rateLimitType: windowKey, resetAtMs });
      } else if (info.status !== 'rejected') {
        ctx.rt.rateLimitRejectedResetAtMs.delete(windowKey);
        ctx.turn.rejectedSubscriptionWindows?.delete(windowKey);
      }
      return;
    }

    case 'control_response': {
      handleControlResponse(rawMsg, ctx);
      return;
    }

    case 'command_lifecycle': {
      const commandUuid = msg.command_uuid;
      const state = msg.state;
      if (
        typeof commandUuid === 'string' && commandUuid.length > 0 &&
        (state === 'queued' || state === 'started' || state === 'completed')
      ) return;
      ctx.log.warn('SDK ▷ non-success or unknown command lifecycle', { commandUuid, state });
      return;
    }

    default: {
      ctx.log.warn('SDK ▷ unhandled message type', {
        type: (rawMsg as { type?: unknown }).type,
        preview: JSON.stringify(rawMsg).slice(0, 200),
      });
      return;
    }
  }
}

function handleControlResponse(rawMsg: unknown, ctx: TranslateContext): void {
  const msg = rawMsg as { response?: unknown };
  const resp = msg.response as
    | { subtype: 'success'; request_id?: string; response?: Record<string, unknown> }
    | { subtype: 'error'; request_id?: string; error?: string }
    | undefined;
  if (!resp || typeof resp !== 'object') {
    ctx.log.warn('SDK ◇ control_response: malformed', { raw: rawMsg });
    return;
  }
  if (resp.subtype === 'error') {
    ctx.log.warn('SDK ◇ control_response error', {
      requestId: resp.request_id,
      error: resp.error,
    });
    return;
  }
  ctx.log.debug('SDK ◇ control_response ok', {
    requestId: resp.request_id,
    response: resp.response,
  });
}

function handleSystem(
  msg: {
    subtype?: string;
    uuid?: string;
    session_id?: string;
    model?: string;
    permissionMode?: string;
    status?: string | null;
    compact_metadata?: { trigger?: 'manual' | 'auto'; pre_tokens?: number; post_tokens?: number; duration_ms?: number };
    task_id?: string;
    tool_use_id?: string;
    description?: string;
    prompt?: string;
    task_type?: string;
    workflow_name?: string;
    output_file?: string;
    summary?: string;
    usage?: Record<string, number | undefined>;
    last_tool_name?: string;
    attempt?: number;
    max_retries?: number;
    retry_delay_ms?: number;
    error_status?: number | null;
    error?: string;
    trigger?: string;
    direction?: string;
    scope?: string;
    parent_tool_use_id?: string | null;
    fallback_model?: string;
    original_model?: string;
    request_id?: string | null;
    api_refusal_category?: string | null;
    refused_user_message_uuid?: string | null;
    patch?: { status?: string; description?: string; error?: string };
  },
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  if (msg.subtype === 'model_refusal_fallback') {
    if (msg.parent_tool_use_id != null || (msg.scope !== undefined && msg.scope !== 'session')) return;
    ctx.turn.pendingRefusalFallback = null;
    if (
      msg.trigger !== 'refusal' || msg.direction !== 'retry' ||
      typeof msg.fallback_model !== 'string' || !msg.fallback_model.trim() ||
      typeof msg.original_model !== 'string' || !msg.original_model.trim() ||
      msg.original_model === msg.fallback_model
    ) return;
    ctx.turn.pendingRefusalFallback = {
      model: msg.fallback_model,
      category: normalizeRefusalCategory(msg.api_refusal_category),
    };
    ctx.turn.pendingRefusal = null;
    ctx.turn.pendingApiError = null;
    return;
  }
  if (msg.subtype === 'model_refusal_no_fallback') {
    ctx.turn.pendingRefusalFallback = null;
    const category =
      typeof msg.api_refusal_category === 'string' && msg.api_refusal_category.trim().length > 0
        ? msg.api_refusal_category.trim().toLowerCase()
        : undefined;
    ctx.turn.pendingRefusal = {
      ...(category ? { category } : {}),
      ...(typeof msg.original_model === 'string' && msg.original_model ? { originalModel: msg.original_model } : {}),
      ...(typeof msg.refused_user_message_uuid === 'string' && msg.refused_user_message_uuid
        ? { refusedUserMessageUuid: msg.refused_user_message_uuid }
        : {}),
    };
    ctx.log.warn('SDK ◀ model refusal without SDK fallback', {
      ...(category ? { category } : {}),
      ...(typeof msg.original_model === 'string' ? { model: msg.original_model } : {}),
      ...(typeof msg.request_id === 'string' ? { requestId: msg.request_id } : {}),
    });
    return;
  }
  if (msg.subtype === 'init' && typeof msg.session_id === 'string') {
    ctx.log.debug('SDK ▶ turn start (system init)', {
      sdkSessionId: msg.session_id,
      model: msg.model ?? ctx.getModel(),
      effort: ctx.getEffort(),
      permissionMode: msg.permissionMode ?? ctx.getPermissionMode(),
    });
    ctx.onSessionId(msg.session_id);
    return;
  }
  if (msg.subtype === 'status') {
    if (msg.status === 'compacting') {
      ctx.turn.compactingStatusActive = true;
      queue.push({
        type: 'status',
        data: {
          status: 'Compacting...',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        },
        source: 'claude-code',
      });
    } else if (msg.status === 'thinking') {
      ctx.turn.compactingStatusActive = false;
      queue.push({
        type: 'status',
        data: {
          status: 'Thinking...',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        },
        source: 'claude-code',
      });
    } else if ((msg.status === null || msg.status === '') && ctx.turn.compactingStatusActive) {
      ctx.turn.compactingStatusActive = false;
      queue.push({
        type: 'status',
        data: {
          status: 'Thinking...',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        },
        source: 'claude-code',
      });
    }
    return;
  }
  if (msg.subtype === 'api_retry') {
    ctx.rt.generation.tokenSpeed.pause();
    const retryParentId = msg.parent_tool_use_id;
    const retryParentKey = typeof retryParentId === 'string' && retryParentId
      ? retryParentId
      : CLAUDE_MAIN_USAGE_PARENT;
    clearUsageSegmentRequestsForParent(ctx, retryParentKey);
    ctx.rt.activeUsageSegmentByParent.delete(retryParentKey);
    const previous = ctx.turn.pendingApiError;
    const preserveMainError = Boolean(
      retryParentId &&
      ((previous?.agentMeta && !previous.agentMeta.parentUuid) ||
        previous?.retryParentKey === CLAUDE_MAIN_USAGE_PARENT),
    );
    if (retryParentId && (ctx.turn.pendingRefusalFallback || previous?.refusalFallbackError || preserveMainError)) {
      return;
    }
    const hasAssistantEnvelope = previous?.agentMeta !== undefined;
    const sdkError = redactSensitiveText(hasAssistantEnvelope ? previous.sdkError : (msg.error || 'unknown'));
    const statusLabel = msg.error_status == null ? 'connection error' : `HTTP ${msg.error_status}`;
    const retryLabel = typeof msg.attempt === 'number' && typeof msg.max_retries === 'number'
      ? `, retry ${msg.attempt}/${msg.max_retries}`
      : '';
    ctx.turn.pendingApiError = {
      message: hasAssistantEnvelope
        ? previous.message
        : `SDK API request failed: ${sdkError} (${statusLabel}${retryLabel})`,
      sdkError,
      ...(hasAssistantEnvelope ? { agentMeta: previous.agentMeta } : {}),
      ...(hasAssistantEnvelope && previous.sessionLoginMismatch ? { sessionLoginMismatch: true } : {}),
      modelAccessDenied: hasAssistantEnvelope
        ? previous.modelAccessDenied
        : isModelAccessDenied(msg.error ?? '', msg.error_status ?? undefined),
      ...(hasAssistantEnvelope && previous.usageLimit ? { usageLimit: true } : {}),
      ...(hasAssistantEnvelope && previous.safetyRefusal ? { safetyRefusal: true } : {}),
      ...(hasAssistantEnvelope && previous.refusalFallbackError ? { refusalFallbackError: previous.refusalFallbackError } : {}),
      ...(hasAssistantEnvelope && previous.refusalCategory ? { refusalCategory: previous.refusalCategory } : {}),
      errorStatus: msg.error_status,
      retryParentKey,
      retryAttempt: msg.attempt,
      maxRetries: msg.max_retries,
    };
    ctx.log.info('SDK API request retrying', {
      attempt: msg.attempt,
      maxRetries: msg.max_retries,
      retryDelayMs: msg.retry_delay_ms,
      errorStatus: msg.error_status,
      sdkError: redactSensitiveText(msg.error ?? 'unknown'),
    });
    const progress = modelRetryCounts(msg.attempt, msg.max_retries);
    const detail = `SDK API request failed: ${sdkError} (${statusLabel})`;
    const overload = parseOverloadError(detail, msg.error_status ?? undefined) !== null;
    const network = [500, 502, 503, 504].includes(msg.error_status ?? 0);
    let message = detail;
    if (progress && overload) message = formatOverloadRetryMessage(detail, progress.attempt, progress.maxAttempts);
    else if (progress && network) message = `Reconnecting... ${progress.attempt}/${progress.maxAttempts} (${detail})`;
    queue.push({
      type: 'error',
      data: {
        message, sdkError, isTerminal: false, willRetry: true,
        ...(overload && (!progress || progress.attempt === 1) ? { retryProgressOnly: true } : {}),
        ...(progress ? { retryAttempt: progress.attempt, maxRetries: progress.maxAttempts } : {}),
        ...(msg.error_status != null ? { errorStatus: msg.error_status } : {}),
      },
      source: 'claude-code',
    });
    return;
  }
  if (msg.subtype === 'compact_boundary') {
    const meta = msg.compact_metadata ?? {};
    ctx.log.info('SDK ◾ compact_boundary', meta);
    const postTokens = meta.post_tokens ?? 0;
    ctx.tracker.setContextTokensAfterCompact(postTokens);
    ctx.turn.sawCompactBoundary = true;
    queue.push({
      type: 'compact_boundary',
      data: {
        ...(typeof msg.uuid === 'string' && msg.uuid ? { boundaryId: msg.uuid } : {}),
        trigger: meta.trigger ?? 'auto',
        preTokens: meta.pre_tokens ?? 0,
        postTokens,
        durationMs: meta.duration_ms ?? 0,
      },
      source: 'claude-code',
    });
    if (ctx.turn.compactingStatusActive) {
      ctx.turn.compactingStatusActive = false;
      queue.push({
        type: 'status',
        data: {
          status: 'Thinking...',
          tokenUsage: 0,
          contextTokens: 0,
          contextWindow: 0,
          isRunning: true,
        },
        source: 'claude-code',
      });
    }
    ctx.onCompactBoundary?.(postTokens > 0 ? postTokens : undefined);
    return;
  }
  if (
    msg.subtype === 'task_started' ||
    msg.subtype === 'task_progress' ||
    msg.subtype === 'task_notification'
  ) {
    if (msg.subtype === 'task_notification') {
      const parentToolUseId = msg.tool_use_id
        ?? (msg.task_id ? ctx.rt.subagentParentToolUseIdByTaskId.get(msg.task_id) : undefined);
      const invocation = parentToolUseId ? ctx.turn.subagentTasks?.get(parentToolUseId) : undefined;
      if (invocation) {
        const total = msg.usage?.total_tokens;
        const completion = msg.task_id && (msg.status === 'completed' || msg.status === undefined) &&
          msg.usage?.tool_uses === 0 && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0
          ? { taskId: msg.task_id, totalTokens: total } : null;
        invocation.completion = invocation.completion === undefined || isDeepStrictEqual(invocation.completion, completion)
          ? completion : null;
      }
    }
    const update = toClaudeTaskUpdate(msg, ctx.rt, ctx.getSubagentTaskUsage);
    if (update) {
      queue.push({
        type: 'agent_task_update',
        data: update,
        source: 'claude-code',
      });
    }
    return;
  }
  if (msg.subtype === 'task_updated') {
    const update = toClaudeTaskUpdatedPatch(msg, ctx.rt);
    if (update) {
      queue.push({
        type: 'agent_task_update',
        data: update,
        source: 'claude-code',
      });
    }
    return;
  }
}

function toClaudeTaskUsage(
  usage: Record<string, number | undefined> | undefined,
): AgentTaskUsage | undefined {
  if (!usage) return undefined;
  const out: AgentTaskUsage = {};
  if (typeof usage.total_tokens === 'number') out.totalTokens = usage.total_tokens;
  if (typeof usage.tool_uses === 'number') out.toolUses = usage.tool_uses;
  if (typeof usage.duration_ms === 'number') out.durationMs = usage.duration_ms;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toClaudeTaskUpdate(msg: {
  subtype?: string;
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  prompt?: string;
  task_type?: string;
  workflow_name?: string;
  status?: string | null;
  output_file?: string;
  summary?: string;
  usage?: Record<string, number | undefined>;
  last_tool_name?: string;
  workflow_progress?: unknown;
}, rt: RuntimeState, getSubagentTaskUsage?: (taskId: string) => AgentTaskUsage | undefined): AgentTaskUpdateEventData | null {
  if (!msg.task_id) return null;
  const parentToolUseId = msg.tool_use_id
    ?? rt.subagentParentToolUseIdByTaskId.get(msg.task_id);
  if (parentToolUseId) {
    rt.subagentParentToolUseIdByTaskId.set(msg.task_id, parentToolUseId);
  }
  let status: AgentTaskStatus = 'running';
  if (msg.subtype === 'task_notification') {
    status = msg.status === 'failed' || msg.status === 'stopped' ? msg.status : 'completed';
  }
  if (parentToolUseId) {
    const previousStatus = rt.subagentStatusByParentToolUseId.get(parentToolUseId);
    const wouldDowngrade = status === 'running'
      && (previousStatus === 'completed' || previousStatus === 'failed' || previousStatus === 'stopped');
    if (!wouldDowngrade) {
      rt.subagentStatusByParentToolUseId.set(parentToolUseId, status);
    }
  }
  const sdkUsage = toClaudeTaskUsage(msg.usage);
  const hostUsage = msg.subtype === 'task_notification'
    ? getSubagentTaskUsage?.(msg.task_id)
    : undefined;
  const usage = hostUsage && (sdkUsage?.totalTokens ?? 0) === 0
    ? { ...sdkUsage, totalTokens: hostUsage.totalTokens }
    : sdkUsage;
  const model = parentToolUseId
    ? rt.resolvedSubagentModelByParentToolUseId.get(parentToolUseId)
      ?? rt.streamModelByParentToolUseId.get(parentToolUseId)
    : undefined;
  if (parentToolUseId && model) {
    rt.publishedSubagentModelByParentToolUseId.set(parentToolUseId, model);
  }
  const workflowProgress = normalizeWorkflowProgressEntries(msg.workflow_progress);
  const taskType = msg.task_type;
  const explicitlySubagent = taskType === 'local_agent' || taskType === 'remote_agent';
  const explicitlyExcluded = taskType === 'local_bash' || taskType === 'local_workflow';
  if (explicitlySubagent) {
    rt.confirmedSubagentTaskIds.add(msg.task_id);
    rt.excludedSubagentTaskIds.delete(msg.task_id);
  } else if (explicitlyExcluded && !rt.confirmedSubagentTaskIds.has(msg.task_id)) {
    rt.excludedSubagentTaskIds.add(msg.task_id);
  }
  const isExcludedTask =
    !rt.confirmedSubagentTaskIds.has(msg.task_id) &&
    (explicitlyExcluded || rt.excludedSubagentTaskIds.has(msg.task_id));
  const isKnownSubagent =
    !isExcludedTask &&
    (Boolean(parentToolUseId) || explicitlySubagent || rt.confirmedSubagentTaskIds.has(msg.task_id));
  const subagentObservation = !isExcludedTask && isKnownSubagent
    ? {
        kind:
          msg.subtype === 'task_started'
            ? 'spawn' as const
            : msg.subtype === 'task_notification'
              ? 'terminal' as const
              : 'progress' as const,
        logicalSubagentId: msg.task_id,
        ...(parentToolUseId ? { parentToolUseId } : {}),
      }
    : undefined;
  return {
    provider: 'claude-code',
    taskId: msg.task_id,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(msg.description ? { title: msg.description } : {}),
    ...(msg.prompt ? { description: msg.prompt } : {}),
    ...(msg.summary ? { summary: msg.summary } : {}),
    ...(msg.output_file ? { outputFile: msg.output_file } : {}),
    ...(msg.task_type ? { taskType: msg.task_type } : {}),
    ...(msg.workflow_name ? { workflowName: msg.workflow_name } : {}),
    ...(msg.last_tool_name ? { lastToolName: msg.last_tool_name } : {}),
    ...(usage ? { usage } : {}),
    ...(model ? { model } : {}),
    ...(workflowProgress ? { workflowProgress } : {}),
    ...(subagentObservation ? { subagentObservation } : {}),
  };
}

function toClaudeTaskUpdatedPatch(msg: {
  task_id?: string;
  patch?: { status?: string; description?: string; error?: string };
}, rt: RuntimeState): AgentTaskUpdateEventData | null {
  if (!msg.task_id || !msg.patch) return null;
  const { status: rawStatus, description, error } = msg.patch;
  const hasStatus = typeof rawStatus === 'string' && rawStatus.length > 0;
  const hasError = typeof error === 'string' && error.length > 0;
  if (!hasStatus && !hasError) return null;
  const status = mapTaskUpdatedStatus(rawStatus, hasError);
  const parentToolUseId = rt.subagentParentToolUseIdByTaskId.get(msg.task_id);
  const isExcludedTask =
    !rt.confirmedSubagentTaskIds.has(msg.task_id) &&
    rt.excludedSubagentTaskIds.has(msg.task_id);
  const isKnownSubagent =
    !isExcludedTask &&
    (Boolean(parentToolUseId) || rt.confirmedSubagentTaskIds.has(msg.task_id));
  if (isKnownSubagent && parentToolUseId) {
    rt.subagentStatusByParentToolUseId.set(parentToolUseId, status);
  }
  return {
    provider: 'claude-code',
    taskId: msg.task_id,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(isKnownSubagent
      ? {
          subagentObservation: {
            kind: status === 'running' ? 'progress' : 'terminal',
            logicalSubagentId: msg.task_id,
            ...(parentToolUseId ? { parentToolUseId } : {}),
          },
        }
      : {}),
    ...(description ? { title: description } : {}),
    ...(hasError ? { summary: error } : {}),
  };
}

export function mapTaskUpdatedStatus(status: string | undefined, hasError: boolean): AgentTaskStatus {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'killed':
      return 'stopped';
    case 'running':
    case 'pending':
      return 'running';
    default:
      return hasError ? 'failed' : 'running';
  }
}

const UNPARSED_TOOL_INPUT_KEY = '__unparsedToolInput';
const UNPARSED_TOOL_INPUT_VALIDATION_RE = /InputValidationError:[\s\S]*could not be parsed as JSON/;

export function isUnparsedToolInput(input: unknown): boolean {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    && Object.prototype.hasOwnProperty.call(input, UNPARSED_TOOL_INPUT_KEY);
}

function unparsedToolInputRawLength(input: unknown): number | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const marker = (input as Record<string, unknown>)[UNPARSED_TOOL_INPUT_KEY];
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return undefined;
  const len = (marker as Record<string, unknown>).len;
  return typeof len === 'number' && Number.isFinite(len) ? len : undefined;
}

function isUnparsedToolInputValidationBlock(blockRaw: unknown, ctx: TranslateContext): boolean {
  const pair = readToolResultFullText(blockRaw);
  if (!pair) return false;
  if (!ctx.turn.unparsedToolUseIds?.delete(pair.toolUseId)) return false;
  return pair.isError && UNPARSED_TOOL_INPUT_VALIDATION_RE.test(pair.fullText);
}

export function assistantBlockHasSubstance(block: Record<string, unknown>): boolean {
  if (block.type === 'text') {
    return typeof block.text === 'string' && block.text.length > 0;
  }
  if (block.type === 'thinking' || block.type === 'redacted_thinking') {
    return false;
  }
  if (block.type === 'tool_use' && isUnparsedToolInput(block.input)) {
    return false;
  }
  return true;
}

function recordRootEmittedText(ctx: TranslateContext, text: string, parentToolUseId?: string): void {
  if (parentToolUseId || text.length === 0) return;
  ctx.turn.hasEmittedText = true;
  ctx.turn.uiEmittedText += text;
}

const PREMATURE_MAX_TOKENS_REASON = 'premature-max-tokens';
const CLAUDE_MAX_OUTPUT_TOKENS_ERROR_RE =
  /\bexceeded the (\d+) output token maximum\b|\bCLAUDE_CODE_MAX_OUTPUT_TOKENS\b/i;
const PREMATURE_MAX_TOKENS_ERROR_RE = /\bstopped prematurely with max_tokens\b/i;
const PREMATURE_MAX_TOKENS_OUTPUT_CEILING = 64;
const PREMATURE_MAX_TOKENS_MIN_REQUESTED = 256;
const PREMATURE_MAX_TOKENS_THINKING_CHAR_CEILING = PREMATURE_MAX_TOKENS_OUTPUT_CEILING * 4;

const SESSION_LOGIN_REFUSAL = "Nothing was sent: this session can't continue on your current sign-in.";
const SESSION_LOGIN_GUIDANCE = `${SESSION_LOGIN_REFUSAL} To continue it here, sign in again with the account or API key it began with. To keep your current sign-in, start a new session`;
const SESSION_LOGIN_REFUSALS = new Set([
  SESSION_LOGIN_REFUSAL,
  `${SESSION_LOGIN_GUIDANCE}.`,
  `${SESSION_LOGIN_GUIDANCE}, or run /fork to continue in a copy. The copy sends this session's earlier messages with your current sign-in.`,
]);
const SESSION_LOGIN_MESSAGE = 'Claude Code cannot resume this session with the current sign-in. Use the original account or API key, or start a new session.';

function isSessionLoginMismatch(
  msg: {
    error?: string; parent_tool_use_id?: string | null;
    api_error?: unknown; api_error_params?: unknown; apiError?: unknown; apiErrorParams?: unknown;
  },
  text: string,
): boolean {
  if (msg.error !== 'invalid_request' || msg.parent_tool_use_id != null) return false;
  const refusal = (msg.api_error_params as { refusal?: unknown } | null | undefined)?.refusal;
  if (msg.api_error === 'stored_login_refused' && (refusal === 'session_owner' || refusal === 'session_owner_profile')) return true;
  const params = msg.apiErrorParams;
  if (msg.apiError !== undefined || params !== undefined) {
    return msg.apiError === 'stored_login_refused' && typeof params === 'object' && params !== null
      && 'refusal' in params && params.refusal === 'session_owner_profile';
  }
  return SESSION_LOGIN_REFUSALS.has(text);
}

function handleAssistant(
  msg: {
    message?: {
      content?: Array<Record<string, unknown>>;
      stop_reason?: string | null;
      stop_details?: { type?: string; category?: string | null; explanation?: string | null } | null;
    };
    error?: string;
    parent_tool_use_id?: string | null;
  },
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  const assistantMeta = extractAssistantMeta(msg);
  const pending = ctx.turn.pendingApiError;
  const preserveMainError = Boolean(
    msg.error &&
    msg.parent_tool_use_id &&
    pending?.agentMeta &&
    !pending.agentMeta.parentUuid,
  );
  const previousRequest = pending?.agentMeta?.requestId;
  if (!preserveMainError && (!msg.error || msg.parent_tool_use_id || (previousRequest && previousRequest !== assistantMeta.requestId))) {
    ctx.turn.rejectedSubscriptionWindows = undefined;
  }
  if (
    typeof assistantMeta.requestId === 'string' &&
    assistantMeta.requestId.startsWith('msg_vrtx_')
  ) {
    ctx.turn.lastAssistantRequestId = assistantMeta.requestId;
  }

  const preserveMainFallback = msg.parent_tool_use_id != null &&
    (ctx.turn.pendingRefusalFallback || ctx.turn.pendingApiError?.refusalFallbackError);
  const fallback = msg.parent_tool_use_id == null ? ctx.turn.pendingRefusalFallback : null;
  if (fallback) ctx.turn.pendingRefusalFallback = null;
  const stopDetails = msg.message?.stop_details;
  const stopDetailsIsRefusal =
    typeof stopDetails?.type === 'string' && stopDetails.type.trim().toLowerCase() === 'refusal';
  const stopDetailsCategory =
    stopDetailsIsRefusal && typeof stopDetails?.category === 'string' && stopDetails.category.trim().length > 0
      ? stopDetails.category.trim().toLowerCase()
      : undefined;
  const messageStopIsRefusal = isSafetyRefusalStopReason(msg.message?.stop_reason) || stopDetailsIsRefusal;

  if (msg.error) {
    if (preserveMainFallback || preserveMainError) return;
    const errorText = (msg.message?.content ?? [])
      .map((b) => {
        const blk = b as { type?: string; text?: string };
        return blk.type === 'text' && typeof blk.text === 'string' ? blk.text : '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!messageStopIsRefusal && !ctx.turn.pendingRefusal && isSessionLoginMismatch(msg, errorText)) {
      ctx.turn.pendingApiError = {
        message: SESSION_LOGIN_MESSAGE,
        sdkError: msg.error,
        agentMeta: assistantMeta,
        sessionLoginMismatch: true,
      };
      return;
    }
    const errorMessage = errorText || `SDK error: ${msg.error}`;
    const errorSignals = extractNonSecretErrorSignals(errorMessage);
    const fallbackUnavailable = fallback && msg.error === 'model_not_found' && (
      assistantMeta.model === fallback.model ||
      ((assistantMeta.model === '<synthetic>' || !assistantMeta.model) &&
        errorText.startsWith(`There's an issue with the selected model (${fallback.model}).`))
    );
    const safetyRefusal =
      fallbackUnavailable ||
      messageStopIsRefusal ||
      ctx.turn.pendingRefusal != null ||
      isProviderSafetyRefusalError(errorMessage);
    const refusalCategory =
      stopDetailsCategory ??
      (fallbackUnavailable ? fallback.category : undefined) ??
      ctx.turn.pendingRefusal?.category ??
      (safetyRefusal ? extractProviderSafetyRefusalCategory(errorMessage) : undefined);
    const previousApiError: Partial<NonNullable<TurnState['pendingApiError']>> = { ...ctx.turn.pendingApiError };
    delete previousApiError.retryParentKey;
    delete previousApiError.safetyRefusal;
    delete previousApiError.refusalFallbackError;
    delete previousApiError.refusalCategory;
    delete previousApiError.sessionLoginMismatch;
    ctx.turn.pendingApiError = {
      ...previousApiError,
      message: fallbackUnavailable ? CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE : redactSensitiveText(errorMessage),
      sdkError: redactSensitiveText(msg.error),
      agentMeta: assistantMeta,
      modelAccessDenied: !safetyRefusal && isModelAccessDenied(errorMessage, errorSignals.errorStatus),
      ...(safetyRefusal ? { safetyRefusal: true } : {}),
      ...(fallbackUnavailable ? { refusalFallbackError: redactSensitiveText(errorMessage) } : {}),
      ...(refusalCategory ? { refusalCategory } : {}),
      ...(errorSignals.errorStatus !== undefined
        ? { errorStatus: errorSignals.errorStatus }
        : {}),
      ...(errorSignals.usageLimit ? { usageLimit: true } : {}),
    };
    return;
  }

  if (!preserveMainFallback) ctx.turn.pendingApiError = null;
  const parentToolUseId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id
    ? msg.parent_tool_use_id
    : undefined;
  if (!parentToolUseId) {
    if (messageStopIsRefusal) {
      ctx.turn.pendingRefusal = {
        ...ctx.turn.pendingRefusal,
        ...(stopDetailsCategory ? { category: stopDetailsCategory } : {}),
      };
    } else {
      ctx.turn.pendingRefusal = null;
    }
  }
  if (!parentToolUseId) ctx.rt.lastAssistantMeta = assistantMeta;
  const parentStreamKey = parentToolUseId ?? CLAUDE_MAIN_USAGE_PARENT;
  const assistantRequestId = typeof assistantMeta.requestId === 'string'
    ? assistantMeta.requestId
    : undefined;
  if (
    assistantRequestId &&
    ctx.rt.streamRequestIdByParent.get(parentStreamKey) === assistantRequestId
  ) {
    ctx.rt.streamRequestIdByParent.delete(parentStreamKey);
  }
  if (parentToolUseId) observeClaudeSubagentStream(ctx, parentToolUseId);
  else observeMainAssistant(ctx, assistantRequestId);
  const assistantModel = typeof assistantMeta.model === 'string' && assistantMeta.model
    ? assistantMeta.model
    : undefined;
  const rawAssistantUsage = (
    msg.message as {
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_creation?: { ephemeral_1h_input_tokens?: number };
      };
    } | undefined
  )?.usage;
  if (rawAssistantUsage && typeof rawAssistantUsage === 'object') {
    const dIn = rawAssistantUsage.input_tokens ?? 0;
    const dOut = rawAssistantUsage.output_tokens ?? 0;
    const dCacheRead = rawAssistantUsage.cache_read_input_tokens ?? 0;
    const dCacheCreate = rawAssistantUsage.cache_creation_input_tokens ?? 0;
    const dCacheCreate1h = cacheCreate1hTokensFromUsage(rawAssistantUsage);
    if (dIn > 0 || dOut > 0 || dCacheRead > 0 || dCacheCreate > 0) {
      const requestKey = assistantRequestId
        ? `${parentStreamKey}:${assistantRequestId}`
        : undefined;
      const reused = requestKey
        ? ctx.rt.usageSegmentIdByRequest.get(requestKey)
        : undefined;
      const reusedSegmentId =
        reused?.generation === ctx.turn.generation ? reused.segmentId : undefined;
      const segmentId =
        reusedSegmentId ??
        (!parentToolUseId ? ctx.rt.activeUsageSegmentByParent.get(parentStreamKey) : undefined) ??
        `claude:${++ctx.rt.usageSegmentSeq}:${parentStreamKey}`;
      if (requestKey && !reusedSegmentId) {
        ctx.rt.usageSegmentIdByRequest.set(requestKey, {
          segmentId,
          generation: ctx.turn.generation,
        });
      }
      if (assistantRequestId) {
        if (parentToolUseId && !reusedSegmentId) {
          (ctx.turn.assistantOnlyUsage ??= new Set()).add(segmentId);
        }
        (ctx.turn.messageIdBySegment ??= new Map()).set(segmentId, assistantRequestId);
      }
      const streamModel = ctx.rt.streamModelByParentToolUseId.get(parentStreamKey);
      const priceVariant =
        ctx.rt.activeUsagePriceVariantByParent.get(parentStreamKey) ??
        ctx.rt.pendingUsagePriceVariantByParent.get(parentStreamKey) ??
        ctx.turn.nextRequestPriceVariant ??
        (ctx.getFastMode?.() ? 'priority' : 'standard');
      const hasCompleteUsageSnapshot = [
        'input_tokens',
        'output_tokens',
        'cache_read_input_tokens',
      ].every((field) => Object.prototype.hasOwnProperty.call(rawAssistantUsage, field));
      if (!parentToolUseId && assistantRequestId) {
        const previous = ctx.turn.mainAssistantCachePresence;
        ctx.turn.mainAssistantCachePresence = {
          segmentId,
          read: (previous?.segmentId === segmentId && previous.read)
            || typeof rawAssistantUsage.cache_read_input_tokens === 'number',
          create: (previous?.segmentId === segmentId && previous.create)
            || typeof rawAssistantUsage.cache_creation_input_tokens === 'number',
        };
      }
      const assistantRequestedAt =
        ctx.rt.activeUsageRequestedAtBySegment.get(segmentId) ??
        (assistantRequestId ? ctx.resolveRequestStartedAt?.(assistantRequestId) : undefined);
      ctx.tracker.upsertApiCallUsage(
        segmentId,
        {
          id: segmentId,
          model: assistantModel ?? streamModel ?? ctx.getModel(),
          priceVariant,
          ...(assistantRequestedAt !== undefined ? { requestedAt: assistantRequestedAt } : {}),
          inputTokens: dIn,
          outputTokens: dOut,
          cacheReadTokens: dCacheRead,
          cacheCreateTokens: dCacheCreate,
          ...(dCacheCreate1h !== undefined ? { cacheCreate1hTokens: dCacheCreate1h } : {}),
          complete: hasCompleteUsageSnapshot,
        },
        { updateContext: !parentToolUseId, streamPrompt: 'provisional' },
      );
    }
  }
  if (parentToolUseId && assistantModel) {
    ctx.rt.streamModelByParentToolUseId.set(parentToolUseId, assistantModel);
    const actualModel = ctx.rt.resolvedSubagentModelByParentToolUseId.get(parentToolUseId)
      ?? assistantModel;
    const publishedModel = ctx.rt.publishedSubagentModelByParentToolUseId.get(parentToolUseId);
    if (publishedModel !== actualModel) {
      let taskId: string | undefined;
      for (const [candidateTaskId, candidateParentId] of ctx.rt.subagentParentToolUseIdByTaskId) {
        if (candidateParentId !== parentToolUseId) continue;
        taskId = candidateTaskId;
        break;
      }
      if (!taskId) {
      } else {
        const status = ctx.rt.subagentStatusByParentToolUseId.get(parentToolUseId) ?? 'running';
        ctx.rt.publishedSubagentModelByParentToolUseId.set(parentToolUseId, actualModel);
        queue.push({
          type: 'agent_task_update',
          data: {
            provider: 'claude-code',
            taskId,
            parentToolUseId,
            status,
            model: actualModel,
            subagentObservation: {
              kind: status === 'running' ? 'progress' : 'terminal',
              logicalSubagentId: taskId,
              parentToolUseId,
            },
          },
          source: 'claude-code',
        });
      }
    }
  }

  const content = msg.message?.content ?? [];
  if (!parentToolUseId) {
    ctx.turn.lastAssistantMsgHadSubstance = content.some(assistantBlockHasSubstance);
    if (msg.message?.stop_reason === 'max_tokens') {
      const rawOut = rawAssistantUsage?.output_tokens;
      let thinkingChars = 0;
      for (const blockRaw of content) {
        const b = blockRaw as { type?: string; thinking?: string };
        if (b.type === 'thinking' && typeof b.thinking === 'string') thinkingChars += b.thinking.length;
      }
      ctx.turn.lastRootMaxTokensStop = {
        outputTokens: typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? Math.floor(rawOut) : undefined,
        thinkingChars,
        hadSubstance: ctx.turn.lastAssistantMsgHadSubstance,
      };
    } else if (msg.message?.stop_reason != null || ctx.turn.lastAssistantMsgHadSubstance) {
      ctx.turn.lastRootMaxTokensStop = undefined;
    }
    ctx.turn.sawUnparsedToolInput = undefined;
  }
  for (const blockRaw of content) {
    const block = blockRaw as { type?: string; text?: string; name?: string; id?: string; input?: unknown; thinking?: string; signature?: string };
    if (block.type === 'text' && typeof block.text === 'string') {
      const prefix = `${parentStreamKey}:`;
      for (const key of ctx.rt.streamStopTokenByKey.keys()) {
        if (key === parentStreamKey || key.startsWith(prefix)) {
          ctx.rt.streamStopTokenByKey.delete(key);
        }
      }
      const visibleText = stripInternalWebCitations(block.text);
      if (!parentToolUseId) ctx.turn.text += visibleText;
      if (visibleText.length > 0) {
        recordRootEmittedText(ctx, visibleText, parentToolUseId);
        queue.push({
          type: 'text',
          data: { text: visibleText, isFinal: true },
          source: 'claude-code',
          agentMeta: assistantMeta,
        });
      }
    } else if (block.type === 'tool_use') {
      if (isUnparsedToolInput(block.input)) {
        if (!parentToolUseId) ctx.turn.sawUnparsedToolInput = true;
        const unparsedId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
        if (unparsedId) {
          (ctx.turn.unparsedToolUseIds ??= new Set()).add(unparsedId);
          ctx.rt.toolUseIdToName.delete(unparsedId);
          ctx.rt.mainRequestToolUseIds.delete(unparsedId);
          ctx.rt.pendingStreamingToolStarts.delete(unparsedId);
          ctx.turn.subagentTasks?.delete(unparsedId);
        }
        ctx.log.warn('SDK ◀ ignoring tool_use block with unparsed input', {
          toolUseId: unparsedId,
          toolName: typeof block.name === 'string' ? block.name : undefined,
          parentToolUseId,
          rawLength: unparsedToolInputRawLength(block.input),
        });
        continue;
      }
      ctx.turn.toolUses += 1;
      const toolUseId = rememberClaudeToolUseId(ctx, block.id, block.name);
      if (toolUseId) {
        ctx.turn.unparsedToolUseIds?.delete(toolUseId);
        const streamingStart = ctx.rt.pendingStreamingToolStarts.get(toolUseId);
        if (streamingStart) {
          ctx.rt.pendingStreamingToolStarts.delete(toolUseId);
          ctx.onToolUseStart?.(
            toolUseId,
            streamingStart.toolName,
            streamingStart.input,
            streamingStart.parentToolUseId,
            true,
          );
        }
        if (!parentToolUseId) pauseClaudeGenerationForToolUse(ctx, toolUseId);
        ctx.onToolUseStart?.(toolUseId, block.name, block.input, parentToolUseId);
      }
      queue.push({
        type: 'tool_use',
        data: {
          toolUseId: block.id,
          toolName: block.name,
          input: block.input,
        },
        source: 'claude-code',
        agentMeta: assistantMeta,
      });
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      const cur = ctx.rt.currentThinking;
      const blockId = cur?.blockId ?? `thinking-${block.signature?.slice(0, 12) ?? Date.now()}`;
      const durationMs = cur ? Date.now() - cur.startedAt : 0;
      queue.push({
        type: 'thinking',
        data: { stage: 'final', blockId, text: block.thinking, durationMs },
        source: 'claude-code',
        agentMeta: assistantMeta,
      });
      ctx.rt.currentThinking = null;
    } else if (block.type === 'redacted_thinking') {
      const blockId = `redacted-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      queue.push({
        type: 'thinking',
        data: { stage: 'redacted', blockId },
        source: 'claude-code',
        agentMeta: assistantMeta,
      });
    }
  }
}

function rememberClaudeToolUseId(
  ctx: TranslateContext,
  toolUseId: unknown,
  toolName: unknown,
): string | null {
  if (typeof toolUseId !== 'string' || toolUseId.length === 0) return null;
  if ((toolName === 'Agent' || toolName === 'Task') && !ctx.turn.subagentTasks?.has(toolUseId)) {
    (ctx.turn.subagentTasks ??= new Map()).set(toolUseId, { startedAt: performance.now() });
  }
  const existingName = ctx.rt.toolUseIdToName.get(toolUseId);
  ctx.rt.toolUseIdToName.set(
    toolUseId,
    typeof toolName === 'string' && toolName.length > 0
      ? toolName
      : (existingName ?? ''),
  );
  return toolUseId;
}

function pauseClaudeGenerationForToolUse(
  ctx: TranslateContext,
  toolUseId: unknown,
): void {
  if (typeof toolUseId !== 'string' || toolUseId.length === 0) return;
  pauseClaudeGeneration(ctx.rt.generation, toolUseId);
}

function pauseClaudeGenerationForCurrentRequestTools(ctx: TranslateContext): void {
  for (const toolUseId of ctx.rt.mainRequestToolUseIds) {
    pauseClaudeGenerationForToolUse(ctx, toolUseId);
  }
  ctx.rt.mainRequestToolUseIds.clear();
}

function observeClaudeSubagentStream(
  ctx: TranslateContext,
  parentToolUseId: string,
): void {
  noteClaudeSubagent(ctx.rt.generation);
  if (ctx.rt.generation.pendingToolIds.has(parentToolUseId)) return;
  if (
    ctx.rt.generation.startedAt === null &&
    ctx.rt.generation.pendingToolIds.size === 0
  ) {
    return;
  }
  pauseClaudeGeneration(ctx.rt.generation, parentToolUseId);
}

function observeClaudeTokenSpeed(
  event: ClaudeSpeedStreamEvent,
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  if (observeClaudeSpeedEvent(ctx.rt.generation, event)) {
    queue.push({ type: 'status', data: ccLiveStatus(ctx, 'Generating...', true), source: 'claude-code' });
  }
}

function handleStreamEvent(
  msg: {
    event?: Record<string, unknown>;
    parent_tool_use_id?: string | null;
  },
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  const event = msg.event as {
    type?: string;
    index?: number;
    delta?: Record<string, unknown>;
    usage?: Record<string, number>;
    message?: { id?: string; model?: string; usage?: Record<string, number> };
    content_block?: { type?: string; id?: string; name?: string; input?: unknown };
  } | undefined;
  if (!event) return;

  const parentToolUseId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id
    ? msg.parent_tool_use_id
    : undefined;

  if (!parentToolUseId) observeClaudeTokenSpeed(event, queue, ctx);

  if (event.type === 'content_block_start') {
    const cb = event.content_block;
    if (cb && cb.type === 'text') {
      const blockIndex = typeof event.index === 'number' ? event.index : 0;
      ctx.rt.streamStopTokenByKey.delete(`${parentToolUseId ?? CLAUDE_MAIN_USAGE_PARENT}:${blockIndex}`);
    }
    if (cb && cb.type === 'tool_use') {
      const toolUseId = rememberClaudeToolUseId(ctx, cb.id, cb.name);
      if (toolUseId) {
        if (!parentToolUseId) ctx.rt.mainRequestToolUseIds.add(toolUseId);
        ctx.rt.pendingStreamingToolStarts.set(toolUseId, {
          toolName: cb.name,
          input: cb.input,
          parentToolUseId,
        });
      }
    }
  }

  const parentStreamKey = parentToolUseId ?? CLAUDE_MAIN_USAGE_PARENT;
  const blockIndex = typeof event.index === 'number' ? event.index : 0;
  const streamKey = `${parentStreamKey}:${blockIndex}`;
  const eventModel = event.message?.model;
  if (typeof eventModel === 'string' && eventModel) {
    ctx.rt.streamModelByParentToolUseId.set(parentStreamKey, eventModel);
  }
  const eventRequestId = event.message?.id;
  if (typeof eventRequestId === 'string' && eventRequestId) {
    ctx.rt.streamRequestIdByParent.set(parentStreamKey, eventRequestId);
  }
  const streamModel = typeof eventModel === 'string' && eventModel
    ? eventModel
    : ctx.rt.streamModelByParentToolUseId.get(parentStreamKey);
  const streamRequestId = typeof eventRequestId === 'string' && eventRequestId
    ? eventRequestId
    : ctx.rt.streamRequestIdByParent.get(parentStreamKey);
  const fallbackMeta: Record<string, unknown> | undefined = parentToolUseId
    ? {
        parentUuid: parentToolUseId,
        ...(streamModel ? { model: streamModel } : {}),
        ...(streamRequestId ? { requestId: streamRequestId } : {}),
      }
    : ctx.rt.lastAssistantMeta
      ? {
          ...ctx.rt.lastAssistantMeta,
          ...(streamModel ? { model: streamModel } : {}),
          ...(streamRequestId ? { requestId: streamRequestId } : {}),
        }
      : streamModel || streamRequestId
        ? {
            ...(streamModel ? { model: streamModel } : {}),
            ...(streamRequestId ? { requestId: streamRequestId } : {}),
          }
        : undefined;

  if (event.type === 'content_block_delta') {
    const delta = event.delta as { type?: string; text?: string; thinking?: string } | undefined;
    if (!delta) return;
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      const buffer = ctx.rt.streamStopTokenByKey.get(streamKey)
        ?? { pending: '', emitted: false };
      const visibleDelta = holdStandaloneStopTokenDelta(buffer, delta.text);
      ctx.rt.streamStopTokenByKey.set(streamKey, buffer);
      if (visibleDelta && visibleDelta.length > 0) {
        recordRootEmittedText(ctx, visibleDelta, parentToolUseId);
        queue.push({
          type: 'text',
          data: { text: visibleDelta, isFinal: false },
          source: 'claude-code',
          agentMeta: fallbackMeta,
        });
      }
    } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      if (!ctx.rt.currentThinking) {
        const blockId = `thinking-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        ctx.rt.currentThinking = { blockId, startedAt: Date.now(), text: '' };
        queue.push({
          type: 'thinking',
          data: { stage: 'start', blockId, startedAt: ctx.rt.currentThinking.startedAt },
          source: 'claude-code',
          agentMeta: fallbackMeta,
        });
      }
      ctx.rt.currentThinking.text += delta.thinking;
      queue.push({
        type: 'thinking',
        data: {
          stage: 'delta',
          blockId: ctx.rt.currentThinking.blockId,
          text: delta.thinking,
        },
        source: 'claude-code',
        agentMeta: fallbackMeta,
      });
    }
    return;
  }

  if (event.type === 'message_delta') {
    if (!parentToolUseId) {
      pauseClaudeGenerationForCurrentRequestTools(ctx);
      ctx.rt.generation.tokenSpeed.pause();
    }
    const usage = event.usage;
    if (usage) {
      const dIn = usage.input_tokens ?? 0;
      const dOut = usage.output_tokens ?? 0;
      const dCacheRead = usage.cache_read_input_tokens ?? 0;
      const dCacheCreate = usage.cache_creation_input_tokens ?? 0;
      const dCacheCreate1h = cacheCreate1hTokensFromUsage(usage);
      const segmentId =
        ctx.rt.activeUsageSegmentByParent.get(parentStreamKey) ??
        `claude:${++ctx.rt.usageSegmentSeq}:${parentStreamKey}`;
      ctx.rt.activeUsageSegmentByParent.set(parentStreamKey, segmentId);
      const priceVariant =
        ctx.rt.activeUsagePriceVariantByParent.get(parentStreamKey) ??
        ctx.rt.pendingUsagePriceVariantByParent.get(parentStreamKey) ??
        ctx.turn.nextRequestPriceVariant ??
        (ctx.getFastMode?.() ? 'priority' : 'standard');
      const hasCompleteUsageSnapshot = [
        'input_tokens',
        'output_tokens',
        'cache_read_input_tokens',
      ].every((field) => Number.isFinite(usage[field]) && usage[field]! >= 0);
      const previousOutput = ctx.tracker.getTurnUsage().output;
      const deltaRequestedAt = ctx.rt.activeUsageRequestedAtBySegment.get(segmentId);
      ctx.tracker.upsertApiCallUsage(segmentId, {
        id: segmentId,
        model: streamModel ?? ctx.getModel(),
        priceVariant,
        ...(deltaRequestedAt !== undefined ? { requestedAt: deltaRequestedAt } : {}),
        inputTokens: dIn,
        outputTokens: dOut,
        cacheReadTokens: dCacheRead,
        cacheCreateTokens: usage.cache_creation_input_tokens ?? undefined,
        ...(dCacheCreate1h !== undefined ? { cacheCreate1hTokens: dCacheCreate1h } : {}),
        complete: hasCompleteUsageSnapshot,
      }, { updateContext: !parentToolUseId, streamPrompt: hasCompleteUsageSnapshot ? 'final' : 'provisional' });
      if (parentToolUseId) noteClaudeSubagent(ctx.rt.generation);
      else {
        if (ctx.tracker.getTurnUsage().output > previousOutput) {
          ctx.rt.generation.outputDurationMs = sampleGenerationDuration(
            ctx.rt.generation.durationMs,
            ctx.rt.generation.startedAt,
          );
        }
        const calibration = settleClaudeSpeedRequest(ctx.rt.generation, mainTurnOutputTokens(ctx.tracker), usage);
        if (calibration) {
          ctx.log.debug('SDK ▷ token speed calibration', {
            sdkSessionId: ctx.getSdkSessionId(),
            ...calibration,
          });
        }
      }
      ctx.log.debug('SDK ▷ token usage (message_delta)', {
        sdkSessionId: ctx.getSdkSessionId(),
        title: ctx.getLogTitle(),
        delta: { in: dIn, out: dOut, cacheRead: dCacheRead, cacheCreate: dCacheCreate },
        cumulative: ctx.tracker.snapshot(),
      });
      const snap = ctx.tracker.snapshot();
      queue.push({
        type: 'status',
        data: ccLiveStatus(ctx, 'Generating...', true),
        source: 'claude-code',
      });
      ctx.onUsageUpdate?.(snap.contextTokens, snap.contextWindow);
    }
    return;
  }

  if (event.type === 'message_stop') {
    if (!parentToolUseId) settleMainRequest(ctx);
    return;
  }

  if (event.type === 'message_start') {
    if (!parentToolUseId && (ctx.turn.apiCalls > 0 || ctx.turn.pendingApiError)) {
      ctx.turn.rejectedSubscriptionWindows = undefined;
    }
    const retry = ctx.turn.pendingApiError;
    if (ctx.nativeSubscription && !parentToolUseId && eventRequestId && retry?.retryParentKey === CLAUDE_MAIN_USAGE_PARENT &&
        !retry.agentMeta?.parentUuid && retry.agentMeta?.requestId !== eventRequestId) {
      delete retry.agentMeta;
      delete retry.errorStatus;
    }
    ctx.rt.currentThinking = null;
    ctx.rt.pendingStreamingToolStarts.clear();
    if (!parentToolUseId) ctx.turn.sawUnparsedToolInput = undefined;
    ctx.log.debug('SDK ▷ API call start (message_start)', {
      model: event.message?.model ?? ctx.getModel(),
    });
    ctx.turn.apiCalls += 1;
    if (!parentToolUseId) settleMainRequest(ctx);
    const requestKey = typeof eventRequestId === 'string' && eventRequestId
      ? `${parentStreamKey}:${eventRequestId}`
      : undefined;
    const reused = requestKey ? ctx.rt.usageSegmentIdByRequest.get(requestKey) : undefined;
    const reusedSegmentId = reused?.generation === ctx.turn.generation ? reused.segmentId : undefined;
    const segmentId = reusedSegmentId ?? `claude:${++ctx.rt.usageSegmentSeq}:${parentStreamKey}`;
    if (requestKey && (!reusedSegmentId || !reused?.streamModel)) {
      ctx.rt.usageSegmentIdByRequest.set(requestKey, {
        segmentId,
        generation: ctx.turn.generation,
        ...(typeof eventModel === 'string' && eventModel && eventModel !== '<synthetic>' && { streamModel: eventModel }),
      });
    }
    ctx.turn.assistantOnlyUsage?.delete(segmentId);
    if (typeof eventRequestId === 'string' && eventRequestId) {
      (ctx.turn.messageIdBySegment ??= new Map()).set(segmentId, eventRequestId);
    }
    ctx.rt.activeUsageSegmentByParent.set(parentStreamKey, segmentId);
    if (!parentToolUseId) {
      ctx.rt.mainOpenRequest = {
        ...(typeof eventRequestId === 'string' && eventRequestId ? { requestId: eventRequestId } : {}),
        sawAssistant: false,
      };
    }
    const priceVariant =
      ctx.rt.pendingUsagePriceVariantByParent.get(parentStreamKey) ??
      ctx.turn.nextRequestPriceVariant ??
      (ctx.getFastMode?.() ? 'priority' : 'standard');
    ctx.rt.pendingUsagePriceVariantByParent.delete(parentStreamKey);
    ctx.rt.activeUsagePriceVariantByParent.set(parentStreamKey, priceVariant);
    const requestedAt =
      (typeof eventRequestId === 'string' && eventRequestId
        ? ctx.resolveRequestStartedAt?.(eventRequestId)
        : undefined) ?? Date.now();
    ctx.rt.activeUsageRequestedAtBySegment.set(segmentId, requestedAt);

    const usage = event.message?.usage as Record<string, number> | undefined;
    if (usage) {
      const dIn = usage.input_tokens ?? 0;
      const dCacheRead = usage.cache_read_input_tokens ?? 0;
      const dCacheCreate = usage.cache_creation_input_tokens ?? 0;
      const dCacheCreate1h = cacheCreate1hTokensFromUsage(usage);
      if (dIn > 0 || dCacheRead > 0 || dCacheCreate > 0) {
        ctx.tracker.upsertApiCallUsage(segmentId, {
          id: segmentId,
          model: event.message?.model ?? streamModel ?? ctx.getModel(),
          priceVariant,
          requestedAt,
          inputTokens: dIn,
          outputTokens: 0,
          cacheReadTokens: dCacheRead,
          cacheCreateTokens: dCacheCreate,
          ...(dCacheCreate1h !== undefined ? { cacheCreate1hTokens: dCacheCreate1h } : {}),
          complete: false,
        }, { updateContext: !parentToolUseId, streamPrompt: 'provisional' });
      }
    }

    if (parentToolUseId) observeClaudeSubagentStream(ctx, parentToolUseId);
    else {
      ctx.rt.mainRequestToolUseIds.clear();
      beginClaudeGenerationAtRequestStart(ctx.rt.generation);
    }
    queue.push({
      type: 'status',
      data: ccLiveStatus(ctx, 'Generating...', true),
      source: 'claude-code',
    });
    return;
  }
}

function subscriptionLimitPeriod(text: string): 'weekly' | 'five_hour' | undefined {
  const match = /\byou(?:'|’)ve hit your (session|weekly|5[- ]hour) limit\b/i.exec(text);
  if (!match) return undefined;
  return match[1].toLowerCase() === 'weekly' ? 'weekly' : 'five_hour';
}

function subscriptionResetForPeriod(
  windows: ReadonlyMap<string, number> | undefined,
  period: 'weekly' | 'five_hour',
  model: string,
): number | undefined {
  if (!windows) return undefined;
  if (period === 'five_hour') {
    const reset = windows.get('five_hour');
    return reset !== undefined && reset > Date.now() ? reset : undefined;
  }
  const family = /\b(opus|sonnet)\b/i.exec(model)?.[1]?.toLowerCase();
  const latest = Math.max(
    windows.get('seven_day') ?? 0,
    family ? windows.get(`seven_day_${family}`) ?? 0 : 0,
    windows.get('seven_day_overage_included') ?? 0,
  );
  return latest > Date.now() ? latest : undefined;
}

function handleResult(
  msg: {
    subtype?: string;
    stop_reason?: string;
    is_error?: boolean;
    errors?: string[];
    duration_ms?: number;
    duration_api_ms?: number;
    num_turns?: number;
    total_cost_usd?: number;
    terminal_reason?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; costUSD?: number; contextWindow?: number }>;
    result?: string;
  },
  queue: EventQueue,
  ctx: TranslateContext,
): void {
  if (
    msg.is_error &&
    ctx.turn.interruptRequested &&
    ctx.turn.generation !== ctx.turn.interruptGeneration
  ) {
    ctx.turn.interruptRequested = false;
    ctx.log.debug('dropping stale interrupted result (superseded by a newer send)', {
      generation: ctx.turn.generation,
      interruptGeneration: ctx.turn.interruptGeneration,
    });
    return;
  }
  const hasAssistantEnvelope = ctx.turn.pendingApiError?.agentMeta !== undefined;
  const resultOnlySessionLoginMismatch = !hasAssistantEnvelope
    && ctx.turn.uiEmittedText.length === 0
    && ctx.turn.text.length === 0
    && msg.is_error === true
    && !isSafetyRefusalStopReason(msg.stop_reason)
    && [msg.result, ...(msg.errors ?? [])].some((text) =>
      typeof text === 'string' && SESSION_LOGIN_REFUSALS.has(text.trim()));
  const sessionLoginMismatch = msg.is_error === true
    && !isSafetyRefusalStopReason(msg.stop_reason)
    && (ctx.turn.pendingApiError?.sessionLoginMismatch === true || resultOnlySessionLoginMismatch);
  const fallbackError = ctx.turn.pendingApiError?.refusalFallbackError;
  const fallbackUnavailable = fallbackError !== undefined && (
    msg.is_error === true || (typeof msg.result === 'string' && redactSensitiveText(msg.result.trim()) === fallbackError)
  );
  const fallbackStatus = fallbackUnavailable && typeof msg.result === 'string'
    ? extractNonSecretErrorSignals(msg.result).errorStatus
    : undefined;
  if (sessionLoginMismatch || fallbackUnavailable) {
    const message = sessionLoginMismatch ? SESSION_LOGIN_MESSAGE : CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE;
    msg = {
      ...msg,
      ...(msg.result !== undefined ? { result: message } : {}),
      ...(msg.errors !== undefined ? { errors: [message] } : {}),
    };
  }
  const finalText = (typeof msg.result === 'string' && msg.result.length > 0)
    ? msg.result
    : ctx.turn.text;
  const currentModel = ctx.getModel();
  const modelsUsed = msg.modelUsage ? Object.keys(msg.modelUsage) : [];

  let contextWindow = 0;
  let contextWindowSource:
    | 'sdk:modelUsage:exact'
    | 'sdk:modelUsage:prefix'
    | 'sdk:modelUsage:max'
    | 'fallback:model-capability-config' = 'fallback:model-capability-config';
  let contextWindowFallbackReason = msg.modelUsage
    ? 'modelUsage.contextWindow missing'
    : 'modelUsage missing';
  if (msg.modelUsage) {
    const exact = msg.modelUsage[currentModel];
    if (exact?.contextWindow) {
      contextWindow = exact.contextWindow;
      contextWindowSource = 'sdk:modelUsage:exact';
      contextWindowFallbackReason = '';
    } else {
      const prefixEntry = Object.entries(msg.modelUsage).find(([k]) =>
        modelIdsMatchForContextWindow(currentModel, k),
      );
      if (prefixEntry?.[1]?.contextWindow) {
        contextWindow = prefixEntry[1].contextWindow;
        contextWindowSource = 'sdk:modelUsage:prefix';
        contextWindowFallbackReason = '';
      } else {
        for (const mu of Object.values(msg.modelUsage)) {
          const candidateWindow = mu.contextWindow ?? 0;
          if (candidateWindow > contextWindow) {
            contextWindow = candidateWindow;
            contextWindowSource = 'sdk:modelUsage:max';
            contextWindowFallbackReason = '';
          }
        }
      }
    }
  }
  const configuredContextWindow = ctx.getModelContextWindow?.();
  const normalizedCurrentModel = normalizeModelForContextWindow(currentModel);
  const sdkWindowIsForCurrentModel =
    !!msg.modelUsage &&
    Object.entries(msg.modelUsage).some(
      ([k, mu]) =>
        normalizeModelForContextWindow(k) === normalizedCurrentModel && (mu?.contextWindow ?? 0) > 0,
    );
  const sdkWindowUnknownOrDefault = contextWindow <= 200_000;
  if (
    typeof configuredContextWindow === 'number' &&
    configuredContextWindow > 0 &&
    configuredContextWindow !== contextWindow &&
    (sdkWindowIsForCurrentModel || sdkWindowUnknownOrDefault)
  ) {
    contextWindowFallbackReason =
      contextWindow > 0
        ? `configured contextWindow ${configuredContextWindow} overrides SDK modelUsage ${contextWindow}`
        : '';
    contextWindow = configuredContextWindow;
    contextWindowSource = 'fallback:model-capability-config';
  }
  ctx.tracker.setContextWindow(contextWindow);

  const resultUsage = msg.usage
    ? resultUsageToTurnDelta(ctx.rt.lastResultUsageAggregate, {
        inputTokens: msg.usage.input_tokens ?? 0,
        outputTokens: msg.usage.output_tokens ?? 0,
        cacheReadTokens: msg.usage.cache_read_input_tokens,
        cacheCreateTokens: msg.usage.cache_creation_input_tokens,
      })
    : undefined;
  const aggregateBeforeThisResult = ctx.rt.lastResultUsageAggregate;
  if (msg.usage) {
    ctx.rt.lastResultUsageAggregate = {
      inputTokens: msg.usage.input_tokens ?? 0,
      outputTokens: msg.usage.output_tokens ?? 0,
      cacheReadTokens: msg.usage.cache_read_input_tokens,
      cacheCreateTokens: msg.usage.cache_creation_input_tokens,
    };
  }

  if (resultUsage) {
    ctx.tracker.ingestTurnAggregateCacheStats({
      inputTokens: resultUsage.inputTokens,
      cacheReadTokens: resultUsage.cacheReadTokens,
      cacheCreateTokens: resultUsage.cacheCreateTokens,
    });
  }

  const rawResultText = typeof msg.result === 'string' ? msg.result.trim() : '';
  const provisionalRefusal =
    ctx.turn.pendingApiError?.safetyRefusal === true ? ctx.turn.pendingApiError : null;
  const recoveredFromProvisionalRefusal =
    rawResultText.length > 0 &&
    redactSensitiveText(rawResultText) !== provisionalRefusal?.message.trim() &&
    !isProviderSafetyRefusalError(rawResultText);
  const isRefusalStop =
    isSafetyRefusalStopReason(msg.stop_reason) ||
    ctx.turn.pendingRefusal != null ||
    (!msg.is_error && provisionalRefusal != null && !recoveredFromProvisionalRefusal);
  const emitted = ctx.turn.uiEmittedText;
  const full = !msg.is_error && !isRefusalStop && typeof msg.result === 'string'
    ? stripInternalWebCitations(msg.result)
    : '';
  let turnUsageDeltaAllZero: boolean;
  if (resultUsage) {
    turnUsageDeltaAllZero =
      resultUsage.inputTokens === 0 &&
      resultUsage.outputTokens === 0 &&
      (resultUsage.cacheReadTokens ?? 0) === 0 &&
      (resultUsage.cacheCreateTokens ?? 0) === 0;
  } else {
    const trackerTurn = ctx.tracker.getTurnUsage();
    turnUsageDeltaAllZero =
      trackerTurn.input === 0 &&
      trackerTurn.output === 0 &&
      trackerTurn.cacheRead === 0 &&
      trackerTurn.cacheCreate === 0;
  }
  const isEmptyResponseTurn =
    !msg.is_error &&
    !isRefusalStop &&
    !ctx.turn.sawCompactBoundary &&
    emitted.length === 0 &&
    full.length === 0 &&
    ctx.turn.toolUses === 0 &&
    ctx.turn.apiCalls > 0 &&
    turnUsageDeltaAllZero;

  const resultError = typeof msg.result === 'string' ? msg.result : '';
  const pendingError = ctx.turn.pendingApiError?.message ?? '';
  const isContextOverflowTurn = Boolean(msg.is_error) && !ctx.turn.interruptRequested
    && (isContextOverflowErrorMessage(resultError) || isContextOverflowErrorMessage(pendingError));
  if (isContextOverflowTurn) {
    ctx.tracker.markContextOverflow(llamaContextSizeRejection(resultError) ?? llamaContextSizeRejection(pendingError));
  }

  const preTurnEndCacheStats = ctx.tracker.getCacheStats();
  const sdkSegments = ctx.tracker.getTurnUsageSegments();
  const origins = new Map<string, { parent: string; messageId: string }>();
  const proposedSegments = mergeProxyUsage(ctx, sdkSegments, origins);
  const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
  const sumCounter = (segments: UsageSegment[], key: typeof counters[number]) =>
    segments.reduce((sum, segment) => sum + (segment[key] ?? 0), 0);
  const matchesResult = (segments: UsageSegment[]) => !!resultUsage && counters.every(key =>
    sumCounter(segments, key) === (resultUsage[key] ?? 0));
  const proposalMatches = matchesResult(proposedSegments);
  const overBudget = counters.filter(key => resultUsage?.[key] !== undefined &&
    sumCounter(proposedSegments, key) > resultUsage[key]!);
  const sdkOnlyTotal = !proposalMatches && proposedSegments.length > sdkSegments.length && matchesResult(sdkSegments);
  const turnUsageSegments = proposalMatches ? proposedSegments : proposedSegments.map((proposal, index): UsageSegment => {
    if (proposal[CLAUDE_SUBAGENT_PROMPT_ESTIMATE]) return proposal;
    const observed = sdkSegments[index];
    if (sdkOnlyTotal && observed) {
      return { ...observed, complete: true, ambiguousPriceVariant: proposal.ambiguousPriceVariant ?? observed.ambiguousPriceVariant };
    }
    if (!observed || observed === proposal || !counters.some(key =>
      (proposal[key] ?? 0) !== (observed[key] ?? 0) && ((observed[key] ?? 0) > 0 || overBudget.includes(key)))) {
      return proposal;
    }
    return proposal.priceVariant === observed.priceVariant ? observed : { ...observed, ambiguousPriceVariant: true };
  });
  const segmentsMatchResult = proposalMatches || matchesResult(turnUsageSegments);
  const partialProxyUsage = turnUsageSegments.some(segment => segment.modelConfirmed && !segment.complete);
  const knownCacheBaseline = !aggregateBeforeThisResult ||
    (aggregateBeforeThisResult.cacheReadTokens !== undefined && aggregateBeforeThisResult.cacheCreateTokens !== undefined);
  const usageSegmentsComplete = segmentsMatchResult && (!partialProxyUsage ||
    (knownCacheBaseline && resultUsage?.cacheReadTokens !== undefined && resultUsage.cacheCreateTokens !== undefined));
  const finalTextForLogs = msg.is_error ? redactSensitiveText(finalText) : finalText;

  const openRequestId = ctx.rt.mainOpenRequest?.sawAssistant ? undefined : ctx.rt.mainOpenRequest?.requestId;
  settleMainRequest(ctx);
  finalizeClaudeGeneration(ctx.rt.generation);
  const liveTurnOutput = liveParentOutputTokens(
    ctx,
    resultUsage?.outputTokens,
    resultUsage != null && sdkSegments.reduce((sum, s) => sum + s.outputTokens, 0) === resultUsage.outputTokens,
  );
  const liveGeneration = ctx.rt.generation;
  liveGeneration.tokenSpeed.stop(mainTurnOutputTokens(ctx.tracker));
  const generationTrace = liveGeneration.tokenSpeed.trace();
  const resultCanDescribeParentPrompt =
    ctx.turn.apiCalls <= 1 && (msg.num_turns ?? 1) <= 1 &&
    turnUsageSegments.length <= 1 && !ctx.rt.generation.sawSubagent &&
    !ctx.turn.sawCompactBoundary && !isEmptyResponseTurn && !isContextOverflowTurn;
  const mainSegment = sdkSegments.length === 1 && isMainUsageSegmentId(sdkSegments[0]?.id)
    ? sdkSegments[0] : undefined;
  const cachePresence = ctx.turn.mainAssistantCachePresence;
  let lastApiCacheCompletion: { inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number } | undefined;
  if (resultCanDescribeParentPrompt && ctx.turn.apiCalls === 0
    && msg.num_turns === 1 && mainSegment && cachePresence && cachePresence.segmentId === mainSegment.id
    && msg.usage?.input_tokens === mainSegment.inputTokens
    && msg.usage?.output_tokens === mainSegment.outputTokens) {
    const read = msg.usage.cache_read_input_tokens;
    const create = msg.usage.cache_creation_input_tokens;
    const lateRead = !cachePresence.read && typeof read === 'number' && Number.isFinite(read) && read >= 0
      ? read : undefined;
    const lateCreate = !cachePresence.create && typeof create === 'number' && Number.isFinite(create) && create >= 0
      ? create : undefined;
    if (lateRead !== undefined || lateCreate !== undefined) {
      lastApiCacheCompletion = {
        inputTokens: mainSegment.inputTokens,
        cacheReadTokens: lateRead ?? mainSegment.cacheReadTokens ?? 0,
        cacheCreateTokens: lateCreate ?? mainSegment.cacheCreateTokens ?? 0,
      };
    }
  }
  const endSnapshot = ctx.tracker.endTurn(
    resultUsage
      ? {
          inputTokens: resultUsage.inputTokens,
          outputTokens: resultUsage.outputTokens,
          cacheReadTokens: resultUsage.cacheReadTokens,
          cacheCreateTokens: resultUsage.cacheCreateTokens,
          costUsd: msg.total_cost_usd,
          lastApiCacheCompletion,
          replaceLastApi: resultCanDescribeParentPrompt
            ? (ctx.turn.apiCalls === 1 || undefined)
            : false,
        }
      : undefined,
  );

  ctx.onUsageUpdate?.(endSnapshot.contextTokens, endSnapshot.contextWindow);

  if (msg.modelUsage) {
    const modelCosts: Record<string, number> = {};
    for (const [model, mu] of Object.entries(msg.modelUsage)) {
      if (typeof mu.costUSD === 'number') modelCosts[model] = mu.costUSD;
    }
    ctx.tracker.ingestModelCosts(modelCosts);
  }

  ctx.log.debug('SDK ◀ turn end (result)', {
    model: currentModel,
    modelsUsed: modelsUsed.length > 0 ? modelsUsed : undefined,
    effort: ctx.getEffort(),
    permissionMode: ctx.getPermissionMode(),
    stopReason: msg.stop_reason,
    terminalReason: msg.terminal_reason,
    isError: msg.is_error,
    durationMs: msg.duration_ms,
    durationApiMs: msg.duration_api_ms,
    numTurns: msg.num_turns,
    apiCalls: ctx.turn.apiCalls,
    costUsd: msg.total_cost_usd,
    inputTokens: msg.usage?.input_tokens,
    outputTokens: msg.usage?.output_tokens,
    cacheReadTokens: msg.usage?.cache_read_input_tokens,
    contextWindow,
    contextWindowSource,
    contextWindowFallbackReason: contextWindowFallbackReason || undefined,
    costByModel: ctx.tracker.getCostByModel(),
    cacheStats: {
      turn: formatCacheBucket(preTurnEndCacheStats.turn),
      session: formatCacheBucket(ctx.tracker.getCacheStats().session),
    },
    toolUses: ctx.turn.toolUses,
    output: finalTextForLogs || '<empty>',
  });
  if (msg.is_error) {
    ctx.log.warn('SDK ◀ turn ended with error', {
      stopReason: msg.stop_reason,
      terminalReason: msg.terminal_reason,
      durationMs: msg.duration_ms,
      output: finalTextForLogs || '<empty>',
    });
  }
  let fallbackTail = '';
  if (full.length > 0) {
    if (emitted.length === 0) {
      fallbackTail = full;
    } else if (full.startsWith(emitted)) {
      fallbackTail = full.slice(emitted.length);
    }
  }
  if (fallbackTail.length > 0) {
    queue.push({
      type: 'text',
      data: { text: fallbackTail, isFinal: false },
      source: 'claude-code',
    });
  }
  const isSilentStopTurn =
    !msg.is_error &&
    !isRefusalStop &&
    !ctx.turn.interruptRequested &&
    !ctx.turn.sawCompactBoundary &&
    !isEmptyResponseTurn &&
    ctx.turn.uiEmittedText.length === 0 &&
    !ctx.turn.lastAssistantMsgHadSubstance &&
    fallbackTail.length === 0;
  if (isSilentStopTurn) {
    ctx.log.warn('SDK ◀ turn ended by silent stop (last assistant message had no content)', {
      model: currentModel,
      stopReason: msg.stop_reason ?? null,
      terminalReason: msg.terminal_reason,
      apiCalls: ctx.turn.apiCalls,
      toolUses: ctx.turn.toolUses,
      turnTextLen: ctx.turn.uiEmittedText.length,
      resultTextLen: full.length,
    });
  }
  if (isEmptyResponseTurn) {
    ctx.log.warn('SDK ◀ turn produced empty response (0 content, usage all zero)', {
      model: currentModel,
      apiCalls: ctx.turn.apiCalls,
      stopReason: msg.stop_reason,
      terminalReason: msg.terminal_reason,
    });
    queue.push({
      type: 'error',
      data: {
        message:
          '模型返回了空响应(本轮未产出任何文本、未调用工具,且用量为 0)。多见于模型网关在大上下文 / 高负载下短路返回空流,请重试。',
        isTerminal: true,
        reason: 'empty-response',
      },
      source: 'claude-code',
    });
    ctx.rt.lastResultUsageAggregate = aggregateBeforeThisResult;
    resetTurnState(ctx.turn);
    ctx.rt.mainRequestToolUseIds.clear();
    ctx.rt.pendingStreamingToolStarts.clear();
    resetClaudeGenerationTiming(ctx.rt.generation);
    ctx.onTurnEnd?.();
    return;
  }
  const leakedMarkupGuard =
    !msg.is_error &&
    !isRefusalStop &&
    !ctx.turn.interruptRequested &&
    !ctx.turn.sawCompactBoundary &&
    ctx.turn.toolUses === 0;
  let leakedMarkupBody = emitted + fallbackTail;
  let leakedToolMarkup = leakedMarkupGuard ? detectLeakedToolCallMarkup(leakedMarkupBody) : null;
  if (
    leakedMarkupGuard &&
    !leakedToolMarkup &&
    full.length > 0 &&
    fallbackTail.length === 0 &&
    full !== emitted
  ) {
    leakedToolMarkup = detectLeakedToolCallMarkup(full);
    if (leakedToolMarkup) leakedMarkupBody = full;
  }
  if (leakedToolMarkup) {
    ctx.log.warn('SDK ◀ turn leaked malformed tool-call markup as plain text', {
      category: leakedToolMarkup.category,
      textLength: leakedMarkupBody.length,
      toolUses: ctx.turn.toolUses,
      apiCalls: ctx.turn.apiCalls,
      model: currentModel,
    });
    queue.push({
      type: 'error',
      data: {
        message:
          '模型输出了格式错误的工具调用块,未能解析为结构化调用,本轮工具未执行,可重新发送重试。',
        isTerminal: true,
        reason: 'malformed-tool-markup',
      },
      source: 'claude-code',
    });
  }
  const unparsedStreamInterruptedTurn =
    !msg.is_error &&
    !isRefusalStop &&
    !ctx.turn.interruptRequested &&
    !ctx.turn.sawCompactBoundary &&
    ctx.turn.sawUnparsedToolInput === true &&
    ctx.turn.toolUses === 0 &&
    ctx.turn.uiEmittedText.length === 0 &&
    full.length === 0;
  if (unparsedStreamInterruptedTurn) {
    ctx.log.warn('SDK ◀ turn ended after unparsed tool input without output', {
      apiCalls: ctx.turn.apiCalls,
      stopReason: msg.stop_reason ?? null,
      terminalReason: msg.terminal_reason,
      model: currentModel,
    });
    queue.push({
      type: 'error',
      data: {
        message: '上游流在工具调用参数传输完成前中断，本轮未执行该工具，可重新发送重试。',
        isTerminal: true,
        reason: UPSTREAM_STREAM_INTERRUPTED_REASON,
      },
      source: 'claude-code',
    });
  }
  let modelAccessMessage: string | undefined;
  const pendingRefusalCategory =
    ctx.turn.pendingRefusal?.category ?? ctx.turn.pendingApiError?.refusalCategory;
  if (!msg.is_error && !ctx.turn.interruptRequested && isRefusalStop) {
    const rawResult = typeof msg.result === 'string' ? msg.result.trim() : '';
    const redactedRefusalResult = rawResult && isProviderSafetyRefusalError(rawResult)
      ? redactSensitiveText(rawResult)
      : '';
    const refusalMessage =
      ctx.turn.pendingApiError?.message ||
      redactedRefusalResult ||
      'The model provider blocked this response under its safety policy.';
    const refusalCategory =
      pendingRefusalCategory ??
      extractProviderSafetyRefusalCategory(rawResult) ??
      extractProviderSafetyRefusalCategory(ctx.turn.pendingApiError?.message ?? '');
    queue.push({
      type: 'error',
      data: {
        message: refusalMessage,
        ...(fallbackUnavailable ? {
          sdkError: ctx.turn.pendingApiError?.sdkError,
          errorStatus: fallbackStatus ?? ctx.turn.pendingApiError?.errorStatus,
        } : {}),
        isTerminal: true,
        reason: PROVIDER_SAFETY_REFUSAL_REASON,
        ...(refusalCategory ? { refusalCategory } : {}),
      },
      source: 'claude-code',
    });
  }
  if (sessionLoginMismatch && !ctx.turn.interruptRequested) {
    queue.push({
      type: 'error',
      data: {
        message: SESSION_LOGIN_MESSAGE,
        sdkError: 'invalid_request',
        reason: CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
        isTerminal: true,
      },
      source: 'claude-code',
      agentMeta: ctx.turn.pendingApiError?.agentMeta,
    });
  } else if (msg.is_error && !ctx.turn.interruptRequested) {
    const pendingApiError = ctx.turn.pendingApiError;
    const rawResult = typeof msg.result === 'string' ? msg.result.trim() : '';
    const resultSignals = extractNonSecretErrorSignals(rawResult);
    const errDetail = redactSensitiveText(rawResult);
    const errorStatus = fallbackStatus ?? resultSignals.errorStatus ?? pendingApiError?.errorStatus;
    const isSafetyRefusal =
      isRefusalStop ||
      pendingApiError?.safetyRefusal === true ||
      [rawResult, errDetail, pendingApiError?.message].some((candidate) =>
        Boolean(candidate && isProviderSafetyRefusalError(candidate)),
      );
    const refusalCategory = isSafetyRefusal
      ? (pendingRefusalCategory ??
          extractProviderSafetyRefusalCategory(rawResult) ??
          extractProviderSafetyRefusalCategory(pendingApiError?.message ?? ''))
      : undefined;
    const usageLimit =
      !isSafetyRefusal && (pendingApiError?.usageLimit === true || resultSignals.usageLimit);
    const period = ctx.nativeSubscription && !isSafetyRefusal && msg.terminal_reason === 'api_error'
      ? subscriptionLimitPeriod(rawResult) : undefined;
    const assistantPeriod = pendingApiError?.sdkError === 'rate_limit' && !pendingApiError.agentMeta?.parentUuid
      ? subscriptionLimitPeriod(pendingApiError.message) : undefined;
    const conflictingPeriods = period && assistantPeriod && period !== assistantPeriod;
    const reportedModel = pendingApiError?.agentMeta?.model;
    const retryRequestId = ctx.nativeSubscription && pendingApiError?.retryParentKey === CLAUDE_MAIN_USAGE_PARENT &&
      !pendingApiError.agentMeta ? openRequestId : undefined;
    const requestId = retryRequestId ?? (pendingApiError ? pendingApiError.agentMeta?.requestId : openRequestId);
    const request = typeof requestId === 'string' && requestId
      ? ctx.rt.usageSegmentIdByRequest.get(`${CLAUDE_MAIN_USAGE_PARENT}:${requestId}`)
      : undefined;
    const streamModel = request?.generation === ctx.turn.generation ? request.streamModel : undefined;
    const failedModel = typeof reportedModel === 'string' && reportedModel && reportedModel !== '<synthetic>'
      ? reportedModel : streamModel ?? currentModel;
    const childError = pendingApiError?.agentMeta?.parentUuid ||
      (pendingApiError?.retryParentKey && pendingApiError.retryParentKey !== CLAUDE_MAIN_USAGE_PARENT);
    const confirmedReset = period && !conflictingPeriods && !childError
      ? subscriptionResetForPeriod(ctx.turn.rejectedSubscriptionWindows, period, failedModel)
      : undefined;
    const cached = ctx.rt.rateLimitRejectedResetAtMs;
    const terminalText = rawResult || pendingApiError?.message || '';
    let resetAt = confirmedReset;
    if (!isSafetyRefusal && cached.size && !ctx.nativeSubscription) {
      resetAt = Math.max(...cached.values());
    } else if (ctx.nativeSubscription && !isSafetyRefusal && !conflictingPeriods && confirmedReset === undefined &&
        !childError) {
      if (period && (!pendingApiError || pendingApiError.sdkError === 'rate_limit')) {
        resetAt = subscriptionResetForPeriod(cached, period, failedModel);
      } else if (!period && pendingApiError?.sdkError === 'rate_limit' &&
          !/\b(?:too\s+many\s+requests|connection closed)\b/i.test(terminalText) && !isNetworkishErrorMessage(terminalText)) {
        if (assistantPeriod && (errorStatus !== 429 || msg.terminal_reason === 'api_error')) {
          resetAt = subscriptionResetForPeriod(cached, assistantPeriod, failedModel);
        } else if (!assistantPeriod && errorStatus !== 429 && cached.size === 1) {
          resetAt = subscriptionResetForPeriod(cached, cached.has('five_hour') ? 'five_hour' : 'weekly', failedModel);
        }
      }
    }
    const usageReset = resetAt === undefined ? {} : { usageResetAt: resetAt };
    const nowMs = Date.now();
    for (const [windowKey, resetAtMs] of ctx.rt.rateLimitRejectedResetAtMs) {
      if (resetAtMs <= nowMs) ctx.rt.rateLimitRejectedResetAtMs.delete(windowKey);
    }
    const errorMessage = pendingApiError?.agentMeta
      ? pendingApiError.message
      : errDetail || pendingApiError?.message;
    const modelAccessDenied = !isSafetyRefusal && (
      pendingApiError?.modelAccessDenied === true ||
      isModelAccessDenied(rawResult, errorStatus ?? undefined)
    );
    const modelAccessError = modelAccessDenied ? {
      reason: 'user_model_access_denied',
      sdkError: 'user_model_access_denied',
      errorStatus: 403,
      message: 'The upstream account cannot access this model. Select another model or check its access with the provider.',
    } : {};
    modelAccessMessage = modelAccessError.message;
    const combinedErrorText = [errorMessage, errDetail, pendingApiError?.message].filter(Boolean).join('\n');
    const isBridgePrematureMaxTokens = PREMATURE_MAX_TOKENS_ERROR_RE.test(combinedErrorText);
    const claudeMaxOutputMatch = CLAUDE_MAX_OUTPUT_TOKENS_ERROR_RE.exec(combinedErrorText);
    const isClaudeMaxOutputTokens = pendingApiError?.sdkError === 'max_output_tokens' || claudeMaxOutputMatch !== null;
    const reportedMaxOutputTokens = claudeMaxOutputMatch?.[1]
      ? Number.parseInt(claudeMaxOutputMatch[1], 10)
      : undefined;
    const lastMaxTokensStop = ctx.turn.lastRootMaxTokensStop;
    const observedOutputTokens = lastMaxTokensStop?.outputTokens ?? (
      typeof msg.usage?.output_tokens === 'number' && Number.isSafeInteger(msg.usage.output_tokens)
        ? msg.usage.output_tokens
        : undefined
    );
    const hasTinyPrematureOutput = lastMaxTokensStop !== undefined && (
      observedOutputTokens !== undefined && observedOutputTokens > 0
        ? observedOutputTokens <= PREMATURE_MAX_TOKENS_OUTPUT_CEILING
        : lastMaxTokensStop.thinkingChars <= PREMATURE_MAX_TOKENS_THINKING_CHAR_CEILING
    );
    const isPrematureMaxTokens =
      !isSafetyRefusal &&
      !isContextOverflowTurn &&
      !usageLimit &&
      !modelAccessDenied &&
      (
        isBridgePrematureMaxTokens || (
          isClaudeMaxOutputTokens &&
          lastMaxTokensStop !== undefined &&
          !lastMaxTokensStop.hadSubstance &&
          hasTinyPrematureOutput &&
          (reportedMaxOutputTokens === undefined || reportedMaxOutputTokens >= PREMATURE_MAX_TOKENS_MIN_REQUESTED)
        )
      );
    const isGenuineOutputLimit =
      !isSafetyRefusal &&
      !isContextOverflowTurn &&
      !usageLimit &&
      !modelAccessDenied &&
      !isPrematureMaxTokens &&
      isClaudeMaxOutputTokens;
    const prematureMaxTokensMessage = isPrematureMaxTokens && !isBridgePrematureMaxTokens && lastMaxTokensStop
      ? `Upstream model stopped prematurely with max_tokens after ${observedOutputTokens ?? 0} output token(s) without visible text or tool calls${reportedMaxOutputTokens !== undefined ? ` (requested max_tokens: ${reportedMaxOutputTokens})` : ''}. Try switching models or lowering reasoning effort.`
      : undefined;
    const classifiedReason = isSafetyRefusal
      ? {
          reason: PROVIDER_SAFETY_REFUSAL_REASON,
          ...(refusalCategory ? { refusalCategory } : {}),
        }
      : isContextOverflowTurn
        ? { reason: CONTEXT_OVERFLOW_REASON }
        : isCindyGatewayProxyTokenInvalidError({
              providerId: ctx.getProviderId?.() ?? null,
              message: combinedErrorText,
            })
          ? { reason: GATEWAY_PROXY_TOKEN_INVALID_REASON }
          : isPrematureMaxTokens
            ? {
                reason: PREMATURE_MAX_TOKENS_REASON,
                ...(prematureMaxTokensMessage ? { message: prematureMaxTokensMessage } : {}),
              }
            : isGenuineOutputLimit
              ? {
                  reason: 'output-limit',
                  ...(observedOutputTokens !== undefined && observedOutputTokens >= 1
                    ? { outputLimit: { outputTokens: observedOutputTokens } }
                    : {}),
                }
              : ctx.turn.sawUnparsedToolInput === true
                && !usageLimit
                && !modelAccessDenied
                ? { reason: UPSTREAM_STREAM_INTERRUPTED_REASON }
                : {};
    queue.push({
      type: 'error',
      data: confirmedReset !== undefined
        ? {
            message: errDetail || pendingApiError?.message || 'Claude subscription usage limit reached.',
            sdkError: 'rate_limit',
            isTerminal: true,
            usageLimit: true,
            ...usageReset,
          }
        : pendingApiError
        ? {
            message: errorMessage,
            sdkError: pendingApiError.sdkError,
            isTerminal: true,
            ...classifiedReason,
            ...(errorStatus !== undefined ? { errorStatus } : {}),
            ...(usageLimit ? { usageLimit: true } : {}),
            ...usageReset,
            ...(pendingApiError.retryAttempt !== undefined
              ? { retryAttempt: pendingApiError.retryAttempt }
              : {}),
            ...(pendingApiError.maxRetries !== undefined
              ? { maxRetries: pendingApiError.maxRetries }
              : {}),
            ...modelAccessError,
          }
        : errDetail
        ? {
            message: errDetail,
            isTerminal: true,
            ...classifiedReason,
            ...(errorStatus !== undefined ? { errorStatus } : {}),
            ...(usageLimit ? { usageLimit: true } : {}),
            ...usageReset,
            ...modelAccessError,
          }
        : isSafetyRefusal
        ? {
            message: 'The model provider blocked this response under its safety policy.',
            isTerminal: true,
            reason: PROVIDER_SAFETY_REFUSAL_REASON,
            ...(refusalCategory ? { refusalCategory } : {}),
          }
        : {
            message: '任务执行失败（模型未返回错误详情）。',
            isTerminal: true,
            ...('reason' in classifiedReason ? classifiedReason : { reason: 'turn-failed' }),
          },
      source: 'claude-code',
      ...(retryRequestId
        ? { agentMeta: { requestId: retryRequestId, ...(streamModel ? { model: streamModel } : {}) } }
        : pendingApiError?.agentMeta && !pendingApiError.agentMeta.parentUuid
          ? { agentMeta: pendingApiError.agentMeta }
          : {}),
    });
  }
  queue.push({
    type: 'status',
    data: {
      status: 'Done',
      ...claudeDoneUsageSnapshot(ctx.tracker, ctx.preserveUnmeasuredContext, attachLiveGeneration(endSnapshot, {
        tokenSpeed: liveGeneration.tokenSpeed.snapshot(),
        outputTokens: liveTurnOutput,
        durationMs: liveGeneration.outputDurationMs,
        openStartedAt: null,
        reliable: liveGeneration.reliable,
      })),
      isRunning: false,
    },
    source: 'claude-code',
  });
  const safeResult =
    typeof msg.result === 'string'
      ? {
          ...msg,
          result: msg.is_error
            ? modelAccessMessage ?? redactSensitiveText(msg.result)
            : isRefusalStop
              ? ''
              : stripInternalWebCitations(msg.result),
        }
      : msg;
  const settled = reconcileSettledProxyUsage(ctx, turnUsageSegments, usageSegmentsComplete, origins, msg.modelUsage);
  const mainSegments = ctx.turn.subagentTasks?.size === 1 && settled.usageSegments.some(s => s[CLAUDE_SUBAGENT_PROMPT_ESTIMATE])
    ? settled.usageSegments.filter(s => isMainUsageSegmentId(s.id)) : [];
  const mainUsageConfirmed = mainSegments.length > 0 && settled.usageSegments.length === mainSegments.length + 1 &&
    knownCacheBaseline && msg.usage?.input_tokens !== undefined && msg.usage.output_tokens !== undefined &&
    resultUsage?.cacheReadTokens !== undefined && resultUsage.cacheCreateTokens !== undefined && matchesResult(mainSegments);
  const resultWithUsageSegments = {
    ...safeResult,
    requestUsage: ctx.tracker.getRequestMetering(),
    ...settled,
    usageSegments: settled.usageSegments.map(segment => {
      const origin = segment.id ? origins.get(segment.id) : undefined;
      const includedInTurnTotal = segmentsMatchResult ? true : sdkOnlyTotal ? !origin : undefined;
      const tagged = tagClaudeUsageSegment(segment, ctx.turn, origin, includedInTurnTotal);
      const estimate = tagged[CLAUDE_SUBAGENT_PROMPT_ESTIMATE];
      if (estimate && mainUsageConfirmed && segment.id &&
          hasConfirmedChildTotal(ctx.turn, segment, origin?.parent ?? sdkParent(segment.id))) {
        tagged[CLAUDE_SUBAGENT_PROMPT_ESTIMATE] = { ...estimate, requestCoverageConfirmed: true };
      }
      return tagged;
    }),
    modelUsageCumulativeStartsAtZero: ctx.modelUsageCumulativeStartsAtZero?.() === true,
    ...(generationTrace ? { generationTrace } : {}),
  };
  const replyInterrupted = ctx.turn.interruptRequested
    && ctx.turn.interruptGeneration === ctx.turn.generation
    && (msg.is_error === true || msg.subtype === 'error_during_execution');
  const resultWithAssistantMessageId = ctx.turn.lastAssistantRequestId
    ? { ...resultWithUsageSegments, assistant_message_id: ctx.turn.lastAssistantRequestId }
    : resultWithUsageSegments;
  queue.push({
    type: 'done',
    data:
      isSilentStopTurn
        ? { ...resultWithAssistantMessageId, silentStop: true }
        : replyInterrupted
          ? { ...resultWithAssistantMessageId, replyInterrupted }
          : resultWithAssistantMessageId,
    source: 'claude-code',
  });
  resetTurnState(ctx.turn);
  ctx.rt.activeUsageSegmentByParent.clear();
  ctx.rt.activeUsageRequestedAtBySegment.clear();
  ctx.rt.usageSegmentIdByRequest.clear();
  ctx.rt.mainRequestToolUseIds.clear();
  ctx.rt.pendingStreamingToolStarts.clear();
  resetClaudeGenerationTiming(ctx.rt.generation);
  ctx.onTurnEnd?.();
}
