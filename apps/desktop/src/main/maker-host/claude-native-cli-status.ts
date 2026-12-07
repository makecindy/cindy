import type { ClaudeCliLoginStatus } from '@cindy/maker-core/claude-cli-login-status';
export type { ClaudeCliLoginStatus } from '@cindy/maker-core/claude-cli-login-status';

let cachedStatus: ClaudeCliLoginStatus | null = null;
let cachedAt = 0;
let loginStatusRevision = 0;
const statusListeners = new Map<(status: ClaudeCliLoginStatus) => void, boolean>();
let onListenerError: (error: unknown) => void = () => {};

export function peekClaudeCliLoginStatus(): ClaudeCliLoginStatus | null {
  return cachedStatus;
}

export function peekClaudeCliLoginStatusRevision(): number {
  return loginStatusRevision;
}

export function isClaudeCliLoginStatusFresh(maxAgeMs: number): boolean {
  return cachedStatus !== null && Date.now() - cachedAt <= maxAgeMs;
}

export function onClaudeCliLoginStatusChange(
  listener: (status: ClaudeCliLoginStatus) => void,
  options: { includeDisplayNameChanges?: boolean } = {},
): () => void {
  statusListeners.set(listener, options.includeDisplayNameChanges !== false);
  return () => statusListeners.delete(listener);
}

export function setClaudeCliLoginStatusListenerErrorHandler(handler: (error: unknown) => void): void {
  onListenerError = handler;
}

export function isSameClaudeCliLoginStatus(a: ClaudeCliLoginStatus | null, b: ClaudeCliLoginStatus): boolean {
  return (
    a !== null &&
    a.loggedIn === b.loggedIn &&
    a.notSubscription === b.notSubscription &&
    a.email === b.email &&
    a.loginExpiresAt === b.loginExpiresAt &&
    a.subscriptionType === b.subscriptionType &&
    a.planTier === b.planTier &&
    a.authMethod === b.authMethod &&
    a.longLivedToken === b.longLivedToken &&
    a.longLivedTokenVersion === b.longLivedTokenVersion &&
    a.storedLogin === b.storedLogin
  );
}

export function publishClaudeCliLoginStatus(status: ClaudeCliLoginStatus): void {
  const loginChanged = !isSameClaudeCliLoginStatus(cachedStatus, status);
  const changed = loginChanged || cachedStatus?.planDisplayName !== status.planDisplayName;
  cachedStatus = status;
  cachedAt = Date.now();
  if (loginChanged) loginStatusRevision += 1;
  if (!changed) return;
  for (const [listener, includeDisplayNameChanges] of statusListeners) {
    if (!loginChanged && !includeDisplayNameChanges) continue;
    try {
      listener(status);
    } catch (err) {
      onListenerError(err);
    }
  }
}

export function resetClaudeCliLoginStatusForTest(): void {
  cachedStatus = null;
  cachedAt = 0;
  loginStatusRevision = 0;
  statusListeners.clear();
}
