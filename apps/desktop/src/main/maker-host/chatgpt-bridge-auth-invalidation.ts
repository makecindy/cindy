export type ChatgptBridgeAuthInvalidationReason =
  'app_session_terminated' | 'token_invalidated' | 'token_revoked' | 'refresh_token_reused';

export interface ChatgptBridgeAuthFailure {
  status: number;
  body: string;
  failedAccessToken: string;
}

export interface ChatgptBridgeAuthInvalidatorDependencies {
  getCurrentAccessToken: () => Promise<string | null>;
  invalidate: (reason: ChatgptBridgeAuthInvalidationReason) => Promise<void>;
}

export function detectChatgptBridgeAuthInvalidationReason(
  status: number,
  body: string,
): ChatgptBridgeAuthInvalidationReason | null {
  if (status !== 401 && status !== 403) return null;
  if (/app_session_terminated|Your session has ended/i.test(body)) {
    return 'app_session_terminated';
  }
  if (/token_invalidated|authentication token has been invalidated/i.test(body)) {
    return 'token_invalidated';
  }
  if (/token_revoked|authentication token has been revoked/i.test(body)) {
    return 'token_revoked';
  }
  if (/refresh token was already used|refresh_token.*already used/i.test(body)) {
    return 'refresh_token_reused';
  }
  return null;
}

export function bearerAccessTokenFromHeaders(
  headers: Readonly<Record<string, string>>,
): string | null {
  const authorization = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'authorization',
  )?.[1];
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function createChatgptBridgeAuthInvalidator(
  dependencies: ChatgptBridgeAuthInvalidatorDependencies,
): (failure: ChatgptBridgeAuthFailure) => Promise<boolean> {
  const inFlightByToken = new Map<string, Promise<boolean>>();

  return async (failure) => {
    const reason = detectChatgptBridgeAuthInvalidationReason(failure.status, failure.body);
    if (!reason) return false;

    const existing = inFlightByToken.get(failure.failedAccessToken);
    if (existing) return await existing;

    const run = (async () => {
      const currentAccessToken = await dependencies.getCurrentAccessToken();
      if (currentAccessToken !== failure.failedAccessToken) return false;
      await dependencies.invalidate(reason);
      return true;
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
