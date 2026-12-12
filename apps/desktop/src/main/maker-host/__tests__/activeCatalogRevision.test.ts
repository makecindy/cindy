import { afterEach, describe, expect, it, vi } from 'vitest';

import { BUNDLED_CATALOG, providerMediaField } from '@cindy/model-providers';

import {
  commitModelPlaneFromCatalog,
  clearDiscoveredProviderModels,
  getActiveCatalog,
  getActiveCatalogRevision,
  getActiveCustomProviderConfigs,
  setActiveCatalog,
  setManagedProviders,
  setActiveCatalogChangedListener,
  setAnthropicDiscoveredModels,
  setCustomProviderConfigs,
  setCustomProviders,
  setDiscoveredCodexModels,
  setDiscoveredProviderMediaModels,
  setDiscoveredProviderModels,
  setXaiDiscoveredModels,
} from '../active-catalog.js';

describe('active catalog revision', () => {
  afterEach(() => {
    setActiveCatalogChangedListener(null);
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([]);
    setDiscoveredCodexModels([]);
    clearDiscoveredProviderModels();
    setDiscoveredProviderMediaModels('byok-collision', null);
    setXaiDiscoveredModels(null);
    setCustomProviderConfigs([]);
    setManagedProviders([]);
  });

  it('invalidates the merged catalog before notifying one monotonic revision', () => {
    const start = getActiveCatalogRevision();
    const listener = vi.fn((revision: number) => ({
      revision,
      ids: getActiveCatalog()
        .providers.find((provider) => provider.id === 'openai')
        ?.models.codex?.map((model) => model.id),
    }));
    setActiveCatalogChangedListener(listener);

    setDiscoveredCodexModels([
      {
        id: 'gpt-next-live',
        name: 'GPT Next Live',
        contextWindow: 300_000,
        efforts: ['high'],
        defaultEffort: 'high',
      },
    ]);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.results[0]?.value).toMatchObject({ revision: start + 1 });
    expect(listener.mock.results[0]?.value.ids).toContain('gpt-next-live');
  });

  it('tells saved provider configurations that are not loaded apart from there being none', () => {
    setCustomProviders([]);
    expect(getActiveCustomProviderConfigs()).toBeNull();
    setCustomProviderConfigs([]);
    expect(getActiveCustomProviderConfigs()).toEqual([]);
    const config = {
      id: 'relay',
      name: 'Relay',
      runtimes: { codex: { baseUrl: 'https://relay.example/v1', models: [{ id: 'm-1', name: 'M 1' }] } },
    };
    setCustomProviderConfigs([config]);
    expect(getActiveCustomProviderConfigs()).toEqual([config]);
    setCustomProviders([]);
    expect(getActiveCustomProviderConfigs()).toBeNull();
  });

  it('keeps legacy custom xai isolated across catalog refresh and owner config reload', () => {
    setCustomProviderConfigs([
      {
        id: 'xai',
        name: 'Private xAI-compatible endpoint',
        runtimes: {
          codex: {
            baseUrl: 'https://private-xai.example/v1',
            models: [{ id: 'private-grok', name: 'Private Grok' }],
          },
        },
      },
    ]);
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));

    const active = getActiveCatalog();
    expect(active.providers.find((provider) => provider.id === 'xai')?.source).toBe('builtin');
    expect(active.providers.find((provider) => provider.id === 'custom:xai')).toMatchObject({
      source: 'user',
      routing: { codex: { upstream: 'https://private-xai.example/v1' } },
    });

    setCustomProviderConfigs([]);
    expect(getActiveCatalog().providers.some((provider) => provider.id === 'custom:xai')).toBe(
      false,
    );
    expect(getActiveCatalog().providers.some((provider) => provider.id === 'xai')).toBe(true);
  });

  it('refreshes custom media defaults without losing discovered or explicit fields', () => {
    const current = structuredClone(BUNDLED_CATALOG);
    const base = current.modelRegistry!.baseModels!.find((m) => m.id === 'openai/gpt-4o-mini-tts')!;
    setActiveCatalog(current);
    setCustomProviderConfigs([
      {
        id: 'private-audio',
        name: 'Private',
        runtimes: {
          codex: {
            baseUrl: 'https://private.example/v1',
            models: [
              {
                id: 'gpt-4o-mini-tts',
                name: 'Live',
                nameExplicit: false,
                mode: 'audio_speech',
                modalities: { input: [], output: [] },
                discoveredMetadata: { name: 'Live', officialDocs: 'https://private.example/docs' },
              },
            ],
          },
        },
      },
    ]);
    const read = () => getActiveCatalog().providers.find((p) => p.id === 'private-audio')!;
    expect(read().audioModels![0]).toMatchObject({
      name: 'Live',
      mode: 'audio_speech',
      officialDocs: 'https://private.example/docs',
      modalities: { input: [], output: [] },
    });
    base.defaults.description = 'Updated public description';
    current.modelRegistry!.updatedAt = '2099-09-09T00:00:00.000Z';
    setActiveCatalog(current);
    expect(read().audioModels![0]).toMatchObject({
      name: 'Live',
      description: 'Updated public description',
      officialDocs: 'https://private.example/docs',
      modalities: { input: [], output: [] },
    });
    expect(read().routing.codex?.upstream).toBe('https://private.example/v1');
  });

  it.each([1, 2, 3, 5] as const)('publishes Gemini defaults before notifying and retains native declarations across sparse V%s refresh', schemaVersion => {
    const catalog = structuredClone(BUNDLED_CATALOG);
    catalog.modelRegistry = { schemaVersion, updatedAt: '2099-09-13T00:00:00Z', models: [] };
    setActiveCatalog(catalog);
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!;
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const id = 'google/gemini-3.8-flash';
    const read = () => getActiveCatalog().providers.find(p => p.id === 'openrouter-test')!;
    const listener = vi.fn(() => read());
    setActiveCatalogChangedListener(listener);
    setCustomProviderConfigs([{ id: 'openrouter-test', name: 'OpenRouter', runtimes: Object.fromEntries(
      agents.map(agent => [agent, { ...preset.runtimes[agent]!, catalogPresetId: preset.id, models: [{ id, name: 'Gemini' }] }]),
    ) }]);
    const check = (provider: ReturnType<typeof read>) => {
      for (const agent of agents) expect(provider.models[agent]![0]).toMatchObject({
        id, nativeApi: 'google-generative-ai', defaultEnabled: true,
        contextWindow: 1_048_576, maxOutput: 65_536, supportsImageInput: true,
      });
    };
    expect(listener).toHaveBeenCalledOnce();
    check(listener.mock.results[0].value);
    setActiveCatalog(structuredClone(catalog));
    check(read());
  });

  it.each([
    ['chat', 'image_generation'],
    ['image_generation', 'chat'],
    ['image_generation', 'video_generation'],
    ['video_generation', 'image_generation'],
  ])('keeps duplicate IDs scoped to their producing runtime: %s / %s', (claudeMode, codexMode) => {
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));
    setCustomProviderConfigs([{
      id: 'duplicate-media', name: 'Duplicate', runtimes: {
        'claude-code': { baseUrl: 'https://claude.example/v1', models: [{ id: 'shared', name: 'Claude Row', mode: claudeMode }] },
        codex: { baseUrl: 'https://codex.example/v1', models: [{ id: 'shared', name: 'Codex Row', mode: codexMode }] },
      },
    }]);
    const check = () => {
      const provider = getActiveCatalog().providers.find((p) => p.id === 'duplicate-media')!;
      for (const [agent, mode, name] of [['claude-code', claudeMode, 'Claude Row'], ['codex', codexMode, 'Codex Row']] as const) {
        const field = providerMediaField(mode);
        expect(provider.models[agent]?.[0].mode).toBe(mode);
        if (field) expect(provider[field]).toContainEqual(expect.objectContaining({ id: 'shared', mode, name, sourceAgent: agent }));
      }
    };
    check();
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));
    check();
  });

  it('routes Anthropic discovery through the same revision listener', () => {
    const start = getActiveCatalogRevision();
    const listener = vi.fn((revision: number) => ({
      revision,
      ids: getActiveCatalog()
        .providers.find((provider) => provider.id === 'anthropic')
        ?.models['claude-code']?.map((model) => model.id),
    }));
    setActiveCatalogChangedListener(listener);

    setAnthropicDiscoveredModels([
      {
        id: 'claude-opus-next',
        name: 'Claude Opus Next',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
      },
    ]);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.results[0]?.value).toMatchObject({ revision: start + 1 });
    expect(listener.mock.results[0]?.value.ids).toContain('claude-opus-next');
  });

  it('refreshes xAI catalog metadata and routing without replacing other providers', () => {
    const current = structuredClone(BUNDLED_CATALOG);
    delete (current as { modelRegistry?: unknown }).modelRegistry;
    const incoming = structuredClone(current);
    const currentXai = current.providers.find((provider) => provider.id === 'xai');
    const incomingXai = incoming.providers.find((provider) => provider.id === 'xai');
    const currentOpenAi = current.providers.find((provider) => provider.id === 'openai');
    const incomingOpenAi = incoming.providers.find((provider) => provider.id === 'openai');
    if (!currentXai || !incomingXai || !currentOpenAi || !incomingOpenAi) {
      throw new Error('expected bundled xai/openai providers');
    }
    currentXai.routing.codex = {
      ...currentXai.routing.codex!,
      upstream: 'https://current-routing.example.com/v1',
    };
    incomingXai.routing.codex = {
      ...incomingXai.routing.codex!,
      upstream: 'https://incoming-routing.example.com/v1',
    };
    incomingXai.models.codex = [
      {
        id: 'xai/new-model',
        name: 'New xAI Model',
        contextWindow: 256_000,
        efforts: ['high'],
        defaultEffort: 'high',
      },
    ];
    incomingOpenAi.models.codex = [
      {
        id: 'should-not-replace-openai',
        name: 'Should Not Replace OpenAI',
        contextWindow: 1,
        efforts: [],
        defaultEffort: null,
      },
    ];

    setActiveCatalog(current);
    commitModelPlaneFromCatalog(incoming);

    const active = getActiveCatalog();
    expect(active.providers.find((provider) => provider.id === 'xai')?.models.codex).toEqual(
      incomingXai.models.codex,
    );
    expect(active.providers.find((provider) => provider.id === 'xai')?.routing.codex).toEqual(
      incomingXai.routing.codex,
    );
    expect(active.providers.find((provider) => provider.id === 'openai')?.models.codex).toEqual(
      currentOpenAi.models.codex,
    );
  });
  it('retains a pending enterprise Provider without inventing a runnable route', () => {
    setManagedProviders([{ id: 'byok-pending', name: 'Enterprise',
      source: 'organization', auth: { method: 'managed' }, access: { kind: 'managed' }, agents: [], models: {}, routing: {},
    }]);
    expect(getActiveCatalog().providers.find((provider) => provider.id === 'byok-pending')).toMatchObject({
      agents: [], models: {}, routing: {}, source: 'organization',
    });
    setManagedProviders([]);
    expect(getActiveCatalog().providers.some((provider) => provider.id === 'byok-pending')).toBe(false);
  });

  it('temporarily gives a managed Provider precedence over a legacy personal id collision', () => {
    setCustomProviderConfigs([{
      id: 'byok-collision', name: 'Legacy personal', runtimes: {
        pi: { baseUrl: 'https://personal.example/v1', models: [{ id: 'chat', name: 'Chat' }] },
      },
    }]);
    setDiscoveredProviderModels('byok-collision', 'pi', [{
      id: 'personal-discovered', name: 'Personal discovered', contextWindow: 8_000,
      efforts: [], defaultEffort: null,
    }]);
    setDiscoveredProviderMediaModels('byok-collision', {
      imageModels: [{ id: 'personal-image', name: 'Personal image' }],
    });
    setManagedProviders([{
      id: 'byok-collision', name: 'Enterprise', source: 'organization',
      auth: { method: 'managed' }, access: { kind: 'managed' }, agents: ['pi'],
      models: { pi: [{ id: 'enterprise-chat', name: 'Enterprise chat', contextWindow: 8_000,
        efforts: [], defaultEffort: null }] }, routing: {},
      imageModels: [{ id: 'enterprise-image', name: 'Enterprise image' }],
    }]);
    const enterprise = getActiveCatalog().providers.filter(
      (provider) => provider.id === 'byok-collision',
    );
    expect(enterprise).toHaveLength(1);
    expect(enterprise[0]).toMatchObject({
      name: 'Enterprise', source: 'organization',
      models: { pi: [{ id: 'enterprise-chat' }] },
      imageModels: [{ id: 'enterprise-image' }],
    });

    setManagedProviders([]);
    expect(getActiveCatalog().providers.find((provider) => provider.id === 'byok-collision')).toMatchObject({
      name: 'Legacy personal', source: 'user',
      models: { pi: expect.arrayContaining([expect.objectContaining({ id: 'personal-discovered' })]) },
    });
  });

});
