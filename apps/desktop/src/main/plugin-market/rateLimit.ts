import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const MAX_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS = 60 * 60_000;
const MAX_RATE_LIMIT_ENTRIES = 32;

export interface PluginMarketRateLimitEvent {
  retryAt: number;
  suppressedByCooldown: boolean;
}

export interface PluginMarketRateLimitHooks {
  beforeHop?: (resolvedBaseUrl: string) => void;
  onRateLimited?: (info: { retryAt?: number; servedBaseUrl: string }) => void;
}

const activeRateLimitHooks = new AsyncLocalStorage<PluginMarketRateLimitHooks>();

export function runWithPluginMarketRateLimitHooks<T>(
  hooks: PluginMarketRateLimitHooks,
  fn: () => T,
): T {
  return activeRateLimitHooks.run(hooks, fn);
}

export function getActivePluginMarketRateLimitHooks(): PluginMarketRateLimitHooks | undefined {
  return activeRateLimitHooks.getStore();
}

export class PluginMarketRateLimitCooldownError extends Error {
  readonly code = 'RATE_LIMITED';
  readonly statusCode = 429;
  readonly suppressedByCooldown = true;

  constructor(
    public readonly retryAt: number,
    public readonly servedBaseUrl: string,
  ) {
    super('请求失败 (429)');
    this.name = 'PluginMarketRateLimitCooldownError';
  }
}

export function normalizeMarketBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export function extractPluginMarketRateLimitInfo(error: unknown): {
  isRateLimited: boolean;
  retryAt?: number;
  servedBaseUrl?: string;
  suppressedByCooldown: boolean;
} {
  if (error instanceof PluginMarketRateLimitCooldownError) {
    return {
      isRateLimited: true,
      retryAt: error.retryAt,
      servedBaseUrl: error.servedBaseUrl,
      suppressedByCooldown: true,
    };
  }
  if (!error || typeof error !== 'object') {
    return { isRateLimited: false, suppressedByCooldown: false };
  }
  const row = error as {
    statusCode?: unknown;
    httpStatus?: unknown;
    code?: unknown;
    retryAt?: unknown;
    servedBaseUrl?: unknown;
    suppressedByCooldown?: unknown;
  };
  const retryAt =
    typeof row.retryAt === 'number' && Number.isFinite(row.retryAt)
      ? row.retryAt
      : undefined;
  const servedBaseUrl =
    typeof row.servedBaseUrl === 'string' && row.servedBaseUrl.trim().length > 0
      ? row.servedBaseUrl
      : undefined;
  const isRateLimited =
    row.statusCode === 429
    || row.httpStatus === 429
    || row.code === 'RATE_LIMITED'
    || retryAt !== undefined;
  return {
    isRateLimited,
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(servedBaseUrl !== undefined ? { servedBaseUrl } : {}),
    suppressedByCooldown: row.suppressedByCooldown === true,
  };
}

export class PluginMarketRateLimitTracker {
  private readonly deadlines = new Map<string, number>();
  private readonly now: () => number;
  private readonly defaultCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly maxEntries: number;

  constructor(options?: {
    now?: () => number;
    defaultCooldownMs?: number;
    maxCooldownMs?: number;
    maxEntries?: number;
  }) {
    this.now = options?.now ?? Date.now;
    this.defaultCooldownMs = options?.defaultCooldownMs ?? DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS;
    this.maxCooldownMs = options?.maxCooldownMs ?? MAX_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS;
    this.maxEntries = options?.maxEntries ?? MAX_RATE_LIMIT_ENTRIES;
  }

  getActiveCooldown(ownerKey: string, baseUrl: string): number | null {
    const normalized = normalizeMarketBaseUrl(baseUrl);
    if (!normalized) return null;
    const key = JSON.stringify([ownerKey, normalized]);
    const until = this.deadlines.get(key);
    if (until === undefined) return null;
    if (until <= this.now()) {
      this.deadlines.delete(key);
      return null;
    }
    return until;
  }

  record(ownerKey: string, servedBaseUrl: string, retryAt?: number): number | null {
    const normalized = normalizeMarketBaseUrl(servedBaseUrl);
    if (!normalized) return null;
    const now = this.now();
    const maxDeadline = now + this.maxCooldownMs;
    const deadline =
      typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now
        ? Math.min(retryAt, maxDeadline)
        : now + this.defaultCooldownMs;
    const key = JSON.stringify([ownerKey, normalized]);
    for (const [entryKey, until] of this.deadlines) {
      if (until <= now) this.deadlines.delete(entryKey);
    }
    if (!this.deadlines.has(key) && this.deadlines.size >= this.maxEntries) {
      const oldest = this.deadlines.keys().next().value;
      if (oldest !== undefined) this.deadlines.delete(oldest);
    }
    const effective = Math.max(this.deadlines.get(key) ?? 0, deadline);
    this.deadlines.set(key, effective);
    return effective;
  }

  clear(): void {
    this.deadlines.clear();
  }
}
