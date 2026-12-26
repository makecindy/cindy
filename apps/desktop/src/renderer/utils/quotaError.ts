import { readProviderAccountLimitCode } from '@cindy/maker-shared/error-redaction';
import type { TFunction } from 'i18next';
import { providerLimitFromMessage as sharedProviderLimit } from '../../shared/providerErrors';

export { isQuotaExhaustedErrorMessage } from '../../shared/providerErrors';

const RATE_LIMIT_PREFIX = /^(?:(?:HTTP\s+)?429(?:\s+Too Many Requests)?|(?:[\w.-]+ )?API error \(429\)|API error: (?:Request rejected \(429\)|429))\s*[:·]?$/i;

type ProviderError = { type?: unknown; status?: unknown; code?: unknown; message?: unknown };
type ProviderResponse = ProviderError & { error?: ProviderError };

function responseLimitCode(response: ProviderResponse, body: string) {
  return readProviderAccountLimitCode(429, body)
    ?? (response.error && typeof response.code === 'string'
      ? readProviderAccountLimitCode(429, JSON.stringify({ code: response.code }))
      : undefined);
}

function responsesBridgeLimitCode(response: ProviderResponse) {
  if (response.error?.type !== 'rate_limit_error') return;
  const codexUpstream = response.type === undefined && response.error.code === 'upstream_error';
  if (response.type !== 'error' && !codexUpstream) return;
  const upstream = response.error.message;
  if (typeof upstream !== 'string' || !upstream.trimStart().startsWith('{')) return;
  try {
    const receipt = JSON.parse(upstream);
    const code = responseLimitCode(receipt, upstream);
    if (code || typeof receipt.error !== 'string') return code;
    if (receipt.error === 'ExceededBudget') return 'budget_exceeded';
    return readProviderAccountLimitCode(429, JSON.stringify({ code: receipt.error }));
  } catch {
    return undefined;
  }
}

function isOtherHttpCode(code: unknown): boolean {
  if (typeof code !== 'number' && typeof code !== 'string') return false;
  const value = String(code).trim();
  return /^[1-5]\d{2}$/.test(value) && value !== '429';
}

export function providerLimitFromMessage(message: string): ReturnType<typeof sharedProviderLimit> {
  const limit = sharedProviderLimit(message);
  if (!message.includes('rate_limit_')) return limit;
  const start = message.indexOf('{');
  if (start < 0) return limit;
  const prefix = message.slice(0, start).trim();
  if (prefix && !RATE_LIMIT_PREFIX.test(prefix)) return limit;
  const body = message.slice(start);
  try {
    const response = JSON.parse(body) as ProviderResponse;
    const error = response.error ?? response;
    if ([response.status, error.status].some(status => status != null && status !== 429 && status !== '429')
      || isOtherHttpCode(response.code) || isOtherHttpCode(error.code)) {
      return limit === 'RATE_LIMITED' ? undefined : limit;
    }
    if (limit === 'RATE_LIMITED' || (error.type !== 'rate_limit_error' && error.type !== 'rate_limit_exceeded')) return limit;
    const code = responseLimitCode(response, body) ?? responsesBridgeLimitCode(response);
    return code && code !== 'rate_limit_exceeded' ? 'QUOTA_EXCEEDED' : 'RATE_LIMITED';
  } catch {
    return limit;
  }
}

export function providerRateLimitText(t: TFunction, resetAt: string | null): string {
  return resetAt
    ? t('settings.auxiliaryModels.http.429') + ' · ' + t('chat.subscriptionAccountError.poolRetryUntil', { resetAt })
    : t('providerError.RATE_LIMITED');
}
