import { describe, expect, it } from 'vitest';
import {
  autoUsageCandidateWeight,
  buildAutoUsageProfile,
  createAutoUsageProfileStore,
  projectedQuotaWastePercent,
  type AutoUsageSample,
} from '../autoUsageProfile.js';

const DAY = 86_400_000;
const NOW = new Date(2026, 6, 18, 12).getTime();
const candidate = { providerId: 'account-pool', model: 'model' };
const quota = { windowMs: DAY * 7, usedPercent: 60, resetAtMs: NOW + DAY * 2 };

function history(origin: AutoUsageSample['origin'], recentTokens: number): AutoUsageSample[] {
  return Array.from({ length: 14 }, (_, i) => ({
    ...candidate, origin, atMs: NOW - (i + 1) * DAY, tokens: i < 3 ? recentTokens : 10_000,
  }));
}

describe('automatic routing usage signals', () => {
  it('never turns automatic commits, background demand or unattributed sessions into a preference', async () => {
    const samples = [...history('auto', 500_000), ...history('background', 500_000), ...history(undefined, 500_000)];
    const store = createAutoUsageProfileStore({ scope: () => 'scope', now: () => NOW, readSamples: async () => samples });
    await store.readForPreview();
    store.recordPick(candidate);
    expect(autoUsageCandidateWeight(store.peek(), candidate)).toBe(0);
    expect(store.peek()?.modelPriorities).toEqual({ model: 1 });
    samples.push({ ...candidate, origin: 'manual', atMs: NOW });
    const updated = await store.readForPreview();
    expect(autoUsageCandidateWeight(updated, candidate)).toBe(1);
    expect(autoUsageCandidateWeight(updated, { ...candidate, agentDeviceId: 'remote' })).toBe(0);
  });

  it('includes automation in consumption trends without inferring personal working hours', () => {
    const low = buildAutoUsageProfile(history('background', 500), NOW);
    const steady = buildAutoUsageProfile(history('auto', 10_000), NOW);
    const high = buildAutoUsageProfile(history('auto', 900_000), NOW);
    expect(low.activeDays).toBe(0);
    expect(low.modelPriorities).toEqual({});
    expect(projectedQuotaWastePercent(low, candidate, quota, NOW)).toBeCloseTo(22);
    expect(projectedQuotaWastePercent(steady, candidate, quota, NOW)).toBeCloseTo(16);
    expect(projectedQuotaWastePercent(high, candidate, quota, NOW)).toBeCloseTo(10);
    expect(projectedQuotaWastePercent(high, candidate, { ...quota, usedPercent: 90 }, NOW)).toBe(0);
  });

  it('does not project incomplete consumption history, expired windows or another device', () => {
    const samples = history('auto', 3_000);
    const profile = buildAutoUsageProfile(samples, NOW);
    const sparse = buildAutoUsageProfile(samples.slice(0, 3), NOW);
    expect(projectedQuotaWastePercent(sparse, candidate, quota, NOW)).toBeNull();
    expect(projectedQuotaWastePercent(profile, { ...candidate, agentDeviceId: 'remote' }, quota, NOW)).toBeNull();
    expect(projectedQuotaWastePercent(profile, candidate, { ...quota, resetAtMs: NOW }, NOW)).toBeNull();
    expect(projectedQuotaWastePercent(profile, candidate, { ...quota, resetAtMs: NOW + 6.5 * DAY }, NOW)).toBeNull();
  });
});
