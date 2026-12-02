import type { Client } from '@larksuiteoapi/node-sdk';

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
