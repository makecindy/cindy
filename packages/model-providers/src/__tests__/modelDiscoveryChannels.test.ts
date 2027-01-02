import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseModelsListResponse } from '../modelDiscovery.js';
import {
  mergeDiscoveredRuntimeModels,
  mergeModelMetadata,
  validModelMetadata,
  type DiscoveredModel,
  type ModelMetadata,
} from '../modelMetadataLayers.js';
import type { ProviderRuntimeModelConfig } from '../types.js';
import { buildUserProvider } from '../user-provider.js';
import { classifyModel, isAgentSelectableModel } from '../classification.js';
import { projectProviderMediaModels } from '../providerMediaModels.js';
import { BUNDLED_CATALOG } from '../catalog.js';

describe('shared provider discovery', () => {
  it('merges Ollama Cloud windows by exact slug and excludes models unavailable to chat', () => {
    const response = {
      data: [
        { id: 'beam' },
        { id: 'minimax-m3', context_length: 480_000 },
        { id: 'ambiguous' },
        { id: 'clef-2:35b-a3b' },
        { id: 'clef:27b' },
      ],
      models: [
        { slug: 'beam', context_window: 1_048_576, max_context_window: 1_048_576 },
        { slug: 'minimax-m3', context_window: 512_000 },
        { slug: 'hidden', context_window: 262_144 },
        { slug: 'clef-2:35b-a3b', context_window: 65_536, supported_in_api: false },
        { slug: 'clef:27b', supported_in_api: false },
        { slug: 'ambiguous', context_window: 32_768 },
        { slug: 'ambiguous', context_window: 65_536 },
      ],
    };
    const url = 'https://ollama.com/v1/models';
    const rows = parseModelsListResponse(response, url)!;
    expect(rows.map(model => [model.id, model.contextWindow])).toEqual([
      ['beam', 1_048_576],
      ['minimax-m3', 480_000],
      ['ambiguous', undefined],
    ]);
    expect(parseModelsListResponse(response, 'https://relay.example/v1/models')?.[0].contextWindow)
      .toBeUndefined();
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'ollama-cloud')!;
    const provider = buildUserProvider({ id: 'ollama-account', name: 'Ollama', runtimes: {
      pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: mergeDiscoveredRuntimeModels([], rows) },
    } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: BUNDLED_CATALOG.presets });
    expect(provider.models.pi?.find(model => model.id === 'beam')).toMatchObject({
      contextWindow: 1_048_576, contextWindowVerified: true,
    });
  });

  it('does not treat a paid request with zero token rates as a free model', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'vendor/example:free', pricing: { prompt: '0', completion: '0', request: '0.1' } },
      { id: 'vendor/free-example:free', pricing: { prompt: '0', completion: '0', request: '0' } },
    ] }, 'https://openrouter.ai/api/v1/models');
    expect(models?.[0].discoveredCost).toBeUndefined();
    expect(models?.[1].discoveredCost).toEqual({ input: 0, output: 0 });
  });

  it('keeps the QuickSilver model list and classifies specialized API models outside chat', () => {
    const baseUrl = 'https://api.quicksilverpro.io/v1';
    const response = { data: [
      { id: 'deepseek-v4.1-flash-1214', supported_apis: ['chat.completions', 'responses'] },
      { id: 'gemini-nano-banana-3', supported_apis: ['images.generations'] },
      { id: 'chatterbox-turbo', supported_apis: ['audio.speech'] },
      { id: 'whisper-large-v3-turbo', supported_apis: ['audio.transcriptions'] },
      { id: 'video-model', supported_apis: ['videos'] },
      { id: 'decision-model', supported_apis: ['systemone'] },
      { id: 'gemini-mixed', supported_apis: ['chat.completions', 'images.generations'] },
    ] };
    const discovered = parseModelsListResponse(response, baseUrl + '/models')!;
    expect(discovered.map(model => model.id)).toEqual(response.data.map(model => model.id));
    expect(discovered.map(model => model.discoveredMetadata?.mode)).toEqual([
      'chat', 'image_generation', 'audio_speech', 'audio_transcription', 'video_generation', 'evaluation', 'chat',
    ]);
    const rows = mergeDiscoveredRuntimeModels([
      { id: 'decision-model', name: 'Decision model', nativeApi: 'typesafe-system-one' },
    ], discovered);
    const provider = buildUserProvider({ id: 'custom-connection', name: 'Connection', runtimes: {
      pi: { baseUrl, models: rows, wireProtocol: 'openai-chat' },
    } });
    expect(provider.models.pi?.filter(model => isAgentSelectableModel(model, { userProvider: true }))
      .map(model => model.id)).toEqual(['deepseek-v4.1-flash-1214', 'gemini-mixed']);
    const decision = provider.models.pi?.find(model => model.id === 'decision-model')!;
    expect(decision).toMatchObject({ mode: 'evaluation', nativeApi: 'typesafe-system-one' });
    expect(classifyModel(decision)).toBe('decision');
    const lookalike = parseModelsListResponse(response, 'https://api.quicksilverpro.io.example.org/v1/models')!;
    expect(lookalike.every(model => model.discoveredMetadata?.mode === undefined)).toBe(true);
  });

  it('updates a specialized QuickSilver model when discovery reports chat support', () => {
    const endpoint = 'https://api.quicksilverpro.io/v1/models';
    const id = 'gemini-nano-banana-3';
    const previous = parseModelsListResponse({ data: [{ id, supported_apis: ['images.generations'] }] }, endpoint)!;
    const rows = mergeDiscoveredRuntimeModels([], previous);
    const refresh = parseModelsListResponse({ data: [{
      id, supported_apis: ['chat.completions', 'responses'],
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    }] }, endpoint)!;
    expect(mergeDiscoveredRuntimeModels(rows, refresh)[0]?.discoveredMetadata?.mode).toBe('chat');

    const imageOnly = parseModelsListResponse({ data: [{
      id, supported_apis: ['chat.completions'],
      architecture: { input_modalities: ['text'], output_modalities: ['image'] },
    }] }, endpoint)!;
    const provider = buildUserProvider({ id: 'connection', name: 'Connection', runtimes: {
      pi: { baseUrl: 'https://api.quicksilverpro.io/v1', models: mergeDiscoveredRuntimeModels(
        mergeDiscoveredRuntimeModels(rows, refresh), imageOnly,
      ) },
    } });
    const model = provider.models.pi?.[0];
    expect(model?.mode).toBe('image_generation');
    expect(isAgentSelectableModel(model!, { userProvider: true })).toBe(false);
  });

  it('projects OpenRouter text and image outputs into both pickers and respects explicit model settings', () => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const discovered = parseModelsListResponse({ data: [
      { id: 'pure', architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
      { id: 'mixed', architecture: { input_modalities: ['text'], output_modalities: ['text', 'image'] } },
      { id: 'reader', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    ] }, baseUrl + '/models')!;
    const models = mergeDiscoveredRuntimeModels([{ id: 'mixed', name: 'Mixed', defaultEnabled: false }], discovered);
    const project = (url: string, rows: ProviderRuntimeModelConfig[]) => buildUserProvider({
      id: 'connection', name: 'Connection', runtimes: { pi: { baseUrl: url, wireProtocol: 'openai-chat', models: rows } },
    });
    const provider = project(baseUrl, models);
    const chatIds = (rows: NonNullable<typeof provider.models.pi>) =>
      rows.filter(model => isAgentSelectableModel(model, { userProvider: true })).map(model => model.id).sort();
    expect(chatIds(provider.models.pi!)).toEqual(['mixed', 'reader']);
    expect(chatIds(project('https://OpenRouter.AI:443/api/v1/', models).models.pi!)).toEqual(['mixed', 'reader']);
    expect(projectProviderMediaModels(provider, BUNDLED_CATALOG.modelRegistry).imageModels?.map(model => model.id).sort())
      .toEqual(['mixed', 'pure']);
    expect(provider.models.pi?.find(model => model.id === 'mixed')).toMatchObject({ defaultEnabled: false });
    const override = models.map(model => model.id === 'mixed' ? { ...model, mode: 'image_generation' as const } : model);
    expect(chatIds(project(baseUrl, override).models.pi!)).toEqual(['reader']);
    expect(chatIds(project('https://proxy.example/v1', models).models.pi!)).toEqual(['reader']);
  });

  it('drops a stale discovered image mode when OpenRouter reports text output only', () => {
    const endpoint = 'https://openrouter.ai/api/v1/models';
    const previous = [{ id: 'reader', name: 'Reader', defaultEnabled: false,
      discoveredMetadata: { mode: 'image_generation', modalities: { input: ['image'], output: ['image'] } } }];
    const page = { data: [{ id: 'reader', architecture: { input_modalities: ['image'], output_modalities: ['text'] } }] };
    const refreshed = parseModelsListResponse(page, endpoint)!;
    const [reader] = mergeDiscoveredRuntimeModels(previous, refreshed);
    expect(reader?.discoveredMetadata?.mode).toBe('chat');
    expect(reader?.defaultEnabled).toBe(false);
    expect(mergeDiscoveredRuntimeModels([{ ...previous[0], mode: 'image_generation' }], refreshed)[0].mode)
      .toBe('image_generation');
    expect(mergeDiscoveredRuntimeModels(previous, parseModelsListResponse(page, 'https://mirror.example/v1/models')!)[0]
      .discoveredMetadata?.mode).toBe('image_generation');
  });

  it('excludes OpenRouter batch-only models from interactive discovery', () => {
    const discovered = parseModelsListResponse({ data: [
      { id: 'deepseek/deepseek-v4.1-flash-1214', endpoints: ['/api/v1/chat/completions', '/api/v1/responses'] },
      { id: 'deepseek/deepseek-v4.1-flash-1214:batch', endpoints: ['/api/v1/batches'] },
      { id: 'legacy-model' },
    ] }, 'https://openrouter.ai/api/v1/models')!;
    expect(discovered.map(model => model.id)).toEqual([
      'deepseek/deepseek-v4.1-flash-1214', 'legacy-model',
    ]);
    const models = mergeDiscoveredRuntimeModels([], discovered);
    const provider = buildUserProvider({ id: 'openrouter', name: 'OpenRouter', runtimes: {
      pi: { baseUrl: 'https://openrouter.ai/api/v1', models },
    } });
    expect(provider.models.pi?.map(model => model.id)).toEqual([
      'deepseek/deepseek-v4.1-flash-1214', 'legacy-model',
    ]);
  });

  it.each([
    ['https://opencode.ai/zen/go/v1/models', 'deepseek-v4.1-flash', 1_000_000],
    ['https://opencode.ai/inference/go/v1/models', 'deepseek-v4.1-flash', 1_000_000],
    ['https://opencode.ai/inference/go/openai/v1/models', 'deepseek-v4.1-flash', 1_000_000],
    ['https://opencode.ai/zen/v1/models', 'deepseek-v4.1-flash-free', 200_000],
    ['https://opencode.ai/inference/v1/models', 'deepseek-v4.1-flash-free', 200_000],
    ['https://opencode.ai/inference/openai/v1/models', 'deepseek-v4.1-flash-free', 200_000],
  ])('restores OpenCode MIME image input on refresh without changing user denials: %s', (sourceUrl, id, context) => {
    const discovered = parseModelsListResponse({ data: [
      { id, limit: { context, output: 32_000 },
        capabilities: { tools: { supported: true } },
        modalities: { input: ['text', 'image/jpeg', 'image/png', 'image/gif', 'image/webp'], output: ['text'] } },
      { id: 'deepseek-v4-pro', capabilities: { tools: { supported: false } },
        modalities: { input: ['text'], output: ['text'] } },
    ] }, sourceUrl)!;
    expect(discovered[0].discoveredMetadata).toMatchObject({ supportsImageInput: true,
      modalities: { input: ['text', 'image'], output: ['text'] } });
    const previous = [{ id, name: id, discoveredMetadata: { supportsImageInput: false } }];
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(previous, discovered)));
    const runtime = { baseUrl: sourceUrl.replace(/\/models$/, ''), models };
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'opencode', name: 'OpenCode', runtimes: { [agent]: runtime } });
      expect(provider.models[agent]?.find(model => model.id === id)).toMatchObject({
        supportsImageInput: true, supportsToolCalls: true,
        contextWindow: context, contextWindowMax: context, maxOutput: 32_000,
      });
      expect(provider.models[agent]?.find(model => model.id === 'deepseek-v4-pro'))
        .toMatchObject({ supportsImageInput: false, supportsToolCalls: false });
      const disabled = buildUserProvider({ id: 'opencode', name: 'OpenCode', runtimes: { [agent]: {
        ...runtime, models: models.map((model: typeof previous[number]) => ({ ...model, supportsImageInput: false })),
      } } });
      expect(disabled.models[agent]?.find(model => model.id === id)?.supportsImageInput).toBe(false);
    }
    expect(previous[0].discoveredMetadata.supportsImageInput).toBe(false);
  });

  it.each([
    ['https://opencode.ai/zen/v1/models', false],
    ['https://opencode.ai/inference/v1/models', false],
    ['https://opencode.ai/inference/openai/v1/models', false],
    ['https://opencode.ai/zen/go/v1/models', false],
    ['https://opencode.ai/inference/go/v1/models', false],
    ['https://opencode.ai/inference/go/openai/v1/models', false],
    ['https://proxy.example/zen/go/v1/models', true],
  ])('classifies OpenCode discovery without replacing model capabilities: %s', (sourceUrl, nonChatSelectable) => {
    const specialized = [
      { id: 'jev-1.16', type: 'decision' },
      { id: 'minimax-h3-video', type: 'video' },
      { id: 'minimax-h3-image', type: 'image' },
    ];
    const embedding = { id: 'text-embedding-3-small', type: 'embedding' };
    const discovered = parseModelsListResponse({ data: [
      ...specialized,
      embedding,
      { id: 'project-image', type: 'image', mode: 'image_generation' },
      { id: 'glm-5.3-fast', type: 'chat' },
      { id: 'legacy-model' },
    ] }, sourceUrl)!;
    const models = mergeDiscoveredRuntimeModels([], discovered);
    const runtime = { baseUrl: sourceUrl.replace(/\/models$/, ''), wireProtocol: 'openai-chat' as const, models };
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'opencode-probe', name: 'OpenCode', runtimes: { [agent]: runtime } });
      const chatIds = provider.models[agent]!
        .filter(model => isAgentSelectableModel(model, { userProvider: true }))
        .map(model => model.id);
      expect(chatIds).toEqual([
        ...(nonChatSelectable ? specialized.map(model => model.id) : []),
        'glm-5.3-fast',
        'legacy-model',
      ]);
      expect(provider.embeddingModels?.map(model => model.id)).toContain(embedding.id);
      expect(provider.imageModels?.map(model => model.id)).toContain('project-image');
    }
    const refreshed = mergeDiscoveredRuntimeModels(models, parseModelsListResponse({
      data: [{ id: 'jev-1.16', type: 'chat' }],
    }, sourceUrl)!);
    const provider = buildUserProvider({ id: 'opencode-probe', name: 'OpenCode', runtimes: {
      pi: { ...runtime, models: refreshed },
    } });
    expect(provider.models.pi?.some(model => model.id === 'jev-1.16' &&
      isAgentSelectableModel(model, { userProvider: true }))).toBe(true);
  });

  it('keeps coarse OpenCode media types while excluding document MIME from vision', () => {
    for (const sourceUrl of [
      'https://opencode.ai/zen/go/v1/models',
      'https://opencode.ai/inference/go/v1/models',
      'https://opencode.ai/inference/go/openai/v1/models',
      'https://opencode.ai/zen/v1/models',
      'https://opencode.ai/inference/v1/models',
      'https://opencode.ai/inference/openai/v1/models',
    ]) {
      const [model] = parseModelsListResponse({ data: [{ id: 'media-model', modalities: {
        input: ['text', 'audio/wav', 'video/mp4', 'application/pdf'], output: ['image/png', 'image'],
      } }] }, sourceUrl)!;
      expect(model.discoveredMetadata).toMatchObject({ supportsImageInput: false,
        modalities: { input: ['text', 'audio', 'video'], output: ['image'] } });
    }
  });

  it('uses the documented Anthropic model-list fields only on the official API', () => {
    const payload = { data: [{ id: 'claude-opus-5-5', max_input_tokens: 1_000_000, max_tokens: 131_072,
      capabilities: { image_input: { supported: true }, server_tools: { supported: true } } }] };
    const [official] = parseModelsListResponse(payload, 'https://api.anthropic.com/v1/models?limit=100')!;
    expect(official.discoveredMetadata).toMatchObject({
      contextWindow: 1_000_000, contextWindowMax: 1_000_000, maxOutputTokens: 131_072, supportsImageInput: true,
    });
    expect(official.discoveredMetadata?.supportsToolCalls).toBeUndefined();
    const [proxy] = parseModelsListResponse(payload, 'https://proxy.example/v1/models')!;
    expect(proxy.discoveredMetadata).toEqual({ contextWindow: 1_000_000 });
  });

  it('keeps missing or malformed tool and speed declarations unknown', () => {
    const payload = { data: [{ id: 'private-model', capabilities: { tools: { supported: 'false' } },
      service_tiers: [{}], additional_speed_tiers: [42] }] };
    const [model] = parseModelsListResponse(payload, 'https://opencode.ai/zen/go/v1/models')!;
    expect(model.discoveredMetadata?.supportsToolCalls).toBeUndefined();
    expect(model.discoveredMetadata?.supportsFastMode).toBeUndefined();
    expect(model.supportsUltrafastMode).toBeUndefined();
  });

  it.each([
    { input: ['text', 'application/pdf'], output: ['image/png'] },
    { input: ['text'], output: ['image/png'] },
  ])('does not infer OpenCode image input from PDF or output MIME: %j', modalities => {
    for (const sourceUrl of ['https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/zen/v1/models']) {
      const [model] = parseModelsListResponse({ data: [{ id: 'private-model', modalities }] },
        sourceUrl)!;
      expect(model.discoveredMetadata?.supportsImageInput).toBe(false);
    }
  });

  it.each([
    'https://proxy.example/v1/models',
    'https://opencode.ai.proxy.example/zen/go/v1/models',
    'https://opencode.ai/other/v1/models',
    'http://opencode.ai/zen/v1/models',
    'https://opencode.ai:8443/zen/v1/models',
    'https://opencode.ai.proxy.example/zen/v1/models',
    'https://proxy.example/zen/v1/models',
    undefined,
  ])('keeps MIME-only proxy declarations conservative: %s', sourceUrl => {
    const [model] = parseModelsListResponse({ data: [{ id: 'private-model',
      modalities: { input: ['text', 'image/jpeg'], output: ['text'] },
    }] }, sourceUrl)!;
    expect(model.discoveredMetadata?.supportsImageInput).toBe(false);
    expect(model.discoveredMetadata?.modalities).toBeUndefined();
  });

  it.each([{ supports_image_input: false }, { model_info: { supports_vision: false } },
    { capabilities: { vision: false } }])('keeps explicit OpenCode image denials ahead of MIME: %j', fields => {
    for (const sourceUrl of ['https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/zen/v1/models']) {
      const [model] = parseModelsListResponse({ data: [{ id: 'private-model', ...fields,
        modalities: { input: ['text', 'image/jpeg', 'audio/wav'], output: ['text', 'image/png'] },
      }] }, sourceUrl)!;
      expect(model.discoveredMetadata).toMatchObject({ supportsImageInput: false,
        modalities: { input: ['text', 'audio'], output: ['text', 'image'] } });
    }
  });

  it.each([
    'https://opencode.ai/zen/go/v1/models',
    'https://opencode.ai/inference/go/v1/models',
    'https://opencode.ai/inference/go/openai/v1/models',
    'https://opencode.ai/zen/v1/models',
    'https://opencode.ai/inference/v1/models',
    'https://opencode.ai/inference/openai/v1/models',
  ])('folds OpenCode MIME lists longer than 16 items before applying coarse modality limits: %s', sourceUrl => {
    const kimiInput = [
      'text',
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/heic', 'image/heif',
      'video/mp4', 'video/mpeg', 'video/mov', 'video/avi', 'video/x-flv', 'video/mpg',
      'video/webm', 'video/wmv', 'video/3gpp',
    ];
    const geminiInput = [
      ...kimiInput,
      'application/pdf',
      'audio/aac', 'audio/aiff', 'audio/alaw', 'audio/flac', 'audio/l16',
      'audio/m4a', 'audio/mp3', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav',
    ];
    const mediaOutput = [
      'text',
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/heic', 'image/heif',
      'audio/aac', 'audio/flac', 'audio/mp3', 'audio/mpeg', 'audio/ogg', 'audio/opus',
      'audio/wav', 'audio/webm', 'video/mp4',
    ];
    expect(kimiInput.length).toBeGreaterThan(16);
    expect(geminiInput.length).toBeGreaterThan(16);
    expect(mediaOutput.length).toBeGreaterThan(16);
    const discovered = parseModelsListResponse({ data: [
      { id: 'kimi-k3.2-flash', limit: { context: 1_048_576, output: 1_048_576 },
        modalities: { input: kimiInput, output: ['text'] } },
      { id: 'gemini-4-argon', limit: { context: 1_048_576, output: 65_536 },
        modalities: { input: geminiInput, output: mediaOutput } },
    ] }, sourceUrl)!;
    expect(discovered[0]?.discoveredMetadata).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: false,
      modalities: { input: ['text', 'image', 'video'], output: ['text'] },
    });
    expect(discovered[1]?.discoveredMetadata).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: true,
      modalities: { input: ['text', 'image', 'video', 'audio'], output: ['text', 'image', 'audio', 'video'] },
    });
    const stale = [
      { id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash', discoveredMetadata: { supportsImageInput: false } },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon',
        discoveredMetadata: { supportsImageInput: false, supportsAudioInput: false } },
    ];
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(stale, discovered)));
    const runtime = { baseUrl: sourceUrl.replace(/\/models$/, ''), models };
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'opencode', name: 'OpenCode', runtimes: { [agent]: runtime } });
      expect(provider.models[agent]?.find(model => model.id === 'kimi-k3.2-flash')).toMatchObject({
        supportsImageInput: true,
        supportsAudioInput: false,
        modalities: { input: ['text', 'image', 'video'], output: ['text'] },
      });
      expect(provider.models[agent]?.find(model => model.id === 'gemini-4-argon')).toMatchObject({
        supportsImageInput: true,
        supportsAudioInput: true,
        modalities: { input: ['text', 'image', 'video', 'audio'], output: ['text', 'image', 'audio', 'video'] },
      });
    }
  });

  it('leaves OpenCode image and audio capabilities unknown when modality lists exceed safe bounds', () => {
    const oversizedRaw = Array.from({ length: 129 }, (_, index) => `image/fmt-${index}`);
    const oversizedCoarse = Array.from({ length: 17 }, (_, index) => `modality_${index}`);
    for (const sourceUrl of ['https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/zen/v1/models']) {
      const [rawModel, coarseModel] = parseModelsListResponse({ data: [
        { id: 'raw-overflow', modalities: { input: oversizedRaw, output: ['text'] }, input_modalities: ['text'] },
        { id: 'coarse-overflow', modalities: { input: oversizedCoarse, output: ['text'] } },
      ] }, sourceUrl)!;
      for (const model of [rawModel, coarseModel]) {
        expect(model?.discoveredMetadata?.supportsImageInput).toBeUndefined();
        expect(model?.discoveredMetadata?.supportsAudioInput).toBeUndefined();
        expect(model?.discoveredMetadata?.modalities).toBeUndefined();
      }
    }
  });

  it.each([{ supports_audio_input: false }, { model_info: { supports_audio_input: false } }])(
    'keeps explicit OpenCode audio denials ahead of MIME: %j',
    fields => {
      for (const sourceUrl of ['https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/zen/v1/models']) {
        const [model] = parseModelsListResponse({ data: [{ id: 'private-model', ...fields,
          modalities: { input: ['text', 'image/jpeg', 'audio/wav'], output: ['text'] },
        }] }, sourceUrl)!;
        expect(model.discoveredMetadata).toMatchObject({
          supportsImageInput: true,
          supportsAudioInput: false,
          modalities: { input: ['text', 'image'], output: ['text'] },
        });
      }
    },
  );

  it.each([
    { context_length: '1000000' },
    { context_window: '1000000' },
    { max_context_length: '1000000' },
    { max_input_tokens: '1000000' },
    { contextWindow: '1000000' },
    { model_info: { max_input_tokens: '1000000' } },
    { limit: { context: '1000000' } },
  ])('normalizes string context limits through discovery, refresh, save and all engines: %j', fields => {
    const discovered = parseModelsListResponse({ data: [{ id: 'private-model', ...fields }] })!;
    expect(discovered[0]).toMatchObject({ contextWindow: 1_000_000,
      discoveredMetadata: { contextWindow: 1_000_000 } });
    const previous = [{ id: 'private-model', name: 'Private',
      discoveredMetadata: { contextWindow: 200_000 } }];
    const refreshed = mergeDiscoveredRuntimeModels(previous, discovered);
    const sparse = parseModelsListResponse({ data: [{ id: 'private-model' }] })!;
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(refreshed, sparse)));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = { baseUrl: 'https://relay.example/v1', models };
      expect(buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { [agent]: runtime } })
        .models[agent]?.[0]).toMatchObject({ contextWindow: 1_000_000, contextWindowVerified: true });
      expect(buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { [agent]: {
        ...runtime, models: [{ ...models[0], contextWindow: 128_000 }],
      } } }).models[agent]?.[0]?.contextWindow).toBe(128_000);
    }
    expect(previous[0].discoveredMetadata.contextWindow).toBe(200_000);
  });

  it.each(['', ' ', '1M', '1,000,000', '0', '-1', '0.5', '1000000.5', 'Infinity',
    'NaN', '0x100000', '1e6', '9007199254740992', true, {}, []])(
    'does not invent context limits from invalid values: %j', value => {
      for (const fields of [{ context_length: value }, { contextWindow: value },
        { model_info: { max_input_tokens: value } }, { limit: { context: value } }]) {
        const [model] = parseModelsListResponse({ data: [{ id: 'private-model', ...fields }] })!;
        expect(model.contextWindow).toBeUndefined();
        expect(model.discoveredMetadata?.contextWindow).toBeUndefined();
      }
    });

  it.each(['contextWindowMax', 'max_context_window'])(
    'normalizes string capacity without inventing a reported working window: %s', key => {
      const [model] = parseModelsListResponse({ data: [{ id: 'private-model', [key]: '1000000' }] })!;
      expect(model.discoveredMetadata?.contextWindowMax).toBe(1_000_000);
      expect(model.discoveredMetadata?.contextWindow).toBeUndefined();
      expect(model.contextWindow).toBeUndefined();
    });

  it('keeps output validation unchanged when normalizing nested context strings', () => {
    const [model] = parseModelsListResponse({ data: [{ id: 'private-model',
      limit: { context: '1000000', output: '8192' },
    }] })!;
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.discoveredMetadata?.maxOutputTokens).toBeUndefined();
  });

  it('preserves field precedence and skips invalid context aliases', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'first', context_length: '128000', context_window: 1_000_000,
        contextWindow: 2_000_000, limit: { context: 3_000_000 } },
      { id: 'second', context_length: 'invalid', context_window: ' 1000000 ' },
    ] })!;
    expect(models.map(model => model.contextWindow)).toEqual([128_000, 1_000_000]);
  });

  it('retains nested token limits through refresh and save without overriding user budgets', () => {
    const discovered = parseModelsListResponse({ data: [{ id: 'deepseek-v4.1-flash',
      limit: { context: 1_000_000, output: 384_000 },
    }] })!;
    expect(discovered[0]).toMatchObject({ contextWindow: 1_000_000,
      discoveredMetadata: { contextWindow: 1_000_000, maxOutputTokens: 384_000 } });
    const existing = [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek',
      discoveredMetadata: { contextWindow: 200_000, maxOutputTokens: 8192 } }];
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(existing, discovered)));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const runtime = { baseUrl: 'https://relay.example/v1', models };
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { [agent]: runtime } });
      expect(provider.models[agent]?.[0]).toMatchObject({
        contextWindow: 1_000_000, maxOutput: 384_000, contextWindowVerified: true,
      });
      const overridden = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { ...runtime, models: [{ ...models[0], contextWindow: 128_000, maxOutputTokens: 4096 }] },
      } });
      expect(overridden.models[agent]?.[0]).toMatchObject({ contextWindow: 128_000, maxOutput: 4096 });
    }
  });

  it.each([{ context_length: 128_000 }, { contextWindow: 128_000 }])(
    'keeps existing flat token fields ahead of nested limits: %j', fields => {
      const [model] = parseModelsListResponse({ data: [{ id: 'private-model',
        ...fields, max_output_tokens: 8192,
        limit: { context: 1_000_000, output: 384_000 },
      }] })!;
      expect(model).toMatchObject({ contextWindow: 128_000,
        discoveredMetadata: { contextWindow: 128_000, maxOutputTokens: 8192 } });
    });

  it('ignores invalid nested token limits independently and retains unknown-model defaults', () => {
    for (const value of [undefined, null, '', '1M', 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const [badContext, badOutput] = parseModelsListResponse({ data: [
        { id: 'private-model', limit: { context: value, output: 8192 } },
        { id: 'other-model', limit: { context: 128_000, output: value } },
      ] })!;
      expect(badContext.contextWindow).toBeUndefined();
      expect(badContext.discoveredMetadata?.contextWindow).toBeUndefined();
      expect(badContext.discoveredMetadata?.maxOutputTokens).toBe(8192);
      expect(badOutput.contextWindow).toBe(128_000);
      expect(badOutput.discoveredMetadata?.maxOutputTokens).toBeUndefined();
      const models = mergeDiscoveredRuntimeModels([], [badContext]);
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        pi: { baseUrl: 'https://relay.example/v1', models },
      } });
      expect(provider.models.pi?.[0]?.contextWindow).toBe(500_000);
      expect(provider.models.pi?.[0]?.contextWindowVerified).not.toBe(true);
    }
  });

  it('parses vLLM max_model_len (number or integer string) directly without detectProvider and projects without 500000 fallback', () => {
    for (const raw of [32_768, '32768', ' 32768 '] as const) {
      const parsed = parseModelsListResponse({
        data: [{ id: 'self-hosted-qwen', root: '/models/qwen', owned_by: 'vllm', max_model_len: raw }],
      })!;
      expect(parsed[0]).toMatchObject({
        id: 'self-hosted-qwen',
        contextWindow: 32_768,
        discoveredMetadata: { contextWindow: 32_768 },
      });
      const models = mergeDiscoveredRuntimeModels([], parsed);
      const provider = buildUserProvider({
        id: 'custom-vllm',
        name: 'Custom vLLM',
        runtimes: {
          pi: { baseUrl: 'http://127.0.0.1:8000/v1', models },
          'claude-code': { baseUrl: 'http://127.0.0.1:8000/v1', models },
        },
      });
      expect(provider.models.pi?.[0]?.contextWindow).toBe(32_768);
      expect(provider.models['claude-code']?.[0]?.contextWindow).toBe(32_768);
    }
  });

  it('ignores invalid max_model_len values including boolean, zero, negative, decimals, and non-numeric strings', () => {
    for (const bad of [true, false, 0, -1, 32_768.5, '32768.5', '32k', 'abc', '', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      const [model] = parseModelsListResponse({
        data: [{ id: 'vllm-bad-len', owned_by: 'vllm', max_model_len: bad }],
      })!;
      expect(model.contextWindow).toBeUndefined();
      expect(model.discoveredMetadata?.contextWindow).toBeUndefined();
      const models = mergeDiscoveredRuntimeModels([], [model]);
      const provider = buildUserProvider({
        id: 'custom-vllm',
        name: 'Custom vLLM',
        runtimes: { pi: { baseUrl: 'http://127.0.0.1:8000/v1', models } },
      });
      expect(provider.models.pi?.[0]?.contextWindow).toBe(500_000);
    }
  });

  it.each([
    { fields: { context_length: 131_072 }, expected: 131_072 },
    { fields: { context_window: 65_536 }, expected: 65_536 },
    { fields: { model_info: { max_input_tokens: 8_192 } }, expected: 8_192 },
    { fields: { contextWindow: 8_192 }, expected: 8_192 },
    { fields: { limit: { context: 8_192 } }, expected: 8_192 },
  ])('preserves all existing context fields ahead of max_model_len fallback: %j', ({ fields, expected }) => {
    const parsed = parseModelsListResponse({
      data: [{ id: 'vllm-priority-model', owned_by: 'vllm', ...fields, max_model_len: 131_072 }],
    })!;
    expect(parsed[0]).toMatchObject({
      contextWindow: expected,
      discoveredMetadata: { contextWindow: expected },
    });
    const models = mergeDiscoveredRuntimeModels([], parsed);
    const provider = buildUserProvider({
      id: 'custom-vllm',
      name: 'Custom vLLM',
      runtimes: {
        pi: { baseUrl: 'http://127.0.0.1:8000/v1', models },
        'claude-code': { baseUrl: 'http://127.0.0.1:8000/v1', models },
      },
    });
    expect(provider.models.pi?.[0]?.contextWindow).toBe(expected);
    expect(provider.models['claude-code']?.[0]?.contextWindow).toBe(expected);
  });

  it.each([
    { service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
    { additional_speed_tiers: ['fast', 'ultrafast'] },
  ])('keeps account speed tiers through discovery and JSON save: %j', fields => {
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([],
      parseModelsListResponse({ models: [{ slug: 'gpt-6.1-sol', ...fields }] })!)));
    const provider = buildUserProvider({ id: 'openai-one', name: 'Account',
      auth: { method: 'oauth', native: 'codex' }, runtimes: { codex: {
        baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models,
      } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(provider.models.codex![0]).toMatchObject({ supportsFastMode: true, supportsUltrafastMode: true });
    expect(models[0].discoveredMetadata).not.toHaveProperty('supportsUltrafastMode');
  });

  it.each([
    { contextWindow: 128000, contextWindowMax: 64000 },
    { context_window: 128000, contextWindowMax: 64000 },
    { contextWindow: 128000, max_context_window: 64000 },
    { model_info: { max_input_tokens: 128000 }, contextWindowMax: 64000 },
    { contextWindow: 128000, contextWindowMax: 64000, max_context_window: 32000 },
  ])('ignores a maximum smaller than the normalized working window: %j', fields => {
    const models = parseModelsListResponse({ data: [{ id: 'private-model', ...fields }] })!;
    expect(models[0].discoveredMetadata?.contextWindow).toBe(128000);
    expect(models[0].discoveredMetadata).not.toHaveProperty('contextWindowMax');
    const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
      'claude-code': { baseUrl: 'https://relay.example/v1', models },
    } });
    expect(provider.models['claude-code']?.[0]).toMatchObject({ contextWindow: 128000 });
    expect(provider.models['claude-code']?.[0].contextWindowMax).not.toBe(64000);
  });

  it.each(['contextWindowMax', 'max_context_window'])('retains a valid %s with or without a working window', key => {
    for (const fields of [{}, { contextWindow: 128000 }]) {
      const [model] = parseModelsListResponse({ data: [{ id: 'private-model', ...fields, [key]: 256000 }] })!;
      expect(model.discoveredMetadata?.contextWindowMax).toBe(256000);
    }
  });

  it('retains the working window when a refresh only reports maximum capacity', () => {
    const original = parseModelsListResponse({ data: [{ id: 'private-model',
      context_window: 272000, max_context_window: 1050000 }] })!;
    const refresh = parseModelsListResponse({ data: [{ id: 'private-model',
      max_context_window: 2000000 }] })!;
    expect(refresh[0].contextWindow).toBeUndefined();
    expect(refresh[0].discoveredMetadata?.contextWindow).toBeUndefined();
    const models = mergeDiscoveredRuntimeModels(original, refresh);
    expect(models[0].discoveredMetadata).toMatchObject({ contextWindow: 272000, contextWindowMax: 2000000 });
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } });
      expect(provider.models[agent]?.[0]).toMatchObject({ contextWindow: 272000, contextWindowMax: 2000000 });
    }
  });

  it.each([
    [{ context_window: 272000 }, { max_context_window: 64000 }],
    [{ context_window: 272000, max_context_window: 1050000 }, { contextWindowMax: 64000 }],
    [{ context_window: 32000, max_context_window: 64000 }, { context_window: 272000 }],
  ])('reconciles working and maximum windows after a sparse refresh: %j + %j', (before, refresh) => {
    const original = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
      { id: 'private-model', ...before },
    ] })!);
    const models = mergeDiscoveredRuntimeModels(original, parseModelsListResponse({ data: [
      { id: 'private-model', ...refresh },
    ] })!);
    expect(original[0].discoveredMetadata?.contextWindow).toBe(before.context_window);
    expect(models[0].discoveredMetadata?.contextWindow).toBe(272000);
    expect(models[0].discoveredMetadata).not.toHaveProperty('contextWindowMax');
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } });
      expect(provider.models[agent]?.[0].contextWindow).toBe(272000);
      expect(provider.models[agent]?.[0].contextWindowMax).toBeUndefined();
    }
  });

  it('retains maximum-only account capacity below the public working default', () => {
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{
      id: 'gpt-6-astra', max_context_window: 872000,
    }] })!);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      expect(provider.models[agent]?.[0]).toMatchObject({ contextWindow: 872000, contextWindowMax: 872000 });
      expect(provider.models[agent]?.[0].discoveredMetadata).toEqual({ contextWindowMax: 872000 });
    }
  });

  it('uses maximum-only discovery as an unverified working fallback without saving it as a report', () => {
    const discovered = parseModelsListResponse({ data: [{ id: 'private-model', max_context_window: 64000 }] })!;
    const models = mergeDiscoveredRuntimeModels([], discovered);
    expect(models[0].discoveredMetadata?.contextWindow).toBeUndefined();
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } });
      expect(provider.models[agent]?.[0]).toMatchObject({
        contextWindow: 64000, contextWindowMax: 64000, contextWindowVerified: false,
      });
      expect(provider.models[agent]?.[0].userModelConfig?.discoveredMetadata?.contextWindow).toBeUndefined();
    }
    const refreshed = mergeDiscoveredRuntimeModels(models, parseModelsListResponse({ data: [
      { id: 'private-model', context_window: 32000 },
    ] })!);
    const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
      pi: { baseUrl: 'https://relay.example/v1', models: refreshed },
    } });
    expect(provider.models.pi?.[0]).toMatchObject({ contextWindow: 32000, contextWindowMax: 64000, contextWindowVerified: true });
  });

  it('imports Vercel token prices, output capacity, image inputs and declared effort levels', () => {
    const models = parseModelsListResponse({ data: [{ id: 'vendor/new', name: 'New', type: 'language',
      context_window: 128000, max_tokens: 32000,
      modalities: { input: ['text', 'image'], output: ['text'] },
      reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'xhigh'] }],
      pricing: { input: '0.000001', output: '0.000003', input_cache_read: '0' },
    }] }, 'https://ai-gateway.vercel.sh/v1/models')!;
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'my-gateway', name: 'Gateway', runtimes: {
        [agent]: { baseUrl: 'https://ai-gateway.vercel.sh/v1', models },
      } });
      expect(provider.models[agent]?.[0]).toMatchObject({ supportsImageInput: true,
        contextWindow: 128000, maxOutput: 32000, efforts: ['low', 'medium', 'xhigh'],
        cost: { input: 1, output: 3, cacheRead: 0 } });
    }
  });
  it('keeps Google embedding models out of chat discovery while discovering conversational Gemini Live models as realtime', () => {
    const models = parseModelsListResponse({ models: [
      { name: 'models/gemini-3.5-flash', displayName: 'Gemini', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-4-live', displayName: 'Gemini 4 Live', supportedGenerationMethods: ['bidiGenerateContent'], inputTokenLimit: 131072, outputTokenLimit: 65536 },
      { name: 'models/gemini-3.8-live', displayName: 'Gemini 3.8 Live', supportedGenerationMethods: ['bidiGenerateContent'], inputTokenLimit: 131072, outputTokenLimit: 65536 },
      { name: 'models/gemini-4-live-translate', displayName: 'Gemini 4 Live Translate', supportedGenerationMethods: ['bidiGenerateContent'] },
      { name: 'models/gemini-3.5-transcribe-live', displayName: 'Gemini 3.5 Transcribe Live', supportedGenerationMethods: ['bidiGenerateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent', 'batchEmbedContents'] },
      { name: 'models/aqa', displayName: 'AQA', supportedGenerationMethods: ['generateAnswer'] },
    ] });
    expect(models?.map(model => model.id)).toEqual([
      'gemini-3.5-flash',
      'gemini-4-live',
      'gemini-3.8-live',
    ]);
    expect(models?.[1]).toMatchObject({
      id: 'gemini-4-live',
      name: 'Gemini 4 Live',
      contextWindow: 131072,
      discoveredMetadata: {
        mode: 'realtime',
        modalities: { input: ['audio', 'text'], output: ['audio', 'text'] },
        supportsToolCalls: true,
        maxOutputTokens: 65536,
      },
    });
  });
  it('keeps non-language Vercel models out of chat and does not treat per-image prices as tokens', () => {
    expect(parseModelsListResponse({ data: [{ id: 'vendor/image', type: 'image',
      modalities: { input: ['text'], output: ['image'] }, pricing: { output: '0.04' },
    }] }, 'https://ai-gateway.vercel.sh/v1/models')).toEqual([]);
  });
  it('preserves IDs on LiteLLM aliases and reads its declared model info', () => {
    const [m] = parseModelsListResponse({ data: [{ model_name: 'my-team-model',
      litellm_params: { model: 'provider/actual-id' },
      model_info: { max_input_tokens: 128000, max_output_tokens: 8192,
        supports_vision: true, supports_function_calling: true },
    }] })!;
    expect(m.id).toBe('my-team-model');
    expect(m.discoveredMetadata).toMatchObject({ contextWindow: 128000, maxOutputTokens: 8192,
      supportsImageInput: true, supportsToolCalls: true });
  });
  it('reads LM Studio keys/capabilities, and accepts plain compatible inventories', () => {
    expect(parseModelsListResponse({ models: [{ key: 'local/model', display_name: 'Local',
      max_context_length: 65536, capabilities: { vision: false, trained_for_tool_use: true },
    }] })?.[0]).toMatchObject({ id: 'local/model', name: 'Local', discoveredMetadata: {
      contextWindow: 65536, supportsImageInput: false, supportsToolCalls: true,
    } });
    for (const payload of [{ data: [{ id: 'local-id' }] }, { models: ['local-id'] }, ['local-id']]) {
      expect(parseModelsListResponse(payload)?.map(m => m.id)).toEqual(['local-id']);
      expect(parseModelsListResponse(payload)?.[0].discoveredMetadata?.supportsImageInput).toBeUndefined();
    }
  });
  it('does not invent prices for another host or overwrite explicit false', () => {
    const payload = { data: [{ id: 'new', supports_image_input: false,
      modalities: { input: ['text', 'image'], output: ['text'] }, pricing: { input: '1', output: '2' } }] };
    expect(parseModelsListResponse(payload, 'https://proxy.example/v1/models')?.[0])
      .toMatchObject({ discoveredMetadata: { supportsImageInput: false } });
    expect(parseModelsListResponse(payload, 'https://proxy.example/v1/models')?.[0].discoveredCost).toBeUndefined();
  });
  it('retains cached capabilities on ID-only refresh, while accepting explicit changes', () => {
    const old = [{ id: 'new', name: 'New', supportsImageInput: true, discoveredMetadata: {
      supportsImageInput: true, contextWindow: 64000,
    } }];
    const retained = mergeDiscoveredRuntimeModels(old, parseModelsListResponse({ data: [{ id: 'new' }] })!);
    expect(retained[0].discoveredMetadata).toEqual(old[0].discoveredMetadata);
    const updated = mergeDiscoveredRuntimeModels(retained, [{ id: 'new', name: 'New',
      discoveredMetadata: { supportsImageInput: false } }]);
    expect(updated[0].discoveredMetadata).toEqual({ supportsImageInput: false, contextWindow: 64000 });
    expect(updated[0].supportsImageInput).toBe(true);
  });
});


it('does not infer reasoning support from missing parameter names', () => {
  const models = parseModelsListResponse({ data: [
    { id: 'plain-model', supported_parameters: ['tools', 'temperature'], context_length: 32000 },
    { id: 'undocumented-model' },
    { id: 'reasoning-model', supported_parameters: ['tools', 'reasoning_effort'] },
  ] });
  expect(models?.[0]?.discoveredMetadata?.efforts).toBeUndefined();
  expect(models?.[1]?.discoveredMetadata?.efforts).toBeUndefined();
  expect(models?.[2]?.discoveredMetadata?.efforts).toBeUndefined();
});

describe('sparse reasoning discovery refresh', () => {
  it.each([
    { supported_parameters: ['max_tokens', 'tools'] },
    {},
  ])('restores known capabilities after an incomplete response: %j', fields => {
    const id = 'claude-fable-5-2';
    const existing = [{ id, name: id, discoveredMetadata: { efforts: [], contextWindow: 128000 } }];
    const discovered = parseModelsListResponse({ data: [{ id, ...fields }] })!;
    expect(discovered[0].discoveredMetadata?.efforts).toBeUndefined();
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels(existing, discovered)));
    expect(models[0].discoveredMetadata).not.toHaveProperty('efforts');
    expect(models[0].discoveredMetadata.contextWindow).toBe(128000);
    expect(existing[0].discoveredMetadata.efforts).toEqual([]);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const build = (rows: typeof models) => buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models: rows },
      } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models[agent]![0];
      const expected = build([{ id, name: id, discoveredMetadata: {} }]);
      expect(expected.efforts.length).toBeGreaterThan(0);
      expect(build(models)).toMatchObject({ efforts: expected.efforts, defaultEffort: expected.defaultEffort });
      for (const override of [{ efforts: ['low' as const], defaultEffort: 'low' as const }, { efforts: [], defaultEffort: null }]) {
        const manual = mergeDiscoveredRuntimeModels([{ ...existing[0], ...override }], discovered);
        expect(build(JSON.parse(JSON.stringify(manual)))).toMatchObject(override);
      }
    }
    const unknown = parseModelsListResponse({ data: [{ id: 'private-undocumented', ...fields }] })!;
    expect(buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { codex: {
      baseUrl: 'https://relay.example/v1', models: mergeDiscoveredRuntimeModels([], unknown),
    } } }).models.codex![0]).toMatchObject({ efforts: [], defaultEffort: null, effortsUnknown: true });
  });

  it.each([
    { reasoning: false },
    { model_info: { supports_reasoning: false } },
    { reasoning: { supportedEfforts: [] } },
    { reasoning: { supportedEfforts: ['low', 'high'] } },
  ])('keeps a fresh explicit declaration authoritative: %j', fields => {
    const id = 'claude-fable-5-2';
    const discovered = parseModelsListResponse({ data: [{ id, supported_parameters: ['tools'], ...fields }] })!;
    const expected = 'reasoning' in fields && typeof fields.reasoning === 'object'
      ? fields.reasoning.supportedEfforts : [];
    const models = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([
      { id, name: id, discoveredMetadata: { efforts: [] } },
    ], discovered)));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const model = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models[agent]![0];
      expect(model.efforts).toEqual(expected);
      expect(model.effortsUnknown).not.toBe(true);
    }
  });
});


describe('Sub2API Codex manifest reasoning', () => {
  it.each(['models', 'data'] as const)('imports declared efforts from the %s envelope into all engines', (envelope) => {
    for (const id of ['gpt-6-sol', 'gpt-6-luna', 'team-coding-model']) {
      const models = parseModelsListResponse({ [envelope]: [{
        ...(envelope === 'models' ? { slug: id } : { id }),
        display_name: id,
        supported_reasoning_levels: [{ effort: 'high', description: 'High' }, { effort: 'max', description: 'Maximum' }],
        default_reasoning_level: 'high',
      }] })!;
      expect(models[0].discoveredMetadata).toMatchObject({ efforts: ['high', 'max'], defaultEffort: 'high' });
      for (const agent of ['claude-code', 'codex', 'pi'] as const) {
        for (const modelRegistry of [undefined, BUNDLED_CATALOG.modelRegistry]) {
          const provider = buildUserProvider({ id: 'custom-sub2api', name: 'Sub2API', runtimes: {
            [agent]: { baseUrl: 'https://relay.example/v1', models: mergeDiscoveredRuntimeModels([], models) },
          } }, { modelRegistry });
          expect(provider.models[agent]?.[0]).toMatchObject({ id, efforts: ['high', 'max'], defaultEffort: 'high' });
        }
      }
    }
  });

  it('keeps absent, invalid, empty and none-only declarations distinct', () => {
    const entries = [
      {},
      { supported_reasoning_levels: null },
      { supported_reasoning_levels: [{ description: 'missing effort' }] },
      { supported_reasoning_levels: [] },
      { supported_reasoning_levels: [{ effort: 'none' }], default_reasoning_level: 'none' },
      { supported_reasoning_levels: ['none', 'low', 'high'], default_reasoning_level: 'high' },
      { supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], default_reasoning_level: null },
      { supported_reasoning_levels: ['future'] },
      { supported_reasoning_levels: ['none', 'future'] },
      { supported_reasoning_levels: ['high', { description: 'missing effort' }] },
    ];
    const models = parseModelsListResponse({ models: entries.map((entry, i) => ({ slug: `model-${i}`, ...entry })) })!;
    expect(models.map(model => model.discoveredMetadata?.efforts))
      .toEqual([undefined, undefined, undefined, [], [], ['low', 'high'], ['low', 'high'], undefined, [], undefined]);
    expect(models[4].discoveredMetadata?.defaultEffort).toBeNull();
    expect(models[5].discoveredMetadata?.defaultEffort).toBe('high');
    expect(models[6].discoveredMetadata?.defaultEffort).toBeNull();
  });

  it('preserves existing reasoning fields when both formats are present', () => {
    const [model] = parseModelsListResponse({ data: [{ id: 'gpt-6-sol',
      reasoning: { supportedEfforts: [], defaultEffort: null },
      supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'high',
    }] })!;
    expect(model.discoveredMetadata).toMatchObject({ efforts: [], defaultEffort: null });
  });

  it('imports reasoning_levels unless a supported declaration or explicit disable takes priority', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'levels-only', reasoning_levels: ['low', 'ultra', 'persistent', 'future', 'low'] },
      { id: 'supported-wins', supported_reasoning_levels: [{ effort: 'high' }], reasoning_levels: ['ultra'] },
      { id: 'disabled', reasoning: false, reasoning_levels: ['ultra'] },
      { id: 'empty-supported', supported_reasoning_levels: [], reasoning_levels: ['ultra'] },
      { id: 'direct', efforts: ['medium'], reasoning_levels: ['ultra'] },
      { id: 'unrecognized', reasoning_levels: ['future'] },
      { id: 'malformed', reasoning_levels: ['low', { effort: 'high' }] },
      { id: 'no-reasoning', supportsReasoning: false, reasoning_levels: ['high'] },
    ] })!;
    expect(models.map(model => model.discoveredMetadata?.efforts))
      .toEqual([['low', 'ultra', 'persistent'], ['high'], [], [], ['medium'], undefined, undefined, undefined]);
    const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: { codex: {
      baseUrl: 'https://relay.example/v1', models: mergeDiscoveredRuntimeModels([], models),
    } } });
    expect(provider.models.codex?.find(model => model.id === 'levels-only'))
      .toMatchObject({ efforts: ['low', 'ultra', 'persistent'] });
  });

  it.each([
    { supported_reasoning_levels: [{ effort: 'future' }] },
    { supported_reasoning_levels: ['future'] },
    { reasoning_levels: ['future'] },
  ])('keeps discovered efforts when a refresh reports unrecognized levels %j', fields => {
    const id = 'relay-model';
    const first = parseModelsListResponse({ data: [
      { id, reasoning_levels: ['low', 'high'], default_reasoning_level: 'high' },
    ] })!;
    const saved = mergeDiscoveredRuntimeModels([{ id, name: id,
      reasoningEfforts: ['medium'], reasoningDefaultEffort: 'medium' }], first);
    expect(saved[0].discoveredMetadata).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'high' });
    const refresh = parseModelsListResponse({ data: [{ id, ...fields }] })!;
    expect(refresh[0]).not.toHaveProperty('unrecognizedReasoningLevels');
    expect(refresh[0].discoveredMetadata?.supportsReasoning).toBeUndefined();
    const updated = mergeDiscoveredRuntimeModels(saved, JSON.parse(JSON.stringify(refresh)));
    expect(updated[0].discoveredMetadata).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'high' });
    expect(updated[0]).not.toHaveProperty('unrecognizedReasoningLevels');
    const restored = mergeDiscoveredRuntimeModels(updated, first);
    expect(restored[0].discoveredMetadata).toMatchObject({ efforts: ['low', 'high'], defaultEffort: 'high' });
    for (const models of [updated, restored]) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        codex: { baseUrl: 'https://relay.example/v1', models },
      } });
      expect(provider.models.codex?.[0]).toMatchObject({ efforts: ['medium'], defaultEffort: 'medium' });
    }
  });

  it.each([
    {},
    { reasoning_levels: [''] },
    { reasoning_levels: [{ effort: 'future' }] },
    { supported_reasoning_levels: [{ other: 'future' }] },
  ])('keeps discovered levels on an absent or malformed declaration %j', fields => {
    const id = 'relay-model';
    const saved: ProviderRuntimeModelConfig[] = [
      { id, name: id, discoveredMetadata: { efforts: ['high'], defaultEffort: 'high' } },
    ];
    const refresh = parseModelsListResponse({ data: [{ id, ...fields }] })!;
    expect(mergeDiscoveredRuntimeModels(saved, refresh)[0].discoveredMetadata)
      .toMatchObject({ efforts: ['high'], defaultEffort: 'high' });
  });

  it('respects explicit capability and default values alongside unknown levels', () => {
    const discovered = parseModelsListResponse({ data: [
      { id: 'disabled', supportsReasoning: false, supported_reasoning_levels: ['future'] },
      { id: 'unchanged', reasoning_levels: ['future'], default_reasoning_level: 'low' },
      { id: 'invalid', reasoning_levels: [{ value: 'future' }] },
      { id: 'mixed', reasoning_levels: ['high', 'future'] },
    ] })!;
    const previous: ProviderRuntimeModelConfig[] = discovered.map(({ id }) => ({
      id, name: id, discoveredMetadata: { efforts: ['medium'], defaultEffort: 'medium' },
    }));
    const models = mergeDiscoveredRuntimeModels(previous, discovered);
    expect(models[0].discoveredMetadata?.supportsReasoning).toBe(false);
    expect(models[0].discoveredMetadata?.efforts).toBeUndefined();
    expect(models[0].discoveredMetadata?.defaultEffort).toBe('medium');
    expect(models[1].discoveredMetadata).toEqual({ efforts: ['medium'], defaultEffort: 'low' });
    expect(models[2].discoveredMetadata).toEqual(previous[2].discoveredMetadata);
    expect(models[3].discoveredMetadata?.efforts).toEqual(['high']);
  });

  it('applies the same rule to Sub2API values and OpenCode Go effort strings', () => {
    const levels = ['high', 'future', 'low', 'high'];
    const models = parseModelsListResponse({ data: [
      { id: 'sub2api', reasoningEfforts: levels.map(value => ({ value })) },
      { id: 'go', capabilities: { reasoning: { supported: true, effort: levels } } },
      { id: 'go-disabled', capabilities: { reasoning: { supported: false, effort: levels } } },
    ] }, 'https://opencode.ai/zen/go/v1/models')!;
    expect(models.map(model => model.discoveredMetadata?.efforts)).toEqual([['high', 'low'], ['high', 'low'], []]);
  });
});

describe('string-array reasoning effort declarations', () => {
  const vercelUrl = 'https://ai-gateway.vercel.sh/v1/models';
  const entries = [
    ['reasoning.supportedEfforts', (values: unknown) => ({
      record: { reasoning: { supportedEfforts: values } }, sourceUrl: undefined as string | undefined,
    })],
    ['reasoning.supported_efforts', (values: unknown) => ({
      record: { reasoning: { supported_efforts: values } }, sourceUrl: undefined as string | undefined,
    })],
    ['record.supported_efforts', (values: unknown) => ({
      record: { supported_efforts: values }, sourceUrl: undefined as string | undefined,
    })],
    ['Vercel reasoning_options', (values: unknown) => ({
      record: { type: 'language', reasoning_options: [{ type: 'effort', values }] }, sourceUrl: vercelUrl,
    })],
  ] as const;
  const discover = (entry: (typeof entries)[number][1], values: unknown, extra: Record<string, unknown> = {}) => {
    const { record, sourceUrl } = entry(values);
    return parseModelsListResponse({ data: [{ id: 'x', ...record, ...extra }] }, sourceUrl)![0].discoveredMetadata;
  };

  it.each(entries)('keeps known levels in supplier order and drops unknown duplicates for %s', (_name, entry) => {
    expect(discover(entry, ['low', 'high', 'future', 'low'])?.efforts).toEqual(['low', 'high']);
  });

  it.each(entries)('returns undefined for all-unknown levels for %s', (_name, entry) => {
    expect(discover(entry, ['future'])?.efforts).toBeUndefined();
  });

  it.each(entries)('returns [] for none-only and none plus unknown levels for %s', (_name, entry) => {
    expect(discover(entry, ['none'])?.efforts).toEqual([]);
    expect(discover(entry, ['none', 'future'])?.efforts).toEqual([]);
  });

  it.each(entries)('returns [] for an explicit empty declaration for %s', (_name, entry) => {
    expect(discover(entry, [])?.efforts).toEqual([]);
  });

  it.each(entries)('returns undefined for malformed levels for %s', (_name, entry) => {
    expect(discover(entry, ['low', 42])?.efforts).toBeUndefined();
    expect(discover(entry, [{ value: 'low' }])?.efforts).toBeUndefined();
    expect(discover(entry, 'low')?.efforts).toBeUndefined();
  });

  it('returns undefined when a Vercel effort option has no values', () => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x', type: 'language',
      reasoning_options: [{ type: 'effort' }] }] }, vercelUrl)!;
    expect(model.discoveredMetadata?.efforts).toBeUndefined();
  });

  it.each([
    ['reasoning.supportedEfforts', (values: unknown) => ({ reasoning: { supportedEfforts: values } })],
    ['reasoning.supported_efforts', (values: unknown) => ({ reasoning: { supported_efforts: values } })],
    ['record.supported_efforts', (values: unknown) => ({ supported_efforts: values })],
  ])('does not let a lower field overwrite an invalid higher field for %s', (_name, build) => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x', ...build(['future']),
      supported_reasoning_levels: [{ effort: 'high' }] }] })!;
    expect(model.discoveredMetadata?.efforts).toBeUndefined();
  });

  it('does not let an explicit reasoning denial overwrite invalid Vercel values', () => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x', type: 'language', reasoning: false,
      reasoning_options: [{ type: 'effort', values: ['future'] }] }] }, vercelUrl)!;
    expect(model.discoveredMetadata?.efforts).toBeUndefined();
  });

  it.each([
    ['reasoning.supportedEfforts', { reasoning: { supportedEfforts: ['future'] } }, undefined],
    ['reasoning.supported_efforts', { reasoning: { supported_efforts: ['future'] } }, undefined],
    ['record.supported_efforts', { supported_efforts: ['future'] }, undefined],
    ['Vercel reasoning_options', { type: 'language', reasoning_options: [{ type: 'effort', values: ['future'] }] }, vercelUrl],
    ['OpenCode Go effort', { capabilities: { reasoning: { supported: true, effort: ['future'] } } }, 'https://opencode.ai/zen/go/v1/models'],
    ['OpenCode Go malformed effort', { capabilities: { reasoning: { supported: true, effort: ['low', 42] } } }, 'https://opencode.ai/zen/go/v1/models'],
    ['supported_reasoning_levels objects', { supported_reasoning_levels: [{ effort: 'future' }] }, undefined],
    ['supported_reasoning_levels strings', { supported_reasoning_levels: ['future'] }, undefined],
    ['supported_reasoning_levels malformed', { supported_reasoning_levels: [{ other: 'future' }] }, undefined],
    ['reasoningEfforts objects', { reasoningEfforts: [{ value: 'future' }] }, undefined],
    ['reasoningEfforts malformed', { reasoningEfforts: [{ label: 'High' }] }, undefined],
  ])('does not let reasoning_levels override invalid or unknown higher-priority %s', (_name, fields, sourceUrl) => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x', ...fields, reasoning_levels: ['ultra'] }] }, sourceUrl)!;
    expect(model.discoveredMetadata?.efforts).toBeUndefined();
  });

  it.each([
    ['supported_reasoning_levels', { supported_reasoning_levels: ['future'] }],
    ['reasoning_levels', { reasoning_levels: ['future'] }],
  ])('does not leak supportsReasoning from lower-priority %s when a higher field is declared', (_name, lower) => {
    const id = 'x';
    const [model] = parseModelsListResponse({ data: [{ id,
      reasoning: { supportedEfforts: ['low', 42] }, ...lower }] })!;
    expect(model.discoveredMetadata).toEqual({});
    const saved: ProviderRuntimeModelConfig[] = [
      { id, name: id, discoveredMetadata: { efforts: ['high'], defaultEffort: 'high' } },
    ];
    expect(mergeDiscoveredRuntimeModels(saved, [model])[0].discoveredMetadata)
      .toMatchObject({ efforts: ['high'], defaultEffort: 'high' });
  });

  it('does not leak supportsReasoning from reasoning_levels when supported_reasoning_levels or Vercel effort values win', () => {
    const [supported] = parseModelsListResponse({ data: [{ id: 'x',
      supported_reasoning_levels: [{ effort: 'high' }], reasoning_levels: ['future'] }] })!;
    expect(supported.discoveredMetadata).toEqual({ efforts: ['high'] });
    const [vercel] = parseModelsListResponse({ data: [{ id: 'x', type: 'language',
      reasoning_options: [{ type: 'effort', values: ['future'] }], reasoning_levels: ['future'] }] }, vercelUrl)!;
    expect(vercel.discoveredMetadata).toEqual({ mode: 'chat' });
    const [sub2api] = parseModelsListResponse({ data: [{ id: 'x',
      reasoningEfforts: [{ value: 'future' }], reasoning_levels: ['future'] }] })!;
    expect(sub2api.discoveredMetadata).toEqual({});
  });

  it.each([
    { fields: { supported_reasoning_levels: ['future'], reasoning: false }, efforts: [] },
    { fields: { reasoningEfforts: ['future'], reasoning: false }, efforts: [] },
    { fields: { supported_reasoning_levels: ['future'], reasoningEfforts: ['high'] }, efforts: ['high'] },
    { fields: { supported_reasoning_levels: ['future'], reasoningEfforts: [{ value: 'high' }], reasoning: false }, efforts: ['high'] },
  ])('preserves existing fallback after unknown levels $fields', ({ fields, efforts }) => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x', ...fields }] })!;
    expect(model.discoveredMetadata).toEqual({ efforts });
  });

  it.each([['none'], ['none', 'future']].map(levels => ({ levels })))(
    'keeps Codex catalog and saved efforts for off-only reasoning_levels $levels', ({ levels }) => {
      const id = 'gpt-6.3-astra';
      const discovered = parseModelsListResponse({ data: [{ id, reasoning_levels: levels }] })!;
      expect(discovered[0].discoveredMetadata).toEqual({});
      const build = (existing: ProviderRuntimeModelConfig[]) => buildUserProvider({
        id: 'relay', name: 'Relay', runtimes: { codex: { baseUrl: 'https://relay.example/v1',
          models: mergeDiscoveredRuntimeModels(existing, discovered),
        } },
      }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.codex![0];
      expect(build([])).toMatchObject({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' });
      expect(build([{ id, name: id, discoveredMetadata: { efforts: ['high'], defaultEffort: 'high' } }]))
        .toMatchObject({ efforts: ['high'], defaultEffort: 'high' });

      const custom = parseModelsListResponse({ data: [
        { id: 'custom-m', supportsReasoning: true, reasoning_levels: levels },
      ] })!;
      expect(custom[0].discoveredMetadata).toEqual({ supportsReasoning: true });
      const customBuilt = buildUserProvider({
        id: 'relay', name: 'Relay', runtimes: { pi: { baseUrl: 'https://relay.example/v1',
          models: mergeDiscoveredRuntimeModels([], custom),
        } },
      }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.pi![0];
      expect(customBuilt.supportsReasoning).toBe(true);
      expect(customBuilt.efforts).toEqual([]);
      expect(customBuilt.reasoningOffEffort).toBeUndefined();

      const goUrl = 'https://opencode.ai/zen/go/v1/models';
      const goDiscovered = parseModelsListResponse({ data: [
        { id: 'go-m', capabilities: { reasoning: { supported: true } }, reasoning_levels: levels },
        { id: 'go-saved', reasoning_levels: levels },
      ] }, goUrl)!;
      expect(goDiscovered[0].discoveredMetadata).toEqual({ supportsReasoning: true });
      expect(goDiscovered[1].discoveredMetadata).toEqual({});
      const goMerged = mergeDiscoveredRuntimeModels([
        { id: 'go-saved', name: 'go-saved', discoveredMetadata: { efforts: ['low', 'high'] } },
      ], goDiscovered);
      expect(goMerged.find(model => model.id === 'go-saved')?.discoveredMetadata)
        .toEqual({ efforts: ['low', 'high'] });
      const goBuilt = buildUserProvider({
        id: 'relay', name: 'Relay', runtimes: { pi: { baseUrl: 'https://opencode.ai/zen/go/v1',
          models: goMerged,
        } },
      }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.pi!;
      expect(goBuilt.find(model => model.id === 'go-m')?.reasoningOffEffort).toBeUndefined();
      expect(goBuilt.find(model => model.id === 'go-saved')?.reasoningOffEffort).toBeUndefined();
      expect(goBuilt.find(model => model.id === 'go-saved')?.efforts).toEqual(['low', 'high']);
    },
  );

  it('keeps a known defaultEffort and drops an unknown one alongside normalized levels', () => {
    const [model] = parseModelsListResponse({ data: [{ id: 'x',
      reasoning: { supportedEfforts: ['low', 'future'], defaultEffort: 'future' } }] })!;
    expect(model.discoveredMetadata?.efforts).toEqual(['low']);
    expect(model.discoveredMetadata?.defaultEffort).toBeUndefined();
    const [known] = parseModelsListResponse({ data: [{ id: 'x',
      reasoning: { supportedEfforts: ['low', 'future'], defaultEffort: 'low' } }] })!;
    expect(known.discoveredMetadata?.defaultEffort).toBe('low');
  });
});

describe('Sub2API Grok model discovery', () => {
  it.each(['grok-4.6', 'grok-4.7', 'team-grok'])('imports and refreshes %s without rewriting user choices', id => {
    const payload = { data: [{ id, supportsReasoningEffort: true, reasoningEffort: 'high',
      reasoningEfforts: [
        { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High', default: true }, { value: 'xhigh', label: 'xHigh' },
      ],
    }] };
    const discovered = parseModelsListResponse(payload)!;
    expect(discovered[0].discoveredMetadata).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
    });
    const models = mergeDiscoveredRuntimeModels([{ id, name: 'My model', discoveredMetadata: {} }], discovered);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const config = { id: 'sub2api', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models },
      } };
      const provider = buildUserProvider(JSON.parse(JSON.stringify(config)));
      expect(provider.models[agent]?.[0]).toMatchObject({ id,
        efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
      });
    }
    const overridden = mergeDiscoveredRuntimeModels([{ id, name: id, reasoning: false }], discovered);
    expect(buildUserProvider({ id: 'sub2api', name: 'Relay', runtimes: {
      codex: { baseUrl: 'https://relay.example/v1', models: overridden },
    } }).models.codex?.[0]).toMatchObject({ efforts: [], defaultEffort: null });
  });

  it('does not invent levels from the support flag and respects explicit disabling', () => {
    const models = parseModelsListResponse({ data: [
      { id: 'unknown', supportsReasoningEffort: true, reasoningEffort: 'high' },
      { id: 'disabled', supportsReasoningEffort: false, reasoningEfforts: [{ value: 'high' }] },
      { id: 'empty', supportsReasoningEffort: true, reasoningEfforts: [] },
      { id: 'invalid', reasoningEfforts: [{ label: 'High' }] },
      { id: 'strings', reasoningEfforts: ['low', 'high'], reasoningEffort: null },
      { id: 'canonical', reasoning: { supportedEfforts: ['low'], defaultEffort: null },
        reasoningEfforts: [{ value: 'high' }], reasoningEffort: 'high' },
    ] })!;
    expect(models.map(model => model.discoveredMetadata?.efforts))
      .toEqual([undefined, [], [], undefined, ['low', 'high'], ['low']]);
    expect(models[4].discoveredMetadata?.defaultEffort).toBeNull();
    expect(models[5].discoveredMetadata?.defaultEffort).toBeNull();
  });
});

describe('Sub2API manifest capabilities', () => {
  it('preserves vision, Fast and capacity separately through save and refresh for every engine', () => {
    const discovered = parseModelsListResponse({ models: [{ slug: 'private-model',
      context_window: 272000, max_context_window: 1050000,
      input_modalities: ['text', 'image'], service_tiers: [{ id: 'priority', name: 'Fast' }],
    }] })!;
    const saved = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([], discovered)));
    const refreshed = mergeDiscoveredRuntimeModels(saved, parseModelsListResponse({ data: [{ id: 'private-model' }] })!);
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({ id: 'relay', name: 'Relay', runtimes: {
        [agent]: { baseUrl: 'https://relay.example/v1', models: refreshed },
      } });
      expect(provider.models[agent]?.[0]).toMatchObject({ contextWindow: 272000,
        contextWindowMax: 1050000, supportsFastMode: true, supportsImageInput: true });
    }
  });
  it('distinguishes omitted, malformed, disabled and explicit canonical capability fields', () => {
    const values = [ {}, { input_modalities: [null], service_tiers: [{}], max_context_window: -1 },
      { input_modalities: [], service_tiers: [] },
      { supports_image_input: false, supports_fast_mode: false,
        input_modalities: ['image'], service_tiers: [{ id: 'priority' }] },
      { context_window: 100000, max_context_window: 32000 },
    ];
    const models = parseModelsListResponse({ models: values.map((value, i) => ({ slug: `model-${i}`, ...value })) })!;
    expect(models.map(m => m.discoveredMetadata?.supportsImageInput)).toEqual([undefined, undefined, false, false, undefined]);
    expect(models.map(m => m.discoveredMetadata?.supportsFastMode)).toEqual([undefined, undefined, false, false, undefined]);
    expect(models.every(m => m.discoveredMetadata?.contextWindowMax === undefined)).toBe(true);
  });
});

describe('mergeDiscoveredRuntimeModels 排序', () => {
  it('新发现的型号排在已有型号之前，已有型号位置不动', () => {
    const existing = [
      { id: 'old-b', name: 'Old B' },
      { id: 'old-a', name: 'Old A' },
    ];
    const merged = mergeDiscoveredRuntimeModels(existing, [
      { id: 'old-a', name: 'Old A' },
      { id: 'new-1', name: 'New 1' },
      { id: 'old-b', name: 'Old B' },
      { id: 'new-2', name: 'New 2' },
    ]);
    expect(merged.map((model) => model.id)).toEqual(['new-1', 'new-2', 'old-b', 'old-a']);
  });
});

describe('Magpie discovery pricing and refresh cleanup', () => {
  it.each([
    {
      id: 'team-route',
      extra: 'persistent',
      declaredDefault: 'medium',
      efforts: ['high', 'persistent', 'medium'],
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-6.3-astra',
      extra: 'future',
      declaredDefault: 'future',
      efforts: ['high', 'medium'],
      defaultEffort: 'high',
    },
  ])('refreshes $id with just its recognized manifest levels', ({ id, extra, declaredDefault, efforts, defaultEffort }) => {
    const discovered = parseModelsListResponse({ data: [{ id, magpie_label: 'Astra · QA', owned_by: 'codex',
      supported_reasoning_levels: ['high', extra, 'medium', 'high'].map(effort => ({ effort })),
      default_reasoning_level: declaredDefault,
    }] })!;
    const build = (existing: ProviderRuntimeModelConfig[]) => buildUserProvider({
      id: 'magpie', name: 'Magpie', runtimes: { codex: { baseUrl: 'https://magpie.example/v1',
        models: mergeDiscoveredRuntimeModels(existing, discovered),
      } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }).models.codex![0];
    expect(build([])).toMatchObject({ id, opaqueModelId: true, efforts, defaultEffort });
    expect(build([{ id, name: id, reasoning: false }])).toMatchObject({ efforts: [], defaultEffort: null });
  });

  it.each([
    'https://magpie.example/v1/models',
    undefined,
  ])('parses Magpie OpenRouter-format pricing into discoveredCost regardless of sourceUrl (%s)', (sourceUrl) => {
    const models = parseModelsListResponse({
      data: [
        {
          id: 'fixed-group',
          magpie_label: 'Claude Sonnet · Channel A',
          owned_by: 'anthropic',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: '0.0000003',
            input_cache_write: '0.00000375',
          },
        },
        {
          id: 'mixed-group',
          magpie_label: 'Smart Routing · Mix',
          owned_by: 'magpie',
        },
        {
          id: 'invalid-group',
          magpie_label: 'Broken · Channel B',
          owned_by: 'openai',
          pricing: { prompt: '', completion: '-1' },
        },
      ],
    }, sourceUrl)!;

    expect(models[0]).toMatchObject({
      id: 'fixed-group',
      opaqueModelId: true,
      discoveredCost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });
    expect(models[1].opaqueModelId).toBe(true);
    expect(models[1].discoveredCost).toBeUndefined();
    expect(models[2].opaqueModelId).toBe(true);
    expect(models[2].discoveredCost).toBeUndefined();
  });

  it('clears stale discoveredCost on refresh when pricing disappears while keeping unlisted models intact', () => {
    const initial = mergeDiscoveredRuntimeModels([], parseModelsListResponse({
      data: [
        {
          id: 'group-a',
          magpie_label: 'Group A',
          owned_by: 'anthropic',
          pricing: { prompt: '0.000003', completion: '0.000015' },
        },
        {
          id: 'group-unlisted',
          magpie_label: 'Unlisted',
          owned_by: 'openai',
          pricing: { prompt: '0.000002', completion: '0.000008' },
        },
      ],
    })!);
    const refreshed = mergeDiscoveredRuntimeModels(initial, parseModelsListResponse({
      data: [
        {
          id: 'group-a',
          magpie_label: 'Group A (mixed)',
          owned_by: 'magpie',
        },
      ],
    })!);
    const provider = buildUserProvider({
      id: 'custom-magpie',
      name: 'Magpie',
      runtimes: { 'claude-code': { baseUrl: 'https://magpie.example', models: refreshed } },
    });
    const refreshedGroup = provider.models['claude-code']?.find((m) => m.id === 'group-a');
    const unlistedGroup = provider.models['claude-code']?.find((m) => m.id === 'group-unlisted');
    expect(refreshedGroup?.opaqueModelId).toBe(true);
    expect(refreshedGroup?.cost).toBeUndefined();
    expect(unlistedGroup?.cost).toEqual({ input: 2, output: 8 });
  });
});

describe('Nous and OpenCode dynamic discovery pricing', () => {
  it('parses Nous OpenRouter-format USD/token pricing through refresh, JSON save and all engines', () => {
    const sourceUrl = 'https://inference-api.nousresearch.com/v1/models';
    const discovered = parseModelsListResponse({
      data: [
        {
          id: 'qwen/qwen4-35b-a3b',
          name: 'Qwen4 35B A3B',
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          pricing: {
            prompt: '0.0000000600',
            completion: '0.0000003600',
            input_cache_read: '0.0000000030',
            input_cache_write: '0.0000000750',
          },
        },
        {
          id: 'stealth/tinsel-alpha',
          name: 'Tinsel Alpha',
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          pricing: { prompt: '0.0000000000', completion: '0.0000000000' },
        },
        {
          id: 'vendor/speech-model',
          name: 'Speech',
          architecture: { input_modalities: ['text'], output_modalities: ['speech'] },
          pricing: { prompt: '0.000015', completion: '0.000060' },
        },
      ],
    }, sourceUrl)!;

    expect(discovered[0].discoveredCost).toEqual({
      input: 0.06,
      output: 0.36,
      cacheRead: 0.003,
      cacheWrite: 0.075,
    });
    expect(discovered[1].discoveredCost).toEqual({ input: 0, output: 0 });
    expect(discovered[2].discoveredCost).toBeUndefined();

    const saved = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([], discovered)));
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const provider = buildUserProvider({
        id: 'nous',
        name: 'Nous Research (Hermes)',
        runtimes: { [agent]: { baseUrl: 'https://inference-api.nousresearch.com/v1', models: saved } },
      });
      expect(provider.models[agent]?.find((m) => m.id === 'qwen/qwen4-35b-a3b')?.cost).toEqual({
        input: 0.06,
        output: 0.36,
        cacheRead: 0.003,
        cacheWrite: 0.075,
      });
      expect(provider.models[agent]?.find((m) => m.id === 'stealth/tinsel-alpha')?.cost).toEqual({
        input: 0,
        output: 0,
      });
      expect(provider.models[agent]?.find((m) => m.id === 'vendor/speech-model')?.cost).toBeUndefined();
    }

    for (const badUrl of [
      'https://inference-api.nousresearch.com.evil.example/v1/models',
      'http://inference-api.nousresearch.com/v1/models',
      'https://user:pass@inference-api.nousresearch.com/v1/models',
      'https://inference-api.nousresearch.com/v2/models',
    ]) {
      const [rejected] = parseModelsListResponse({
        data: [{ id: 'qwen/qwen4-35b-a3b', pricing: { prompt: '0.000001', completion: '0.000002' } }],
      }, badUrl)!;
      expect(rejected.discoveredCost, badUrl).toBeUndefined();
    }
  });

  it.each([
    'https://opencode.ai/zen/v1/models',
    'https://opencode.ai/inference/v1/models',
    'https://opencode.ai/zen/go/v1/models',
    'https://opencode.ai/inference/go/v1/models',
  ])('parses OpenCode cost.text USD/MTok pricing without non-chat leakage (%s)', (sourceUrl) => {
    const discovered = parseModelsListResponse({
      data: [
        {
          id: 'claude-haiku-5-5',
          type: 'chat',
          cost: {
            text: {
              input: {
                price: 0.1,
                cache: { read: 0.01, write: 0.125 },
                overrides: [{ when: { context: { gt: 100000 } }, price: 0.5, cache: { read: 0.05, write: 0.625 } }],
              },
              output: { price: 0.5, overrides: [{ when: { context: { gt: 100000 } }, price: 2.5 }] },
            },
          },
        },
        {
          id: 'mimo-v2.6-flash-free',
          type: 'chat',
          cost: { text: { input: { price: '-0', cache: { read: -0 } }, output: { price: 0 } } },
        },
        {
          id: 'jev-1.13',
          type: 'decision',
          cost: { text: { input: { price: 0.2 }, output: { price: 0.8 } } },
        },
        {
          id: 'gpt-image-2.5-sunburst',
          type: 'image',
          cost: { text: { input: { price: 5 }, output: { price: 10 } }, image: { output: { price: 0.04 } } },
        },
        {
          id: 'gpt-live-1',
          type: 'realtime',
          cost: { audio: { input: { unit: 'minute', price: 0.05 } } },
        },
        {
          id: 'bad-unit-model',
          type: 'chat',
          cost: { text: { input: { unit: 'minute', price: 0.05 }, output: { price: -1 } } },
        },
      ],
    }, sourceUrl)!;

    expect(discovered.find((m) => m.id === 'claude-haiku-5-5')?.discoveredCost).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    });
    const freeCost = discovered.find((m) => m.id === 'mimo-v2.6-flash-free')?.discoveredCost;
    expect(freeCost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
    });
    expect(Object.is(freeCost?.input, 0)).toBe(true);
    expect(Object.is(freeCost?.cacheRead, 0)).toBe(true);
    expect(discovered.find((m) => m.id === 'jev-1.13')?.discoveredCost).toEqual({
      input: 0.2,
      output: 0.8,
    });
    expect(discovered.find((m) => m.id === 'gpt-image-2.5-sunburst')?.discoveredCost).toBeUndefined();
    expect(discovered.find((m) => m.id === 'gpt-live-1')?.discoveredCost).toBeUndefined();
    expect(discovered.find((m) => m.id === 'bad-unit-model')?.discoveredCost).toBeUndefined();

    const saved = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([], discovered)));
    const refreshed = mergeDiscoveredRuntimeModels(saved, parseModelsListResponse({
      data: [{ id: 'claude-haiku-5-5', type: 'chat' }],
    }, sourceUrl)!);
    const provider = buildUserProvider({
      id: 'opencode',
      name: 'OpenCode',
      runtimes: { pi: { baseUrl: sourceUrl.replace(/\/models$/, ''), models: refreshed } },
    });
    expect(provider.models.pi?.find((m) => m.id === 'claude-haiku-5-5')?.cost).toBeUndefined();
    expect(provider.models.pi?.find((m) => m.id === 'jev-1.13')?.cost).toEqual({ input: 0.2, output: 0.8 });
  });

  it('does not parse cost.text for non-OpenCode or credential-bearing hosts', () => {
    for (const badUrl of [
      'https://opencode.ai.proxy.example/zen/v1/models',
      'https://user:pass@opencode.ai/zen/v1/models',
    ]) {
      const [model] = parseModelsListResponse({
        data: [{ id: 'proxy-model', type: 'chat', cost: { text: { input: { price: 1 }, output: { price: 2 } } } }],
      }, badUrl)!;
      expect(model.discoveredCost, badUrl).toBeUndefined();
    }
  });
});


describe('properties from fix history', () => {
  const CONTEXT_FIELDS = [
    'context_length',
    'context_window',
    'max_context_length',
    'max_input_tokens',
    'model_info.max_input_tokens',
    'contextWindow',
    'limit.context',
  ] as const;
  type ContextField = (typeof CONTEXT_FIELDS)[number];
  const INVALID_WINDOWS: unknown[] = [0, -5, 0.5, 1e20, Number.NaN, '128k', '1e5', '0x10', '1.5', '-3', '', ' ', 'NaN', null, true, {}, []];
  function setField(record: Record<string, unknown>, field: ContextField, value: unknown) {
    const [outer, inner] = field.split('.');
    if (!inner) record[outer] = value;
    else record[outer] = { ...(record[outer] as object | undefined), [inner]: value };
  }
  const spelledWindow = (n: number) =>
    fc.oneof(
      fc.constant<unknown>(n),
      fc.tuple(fc.constantFrom('', ' ', '\t', '  '), fc.constantFrom('', ' ', '\n')).map(([a, b]) => `${a}${n}${b}`),
    );

  it('property: a context window reads the same in every recognized field and spelling, and invalid higher fields never mask it', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2 ** 40 }),
        fc.integer({ min: 0, max: CONTEXT_FIELDS.length - 1 }),
        fc.array(fc.constantFrom(...INVALID_WINDOWS), { minLength: CONTEXT_FIELDS.length, maxLength: CONTEXT_FIELDS.length }),
        fc.array(fc.boolean(), { minLength: CONTEXT_FIELDS.length, maxLength: CONTEXT_FIELDS.length }),
        fc.option(fc.integer({ min: 1, max: 2 ** 40 }), { nil: undefined }),
        (window, fieldIndex, junk, junkPresent, lowerWindow) => {
          return fc.assert(
            fc.property(spelledWindow(window), (spelling) => {
              const record: Record<string, unknown> = { id: 'm' };
              CONTEXT_FIELDS.forEach((field, index) => {
                if (index < fieldIndex && junkPresent[index]) setField(record, field, junk[index]);
              });
              setField(record, CONTEXT_FIELDS[fieldIndex], spelling);
              if (lowerWindow !== undefined && fieldIndex < CONTEXT_FIELDS.length - 1) {
                setField(record, CONTEXT_FIELDS[CONTEXT_FIELDS.length - 1], lowerWindow);
              }
              const [model] = parseModelsListResponse({ data: [record] })!;
              expect(model.discoveredMetadata?.contextWindow).toBe(window);
              expect(model.contextWindow).toBe(window);
            }),
            { seed: window % 997, numRuns: 4 },
          ) ?? true;
        },
      ),
      { seed: 0x7d01, numRuns: 300 },
    );
  });

  it('property: arbitrary model lists never throw and only yield valid, unique, self-consistent entries', () => {
    const urls = [undefined, 'https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/zen/v1/models',
      'https://openrouter.ai/api/v1/models', 'https://inference-api.nousresearch.com/v1/models',
      'https://ai-gateway.vercel.sh/v1/models', 'https://openhubs.zhidemai.com/v1/models',
      'https://api.githubcopilot.com/models', 'https://example.com/v1/models'];
    const entry = fc.oneof(
      fc.string({ maxLength: 6 }),
      fc.record({
        id: fc.oneof(fc.constantFrom('a', 'b', 'c'), fc.anything()),
        name: fc.anything(),
        context_length: fc.oneof(fc.constantFrom(...INVALID_WINDOWS), fc.integer(), fc.string({ maxLength: 6 })),
        max_context_window: fc.oneof(fc.integer(), fc.string({ maxLength: 6 })),
        limit: fc.anything(),
        modalities: fc.anything(),
        supports_image_input: fc.anything(),
        reasoning: fc.anything(),
        pricing: fc.anything(),
        cost: fc.anything(),
      }, { requiredKeys: [] }),
      fc.anything(),
    );
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), fc.record({ data: fc.array(entry, { maxLength: 5 }) }), fc.array(entry, { maxLength: 5 })),
        fc.constantFrom(...urls),
        (json, url) => {
          const models = parseModelsListResponse(json, url);
          if (models === null) return;
          expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
          for (const model of models) {
            expect(typeof model.id === 'string' && model.id.length > 0).toBe(true);
            expect(validModelMetadata(model.discoveredMetadata ?? {})).toBe(true);
            expect(model.contextWindow).toBe(model.discoveredMetadata?.contextWindow);
            const meta = model.discoveredMetadata;
            if (meta?.contextWindowMax !== undefined && meta.contextWindow !== undefined) {
              expect(meta.contextWindowMax).toBeGreaterThanOrEqual(meta.contextWindow);
            }
          }
        },
      ),
      { seed: 0x7d02, numRuns: 400 },
    );
  });

  it('property: OpenCode MIME declarations become coarse modalities that agree with the explicit image flag', () => {
    const MIME = ['image/png', 'image/jpeg', 'image/webp', 'audio/wav', 'video/mp4', 'application/pdf', 'text/plain', 'text', 'image', 'audio'];
    fc.assert(
      fc.property(
        fc.constantFrom('https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/inference/go/v1/models',
          'https://opencode.ai/zen/v1/models', 'https://opencode.ai/inference/v1/models'),
        fc.uniqueArray(fc.constantFrom(...MIME), { minLength: 1, maxLength: 6 }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.constantFrom('supports_image_input', 'capabilities.vision'),
        (url, input, flag, flagField) => {
          const record: Record<string, unknown> = { id: 'm', modalities: { input, output: ['text'] } };
          if (flag !== undefined) setField(record, flagField as ContextField, flag);
          const [model] = parseModelsListResponse({ data: [record] }, url)!;
          const meta = model.discoveredMetadata!;
          const declaresImage = input.some((item) => item === 'image' || item.startsWith('image/'));
          expect(meta.supportsImageInput).toBe(flag ?? declaresImage);
          expect(meta.modalities).toBeDefined();
          expect(meta.modalities!.input.every((item) => !item.includes('/'))).toBe(true);
          expect(meta.modalities!.input.includes('image')).toBe(flag === false ? false : declaresImage);
        },
      ),
      { seed: 0x7d03, numRuns: 300 },
    );
  });

  const modalitiesArb = fc.record({
    input: fc.uniqueArray(fc.constantFrom('text', 'image', 'audio'), { minLength: 1, maxLength: 3 }),
    output: fc.uniqueArray(fc.constantFrom('text', 'audio'), { minLength: 1, maxLength: 2 }),
  });
  const layerArb: fc.Arbitrary<ModelMetadata | undefined> = fc.option(
    fc.record({ modalities: modalitiesArb, supportsImageInput: fc.boolean(), contextWindow: fc.integer({ min: 1, max: 9 }) }, { requiredKeys: [] }),
    { nil: undefined },
  );

  it('property: the highest explicit image flag decides image input unless a higher layer states modalities itself', () => {
    fc.assert(
      fc.property(fc.array(layerArb, { maxLength: 5 }), (layers) => {
        const merged = mergeModelMetadata(...layers);
        expect(validModelMetadata(merged)).toBe(true);
        const lastModalities = layers.reduce((found, layer, index) => (layer?.modalities ? index : found), -1);
        const lastFlag = layers.reduce(
          (found, layer, index) => (layer?.supportsImageInput !== undefined && !layer.modalities ? index : found),
          -1,
        );
        if (lastModalities < 0) {
          expect(merged.modalities).toBeUndefined();
          return;
        }
        const expected = lastFlag > lastModalities
          ? layers[lastFlag]!.supportsImageInput
          : layers[lastModalities]!.modalities!.input.includes('image');
        expect(merged.modalities!.input.includes('image')).toBe(expected);
        const split = Math.floor(layers.length / 2);
        expect(mergeModelMetadata(mergeModelMetadata(...layers.slice(0, split)), ...layers.slice(split))).toEqual(merged);
      }),
      { seed: 0x7d04, numRuns: 500 },
    );
  });

  const IDS = ['a', 'b', 'c', 'd'];
  const effortsArb = fc.uniqueArray(fc.constantFrom('low' as const, 'medium' as const, 'high' as const), { maxLength: 3 });
  const metadataArb: fc.Arbitrary<ModelMetadata> = fc.record(
    {
      contextWindow: fc.integer({ min: 1, max: 1_000 }),
      contextWindowMax: fc.integer({ min: 1, max: 1_000 }),
      efforts: effortsArb,
      supportsReasoning: fc.boolean(),
      reasoningOffEffort: fc.constant('none' as const),
      supportsFastMode: fc.boolean(),
    },
    { requiredKeys: [] },
  );
  const costArb = fc.record({ input: fc.integer({ min: 0, max: 9 }), output: fc.integer({ min: 0, max: 9 }) });
  const existingArb: fc.Arbitrary<ProviderRuntimeModelConfig[]> = fc
    .uniqueArray(
      fc.record(
        {
          id: fc.constantFrom(...IDS),
          name: fc.constantFrom('User A', 'User B'),
          defaultEnabled: fc.boolean(),
          contextWindow: fc.integer({ min: 1, max: 1_000 }),
          supportsUltrafastMode: fc.boolean(),
          discoveredMetadata: metadataArb,
          discoveredCost: costArb,
        },
        { requiredKeys: ['id', 'name'] },
      ),
      { selector: (row) => row.id, maxLength: 4 },
    )
    .map((rows) => rows as ProviderRuntimeModelConfig[]);
  const discoveredArb: fc.Arbitrary<DiscoveredModel[]> = fc.array(
    fc.record(
      {
        id: fc.constantFrom(...IDS),
        name: fc.constantFrom('Up A', 'Up B'),
        discoveredMetadata: metadataArb,
        supportsUltrafastMode: fc.boolean(),
        discoveredCost: costArb,
      },
      { requiredKeys: ['id', 'name', 'discoveredMetadata'] },
    ),
    { maxLength: 5 },
  );

  it('property: a refresh keeps user rows and order, reflects only the latest response, and is idempotent', () => {
    fc.assert(
      fc.property(existingArb, discoveredArb, (existing, discovered) => {
        const before = structuredClone(existing);
        const merged = mergeDiscoveredRuntimeModels(existing, discovered);
        expect(existing).toEqual(before);
        const listed = new Map<string, DiscoveredModel>();
        for (const model of discovered) if (!listed.has(model.id)) listed.set(model.id, model);
        const existingIds = existing.map((row) => row.id);
        expect(merged.map((row) => row.id)).toEqual([
          ...[...listed.keys()].filter((id) => !existingIds.includes(id)),
          ...existingIds,
        ]);
        for (const row of merged) {
          const previous = existing.find((candidate) => candidate.id === row.id);
          const incoming = listed.get(row.id);
          if (!incoming) {
            expect(row).toEqual(previous);
            continue;
          }
          if (previous) {
            expect(row.name).toBe(previous.name);
            expect(row.defaultEnabled).toBe(previous.defaultEnabled);
            expect(row.contextWindow).toBe(previous.contextWindow);
          }
          const meta = row.discoveredMetadata ?? {};
          expect(validModelMetadata(meta)).toBe(true);
          if (meta.contextWindow !== undefined && meta.contextWindowMax !== undefined) {
            expect(meta.contextWindowMax).toBeGreaterThanOrEqual(meta.contextWindow);
          }
          expect(row.discoveredCost).toEqual(incoming.discoveredCost);
          if (incoming.supportsUltrafastMode !== undefined || previous?.supportsUltrafastMode !== undefined) {
            expect(row.supportsUltrafastMode).toBe(incoming.supportsUltrafastMode === true);
          }
          const declared = incoming.discoveredMetadata ?? {};
          if (meta.efforts?.length === 0) expect(declared.efforts).toEqual([]);
          if (declared.reasoningOffEffort === undefined) expect(meta.reasoningOffEffort).toBeUndefined();
          if (previous?.discoveredMetadata?.supportsReasoning !== undefined && declared.supportsReasoning === undefined) {
            expect(meta.supportsReasoning).toBeUndefined();
          }
        }
        expect(mergeDiscoveredRuntimeModels(merged, discovered)).toEqual(merged);
      }),
      { seed: 0x7d05, numRuns: 500 },
    );
  });
});
