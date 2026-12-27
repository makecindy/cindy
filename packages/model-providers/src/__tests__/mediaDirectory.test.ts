import { describe, expect, it } from 'vitest';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { sanitizePresets } from '../catalog.js';
import { buildUserProvider } from '../user-provider.js';
import { BUNDLED_CATALOG } from '../builtin.js';
import { parseByokProvidersResponse, BYOK_MEDIA_PASSTHROUGH_CAPABILITY } from '../byok.js';
import presets from './fixtures/tokenhub/tencent-tokenhub.generated.json';
import upstream from './fixtures/tokenhub/v1-models.full.json';
import excerpt from './fixtures/tokenhub/v1-models.excerpt.json';

describe('provider media presets', () => {
  it('adds the twelve verified models at runtime, with no mutation of stored models', () => {
    const preset = sanitizePresets(presets)[0]!;
    const runtime = preset.runtimes.pi!;
    expect(runtime.models.map(model => model.maxOutputTokens)).toEqual([64000, 348000]);
    const config = { id: 'personal', name: preset.name, runtimes: { pi: {
      baseUrl: runtime.baseUrl, catalogPresetId: preset.id, wireProtocol: runtime.wireProtocol, models: runtime.models,
    } } };
    const provider = buildUserProvider(config, { presets: [preset] });
    expect(provider.routing.pi?.mediaProtocol).toEqual('tencent-tokenhub');
    expect(provider.imageModels?.map(model => model.id)).toEqual([
      'seedream-image-v5.5', 'minimax-image-h3-highspeed', 'custom-model-gn-v4', 'custom-model-gn-v3.0', 'custom-model-og-v2.6-s',
    ]);
    expect(provider.videoModels?.map(model => model.id)).toEqual([
      'minimax-video-h3-max', 'wand-vega-video-1.0-lite', 'wand-vega-video-1.5-lite', 'wand-vega-video-1.0-pro',
      'wand-vega-video-1.5-pro', 'wand-vega-video-1.0-rtc',
    ]);
    expect(provider.audioModels).toHaveLength(1);
    expect(provider.models.pi?.filter(m => m.presetMedia).map(m => m.id)).toEqual(runtime.media?.models.map(m => m.id));
    expect(config.runtimes.pi.models).toHaveLength(2);
    const bundled = BUNDLED_CATALOG.presets?.find(item => item.id === preset.id)!;
    expect(Object.keys(bundled.runtimes).sort()).toEqual(['codex', 'pi']);
    expect(bundled.runtimes.pi?.media).toEqual(runtime.media);
    expect(provider.models.pi?.filter(m => m.presetMedia).every(model => model.defaultEnabled === true)).toBe(true);
    config.runtimes.pi.baseUrl = 'https://tokenhub.tencentmaas.cn/v1';
    const changed = buildUserProvider(config, { presets: [preset] });
    expect(changed.routing.pi?.mediaProtocol).toBeUndefined();
    expect(changed.imageModels).toBeUndefined();
    expect(changed.models.pi).toHaveLength(2);
  });

  it('isolates invalid and unknown media while preserving valid models and text', () => {
    const input = structuredClone(presets);
    const runtime = input[0]!.runtimes.pi;
    const items = runtime.media.models;
    const original = items[0]!;
    items.push(original, { ...original, id: 'a', mode: 'future_mode' }, { ...original, id: runtime.models[0]!.id });
    expect(sanitizePresets(input)[0]?.runtimes.pi?.media?.models).toHaveLength(12);
    runtime.media.protocol = '../invalid';
    const parsed = sanitizePresets(input)[0]!;
    expect(parsed.runtimes.pi?.media).toBeUndefined();
    expect(parsed.runtimes.pi?.models).toHaveLength(2);
  });

  it('filters offline models and missing limits only on TokenHub discovery', () => {
    const url = 'https://tokenhub.tencentmaas.com/v1/models';
    expect(parseModelsListResponse(upstream, url)).toHaveLength(30);
    expect(parseModelsListResponse(excerpt, url)?.map(item => item.id)).toContain('hy4-flash');
    expect(parseModelsListResponse(excerpt, url)?.map(item => item.id)).not.toContain('seedream-image-v5.5');
    expect(parseModelsListResponse(excerpt, 'https://other.example/v1/models')).toHaveLength(excerpt.data.length);
  });
});

describe('negotiated BYOK media', () => {
  const capabilities = [BYOK_MEDIA_PASSTHROUGH_CAPABILITY];
  const model = { id: 'byok-team/seedream', name: 'Seedream', nativeApi: 'tokenhub-si-image', mode: 'image_generation',
    agents: [], perAgent: {}, modalities: { input: ['text'], output: ['image'] }, inputCostPerToken: 0.00001, currency: 'CNY', future: 123 };
  const directory = { schemaVersion: 3, organizationId: 'team', capabilities, revision: 'r1',
    providers: [{ id: 'byok-team', name: 'Team', connectionRevision: 1, models: [model] }] };

  it('requires both request and echo and preserves media-only directories across cache roundtrips', () => {
    expect(parseByokProvidersResponse(directory).ok).toBe(false);
    expect(parseByokProvidersResponse({ ...directory, capabilities: [] }, capabilities).ok).toBe(false);
    const response = parseByokProvidersResponse(directory, capabilities);
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error(response.error);
    const provider = response.value.providers[0]!;
    expect(provider.models).toEqual([]);
    expect(provider.mediaModels?.[0]).toMatchObject({ id: model.id, currency: 'CNY' });
    expect(provider.mediaModels?.[0]).not.toHaveProperty('future');
    expect(parseByokProvidersResponse(JSON.parse(JSON.stringify(response.value)), capabilities, true)).toEqual(response);
  });

  it('keeps the paused marker and a full discount through parsing and cache restore', () => {
    const paused = { ...model, id: 'byok-team/clip', name: 'Clip', mode: 'video_generation', nativeApi: 'tokenhub-vega-videos',
      modalities: { input: ['text'], output: ['video'] }, paused: true, costDiscount: 1 };
    const response = parseByokProvidersResponse({ ...directory, providers: [{ ...directory.providers[0], models: [model, paused] }] }, capabilities);
    if (!response.ok) throw new Error(response.error);
    expect(response.value.providers[0]?.mediaModels).toEqual([
      expect.not.objectContaining({ paused: expect.anything() }),
      expect.objectContaining({ id: paused.id, paused: true, costDiscount: 1 }),
    ]);
    const restored = parseByokProvidersResponse(JSON.parse(JSON.stringify(response.value)), capabilities, true);
    expect(restored).toEqual(response);
    const notPaused = parseByokProvidersResponse({ ...directory, providers: [{ ...directory.providers[0],
      models: [{ ...paused, paused: 'yes', costDiscount: 1.5 }] }] }, capabilities);
    expect(notPaused.ok && notPaused.value.providers[0]?.mediaModels?.[0]).toEqual(expect.not.objectContaining({ paused: expect.anything() }));
    expect(notPaused.ok && notPaused.value.providers[0]?.mediaModels?.[0]).not.toHaveProperty('costDiscount');
  });

  it('accepts a deployment slug different from the credential provider ID', () => {
    const result = parseByokProvidersResponse({
      ...directory, providers: [{ ...directory.providers[0], id: 'byok-c54f239b-1625-4c7e-b5fb-c31fb65067ef' }],
    }, capabilities);
    expect(result.ok && result.value.providers[0]?.mediaModels?.[0]?.id).toBe(model.id);
  });

  it('drops unknown modes, duplicate aliases, malformed protocols and unqualified aliases individually', () => {
    const models = [model, model, { ...model, mode: 'future', id: 'byok-team/3d' },
      { ...model, nativeApi: 'openai-completions', id: 'byok-team/invalid' }, { ...model, id: 'unqualified' }];
    const response = parseByokProvidersResponse({ ...directory, providers: [{ ...directory.providers[0], models }] }, capabilities);
    expect(response.ok && response.value.providers[0]?.mediaModels?.map(item => item.id)).toEqual([model.id]);
  });
});
