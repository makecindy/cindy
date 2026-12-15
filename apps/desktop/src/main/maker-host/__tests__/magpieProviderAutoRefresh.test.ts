import { describe, expect, it, vi } from 'vitest';

import type { CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import {
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS,
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS,
  isAutoRefreshableCustomProviderView,
} from '../../../shared/providerModelRefresh.js';
import { mergeDiscoveredModelsIntoConfig } from '../custom-provider-store.js';
import { refreshLocalMagpieProviderModels } from '../magpie-provider-refresh.js';
import { createProviderModelRefreshCoordinator } from '../provider-model-auto-refresh.js';

function makeMagpieView(connected = true, id = 'magpie'): ProviderView {
  return {
    id,
    name: 'Magpie',
    source: 'user',
    connected,
    agents: ['pi'],
    routing: {
      pi: {
        upstream: 'http://127.0.0.1:3425/v1',
        catalogPresetId: 'magpie',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
      },
    },
    models: {
      pi: [
        {
          id: 'auto/default',
          name: 'Auto Default',
          discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
        },
      ],
    },
  } as unknown as ProviderView;
}

function makeNonMagpieCustomView(): ProviderView {
  return {
    id: 'my-relay',
    name: 'My Relay',
    source: 'user',
    connected: true,
    agents: ['pi'],
    routing: {
      pi: {
        upstream: 'https://relay.example.com/v1',
      },
    },
    models: {
      pi: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    },
  } as unknown as ProviderView;
}

function makeMagpieConfig(): CustomProviderConfig {
  return {
    id: 'magpie',
    name: 'Magpie',
    auth: { method: 'apiKey' },
    runtimes: {
      'claude-code': {
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
        catalogPresetId: 'magpie',
        models: [
          {
            id: 'auto/default',
            name: 'Auto Default',
            discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
          },
          {
            id: 'stale-model',
            name: 'Stale Model',
            discoveredSource: { kind: 'magpie', providerId: 'openai', label: 'Stale Model · OpenAI' },
          },
        ],
      },
      pi: {
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
        catalogPresetId: 'magpie',
        models: [
          {
            id: 'auto/default',
            name: 'Auto Default',
            discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
          },
          {
            id: 'stale-model',
            name: 'Stale Model',
            discoveredSource: { kind: 'magpie', providerId: 'openai', label: 'Stale Model · OpenAI' },
          },
        ],
      },
    },
  };
}

describe('Magpie zero-polling on-open auto-refresh', () => {
  it('identifies connected Magpie custom providers as auto-refreshable and excludes others', () => {
    expect(isAutoRefreshableCustomProviderView(makeMagpieView(true))).toBe(true);
    expect(isAutoRefreshableCustomProviderView(makeMagpieView(false))).toBe(false);
    expect(isAutoRefreshableCustomProviderView(makeNonMagpieCustomView())).toBe(false);
  });

  it('auto-refreshes Magpie on model-selector-open and providers-open with short cooldown and deduplication', async () => {
    let now = 10_000;
    let resolveInFlight!: () => void;
    const refreshCustomProvider = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true), makeNonMagpieCustomView()],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    const first = coordinator.requestAutoRefresh('model-selector-open');
    const second = coordinator.requestAutoRefresh('providers-open');
    await vi.waitFor(() => {
      expect(refreshCustomProvider).toHaveBeenCalledTimes(1);
    });
    expect(refreshCustomProvider).toHaveBeenCalledWith('magpie');
    resolveInFlight();
    await Promise.all([first, second]);

    now += LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS - 1;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    refreshCustomProvider.mockImplementation(async () => undefined);
    now += 1;
    await coordinator.requestAutoRefresh('providers-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('applies short failure cooldown and retries on network-restored', async () => {
    let now = 50_000;
    const refreshCustomProvider = vi.fn<() => Promise<void>>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true)],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => now,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    now += LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS - 500;
    await coordinator.requestAutoRefresh('model-selector-open');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(1);

    refreshCustomProvider.mockImplementation(async () => undefined);
    await coordinator.requestAutoRefresh('network-restored');
    expect(refreshCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('does not refresh custom providers on catalog-updated or when explicit builtin providerIds are passed', async () => {
    const refreshCustomProvider = vi.fn(async () => undefined);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [makeMagpieView(true)],
      refreshProvider: vi.fn(async () => undefined),
      refreshCustomProvider,
      now: () => 1_000,
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await coordinator.requestAutoRefresh('catalog-updated');
    await coordinator.requestAutoRefresh('startup', ['xd', 'openai', 'xai']);
    expect(refreshCustomProvider).not.toHaveBeenCalled();
  });

  it('deduplicates HTTP fetch across runtimes, prunes deleted models, and skips writes when unchanged', async () => {
    const initialConfig = makeMagpieConfig();
    let storedConfig: CustomProviderConfig = initialConfig;
    const discovered = [
      {
        id: 'auto/default',
        name: 'Auto Default',
        discoveredSource: { kind: 'magpie' as const, providerId: 'magpie', label: 'Auto Default · Magpie' },
      },
      {
        id: 'gpt-5',
        name: 'GPT-5',
        discoveredSource: { kind: 'magpie' as const, providerId: 'openai', label: 'GPT-5 · OpenAI' },
      },
    ];

    const fetchModels = vi.fn(async () => ({ ok: true as const, models: discovered }));
    const updateCustomProviderIfUnchanged = vi.fn(
      async (_id: string, _expected: CustomProviderConfig, next: CustomProviderConfig) => {
        storedConfig = next;
        return true;
      },
    );
    const refreshCatalog = vi.fn(async () => undefined);
    const broadcastChanged = vi.fn();

    const first = await refreshLocalMagpieProviderModels('magpie', {
      getCustomProvider: async () => storedConfig,
      updateCustomProviderIfUnchanged,
      mergeDiscoveredModelsIntoConfig,
      readApiKey: () => 'sk-magpie',
      readHeaders: () => null,
      fetchModels,
      refreshCatalog,
      broadcastChanged,
    });

    expect(first).toEqual({ changed: true });
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(updateCustomProviderIfUnchanged).toHaveBeenCalledTimes(1);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
    expect(storedConfig.runtimes.pi?.models.map((m) => m.id)).toEqual(['auto/default', 'gpt-5']);
    expect(storedConfig.runtimes['claude-code']?.models.map((m) => m.id)).toEqual([
      'auto/default',
      'gpt-5',
    ]);

    const second = await refreshLocalMagpieProviderModels('magpie', {
      getCustomProvider: async () => storedConfig,
      updateCustomProviderIfUnchanged,
      mergeDiscoveredModelsIntoConfig,
      readApiKey: () => 'sk-magpie',
      readHeaders: () => null,
      fetchModels,
      refreshCatalog,
      broadcastChanged,
    });

    expect(second).toEqual({ changed: false });
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(updateCustomProviderIfUnchanged).toHaveBeenCalledTimes(1);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
  });
});
