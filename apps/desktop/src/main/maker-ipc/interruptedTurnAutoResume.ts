import { type OutputLimitDetails } from '@cindy/maker-shared';
/**
 * interrupted-turn 自动续跑 —— 「上游把一个已经干到一半的 turn 打断了」这类
 * terminal error 的识别与重连决策。
 *
 * **与 silentStopAutoResume 的分工**：那份管「上游用空内容 assistant 消息**静默**
 * 收尾」（SDK 判 turn 正常结束，`is_error=false`，translator 打 silentStop 标记）；
 * 本份管「同一种物理故障但 SDK 报成了错误」（`is_error=true`，terminal error 落
 * 到 coordinator 的 active-turn recovery）。两者的自愈动作相同（往后追一句续跑，
 * 不重放已完成工作），但入口与**额度模型**刻意不同：
 *  - 入口不同：silent-stop 走 done.data.silentStop；本份走 coordinator 的终态
 *    error 分支（`onTurnEvent(type='error')` 的 `active.persisted` 路径）。
 *  - 额度模型不同：silent-stop 是「每条真实人话买 N 个自动 turn」；本份是
 *    **连续失败计数**（见下方 `INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS`）。
 *
 * **与 maker-core overload-error 的分工**：那份是「上游明确说自己没容量」，
 * Codex 侧据此**重投同一份 turnParams**（安全前提是本 turn 零产出）。本份相反，
 * 专治**已经有产出**的 turn 被打断——那种情况重投会重复已产生的副作用（已写的
 * 文件、已跑的命令、已 push 的提交），只能续跑。
 *
 * 实测来源（2026-07-30）：Claude Code SDK 在 SSE 流被中途切断时报
 * `terminal_reason: 'api_error'` + `sdkError: 'server_error'` + 文案
 * `API Error: Connection closed mid-response.`，全程**没有**发过 `api_retry`
 * （即 SDK 自己不重试这一形态），turn 直接判死，用户只能手点 banner 的「继续」。
 * 社区同型：anthropics/claude-code#38905（SSE 静默中断）。
 */

import { hasUserVisibleText } from '../../shared/visibleText.js';
import type { AgentInputToolLoopDetails, ReconnectHandoff } from '../../shared/agentInputQueue.js';
import type { ProviderGroupUsageLimit } from '../../shared/providerGroup.js';

import {
  isNetworkishErrorMessage,
  isOverloadErrorMessage,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';

/** 判定输入。字段全部可选：不同 agent / 不同失败路径能提供的信号不一样。 */
export interface InterruptedTurnErrorSignals {
  /** terminal error 的展示文案（可能已被 redact）。 */
  message?: string;
  /** SDK 侧的错误 tag（claude-code 的 `SDKAssistantMessageError`，如 `server_error`）。 */
  sdkError?: string;
  /** translator 给出的稳定 reason key（如 `empty-response` / `turn-failed`）。 */
  reason?: string;
  /** 从错误里抽出的 HTTP 状态码。 */
  errorStatus?: number;
  /** Tool items whose completion had not been observed at reconnect timeout. */
  pendingToolCount?: number;
  /** Main-only sink for the guard decision on this exact terminal event. */
  recordReconnectHandoff?: (reason: ReconnectHandoff) => void;
  /** Bounded details for the live error projection; never contains raw provider data. */
  toolLoop?: AgentInputToolLoopDetails;
  outputLimit?: OutputLimitDetails;
  /** translator 判定的账号用量 / 限流错误。 */
  usageLimit?: boolean;
  /** 上游给出的限额重置时刻(unix ms)。 */
  usageResetAt?: number;
  /** Main-only: verified group exhaustion before dispatch; never borrow the old route's quota. */
  providerGroupUsageLimit?: ProviderGroupUsageLimit;
  /** Codex app-server 的结构化错误 tag(如 `usageLimitExceeded`)。 */
  codexErrorInfo?: string;
  /** Session/input provider id (e.g. `acp-plugin:_root__cindy-antigravity-acp:agy`). */
  providerId?: string | null;
  /**
   * True when this session/turn already has recoverable conversation context
   * (substantive progress observed in this session/turn, or an established native
   * session opened via resume/load). Distinguishes Antigravity's transient mid-turn /
   * stale-session 404 from a deterministic first-turn 404 on a brand-new session.
   */
  hasRecoverableSessionContext?: boolean;
}

/** Only bounded host facts enter the hidden continuation. Provider error text stays in history. */
export function codexReconnectRecoveryNote(signals: Pick<InterruptedTurnErrorSignals, 'pendingToolCount' | 'errorStatus'>): string {
  const status = signals.errorStatus;
  const http = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
    ? ` (HTTP ${status})` : '';
  return `The model connection stalled during reconnection${http}.`
    + (signals.pendingToolCount && signals.pendingToolCount > 0
      ? ' Cindy had unconfirmed tool results at the time of interruption.' : '')
    + ' Review the recorded tool results and diagnose any reported failure. If a call has no result,'
    + ' verify its effects before attempting it again. Continue the unfinished work.';
}

/**
 * 流被中途截断的文案形态。**只作组合判据的最后一层**，不单独使用。
 *
 * 为什么不能只靠它：这些字符串是 Claude Code CLI 内部的英文文案，不是稳定协议
 * 字段（仓库里 grep 不到，SDK 是 bundled），上游改一个词就会静默失效。所以
 * `isInterruptedTurnError` 先用结构化信号收紧到「无 reason、无状态码、SDK tag 是
 * server_error」，文本只负责最后一步区分。
 */
const STREAM_TRUNCATION_PATTERN =
  /connection closed mid-response|response above may be incomplete|stream (?:closed|ended|interrupted) (?:unexpectedly|mid-response)/i;

/**
 * Inference gateways may return 503 while every OAuth account is cooling down.
 * This is not a transient transport failure: replaying the same turn immediately
 * only asks the same exhausted account pool again, so it must stay out of the
 * automatic resume allowlist below.
 */
const OAUTH_ACCOUNT_POOL_UNAVAILABLE_PATTERN = /\bno available oauth accounts\b/i;

function isOAuthAccountPoolUnavailableError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.errorStatus !== undefined && signals.errorStatus !== 503) return false;
  return typeof signals.message === 'string' &&
    OAUTH_ACCOUNT_POOL_UNAVAILABLE_PATTERN.test(signals.message);
}

/**
 * SSE 流被中途切断（Claude Code 形态）。三层收紧后才看文案：
 *  - 没有 HTTP 状态码：上游给了状态码说明它**应答过**，不是流被切断。
 *  - SDK tag 必须是 `server_error`：把 `authentication_failed` / `rate_limit` /
 *    `billing_error` / `invalid_request` 这些确定性失败挡在外面。
 *  - 文案命中截断形态。
 */
function isStreamTruncationError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.errorStatus !== undefined && signals.errorStatus !== null) return false;
  if (signals.sdkError !== 'server_error') return false;
  const message = signals.message;
  if (typeof message !== 'string' || message.length === 0) return false;
  return STREAM_TRUNCATION_PATTERN.test(message);
}

/**
 * 这个 terminal error 是否是「连不上 / 没容量」，可以安全地自动续跑。
 *
 * **白名单制，不是黑名单。** ErrorBanner 那份 `hideRetry` 是黑名单（列出不可重试
 * 的错误），适合人工重试：漏一条只是多给一个按钮，用户自己判断。自动重试反过来
 * ——黑名单漏一条就会对认证失效、协议错这类确定性失败反复重试、反复烧额度，而
 * 白名单漏一条只是少一次自愈。风险不对称，所以这里只认识别得了的形态。
 *
 * 先过 reason 门（带稳定 reason 的都是 translator 已归类的错误：`turn-failed`
 * 连错误详情都没有、`silent-stop-exhausted` 是另一套自愈的耗尽信号），然后认
 * 四类：
 *
 *  1. **SSE 流被切断**（`isStreamTruncationError`）——最初的实测形态。
 *  2. **网络到不了上游**（`isNetworkishErrorMessage`：502/503/504、errno、
 *     `fetch failed`、`socket hang up`、`Request timed out` …）。它们同样是"连不上"
 *     而不是"请求有问题"，续跑一次就能过去，用户实际遇到的多半是这一类。
 *  3. **上游没容量**（`isOverloadErrorMessage`：Anthropic 529 / `overloaded_error`、
 *     Codex `Selected model is at capacity`）。**Codex 侧这类必然带
 *     `reason: 'upstream-overload'`**（translator 对每条容量错误都盖这个 key，renderer
 *     隔着 IPC 只能靠它本地化文案），所以 reason 门必须给它开例外 —— 否则第 3 类对 Codex
 *     恒为死代码，本份声称要接的「容量 + 已有产出」那一格永远走不到（codex review P1）。
 *  4. **没有产品进展的假运行**（`turn_no_event_timeout` /
 *     `upstream_response_idle_timeout`，以及已有的 `codex_reconnect_stalled`）。
 *     用量心跳不能冒充进展；看门狗打断之后必须走自动续跑，不能当成「还在跑」。
 *
 * **第 3 类与 #844 的分工靠「本 turn 有没有产出」自动划清，两者互斥、不会叠加重试**：
 * 容量拒绝发生在 admission 阶段（模型一个字都没写）时，Codex 侧会重投同一份
 * turnParams —— 那条路更精确，而本份要求「已有 assistant 产出」（见
 * performRetryLastError 的 auto 分支），天然不会介入；反过来「已经干了一半才被拒」
 * 是 #844 主动交回用户的情形（重投会重复已产生的副作用），正是本份该接的。
 *
 * 认这三类刻意**不**要求 `server_error` tag、也**允许**带状态码——502 / 529 本身就带
 * 状态码，网络 errno 也没有 SDK tag。已分类 reason 优先；其余候选先排除明确的
 * 4xx／鉴权／额度等拒绝信号，再走临时网络／过载文案兼容。
 */
/**
 * 这类 reason 表示 turn **已经被上游 / daemon accept** 之后中断或卡死，不是 admission 失败。
 *
 * 自动续跑只能发 CONTINUE，不能克隆原始用户 prompt：本 turn 可能已经跑过工具、写过
 * 文件，即使 DB 里还没有 assistant 行（心跳 zombie 或插件引擎更新重启导致的 `acp-agent-exited`
 * 都是这种形态）。同时它允许已批准的续跑跨过随后 250ms terminal-error drain 触发的 unexpected close。
 * `empty-response` / 流截断可以发生在零副作用的 admission 阶段，克隆原文仍然安全。
 */
export function isAcceptedTurnContinuationOnlyReason(reason: unknown): boolean {
  return (
    reason === 'turn_no_event_timeout' ||
    reason === 'upstream_response_idle_timeout' ||
    reason === 'codex_reconnect_stalled' ||
    reason === 'acp-agent-exited'
  );
}

/** A requested close shares the crash reason. Only the unfinished iterator EOF is recoverable here. */
export function isUnexpectedWorkerStreamEnd(signals: InterruptedTurnErrorSignals): boolean {
  return signals.reason === 'session_event_loop_crashed'
    && signals.message === 'Session event loop stopped unexpectedly without a terminal event';
}

/** The agent serving this route on another computer is gone (remote-agent controller / host). */
export function isRemoteAgentRouteLostReason(reason: unknown): boolean {
  return reason === 'remote_agent_closed' || reason === 'remote_agent_lost';
}

/**
 * 自动续跑记录（autoResumePending / autoResumeInfo）里给 Antigravity 上游瞬时 404 用的 reason。
 *
 * 引擎发来的信号仍是通用的 `acp-request-failed`，只有接管这次续跑时才由
 * {@link autoResumeReasonForSignals} 换成它：`session/prompt` 已被 agent 接住，本轮可能已经跑过
 * 工具，原始用户输入也已在 agent 自己的会话历史里，所以只能发 CONTINUE，不能克隆原文；
 * ACP 报错后没有成对的 done，250ms terminal-error drain 会 unexpected close 当前 Session，
 * 已排期的续跑也必须跟着 Session 重建走。
 */
export const ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON = 'acp-transient-entity-not-found';

/**
 * Resumes that may only CONTINUE and must follow the Session through its own unexpected close:
 * accepted-turn stalls, the Antigravity upstream transient 404 of an accepted ACP prompt, plus a lost
 * remote agent (the Session dies with it, and the turn's tools may already have run there). Only a
 * Bot candidate route is ever granted the latter resume.
 */
export function isContinuationOnlyAutoResumeReason(reason: unknown): boolean {
  return isAcceptedTurnContinuationOnlyReason(reason) || isRemoteAgentRouteLostReason(reason)
    || reason === 'session_event_loop_crashed'
    || reason === ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON;
}

/**
 * continuation-only 自动续跑已批准后，provider/Session 可能因为 stall abort 复核、
 * terminal-error drain、或 Codex interrupt ACK 失败而 unexpected close。这时必须保住
 * 已批准的自动续跑，不论退避 timer 是否已经开火。
 *
 * 只认 `unexpected`：用户 Stop / 关会话 / 切 agent 仍取消。lease 优先绑在**当时那个**
 * Session 实例的 attemptToken 上，避免替身会话继承迟到的 close 回调。
 *
 * 交棒窗口包括：timer 还在等、callback 正在跑、CONTINUE 已因 SESSION_RUNNING
 * 回到 pendingQueue，以及 CONTINUE 已进入 drain 但尚未 vendor dispatch。
 * 连续 replacement close 时 WeakMap 可能已经跟着旧实例走了；此时只要
 * coordinator / guard / book 仍指向同一 attemptToken，且队里或 live schedule
 * 还活着，就用 coordinator token 交棒，不能把已批准的续跑拆掉。
 */
export function shouldPreserveWaitingContinuationOnlyAutoResume(input: {
  closeReason: unknown;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  hasLiveSchedule: boolean;
  hasQueuedAutoResume: boolean;
  isContinuationOnly: boolean;
  /** True when Session.closeFromRuntime() initiated teardown (e.g. 250ms terminal-error drain timeout). */
  wasClosedByRuntime?: boolean;
}): boolean {
  if (input.closeReason !== 'unexpected') return false;
  if (input.isContinuationOnly !== true && input.wasClosedByRuntime !== true) return false;
  const token =
    input.leasedAttemptToken ??
    (typeof input.coordinatorAttemptToken === 'number' ? input.coordinatorAttemptToken : undefined);
  if (token === undefined) return false;
  if (!input.guardIsCurrentAttempt || !input.bookIsCurrentAttempt) return false;
  if (input.coordinatorAttemptToken !== token) return false;
  // autoRetryLastError 在入队前就清掉 autoResumePending；不能靠它判断交棒窗口。
  return input.hasLiveSchedule || input.hasQueuedAutoResume;
}

/** Keep only the exact fallback callback across a runtime rebuild or cross-harness switch. */
export function shouldPreserveRuntimeFallbackAutoResume(input: {
  closeReason: unknown;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  isAutoResumePending: boolean;
  hasLiveSchedule: boolean;
}): boolean {
  return (input.closeReason === 'requested' || input.closeReason === 'runtime-refresh' || input.closeReason === 'agent-switch')
    && input.leasedAttemptToken !== undefined
    && input.guardIsCurrentAttempt && input.bookIsCurrentAttempt
    && input.coordinatorAttemptToken === input.leasedAttemptToken
    && input.isAutoResumePending && input.hasLiveSchedule;
}

/**
 * Keep an in-flight pre-send auto-resume across its own planned runtime
 * close/rebuild (subscription/plugin account failover, native-session
 * recovery, project-resource drift recycle, active-session rehydrate, or
 * closing/error session rebuild).
 *
 * Requires the intersection of all three runtime fences so explicit closes
 * outside the rehydrate suppression window, unrelated concurrent closes
 * outside the auto-resume send scope, account boundaries, deletes, app quit,
 * and unexpected crashes still tear down auto-resume.
 */
export function shouldPreservePreSendAutoResumeRebuild(input: {
  closeReason: unknown;
  isRehydrateCloseSuppressed: boolean;
  isPreSendAutoResumeRebuild: boolean;
  hasInFlightPreSendAutoResume: boolean;
}): boolean {
  if (
    !input.hasInFlightPreSendAutoResume ||
    !input.isPreSendAutoResumeRebuild ||
    !input.isRehydrateCloseSuppressed
  ) {
    return false;
  }
  return (
    input.closeReason === 'requested' ||
    input.closeReason === 'runtime-refresh' ||
    input.closeReason === 'agent-switch' ||
    input.closeReason === 'unexpected'
  );
}

const DETERMINISTIC_NON_RETRYABLE_SDK_ERRORS = new Set([
  'authentication_failed',
  'authentication_error',
  'billing_error',
  'rate_limit',
  'invalid_request',
  'invalid_request_error',
  'permission_error',
  'insufficient_quota',
  'context_length_exceeded',
  'model_not_found',
  'user_model_access_denied',
  'account_on_hold',
  'max_output_tokens',
  'agent_start_failed',
]);

const DETERMINISTIC_NON_RETRYABLE_CODEX_ERRORS = new Set([
  'contextWindowExceeded',
  'sessionBudgetExceeded',
  'unauthorized',
  'badRequest',
  'sandboxError',
  'threadRollbackFailed',
]);

const ACP_TRANSIENT_ENTITY_NOT_FOUND_RE =
  /\bNOT_FOUND\s*\(code\s+404\):\s*Requested entity was not found\b/i;

/** Tighter consecutive retry cap for Antigravity transient 404 so persistent 404s stop fast (~9s). */
export const ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS = 2;

/**
 * Antigravity / Google Cloud AI Companion 上游在长上下文缓存或服务端实体瞬时失效时会返回
 * `NOT_FOUND (code 404): Requested entity was not found.`，自动重试（或在会话重建后重发）通常即可恢复。
 * 仅对 `acp-request-failed` 且无状态码或状态码为 404 时精准放行，同时排除显式 `model_not_found` 错误码，
 * 避免误伤含 `/models/...:streamGenerateContent` 的正常请求 URL 或把确定性 404 误判为可重试；
 * 当调用方提供 `providerId` 时同时要求属于 Antigravity 家族，避免非 Antigravity ACP 引擎误命中。
 */
export function isAcpTransientEntityNotFoundError(signals: InterruptedTurnErrorSignals): boolean {
  const status = signals.errorStatus;
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) {
    return false;
  }
  return (
    signals.reason === 'acp-request-failed' &&
    (status == null || status === 404) &&
    typeof signals.message === 'string' &&
    ACP_TRANSIENT_ENTITY_NOT_FOUND_RE.test(signals.message) &&
    !/\bmodel_not_found\b/i.test(signals.message)
  );
}

/** Single-model safety refusal gets one clean same-model retry before surfacing or falling back. */
export const SAFETY_REFUSAL_MAX_CONSECUTIVE_ATTEMPTS = 1;
/** Short delay clears the 250ms terminal-error drain without waiting for network backoff. */
export const SAFETY_REFUSAL_RETRY_DELAY_MS = 500;

export function isSafetyRefusalTurnSignals(signals: InterruptedTurnErrorSignals): boolean {
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  return (
    signals.codexErrorInfo === 'cyberPolicy' ||
    signals.codexErrorInfo === 'misalignmentPolicyViolation' ||
    signals.sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(typeof signals.message === 'string' ? signals.message : '', reason)
  );
}

/**
 * 接管一次中断时记进续跑记录的 reason：原样沿用引擎信号，只把 Antigravity 上游瞬时 404 换成
 * CONTINUE-only 的 {@link ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON}，并把识别到的
 * 供应商安全拦截归一为 {@link PROVIDER_SAFETY_REFUSAL_REASON}。
 */
export function autoResumeReasonForSignals(signals: InterruptedTurnErrorSignals): string | undefined {
  if (isAcpTransientEntityNotFoundError(signals)) return ACP_TRANSIENT_ENTITY_NOT_FOUND_AUTO_RESUME_REASON;
  if (isSafetyRefusalTurnSignals(signals)) return PROVIDER_SAFETY_REFUSAL_REASON;
  return typeof signals.reason === 'string' && signals.reason.length > 0 ? signals.reason : undefined;
}

/**
 * Preserve a waiting scheduled auto-resume when the exact failing Session instance
 * self-closes via runtime terminal-error drain (`Session.armTerminalErrorDrain` ->
 * `closeFromRuntime()`, 250ms after a terminal error without paired `done`, e.g. ACP).
 *
 * Requires BOTH `closeReason === 'unexpected'` AND `closedByRuntime === true` AND an
 * exact-instance lease matching the live schedule, so user Stop / explicit close /
 * direct product closes (IM `/new`, archive sync) / unrelated crashes still tear down.
 */
export function shouldPreserveWaitingRuntimeRebuildAutoResume(input: {
  closeReason: unknown;
  closedByRuntime: boolean;
  leasedAttemptToken: number | undefined;
  guardIsCurrentAttempt: boolean;
  bookIsCurrentAttempt: boolean;
  coordinatorAttemptToken: number | null | undefined;
  hasLiveSchedule: boolean;
}): boolean {
  if (input.closeReason !== 'unexpected' || input.closedByRuntime !== true) return false;
  if (input.leasedAttemptToken === undefined) return false;
  if (!input.guardIsCurrentAttempt || !input.bookIsCurrentAttempt) return false;
  if (input.coordinatorAttemptToken !== input.leasedAttemptToken) return false;
  return input.hasLiveSchedule;
}

export function isInterruptedTurnError(signals: InterruptedTurnErrorSignals): boolean {
  // This is a deliberate exception to the broad 503/network allowlist. Check it
  // first so a future stable reason cannot accidentally re-enable auto-resume.
  if (isOAuthAccountPoolUnavailableError(signals)) return false;
  const reason = typeof signals.reason === 'string' ? signals.reason : '';
  // 上游安全策略拦截（如 Opus 5.5 safeguards `[reasoning_extraction]`、Codex cyberPolicy、
  // Gemini SAFETY / PROHIBITED_CONTENT 等）在正常任务中偶发误报：允许先在当前模型做一次干净重试
  // （由 hooks 限定 maxConsecutiveAttempts = 1 并重建干净原生会话），若走智能路由且仍被拒则换其他模型。
  // 放在 sdkError / 4xx 检查之前，避免 Claude Code 带 `sdkError: 'invalid_request'` 的拒答信封被误拦。
  if (isSafetyRefusalTurnSignals(signals)) {
    return true;
  }
  // 例外先行：`upstream-overload` 是**已归类为可重试**的 reason，它本身就是比文案更可靠的
  // 权威判据（结构化优先于文案，与 overload-error.ts 的论证同源），直接放行、不再看文案。
  //
  // `empty-response` 同理放行（#2320）：translator 的判据已经足够严格——本轮确实发起过
  // API 调用（apiCalls > 0）、无可见文本、无 result 兜底文本、无工具调用、无 compact
  // boundary、单轮 usage 增量全为 0——这是上游/网关返回退化空响应的形态，与「流被切断」
  // 同属连接层故障，续跑一次通常就能过去。此前按「零产出无可续」排除，但 coordinator 的
  // auto 路径对零产出 turn 本就走**克隆重发原文**（active-turn recovery 已落库，重发安全；
  // 见 performRetryLastError），对已有 durable progress 的长任务则带 RecoveryCheckpoint
  // 续跑——两种形态都有安全动作可执行。连续空响应仍由同一份连续失败上限 / 人工介入周期
  // 硬上限 / 退避止损，预算耗尽后横幅交还用户，不会无界重试。
  //
  // stall / idle / reconnect-stalled 也放行，但 coordinator 对它们是 **CONTINUE-only**：
  // 见 `isAcceptedTurnContinuationOnlyReason`。
  //
  // `malformed-tool-markup` 同理放行（#2518 类 B）：translator 判据严格——本轮没有任何
  // 结构化 tool_use，正文却命中已观测的裸 invoke + parameter 或 DSML 标记对。
  // 检测不解析 Markdown；围栏内演示相同损坏形态仍可能误报，见检测器的已知代价。
  // 泄漏正文已作为 assistant 消息落库，恢复必走「已有进展 → 续跑提示 + checkpoint」
  // 分支（不会克隆重发原消息），模型基于上下文重发调用即可救回（issue 实测 3/3）。
  // 止损同上：连续失败上限 / 人工介入周期硬上限 / 退避，预算耗尽后交还用户。
  if (
    reason === UPSTREAM_OVERLOAD_REASON ||
    reason === 'acp-overloaded' ||
    reason === 'empty-response' ||
    reason === 'malformed-tool-markup' ||
    isAcceptedTurnContinuationOnlyReason(reason)
  ) {
    return true;
  }
  // `acp-request-failed` 是 ACP 插件未给出结构化分类（非 auth-required / usage-limit /
  // overloaded / agent-exited）时的通用兜底 reason（见 packages/maker-core/src/agents/acp/session.ts）。
  // 与 botCandidateRecovery.ts 对齐：放行它继续走下方的 4xx/鉴权/额度排除与 502/503/504/网络/过载
  // 白名单判定，避免单来源 ACP 任务撞上瞬时 502 Bad Gateway 等网络抖动时完全不自动续跑。
  if (reason.length > 0 && reason !== 'acp-request-failed') return false;
  // Prefer provider status/tags to text compatibility. In particular, an auth,
  // quota or invalid-request rejection must not become retryable just because
  // its explanation mentions temporary unavailability or also carries a 5xx.
  // 账号限额要等周期重置，秒级重连只会再撞一次（由 usageLimitAutoResume 等到重置后续跑）。
  if (
    signals.usageLimit === true ||
    signals.codexErrorInfo === 'usageLimitExceeded' ||
    signals.codexErrorInfo === 'rateLimitExceeded'
  ) {
    return false;
  }
  const status = signals.errorStatus;
  if (DETERMINISTIC_NON_RETRYABLE_SDK_ERRORS.has(signals.sdkError ?? '')) return false;
  if (DETERMINISTIC_NON_RETRYABLE_CODEX_ERRORS.has(signals.codexErrorInfo ?? '')) return false;
  if (isAcpTransientEntityNotFoundError(signals)) {
    // Brand-new sessions with no prior substantive output and no resumed native
    // session fail fast on first-beat 404 (likely bad model/endpoint config).
    return signals.hasRecoverableSessionContext !== false;
  }
  if (status !== undefined && status >= 400 && status < 500) return false;
  if ([502, 503, 504, 529].includes(status ?? 0)) return true;
  if (isStreamTruncationError(signals)) return true;
  const message = signals.message;
  if (typeof message !== 'string' || message.length === 0) return false;
  if (isNetworkishErrorMessage(message)) return true;
  return isOverloadErrorMessage(message, signals.errorStatus ?? undefined);
}

/**
 * 这条即将落库的 user 消息是不是**自动补发**的续跑指令。
 *
 * 唯一判据是 `agentMeta.autoResume`（coordinator → makerSendTransaction 一路透传，
 * 见 AgentInputQueuedMessage.autoResume）。**刻意不看正文**：续跑指令的文本是共享
 * 常量，用户完全可以手动发一条一模一样的内容，按文本判会把人类动作误判成自动动作。
 *
 * 用途是在「人工介入 → 重置连续失败计数」时排除自动补发的那条消息：不排除就等于
 * 自己给自己重置，连续 N 次失败后停下等人这条保证会失效。抽成纯函数是为了让这个
 * 判据只有一份、且能被单测锁住——它长在 register 的巨型 wiring 里时既测不到也容易
 * 被改坏。
 */
export function isAutoResumeUserMessage(agentMeta: unknown): boolean {
  if (!agentMeta || typeof agentMeta !== 'object') return false;
  return (agentMeta as { autoResume?: unknown }).autoResume === true;
}

/**
 * 这个 agent 事件算不算「模型有实质产出」——即连续失败计数该不该归零、上一次重连该不该
 * 判成成功的唯一证据。
 *
 * 只认两种：**用户看得见的** assistant 文本、工具调用。看不见的一律排除：translator 在若干
 * 路径上会推 `text: ''`（流式兜底、空 assistant 消息），而两侧 translator 转发的 text block /
 * delta 内容是任意的，纯空白（`'\n'`、`' '`）与零宽字符（U+200B/200C/200D、U+FEFF …）同样会
 * 原样透出（`claude-code/translator.ts` 与 `codex/translator.ts` 的 text 分支）。把它们算成产出
 * 的话，一个用户什么都没看到的重连会既绕过连续失败上限（这类 delta 可以让计数永远停在 1/5），
 * 又在历史里错误显示「已重新连接」（greptile / codex 连报四轮 P1/P2）。
 * thinking / status / 我们自己补发的续跑指令同理都不算。
 *
 * 「看得见」的判定收敛在 `shared/visibleText.ts` 一处，renderer 的折叠边界
 * （`makerChatStore.isSubstantiveChatRow`）用的是**同一个函数** —— 两边各写一份就会分叉，
 * 而分叉的表现是静默的（main 认为还在同一段、UI 却把卡片拆成多行）。
 *
 * 真实产出里夹着的空白 delta 不受影响：紧随其后的那个 delta 带可见字符，那时才记产出，
 * 而"下一次失败之前有没有产出"这个判据不在乎它发生在哪一拍。
 *
 * 抽成纯函数是为了能被单测锁住 —— 它原本长在 register 的巨型 wiring 里，测不到。
 */
export function isSubstantiveProgressEvent(event: {
  type?: string;
  data?: unknown;
}): boolean {
  if (event.type === 'tool_use') return true;
  if (event.type !== 'text') return false;
  return hasUserVisibleText((event.data as { text?: unknown } | null | undefined)?.text);
}

/**
 * 一次中断事件里最多连续自动重连几次。
 *
 * 额度模型是「连续失败上限 + 滑动时间窗硬上限」两层：
 *  - 连续 5 次重连都没能让模型产出任何东西 → 判定真的连不上，停下等人。
 *  - 中间只要有一次**模型有实质产出**（assistant 文本 / 工具调用），连续失败计数归零，
 *    后面又可以再来 5 次。
 *  - 但同一滑动时间窗（30 分钟）内最多自动重连 20 次；真人再发消息、手动 Retry 或重置
 *    会话会立即清零窗口，过期记录也会随时间自然滑出。这样「每次只产出一点又断」仍受硬
 *    上界保护，而持续推进的长任务或跨小时运行的定时任务不会被旧过载永久锁死。
 *  - 会话累计仍只用于展示，不直接做限制；真正的硬边界是连续失败上限与滑动时间窗。
 *
 * 为什么这样比「按人话充值」对：判据落在「是否在推进」而不是「人说了几句话」。长
 * 任务跑一小时不说话时不该被扣光额度；而真正连不上时，5 次退避（约 3+6+12+20+20
 * ≈ 61 秒）已经足够穿过瞬时抖动，再试下去只是烧钱。
 */
export const INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS = 5;

/** 同一滑动时间窗内最多允许多少次自动重连；有模型产出也不会重置该窗口计数。 */
export const INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS = 20;

/** 滑动时间窗长度（ms）：超过该时长的历史自动续跑记录自然滑出，不再锁死后续长任务或定时轮次。 */
export const INTERRUPTED_TURN_EPISODE_WINDOW_MS = 30 * 60_000;

/** 首次续跑前的退避基数。 */
const RESUME_BACKOFF_BASE_MS = 3_000;
/** 单次退避上限。 */
const RESUME_BACKOFF_MAX_MS = 20_000;
/** jitter 幅度（±25%），打散同一台机器上多会话同时被打断后的锁步重试。 */
const RESUME_BACKOFF_JITTER_RATIO = 0.25;

/**
 * 第 `attempt` 次自动续跑前该等多久（attempt 从 1 起）。
 *
 * 与 maker-core 的 `overloadRetryDelayMs` 同形（指数 + 对称 jitter + 封顶在 jitter
 * 之后），但**不复用**它：那份的常量是按「容量拒绝、额度照扣」调的（2s 起、封顶
 * 30s、4 次），本份要穿过网络抖动、节奏不同。刻意不为了共享代码把两组语义不同的
 * 常量捆在一起。
 *
 * 退避本身就是两次重连的间隔保证，所以这里**不再另设 min-interval**——那会把
 * 「连续重试 5 次」直接掐死在第 2 次。
 *
 * `random` 可注入，让单测能断言确定的边界值。
 */
export function interruptedTurnResumeDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(RESUME_BACKOFF_BASE_MS * 2 ** exponent, RESUME_BACKOFF_MAX_MS);
  const factor = 1 + (random() * 2 - 1) * RESUME_BACKOFF_JITTER_RATIO;
  return Math.min(Math.round(base * factor), RESUME_BACKOFF_MAX_MS);
}

/**
 * 授予一次重连时回传的进度信息。全部会一路透到 UI：进行中态显示
 * 「重新连接中 attempt/maxAttempts」，展开详情显示原因 + 本轮次数 + 会话累计。
 */
export interface InterruptedTurnResumeProgress {
  /** 本轮连续第几次重连（从 1 起）。 */
  attempt: number;
  /** 本轮上限（= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS，随记录落库以免改常量后旧记录失真）。 */
  maxAttempts: number;
  /** 本会话累计自动重连次数（只增，不设上限，仅用于展示）。 */
  sessionTotal: number;
  /** 当前自动重连 attempt 的进程内单调 token；只用于异步生命周期归属，不展示。 */
  attemptToken: number;
  /** 本次人工介入周期内第几次自动重连。 */
  episodeAttempt: number;
  /** 本次人工介入周期的硬上限（模型组按候选上限计）。 */
  maxEpisodeAttempts: number;
  /** 本次人工介入周期内是否已经确认切换过来源（用于区分单源过载兜底与多源耗尽）。 */
  sourceSwitched?: true;
}

export type InterruptedTurnResumeDecision =
  | ({ action: 'resume'; delayMs: number } & InterruptedTurnResumeProgress)
  | {
      action: 'exhausted';
      reason: 'consecutive' | 'episode';
      consecutiveAttempts: number;
      episodeAttempts: number;
    }
  | { action: 'skip'; why: 'disabled' | 'superseded' | 'pending' };

interface GuardLogger {
  debug: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

interface SessionGuardState {
  /** 本轮连续重连次数（模型有产出 / 人工介入 / 新一轮自动任务即归零）。 */
  consecutiveAttempts: number;
  /**
   * 本轮当前模型的安全护栏拒答重试次数。
   * 刻意不随被拒轮次中的部分文本 / tool_use 产出归零，避免「先泄漏部分内容再被拒」
   * 绕过单模型 1 次干净重试上限或让智能路由/伙伴永不触发换模型；仅在切到新来源、
   * 真实用户发送、新一轮自动任务或会话重置时归零。
   */
  safetyRefusalAttempts: number;
  /** 当前滑动时间窗内的自动重连时间戳；模型有产出不归零，过期自然滑出，人工介入立即清空。 */
  episodeAttemptTimestamps: number[];
  /** 会话累计自动重连次数（只增，仅展示）。 */
  sessionTotalResumes: number;
  lastTurnStartAt: number;
  lastUserSendAt: number;
  /** 最新获准 attempt；直到真人介入、会话重置或更新 attempt 才失效。 */
  currentAttemptToken: number | null;
  /** 尚未被新 turn 接走或明确失败的 attempt。 */
  pendingAttemptToken: number | null;
  /** 本次人工介入周期内已确认切换过一次来源；用户发新消息、新自动轮次或重置会话时清零。 */
  sourceSwitched: boolean;
  exhaustedWarned: boolean;
  /** 本会话已在本进程观察到至少一次实质性 assistant 产出（文本或工具调用）；重置会话时清零。 */
  hasObservedProgress: boolean;
  /** Provider-group reservations that have not yet become a real resume. */
  externalRecoveryClaims: number;
}

export interface InterruptedTurnAutoResumeGuardDeps {
  /** kill switch（interrupted-turn-auto-resume-store，默认开启）。 */
  /** Whether this session's interrupted turns are auto-resumed (a model-group task can be on while the setting is off). */
  isEnabled: (sessionId: string) => boolean;
  log: GuardLogger;
  /** 可注入时钟，单测用；默认 Date.now。 */
  now?: () => number;
  /** 可注入随机源，单测用；默认 Math.random（只用于退避 jitter）。 */
  random?: () => number;
}

export type ExternalAutomaticRecoveryDecision =
  | { action: 'allow'; attempt: number; maxAttempts: number; episodeAttempt: number; maxEpisodeAttempts: number }
  | { action: 'exhausted'; reason: 'consecutive' | 'episode'; consecutiveAttempts: number; episodeAttempts: number };

/**
 * 中断自动续跑的决策器。
 *
 * 与 `SilentStopAutoResumeGuard` 保持相似形状（pending attempt 去重、陈旧保护、
 * 可注入依赖）好让两处一起读，但额度语义完全不同：这里同时限制连续失败与一次
 * 人工介入周期的总次数，后者保证自动续跑绝对有限。
 *
 * 纯内存状态（app 重启即复位），无 IO；全部依赖可注入，便于单测。
 */
export class InterruptedTurnAutoResumeGuard {
  private readonly sessions = new Map<string, SessionGuardState>();

  constructor(private readonly deps: InterruptedTurnAutoResumeGuardDeps) {}

  /**
   * Consume the same bounded budget for recovery paths that do not create a
   * normal interrupted-turn attempt token (for example provider-group
   * failover). Progress and real user input still reset the same counters.
   */
  claimExternalAutomaticRecovery(sessionId: string): ExternalAutomaticRecoveryDecision {
    const s = this.state(sessionId);
    const now = this.now();
    const episodeAttempts = this.pruneEpisodeWindow(s, now);
    const exhaustedReason = episodeAttempts >= INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS
      ? 'episode' : s.consecutiveAttempts >= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS
        ? 'consecutive' : null;
    if (exhaustedReason) {
      if (!s.exhaustedWarned) {
        s.exhaustedWarned = true;
        this.deps.log.warn('automatic recovery budget exhausted', {
          sessionId, reason: exhaustedReason,
          consecutiveAttempts: s.consecutiveAttempts,
          episodeAttempts,
        });
      }
      return { action: 'exhausted', reason: exhaustedReason,
        consecutiveAttempts: s.consecutiveAttempts, episodeAttempts };
    }
    s.consecutiveAttempts += 1;
    s.episodeAttemptTimestamps.push(now);
    s.sessionTotalResumes += 1;
    s.externalRecoveryClaims += 1;
    return { action: 'allow', attempt: s.consecutiveAttempts,
      maxAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      episodeAttempt: s.episodeAttemptTimestamps.length,
      maxEpisodeAttempts: INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS };
  }

  /** Return a provider-group reservation declined before it became a real resume. */
  releaseExternalAutomaticRecovery(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.externalRecoveryClaims <= 0) return false;
    s.externalRecoveryClaims -= 1;
    s.consecutiveAttempts = Math.max(0, s.consecutiveAttempts - 1);
    s.episodeAttemptTimestamps.pop();
    s.sessionTotalResumes = Math.max(0, s.sessionTotalResumes - 1);
    const episodeAttempts = this.pruneEpisodeWindow(s, this.now());
    if (s.exhaustedWarned && episodeAttempts < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS
      && s.consecutiveAttempts < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS) {
      s.exhaustedWarned = false;
    }
    return true;
  }

  /** Mark a provider-group reservation as used by a real group handoff. */
  commitExternalAutomaticRecovery(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.externalRecoveryClaims <= 0) return false;
    s.externalRecoveryClaims -= 1;
    return true;
  }

  isBudgetExhausted(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    const episodeAttempts = this.pruneEpisodeWindow(s, this.now());
    return Boolean(s.exhaustedWarned && (
      episodeAttempts >= INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS ||
      s.consecutiveAttempts >= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS
    ));
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private pruneEpisodeWindow(
    s: SessionGuardState,
    now: number,
    maxEpisodeAttempts = INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
    maxConsecutiveAttempts = INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
    currentConsecutive = s.consecutiveAttempts,
  ): number {
    if (s.episodeAttemptTimestamps.length > 0) {
      const cutoff = now - INTERRUPTED_TURN_EPISODE_WINDOW_MS;
      s.episodeAttemptTimestamps = s.episodeAttemptTimestamps.filter((ts) => ts > cutoff);
    }
    if (
      s.exhaustedWarned &&
      s.episodeAttemptTimestamps.length < maxEpisodeAttempts &&
      currentConsecutive < maxConsecutiveAttempts
    ) {
      s.exhaustedWarned = false;
    }
    return s.episodeAttemptTimestamps.length;
  }

  private state(sessionId: string): SessionGuardState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        consecutiveAttempts: 0,
        safetyRefusalAttempts: 0,
        episodeAttemptTimestamps: [],
        sessionTotalResumes: 0,
        lastTurnStartAt: 0,
        lastUserSendAt: 0,
        currentAttemptToken: null,
        pendingAttemptToken: null,
        sourceSwitched: false,
        exhaustedWarned: false,
        hasObservedProgress: false,
        externalRecoveryClaims: 0,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /**
   * 模型产出了实质内容（assistant 文本 / 工具调用）→ 连续失败计数归零。
   *
   * 这是整个额度模型的核心：**判据是「是否在推进」**。调用点必须只覆盖真实产出，
   * 不能把 thinking / 空消息 / 我们自己补发的续跑指令算进去，否则计数永不累积、
   * 「连不上就停下」这条保证会失效。
   *
   * 热路径友好：O(1)、无 IO、无日志（每条 assistant 消息与每次工具调用都会调）。
   */
  noteProgress(sessionId: string, attemptToken?: number): boolean {
    const s = this.sessions.get(sessionId) ?? (attemptToken === undefined ? this.state(sessionId) : undefined);
    if (!s) return false;
    // 显式 token 必须严格属于当前 attempt。真人发送 / clear 会把 current 清成 null；
    // 这之后旧 turn 的迟到 text/tool 仍带旧 token，不能因为“当前没有 owner”就被接纳。
    if (attemptToken !== undefined) {
      if (s.currentAttemptToken !== attemptToken) return false;
    } else if (s.currentAttemptToken !== null) {
      return false;
    }
    s.hasObservedProgress = true;
    if (s.consecutiveAttempts === 0) return true;
    s.consecutiveAttempts = 0;
    s.exhaustedWarned = false;
    return true;
  }

  /** 本会话是否在本进程已观察到至少一次实质性 assistant 产出（用于区分已进展/已建立会话与全新首拍）。 */
  hasObservedProgress(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hasObservedProgress === true;
  }

  /** A confirmed source change starts a fresh consecutive retry budget, but keeps the episode total. */
  noteSourceSwitched(sessionId: string, attemptToken: number): void {
    if (this.noteProgress(sessionId, attemptToken)) {
      const s = this.sessions.get(sessionId);
      if (s) {
        s.sourceSwitched = true;
        s.safetyRefusalAttempts = 0;
      }
    }
  }

  /**
   * 真实用户消息发出 → 连续失败计数与滑动时间窗一并归零（人工介入是新起点）。
   * 自动补发的续跑指令**绝不能**调用本方法（调用方靠 `isAutoResumeUserMessage`
   * 排除），否则等于自己给自己重置，连续失败上限就形同虚设。
   */
  noteUserSend(sessionId: string): void {
    const s = this.state(sessionId);
    s.consecutiveAttempts = 0;
    s.safetyRefusalAttempts = 0;
    s.episodeAttemptTimestamps = [];
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.sourceSwitched = false;
    s.exhaustedWarned = false;
    s.externalRecoveryClaims = 0;
    s.lastUserSendAt = this.now();
  }

  /**
   * 后台自动输入（定时任务、协同消息、工具直投等，非自动续跑）开启新一轮独立 turn：
   * 重置上一轮残留的连续失败计数与陈旧 attempt 归属，避免早先的连续失败让后续新轮次
   * 0 次重试直接报错；同时保留滑动时间窗内的 episodeAttemptTimestamps，不推进
   * lastUserSendAt，确保自动输入无法绕过窗口硬上限。
   */
  noteAutomaticTurn(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.consecutiveAttempts = 0;
    s.safetyRefusalAttempts = 0;
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.sourceSwitched = false;
    s.externalRecoveryClaims = 0;
    this.pruneEpisodeWindow(s, this.now());
  }

  /**
   * 新 turn 开始，记录时间做陈旧判定。
   *
   * 未携带 host token 的 status 可能只是 terminal error 之后补发的旧事件，不能清掉
   * 已排期的自动续跑；生产事件转发会据 token 选择性清理，旧测试/其它显式调用保持
   * 默认清 pending 的兼容语义。
   */
  noteTurnStarted(sessionId: string, opts?: { clearPending?: boolean }): void {
    const s = this.state(sessionId);
    s.lastTurnStartAt = this.now();
    if (opts?.clearPending === false) return;
    s.pendingAttemptToken = null;
  }

  /**
   * 自动续跑真正产生了属于自己的首个事件。
   *
   * 不能只依赖 status(isRunning=true)：Pi 进程退出、Claude 空响应等路径可能直接
   * 发 terminal error。首个带 token 的事件就是 provider 已接受该 attempt 的最早
   * 可靠边界；清 pending 后，下一次 terminal error 才能继续消耗预算，而旧 token
   * 或真人接管后的迟到事件不会碰当前 attempt。
   */
  noteAttemptEvent(sessionId: string, attemptToken: number): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.currentAttemptToken !== attemptToken) return false;
    if (s.pendingAttemptToken !== attemptToken) return false;
    s.pendingAttemptToken = null;
    s.lastTurnStartAt = this.now();
    return true;
  }

  /**
   * 自动续跑 turn 到达终态后退休 token owner。
   *
   * 首个 token 事件只证明 provider 已接受 attempt，不能在那里清 owner：同一个
   * turn 后续的 text/tool_use 仍需用该 token 结算。终态之后再清 owner，既拒绝
   * 迟到的旧 token 事件，也允许后续 scheduler/goal/Orca 等无 token 自动 turn 的
   * 实质产出重置连续失败计数。
   */
  noteAttemptSettled(sessionId: string, attemptToken: number): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.currentAttemptToken !== attemptToken) return false;
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    return true;
  }

  /**
   * 自动续跑投递失败时清 pending，避免卡死后续决策。
   * 计数不回退（安全方向：宁可少试一次，不可无限试）。
   */
  noteResumeSendFailed(sessionId: string, attemptToken: number): boolean {
    const s = this.state(sessionId);
    if (
      s.currentAttemptToken !== attemptToken ||
      s.pendingAttemptToken !== attemptToken
    ) {
      return false;
    }
    s.pendingAttemptToken = null;
    // No provider event was observed for this attempt, so its token must not
    // block substantive progress from a later untagged automatic turn
    // (scheduler/goal/Orca). A stale tokened event is still rejected because
    // currentAttemptToken is cleared here.
    s.currentAttemptToken = null;
    return true;
  }

  /**
   * 会话被重置（/clear）或中止（abort）时调用。清 pendingResume 并记录时刻，使
   * 退避窗口内已排期的续跑判为 superseded，不往清空 / 已喊停的会话里注入消息。
   * 连续计数一并归零：那是上一段上下文的账。
   */
  noteSessionReset(sessionId: string): void {
    const s = this.state(sessionId);
    s.currentAttemptToken = null;
    s.pendingAttemptToken = null;
    s.consecutiveAttempts = 0;
    s.safetyRefusalAttempts = 0;
    s.episodeAttemptTimestamps = [];
    s.sourceSwitched = false;
    s.exhaustedWarned = false;
    s.hasObservedProgress = false;
    s.externalRecoveryClaims = 0;
    s.lastUserSendAt = this.now();
  }

  /** 迟到的异步结果只能结算自己那一轮。 */
  isCurrentAttempt(sessionId: string, attemptToken: number): boolean {
    return this.sessions.get(sessionId)?.currentAttemptToken === attemptToken;
  }

  /**
   * 对一次「turn 被打断」做决策。`erroredAt` 是该 terminal error 的观察时刻，用于
   * 陈旧判定（其后用户已发消息 / 新 turn 已开始 → superseded）。
   *
   * 返回 resume 时已内部累加计数并置 pendingResume，调用方负责在 `delayMs` 后实际
   * 补发，并在补发前**再复核一次**会话状态（退避窗口内用户介入的概率不低）。
   */
  onInterruptedTurn(
    sessionId: string,
    erroredAt: number,
    options?: {
      enabled?: boolean;
      maxConsecutiveAttempts?: number;
      maxEpisodeAttempts?: number;
      countAsSafetyRefusal?: boolean;
    },
  ): InterruptedTurnResumeDecision {
    const s = this.state(sessionId);
    if (!(options?.enabled ?? this.deps.isEnabled(sessionId))) {
      this.deps.log.debug('interrupted-turn auto-resume disabled by kill switch', { sessionId });
      return { action: 'skip', why: 'disabled' };
    }
    if (s.pendingAttemptToken !== null) {
      this.deps.log.debug('interrupted-turn duplicate error while resume pending', { sessionId });
      return { action: 'skip', why: 'pending' };
    }
    if (s.lastUserSendAt > erroredAt || s.lastTurnStartAt > erroredAt) {
      this.deps.log.debug('interrupted-turn resume superseded by newer activity', {
        sessionId,
        erroredAt,
        lastUserSendAt: s.lastUserSendAt,
        lastTurnStartAt: s.lastTurnStartAt,
      });
      return { action: 'skip', why: 'superseded' };
    }
    const now = this.now();
    const maxEpisodeAttempts = options?.maxEpisodeAttempts ?? INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS;
    const maxConsecutiveAttempts = options?.maxConsecutiveAttempts ?? INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS;
    const isSafetyRefusal = options?.countAsSafetyRefusal === true;
    const currentConsecutive = isSafetyRefusal ? s.safetyRefusalAttempts : s.consecutiveAttempts;
    const episodeAttempts = this.pruneEpisodeWindow(
      s,
      now,
      maxEpisodeAttempts,
      maxConsecutiveAttempts,
      currentConsecutive,
    );
    const exhaustedReason =
      episodeAttempts >= maxEpisodeAttempts
        ? 'episode'
        : currentConsecutive >= maxConsecutiveAttempts
          ? 'consecutive'
          : null;
    if (exhaustedReason) {
      if (!s.exhaustedWarned) {
        s.exhaustedWarned = true;
        this.deps.log.warn(
          'interrupted-turn auto-resume exhausted',
          {
            sessionId,
            reason: exhaustedReason,
            consecutiveAttempts: currentConsecutive,
            episodeAttempts,
          },
        );
      }
      return {
        action: 'exhausted',
        reason: exhaustedReason,
        consecutiveAttempts: currentConsecutive,
        episodeAttempts,
      };
    }
    // A safety refusal has its own budget; it must not also spend the ordinary reconnect budget.
    if (isSafetyRefusal) s.safetyRefusalAttempts += 1;
    else s.consecutiveAttempts += 1;
    s.episodeAttemptTimestamps.push(now);
    const nextEpisodeAttempts = s.episodeAttemptTimestamps.length;
    s.sessionTotalResumes += 1;
    const attemptToken = s.sessionTotalResumes;
    s.currentAttemptToken = attemptToken;
    s.pendingAttemptToken = attemptToken;
    const attempt = isSafetyRefusal ? s.safetyRefusalAttempts : s.consecutiveAttempts;
    const delayMs = interruptedTurnResumeDelayMs(attempt, this.deps.random);
    this.deps.log.debug('interrupted-turn auto-resume granted', {
      sessionId,
      attempt,
      maxAttempts: maxConsecutiveAttempts,
      episodeAttempt: nextEpisodeAttempts,
      maxEpisodeAttempts,
      sessionTotal: s.sessionTotalResumes,
      attemptToken,
      delayMs,
    });
    return {
      action: 'resume',
      attempt,
      maxAttempts: maxConsecutiveAttempts,
      episodeAttempt: nextEpisodeAttempts,
      maxEpisodeAttempts,
      sessionTotal: s.sessionTotalResumes,
      attemptToken,
      delayMs,
      ...(s.sourceSwitched ? { sourceSwitched: true as const } : {}),
    };
  }
}
