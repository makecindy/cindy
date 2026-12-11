import type { ModelAccessExchangeRate } from './modelAccessBean.js';

const DECIMAL_RATE = /^\d{1,8}(\.\d{1,12})?$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function parseModelAccessExchangeRate(value: unknown): ModelAccessExchangeRate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.base !== 'USD' || raw.quote !== 'CNY') return undefined;
  if (typeof raw.rate !== 'string' || !DECIMAL_RATE.test(raw.rate)) return undefined;
  const rate = Number(raw.rate);
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  if (typeof raw.publishedAt !== 'string' || !RFC3339_UTC.test(raw.publishedAt)) return undefined;
  if (!Number.isFinite(Date.parse(raw.publishedAt))) return undefined;
  return { base: 'USD', quote: 'CNY', rate, publishedAt: raw.publishedAt };
}
