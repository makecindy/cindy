import { readProviderAccountLimitCode } from '@cindy/maker-shared/error-redaction';
import type { TFunction } from 'i18next';

export { isQuotaExhaustedErrorMessage } from '../../shared/providerErrors';

const RATE_LIMIT_PREFIX = /^(?:(?:HTTP\s+)?429(?:\s+Too Many Requests)?|(?:[\w.-]+ )?API error \(429\)|API error: (?:Request rejected \(429\)|429))\s*[:·]?$/i;

function isOtherHttpCode(code: unknown): boolean {
  if (typeof code !== 'number' && typeof code !== 'string') return false;
  const value = String(code).trim();
  return /^[1-5]\d{2}$/.test(value) && value !== '429';
}

export function isProviderRateLimitError(message: string): boolean {
  if (!message.includes('rate_limit_')) return false;
  const start = message.indexOf('{');
  if (start < 0) return false;
  const prefix = message.slice(0, start).trim();
  if (prefix && !RATE_LIMIT_PREFIX.test(prefix)) return false;
  const body = message.slice(start);
  try {
    type ProviderError = { type?: unknown; status?: unknown; code?: unknown };
    const response = JSON.parse(body) as ProviderError & { error?: ProviderError };
    const error = response.error ?? response;
    if ([response.status, error.status].some(status => status != null && status !== 429 && status !== '429')) return false;
    if (isOtherHttpCode(response.code) || isOtherHttpCode(error.code)) return false;
    const code = readProviderAccountLimitCode(429, body);
    if (code) return code === 'rate_limit_exceeded';
    return error.type === 'rate_limit_error' || error.type === 'rate_limit_exceeded';
  } catch {
    return false;
  }
}

export function providerRateLimitText(t: TFunction, resetAt: string | null): string {
  return resetAt
    ? t('settings.auxiliaryModels.http.429') + ' · ' + t('chat.subscriptionAccountError.poolRetryUntil', { resetAt })
    : t('providerError.RATE_LIMITED');
}
