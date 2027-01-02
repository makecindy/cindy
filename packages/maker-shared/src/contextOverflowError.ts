import { stripCodexHttpDiagnosticTrailer, unwrapUpstreamErrorBody } from './errorRedaction.js';

export const CONTEXT_OVERFLOW_REASON = 'context-overflow';
export const PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON = 'context_length_exceeded';
export const CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON = 'codex-local-request-body-limit';

export interface LocalRequestBodyLimit {
  observedBytes: number;
  limitBytes: number;
  measurement: 'exact' | 'lower-bound';
}
export const PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE =
  'Even with shortened tool results, this request may exceed the context window. Compact the task or start a new task with smaller inputs.';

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
  const status = /^(?:HTTP\s+|API Error:\s*)?(\d{3})(?=[\s:])[\s:]*/.exec(text)
    ?? /^(?:Azure )?OpenAI API error \((400)\):\s*(?:400\s+|(?=\{))/.exec(text);
  if (status && status[1] !== '400') return false;
  const body = status ? text.slice(status[0].length) : text;
  const vendorJson = /^[A-Za-z][\w.]*\s*-\s*(\{[\s\S]*\})$/;
  const readMessage = (value: unknown, depth: number): string | null => {
    if (depth > 6 || value == null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const payload = trimmed.startsWith('{') && trimmed.endsWith('}')
        ? trimmed
        : vendorJson.exec(trimmed)?.[1];
      if (!payload) return trimmed || null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return trimmed || null;
      }
      return readMessage(parsed, depth + 1) ?? (trimmed || null);
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (record.error != null) {
      return typeof record.error === 'object' ? readMessage(record.error, depth + 1) : null;
    }
    return readMessage(record.message, depth + 1)
      ?? readMessage(record.detail, depth + 1);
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

const REQUEST_BODY_TOO_LARGE_STATUS_PREFIX_RE = /^(?:HTTP\s+)?413[\s:]+/i;
export const REQUEST_BODY_TOO_LARGE_PHRASE_RE =
  /^(?:(?:request(?: body| entity)?|payload) too large|the upstream request is too large|(?:failed to buffer the request body:\s*)?length limit exceeded|upstream rejected this request as too large|request text exceeds the local 32 mib request budget(?: after image recovery)?)\.?$/i;

export const COMPACT_STILL_TOO_LARGE_MARKER = '[COMPACT_STILL_TOO_LARGE]';
export const COMPACT_RECOVERY_FAILED_MARKER = '[COMPACT_RECOVERY_FAILED]';

const REQUEST_BODY_TOO_LARGE_PROXY_REASONS = new Set([
  'request_body_too_large',
  'recovered_body_too_large',
  'attachment_recovery_unavailable',
]);

function readRequestBodyError(body: string): { type?: string; reason?: string; message?: unknown } | undefined {
  if (!body.startsWith('{')) return undefined;
  try {
    const envelope = JSON.parse(body);
    return envelope?.error ?? envelope;
  } catch {
    return undefined;
  }
}

export function codexLocalRequestBodyLimitReceipt(message: string): string | undefined {
  const text = message.trim();
  if (text.length > 8192 || !/^(?:unexpected status|HTTP)\s+413\b/i.test(text)) return;
  const trailer = text.slice(stripCodexHttpDiagnosticTrailer(text).length);
  return /, request id: (cindy-body-limit-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(trailer)?.[1];
}

export function codexCompactProxyLimit(message: string, compacting = false): { observed: string; limit: string } | undefined {
  const text = message.trim();
  const prefix = /^Error running remote compact task(?::|\r?\n)\s*/i;
  if (!compacting && !prefix.test(text)) return;
  const status = /^(?:unexpected status|HTTP)\s+413(?: Payload Too Large)?(?:\s*:\s*|\s+)/i.exec(text.replace(prefix, ''));
  if (!status) return;
  const body = stripCodexHttpDiagnosticTrailer(status.input.slice(status[0].length)).trim();
  const error = readRequestBodyError(body);
  const detail = error ? error.message : body;
  if (typeof detail !== 'string') return;
  if (detail === 'Request text exceeds the local 32 MiB request budget after image recovery.'
    && (!error || (error.type === 'request_too_large' && error.reason == null))) {
    const limit = String(32 * 1024 * 1024);
    return { observed: `>${limit}`, limit };
  }
  if (error && (error.type !== 'proxy_error' || !REQUEST_BODY_TOO_LARGE_PROXY_REASONS.has(error.reason ?? ''))) return;
  return proxyRequestBodyLimit(detail);
}

export function proxyRequestBodyLimit(detail: string): { observed: string; limit: string } | undefined {
  const match = /^request body too large:\s*(>?\d+) bytes exceeds proxy limit of (\d+) bytes$/i.exec(detail);
  if (!match) return;
  const bytes = Number(match[1].replace(/^>/, ''));
  const limit = Number(match[2]);
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(limit) || limit <= 0 || bytes < limit) return;
  if (bytes === limit && !match[1].startsWith('>')) return;
  return { observed: match[1], limit: match[2] };
}

export function codexLocalRequestBodyLimit(message: string): { observed: string; limit: string } | undefined {
  const limit = proxyRequestBodyLimit(message.replace(/^request body too large: ≥/, 'request body too large: >'));
  return limit && { observed: limit.observed.replace(/^>/, '≥'), limit: limit.limit };
}

function isRequestBodyTooLargeEnvelope(body: string): boolean {
  const error = readRequestBodyError(body);
  return error?.reason !== 'attachment_recovery_storage_exhausted' && (
    error?.type === 'request_too_large' ||
    (error?.type === 'proxy_error' && REQUEST_BODY_TOO_LARGE_PROXY_REASONS.has(error.reason ?? ''))
  );
}

function isPiRequestBodyLimitDetail(text: string): boolean {
  return REQUEST_BODY_TOO_LARGE_PHRASE_RE.test(text) || proxyRequestBodyLimit(text) !== undefined;
}

export function isRecoveredRequestBodyTooLargeErrorMessage(message: string): boolean {
  if (isPiRequestBodyLimitDetail(message.trim())) return true;
  const error = readRequestBodyError(unwrapUpstreamErrorBody(message));
  return error?.type === 'proxy_error' && error.reason === 'recovered_body_too_large';
}

export function isRequestBodyTooLargeRejection(raw: string): boolean {
  const text = raw.trim();
  if (isPiRequestBodyLimitDetail(text)) return true;
  const status = REQUEST_BODY_TOO_LARGE_STATUS_PREFIX_RE.exec(text);
  if (!status) return false;
  const body = text.slice(status[0].length);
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
