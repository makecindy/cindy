import { createServerApiClient, RequestNotSentError, type ApiFetchOptions } from '../../desktop/src/main/serverApiClient.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import type { DeviceView } from '@cindy/device-link';
import { hostOutbound } from './outbound.mjs';

export async function limitHostApiResponse(response: Response, maxBytes: number): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('UPSTREAM_RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
    return new Response(Buffer.concat(chunks, bytes), response);
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type GithubRotationReceipt =
  | { ok: true; value: unknown }
  | { ok: false; error: unknown; transportError?: unknown };

export function createHostServerApi(options: {
  token(): string | null;
  refresh(options?: { serverRejectedToken?: boolean }): Promise<boolean>;
  invalidate(reason: string): Promise<void>;
  locale(): string;
}) {
  const log = createLogger('serverApiClient');
  return async function request<T>(path: string, init: ApiFetchOptions & {
    maxResponseBytes?: number;
    settleGithubRotation?: (receipt: GithubRotationReceipt) => void;
    authAdmission?: () => boolean;
  }): Promise<T> {
    const settle = init.settleGithubRotation;
    if (settle && (path !== '/api/v1/github/user-token/refresh' || init.method !== 'POST'
        || !init.beforeDispatch || !init.skipAutoRefresh || !init.skipSessionInvalidation)) {
      throw new Error('INVALID_GITHUB_ROTATION_REQUEST');
    }
    let dispatched = false;
    let transportError: unknown;
    let responseReceived = false;
    const owner = activeOwnerScopeKey();
    const check = () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('ACCOUNT_CHANGED');
    };
    check();
    const client = createServerApiClient({ log, locale: options.locale,
      fetch: async (url, request) => {
        check();
        transportError = undefined;
        responseReceived = false;
        const admit = (request as RequestInit & { beforeDispatch?: () => void }).beforeDispatch;
        const beforeDispatch = admit ? () => {
          try { request?.signal?.throwIfAborted(); admit(); check(); dispatched = true; }
          catch (error) { throw new RequestNotSentError(error); }
        } : check;
        let response: Response;
        try {
          response = await hostOutbound.outboundFetch(url, { ...request, redirect: 'error' }, beforeDispatch);
        } catch (error) {
          if (dispatched && !(error instanceof RequestNotSentError)) transportError = error;
          throw error;
        }
        responseReceived = true;
        if (!settle || !dispatched) check();
        return init.maxResponseBytes === undefined ? response : limitHostApiResponse(response, init.maxResponseBytes);
      },
      auth: {
        getAccessToken: () => { check(); return options.token(); },
        refresh: async (refreshOptions) => {
          check();
          if (init.authAdmission?.() === false) return false;
          const refreshed = await options.refresh(refreshOptions);
          check();
          return refreshed;
        },
        invalidateSession: async reason => { check(); if (init.authAdmission?.() === false) return; await options.invalidate(reason); },
      },
    });
    const settleReceipt = (receipt: GithubRotationReceipt) => {
      if (!settle || !dispatched) return;
      try { settle(receipt); }
      finally { check(); }
    };
    let result: T;
    try { result = await client<T>(path, init); }
    catch (error) {
      settleReceipt({ ok: false, error, ...(responseReceived ? {} : { transportError }) });
      throw error;
    }
    settleReceipt({ ok: true, value: result });
    check();
    return result;
  };
}

export interface DeviceDirectoryReadGuard {
  signal: AbortSignal;
  assertCurrent(): void;
}

export interface AccountDeviceDirectory {
  devices?: DeviceView[];
  partial?: boolean;
  encryptedOnly?: boolean;
  accountDirectory?: boolean;
}

export async function requestAccountDeviceDirectory(
  request: ReturnType<typeof createHostServerApi>, baseUrl: string, guard?: DeviceDirectoryReadGuard,
): Promise<AccountDeviceDirectory> {
  const result = await request<AccountDeviceDirectory>('/api/device-link/devices', {
    baseUrl, timeoutMs: 10_000, cache: 'no-store', redactErrorDetails: true,
    ...(guard && {
      signal: guard.signal,
      beforeDispatch: () => guard.assertCurrent(),
      skipAutoRefresh: true,
      skipSessionInvalidation: true,
    }),
  });
  guard?.assertCurrent();
  return result;
}
