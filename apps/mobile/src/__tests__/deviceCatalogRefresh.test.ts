import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers/registry';

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const catalog = (id: string) => ({ providers: [{ id } as ProviderView] });
const flush = async () => { await vi.advanceTimersByTimeAsync(50); };

describe('catalog invalidation under a slow device link', () => {
  it.each(['cancel', 'clear', 'dispose'] as const)('does not revive blocked work after %s', async (action) => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    let available = false;
    const readProviders = vi.fn(async () => catalog('new'));
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities: async () => null,
      connectionEpoch: () => 1, canRead: () => available });
    refresh.notify('a');
    await flush();
    if (action === 'cancel') refresh.cancel('a');
    else refresh[action]();
    available = true;
    refresh.wake('a');
    refresh.wake();
    await vi.advanceTimersByTimeAsync(30000);
    expect(readProviders).not.toHaveBeenCalled();
    refresh.dispose();
  });
  it('invalidates but does not send background catalog reads to an unavailable peer', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    let available = false;
    const readProviders = vi.fn(async (_id: string) => catalog('new'));
    const readCapabilities = vi.fn(async (_id: string, _agent: string) => null);
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities,
      connectionEpoch: () => 1, canRead: (id) => id !== 'a' || available });
    refresh.notify('a');
    refresh.notify('b');
    await flush();
    expect(readProviders).toHaveBeenCalledExactlyOnceWith('b');
    expect(readCapabilities.mock.calls.every(([id]) => id === 'b')).toBe(true);
    available = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(readProviders).toHaveBeenCalledWith('a');
    refresh.dispose();
  });
  it.each(['peer', 'connection'] as const)('wakes pending work after long backoff on %s recovery without invalidating completed reads', async (scope) => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    let available = false;
    const readProviders = vi.fn(async (id: string) => catalog(id));
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities: async () => null,
      connectionEpoch: () => 1, canRead: (id) => id === 'healthy' || available });
    refresh.notify('pending');
    refresh.notify('healthy');
    await vi.advanceTimersByTimeAsync(60000);
    refresh.wake();
    expect(readProviders).toHaveBeenCalledExactlyOnceWith('healthy');
    const generation = cache.getDeviceProvidersGen('healthy');
    available = true;
    refresh.wake(scope === 'peer' ? 'pending' : undefined);
    await flush();
    expect(readProviders).toHaveBeenCalledTimes(2);
    expect(cache.getCachedDeviceProviders('pending')).toEqual(catalog('pending'));
    refresh.wake();
    await vi.advanceTimersByTimeAsync(30000);
    expect(readProviders).toHaveBeenCalledTimes(2);
    expect(cache.getDeviceProvidersGen('healthy')).toBe(generation);
    refresh.dispose();
  });
  it('does not miss recovery racing the blocked attempt settlement', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    let available = false;
    const readProviders = vi.fn(async () => catalog('new'));
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities: async () => null,
      connectionEpoch: () => 1, canRead: () => available });
    refresh.notify('a');
    vi.advanceTimersByTime(50);
    available = true;
    refresh.wake('a');
    await flush();
    expect(readProviders).toHaveBeenCalledExactlyOnceWith('a');
    refresh.dispose();
  });
  it('coalesces four notifications and serializes a burst during a read without committing stale results', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    const caps = await import('@/session/agentCapabilitiesCache');
    const first = deferred<ReturnType<typeof catalog>>();
    const last = deferred<ReturnType<typeof catalog>>();
    const firstCaps = deferred<unknown>();
    const readProviders = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const readCapabilities = vi.fn().mockReturnValue(firstCaps.promise);
    const published = vi.fn();
    cache.subscribeDeviceProviders('a', published);
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities, connectionEpoch: () => 7 });
    for (let i = 0; i < 4; i++) { refresh.notify('a'); await vi.advanceTimersByTimeAsync(2); }
    await flush();
    expect(readProviders).toHaveBeenCalledTimes(1);
    expect(readCapabilities).toHaveBeenCalledTimes(3);
    const pageRead = vi.fn();
    const joined = caps.fetchAgentCapabilities('a', 'codex', pageRead);
    for (let i = 0; i < 10; i++) refresh.notify('a');
    await flush();
    expect(readProviders).toHaveBeenCalledTimes(1);
    first.resolve(catalog('stale'));
    await flush();
    expect(published).not.toHaveBeenCalled();
    expect(cache.getDeviceFetchEpoch('a')).toBeUndefined();
    expect(readProviders).toHaveBeenCalledTimes(1);
    firstCaps.resolve(null);
    await joined;
    await flush();
    expect(pageRead).not.toHaveBeenCalled();
    expect(readProviders).toHaveBeenCalledTimes(2);
    expect(readCapabilities).toHaveBeenCalledTimes(6);
    last.resolve(catalog('latest'));
    await flush();
    expect(published).toHaveBeenCalledExactlyOnceWith(catalog('latest'));
    expect(cache.getDeviceFetchEpoch('a')).toBe(7);
    refresh.dispose();
  });

  it('a mounted reader waits for the obsolete read instead of bypassing the refresh slot', async () => {
    const cache = await import('@/device-link/deviceProvidersCache');
    const old = deferred<ReturnType<typeof catalog>>();
    const first = cache.fetchDeviceProviders('a', () => old.promise);
    cache.invalidateDeviceProvidersForRefresh('a');
    const fetcher = vi.fn().mockResolvedValue(catalog('latest'));
    const reads = [cache.fetchDeviceProviders('a', fetcher), cache.fetchDeviceProviders('a', fetcher)];
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    old.resolve(catalog('obsolete'));
    await first;
    await Promise.all(reads);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getCachedDeviceProviders('a')).toEqual(catalog('latest'));
  });

  it.each([
    ['ordinary', 'resolve', 'background-first'], ['ordinary', 'reject', 'background-first'],
    ['fresh', 'resolve', 'background-first'], ['fresh', 'reject', 'background-first'],
    ['ordinary', 'resolve', 'fresh-first'], ['ordinary', 'reject', 'fresh-first'],
    ['fresh', 'resolve', 'fresh-first'], ['fresh', 'reject', 'fresh-first'],
  ])('shares one replacement after an obsolete %s read %ss with %s', async (kind, outcome, order) => {
    const cache = await import('@/device-link/deviceProvidersCache');
    const old = deferred<ReturnType<typeof catalog>>();
    const replacement = deferred<ReturnType<typeof catalog>>();
    const first = (kind === 'fresh' ? cache.fetchDeviceProvidersFresh : cache.fetchDeviceProviders)(
      'a', () => old.promise,
    ).catch(() => undefined);
    cache.invalidateDeviceProvidersForRefresh('a');
    const generation = cache.getDeviceProvidersGen('a');
    const fetcher = vi.fn(() => replacement.promise);
    const read = () => cache.fetchDeviceProviders('a', fetcher);
    const fresh = () => cache.fetchDeviceProvidersFresh('a', fetcher);
    const readers = order === 'background-first' ? [read(), fresh()] : [fresh(), read()];
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    if (outcome === 'reject') old.reject(new Error('timeout'));
    else old.resolve(catalog('obsolete'));
    await first;
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getDeviceProvidersGen('a')).toBe(generation);
    expect(cache.getCachedDeviceProviders('a')).toBeUndefined();
    replacement.resolve(catalog('latest'));
    expect(await Promise.all(readers)).toEqual([catalog('latest'), catalog('latest')]);
    expect(cache.getCachedDeviceProviders('a')).toEqual(catalog('latest'));
  });

  it('failed or cancelled reads cannot block another peer or resurrect a disposed owner', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    const slow = deferred<ReturnType<typeof catalog>>();
    const readProviders = vi.fn((id: string) => id === 'a' ? slow.promise : Promise.resolve(catalog(id)));
    const refresh = createDeviceCatalogRefresh({ readProviders, readCapabilities: async () => null, connectionEpoch: () => 1 });
    refresh.notify('a');
    refresh.notify('b');
    await flush();
    expect(cache.getCachedDeviceProviders('b')).toEqual(catalog('b'));
    refresh.notify('a');
    refresh.dispose();
    slow.resolve(catalog('old-owner'));
    await flush();
    expect(cache.getCachedDeviceProviders('a')).toBeUndefined();
    expect(readProviders).toHaveBeenCalledTimes(2);
    const nextRead = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(catalog('new-owner'));
    const next = createDeviceCatalogRefresh({ readProviders: nextRead, readCapabilities: async () => null, connectionEpoch: () => 2 });
    next.notify('a');
    await flush();
    expect(cache.getDeviceFetchEpoch('a')).toBeUndefined();
    next.notify('a');
    await flush();
    expect(nextRead).toHaveBeenCalledTimes(2);
    expect(cache.getCachedDeviceProviders('a')).toEqual(catalog('new-owner'));
    expect(cache.getDeviceFetchEpoch('a')).toBe(2);
    next.dispose();
  });

  it('capability waiters are fenced when an account changes before the old read settles', async () => {
    const caps = await import('@/session/agentCapabilitiesCache');
    const old = deferred<unknown>();
    const oldRead = caps.fetchAgentCapabilities('a', 'pi', () => old.promise);
    await flush();
    caps.evictAgentCapabilitiesForDevice('a');
    const staleFetcher = vi.fn();
    const staleWaiter = caps.fetchAgentCapabilities('a', 'pi', staleFetcher).catch((e) => e.message);
    caps.resetAgentCapabilitiesCache();
    const freshFetcher = vi.fn().mockResolvedValue('fresh');
    const current = caps.fetchAgentCapabilities('a', 'pi', freshFetcher);
    old.resolve('stale');
    await oldRead;
    expect(await staleWaiter).toBe('Capabilities read superseded');
    expect(await current).toBe('fresh');
    expect(staleFetcher).not.toHaveBeenCalled();
    expect(freshFetcher).toHaveBeenCalledTimes(1);
  });

  it('suspend preserves pending catalog work for wake and emits stale instead of fresh-invalidate', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    let available = true;
    const inFlight = deferred<ReturnType<typeof catalog>>();
    const readProviders = vi.fn()
      .mockImplementationOnce(() => inFlight.promise)
      .mockResolvedValueOnce(catalog('recovered'));
    const genReasons: string[] = [];
    const offConsumer = cache.subscribeDeviceProviders('a', () => undefined);
    const offGen = cache.subscribeDeviceProvidersGen('a', (reason) => genReasons.push(reason));
    const refresh = createDeviceCatalogRefresh({
      readProviders,
      readCapabilities: async () => null,
      connectionEpoch: () => 1,
      canRead: () => available,
    });
    try {
      refresh.notify('a', 'catalog');
      await flush();
      expect(readProviders).toHaveBeenCalledTimes(1);
      available = false;
      refresh.suspend('a');
      expect(genReasons.at(-1)).toBe('stale');

      inFlight.resolve(catalog('stale-reply'));
      await flush();
      expect(cache.getCachedDeviceProviders('a')).toBeUndefined();

      available = true;
      refresh.wake('a');
      await flush();
      expect(readProviders).toHaveBeenCalledTimes(2);
      expect(cache.getCachedDeviceProviders('a')).toEqual(catalog('recovered'));
    } finally {
      offConsumer();
      offGen();
      refresh.dispose();
    }
  });

  it('suspend drops deferred catalog work on wake if all consumers unsubscribed while offline', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    let available = true;
    const inFlight = deferred<ReturnType<typeof catalog>>();
    const readProviders = vi.fn()
      .mockImplementationOnce(() => inFlight.promise)
      .mockResolvedValueOnce(catalog('should-not-read'));
    const readCapabilities = vi.fn(async () => null);
    const offConsumer = cache.subscribeDeviceProviders('a', () => undefined);
    const refresh = createDeviceCatalogRefresh({
      readProviders,
      readCapabilities,
      connectionEpoch: () => 1,
      canRead: () => available,
    });
    try {
      refresh.notify('a', 'catalog');
      await flush();
      expect(readProviders).toHaveBeenCalledTimes(1);
      const capCallsBeforeSuspend = readCapabilities.mock.calls.length;

      available = false;
      refresh.suspend('a');
      offConsumer();
      inFlight.resolve(catalog('stale-reply'));
      await flush();

      available = true;
      refresh.wake('a');
      await vi.advanceTimersByTimeAsync(1000);
      expect(readProviders).toHaveBeenCalledTimes(1);
      expect(readCapabilities).toHaveBeenCalledTimes(capCallsBeforeSuspend);
      expect(refresh.deviceIds()).toEqual([]);
    } finally {
      offConsumer();
      refresh.dispose();
    }
  });

  it('does not broadcast internal Catalog refresh superseded cancellations to error listeners', async () => {
    const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
    const cache = await import('@/device-link/deviceProvidersCache');
    const caps = await import('@/session/agentCapabilitiesCache');
    let available = true;
    const errors: unknown[] = [];
    const offError = cache.subscribeDeviceProvidersError('a', (err) => errors.push(err));
    const oldRead = deferred<ReturnType<typeof catalog>>();
    const initial = cache.fetchDeviceProviders('a', () => oldRead.promise);
    const readProviders = vi.fn(async () => catalog('new'));
    const refresh = createDeviceCatalogRefresh({
      readProviders,
      readCapabilities: async () => null,
      connectionEpoch: () => 1,
      canRead: () => available,
    });
    try {
      refresh.notify('a', 'catalog');
      await flush();
      available = false;
      caps.evictAgentCapabilitiesForDevice('a');
      oldRead.resolve(catalog('old'));
      await initial;
      await flush();
      expect(errors).toEqual([]);
      expect(readProviders).not.toHaveBeenCalled();
    } finally {
      offError();
      refresh.dispose();
    }
  });
});

it('lets an invalidated provider read proceed once and shares its replacement during a push burst', async () => {
  const caps = await import('@/session/agentCapabilitiesCache');
  const { createDeviceCatalogRefresh } = await import('@/device-link/deviceCatalogRefresh');
  const jobs = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
  let count = 0;
  const request = () => caps.fetchAgentCapabilities('mobile', 'codex', () => jobs[count++]!.promise);
  const refresh = createDeviceCatalogRefresh({
    readProviders: async () => catalog('next'), readCapabilities: async () => null, connectionEpoch: () => 1,
  });
  try {
    const old = request();
    await vi.advanceTimersByTimeAsync(1);
    refresh.notify('mobile', 'catalog', 'provider-push');
    const fresh = request();
    const shared = request();
    await vi.advanceTimersByTimeAsync(1);
    expect(count).toBe(2);
    refresh.notify('mobile', 'catalog', 'provider-push');
    const latest = request();
    await vi.advanceTimersByTimeAsync(1);
    expect(count).toBe(2);
    jobs[1]!.resolve('new');
    await expect(Promise.all([fresh, shared])).resolves.toEqual(['new', 'new']);
    await vi.advanceTimersByTimeAsync(1);
    expect(count).toBe(3);
    jobs[2]!.resolve('latest');
    await expect(latest).resolves.toBe('latest');
    jobs[0]!.resolve('old');
    await old;
  } finally {
    refresh.dispose();
  }
});

it('keeps local-only capability invalidation serialized while the link could share the old call', async () => {
  const caps = await import('@/session/agentCapabilitiesCache');
  const pending = deferred<unknown>();
  const old = caps.fetchAgentCapabilities('local', 'pi', () => pending.promise);
  await flush();
  caps.markAgentCapabilitiesStaleForDevice('local');
  const read = vi.fn(async () => 'new');
  const latest = caps.fetchAgentCapabilities('local', 'pi', read);
  await flush();
  expect(read).not.toHaveBeenCalled();
  pending.resolve('old');
  await old;
  await expect(latest).resolves.toBe('new');
});
