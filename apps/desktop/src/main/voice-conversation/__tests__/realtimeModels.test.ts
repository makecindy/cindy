import { expect, it, vi } from 'vitest';
import {
  BUNDLED_CATALOG,
  buildUserProvider,
  mergeDiscoveredRuntimeModels,
  parseModelsListResponse,
  type Catalog,
  type ProviderMediaModel,
  type ProviderRuntimeModelConfig,
} from '@cindy/model-providers';
import { realtimeCustomVoiceConnection, realtimeModels, resolveRealtimeConnection } from '../realtimeModels.js';
import type { SpeechCatalogDeps } from '../models.js';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
  normalizeRealtimeVoiceSelection,
  type RealtimeVoiceSelection,
} from '../../../shared/realtimeVoice.js';
import { appendSpeechModels, isRealtimeModel, realtimeReferenceModels } from '../../../shared/speechProviderSetup.js';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import { companionVoicePreference, updateRealtimeVoicePreference } from '../preferences.js';

const selected: RealtimeVoiceSelection = {
  mode: 'realtime',
  providerId: 'byok',
  agent: 'codex',
  modelId: 'qwen-audio-3.0-realtime-plus',
  voice: 'longanqian',
  protocol: 'qwen-audio-realtime',
};
function fixture(
  baseUrl = 'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  model: Partial<ProviderRuntimeModelConfig> = {},
) {
  const config = {
    id: 'byok',
    name: 'BYOK',
    runtimes: {
      codex: {
        baseUrl,
        wireProtocol: 'openai-chat' as const,
        models: [{ id: selected.modelId, name: 'Realtime', mode: 'realtime', ...model }],
      },
    },
  };
  const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const deps: SpeechCatalogDeps = {
    catalog: { ...BUNDLED_CATALOG, providers: [provider] },
    gatewayAllowed: false,
    disabled: () => false,
    readKey: vi.fn(() => 'test-only-key'),
    gatewayConnection: () => {
      throw new Error('no_gateway');
    },
  };
  return { config, provider, deps };
}

it.each([
  [
    'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  ],
  [
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  ],
  [
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'wss://token-plan.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  ],
])('keeps the credential-owning origin for %s', (base, expected) => {
  const { deps } = fixture(base);
  const resolved = resolveRealtimeConnection(deps, { ...selected, protocol: 'openai-realtime' });
  expect(resolved).toEqual({
    protocol: 'qwen-audio-realtime',
    url: `${expected}?model=${selected.modelId}`,
    headers: { authorization: 'Bearer test-only-key' },
    diagnostics: { provider: 'dashscope', requestedModel: selected.modelId, credentialSource: 'byok' },
  });
  expect(deps.readKey).toHaveBeenCalledWith('byok', 'codex');
  expect(JSON.stringify(realtimeModels(deps))).not.toContain('test-only-key');
});

it('limits private voice discovery to the original official ordinary API connection', () => {
  const route = { ...selected, modelId: 'qwen-audio-3.1-realtime-flash' };
  const base = 'https://workspace.ap-southeast-1.maas.aliyuncs.com';
  const { deps } = fixture(base, { id: route.modelId });
  const model = realtimeModels(deps)[0];
  expect(model.hasCustomVoiceCatalog).toBe(true);
  expect(model.systemVoices).toHaveLength(71);
  expect(model.systemVoices?.some(v => v.id === 'yuxiaoyun_v3.1')).toBe(false);
  expect(realtimeCustomVoiceConnection(deps, route)).toMatchObject({ baseUrl: base + '/api/v1' });
  for (const origin of ['https://token-plan.cn-beijing.maas.aliyuncs.com', 'https://proxy.test']) {
    expect(() => realtimeCustomVoiceConnection(fixture(origin).deps, selected)).toThrow();
  }
});

it('admits OpenAI API keys but never subscription credentials', () => {
  const { deps, provider } = fixture('https://api.openai.com/v1', { id: 'gpt-realtime-2' });
  expect(resolveRealtimeConnection(deps, { ...selected, modelId: 'gpt-realtime-2' }).url).toBe(
    'wss://api.openai.com/v1/realtime?model=gpt-realtime-2',
  );
  provider.auth = { method: 'oauth', native: 'codex' };
  expect(realtimeModels(deps)).toEqual([]);
});

it('requires known native protocols or an explicit audio-in/audio-out compatible route', () => {
  const { deps, provider } = fixture('https://proxy.example/custom', { id: 'my-model' });
  expect(realtimeModels(deps)).toEqual([]);
  provider.audioModels![0].modalities = { input: ['audio'], output: ['audio'] };
  expect(realtimeModels(deps)[0].protocolLocked).toBe(false);
  expect(
    resolveRealtimeConnection(deps, {
      ...selected,
      modelId: 'my-model',
      protocol: 'openai-realtime',
    }).url,
  ).toBe('wss://proxy.example/custom/realtime?model=my-model');
  provider.audioModels![0].modalities.output = ['text'];
  expect(realtimeModels(deps)).toEqual([]);
});

it.each([
  'https://coding.dashscope.aliyuncs.com/v1',
  'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
  'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
])('does not turn %s into a verified realtime route', (base) =>
  expect(realtimeModels(fixture(base).deps)).toEqual([]),
);

it('rejects cross-origin model overrides and retains hidden saved routes', () => {
  const { deps, provider } = fixture();
  provider.audioModels![0].defaultEnabled = false;
  expect(realtimeModels(deps)[0].pickerVisible).toBe(false);
  expect(resolveRealtimeConnection(deps, selected)).toBeTruthy();
  provider.models.codex![0].route = {
    baseUrl: 'https://other.example/v1',
    wireProtocol: 'openai-chat',
  };
  expect(realtimeModels(deps)).toEqual([]);
});

it.each([
  {
    baseUrl: 'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    returned: ['qwen-audio-3.0-realtime-plus', 'qwen-audio-3.0-realtime-flash',
      'qwen-audio-3.1-realtime-plus', 'qwen-audio-3.1-realtime-flash', 'qwen3-tts-flash-realtime'],
    visible: ['qwen-audio-3.0-realtime-plus', 'qwen-audio-3.0-realtime-flash',
      'qwen-audio-3.1-realtime-plus', 'qwen-audio-3.1-realtime-flash'],
  },
  {
    baseUrl: 'https://api.openai.com/v1',
    returned: ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1', 'gpt-realtime-2',
      'gpt-realtime-mini-2025-12-15', 'gpt-realtime-whisper', 'gpt-realtime-translate', 'gpt-4o-mini-tts'],
    visible: ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1', 'gpt-realtime-2', 'gpt-realtime-mini-2025-12-15'],
  },
])('projects ID-only discovery at $baseUrl into selectable speech-to-speech routes', ({ baseUrl, returned, visible }) => {
  const registry = BUNDLED_CATALOG.modelRegistry;
  const discovered = parseModelsListResponse({ data: returned.map(id => ({ id })) })!;
  const models = mergeDiscoveredRuntimeModels([], discovered);
  const { config, deps } = fixture(baseUrl);
  const provider = buildUserProvider({ ...config, runtimes: {
    codex: { ...config.runtimes.codex, models },
  } }, { modelRegistry: registry });
  deps.catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  expect(models.every(model => !model.mode && !model.discoveredMetadata?.mode)).toBe(true);
  const options = realtimeModels(deps).filter(model => model.pickerVisible);
  expect(options.map(model => model.id).sort()).toEqual([...visible].sort());
  for (const option of options) {
    const route = resolveRealtimeConnection(deps, { ...selected, modelId: option.id, protocol: option.protocol! });
    expect(new URL(route.url).searchParams.get('model')).toBe(option.id);
  }
});

it.each(['gpt-realtime-translate', 'gpt-realtime-whisper'])('keeps %s off the conversational OpenAI transport even with explicit audio metadata', id => {
  const { deps } = fixture('https://api.openai.com/v1', {
    id, mode: 'realtime', modalities: { input: ['audio'], output: ['audio'] },
  });
  expect(realtimeModels(deps)).toEqual([]);
});

it('appends a discovered realtime model without changing existing model choices', () => {
  const { config } = fixture();
  const reference = { id: 'qwen-audio-3.1-realtime-plus', name: 'Qwen Audio' };
  const request = {
    ...config,
    runtimes: { codex: { ...config.runtimes.codex, models: [reference] } },
  };
  const merged = appendSpeechModels(config, request, [], 'realtime');
  expect(merged.runtimes.codex!.models).toEqual([...config.runtimes.codex.models, reference]);
  expect(config.runtimes.codex.models).toHaveLength(1);
  expect(() => appendSpeechModels(config, request)).toThrow('speech_model_required');
});

it('keeps realtime and TTS preferences independent across reload and reset', () => {
  let settings = normalizeVoiceInputSettings({
    conversationSelections: { buddy: { modelId: 'tts', voice: 'alloy' } },
  });
  Object.assign(settings, updateRealtimeVoicePreference(settings, 'buddy', selected));
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'buddy').realtimeSelection).toEqual(selected);
  expect(companionVoicePreference(settings, 'buddy').selection).toEqual({
    modelId: 'tts',
    voice: 'alloy',
  });
  Object.assign(settings, updateRealtimeVoicePreference(settings, 'buddy', null));
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'buddy').previousRealtimeSelection).toEqual(selected);
  expect(companionVoicePreference(settings, 'buddy').realtimeSelection).toBeUndefined();
  expect(companionVoicePreference(settings, 'buddy').selection?.modelId).toBe('tts');
});

it('offers GLM Flash only from ordinary China API discovery and binds the model at handshake', () => {
  const base = 'https://open.bigmodel.cn/api/paas/v4';
  const id = 'glm-realtime-flash';
  const response = { data: [{ id }, { id: 'glm-realtime-air' }, { id: 'glm-5' }] };
  const discovered = parseModelsListResponse(response, base + '/models')!;
  const models = mergeDiscoveredRuntimeModels([], discovered);
  const { deps, config } = fixture(base);
  const provider = buildUserProvider({ ...config, runtimes: {
    codex: { ...config.runtimes.codex, models, catalogPresetId: 'zhipu-glm-cn' },
  } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  deps.catalog = { ...deps.catalog, providers: [provider] };
  expect(realtimeModels(deps)).toMatchObject([{ id, protocol: 'glm-realtime', protocolLocked: true }]);
  expect(resolveRealtimeConnection(deps, { ...selected, modelId: id })).toEqual({
    protocol: 'glm-realtime', url: 'wss://open.bigmodel.cn/api/paas/v4/realtime',
    headers: { authorization: 'Bearer test-only-key' },
    diagnostics: { provider: 'zhipu', requestedModel: id, credentialSource: 'byok' },
  });
  expect(realtimeModels(fixture(base, { id }).deps)).toEqual([]);
  for (const wrong of ['https://proxy.example', 'https://open.bigmodel.cn/api/coding/paas/v4']) {
    expect(parseModelsListResponse(response, wrong + '/models')![0].discoveredMetadata?.mode).toBeUndefined();
    expect(() => resolveRealtimeConnection(fixture(wrong, models[0]).deps,
      { ...selected, modelId: id, protocol: 'glm-realtime' })).toThrow();
  }
  expect(parseModelsListResponse({ data: [{ id, mode: 'chat' }] }, base + '/models')![0].discoveredMetadata?.mode).toBe('chat');
  const configured = provider.models.codex!.find(m => m.id === id)!;
  configured.catalogPresetId = 'zhipu-coding-plan-cn';
  expect(realtimeModels(deps)).toEqual([]);
});

it('keeps Flash on a runtime whose own key was confirmed when another chat route lost access', () => {
  const id = 'glm-realtime-flash';
  const api = 'https://open.bigmodel.cn/api/paas/v4';
  const { config, deps } = fixture(api);
  const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse({ data: [{ id }] }, api + '/models')!);
  const preset = { catalogPresetId: 'zhipu-glm-cn' };
  deps.catalog = { ...deps.catalog, providers: [buildUserProvider({ ...config, runtimes: {
    'claude-code': { ...preset, baseUrl: 'https://open.bigmodel.cn/api/anthropic', models: [{ id, name: id, discoveredMetadata: { mode: 'realtime' } }] },
    codex: { ...preset, baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models },
  } })] };
  expect(realtimeModels(deps)).toMatchObject([{ id, agent: 'codex', protocol: 'glm-realtime' }]);
  expect(resolveRealtimeConnection(deps, { ...selected, modelId: id }).url).toBe('wss://open.bigmodel.cn/api/paas/v4/realtime');
  expect(() => resolveRealtimeConnection(deps, { ...selected, agent: 'claude-code', modelId: id })).toThrow('realtime_model_unavailable');
  // A recovered sibling route must not invalidate the composer's saved runtime key.
  const provider = deps.catalog.providers[0];
  provider.models['claude-code']![0].userModelConfig!.discoveredMetadata = models[0].discoveredMetadata;
  deps.readKey = (_provider, agent) => 'fixture-' + agent;
  expect(realtimeModels(deps).map(m => m.agent)).toEqual(['claude-code', 'codex']);
  expect(resolveRealtimeConnection(deps, { ...selected, modelId: id }).headers.authorization).toBe('Bearer fixture-codex');
});

function gatewayRealtimeFixture(
  audioModels: ProviderMediaModel[],
  baseUrl = 'https://gateway.test',
  apiKey = 'gateway-realtime-key',
) {
  const credentials = { baseUrl, apiKey };
  const deps: SpeechCatalogDeps = {
    catalog: {
      ...BUNDLED_CATALOG,
      providers: [
        { id: 'xd', name: 'Cindy AI', audioModels } as unknown as Catalog['providers'][number],
      ],
    },
    gatewayAllowed: true,
    disabled: () => false,
    readKey: vi.fn(() => 'unused-byok-key'),
    gatewayConnection: () => credentials,
  };
  return { deps, credentials };
}

it('exposes the dedicated cindy/realtime and cindy/realtime-pro aliases without catalog entries and enforces gateway/disable gates', () => {
  const { deps } = gatewayRealtimeFixture([]);
  expect(realtimeModels(deps)).toEqual([
    {
      id: CINDY_REALTIME_MODEL_ID,
      name: 'Cindy Realtime',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
      pickerVisible: true,
    },
    {
      id: CINDY_REALTIME_PRO_MODEL_ID,
      name: 'Cindy Realtime Pro',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
      pickerVisible: true,
    },
  ]);
  expect(
    resolveRealtimeConnection(deps, {
      providerId: 'xd',
      modelId: CINDY_REALTIME_MODEL_ID,
      protocol: 'openai-realtime',
    }),
  ).toEqual({
    protocol: 'openai-realtime',
    url: 'wss://gateway.test/v1/realtime?model=cindy%2Frealtime',
    headers: { authorization: 'Bearer gateway-realtime-key' },
    diagnostics: { provider: 'xd', requestedModel: CINDY_REALTIME_MODEL_ID, credentialSource: 'gateway' },
  });
  expect(
    resolveRealtimeConnection(deps, {
      providerId: 'xd',
      modelId: CINDY_REALTIME_PRO_MODEL_ID,
      protocol: 'openai-realtime',
    }),
  ).toEqual({
    protocol: 'openai-realtime',
    url: 'wss://gateway.test/v1/realtime?model=cindy%2Frealtime-pro',
    headers: { authorization: 'Bearer gateway-realtime-key' },
    diagnostics: { provider: 'xd', requestedModel: CINDY_REALTIME_PRO_MODEL_ID, credentialSource: 'gateway' },
  });
  expect(
    realtimeModels({ ...deps, disabled: (p, id) => p === 'xd' && id === CINDY_REALTIME_MODEL_ID }).map(m => m.id),
  ).toEqual([CINDY_REALTIME_PRO_MODEL_ID]);
  expect(
    realtimeModels({ ...deps, disabled: (p, id) => p === 'xd' && id === CINDY_REALTIME_PRO_MODEL_ID }).map(m => m.id),
  ).toEqual([CINDY_REALTIME_MODEL_ID]);
  expect(realtimeModels({ ...deps, disabled: (p) => p === 'xd' })).toEqual([]);
  expect(realtimeModels({ ...deps, gatewayAllowed: false })).toEqual([]);
  expect(realtimeModels(gatewayRealtimeFixture([], 'https://gateway.test', '   ').deps)).toEqual([]);
  expect(() =>
    resolveRealtimeConnection(
      { ...deps, disabled: (p, id) => p === 'xd' && id === CINDY_REALTIME_MODEL_ID },
      { providerId: 'xd', modelId: CINDY_REALTIME_MODEL_ID, protocol: 'openai-realtime' },
    ),
  ).toThrow('realtime_model_unavailable');
  expect(() =>
    resolveRealtimeConnection(
      { ...deps, disabled: (p, id) => p === 'xd' && id === CINDY_REALTIME_PRO_MODEL_ID },
      { providerId: 'xd', modelId: CINDY_REALTIME_PRO_MODEL_ID, protocol: 'openai-realtime' },
    ),
  ).toThrow('realtime_model_unavailable');
});

it('provides official BYOK realtime reference models and excludes non-conversational realtime entries', () => {
  expect(realtimeReferenceModels('https://api.openai.com/v1').map(m => ({ id: m.id, defaultEnabled: m.defaultEnabled }))).toEqual([
    { id: 'gpt-realtime-2', defaultEnabled: true },
    { id: 'gpt-realtime-mini', defaultEnabled: false },
  ]);
  expect(realtimeReferenceModels('https://dashscope.aliyuncs.com/compatible-mode/v1').map(m => m.id)).toEqual([
    'qwen-audio-3.1-realtime-flash',
    'qwen-audio-3.1-realtime-plus',
  ]);
  expect(realtimeReferenceModels('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1').map(m => m.id)).toEqual([
    'qwen-audio-3.0-realtime-plus',
  ]);
  expect(realtimeReferenceModels('https://proxy.example/v1')).toEqual([]);

  expect(isRealtimeModel({ id: 'gpt-realtime-2' })).toBe(true);
  expect(isRealtimeModel({ id: 'gpt-realtime-mini' })).toBe(true);
  expect(isRealtimeModel({ id: 'qwen-audio-3.1-realtime-flash' })).toBe(true);
  expect(isRealtimeModel({ id: 'gpt-realtime-whisper' })).toBe(false);
  expect(isRealtimeModel({ id: 'gpt-realtime-translate' })).toBe(false);
  expect(isRealtimeModel({ id: 'qwen3-tts-flash-realtime' })).toBe(false);
  expect(isRealtimeModel({ id: 'qwen3-asr-flash-realtime', mode: 'realtime' })).toBe(false);
  expect(isRealtimeModel({ id: 'custom-rt', mode: 'realtime', modalities: { input: ['audio', 'text'], output: ['audio', 'text'] } })).toBe(true);
});

it('admits Cindy AI Gateway conversational realtime models alongside cindy/realtime and cindy/realtime-pro and filters non-conversational/ineligible entries', () => {
  const media = (id: string, extra: Partial<ProviderMediaModel> = {}): ProviderMediaModel => ({
    id,
    name: id,
    mode: 'realtime',
    availability: 'available',
    ...extra,
  });
  const { deps } = gatewayRealtimeFixture([
    media(CINDY_REALTIME_MODEL_ID, { nativeApi: 'openai-realtime' }),
    media(CINDY_REALTIME_PRO_MODEL_ID, { nativeApi: 'openai-realtime' }),
    media('gpt-realtime-mini'),
    media('gpt-realtime-2', { modalities: { input: ['text', 'audio'], output: ['text', 'audio'] } }),
    media('openai/gpt-realtime-2'),
    media('future/custom-voice-rt', { nativeApi: 'openai-realtime', modalities: { input: ['audio'], output: ['audio'] } }),
    media('future/unverified-rt'),
    media('gpt-realtime-2.1', { availability: 'requires_payment' }),
    media('gpt-realtime-1.5', { availability: undefined }),
    media('gpt-realtime', { disabled: true }),
    media('gpt-realtime-2.1-mini'),
    media('gpt-realtime-2025-08-28', { nativeApi: null }),
    media('gpt-realtime-mini-2025-12-15', { nativeApi: 'openai-responses' }),
    media('qwen3-asr-flash-realtime'),
    media('fun-asr-realtime-2026-02-28'),
    media('volc.seedasr.sauc.duration'),
    media('gpt-realtime-whisper'),
    media('gpt-realtime-translate', { modalities: { input: ['audio'], output: ['audio'] } }),
    media('qwen3-tts-flash-realtime', { modalities: { input: ['text'], output: ['audio'] } }),
    media('future/text-only-rt', { nativeApi: 'openai-realtime', modalities: { input: ['audio'], output: ['text'] } }),
    { id: 'qwen/qwen-audio-3.1-tts-plus', name: 'TTS', mode: 'audio_speech', availability: 'available' },
  ]);
  deps.disabled = (provider, id) => provider === 'xd' && id === 'gpt-realtime-2.1-mini';
  const list = realtimeModels(deps);
  expect(list.map(m => m.id)).toEqual([
    CINDY_REALTIME_MODEL_ID,
    CINDY_REALTIME_PRO_MODEL_ID,
    'gpt-realtime-mini',
    'gpt-realtime-2',
    'openai/gpt-realtime-2',
    'future/custom-voice-rt',
  ]);
  expect(list[2]).toEqual({
    id: 'gpt-realtime-mini',
    name: 'gpt-realtime-mini',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    pickerVisible: true,
  });
  expect(JSON.stringify(list)).not.toContain('gateway-realtime-key');
  expect(realtimeModels({ ...deps, gatewayAllowed: false })).toEqual([]);
  expect(realtimeModels(gatewayRealtimeFixture([media('gpt-realtime-mini')], 'https://gateway.test', '').deps)).toEqual([]);
  expect(deps.readKey).not.toHaveBeenCalled();
  expect(() =>
    realtimeCustomVoiceConnection(deps, {
      providerId: 'xd',
      modelId: 'gpt-realtime-mini',
      protocol: 'openai-realtime',
    }),
  ).toThrow('voice_catalog_unavailable');
  expect(() =>
    resolveRealtimeConnection(deps, {
      providerId: 'xd',
      agent: 'codex',
      modelId: 'gpt-realtime-mini',
      protocol: 'openai-realtime',
    }),
  ).toThrow('realtime_model_unavailable');
});

it.each([
  ['https://gateway.test', 'wss://gateway.test/v1/realtime?model=gpt-realtime-mini'],
  ['https://gateway.test/', 'wss://gateway.test/v1/realtime?model=gpt-realtime-mini'],
  ['https://gateway.test/v1', 'wss://gateway.test/v1/realtime?model=gpt-realtime-mini'],
  ['https://gateway.test/v1/', 'wss://gateway.test/v1/realtime?model=gpt-realtime-mini'],
  ['https://gateway.test/prefix/', 'wss://gateway.test/prefix/v1/realtime?model=gpt-realtime-mini'],
  ['https://gateway.test/prefix/v1/', 'wss://gateway.test/prefix/v1/realtime?model=gpt-realtime-mini'],
  ['http://127.0.0.1:8080', 'ws://127.0.0.1:8080/v1/realtime?model=gpt-realtime-mini'],
])('normalizes the Gateway realtime WebSocket path for %s without mutating credentials', (baseUrl, expectedUrl) => {
  const { deps, credentials } = gatewayRealtimeFixture(
    [{ id: 'gpt-realtime-mini', name: 'GPT Realtime Mini', mode: 'realtime', availability: 'available' }],
    baseUrl,
  );
  const resolved = resolveRealtimeConnection(deps, {
    providerId: 'xd',
    modelId: 'gpt-realtime-mini',
    protocol: 'openai-realtime',
  });
  expect(resolved).toEqual({
    protocol: 'openai-realtime',
    url: expectedUrl,
    headers: { authorization: 'Bearer gateway-realtime-key' },
    diagnostics: { provider: 'xd', requestedModel: 'gpt-realtime-mini', credentialSource: 'gateway' },
  });
  expect(credentials).toEqual({ baseUrl, apiKey: 'gateway-realtime-key' });
});

it('normalizes and persists Cindy AI Gateway realtime preferences without an agent', () => {
  const gatewaySelection: RealtimeVoiceSelection = {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'gpt-realtime-mini',
    voice: 'marin',
    protocol: 'openai-realtime',
  };
  expect(normalizeRealtimeVoiceSelection(gatewaySelection)).toEqual(gatewaySelection);
  expect(normalizeRealtimeVoiceSelection({ ...gatewaySelection, agent: 'codex' })).toBeUndefined();
  expect(normalizeRealtimeVoiceSelection({ ...gatewaySelection, protocol: 'qwen-audio-realtime' })).toBeUndefined();
  expect(normalizeRealtimeVoiceSelection({ ...gatewaySelection, providerId: 'byok' })).toBeUndefined();

  let settings = normalizeVoiceInputSettings({});
  Object.assign(settings, updateRealtimeVoicePreference(settings, 'buddy', gatewaySelection));
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'buddy').realtimeSelection).toEqual(gatewaySelection);
  Object.assign(settings, updateRealtimeVoicePreference(settings, 'buddy', null));
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'buddy').previousRealtimeSelection).toEqual(gatewaySelection);
  expect(companionVoicePreference(settings, 'buddy').realtimeSelection).toBeUndefined();
});

it('attaches live per-minute cost estimates from Gateway pricing snapshots onto realtime aliases', () => {
  const { deps } = gatewayRealtimeFixture([]);
  const withLivePricing = realtimeModels({
    ...deps,
    gatewayModels: [
      {
        id: CINDY_REALTIME_MODEL_ID,
        mode: 'realtime',
        currency: 'CNY',
        inputCostPerAudioToken: 0.00007,
        outputCostPerAudioToken: 0.00014,
        inputCostPerToken: 0.0000042,
        outputCostPerToken: 0.0000168,
        cacheReadInputTokenCost: 0.00000042,
      },
      {
        id: CINDY_REALTIME_PRO_MODEL_ID,
        mode: 'realtime',
        currency: 'CNY',
        costDiscount: 0.5,
        inputCostPerAudioToken: 0.000224,
        outputCostPerAudioToken: 0.000448,
        inputCostPerToken: 0.000028,
        outputCostPerToken: 0.000168,
        cacheReadInputTokenCost: 0.0000028,
      },
    ],
  });
  expect(withLivePricing.find((m) => m.id === CINDY_REALTIME_MODEL_ID)?.estimatedPerMinute).toEqual({
    tier: 'standard',
    currency: 'CNY',
    min: 0.13,
    max: 0.31,
    rangeLabel: '¥0.13–¥0.31',
    source: 'live',
  });
  expect(withLivePricing.find((m) => m.id === CINDY_REALTIME_PRO_MODEL_ID)?.estimatedPerMinute).toEqual({
    tier: 'pro',
    currency: 'CNY',
    min: 0.23,
    max: 0.54,
    rangeLabel: '¥0.23–¥0.54',
    source: 'live',
  });
});

it('resolves BYOK Google Gemini Live models over official endpoints with x-goog-api-key and excludes translate models', () => {
  const discovered = parseModelsListResponse(
    {
      models: [
        {
          name: 'models/gemini-4-live',
          displayName: 'Gemini 4 Live',
          supportedGenerationMethods: ['bidiGenerateContent'],
          inputTokenLimit: 131072,
          outputTokenLimit: 65536,
        },
        {
          name: 'models/gemini-3.8-live',
          displayName: 'Gemini 3.8 Live',
          supportedGenerationMethods: ['bidiGenerateContent'],
          inputTokenLimit: 131072,
          outputTokenLimit: 65536,
        },
        {
          name: 'models/gemini-4-live-translate',
          displayName: 'Gemini 4 Live Translate',
          supportedGenerationMethods: ['bidiGenerateContent'],
        },
        {
          name: 'models/gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          supportedGenerationMethods: ['generateContent'],
        },
      ],
    },
    'https://generativelanguage.googleapis.com/v1beta/models',
  )!;
  const runtimeModels = mergeDiscoveredRuntimeModels([], discovered);
  const provider = buildUserProvider({
    id: 'google-byok',
    name: 'Google Gemini API',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        wireProtocol: 'openai-chat',
        catalogPresetId: 'google-gemini-api',
        models: runtimeModels,
      },
      pi: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        wireProtocol: 'google-generative-ai',
        catalogPresetId: 'google-gemini-api',
        models: runtimeModels,
      },
    },
  });
  const deps = {
    catalog: { ...BUNDLED_CATALOG, providers: [provider] },
    gatewayAllowed: false,
    gatewayConnection: () => ({ baseUrl: '', apiKey: '' }),
    readKey: () => 'google-byok-secret',
    disabled: () => false,
  };
  const models = realtimeModels(deps);
  expect(models.map((m) => [m.id, m.agent, m.protocol, m.protocolLocked])).toEqual([
    ['gemini-4-live', 'codex', 'gemini-live', true],
    ['gemini-4-live', 'pi', 'gemini-live', true],
    ['gemini-3.8-live', 'codex', 'gemini-live', true],
    ['gemini-3.8-live', 'pi', 'gemini-live', true],
  ]);
  expect(models[0].systemVoices?.map((v) => v.id)).toContain('Puck');

  const conn = resolveRealtimeConnection(deps, {
    providerId: 'google-byok',
    agent: 'codex',
    modelId: 'gemini-4-live',
    protocol: 'gemini-live',
  });
  expect(conn).toEqual({
    url: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    headers: { 'x-goog-api-key': 'google-byok-secret' },
    protocol: 'gemini-live',
    diagnostics: { provider: 'google', requestedModel: 'custom', credentialSource: 'byok' },
  });
  expect(conn.headers).not.toHaveProperty('authorization');

  expect(isRealtimeModel({ id: 'gemini-4-live' })).toBe(true);
  expect(isRealtimeModel({ id: 'gemini-3.8-live' })).toBe(true);
  expect(isRealtimeModel({ id: 'gemini-4-live-translate', mode: 'realtime' })).toBe(false);
  expect(isRealtimeModel({ id: 'gemini-3.5-transcribe-live', mode: 'realtime' })).toBe(false);
  expect(
    realtimeReferenceModels('https://generativelanguage.googleapis.com/v1beta/openai').map(
      (m) => m.id,
    ),
  ).toEqual(['gemini-4-live', 'gemini-3.8-live']);
});
