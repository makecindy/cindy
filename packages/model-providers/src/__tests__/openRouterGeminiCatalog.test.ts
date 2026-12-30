import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '../builtin.js';
import { isAgentSelectableModel } from '../classification.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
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
      cost: { input: 1.5, output: 7.5 } },
    { id: 'google/gemini-3.1-flash-lite-image', context: 65_536, maxOutput: 58_982, tools: false,
      cost: { input: 0.25, output: 1.5 } },
    { id: 'google/gemini-3.1-flash-image', context: 131_072, maxOutput: 58_982, tools: false,
      cost: { input: 0.5, output: 3 } },
    { id: 'google/gemini-2.5-flash-image', context: 32_768, maxOutput: 8_192, tools: false,
      cost: { input: 0.3, output: 2.5 } },
  ])('keeps image output and tool support accurate for $id across the existing pickers', fixture => {
    const record = providerModelRecord(fixture.id, baseUrl, 'openai-chat')!;
    expect(record).toMatchObject({ mode: 'image_generation', contextWindow: fixture.context,
      maxOutput: fixture.maxOutput, modalities: { input: ['image', 'text'], output: ['image', 'text'] },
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

  it('keeps Gemini batch-only endpoints out of interactive discovery', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'google/gemini-helium', endpoints: ['/api/v1/responses', '/api/v1/chat/completions'] },
      { id: 'google/gemini-helium:batch', endpoints: ['/api/v1/batches'] },
    ] }, baseUrl + '/models')!;
    expect(models.map(model => model.id)).toEqual(['google/gemini-helium']);
  });
});
