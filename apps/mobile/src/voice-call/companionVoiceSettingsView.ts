import {
  voiceModelKey,
  type RemoteVoiceCallCompanionOverride,
  type RemoteVoiceCallMode,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import {
  realtimeVoiceView,
  speechVoiceView,
  type RealtimeVoiceView,
  type SpeechVoiceView,
} from './globalVoiceSettingsView';
import {
  resolveCompanionOverrideVoice,
  speechModelCompatibilityKey,
  type VoicePreviewSelection,
} from './mobileVoiceSettingsModel';

export interface CompanionVoiceView {
  globalMode: RemoteVoiceCallMode;
  mode: RemoteVoiceCallMode;
  modeOverride: RemoteVoiceCallMode | null;
  realtime: RealtimeVoiceView;
  speech: SpeechVoiceView;
  modelReady: boolean;
  voiceAvailable: boolean;
  customVoiceAllowed: boolean;
  voices: readonly RemoteVoiceCallVoiceOption[];
  voiceOverride: string | null;
  globalVoice: string;
  overridden: boolean;
  fellBack: boolean;
}

export function companionVoiceView(settings: RemoteVoiceCallSettingsResult): CompanionVoiceView {
  const realtime = realtimeVoiceView(settings);
  const speech = speechVoiceView(settings, undefined);
  const speechReady = Boolean(speech.model && speech.protocol);
  const preferred = settings.globalMode ?? 'realtime';
  const globalMode = settings.models.length === 0
    || (preferred === 'realtime' && !settings.globalModeCustomized && !realtime.model && speechReady)
    ? 'speech'
    : preferred;
  const override = settings.companionOverride ?? null;
  const modeOverride = settings.models.length === 0 && override?.mode === 'realtime'
    ? null
    : override?.mode ?? null;
  const mode = settings.models.length === 0 ? 'speech' : modeOverride ?? globalMode;
  const speaking = mode === 'speech';
  const voices = speaking ? speech.referenceVoices : realtime.voices;
  return {
    globalMode,
    mode,
    modeOverride,
    realtime,
    speech,
    modelReady: speaking ? speechReady : Boolean(realtime.model),
    voiceAvailable: speaking ? speechReady : Boolean(realtime.model) && realtime.voiceAvailable,
    customVoiceAllowed: speaking || realtime.customVoiceAllowed,
    voices,
    voiceOverride: resolveCompanionOverrideVoice({
      companionOverride: override,
      effectiveMode: mode,
      hostEffectiveMode: settings.effectiveMode,
      voiceOverrideFallback: settings.voiceOverrideFallback,
      activeSpeechProtocol: speech.protocol,
      activeSpeechCompatKey: speechModelCompatibilityKey(speech.selection),
      globalRealtimeProtocol: realtimeProtocol(realtime),
      activeRealtimeCompatKey: realtime.selection ? voiceModelKey(realtime.selection) : undefined,
      realtimeSystemVoices: speaking ? undefined : voices,
    }),
    globalVoice: speaking
      ? speech.selection?.voice || speech.model?.defaultVoice || ''
      : realtime.selection?.voice ?? '',
    overridden: Boolean(override?.mode || override?.realtimeVoice || override?.speechVoice),
    fellBack: Boolean(settings.voiceOverrideFallback),
  };
}

function realtimeProtocol({ model, selection }: RealtimeVoiceView) {
  return model?.protocolLocked ? model.protocol ?? selection?.protocol : selection?.protocol;
}

function compact(override: RemoteVoiceCallCompanionOverride): RemoteVoiceCallCompanionOverride | null {
  return override.mode || override.realtimeVoice || override.speechVoice ? override : null;
}

export function companionModeOverride(
  settings: RemoteVoiceCallSettingsResult,
  mode: RemoteVoiceCallMode | null,
): RemoteVoiceCallCompanionOverride | null {
  const { mode: _mode, ...rest } = settings.companionOverride ?? {};
  return compact(mode ? { ...rest, mode } : rest);
}

export function companionVoiceOverride(
  settings: RemoteVoiceCallSettingsResult,
  view: CompanionVoiceView,
  voice: string | null,
): RemoteVoiceCallCompanionOverride | null | undefined {
  const current = settings.companionOverride ?? {};
  if (view.mode === 'speech') {
    const { speechModelKey: _model, speechProtocol: _protocol, speechVoice: _voice, ...rest } = current;
    if (!voice) return compact(rest);
    const speechModelKey = speechModelCompatibilityKey(view.speech.selection);
    const speechProtocol = view.speech.protocol;
    return speechModelKey && speechProtocol
      ? { ...rest, speechVoice: voice, speechProtocol, speechModelKey }
      : undefined;
  }
  const { realtimeModelKey: _model, realtimeProtocol: _protocol, realtimeVoice: _voice, ...rest } = current;
  if (!voice) return compact(rest);
  const protocol = realtimeProtocol(view.realtime);
  return view.realtime.selection && protocol
    ? {
        ...rest,
        realtimeVoice: voice,
        realtimeProtocol: protocol,
        realtimeModelKey: voiceModelKey(view.realtime.selection),
      }
    : undefined;
}

export function companionVoicePreview(
  view: CompanionVoiceView,
  voice: string | null,
): VoicePreviewSelection | null {
  const wanted = voice || view.globalVoice;
  if (view.mode === 'speech') {
    const { protocol, selection } = view.speech;
    return selection && protocol && wanted
      ? { ...selection, mode: 'speech', protocol, voice: wanted }
      : null;
  }
  const { selection } = view.realtime;
  const protocol = realtimeProtocol(view.realtime);
  return selection && protocol && wanted ? { ...selection, protocol, voice: wanted } : null;
}
