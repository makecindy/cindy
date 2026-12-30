import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  owner: 'cloud:user-a:1',
  dbUser: 'user-a' as string | null,
  boundaryPending: false,
  rows: new Map<string, { snapshot: string; updated_at: number }>(),
  hasDb: true,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  isAppSessionBoundaryPending: () => state.boundaryPending,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientUserId: () => state.dbUser,
  tryGetDbClient: () =>
    state.hasDb
      ? {
          queryOne: async <T,>(_sql: string, params?: unknown[]) => {
            const key = String(params?.[0] ?? '');
            const row = state.rows.get(key);
            return (row ? { snapshot: row.snapshot } : undefined) as T | undefined;
          },
          exec: async (sql: string, params?: unknown[]) => {
            if (sql.includes('DELETE')) {
              state.rows.delete(String(params?.[0] ?? ''));
              return;
            }
            state.rows.set(String(params?.[0] ?? ''), {
              snapshot: String(params?.[1] ?? ''),
              updated_at: Number(params?.[2] ?? 0),
            });
          },
        }
      : null,
}));

import {
  canReadPersistedUsageSnapshots,
  createOrganizationQuotaPersistence,
  createPluginHarnessUsagePersistence,
  flushPersistedUsageSnapshotsForTest,
  readPersistedUsageSnapshot,
  usagePersistenceKey,
  writePersistedUsageSnapshot,
} from '../usageSnapshotPersistenceCore.js';

describe('usageSnapshotPersistenceCore', () => {
  beforeEach(() => {
    state.owner = 'cloud:user-a:1';
    state.dbUser = 'user-a';
    state.boundaryPending = false;
    state.hasDb = true;
    state.rows.clear();
  });

  it('persists and hydrates snapshots and respects TTL expiration', async () => {
    const key = usagePersistenceKey('provider-usage', ['kimi', 'https://api.kimi.com', 'hash-1']);
    let now = 1_700_000_000_000;
    expect(canReadPersistedUsageSnapshots()).toBe(true);
    await writePersistedUsageSnapshot(key, { kind: 'kimi-coding-quota', windows: [] }, { now: () => now });
    await flushPersistedUsageSnapshotsForTest();

    const loaded = await readPersistedUsageSnapshot<{ kind: string }>(key, { now: () => now + 60_000 });
    expect(loaded).toEqual({
      data: { kind: 'kimi-coding-quota', windows: [] },
      savedAt: now,
    });

    const expired = await readPersistedUsageSnapshot<{ kind: string }>(key, {
      now: () => now + 8 * 24 * 60 * 60 * 1000,
    });
    expect(expired).toBeNull();
  });

  it('suppresses writes while held or during an owner boundary transition', async () => {
    const key = usagePersistenceKey('org-quota', ['default']);
    await writePersistedUsageSnapshot(key, { spend: 10 }, { canWrite: () => false });
    await flushPersistedUsageSnapshotsForTest();
    expect(state.rows.size).toBe(0);

    state.boundaryPending = true;
    expect(canReadPersistedUsageSnapshots()).toBe(false);
    await writePersistedUsageSnapshot(key, { spend: 10 });
    await flushPersistedUsageSnapshotsForTest();
    expect(state.rows.size).toBe(0);
  });

  it('deletes persisted snapshot when cleared with null', async () => {
    const persistence = createOrganizationQuotaPersistence();
    const owner = { ownerKey: 'cloud:user-a:1', sourceKey: 'https://models.example.test' };
    const snapshot = {
      spend: 12,
      maxBudget: 100,
      currency: 'USD' as const,
      budgetResetAt: '2026-12-31T00:00:00Z',
      todaySpend: 2,
      dailyLimitEnabled: true,
      fetchedAt: Date.now(),
    };
    await persistence.write(owner, snapshot, () => true);
    await flushPersistedUsageSnapshotsForTest();
    expect(await persistence.read(owner)).toEqual(snapshot);

    await persistence.write(owner, null, () => true);
    await flushPersistedUsageSnapshotsForTest();
    expect(await persistence.read(owner)).toBeNull();
  });

  it('does not serve an organization quota snapshot to a different owner, but restores it for the same owner after a restart', async () => {
    const persistence = createOrganizationQuotaPersistence();
    const sourceKey = 'https://models.example.test';
    const snapshot = {
      spend: 12,
      maxBudget: 100,
      currency: 'USD' as const,
      budgetResetAt: null,
      todaySpend: 2,
      dailyLimitEnabled: false,
      fetchedAt: Date.now(),
    };
    await persistence.write({ ownerKey: 'cloud:user-a:1', sourceKey }, snapshot, () => true);
    await flushPersistedUsageSnapshotsForTest();

    expect(await persistence.read({ ownerKey: 'cloud:user-b:1', sourceKey })).toBeNull();
    expect(await persistence.read({ ownerKey: 'cloud:user-a:7', sourceKey })).toEqual(snapshot);
  });

  it('validates persisted plugin harness usage snapshots on read', async () => {
    const pluginPersistence = createPluginHarnessUsagePersistence();
    const valid = {
      updatedAt: 1_700_000_000_000,
      windows: [{ label: 'Gemini · weekly', remainingPercent: 84, windowMinutes: 10_080 }],
    };
    await pluginPersistence.write('agy:default', valid, () => true);
    await flushPersistedUsageSnapshotsForTest();
    const loaded = await pluginPersistence.read('agy:default');
    expect(loaded?.value.windows?.[0]?.remainingPercent).toBe(84);
  });

  it('saves only the balances of a shortened plugin report, so an older version cannot route on it', async () => {
    const pluginPersistence = createPluginHarnessUsagePersistence();
    const balances = [{ currency: 'USD', amount: '1.50' }];
    await pluginPersistence.write('agy:shortened', {
      updatedAt: 1_700_000_000_000, windows: [{ label: 'Weekly', remainingPercent: 0 }], windowsTruncated: true, balances,
    }, () => true);
    await flushPersistedUsageSnapshotsForTest();
    expect((await pluginPersistence.read('agy:shortened'))?.value).toEqual({ updatedAt: 1_700_000_000_000, balances });
  });
});
