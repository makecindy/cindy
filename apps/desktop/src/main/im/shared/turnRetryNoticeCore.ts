import { formatModelRecoveryAction, modelRetryCounts, readModelRequestRetry } from '@cindy/maker-shared/agent-input-projection';
import { parseOutputLimitDetails, isReasoningDominatedOutputLimit } from '@cindy/maker-shared';
/**
 * main/im/shared/turnRetryNoticeCore.ts
 * ---------------------------------------------------------------------------
 * 把「agent 正在自动重试」这类**非终止** error 事件翻成一行渠道可读的状态说明,
 * 供 Slack / Telegram hook 与飞书 / Discord 的进度区共用。
 *
 * 为什么需要它: 上游过载(Codex 的 `Selected model is at capacity` / Anthropic
 * 529)现在会被自动退避重试 —— Codex 由 maker-core 接管重投, Claude 由 SDK 自己
 * 重试, 两者都以 `isTerminal:false, willRetry:true` 的 error 事件透出进度
 * (见 maker-core 的 agents/shared/overload-error.ts)。桌面端 ErrorBanner 会显示
 * 「模型服务繁忙, 正在自动重试」, 但渠道侧此前对非终止 error 一律静默:
 *
 *   - hook 的进度快照只由 text / thinking / tool_use 事件驱动;
 *   - IM turnRunner 的 error 分支对非终止 error 直接 return。
 *
 * 而过载重投**只在本 turn 零产出时**发生(maker-core 的
 * currentTurnProducedOutput 守卫), 于是那段退避窗口(交互式约 22-38s)里过程区
 * 与正文都是空的, 渠道那条占位消息一个字都不变 —— 用户看到的就是"卡死了"。
 *
 * 保留过载和限流的专属文案。其他明确的重试事件共用自动重试进度，不外发供应商原文。
 *
 * 文案走 imText(`imBot.text.shared.*`), 跟随用户的 Cindy 界面语言, 发送时现取。
 */

import {
  hasExplicitPaymentRequiredText,
  isAccountUsageLimitReachedText,
  localizeUnavailableModelGroup,
  localizeSubscriptionAccountError,
  parseAgentErrorCode,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import {
  isAutoReviewConfirmUndeliveredNotice,
  isAutoReviewUnavailableNotice,
  isAutoReviewNoAvailableModelNotice,
  isAutoReviewQuotaExhaustedNotice,
  parseOverloadError,
  parseOverloadRetryProgress,
  parseTerminalRateLimitRetryProgress,
  parseToolLoopErrorDetails,
  TERMINAL_RATE_LIMIT_RETRY_REASON,
} from '@cindy/maker-core';

import { isQuotaExhaustedErrorMessage } from '../../../shared/providerErrors.js';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits.js';
import type { createImText } from './imTextCore.js';

/** IM 失败说明只定位当前 bot / 任务 / 路由，并给当前任务的恢复动作。 */
export interface QuotaFailureNoticeOptions {
  providerLabel?: string | null;
  modelLabel?: string;
  taskLabel?: string;
  botLabel?: string;
  /** 远端电脑的已缓存展示名（不含 share ID 或占位符），用于离线/拒访提示定位目标机器。 */
  deviceLabel?: string | null;
  surface: 'personal' | 'official';
  /** 只有个人富卡渠道的 /model 改当前任务；官方的 /model 改目录默认。 */
  supportsModelCommand?: boolean;
  /** 支持 /new 直接在当前聊天开启新任务（使用默认路由，跳过已离线的旧远端绑定）。 */
  supportsNewCommand?: boolean;
}

/**
 * 明确已收录于全 13 语言 `chat.remoteError.<CODE>` 的远端/设备互联/插件引擎错误码白名单。
 * 绝不为未知未来错误码拼出裸 `chat.remoteError.UNKNOWN` 键名。
 */
const LOCALIZABLE_REMOTE_ERROR_CODES: ReadonlySet<string> = new Set([
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_TIMEOUT',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_ACCESS_DENIED',
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_LINK_BUSY',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_EXPIRED',
  'REMOTE_AGENT_NOT_FOUND',
  'REMOTE_AGENT_BUSY',
  'REMOTE_AGENT_DEVICE_LIMIT',
  'REMOTE_AGENT_TOTAL_LIMIT',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_RESUME_UNAVAILABLE',
  'REMOTE_AGENT_RESUME_REJECTED',
  'REMOTE_AGENT_INVALID',
  'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_FORK_FAILED',
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_UNAVAILABLE',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  'REMOTE_AGENT_GROUP_USAGE_LIMIT',
  'REMOTE_AGENT_GROUP_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_FULL',
  'REMOTE_DAEMON_CLOSED',
  'REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED',
  'REMOTE_COMPAT_MODE_UNSUPPORTED',
  'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE',
  'REMOTE_LOCAL_ONLY_PROVIDER',
  'REMOTE_HOST_PROXY_FORWARD_UNAVAILABLE',
  'REMOTE_MODEL_SWITCH_ROUTE_CHANGE',
  'REMOTE_NATIVE_OAUTH_UNAVAILABLE',
  'REMOTE_PI_CONTEXT_PROFILE_UNAVAILABLE',
  'REMOTE_PROVIDER_UNSUPPORTED',
  'REMOTE_PROVIDER_UPDATING',
  'REMOTE_WORKDIR_UNAVAILABLE',
  'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE',
  'DEVICE_LINK_BUSY',
  'DEVICE_LINK_CONTROL_DISABLED',
  'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
  'DEVICE_LINK_MEDIA_ACCESS_DENIED',
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED',
  'MODEL_SELECTION_UNAVAILABLE',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

/** 适合在 IM 卡片里附带当前来源/任务定位与换模型（或 /new）指引的远端路由故障。 */
const REMOTE_AGENT_ROUTE_SWITCH_CODES: ReadonlySet<string> = new Set([
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_ACCESS_DENIED',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_UNAVAILABLE',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  'REMOTE_AGENT_GROUP_UNAVAILABLE',
  'REMOTE_AGENT_GROUP_FULL',
  'REMOTE_AGENT_RESUME_UNAVAILABLE',
  'REMOTE_AGENT_RESUME_REJECTED',
  'DEVICE_LINK_CONTROL_DISABLED',
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED',
]);

/** 与 hook-control dispatcher 共用的远端故障结构化日志白名单（小写稳定标签，不含用户内容或主机路径）。 */
export const REMOTE_AGENT_LOGGABLE_ERROR_REASONS: ReadonlySet<string> = new Set(
  Array.from(LOCALIZABLE_REMOTE_ERROR_CODES, (code) => code.toLowerCase()),
);

function terminalErrorRecord(data: unknown): {
  message: string;
  errorStatus?: number;
  codexErrorInfo?: string;
  sdkError?: string;
  reason?: string;
} {
  const record =
    data && typeof data === 'object'
      ? (data as {
          message?: unknown;
          errorStatus?: unknown;
          codexErrorInfo?: unknown;
          sdkError?: unknown;
          reason?: unknown;
        })
      : null;
  // 判**值**而不是判 key 是否存在: 上游 payload 带一个 message: undefined 时, 'in' 判定
  // 会成立并 String(undefined) 出字面量 "undefined" 给用户看, 同时让过载文案映射取决于这个
  // 意外字符串而不是真实内容(copilot 低置信提示)。null / undefined 一律退回 String(data)。
  const message =
    record?.message !== undefined && record.message !== null
      ? String(record.message)
      : String(data);
  return {
    message,
    ...(typeof record?.errorStatus === 'number' ? { errorStatus: record.errorStatus } : {}),
    ...(typeof record?.codexErrorInfo === 'string' ? { codexErrorInfo: record.codexErrorInfo } : {}),
    ...(typeof record?.sdkError === 'string' ? { sdkError: record.sdkError } : {}),
    ...(typeof record?.reason === 'string' ? { reason: record.reason } : {}),
  };
}

/**
 * 终态错误是不是「供应商账号的额度 / 花费上限 / 余额用完了」。
 *
 * 文案判据复用 shared 的 `isQuotaExhaustedErrorMessage`(桌面错误横幅同一份, 底层是 Codex
 * 终态重投、伙伴候选恢复共用的 maker-shared 判定), 只额外认上游给出的结构化信号, 不在
 * 这里另写一套措辞表。普通 429 限流不算 —— 那类错误等一会儿就好, 换供应商不是正确出口。
 */
export function isQuotaExhaustionFailure(data: unknown): boolean {
  if (data === null || data === undefined) return false;
  const e = terminalErrorRecord(data);
  if (e.reason === 'provider_quota_limit' || e.reason === 'acp-usage-limit') return true;
  if (e.sdkError === 'billing_error') return true;
  if (e.codexErrorInfo === 'usageLimitExceeded') return true;
  if (e.errorStatus === 402) return true;
  return isQuotaExhaustedErrorMessage(e.message);
}

/** 从终态或启动期错误里提取已收录的远端/设备互联/插件引擎结构化错误码（统一走共享解析器，不手写正则）。 */
export function extractRemoteAgentErrorCode(data: unknown): string | null {
  if (data === null || data === undefined) return null;
  const { message } = terminalErrorRecord(data);
  if (!message) return null;
  const limitKey = remoteAgentLimitErrorKey(message);
  if (limitKey) {
    const code = limitKey.slice('chat.remoteError.'.length);
    return LOCALIZABLE_REMOTE_ERROR_CODES.has(code) ? code : null;
  }
  const parsed = parseAgentErrorCode(message);
  if (!parsed || !LOCALIZABLE_REMOTE_ERROR_CODES.has(parsed.code)) return null;
  return parsed.code;
}

/** 是否为已知的可本地化远端/设备互联/插件引擎错误（包含被 IPC / LAZY_CREATE_FAILED 包装的诊断文本）。 */
export function isRemoteAgentFailure(data: unknown): boolean {
  return extractRemoteAgentErrorCode(data) !== null;
}

/** 对应的结构化日志分类标签（如 `remote_agent_offline`），避免 hook 主日志落为 `unclassified`。 */
export function remoteAgentFailureLogReason(data: unknown): string | null {
  const code = extractRemoteAgentErrorCode(data);
  return code ? code.toLowerCase() : null;
}

/** Localize the existing turn decisions using this host’s locale. */
export function createTurnRetryNotices(
  imText: ReturnType<typeof createImText>,
  getLocale: () => string | undefined,
) {
  /**
   * Auto 档「自动审批不可用」-> 渠道说明。
   *
   * 这不是自动重试,但同样是**非终止** error 携带的会话级状态,渠道侧此前对非终止 error
   * 一律静默 —— 于是 Slack / Telegram 上的用户只会看到工具一个接一个被拒、没有任何原因
   * (codex P1 of #1574)。少打断只能建议切到完全访问,不能建议默认权限:
   * 那一档在 Pi 上问得更多,在 Claude / Codex 上也不会少问联网和提权。完全访问风险更高,必须点明。
   * 个人微信每轮都挂逐条确认策略,三个 Harness 都不允许在该策略下使用完全访问;
   * 微信提示不建议切档,只要求直接确认。
   *
   * 判据走 maker-core 的单点函数,不在这里匹配英文原文或自己拼 `[CODE]` 前缀;文案与桌面端
   * 同名提示同句, 跟随界面语言。
   */
  function autoReviewUnavailableNotice(message: string, channel?: string): string | null {
    if (isAutoReviewQuotaExhaustedNotice(message)) return imText('imBot.text.shared.retry.autoReviewQuotaExhausted');
    if (isAutoReviewNoAvailableModelNotice(message)) {
      return imText('imBot.text.shared.retry.autoReviewNoAvailableModel');
    }
    if (isAutoReviewUnavailableNotice(message)) {
      return channel === 'wechat'
        ? imText('imBot.text.shared.retry.autoReviewUnavailableWechat')
        : imText('imBot.text.shared.retry.autoReviewUnavailable');
    }
    if (isAutoReviewConfirmUndeliveredNotice(message)) {
      return imText('imBot.text.shared.retry.autoReviewConfirmUndelivered');
    }
    return null;
  }

  /** 已知的非终止自动重试事件 -> 渠道侧本地化进度；其它错误保持静默。 */
  function turnRetryNotice(data: unknown, options?: { channel?: string }): string | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { message?: unknown; reason?: unknown; isTerminal?: unknown; willRetry?: unknown };
    if (record.isTerminal === true || record.willRetry === false) return null;
    const message = typeof record.message === 'string' ? record.message : '';
    const reason = typeof record.reason === 'string' ? record.reason : undefined;
    const autoReviewNotice = autoReviewUnavailableNotice(message, options?.channel);
    if (autoReviewNotice) return autoReviewNotice;
    const retry = readModelRequestRetry(data);
    const rateLimitProgress = parseTerminalRateLimitRetryProgress(message, reason)
      ?? (reason === TERMINAL_RATE_LIMIT_RETRY_REASON ? modelRetryCounts(retry?.attempt, retry?.maxAttempts) : null);
    if (rateLimitProgress) {
      return imText('imBot.text.shared.retry.rateLimitRetrying', {
        attempt: rateLimitProgress.attempt,
        maxAttempts: rateLimitProgress.maxAttempts,
      });
    }
    const overload = overloadRetryNotice(data);
    if (overload) return overload;
    return retry ? formatModelRecoveryAction({ recoveryAction: 'retry', ...retry }, true, imText) : null;
  }

  /**
   * 非终止 error 事件的 data -> 状态说明文案; 不是"正在自动重试的过载错误"时返回
   * null(调用方保持原有静默)。
   *
   * 调用方必须**先**用 isTerminalAgentErrorEvent 排除终止型错误: 退避耗尽后的终止
   * error 文案一样命中过载判定, 但那时该走失败收口, 不是"正在重试"。
   */
  function overloadRetryNotice(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { message?: unknown; errorStatus?: unknown; codexErrorInfo?: unknown };
    const message = typeof record.message === 'string' ? record.message : '';
    const errorStatus = typeof record.errorStatus === 'number' ? record.errorStatus : undefined;
    // 结构化 tag 一并取: codex 改过载文案后, 只认文案会让整段退避窗口(约 22-38s)在
    // 渠道侧重新变回"一个字都不动", 也就是本文件开头描述的那个"卡死了"观感复发。
    const codexErrorInfo =
      typeof record.codexErrorInfo === 'string' ? record.codexErrorInfo : undefined;
    // 空 payload 守卫也要算上 tag, 否则「无 message + 只有结构化 tag」会被提前挡掉。
    if (message.length === 0 && errorStatus === undefined && codexErrorInfo === undefined) return null;
    if (parseOverloadError(message, errorStatus, codexErrorInfo) === null) return null;
    const retry = readModelRequestRetry(data);
    const progress = parseOverloadRetryProgress(message) ?? modelRetryCounts(retry?.attempt, retry?.maxAttempts);
    // 次数缺省(上游没带 attempt/max_retries)时不编造分母, 只说明正在重试。
    return progress
      ? imText('imBot.text.shared.retry.overloadRetrying', {
        attempt: progress.attempt,
        maxAttempts: progress.maxAttempts,
      })
      : imText('imBot.text.shared.retry.overloadRetryingNoCount');
  }

  /** An early progress notice can be shown without consuming the channel's existing recovery budget. */
  function countsAsInTurnOverloadRetry(data: unknown): boolean {
    return (data as { retryProgressOnly?: unknown } | null)?.retryProgressOnly !== true
      && overloadRetryNotice(data) !== null;
  }

  /**
   * 终止型过载错误 -> 渠道可读的失败说明; 非过载错误返回 null(调用方沿用原文)。
   *
   * 渠道侧与桌面端的处境不同: 桌面端 ErrorBanner 上有「重试」按钮, 而**桌面端点
   * 重试起的是一个新 turn, 结果不会回流到渠道**(渠道消息以 turn 的 requestId 为
   * 键, 那一轮已经收口)。所以这里必须把"在原渠道重发这条消息"说出来 —— 否则用户
   * 在桌面端点了重试、任务确实在跑, 但渠道那条消息永远停在失败上, 只能干等。
   */
  function overloadFailureNotice(
    message: string,
    errorStatus?: number,
    codexErrorInfo?: string,
  ): string | null {
    if (parseOverloadError(message, errorStatus, codexErrorInfo) === null) return null;
    // 刻意**不**声称"自动重试多次后仍未成功": 走到终态的原因不止预算耗尽, 还包括
    // "本 turn 已有产出所以不重投"(maker-core 的 currentTurnProducedOutput 守卫)与接管
    // 条件不满足, 那些情况下一次自动重试都没发生过(review #844 codex P1)。真重试过时
    // 用户已经在退避窗口里看过「正在自动重试（N/M）」那一行, 终态只需要给下一步。
    // 与桌面端 ErrorBanner 的 overloadBusy 文案同口径。
    return imText('imBot.text.shared.retry.overloadFailed');
  }

  /**
   * 终态 tool-loop 保护 -> 渠道可读的安全说明。
   *
   * maker-core 同时保留了稳定 reason 和受限 toolLoop 结构, 但 message 仍可能带有
   * `missing_required_field` 等内部分类。这里只根据白名单后的 kind/count 生成安全文案,
   * 绝不把原始 loopHint 外发。
   */
  function toolLoopFailureNotice(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { reason?: unknown; toolLoop?: unknown };
    if (record.reason !== 'tool_use_loop_detected') return null;

    const details = parseToolLoopErrorDetails(record.toolLoop);
    if (!details) {
      return imText('imBot.text.shared.toolLoop.generic');
    }

    // 次数取自循环检测阈值, 不会是 1, 所以用普通变量 n 而不走复数分支。
    switch (details.kind) {
      case 'consecutive':
        return imText('imBot.text.shared.toolLoop.consecutive', { n: details.count });
      case 'pingpong':
        return imText('imBot.text.shared.toolLoop.pingpong', { n: details.count });
      case 'rotation':
        return imText('imBot.text.shared.toolLoop.rotation', { n: details.count });
      case 'contract':
        return imText('imBot.text.shared.toolLoop.contract', { n: details.count });
    }
  }

  /**
   * 额度类失败说明的固定开头(当前界面语言)。hook 主日志只记失败类别(原文可能带用户内容),
   * dispatcher 据此把这类失败记成 provider-quota-exhausted, 而不是 unclassified。
   */
  function quotaFailureNoticePrefix(): string {
    return imText('imBot.text.shared.quota.prefix');
  }

  const SPEND_CAP_RE = /\bspend(?:ing)?[-_ ]?cap\b/i;
  const USAGE_LIMIT_RE = /\busage\s+limit\b/i;



  /** Only the subscription backend's token-parse rejection calls for reconnecting ChatGPT. */
  function openAiSubscriptionReconnectNotice(data: unknown, providerId: string | null): string | null {
    if (providerId !== 'openai') return null;
    const { errorStatus, message } = terminalErrorRecord(data);
    if (!(errorStatus === 401 || (errorStatus === undefined && /\b401\b/.test(message)))) return null;
    if (!/\bunauthorized_unknown\b|could not parse your authentication token/i.test(message)) return null;
    return imText('imBot.text.shared.openAiReconnect');
  }

  /**
   * 脱敏本地化订阅账号启动/限额错误（如 `[SUBSCRIPTION_ACCOUNT_LIMITED]\nresetAtMs=...`）。
   * 复用 maker-shared 单一解析逻辑与 `chat.subscriptionAccountError.*` 词库：只输出受控文案
   * 与格式化后的未来重置时间，不透传原始错误正文、账号标识或凭据。
   */
  function subscriptionAccountErrorNotice(data: unknown): string | null {
    if (data === null || data === undefined) return null;
    const message = data instanceof Error ? data.message : terminalErrorRecord(data).message;
    if (!message) return null;
    return localizeSubscriptionAccountError(
      message,
      (key, vars) => imText(key, vars),
      getLocale(),
    );
  }

  function quotaRecoveryHint(options: QuotaFailureNoticeOptions): string {
    return options.surface === 'personal' && options.supportsModelCommand
      ? imText('imBot.text.shared.quota.recoveryModelCommand')
      : imText('imBot.text.shared.quota.recoveryOpenTask');
  }

  function quotaFailureNotice(
    data: unknown,
    options: QuotaFailureNoticeOptions,
  ): string | null {
    if (!isQuotaExhaustionFailure(data)) return null;
    const { message, codexErrorInfo, reason, errorStatus, sdkError } = terminalErrorRecord(data);
    const explicitPaymentError =
      errorStatus === 402 || sdkError === 'billing_error' || hasExplicitPaymentRequiredText(message);
    const headlineKey = SPEND_CAP_RE.test(message)
      ? 'imBot.text.shared.quota.headlineSpendCap'
      : !explicitPaymentError && (
            codexErrorInfo === 'usageLimitExceeded'
            || reason === 'acp-usage-limit'
            || USAGE_LIMIT_RE.test(message)
            || isAccountUsageLimitReachedText(message)
          )
        ? 'imBot.text.shared.quota.headlineUsageLimit'
        : 'imBot.text.shared.quota.headlineBalance';
    const display = (value: string | null | undefined): string =>
      redactSensitiveText(value?.replace(/\s+/g, ' ').trim() ?? '').slice(0, 100);
    const label = display(options.providerLabel);
    const who = label
      ? imText('imBot.text.shared.quota.namedProvider', { name: label })
      : imText('imBot.text.shared.quota.currentProvider');
    const bot = display(options.botLabel) || imText(options.surface === 'official'
      ? 'imBot.text.shared.quota.officialBot'
      : 'imBot.text.shared.quota.personalBot');
    return [
      imText(headlineKey, { prefix: quotaFailureNoticePrefix(), who }),
      options.modelLabel
        ? imText('imBot.text.shared.quota.sourceWithModel', { bot, model: display(options.modelLabel) })
        : imText('imBot.text.shared.quota.source', { bot }),
      ...(options.taskLabel ? [imText('imBot.text.shared.quota.task', { task: display(options.taskLabel) })] : []),
      ...(SPEND_CAP_RE.test(message) ? [imText('imBot.text.shared.quota.spendCapHint')] : []),
      quotaRecoveryHint(options),
    ].join('\n');
  }

  function remoteAgentRecoveryHint(options: QuotaFailureNoticeOptions): string {
    if (options.surface === 'personal' && options.supportsModelCommand) {
      return imText('imBot.text.shared.remoteAgent.recoveryModelCommand');
    }
    if (options.surface === 'official' && options.supportsNewCommand) {
      return imText('imBot.text.shared.remoteAgent.recoveryOpenTaskOrNew');
    }
    return imText('imBot.text.shared.remoteAgent.recoveryOpenTask');
  }

  function remoteAgentFailureNotice(
    data: unknown,
    options?: QuotaFailureNoticeOptions,
  ): string | null {
    const code = extractRemoteAgentErrorCode(data);
    if (!code) return null;
    const { message } = terminalErrorRecord(data);
    const display = (value: string | null | undefined): string =>
      redactSensitiveText(value?.replace(/\s+/g, ' ').trim() ?? '').slice(0, 100);
    const device = display(options?.deviceLabel);
    const unavailableGroup =
      code === 'MODEL_SELECTION_UNAVAILABLE'
        ? localizeUnavailableModelGroup(message, (key, vars) => imText(key, vars))
        : null;
    const headline = unavailableGroup
      ?? (code === 'REMOTE_AGENT_OFFLINE' && device
        ? imText('imBot.text.shared.remoteAgent.offlineNamed', { device })
        : code === 'REMOTE_AGENT_ACCESS_DENIED' && device
          ? imText('imBot.text.shared.remoteAgent.accessDeniedNamed', { device })
          : code === 'REMOTE_AGENT_UNRESPONSIVE' && device
            ? imText('imBot.text.shared.remoteAgent.unresponsiveNamed', { device })
            : imText(`chat.remoteError.${code}`));
    if (!options || !REMOTE_AGENT_ROUTE_SWITCH_CODES.has(code)) {
      return headline;
    }
    const bot = display(options.botLabel) || imText(options.surface === 'official'
      ? 'imBot.text.shared.quota.officialBot'
      : 'imBot.text.shared.quota.personalBot');
    return [
      headline,
      options.modelLabel
        ? imText('imBot.text.shared.quota.sourceWithModel', { bot, model: display(options.modelLabel) })
        : imText('imBot.text.shared.quota.source', { bot }),
      ...(options.taskLabel ? [imText('imBot.text.shared.quota.task', { task: display(options.taskLabel) })] : []),
      remoteAgentRecoveryHint(options),
    ].join('\n');
  }

  /**
   * 终态 error 事件的 data -> 渠道要展示的失败文案: 已知 reason 与过载类使用可操作说明,
   * 其它错误沿用上游原文。额度指引须由 IM 调用方显式传入入口选项，避免定时任务的
   * 运行记录与通知误用 bot 命令和设置路径。
   *
   * 单独抽出来是因为渠道侧有**两条**终态收口路径 —— 用户 turn 的 handleTurnErrorAsync
   * 与调度转播的 finalizeTranspond。此前只有前者做了映射, 定时任务的卡片在重试耗尽
   * 时仍会从本地化进度突然跳回 `Selected model is at capacity...`(review #844 codex
   * P1)。两边共用本函数, 顺带保证 errorStatus(Anthropic 529 只有状态码、message 里
   * 不一定带 529)不被丢掉。
   */
  function terminalErrorText(data: unknown, options?: QuotaFailureNoticeOptions): string {
    if (data && typeof data === 'object' && 'reason' in data && data.reason === 'output-limit') {
      const details = parseOutputLimitDetails((data as { outputLimit?: unknown }).outputLimit);
      const usage = details
        ? details.reasoningTokens === undefined
          ? imText('imBot.text.shared.outputLimit.usage', { outputTokens: details.outputTokens })
          : imText('imBot.text.shared.outputLimit.usageWithReasoning', {
            outputTokens: details.outputTokens,
            reasoningTokens: details.reasoningTokens,
          })
        : '';
      const guidance = details && isReasoningDominatedOutputLimit(details)
        ? imText('imBot.text.shared.outputLimit.reasoningDominated')
        : imText('imBot.text.shared.outputLimit.generic');
      // 句间是否留空格随语言而定(中日文不留), 由 join 文案决定。
      return usage ? imText('imBot.text.shared.outputLimit.join', { usage, guidance }) : guidance;
    }
    if (data && typeof data === 'object' && 'reason' in data && data.reason === 'silent-stop-exhausted') {
      return imText('imBot.text.shared.outputLimit.silentStopExhausted');
    }
    const { message, errorStatus, codexErrorInfo } = terminalErrorRecord(data);
    // Providers return this rejection either as plain text or inside a JSON error envelope.
    if (/(?:^|"message"\s*:\s*")Audio input is not (?:supported for this request|available)\.?(?:"|$)/i.test(message.trim())) {
      return imText('imBot.text.shared.audioInputUnavailable');
    }
    return (
      toolLoopFailureNotice(data) ??
      overloadFailureNotice(message, errorStatus, codexErrorInfo) ??
      (options ? subscriptionAccountErrorNotice(data) : null) ??
      (options ? quotaFailureNotice(data, options) : null) ??
      remoteAgentFailureNotice(data, options) ??
      (data && typeof data === 'object' && 'reason' in data
        && (data.reason === 'UPSTREAM_OVERLOADED' || data.reason === 'acp-overloaded')
        ? imText('imBot.text.shared.retry.overloadFailed')
        : null) ??
      message
    );
  }

  return {
    turnRetryNotice,
    overloadRetryNotice,
    countsAsInTurnOverloadRetry,
    overloadFailureNotice,
    quotaFailureNoticePrefix,
    openAiSubscriptionReconnectNotice,
    subscriptionAccountErrorNotice,
    quotaFailureNotice,
    remoteAgentFailureNotice,
    terminalErrorText,
  };
}
