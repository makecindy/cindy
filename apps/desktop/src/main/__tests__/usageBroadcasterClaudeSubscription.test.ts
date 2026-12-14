import { beforeEach, describe, expect, it, vi } from 'vitest';
let testOwner = 0;
function legacyProjection(value: Record<string, any>) { return value.legacySnapshot ?? value; }

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  pool: vi.fn((): { accounts: { id: string }[] } | null => null),
  exec: vi.fn(async () => undefined),
  getCurrentDbClientUserId: vi.fn(() => 'user-1'),
  tapWindowBroadcast: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  activeOwnerScopeKey: () => mocks.getCurrentDbClientUserId() ?? '',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../subscription-accounts/store.js', () => ({ readLegacyCodexAccountId: () => undefined, readPool: mocks.pool }));
vi.mock('../device-link/broadcast-tap.js', () => ({
  tapWindowBroadcast: mocks.tapWindowBroadcast,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('claude subscription snapshot hydration race', () => {
  beforeEach(() => {
    mocks.pool.mockReset().mockReturnValue(null);
    mocks.queryOne.mockReset();
    mocks.exec.mockReset().mockResolvedValue(undefined);
    mocks.getCurrentDbClientUserId.mockReturnValue(`test-owner-${++testOwner}`);
    mocks.tapWindowBroadcast.mockReset();
  });

  it('does not drop the very first snapshot after main start (owner init is not invalidation)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 10 }, source: 'unified-headers', updatedAt: 1,
    });

    const current = await broadcaster.readClaudeSubscriptionUsageSnapshot();
    expect(current?.fiveHour?.utilization).toBe(10);
    expect(mocks.exec).toHaveBeenCalled();
  });

  it('serializes concurrent records behind one hydration read (stale row must not win)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    const dbRead = deferred<{ snapshot: string } | null>();
    mocks.queryOne.mockReturnValueOnce(dbRead.promise);

    const recordA = broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 10 }, source: 'unified-headers', updatedAt: 1,
    });
    const recordB = broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 20 }, source: 'unified-headers', updatedAt: 2,
    });

    dbRead.resolve({
      snapshot: JSON.stringify({ fiveHour: { utilization: 5 }, source: 'oauth-endpoint', updatedAt: 0 }),
    });
    await Promise.all([recordA, recordB]);

    const current = await broadcaster.readClaudeSubscriptionUsageSnapshot();
    expect(current?.fiveHour?.utilization).toBe(20);
    expect(current?.updatedAt).toBe(2);
  });

  it('does not clobber the persisted row with a window-less snapshot when hydration failed', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValue(new Error('db busy'));

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: null,
      sevenDay: null,
      rateLimitStatus: 'allowed',
      source: 'unified-headers',
      updatedAt: 5,
    });

    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('retries hydration after a transient read failure instead of giving up', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValueOnce(new Error('db busy'));

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: null, sevenDay: null, rateLimitStatus: 'allowed',
      source: 'unified-headers', updatedAt: 1,
    });
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.queryOne.mockResolvedValue(null);
    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 42 }, source: 'unified-headers', updatedAt: 2,
    });

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.fiveHour?.utilization).toBe(42);
  });

  it('keeps snapshots received while hydration was failing', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockRejectedValueOnce(new Error('db busy'));

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 42 }, source: 'unified-headers', updatedAt: 2,
    });
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        fiveHour: { utilization: 5 },
        scoped: [{ utilization: 12, modelDisplayName: 'Opus' }],
        source: 'oauth-endpoint',
        updatedAt: 1,
      }),
    });
    const current = await broadcaster.readClaudeSubscriptionUsageSnapshot();
    expect(current?.fiveHour?.utilization).toBe(42);
    expect(current?.scoped?.[0]?.modelDisplayName).toBe('Opus');
  });

  it('reads the database once the owner becomes available', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.getCurrentDbClientUserId.mockReturnValue(null as unknown as string);

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 10 }, source: 'unified-headers', updatedAt: 1,
    });
    expect(mocks.queryOne).not.toHaveBeenCalled();
    expect(mocks.exec).not.toHaveBeenCalled();

    mocks.getCurrentDbClientUserId.mockReturnValue('user-1');
    mocks.queryOne.mockResolvedValue(null);
    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 20 }, source: 'unified-headers', updatedAt: 2,
    });
    expect(mocks.queryOne).toHaveBeenCalled();

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 30 }, source: 'unified-headers', updatedAt: 3,
    });
    expect(mocks.exec).toHaveBeenCalled();
  });

  it('persists a rejected status even without windows (与 codex 侧 reached 标记同口径)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: null,
      sevenDay: null,
      rateLimitStatus: 'rejected',
      source: 'unified-headers',
      updatedAt: 5,
    });

    expect(mocks.exec).toHaveBeenCalled();
  });

  it('persists an allowed transition that clears a persisted rejected status', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        fiveHour: null,
        sevenDay: null,
        rateLimitStatus: 'rejected',
        source: 'unified-headers',
        updatedAt: 1,
      }),
    });

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: null,
      sevenDay: null,
      rateLimitStatus: 'allowed',
      source: 'unified-headers',
      updatedAt: 5,
    });

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.rateLimitStatus).toBe('allowed');
  });

  it('persists a status-only snapshot merged onto hydrated windows (regression guard)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue({
      snapshot: JSON.stringify({
        fiveHour: { utilization: 54, resetsAt: 1_786_355_999 },
        source: 'oauth-endpoint',
        updatedAt: 1,
      }),
    });

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: null,
      sevenDay: null,
      rateLimitStatus: 'allowed',
      source: 'unified-headers',
      updatedAt: 5,
    });

    expect(mocks.exec).toHaveBeenCalled();
    const lastExecParams = (mocks.exec.mock.calls.at(-1) as unknown[] | undefined)?.[1] as unknown[];
    const persisted = legacyProjection(JSON.parse(lastExecParams[1] as string));
    expect(persisted.fiveHour?.utilization).toBe(54);
  });

  it('discards an in-flight hydration result when clear wins the race', async () => {
    const broadcaster = await import('../usageBroadcaster');
    const dbRead = deferred<{ snapshot: string } | null>();
    mocks.queryOne.mockReturnValueOnce(dbRead.promise);

    const record = broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 10 }, source: 'unified-headers', updatedAt: 1,
    });
    await broadcaster.clearClaudeSubscriptionUsageSnapshot();

    dbRead.resolve({
      snapshot: JSON.stringify({ fiveHour: { utilization: 99 }, source: 'oauth-endpoint', updatedAt: 0 }),
    });
    await record;

    const current = await broadcaster.readClaudeSubscriptionUsageSnapshot();
    expect(current).toBeNull();
  });

  it('taps record and clear broadcasts for device-link forwarding (merged snapshot / null)', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordClaudeSubscriptionUsageSnapshot({
      fiveHour: { utilization: 10 }, source: 'unified-headers', updatedAt: 1,
    });
    const tapped = mocks.tapWindowBroadcast.mock.calls.find(
      ([channel]) => channel === 'usage:claude-subscription-changed',
    );
    expect(tapped?.[1]).toMatchObject({ fiveHour: { utilization: 10 } });

    mocks.tapWindowBroadcast.mockClear();
    await broadcaster.clearClaudeSubscriptionUsageSnapshot();
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      'usage:claude-subscription-changed',
      null,
    );
  });

  it('taps codex account broadcasts with the authoritative combined payload', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.queryOne.mockResolvedValue(null);

    await broadcaster.recordCodexAccountUsageSnapshot({
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 3, windowMinutes: 10_080 },
    });

    const tapped = mocks.tapWindowBroadcast.mock.calls.find(
      ([channel]) => channel === 'usage:codex-account-changed',
    );
    expect(tapped?.[1]).toMatchObject({ limitId: 'codex' });
  });

  it('taps xai rate-limit record and clear broadcasts', async () => {
    const broadcaster = await import('../usageBroadcaster');

    broadcaster.recordXaiRateLimitSnapshot({ source: 'cli-chat-proxy' } as never);
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      'usage:xai-rate-limit-changed',
      expect.objectContaining({ updatedAt: expect.any(Number) }),
    );

    mocks.tapWindowBroadcast.mockClear();
    broadcaster.clearXaiRateLimitSnapshot();
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith('usage:xai-rate-limit-changed', null);
  });

  it('keeps independent xAI account rate-limit record and clear off the builtin channel', async () => {
    const broadcaster = await import('../usageBroadcaster');
    mocks.tapWindowBroadcast.mockClear();

    broadcaster.recordXaiRateLimitSnapshot({ source: 'cli-chat-proxy' } as never, 'xai-second');
    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith('usage:xai-rate-limit-changed', expect.anything());
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      'usage:xai-provider-rate-limit-changed',
      { providerId: 'xai-second', snapshot: expect.objectContaining({ updatedAt: expect.any(Number) }) },
    );

    mocks.tapWindowBroadcast.mockClear();
    broadcaster.clearXaiRateLimitSnapshot('xai-second');
    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith('usage:xai-rate-limit-changed', expect.anything());
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      'usage:xai-provider-rate-limit-changed',
      { providerId: 'xai-second', snapshot: null },
    );
  });
});


it('keeps named Codex and subscription pushes in their provider-scoped channels', async () => {
  // reset-modules: isolate the provider-scoped broadcast regression from prior owner caches.
  vi.resetModules();
  mocks.tapWindowBroadcast.mockClear();
  mocks.queryOne.mockResolvedValue(null);
  const broadcaster = await import('../usageBroadcaster');
  await broadcaster.recordCodexAccountUsageSnapshot({ source: 'codex-app-server',
    primary: { usedPercent: 70 } }, 'second-account');
  expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith('usage:codex-account-changed', expect.anything());
  expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith('usage:codex-provider-account-changed',
    expect.objectContaining({ providerId: 'second-account', snapshot: expect.objectContaining({ primary: { usedPercent: 70 } }) }));
  broadcaster.broadcastSubscriptionAccountUsage('claude-2', null);
  expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith('usage:subscription-provider-account-changed',
    { providerId: 'claude-2', snapshot: null });
});

it('does not revive a removed CLI-origin account through legacy quota events', async () => {
  const broadcaster = await import('../usageBroadcaster');
  mocks.getCurrentDbClientUserId.mockReturnValue('removed-account-owner');
  mocks.queryOne.mockResolvedValue(null);
  mocks.pool.mockReturnValue({ accounts: [{ id: 'second' }] });
  mocks.exec.mockClear();
  try {
    await broadcaster.recordClaudeSubscriptionUsageSnapshot({ primary: { usedPercent: 42 }, fiveHour: { utilization: 42 }, updatedAt: 1 });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(await broadcaster.readClaudeSubscriptionUsageSnapshot()).toBeNull();
  } finally { mocks.pool.mockReturnValue(null); }
});
