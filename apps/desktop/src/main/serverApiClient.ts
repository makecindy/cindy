import { retryAfterDeadline } from '@cindy/auth-client';
import { requestErrorMessage } from './requestErrorMessage.js';
import type { createLogger } from './logger.js';
import { extractSafeTransportErrorCode, type SafeTransportErrorCode } from './utils/errorChain.js';

export class ServerApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
    public readonly retryAt?: number,
    public readonly servedBaseUrl?: string,
    public readonly transportCode?: SafeTransportErrorCode,
  ) {
    super(message);
    this.name = 'ServerApiError';
  }
}

export class RequestNotSentError extends Error {
  readonly code = 'REQUEST_NOT_SENT';
  constructor(cause?: unknown) {
    super('Request was rejected before dispatch');
    this.name = 'RequestNotSentError';
    this.cause = cause;
  }
}

export interface ApiFetchOptions {
  method?: string;
  body?: unknown;
  bodyFactory?: () => unknown;
  headers?: Record<string, string>;
  cache?: RequestCache;
  redirect?: RequestRedirect;
  token?: string | null;
  authorization?: string;
  skipAutoRefresh?: boolean;
  skipSessionInvalidation?: boolean;
  baseUrl: string | (() => string);
  beforeHop?: (resolvedBaseUrl: string) => void;
  prepareHop?: () => Promise<void> | void;
  beforeDispatch?: () => void;
  onRetryAfter?: (retryAt: number, servedBaseUrl: string, statusCode?: number) => void;
  onResponseDate?: (rawDate: string, statusCode: number) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  redactErrorDetails?: boolean;
  logLabel?: string;
  allowedRedactedErrorCodes?: readonly string[];
  expectedErrors?: readonly { status: number; code?: string }[];
  transientGatewayRetries?: 0 | 1;
}

export interface ServerApiClientPorts {
  fetch: typeof globalThis.fetch;
  locale(): string;
  auth: Pick<typeof import('./authManager.js'), 'getAccessToken' | 'refresh' | 'invalidateSession'>;
  log: Pick<ReturnType<typeof createLogger>, 'debug' | 'warn' | 'error'>;
  random?: () => number;
}

const TRANSIENT_RETRY_MIN_DELAY_MS = 200;
const TRANSIENT_RETRY_JITTER_MS = 400;
const TRANSIENT_RETRY_MIN_REMAINING_MS = 500;

export function createServerApiClient(ports: ServerApiClientPorts) {
const { log } = ports;
const random = ports.random ?? Math.random;
function redactedLogPath(apiPath: string): string {
  const pathname = apiPath.split(/[?#]/, 1)[0];
  const segments = pathname.split('/').filter(Boolean).slice(0, 3);
  return segments.length > 0 ? `/${segments.join('/')}` : '/';
}

interface RawResponse<T> {
  ok: boolean;
  status: number;
  data: T | null;
  retryAt?: number;
  servedBaseUrl: string;
  sentAuthorization: boolean;
  networkFailureLogged?: true;
  transportCode?: SafeTransportErrorCode;
}

function attachAbortMetadata(
  signal: AbortSignal | undefined,
  retryAt: number | undefined,
  servedBaseUrl: string | undefined,
  httpStatus: number | undefined,
): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason === null || typeof reason !== 'object') return;
  try {
    if (retryAt !== undefined) Object.assign(reason, { retryAt });
    if (servedBaseUrl !== undefined) Object.assign(reason, { servedBaseUrl });
    if (httpStatus !== undefined) Object.assign(reason, { httpStatus });
  } catch {
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    onAbort?.();
    return Promise.reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      onAbort?.();
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

interface RetryTiming {
  budgetMs: number;
  refreshMs?: number;
  backoffMs?: number;
}

function timeoutFields(timing: RetryTiming, hopBudgetMs: number, headersMs: number | undefined): string[] {
  const fields = ['phase=' + (headersMs === undefined ? 'fetch' : 'body'),
    'budgetMs=' + timing.budgetMs, 'hopBudgetMs=' + hopBudgetMs];
  if (headersMs !== undefined) fields.push('headersMs=' + headersMs);
  if (timing.refreshMs !== undefined) fields.push('refreshMs=' + timing.refreshMs);
  if (timing.backoffMs !== undefined) fields.push('backoffMs=' + timing.backoffMs);
  return fields;
}

async function rawFetch<T>(apiPath: string, opts: ApiFetchOptions, timing?: RetryTiming): Promise<RawResponse<T>> {
  opts.signal?.throwIfAborted();
  if (opts.prepareHop) {
    await opts.prepareHop();
    opts.signal?.throwIfAborted();
  }
  const baseUrl = typeof opts.baseUrl === 'function' ? opts.baseUrl() : opts.baseUrl;
  opts.beforeHop?.(baseUrl);
  const url = baseUrl + apiPath;
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept-Language': ports.locale(),
    ...(opts.headers ?? {}),
  };
  if (opts.authorization !== undefined) {
    headers['Authorization'] = opts.authorization;
  } else {
    const token = opts.token !== undefined ? opts.token : ports.auth.getAccessToken();
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }
  }
  const sentAuthorization = Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === 'authorization' && value.length > 0,
  );
  const timeoutMs = opts.timeoutMs ?? 0;
  const controller = timeoutMs > 0 || opts.signal ? new AbortController() : null;
  const abort = () => controller?.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', abort, { once: true });
  const startedAt = Date.now();
  let timedOut = false;
  const timeoutId = controller && timeoutMs > 0 ? setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort();
  }, timeoutMs) : null;
  let fetchStarted = false;
  let headersMs: number | undefined;
  let responseRetryAt: number | undefined;
  let responseStatus: number | undefined;
  try {
    const body = opts.bodyFactory ? opts.bodyFactory() : opts.body;
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
    fetchStarted = true;
    const fetchPromise = ports.fetch(url, {
      method,
      headers,
      cache: opts.cache,
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
      body: serializedBody,
      signal: controller?.signal,
      ...(opts.beforeDispatch ? { beforeDispatch: opts.beforeDispatch } : {}),
    } as RequestInit & { beforeDispatch?: () => void });
    const response = await raceWithAbort(fetchPromise, controller?.signal, () => {
      void fetchPromise.then(res => res.body?.cancel().catch(() => undefined), () => undefined);
    });
    if (timing) headersMs = Math.max(0, Date.now() - startedAt);
    const retryAt =
      response.status === 429 || response.status === 503
        ? retryAfterDeadline(response)
        : undefined;
    responseRetryAt = retryAt;
    responseStatus = response.ok ? undefined : response.status;
    if (!response.redirected) {
      const responseDate = response.headers?.get?.('date');
      if (responseDate) {
        try {
          opts.onResponseDate?.(responseDate, response.status);
        } catch {
          log.warn('response date observer failed', opts.logLabel ?? redactedLogPath(apiPath));
        }
      }
    }
    if (retryAt !== undefined) {
      try {
        opts.onRetryAfter?.(retryAt, baseUrl, response.status);
      } catch {
        log.warn('rate limit observer failed', opts.logLabel ?? redactedLogPath(apiPath));
      }
    }
    let data: T | null = null;
    try {
      data = response.status === 204 ? undefined as T : (await raceWithAbort(response.json(), controller?.signal, () => {
        void response.body?.cancel().catch(() => undefined);
      })) as T;
    } catch (error) {
      attachAbortMetadata(opts.signal, responseRetryAt, baseUrl, responseStatus);
      opts.signal?.throwIfAborted();
      if (controller?.signal.aborted) {
        if (responseStatus !== undefined) {
          return {
            ok: false,
            status: responseStatus,
            data: null,
            retryAt,
            servedBaseUrl: baseUrl,
            sentAuthorization,
          };
        }
        throw error;
      }
      log.warn('response read failed', opts.logLabel ?? redactedLogPath(apiPath),
        { status: response.status },
        opts.redactErrorDetails || opts.logLabel ? '[response details hidden]' : requestErrorMessage(error));
      data = null;
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      retryAt,
      servedBaseUrl: baseUrl,
      sentAuthorization,
    };
  } catch (err) {
    if (err instanceof RequestNotSentError) throw err;
    attachAbortMetadata(opts.signal, responseRetryAt, baseUrl, responseStatus);
    const aborted = opts.signal?.aborted === true;
    if (opts.redactErrorDetails && (!aborted || fetchStarted)) {
      const code = extractSafeTransportErrorCode(fetchStarted ? err : undefined, { timedOut, aborted });
      const logFailure = code === 'ABORTED' ? log.debug.bind(log) : log.error.bind(log);
      logFailure(
        'serverApiFetch.redacted_network_error',
        'path=' + (opts.logLabel ?? redactedLogPath(apiPath)),
        'method=' + method,
        'code=' + code,
        'ms=' + Math.max(0, Date.now() - startedAt),
        ...(timedOut && timing ? timeoutFields(timing, timeoutMs, headersMs) : []),
      );
    }
    opts.signal?.throwIfAborted();
    if (!opts.redactErrorDetails) {
      log.error('fetch failed', opts.logLabel ?? apiPath, requestErrorMessage(err));
    }
    return {
      ok: false,
      status: 0,
      data: null,
      retryAt: responseRetryAt,
      servedBaseUrl: baseUrl,
      sentAuthorization,
      networkFailureLogged: true,
      transportCode: extractSafeTransportErrorCode(fetchStarted ? err : undefined, { timedOut }),
    };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    opts.signal?.removeEventListener('abort', abort);
  }
}

function waitForRefresh(refresh: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return refresh;
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    refresh.then(value => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(signal.aborted ? signal.reason : error);
    });
    if (signal.aborted) abort();
  });
}

function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function isTransientGatewayResponse<T>(result: RawResponse<T>): boolean {
  if (result.ok) return false;
  if (result.status === 502 || result.status === 504) return true;
  return result.status === 503 && readErrorCode(result.data) === null;
}

async function serverApiFetch<T>(apiPath: string, opts: ApiFetchOptions): Promise<T> {
  const maxTransientRetries = Math.min(1, Math.max(0, Math.floor(opts.transientGatewayRetries ?? 0)));
  const totalTimeoutMs = opts.timeoutMs ?? 0;
  const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : undefined;
  const remainingTimeoutMs = () => (deadlineAt !== undefined ? Math.max(0, deadlineAt - Date.now()) : 0);
  const hopOpts = (): ApiFetchOptions => (
    deadlineAt !== undefined ? { ...opts, timeoutMs: Math.max(1, remainingTimeoutMs()) } : opts
  );

  const timing: RetryTiming | undefined = opts.redactErrorDetails && (opts.method ?? 'GET') === 'GET'
    && maxTransientRetries > 0 && totalTimeoutMs > 0 ? { budgetMs: totalTimeoutMs } : undefined;
  let result = await rawFetch<T>(apiPath, opts, timing);
  opts.signal?.throwIfAborted();
  let refreshedAndRetried = false;
  let transientRetriesUsed = 0;

  for (;;) {
    const currentCode = readErrorCode(result.data) ?? statusToCode(result.status);
    if (
      !refreshedAndRetried &&
      result.status === 401 &&
      result.sentAuthorization &&
      !opts.skipAutoRefresh &&
      currentCode !== 'ACCOUNT_UNAVAILABLE' &&
      isRefreshableUnauthorizedCode(currentCode)
    ) {
      opts.signal?.throwIfAborted();
      const refreshStart = timing ? Date.now() : 0;
      const refreshed = await waitForRefresh(ports.auth.refresh({ serverRejectedToken: true }), opts.signal);
      if (timing) timing.refreshMs = Math.max(0, Date.now() - refreshStart);
      opts.signal?.throwIfAborted();
      if (refreshed) {
        if (maxTransientRetries > 0 && deadlineAt !== undefined && remainingTimeoutMs() <= 0) {
          result = {
            ok: false,
            status: 0,
            data: null,
            servedBaseUrl: result.servedBaseUrl,
            sentAuthorization: result.sentAuthorization,
          };
          break;
        }
        refreshedAndRetried = true;
        result = await rawFetch<T>(apiPath, maxTransientRetries > 0 ? hopOpts() : opts, timing);
        opts.signal?.throwIfAborted();
        continue;
      }
      break;
    }

    if (transientRetriesUsed < maxTransientRetries && isTransientGatewayResponse(result)) {
      opts.signal?.throwIfAborted();
      if (typeof opts.baseUrl === 'function') opts.baseUrl();
      const delayMs = TRANSIENT_RETRY_MIN_DELAY_MS + Math.floor(random() * TRANSIENT_RETRY_JITTER_MS);
      if (deadlineAt !== undefined && remainingTimeoutMs() < delayMs + TRANSIENT_RETRY_MIN_REMAINING_MS) {
        break;
      }
      transientRetriesUsed++;
      log.debug(
        'serverApiFetch.transient_retry',
        'path=' + (opts.logLabel ?? redactedLogPath(apiPath)),
        'method=' + (opts.method ?? 'GET'),
        'status=' + result.status,
        'delayMs=' + delayMs,
      );
      const backoffStart = timing ? Date.now() : 0;
      await waitWithAbort(delayMs, opts.signal);
      if (timing) timing.backoffMs = Math.max(0, Date.now() - backoffStart);
      opts.signal?.throwIfAborted();
      if (deadlineAt !== undefined && remainingTimeoutMs() < TRANSIENT_RETRY_MIN_REMAINING_MS) {
        break;
      }
      result = await rawFetch<T>(apiPath, hopOpts(), timing);
      opts.signal?.throwIfAborted();
      continue;
    }

    break;
  }

  if (!result.ok) {
    const errCode = readErrorCode(result.data) ?? statusToCode(result.status);
    const errMsg = readErrorMessage(result.data) ?? `请求失败 (${result.status})`;
    const publicCode =
      opts.redactErrorDetails && !opts.allowedRedactedErrorCodes?.includes(errCode)
        ? statusToCode(result.status)
        : errCode;
    if (
      !opts.skipSessionInvalidation && result.status === 401 &&
      (errCode === 'ACCOUNT_UNAVAILABLE' ||
        (refreshedAndRetried && isRefreshableUnauthorizedCode(errCode)))
    ) {
      void ports.auth.invalidateSession(
        errCode === 'ACCOUNT_UNAVAILABLE'
          ? 'account-unavailable'
          : 'resource-unauthorized-after-refresh',
      );
    }
    if (!result.networkFailureLogged) {
      const expected = opts.expectedErrors?.some(({ status, code }) =>
        result.status === status && (code === undefined || code === errCode));
      const logNotOk = expected ? log.debug.bind(log) : log.warn.bind(log);
      if (opts.redactErrorDetails) {
        logNotOk(
          'serverApiFetch.redacted_not_ok',
          'path=' + (opts.logLabel ?? redactedLogPath(apiPath)),
          'method=' + (opts.method ?? 'GET'),
          'status=' + result.status,
          'code=' + publicCode,
        );
      } else {
        const fields = [
          'serverApiFetch.not_ok',
          'path=' + (opts.logLabel ?? apiPath),
          'method=' + (opts.method ?? 'GET'),
          'status=' + result.status,
          'code=' + errCode,
        ];
        if (!opts.logLabel) fields.push('msg=' + errMsg);
        logNotOk(...fields);
      }
    }
    throw new ServerApiError(
      publicCode,
      result.status,
      opts.redactErrorDetails ? `请求失败 (${result.status})` : errMsg,
      result.retryAt,
      result.servedBaseUrl,
      result.transportCode,
    );
  }
  if (result.data === null) {
    throw new ServerApiError('EMPTY_RESPONSE', result.status, '响应体为空');
  }
  return result.data;
}

function isRefreshableUnauthorizedCode(code: string): boolean {
  return code === 'TOKEN_EXPIRED' || code === 'INVALID_TOKEN' || code === 'UNAUTHORIZED';
}

function readErrorCode(data: unknown): string | null {
  if (data && typeof data === 'object' && 'error' in data) {
    const err = (data as { error?: { code?: string } }).error;
    if (err && typeof err.code === 'string') return err.code;
  }
  return null;
}

function readErrorMessage(data: unknown): string | null {
  if (data && typeof data === 'object' && 'error' in data) {
    const err = (data as { error?: { message?: string } }).error;
    if (err && typeof err.message === 'string') return err.message;
  }
  return null;
}

function statusToCode(status: number): string {
  if (status === 0) return 'NETWORK_ERROR';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'INTERNAL_ERROR';
  return `HTTP_${status}`;
}

return serverApiFetch;
}
