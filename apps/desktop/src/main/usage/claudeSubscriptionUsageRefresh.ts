import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import type { SystemPresence } from '../sleepAware.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  MANUAL_QUOTA_REFRESH_COOLDOWN_MS,
  epochSecondsToMs,
  shouldAllowManualQuotaRefresh,
  shouldRefreshAdaptiveQuota,
  type AdaptiveQuotaRefreshTiming,
} from './adaptiveQuotaRefresh.js';
import {
  classifyClaudeUsageFailure,
  effectiveClaudeUsageBackoffUntil,
  isClaudeUsageAuthHeld,
  isClaudeUsageHeldByPresence,
  jitterClaudeUsageTiming,
  nextClaudeUsageBackoff,
} from './claudeUsageRefreshPolicy.js';

interface ClaudeSubscriptionUsageRefreshDeps {
  readAccount(): string | null;
  fetchSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | 'empty'>;
  recordSnapshot(snapshot: ClaudeSubscriptionUsageSnapshot): Promise<void>;
  clearSnapshot(): Promise<void>;
  readCachedSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  now(): number;
  presence?(): SystemPresence;
  random?(): number;
  onRefreshError(err: unknown): void;
}

interface ClaudeSubscriptionUsageRefreshOptions {
  throttleMs?: number;
  idleThrottleMs?: number;
  resetMinIntervalMs?: number;
  failureBackoffInitialMs?: number;
  failureBackoffMaxMs?: number;
}

function claudeResetTimesMs(snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined): number[] {
  if (!snapshot) return [];
  const out: number[] = [];
  const fiveHour = epochSecondsToMs(snapshot.fiveHour?.resetsAt);
  const sevenDay = epochSecondsToMs(snapshot.sevenDay?.resetsAt);
  if (fiveHour !== null) out.push(fiveHour);
  if (sevenDay !== null) out.push(sevenDay);
  for (const item of snapshot.scoped ?? []) {
    const resetAt = epochSecondsToMs(item.resetsAt);
    if (resetAt !== null) out.push(resetAt);
  }
  return out;
}

function resolveTiming(options: ClaudeSubscriptionUsageRefreshOptions): AdaptiveQuotaRefreshTiming {
  const tier = ADAPTIVE_QUOTA_TIERS.claudeCli;
  if (options.throttleMs !== undefined) {
    return {
      activeThrottleMs: options.throttleMs,
      idleThrottleMs: options.idleThrottleMs ?? options.throttleMs,
      resetMinIntervalMs: options.resetMinIntervalMs ?? options.throttleMs,
      failureBackoffInitialMs: options.failureBackoffInitialMs ?? tier.failureBackoffInitialMs,
      failureBackoffMaxMs: options.failureBackoffMaxMs ?? tier.failureBackoffMaxMs,
    };
  }
  return {
    activeThrottleMs: tier.activeThrottleMs,
    idleThrottleMs: options.idleThrottleMs ?? tier.idleThrottleMs,
    resetMinIntervalMs: options.resetMinIntervalMs ?? tier.resetMinIntervalMs,
    failureBackoffInitialMs: options.failureBackoffInitialMs ?? tier.failureBackoffInitialMs,
    failureBackoffMaxMs: options.failureBackoffMaxMs ?? tier.failureBackoffMaxMs,
  };
}

export interface ClaudeSubscriptionUsageReader {
  read(options?: { fresh?: boolean; background?: boolean; cacheOnly?: boolean }): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  triggerRefresh(options?: { activity?: boolean; manual?: boolean }): void;
  markActivity(): void;
  syncForCredentialChange(): Promise<void>;
}

export function createClaudeSubscriptionUsageReader(
  deps: ClaudeSubscriptionUsageRefreshDeps,
  options: ClaudeSubscriptionUsageRefreshOptions = {},
): ClaudeSubscriptionUsageReader {
  const timing = resolveTiming(options);
  const manualCooldownMs = Math.min(MANUAL_QUOTA_REFRESH_COOLDOWN_MS, timing.activeThrottleMs);
  const random = deps.random ?? Math.random;

  let inFlight: Promise<void> | null = null;
  let inFlightAccount: string | null = null;
  let inFlightEpoch = 0;
  let credentialEpoch = 0;
  let stateAccount: string | null = null;
  let lastRefreshAt = 0;
  let lastAttemptAt = 0;
  let activitySeq = 0;
  let refreshedActivitySeq = 0;
  let lastKnownResetsAtMs: number[] = [];
  let backoffMs = 0;
  let backoffUntil = 0;
  let authFailedSeq: number | undefined;
  let jitteredTiming = timing;

  function resetState(account: string | null): void {
    credentialEpoch += 1;
    stateAccount = account;
    lastRefreshAt = 0;
    lastAttemptAt = 0;
    activitySeq = 0;
    refreshedActivitySeq = 0;
    lastKnownResetsAtMs = [];
    backoffMs = 0;
    backoffUntil = 0;
    authFailedSeq = undefined;
  }

  function resetStateForAccount(account: string): void {
    if (stateAccount !== account) resetState(account);
  }

  function refreshAllowed(
    now: number,
    opts: { treatAsActive?: boolean; manual?: boolean; background?: boolean },
    resetsAtMs: number[],
  ): boolean {
    if (opts.manual) return shouldAllowManualQuotaRefresh({ now, lastAttemptAt, cooldownMs: manualCooldownMs });
    if (isClaudeUsageAuthHeld(authFailedSeq, activitySeq)) return false;
    const hasActivity = activitySeq > refreshedActivitySeq;
    if (isClaudeUsageHeldByPresence({
      presence: deps.presence?.() ?? 'active',
      background: opts.background === true,
      hasActivity,
    })) return false;
    return shouldRefreshAdaptiveQuota({
      now,
      lastRefreshAt,
      hasActivitySinceRefresh: hasActivity,
      resetsAtMs,
      backoffUntil: effectiveClaudeUsageBackoffUntil({ authFailedSeq, activitySeq, backoffUntil }),
      timing: jitteredTiming,
      treatAsActive: opts.treatAsActive,
    });
  }

  function readAccountSafe(): string | null {
    try {
      return deps.readAccount();
    } catch (err) {
      deps.onRefreshError(err);
      return null;
    }
  }

  async function clearSnapshotSafe(): Promise<void> {
    try {
      await deps.clearSnapshot();
    } catch (err) {
      deps.onRefreshError(err);
    }
  }

  function belongsToOtherAccount(
    snapshot: ClaudeSubscriptionUsageSnapshot | null,
    account: string,
  ): boolean {
    return Boolean(
      snapshot?.accountFingerprint && account && snapshot.accountFingerprint !== account,
    );
  }

  function refreshFor(
    account: string,
    opts: { treatAsActive?: boolean; manual?: boolean; background?: boolean; resetsAtMs?: number[] } = {},
  ): Promise<void> {
    if (inFlight) {
      if (inFlightAccount !== account || inFlightEpoch !== credentialEpoch) {
        const waitFor = inFlight;
        const queuedEpoch = credentialEpoch;
        return waitFor.then(() => {
          if (queuedEpoch !== credentialEpoch) return;
          const current = readAccountSafe();
          if (current !== null) return refreshFor(current, opts);
        });
      }
      return inFlight;
    }

    resetStateForAccount(account);
    const now = deps.now();
    const resetsAtMs = opts.resetsAtMs && opts.resetsAtMs.length > 0 ? opts.resetsAtMs : lastKnownResetsAtMs;
    if (!refreshAllowed(now, opts, resetsAtMs)) {
      return Promise.resolve();
    }

    const attemptSeq = activitySeq;
    const attemptEpoch = credentialEpoch;
    const prevLastRefreshAt = lastRefreshAt;
    lastRefreshAt = now;
    lastAttemptAt = now;
    jitteredTiming = jitterClaudeUsageTiming(timing, random());
    inFlightAccount = account;
    inFlightEpoch = attemptEpoch;
    inFlight = (async () => {
      try {
        const result = await deps.fetchSnapshot();
        if (attemptEpoch !== credentialEpoch || readAccountSafe() !== account) return;
        backoffMs = 0;
        backoffUntil = 0;
        authFailedSeq = undefined;
        refreshedActivitySeq = Math.max(refreshedActivitySeq, attemptSeq);
        if (result === 'empty') {
          lastKnownResetsAtMs = [];
          await deps.clearSnapshot();
          return;
        }
        lastKnownResetsAtMs = claudeResetTimesMs(result);
        await deps.recordSnapshot({
          ...result,
          ...(account ? { accountFingerprint: account } : {}),
        });
      } catch (err) {
        if (attemptEpoch === credentialEpoch && readAccountSafe() === account) {
          const kind = classifyClaudeUsageFailure(err);
          const next = nextClaudeUsageBackoff({ kind, backoffMs, timing, sample: random() });
          backoffMs = next.backoffMs;
          backoffUntil = deps.now() + next.delayMs;
          authFailedSeq = kind === 'auth' ? attemptSeq : undefined;
          if (backoffMs > 0) lastRefreshAt = prevLastRefreshAt;
        }
        deps.onRefreshError(err);
      } finally {
        inFlight = null;
        inFlightAccount = null;
        inFlightEpoch = 0;
      }
    })();
    return inFlight;
  }

  return {
    async read(options): Promise<ClaudeSubscriptionUsageSnapshot | null> {
      const account = readAccountSafe();
      if (account === null) return null;
      const cached = await deps.readCachedSnapshot();
      if (readAccountSafe() !== account) return null;
      const otherAccount = belongsToOtherAccount(cached, account);
      if (options?.cacheOnly) {
        if (otherAccount || (cached?.accountFingerprint && !account)) return null;
        return cached;
      }
      if (otherAccount) {
        await clearSnapshotSafe();
      }
      if (readAccountSafe() !== account) return null;
      const resetsAtMs = otherAccount ? [] : claudeResetTimesMs(cached);
      if (options?.fresh) {
        await refreshFor(account, { treatAsActive: true, resetsAtMs });
        const refreshed = await deps.readCachedSnapshot();
        return readAccountSafe() === account && !belongsToOtherAccount(refreshed, account) ? refreshed : null;
      }
      void refreshFor(account, { resetsAtMs, background: options?.background });
      return otherAccount ? null : cached;
    },

    triggerRefresh(opts): void {
      const manual = opts?.manual === true;
      if (!manual && opts?.activity !== false) {
        activitySeq += 1;
      }
      if (inFlight) return;
      const refresh = manual ? { manual: true } : { background: opts?.activity === false };
      if (!refreshAllowed(deps.now(), refresh, lastKnownResetsAtMs)) return;
      const account = readAccountSafe();
      if (account !== null) void refreshFor(account, refresh);
    },

    markActivity(): void {
      activitySeq += 1;
    },

    async syncForCredentialChange(): Promise<void> {
      const shouldClearRefresh = authFailedSeq !== undefined || backoffUntil > 0 || inFlight !== null;
      credentialEpoch += 1;
      const syncEpoch = credentialEpoch;
      authFailedSeq = undefined;
      backoffMs = 0;
      backoffUntil = 0;
      const account = readAccountSafe();
      if (account === null) {
        resetState(null);
        await clearSnapshotSafe();
        return;
      }
      const cached = await deps.readCachedSnapshot();
      if (syncEpoch !== credentialEpoch || readAccountSafe() !== account) return;
      if (belongsToOtherAccount(cached, account)) await clearSnapshotSafe();
      if (syncEpoch !== credentialEpoch || readAccountSafe() !== account) return;
      if (shouldClearRefresh) lastRefreshAt = 0;
      void refreshFor(account);
    },
  };
}
