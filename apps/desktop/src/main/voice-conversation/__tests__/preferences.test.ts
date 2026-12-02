import { voiceModelKey } from '../../../shared/voiceConversation.js';
import { expect, it } from 'vitest';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import {
  companionVoicePreference,
  globalVoicePreference,
  resolveEffectiveVoiceCallConfig,
  updateCompanionVoiceOverride,
  updateCompanionVoicePreference,
  updateGlobalVoiceMode,
  updateSentencePlaybackPreference,
} from '../preferences.js';
import type { RealtimeVoiceModel } from '../../../shared/realtimeVoice.js';
import type { VoiceConversationModel } from '../../../shared/voiceConversation.js';
const a = { providerId: 'a', agent: 'codex' as const, modelId: 'tts', voice: 'alloy', speed: 1.15 };
const b = { ...a, providerId: 'b', voice: 'nova', speed: 0.8 };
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

// Unit tier: exercise the persisted-settings normalizer, not just the UI type;
// native overrides must survive reopen without altering another companion.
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

it('defaults global mode to realtime, auto-falls back to speech only when unpinned, and enforces companion voice compatibility', () => {
  const rtOpenAi: RealtimeVoiceModel = {
    id: 'cindy/realtime',
    name: 'Cindy Realtime',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    pickerVisible: true,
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

  // Fresh settings default to realtime globally.
  const fresh = normalizeVoiceInputSettings({});
  expect(globalVoicePreference(fresh)).toMatchObject({
    mode: 'realtime',
    modeCustomized: false,
    sentencePlayback: true,
    customized: false,
  });

  // Unpinned global auto-falls back to speech when no realtime model is available.
  const fallbackSpeech = resolveEffectiveVoiceCallConfig({
    settings: fresh,
    realtimeModels: [],
    speechModels: [speechModel],
  });
  expect(fallbackSpeech.mode).toBe('speech');
  expect(fallbackSpeech.selection).toMatchObject({ modelId: 'gpt-4o-mini-tts', voice: 'alloy' });

  // Explicitly pinned realtime stays realtime even when realtime catalog is empty.
  const pinnedRt = normalizeVoiceInputSettings({
    ...fresh,
    ...updateGlobalVoiceMode('realtime'),
  });
  const pinnedResult = resolveEffectiveVoiceCallConfig({
    settings: pinnedRt,
    realtimeModels: [],
    speechModels: [speechModel],
  });
  expect(pinnedResult.mode).toBe('realtime');
  expect(pinnedResult.selection).toBeNull();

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

  // Companion override customizes voice cleanly; switching global protocol triggers compatibility fallback.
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
