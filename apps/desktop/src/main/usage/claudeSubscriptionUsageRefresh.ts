import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  MANUAL_QUOTA_REFRESH_COOLDOWN_MS,
  epochSecondsToMs,
  nextExponentialBackoffMs,
  shouldAllowManualQuotaRefresh,
  shouldRefreshAdaptiveQuota,
  type AdaptiveQuotaRefreshTiming,
} from './adaptiveQuotaRefresh.js';

interface ClaudeSubscriptionUsageRefreshDeps {
  readAccount(): string | null;
  canFetchSnapshot(): boolean;
  readLoginRevision(): number;
  fetchSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | 'empty'>;
  recordSnapshot(snapshot: ClaudeSubscriptionUsageSnapshot): Promise<void>;
  clearSnapshot(): Promise<void>;
  readCachedSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  now(): number;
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
  read(options?: { fresh?: boolean }): Promise<ClaudeSubscriptionUsageSnapshot | null>;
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

  let inFlight: Promise<void> | null = null;
  let inFlightAccount: string | null = null;
  let stateAccount: string | null = null;
  let lastRefreshAt = 0;
  let lastAttemptAt = 0;
  let activitySeq = 0;
  let refreshedActivitySeq = 0;
  let lastKnownResetsAtMs: number[] = [];
  let backoffMs = 0;
  let backoffUntil = 0;
  let readable = true;

  function clearReadTiming(): void {
    lastRefreshAt = 0;
    lastAttemptAt = 0;
    backoffMs = 0;
    backoffUntil = 0;
  }

  function observeReadable(): boolean {
    const next = deps.canFetchSnapshot();
    if (next && !readable) clearReadTiming();
    readable = next;
    return next;
  }

  function resetStateForAccount(account: string): void {
    if (stateAccount === account) return;
    stateAccount = account;
    lastRefreshAt = 0;
    lastAttemptAt = 0;
    activitySeq = 0;
    refreshedActivitySeq = 0;
    lastKnownResetsAtMs = [];
    backoffMs = 0;
    backoffUntil = 0;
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
    opts: { treatAsActive?: boolean; manual?: boolean; resetsAtMs?: number[] } = {},
  ): Promise<void> {
    const canFetch = observeReadable();
    if (inFlight) {
      if (inFlightAccount !== account) {
        return inFlight.then(() => {
          const current = readAccountSafe();
          if (current !== null) return refreshFor(current, opts);
        });
      }
      return inFlight;
    }

    resetStateForAccount(account);
    if (!canFetch) return Promise.resolve();
    const now = deps.now();
    const resetsAtMs = opts.resetsAtMs && opts.resetsAtMs.length > 0 ? opts.resetsAtMs : lastKnownResetsAtMs;
    const allowed = opts.manual
      ? shouldAllowManualQuotaRefresh({ now, lastAttemptAt, cooldownMs: manualCooldownMs })
      : shouldRefreshAdaptiveQuota({
          now,
          lastRefreshAt,
          hasActivitySinceRefresh: activitySeq > refreshedActivitySeq,
          resetsAtMs,
          backoffUntil,
          timing,
          treatAsActive: opts.treatAsActive,
        });
    if (!allowed) {
      return Promise.resolve();
    }

    const attemptSeq = activitySeq;
    const attemptLoginRevision = deps.readLoginRevision();
    const prevLastRefreshAt = lastRefreshAt;
    lastRefreshAt = now;
    lastAttemptAt = now;
    inFlightAccount = account;
    inFlight = (async () => {
      try {
        const result = await deps.fetchSnapshot();
        backoffMs = 0;
        backoffUntil = 0;
        if (readAccountSafe() !== account) return;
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
        if (deps.readLoginRevision() !== attemptLoginRevision) {
          clearReadTiming();
        } else {
          backoffMs = nextExponentialBackoffMs(backoffMs, timing);
          backoffUntil = deps.now() + backoffMs;
          if (backoffMs > 0) lastRefreshAt = prevLastRefreshAt;
        }
        deps.onRefreshError(err);
      } finally {
        inFlight = null;
        inFlightAccount = null;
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
      void refreshFor(account, { resetsAtMs });
      return otherAccount ? null : cached;
    },

    triggerRefresh(opts): void {
      const manual = opts?.manual === true;
      if (!manual && opts?.activity !== false) {
        activitySeq += 1;
      }
      if (!observeReadable()) return;
      const now = deps.now();
      if (inFlight) return;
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
      const account = readAccountSafe();
      if (account !== null) void refreshFor(account, manual ? { manual: true } : undefined);
    },

    markActivity(): void {
      activitySeq += 1;
    },

    async syncForCredentialChange(): Promise<void> {
      const account = readAccountSafe();
      if (account === null) {
        stateAccount = null;
        lastRefreshAt = 0;
        lastAttemptAt = 0;
        activitySeq = 0;
        refreshedActivitySeq = 0;
        lastKnownResetsAtMs = [];
        backoffMs = 0;
        backoffUntil = 0;
        await clearSnapshotSafe();
        return;
      }
      const cached = await deps.readCachedSnapshot();
      if (readAccountSafe() !== account) return;
      if (belongsToOtherAccount(cached, account)) await clearSnapshotSafe();
      void refreshFor(account);
    },
  };
}
