const LOCAL_BACKOFF_INITIAL_MS = 5_000;
const LOCAL_BACKOFF_MAX_MS = 5 * 60_000;
const SERVER_WAIT_MAX_MS = 60 * 60_000;
const JITTER_MIN_RATIO = 0.8;

export type TokenRefreshTrigger = 'background' | 'recovery' | 'user';

interface DeferredRefresh {
  refreshToken: string;
  failedAt: number;
  localUntil: number;
  serverUntil: number;
  failures: number;
}

export function createTokenRefreshBackoff() {
  let deferred: DeferredRefresh | null = null;
  let revision = 0;

  return {
    revision: (): number => revision,

    blocks(refreshToken: string, trigger: TokenRefreshTrigger, seenRevision = revision): boolean {
      if (deferred?.refreshToken !== refreshToken) return false;
      if (seenRevision !== revision) return true;
      if (trigger === 'user') return false;
      const now = Date.now();
      if (now < deferred.failedAt) return false;
      return now < (trigger === 'recovery'
        ? deferred.serverUntil
        : Math.max(deferred.localUntil, deferred.serverUntil));
    },

    recordFailure(refreshToken: string, serverWaitMs: number | null): void {
      const previous = deferred?.refreshToken === refreshToken ? deferred : null;
      const failedAt = Date.now();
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
      };
      revision += 1;
    },

    clear(): void {
      deferred = null;
    },
  };
}
