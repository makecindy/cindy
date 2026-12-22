export const UNSUPPORTED_REQUEST_OPTION_REASON = 'unsupported-request-option';

const CACHE_FIELDS = ['prompt_cache_retention', 'prompt_cache_key'] as const;
const CACHE_FIELD_RE = /\bprompt_cache_(?:retention|key)\b/i;
const REJECTED_FIELD_RE = /(?:unsupported\s+(?:request\s+)?parameters?(?:\(s\))?\s*:\s*[\x60"'\\\s]*(prompt_cache_(?:retention|key))\b|\b(prompt_cache_(?:retention|key))\b[\x60"'\\\s]*(?:is\s+(?:not\s+supported|unsupported)|isn't\s+supported)|\b(prompt_cache_(?:retention|key))\b[\x60"'\\\s]*:?\s*requires\s+(?:a\s+)?native\s+responses\s+target\b|未知请求字段\s*[:：][\x60"'\\\s]*(prompt_cache_(?:retention|key))\b)/i;

export function isUnsupportedRequestOptionErrorMessage(message: string): boolean {
  if (typeof message !== 'string' || message.length === 0 || message.length > 64 * 1024) return false;
  const status = /^\s*(\d{3})\s*:/.exec(message)
    ?? /^\s*[^\r\n{]*?\bAPI error\s*\((\d{3})\)\s*:/.exec(message);
  if (status && status[1] !== '400') return false;
  let text = message;
  const jsonStart = message.indexOf('{');
  if (jsonStart >= 0) {
    try {
      let value: unknown = JSON.parse(message.slice(jsonStart));
      for (let depth = 0; depth < 3; depth++) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const error = value as Record<string, unknown>;
        if (Object.hasOwn(error, 'param') && error.param !== null && error.param !== '' && !CACHE_FIELDS.some((field) => field === error.param)) return false;
        if (error.type !== undefined && !['invalid_request_error', 'unsupported_parameter'].includes(String(error.type))) return false;
        const data = error.data;
        if (error.code === 'UNKNOWN_FIELD' && data && typeof data === 'object' && 'field' in data) {
          const rejectedField = data.field;
          if (!CACHE_FIELDS.some((field) => field === rejectedField)) return false;
          if (status?.[1] === '400') return true;
        }
        if (typeof error.message === 'string') { text = error.message; break; }
        value = error.error;
      }
    } catch { return false; }
  }
  return CACHE_FIELD_RE.test(text) && REJECTED_FIELD_RE.test(text);
}

export function unsupportedRequestOptionCompatOverride(
  message: string,
): { supportsLongCacheRetention: false } | undefined {
  return isUnsupportedRequestOptionErrorMessage(message)
    ? { supportsLongCacheRetention: false }
    : undefined;
}
