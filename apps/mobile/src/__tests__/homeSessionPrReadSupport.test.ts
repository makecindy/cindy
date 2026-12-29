import { afterEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
    multiRemove: async () => undefined,
  },
}));

import {
  __testing,
  acceptMobilePrPushOwnerStamp,
  applyHomeSessionPrStatus,
  clearHomeSessionPrCache,
  expireHomeSessionPr,
  guardPrReads,
  homeSessionPrCacheKey,
  hydrateHomeSessionPr,
  loadHomeSessionPr,
  prReadLinkGeneration,
  readHomeSessionPr,
  refreshHomeSessionPr,
  resetMobilePrPushOwnerFence,
  subscribeDevicePrStatusChanges,
  subscribeHomeSessionPrInvalidation,
  syncPluginCardPrStatuses,
  type HomeSessionPrInfo,
} from '@/session/homeSessionPrStore';
import { PR_STATUS_REFRESH_INTERVAL_MS, type PrStatusResult, type SessionPrRef } from '@cindy/maker-shared';

const REFS = 'git-context:pr-refs:list';
const STATUS = 'git-context:pr-status';

const ref = {
  id: 'pr-1',
  sessionId: 's-1',
  owner: 'o',
  repo: 'r',
  prNumber: 1,
  url: 'https://github.com/o/r/pull/1',
  firstSeenAt: 1,
  lastSeenAt: 1,
};

function refusal(channel: string): Error {
  return Object.assign(new Error(`channel '${channel}' not allowed remotely`), { code: 'CHANNEL_NOT_ALLOWED' });
}

afterEach(() => {
  __testing.reset();
});

it('updates loaded and hydrated PR rows in their scope without reparsing resident keys', async () => {
  const scope = 'account:"first"';
  const deviceId = 'device:near';
  const otherScope = 'account:second';
  const otherDevice = 'device:far';
  const related = homeSessionPrCacheKey(scope, deviceId, 'hydrated', true);
  const single = homeSessionPrCacheKey(scope, deviceId, 'visible');
  const fallback = homeSessionPrCacheKey(scope, otherDevice, 'visible');
  const strip = homeSessionPrCacheKey(scope, deviceId, 'visible') + ':strip';
  const other = homeSessionPrCacheKey(otherScope, deviceId, 'visible');
  const opaque = 'legacy-opaque-key';
  const keys = new Set([single, fallback, other, opaque, related.slice(0, -':related'.length)]);
  const before = { ref, status: null };
  const readStorage = vi.spyOn(AsyncStorage, 'getItem').mockResolvedValueOnce(JSON.stringify({
    version: 1,
    rows: [{ deviceId, sessionId: 'hydrated', related: true, value: before }],
  }));
  try {
    await hydrateHomeSessionPr(scope, 'the-user');
    for (const key of [single, fallback, strip, other, opaque]) {
      refreshHomeSessionPr(key, async () => before, { now: 1 });
    }
    await Promise.resolve();
    await Promise.resolve();
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const status: PrStatusResult = { ...ref, ok: true, status: 'open', title: 'Reviewed',
        htmlUrl: ref.url, branch: 'main', unresolvedCount: 2, observedAt: 50 };
      expect(applyHomeSessionPrStatus(scope, deviceId, status, { source: 'card' })).toBe(true);
      for (const key of [related, single, strip]) {
        expect(readHomeSessionPr(key)?.status).toMatchObject({ title: 'Reviewed', observedAt: 50 });
      }
      for (const key of [other, fallback, opaque]) expect(readHomeSessionPr(key)?.status).toBeNull();
      expect(parseSpy.mock.calls.filter(([raw]) => keys.has(raw))).toHaveLength(0);
    } finally {
      parseSpy.mockRestore();
    }
  } finally {
    readStorage.mockRestore();
  }
});

describe('home row PR reads from a computer that does not offer them', () => {
  it('stops asking once refused and asks again on a new link or account', async () => {
    let generation = 'link-1';
    const remote = vi.fn(async (_deviceId: string, channel: string): Promise<never> => {
      throw refusal(channel);
    });
    const invoke = guardPrReads(remote as never, () => generation);
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('not allowed remotely');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('not allowed remotely');
    expect(remote).toHaveBeenCalledTimes(1);

    generation = 'link-2';
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow();
    expect(remote).toHaveBeenCalledTimes(2);

    await clearHomeSessionPrCache();
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow();
    expect(remote).toHaveBeenCalledTimes(3);
  });

  it('keeps the last known status without asking again once the status read is refused', async () => {
    const remote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === REFS) return [ref];
      throw refusal(channel);
    });
    const invoke = guardPrReads(remote as never, () => 'link-1');
    const known: HomeSessionPrInfo = {
      ref,
      status: { ...ref, ok: true, status: 'open', title: 'T', htmlUrl: ref.url, branch: 'b', unresolvedCount: 0 },
    };
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1', known)).resolves.toEqual(known);
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1', known)).resolves.toEqual(known);
    expect(remote.mock.calls.map(([, channel]) => channel)).toEqual([REFS, STATUS, REFS]);
  });

  it('keeps asking after passing failures', async () => {
    const remote = vi.fn(async (): Promise<never> => {
      throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
    });
    const invoke = guardPrReads(remote as never, () => 'link-1');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('TIMEOUT');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('TIMEOUT');
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it('tells links apart by account, connection, peer link, Agent-Net session and presence', () => {
    const link = {
      connectionEpoch: 1,
      getConnectionEpoch: () => 2,
      getPeerLinkIdentity: () => ({ linkGeneration: 3, sessionGeneration: 9 }) as never,
      getDevicePresenceEpoch: () => 4,
    };
    const base = prReadLinkGeneration(link, '1', 'headless');
    expect(prReadLinkGeneration(link, '2', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getConnectionEpoch: () => 5 }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getPeerLinkIdentity: () => ({ linkGeneration: 6, sessionGeneration: 9 }) as never }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getPeerLinkIdentity: () => ({ linkGeneration: 3, sessionGeneration: 10 }) as never }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getDevicePresenceEpoch: () => 7 }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ connectionEpoch: 8 }, '1', 'headless')).toBe(JSON.stringify(['1', 8, 0, 0, 0]));
  });

  it('coalesces home row PR refs into one pr-refs:list-all per device and paces pr-status to 2 concurrent per device', async () => {
    let activeStatusCalls = 0;
    let maxActiveStatusCalls = 0;
    const statusReleases: Array<() => void> = [];
    const remote = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list-all') {
        return [
          { ...ref, id: 'pr-1', sessionId: 's-1', prNumber: 1 },
          { ...ref, id: 'pr-2', sessionId: 's-2', prNumber: 2 },
          { ...ref, id: 'pr-3', sessionId: 's-3', prNumber: 3 },
          { ...ref, id: 'pr-4', sessionId: 's-4', prNumber: 4 },
        ];
      }
      if (channel === STATUS) {
        activeStatusCalls += 1;
        maxActiveStatusCalls = Math.max(maxActiveStatusCalls, activeStatusCalls);
        await new Promise<void>((resolve) => statusReleases.push(resolve));
        activeStatusCalls -= 1;
        const payload = args[0] as { queries: Array<{ owner: string; repo: string; prNumber: number }> };
        return payload.queries.map((q) => ({
          ...q,
          ok: true,
          status: 'open',
          title: `PR ${q.prNumber}`,
          htmlUrl: `https://github.com/o/r/pull/${q.prNumber}`,
          branch: 'main',
          unresolvedCount: 0,
        }));
      }
      throw new Error(`unexpected channel ${channel}`);
    });
    const invoke = guardPrReads(remote as never, () => 'gen-1');
    const loads = ['s-1', 's-2', 's-3', 's-4', 's-no-pr'].map((sid) =>
      loadHomeSessionPr(invoke, 'mac-1', sid, null, false, false, false, { batchGenerationKey: 'gen-1' }),
    );
    await vi.waitFor(() => expect(statusReleases).toHaveLength(2));
    expect(maxActiveStatusCalls).toBe(2);
    for (let completed = 0; completed < 4; completed += 1) {
      await vi.waitFor(() => expect(statusReleases.length).toBeGreaterThan(0));
      statusReleases.shift()!();
    }
    const results = await Promise.all(loads);
    expect(results[0]?.ref.prNumber).toBe(1);
    expect(results[4]).toBeNull();
    expect(remote.mock.calls.filter(([, ch]) => ch === 'git-context:pr-refs:list-all')).toHaveLength(1);
    expect(remote.mock.calls.filter(([, ch]) => ch === REFS)).toHaveLength(0);

    expireHomeSessionPr(homeSessionPrCacheKey('1', 'mac-1', 's-1', false));
    await loadHomeSessionPr(invoke, 'mac-1', 's-no-pr', null, false, false, false, { batchGenerationKey: 'gen-1' });
    expect(remote.mock.calls.filter(([, ch]) => ch === 'git-context:pr-refs:list-all')).toHaveLength(2);
  });

  it('falls back to git-context:pr-refs:list when pr-refs:list-all is refused', async () => {
    const remote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'git-context:pr-refs:list-all') throw refusal(channel);
      if (channel === REFS) return [ref];
      if (channel === STATUS) return [{ ...ref, ok: true, status: 'open', title: 'T', htmlUrl: ref.url, branch: 'b', unresolvedCount: 0 }];
      return [];
    });
    const invoke = guardPrReads(remote as never, () => 'gen-legacy');
    const first = await loadHomeSessionPr(invoke, 'legacy-mac', 's-1', null, false, false, false, { batchGenerationKey: 'gen-legacy' });
    const second = await loadHomeSessionPr(invoke, 'legacy-mac', 's-1', null, false, false, false, { batchGenerationKey: 'gen-legacy' });
    expect(first?.ref.prNumber).toBe(1);
    expect(second?.ref.prNumber).toBe(1);
    expect(remote.mock.calls.filter(([, ch]) => ch === 'git-context:pr-refs:list-all')).toHaveLength(1);
    expect(remote.mock.calls.filter(([, ch]) => ch === REFS)).toHaveLength(2);
  });

  it('falls back to per-session pr-refs:list even for matched sessions when list-all is truncated', async () => {
    const pinnedOld = { ...ref, id: 'pinned-old', sessionId: 's-1', prNumber: 10, pinned: true, lastSeenAt: 100 };
    const newerUnpinned = { ...ref, id: 'newer', sessionId: 's-1', prNumber: 20, pinned: false, lastSeenAt: 500 };
    const truncatedBatch = Array.from({ length: 2_000 }, (_, i) =>
      i === 0 ? pinnedOld : { ...ref, id: `other-${i}`, sessionId: `other-${i}`, prNumber: i + 100, lastSeenAt: 1 },
    );
    const remote = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list-all') return truncatedBatch;
      if (channel === REFS && args[0] === 's-1') return [pinnedOld, newerUnpinned];
      if (channel === STATUS) {
        const queries = (args[0] as { queries: Array<{ prNumber: number }> }).queries;
        return queries.map((q) => ({
          ok: true,
          owner: 'o',
          repo: 'r',
          prNumber: q.prNumber,
          status: 'open',
          title: `PR ${q.prNumber}`,
          htmlUrl: `https://github.com/o/r/pull/${q.prNumber}`,
          branch: 'main',
          unresolvedCount: 0,
        }));
      }
      return [];
    });
    const invoke = guardPrReads(remote as never, () => 'gen-trunc');
    const result = await loadHomeSessionPr(invoke, 'big-mac', 's-1', null, false, false, false, { batchGenerationKey: 'gen-trunc' });
    expect(result?.ref.prNumber).toBe(20);
    expect(remote.mock.calls.filter(([, ch]) => ch === REFS)).toHaveLength(1);
  });

  it('skips queued pr-status RPCs when Home hides or unmounts and leaves cache unfetched for resume', async () => {
    const statusReleases: Array<() => void> = [];
    const statusSessions: string[] = [];
    const remote = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list-all') {
        return ['s-1', 's-2', 's-3', 's-4'].map((sid, i) => ({
          ...ref,
          id: `pr-${i + 1}`,
          sessionId: sid,
          prNumber: i + 1,
        }));
      }
      if (channel === STATUS) {
        const req = args[0] as { sessionId: string; queries: Array<{ prNumber: number }> };
        statusSessions.push(req.sessionId);
        await new Promise<void>((resolve) => statusReleases.push(resolve));
        return req.queries.map((q) => ({
          ok: true,
          owner: 'o',
          repo: 'r',
          prNumber: q.prNumber,
          status: 'open',
          title: `PR ${q.prNumber}`,
          htmlUrl: `https://github.com/o/r/pull/${q.prNumber}`,
          branch: 'main',
          unresolvedCount: 0,
        }));
      }
      return [];
    });
    const invoke = guardPrReads(remote as never, () => 'gen-hide');
    let homeVisible = true;
    const key3 = homeSessionPrCacheKey('1', 'hide-mac', 's-3', false);
    const key4 = homeSessionPrCacheKey('1', 'hide-mac', 's-4', false);
    let cancel4: (() => void) | undefined;

    refreshHomeSessionPr(
      homeSessionPrCacheKey('1', 'hide-mac', 's-1', false),
      (prev) => loadHomeSessionPr(invoke, 'hide-mac', 's-1', prev, false, false, false, { batchGenerationKey: 'gen-hide', shouldContinue: () => homeVisible }),
      { now: 1_000 },
    );
    refreshHomeSessionPr(
      homeSessionPrCacheKey('1', 'hide-mac', 's-2', false),
      (prev) => loadHomeSessionPr(invoke, 'hide-mac', 's-2', prev, false, false, false, { batchGenerationKey: 'gen-hide', shouldContinue: () => homeVisible }),
      { now: 1_000 },
    );
    refreshHomeSessionPr(
      key3,
      (prev) => loadHomeSessionPr(invoke, 'hide-mac', 's-3', prev, false, false, false, { batchGenerationKey: 'gen-hide', shouldContinue: () => homeVisible }),
      { now: 1_000 },
    );
    refreshHomeSessionPr(
      key4,
      (prev) => {
        const pending = loadHomeSessionPr(invoke, 'hide-mac', 's-4', prev, false, false, false, { batchGenerationKey: 'gen-hide', shouldContinue: () => homeVisible });
        cancel4 = pending.cancel;
        return pending;
      },
      { now: 1_000 },
    );

    await vi.waitFor(() => expect(statusReleases).toHaveLength(2));
    cancel4?.();
    homeVisible = false;
    while (statusReleases.length > 0) {
      statusReleases.shift()!();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    }
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(statusSessions).toEqual(['s-1', 's-2']);
    expect(readHomeSessionPr(key3)).toBeNull();
    expect(readHomeSessionPr(key4)).toBeNull();

    homeVisible = true;
    const resumed = refreshHomeSessionPr(
      key3,
      (prev) => loadHomeSessionPr(invoke, 'hide-mac', 's-3', prev, false, false, false, { batchGenerationKey: 'gen-hide', shouldContinue: () => homeVisible }),
      { now: 2_000, eventful: true, reuseRecentStatuses: true },
    );
    expect(resumed).toBe(0);
    await vi.waitFor(() => expect(statusReleases).toHaveLength(1));
    statusReleases.shift()!();
    await vi.waitFor(() => expect(readHomeSessionPr(key3)?.ref.prNumber).toBe(3));
  });
});

describe('PR status synchronization, push updates and periodic refresh clock', () => {
  const flush = async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  };
  const makeRef = (prNumber: number, lastSeenAt = prNumber): SessionPrRef => ({
    id: `pr-${prNumber}`,
    sessionId: 's-1',
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt,
  });
  const makeStatus = (
    prNumber: number,
    status: 'open' | 'draft' | 'merged' | 'closed',
    extra: Partial<Extract<PrStatusResult, { ok: true }>> = {},
  ): Extract<PrStatusResult, { ok: true }> => ({
    ok: true,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    status,
    title: `PR ${prNumber}`,
    htmlUrl: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    branch: `feat/${prNumber}`,
    unresolvedCount: 0,
    ...extra,
  });

  it('does not swallow the 90s periodic status refresh after an intermediate reuseStatuses task update', async () => {
    const key = homeSessionPrCacheKey('1', 'mac', 's-1');
    const calls: Array<{ reuseStatuses: boolean }> = [];
    const load = (next: HomeSessionPrInfo) => (_prev: HomeSessionPrInfo | null, opts?: { reuseStatuses: boolean }) => {
      calls.push({ reuseStatuses: opts?.reuseStatuses ?? false });
      return Promise.resolve(next);
    };
    const openInfo: HomeSessionPrInfo = { ref: makeRef(136), status: makeStatus(136, 'open') };
    const mergedInfo: HomeSessionPrInfo = { ref: makeRef(136), status: makeStatus(136, 'merged') };

    expect(refreshHomeSessionPr(key, load(openInfo), { now: 0, refreshKey: 'v1' })).toBe(0);
    await flush();
    expect(refreshHomeSessionPr(key, load(openInfo), { now: 45_000, refreshKey: 'v2' })).toBe(0);
    await flush();
    expect(calls).toEqual([{ reuseStatuses: false }, { reuseStatuses: true }]);

    expect(refreshHomeSessionPr(key, load(mergedInfo), { now: PR_STATUS_REFRESH_INTERVAL_MS, refreshKey: 'v2', eventful: false })).toBe(0);
    await flush();
    expect(calls).toEqual([
      { reuseStatuses: false },
      { reuseStatuses: true },
      { reuseStatuses: false },
    ]);
    expect(readHomeSessionPr(key)?.status).toEqual(mergedInfo.status);
  });

  it('fetches fresh status on task updates within 60s when reuseTaskStatuses is false', async () => {
    const key = `${homeSessionPrCacheKey('1', 'mac', 's-1')}:strip`;
    const reuseFlags: boolean[] = [];
    const openInfo: HomeSessionPrInfo = { ref: makeRef(136), status: makeStatus(136, 'open'), additional: [] };
    const mergedInfo: HomeSessionPrInfo = { ref: makeRef(136), status: makeStatus(136, 'merged'), additional: [] };

    refreshHomeSessionPr(
      key,
      (_prev, opts) => {
        reuseFlags.push(opts?.reuseStatuses ?? false);
        return Promise.resolve(openInfo);
      },
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    refreshHomeSessionPr(
      key,
      (_prev, opts) => {
        reuseFlags.push(opts?.reuseStatuses ?? false);
        return Promise.resolve(mergedInfo);
      },
      { now: 20_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );
    await flush();

    expect(reuseFlags).toEqual([false, false]);
    expect(readHomeSessionPr(key)?.status).toEqual(mergedInfo.status);
  });

  it('applies pushed statuses across strip and home caches, re-sorts strip cards, and defends against stale polls', async () => {
    const baseKey = homeSessionPrCacheKey('1', 'mac', 's-1');
    const stripKey = `${baseKey}:strip`;
    const ref135 = makeRef(135, 10);
    const ref136 = makeRef(136, 20);
    const open135 = makeStatus(135, 'open', { observedAt: 1000 });
    const open136 = makeStatus(136, 'open', { observedAt: 1000 });
    const merged136 = makeStatus(136, 'merged', { observedAt: 2000 });
    const staleOpen136 = makeStatus(136, 'open', { observedAt: 1500 });

    refreshHomeSessionPr(
      baseKey,
      () => Promise.resolve({ ref: ref136, status: open136 }),
      { now: 0, refreshKey: 'v1' },
    );
    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: open136, additional: [{ ref: ref135, status: open135 }] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    let resolveInFlight!: (value: HomeSessionPrInfo) => void;
    refreshHomeSessionPr(
      stripKey,
      () => new Promise<HomeSessionPrInfo>((resolve) => { resolveInFlight = resolve; }),
      { now: 20_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );

    expect(applyHomeSessionPrStatus('1', 'mac', merged136)).toBe(true);
    expect(readHomeSessionPr(baseKey)?.status).toEqual(merged136);
    expect(readHomeSessionPr(stripKey)?.ref.prNumber).toBe(135);
    expect(readHomeSessionPr(stripKey)?.additional?.[0]?.ref.prNumber).toBe(136);
    expect(readHomeSessionPr(stripKey)?.additional?.[0]?.status).toEqual(merged136);

    expect(applyHomeSessionPrStatus('1', 'mac', staleOpen136)).toBe(false);
    expect(readHomeSessionPr(baseKey)?.status).toEqual(merged136);

    resolveInFlight({ ref: ref136, status: open136, additional: [{ ref: ref135, status: open135 }] });
    await flush();
    expect(readHomeSessionPr(stripKey)?.additional?.[0]?.status).toEqual(merged136);
  });

  it('syncs plugin card prStatus blocks directly and invalidates on item prState mismatch', async () => {
    const baseKey = homeSessionPrCacheKey('1', 'mac', 's-1');
    const stripKey = `${baseKey}:strip`;
    const ref136 = makeRef(136, 20);
    const open136 = makeStatus(136, 'open', { observedAt: 1000 });
    const merged136 = makeStatus(136, 'merged', { observedAt: 2000 });

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: open136, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    syncPluginCardPrStatuses('1', 'mac', 's-1', [
      {
        id: 'superseded',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: { supersededBy: 'newer', prStatus: [{ key: 'makecindy/cindy#136', status: merged136 }] },
      },
    ]);
    expect(readHomeSessionPr(stripKey)?.status).toEqual(open136);

    syncPluginCardPrStatuses('1', 'mac', 's-1', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: { prStatus: [{ key: 'makecindy/cindy#136', status: merged136 }] },
      },
    ]);
    expect(readHomeSessionPr(stripKey)?.status).toEqual(merged136);

    const ref137 = makeRef(137, 30);
    const open137 = makeStatus(137, 'open', { observedAt: 1000 });
    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref137, status: open137, additional: [] }),
      { now: 30_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );
    await flush();

    const invalidated = vi.fn();
    const unsub = subscribeHomeSessionPrInvalidation(stripKey, invalidated);
    const itemOnlyBlocks = [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          items: [{ id: 'link:0', label: '#137', url: 'https://github.com/makecindy/cindy/pull/137', prState: 'merged' }],
        },
      },
    ];
    syncPluginCardPrStatuses('1', 'mac', 's-1', itemOnlyBlocks);
    syncPluginCardPrStatuses('1', 'mac', 's-1', itemOnlyBlocks);
    expect(invalidated).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('protects cold strip polls from clobbering newer device statuses and avoids stale device broadcasts', async () => {
    const baseKey = homeSessionPrCacheKey('1', 'mac', 's-1');
    const stripKey = `${baseKey}:strip`;
    const ref136 = makeRef(136, 20);
    const staleOpen136 = makeStatus(136, 'open', { observedAt: 1000 });
    const merged136 = makeStatus(136, 'merged', { observedAt: 2000 });

    applyHomeSessionPrStatus('1', 'mac', merged136);
    const emitted: PrStatusResult[] = [];
    const off = subscribeDevicePrStatusChanges('1', 'mac', (status) => { emitted.push(status); });

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: staleOpen136, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    expect(readHomeSessionPr(stripKey)?.status).toEqual(merged136);
    expect(emitted).toEqual([]);
    off();
  });

  it('does not let unchanged card backfill suppress a newer in-flight poll without observedAt', async () => {
    const stripKey = `${homeSessionPrCacheKey('1', 'mac', 's-1')}:strip`;
    const ref136 = makeRef(136, 20);
    const openNoTs = makeStatus(136, 'open');
    const mergedNoTs = makeStatus(136, 'merged');

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: openNoTs, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    let resolvePoll!: (value: HomeSessionPrInfo) => void;
    refreshHomeSessionPr(
      stripKey,
      () => new Promise<HomeSessionPrInfo>((resolve) => { resolvePoll = resolve; }),
      { now: 20_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );

    syncPluginCardPrStatuses('1', 'mac', 's-1', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: { prStatus: [{ key: 'makecindy/cindy#136', status: openNoTs }] },
      },
    ]);

    resolvePoll({ ref: ref136, status: mergedNoTs, additional: [] });
    await flush();
    expect(readHomeSessionPr(stripKey)?.status).toEqual(mergedNoTs);
  });

  it('does not let a late in-flight poll with a higher observedAt revert a newer PR status push', async () => {
    const stripKey = `${homeSessionPrCacheKey('1', 'mac', 's-late')}:strip`;
    const ref136 = makeRef(136, 20);
    const draft1000 = makeStatus(136, 'draft', { observedAt: 1000 });
    const open2000 = makeStatus(136, 'open', { observedAt: 2000 });
    const lateDraft3000 = makeStatus(136, 'draft', { observedAt: 3000 });
    const merged4000 = makeStatus(136, 'merged', { observedAt: 4000 });

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: draft1000, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    let resolveLatePoll!: (value: HomeSessionPrInfo) => void;
    refreshHomeSessionPr(
      stripKey,
      () => new Promise<HomeSessionPrInfo>((resolve) => { resolveLatePoll = resolve; }),
      { now: 20_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );

    applyHomeSessionPrStatus('1', 'mac', open2000);
    expect(readHomeSessionPr(stripKey)?.status).toEqual(open2000);

    resolveLatePoll({ ref: ref136, status: lateDraft3000, additional: [] });
    await flush();
    expect(readHomeSessionPr(stripKey)?.status).toEqual(open2000);

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: merged4000, additional: [] }),
      { now: 120_000, refreshKey: 'v3', reuseTaskStatuses: false },
    );
    await flush();
    expect(readHomeSessionPr(stripKey)?.status).toEqual(merged4000);
  });

  it('does not let a stale plugin card snapshot with higher observedAt revert a pushed PR status or poison later pushes', async () => {
    const stripKey = `${homeSessionPrCacheKey('1', 'mac', 's-card-guard')}:strip`;
    const ref136 = makeRef(136, 20);
    const ref137 = makeRef(137, 25);
    const open136 = makeStatus(136, 'open', { observedAt: 1000 });
    const merged136 = makeStatus(136, 'merged', { observedAt: 2000 });
    const staleOpen136 = makeStatus(136, 'open', { observedAt: 3500 });
    const closed137 = makeStatus(137, 'closed', { observedAt: 2000 });
    const staleOpen137 = makeStatus(137, 'open', { observedAt: 3500 });
    const reopened137 = makeStatus(137, 'open', { observedAt: 2500 });
    const merged137 = makeStatus(137, 'merged', { observedAt: 2600 });

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({
        ref: ref136,
        status: open136,
        additional: [{ ref: ref137, status: makeStatus(137, 'open', { observedAt: 1000 }) }],
      }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    applyHomeSessionPrStatus('1', 'mac', merged136);
    applyHomeSessionPrStatus('1', 'mac', closed137);

    syncPluginCardPrStatuses('1', 'mac', 's-card-guard', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          prStatus: [
            { key: 'makecindy/cindy#136', status: staleOpen136 },
            { key: 'makecindy/cindy#137', status: staleOpen137 },
          ],
        },
      },
    ]);

    const rowsAfterCard = readHomeSessionPr(stripKey);
    const byNum = new Map([rowsAfterCard!, ...(rowsAfterCard?.additional ?? [])].map((row) => [row.ref.prNumber, row.status]));
    expect(byNum.get(136)).toEqual(merged136);
    expect(byNum.get(137)).toEqual(closed137);

    applyHomeSessionPrStatus('1', 'mac', reopened137);
    const rowsAfterPush = readHomeSessionPr(stripKey);
    const byNumAfterPush = new Map([rowsAfterPush!, ...(rowsAfterPush?.additional ?? [])].map((row) => [row.ref.prNumber, row.status]));
    expect(byNumAfterPush.get(137)).toEqual(reopened137);

    syncPluginCardPrStatuses('1', 'mac', 's-card-guard', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          prStatus: [{ key: 'makecindy/cindy#137', status: merged137 }],
        },
      },
    ]);
    const rowsAfterCardMerge = readHomeSessionPr(stripKey);
    const byNumAfterCardMerge = new Map([rowsAfterCardMerge!, ...(rowsAfterCardMerge?.additional ?? [])].map((row) => [row.ref.prNumber, row.status]));
    expect(byNumAfterCardMerge.get(137)).toEqual(reopened137);

    const ref138 = makeRef(138, 30);
    const staleMerged138 = makeStatus(138, 'merged', { observedAt: 1000 });
    const newerOpen138 = makeStatus(138, 'open', { observedAt: 2000 });
    const stripKey138 = `${homeSessionPrCacheKey('1', 'mac', 's-card-recover')}:strip`;
    refreshHomeSessionPr(
      stripKey138,
      () => Promise.resolve({ ref: ref138, status: staleMerged138, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();
    expect(readHomeSessionPr(stripKey138)?.status).toEqual(staleMerged138);

    applyHomeSessionPrStatus('1', 'mac', newerOpen138);
    expect(readHomeSessionPr(stripKey138)?.status).toEqual(newerOpen138);

    syncPluginCardPrStatuses('1', 'mac', 's-card-recover', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          prStatus: [{ key: 'makecindy/cindy#138', status: makeStatus(138, 'merged', { observedAt: 1500 }) }],
        },
      },
    ]);
    expect(readHomeSessionPr(stripKey138)?.status).toEqual(newerOpen138);
  });

  it('applies a PR push whose observedAt is older than a prior poll and fences in-flight polls while still dropping out-of-order pushes', async () => {
    const stripKey = `${homeSessionPrCacheKey('1', 'mac', 's-push-vs-poll')}:strip`;
    const ref141 = makeRef(141, 20);
    const pollOpen2000 = makeStatus(141, 'open', { observedAt: 2000 });
    const pushMerged1800 = makeStatus(141, 'merged', { observedAt: 1800 });
    const latePollOpen2500 = makeStatus(141, 'open', { observedAt: 2500 });
    const delayedPushOpen1500 = makeStatus(141, 'open', { observedAt: 1500 });

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref141, status: pollOpen2000, additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();
    expect(readHomeSessionPr(stripKey)?.status).toEqual(pollOpen2000);

    let resolveInFlightPoll!: (value: HomeSessionPrInfo) => void;
    refreshHomeSessionPr(
      stripKey,
      () => new Promise<HomeSessionPrInfo>((resolve) => { resolveInFlightPoll = resolve; }),
      { now: 20_000, refreshKey: 'v2', reuseTaskStatuses: false },
    );

    applyHomeSessionPrStatus('1', 'mac', pushMerged1800);
    expect(readHomeSessionPr(stripKey)?.status).toEqual(pushMerged1800);

    resolveInFlightPoll({ ref: ref141, status: latePollOpen2500, additional: [] });
    await flush();
    expect(readHomeSessionPr(stripKey)?.status).toEqual(pushMerged1800);

    applyHomeSessionPrStatus('1', 'mac', delayedPushOpen1500);
    expect(readHomeSessionPr(stripKey)?.status).toEqual(pushMerged1800);
  });

  it('deduplicates card invalidation per PR so sibling untracked cards do not alternate loops', async () => {
    const stripKey = `${homeSessionPrCacheKey('1', 'mac', 's-1')}:strip`;
    const ref136 = makeRef(136, 20);
    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({ ref: ref136, status: makeStatus(136, 'open'), additional: [] }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    await flush();

    const invalidated = vi.fn();
    const unsub = subscribeHomeSessionPrInvalidation(stripKey, invalidated);
    const cardA = [{
      id: 'actions-a',
      primitive: 'plugin-card-actions',
      fallbackMarkdown: '',
      data: { items: [{ id: 'a', label: '#201', url: 'https://github.com/makecindy/cindy/pull/201', prState: 'open' }] },
    }];
    const cardB = [{
      id: 'actions-b',
      primitive: 'plugin-card-actions',
      fallbackMarkdown: '',
      data: { items: [{ id: 'b', label: '#202', url: 'https://github.com/makecindy/cindy/pull/202', prState: 'open' }] },
    }];

    syncPluginCardPrStatuses('1', 'mac', 's-1', cardA);
    syncPluginCardPrStatuses('1', 'mac', 's-1', cardB);
    syncPluginCardPrStatuses('1', 'mac', 's-1', cardA);
    syncPluginCardPrStatuses('1', 'mac', 's-1', cardB);
    expect(invalidated).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('enforces required ownerStamp and monotonic ownerGeneration per device for mobile PR pushes', () => {
    expect(acceptMobilePrPushOwnerStamp('mac', undefined, 'u1')).toBe(false);
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, null)).toBe(false);
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u2', ownerGeneration: 1 }, 'u1')).toBe(false);
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 2 }, 'u1')).toBe(true);
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, 'u1')).toBe(false);
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 2 }, 'u1')).toBe(true);
    resetMobilePrPushOwnerFence('mac');
    expect(acceptMobilePrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, 'u1')).toBe(true);
  });

  it('bounds truncated fallback reads, skips hidden rows and reuses only the size hint across relinks', async () => {
    const batch = Array.from({ length: 2_000 }, () => ref);
    let visible = true;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const remote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'git-context:pr-refs:list-all') return batch;
      await wait;
      return [];
    });
    const invoke = guardPrReads(remote as never, () => 'gen-big');
    const read = (session: string, generation: string) => loadHomeSessionPr(
      invoke, 'large-pc', session, null, false, false, false,
      { batchGenerationKey: generation, shouldContinue: () => visible },
    );
    const requests = Array.from({ length: 17 }, (_, i) => read('s' + i, 'gen-big'));
    await vi.waitFor(() => expect(remote.mock.calls.filter(([, c]) => c === REFS)).toHaveLength(2));
    visible = false;
    release();
    await Promise.all(requests);
    expect(remote.mock.calls.filter(([, c]) => c === REFS)).toHaveLength(2);
    expect(requests[16].isCancelled()).toBe(true);
    visible = true;
    await read('s16', 'gen-reconnected');
    expect(remote.mock.calls.filter(([, c]) => c === REFS)).toHaveLength(3);
    expect(remote.mock.calls.filter(([, c]) => c === 'git-context:pr-refs:list-all')).toHaveLength(1);
  });

  it('caches truncated list-all responses past 10s so large hosts do not re-download 2000 rows every 10s', async () => {
    vi.useFakeTimers();
    try {
      const truncatedBatch = Array.from({ length: 2_000 }, (_, i) => ({
        ...ref,
        id: `other-${i}`,
        sessionId: `other-${i}`,
        prNumber: i + 100,
        lastSeenAt: 1,
      }));
      const remote = vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'git-context:pr-refs:list-all') return truncatedBatch;
        if (channel === REFS) return [];
        return [];
      });
      const invoke = guardPrReads(remote as never, () => 'gen-trunc-ttl');
      await loadHomeSessionPr(invoke, 'big-mac-ttl', 's-1', null, false, false, false, { batchGenerationKey: 'gen-trunc-ttl' });
      vi.advanceTimersByTime(60_000);
      await loadHomeSessionPr(invoke, 'big-mac-ttl', 's-2', null, false, false, false, { batchGenerationKey: 'gen-trunc-ttl' });
      expect(remote.mock.calls.filter(([, ch]) => ch === 'git-context:pr-refs:list-all')).toHaveLength(1);
      expect(remote.mock.calls.filter(([, ch]) => ch === REFS)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves PR status pushes and hydrated values when an in-flight Home PR refresh is cancelled', async () => {
    const scope = '1';
    const deviceId = 'mac-cancel';
    const sessionId = 's-cancel';
    const key = homeSessionPrCacheKey(scope, deviceId, sessionId, false);
    const openStatus = {
      ok: true as const,
      owner: ref.owner,
      repo: ref.repo,
      prNumber: ref.prNumber,
      status: 'open' as const,
      title: 'PR 1',
      htmlUrl: ref.url,
      branch: 'main',
      unresolvedCount: 1,
      observedAt: 100,
    };
    const mergedStatus = {
      ...openStatus,
      status: 'merged' as const,
      unresolvedCount: 0,
      observedAt: 200,
    };

    refreshHomeSessionPr(
      key,
      async () => ({ ref: { ...ref, sessionId }, status: openStatus }),
      { now: 1_000 },
    );
    await vi.waitFor(() => expect(readHomeSessionPr(key)?.status).toMatchObject({ status: 'open', observedAt: 100 }));

    let releaseRefresh!: () => void;
    let cancelled = false;
    const waitRefresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    refreshHomeSessionPr(
      key,
      (previous) => Object.assign(
        waitRefresh.then(() => previous),
        {
          cancel: () => {
            cancelled = true;
            releaseRefresh();
          },
          isCancelled: () => cancelled,
        },
      ),
      { now: 10_000, bypassMinRefetch: true },
    );

    expect(applyHomeSessionPrStatus(scope, deviceId, mergedStatus)).toBe(true);
    expect(readHomeSessionPr(key)?.status).toMatchObject({ status: 'merged', observedAt: 200 });

    cancelled = true;
    releaseRefresh();
    await Promise.resolve();
    await Promise.resolve();

    expect(readHomeSessionPr(key)?.status).toMatchObject({ status: 'merged', observedAt: 200 });

    let resumed = false;
    refreshHomeSessionPr(
      key,
      async (previous) => {
        resumed = true;
        return previous;
      },
      { now: 11_000, eventful: true },
    );
    await vi.waitFor(() => expect(resumed).toBe(true));

    const coldKey = homeSessionPrCacheKey(scope, deviceId, 's-cold-hydrate', false);
    const hydratedValue: HomeSessionPrInfo = {
      ref: { ...ref, id: 'pr-cold', sessionId: 's-cold-hydrate' },
      status: openStatus,
    };
    const readStorage = vi.spyOn(AsyncStorage, 'getItem').mockResolvedValueOnce(JSON.stringify({
      version: 1,
      rows: [{ deviceId, sessionId: 's-cold-hydrate', related: false, value: hydratedValue }],
    }));
    try {
      let releaseCold!: () => void;
      let coldCancelled = false;
      const waitCold = new Promise<void>((resolve) => { releaseCold = resolve; });
      refreshHomeSessionPr(
        coldKey,
        (previous) => Object.assign(
          waitCold.then(() => previous),
          {
            cancel: () => {
              coldCancelled = true;
              releaseCold();
            },
            isCancelled: () => coldCancelled,
          },
        ),
        { now: 12_000 },
      );

      await hydrateHomeSessionPr(scope, 'user-hydrate');
      expect(readHomeSessionPr(coldKey)?.ref.id).toBe('pr-cold');

      coldCancelled = true;
      releaseCold();
      await Promise.resolve();
      await Promise.resolve();

      expect(readHomeSessionPr(coldKey)?.ref.id).toBe('pr-cold');
    } finally {
      readStorage.mockRestore();
    }
  });
});
