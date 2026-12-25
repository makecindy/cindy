import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import type { ResponseObserver, ResponseObserverCtx, ResponseObserverSink } from '@cindy/anthropic-compat-proxy';
import type { AgentKind } from '@cindy/model-providers';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import {
  classifyProviderError,
  isRetryableUpstream5xx,
  providerRetryAfterAt,
  type ProviderErrorCode,
} from '../../shared/providerErrors.js';
import type { OpenAiGroupProbeResult } from '../../shared/openAiAccountGroup.js';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../provider-group/cooling.js';
import { isZhipuQuotaError } from './zhipuQuotaError.js';
import { createMakerLogger } from './logger-adapter.js';

const log = createMakerLogger('provider-upstream');

export type ProviderUpstreamTargetCode =
  | 'zhipu_anthropic'
  | 'zhipu_coding_chat'
  | 'zhipu_public_chat'
  | 'zhipu_v1'
  | 'zhipu_other'
  | 'zai_anthropic'
  | 'zai_coding_chat'
  | 'zai_public_chat'
  | 'zai_v1'
  | 'zai_other'
  | 'custom'
  | 'unknown';

export function providerUpstreamTargetCode(upstreamBase: string, requestUrl: string): ProviderUpstreamTargetCode {
  let host: string;
  let basePath: string;
  try {
    const base = new URL(upstreamBase);
    host = base.hostname.toLowerCase();
    basePath = base.pathname.replace(/\/+$/, '');
  } catch {
    return 'unknown';
  }
  const family = host === 'open.bigmodel.cn' ? 'zhipu' : host === 'api.z.ai' ? 'zai' : undefined;
  if (!family) return 'custom';
  const requestPath = requestUrl.split('?', 1)[0] ?? '';
  const normalizedRequestPath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
  const effectiveBasePath = normalizedRequestPath === '/v1' || normalizedRequestPath.startsWith('/v1/')
    ? basePath.replace(/\/v1$/, '') : basePath;
  const fullPath = `${effectiveBasePath}${normalizedRequestPath}`;
  if (fullPath === '/api/anthropic' || fullPath.startsWith('/api/anthropic/')) return `${family}_anthropic`;
  if (fullPath.startsWith('/api/coding/paas/v4')) return `${family}_coding_chat`;
  if (fullPath.startsWith('/api/paas/v4')) return `${family}_public_chat`;
  if (fullPath.startsWith('/api/v1')) return `${family}_v1`;
  return `${family}_other`;
}

export interface ProviderUpstreamErrorEvent {
  agent: AgentKind;
  providerId: string;
  providerName: string;
  sessionId?: string;
  code: ProviderErrorCode;
  retryable: boolean;
  status: number;
  detail?: string;
  errorType?: string;
  reqId?: number;
}

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const THROTTLE_MS = 30_000;
const MAX_THROTTLE_ENTRIES = 256;

function tryAcquireThrottleSlot(map: Map<string, number>, key: string, now: number): boolean {
  const prev = map.get(key);
  if (prev !== undefined && now - prev < THROTTLE_MS) return false;
  if (map.size >= MAX_THROTTLE_ENTRIES && !map.has(key)) {
    for (const [k, ts] of map) {
      if (now - ts >= THROTTLE_MS) map.delete(k);
    }
    if (map.size >= MAX_THROTTLE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }
  map.delete(key);
  map.set(key, now);
  return true;
}

type Broadcaster = (event: ProviderUpstreamErrorEvent) => void;
let _broadcast: Broadcaster = () => {};
type HealthCapture = (id: string, agent: AgentKind, upstream: string, authorization: string | undefined, sessionId?: string | null) =>
  ((result: OpenAiGroupProbeResult, retryAt?: number) => Promise<unknown>) | undefined;
let captureHealth: HealthCapture = () => undefined;
let observeVerifiedResponse: (sessionId: string, id: string, agent: AgentKind, ctx: ResponseObserverCtx) => (() => void) | undefined = () => undefined;
export function setProviderUpstreamSuccessObserver(observer: typeof observeVerifiedResponse): void {
  observeVerifiedResponse = observer;
}
export function setProviderUpstreamHealthCapture(capture: HealthCapture): void {
  captureHealth = capture;
}
export function setProviderUpstreamErrorBroadcaster(fn: Broadcaster): void {
  _broadcast = fn;
}

function isCountTokensUrl(url: string): boolean {
  return url.split('?', 1)[0].endsWith('/count_tokens');
}

function observeCompletedResponses(ctx: ResponseObserverCtx, complete: () => void): ResponseObserverSink | null {
  if (!String(ctx.responseHeaders['content-type'] ?? '').includes('text/event-stream')
    || !['', 'identity'].includes(String(ctx.responseHeaders['content-encoding'] ?? ''))) return null;
  let tail = '';
  let text = false;
  let settled = false;
  return {
    onData(chunk) {
      if (settled) return;
      const lines = (tail + chunk.toString('utf8')).split('\n');
      tail = (lines.pop() ?? '').slice(0, MAX_ERROR_BODY_BYTES);
      for (const line of lines) {
        if (!line.startsWith('data:') || line.length > MAX_ERROR_BODY_BYTES) continue;
        try {
          const frame = JSON.parse(line.slice(5)) as { type?: string; delta?: unknown; response?: { status?: string } };
          if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string' && frame.delta.trim()) text = true;
          if (frame.type === 'response.completed' && frame.response?.status === 'completed') {
            settled = true;
            if (text) complete();
            return;
          }
        } catch { }
      }
    },
  };
}

const bridgeLastEmit = new Map<string, number>();

export function reportProviderUpstreamError(params: {
  agent: AgentKind;
  providerId: string;
  providerName?: string;
  sessionId?: string;
  status: number;
  bodyText: string;
  upstreamUrl?: string;
  now?: () => number;
}): void {
  const now = params.now ?? Date.now;
  const cls = classifyProviderError({ status: params.status, bodyText: params.bodyText });
  const sessionId = params.sessionId?.trim() || undefined;
  const notice = isZhipuQuotaError(params.status, params.upstreamUrl ?? '', params.bodyText)
    ? { code: 'QUOTA_EXCEEDED' as const, retryable: false } : cls;
  const bucket = isRetryableUpstream5xx({ retryable: notice.retryable, status: params.status }) ? '5xx' : 'non5xx';
  const key = `${params.agent}:${sessionId ?? ''}:${params.providerId}:${notice.code}:${bucket}`;
  if (!tryAcquireThrottleSlot(bridgeLastEmit, key, now())) return;
  _broadcast({
    agent: params.agent,
    providerId: params.providerId,
    providerName: params.providerName ?? params.providerId,
    ...(sessionId ? { sessionId } : {}),
    code: notice.code,
    retryable: notice.retryable,
    status: params.status,
    detail: cls.detail,
    errorType: extractErrorTypeFromBody(params.bodyText),
  });
}

export function decodeUpstreamErrorBody(buf: Buffer, encoding: string | undefined): string {
  try {
    if (encoding === 'gzip') return gunzipSync(buf).toString('utf-8');
    if (encoding === 'br') return brotliDecompressSync(buf).toString('utf-8');
    if (encoding === 'deflate') return inflateSync(buf).toString('utf-8');
  } catch {
  }
  return buf.toString('utf-8');
}

const KNOWN_ERROR_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
  'timeout_error',
  'invalid_argument',
  'content_policy_violation',
  'context_length_exceeded',
  'insufficient_quota',
  'model_not_found',
  'server_error',
  'connection_error',
  'bad_gateway',
  'service_unavailable',
  'unsupported_feature',
  'agent_router_api_error',
  'upstream_error',
]);

function extractErrorTypeFromBody(bodyText: string): string | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const root = parsed as Record<string, unknown>;
    const err = root.error ?? root;
    if (typeof err !== 'object' || err === null || Array.isArray(err)) return undefined;
    const t = (err as Record<string, unknown>).type;
    if (typeof t === 'string' && KNOWN_ERROR_TYPES.has(t)) return t;
  } catch {
  }
  return undefined;
}

export interface ProviderUpstreamErrorObserverOptions {
  agent: AgentKind;
  resolveSessionId?: (requestHeaders: Readonly<Record<string, string>>) => string | null;
  resolveUserSessionId?: (requestHeaders: Readonly<Record<string, string>>) => string | null;
  healthOnly?: boolean;
  resolveUserProviderId: (requestHeaders: Readonly<Record<string, string>>) => string | null;
  resolveUserProviderName?: (providerId: string) => string | null;
  resolveProviderDiagnostic?: (providerId: string, agent: AgentKind) =>
    { preset: string; credential: string } | undefined;
  now?: () => number;
}

export function createProviderUpstreamErrorObserver(
  opts: ProviderUpstreamErrorObserverOptions,
): ResponseObserver {
  const now = opts.now ?? Date.now;
  const lastEmit = new Map<string, number>();

  return (ctx: ResponseObserverCtx) => {
    if (ctx.status < 400) {
      if (ctx.status >= 200 && ctx.status < 300 && opts.resolveUserSessionId
        && ctx.method === 'POST' && ctx.url.split('?', 1)[0].endsWith('/responses')) {
        const sessionId = opts.resolveUserSessionId(ctx.requestHeaders);
        const providerId = sessionId ? opts.resolveUserProviderId(ctx.requestHeaders) : null;
        const complete = sessionId && providerId ? observeVerifiedResponse(sessionId, providerId, opts.agent, ctx) : undefined;
        if (complete) return observeCompletedResponses(ctx, complete);
      }
      return null;
    }
    if (ctx.status === 404 && isCountTokensUrl(ctx.url)) return null;
    const providerId = opts.resolveUserProviderId(ctx.requestHeaders);
    if (!providerId) return null;
    const sessionId =
      (opts.resolveSessionId?.(ctx.requestHeaders) ?? opts.resolveUserSessionId?.(ctx.requestHeaders))?.trim()
      || undefined;
    const observeHealth = ctx.status === 401 || ctx.status === 402 || ctx.status === 429 || ctx.status === 529
      ? captureHealth(providerId, opts.agent, ctx.upstreamBase, ctx.outboundHeaders?.authorization,
        opts.resolveUserSessionId?.(ctx.requestHeaders)) : undefined;
    if (opts.healthOnly && !observeHealth) return null;

    const chunks: Buffer[] = [];
    let size = 0;
    return {
      onData: (chunk: Buffer) => {
        if (size >= MAX_ERROR_BODY_BYTES) return;
        chunks.push(chunk);
        size += chunk.length;
      },
      onEnd: () => {
        const encoding = ctx.responseHeaders['content-encoding'];
        const bodyText = decodeUpstreamErrorBody(
          Buffer.concat(chunks, Math.min(size, MAX_ERROR_BODY_BYTES)),
          typeof encoding === 'string' ? encoding : undefined,
        );
        const cls = classifyProviderError({ status: ctx.status, bodyText });
        if (observeHealth) {
          const value = ctx.responseHeaders['retry-after'];
          const observedAt = now();
          const retryAt = providerRetryAfterAt(value, observedAt)
            ?? (ctx.status === 529 ? observedAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS : undefined);
          void observeHealth({ ok: false, code: cls.code, ...(cls.billingCode ? { billingCode: cls.billingCode } : {}) },
            retryAt).catch(() => {});
        }
        if (opts.healthOnly) return;
        const zhipuQuota = isZhipuQuotaError(ctx.status, ctx.upstreamBase, bodyText);
        const notice = zhipuQuota ? { code: 'QUOTA_EXCEEDED' as const, retryable: false } : cls;
        const bucket = isRetryableUpstream5xx({ retryable: notice.retryable, status: ctx.status }) ? '5xx' : 'non5xx';
        const key = `${sessionId ?? ''}:${providerId}:${notice.code}:${bucket}`;
        if (!tryAcquireThrottleSlot(lastEmit, key, now())) return;
        const diagnostic = opts.resolveProviderDiagnostic?.(providerId, opts.agent);
        log.warn('provider upstream failure', {
          stage: 'upstream-response',
          agent: opts.agent,
          preset: diagnostic?.preset ?? 'unknown',
          target: providerUpstreamTargetCode(ctx.upstreamBase, ctx.url),
          credential: diagnostic?.credential ?? 'unknown',
          reason: zhipuQuota ? 'ZHIPU_QUOTA_1113' : cls.code,
          status: ctx.status,
        });
        _broadcast({
          agent: opts.agent,
          providerId,
          providerName: opts.resolveUserProviderName?.(providerId) ?? providerId,
          ...(sessionId ? { sessionId } : {}),
          code: notice.code,
          retryable: notice.retryable,
          status: ctx.status,
          detail: !observeHealth && cls.detail ? redactSensitiveText(cls.detail) : undefined,
          errorType: extractErrorTypeFromBody(bodyText),
          reqId: ctx.reqId,
        });
      },
      onError: () => {},
    };
  };
}
