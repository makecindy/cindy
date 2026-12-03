import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ProvidersSnapshot } from '@/lib/providersSnapshotStore';

const mocks = vi.hoisted(() => ({
  beginCapabilities: vi.fn(),
  commitCapabilities: vi.fn(),
  capabilitiesCurrent: vi.fn(),
  loadCapabilities: vi.fn(),
  beginProviders: vi.fn(),
  commitProviders: vi.fn(),
  failProviders: vi.fn(),
  providersCurrent: vi.fn(),
  loadProviders: vi.fn(),
  initializeVisibility: vi.fn(),
  initializationFailure: vi.fn(),
  cachedProviders: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  beginLocalCapabilitiesRefresh: mocks.beginCapabilities,
  commitLocalCapabilitiesSnapshot: mocks.commitCapabilities,
  isLocalCapabilitiesRefreshCurrent: mocks.capabilitiesCurrent,
  loadLocalCapabilitiesSnapshot: mocks.loadCapabilities,
}));

vi.mock('@/lib/providersSnapshotStore', () => ({
  beginProvidersRefresh: mocks.beginProviders,
  commitProvidersSnapshot: mocks.commitProviders,
  failProvidersRefresh: mocks.failProviders,
  getCachedProvidersSnapshot: mocks.cachedProviders,
  isProvidersRefreshCurrent: mocks.providersCurrent,
  loadProvidersSnapshot: mocks.loadProviders,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: mocks.warn }),
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  migrateModelVisibilityDefaults: mocks.initializeVisibility,
  getModelVisibilityInitializationFailure: mocks.initializationFailure,
}));

import { preloadLocalCatalogSnapshot, refreshLocalCatalogSnapshot, startLocalCatalogRecovery, withSubscriptionDisplayModels } from '@/lib/localCatalogSnapshot';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getLocalCatalogFailure, setLocalCatalogFailure } from '@/lib/localCatalogLoadState';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('local catalog recovery lifecycle', () => {
  let stop: () => void;
  let events: EventTarget;
  const snapshot = { dataOwnerId: 'owner-a', ownerGeneration: 7, providers: [], providerOrder: [] };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-a', 7);
    setLocalCatalogFailure(getDataOwnerGeneration(), null);
    mocks.beginProviders.mockReturnValue(1);
    mocks.beginCapabilities.mockReturnValue(1);
    mocks.providersCurrent.mockReturnValue(true);
    mocks.capabilitiesCurrent.mockReturnValue(true);
    mocks.loadProviders.mockResolvedValue(snapshot);
    mocks.loadCapabilities.mockResolvedValue([]);
    mocks.initializeVisibility.mockResolvedValue(false);
    mocks.initializationFailure.mockReturnValue('legacy-busy');
    mocks.cachedProviders.mockReturnValue(null);
    events = new EventTarget();
    vi.stubGlobal('window', events);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    stop = startLocalCatalogRecovery();
  });

  afterEach(() => {
    stop();
    setLocalCatalogFailure(getDataOwnerGeneration(), null);
    setDataOwnerGeneration(null, 0);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('recovers after the three startup attempts without another catalog event, preserving legacy off switches', async () => {
    const legacyKey = 'xdt:modelVisibilityPrefs:v1';
    const legacy = JSON.stringify({ 'pi:xd:hidden': false });
    const saved = new Map<string, string>([[legacyKey, legacy]]);
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => { saved.set(key, value); },
      removeItem: (key: string) => { saved.delete(key); },
    };
    let exclusive = false;
    const sync = vi.fn(async () => undefined);
    Object.assign(events, { localStorage: storage, electronAPI: { maker: {
      syncModelVisibility: sync,
      claimLegacyModelVisibilityOwner: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 7,
        canWriteOwnerScoped: true, claimed: true, claimedByOtherOwner: false,
        canInitialize: exclusive, profileOrigin: 'existing' }),
    } } });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => boolean) => run() } });
    vi.resetModules();
    const prefs = await vi.importActual<typeof import('@/state/modelVisibilityPrefs')>('@/state/modelVisibilityPrefs');
    const models = Array.from({ length: 29 }, (_,i) => ({ id: i === 0 ? 'hidden' : `model-${i}`, defaultEnabled: true }));
    const provider = { id: 'xd', agents: ['pi'], routing: {}, models: { pi: models } } as unknown as ProviderView;
    const catalog = { ...snapshot, providers: [provider] };
    mocks.loadProviders.mockResolvedValue(catalog);
    mocks.initializeVisibility.mockImplementation(prefs.migrateModelVisibilityDefaults);
    mocks.initializationFailure.mockImplementation(prefs.getModelVisibilityInitializationFailure);
    try {
      await prefs.setModelVisibilityOwner('owner-a', 7, 'cloud');
      const preload = preloadLocalCatalogSnapshot();
      await vi.advanceTimersByTimeAsync(1_000);
      await preload;
      expect(mocks.loadProviders).toHaveBeenCalledTimes(3);
      expect(mocks.commitProviders).not.toHaveBeenCalled();
      expect(getLocalCatalogFailure()?.reason).toBe('legacy-busy');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.loadProviders).toHaveBeenCalledTimes(4);
      exclusive = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mocks.commitProviders).toHaveBeenCalledExactlyOnceWith(1, catalog);
      expect(prefs.isModelEnabled('pi', 'xd', models[0]!)).toBe(false);
      expect(prefs.isModelEnabled('pi', 'xd', models[1]!)).toBe(true);
      expect(saved.get(legacyKey)).toBe(legacy);
      expect(getLocalCatalogFailure()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally { prefs.__resetForTest(); }
  });

  // Unit, restart/read-failure regression: a successful catalog can still contain
  // a disconnected native provider after a CLI failure. Existing recovery only
  // covered rejected IPC/storage reads. Returning to the window must re-read it,
  // publish the recovered connection, and leave no polling after unmount.
  it.each(['focus', 'online', 'visibilitychange'])('rechecks a disconnected native provider on %s even after a successful catalog read', async signal => {
    const disconnected = { ...snapshot, providers: [{ id: 'openai', connected: false, subscriptionReadUnavailable: true } as ProviderView] };
    const recovered = { ...snapshot, providers: [{ id: 'openai', connected: true } as ProviderView] };
    mocks.cachedProviders.mockReturnValue(disconnected);
    mocks.loadProviders.mockResolvedValue(recovered);
    mocks.initializeVisibility.mockResolvedValue(true);
    (signal === 'visibilitychange' ? document : events).dispatchEvent(new Event(signal));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.commitProviders).toHaveBeenCalledWith(1, recovered);
    expect(getLocalCatalogFailure()).toBeNull();
    stop();
    stop = () => {};
    mocks.loadProviders.mockClear();
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.loadProviders).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Unit, PR #10223 review: the account activity stream includes every lease and
  // quota update. Configuration already has App's onProvidersChanged path.
  it('does not subscribe catalog recovery to ordinary account activity', async () => {
    stop();
    const onChanged = vi.fn();
    Object.assign(events, { electronAPI: { subscriptionAccounts: { onChanged } } });
    stop = startLocalCatalogRecovery();
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.cachedProviders.mockReturnValue(snapshot);
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.loadProviders).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    stop();
    stop = () => {};
    expect(vi.getTimerCount()).toBe(0);
  });

  // The old connected=false trigger could not distinguish an intentional
  // disconnect from a failed CLI read. Only the latter may start recovery.
  it.each(['openai', 'anthropic'])('leaves a deliberately disconnected %s idle', async id => {
    mocks.cachedProviders.mockReturnValue({ ...snapshot, providers: [{ id, connected: false }] });
    for (const signal of ['focus', 'online', 'visibilitychange']) {
      (signal === 'visibilitychange' ? document : events).dispatchEvent(new Event(signal));
    }
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Minimum regression: startup commits a successful catalog containing an
  // unreadable pool; no user/online/account event follows. Use the existing
  // bounded timer and fake time to prove recovery after the 3-second CLI cache.
  it.each([false, true])('recovers a transient pool read without another foreground event (connected=%s)', async connected => {
    const unreadable = { ...snapshot, providers: [{ id: 'openai', connected, subscriptionReadUnavailable: true } as ProviderView] };
    const recovered = { ...snapshot, providers: [{ id: 'openai', connected: true } as ProviderView] };
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.loadProviders.mockResolvedValueOnce(unreadable).mockResolvedValueOnce(unreadable).mockResolvedValue(recovered);
    await refreshLocalCatalogSnapshot();
    expect(getLocalCatalogFailure()).toBeNull();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(mocks.commitProviders).toHaveBeenLastCalledWith(1, recovered);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Unit, #14931: a successful read with retained display entries must not schedule another IPC.
  it('shows a stale catalog after a successful read without polling for failed reads', async () => {
    const provider = { id: 'openai', connected: true, subscriptionModelsConfirmedAt: 123,
      subscriptionDisplayModels: { codex: [{ id: 'retained' }] } } as ProviderView;
    mocks.loadProviders.mockResolvedValue({ ...snapshot, providers: [provider] });
    mocks.initializeVisibility.mockResolvedValue(true);
    await refreshLocalCatalogSnapshot();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(1);
    expect(withSubscriptionDisplayModels(provider)).toMatchObject({
      subscriptionReadUnavailable: true, models: provider.subscriptionDisplayModels,
    });
  });

  it('recovers a transient catalog preloaded before the lifecycle mounted', async () => {
    stop();
    mocks.cachedProviders.mockReturnValue({ ...snapshot, providers: [{ id: 'openai', connected: false, subscriptionReadUnavailable: true } as ProviderView] });
    mocks.initializeVisibility.mockResolvedValue(true);
    stop = startLocalCatalogRecovery();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.commitProviders).toHaveBeenCalledWith(1, snapshot);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['hidden', 'owner-changed', 'unmounted'] as const)('stops transient pool recovery when %s', async end => {
    const unreadable = { ...snapshot, providers: [{ id: 'openai', connected: false, subscriptionReadUnavailable: true } as ProviderView] };
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.loadProviders.mockResolvedValue(unreadable);
    mocks.cachedProviders.mockReturnValue(unreadable);
    await refreshLocalCatalogSnapshot();
    mocks.loadProviders.mockClear();
    if (end === 'hidden') {
      Object.assign(document, { visibilityState: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      events.dispatchEvent(new Event('online'));
      events.dispatchEvent(new Event('focus'));
    } else if (end === 'owner-changed') {
      setDataOwnerGeneration('owner-b', 8);
    } else {
      stop(); stop = () => {};
    }
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    if (end === 'hidden') {
      Object.assign(document, { visibilityState: 'visible' });
      mocks.loadProviders.mockResolvedValue(snapshot);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.loadProviders).toHaveBeenCalledOnce();
      expect(mocks.commitProviders).toHaveBeenLastCalledWith(1, snapshot);
    }
  });

  // 2026-11-20: an outage outlasting the first minute left the picker stale until the user
  // refocused. Network-type failures keep a once-a-minute tail, still bounded (5 + 10 retries).
  it('bounds retries of an unreadable pool without failing the whole catalog', async () => {
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.loadProviders.mockResolvedValue({ ...snapshot, providers: [{ id: 'openai', connected: false, subscriptionReadUnavailable: true } as ProviderView] });
    await refreshLocalCatalogSnapshot();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(16);
    expect(getLocalCatalogFailure()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 2026-11-20: after an outage Main kept failed model sources on a 5-minute failure cooldown.
  // Recovery evidence (OS online event, or an unreadable account reading again) must reach Main.
  it.each([
    { wasConnected: true, remainsUnreadable: false, recovered: true },
    { wasConnected: false, remainsUnreadable: true, recovered: true },
    { wasConnected: true, remainsUnreadable: true, recovered: false },
  ])('reports recovery when connected=$wasConnected and the next snapshot remains unreadable=$remainsUnreadable',
    async ({ wasConnected, remainsUnreadable, recovered }) => {
      const requestRefresh = vi.fn(async (_trigger: string) => ({ ok: true }));
      Object.assign(events, { electronAPI: { maker: { requestProviderModelsAutoRefresh: requestRefresh } } });
      // PR #11754 review: another source can still be unavailable; so can a sibling account.
      const claude = { id: 'anthropic', connected: true, subscriptionReadUnavailable: true } as ProviderView;
      const unreadable = { ...snapshot, providers: [claude, { id: 'openai', connected: wasConnected, subscriptionReadUnavailable: true } as ProviderView] };
      const readable = { ...snapshot, providers: [claude, {
        id: 'openai', connected: true, ...(remainsUnreadable ? { subscriptionReadUnavailable: true } : {}),
      } as ProviderView] };
      mocks.initializeVisibility.mockResolvedValue(true);
      mocks.commitProviders.mockImplementation((_generation: number, next: ProvidersSnapshot) => mocks.cachedProviders.mockReturnValue(next));
      mocks.loadProviders.mockResolvedValueOnce(unreadable).mockResolvedValue(readable);
      await refreshLocalCatalogSnapshot();
      expect(requestRefresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(requestRefresh.mock.calls).toEqual(recovered ? [['network-restored']] : []);
      await refreshLocalCatalogSnapshot();
      expect(requestRefresh.mock.calls).toEqual(recovered ? [['network-restored']] : []);
      events.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(requestRefresh).toHaveBeenCalledTimes(recovered ? 2 : 1);
    });

  it('bounds automatic retries and recovers when the user returns after fixing storage', async () => {
    mocks.initializationFailure.mockReturnValue('storage-quota');
    await refreshLocalCatalogSnapshot();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(6);
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(getLocalCatalogFailure()?.reason).toBe('storage-quota');
    mocks.initializeVisibility.mockResolvedValue(true);
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.commitProviders).toHaveBeenCalledOnce();
    expect(getLocalCatalogFailure()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not keep retrying corrupt preferences but allows an explicit retry after repair', async () => {
    mocks.initializationFailure.mockReturnValue('preferences-corrupt');
    await refreshLocalCatalogSnapshot();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).toHaveBeenCalledOnce();
    expect(getLocalCatalogFailure()?.reason).toBe('preferences-corrupt');
    mocks.initializeVisibility.mockResolvedValue(true);
    await expect(refreshLocalCatalogSnapshot()).resolves.toBe(true);
    expect(getLocalCatalogFailure()).toBeNull();
  });

  it('does not carry a failed account retry or error across an owner generation change', async () => {
    await refreshLocalCatalogSnapshot();
    setDataOwnerGeneration('owner-b', 8);
    expect(getLocalCatalogFailure()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.loadProviders).toHaveBeenCalledOnce();
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.loadProviders.mockResolvedValue({ ...snapshot, dataOwnerId: 'owner-b', ownerGeneration: 8 });
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.commitProviders).toHaveBeenCalledOnce();
  });

  it('stops an old preload instead of spending its remaining attempts in a different account', async () => {
    const preload = preloadLocalCatalogSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    setDataOwnerGeneration('owner-b', 8);
    await vi.advanceTimersByTimeAsync(60_000);
    await preload;
    expect(mocks.loadProviders).toHaveBeenCalledOnce();
    expect(mocks.commitProviders).not.toHaveBeenCalled();
  });

  it('retries a snapshot invalidated only by an independent capability refresh', async () => {
    mocks.capabilitiesCurrent.mockReturnValue(false);
    await refreshLocalCatalogSnapshot();
    mocks.capabilitiesCurrent.mockReturnValue(true);
    mocks.initializeVisibility.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.commitProviders).toHaveBeenCalledOnce();
  });

  it('removes retry timers and window listeners when the owning UI is disposed', async () => {
    await refreshLocalCatalogSnapshot();
    stop();
    stop = () => {};
    events.dispatchEvent(new Event('focus'));
    events.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.loadProviders).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('refreshLocalCatalogSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    let providerGeneration = 0;
    let capabilitiesGeneration = 0;
    mocks.beginProviders.mockImplementation(() => ++providerGeneration);
    mocks.beginCapabilities.mockImplementation(() => ++capabilitiesGeneration);
    mocks.providersCurrent.mockReturnValue(true);
    mocks.capabilitiesCurrent.mockReturnValue(true);
    mocks.commitProviders.mockReturnValue(true);
    mocks.commitCapabilities.mockReturnValue(true);
    mocks.initializeVisibility.mockResolvedValue(true);
    mocks.initializationFailure.mockReturnValue(null);
    setDataOwnerGeneration(null, 0);
    setLocalCatalogFailure(getDataOwnerGeneration(), null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the last valid snapshot when any member of the refresh fails', async () => {
    mocks.loadProviders.mockRejectedValueOnce(new Error('provider IPC failed'));
    mocks.loadCapabilities.mockResolvedValueOnce([]);

    await expect(refreshLocalCatalogSnapshot()).resolves.toBe(false);
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(mocks.commitCapabilities).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.failProviders).toHaveBeenCalledWith(1);
  });

  it('keeps the last valid snapshot when capabilities loading fails', async () => {
    mocks.loadProviders.mockResolvedValueOnce({ providers: [{ id: 'provider-old' }] });
    mocks.loadCapabilities.mockRejectedValueOnce(new Error('Pi capability IPC failed'));

    await expect(refreshLocalCatalogSnapshot()).resolves.toBe(false);
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(mocks.commitCapabilities).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.failProviders).toHaveBeenCalledWith(1);
  });

  it('waits for sibling reads after a failure before starting the trailing round', async () => {
    const slow = deferred<unknown[]>();
    mocks.loadProviders.mockRejectedValueOnce(new Error('failed')).mockResolvedValue({ providers: [] });
    mocks.loadCapabilities.mockReturnValueOnce(slow.promise).mockResolvedValue([]);
    const first = refreshLocalCatalogSnapshot();
    await vi.waitFor(() => expect(mocks.loadProviders).toHaveBeenCalledOnce());
    const latest = refreshLocalCatalogSnapshot();
    await Promise.resolve();
    expect(mocks.loadProviders).toHaveBeenCalledOnce();
    slow.resolve([]);
    await Promise.all([first, latest]);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(2);
    expect(mocks.commitProviders).toHaveBeenCalledOnce();
    expect(mocks.failProviders).not.toHaveBeenCalled();
  });

  it('does not commit capabilities when the provider snapshot owner is stale', async () => {
    const providers = {
      dataOwnerId: 'owner-b',
      ownerGeneration: 2,
      providers: [{ id: 'owner-b-provider' }],
      providerOrder: ['owner-b-provider'],
    };
    mocks.loadProviders.mockResolvedValueOnce(providers);
    mocks.loadCapabilities.mockResolvedValueOnce([]);
    mocks.providersCurrent.mockImplementation((_token, snapshot) => snapshot !== providers);

    await expect(refreshLocalCatalogSnapshot()).resolves.toBe(false);
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(mocks.commitCapabilities).not.toHaveBeenCalled();
  });

  it('coalesces repeated invalidations into one trailing read and never commits the stale round', async () => {
    const oldProviders = deferred<ProvidersSnapshot>();
    const oldCapabilities = deferred<unknown[]>();
    const newProviders = deferred<ProvidersSnapshot>();
    const providerSnapshot = (id: string): ProvidersSnapshot => ({
      dataOwnerId: 'owner-a', ownerGeneration: 7, providers: [{ id } as ProviderView], providerOrder: [id],
    });
    const newCapabilities = deferred<unknown[]>();
    mocks.loadProviders
      .mockReturnValueOnce(oldProviders.promise)
      .mockReturnValueOnce(newProviders.promise);
    mocks.loadCapabilities
      .mockReturnValueOnce(oldCapabilities.promise)
      .mockReturnValueOnce(newCapabilities.promise);

    const oldRefresh = refreshLocalCatalogSnapshot();
    await vi.waitFor(() => expect(mocks.loadProviders).toHaveBeenCalledTimes(1));
    const duplicates = Array.from({ length: 20 }, () => refreshLocalCatalogSnapshot());
    const newRefresh = refreshLocalCatalogSnapshot();
    expect(mocks.loadProviders).toHaveBeenCalledTimes(1);
    oldProviders.resolve(providerSnapshot('old-provider'));
    oldCapabilities.resolve([['codex', { availableModels: [{ id: 'old-model' }] }]]);
    await vi.waitFor(() => expect(mocks.loadProviders).toHaveBeenCalledTimes(2));
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    newProviders.resolve(providerSnapshot('new-provider'));
    newCapabilities.resolve([['codex', { availableModels: [{ id: 'new-model' }] }]]);
    await expect(newRefresh).resolves.toBe(true);

    await expect(oldRefresh).resolves.toBe(true);
    await Promise.all(duplicates);
    expect(mocks.loadCapabilities).toHaveBeenCalledTimes(2);

    expect(mocks.commitProviders).toHaveBeenCalledTimes(1);
    expect(mocks.commitProviders.mock.calls[0]?.[1]).toEqual(providerSnapshot('new-provider'));
    expect(mocks.commitCapabilities).toHaveBeenCalledTimes(1);
  });

  it('does not make a new owner wait for the old owner and drops the old queued refresh', async () => {
    const old = deferred<unknown[]>();
    mocks.loadProviders.mockReturnValueOnce(old.promise).mockResolvedValue({ providers: [] });
    mocks.loadCapabilities.mockResolvedValue([]);
    const first = refreshLocalCatalogSnapshot();
    await vi.waitFor(() => expect(mocks.loadProviders).toHaveBeenCalledOnce());
    const obsolete = refreshLocalCatalogSnapshot();
    setDataOwnerGeneration('new-owner');
    await expect(refreshLocalCatalogSnapshot()).resolves.toBe(true);
    old.resolve([]);
    await Promise.all([first, obsolete]);
    expect(mocks.loadProviders).toHaveBeenCalledTimes(2);
    expect(mocks.commitProviders).toHaveBeenCalledOnce();
    setDataOwnerGeneration(null);
  });

  it('waits for visibility initialization and rechecks ownership before publishing either snapshot', async () => {
    const initialization = deferred<boolean>();
    const providers = { dataOwnerId: 'owner-a', ownerGeneration: 1, providers: [], providerOrder: [] };
    mocks.loadProviders.mockResolvedValueOnce(providers);
    mocks.loadCapabilities.mockResolvedValueOnce([]);
    mocks.initializeVisibility.mockReturnValueOnce(initialization.promise);
    const refresh = refreshLocalCatalogSnapshot();
    await vi.waitFor(() => expect(mocks.initializeVisibility).toHaveBeenCalledOnce());
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(mocks.commitCapabilities).not.toHaveBeenCalled();
    mocks.providersCurrent.mockReturnValue(false);
    expect(mocks.initializeVisibility.mock.calls[0]?.[3]()).toBe(false);
    initialization.resolve(true);
    await expect(refresh).resolves.toBe(false);
    expect(mocks.commitProviders).not.toHaveBeenCalled();
    expect(mocks.commitCapabilities).not.toHaveBeenCalled();
  });

  it.each(['new', 'existing'] as const)('publishes a shared %s profile with no legacy preferences and preserves scoped choices', async (profileOrigin) => {
    const legacyKey = 'xdt:modelVisibilityPrefs:v1';
    const mapKey = `${legacyKey}.owner.owner-a`;
    const saved = new Map<string, string>([[mapKey, JSON.stringify({ 'pi:xd:hidden': false })]]);
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => { saved.set(key, value); },
      removeItem: (key: string) => { saved.delete(key); },
    };
    const sync = vi.fn(async () => undefined);
    const listeners = new Set<(event: StorageEvent) => void>();
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => boolean) => run() } });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      localStorage: storage,
      addEventListener: (_type: string, listener: (event: StorageEvent) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: StorageEvent) => void) => listeners.delete(listener),
      electronAPI: { maker: {
        syncModelVisibility: sync,
        claimLegacyModelVisibilityOwner: () => ({
          dataOwnerId: 'owner-a', ownerGeneration: 1, canWriteOwnerScoped: true,
          claimed: true, claimedByOtherOwner: false, canInitialize: false, profileOrigin,
        }),
      } },
    });
    vi.resetModules();
    const prefs = await vi.importActual<typeof import('@/state/modelVisibilityPrefs')>('@/state/modelVisibilityPrefs');
    prefs.__resetForTest();
    // The reset clears preference keys; restore the existing scoped choice.
    storage.setItem(mapKey, JSON.stringify({ 'pi:xd:hidden': false }));
    try {
      await prefs.setModelVisibilityOwner('owner-a', 1, 'cloud');
      const provider = { id: 'xd', agents: ['pi'], routing: {}, models: { pi: [
        { id: 'recommended', defaultEnabled: true }, { id: 'hidden', defaultEnabled: true },
      ] } } as unknown as ProviderView;
      const snapshot = { dataOwnerId: 'owner-a', ownerGeneration: 1, providers: [provider], providerOrder: ['xd'] };
      mocks.loadProviders.mockResolvedValue(snapshot);
      mocks.loadCapabilities.mockResolvedValue([]);
      mocks.initializeVisibility.mockImplementation(prefs.migrateModelVisibilityDefaults);
      mocks.initializationFailure.mockImplementation(prefs.getModelVisibilityInitializationFailure);
      await expect(refreshLocalCatalogSnapshot()).resolves.toBe(true);
      expect(mocks.commitProviders).toHaveBeenCalledWith(expect.anything(), snapshot);
      expect(prefs.isModelEnabled('pi', 'xd', { id: 'recommended', defaultEnabled: true })).toBe(true);
      expect(prefs.isModelEnabled('pi', 'xd', { id: 'hidden', defaultEnabled: true })).toBe(false);
      expect(saved.get(`${legacyKey}.migration-complete.owner.owner-a`)).toBeUndefined();
      expect(sync).toHaveBeenLastCalledWith('owner-a', 1, { 'pi:xd:hidden': false },
        expect.not.objectContaining({ pending: true }));

      // A concurrent old window can create legacy data later: do not lose its
      // choices or continue presenting uninitialized defaults as ready.
      storage.setItem(legacyKey, JSON.stringify({ 'pi:xd:recommended': false }));
      for (const listener of listeners) listener({ key: legacyKey, storageArea: storage } as unknown as StorageEvent);
      await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith('owner-a', 1,
        { 'pi:xd:hidden': false }, expect.objectContaining({ pending: true })));
      expect(prefs.isModelEnabled('pi', 'xd', { id: 'recommended', defaultEnabled: true })).toBe(false);
      await expect(refreshLocalCatalogSnapshot()).resolves.toBe(false);
      expect(storage.getItem(legacyKey)).toBe(JSON.stringify({ 'pi:xd:recommended': false }));
    } finally {
      prefs.__resetForTest();
    }
  });

  it.each([
    ['storage', true], ['lock', true], ['storage', false], ['lock', false],
  ] as const)('propagates real %s initialization failures through preload (recovers: %s)', async (failure, recovers) => {
    vi.useFakeTimers();
    const saved = new Map<string, string>();
    let rejectWrite = false;
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      removeItem: (key: string) => { saved.delete(key); },
      setItem: (key: string, value: string) => {
        if (rejectWrite) throw new Error('storage full');
        saved.set(key, value);
      },
    };
    const sync = vi.fn(async () => undefined);
    let rejectLock = false;
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => boolean) => {
      if (rejectLock) throw new Error('lock unavailable');
      return run();
    } } });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', { localStorage: storage, electronAPI: { maker: {
      syncModelVisibility: sync,
      claimLegacyModelVisibilityOwner: () => ({
        dataOwnerId: 'owner-a', ownerGeneration: 1, canWriteOwnerScoped: true,
        claimed: true, claimedByOtherOwner: false, canInitialize: true, profileOrigin: 'new',
      }),
    } } });
    const prefs = await vi.importActual<typeof import('@/state/modelVisibilityPrefs')>('@/state/modelVisibilityPrefs');
    prefs.__resetForTest();
    try {
      await prefs.setModelVisibilityOwner('owner-a', 1, 'cloud');
      const provider: ProviderView = {
        id: 'xd', name: 'Cindy AI', source: 'builtin', connected: true, agents: ['pi'],
        auth: { method: 'apiKey' }, routing: {}, models: { pi: [{
          id: 'recommended', name: 'Recommended', defaultEnabled: true,
          contextWindow: 200000, efforts: [], defaultEffort: null,
        }] },
      };
      const providers = { dataOwnerId: 'owner-a', ownerGeneration: 1, providers: [provider], providerOrder: ['xd'] };
      mocks.loadProviders.mockResolvedValue(providers);
      mocks.loadCapabilities.mockResolvedValue([['pi', { availableModels: provider.models.pi }]]);
      mocks.initializeVisibility.mockImplementation(prefs.migrateModelVisibilityDefaults);
      mocks.initializationFailure.mockImplementation(prefs.getModelVisibilityInitializationFailure);
      rejectWrite = failure === 'storage';
      rejectLock = failure === 'lock';
      const preload = preloadLocalCatalogSnapshot();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.loadProviders).toHaveBeenCalledTimes(1);
      expect(mocks.commitProviders).not.toHaveBeenCalled();
      expect(mocks.commitCapabilities).not.toHaveBeenCalled();
      expect(sync).toHaveBeenLastCalledWith('owner-a', 1, {}, expect.objectContaining({ pending: true }));

      if (recovers) { rejectWrite = false; rejectLock = false; }
      await vi.advanceTimersByTimeAsync(1000);
      await preload;
      expect(mocks.loadProviders).toHaveBeenCalledTimes(recovers ? 2 : 3);
      expect(mocks.commitProviders).toHaveBeenCalledTimes(recovers ? 1 : 0);
      expect(mocks.commitCapabilities).toHaveBeenCalledTimes(recovers ? 1 : 0);
      if (recovers) {
        expect(mocks.commitProviders).toHaveBeenLastCalledWith(2, providers);
        expect(sync).toHaveBeenLastCalledWith('owner-a', 1, {},
          expect.not.objectContaining({ pending: true }));
        expect(prefs.isModelEnabled('pi', 'xd', { id: 'recommended' })).toBe(true);
      } else {
        expect(mocks.warn).toHaveBeenCalledWith('local catalog snapshot preload failed after 3 attempts');
        expect(sync).toHaveBeenLastCalledWith('owner-a', 1, {}, expect.objectContaining({ pending: true }));
      }
    } finally {
      prefs.__resetForTest();
    }
  });
});
