import { mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { describe, expect, it } from "vitest";
import {
  providerCatalogForPi,
  providerModelRecord,
  providerModelsForRoute,
} from "../providerModelCatalog.js";
import { buildUserProvider } from "../user-provider.js";
import { BUNDLED_CATALOG } from '../builtin.js';
import { modelProtocolComparison } from '../modelProtocol.js';

describe("standard provider catalog", () => {
  it('hides retired MiMo China API candidates while preserving exact metadata lookup', () => {
    const upstream = 'https://api.xiaomimimo.com/v1';
    const candidates = providerModelsForRoute(upstream, 'openai-chat');
    expect(candidates.map(row => row.id)).not.toContain('mimo-v2.5');
    expect(candidates.map(row => row.id)).not.toContain('mimo-v2.5-pro');
    expect(providerModelRecord('mimo-v2.5', upstream, 'openai-chat')).toMatchObject({
      contextWindow: 1_048_576,
      execution: { pi: { compat: { requiresReasoningContentOnAssistantMessages: true } } },
    });
  });

  it('hides the retired NVIDIA NIM model from route candidates but preserves its exact metadata', () => {
    const upstream = 'https://integrate.api.nvidia.com/v1';
    const modelId = 'deepseek-ai/deepseek-v4.1-flash';
    const candidates = providerModelsForRoute(upstream);
    expect(candidates.map(row => row.id)).not.toContain(modelId);
    expect(candidates.map(row => row.id)).toContain('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(providerModelRecord(modelId, upstream)).toMatchObject({
      id: modelId,
      name: 'DeepSeek V4.1 Flash',
      upstream,
      contextWindow: 1_000_000,
      maxOutput: 384_000,
      modalities: { input: ['text', 'image'], output: ['text'] },
      supportsImageInput: true,
      reasoning: true,
      efforts: ['high', 'max'],
      execution: { pi: { api: 'openai-completions', headers: { 'NVCF-POLL-SECONDS': '3600' } } },
    });
    expect(providerModelsForRoute('https://opencode.ai/zen/go/v1').map(row => row.id))
      .toContain('deepseek-v4.1-flash');
  });

  it('excludes OpenRouter batch-only models from route and bundled preset candidates while preserving metadata lookup', () => {
    const upstream = 'https://openrouter.ai/api/v1';
    const sampleBatchIds = [
      'google/gemini-4-neon:batch',
      'anthropic/claude-fable-5.2:batch',
      'openai/gpt-6.1-terra-pro:batch',
    ];
    for (const protocol of [undefined, 'openai-chat', 'openai-responses'] as const) {
      const candidates = providerModelsForRoute(upstream, protocol);
      expect(candidates.some(row => /:batch$/i.test(row.id))).toBe(false);
    }
    const openRouterPreset = BUNDLED_CATALOG.presets!.find(preset => preset.id === 'openrouter')!;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const ids = openRouterPreset.runtimes[agent]!.models.map(model => model.id);
      expect(ids.some(id => /:batch$/i.test(id))).toBe(false);
      expect(ids).toContain('google/gemini-helium');
    }
    for (const id of sampleBatchIds) {
      expect(providerModelRecord(id, upstream, 'openai-chat')).toMatchObject({ id, upstream });
      expect(providerCatalogForPi().providers.openrouter.some(row => row.id === id)).toBe(true);
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('routes newly discovered Copilot Responses models in %s', agent => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const ids = ['gpt-6.2-sol', 'future-with-override', 'undeclared', 'claude-fable-5'];
    const data = ids.map((id, index) => ({ id, supported_endpoints: index === 2 ? [] : ['/responses'] }));
    const models = parseModelsListResponse({ data }, baseUrl + '/models')!;
    const configured = models.map(model => model.id === 'future-with-override'
      ? { ...model, api: 'openai-completions' as const } : model);
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', models: configured },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(provider.models[agent]?.map(model => model.route?.wireProtocol ?? 'anthropic-messages'))
      .toEqual(['openai-responses', 'openai-chat', 'anthropic-messages', 'anthropic-messages']);
    expect(provider.models[agent]?.[0].api).toBe('openai-responses');
    expect(provider.models[agent]?.[0].userModelConfig).toEqual(configured[0]);
    expect(parseModelsListResponse({ data }, 'https://relay.example/models')?.[0].discoveredMetadata?.nativeApi)
      .toBeUndefined();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('routes newly refreshed Copilot models by their sole endpoint in %s', agent => {
    const baseUrl = 'https://api.business.githubcopilot.com';
    const data = [
      { id: 'future-chat-only', supported_endpoints: ['/chat/completions'] },
      { id: 'future-messages-only', supported_endpoints: ['/v1/messages'] },
    ];
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data }, baseUrl + '/models')!);
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'openai-responses', catalogPresetId: 'github-copilot', models },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(provider.models[agent]?.map(model => model.route?.wireProtocol))
      .toEqual(['openai-chat', 'anthropic-messages']);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('routes Copilot Azure OpenAI chat models without endpoint lists in %s', agent => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const data = ['gpt-4o', 'gpt-4.1-2025-04-14', 'gpt-3.5-turbo-0613'].map(id => ({
      id, vendor: 'Azure OpenAI', capabilities: { type: 'chat' },
    }));
    const existing = [{ id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'gpt-3.5-turbo-0613', name: 'Manual', api: 'anthropic-messages' as const }];
    const models = mergeDiscoveredRuntimeModels(existing, parseModelsListResponse({ data }, baseUrl + '/models')!);
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', models },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const routes = Object.fromEntries(provider.models[agent]!.map(model =>
      [model.id, model.route?.wireProtocol ?? 'anthropic-messages']));
    expect(routes).toEqual({
      'gpt-4o': 'openai-chat', 'gpt-4.1-2025-04-14': 'openai-chat', 'gpt-3.5-turbo-0613': 'anthropic-messages',
    });
  });

  it('limits the Copilot chat fallback to missing endpoints and respects declared protocols', () => {
    const url = 'https://api.business.githubcopilot.com/models';
    const api = (fields: object, source = url) => parseModelsListResponse({ data: [{
      id: 'gpt-4o', vendor: 'Azure OpenAI', capabilities: { type: 'chat' }, ...fields,
    }] }, source)?.[0].discoveredMetadata?.nativeApi;
    expect(api({})).toBe('openai-completions');
    expect(api({ supported_endpoints: ['/responses'] })).toBe('openai-responses');
    expect(api({ supported_endpoints: ['/v1/messages'] })).toBe('anthropic-messages');
    expect(api({ supported_endpoints: [] })).toBeNull();
    expect(api({ supported_endpoints: null })).toBeUndefined();
    expect(api({ native_api: 'openai-responses' })).toBe('openai-responses');
    expect(api({ capabilities: { type: 'embeddings' } })).toBeUndefined();
    expect(api({ vendor: 'Anthropic' })).toBeUndefined();
    expect(api({}, 'https://relay.example/models')).toBeUndefined();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves a declared Copilot protocol across sparse refreshes in %s', agent => {
    const baseUrl = 'https://api.business.githubcopilot.com';
    const discover = (fields: object) => parseModelsListResponse({ data: [{
      id: 'future-chat', vendor: 'Azure OpenAI', capabilities: { type: 'chat' }, ...fields,
    }] }, baseUrl + '/models')!;
    const saved = mergeDiscoveredRuntimeModels([], discover({ supported_endpoints: ['/responses'] }));
    const models = mergeDiscoveredRuntimeModels(saved, structuredClone(discover({ context_window: 64000 })));
    expect(models[0].discoveredMetadata).toMatchObject({ nativeApi: 'openai-responses', contextWindow: 64000 });
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', models },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(provider.models[agent]?.[0].route?.wireProtocol).toBe('openai-responses');
  });

  it('keeps explicit Copilot updates and withdrawals authoritative over chat inference', () => {
    const discover = (fields: object) => parseModelsListResponse({ data: [{
      id: 'future-chat', vendor: 'Azure OpenAI', capabilities: { type: 'chat' }, ...fields,
    }] }, 'https://api.githubcopilot.com/models')!;
    const saved = mergeDiscoveredRuntimeModels([], discover({ supported_endpoints: ['/v1/messages'] }));
    const sparse = mergeDiscoveredRuntimeModels(saved, discover({}));
    expect(sparse[0].discoveredMetadata?.nativeApi).toBe('anthropic-messages');
    for (const fields of [{ supported_endpoints: ['/chat/completions'] },
      { native_api: 'openai-completions' }, { nativeApi: 'openai-completions' }]) {
      expect(mergeDiscoveredRuntimeModels(sparse, discover(fields))[0].discoveredMetadata?.nativeApi)
        .toBe('openai-completions');
    }
    const withdrawn = mergeDiscoveredRuntimeModels(sparse, discover({ supported_endpoints: [] }));
    expect(mergeDiscoveredRuntimeModels(withdrawn, discover({}))[0].discoveredMetadata?.nativeApi).toBeNull();
  });

  it('clears a withdrawn Copilot Responses declaration on refresh', () => {
    const url = 'https://api.business.githubcopilot.com/models';
    const discover = (fields: object) => parseModelsListResponse({ data: [{ id: 'new-model', ...fields }] }, url)!;
    const first = mergeDiscoveredRuntimeModels([], discover({ supported_endpoints: ['/responses'] }));
    const sparse = mergeDiscoveredRuntimeModels(first, discover({}));
    expect(sparse[0].discoveredMetadata?.nativeApi).toBe('openai-responses');
    const updated = mergeDiscoveredRuntimeModels(sparse, discover({ supported_endpoints: ['/chat/completions'] }));
    expect(updated[0].discoveredMetadata?.nativeApi).toBe('openai-completions');
    const withdrawn = mergeDiscoveredRuntimeModels(updated, discover({ supported_endpoints: [] }));
    expect(withdrawn[0].discoveredMetadata?.nativeApi).toBeNull();
  });

  it.each([
    ['business', ''], ['enterprise', ''], ['business', '/v1'], ['enterprise', '/v1/'], ['individual', '/v1'],
    ['', ''], ['', '/v1'], ['BUSINESS', ''], ['Enterprise', ':443/v1/'],
  ])('keeps Carbon on the configured %s account at %s', (account, path) => {
    const root = account ? `https://api.${account}.githubcopilot.com` : 'https://api.githubcopilot.com';
    const upstream = root + path;
    expect(providerModelRecord('gemini-4-carbon', upstream, 'openai-chat')).toMatchObject({
      upstream, execution: { pi: { headers: { 'Copilot-Integration-Id': 'vscode-chat' },
        compat: { supportsReasoningEffort: true } } },
    });
    expect(providerModelRecord('gemini-4-carbon', root + '.example.org' + path)).toBeUndefined();
    const chatModels = providerModelsForRoute(upstream, 'openai-chat');
    expect(chatModels.filter(row => row.id === 'gemini-4-carbon')).toEqual([
      providerModelRecord('gemini-4-carbon', upstream, 'openai-chat'),
    ]);
    expect(chatModels.every(row => row.execution.pi.api === 'openai-completions')).toBe(true);
    expect(providerModelsForRoute(root + '.example.org' + path)).toEqual([]);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('routes ID-only Copilot Carbon through Chat in %s', agent => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const models = ['gemini-4-carbon', 'gemini-4-argon', 'gpt-6-astra', 'claude-fable-5'].map(id => ({ id, name: id }));
    const provider = buildUserProvider({ id: 'copilot-carbon', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', models },
    } }, { presets: BUNDLED_CATALOG.presets });
    expect(provider.models[agent]?.map(model => model.api)).toEqual([
      'openai-completions', 'openai-completions', 'openai-responses', 'anthropic-messages',
    ]);
    expect(provider.models[agent]?.[0]).toMatchObject({
      route: { baseUrl, wireProtocol: 'openai-chat' }, userModelConfig: models[0],
    });
    expect(provider.models[agent]?.[0].userModelConfig).not.toHaveProperty('api');
    expect(provider.routing[agent]?.wireProtocol ?? 'anthropic-messages').toBe('anthropic-messages');
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves explicit Carbon routes and custom endpoints in %s', agent => {
    for (const [baseUrl, override, requestPath] of [
      ['https://api.individual.githubcopilot.com', { api: 'anthropic-messages' as const }, undefined],
      ['https://api.individual.githubcopilot.com', { route: {
        baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'anthropic-messages' as const,
      } }, undefined],
      ['https://proxy.example', {}, undefined],
      ['https://api.individual.githubcopilot.com', {}, '/custom/messages'],
    ] as const) {
      const provider = buildUserProvider({ id: 'copilot-carbon', name: 'Copilot', runtimes: {
        [agent]: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', requestPath,
          models: [{ id: 'gemini-4-carbon', name: 'Carbon', ...override }] },
      } }, { presets: BUNDLED_CATALOG.presets });
      const model = provider.models[agent]![0];
      expect(model.api ?? model.piApi ?? provider.routing[agent]?.wireProtocol ?? 'anthropic-messages').toBe('anthropic-messages');
      expect(model.route?.baseUrl ?? provider.routing[agent]?.upstream).toBe(baseUrl);
      expect(model.userModelConfig).toMatchObject(override);
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('routes Copilot Astra through Responses in %s', agent => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const models = ['gpt-6-astra', 'gpt-5.5', 'kimi-k3'].map(id => ({ id, name: id }));
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      [agent]: { baseUrl, wireProtocol: 'openai-chat', models },
    } });
    expect(provider.models[agent]?.map(model => model.api)).toEqual([
      'openai-responses', 'openai-responses', 'openai-completions',
    ]);
    expect(provider.models[agent]?.[0]).toMatchObject({
      route: { baseUrl, wireProtocol: 'openai-responses' },
      reasoningRequired: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      ...(agent === 'pi' ? { piApi: 'openai-responses' } : {}),
      userModelConfig: models[0],
    });
    expect(provider.models[agent]?.[0].userModelConfig).not.toHaveProperty('api');
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'github-copilot')!;
    const presetProvider = buildUserProvider({ id: 'copilot-preset', name: 'Copilot', runtimes: preset.runtimes });
    expect(presetProvider.models[agent]?.find(model => model.id === 'gpt-6-astra')).toMatchObject({
      api: 'openai-responses', route: { baseUrl, wireProtocol: 'openai-responses' },
      reasoningRequired: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves custom Copilot transport choices in %s', agent => {
    for (const [baseUrl, override] of [
      ['https://proxy.example/v1', {}],
      ['https://api.individual.githubcopilot.com', { api: 'openai-completions' as const }],
      ['https://api.individual.githubcopilot.com', { route: {
        baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'openai-chat' as const,
      } }],
    ] as const) {
      const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
        [agent]: { baseUrl, wireProtocol: 'openai-chat', catalogPresetId: 'github-copilot',
          models: [{ id: 'gpt-6-astra', name: 'Astra', ...override }] },
      } });
      const model = provider.models[agent]![0];
      expect(model.api ?? model.piApi ?? provider.routing[agent]!.wireProtocol).not.toBe('openai-responses');
      expect(model.route?.baseUrl ?? provider.routing[agent]!.upstream).toBe(baseUrl);
      expect(model.userModelConfig).toMatchObject(override);
    }
  });

  it('carries Cindy canonical model declarations into imported connection details', () => {
    const provider = buildUserProvider({ id: 'my-router', name: 'Router', runtimes: {
      pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek' }] },
    } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const model = provider.models.pi![0];
    expect(model.nativeApi).toBe('openai-completions');
    expect(modelProtocolComparison(provider, { pi: model }).forAgent('pi')?.mode).toBe('matching');
  });
  it("shares a concrete OpenRouter model across all three harnesses without a Registry entry", () => {
    const runtime = {
      baseUrl: "https://openrouter.ai/api/v1",
      wireProtocol: "openai-chat" as const,
      models: [{ id: "aion-labs/aion-3.0-mini", name: "Aion" }],
    };
    const provider = buildUserProvider({
      id: "my-router",
      name: "Router",
      runtimes: {
        pi: runtime,
        codex: runtime,
        "claude-code": runtime,
      },
    });
    for (const agent of ["pi", "codex", "claude-code"] as const) {
      expect(provider.models[agent]?.[0]).toMatchObject({
        contextWindow: 131072,
        maxOutput: 32768,
        supportsImageInput: false,
        cost: { input: 0.7, output: 1.4 },
      });
      expect(provider.models[agent]?.[0]?.efforts.length).toBeGreaterThan(0);
    }
  });

  it("preserves discoveries and user settings above imported defaults", () => {
    const provider = buildUserProvider({
      id: "router",
      name: "Router",
      runtimes: {
        pi: {
          baseUrl: "https://openrouter.ai/api/v1",
          wireProtocol: "openai-chat",
          models: [
            {
              id: "aion-labs/aion-3.0-mini",
              name: "Aion",
              contextWindow: 64000,
              discoveredMetadata: {
                contextWindow: 128000,
                maxOutputTokens: 16000,
              },
              discoveredCost: { input: 0.5 },
              defaultEnabled: false,
            },
          ],
        },
      },
    });
    expect(provider.models.pi?.[0]).toMatchObject({
      contextWindow: 64000,
      maxOutput: 16000,
      cost: { input: 0.5 },
      defaultEnabled: false,
    });
  });

  it("does not lend pricing or protocol across an altered endpoint or protocol", () => {
    expect(
      providerModelRecord(
        "aion-labs/aion-3.0-mini",
        "https://proxy.example/v1",
        "openai-chat",
      ),
    ).toBeUndefined();
    expect(
      providerModelRecord(
        "aion-labs/aion-3.0-mini",
        "https://openrouter.ai/api/v1",
        "openai-responses",
      ),
    ).toBeUndefined();
  });

  it("preserves native Pi compatibility when adapting the standard record back to Pi", () => {
    expect(
      providerCatalogForPi().providers.openrouter?.find(
        (m) => m.id === "aion-labs/aion-3.0-mini",
      ),
    ).toMatchObject({
      api: "openai-completions",
      input: ["text"],
      maxTokens: 32768,
      thinkingLevelMap: { off: null },
      compat: { thinkingFormat: "openrouter" },
    });
  });
});

it("does not assume pricing units on another compatible endpoint", async () => {
  const { parseModelsListResponse } = await import("../modelDiscovery.js");
  const payload = { data: [{ id: "unknown", pricing: { prompt: "2" } }] };
  expect(
    parseModelsListResponse(payload, "https://proxy.example/v1/models")?.[0]
      ?.discoveredCost,
  ).toBeUndefined();
  expect(
    parseModelsListResponse(payload, "invalid")?.[0]?.discoveredCost,
  ).toBeUndefined();
});

it('does not borrow Chat defaults for an explicitly different Pi model API', () => {
  const provider = buildUserProvider({ id: 'router', name: 'Router', runtimes: { pi: {
    baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat',
    models: [{ id: 'aion-labs/aion-3.0-mini', name: 'Aion', piApi: 'google-generative-ai' }],
  } } });
  expect(provider.models.pi?.[0]?.cost).toBeUndefined();
});

it('keeps generated defaults consistent with Cindy model preferences', async () => {
  const { PROVIDER_MODEL_CATALOG } = await import('../providerModelCatalog.js');
  const { defaultEffortForCapabilities } = await import('../effortResolution.js');
  for (const model of Object.values(PROVIDER_MODEL_CATALOG.providers).flat()) {
    const expected = model.reasoning === undefined ? undefined
      : model.id === 'kimi-for-coding' && model.upstream === 'https://api.kimi.com/coding'
      ? 'max' : model.id === 'grok-4.7' && model.upstream === 'https://api.x.ai/v1'
        ? 'high' : defaultEffortForCapabilities(model.efforts ?? []);
    expect(model.defaultEffort, model.id).toBe(expected);
  }
});

it.each([
  ['https://opencode.ai/zen/v1', 'gpt-6-astra', 'openai-responses', true],
  ['https://opencode.ai/zen/v1', 'gemini-3.8-flash', 'google-generative-ai', true],
  ['https://opencode.ai/zen/go/v1', 'gpt-5.6-luna', 'openai-responses', true],
  ['https://opencode.ai/zen/go/v1', 'deepseek-v4-flash', 'openai-completions', false],
  ['https://opencode.ai/zen/go/v1', 'deepseek-v4-flash-vision-exp', 'openai-completions', true],
] as const)('imports %s %s with its own protocol and image capability', (baseUrl, id, api, image) => {
  for (const piApi of [undefined, api]) {
    const provider = buildUserProvider({ id: 'custom-code', name: 'OpenCode', runtimes: {
      pi: { baseUrl, wireProtocol: 'openai-chat', models: [{ id, name: id, ...(piApi ? { piApi } : {}) }] },
    } });
    expect(provider.models.pi?.[0]).toMatchObject({ piApi: api, supportsImageInput: image });
    expect(provider.models.pi?.[0]?.userModelConfig?.piApi).toBe(piApi);
    expect(provider.models.pi?.[0]?.maxOutput).toBeGreaterThan(0);
    expect(provider.models.pi?.[0]?.cost).toBeDefined();
  }
});
