import {
  DEFAULT_VOICE_CALL_OPENING_GREETING,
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
export async function readVoiceCallConfiguration(api: VoiceConversationApi, botId?: string) {
  if (api.effectiveConfig) {
    const resolved = await api.effectiveConfig(botId || undefined);
    return {
      mode: resolved.mode,
      selection: resolved.selection,
      speechSelection: resolved.speechSelection,
      realtimeSelection: resolved.realtimeSelection,
      sentencePlayback: resolved.sentencePlayback,
      openingGreeting: resolved.openingGreeting,
    };
  }
  if (!botId) {
    const { selection, protocol } = resolveVoiceConfiguration(await api.models(), null);
    return {
      selection: protocol ? selection : null,
      sentencePlayback: true,
      openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
    };
  }
  const { realtimeSelection, selection: speechSelection, sentencePlayback = true } = await api.preference(botId);
  if (realtimeSelection) {
    const models = await api.realtimeModels?.();
    const available = models?.some(model => voiceModelKey(model) === voiceModelKey(realtimeSelection));
    return {
      selection: available ? realtimeSelection : null,
      sentencePlayback,
      openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
    };
  }
  const { selection, protocol } = resolveVoiceConfiguration(await api.models(), speechSelection);
  return {
    selection: protocol ? selection : null,
    sentencePlayback,
    openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
  };
}

/** Resolves the effective TTS selection for explicit message read-aloud (companions & ordinary tasks). */
export async function readSpeechPlaybackConfiguration(
  api: VoiceConversationApi,
  botId?: string,
): Promise<VoiceConversationSelection | undefined> {
  if (api.effectiveConfig) {
    const resolved = await api.effectiveConfig(botId || undefined);
    return resolved.speechSelection ?? undefined;
  }
  const [models, prefSelection] = await Promise.all([
    api.models(),
    botId
      ? api.preference(botId).then((p) => p.selection)
      : api.globalPreference
        ? api.globalPreference().then((p) => p.speechSelection)
        : Promise.resolve(null),
  ]);
  const { selection, protocol } = resolveVoiceConfiguration(models, prefSelection);
  return protocol && selection ? selection : undefined;
}
