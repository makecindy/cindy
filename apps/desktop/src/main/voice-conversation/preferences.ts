import {
  DEFAULT_VOICE_CALL_MODE,
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  normalizeCompanionVoiceOverride,
  normalizeCompanionVoiceOverrides,
  normalizeSentencePlaybackOverrides,
  normalizeSpeechVoiceId,
  normalizeVoiceCallMode,
  normalizeVoiceConversationPreferences,
  normalizeVoiceConversationSelection,
  resolveSpeechSpeed,
  voiceModelKey,
  type CompanionVoiceOverride,
  type EffectiveVoiceCallConfig,
  type GlobalVoiceConversationPreference,
  type SpeechProtocol,
  type VoiceCallMode,
  type VoiceConversationModel,
  type VoiceConversationPreference,
  type VoiceConversationSelection,
} from '../../shared/voiceConversation.js';
import type { VoiceInputSettings } from '../../shared/voiceInputData.js';
import {
  DEFAULT_REALTIME_VOICE_TIER,
  findRecommendedRealtimeTierModel,
  guidedRealtimeOutput,
  legacyCindyRealtimeAliasTier,
  normalizeRealtimeTierVoicePreferences,
  normalizeRealtimeVoicePreferences,
  normalizeRealtimeVoiceSelection,
  normalizeRealtimeVoiceTier,
  normalizeRealtimeVoiceTierVoicePreference,
  realtimeSystemVoices,
  resolveDefaultRealtimeModel,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
  type RealtimeVoiceTier,
  type RealtimeVoiceTierVoicePreference,
  type RealtimeVoiceTierVoicePreferences,
} from '../../shared/realtimeVoice.js';
import {
  gatewayReferenceSpeechVoices,
  referenceSpeechVoices,
} from '../../shared/speechVoices.js';

/**
 * Tier voice/speed preferences as the UI sees them, including the one-time
 * migration of a pre-tier cindy/realtime selection. Saving must start from
 * this view, otherwise the first update drops the not-yet-persisted values.
 */
function resolvedRealtimeTierVoicePreferences(
  settings: VoiceInputSettings,
): RealtimeVoiceTierVoicePreferences {
  const tierVoicePreferences: RealtimeVoiceTierVoicePreferences = {
    ...normalizeRealtimeTierVoicePreferences(settings.realtimeTierVoicePreferences),
  };
  const rawSelection = normalizeRealtimeVoiceSelection(settings.defaultRealtimeSelection) ?? null;
  const explicitTier = normalizeRealtimeVoiceTier(settings.defaultRealtimeTier);
  const legacyAliasTier = !explicitTier ? legacyCindyRealtimeAliasTier(rawSelection) : undefined;
  if (legacyAliasTier && rawSelection && !tierVoicePreferences[legacyAliasTier]) {
    const migratedPref = normalizeRealtimeVoiceTierVoicePreference({
      ...(rawSelection.voice ? { voice: rawSelection.voice } : {}),
      ...(rawSelection.speed !== undefined ? { speed: rawSelection.speed } : {}),
    });
    if (migratedPref) {
      tierVoicePreferences[legacyAliasTier] = migratedPref;
    }
  }
  return tierVoicePreferences;
}

export function globalVoicePreference(
  settings: VoiceInputSettings,
): GlobalVoiceConversationPreference {
  const modeOverride = normalizeVoiceCallMode(settings.voiceCallMode);
  const mode = modeOverride ?? DEFAULT_VOICE_CALL_MODE;
  const rawSelection = normalizeRealtimeVoiceSelection(settings.defaultRealtimeSelection) ?? null;
  const explicitTier = normalizeRealtimeVoiceTier(settings.defaultRealtimeTier);
  const legacyAliasTier = !explicitTier ? legacyCindyRealtimeAliasTier(rawSelection) : undefined;
  const tierVoicePreferences = resolvedRealtimeTierVoicePreferences(settings);
  const realtimeSelection = legacyAliasTier ? null : rawSelection;
  const realtimeTier: RealtimeVoiceTier =
    explicitTier ?? legacyAliasTier ?? DEFAULT_REALTIME_VOICE_TIER;
  const realtimeTierCustomized = !realtimeSelection && realtimeTier !== DEFAULT_REALTIME_VOICE_TIER;
  const hasTierVoicePrefs = Object.keys(tierVoicePreferences).length > 0;
  const previousRealtimeSelection = normalizeRealtimeVoiceSelection(
    settings.previousDefaultRealtimeSelection,
  );
  const speechSelection = normalizeVoiceConversationSelection(settings.conversationSelection) ?? null;
  const sentencePlaybackCustomized = typeof settings.defaultSentencePlaybackOverride === 'boolean';
  const sentencePlayback = sentencePlaybackCustomized
    ? (settings.defaultSentencePlaybackOverride as boolean)
    : true;
  const openingGreetingCustomized = typeof settings.defaultOpeningGreetingOverride === 'boolean';
  const openingGreeting = openingGreetingCustomized
    ? (settings.defaultOpeningGreetingOverride as boolean)
    : DEFAULT_VOICE_CALL_OPENING_GREETING;
  return {
    mode,
    modeCustomized: modeOverride !== undefined,
    realtimeTier,
    realtimeTierCustomized,
    ...(hasTierVoicePrefs ? { realtimeTierVoicePreferences: tierVoicePreferences } : {}),
    realtimeSelection,
    ...(previousRealtimeSelection ? { previousRealtimeSelection } : {}),
    speechSelection,
    sentencePlayback,
    sentencePlaybackCustomized,
    openingGreeting,
    openingGreetingCustomized,
    customized: Boolean(
      modeOverride !== undefined ||
        realtimeTierCustomized ||
        hasTierVoicePrefs ||
        realtimeSelection ||
        speechSelection ||
        sentencePlaybackCustomized ||
        openingGreetingCustomized,
    ),
  };
}

export function updateGlobalVoiceMode(
  mode: VoiceCallMode | null,
): Partial<VoiceInputSettings> {
  return { voiceCallMode: mode };
}

export function updateGlobalRealtimeTierPreference(
  settings: VoiceInputSettings,
  tier: RealtimeVoiceTier | null,
  voicePref?: RealtimeVoiceTierVoicePreference | null,
): Partial<VoiceInputSettings> {
  const current = normalizeRealtimeVoiceSelection(settings.defaultRealtimeSelection);
  const preservePreviousCustom =
    current && !legacyCindyRealtimeAliasTier(current) ? current : undefined;
  const nextPrefs: RealtimeVoiceTierVoicePreferences = {
    ...resolvedRealtimeTierVoicePreferences(settings),
  };
  if (tier === null) {
    return {
      defaultRealtimeTier: null,
      defaultRealtimeSelection: null,
      realtimeTierVoicePreferences: {},
      ...(preservePreviousCustom ? { previousDefaultRealtimeSelection: preservePreviousCustom } : {}),
    };
  }
  if (voicePref === null) {
    delete nextPrefs[tier];
  } else if (voicePref !== undefined) {
    const normalized = normalizeRealtimeVoiceTierVoicePreference(voicePref);
    if (normalized) {
      nextPrefs[tier] = {
        ...(nextPrefs[tier] ?? {}),
        ...normalized,
      };
    }
  }
  return {
    defaultRealtimeTier: tier === 'pro' ? 'pro' : null,
    defaultRealtimeSelection: null,
    realtimeTierVoicePreferences: nextPrefs,
    ...(preservePreviousCustom ? { previousDefaultRealtimeSelection: preservePreviousCustom } : {}),
  };
}

/**
 * Apply a recommended-tier preference update against the tier's current model
 * guide. A saved voice the guide no longer supports belongs to a previous
 * vendor, and its saved speed belongs to that model too. Rebuild such a stored
 * preference from the guide's defaults before merging this save, so a speed or
 * voice change applies cleanly; fields supplied by this save always win.
 */
export function reconcileRealtimeTierVoicePreference(
  settings: VoiceInputSettings,
  tier: RealtimeVoiceTier | null,
  voicePref: RealtimeVoiceTierVoicePreference | null | undefined,
  models: readonly RealtimeVoiceModel[],
): Partial<VoiceInputSettings> {
  if (tier === null || voicePref === null) {
    return updateGlobalRealtimeTierPreference(settings, tier, voicePref);
  }
  const guide = resolveDefaultRealtimeModel(models, tier)?.realtimeVoice;
  const stored = resolvedRealtimeTierVoicePreferences(settings)[tier];
  if (
    !guide ||
    !stored?.voice ||
    guide.voices.some((option) => option.id === stored.voice)
  ) {
    return updateGlobalRealtimeTierPreference(settings, tier, voicePref);
  }
  const speed = voicePref?.speed ?? guide.speed?.default;
  const settledPreference = normalizeRealtimeVoiceTierVoicePreference({
    voice: guide.defaultVoiceId,
    ...(speed !== undefined ? { speed } : {}),
  });
  const sanitizedSettings: VoiceInputSettings = {
    ...settings,
    realtimeTierVoicePreferences: {
      ...resolvedRealtimeTierVoicePreferences(settings),
      ...(settledPreference ? { [tier]: settledPreference } : {}),
    },
  };
  return updateGlobalRealtimeTierPreference(sanitizedSettings, tier, voicePref);
}

export function updateGlobalRealtimePreference(
  settings: VoiceInputSettings,
  selection: RealtimeVoiceSelection | null,
): Partial<VoiceInputSettings> {
  const legacyTier = legacyCindyRealtimeAliasTier(selection);
  if (selection && legacyTier) {
    // Older clients still submit the transitional cindy/realtime* alias as a
    // complete selection. Persist its voice/speed into the tier preference:
    // a plain alias selection is dropped on read, and an existing tier
    // preference would otherwise mask the user's edit.
    return updateGlobalRealtimeTierPreference(settings, legacyTier, {
      ...(selection.voice ? { voice: selection.voice } : {}),
      ...(selection.speed !== undefined ? { speed: selection.speed } : {}),
    });
  }
  const current = normalizeRealtimeVoiceSelection(settings.defaultRealtimeSelection);
  const preservePreviousCustom =
    current && !legacyCindyRealtimeAliasTier(current) ? current : undefined;
  if (selection) {
    return {
      defaultRealtimeSelection: selection,
      previousDefaultRealtimeSelection: null,
    };
  }
  return {
    defaultRealtimeTier: null,
    defaultRealtimeSelection: null,
    realtimeTierVoicePreferences: {},
    ...(preservePreviousCustom ? { previousDefaultRealtimeSelection: preservePreviousCustom } : {}),
  };
}

export function updateGlobalSpeechPreference(
  selection: VoiceConversationSelection | null | undefined,
  sentencePlayback?: boolean | null,
): Partial<VoiceInputSettings> {
  const patch: Partial<VoiceInputSettings> = {};
  if (selection !== undefined) {
    patch.conversationSelection = selection;
  }
  if (sentencePlayback !== undefined) {
    patch.defaultSentencePlaybackOverride = sentencePlayback;
  }
  return patch;
}

export function updateGlobalOpeningGreeting(
  enabled: boolean | null,
): Partial<VoiceInputSettings> {
  return { defaultOpeningGreetingOverride: enabled };
}

export function companionVoiceOverride(
  settings: VoiceInputSettings,
  botId: string,
): CompanionVoiceOverride | undefined {
  const overrides = normalizeCompanionVoiceOverrides(settings.companionVoiceOverrides);
  if (Object.hasOwn(overrides, botId)) return overrides[botId];
  return undefined;
}

export function updateCompanionVoiceOverride(
  settings: VoiceInputSettings,
  botId: string,
  override: CompanionVoiceOverride | null,
): Partial<VoiceInputSettings> {
  const overrides = normalizeCompanionVoiceOverrides(settings.companionVoiceOverrides);
  const normalized = override ? normalizeCompanionVoiceOverride(override) : undefined;
  if (normalized) {
    const previous = Object.hasOwn(overrides, botId) ? overrides[botId] : undefined;
    // Older clients may resend the same voice without its model key.
    if (
      !normalized.realtimeModelKey && previous?.realtimeModelKey &&
      normalized.realtimeVoice === previous.realtimeVoice &&
      normalized.realtimeProtocol === previous.realtimeProtocol
    ) {
      normalized.realtimeModelKey = previous.realtimeModelKey;
    }
    Object.defineProperty(overrides, botId, {
      value: normalized,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    delete overrides[botId];
  }
  // Clear legacy per-companion full selections for this botId so the simplified
  // override is the single source of truth once edited.
  const realtimeSelections = normalizeRealtimeVoicePreferences(settings.realtimeSelections);
  const previousRealtimeSelections = normalizeRealtimeVoicePreferences(
    settings.previousRealtimeSelections,
  );
  const conversationSelections = normalizeVoiceConversationPreferences(
    settings.conversationSelections,
  );
  delete realtimeSelections[botId];
  delete previousRealtimeSelections[botId];
  delete conversationSelections[botId];
  return {
    companionVoiceOverrides: overrides,
    conversationSentencePlayback: updateSentencePlaybackPreference(settings, botId, null),
    realtimeSelections,
    previousRealtimeSelections,
    conversationSelections,
  };
}

export function companionVoicePreference(
  settings: VoiceInputSettings,
  botId: string,
): VoiceConversationPreference {
  const map = normalizeVoiceConversationPreferences(settings.conversationSelections);
  const selection = Object.hasOwn(map, botId)
    ? map[botId]
    : (settings.conversationSelection ?? null);
  const playback = normalizeSentencePlaybackOverrides(settings.conversationSentencePlayback);
  const hasOverride = Object.hasOwn(playback, botId);
  const active = normalizeRealtimeVoicePreferences(settings.realtimeSelections);
  const previous = normalizeRealtimeVoicePreferences(settings.previousRealtimeSelections);
  const override = companionVoiceOverride(settings, botId);
  const defaultSentencePlayback =
    typeof settings.defaultSentencePlaybackOverride === 'boolean'
      ? settings.defaultSentencePlaybackOverride
      : true;
  return {
    selection,
    customized: !!selection || hasOverride || Boolean(override),
    sentencePlayback: hasOverride ? playback[botId] : defaultSentencePlayback,
    ...(Object.hasOwn(active, botId) ? { realtimeSelection: active[botId] } : {}),
    ...(Object.hasOwn(previous, botId) ? { previousRealtimeSelection: previous[botId] } : {}),
    ...(override ? { companionOverride: override } : {}),
  };
}

export function updateRealtimeVoicePreference(
  settings: VoiceInputSettings,
  botId: string,
  selection: RealtimeVoiceSelection | null,
) {
  const active = normalizeRealtimeVoicePreferences(settings.realtimeSelections);
  const previous = normalizeRealtimeVoicePreferences(settings.previousRealtimeSelections);
  if (selection) {
    Object.defineProperty(active, botId, {
      value: selection,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    delete previous[botId];
  } else if (Object.hasOwn(active, botId)) {
    Object.defineProperty(previous, botId, {
      value: active[botId],
      enumerable: true,
      configurable: true,
      writable: true,
    });
    delete active[botId];
  }
  const overrides = normalizeCompanionVoiceOverrides(settings.companionVoiceOverrides);
  if (!Object.hasOwn(overrides, botId)) {
    return { realtimeSelections: active, previousRealtimeSelections: previous };
  }
  // A legacy full selection replaces the simplified settings for this companion.
  // Otherwise its write would be persisted and returned but ignored by the resolver.
  delete overrides[botId];
  return {
    realtimeSelections: active,
    previousRealtimeSelections: previous,
    companionVoiceOverrides: overrides,
  };
}

export function updateSentencePlaybackPreference(
  settings: VoiceInputSettings,
  botId: string,
  enabled: boolean | null,
): Record<string, boolean> {
  const map = normalizeSentencePlaybackOverrides(settings.conversationSentencePlayback);
  if (enabled === null) delete map[botId];
  else
    Object.defineProperty(map, botId, {
      value: enabled,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return map;
}

/** Read the latest map in Main before changing one key; windows never overwrite each other. */
export function updateCompanionVoicePreference(
  settings: VoiceInputSettings,
  botId: string,
  selection: VoiceConversationSelection | null,
): Record<string, VoiceConversationSelection | null> {
  const map = normalizeVoiceConversationPreferences(settings.conversationSelections);
  // A null entry clears only this companion's legacy global selection. It stores
  // no derived model/voice default; other companions retain their old preference.
  if (selection || settings.conversationSelection)
    Object.defineProperty(map, botId, {
      value: selection,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  else delete map[botId];
  return map;
}

const KNOWN_OPENAI_REALTIME_VOICES = new Set(
  realtimeSystemVoices('openai-realtime', 'gpt-realtime').map((v) => v.id),
);
const KNOWN_GLM_REALTIME_VOICES = new Set(
  realtimeSystemVoices('glm-realtime', 'glm-realtime-flash').map((v) => v.id),
);
const KNOWN_GEMINI_LIVE_VOICES = new Set(
  realtimeSystemVoices('gemini-live', 'gemini-4-live').map((v) => v.id),
);

function isRealtimeVoiceOverrideCompatible(
  override: CompanionVoiceOverride,
  resolved: { selection: RealtimeVoiceSelection; model: RealtimeVoiceModel },
): boolean {
  const voice = normalizeSpeechVoiceId(override.realtimeVoice);
  if (resolved.model.providerId === 'xd' &&
    !resolved.model.realtimeVoice?.voices.some(option => option.id === voice)) return false;
  if (!voice) return false;
  if (override.realtimeProtocol && override.realtimeProtocol !== resolved.selection.protocol) {
    return false;
  }
  const protocol = resolved.selection.protocol;
  const systemVoices = resolved.model.systemVoices?.length
    ? resolved.model.systemVoices
    : realtimeSystemVoices(protocol, resolved.model.id);
  if (systemVoices.some((v) => v.id === voice)) return true;
  const modelKey = override.realtimeModelKey;
  const matchesModel = modelKey === voiceModelKey(resolved.model);
  if (!resolved.model.protocolLocked) return !modelKey || matchesModel;
  if (protocol === 'qwen-audio-realtime') {
    return Boolean(
      resolved.model.hasCustomVoiceCatalog && matchesModel &&
      !KNOWN_OPENAI_REALTIME_VOICES.has(voice) &&
      !KNOWN_GLM_REALTIME_VOICES.has(voice) &&
      !KNOWN_GEMINI_LIVE_VOICES.has(voice),
    );
  }
  return false;
}

function isSpeechVoiceOverrideCompatible(
  override: CompanionVoiceOverride,
  resolved: { protocol: SpeechProtocol; model: VoiceConversationModel },
): boolean {
  const voice = normalizeSpeechVoiceId(override.speechVoice);
  if (!voice || (override.speechProtocol && override.speechProtocol !== resolved.protocol)) {
    return false;
  }
  const sameModel = !override.speechModelKey || override.speechModelKey === voiceModelKey(resolved.model);
  // Without a recorded protocol, custom IDs are safe only on a fixed-protocol model.
  if (sameModel && (override.speechProtocol || resolved.model.protocolLocked)) return true;
  const refs =
    (resolved.model.providerId ?? 'xd') === 'xd'
      ? gatewayReferenceSpeechVoices(resolved.model.id).map((v) => v.id)
      : referenceSpeechVoices(resolved.model.id, resolved.protocol);
  return refs.includes(voice);
}

function resolveCatalogRealtime(
  saved: RealtimeVoiceSelection | null,
  models: readonly RealtimeVoiceModel[],
  tier: RealtimeVoiceTier = DEFAULT_REALTIME_VOICE_TIER,
  tierVoicePreferences?: RealtimeVoiceTierVoicePreferences,
): { selection: RealtimeVoiceSelection; model: RealtimeVoiceModel } | null {
  if (saved) {
    const exact = models.find((m) => voiceModelKey(m) === voiceModelKey(saved));
    const legacyTier = !exact ? legacyCindyRealtimeAliasTier(saved) : undefined;
    const matched = exact ?? (legacyTier ? findRecommendedRealtimeTierModel(models, legacyTier) : undefined);
    if (!matched) return null;
    const protocol = matched.protocolLocked && matched.protocol ? matched.protocol : saved.protocol;
    if (matched.providerId === 'xd') {
      const { voice, speed } = guidedRealtimeOutput(matched.realtimeVoice, saved.voice, saved.speed);
      const selection: RealtimeVoiceSelection = {
        ...saved,
        modelId: matched.id,
        protocol,
        voice: voice ?? '',
      };
      if (speed === undefined) delete selection.speed;
      else selection.speed = speed;
      return { selection, model: matched };
    }
    return { selection: { ...saved, protocol }, model: matched };
  }
  const candidate = resolveDefaultRealtimeModel(models, tier);
  if (!candidate) return null;
  const protocol = candidate.protocol ?? 'openai-realtime';
  if (candidate.providerId === 'xd') {
    // The selected tier may fall back to another tier's model. Use only the
    // effective model's preference so the phone, desktop preview and dial all
    // agree; the other tier's saved preference stays for when it returns.
    const effectiveTier = candidate.recommendedTier ?? tier;
    const tierPref = tierVoicePreferences?.[effectiveTier];
    const { voice, speed } = guidedRealtimeOutput(
      candidate.realtimeVoice,
      tierPref?.voice ?? '',
      tierPref?.speed,
    );
    return {
      selection: {
        mode: 'realtime',
        providerId: 'xd',
        modelId: candidate.id,
        protocol,
        voice: voice ?? '',
        ...(speed !== undefined ? { speed } : {}),
      },
      model: candidate,
    };
  }
  const voice =
    candidate.systemVoices?.[0]?.id ?? realtimeSystemVoices(protocol, candidate.id)[0]?.id ?? 'alloy';
  return {
    selection: {
      mode: 'realtime',
      providerId: candidate.providerId,
      ...(candidate.agent ? { agent: candidate.agent } : {}),
      modelId: candidate.id,
      protocol,
      voice,
    },
    model: candidate,
  };
}

/**
 * Normalize a saved custom realtime selection before a settings surface shows
 * or edits it. Mirrors the tier path: a non-empty voice the current guide no
 * longer supports belongs to a previous vendor, so its speed resets as well.
 * A selection whose model is absent stays intact here; callers decide whether
 * it is still listed.
 */
export function resolveSavedRealtimeSelection(
  saved: RealtimeVoiceSelection | null | undefined,
  models: readonly RealtimeVoiceModel[],
): RealtimeVoiceSelection | null {
  const normalized = normalizeRealtimeVoiceSelection(saved);
  if (!normalized) return null;
  return resolveCatalogRealtime(normalized, models)?.selection ?? normalized;
}

function resolveCatalogSpeech(
  saved: VoiceConversationSelection | null,
  models: readonly VoiceConversationModel[],
): { selection: VoiceConversationSelection; model: VoiceConversationModel; protocol: SpeechProtocol } | null {
  const selectedModel = saved
    ? models.find((m) => voiceModelKey(m) === voiceModelKey(saved))
    : models.find((m) => m.pickerVisible !== false);
  if (!selectedModel) return null;
  const protocolOverride = selectedModel.protocolLocked ? undefined : saved?.protocol;
  const incompatibleSavedProtocol = Boolean(
    selectedModel.protocolLocked &&
      saved?.protocol !== undefined &&
      saved.protocol !== selectedModel.protocol,
  );
  const protocol =
    protocolOverride ??
    selectedModel.protocol ??
    ((selectedModel.providerId ?? 'xd') === 'xd' ? 'openai' : undefined);
  if (!protocol) return null;
  const voice = incompatibleSavedProtocol ? '' : (saved?.voice ?? selectedModel.defaultVoice ?? '');
  const speed = resolveSpeechSpeed(selectedModel.id, protocol, saved?.speed, selectedModel.speedRange);
  const normalized = normalizeVoiceConversationSelection({
    providerId: selectedModel.providerId,
    agent: selectedModel.agent,
    modelId: selectedModel.id,
    protocol: protocolOverride,
    voice,
    ...(speed !== undefined ? { speed } : {}),
  });
  return normalized ? { selection: normalized, model: selectedModel, protocol } : null;
}

/**
 * Single authoritative voice call configuration resolver used by Desktop,
 * RemoteVoiceCallBridge, and Mobile settings/probe/start flows.
 */
export function resolveEffectiveVoiceCallConfig(input: {
  settings: VoiceInputSettings;
  botId?: string;
  realtimeModels: readonly RealtimeVoiceModel[];
  speechModels: readonly VoiceConversationModel[];
}): EffectiveVoiceCallConfig {
  const { settings, botId, realtimeModels, speechModels } = input;
  const globalPref = globalVoicePreference(settings);
  const override = botId ? companionVoiceOverride(settings, botId) : undefined;
  const legacyRealtimeMap = normalizeRealtimeVoicePreferences(settings.realtimeSelections);
  const legacySpeechMap = normalizeVoiceConversationPreferences(settings.conversationSelections);
  const legacyPlaybackMap = normalizeSentencePlaybackOverrides(settings.conversationSentencePlayback);

  const legacyBotRealtime =
    botId && !override && Object.hasOwn(legacyRealtimeMap, botId)
      ? legacyRealtimeMap[botId]
      : null;
  const legacyBotSpeech =
    botId && !override && Object.hasOwn(legacySpeechMap, botId)
      ? legacySpeechMap[botId]
      : null;

  const savedRealtime = legacyBotRealtime ?? globalPref.realtimeSelection;
  const baseRealtime = resolveCatalogRealtime(
    savedRealtime,
    realtimeModels,
    globalPref.realtimeTier ?? DEFAULT_REALTIME_VOICE_TIER,
    globalPref.realtimeTierVoicePreferences,
  );
  const baseSpeech = resolveCatalogSpeech(
    legacyBotSpeech ?? globalPref.speechSelection,
    speechModels,
  );

  const legacyMode = legacyBotRealtime ? 'realtime' : legacyBotSpeech ? 'speech' : undefined;
  const explicitMode = override?.mode ?? legacyMode ?? (globalPref.modeCustomized ? globalPref.mode : undefined);
  const modeExplicit = explicitMode !== undefined;
  let mode: VoiceCallMode = explicitMode ?? DEFAULT_VOICE_CALL_MODE;
  let modeAutoFallback = false;
  const retiredGatewaySelection = savedRealtime?.providerId === 'xd' && !baseRealtime;
  if (mode === 'realtime' && !baseRealtime &&
    (realtimeModels.length === 0 || retiredGatewaySelection || (!modeExplicit && baseSpeech))) {
    mode = 'speech';
    modeAutoFallback = true;
  }

  let realtimeSelection = baseRealtime?.selection ?? null;
  let speechSelection = baseSpeech?.selection ?? null;
  let realtimeVoiceFallback = false;
  let speechVoiceFallback = false;

  if (baseRealtime && override?.realtimeVoice) {
    if (isRealtimeVoiceOverrideCompatible(override, baseRealtime)) {
      realtimeSelection = {
        ...baseRealtime.selection,
        voice: override.realtimeVoice,
      };
    } else {
      realtimeVoiceFallback = true;
    }
  }
  if (baseSpeech && override?.speechVoice) {
    if (isSpeechVoiceOverrideCompatible(override, baseSpeech)) {
      speechSelection = {
        ...baseSpeech.selection,
        voice: override.speechVoice,
      };
    } else {
      speechVoiceFallback = true;
    }
  }

  const sentencePlayback =
    botId && Object.hasOwn(legacyPlaybackMap, botId)
      ? legacyPlaybackMap[botId]
      : globalPref.sentencePlayback;

  const activeSelection = mode === 'realtime' ? realtimeSelection : speechSelection;
  const activeModelName = mode === 'realtime' ? baseRealtime?.model.name : baseSpeech?.model.name;
  const voiceOverrideFallback =
    mode === 'realtime' ? realtimeVoiceFallback : speechVoiceFallback;

  return {
    mode,
    modeExplicit,
    modeAutoFallback,
    selection: activeSelection,
    speechSelection,
    realtimeSelection,
    voiceOverrideFallback,
    ...(activeModelName ? { modelName: activeModelName } : {}),
    sentencePlayback,
    openingGreeting: globalPref.openingGreeting,
  };
}
