import type {
  RemoteVoiceCallMode,
  RemoteVoiceCallModelOption,
  RemoteVoiceCallProtocol,
  RemoteVoiceCallRealtimeTier,
  RemoteVoiceCallSelection,
  RemoteVoiceCallSettingsResult,
  RemoteVoiceCallSpeechModelOption,
  RemoteVoiceCallSpeechProtocol,
  RemoteVoiceCallSpeechSelection,
  RemoteVoiceCallTierVoicePreference,
  RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import {
  buildSelectionForModel,
  findRecommendedRemoteTierModel,
  findRemoteSpeechModel,
  findRemoteVoiceModel,
  isRemoteVoiceSettingsV3,
  readableVoiceChoices,
  remoteSpeechSelectionKey,
  remoteVoiceModelKey,
  remoteVoiceSelectionKey,
  resolveRemoteVoiceOptions,
  supportsRealtimeSpeed,
  visibleRemoteSpeechModels,
  visibleRemoteVoiceModels,
  VOICE_SPEED_PRESETS,
  type RemoteVoiceSettingsPatch,
  type VoiceChoice,
} from './mobileVoiceSettingsModel';

export interface RealtimeVoiceView {
  recommended: { tier: RemoteVoiceCallRealtimeTier; model: RemoteVoiceCallModelOption }[];
  others: RemoteVoiceCallModelOption[];
  activeTier: RemoteVoiceCallRealtimeTier | null;
  selectedKey: string | null;
  selection: RemoteVoiceCallSelection | null;
  model: RemoteVoiceCallModelOption | undefined;
  voices: RemoteVoiceCallVoiceOption[];
  voiceAvailable: boolean;
  customVoiceAllowed: boolean;
  speeds: number[];
  speed: number;
}

export interface SpeechVoiceView {
  models: RemoteVoiceCallSpeechModelOption[];
  selectedKey: string | null;
  selection: RemoteVoiceCallSpeechSelection | null;
  model: RemoteVoiceCallSpeechModelOption | undefined;
  protocol: RemoteVoiceCallSpeechProtocol | undefined;
  referenceVoices: RemoteVoiceCallVoiceOption[];
  speeds: number[];
  speed: number;
}

export function voiceConversationMode(settings: RemoteVoiceCallSettingsResult): RemoteVoiceCallMode {
  return settings.models.length > 0 ? settings.globalMode ?? 'realtime' : 'speech';
}

function speedChoices(
  range: { min: number; max: number; default?: number } | null | undefined,
  current: number,
): number[] {
  const presets = range
    ? VOICE_SPEED_PRESETS.filter((value) => value >= range.min && value <= range.max)
    : VOICE_SPEED_PRESETS;
  const edges = range?.default === undefined ? [] : [range.min, range.default, range.max];
  return [...new Set([...edges, ...presets, current])].sort((a, b) => a - b);
}

export function realtimeVoiceView(settings: RemoteVoiceCallSettingsResult): RealtimeVoiceView {
  const custom = settings.globalRealtimeSelection ?? null;
  const selection = custom ?? settings.resolvedDefault;
  const model = findRemoteVoiceModel(settings.models, selection);
  const standard = findRecommendedRemoteTierModel(settings.models, 'standard');
  const pro = findRecommendedRemoteTierModel(settings.models, 'pro');
  const recommended = isRemoteVoiceSettingsV3(settings)
    ? [
        ...(standard ? [{ tier: 'standard' as const, model: standard }] : []),
        ...(pro ? [{ tier: 'pro' as const, model: pro }] : []),
      ]
    : [];
  const activeTier = custom || recommended.length === 0
    ? null
    : (settings.globalRealtimeTier === 'pro' || !standard) && pro ? 'pro' : 'standard';
  const selectedKey = custom ? remoteVoiceSelectionKey(custom) : null;
  const recommendedKeys = new Set(recommended.map((item) => remoteVoiceModelKey(item.model)));
  const guide = model?.realtimeVoice;
  const guideSpeed = guide?.speed;
  const speed = selection?.speed ?? guideSpeed?.default ?? 1;
  const speedAvailable = guide === undefined ? supportsRealtimeSpeed(selection) : Boolean(guideSpeed);
  return {
    recommended,
    others: visibleRemoteVoiceModels(settings.models, custom, settings.previousSelection)
      .filter((item) => {
        const key = remoteVoiceModelKey(item);
        return !recommendedKeys.has(key) || key === selectedKey;
      }),
    activeTier,
    selectedKey,
    selection,
    model,
    voices: selection ? resolveRemoteVoiceOptions(model, selection.protocol) : [],
    voiceAvailable: Boolean(selection) && guide !== null,
    customVoiceAllowed: guide === undefined,
    speeds: speedAvailable ? speedChoices(guideSpeed, speed) : [],
    speed,
  };
}

export function speechVoiceView(
  settings: RemoteVoiceCallSettingsResult,
  draft: RemoteVoiceCallSpeechSelection | undefined,
): SpeechVoiceView {
  const models = settings.speechModels ?? [];
  const explicit = draft ?? settings.globalSpeechSelection ?? null;
  const selection = explicit ?? settings.resolvedSpeechDefault ?? null;
  const model = findRemoteSpeechModel(models, selection);
  const detected = model?.protocol ?? (model?.providerId === 'xd' ? 'openai' : undefined);
  const protocol = model?.protocolLocked ? detected : selection?.protocol ?? detected;
  const speed = selection?.speed ?? 1;
  return {
    models: visibleRemoteSpeechModels(models, explicit),
    selectedKey: explicit ? remoteSpeechSelectionKey(explicit) : null,
    selection,
    model,
    protocol,
    referenceVoices: protocol === detected ? model?.voices ?? [] : [],
    speeds: model?.speedRange ? speedChoices(model.speedRange, speed) : [],
    speed,
  };
}

export function realtimeModelPatch(
  settings: RemoteVoiceCallSettingsResult,
  model: RemoteVoiceCallModelOption,
): RemoteVoiceSettingsPatch {
  return {
    realtimeSelection: buildSelectionForModel(
      model,
      settings.globalRealtimeSelection ?? settings.previousSelection,
    ),
  };
}

export function realtimeVoicePatch(
  view: RealtimeVoiceView,
  change: RemoteVoiceCallTierVoicePreference,
): RemoteVoiceSettingsPatch | null {
  if (view.activeTier) return { realtimeTier: view.activeTier, realtimeTierVoice: change };
  return view.selection ? { realtimeSelection: { ...view.selection, ...change } } : null;
}

export function realtimeProtocolPatch(
  view: RealtimeVoiceView,
  protocol: RemoteVoiceCallProtocol,
): RemoteVoiceSettingsPatch | null {
  if (!view.selection) return null;
  const voices = resolveRemoteVoiceOptions(view.model, protocol);
  const keepsVoice = voices.some((voice) => voice.id === view.selection?.voice);
  return {
    realtimeSelection: {
      ...view.selection,
      protocol,
      voice: keepsVoice ? view.selection.voice : voices[0]?.id ?? view.selection.voice,
    },
  };
}

export function voiceChoicesWithCurrent(
  voices: readonly RemoteVoiceCallVoiceOption[],
  current: string | undefined,
): VoiceChoice[] {
  const choices = readableVoiceChoices(voices);
  return current && !choices.some((choice) => choice.id === current)
    ? [{ id: current, title: current }, ...choices]
    : choices;
}
