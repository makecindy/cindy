import { retryAfterDeadline } from '@cindy/auth-client';
import { requestErrorMessage } from './requestErrorMessage.js';
import type { createLogger } from './logger.js';

export class ServerApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
    public readonly retryAt?: number,
    /**
     * 真正服务了这次响应的 base URL。调用方按它分桶记限流期限:401 之后的重试可能
     * 落在另一个区域 / 中转上,而**在途**请求的线路也可能已经被换掉 —— 期限属于服务
     * 这次响应的那条线路,不是「读全局时的那条」。
     */
    public readonly servedBaseUrl?: string,
  ) {
    super(message);
    this.name = 'ServerApiError';
  }
}

/** A local admission check failed before the transport accepted a request. */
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
  /** 每次实际请求前重建 body；401 refresh 重试时会再次调用，优先于静态 body。 */
  bodyFactory?: () => unknown;
  headers?: Record<string, string>;
  cache?: RequestCache;
  redirect?: RequestRedirect;
  /** 显式传 token；不传则取 authManager.getAccessToken()。 */
  token?: string | null;
  /**
   * 完整的 Authorization 头(如自建中转的 `CindyRelay <凭证>`)。提供时不注入 Cindy 账号
   * token,调用方还应同时设置 skipAutoRefresh / skipSessionInvalidation,避免对方的 401
   * 牵连官方登录态。
   */
  authorization?: string;
  /** 跳过 401 自动 refresh（避免无限循环；refresh 自身调用时禁用）。 */
  skipAutoRefresh?: boolean;
  /** Fixed-identity teardown requests must not invalidate a newer active account. */
  skipSessionInvalidation?: boolean;
  /**
   * 目标服务 base URL(必传;来自 clientEndpoints 的对应字段或注入方)。
   * 区域相关服务必须传 resolver：401 refresh 可能切换登录区域，重试前要重新
   * 读取端点，不能把新区域 token 发到首次请求的旧区域。
   */
  baseUrl: string | (() => string);
  /**
   * 每一跳物理请求发出前调用,入参是**这一跳**解析出的 base URL。与 `bodyFactory` 一样,
   * 401 刷新后的重试会再跑一次:刷新可能把请求换到另一个端点(区域切换 / 中转切换),
   * 调用方的每跳门禁(如设备目录的限流退避)必须按这一跳真正要用的端点复查 —— 只在
   * 调用前查一次时,新端点上已记的期限拦不住那次物理重试,会把它的限流窗口越推越远
   * (Codex review #9360「Recheck cooldown after refresh changes endpoints」)。
   * 抛出即中止这一跳:异常原样抛给调用方,不会被归一成 status 0 的网络失败。
   */
  beforeHop?: (resolvedBaseUrl: string) => void;
  /** Await caller authorization on each attempt before the synchronous endpoint and scope check. */
  prepareHop?: () => Promise<void> | void;
  /** Final synchronous admission immediately before the transport dispatch. */
  beforeDispatch?: () => void;
  /**
   * Observe a server-provided 429/503 Retry-After deadline as soon as headers arrive,
   * before reading the body. Read-specific throttles can share it with other callers.
   * Observer failures are logged without details and never change the response.
   */
  onRetryAfter?: (retryAt: number, servedBaseUrl: string, statusCode?: number) => void;
  /** Abort the request after this many milliseconds; 0 disables the deadline. */
  timeoutMs?: number;
  /** Caller lifetime/deadline, including waiting for shared login refresh and retry. */
  signal?: AbortSignal;
  /** Keep upstream response/network details out of local logs for sensitive flows. */
  redactErrorDetails?: boolean;
  /**
   * 日志里代替真实 path 的**路由模板**。`redactedLogPath` 只按前缀保留固定段数,对
   * `/collection/<id>` 这类「ID 就在浅层」的路径挡不住(如 `/api/plugins/<pluginId>` 的 id
   * 是第 3 段,会外泄用户装的第三方插件身份)。这类调用方**必须**传一个不含身份/入参的模板
   * （如 `/api/plugins`），日志一律用它,不用真实 path（2026-08-06 review）。
   */
  logLabel?: string;
  /**
   * Upstream business codes that may cross a redacted boundary. Messages and
   * response bodies remain hidden; every code must be explicitly allowlisted
   * by the caller. These codes are also safe to include in redacted logs.
   */
  allowedRedactedErrorCodes?: readonly string[];
  /** Expected compatibility responses still throw, but log at debug instead of warn. */
  expectedErrors?: readonly { status: number; code?: string }[];
  /**
   * 仅用于已确认幂等的请求：遇到瞬时网关故障（502/504 或无应用层错误码的 503）时，
   * 在遵守 signal、剩余 timeoutMs 与每次 baseUrl scope 校验的前提下，带 200–600ms
   * 随机抖动退避最多重试 1 次。默认 0（不重试）；绝不对 429、4xx、500 或网络超时重试。
   */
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

/** Common request, refresh, redaction and error contract for both launchers. */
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
  /** 这一跳真正用的 base URL(每次尝试各自解析,重试可能落在另一个端点上)。 */
  servedBaseUrl: string;
  /** 这一跳是否确实带出了 Authorization 头（未带凭证的 401 不代表 token 过期，不得触发 refresh）。 */
  sentAuthorization: boolean;
}

/**
 * 把这一跳已经拿到的限流期限贴到调用方的中止原因上。
 *
 * 期限来自**响应头**:头部到了、正文卡住时,调用方的总期限可能先到(设备目录那一路
 * 给整条读框了 8 秒总期限,比 rawFetch 的单跳超时更早),此时抛出去的是光秃秃的中止
 * 原因,不含任何期限 —— 上层只知道「失败了」,不知道服务端让它等多久,只能按自己的
 * 节奏继续追问,把限流窗口越推越远(Codex review #9360)。所以在重新抛出之前把期限
 * (以及真正服务了这次响应的线路)补上;中止本身照样成立。
 *
 * `httpStatus` 同理:响应头已经到了、服务端已经表态(401/403/404/429...),只是正文
 * 卡住。把它一并带出去,调用方才能区分「服务端权威拒绝」与「连不上」;丢掉状态会把
 * 拒绝归一成 status 0 的暂时性失败,调用方的退避就带着旧快照一直重试那个端点
 * (Codex review #9360「Preserve terminal status across response-body timeouts」)。
 * 只带**非 OK** 的状态:200 + 卡住的正文仍然是暂时性失败,不该被当成权威响应。
 */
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
    // 冻结的中止原因带不上元数据:中止本身照样成立,上层退回自己的节奏。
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

async function rawFetch<T>(apiPath: string, opts: ApiFetchOptions): Promise<RawResponse<T>> {
  opts.signal?.throwIfAborted();
  if (opts.prepareHop) {
    await opts.prepareHop();
    opts.signal?.throwIfAborted();
  }
  const baseUrl = typeof opts.baseUrl === 'function' ? opts.baseUrl() : opts.baseUrl;
  // 每跳门禁在解析完这一跳的端点之后、发请求之前跑。必须放在下面的 try 之外:
  // 门禁抛出的是调用方自己的错误(如限流退避的 429),进 catch 会被归一成 status 0,
  // 调用方就分不出「服务端让我等」和「网络挂了」。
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
  const timeoutId = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  // 响应头给出的限流期限:读响应体卡住时这一跳会走下面的 catch,状态被归一成 0 ——
  // 期限必须一起带出去,否则调用方只知道「失败了」,不知道服务端让它等多久。
  let responseRetryAt: number | undefined;
  // 同理:响应头已经拿到的**非 OK** 状态也要带出去(见 attachAbortMetadata),
  // 否则「服务端已拒绝但正文卡住」会被调用方当成连不上,退避带着旧快照一直重试。
  let responseStatus: number | undefined;
  try {
    const body = opts.bodyFactory ? opts.bodyFactory() : opts.body;
    const fetchPromise = ports.fetch(url, {
      method,
      headers,
      cache: opts.cache,
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller?.signal,
      ...(opts.beforeDispatch ? { beforeDispatch: opts.beforeDispatch } : {}),
    } as RequestInit & { beforeDispatch?: () => void });
    const response = await raceWithAbort(fetchPromise, controller?.signal, () => {
      void fetchPromise.then(res => res.body?.cancel().catch(() => undefined), () => undefined);
    });
    // 限流期限必须在**读响应体之前**从响应头取:响应体可能整个卡住(超时),那时这一跳
    // 走的是下面的 catch,状态被归一成 0 —— 期限跟着一起丢掉,调用方就不知道服务端让它
    // 等多久,只能按自己的节奏继续追问,把限流窗口越推越远。
    const retryAt =
      response.status === 429 || response.status === 503
        ? retryAfterDeadline(response)
        : undefined;
    responseRetryAt = retryAt;
    responseStatus = response.ok ? undefined : response.status;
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
      // 调用方的总期限在这一跳到期:中止原因里要带着这一跳拿到的限流期限、
      // 服务线路与已知的响应状态(见 attachAbortMetadata)。
      attachAbortMetadata(opts.signal, responseRetryAt, baseUrl, responseStatus);
      opts.signal?.throwIfAborted();
      // 自己的超时把响应体掐断了:这是**超时**,不是「服务端返回了空体」。
      // 吞掉它会让上层拿到 200 + 空体(EMPTY_RESPONSE),被当成一次权威响应 ——
      // 设备目录那一路会因此把有界旧快照一起丢掉(超时本该只是暂时性失败)。
      // 保留 abort 原因,让它按 status 0 的暂时性失败走。
      if (controller?.signal.aborted) {
        // 但**响应头已经表态**(401/403/404/429...)时,状态是权威的:正文卡住不改变结论。
        // 把它归一成 status 0 会让已知的 401 变成网络错 —— 刷新 / 登出路径不再触发,
        // 400/403/404 也被当成连不上(Codex review #9360「Preserve HTTP status on
        // internal response-body timeouts」)。只有 200 + 卡住的正文仍是暂时性失败。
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
    opts.signal?.throwIfAborted();
    if (opts.redactErrorDetails) {
      log.error(
        'serverApiFetch.redacted_network_error',
        'path=' + (opts.logLabel ?? redactedLogPath(apiPath)),
        'method=' + method,
      );
    } else {
      log.error('fetch failed', opts.logLabel ?? apiPath, requestErrorMessage(err));
    }
    return {
      ok: false,
      status: 0,
      data: null,
      retryAt: responseRetryAt,
      servedBaseUrl: baseUrl,
      sentAuthorization,
    };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    opts.signal?.removeEventListener('abort', abort);
  }
}

/** Cancel only this waiter; another request may still need the shared refresh. */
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
  // Structured 503 payloads (e.g. SERVICE_UNAVAILABLE when an executor is busy)
  // are authoritative application rejections, not transient gateway blips.
  return result.status === 503 && readErrorCode(result.data) === null;
}

/**
 * 高层 API：成功 → 返回 data；失败 → throw ServerApiError。
 * 可恢复的 401 自动 refresh 一次再重试（除非 `skipAutoRefresh`）。
 * 显式声明 `transientGatewayRetries: 1` 的幂等请求在瞬时 502/503/504 后带抖动最多重试一次。
 */
async function serverApiFetch<T>(apiPath: string, opts: ApiFetchOptions): Promise<T> {
  const maxTransientRetries = Math.min(1, Math.max(0, Math.floor(opts.transientGatewayRetries ?? 0)));
  const totalTimeoutMs = opts.timeoutMs ?? 0;
  const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : undefined;
  const remainingTimeoutMs = () => (deadlineAt !== undefined ? Math.max(0, deadlineAt - Date.now()) : 0);
  const hopOpts = (): ApiFetchOptions => (
    deadlineAt !== undefined ? { ...opts, timeoutMs: Math.max(1, remainingTimeoutMs()) } : opts
  );

  let result = await rawFetch<T>(apiPath, opts);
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
      const refreshed = await waitForRefresh(ports.auth.refresh({ serverRejectedToken: true }), opts.signal);
      opts.signal?.throwIfAborted();
      if (refreshed) {
        if (maxTransientRetries > 0 && deadlineAt !== undefined && remainingTimeoutMs() <= 0) {
          // 刷新已成功但调用方总预算耗尽：未真正发起刷新后重试，既不得设置
          // refreshedAndRetried 触发误退登，也不应把刷新前的旧 401 当成当前拒绝返回。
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
        result = await rawFetch<T>(apiPath, maxTransientRetries > 0 ? hopOpts() : opts);
        opts.signal?.throwIfAborted();
        continue;
      }
      break;
    }

    if (transientRetriesUsed < maxTransientRetries && isTransientGatewayResponse(result)) {
      opts.signal?.throwIfAborted();
      // 提前复验动态 baseUrl（含账号/区域 scope 检查），避免对已失效 scope 空等退避。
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
      await waitWithAbort(delayMs, opts.signal);
      opts.signal?.throwIfAborted();
      if (deadlineAt !== undefined && remainingTimeoutMs() < TRANSIENT_RETRY_MIN_REMAINING_MS) {
        break;
      }
      result = await rawFetch<T>(apiPath, hopOpts());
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
    // 网络异常 rawFetch 已 log;这里补 not-ok 响应(401/5xx 等)的日志,
    // 否则上层 catch 一吞,排查调用链时完全看不到原因。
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
      // logLabel 表示 path 里带身份;上游 `msg` 同样可能回显身份(如「skill <name> not found」),
      // 设了 logLabel 就一并不记 msg。注意这只影响**日志**;抛给调用方的 ServerApiError 仍带真实
      // code/message(SkillHub 依赖 err.code 做 VERSION_RACE 等分支,不能动)。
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
    throw new ServerApiError(
      publicCode,
      result.status,
      opts.redactErrorDetails ? `请求失败 (${result.status})` : errMsg,
      result.retryAt,
      result.servedBaseUrl,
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
