import type {
  CodexResetAutoUseSettings, MobileCodexRateLimitsResult, MobileCodexRateLimitResetResult,
} from '@cindy/maker-shared/device-link-contract';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';

export const DEFAULT_CODEX_RESET_AUTO_USE: Readonly<CodexResetAutoUseSettings> = {
  enabled: false, lowQuota: true, minimumDays: 3, expiring: true, expiryMinutes: 60,
};

export function parseCodexResetAutoUse(raw: unknown): CodexResetAutoUseSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid reset settings');
  const v = raw as Record<string, unknown>;
  if (typeof v.enabled !== 'boolean' || typeof v.lowQuota !== 'boolean' || typeof v.expiring !== 'boolean'
    || typeof v.minimumDays !== 'number' || !Number.isInteger(v.minimumDays) || v.minimumDays < 0 || v.minimumDays > 365
    || typeof v.expiryMinutes !== 'number' || ![30, 60, 360, 1440].includes(v.expiryMinutes)
    || (v.enabled && !v.lowQuota && !v.expiring)) throw new Error('Invalid reset settings');
  return { enabled: v.enabled, lowQuota: v.lowQuota, minimumDays: v.minimumDays,
    expiring: v.expiring, expiryMinutes: v.expiryMinutes };
}

/** Only the ordinary Codex weekly bucket triggers low quota; a different model's bucket cannot spend a card. */
export function shouldAutoUseCodexReset(snapshot: MobileCodexRateLimitsResult, now: number): boolean {
  const settings = snapshot.autoUse?.settings;
  if (!settings?.enabled || !snapshot.resetOffer || snapshot.resetOffer.retryOnly
    || snapshot.resetOffer.validUntil <= now || !snapshot.rateLimitResetCredits?.availableCount) return false;
  const windows = [snapshot.rateLimits, ...Object.values(snapshot.rateLimitsByLimitId ?? {})]
    .flatMap(bucket => [bucket.primary, bucket.secondary])
    .filter(w => w && Number.isFinite(w.usedPercent) && Number.isFinite(w.resetsAt)
      && w.resetsAt! * 1000 > now);
  if (!windows.some(w => w!.usedPercent > 0)) return false;
  const expiry = snapshot.resetOffer.expiresAt;
  if (settings.expiring && typeof expiry === 'number' && expiry * 1000 > now
    && expiry * 1000 - now <= settings.expiryMinutes * 60_000) return true;
  const buckets = snapshot.rateLimitsByLimitId;
  const generic = buckets && Object.keys(buckets).length
    ? matchCodexBucketForModel(buckets, null, now) : snapshot.rateLimits;
  return settings.lowQuota && !!generic && !generic.rateLimitReachedType?.includes('credits_depleted') && [generic.primary, generic.secondary].some(w =>
    w && Number.isFinite(w.usedPercent) && w.usedPercent > 99
    && (w.windowMinutes ?? 0) >= 7 * 24 * 60 && typeof w.resetsAt === 'number'
    && w.resetsAt * 1000 > now && w.resetsAt * 1000 - now >= settings.minimumDays * 86_400_000);
}

export type CodexResetAutoUseFailureStage = 'read' | 'consume' | 'record' | 'refresh' | 'restored';

export type CodexResetAutoUseErrorCategory =
  | 'account_scope_changed'
  | 'account_changed'
  | 'account_unavailable'
  | 'offer_rejected'
  | 'timeout'
  | 'unreachable'
  | 'unknown';

export interface CodexResetAutoUseFailureInfo {
  providerId: string;
  stage: CodexResetAutoUseFailureStage;
  category: CodexResetAutoUseErrorCategory;
  failures: number;
  backoffMs: number;
}

/** Map an error to a fixed, privacy-safe category without leaking raw error messages or credentials. */
export function classifyCodexResetAutoUseError(error: unknown): CodexResetAutoUseErrorCategory {
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; reason?: unknown; code?: unknown; message?: unknown };
    if (record.name === 'CodexRateLimitResetRejectedError') {
      return record.reason === 'ACCOUNT_CHANGED' ? 'account_changed' : 'offer_rejected';
    }
    if (record.name === 'AbortError' || record.code === 'ETIMEDOUT') return 'timeout';
    if (record.code === 'ECONNREFUSED' || record.code === 'ENOTFOUND' || record.code === 'ECONNRESET') {
      return 'unreachable';
    }
    if (typeof record.message === 'string') {
      const msg = record.message.toLowerCase();
      if (msg.includes('account scope changed')) return 'account_scope_changed';
      if (msg.includes('chatgpt account changed') || msg.includes('account changed')) return 'account_changed';
      if (
        msg.includes('subscription account unavailable')
        || msg.includes('chatgpt account unavailable')
        || msg.includes('unknown openai account provider')
        || msg.includes('original account connection')
      ) {
        return 'account_unavailable';
      }
      if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
      if (
        msg.includes('unreachable')
        || msg.includes('connection closed')
        || msg.includes('fetch failed')
        || msg.includes('econnrefused')
        || msg.includes('enotfound')
        || msg.includes('econnreset')
        || msg.includes('network')
      ) {
        return 'unreachable';
      }
    }
  }
  return 'unknown';
}

export interface CodexResetAutoUseDeps {
  scope(): string;
  read(providerId: string): Promise<MobileCodexRateLimitsResult>;
  /** A synchronous final check immediately before the upstream request. */
  authorized(providerId: string, snapshot: MobileCodexRateLimitsResult): boolean;
  consume(providerId: string, key: string, authorized: () => boolean): Promise<MobileCodexRateLimitResetResult>;
  record(providerId: string, snapshot: MobileCodexRateLimitsResult, at: number): Promise<void>;
  /** Wait for the web quota used by Pi/Claude Code before checking existing waits. */
  refreshWeb(providerId: string, options?: { redeemed?: boolean }): Promise<void>;
  restored(providerId: string, snapshot: MobileCodexRateLimitsResult): Promise<void>;
  now(): number;
  warn(info?: CodexResetAutoUseFailureInfo): void;
}

const NORMAL_COOLDOWN_MS = 30_000;
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 15 * 60_000;

export type CodexAutoUseAccountChangeAction =
  | { kind: 'ignore' }
  | { kind: 'reset-provider'; providerId: string; check: true }
  | { kind: 'reset-owner'; check: false };

/**
 * Scope subscription pool change notifications so a single account's reset refresh never clears
 * failure backoff for unrelated providers, and routine `usage`/`load` events are ignored.
 */
export function resolveCodexAutoUseAccountChangeAction(
  provider: string,
  resetAccountId: string | undefined,
  change: 'usage' | 'load' | undefined,
  resolveResetProviderId: (accountId: string) => string,
): CodexAutoUseAccountChangeAction {
  if (provider !== 'openai') return { kind: 'ignore' };
  if (resetAccountId) {
    return { kind: 'reset-provider', providerId: resolveResetProviderId(resetAccountId), check: true };
  }
  if (change === undefined) {
    return { kind: 'reset-owner', check: false };
  }
  return { kind: 'ignore' };
}

/** Routine subscription pool `usage`/`load` events must not clear failure backoff for another failing provider. */
export function shouldResetCodexAutoUseBackoffForAccountChange(
  provider: string,
  resetAccountId?: string,
  change?: 'usage' | 'load',
): boolean {
  return resolveCodexAutoUseAccountChangeAction(provider, resetAccountId, change, id => id).kind !== 'ignore';
}

/** One in-flight check per owner/account. Consumption itself shares the manual reset service's lock and key. */
export class CodexResetAutoUse {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly attempts = new Map<string, string>();
  /** Normal healthy check cooldown (30s); never cleared by resetFailureBackoff. */
  private readonly cooldown = new Map<string, number>();
  /** Exponential failure backoff deadline (1m..15m); tracked separately from healthy cooldown. */
  private readonly failureBackoffUntil = new Map<string, number>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly backoffGeneration = new Map<string, number>();
  constructor(private readonly deps: CodexResetAutoUseDeps) {}

  /** Clear failure backoff for the current owner (optionally one provider) without disturbing healthy cooldowns. */
  resetFailureBackoff(providerId?: string): void {
    const scopePrefix = `${this.deps.scope()}:`;
    const keys = providerId !== undefined
      ? [`${scopePrefix}${providerId}`]
      : [...new Set([
          ...this.consecutiveFailures.keys(),
          ...this.failureBackoffUntil.keys(),
          ...this.pending.keys(),
        ])].filter(key => key.startsWith(scopePrefix));
    for (const key of keys) {
      this.consecutiveFailures.delete(key);
      this.failureBackoffUntil.delete(key);
      if (this.pending.has(key)) {
        this.backoffGeneration.set(key, (this.backoffGeneration.get(key) ?? 0) + 1);
      } else {
        this.backoffGeneration.delete(key);
      }
    }
  }

  check(providerId: string): Promise<void> {
    const scope = this.deps.scope();
    const key = `${scope}:${providerId}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const generation = this.backoffGeneration.get(key) ?? 0;
    let stage: CodexResetAutoUseFailureStage = 'read';
    // Reading also broadcasts usage. Deferring the read installs the in-flight guard before that callback.
    const run = Promise.resolve().then(async () => {
      const now = this.deps.now();
      if (Math.max(this.cooldown.get(key) ?? 0, this.failureBackoffUntil.get(key) ?? 0) > now) return;
      this.cooldown.set(key, now + NORMAL_COOLDOWN_MS);
      stage = 'read';
      const snapshot = await this.deps.read(providerId);
      const authorized = () => scope === this.deps.scope() && this.deps.authorized(providerId, snapshot);
      if (!authorized()) {
        this.consecutiveFailures.delete(key);
        this.failureBackoffUntil.delete(key);
        return;
      }
      const retryOwnAttempt = snapshot.resetOffer?.retryOnly
        && this.attempts.get(key) === snapshot.resetOffer.idempotencyKey;
      if (retryOwnAttempt || shouldAutoUseCodexReset(snapshot, this.deps.now())) {
        this.attempts.set(key, snapshot.resetOffer!.idempotencyKey);
        stage = 'consume';
        const result = await this.deps.consume(providerId, snapshot.resetOffer!.idempotencyKey, authorized);
        this.attempts.delete(key);
        if (scope !== this.deps.scope()) {
          this.consecutiveFailures.delete(key);
          this.failureBackoffUntil.delete(key);
          return;
        }
        if (result.outcome === 'reset' || result.outcome === 'alreadyRedeemed') {
          // Persistence failure cannot turn a completed redemption into a second attempt.
          try {
            await this.deps.record(providerId, snapshot, this.deps.now());
          } catch (error) {
            this.deps.warn({
              providerId,
              stage: 'record',
              category: classifyCodexResetAutoUseError(error),
              failures: 0,
              backoffMs: 0,
            });
          }
          stage = 'read';
          const refreshed = await this.deps.read(providerId);
          if (authorized() && refreshed.autoUse?.accountKey === snapshot.autoUse?.accountKey) {
            stage = 'refresh';
            await this.deps.refreshWeb(providerId, { redeemed: true });
            stage = 'restored';
            if (authorized()) await this.deps.restored(providerId, refreshed);
          }
        }
      } else {
        // Another device/manual action may have restored quota. Resume only existing eligible waits.
        stage = 'refresh';
        await this.deps.refreshWeb(providerId, { redeemed: false });
        stage = 'restored';
        if (authorized()) await this.deps.restored(providerId, snapshot);
      }
      this.consecutiveFailures.delete(key);
      this.failureBackoffUntil.delete(key);
    }).catch((error) => {
      // Failed checks are governed by failureBackoffUntil (or immediately retryable after a backoff reset),
      // never by the healthy NORMAL_COOLDOWN_MS window.
      this.cooldown.delete(key);
      let failures = 0;
      let backoffMs = 0;
      if ((this.backoffGeneration.get(key) ?? 0) === generation) {
        failures = (this.consecutiveFailures.get(key) ?? 0) + 1;
        this.consecutiveFailures.set(key, failures);
        backoffMs = Math.min(
          FAILURE_BACKOFF_BASE_MS * 2 ** (failures - 1),
          FAILURE_BACKOFF_MAX_MS,
        );
        this.failureBackoffUntil.set(key, this.deps.now() + backoffMs);
      }
      this.deps.warn({
        providerId,
        stage,
        category: classifyCodexResetAutoUseError(error),
        failures,
        backoffMs,
      });
    }).finally(() => {
      this.pending.delete(key);
      this.backoffGeneration.delete(key);
    });
    this.pending.set(key, run);
    return run;
  }
}
