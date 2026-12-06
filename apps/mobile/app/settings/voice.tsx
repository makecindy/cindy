import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Check, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallMode,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallProtocol,
  type RemoteVoiceCallRealtimeTier,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechModelOption,
  type RemoteVoiceCallSpeechProtocol,
  type RemoteVoiceCallSpeechSelection,
  type RemoteVoiceCallTierVoicePreference,
  type RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import {
  resolveCindyRealtimePerMinuteRange,
  type CindyRealtimeCurrency,
} from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import { getActiveMobileSessionRealm } from '@/config/env';
import { Text, TextInput } from '@/components/AppText';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useAppWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome';
import {
  getMobileSpeakerFilterSnapshot,
  hydrateMobileSpeakerFilter,
  subscribeMobileSpeakerFilter,
} from '@/session/mobileSpeakerFilter';
import {
  hydrateAllCachedMobileVoiceDictionaries,
  readCachedMobileVoiceDictionarySnapshot,
  subscribeMobileVoiceDictionaryCache,
} from '@/session/mobileVoiceDictionaryCache';
import { buildMobileVoiceDictionaryEntryViews } from '@/session/mobileVoiceDictionaryView';
import { useSettingsDeviceDirectory } from '@/session/settingsDeviceDirectory';
import {
  ActionInfoRow,
  SettingsCardFill,
  SettingsGroup,
  SettingsSwitchRow,
} from '@/session/SettingsGroupRows';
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
import { goBackGuarded } from '@/utils/backGuard';
import {
  buildSelectionForModel,
  buildSpeechSelectionForModel,
  classifyRemoteVoiceSettingsError,
  COMPATIBLE_REMOTE_REALTIME_PROTOCOLS,
  COMPATIBLE_REMOTE_SPEECH_PROTOCOLS,
  findRecommendedRemoteTierModel,
  findRemoteSpeechModel,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  isRemoteVoiceSettingsV2,
  isRemoteVoiceSettingsV3,
  parseRemoteVoiceSettingsResult,
  parseRemoteVoiceVoicesResult,
  remoteSpeechModelKey,
  remoteSpeechSelectionKey,
  remoteVoiceModelKey,
  remoteVoiceSelectionKey,
  resolveRemoteVoiceOptions,
  supportsRealtimeSpeed,
  visibleRemoteSpeechModels,
  visibleRemoteVoiceModels,
  VOICE_SPEED_PRESETS,
} from '@/voice-call/mobileVoiceSettingsModel';
import { useMobileVoiceFloatingTopInset } from '@/voice-call/mobileVoiceCallStore';

function readParamString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function formatSpeedChip(speed: number): string {
  return `${Number.isInteger(speed) ? speed.toFixed(0) : speed}x`;
}

function formatSpeechProtocolLabel(protocol: RemoteVoiceCallSpeechProtocol): string {
  switch (protocol) {
    case 'openai':
      return 'OpenAI TTS';
    case 'elevenlabs':
      return 'ElevenLabs';
    case 'minimax':
      return 'MiniMax';
    case 'qwen-tts':
      return 'Qwen3-TTS';
    case 'dashscope-tts':
      return 'DashScope TTS';
  }
}

export default function VoiceSettingsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ deviceId?: string | string[] }>();
  const requestedDeviceId = readParamString(params.deviceId);
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useAppWallpaper();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLink();
  const billingCurrency: CindyRealtimeCurrency =
    accountGeneration >= 0 && getActiveMobileSessionRealm() === 'cn' ? 'CNY' : 'USD';
  const { desktopDevices } = useSettingsDeviceDirectory();
  const floatingTopInset = useMobileVoiceFloatingTopInset();
  const speakerFilter = useSyncExternalStore(
    subscribeMobileSpeakerFilter,
    getMobileSpeakerFilterSnapshot,
  );

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(requestedDeviceId);
  const [loadedSettings, setLoadedSettings] = useState<{
    deviceId: string;
    data: RemoteVoiceCallSettingsResult;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorKind, setErrorKind] = useState<'unsupported_host' | 'offline' | 'failed' | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [secondaryExpanded, setSecondaryExpanded] = useState(false);
  const [customTierOpen, setCustomTierOpen] = useState(false);

  const [realtimeManualOpen, setRealtimeManualOpen] = useState(false);
  const [realtimeManualVoice, setRealtimeManualVoice] = useState('');
  const [speechManualOpen, setSpeechManualOpen] = useState(false);
  const [speechManualVoice, setSpeechManualVoice] = useState('');
  const [speechDraft, setSpeechDraft] = useState<{
    deviceId: string;
    selection: RemoteVoiceCallSpeechSelection;
  } | null>(null);
  const [speechCatalog, setSpeechCatalog] = useState<{
    key: string;
    voices: RemoteVoiceCallVoiceOption[];
  }>();

  const [dictionaryRevision, setDictionaryRevision] = useState(0);
  const [cachedHostIds, setCachedHostIds] = useState<string[]>([]);

  const epochRef = useRef(0);
  const savingRef = useRef(false);

  // Hydrate shared local voice capabilities (speaker filter + dictionary cache count).
  useEffect(() => {
    void hydrateMobileSpeakerFilter();
    let cancelled = false;
    void hydrateAllCachedMobileVoiceDictionaries()
      .then((hosts) => {
        if (cancelled) return;
        setCachedHostIds(hosts);
        setDictionaryRevision((value) => value + 1);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () =>
      subscribeMobileVoiceDictionaryCache(() => {
        setDictionaryRevision((value) => value + 1);
      }),
    [],
  );

  const allDictionaryHostIds = useMemo(() => {
    const ids = new Set<string>();
    for (const host of desktopDevices) ids.add(host.deviceId);
    for (const hostId of cachedHostIds) ids.add(hostId);
    return [...ids];
  }, [cachedHostIds, desktopDevices]);

  const dictionaryEntries = useMemo(
    () =>
      buildMobileVoiceDictionaryEntryViews(
        allDictionaryHostIds.map((hostId) => readCachedMobileVoiceDictionarySnapshot(hostId)),
      ),
    [allDictionaryHostIds, dictionaryRevision],
  );

  // Resolve target desktop host: explicit param → existing selection → first online → first known.
  const activeDevice = useMemo(() => {
    if (selectedDeviceId) {
      const matched = desktopDevices.find((d) => d.deviceId === selectedDeviceId);
      if (matched) return matched;
    }
    if (requestedDeviceId) {
      const requested = desktopDevices.find((d) => d.deviceId === requestedDeviceId);
      if (requested) return requested;
    }
    return desktopDevices.find((d) => d.online) ?? desktopDevices[0] ?? null;
  }, [desktopDevices, requestedDeviceId, selectedDeviceId]);

  useEffect(() => {
    if (activeDevice && activeDevice.deviceId !== selectedDeviceId) {
      setSelectedDeviceId(activeDevice.deviceId);
    }
  }, [activeDevice, selectedDeviceId]);

  const deviceId = activeDevice?.deviceId;
  const data = loadedSettings?.deviceId === deviceId ? loadedSettings?.data : undefined;
  const draftSpeechSelection = speechDraft?.deviceId === deviceId ? speechDraft?.selection : undefined;

  const loadSettings = useCallback(async () => {
    if (!activeDevice) {
      setLoadedSettings(null);
      setErrorKind('offline');
      return;
    }
    if (!activeDevice.online) {
      setErrorKind('offline');
      return;
    }
    const epoch = ++epochRef.current;
    setLoading(true);
    setErrorKind(null);
    setSaveError(false);
    try {
      await openLink(activeDevice.deviceId);
      const raw = await invoke(activeDevice.deviceId, DL_VOICE_CALL_CHANNEL, [
        { op: 'get-settings' },
      ]);
      if (epochRef.current !== epoch) return;
      const parsed = parseRemoteVoiceSettingsResult(raw);
      if (!parsed || !isRemoteVoiceSettingsV2(parsed)) {
        setLoadedSettings(null);
        setErrorKind('unsupported_host');
        return;
      }
      setLoadedSettings({ deviceId: activeDevice.deviceId, data: parsed });
    } catch (cause) {
      if (epochRef.current !== epoch) return;
      setErrorKind(classifyRemoteVoiceSettingsError(cause));
    } finally {
      if (epochRef.current === epoch) setLoading(false);
    }
  }, [activeDevice, invoke, openLink]);

  useEffect(() => {
    setLoadedSettings(null);
    setSpeechDraft(null);
    setCustomTierOpen(false);
    setRealtimeManualOpen(false);
    setSpeechManualOpen(false);
    if (activeDevice?.online) {
      void loadSettings();
    } else {
      setLoading(false);
      setErrorKind('offline');
    }
    return () => { ++epochRef.current; };
  }, [activeDevice?.deviceId, activeDevice?.online, loadSettings]);

  const persistGlobal = useCallback(
    async (patch: {
      mode?: RemoteVoiceCallMode | null;
      realtimeTier?: RemoteVoiceCallRealtimeTier | null;
      realtimeTierVoice?: RemoteVoiceCallTierVoicePreference | null;
      realtimeSelection?: RemoteVoiceCallSelection | null;
      speechSelection?: RemoteVoiceCallSpeechSelection | null;
      sentencePlayback?: boolean | null;
      openingGreeting?: boolean | null;
      playInteractionSound?: boolean;
    }) => {
      if (!activeDevice?.online || savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setSaveError(false);
      const epoch = epochRef.current;
      try {
        await openLink(activeDevice.deviceId);
        const raw = await invoke(activeDevice.deviceId, DL_VOICE_CALL_CHANNEL, [
          { op: 'set-settings', scope: 'global', ...patch },
        ]);
        if (epochRef.current !== epoch) return;
        const parsed = parseRemoteVoiceSettingsResult(raw);
        if (parsed && isRemoteVoiceSettingsV2(parsed)) {
          setLoadedSettings({ deviceId: activeDevice.deviceId, data: parsed });
          setCustomTierOpen(false);
          setRealtimeManualOpen(false);
          setRealtimeManualVoice('');
          if (patch.speechSelection !== undefined) {
            setSpeechDraft(null);
            setSpeechManualOpen(false);
            setSpeechManualVoice('');
          }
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
    [activeDevice, invoke, openLink],
  );

  const realtimeModels = data?.models ?? [];
  const hasRealtime = realtimeModels.length > 0;
  const globalMode: RemoteVoiceCallMode = hasRealtime ? data?.globalMode ?? 'realtime' : 'speech';
  const secondaryMode: RemoteVoiceCallMode = globalMode === 'realtime' ? 'speech' : 'realtime';
  const isV3Realtime = Boolean(data && isRemoteVoiceSettingsV3(data));
  const standardTierModel = useMemo(
    () => findRecommendedRemoteTierModel(realtimeModels, 'standard'),
    [realtimeModels],
  );
  const proTierModel = useMemo(
    () => findRecommendedRemoteTierModel(realtimeModels, 'pro'),
    [realtimeModels],
  );
  const hasRecommendedTiers = isV3Realtime && Boolean(standardTierModel || proTierModel);
  const activeRealtimeTier: RemoteVoiceCallRealtimeTier =
    (data?.globalRealtimeTier === 'pro' || !standardTierModel) && proTierModel ? 'pro' : 'standard';
  const globalRealtimeSelection = data?.globalRealtimeSelection ?? null;
  const hasCustomRealtime = globalRealtimeSelection !== null;
  const isCustomRealtime = hasCustomRealtime || customTierOpen;
  const resolvedRealtimeDefault = data?.resolvedDefault ?? null;
  const activeRealtimeSelection = globalRealtimeSelection ?? resolvedRealtimeDefault;
  const visibleRealtimeModels = useMemo(
    () =>
      visibleRemoteVoiceModels(
        realtimeModels,
        globalRealtimeSelection,
        data?.previousSelection ?? null,
      ),
    [data?.previousSelection, globalRealtimeSelection, realtimeModels],
  );
  const activeRealtimeModel = useMemo(
    () => findRemoteVoiceModel(realtimeModels, activeRealtimeSelection),
    [activeRealtimeSelection, realtimeModels],
  );
  const realtimeGuideManaged = activeRealtimeModel?.realtimeVoice !== undefined;
  const realtimeGuideSpeed = activeRealtimeModel?.realtimeVoice?.speed;
  const realtimeSpeedPresets = realtimeGuideSpeed
    ? [...new Set([realtimeGuideSpeed.min, realtimeGuideSpeed.default, realtimeGuideSpeed.max,
        ...VOICE_SPEED_PRESETS.filter(value => value >= realtimeGuideSpeed.min && value <= realtimeGuideSpeed.max)])]
      .sort((a, b) => a - b)
    : VOICE_SPEED_PRESETS;
  const realtimeVoiceOptions = useMemo(
    () =>
      activeRealtimeSelection
        ? resolveRemoteVoiceOptions(activeRealtimeModel, activeRealtimeSelection.protocol)
        : [],
    [activeRealtimeModel, activeRealtimeSelection],
  );

  const speechModels = data?.speechModels ?? [];
  const globalSpeechSelection = data?.globalSpeechSelection ?? null;
  const resolvedSpeechDefault = data?.resolvedSpeechDefault ?? null;
  const activeSpeechSelection = draftSpeechSelection ?? globalSpeechSelection ?? resolvedSpeechDefault;
  const visibleSpeechModels = useMemo(
    () => visibleRemoteSpeechModels(speechModels, draftSpeechSelection ?? globalSpeechSelection),
    [draftSpeechSelection, globalSpeechSelection, speechModels],
  );
  const activeSpeechModel = useMemo(
    () => findRemoteSpeechModel(speechModels, activeSpeechSelection),
    [activeSpeechSelection, speechModels],
  );
  const speechProviderId = activeSpeechSelection?.providerId;
  const speechAgent = activeSpeechSelection?.agent;
  const speechModelId = activeSpeechSelection?.modelId;
  const detectedSpeechProtocol = activeSpeechModel?.protocol ??
    (activeSpeechModel?.providerId === 'xd' ? 'openai' : undefined);
  const speechProtocol = activeSpeechModel?.protocolLocked
    ? detectedSpeechProtocol
    : activeSpeechSelection?.protocol ?? detectedSpeechProtocol;
  const speechDeviceId = activeDevice?.online ? activeDevice.deviceId : undefined;
  const speechCatalogKey = speechDeviceId && speechModelId && speechProtocol &&
    (globalMode === 'speech' || secondaryExpanded)
    ? JSON.stringify([speechDeviceId, speechProviderId, speechAgent, speechModelId, speechProtocol])
    : null;
  const listedSpeechVoices = speechCatalog?.key === speechCatalogKey ? speechCatalog.voices : undefined;
  const speechVoicesLoading = !!speechCatalogKey && listedSpeechVoices === undefined;

  useEffect(() => {
    if (!speechCatalogKey || !speechDeviceId || !speechModelId || !speechProtocol) return;
    let current = true;
    setSpeechCatalog(undefined);
    void openLink(speechDeviceId)
      .then(() => {
        if (!current) return;
        return invoke(speechDeviceId, DL_VOICE_CALL_CHANNEL, [
          {
            op: 'get-voices',
            ...(speechProviderId ? { providerId: speechProviderId } : {}),
            ...(speechAgent ? { agent: speechAgent } : {}),
            modelId: speechModelId,
            protocol: speechProtocol,
          },
        ]);
      })
      .then((raw) => {
        if (current) {
          setSpeechCatalog({ key: speechCatalogKey, voices: parseRemoteVoiceVoicesResult(raw)?.voices ?? [] });
        }
      })
      .catch(() => {
        if (current) setSpeechCatalog({ key: speechCatalogKey, voices: [] });
      });
    return () => { current = false; };
  }, [speechCatalogKey, speechDeviceId, speechProviderId, speechAgent, speechModelId, speechProtocol, invoke, openLink]);

  const formatRealtimeModelTitle = useCallback(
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

  const formatRealtimeModelSubtitle = useCallback(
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

  const formatRealtimeTierSubtitle = useCallback(
    (model: RemoteVoiceCallModelOption): string => {
      const price = model.estimatedPerMinute?.rangeLabel;
      if (price) {
        return t('settings.voice.realtimeTierOptionWithPrice', {
          model: model.name,
          price,
        });
      }
      return model.name;
    },
    [t],
  );

  const formatSpeechModelTitle = useCallback(
    (model: Pick<RemoteVoiceCallSpeechModelOption, 'providerId' | 'providerName' | 'name'>) => {
      const provider =
        model.providerId === 'xd'
          ? t('message.voiceCall.settings.cindyProvider')
          : model.providerName;
      return [model.name, provider].filter(Boolean).join(' · ');
    },
    [t],
  );

  const controlsDisabled = loading || saving || !activeDevice?.online;
  const hasAnyGlobalOverride = Boolean(
    data &&
      (data.globalModeCustomized ||
        data.globalRealtimeTierCustomized ||
        Boolean(
          data.globalRealtimeTierVoicePreferences &&
            Object.keys(data.globalRealtimeTierVoicePreferences).length > 0,
        ) ||
        data.globalRealtimeSelection !== null ||
        data.globalSpeechSelection !== null ||
        data.sentencePlaybackCustomized ||
        data.openingGreetingCustomized),
  );

  const selectRealtimeVoice = useCallback(
    (voice: string) => {
      const trimmed = voice.trim();
      if (!trimmed || !activeRealtimeSelection) return;
      if (hasRecommendedTiers && !hasCustomRealtime) {
        void persistGlobal({
          realtimeTier: activeRealtimeTier,
          realtimeTierVoice: { voice: trimmed },
        });
        return;
      }
      void persistGlobal({ realtimeSelection: { ...activeRealtimeSelection, voice: trimmed } });
    },
    [
      activeRealtimeSelection,
      activeRealtimeTier,
      hasCustomRealtime,
      hasRecommendedTiers,
      persistGlobal,
    ],
  );

  const selectRealtimeProtocol = useCallback(
    (protocol: RemoteVoiceCallProtocol) => {
      if (!activeRealtimeSelection) return;
      const voices = resolveRemoteVoiceOptions(activeRealtimeModel, protocol);
      const nextVoice = voices.some((v) => v.id === activeRealtimeSelection.voice)
        ? activeRealtimeSelection.voice
        : voices[0]?.id ?? activeRealtimeSelection.voice;
      void persistGlobal({
        realtimeSelection: { ...activeRealtimeSelection, protocol, voice: nextVoice },
      });
    },
    [activeRealtimeModel, activeRealtimeSelection, persistGlobal],
  );

  const selectRealtimeSpeed = useCallback(
    (speed: number) => {
      if (!activeRealtimeSelection) return;
      if (hasRecommendedTiers && !hasCustomRealtime) {
        void persistGlobal({
          realtimeTier: activeRealtimeTier,
          realtimeTierVoice: { speed },
        });
        return;
      }
      void persistGlobal({ realtimeSelection: { ...activeRealtimeSelection, speed } });
    },
    [
      activeRealtimeSelection,
      activeRealtimeTier,
      hasCustomRealtime,
      hasRecommendedTiers,
      persistGlobal,
    ],
  );

  const selectSpeechRoute = (model: RemoteVoiceCallSpeechModelOption, protocol?: RemoteVoiceCallSpeechProtocol) => {
    const draft = buildSpeechSelectionForModel(model, activeSpeechSelection, protocol);
    if (!deviceId) return;
    setSpeechDraft({ deviceId, selection: draft });
    setSpeechManualOpen(false);
    setSpeechManualVoice('');
    setSaveError(false);
    if (draft.voice && draft.protocol) void persistGlobal({ speechSelection: draft });
  };

  const selectSpeechVoice = (voice: string) => {
    const trimmed = voice.trim();
    if (!trimmed || !activeSpeechSelection || !speechProtocol) return;
    void persistGlobal({ speechSelection: { ...activeSpeechSelection, voice: trimmed } });
  };

  const selectSpeechSpeed = (speed: number) => {
    if (!activeSpeechSelection || !deviceId) return;
    const next = { ...activeSpeechSelection, speed };
    if (next.voice && speechProtocol) void persistGlobal({ speechSelection: next });
    else setSpeechDraft({ deviceId, selection: next });
  };

  const renderRealtimeConfig = () => {
    const selectedKey = globalRealtimeSelection
      ? remoteVoiceSelectionKey(globalRealtimeSelection)
      : null;
    const currentVoice = activeRealtimeSelection?.voice ?? '';
    const hasCustomVoice =
      Boolean(currentVoice) && !realtimeVoiceOptions.some((o) => o.id === currentVoice);
    const defaultLabel = resolvedRealtimeDefault
      ? (() => {
          const m = findRemoteVoiceModel(realtimeModels, resolvedRealtimeDefault);
          return m ? formatRealtimeModelTitle(m) : resolvedRealtimeDefault.modelId;
        })()
      : t('message.voiceCall.settings.defaultNone');

    return (
      <View style={styles.configStack} testID="settings.voice.realtimeSection">
        {hasRecommendedTiers ? (
          <>
            <SettingsGroup
              title={t('settings.voice.realtimeModelTitle')}
              footer={t('message.voiceCall.settings.byokDesktopHint', {
                device: activeDevice?.name ?? '',
              })}
            >
              {standardTierModel ? (
                <Pressable
                  key="rt-tier-standard"
                  accessibilityRole="radio"
                  accessibilityState={{
                    checked: !isCustomRealtime && activeRealtimeTier === 'standard',
                    disabled: controlsDisabled,
                  }}
                  disabled={controlsDisabled}
                  onPress={() => {
                    setCustomTierOpen(false);
                    void persistGlobal({ realtimeTier: 'standard' });
                  }}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID="settings.voice.realtime.tier.standard"
                >
                  <View style={styles.rowTextGroup}>
                    <Text style={styles.rowTitle}>
                      {t('settings.voice.realtimeTierStandard')}
                    </Text>
                    <Text style={styles.rowSubtitle} numberOfLines={2}>
                      {formatRealtimeTierSubtitle(standardTierModel)}
                    </Text>
                  </View>
                  {!isCustomRealtime && activeRealtimeTier === 'standard' ? (
                    <Check
                      size={iconSize.md}
                      strokeWidth={iconStroke.medium}
                      color={colors.textPrimary}
                    />
                  ) : null}
                </Pressable>
              ) : null}
              {proTierModel ? (
                <Pressable
                  key="rt-tier-pro"
                  accessibilityRole="radio"
                  accessibilityState={{
                    checked: !isCustomRealtime && activeRealtimeTier === 'pro',
                    disabled: controlsDisabled,
                  }}
                  disabled={controlsDisabled}
                  onPress={() => {
                    setCustomTierOpen(false);
                    void persistGlobal({ realtimeTier: 'pro' });
                  }}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID="settings.voice.realtime.tier.pro"
                >
                  <View style={styles.rowTextGroup}>
                    <Text style={styles.rowTitle}>{t('settings.voice.realtimeTierPro')}</Text>
                    <Text style={styles.rowSubtitle} numberOfLines={2}>
                      {formatRealtimeTierSubtitle(proTierModel)}
                    </Text>
                  </View>
                  {!isCustomRealtime && activeRealtimeTier === 'pro' ? (
                    <Check
                      size={iconSize.md}
                      strokeWidth={iconStroke.medium}
                      color={colors.textPrimary}
                    />
                  ) : null}
                </Pressable>
              ) : null}
              <Pressable
                key="rt-tier-custom"
                accessibilityRole="radio"
                accessibilityState={{
                  checked: isCustomRealtime,
                  disabled: controlsDisabled,
                }}
                disabled={controlsDisabled}
                onPress={() => {
                  const prev = data?.previousSelection;
                  const prevValid =
                    prev &&
                    !isCindyGatewayAlias(prev.providerId, prev.modelId) &&
                    findRemoteVoiceModel(realtimeModels, prev);
                  if (prev && prevValid) {
                    void persistGlobal({ realtimeSelection: prev });
                    return;
                  }
                  const isNonAlias = (model: RemoteVoiceCallModelOption) =>
                    !isCindyGatewayAlias(model.providerId, model.id);
                  const fallbackModel =
                    (activeRealtimeModel && isNonAlias(activeRealtimeModel)
                      ? activeRealtimeModel
                      : undefined) ?? visibleRealtimeModels.find(isNonAlias);
                  if (fallbackModel) {
                    void persistGlobal({
                      realtimeSelection: buildSelectionForModel(
                        fallbackModel,
                        data?.previousSelection ?? globalRealtimeSelection,
                      ),
                    });
                  } else {
                    setCustomTierOpen(true);
                  }
                }}
                style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                testID="settings.voice.realtime.tier.custom"
              >
                <View style={styles.rowTextGroup}>
                  <Text style={styles.rowTitle}>{t('settings.voice.realtimeTierCustom')}</Text>
                  <Text style={styles.rowSubtitle} numberOfLines={2}>
                    {t('settings.voice.realtimeTierCustomHint')}
                  </Text>
                </View>
                {isCustomRealtime ? (
                  <Check
                    size={iconSize.md}
                    strokeWidth={iconStroke.medium}
                    color={colors.textPrimary}
                  />
                ) : null}
              </Pressable>
            </SettingsGroup>

            {isCustomRealtime ? (
              <SettingsGroup
                title={t('settings.voice.realtimeCustomModelTitle')}
                testID="settings.voice.realtime.customModels"
              >
                {visibleRealtimeModels.map((model) => {
                  const key = remoteVoiceModelKey(model);
                  const selected = selectedKey === key;
                  const subtitle = formatRealtimeModelSubtitle(model);
                  return (
                    <Pressable
                      key={`rt-${key}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                      disabled={controlsDisabled}
                      onPress={() =>
                        void persistGlobal({
                          realtimeSelection: buildSelectionForModel(
                            model,
                            data?.previousSelection ?? globalRealtimeSelection,
                          ),
                        })
                      }
                      style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                      testID={`settings.voice.realtime.model.${model.id}`}
                    >
                      <View style={styles.rowTextGroup}>
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          {formatRealtimeModelTitle(model)}
                        </Text>
                        {subtitle ? (
                          <Text style={styles.rowSubtitle}>{subtitle}</Text>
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
              </SettingsGroup>
            ) : null}
          </>
        ) : (
          <SettingsGroup
            title={t('settings.voice.realtimeModelTitle')}
            footer={
              visibleRealtimeModels.length === 0
                ? t('message.voiceCall.settings.noModelsHint', {
                    device: activeDevice?.name ?? '',
                  })
                : t('message.voiceCall.settings.byokDesktopHint', {
                    device: activeDevice?.name ?? '',
                  })
            }
          >
            <Pressable
              key="rt-default"
              accessibilityRole="radio"
              accessibilityState={{
                checked: globalRealtimeSelection === null,
                disabled: controlsDisabled,
              }}
              disabled={controlsDisabled}
              onPress={() => void persistGlobal({ realtimeSelection: null })}
              style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
              testID="settings.voice.realtime.default"
            >
              <View style={styles.rowTextGroup}>
                <Text style={styles.rowTitle}>{t('message.voiceCall.settings.followDefault')}</Text>
                <Text style={styles.rowSubtitle} numberOfLines={2}>
                  {t('message.voiceCall.settings.followDefaultHint', { model: defaultLabel })}
                </Text>
              </View>
              {globalRealtimeSelection === null ? (
                <Check size={iconSize.md} strokeWidth={iconStroke.medium} color={colors.textPrimary} />
              ) : null}
            </Pressable>
            {visibleRealtimeModels.map((model) => {
              const key = remoteVoiceModelKey(model);
              const selected = selectedKey === key;
              const subtitle = formatRealtimeModelSubtitle(model);
              return (
                <Pressable
                  key={`rt-${key}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() =>
                    void persistGlobal({
                      realtimeSelection: buildSelectionForModel(
                        model,
                        data?.previousSelection ?? globalRealtimeSelection,
                      ),
                    })
                  }
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID={`settings.voice.realtime.model.${model.id}`}
                >
                  <View style={styles.rowTextGroup}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {formatRealtimeModelTitle(model)}
                    </Text>
                    {subtitle ? (
                      <Text style={styles.rowSubtitle}>{subtitle}</Text>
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
          </SettingsGroup>
        )}

        {activeRealtimeSelection && activeRealtimeModel && !activeRealtimeModel.protocolLocked ? (
          <SettingsGroup title={t('message.voiceCall.settings.protocolSection')}>
            {COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.map((protocol) => {
              const selected = activeRealtimeSelection.protocol === protocol;
              return (
                <Pressable
                  key={`rt-proto-${protocol}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => selectRealtimeProtocol(protocol)}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                >
                  <Text style={styles.rowTitle}>
                    {protocol === 'openai-realtime' ? 'OpenAI Realtime' : 'Qwen-Audio Realtime'}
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
          </SettingsGroup>
        ) : null}

        {activeRealtimeSelection && activeRealtimeModel?.realtimeVoice !== null ? (
          <SettingsGroup title={t('message.voiceCall.settings.voiceSection')}>
            {realtimeVoiceOptions.map((option) => {
              const selected = currentVoice === option.id;
              return (
                <Pressable
                  key={`rt-voice-${option.id}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => selectRealtimeVoice(option.id)}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID={`settings.voice.realtime.voice.${option.id}`}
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
            {!realtimeGuideManaged && hasCustomVoice ? (
              <View key="rt-voice-custom" style={styles.radioRow}>
                <View style={styles.rowTextGroup}>
                  <Text style={styles.rowTitle}>{currentVoice}</Text>
                  <Text style={styles.rowSubtitle}>
                    {t('message.voiceCall.settings.customVoiceActive')}
                  </Text>
                </View>
                <Check size={iconSize.md} strokeWidth={iconStroke.medium} color={colors.textPrimary} />
              </View>
            ) : null}
            {!realtimeGuideManaged ? <Pressable
              key="rt-voice-manual"
              accessibilityRole="button"
              disabled={controlsDisabled}
              onPress={() => {
                setRealtimeManualOpen((prev) => !prev);
                if (!realtimeManualOpen) setRealtimeManualVoice(hasCustomVoice ? currentVoice : '');
              }}
              style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryAction}>
                {t('message.voiceCall.settings.manualVoice')}
              </Text>
            </Pressable> : null}
          </SettingsGroup>
        ) : null}

        {!realtimeGuideManaged && realtimeManualOpen && activeRealtimeSelection ? (
          <View style={styles.manualRow}>
            <TextInput
              accessibilityLabel={t('message.voiceCall.settings.manualVoicePlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!controlsDisabled}
              onChangeText={setRealtimeManualVoice}
              onSubmitEditing={() => selectRealtimeVoice(realtimeManualVoice)}
              placeholder={t('message.voiceCall.settings.manualVoicePlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              returnKeyType="done"
              style={styles.manualInput}
              value={realtimeManualVoice}
            />
            <Pressable
              accessibilityRole="button"
              disabled={controlsDisabled || !realtimeManualVoice.trim()}
              onPress={() => selectRealtimeVoice(realtimeManualVoice)}
              style={({ pressed }) => [
                styles.manualSaveButton,
                (controlsDisabled || !realtimeManualVoice.trim()) && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.manualSaveLabel}>
                {t('message.voiceCall.settings.applyVoice')}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {(realtimeGuideManaged ? realtimeGuideSpeed : supportsRealtimeSpeed(activeRealtimeSelection)) ? (
          <SettingsGroup title={t('settings.voice.speedTitle')}>
            <View key="rt-speed" style={styles.chipRow}>
              {realtimeSpeedPresets.map((speed) => {
                const active = (activeRealtimeSelection?.speed ?? realtimeGuideSpeed?.default ?? 1) === speed;
                return (
                  <Pressable
                    key={`rt-speed-${speed}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: active, disabled: controlsDisabled }}
                    disabled={controlsDisabled}
                    onPress={() => selectRealtimeSpeed(speed)}
                    style={({ pressed }) => [
                      styles.speedChip,
                      active && styles.speedChipActive,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.speedChipText,
                        active && styles.speedChipTextActive,
                      ]}
                    >
                      {formatSpeedChip(speed)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsGroup>
        ) : null}
      </View>
    );
  };

  const renderSpeechConfig = () => {
    const explicitSelection = draftSpeechSelection ?? globalSpeechSelection;
    const selectedKey = explicitSelection ? remoteSpeechSelectionKey(explicitSelection) : null;
    const currentVoice = activeSpeechSelection?.voice ?? '';
    const referenceVoices = speechProtocol === detectedSpeechProtocol ? activeSpeechModel?.voices : undefined;
    const effectiveSpeechVoices = listedSpeechVoices?.length ? listedSpeechVoices : referenceVoices ?? [];
    const hasCustomVoice =
      Boolean(currentVoice) && !effectiveSpeechVoices.some((o) => o.id === currentVoice);
    const defaultLabel = resolvedSpeechDefault
      ? (() => {
          const m = findRemoteSpeechModel(speechModels, resolvedSpeechDefault);
          return m ? formatSpeechModelTitle(m) : resolvedSpeechDefault.modelId;
        })()
      : t('message.voiceCall.settings.defaultNone');

    const speedRange = activeSpeechModel?.speedRange;
    const allowedSpeeds = speedRange
      ? VOICE_SPEED_PRESETS.filter((s) => s >= speedRange.min && s <= speedRange.max)
      : [];

    return (
      <View style={styles.configStack} testID="settings.voice.speechSection">
        <SettingsGroup
          title={t('settings.voice.speechModelTitle')}
          footer={t('settings.voice.speechModelHint')}
        >
          <Pressable
            key="sp-default"
            accessibilityRole="radio"
            accessibilityState={{
              checked: explicitSelection === null,
              disabled: controlsDisabled,
            }}
            disabled={controlsDisabled}
            onPress={() => void persistGlobal({ speechSelection: null })}
            style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
            testID="settings.voice.speech.default"
          >
            <View style={styles.rowTextGroup}>
              <Text style={styles.rowTitle}>{t('message.voiceCall.settings.followDefault')}</Text>
              <Text style={styles.rowSubtitle} numberOfLines={2}>
                {t('message.voiceCall.settings.followDefaultHint', { model: defaultLabel })}
              </Text>
            </View>
            {explicitSelection === null ? (
              <Check size={iconSize.md} strokeWidth={iconStroke.medium} color={colors.textPrimary} />
            ) : null}
          </Pressable>
          {visibleSpeechModels.map((model) => {
            const key = remoteSpeechModelKey(model);
            const selected = selectedKey === key;
            return (
              <Pressable
                key={`sp-${key}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                disabled={controlsDisabled}
                onPress={() => selectSpeechRoute(model)}
                style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                testID={`settings.voice.speech.model.${model.id}`}
              >
                <View style={styles.rowTextGroup}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {formatSpeechModelTitle(model)}
                  </Text>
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
        </SettingsGroup>

        {activeSpeechSelection && activeSpeechModel && !activeSpeechModel.protocolLocked ? (
          <SettingsGroup title={t('message.voiceCall.settings.protocolSection')}>
            {COMPATIBLE_REMOTE_SPEECH_PROTOCOLS.map((protocol) => {
              const selected = speechProtocol === protocol;
              return (
                <Pressable
                  key={`sp-proto-${protocol}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => { if (!selected) selectSpeechRoute(activeSpeechModel, protocol); }}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                >
                  <Text style={styles.rowTitle}>{formatSpeechProtocolLabel(protocol)}</Text>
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
          </SettingsGroup>
        ) : null}

        {activeSpeechSelection && speechProtocol ? (
          <SettingsGroup
            title={t('message.voiceCall.settings.voiceSection')}
            titleAccessory={
              speechVoicesLoading ? (
                <ActivityIndicator size="small" color={colors.textSecondary} />
              ) : null
            }
          >
            {effectiveSpeechVoices.map((option) => {
              const selected = currentVoice === option.id;
              return (
                <Pressable
                  key={`sp-voice-${option.id}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => selectSpeechVoice(option.id)}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID={`settings.voice.speech.voice.${option.id}`}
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
            {hasCustomVoice ? (
              <View key="sp-voice-custom" style={styles.radioRow}>
                <View style={styles.rowTextGroup}>
                  <Text style={styles.rowTitle}>{currentVoice}</Text>
                  <Text style={styles.rowSubtitle}>
                    {t('message.voiceCall.settings.customVoiceActive')}
                  </Text>
                </View>
                <Check size={iconSize.md} strokeWidth={iconStroke.medium} color={colors.textPrimary} />
              </View>
            ) : null}
            <Pressable
              key="sp-voice-manual"
              accessibilityRole="button"
              disabled={controlsDisabled}
              onPress={() => {
                setSpeechManualOpen((prev) => !prev);
                if (!speechManualOpen) setSpeechManualVoice(hasCustomVoice ? currentVoice : '');
              }}
              style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryAction}>
                {t('message.voiceCall.settings.manualVoice')}
              </Text>
            </Pressable>
          </SettingsGroup>
        ) : null}

        {speechManualOpen && activeSpeechSelection && speechProtocol ? (
          <View style={styles.manualRow}>
            <TextInput
              accessibilityLabel={t('message.voiceCall.settings.manualVoicePlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!controlsDisabled}
              onChangeText={setSpeechManualVoice}
              onSubmitEditing={() => selectSpeechVoice(speechManualVoice)}
              placeholder={t('message.voiceCall.settings.manualVoicePlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              returnKeyType="done"
              style={styles.manualInput}
              value={speechManualVoice}
            />
            <Pressable
              accessibilityRole="button"
              disabled={controlsDisabled || !speechManualVoice.trim()}
              onPress={() => selectSpeechVoice(speechManualVoice)}
              style={({ pressed }) => [
                styles.manualSaveButton,
                (controlsDisabled || !speechManualVoice.trim()) && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.manualSaveLabel}>
                {t('message.voiceCall.settings.applyVoice')}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {allowedSpeeds.length > 0 ? (
          <SettingsGroup title={t('settings.voice.speedTitle')}>
            <View key="sp-speed" style={styles.chipRow}>
              {allowedSpeeds.map((speed) => {
                const active = (activeSpeechSelection?.speed ?? 1) === speed;
                return (
                  <Pressable
                    key={`sp-speed-${speed}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: active, disabled: controlsDisabled }}
                    disabled={controlsDisabled}
                    onPress={() => selectSpeechSpeed(speed)}
                    style={({ pressed }) => [
                      styles.speedChip,
                      active && styles.speedChipActive,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.speedChipText,
                        active && styles.speedChipTextActive,
                      ]}
                    >
                      {formatSpeedChip(speed)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsGroup>
        ) : null}

        <SettingsGroup footer={t('settings.voice.sentencePlaybackHint')}>
          <SettingsSwitchRow
            key="sp-sentence"
            accessibilityLabel={t('settings.voice.sentencePlayback')}
            disabled={controlsDisabled}
            label={t('settings.voice.sentencePlayback')}
            onValueChange={(next) => void persistGlobal({ sentencePlayback: next })}
            switchTestID="settings.voice.sentencePlaybackSwitch"
            testID="settings.voice.sentencePlaybackRow"
            value={data?.sentencePlayback !== false}
          />
        </SettingsGroup>
      </View>
    );
  };

  return (
    <SafeAreaView
      edges={simpleScrollScreenSafeAreaEdges()}
      style={styles.safeArea}
      testID="settings.voice.screen"
    >
      <WallpaperBackdrop scope="app" />
      <SimpleStackHeader
        scrollEdge
        backTestID="settings.voice.backButton"
        onBack={() => goBackGuarded(router)}
        right={
          activeDevice?.online ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('message.voiceCall.settings.refresh')}
              disabled={loading || saving}
              hitSlop={spacing.sm}
              onPress={() => void loadSettings()}
              style={({ pressed }) => [
                styles.headerAction,
                (loading || saving) && styles.disabled,
                pressed && styles.pressed,
              ]}
              testID="settings.voice.refreshButton"
            >
              <RefreshCw
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
                color={colors.textSecondary}
              />
            </Pressable>
          ) : undefined
        }
        title={t('settings.voice.screenTitle')}
        titleTestID="settings.voice.title"
      />

      <SettingsCardFill.Provider
        value={
          wallpaper === 'none' ? undefined : wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance)
        }
      >
        <ScrollView
          {...simpleScrollInsetProps}
          contentContainerStyle={[
            styles.content,
            floatingTopInset > 0 && { paddingTop: spacing.lg + floatingTopInset },
          ]}
          keyboardShouldPersistTaps="handled"
          testID="settings.voice.scroll"
        >
          {desktopDevices.length > 1 ? (
            <SettingsGroup
              title={t('settings.voice.hostSection')}
              footer={t('settings.voice.hostHint')}
            >
              {desktopDevices.map((host) => {
                const selected = activeDevice?.deviceId === host.deviceId;
                return (
                  <Pressable
                    key={`host-${host.deviceId}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => setSelectedDeviceId(host.deviceId)}
                    style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                    testID={`settings.voice.host.${host.deviceId}`}
                  >
                    <View style={styles.rowTextGroup}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {host.name}
                      </Text>
                      <Text style={styles.rowSubtitle}>
                        {host.online
                          ? t('settings.voice.hostOnline')
                          : t('settings.voice.hostOffline')}
                      </Text>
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
            </SettingsGroup>
          ) : null}

          {errorKind === 'offline' ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {activeDevice
                  ? t('message.voiceCall.settings.offline', { device: activeDevice.name })
                  : t('settings.voice.noOnlineHost')}
              </Text>
            </View>
          ) : errorKind === 'unsupported_host' ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.hostUpgrade', {
                  device: activeDevice?.name ?? '',
                })}
              </Text>
            </View>
          ) : errorKind === 'failed' ? (
            <View style={styles.banner} accessibilityRole="alert">
              <Text style={styles.errorText}>{t('message.voiceCall.settings.loadFailed')}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void loadSettings()}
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
          ) : data ? (
            <>
              <SettingsGroup
                title={t('settings.voice.conversationModeTitle')}
                footer={t('settings.voice.conversationModeHint')}
                titleAccessory={
                  saving ? <ActivityIndicator size="small" color={colors.textSecondary} /> : null
                }
              >
                {(
                  [
                    {
                      id: 'realtime' as const,
                      title: t('message.voiceCall.settings.modeRealtime'),
                      subtitle: t('message.voiceCall.settings.modeRealtimeShort'),
                    },
                    {
                      id: 'speech' as const,
                      title: t('message.voiceCall.settings.modeSpeech'),
                      subtitle: t('message.voiceCall.settings.modeSpeechShort'),
                    },
                  ] as const
                ).filter(option => hasRealtime || option.id === 'speech').map((option) => {
                  const selected = globalMode === option.id;
                  return (
                    <Pressable
                      key={`mode-${option.id}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                      disabled={controlsDisabled}
                      onPress={() => void persistGlobal({ mode: option.id })}
                      style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                      testID={`settings.voice.mode.${option.id}`}
                    >
                      <View style={styles.rowTextGroup}>
                        <Text style={styles.rowTitle}>{option.title}</Text>
                        <Text style={styles.rowSubtitle} numberOfLines={2}>
                          {option.subtitle}
                        </Text>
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
              </SettingsGroup>

              {globalMode === 'realtime' ? renderRealtimeConfig() : renderSpeechConfig()}

              {hasRealtime ? <SettingsGroup footer={t('settings.voice.secondaryModeHint')}>
                <Pressable
                  key="secondary-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: secondaryExpanded }}
                  onPress={() => setSecondaryExpanded((prev) => !prev)}
                  style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                  testID="settings.voice.secondaryToggle"
                >
                  <Text style={styles.rowTitle}>
                    {secondaryMode === 'speech'
                      ? t('settings.voice.configureSpeechFallback')
                      : t('settings.voice.configureRealtimeFallback')}
                  </Text>
                  {secondaryExpanded ? (
                    <ChevronUp
                      size={iconSize.sm}
                      strokeWidth={iconStroke.regular}
                      color={colors.textTertiary}
                    />
                  ) : (
                    <ChevronDown
                      size={iconSize.sm}
                      strokeWidth={iconStroke.regular}
                      color={colors.textTertiary}
                    />
                  )}
                </Pressable>
              </SettingsGroup> : null}

              {hasRealtime && secondaryExpanded
                ? secondaryMode === 'speech'
                  ? renderSpeechConfig()
                  : renderRealtimeConfig()
                : null}

              {typeof data.playInteractionSound === 'boolean' ||
              typeof data.openingGreeting === 'boolean' ? (
                <SettingsGroup
                  title={t('settings.voice.callPromptsTitle')}
                  footer={t('settings.voice.callPromptsHint')}
                  testID="settings.voice.callPromptsGroup"
                >
                  {typeof data.playInteractionSound === 'boolean' ? (
                    <SettingsSwitchRow
                      key="call-interaction-sound"
                      accessibilityLabel={t('settings.voice.interactionSound')}
                      disabled={controlsDisabled}
                      label={t('settings.voice.interactionSound')}
                      onValueChange={(next) => void persistGlobal({ playInteractionSound: next })}
                      switchTestID="settings.voice.interactionSoundSwitch"
                      testID="settings.voice.interactionSoundRow"
                      value={data.playInteractionSound}
                    />
                  ) : null}
                  {typeof data.openingGreeting === 'boolean' ? (
                    <SettingsSwitchRow
                      key="call-opening-greeting"
                      accessibilityLabel={t('settings.voice.openingGreeting')}
                      disabled={controlsDisabled}
                      label={t('settings.voice.openingGreeting')}
                      onValueChange={(next) => void persistGlobal({ openingGreeting: next })}
                      switchTestID="settings.voice.openingGreetingSwitch"
                      testID="settings.voice.openingGreetingRow"
                      value={data.openingGreeting}
                    />
                  ) : null}
                </SettingsGroup>
              ) : null}

              {hasAnyGlobalOverride ? (
                <SettingsGroup>
                  <Pressable
                    key="restore-defaults"
                    accessibilityRole="button"
                    disabled={controlsDisabled}
                    onPress={() =>
                      void persistGlobal({
                        mode: null,
                        realtimeSelection: null,
                        speechSelection: null,
                        sentencePlayback: null,
                        ...(typeof data.openingGreeting === 'boolean'
                          ? { openingGreeting: null }
                          : {}),
                      })
                    }
                    style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
                    testID="settings.voice.restoreDefaults"
                  >
                    <Text style={styles.secondaryAction}>
                      {t('settings.voice.restoreDefaults')}
                    </Text>
                  </Pressable>
                </SettingsGroup>
              ) : null}
            </>
          ) : null}

          <SettingsGroup
            title={t('settings.voice.sharedSectionTitle')}
            footer={t('settings.voice.sharedSectionHint')}
            testID="settings.voice.sharedGroup"
          >
            <ActionInfoRow
              key="voice-dictionary"
              accessibilityLabel={t('settings.voiceDictionary.openAccessibility')}
              label={t('settings.voiceDictionary.label')}
              onPress={() => router.push('/settings/voice-dictionary')}
              testID="settings.voice.dictionaryRow"
              value={t('settings.voiceDictionary.entryCount', {
                count: dictionaryEntries.length,
              })}
            />
            {speakerFilter.supported ? (
              <ActionInfoRow
                key="voice-speaker-filter"
                accessibilityLabel={t('settings.voiceSpeakerFilter.openAccessibility')}
                label={t('settings.voiceSpeakerFilter.label')}
                onPress={() => router.push('/settings/voice-speaker-filter')}
                testID="settings.voice.speakerFilterRow"
                value={t(
                  speakerFilter.enabled
                    ? 'settings.voiceSpeakerFilter.on'
                    : 'settings.voiceSpeakerFilter.off',
                )}
              />
            ) : null}
          </SettingsGroup>
        </ScrollView>
      </SettingsCardFill.Provider>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    safeArea: {
      backgroundColor: colors.surface,
      flex: 1,
    },
    headerAction: {
      alignItems: 'center',
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    content: {
      gap: spacing.xl,
      paddingBottom: spacing.xxl,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.lg,
    },
    configStack: {
      gap: spacing.xl,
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
    radioRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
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
      fontWeight: fontWeight.medium,
    },
    rowSubtitle: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    secondaryAction: {
      ...textStyles.body,
      color: colors.textSecondary,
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
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    speedChip: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      justifyContent: 'center',
      minHeight: 34,
      paddingHorizontal: spacing.md,
    },
    speedChipActive: {
      backgroundColor: colors.cta,
    },
    speedChipText: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    speedChipTextActive: {
      color: colors.ctaText,
    },
    pressed: {
      opacity: 0.72,
    },
    disabled: {
      opacity: 0.45,
    },
  });
