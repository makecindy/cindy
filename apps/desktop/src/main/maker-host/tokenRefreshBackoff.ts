const LOCAL_BACKOFF_INITIAL_MS = 5_000;
const LOCAL_BACKOFF_MAX_MS = 5 * 60_000;
const REQUEST_LOCAL_WAIT_MAX_MS = 30_000;
const SERVER_WAIT_MAX_MS = 60 * 60_000;
const REQUEST_SERVER_WAIT_MAX_MS = 60_000;
const REJECTED_WAIT_MS = 10 * 60_000;
const JITTER_MIN_RATIO = 0.8;
const COUNTED_MESSAGES_MAX = 500;

export type TokenRefreshTrigger = 'background' | 'request' | 'recovery' | 'user';

export interface TokenRefreshAttempt {
  userRequests: number;
  rejected?: boolean;
}

interface DeferredRefresh {
  refreshToken: string;
  failedAt: number;
  localUntil: number;
  serverUntil: number;
  failures: number;
  attempt?: TokenRefreshAttempt;
}

let userRequests = 0;

export function noteUserTokenRequest(): void {
  userRequests += 1;
}

const countedMessages = new Set<string>();

export function markUserMessageCounted(messageKey: string): boolean {
  if (countedMessages.has(messageKey)) return false;
  countedMessages.add(messageKey);
  if (countedMessages.size > COUNTED_MESSAGES_MAX) countedMessages.delete(countedMessages.values().next().value!);
  return true;
}

export function noteUserMessageTokenRequest(messageKey: string): void {
  if (markUserMessageCounted(messageKey)) noteUserTokenRequest();
}

export function userTokenRequests(): number {
  return userRequests;
}

export function createTokenRefreshBackoff(clock: () => number = () => Date.now()) {
  let deferred: DeferredRefresh | null = null;
  let revision = 0;

  return {
    revision: (): number => revision,

    blocks(refreshToken: string, trigger: TokenRefreshTrigger, seenRevision = revision): boolean {
      if (deferred?.refreshToken !== refreshToken) return false;
      if (deferred.attempt && deferred.attempt.userRequests !== userRequests) return false;
      if (seenRevision !== revision) return true;
      if (trigger === 'user') return false;
      const now = clock();
      if (now < deferred.failedAt) return false;
      if (deferred.attempt?.rejected) return now < deferred.failedAt + REJECTED_WAIT_MS;
      if (trigger === 'background') return now < Math.max(deferred.localUntil, deferred.serverUntil);
      const serverUntil = Math.min(deferred.serverUntil, deferred.failedAt + REQUEST_SERVER_WAIT_MAX_MS);
      if (trigger === 'recovery') return now < serverUntil;
      const localUntil = Math.min(deferred.localUntil, deferred.failedAt + REQUEST_LOCAL_WAIT_MAX_MS);
      return now < Math.max(localUntil, serverUntil);
    },

    recordFailure(refreshToken: string, serverWaitMs: number | null, attempt?: TokenRefreshAttempt): void {
      const failedAt = clock();
      const previous = deferred?.refreshToken === refreshToken && failedAt >= deferred.failedAt ? deferred : null;
      const failures = (previous?.failures ?? 0) + 1;
      const ceiling = Math.min(LOCAL_BACKOFF_INITIAL_MS * 2 ** (failures - 1), LOCAL_BACKOFF_MAX_MS);
      const jitter = JITTER_MIN_RATIO + Math.random() * (1 - JITTER_MIN_RATIO);
      deferred = {
        refreshToken,
        failedAt,
        localUntil: failedAt + Math.round(ceiling * jitter),
        serverUntil: Math.max(
          previous?.serverUntil ?? 0,
          failedAt + Math.min(serverWaitMs ?? 0, SERVER_WAIT_MAX_MS),
        ),
        failures,
        attempt,
      };
      revision += 1;
    },

    clear(): void {
      deferred = null;
    },
  };
}
