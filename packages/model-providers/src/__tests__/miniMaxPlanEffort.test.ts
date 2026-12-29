import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../catalog.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { providerPresetOAuth, providerPresetOAuthRuntimes } from '../providerPresetOAuth.js';
import type { CustomProviderConfig, ProviderRuntimeModelConfig } from '../types.js';
import { resolveAgentCapability } from '../unifiedSelection.js';
import { buildUserProvider } from '../user-provider.js';

const id = 'DeepSeek-Flash';
const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'minimax-cn')!;
const runtimes = providerPresetOAuthRuntimes(preset);
const oauth = providerPresetOAuth(preset.id)!;

function subscription(model: Partial<ProviderRuntimeModelConfig> = {}): CustomProviderConfig {
  const discovered = parseModelsListResponse({ data: [{ id }] }, runtimes.pi!.modelsUrl)![0];
  const config: CustomProviderConfig = {
    id: 'china-plan', name: preset.name, auth: { method: 'oauth', oauth }, runtimes: {},
  };
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    config.runtimes[agent] = { ...runtimes[agent]!, models: [{ ...discovered, ...model }] };
  }
  return config;
}

describe('MiniMax China subscription discovery', () => {
  it('exposes Flash reasoning levels in the picker when discovery only returns an ID', () => {
    const config = subscription();
    const provider = buildUserProvider(config, BUNDLED_CATALOG);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const capability = resolveAgentCapability([{ ...provider, connected: true }], provider.id, id, agent);
      expect(capability).toMatchObject({
        wireModelId: id, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high',
      });
      expect(capability?.effortsUnknown).not.toBe(true);
      expect(provider.models[agent]![0].route?.wireProtocol).toBe(
        agent === 'codex' ? 'openai-responses' : 'anthropic-messages',
      );
      expect(provider.models[agent]![0].userModelConfig).toEqual(config.runtimes[agent]!.models[0]);
    }
  });

  it('respects disabled reasoning and explicit discovery or user choices', () => {
    const project = (model: Partial<ProviderRuntimeModelConfig>) =>
      buildUserProvider(subscription(model), BUNDLED_CATALOG).models.pi![0];
    expect(project({ reasoning: false }).efforts).toEqual([]);
    expect(project({ discoveredMetadata: { efforts: [] } }).efforts).toEqual([]);
    expect(project({ discoveredMetadata: { supportsReasoning: false } }).efforts).toEqual([]);
    expect(project({ discoveredMetadata: { efforts: ['medium', 'high'], defaultEffort: 'medium' } }))
      .toMatchObject({ efforts: ['medium', 'high'], defaultEffort: 'medium' });
    expect(project({ reasoningEfforts: ['low'], reasoningDefaultEffort: 'low' }))
      .toMatchObject({ efforts: ['low'], defaultEffort: 'low' });
  });

  it('leaves current provider declarations ahead of the subscription fallback', () => {
    const provider = buildUserProvider(subscription(), {
      ...BUNDLED_CATALOG,
      getDiscoveredModelMetadata: agent => agent === 'codex'
        ? { supportsReasoning: false }
        : { efforts: ['high', 'max'], defaultEffort: 'max' },
    });
    expect(provider.models.codex![0].efforts).toEqual([]);
    expect(provider.models.pi![0]).toMatchObject({ efforts: ['high', 'max'], defaultEffort: 'max' });
  });

  it('does not infer levels from a matching name, endpoint, or subscription alone', () => {
    const config = subscription();
    const project = (input: CustomProviderConfig) => buildUserProvider(input, BUNDLED_CATALOG).models.pi![0].efforts;
    expect(project({ ...config, auth: { method: 'apiKey' } })).toEqual([]);
    expect(project({ ...config, auth: { method: 'oauth', oauth: providerPresetOAuth('minimax-global')! } })).toEqual([]);
    expect(project(subscription({ id: 'DeepSeek-Flash-preview' }))).toEqual([]);
    const runtime = config.runtimes.pi!;
    expect(project({ ...config, runtimes: { pi: { ...runtime, requestPath: '/other' } } })).toEqual([]);
    expect(project({ ...config, runtimes: { pi: { ...runtime, baseUrl: 'https://relay.example/anthropic' } } })).toEqual([]);
  });
});
