/**
 * Unit value (#13056): verify the personal monthly CLI contract through the
 * reader. Other account-usage tests use a model key, not the CLI console
 * binding. Missing ratio and a reply after account switch must not appear as
 * a valid quota. Personal and team also share a host, so route eligibility must
 * check the originating preset rather than the hostname alone.
 */
import { describe, expect, it, vi } from 'vitest';

import { isBailianPersonalUsageRoute, readBoundBailianPersonalQuota } from '../bailian-personal-usage';

const now = () => Date.UTC(2030, 0, 1);
const nextMonth = Date.UTC(2030, 1, 1);

describe('official Bailian personal quota reader', () => {
  it.each([0, 0.25])('maps a real monthly fraction of %s without a weekly substitute', async (ratio) => {
    const result = await readBoundBailianPersonalQuota({
      bindingRevision: () => 'connection-1',
      readOfficialCli: async () => ({
        hasQuotaData: true,
        per1MonthPercentage: ratio,
        per1MonthResetTime: nextMonth,
        per1WeekPercentage: 0.9,
      }),
      now,
    });
    expect(result).toEqual({ status: 'ready', quota: { usedPercent: ratio * 100, resetsAt: nextMonth } });
  });

  it.each([
    { per1WeekPercentage: 0 },
    { hasQuotaData: false, per1MonthPercentage: 0 },
    { per1MonthPercentage: 2 },
    { per1MonthPercentage: '0' },
    { per1MonthPercentage: 0.5, per1MonthResetTime: now() },
  ])('does not publish invalid or expired monthly data (%j)', async (raw) => {
    await expect(readBoundBailianPersonalQuota({
      bindingRevision: () => 'connection-1', readOfficialCli: async () => raw, now,
    })).resolves.toEqual({ status: 'unavailable' });
  });

  it('does not infer a reset time when the CLI does not have one', async () => {
    await expect(readBoundBailianPersonalQuota({
      bindingRevision: () => 'connection-1',
      readOfficialCli: async () => ({ per1MonthPercentage: 0.5 }),
      now,
    })).resolves.toEqual({ status: 'ready', quota: { usedPercent: 50, resetsAt: null } });
  });

  it('never queries an unbound account and discards a reply after rebind', async () => {
    let revision: string | undefined;
    const readOfficialCli = vi.fn(async (r: string) => {
      expect(r).toBe('connection-1');
      revision = 'connection-2';
      return { per1MonthPercentage: 0, per1MonthResetTime: nextMonth };
    });
    const deps = { bindingRevision: () => revision, readOfficialCli, now };
    await expect(readBoundBailianPersonalQuota(deps)).resolves.toEqual({ status: 'unbound' });
    expect(readOfficialCli).not.toHaveBeenCalled();
    revision = 'connection-1';
    await expect(readBoundBailianPersonalQuota(deps)).resolves.toEqual({ status: 'unbound' });
    expect(readOfficialCli).toHaveBeenCalledTimes(1);
  });

  it('does not propagate a CLI error that might contain private output', async () => {
    await expect(readBoundBailianPersonalQuota({
      bindingRevision: () => 'connection-1',
      readOfficialCli: async () => { throw new Error('example private output'); },
      now,
    })).resolves.toEqual({ status: 'unavailable' });
  });
});


describe('Bailian personal route classification', () => {
  const upstream = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const catalogPresetId = 'aliyun-bailian-token-plan-cn';

  it('accepts a personal preset on its official endpoint', () => {
    expect(isBailianPersonalUsageRoute({ upstream, catalogPresetId })).toBe(true);
  });

  it.each([
    { catalogPresetId: undefined },
    { catalogPresetId: 'aliyun-bailian-token-plan-team-cn' },
    { usagePresetId: 'aliyun-bailian-token-plan-team-cn' },
    { upstream: 'https://example.com/compatible-mode/v1' },
    { upstream: upstream + '?tenant=other' },
    { disabled: true },
  ])('rejects ambiguous or ineligible routes (%j)', (overrides) => {
    expect(isBailianPersonalUsageRoute({ upstream, catalogPresetId, ...overrides })).toBe(false);
  });
});
