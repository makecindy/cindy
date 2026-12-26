import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import type { ProviderRuntimeModelConfig, ProviderView } from '@cindy/model-providers';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useDialogExit } from '@/hooks/useDialogExit';
import { providerViewToCustomProviderConfig } from '@/lib/customProviders';
import { toast } from '@/lib/toast';
import {
  providerSpeechSetup,
  speechModelRetirementNoticeKey,
  speechServiceForUrl,
  speechReferenceModels,
  realtimeReferenceModels,
  isSpeechModel,
  isRealtimeModel,
  providerRealtimeSetup,
} from '../../../shared/speechProviderSetup';
import { SpeechModelChoices, type SpeechModelChoice } from './SpeechModelChoices';
import { useProvidersPageSource } from './providersPageSource';

type Choice = SpeechModelChoice & { model: ProviderRuntimeModelConfig };

export function AddSpeechModelsDialog({
  provider,
  onClose,
  onSaved,
  mode = 'audio_speech',
}: {
  provider: ProviderView;
  onClose: () => void;
  onSaved: () => void;
  mode?: 'audio_speech' | 'realtime';
}) {
  const { api: pageApi } = useProvidersPageSource();
  const { t } = useTranslation();
  const dialog = useDialogExit();
  const [config] = useState(() => providerViewToCustomProviderConfig(provider));
  const [target] = useState(() => mode === 'realtime' ? providerRealtimeSetup(provider) : providerSpeechSetup(provider));
  const [choices, setChoices] = useState<Choice[]>(() => {
    if (!target) return [];
    const saved = new Map(
      Object.values(config.runtimes).flatMap(
        (runtime) => runtime?.models.map((model) => [model.id, model] as const) ?? [],
      ),
    );
    const baseUrl = config.runtimes[target.agent]?.baseUrl ?? '';
    const referenceModels = mode === 'audio_speech'
      ? speechReferenceModels(baseUrl)
      : realtimeReferenceModels(baseUrl);
    const references = referenceModels.map(
      (model) => ({
        id: model.id,
        name: saved.get(model.id)?.name ?? model.name,
        checked: mode === 'audio_speech' && !saved.has(model.id) && model.defaultEnabled !== false,
        recommended: mode === 'audio_speech' && model.defaultEnabled !== false,
        reference: true,
        saved: saved.has(model.id),
        model,
      }),
    );
    const ids = new Set(references.map((model) => model.id));
    const savedRealtimeIds = new Set(provider.audioModels?.filter(model => model.mode === 'realtime').map(model => model.id));
    return [
      ...references,
      ...[...saved.values()]
        .filter((model) => !ids.has(model.id) &&
          (mode === 'realtime' ? savedRealtimeIds.has(model.id) : isSpeechModel(model)))
        .map((model) => ({
          id: model.id,
          name: model.name,
          checked: false,
          recommended: false,
          saved: true,
          model,
        })),
    ];
  });
  const [loading, setLoading] = useState(true);
  const speechService = target && speechServiceForUrl(config.runtimes[target.agent]?.baseUrl ?? '');
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    let cancelled = false;
    mounted.current = true;
    void (async () => {
      if (!target) return;
      const runtime = config.runtimes[target.agent];
      if (!runtime) return;
      try {
        const apiKey = await pageApi.customProviders.readKey(config.id, target.agent);
        if (cancelled) return;
        const [result, catalog] = await Promise.all([
          pageApi.maker.fetchProviderModels({
            savedProviderId: config.id,
            agent: target.agent,
            authMethod: 'apiKey',
            baseUrl: runtime.baseUrl,
            wireProtocol: runtime.wireProtocol,
            modelsUrl: runtime.modelsUrl,
            apiKey,
          }),
          mode === 'realtime' ? pageApi.maker.listProviderPresets().catch(() => undefined) : undefined,
        ]);
        if (cancelled) return;
        setFailed(!result.ok);
        if (result.ok)
          setChoices((previous) => {
            const next = new Map(previous.map((choice) => [choice.id, choice]));
            const saved = new Set(
              Object.values(config.runtimes).flatMap(
                (value) => value?.models.map((model) => model.id) ?? [],
              ),
            );
            let liveRealtimeDiscovered = false;
            for (const model of result.models ?? []) {
              const old = next.get(model.id);
              if (!(mode === 'realtime' ? isRealtimeModel(model, catalog?.modelRegistry) : isSpeechModel(model))) {
                if (old?.reference && model.discoveredMetadata?.mode && !old.saved)
                  next.delete(model.id);
                continue;
              }
              if (mode === 'realtime') liveRealtimeDiscovered = true;
              next.set(model.id, {
                id: model.id,
                name: old?.saved ? old.name : model.name,
                checked: old?.checked ?? false,
                recommended: old?.recommended ?? false,
                saved: saved.has(model.id),
                reference: false,
                model: {
                  id: model.id,
                  name: model.name,
                  discoveredMetadata: model.discoveredMetadata,
                },
              });
            }
            if (mode === 'realtime' && liveRealtimeDiscovered) {
              for (const [id, choice] of next) {
                if (choice.reference && !choice.saved) next.delete(id);
              }
            }
            return [...next.values()];
          });
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, [config, target, mode]);
  const selected = choices.filter((choice) => choice.checked && !choice.saved);
  const close = () => {
    if (!savingRef.current) dialog.close(onClose);
  };
  const save = async () => {
    if (savingRef.current || !target || selected.length === 0) return;
    const runtime = config.runtimes[target.agent];
    if (!runtime) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await pageApi.customProviders.update(
        {
          ...config,
          runtimes: {
            [target.agent]: {
              ...runtime,
              models: selected.map((choice) => ({ ...choice.model, defaultEnabled: true })),
            },
          },
        },
        {},
        mode === 'realtime' ? { appendRealtimeModelsOnly: true } : { appendSpeechModelsOnly: true },
      );
      if (!mounted.current) return;
      if (!result.ok) {
        toast.error(t('settings.providers.speechSetup.saveFailed'));
        return;
      }
      dialog.close(onSaved);
    } catch {
      if (mounted.current) toast.error(t('settings.providers.speechSetup.saveFailed'));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  return (
    <Dialog.Root
      open={dialog.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={dialog.onOpenAutoFocus}
          onEscapeKeyDown={(event) => {
            if (saving) event.preventDefault();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={dialog.onCloseAutoFocus}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[85vh] w-[min(600px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col text-[var(--text-primary)]"
        >
          <div className="p-5">
            <Dialog.Title className="text-16 font-medium">
              {t(mode === 'realtime' ? 'bots.voiceMode.realtime.add' : 'settings.providers.speechSetup.add')}
            </Dialog.Title>
            <p className="mt-1 text-12 text-[var(--text-secondary)]">{provider.name}</p>
          </div>
          <div className="flex flex-col gap-3 overflow-y-auto border-y border-[var(--border-default)] p-5">
            {loading ? (
              <div role="status" className="flex items-center gap-2 text-12">
                <Spinner size={14} />
                {t('settings.providers.wizard.fetching')}
              </div>
            ) : (
              <>
                {failed && (
                  <p className="text-12 text-[var(--text-secondary)]">
                    {t('settings.providers.speechSetup.fetchFailed')}
                  </p>
                )}
                <SpeechModelChoices
                  mode={mode}
                  choices={mode === 'audio_speech'
                    ? choices.map((choice) => {
                        const noticeKey = speechModelRetirementNoticeKey(choice.id, speechService);
                        return noticeKey ? { ...choice, notice: t(noticeKey) } : choice;
                      })
                    : choices}
                  loading={saving}
                  onToggle={(id) =>
                    setChoices((previous) =>
                      previous.map((choice) =>
                        choice.id === id ? { ...choice, checked: !choice.checked } : choice,
                      ),
                    )
                  }
                  onAdd={(id) =>
                    setChoices((previous) => {
                      const old = previous.find((choice) => choice.id === id);
                      if (old?.saved) return previous;
                      const existing = Object.values(config.runtimes).some((runtime) =>
                        runtime?.models.some((model) => model.id === id),
                      );
                      if (existing) return previous;
                      const choice: Choice = {
                        id,
                        name: old?.name ?? id,
                        checked: true,
                        recommended: old?.recommended ?? false,
                        manual: true,
                        model: { id, name: old?.name ?? id, mode,
                          ...(mode === 'realtime' ? { modalities: { input: ['audio', 'text'], output: ['audio', 'text'] } } : {}) },
                      };
                      return old
                        ? previous.map((value) => (value.id === id ? choice : value))
                        : [...previous, choice];
                    })
                  }
                />
              </>
            )}
          </div>
          <div className="flex justify-end gap-2 p-4">
            <Button variant="secondary" size="lg" disabled={saving} onClick={close}>
              {t('settings.providers.wizard.cancel')}
            </Button>
            <Button
              variant="cta"
              size="lg"
              loading={saving}
              disabled={loading || saving || selected.length === 0}
              onClick={() => void save()}
            >
              {t('settings.providers.wizard.addManualModel')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
