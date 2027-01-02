import {
  REMOTE_CINDY_REALTIME_MODEL_ID,
  REMOTE_CINDY_REALTIME_PRO_MODEL_ID,
  voiceModelKey,
  type RemoteVoiceCallCompanionOverride,
  type RemoteVoiceCallMode,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallPerMinuteEstimate,
  type RemoteVoiceCallProtocol,
  type RemoteVoiceCallRealtimeTier,
  type RemoteVoiceCallRequest,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechModelOption,
  type RemoteVoiceCallSpeechProtocol,
  type RemoteVoiceCallSpeechSelection,
  type RemoteVoiceCallTierVoicePreference,
  type RemoteVoiceCallVoiceOption,
  type RemoteVoiceCallVoicesResult,
} from '@cindy/device-link';

export const COMPATIBLE_REMOTE_REALTIME_PROTOCOLS: readonly RemoteVoiceCallProtocol[] = [
  'openai-realtime',
  'qwen-audio-realtime',
];

export const COMPATIBLE_REMOTE_SPEECH_PROTOCOLS: readonly RemoteVoiceCallSpeechProtocol[] = [
  'openai',
  'elevenlabs',
  'minimax',
  'qwen-tts',
  'dashscope-tts',
];

export const VOICE_SPEED_PRESETS = [0.85, 1, 1.1, 1.25, 1.5] as const;

export function remoteVoiceModelKey(
  model: Pick<RemoteVoiceCallModelOption, 'providerId' | 'agent' | 'id'>,
): string {
  return JSON.stringify([model.providerId, model.agent ?? null, model.id]);
}

export function remoteVoiceSelectionKey(
  selection: Pick<RemoteVoiceCallSelection, 'providerId' | 'agent' | 'modelId'>,
): string {
  return JSON.stringify([selection.providerId, selection.agent ?? null, selection.modelId]);
}

export function visibleRemoteVoiceModels(
  models: readonly RemoteVoiceCallModelOption[],
  selection: RemoteVoiceCallSelection | null,
  previousSelection: RemoteVoiceCallSelection | null,
): RemoteVoiceCallModelOption[] {
  const selectedKey = selection ? remoteVoiceSelectionKey(selection) : null;
  const preferredKey = selectedKey ?? (previousSelection ? remoteVoiceSelectionKey(previousSelection) : null);
  const byOptionKey = new Map<string, RemoteVoiceCallModelOption>();
  for (const model of models) {
    const routeKey = remoteVoiceModelKey(model);
    if (model.pickerVisible === false && routeKey !== selectedKey) continue;
    const optionKey =
      model.protocol === 'glm-realtime' || model.protocol === 'gemini-live'
        ? JSON.stringify([model.providerId, null, model.id])
        : routeKey;
    if (!byOptionKey.has(optionKey) || (preferredKey && routeKey === preferredKey)) {
      byOptionKey.set(optionKey, model);
    }
  }
  return Array.from(byOptionKey.values());
}

export function findRemoteVoiceModel(
  models: readonly RemoteVoiceCallModelOption[],
  selection: RemoteVoiceCallSelection | null,
): RemoteVoiceCallModelOption | undefined {
  if (!selection) return undefined;
  const key = remoteVoiceSelectionKey(selection);
  return models.find((model) => remoteVoiceModelKey(model) === key);
}

export function isCindyGatewayAlias(
  providerId: string,
  modelId: string,
): 'standard' | 'pro' | null {
  if (providerId !== 'xd') return null;
  if (modelId === REMOTE_CINDY_REALTIME_MODEL_ID) return 'standard';
  if (modelId === REMOTE_CINDY_REALTIME_PRO_MODEL_ID) return 'pro';
  return null;
}

export function resolveRemoteVoiceOptions(
  model: RemoteVoiceCallModelOption | undefined,
  protocol: RemoteVoiceCallProtocol,
): RemoteVoiceCallVoiceOption[] {
  if (model?.realtimeVoice !== undefined) return model.systemVoices;
  if (model && model.systemVoices.length > 0 && (!model.protocol || model.protocol === protocol)) {
    return model.systemVoices;
  }
  if (protocol === 'openai-realtime') {
    return [
      'marin',
      'cedar',
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'sage',
      'shimmer',
      'verse',
    ].map((id) => ({ id, name: id }));
  }
  if (protocol === 'glm-realtime') {
    return [
      'tongtong',
      'female-tianmei',
      'male-qn-daxuesheng',
      'male-qn-jingying',
      'lovely_girl',
      'female-shaonv',
    ].map((id) => ({ id, name: id }));
  }
  if (protocol === 'gemini-live') {
    return [
      'Puck',
      'Aoede',
      'Kore',
      'Zephyr',
      'Charon',
      'Fenrir',
      'Leda',
      'Orus',
      'Sulafat',
      'Achernar',
    ].map((id) => ({ id, name: id }));
  }
  return [];
}

export function buildSelectionForModel(
  model: RemoteVoiceCallModelOption,
  previousSelection: RemoteVoiceCallSelection | null,
): RemoteVoiceCallSelection {
  const key = remoteVoiceModelKey(model);
  if (
    previousSelection &&
    remoteVoiceSelectionKey(previousSelection) === key &&
    (!model.protocolLocked || previousSelection.protocol === model.protocol)
  ) {
    return previousSelection;
  }
  const protocol = model.protocol ?? 'openai-realtime';
  const voices = resolveRemoteVoiceOptions(model, protocol);
  return {
    mode: 'realtime',
    providerId: model.providerId,
    ...(model.agent ? { agent: model.agent } : {}),
    modelId: model.id,
    protocol,
    voice: model.realtimeVoice !== undefined ? model.realtimeVoice?.defaultVoiceId ?? '' : voices[0]?.id ?? 'marin',
  };
}

export function classifyRemoteVoiceSettingsError(
  error: unknown,
): 'unsupported_host' | 'offline' | 'failed' {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    /CHANNEL_NOT_ALLOWED|invalid_request|settings_unavailable|UNSUPPORTED/i.test(message)
  ) {
    return 'unsupported_host';
  }
  if (
    code === 'DEVICE_OFFLINE' ||
    code === 'LINK_CLOSED' ||
    /offline|not connected|timeout|timed out/i.test(message)
  ) {
    return 'offline';
  }
  return 'failed';
}

export function remoteSpeechModelKey(
  model: Pick<RemoteVoiceCallSpeechModelOption, 'providerId' | 'agent' | 'id'>,
): string {
  return JSON.stringify([model.providerId, model.agent ?? null, model.id]);
}

export function remoteSpeechSelectionKey(
  selection: Pick<RemoteVoiceCallSpeechSelection, 'providerId' | 'agent' | 'modelId'>,
): string {
  return JSON.stringify([selection.providerId ?? '', selection.agent ?? null, selection.modelId]);
}

export function speechModelCompatibilityKey(
  selection: Pick<RemoteVoiceCallSpeechSelection, 'providerId' | 'agent' | 'modelId'> | null | undefined,
): string | undefined {
  return selection?.modelId ? voiceModelKey(selection) : undefined;
}

export function resolveCompanionOverrideVoice(input: {
  companionOverride: RemoteVoiceCallCompanionOverride | null | undefined;
  effectiveMode: RemoteVoiceCallMode;
  hostEffectiveMode?: RemoteVoiceCallMode;
  voiceOverrideFallback?: boolean;
  activeSpeechProtocol?: RemoteVoiceCallSpeechProtocol;
  activeSpeechCompatKey?: string;
  globalRealtimeProtocol?: RemoteVoiceCallProtocol;
  activeRealtimeCompatKey?: string;
  realtimeSystemVoices?: readonly RemoteVoiceCallVoiceOption[];
}): string | null {
  const {
    companionOverride,
    effectiveMode,
    hostEffectiveMode,
    voiceOverrideFallback,
    activeSpeechProtocol,
    activeSpeechCompatKey,
    globalRealtimeProtocol,
    activeRealtimeCompatKey,
    realtimeSystemVoices = [],
  } = input;
  if (!companionOverride) return null;
  const fallbackApplies =
    Boolean(voiceOverrideFallback) && (!hostEffectiveMode || hostEffectiveMode === effectiveMode);
  if (effectiveMode === 'speech') {
    if (!companionOverride.speechVoice || fallbackApplies) return null;
    if (companionOverride.speechProtocol && companionOverride.speechProtocol !== activeSpeechProtocol) {
      return null;
    }
    if (
      voiceOverrideFallback === undefined &&
      companionOverride.speechModelKey &&
      activeSpeechCompatKey &&
      companionOverride.speechModelKey !== activeSpeechCompatKey
    ) {
      return null;
    }
    return companionOverride.speechVoice;
  }
  if (!companionOverride.realtimeVoice || fallbackApplies) return null;
  if (
    companionOverride.realtimeProtocol &&
    globalRealtimeProtocol &&
    companionOverride.realtimeProtocol !== globalRealtimeProtocol
  ) {
    return null;
  }
  if (
    voiceOverrideFallback === undefined &&
    companionOverride.realtimeModelKey &&
    activeRealtimeCompatKey &&
    companionOverride.realtimeModelKey !== activeRealtimeCompatKey &&
    !realtimeSystemVoices.some((option) => option.id === companionOverride.realtimeVoice)
  ) {
    return null;
  }
  return companionOverride.realtimeVoice;
}

export function visibleRemoteSpeechModels(
  models: readonly RemoteVoiceCallSpeechModelOption[],
  selection: RemoteVoiceCallSpeechSelection | null,
): RemoteVoiceCallSpeechModelOption[] {
  const selectedKey = selection ? remoteSpeechSelectionKey(selection) : null;
  const seen = new Map<string, RemoteVoiceCallSpeechModelOption>();
  for (const model of models) {
    const key = remoteSpeechModelKey(model);
    if (model.pickerVisible === false && key !== selectedKey) continue;
    if (!seen.has(key)) seen.set(key, model);
  }
  return Array.from(seen.values());
}

export function findRemoteSpeechModel(
  models: readonly RemoteVoiceCallSpeechModelOption[],
  selection: RemoteVoiceCallSpeechSelection | null,
): RemoteVoiceCallSpeechModelOption | undefined {
  if (!selection) return undefined;
  const key = remoteSpeechSelectionKey(selection);
  const exact = models.find((model) => remoteSpeechModelKey(model) === key);
  if (exact) return exact;
  return models.find(
    (model) =>
      model.id === selection.modelId &&
      (!selection.providerId || model.providerId === selection.providerId),
  );
}

export function buildSpeechSelectionForModel(
  model: RemoteVoiceCallSpeechModelOption,
  previousSelection: RemoteVoiceCallSpeechSelection | null,
  protocolOverride?: RemoteVoiceCallSpeechProtocol,
): RemoteVoiceCallSpeechSelection {
  const key = remoteSpeechModelKey(model);
  const sameModel = previousSelection && remoteSpeechSelectionKey(previousSelection) === key;
  const detectedProtocol = model.protocol ?? (model.providerId === 'xd' ? 'openai' : undefined);
  const protocol = model.protocolLocked
    ? detectedProtocol
    : protocolOverride ?? (sameModel ? previousSelection.protocol : undefined) ?? detectedProtocol;
  const sameRoute = sameModel && (previousSelection.protocol ?? detectedProtocol) === protocol;
  const voice =
    (sameRoute && previousSelection.voice?.trim()) ||
    (protocol === detectedProtocol && (model.defaultVoice || model.voices?.[0]?.id)) ||
    '';
  const speed = sameRoute ? previousSelection.speed : undefined;
  return {
    mode: 'speech',
    providerId: model.providerId,
    ...(model.agent ? { agent: model.agent } : {}),
    modelId: model.id,
    ...(protocol ? { protocol } : {}),
    voice,
    ...(typeof speed === 'number' ? { speed } : {}),
  };
}

export function supportsRealtimeSpeed(
  selection: Pick<RemoteVoiceCallSelection, 'protocol'> | null | undefined,
): boolean {
  return selection?.protocol === 'openai-realtime';
}

export function isRemoteVoiceSettingsV2(result: RemoteVoiceCallSettingsResult): boolean {
  return result.globalMode !== undefined;
}

export function isRemoteVoiceSettingsV3(result: RemoteVoiceCallSettingsResult): boolean {
  return result.globalRealtimeTier !== undefined;
}

export function findRecommendedRemoteTierModel(
  models: readonly RemoteVoiceCallModelOption[],
  tier: RemoteVoiceCallRealtimeTier,
): RemoteVoiceCallModelOption | undefined {
  const tagged = models.find((m) => m.providerId === 'xd' && m.recommendedTier === tier);
  if (tagged) return tagged;
  const legacyId = tier === 'pro' ? REMOTE_CINDY_REALTIME_PRO_MODEL_ID : REMOTE_CINDY_REALTIME_MODEL_ID;
  return models.find((m) => m.providerId === 'xd' && m.id === legacyId);
}

function parseRemotePerMinuteEstimate(
  raw: unknown,
): RemoteVoiceCallPerMinuteEstimate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<RemoteVoiceCallPerMinuteEstimate>;
  if (candidate.currency !== 'CNY' && candidate.currency !== 'USD') return undefined;
  if (
    typeof candidate.min !== 'number' ||
    !Number.isFinite(candidate.min) ||
    candidate.min < 0 ||
    typeof candidate.max !== 'number' ||
    !Number.isFinite(candidate.max) ||
    candidate.max < candidate.min
  ) {
    return undefined;
  }
  if (
    typeof candidate.rangeLabel !== 'string' ||
    !candidate.rangeLabel.trim() ||
    candidate.rangeLabel.length > 64
  ) {
    return undefined;
  }
  const source =
    candidate.source === 'live' || candidate.source === 'fallback' ? candidate.source : undefined;
  return {
    currency: candidate.currency,
    min: candidate.min,
    max: candidate.max,
    rangeLabel: candidate.rangeLabel.trim(),
    ...(source ? { source } : {}),
  };
}

function sanitizeRemoteVoiceModelOption(
  model: RemoteVoiceCallModelOption,
): RemoteVoiceCallModelOption {
  if (!model || typeof model !== 'object') return model;
  let next: RemoteVoiceCallModelOption = model;
  if ('estimatedPerMinute' in next) {
    const estimatedPerMinute = parseRemotePerMinuteEstimate(next.estimatedPerMinute);
    if (estimatedPerMinute) {
      next = { ...next, estimatedPerMinute };
    } else {
      const { estimatedPerMinute: _dropped, ...rest } = next;
      next = rest;
    }
  }
  if ('recommendedTier' in next) {
    if (next.recommendedTier !== 'standard' && next.recommendedTier !== 'pro') {
      const { recommendedTier: _droppedTier, ...rest } = next;
      next = rest;
    }
  }
  return next;
}

function parseRemoteTierVoicePref(raw: unknown): RemoteVoiceCallTierVoicePreference | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Partial<RemoteVoiceCallTierVoicePreference>;
  const voice =
    typeof record.voice === 'string' && record.voice.trim() && record.voice.length <= 128
      ? record.voice.trim()
      : undefined;
  const speed =
    typeof record.speed === 'number' &&
    Number.isFinite(record.speed) &&
    record.speed >= 0.01 &&
    record.speed <= 10
      ? record.speed
      : undefined;
  if (voice === undefined && speed === undefined) return undefined;
  return {
    ...(voice !== undefined ? { voice } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

export function parseRemoteVoiceSettingsResult(
  raw: unknown,
): RemoteVoiceCallSettingsResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Partial<RemoteVoiceCallSettingsResult>;
  if (!Array.isArray(record.models)) return null;
  const parsed: RemoteVoiceCallSettingsResult = {
    models: record.models.map(sanitizeRemoteVoiceModelOption),
    selection: record.selection ?? null,
    previousSelection: record.previousSelection ?? null,
    resolvedDefault: record.resolvedDefault ?? null,
  };
  if (Array.isArray(record.speechModels)) parsed.speechModels = record.speechModels;
  if (record.globalMode === 'realtime' || record.globalMode === 'speech') {
    parsed.globalMode = record.globalMode;
  }
  if (typeof record.globalModeCustomized === 'boolean') {
    parsed.globalModeCustomized = record.globalModeCustomized;
  }
  if (record.globalRealtimeTier === 'standard' || record.globalRealtimeTier === 'pro') {
    parsed.globalRealtimeTier = record.globalRealtimeTier;
  }
  if (typeof record.globalRealtimeTierCustomized === 'boolean') {
    parsed.globalRealtimeTierCustomized = record.globalRealtimeTierCustomized;
  }
  if (
    record.globalRealtimeTierVoicePreferences &&
    typeof record.globalRealtimeTierVoicePreferences === 'object' &&
    !Array.isArray(record.globalRealtimeTierVoicePreferences)
  ) {
    const prefs: Partial<Record<RemoteVoiceCallRealtimeTier, RemoteVoiceCallTierVoicePreference>> = {};
    for (const tier of ['standard', 'pro'] as const) {
      const pref = parseRemoteTierVoicePref(
        (record.globalRealtimeTierVoicePreferences as Record<string, unknown>)[tier],
      );
      if (pref) prefs[tier] = pref;
    }
    if (Object.keys(prefs).length > 0) {
      parsed.globalRealtimeTierVoicePreferences = prefs;
    }
  }
  if (record.globalRealtimeSelection !== undefined) {
    parsed.globalRealtimeSelection = record.globalRealtimeSelection ?? null;
  }
  if (record.globalSpeechSelection !== undefined) {
    parsed.globalSpeechSelection = record.globalSpeechSelection ?? null;
  }
  if (record.resolvedSpeechDefault !== undefined) {
    parsed.resolvedSpeechDefault = record.resolvedSpeechDefault ?? null;
  }
  if (typeof record.sentencePlayback === 'boolean') {
    parsed.sentencePlayback = record.sentencePlayback;
  }
  if (typeof record.sentencePlaybackCustomized === 'boolean') {
    parsed.sentencePlaybackCustomized = record.sentencePlaybackCustomized;
  }
  if (typeof record.openingGreeting === 'boolean') {
    parsed.openingGreeting = record.openingGreeting;
  }
  if (typeof record.openingGreetingCustomized === 'boolean') {
    parsed.openingGreetingCustomized = record.openingGreetingCustomized;
  }
  if (typeof record.playInteractionSound === 'boolean') {
    parsed.playInteractionSound = record.playInteractionSound;
  }
  if (record.companionOverride !== undefined) {
    parsed.companionOverride = record.companionOverride ?? null;
  }
  if (record.effectiveMode === 'realtime' || record.effectiveMode === 'speech') {
    parsed.effectiveMode = record.effectiveMode;
  }
  if (typeof record.voiceOverrideFallback === 'boolean') {
    parsed.voiceOverrideFallback = record.voiceOverrideFallback;
  }
  if (record.voicePreview === true) parsed.voicePreview = true;
  return parsed;
}

export function parseRemoteVoiceVoicesResult(
  raw: unknown,
): RemoteVoiceCallVoicesResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Partial<RemoteVoiceCallVoicesResult>;
  if (!Array.isArray(record.voices)) return null;
  const source =
    record.source === 'provider' ||
    record.source === 'reference' ||
    record.source === 'mixed' ||
    record.source === 'manual'
      ? record.source
      : 'reference';
  return {
    voices: record.voices,
    source,
    ...(record.truncated ? { truncated: true } : {}),
    ...(record.customVoicesUnavailable ? { customVoicesUnavailable: true } : {}),
  };
}

export type VoicePreviewSelection = RemoteVoiceCallSelection | RemoteVoiceCallSpeechSelection;

type SetVoiceSettingsRequest = Extract<RemoteVoiceCallRequest, { op: 'set-settings' }>;
type WithoutOp<T> = T extends unknown ? Omit<T, 'op'> : never;

export type VoiceSettingsChange = WithoutOp<SetVoiceSettingsRequest>;
export type RemoteVoiceSettingsPatch = Omit<
  Extract<SetVoiceSettingsRequest, { scope: 'global' }>,
  'op' | 'scope'
>;
export type CompanionVoicePatch =
  | { override: RemoteVoiceCallCompanionOverride | null }
  | { selection: RemoteVoiceCallSelection | null };

function realtimeTierDefault(
  settings: RemoteVoiceCallSettingsResult,
  tier: RemoteVoiceCallRealtimeTier,
  preference: RemoteVoiceCallTierVoicePreference | undefined,
): RemoteVoiceCallSelection | null {
  const model = findRecommendedRemoteTierModel(settings.models, tier);
  if (!model) return settings.resolvedDefault;
  const base = buildSelectionForModel(model, null);
  const voiceSupported =
    model.realtimeVoice === undefined ||
    model.systemVoices.some((voice) => voice.id === preference?.voice);
  return {
    ...base,
    ...(preference?.voice && voiceSupported ? { voice: preference.voice } : {}),
    ...(preference?.speed !== undefined ? { speed: preference.speed } : {}),
  };
}

export function applyVoiceSettingsPatch(
  settings: RemoteVoiceCallSettingsResult,
  patch: RemoteVoiceSettingsPatch,
): RemoteVoiceCallSettingsResult {
  const next: RemoteVoiceCallSettingsResult = { ...settings };
  if (patch.mode !== undefined) {
    next.globalMode = patch.mode ?? (settings.models.length > 0 ? 'realtime' : 'speech');
    next.globalModeCustomized = patch.mode !== null;
  }
  const custom = settings.globalRealtimeSelection ?? null;
  if (patch.realtimeSelection) {
    next.globalRealtimeSelection = patch.realtimeSelection;
    next.previousSelection = null;
  } else if (
    patch.realtimeSelection === null ||
    patch.realtimeTier !== undefined ||
    patch.realtimeTierVoice !== undefined
  ) {
    const reset = patch.realtimeSelection === null || patch.realtimeTier === null;
    const tier = reset
      ? 'standard'
      : patch.realtimeTier ?? settings.globalRealtimeTier ?? 'standard';
    const preferences = reset ? {} : { ...settings.globalRealtimeTierVoicePreferences };
    if (!reset && patch.realtimeTierVoice === null) delete preferences[tier];
    else if (!reset && patch.realtimeTierVoice) {
      preferences[tier] = { ...preferences[tier], ...patch.realtimeTierVoice };
    }
    next.globalRealtimeSelection = null;
    if (custom) next.previousSelection = custom;
    if (settings.globalRealtimeTier !== undefined) {
      next.globalRealtimeTier = tier;
      next.globalRealtimeTierCustomized = tier !== 'standard';
      next.globalRealtimeTierVoicePreferences = preferences;
      next.resolvedDefault = realtimeTierDefault(settings, tier, preferences[tier]);
    }
  }
  if (patch.speechSelection !== undefined) next.globalSpeechSelection = patch.speechSelection;
  if (patch.sentencePlayback !== undefined) {
    next.sentencePlayback = patch.sentencePlayback ?? true;
    next.sentencePlaybackCustomized = patch.sentencePlayback !== null;
  }
  if (patch.openingGreeting !== undefined) {
    next.openingGreeting = patch.openingGreeting ?? true;
    next.openingGreetingCustomized = patch.openingGreeting !== null;
  }
  if (patch.playInteractionSound !== undefined) {
    next.playInteractionSound = patch.playInteractionSound;
  }
  return next;
}

export function applyVoiceSettingsChange(
  settings: RemoteVoiceCallSettingsResult,
  change: VoiceSettingsChange,
): RemoteVoiceCallSettingsResult {
  if ('scope' in change) return applyVoiceSettingsPatch(settings, change);
  if ('override' in change) {
    const { effectiveMode: _mode, voiceOverrideFallback: _fallback, ...rest } = settings;
    return { ...rest, companionOverride: change.override };
  }
  return {
    ...settings,
    selection: change.selection,
    previousSelection: change.selection ? null : settings.selection ?? settings.previousSelection,
  };
}

export function hasVoiceSettingsOverride(settings: RemoteVoiceCallSettingsResult): boolean {
  return Boolean(
    settings.globalModeCustomized ||
      settings.globalRealtimeTierCustomized ||
      Object.keys(settings.globalRealtimeTierVoicePreferences ?? {}).length > 0 ||
      settings.globalRealtimeSelection ||
      settings.globalSpeechSelection ||
      settings.sentencePlaybackCustomized ||
      settings.openingGreetingCustomized,
  );
}

export interface VoiceChoice {
  id: string;
  title: string;
  detail?: string;
}

function readableVoice(option: RemoteVoiceCallVoiceOption): VoiceChoice {
  const name = option.name.trim() || option.id;
  const split = name.indexOf(' - ');
  if (split > 0) {
    return { id: option.id, title: name.slice(0, split), detail: name.slice(split + 3) };
  }
  const plain = name.replace(/_v\d+(?:\.\d+)*$/i, '') || name;
  return {
    id: option.id,
    title: /^[a-z]+$/.test(plain) ? plain[0]!.toUpperCase() + plain.slice(1) : plain,
  };
}

export function readableVoiceChoices(
  options: readonly RemoteVoiceCallVoiceOption[],
): VoiceChoice[] {
  const choices = options.map(readableVoice);
  const counts = new Map<string, number>();
  for (const { title } of choices) counts.set(title, (counts.get(title) ?? 0) + 1);
  return choices.map((choice, index) =>
    (counts.get(choice.title) ?? 0) > 1
      ? { ...choice, title: options[index]!.name.trim() || choice.id }
      : choice,
  );
}
