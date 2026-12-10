export function isCodexOAuthReconnectRequired(reason: string | undefined): boolean {
  if (!reason) return false;
  return /app_session_terminated|token_invalidated|token_revoked|refresh_token_reused|Your session has ended|authentication token has been invalidated|authentication token has been revoked|refresh token was already used|refresh_token.*already used|access token could not be refreshed|refresh token (?:was|has been) revoked|bridge auth unavailable for chatgpt\//i.test(
    reason,
  );
}

export type CodexCredentialScope = 'system-shared' | 'instance-isolated' | 'unknown';

export function codexRecoveryDescriptionKey(scope: CodexCredentialScope): string {
  if (scope === 'system-shared') return 'chatgptAuthRecovery.systemSharedInvalidated';
  if (scope === 'instance-isolated') return 'chatgptAuthRecovery.instanceIsolatedInvalidated';
  return 'chatgptAuthRecovery.unknownInvalidated';
}

export function codexRecoveryActionKey(
  scope: CodexCredentialScope,
  check: 'idle' | 'checking' | 'failed',
): string {
  if (check === 'checking') return 'chatgptAuthRecovery.checking';
  if (check === 'failed') return 'chatgptAuthRecovery.recheck';
  return scope === 'system-shared' ? 'chatgptAuthRecovery.openApp' : 'chatgptAuthRecovery.relogin';
}
