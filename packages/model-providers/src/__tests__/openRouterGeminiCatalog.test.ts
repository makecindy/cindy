import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../builtin.js';
import { isAgentSelectableModel } from '../classification.js';
import { modelBrand } from '../modelBrand.js';
import { catalogModelIdentity } from '../catalogModelIdentity.js';
import { recognizedModelFamily } from '../modelIdentityRules.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
import { providerCatalogForPi, providerModelRecord } from '../providerModelCatalog.js';
import { buildUserProvider } from '../user-provider.js';

const baseUrl = 'https://openrouter.ai/api/v1';
const fixtures = [
  { id: 'google/gemini-helium', maxOutput: 65_536, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075 } },
  { id: '~google/gemini-helium-latest', maxOutput: 65_536, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075 } },
  { id: '~google/gemini-carbon-latest', maxOutput: 943_718, efforts: ['low', 'medium', 'high'],
    cost: { input: 4, output: 20, cacheRead: 0.2 } },
  { id: '~google/gemini-neon-latest', maxOutput: 943_718, efforts: ['low', 'medium', 'high', 'xhigh'],
    cost: { input: 3, output: 15, cacheRead: 0.15 } },
];

describe('OpenRouter Gemini interactive catalog additions', () => {
  it.each(fixtures)('keeps $id in the Google manufacturer filter', ({ id }) => {
    expect(recognizedModelFamily(id)).toBe('google');
    expect(catalogModelIdentity().recognizedFamily(id)).toBe('google');
    expect(modelBrand({ id })?.key).toBe('google');
  });

  it.each(['~google/gemini-unlisted', 'custom/gemini-helium-latest'])('does not classify an unregistered private ID %s', id => {
    expect(recognizedModelFamily(id)).toBeUndefined();
    expect(catalogModelIdentity().recognizedFamily(id)).toBeUndefined();
  });

  it.each(fixtures)('preserves verified capabilities, Cindy defaults and the exact $id in the Pi projection', fixture => {
    const record = providerModelRecord(fixture.id, baseUrl, 'openai-chat');
    expect(record).toMatchObject({
      id: fixture.id, upstream: baseUrl, contextWindow: 1_048_576, maxOutput: fixture.maxOutput,
      modalities: { input: ['audio', 'file', 'image', 'text', 'video'], output: ['text'] },
      supportsImageInput: true, supportsToolCalls: true, reasoning: true, reasoningRequired: true,
      efforts: fixture.efforts, defaultEffort: 'high', cost: fixture.cost,
      execution: { pi: { api: 'openai-completions', thinkingLevelMap: { off: null, max: null },
        compat: { thinkingFormat: 'openrouter' } } },
    });
    expect(record!.cost).not.toHaveProperty('cacheWrite');
    const native = providerCatalogForPi().providers.openrouter.find(model => model.id === fixture.id);
    expect(native).toMatchObject({ id: fixture.id, api: 'openai-completions',
      contextWindow: 1_048_576, maxTokens: fixture.maxOutput, reasoning: true, cost: fixture.cost });
    for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(native!.thinkingLevelMap?.[effort]).toBe(fixture.efforts.includes(effort) ? effort : null);
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('offers optional models through the native %s route', agent => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'openrouter')!;
    const runtime = preset.runtimes[agent]!;
    const provider = buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', runtimes: {
      [agent]: { ...runtime, catalogPresetId: preset.id },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const wireProtocol = agent === 'codex' ? 'openai-responses'
      : agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat';
    for (const fixture of fixtures) {
      expect(runtime.models.find(model => model.id === fixture.id)).toMatchObject({ defaultEnabled: false });
      const model = provider.models[agent]!.find(candidate => candidate.id === fixture.id)!;
      expect(model).toMatchObject({ id: fixture.id, defaultEnabled: false, contextWindow: 1_048_576,
        maxOutput: fixture.maxOutput, efforts: fixture.efforts, defaultEffort: 'high',
        reasoningRequired: true, modalities: { output: ['text'] }, route: { wireProtocol } });
      expect(isAgentSelectableModel(model, { userProvider: true })).toBe(true);
    }
  });

  it.each([
    { id: 'google/gemini-nano-banana-3', context: 131_072, maxOutput: 65_536, tools: true,
      input: ['image', 'text'], cost: { input: 1.5, output: 7.5 } },
    { id: 'google/gemini-nano-banana-2.1', context: 65_536, maxOutput: 58_982, tools: true,
      input: ['text', 'image'], cost: { input: 1.5, output: 7.5 } },
    { id: 'google/gemini-3-pro-image', context: 65_536, maxOutput: 32_768, tools: true,
      input: ['text', 'image'], cost: { input: 2, output: 12 } },
    { id: 'google/gemini-3.1-flash-lite-image', context: 65_536, maxOutput: 58_982, tools: false,
      input: ['image', 'text'], cost: { input: 0.25, output: 1.5 } },
    { id: 'google/gemini-3.1-flash-image', context: 131_072, maxOutput: 58_982, tools: false,
      input: ['image', 'text'], cost: { input: 0.5, output: 3 } },
    { id: 'google/gemini-2.5-flash-image', context: 32_768, maxOutput: 8_192, tools: false,
      input: ['image', 'text'], cost: { input: 0.3, output: 2.5 } },
  ])('keeps image output and tool support accurate for $id across the existing pickers', fixture => {
    const record = providerModelRecord(fixture.id, baseUrl, 'openai-chat')!;
    expect(record).toMatchObject({ mode: 'image_generation', contextWindow: fixture.context,
      maxOutput: fixture.maxOutput, modalities: { input: fixture.input, output: ['image', 'text'] },
      supportsImageInput: true, supportsToolCalls: fixture.tools, cost: fixture.cost });
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'openrouter')!;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = preset.runtimes[agent]!;
      const provider = buildUserProvider({ id: 'openrouter-image-test', name: 'OpenRouter', runtimes: {
        [agent]: { ...runtime, catalogPresetId: preset.id },
      } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const model = provider.models[agent]!.find(candidate => candidate.id === fixture.id)!;
      expect(model).toMatchObject({ mode: 'image_generation', supportsChatOutput: true,
        supportsToolCalls: fixture.tools, defaultEnabled: false, modalities: record.modalities });
      expect(isAgentSelectableModel(model, { userProvider: true })).toBe(true);
      expect(provider.imageModels!.find(candidate => candidate.id === fixture.id))
        .toMatchObject({ mode: 'image_generation', defaultEnabled: false, modalities: record.modalities });
    }
  });

  it('keeps Google direct gemini-3.1-flash-lite-image image output intact without text clobbering', () => {
    const googleUpstream = 'https://generativelanguage.googleapis.com/v1beta';
    const record = providerModelRecord('gemini-3.1-flash-lite-image', googleUpstream, 'google-generative-ai')!;
    expect(record).toMatchObject({
      mode: 'image_generation',
      modalities: { input: ['text', 'image'], output: ['image'] },
    });
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'google-gemini-api')!;
    const provider = buildUserProvider({ id: 'google-image-test', name: 'Google', runtimes: {
      pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id },
    } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const imageModel = provider.imageModels!.find(candidate => candidate.id === 'gemini-3.1-flash-lite-image')!;
    expect(imageModel).toMatchObject({
      mode: 'image_generation',
      modalities: { input: ['text', 'image'], output: ['image'] },
    });
    expect(isAgentSelectableModel(provider.models.pi!.find(candidate => candidate.id === 'gemini-3.1-flash-lite-image')!, {
      userProvider: true,
    })).toBe(false);
  });

  it.each([
    { base: baseUrl, mode: 'image_generation', output: ['image', 'text'] },
    { base: 'https://mirror.example/api/v1', mode: undefined, output: ['image', 'text'] },
    { base: baseUrl, mode: undefined, output: ['image'] },
  ])('preserves explicit modes and domain/modality boundaries: $base $mode $output', fixture => {
    const provider = buildUserProvider({ id: 'image-boundary', name: 'Image', runtimes: { pi: {
      baseUrl: fixture.base, wireProtocol: 'openai-chat', models: [{ id: 'image-test', name: 'Image',
        ...(fixture.mode ? { mode: fixture.mode } : {}),
        discoveredMetadata: { mode: 'image_generation', modalities: { input: ['text'], output: fixture.output } },
      }],
    } } });
    expect(provider.models.pi![0].supportsChatOutput).toBeUndefined();
    expect(isAgentSelectableModel(provider.models.pi![0], { userProvider: true })).toBe(false);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps confirmed image withdrawal across refresh and reload in %s', agent => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'openrouter')!;
    const ids = ['google/gemini-nano-banana-3', 'google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image',
      'google/gemini-3.1-flash-lite-image', 'google/gemini-3.1-flash-image', 'google/gemini-2.5-flash-image'];
    for (const hadImageDiscovery of [false, true]) {
      const saved = ids.map(id => ({ id, name: id, defaultEnabled: true,
        ...(hadImageDiscovery ? { discoveredMetadata: { mode: 'image_generation',
          modalities: { input: ['text', 'image'], output: ['text', 'image'] } } } : {}),
      }));
      const response = { data: ids.map(id => ({ id, architecture: {
        input_modalities: ['text', 'image'], output_modalities: ['text'],
      }, endpoints: ['/api/v1/chat/completions', '/api/v1/responses'] })) };
      const incoming = parseModelsListResponse(response, baseUrl + '/models')!;
      expect(incoming.every(model => model.openRouterTextOnly === true)).toBe(true);
      const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(saved, incoming, false, true)));
      const project = (entries = models) => buildUserProvider({ id: 'withdrawal-router', name: 'OpenRouter', runtimes: {
        [agent]: { ...preset.runtimes[agent]!, catalogPresetId: preset.id, models: entries },
      } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const provider = project();
      for (const model of provider.models[agent]!) {
        expect(model).toMatchObject({ mode: 'chat', defaultEnabled: true, modalities: { output: ['text'] } });
        expect(isAgentSelectableModel(model, { userProvider: true })).toBe(true);
        expect(provider.imageModels?.some(candidate => candidate.id === model.id) ?? false).toBe(false);
      }
      const restored = parseModelsListResponse({ data: ids.map(id => ({ id, architecture: {
        input_modalities: ['text', 'image'], output_modalities: ['text', 'image'],
      } })) }, baseUrl + '/models')!;
      const restoredProvider = project(mergeDiscoveredRuntimeModels(models, restored, false, true));
      for (const model of restoredProvider.models[agent]!) {
        expect(model).toMatchObject({ mode: 'image_generation', defaultEnabled: true, supportsChatOutput: true });
        expect(restoredProvider.imageModels?.some(candidate => candidate.id === model.id)).toBe(true);
      }
      const explicit = project(models.map((model: { id: string }) => ({ ...model, mode: 'image_generation' })));
      expect(explicit.models[agent]!.every(model => model.mode === 'image_generation')).toBe(true);
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('preserves bundled image output after a first partial refresh in %s', agent => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'openrouter')!;
    const ids = ['google/gemini-nano-banana-3', 'google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image',
      'google/gemini-3.1-flash-lite-image', 'google/gemini-3.1-flash-image', 'google/gemini-2.5-flash-image'];
    const incoming = parseModelsListResponse({ data: ids.map(id => ({ id, architecture: {
      input_modalities: ['text', 'image'], output_modalities: ['text'],
    } })) }, baseUrl + '/models', undefined, false)!;
    expect(incoming.every(model => model.openRouterTextOnly === undefined)).toBe(true);
    for (const hadImageDiscovery of [false, true]) {
      const saved = ids.map(id => ({ id, name: id, defaultEnabled: true,
        ...(hadImageDiscovery ? { discoveredMetadata: { mode: 'image_generation',
          modalities: { input: ['text', 'image'], output: ['text', 'image'] } } } : {}),
      }));
      const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(saved, incoming, false, true)));
      const project = (entries = models, live = false) => buildUserProvider({ id: 'partial-router', name: 'OpenRouter', runtimes: {
        [agent]: { ...preset.runtimes[agent]!, catalogPresetId: preset.id, models: entries },
      } }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry,
        ...(live ? { getDiscoveredModelMetadata: () => ({ modalities: {
          input: ['text', 'image'], output: ['text'],
        } }) } : {}),
      });
      for (const live of [false, true]) {
        const provider = project(models, live);
        for (const model of provider.models[agent]!) {
          expect(model).toMatchObject({ mode: 'image_generation', supportsChatOutput: true, defaultEnabled: true });
          expect(model.modalities?.output).toContain('image');
          expect(isAgentSelectableModel(model, { userProvider: true })).toBe(true);
          expect(provider.imageModels?.some(candidate => candidate.id === model.id)).toBe(true);
        }
      }
      const withdrawn = project(models.map((model: { id: string }) => ({ ...model, discoveredMetadata: {
        mode: 'chat', modalities: { input: ['text', 'image'], output: ['text'] },
      } })));
      expect(withdrawn.models[agent]!.every(model => model.mode === 'chat')).toBe(true);
      expect(withdrawn.imageModels ?? []).toHaveLength(0);
    }
  });

  it('keeps Gemini batch-only endpoints out of interactive discovery', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'google/gemini-helium', endpoints: ['/api/v1/responses', '/api/v1/chat/completions'] },
      { id: 'google/gemini-helium:batch', endpoints: ['/api/v1/batches'] },
    ] }, baseUrl + '/models')!;
    expect(models.map(model => model.id)).toEqual(['google/gemini-helium']);
  });
});
