import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { shouldExplainUnreadableAcpMedia } from '@cindy/maker-shared/message-presentation';
import { formatModelRecoveryAction, modelRetryCounts, readModelRequestRetry } from '@cindy/maker-shared/agent-input-projection';
import { parseOutputLimitDetails, isReasoningDominatedOutputLimit } from '@cindy/maker-shared';

import {
  ACP_ACTION_REQUIRED_REASON,
  formatAcpActionRequiredMessage,
  readAcpActionRequiredDetails,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  hasExplicitPaymentRequiredText,
  isAccountUsageLimitReachedText,
  isAcpAccountLicenseRequiredError,
  isAcpAccountVerificationRequiredError,
  isAcpSignInRequiredStartupError,
  isAcpTransientExecutorStepErrorMessage,
  localizeUnavailableModelGroup,
  parseAgentErrorCode,
  redactSensitiveText,
  REQUEST_BUDGET_EXCEEDED_REASON,
} from '@cindy/maker-shared/error-redaction';
import { isCodexModelAccessDeniedMessage } from '@cindy/maker-shared/model-access-error';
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
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { createImText } from './imTextCore.js';

type SignInEngine = Pick<PluginEngineView, 'name' | 'accounts'>
  & Partial<Pick<PluginEngineView, 'providerId' | 'ghostId' | 'harnessBrand'>>;

export interface QuotaFailureNoticeOptions {
  providerLabel?: string | null;
  modelLabel?: string;
  taskLabel?: string;
  botLabel?: string;
  deviceLabel?: string | null;
  surface: 'personal' | 'official';
  supportsModelCommand?: boolean;
  supportsNewCommand?: boolean;
}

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
  'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED',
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
  'PLUGIN_ENGINE_RESUME_TIMEOUT',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED',
  'MODEL_SELECTION_UNAVAILABLE',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

const REMOTE_AGENT_ROUTE_SWITCH_CODES: ReadonlySet<string> = new Set([
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_ACCESS_DENIED',
  'REMOTE_AGENT_UNRESPONSIVE',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
  'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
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

export function isQuotaExhaustionFailure(data: unknown): boolean {
  if (data === null || data === undefined) return false;
  const e = terminalErrorRecord(data);
  if (e.reason === 'provider_quota_limit' || e.reason === 'acp-usage-limit') return true;
  if (e.sdkError === 'billing_error') return true;
  if (e.codexErrorInfo === 'usageLimitExceeded') return true;
  if (e.errorStatus === 402) return true;
  return isQuotaExhaustedErrorMessage(e.message);
}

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

export function isRemoteAgentFailure(data: unknown): boolean {
  return extractRemoteAgentErrorCode(data) !== null;
}

export function remoteAgentFailureLogReason(data: unknown): string | null {
  const code = extractRemoteAgentErrorCode(data);
  return code ? code.toLowerCase() : null;
}

export function createTurnRetryNotices(
  imText: ReturnType<typeof createImText>,
  getLocale: () => string | undefined,
) {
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

  function overloadRetryNotice(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { message?: unknown; errorStatus?: unknown; codexErrorInfo?: unknown };
    const message = typeof record.message === 'string' ? record.message : '';
    const errorStatus = typeof record.errorStatus === 'number' ? record.errorStatus : undefined;
    const codexErrorInfo =
      typeof record.codexErrorInfo === 'string' ? record.codexErrorInfo : undefined;
    if (message.length === 0 && errorStatus === undefined && codexErrorInfo === undefined) return null;
    if (parseOverloadError(message, errorStatus, codexErrorInfo) === null) return null;
    const retry = readModelRequestRetry(data);
    const progress = parseOverloadRetryProgress(message) ?? modelRetryCounts(retry?.attempt, retry?.maxAttempts);
    return progress
      ? imText('imBot.text.shared.retry.overloadRetrying', {
        attempt: progress.attempt,
        maxAttempts: progress.maxAttempts,
      })
      : imText('imBot.text.shared.retry.overloadRetryingNoCount');
  }

  function countsAsInTurnOverloadRetry(data: unknown): boolean {
    return (data as { retryProgressOnly?: unknown } | null)?.retryProgressOnly !== true
      && overloadRetryNotice(data) !== null;
  }

  function overloadFailureNotice(
    message: string,
    errorStatus?: number,
    codexErrorInfo?: string,
  ): string | null {
    if (parseOverloadError(message, errorStatus, codexErrorInfo) === null) return null;
    return imText('imBot.text.shared.retry.overloadFailed');
  }

  function toolLoopFailureNotice(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { reason?: unknown; toolLoop?: unknown };
    if (record.reason !== 'tool_use_loop_detected') return null;

    const details = parseToolLoopErrorDetails(record.toolLoop);
    if (!details) {
      return imText('imBot.text.shared.toolLoop.generic');
    }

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

  function quotaFailureNoticePrefix(): string {
    return imText('imBot.text.shared.quota.prefix');
  }

  const SPEND_CAP_RE = /\bspend(?:ing)?[-_ ]?cap\b/i;
  const USAGE_LIMIT_RE = /\busage\s+limit\b/i;



  function openAiSubscriptionReconnectNotice(data: unknown, providerId: string | null): string | null {
    if (providerId !== 'openai') return null;
    const { errorStatus, message } = terminalErrorRecord(data);
    if (!(errorStatus === 401 || (errorStatus === undefined && /\b401\b/.test(message)))) return null;
    if (!/\bunauthorized_unknown\b|could not parse your authentication token/i.test(message)) return null;
    return imText('imBot.text.shared.openAiReconnect');
  }

  function subscriptionAccountErrorNotice(data: unknown, engine?: SignInEngine): string | null {
    if (data === null || data === undefined) return null;
    const { message, reason } = terminalErrorRecord(data);
    if (!message) return null;
    if (engine && !engine.accounts?.methods.length && (
      isAcpSignInRequiredStartupError(message)
      || parseAgentErrorCode(message)?.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
      || (reason === 'acp-auth-required'
        && !isAcpAccountVerificationRequiredError(message, reason)
        && !isAcpAccountLicenseRequiredError(message, reason))
    )) {
      return imText('chat.errorBanner.pluginLoginRequired', { pluginName: engine.name });
    }
    return localizeSubscriptionSelectionError(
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
    const headline = (isCodexModelAccessDeniedMessage(message) ? imText('chat.errorBanner.modelAccessDenied') : null)
      ?? unavailableGroup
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

  function actionRequiredNotice(data: unknown, engine?: SignInEngine): string | null {
    if (!data || typeof data !== 'object' || !('reason' in data) || data.reason !== ACP_ACTION_REQUIRED_REASON) return null;
    const { message, actionRequired } = data as { message?: unknown; actionRequired?: unknown };
    const name = engine?.providerId
      ? pluginEngineHarnessName({ ...engine, providerId: engine.providerId })
      : engine?.name ?? imText('newChat.pluginEngines.genericName');
    return typeof message === 'string'
      ? formatAcpActionRequiredMessage(message, readAcpActionRequiredDetails(actionRequired), getLocale() ?? 'en', name)
      : null;
  }

  function terminalErrorNotice(
    data: unknown,
    options?: QuotaFailureNoticeOptions,
    engine?: SignInEngine,
    fromPersonalIm = false,
  ): string | null {
    const actionRequired = actionRequiredNotice(data, engine);
    if (actionRequired !== null) return actionRequired;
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
      return usage ? imText('imBot.text.shared.outputLimit.join', { usage, guidance }) : guidance;
    }
    if (data && typeof data === 'object' && 'reason' in data && data.reason === 'silent-stop-exhausted') {
      return imText('imBot.text.shared.outputLimit.silentStopExhausted');
    }
    const { message, errorStatus, codexErrorInfo, reason } = terminalErrorRecord(data);
    if (reason === REQUEST_BUDGET_EXCEEDED_REASON) return imText('chat.errorBanner.requestBudgetExceeded');
    if (reason === CLAUDE_SESSION_LOGIN_MISMATCH_REASON) return imText('chat.errorBanner.claudeSessionLoginMismatch');
    if (shouldExplainUnreadableAcpMedia(message, reason)) {
      return imText(fromPersonalIm || options?.surface === 'personal'
        ? 'chat.errorBanner.acpUnreadableMediaNewTask'
        : 'chat.errorBanner.acpUnreadableMedia');
    }
    if (isAcpTransientExecutorStepErrorMessage(message, reason)) {
      return imText('chat.errorBanner.acpExecutorStepInterrupted');
    }
    if (data && typeof data === 'object' && 'reason' in data
      && data.reason === 'provider-rejected-before-dispatch' && message === 'acp-image-prompt-too-large') {
      return imText('chat.errorBanner.acpImagePromptTooLarge');
    }
    if (/(?:^|"message"\s*:\s*")Audio input is not (?:supported for this request|available)\.?(?:"|$)/i.test(message.trim())) {
      return imText('imBot.text.shared.audioInputUnavailable');
    }
    return (
      toolLoopFailureNotice(data) ??
      overloadFailureNotice(message, errorStatus, codexErrorInfo) ??
      (options ? subscriptionAccountErrorNotice(data, engine) : null) ??
      (extractRemoteAgentErrorCode(data) === 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED'
        || extractRemoteAgentErrorCode(data) === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED'
        ? remoteAgentFailureNotice(data, options)
        : null) ??
      (options ? quotaFailureNotice(data, options) : null) ??
      remoteAgentFailureNotice(data, options) ??
      (data && typeof data === 'object' && 'reason' in data
        && (data.reason === 'UPSTREAM_OVERLOADED' || data.reason === 'acp-overloaded')
        ? imText('imBot.text.shared.retry.overloadFailed')
        : null) ??
      null
    );
  }

  function terminalErrorText(data: unknown, options?: QuotaFailureNoticeOptions): string {
    return terminalErrorNotice(data, options) ?? terminalErrorRecord(data).message;
  }

  function personalImTerminalErrorText(data: unknown, options?: QuotaFailureNoticeOptions): string {
    return terminalErrorNotice(data, options, undefined, true) ?? terminalErrorRecord(data).message;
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
    terminalErrorNotice,
    terminalErrorText,
    personalImTerminalErrorText,
    actionRequiredNotice,
  };
}
