import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  DEFAULT_VOICE_CALL_MODE,
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  voiceModelKey,
  type CompanionVoiceOverride,
  type EffectiveVoiceCallConfig,
  type GlobalVoiceConversationPreference,
  type VoiceCallMode,
  type VoiceConversationModel,
  type VoiceConversationPreference,
} from '@/../shared/voiceConversation';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
  type RealtimeVoiceModel,
} from '@/../shared/realtimeVoice';
import { BILLING_CURRENCY } from '@/../shared/billingCurrency';
import {
  getCindyRealtimeTier,
  resolveCindyRealtimePerMinuteRange,
  type CindyRealtimeCurrency,
} from '@cindy/maker-shared';
import type { VoicePreviewController } from './VoicePreviewController';
import { RealtimeVoicePicker } from './RealtimeVoicePicker';
import { SpeechVoicePicker } from './SpeechVoicePicker';

type ModeChoice = 'inherit' | VoiceCallMode;

type Props = {
  botId: string;
  disabled: boolean;
  preview: VoicePreviewController;
  previewDisabled: boolean;
  beforeLeaveRef?: { current: (() => Promise<boolean>) | null };
  onOpenGlobalVoiceSettings?(): void;
};

/**
 * Simplified per-companion voice settings:
 * Inherits app-wide global voice model/settings by default, exposing only
 * optional overrides for voice conversation mode and voice (音色).
 */
export function CompanionVoiceOverrideSettings({
  botId,
  disabled,
  preview,
  previewDisabled,
  beforeLeaveRef,
  onOpenGlobalVoiceSettings,
}: Props) {
  const { t } = useTranslation();
  const api = window.electronAPI.voiceConversation;
  const [globalPref, setGlobalPref] = useState<GlobalVoiceConversationPreference>({
    mode: DEFAULT_VOICE_CALL_MODE,
    modeCustomized: false,
    realtimeSelection: null,
    speechSelection: null,
    sentencePlayback: true,
    sentencePlaybackCustomized: false,
    openingGreeting: DEFAULT_VOICE_CALL_OPENING_GREETING,
    openingGreetingCustomized: false,
    customized: false,
  });
  const [botPref, setBotPref] = useState<VoiceConversationPreference | null>(null);
  const [effective, setEffective] = useState<EffectiveVoiceCallConfig | null>(null);
  const [globalEffective, setGlobalEffective] = useState<EffectiveVoiceCallConfig | null>(null);
  const [realtimeModels, setRealtimeModels] = useState<RealtimeVoiceModel[]>([]);
  const [speechModels, setSpeechModels] = useState<VoiceConversationModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [speechManualDraft, setSpeechManualDraft] = useState<string>();

  const loadEpoch = useRef(0);
  const pendingWrite = useRef<Promise<boolean> | null>(null);
  const manualRealtimeInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!api?.globalPreference || !api?.effectiveConfig) return;
    const epoch = ++loadEpoch.current;
    const owner = getDataOwnerGeneration();
    setLoading(true);
    setError(false);
    try {
      const [gp, bp, eff, globEff, rtList, spList] = await Promise.all([
        api.globalPreference(),
        api.preference(botId),
        api.effectiveConfig(botId),
        api.effectiveConfig(),
        api.realtimeModels?.() ?? Promise.resolve([]),
        api.models(),
      ]);
      if (epoch !== loadEpoch.current || owner !== getDataOwnerGeneration()) return;
      setGlobalPref(gp);
      setBotPref(bp);
      setEffective(eff);
      setGlobalEffective(globEff);
      setRealtimeModels(rtList);
      setSpeechModels(spList);
      setSpeechManualDraft(undefined);
    } catch {
      if (epoch === loadEpoch.current) setError(true);
    } finally {
      if (epoch === loadEpoch.current) setLoading(false);
    }
  }, [api, botId]);

  useEffect(() => {
    void load();
    const removeAuth = window.electronAPI?.onAuthStateChange?.(() => void load());
    const removeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => void load());
    const removeVoiceData = window.electronAPI?.voiceInput?.onDataChanged?.(() => void load());
    return () => {
      ++loadEpoch.current;
      removeAuth?.();
      removeProviders?.();
      removeVoiceData?.();
      void preview.stop();
    };
  }, [load, preview]);

  useEffect(() => {
    if (!beforeLeaveRef) return;
    beforeLeaveRef.current = async () => {
      manualRealtimeInputRef.current?.blur();
      await preview.stop();
      const write = pendingWrite.current;
      if (!write) return true;
      return write;
    };
    return () => {
      beforeLeaveRef.current = null;
    };
  }, [beforeLeaveRef, preview]);

  const override = botPref?.companionOverride;
  const hasLegacyOverride = Boolean(
    !override && (botPref?.realtimeSelection || (botPref?.customized && botPref?.selection)),
  );
  const hasAnyOverride = Boolean(override || hasLegacyOverride);

  const hasRealtime = realtimeModels.length > 0;
  const modeChoice: ModeChoice = !hasRealtime && override?.mode === 'realtime' ? 'inherit' : override?.mode ?? 'inherit';
  const effectiveMode: VoiceCallMode =
    !hasRealtime ? 'speech' : effective?.mode ?? override?.mode ?? globalEffective?.mode ?? globalPref.mode;

  const persistOverride = useCallback(
    (next: CompanionVoiceOverride | null) => {
      if (!api?.setCompanionOverride || saving || disabled) return;
      void preview.stop();
      const cleaned =
        next && (next.mode || next.realtimeVoice || next.speechVoice) ? next : null;
      setSaving(true);
      setError(false);
      const write = api
        .setCompanionOverride(botId, cleaned)
        .then(async (updatedPref) => {
          setBotPref(updatedPref);
          const nextEffective = await api.effectiveConfig?.(botId);
          if (nextEffective) setEffective(nextEffective);
          setSpeechManualDraft(undefined);
          return true;
        })
        .catch(() => {
          setError(true);
          return false;
        })
        .finally(() => {
          setSaving(false);
          pendingWrite.current = null;
        });
      pendingWrite.current = write;
    },
    [api, botId, disabled, preview, saving],
  );

  // Saving an override clears legacy per-companion models. Offer the route
  // the override will actually use, while keeping any compatible saved voice.
  const editorConfig = override ? effective ?? globalEffective : globalEffective;
  const realtimeSelection = editorConfig?.realtimeSelection ?? null;
  const speechSelection = editorConfig?.speechSelection ?? null;
  const globalRealtimeVoice = globalEffective?.realtimeSelection?.voice ?? realtimeSelection?.voice ?? '';
  const globalSpeechVoice = globalEffective?.speechSelection?.voice ?? speechSelection?.voice ?? '';

  const realtimeModel = useMemo(
    () =>
      realtimeSelection
        ? realtimeModels.find((m) => voiceModelKey(m) === voiceModelKey(realtimeSelection))
        : undefined,
    [realtimeModels, realtimeSelection],
  );
  const speechModel = useMemo(
    () =>
      speechSelection
        ? speechModels.find((m) => voiceModelKey(m) === voiceModelKey(speechSelection))
        : undefined,
    [speechModels, speechSelection],
  );

  const speechProtocol = speechSelection?.protocol ?? speechModel?.protocol ??
    (speechModel && (speechModel.providerId ?? 'xd') === 'xd' ? 'openai' : undefined);
  const speechOverrideActive = Boolean(override?.speechVoice && !effective?.voiceOverrideFallback);

  const globalModeLabel = t(
    (globalEffective?.mode ?? globalPref.mode) === 'realtime'
      ? 'settings.voiceInput.conversation.mode.realtime'
      : 'settings.voiceInput.conversation.mode.speech',
  );

  const globalModelSummary = useMemo(() => {
    const activeGlobal = globalEffective;
    if (!activeGlobal?.selection) return t('bots.voiceMode.companionOverride.globalUnconfigured');
    const rawName = activeGlobal.modelName ?? activeGlobal.selection.modelId;
    const friendlyName =
      activeGlobal.selection.modelId === CINDY_REALTIME_MODEL_ID
        ? t('bots.voiceMode.realtime.title')
        : activeGlobal.selection.modelId === CINDY_REALTIME_PRO_MODEL_ID
          ? t('bots.voiceMode.realtime.proTitle')
          : rawName;
    const modeLabel = t(
      activeGlobal.mode === 'realtime'
        ? 'settings.voiceInput.conversation.mode.realtime'
        : 'settings.voiceInput.conversation.mode.speech',
    );
    return `${modeLabel} · ${friendlyName} · ${activeGlobal.selection.voice}`;
  }, [globalEffective, t]);

  const billingCurrency: CindyRealtimeCurrency = BILLING_CURRENCY === 'cny' ? 'CNY' : 'USD';
  const realtimeCostHint = useMemo(() => {
    if (effectiveMode !== 'realtime') return null;
    const tier = getCindyRealtimeTier(realtimeSelection?.providerId, realtimeSelection?.modelId);
    if (!tier) return null;
    return t(
      tier === 'pro'
        ? 'bots.voiceMode.realtime.proOptionHint'
        : 'bots.voiceMode.realtime.standardOptionHint',
      { price: resolveCindyRealtimePerMinuteRange(realtimeModel, tier, billingCurrency) },
    );
  }, [billingCurrency, effectiveMode, realtimeModel, realtimeSelection?.modelId, realtimeSelection?.providerId, t]);

  return (
    <div className="space-y-4 pt-3" aria-busy={loading || saving}>
      {/* Global voice summary banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-muted)] px-3.5 py-2.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-12 font-medium text-[var(--text-primary)]">
            {t('bots.voiceMode.companionOverride.globalSummaryTitle')}
          </p>
          <p className="truncate text-12 text-[var(--text-secondary)]">
            {loading ? t('bots.voiceMode.status.loading') : globalModelSummary}
          </p>
          {!loading && realtimeCostHint ? (
            <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
              {realtimeCostHint}
            </p>
          ) : null}
        </div>
        {onOpenGlobalVoiceSettings ? (
          <Button
            variant="secondary"
            tone="quiet"
            size="sm"
            compact
            type="button"
            onClick={onOpenGlobalVoiceSettings}
          >
            {t('bots.voiceMode.companionOverride.openGlobalSettings')}
            <ArrowUpRight size={13} aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      {/* Voice Mode Override */}
      <FormField
        label={t('bots.voiceMode.companionOverride.modeLabel')}
        hint={t('bots.voiceMode.companionOverride.modeHint')}
      >
        {() => (
          <SegmentedControl
            aria-label={t('bots.voiceMode.companionOverride.modeLabel')}
            value={modeChoice}
            disabled={disabled || loading || saving}
            onValueChange={(next) => {
              const choice = next as ModeChoice;
              persistOverride({
                ...(override ?? {}),
                mode: choice === 'inherit' ? undefined : choice,
              });
            }}
            options={[
              {
                value: 'inherit',
                label: t('bots.voiceMode.companionOverride.followGlobalMode', { mode: globalModeLabel }),
              },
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
        )}
      </FormField>

      {/* Voice (音色) Override for effective mode */}
      {effectiveMode === 'realtime' ? (
        realtimeSelection ? (
          <RealtimeVoicePicker
            key={JSON.stringify([
              voiceModelKey(realtimeSelection),
              realtimeSelection.protocol,
              override?.realtimeVoice ?? '__inherit__',
              override?.realtimeModelKey ?? '',
            ])}
            label={t('bots.voiceMode.companionOverride.voiceLabel')}
            model={realtimeModel}
            selection={realtimeSelection}
            disabled={disabled || loading || saving || !realtimeModel}
            preview={preview}
            previewDisabled={previewDisabled || loading || saving || !realtimeModel}
            manualInput={manualRealtimeInputRef}
            inheritOption={{
              value: '__inherit__',
              label: t('bots.voiceMode.companionOverride.followGlobalVoice', {
                voice: globalRealtimeVoice || realtimeSelection.voice,
              }),
              active: !override?.realtimeVoice || Boolean(effective?.voiceOverrideFallback),
            }}
            onSelectInherit={() =>
              persistOverride({
                ...(override ?? {}),
                realtimeVoice: undefined,
                realtimeProtocol: undefined,
                realtimeModelKey: undefined,
              })
            }
            onSelect={(voice) =>
              persistOverride({
                ...(override ?? {}),
                realtimeVoice: voice,
                realtimeProtocol: realtimeSelection.protocol,
                realtimeModelKey: voiceModelKey(realtimeSelection),
              })
            }
          />
        ) : !loading ? (
          <div className="space-y-2 rounded-xl border border-[var(--border-default)] p-3 text-12 text-[var(--text-secondary)]">
            <p>{t('bots.voiceMode.companionOverride.modeModelUnavailable')}</p>
            {onOpenGlobalVoiceSettings ? (
              <Button
                variant="secondary"
                size="sm"
                compact
                type="button"
                onClick={onOpenGlobalVoiceSettings}
              >
                {t('bots.voiceMode.companionOverride.openGlobalSettings')}
              </Button>
            ) : null}
          </div>
        ) : null
      ) : speechSelection && speechModel && speechProtocol ? (
        <SpeechVoicePicker
          label={t('bots.voiceMode.companionOverride.voiceLabel')}
          botId={botId}
          route={{
            providerId: speechModel.providerId,
            agent: speechModel.agent,
            modelId: speechModel.id,
            ...(speechSelection.protocol && !speechModel.protocolLocked
              ? { protocol: speechSelection.protocol }
              : {}),
          }}
          protocol={speechProtocol}
          voice={speechManualDraft ?? speechSelection.voice}
          autoSelectFirstVoice={false}
          speed={speechSelection.speed}
          disabled={disabled || loading || saving}
          previewDisabled={previewDisabled || loading || saving}
          preview={preview}
          voicesApi={(route) => api.voices(route)}
          inheritOption={{
            value: '__inherit__',
            label: t('bots.voiceMode.companionOverride.followGlobalVoice', {
              voice: globalSpeechVoice || speechSelection.voice,
            }),
            active: !speechOverrideActive && speechManualDraft === undefined,
          }}
          onSelectInherit={() => {
            setSpeechManualDraft(undefined);
            persistOverride({
              ...(override ?? {}),
              speechVoice: undefined,
              speechModelKey: undefined,
              speechProtocol: undefined,
            });
          }}
          onChange={(voice, save) => {
            setSpeechManualDraft(voice);
            if (!save) return;
            persistOverride({
              ...(override ?? {}),
              speechVoice: voice,
              speechModelKey: voiceModelKey(speechModel),
              speechProtocol,
            });
          }}
        />
      ) : !loading ? (
        <div className="space-y-2 rounded-xl border border-[var(--border-default)] p-3 text-12 text-[var(--text-secondary)]">
          <p>{t('bots.voiceMode.companionOverride.modeModelUnavailable')}</p>
          {onOpenGlobalVoiceSettings ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              type="button"
              onClick={onOpenGlobalVoiceSettings}
            >
              {t('bots.voiceMode.companionOverride.openGlobalSettings')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {effective?.voiceOverrideFallback ? (
        <p role="status" className="text-12 text-[var(--text-secondary)]">
          {t('bots.voiceMode.companionOverride.voiceFallbackNotice')}
        </p>
      ) : null}

      {hasAnyOverride ? (
        <div className="flex items-center justify-end">
          <Button
            variant="secondary"
            tone="quiet"
            size="sm"
            compact
            type="button"
            disabled={disabled || loading || saving}
            onClick={() => persistOverride(null)}
          >
            <RotateCcw size={13} aria-hidden="true" />
            {t('bots.voiceMode.companionOverride.resetToGlobal')}
          </Button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-13 text-[var(--error-fg)]">
          {t('bots.voiceMode.preferenceError')}
        </p>
      ) : null}

      <footer className="border-t border-[var(--border-default)] pt-3 text-12 text-[var(--text-tertiary)]">
        {t('bots.voiceMode.companionOverride.footerHint')}
      </footer>
    </div>
  );
}
