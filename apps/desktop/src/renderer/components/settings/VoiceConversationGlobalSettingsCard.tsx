import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import {
  SETTINGS_HINT,
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { voiceInputSettings } from './VoiceInputSection.settings-search';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  COMPATIBLE_REALTIME_PROTOCOLS,
  DEFAULT_OPENAI_REALTIME_SPEED,
  DEFAULT_REALTIME_VOICE_TIER,
  findRecommendedRealtimeTierModel,
  guidedRealtimeOutput,
  legacyCindyRealtimeAliasTier,
  normalizeRealtimeVoiceSelection,
  realtimeSpeedRange,
  realtimeSystemVoices,
  resolveDefaultRealtimeModel,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
  type RealtimeVoiceTier,
  type RealtimeVoiceTierVoicePreference,
} from '../../../shared/realtimeVoice';
import {
  DEFAULT_VOICE_CALL_MODE,
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  normalizeVoiceConversationSelection,
  voiceModelKey,
  type GlobalVoiceConversationPreference,
  type SpeechProtocol,
  type VoiceCallMode,
  type VoiceConversationModel,
  type VoiceConversationSelection,
} from '../../../shared/voiceConversation';
import { referenceSpeechVoices } from '../../../shared/speechVoices';
import { PcmSpeechPlayer } from '@/features/bots/voice/PcmSpeechPlayer';
import { VoicePreviewController } from '@/features/bots/voice/VoicePreviewController';
import { RealtimeVoicePicker } from '@/features/bots/voice/RealtimeVoicePicker';
import { SpeechVoicePicker } from '@/features/bots/voice/SpeechVoicePicker';
import { resolveVoiceConfiguration } from '@/features/bots/voice/voiceConfiguration';
import { useVoiceCallSummary } from '@/features/bots/voice/voiceCallStore';

const PREVIEW_UNAVAILABLE = {
  preview: () => Promise.reject(new Error('preview_unavailable')),
  readPreview: () => Promise.reject(new Error('preview_unavailable')),
  stopPreview: () => Promise.resolve(),
};

const SPEECH_PROTOCOL_OPTIONS: ReadonlyArray<{ value: SpeechProtocol; labelKey: string }> = [
  { value: 'openai', labelKey: 'bots.voiceMode.protocols.openai' },
  { value: 'elevenlabs', labelKey: 'bots.voiceMode.protocols.elevenlabs' },
  { value: 'minimax', labelKey: 'bots.voiceMode.protocols.minimax' },
  { value: 'qwen-tts', labelKey: 'bots.voiceMode.protocols.qwen-tts' },
  { value: 'dashscope-tts', labelKey: 'bots.voiceMode.protocols.dashscope-tts' },
];

const TIER_STANDARD_VALUE = 'tier:standard';
const TIER_PRO_VALUE = 'tier:pro';
const TIER_CUSTOM_VALUE = 'custom';

function buildSelectionForRealtimeModel(model: RealtimeVoiceModel): RealtimeVoiceSelection {
  const protocol = model.protocol ?? 'openai-realtime';
  return {
    mode: 'realtime',
    providerId: model.providerId,
    ...(model.agent ? { agent: model.agent } : {}),
    modelId: model.id,
    protocol,
    voice:
      model.providerId === 'xd'
        ? (model.realtimeVoice?.defaultVoiceId ?? '')
        : ((model.systemVoices ?? realtimeSystemVoices(protocol, model.id))[0]?.id ?? ''),
  };
}

/**
 * App-wide Voice Conversation settings centerpiece:
 * Configures default voice mode (Realtime default vs Speech/TTS), model, protocol,
 * voice (with live audition), speaking speed, and sentence playback for all tasks
 * and companions (companions inherit these by default and may override mode/voice).
 */
export function VoiceConversationGlobalSettingsCard() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const secondaryPanelId = useId();
  const api = window.electronAPI.voiceConversation;
  const callOpen = useVoiceCallSummary().open;

  const [pref, setPref] = useState<GlobalVoiceConversationPreference>({
    mode: DEFAULT_VOICE_CALL_MODE,
    modeCustomized: false,
    realtimeTier: DEFAULT_REALTIME_VOICE_TIER,
    realtimeTierCustomized: false,
    realtimeSelection: null,
    speechSelection: null,
    sentencePlayback: true,
    sentencePlaybackCustomized: false,
    openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
    openingGreetingCustomized: false,
    customized: false,
  });
  const [realtimeModels, setRealtimeModels] = useState<RealtimeVoiceModel[]>([]);
  const [speechModels, setSpeechModels] = useState<VoiceConversationModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [secondaryOpen, setSecondaryOpen] = useState(false);

  // Realtime local drafts (speed slider & unconfirmed custom proxy protocol).
  const [rtDraft, setRtDraft] = useState<RealtimeVoiceSelection | null>(null);
  const [customTierOpen, setCustomTierOpen] = useState(false);
  const [rtSpeedDraft, setRtSpeedDraft] = useState<number>();
  const manualRealtimeInputRef = useRef<HTMLInputElement>(null);

  // Speech local drafts (voice/speed/autoSelect).
  const [speechModelDraft, setSpeechModelDraft] = useState<VoiceConversationSelection | null>(null);
  const [speechVoiceDraft, setSpeechVoiceDraft] = useState<string>();
  const [speechSpeedDraft, setSpeechSpeedDraft] = useState<number>();
  const [speechAutoSelectVoice, setSpeechAutoSelectVoice] = useState(false);

  const loadEpoch = useRef(0);
  const preview = useMemo(
    () =>
      new VoicePreviewController({
        api: api ?? PREVIEW_UNAVAILABLE,
        player: () => new PcmSpeechPlayer(() => undefined),
      }),
    [api],
  );

  const openProvidersTab = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'providers');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const loadAll = useCallback(
    async (refreshCatalog = false) => {
      if (!api) return;
      const epoch = ++loadEpoch.current;
      const owner = getDataOwnerGeneration();
      setLoading(true);
      setError(false);
      try {
        if (refreshCatalog) {
          await window.electronAPI.maker?.refreshBuiltinProviderModels?.('xd').catch(() => undefined);
        }
        const [rtList, spList, nextPref] = await Promise.all([
          api.realtimeModels?.() ?? Promise.resolve([]),
          api.models(),
          api.globalPreference?.() ??
            Promise.resolve<GlobalVoiceConversationPreference>({
              mode: DEFAULT_VOICE_CALL_MODE,
              modeCustomized: false,
              realtimeTier: DEFAULT_REALTIME_VOICE_TIER,
              realtimeTierCustomized: false,
              realtimeSelection: null,
              speechSelection: null,
              sentencePlayback: true,
              sentencePlaybackCustomized: false,
              openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
              openingGreetingCustomized: false,
              customized: false,
            }),
        ]);
        if (epoch !== loadEpoch.current || owner !== getDataOwnerGeneration()) return;
        setRealtimeModels(rtList);
        setSpeechModels(spList);
        setPref(nextPref);
        setRtDraft(null);
        setCustomTierOpen(false);
        setRtSpeedDraft(undefined);
        setSpeechModelDraft(null);
        setSpeechVoiceDraft(undefined);
        setSpeechSpeedDraft(undefined);
        setSpeechAutoSelectVoice(false);
      } catch {
        if (epoch === loadEpoch.current) setError(true);
      } finally {
        if (epoch === loadEpoch.current) setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void loadAll();
    const removeAuth = window.electronAPI?.onAuthStateChange?.(() => void loadAll());
    const removeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => void loadAll());
    const removeVoiceData = window.electronAPI?.voiceInput?.onDataChanged?.(() => void loadAll());
    const removePower = window.electronAPI?.voiceInput?.onPowerStateChange?.(() => {
      void preview.stop();
    });
    const onHidden = () => {
      if (document.hidden) void preview.stop();
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      ++loadEpoch.current;
      removeAuth?.();
      removeProviders?.();
      removeVoiceData?.();
      removePower?.();
      document.removeEventListener('visibilitychange', onHidden);
      void preview.stop();
    };
  }, [loadAll, preview]);

  useEffect(() => {
    if (callOpen) void preview.stop();
  }, [callOpen, preview]);

  // ── Effective Realtime state ──────────────────────────────────────────
  const standardTierModel = useMemo(
    () => findRecommendedRealtimeTierModel(realtimeModels, 'standard'),
    [realtimeModels],
  );
  const proTierModel = useMemo(
    () => findRecommendedRealtimeTierModel(realtimeModels, 'pro'),
    [realtimeModels],
  );
  const hasRecommendedTiers = Boolean(standardTierModel || proTierModel);
  const activeRealtimeTier: RealtimeVoiceTier =
    (pref.realtimeTier === 'pro' || !standardTierModel) && proTierModel ? 'pro' : 'standard';
  const hasCustomSelection = Boolean(rtDraft ?? pref.realtimeSelection);
  const isCustomRealtime = hasCustomSelection || customTierOpen;

  const defaultRealtimeModel = useMemo(
    () => resolveDefaultRealtimeModel(realtimeModels, activeRealtimeTier),
    [realtimeModels, activeRealtimeTier],
  );
  const activeRealtimeSelection = useMemo<RealtimeVoiceSelection | null>(() => {
    const saved = rtDraft ?? pref.realtimeSelection;
    if (saved) {
      if (saved.providerId !== 'xd') return saved;
      const model = realtimeModels.find(item => voiceModelKey(item) === voiceModelKey(saved));
      if (!model) return null;
      const { voice, speed } = guidedRealtimeOutput(model.realtimeVoice, saved.voice, saved.speed);
      return { ...saved, voice: voice ?? '', ...(speed !== undefined ? { speed } : {}) };
    }
    if (!defaultRealtimeModel) return null;
    const protocol = defaultRealtimeModel.protocol ?? 'openai-realtime';
    if (defaultRealtimeModel.providerId === 'xd') {
      const effectiveTier = defaultRealtimeModel.recommendedTier ?? activeRealtimeTier;
      const tierPref = pref.realtimeTierVoicePreferences?.[effectiveTier];
      const { voice, speed } = guidedRealtimeOutput(
        defaultRealtimeModel.realtimeVoice,
        tierPref?.voice ?? '',
        tierPref?.speed,
      );
      return {
        mode: 'realtime',
        providerId: 'xd',
        modelId: defaultRealtimeModel.id,
        protocol,
        voice: voice ?? '',
        ...(speed !== undefined ? { speed } : {}),
      };
    }
    const voice =
      defaultRealtimeModel.systemVoices?.[0]?.id ??
      realtimeSystemVoices(protocol, defaultRealtimeModel.id)[0]?.id ??
      '';
    return {
      mode: 'realtime',
      providerId: defaultRealtimeModel.providerId,
      ...(defaultRealtimeModel.agent ? { agent: defaultRealtimeModel.agent } : {}),
      modelId: defaultRealtimeModel.id,
      protocol,
      voice,
    };
  }, [
    rtDraft,
    pref.realtimeSelection,
    pref.realtimeTierVoicePreferences,
    defaultRealtimeModel,
    activeRealtimeTier,
    realtimeModels,
  ]);

  const hasRealtime = realtimeModels.length > 0;
  const mode = !hasRealtime || (pref.realtimeSelection?.providerId === 'xd' && !activeRealtimeSelection)
    ? 'speech' : pref.mode;

  const selectedRealtimeModel = useMemo(
    () =>
      activeRealtimeSelection
        ? realtimeModels.find((m) => voiceModelKey(m) === voiceModelKey(activeRealtimeSelection))
        : undefined,
    [realtimeModels, activeRealtimeSelection],
  );

  const visibleRealtimeModels = useMemo(() => {
    const map = new Map<string, RealtimeVoiceModel>();
    const preferred = activeRealtimeSelection ?? pref.previousRealtimeSelection ?? null;
    for (const model of realtimeModels) {
      if (model.pickerVisible === false && model !== selectedRealtimeModel) continue;
      const routeKey = voiceModelKey(model);
      const optionKey =
        model.protocol === 'glm-realtime' || model.protocol === 'gemini-live'
          ? voiceModelKey({ ...model, agent: undefined })
          : routeKey;
      if (!map.has(optionKey) || (preferred && routeKey === voiceModelKey(preferred))) {
        map.set(optionKey, model);
      }
    }
    return Array.from(map.values());
  }, [realtimeModels, selectedRealtimeModel, activeRealtimeSelection, pref.previousRealtimeSelection]);

  const cindyRealtimeModels = useMemo(
    () => visibleRealtimeModels.filter((m) => m.providerId === 'xd'),
    [visibleRealtimeModels],
  );
  const byokRealtimeModels = useMemo(
    () => visibleRealtimeModels.filter((m) => m.providerId !== 'xd'),
    [visibleRealtimeModels],
  );

  const gatewayRealtimeLabel = useCallback(
    (name: string, providerName: string) =>
      [name, providerDisplayName({ id: 'xd', name: providerName }, t)].filter(Boolean).join(' · '),
    [t],
  );

  const realtimeSpeedRangeValue = activeRealtimeSelection?.providerId === 'xd'
    ? selectedRealtimeModel?.realtimeVoice?.speed
    : activeRealtimeSelection ? realtimeSpeedRange(activeRealtimeSelection.protocol) : null;
  const effectiveRealtimeSpeed =
    rtSpeedDraft ?? activeRealtimeSelection?.speed ?? selectedRealtimeModel?.realtimeVoice?.speed?.default ?? DEFAULT_OPENAI_REALTIME_SPEED;
  const realtimeOptionDescription = (model?: RealtimeVoiceModel) => {
    const price = model?.estimatedPerMinute?.rangeLabel;
    return price ? t('bots.voiceMode.realtime.estimatedPerMinute', { price, defaultValue: 'About {{price}} / min' }) : undefined;
  };
  const realtimeTierDescription = (model?: RealtimeVoiceModel) => {
    if (!model) return undefined;
    const price = model.estimatedPerMinute?.rangeLabel;
    if (price) {
      return t('settings.voiceInput.conversation.realtimeModel.tierOptionWithPrice', {
        model: model.name,
        price,
        defaultValue: '{{model}} · About {{price}} / min',
      });
    }
    return model.name;
  };
  const realtimeModelHint = useMemo(() => {
    if (hasRecommendedTiers && !isCustomRealtime && selectedRealtimeModel) {
      const price = selectedRealtimeModel.estimatedPerMinute?.rangeLabel;
      if (price) {
        return t('settings.voiceInput.conversation.realtimeModel.tierActiveHintWithPrice', {
          model: selectedRealtimeModel.name,
          price,
          defaultValue: 'Currently using {{model}} · About {{price}} / min',
        });
      }
      return t('settings.voiceInput.conversation.realtimeModel.tierActiveHint', {
        model: selectedRealtimeModel.name,
        defaultValue: 'Currently using {{model}}',
      });
    }
    return (
      realtimeOptionDescription(selectedRealtimeModel) ??
      t(voiceInputSettings.conversationRealtimeModel.descriptionKey)
    );
  }, [hasRecommendedTiers, isCustomRealtime, selectedRealtimeModel, t]);

  // ── Effective Speech (TTS) state ──────────────────────────────────────
  const speechPreference = speechModelDraft ?? pref.speechSelection;
  const speechResolved = resolveVoiceConfiguration(
    speechModels,
    speechPreference,
    speechVoiceDraft,
    speechSpeedDraft ?? speechPreference?.speed,
  );
  const pickerSpeechModels = useMemo(
    () =>
      speechModels.filter(
        (model) => model.pickerVisible !== false || model === speechResolved.selectedModel,
      ),
    [speechModels, speechResolved.selectedModel],
  );

  const speedLabel = useCallback(
    (value: number) => t('bots.voiceMode.speedValue', { speed: value.toFixed(2).replace(/0$/, '') }),
    [t],
  );

  // ── Persistence helpers ───────────────────────────────────────────────
  const runWrite = useCallback(
    async (
      action: () => Promise<GlobalVoiceConversationPreference>,
      { clearSpeechDraft = false, showResetToast = false } = {},
    ) => {
      if (saving || !api) return;
      setSaving(true);
      setError(false);
      try {
        const updated = await action();
        setPref(updated);
        setRtDraft(null);
        setCustomTierOpen(false);
        setRtSpeedDraft(undefined);
        if (clearSpeechDraft) {
          setSpeechModelDraft(null);
          setSpeechVoiceDraft(undefined);
          setSpeechSpeedDraft(undefined);
          setSpeechAutoSelectVoice(false);
        }
        if (showResetToast) toast.success(t('settings.defaults.restored'));
      } catch {
        setError(true);
      } finally {
        setSaving(false);
      }
    },
    [api, saving, t],
  );

  const handleModeChange = useCallback(
    (nextMode: VoiceCallMode) => {
      void preview.stop();
      void runWrite(() => api.setGlobalMode!(nextMode));
    },
    [api, preview, runWrite],
  );

  const handleRealtimeSave = useCallback(
    (next: RealtimeVoiceSelection | null) => {
      if (next && !normalizeRealtimeVoiceSelection(next)) {
        setError(true);
        return;
      }
      void preview.stop();
      void runWrite(() => api.setGlobalRealtimePreference!(next));
    },
    [api, preview, runWrite],
  );

  const handleRealtimeTierSave = useCallback(
    (tier: RealtimeVoiceTier | null, voicePref?: RealtimeVoiceTierVoicePreference | null) => {
      void preview.stop();
      if (api?.setGlobalRealtimeTier) {
        void runWrite(() => api.setGlobalRealtimeTier!(tier, voicePref));
        return;
      }
      // Fallback for legacy hosts/mocks without tier-pointer IPC.
      if (tier === null) {
        void runWrite(() => api.setGlobalRealtimePreference!(null));
        return;
      }
      const targetModel = resolveDefaultRealtimeModel(realtimeModels, tier);
      if (!targetModel) return;
      const base = buildSelectionForRealtimeModel(targetModel);
      const next: RealtimeVoiceSelection = {
        ...base,
        ...(voicePref?.voice ? { voice: voicePref.voice } : {}),
        ...(voicePref?.speed !== undefined ? { speed: voicePref.speed } : {}),
      };
      handleRealtimeSave(next);
    },
    [api, handleRealtimeSave, preview, realtimeModels, runWrite],
  );

  const handleRealtimeVoiceChange = useCallback(
    (voice: string) => {
      if (!activeRealtimeSelection) return;
      if (hasRecommendedTiers && !hasCustomSelection) {
        handleRealtimeTierSave(activeRealtimeTier, { voice });
        return;
      }
      handleRealtimeSave({ ...activeRealtimeSelection, voice });
    },
    [
      activeRealtimeSelection,
      activeRealtimeTier,
      handleRealtimeSave,
      handleRealtimeTierSave,
      hasCustomSelection,
      hasRecommendedTiers,
    ],
  );

  const handleRealtimeSpeedCommit = useCallback(
    (speed: number) => {
      if (!activeRealtimeSelection) return;
      if (hasRecommendedTiers && !hasCustomSelection) {
        handleRealtimeTierSave(activeRealtimeTier, { speed });
        return;
      }
      handleRealtimeSave({ ...activeRealtimeSelection, speed });
    },
    [
      activeRealtimeSelection,
      activeRealtimeTier,
      handleRealtimeSave,
      handleRealtimeTierSave,
      hasCustomSelection,
      hasRecommendedTiers,
    ],
  );

  const handleSpeechSave = useCallback(
    (next: VoiceConversationSelection | null | undefined, sentencePlayback?: boolean | null) => {
      void preview.stop();
      void runWrite(() => api.setGlobalSpeechPreference!(next, sentencePlayback), {
        clearSpeechDraft: next !== undefined,
      });
    },
    [api, preview, runWrite],
  );

  const handleOpeningGreetingSave = useCallback(
    (enabled: boolean | null) => {
      if (!api?.setGlobalOpeningGreeting) return;
      void runWrite(() => api.setGlobalOpeningGreeting!(enabled));
    },
    [api, runWrite],
  );

  const selectSpeechRoute = (model: VoiceConversationModel, protocol: SpeechProtocol | undefined) => {
    const detectedProtocol = model.protocol ?? ((model.providerId ?? 'xd') === 'xd' ? 'openai' : undefined);
    const effectiveProtocol = protocol ?? detectedProtocol;
    const voice =
      (effectiveProtocol && effectiveProtocol === detectedProtocol ? model.defaultVoice : undefined) ||
      referenceSpeechVoices(model.id, effectiveProtocol)[0] || '';
    const draft = {
      providerId: model.providerId,
      agent: model.agent,
      modelId: model.id,
      protocol: model.protocolLocked ? undefined : protocol,
      voice,
    };
    void preview.stop();
    setSpeechModelDraft(draft);
    setSpeechVoiceDraft(undefined);
    setSpeechSpeedDraft(undefined);
    const candidate = normalizeVoiceConversationSelection(draft);
    setSpeechAutoSelectVoice(!candidate);
    if (candidate) handleSpeechSave(candidate);
  };

  const handleResetAll = useCallback(() => {
    void preview.stop();
    void runWrite(async () => {
      await api.setGlobalMode!(null);
      if (api.setGlobalRealtimeTier) {
        await api.setGlobalRealtimeTier(null);
      } else {
        await api.setGlobalRealtimePreference!(null);
      }
      const updated = await api.setGlobalSpeechPreference!(null, null);
      if (api.setGlobalOpeningGreeting) {
        return api.setGlobalOpeningGreeting(null);
      }
      return updated;
    }, { clearSpeechDraft: true, showResetToast: true });
  }, [api, preview, runWrite]);

  if (!api?.globalPreference || !api?.setGlobalMode) return null;

  const previewDisabled = callOpen || loading || saving;

  const realtimeTopValue = isCustomRealtime
    ? TIER_CUSTOM_VALUE
    : activeRealtimeTier === 'pro'
      ? TIER_PRO_VALUE
      : TIER_STANDARD_VALUE;

  const customModelGroups = useMemo(() => {
    const groups: Array<{
      label?: string;
      options: Array<{ value: string; label: string; description?: string; disabled?: boolean }>;
    }> = [];
    if (cindyRealtimeModels.length > 0) {
      groups.push({
        label: providerDisplayName({ id: 'xd', name: 'Cindy AI' }, t),
        options: cindyRealtimeModels.map((m) => ({
          value: voiceModelKey(m),
          label: gatewayRealtimeLabel(m.name, m.providerName),
          description: realtimeOptionDescription(m),
        })),
      });
    }
    if (byokRealtimeModels.length > 0) {
      groups.push({
        label: t('settings.voiceInput.conversation.realtimeModel.byokGroup'),
        options: byokRealtimeModels.map((m) => ({
          value: voiceModelKey(m),
          label: [m.name, providerDisplayName({ id: m.providerId, name: m.providerName }, t)]
            .filter(Boolean)
            .join(' · '),
          description: realtimeOptionDescription(m),
        })),
      });
    }
    if (activeRealtimeSelection && !selectedRealtimeModel) {
      groups.push({
        options: [
          {
            value: voiceModelKey(activeRealtimeSelection),
            label:
              activeRealtimeSelection.providerId === 'xd'
                ? gatewayRealtimeLabel(activeRealtimeSelection.modelId, '')
                : activeRealtimeSelection.modelId,
            disabled: true,
          },
        ],
      });
    }
    return groups;
  }, [
    activeRealtimeSelection,
    byokRealtimeModels,
    cindyRealtimeModels,
    gatewayRealtimeLabel,
    selectedRealtimeModel,
    t,
  ]);

  const selectCustomRealtimeModel = useCallback(
    (model: RealtimeVoiceModel) => {
      const next = buildSelectionForRealtimeModel(model);
      // A Gateway model without a guide uses the server's default voice.
      if (model.protocol && (model.providerId === 'xd' || next.voice)) handleRealtimeSave(next);
      else setRtDraft(next);
    },
    [handleRealtimeSave],
  );

  const renderRealtimeConfig = () => (
    <>
      <SettingsRow
        id={voiceInputSettings.conversationRealtimeModel.targetId}
        wrap
        title={t(voiceInputSettings.conversationRealtimeModel.titleKey)}
        hint={realtimeModelHint}
        trailing={
          <div className="flex w-[320px] max-w-full items-center gap-2">
            {hasRecommendedTiers ? (
              <Select
                data-setting-id={voiceInputSettings.conversationRealtimeModel.id}
                label={t(voiceInputSettings.conversationRealtimeModel.titleKey)}
                value={realtimeTopValue}
                options={[
                  ...(standardTierModel
                    ? [
                        {
                          value: TIER_STANDARD_VALUE,
                          label: t('settings.voiceInput.conversation.realtimeModel.tiers.standard'),
                          description: realtimeTierDescription(standardTierModel),
                        },
                      ]
                    : []),
                  ...(proTierModel
                    ? [
                        {
                          value: TIER_PRO_VALUE,
                          label: t('settings.voiceInput.conversation.realtimeModel.tiers.pro'),
                          description: realtimeTierDescription(proTierModel),
                        },
                      ]
                    : []),
                  {
                    value: TIER_CUSTOM_VALUE,
                    label: t('settings.voiceInput.conversation.realtimeModel.tiers.custom'),
                    description: t('settings.voiceInput.conversation.realtimeModel.tiers.customHint'),
                  },
                ]}
                placeholder={t('bots.voiceMode.noModels')}
                disabled={loading || saving || visibleRealtimeModels.length === 0}
                width="full"
                className="shrink"
                truncateOptions
                onValueChange={(value) => {
                  if (value === TIER_STANDARD_VALUE) {
                    setCustomTierOpen(false);
                    handleRealtimeTierSave('standard');
                    return;
                  }
                  if (value === TIER_PRO_VALUE) {
                    setCustomTierOpen(false);
                    handleRealtimeTierSave('pro');
                    return;
                  }
                  if (value === TIER_CUSTOM_VALUE) {
                    const prev = pref.previousRealtimeSelection;
                    const prevValid =
                      prev &&
                      !legacyCindyRealtimeAliasTier(prev) &&
                      realtimeModels.find((m) => voiceModelKey(m) === voiceModelKey(prev));
                    if (prev && prevValid) {
                      handleRealtimeSave(prev);
                      return;
                    }
                    const isNonAlias = (model: RealtimeVoiceModel) =>
                      !legacyCindyRealtimeAliasTier({
                        providerId: model.providerId,
                        modelId: model.id,
                      });
                    const fallback =
                      (selectedRealtimeModel && isNonAlias(selectedRealtimeModel)
                        ? selectedRealtimeModel
                        : undefined) ?? visibleRealtimeModels.find(isNonAlias);
                    if (fallback) {
                      selectCustomRealtimeModel(fallback);
                    } else {
                      // Transition catalog with only virtual Cindy aliases: open the
                      // custom picker locally without bouncing back to tier mode.
                      setCustomTierOpen(true);
                    }
                  }
                }}
              />
            ) : (
              <Select
                data-setting-id={voiceInputSettings.conversationRealtimeModel.id}
                label={t(voiceInputSettings.conversationRealtimeModel.titleKey)}
                value={activeRealtimeSelection ? voiceModelKey(activeRealtimeSelection) : ''}
                groups={customModelGroups}
                placeholder={t('bots.voiceMode.noModels')}
                disabled={loading || saving || visibleRealtimeModels.length === 0}
                width="full"
                className="shrink"
                truncateOptions
                onValueChange={(key) => {
                  const model = realtimeModels.find((m) => voiceModelKey(m) === key);
                  if (model) selectCustomRealtimeModel(model);
                }}
              />
            )}
            <Button
              data-settings-search-action="Refresh available voice models"
              variant="secondary"
              size="lg"
              className="w-9 shrink-0 px-0"
              aria-label={t('bots.voiceMode.refreshModels')}
              title={t('bots.voiceMode.refreshModels')}
              disabled={loading || saving}
              loading={loading}
              onClick={() => void loadAll(true)}
            >
              <RefreshCw size={15} aria-hidden="true" />
            </Button>
          </div>
        }
      />

      {hasRecommendedTiers && isCustomRealtime ? (
        <SettingsRow
          id={voiceInputSettings.conversationRealtimeCustomModel.targetId}
          wrap
          title={t(voiceInputSettings.conversationRealtimeCustomModel.titleKey)}
          hint={t(voiceInputSettings.conversationRealtimeCustomModel.descriptionKey)}
          trailing={
            <div className="w-[320px] max-w-full">
              <Select
                data-setting-id={voiceInputSettings.conversationRealtimeCustomModel.id}
                label={t(voiceInputSettings.conversationRealtimeCustomModel.titleKey)}
                value={activeRealtimeSelection ? voiceModelKey(activeRealtimeSelection) : ''}
                groups={customModelGroups}
                placeholder={t('bots.voiceMode.noModels')}
                disabled={loading || saving || visibleRealtimeModels.length === 0}
                width="full"
                truncateOptions
                onValueChange={(key) => {
                  const model = realtimeModels.find((m) => voiceModelKey(m) === key);
                  if (model) selectCustomRealtimeModel(model);
                }}
              />
            </div>
          }
        />
      ) : null}

      {activeRealtimeSelection && selectedRealtimeModel && !selectedRealtimeModel.protocolLocked ? (
        <SettingsRow
          wrap
          title={t('bots.voiceMode.protocol')}
          trailing={
            <div className="w-[320px] max-w-full">
              <Select
                data-setting-id={voiceInputSettings.conversationRealtimeModel.id}
                label={t('bots.voiceMode.protocol')}
                value={activeRealtimeSelection.protocol}
                options={COMPATIBLE_REALTIME_PROTOCOLS.map((p) => ({
                  value: p,
                  label: p === 'openai-realtime' ? 'OpenAI Realtime' : 'Qwen-Audio Realtime',
                }))}
                disabled={saving}
                width="full"
                onValueChange={(protocol) => {
                  const nextProtocol = protocol as RealtimeVoiceSelection['protocol'];
                  const { speed: _dropped, ...rest } = activeRealtimeSelection;
                  handleRealtimeSave({
                    ...rest,
                    protocol: nextProtocol,
                    ...(realtimeSpeedRange(nextProtocol) && activeRealtimeSelection.speed !== undefined
                      ? { speed: activeRealtimeSelection.speed }
                      : {}),
                    voice:
                      realtimeSystemVoices(nextProtocol, activeRealtimeSelection.modelId)[0]?.id ?? '',
                  });
                }}
              />
            </div>
          }
        />
      ) : null}

      {activeRealtimeSelection ? (
        mode === 'realtime' ? (
          <SettingsBlock id={voiceInputSettings.conversationVoice.targetId}>
            <RealtimeVoicePicker
              key={JSON.stringify([voiceModelKey(activeRealtimeSelection), activeRealtimeSelection.protocol])}
              label={t(voiceInputSettings.conversationVoice.titleKey)}
              model={selectedRealtimeModel}
              selection={
                realtimeSpeedRangeValue && rtSpeedDraft !== undefined
                  ? { ...activeRealtimeSelection, speed: rtSpeedDraft }
                  : activeRealtimeSelection
              }
              disabled={loading || saving || !selectedRealtimeModel}
              preview={preview}
              previewDisabled={previewDisabled || !selectedRealtimeModel}
              manualInput={manualRealtimeInputRef}
              onSelect={handleRealtimeVoiceChange}
            />
          </SettingsBlock>
        ) : (
          <SettingsBlock>
            <RealtimeVoicePicker
              key={JSON.stringify([voiceModelKey(activeRealtimeSelection), activeRealtimeSelection.protocol])}
              label={t(voiceInputSettings.conversationVoice.titleKey)}
              model={selectedRealtimeModel}
              selection={
                realtimeSpeedRangeValue && rtSpeedDraft !== undefined
                  ? { ...activeRealtimeSelection, speed: rtSpeedDraft }
                  : activeRealtimeSelection
              }
              disabled={loading || saving || !selectedRealtimeModel}
              preview={preview}
              previewDisabled={previewDisabled || !selectedRealtimeModel}
              manualInput={manualRealtimeInputRef}
              onSelect={handleRealtimeVoiceChange}
            />
          </SettingsBlock>
        )
      ) : null}

      {activeRealtimeSelection && realtimeSpeedRangeValue && selectedRealtimeModel ? (
        <SettingsRow
          wrap
          title={t('bots.voiceMode.speed')}
          trailing={
            <div className="grid w-[320px] max-w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1">
              <Slider
                data-setting-id={voiceInputSettings.conversationVoice.id}
                aria-label={t('bots.voiceMode.speed')}
                aria-valuetext={speedLabel(effectiveRealtimeSpeed)}
                min={realtimeSpeedRangeValue.min}
                max={realtimeSpeedRangeValue.max}
                step={0.05}
                value={[effectiveRealtimeSpeed]}
                disabled={loading || saving}
                onValueChange={([value]) => {
                  void preview.stop();
                  setRtSpeedDraft(value);
                }}
                onValueCommit={([value]) => {
                  handleRealtimeSpeedCommit(value);
                }}
              />
              <span className="w-12 shrink-0 text-right text-13 tabular-nums text-[var(--text-primary)]">
                {speedLabel(effectiveRealtimeSpeed)}
              </span>
            </div>
          }
        />
      ) : null}
    </>
  );

  const renderSpeechConfig = () => (
    <>
      <SettingsRow
        id={voiceInputSettings.conversationSpeechModel.targetId}
        wrap
        title={t(voiceInputSettings.conversationSpeechModel.titleKey)}
        hint={t(voiceInputSettings.conversationSpeechModel.descriptionKey)}
        trailing={
          <div className="flex w-[320px] max-w-full items-center gap-2">
            <Select
              data-setting-id={voiceInputSettings.conversationSpeechModel.id}
              label={t(voiceInputSettings.conversationSpeechModel.titleKey)}
              value={speechResolved.selectedModel ? voiceModelKey(speechResolved.selectedModel) : ''}
              options={pickerSpeechModels.map((model) => ({
                value: voiceModelKey(model),
                label: [
                  model.name,
                  providerDisplayName(
                    { id: model.providerId ?? 'xd', name: model.providerName ?? '' },
                    t,
                  ),
                ]
                  .filter(Boolean)
                  .join(' · '),
              }))}
              placeholder={t('bots.voiceMode.noModels')}
              disabled={loading || saving || pickerSpeechModels.length === 0}
              width="full"
              className="shrink"
              truncateOptions
              onValueChange={(key) => {
                const model = speechModels.find((item) => voiceModelKey(item) === key);
                if (!model) return;
                selectSpeechRoute(model, undefined);
              }}
            />
            <Button
              data-settings-search-action="Refresh available speech synthesis models"
              variant="secondary"
              size="lg"
              className="w-9 shrink-0 px-0"
              aria-label={t('bots.voiceMode.refreshModels')}
              title={t('bots.voiceMode.refreshModels')}
              disabled={loading || saving}
              loading={loading}
              onClick={() => void loadAll(true)}
            >
              <RefreshCw size={15} aria-hidden="true" />
            </Button>
          </div>
        }
      />

      {speechResolved.selectedModel && !speechResolved.selectedModel.protocolLocked ? (
        <SettingsRow
          wrap
          title={t('bots.voiceMode.protocol')}
          trailing={
            <div className="w-[320px] max-w-full">
              <Select
                data-setting-id={voiceInputSettings.conversationSpeechModel.id}
                label={t('bots.voiceMode.protocol')}
                value={speechResolved.protocol ?? ''}
                options={SPEECH_PROTOCOL_OPTIONS.map((item) => ({
                  value: item.value,
                  label: t(item.labelKey),
                }))}
                disabled={loading || saving}
                width="full"
                onValueChange={(nextProtocol) => {
                  const model = speechResolved.selectedModel;
                  if (!model) return;
                  if (nextProtocol !== speechResolved.protocol) {
                    selectSpeechRoute(model, nextProtocol as SpeechProtocol);
                  }
                }}
              />
            </div>
          }
        />
      ) : null}

      {speechResolved.selectedModel && speechResolved.protocol ? (
        <SettingsBlock id={mode === 'speech' ? voiceInputSettings.conversationVoice.targetId : undefined}>
          <SpeechVoicePicker
            label={t(voiceInputSettings.conversationVoice.titleKey)}
            botId="__global__"
            route={{
              providerId: speechResolved.selectedModel.providerId,
              agent: speechResolved.selectedModel.agent,
              modelId: speechResolved.selectedModel.id,
              ...(speechResolved.protocolOverride ? { protocol: speechResolved.protocolOverride } : {}),
            }}
            protocol={speechResolved.protocol}
            voice={speechResolved.selectedVoice}
            autoSelectFirstVoice={speechAutoSelectVoice}
            speed={speechResolved.speed}
            disabled={loading || saving}
            previewDisabled={previewDisabled}
            preview={preview}
            voicesApi={(route) => api.voices(route)}
            onChange={(nextVoice, save) => {
              setSpeechAutoSelectVoice(false);
              setSpeechVoiceDraft(nextVoice);
              if (!save) return;
              const model = speechResolved.selectedModel;
              if (!model) return;
              const candidate = normalizeVoiceConversationSelection({
                providerId: model.providerId,
                agent: model.agent,
                modelId: model.id,
                protocol: speechResolved.protocolOverride,
                voice: nextVoice,
                ...(speechResolved.speed !== undefined ? { speed: speechResolved.speed } : {}),
              });
              if (candidate) handleSpeechSave(candidate);
            }}
          />
        </SettingsBlock>
      ) : null}

      {speechResolved.selectedModel && speechResolved.speedRange ? (
        <SettingsRow
          wrap
          title={t('bots.voiceMode.speed')}
          trailing={
            <div className="grid w-[320px] max-w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1">
              <Slider
                data-setting-id={voiceInputSettings.conversationSpeechModel.id}
                aria-label={t('bots.voiceMode.speed')}
                aria-valuetext={speedLabel(speechResolved.speed ?? 1)}
                min={speechResolved.speedRange.min}
                max={speechResolved.speedRange.max}
                step={0.05}
                value={[speechResolved.speed ?? 1]}
                disabled={loading || saving}
                onValueChange={([value]) => {
                  void preview.stop();
                  setSpeechSpeedDraft(value);
                }}
                onValueCommit={([value]) => {
                  if (!speechResolved.selection) return;
                  handleSpeechSave({ ...speechResolved.selection, speed: value });
                }}
              />
              <span className="w-12 shrink-0 text-right text-13 tabular-nums text-[var(--text-primary)]">
                {speedLabel(speechResolved.speed ?? 1)}
              </span>
            </div>
          }
        />
      ) : null}

      <SettingsRow
        id={voiceInputSettings.conversationSentencePlayback.targetId}
        title={t(voiceInputSettings.conversationSentencePlayback.titleKey)}
        hint={t(voiceInputSettings.conversationSentencePlayback.descriptionKey)}
        trailing={
          <div className="flex shrink-0 items-center gap-2">
            <DefaultOverrideControls
              isCustomized={pref.sentencePlaybackCustomized}
              onReset={() => handleSpeechSave(undefined, null)}
            />
            <Switch
              data-setting-id={voiceInputSettings.conversationSentencePlayback.id}
              checked={pref.sentencePlayback}
              disabled={loading || saving}
              onCheckedChange={(checked) => handleSpeechSave(undefined, checked)}
              aria-label={t('bots.voiceMode.sentencePlayback')}
            />
          </div>
        }
      />
    </>
  );

  return (
    <SettingsSection
      headingLevel={3}
      title={t('settings.voiceInput.sections.conversation')}
      caption={t('settings.voiceInput.conversation.caption')}
      action={
        <DefaultOverrideControls
          isCustomized={pref.customized}
          onReset={handleResetAll}
        />
      }
    >
      <SettingsCard>
        <SettingsRow
          id={voiceInputSettings.conversationMode.targetId}
          wrap
          title={t(voiceInputSettings.conversationMode.titleKey)}
          hint={t(voiceInputSettings.conversationMode.descriptionKey)}
          trailing={
            <SegmentedControl
              data-setting-id={voiceInputSettings.conversationMode.id}
              aria-label={t(voiceInputSettings.conversationMode.titleKey)}
              value={mode}
              disabled={loading || saving}
              onValueChange={(value) => handleModeChange(value as VoiceCallMode)}
              options={[
                ...(hasRealtime ? [{
                  value: 'realtime',
                  label: t('settings.voiceInput.conversation.mode.realtime'),
                }] : []),
                {
                  value: 'speech',
                  label: t('settings.voiceInput.conversation.mode.speech'),
                },
              ]}
            />
          }
        />

        {mode === 'realtime' ? renderRealtimeConfig() : renderSpeechConfig()}

        {hasRealtime ? (
          <>
            <SettingsBlock>
              <button
                data-settings-search-action="Toggle secondary voice mode settings"
                type="button"
                aria-expanded={secondaryOpen}
                aria-controls={secondaryPanelId}
                onClick={() => setSecondaryOpen((open) => !open)}
                className="flex w-full items-center justify-between gap-3 rounded-lg py-1 text-left text-13 font-medium text-[var(--settings-section-title)] transition-colors hover:opacity-85"
              >
                <span>
                  {t(
                    mode === 'realtime'
                      ? 'settings.voiceInput.conversation.secondarySpeechTitle'
                      : 'settings.voiceInput.conversation.secondaryRealtimeTitle',
                  )}
                </span>
                <ChevronDown
                  size={15}
                  aria-hidden="true"
                  className={cn(
                    'shrink-0 text-[var(--settings-section-sublabel)] transition-transform',
                    secondaryOpen && 'rotate-180',
                  )}
                />
              </button>
              <p className={cn('mt-1', SETTINGS_HINT)}>
                {t(
                  mode === 'realtime'
                    ? 'settings.voiceInput.conversation.secondarySpeechHint'
                    : 'settings.voiceInput.conversation.secondaryRealtimeHint',
                )}
              </p>
            </SettingsBlock>

            {secondaryOpen ? (
              <div id={secondaryPanelId}>
                {mode === 'realtime' ? renderSpeechConfig() : renderRealtimeConfig()}
              </div>
            ) : null}
          </>
        ) : null}

        {api.setGlobalOpeningGreeting ? (
          <SettingsRow
            id={voiceInputSettings.conversationOpeningGreeting.targetId}
            title={t(voiceInputSettings.conversationOpeningGreeting.titleKey)}
            hint={t(voiceInputSettings.conversationOpeningGreeting.descriptionKey)}
            trailing={
              <div className="flex shrink-0 items-center gap-2">
                <DefaultOverrideControls
                  isCustomized={pref.openingGreetingCustomized}
                  onReset={() => handleOpeningGreetingSave(null)}
                />
                <Switch
                  data-setting-id={voiceInputSettings.conversationOpeningGreeting.id}
                  checked={pref.openingGreeting}
                  disabled={loading || saving}
                  onCheckedChange={(checked) => handleOpeningGreetingSave(checked)}
                  aria-label={t(voiceInputSettings.conversationOpeningGreeting.titleKey)}
                />
              </div>
            }
          />
        ) : null}

        <SettingsRow
          id={voiceInputSettings.conversationByok.targetId}
          wrap
          title={t('settings.voiceInput.conversation.byok.label')}
          hint={t('bots.voiceMode.realtime.byokHint')}
          trailing={
            <Button
              data-settings-search-action="Open model providers to manage voice API keys"
              variant="secondary"
              tone="quiet"
              size="md"
              compact
              type="button"
              onClick={openProvidersTab}
            >
              {t('bots.voiceMode.realtime.manageByok')}
            </Button>
          }
        />

        {error ? (
          <SettingsBlock>
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {t('bots.voiceMode.preferenceError')}
            </p>
          </SettingsBlock>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
