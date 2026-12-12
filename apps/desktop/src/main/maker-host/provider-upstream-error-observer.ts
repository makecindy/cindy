import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import type { ResponseObserver, ResponseObserverCtx, ResponseObserverSink } from '@cindy/anthropic-compat-proxy';
import type { Logger } from '@cindy/maker-core';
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
import { createMakerLogger } from './logger-adapter.js';

type UpstreamErrorLogger = Pick<Logger, 'warn'>;

const defaultLog = createMakerLogger('provider-upstream-error');
const UPSTREAM_ERROR_DETAIL_MAX_CHARS = 512;

function sanitizeUpstreamErrorDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  return redactSensitiveText(detail)
    .replace(/(authorization|x-api-key|x-goog-api-key)(["'\s:=]+)(?:(?:bearer|basic|token|apikey)\s+)?[^\s"',}]+/gi, '$1$2<redacted>')
    .slice(0, UPSTREAM_ERROR_DETAIL_MAX_CHARS);
}

function upstreamOriginForLog(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '<invalid-url>';
  }
}

function logProviderUpstreamError(
  logger: UpstreamErrorLogger,
  event: ProviderUpstreamErrorEvent,
  upstreamBase?: string,
): void {
  try {
    const upstream = upstreamOriginForLog(upstreamBase);
    logger.warn('provider upstream request failed', {
      agent: event.agent,
      providerId: event.providerId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(upstream ? { upstream } : {}),
      status: event.status,
      code: event.code,
      retryable: event.retryable,
      ...(event.errorType ? { errorType: event.errorType } : {}),
      ...(event.reqId !== undefined ? { reqId: event.reqId } : {}),
      ...(event.detail ? { detail: event.detail } : {}),
    });
  } catch {
  }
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
  upstreamBase?: string;
  status: number;
  bodyText: string;
  now?: () => number;
  logger?: UpstreamErrorLogger;
}): void {
  const now = params.now ?? Date.now;
  const cls = classifyProviderError({ status: params.status, bodyText: params.bodyText });
  const sessionId = params.sessionId?.trim() || undefined;
  const bucket = isRetryableUpstream5xx({ retryable: cls.retryable, status: params.status }) ? '5xx' : 'non5xx';
  const key = `${params.agent}:${sessionId ?? ''}:${params.providerId}:${cls.code}:${bucket}`;
  if (!tryAcquireThrottleSlot(bridgeLastEmit, key, now())) return;
  const event: ProviderUpstreamErrorEvent = {
    agent: params.agent,
    providerId: params.providerId,
    providerName: params.providerName ?? params.providerId,
    ...(sessionId ? { sessionId } : {}),
    code: cls.code,
    retryable: cls.retryable,
    status: params.status,
    detail: sanitizeUpstreamErrorDetail(cls.detail),
    errorType: extractErrorTypeFromBody(params.bodyText),
  };
  logProviderUpstreamError(params.logger ?? defaultLog, event, params.upstreamBase);
  _broadcast(event);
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
  now?: () => number;
  logger?: UpstreamErrorLogger;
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
        const bucket = isRetryableUpstream5xx({ retryable: cls.retryable, status: ctx.status }) ? '5xx' : 'non5xx';
        const key = `${sessionId ?? ''}:${providerId}:${cls.code}:${bucket}`;
        if (!tryAcquireThrottleSlot(lastEmit, key, now())) return;
        const event: ProviderUpstreamErrorEvent = {
          agent: opts.agent,
          providerId,
          providerName: opts.resolveUserProviderName?.(providerId) ?? providerId,
          ...(sessionId ? { sessionId } : {}),
          code: cls.code,
          retryable: cls.retryable,
          status: ctx.status,
          detail: !observeHealth ? sanitizeUpstreamErrorDetail(cls.detail) : undefined,
          errorType: extractErrorTypeFromBody(bodyText),
          reqId: ctx.reqId,
        };
        logProviderUpstreamError(opts.logger ?? defaultLog, event, ctx.upstreamBase);
        _broadcast(event);
      },
      onError: () => {},
    };
  };
}
