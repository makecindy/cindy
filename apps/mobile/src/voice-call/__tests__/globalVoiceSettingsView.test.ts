import type { RemoteVoiceCallModelOption, RemoteVoiceCallSettingsResult } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';
import {
  realtimeModelPatch,
  realtimeProtocolPatch,
  realtimeVoicePatch,
  realtimeVoiceView,
  speechVoiceView,
  voiceChoicesWithCurrent,
  voiceConversationMode,
} from '../globalVoiceSettingsView';
import {
  applyVoiceSettingsPatch,
  hasVoiceSettingsOverride,
  readableVoiceChoices,
  remoteVoiceModelKey,
} from '../mobileVoiceSettingsModel';
import { voiceChoiceListItems } from '../voiceChoiceList';

const standard: RemoteVoiceCallModelOption = {
  id: 'std', name: 'Standard Model', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai-realtime',
  protocolLocked: true, recommendedTier: 'standard', systemVoices: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
  realtimeVoice: { defaultVoiceId: 'a', speed: { min: 0.5, max: 2, default: 1 } },
};
const pro: RemoteVoiceCallModelOption = {
  ...standard, id: 'pro', name: 'Pro Model', recommendedTier: 'pro', systemVoices: [{ id: 'p', name: 'P' }],
  realtimeVoice: { defaultVoiceId: 'p' },
};
const own: RemoteVoiceCallModelOption = {
  id: 'own', name: 'Own', providerId: 'relay', providerName: 'Relay', protocolLocked: false, systemVoices: [],
};
const base: RemoteVoiceCallSettingsResult = {
  models: [standard, pro, own], selection: null, previousSelection: null,
  resolvedDefault: { mode: 'realtime', providerId: 'xd', modelId: 'std', protocol: 'openai-realtime', voice: 'a' },
  globalMode: 'realtime', globalRealtimeTier: 'standard', globalRealtimeSelection: null,
  speechModels: [
    { id: 'tts', name: 'TTS', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai', protocolLocked: true,
      speedRange: { min: 0.9, max: 1.2 }, voices: [{ id: 'v', name: 'V' }] },
    { id: 'mine', name: 'Mine', providerId: 'relay', providerName: 'Relay', protocolLocked: false },
  ],
  resolvedSpeechDefault: { mode: 'speech', providerId: 'xd', modelId: 'tts', protocol: 'openai', voice: 'v' },
};

describe('realtime voice view', () => {
  it('offers the recommended models first and lists the rest without repeating them', () => {
    const view = realtimeVoiceView(base);
    expect(view.recommended.map((item) => item.tier)).toEqual(['standard', 'pro']);
    expect(view.others.map((model) => model.id)).toEqual(['own']);
    expect(view).toMatchObject({ activeTier: 'standard', customVoiceAllowed: false, speed: 1 });
    expect(view.speeds).toEqual([0.5, 0.85, 1, 1.1, 1.25, 1.5, 2]);
  });

  it('keeps voice and speed changes on the recommended model instead of pinning it', () => {
    expect(realtimeVoicePatch(realtimeVoiceView(base), { voice: 'b' })).toEqual({
      realtimeTier: 'standard', realtimeTierVoice: { voice: 'b' },
    });
  });

  it('switches to another model and back with its own voices', () => {
    const picked = applyVoiceSettingsPatch(base, realtimeModelPatch(base, own));
    const view = realtimeVoiceView(picked);
    expect(view).toMatchObject({ activeTier: null, selectedKey: remoteVoiceModelKey(own), customVoiceAllowed: true });
    expect(view.selection?.voice).toBe('marin');
    expect(realtimeProtocolPatch(view, 'qwen-audio-realtime')?.realtimeSelection)
      .toMatchObject({ modelId: 'own', protocol: 'qwen-audio-realtime' });

    const upgraded = realtimeVoiceView(applyVoiceSettingsPatch(picked, { realtimeTier: 'pro' }));
    expect(upgraded).toMatchObject({ activeTier: 'pro', selectedKey: null, speeds: [] });
    expect(upgraded.selection?.voice).toBe('p');
  });

  it('hides the voice choice when a model has no selectable voice', () => {
    const silent = { ...standard, realtimeVoice: null, systemVoices: [] };
    expect(realtimeVoiceView({ ...base, models: [silent] }).voiceAvailable).toBe(false);
  });

  it('still lists every model for computers without recommended models', () => {
    const { globalRealtimeTier: _tier, ...older } = base;
    const view = realtimeVoiceView(older);
    expect(view.recommended).toEqual([]);
    expect(view.others.map((model) => model.id)).toEqual(['std', 'pro', 'own']);
    expect(view.activeTier).toBeNull();
    expect(realtimeVoicePatch(view, { voice: 'b' })).toEqual({
      realtimeSelection: { ...base.resolvedDefault, voice: 'b' },
    });
  });
});

describe('speech voice view', () => {
  it('follows the computer default until a model is chosen', () => {
    const view = speechVoiceView(base, undefined);
    expect(view).toMatchObject({ selectedKey: null, protocol: 'openai', speed: 1 });
    expect(view.referenceVoices).toEqual([{ id: 'v', name: 'V' }]);
    expect(view.speeds).toEqual([1, 1.1]);
  });

  it('shows an unfinished choice before it can be saved', () => {
    const view = speechVoiceView(base, { mode: 'speech', providerId: 'relay', modelId: 'mine', voice: '' });
    expect(view.model?.id).toBe('mine');
    expect(view.protocol).toBeUndefined();
    expect(view.speeds).toEqual([]);
  });
});

describe('voice settings changes', () => {
  it('falls back to speech when no realtime model is available', () => {
    expect(voiceConversationMode(base)).toBe('realtime');
    expect(voiceConversationMode({ ...base, models: [] })).toBe('speech');
  });

  it('restores every default', () => {
    const changed = [
      { mode: 'speech' as const }, { realtimeTier: 'pro' as const, realtimeTierVoice: { voice: 'p' } },
      { sentencePlayback: false }, { openingGreeting: false },
    ].reduce(applyVoiceSettingsPatch, base);
    expect(hasVoiceSettingsOverride(changed)).toBe(true);
    const restored = applyVoiceSettingsPatch(changed, {
      mode: null, realtimeSelection: null, speechSelection: null, sentencePlayback: null, openingGreeting: null,
    });
    expect(hasVoiceSettingsOverride(restored)).toBe(false);
    expect(restored).toMatchObject({
      globalMode: 'realtime', globalRealtimeTier: 'standard', sentencePlayback: true, openingGreeting: true,
    });
    expect(restored.resolvedDefault?.modelId).toBe('std');
  });
});

describe('voice choices', () => {
  it('turns catalog names into readable titles', () => {
    expect(readableVoiceChoices([
      { id: '1', name: 'Talia - Warm Soft Guide' }, { id: '2', name: '龙安欢_v3.1' }, { id: 'marin', name: 'marin' },
    ])).toEqual([
      { id: '1', title: 'Talia', detail: 'Warm Soft Guide' }, { id: '2', title: '龙安欢' }, { id: 'marin', title: 'Marin' },
    ]);
    expect(readableVoiceChoices([{ id: '1', name: '龙安_v1' }, { id: '2', name: '龙安_v2' }]).map(({ title }) => title))
      .toEqual(['龙安_v1', '龙安_v2']);
  });

  it('keeps a voice that is not in the catalog visible', () => {
    expect(voiceChoicesWithCurrent([{ id: 'a', name: 'A' }], 'mine')[0]).toEqual({ id: 'mine', title: 'mine' });
    expect(voiceChoicesWithCurrent([{ id: 'a', name: 'A' }], 'a')).toHaveLength(1);
  });

  const choices = Array.from({ length: 12 }, (_, index) => ({ id: `v${index}`, title: `Voice ${index}` }));
  const ids = (items: ReturnType<typeof voiceChoiceListItems>) =>
    items.map((item) => (item.type === 'choice' ? item.choice.id : item.type === 'custom' ? `use:${item.id}` : item.title));

  it('brings a selected voice that is far down the list to the top', () => {
    const sections = [{ key: 'voices', choices }];
    expect(ids(voiceChoiceListItems(sections, '', 'v9', false)).slice(0, 2)).toEqual(['v9', 'v0']);
    expect(ids(voiceChoiceListItems(sections, '', 'v2', false)).slice(0, 2)).toEqual(['v0', 'v1']);
  });

  it('searches titles and IDs and drops empty sections', () => {
    const sections = [{ key: 'one', title: 'One', choices }, { key: 'two', title: 'Two', choices: [{ id: 'x', title: 'Other' }] }];
    expect(ids(voiceChoiceListItems(sections, ' OTHER ', null, false))).toEqual(['Two', 'x']);
    expect(ids(voiceChoiceListItems(sections, 'v11', null, false))).toEqual(['One', 'v11']);
  });

  it('offers a typed ID only where custom voices work and only when it is new', () => {
    const sections = [{ key: 'voices', choices }];
    expect(ids(voiceChoiceListItems(sections, 'my-voice', null, true))).toEqual(['use:my-voice']);
    expect(ids(voiceChoiceListItems(sections, 'my-voice', null, false))).toEqual([]);
    expect(ids(voiceChoiceListItems(sections, 'v3', null, true))).toEqual(['v3']);
  });
});
