import type { Client } from '@larksuiteoapi/node-sdk';

type HttpInstance = NonNullable<ConstructorParameters<typeof Client>[0]['httpInstance']>;

const platformFailure = 'Feishu platform request failed';

function safeCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

async function redactFailure<R>(request: Promise<R>): Promise<R> {
  let result: R;
  try {
    result = await request;
  } catch (error) {
    // Axios errors carry the original request body and authorization headers.
    // Keep only the numeric status and business code used for fallback decisions.
    const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
    throw Object.assign(new Error(platformFailure), {
      response: {
        status: safeCode(response?.status),
        data: { code: safeCode(response?.data?.code), msg: platformFailure },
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
