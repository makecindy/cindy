import { describe, expect, it, vi } from 'vitest';
import * as providerCatalog from '../providerModelCatalog.js';
import * as interfaceRoutes from '../providerInterfaceRoutes.js';
import { BUNDLED_CATALOG } from '../catalog.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
import { deriveModelList } from '../modelList.js';
import type { ProviderView } from '../registry.js';
import { buildUserProvider, DEFAULT_CUSTOM_CONTEXT_WINDOW } from '../user-provider.js';
import type { AgentKind, CustomProviderConfig } from '../types.js';

const agents: AgentKind[] = ['claude-code', 'codex', 'pi'];
type Runtime = NonNullable<CustomProviderConfig['runtimes']['pi']>;
function discoveredModels(sourceApi = '/v1/messages', targetApi = '/responses') {
  return mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
    { id: 'fixture-series-1', supported_endpoints: [sourceApi], context_window: 77777,
      supports_image_input: false, reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } },
    { id: 'fixture-series-2', supported_endpoints: [targetApi] },
  ] }, 'https://api.individual.githubcopilot.com/models')!);
}
function project(runtime: Runtime) {
  return buildUserProvider({ id: 'fixture-connection', name: 'Copilot fixture',
    runtimes: Object.fromEntries(agents.map(agent => [agent, runtime])),
  }, BUNDLED_CATALOG);
}
function runtime(models = discoveredModels()): Runtime {
  return { baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'openai-chat',
    catalogPresetId: 'github-copilot', models };
}

describe('generation capabilities follow the effective protocol', () => {
  it('keeps discovered embedding models out of chat choices but preserves an explicit chat selection', () => {
    const discovered = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
      { id: 'bge-m3' },
      { id: 'qwen3.7-text-embedding' },
      { id: 'qwen3.7-text-embedding-flash' },
      { id: 'qwen3.7-max' },
    ] }, 'https://relay.example/v1/models')!);
    const configured = project({ ...runtime(discovered), baseUrl: 'https://relay.example' });
    const connection = { ...configured, connected: true } as ProviderView;
    const chatChoices = deriveModelList({ providers: [connection], agent: 'codex', providerScope: 'as-given' });
    expect(chatChoices.map((model) => model.id)).toEqual(['qwen3.7-max']);

    const currentSelection = deriveModelList({
      providers: [connection], agent: 'codex', providerScope: 'as-given',
      keepSelected: { providerId: connection.id, modelId: 'qwen3.7-max' },
    });
    expect(currentSelection.map((model) => model.id)).toContain('qwen3.7-max');
  });

  it.each(['anthropic-messages', 'openai-responses'] as const)('checks the catalog protocol of configured predecessors using %s', api => {
    const provider = project(runtime([
      { id: 'gpt-6.2-sol', name: 'Source', api },
      { id: 'gpt-9-sol', name: 'Target', api },
    ]));
    for (const agent of agents) {
      const target = provider.models[agent]![1];
      expect(target.api).toBe(api);
      if (api === 'anthropic-messages') {
        expect(target.contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
        expect(target.efforts).toEqual([]);
      } else {
        expect(target.contextWindow).toBe(1050000);
        expect(target.efforts).toContain('high');
      }
    }
  });

  it('keeps declared candidate capabilities when its catalog protocol differs', () => {
    const provider = project(runtime([
      { id: 'gpt-6.2-sol', name: 'Source', api: 'anthropic-messages', contextWindow: 77777,
        supportsImageInput: false, reasoning: true, reasoningEfforts: ['high'] },
      { id: 'gpt-9-sol', name: 'Target', api: 'anthropic-messages' },
    ]));
    for (const agent of agents) expect(provider.models[agent]![1]).toMatchObject({
      contextWindow: 77777, supportsImageInput: false, efforts: ['high'],
    });
  });

  it('looks up each local generation at most once for inheritance', () => {
    const lookup = vi.spyOn(providerCatalog, 'providerModelRecord');
    try {
      const count = 96;
      const models = Array.from({ length: count }, (_, index) => ({
        id: 'fixture-chat-' + (count - index),
        name: 'Fixture ' + (count - index),
        ...(index === count - 1 ? { contextWindow: 77777 } : {}),
      }));
      const provider = buildUserProvider({ id: 'fixture-connection', name: 'Fixture', runtimes: {
        pi: { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-chat', models },
      } });

      expect(provider.models.pi).toHaveLength(count);
      expect(provider.models.pi![0]).toMatchObject({ id: 'fixture-chat-96', contextWindow: 77777 });
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(2 * count);
    } finally {
      lookup.mockRestore();
    }
  });

  it('resolves only configured models and relevant preset predecessors', () => {
    const route = vi.spyOn(interfaceRoutes, 'providerInterfaceModelRoute');
    try {
      const source = { id: 'fixture-series-1', name: 'Source', api: 'openai-responses' as const, contextWindow: 77777 };
      const configured = { id: 'fixture-series-2', name: 'Target', api: 'openai-responses' as const };
      const presetRuntime = { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-chat' as const,
        models: [source, configured, ...Array.from({ length: 100 }, (_, n) => ({ id: `unrelated-${n}`, name: 'Unrelated' }))] };
      const provider = buildUserProvider({ id: 'fixture-connection', name: 'Fixture', runtimes: {
        pi: { ...presetRuntime, catalogPresetId: 'fixture-preset', models: [configured] },
      } }, { presets: [{ id: 'fixture-preset', name: 'Fixture', runtimes: { pi: presetRuntime } }] });
      expect(provider.models.pi).toHaveLength(1);
      expect(provider.models.pi![0].contextWindow).toBe(77777);
      expect(route.mock.calls.map(call => call[0].id).sort()).toEqual(['fixture-series-1', 'fixture-series-2']);
    } finally {
      route.mockRestore();
    }
  });

  it.each(['individual', 'business', 'enterprise'])('rejects cross-protocol discovered candidates on %s', account => {
    const provider = project({ ...runtime(), baseUrl: `https://api.${account}.githubcopilot.com` });
    for (const agent of agents) {
      const target = provider.models[agent]![1];
      expect(target.api).toBe('openai-responses');
      expect(target.contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
      expect(target.supportsImageInput).not.toBe(false);
      expect(target.efforts).toEqual([]);
    }
  });

  it.each(['/responses', '/v1/messages', '/chat/completions'])('inherits within the discovered %s protocol', endpoint => {
    const provider = project(runtime(discoveredModels(endpoint, endpoint)));
    for (const agent of agents) expect(provider.models[agent]![1]).toMatchObject({
      contextWindow: 77777, supportsImageInput: false, efforts: ['high'], defaultEffort: 'high',
    });
  });

  it('keeps explicit target and candidate APIs ahead of discovered declarations', () => {
    for (const field of ['api', 'piApi'] as const) {
      const models = discoveredModels().map(model => ({ ...model, [field]: 'openai-responses' as const }));
      const provider = project(runtime(models));
      for (const agent of agents) expect(provider.models[agent]![1].contextWindow).toBe(77777);
    }
  });

  it.each([
    { baseUrl: 'https://relay.example/v1' },
    { requestPath: '/custom' },
  ])('ignores discovered protocol outside the eligible Copilot route: %j', override => {
    const provider = project({ ...runtime(), ...override });
    for (const agent of agents) {
      expect(provider.models[agent]![1].api).toBeUndefined();
      expect(provider.models[agent]![1].contextWindow).toBe(77777);
    }
  });

  it('keeps explicit route and request-path isolation', () => {
    const models = discoveredModels('/responses', '/responses');
    models[0] = { ...models[0], route: { baseUrl: 'https://api.individual.githubcopilot.com',
      wireProtocol: 'anthropic-messages', requestPath: '/custom' } };
    const provider = project(runtime(models));
    for (const agent of agents) expect(provider.models[agent]![1].contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
  });

  it('preserves the target user overrides over same-protocol inheritance', () => {
    const models = discoveredModels('/responses', '/responses');
    models[1] = { ...models[1], contextWindow: 123456, supportsImageInput: true, reasoning: false };
    const provider = project(runtime(models));
    for (const agent of agents) expect(provider.models[agent]![1]).toMatchObject({
      contextWindow: 123456, supportsImageInput: true, efforts: [],
    });
  });

  it('does not inherit imported generation defaults from a different resolved protocol', () => {
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
      { id: 'gpt-9-sol', supported_endpoints: ['/v1/messages'] },
    ] }, 'https://api.individual.githubcopilot.com/models')!);
    const provider = project(runtime(models));
    for (const agent of agents) expect(provider.models[agent]![0]).toMatchObject({
      api: 'anthropic-messages', contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW, efforts: [],
    });
  });
});

describe.each(['codex', 'claude-code'] as const)('GLM efforts on automatic preset interfaces for %s', agent => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'aliyun-bailian-token-plan-cn')!;
  const runtime = preset.runtimes[agent]!;
  const source = { id: 'glm-5.3', name: 'GLM-5.3' };
  const target = { id: 'glm-5.4', name: 'GLM-5.4' };
  const api = agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
  function projectGlm(models: Runtime['models'], modelRegistry = BUNDLED_CATALOG.modelRegistry) {
    return buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
      [agent]: { ...runtime, catalogPresetId: preset.id, models },
    } }, { ...BUNDLED_CATALOG, modelRegistry }).models[agent]!;
  }

  it('inherits catalog efforts on the same interface for ID-only and saved automatic models', () => {
    const [previous, current] = projectGlm([source, target]);
    expect(previous).toMatchObject({ api, efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false });
    const saved = runtime.models.find(model => model.id === target.id)!;
    for (const model of [current, projectGlm([saved])[0]]) {
      expect(model).toMatchObject({ api, efforts: previous!.efforts, defaultEffort: previous!.defaultEffort, supportsImageInput: true });
      expect(model!.effortsUnknown).toBeUndefined();
    }
  });

  it('leaves efforts unknown without an unambiguous GLM-5.3 catalog entry', () => {
    const registry = BUNDLED_CATALOG.modelRegistry!;
    const baseModels = registry.baseModels!.filter(model => !model.aliases.includes(source.id));
    expect(projectGlm([source, target], { ...registry, baseModels })[1])
      .toMatchObject({ api, efforts: [], effortsUnknown: true });
  });

  it('keeps pinned interfaces and explicit protocols isolated even when they match the automatic API', () => {
    const interfaceId = runtime.models.find(model => model.id === target.id)!.selectedInterface!.profileId;
    expect(projectGlm([source, { ...target, interfaceId }])[1]).toMatchObject({ api, efforts: [], effortsUnknown: true });
    expect(projectGlm([{ ...source, api }, target])[1]).toMatchObject({ api, efforts: [], effortsUnknown: true });
  });

  it('preserves explicit empty discovery and local overrides ahead of inherited efforts', () => {
    expect(projectGlm([{ ...target, discoveredMetadata: { efforts: [] } }])[0])
      .toMatchObject({ efforts: [], defaultEffort: null });
    expect(projectGlm([{ ...target, reasoning: true, reasoningEfforts: ['low'], reasoningDefaultEffort: 'low' }])[0])
      .toMatchObject({ efforts: ['low'], defaultEffort: 'low' });
  });

  it('respects discovery that disables reasoning without listing efforts', () => {
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
      source, { ...target, supportsReasoning: false },
    ] }, 'https://relay.example/v1/models')!);
    const config = { id: 'fixture', name: 'Fixture', runtimes: {
      [agent]: { ...runtime, catalogPresetId: preset.id, models },
    } };
    const provider = buildUserProvider(config, BUNDLED_CATALOG);
    const choices = deriveModelList({ providers: [{ ...provider, connected: true } as ProviderView], agent, providerScope: 'as-given' });
    expect(choices.find(model => model.id === source.id)).toMatchObject({ efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
    expect(choices.find(model => model.id === target.id)).toMatchObject({ supportsReasoning: false, efforts: [], defaultEffort: null });
  });

  it.each([false, true])('uses the latest reasoning declaration (%s) over saved discovery', supportsReasoning => {
    const models = [source, { ...target, discoveredMetadata: { supportsReasoning: !supportsReasoning } }];
    const provider = buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
      [agent]: { ...runtime, catalogPresetId: preset.id, models },
    } }, { ...BUNDLED_CATALOG, getDiscoveredModelMetadata: (_, model) => model.id === target.id ? { supportsReasoning } : undefined });
    expect(provider.models[agent]![1]).toMatchObject({
      supportsReasoning, efforts: supportsReasoning ? ['low', 'high', 'max'] : [], defaultEffort: supportsReasoning ? 'high' : null,
    });
  });
});

describe('generation capabilities of predecessors that follow the connection route', () => {
  const relayRoutes: Record<AgentKind, Pick<Runtime, 'baseUrl' | 'wireProtocol'>> = {
    'claude-code': { baseUrl: 'https://relay.example', wireProtocol: 'anthropic-messages' },
    codex: { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' },
    pi: { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-chat' },
  };
  function projectRelay(agent: AgentKind, models: Runtime['models']) {
    return buildUserProvider({ id: 'relay-connection', name: 'Relay fixture',
      runtimes: { [agent]: { ...relayRoutes[agent], models } },
    }, BUNDLED_CATALOG).models[agent]!;
  }

  it.each(agents)('inherits catalog capabilities of a predecessor following the connection route across catalog protocols on %s', agent => {
    const [source, target] = projectRelay(agent, [
      { id: 'glm-5.3', name: 'Source' }, { id: 'glm-5.99', name: 'Target' },
    ]);
    expect(source!.contextWindow).toBe(1_000_000);
    expect(target).toMatchObject({ contextWindow: source!.contextWindow, efforts: source!.efforts });
    expect(target!.efforts).toContain('high');
  });

  it.each(agents)('keeps a predecessor pinned to a protocol other than its catalog protocol isolated on %s', agent => {
    expect(projectRelay(agent, [
      { id: 'gpt-6.2-sol', name: 'Source', api: 'anthropic-messages' },
      { id: 'gpt-9-sol', name: 'Target', api: 'anthropic-messages' },
    ])[1]).toMatchObject({ contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW, efforts: [] });
  });

  it.each(['claude-code', 'codex'] as const)('leaves a successor without a same-connection predecessor on the connection defaults on %s', agent => {
    expect(projectRelay(agent, [{ id: 'glm-5.99', name: 'Target' }])[0])
      .toMatchObject({ contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW, efforts: [] });
  });

  it('invalidates cached public generation layers if a mutable registry changes in place', () => {
    const registry = {
      ...BUNDLED_CATALOG.modelRegistry!,
      baseModels: [...(BUNDLED_CATALOG.modelRegistry!.baseModels ?? [])],
      models: [...BUNDLED_CATALOG.modelRegistry!.models],
    };
    const config = {
      id: 'relay-cache-check',
      name: 'Relay cache check',
      runtimes: {
        codex: {
          baseUrl: 'https://relay.example/v1',
          wireProtocol: 'openai-responses' as const,
          models: [{ id: 'synthetic-gen-2.0', name: 'Synthetic Gen 2.0' }],
        },
      },
    };
    const before = buildUserProvider(config, { ...BUNDLED_CATALOG, modelRegistry: registry }).models.codex![0]!;
    expect(before.contextWindow).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);

    registry.baseModels.push({
      id: 'vendor/synthetic-gen-1.0',
      aliases: ['synthetic-gen-1.0'],
      defaults: { contextWindow: 512_000, maxOutputTokens: 32_000, efforts: ['low', 'high'], defaultEffort: 'high' },
    });
    registry.models.push({
      id: 'vendor/synthetic-gen-1.0',
      name: 'Synthetic Gen 1.0',
      modelRef: 'vendor/synthetic-gen-1.0',
      nativeApi: 'openai-responses',
      routes: [],
    });

    const after = buildUserProvider(config, { ...BUNDLED_CATALOG, modelRegistry: registry }).models.codex![0]!;
    expect(after).toMatchObject({ contextWindow: 512_000, efforts: ['low', 'high'], defaultEffort: 'high' });
  });
});
