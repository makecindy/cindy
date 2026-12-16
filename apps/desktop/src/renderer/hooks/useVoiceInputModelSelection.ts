import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { parseCustomTranscriptionOptionKey } from '../../shared/voiceInputCustomAsr';

const log = createLogger('voice-input-model-selection');

type ModelSelectionResult = VoiceInputModelSelectionResultData;
type ModelSelectionPatch = Parameters<typeof window.electronAPI.voiceInput.setModelSelection>[0];

export function useVoiceInputModelSelection(): {
  ready: boolean;
  selection: ModelSelectionResult['selection'] | null;
  defaultAsrProvider: ModelSelectionResult['defaultAsrProvider'];
  asrProfiles: ModelSelectionResult['asrProfiles'];
  refinerProfiles: ModelSelectionResult['refinerProfiles'];
  readiness: ModelSelectionResult['readiness'] | null;
  customAsrApiKeyConfigured: boolean;
  customTranscriptionModels: NonNullable<ModelSelectionResult['customTranscriptionModels']>;
  saving: boolean;
  setServiceMode: (mode: VoiceInputServiceModeData) => Promise<void>;
  setAsrProvider: (provider: string) => Promise<void>;
  setRefinerProvider: (provider: string) => Promise<void>;
  setRefinerFallbackProvider: (provider: string) => Promise<void>;
  saveCustomAsr: (config: {
    protocol: 'openai-realtime' | 'qwen-realtime';
    websocketUrl: string;
    model: string;
  }, apiKey?: string) => Promise<boolean>;
  clearCustomAsrApiKey: () => Promise<void>;
  resetToDefault: () => Promise<void>;
  refresh: () => Promise<void>;
} {
  const { t } = useTranslation();
  const [result, setResult] = useState<ModelSelectionResult | null>(null);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  const refreshGenerationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshGenerationRef.current += 1;
    };
  }, []);

  const refresh = useCallback(async () => {
    const generation = ++refreshGenerationRef.current;
    try {
      const next = await window.electronAPI.voiceInput.getModelSelection();
      if (mountedRef.current && generation === refreshGenerationRef.current) setResult(next);
    } catch (error) {
      log.warn('voice input model selection load failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  useEffect(() => {
    void refresh();
    const removeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      void refresh();
    });
    return () => {
      removeProviders?.();
    };
  }, [refresh]);

  const applyPatch = useCallback(async (patch: ModelSelectionPatch) => {
    refreshGenerationRef.current += 1;
    setSaving(true);
    try {
      const next = await window.electronAPI.voiceInput.setModelSelection(patch);
      refreshGenerationRef.current += 1;
      if (mountedRef.current) setResult(next);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('voice input model selection save failed', { message });
      toast.error(t('settings.voiceInput.saveFailed', { message }));
      await refresh();
      return false;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [refresh, t]);

  const setServiceMode = useCallback(async (mode: VoiceInputServiceModeData) => {
    await applyPatch({ serviceMode: mode === 'byok' ? 'byok' : null });
  }, [applyPatch]);

  const setAsrProvider = useCallback(async (provider: string) => {
    const customTranscription = parseCustomTranscriptionOptionKey(provider);
    if (customTranscription) {
      await applyPatch({
        asrProvider: 'custom-provider-transcription',
        customTranscription,
      });
      return;
    }
    await applyPatch({ asrProvider: provider || null });
  }, [applyPatch]);

  const setRefinerProvider = useCallback(async (provider: string) => {
    await applyPatch({ refinerProvider: provider || null });
  }, [applyPatch]);

  const setRefinerFallbackProvider = useCallback(async (provider: string) => {
    await applyPatch({ refinerProviderChain: provider ? [provider] : null });
  }, [applyPatch]);

  const saveCustomAsr = useCallback(async (
    config: {
      protocol: 'openai-realtime' | 'qwen-realtime';
      websocketUrl: string;
      model: string;
    },
    apiKey?: string,
  ) => {
    return applyPatch({
      customAsr: config,
      ...(apiKey?.trim() ? { customAsrApiKey: apiKey } : {}),
    });
  }, [applyPatch]);

  const clearCustomAsrApiKey = useCallback(async () => {
    await applyPatch({ customAsrApiKey: null });
  }, [applyPatch]);

  const resetToDefault = useCallback(async () => {
    await applyPatch({
      serviceMode: null,
      asrProvider: null,
      customAsr: null,
      customAsrApiKey: null,
      customTranscription: null,
      refinerProvider: null,
      refinerModel: null,
      refinerProviderChain: null,
    });
  }, [applyPatch]);

  return {
    ready: result !== null,
    selection: result?.selection ?? null,
    defaultAsrProvider: result?.defaultAsrProvider,
    asrProfiles: result?.asrProfiles ?? [],
    refinerProfiles: result?.refinerProfiles ?? [],
    readiness: result?.readiness ?? null,
    customAsrApiKeyConfigured: result?.customAsrApiKeyConfigured ?? false,
    customTranscriptionModels: result?.customTranscriptionModels ?? [],
    saving,
    setServiceMode,
    setAsrProvider,
    setRefinerProvider,
    setRefinerFallbackProvider,
    saveCustomAsr,
    clearCustomAsrApiKey,
    resetToDefault,
    refresh,
  };
}
