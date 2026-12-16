import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, parseCatalog } from '../catalog.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { isAuthoritativeOrderRuntime, mergeDiscoveredRuntimeModels } from '../modelMetadataLayers.js';
import { buildUserProvider } from '../user-provider.js';

describe('Magpie built-in preset, lossless discovery, efforts, and authoritative order', () => {
  it('ships complete built-in magpie preset with modelsUrl, imageApi, and videoApi', () => {
    const preset = BUNDLED_CATALOG.presets?.find((item) => item.id === 'magpie');
    expect(preset).toBeDefined();
    expect(preset?.runtimes['claude-code']?.modelsUrl).toBe('http://127.0.0.1:3425/v1/models?kind=all');
    expect(preset?.runtimes.codex?.modelsUrl).toBe('http://127.0.0.1:3425/v1/models?kind=all');
    expect(preset?.runtimes.pi).toMatchObject({
      baseUrl: 'http://127.0.0.1:3425/v1',
      modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
      wireProtocol: 'openai-chat',
      imageApi: 'openai-images',
      videoApi: 'openai-videos',
    });
    expect(parseCatalog(BUNDLED_CATALOG).presets?.find((item) => item.id === 'magpie')).toEqual(preset);
  });

  it('maps Magpie kind to Cindy mode, modalities, nativeApi, and preserves full metadata and efforts', () => {
    const discovered = parseModelsListResponse({
      data: [
        {
          id: 'auto/default',
          display_name: 'Auto Default',
          owned_by: 'magpie',
          magpie_label: 'Auto Default · magpie',
          kind: 'chat',
          context_length: 200000,
          reasoning_levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
        },
        {
          id: 'openai/gpt-5.6-pro',
          display_name: 'GPT 5.6 Pro',
          owned_by: 'openai',
          magpie_label: 'GPT 5.6 Pro · openai',
          kind: 'chat',
          context_window: 400000,
          supported_reasoning_levels: [
            { effort: 'medium' },
            { effort: 'high' },
            { effort: 'ultra' },
            { effort: 'persistent' },
          ],
        },
        {
          id: 'openai/gpt-image-1',
          display_name: 'GPT Image 1',
          owned_by: 'openai',
          magpie_label: 'GPT Image 1 · openai',
          kind: 'image',
        },
        {
          id: 'openai/sora-2',
          display_name: 'Sora 2',
          owned_by: 'openai',
          magpie_label: 'Sora 2 · openai',
          kind: 'video',
        },
        {
          id: 'openai/gpt-4o-mini-tts',
          display_name: 'GPT-4o Mini TTS',
          owned_by: 'openai',
          magpie_label: 'GPT-4o Mini TTS · openai',
          kind: 'speech',
        },
        {
          id: 'openai/whisper-1',
          display_name: 'Whisper 1',
          owned_by: 'openai',
          magpie_label: 'Whisper 1 · openai',
          kind: 'transcription',
        },
      ],
    }, 'http://127.0.0.1:3425/v1/models?kind=all');

    expect(discovered).not.toBeNull();
    expect(discovered).toHaveLength(6);

    const [autoChat, proChat, image, video, speech, transcription] = discovered!;

    expect(autoChat).toMatchObject({
      id: 'auto/default',
      name: 'Auto Default',
      contextWindow: 200000,
      discoveredSource: {
        kind: 'magpie',
        providerId: 'magpie',
        label: 'Auto Default · magpie',
        discoveredName: 'Auto Default',
      },
      discoveredMetadata: {
        mode: 'chat',
        contextWindow: 200000,
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      },
    });

    expect(proChat.discoveredMetadata).toMatchObject({
      mode: 'chat',
      contextWindow: 400000,
      efforts: ['medium', 'high', 'ultra', 'persistent'],
    });

    expect(image.discoveredMetadata).toMatchObject({
      mode: 'image_generation',
      nativeApi: 'openai-images',
      modalities: { input: ['text'], output: ['image'] },
    });

    expect(video.discoveredMetadata).toMatchObject({
      mode: 'video_generation',
      nativeApi: 'openai-videos',
      modalities: { input: ['text'], output: ['video'] },
    });

    expect(speech.discoveredMetadata).toMatchObject({
      mode: 'audio_speech',
      nativeApi: 'openai-audio-speech',
      modalities: { input: ['text'], output: ['audio'] },
    });

    expect(transcription.discoveredMetadata).toMatchObject({
      mode: 'audio_transcription',
      nativeApi: 'openai-audio-transcriptions',
      modalities: { input: ['audio'], output: ['text'] },
    });

    const models = mergeDiscoveredRuntimeModels([], discovered!, false, { authoritativeOrder: true });
    const provider = buildUserProvider(
      {
        id: 'magpie',
        name: 'Magpie',
        runtimes: {
          pi: {
            catalogPresetId: 'magpie',
            baseUrl: 'http://127.0.0.1:3425/v1',
            wireProtocol: 'openai-chat',
            models,
          },
        },
      },
      { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );

    expect(provider.routing.pi?.imageApi).toBe('openai-images');
    expect(provider.routing.pi?.videoApi).toBe('openai-videos');
    expect(provider.routing.pi?.modelsUrl).toBe('http://127.0.0.1:3425/v1/models?kind=all');
    expect(provider.models.pi?.find((m) => m.id === 'auto/default')?.efforts).toEqual([
      'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
    ]);
    expect(provider.models.pi?.find((m) => m.id === 'openai/gpt-5.6-pro')?.efforts).toEqual([
      'medium', 'high', 'ultra', 'persistent',
    ]);
    expect(provider.imageModels?.map((m) => m.id)).toEqual(['openai/gpt-image-1']);
    expect(provider.videoModels?.map((m) => m.id)).toEqual(['openai/sora-2']);
    expect(provider.audioModels?.map((m) => [m.id, m.mode])).toEqual([
      ['openai/gpt-4o-mini-tts', 'audio_speech'],
      ['openai/whisper-1', 'audio_transcription'],
    ]);
  });

  it('reconciles authoritative-order models in exact upstream order, prunes removed models, and keeps user toggles', () => {
    const initial = mergeDiscoveredRuntimeModels(
      [],
      parseModelsListResponse({
        data: [
          { id: 'm1', display_name: 'Model 1', owned_by: 'a', magpie_label: 'Model 1 · a', kind: 'chat' },
          { id: 'm2', display_name: 'Model 2', owned_by: 'a', magpie_label: 'Model 2 · a', kind: 'chat' },
          { id: 'm3', display_name: 'Model 3', owned_by: 'b', magpie_label: 'Model 3 · b', kind: 'chat' },
        ],
      })!,
      false,
      { authoritativeOrder: true },
    );

    const customized = initial.map((model) =>
      model.id === 'm2'
        ? { ...model, defaultEnabled: false, name: 'Custom M2', nameExplicit: true }
        : model,
    );

    expect(isAuthoritativeOrderRuntime({ catalogPresetId: 'magpie', models: customized }, 'magpie')).toBe(true);
    expect(isAuthoritativeOrderRuntime({ models: customized }, 'magpie-3bbf8227')).toBe(true);
    expect(isAuthoritativeOrderRuntime({ models: [{ id: 'gpt-4o', name: 'GPT-4o' }] }, 'other')).toBe(false);

    const refreshed = mergeDiscoveredRuntimeModels(
      customized,
      parseModelsListResponse({
        data: [
          { id: 'm3', display_name: 'Model 3', owned_by: 'b', magpie_label: 'Model 3 · b', kind: 'chat' },
          { id: 'm4', display_name: 'Model 4', owned_by: 'c', magpie_label: 'Model 4 · c', kind: 'image' },
          { id: 'm2', display_name: 'Model 2 Updated', owned_by: 'a', magpie_label: 'Model 2 Updated · a', kind: 'chat' },
        ],
      })!,
      false,
      { authoritativeOrder: true },
    );

    expect(refreshed.map((model) => model.id)).toEqual(['m3', 'm4', 'm2']);
    expect(refreshed.find((model) => model.id === 'm1')).toBeUndefined();
    expect(refreshed.find((model) => model.id === 'm2')).toMatchObject({
      id: 'm2',
      name: 'Custom M2',
      nameExplicit: true,
      defaultEnabled: false,
    });
    expect(refreshed.find((model) => model.id === 'm4')?.discoveredMetadata?.mode).toBe('image_generation');
  });
});
