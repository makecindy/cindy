import { afterEach, describe, expect, it } from 'vitest';
import { applyCustomModelEdit } from '../../../shared/customModelEdit.js';
import { mapCodexModelsToCatalog } from '../codexModelMapping.js';
import { fastModelId } from '../model-fast-mode.js';

import {
  BUNDLED_CATALOG,
  buildUserProvider,
  loadCatalogWithSource,
  mergeWithBundled,
  parseCatalog,
  providerPresetOAuth,
  providerPresetOAuthRuntimes,
  type AgentKind,
  type Catalog,
  type CatalogModel,
} from '@cindy/model-providers';

import {
  getActiveCatalog,
  getCindyModelContextWindow,
  getCindyModelEffortBaseline,
  setActiveCatalog,
  setCustomProviderConfigs,
  setCustomProviders,
  setAnthropicDiscoveredModels,
  setDiscoveredCodexModels,
  setXaiDiscoveredModels,
  setDiscoveredProviderMediaModels,
  setDiscoveredProviderModels,
  clearDiscoveredProviderModels,
} from '../active-catalog.js';

function openaiIds(agent: 'claude-code' | 'codex' | 'pi'): string[] {
  const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
  return (openai?.models[agent] ?? []).map((m) => m.id);
}

const fake = (id: string, sortOrder = 16.999): CatalogModel => ({
  id,
  name: `Discovered ${id}`,
  group: 'gpt',
  sortOrder,
  contextWindow: 400000,
  efforts: ['low', 'high', 'xhigh'],
  defaultEffort: 'high',
  status: 'active',
  defaultEnabled: true,
});

function bundledWithoutRegistry(): Catalog {
  const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
  delete catalog.modelRegistry;
  return catalog;
}

function legacyCatalog(): Catalog {
  const legacy = bundledWithoutRegistry();
  const openai = legacy.providers.find((p) => p.id === 'openai');
  if (!openai) throw new Error('fixture missing openai');
  openai.models.codex = [
    {
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      group: 'gpt',
      sortOrder: 20,
      contextWindow: 272000,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      status: 'active',
    },
  ];
  openai.models['claude-code'] = [
    {
      id: 'chatgpt/gpt-5.5',
      name: 'GPT-5.5 (ChatGPT 订阅)',
      group: 'gpt',
      sortOrder: 25,
      contextWindow: 123456,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      status: 'active',
    },
  ];
  return legacy;
}

describe('active-catalog discovered augment', () => {
  it('uses MiniMax plan specs offline and honors only declarations from the published preset', async () => {
    const id = 'MiniMax-M2.7';
    const highspeed = 'MiniMax-M2.7-highspeed';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const runtimes = providerPresetOAuthRuntimes(preset);
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const config = {
      id: 'minimax-plan-specs', name: 'MiniMax',
      auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
      runtimes,
    };
    const projected = () => getActiveCatalog().providers
      .find(provider => provider.id === config.id)!.models;
    const planModel = (agent: AgentKind, modelId = id) => projected()[agent]!.find(model => model.id === modelId);
    const assertOffline = () => {
      for (const agent of agents) {
        for (const modelId of [id, highspeed]) {
          expect(planModel(agent, modelId)).toMatchObject({
            contextWindow: 1_000_000, maxOutput: 524_288, supportsImageInput: true,
          });
        }
      }
    };
    const published = {
      ...BUNDLED_CATALOG,
      presets: [{ ...preset, runtimes: { codex: {
        ...preset.runtimes.codex!,
        models: [{ id, name: id, discoveredMetadata: { maxOutputTokens: 131_072, supportsImageInput: false } }],
      } } }],
    };
    try {
      setActiveCatalog(BUNDLED_CATALOG);
      setCustomProviderConfigs([config]);
      assertOffline();
      setActiveCatalog(mergeWithBundled(published), { authorityCatalog: published });
      expect(planModel('codex')).toMatchObject({
        contextWindow: 1_000_000, maxOutput: 131_072, supportsImageInput: false,
      });
      expect(planModel('pi')).toMatchObject({ contextWindow: 1_000_000, supportsImageInput: true });
      expect(planModel('claude-code')).toMatchObject({ maxOutput: 524_288, supportsImageInput: true });
      const fallback = { ...published, presets: [{ ...preset, runtimes: { 'claude-code': {
        ...runtimes['claude-code']!,
        models: [{ id, name: id, maxOutputTokens: 131_072, supportsImageInput: false }],
      } } }] };
      for (const [requestPath, expected] of [
        ['/v1/messages', { maxOutput: 131_072, supportsImageInput: false }],
        ['/v1/custom-messages', { maxOutput: 524_288, supportsImageInput: true }],
      ] as const) {
        const explicit = parseCatalog({
          ...fallback, presets: [{ ...preset, runtimes: { 'claude-code': {
            ...fallback.presets[0].runtimes['claude-code'], requestPath,
          } } }],
        });
        setActiveCatalog(mergeWithBundled(explicit), { authorityCatalog: explicit });
        expect(planModel('claude-code')).toMatchObject(expected);
      }
      for (const cache of [false, true]) {
        const result = await loadCatalogWithSource({
          baseUrl: 'https://primary.example.com', fallbackBaseUrl: 'https://cdn.example.com',
        }, {
          fetchText: async url => {
            if (cache || !url.startsWith('https://cdn.example.com/')) throw new Error('offline');
            return JSON.stringify(fallback);
          },
          readCache: async url => cache && url.startsWith('https://cdn.example.com/')
            ? JSON.stringify(fallback) : null,
        });
        expect(result.source).toBe(cache ? 'cache' : 'remote');
        expect(result.authorityCatalog).toBeNull();
        setActiveCatalog(result.catalog, result);
        expect(planModel('claude-code')).toMatchObject({ maxOutput: 131_072, supportsImageInput: false });
      }
      for (const agent of ['codex', 'pi'] as const) {
        const messagesOnly = { ...published, presets: [{ ...preset, runtimes: { [agent]: {
          ...runtimes[agent]!,
          models: [{ id, name: id, maxOutputTokens: 131_072, supportsImageInput: false }],
        } } }] };
        setActiveCatalog(mergeWithBundled(messagesOnly), { authorityCatalog: messagesOnly });
        expect(planModel('claude-code')).toMatchObject({
          contextWindow: 1_000_000, maxOutput: 131_072, supportsImageInput: false,
        });
      }
      const ceilingOnly = parseCatalog({
        ...published,
        presets: [{ ...preset, runtimes: { 'claude-code': {
          ...runtimes['claude-code']!,
          models: [{ id, name: id, discoveredMetadata: { contextWindowMax: 262_144 } }],
        } } }],
      });
      setActiveCatalog(mergeWithBundled(ceilingOnly), { authorityCatalog: ceilingOnly });
      expect(planModel('claude-code')).toMatchObject({
        contextWindow: 262_144, contextWindowMax: 262_144,
      });
      const runtime = runtimes['claude-code']!;
      const registry = BUNDLED_CATALOG.modelRegistry!;
      const explicitPathCatalog = parseCatalog({
        ...BUNDLED_CATALOG,
        presets: [],
        modelRegistry: {
          ...registry,
          updatedAt: new Date(Date.parse(registry.updatedAt) + 1).toISOString(),
          interfaceProfiles: registry.interfaceProfiles!.map(profile => profile.id === 'minimax-cn-anthropic-messages'
            ? { ...profile, defaults: { ...profile.defaults, maxOutputTokens: 131_072, supportsImageInput: false } }
            : profile),
        },
      });
      setActiveCatalog(mergeWithBundled(explicitPathCatalog), { authorityCatalog: explicitPathCatalog });
      setCustomProviderConfigs([{ ...config, runtimes: {
        ...runtimes,
        'claude-code': { ...runtime, requestPath: '/v1/messages' },
      } }]);
      expect(planModel('claude-code')).toMatchObject({
        maxOutput: 131_072, supportsImageInput: false,
      });
      expect(getActiveCatalog().providers.find(provider => provider.id === config.id)?.routing['claude-code'])
        .toMatchObject({ requestPath: '/v1/messages' });
      setCustomProviderConfigs([{ ...config, runtimes: {
        ...runtimes,
        'claude-code': { ...runtime, requestPath: '/v1/custom-messages' },
      } }]);
      expect(planModel('claude-code')?.maxOutput).not.toBe(131_072);
      expect(getActiveCatalog().providers.find(provider => provider.id === config.id)?.routing['claude-code'])
        .toMatchObject({ requestPath: '/v1/custom-messages' });
      const explicitModelRoute = {
        baseUrl: 'https://api.minimaxi.com/anthropic',
        wireProtocol: 'anthropic-messages',
        requestPath: '/v1/messages',
      } as const;
      setCustomProviderConfigs([{ ...config, runtimes: {
        ...runtimes,
        'claude-code': { ...runtime, requestPath: undefined, models: runtime.models.map(model =>
          model.id === 'MiniMax-M2.7' ? { ...model, route: explicitModelRoute } : model) },
      } }]);
      expect(planModel('claude-code')).toMatchObject({
        maxOutput: 131_072, supportsImageInput: false, userModelConfig: { route: explicitModelRoute },
      });
      setCustomProviderConfigs([config]);
      setActiveCatalog(BUNDLED_CATALOG);
      assertOffline();
      expect(planModel('codex')?.userModelConfig?.contextWindow).toBeUndefined();
      expect(planModel('codex')?.userModelConfig?.supportsImageInput).toBeUndefined();

      const legacyRuntimes = Object.fromEntries(agents.map(agent => [agent, {
        ...runtimes[agent]!,
        models: runtimes[agent]!.models.map(model =>
          model.id === id || model.id === highspeed
            ? { ...model, contextWindow: 204_800, supportsImageInput: false }
            : model,
        ),
      }]));
      const legacyConfig = { ...config, runtimes: legacyRuntimes };
      setCustomProviderConfigs([legacyConfig]);
      assertOffline();
      expect(planModel('codex')?.userModelConfig).toMatchObject({ contextWindow: 204_800, supportsImageInput: false });

      setCustomProviderConfigs([{ ...legacyConfig, runtimes: {
        ...legacyRuntimes,
        'claude-code': { ...legacyRuntimes['claude-code']!, models: legacyRuntimes['claude-code']!.models.map(model =>
          model.id === id ? { ...model, contextWindow: 163_840 }
            : model.id === highspeed ? { ...model, discoveredMetadata: { supportsImageInput: false } } : model,
        ) },
      } }]);
      expect(planModel('claude-code')).toMatchObject({ contextWindow: 163_840, supportsImageInput: false });
      expect(planModel('claude-code', highspeed)).toMatchObject({ contextWindow: 1_000_000, supportsImageInput: false });

      const editedLegacy = structuredClone(legacyConfig);
      expect(applyCustomModelEdit(editedLegacy, 'claude-code', id, {
        kind: 'interface', api: 'auto', profile: false,
      })).toBe(true);
      setCustomProviderConfigs([editedLegacy]);
      expect(planModel('claude-code')).toMatchObject({
        contextWindow: 1_000_000, supportsImageInput: true, userModelConfig: { interfaceId: 'auto' },
      });
      expect(planModel('claude-code')?.userModelConfig?.contextWindow).toBeUndefined();
      expect(planModel('claude-code')?.userModelConfig?.supportsImageInput).toBeUndefined();

      for (const manualWindow of [204_800, 163_840] as const) {
        const handConfigured = { ...config, runtimes: { 'claude-code': {
          ...runtime,
          models: [{ id, name: id, contextWindow: manualWindow, supportsImageInput: false }],
        } } };
        setCustomProviderConfigs([handConfigured]);
        expect(planModel('claude-code')).toMatchObject({ contextWindow: manualWindow, supportsImageInput: false });

        for (const edit of [
          { kind: 'interface' as const, api: 'auto', profile: false },
          { kind: 'interface' as const, api: 'minimax-cn-anthropic-messages', profile: true },
          { kind: 'interface' as const, api: 'minimax-cn-openai-responses', profile: true },
        ]) {
          const withInterface = structuredClone(handConfigured);
          expect(applyCustomModelEdit(withInterface, 'claude-code', id, edit)).toBe(true);
          setCustomProviderConfigs([withInterface]);
          expect(planModel('claude-code')).toMatchObject({ contextWindow: manualWindow, supportsImageInput: false });
        }
      }

      setActiveCatalog({
        ...BUNDLED_CATALOG,
        modelRegistry: {
          ...BUNDLED_CATALOG.modelRegistry!,
          interfaceProfiles: (BUNDLED_CATALOG.modelRegistry?.interfaceProfiles ?? [])
            .filter(profile => profile.providerId !== 'minimax-cn'),
        },
      });
      const piManual = { ...config, runtimes: { pi: {
        ...runtimes.pi!,
        models: [{ id, name: id, interfaceId: 'auto', contextWindow: 204_800, supportsImageInput: false }],
      } } };
      expect(applyCustomModelEdit(piManual, 'pi', id, {
        kind: 'interface', api: 'openai-completions', profile: false,
      })).toBe(true);
      expect(applyCustomModelEdit(piManual, 'pi', id, {
        kind: 'interface', api: 'anthropic-messages', profile: false,
      })).toBe(true);
      setCustomProviderConfigs([piManual]);
      expect(planModel('pi')).toMatchObject({
        contextWindow: 204_800,
        contextWindowExplicit: true,
        supportsImageInput: false,
        maxOutput: 524_288,
        efforts: ['minimal', 'low', 'medium', 'high'],
        defaultEffort: 'high',
      });
      expect(applyCustomModelEdit(piManual, 'pi', id, {
        kind: 'interface', api: 'auto', profile: true,
      })).toBe(true);
      setCustomProviderConfigs([piManual]);
      expect(planModel('pi')).toMatchObject({
        contextWindow: 204_800,
        contextWindowExplicit: true,
        supportsImageInput: false,
      });

      const piLegacyEdited = structuredClone(legacyConfig);
      expect(applyCustomModelEdit(piLegacyEdited, 'pi', id, {
        kind: 'interface', api: 'anthropic-messages', profile: false,
      })).toBe(true);
      setCustomProviderConfigs([piLegacyEdited]);
      expect(planModel('pi')).toMatchObject({
        contextWindow: 1_000_000,
        supportsImageInput: true,
      });
    } finally {
      setCustomProviders([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('keeps MiniMax plan specs when the published catalog carries the bundled metered preset', () => {
    const id = 'MiniMax-M2.7';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const config = {
      id: 'minimax-plan-published', name: 'MiniMax',
      auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
      runtimes: providerPresetOAuthRuntimes(preset),
    };
    try {
      setActiveCatalog(mergeWithBundled(BUNDLED_CATALOG), { authorityCatalog: BUNDLED_CATALOG });
      setCustomProviderConfigs([config]);
      for (const agent of ['claude-code', 'codex', 'pi'] as const) {
        expect(getActiveCatalog().providers.find(provider => provider.id === config.id)!
          .models[agent]!.find(model => model.id === id)).toMatchObject({
          contextWindow: 1_000_000, maxOutput: 524_288, supportsImageInput: true,
        });
      }
    } finally {
      setCustomProviderConfigs([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each([undefined, 262_144])('keeps MiniMax plan specs for a lean OAuth seed with Codex ceiling %s', ceiling => {
    const id = 'MiniMax-M2.7';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const leanPreset = {
      ...preset,
      runtimes: Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [
        agent,
        runtime && { ...runtime, models: runtime.models.map(model => ({
          id: model.id, name: model.name,
          ...(agent === 'codex' && ceiling ? { contextWindowMax: ceiling } : {}),
        })) },
      ])),
    };
    const published = { ...BUNDLED_CATALOG, presets: [leanPreset] };
    try {
      setActiveCatalog(mergeWithBundled(published), { authorityCatalog: published });
      const activePreset = getActiveCatalog().presets!.find(item => item.id === 'minimax-cn')!;
      const config = {
        id: 'minimax-plan-lean', name: 'MiniMax',
        auth: { method: 'oauth' as const, oauth: providerPresetOAuth(activePreset.id)! },
        runtimes: providerPresetOAuthRuntimes(activePreset),
      };
      setCustomProviderConfigs([config]);
      for (const agent of ['claude-code', 'codex', 'pi'] as const) {
        expect(getActiveCatalog().providers.find(provider => provider.id === config.id)!
          .models[agent]!.find(model => model.id === id)).toMatchObject({
          ...(agent === 'codex' && ceiling
            ? { contextWindow: ceiling, contextWindowMax: ceiling }
            : { contextWindow: 1_000_000 }),
          maxOutput: 524_288, supportsImageInput: true,
        });
      }
    } finally {
      setCustomProviderConfigs([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('honors explicit MiniMax overrides in the published preset', () => {
    const id = 'MiniMax-M2.7';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const config = {
      id: 'minimax-plan-overrides', name: 'MiniMax',
      auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
      runtimes: providerPresetOAuthRuntimes(preset),
    };
    const projected = (model: Record<string, unknown>) => {
      const catalog = parseCatalog({
        ...BUNDLED_CATALOG,
        presets: [{
          ...preset,
          runtimes: {
            'claude-code': {
              ...preset.runtimes['claude-code']!,
              models: [{ id, name: id, ...model }],
            },
          },
        }],
      });
      try {
        setActiveCatalog(mergeWithBundled(catalog), { authorityCatalog: catalog });
        setCustomProviderConfigs([config]);
        return getActiveCatalog().providers.find(provider => provider.id === config.id)!
          .models['claude-code']!.find(entry => entry.id === id)!;
      } finally {
        setCustomProviderConfigs([]);
        setActiveCatalog(BUNDLED_CATALOG);
      }
    };
    expect(projected({
      contextWindow: 204_800, contextWindowMax: 262_144, supportsImageInput: false,
    })).toMatchObject({
      contextWindow: 204_800, contextWindowMax: 262_144, supportsImageInput: false,
    });
    expect(projected({
      contextWindow: 204_800, supportsImageInput: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
    })).toMatchObject({
      contextWindow: 204_800, supportsImageInput: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
    });
    expect(projected({
      contextWindow: 204_800, supportsImageInput: false, maxOutputTokens: 131_072,
    })).toMatchObject({
      contextWindow: 204_800, maxOutput: 131_072, supportsImageInput: false,
    });
    expect(projected({
      contextWindow: 204_800, supportsImageInput: false,
      discoveredMetadata: { contextWindowMax: 262_144 },
    })).toMatchObject({
      contextWindow: 204_800, contextWindowMax: 262_144, supportsImageInput: false,
    });
  });

  it('keeps published MiniMax image capabilities and OAuth plan windows when preset omits top-level contextWindow', () => {
    const id = 'MiniMax-M2.7';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const baseUrl = preset.runtimes['claude-code']!.baseUrl;
    const route = { baseUrl, wireProtocol: 'anthropic-messages' as const };
    const apiKeyConfig = {
      id: 'minimax-apikey', name: 'MiniMax API',
      auth: { method: 'apiKey' as const },
      runtimes: {
        'claude-code': {
          catalogPresetId: 'minimax-cn',
          baseUrl,
          wireProtocol: 'anthropic-messages' as const,
          models: [{ id, name: id }],
        },
        codex: {
          catalogPresetId: 'minimax-cn',
          baseUrl: preset.runtimes.codex!.baseUrl,
          wireProtocol: preset.runtimes.codex!.wireProtocol,
          models: [{ id, name: id }],
        },
        pi: {
          catalogPresetId: 'minimax-cn',
          baseUrl: preset.runtimes.pi!.baseUrl,
          wireProtocol: preset.runtimes.pi!.wireProtocol,
          models: [{ id, name: id }],
        },
      },
    };
    const projectApiKey = (model: Record<string, unknown>) => {
      const catalog = parseCatalog({
        ...BUNDLED_CATALOG,
        presets: [{
          ...preset,
          runtimes: {
            'claude-code': {
              ...preset.runtimes['claude-code']!,
              models: [{ id, name: id, route, ...model }],
            },
            codex: {
              ...preset.runtimes.codex!,
              models: [{ id, name: id, ...model }],
            },
            pi: {
              ...preset.runtimes.pi!,
              models: [{ id, name: id, route, ...model }],
            },
          },
        }],
      });
      try {
        setActiveCatalog(mergeWithBundled(catalog), { authorityCatalog: catalog });
        setCustomProviderConfigs([apiKeyConfig]);
        const provider = getActiveCatalog().providers.find(item => item.id === apiKeyConfig.id)!;
        return {
          'claude-code': provider.models['claude-code']!.find(entry => entry.id === id)!,
          codex: provider.models.codex!.find(entry => entry.id === id)!,
          pi: provider.models.pi!.find(entry => entry.id === id)!,
        };
      } finally {
        setCustomProviderConfigs([]);
        setActiveCatalog(BUNDLED_CATALOG);
      }
    };
    const projectOAuth = (model: Record<string, unknown>) => {
      const catalog = parseCatalog({
        ...BUNDLED_CATALOG,
        presets: [{
          ...preset,
          runtimes: Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [
            agent,
            runtime && { ...runtime, models: [{ id, name: id, ...model }] },
          ])),
        }],
      });
      try {
        setActiveCatalog(mergeWithBundled(catalog), { authorityCatalog: catalog });
        const activePreset = getActiveCatalog().presets!.find(item => item.id === 'minimax-cn')!;
        const oauthConfig = {
          id: 'minimax-oauth-new', name: 'MiniMax OAuth',
          auth: { method: 'oauth' as const, oauth: providerPresetOAuth(activePreset.id)! },
          runtimes: providerPresetOAuthRuntimes(activePreset),
        };
        setCustomProviderConfigs([oauthConfig]);
        const provider = getActiveCatalog().providers.find(item => item.id === oauthConfig.id)!;
        return (['claude-code', 'codex', 'pi'] as const).map(agent => ({
          agent,
          entry: provider.models[agent]!.find(entry => entry.id === id)!,
        }));
      } finally {
        setCustomProviderConfigs([]);
        setActiveCatalog(BUNDLED_CATALOG);
      }
    };
    for (const model of [
      { discoveredMetadata: { supportsImageInput: true } },
      { modalities: { input: ['text', 'image'], output: ['text'] } },
      { discoveredMetadata: { modalities: { input: ['text', 'image'], output: ['text'] } } },
    ]) {
      const apiKey = projectApiKey(model);
      expect(apiKey['claude-code']).toMatchObject({
        contextWindow: 204_800,
        supportsImageInput: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
      });
      expect(apiKey.codex).toMatchObject({ contextWindow: 204_800 });
      expect(apiKey.pi).toMatchObject({ contextWindow: 204_800, supportsImageInput: true });
      for (const { entry } of projectOAuth(model)) {
        expect(entry).toMatchObject({
          contextWindow: 1_000_000,
          maxOutput: 524_288,
          supportsImageInput: true,
        });
      }
    }
    for (const model of [
      { discoveredMetadata: { supportsImageInput: false } },
      { modalities: { input: ['text'], output: ['text'] } },
      { discoveredMetadata: { modalities: { input: ['text'], output: ['text'] } } },
    ]) {
      const apiKey = projectApiKey(model);
      expect(apiKey['claude-code']).toMatchObject({
        contextWindow: 204_800,
        supportsImageInput: false,
      });
      expect(apiKey.codex).toMatchObject({ contextWindow: 204_800 });
      expect(apiKey.pi).toMatchObject({ contextWindow: 204_800, supportsImageInput: false });
      for (const { entry } of projectOAuth(model)) {
        expect(entry).toMatchObject({
          contextWindow: 1_000_000,
          maxOutput: 524_288,
          supportsImageInput: false,
        });
      }
    }
    const apiKeyTopTrue = projectApiKey({ supportsImageInput: true });
    expect(apiKeyTopTrue['claude-code']).toMatchObject({
      contextWindow: 204_800,
      supportsImageInput: true,
    });
    for (const { entry } of projectOAuth({ supportsImageInput: true })) {
      expect(entry).toMatchObject({
        contextWindow: 1_000_000,
        maxOutput: 524_288,
        supportsImageInput: true,
      });
    }
    const apiKeyTopFalse = projectApiKey({ supportsImageInput: false });
    expect(apiKeyTopFalse['claude-code']).toMatchObject({
      contextWindow: 204_800,
      supportsImageInput: false,
    });
    for (const { entry } of projectOAuth({ supportsImageInput: false })) {
      expect(entry).toMatchObject({
        contextWindow: 1_000_000,
        maxOutput: 524_288,
        supportsImageInput: false,
      });
    }
  });

  it('keeps a saved MiniMax context window when supportsImageInput is not declared', () => {
    const id = 'MiniMax-M2.7';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
    const runtime = providerPresetOAuthRuntimes(preset)['claude-code']!;
    const config = {
      id: 'minimax-plan-saved', name: 'MiniMax',
      auth: { method: 'oauth' as const, oauth: providerPresetOAuth(preset.id)! },
      runtimes: {
        'claude-code': {
          ...runtime, catalogPresetId: 'minimax-cn',
          models: [{ id, name: id, api: 'anthropic-messages' as const, contextWindow: 204_800 }],
        },
      },
    };
    expect(buildUserProvider(config, {
      presets: BUNDLED_CATALOG.presets,
      modelRegistry: BUNDLED_CATALOG.modelRegistry,
    }).models['claude-code']?.find(entry => entry.id === id)).toMatchObject({
      contextWindow: 204_800, supportsImageInput: true,
    });
    const edited = structuredClone(config);
    expect(applyCustomModelEdit(edited, 'claude-code', id, {
      kind: 'interface', api: 'auto', profile: false,
    })).toBe(true);
    expect(edited.runtimes['claude-code']!.models[0]).toMatchObject({ contextWindow: 204_800 });
  });

  it('keeps a future subscription model inherited window unverified', () => {
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));
    setDiscoveredCodexModels([{ ...fake('gpt-7-sol'), discoveredMetadata: {}, contextWindowVerified: false }]);
    for (const agent of ['codex', 'claude-code'] as const) {
      const models = getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models[agent]!;
      const model = models.find(model => model.id === 'gpt-7-sol' || model.id === 'chatgpt/gpt-7-sol');
      expect(model?.contextWindow).toBeGreaterThan(0);
      expect(model?.contextWindowVerified).toBe(false);
    }
  });

  it('keeps Claude subscription models on Claude Code only, even when the source catalog declares Codex / Pi', () => {
    const catalog = bundledWithoutRegistry();
    const builtin = catalog.providers.find((provider) => provider.id === 'anthropic')!;
    const models = [fake('claude-sonnet-4-5'), fake('claude-sonnet-4-6')].map((model) => ({
      ...model,
      group: 'claude',
    }));
    builtin.agents = ['claude-code', 'codex', 'pi'];
    builtin.routing = {
      ...builtin.routing,
      codex: { upstream: 'https://api.anthropic.com', authStrategy: 'provider-oauth-header' },
      pi: { upstream: 'https://api.anthropic.com', authStrategy: 'provider-oauth-header' },
    };
    builtin.models = { codex: models, 'claude-code': models, pi: models };
    setActiveCatalog({ ...catalog, providers: [builtin] });
    setAnthropicDiscoveredModels(models);
    const actual = getActiveCatalog().providers.find((provider) => provider.id === 'anthropic')!;
    expect(actual.agents).toEqual(['claude-code']);
    expect(Object.keys(actual.routing)).toEqual(['claude-code']);
    expect(actual.models['claude-code']?.map((model) => model.id)).toEqual(
      expect.arrayContaining(['claude-sonnet-4-5', 'claude-sonnet-4-6']),
    );
    expect(actual.models.codex).toBeUndefined();
    expect(actual.models.pi).toBeUndefined();
  });

  it.each([
    ['xai', 'xai', 'grok-4.5', 'grok-4.6'],
  ] as const)(
    'preserves catalog visibility without reranking builtin and independent %s accounts',
    (id, native, oldId, newId) => {
      const catalog = bundledWithoutRegistry();
      const builtin = catalog.providers.find((provider) => provider.id === id)!;
      const models = [fake(oldId), fake(newId)].map((model) => ({ ...model, group: 'grok' }));
      builtin.models = { codex: models, 'claude-code': models, pi: models };
      const account = {
        ...builtin,
        id: `${id}-second`,
        source: 'user' as const,
        auth: { method: 'oauth' as const, native },
      };
      const api = {
        ...builtin,
        id: `${id}-api`,
        source: 'user' as const,
        auth: { method: 'apiKey' as const },
      };
      setActiveCatalog({ ...catalog, providers: [builtin, account, api] });
      const actual = getActiveCatalog();
      for (const agent of ['codex', 'claude-code', 'pi'] as const) {
        const listed = (providerId: string) =>
          actual.providers.find((provider) => provider.id === providerId)!.models[agent]!;
        expect(listed(account.id).map((model) => [model.id, model.defaultEnabled])).toEqual(
          listed(builtin.id).map((model) => [model.id, model.defaultEnabled]),
        );
        for (const providerId of [builtin.id, account.id]) {
          expect(
            listed(providerId).find((model) => model.id === oldId)?.defaultEnabled,
            `${providerId}/${agent}: ${listed(providerId)
              .map((model) => model.id)
              .join(',')}`,
          ).toBe(true);
          expect(listed(providerId).find((model) => model.id === newId)?.defaultEnabled).toBe(true);
        }
        expect(listed(api.id).find((model) => model.id === oldId)?.defaultEnabled).toBe(true);
      }
    },
  );
  it('clears only the selected Grok account until the owner boundary is cleared', () => {
    const account = buildUserProvider({
      id: 'grok-second',
      name: 'Second Grok',
      auth: { method: 'oauth', native: 'xai' },
      runtimes: {},
    });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const ids = () =>
      getActiveCatalog()
        .providers.find((p) => p.id === account.id)
        ?.models.codex?.map((m) => m.id);
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    expect(ids()).toContain('xai/grok-account-only');
    setXaiDiscoveredModels(null);
    expect(ids()).toContain('xai/grok-account-only');
    setXaiDiscoveredModels(null, account.id);
    expect(ids()).not.toContain('xai/grok-account-only');
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    clearDiscoveredProviderModels();
    expect(ids()).not.toContain('xai/grok-account-only');
  });
  it('shares OpenAI protocol and Pi metadata with an independent account without sharing identity', () => {
    const account = buildUserProvider(
      {
        id: 'openai-parity',
        name: 'Separate account',
        auth: { method: 'oauth', native: 'codex' },
        runtimes: {
          codex: {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            models: [{ id: 'gpt-5.6-luna', name: 'Luna' }],
          },
        },
      },
      { modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const catalog = getActiveCatalog();
    const selected = catalog.providers.find((p) => p.id === account.id)!;
    const original = catalog.providers.find((p) => p.id === 'openai')!;
    for (const agent of ['codex', 'claude-code', 'pi'] as const) {
      const id = agent === 'codex' ? 'gpt-5.6-luna' : 'chatgpt/gpt-5.6-luna';
      const model = selected.models[agent]?.find((m) => m.id === id);
      expect(model?.nativeApi).toBe('openai-responses');
      if (agent === 'pi') {
        const baseline = original.models.pi?.find((m) => m.id === id);
        expect(model?.contextWindow).toBe(baseline?.contextWindow);
        expect(model?.maxOutput).toBe(baseline?.maxOutput);
        expect(model?.cost).toEqual(baseline?.cost);
        expect(model?.defaultEffort).toBe(baseline?.defaultEffort);
      }
    }
    expect(selected.id).toBe('openai-parity');
    expect(selected.auth).toEqual({ method: 'oauth', native: 'codex' });
  });

  it('独立 ChatGPT 账号同样按账号返回顺序排，不被 Registry sortOrder 改写', () => {
    const account = buildUserProvider(
      {
        id: 'openai-order',
        name: 'Separate account',
        auth: { method: 'oauth', native: 'codex' },
        runtimes: {
          codex: {
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            models: [
              { id: 'gpt-5.6-sol', name: 'Sol' },
              { id: 'gpt-5.6-luna', name: 'Luna' },
            ],
          },
        },
      },
      { modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const selected = getActiveCatalog().providers.find((p) => p.id === account.id)!;
    const ids = (selected.models.codex ?? []).map((m) => m.id);
    expect(ids.indexOf('gpt-5.6-sol')).toBe(0);
    expect(ids.indexOf('gpt-5.6-luna')).toBe(1);
  });
  afterEach(() => {
    setActiveCatalog(BUNDLED_CATALOG);
    clearDiscoveredProviderModels();
    setDiscoveredCodexModels([]);
    setAnthropicDiscoveredModels([]);
    setXaiDiscoveredModels(null);
    setDiscoveredProviderMediaModels('xai', null);
  });

  it('keeps native subscription maxima through Registry refresh and Claude projection', () => {
    for (const window of [272000, 400000]) {
      const catalog = structuredClone(BUNDLED_CATALOG);
      const entry = catalog.modelRegistry!.models.find(
        (model) => model.id === 'openai/gpt-6-astra',
      )!;
      entry.contextWindow = window;
      catalog.modelRegistry!.updatedAt = `2099-01-01T00:00:0${window === 272000 ? 1 : 2}.000Z`;
      setActiveCatalog(catalog, { authorityCatalog: catalog });
      setDiscoveredCodexModels([
        {
          ...fake('gpt-6-astra'),
          contextWindow: 272000,
          contextWindowMax: 872000,
          contextWindowVerified: true,
          supportsImageInput: false,
          supportsFastMode: false,
        },
      ]);
      const openai = getActiveCatalog().providers.find((provider) => provider.id === 'openai')!;
      for (const agent of ['codex', 'claude-code'] as const) {
        expect(
          openai.models[agent]!.find((model) => model.id.endsWith('gpt-6-astra')),
        ).toMatchObject({
          contextWindow: 272000,
          contextWindowMax: 872000,
          supportsImageInput: false,
          supportsFastMode: false,
        });
      }
      expect(
        openai.models.pi!.find((model) => model.id.endsWith('gpt-6-astra'))?.contextWindowMax,
      ).not.toBe(872000);
    }
  });

  it('keeps account Ultrafast capability through the active Codex catalog and clears it on refresh', () => {
    setActiveCatalog(bundledWithoutRegistry(), { authorityCatalog: bundledWithoutRegistry() });
    const model = { ...fake('gpt-6-astra'), supportsFastMode: true, supportsUltrafastMode: true };
    setDiscoveredCodexModels([model], { source: 'list' });
    const native = () => getActiveCatalog().providers.find(p => p.id === 'openai')!.models.codex!.find(m => m.id === model.id);
    expect(native()?.supportsUltrafastMode).toBe(true);
    const provider = getActiveCatalog().providers.find(p => p.id === 'openai')!;
    for (const agent of ['claude-code', 'pi'] as const) {
      expect(provider.models[agent]?.some(m => m.supportsUltrafastMode)).not.toBe(true);
    }
    setDiscoveredCodexModels([{ ...model, supportsUltrafastMode: false }], { source: 'list' });
    expect(native()?.supportsUltrafastMode).toBe(false);
  });

  it('partial live lists retain cached metadata, replace membership, and respect auth clearing', () => {
    setActiveCatalog(bundledWithoutRegistry(), { authorityCatalog: bundledWithoutRegistry() });
    const cached = {
      ...fake('gpt-99'),
      contextWindow: 200000,
      contextWindowMax: 900000,
      contextWindowVerified: true,
      supportsImageInput: false,
      supportsFastMode: true,
    };
    setDiscoveredCodexModels([cached, fake('gpt-removed')]);
    const live = {
      ...fake('gpt-99'),
      contextWindow: 272000,
      supportsFastMode: false,
      discoveredMetadata: { supportsFastMode: false },
    };
    setDiscoveredCodexModels([live, fake('gpt-new')], { source: 'list' });
    const models = () =>
      getActiveCatalog().providers.find((provider) => provider.id === 'openai')!.models.codex!;
    expect(models().map((model) => model.id)).not.toContain('gpt-removed');
    expect(models().find((model) => model.id === 'gpt-99')).toMatchObject({
      contextWindow: 200000,
      contextWindowMax: 900000,
      supportsImageInput: false,
      supportsFastMode: false,
      discoveredMetadata: {
        contextWindow: 200000,
        supportsImageInput: false,
        supportsFastMode: false,
      },
    });
    setDiscoveredCodexModels([]);
    setDiscoveredCodexModels([live], { source: 'list' });
    const afterAuth = models().find((model) => model.id === 'gpt-99')!;
    expect(afterAuth.contextWindow).toBe(272000);
    expect(afterAuth.contextWindowMax).toBeUndefined();
    expect(afterAuth.supportsImageInput).toBeUndefined();
  });

  it('adds newly discovered ChatGPT models to all three Harnesses', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.7')]);
    expect(openaiIds('codex')).toContain('gpt-5.7');
    expect(openaiIds('claude-code')).toContain('chatgpt/gpt-5.7');
    expect(openaiIds('pi')).toContain('chatgpt/gpt-5.7');
  });

  it.each(['builtin', 'independent'] as const)(
    'never projects a discovered Claude model into the %s account Pi catalog',
    (kind) => {
      const catalog = bundledWithoutRegistry();
      const providerId = kind === 'builtin' ? 'anthropic' : 'claude-second';
      if (kind === 'independent') {
        catalog.providers.push(
          buildUserProvider({
            id: providerId,
            name: 'Second Claude',
            auth: { method: 'oauth', native: 'claude' },
            runtimes: {},
          }),
        );
      }
      setActiveCatalog(catalog);
      const discovered = { ...fake('claude-new'), group: 'anthropic' };
      if (kind === 'builtin') setAnthropicDiscoveredModels([discovered]);
      else setDiscoveredProviderModels(providerId, 'claude-code', [discovered]);
      const provider = getActiveCatalog().providers.find((p) => p.id === providerId)!;
      expect(provider.models.pi ?? []).toEqual([]);
      expect(provider.models.codex ?? []).toEqual([]);
      if (kind === 'independent') {
        expect(provider.agents).toEqual([]);
      }
    },
  );

  it('missing Pi declarations use fallback but explicit empty lists remove public Pi membership', () => {
    const expected = openaiIds('pi');
    const omitted = bundledWithoutRegistry();
    delete omitted.providers.find((provider) => provider.id === 'openai')!.models.pi;
    setActiveCatalog(omitted, { authorityCatalog: omitted });
    expect(openaiIds('pi')).toEqual(expected);

    const empty = bundledWithoutRegistry();
    empty.providers.find((provider) => provider.id === 'openai')!.models.pi = [];
    setActiveCatalog(empty, { authorityCatalog: empty });
    setDiscoveredCodexModels([fake('gpt-new')]);
    expect(openaiIds('pi')).toEqual([]);
  });

  it('明确的服务端 Pi 条目直接叠加本地目录，不依赖 Codex discovery', () => {
    const catalog = bundledWithoutRegistry();
    const openai = catalog.providers.find((provider) => provider.id === 'openai')!;
    openai.models.pi = [
      {
        ...fake('chatgpt/gpt-5.7'),
        contextWindowVerified: true,
        piApi: 'openai-responses',
      },
    ];
    setActiveCatalog(catalog, { authorityCatalog: catalog });
    const projected = getActiveCatalog()
      .providers.find((provider) => provider.id === 'openai')
      ?.models.pi?.find((candidate) => candidate.id === 'chatgpt/gpt-5.7');
    expect(projected).toMatchObject({
      id: 'chatgpt/gpt-5.7',
      piApi: 'openai-responses',
      contextWindow: 272_000,
      contextWindowMax: 400_000,
    });
  });

  it('SuperGrok fallback keeps namespaced roots but projects bare Pi ids', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.agents).toContain('pi');
    expect(xai?.routing.pi?.upstream).toBe('https://api.x.ai/v1');
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')?.piApi).toBe(
      'openai-responses',
    );
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const id = agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7';
      expect(xai?.models[agent]?.find((model) => model.id === id)).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
    expect(xai?.models.pi).not.toEqual(xai?.models['claude-code']);
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.3')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it('xAI discovery snapshot defines Claude/Codex membership, keeps Pi independent and projects canonical ids per harness', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([{ id: 'xai/grok-4.5' }, { id: 'xai/grok-4.6' }]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.map((model) => model.id)).toEqual([
      'xai/grok-4.5',
      'xai/grok-4.6',
    ]);
    expect(xai?.models.codex?.map((model) => model.id)).toEqual(['xai/grok-4.5', 'xai/grok-4.6']);
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.7')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      contextWindow: 500_000,
      supportsImageInput: true,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
  });

  it('adds a newly discovered Grok model to Pi without a bundled model or public declaration', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    const modelId = 'grok-discovery-only';
    const models = () => getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi!;
    expect(models().some((model) => model.id === modelId)).toBe(false);
    setXaiDiscoveredModels([
      {
        id: `xai/${modelId}`,
        name: 'Discovered Grok',
        contextWindow: 500_000,
        maxOutput: 64_000,
        efforts: ['xhigh', 'high', 'medium', 'low'],
        defaultEffort: 'high',
      },
    ]);
    expect(models().find((model) => model.id === modelId)).toMatchObject({
      name: 'Discovered Grok',
      contextWindow: 500_000,
      maxOutput: 64_000,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      piApi: 'openai-responses',
    });
    setXaiDiscoveredModels(null);
    expect(models().some((model) => model.id === modelId)).toBe(false);
  });

  it('keeps discovered Pi models scoped to their Grok account', () => {
    const account = buildUserProvider({
      id: 'grok-second',
      name: 'Second Grok',
      auth: { method: 'oauth', native: 'xai' },
      runtimes: {},
    });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    setXaiDiscoveredModels([{ id: 'xai/grok-account-only' }], account.id);
    const models = (id: string) =>
      getActiveCatalog().providers.find((p) => p.id === id)!.models.pi!;
    expect(models(account.id).some((model) => model.id === 'grok-account-only')).toBe(true);
    expect(models('xai').some((model) => model.id === 'grok-account-only')).toBe(false);
    setXaiDiscoveredModels(null, account.id);
    expect(models(account.id).some((model) => model.id === 'grok-account-only')).toBe(false);
  });

  it('does not revive explicit empty or retired Pi declarations from account discovery', () => {
    const catalog = bundledWithoutRegistry();
    const xai = catalog.providers.find((p) => p.id === 'xai')!;
    xai.models.pi = [{ ...fake('grok-4.7'), status: 'retired', piApi: 'openai-responses' }];
    setActiveCatalog(catalog, { authorityCatalog: catalog });
    setXaiDiscoveredModels([{ id: 'xai/grok-4.7' }]);
    expect(getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi![0]?.status).toBe(
      'retired',
    );
    const empty = structuredClone(catalog);
    empty.providers.find((p) => p.id === 'xai')!.models.pi = [];
    setActiveCatalog(empty, { authorityCatalog: empty });
    expect(getActiveCatalog().providers.find((p) => p.id === 'xai')!.models.pi).toEqual([]);
  });

  it('uses explicit SuperGrok capabilities across all three Harnesses', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it('does not union the official Grok 4.6 ladder onto other SuperGrok models', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['low'], defaultEffort: 'low' },
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low'],
      defaultEffort: 'low',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low'],
      defaultEffort: 'low',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it('SuperGrok discovery 下发降序档位时目录吐规范升序(Grok 4.5 滑轴反向回归)', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['high', 'medium', 'low'], defaultEffort: 'high' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it('uses the shared model default before the SuperGrok recommendation', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([
      { id: 'xai/grok-4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
      { id: 'xai/grok-4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.models['claude-code']?.find((model) => model.id === 'xai/grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.5')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(xai?.models.pi?.find((model) => model.id === 'grok-4.6')).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it.each(['xai', 'grok-second'].flatMap(id => (['claude-code', 'codex', 'pi'] as const).map(agent => [id, agent] as const)))(
    'leaves Fast undeclared for %s/%s until that account list is known', (providerId, agent) => {
      const account = buildUserProvider({
        id: 'grok-second', name: 'Second Grok', auth: { method: 'oauth', native: 'xai' }, runtimes: {},
      });
      setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
      const other = providerId === 'xai' ? account.id : 'xai';
      const id = agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7';
      const fast = () => getActiveCatalog().providers.find(p => p.id === providerId)!
        .models[agent]!.find(m => m.id === id)!.supportsFastMode;
      const members = (...ids: string[]) => ids.map(model => ({ id: model, contextWindow: 500_000 }));
      setXaiDiscoveredModels(members('xai/grok-4.7', 'xai/grok-4.7-build-fast'), other);
      for (const unknown of [null, []]) {
        setXaiDiscoveredModels(unknown, providerId);
        expect(fast()).toBeUndefined();
        expect(fastModelId(providerId, agent, id)).toBeUndefined();
      }
      setXaiDiscoveredModels(members('xai/grok-4.7'), providerId);
      expect(fast()).toBe(false);
      setXaiDiscoveredModels(members('xai/grok-4.7', 'xai/grok-4.7-build-fast'), providerId);
      expect(fast()).toBe(true);
      expect(fastModelId(providerId, agent, id)).toBeTruthy();
      setXaiDiscoveredModels(null, account.id);
      setXaiDiscoveredModels(null);
    });

  it('empty xAI discovery is treated as no snapshot and cannot erase server-declared models', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels(null);
    const withoutSnapshot = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    setXaiDiscoveredModels([]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(xai?.models[agent]).toEqual(withoutSnapshot?.models[agent]);
    }
    for (const agent of ['claude-code', 'codex'] as const) {
      expect(xai?.models[agent]?.map((model) => model.id)).toContain('xai/grok-4.6');
    }
    expect(xai?.models.pi?.map((model) => model.id)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const id = agent === 'pi' ? 'grok-4.7' : 'xai/grok-4.7';
      expect(xai?.models[agent]?.find((model) => model.id === id)).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
  });

  it('非空 xAI 账号快照只含 grok-4.7 时 Registry 独有的 Grok 型号不补入', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels(null);
    const staticIds = getActiveCatalog()
      .providers.find((provider) => provider.id === 'xai')
      ?.models.codex?.map((model) => model.id);
    expect(staticIds).toEqual(expect.arrayContaining(['xai/grok-4.7', 'xai/grok-4.6']));

    setXaiDiscoveredModels([{ id: 'xai/grok-4.7' }]);
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    for (const agent of ['claude-code', 'codex'] as const) {
      expect(xai?.models[agent]?.map((model) => model.id)).toEqual(['xai/grok-4.7']);
      expect(xai?.models[agent]?.[0]).toMatchObject({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      });
    }
  });

  it('xAI 媒体发现按官方存在性收敛，实报资料覆盖目录默认', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [
        { id: 'xai/grok-imagine-image', name: 'Remote Rename Must Not Win' },
        { id: 'xai/future-image', name: 'Future Image' },
      ],
      videoModels: [{ id: 'xai/future-video', name: 'Future Video' }],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toContainEqual(
      expect.objectContaining({
        id: 'xai/grok-imagine-image',
        name: 'Remote Rename Must Not Win',
        mode: 'image_generation',
      }),
    );
    expect(xai?.imageModels).toContainEqual(
      expect.objectContaining({ id: 'xai/future-image', name: 'Future Image' }),
    );
    expect(xai?.videoModels).toContainEqual(
      expect.objectContaining({ id: 'xai/future-video', name: 'Future Video' }),
    );
    expect(xai?.imageModels?.some((model) => model.id === 'xai/grok-imagine-image-quality')).toBe(
      false,
    );
    expect(xai?.videoModels?.some((model) => model.id === 'xai/grok-imagine-video')).toBe(false);
  });

  it('xAI 媒体发现不复活远端显式空清单', () => {
    const catalog = bundledWithoutRegistry();
    const xai = catalog.providers.find((provider) => provider.id === 'xai');
    if (!xai) throw new Error('fixture missing xai');
    xai.imageModels = [];
    xai.videoModels = [];
    setActiveCatalog(catalog);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [{ id: 'xai/future-image', name: 'Future Image' }],
      videoModels: [{ id: 'xai/future-video', name: 'Future Video' }],
    });
    const active = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(active?.imageModels).toEqual([]);
    expect(active?.videoModels).toEqual([]);
  });

  it('xAI 媒体分类型更新时保留另一类上次成功快照', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [{ id: 'xai/first-image', name: 'First Image' }],
      videoModels: [{ id: 'xai/first-video', name: 'First Video' }],
    });
    setDiscoveredProviderMediaModels('xai', {
      videoModels: [{ id: 'xai/second-video', name: 'Second Video' }],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toEqual([
      { id: 'xai/first-image', name: 'First Image', discoveredMetadata: { name: 'First Image' } },
    ]);
    expect(xai?.videoModels).toEqual([
      {
        id: 'xai/second-video',
        name: 'Second Video',
        discoveredMetadata: { name: 'Second Video' },
      },
    ]);
  });

  it('xAI 官方成功返回空清单时清掉该类旧型号', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredProviderMediaModels('xai', {
      imageModels: [],
      videoModels: [],
    });
    const xai = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    expect(xai?.imageModels).toEqual([]);
    expect(xai?.videoModels).toEqual([]);
  });

  it('keeps persistent exclusive to Codex when projecting subscription models', () => {
    setActiveCatalog(structuredClone(BUNDLED_CATALOG));
    const shared = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const entries = [
      { slug: 'gpt-6.3-astra', declared: 'medium', codex: 'high', claude: 'high' },
      { slug: 'fixture-astra', declared: 'persistent', codex: 'persistent', claude: 'high' },
      { slug: 'fixture-standard', declared: 'medium', codex: 'medium', claude: 'medium' },
    ] as const;
    setDiscoveredCodexModels(mapCodexModelsToCatalog({
      models: entries.map(({ slug, declared }) => ({
        slug, visibility: 'list', supported_in_api: true,
        supported_reasoning_levels: [...shared, 'persistent'].map(effort => ({ effort })),
        default_reasoning_level: declared,
      })),
    }));
    const models = getActiveCatalog().providers.find(p => p.id === 'openai')!.models;
    for (const { slug, codex, claude } of entries) {
      expect(models.codex?.find(m => m.id === slug)).toMatchObject({
        efforts: [...shared, 'persistent'], defaultEffort: codex,
      });
      expect(models['claude-code']?.find(m => m.id === `chatgpt/${slug}`)).toMatchObject({
        efforts: shared, defaultEffort: claude,
      });
    }
  });

  it('bridge 投影保留上游声明的 max/ultra,由实际通道能力控制传参', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([
      {
        ...fake('gpt-5.6-sol', 17),
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        defaultEffort: 'ultra',
      },
    ]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const codex = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.6-sol');
    const bridge = (openai?.models['claude-code'] ?? []).find(
      (m) => m.id === 'chatgpt/gpt-5.6-sol',
    );
    expect(codex?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(codex?.defaultEffort).toBe('ultra');
    expect(bridge?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(bridge?.defaultEffort).toBe('ultra');
  });

  it('动态清单契约:注册表快照即清单本身(bundled 零静态,快照全量呈现)', () => {
    setActiveCatalog(bundledWithoutRegistry());
    const piBeforeDiscovery = openaiIds('pi');
    setDiscoveredCodexModels([fake('gpt-5.7', 17), fake('gpt-5.5', 20)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.7', 'gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.7', 'chatgpt/gpt-5.5']);
    expect(openaiIds('pi')).toEqual([
      'chatgpt/gpt-5.7',
      'chatgpt/gpt-5.5',
      ...piBeforeDiscovery.filter((id) => id !== 'chatgpt/gpt-5.5'),
    ]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    expect((openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.5')?.contextWindow).toBe(
      272000,
    );
  });

  it('legacy v1 远端目录的静态段被忽略(清单来源唯一化:注册表快照就是全部)', () => {
    setActiveCatalog(legacyCatalog());
    setDiscoveredCodexModels([{ ...fake('gpt-5.5'), contextWindowVerified: true }]);
    const ids = openaiIds('codex');
    expect(ids).toEqual(['gpt-5.5']);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const m55 = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.5');
    expect(m55).toMatchObject({ contextWindow: 272000, contextWindowMax: 400000 });
  });

  it('paired projection 使用同一纯名称和 sortOrder,且按 sortOrder 稳定排序', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([fake('gpt-5.8', 18), fake('gpt-5.7', 17)]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const codex = (openai?.models.codex ?? []).find((m) => m.id === 'gpt-5.7');
    const bridge = (openai?.models['claude-code'] ?? []).find((m) => m.id === 'chatgpt/gpt-5.7');
    expect(bridge?.name).toBe(codex?.name);
    expect(bridge?.sortOrder).toBe(codex?.sortOrder);
    expect(bridge?.name).not.toContain('订阅');

    expect(openaiIds('codex')).toEqual(['gpt-5.7', 'gpt-5.8']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.7', 'chatgpt/gpt-5.8']);
  });

  it('legacy v1 远端目录 + 空 discovered → openai 两个 tab 都为空(静态 bridge 不复活)', () => {
    setActiveCatalog(legacyCatalog());
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('bridge tab 默认隐藏策略:chatgpt/gpt-5.4(-mini)默认收起,其余继承 codex 侧可见性', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.5', 20), fake('gpt-5.4', 21), fake('gpt-5.4-mini', 22)]);
    const openai = getActiveCatalog().providers.find((p) => p.id === 'openai');
    const cc = openai?.models['claude-code'] ?? [];
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.4')?.defaultEnabled).toBe(false);
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.4-mini')?.defaultEnabled).toBe(false);
    expect(cc.find((m) => m.id === 'chatgpt/gpt-5.5')?.defaultEnabled).toBe(false);
  });

  it('空 discovered + bundled 零静态 → openai 两个 tab 都为空(不用假数据冒充)', () => {
    setActiveCatalog(bundledWithoutRegistry());
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('随包 Registry + 空账号清单 → Codex root 与 chatgpt bridge 都为空(Registry 不补型号)', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([]);
    expect(openaiIds('codex')).toEqual([]);
    expect(openaiIds('claude-code')).toEqual([]);
  });

  it('消费端变体 chatgpt/gpt-5.6-sol[1m] 只在账号返回上游 gpt-5.6-sol 时出现', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setDiscoveredCodexModels([fake('gpt-5.6-sol', 1), fake('gpt-5.5', 2)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.6-sol', 'gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(
      expect.arrayContaining(['chatgpt/gpt-5.6-sol', 'chatgpt/gpt-5.6-sol[1m]']),
    );
    expect(openaiIds('codex')).not.toContain('gpt-5.6-sol[1m]');

    setDiscoveredCodexModels([fake('gpt-5.5', 2)]);
    expect(openaiIds('codex')).toEqual(['gpt-5.5']);
    expect(openaiIds('claude-code')).toEqual(['chatgpt/gpt-5.5']);
  });
});

const anthro = (id: string, name: string, sortOrder: number): CatalogModel => ({
  id,
  name,
  group: 'anthropic',
  sortOrder,
  contextWindow: 1_000_000,
  efforts: ['low', 'medium', 'high'],
  defaultEffort: 'high',
  status: 'active',
});

function anthropicList(agent: AgentKind = 'claude-code'): CatalogModel[] {
  const p = getActiveCatalog().providers.find((x) => x.id === 'anthropic');
  return p?.models[agent] ?? [];
}

function withAnthropicRegistry(models: NonNullable<Catalog['modelRegistry']>['models']): Catalog {
  const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
  catalog.modelRegistry = {
    schemaVersion: 1,
    updatedAt: '2026-07-31T00:00:00.000Z',
    models,
  };
  return catalog;
}

describe('anthropic 发现条目的 modelRegistry 元数据基线', () => {
  afterEach(() => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([]);
  });

  it('供应商显式名称优先，缺项继承公共名称；顺序以账号为准，目录独有的型号不补入', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([
      anthro('claude-opus-5', 'Claude Opus 5', 0),
      anthro('claude-sonnet-5', 'Claude Sonnet 5', 1),
      anthro('claude-fable-5', 'Claude Fable 5', 2),
      anthro('claude-opus-4-8', 'Claude Opus 4.8', 3),
      anthro('claude-opus-4-7', 'Claude Opus 4.7', 4),
      anthro('claude-sonnet-4-6', 'Claude Sonnet 4.6', 5),
      anthro('claude-opus-4-6', 'Claude Opus 4.6', 6),
      anthro('claude-opus-4-5', 'Claude Opus 4.5', 7),
      anthro('claude-haiku-4-5', 'Claude Haiku 4.5', 8),
      anthro('claude-sonnet-4-5', 'Claude Sonnet 4.5', 9),
    ]);
    expect(anthropicList().map((m) => [m.id, m.name])).toEqual([
      ['claude-opus-5', 'Claude Opus 5'],
      ['claude-sonnet-5', 'Claude Sonnet 5'],
      ['claude-fable-5', 'Claude Fable 5'],
      ['claude-opus-4-8', 'Claude Opus 4.8'],
      ['claude-opus-4-7', 'Claude Opus 4.7'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['claude-opus-4-6', 'Claude Opus 4.6'],
      ['claude-opus-4-5', 'Claude Opus 4.5'],
      ['claude-haiku-4-5', 'Claude Haiku 4.5'],
      ['claude-sonnet-4-5', 'Claude Sonnet 4.5'],
    ]);
    expect(anthropicList().map((m) => m.sortOrder)).toEqual([...Array(10).keys()]);
    expect(
      anthropicList('claude-code')
        .filter((model) => model.defaultEnabled !== false)
        .map((model) => model.id)
        .sort(),
    ).toEqual(['claude-haiku-4-5', 'claude-sonnet-5']);
    expect(anthropicList('codex')).toEqual([]);
    expect(anthropicList('pi')).toEqual([]);
    expect(
      Object.fromEntries(
        [
          'claude-fable-5',
          'claude-opus-5',
          'claude-opus-4-8',
          'claude-opus-4-7',
          'claude-opus-4-6',
          'claude-opus-4-5',
          'claude-sonnet-5',
          'claude-sonnet-4-6',
          'claude-sonnet-4-5',
          'claude-haiku-4-5',
        ].map((id) => [id, getCindyModelEffortBaseline(id)]),
      ),
    ).toEqual({
      'claude-fable-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      'claude-opus-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      'claude-opus-4-8': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      'claude-opus-4-7': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      'claude-opus-4-6': {
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
      },
      'claude-opus-4-5': {
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      },
      'claude-sonnet-5': {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      },
      'claude-sonnet-4-6': {
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
      },
      'claude-sonnet-4-5': {
        efforts: [],
        defaultEffort: null,
      },
      'claude-haiku-4-5': {
        efforts: [],
        defaultEffort: null,
      },
    });
    expect(anthropicList().find((m) => m.id === 'claude-opus-4-5')?.defaultEnabled).toBe(false);
    expect(anthropicList().find((m) => m.id === 'claude-sonnet-4-5')?.defaultEnabled).toBe(false);
  });

  it('随包 Registry 下 SDK 只返回 claude-fable-5-1 时清单只有它；未发现时为空', () => {
    setActiveCatalog(BUNDLED_CATALOG);
    setAnthropicDiscoveredModels([]);
    expect(anthropicList()).toEqual([]);

    setAnthropicDiscoveredModels([anthro('claude-fable-5-1', 'Claude Fable 5.1', 0)]);
    expect(anthropicList().map((m) => m.id)).toEqual(['claude-fable-5-1']);
    expect(anthropicList('codex')).toEqual([]);
    expect(anthropicList('pi')).toEqual([]);
  });

  it('registry 显式字段压过 discovery(2026-08-02 优先级收敛);未登记条目保留上游原值', () => {
    setActiveCatalog(
      withAnthropicRegistry([
        {
          id: 'anthropic/claude-known',
          name: 'Known Pro',
          defaultEnabled: false,
          contextWindow: 123,
          efforts: ['max'],
          defaultEffort: 'max',
          routes: [
            {
              providerId: 'anthropic',
              modelId: 'claude-known',
              agents: ['claude-code'],
            },
          ],
        },
      ]),
    );
    setAnthropicDiscoveredModels([
      anthro('claude-known', 'known raw', 0),
      anthro('claude-unknown', 'Unknown Raw', 1),
    ]);
    const known = anthropicList().find((m) => m.id === 'claude-known');
    expect(known).toMatchObject({
      name: 'Known Pro',
      defaultEnabled: false,
      contextWindow: 123,
      contextWindowVerified: true,
      efforts: ['max'],
      defaultEffort: 'max',
    });
    expect(getCindyModelEffortBaseline('claude-known')).toEqual({
      efforts: ['max'],
      defaultEffort: 'max',
    });
    expect(getCindyModelContextWindow('claude-known')).toBe(123);
    expect(anthropicList().find((m) => m.id === 'claude-unknown')?.name).toBe('Unknown Raw');
  });

  it('远端 registry 是完整快照,不会与 bundled 按字段暗中合并', () => {
    setActiveCatalog(
      withAnthropicRegistry([
        {
          id: 'anthropic/claude-sonnet-4-5',
          name: 'Remote Sonnet 4.5',
          routes: [
            {
              providerId: 'anthropic',
              modelId: 'claude-sonnet-4-5',
              agents: ['claude-code'],
            },
          ],
        },
      ]),
    );
    setAnthropicDiscoveredModels([
      anthro('claude-sonnet-4-5', 'Sonnet Raw', 0),
      anthro('claude-opus-5', 'Opus Raw', 1),
    ]);

    expect(anthropicList().find((m) => m.id === 'claude-sonnet-4-5')?.name).toBe(
      'Remote Sonnet 4.5',
    );
    expect(getCindyModelContextWindow('claude-sonnet-4-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-sonnet-4-5')).toBeNull();
    expect(getCindyModelContextWindow('claude-opus-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-opus-5')).toBeNull();
  });

  it('active 目录未携带 registry 时不存在旁路元数据回落', () => {
    const catalog = JSON.parse(JSON.stringify(BUNDLED_CATALOG)) as Catalog;
    delete catalog.modelRegistry;
    setActiveCatalog(catalog);
    setAnthropicDiscoveredModels([anthro('claude-fable-5', 'Fable Raw', 0)]);

    expect(anthropicList()[0]?.name).toBe('Fable Raw');
    expect(getCindyModelContextWindow('claude-fable-5')).toBeNull();
    expect(getCindyModelEffortBaseline('claude-fable-5')).toBeNull();
  });
});
