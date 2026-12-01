import { ServerApiError, type ApiFetchOptions, type createServerApiClient } from '../serverApiClient.js';

type ServerFetch = ReturnType<typeof createServerApiClient>;
interface ReadScope { /** Realm and membership identity, supplied by the launcher. */ owner: string; generation: number }

/** Includes a 429 whose response body was interrupted after its headers arrived. */
export function isCreditUsageRateLimited(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const row = error as { statusCode?: number; httpStatus?: number; retryAt?: number };
  return row.statusCode === 429 || row.httpStatus === 429
    || (typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) && row.retryAt > Date.now());
}

/** True when a credit-usage read was short-circuited locally by a shared Retry-After deadline before any HTTP hop. */
export function isCreditUsageTransportGated(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { transportGated?: unknown }).transportGated === true);
}

/**
 * The three credit-usage readers share only server-provided retry deadlines,
 * never amounts, authorization results or retries. Each physical hop, including
 * a 401 refresh, checks its actual endpoint. Other routes and writes pass through.
 */
export function createCreditUsageRateLimitFetch(fetch: ServerFetch, scope: () => ReadScope | null): ServerFetch {
  const deadlines = new Map<string, { retryAt: number; statusCode: 429 | 503 }>();
  return async function creditUsageFetch<T>(path: string, options: ApiFetchOptions): Promise<T> {
    if (path !== '/api/model-access/credit-usage' || (options.method ?? 'GET').toUpperCase() !== 'GET'
      || options.token !== undefined || options.authorization !== undefined) return fetch<T>(path, options);
    const initial = scope();
    if (!initial) throw new ServerApiError('PRECONDITION_FAILED', 409, 'Credit usage account changed');
    const captured = { ...initial };
    const assertCurrent = () => {
      const current = scope();
      if (current?.owner !== captured.owner || current.generation !== captured.generation) {
        throw new ServerApiError('PRECONDITION_FAILED', 409, 'Credit usage account changed');
      }
    };
    assertCurrent();
    const rememberDeadline = (retryAt: unknown, base: unknown, statusCode?: unknown) => {
      const current = scope();
      if (current?.owner !== captured.owner || current.generation !== captured.generation
        || typeof retryAt !== 'number' || !Number.isFinite(retryAt) || retryAt <= Date.now()
        || typeof base !== 'string') return;
      const status: 429 | 503 = statusCode === 503 ? 503 : 429;
      const key = JSON.stringify([captured.owner, base]);
      // Deadlines survive same-account generation repairs; generations only
      // fence late results. Memory is bounded across account/endpoint changes.
      for (const [id, entry] of deadlines) if (entry.retryAt <= Date.now()) deadlines.delete(id);
      if (!deadlines.has(key) && deadlines.size >= 32) deadlines.delete(deadlines.keys().next().value!);
      const existing = deadlines.get(key);
      if (!existing || retryAt > existing.retryAt || (retryAt === existing.retryAt && status === 429)) {
        deadlines.set(key, { retryAt, statusCode: status });
      }
    };
    const resolveBase = () => typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl;
    let lastBase: string | undefined;
    try {
      const value = await fetch<T>(path, { ...options, beforeHop(base) {
        assertCurrent();
        options.beforeHop?.(base);
        lastBase = base;
        const entry = deadlines.get(JSON.stringify([captured.owner, base]));
        if (entry !== undefined && entry.retryAt > Date.now()) {
          const gated = entry.statusCode === 503
            ? new ServerApiError('INTERNAL_ERROR', 503, 'Credit usage is temporarily unavailable', entry.retryAt, base)
            : new ServerApiError('RATE_LIMITED', 429, 'Credit usage is temporarily rate limited', entry.retryAt, base);
          throw Object.assign(gated, { transportGated: true as const });
        }
      }, onRetryAfter(retryAt, base, statusCode) {
        rememberDeadline(retryAt, base, statusCode);
        options.onRetryAfter?.(retryAt, base, statusCode);
      } });
      assertCurrent();
      if (lastBase !== resolveBase()) throw new ServerApiError('PRECONDITION_FAILED', 409, 'Credit usage endpoint changed');
      // A concurrent success must not erase a newer 429/503 deadline.
      return value;
    } catch (error) {
      assertCurrent();
      const row = error as { retryAt?: unknown; servedBaseUrl?: unknown; statusCode?: unknown; httpStatus?: unknown } | null;
      const statusCode = typeof row?.statusCode === 'number' ? row.statusCode : row?.httpStatus;
      rememberDeadline(row?.retryAt, typeof row?.servedBaseUrl === 'string' ? row.servedBaseUrl : lastBase, statusCode);
      throw error;
    }
  };
}
