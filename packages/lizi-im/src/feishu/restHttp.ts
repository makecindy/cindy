import { AsyncLocalStorage } from 'node:async_hooks';
import type { Cache, Client } from '@larksuiteoapi/node-sdk';

export type FeishuHttpInstance = NonNullable<ConstructorParameters<typeof Client>[0]['httpInstance']>;
export interface FeishuRequestGuard {
  signal: AbortSignal;
  assertCurrent(): void;
}
type HttpInstance = FeishuHttpInstance;

const replyAuthorization = new AsyncLocalStorage<() => Promise<void>>();

export function withFeishuReplyAuthorization<T>(check: (() => Promise<void>) | undefined, send: () => T): T {
  return check ? replyAuthorization.run(check, send) : send();
}

const platformFailure = 'Feishu platform request failed';
const transportCodes = new Set([
  'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ERR_NETWORK', 'ERR_CANCELED',
]);
const transportNames = new Set(['AbortError', 'TimeoutError']);

function safeCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

type FeishuFailureBody = {
  code?: unknown;
  error?: { permission_violations?: unknown };
  data?: { message_id?: unknown };
};

const redactedMessageReceipts = new WeakSet<Error>();

export function hasRedactedMessageReceipt(error: unknown): boolean {
  return error instanceof Error && redactedMessageReceipts.has(error);
}

export function missingFeishuPermissions(body?: FeishuFailureBody): string[] {
  const violations = body?.error?.permission_violations;
  if (body?.code !== 99991672 || !Array.isArray(violations)) return [];
  const scopes = new Set<string>();
  for (const item of violations.slice(0, 64)) {
    const subject: unknown = item?.subject;
    if (typeof subject === 'string' && subject.length <= 128 &&
        /^[a-z][a-z0-9_.-]*(?::[a-z0-9_.-]+)+$/.test(subject)) scopes.add(subject);
  }
  return [...scopes];
}

function safeFailureBody(body?: FeishuFailureBody) {
  const permissions = missingFeishuPermissions(body);
  return {
    code: safeCode(body?.code),
    msg: platformFailure,
    ...(body?.data?.message_id ? { hasMessageId: true } : {}),
    ...(permissions.length > 0 && {
      error: { permission_violations: permissions.map(subject => ({ subject })) },
    }),
  };
}

async function redactFailure<R>(request: Promise<R>): Promise<R> {
  let result: R;
  try {
    result = await request;
  } catch (error) {
    const failure = error as {
      code?: unknown;
      name?: unknown;
      response?: { status?: unknown; data?: FeishuFailureBody };
    } | null;
    const response = failure?.response;
    const safeError = new Error(platformFailure);
    if (!response) {
      const { code, name } = failure ?? {};
      if (typeof name === 'string' && transportNames.has(name)) safeError.name = name;
      throw typeof code === 'string' && transportCodes.has(code)
        ? Object.assign(safeError, { code })
        : safeError;
    }
    if (response.data?.data?.message_id) redactedMessageReceipts.add(safeError);
    throw Object.assign(safeError, {
      response: {
        status: safeCode(response?.status),
        data: safeFailureBody(response.data),
      },
    });
  }
  if (result && typeof result === 'object') {
    const code = 'code' in result ? safeCode(result.code) : undefined;
    if (code === 99991672) {
      return safeFailureBody(result as FeishuFailureBody) as R;
    }
    if ('msg' in result) {
      return { ...result, ...('code' in result && { code }), msg: code === 0 ? '' : platformFailure };
    }
  }
  return result;
}

export function createRedactedFeishuRestHttp(http: HttpInstance): HttpInstance {
  return {
    request: (...args) => redactFailure(http.request(...args)),
    get: (...args) => redactFailure(http.get(...args)),
    delete: (...args) => redactFailure(http.delete(...args)),
    head: (...args) => redactFailure(http.head(...args)),
    options: (...args) => redactFailure(http.options(...args)),
    post: (...args) => redactFailure(http.post(...args)),
    put: (...args) => redactFailure(http.put(...args)),
    patch: (...args) => redactFailure(http.patch(...args)),
  };
}

type GuardedRequestOptions<D = unknown> = Parameters<HttpInstance['request']>[0] & {
  data?: D;
  signal?: AbortSignal;
};

function withRequestSignal<D>(
  opts: Parameters<HttpInstance['request']>[0] | undefined,
  signal: AbortSignal,
): GuardedRequestOptions<D> {
  const existing = (opts as { signal?: AbortSignal } | undefined)?.signal;
  return {
    ...opts,
    signal: existing ? AbortSignal.any([signal, existing]) : signal,
  } as GuardedRequestOptions<D>;
}

export function createGuardedFeishuRestHttp(
  http: HttpInstance,
  guard: FeishuRequestGuard,
): HttpInstance {
  const send = <R>(dispatch: () => Promise<R>): Promise<R> => {
    try {
      guard.assertCurrent();
    } catch (error) {
      return Promise.reject(error);
    }
    return dispatch();
  };
  return {
    request: opts => send(() => http.request(withRequestSignal(opts, guard.signal))),
    get: (url, opts) => send(() => http.get(url, withRequestSignal(opts, guard.signal))),
    delete: (url, opts) => send(() => http.delete(url, withRequestSignal(opts, guard.signal))),
    head: (url, opts) => send(() => http.head(url, withRequestSignal(opts, guard.signal))),
    options: (url, opts) => send(() => http.options(url, withRequestSignal(opts, guard.signal))),
    post: (url, data, opts) => send(() => http.post(url, data, withRequestSignal(opts, guard.signal))),
    put: (url, data, opts) => send(() => http.put(url, data, withRequestSignal(opts, guard.signal))),
    patch: (url, data, opts) => send(() => http.patch(url, data, withRequestSignal(opts, guard.signal))),
  };
}

export function createFeishuRestHttp(
  base: HttpInstance,
  options?: { redactRestErrors?: boolean; requestGuard?: FeishuRequestGuard },
): HttpInstance {
  const redacted = options?.redactRestErrors ? createRedactedFeishuRestHttp(base) : base;
  return options?.requestGuard ? createGuardedFeishuRestHttp(redacted, options.requestGuard) : redacted;
}

const tenantTokenPath = '/open-apis/auth/v3/tenant_access_token/internal';
const messagePath = '/open-apis/im/v1/messages';
const messageDetailPath = /^\/open-apis\/im\/v1\/messages\/[^/]+$/;
const replyPath = /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/;

function isFeishuTenantTokenRejection(body: unknown): boolean {
  return !!body && typeof body === 'object' && 'code' in body && body.code === 99991663;
}

function isFeishuTenantTokenHttpRejection(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  return response?.status === 401 && isFeishuTenantTokenRejection(response.data);
}

export function createFeishuTenantRest(
  sdk: Pick<typeof import('@larksuiteoapi/node-sdk'), 'CTenantAccessToken'>,
  createHttp: () => HttpInstance,
  getCurrentToken: () => Promise<string | undefined>,
): { cache: Cache; httpInstance: HttpInstance } {
  let transport: HttpInstance | undefined;
  const http = () => transport ??= createHttp();
  type TokenBody = { code?: unknown; tenant_access_token?: unknown };
  type RequestOptions = Parameters<HttpInstance['request']>[0];
  let cached: { value: string; expiresAt?: number } | undefined;
  type Exchange = { result: Promise<TokenBody>; value?: string };
  let exchange: Exchange | undefined;

  const cache: Cache = {
    async get(key) {
      if (key !== sdk.CTenantAccessToken || !cached) return undefined;
      return cached.expiresAt === undefined || cached.expiresAt > Date.now() ? cached.value : undefined;
    },
    async set(key, value, expiresAt) {
      if (key !== sdk.CTenantAccessToken || typeof value !== 'string' || exchange?.value !== value) return false;
      cached = { value, expiresAt };
      exchange = undefined;
      return true;
    },
  };

  async function request(
    opts: RequestOptions,
    allowRetry: boolean,
  ) {
    const path = opts.url?.replace(/^https?:\/\/[^/]+/, '') ?? '';
    const method = opts.method?.toUpperCase();
    const history = path === messagePath && method === 'GET';
    const send = method === 'POST' && (path === messagePath || replyPath.test(path));
    const detail = method === 'GET' && messageDetailPath.test(path);
    const used = (history || send || detail) && cached && opts.headers?.Authorization === 'Bearer ' + cached.value
      ? cached : undefined;

    async function onRejection<R>(original: () => R): Promise<R> {
      if (used && cached === used) cached = undefined;
      if (used && history && allowRetry) {
        const fresh = await getCurrentToken();
        if (fresh) return request({ ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + fresh } }, false);
      }
      return original();
    }

    try {
      const authorize = replyAuthorization.getStore();
      if (authorize && method !== 'GET') await authorize();
      const response = await http().request(opts);
      if (isFeishuTenantTokenRejection(response)) return onRejection(() => response);
      return response;
    } catch (error) {
      if (!isFeishuTenantTokenHttpRejection(error)) throw error;
      return onRejection(() => { throw error; });
    }
  }

  return {
    cache,
    httpInstance: {
      request: opts => {
        const { retryHistoryToken, ...requestOpts } = opts as RequestOptions & { retryHistoryToken?: boolean };
        return request(requestOpts, retryHistoryToken !== false);
      },
      post: async <T, R = T, D = unknown>(url: string, data?: D, opts?: RequestOptions): Promise<R> => {
        if (!url.endsWith(tenantTokenPath)) return http().post<T, R>(url, data, opts);
        if (exchange) return exchange.result as Promise<R>;
        const current: Exchange = {
          result: http().post<TokenBody>(url, data, opts).then(body => {
            const token = body?.tenant_access_token;
            if (typeof token === 'string' && token.trim() !== '') {
              current.value = token;
              return body;
            }
            exchange = undefined;
            if (!token && typeof body?.code === 'number' && body.code !== 0) return body;
            throw new Error(platformFailure);
          }, error => {
            exchange = undefined;
            throw error;
          }),
        };
        exchange = current;
        return current.result as Promise<R>;
      },
      get: (...args) => http().get(...args),
      delete: (...args) => http().delete(...args),
      head: (...args) => http().head(...args),
      options: (...args) => http().options(...args),
      put: (...args) => http().put(...args),
      patch: (...args) => http().patch(...args),
    },
  };
}
