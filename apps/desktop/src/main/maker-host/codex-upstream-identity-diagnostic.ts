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
  reason?: string;
};

const MAX_PARSED_BODY_BYTES = 256 * 1024;
const MODEL_HEAD_BYTES = 2048;
const MAX_REASON_CHARS = 300;
const MODEL_HEAD_RE = /"model"\s*:\s*"([^"\\\r\n]{1,200})"/;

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
  return MODEL_HEAD_RE.exec(head)?.[1];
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
  const reason = classification.detail?.trim();
  return {
    reqId: ctx.reqId,
    providerId,
    providerSource: providerSource ?? 'unknown',
    ...(model ? { model } : {}),
    originator: upstreamOriginatorCategory(ctx.outboundHeaders),
    status: ctx.status,
    code: classification.code,
    ...(reason
      ? { reason: reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason }
      : {}),
  };
}
