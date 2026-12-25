import { stripCodexHttpDiagnosticTrailer, unwrapUpstreamErrorBody } from './errorRedaction.js';

export const CONTEXT_OVERFLOW_REASON = 'context-overflow';
export const PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON = 'context_length_exceeded';

export function isContextOverflowReason(reason: unknown): boolean {
  return reason === CONTEXT_OVERFLOW_REASON || reason === PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON;
}

const CONTEXT_OVERFLOW_RE =
  /prompt is too long|maximum (?:context|prompt) length|context.{0,20}(length|window).{0,40}(exceed|too)|(input|request|message).{0,20}exceeds?.{0,40}context.{0,20}(length|window)|context_length_exceeded/i;

const LLAMA_CONTEXT_SIZE_RE = /\brequest \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i;

function rejectionBodyJson(message: string): string {
  const body = unwrapUpstreamErrorBody(message);
  if (!/^\s*unexpected status 400\b/i.test(message)) return body;
  return stripCodexHttpDiagnosticTrailer(body);
}

export function llamaContextSizeRejection(message: string): { promptTokens: number; contextWindow: number } | undefined {
  let body = message;
  if (body.length <= 32768 && body.includes('n_prompt_tokens')) {
    for (let depth = 0; depth < 2; depth++) {
      try {
        const error = JSON.parse(rejectionBodyJson(body))?.error;
        if (error?.type === 'exceed_context_size_error'
          && Number.isSafeInteger(error.n_prompt_tokens) && Number.isSafeInteger(error.n_ctx)
          && error.n_ctx > 0 && error.n_prompt_tokens > error.n_ctx) {
          return { promptTokens: error.n_prompt_tokens, contextWindow: error.n_ctx };
        }
        if (typeof error?.message !== 'string') break;
        body = error.message;
      } catch { break; }
    }
  }
  const match = LLAMA_CONTEXT_SIZE_RE.exec(message);
  if (!match) return undefined;
  const promptTokens = Number(match[1]);
  const contextWindow = Number(match[2]);
  if (!Number.isSafeInteger(promptTokens) || !Number.isSafeInteger(contextWindow)
    || contextWindow <= 0 || promptTokens <= contextWindow) return undefined;
  return { promptTokens, contextWindow };
}

const CONTEXT_OVERFLOW_SHORT_CODE_RE = /[{,]\s*"(?:code|type)"\s*:\s*"context_length"/i;

export function isInputItemLimitRejection(error: string, provider?: string): boolean {
  const raw = error.trim();
  const prefix = provider ? provider + ' API error (400):' : '';
  const text = prefix && raw.startsWith(prefix) ? 'OpenAI API error (400):' + raw.slice(prefix.length) : raw;
  const status = /^(?:HTTP\s+|API Error:\s*)?(\d{3})(?=[\s:])[\s:]*/i.exec(text)
    ?? /^(?:Azure )?OpenAI API error \((400)\):\s*(?:400\s+|(?=\{))/i.exec(text);
  if (status && status[1] !== '400') return false;
  const body = status ? text.slice(status[0].length) : text;
  const readMessage = (value: unknown, depth: number): string | null => {
    if (depth > 6 || value == null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const start = trimmed.indexOf('{');
      const end = trimmed.lastIndexOf('}');
      if (start >= 0 && end > start) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed.slice(start, end + 1));
        } catch {
          return trimmed || null;
        }
        const nested = readMessage(parsed, depth + 1);
        if (nested) return nested;
      }
      return trimmed || null;
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.user_message === 'string' && record.user_message.trim()) return record.user_message.trim();
    return (typeof record.error === 'object' ? readMessage(record.error, depth + 1) : null)
      ?? readMessage(record.message, depth + 1)
      ?? readMessage(record.detail, depth + 1)
      ?? (typeof record.error === 'string' ? readMessage(record.error, depth + 1) : null);
  };
  let detail: string | null;
  if (body.startsWith('{')) {
    try {
      detail = readMessage(JSON.parse(body), 0);
    } catch {
      return false;
    }
  } else {
    detail = body.trim();
  }
  return typeof detail === 'string' &&
    /^(?:InvalidParameter:\s*)?(?:The parameter \x60input\x60 specified in the request (?:are|is) not valid:\s*)?Invalid input: Maximum of \d+ items? allowed in input(?:\.(?:\s+Request id:\s*\S+)?)?$/i.test(detail);
}

export function isContextOverflowErrorMessage(message: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(message) || CONTEXT_OVERFLOW_SHORT_CODE_RE.test(message) || llamaContextSizeRejection(message) !== undefined;
}

const REQUEST_BODY_TOO_LARGE_STATUS_RE = /^(?:HTTP\s+)?413[\s:]+(.+)$/is;
const REQUEST_BODY_TOO_LARGE_PHRASE_RE =
  /^(?:(?:request entity|payload) too large|(?:failed to buffer the request body:\s*)?length limit exceeded|upstream rejected this request as too large|request text exceeds the local 32 mib request budget(?: after image recovery)?)\.?$/i;

export const COMPACT_STILL_TOO_LARGE_MARKER = '[COMPACT_STILL_TOO_LARGE]';
export const COMPACT_RECOVERY_FAILED_MARKER = '[COMPACT_RECOVERY_FAILED]';

const REQUEST_BODY_TOO_LARGE_PROXY_REASONS = new Set([
  'request_body_too_large',
  'recovered_body_too_large',
  'attachment_recovery_unavailable',
]);

function readRequestBodyError(body: string): { type?: string; reason?: string } | undefined {
  if (!body.startsWith('{')) return undefined;
  try {
    const envelope = JSON.parse(body);
    return envelope?.error ?? envelope;
  } catch {
    return undefined;
  }
}

function isRequestBodyTooLargeEnvelope(body: string): boolean {
  const error = readRequestBodyError(body);
  return error?.reason !== 'attachment_recovery_storage_exhausted' && (
    error?.type === 'request_too_large' ||
    (error?.type === 'proxy_error' && REQUEST_BODY_TOO_LARGE_PROXY_REASONS.has(error.reason ?? ''))
  );
}

export function isRecoveredRequestBodyTooLargeErrorMessage(message: string): boolean {
  const error = readRequestBodyError(unwrapUpstreamErrorBody(message));
  return error?.type === 'proxy_error' && error.reason === 'recovered_body_too_large';
}

export function isRequestBodyTooLargeRejection(raw: string): boolean {
  const body = REQUEST_BODY_TOO_LARGE_STATUS_RE.exec(raw.trim())?.[1];
  if (!body) return false;
  if (/^request_too_large\b/i.test(body) || REQUEST_BODY_TOO_LARGE_PHRASE_RE.test(body)) {
    return true;
  }
  return isRequestBodyTooLargeEnvelope(body);
}

export function isRequestBodyTooLargeAfterRecovery(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    message.includes(COMPACT_STILL_TOO_LARGE_MARKER) ||
    lower.includes('request text exceeds the local 32 mib request budget after image recovery')
  );
}

export function isRequestBodyTooLargeErrorMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (
    isRequestBodyTooLargeAfterRecovery(trimmed) ||
    trimmed.includes('PI_REQUEST_BODY_RECOVERY_EXHAUSTED')
  ) {
    return true;
  }
  const unwrapped = trimmed.replace(/^(?:API\s+Error|Error|pi compact failed):\s*/i, '');
  if (isRequestBodyTooLargeRejection(unwrapped)) return true;
  return isRequestBodyTooLargeEnvelope(unwrapUpstreamErrorBody(unwrapped));
}
