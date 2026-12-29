import { discardManagedRequestDeltaBases } from '@cindy/anthropic-compat-proxy';
import type { ApiFetchOptions } from '../serverApiClient.js';

const REQUEST_TIMEOUT_MS = 10_000;

export const REQUEST_DELTA_PATH = '/api/model-access/request-delta';
export function requestDeltaApiOptions(baseUrl: string, signal: AbortSignal): ApiFetchOptions {
  return {
    baseUrl, signal, timeoutMs: REQUEST_TIMEOUT_MS, cache: 'no-store', redirect: 'error',
    skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
    honorRetryAfterOnServerError: true, expectedErrors: [{ status: 403 }, { status: 404 }],
  };
}

const REFRESH_MS = 2 * 60 * 60_000;
const EXPIRES_MS = 6 * 60 * 60_000;
const RETRIES_MS = [15_000, 60_000, 180_000];

interface Scope {
  key: string;
  isCurrent(): boolean;
  request(signal: AbortSignal): Promise<unknown>;
}

export function createRequestDeltaStatus(options: { maxTimerMs?: number } = {}) {
  let scope: Scope | undefined;
  let flight: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiresAt = 0;
  let nextAt = Infinity;
  let retries = 0;

  const jitter = (ms: number) => Math.round(ms * (0.9 + Math.random() * 0.2));

  function disable(): void {
    if (!expiresAt) return;
    expiresAt = 0;
    discardManagedRequestDeltaBases();
  }

  function reset(): void {
    scope = undefined;
    flight?.abort();
    flight = undefined;
    clearTimeout(timer);
    timer = undefined;
    nextAt = Infinity;
    retries = 0;
    disable();
  }

  function schedule(): void {
    clearTimeout(timer);
    const deadline = Math.min(flight ? Infinity : nextAt, expiresAt || Infinity);
    if (!scope || !Number.isFinite(deadline)) return;
    const delay = Math.min(Math.max(0, deadline - Date.now()), options.maxTimerMs ?? 2_147_483_647);
    timer = setTimeout(refreshIfDue, delay);
    timer.unref?.();
  }

  function checkScope(): boolean {
    if (!scope) return false;
    if (!scope.isCurrent()) {
      reset();
      return false;
    }
    if (expiresAt && expiresAt <= Date.now()) disable();
    return true;
  }

  async function refresh(active: Scope, control: AbortController): Promise<void> {
    const startedAt = Date.now();
    let result: unknown;
    let failure: { statusCode?: number; retryAt?: number } | undefined;
    try {
      result = await active.request(control.signal);
    } catch (error) {
      failure = typeof error === 'object' && error !== null ? error : {};
    }
    if (scope !== active || !checkScope() || control.signal.aborted) return;
    flight = undefined;
    const enabled = typeof result === 'object' && result !== null && 'enabled' in result ? result.enabled : undefined;
    const status = failure?.statusCode;
    const now = Date.now();
    const lateEnable = enabled === true && now - startedAt >= REQUEST_TIMEOUT_MS;
    const transient = lateEnable || (failure && (!status || status === 429 || status >= 500));
    if (enabled === true && !lateEnable) {
      expiresAt = now + EXPIRES_MS;
    } else if (enabled === false || status === 403 || status === 404) {
      disable();
    }
    const retryAt = typeof failure?.retryAt === 'number' && Number.isFinite(failure.retryAt) ? failure.retryAt : 0;
    if (transient && retries < RETRIES_MS.length) {
      nextAt = Math.max(now + jitter(RETRIES_MS[retries++]!), retryAt);
    } else {
      retries = 0;
      nextAt = Math.max(now + jitter(REFRESH_MS), retryAt);
    }
    schedule();
  }

  function refreshIfDue(): void {
    if (!checkScope()) return;
    if (!flight && nextAt <= Date.now()) {
      const active = scope!;
      const control = new AbortController();
      flight = control;
      nextAt = Infinity;
      queueMicrotask(() => {
        if (scope === active && checkScope()) void refresh(active, control);
      });
    }
    schedule();
  }

  return {
    setScope(active: Scope) {
      if (scope?.key === active.key && checkScope()) return;
      reset();
      scope = active;
      nextAt = Date.now();
      refreshIfDue();
    },
    isEnabled: () => checkScope() && expiresAt > 0,
    refreshIfDue,
    reset,
  };
}

interface CredentialScope {
  key: string;
  baseUrl: string;
  platformEndpoint?: string;
}

export function bindRequestDeltaCredentialScope(
  status: ReturnType<typeof createRequestDeltaStatus>,
  currentScope: () => CredentialScope | undefined,
  request: (baseUrl: string, signal: AbortSignal) => Promise<unknown>,
) {
  let previous: CredentialScope | undefined;
  function reset(): void {
    previous = undefined;
    status.reset();
  }
  return {
    reset,
    refresh(): void {
      const scope = currentScope();
      if (!scope) {
        reset();
        return;
      }
      const lastEndpoint = previous?.key === scope.key ? previous.platformEndpoint : undefined;
      if (lastEndpoint && scope.platformEndpoint && lastEndpoint !== scope.platformEndpoint) status.reset();
      previous = { ...scope, platformEndpoint: scope.platformEndpoint ?? lastEndpoint };
      status.setScope({
        key: scope.key,
        isCurrent: () => {
          const current = currentScope();
          return current?.key === scope.key &&
            (!current.platformEndpoint || !previous?.platformEndpoint || current.platformEndpoint === previous.platformEndpoint);
        },
        request: signal => request(scope.baseUrl, signal),
      });
    },
  };
}
