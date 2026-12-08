import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../catalog.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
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
