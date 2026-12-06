import { CTenantAccessToken, type Cache, type Client } from '@larksuiteoapi/node-sdk';

type HttpInstance = NonNullable<ConstructorParameters<typeof Client>[0]['httpInstance']>;

const platformFailure = 'Feishu platform request failed';
const transportCodes = new Set([
  'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ERR_NETWORK',
]);
const transportNames = new Set(['AbortError', 'TimeoutError']);

function safeCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

type FeishuFailureBody = { code?: unknown; error?: { permission_violations?: unknown } };

/** Keep just the known CardKit scope, never the rest of a platform diagnostic. */
export function missingCardWritePermission(body?: FeishuFailureBody): boolean {
  const violations = body?.error?.permission_violations;
  return body?.code === 99991672 && Array.isArray(violations) &&
    violations.some(item => item?.subject === 'cardkit:card:write');
}

async function redactFailure<R>(request: Promise<R>): Promise<R> {
  let result: R;
  try {
    result = await request;
  } catch (error) {
    // Axios errors carry the original request body and authorization headers.
    const failure = error as {
      code?: unknown;
      name?: unknown;
      response?: { status?: unknown; data?: FeishuFailureBody };
    } | null;
    const response = failure?.response;
    const safeError = new Error(platformFailure);
    if (!response) {
      // The thread opener uses these signals to retry with the same UUID
      // instead of treating an uncertain delivery as definitely unsent.
      const { code, name } = failure ?? {};
      if (typeof name === 'string' && transportNames.has(name)) safeError.name = name;
      throw typeof code === 'string' && transportCodes.has(code)
        ? Object.assign(safeError, { code })
        : safeError;
    }
    throw Object.assign(safeError, {
      response: {
        status: safeCode(response?.status),
        data: {
          code: safeCode(response.data?.code), msg: platformFailure,
          ...(missingCardWritePermission(response.data) && { error: { permission_violations: [{ subject: 'cardkit:card:write' }] } }),
        },
      },
    });
  }
  if (result && typeof result === 'object' && 'msg' in result) {
    const code = 'code' in result ? safeCode(result.code) : undefined;
    // The SDK also builds errors from HTTP 200 bodies, including a successful
    // status with a missing token. Never forward the platform's diagnostic text.
    return { ...result, ...('code' in result && { code }), msg: code === 0 ? '' : platformFailure };
  }
  return result;
}

/** Wrap the SDK transport per client so Desktop and other instances retain their own configuration. */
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

const tenantTokenPath = '/open-apis/auth/v3/tenant_access_token/internal';
const messagePath = '/open-apis/im/v1/messages';
const replyPath = /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/;

function isFeishuTenantTokenRejection(body: unknown): boolean {
  return !!body && typeof body === 'object' && 'code' in body && body.code === 99991663;
}

function isFeishuTenantTokenHttpRejection(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  return response?.status === 401 && isFeishuTenantTokenRejection(response.data);
}

/** One SDK cache per credential binding. The SDK exchanges the token and sets its expiry. */
export function createFeishuTenantRest(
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
      if (key !== CTenantAccessToken || !cached) return undefined;
      return cached.expiresAt === undefined || cached.expiresAt > Date.now() ? cached.value : undefined;
    },
    async set(key, value, expiresAt) {
      if (key !== CTenantAccessToken || typeof value !== 'string' || exchange?.value !== value) return false;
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
    // Limit recovery to endpoints confirmed to support this tenant identity.
    const send = method === 'POST' && (path === messagePath || replyPath.test(path));
    const used = (history || send) && cached && opts.headers?.Authorization === 'Bearer ' + cached.value
      ? cached : undefined;

    async function onRejection<R>(original: () => R): Promise<R> {
      if (used && cached === used) cached = undefined;
      // Writes keep their original outcome. Only replay a read on this binding.
      if (used && history && allowRetry) {
        const fresh = await getCurrentToken();
        if (fresh) return request({ ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + fresh } }, false);
      }
      return original();
    }

    try {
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
      request: opts => request(opts, true),
      post: async <T, R = T, D = unknown>(url: string, data?: D, opts?: RequestOptions): Promise<R> => {
        if (!url.endsWith(tenantTokenPath)) return http().post<T, R>(url, data, opts);
        if (exchange) return exchange.result as Promise<R>;
        // Share the exchange until the SDK validates and writes its result.
        const current: Exchange = {
          result: http().post<TokenBody>(url, data, opts).then(body => {
            const token = body?.tenant_access_token;
            if (typeof token === 'string' && token.trim() !== '') {
              current.value = token;
              return body;
            }
            exchange = undefined;
            // Let the SDK report a normal business rejection with no usable token.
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
