import { markPiResponsesCompletion, type PiResponsesCompletion } from './responses-completion.js';
import { piToolMarkupProjection } from './tool-markup-projection.js';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { nativeToolMediaFields } from '@cindy/maker-shared/tool-process-media';
/**
 * pi RPC 事件 → AgentEvent 翻译层。
 *
 * 形状对齐 codex translator(renderer 通用消费):
 *  - text:     { text, isFinal }            delta 追加 / final 全文 overwrite
 *  - thinking: { stage, blockId, text, startedAt?, durationMs? }
 *  - tool_use: { toolUseId, toolName, input }
 *  - tool_result_full: { toolUseId, fullText, isError }
 *  - tool_result:      { summary, toolUseIds }
 *  - status:   { status, ...UsageSnapshot 展开, isRunning }
 *  - done:     { type: 'pi/agent_settled', requestUsage, ... }
 *
 * 文本策略:pi 一条 assistant 消息可含多个 text block(text→toolcall→text),
 * renderer 的 isFinal 语义是"整条消息全文 overwrite"——因此流式期间只发 delta,
 * message_end 时把该消息全部 text block 拼接发一次 isFinal:true 校准。
 */

import { randomUUID } from 'node:crypto';
import { modelRetryCounts } from '@cindy/maker-shared/agent-input-projection';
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
import {
  UPSTREAM_OVERLOAD_REASON,
  formatOverloadRetryMessage,
  parseOverloadError,
} from '../shared/overload-error.js';
import {
  CONTEXT_OVERFLOW_REASON,
  isContextOverflowErrorMessage,
  llamaContextSizeRejection,
} from '../shared/context-overflow-error.js';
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
  /** Pi-normalized reasoning usage, included in output. */
  reasoning?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
  /** 1-hour TTL prompt cache write subset when reported by the provider. */
  cacheWrite1h?: number;
  /** Anthropic bridge metadata: the tier accepted for this concrete request. */
  service_tier?: string;
}

interface PiUsageReceipt extends UsageSegment {
  recordedAt: number;
  unpriced?: boolean;
}

interface PiAssistantMessage {
  cindyCacheRecoveryHandled?: boolean;
  role: 'assistant';
  api?: string;
  content?: Array<Record<string, unknown>>;
  usage?: PiUsage;
  /** provider-reported duration when the runtime supplies one. */
  duration?: number;
  /** Pi v0.83 generation-start wall-clock timestamp (milliseconds). */
  timestamp?: number;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}

interface PiPendingAssistantError {
  message: string;
  sdkError: string;
  piCacheCompatibility?: import('./cache-compatibility.js').PiCacheCompatibility;
  errorStatus?: NonSecretErrorSignals['errorStatus'] | 400;
  usageLimit?: true;
  refusalCategory?: string;
  reason?:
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
  /** Latest known model for this Pi runtime (used by compaction receipts when result omits model). */
  currentModel?: string;
  /** Host-owned live tariff selector fallback when the provider response has no accepted tier. */
  getPriceVariant?: () => 'standard' | 'priority';
  resolveUsagePriceVariant?: StartSessionOptions['resolveUsagePriceVariant'];
  /** get_state 拿到的 contextWindow(模型切换时更新)。 */
  contextWindow: number;
  /** Applied compaction budget; separate from the native request capacity. */
  workingContextWindow?: number;
  /** turn 内累计 input+output;turn 结束 reset。 */
  turnTokens: number;
  /** 产品 turn 内 usage 累计；仅新 Host turn 重置，原生 retry 的 agent_start 保留。 */
  turnInput: number;
  turnOutput: number;
  turnReasoning: number | undefined;
  finalAssistantUsage: OutputLimitDetails | undefined;
  /**
   * 本 turn 里**父模型自己**上报的 output 累计(不含委派给子代理的用量)。
   * 子代理在工具执行期间跑,不属于父代理的生成,绝不能进 tokenSpeed 的 token 数。
   * agent_start 重置。
   */
  turnMainOutput: number;
  /**
   * 本 turn 里每一条 assistant message 是否都上报了完整的 output usage。
   * 只有全为 true 时,`turnMainOutput` 才是本 turn 的完整 output;
   * 任何一条 message 缺 output usage(错误/中断/未计费)都会置 false。
   * 缺 usage 的那部分 token 记在 `unreportedEstimatedOutput` 里,TPS 终值始终是
   * `turnMainOutput + unreportedEstimatedOutput`,所以本字段仅供诊断/上报使用。
   * agent_start 重置为 true。
   */
  turnMainOutputUsageComplete: boolean;
  /**
   * 本 turn 里**没有上报 output usage** 的那些 message 的流式估算增量之和。
   *
   * `turnMainOutput` 只覆盖上报了 usage 的 message；缺失 usage 的那几轮(错误/中断/未计费)
   * 只能靠流式估算记账。后续一条带 usage 的 message 校准时必须带上这份补偿,
   * 否则 `syncOutputTokens(turnMainOutput)` 会把那些已估算、确实生成过的 token 抹掉。
   * agent_start 重置为 0。
   */
  unreportedEstimatedOutput: number;
  /**
   * 计量器当前计数与已上报 usage 的对账锚点：上一条 message_end 结束时计量器里的
   * (已校准)token 数。下次 message_end 用它算出本条 message 的流式估算增量。
   * agent_start 重置为 0。
   */
  lastCalibratedTokens: number;
  turnCacheRead: number;
  turnCacheWrite: number;
  requestUsageTracker: RequestUsageTracker;
  turnUsageSegments: UsageSegment[];
  turnUsageSegmentsComplete: boolean;
  turnUsageSegmentSeq: number;
  /** Price variants latched by message_start until their matching message_end. */
  pendingPriceVariants: Array<'standard' | 'priority'>;
  turnSettled: boolean;
  /** Stable through native retries; receipts survive until the next Host turn. */
  usageSettlementId: string;
  usageReceipts: PiUsageReceipt[];
  usageReceiptCursor: number;
  /** 最后一次 API call 的 context 占用(input + cacheRead + cacheWrite)。 */
  contextTokens: number;
  /** 跨 turn 累计成本。 */
  costUsd: number;
  /** agent run 是否进行中(send 的 streamingBehavior 判定也用它)。 */
  isStreaming: boolean;
  /** agent_start 代际；主动停止只允许影响登记时所在的这一轮。 */
  turnGeneration: number;
  /** Host prompt 已发出、但对应 agent_start 尚未到达。 */
  pendingHostTurnStartToken: symbol | null;
  /** 当前 turn 内尚未被终态消费的 Host 主动停止请求。 */
  hostAbortRequestGeneration: number | null;
  hostAbortRequestTokens: Set<symbol>;
  /** Runtime-local namespace: persisted thinking IDs must not collide after context recreation. */
  thinkingIdPrefix: string;
  /** thinking 块序号(blockId 生成)。 */
  thinkingSeq: number;
  /** contentIndex → 当前消息内的 thinking block 状态。 */
  thinkingBlocks: Map<number, PiThinkingBlock>;
  /**
   * contentIndex → 停止符控制暂存。text_delta 可能把 `<|eos|>` 拆开或连写，
   * 必须按本块判定，不能和别的 text block 共用。
   */
  streamStopTokenByIndex: Map<number, StandaloneStopTokenHold>;
  /**
   * 本 turn 最后一条 assistant 回复全文（正常 stop 即使无文字也覆盖；agent_start 重置）。
   * 用于 agent_settled 的 done.data.result —— 与 CC/Codex 对齐:register.ts 的
   * will-assistant-message 出口钩子与 Orca worker 终态 finalText 都读 done.data.result,
   * 不带上就会对 Pi 静默跳过这些钩子(codex review P1)。
   */
  finalAssistantText: string;
  /** Latest assistant stop reason for classifying the settled turn outcome. */
  finalAssistantStopReason: string | null;
  /** Narrow close-time evidence, independent of native agent_settled. */
  replyPhase: 'delivered' | 'agent-ended' | 'threshold-compaction' | null;
  /**
   * Pi 会先用 message_end(stopReason=error) 报 provider 错误，之后仍可能自动重试。
   * 暂存到 agent_settled 再终态上报，避免一次可恢复错误提前收口整个 turn。
   */
  pendingAssistantError: PiPendingAssistantError | null;
  /**
   * A terminal provider error already emitted (currently exhausted native
   * auto-retry). It must not become a silent stop or a second RPC-loss error.
   */
  terminalAssistantErrorEmitted: boolean;
  /** 整轮 wall-clock 起点；只用于诊断，不参与 TPS。 */
  turnWallClockStartedAt: number;
  /** Live tok/s shown in the status bar: the stream, corrected by each message's reported usage. */
  tokenSpeed: CalibratedTokenSpeedMeter;
  /** Last running status text, reused by speed-only refreshes. */
  lastRunningStatus: string;
  /**
   * send 入口推的 turn-start 昵称短语是否还占着状态条。
   *
   * 该短语负责覆盖「按下发送 → pi 首个事件」的空白期; 首个真正的阶段事件(思考/生成/工具)
   * 才换掉它, `agent_start` 这类仅表示运行开始的帧不该把昵称杀掉。
   */
  turnStartPhraseActive: boolean;
  /** 上一次进行中推送的墙钟时刻, 用于阶段最短驻留。 */
  lastStatusPushAt: number;
  /**
   * 当前 assistant 消息已推过的阶段。
   *
   * 流式 delta 每帧都会进来, 靠它保证同一阶段只推一次; 工具开始时重置, 下一条消息
   * 重新判定思考/正文。
   */
  streamPhase: 'thinking' | 'generating' | null;
  /** 驻留窗内被推迟的阶段文案; 窗口结束后补发。 */
  deferredStatusText: string | null;
  deferredStatusTimer: ReturnType<typeof setTimeout> | null;
  /** 进行中工具各自占用的状态文案: 结束后才能判断它是否还能再出现。 */
  activeToolStatusById: Map<string, string>;
  generationDurationMs: number;
  /** Open generation interval start; 0 while tools/user waits own the turn. */
  generationOpenAt: number;
  /** False when any reported output lacks compatible parent generation timing. */
  generationTimingReliable: boolean;
  generationHeartbeatAt: number;
  generationHeartbeatTimer: ReturnType<typeof setInterval> | null;
  generationHeartbeatReliable: boolean;
  /**
   * 每个子代理调用(taskId)最近一次上报的**累计**委派用量。进度帧报累计值,这里存上次值
   * 用来算增量,避免同一批用量被反复加进 turn 记账。与其它 turn 计数器同点(agent_start)清空。
   */
  delegatedUsage: Map<string, PiSubagentUsage>;
  delegatedUsageSegmentIds: Set<string>;
  delegatedUsageIncompleteTaskIds: Set<string>;
  /**
   * Tool calls explicitly identified as Cindy's PI Subagent extension.
   *
   * Preserve the display title across the start/update/end event split so the
   * terminal update remains self-describing even for consumers that do not
   * reduce it into the preceding live-card state.
   */
  subagentToolCalls: Map<string, AgentTaskUpdateEventData>;
  /** Optional rewrite for ctx_doctor tool result text (Cindy-managed package paths). */
  rewriteToolResultText?: (text: string) => string;
  /** toolCallId → toolName for the in-flight Pi tool, so end events can gate rewrites. */
  toolNamesByCallId: Map<string, string>;
  pendingWorkerDispatches: Set<string>;
  workerDispatched: boolean;
  /** Ownership and model observed when Pi starts the compaction request. */
  activeCompaction: { generation: number; background: boolean; model?: string } | null;
}

const OPENAI_RESPONSES_APIS = new Set([
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
]);

/**
 * Pi routes both full-stream reasoning models (Gemini / DeepSeek / Qwen / GLM)
 * and bursty summary models (Claude / OpenAI Responses). Keep summary sampling
 * explicit by model/API rather than inferring it from constructor defaults.
 */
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
  ctx.tokenSpeed.setSummarizedThinking(isPiSummarizedThinkingModel(model, api));
}

/** pi 自己的默认进行中文案; 状态条回退与恢复 lastRunningStatus 都以它为基线。 */
export const PI_DEFAULT_RUNNING_STATUS = 'Working…';

/**
 * 分阶段进行中文案 —— 与 Claude Code / Codex 完全同一套措辞。
 *
 * 桌面文案层 (localizeAgentStatus 的 STATUS_KEYS)、状态动画、移动端与通知都只认这套词;
 * pi 以前无论思考、生成还是改文件都只推 `Working…`, 于是 pi 用户整轮只看得到泛化的
 * 「正在工作…」。这里补齐词汇表, 让三套 harness 的状态条读起来一致。
 */
const PI_STATUS_THINKING = 'Thinking...';
const PI_STATUS_GENERATING = 'Generating...';
const PI_STATUS_EDITING_FILES = 'Editing files...';
const PI_STATUS_SEARCHING_WEB = 'Searching web...';
const PI_STATUS_GENERATING_IMAGE = 'Generating image...';
const PI_STATUS_SPAWNING_AGENT = 'Spawning agent...';
const PI_STATUS_COMPACTING = 'Compacting...';

/**
 * 阶段最短驻留: 思考→正文的切换常在几十毫秒内发生, 不加下限会让文案在动画浮现到一半
 * 时被改写, 看起来是闪烁。低于下限的切换不推送, 下一个流式 delta 会自然补上。
 */
const PI_STATUS_MIN_DWELL_MS = 300;

/** 归入「正在编辑文件」的工具名(pi 内置工具全是小写)。 */
const PI_EDIT_FILE_TOOLS = new Set(['write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'applypatch']);

/** 归入「正在搜索网页」的工具名。本地 grep/glob 不算联网检索, 不在名单里。 */
const PI_WEB_TOOLS = new Set(['web_fetch', 'web_search', 'webfetch', 'websearch', 'fetch', 'search']);

/** 归入「正在生成图片」的工具名。 */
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
    turnSettled: false,
    usageSettlementId: randomUUID(),
    usageReceipts: [],
    usageReceiptCursor: 0,
    contextTokens: 0,
    costUsd: 0,
    isStreaming: false,
    turnGeneration: 0,
    pendingHostTurnStartToken: null,
    hostAbortRequestGeneration: null,
    hostAbortRequestTokens: new Set(),
    thinkingIdPrefix: `pi-think-${randomUUID()}`,
    thinkingSeq: 0,
    thinkingBlocks: new Map(),
    streamStopTokenByIndex: new Map(),
    finalAssistantText: '',
    finalAssistantStopReason: null,
    replyPhase: null,
    turnWallClockStartedAt: 0,
    // Pi routes both verbatim-thinking and summary-thinking models: configure explicitly
    // from the active model/API, defaulting to verbatim when none is supplied.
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
    pendingWorkerDispatches: new Set(),
    workerDispatched: false,
    pendingAssistantError: null,
    terminalAssistantErrorEmitted: false,
    activeCompaction: null,
  };
}

export type PiHostAbortRequestToken = symbol;
export type PiHostTurnStartToken = symbol;

/** 在 prompt RPC 发出前登记其尚未到达的 agent_start。 */
export function markPiHostTurnStartPending(ctx: PiTranslateContext): PiHostTurnStartToken {
  const token = Symbol('pi-host-turn-start');
  ctx.pendingHostTurnStartToken = token;
  return token;
}

/** 明确得知 prompt 未启动时，只撤销对应的待开始标记。 */
export function rollbackPiHostTurnStart(
  ctx: PiTranslateContext,
  token: PiHostTurnStartToken,
): void {
  if (ctx.pendingHostTurnStartToken !== token) return;
  ctx.pendingHostTurnStartToken = null;
  // A stop requested before agent_start targets the pending generation. If the
  // matching prompt is later rejected, that generation never exists, so its
  // accepted stop must not be inherited by the next real turn.
  if (ctx.hostAbortRequestGeneration === ctx.turnGeneration + 1) {
    clearPiHostAbortRequests(ctx);
  }
}

/**
 * 在 abort RPC 发出前登记 Host 主动停止，避免 Pi 的 aborted 终态先于 RPC 回执到达。
 * token 让并发或迟到的失败回滚只能撤销自己的请求，不能清掉更新的一次停止。
 */
export function markPiHostAbortRequested(ctx: PiTranslateContext): PiHostAbortRequestToken {
  const targetGeneration = !ctx.isStreaming && ctx.pendingHostTurnStartToken !== null
    ? ctx.turnGeneration + 1
    : ctx.turnGeneration;
  if (ctx.hostAbortRequestGeneration !== targetGeneration) {
    ctx.hostAbortRequestTokens.clear();
    ctx.hostAbortRequestGeneration = targetGeneration;
  }
  const token = Symbol('pi-host-abort-request');
  ctx.hostAbortRequestTokens.add(token);
  return token;
}

/** Abort RPC 未被接受时回滚对应请求，防止旧标记吞掉后续真实断流。 */
export function rollbackPiHostAbortRequest(
  ctx: PiTranslateContext,
  token: PiHostAbortRequestToken,
): void {
  ctx.hostAbortRequestTokens.delete(token);
  if (ctx.hostAbortRequestTokens.size === 0) ctx.hostAbortRequestGeneration = null;
}

export function isCurrentTurnHostAbortRequested(
  ctx: PiTranslateContext,
  includePendingTurn = false,
): boolean {
  // Native frames classify the started generation. Executor loss can also
  // terminate an idle pending prompt whose agent_start will never arrive.
  return ctx.hostAbortRequestTokens.size > 0 && (
    ctx.hostAbortRequestGeneration === ctx.turnGeneration ||
    (includePendingTurn && !ctx.isStreaming && ctx.pendingHostTurnStartToken !== null &&
      ctx.hostAbortRequestGeneration === ctx.turnGeneration + 1)
  );
}

function clearPiHostAbortRequests(ctx: PiTranslateContext): void {
  ctx.hostAbortRequestTokens.clear();
  ctx.hostAbortRequestGeneration = null;
}

const PI_GENERATION_HEARTBEAT_MS = 5_000;
const PI_GENERATION_SUSPEND_GAP_MS = 30_000;

function stopPiGenerationHeartbeat(ctx: PiTranslateContext): void {
  if (ctx.generationHeartbeatTimer !== null) clearInterval(ctx.generationHeartbeatTimer);
  ctx.generationHeartbeatTimer = null;
  ctx.generationHeartbeatAt = 0;
  ctx.generationOpenAt = 0;
}

/** Release a completed native run before publishing its product terminal. */
function settlePiRun(ctx: PiTranslateContext): void {
  ctx.turnSettled = true;
  ctx.isStreaming = false;
  ctx.pendingPriceVariants = [];
  ctx.tokenSpeed.stop(ctx.turnMainOutput + ctx.unreportedEstimatedOutput);
  stopPiGenerationHeartbeat(ctx);
  clearDeferredPhaseStatus(ctx);
  ctx.activeToolStatusById.clear();
  // 本轮锁存的文案不能带进下一轮: 自动、定时与派单入口不会经过 send() 推送昵称短语,
  // 残留的 latch 会让下一轮首个阶段跳过驻留窗, message_start 还会把上一轮的短语
  // 当成当前状态重新推出去。
  ctx.turnStartPhraseActive = false;
  ctx.streamPhase = null;
  ctx.lastRunningStatus = PI_DEFAULT_RUNNING_STATUS;
}

/** Release translator-owned resources when a Pi session ends outside a normal turn boundary. */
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
  ctx.pendingWorkerDispatches.clear();
  ctx.workerDispatched = false;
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
      // Pi reports output only at message_end, alongside the closed duration.
      durationMs: ctx.generationDurationMs,
      openStartedAt: ctx.generationOpenAt > 0 ? ctx.generationOpenAt : null,
      reliable: ctx.generationTimingReliable && ctx.generationHeartbeatReliable,
    },
  );
}

/**
 * send() 入口的 turn-start 状态文案: 与 Claude Code / Codex 共用 shared 短语池。
 *
 * 必须走 pushStatus 而不是直接 queue.push: `lastRunningStatus` 跟着变成这条文案,
 * 交互回答 / 流中断恢复等位置会把 lastRunningStatus 重新推回状态条 (见 translatePiEvent),
 * 中途改回 'Working…' 会让 UI 在同一轮里闪回默认文案。
 */
export function pushPiTurnStartStatus(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
  text: string,
): void {
  // 快照口径与 claude-code / codex 的 turn-start 一致: 本轮累计归零, 只带跨轮保留的
  // 上下文占用与累计花费。send() 时 pi 还没收到 agent_start, ctx 里仍是上一轮的数字
  // 与已经结束的生成计时, 直接透出去会让状态条先显示上一轮的用量再闪回 0。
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

/**
 * 轮次在派发阶段就被明确拒收时把状态条收回。
 *
 * lastRunningStatus 必须一起回落到 pi 的默认文案: 否则后续任何一次恢复推送
 * (交互回答、流中断重发)都会把已经作废的昵称短语重新推回状态条。
 */
export function pushPiTurnStartReset(
  queue: AsyncQueue<AgentEvent>,
  ctx: PiTranslateContext,
): void {
  ctx.lastRunningStatus = PI_DEFAULT_RUNNING_STATUS;
  ctx.turnStartPhraseActive = false;
  pushStatus(queue, ctx, 'Done', false);
}

/**
 * 推一个阶段文案(思考中 / 生成中 / 具体工具)。
 *
 * 两道防抖缺一不可: 同名文案重复推会把状态条刷成洪水, 阶段切换无下限则会在动画
 * 浮现到一半时被改写, 看起来像闪烁。
 */
/** 丢掉排队中的阶段文案: 阶段已被新文案顶替, 或整轮结束, 它都不该再出现。 */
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
  // turn-start 昵称短语不被驻留下限拦: 它本来就只该占住空白期。
  if (!ctx.turnStartPhraseActive) {
    const elapsed = Date.now() - ctx.lastStatusPushAt;
    if (elapsed < PI_STATUS_MIN_DWELL_MS) {
      // 被驻留窗拦下的切换不能直接丢: 调用方已经把阶段状态机推进了, 同一阶段的后续
      // delta 不会再触发推送, 丢掉就等于整段停在旧文案上(例如思考一闪而过之后, 十秒
      // 的正文仍在显示「正在思考…」)。推迟到窗口结束再补发。
      scheduleDeferredPhaseStatus(queue, ctx, text, PI_STATUS_MIN_DWELL_MS - elapsed);
      return;
    }
  }
  clearDeferredPhaseStatus(ctx);
  ctx.turnStartPhraseActive = false;
  ctx.lastStatusPushAt = Date.now();
  pushStatus(queue, ctx, text, true);
}

/** 把 pi 的工具名翻成阶段文案(与 Claude Code / Codex 同一套措辞); 无法归类时保留工具名。 */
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
    /** Overrides the live snapshot; used where the caller must not leak the prior turn's counters. */
    snapshot?: UsageSnapshot;
  },
): void {
  if (isRunning) ctx.lastRunningStatus = text;
  // 整轮已收口, 排队中的阶段文案不得在结束后把状态条重新点亮。
  else clearDeferredPhaseStatus(ctx);
  queue.push({
    type: 'status',
    data: {
      status: text, ...(extras?.snapshot ?? usageSnapshotOf(ctx)), isRunning,
      ...(extras?.contextSnapshotAuthoritative ? { contextSnapshotAuthoritative: true } : {}),
    },
    source: 'pi',
    ...(extras?.turnScope ? { turnScope: extras.turnScope } : {}),
  });
}

function applyUsage(
  ctx: PiTranslateContext,
  usage: PiUsage | undefined,
  model?: string,
  priceVariant?: 'standard' | 'priority',
): void {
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
  // Pi 给被打断的请求收尾时会补一条全 0 usage 的 aborted 消息(用户点 Stop)。
  // 全 0 不是「上下文变成 0」, 不能覆盖上一次真实占用 —— 否则 Stop 后圆环归 0,
  // 并把 0 当作 turn-end 快照落库。
  const requestContextTokens = input + cacheRead + cacheWrite;
  if (requestContextTokens > 0) ctx.contextTokens = requestContextTokens;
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
  });
  ctx.usageReceipts.push({ ...ctx.turnUsageSegments.at(-1)!, recordedAt: Date.now() });
}

/** Pure snapshot: reading it never consumes usage, so Host teardown can retry. */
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

/**
 * 把子代理(委派)的用量并进本 turn 的记账。
 *
 * 进度帧报的是**累计**值(丢一帧不该让那段用量永久消失),所以这里按 taskId 记住上次值、
 * 只加增量。回退的累计值(理论上不该出现)按 0 处理,绝不产生负增量。
 *
 * 刻意**不动 `ctx.contextTokens`**:那是"最后一次 API 调用占了多少上下文",而子代理有它
 * 自己独立的上下文窗口 —— 混进来会让父会话的上下文占用条读数虚高。
 */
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
      ctx.turnUsageSegments.push({
        id: `pi-child:${identity}`,
        ...(segment.model ? { model: segment.model } : {}),
        inputTokens: segment.input,
        outputTokens: segment.output,
        cacheReadTokens: segment.cacheRead,
        cacheCreateTokens: segment.cacheWrite,
        ...(segment.cost > 0 ? { costUsd: segment.cost } : {}),
      });
      ctx.usageReceipts.push({ ...ctx.turnUsageSegments.at(-1)!, recordedAt: Date.now() });
      if (segment.output > 0) ctx.generationTimingReliable = false;
    }
    return;
  }
  if (segments?.length && !segmentsMatchCumulative) {
    // A partial segment list cannot safely price the unassigned residual. Once
    // this task falls back to its cumulative total, keep it unpriceable for the
    // rest of the turn so a later full snapshot cannot double-count usage.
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
    // Older runner payloads expose only a cumulative task total. Preserve token
    // accounting, but do not pretend that this delta is one provider request.
    ctx.turnUsageSegmentsComplete = false;
    ctx.delegatedUsageIncompleteTaskIds.add(taskId);
    ctx.usageReceipts.push({
      id: `pi-unattributed:${ctx.usageReceipts.length}`, model: 'unknown', unpriced: true,
      inputTokens: delta.input, outputTokens: delta.output,
      cacheReadTokens: delta.cacheRead, cacheCreateTokens: delta.cacheWrite,
      recordedAt: Date.now(),
    });
  }
  // Child progress exposes wall-clock card duration, not generation-only time.
  // Once child output joins the numerator, parent-only timing cannot produce a
  // compatible TPS denominator, so retain usage but omit speed for this turn.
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

/** Pi's explicit request failure, distinct from a bare or Host-requested abort. */
function isPiAbortedRequest(error: string): boolean {
  return /^Request was aborted[.!]?$/i.test(error.trim());
}

/** OpenAI-compatible gateways can wrap the upstream JSON error in a JSON string. */
function isPiInvalidRequestEnvelope(rawError: string): boolean {
  if (!rawError.startsWith('400:')) return false;
  try {
    const body = JSON.parse(rawError.slice(4));
    if (body?.type === 'invalid_request_error') return true;
    const upstream = typeof body?.message === 'string' && !body.error
      ? JSON.parse(body.message)
      : body;
    return upstream?.error?.type === 'invalid_request_error';
  } catch {
    return false;
  }
}

function isPiConcurrencyLimit(message: string): boolean {
  return /^(?:(?:1302|429|concurrency_limit_exceeded|rate_limit_exceeded):|.{1,128} API error \(429\):)/i.test(message)
    && /并发.{0,12}(?:超限|过高|达到上限)|too many concurrent requests|concurrency limit exceeded/i.test(message)
    && !matchesDeterministicUsageExhaustionText(message);
}

function piAssistantErrorOf(rawError: string): PiPendingAssistantError {
  const signals = extractNonSecretErrorSignals(rawError);
  const errorStatus = signals.errorStatus ?? (isPiInvalidRequestEnvelope(rawError) ? 400 : undefined);
  const redactedError = redactSensitiveText(rawError);
  const isSafetyRefusal = isProviderSafetyRefusalError(rawError);
  const refusalCategory = isSafetyRefusal ? extractProviderSafetyRefusalCategory(rawError) : undefined;
  return {
    message: redactedError,
    sdkError: redactedError,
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
            : {}),
  };
}

function applyRejectedContext(ctx: PiTranslateContext, error: { reason?: string; message: string }): void {
  if (error.reason !== CONTEXT_OVERFLOW_REASON) return;
  const measured = llamaContextSizeRejection(error.message);
  if (!measured) return;
  ctx.contextTokens = measured.promptTokens;
  ctx.contextWindow = measured.contextWindow;
}

function isPiTransientAssistantFailure(message: PiAssistantMessage): boolean {
  if (message.stopReason === 'error') return true;
  if (message.stopReason !== 'aborted') return false;
  const errorMessage = message.errorMessage?.trim() ?? '';
  return errorMessage.length > 0 && (
    isNetworkishErrorMessage(errorMessage)
    || isStreamInterruptedErrorMessage(errorMessage)
    || isPiAbortedRequest(errorMessage)
  );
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

/**
 * pi 的 thinking 事件把 redacted 标记放在 partial 的当前 AssistantMessage block 上。
 * 必须恢复成结构化 stage:redacted，否则占位文本会被当成普通 thinking 落库并显示。
 * 字符串判定兼容未附 partial 的旧版 thinking_end RPC 帧。
 */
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

/** 主入口:一帧 pi RPC 事件 → 0..n 个 AgentEvent。 */
/** Pi v0.83: 取消/失败的 compaction_end 也发，但 result 为 null。不得当成压缩成功。 */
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
  // Projection normalizes the reply and can convert a nominal completion into an
  // error. Attach private proof to the final event object, after that projection.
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
    case 'agent_start': {
      ctx.replyPhase = null;
      if (ctx.isStreaming && !ctx.turnSettled && !ctx.terminalAssistantErrorEmitted
          && ctx.pendingHostTurnStartToken === null) {
        ctx.pendingAssistantError = null;
        ctx.finalAssistantText = '';
        ctx.finalAssistantStopReason = null;
        ctx.pendingPriceVariants = [];
        return;
      }
      ctx.turnGeneration += 1;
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
      ctx.turnSettled = false;
      ctx.usageSettlementId = randomUUID();
      ctx.usageReceipts = [];
      ctx.usageReceiptCursor = 0;
      ctx.finalAssistantText = '';
      ctx.finalAssistantStopReason = null;
      ctx.pendingAssistantError = null;
      ctx.terminalAssistantErrorEmitted = false;
      ctx.turnWallClockStartedAt = Date.now();
      ctx.tokenSpeed.reset();
      ctx.generationDurationMs = 0;
      ctx.generationTimingReliable = true;
      stopPiGenerationHeartbeat(ctx);
      // 与其它 turn 计数器同点清:新 turn 的委派用量不该跟上一 turn 的累计值作差,
      // 也避免长会话里 taskId 条目无界堆积。
      ctx.delegatedUsage.clear();
      ctx.delegatedUsageSegmentIds.clear();
      ctx.delegatedUsageIncompleteTaskIds.clear();
      ctx.subagentToolCalls.clear();
      ctx.toolNamesByCallId.clear();
      ctx.pendingWorkerDispatches.clear();
      ctx.workerDispatched = false;
      ctx.streamStopTokenByIndex.clear();
      ctx.streamPhase = null;
      // 不在这里推 'Working…': send() 入口的 turn-start 短语负责这段空白期,
      // agent_start 只表示运行开始, 没有任何可展示的阶段信息。
      // 但自动续跑 / 定时触发等不经 send 的路径没有短语, 此时给一个阶段文案,
      // 否则状态条会停在上一轮的 'Done' 直到首个 delta 到达。
      if (!ctx.turnStartPhraseActive) pushPiPhaseStatus(queue, ctx, PI_STATUS_THINKING);
      return;
    }

    case 'turn_start':
      ctx.replyPhase = null;
      return;

    case 'message_start': {
      ctx.replyPhase = null;
      // Pi also starts user prompts and tool results; only assistant messages are
      // model requests that queue a price tier and open generation timing.
      const role = (event.message as { role?: string } | undefined)?.role;
      if (role && role !== 'assistant') return;
      ctx.thinkingBlocks.clear();
      ctx.streamStopTokenByIndex.clear();
      const message = event.message as { usage?: PiUsage; timestamp?: number; model?: string; api?: string } | undefined;
      if (
        (typeof message?.model === 'string' && message.model.trim().length > 0) ||
        (typeof message?.api === 'string' && message.api.trim().length > 0)
      ) {
        setPiTranslateModel(ctx, message?.model, message?.api);
      }
      const bridgedPriceVariant = priceVariantFromServiceTier(message?.usage?.service_tier);
      ctx.pendingPriceVariants.push(bridgedPriceVariant ?? ctx.getPriceVariant?.() ?? 'standard');
      startPiGenerationHeartbeat(ctx);
      // The speed clock runs from the first streamed block, not from here: the wait for
      // the first byte is not generation.
      // Activity may advance before usage; the rate retains the last completed sample.
      ctx.streamPhase = null;
      // 新请求开始: 上一请求挂着的阶段补发已过期。留着它会在等首字节时
      // 把状态条闪回一个早已结束的旧阶段 (例如刚跑完的工具)。
      clearDeferredPhaseStatus(ctx);
      // 文案不变 (保留 turn-start 短语或上一阶段), 但要把 generationActive 推给 UI:
      // 分级计时 / 采样都靠这条 status 判断“这一轮模型请求已开始”。
      pushStatus(queue, ctx, ctx.lastRunningStatus, true);
      return;
    }

    case 'message_update': {
      const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!delta || typeof delta.type !== 'string') return;
      if (['text_delta', 'thinking_delta', 'toolcall_start', 'toolcall_delta'].includes(delta.type)) ctx.cacheRecoveryHasOutput = true;
      observePiTokenSpeed(delta, queue, ctx);
      // 首个思考/正文 delta 才推阶段: message_start 时还分不出是哪种, 提前猜会让
      // 不思考的模型先闪一下'Thinking…'。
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
      if (message.cindyCacheRecoveryHandled === true) ctx.cacheRecoveryHandled = true;
      const pendingPriceVariant = ctx.pendingPriceVariants.shift();
      const reportedPriceVariant = priceVariantFromServiceTier(message.usage?.service_tier);
      const observed = message.usage && ctx.resolveUsagePriceVariant?.({
        inputTokens: (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0),
        outputTokens: message.usage.output ?? 0,
        cacheReadTokens: message.usage.cacheRead ?? 0,
      });
      const priceVariant =
        (typeof observed === 'object' ? observed.priceVariant : observed) ?? pendingPriceVariant ?? reportedPriceVariant ?? ctx.getPriceVariant?.() ?? 'standard';
      applyUsage(ctx, message.usage, message.model || (typeof observed === 'object' ? observed.model : undefined), priceVariant);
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
        // A single untimed output-bearing message makes the whole turn's TPS
        // denominator partial. Keep token/cost accounting, but do not publish it.
        ctx.generationTimingReliable = false;
      }
      ctx.finalAssistantUsage = parseOutputLimitDetails({
        outputTokens: message.usage?.output, reasoningTokens: message.usage?.reasoning,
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
        ctx.pendingAssistantError = piAssistantErrorOf(rawError);
        // Responses SSE failures lose their HTTP status. Pi settles this shape
        // without a native retry. Let the Host's bounded overload recovery own it.
        if (message.api === 'openai-responses' && !ctx.pendingAssistantError.reason
          && isPiConcurrencyLimit(message.errorMessage ?? '')) {
          ctx.pendingAssistantError.reason = UPSTREAM_OVERLOAD_REASON;
        }
        if (ctx.pendingAssistantError.reason === UNSUPPORTED_REQUEST_OPTION_REASON) {
          const receipt = ctx.getCacheCompatibility?.();
          if (receipt) ctx.pendingAssistantError.piCacheCompatibility = { ...receipt };
        }
      } else {
        // A normal assistant message proves an earlier provider failure recovered.
        ctx.pendingAssistantError = null;
      }
      // A successful but empty final request must not inherit progress from an
      // earlier tool round; settlement needs to see it for bounded silent-stop recovery.
      if (!transientAssistantFailure && message.stopReason === 'stop') {
        ctx.finalAssistantText = fullText;
      }
      ctx.replyPhase = !transientAssistantFailure && message.stopReason === 'stop' && fullText.trim()
        ? 'delivered' : null;
      if (!transientAssistantFailure && fullText.length > 0) {
        // 覆盖为本 turn 最新一条有文本的 assistant 回复,agent_settled 作 done.result 上报。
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
      // Only the parent's own reported output calibrates the meter; delegated
      // subagent tokens belong to the tool window, not to parent generation.
      // The value is the turn's total, not a delta, so it calibrates the count in
      // both directions — an estimate that overshot must not survive.
      // Without a reported output count (e.g. an error or unbilled response)
      // a bare `turnMainOutput` would erase a valid streamed estimate, so the
      // missing-usage messages keep their estimate in `unreportedEstimatedOutput`
      // and every later calibration carries it: reported output + estimates.
      const meterTokens = ctx.tokenSpeed.snapshot()?.tokens ?? 0;
      const messageEstimate = Math.max(0, meterTokens - ctx.lastCalibratedTokens);
      if (typeof message.usage?.output === 'number') {
        // The calibrated value holds the whole turn (every reported message plus
        // every estimated one), so a later retry cannot drop earlier estimates.
        const targetTokens = ctx.turnMainOutput + ctx.unreportedEstimatedOutput;
        ctx.tokenSpeed.settle(targetTokens, Date.now(), message.usage.reasoning,
          messageDurationMs > 0 ? messageDurationMs : undefined);
        ctx.lastCalibratedTokens = targetTokens;
      } else {
        // A message without output usage means `turnMainOutput` no longer covers
        // the whole turn; settlement must not use it as the final total either.
        // Its streamed tokens are real generation the provider did not bill, so
        // park the estimate in the turn total instead of letting the next
        // calibration overwrite it.
        ctx.turnMainOutputUsageComplete = false;
        ctx.unreportedEstimatedOutput += messageEstimate;
        ctx.tokenSpeed.finishUnreportedRequest();
        ctx.lastCalibratedTokens = meterTokens;
      }
      // 结算用量必须随一次 status 出去: 本消息之后再没有它的用量帧, 不推的话后面
      // 只跑工具、不生成正文的阶段会一直显示这条消息之前的 token 数。
      // 结算文案取当前真实阶段: 驻留窗拦下的新阶段已经发生, 回落到旧文案会让
      // 整条消息的结算停在上一个阶段(快速回包时停在「正在思考…」)。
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
      if (toolUseId && toolName === 'cindy_mcp_call_tool'
          && toolArgs.server === 'cindy_orca' && toolArgs.tool === 'send_to_worker') {
        ctx.pendingWorkerDispatches.add(toolUseId);
      }
      queue.push({
        type: 'tool_use',
        data: {
          toolUseId,
          ...parseMessageToolUse({
            role: 'tool_use',
            content: {
              toolName: toolName === PI_SUBAGENT_TOOL_NAME ? PI_NATIVE_SUBAGENT_DISPLAY_NAME : toolName,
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
      // 子代理卡的实时状态:`subagent` 工具用 pi 原生的 onUpdate 流上报 tokens /
      // 工具调用数 / 耗时(卡片的 tool_use / tool_result 由 start / end 分支承载)。
      // 其它工具的流式中间结果照旧忽略 —— 载荷不带标记时 parse 返回 null。
      const progress = parsePiSubagentProgress(event.partialResult);
      if (progress) {
        const previousUpdate = ctx.subagentToolCalls.get(progress.update.taskId);
        // Legacy progress frames name the role (e.g. scout). Keep the task
        // title chosen at spawn across progress and terminal events.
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
        // 委派用量并进本 turn 的记账。子代理是独立 pi 进程,它的请求不走父进程的 usage 流,
        // 不在这里显式并进来,done.data.usage 与 register.ts 持久化的 session token/cost
        // 就会漏掉全部子代理花费(review)。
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
      // 工具已结束, 它的运行文案不能再出现: 驻留窗里挂着的补发要撤销, 让下一次请求
      // 重推的 lastRunningStatus 也不能还停在这句「正在运行 X…」上。
      const finishedToolStatus = toolUseId ? ctx.activeToolStatusById.get(toolUseId) : undefined;
      if (toolUseId) ctx.activeToolStatusById.delete(toolUseId);
      if (finishedToolStatus && ![...ctx.activeToolStatusById.values()].includes(finishedToolStatus)) {
        // 工具在驻留窗内开始又结束: 补发被撤销后 lastRunningStatus 还停在上一个阶段
        // (例如「正在生成…」), 下一轮 message_start 会把它重新推出来, 慢请求看起来还在生成。
        // 工具阶段被撤销后回到等待模型的阶段文案。
        const cancelledDeferred = ctx.deferredStatusText === finishedToolStatus;
        if (cancelledDeferred) clearDeferredPhaseStatus(ctx);
        if (cancelledDeferred || ctx.lastRunningStatus === finishedToolStatus) {
          ctx.lastRunningStatus = PI_STATUS_THINKING;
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
        // Progress is the authoritative child lifecycle. A successful batch
        // tool result can still contain failed children, while cancellation
        // may finish the wrapper with isError=true after the child stopped.
        // Only a still-running child is completed/failed by the wrapper frame.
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
      // 可能跟 retry / compaction / queued follow-up;终态一律等 agent_settled。
      return;

    case 'agent_settled': {
      if (ctx.turnSettled) return;
      // `turnMainOutput` only covers messages that reported output usage, so the
      // settled total is the reported output plus the estimates parked for the
      // messages without usage. Every message_end re-anchored `lastCalibratedTokens`,
      // so `unreportedEstimatedOutput` never double counts a reported message.
      settlePiRun(ctx);
      const calibratedElapsedMs = ctx.tokenSpeed.snapshot()?.elapsedMs;
      const generationTrace = ctx.tokenSpeed.trace();
      const usageDurationMs =
        typeof calibratedElapsedMs === 'number' && Number.isFinite(calibratedElapsedMs) && calibratedElapsedMs > 0
          ? Math.round(calibratedElapsedMs)
          : ctx.generationDurationMs;
      const hostAbortRequested = isCurrentTurnHostAbortRequested(ctx);
      const pendingAssistantError = hostAbortRequested ? null : ctx.pendingAssistantError;
      // Classify the final assistant message at settlement, after native retries
      // and continuations have had a chance to recover. A host Stop still wins.
      const outputLimited = !hostAbortRequested
        && !ctx.terminalAssistantErrorEmitted
        && ctx.finalAssistantStopReason === 'length';
      const safetyRefusalStopped = !hostAbortRequested
        && !ctx.terminalAssistantErrorEmitted
        && isSafetyRefusalStopReason(ctx.finalAssistantStopReason);
      const usage = {
        ...piTurnUsageOf(ctx),
        // durationMs is deliberately generation-only. Prefer the calibrated meter's
        // first-byte generation clock so unmeasured TTFT waits are excluded when
        // generation timing is reliable.
        ...(ctx.generationTimingReliable && usageDurationMs > 0
          ? { durationMs: usageDurationMs }
          : {}),
        ...(ctx.turnWallClockStartedAt > 0
          ? { turnDurationMs: Math.max(0, Date.now() - ctx.turnWallClockStartedAt) }
          : {}),
        // Display only: lets the finished message show the chart the turn ran with. The meter
        // calibrates on the parent's own output and invalidates itself on a broken clock; the
        // timing flag above covers the usage counters, which child output makes incomparable.
        ...(generationTrace ? { generationTrace } : {}),
      };
      const terminalError = pendingAssistantError ?? (outputLimited ? {
        message: 'Pi reached the model output limit. The response may be incomplete.',
        sdkError: 'Pi response stopped at the model output limit',
        reason: 'output-limit',
        ...(ctx.finalAssistantUsage ? { outputLimit: ctx.finalAssistantUsage } : {}),
        // Consumers may settle on this error and ignore the paired done.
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
      queue.push({
        type: 'done',
        data: {
          type: 'pi/agent_settled',
          requestUsage: ctx.requestUsageTracker.snapshot(),
          // 本 turn 最终 assistant 回复文本。与 CC/Codex 的 done.data.result 对齐:
          // register.ts 的 will-assistant-message 出口钩子与 Orca worker 终态 finalText
          // 都读 done.data.result,不带上就会对 Pi 静默跳过这些钩子(codex review P1)。
          result: outputLimited || outcome === 'completed' ? ctx.finalAssistantText : '',
          status: outcome,
          // Reuse the host's bounded silent-stop continuation guard. This
          // continues the same conversation after completed tools; it does not
          // replay the original user request or its side effects.
          ...(silentStop ? { silentStop: true } : {}),
          // ghost 订阅 did-turn-end 的 usage 上报(subscriptionGateway.normalizeTurnUsage
          // 认 camelCase);与 CC/Codex 的 done.usage 对齐,让插件能显示 pi turn 的用量。
          usage,
        },
        source: 'pi',
      });
      // 与 Claude/Codex 的 turn-end status 契约一致：Desktop main 以
      // isRunning=false + status=Done 持久化 context 快照。
      pushStatus(queue, ctx, 'Done', false);
      return;
    }

    case 'auto_retry_start': {
      ctx.replyPhase = null;
      // The backoff wait is not generation time; the retried request's first block resumes.
      ctx.tokenSpeed.pause();
      // A provider retry may begin without a matching message_end for the
      // failed request. Drop any stale latch so the next request samples its
      // own tariff at message_start.
      ctx.pendingPriceVariants = [];
      if (isCurrentTurnHostAbortRequested(ctx)) return;
      const progress = modelRetryCounts(event.attempt, event.maxAttempts);
      const sdkError = typeof event.errorMessage === 'string' ? redactSensitiveText(event.errorMessage) : undefined;
      const rawMessage = sdkError?.trim() || ctx.pendingAssistantError?.message || '';
      const signals = extractNonSecretErrorSignals(rawMessage);
      const errorStatus = ctx.pendingAssistantError?.errorStatus ?? signals.errorStatus;
      const concurrency = isPiConcurrencyLimit(rawMessage);
      const overload = parseOverloadError(rawMessage, errorStatus) !== null;
      const network = isNetworkishErrorMessage(rawMessage) || rawMessage === 'Stream ended without finish_reason';
      let message = rawMessage || 'Retrying the model request…';
      if (progress) {
        if (concurrency) message = formatTerminalRateLimitRetryMessage(rawMessage, progress.attempt, progress.maxAttempts);
        else if (overload) message = formatOverloadRetryMessage(rawMessage, progress.attempt, progress.maxAttempts);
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
      // Failed/aborted runs may omit agent_settled. Close this run now, without
      // inventing a successful native settlement or waiting for another frame.
      // Keep turnSettled latched until agent_start so a late old settled frame
      // cannot close the next Host prompt while it is still being prepared.
      const hostAbortRequested = isCurrentTurnHostAbortRequested(ctx);
      settlePiRun(ctx);
      if (hostAbortRequested) {
        ctx.pendingAssistantError = null;
        clearPiHostAbortRequests(ctx);
        // Leave no idle tail behind the terminal that admits the next send.
        pushStatus(queue, ctx, 'Done', false);
        queue.push({
          type: 'done',
          data: { type: 'pi/auto_retry_end', status: 'cancelled', usage: piTurnUsageOf(ctx) },
          source: 'pi',
        });
        return;
      }
      const rawFinalError = typeof event.finalError === 'string' && event.finalError.trim()
        ? event.finalError.trim()
        : null;
      const finalError = rawFinalError
        ? piAssistantErrorOf(rawFinalError)
        : ctx.pendingAssistantError ?? piAssistantErrorOf('pi auto-retry failed');
      ctx.pendingAssistantError = null;
      ctx.terminalAssistantErrorEmitted = true;
      // 只有 Pi 自己的 retry budget 用尽，才挡住 Host 续跑。首次 aborted 半截流
      // 没有 auto_retry_*，必须保持无 reason，好让 Host 按网络类接走。
      // auto_retry_end can omit finalError and fall back to the pending SSE
      // error. Never grant Host overload recovery on top of Pi's spent budget.
      applyRejectedContext(ctx, finalError);
      if (finalError.reason === UPSTREAM_OVERLOAD_REASON) delete finalError.reason;
      if (!finalError.reason && isTlsCertificateError(finalError.message)) {
        finalError.reason = TLS_CERTIFICATE_ERROR_REASON;
      }
      const exhaustedReason = !finalError.reason && isNetworkishErrorMessage(finalError.message)
        ? PI_GATEWAY_DROP_REASON
        : undefined;
      queue.push({
        type: 'error',
        data: {
          ...finalError,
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
      // Session holds admission after the terminal error until the paired done.
      // Drain the old idle status first: a listener may send synchronously when
      // done releases that hold, so no old status may remain behind it.
      pushStatus(queue, ctx, 'Done', false);
      queue.push({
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
      // Idle manual compaction is background work, while native threshold and
      // overflow compaction remain inside Pi's active agent run.
      // Latch the scope at start because a new turn may begin before end arrives.
      const background = !ctx.isStreaming;
      ctx.activeCompaction = { generation: ctx.turnGeneration, background, model: ctx.currentModel };
      pushStatus(queue, ctx, PI_STATUS_COMPACTING, true, background ? { turnScope: 'background' } : undefined);
      return;
    }

    case 'compaction_end': {
      const compact = ctx.activeCompaction;
      ctx.activeCompaction = null;
      // 压缩收尾必须把文案切走: 之后的 message_start 只重推 lastRunningStatus, 若它仍是
      // Compacting..., 整个等待期都会停在「正在压缩…」。失败/取消同样要切。
      if (ctx.lastRunningStatus === PI_STATUS_COMPACTING) ctx.lastRunningStatus = PI_STATUS_THINKING;
      const belongsToCurrentTurn = !compact || compact.generation === ctx.turnGeneration;
      const background = !belongsToCurrentTurn || (compact?.background ?? !ctx.isStreaming);
      const compactScope = background ? { turnScope: 'background' as const } : undefined;
      const appendToTurn = !background && ctx.isStreaming;
      if (belongsToCurrentTurn && !background) ctx.replyPhase = null;
      if (isFailedOrAbortedPiCompaction(event)) {
        // 失败/取消不是压缩边界。手动压缩仍要收口 Compacting 状态，避免圆环卡 running。
        if (belongsToCurrentTurn && event.reason === 'manual' && !ctx.isStreaming) {
          pushStatus(queue, ctx, 'Done', false, compactScope);
        }
        return;
      }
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
            // Mid-turn auto compaction belongs to the active turn's bill, without
            // overwriting ctx.contextTokens (which must reflect postTokens below) or
            // ctx.turnMainOutput (generation TPS).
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
            // Idle or late compaction settles independently of the current reply.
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
      // Update before publication so the following status carries this snapshot.
      // Unknown/invalid values and old idle work preserve newer usage.
      if (hasCurrentSnapshot) ctx.contextTokens = postTokens;
      queue.push({
        type: 'compact_boundary',
        data: {
          trigger: event.reason === 'manual' ? 'manual' : 'auto',
          preTokens: result?.tokensBefore,
          ...(hasCurrentSnapshot ? { postTokens } : {}),
        },
        source: 'pi',
        ...compactScope,
      });
      // #1933 review:手动压缩事件必须闭环。compaction_start 已把 isRunning 置 true,
      // 若不收口,renderer 圆环会永久卡 running、新 contextTokens 也送不回去。
      // 仅 manual 收口:auto 压缩发生在活跃 turn 内(turn 结束经 agent_settled 自然收口),
      // 且若压缩期间用户已开始新 turn(ctx.isStreaming)也不能收口,否则会误杀新 turn。
      // idle compact 的 status 带 turnScope=background，产品 turn 位不再闪。
      if (belongsToCurrentTurn && event.reason === 'manual' && !ctx.isStreaming) {
        pushStatus(queue, ctx, 'Done', false, compactScope);
      } else if (hasCurrentSnapshot && appendToTurn) {
        // A compaction is not a turn terminal. Publish the lower watermark now,
        // using the applied runtime window and keeping subsequent tools alive.
        pushStatus(queue, ctx, ctx.lastRunningStatus, true, { contextSnapshotAuthoritative: true });
      }
      return;
    }

    // Pi v0.84.3 extension telemetry. If it ever leaks onto the RPC stream,
    // ignore it: compaction_end already carries aborted/errorMessage.
    case 'queue_update':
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

/** Feeds the parent model's stream to the speed meter. */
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

    // text_start/text_end 由 message_end 全文校准覆盖;toolcall_* 由 tool_execution_* 覆盖。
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
