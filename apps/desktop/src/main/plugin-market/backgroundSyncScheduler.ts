export const PLUGIN_MARKET_PERIODIC_SYNC_MS = 30 * 60 * 1000;
export const PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS = 5 * 60 * 1000;
export const PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MIN_MS = 2_000;
export const PLUGIN_MARKET_RATE_LIMIT_RETRY_JITTER_MAX_MS = 30_000;
export const PLUGIN_MARKET_MAX_RATE_LIMIT_RETRIES = 1;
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
  isScopeCurrent: (scopeKey: string) => boolean;
  onPeriodicSync: (minIntervalMs: number) => void;
  onRetrySync: (scopeKey: string, trigger: PluginMarketRetryTrigger) => void;
}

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

  startPeriodic(): void {
    if (this.disposed || this.periodicTimer !== null) return;
    this.scheduleNextPeriodicTick();
  }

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

  recordSyncNonRateLimitOutcome(scopeKey: string): void {
    if (this.activeScopeKey === scopeKey) {
      this.pendingCompensationOutcome = false;
    }
  }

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
      if (retryAt <= this.retryTargetAt) return false;
      this.cancelPendingRetry();
    } else if (this.retriesUsedInEpisode >= this.maxRateLimitRetries) {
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
