import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, parseCatalog } from '../catalog.js';
import { buildUserProvider } from '../user-provider.js';
import { matchOfficialProviders } from '../providerDetection.js';
import { resolveProviderLogoKind } from '../providerBranding.js';
import { providerSetupLink } from '../providerSetupLinks.js';
import { parseModelsListResponse } from '../modelDiscovery.js';

const root = 'https://api.trustedrouter.com';

describe('TrustedRouter connection preset', () => {
  it.each([
    ['claude-code', root, 'anthropic-messages'],
    ['codex', root + '/v1', 'openai-responses'],
    ['pi', root + '/v1', 'openai-chat'],
  ] as const)('routes %s through its own endpoint and keeps discovered and manual models', (agent, baseUrl, wireProtocol) => {
    const catalog = parseCatalog(JSON.stringify(BUNDLED_CATALOG));
    const preset = catalog.presets!.find(p => p.id === 'trustedrouter')!;
    expect(Object.keys(preset.runtimes)).toEqual(['claude-code', 'codex', 'pi']);
    const runtime = preset.runtimes[agent]!;
    expect(runtime).toMatchObject({ baseUrl, wireProtocol, modelsUrl: root + '/v1/models', models: [] });
    const provider = buildUserProvider({ id: 'trustedrouter-test', name: 'TrustedRouter', runtimes: { [agent]: {
      ...runtime, catalogPresetId: preset.id,
      models: [{ id: 'anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5' }, { id: 'vendor/manual-model', name: 'Manual' }],
    } } }, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
    expect(provider.agents).toEqual([agent]);
    expect(provider.models[agent]!.map(m => m.id)).toEqual(['anthropic/claude-sonnet-5.5', 'vendor/manual-model']);
  });

  it('recognizes the official endpoint, brand and key page without trusting lookalike domains', () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'trustedrouter')!;
    expect(providerSetupLink(preset)).toEqual({ kind: 'apiKey', url: 'https://trustedrouter.com/console/api-keys?utm_source=cindy' });
    expect(matchOfficialProviders(root + '/v1', BUNDLED_CATALOG.presets!).map(p => p.id)).toEqual(['trustedrouter']);
    expect(resolveProviderLogoKind('trustedrouter')).toBe('trustedrouter');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: root + '/v1' } })).toBe('trustedrouter');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: root + '.evil.example/v1' } })).toBeNull();
  });

  it('reads names, limits and capabilities from the public model list', () => {
    const models = parseModelsListResponse({ object: 'list', data: [
      { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', context_length: 1048576,
        architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
        top_provider: { context_length: 1048576, max_completion_tokens: null },
        supported_parameters: ['tools', 'tool_choice', 'max_tokens'] },
      { id: 'trustedrouter/auto', name: 'TrustedRouter Auto', context_length: 1048576,
        architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'], output_modalities: ['text'] },
        supported_parameters: ['tools'] },
    ] }, root + '/v1/models')!;
    expect(models.map(m => [m.id, m.name, m.contextWindow])).toEqual([
      ['deepseek/deepseek-v4-flash', 'DeepSeek V4 Flash', 1048576],
      ['trustedrouter/auto', 'TrustedRouter Auto', 1048576],
    ]);
    expect(models.map(m => m.discoveredMetadata?.supportsImageInput)).toEqual([false, true]);
    expect(models.every(m => m.discoveredMetadata?.supportsToolCalls)).toBe(true);
  });
});
