import { voiceModelKey, type RemoteVoiceCallSettingsResult } from '@cindy/device-link';
import { expect, it } from 'vitest';
import {
  companionModeOverride,
  companionVoiceOverride,
  companionVoicePreview,
  companionVoiceView,
} from '../companionVoiceSettingsView';
import { applyVoiceSettingsChange } from '../mobileVoiceSettingsModel';

const live = {
  mode: 'realtime' as const, providerId: 'relay', agent: 'pi' as const, modelId: 'live',
  protocol: 'openai-realtime' as const, voice: 'marin', speed: 1.1,
};
const speech = {
  mode: 'speech' as const, providerId: 'xd', modelId: 'tts', protocol: 'openai' as const, voice: 'alloy',
};
const settings = (patch: Partial<RemoteVoiceCallSettingsResult> = {}): RemoteVoiceCallSettingsResult => ({
  models: [{
    id: 'live', name: 'Live', providerId: 'relay', providerName: 'Relay', agent: 'pi',
    protocol: 'openai-realtime', protocolLocked: true, systemVoices: [{ id: 'marin', name: 'Marin' }, { id: 'cedar', name: 'Cedar' }],
  }],
  selection: null,
  previousSelection: null,
  resolvedDefault: null,
  speechModels: [{
    id: 'tts', name: 'TTS', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai',
    protocolLocked: true, voices: [{ id: 'alloy', name: 'Alloy' }],
  }],
  globalMode: 'realtime',
  globalRealtimeSelection: live,
  globalSpeechSelection: speech,
  companionOverride: null,
  ...patch,
});

it('follows the global mode and voice until the buddy has its own', () => {
  const view = companionVoiceView(settings());
  expect(view).toMatchObject({
    mode: 'realtime', modeOverride: null, voiceOverride: null, globalVoice: 'marin',
    overridden: false, voiceAvailable: true, customVoiceAllowed: true,
  });
  expect(companionVoiceView(settings({ companionOverride: { mode: 'speech' } }))).toMatchObject({
    globalMode: 'realtime', mode: 'speech', modeOverride: 'speech', globalVoice: 'alloy', overridden: true,
  });
});

it('binds a chosen voice to the model it was chosen for and keeps the other mode', () => {
  const current = settings({ companionOverride: { speechVoice: 'coral', speechProtocol: 'openai' } });
  const override = companionVoiceOverride(current, companionVoiceView(current), 'cedar');
  expect(override).toEqual({
    speechVoice: 'coral', speechProtocol: 'openai',
    realtimeVoice: 'cedar', realtimeProtocol: 'openai-realtime', realtimeModelKey: voiceModelKey(live),
  });
  const next = applyVoiceSettingsChange(current, { botId: 'bot', override: override! });
  expect(companionVoiceView(next).voiceOverride).toBe('cedar');
  expect(companionVoiceOverride(next, companionVoiceView(next), null))
    .toEqual({ speechVoice: 'coral', speechProtocol: 'openai' });
});

it('clears the override entirely once nothing is customised', () => {
  const current = settings({ companionOverride: { mode: 'speech' } });
  expect(companionModeOverride(current, null)).toBeNull();
  expect(companionModeOverride(current, 'realtime')).toEqual({ mode: 'realtime' });
  const voiced = settings({ companionOverride: { realtimeVoice: 'cedar', realtimeProtocol: 'openai-realtime' } });
  expect(companionVoiceOverride(voiced, companionVoiceView(voiced), null)).toBeNull();
});

it('shows the global voice when the computer reports the saved one no longer fits', () => {
  const current = settings({
    companionOverride: { realtimeVoice: 'gone', realtimeProtocol: 'openai-realtime' },
    effectiveMode: 'realtime', voiceOverrideFallback: true,
  });
  expect(companionVoiceView(current)).toMatchObject({ fellBack: true, voiceOverride: null, globalVoice: 'marin' });
  const next = applyVoiceSettingsChange(current, { botId: 'bot', override: null });
  expect(companionVoiceView(next)).toMatchObject({ fellBack: false, overridden: false });
});

it('uses speech only when the computer has no realtime model', () => {
  const current = settings({ models: [], globalRealtimeSelection: null, companionOverride: { mode: 'realtime' } });
  expect(companionVoiceView(current)).toMatchObject({ mode: 'speech', modeOverride: null, globalMode: 'speech' });
});

it('offers no voice choice when the model has none or is missing', () => {
  const [model] = settings().models;
  expect(companionVoiceView(settings({ models: [{ ...model!, realtimeVoice: null }] })))
    .toMatchObject({ modelReady: true, voiceAvailable: false });
  expect(companionVoiceView(settings({ models: [{ ...model!, id: 'other' }], globalModeCustomized: true })))
    .toMatchObject({ mode: 'realtime', modelReady: false, voiceAvailable: false });
});

it('previews with the model and speed that the call would use', () => {
  const view = companionVoiceView(settings());
  expect(companionVoicePreview(view, 'cedar')).toEqual({ ...live, voice: 'cedar' });
  expect(companionVoicePreview(view, null)).toEqual(live);
  const spoken = companionVoiceView(settings({ companionOverride: { mode: 'speech' } }));
  expect(companionVoicePreview(spoken, 'coral')).toEqual({ ...speech, voice: 'coral' });
});
