import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  exec: vi.fn(async () => undefined),
  getCurrentDbClientUserId: vi.fn(() => 'user-1'),
  capacityFile: '',
}));

vi.mock('../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../appSessionState.js')>()),
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => mocks.capacityFile,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../localDb/dailySpend', () => ({
  incrementDailySpend: vi.fn(),
  getTodaySpend: vi.fn(async () => 0),
  localDayKey: () => '2026-07-02',
}));
vi.mock('../localDb/dailyModelUsage', () => ({
  incrementDailyModelUsage: vi.fn(),
}));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ queryOne: mocks.queryOne, exec: mocks.exec, drizzle: {} }),
  getCurrentDbClientUserId: mocks.getCurrentDbClientUserId,
}));

describe('xai subscription snapshot hydration', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.queryOne.mockReset();
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue('user-1');
  });

  it('does not serve a disk snapshot until this process records one', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        planLabel: 'Account A',
        creditUsagePercent: 40,
        accountFingerprint: 'aaaa',
        updatedAt: 1,
      }),
    });

    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toBeNull();

    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: 'Account B',
      creditUsagePercent: 2,
      accountFingerprint: 'bbbb',
      updatedAt: 2,
    });
    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toMatchObject({
      planLabel: 'Account B',
      accountFingerprint: 'bbbb',
    });
  });

  it('does not merge an unsourced first record into a leftover disk snapshot', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        planLabel: 'Account A',
        creditUsagePercent: 40,
        accountFingerprint: 'aaaa',
        updatedAt: 1,
      }),
    });

    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toBeNull();

    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: 'Account B',
      creditUsagePercent: 2,
      accountFingerprint: null,
      updatedAt: 2,
    });
    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toEqual({
      planLabel: 'Account B',
      creditUsagePercent: 2,
      accountFingerprint: null,
      updatedAt: 2,
    });
  });

  it('does not let a later partial record null out cached plan or weekly percent', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);
    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: 'SuperGrok Heavy',
      creditUsagePercent: 2,
      accountFingerprint: 'bbbb',
      updatedAt: 2,
    });
    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: null,
      creditUsagePercent: 5,
      accountFingerprint: 'bbbb',
      updatedAt: 3,
    });
    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toMatchObject({
      planLabel: 'SuperGrok Heavy',
      creditUsagePercent: 5,
      accountFingerprint: 'bbbb',
    });
  });

  it('only reports prepaid balances observed alongside the latest Grok usage', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);
    const now = Date.UTC(2026, 11, 4, 12);
    const weekly = { accountFingerprint: 'bbbb', creditUsagePercent: 20, resetsAt: now / 1000 + 86_400 };
    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      ...weekly, planLabel: 'SuperGrok', prepaidBalance: 12, updatedAt: now - 3_600_000,
    });
    const readings = [
      [{}, null],
      [{ prepaidBalance: null }, null],
      [{ prepaidBalance: 0 }, 0],
      [{ prepaidBalance: 12 }, 12],
      [{ prepaidBalance: null }, null],
      [{}, null],
    ] as const;
    for (const [offset, [balance, expected]] of readings.entries()) {
      const updatedAt = now + offset * 60_000;
      await broadcaster.recordXaiSubscriptionUsageSnapshot({ ...weekly, ...balance, updatedAt });
      await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toMatchObject({
        ...weekly, planLabel: 'SuperGrok', prepaidBalance: expected, updatedAt,
      });
    }
  });

  it('lets a reset to 0% overwrite a previously exhausted weekly percent', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);
    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: 'SuperGrok Heavy',
      creditUsagePercent: 100,
      accountFingerprint: 'bbbb',
      updatedAt: 2,
    });
    await broadcaster.recordXaiSubscriptionUsageSnapshot({
      planLabel: 'SuperGrok Heavy',
      creditUsagePercent: 0,
      accountFingerprint: 'bbbb',
      updatedAt: 3,
    });
    await expect(broadcaster.readXaiSubscriptionUsageSnapshot()).resolves.toMatchObject({
      creditUsagePercent: 0,
      updatedAt: 3,
    });
  });

  it('clears the previous built-in xAI account capacity on disk before observing the next account', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-capacity-clear-'));
    mocks.capacityFile = path.join(dir, 'capacity.json');
    try {
      const broadcaster = await import('../usageBroadcaster');
      const { getSubscriptionCapacityStore, observeXaiCapacityQuota } = await import('../usage/subscriptionCapacityQuota.js');
      const { SubscriptionCapacityStore } = await import('../usage/subscriptionCapacityStore.js');
      const store = getSubscriptionCapacityStore();
      const now = Date.UTC(2026, 11, 4, 12);
      const oldQuota = { updatedAt: now, creditUsagePercent: 10, resetsAt: Math.floor(now / 1000) + 604_800 };
      observeXaiCapacityQuota('xai', oldQuota, now, store);
      expect(store.recordTurn({ accountScopeKey: 'provider:xai', poolKey: 'weekly', usd: 15, tokens: 1_000,
        cacheReadTokens: 0, atMs: now + 100 })).toBe(true);
      observeXaiCapacityQuota('xai', { ...oldQuota, creditUsagePercent: 30, updatedAt: now + 200 }, now + 200, store);
      store.flush();
      expect(store.readEstimate('provider:xai', 'weekly', { nowMs: now + 200 })?.status).toBe('ready');

      await broadcaster.clearXaiSubscriptionUsageSnapshot();
      const reloaded = new SubscriptionCapacityStore(() => mocks.capacityFile, 0);
      expect(reloaded.readPoolRecords('provider:xai')).toEqual([]);
      observeXaiCapacityQuota('xai', { ...oldQuota, creditUsagePercent: 0, updatedAt: now + 300 }, now + 300, reloaded);
      expect(reloaded.readEstimate('provider:xai', 'weekly', { nowMs: now + 300 })).toMatchObject({ status: 'warming', sampleCount: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      mocks.capacityFile = '';
    }
  });
});
