import { describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import type { BuiltinRefreshableProviderId } from '../../../shared/providerModelRefresh.js';

import {
  createAppFocusAutoRefreshTracker,
  createBackgroundCatalogCheckScheduler,
  createProviderModelRefreshCoordinator,
  PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS,
  PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS,
  PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS,
  PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS,
} from '../provider-model-auto-refresh.js';

function view(
  id: string,
  connected: boolean,
  source: 'builtin' | 'user' = 'builtin',
): ProviderView {
  return { id, connected, source } as unknown as ProviderView;
}

function codexAccount(id: string, connected = true): ProviderView {
  return { ...view(id, connected, 'user'), auth: { method: 'oauth', native: 'codex' } };
}

function deferred(): {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('provider model auto-refresh coordinator', () => {
  it.each(['anthropic', 'openai'] as const)('refreshes the %s family from a renamed independent connection', async kind => {
    const refreshProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view(kind, false),
        { ...view(`${kind}-sub-12345678`, true, 'user'), name: 'An unrelated name', subscriptionAccountPool: kind }],
      refreshProvider, now: () => 1, log: { debug: vi.fn(), warn: vi.fn() },
    });
    await coordinator.requestAutoRefresh('startup');
    expect(refreshProvider).toHaveBeenCalledExactlyOnceWith(kind);
  });

  it('refreshes standalone Codex accounts separately from built-ins and pool members', async () => {
    const refreshProvider = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => true);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        view('openai', false),
        codexAccount('extra-codex'),
        codexAccount('offline-codex', false),
        { ...view('custom-api', true, 'user'), auth: { method: 'apiKey' } },
        { ...codexAccount('pool-member'), subscriptionAccountPool: 'openai' },
      ],
      refreshStandaloneCodex: refresh,
      refreshProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('startup', ['openai']);
    expect(refresh).not.toHaveBeenCalled();
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refresh).toHaveBeenCalledExactlyOnceWith('extra-codex', expect.any(Function));
    expect(refreshProvider).toHaveBeenCalledExactlyOnceWith('openai');
  });

  it('refreshes connected custom API-key providers without treating them as builtins', async () => {
    const refreshProvider = vi.fn(async () => undefined);
    const refreshCustomProvider = vi.fn(async () => true);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        { ...view('magpie', true, 'user'), auth: { method: 'apiKey' }, agents: ['codex'] },
        { ...view('custom-oauth', true, 'user'), auth: { method: 'oauth' }, agents: ['codex'] },
        { ...view('cindy-local-ollama', true, 'user'), auth: { method: 'none' }, agents: ['codex'] },
        { ...view('suspended-custom', true, 'user'), suspended: true, auth: { method: 'apiKey' }, agents: ['codex'] },
      ],
      refreshProvider,
      refreshCustomProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledExactlyOnceWith('magpie', expect.any(Function));
    expect(refreshProvider).not.toHaveBeenCalled();
  });

  it('cools down a failing custom provider refresh and retries after the failure cooldown', async () => {
    let now = 1_000;
    const refreshCustomProvider = vi.fn(async () => false);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        { ...view('magpie', true, 'user'), auth: { method: 'apiKey' }, agents: ['codex'] },
      ],
      refreshProvider: vi.fn(),
      refreshCustomProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    await coordinator.requestAutoRefresh('model-selector-open');
    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 1;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledOnce();
    now += 1;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('keeps the custom target kind for forced follow-up refreshes', async () => {
    const first = deferred();
    const refreshCustomProvider = vi.fn(async () => true)
      .mockImplementationOnce(() => first.promise.then(() => true));
    const refreshStandaloneCodex = vi.fn(async () => true);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        { ...view('magpie', true, 'user'), auth: { method: 'apiKey' }, agents: ['codex'] },
      ],
      refreshProvider: vi.fn(),
      refreshStandaloneCodex,
      refreshCustomProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    const running = coordinator.requestAutoRefresh('model-selector-open');
    await vi.waitFor(() => expect(refreshCustomProvider).toHaveBeenCalledTimes(1));
    const forced = coordinator.requestAutoRefresh('startup');
    first.resolve();
    await Promise.all([running, forced]);
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
    expect(refreshStandaloneCodex).not.toHaveBeenCalled();
  });

  it('skips custom provider refresh when the caller targets specific builtin providers', async () => {
    const refreshCustomProvider = vi.fn(async () => true);
    const refreshProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        { ...view('magpie', true, 'user'), auth: { method: 'apiKey' }, agents: ['codex'] },
        view('openai', true),
      ],
      refreshProvider,
      refreshCustomProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    await coordinator.requestAutoRefresh('foreground', ['openai']);
    expect(refreshProvider).toHaveBeenCalledExactlyOnceWith('openai');
    expect(refreshCustomProvider).not.toHaveBeenCalled();
  });

  it('retries only the unapplied Codex snapshot on network recovery and cools down after success', async () => {
    let now = 1_000;
    const refresh = vi.fn(async (_id: string) => true).mockResolvedValueOnce(false);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [codexAccount('first'), codexAccount('second')],
      refreshStandaloneCodex: refresh,
      refreshProvider: vi.fn(), now: () => now, log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('model-selector-open');
    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 1;
    await coordinator.requestAutoRefresh('foreground');
    expect(refresh.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
    await coordinator.requestAutoRefresh('network-restored');
    await coordinator.requestAutoRefresh('network-restored');
    expect(refresh.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'first']);
  });

  it('discards a stale provider list and retries an unapplied snapshot after the failure cooldown', async () => {
    let scope = 1;
    let now = 0;
    const refresh = vi.fn(async () => false);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [codexAccount('extra-codex')],
      refreshStandaloneCodex: refresh,
      refreshProvider: vi.fn(), getScopeKey: () => scope, now: () => now, log: { debug: vi.fn(), warn: vi.fn() },
    });
    const stale = coordinator.requestAutoRefresh('model-selector-open');
    scope++;
    await stale;
    expect(refresh).not.toHaveBeenCalled();
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refresh).toHaveBeenCalledOnce();
    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    await coordinator.requestAutoRefresh('foreground');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('rejects stale Codex delivery after an account change and allows the new scope to refresh', async () => {
    let scope = 1;
    const refresh = vi.fn(async (_id: string, assertCurrent: () => void) => {
      if (scope === 1) {
        scope++;
        assertCurrent();
      }
      return true;
    });
    const warn = vi.fn();
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [codexAccount('extra-codex')],
      refreshStandaloneCodex: refresh,
      refreshProvider: vi.fn(), getScopeKey: () => scope, now: () => 1_000, log: { debug: vi.fn(), warn },
    });
    await coordinator.requestAutoRefresh('foreground');
    expect(warn).toHaveBeenCalledOnce();
    await coordinator.requestAutoRefresh('foreground');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not replay a queued forced Codex refresh under a different account', async () => {
    let scope = 1;
    const refresh = vi.fn(async () => true).mockImplementationOnce(async () => {
      scope++;
      return true;
    });
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [codexAccount('extra-codex')],
      refreshStandaloneCodex: refresh,
      refreshProvider: vi.fn(), getScopeKey: () => scope, now: () => 1_000, log: { debug: vi.fn(), warn: vi.fn() },
    });
    await Promise.all([
      coordinator.requestAutoRefresh('foreground'),
      coordinator.requestAutoRefresh('startup'),
    ]);
    expect(refresh).toHaveBeenCalledOnce();
    await coordinator.requestAutoRefresh('foreground');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('refreshes the public image catalog before manual OpenAI discovery', async () => {
    const catalog = deferred();
    const refreshProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshCatalog: () => catalog.promise,
      refreshProvider,
      getScopeKey: () => 1,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    const result = coordinator.refreshManually('openai');
    expect(refreshProvider).not.toHaveBeenCalled();
    catalog.resolve();
    await result;
    expect(refreshProvider).toHaveBeenCalledExactlyOnceWith('openai');
  });

  it('refreshes the shared Catalog after cooldown even when xAI is disconnected', async () => {
    let now = 1_000;
    const refreshCatalog = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        view('openai', true),
        view('xai', false),
      ],
      refreshProvider: vi.fn(async () => undefined),
      refreshCatalog,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('startup');
    expect(refreshCatalog).not.toHaveBeenCalled();
    await coordinator.requestAutoRefresh('providers-open');
    expect(refreshCatalog).not.toHaveBeenCalled();

    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCatalog).toHaveBeenCalledOnce();
    await coordinator.requestAutoRefresh('foreground');
    expect(refreshCatalog).toHaveBeenCalledOnce();
  });

  it('refreshes xAI account membership and media independently after shared Catalog metadata', async () => {
    let now = 1_000;
    const refreshCatalog = vi.fn(async () => undefined);
    const refreshProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('xai', true)],
      refreshProvider,
      refreshCatalog,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('startup');
    expect(refreshCatalog).not.toHaveBeenCalled();
    expect(refreshProvider).toHaveBeenCalledOnce();
    expect(refreshProvider).toHaveBeenCalledWith('xai');

    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    await coordinator.requestAutoRefresh('foreground');
    expect(refreshCatalog).toHaveBeenCalledOnce();
    expect(refreshProvider).toHaveBeenCalledOnce();

    await coordinator.refreshManually('xai');
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
    expect(refreshProvider).toHaveBeenCalledTimes(2);
  });

  it('refreshes only connected built-ins and applies a per-provider cooldown', async () => {
    let now = 1_000;
    const refreshProvider =
      vi.fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>();
    refreshProvider.mockResolvedValue(undefined);
    const listProviders = vi.fn(async (_options: { allowSideEffects: true }) => [
      view('xd', true),
      view('anthropic', true),
      view('openai', false),
      view('custom-provider', true),
      view('xai', true, 'user'),
    ]);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders,
      refreshProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('providers-open');
    expect(listProviders).toHaveBeenLastCalledWith({ allowSideEffects: true });
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual(['xd', 'anthropic']);

    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    now += PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS;
    await coordinator.requestAutoRefresh('foreground');
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual([
      'xd',
      'anthropic',
      'xd',
      'anthropic',
    ]);
  });

  it('network recovery retries only failed sources at once and keeps healthy ones on cooldown', async () => {
    let now = 1_000;
    let offline = true;
    const refreshProvider = vi.fn(async (id: BuiltinRefreshableProviderId) => {
      if (offline && id === 'openai') throw new Error('offline');
    });
    const refreshCatalog = vi.fn(async () => {
      if (offline) throw new Error('offline');
    });
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('xd', true), view('openai', true)],
      refreshProvider,
      refreshCatalog,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('providers-open');
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual(['xd', 'openai']);
    expect(refreshCatalog).toHaveBeenCalledOnce();

    now += 1_000;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    offline = false;
    await coordinator.requestAutoRefresh('network-restored');
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual(['xd', 'openai', 'openai']);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);

    await coordinator.requestAutoRefresh('network-restored');
    expect(refreshProvider).toHaveBeenCalledTimes(3);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it('applies the shared Catalog before provider discovery derives model capabilities', async () => {
    const catalog = deferred();
    const refreshProvider = vi.fn(async () => undefined);
    const refreshCatalog = vi.fn(() => catalog.promise);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('anthropic', true)],
      refreshProvider,
      refreshCatalog,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const refresh = coordinator.requestAutoRefresh('providers-open');
    await vi.waitFor(() => expect(refreshCatalog).toHaveBeenCalledOnce());
    expect(refreshProvider).not.toHaveBeenCalled();

    catalog.resolve();
    await refresh;
    expect(refreshProvider).toHaveBeenCalledOnce();
  });

  it('honors an explicit provider filter without waiting on unrelated sources', async () => {
    const refreshProvider = vi.fn(async (_providerId: BuiltinRefreshableProviderId) => {});
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [
        view('xd', true),
        view('anthropic', true),
        view('openai', true),
        view('xai', true),
      ],
      refreshProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('startup', ['anthropic']);
    expect(refreshProvider).toHaveBeenCalledOnce();
    expect(refreshProvider).toHaveBeenCalledWith('anthropic');
  });

  it('manual refresh queues behind an automatic flight instead of being represented by it', async () => {
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: 'xd' | 'anthropic' | 'openai' | 'xai') => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('xd', true)],
      refreshProvider,
      now: () => 10_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const automatic = coordinator.requestAutoRefresh('providers-open');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());
    const manualQueued = coordinator.refreshManually('xd');
    expect(refreshProvider).toHaveBeenCalledOnce();

    first.resolve();
    await Promise.all([automatic, manualQueued]);
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    await coordinator.refreshManually('xd');
    expect(refreshProvider).toHaveBeenCalledTimes(3);
  });

  it('starts fresh work after an account scope change and ignores stale failures', async () => {
    let now = 1_000;
    let scope = 1;
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshProvider,
      getScopeKey: () => scope,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const oldAccountRefresh = coordinator.requestAutoRefresh('providers-open');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());

    scope = 2;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    first.reject(new Error('old account failed late'));
    await oldAccountRefresh;

    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    await coordinator.requestAutoRefresh('foreground');
    expect(refreshProvider).toHaveBeenCalledTimes(2);
  });

  it('lets the startup trigger bypass the cooldown so a first run is not stuck on a stale snapshot', async () => {
    const now = 1_000;
    const refreshProvider =
      vi.fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>();
    refreshProvider.mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true), view('xd', true)],
      refreshProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('foreground');
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual(['xd', 'openai']);

    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    await coordinator.requestAutoRefresh('startup');
    expect(refreshProvider.mock.calls.map(([id]) => id)).toEqual([
      'xd',
      'openai',
      'xd',
      'openai',
    ]);
  });

  it('still merges concurrent startup work instead of spawning one refresh per trigger', async () => {
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshProvider,
      now: () => 5_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const a = coordinator.requestAutoRefresh('startup');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());
    const b = coordinator.requestAutoRefresh('startup');
    expect(refreshProvider).toHaveBeenCalledOnce();

    first.resolve();
    await Promise.all([a, b]);
    expect(refreshProvider).toHaveBeenCalledOnce();
  });

  it('forced startup 撞上非强制在途时排在它后面真跑一次,而不是合并进去', async () => {
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const early = coordinator.requestAutoRefresh('foreground');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());

    const forced = coordinator.requestAutoRefresh('startup');
    expect(refreshProvider).toHaveBeenCalledOnce();

    first.resolve();
    await Promise.all([early, forced]);
    expect(refreshProvider).toHaveBeenCalledTimes(2);
  });

  it('前一次强制在途时,后来的强制请求照常合并(同语义不重复 spawn)', async () => {
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const a = coordinator.requestAutoRefresh('startup');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());
    const b = coordinator.requestAutoRefresh('startup');
    first.resolve();
    await Promise.all([a, b]);
    expect(refreshProvider).toHaveBeenCalledOnce();
  });

  it('非强制在途失败时,排队的强制请求仍会跑', async () => {
    const first = deferred();
    const refreshProvider = vi
      .fn<(providerId: BuiltinRefreshableProviderId) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('openai', true)],
      refreshProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const early = coordinator.requestAutoRefresh('foreground');
    await vi.waitFor(() => expect(refreshProvider).toHaveBeenCalledOnce());
    const forced = coordinator.requestAutoRefresh('startup');
    first.reject(new Error('splash-time attempt failed'));
    await Promise.all([early, forced]);
    expect(refreshProvider).toHaveBeenCalledTimes(2);
  });

  it('swallows and logs automatic listing/source failures', async () => {
    const warn = vi.fn();
    let now = 0;
    const sourceFailure = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('xai', true)],
      refreshProvider: async () => {
        throw new Error('catalog unavailable');
      },
      now: () => now,
      log: { debug: vi.fn(), warn },
    });
    await expect(sourceFailure.requestAutoRefresh('foreground')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'provider model auto-refresh failed',
      expect.objectContaining({ providerId: 'xai', trigger: 'foreground' }),
    );
    now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 1;
    await sourceFailure.requestAutoRefresh('system-resume');
    expect(warn).toHaveBeenCalledTimes(1);
    now += 1;
    await sourceFailure.requestAutoRefresh('screen-unlock');
    expect(warn).toHaveBeenCalledTimes(2);

    warn.mockClear();
    const listingFailure = createProviderModelRefreshCoordinator({
      listProviders: async () => {
        throw new Error('registry unavailable');
      },
      refreshProvider: vi.fn(async () => {}),
      now: () => 0,
      log: { debug: vi.fn(), warn },
    });
    await expect(listingFailure.requestAutoRefresh('providers-open')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'provider model auto-refresh could not list providers',
      expect.objectContaining({ trigger: 'providers-open' }),
    );
  });
});

describe('standalone Codex retry takeover', () => {
  type Query = { id: string; window: string; finish: ReturnType<typeof deferred> };

  const settle = () => new Promise<void>(resolve => setImmediate(resolve));

  async function retrying(retried: string[], healthy: string[] = []) {
    const clock = { now: 1_000 };
    const queries: Query[] = [];
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [], refreshProvider: async () => undefined,
      now: () => clock.now, log: { debug: vi.fn(), warn: vi.fn() },
    });
    function open(window: string) {
      let closed = false;
      const assertCurrent = () => { if (closed) throw new Error('Window closed'); };
      const execution = {
        assertCurrent: () => undefined,
        assertStandaloneCurrent: assertCurrent,
        listProviders: async () => [...retried, ...healthy].map(id => codexAccount(id)),
        refreshProvider: async () => undefined,
        refreshStandaloneCodex: async (id: string) => {
          const finish = deferred();
          queries.push({ id, window, finish });
          await finish.promise;
          return true;
        },
      };
      return {
        close: () => { closed = true; },
        request: (trigger: 'network-restored' | 'model-selector-open' | 'providers-open') =>
          coordinator.requestAutoRefresh(trigger, undefined, execution),
      };
    }
    const sent = () => queries.map(query => `${query.window}:${query.id}`);
    const first = open('first');
    const initial = first.request('model-selector-open');
    await settle();
    for (const query of queries) {
      if (retried.includes(query.id)) query.finish.reject(new Error('offline'));
      else query.finish.resolve();
    }
    await initial;
    queries.length = 0;
    clock.now += 1_000;
    const retry = first.request('network-restored');
    await settle();
    expect(sent()).toEqual(retried.map(id => `first:${id}`));
    return { clock, queries, coordinator, open, sent, first, retry };
  }

  it.each(['model-selector-open', 'providers-open'] as const)('continues a closed window network retry for a window waiting through %s', async trigger => {
    const f = await retrying(['account']);
    const second = f.open('second');
    const waiting = second.request(trigger);
    await settle();
    expect(f.sent()).toEqual(['first:account']);
    f.first.close();
    f.queries[0].finish.resolve();
    await f.retry;
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account']);
    f.queries[1].finish.resolve();
    await waiting;
    await second.request('network-restored');
    await second.request('model-selector-open');
    expect(f.sent()).toHaveLength(2);
  });

  it('passes the network retry through successive closing windows', async () => {
    const f = await retrying(['account']);
    const second = f.open('second'), third = f.open('third');
    const waiting = second.request('model-selector-open');
    await settle();
    const last = third.request('model-selector-open');
    await settle();
    f.first.close();
    f.queries[0].finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account']);
    second.close();
    f.queries[1].finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account', 'third:account']);
    f.queries[2].finish.resolve();
    await Promise.all([f.retry, waiting, last]);
    await third.request('providers-open');
    expect(f.sent()).toHaveLength(3);
  });

  it('starts a new failure cooldown when the taken over retry fails', async () => {
    const f = await retrying(['account']);
    const second = f.open('second');
    const waiting = second.request('model-selector-open');
    await settle();
    f.first.close();
    f.queries[0].finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account']);
    f.clock.now += 1_000;
    f.queries[1].finish.reject(new Error('still offline'));
    await waiting;
    f.clock.now += PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 1;
    await second.request('model-selector-open');
    expect(f.sent()).toHaveLength(2);
    f.clock.now += 1;
    const next = second.request('model-selector-open');
    await settle();
    expect(f.sent()).toHaveLength(3);
    f.queries[2].finish.resolve();
    await next;
  });

  it('does not take over when the open first window reports its own failure', async () => {
    const f = await retrying(['account']);
    const second = f.open('second');
    const waiting = second.request('model-selector-open');
    await settle();
    f.queries[0].finish.reject(new Error('still offline'));
    await Promise.all([f.retry, waiting]);
    await second.request('model-selector-open');
    expect(f.sent()).toEqual(['first:account']);
  });

  it('keeps the old failure cooldown when no window was waiting for the closed retry', async () => {
    const f = await retrying(['account']);
    f.first.close();
    f.queries[0].finish.resolve();
    await f.retry;
    const second = f.open('second');
    await second.request('model-selector-open');
    expect(f.sent()).toEqual(['first:account']);
    f.clock.now = 1_000 + PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    const next = second.request('model-selector-open');
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account']);
    f.queries[1].finish.resolve();
    await next;
  });

  it('does not take over an account replaced by another request while continuing the other account', async () => {
    const f = await retrying(['account', 'replaced']);
    const second = f.open('second');
    const waiting = second.request('model-selector-open');
    await settle();
    f.coordinator.resetCooldowns('replaced');
    f.first.close();
    for (const query of f.queries.slice()) query.finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'first:replaced', 'second:account']);
    f.queries[2].finish.resolve();
    await Promise.all([f.retry, waiting]);
  });

  it('continues only the retried account and leaves a healthy account on cooldown', async () => {
    const f = await retrying(['account'], ['healthy']);
    const second = f.open('second');
    const waiting = second.request('model-selector-open');
    await settle();
    f.first.close();
    f.queries[0].finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'second:account']);
    f.queries[1].finish.resolve();
    await waiting;
  });

  it('keeps an unrelated failure cooldown when another account retry is taken over', async () => {
    const f = await retrying(['account', 'unrelated']);
    const second = f.open('second');
    f.queries[1].finish.reject(new Error('still offline'));
    await settle();
    const waiting = second.request('model-selector-open');
    await settle();
    f.first.close();
    f.queries[0].finish.resolve();
    await settle();
    expect(f.sent()).toEqual(['first:account', 'first:unrelated', 'second:account']);
    f.queries[2].finish.resolve();
    await waiting;
    await second.request('model-selector-open');
    expect(f.sent()).toHaveLength(3);
  });
});

describe('app focus auto-refresh tracker', () => {
  it('only emits after a false-to-true transition beyond the background threshold', () => {
    let now = 0;
    const onMeaningfulForeground = vi.fn();
    const tracker = createAppFocusAutoRefreshTracker({
      now: () => now,
      onMeaningfulForeground,
    });

    tracker.sync(true);
    tracker.sync(true);
    tracker.sync(false);
    now += PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS - 1;
    tracker.sync(true);
    expect(onMeaningfulForeground).not.toHaveBeenCalled();

    tracker.sync(false);
    now += PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS;
    tracker.sync(true);
    tracker.sync(true);
    expect(onMeaningfulForeground).toHaveBeenCalledOnce();
  });

  it('does not treat the first focused observation as a foreground return', () => {
    const onMeaningfulForeground = vi.fn();
    const tracker = createAppFocusAutoRefreshTracker({
      now: () => PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS * 10,
      onMeaningfulForeground,
    });

    tracker.sync(true);
    expect(onMeaningfulForeground).not.toHaveBeenCalled();
  });
});

describe('change-driven background catalog checks', () => {
  it('skips upstream provider refreshes when the conditional catalog check reports unchanged', async () => {
    let now = 10_000;
    const listProviders = vi.fn(async () => [view('xd', true), view('openai', true)]);
    const refreshProvider = vi.fn(async () => undefined);
    const refreshCatalog = vi.fn(async () => ({ changed: false }));
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders,
      refreshProvider,
      refreshCatalog,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const first = await coordinator.checkCatalogInBackground();
    expect(first).toEqual({
      checked: true,
      changed: false,
      nextDelayMs: PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS,
    });
    expect(refreshCatalog).toHaveBeenCalledOnce();
    expect(listProviders).not.toHaveBeenCalled();
    expect(refreshProvider).not.toHaveBeenCalled();

    now += 60 * 60_000;
    const skipped = await coordinator.checkCatalogInBackground();
    expect(skipped).toEqual({
      checked: false,
      changed: false,
      nextDelayMs: PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS - 60 * 60_000,
    });
    expect(refreshCatalog).toHaveBeenCalledOnce();
  });

  it('forces connected built-in provider refreshes only when the catalog actually changed', async () => {
    let now = 1_000;
    const refreshProvider = vi.fn(async () => undefined);
    const refreshCatalog = vi
      .fn<() => Promise<{ changed: boolean }>>()
      .mockResolvedValueOnce({ changed: false })
      .mockResolvedValueOnce({ changed: true });
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [view('xd', true), view('anthropic', true), view('xai', false)],
      refreshProvider,
      refreshCatalog,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('startup');
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    now += PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS;
    await expect(coordinator.checkCatalogInBackground()).resolves.toMatchObject({
      checked: true,
      changed: false,
    });
    expect(refreshProvider).toHaveBeenCalledTimes(2);

    now += PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS;
    await expect(coordinator.checkCatalogInBackground()).resolves.toMatchObject({
      checked: true,
      changed: true,
    });
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
    expect(refreshProvider).toHaveBeenCalledTimes(4);
    expect(refreshProvider).toHaveBeenNthCalledWith(3, 'xd');
    expect(refreshProvider).toHaveBeenNthCalledWith(4, 'anthropic');
  });

  it('schedules jittered background checks, honors remaining nextDelayMs, and stops cleanly', async () => {
    vi.useFakeTimers();
    try {
      const check = vi
        .fn<() => Promise<{ checked: boolean; changed: boolean; nextDelayMs: number }>>()
        .mockResolvedValueOnce({ checked: false, changed: false, nextDelayMs: 60 * 60_000 })
        .mockResolvedValueOnce({
          checked: true,
          changed: false,
          nextDelayMs: PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS,
        });
      const scheduler = createBackgroundCatalogCheckScheduler({
        check,
        intervalMs: PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS,
        jitterMs: 10_000,
        random: () => 0.5,
      });

      scheduler.start();
      scheduler.start();
      await vi.advanceTimersByTimeAsync(PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS + 4_999);
      expect(check).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(check).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60 * 60_000 + 5_000);
      expect(check).toHaveBeenCalledTimes(2);

      scheduler.stop();
      await vi.advanceTimersByTimeAsync(PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS * 3);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
