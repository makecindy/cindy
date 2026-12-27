import { i18n } from '@/i18n';
import { retryAfterDeadline } from '@cindy/auth-client';
import { isMobileAccessTokenAccountCurrent, mobileTokenAccountKey } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { selfHostedRelayAuthorizationFor } from '@/device-link/selfHostedRelayRouting';
import { isAgentNetMediaReference } from '@cindy/agent-net-protocol';
import { isExpoAndroidDnsFailure } from './expoAndroidDnsFailure';

export const RELAY_CREDENTIAL_INVALID = 'RELAY_CREDENTIAL_INVALID';
export const RELAY_CREDENTIAL_UNAVAILABLE = 'RELAY_CREDENTIAL_UNAVAILABLE';

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    public readonly details?: Record<string, unknown>,
    public readonly retryAt?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiFetchOptions {
  baseUrl: string;
  method?: string;
  token?: string | null;
  body?: unknown;
  timeoutMs?: number;
  cache?: 'no-store';
  redirect?: 'error';
  assertCurrent?: () => void;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const DEFAULT_API_TIMEOUT_MS = 20_000;
type AccountUnavailableHandler = () => void | Promise<void>;
let accountUnavailableHandler: AccountUnavailableHandler | null = null;

export function registerAccountUnavailableHandler(
  handler: AccountUnavailableHandler,
): () => void {
  accountUnavailableHandler = handler;
  return () => {
    if (accountUnavailableHandler === handler) accountUnavailableHandler = null;
  };
}

export async function apiFetchRaw<T>(
  path: string,
  opts: ApiFetchOptions,
): Promise<T> {
  opts.assertCurrent?.();
  if (opts.signal?.aborted) throw requestAborted();
  if (path.startsWith('/api/device-link/media') && typeof (opts.body as { key?: unknown })?.key === 'string'
    && isAgentNetMediaReference((opts.body as { key: string }).key)) {
    const { mobileAgentNetMediaRequest } = await import('@/device-link/agentNetMediaApi');
    const { token: _accountToken, ...nativeOptions } = opts;
    const result = await mobileAgentNetMediaRequest<T>(path, nativeOptions);
    opts.assertCurrent?.();
    if (result.handled) return result.value;
  }
  const relayAuth = selfHostedRelayAuthorizationFor(opts.baseUrl);
  if (relayAuth?.kind === 'blocked') {
    throw new ApiError(RELAY_CREDENTIAL_UNAVAILABLE, 0, i18n.t('relay.errors.credentialUnavailable'));
  }
  const headers: Record<string, string> = { ...opts.headers, 'Content-Type': 'application/json' };
  if (relayAuth) headers.Authorization = `CindyRelay ${relayAuth.credential}`;
  else if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cache === 'no-store') {
    headers['Cache-Control'] = 'no-cache, no-store';
    headers.Pragma = 'no-cache';
  }

  const accountAtSend = mobileTokenAccountKey(opts.token);
  const startedAt = Date.now();
  let response: Response;
  let data: unknown = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  let cancelRequest: (() => void) | undefined;
  try {
    const cancellation = opts.signal ? new Promise<never>((_resolve, reject) => {
      cancelRequest = () => { controller?.abort(); reject(requestAborted()); };
      opts.signal!.addEventListener('abort', cancelRequest, { once: true });
    }) : null;
    const requestPromise = (async (): Promise<{ response: Response; data: unknown }> => {
      const nextResponse = await fetch(opts.baseUrl + path, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller?.signal ?? opts.signal,
        ...(opts.cache ? { cache: opts.cache } : {}),
        ...(opts.redirect ? { redirect: opts.redirect } : {}),
      });
      let nextData: unknown = null;
      try {
        nextData = await nextResponse.json();
      } catch (error) {
        if (opts.signal?.aborted) throw requestAborted();
        if (nextResponse.status === 204 || nextResponse.status === 205) {
          return { response: nextResponse, data: null };
        }
        mobileDebugLog('warn', 'network', 'response read failed', { status: nextResponse.status },
          error instanceof SyntaxError ? 'SyntaxError' : error);
        if (nextResponse.ok) {
          throw new ApiError('INVALID_RESPONSE', nextResponse.status, i18n.t('apiErrors.requestFailed'));
        }
        nextData = null;
      }
      return { response: nextResponse, data: nextData };
    })();
    const pending = [requestPromise];
    if (cancellation) pending.push(cancellation);
    if (timeoutMs > 0) pending.push(new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        void requestPromise.catch(() => undefined);
        reject(new ApiError('REQUEST_TIMEOUT', 0, i18n.t('apiErrors.requestTimeout')));
        controller?.abort();
      }, timeoutMs);
    }));
    const result = await Promise.race(pending);
    response = result.response;
    data = result.data;
  } catch (err) {
    if (opts.signal?.aborted) throw requestAborted();
    if (!(err instanceof ApiError) || err.code === 'REQUEST_TIMEOUT') {
      mobileDebugLog('warn', 'network', 'request failed', err);
    }
    if (err instanceof ApiError) throw err;
    if (isAbortError(err)) {
      throw new ApiError('REQUEST_TIMEOUT', 0, i18n.t('apiErrors.requestTimeout'));
    }
    if (err instanceof TypeError || (err instanceof Error && isExpoAndroidDnsFailure(err.message))) {
      const webHint = typeof document !== 'undefined'
        ? i18n.t('apiErrors.networkUnavailableWebHint')
        : '';
      throw new ApiError('NETWORK_UNAVAILABLE', 0, i18n.t('apiErrors.networkUnavailable', { webHint }));
    }
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (cancelRequest) opts.signal?.removeEventListener('abort', cancelRequest);
  }

  opts.assertCurrent?.();
  if (opts.signal?.aborted) throw requestAborted();
  if (!response.ok) {
    const error = readError(data);
    const code = relayAuth && response.status === 401
      ? RELAY_CREDENTIAL_INVALID
      : error.code ?? `HTTP_${response.status}`;
    if (response.status === 401 && code === 'ACCOUNT_UNAVAILABLE' && isMobileAccessTokenAccountCurrent(opts.token, accountAtSend)) {
      try {
        await accountUnavailableHandler?.();
      } catch {
      }
    }
    const retryAt = (response.status === 429 || response.status === 503)
      ? retryAfterDeadline(response)
      : undefined;
    if (response.status === 429 || response.status === 408 || response.status >= 500) {
      mobileDebugLog('warn', 'network', 'http error', {
        method: opts.method ?? 'GET',
        path: redactApiPath(path),
        status: response.status,
        code,
        elapsedMs: Date.now() - startedAt,
        ...(retryAt !== undefined ? { retryAfterMs: Math.max(0, retryAt - Date.now()) } : {}),
      });
    }
    throw new ApiError(code, response.status, error.message ?? i18n.t('apiErrors.requestFailed'), error.details, retryAt);
  }

  return data as T;
}

function redactApiPath(path: string): string {
  const base = path.split('?')[0] ?? '';
  return base
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d{6,}(?=\/|$)/g, '/:id');
}

function requestAborted(): Error {
  return Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
}

function isAbortError(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'name' in err && err.name === 'AbortError';
}

function readError(data: unknown): { code?: string; message?: string; details?: Record<string, unknown> } {
  if (!data || typeof data !== 'object') return {};
  const payload = data as Record<string, unknown>;
  const nested = payload.error;
  const record = nested && typeof nested === 'object'
    ? nested as Record<string, unknown>
    : payload;
  return {
    code: typeof record.code === 'string' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
    details: record.details && typeof record.details === 'object' && !Array.isArray(record.details)
      ? record.details as Record<string, unknown> : undefined,
  };
}
