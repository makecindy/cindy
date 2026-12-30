import { describe, expect, it, vi } from 'vitest';

import type {
  AgentKind,
  CustomProviderConfig,
  DiscoveredModel,
  ProviderRuntimeModelConfig,
} from '@cindy/model-providers';

import {
  createCustomProviderModelAutoRefresh,
  syncCustomProviderModelDiscovery,
} from '../custom-provider-model-auto-refresh.js';

function config(models: ProviderRuntimeModelConfig[]): CustomProviderConfig {
  return {
    id: 'magpie',
    name: 'Magpie',
    runtimes: {
      codex: {
        baseUrl: 'http://127.0.0.1:3425/v1',
        wireProtocol: 'openai-responses',
        models,
      },
    },
  };
}

function discovered(ids: string[]): DiscoveredModel[] {
  return ids.map((id) => ({ id, name: id }));
}

describe('syncCustomProviderModelDiscovery', () => {
  it('adds new upstream models, clears missing markers for listed models, and marks withdrawn ones', () => {
    const existing = config([
      { id: 'kept', name: 'Kept', listedUpstream: true, missingUpstream: true },
      { id: 'gone', name: 'Gone', listedUpstream: true },
      { id: 'manual', name: 'Manual', nameExplicit: true },
    ]);
    const next = syncCustomProviderModelDiscovery(existing, new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean }>([
      ['codex', { models: discovered(['added', 'kept']), complete: true }],
    ]));
    expect(next).not.toBeNull();
    const models = next!.runtimes.codex!.models;
    expect(models.map((model) => model.id)).toEqual(['added', 'kept', 'gone', 'manual']);
    expect(models.find((model) => model.id === 'added')).toMatchObject({ listedUpstream: true });
    expect(models.find((model) => model.id === 'kept')).toMatchObject({ listedUpstream: true });
    expect(models.find((model) => model.id === 'kept')?.missingUpstream).toBeUndefined();
    expect(models.find((model) => model.id === 'gone')).toMatchObject({ missingUpstream: true });
    expect(models.find((model) => model.id === 'manual')?.listedUpstream).toBeUndefined();
    expect(models.find((model) => model.id === 'manual')?.missingUpstream).toBeUndefined();
  });

  it('keeps previously listed models without missing markers when discovery is incomplete', () => {
    const existing = config([{ id: 'gone', name: 'Gone', listedUpstream: true }]);
    const next = syncCustomProviderModelDiscovery(existing, new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean }>([
      ['codex', { models: discovered(['added']), complete: false }],
    ]));
    expect(next?.runtimes.codex?.models.map((model) => model.id)).toEqual(['added', 'gone']);
    expect(next?.runtimes.codex?.models.find((model) => model.id === 'gone')?.missingUpstream).toBeUndefined();
  });

  it('does not mark GLM Flash missing when the realtime probe result is unknown', () => {
    const flash = {
      id: 'glm-realtime-flash',
      name: 'GLM Flash',
      listedUpstream: true,
      discoveredMetadata: {
        mode: 'realtime' as const,
        modalities: { input: ['text', 'audio'], output: ['audio'] },
      },
    } as ProviderRuntimeModelConfig;
    const existing: CustomProviderConfig = {
      id: 'glm',
      name: 'GLM',
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          catalogPresetId: 'zhipu-glm-cn',
          models: [flash],
        },
      },
    };
    const next = syncCustomProviderModelDiscovery(existing, new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean; glmFlashProbe?: 'unavailable' | 'unknown' }>([
      ['codex', { models: discovered(['glm-5']), complete: true, glmFlashProbe: 'unknown' }],
    ]));
    const flashNext = next?.runtimes.codex?.models.find((model) => model.id === 'glm-realtime-flash');
    expect(flashNext).toBeDefined();
    expect(flashNext?.missingUpstream).toBeUndefined();
  });

  it('clears GLM Flash realtime metadata when the probe reports unavailable', () => {
    const flash = {
      id: 'glm-realtime-flash',
      name: 'GLM Flash',
      listedUpstream: true,
      discoveredMetadata: {
        mode: 'realtime' as const,
        modalities: { input: ['text', 'audio'], output: ['audio'] },
      },
    } as ProviderRuntimeModelConfig;
    const existing: CustomProviderConfig = {
      id: 'glm',
      name: 'GLM',
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          catalogPresetId: 'zhipu-glm-cn',
          models: [flash],
        },
      },
    };
    const next = syncCustomProviderModelDiscovery(existing, new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean; glmFlashProbe?: 'unavailable' | 'unknown' }>([
      ['codex', { models: discovered(['glm-5']), complete: true, glmFlashProbe: 'unavailable' }],
    ]));
    const flashNext = next?.runtimes.codex?.models.find((model) => model.id === 'glm-realtime-flash');
    expect(flashNext?.discoveredMetadata?.modalities).toBeUndefined();
  });

  it('returns null when the discovered catalog matches the stored models', () => {
    const discovery = new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean }>([
      ['codex', { models: discovered(['kept']), complete: true }],
    ]);
    const synced = syncCustomProviderModelDiscovery(config([]), discovery);
    expect(synced).not.toBeNull();
    expect(syncCustomProviderModelDiscovery(synced!, discovery)).toBeNull();
  });
});

describe('createCustomProviderModelAutoRefresh', () => {
  function setup(overrides: Partial<Parameters<typeof createCustomProviderModelAutoRefresh>[0]> = {}) {
    const initial = syncCustomProviderModelDiscovery(config([]), new Map<AgentKind, { models: DiscoveredModel[]; complete?: boolean }>([
      ['codex', { models: discovered(['old']), complete: true }],
    ]))!;
    const deps = {
      getCustomProvider: vi.fn(async () => initial),
      updateCustomProviderIfUnchanged: vi.fn(async () => true),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: discovered(['old', 'new']), complete: true })),
      readCustomProviderKey: vi.fn(() => 'test-key'),
      readCustomProviderHeaders: vi.fn(() => null),
      refreshCatalog: vi.fn(async () => undefined),
      log: { warn: vi.fn() },
      ...overrides,
    };
    return { initial, deps, refresh: createCustomProviderModelAutoRefresh(deps) };
  }

  it('fetches connected agents, persists discovered models, and refreshes the catalog', async () => {
    const { initial, deps, refresh } = setup();
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(deps.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'codex',
      baseUrl: 'http://127.0.0.1:3425/v1',
      authMethod: 'apiKey',
      apiKey: 'test-key',
      savedProviderId: 'magpie',
    }));
    expect(deps.updateCustomProviderIfUnchanged).toHaveBeenCalledWith(
      'magpie',
      initial,
      expect.objectContaining({
        runtimes: expect.objectContaining({
          codex: expect.objectContaining({
            models: expect.arrayContaining([
              expect.objectContaining({ id: 'new', listedUpstream: true }),
            ]),
          }),
        }),
      }),
      expect.objectContaining({ assertWritable: expect.any(Function) }),
    );
    expect(deps.refreshCatalog).toHaveBeenCalledOnce();
  });

  it('uses a per-refresh guarded fetch factory when provided', async () => {
    const factoryFetch = vi.fn(async () => ({ ok: true, models: discovered(['old', 'new']), complete: true }));
    const createFetchProviderModels = vi.fn(() => factoryFetch);
    const { deps, refresh } = setup({ createFetchProviderModels });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(createFetchProviderModels).toHaveBeenCalledWith(expect.any(Function));
    expect(factoryFetch).toHaveBeenCalledOnce();
    expect(deps.fetchProviderModels).not.toHaveBeenCalled();
  });

  it('applies GLM Flash revocation when the catalog fetch fails with an unavailable probe', async () => {
    const flash = {
      id: 'glm-realtime-flash',
      name: 'GLM Flash',
      listedUpstream: true,
      discoveredMetadata: {
        mode: 'realtime' as const,
        modalities: { input: ['text', 'audio'], output: ['audio'] },
      },
    } as ProviderRuntimeModelConfig;
    const initial: CustomProviderConfig = {
      id: 'glm',
      name: 'GLM',
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          catalogPresetId: 'zhipu-glm-cn',
          models: [flash],
        },
      },
    };
    let saved: CustomProviderConfig | null = null;
    const { deps, refresh } = setup({
      getCustomProvider: vi.fn(async () => initial),
      updateCustomProviderIfUnchanged: async (...args: [string, CustomProviderConfig, CustomProviderConfig]) => {
        saved = args[2];
        return true;
      },
      fetchProviderModels: vi.fn(async () => ({
        ok: false,
        code: 'UPSTREAM_UNREACHABLE' as const,
        glmFlashProbe: 'unavailable' as const,
      })),
    });
    await expect(refresh('glm', () => undefined)).resolves.toBe(true);
    const next = saved as CustomProviderConfig | null;
    expect(next?.runtimes.codex?.models.find((model) => model.id === 'glm-realtime-flash')?.discoveredMetadata?.modalities).toBeUndefined();
    expect(deps.refreshCatalog).toHaveBeenCalledOnce();
  });

  it('returns a failure result when every agent fetch fails without writing config', async () => {
    const { deps, refresh } = setup({
      fetchProviderModels: vi.fn(async () => ({ ok: false, code: 'UPSTREAM_UNREACHABLE' as const })),
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(false);
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
    expect(deps.refreshCatalog).not.toHaveBeenCalled();
  });

  it('does not write when discovery matches the stored config', async () => {
    const { deps, refresh } = setup({
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: discovered(['old']), complete: true })),
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('stops without writing when the owner changes during discovery', async () => {
    let current = true;
    const { deps, refresh } = setup({
      fetchProviderModels: vi.fn(async () => {
        current = false;
        return { ok: true, models: discovered(['old', 'new']), complete: true };
      }),
    });
    await expect(refresh('magpie', () => {
      if (!current) throw new Error('owner changed');
    })).rejects.toThrow('owner changed');
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('forwards the saved catalog preset and GLM realtime probe into discovery', async () => {
    const flash = {
      id: 'glm-realtime-flash',
      name: 'GLM Flash',
      listedUpstream: true,
      discoveredMetadata: {
        mode: 'realtime' as const,
        modalities: { input: ['text', 'audio'], output: ['audio'] },
      },
    } as ProviderRuntimeModelConfig;
    const initial: CustomProviderConfig = {
      id: 'glm',
      name: 'GLM',
      runtimes: {
        codex: {
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          catalogPresetId: 'zhipu-glm-cn',
          models: [flash],
        },
      },
    };
    const probe = vi.fn(async () => 'unknown' as const);
    let saved: CustomProviderConfig | null = null;
    const { deps, refresh } = setup({
      getCustomProvider: vi.fn(async () => initial),
      probeGlmFlash: probe,
      updateCustomProviderIfUnchanged: async (...args: [string, CustomProviderConfig, CustomProviderConfig]) => {
        saved = args[2];
        return true;
      },
      fetchProviderModels: vi.fn(async () => ({
        ok: true,
        models: discovered(['glm-5']),
        complete: true,
        glmFlashProbe: 'unknown' as const,
      })),
    });
    await expect(refresh('glm', () => undefined)).resolves.toBe(true);
    expect(deps.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({
      catalogPresetId: 'zhipu-glm-cn',
      probeGlmFlash: expect.any(Function),
    }));
    const next = saved as CustomProviderConfig | null;
    expect(next?.runtimes.codex?.models.find((model) => model.id === 'glm-realtime-flash')?.missingUpstream).toBeUndefined();
  });

  it('forwards the saved catalog preset into discovery', async () => {
    const initial: CustomProviderConfig = {
      id: 'sub2api',
      name: 'Sub2API',
      runtimes: {
        codex: {
          baseUrl: 'https://gateway.example/v1',
          catalogPresetId: 'sub2api',
          models: [],
        },
      },
    };
    const { deps, refresh } = setup({
      getCustomProvider: vi.fn(async () => initial),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: discovered(['new-model']), complete: true })),
    });
    await expect(refresh('sub2api', () => undefined)).resolves.toBe(true);
    expect(deps.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({
      catalogPresetId: 'sub2api',
    }));
  });

  it('skips saving when the Codex config signature changes while local Codex sessions are busy', async () => {
    const { deps, refresh } = setup({
      codexCustomProviderConfigSignature: (provider) => String(provider.runtimes.codex?.models.length ?? 0),
      listBusyLocalCodexSessionIds: () => ['busy-codex-session'],
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
    expect(deps.refreshCatalog).not.toHaveBeenCalled();
  });

  it('refreshes idle Codex hosts after the catalog updates when the signature changes', async () => {
    const order: string[] = [];
    const prepare = vi.fn(async () => { order.push('prepare'); });
    const finalize = vi.fn(async () => { order.push('finalize'); });
    const cancel = vi.fn();
    const refreshCatalog = vi.fn(async () => { order.push('catalog'); });
    const { deps, refresh } = setup({
      codexCustomProviderConfigSignature: (provider) => String(provider.runtimes.codex?.models.length ?? 0),
      listBusyLocalCodexSessionIds: () => [],
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      cancelCodexCustomProviderHostChange: cancel,
      refreshCatalog,
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(prepare).toHaveBeenCalledOnce();
    expect(deps.updateCustomProviderIfUnchanged).toHaveBeenCalledOnce();
    expect(finalize).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(refreshCatalog).toHaveBeenCalledOnce();
    expect(order).toEqual(['prepare', 'catalog', 'finalize']);
  });

  it('cancels the prepared Codex host change when finalization fails', async () => {
    const prepare = vi.fn(async () => undefined);
    const finalize = vi.fn(async () => { throw new Error('finalize failed'); });
    const cancel = vi.fn();
    const { refresh } = setup({
      codexCustomProviderConfigSignature: (provider) => String(provider.runtimes.codex?.models.length ?? 0),
      listBusyLocalCodexSessionIds: () => [],
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      cancelCodexCustomProviderHostChange: cancel,
    });
    await expect(refresh('magpie', () => undefined)).rejects.toThrow('finalize failed');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels the prepared Codex host change when revalidation fails', async () => {
    let revision = 1;
    const prepare = vi.fn(async () => { revision = 2; });
    const finalize = vi.fn(async () => undefined);
    const cancel = vi.fn();
    const { deps, refresh } = setup({
      codexCustomProviderConfigSignature: (provider) => String(provider.runtimes.codex?.models.length ?? 0),
      listBusyLocalCodexSessionIds: () => [],
      getProviderRouteCredentialRevision: () => revision,
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      cancelCodexCustomProviderHostChange: cancel,
    });
    await expect(refresh('magpie', () => undefined)).rejects.toThrow('Provider changed during model discovery');
    expect(prepare).toHaveBeenCalledOnce();
    expect(finalize).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('cancels the prepared Codex host change when the config CAS misses', async () => {
    const prepare = vi.fn(async () => undefined);
    const finalize = vi.fn(async () => undefined);
    const cancel = vi.fn();
    const { refresh } = setup({
      codexCustomProviderConfigSignature: (provider) => String(provider.runtimes.codex?.models.length ?? 0),
      listBusyLocalCodexSessionIds: () => [],
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      cancelCodexCustomProviderHostChange: cancel,
      updateCustomProviderIfUnchanged: vi.fn(async () => false),
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(prepare).toHaveBeenCalledOnce();
    expect(finalize).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects discovery when provider credentials change during the fetch', async () => {
    let revision = 1;
    const { deps, refresh } = setup({
      getProviderRouteCredentialRevision: () => revision,
      isProviderRouteMutationInProgress: () => false,
      fetchProviderModels: vi.fn(async () => {
        revision = 2;
        return { ok: true, models: discovered(['old', 'new']), complete: true };
      }),
    });
    await expect(refresh('magpie', () => undefined)).rejects.toThrow('Provider changed during model discovery');
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('skips discovery while a provider mutation is in progress', async () => {
    const { deps, refresh } = setup({
      getProviderRouteCredentialRevision: () => 1,
      isProviderRouteMutationInProgress: () => true,
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(false);
    expect(deps.fetchProviderModels).not.toHaveBeenCalled();
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('rejects saving when a provider mutation starts during discovery', async () => {
    let mutating = false;
    const { deps, refresh } = setup({
      getProviderRouteCredentialRevision: () => 1,
      isProviderRouteMutationInProgress: () => mutating,
      fetchProviderModels: vi.fn(async () => {
        mutating = true;
        return { ok: true, models: discovered(['old', 'new']), complete: true };
      }),
    });
    await expect(refresh('magpie', () => undefined)).rejects.toThrow('Provider changed during model discovery');
    expect(deps.updateCustomProviderIfUnchanged).not.toHaveBeenCalled();
  });

  it('skips OAuth and managed local providers', async () => {
    const { deps, refresh } = setup({
      getCustomProvider: vi.fn(async () => ({ ...config([]), auth: { method: 'oauth' as const, oauth: {} } } as CustomProviderConfig)),
    });
    await expect(refresh('magpie', () => undefined)).resolves.toBe(true);
    expect(deps.fetchProviderModels).not.toHaveBeenCalled();
    await expect(refresh('cindy-local-ollama', () => undefined)).resolves.toBe(true);
    expect(deps.getCustomProvider).toHaveBeenCalledOnce();
  });
});
