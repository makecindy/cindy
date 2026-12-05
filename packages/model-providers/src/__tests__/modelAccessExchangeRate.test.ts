import { describe, expect, it } from 'vitest';

import { MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION, parseListModelsResponse } from '../index.js';

// 协议契约（unit）：`X-Cindy-Model-Capabilities: exchange_rate` 时 V5 目录可带顶层 `exchangeRate`。
// 覆盖缺口：V5 解析器对未知顶层字段整份拒收，新字段若不进白名单，声明能力反而会丢掉整份目录；
// 汇率是展示参考数据，格式不对只能丢掉汇率本身。最小失败输入：带合法 exchangeRate 的空目录被拒收。
const v5 = (extra: Record<string, unknown>) => ({
  schemaVersion: MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION,
  accountTier: 'paid',
  models: [],
  ...extra,
});

describe('V5 catalog exchangeRate', () => {
  it('keeps a valid USD→CNY rate as a number with its publication time', () => {
    const result = parseListModelsResponse(v5({
      exchangeRate: { base: 'USD', quote: 'CNY', rate: '6.6699', publishedAt: '2026-11-20T00:00:00Z' },
    }));
    expect(result).toEqual({
      ok: true,
      value: {
        schemaVersion: MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION,
        accountTier: 'paid',
        models: [],
        exchangeRate: { base: 'USD', quote: 'CNY', rate: 6.6699, publishedAt: '2026-11-20T00:00:00Z' },
      },
    });
  });

  it.each([
    ['null', null],
    ['another pair', { base: 'USD', quote: 'EUR', rate: '0.92', publishedAt: '2026-11-20T00:00:00Z' }],
    ['a numeric rate', { base: 'USD', quote: 'CNY', rate: 6.67, publishedAt: '2026-11-20T00:00:00Z' }],
    ['a zero rate', { base: 'USD', quote: 'CNY', rate: '0', publishedAt: '2026-11-20T00:00:00Z' }],
    ['a non-UTC timestamp', { base: 'USD', quote: 'CNY', rate: '6.67', publishedAt: '2026-11-20 08:00' }],
  ])('drops %s without rejecting the catalog', (_label, exchangeRate) => {
    const result = parseListModelsResponse(v5({ exchangeRate }));
    expect(result.ok).toBe(true);
    expect(result.ok && 'exchangeRate' in result.value).toBe(false);
  });

  it('still rejects other unknown top-level fields', () => {
    expect(parseListModelsResponse(v5({ fxRates: {} })).ok).toBe(false);
  });
});
