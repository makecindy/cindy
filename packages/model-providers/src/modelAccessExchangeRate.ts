import type { ModelAccessExchangeRate } from './modelAccessBean.js';

const DECIMAL_RATE = /^\d{1,8}(\.\d{1,12})?$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * Parses the optional top-level `exchangeRate` of a V5 catalog.
 *
 * The rate is display reference data. Anything unexpected (missing, null, another pair,
 * a non-decimal or non-positive rate, an unparseable timestamp) yields `undefined` so the
 * caller keeps its previous rate; it never rejects the catalog.
 */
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
