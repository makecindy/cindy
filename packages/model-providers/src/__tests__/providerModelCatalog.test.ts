import { mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { describe, expect, it } from "vitest";
import {
  providerCatalogForPi,
  providerModelAdapterId,
  providerModelGenerationRecord,
  providerModelRecord,
  providerModelsForRoute,
} from "../providerModelCatalog.js";
import { buildUserProvider } from "../user-provider.js";
import { BUNDLED_CATALOG } from '../builtin.js';
import { modelProtocolComparison } from '../modelProtocol.js';

describe("standard provider catalog", () => {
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

  it('updates, preserves or clears Copilot API declarations on refresh', () => {
    const url = 'https://api.business.githubcopilot.com/models';
    const discover = (fields: object) => parseModelsListResponse({ data: [{ id: 'new-model', ...fields }] }, url)!;
    const first = mergeDiscoveredRuntimeModels([], discover({ supported_endpoints: ['/responses'] }));
    for (const [fields, expected] of [
      [{}, 'openai-responses'],
      [{ supported_endpoints: '/messages' }, 'openai-responses'],
      [{ supported_endpoints: ['/chat/completions'] }, 'openai-completions'],
      [{ supported_endpoints: ['/v1/messages'] }, 'anthropic-messages'],
      [{ supported_endpoints: ['/messages'] }, 'anthropic-messages'],
      [{ supported_endpoints: [] }, null],
      [{ supported_endpoints: ['/embeddings'] }, null],
    ] as const) {
      const updated = mergeDiscoveredRuntimeModels(first, discover(fields));
      expect(updated[0].discoveredMetadata?.nativeApi, JSON.stringify(fields)).toBe(expected);
    }
  });

  // #14313, unit: Responses coverage misses fresh Chat/Messages IDs and saved account
  // roots. Project discovered models through the same catalog used by all engines.
  it.each(['claude-code', 'codex', 'pi'] as const)('routes the advertised Copilot endpoints in %s', agent => {
    for (const host of ['api.business', 'api.enterprise', 'api']) {
      const baseUrl = `https://${host}.githubcopilot.com`;
      const models = parseModelsListResponse({ data: [
        { id: 'unlisted-chat-only', supported_endpoints: ['/chat/completions'] },
        { id: 'unlisted-messages-only', supported_endpoints: ['/v1/messages'] },
        { id: 'unlisted-messages-alias', supported_endpoints: ['/messages'] },
        { id: 'unlisted-two-apis', supported_endpoints: ['/chat/completions', '/v1/messages'] },
        { id: 'unlisted-three-apis', supported_endpoints: ['/chat/completions', '/v1/messages', '/responses'] },
        { id: 'gemini-4-carbon', supported_endpoints: ['/responses'] },
      ] }, baseUrl + '/models')!;
      const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
        [agent]: { baseUrl, wireProtocol: 'openai-responses', catalogPresetId: 'github-copilot', models },
      } });
      const projected = provider.models[agent]!;
      expect(projected.map(model => model.api)).toEqual([
        'openai-completions', 'anthropic-messages', 'anthropic-messages',
        'anthropic-messages', 'openai-responses', 'openai-completions',
      ]);
      expect(projected.map(model => model.route?.wireProtocol ?? 'openai-responses')).toEqual([
        'openai-chat', 'anthropic-messages', 'anthropic-messages',
        'anthropic-messages', 'openai-responses', 'openai-chat',
      ]);
      expect(projected.map(model => model.route?.baseUrl ?? baseUrl)).toEqual(models.map(() => baseUrl));
      expect(projected.map(model => model.userModelConfig)).toEqual(models);
      const carbon = providerModelRecord('gemini-4-carbon', baseUrl, 'openai-chat');
      expect(carbon?.id).toBe('gemini-4-carbon');
      expect(providerModelsForRoute(baseUrl, 'openai-chat')).toContain(carbon);
      expect(providerModelAdapterId({ ...carbon!, upstream: baseUrl })).toBe('github-copilot');
      for (const model of projected.slice(0, 2)) {
        expect(providerModelAdapterId({ id: model.id, name: model.name, upstream: baseUrl,
          execution: { pi: { api: model.api! } } })).toBe('github-copilot');
      }
      expect(providerModelAdapterId({ id: models[0].id, name: models[0].name, upstream: baseUrl,
        execution: { pi: { api: 'google-generative-ai' } } }, 'github-copilot')).toBeUndefined();
    }
  });

  // #14362 review, unit: same-connection inheritance must use the predecessor's
  // actual API. Routing assertions alone miss capability loss for a sparse newer ID.
  it('inherits Copilot capabilities from predecessors on the same advertised API', () => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const models = parseModelsListResponse({ data: [
      { id: 'unlisted-nova-1', supported_endpoints: ['/chat/completions'], context_window: 32000, supported_efforts: ['low', 'high'] },
      { id: 'unlisted-nova-2', supported_endpoints: ['/v1/messages'], context_window: 64000, supported_efforts: ['max'] },
      { id: 'unlisted-nova-3', supported_endpoints: ['/chat/completions'] },
      { id: 'gemini-4-carbon', supported_endpoints: ['/v1/messages'], context_window: 96000 },
      { id: 'gemini-5-carbon', supported_endpoints: ['/chat/completions'] },
    ] }, baseUrl + '/models')!;
    const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
      pi: { baseUrl, wireProtocol: 'anthropic-messages', catalogPresetId: 'github-copilot', models },
    } });
    expect(provider.models.pi?.find(model => model.id === 'unlisted-nova-3')).toMatchObject({
      api: 'openai-completions', contextWindow: 32000, efforts: ['low', 'high'],
    });
    expect(provider.models.pi?.find(model => model.id === 'gemini-5-carbon')).toMatchObject({
      api: 'openai-completions', contextWindow: 96000,
    });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves overrides for advertised Copilot APIs in %s', agent => {
    const baseUrl = 'https://api.business.githubcopilot.com';
    const [discovered] = parseModelsListResponse({ data: [
      { id: 'unlisted-messages-only', supported_endpoints: ['/v1/messages'] },
    ] }, baseUrl + '/models')!;
    for (const [upstream, model, requestPath, expectedApi] of [
      [baseUrl, { ...discovered, api: 'openai-completions' }, undefined, 'openai-completions'],
      [baseUrl, { ...discovered, piApi: 'openai-completions' }, undefined, agent === 'pi' ? 'openai-completions' : undefined],
      [baseUrl, { ...discovered, route: { baseUrl, wireProtocol: 'openai-chat' } }, undefined, undefined],
      [baseUrl, discovered, '/custom/messages', undefined],
      [baseUrl + '/v1', discovered, undefined, undefined],
      [baseUrl + '/custom/messages', discovered, undefined, undefined],
      [baseUrl + '.example.org', discovered, undefined, undefined],
    ] as const) {
      const provider = buildUserProvider({ id: 'copilot-test', name: 'Copilot', runtimes: {
        [agent]: { baseUrl: upstream, wireProtocol: 'openai-chat', catalogPresetId: 'github-copilot', models: [model], requestPath },
      } });
      const resolved = provider.models[agent]![0];
      expect(resolved.api ?? resolved.piApi, upstream).toBe(expectedApi);
      expect(resolved.route).toEqual('route' in model ? model.route : undefined);
      expect(resolved.userModelConfig).toEqual(model);
    }
    for (const upstream of [baseUrl + '/v1', baseUrl + '/custom/messages', baseUrl + '.example.org']) {
      expect(providerModelRecord('gemini-4-carbon', upstream)).toBeUndefined();
      const row = providerModelGenerationRecord('gemini-4-carbon', upstream, 'openai-chat', 'github-copilot')!;
      expect(providerModelAdapterId(row, 'github-copilot')).toBeUndefined();
    }
  });

  // #10269, unit: discovery supplies only Carbon's ID on a Messages connection.
  // The Astra regression covers a different API; this must select Chat without
  // turning defaults into user overrides or changing the other models' routes.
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

  // #9863, unit: an ID-only Copilot discovery previously selected Chat in all three
  // engines. The mixed OpenCode cases do not cover this supplier's source record.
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

// Unknown vendor price units must not be interpreted as OpenRouter's USD/token.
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
    // A transport-only record makes no reasoning/default declaration. Keep that
    // distinct from an explicitly empty capability (whose default is null).
    // Explicit official defaults: K2.8 max and Grok 4.7 high.
    const expected = model.reasoning === undefined ? undefined
      : model.id === 'kimi-for-coding' && model.upstream === 'https://api.kimi.com/coding'
      ? 'max' : model.id === 'grok-4.7' && model.upstream === 'https://api.x.ai/v1'
        ? 'high' : defaultEffortForCapabilities(model.efforts ?? []);
    expect(model.defaultEffort, model.id).toBe(expected);
  }
});

// Regression: a mixed OpenCode connection defaults to Chat, while Astra uses Responses.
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
