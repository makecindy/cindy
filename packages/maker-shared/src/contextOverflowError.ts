import { unwrapUpstreamErrorBody } from './errorRedaction.js';

/**
 * Shared context-window error vocabulary for Agent termination and provider diagnostics.
 * Only explicit context/prompt limits count: generic Invalid input, output limits and
 * token rate limits do not prove that compressing the conversation can recover it.
 * Keep this module free of runtime dependencies so all client layers can use it.
 */
export const CONTEXT_OVERFLOW_REASON = 'context-overflow';
export const PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON = 'context_length_exceeded';

/** Persisted provider errors may retain the upstream code instead of the translator reason. */
export function isContextOverflowReason(reason: unknown): boolean {
  return reason === CONTEXT_OVERFLOW_REASON || reason === PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON;
}

// Azure/LiteLLM may say "input exceeds ... context window" without a structured code.
const CONTEXT_OVERFLOW_RE =
  /prompt is too long|maximum (?:context|prompt) length|context.{0,20}(length|window).{0,40}(exceed|too)|(input|request|message).{0,20}exceeds?.{0,40}context.{0,20}(length|window)|context_length_exceeded/i;

// llama.cpp reports its hard limit as a context "size" and may only expose this text.
const LLAMA_CONTEXT_SIZE_RE = /\brequest \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i;

// Skip JSON strings (including escaped quotes) so a metadata label inside an error
// message cannot terminate the response. Codex adds these fields after the object.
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

/** The server's rejected prompt is a context measurement, never billable input. */
export function llamaContextSizeRejection(message: string): { promptTokens: number; contextWindow: number } | undefined {
  // The Chat bridge may serialize the original HTTP body in error.message.
  // Read only the expected envelopes, never arbitrary numeric properties from the request.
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

// The short code also appears as a model setting or parameter name.
const CONTEXT_OVERFLOW_SHORT_CODE_RE = /[{,]\s*"(?:code|type)"\s*:\s*"context_length"/i;

/** 是否是上下文超限类错误。命中 = 不可原样重试，恢复动作是压缩上下文或新开会话。 */
export function isContextOverflowErrorMessage(message: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(message) || CONTEXT_OVERFLOW_SHORT_CODE_RE.test(message) || llamaContextSizeRejection(message) !== undefined;
}
