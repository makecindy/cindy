import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Select } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import type { VoicePreviewController } from './VoicePreviewController';
import { RealtimeVoicePicker } from './RealtimeVoicePicker';
import { voiceModelKey } from '@/../shared/voiceConversation';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
  DEFAULT_OPENAI_REALTIME_SPEED,
  normalizeRealtimeVoiceSelection,
  realtimeSpeedRange,
  realtimeSystemVoices,
  COMPATIBLE_REALTIME_PROTOCOLS,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
} from '@/../shared/realtimeVoice';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { providerDisplayName } from '@/lib/providerDisplayName';
import {
  getCindyRealtimeTier,
  resolveCindyRealtimePerMinuteRange,
  type CindyRealtimeCurrency,
} from '@cindy/maker-shared';
import { BILLING_CURRENCY } from '@/../shared/billingCurrency';

/** Independent from TTS: changing call transport must not change message read-aloud. */
export function RealtimeVoiceSettings({ botId, disabled, preview, previewDisabled, beforeLeaveRef, onOpenProviders, children }: {
  botId: string;
  disabled: boolean;
  preview: VoicePreviewController;
  previewDisabled: boolean;
  beforeLeaveRef: { current: (() => Promise<boolean>) | null };
  onOpenProviders?(): void;
  children: (readAloudOnly: boolean, hidden: boolean) => ReactNode;
}) {
  const { t } = useTranslation();
  const [models, setModels] = useState<RealtimeVoiceModel[]>([]);
  const [selection, setSelection] = useState<RealtimeVoiceSelection | null>(null);
  const [speedDraft, setSpeedDraft] = useState<number>();
  const previousSelection = useRef<RealtimeVoiceSelection | null>(null);
  const [readAloudOpen, setReadAloudOpen] = useState(false);
  const readAloudId = useId();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const version = useRef(0);
  const saveLock = useRef(false);
  const lastWrite = useRef<Promise<boolean> | null>(null);
  const manualInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    beforeLeaveRef.current = async () => {
      // Keyboard dismissal can precede the manual input's blur.
      manualInput.current?.blur();
      const write = lastWrite.current;
      if (!write) return true;
      const allowed = await write;
      if (lastWrite.current === write) lastWrite.current = null;
      return allowed;
    };
    return () => { beforeLeaveRef.current = null; };
  }, [beforeLeaveRef]);
  const loadedOwner = useRef<ReturnType<typeof getDataOwnerGeneration> | null>(null);
  const [api] = useState(() => window.electronAPI.voiceConversation);
  useEffect(() => {
    if (!api.realtimeModels || !api.setRealtimePreference) return;
    const load = () => {
      const generation = getDataOwnerGeneration(),
        epoch = ++version.current;
      loadedOwner.current = null;
      const current = () => version.current === epoch && generation === getDataOwnerGeneration();
      setLoading(true);
      setError(false);
      setSelection(null);
      setSpeedDraft(undefined);
      saveLock.current = false;
      lastWrite.current = null;
      setSaving(false);
      previousSelection.current = null;
      setReadAloudOpen(false);
      void Promise.all([api.realtimeModels?.() ?? [], api.preference(botId)])
        .then(([list, pref]) => {
          if (current()) {
            loadedOwner.current = generation;
            setModels(list);
            previousSelection.current = pref.realtimeSelection ?? pref.previousRealtimeSelection ?? null;
            setSelection(pref.realtimeSelection ?? null);
          }
        })
        .catch(() => {
          if (current()) setError(true);
        })
        .finally(() => {
          if (current()) setLoading(false);
        });
    };
    load();
    const unsubscribe = window.electronAPI.onAuthStateChange(load);
    const unsubscribeProviders = window.electronAPI.maker?.onProvidersChanged?.(load);
    return () => {
      unsubscribeProviders?.();
      ++version.current;
      unsubscribe();
    };
  }, [botId, api]);
  const selectedModel = models.find(
    (m) => selection && voiceModelKey(m) === voiceModelKey(selection),
  );
  // The picker shows one Flash per provider; call validation keeps every eligible runtime.
  const visible = new Map<string, RealtimeVoiceModel>();
  const preferred = selection ?? previousSelection.current;
  for (const model of models) {
    if (model.pickerVisible === false && model !== selectedModel) continue;
    const routeKey = voiceModelKey(model);
    const optionKey =
      model.protocol === 'glm-realtime' || model.protocol === 'gemini-live'
        ? voiceModelKey({ ...model, agent: undefined })
        : routeKey;
    if (!visible.has(optionKey) || (preferred && routeKey === voiceModelKey(preferred))) visible.set(optionKey, model);
  }
  const save = (value: RealtimeVoiceSelection | null) => {
    if (
      saveLock.current ||
      disabled ||
      loading ||
      !api.setRealtimePreference ||
      loadedOwner.current !== getDataOwnerGeneration()
    )
      return;
    const generation = getDataOwnerGeneration(),
      epoch = version.current;
    const current = () => version.current === epoch && generation === getDataOwnerGeneration();
    if (value && !normalizeRealtimeVoiceSelection(value)) {
      setSpeedDraft(undefined);
      setError(true);
      return;
    }
    saveLock.current = true;
    setSaving(true);
    setError(false);
    lastWrite.current = api.setRealtimePreference(botId, value).then(result => {
      if (current()) {
        previousSelection.current = result.realtimeSelection ?? result.previousRealtimeSelection ?? previousSelection.current;
        setSelection(result.realtimeSelection ?? null);
        setSpeedDraft(undefined);
        if (!value) setReadAloudOpen(false);
      }
      return true;
    }).catch(() => {
      const stillCurrent = current();
      if (stillCurrent) {
        setSpeedDraft(undefined);
        setError(true);
      }
      return !stillCurrent;
    }).finally(() => {
      if (current()) {
        saveLock.current = false;
        setSaving(false);
      }
    });
  };
  if (!api.realtimeModels || !api.setRealtimePreference) return children(false, false);
  const chooseRoute = (next: RealtimeVoiceSelection, protocolConfirmed: boolean) => {
    if (protocolConfirmed && next.voice) void save(next);
    else setSelection(next);
  };
  const hideSpeech = loading || (!!selection && !readAloudOpen);
  const gatewayAliasLabel = (modelId: string, fallbackName: string, providerName: string) => {
    const modelLabel =
      modelId === CINDY_REALTIME_MODEL_ID
        ? t('bots.voiceMode.realtime.title')
        : modelId === CINDY_REALTIME_PRO_MODEL_ID
          ? t('bots.voiceMode.realtime.proTitle')
          : fallbackName;
    return [modelLabel, providerDisplayName({ id: 'xd', name: providerName }, t)]
      .filter(Boolean)
      .join(' · ');
  };
  const billingCurrency: CindyRealtimeCurrency = BILLING_CURRENCY === 'cny' ? 'CNY' : 'USD';
  const selectedTier = getCindyRealtimeTier(selection?.providerId, selection?.modelId);
  const realtimeOptionDescription = (model: RealtimeVoiceModel): string | undefined => {
    const tier = getCindyRealtimeTier(model.providerId, model.id);
    if (tier === 'standard') {
      return t('bots.voiceMode.realtime.standardOptionHint', {
        price: resolveCindyRealtimePerMinuteRange(model, 'standard', billingCurrency),
      });
    }
    if (tier === 'pro') {
      return t('bots.voiceMode.realtime.proOptionHint', {
        price: resolveCindyRealtimePerMinuteRange(model, 'pro', billingCurrency),
      });
    }
    return undefined;
  };
  const speedRange = selection ? realtimeSpeedRange(selection.protocol) : null;
  const selectedSpeed = speedDraft ?? selection?.speed ?? DEFAULT_OPENAI_REALTIME_SPEED;
  const speedLabel = (value: number) =>
    t('bots.voiceMode.speedValue', { speed: value.toFixed(2).replace(/0$/, '') });
  return (
    <>
      <section
        className="space-y-3"
        aria-label={t('bots.voiceMode.realtime.title')}
        aria-busy={loading || saving}
      >
        <FormField label={t('bots.voiceMode.realtime.callMode')}>
          {(control) => (
            <Select
              {...control}
              label={t('bots.voiceMode.realtime.callMode')}
              value={selection ? voiceModelKey(selection) : 'speech'}
              options={[
                { value: 'speech', label: t('bots.voiceMode.realtime.off') },
                ...Array.from(visible.values(), (m) => ({
                  value: voiceModelKey(m),
                  label:
                    m.providerId === 'xd'
                      ? gatewayAliasLabel(m.id, m.name, m.providerName)
                      : [
                          m.name,
                          providerDisplayName({ id: m.providerId, name: m.providerName }, t),
                        ]
                          .filter(Boolean)
                          .join(' · '),
                  description: realtimeOptionDescription(m),
                })),
                ...(selection && !selectedModel
                  ? [{
                      value: voiceModelKey(selection),
                      label:
                        selection.providerId === 'xd'
                          ? gatewayAliasLabel(selection.modelId, selection.modelId, '')
                          : selection.modelId,
                      disabled: true,
                    }]
                  : []),
              ]}
              disabled={disabled || loading || saving}
              onValueChange={(key) => {
                if (key === 'speech') {
                  void save(null);
                  return;
                }
                const model = models.find((m) => voiceModelKey(m) === key);
                if (!model) return;
                const previous = previousSelection.current;
                if (previous && voiceModelKey(previous) === key && (!model.protocolLocked || previous.protocol === model.protocol)) {
                  void save(previous);
                  return;
                }
                const protocol = model.protocol ?? 'openai-realtime';
                chooseRoute({
                  mode: 'realtime',
                  providerId: model.providerId,
                  ...(model.agent ? { agent: model.agent } : {}),
                  modelId: model.id,
                  protocol,
                  voice: (model.systemVoices ?? realtimeSystemVoices(protocol, model.id))[0]?.id ?? '',
                }, !!model.protocol);
              }}
            />
          )}
        </FormField>
        {selectedTier && (
          <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
            {t(
              selectedTier === 'pro'
                ? 'bots.voiceMode.realtime.proCostHint'
                : 'bots.voiceMode.realtime.standardCostHint',
              {
                price: resolveCindyRealtimePerMinuteRange(
                  selectedModel,
                  selectedTier,
                  billingCurrency,
                ),
              },
            )}
          </p>
        )}
        {selection && (
          <div className="flex flex-wrap items-start gap-3">
            {!selectedModel?.protocolLocked && (
              <FormField label={t('bots.voiceMode.protocol')} className="min-w-48 flex-1">
                {(control) => (
                  <Select
                    {...control}
                    label={t('bots.voiceMode.protocol')}
                    value={selection.protocol}
                    options={COMPATIBLE_REALTIME_PROTOCOLS.map((p) => ({
                      value: p,
                      label: p === 'openai-realtime' ? 'OpenAI Realtime' : 'Qwen-Audio Realtime',
                    }))}
                    disabled={disabled || saving || !selectedModel}
                    onValueChange={(protocol) => {
                      const nextProtocol = protocol as RealtimeVoiceSelection['protocol'];
                      const { speed: _droppedSpeed, ...rest } = selection;
                      chooseRoute({
                        ...rest,
                        protocol: nextProtocol,
                        ...(realtimeSpeedRange(nextProtocol) && selection.speed !== undefined
                          ? { speed: selection.speed }
                          : {}),
                        voice: realtimeSystemVoices(
                          nextProtocol,
                          selection.modelId,
                        )[0]?.id ?? '',
                      }, true);
                    }}
                  />
                )}
              </FormField>
            )}
            <RealtimeVoicePicker key={JSON.stringify([voiceModelKey(selection), selection.protocol])}
              preview={preview} previewDisabled={previewDisabled || !selectedModel || loading || saving}
              manualInput={manualInput} model={selectedModel}
              selection={speedRange && speedDraft !== undefined ? { ...selection, speed: speedDraft } : selection}
              disabled={disabled || saving || !selectedModel}
              onSelect={(voice) => void save({ ...selection, voice })}
            />
          </div>
        )}
        {selection && speedRange && selectedModel && (
          <FormField label={t('bots.voiceMode.speed')}>
            {(control) => (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2">
                <Slider
                  id={control.id}
                  aria-describedby={control['aria-describedby']}
                  aria-label={t('bots.voiceMode.speed')}
                  aria-valuetext={speedLabel(selectedSpeed)}
                  min={speedRange.min}
                  max={speedRange.max}
                  step={0.05}
                  value={[selectedSpeed]}
                  disabled={disabled || loading || saving}
                  onValueChange={([value]) => {
                    void preview.stop();
                    setSpeedDraft(value);
                  }}
                  onValueCommit={([value]) => {
                    void save({ ...selection, speed: value });
                  }}
                />
                <span className="w-12 shrink-0 text-right text-13 tabular-nums text-[var(--text-primary)]">
                  {speedLabel(selectedSpeed)}
                </span>
                <div
                  aria-hidden="true"
                  className="col-start-1 flex justify-between text-12 tabular-nums text-[var(--text-tertiary)]"
                >
                  <span>{speedLabel(speedRange.min)}</span>
                  <span>{speedLabel(speedRange.max)}</span>
                </div>
              </div>
            )}
          </FormField>
        )}
        {onOpenProviders && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <p className="min-w-0 flex-1 text-12 leading-relaxed text-[var(--text-tertiary)]">
              {t('bots.voiceMode.realtime.byokHint')}
            </p>
            <Button variant="secondary" tone="quiet" size="sm" compact onClick={onOpenProviders}>
              {t('bots.voiceMode.realtime.manageByok')}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-13 text-[var(--error-fg)]">
            {t('bots.voiceMode.preferenceError')}
          </p>
        )}
      </section>
      <div className={selection ? 'space-y-3 border-t border-[var(--border-default)] pt-3' : undefined}>
        {selection && (
          <button
            type="button"
            aria-expanded={readAloudOpen}
            aria-controls={readAloudId}
            onClick={() => setReadAloudOpen(!readAloudOpen)}
            className="flex min-h-9 w-full items-center justify-between gap-3 rounded-full px-3 text-left text-13 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {t('bots.voiceMode.realtime.messageReadAloud')}
            <ChevronDown size={15} aria-hidden className={readAloudOpen ? 'rotate-180' : undefined} />
          </button>
        )}
        <div id={readAloudId} hidden={hideSpeech}>
          {children(!!selection, hideSpeech)}
        </div>
      </div>
    </>
  );
}
