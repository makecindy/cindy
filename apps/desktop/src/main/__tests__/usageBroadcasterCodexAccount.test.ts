import type { ProviderView } from '@cindy/model-providers';
import { codexSource } from '../menubar/collect.js';
import { projectProviderAccountUsage } from '../quota-overview/providerAccountUsage.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
let testOwner = 0;
function legacyProjection(value: Record<string, any>) { return value.legacySnapshot ?? value; }

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  pool: vi.fn((): { accounts: { id: string }[] } | null => null),
  exec: vi.fn(async (_sql?: string, _params?: unknown[]) => undefined),
  getCurrentDbClientUserId: vi.fn(() => 'user-1'),
  legacyCurrentUserId: vi.fn(() => null),
  broadcasts: [] as unknown[],
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        send: (_channel: string, payload: unknown) => { mocks.broadcasts.push(payload); },
      },
    }],
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  activeOwnerScopeKey: () => mocks.getCurrentDbClientUserId() ?? '',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../subscription-accounts/store.js', () => ({ readLegacyCodexAccountId: () => undefined, readPool: mocks.pool }));
vi.mock('../localDb/dailySpend', () => ({
  incrementDailySpend: vi.fn(),
  getTodaySpend: vi.fn(async () => 0),
  localDayKey: () => '2026-07-24',
}));
vi.mock('../localDb/dailyModelUsage', () => ({
  incrementDailyModelUsage: vi.fn(),
}));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ queryOne: mocks.queryOne, exec: mocks.exec, drizzle: {} }),
  getCurrentDbClientUserId: mocks.getCurrentDbClientUserId,
}));
vi.mock('../localDb/index', () => ({
  getCurrentUserId: mocks.legacyCurrentUserId,
}));

const APP_SERVER_SNAPSHOT = {
  limitId: 'codex',
  primary: { usedPercent: 82, windowMinutes: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 55, windowMinutes: 10_080, resetsAt: 1_800_400_000 },
  source: 'codex-app-server',
  updatedAt: 1,
  accountId: 'acc-1',
};

const WEB_SNAPSHOT = {
  primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: 1_800_700_000 },
  secondary: null,
  planType: 'pro',
  source: 'openai-web',
  updatedAt: 2,
  accountId: 'acc-1',
};

describe('codex account usage source slots', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.legacyCurrentUserId.mockReturnValue(null);
    mocks.broadcasts.length = 0;
  });

  it('counts cache writes once in today usage and accepts older done events', async () => {
    const broadcaster = await import('../usageBroadcaster');
    broadcaster.recordCodexTurnUsage({ promptTokens: 100, completionTokens: 20,
      reasoningTokens: 5, cachedTokens: 10, cacheCreationTokens: 50 });
    broadcaster.recordCodexTurnUsage({ promptTokens: 10, completionTokens: 2, cachedTokens: 1 });
    expect(await broadcaster.readAgentTodayUsage('codex')).toMatchObject({
      totalTokens: 193, promptTokens: 110, completionTokens: 22,
      reasoningTokens: 5, cachedTokens: 11, cacheCreationTokens: 50,
    });
  });

  it('keeps app-server windows when a WHAM snapshot arrives (no cross-source overwrite)', async () => {
    const broadcaster = await import('../usageBroadcaster');

    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(WEB_SNAPSHOT);

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.secondary?.usedPercent).toBe(55);
    expect(payload?.source).toBe('codex-app-server');
    expect(payload?.webSnapshot?.primary?.usedPercent).toBe(0);
    expect(payload?.webSnapshot?.source).toBe('openai-web');
  });

  it('isolates provider snapshots, persistent keys, and clearing', async () => {
    const usage = await import('../usageBroadcaster');
    await usage.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await usage.recordCodexAccountUsageSnapshot({ ...APP_SERVER_SNAPSHOT,
      accountId: 'acc-2', primary: { usedPercent: 13 } }, 'openai-second');
    expect((await usage.readCodexAccountUsageSnapshot())?.primary?.usedPercent).toBe(82);
    expect((await usage.readCodexAccountUsageSnapshot('openai-second'))?.primary?.usedPercent).toBe(13);
    expect(mocks.exec.mock.calls.some((call) => (call as unknown[])[1] instanceof Array
      && ((call as unknown[])[1] as unknown[])[0] === 'codex:openai-second')).toBe(true);
    expect(mocks.broadcasts.at(-1)).toMatchObject({ providerId: 'openai-second', snapshot: { accountId: 'acc-2' } });
    await usage.clearCodexAccountUsageSnapshot('openai-second');
    expect(await usage.readCodexAccountUsageSnapshot('openai-second')).toBeNull();
    expect((await usage.readCodexAccountUsageSnapshot())?.accountId).toBe('acc-1');
  });

  it('delivers a delayed read to its original provider after another account completes', async () => {
    let resume!: (row: null) => void;
    const usage = await import('../usageBroadcaster');
    mocks.queryOne.mockReturnValueOnce(new Promise(done => { resume = done; }));
    const first = usage.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT, 'openai-first');
    await vi.waitFor(() => expect(mocks.queryOne).toHaveBeenCalled());
    await usage.recordCodexAccountUsageSnapshot({ ...WEB_SNAPSHOT, accountId: 'acc-2' }, 'openai-second');
    resume(null);
    await first;
    expect(mocks.broadcasts).toMatchObject([
      { providerId: 'openai-second', snapshot: { accountId: 'acc-2' } },
      { providerId: 'openai-first', snapshot: { accountId: 'acc-1' } },
    ]);
    expect((await usage.readCodexAccountUsageSnapshot('openai-first'))?.accountId).toBe('acc-1');
    expect((await usage.readCodexAccountUsageSnapshot('openai-second'))?.accountId).toBe('acc-2');
  });

  it('does not revive a cleared provider with a late hydration', async () => {
    let resolve!: (value: { snapshot: string }) => void;
    mocks.queryOne.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const usage = await import('../usageBroadcaster');
    const pending = usage.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT, 'openai-second');
    await usage.clearCodexAccountUsageSnapshot('openai-second');
    resolve({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });
    await pending;
    expect(await usage.readCodexAccountUsageSnapshot('openai-second')).toBeNull();
    expect(mocks.broadcasts).toEqual([{ providerId: 'openai-second', snapshot: null }]);
  });

  it('keeps the web slot intact when app-server events arrive afterwards', async () => {
    const broadcaster = await import('../usageBroadcaster');

    await broadcaster.recordCodexAccountUsageSnapshot(WEB_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.webSnapshot?.primary?.usedPercent).toBe(0);
  });

  it('hydrates a legacy single-snapshot row into the slot matching its source', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({ ...WEB_SNAPSHOT, limitId: 'codex_bengalfox' }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.primary).toBeUndefined();
    expect(payload?.webSnapshot?.limitId).toBe('codex_bengalfox');
    expect(payload?.accountId).toBe('acc-1');
  });

  it('rejects a corrupted array webSnapshot on hydration (与 renderer 守卫同口径)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({ ...APP_SERVER_SNAPSHOT, webSnapshot: [] }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.webSnapshot ?? null).toBeNull();
  });

  it('hydrates a legacy app-server row into the top-level slot', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.webSnapshot ?? null).toBeNull();
  });

  it('round-trips the combined payload through persistence', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(WEB_SNAPSHOT);
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persistedJson = lastExecParams[1] as string;

    // reset-modules: restore persisted quota after a simulated process restart.
    vi.resetModules();
    const rehydrated = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: persistedJson });
    const payload = await rehydrated.readCodexAccountUsageSnapshot();
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.webSnapshot?.primary?.usedPercent).toBe(0);
  });

  it('clear wipes both slots', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(WEB_SNAPSHOT);
    await broadcaster.clearCodexAccountUsageSnapshot();
    expect(await broadcaster.readCodexAccountUsageSnapshot()).toBeNull();
  });
});

describe('codex app-server limit buckets', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  const SPARK_BUCKET = {
    limitId: 'codex_bengalfox',
    limitName: 'GPT-5.3-Codex-Spark',
    primary: { usedPercent: 0, windowDurationMins: 10_080, resetsAt: 1_785_548_762, windowMinutes: 10_080 },
    secondary: null,
    source: 'codex-app-server',
  };

  it('keeps different limit buckets isolated instead of overwriting each other', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(SPARK_BUCKET);

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.limitId).toBe('codex_bengalfox');
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(82);
    expect(payload?.appServerBuckets?.codex?.secondary?.usedPercent).toBe(55);
    expect(payload?.appServerBuckets?.codex_bengalfox?.primary?.usedPercent).toBe(0);
    expect(payload?.appServerBuckets?.codex_bengalfox?.secondary ?? null).toBeNull();
  });

  it('merges repeated updates within the same bucket', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot({
      ...APP_SERVER_SNAPSHOT,
      primary: { usedPercent: 91, windowMinutes: 300, resetsAt: 1_800_000_000 },
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex']);
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(91);
  });

  it('keeps the sibling window when a sparse update only carries one window', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: { usedPercent: 91, windowMinutes: 300, resetsAt: 1_800_000_000 },
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(91);
    expect(payload?.appServerBuckets?.codex?.secondary?.usedPercent).toBe(55);
  });

  async function projectedUsage(now: number) {
    const broadcaster = await import('../usageBroadcaster');
    const provider = { id: 'openai', name: 'OpenAI', auth: { method: 'oauth' } } as ProviderView;
    const payload = await broadcaster.readCodexQuotaSnapshot();
    return projectProviderAccountUsage([codexSource(provider, payload, now)], provider.id, now).accounts[0];
  }

  it('keeps observation times out of legacy Codex reads and broadcasts', async () => {
    const broadcaster = await import('../usageBroadcaster');
    const credits = { hasCredits: true, unlimited: false, balance: '5' };
    const secondary = { usedPercent: 22, windowMinutes: 10080 };
    await broadcaster.recordCodexAccountUsageSnapshot({ limitId: 'codex', credits, secondary, updatedAt: 11 });
    await broadcaster.recordCodexAccountUsageSnapshot({ primary: { usedPercent: 8 }, updatedAt: 22 });
    expect((await broadcaster.readCodexQuotaSnapshot())?.appServerBuckets?.codex).toMatchObject({
      secondary: { observedAtMs: 11 }, credits: { observedAtMs: 11 },
    });
    const stored = JSON.parse(String(mocks.exec.mock.calls.at(-1)?.[1]?.[1]));
    expect(legacyProjection(stored).appServerBuckets.codex.secondary.observedAtMs).toBe(11);
    const legacy = await broadcaster.readCodexAccountUsageSnapshot();
    expect(legacy?.secondary).toEqual(secondary);
    expect(legacy?.appServerBuckets?.codex?.credits).toEqual(credits);
    expect(broadcaster.peekCodexAccountUsageSnapshot()).toEqual(legacy);
    expect(mocks.broadcasts.at(-1)).toEqual(legacy);
  });

  it.each([180_000, null])('does not refresh retained Codex windows after partial updates (age: %s)', async age => {
    const broadcaster = await import('../usageBroadcaster');
    const now = Date.now();
    const primary = { usedPercent: 20, windowMinutes: 300, resetsAt: Math.floor(now / 1000) + 600 };
    const secondary = { usedPercent: 45, windowMinutes: 10080, resetsAt: primary.resetsAt + 300 };
    await broadcaster.recordCodexAccountUsageSnapshot({ primary, secondary, updatedAt: age === null ? null : now - age });
    await broadcaster.recordCodexAccountUsageSnapshot({ primary, updatedAt: now - 1 });
    await broadcaster.recordCodexAccountUsageSnapshot({ primary, updatedAt: now });
    expect(await projectedUsage(now)).toMatchObject({
      status: 'stale', windows: [{ usedPercent: 20 }, { usedPercent: 45 }],
    });
    await broadcaster.recordCodexAccountUsageSnapshot({ secondary, updatedAt: now });
    expect(await projectedUsage(now)).toMatchObject({ status: 'available', updatedAtMs: now });
  });

  it('keeps retained credit balances stale until the amount is observed again', async () => {
    const broadcaster = await import('../usageBroadcaster');
    const now = Date.now();
    const credits = { hasCredits: true, unlimited: false, balance: '12' };
    await broadcaster.recordCodexAccountUsageSnapshot({ credits, updatedAt: now - 180_000 });
    await broadcaster.recordCodexAccountUsageSnapshot({ primary: { usedPercent: 5 }, updatedAt: now });
    await broadcaster.recordCodexAccountUsageSnapshot({ credits: { ...credits, balance: null }, updatedAt: now });
    expect(await projectedUsage(now)).toMatchObject({ status: 'stale', credits: 12 });
    await broadcaster.recordCodexAccountUsageSnapshot({ credits, updatedAt: now });
    expect(await projectedUsage(now)).toMatchObject({ status: 'available', credits: 12 });
  });

  it('clears an explicitly null window while preserving an omitted sibling', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: null,
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex?.primary ?? null).toBeNull();
    expect(payload?.appServerBuckets?.codex?.secondary?.usedPercent).toBe(55);
  });

  it('hydrates a pre-bucket persisted row into its matching bucket', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({ ...SPARK_BUCKET, webSnapshot: null }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex_bengalfox?.limitName).toBe('GPT-5.3-Codex-Spark');
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex_bengalfox']);
  });

  it('round-trips the bucket table through persistence', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    await broadcaster.recordCodexAccountUsageSnapshot(SPARK_BUCKET);
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persistedJson = lastExecParams[1] as string;

    // reset-modules: restore persisted quota after a simulated process restart.
    vi.resetModules();
    const rehydrated = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: persistedJson });
    const payload = await rehydrated.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(82);
    expect(payload?.appServerBuckets?.codex_bengalfox?.primary?.usedPercent).toBe(0);
  });

  it('drops malformed bucket entries on hydration', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        ...APP_SERVER_SNAPSHOT,
        webSnapshot: null,
        appServerBuckets: { codex: APP_SERVER_SNAPSHOT, broken: [], alsoBroken: 'nope' },
      }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex']);
  });
});

describe('codex bucket edge cases (review follow-up)', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  const BUCKET_A = {
    limitId: 'codex',
    primary: { usedPercent: 40, windowMinutes: 300, resetsAt: 1_800_000_000 },
    source: 'codex-app-server',
  };
  const BUCKET_B = {
    limitId: 'codex_bengalfox',
    limitName: 'GPT-5.3-Codex-Spark',
    primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: 1_785_548_762 },
    source: 'codex-app-server',
  };

  it('restores the latest bucket after A → B → A across a restart', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(BUCKET_A);
    await broadcaster.recordCodexAccountUsageSnapshot(BUCKET_B);
    await broadcaster.recordCodexAccountUsageSnapshot({
      ...BUCKET_A,
      primary: { usedPercent: 58, windowMinutes: 300, resetsAt: 1_800_000_000 },
    });
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persistedJson = lastExecParams[1] as string;

    // reset-modules: restore persisted quota after a simulated process restart.
    vi.resetModules();
    const rehydrated = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: persistedJson });
    const payload = await rehydrated.readCodexAccountUsageSnapshot();
    expect(payload?.limitId).toBe('codex');
    expect(payload?.primary?.usedPercent).toBe(58);
  });

  it('never uses prototype-polluting limitIds as bucket keys', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot({
      ...BUCKET_A,
      limitId: '__proto__',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['__default__']);
    expect(({} as Record<string, unknown>).primary).toBeUndefined();
  });

  it('drops prototype-polluting keys when hydrating a bucket table', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        ...BUCKET_A,
        webSnapshot: null,
        appServerBuckets: { codex: BUCKET_A, __proto__: BUCKET_B },
      }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex']);
  });

  it('re-seeds the latest bucket when a persisted row references a missing key', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        ...BUCKET_A,
        webSnapshot: null,
        appServerBuckets: { __default__: { ...BUCKET_B, limitId: undefined } },
      }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.limitId).toBe('codex');
    expect(payload?.primary?.usedPercent).toBe(40);
    expect(Object.keys(payload?.appServerBuckets ?? {}).sort()).toEqual(['__default__', 'codex']);
  });

  it('keeps hydration safe when the missing latest key is prototype-polluting', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        ...BUCKET_A,
        limitId: '__proto__',
        webSnapshot: null,
        appServerBuckets: {},
      }),
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['__default__']);
    expect(({} as Record<string, unknown>).primary).toBeUndefined();
  });
});

describe('codex stale bucket pruning', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  it('prunes buckets whose windows expired long ago, keeping the latest one', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex_bengalfox',
      limitName: 'GPT-5.3-Codex-Spark',
      primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: 1_600_000_000 },
      source: 'codex-app-server',
    });
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: { usedPercent: 51, windowMinutes: 300, resetsAt: 4_100_000_000 },
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex']);
  });

  it('never prunes the latest bucket even if its window looks expired', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: { usedPercent: 51, windowMinutes: 300, resetsAt: 1_600_000_000 },
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex']);
  });
});

describe('empty snapshot must not clobber the persisted row', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  const NULL_SPARSE_EVENT = {
    limitId: 'codex',
    limitName: null,
    primary: null,
    secondary: null,
    credits: null,
    planType: null,
    rateLimitReachedType: null,
    source: 'codex-app-server',
  };

  it('skips persistence when hydration failed', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValue(new Error('db busy'));

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);

    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('retries hydration after a transient read failure instead of giving up', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValueOnce(new Error('db busy'));

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });
    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: { usedPercent: 91, windowMinutes: 300, resetsAt: 1_800_000_000 },
      source: 'codex-app-server',
    });

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.primary?.usedPercent).toBe(91);
  });

  it('keeps snapshots received while hydration was failing', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValueOnce(new Error('db busy'));

    await broadcaster.recordCodexAccountUsageSnapshot({
      limitId: 'codex',
      primary: { usedPercent: 91, windowMinutes: 300, resetsAt: 1_800_000_000 },
      source: 'codex-app-server',
    });
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });
    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(91);

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.primary?.usedPercent).toBe(91);
  });

  it('merges a sparse bucket received while hydration was failing field by field', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValueOnce(new Error('db busy'));

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });
    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(payload?.appServerBuckets?.codex?.primary?.usedPercent).toBe(82);
    expect(payload?.appServerBuckets?.codex?.secondary?.usedPercent).toBe(55);

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.primary?.usedPercent).toBe(82);
  });

  it('reads the database once the owner becomes available', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.getCurrentDbClientUserId.mockReturnValue(null as unknown as string);

    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    expect(mocks.queryOne).not.toHaveBeenCalled();
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.queryOne.mockResolvedValue(null);
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);

    expect(mocks.queryOne).toHaveBeenCalled();
    expect(mocks.exec).toHaveBeenCalled();
  });

  it('hydrates through the current DbClient after the legacy database is closed', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.legacyCurrentUserId.mockReturnValue(null);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();

    expect(mocks.queryOne).toHaveBeenCalledWith(
      'SELECT snapshot FROM account_usage_snapshots WHERE agent_kind = ?',
      ['codex:default'],
    );
    expect(payload?.primary?.usedPercent).toBe(82);
    expect(payload?.secondary?.usedPercent).toBe(55);
  });

  it('skips persistence when the owner is not initialized yet', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.getCurrentDbClientUserId.mockReturnValue(null as unknown as string);

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);

    expect(mocks.exec).not.toHaveBeenCalled();
  });

  const CREDITS_DEPLETED_EVENT = {
    limitId: 'codex',
    primary: null,
    secondary: null,
    rateLimitReachedType: 'credits_depleted',
    source: 'codex-app-server',
  };

  it('persists an authoritative rate-limit-reached marker even without windows', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });

    await broadcaster.recordCodexAccountUsageSnapshot(CREDITS_DEPLETED_EVENT);

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.rateLimitReachedType).toBe('credits_depleted');
  });

  it('persists a reached marker on a cold but readable database', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordCodexAccountUsageSnapshot(CREDITS_DEPLETED_EVENT);

    expect(mocks.exec).toHaveBeenCalled();
  });

  it('still persists windowless events merged onto hydrated windows (regression guard)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.primary?.usedPercent).toBe(82);
    expect(persisted.secondary?.usedPercent).toBe(55);
  });

  it('persists a legitimate clear that removes a previously reached marker', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({ ...CREDITS_DEPLETED_EVENT, webSnapshot: null }),
    });

    await broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.rateLimitReachedType ?? null).toBeNull();
  });

  it('persists a web snapshot carrying only plan and credits', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordCodexAccountUsageSnapshot({
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      planType: 'prolite',
      source: 'openai-web',
      accountId: 'acc-1',
    });

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.webSnapshot?.planType).toBe('prolite');
    expect(persisted.webSnapshot?.credits?.balance).toBe('12.50');
  });

  it('never broadcasts an empty snapshot while hydration is still in flight', async () => {
    const broadcaster = await import('../usageBroadcaster');
    let resolveRead!: (value: { snapshot: string } | null) => void;
    mocks.queryOne.mockReturnValue(new Promise((res) => { resolveRead = res; }));

    const first = broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    const second = broadcaster.recordCodexAccountUsageSnapshot(NULL_SPARSE_EVENT);
    resolveRead({ snapshot: JSON.stringify(APP_SERVER_SNAPSHOT) });
    await Promise.all([first, second]);

    expect(mocks.broadcasts.length).toBeGreaterThan(0);
    for (const payload of mocks.broadcasts as Array<{ primary?: { usedPercent?: number } | null }>) {
      expect(payload?.primary?.usedPercent).toBe(82);
    }
    const current = await broadcaster.readCodexAccountUsageSnapshot();
    expect(current?.secondary?.usedPercent).toBe(55);
  });
});

describe('sparse rate-limit updates without a limitId', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  const SPARK = {
    limitId: 'codex_bengalfox',
    limitName: 'GPT-5.3-Codex-Spark',
    primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: 4_100_000_000 },
    source: 'codex-app-server',
  };

  it('merges an id-less sparse update into the most recent bucket, not the default one', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot(SPARK);
    await broadcaster.recordCodexAccountUsageSnapshot({
      primary: { usedPercent: 14, windowMinutes: 10_080, resetsAt: 4_100_000_000 },
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['codex_bengalfox']);
    expect(payload?.appServerBuckets?.codex_bengalfox?.primary?.usedPercent).toBe(14);
    expect(payload?.appServerBuckets?.codex_bengalfox?.limitName).toBe('GPT-5.3-Codex-Spark');
  });

  it('falls back to the default bucket when nothing has been observed yet', async () => {
    const broadcaster = await import('../usageBroadcaster');
    await broadcaster.recordCodexAccountUsageSnapshot({
      primary: { usedPercent: 9, windowMinutes: 300, resetsAt: 4_100_000_000 },
      source: 'codex-app-server',
    });

    const payload = await broadcaster.readCodexAccountUsageSnapshot();
    expect(Object.keys(payload?.appServerBuckets ?? {})).toEqual(['__default__']);
  });
});

it('does not revive a removed CLI-origin account through legacy quota events', async () => {
  const broadcaster = await import('../usageBroadcaster');
  mocks.getCurrentDbClientUserId.mockReturnValue('removed-account-owner');
  mocks.queryOne.mockResolvedValue(null);
  mocks.pool.mockReturnValue({ accounts: [{ id: 'second' }] });
  mocks.exec.mockClear();
  try {
    await broadcaster.recordCodexAccountUsageSnapshot({ primary: { usedPercent: 42 }, fiveHour: { utilization: 42 }, updatedAt: 1 });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(await broadcaster.readCodexAccountUsageSnapshot()).toBeNull();
  } finally { mocks.pool.mockReturnValue(null); }
});

it('preserves the verified pool row when a legacy reader updates or clears its quota', async () => {
  const rows = new Map<string, string>();
  mocks.getCurrentDbClientUserId.mockReturnValue('mixed-quota-writers');
  mocks.pool.mockReturnValue({ accounts: [{ id: 'default' }] });
  mocks.queryOne.mockImplementation(async (_sql, [key]) => rows.has(key) ? { snapshot: rows.get(key) } : null);
  mocks.exec.mockImplementation(async (_sql, params) => { const [key, value] = params!; rows.set(String(key), String(value)); });
  const storage = await import('../usage/accountUsageStorage.js');
  const broadcaster = await import('../usageBroadcaster');
  const verified = { accountFingerprint: 'same-verified-workspace', planType: 'plus',
    appServerBuckets: { codex: { primary: { usedPercent: 12 }, updatedAt: Date.now() } }, webSnapshot: null };
  try {
    await storage.writeStoredAccountUsage('openai', 'default', verified);
    await broadcaster.recordCodexAccountUsageSnapshot(APP_SERVER_SNAPSHOT);
    expect(await storage.readStoredAccountUsage('openai', 'default')).toEqual(verified);
    expect((await broadcaster.readCodexAccountUsageSnapshot())?.primary?.usedPercent).toBe(82);
    await broadcaster.clearCodexAccountUsageSnapshot();
    expect(await storage.readStoredAccountUsage('openai', 'default')).toEqual(verified);
    expect(await broadcaster.readCodexAccountUsageSnapshot()).toBeNull();
    expect([...rows.keys()]).toEqual(['codex:default']);
  } finally { mocks.pool.mockReturnValue(null); }
});

describe('records written with a login marker', () => {
  const stored = () => legacyProjection(JSON.parse((mocks.exec.mock.calls.at(-1)![1] as string[])[1]));
  const hydrate = (snapshot: object) => mocks.queryOne.mockResolvedValue({ snapshot: JSON.stringify({ legacySnapshot: snapshot }) });
  const marked = { ...APP_SERVER_SNAPSHOT, webSnapshot: null, appServerBuckets: { codex: APP_SERVER_SNAPSHOT }, accountFingerprint: 'login-a' };
  const writer = (fingerprint?: string, isCurrent = () => true) => ({ ...(fingerprint ? { fingerprint } : {}), isCurrent });

  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset().mockResolvedValue(null);
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`marked-owner-${++testOwner}`);
    mocks.broadcasts.length = 0;
  });

  it('keeps merging as before on the desktop, without passing the marker on or vouching for it', async () => {
    hydrate(marked);
    const usage = await import('../usageBroadcaster');
    expect(await usage.readCodexAccountUsageSnapshot()).not.toHaveProperty('accountFingerprint');
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'codex', primary: { usedPercent: 90 }, source: 'codex-app-server' });
    expect(stored()).toMatchObject({ primary: { usedPercent: 90 }, secondary: { usedPercent: 55 } });
    expect(JSON.stringify([stored(), mocks.broadcasts])).not.toContain('login-a');
  });

  it('retains private quota times only for the matching login', async () => {
    const usage = await import('../usageBroadcaster');
    const credits = { hasCredits: true, unlimited: false, balance: '5' };
    const secondary = { usedPercent: 22, windowMinutes: 10080 };
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'codex', credits, secondary, updatedAt: 11 }, undefined, writer('login-a'));
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'codex', primary: { usedPercent: 8 }, updatedAt: 22 }, undefined, writer('login-a'));
    const retained = { credits: { observedAtMs: 11 }, secondary: { observedAtMs: 11 } };
    expect(stored()).toMatchObject({ accountFingerprint: 'login-a', ...retained });
    expect(await usage.readAttributedCodexAccountUsage(undefined, 'quota')).toMatchObject({ fingerprint: 'login-a', snapshot: retained });
    expect(JSON.stringify([mocks.broadcasts, await usage.readCodexAccountUsageSnapshot()])).not.toMatch(/login-a|observedAtMs/);
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'codex', primary: { usedPercent: 5 }, updatedAt: 33 }, undefined, writer('login-b'));
    const next = await usage.readAttributedCodexAccountUsage(undefined, 'quota');
    expect(next).toMatchObject({ fingerprint: 'login-b', snapshot: { primary: { usedPercent: 5 } } });
    expect(next?.snapshot.secondary).toBeFalsy();
    expect(next?.snapshot.credits).toBeFalsy();
    expect(JSON.stringify(stored())).not.toContain('login-a');
  });

  it('adds up limits of the same login and replaces everything else', async () => {
    hydrate(marked);
    const usage = await import('../usageBroadcaster');
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'other', primary: { usedPercent: 7 } }, undefined, writer('login-a'));
    expect(stored().accountFingerprint).toBe('login-a');
    expect(Object.keys(stored().appServerBuckets).sort()).toEqual(['codex', 'other']);
    for (const next of ['login-b', undefined]) {
      await usage.recordCodexAccountUsageSnapshot({ limitId: 'other', primary: { usedPercent: 3 } }, undefined, writer(next));
      expect(stored().accountFingerprint).toBe(next);
      expect(Object.keys(stored().appServerBuckets)).toEqual(['other']);
    }
    await usage.recordCodexAccountUsageSnapshot(WEB_SNAPSHOT);
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'other', primary: { usedPercent: 4 } }, undefined, writer('login-b'));
    expect(stored().webSnapshot).toBeNull();
    expect(JSON.stringify(mocks.broadcasts)).not.toContain('login-');
  });

  it('does not add an older login back when the first read of the file had failed', async () => {
    mocks.queryOne.mockRejectedValueOnce(new Error('busy'));
    const usage = await import('../usageBroadcaster');
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'other', primary: { usedPercent: 3 } }, undefined, writer('login-b'));
    hydrate(marked);
    expect(Object.keys((await usage.readCodexAccountUsageSnapshot())!.appServerBuckets!)).toEqual(['other']);
  });

  it('saves and clears nothing once the writer is no longer current, and reads the file again after forgetting', async () => {
    hydrate(marked);
    const usage = await import('../usageBroadcaster');
    await usage.recordCodexAccountUsageSnapshot({ limitId: 'other', primary: { usedPercent: 3 } }, undefined, writer('login-b', () => false));
    await usage.clearCodexAccountUsageSnapshot(undefined, () => false);
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(await usage.readCodexAccountUsageSnapshot()).toBeNull();
    usage.forgetCodexAccountUsageSnapshots();
    expect(await usage.readAttributedCodexAccountUsage()).toMatchObject({ fingerprint: 'login-a', snapshot: { primary: { usedPercent: 82 } } });
  });
});
