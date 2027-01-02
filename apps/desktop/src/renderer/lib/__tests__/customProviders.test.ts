import {
  buildUserProvider,
  BUNDLED_CATALOG,
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  parseModelsListResponse,
} from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { customProviderSecretStorageKey } from '@/../shared/providerSecrets';

import {
  appendDiscoveredCustomProviderModels,
  createCustomProvider,
  customProviderModelConfigFromCatalogModel,
  customProviderWireProtocolForSave,
  deleteCustomProvider,
  fetchCustomProviderModelsForRefresh,
  findWithdrawnCustomProviderModels,
  piCatalogProviderIdAfterRouteEdit,
  providerViewToCustomProviderConfig,
  readCustomProviderKey,
  updateCustomProvider,
} from '../customProviders';
import type {
  CatalogModel,
  ProviderRuntimeModelConfig,
  ProviderView,
} from '@cindy/model-providers';
import { fetchProviderModels, buildModelsFetchRequest } from '../../../main/maker-host/provider-model-fetch';
import { acceptsModelSourceSnapshot, modelSourceRequestSignature } from '../../../main/maker-host/model-source-snapshots';
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saved Hinoki refresh batch', () => {
  const agents = ['claude-code', 'codex', 'pi'] as const;
  function fixture(id = 'hinoki') {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
    const raw = { id: 'saved-hinoki', name: 'Hinoki', runtimes: structuredClone(preset.runtimes) };
    const provider = { ...buildUserProvider(raw, { presets: [preset] }), connected: true } as ProviderView;
    expect(provider.agents).toEqual(expect.arrayContaining([...agents]));
    return { provider, config: providerViewToCustomProviderConfig(provider) };
  }
  function bridge(read: (key: string) => Promise<string | null>, transport: typeof fetch) {
    const ipc = vi.fn(input => fetchProviderModels(input, transport));
    vi.stubGlobal('window', { electronAPI: { safeStorageRead: read, maker: { fetchProviderModels: ipc } } });
    return ipc;
  }
  it('waits for all saved keys, then shares one HTTP read with independent agent receipts', async () => {
    const { provider, config } = fixture();
    let release!: () => void;
    const keyGate = new Promise<void>(resolve => { release = resolve; });
    const read = vi.fn(async key => {
      if (key === customProviderSecretStorageKey(provider.id, 'pi')) await keyGate;
      return 'fake-hinoki-key';
    });
    const transport = vi.fn(async () => new Response(JSON.stringify({ data: [{
      id: 'future-model', owned_by: 'fake-source', magpie_label: 'Model · fake-source',
    }] })));
    const ipc = bridge(read, transport);
    const pending = fetchCustomProviderModelsForRefresh(provider, config);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(ipc).not.toHaveBeenCalled();
    release();
    const results = (await pending)!;
    expect(ipc).toHaveBeenCalledTimes(3);
    expect(transport).toHaveBeenCalledOnce();
    const snapshots = new Set<string>();
    for (const { agent, result } of results) {
      expect(result.ok).toBe(true);
      const model = result.models![0]; snapshots.add(model.discoverySnapshotId!);
      const request = ipc.mock.calls.find(([input]) => input.agent === agent)![0];
      expect(request).toMatchObject({ savedProviderId: provider.id, apiKey: 'fake-hinoki-key', wireProtocol: 'openai-chat' });
      const { url, init } = buildModelsFetchRequest(request);
      const signature = modelSourceRequestSignature(url, init);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agent, signature)).toBe(true);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agents.find(a => a !== agent)!, signature)).toBe(false);
    }
    expect(snapshots.size).toBe(3);
    expect(results[0].result.models).not.toBe(results[1].result.models);
    await fetchCustomProviderModelsForRefresh(provider, config);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('shares the saved Command Code catalog read but applies each runtime protocol separately', async () => {
    const { provider, config } = fixture('command-code');
    const transport = vi.fn(async () => Response.json({ data: [
      { id: 'claude', supported_endpoints: ['/messages'] },
      { id: 'responses', supported_endpoints: ['/responses'] },
      { id: 'chat', supported_endpoints: ['/chat/completions'] },
    ] }));
    bridge(async () => 'fixture-key', transport);
    const results = await fetchCustomProviderModelsForRefresh(provider, config);
    expect(transport).toHaveBeenCalledOnce();
    expect(Object.fromEntries(results!.map(({ agent, result }) => [agent, result.models?.map(model => model.id)])))
      .toEqual({ 'claude-code': ['claude'], codex: ['responses'], pi: ['chat'] });
  });

  it('keeps distinct saved keys separate at the real Main discovery entry', async () => {
    const { provider, config } = fixture();
    const transport = vi.fn<typeof fetch>(async () => new Response('{"data":[{"id":"future-model"}]}'));
    bridge(async storageKey => 'fake-' + storageKey, transport);
    const results = (await fetchCustomProviderModelsForRefresh(provider, config))!;
    expect(results.every(r => r.result.ok)).toBe(true);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(new Set(transport.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).size).toBe(3);
  });
  it.each(['network', 'http', 'json', 'business', 'empty'] as const)
  ('preserves %s results and allows the next refresh to recover', async kind => {
    const { provider, config } = fixture(); let recovered = false;
    const transport = vi.fn(async () => {
      if (recovered) return new Response('{"data":[{"id":"recovered"}]}');
      if (kind === 'network') throw new TypeError('controlled network failure');
      return new Response(kind === 'json' ? 'invalid-json' : kind === 'business'
        ? '{"error":"fake invalid key","data":[]}' : '{"data":[]}', { status: kind === 'http' ? 401 : 200 });
    });
    bridge(async () => 'fake-hinoki-key', transport);
    const results = (await fetchCustomProviderModelsForRefresh(provider, config))!;
    expect(transport).toHaveBeenCalledOnce();
    expect(results.every(r => r.result.ok === (kind === 'empty'))).toBe(true);
    if (kind === 'empty') expect(results.map(r => r.result.models)).toEqual([[], [], []]);
    if (kind === 'http') expect(results.every(r => r.result.status === 401)).toBe(true);
    recovered = true;
    expect((await fetchCustomProviderModelsForRefresh(provider, config))!.every(r => r.result.ok)).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('leaves changed directory views and other suppliers on their existing caller path', async () => {
    for (const modelsUrl of ['https://inference.hinoki.security/v1/models?view=chat', 'https://other.example/v1/models']) {
      const { provider, config } = fixture();
      for (const rt of Object.values(config.runtimes)) rt!.modelsUrl = modelsUrl;
      const read = vi.fn(); const ipc = vi.fn();
      vi.stubGlobal('window', { electronAPI: { safeStorageRead: read, maker: { fetchProviderModels: ipc } } });
      expect(await fetchCustomProviderModelsForRefresh(provider, config)).toBeNull();
      expect(read).not.toHaveBeenCalled(); expect(ipc).not.toHaveBeenCalled();
    }
  });
  it('leaves native OAuth on its existing caller path without reading an API key', async () => {
    const { provider, config } = fixture(); provider.auth = { method: 'oauth', native: 'claude' };
    const read = vi.fn(); const ipc = vi.fn();
    vi.stubGlobal('window', { electronAPI: { safeStorageRead: read, maker: { fetchProviderModels: ipc } } });
    expect(await fetchCustomProviderModelsForRefresh(provider, config)).toBeNull();
    expect(read).not.toHaveBeenCalled(); expect(ipc).not.toHaveBeenCalled();
  });
  it('does not start partial discovery if a stored key cannot be read', async () => {
    const { provider, config } = fixture(); const transport = vi.fn();
    bridge(async key => { if (key === customProviderSecretStorageKey(provider.id, 'pi')) throw new Error('controlled key read failure'); return 'fake-key'; }, transport);
    await expect(fetchCustomProviderModelsForRefresh(provider, config)).rejects.toThrow('controlled key read failure');
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('piCatalogProviderIdAfterRouteEdit', () => {
  const official = {
    baseUrl: 'https://api.example.com/anthropic',
    wireProtocol: 'anthropic-messages' as const,
    piCatalogProviderId: 'example',
  };

  it('keeps a newly applied marker and an unchanged official route', () => {
    expect(
      piCatalogProviderIdAfterRouteEdit(
        'pi',
        { ...official, piCatalogProviderId: undefined },
        official,
      ),
    ).toBe('example');
    expect(piCatalogProviderIdAfterRouteEdit('pi', official, official)).toBe('example');
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', official, {
        ...official,
        baseUrl: `${official.baseUrl}/`,
      }),
    ).toBe('example');
  });

  it('clears the marker after either endpoint or protocol is edited', () => {
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', official, {
        ...official,
        baseUrl: 'https://proxy.example/v1',
      }),
    ).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', official, {
        ...official,
        wireProtocol: 'openai-chat',
      }),
    ).toBeUndefined();
  });

  it('keeps the marker when a temporary route edit is reverted before the final save', () => {
    const temporaryEdit = {
      ...official,
      baseUrl: 'https://proxy.example/v1',
    };
    expect(piCatalogProviderIdAfterRouteEdit('pi', official, temporaryEdit)).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', official, {
        ...temporaryEdit,
        baseUrl: official.baseUrl,
      }),
    ).toBe('example');
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', official, {
        ...temporaryEdit,
        wireProtocol: official.wireProtocol,
      }),
    ).toBeUndefined();
  });

  it('treats an omitted Pi protocol as a configuration change, not Chat', () => {
    const openAiChat = {
      ...official,
      wireProtocol: 'openai-chat' as const,
    };
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', openAiChat, {
        ...openAiChat,
        wireProtocol: undefined,
      }),
    ).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit(
        'pi',
        {
          ...openAiChat,
          wireProtocol: undefined,
        },
        openAiChat,
      ),
    ).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', openAiChat, {
        ...openAiChat,
        wireProtocol: 'anthropic-messages',
      }),
    ).toBeUndefined();
  });

  it('clears the marker after any model metadata is edited', () => {
    const withModels: {
      baseUrl: string;
      wireProtocol: 'anthropic-messages';
      piCatalogProviderId: string;
      models: ProviderRuntimeModelConfig[];
    } = {
      ...official,
      models: [
        {
          id: 'model-a',
          name: 'Model A',
          contextWindow: 128_000,
          supportsImageInput: true,
          reasoning: true,
          reasoningEfforts: ['low', 'high'],
          reasoningDefaultEffort: 'high',
        },
      ],
    };
    expect(piCatalogProviderIdAfterRouteEdit('pi', withModels, withModels)).toBe('example');
    const editedModels: ProviderRuntimeModelConfig[] = [
      { ...withModels.models[0], name: 'Renamed' },
      { ...withModels.models[0], contextWindow: 64_000 },
      { ...withModels.models[0], supportsImageInput: false },
      { ...withModels.models[0], reasoningEfforts: ['low'] },
    ];
    for (const model of editedModels) {
      expect(
        piCatalogProviderIdAfterRouteEdit('pi', withModels, {
          ...withModels,
          models: [model],
        }),
      ).toBeUndefined();
    }
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [
          ...withModels.models,
          { id: 'models-url-only', name: 'Models URL Only', defaultEnabled: false },
        ],
      }),
    ).toBe('example');
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [{ ...withModels.models[0], defaultEnabled: false }],
      }),
    ).toBe('example');
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [],
      }),
    ).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [
          {
            id: 'model-b',
            name: 'My Model B',
            contextWindow: 64_000,
            supportsImageInput: false,
            reasoning: true,
            reasoningEfforts: ['low'],
            reasoningDefaultEffort: 'low',
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [{ id: 'new-model', name: 'New model' }, withModels.models[0]],
      }),
    ).toBe('example');
    const twoModels = {
      ...withModels,
      models: [withModels.models[0], { id: 'model-b', name: 'Model B', contextWindow: 64_000 }],
    };
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', twoModels, {
        ...twoModels,
        models: [...twoModels.models].reverse(),
      }),
    ).toBe('example');
    expect(
      piCatalogProviderIdAfterRouteEdit('pi', withModels, {
        ...withModels,
        models: [{ ...withModels.models[0], name: 'Edited first duplicate' }, withModels.models[0]],
      }),
    ).toBeUndefined();
  });
});

  it('persists the Pi provider default without rewriting model overrides', () => {
    expect(customProviderWireProtocolForSave('pi', 'openai-chat', 'openai-chat')).toBe(
      'openai-chat',
    );
  });

  it('keeps non-PI default protocol serialization sparse', () => {
    expect(
      customProviderWireProtocolForSave('codex', 'openai-responses', 'openai-responses'),
    ).toBeUndefined();
  });describe('customProviderModelConfigFromCatalogModel', () => {
  it('does not freeze the materialized custom-provider default into user config', () => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'default-context',
        name: 'Default Context',
        contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      }),
    ).toEqual({
      id: 'default-context',
      name: 'Default Context',
    });
  });

  it('preserves a provider-specific non-default context window', () => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'MiniMax-M3',
        name: 'MiniMax M3',
        contextWindow: 1_000_000,
      }),
    ).toEqual({
      id: 'MiniMax-M3',
      name: 'MiniMax M3',
      contextWindow: 1_000_000,
    });
  });

  it.each([200_000, 500_000])('preserves an explicit %i override across default changes', contextWindow => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'pinned-default',
        name: 'Pinned',
        contextWindow,
        contextWindowExplicit: true,
      }),
    ).toEqual({
      id: 'pinned-default',
      name: 'Pinned',
      contextWindow,
    });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps materialized defaults sparse through the %s edit round trip', agent => {
    for (const contextWindow of [200_000, 500_000]) {
      const model = { id: 'private-default', name: 'Private', contextWindow, contextWindowExplicit: false };
      const saved = customProviderModelConfigFromCatalogModel(model, agent);
      expect(saved).toEqual({ id: model.id, name: model.name });
      const rebuilt = buildUserProvider({
        id: 'round-trip', name: 'Round Trip',
        runtimes: { [agent]: { baseUrl: 'https://private.example/v1', wireProtocol: 'openai-chat', models: [saved] } },
      }).models[agent]![0];
      expect(rebuilt.contextWindow).toBe(500_000);
      expect(rebuilt.contextWindowExplicit).toBeUndefined();
      expect(model.contextWindow).toBe(contextWindow);
    }
  });

  it('preserves hidden defaults while round-tripping catalog models', () => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'discovered',
        name: 'Discovered',
        contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
        defaultEnabled: false,
      }),
    ).toEqual({
      id: 'discovered',
      name: 'Discovered',
      defaultEnabled: false,
    });
  });

  it('preserves an explicit Pi image-input capability through the edit round trip', () => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'vision-model',
        name: 'Vision Model',
        contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
        supportsImageInput: true,
      }),
    ).toEqual({
      id: 'vision-model',
      name: 'Vision Model',
      supportsImageInput: true,
    });
  });

  it('preserves a model-specific route through the edit round trip', () => {
    expect(
      customProviderModelConfigFromCatalogModel({
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
        route: {
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          wireProtocol: 'openai-responses',
        },
      }),
    ).toEqual({
      id: 'glm-5.3',
      name: 'GLM-5.3',
      route: {
        baseUrl: 'https://open.bigmodel.cn/api/v1',
        wireProtocol: 'openai-responses',
      },
    });
  });

  it('preserves reasoning metadata when reconstructing every engine', () => {
    const catalogModel = {
      id: 'reasoner',
      name: 'Reasoner',
      contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      efforts: ['low', 'high', 'xhigh'] as CatalogModel['efforts'],
      defaultEffort: 'xhigh' as const,
    };
    expect(customProviderModelConfigFromCatalogModel(catalogModel, 'pi')).toEqual({
      id: 'reasoner',
      name: 'Reasoner',
      efforts: ['low', 'high', 'xhigh'], defaultEffort: 'xhigh',
      reasoning: true,
      reasoningEfforts: ['low', 'high', 'xhigh'],
      reasoningDefaultEffort: 'xhigh',
    });
    expect(customProviderModelConfigFromCatalogModel(catalogModel, 'codex')).toEqual({
      id: 'reasoner',
      name: 'Reasoner',
      efforts: ['low', 'high', 'xhigh'], defaultEffort: 'xhigh',
    });
  });
});

describe('providerViewToCustomProviderConfig Pi catalog metadata', () => {
  it('preserves the hidden Pi official catalog provider id', () => {
    const provider = {
      id: 'deepseek',
      name: 'DeepSeek',
      source: 'user',
      agents: ['pi'],
      auth: { method: 'apiKey' },
      routing: {
        pi: {
          upstream: 'https://api.deepseek.com',
          authStrategy: 'api-key-header',
          piCatalogProviderId: 'deepseek',
        },
      },
      models: {
        pi: [
          {
            id: 'deepseek-v4-pro',
            name: 'DeepSeek V4 Pro',
            contextWindow: 1_000_000,
            efforts: ['high', 'max'],
            defaultEffort: 'high',
          },
        ],
      },
    } as ProviderView;
    expect(providerViewToCustomProviderConfig(provider).runtimes.pi?.piCatalogProviderId).toBe(
      'deepseek',
    );
  });
});

describe('providerViewToCustomProviderConfig', () => {
  it.each(['claude', 'xai'] as const)('preserves the %s account binding when renaming an all-Harness view', native => {
    const id = `${native}-second`;
    const config = providerViewToCustomProviderConfig({
      id, name: 'My account', source: 'user', connected: true,
      auth: { method: 'oauth', native }, agents: ['claude-code', 'codex', 'pi'], models: {}, routing: {},
    });
    const agent = native === 'claude' ? 'claude-code' : 'codex';
    expect(config.id).toBe(id);
    expect(config.name).toBe('My account');
    expect(config.auth).toEqual({ method: 'oauth', native });
    expect(Object.keys(config.runtimes)).toEqual([agent]);
    expect(config.runtimes[agent]?.models).toEqual([]);
    expect(config.runtimes[agent]?.baseUrl).toBe(native === 'claude' ? 'https://api.anthropic.com' : 'https://api.x.ai/v1');
  });
  it('restores the stored id for a legacy custom xai runtime projection', () => {
    const provider = {
      id: 'custom:xai',
      name: 'Legacy custom xAI',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: {
        codex: {
          upstream: 'https://private-xai.example/v1',
          authStrategy: 'api-key-header',
        },
      },
      models: {
        codex: [
          {
            id: 'private-grok',
            name: 'Private Grok',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).id).toBe('xai');
  });

  it('preserves no-auth and exact request-path fields through the edit round trip', () => {
    const provider = {
      id: 'local-chat',
      name: 'Local Chat',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'none' },
      access: { kind: 'api' },
      routing: {
        codex: {
          upstream: 'http://127.0.0.1:4000/v1',
          authStrategy: 'none',
          wireProtocol: 'openai-chat',
          requestPath: '/tenant/acme/infer?stream=1',
          modelsUrl: 'http://127.0.0.1:4000/v1/models',
        },
      },
      models: {
        codex: [
          {
            id: 'local-model',
            name: 'Local Model',
            contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider)).toEqual({
      id: 'local-chat',
      name: 'Local Chat',
      auth: { method: 'none' },
      runtimes: {
        codex: {
          baseUrl: 'http://127.0.0.1:4000/v1',
          requestPath: '/tenant/acme/infer?stream=1',
          wireProtocol: 'openai-chat',
          modelsUrl: 'http://127.0.0.1:4000/v1/models',
          models: [{ id: 'local-model', name: 'Local Model', efforts: [], defaultEffort: null }],
        },
      },
    });
  });

  it('preserves model-level routes through the edit round trip', () => {
    const provider = {
      id: 'glm-coding-plan',
      name: 'GLM Coding Plan',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: {
        codex: {
          upstream: 'https://open.bigmodel.cn/api/paas/v4',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-chat',
          requestPath: '/chat/completions',
        },
      },
      models: {
        codex: [
          {
            id: 'glm-5.3',
            name: 'GLM-5.3',
            contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
            efforts: [],
            defaultEffort: null,
            route: {
              baseUrl: 'https://open.bigmodel.cn/api/v1',
              wireProtocol: 'openai-responses',
              requestPath: '/responses',
            },
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).runtimes.codex?.models).toEqual([
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        efforts: [], defaultEffort: null,
        route: {
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          wireProtocol: 'openai-responses',
          requestPath: '/responses',
        },
      },
    ]);
  });

  it('round-trips Codex image generation independently from image input', () => {
    const provider = {
      id: 'image-provider',
      name: 'Image Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: {
        codex: {
          upstream: 'https://image.example/v1',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          imageApi: 'openai-images',
        },
      },
      models: {
        codex: [
          {
            id: 'image-model',
            name: 'Image Model',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
            supportsImageInput: false,
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).runtimes.codex).toMatchObject({
      supportsImageGeneration: true,
      imageApi: 'openai-images',
      models: [{ id: 'image-model', name: 'Image Model' }],
    });
  });

  it('round-trips Codex Responses WebSocket transport from a provider view', () => {
    const provider = {
      id: 'ws-provider',
      name: 'WebSocket Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: {
        codex: {
          upstream: 'https://ws.example/v1',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-responses',
          supportsWebSockets: true,
        },
      },
      models: {
        codex: [{
          id: 'chat-text',
          name: 'Chat Text',
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
          supportsImageInput: false,
        }],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).runtimes.codex).toMatchObject({
      supportsWebSockets: true,
      models: [{ id: 'chat-text', name: 'Chat Text' }],
    });
  });

  it('round-trips Pi reasoning efforts from a provider view', () => {
    const provider = {
      id: 'local-reasoning',
      name: 'Local Reasoning',
      source: 'user',
      agents: ['pi'],
      auth: { method: 'none' },
      access: { kind: 'api' },
      routing: {
        pi: {
          upstream: 'http://127.0.0.1:4000/v1',
          authStrategy: 'none',
          wireProtocol: 'openai-responses',
        },
      },
      models: {
        pi: [
          {
            id: 'reasoner',
            name: 'Reasoner',
            contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW,
            efforts: ['low', 'high', 'xhigh'],
            defaultEffort: 'high',
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).runtimes.pi?.models).toEqual([
      {
        id: 'reasoner',
        name: 'Reasoner',
        efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high',
        reasoning: true,
        reasoningEfforts: ['low', 'high', 'xhigh'],
        reasoningDefaultEffort: 'high',
      },
    ]);
  });

  it('preserves non-secret presence metadata for main-only runtime headers', () => {
    const provider = {
      id: 'headered-provider',
      name: 'Headered provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          upstream: 'https://api.example/v1',
          authStrategy: 'api-key-header',
          headerOverrideState: 'configured',
        },
      },
      models: {
        codex: [
          {
            id: 'model',
            name: 'Model',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      connected: true,
    } satisfies ProviderView;

    expect(providerViewToCustomProviderConfig(provider).runtimes.codex).toMatchObject({
      headersState: 'configured',
    });
  });
});

describe('findWithdrawnCustomProviderModels', () => {
  const listed = (id: string) => ({ id, name: id, discoveredMetadata: { name: id }, listedUpstream: true as const });
  it.each([
    ['unmarked rows (manual, wizard `{}`, renamed, routed) are never offered',
      [{ id: 'manual', name: 'Manual' }, { id: 'wizard', name: 'Wizard', discoveredMetadata: {} },
        { ...listed('renamed'), nameExplicit: true },
        { ...listed('routed'), route: { baseUrl: 'https://extra.example/v1' } }, listed('kept')],
      ['kept'], [], false],
    ['one of four missing is an ordinary withdrawal',
      ['a', 'b', 'c', 'd'].map(listed), ['b', 'c', 'd'], ['a'], false],
    ['half missing looks like an incomplete upstream response',
      ['a', 'b', 'c', 'd'].map(listed), ['c', 'd'], ['a', 'b'], true],
    ['a single replaced model is suspicious too',
      [listed('a')], ['z'], ['a'], true],
    ['an empty catalog is always suspicious',
      [listed('a'), listed('b'), listed('c')], [], ['a', 'b', 'c'], true],
  ])('%s', (_name, models, current, withdrawn, suspicious) => {
    const result = findWithdrawnCustomProviderModels(models as never, current.map(id => ({ id, name: id })));
    expect(result.withdrawn.map(model => model.id)).toEqual(withdrawn);
    expect(result.suspicious).toBe(suspicious);
  });

  it('marks only rows the refreshed catalog listed, never manual ones, and voids stale absence', () => {
    const { models } = appendDiscoveredCustomProviderModels(
      [{ id: 'manual', name: 'Manual' }, { id: 'gone', name: 'Gone', discoveredMetadata: {} },
        { id: 'back', name: 'Back', discoveredMetadata: {}, listedUpstream: true, missingUpstream: true }],
      [{ id: 'manual', name: 'Manual upstream' }, { id: 'fresh', name: 'Fresh' }, { id: 'back', name: 'Back' }],
    );
    expect(Object.fromEntries(models.map(model => [model.id, model.listedUpstream ?? false])))
      .toEqual({ fresh: true, manual: false, gone: false, back: true });
    expect(models.find(model => model.id === 'back')?.missingUpstream).toBeUndefined();
  });
});

describe('appendDiscoveredCustomProviderModels', () => {
  it('refreshes an existing MiMo Token Plan connection with ID-only speech models in place', () => {
    const existing: ProviderRuntimeModelConfig[] = [
      { id: 'mimo-v2.5', name: 'MiMo V2.5' },
      { id: 'mimo-v2.5-tts', name: 'My speech', defaultEnabled: false },
      { id: 'mimo-v2.5-tts-voiceclone', name: 'My clone', mode: 'chat', defaultEnabled: false },
    ];
    const discovered = parseModelsListResponse({ data: [
      { id: 'mimo-v2.5' },
      { id: 'mimo-v2.5-tts' },
      { id: 'mimo-v2.5-tts-voiceclone' },
      { id: 'mimo-v2.5-tts-voicedesign' },
      { id: 'mimo-v2.5-tts-v2' },
      { id: 'mimo-v2.5-pro' },
    ] })!;
    const { models, addedIds } = appendDiscoveredCustomProviderModels(
      existing,
      discovered,
      'https://token-plan-cn.xiaomimimo.com/v1/models',
    );
    expect(addedIds).toEqual(['mimo-v2.5-tts-voicedesign', 'mimo-v2.5-tts-v2', 'mimo-v2.5-pro']);
    const provider = buildUserProvider({
      id: 'mimo-token-plan',
      name: 'MiMo Token Plan',
      runtimes: {
        codex: {
          baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
          wireProtocol: 'openai-chat',
          models,
        },
      },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(provider.audioModels?.map(model => [model.id, model.defaultEnabled]))
      .toEqual([['mimo-v2.5-tts-voicedesign', true], ['mimo-v2.5-tts', false]]);
    expect(provider.audioModels?.every(model => model.nativeApi === undefined)).toBe(true);
    expect(provider.models.codex!.find(model => model.id === 'mimo-v2.5-tts-voiceclone'))
      .toMatchObject({ mode: 'chat', defaultEnabled: false });
    for (const id of ['mimo-v2.5', 'mimo-v2.5-pro', 'mimo-v2.5-tts-v2'])
      expect(provider.models.codex!.find(model => model.id === id)?.mode, id).toBeUndefined();
  });

  it('repairs confirmed OpenRouter discovery wrappers while preserving explicit model fields and manual IDs', () => {
    const existing = [
      { id: 'anthropic/openai/new[1m]', name: 'Wrong wrapper', discoveredMetadata: {}, contextWindow: 64000 },
      { id: 'openai/new', name: 'Current', discoveredMetadata: {}, defaultEnabled: false },
      { id: 'anthropic/manual/id', name: 'Manual', nameExplicit: true, discoveredMetadata: {} },
    ];
    const discovered = [{ id: 'openai/new', name: 'Official', discoveredMetadata: { contextWindow: 128000 } },
      { id: 'manual/id', name: 'Other model' }];
    const result = appendDiscoveredCustomProviderModels(existing, discovered, 'https://openrouter.ai/api/v1/models');
    expect(result.models.map(model => model.id)).not.toContain('anthropic/openai/new[1m]');
    expect(result.models.find(model => model.id === 'openai/new'))
      .toMatchObject({ contextWindow: 64000, defaultEnabled: false });
    expect(result.models.find(model => model.id === 'anthropic/manual/id'))
      .toMatchObject({ name: 'Manual', nameExplicit: true });
    expect(appendDiscoveredCustomProviderModels(existing, discovered, 'https://proxy.example/v1/models').models)
      .toContainEqual(expect.objectContaining({ id: 'anthropic/openai/new[1m]' }));
    expect(existing[0].id).toBe('anthropic/openai/new[1m]');
  });
  it('puts new models first without overriding native-engine defaults', () => {
    const result = appendDiscoveredCustomProviderModels(
      [{ id: 'kept', name: 'Kept' }],
      [
        { id: 'kept', name: 'New name' },
        { id: 'new', name: 'New' },
        { id: 'new', name: 'Duplicate new' },
        { id: '', name: 'Invalid' },
      ],
    );
    expect(result).toEqual({
      models: [
        { id: 'new', name: 'New', discoveredMetadata: { name: 'New' }, listedUpstream: true },
        { id: 'kept', name: 'Kept', nameExplicit: true, discoveredMetadata: { name: 'New name' } },
      ],
      addedIds: ['new'],
    });
  });

  it('carries the endpoint-declared contextWindow into appended models (#386)', () => {
    const result = appendDiscoveredCustomProviderModels(
      [],
      [
        { id: 'big', name: 'Big', contextWindow: 1_000_000 },
        { id: 'plain', name: 'Plain' },
        { id: 'bogus', name: 'Bogus', contextWindow: -1 },
      ],
    );
    expect(result.models).toEqual([
      {
        id: 'big',
        name: 'Big',
        discoveredMetadata: { name: 'Big', contextWindow: 1_000_000 },
        listedUpstream: true,
      },
      { id: 'plain', name: 'Plain', discoveredMetadata: { name: 'Plain' }, listedUpstream: true },
      { id: 'bogus', name: 'Bogus', discoveredMetadata: { name: 'Bogus' }, listedUpstream: true },
    ]);
  });
});

describe('custom provider credential lifecycle', () => {
  it('maps the legacy runtime id back to its stored config and credential keys', async () => {
    const read = vi.fn(async () => 'legacy-key');
    const update = vi.fn(async () => ({ ok: true }));
    const remove = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', {
      electronAPI: {
        safeStorageRead: read,
        maker: {
          updateCustomProvider: update,
          deleteCustomProvider: remove,
        },
      },
    });
    const config = {
      id: 'custom:xai',
      name: 'Legacy custom xAI',
      runtimes: {
        codex: {
          baseUrl: 'https://private-xai.example/v1',
          models: [{ id: 'private-grok', name: 'Private Grok' }],
        },
      },
    };

    await expect(readCustomProviderKey('custom:xai', 'codex')).resolves.toBe('legacy-key');
    await updateCustomProvider(config, { codex: 'replacement-key' });
    await deleteCustomProvider('custom:xai');

    expect(read).toHaveBeenCalledWith(customProviderSecretStorageKey('xai', 'codex'));
    expect(update).toHaveBeenCalledWith({ ...config, id: 'xai' }, { codex: 'replacement-key' });
    expect(remove).toHaveBeenCalledWith('xai');
  });

  it('submits create config and keys through one main-process mutation', async () => {
    const create = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { createCustomProvider: create },
      },
    });

    const config = {
      id: 'new-provider',
      name: 'New provider',
      auth: { method: 'apiKey' as const },
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'model', name: 'Model' }],
        },
      },
    };
    const keys = { codex: 'new-key' };
    await createCustomProvider(config, keys);

    expect(create).toHaveBeenCalledWith(config, keys);
  });

  it('forwards the explicit manual create restart policy through the same mutation', async () => {
    const create = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { createCustomProvider: create },
      },
    });
    const config = {
      id: 'new-image-provider',
      name: 'New image provider',
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          supportsImageGeneration: true,
          models: [{ id: 'model', name: 'Model' }],
        },
      },
    };
    const options = {
      source: 'manual-settings' as const,
      codexImageGenerationRestartPolicy: 'interrupt' as const,
    };

    await createCustomProvider(config, {}, options);

    expect(create).toHaveBeenCalledWith(config, {}, options);
  });

  it('surfaces an atomic main-process create failure', async () => {
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          createCustomProvider: vi.fn().mockRejectedValue(new Error('credential staging failed')),
        },
      },
    });
    const config = {
      id: 'partial-create',
      name: 'Partial create',
      auth: { method: 'apiKey' as const },
      runtimes: {
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'codex-model', name: 'Codex model' }],
        },
      },
    };

    await expect(
      createCustomProvider(config, {
        'claude-code': 'first-key',
        codex: 'second-key',
      }),
    ).rejects.toThrow('credential staging failed');
  });

  it('submits replacement keys with the config through one main-process mutation', async () => {
    const update = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', {
      electronAPI: {
        maker: { updateCustomProvider: update },
      },
    });

    const config = {
      id: 'switch-to-key',
      name: 'Switch to key',
      auth: { method: 'apiKey' as const },
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'm1', name: 'M1' }],
        },
      },
    };
    await updateCustomProvider(config, { codex: 'replacement-key' });

    expect(update).toHaveBeenCalledWith(config, { codex: 'replacement-key' });
  });

  it('surfaces an atomic main-process update failure', async () => {
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          updateCustomProvider: vi.fn().mockRejectedValue(new Error('credential rollback failed')),
        },
      },
    });

    await expect(
      updateCustomProvider(
        {
          id: 'switch-to-key',
          name: 'Switch to key',
          auth: { method: 'apiKey' },
          runtimes: {
            codex: {
              baseUrl: 'https://api.example/v1',
              models: [{ id: 'm1', name: 'M1' }],
            },
          },
        },
        { codex: 'replacement-key' },
      ),
    ).rejects.toThrow('credential rollback failed');
  });
});


it('roundtrips raw model choices without freezing projected protocols or limits', () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!);
  const modelId = 'gemini-3.6-flash';
  const raw = { id: 'google-test', name: 'Google', runtimes: {
    pi: { ...preset.runtimes.pi!, catalogPresetId: 'google-gemini-api', models: [
      { id: modelId, name: 'Gemini' },
      { id: 'manual', name: 'Manual', api: 'openai-completions' as const, contextWindow: 32000,
        route: { baseUrl: 'https://custom.example/v1', wireProtocol: 'openai-chat' as const } },
    ] },
  } };
  const view = { ...buildUserProvider(raw, { presets: [preset] }), connected: true } as ProviderView;
  const saved = providerViewToCustomProviderConfig(view);
  saved.name = 'Renamed';
  expect(saved.runtimes.pi!.models).toEqual(raw.runtimes.pi.models);
  const nextModel = preset.runtimes.pi!.models.find(m => m.id === modelId)!;
  nextModel.api = 'openai-completions'; nextModel.piApi = 'openai-completions';
  nextModel.route = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat' };
  const next = buildUserProvider(saved, { presets: [preset] });
  expect(next.models.pi![0]).toMatchObject({ api: 'openai-completions', route: nextModel.route });
  expect(next.models.pi![1].userModelConfig).toEqual(raw.runtimes.pi.models[1]);
});
