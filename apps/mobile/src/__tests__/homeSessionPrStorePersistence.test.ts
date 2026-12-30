import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...store.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    }),
  };
});

vi.mock('@react-native-async-storage/async-storage', () => ({ default: storage }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));

import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import {
  __testing,
  clearHomeSessionPrCache,
  homeSessionPrCacheKey,
  hydrateHomeSessionPr,
  readHomeSessionPr,
  refreshHomeSessionPr,
  type HomeSessionPrInfo,
} from '@/session/homeSessionPrStore';

const OFFICIAL_A = 'cindy.mobile.homeSessionPr.v1.user-a';
const OFFICIAL_B = 'cindy.mobile.homeSessionPr.v1.user-b';
const RELAY = {
  relayId: 'relay-a',
  name: 'Relay A',
  baseUrl: 'https://relay-a.example.com',
  credential: 'credential-a',
  signing: null,
};
const KEY = homeSessionPrCacheKey('scope', 'dev-1', 'sess-1');

function info(prNumber: number): HomeSessionPrInfo {
  return {
    ref: {
      id: `pr-${prNumber}`,
      url: `https://github.com/acme/app/pull/${prNumber}`,
      owner: 'acme',
      repo: 'app',
      prNumber,
      sessionId: 'sess-1',
      firstSeenAt: 1,
      lastSeenAt: prNumber,
    },
    status: null,
  };
}

async function persist(userId: string, value: HomeSessionPrInfo | null): Promise<void> {
  refreshHomeSessionPr(KEY, () => Promise.resolve(value), {
    now: Date.now(),
    bypassMinRefetch: true,
    persist: { scope: 'scope', userId, deviceId: 'dev-1', sessionId: 'sess-1', related: false },
  });
  await vi.advanceTimersByTimeAsync(1_200);
}

function storedPrNumbers(key: string): number[] | null {
  const raw = storage.store.get(key);
  if (raw === undefined) return null;
  return (JSON.parse(raw) as { rows: Array<{ value: HomeSessionPrInfo }> }).rows.map((row) => row.value.ref.prNumber);
}

function holdSetItem(): () => void {
  const gate = Promise.withResolvers<void>();
  storage.setItem.mockImplementationOnce(async (key, value) => {
    await gate.promise;
    storage.store.set(key, value);
  });
  return gate.resolve;
}

function holdRemoveItem(): () => void {
  const gate = Promise.withResolvers<void>();
  storage.removeItem.mockImplementationOnce(async (key) => {
    await gate.promise;
    storage.store.delete(key);
  });
  return gate.resolve;
}

function holdGetAllKeys(): () => void {
  const gate = Promise.withResolvers<void>();
  storage.getAllKeys.mockImplementationOnce(async () => {
    await gate.promise;
    return [...storage.store.keys()];
  });
  return gate.resolve;
}

function holdMultiRemove(): () => void {
  const gate = Promise.withResolvers<void>();
  storage.multiRemove.mockImplementationOnce(async (keys) => {
    await gate.promise;
    for (const key of keys) storage.store.delete(key);
  });
  return gate.resolve;
}

describe('homeSessionPrStore persistence ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActiveSelfHostedRelay(null);
    __testing.reset();
    storage.store.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    setActiveSelfHostedRelay(null);
    __testing.reset();
    vi.useRealTimers();
  });

  it.each([
    ['getAllKeys', 'user-b', holdGetAllKeys, OFFICIAL_B],
    ['getAllKeys', 'user-a', holdGetAllKeys, OFFICIAL_A],
    ['multiRemove', 'user-b', holdMultiRemove, OFFICIAL_B],
    ['multiRemove', 'user-a', holdMultiRemove, OFFICIAL_A],
  ])('keeps the cache written while cleanup is held in %s by the next sign-in of %s', async (_name, userId, hold, nextKey) => {
    await persist('user-a', info(1));
    const release = hold();
    const clearing = clearHomeSessionPrCache();
    await persist(userId, info(2));
    release();
    await clearing;
    await vi.advanceTimersByTimeAsync(0);
    expect(storedPrNumbers(nextKey)).toEqual([2]);
    expect([...storage.store.keys()]).toEqual([nextKey]);
  });

  it('does not read back the signed-out cache while cleanup is still pending', async () => {
    await persist('user-a', info(1));
    const release = holdMultiRemove();
    const clearing = clearHomeSessionPrCache();
    const hydrating = hydrateHomeSessionPr('scope', 'user-a');
    await vi.advanceTimersByTimeAsync(0);
    release();
    await clearing;
    await hydrating;
    expect(readHomeSessionPr(KEY)).toBeNull();
  });

  it.each([
    ['setItem', holdSetItem, info(1)],
    ['removeItem', holdRemoveItem, null],
  ])('keeps the snapshot of a new sign-in when an old %s settles late', async (_name, hold, oldValue) => {
    const release = hold();
    await persist('user-a', oldValue);
    await clearHomeSessionPrCache();
    await persist('user-a', info(2));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(storedPrNumbers(OFFICIAL_A)).toEqual([2]);
  });

  it('still removes the key when the list empties within one sign-in', async () => {
    await persist('user-a', info(1));
    expect(storedPrNumbers(OFFICIAL_A)).toEqual([1]);
    await persist('user-a', null);
    expect(storedPrNumbers(OFFICIAL_A)).toBeNull();
  });

  it('keeps the official relay cache when only the relay changes during a write', async () => {
    const release = holdSetItem();
    await persist('user-a', info(1));
    setActiveSelfHostedRelay(RELAY);
    setActiveSelfHostedRelay(null);
    const hydrating = hydrateHomeSessionPr('scope', 'user-a');
    release();
    await hydrating;
    expect(storedPrNumbers(OFFICIAL_A)).toEqual([1]);
    expect(readHomeSessionPr(KEY)?.ref.prNumber).toBe(1);
  });

  it('leaves nothing behind when sign-out follows a relay switch during a write', async () => {
    const release = holdSetItem();
    await persist('user-a', info(1));
    setActiveSelfHostedRelay(RELAY);
    await clearHomeSessionPrCache();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect([...storage.store.keys()]).toEqual([]);
  });
});
