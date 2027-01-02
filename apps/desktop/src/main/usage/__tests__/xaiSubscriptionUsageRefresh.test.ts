import { describe, expect, it, vi } from 'vitest';

import type { XaiSubscriptionUsageSnapshot } from '../../../shared/xaiSubscriptionUsage';
import {
  createXaiSubscriptionUsageReader,
  type XaiSubscriptionCredentialInfo,
} from '../xaiSubscriptionUsageRefresh';

class UnauthorizedError extends Error {}
class RateLimitedError extends Error {}

function makeSnapshot(updatedAt: number): XaiSubscriptionUsageSnapshot {
  return { planLabel: 'SuperGrok Heavy', creditUsagePercent: 2, source: 'cli-billing', updatedAt };
}

const signedIn = (accessToken: string): XaiSubscriptionCredentialInfo => ({ accessToken, loginGeneration: 1, renewalPending: false });

function makeDeps(overrides: Partial<{
  credentials: XaiSubscriptionCredentialInfo | null;
  cached: XaiSubscriptionUsageSnapshot | null;
  fetchSnapshot: ReturnType<typeof vi.fn>;
}> = {}) {
  const recordSnapshot = vi.fn().mockResolvedValue(undefined);
  const clearSnapshot = vi.fn().mockResolvedValue(undefined);
  const fetchSnapshot = overrides.fetchSnapshot
    ?? vi.fn().mockResolvedValue(makeSnapshot(1));
  const deps = {
    loginGeneration: () => 1,
    readCredentials: vi.fn(async () => (
      overrides.credentials === undefined
        ? signedIn('token-a')
        : overrides.credentials
    )),
    fetchSnapshot,
    recordSnapshot,
    clearSnapshot,
    readCachedSnapshot: vi.fn().mockResolvedValue(overrides.cached ?? null),
    now: () => 1_000_000,
    isUnauthorizedError: (err: unknown) => err instanceof UnauthorizedError,
    isRateLimitedError: (err: unknown) => err instanceof RateLimitedError,
    onRefreshError: vi.fn(),
  };
  return { deps, recordSnapshot, clearSnapshot, fetchSnapshot };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createXaiSubscriptionUsageReader', () => {
  it('returns the cached snapshot immediately and refreshes in the background', async () => {
    const cached = makeSnapshot(0);
    const fresh = makeSnapshot(2);
    const { deps, recordSnapshot } = makeDeps({
      cached,
      fetchSnapshot: vi.fn().mockResolvedValue(fresh),
    });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1_000 });

    await expect(reader.read()).resolves.toBe(cached);
    await settle();
    expect(recordSnapshot).toHaveBeenCalledWith(fresh);
  });

  it.each([
    { identified: true, before: 0, after: 10, from: 'Free', to: 'Free', expected: 1 },
    { identified: false, before: 0, after: 10, from: 'Free', to: 'Free', expected: 0 },
    { identified: true, before: 10, after: 10, from: 'Free', to: 'Free', expected: 0 },
    { identified: true, before: 0, after: 0, from: 'Free', to: 'SuperGrok', expected: 1 },
  ])('uses a fresh subscription transition (identified=$identified, $before→$after, $from→$to)', async sample => {
    const cached = { ...makeSnapshot(1), prepaidBalance: sample.before, planLabel: sample.from, accountFingerprint: 'account' };
    const fresh = { ...makeSnapshot(2), prepaidBalance: sample.after, planLabel: sample.to, accountFingerprint: sample.identified ? 'account' : null };
    const { deps } = makeDeps({ cached, fetchSnapshot: vi.fn().mockResolvedValue(fresh) });
    const recover = vi.fn();
    const reader = createXaiSubscriptionUsageReader({ ...deps, captureBillingRecovery: () => recover });
    await reader.read();
    await settle();
    expect(recover).toHaveBeenCalledTimes(sample.expected);
  });

  it('records the fresh account snapshot even if clearing the scheduler hold fails', async () => {
    const cached = { ...makeSnapshot(1), prepaidBalance: 0, accountFingerprint: 'account' };
    const fresh = { ...cached, updatedAt: 2, prepaidBalance: 10 };
    const { deps } = makeDeps({ cached, fetchSnapshot: vi.fn().mockResolvedValue(fresh) });
    const error = new Error('simulated scheduler store error');
    const reader = createXaiSubscriptionUsageReader({ ...deps, captureBillingRecovery: () => () => { throw error; } });
    await reader.read();
    await settle();
    expect(deps.onRefreshError).toHaveBeenCalledWith(error);
    expect(deps.recordSnapshot).toHaveBeenCalledExactlyOnceWith(fresh);
  });

  it('clears on logout and on explicit credential change before refetching', async () => {
    const { deps, clearSnapshot, fetchSnapshot } = makeDeps({
      cached: makeSnapshot(0),
    });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });

    deps.readCredentials = vi.fn(async () => null);
    await reader.syncForCredentialChange();
    expect(clearSnapshot).toHaveBeenCalledOnce();
    expect(fetchSnapshot).not.toHaveBeenCalled();

    clearSnapshot.mockClear();
    deps.readCredentials = vi.fn(async () => signedIn('token-b'));
    await reader.syncForCredentialChange();
    expect(clearSnapshot).toHaveBeenCalledOnce();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledWith(signedIn('token-b'));
  });

  it('clears the snapshot on 401 and does not treat it as a login failure here', async () => {
    const { deps, clearSnapshot } = makeDeps({
      cached: makeSnapshot(0),
      fetchSnapshot: vi.fn().mockRejectedValue(new UnauthorizedError()),
    });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });
    await reader.read();
    await settle();
    expect(clearSnapshot).toHaveBeenCalled();
  });

  it('keeps a snapshot restored at startup while the login waits to be renewed, but not for another login', async () => {
    const { deps, clearSnapshot, fetchSnapshot } = makeDeps({
      cached: makeSnapshot(0),
      fetchSnapshot: vi.fn().mockRejectedValue(new UnauthorizedError()),
    });
    let loginGeneration = 1;
    deps.readCredentials = vi.fn(async () => ({ accessToken: 'expired', loginGeneration, renewalPending: true }));
    let now = 1_000_000;
    deps.now = () => now;
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1_000 });
    await reader.read();
    await settle();
    expect(clearSnapshot).not.toHaveBeenCalled();
    loginGeneration = 2;
    now += 1_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(clearSnapshot).toHaveBeenCalledOnce();
  });

  it('backs off on 429 and skips fetches until the window elapses', async () => {
    let now = 1_000_000;
    const fetchSnapshot = vi.fn().mockRejectedValue(new RateLimitedError());
    const { deps } = makeDeps({ fetchSnapshot });
    deps.now = () => now;
    const reader = createXaiSubscriptionUsageReader(deps, {
      throttleMs: 1,
      rateLimitBackoffInitialMs: 5_000,
    });

    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledOnce();

    fetchSnapshot.mockClear();
    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).not.toHaveBeenCalled();

    now += 5_001;
    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledOnce();
  });

  it('does not refetch inside the throttle window', async () => {
    const fetchSnapshot = vi.fn().mockResolvedValue(makeSnapshot(1));
    const { deps } = makeDeps({ fetchSnapshot });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 60_000 });
    await reader.read();
    await settle();
    fetchSnapshot.mockClear();
    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).not.toHaveBeenCalled();
  });

  it('replays the latest account after an in-flight refresh is superseded by login', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSnapshot = vi.fn(async (creds: XaiSubscriptionCredentialInfo) => {
      if (creds.accessToken === 'token-a') await gate;
      return makeSnapshot(1);
    });
    const { deps, recordSnapshot } = makeDeps({ fetchSnapshot });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });

    await reader.read();
    deps.readCredentials = vi.fn(async () => signedIn('token-b'));
    await reader.syncForCredentialChange();
    release();
    await settle();
    await settle();

    expect(fetchSnapshot).toHaveBeenCalledWith(signedIn('token-b'));
    expect(recordSnapshot).toHaveBeenCalledWith(makeSnapshot(1));
  });

  it('keeps throttle after 401 so the next turn does not immediately refetch', async () => {
    const fetchSnapshot = vi.fn().mockRejectedValue(new UnauthorizedError());
    const { deps } = makeDeps({ fetchSnapshot });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 60_000 });
    await reader.read();
    await settle();
    fetchSnapshot.mockClear();
    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).not.toHaveBeenCalled();
  });

  it('clears the old snapshot before reading the new credential so a later read cannot leak it', async () => {
    let cached: XaiSubscriptionUsageSnapshot | null = {
      planLabel: 'OLD',
      creditUsagePercent: 9,
    };
    const { deps, clearSnapshot } = makeDeps({ cached });
    deps.clearSnapshot = vi.fn(async () => {
      cached = null;
    });
    deps.readCachedSnapshot = vi.fn(async () => cached);
    deps.readCredentials = vi.fn(async () => signedIn('token-b'));
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });
    const sync = reader.syncForCredentialChange();
    await settle();
    expect(deps.clearSnapshot).toHaveBeenCalled();
    await expect(reader.read()).resolves.toBeNull();
    await sync;
  });

  it('replays the same token after a clear invalidates the in-flight generation', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetches = 0;
    const fetchSnapshot = vi.fn(async () => {
      fetches += 1;
      if (fetches === 1) await gate;
      return makeSnapshot(fetches);
    });
    const { deps, recordSnapshot } = makeDeps({ fetchSnapshot });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });
    const first = reader.read();
    await settle();
    await reader.syncForCredentialChange();
    release();
    await first;
    await settle();
    await settle();
    expect(fetchSnapshot.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(recordSnapshot).toHaveBeenCalled();
  });

  it('does not let a late stale read overwrite a newer queued account', async () => {
    let releaseFetchA!: () => void;
    const fetchAGate = new Promise<void>((resolve) => {
      releaseFetchA = resolve;
    });
    let releaseCache!: () => void;
    const cacheGate = new Promise<void>((resolve) => {
      releaseCache = resolve;
    });
    let cacheWaits = 0;
    const fetchSnapshot = vi.fn(async (creds: XaiSubscriptionCredentialInfo) => {
      if (creds.accessToken === 'token-a') await fetchAGate;
      return makeSnapshot(creds.accessToken === 'token-b' ? 2 : 1);
    });
    const { deps, recordSnapshot } = makeDeps({ fetchSnapshot });
    deps.readCachedSnapshot = vi.fn(async () => {
      cacheWaits += 1;
      if (cacheWaits >= 2) await cacheGate;
      return null;
    });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });

    const first = reader.read();
    await settle();
    const lateRead = reader.read();
    await settle();
    deps.readCredentials = vi.fn(async () => signedIn('token-b'));
    await reader.syncForCredentialChange();
    releaseCache();
    await lateRead;
    releaseFetchA();
    await first;
    await settle();
    await settle();
    await settle();

    expect(fetchSnapshot).toHaveBeenCalledWith(signedIn('token-b'));
    expect(recordSnapshot).toHaveBeenCalledWith(makeSnapshot(2));
  });

  it('does not queue a second fetch for the same in-flight token', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSnapshot = vi.fn(async () => {
      await gate;
      return makeSnapshot(1);
    });
    const { deps } = makeDeps({ fetchSnapshot });
    const reader = createXaiSubscriptionUsageReader(deps, { throttleMs: 1 });
    const first = reader.read();
    const second = reader.read();
    await Promise.all([first, second]);
    release();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledOnce();
  });

  it('uses 25m idle TTL (below 30m stale threshold), 3m active TTL, and single reset-boundary recheck by default', async () => {
    let now = 1_000_000;
    const resetSec = Math.floor((now + 10 * 60_000) / 1000);
    let cached: XaiSubscriptionUsageSnapshot | null = null;
    const fetchSnapshot = vi.fn(async () => ({
      ...makeSnapshot(now),
      resetsAt: resetSec,
    }));
    const { deps } = makeDeps({ fetchSnapshot });
    deps.now = () => now;
    deps.recordSnapshot = vi.fn(async (snap) => { cached = snap; });
    deps.readCachedSnapshot = vi.fn(async () => cached);
    const reader = createXaiSubscriptionUsageReader(deps);

    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 8 * 60_000;
    reader.triggerRefresh({ activity: false });
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 2 * 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);

    now += 24 * 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    now += 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);

    now += 2 * 60_000;
    reader.triggerRefresh();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    now += 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(4);

    now += 10_000;
    reader.triggerRefresh({ manual: true });
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(4);
    now += 5_000;
    reader.triggerRefresh({ manual: true });
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(5);
  });

  it('marks only a manual refresh as a user action when it reads credentials', async () => {
    const { deps } = makeDeps();
    const reader = createXaiSubscriptionUsageReader(deps);
    await reader.read();
    reader.triggerRefresh();
    await settle();
    expect(deps.readCredentials).toHaveBeenCalledWith({ trigger: 'background' });
    expect(deps.readCredentials).not.toHaveBeenCalledWith({ trigger: 'user' });

    const manual = makeDeps();
    createXaiSubscriptionUsageReader(manual.deps).triggerRefresh({ manual: true });
    await settle();
    expect(manual.deps.readCredentials).toHaveBeenNthCalledWith(1, { trigger: 'user' });
  });

  it('applies exponential failure backoff on transient null and generic errors instead of waiting 25m idle TTL', async () => {
    let now = 1_000_000;
    const fetchSnapshot = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(makeSnapshot(now));
    const { deps, recordSnapshot } = makeDeps({ fetchSnapshot });
    deps.now = () => now;
    const reader = createXaiSubscriptionUsageReader(deps);

    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 4 * 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(deps.onRefreshError).toHaveBeenCalledTimes(1);

    now += 9 * 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);

    now += 60_000;
    await reader.read();
    await settle();
    expect(fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(recordSnapshot).toHaveBeenCalledTimes(1);
  });

  it('returns cached snapshot in cacheOnly mode without fetching or refreshing credentials', async () => {
    let loggedIn = true;
    const cached = makeSnapshot(12);
    const { deps, fetchSnapshot, clearSnapshot } = makeDeps({ cached });
    const reader = createXaiSubscriptionUsageReader({
      ...deps,
      hasCredentials: () => loggedIn,
      loginGeneration: () => 1,
    });

    await expect(reader.read({ cacheOnly: true })).resolves.toBe(cached);
    await settle();
    expect(deps.readCredentials).not.toHaveBeenCalled();
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(clearSnapshot).not.toHaveBeenCalled();

    loggedIn = false;
    await expect(reader.read({ cacheOnly: true })).resolves.toBeNull();
    await settle();
    expect(deps.readCredentials).not.toHaveBeenCalled();
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(clearSnapshot).not.toHaveBeenCalled();
  });
});
