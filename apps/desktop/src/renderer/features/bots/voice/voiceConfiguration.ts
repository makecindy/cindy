import { remoteVoicePreferenceKey } from '../../../../shared/remoteCompanionVoice';
import {
  normalizeVoiceConversationSelection,
  resolveSpeechSpeed,
  speechSpeedRange,
  voiceModelKey,
  type VoiceConversationModel,
  type VoiceConversationApi,
  type VoiceConversationSelection,
} from '@/../shared/voiceConversation';

/** Settings and call startup must resolve the same route without saving inferred defaults. */
export function resolveVoiceConfiguration(
  models: readonly VoiceConversationModel[],
  preference: VoiceConversationSelection | null,
  voice?: string,
  speed = preference?.speed,
) {
  const selectedModel = preference
    ? models.find((model) => voiceModelKey(model) === voiceModelKey(preference))
    : models.find((model) => model.pickerVisible !== false);
  const protocolOverride = selectedModel?.protocolLocked ? undefined : preference?.protocol;
  const incompatibleSavedProtocol = Boolean(
    selectedModel?.protocolLocked &&
    preference?.protocol !== undefined &&
    preference.protocol !== selectedModel.protocol,
  );
  // Voices do not transfer between adapters. Preserve the stored choice until
  // the user corrects it, but never start a call with a mismatched voice.
  const selectedVoice =
    voice ??
    (incompatibleSavedProtocol ? '' : (preference?.voice ?? selectedModel?.defaultVoice ?? ''));
  const protocol =
    protocolOverride ??
    selectedModel?.protocol ??
    ((selectedModel?.providerId ?? 'xd') === 'xd' ? 'openai' : undefined);
  const resolvedSpeed = selectedModel
    ? resolveSpeechSpeed(selectedModel.id, protocol, speed, selectedModel.speedRange)
    : undefined;
  const selection = selectedModel
    ? normalizeVoiceConversationSelection({
        providerId: selectedModel.providerId,
        agent: selectedModel.agent,
        modelId: selectedModel.id,
        protocol: protocolOverride,
        voice: selectedVoice,
        ...(resolvedSpeed !== undefined ? { speed: resolvedSpeed } : {}),
      })
    : null;
  return {
    selectedModel,
    protocolOverride,
    incompatibleSavedProtocol,
    selectedVoice,
    protocol,
    selection,
    speedRange: selectedModel ? speechSpeedRange(selectedModel.id, protocol, selectedModel.speedRange) : null,
    speed: resolvedSpeed,
    speedAdjusted: speed !== undefined && speed !== resolvedSpeed,
  };
}

/** The composer and the call host must validate the same saved route. */
export async function readVoiceCallConfiguration(api: VoiceConversationApi, botId: string, deviceId?: string) {
  const preferenceKey = deviceId ? remoteVoicePreferenceKey(deviceId, botId) : botId;
  const { realtimeSelection, selection: speechSelection, sentencePlayback = true } = await api.preference(preferenceKey);
  if (realtimeSelection) {
    const models = await api.realtimeModels?.();
    const available = models?.some(model => voiceModelKey(model) === voiceModelKey(realtimeSelection));
    return { selection: available ? realtimeSelection : null, sentencePlayback };
  }
  if (deviceId) return { selection: null, sentencePlayback };
  const { selection, protocol } = resolveVoiceConfiguration(await api.models(), speechSelection);
  return { selection: protocol ? selection : null, sentencePlayback };
}
