import { isContextOverflowErrorMessage } from '@cindy/maker-shared/context-overflow-error';
import {
  isTlsCertificateErrorCode,
  matchesDeterministicUsageExhaustionText,
  classifyProviderLimitMessage,
  readProviderBillingCode,
  redactSensitiveText,
  type ProviderBillingCode,
} from '@cindy/maker-shared/error-redaction';

export type ProviderErrorCode =
  | 'AUTH_INVALID'
  | 'AUTH_FORBIDDEN'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'MODEL_NOT_FOUND'
  | 'ENDPOINT_NOT_FOUND'
  | 'CONTEXT_TOO_LONG'
  | 'WIRE_INCOMPATIBLE'
  | 'PROVIDER_CLIENT_ADMISSION_REJECTED'
  | 'INVALID_PROBE_RESPONSE'
  | 'PROBE_NO_OUTPUT'
  | 'PROBE_REFUSED'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_UNREACHABLE'
  | 'TIMEOUT'
  | 'CERT_ERROR'
  | 'UNKNOWN';

export interface ProviderErrorClassification {
  code: ProviderErrorCode;
  billingCode?: ProviderBillingCode;
  retryable: boolean;
  detail?: string;
}

export interface ProviderErrorInput {
  isCatalogRequest?: boolean;
  status?: number;
  bodyText?: string;
  networkErrorCode?: string;
}

export function providerRetryAfterAt(value: string | null | undefined, now: number): number | undefined {
  if (!value?.trim()) return;
  const at = /^\d+(?:\.\d+)?$/.test(value.trim()) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) && at >= now ? at : undefined;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ABORT_ERR', 'TimeoutError', 'AbortError']);

export function providerNetworkErrorCode(error: unknown): string {
  if (error instanceof Error && TIMEOUT_CODES.has(error.name)) return error.name;
  const queue: unknown[] = [error];
  const seen = new Set<object>();
  let fallback: string | undefined;
  for (let i = 0; i < queue.length && i < 32; i += 1) {
    const item = queue[i];
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const { code, cause, errors } = item as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) {
      if (isTlsCertificateErrorCode(code) || TIMEOUT_CODES.has(code) || UNREACHABLE_CODES.has(code)) return code;
      fallback ??= code;
    }
    if (cause && queue.length < 32) queue.push(cause);
    if (Array.isArray(errors)) {
      for (let j = 0; j < errors.length && queue.length < 32; j += 1) queue.push(errors[j]);
    }
  }
  return fallback ?? (error instanceof Error && ['Error', 'TypeError', 'RangeError', 'AggregateError'].includes(error.name)
    ? error.name : 'UNKNOWN_NETWORK_ERROR');
}

const MODEL_NOT_FOUND_RE =
  /model[^\n]{0,80}(not.{0,4}(found|exist)|does not exist|invalid|unknown|unsupported)|model_not_found|invalid model/i;
const WIRE_RE =
  /(unknown|unexpected|unsupported|extra|unrecognized).{0,16}(field|parameter|argument|inputs?|property|request param)|extra inputs are not permitted|invalid_request_error[^\n]{0,120}(field|param)|\binvalid json payload received\.\s+unknown name\s+\\?"[^"\\\r\n]+\\?"/i;
const AUTH_RE = /invalid.{0,10}(api.?key|token)|authentication_error|unauthorized|api key not valid|令牌|鉴权失败/i;
const CLIENT_ADMISSION_REJECTED_RE =
  /\bonly\s+allows?\b[^.\n]{0,80}\bofficial\b[^.\n]{0,40}\bclients?\b|仅允许[^。\n]{0,24}官方[^。\n]{0,8}客户端/i;

export function isProviderClientAdmissionRejectedText(text: string | null | undefined): boolean {
  return !!text && CLIENT_ADMISSION_REJECTED_RE.test(text);
}

export function matchesQuotaExhaustedText(text: string): boolean {
  return matchesDeterministicUsageExhaustionText(text);
}

const HTTP_402_RE =
  /(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}402\b|\(\s*402\s*\)|\b402\s+payment\s+required\b)/i;

export function providerLimitFromMessage(message: string) {
  return classifyProviderLimitMessage(message, HTTP_402_RE.test(message));
}

export function isQuotaExhaustedErrorMessage(message: string): boolean {
  return providerLimitFromMessage(message) === 'QUOTA_EXCEEDED';
}

export function isRetryableUpstream5xx(input: { retryable: boolean; status: number }): boolean {
  return input.retryable && input.status >= 500 && input.status < 600;
}

export function classifyStreamedProviderError(error: Record<string, unknown>): ProviderErrorClassification {
  const explicitStatus = [error.status, error.status_code, error.code].find(value => typeof value === 'number');
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  const rateLimited = error.code === 'rate_limit_exceeded' || type === 'rate_limit_error' || type === 'rate_limit_exceeded';
  const fallback = type.includes('server') || type.includes('overload') ? 503 : 400;
  const status = explicitStatus ?? (rateLimited ? 429 : fallback);
  const body = status === 429 ? { code: error.code, type: error.type, ...error } : error;
  return classifyProviderError({ status, bodyText: JSON.stringify(body) });
}

export function classifyProviderError(input: ProviderErrorInput): ProviderErrorClassification {
  const { status, networkErrorCode } = input;
  const body = (input.bodyText ?? '').slice(0, 4096);
  const detail = body ? redactSensitiveText(body.slice(0, 500)) : undefined;

  if (networkErrorCode) {
    if (isTlsCertificateErrorCode(networkErrorCode)) {
      return { code: 'CERT_ERROR', retryable: false, detail: networkErrorCode };
    }
    if (TIMEOUT_CODES.has(networkErrorCode)) return { code: 'TIMEOUT', retryable: true, detail: networkErrorCode };
    if (UNREACHABLE_CODES.has(networkErrorCode)) {
      return { code: 'UPSTREAM_UNREACHABLE', retryable: true, detail: networkErrorCode };
    }
    return { code: 'UNKNOWN', retryable: false, detail: networkErrorCode };
  }

  if (status === undefined) return { code: 'UNKNOWN', retryable: false, detail };

  if (status === 401) return { code: 'AUTH_INVALID', retryable: false, detail };
  const billingCode = readProviderBillingCode(status, body);
  if (billingCode) return { code: 'QUOTA_EXCEEDED', retryable: false, detail, billingCode };
  if (status === 403) {
    if (AUTH_RE.test(body)) return { code: 'AUTH_INVALID', retryable: false, detail };
    if (isProviderClientAdmissionRejectedText(body)) {
      return { code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', retryable: false, detail };
    }
    return { code: 'AUTH_FORBIDDEN', retryable: false, detail };
  }
  if (status === 429 || status === 529) return { code: 'RATE_LIMITED', retryable: true, detail };
  if (status === 404) {
    if (!input.isCatalogRequest && MODEL_NOT_FOUND_RE.test(body)) {
      return { code: 'MODEL_NOT_FOUND', retryable: false, detail };
    }
    return { code: 'ENDPOINT_NOT_FOUND', retryable: false, detail };
  }
  if (status === 400 || status === 422) {
    if (isProviderClientAdmissionRejectedText(body)) {
      return { code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', retryable: false, detail };
    }
    const modelErrorBody = /\binvalid json payload received\.\s+unknown name\s+\\?"[^"\\\r\n]+\\?"/i.test(body)
      ? body.replace(/\bunknown name\s+\\?"[^"\\\r\n]+\\?"/gi, '')
      : body;
    if (MODEL_NOT_FOUND_RE.test(modelErrorBody)) return { code: 'MODEL_NOT_FOUND', retryable: false, detail };
    if (isContextOverflowErrorMessage(body)) return { code: 'CONTEXT_TOO_LONG', retryable: false, detail };
    if (matchesDeterministicUsageExhaustionText(body)) {
      return { code: 'QUOTA_EXCEEDED', retryable: false, detail };
    }
    if (AUTH_RE.test(body)) return { code: 'AUTH_INVALID', retryable: false, detail };
    if (WIRE_RE.test(body)) return { code: 'WIRE_INCOMPATIBLE', retryable: false, detail };
    return { code: 'UNKNOWN', retryable: false, detail };
  }
  if (status >= 500) return { code: 'UPSTREAM_ERROR', retryable: true, detail };

  return { code: 'UNKNOWN', retryable: false, detail };
}
