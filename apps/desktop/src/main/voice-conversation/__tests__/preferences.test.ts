import { buildUserProvider } from '@cindy/model-providers';
import { voiceReplyOptions, voiceReplyPatch, resolveVoiceReply } from '../replyModelCore.js';
import { voiceModelKey } from '../../../shared/voiceConversation.js';
import { expect, it } from 'vitest';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import {
  companionVoicePreference,
  globalVoicePreference,
  reconcileRealtimeTierVoicePreference,
  resolveEffectiveVoiceCallConfig,
  updateCompanionVoiceOverride,
  updateCompanionVoicePreference,
  updateGlobalOpeningGreeting,
  updateGlobalRealtimePreference,
  updateGlobalRealtimeTierPreference,
  updateGlobalVoiceMode,
  updateRealtimeVoicePreference,
  updateSentencePlaybackPreference,
} from '../preferences.js';
import type { RealtimeVoiceModel } from '../../../shared/realtimeVoice.js';
import type { VoiceConversationModel } from '../../../shared/voiceConversation.js';
const a = { providerId: 'a', agent: 'codex' as const, modelId: 'tts', voice: 'alloy', speed: 1.15 };
const b = { ...a, providerId: 'b', voice: 'nova', speed: 0.8 };
function replyCatalog() {
  const provider = buildUserProvider({ id: 'fast', name: 'Fast', runtimes: {
    codex: { baseUrl: 'https://example.invalid', wireProtocol: 'openai-chat', models: [
      { id: 'fast', name: 'Fast' }, { id: 'plain', name: 'Plain' }, { id: 'unknown', name: 'Unknown' },
    ] },
    'claude-code': { baseUrl: 'https://example.invalid', wireProtocol: 'anthropic-messages', models: [
      { id: 'messages', name: 'Messages' },
    ] },
  } });
  for (const model of [...provider.models.codex!, ...provider.models['claude-code']!]) {
    model.efforts = model.id === 'unknown' ? [] : ['medium', 'low', 'low', 'xhigh'];
    model.reasoning = model.id !== 'plain';
  }
  return {
    catalog: { version: '1', providers: [provider] }, visibility: () => true,
    hasCredential: () => true, changing: () => false, gatewayBase: () => '', paymentRequired: () => false,
  };
}

it('only offers declared, dispatchable reply efforts and omits hidden or unusable connections', () => {
  const source = replyCatalog();
  const choices = voiceReplyOptions(source).map(item => item.option);
  expect(choices).toHaveLength(4);
  for (const choice of choices) {
    expect(choice.efforts).toEqual(choice.pin.endsWith(':fast') ? ['low', 'medium'] : []);
    expect(Object.keys(choice).sort()).toEqual(['efforts', 'label', 'pin']);
  }
  expect(voiceReplyOptions({ ...source, visibility: () => false })).toEqual([]);
  expect(voiceReplyOptions({ ...source, hasCredential: () => false })).toEqual([]);
  expect(voiceReplyOptions({ ...source, changing: () => true })).toEqual([]);
});

it('preserves legacy audio, per-sentence playback and independent choices on reply-only writes', () => {
  const catalog = replyCatalog();
  const pin = voiceReplyOptions(catalog).find(item => item.option.pin.endsWith(':fast'))!.option.pin;
  let settings = normalizeVoiceInputSettings({
    conversationSelection: a, conversationSelections: { bot: b }, conversationSentencePlayback: { bot: false },
  });
  const config = () => resolveEffectiveVoiceCallConfig({ settings, botId: 'bot', realtimeModels: [], speechModels:
    [a, b].map(choice => ({ ...choice, id: choice.modelId, name: 'TTS', protocol: 'openai' as const })) });
  const original = config();
  const patch = (raw: unknown, id?: string) => {
    settings = normalizeVoiceInputSettings({ ...settings, ...voiceReplyPatch(settings, raw, () => catalog, id) });
  };
  const resolve = (id: string) => resolveVoiceReply(settings, id, () => catalog, () => () => true);
  patch({ pin }, 'bot');
  expect(config()).toEqual(original);
  expect(settings.conversationSelections?.bot).toEqual(b);
  expect(settings.conversationSentencePlayback?.bot).toBe(false);
  expect(resolve('other')).toBeNull();
  patch({ pin, reasoningEffort: 'low' });
  expect(resolve('other')).toMatchObject({ layer: 'global', reasoningEffort: 'low' });
  expect(resolve('bot')?.reasoningEffort).toBeUndefined();
  for (const raw of [false, [], { pin: 'remote-cat:other:' + pin }, { pin: 'x'.repeat(2049) },
    { pin, reasoningEffort: 'high' }, { pin, reasoningEffort: 'off' }, Object.create({ pin })]) {
    expect(() => patch(raw, 'bot')).toThrow();
    expect(resolve('bot')).toMatchObject({ pin, layer: 'companion' });
  }
  expect(() => patch({ pin }, '__proto__')).toThrow();
  settings = normalizeVoiceInputSettings({ ...settings, companionReplyModels: { bot: { invalid: true } } });
  expect(() => resolve('bot')).toThrow();
  patch(null, 'bot');
  expect(resolve('bot')).toMatchObject({ layer: 'global' });
  patch(null);
  expect(resolve('bot')).toBeNull();
  expect(config()).toEqual(original);
});

it('persists each companion independently, preserves legacy inheritance, and deletes only a reset override', () => {
  let settings = normalizeVoiceInputSettings({
    conversationSelection: { modelId: 'old', voice: 'alloy' },
  });
  const update = (id: string, value: typeof a | null) => {
    settings = normalizeVoiceInputSettings({
      ...settings,
      conversationSelections: updateCompanionVoicePreference(settings, id, value),
    });
  };
  update('bot-a', a);
  update('bot-b', b);
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'bot-a')).toEqual({
    selection: a,
    customized: true,
    sentencePlayback: true,
  });
  expect(companionVoicePreference(settings, 'bot-b')).toEqual({
    selection: b,
    customized: true,
    sentencePlayback: true,
  });
  update('bot-a', null);
  expect(settings.conversationSelections!['bot-a']).toBeNull();
  expect(companionVoicePreference(settings, 'bot-a')).toEqual({
    selection: null,
    customized: false,
    sentencePlayback: true,
  });
  expect(companionVoicePreference(settings, 'bot-b').selection).toEqual(b);
  expect(companionVoicePreference(normalizeVoiceInputSettings({}), 'bot-b')).toEqual({
    selection: null,
    customized: false,
    sentencePlayback: true,
  });
});
it('uses a DashScope realtime custom voice only on the route where it was selected', () => {
  const original: RealtimeVoiceModel = {
    id: 'qwen-audio-3.0-realtime-plus',
    name: 'Qwen Realtime Plus',
    providerId: 'dashscope',
    providerName: 'DashScope',
    agent: 'codex',
    protocol: 'qwen-audio-realtime',
    protocolLocked: true,
    hasCustomVoiceCatalog: true,
    systemVoices: [{ id: 'system-voice', name: 'System voice' }],
  };
  const switched = { ...original, id: 'qwen-audio-3.1-realtime-flash' };
  const otherProvider = { ...original, providerId: 'other-dashscope' };
  const override = {
    realtimeVoice: 'clone-voice',
    realtimeProtocol: 'qwen-audio-realtime' as const,
    realtimeModelKey: voiceModelKey(original),
  };
  const fresh = normalizeVoiceInputSettings({});
  const saved = normalizeVoiceInputSettings(updateCompanionVoiceOverride(fresh, 'bot-1', override));
  const resolve = (model: RealtimeVoiceModel, settings = saved) => resolveEffectiveVoiceCallConfig({
    settings: {
      ...settings,
      defaultRealtimeSelection: {
        mode: 'realtime', providerId: model.providerId, agent: model.agent, modelId: model.id,
        protocol: 'qwen-audio-realtime', voice: 'global-voice',
      },
    },
    botId: 'bot-1', realtimeModels: [model], speechModels: [],
  });
  const applies = { selection: { voice: 'clone-voice' }, voiceOverrideFallback: false };
  const fallsBack = { selection: { voice: 'global-voice' }, voiceOverrideFallback: true };
  expect(resolve(original)).toMatchObject(applies);
  expect(resolve(switched)).toMatchObject(fallsBack);
  expect(resolve(otherProvider)).toMatchObject(fallsBack);
  expect(resolve({ ...original, hasCustomVoiceCatalog: false })).toMatchObject(fallsBack);
  expect(resolve(original)).toMatchObject(applies);

  const oldWrite = { realtimeVoice: override.realtimeVoice, realtimeProtocol: override.realtimeProtocol };
  const unbound = normalizeVoiceInputSettings(updateCompanionVoiceOverride(fresh, 'bot-1', oldWrite));
  expect(resolve(original, unbound)).toMatchObject(fallsBack);
  const unchangedVoice = normalizeVoiceInputSettings(updateCompanionVoiceOverride(saved, 'bot-1', oldWrite));
  expect(resolve(original, unchangedVoice)).toMatchObject(applies);
  expect(resolve(switched, unchangedVoice)).toMatchObject(fallsBack);

  const systemVoice = normalizeVoiceInputSettings(updateCompanionVoiceOverride(saved, 'bot-1', {
    ...override, realtimeVoice: 'system-voice',
  }));
  expect(resolve(switched, systemVoice)).toMatchObject({
    selection: { voice: 'system-voice' }, voiceOverrideFallback: false,
  });

  const proxyA: RealtimeVoiceModel = {
    id: 'rt-a', name: 'Proxy A', providerId: 'proxy-a', providerName: 'Proxy A',
    agent: 'codex', protocol: 'openai-realtime', protocolLocked: false,
  };
  const proxyB: RealtimeVoiceModel = { ...proxyA, id: 'rt-b', providerId: 'proxy-b' };
  const proxySaved = normalizeVoiceInputSettings(updateCompanionVoiceOverride(fresh, 'bot-1', {
    realtimeVoice: 'proxy-custom', realtimeProtocol: 'openai-realtime', realtimeModelKey: voiceModelKey(proxyA),
  }));
  const resolveProxy = (model: RealtimeVoiceModel, settings = proxySaved) => resolveEffectiveVoiceCallConfig({
    settings: {
      ...settings,
      defaultRealtimeSelection: {
        mode: 'realtime', providerId: model.providerId, agent: model.agent, modelId: model.id,
        protocol: 'openai-realtime', voice: 'alloy',
      },
    },
    botId: 'bot-1', realtimeModels: [model], speechModels: [],
  });
  expect(resolveProxy(proxyA)).toMatchObject({ selection: { voice: 'proxy-custom' }, voiceOverrideFallback: false });
  expect(resolveProxy(proxyB)).toMatchObject({ selection: { voice: 'alloy' }, voiceOverrideFallback: true });
  const proxySystem = normalizeVoiceInputSettings(updateCompanionVoiceOverride(fresh, 'bot-1', {
    realtimeVoice: 'coral', realtimeProtocol: 'openai-realtime', realtimeModelKey: voiceModelKey(proxyA),
  }));
  expect(resolveProxy(proxyB, proxySystem)).toMatchObject({ selection: { voice: 'coral' }, voiceOverrideFallback: false });
});

it('applies a legacy full realtime write after the companion has a newer override', () => {
  const model: RealtimeVoiceModel = {
    id: 'gpt-realtime', name: 'Realtime', providerId: 'byok', providerName: 'BYOK', agent: 'codex',
    protocol: 'openai-realtime', protocolLocked: true,
  };
  const selection = {
    mode: 'realtime' as const, providerId: model.providerId, agent: model.agent, modelId: model.id,
    protocol: 'openai-realtime' as const, voice: 'coral',
  };
  const settings = normalizeVoiceInputSettings({
    companionVoiceOverrides: {
      'bot-a': { mode: 'speech', realtimeVoice: 'marin' },
      'bot-b': { mode: 'speech' },
    },
  });
  const saved = normalizeVoiceInputSettings({
    ...settings, ...updateRealtimeVoicePreference(settings, 'bot-a', selection),
  });
  expect(saved.companionVoiceOverrides).toEqual({ 'bot-b': { mode: 'speech' } });
  expect(resolveEffectiveVoiceCallConfig({
    settings: saved, botId: 'bot-a', realtimeModels: [model], speechModels: [],
  })).toMatchObject({ mode: 'realtime', selection });
  const reset = updateRealtimeVoicePreference(saved, 'bot-a', null);
  expect(reset.realtimeSelections).toEqual({});
  expect(reset.previousRealtimeSelections).toEqual({ 'bot-a': selection });
});

it('does not read prototype keys or retain malformed saved choices', () => {
  const settings = normalizeVoiceInputSettings({
    conversationSelections: { invalid: { modelId: 'tts', voice: '/' }, valid: a },
  });
  expect(companionVoicePreference(settings, 'toString').selection).toBe(null);
  expect(Object.keys(settings.conversationSelections!)).toEqual(['valid']);
});

it('defaults to sentence playback, keeps explicit choices across reloads and resets only one companion', () => {
  let settings = normalizeVoiceInputSettings({ conversationSelections: { 'bot-a': a } });
  expect(settings.conversationSentencePlayback).toBeUndefined();
  expect(companionVoicePreference(settings, 'bot-a').sentencePlayback).toBe(true);
  const update = (botId: string, enabled: boolean | null) => {
    settings = normalizeVoiceInputSettings({
      ...settings,
      conversationSentencePlayback: updateSentencePlaybackPreference(settings, botId, enabled),
    });
  };
  update('bot-a', false);
  update('bot-b', true);
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify(settings)));
  expect(companionVoicePreference(settings, 'bot-a')).toMatchObject({
    selection: a,
    sentencePlayback: false,
  });
  expect(companionVoicePreference(settings, 'bot-b')).toMatchObject({
    customized: true,
    sentencePlayback: true,
  });
  update('bot-a', null);
  expect(settings.conversationSentencePlayback).toEqual({ 'bot-b': true });
  expect(companionVoicePreference(settings, 'bot-a').sentencePlayback).toBe(true);
  expect(companionVoicePreference(settings, 'toString').sentencePlayback).toBe(true);
  expect(
    normalizeVoiceInputSettings({ conversationSentencePlayback: { bad: 'false', valid: false } })
      .conversationSentencePlayback,
  ).toEqual({ valid: false });
});

it.each(['qwen-tts', 'dashscope-tts'] as const)(
  'preserves the %s native override across settings reload and reset',
  (protocol) => {
    const choice = { ...a, protocol, modelId: 'private-tts', voice: 'my-clone' };
    const settings = normalizeVoiceInputSettings(
      JSON.parse(
        JSON.stringify({
          conversationSelections: { native: choice, existing: b },
        }),
      ),
    );
    expect(companionVoicePreference(settings, 'native').selection).toEqual(choice);
    const reset = normalizeVoiceInputSettings({
      ...settings,
      conversationSelections: updateCompanionVoicePreference(settings, 'native', null),
    });
    expect(companionVoicePreference(reset, 'native').selection).toBeNull();
    expect(companionVoicePreference(reset, 'existing').selection).toEqual(b);
  },
);

it('defaults global mode to realtime, falls back to speech without realtime routes, and enforces companion voice compatibility', () => {
  const rtOpenAi: RealtimeVoiceModel = {
    id: 'cindy/realtime',
    name: 'Cindy Realtime',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    pickerVisible: true,
    realtimeVoice: {
      voices: [{ id: 'marin', name: 'Marin' }, { id: 'coral', name: 'Coral' }],
      defaultVoiceId: 'marin', tools: { supported: true }, inputTranscription: { supported: false },
    },
  };
  const rtGlm: RealtimeVoiceModel = {
    id: 'glm-realtime-flash',
    name: 'GLM Realtime',
    providerId: 'zhipu',
    providerName: 'Zhipu',
    protocol: 'glm-realtime',
    protocolLocked: true,
    pickerVisible: true,
  };
  const speechModel: VoiceConversationModel = {
    id: 'gpt-4o-mini-tts',
    name: 'GPT-4o Mini TTS',
    providerId: 'openai',
    providerName: 'OpenAI',
    agent: 'codex',
    protocol: 'openai',
    protocolLocked: true,
    defaultVoice: 'alloy',
  };

  const fresh = normalizeVoiceInputSettings({});
  expect(globalVoicePreference(fresh)).toMatchObject({
    mode: 'realtime',
    modeCustomized: false,
    sentencePlayback: true,
    customized: false,
  });

  const fallbackSpeech = resolveEffectiveVoiceCallConfig({
    settings: fresh,
    realtimeModels: [],
    speechModels: [speechModel],
  });
  expect(fallbackSpeech.mode).toBe('speech');
  expect(fallbackSpeech.selection).toMatchObject({ modelId: 'gpt-4o-mini-tts', voice: 'alloy' });

  const pinnedRt = normalizeVoiceInputSettings({
    ...fresh,
    ...updateGlobalVoiceMode('realtime'),
  });
  const pinnedResult = resolveEffectiveVoiceCallConfig({
    settings: pinnedRt,
    realtimeModels: [],
    speechModels: [speechModel],
  });
  expect(pinnedResult).toMatchObject({ mode: 'speech', modeAutoFallback: true });
  expect(pinnedRt.voiceCallMode).toBe('realtime');

  const legacySpeech = normalizeVoiceInputSettings({
    ...pinnedRt,
    conversationSelections: { 'bot-1': { providerId: 'openai', agent: 'codex', modelId: speechModel.id, voice: 'coral' } },
    conversationSentencePlayback: { 'bot-1': false, 'bot-2': false },
  });
  const resolve = (settings: typeof legacySpeech) => resolveEffectiveVoiceCallConfig({
    settings, botId: 'bot-1', realtimeModels: [rtOpenAi], speechModels: [speechModel],
  });
  expect(resolve(legacySpeech)).toMatchObject({ mode: 'speech', sentencePlayback: false, selection: { voice: 'coral' } });
  const resetPatch = updateCompanionVoiceOverride(legacySpeech, 'bot-1', null);
  const reset = normalizeVoiceInputSettings({ ...legacySpeech, ...resetPatch });
  expect(resolve(reset)).toMatchObject({ mode: 'realtime', sentencePlayback: true });
  expect(reset.conversationSentencePlayback).toEqual({ 'bot-2': false });

  const withCompanionOverride = normalizeVoiceInputSettings(
    updateCompanionVoiceOverride(fresh, 'bot-1', {
      realtimeVoice: 'coral',
      realtimeProtocol: 'openai-realtime',
    }),
  );
  const matchingProtocol = resolveEffectiveVoiceCallConfig({
    settings: withCompanionOverride,
    botId: 'bot-1',
    realtimeModels: [rtOpenAi],
    speechModels: [speechModel],
  });
  expect(matchingProtocol.mode).toBe('realtime');
  expect(matchingProtocol.realtimeSelection?.voice).toBe('coral');
  expect(matchingProtocol.voiceOverrideFallback).toBeFalsy();

  const switchedGlobalToGlm = normalizeVoiceInputSettings({
    ...withCompanionOverride,
    defaultRealtimeSelection: {
      mode: 'realtime',
      providerId: 'zhipu',
      modelId: 'glm-realtime-flash',
      protocol: 'glm-realtime',
      voice: 'tongtong',
    },
  });
  const incompatibleProtocol = resolveEffectiveVoiceCallConfig({
    settings: switchedGlobalToGlm,
    botId: 'bot-1',
    realtimeModels: [rtGlm],
    speechModels: [speechModel],
  });
  expect(incompatibleProtocol.realtimeSelection?.voice).toBe('tongtong');
  expect(incompatibleProtocol.voiceOverrideFallback).toBe(true);
});

it('keeps a companion speech voice on its saved protocol and falls back when only the protocol changes', () => {
  const model: VoiceConversationModel = {
    id: 'custom-tts', name: 'Custom TTS', providerId: 'custom', providerName: 'Custom',
    agent: 'codex', protocol: 'openai', protocolLocked: false,
  };
  const resolve = (protocol: 'openai' | 'elevenlabs', speechProtocol?: 'openai') =>
    resolveEffectiveVoiceCallConfig({
      botId: 'bot-1',
      realtimeModels: [],
      speechModels: [model],
      settings: normalizeVoiceInputSettings({
        voiceCallMode: 'speech',
        conversationSelection: {
          providerId: model.providerId, agent: model.agent, modelId: model.id, protocol,
          voice: 'global-voice',
        },
        companionVoiceOverrides: {
          'bot-1': { speechVoice: 'private-voice', speechModelKey: voiceModelKey(model), speechProtocol },
        },
      }),
    });
  expect(resolve('openai', 'openai')).toMatchObject({
    speechSelection: { voice: 'private-voice' }, voiceOverrideFallback: false,
  });
  expect(resolve('elevenlabs', 'openai')).toMatchObject({
    speechSelection: { voice: 'global-voice', protocol: 'elevenlabs' }, voiceOverrideFallback: true,
  });
  expect(resolve('elevenlabs')).toMatchObject({
    speechSelection: { voice: 'global-voice' }, voiceOverrideFallback: true,
  });
});

it('defaults openingGreeting on, stores explicit overrides only, and restores default on null', () => {
  const base = normalizeVoiceInputSettings({});
  expect(globalVoicePreference(base)).toMatchObject({
    openingGreeting: true,
    openingGreetingCustomized: false,
    customized: false,
  });

  const disabled = normalizeVoiceInputSettings({
    ...base,
    ...updateGlobalOpeningGreeting(false),
  });
  expect(disabled.defaultOpeningGreetingOverride).toBe(false);
  expect(globalVoicePreference(disabled)).toMatchObject({
    openingGreeting: false,
    openingGreetingCustomized: true,
    customized: true,
  });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings: disabled,
      realtimeModels: [],
      speechModels: [],
    }).openingGreeting,
  ).toBe(false);

  const explicitTrue = normalizeVoiceInputSettings({
    ...disabled,
    ...updateGlobalOpeningGreeting(true),
  });
  expect(explicitTrue.defaultOpeningGreetingOverride).toBe(true);
  expect(globalVoicePreference(explicitTrue)).toMatchObject({
    openingGreeting: true,
    openingGreetingCustomized: true,
    customized: true,
  });

  const restored = normalizeVoiceInputSettings({
    ...explicitTrue,
    ...updateGlobalOpeningGreeting(null),
  });
  expect('defaultOpeningGreetingOverride' in restored).toBe(false);
  expect(globalVoicePreference(restored)).toMatchObject({
    openingGreeting: true,
    openingGreetingCustomized: false,
    customized: false,
  });
});

it('falls back to speech when the directory withdraws a saved Gateway model', () => {
  const settings = normalizeVoiceInputSettings({
    voiceCallMode: 'realtime',
    defaultRealtimeSelection: {
      mode: 'realtime', providerId: 'xd', modelId: 'cindy/realtime', protocol: 'openai-realtime', voice: 'marin',
    },
  });
  expect(resolveEffectiveVoiceCallConfig({ settings, realtimeModels: [], speechModels: [] }))
    .toMatchObject({ mode: 'speech', realtimeSelection: null, modeAutoFallback: true });
  expect(settings.defaultRealtimeSelection?.modelId).toBe('cindy/realtime');
});

it('preserves colon-qualified global selections and companion overrides after reload', () => {
  const modelId = 'example/realtime:two';
  const selection = { mode: 'realtime', providerId: 'xd', modelId, protocol: 'openai-realtime', voice: 'elm', speed: 1.4 } as const;
  const override = { realtimeVoice: 'oak', realtimeProtocol: selection.protocol, realtimeModelKey: voiceModelKey(selection) };
  let settings = normalizeVoiceInputSettings({});
  settings = normalizeVoiceInputSettings({ ...settings, ...updateGlobalRealtimePreference(settings, selection) });
  settings = normalizeVoiceInputSettings(JSON.parse(JSON.stringify({
    ...settings, ...updateCompanionVoiceOverride(settings, 'buddy', override),
  })));
  expect(globalVoicePreference(settings).realtimeSelection).toEqual(selection);
  expect(companionVoicePreference(settings, 'buddy').companionOverride).toEqual(override);
  const voices = [{ id: 'elm', name: 'Elm' }, { id: 'oak', name: 'Oak' }];
  const model: RealtimeVoiceModel = {
    id: modelId, name: 'Variant two', providerId: 'xd', providerName: 'Cindy AI', protocol: selection.protocol, protocolLocked: true,
    systemVoices: voices,
    realtimeVoice: {
      voices,
      defaultVoiceId: 'elm', speed: { min: 0.5, max: 2, default: 1 },
      tools: { supported: true }, inputTranscription: { supported: false },
    },
  };
  const config = { settings, realtimeModels: [{ ...model, id: 'example/realtime:one' }, model], speechModels: [] };
  expect(resolveEffectiveVoiceCallConfig(config).selection).toEqual(selection);
  expect(resolveEffectiveVoiceCallConfig({
    ...config,
    settings: normalizeVoiceInputSettings({}),
  }).selection).toMatchObject({ modelId: 'example/realtime:one' });
  expect(resolveEffectiveVoiceCallConfig({ ...config, botId: 'buddy' }).selection)
    .toEqual({ ...selection, voice: 'oak' });
});

it('persists server-switchable realtime tiers without snapshotting modelId and degrades voices safely across vendor upgrades', () => {
  const qwenGuide = {
    voices: [
      { id: 'longanqian_v3.1', name: 'longanqian_v3.1' },
      { id: 'Cherry', name: 'Cherry' },
    ],
    defaultVoiceId: 'longanqian_v3.1',
    tools: { supported: true },
    inputTranscription: { supported: false },
  };
  const openaiGuide = {
    voices: [
      { id: 'marin', name: 'marin' },
      { id: 'cedar', name: 'cedar' },
    ],
    defaultVoiceId: 'marin',
    speed: { min: 0.25, max: 1.5, default: 1.1 },
    tools: { supported: true },
    inputTranscription: { supported: false },
  };
  const qwenFlash: RealtimeVoiceModel = {
    id: 'qwen-audio-3.1-realtime-flash',
    name: 'Qwen 3.1 Flash',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier: 'standard',
    realtimeVoice: qwenGuide,
  };
  const qwenPlus: RealtimeVoiceModel = {
    id: 'qwen-audio-3.1-realtime-plus',
    name: 'Qwen 3.1 Plus',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier: 'pro',
    realtimeVoice: qwenGuide,
  };
  const qwenNextPlus: RealtimeVoiceModel = {
    ...qwenPlus,
    id: 'qwen-audio-3.2-realtime-plus',
    name: 'Qwen 3.2 Plus',
  };
  const gptPro: RealtimeVoiceModel = {
    id: 'gpt-realtime-2.1',
    name: 'GPT Realtime 2.1',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier: 'pro',
    realtimeVoice: openaiGuide,
  };

  let settings = normalizeVoiceInputSettings({});
  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'pro', { voice: 'Cherry' }),
  });
  expect(settings.defaultRealtimeTier).toBe('pro');
  expect(settings.defaultRealtimeSelection).toBeUndefined();
  expect(settings.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'Cherry' } });

  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [qwenFlash, qwenPlus],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'qwen-audio-3.1-realtime-plus', voice: 'Cherry' });

  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [qwenFlash, qwenNextPlus],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'qwen-audio-3.2-realtime-plus', voice: 'Cherry' });

  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [qwenFlash, gptPro],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'marin', speed: 1.1 });

  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'standard'),
  });
  expect(settings.defaultRealtimeTier).toBeUndefined();
  expect(globalVoicePreference(settings)).toMatchObject({
    realtimeTier: 'standard',
    realtimeTierCustomized: false,
    realtimeSelection: null,
  });

  const legacySettings = normalizeVoiceInputSettings({
    defaultRealtimeSelection: {
      mode: 'realtime',
      providerId: 'xd',
      modelId: 'cindy/realtime-pro',
      protocol: 'openai-realtime',
      voice: 'Cherry',
    },
  });
  expect(globalVoicePreference(legacySettings)).toMatchObject({
    realtimeTier: 'pro',
    realtimeTierCustomized: true,
    realtimeSelection: null,
    realtimeTierVoicePreferences: { pro: { voice: 'Cherry' } },
  });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings: legacySettings,
      realtimeModels: [qwenFlash, qwenPlus],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'qwen-audio-3.1-realtime-plus', voice: 'Cherry' });

  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'pro', { voice: 'Cherry', speed: 1.4 }),
  });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [qwenFlash, gptPro],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'marin', speed: 1.1 });

  let speedOnlySettings = normalizeVoiceInputSettings({});
  speedOnlySettings = normalizeVoiceInputSettings({
    ...speedOnlySettings,
    ...updateGlobalRealtimeTierPreference(speedOnlySettings, 'pro', { speed: 0.9 }),
  });
  expect(speedOnlySettings.realtimeTierVoicePreferences).toEqual({ pro: { speed: 0.9 } });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings: speedOnlySettings,
      realtimeModels: [qwenFlash, gptPro],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'marin', speed: 0.9 });

  const gptNext: RealtimeVoiceModel = { ...gptPro, id: 'gpt-realtime-2.2', name: 'GPT Realtime 2.2' };
  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'pro', { voice: 'cedar', speed: 1.4 }),
  });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [qwenFlash, gptNext],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.2', voice: 'cedar', speed: 1.4 });
});

it('uses only the effective tier preference when Pro falls back to Standard', () => {
  const guide = {
    voices: [{ id: 'longanqian', name: 'longanqian' }],
    defaultVoiceId: 'longanqian',
    speed: { min: 0.25, max: 1.5, default: 1.1 },
    tools: { supported: true },
    inputTranscription: { supported: false },
  };
  const makeModel = (id: string, recommendedTier: 'standard' | 'pro'): RealtimeVoiceModel => ({
    id,
    name: id,
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier,
    realtimeVoice: guide,
  });
  const standard = makeModel('qwen-audio-3.1-realtime-flash', 'standard');
  const pro = makeModel('qwen-audio-3.1-realtime-plus', 'pro');

  let settings = normalizeVoiceInputSettings({});
  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'pro', { speed: 1.4 }),
  });

  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [standard],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: standard.id, voice: 'longanqian', speed: 1.1 });

  expect(globalVoicePreference(settings).realtimeTierVoicePreferences).toEqual({ pro: { speed: 1.4 } });
  expect(
    resolveEffectiveVoiceCallConfig({
      settings,
      realtimeModels: [standard, pro],
      speechModels: [],
    }).realtimeSelection,
  ).toMatchObject({ modelId: pro.id, voice: 'longanqian', speed: 1.4 });
});

it('replaces a stale cross-vendor tier voice when only the new speed is saved', () => {
  const makeGuide = (
    voices: string[],
    defaultVoiceId: string,
  ): NonNullable<RealtimeVoiceModel['realtimeVoice']> => ({
    voices: voices.map((id) => ({ id, name: id })),
    defaultVoiceId,
    speed: { min: 0.25, max: 1.5, default: 1.1 },
    tools: { supported: true },
    inputTranscription: { supported: false },
  });
  const makeModel = (
    id: string,
    realtimeVoice: NonNullable<RealtimeVoiceModel['realtimeVoice']>,
  ): RealtimeVoiceModel => ({
    id,
    name: id,
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier: 'pro',
    realtimeVoice,
  });
  const qwen = makeModel('qwen-audio-3.1-realtime-plus', makeGuide(['Cherry', 'longanqian'], 'longanqian'));
  const openai = makeModel('gpt-realtime-2.1', makeGuide(['marin', 'cedar'], 'marin'));

  let settings = normalizeVoiceInputSettings({});
  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'pro', { voice: 'Cherry', speed: 1.4 }),
  });
  expect(
    resolveEffectiveVoiceCallConfig({ settings, realtimeModels: [openai], speechModels: [] })
      .realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'marin', speed: 1.1 });

  const reconciled = normalizeVoiceInputSettings({
    ...settings,
    ...reconcileRealtimeTierVoicePreference(settings, 'pro', { speed: 0.8 }, [openai]),
  });
  expect(reconciled.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'marin', speed: 0.8 } });
  expect(
    resolveEffectiveVoiceCallConfig({ settings: reconciled, realtimeModels: [openai], speechModels: [] })
      .realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'marin', speed: 0.8 });

  const voiceOnly = normalizeVoiceInputSettings({
    ...settings,
    ...reconcileRealtimeTierVoicePreference(settings, 'pro', { voice: 'cedar' }, [openai]),
  });
  expect(voiceOnly.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'cedar', speed: 1.1 } });
  expect(
    resolveEffectiveVoiceCallConfig({ settings: voiceOnly, realtimeModels: [openai], speechModels: [] })
      .realtimeSelection,
  ).toMatchObject({ modelId: 'gpt-realtime-2.1', voice: 'cedar', speed: 1.1 });

  const both = normalizeVoiceInputSettings({
    ...settings,
    ...reconcileRealtimeTierVoicePreference(settings, 'pro', { voice: 'cedar', speed: 1.3 }, [openai]),
  });
  expect(both.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'cedar', speed: 1.3 } });

  const tierOnly = normalizeVoiceInputSettings({
    ...settings,
    ...reconcileRealtimeTierVoicePreference(settings, 'pro', undefined, [openai]),
  });
  expect(tierOnly.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'marin', speed: 1.1 } });

  const kept = normalizeVoiceInputSettings({
    ...settings,
    ...reconcileRealtimeTierVoicePreference(settings, 'pro', { speed: 0.8 }, [qwen]),
  });
  expect(kept.realtimeTierVoicePreferences).toEqual({ pro: { voice: 'Cherry', speed: 0.8 } });
});

it('routes legacy alias selections from older clients into the tier preference', () => {
  const guide = {
    voices: [{ id: 'Cherry', name: 'Cherry' }, { id: 'longanqian', name: 'longanqian' }],
    defaultVoiceId: 'longanqian',
    speed: { min: 0.25, max: 1.5, default: 1.1 },
    tools: { supported: true },
    inputTranscription: { supported: false },
  };
  const makeModel = (id: string, recommendedTier: 'standard' | 'pro'): RealtimeVoiceModel => ({
    id,
    name: id,
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    recommendedTier,
    realtimeVoice: guide,
  });
  const qwenFlash = makeModel('qwen-audio-3.1-realtime-flash', 'standard');
  const qwenPlus = makeModel('qwen-audio-3.1-realtime-plus', 'pro');

  let settings = normalizeVoiceInputSettings({});
  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimeTierPreference(settings, 'standard', { voice: 'longanqian', speed: 1.2 }),
  });

  settings = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimePreference(settings, {
      mode: 'realtime',
      providerId: 'xd',
      modelId: 'cindy/realtime',
      protocol: 'openai-realtime',
      voice: 'Cherry',
      speed: 1.4,
    }),
  });
  expect(settings.defaultRealtimeSelection).toBeUndefined();
  expect(settings.realtimeTierVoicePreferences).toEqual({ standard: { voice: 'Cherry', speed: 1.4 } });
  expect(
    resolveEffectiveVoiceCallConfig({ settings, realtimeModels: [qwenFlash, qwenPlus], speechModels: [] })
      .realtimeSelection,
  ).toMatchObject({ modelId: 'qwen-audio-3.1-realtime-flash', voice: 'Cherry', speed: 1.4 });

  const proWrite = normalizeVoiceInputSettings({
    ...settings,
    ...updateGlobalRealtimePreference(settings, {
      mode: 'realtime',
      providerId: 'xd',
      modelId: 'cindy/realtime-pro',
      protocol: 'openai-realtime',
      voice: 'Cherry',
      speed: 1.3,
    }),
  });
  expect(proWrite.defaultRealtimeTier).toBe('pro');
  expect(proWrite.defaultRealtimeSelection).toBeUndefined();
  expect(proWrite.realtimeTierVoicePreferences).toEqual({
    standard: { voice: 'Cherry', speed: 1.4 },
    pro: { voice: 'Cherry', speed: 1.3 },
  });
  expect(globalVoicePreference(proWrite)).toMatchObject({ realtimeTier: 'pro', realtimeSelection: null });
});

it('keeps a migrated legacy alias voice and speed when a tier preference is first saved', () => {
  const legacySettings = normalizeVoiceInputSettings({
    defaultRealtimeSelection: {
      mode: 'realtime',
      providerId: 'xd',
      modelId: 'cindy/realtime',
      protocol: 'openai-realtime',
      voice: 'cedar',
      speed: 1.4,
    },
  });
  expect(globalVoicePreference(legacySettings)).toMatchObject({
    realtimeTier: 'standard',
    realtimeTierVoicePreferences: { standard: { voice: 'cedar', speed: 1.4 } },
  });

  const voiceOnly = normalizeVoiceInputSettings({
    ...legacySettings,
    ...updateGlobalRealtimeTierPreference(legacySettings, 'standard', { voice: 'marin' }),
  });
  expect(voiceOnly.defaultRealtimeSelection).toBeUndefined();
  expect(voiceOnly.realtimeTierVoicePreferences).toEqual({
    standard: { voice: 'marin', speed: 1.4 },
  });

  const speedOnly = normalizeVoiceInputSettings({
    ...legacySettings,
    ...updateGlobalRealtimeTierPreference(legacySettings, 'standard', { speed: 1.2 }),
  });
  expect(speedOnly.realtimeTierVoicePreferences).toEqual({
    standard: { voice: 'cedar', speed: 1.2 },
  });
});
