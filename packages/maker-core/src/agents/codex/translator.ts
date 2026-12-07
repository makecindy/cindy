import { nativeToolMediaFields, type NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
/**
 * Codex app-server v2 Notification → maker-core 语义 AgentEvent 翻译器。
 *
 * **完全重写** (路线 A): 输入从 SDK ThreadEvent 换成 app-server v2 Notification 系列;
 * 输出 AgentEvent shape 与 claude-code/translator.ts **保持完全一致**, renderer 零改动。
 *
 * 协议真值 (只读):
 *   - codex-rs/app-server-protocol/src/protocol/v2.rs ThreadItem 枚举 (line 6082)
 *     #[serde(tag = "type", rename_all = "camelCase")] → 字段是 camelCase, 变体 tag 是 camelCase
 *     (e.g. "agentMessage" 不是 "agent_message")
 *   - 与上一版 SDK ThreadEvent 的差异 (重要):
 *     1. Reasoning 不再是单个 text, 而是 summary: string[] + content: string[]
 *     2. CommandExecution 加了 cwd / commandActions / processId / durationMs
 *        (cwd / commandActions 透传进 tool_use input; processId / durationMs 暂不用)
 *     3. **没有 todo_list item** — Codex v2 协议级删除, 用 Plan { id, text } 兜底
 *     4. WebSearch 多了 action: WebSearchAction (Search/OpenPage/FindInPage)
 *
 * 不在本文件做的事 (与上一版一致, 由 index.ts 处理):
 *  - thread/started → sessionId emit (index.ts 持 sdkSessionId 闭包)
 *  - thread/tokenUsage/updated → ingest usage (index.ts 持 tracker)
 *  - turn/completed → status + done event (index.ts 持 tracker snapshot)
 *  - turn-start status 文案 / userName → index.ts 在 send() 入口 push
 */

import {
  extractNonSecretErrorSignals,
  extractProviderSafetyRefusalCategory,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import {
  stableInternalWebCitationBoundary,
  stableStandaloneModelStopTokenBoundary,
  stripInternalWebCitations,
} from '@cindy/maker-shared/internal-citation';
import { formatWaitDuration } from '@cindy/maker-shared/tool-use-descriptor';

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

// ── 共享 runtime 状态 ────────────────────────────────────────────────────────
//
// 跨多个 Notification 维持的累积态。语义和上一版一致,
// 但因为 reasoning text 现在是数组 join 出来的, reasoningTextLen 跟踪 join 后总长。

export interface CodexRuntimeState {
  /** Live collab identity only; never retain its prompt or agent output bodies. */
  collabToolItems: Map<string, CollabAgentToolCallItem>;
  /** Text since the last completed tool belongs to the current sampling request. */
  samplingSegments: Map<string, { threadId: string; turnId: string; attempt: number; itemIds: Set<string> }>;
  /** item.id → reasoning 第一次 emit 'start' 的时间 (Date.now ms)。 */
  reasoningStartedAt: Map<string, number>;
  /** item.id → reasoning 已 emit 文本字符长度 (上次 join 后总长)。 */
  reasoningTextLen: Map<string, number>;
  /** Reasoning can arrive as both incremental text and cumulative snapshots, in two representations. */
  reasoningSpeedParts: Map<string, {
    source: 'summary' | 'content';
    parts: Map<number, { deltaLength: number; measuredLength: number }>;
  }>;
  /** item.id → agentMessage 已 emit 文本字符长度(citation 归一化后的空间,见 handleAgentMessage)。 */
  itemTextLen: Map<string, number>;
  /** Live tok/s: the streamed answer, corrected by the usage each response reports. */
  tokenSpeed: CalibratedTokenSpeedMeter;
  /** Real output of the product turn so far, across native continuations; the meter's numerator. */
  speedOutputTokens: number;
  /** Output reported without a matching generation interval, for the displayed total only. */
  unpairedOutputTokens: number;
  /** False once output arrived while tools owned the turn: it has no generation time of its own. */
  generationSegmentComplete: boolean;
  /** Current model-active interval start; null while tools/approvals own the turn. */
  generationStartedAt: number | null;
  /** Tool/approval boundaries currently owning the turn. Generation resumes after all finish. */
  generationPendingToolIds: Set<string>;
  generationStreamItemIds: Set<string>;
  /** Sum of model-active intervals for the current turn, including TTFT and thinking. */
  generationDurationMs: number;
  /** Model time sampled with the latest accepted output usage. */
  generationOutputDurationMs: number;
  /** Native-turn output for speed, independent of the billing ledger lifecycle. */
  generationOutputTokens: number;
  generationTurnId: string | null;
  /**
   * Set once Codex has reported the end of a model response (`turn/moderationMetadata`):
   * from then on the clock runs from a response's first byte until that end, through
   * output that arrives whole such as a tool call, instead of stopping when its last
   * streamed item does. Never reset: it describes the app-server, not a turn.
   */
  responseEndSignals: boolean;
  /**
   * Provider-reported generation times not yet matched to a finished response, with the
   * tokens of that one response (the provider reports a running total).
   */
  pendingServerTimings: Array<{ turnId: string; tokens: number; samplingMs: number }>;
  /** The provider's running total last seen in this native turn; it restarts on a new scope. */
  serverTimingTotal: number;
  /** The newest finished response, for a generation time that arrives after its usage. */
  lastSettledResponse: { turnId: string; outputTokens: number; requestIndex: number } | null;
  /** False when a tool boundary is incomplete/out of order; unreliable TPS is omitted. */
  generationTimingReliable: boolean;
  /** Event-loop heartbeat while the model owns the turn; detects suspend/blocking gaps. */
  generationHeartbeatAt: number | null;
  generationHeartbeatTimer: ReturnType<typeof setInterval> | null;
  /** item.id → 已接受且可安全追加到 UI 的原始全文。 */
  itemRawText: Map<string, string>;
  /** Parsed raw prefix and the unresolved tail; never reparse generated Markdown as raw. */
  itemTextProgress: Map<string, { rawOffset: number; pending: string; fullScan: boolean }>;
  /** item.id → 专用 agentMessage delta 已对齐到的原始全文游标（可由快照补齐漏帧）。 */
  itemDeltaText: Map<string, string>;
  /** item.id → item/started 或 item/updated 最新原始全文快照。 */
  itemSnapshotText: Map<string, string>;
  itemMessagePhase: Map<string, 'commentary' | 'final_answer'>;
  /** 已经 emit 过 tool_use 的 item.id (避免 started + 第一次 updated 重复)。 */
  emittedToolUse: Set<string>;
  /** 尚未 emit 的 Web Search 候选输入，供跨 started/updated/completed 快照补全。 */
  pendingWebSearchInput: Map<string, WebSearchInput>;
  /** 已 emit 的 Web Search 输入，用于判断 completed 是否带来权威参数更新。 */
  emittedWebSearchInput: Map<string, WebSearchInput>;
  /** 已 emit 的 sleep 等待时长，用于判断 updated / completed 是否补齐或更新时长。 */
  emittedSleepDurationMs: Map<string, number | undefined>;
  /** Bounded fallback map of child threadId -> human subagent name for collab:* target resolution. */
  subagentNamesByThreadId: Map<string, string>;
  /** Bounded fallback set of currently active child threadIds for empty-receiver collab:wait calls. */
  activeSubagentThreadIds: Set<string>;
  /**
   * Auth retry-loop dedupe key (`<threadId>|<turnId>`)。daemon 撞 401 时
   * willRetry=true 通知会按 retry 频率 (~每秒) 持续发, 不 dedupe 会让
   * 下游 (makerChatStore case 'error' 走 refreshApiKeyFromServer / 结构化
   * error log / 频繁 banner surface) 全跟着触发风暴。turnStarted 时清,
   * 让下一个 turn 重新 emit 第一条 auth error。
   */
  lastAuthErrorKey: string | null;
  /** Dedupe uncounted retry notices until the root turn makes progress. */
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

/** A new user turn: the speed measurement starts over. */
export function resetCodexSpeed(rt: CodexRuntimeState): void {
  rt.tokenSpeed.reset();
  rt.speedOutputTokens = 0;
  rt.unpairedOutputTokens = 0;
}

/** The first live reading can be the last one before a tool takes over. */
export function codexUsageRefreshDue(
  rt: CodexRuntimeState, lastRefreshAt: number, hadLiveRate: boolean, now = Date.now(),
): boolean {
  return now - lastRefreshAt >= 500 || (!hadLiveRate && rt.generationTimingReliable && rt.tokenSpeed.hasLiveRate);
}

/** A paused meter still describes the already paired part of this turn. */
export function codexSpeedSnapshot(rt: CodexRuntimeState, now = Date.now()): TokenSpeedSnapshot | undefined {
  if (!rt.generationTimingReliable) return undefined;
  const speed = rt.tokenSpeed.snapshot(now);
  return speed && rt.unpairedOutputTokens > 0
    ? { ...speed, totalOutputTokens: speed.tokens + rt.unpairedOutputTokens }
    : speed;
}

/**
 * A response finished and reported its real output: pair it with the model time it
 * took, wait for the first byte included, and replace what the stream could only
 * estimate. Output that arrives while tools own the turn (code mode, background
 * tools) has no model time of its own: it stays out of the speed, and no speed is
 * attributed to it. The already paired average remains available.
 */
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
    // Whatever streamed meanwhile and the tool wait in between stay out of the next response.
    rt.tokenSpeed.discardRequest(now);
    return undefined;
  }
  rt.speedOutputTokens += last.outputTokens;
  // Timings arrive in response order; one names its response by that response's own tokens.
  // Earlier unmatched ones belong to responses already settled without them.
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

/**
 * A model response ended (Codex sends `turn/moderationMetadata` as the response
 * completes, before any tool it asked for runs): its generation time ends here,
 * not when its last streamed item did.
 */
export function noteCodexResponseEnded(rt: CodexRuntimeState, turnId: string, endedAt = Date.now()): void {
  if (rt.generationTurnId !== turnId) return;
  rt.responseEndSignals = true;
  rt.generationStreamItemIds.clear();
  rt.tokenSpeed.pause(endedAt);
}

const MAX_PENDING_SERVER_TIMINGS = 16;

/**
 * The provider's own generation time for one response (see app-server/response-timing.ts).
 * Usually it arrives before the response's usage and waits for it; when it arrives
 * after, it replaces the client's measurement of that response. Returns whether the
 * displayed speed changed.
 */
export function noteCodexResponseTiming(
  rt: CodexRuntimeState,
  timing: { turnId: string; sampledTokensTotal: number; samplingMs: number },
): boolean {
  if (!rt.generationTimingReliable || rt.generationTurnId !== timing.turnId) return false;
  // A total below the last one means the provider started counting again (a new connection or
  // retried response): this response's tokens are then the whole total.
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

/** Reset per-turn model-generation timing; turn wall-clock is tracked separately by the host. */
export function resetCodexGenerationTiming(rt: CodexRuntimeState, preserveSpeed = false): void {
  stopCodexGenerationHeartbeat(rt);
  rt.reasoningSpeedParts.clear();
  // A native continuation keeps measuring the same product turn.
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
    // Keep the interaction pair consistent, but omit TPS because the missing
    // turn-start boundary means TTFT/thinking before this pause is unknown.
    rt.generationTimingReliable = false;
  }
  if (!pauseId) {
    rt.generationTimingReliable = false;
    return;
  }
  if (rt.generationPendingToolIds.has(pauseId)) return;
  if (rt.generationPendingToolIds.size === 0) closeCodexGenerationInterval(rt, pausedAt);
  rt.generationPendingToolIds.add(pauseId);
  // Tool execution, approvals and answers the user owes are not generation time either.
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
// App-server v2 reports fileChange only after the patch is complete. With no
// matching start event it is an output notification, not a pairable timing
// boundary; handleFileChange still publishes its tool events below.
// contextCompaction may likewise arrive completion-only. Keeping it in the
// paired pause set makes that shape fail closed, while still excluding the
// compaction interval if a future app-server supplies both boundaries.

function noteCodexGenerationBoundary(
  rt: CodexRuntimeState,
  phase: ItemPhase,
  item: { id?: unknown; type?: unknown },
  notification: { turnId?: unknown },
): void {
  const turnId = notification.turnId;
  if (typeof turnId !== 'string') return;
  // App-server timestamps may originate on a remote SSH host whose wall clock
  // differs from the desktop. Keep every generation boundary in the local
  // receipt-time domain so interval subtraction never mixes remote clocks.
  // A separate event-loop heartbeat fails closed on suspend-sized local jumps.
  const receivedAt = Date.now();
  if (rt.generationTurnId !== turnId) {
    beginCodexGenerationTurn(rt, turnId, receivedAt);
    // The authoritative local turn-start boundary was not observed. Starting
    // at this item receipt would drop TTFT/thinking, so keep the state usable
    // for pause pairing but fail closed for TPS.
    rt.generationTimingReliable = false;
  }
  // The speed clock runs from the response's first streamed item, not from the request.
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
    // The model finished emitting this call; its execution is not generation time.
    pauseCodexGeneration(rt, turnId, pauseId, receivedAt);
    return;
  }
  if (phase !== 'completed') return;
  resumeCodexGeneration(rt, turnId, pauseId, receivedAt);
}

// ── 上下文 ────────────────────────────────────────────────────────────────────

interface TranslatorLog {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  debug(msg: string, ctx?: Record<string, unknown>): void;
}

export interface CodexTranslateContext {
  rt: CodexRuntimeState;
  log: TranslatorLog;
  /** Late tool results belong to an ended turn, not the foreground speed clock. */
  background?: boolean;
  /** Host denial paired by thread, turn and item; never inferred from empty output. */
  approvalDenialReason?: string;
  previousCompactionModelRejection?: CodexDownshiftModelRejection;
  /** A failed sample cannot remain the adapter's successful final-text fallback. */
  onSamplingAttemptFailed?: () => void;
  /** Non-terminal capacity retry signal observed on app-server `error` notification (`willRetry: true`). */
  onCapacityRetry?: (info: { errorStatus?: number; turnId?: string }) => void;
  /**
   * Maker Memory flush 观察器 — codex contextCompaction completed 时调,
   * controller 重置 fired 阈值 (compact 后 context 又有空间, 可重新触发)。
   * 缺省 = 不回调 (makerMemoryEnabled 关时 agent 不注入)。
   */
  onCompactBoundary?: () => void;
  /** Emit the item's status after its clock boundary and before its content events. */
  onItemBoundary?: () => void;
  compactTrigger?: 'auto' | 'manual';
  /**
   * 服务过载错误的重投接管钩子 (由 agent 层注入)。
   *
   * 返回进度 = agent 层已排好退避重投, 这条错误必须透成**非终止**状态并带上
   * 进度; 否则 UI 会先收口成失败再重投, 用户看到一次假失败闪烁。返回 null =
   * 没有重投预算或不满足重投条件, 按原路径当终止错误报。
   *
   * 分工原因: 能否重投只有 agent 层知道 (要看本 turn 有没有产出、预算还剩多少、
   * 会话是否已关), 而错误脱敏与 error 事件构造在 translator。缺省 = 不接管。
   */
  tryTakeOverOverload?: () => { attempt: number; maxAttempts: number } | null;
  /**
   * daemon 已耗尽内部 retry budget 的终态 429 接管钩子。agent 层负责严格分类、
   * turn 归属、产出守卫与预算；translator 只编码独立 reason / 进度契约。
   */
  tryTakeOverTerminalRateLimit?: () => {
    attempt: number;
    maxAttempts: number;
  } | null;
  /**
   * Resolve active or named subagents for parent-thread `collab:*` calls
   * (especially Codex V2 `wait_agent`, which arrives with `receiverThreadIds: []`).
   */
  resolveCollabTargets?: (
    tool: string,
    receiverThreadIds: readonly string[],
  ) => {
    targets: string[];
    targetCount: number;
    namesByThreadId?: ReadonlyMap<string, string>;
  };
}

// ── 主入口: 三个 item.* notification 的统一分发 ────────────────────────────────

type ItemPhase = 'started' | 'updated' | 'completed';
// Host-executed tool results prove the preceding response was accepted. Built-in
// search/image items can complete inside the still-open SSE response and do not.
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

/** Exact identities, never prose similarity or final_answer-only filtering (#6351). */
function failSamplingSegment(rt: CodexRuntimeState, threadId: string, turnId: string) {
  const segment = rt.samplingSegments.get(JSON.stringify([threadId, turnId]));
  if (!segment) return undefined;
  const agentMessageIds = [...segment.itemIds];
  segment.itemIds.clear();
  const attempt = segment.attempt++;
  return agentMessageIds.length ? { threadId, turnId, attempt, agentMessageIds } : undefined;
}

/** A stopped retry remains auditable; a successful turn never marks its last reply failed. */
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
    // Tool results prove earlier generation was accepted. Its commentary and
    // side effects must not be invalidated by a later sampling request failing.
    const key = JSON.stringify([notification.threadId, notification.turnId]);
    const accepted = ctx.rt.samplingSegments.get(key);
    if (accepted?.itemIds.size) {
      // Extend an existing result, rather than sending an extra status frame:
      // older clients interpret a status without isRunning as an idle boundary.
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
      // A usage report or tool start may arrive well after the last model byte.
      // Count any final text in this item before closing the last open stream.
      // Once Codex reports where a response ends, output after the last streamed item (a
      // tool call arrives whole) is still generation: the clock stops at that end instead.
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
    // 以下 v2 item 类型故意不消费 (无 UI 对应概念, 不是 bug):
    //   userMessage:  SDK echo 用户输入, claude-code translator 也只挑 tool_result 包装的
    //   hookPrompt:   codex 用户配置 hook 注入的 prompt, UI 不展示
    //   enteredReviewMode / exitedReviewMode: codex review 子模式开关, maker 端无 review 概念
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

/**
 * item/* 通知超过单行上限、正文已被宿主丢弃时的翻译收尾 (见 AppServerHost 的
 * ITEM_OMITTED_METHOD)。生成计时照常按 started / completed 暂停与恢复。completed 时,
 * started 已 emit 过 tool_use 的工具要配一个不含正文的 tool_result: 否则 Session 会一直
 * 把它算作在跑, 优雅停止卡在 waiting-for-safe-point。completion-only 的类型 (fileChange 等)
 * 从未 emit 过 tool_use, 不凭空补卡。按 item.id 记的翻译状态一并清掉。
 */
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
  // Same acceptance rule as translateItemNotification: a completed tool proves
  // the earlier sampling output was accepted, even when its body was omitted.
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

/**
 * auth 缺失 (401/Unauthorized/Missing bearer) 判定 — daemon 怎么 retry 也不可能
 * 自愈, 必须用户介入。收紧 pattern: 避开非 HTTP-auth 错误误伤 (eg. 工具执行报错
 * "Unauthorized file system access" 含 Unauthorized 字面但不是 401)。要求带
 * \b401\b 边界, 或 Missing bearer 精确短语 (OpenAI 401 message 标准措辞)。
 *
 * 从 translateErrorNotification 抽出成 export — codex/index.ts 的 retry 升级
 * 逻辑要排除这一类 (auth 缺失走自己「同步登录态」的等待式 UX, 不应被升级成
 * 终态 backend-unreachable)。
 */
export function isAuthMissingErrorMessage(message: string, errorStatus?: number): boolean {
  return errorStatus === 401 || /\b401\b|Missing bearer/i.test(message);
}

/**
 * auth 相关错误 (缺失 OR 无效) 的更宽判定 — translator 会把
 * authentication_error / authentication_failed / invalid_api_key /
 * api key not valid 这些 marker 同样推断成 errorStatus=401 走 auth UX
 * (translateErrorNotification 的 hasAuthErrorMarker)。retry-loop 升级判定
 * 必须排除同一集合, 否则这些真 auth 错误会被升级成「后端不可达」终态,
 * 抢走 auth 修复路径并误导排查方向 (review: PR #715 五轮审核 P1)。
 *
 * 与 isAuthMissingErrorMessage 的分工: Missing 版只认「没给凭证」
 * (401 / Missing bearer), 用于触发「同步登录态」等待式 UX; Related 版
 * 额外认「凭证无效」类 marker, 只用于「不要按网络不可达处理」的排除判断。
 */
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

export const CODEX_ACCOUNT_ACCESS_DENIED_REASON = 'account_access_denied';

/** Only traverse provider error envelopes, never arbitrary metadata or quoted prose. */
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
    // Promote only the bounded, redacted explanation. Transport details, sibling
    // fields and credentials must not enter persisted events or logs.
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

/** Both denials reuse the current-turn interrupt and exclude automatic replay. */
export function isCodexAccessRejectedError(
  error: CodexErrorInput | null | undefined,
  previousCompactionModelRejection?: CodexDownshiftModelRejection,
): boolean {
  return codexAccountAccessDenial(error) !== null
    || isCodexModelUnavailableError(error, previousCompactionModelRejection);
}

function hasModelRejection(text: string, status: number | undefined): boolean {
  // Native reconnect notifications flatten gateway JSON into this exact phrase.
  // It is a model denial only with 403, never evidence for a generic auth failure.
  if (status === 403 && /\buser not allowed to access model\b/i.test(text)) return true;
  if (status !== 403 && /\bThe '[^'\r\n]{1,128}' model is not supported when using Codex with a ChatGPT account\b/i.test(text)) return true;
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

/** Require an explicit model rejection. A generic reconnect or HTTP 404 is ambiguous. */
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
  // Bridges can wrap the body's code or omit it entirely. Only the matching
  // bridge receipt can refine those generic errors into a model denial.
  const wrappedBridgeError = /\bupstream_error\b|\bNative provider request failed \[phase=(?:adapter-event|stream-read); HTTP (?:400|403|404);/;
  if (previousCompactionModelRejection?.transport === 'bridge'
    && (wrappedBridgeError.test(message) || wrappedBridgeError.test(details))) return true;
  if (isAuthRelatedErrorMessage(message) || isAuthRelatedErrorMessage(details)) return false;
  return hasModelRejection(message, status) || hasModelRejection(details, status);
}

/**
 * ErrorNotification 与 turn/completed.turn.error 共用的结构化分类。
 * 默认只消费 Codex wire schema 的 message + codexErrorInfo；stderr 不参与判定。
 * 模型拒绝和远端 compact 密文 400 也识别 additionalDetails 中明确的错误信号。
 */
export function classifyCodexError(
  error: CodexErrorInput | null | undefined,
  previousCompactionModelRejection?: CodexDownshiftModelRejection,
): ClassifiedCodexError {
  const errorInfoTag = codexErrorInfoTag(error?.codexErrorInfo);
  const accountDenial = codexAccountAccessDenial(error);
  if (accountDenial) {
    // Keep the existing provider-explanation renderer and its actionable links.
    const message = JSON.stringify({ error: { code: 'ACCOUNT_SHARING_ACCESS_DENIED', message: accountDenial.message } });
    return {
      message, usageLimit: false, isCapacityError: false,
      reason: CODEX_ACCOUNT_ACCESS_DENIED_REASON,
      data: { message, reason: CODEX_ACCOUNT_ACCESS_DENIED_REASON, willRetry: false },
    };
  }
  if (isCodexModelUnavailableError(error, previousCompactionModelRejection)) {
    const reason = previousCompactionModelRejection ? CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON : CODEX_MODEL_UNAVAILABLE_REASON;
    const message = previousCompactionModelRejection
      ? '[CONTEXT_COMPACTION_MODEL_UNAVAILABLE] Context compaction failed during the switch because this connection cannot use the previous model.'
      : CODEX_MODEL_UNAVAILABLE_MESSAGE;
    return {
      message,
      ...(errorInfoTag !== undefined ? { errorInfoTag } : {}),
      usageLimit: false,
      isCapacityError: false,
      reason,
      data: {
        message,
        reason,
        ...(errorInfoTag !== undefined ? { codexErrorInfo: errorInfoTag } : {}),
      },
    };
  }
  const rawMessage = error?.message ?? 'codex error';
  const hasMissingBearer = /\bMissing bearer\b/i.test(rawMessage);
  const hasAuthErrorMarker =
    /\bauthentication_(?:error|failed)\b|\binvalid[\s_-]*api[\s_-]*key\b|\bapi key not valid\b/i.test(
      rawMessage,
    );
  // Preserve gateway diagnostics from native's typed transport errors. Do not
  // forward additionalDetails (URLs, response bodies or credentials), or promote
  // structured auth/quota/capacity signals into new retry/control decisions.
  const info = error?.codexErrorInfo;
  const httpInfo = info && typeof info === 'object' &&
    (errorInfoTag === 'httpConnectionFailed' || errorInfoTag === 'responseStreamConnectionFailed' ||
      errorInfoTag === 'responseStreamDisconnected' || errorInfoTag === 'responseTooManyFailedAttempts')
    ? Object.values(info)[0] as { httpStatusCode?: unknown } | undefined : undefined;
  const gatewayStatus = httpInfo?.httpStatusCode;
  const upstreamStatus = gatewayStatus === 502 || gatewayStatus === 503 || gatewayStatus === 504
    ? gatewayStatus : undefined;
  const safeMessage = redactSensitiveText(rawMessage);
  // message is also the existing persistence/older-consumer fallback; keep the
  // bounded status there, without changing reason or terminal/retry semantics.
  const message = upstreamStatus !== undefined && !new RegExp(`\\b${upstreamStatus}\\b`).test(safeMessage)
    ? `${safeMessage} (HTTP ${upstreamStatus})` : safeMessage;
  const signals = extractNonSecretErrorSignals(rawMessage);
  const errorStatus =
    signals.errorStatus ?? upstreamStatus ?? (hasMissingBearer || hasAuthErrorMarker ? 401 : undefined);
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
  // 过载文案常顺带一句 rate limit exceeded（如 Kimi 的 `rate limit exceeded: The
  // engine is currently overloaded`）。那是容量问题，不是账号用量上限：保留
  // usageLimit 会让续跑判定拒掉这一轮，也让限额自动继续误接管。
  const usageLimit = !isSafetyRefusal && signals.usageLimit && overload === null;
  const reason = isSafetyRefusal
    ? PROVIDER_SAFETY_REFUSAL_REASON
    : isCapacityError
      ? UPSTREAM_OVERLOAD_REASON
      : isRemoteCompactEncryptedContentError(compactClassifyText)
        ? REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON
        : errorInfoTag === 'contextWindowExceeded' || isContextOverflowErrorMessage(message)
          ? CONTEXT_OVERFLOW_REASON
          // Native Responses truncation has no dedicated CodexErrorInfo variant.
          // Match only its complete diagnostic, not rejected request parameters
          // or transport errors that happen to mention max_output_tokens.
          : rawMessage.trim() === 'Incomplete response returned, reason: max_output_tokens'
            ? 'output-limit'
          // Preserve a diagnosis that native only provided inside its exhausted
          // transport wrapper. This reason is presentation-only: upstream-overload
          // and errorStatus=529 also authorize host/goal retries. Do not promote
          // nested diagnostics into those control signals or expose the body.
          // Restrict this to the confirmed opaque stream wrapper; recognized
          // timeout/network messages retain their existing recovery policy.
          : rawMessage === 'stream disconnected before completion' && errorInfoTag === 'responseTooManyFailedAttempts' && gatewayStatus === 529
            && errorStatus === undefined && !usageLimit && !hasMissingBearer && !hasAuthErrorMarker
            ? 'UPSTREAM_OVERLOADED'
          // Codex Responses 客户端在收到 response.completed 等终态事件前遭遇提前闭流，
          // 或上游流内返回 `The request failed during streaming.` 终态失败事件。
          // 沿用展示专用 reason，不触发宿主自动续跑，且保留重试与智能路由瞬态切换语义；
          // 带 HTTP 状态码或限流/鉴权信号时留给原路径。
          : isStreamInterruptedErrorMessage(message)
            && errorStatus === undefined && !usageLimit && !hasMissingBearer && !hasAuthErrorMarker
            ? UPSTREAM_STREAM_INTERRUPTED_REASON
            : undefined;
  return {
    message,
    ...(errorStatus !== undefined ? { errorStatus } : {}),
    ...(errorInfoTag !== undefined ? { errorInfoTag } : {}),
    usageLimit,
    isCapacityError,
    ...(reason ? { reason } : {}),
    data: {
      message,
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(usageLimit ? { usageLimit: true } : {}),
      ...(errorInfoTag !== undefined ? { codexErrorInfo: errorInfoTag } : {}),
      ...(reason ? { reason } : {}),
      ...(refusalCategory ? { refusalCategory } : {}),
    },
  };
}

/** error notification (顶层非 item.*) → AgentEvent error。 */
export function translateErrorNotification(
  params: ErrorNotification['params'],
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const classified = classifyCodexError(params.error, ctx.previousCompactionModelRejection);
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
  // A missing login needs an actionable banner even while the daemon keeps retrying.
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
    // Codex 自带明确的有限重连进度时，每档都透出，让 UI 从 1/5 持续更新到 5/5。
    // 这是非终止状态：turn 仍由 app-server 继续，不结束也不另起一次不安全的请求重放。
    if (assistantAttemptFailure || parseReconnectAttemptMessage(safeMessage)) {
      queue.push({
        type: 'error',
        data: { ...safeErrorData, isTerminal: false, willRetry: true },
        source: 'codex',
      });
      return;
    }
    // The first uncounted retry is visible immediately. Give channel recovery the same
    // sustained-capacity signal it previously received on the second notification.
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
  // willRetry=true 且 auth 缺失: daemon 401 retry-loop 会按重试频率 (~每秒) 持续发,
  // 不 dedupe 会让下游 (makerChatStore case 'error' 走 refreshApiKeyFromServer +
  // 结构化 error log + banner surface) 全跟着触发风暴。按 threadId+turnId 做 per-turn
  // dedupe: 同 turn 内同样的 auth retry 只 emit 第一条; turnStarted 时 rt.lastAuthErrorKey
  // reset, 下一个 turn 可以再 emit 一次。willRetry=false 不 dedupe (本来就是一次性升级)。
  if (params.willRetry && isAuthMissing) {
    const key = `${params.threadId ?? ''}|${params.turnId ?? ''}`;
    if (ctx.rt.lastAuthErrorKey === key) {
      ctx.log.debug('codex auth retry-loop dropped (already surfaced this turn)', { message: safeMessage, threadId: params.threadId, turnId: params.turnId });
      return;
    }
    ctx.rt.lastAuthErrorKey = key;
  }
  // 服务过载 (`Selected model is at capacity`): OpenAI 侧不重试就把 turn 判死,
  // 由 agent 层接管退避重投。接管成功时透成非终止状态并带进度后缀, renderer
  // 显示"模型繁忙, 正在重试 (N/M)"; 预算耗尽或条件不满足 (本 turn 已有产出)
  // 时 tryTakeOverOverload 返回 null, 落回下面的终止错误路径。
  // 过载分类在函数入口已完成，避免同一判据在两处漂移。
  const overloadReason = isCapacityError ? { reason: UPSTREAM_OVERLOAD_REASON } : {};
  // safeErrorData retains the classifier's distinct overflow/compact reasons.
  // Both can trigger host rollover, but only overflow proves a token-limit failure.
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
  if (!params.willRetry && !isCapacityError) {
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

/**
 * Codex app-server currently writes `update_plan` to rollout as a response
 * function_call even when no `turn/plan/updated` notification is emitted.
 * This narrow fallback translates only that exact rollout item shape.
 */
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

// ── ThreadItem 局部类型 (字段最小集, 对齐 v2.rs) ────────────────────────────

interface AgentMessageItem {
  type: 'agentMessage';
  id: string;
  text: string;
  phase?: 'commentary' | 'final_answer';
}

interface ReasoningItem {
  type: 'reasoning';
  id: string;
  /** v2: summary 是数组 (每条独立段落), 对外 join 成单一文本流。 */
  summary?: string[];
  /** v2: content 是数组 (内部 reasoning, 通常 OpenAI 不返还原文)。 */
  content?: string[];
}

type CommandExecutionStatus = 'inProgress' | 'completed' | 'failed' | 'declined';

interface CommandExecutionItem {
  type: 'commandExecution';
  id: string;
  command: string;
  cwd?: string;
  status: CommandExecutionStatus;
  /**
   * codex 侧 parse_command 的确定性解析产物（read / listFiles / search /
   * unknown,管道命令拆多项）。原样透传进 tool_use input,供 maker-shared
   * `describeToolUse` 生成人话意图（issue #450）;本层不消费不加工。
   */
  commandActions?: unknown[];
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
}

function commandExecutionInput(item: CommandExecutionItem): CommandExecutionDisplayInput {
  const input = commandExecutionDisplayInput(item.command, item.cwd);
  // 引用透传,零拷贝零加工 —— 热路径上不增加任何处理成本(规则 10)。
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

// v2.rs ThreadItem::Plan { id, text } — EXPERIMENTAL "proposed plan item content"。
// 单条 step 文本, codex 不一定按 started/updated/completed 全发。started/updated 先把
// 当前计划推给 UI，completed 再补 full/result 让历史详情有最终文本。
interface PlanItem {
  type: 'plan';
  id: string;
  text: string;
}

// v2.rs ThreadItem::DynamicToolCall — codex 自己 router 的"动态注册工具"
//   namespace + tool 拼出 toolName; arguments 透传; completed 给 contentItems 拼 fullText。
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

// v2.rs ThreadItem::CollabAgentToolCall — codex 多 agent 协作 (spawn/sendInput/resume/wait/close)
//   tool enum 用 toolName 后缀; receiverThreadIds + agentsStates 进 input/result 透传给 UI 排查用。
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

// v2.rs ThreadItem::ImageView { id, path } — 模型读图 (本地绝对路径)。
interface ImageViewItem {
  type: 'imageView';
  id: string;
  path: string;
}

// v2.rs ThreadItem::Sleep { id, durationMs } — Codex clock.sleep 等待步骤。
interface SleepItem {
  type: 'sleep';
  id: string;
  durationMs?: number | null;
  duration_ms?: number | null;
}

// result may contain bare Base64 even when savedPath is also present (Codex 0.159.2).
interface ImageGenerationItem {
  type: 'imageGeneration';
  id: string;
  status: string;
  revisedPrompt?: string | null;
  result: string;
  savedPath?: string | null;
}

// v2.rs ThreadItem::ContextCompaction { id } — codex auto-compact 边界 (协议没给 token / duration)。
interface ContextCompactionItem {
  type: 'contextCompaction';
  id: string;
}

// ── agentMessage → text {isFinal} ───────────────────────────────────────────
// 专用 item/agentMessage/delta 出增量(isFinal=false),item.started / item.updated 的全文
// 快照作为兼容兜底并负责补齐漏帧,item.completed 出 final 全文校准。

/**
 * Codex 正文里的内部文件引用标记 `:codex-file-citation{path="..." ...}`——对用户
 * 是不可读的内部语法,归一化成行内代码的文件路径。没有 path 属性的畸形标记整个
 * 剥掉,不把内部语法漏给用户。
 */
// 属性区 = 「非引号非花括号字符 或 双引号串」的序列:双引号串内允许出现 { } ,
// 且支持反斜杠转义(\" 表示文件名里的引号)——路径含花括号 / 引号都不会让标记
// 匹配失败而把内部语法漏给用户。
const CODEX_FILE_CITATION_OPEN = ':codex-file-citation{';

/**
 * 路径包成 Markdown 行内代码:围栏取「比路径内最长反引号连跑多一个」的反引号数,
 * 路径以反引号开头/结尾时按 CommonMark 规则两侧补空格——路径自身含反引号也不会
 * 把 code span 撑破。
 */
function inlineCodePath(path: string): string {
  const longestRun = path.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
  const fence = '`'.repeat(longestRun + 1);
  // 补空格垫的两种情形:路径以反引号开头/结尾(隔开围栏),或首尾都是空格且非全空格
  // (CommonMark 渲染器对这种 code span 会各剥一个空格,不垫会把真实路径的首尾空白
  // 剥掉指向别的文件;单侧空格渲染器不剥,不垫)。
  const symmetricSpace = path.startsWith(' ') && path.endsWith(' ') && path.trim().length > 0;
  const pad = path.startsWith('`') || path.endsWith('`') || symmetricSpace ? ' ' : '';
  return `${fence}${pad}${path}${pad}${fence}`;
}

export function normalizeCodexFileCitations(text: string): string {
  if (!text.includes(CODEX_FILE_CITATION_OPEN)) return text;
  // Memoize (index, inQuote) states known not to reach a closing `}` so nested
  // malformed `:codex-file-citation{"` sequences cannot trigger quadratic rescans.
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

/**
 * 属性区取 path 值并解码。
 * - 属性名要求完整边界(串首或空白后的 `path=`):`display_path=` 这类「以 path 结尾」
 *   的别名不当作 path,也不遮蔽其后真正的 path 属性(review 反馈)。
 * - 只解 \" 与 \\ 两种转义——Windows 原生路径(C:\Users\...)里的反斜杠不是转义
 *   前缀,全量 \\(.) 反转义会把路径毁成 C:Users...(review 反馈)。
 * - UNC 前缀:开头**恰好两个**反斜杠视为原生 UNC 本体整体保留(\\server\share);
 *   更长的开头连跑(如转义形态 \\\\server)与其余位置按转义对解码,转义 UNC 解出
 *   恰好两个分隔符(review 反馈)。
 * - 取出后不做 trim——文件名首尾空白是路径的一部分,悄悄改写会指向另一个文件。
 */
function extractCitationPath(attrs: string): string | undefined {
  const raw = /(?:^|\s)path="((?:[^"\\]|\\.)*)"/.exec(attrs)?.[1];
  if (raw === undefined) return undefined;
  const nativeUnc = raw.startsWith('\\\\') && raw[2] !== '\\';
  const head = nativeUnc ? '\\\\' : '';
  const tail = (nativeUnc ? raw.slice(2) : raw).replace(/\\([\\"])/g, '$1');
  return head + tail;
}

// 闭合扫描的两种「未找到」:UNFINISHED = 扫描到文本末尾仍未闭合(可能是尚未写完、
// 会被后续 update 补全的截断尾巴);POISONED = 属性区出现裸 `{`,正则永不匹配,该
// 标记已确定畸形且追加文本也不会改变这一判定。
const CITATION_UNFINISHED = -1;
const CITATION_POISONED = -2;

/**
 * 属性区闭合 `}` 的位置(与 CODEX_FILE_CITATION_RE 同一口径:双引号串内的花括号
 * 不算边界);找不到时区分 CITATION_UNFINISHED 与 CITATION_POISONED。
 */
function findCitationClose(text: string, attrsStart: number): number {
  let inQuote = false;
  for (let i = attrsStart; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote && ch === '\\') {
      i += 1; // 引号串内的转义对(如 \")整体跳过,与正则同口径。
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

/**
 * 从左到右结构化扫描,返回第一个「扫描到文本末尾仍未闭合」的标记开头;没有 → -1。
 * 完整标记整体跳过——路径引号串里出现的 OPEN 字面量属于已消费标记的内部,不会被
 * 误认成新的开头(review 反馈:文件名本身含 `:codex-file-citation{` 时,按最后一个
 * 裸字面量定位会带着错误的引号状态把完整标记判成未完成)。裸 `{` 的畸形标记(正则
 * 永不匹配、追加文本也救不回来)原样透出:只跳过开头字面量继续扫,不吞它后面的正文。
 */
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

/**
 * 流式安全边界:全量文本尾部可能是一个尚未写完的 citation 标记(标记会被后续
 * update 补全),归一化后的文本对这段尾巴不是 append-only。返回可安全发出的原文
 * 前缀长度,未写完的尾巴按住等下一轮;completed 时全量补发,不丢内容。
 */
/**
 * final 文本统一口径(流式 completed 与历史 rollout 导入共用):先剥「扫描到文本
 * 末尾仍未闭合」的确定截断残尾(它之后没有正文可吞),再做 citation 归一化。
 * 契约:只做 raw→final 的**单次**转换(两个调用点都满足)。无标记文本原样返回,
 * 但展示形不承诺严格幂等——路径本身解码出完整标记字面量的极端文件名,二次处理
 * 会把生成的 code span 内容再替换;去重指纹因此不复用展示形,走独立的不动点
 * 规范形(见 localDb worker 的 canonicalizeCodexCitations)。
 */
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
      // A web opener inside file attributes, or a file opener inside an
      // opaque/partial web marker, makes the two transforms non-local.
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
  // AgentEvent.text 是只能追加的协议。快照和专用 delta 出现乱序或
  // 分叉时不能把另一个版本的尾巴拼进已发正文；completed 的全文会做终态校准。
  if (appendedText === undefined && !rawText.startsWith(previousRawText)) return;

  // itemTextLen 记录的是**归一化后已发出**的长度:citation 替换会改变文本长度,
  // diff 必须在归一化空间里做,不能混用原文长度。
  const prevLen = ctx.rt.itemTextLen.get(itemId) ?? 0;
  const progress = ctx.rt.itemTextProgress.get(itemId)
    ?? { rawOffset: 0, pending: '', fullScan: false };
  const newlyReceived = appendedText ?? rawText.slice(previousRawText.length);
  if (!ctx.background && ctx.rt.generationPendingToolIds.size === 0) {
    ctx.rt.tokenSpeed.recordDelta(newlyReceived);
  }
  progress.pending += newlyReceived;

  // File attributes and opaque web payloads may contain each other's syntax.
  // The legacy transforms can then rewrite an earlier prefix, so keep their
  // full-text semantics for these unusual mixed tails (including partial web opens).
  if (!progress.fullScan && hasOverlappingCitationSyntax(progress.pending)) {
    progress.fullScan = true;
  }
  // A committed prefix already contains real prose. The sentinel carries
  // that context through BOTH raw and normalized stop-token checks, so a
  // later literal <|eos|> is not mistaken for a standalone control message.
  const prefix = progress.rawOffset > 0 ? 'x' : '';
  let end = 0;
  let normalized = '';
  if (!progress.fullScan) {
    const pending = prefix + progress.pending;
    end = stableCitationBoundary(pending);
    normalized = normalizeCodexFileCitations(pending.slice(0, end));
    // Cutting at a partial file opener can expose a partial web opener BEFORE
    // that cut. Do not commit raw text that the subsequent web transform holds:
    // deleting a path-less citation later may join it into a complete web marker.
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
    // Before real prose appears, keep the complete raw prefix: stripping a
    // citation can expose a leading stop-token run or whitespace, and later
    // prose must still be able to release that original text.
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
    // 两个源分叉后锁定仍能延续已发前缀的专用 delta，不混拼快照尾巴。
    candidate = deltaText;
  } else if (snapshotText.startsWith(currentText)) {
    // 快照先到时同理锁定快照流；delta 追平后会自动恢复共识。
    candidate = snapshotText;
  }

  if (candidate !== undefined) emitAgentMessageProgress(itemId, candidate, queue, ctx);
}

/**
 * Codex 专用正文 delta。专用流与 item/updated 快照共用同一份已发长度，二者同时
 * 出现时不会重复；快照缺席时也能保持与 Claude Code / Pi 相同的实时正文契约。
 */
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
    // Proven append on the dedicated stream, including an empty started
    // snapshot, or a snapshot that cannot be ahead of it. Avoid scanning/flattening
    // the prefix we constructed ourselves. Ahead snapshots retain reconciliation.
    const rawText = previousDeltaText + params.delta;
    ctx.rt.itemDeltaText.set(params.itemId, rawText);
    emitAgentMessageProgress(params.itemId, rawText, queue, ctx, params.delta);
    return;
  }
  let rawText: string;
  if (currentText.length > previousDeltaText.length && currentText.startsWith(previousDeltaText)) {
    // 快照已经比 dedicated delta 游标超前：新 chunk 可能是延迟重放的补齐段，
    // 也可能是漏帧之后的真新文本。先消费与快照 gap 的重叠，再把剩余部分追加。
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
    // 既有契约:completed 只出 final 全文、不补 delta(desktop codexTranslator.test
    // 钉死 3 事件形状)。boundary 按住的尾段与「completed 才首次出现的文本」同一待遇:
    // 不进 delta 流,由 final 全文兜底(main 落库层 onAssistantTextEvent 的 isFinal
    // 分支以更长 final 覆盖 delta 累积,不丢内容)。
    // 输出被截断在标记中间(有明确的 open、永远等不到 close)时,把残尾剥掉——
    // 内部语法不该漏给用户;只剥「扫描到文本末尾仍未闭合」的确定截断残尾(它之后
    // 没有正文可吞),疑似前缀(不足完整 open 字面量)可能是真实正文,保留。
    // finalizeCodexCitationText 是与历史导入共用的统一口径。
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

// ── reasoning → thinking {stage} ─────────────────────────────────────────────
// v2 reasoning 是 { summary: string[], content: string[] } 两路文本数组。
// 对外当成单一文本流: 优先用 summary (OpenAI 实际填的字段), content 备选。
// summary.length=0 时整个 reasoning 不显示 (与 displayReasoning='off' 一致)。

function joinReasoningText(item: ReasoningItem): string {
  if (item.summary && item.summary.length > 0) return item.summary.join('\n\n');
  if (item.content && item.content.length > 0) return item.content.join('\n\n');
  return '';
}

// 不变式 (用户 A 决定): reasoning 全程无文本时, **不创建** thinking block —
// 不 emit start / delta / final 任何一项, renderer 也就不显示空卡片。
// reasoningStartedAt.has(item.id) 即等价于 "已 emit start", 用作"是否已建块"标志。

/** Measure each character once, even if a snapshot arrives ahead of its deltas.
 * Summary and raw text describe the same reasoning. Use the first representation
 * seen for the item and keep independent offsets for each of its parts. */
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
  // Consume overlaps even while paused so a later snapshot cannot charge tool output.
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
    if (text.length === 0) return; // 文本为空, 暂不建块, 等 delta / completed 真有内容再说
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

  // completed: 无内容且无前置 emit → 整段静默丢弃 (用户 A: 不显示空 thinking 卡片)
  const alreadyStarted = ctx.rt.reasoningStartedAt.has(item.id);
  if (text.length === 0 && !alreadyStarted) return;
  if (!alreadyStarted) ensureReasoningStarted(item.id, queue, ctx); // 文本只在 completed 才出 (罕见)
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

// ── reasoning delta 流 → thinking {stage:'delta'} ─────────────────────────────
// 三个 v2 notification 拆开消费 (item/started 不一定先到, delta 内部兜底 lazy-init
// 跟 claude-code translator handleStreamEvent thinking_delta 一样)。
//
// 累积语义 (server 端 v2.rs::ReasoningSummaryTextDeltaNotification 注释 + event_mapping.rs):
//   summaryPartAdded(idx=N)        → summary 数组里开第 N 段
//   summaryTextDelta(idx=N, txt)   → 追加 txt 到第 N 段
//   item/completed                 → emit thinking final 全文 (renderer 用全文 overwrite 校准)
//
// 我们这里的事件流:
//   summaryPartAdded(idx=0)          → 不发 (起始段, 不需要分隔符)
//   summaryPartAdded(idx>0)          → push thinking delta '\n\n' (段间分隔)
//   summaryTextDelta(_, delta)       → push thinking delta delta
//   textDelta(_, delta)              → 同 summaryTextDelta (raw 内容流)
//
// renderer (makerChatStore thinking case) 的行为:
//   delta = append, final = overwrite — 即便 delta 顺序乱了, final 全文也会校准。

/** delta 流的统一兜底: rt.reasoningStartedAt 没记过就 lazy-init + 发 thinking start。 */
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
  // idx=0: 起始段, 无前置内容也无分隔符 — no-op (不预建空块, 等首条 textDelta 才 lazy-emit start)
  if (params.summaryIndex === 0) return;
  // idx>0 段间分隔符: 仅在已有内容 (start 已 emit) 时才插, 否则跳过 (避免空块)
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

// ── commandExecution → tool_use + tool_result_full + tool_result ─────────────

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

  // completed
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
      // #3793:bwrap 沙箱初始化失败(命令从未执行)时追加宿主归因标注,
      // 模型不再盲目重试,用户在工具卡里能看到原因。健康与普通失败路径原样。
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

// ── mcpToolCall → tool_use + tool_result_full + tool_result ──────────────────

function handleMcpToolCall(
  phase: ItemPhase,
  item: McpToolCallItem,
  queue: AsyncQueue<AgentEvent>,
  ctx: CodexTranslateContext,
): void {
  const toolName = `mcp:${item.server}:${item.tool}`;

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

  // completed
  ctx.rt.emittedToolUse.delete(item.id);
  // MCP application failures retain result.content; only transport failures carry item.error.
  const isError = item.status === 'failed' || !!item.error;
  let fullText = '';
  if (item.error?.message) {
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

// ── webSearch → tool_use + tool_result_full + tool_result ────────────────────
// v2 的 legacy query 可能为空，真实动作优先在 action 中；归一成 query 供现有
// maker-shared / Desktop / Mobile 展示链路消费，同时保留 action 供展开详情核验。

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
  // 真实 action 优先级最高；在它到达前，保留最新的非空 legacy query 作为兜底。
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
    // started 的 legacy query 可能为空或只是占位符，updated 才补真实 action；
    // 延迟到 action 到达或 completed，避免旧参数先落库后无法无损更新。
    if (!actionDetail) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    return;
  }
  if (phase === 'updated') {
    if (ctx.rt.emittedToolUse.has(item.id) || !actionDetail) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    return;
  }

  // completed
  const toolUseEmitted = ctx.rt.emittedToolUse.has(item.id);
  const emittedInput = ctx.rt.emittedWebSearchInput.get(item.id);
  ctx.rt.emittedToolUse.delete(item.id);
  ctx.rt.pendingWebSearchInput.delete(item.id);
  ctx.rt.emittedWebSearchInput.delete(item.id);
  // 防御缺失 started/updated 的历史或异常事件序列，保持 tool_use → result 顺序。
  if (!toolUseEmitted) {
    // completed 仍无可展示参数时整条忽略，避免补发空白 tool_use 和孤立 result。
    if (!input.query) return;
    emitWebSearchToolUse(item, input, queue, ctx);
    ctx.rt.emittedToolUse.delete(item.id);
    ctx.rt.emittedWebSearchInput.delete(item.id);
  } else if (input.query && JSON.stringify(input) !== JSON.stringify(emittedInput)) {
    // started/updated 用于实时展示；completed 可能补充权威 URL、pattern 或修正后的
    // query。沿用同一 toolUseId 补发，由 Desktop 持久层与 renderer 原位更新。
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

// ── fileChange → tool_use + tool_result_full + tool_result ───────────────────
// v2 不流式 patch (吞掉了 outputDelta), 只在 completed 时一次性出。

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

// ── plan → tool_use(update_plan) + tool_result_full + tool_result ────────────
// v2 Plan item EXPERIMENTAL: { id, text } 单条提案文本。started/updated 也 emit
// update_plan，让 renderer 的计划卡片能实时出现；completed 补 tool_result 作为历史详情。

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

// ── dynamicToolCall → tool_use + tool_result_full + tool_result ──────────────
// 行为对齐 mcpToolCall: started 出 tool_use, updated 兜底, completed 拼 fullText。
// 区别: 工具名 dynamic:${namespace}:${tool}; contentItems 拼 fullText 时, inputImage 退化成
// "<image: url>" 占位 (image 主路径已经走 image event, 这里只为详情面板补全文本可读)。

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

  // completed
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

// ── collabAgentToolCall → tool_use + tool_result_full + tool_result ──────────
// codex 多 agent 协作 (spawn/sendInput/resume/wait/closeAgent)。
// toolName=collab:${tool}; input 透传 prompt / receivers / model / effort 让 UI 详情面板看到调度参数;
// completed 时把 agentsStates 压成线程状态摘要,避免子任务卡片展开后直接展示原始 JSON。
// 只有 spawn 类调用发 agent_task_update(子代理卡 + 持久 Subagent run 的来源);
// sendInput/resume/wait/close 是对别人子线程的控制,只留普通工具步骤。

/** spawn 类 collab 工具(`spawnAgent` / `spawn` 等)：真正诞生子线程的调用。 */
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
    // Codex can emit a provisional spawn item before validation has created a
    // child thread. If validation then fails (for example an unknown model),
    // 0.145 emits no matching terminal collab item. Publishing this empty-
    // receiver placeholder would therefore leave an inline card and durable
    // Subagent run stuck on running forever. Wait for a receiver-bearing
    // updated/completed snapshot, which is the first proof that a child exists.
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

  // completed
  // Some app-server versions omit item/started and send only the terminal
  // collab snapshot. Reconstruct the tool-use boundary before the result so
  // the late background item still has a renderer/persistence anchor.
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
  // 控制调用(wait / sendInput / resumeAgent / closeAgent)不是子代理的诞生:
  // 它们只调度别人已有的子线程,没有自己的卡片与持久 Subagent run。发成
  // agent_task_update 会让每轮等待都长出一张 "Subagent wait" 卡和一条后台任务
  // 行。控制调用只保留上面的 tool_use / tool_result 边界,按普通工具步骤展示。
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

// ── subAgentActivity → tool_use + agent_task_update(spawn 可见性) ───────────
// codex 0.145 multi-agent v2:spawn_agent 不发 collabAgentToolCall,只发瞬时
// SubAgentActivityItem(kind=started/interacted/interrupted,无完成事件——子代理
// 的等待与收口由后续 wait_agent 的 collab 卡承载)。不处理它,子代理启动在 UI
// 完全不可见(实测:探索型任务 spawn 3 个子代理,等待窗口内聊天流零卡片)。
// started 渲染成子代理卡并置 running:卡片本体与 Claude 子代理共用
// AgentTaskCard,后续 tokens / 工具调用数 / 耗时与终态由 codex/index.ts 消费子
// 线程 notification 后按同一 taskId 增量更新(见 descendantNotification)。
// interacted 是 followup/send 调用的伴生事件、interrupted 由 interrupt 调用自身
// 承载,均显式静默不再落 unhandled 告警。协议只给 id/kind/agentThreadId/
// agentPath,没有 prompt/model/effort(上游 main 已改为 spawn 直发
// collabAgentToolCall 富卡,vendored codex 升级后自动走上面
// handleCollabAgentToolCall,本函数届时按 id 去重自然让位)。

interface SubAgentActivityItem {
  type: 'subAgentActivity';
  id: string;
  kind: string;
  agentThreadId?: string;
  agentPath?: string;
  /** Newer Codex builds may include the selected child model on the activity. */
  model?: string;
  reasoningEffort?: string | null;
}

/**
 * 从 spawn 类 item 抽出「子线程 id → 子代理卡 taskId」的登记信息,双轨通用:
 * - V2(0.145):`subAgentActivity` kind=started,带 agentThreadId
 * - V1 与上游 main:`collabAgentToolCall` 的 spawn 工具,派发目标在 receiverThreadIds
 *
 * 放在 translator 是因为 item 形状知识归它所有;codex/index.ts 只消费结果,不再
 * 自己 narrow item 字段。返回 null = 不是 spawn(调用方直接忽略)。
 */
export function readCodexSubagentSpawnRegistration(item: unknown): {
  taskId: string;
  childThreadIds: string[];
  agentPath?: string;
  model?: string;
  /**
   * spawn **本身**收口为失败(V1 `collabAgentToolCall.status === 'failed'`)。
   * translator 此时已推过 failed 帧,聚合器据此不得再用快照(仍是 running)盖回去。
   * V2 的 subAgentActivity 没有 status 字段,恒为 undefined。
   */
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
    // 工具名两轨拼写不同(V1 spawnAgent / 上游 main spawn),都以 spawn 前缀判定。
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
  // 瞬时 item:started/completed phase 各到一次,按 item.id 去重只发一张卡;
  // completed 到达即清 Set(与 collab handler 同规——不清会随 spawn 次数无限增长)。
  if (ctx.rt.emittedToolUse.has(item.id)) {
    if (phase === 'completed') ctx.rt.emittedToolUse.delete(item.id);
    return;
  }
  // started phase 登记等 completed 清理;只收到 completed(防御)时无后续 phase,不登记。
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
  // fullText 只放结构化数据(agentPath 原文):用户可见的「已启动」句子由 renderer
  // 按 locale 组装(AgentTaskCard 以 result===input.name 识别本卡),translator 不
  // 合成任何语言的句子——否则英文回执会持久化进历史(review r3698558356)。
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
  // 卡片置 running:tool_result 已就地收口(不留悬空工具调用),而 AgentTaskCard 的
  // status 以 update 优先,子代理仍显示为运行中,直到子线程 turn 收口把它翻成终态。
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

// Native image reads are tool steps, with their preview inside the work group.
// Only completed items have usable media; emit the step once.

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

/**
 * Codex clock.sleep 等待步骤:started/updated 发出 tool_use 供 UI/任务胶囊展示当前正在等待，
 * 后续阶段若首次带出或更新 durationMs 则沿用同一 toolUseId 原位刷新，completed 补齐 tool_result 收口。
 */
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

// ── imageGeneration → image event (kind='generation') ────────────────────────
// Preserve bytes independently of savedPath: that path may belong to another computer.
// Decode/validate/store in the Host, outside the synchronous translator hot path.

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
    // Keep the historical path-only result shape, but never interpret Base64 as a path.
    else if (/^(?:[A-Za-z]:[\\/]|\.\.?[\\/])/.test(item.result)
      || /\.(?:png|jpe?g|gif|webp)$/i.test(item.result)) data.path ??= item.result;
    else data.data = item.result;
  }
  queue.push({ type: 'image', data, source: 'codex' });
}

// ── contextCompaction → compact_boundary ─────────────────────────────────────
// codex auto-compact 边界 — 协议只给 id, 没有 trigger / pre/post tokens / duration。
// 手动请求由 adapter 标记 trigger，其他字段由原生协议决定，缺省以 0 占位。
// 与 claude-code translator handleSystem (subtype=compact_boundary) 形状对齐。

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

// ── account/rateLimits/updated → 'account_usage' event ───────────────────────
// 账号级 notification, host 已做 fan-out + replay 到所有 active subscriber, 这里
// 直接把 params.rateLimits 作为 event.data 透传给 renderer。data shape 不立类型
// (跟 image / compact_boundary 一样 inline), renderer 端 useAccountUsage hook
// 按字段嗅探解析。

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
