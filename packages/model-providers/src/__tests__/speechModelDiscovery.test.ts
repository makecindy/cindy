import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, parseCatalog } from '../catalog.js';
import { classifyModel, isAgentSelectableModel } from '../classification.js';
import { parseModelsListResponse } from '../modelDiscovery.js';
import { mergeDiscoveredRuntimeModels, pickModelMetadata, validModelMetadata } from '../modelMetadataLayers.js';
import { resolveCatalogModelNativeApi, resolveModelNativeApi } from '../modelRegistry.js';
import { projectProviderMediaModels } from '../providerMediaModels.js';
import { buildUserProvider } from '../user-provider.js';
import type { ModelRegistry } from '../modelAccessBean.js';
import type { ProviderRuntimeModelConfig } from '../types.js';

const registry = BUNDLED_CATALOG.modelRegistry!;
function provider(models: ProviderRuntimeModelConfig[], id = 'speech-account') {
  return buildUserProvider({ id, name: id, runtimes: {
    codex: { baseUrl: 'https://speech.example.test/v1', wireProtocol: 'openai-chat', models },
  } }, { modelRegistry: registry });
}

describe('BYOK speech discovery and projection', () => {
  it('keeps official transcription and realtime endpoints out of both agent selectors', () => {
    const ids = ['gpt-transcribe', 'gpt-live-transcribe', 'gpt-realtime-translate', 'gpt-5-search-api', 'gpt-6.2-sol'];
    const baseUrl = 'https://API.OpenAI.com:443/v1/';
    const discovered = parseModelsListResponse({ data: ids.map(id => ({ id })) }, baseUrl + 'models')!;
    expect(discovered[0].discoveredMetadata?.mode).toBeUndefined();
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'openai-api')!;
    for (const models of [mergeDiscoveredRuntimeModels([], discovered), ids.map(id => ({ id, name: id }))]) {
      const p = buildUserProvider({ id: 'official-account', name: 'OpenAI', runtimes: {
        codex: { ...preset.runtimes.codex!, baseUrl, catalogPresetId: preset.id, models },
        pi: { ...preset.runtimes.pi!, baseUrl, catalogPresetId: preset.id, models },
      } }, { modelRegistry: registry, presets: BUNDLED_CATALOG.presets });
      expect(p.audioModels?.map(m => [m.id, m.mode])).toEqual([
        ['gpt-transcribe', 'audio_transcription'], ['gpt-live-transcribe', 'realtime'],
        ['gpt-realtime-translate', 'realtime'],
      ]);
      for (const agent of ['codex', 'pi'] as const) {
        const rows = p.models[agent]!;
        expect(rows.find(m => m.id === 'gpt-5-search-api')).toMatchObject({
          mode: 'web_search', nativeApi: 'openai-completions', interfaceUnavailable: true,
        });
        expect(rows.filter(m => classifyModel(m) === 'stt').map(m => m.id)).toEqual(['gpt-transcribe']);
        expect(rows.filter(m => isAgentSelectableModel(m, { userProvider: true }))
          .map(m => m.id)).toEqual(['gpt-6.2-sol']);
      }
    }
    const relay = provider(ids.map(id => ({ id, name: id })));
    expect(relay.audioModels).toBeUndefined();
    expect(isAgentSelectableModel(relay.models.codex!.find(m => m.id === 'gpt-5-search-api')!,
      { userProvider: true })).toBe(true);
  });

  it.each([
    [null, undefined, null],
    ['openai-completions', undefined, 'openai-completions'],
    [undefined, undefined, 'openai-audio-speech'],
    [null, 'openai-audio-speech', 'openai-audio-speech'],
    ['openai-audio-speech', null, null],
  ] as const)('preserves media protocol precedence through projection: declaration %s, user %s',
    (declaration, override, expected) => {
      for (const providerId of ['speech-account', 'xd']) {
        const activeRegistry: ModelRegistry = {
          schemaVersion: 5, updatedAt: '2026-10-12T06:00:00.000Z',
          baseModels: [{ id: 'new-voice', aliases: [], defaults: { mode: 'audio_speech' } }],
          models: [{ id: 'new-voice', name: 'Voice', modelRef: 'new-voice', nativeApi: declaration,
            routes: [{ providerId, modelId: 'new-voice', agents: [] }] }],
        };
        const model: ProviderRuntimeModelConfig = { id: 'new-voice', name: 'Voice',
          discoveredMetadata: { mode: 'audio_speech', nativeApi: 'openai-audio-speech' },
          ...(override !== undefined ? { nativeApi: override } : {}),
        };
        const p = buildUserProvider({ id: 'speech-account', name: 'Speech', runtimes: {
          codex: { baseUrl: 'https://speech.example.test/v1', wireProtocol: 'openai-chat', models: [model] },
        } }, { modelRegistry: activeRegistry });
        expect(p.models.codex![0].nativeApi).toBe(expected);
        expect(projectProviderMediaModels(p, activeRegistry).audioModels?.[0].nativeApi).toBe(expected);
        expect(p.models.codex![0].userModelConfig).toEqual(model);
      }
    });

  it.each(['nativeApi', 'native_api'])('retains explicit speech metadata from %s through refresh and catalog parsing', key => {
    const discovered = parseModelsListResponse({ data: [{ id: 'custom-voice',
      name: 'Custom Voice', mode: 'audio_speech', [key]: 'openai-audio-speech',
    }] })!;
    expect(discovered[0].discoveredMetadata).toMatchObject({ mode: 'audio_speech', nativeApi: 'openai-audio-speech' });
    const models = mergeDiscoveredRuntimeModels([], discovered);
    const p = provider(mergeDiscoveredRuntimeModels(models, [{ id: 'custom-voice', name: 'Custom Voice' }]));
    expect(p.audioModels).toEqual([expect.objectContaining({ id: 'custom-voice',
      mode: 'audio_speech', nativeApi: 'openai-audio-speech', sourceAgent: 'codex' })]);
    expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
    expect(parseCatalog({ ...BUNDLED_CATALOG, providers: [p] }).providers[0].audioModels).toEqual(p.audioModels);
  });

  it('accepts model_id without inferring a capability or protocol from a vendor name', () => {
    const result = parseModelsListResponse({ models: [
      { model_id: 'voice-v1', name: 'Voice', model_info: { mode: 'audio_speech' } },
      { model_id: 'private-tts-v1', name: 'Unknown model' },
    ] })!;
    expect(result.map(m => m.id)).toEqual(['voice-v1', 'private-tts-v1']);
    const p = provider(mergeDiscoveredRuntimeModels([], result));
    expect(p.audioModels?.map(m => m.id)).toEqual(['voice-v1']);
    expect(p.audioModels?.[0].nativeApi).toBeUndefined();
    expect(isAgentSelectableModel(p.models.codex![1], { userProvider: true })).toBe(true);
  });

  it('uses exact public identity for ID-only discovery without inventing account members or a speech protocol', () => {
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [
      { id: 'gpt-4o-mini-tts' }, { id: 'gpt-6-astra' },
    ] })!);
    const p = provider(models);
    expect(p.audioModels?.map(m => m.id)).toEqual(['gpt-4o-mini-tts']);
    expect(p.audioModels?.[0].nativeApi).toBeUndefined();
    expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
    expect(isAgentSelectableModel(p.models.codex![1], { userProvider: true })).toBe(true);
    expect(p.models.codex![1].nativeApi).toBe('openai-responses');
    expect(provider([]).audioModels).toBeUndefined();
  });

  it('projects public speech IDs and aliases through discovery without changing their wire identity', () => {
    const ids = registry.baseModels!.filter(model => model.defaults.mode === 'audio_speech')
      .flatMap(model => [model.id, ...model.aliases]);
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({
      data: ids.map(id => ({ id })),
    })!);
    const p = provider(models);
    expect(p.audioModels?.map(model => model.id)).toEqual(ids);
    for (const model of p.models.codex!) {
      expect(model.mode).toBe('audio_speech');
      expect(model.modalities).toEqual({ input: ['text'], output: ['audio'] });
      expect(model.nativeApi).toBeUndefined();
      expect(isAgentSelectableModel(model, { userProvider: true })).toBe(false);
    }
    expect(provider([]).audioModels).toBeUndefined();
  });

  it('preserves manual type, name and visibility overrides across conflicting discovery', () => {
    const original: ProviderRuntimeModelConfig[] = [{ id: 'gpt-private', name: 'My Voice',
      mode: 'audio_speech', nativeApi: 'openai-audio-speech', defaultEnabled: false }];
    const merged = mergeDiscoveredRuntimeModels(original, parseModelsListResponse({ data: [
      { id: 'gpt-private', name: 'Upstream', mode: 'chat', nativeApi: 'openai-responses' },
    ] })!);
    expect(merged[0]).toMatchObject(original[0]);
    const p = provider(merged);
    expect(p.audioModels?.[0]).toMatchObject({ id: 'gpt-private', name: 'My Voice',
      mode: 'audio_speech', nativeApi: 'openai-audio-speech', defaultEnabled: false });
    expect(projectProviderMediaModels(p, registry, {
      userMetadata: () => pickModelMetadata(merged[0]),
    }).audioModels?.[0]?.defaultEnabled).toBe(false);
    expect(p.models.codex![0].defaultEnabled).toBe(false);
    expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
    const inherited = provider([{ ...merged[0], mode: undefined, nativeApi: undefined }]);
    expect(inherited.audioModels).toBeUndefined();
    expect(inherited.models.codex![0].mode).toBe('chat');
  });

  it('keeps same-ID models scoped to each connection', () => {
    const speech = provider([{ id: 'same-id', name: 'Speech', mode: 'audio_speech' }], 'speech');
    const chat = provider([{ id: 'same-id', name: 'Chat', mode: 'chat' }], 'chat');
    expect(speech.id).not.toBe(chat.id);
    expect(speech.audioModels?.[0].name).toBe('Speech');
    expect(chat.audioModels).toBeUndefined();
    expect(chat.models.codex![0].mode).toBe('chat');
  });
});

describe('MiMo Token Plan ID-only speech discovery', () => {
  const speechIds = ['mimo-v2.5-tts', 'mimo-v2.5-tts-voiceclone', 'mimo-v2.5-tts-voicedesign'];
  const chatIds = ['mimo-v2.5', 'mimo-v2.5-pro', 'mimo-v2.6-pro', 'mimo-v2.6-flash'];
  const similarIds = [
    'mimo-v2.5-tts-v2',
    'mimo-v2.5-tts-extra',
    'mimo-v2.5-tts-voiceclone-v2',
    'mimo-v2.5-tts-voicedesign-preview',
  ];
  const discovered = parseModelsListResponse({
    data: [...speechIds, ...chatIds, ...similarIds].map(id => ({ id })),
  }, 'https://token-plan-cn.xiaomimimo.com/v1/models')!;
  function mimoTokenPlan(models: ProviderRuntimeModelConfig[]) {
    return buildUserProvider({
      id: 'mimo-token-plan',
      name: 'MiMo Token Plan',
      runtimes: {
        codex: {
          baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
          wireProtocol: 'openai-chat',
          models,
        },
      },
    }, { modelRegistry: registry });
  }

  it('classifies only the three exact speech IDs when an ID-only models response first arrives', () => {
    expect(discovered.every(model => model.discoveredMetadata?.mode === undefined)).toBe(true);
    const p = mimoTokenPlan(mergeDiscoveredRuntimeModels([], discovered));
    expect(p.audioModels?.map(model => model.id)).toEqual(speechIds);
    for (const model of p.audioModels ?? []) {
      expect(model).toMatchObject({
        mode: 'audio_speech',
        modalities: { input: ['text'], output: ['audio'] },
      });
      expect(model.nativeApi).toBeUndefined();
    }
    for (const id of speechIds) {
      const model = p.models.codex!.find(row => row.id === id)!;
      expect(model.mode, id).toBe('audio_speech');
      expect(model.nativeApi, id).toBeUndefined();
      expect(isAgentSelectableModel(model, { userProvider: true }), id).toBe(false);
    }
    for (const id of [...chatIds, ...similarIds]) {
      const model = p.models.codex!.find(row => row.id === id)!;
      expect(model.mode, id).toBeUndefined();
      expect(isAgentSelectableModel(model, { userProvider: true }), id).toBe(true);
    }
  });

  it('refreshes an existing connection in place, keeping explicit type and enabled state', () => {
    const existing: ProviderRuntimeModelConfig[] = [
      { id: 'mimo-v2.5', name: 'MiMo V2.5' },
      { id: 'mimo-v2.5-pro', name: 'MiMo V2.5 Pro' },
      { id: 'mimo-v2.5-tts', name: 'My speech', defaultEnabled: false },
      { id: 'mimo-v2.5-tts-voiceclone', name: 'My clone', mode: 'chat', defaultEnabled: false },
      { id: 'mimo-v2.5-tts-voicedesign', name: 'My design' },
    ];
    const refreshed = mergeDiscoveredRuntimeModels(existing, discovered);
    expect(refreshed.find(model => model.id === 'mimo-v2.5-tts')).toMatchObject({ defaultEnabled: false });
    expect(refreshed.find(model => model.id === 'mimo-v2.5-tts-voiceclone'))
      .toMatchObject({ mode: 'chat', defaultEnabled: false });
    const p = mimoTokenPlan(refreshed);
    expect(p.audioModels?.map(model => model.id))
      .toEqual(['mimo-v2.5-tts', 'mimo-v2.5-tts-voicedesign']);
    expect(p.audioModels?.find(model => model.id === 'mimo-v2.5-tts'))
      .toMatchObject({ defaultEnabled: false });
    expect(p.audioModels?.find(model => model.id === 'mimo-v2.5-tts-voicedesign'))
      .toMatchObject({ defaultEnabled: true });
    const clone = p.models.codex!.find(model => model.id === 'mimo-v2.5-tts-voiceclone')!;
    expect(clone.mode).toBe('chat');
    expect(clone.defaultEnabled).toBe(false);
    expect(isAgentSelectableModel(clone, { userProvider: true })).toBe(true);
    expect(p.models.codex!.find(model => model.id === 'mimo-v2.5-tts')!.defaultEnabled).toBe(false);
    for (const id of [...chatIds, ...similarIds]) {
      const model = p.models.codex!.find(row => row.id === id)!;
      expect(model.mode, id).toBeUndefined();
      expect(isAgentSelectableModel(model, { userProvider: true }), id).toBe(true);
    }
  });
});

describe('ElevenLabs speech capability discovery', () => {
  const modelId = 'eleven_multilingual_v2';
  const response = (fields: Record<string, unknown> = {}) => [{ model_id: modelId, name: 'Eleven Multilingual v2', ...fields }];

  it('projects the explicit TTS capability into audioModels, including through compatible relays', () => {
    const discovered = parseModelsListResponse(response({ can_do_text_to_speech: true }),
      'https://speech-relay.example.test/v1/models')!;
    expect(discovered[0]).toMatchObject({ id: modelId,
      discoveredMetadata: { name: 'Eleven Multilingual v2', mode: 'audio_speech' } });
    const p = provider(mergeDiscoveredRuntimeModels([], discovered));
    expect(p.audioModels).toEqual([expect.objectContaining({ id: modelId, mode: 'audio_speech' })]);
    expect(p.audioModels?.[0].nativeApi).toBeUndefined();
    expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
  });

  it.each([
    { value: false, mode: 'other' },
    { value: undefined, mode: undefined },
    { value: 'true', mode: undefined },
  ])('keeps explicit capability $value separate from public Registry defaults', ({ value, mode }) => {
    const discovered = parseModelsListResponse(response({ can_do_text_to_speech: value }))!;
    expect(discovered[0].discoveredMetadata?.mode).toBe(mode);
    const p = provider(mergeDiscoveredRuntimeModels([], discovered));
    if (value === false) {
      expect(p.audioModels).toBeUndefined();
      expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
    } else {
      expect(p.audioModels?.[0]).toMatchObject({ id: modelId, mode: 'audio_speech' });
    }
  });

  it.each([
    { fields: { mode: 'chat' }, mode: 'chat' },
    { fields: { model_info: { mode: 'audio_transcription' } }, mode: 'audio_transcription' },
  ])('keeps explicit $mode ahead of the vendor capability', ({ fields, mode }) => {
    const discovered = parseModelsListResponse(response({ can_do_text_to_speech: true, ...fields }))!;
    expect(discovered[0].discoveredMetadata?.mode).toBe(mode);
  });

  it('does not apply the vendor capability without a matching model_id', () => {
    const discovered = parseModelsListResponse([
      { id: 'chat-one', can_do_text_to_speech: true },
      { id: 'chat-two', model_id: modelId, can_do_text_to_speech: false },
    ])!;
    const p = provider(mergeDiscoveredRuntimeModels([], discovered));
    expect(p.audioModels).toBeUndefined();
    for (const model of p.models.codex!) {
      expect(model.mode).toBeUndefined();
      expect(isAgentSelectableModel(model, { userProvider: true })).toBe(true);
    }
  });

  it('refreshes true to false, keeps sparse snapshots, and preserves user overrides', () => {
    const tts = parseModelsListResponse(response({ can_do_text_to_speech: true }))!;
    const noTts = parseModelsListResponse(response({ can_do_text_to_speech: false }))!;
    const sparse = parseModelsListResponse(response())!;
    const models = mergeDiscoveredRuntimeModels([], tts);
    expect(provider(mergeDiscoveredRuntimeModels(models, sparse)).audioModels?.[0].mode).toBe('audio_speech');
    const refreshed = mergeDiscoveredRuntimeModels(models, noTts);
    const p = provider(refreshed);
    expect(p.audioModels).toBeUndefined();
    expect(p.models.codex![0].mode).toBe('other');
    expect(isAgentSelectableModel(p.models.codex![0], { userProvider: true })).toBe(false);
    expect(provider(mergeDiscoveredRuntimeModels(refreshed, sparse)).models.codex![0].mode).toBe('other');
    expect(provider(mergeDiscoveredRuntimeModels(refreshed, tts)).audioModels?.[0].mode).toBe('audio_speech');

    const manual = mergeDiscoveredRuntimeModels([{ ...models[0], name: 'My voice',
      mode: 'audio_speech', defaultEnabled: false }], noTts);
    expect(manual[0]).toMatchObject({ name: 'My voice', mode: 'audio_speech', defaultEnabled: false,
      discoveredMetadata: { mode: 'other' } });
    expect(provider(manual).audioModels?.[0].mode).toBe('audio_speech');
    expect(provider([{ ...manual[0], mode: undefined }]).audioModels).toBeUndefined();
  });
});

describe('media native API metadata', () => {
  it('preserves known media protocols and explicit unknown, and rejects arbitrary protocols', () => {
    expect(validModelMetadata({ nativeApi: 'openai-audio-speech' })).toBe(true);
    expect(pickModelMetadata({ nativeApi: null })).toEqual({ nativeApi: null });
    expect(pickModelMetadata({ nativeApi: 'unimplemented-vendor-protocol' })).toEqual({});
  });

  it.each(['gpt-4o-mini-tts', 'openai/gpt-4o-mini-tts'])(
    'does not assign a chat family protocol to the public speech model %s', id => {
      expect(resolveCatalogModelNativeApi(registry, id)).toBeUndefined();
      expect(resolveModelNativeApi(registry, 'xd', id)).toBeUndefined();
    },
  );

  it('uses explicit media mode ahead of chat prefix rules, keeping exact declarations authoritative', () => {
    const r: ModelRegistry = { schemaVersion: 4, updatedAt: '2026-10-12T00:00:00.000Z', models: [],
      nativeApiRules: [{ providerId: 'xd', modelIdPrefix: 'gpt-', nativeApi: 'openai-responses' }] };
    expect(resolveCatalogModelNativeApi(r, 'gpt-private', 'audio_speech')).toBeUndefined();
    expect(resolveModelNativeApi(r, 'xd', 'gpt-private', 'audio_speech')).toBeUndefined();
    expect(resolveModelNativeApi(r, 'xd', 'gpt-private', 'chat')).toBe('openai-responses');
    r.models.push({ id: 'gpt-private', name: 'Speech', mode: 'audio_speech', nativeApi: 'openai-audio-speech',
      routes: [{ providerId: 'xd', modelId: 'gpt-private', agents: [] }] });
    expect(resolveCatalogModelNativeApi(r, 'gpt-private')).toBe('openai-audio-speech');
    expect(resolveModelNativeApi(r, 'xd', 'gpt-private')).toBe('openai-audio-speech');
    r.models[0].nativeApi = null;
    expect(resolveModelNativeApi(r, 'xd', 'gpt-private')).toBeNull();
  });

  it('honors a catalog entry type even when it has no Gateway route or public base model', () => {
    const r: ModelRegistry = { schemaVersion: 4, updatedAt: '2026-10-12T00:00:00.000Z',
      models: [{ id: 'gpt-private-voice', name: 'Speech', mode: 'audio_speech', routes: [] }],
      nativeApiRules: [{ providerId: 'xd', modelIdPrefix: 'openai/gpt-', nativeApi: 'openai-responses' }],
    };
    expect(resolveCatalogModelNativeApi(r, 'gpt-private-voice')).toBeUndefined();
    expect(resolveCatalogModelNativeApi(r, 'gpt-private-chat')).toBe('openai-responses');
  });
});
