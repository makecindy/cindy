import { describe, expect, it } from 'vitest';
import { isBailianCodingUsageRoute, limitingBailianCodingWindow, parseBailianCodingUsage } from '../bailianCodingUsage';

const now = 1_785_900_000_000;
const officialCliSample = {
  instanceType: 'pro',
  per5Hour: { usedQuota: 38, totalQuota: 100, percentage: 0.38, resetTime: 1_786_000_000_000 },
  perWeek: { usedQuota: 500, totalQuota: 1000, percentage: 0.5, resetTime: 1_786_100_000_000 },
  perBillMonth: { usedQuota: 950, totalQuota: 1000, percentage: 0.95, resetTime: 1_786_200_000_000 },
};

describe('Bailian Coding Plan quota', () => {
  it('summarizes the tightest current cap, including a depleted five-hour window', () => {
    const snapshot = parseBailianCodingUsage({
      ...officialCliSample,
      per5Hour: { ...officialCliSample.per5Hour, usedQuota: 100 },
    }, now);
    expect(limitingBailianCodingWindow(snapshot, now)).toMatchObject({ id: 'per5Hour', remaining: 0 });
    expect(limitingBailianCodingWindow(snapshot, officialCliSample.per5Hour.resetTime))
      .toMatchObject({ id: 'perBillMonth', remaining: 50 });
    expect(limitingBailianCodingWindow(snapshot, officialCliSample.perBillMonth.resetTime)).toBeUndefined();
  });
  it('projects the official CLI fixture as remaining units and reset times', () => {
    expect(parseBailianCodingUsage(officialCliSample, now)).toEqual({
      kind: 'bailian-coding-quota', level: 'pro', fetchedAt: now,
      windows: [
        { id: 'per5Hour', remaining: 62, total: 100, resetsAt: 1_786_000_000_000 },
        { id: 'perWeek', remaining: 500, total: 1000, resetsAt: 1_786_100_000_000 },
        { id: 'perBillMonth', remaining: 50, total: 1000, resetsAt: 1_786_200_000_000 },
      ],
    });
  });
  it('does not show expired, incomplete, or unrelated quota data', () => {
    expect(parseBailianCodingUsage({
      per5Hour: officialCliSample.per5Hour,
      perWeek: { usedQuota: 12, totalQuota: 0 },
      perBillMonth: { percentage: 0.5 },
    }, 1_786_000_000_000)).toBeUndefined();
    expect(parseBailianCodingUsage({ hasQuotaData: true, usedPercent: 0 }, now)).toBeUndefined();
    expect(parseBailianCodingUsage({}, now)).toBeUndefined();
  });
  it('only claims the Coding Plan preset at official inference endpoints', () => {
    const upstream = 'https://coding.dashscope.aliyuncs.com/v1';
    const catalogPresetId = 'aliyun-bailian-coding';
    expect(isBailianCodingUsageRoute({ upstream, catalogPresetId })).toBe(true);
    expect(isBailianCodingUsageRoute({ upstream, catalogPresetId: 'aliyun-bailian-token-plan-cn' })).toBe(false);
    expect(isBailianCodingUsageRoute({ upstream: upstream + '?x=1', catalogPresetId })).toBe(false);
    expect(isBailianCodingUsageRoute({ upstream: 'https://example.com/v1', catalogPresetId })).toBe(false);
  });
});
