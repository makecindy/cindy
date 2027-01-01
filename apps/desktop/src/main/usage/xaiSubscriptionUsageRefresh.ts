import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage.js';
import type { createGrokOAuthService } from '../maker-host/grok-oauth-login.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  MANUAL_QUOTA_REFRESH_COOLDOWN_MS,
  epochSecondsToMs,
  nextExponentialBackoffMs,
  shouldAllowManualQuotaRefresh,
  shouldRefreshAdaptiveQuota,
  type AdaptiveQuotaRefreshTiming,
} from './adaptiveQuotaRefresh.js';

export interface XaiSubscriptionCredentialInfo {
  accessToken: string;
  loginGeneration: number;
  renewalPending: boolean;
}

export type XaiUsageLogin = Pick<
  ReturnType<typeof createGrokOAuthService>,
  'getGrokAccessToken' | 'getGrokOAuthCredentialGeneration' | 'isGrokRenewalPending'
>;

export async function readXaiUsageCredentials(
  login: XaiUsageLogin,
  providerId: string,
  options: { trigger: 'user' | 'background' },
): Promise<XaiSubscriptionCredentialInfo | null> {
  const accessToken = await login.getGrokAccessToken(providerId, options);
  if (!accessToken) return null;
  return {
    accessToken,
    loginGeneration: login.getGrokOAuthCredentialGeneration(providerId),
    renewalPending: login.isGrokRenewalPending(providerId, accessToken),
  };
}

interface XaiSubscriptionUsageRefreshDeps {
  readCredentials(options: { trigger: 'user' | 'background' }): Promise<XaiSubscriptionCredentialInfo | null>;
  hasCredentials?(): boolean;
  loginGeneration(): number | null;
  fetchSnapshot(
    args: XaiSubscriptionCredentialInfo,
  ): Promise<XaiSubscriptionUsageSnapshot | 'empty' | null>;
  captureBillingRecovery?(): (() => void) | undefined;
  recordSnapshot(snapshot: XaiSubscriptionUsageSnapshot): Promise<void>;
  clearSnapshot(): Promise<void>;
  readCachedSnapshot(): Promise<XaiSubscriptionUsageSnapshot | null>;
  now(): number;
  isUnauthorizedError(err: unknown): boolean;
  isRateLimitedError(err: unknown): boolean;
  onRefreshError(err: unknown): void;
}

interface XaiSubscriptionUsageRefreshOptions {
  throttleMs?: number;
  idleThrottleMs?: number;
  resetMinIntervalMs?: number;
  rateLimitBackoffInitialMs?: number;
  rateLimitBackoffMaxMs?: number;
}

function xaiResetTimesMs(snapshot: XaiSubscriptionUsageSnapshot | null | undefined): number[] {
  const resetAt = epochSecondsToMs(snapshot?.resetsAt);
  return resetAt !== null ? [resetAt] : [];
}

function resolveTiming(options: XaiSubscriptionUsageRefreshOptions): AdaptiveQuotaRefreshTiming {
  const tier = ADAPTIVE_QUOTA_TIERS.xaiSubscription;
  if (options.throttleMs !== undefined) {
    return {
      activeThrottleMs: options.throttleMs,
      idleThrottleMs: options.idleThrottleMs ?? options.throttleMs,
      resetMinIntervalMs: options.resetMinIntervalMs ?? options.throttleMs,
      failureBackoffInitialMs: options.rateLimitBackoffInitialMs ?? tier.failureBackoffInitialMs,
      failureBackoffMaxMs: options.rateLimitBackoffMaxMs ?? tier.failureBackoffMaxMs,
    };
  }
  return {
    activeThrottleMs: tier.activeThrottleMs,
    idleThrottleMs: options.idleThrottleMs ?? tier.idleThrottleMs,
    resetMinIntervalMs: options.resetMinIntervalMs ?? tier.resetMinIntervalMs,
    failureBackoffInitialMs: options.rateLimitBackoffInitialMs ?? tier.failureBackoffInitialMs,
    failureBackoffMaxMs: options.rateLimitBackoffMaxMs ?? tier.failureBackoffMaxMs,
  };
}

export interface XaiSubscriptionUsageReader {
  read(options?: { cacheOnly?: boolean }): Promise<XaiSubscriptionUsageSnapshot | null>;
  triggerRefresh(options?: { activity?: boolean; manual?: boolean }): void;
  syncForCredentialChange(): Promise<void>;
}

export function createXaiSubscriptionUsageReader(
  deps: XaiSubscriptionUsageRefreshDeps,
  options: XaiSubscriptionUsageRefreshOptions = {},
): XaiSubscriptionUsageReader {
  const timing = resolveTiming(options);
  const manualCooldownMs = Math.min(MANUAL_QUOTA_REFRESH_COOLDOWN_MS, timing.activeThrottleMs);

  let inFlight: Promise<void> | null = null;
  let inFlightToken: string | null = null;
  let inFlightGeneration = 0;
  let queuedReplay = false;
  let lastRefreshAt = 0;
  let lastAttemptAt = 0;
  let activitySeq = 0;
  let refreshedActivitySeq = 0;
  let lastKnownResetsAtMs: number[] = [];
  let backoffMs = 0;
  let backoffUntil = 0;
  let hadCredentials = false;
  let noCredentialsUntil = 0;
  let refreshGeneration = 0;
  let snapshotLogin: number | null = null;
  let keptLogin: number | null = null;

  async function readCredentialsSafe(userInitiated = false): Promise<XaiSubscriptionCredentialInfo | null> {
    try {
      return await deps.readCredentials({ trigger: userInitiated ? 'user' : 'background' });
    } catch (err) {
      deps.onRefreshError(err);
      return null;
    }
  }

  async function clearCachedSnapshot(opts: { resetThrottle: boolean }): Promise<void> {
    refreshGeneration += 1;
    queuedReplay = false;
    snapshotLogin = null;
    keptLogin = null;
    if (opts.resetThrottle) {
      lastRefreshAt = 0;
      lastAttemptAt = 0;
      activitySeq = 0;
      refreshedActivitySeq = 0;
      lastKnownResetsAtMs = [];
      backoffMs = 0;
      backoffUntil = 0;
    }
    try {
      await deps.clearSnapshot();
    } catch (err) {
      deps.onRefreshError(err);
    }
  }

  function isLoginReplaced(since: number): boolean {
    try {
      const login = deps.loginGeneration();
      return login !== null && login !== since;
    } catch (err) {
      deps.onRefreshError(err);
      return false;
    }
  }

  async function dropIfLoginReplaced(): Promise<void> {
    if (keptLogin !== null && isLoginReplaced(keptLogin)) await clearCachedSnapshot({ resetThrottle: true });
  }

  function markSuccessSettled(): void {
    const now = deps.now();
    lastRefreshAt = now;
    lastAttemptAt = now;
    backoffMs = 0;
    backoffUntil = 0;
  }

  function enterFailureBackoff(): void {
    const now = deps.now();
    lastAttemptAt = now;
    backoffMs = nextExponentialBackoffMs(backoffMs, timing);
    backoffUntil = now + backoffMs;
    if (backoffMs === 0) lastRefreshAt = now;
  }

  async function runRefresh(
    credentials: XaiSubscriptionCredentialInfo,
    generation: number,
    attemptSeq: number,
  ): Promise<void> {
    snapshotLogin ??= credentials.loginGeneration;
    try {
      let recoverBilling: (() => void) | undefined;
      try {
        recoverBilling = deps.captureBillingRecovery?.();
      } catch (err) {
        deps.onRefreshError(err);
      }
      const previous = recoverBilling ? await deps.readCachedSnapshot().catch(() => null) : null;
      const result = await deps.fetchSnapshot(credentials);
      if (generation !== refreshGeneration) return;
      const stillCurrent = await readCredentialsSafe();
      if (generation !== refreshGeneration || !stillCurrent || stillCurrent.accessToken !== credentials.accessToken) return;
      if (result === 'empty') {
        await deps.clearSnapshot();
        markSuccessSettled();
        refreshedActivitySeq = Math.max(refreshedActivitySeq, attemptSeq);
        lastKnownResetsAtMs = [];
        return;
      }
      if (!result) {
        enterFailureBackoff();
        return;
      }
      if (recoverBilling && result.accountFingerprint && previous?.accountFingerprint === result.accountFingerprint &&
          previous.updatedAt != null && result.updatedAt != null && previous.updatedAt < result.updatedAt) {
        const toppedUp = previous.prepaidBalance != null && previous.prepaidBalance <= 0 && (result.prepaidBalance ?? 0) > 0;
        const subscribed = previous.planLabel?.trim().toLowerCase() === 'free' &&
          /^supergrok(?: heavy)?$/i.test(result.planLabel?.trim() ?? '');
        if (toppedUp || subscribed) {
          try { recoverBilling(); } catch (err) { deps.onRefreshError(err); }
        }
      }
      snapshotLogin = credentials.loginGeneration;
      keptLogin = null;
      await deps.recordSnapshot(result);
      markSuccessSettled();
      refreshedActivitySeq = Math.max(refreshedActivitySeq, attemptSeq);
      lastKnownResetsAtMs = xaiResetTimesMs(result);
    } catch (err) {
      if (generation !== refreshGeneration) return;
      if (deps.isUnauthorizedError(err)) {
        if (isLoginReplaced(credentials.loginGeneration)) {
          await clearCachedSnapshot({ resetThrottle: true });
          return;
        }
        const keepSnapshot = credentials.renewalPending && snapshotLogin === credentials.loginGeneration;
        if (keepSnapshot) keptLogin = credentials.loginGeneration;
        else await clearCachedSnapshot({ resetThrottle: false });
        const now = deps.now();
        lastRefreshAt = now;
        lastAttemptAt = now;
        backoffMs = 0;
        backoffUntil = 0;
        refreshedActivitySeq = Math.max(refreshedActivitySeq, attemptSeq);
        if (!keepSnapshot) lastKnownResetsAtMs = [];
        return;
      }
      if (deps.isRateLimitedError(err)) {
        enterFailureBackoff();
        deps.onRefreshError(err);
        return;
      }
      enterFailureBackoff();
      deps.onRefreshError(err);
    }
  }

  function startRefresh(
    credentials: XaiSubscriptionCredentialInfo,
    opts?: { bypassThrottle?: boolean; manual?: boolean; resetsAtMs?: number[] },
  ): void {
    const now = deps.now();
    if (inFlight) {
      if (inFlightToken === credentials.accessToken && inFlightGeneration === refreshGeneration) {
        return;
      }
      queuedReplay = true;
      return;
    }
    const resetsAtMs = opts?.resetsAtMs && opts.resetsAtMs.length > 0 ? opts.resetsAtMs : lastKnownResetsAtMs;
    const allowed = opts?.bypassThrottle
      ? true
      : opts?.manual
        ? shouldAllowManualQuotaRefresh({ now, lastAttemptAt, cooldownMs: manualCooldownMs })
        : shouldRefreshAdaptiveQuota({
            now,
            lastRefreshAt,
            hasActivitySinceRefresh: activitySeq > refreshedActivitySeq,
            resetsAtMs,
            backoffUntil,
            timing,
          });
    if (!allowed) {
      return;
    }
    lastAttemptAt = now;
    const attemptSeq = activitySeq;
    const generation = refreshGeneration;
    const startedToken = credentials.accessToken;
    inFlightToken = startedToken;
    inFlightGeneration = generation;
    const pending = runRefresh(credentials, generation, attemptSeq).finally(() => {
      if (inFlight === pending) {
        inFlight = null;
        inFlightToken = null;
        inFlightGeneration = 0;
      }
      const shouldReplay = queuedReplay;
      queuedReplay = false;
      if (!shouldReplay) return;
      void (async () => {
        const latest = await readCredentialsSafe();
        if (!latest) return;
        if (latest.accessToken === startedToken && refreshGeneration === generation) return;
        startRefresh(latest, { bypassThrottle: true });
      })();
    });
    inFlight = pending;
  }

  function hasCredentialsSafe(): boolean {
    if (!deps.hasCredentials) return true;
    try {
      return deps.hasCredentials();
    } catch (err) {
      deps.onRefreshError(err);
      return false;
    }
  }

  return {
    async read(options): Promise<XaiSubscriptionUsageSnapshot | null> {
      if (options?.cacheOnly) {
        if (deps.hasCredentials) {
          if (!hasCredentialsSafe()) return null;
          await dropIfLoginReplaced();
          const cached = await deps.readCachedSnapshot();
          return hasCredentialsSafe() ? cached : null;
        }
        const credentials = await readCredentialsSafe();
        if (!credentials) return null;
        await dropIfLoginReplaced();
        return deps.readCachedSnapshot();
      }
      const credentials = await readCredentialsSafe();
      if (!credentials) {
        noCredentialsUntil = deps.now() + timing.activeThrottleMs;
        if (hadCredentials) {
          hadCredentials = false;
          await clearCachedSnapshot({ resetThrottle: true });
        }
        return null;
      }
      noCredentialsUntil = 0;
      hadCredentials = true;
      await dropIfLoginReplaced();
      const cached = await deps.readCachedSnapshot();
      startRefresh(credentials, { resetsAtMs: xaiResetTimesMs(cached) });
      return cached;
    },

    triggerRefresh(opts): void {
      const manual = opts?.manual === true;
      if (!manual && opts?.activity !== false) {
        activitySeq += 1;
      }
      const replacedLoginDropped = dropIfLoginReplaced();
      const now = deps.now();
      if (inFlight) return;
      if (!manual && now < noCredentialsUntil) return;
      const allowed = manual
        ? shouldAllowManualQuotaRefresh({ now, lastAttemptAt, cooldownMs: manualCooldownMs })
        : shouldRefreshAdaptiveQuota({
            now,
            lastRefreshAt,
            hasActivitySinceRefresh: activitySeq > refreshedActivitySeq,
            resetsAtMs: lastKnownResetsAtMs,
            backoffUntil,
            timing,
          });
      if (!allowed) return;
      void (async () => {
        await replacedLoginDropped;
        const credentials = await readCredentialsSafe(manual);
        if (!credentials) {
          noCredentialsUntil = deps.now() + timing.activeThrottleMs;
          return;
        }
        noCredentialsUntil = 0;
        hadCredentials = true;
        await dropIfLoginReplaced();
        startRefresh(credentials, manual ? { manual: true } : undefined);
      })();
    },

    async syncForCredentialChange(): Promise<void> {
      hadCredentials = false;
      await clearCachedSnapshot({ resetThrottle: true });
      const credentials = await readCredentialsSafe();
      if (!credentials) {
        noCredentialsUntil = deps.now() + timing.activeThrottleMs;
        return;
      }
      noCredentialsUntil = 0;
      hadCredentials = true;
      startRefresh(credentials, { bypassThrottle: true });
    },
  };
}
