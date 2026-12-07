/**
 * im/shared/overloadAutoRetry.ts
 * ---------------------------------------------------------------------------
 * 官方 Hook（hook-control/session-runner）与个人 IM（im/shared/turnRunner）
 * 共用的上游容量过载（`upstream-overload` / `acp-overloaded` / 529 / `at capacity`）
 * 外层自动重试与智能路由（`model-groups`）换源判定。
 *
 * 背景：
 * - Desktop 经 `AgentInputCoordinator` 派发的任务在遇到终态过载时，会按
 *   `docs/product-rules/model-groups.md` §4.1 & §4.5 执行：
 *   - 绑定开启自动换源的智能路由时：先原地重试最多 `MODEL_GROUP_SAME_SOURCE_RETRIES`（2）次
 *     （同池有健康兄弟账号时走短延迟切号），耗尽后立即（0ms）交由智能路由换到下一个可用来源
 *     （支持跨供应商、跨引擎、跨设备/位置与本机展开账号槽位）；若零产出且底层引擎已完成就地
 *     过载重试、同时同池无可切兄弟账号，直接 0ms 触发智能路由换源，不在单号上重复放大请求。
 *   - 普通任务（未绑智能路由或自动换源关闭）：受全局「中断后自动续跑」开关控制，在同源重试最多
 *     `CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS`（4）次；同池有健康兄弟账号时短延迟切号，单号零产出
 *     且底层已就地重试耗尽时立即收口不叠加外层重试。
 * - 官方 Hook 与个人 IM 直接调 `session.send`，绕开了 `AgentInputCoordinator`，通过本模块
 *   与 Desktop 保持一致的过载恢复语义。
 *
 * 边界约束：
 * - 大写 `UPSTREAM_OVERLOADED` 仅用于展示文案本地化（telegram-bot-parity.md），
 *   绝不触发自动重试或换源。
 * - 智能路由开启自动换源的任务不受全局 `interruptedTurnsResume === false` 阻断
 *   （`model-groups.md` §4.5）。
 * - 已有产出（文本/工具/思考）的重试或换源续跑必须发送 `CONTINUE_AFTER_ERROR_PROMPT`，
 *   绝不重放原用户消息（防重复工具副作用）。
 */

import { formatModelSourceSwitch } from '@cindy/maker-shared/agent-input-projection';
import { UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import type { OutputLimitDetails } from '@cindy/maker-shared';
import { extractNonSecretErrorSignals, parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { classifyTurnOverload, classifyTurnUsageLimit } from '../../goal-host/usageLimit.js';
import { isBillingDepletionError, isClaudeUsageLimitMessage } from '../../../shared/usageLimitRecovery.js';
import { readImRuntimePorts } from './runtimePorts.js';
import {
  interruptedTurnResumeDelayMs,
  isContinuationOnlyAutoResumeReason,
  type InterruptedTurnErrorSignals,
} from '../../maker-ipc/interruptedTurnAutoResume.js';
import {
  MODEL_GROUP_SAME_SOURCE_RETRIES,
  isBotCandidateUnavailable,
  isRemoteLocationUnavailableError,
  isRemoteUnconfirmedError,
  modelGroupFailureScope,
  modelGroupSwitchCause,
  type ModelGroupSwitchCause,
} from '../../maker-ipc/botCandidateRecovery.js';
import type { AgentInputToolLoopDetails } from '../../../shared/agentInputQueue.js';
import { MODEL_GROUP_LIMITS } from '../../../shared/modelGroups.js';
import type { ProviderGroupUsageLimit } from '../../../shared/providerGroup.js';
import { imText } from './imText.js';

/** 普通任务渠道外层过载自动重试上限（与 maker-core 过载退避同量级）。 */
export const CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS = 4;

/**
 * 智能路由任务单轮累计过载恢复硬上限（与 Desktop `interruptedTurnAutoResumeHooks` 同式：
 * 每个候选最多 2 次同源重试 + 1 次换源跳步）。
 */
export const CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS =
  MODEL_GROUP_LIMITS.candidates * (MODEL_GROUP_SAME_SOURCE_RETRIES + 1);

/**
 * 同池存在可切换的健康账号时的短延迟（ms）。
 * 留出底层 session 完成终态收尾（`isTurnRunning()` 归 false）的窗口后立即切号重试，
 * 不走同号长退避。
 */
export const CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS = 1_500;

function isOverloadAutoRetryEnabled(): boolean {
  try {
    return readImRuntimePorts().interruptedTurnsResume();
  } catch {
    // 非 Electron 完整环境（例如未 mock app.getPath 的单测）沿用默认开启。
    return true;
  }
}

/** 终态错误是否属于上游容量过载本身（不含全局开关判断，供延迟终态通知与恢复入口判定）。 */
export function isChannelOverloadError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  const dataReason =
    errorData &&
    typeof errorData === 'object' &&
    'reason' in errorData &&
    typeof (errorData as { reason?: unknown }).reason === 'string'
      ? (errorData as { reason: string }).reason
      : null;
  const reason = errorReason ?? dataReason;
  // 大写 UPSTREAM_OVERLOADED 是展示态映射 reason（telegram-bot-parity.md），绝不触发重试或换源。
  if (reason === 'UPSTREAM_OVERLOADED') return false;
  return (
    reason === UPSTREAM_OVERLOAD_REASON ||
    reason === 'acp-overloaded' ||
    classifyTurnOverload(errorData)
  );
}

/** 终态错误是否允许渠道层进入过载自动恢复（智能路由开启自动换源时不受全局自动续跑开关关闭阻断）。 */
export function isChannelOverloadRetryable(
  errorData: unknown,
  errorReason?: string | null,
  options?: { modelGroupAutoSwitch?: boolean },
): boolean {
  if (!options?.modelGroupAutoSwitch && !isOverloadAutoRetryEnabled()) return false;
  return isChannelOverloadError(errorData, errorReason);
}

export type ChannelOverloadRecoveryDecision =
  | { action: 'stop' }
  | {
      action: 'retry-same-source';
      /** 即将执行的同源重试序号（1-based，用于展示文案与日志）。 */
      attempt: number;
      /** 同源重试上限（普通任务 = 4；智能路由 = 2）。 */
      maxAttempts: number;
      delayMs: number;
    }
  | {
      action: 'switch-model-group';
      /** 换源触发立即执行（0ms，对齐 model-groups.md §4.1）。 */
      delayMs: 0;
      /** 本轮累计尝试上限（供 autoResumeInfo 审计记录）。 */
      maxTotalAttempts: number;
    };

/**
 * 结合当前来源已试次数、本轮累计尝试次数、是否有产出、底层是否已就地重试、同池能否换号、
 * 以及是否绑定开启自动换源的智能路由，决定本轮过载后的下一步动作。
 */
export function decideChannelOverloadRecovery(input: {
  errorData: unknown;
  errorReason?: string | null;
  sameSourceAttempt: number;
  totalAttempt?: number;
  maxSameSourceAttempts?: number;
  maxTotalAttempts?: number;
  hasOutput: boolean;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
  random?: () => number;
}): ChannelOverloadRecoveryDecision {
  const modelGroupAutoSwitch = input.modelGroupAutoSwitch === true;
  if (!isChannelOverloadRetryable(input.errorData, input.errorReason, { modelGroupAutoSwitch })) {
    return { action: 'stop' };
  }
  const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
  if (modelGroupAutoSwitch) {
    const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
    if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };
    // 零产出且底层已完成就地过载重试、同时同池无可切兄弟账号：直接 0ms 走智能路由换源，
    // 不在已过载单号上叠加徒劳的同源重试。
    if (!input.hasOutput && input.hadInTurnOverloadRetry && !input.canSwitchAccount) {
      return { action: 'switch-model-group', delayMs: 0, maxTotalAttempts };
    }
    const maxSameSource = input.maxSameSourceAttempts ?? MODEL_GROUP_SAME_SOURCE_RETRIES;
    if (input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: channelOverloadRetryDelayMs(attempt, input.canSwitchAccount, input.random),
      };
    }
    return { action: 'switch-model-group', delayMs: 0, maxTotalAttempts };
  }
  const maxSameSource = input.maxSameSourceAttempts ?? CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS;
  if (input.sameSourceAttempt >= maxSameSource) return { action: 'stop' };
  if (!input.hasOutput && input.hadInTurnOverloadRetry && !input.canSwitchAccount) {
    return { action: 'stop' };
  }
  const attempt = input.sameSourceAttempt + 1;
  return {
    action: 'retry-same-source',
    attempt,
    maxAttempts: maxSameSource,
    delayMs: channelOverloadRetryDelayMs(attempt, input.canSwitchAccount, input.random),
  };
}

/** 结合已尝试次数、是否有产出、底层是否已重试以及能否同池换号，决定本次是否继续自动重试/换源。 */
export function shouldRetryChannelOverload(input: {
  errorData: unknown;
  errorReason?: string | null;
  attempt: number;
  totalAttempt?: number;
  maxAttempts?: number;
  hasOutput: boolean;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
}): boolean {
  return (
    decideChannelOverloadRecovery({
      errorData: input.errorData,
      errorReason: input.errorReason,
      sameSourceAttempt: input.attempt,
      totalAttempt: input.totalAttempt,
      maxSameSourceAttempts: input.maxAttempts,
      hasOutput: input.hasOutput,
      hadInTurnOverloadRetry: input.hadInTurnOverloadRetry,
      canSwitchAccount: input.canSwitchAccount,
      modelGroupAutoSwitch: input.modelGroupAutoSwitch,
    }).action !== 'stop'
  );
}

/** 第 `attempt` 次重试前的等待时长（attempt 从 1 起）。可换号时用短延迟，否则指数退避。 */
export function channelOverloadRetryDelayMs(
  attempt: number,
  canSwitchAccount: boolean,
  random: () => number = Math.random,
): number {
  if (canSwitchAccount) return CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS;
  return interruptedTurnResumeDelayMs(attempt, random);
}

/** Show the action the channel has actually scheduled, including switches before lookup completes. */
export function formatChannelRecoveryNotice(
  decision: Exclude<ChannelFallbackRecoveryDecision, { action: 'stop' }>,
  error: unknown,
): string {
  if (decision.action === 'switch-model-group') return imText('chat.routeRecovery.tryAnotherSource');
  const { attempt, maxAttempts } = decision;
  if (decision.requireAccountSwitch) return imText('chat.routeRecovery.tryAnotherSource');
  if (isChannelOverloadError(error)) return imText('imBot.text.shared.retry.overloadRetrying', { attempt, maxAttempts });
  return `${imText('chat.routeRecovery.retryCurrentSource')} · ${attempt}/${maxAttempts}`;
}

/** 渠道过程区的智能路由过载换源状态行（与 Desktop SystemCard 共用 12 语言文案）。 */
export function formatChannelOverloadSwitchNotice(sourceSwitch: {
  from: string;
  to: string;
}): string {
  return formatChannelSourceSwitchNotice(sourceSwitch, 'overload');
}

/** 渠道过程区的智能路由/伙伴换源状态行（与 Desktop SystemCard 共用 12 语言文案）。 */
export function formatChannelSourceSwitchNotice(
  sourceSwitch?: { from: string; to: string },
  cause: ModelGroupSwitchCause = 'overload',
): string {
  return sourceSwitch ? formatModelSourceSwitch({ ...sourceSwitch, cause }, imText) : imText('chat.routeRecovery.sourceSwitched');
}

const KNOWN_HTTP_ERROR_STATUS_RE =
  /(?:^|[\s:(])(?:http\s*|status(?:\s*code)?[\s:=]*)?(401|402|403|404|408|409|413|422|429|500|502|503|504|529)(?=[\s:),]|$)/i;

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readNumberField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractHttpStatusFromMessage(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match = KNOWN_HTTP_ERROR_STATUS_RE.exec(message);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readProviderGroupUsageLimit(
  raw: unknown,
  message: string | undefined,
): ProviderGroupUsageLimit | undefined {
  if (raw && typeof raw === 'object' && 'resetAtMs' in raw) {
    const resetAtMs = (raw as { resetAtMs?: unknown }).resetAtMs;
    return { resetAtMs: typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) ? resetAtMs : null };
  }
  if (raw === true || (typeof message === 'string' && /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(message))) {
    return { resetAtMs: null };
  }
  return undefined;
}

/**
 * 从个人 IM / 官方 Hook 的终态 error 事件数据或首派启动异常中抽取标准化故障信号。
 * 不吞掉 `UPSTREAM_OVERLOADED` 展示态 reason（telegram-bot-parity.md）。
 */
export function extractChannelTurnErrorSignals(
  errorData: unknown,
  errorReason?: string | null,
): InterruptedTurnErrorSignals {
  if (errorData instanceof Error) {
    const record = errorData as unknown as Record<string, unknown>;
    const message = errorData.message || String(errorData);
    const extracted = extractNonSecretErrorSignals(message);
    const reason = errorReason?.trim() || readStringField(record, 'reason');
    const sdkError = readStringField(record, 'sdkError')
      ?? readStringField(record, 'errorTag');
    const errorStatus = readNumberField(record, 'errorStatus')
      ?? readNumberField(record, 'status')
      ?? readNumberField(record, 'upstreamStatus')
      ?? extracted.errorStatus
      ?? extractHttpStatusFromMessage(message);
    const codexErrorInfo = readStringField(record, 'codexErrorInfo');
    const usageLimit = record.usageLimit === true || extracted.usageLimit === true || isClaudeUsageLimitMessage(message ?? '');
    const usageResetAt = readNumberField(record, 'usageResetAt');
    const pendingToolCount = readNumberField(record, 'pendingToolCount');
    const providerGroupUsageLimit = readProviderGroupUsageLimit(record.providerGroupUsageLimit, message);
    return {
      ...(reason ? { reason } : {}),
      ...(sdkError ? { sdkError } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(pendingToolCount !== undefined ? { pendingToolCount } : {}),
      ...(usageLimit ? { usageLimit: true } : {}),
      ...(usageResetAt !== undefined ? { usageResetAt } : {}),
      ...(codexErrorInfo ? { codexErrorInfo } : {}),
      ...(providerGroupUsageLimit ? { providerGroupUsageLimit } : {}),
      message,
    };
  }
  if (typeof errorData === 'string') {
    const extracted = extractNonSecretErrorSignals(errorData);
    const errorStatus = extracted.errorStatus ?? extractHttpStatusFromMessage(errorData);
    const reason = errorReason?.trim() || undefined;
    const providerGroupUsageLimit = readProviderGroupUsageLimit(undefined, errorData);
    return {
      ...(reason ? { reason } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(extracted.usageLimit || isClaudeUsageLimitMessage(errorData) ? { usageLimit: true } : {}),
      ...(providerGroupUsageLimit ? { providerGroupUsageLimit } : {}),
      message: errorData,
    };
  }
  if (errorData && typeof errorData === 'object') {
    const record = errorData as Record<string, unknown>;
    const message = readStringField(record, 'message')
      ?? readStringField(record, 'error')
      ?? (typeof record.message === 'string' ? record.message : undefined);
    const extracted = message ? extractNonSecretErrorSignals(message) : { usageLimit: false as const };
    const reason = errorReason?.trim() || readStringField(record, 'reason');
    const sdkError = readStringField(record, 'sdkError')
      ?? readStringField(record, 'errorTag');
    const errorStatus = readNumberField(record, 'errorStatus')
      ?? readNumberField(record, 'status')
      ?? readNumberField(record, 'upstreamStatus')
      ?? extracted.errorStatus
      ?? extractHttpStatusFromMessage(message);
    const codexErrorInfo = readStringField(record, 'codexErrorInfo');
    const usageLimit = record.usageLimit === true || extracted.usageLimit === true || isClaudeUsageLimitMessage(message ?? '');
    const usageResetAt = readNumberField(record, 'usageResetAt');
    const pendingToolCount = readNumberField(record, 'pendingToolCount');
    const toolLoop = record.toolLoop && typeof record.toolLoop === 'object'
      ? (record.toolLoop as AgentInputToolLoopDetails)
      : undefined;
    const outputLimit = record.outputLimit && typeof record.outputLimit === 'object'
      ? (record.outputLimit as OutputLimitDetails)
      : undefined;
    const providerGroupUsageLimit = readProviderGroupUsageLimit(record.providerGroupUsageLimit, message);
    return {
      ...(reason ? { reason } : {}),
      ...(sdkError ? { sdkError } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(pendingToolCount !== undefined ? { pendingToolCount } : {}),
      ...(usageLimit ? { usageLimit: true } : {}),
      ...(usageResetAt !== undefined ? { usageResetAt } : {}),
      ...(codexErrorInfo ? { codexErrorInfo } : {}),
      ...(toolLoop ? { toolLoop } : {}),
      ...(outputLimit ? { outputLimit } : {}),
      ...(providerGroupUsageLimit ? { providerGroupUsageLimit } : {}),
      ...(message ? { message } : {}),
    };
  }
  const reason = errorReason?.trim() || undefined;
  return reason ? { reason } : {};
}

const NON_FALLBACK_SESSION_CODES = new Set([
  'TURN_DISPATCH_UNCONFIRMED',
  'SESSION_CLOSED',
  'SESSION_CLOSING',
  'SESSION_ERROR',
  'SESSION_RUNNING',
]);

function isNonFallbackControlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown };
  return (
    rec.name === 'TurnDispatchUnconfirmedError' ||
    (typeof rec.code === 'string' && NON_FALLBACK_SESSION_CODES.has(rec.code))
  );
}

/**
 * 同步快速预判：终态错误是否可能被渠道过载重试、智能路由换源或伙伴静态备用链接管。
 * 接受状态未知的 TurnDispatchUnconfirmedError / REMOTE_AGENT_TIMEOUT 以及本地会话态错误
 * 严禁盲目重放或换源，直接排除。
 * 用于决定是否暂缓终态通知/错误收口；真正的路由绑定与策略判定由异步决策函数完成。
 */
export function isChannelFallbackCandidateError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  if (isNonFallbackControlError(errorData)) return false;
  const signals = extractChannelTurnErrorSignals(errorData, errorReason);
  if (signals.reason === 'UPSTREAM_OVERLOADED' || isRemoteUnconfirmedError(signals)) return false;
  if (isChannelOverloadError(errorData, errorReason)) return true;
  return modelGroupFailureScope(signals) !== null || isBotCandidateUnavailable(signals);
}

const PRE_DISPATCH_NON_FALLBACK_ERROR_NAMES = new Set([
  'AbortError',
  'BotRouteWaitingForIdleError',
  'ScheduledModelSelectionBusyError',
  'CredentialModeSwitchBusyError',
  'TurnPermissionPolicyUnsupportedError',
  'SessionCreationCleanupPendingError',
]);

const PRE_DISPATCH_STARTUP_FAILURE_CODES = new Set(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED']);

const PRE_DISPATCH_ACCOUNT_SWITCH_CODES = new Set([
  'SUBSCRIPTION_ACCOUNT_LIMITED',
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
  'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED',
  'SUBSCRIPTION_ACCOUNT_SIGNING_IN',
  'SUBSCRIPTION_POOL_MODEL_LIMITED',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

function isLocalControlPreDispatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; name?: unknown };
  if (typeof rec.name === 'string' && PRE_DISPATCH_NON_FALLBACK_ERROR_NAMES.has(rec.name)) return true;
  if (typeof rec.code === 'string' && rec.code.length > 0 && !PRE_DISPATCH_STARTUP_FAILURE_CODES.has(rec.code)) {
    return true;
  }
  return false;
}

/**
 * 启动前准备阶段（`companion.prepareSend` / `acquirePendingAgentSwitch` / `session.prepare`）的
 * 严格可接替判据：只接受明确的供应商/订阅账号/启动不可用信号，绝不把普通本地控制、IPC、
 * 忙等、会话关闭或无 reason 的未知内部错误当作 `'transient'` 触发换源。
 */
export function isPreDispatchFallbackCandidateError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  if (isNonFallbackControlError(errorData) || isLocalControlPreDispatchError(errorData)) return false;
  const signals = extractChannelTurnErrorSignals(errorData, errorReason);
  if (signals.reason === 'UPSTREAM_OVERLOADED' || isRemoteUnconfirmedError(signals)) return false;
  if (isChannelOverloadError(errorData, errorReason)) return true;
  if (signals.reason === 'provider-rejected-before-dispatch' && signals.errorStatus === 429) return true;
  const scope = modelGroupFailureScope(signals);
  return scope !== null && scope !== 'transient';
}

/**
 * 启动前准备阶段的同池订阅换号判据：只针对明确的订阅账号限额/不可用/计费耗尽错误
 * （排除整组耗尽 `REMOTE_AGENT_GROUP_USAGE_LIMIT` 与普通内部异常），防止无关错误触发换号重建。
 */
export function isPreDispatchAccountSwitchError(
  errorData: unknown,
  errorReason?: string | null,
): boolean {
  if (!isPreDispatchFallbackCandidateError(errorData, errorReason)) return false;
  const signals = extractChannelTurnErrorSignals(errorData, errorReason);
  const message = signals.message ?? '';
  if (Boolean(signals.providerGroupUsageLimit) || /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(message)) {
    return false;
  }
  const code = parseAgentErrorCode(message)?.code;
  if (code && PRE_DISPATCH_ACCOUNT_SWITCH_CODES.has(code)) return true;
  return (classifyTurnUsageLimit(signals) && !classifyTurnOverload(signals)) || isBillingDepletionError(signals);
}

export type ChannelFallbackRecoveryDecision =
  | { action: 'stop' }
  | {
      action: 'retry-same-source';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      /**
       * 已产出内容，或属于已受理续跑型中断（`turn_no_event_timeout` / `upstream_response_idle_timeout` /
       * `codex_reconnect_stalled` / `acp-agent-exited` / `remote_agent_closed` / `remote_agent_lost`），
       * 执行器必须发送 `CONTINUE_AFTER_ERROR_PROMPT`，不得按零产出重放原用户消息。
       */
      forceContinuation: boolean;
      /** 非过载账号限额 / 计费耗尽触发的同池换号重试：发送前若未能实际切号，不再在原耗尽账号上重发。 */
      requireAccountSwitch?: boolean;
    }
  | {
      action: 'switch-model-group';
      delayMs: 0;
      maxTotalAttempts: number;
      accountUnavailable: boolean;
      locationUnavailable: boolean;
      providerGroupExhausted: boolean;
      cause: ModelGroupSwitchCause;
      allowBotFallback: boolean;
      forceContinuation: boolean;
    };

/**
 * 统一的渠道故障恢复决策：
 * 1. 容量过载优先走既有的 `decideChannelOverloadRecovery`（保留先同源 2 次再换源、零产出单号 0ms 换源等口径）；
 * 2. 非过载故障（限额 429/usageLimit、欠费 402、鉴权 401/403、模型不可用、供应商组耗尽、瞬态 5xx/断流、首派被拒）：
 *    - 绑定开启自动换源的智能路由时：按 `modelGroupFailureScope` 决定立即换源（connection/model）或先同源重试 2 次再换源（transient）；
 *    - 未走智能路由自动换源但同池存在健康兄弟账号时：遇到账号限额或计费耗尽错误短延迟重试，由发送前 `prepareUnhealthySessionForSend` 换号交接；
 *    - 未绑智能路由但为伙伴任务时：按 `isBotCandidateUnavailable` 决定回落伙伴静态备用链。
 */
export function decideChannelFallbackRecovery(input: {
  errorData: unknown;
  errorReason?: string | null;
  sameSourceAttempt: number;
  totalAttempt?: number;
  maxSameSourceAttempts?: number;
  maxTotalAttempts?: number;
  hasOutput: boolean;
  hadInTurnOverloadRetry: boolean;
  canSwitchAccount: boolean;
  modelGroupAutoSwitch?: boolean;
  botFallback?: boolean;
  fromStartupFailure?: boolean;
  random?: () => number;
}): ChannelFallbackRecoveryDecision {
  if (isNonFallbackControlError(input.errorData)) return { action: 'stop' };
  if (input.fromStartupFailure && !isPreDispatchFallbackCandidateError(input.errorData, input.errorReason)) {
    return { action: 'stop' };
  }
  const signals = extractChannelTurnErrorSignals(input.errorData, input.errorReason);
  if (signals.reason === 'UPSTREAM_OVERLOADED' || isRemoteUnconfirmedError(signals)) return { action: 'stop' };
  const forceContinuation =
    input.hasOutput || (!input.fromStartupFailure && isContinuationOnlyAutoResumeReason(signals.reason));

  if (!input.fromStartupFailure && isChannelOverloadError(input.errorData, input.errorReason)) {
    const overloadDecision = decideChannelOverloadRecovery(input);
    if (overloadDecision.action === 'switch-model-group') {
      return {
        ...overloadDecision,
        accountUnavailable: false,
        locationUnavailable: false,
        providerGroupExhausted: false,
        cause: 'overload',
        allowBotFallback: input.botFallback === true,
        forceContinuation,
      };
    }
    if (overloadDecision.action === 'retry-same-source') {
      return { ...overloadDecision, forceContinuation };
    }
    // 未绑智能路由但为伙伴任务，且过载同源重试不适用/已耗尽时，允许伙伴静态备用链接替。
    if (input.botFallback === true && !input.modelGroupAutoSwitch && isBotCandidateUnavailable(signals)) {
      const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
      const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
      if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };
      return {
        action: 'switch-model-group',
        delayMs: 0,
        maxTotalAttempts,
        accountUnavailable: false,
        locationUnavailable: false,
        providerGroupExhausted: false,
        cause: 'overload',
        allowBotFallback: true,
        forceContinuation,
      };
    }
    return { action: 'stop' };
  }

  const totalAttempt = input.totalAttempt ?? input.sameSourceAttempt;
  const maxTotalAttempts = input.maxTotalAttempts ?? CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS;
  if (totalAttempt >= maxTotalAttempts) return { action: 'stop' };

  if (input.modelGroupAutoSwitch === true) {
    const scope = modelGroupFailureScope(signals);
    if (scope === null) return { action: 'stop' };
    const maxSameSource = input.maxSameSourceAttempts ?? MODEL_GROUP_SAME_SOURCE_RETRIES;
    if (!input.fromStartupFailure && scope === 'transient' && input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: interruptedTurnResumeDelayMs(attempt, input.random),
        forceContinuation,
      };
    }
    const providerGroupExhausted =
      Boolean(signals.providerGroupUsageLimit) ||
      /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(signals.message ?? '');
    return {
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts,
      accountUnavailable: scope === 'connection',
      locationUnavailable: isRemoteLocationUnavailableError(signals),
      providerGroupExhausted,
      cause: modelGroupSwitchCause(signals, scope),
      allowBotFallback: input.botFallback === true,
      forceContinuation,
    };
  }

  // 非过载账号限额 / 计费耗尽（如多账号订阅池或 Antigravity 插件账号池单个账号撞额度）：
  // 未走智能路由自动换源时，若同池仍有健康兄弟账号可接手，短延迟触发重试并由发送前
  // `prepareUnhealthySessionForSend` 完成换号交接（对齐桌面端 `UsageLimitAutoResume` 的 `canSwitchAccount` 路径）。
  const groupExhausted =
    Boolean(signals.providerGroupUsageLimit) ||
    /\[REMOTE_AGENT_GROUP_USAGE_LIMIT\]/.test(signals.message ?? '');
  if (
    !input.fromStartupFailure &&
    input.canSwitchAccount === true &&
    !groupExhausted &&
    modelGroupFailureScope(signals) !== null &&
    ((classifyTurnUsageLimit(signals) && !classifyTurnOverload(signals)) || isBillingDepletionError(signals))
  ) {
    const maxSameSource = input.maxSameSourceAttempts ?? CHANNEL_OVERLOAD_RETRY_MAX_ATTEMPTS;
    if (input.sameSourceAttempt < maxSameSource) {
      const attempt = input.sameSourceAttempt + 1;
      return {
        action: 'retry-same-source',
        attempt,
        maxAttempts: maxSameSource,
        delayMs: CHANNEL_OVERLOAD_ACCOUNT_SWITCH_DELAY_MS,
        forceContinuation,
        requireAccountSwitch: true,
      };
    }
  }

  if (input.botFallback === true && isBotCandidateUnavailable(signals)) {
    return {
      action: 'switch-model-group',
      delayMs: 0,
      maxTotalAttempts,
      accountUnavailable: false,
      locationUnavailable: isRemoteLocationUnavailableError(signals),
      providerGroupExhausted: false,
      cause: modelGroupSwitchCause(signals, null),
      allowBotFallback: true,
      forceContinuation,
    };
  }

  return { action: 'stop' };
}
