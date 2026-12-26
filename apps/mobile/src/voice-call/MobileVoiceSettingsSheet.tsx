import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronRight, RefreshCw, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  DL_VOICE_CALL_CHANNEL,
  voiceModelKey,
  type RemoteVoiceCallCompanionOverride,
  type RemoteVoiceCallMode,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallProtocol,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechModelOption,
  type RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import {
  getCindyRealtimeTier,
  resolveCindyRealtimePerMinuteRange,
  type CindyRealtimeCurrency,
} from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm } from '@/config/env';
import { Text, TextInput } from '@/components/AppText';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import {
  buildSelectionForModel,
  classifyRemoteVoiceSettingsError,
  COMPATIBLE_REMOTE_REALTIME_PROTOCOLS,
  findRemoteSpeechModel,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  isRemoteVoiceSettingsV2,
  parseRemoteVoiceSettingsResult,
  parseRemoteVoiceVoicesResult,
  remoteSpeechSelectionKey,
  remoteVoiceModelKey,
  remoteVoiceSelectionKey,
  resolveCompanionOverrideVoice,
  resolveRemoteVoiceOptions,
  speechModelCompatibilityKey,
  visibleRemoteVoiceModels,
} from './mobileVoiceSettingsModel';
import { useMobileVoiceCallState } from './mobileVoiceCallStore';

export interface MobileVoiceSettingsSheetProps {
  visible: boolean;
  deviceId: string;
  deviceName: string;
  botId: string;
  botName: string;
  online: boolean;
  onClose: () => void;
  onClosed?: () => void;
  onOpenGlobalVoiceSettings?: () => void;
}

const MAX_VOICE_SETTINGS_CACHE = 32;

interface VoiceSettingsCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

const voiceSettingsCache = new Map<string, RemoteVoiceCallSettingsResult>();
const speechVoicesCache = new Map<string, RemoteVoiceCallVoiceOption[]>();

export function clearMobileVoiceSettingsCache(): void {
  voiceSettingsCache.clear();
  speechVoicesCache.clear();
}

function captureVoiceCacheScope(): VoiceSettingsCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isVoiceCacheScopeCurrent(scope: VoiceSettingsCacheScope | null): scope is VoiceSettingsCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function voiceSettingsCacheKey(
  scope: VoiceSettingsCacheScope,
  accountGeneration: number,
  deviceId: string,
  botId: string,
): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    accountGeneration,
    deviceId,
    botId,
  ]);
}

function getCachedVoiceSettings(
  accountGeneration: number,
  deviceId: string,
  botId: string,
): RemoteVoiceCallSettingsResult | null {
  const scope = captureVoiceCacheScope();
  if (!scope || !deviceId || !botId) return null;
  const key = voiceSettingsCacheKey(scope, accountGeneration, deviceId, botId);
  const entry = voiceSettingsCache.get(key);
  if (!entry) return null;
  voiceSettingsCache.delete(key);
  voiceSettingsCache.set(key, entry);
  return entry;
}

function putCachedVoiceSettings(
  scope: VoiceSettingsCacheScope | null,
  accountGeneration: number,
  deviceId: string,
  botId: string,
  value: RemoteVoiceCallSettingsResult,
): void {
  if (!isVoiceCacheScopeCurrent(scope) || !deviceId || !botId) return;
  const key = voiceSettingsCacheKey(scope, accountGeneration, deviceId, botId);
  voiceSettingsCache.delete(key);
  voiceSettingsCache.set(key, value);
  while (voiceSettingsCache.size > MAX_VOICE_SETTINGS_CACHE) {
    const oldest = voiceSettingsCache.keys().next().value;
    if (oldest === undefined) return;
    voiceSettingsCache.delete(oldest);
  }
}

function getCachedSpeechVoices(
  accountGeneration: number,
  catalogKey: string | null,
): RemoteVoiceCallVoiceOption[] | null {
  const scope = captureVoiceCacheScope();
  if (!scope || !catalogKey) return null;
  const key = JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    accountGeneration,
    catalogKey,
  ]);
  const entry = speechVoicesCache.get(key);
  if (!entry) return null;
  speechVoicesCache.delete(key);
  speechVoicesCache.set(key, entry);
  return entry;
}

function putCachedSpeechVoices(
  scope: VoiceSettingsCacheScope | null,
  accountGeneration: number,
  catalogKey: string | null,
  voices: RemoteVoiceCallVoiceOption[],
): void {
  if (!isVoiceCacheScopeCurrent(scope) || !catalogKey) return;
  const key = JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    accountGeneration,
    catalogKey,
  ]);
  speechVoicesCache.delete(key);
  speechVoicesCache.set(key, [...voices]);
  while (speechVoicesCache.size > MAX_VOICE_SETTINGS_CACHE) {
    const oldest = speechVoicesCache.keys().next().value;
    if (oldest === undefined) return;
    speechVoicesCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearMobileVoiceSettingsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearMobileVoiceSettingsCache();
});

export function MobileVoiceSettingsSheet(props: MobileVoiceSettingsSheetProps) {
  const { accountGeneration } = useAuth();
  const key = JSON.stringify([accountGeneration, props.deviceId, props.botId]);
  return <MobileVoiceSettingsSheetContent key={key} {...props} />;
}

function MobileVoiceSettingsSheetContent({
  visible,
  deviceId,
  deviceName,
  botId,
  botName,
  online,
  onClose,
  onClosed,
  onOpenGlobalVoiceSettings,
}: MobileVoiceSettingsSheetProps) {
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { invoke, openLink } = useDeviceLinkActions();
  const callState = useMobileVoiceCallState();
  const billingCurrency: CindyRealtimeCurrency =
    accountGeneration >= 0 && getActiveMobileSessionRealm() === 'cn' ? 'CNY' : 'USD';

  const [data, setData] = useState<RemoteVoiceCallSettingsResult | null>(() =>
    getCachedVoiceSettings(accountGeneration, deviceId, botId),
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorKind, setErrorKind] = useState<'unsupported_host' | 'offline' | 'failed' | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualVoice, setManualVoice] = useState('');
  const [speechVoices, setSpeechVoices] = useState<{
    key: string;
    voices: RemoteVoiceCallVoiceOption[];
  }>();
  const [speechVoicesLoading, setSpeechVoicesLoading] = useState(false);

  const epochRef = useRef(0);
  const voicesEpochRef = useRef(0);
  const savingRef = useRef(false);
  const wasVisibleRef = useRef(visible);
  const notifyClosed = useEffectEvent(() => onClosed?.());

  const load = useCallback(async () => {
    if (!online) {
      setErrorKind('offline');
      return;
    }
    const epoch = ++epochRef.current;
    const cacheScope = captureVoiceCacheScope();
    const cached = getCachedVoiceSettings(accountGeneration, deviceId, botId);
    if (cached) {
      setData((prev) => prev ?? cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setErrorKind(null);
    setSaveError(false);
    try {
      await openLink(deviceId);
      const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings', botId }]);
      if (epochRef.current !== epoch) return;
      const parsed = parseRemoteVoiceSettingsResult(raw);
      if (!parsed) {
        setErrorKind('unsupported_host');
        return;
      }
      putCachedVoiceSettings(cacheScope, accountGeneration, deviceId, botId, parsed);
      setData(parsed);
    } catch (cause) {
      if (epochRef.current !== epoch) return;
      setErrorKind(classifyRemoteVoiceSettingsError(cause));
    } finally {
      if (epochRef.current === epoch) setLoading(false);
    }
  }, [accountGeneration, botId, deviceId, invoke, online, openLink]);

  useEffect(() => {
    if (visible) {
      setManualOpen(false);
      setManualVoice('');
      setSaving(savingRef.current);
      if (online) void load();
    } else if (wasVisibleRef.current) {
      epochRef.current += 1;
      if (Platform.OS !== 'ios') notifyClosed();
    }
    wasVisibleRef.current = visible;
  }, [visible, online, load]);

  const persist = useCallback(
    async (next: RemoteVoiceCallSelection | null) => {
      if (savingRef.current || !online) return;
      savingRef.current = true;
      setSaving(true);
      setSaveError(false);
      const epoch = epochRef.current;
      const cacheScope = captureVoiceCacheScope();
      try {
        await openLink(deviceId);
        const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
          { op: 'set-settings', botId, selection: next },
        ]);
        if (epochRef.current !== epoch) return;
        const parsed = parseRemoteVoiceSettingsResult(raw);
        if (parsed) {
          putCachedVoiceSettings(cacheScope, accountGeneration, deviceId, botId, parsed);
          setData(parsed);
          setManualOpen(false);
          setManualVoice('');
        } else {
          setSaveError(true);
        }
      } catch (cause) {
        if (epochRef.current !== epoch) return;
        const kind = classifyRemoteVoiceSettingsError(cause);
        if (kind === 'unsupported_host') setErrorKind('unsupported_host');
        else setSaveError(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [botId, deviceId, invoke, online, openLink],
  );

  const persistOverride = useCallback(
    async (next: RemoteVoiceCallCompanionOverride | null) => {
      if (savingRef.current || !online) return;
      savingRef.current = true;
      setSaving(true);
      setSaveError(false);
      const epoch = epochRef.current;
      const cacheScope = captureVoiceCacheScope();
      try {
        await openLink(deviceId);
        const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
          { op: 'set-settings', botId, override: next },
        ]);
        if (epochRef.current !== epoch) return;
        const parsed = parseRemoteVoiceSettingsResult(raw);
        if (parsed) {
          putCachedVoiceSettings(cacheScope, accountGeneration, deviceId, botId, parsed);
          setData(parsed);
          setManualOpen(false);
          setManualVoice('');
        } else {
          setSaveError(true);
        }
      } catch (cause) {
        if (epochRef.current !== epoch) return;
        const kind = classifyRemoteVoiceSettingsError(cause);
        if (kind === 'unsupported_host') setErrorKind('unsupported_host');
        else setSaveError(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [botId, deviceId, invoke, online, openLink],
  );

  const isV2 = Boolean(data && isRemoteVoiceSettingsV2(data));
  const models = data?.models ?? [];
  const speechModels = data?.speechModels ?? [];
  const selection = data?.selection ?? null;
  const previousSelection = data?.previousSelection ?? null;
  const resolvedDefault = data?.resolvedDefault ?? null;
  const globalRealtimeSelection = data?.globalRealtimeSelection ?? resolvedDefault;
  const globalSpeechSelection = data?.globalSpeechSelection ?? data?.resolvedSpeechDefault ?? null;
  const companionOverride = data?.companionOverride ?? null;

  const globalRealtimeModel = findRemoteVoiceModel(models, globalRealtimeSelection);
  const globalRealtimeProtocol = globalRealtimeModel?.protocolLocked
    ? globalRealtimeModel.protocol ?? globalRealtimeSelection?.protocol
    : globalRealtimeSelection?.protocol;
  const activeSpeechModel = useMemo<RemoteVoiceCallSpeechModelOption | undefined>(
    () => findRemoteSpeechModel(speechModels, globalSpeechSelection),
    [speechModels, globalSpeechSelection],
  );
  const detectedSpeechProtocol = activeSpeechModel?.protocol ??
    (activeSpeechModel?.providerId === 'xd' ? 'openai' : undefined);
  const activeSpeechProtocol = activeSpeechModel?.protocolLocked
    ? detectedSpeechProtocol
    : globalSpeechSelection?.protocol ?? detectedSpeechProtocol;
  const preferredGlobalMode = data?.globalMode ?? 'realtime';
  const globalMode: RemoteVoiceCallMode =
    preferredGlobalMode === 'realtime' && !data?.globalModeCustomized &&
      !globalRealtimeModel && activeSpeechModel && activeSpeechProtocol
      ? 'speech'
      : preferredGlobalMode;
  const effectiveV2Mode = models.length === 0 ? 'speech' : companionOverride?.mode ?? globalMode;
  const speechCatalogKey = globalSpeechSelection && activeSpeechProtocol
    ? JSON.stringify([deviceId, remoteSpeechSelectionKey(globalSpeechSelection), activeSpeechProtocol])
    : null;

  useEffect(() => {
    if (!visible || !online || effectiveV2Mode !== 'speech' || !globalSpeechSelection || !speechCatalogKey) {
      setSpeechVoices(undefined);
      setSpeechVoicesLoading(false);
      return;
    }
    const cacheScope = captureVoiceCacheScope();
    const cachedVoices = getCachedSpeechVoices(accountGeneration, speechCatalogKey);
    if (cachedVoices) {
      setSpeechVoices({ key: speechCatalogKey, voices: cachedVoices });
      setSpeechVoicesLoading(false);
    } else {
      setSpeechVoices(undefined);
      setSpeechVoicesLoading(true);
    }
    const epoch = ++voicesEpochRef.current;
    void openLink(deviceId)
      .then(() => {
        if (voicesEpochRef.current !== epoch) return;
        return invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
          {
            op: 'get-voices',
            ...(globalSpeechSelection.providerId ? { providerId: globalSpeechSelection.providerId } : {}),
            ...(globalSpeechSelection.agent ? { agent: globalSpeechSelection.agent } : {}),
            modelId: globalSpeechSelection.modelId,
            protocol: activeSpeechProtocol,
          },
        ]);
      })
      .then((raw) => {
        if (voicesEpochRef.current !== epoch) return;
        const parsed = parseRemoteVoiceVoicesResult(raw);
        if (parsed?.voices.length) {
          putCachedSpeechVoices(cacheScope, accountGeneration, speechCatalogKey, parsed.voices);
          setSpeechVoices({ key: speechCatalogKey, voices: parsed.voices });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (voicesEpochRef.current === epoch) setSpeechVoicesLoading(false);
      });
    return () => { ++voicesEpochRef.current; };
  }, [accountGeneration, activeSpeechProtocol, deviceId, effectiveV2Mode, globalSpeechSelection, invoke, online, openLink, speechCatalogKey, visible]);

  const visibleModels = useMemo(
    () => visibleRemoteVoiceModels(models, selection, previousSelection),
    [models, selection, previousSelection],
  );
  const selectedModel = useMemo(
    () => findRemoteVoiceModel(models, selection),
    [models, selection],
  );
  const activeSelection = selection ?? resolvedDefault;
  const activeModel = useMemo(
    () => findRemoteVoiceModel(models, activeSelection),
    [models, activeSelection],
  );

  const formatModelTitle = useCallback(
    (model: Pick<RemoteVoiceCallModelOption, 'providerId' | 'providerName' | 'id' | 'name'>) => {
      const provider =
        model.providerId === 'xd'
          ? t('message.voiceCall.settings.cindyProvider')
          : model.providerName;
      const trimmedName = model.name?.trim();
      const alias = isCindyGatewayAlias(model.providerId, model.id);
      const genericAliasName =
        !trimmedName ||
        /^(?:cindy(?:\/|\s+)realtime(?:-pro|\s+pro)?)$/i.test(trimmedName);
      if (alias && genericAliasName) {
        return alias === 'pro'
          ? t('message.voiceCall.settings.cindyPro')
          : t('message.voiceCall.settings.cindyStandard');
      }
      return [trimmedName || model.id, provider].filter(Boolean).join(' · ');
    },
    [t],
  );

  const formatModelSubtitle = useCallback(
    (model: RemoteVoiceCallModelOption): string | null => {
      if (model.estimatedPerMinute?.rangeLabel) {
        return t('message.voiceCall.settings.estimatedPerMinute', {
          price: model.estimatedPerMinute.rangeLabel,
        });
      }
      const alias = isCindyGatewayAlias(model.providerId, model.id);
      if (alias === 'standard') {
        return t('message.voiceCall.settings.cindyStandardHint', {
          price: resolveCindyRealtimePerMinuteRange(model, 'standard', billingCurrency),
        });
      }
      if (alias === 'pro') {
        return t('message.voiceCall.settings.cindyProHint', {
          price: resolveCindyRealtimePerMinuteRange(model, 'pro', billingCurrency),
        });
      }
      if (model.providerId !== 'xd') return t('message.voiceCall.settings.byokBadge');
      return null;
    },
    [billingCurrency, t],
  );

  const voiceOptions = useMemo(() => {
    if (!activeSelection) return [];
    return resolveRemoteVoiceOptions(activeModel, activeSelection.protocol);
  }, [activeModel, activeSelection]);

  const currentVoice = activeSelection?.voice ?? '';
  const hasCustomVoiceSelected =
    !!currentVoice && !voiceOptions.some((option) => option.id === currentVoice);

  const inCallForBot =
    callState.target?.botId === botId &&
    callState.target?.deviceId === deviceId &&
    callState.snapshot.phase !== 'idle';

  const selectVoice = useCallback(
    (voice: string) => {
      const trimmed = voice.trim();
      if (!trimmed || !activeSelection) return;
      void persist({ ...activeSelection, voice: trimmed });
    },
    [activeSelection, persist],
  );

  const selectProtocol = useCallback(
    (protocol: RemoteVoiceCallProtocol) => {
      if (!activeSelection) return;
      const voices = resolveRemoteVoiceOptions(activeModel, protocol);
      const nextVoice = voices.some((v) => v.id === activeSelection.voice)
        ? activeSelection.voice
        : voices[0]?.id ?? activeSelection.voice;
      void persist({ ...activeSelection, protocol, voice: nextVoice });
    },
    [activeModel, activeSelection, persist],
  );

  const defaultSummary = useMemo(() => {
    if (!resolvedDefault) return t('message.voiceCall.settings.defaultNone');
    const matched = findRemoteVoiceModel(models, resolvedDefault);
    if (matched) return formatModelTitle(matched);
    const alias = isCindyGatewayAlias(resolvedDefault.providerId, resolvedDefault.modelId);
    if (alias === 'standard') return t('message.voiceCall.settings.cindyStandard');
    if (alias === 'pro') return t('message.voiceCall.settings.cindyPro');
    return resolvedDefault.modelId;
  }, [formatModelTitle, models, resolvedDefault, t]);

  const selectedKey = selection ? remoteVoiceSelectionKey(selection) : null;
  const controlsDisabled = loading || saving || !online;

  const v2VoiceOptions = useMemo<RemoteVoiceCallVoiceOption[]>(() => {
    if (effectiveV2Mode === 'speech') {
      if (speechVoices?.key === speechCatalogKey) return speechVoices.voices;
      return activeSpeechProtocol === detectedSpeechProtocol ? activeSpeechModel?.voices ?? [] : [];
    }
    if (!globalRealtimeModel || !globalRealtimeProtocol) return [];
    return resolveRemoteVoiceOptions(globalRealtimeModel, globalRealtimeProtocol);
  }, [activeSpeechModel, activeSpeechProtocol, detectedSpeechProtocol, effectiveV2Mode, globalRealtimeModel, globalRealtimeProtocol, speechCatalogKey, speechVoices]);

  const activeSpeechCompatKey = speechModelCompatibilityKey(globalSpeechSelection);
  const activeRealtimeCompatKey = globalRealtimeSelection
    ? voiceModelKey(globalRealtimeSelection)
    : undefined;
  const v2OverrideVoice = useMemo(
    () =>
      resolveCompanionOverrideVoice({
        companionOverride,
        effectiveMode: effectiveV2Mode,
        hostEffectiveMode: data?.effectiveMode,
        voiceOverrideFallback: data?.voiceOverrideFallback,
        activeSpeechProtocol,
        activeSpeechCompatKey,
        globalRealtimeProtocol,
        activeRealtimeCompatKey,
        realtimeSystemVoices: effectiveV2Mode === 'realtime' ? v2VoiceOptions : undefined,
      }),
    [
      activeRealtimeCompatKey,
      activeSpeechCompatKey,
      activeSpeechProtocol,
      companionOverride,
      data?.effectiveMode,
      data?.voiceOverrideFallback,
      effectiveV2Mode,
      globalRealtimeProtocol,
      v2VoiceOptions,
    ],
  );

  const v2GlobalVoice =
    effectiveV2Mode === 'speech'
      ? globalSpeechSelection?.voice ?? activeSpeechModel?.defaultVoice ?? ''
      : globalRealtimeSelection?.voice ?? '';
  const v2HasCustomOverrideVoice =
    Boolean(v2OverrideVoice) && !v2VoiceOptions.some((option) => option.id === v2OverrideVoice);
  const v2HasAnyOverride = Boolean(
    companionOverride?.mode || companionOverride?.realtimeVoice || companionOverride?.speechVoice,
  );
  const guideManaged = effectiveV2Mode === 'realtime' && globalRealtimeModel?.realtimeVoice !== undefined;
  const hideV2Voice = effectiveV2Mode === 'realtime' && globalRealtimeModel?.realtimeVoice === null;
  const v2HasEffectiveModel =
    effectiveV2Mode === 'speech'
      ? Boolean(activeSpeechModel && activeSpeechProtocol)
      : Boolean(globalRealtimeModel && globalRealtimeProtocol);

  const globalModelSummary = useMemo(() => {
    if (globalMode === 'speech') {
      if (activeSpeechModel) {
        return [activeSpeechModel.name, activeSpeechModel.providerName].filter(Boolean).join(' · ');
      }
      return globalSpeechSelection?.modelId ?? t('message.voiceCall.settings.defaultNone');
    }
    if (globalRealtimeModel) return formatModelTitle(globalRealtimeModel);
    return globalRealtimeSelection?.modelId ?? t('message.voiceCall.settings.defaultNone');
  }, [
    activeSpeechModel,
    formatModelTitle,
    globalMode,
    globalRealtimeModel,
    globalRealtimeSelection,
    globalSpeechSelection,
    t,
  ]);

  const selectV2ModeOverride = useCallback(
    (modeOverride: RemoteVoiceCallMode | undefined) => {
      const next: RemoteVoiceCallCompanionOverride = {
        ...(companionOverride ?? {}),
      };
      if (modeOverride) next.mode = modeOverride;
      else delete next.mode;
      const isEmpty = !next.mode && !next.realtimeVoice && !next.speechVoice;
      void persistOverride(isEmpty ? null : next);
    },
    [companionOverride, persistOverride],
  );

  const selectV2VoiceOverride = useCallback(
    (voice: string | null) => {
      const next: RemoteVoiceCallCompanionOverride = {
        ...(companionOverride ?? {}),
      };
      const trimmed = voice?.trim() ?? '';
      if (effectiveV2Mode === 'speech') {
        if (trimmed) {
          if (!activeSpeechProtocol || !activeSpeechCompatKey) return;
          next.speechVoice = trimmed;
          next.speechProtocol = activeSpeechProtocol;
          next.speechModelKey = activeSpeechCompatKey;
        } else {
          delete next.speechVoice;
          delete next.speechModelKey;
          delete next.speechProtocol;
        }
      } else if (trimmed) {
        if (!globalRealtimeSelection || !globalRealtimeProtocol) return;
        next.realtimeVoice = trimmed;
        next.realtimeProtocol = globalRealtimeProtocol;
        next.realtimeModelKey = voiceModelKey(globalRealtimeSelection);
      } else {
        delete next.realtimeVoice;
        delete next.realtimeProtocol;
        delete next.realtimeModelKey;
      }
      const isEmpty = !next.mode && !next.realtimeVoice && !next.speechVoice;
      void persistOverride(isEmpty ? null : next);
    },
    [
      activeSpeechCompatKey,
      activeSpeechProtocol,
      companionOverride,
      effectiveV2Mode,
      globalRealtimeProtocol,
      globalRealtimeSelection,
      persistOverride,
    ],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onDismiss={Platform.OS === 'ios' ? () => onClosed?.() : undefined}
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          { paddingTop: spacing.md, paddingBottom: Math.max(insets.bottom, spacing.lg) },
        ]}
      >
        <View style={styles.grabber} />
        <View style={styles.header}>
          <View style={styles.headerTitleGroup}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {t('message.voiceCall.settings.title')}
            </Text>
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {[botName, deviceName].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.settings.refresh')}
            disabled={loading || saving || !online}
            hitSlop={spacing.sm}
            onPress={() => void load()}
            style={({ pressed }) => [
              styles.headerIconButton,
              (loading || saving || !online) && styles.disabled,
              pressed && styles.pressed,
            ]}
            testID="voiceSettings.refresh"
          >
            <RefreshCw
              size={iconSize.sm}
              strokeWidth={iconStroke.regular}
              color={colors.textSecondary}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.settings.close')}
            hitSlop={spacing.sm}
            onPress={onClose}
            style={({ pressed }) => [styles.headerIconButton, pressed && styles.pressed]}
            testID="voiceSettings.close"
          >
            <X size={iconSize.md} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {!online ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.offline', { device: deviceName })}
              </Text>
            </View>
          ) : null}

          {inCallForBot ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.nextCallHint')}
              </Text>
            </View>
          ) : null}

          {errorKind === 'unsupported_host' ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.hostUpgrade', { device: deviceName })}
              </Text>
            </View>
          ) : errorKind === 'failed' ? (
            <View style={styles.banner} accessibilityRole="alert">
              <Text style={styles.errorText}>{t('message.voiceCall.settings.loadFailed')}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void load()}
                style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              >
                <Text style={styles.retryButtonLabel}>
                  {t('message.voiceCall.settings.retry')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {saveError ? (
            <View style={styles.banner} accessibilityRole="alert">
              <Text style={styles.errorText}>{t('message.voiceCall.settings.saveFailed')}</Text>
            </View>
          ) : null}

          {loading && !data ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          ) : data && isV2 ? (
            <>
              <View style={styles.section} testID="voiceSettings.globalSummary">
                <View style={styles.sectionHeaderRow}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.globalCurrentSection')}
                  </Text>
                  {saving ? <ActivityIndicator size="small" color={colors.textSecondary} /> : null}
                </View>
                <View style={styles.card}>
                  <View style={styles.row}>
                    <View style={styles.rowTextGroup}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {globalMode === 'speech'
                          ? t('message.voiceCall.settings.modeSpeech')
                          : t('message.voiceCall.settings.modeRealtime')}
                      </Text>
                      <Text style={styles.rowSubtitle} numberOfLines={2}>
                        {[globalModelSummary, (globalMode === 'speech' ? globalSpeechSelection : globalRealtimeSelection)?.voice].filter(Boolean).join(' · ')}
                      </Text>
                      {effectiveV2Mode === 'realtime' &&
                      (() => {
                        if (globalRealtimeModel?.estimatedPerMinute?.rangeLabel) {
                          return (
                            <Text style={styles.rowSubtitle}>
                              {t('message.voiceCall.settings.estimatedPerMinute', {
                                price: globalRealtimeModel.estimatedPerMinute.rangeLabel,
                              })}
                            </Text>
                          );
                        }
                        const tier = getCindyRealtimeTier(
                          globalRealtimeSelection?.providerId,
                          globalRealtimeSelection?.modelId,
                        );
                        if (!tier) return null;
                        return (
                          <Text style={styles.rowSubtitle}>
                            {t(
                              tier === 'pro'
                                ? 'message.voiceCall.settings.cindyProHint'
                                : 'message.voiceCall.settings.cindyStandardHint',
                              {
                                price: resolveCindyRealtimePerMinuteRange(
                                  globalRealtimeModel,
                                  tier,
                                  billingCurrency,
                                ),
                              },
                            )}
                          </Text>
                        );
                      })()}
                    </View>
                  </View>
                  {onOpenGlobalVoiceSettings ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={onOpenGlobalVoiceSettings}
                      style={({ pressed }) => [
                        styles.row,
                        styles.rowDivider,
                        pressed && styles.pressed,
                      ]}
                      testID="voiceSettings.openGlobal"
                    >
                      <Text style={styles.rowTitle}>
                        {t('message.voiceCall.settings.editGlobalVoice')}
                      </Text>
                      <ChevronRight
                        size={iconSize.sm}
                        strokeWidth={iconStroke.regular}
                        color={colors.textTertiary}
                      />
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {data.voiceOverrideFallback ? (
                <View style={styles.banner}>
                  <Text style={styles.bannerText}>
                    {t('message.voiceCall.settings.voiceFallbackNotice')}
                  </Text>
                </View>
              ) : null}

              <View style={styles.section} testID="voiceSettings.override.modeSection">
                <Text accessibilityRole="header" style={styles.sectionLabel}>
                  {t('message.voiceCall.settings.companionModeSection')}
                </Text>
                <View style={styles.card}>
                  {(
                    [
                      {
                        key: 'follow',
                        value: undefined,
                        title: t('message.voiceCall.settings.followGlobal'),
                        subtitle:
                          globalMode === 'speech'
                            ? t('message.voiceCall.settings.modeSpeech')
                            : t('message.voiceCall.settings.modeRealtime'),
                      },
                      {
                        key: 'realtime',
                        value: 'realtime' as const,
                        title: t('message.voiceCall.settings.modeRealtime'),
                        subtitle: t('message.voiceCall.settings.modeRealtimeShort'),
                      },
                      {
                        key: 'speech',
                        value: 'speech' as const,
                        title: t('message.voiceCall.settings.modeSpeech'),
                        subtitle: t('message.voiceCall.settings.modeSpeechShort'),
                      },
                    ] as const
                  ).filter(option => models.length > 0 || option.value !== 'realtime').map((option, index) => {
                    const checked = (models.length === 0 && companionOverride?.mode === 'realtime'
                      ? undefined : companionOverride?.mode) === option.value;
                    return (
                      <Pressable
                        key={option.key}
                        accessibilityRole="radio"
                        accessibilityState={{ checked, disabled: controlsDisabled }}
                        disabled={controlsDisabled}
                        onPress={() => selectV2ModeOverride(option.value)}
                        style={({ pressed }) => [
                          styles.row,
                          index > 0 && styles.rowDivider,
                          pressed && styles.pressed,
                        ]}
                        testID={`voiceSettings.override.mode.${option.key}`}
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle}>{option.title}</Text>
                          <Text style={styles.rowSubtitle} numberOfLines={2}>
                            {option.subtitle}
                          </Text>
                        </View>
                        {checked ? (
                          <Check
                            size={iconSize.md}
                            strokeWidth={iconStroke.medium}
                            color={colors.textPrimary}
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.section} testID="voiceSettings.override.voiceSection">
                {!hideV2Voice ? <>
                <View style={styles.sectionHeaderRow}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.companionVoiceSection')}
                  </Text>
                  {speechVoicesLoading ? (
                    <ActivityIndicator size="small" color={colors.textSecondary} />
                  ) : null}
                </View>
                {v2HasEffectiveModel ? (
                  <>
                    <View style={styles.card}>
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{
                          checked: v2OverrideVoice === null,
                          disabled: controlsDisabled,
                        }}
                        disabled={controlsDisabled}
                        onPress={() => selectV2VoiceOverride(null)}
                        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                        testID="voiceSettings.voice.follow"
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle}>
                            {t('message.voiceCall.settings.followGlobal')}
                          </Text>
                          {v2GlobalVoice ? (
                            <Text style={styles.rowSubtitle} numberOfLines={1}>
                              {v2GlobalVoice}
                            </Text>
                          ) : null}
                        </View>
                        {v2OverrideVoice === null ? (
                          <Check
                            size={iconSize.md}
                            strokeWidth={iconStroke.medium}
                            color={colors.textPrimary}
                          />
                        ) : null}
                      </Pressable>

                      {v2VoiceOptions.map((option) => {
                        const selected = v2OverrideVoice === option.id;
                        return (
                          <Pressable
                            key={option.id}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                            disabled={controlsDisabled}
                            onPress={() => selectV2VoiceOverride(option.id)}
                            style={({ pressed }) => [
                              styles.row,
                              styles.rowDivider,
                              pressed && styles.pressed,
                            ]}
                            testID={`voiceSettings.voice.${option.id}`}
                          >
                            <Text style={styles.rowTitle}>{option.name}</Text>
                            {selected ? (
                              <Check
                                size={iconSize.md}
                                strokeWidth={iconStroke.medium}
                                color={colors.textPrimary}
                              />
                            ) : null}
                          </Pressable>
                        );
                      })}

                      {v2HasCustomOverrideVoice && v2OverrideVoice ? (
                        <View style={[styles.row, styles.rowDivider]}>
                          <View style={styles.rowTextGroup}>
                            <Text style={styles.rowTitle}>{v2OverrideVoice}</Text>
                            <Text style={styles.rowSubtitle}>
                              {t('message.voiceCall.settings.customVoiceActive')}
                            </Text>
                          </View>
                          <Check
                            size={iconSize.md}
                            strokeWidth={iconStroke.medium}
                            color={colors.textPrimary}
                          />
                        </View>
                      ) : null}

                      {!guideManaged ? <Pressable
                        accessibilityRole="button"
                        disabled={controlsDisabled}
                        onPress={() => {
                          setManualOpen((prev) => !prev);
                          if (!manualOpen) {
                            setManualVoice(v2HasCustomOverrideVoice ? v2OverrideVoice ?? '' : '');
                          }
                        }}
                        style={({ pressed }) => [
                          styles.row,
                          styles.rowDivider,
                          pressed && styles.pressed,
                        ]}
                        testID="voiceSettings.voice.manualToggle"
                      >
                        <Text style={styles.rowSecondaryAction}>
                          {t('message.voiceCall.settings.manualVoice')}
                        </Text>
                      </Pressable> : null}
                    </View>

                    {!guideManaged && manualOpen ? (
                      <View style={styles.manualRow}>
                        <TextInput
                          accessibilityLabel={t('message.voiceCall.settings.manualVoicePlaceholder')}
                          autoCapitalize="none"
                          autoCorrect={false}
                          editable={!controlsDisabled}
                          onChangeText={setManualVoice}
                          onSubmitEditing={() => selectV2VoiceOverride(manualVoice)}
                          placeholder={t('message.voiceCall.settings.manualVoicePlaceholder')}
                          placeholderTextColor={colors.textPlaceholder}
                          returnKeyType="done"
                          style={styles.manualInput}
                          value={manualVoice}
                        />
                        <Pressable
                          accessibilityRole="button"
                          disabled={controlsDisabled || !manualVoice.trim()}
                          onPress={() => selectV2VoiceOverride(manualVoice)}
                          style={({ pressed }) => [
                            styles.manualSaveButton,
                            (controlsDisabled || !manualVoice.trim()) && styles.disabled,
                            pressed && styles.pressed,
                          ]}
                        >
                          <Text style={styles.manualSaveLabel}>
                            {t('message.voiceCall.settings.applyVoice')}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </>
                ) : (
                  <View style={styles.banner}>
                    <Text style={styles.bannerText}>
                      {t('message.voiceCall.settings.noModelsHint', { device: deviceName })}
                    </Text>
                  </View>
                )}

                </> : null}
                {v2HasAnyOverride ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={controlsDisabled}
                    onPress={() => void persistOverride(null)}
                    style={({ pressed }) => [
                      styles.resetButton,
                      controlsDisabled && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="voiceSettings.override.reset"
                  >
                    <Text style={styles.resetButtonLabel}>
                      {t('message.voiceCall.settings.restoreFollowGlobal')}
                    </Text>
                  </Pressable>
                ) : null}

                <Text style={styles.footnote}>
                  {t('message.voiceCall.settings.companionOverrideFootnote')}
                </Text>
              </View>
            </>
          ) : data ? (
            <>
              <View style={styles.section}>
                <View style={styles.sectionHeaderRow}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.modelSection')}
                  </Text>
                  {saving ? <ActivityIndicator size="small" color={colors.textSecondary} /> : null}
                </View>

                <View style={styles.card}>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selection === null, disabled: controlsDisabled }}
                    disabled={controlsDisabled}
                    onPress={() => void persist(null)}
                    style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                    testID="voiceSettings.model.default"
                  >
                    <View style={styles.rowTextGroup}>
                      <Text style={styles.rowTitle}>
                        {t('message.voiceCall.settings.followDefault')}
                      </Text>
                      <Text style={styles.rowSubtitle} numberOfLines={2}>
                        {t('message.voiceCall.settings.followDefaultHint', {
                          model: defaultSummary,
                        })}
                      </Text>
                    </View>
                    {selection === null ? (
                      <Check
                        size={iconSize.md}
                        strokeWidth={iconStroke.medium}
                        color={colors.textPrimary}
                      />
                    ) : null}
                  </Pressable>

                  {visibleModels.map((model) => {
                    const key = remoteVoiceModelKey(model);
                    const selected = selectedKey === key;
                    const subtitle = formatModelSubtitle(model);
                    return (
                      <Pressable
                        key={key}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                        disabled={controlsDisabled}
                        onPress={() =>
                          void persist(buildSelectionForModel(model, previousSelection))
                        }
                        style={({ pressed }) => [
                          styles.row,
                          styles.rowDivider,
                          pressed && styles.pressed,
                        ]}
                        testID={`voiceSettings.model.${model.id}`}
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle} numberOfLines={1}>
                            {formatModelTitle(model)}
                          </Text>
                          {subtitle ? (
                            <Text style={styles.rowSubtitle} numberOfLines={2}>
                              {subtitle}
                            </Text>
                          ) : null}
                        </View>
                        {selected ? (
                          <Check
                            size={iconSize.md}
                            strokeWidth={iconStroke.medium}
                            color={colors.textPrimary}
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}

                  {selection && !selectedModel ? (
                    <View style={[styles.row, styles.rowDivider]}>
                      <View style={styles.rowTextGroup}>
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          {selection.modelId}
                        </Text>
                        <Text style={styles.errorText}>
                          {t('message.voiceCall.settings.modelUnavailable')}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>

                {visibleModels.length === 0 ? (
                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.noModelsHint', { device: deviceName })}
                  </Text>
                ) : (
                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.byokDesktopHint', { device: deviceName })}
                  </Text>
                )}
              </View>

              {activeSelection && activeModel && !activeModel.protocolLocked ? (
                <View style={styles.section}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.protocolSection')}
                  </Text>
                  <View style={styles.card}>
                    {COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.map((protocol, index) => {
                      const selected = activeSelection.protocol === protocol;
                      return (
                        <Pressable
                          key={protocol}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                          disabled={controlsDisabled}
                          onPress={() => selectProtocol(protocol)}
                          style={({ pressed }) => [
                            styles.row,
                            index > 0 && styles.rowDivider,
                            pressed && styles.pressed,
                          ]}
                        >
                          <Text style={styles.rowTitle}>
                            {protocol === 'openai-realtime'
                              ? 'OpenAI Realtime'
                              : 'Qwen-Audio Realtime'}
                          </Text>
                          {selected ? (
                            <Check
                              size={iconSize.md}
                              strokeWidth={iconStroke.medium}
                              color={colors.textPrimary}
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {activeSelection && activeModel?.realtimeVoice !== null ? (
                <View style={styles.section}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.voiceSection')}
                  </Text>
                  <View style={styles.card}>
                    {voiceOptions.map((option, index) => {
                      const selected = currentVoice === option.id;
                      return (
                        <Pressable
                          key={option.id}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                          disabled={controlsDisabled}
                          onPress={() => selectVoice(option.id)}
                          style={({ pressed }) => [
                            styles.row,
                            index > 0 && styles.rowDivider,
                            pressed && styles.pressed,
                          ]}
                          testID={`voiceSettings.voice.${option.id}`}
                        >
                          <Text style={styles.rowTitle}>{option.name}</Text>
                          {selected ? (
                            <Check
                              size={iconSize.md}
                              strokeWidth={iconStroke.medium}
                              color={colors.textPrimary}
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}

                    {hasCustomVoiceSelected ? (
                      <View
                        style={[
                          styles.row,
                          voiceOptions.length > 0 && styles.rowDivider,
                        ]}
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle}>{currentVoice}</Text>
                          <Text style={styles.rowSubtitle}>
                            {t('message.voiceCall.settings.customVoiceActive')}
                          </Text>
                        </View>
                        <Check
                          size={iconSize.md}
                          strokeWidth={iconStroke.medium}
                          color={colors.textPrimary}
                        />
                      </View>
                    ) : null}

                    <Pressable
                      accessibilityRole="button"
                      disabled={controlsDisabled}
                      onPress={() => {
                        setManualOpen((prev) => !prev);
                        if (!manualOpen) setManualVoice(hasCustomVoiceSelected ? currentVoice : '');
                      }}
                      style={({ pressed }) => [
                        styles.row,
                        (voiceOptions.length > 0 || hasCustomVoiceSelected) && styles.rowDivider,
                        pressed && styles.pressed,
                      ]}
                      testID="voiceSettings.voice.manualToggle"
                    >
                      <Text style={styles.rowSecondaryAction}>
                        {t('message.voiceCall.settings.manualVoice')}
                      </Text>
                    </Pressable>
                  </View>

                  {manualOpen ? (
                    <View style={styles.manualRow}>
                      <TextInput
                        accessibilityLabel={t('message.voiceCall.settings.manualVoicePlaceholder')}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!controlsDisabled}
                        onChangeText={setManualVoice}
                        onSubmitEditing={() => selectVoice(manualVoice)}
                        placeholder={t('message.voiceCall.settings.manualVoicePlaceholder')}
                        placeholderTextColor={colors.textPlaceholder}
                        returnKeyType="done"
                        style={styles.manualInput}
                        value={manualVoice}
                      />
                      <Pressable
                        accessibilityRole="button"
                        disabled={controlsDisabled || !manualVoice.trim()}
                        onPress={() => selectVoice(manualVoice)}
                        style={({ pressed }) => [
                          styles.manualSaveButton,
                          (controlsDisabled || !manualVoice.trim()) && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.manualSaveLabel}>
                          {t('message.voiceCall.settings.applyVoice')}
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}

                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.scopeFootnote')}
                  </Text>
                </View>
              ) : null}
            </>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      backgroundColor: colors.surface,
      flex: 1,
    },
    grabber: {
      alignSelf: 'center',
      backgroundColor: colors.sheetGrabber,
      borderRadius: radius.pill,
      height: 4,
      marginBottom: spacing.sm,
      width: 36,
    },
    header: {
      alignItems: 'center',
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    headerTitleGroup: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    headerTitle: {
      ...textStyles.subtitle,
      color: colors.textPrimary,
      fontWeight: fontWeight.semibold,
    },
    headerSubtitle: {
      ...textStyles.caption,
      color: colors.textTertiary,
    },
    headerIconButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      gap: spacing.xl,
      padding: spacing.lg,
    },
    loadingBox: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.xxl,
    },
    banner: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      padding: spacing.md,
    },
    bannerText: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    errorText: {
      ...textStyles.footnote,
      color: colors.errorText,
    },
    retryButton: {
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    retryButtonLabel: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    section: {
      gap: spacing.sm,
    },
    sectionHeaderRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.xs,
    },
    sectionLabel: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      fontWeight: fontWeight.semibold,
      paddingHorizontal: spacing.xs,
    },
    card: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    row: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    rowDivider: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    rowTextGroup: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    rowTitle: {
      ...textStyles.body,
      color: colors.textPrimary,
      flexShrink: 1,
    },
    rowSubtitle: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    rowSecondaryAction: {
      ...textStyles.body,
      color: colors.textSecondary,
    },
    footnote: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      paddingHorizontal: spacing.xs,
    },
    manualRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    manualInput: {
      ...textStyles.body,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      flex: 1,
      minHeight: 44,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    manualSaveButton: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
    },
    manualSaveLabel: {
      ...textStyles.bodySmall,
      color: colors.ctaText,
      fontWeight: fontWeight.medium,
    },
    resetButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
    },
    resetButtonLabel: {
      ...textStyles.bodySmall,
      color: colors.textSecondary,
      fontWeight: fontWeight.medium,
    },
    disabled: {
      opacity: 0.45,
    },
    pressed: {
      opacity: 0.72,
    },
  });
