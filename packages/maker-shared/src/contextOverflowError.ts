import { unwrapUpstreamErrorBody } from './errorRedaction.js';

export const CONTEXT_OVERFLOW_REASON = 'context-overflow';
export const PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON = 'context_length_exceeded';

export function isContextOverflowReason(reason: unknown): boolean {
  return reason === CONTEXT_OVERFLOW_REASON || reason === PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON;
}

const CONTEXT_OVERFLOW_RE =
  /prompt is too long|maximum (?:context|prompt) length|context.{0,20}(length|window).{0,40}(exceed|too)|(input|request|message).{0,20}exceeds?.{0,40}context.{0,20}(length|window)|context_length_exceeded/i;

const LLAMA_CONTEXT_SIZE_RE = /\brequest \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i;

const CODEX_TRAILER_PREFIXES = [
  ', url: ',
  ', cf-ray: ',
  ', request id: ',
  ', auth error: ',
  ', auth error code: ',
];

function rejectionBodyJson(message: string): string {
  const body = unwrapUpstreamErrorBody(message);
  if (!/^\s*unexpected status 400\b/i.test(message)) return body;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < body.length) {
        const c = body[j];
        if (c === '\\') {
          if (j + 1 >= body.length || body[j + 1] === '\n' || body[j + 1] === '\r') break;
          j += 2;
          continue;
        }
        if (c === '"') {
          i = j;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) return body;
    } else if (ch === ',' && CODEX_TRAILER_PREFIXES.some((prefix) => body.startsWith(prefix, i))) {
      return body.slice(0, i);
    }
  }
  return body;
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

export function isContextOverflowErrorMessage(message: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(message) || CONTEXT_OVERFLOW_SHORT_CODE_RE.test(message) || llamaContextSizeRejection(message) !== undefined;
}
