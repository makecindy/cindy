export const PLUGIN_MARKET_PERIODIC_SYNC_MS = 30 * 60 * 1000;
/** Per-tick additive random jitter so fleets started/updated together desynchronize. */
export const PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS = 5 * 60 * 1000;
/** Minimum and maximum jitter added after a server 429 Retry-After deadline before compensating. */
export const PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MIN_MS = 2_000;
export const PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MAX_MS = 30_000;
/** Maximum automatic compensation retries per rate-limit episode before waiting for the next periodic cycle. */
export const PLUGIN_MARKET_MAX_RATE_LIMIT_RETRIES = 1;
/** Upper bound on deferring an unspent compensation retry when interactive traffic extends Retry-After. */
const MAX_COOLDOWN_EXTENSION_DEFERRALS = 5;

export type PluginMarketRetryTrigger = 'owner-ready' | 'periodic' | 'resume';

export interface ScheduleRateLimitRetryOptions {
  suppressedByCooldown?: boolean;
}

export interface PluginMarketBackgroundSyncSchedulerOptions {
  periodicBaseMs?: number;
  periodicJitterMs?: number;
  retryJitterMinMs?: number;
  retryJitterMaxMs?: number;
  maxRateLimitRetries?: number;
  now?: () => number;
  random?: () => number;
  /** Live owner check evaluated both when scheduling and when the delayed retry fires. */
  isScopeCurrent: (scopeKey: string) => boolean;
  onPeriodicSync: (minIntervalMs: number) => void;
  onRetrySync: (scopeKey: string, trigger: PluginMarketRetryTrigger) => void;
}

/**
 * Coordinates jittered periodic plugin-market maintenance and bounded one-shot
 * delayed compensation retries after HTTP 429 rate limiting.
 *
 * - Periodic sync uses self-rescheduling setTimeout with fresh per-tick jitter
 *   so machines sharing a NAT IP do not collide at fixed hour multiples.
 * - Rate-limit compensation retries fire once after Retry-After + jitter, cancel
 *   immediately on owner switch / sign-out / quit, and never loop under sustained 429.
 */
export class PluginMarketBackgroundSyncScheduler {
  private readonly periodicBaseMs: number;
  private readonly periodicJitterMs: number;
  private readonly periodicMinIntervalMs: number;
  private readonly retryJitterMinMs: number;
  private readonly retryJitterMaxMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly now: () => number;
  private readonly random: () => number;

  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryScopeKey: string | null = null;
  private retryTargetAt = 0;
  private scheduledCooldownUntil = 0;
  private lastFiredCooldownUntil = 0;
  private pendingCompensationOutcome = false;
  private cooldownExtensionDeferrals = 0;
  private activeScopeKey: string | null = null;
  private retriesUsedInEpisode = 0;
  private disposed = false;

  constructor(private readonly options: PluginMarketBackgroundSyncSchedulerOptions) {
    this.periodicBaseMs = options.periodicBaseMs ?? PLUGIN_MARKET_PERIODIC_SYNC_MS;
    this.periodicJitterMs = Math.max(0, options.periodicJitterMs ?? PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS);
    // Keep periodic dedupe against recent resume syncs while tolerating tiny timer/microtask drift when jitter is 0.
    this.periodicMinIntervalMs = Math.max(0, this.periodicBaseMs - 5_000);
    this.retryJitterMinMs = Math.max(0, options.retryJitterMinMs ?? PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MIN_MS);
    this.retryJitterMaxMs = Math.max(
      this.retryJitterMinMs,
      options.retryJitterMaxMs ?? PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MAX_MS,
    );
    this.maxRateLimitRetries = Math.max(0, options.maxRateLimitRetries ?? PLUGIN_MARKET_MAX_RATE_LIMIT_RETRIES);
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  private sampleUnit(): number {
    const value = this.random();
    if (!Number.isFinite(value)) return 0;
    return Math.min(1 - Number.EPSILON, Math.max(0, value));
  }

  private nextPeriodicDelayMs(): number {
    const jitter = this.periodicJitterMs > 0
      ? Math.floor(this.sampleUnit() * (this.periodicJitterMs + 1))
      : 0;
    return this.periodicBaseMs + jitter;
  }

  private nextRetryJitterMs(): number {
    const span = this.retryJitterMaxMs - this.retryJitterMinMs;
    const extra = span > 0 ? Math.floor(this.sampleUnit() * (span + 1)) : 0;
    return this.retryJitterMinMs + extra;
  }

  private scheduleNextPeriodicTick(): void {
    if (this.disposed) return;
    if (this.periodicTimer !== null) clearTimeout(this.periodicTimer);
    const delayMs = this.nextPeriodicDelayMs();
    const timer = setTimeout(() => {
      if (this.periodicTimer !== timer) return;
      this.periodicTimer = null;
      if (this.disposed) return;
      // Each 30+ minute periodic cycle starts a fresh compensation budget if no retry is already pending.
      if (this.retryTimer === null) {
        this.retriesUsedInEpisode = 0;
        this.pendingCompensationOutcome = false;
        this.cooldownExtensionDeferrals = 0;
      }
      this.scheduleNextPeriodicTick();
      this.options.onPeriodicSync(this.periodicMinIntervalMs);
    }, delayMs);
    timer.unref?.();
    this.periodicTimer = timer;
  }

  private cancelPendingRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryScopeKey = null;
    this.retryTargetAt = 0;
    this.scheduledCooldownUntil = 0;
  }

  /** Start jittered periodic scheduling. Idempotent when already running. */
  startPeriodic(): void {
    if (this.disposed || this.periodicTimer !== null) return;
    this.scheduleNextPeriodicTick();
  }

  /** Cancel any pending retry belonging to a previous owner scope. */
  onOwnerScopeChange(scopeKey: string | null): void {
    if (scopeKey === this.activeScopeKey) {
      if (scopeKey === null) this.cancelPendingRetry();
      return;
    }
    this.activeScopeKey = scopeKey;
    this.retriesUsedInEpisode = 0;
    this.lastFiredCooldownUntil = 0;
    this.pendingCompensationOutcome = false;
    this.cooldownExtensionDeferrals = 0;
    this.cancelPendingRetry();
  }

  /** Clear pending retry and reset the episode budget after a full sync succeeds. */
  recordSyncCompleted(scopeKey: string): void {
    if (this.retryScopeKey === scopeKey) {
      this.cancelPendingRetry();
    }
    if (this.activeScopeKey === null || this.activeScopeKey === scopeKey) {
      this.activeScopeKey = scopeKey;
      this.retriesUsedInEpisode = 0;
      this.lastFiredCooldownUntil = 0;
      this.pendingCompensationOutcome = false;
      this.cooldownExtensionDeferrals = 0;
    }
  }

  /** Clear pending compensation tracking after a non-429 sync settlement. */
  recordSyncNonRateLimitOutcome(scopeKey: string): void {
    if (this.activeScopeKey === scopeKey) {
      this.pendingCompensationOutcome = false;
    }
  }

  /**
   * Schedule a bounded one-shot compensation retry after `retryAt + jitter`.
   * Returns true if a timer was newly scheduled or pushed forward to a later deadline.
   */
  scheduleRateLimitRetry(
    scopeKey: string,
    retryAt: number,
    trigger: PluginMarketRetryTrigger,
    options?: ScheduleRateLimitRetryOptions,
  ): boolean {
    if (this.disposed || !scopeKey || !this.options.isScopeCurrent(scopeKey)) {
      return false;
    }
    if (this.activeScopeKey !== scopeKey) {
      this.activeScopeKey = scopeKey;
      this.retriesUsedInEpisode = 0;
      this.lastFiredCooldownUntil = 0;
      this.pendingCompensationOutcome = false;
      this.cooldownExtensionDeferrals = 0;
      this.cancelPendingRetry();
    }
    const suppressedByCooldown = options?.suppressedByCooldown === true;
    if (this.retryTimer !== null && this.retryScopeKey === scopeKey) {
      // Already waiting for this owner's cooldown; only push forward if the server extended Retry-After.
      if (retryAt <= this.retryTargetAt) return false;
      this.cancelPendingRetry();
    } else if (this.retriesUsedInEpisode >= this.maxRateLimitRetries) {
      // If the scheduled compensation attempt was suppressed locally without hitting the network
      // because an interactive read extended Retry-After during the wait, defer the unspent
      // compensation retry once more after the newer deadline.
      if (
        this.pendingCompensationOutcome
        && suppressedByCooldown
        && retryAt > this.lastFiredCooldownUntil
        && this.cooldownExtensionDeferrals < MAX_COOLDOWN_EXTENSION_DEFERRALS
      ) {
        this.pendingCompensationOutcome = false;
        this.cooldownExtensionDeferrals += 1;
        this.retriesUsedInEpisode = Math.max(0, this.retriesUsedInEpisode - 1);
      } else {
        this.pendingCompensationOutcome = false;
        return false;
      }
    } else if (!suppressedByCooldown) {
      this.pendingCompensationOutcome = false;
    }

    const now = this.now();
    const delayMs = Math.max(0, retryAt - now) + this.nextRetryJitterMs();
    this.retryScopeKey = scopeKey;
    this.retryTargetAt = now + delayMs;
    this.scheduledCooldownUntil = retryAt;
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return;
      const firedCooldownUntil = this.scheduledCooldownUntil;
      this.retryTimer = null;
      this.retryScopeKey = null;
      this.retryTargetAt = 0;
      this.scheduledCooldownUntil = 0;
      if (this.disposed || !this.options.isScopeCurrent(scopeKey)) return;
      this.retriesUsedInEpisode += 1;
      this.lastFiredCooldownUntil = firedCooldownUntil;
      this.pendingCompensationOutcome = true;
      this.options.onRetrySync(scopeKey, trigger);
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
    return true;
  }

  dispose(): void {
    this.disposed = true;
    if (this.periodicTimer !== null) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.cancelPendingRetry();
    this.activeScopeKey = null;
    this.retriesUsedInEpisode = 0;
    this.lastFiredCooldownUntil = 0;
    this.pendingCompensationOutcome = false;
    this.cooldownExtensionDeferrals = 0;
  }
}
