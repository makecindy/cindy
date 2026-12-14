export const FALLBACK_USD_TO_CNY_RATE = 6.7;

export interface UsdCnyRate {
  rate: number;
  publishedAt: string | null;
}

const FALLBACK: UsdCnyRate = { rate: FALLBACK_USD_TO_CNY_RATE, publishedAt: null };

const MAX_PUBLISHED_AHEAD_MS = 2 * 24 * 60 * 60 * 1000;

let current: UsdCnyRate = FALLBACK;

function isUsableRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 1 && value < 100;
}

function publishedAtMs(value: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

export function usdToCnyRate(): number {
  return current.rate;
}

export function currentUsdCnyRate(): UsdCnyRate {
  return current;
}

export function applyUsdCnyRate(next: { rate: unknown; publishedAt: unknown } | null | undefined): boolean {
  if (!next || !isUsableRate(next.rate) || typeof next.publishedAt !== 'string') return false;
  const nextMs = publishedAtMs(next.publishedAt);
  if (!Number.isFinite(nextMs) || nextMs > Date.now() + MAX_PUBLISHED_AHEAD_MS) return false;
  if (nextMs < publishedAtMs(current.publishedAt)) return false;
  if (current.rate === next.rate && current.publishedAt === next.publishedAt) return false;
  current = { rate: next.rate, publishedAt: next.publishedAt };
  return true;
}

export function __resetUsdCnyRateForTesting(): void {
  current = FALLBACK;
}
