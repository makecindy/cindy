import { describe, expect, it } from 'vitest';
import { isQianfanPersonalUsageRoute } from '../../../shared/qianfanPersonalUsage.js';
import { parseQianfanPersonalQuota } from '../qianfan-personal-usage.js';

const now = Date.parse('2026-11-16T12:00:00+08:00');
const plan = {
  resourceStatus: 'Running', effectiveAt: '2026-11-01T09:00:00+08:00',
  expiresAt: '2026-12-01T09:00:00+08:00', billingMode: 'credit',
  usedCredits: '4500.25', totalCredits: '20000.00', usedTokens: 0, totalTokens: 0,
  apiKey: 'test-redaction-placeholder-token',
};
const envelope = (...items: unknown[]) => ({ success: true, result: { items } });

describe('Qianfan personal plan quota', () => {
  it('projects console credits without exposing other response data', () => {
    expect(parseQianfanPersonalQuota(envelope({ ...plan, resourceStatus: 'Released' }, plan), now)).toEqual({
      kind: 'qianfan-personal-quota', unit: 'credits', used: 4500.25, total: 20_000,
      expiresAt: Date.parse(plan.expiresAt), fetchedAt: now,
    });
  });

  it('preserves token-mode values and interprets naive console dates in Beijing time', () => {
    expect(parseQianfanPersonalQuota(envelope({
      ...plan, billingMode: 'token', usedTokens: 0, totalTokens: 42_000_000, expiresAt: '2026-12-01 09:00:00',
    }), now)).toMatchObject({ unit: 'tokens', used: 0, total: 42_000_000, expiresAt: Date.parse(plan.expiresAt) });
  });

  it('does not guess a balance for expired, invalid or ambiguous results', () => {
    for (const result of [
      envelope(), envelope({ ...plan, expiresAt: plan.effectiveAt }), envelope({ ...plan, usedCredits: null }),
      envelope({ ...plan, effectiveAt: plan.expiresAt }), envelope(plan, plan),
      envelope({ ...plan, billingMode: 'unknown' }), envelope({ ...plan, usedCredits: '21000' }),
    ]) expect(parseQianfanPersonalQuota(result, now)).toBeNull();
  });

  it('restricts readout to official personal plan inference routes', () => {
    for (const base of ['v2', 'anthropic']) {
      expect(isQianfanPersonalUsageRoute({ upstream: `https://qianfan.baidubce.com/${base}/tokenplan/personal` })).toBe(true);
    }
    for (const upstream of [
      'https://qianfan.baidubce.com/v2', 'https://qianfan.baidubce.com/v2/tokenplan/team',
      'https://qianfan.baidubce.com/v2/coding', 'https://proxy.example/v2/tokenplan/personal',
      'https://qianfan.baidubce.com/v2/tokenplan/personal?proxy=true',
    ]) expect(isQianfanPersonalUsageRoute({ upstream })).toBe(false);
  });
});
