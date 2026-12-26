import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, parseCatalog } from '../catalog.js';
import { buildUserProvider } from '../user-provider.js';
import { availableModelInterfaces } from '../providerInterfaceRoutes.js';
import { matchOfficialProviders } from '../providerDetection.js';
import { resolveProviderLogoKind } from '../providerBranding.js';
import { providerSetupLink } from '../providerSetupLinks.js';
import { parseModelsListResponse } from '../modelDiscovery.js';

const root = 'https://api.ainestracloud.com';

describe('Ainestra Cloud connection preset', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)('restores %s routing without inventing account members or overriding user values', agent => {
    const catalog = parseCatalog(JSON.stringify(BUNDLED_CATALOG));
    const preset = catalog.presets!.find(p => p.id === 'ainestra')!;
    expect(Object.keys(preset.runtimes)).toEqual(['claude-code', 'codex', 'pi']);
    expect(providerSetupLink(preset)).toEqual({ kind: 'account', url: root + '/' });
    const runtime = preset.runtimes[agent]!;
    expect(runtime.models).toEqual([]);
    const api = agent === 'claude-code' ? 'anthropic-messages' : agent === 'codex' ? 'openai-responses' : 'openai-completions';
    const wireProtocol = agent === 'pi' ? 'openai-chat' : api;
    const baseUrl = root + (agent === 'claude-code' ? '' : '/v1');
    expect(runtime).toMatchObject({ baseUrl, wireProtocol, modelsUrl: root + '/v1/models' });
    const config = JSON.parse(JSON.stringify({ id: 'ainestra-test', name: 'Ainestra Cloud', runtimes: { [agent]: {
      ...runtime, catalogPresetId: preset.id,
      models: [{ id: 'claude-sonnet-5-6', name: 'User name', interfaceId: 'auto', contextWindow: 200000, maxOutputTokens: 16384, defaultEnabled: false },
        { id: 'gpt-6.3-astra', name: 'Manual' }],
    } } }));
    const provider = buildUserProvider(config, { presets: catalog.presets, modelRegistry: catalog.modelRegistry });
    expect(provider.agents).toEqual([agent]);
    expect(provider.models[agent]!.map(m => m.id)).toEqual(['claude-sonnet-5-6', 'gpt-6.3-astra']);
    expect(provider.models[agent]![0]).toMatchObject({ name: 'User name', api, contextWindow: 200000, maxOutput: 16384,
      defaultEnabled: false, selectedInterface: { profileId: 'ainestra-' + api, wireModelId: 'claude-sonnet-5-6', route: { baseUrl, wireProtocol } } });
    const choices = availableModelInterfaces(catalog.modelRegistry, 'ainestra', 'deepseek-v4-pro', baseUrl, agent);
    expect(choices).toHaveLength(3);
    expect(choices.find(c => c.preferred)?.api).toBe(api);
  });

  it('recognizes the official endpoint and brand without trusting display names or lookalike domains', () => {
    expect(matchOfficialProviders(root + '/v1', BUNDLED_CATALOG.presets!).map(p => p.id)).toEqual(['ainestra']);
    expect(resolveProviderLogoKind('ainestra')).toBe('ainestra');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: root + '/v1' } })).toBe('ainestra');
    expect(resolveProviderLogoKind('renamed', { pi: { upstream: 'https://api.ainestracloud.com.evil.example/v1' } })).toBeNull();
  });

  it('keeps discovered model IDs and parser empty/error distinctions without claiming inventory completeness', () => {
    expect(parseModelsListResponse({ data: [{ id: 'claude-opus-5-6' }] }, root + '/v1/models')?.map(m => m.id)).toEqual(['claude-opus-5-6']);
    expect(parseModelsListResponse({ data: [] }, root + '/v1/models')).toEqual([]);
    expect(parseModelsListResponse({ error: { code: 'INVALID_API_KEY' } }, root + '/v1/models')).toBeNull();
  });
});
