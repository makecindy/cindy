import { describe, expect, it } from 'vitest';
import { buildUserProvider } from '../user-provider.js';
import { alignModelApiRoute, availableModelInterfaces, modelWithInterface, providerBaseUrlForApi, providerInterfaceModelRoute } from '../providerInterfaceRoutes.js';
import { bindDetectedProvider } from '../providerDetection.js';
import { BUNDLED_CATALOG, parseCatalog } from '../catalog.js';
import type { CatalogModel, ModelInterfaceSnapshot, ProviderRuntimeModelConfig } from '../types.js';
import type { ModelRegistry } from '../modelAccessBean.js';

describe('documented supplier interfaces', () => {
  it('keeps local reasoning settings separate from pinned defaults and interface restrictions', () => {
    const model = buildUserProvider({ id: 'local', name: 'Local', runtimes: { pi: {
      baseUrl: 'https://example.com/v1', wireProtocol: 'openai-chat', models: [{ id: 'unknown', name: 'Unknown' }],
    } } }).models.pi![0];
    const selected: ModelInterfaceSnapshot = {
      profileId: 'chat', providerId: 'local', revision: '1', api: 'openai-completions',
      wireModelId: model.id, preferred: true, compatibility: [],
      route: { baseUrl: 'https://example.com/v1', wireProtocol: 'openai-chat' },
      defaults: { efforts: [], defaultEffort: null, contextWindow: 8192, reasoningRequired: true },
    };
    const manual: CatalogModel = {
      ...model, reasoningOverride: 'low-high', efforts: ['low', 'high'], defaultEffort: 'low', supportsReasoning: true,
    };
    expect(modelWithInterface(manual, selected)).toMatchObject({
      efforts: ['low', 'high'], defaultEffort: 'low', supportsReasoning: true, reasoningRequired: true,
      contextWindow: 8192, route: selected.route,
    });
    const threeLevels: CatalogModel = {
      ...manual, reasoningOverride: 'low-medium-high', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
    };
    expect(modelWithInterface(threeLevels, selected)).toMatchObject({
      efforts: threeLevels.efforts, displayEfforts: threeLevels.efforts, defaultEffort: 'medium', supportsReasoning: true,
    });
    expect(modelWithInterface(manual, { ...selected, defaults: { supportsReasoning: false } })).toMatchObject({
      efforts: [], displayEfforts: [], defaultEffort: null, supportsReasoning: false,
    });
    const known: ModelInterfaceSnapshot = {
      ...selected, defaults: { efforts: ['high'], defaultEffort: 'high', supportsReasoning: true },
    };
    expect(modelWithInterface({ ...model, reasoningOverride: 'omit', supportsReasoning: false }, known)).toMatchObject({
      efforts: [], defaultEffort: null, supportsReasoning: false,
    });
    expect(modelWithInterface(model, known)).toMatchObject({ efforts: ['high'], defaultEffort: 'high', supportsReasoning: true });
    expect(selected.defaults.efforts).toEqual([]);
  });

  it('retains the public Magpie preset only while its actual runtime endpoint matches or Magpie protocol discovery verified it', () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'magpie')!;
    const runtime = { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [] };
    const route = (
      baseUrl: string,
      models: NonNullable<Parameters<typeof buildUserProvider>[0]['runtimes']['pi']>['models'] = [],
      catalogPresetId: string | undefined = preset.id,
    ) => buildUserProvider({
      id: 'local-connection',
      name: 'Private connection label',
      runtimes: { pi: { ...runtime, catalogPresetId, baseUrl, models } },
    }, { presets: [preset] }).routing.pi!;
    expect(route(runtime.baseUrl).usagePresetId).toBe('magpie');
    expect(route('https://my-proxy.example/v1').usagePresetId).toBeUndefined();
    expect(
      route(
        'http://127.0.0.1:18080/v1',
        [{ id: 'team-router', name: 'Team Router', discoveredSource: { kind: 'magpie' as const, providerId: 'anthropic' } }],
        undefined,
      ).usagePresetId,
    ).toBe('magpie');
    expect(route('http://127.0.0.1:18080/v1', [
      { id: 'team-router', name: 'Team Router', discoveredSource: { kind: 'magpie', providerId: 'anthropic' } },
      { id: 'other-proxy', name: 'Other Proxy', route: { baseUrl: 'https://my-proxy.example/v1', wireProtocol: 'openai-chat' } },
    ], undefined).usagePresetId).toBeUndefined();
  });

  describe.each([
    {
      presetId: 'zhipu-glm-cn',
      codingPresetId: 'zhipu-coding-plan-cn',
      origin: 'https://open.bigmodel.cn',
      models: ['glm-4.7', 'glm-5.3-flash'],
      cases: [
        ['anthropic', 'anthropic-messages', 'anthropic-messages'],
        ['coding/paas/v4', 'openai-completions', 'openai-chat'],
        ['paas/v4', 'openai-completions', 'openai-chat'],
      ] as const,
    },
    {
      presetId: 'zhipu-glm-global',
      codingPresetId: 'zai-coding-plan-global',
      origin: 'https://api.z.ai',
      models: ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.4'],
      cases: [
        ['anthropic', 'anthropic-messages', 'anthropic-messages'],
        ['coding/paas/v4', 'openai-completions', 'openai-chat'],
        ['paas/v4', 'openai-completions', 'openai-chat'],
        ['v1', 'openai-responses', 'openai-responses'],
      ] as const,
    },
  ])('Zhipu Pi automatic endpoint selection ($presetId)', ({ presetId, codingPresetId, origin, models, cases }) => {
    it.each(cases)('keeps the saved %s endpoint for automatic and legacy ID-only models', (path, api, wireProtocol) => {
      const baseUrl = `${origin}/api/${path}`;
      for (const interfaceId of [undefined, 'auto']) {
        const config = { id: 'glm', name: 'GLM', runtimes: { pi: {
          catalogPresetId: presetId, baseUrl: `${baseUrl}/`, wireProtocol,
          models: models.map(id => ({ id, name: id, interfaceId, contextWindow: 64000, defaultEnabled: false })),
        } } };
        const before = structuredClone(config);
        const provider = buildUserProvider(config, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
        for (const model of provider.models.pi!) {
          expect(model).toMatchObject({ api, contextWindow: 64000, defaultEnabled: false,
            route: { baseUrl }, selectedInterface: { api, route: { baseUrl } } });
        }
        expect(config).toEqual(before);
      }
    });
    it.each(cases)('keeps the %s endpoint during URL-first setup and subsequent projection', (path, api) => {
      const baseUrl = `${origin}/api/${path}`;
      const preset = BUNDLED_CATALOG.presets!.find(p => p.id === presetId)!;
      const bound = bindDetectedProvider(preset, 'pi', `${baseUrl}/`)!;
      expect(bound.runtimes.pi!.baseUrl).toBe(baseUrl);
      const provider = buildUserProvider({ id: 'glm', name: 'GLM', runtimes: { pi: {
        ...bound.runtimes.pi!, catalogPresetId: presetId, models: [{ id: models[0], name: 'GLM', interfaceId: 'auto' }],
      } } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
      expect(provider.models.pi![0]).toMatchObject({ api, route: { baseUrl } });
    });
    it('retains explicit interface and API selections, including intentional endpoint changes', () => {
      const baseUrl = `${origin}/api/anthropic`;
      for (const selection of [
        { interfaceId: `${presetId}-openai-completions` },
        { api: 'openai-completions' as const },
        { piApi: 'openai-completions' as const },
      ]) {
        const model = providerInterfaceModelRoute({ id: models[0], name: 'GLM', ...selection }, 'pi', presetId, baseUrl);
        expect(model).toMatchObject({ api: 'openai-completions', route: { baseUrl: `${origin}/api/paas/v4` } });
      }
    });
    it('leaves the dedicated Coding Plan default, custom URLs and custom model paths intact', () => {
      const baseUrl = `${origin}/api/anthropic`;
      expect(providerInterfaceModelRoute({ id: models[0], name: 'GLM', interfaceId: 'auto' }, 'pi', codingPresetId, baseUrl))
        .toMatchObject({ api: 'openai-completions', route: { baseUrl: `${origin}/api/coding/paas/v4` } });
      const model = { id: models[0], name: 'GLM', interfaceId: 'auto' };
      expect(providerInterfaceModelRoute(model, 'pi', presetId, 'https://proxy.example/api/anthropic')).toBe(model);
      const custom = { ...model, route: { baseUrl, wireProtocol: 'anthropic-messages' as const, requestPath: '/custom/messages' } };
      expect(providerInterfaceModelRoute(custom, 'pi', presetId, baseUrl)).toBe(custom);
    });
  });
  it('resolves OpenCode Fable 5.2 through the existing Messages profile', () => {
    const provider = buildUserProvider({ id: 'zen', name: 'Zen', runtimes: { pi: {
      catalogPresetId: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', wireProtocol: 'anthropic-messages',
      models: [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 64000, defaultEnabled: false }],
    } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: BUNDLED_CATALOG.presets });
    expect(provider.models.pi?.[0]).toMatchObject({
      contextWindow: 64000, defaultEnabled: false,
      selectedInterface: { profileId: 'opencode-anthropic-messages', api: 'anthropic-messages' },
    });
  });
  it('resolves Agnes capacity and interfaces without overwriting saved choices', () => {
    const catalog = parseCatalog(JSON.stringify(BUNDLED_CATALOG));
    const preset = catalog.presets!.find(p => p.id === 'agnes')!;
    const provider = buildUserProvider({ id: 'agnes-account', name: 'Agnes', runtimes:
      Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, {
        ...runtime, catalogPresetId: preset.id,
      }])) }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
    for (const agent of provider.agents) {
      expect(provider.models[agent]?.[0]).toMatchObject({
        contextWindow: 512000, maxOutput: 65536, supportsImageInput: true,
        selectedInterface: { api: agent === 'pi' ? 'openai-completions' : agent === 'codex' ? 'openai-responses' : 'anthropic-messages' },
      });
    }
    for (const contextWindow of [undefined, 510000]) {
      const saved = buildUserProvider({ id: 'old-agnes', name: 'Agnes', runtimes: { pi: {
        baseUrl: 'https://apihub.agnes-ai.com/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'agnes-3.0-flash', name: 'Agnes', defaultEnabled: false, ...(contextWindow ? { contextWindow } : {}) }],
      } } }, { modelRegistry: catalog.modelRegistry });
      expect(saved.models.pi?.[0]).toMatchObject({ contextWindow: contextWindow ?? 512000, defaultEnabled: false });
      expect(saved.routing.pi?.upstream).toBe('https://apihub.agnes-ai.com/v1');
    }
    for (const [selection, api] of [
      [{ interfaceId: 'auto' }, 'openai-completions'],
      [{ interfaceId: 'agnes-anthropic-messages' }, 'anthropic-messages'],
      [{ interfaceId: 'agnes-openai-responses' }, 'openai-responses'],
      [{ piApi: 'anthropic-messages' }, 'anthropic-messages'],
    ] as const) {
      const saved = buildUserProvider({ id: 'saved-agnes', name: 'Agnes', runtimes: { pi: {
        catalogPresetId: 'agnes', baseUrl: 'https://apihub.agnes-ai.com', wireProtocol: 'anthropic-messages',
        models: [{ id: 'agnes-3.0-flash', name: 'Agnes', ...selection }],
      } } }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
      expect(saved.models.pi?.[0]).toMatchObject({ api, selectedInterface: { api }, userModelConfig: selection });
    }
  });
  it.each([
    ['aliyun-model-studio-cn', 'https://dashscope.aliyuncs.com'],
    ['aliyun-model-studio-global', 'https://dashscope-intl.aliyuncs.com'],
  ])('selects the declared %s saved interfaces without changing user settings', (presetId, host) => {
    const provider = buildUserProvider({ id: 'studio', name: 'Studio', runtimes:
      Object.fromEntries(['claude-code', 'codex', 'pi'].map(agent => [agent, {
        baseUrl: `${host}/${agent === 'codex' ? 'compatible-mode/v1' : 'apps/anthropic'}`,
        wireProtocol: agent === 'codex' ? 'openai-chat' : 'anthropic-messages', catalogPresetId: presetId,
        models: [{ id: 'qwen3.7-flash', contextWindow: 64000, defaultEnabled: false }],
      }])) });
    for (const agent of provider.agents) {
      const api = agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
      expect(provider.models[agent]![0]).toMatchObject({
        api, contextWindow: 64000, defaultEnabled: false,
        selectedInterface: { profileId: `${presetId}-${api}`, route: {
          baseUrl: `${host}/${agent === 'codex' ? 'compatible-mode/v1' : 'apps/anthropic'}`,
        } },
      });
    }
  });
  it('declares the server zhipu-glm-cn Coding endpoint without redirecting public API connections', () => {
    const presetId = 'zhipu-glm-cn';
    const codingBase = 'https://open.bigmodel.cn/api/coding/paas/v4';
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === presetId)!;
    for (const [baseUrl, profileId] of [
      [codingBase, `${presetId}-coding-openai-completions`],
      [codingBase.replace('/coding/', '/'), `${presetId}-openai-completions`],
    ]) {
      const provider = buildUserProvider({ id: 'glm', name: 'GLM', runtimes: { codex: {
        ...preset.runtimes.codex!, baseUrl, catalogPresetId: presetId,
        models: [{ id: 'glm-5.3-flash', name: 'GLM', contextWindow: 64000, defaultEnabled: false }],
      } } }, { presets: BUNDLED_CATALOG.presets });
      expect(provider.models.codex![0]).toMatchObject({
        api: 'openai-completions', contextWindow: 64000, defaultEnabled: false,
        selectedInterface: { profileId, route: { baseUrl, wireProtocol: 'openai-chat' } },
      });
    }
  });
  it('moves saved zhipu-glm-global Codex connections to the official Responses endpoint', () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'zhipu-glm-global')!;
    for (const baseUrl of ['https://api.z.ai/api/coding/paas/v4', 'https://api.z.ai/api/paas/v4']) {
      const provider = buildUserProvider({ id: 'glm', name: 'GLM', runtimes: { codex: {
        ...preset.runtimes.codex!, baseUrl, catalogPresetId: 'zhipu-glm-global',
        models: [{ id: 'glm-5.3-flash', name: 'GLM', contextWindow: 64000, defaultEnabled: false }],
      } } }, { presets: BUNDLED_CATALOG.presets });
      expect(provider.models.codex![0]).toMatchObject({
        api: 'openai-responses', contextWindow: 64000, defaultEnabled: false,
        selectedInterface: { profileId: 'zhipu-glm-global-openai-responses',
          route: { baseUrl: 'https://api.z.ai/api/v1', wireProtocol: 'openai-responses' } },
      });
    }
  });
  it('imports OpenCode Go DeepSeek 4.1 Flash capabilities for every engine', () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'opencode-go')!;
    const provider = buildUserProvider({ id: 'go', name: 'Go', runtimes:
      Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, {
        ...runtime, catalogPresetId: preset.id, models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek' }],
      }])) }, { presets: BUNDLED_CATALOG.presets });
    for (const agent of provider.agents) {
      expect(provider.models[agent]?.[0]).toMatchObject({
        contextWindow: 1_000_000, maxOutput: 384_000, supportsImageInput: true,
        efforts: ['high', 'max'], defaultEffort: 'high', defaultEnabled: agent === 'pi',
      });
    }
  });
  it.each(BUNDLED_CATALOG.presets ?? [])('keeps $id HTTP APIs consistent with the actual routes after import', preset => {
    const provider = buildUserProvider({ id: 'audit', name: preset.id, runtimes:
      Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, {
        ...runtime, catalogPresetId: preset.id,
        models: runtime.models.map(({ defaultEnabled: _selection, ...model }) => model),
      }])) }, { presets: BUNDLED_CATALOG.presets });
    for (const agent of provider.agents) for (const model of provider.models[agent] ?? []) {
      const api = model.api ?? model.piApi;
      if (!api || !['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai', 'google-vertex', 'azure-openai-responses'].includes(api)) continue;
      if (model.route?.requestPath || provider.routing[agent]?.requestPath) continue;
      const expected = api === 'openai-completions' ? 'openai-chat'
        : api === 'azure-openai-responses' ? 'openai-responses'
        : api === 'google-vertex' ? 'google-generative-ai' : api;
      const actual = model.route?.wireProtocol ?? provider.routing[agent]?.wireProtocol
        ?? (agent === 'claude-code' ? 'anthropic-messages' : agent === 'codex' ? 'openai-responses' : 'openai-chat');
      expect(actual, `${preset.id}/${agent}/${model.id}`).toBe(expected);
    }
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('repairs saved Responses/Chat disagreement for %s without resetting user choices', agent => {
    const provider = buildUserProvider({ id: 'go', name: 'Go', runtimes: {
      [agent]: { catalogPresetId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat', models: [{
        id: 'grok-4.5', name: 'Grok', api: 'openai-responses', contextWindow: 64000,
        defaultEnabled: false, reasoning: true, reasoningEfforts: ['low', 'medium'], reasoningDefaultEffort: 'low',
        route: { baseUrl: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat' },
      }] },
    } });
    expect(provider.models[agent]?.[0]).toMatchObject({ api: 'openai-responses',
      route: { wireProtocol: 'openai-responses', baseUrl: 'https://opencode.ai/zen/go/v1' },
      contextWindow: 64000, defaultEnabled: false, defaultEffort: 'low' });
  });
  it.each([
    ['baseten', 'claude-code', 'https://inference.baseten.co/v1', 'https://inference.baseten.co', 'anthropic-messages'],
    ['groq', 'codex', 'https://api.groq.com/openai/v1', 'https://api.groq.com/openai/v1', 'openai-responses'],
    ['huggingface', 'codex', 'https://router.huggingface.co/v1', 'https://router.huggingface.co/v1', 'openai-responses'],
    ['lmstudio', 'codex', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:1234/v1', 'openai-responses'],
    ['litellm', 'claude-code', 'http://127.0.0.1:4000/v1', 'http://127.0.0.1:4000', 'anthropic-messages'],
    ['longcat', 'codex', 'https://api.longcat.chat/openai/v1', 'https://api.longcat.chat/openai/v1', 'openai-responses'],
  ] as const)('imports newly discovered %s models using the declared %s interface', (preset, agent, base, target, api) => {
    const provider = buildUserProvider({ id: 'account', name: 'Account', runtimes: {
      [agent]: { catalogPresetId: preset, baseUrl: base, wireProtocol: 'openai-chat', models: [{ id: 'new-model', name: 'New', contextWindow: 64000, defaultEnabled: false }] },
    } });
    expect(provider.models[agent]?.[0]).toMatchObject({ api, contextWindow: 64000, defaultEnabled: false, route: { baseUrl: target } });
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('repairs old OpenCode Go Chat imports for %s without enabling compatibility', agent => {
    const provider = buildUserProvider({ id: 'go', name: 'Go', runtimes: {
      [agent]: { catalogPresetId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat', models: [{ id: 'qwen3.7-plus', name: 'Qwen', api: 'openai-completions', defaultEnabled: false }] },
    } });
    expect(provider.models[agent]?.[0]).toMatchObject({ api: 'anthropic-messages', defaultEnabled: false, route: { baseUrl: 'https://opencode.ai/zen/go' } });
    expect(provider.models[agent]?.[0]?.contextWindow).toBeGreaterThan(0);
  });
  it('does not lend OpenCode Go model protocols to Zen or a user proxy', () => {
    const model = { id: 'minimax-m2.7', name: 'MiniMax', api: 'openai-completions' as const };
    expect(providerInterfaceModelRoute(model, 'pi', 'opencode', 'https://opencode.ai/zen/v1').api).toBe('openai-completions');
    expect(providerInterfaceModelRoute(model, 'pi', 'opencode-go', 'https://proxy.example/v1')).toBe(model);
    expect(providerInterfaceModelRoute(model, 'pi', 'opencode-go', 'https://opencode.ai/zen/v1')).toBe(model);
  });
});


describe('protocol and endpoint repair', () => {
  it.each(['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])('pairs the recommended Google %s API and URL for every harness', id => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!;
    const provider = buildUserProvider({ id: 'google-test', name: 'Google', runtimes:
      Object.fromEntries(Object.entries(preset.runtimes).map(([agent, rt]) => [agent, {
        ...rt, catalogPresetId: preset.id, models: [{ id, name: id }],
      }])) }, { presets: [preset] });
    for (const agent of provider.agents) {
      const model = provider.models[agent]![0];
      expect(model).toMatchObject({ api: 'google-generative-ai', defaultEnabled: agent === 'pi',
        route: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai' } });
      expect(model.userModelConfig).toEqual({ id, name: id });
      expect(model.contextWindow).toBeGreaterThan(0);
    }
  });
  it('repairs a stored official Google URL, but preserves custom hosts and request paths', () => {
    const model = { id: 'gemini', name: 'Gemini', api: 'google-generative-ai' as const,
      route: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat' as const } };
    expect(alignModelApiRoute(model, model.route.baseUrl).route).toEqual({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai' });
    const custom = { ...model, route: { ...model.route, baseUrl: 'https://proxy.example/v1beta/openai' } };
    expect(alignModelApiRoute(custom, custom.route.baseUrl).route?.baseUrl).toBe(custom.route.baseUrl);
    const path = { ...custom, route: { ...custom.route, requestPath: '/custom' } };
    expect(alignModelApiRoute(path, path.route.baseUrl)).toBe(path);
  });
  it('gives the LiteLLM Claude connection a Messages root before any model is selected', () => {
    expect(BUNDLED_CATALOG.presets!.find(p => p.id === 'litellm')!.runtimes['claude-code']).toMatchObject({
      baseUrl: 'http://127.0.0.1:4000', wireProtocol: 'anthropic-messages',
    });
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('keeps unknown Google models on the explicitly configured API for %s', agent => {
    const p = buildUserProvider({ id: 'private', name: 'Private', runtimes: {
      [agent]: { baseUrl: 'https://private.example/v1beta', wireProtocol: 'google-generative-ai', models: [{ id: 'new-deployment', name: 'New' }] },
    } });
    expect(p.models[agent]![0].api).toBe('google-generative-ai');
    expect(p.models[agent]![0].defaultEnabled).toBe(agent === 'pi');
  });
});


it('keeps a preset API reference with a declared custom request path', () => {
  const preset = { id: 'custom-path', name: 'Custom path', runtimes: { codex: {
    baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-chat' as const, requestPath: '/tenant/infer',
    models: [{ id: 'model', name: 'Model', api: 'openai-completions' as const }],
  } } };
  const raw = { id: 'account', name: 'Account', runtimes: { codex: {
    ...preset.runtimes.codex, catalogPresetId: preset.id, models: [{ id: 'model', name: 'Model' }],
  } } };
  const provider = buildUserProvider(raw, { presets: [preset] });
  expect(provider.models.codex![0].api).toBe('openai-completions');
  expect(provider.models.codex![0].route).toBeUndefined();
  expect(provider.models.codex![0].userModelConfig).toEqual(raw.runtimes.codex.models[0]);
  expect(provider.routing.codex!.requestPath).toBe('/tenant/infer');
});

describe('V6 remote interface bindings', () => {
  function connection(model: Record<string, unknown> = {}) {
    return { id: 'kimi-v6', name: 'Kimi', runtimes: { codex: {
      catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding/v1',
      wireProtocol: 'openai-chat' as const, models: [{ id: 'k3.1-pro', name: 'K3.1', ...model }],
    } } };
  }
  it('follows new defaults, keeps explicit selections and preserves the Coding limit', () => {
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    const options = { modelRegistry: registry, presets: BUNDLED_CATALOG.presets };
    const savedAutomatic = JSON.parse(JSON.stringify(connection()));
    const savedExplicit = JSON.parse(JSON.stringify(connection({ interfaceId: 'moonshot-kimi-code-openai-completions' })));
    const before = JSON.stringify({ savedAutomatic, savedExplicit });
    expect(buildUserProvider(savedExplicit, options).models.codex![0].api).toBe('openai-completions');
    const automatic = buildUserProvider(savedAutomatic, options).models.codex![0];
    expect(automatic).toMatchObject({ api: 'openai-responses', contextWindow: 262144, maxOutput: 262144 });
    expect(automatic.availableInterfaces).toHaveLength(3);
    expect(automatic.userModelConfig).not.toHaveProperty('api');
    const route = registry.models.flatMap(e => e.routes).find(r => r.providerId === 'moonshot-kimi-code' && r.modelId === 'k3.1-pro')!;
    route.preferredInterfaces!.codex = ['moonshot-kimi-code-anthropic-messages'];
    expect(buildUserProvider(savedAutomatic, options).models.codex![0].api).toBe('anthropic-messages');
    expect(buildUserProvider(savedExplicit, options).models.codex![0].api).toBe('openai-completions');
    expect(JSON.stringify({ savedAutomatic, savedExplicit })).toBe(before);
    expect(buildUserProvider(connection({ interfaceId: 'moonshot-kimi-code-openai-completions' }), options).models.codex![0].api).toBe('openai-completions');
    expect(buildUserProvider(connection({ route: { baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat' } }), options).models.codex![0].api).toBe('openai-completions');
    expect(buildUserProvider(connection({ api: 'openai-completions', contextWindow: 64000 }), options).models.codex![0])
      .toMatchObject({ api: 'openai-completions', contextWindow: 64000 });
  });
  it('excludes unknown required behavior and keeps another supported binding', () => {
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    registry.interfaceProfiles!.find(p => p.id === 'moonshot-kimi-code-openai-responses')!.requires = ['future-adapter-v99'];
    const model = buildUserProvider(connection(), { modelRegistry: registry, presets: BUNDLED_CATALOG.presets }).models.codex![0];
    expect(model.api).toBe('openai-completions');
    expect(model.availableInterfaces?.some(p => p.api === 'openai-responses')).toBe(false);
  });
  it('does not redirect a custom endpoint or request path using an official profile', () => {
    const input = connection();
    input.runtimes.codex.baseUrl = 'https://my-relay.example/coding/v1';
    expect(buildUserProvider(input, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.codex![0].selectedInterface).toBeUndefined();
    const custom = connection({ route: { baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat', requestPath: '/private/chat' } });
    expect(buildUserProvider(custom).models.codex![0].route?.requestPath).toBe('/private/chat');
  });
});

it('checks declarations once per call and sees in-place route changes', () => {
  const profile = BUNDLED_CATALOG.modelRegistry!.interfaceProfiles![0];
  const model = { id: 'local', name: 'Local' };
  const route = { providerId: profile.providerId, modelId: model.id, agents: [], interfaces: [] };
  let reads = 0;
  const routes = [route];
  const entry = { id: 'entry', name: 'Entry', get routes() { reads += 1; return routes; } };
  const registry = { ...BUNDLED_CATALOG.modelRegistry!, models: [entry], interfaceProfiles: [{ ...profile, retired: true }] };
  const resolve = () => providerInterfaceModelRoute(model, 'pi', profile.providerId, profile.baseUrl, false, registry);
  expect(resolve()).toMatchObject({ interfaceUnavailable: true });
  expect(reads).toBe(1);
  routes.pop();
  expect(resolve()).toBe(model);
  routes.length = 1;
  expect(resolve()).toBe(model);
  routes.push(route);
  expect(resolve()).toMatchObject({ interfaceUnavailable: true });
});

it('normalizes Google origins with case, whitespace and percent escapes only after URL parsing', () => {
  const target = 'https://generativelanguage.googleapis.com/v1/openai?q=1';
  for (const input of [' HTTPS://GENERATIVELANGUAGE.GOOGLEAPIS.COM/v1/?q=1', 'https://generativelanguage.%67oogleapis.com/v1?q=1']) {
    expect(providerBaseUrlForApi(input, 'openai-completions')).toBe(target);
  }
  for (const input of ['invalid', 'https://example.org/v1/', 'https://generativelanguage.googleapis.com.invalid/v1']) {
    expect(providerBaseUrlForApi(input, 'openai-completions')).toBe(input);
  }
});

describe('dated snapshot interface inheritance', () => {
  it.each(['aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn'] as const)(
    'routes %s deepseek-v4.1-flash-1214 to OpenAI Chat on Claude Code while keeping pinned choices',
    presetId => {
      const preset = BUNDLED_CATALOG.presets!.find(p => p.id === presetId)!;
      const autoProvider = buildUserProvider({
        id: presetId,
        name: preset.name,
        runtimes: {
          'claude-code': {
            ...preset.runtimes['claude-code']!,
            catalogPresetId: presetId,
            models: [{ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214' }],
          },
        },
      }, { presets: BUNDLED_CATALOG.presets });
      expect(autoProvider.models['claude-code']?.[0]).toMatchObject({
        id: 'deepseek-v4.1-flash-1214',
        api: 'openai-completions',
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        route: {
          baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          wireProtocol: 'openai-chat',
        },
        selectedInterface: {
          profileId: `${presetId}-openai-completions`,
          wireModelId: 'deepseek-v4.1-flash-1214',
          preferred: true,
        },
      });

      const pinnedProvider = buildUserProvider({
        id: `${presetId}-pinned`,
        name: preset.name,
        runtimes: {
          'claude-code': {
            ...preset.runtimes['claude-code']!,
            catalogPresetId: presetId,
            models: [{
              id: 'deepseek-v4.1-flash-1214',
              name: 'DeepSeek V4.1 Flash 1214',
              interfaceId: `${presetId}-anthropic-messages`,
            }],
          },
        },
      }, { presets: BUNDLED_CATALOG.presets });
      expect(pinnedProvider.models['claude-code']?.[0]).toMatchObject({
        id: 'deepseek-v4.1-flash-1214',
        api: 'anthropic-messages',
        route: {
          baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
          wireProtocol: 'anthropic-messages',
        },
        selectedInterface: {
          profileId: `${presetId}-anthropic-messages`,
          wireModelId: 'deepseek-v4.1-flash-1214',
        },
      });
    },
  );

  it('uses a remaining declared interface when the registry retires the preferred snapshot profile', () => {
    const presetId = 'aliyun-bailian-token-plan-cn';
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    const chat = registry.interfaceProfiles!.find(profile => profile.id === `${presetId}-openai-completions`)!;
    chat.retired = true;
    const id = 'deepseek-v4.1-flash-1214';
    const provider = buildUserProvider({
      id: presetId,
      name: 'Bailian',
      runtimes: {
        'claude-code': {
          catalogPresetId: presetId,
          baseUrl: chat.baseUrl,
          wireProtocol: 'openai-chat',
          models: [{ id, name: id, interfaceId: 'auto' }],
        },
      },
    }, { modelRegistry: registry, presets: BUNDLED_CATALOG.presets });
    expect(provider.models['claude-code']![0]).toMatchObject({
      api: 'anthropic-messages',
      selectedInterface: { profileId: `${presetId}-anthropic-messages`, wireModelId: id, preferred: false },
    });
  });

  it('does not inherit retired routes, wireModelId rewrites, or modelIds-restricted profiles for dated snapshots', () => {
    const baseRegistry: ModelRegistry = {
      schemaVersion: 6,
      updatedAt: '2026-12-22T00:00:00Z',
      interfaceProfiles: [
        {
          id: 'demo-chat',
          providerId: 'demo',
          api: 'openai-completions',
          baseUrl: 'https://demo.example/v1',
          inputBaseUrls: ['https://demo.example/v1'],
          defaultFor: ['claude-code'],
        },
        {
          id: 'demo-responses',
          providerId: 'demo',
          api: 'openai-responses',
          baseUrl: 'https://demo.example/responses',
          inputBaseUrls: ['https://demo.example/v1'],
        },
        {
          id: 'demo-restricted',
          providerId: 'demo',
          api: 'openai-responses',
          baseUrl: 'https://demo.example/restricted',
          inputBaseUrls: ['https://demo.example/v1'],
          modelIds: ['alpha-1'],
        },
      ],
      models: [
        {
          id: 'retired-alpha',
          name: 'Retired Alpha',
          status: 'retired',
          routes: [{
            providerId: 'demo',
            modelId: 'retired-1',
            agents: ['claude-code'],
            interfaces: [{ profileId: 'demo-responses' }],
            preferredInterfaces: { 'claude-code': ['demo-responses'] },
          }],
        },
        {
          id: 'aliased-alpha',
          name: 'Aliased Alpha',
          routes: [{
            providerId: 'demo',
            modelId: 'aliased-1',
            agents: ['claude-code'],
            interfaces: [{ profileId: 'demo-responses', wireModelId: 'aliased-upstream' }],
            preferredInterfaces: { 'claude-code': ['demo-responses'] },
          }],
        },
        {
          id: 'restricted-alpha',
          name: 'Restricted Alpha',
          routes: [{
            providerId: 'demo',
            modelId: 'alpha-1',
            agents: ['claude-code'],
            interfaces: [{ profileId: 'demo-restricted' }],
            preferredInterfaces: { 'claude-code': ['demo-restricted'] },
          }],
        },
      ],
    };
    const retired = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'retired-1-1214', name: 'Retired Snapshot' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      baseRegistry,
    );
    expect(retired.selectedInterface?.profileId).toBe('demo-chat');

    const aliased = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'aliased-1-1214', name: 'Aliased Snapshot' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      baseRegistry,
    );
    expect(aliased.selectedInterface).toMatchObject({
      profileId: 'demo-chat',
      wireModelId: 'aliased-1-1214',
    });

    const restricted = availableModelInterfaces(
      baseRegistry,
      'demo',
      'alpha-1-1214',
      'https://demo.example/v1',
      'claude-code',
    );
    expect(restricted.map(choice => choice.profileId)).toEqual(['demo-chat', 'demo-responses']);

    const restrictedRoute = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'alpha-1-1214', name: 'Restricted Snapshot' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      baseRegistry,
    );
    expect(restrictedRoute.interfaceUnavailable).toBeUndefined();
    expect(restrictedRoute.selectedInterface).toMatchObject({
      profileId: 'demo-chat',
      wireModelId: 'alpha-1-1214',
    });
  });

  it('respects published modelIdentity exact IDs before inheriting dated snapshot routes', () => {
    const baseRegistry: ModelRegistry = {
      schemaVersion: 6,
      updatedAt: '2026-12-22T00:00:00Z',
      interfaceProfiles: [
        {
          id: 'demo-chat',
          providerId: 'demo',
          api: 'openai-completions',
          baseUrl: 'https://demo.example/v1',
          inputBaseUrls: ['https://demo.example/v1'],
          defaultFor: ['claude-code'],
        },
        {
          id: 'demo-responses',
          providerId: 'demo',
          api: 'openai-responses',
          baseUrl: 'https://demo.example/responses',
          inputBaseUrls: ['https://demo.example/v1'],
        },
        {
          id: 'demo-anthropic',
          providerId: 'demo',
          api: 'anthropic-messages',
          baseUrl: 'https://demo.example/anthropic',
          inputBaseUrls: ['https://demo.example/v1'],
        },
      ],
      models: [
        {
          id: 'private-1',
          name: 'Private 1',
          routes: [{
            providerId: 'demo',
            modelId: 'private-1',
            agents: ['claude-code'],
            interfaces: [{ profileId: 'demo-responses' }],
            preferredInterfaces: { 'claude-code': ['demo-responses'] },
          }],
        },
      ],
    };

    const exactIdentityRegistry: ModelRegistry = {
      ...baseRegistry,
      modelIdentity: {
        families: [{ id: 'private', label: 'Private', ids: ['private-1-1214'] }],
      },
    };

    const inheritedWithoutExactRule = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'private-1-1214', name: 'Private 1214' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      baseRegistry,
    );
    expect(inheritedWithoutExactRule.selectedInterface).toMatchObject({
      profileId: 'demo-responses',
      wireModelId: 'private-1-1214',
    });

    const exactModelRoute = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'private-1-1214', name: 'Private 1214' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      exactIdentityRegistry,
    );
    expect(exactModelRoute.selectedInterface).toMatchObject({
      profileId: 'demo-chat',
      wireModelId: 'private-1-1214',
    });
    expect(
      availableModelInterfaces(
        exactIdentityRegistry,
        'demo',
        'private-1-1214',
        'https://demo.example/v1',
        'claude-code',
      ).map(choice => choice.profileId),
    ).toEqual(['demo-chat', 'demo-responses', 'demo-anthropic']);

    const snapshotOfExactWithOwnRoute: ModelRegistry = {
      ...exactIdentityRegistry,
      models: [
        ...exactIdentityRegistry.models,
        {
          id: 'private-1-1214',
          name: 'Private 1 1214',
          routes: [{
            providerId: 'demo',
            modelId: 'private-1-1214',
            agents: ['claude-code'],
            interfaces: [{ profileId: 'demo-anthropic' }],
            preferredInterfaces: { 'claude-code': ['demo-anthropic'] },
          }],
        },
      ],
    };
    const exactSnapshotRoute = providerInterfaceModelRoute<ProviderRuntimeModelConfig>(
      { id: 'private-1-1214-20260101', name: 'Private 1214 Snapshot' },
      'claude-code',
      'demo',
      'https://demo.example/v1',
      false,
      snapshotOfExactWithOwnRoute,
    );
    expect(exactSnapshotRoute.selectedInterface).toMatchObject({
      profileId: 'demo-anthropic',
      wireModelId: 'private-1-1214-20260101',
    });
  });
});
