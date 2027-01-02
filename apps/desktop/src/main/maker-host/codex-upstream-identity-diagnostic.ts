import type { ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

import type { ProviderErrorClassification, ProviderErrorCode } from '../../shared/providerErrors.js';

export type UpstreamOriginatorCategory = 'absent' | 'cindy' | 'codex_cli_rs' | 'other';

export type CodexUpstreamIdentityDiagnostic = {
  reqId: number;
  providerId: string;
  providerSource: string;
  model?: string;
  originator: UpstreamOriginatorCategory;
  status: number;
  code: ProviderErrorCode;
};

const MAX_PARSED_BODY_BYTES = 256 * 1024;
const MODEL_HEAD_BYTES = 2048;
const LOG_THROTTLE_MS = 30_000;
const MAX_LOG_THROTTLE_KEYS = 64;

const lastLoggedAt = new Map<string, number>();

export function shouldLogCodexUpstreamIdentity(
  providerId: string,
  code: ProviderErrorCode,
  now: number = Date.now(),
): boolean {
  const key = `${providerId}:${code}`;
  const previous = lastLoggedAt.get(key);
  if (previous !== undefined && now - previous < LOG_THROTTLE_MS) return false;
  lastLoggedAt.delete(key);
  lastLoggedAt.set(key, now);
  if (lastLoggedAt.size > MAX_LOG_THROTTLE_KEYS) {
    const oldest = lastLoggedAt.keys().next().value;
    if (oldest !== undefined) lastLoggedAt.delete(oldest);
  }
  return true;
}

export function __resetCodexUpstreamIdentityLogThrottleForTests(): void {
  lastLoggedAt.clear();
}

function topLevelModelInHead(head: string): string | undefined {
  let depth = 0;
  let i = 0;
  while (i < head.length) {
    const ch = head[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < head.length && head[j] !== '"') {
        j += head[j] === '\\' ? 2 : 1;
      }
      if (j >= head.length) return undefined;
      if (depth === 1) {
        let k = j + 1;
        while (k < head.length && /\s/.test(head[k])) k++;
        if (head[k] === ':') {
          if (head.slice(i + 1, j) !== 'model') {
            i = j + 1;
            continue;
          }
          k++;
          while (k < head.length && /\s/.test(head[k])) k++;
          if (head[k] !== '"') return undefined;
          let end = k + 1;
          while (end < head.length && head[end] !== '"') {
            end += head[end] === '\\' ? 2 : 1;
          }
          if (end >= head.length) return undefined;
          try {
            const value: unknown = JSON.parse(head.slice(k, end + 1));
            return typeof value === 'string' && value ? value : undefined;
          } catch {
            return undefined;
          }
        }
      }
      i = j + 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    i++;
  }
  return undefined;
}

export function upstreamRequestModel(body: Buffer): string | undefined {
  if (body.length === 0) return undefined;
  if (body.length <= MAX_PARSED_BODY_BYTES) {
    try {
      const parsed: unknown = JSON.parse(body.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const model = (parsed as Record<string, unknown>).model;
        if (typeof model === 'string' && model) return model;
      }
    } catch {
    }
  }
  const head = body.subarray(0, MODEL_HEAD_BYTES).toString('utf8');
  if (!/^\s*\{/.test(head)) return undefined;
  return topLevelModelInHead(head);
}

export function upstreamOriginatorCategory(
  headers: Readonly<Record<string, string>> | undefined,
): UpstreamOriginatorCategory {
  let value: string | undefined;
  for (const [name, headerValue] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() !== 'originator') continue;
    value = headerValue;
    break;
  }
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return 'absent';
  if (normalized === 'cindy') return 'cindy';
  if (normalized === 'codex_cli_rs') return 'codex_cli_rs';
  return 'other';
}

export function buildCodexUpstreamIdentityDiagnostic(input: {
  ctx: ResponseObserverCtx;
  providerId: string;
  providerSource: string | null | undefined;
  classification: ProviderErrorClassification;
}): CodexUpstreamIdentityDiagnostic {
  const { ctx, providerId, providerSource, classification } = input;
  const model = upstreamRequestModel(ctx.requestBody);
  return {
    reqId: ctx.reqId,
    providerId,
    providerSource: providerSource ?? 'unknown',
    ...(model ? { model } : {}),
    originator: upstreamOriginatorCategory(ctx.outboundHeaders),
    status: ctx.status,
    code: classification.code,
  };
}
