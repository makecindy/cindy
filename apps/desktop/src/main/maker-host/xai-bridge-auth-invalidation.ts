import type { ResponseObserver, ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

import { bearerAccessTokenFromHeaders } from './chatgpt-bridge-auth-invalidation.js';
import { decodeUpstreamErrorBody } from './provider-upstream-error-observer.js';

const MAX_ERROR_BODY_BYTES = 8 * 1024;

export type XaiBridgeAuthInvalidationReason = 'access_token_rejected';

export interface XaiBridgeAuthFailure {
  status: number;
  body: string;
  failedAccessToken: string;
}

export type XaiBridgeAuthRecoveryOutcome =
  | 'refreshed'
  | 'logged_out'
  | 'superseded'
  | 'unchanged';

export type XaiBridgeAuthInvalidationResult = XaiBridgeAuthRecoveryOutcome | 'ignored';

export interface XaiBridgeAuthInvalidatorDependencies {
  getCurrentAccessToken: () => Promise<string | null>;
  recover: (
    reason: XaiBridgeAuthInvalidationReason,
    failedAccessToken: string,
  ) => Promise<XaiBridgeAuthRecoveryOutcome>;
}

export function detectXaiBridgeAuthInvalidationReason(
  status: number,
  body: string,
): XaiBridgeAuthInvalidationReason | null {
  if (status !== 401 && status !== 403) return null;
  if (/unauthenticated:\s*bad-credentials/i.test(body)) return 'access_token_rejected';
  if (/OAuth2 access token could not be validated/i.test(body)) return 'access_token_rejected';
  return null;
}

export function createXaiBridgeAuthInvalidator(
  dependencies: XaiBridgeAuthInvalidatorDependencies,
): (failure: XaiBridgeAuthFailure) => Promise<XaiBridgeAuthInvalidationResult> {
  const inFlightByToken = new Map<string, Promise<XaiBridgeAuthInvalidationResult>>();

  return async (failure) => {
    const reason = detectXaiBridgeAuthInvalidationReason(failure.status, failure.body);
    if (!reason) return 'ignored';

    const existing = inFlightByToken.get(failure.failedAccessToken);
    if (existing) return await existing;

    const run = (async (): Promise<XaiBridgeAuthInvalidationResult> => {
      const currentAccessToken = await dependencies.getCurrentAccessToken();
      if (currentAccessToken !== failure.failedAccessToken) return 'superseded';
      return await dependencies.recover(reason, failure.failedAccessToken);
    })();
    inFlightByToken.set(failure.failedAccessToken, run);
    try {
      return await run;
    } finally {
      if (inFlightByToken.get(failure.failedAccessToken) === run) {
        inFlightByToken.delete(failure.failedAccessToken);
      }
    }
  };
}

function isXaiUpstream(upstreamBase: string): boolean {
  try {
    return new URL(upstreamBase).hostname === 'api.x.ai';
  } catch {
    return false;
  }
}

export function createXaiAuthInvalidationObserver(
  handleFailure: (failure: XaiBridgeAuthFailure) => Promise<unknown>,
): ResponseObserver {
  return (ctx: ResponseObserverCtx) => {
    if (ctx.status !== 401 && ctx.status !== 403) return null;
    if (!isXaiUpstream(ctx.upstreamBase)) return null;
    const failedAccessToken = bearerAccessTokenFromHeaders(
      ctx.outboundHeaders ?? ctx.requestHeaders,
    );
    if (!failedAccessToken) return null;

    const chunks: Buffer[] = [];
    let size = 0;
    return {
      onData: (chunk: Buffer) => {
        const remaining = MAX_ERROR_BODY_BYTES - size;
        if (remaining <= 0) return;
        const slice =
          chunk.length > remaining ? Buffer.from(chunk.subarray(0, remaining)) : chunk;
        chunks.push(slice);
        size += slice.length;
      },
      onEnd: () => {
        const encoding = ctx.responseHeaders['content-encoding'];
        const body = decodeUpstreamErrorBody(
          Buffer.concat(chunks, size),
          typeof encoding === 'string' ? encoding : undefined,
        );
        void handleFailure({ status: ctx.status, body, failedAccessToken }).catch(() => {});
      },
      onError: () => {},
    };
  };
}
