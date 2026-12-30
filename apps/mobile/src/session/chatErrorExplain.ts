import type { TFunction } from 'i18next';
import {
  ACP_ACTION_REQUIRED_REASON,
  ACP_POLICY_REFUSAL_REASON,
  REQUEST_BUDGET_EXCEEDED_REASON,
  isAccountUsageLimitReachedText,
  classifyProviderLimitMessage,
  hasExplicitPaymentRequiredText,
  isProviderSafetyRefusalError,
  isRemoteCompactEncryptedContentError,
} from '@cindy/maker-shared/error-redaction';
import type { NoticeExplainContent } from './NoticeExplainSheet';

export type MobileChatErrorExplainKind =
  | 'providerSafetyRefusal'
  | 'overload'
  | 'streamInterrupted'
  | 'upstreamStatus'
  | 'modelAccessDenied'
  | 'providerQuotaExceeded'
  | 'usageLimit'
  | 'encryptedContent'
  | 'failedSamplingAttempt';

const CINDY_GATEWAY_NAME_RE = /^cindy(?:\s+ai)?(?:\s*·.*)?$/i;
const UPSTREAM_STATUS_5XX_RE = /\b(5\d{2})\s+status code\b/i;
const OVERLOAD_TEXT_RE = /\bat capacity\b|\bcurrently overloaded\b|\boverloaded_error\b|(?<!- free space on that volume: )\b529\b/i;
const STREAM_INTERRUPTED_RE =
  /Response API in-stream error|^\s*(?:stream disconnected before completion:\s*stream closed before response\.completed|The request failed during streaming\.?)\s*$/i;
const RECONNECT_ATTEMPT_RE = /\bReconnecting(?:\.{3}|…)\s*\d+\s*\/\s*\d+\b/i;
const NETWORKISH_RE =
  /(?<!- free space on that volume: )\b50[234]\b|Bad Gateway|\bService(?:\s+is)?(?:\s+temporarily)?\s+Unavailable\b|\bmodel(?:'s)?\s+availability\s+is\s+(?:currently\s+)?degraded\b|Gateway Time-?out|upstream unreachable|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|EAI_AGAIN|fetch failed|network error|socket hang up|AggregateError|Request timed out|^API Error:\s*The operation timed out|^The operation timed out|stream ended before a terminal|Connection error|upstream stream error/i;
const INVALID_ENCRYPTED_CONTENT_RE = /invalid_encrypted_content/i;

export function resolveMobileExternalProviderName({
  providerId,
  providerName,
}: {
  providerId?: string | null;
  providerName?: string | null;
}): string | undefined {
  const id = providerId?.trim() || null;
  if (id === 'xd') return undefined;
  if (id === 'anthropic') return 'Anthropic';
  if (id === 'openai') return 'OpenAI';
  const explicit = providerName?.trim();
  if (explicit && !CINDY_GATEWAY_NAME_RE.test(explicit)) return explicit;
  return undefined;
}

export function buildMobileChatErrorExplain(
  kind: MobileChatErrorExplainKind,
  t: TFunction,
  options?: { providerName?: string; status?: string },
): NoticeExplainContent {
  const provider = options?.providerName?.trim() || undefined;
  const status = options?.status;
  const vars: Record<string, string> = {
    ...(provider ? { provider } : {}),
    ...(status ? { status } : {}),
  };
  const prefix = `message.errorExplain.${kind}`;
  const summaryKey =
    kind !== 'failedSamplingAttempt' && provider
      ? `${prefix}.summaryWithProvider`
      : `${prefix}.summary`;
  return {
    title: t(`${prefix}.title`, vars),
    summary: t(summaryKey, vars),
    causesTitle: t('message.modelMismatch.infoCausesTitle'),
    causes: [t(`${prefix}.cause1`, vars), t(`${prefix}.cause2`, vars)],
    actionsTitle: t('message.modelMismatch.infoActionsTitle'),
    actions: [t(`${prefix}.action1`, vars), t(`${prefix}.action2`, vars)],
  };
}

export function isMobileOverloadError(message: string, reason?: unknown): boolean {
  if (reason === 'upstream-overload' || reason === 'UPSTREAM_OVERLOADED' || reason === 'acp-overloaded') {
    return true;
  }
  return OVERLOAD_TEXT_RE.test(message);
}

export function isMobileStreamInterruptedError(message: string, reason?: unknown): boolean {
  return reason === 'upstream-stream-interrupted' || STREAM_INTERRUPTED_RE.test(message);
}

export function isMobileNetworkError(message: string): boolean {
  return RECONNECT_ATTEMPT_RE.test(message) || NETWORKISH_RE.test(message);
}

export function parseMobileUpstreamStatus(message: string): string | null {
  const match = UPSTREAM_STATUS_5XX_RE.exec(message);
  return match ? match[1] : null;
}

export function mobileProviderLimitFromMessage(message: string) {
  return classifyProviderLimitMessage(message, hasExplicitPaymentRequiredText(message));
}

export function isMobileQuotaExhaustedError(message: string): boolean {
  return mobileProviderLimitFromMessage(message) === 'QUOTA_EXCEEDED';
}

export function mobileRequestBudgetGuidance(reason: unknown, t: TFunction): string | null {
  return reason === REQUEST_BUDGET_EXCEEDED_REASON ? t('session.tail.requestBudgetExceeded') : null;
}

export function resolveMobileErrorExplain(
  {
    message,
    reason,
    providerId,
    providerName,
    hasUsageLimitWait,
  }: {
    message: string;
    reason?: unknown;
    providerId?: string | null;
    providerName?: string | null;
    hasUsageLimitWait?: boolean;
  },
  t: TFunction,
): NoticeExplainContent | null {
  const trimmed = message.trim();
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON) return null;
  if (!trimmed && !reason && !hasUsageLimitWait) return null;
  if (trimmed.startsWith('provider-rejected-before-dispatch:')) return null;
  if (trimmed.includes('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]')
    || trimmed.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')) return null;

  const provider = resolveMobileExternalProviderName({ providerId, providerName });
  const reasonStr = typeof reason === 'string' ? reason : undefined;

  const budgetGuidance = mobileRequestBudgetGuidance(reason, t);
  if (budgetGuidance) {
    if (providerId?.trim() === 'xd') return null;
    return { ...buildMobileChatErrorExplain('providerQuotaExceeded', t, { providerName: provider }), summary: budgetGuidance };
  }
  if (isProviderSafetyRefusalError(trimmed, reasonStr)) {
    return buildMobileChatErrorExplain('providerSafetyRefusal', t, { providerName: provider });
  }
  if (isRemoteCompactEncryptedContentError(trimmed, reason) || INVALID_ENCRYPTED_CONTENT_RE.test(trimmed)) {
    return buildMobileChatErrorExplain('encryptedContent', t, { providerName: provider });
  }
  if (reasonStr === 'user_model_access_denied') {
    return buildMobileChatErrorExplain('modelAccessDenied', t, { providerName: provider });
  }
  if (isMobileStreamInterruptedError(trimmed, reason)) {
    return buildMobileChatErrorExplain('streamInterrupted', t, { providerName: provider });
  }
  if (isMobileOverloadError(trimmed, reason)) {
    return buildMobileChatErrorExplain('overload', t, { providerName: provider });
  }
  const status = parseMobileUpstreamStatus(trimmed);
  if (status) {
    return buildMobileChatErrorExplain('upstreamStatus', t, { providerName: provider, status });
  }
  if (hasUsageLimitWait || reasonStr === 'acp-usage-limit' || isAccountUsageLimitReachedText(trimmed)) {
    return buildMobileChatErrorExplain('usageLimit', t, { providerName: provider });
  }
  if ((providerId?.trim() || null) !== 'xd' && isMobileQuotaExhaustedError(trimmed)) {
    return buildMobileChatErrorExplain('providerQuotaExceeded', t, { providerName: provider });
  }
  return null;
}
