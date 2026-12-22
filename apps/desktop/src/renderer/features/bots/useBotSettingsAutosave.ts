import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';

import {
  createBotSettingsAutosave,
  botSettingsSaveErrorKey,
  normalizeBotSettingsPayload,
  type BotAutosaveStatus,
  type BotAutosaveTrigger,
  type BotSettingsAutosaveHandle,
  type BotSettingsDraft,
  type BotSettingsPayload,
} from './botSettingsAutosave';

const SAVED_HOLD_MS = 1800;

export interface UseBotSettingsAutosaveOptions {
  draft: BotSettingsDraft;
  fallbackName: string;
  enabled: boolean;
  baseline: { current: BotSettingsPayload };
  commit: (payload: BotSettingsPayload, modelSelection?: boolean) => Promise<void>;
  textDelayMs?: number;
  instantDelayMs?: number;
}

export interface BotSettingsAutosaveController {
  status: BotAutosaveStatus;
  modelSelectionSaved: boolean;
  errorKey: string | null;
  onEdit: (trigger: BotAutosaveTrigger) => void;
  flush: () => Promise<void>;
  retry: () => Promise<void>;
  isDirty: () => boolean;
  hasPendingModelSelection: () => boolean;
  discard: () => void;
  composition: {
    onCompositionStart: () => void;
    onCompositionEnd: () => void;
  };
}

export function useBotSettingsAutosave(
  options: UseBotSettingsAutosaveOptions,
): BotSettingsAutosaveController {
  const { draft, fallbackName, enabled, commit, textDelayMs, instantDelayMs } = options;

  const payload = normalizeBotSettingsPayload(draft, fallbackName);
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const composingRef = useRef(false);
  const committablePayloadRef = useRef(payload);
  if (!composingRef.current) committablePayloadRef.current = payload;

  const baselineRef = options.baseline;
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const formOwner = useRef(getDataOwnerGeneration()).current;
  const intentOwnerRef = useRef(formOwner);
  const captureIntentOwner = useCallback(() => {
    if (!isDataOwnerIdCurrent(formOwner)) return false;
    intentOwnerRef.current = getDataOwnerGeneration();
    return true;
  }, [formOwner]);

  const [status, setStatus] = useState<BotAutosaveStatus>('idle');
  const [modelSelectionSaved, setModelSelectionSaved] = useState(false);
  const completedModelSelectionRef = useRef(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const handleStatus = useCallback((next: BotAutosaveStatus, error?: unknown) => {
    if (!mountedRef.current) return;
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
    setStatus(next);
    setModelSelectionSaved(next === 'saved' && completedModelSelectionRef.current);
    setErrorKey(next === 'error' ? botSettingsSaveErrorKey(error) : null);
    if (next !== 'saved') return;
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      if (mountedRef.current) {
        setStatus('idle');
        setModelSelectionSaved(false);
      }
    }, SAVED_HOLD_MS);
  }, []);

  const autosaveRef = useRef<BotSettingsAutosaveHandle | null>(null);
  if (autosaveRef.current === null) {
    autosaveRef.current = createBotSettingsAutosave({
      textDelayMs,
      instantDelayMs,
      readPayload: () => committablePayloadRef.current,
      readBaseline: () => baselineRef.current,
      commit: async (next, modelSelection) => {
        if (!enabledRef.current) return;
        const owner = intentOwnerRef.current;
        if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Settings owner changed');
        await commitRef.current(next, modelSelection);
        if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Settings owner changed');
        completedModelSelectionRef.current = modelSelection === true;
      },
      onStatusChange: handleStatus,
    });
  }
  const autosave = autosaveRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      autosave.flushDetached();
    };
  }, [autosave]);

  const onEdit = useCallback(
    (trigger: BotAutosaveTrigger) => {
      if (!enabledRef.current) return;
      if (trigger === 'text' && composingRef.current) return;
      if (!captureIntentOwner()) return;
      autosave.schedule(trigger);
    },
    [autosave, captureIntentOwner],
  );
  const composition = useMemo(
    () => ({
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd: () => {
        composingRef.current = false;
        committablePayloadRef.current = payloadRef.current;
        if (enabledRef.current && captureIntentOwner()) autosave.schedule('text');
      },
    }),
    [autosave, captureIntentOwner],
  );

  const flush = useCallback(() => {
    if (!enabledRef.current) return Promise.resolve();
    return autosave.flush();
  }, [autosave]);

  const retry = useCallback(() => {
    if (!enabledRef.current || !captureIntentOwner()) return Promise.resolve();
    return autosave.retry();
  }, [autosave, captureIntentOwner]);

  const isDirty = useCallback(() => enabledRef.current && autosave.isDirty(), [autosave]);

  const discard = useCallback(() => {
    autosave.discard();
    payloadRef.current = baselineRef.current;
    committablePayloadRef.current = baselineRef.current;
    handleStatus('idle');
  }, [autosave, baselineRef, handleStatus]);

  return { status, modelSelectionSaved, errorKey, onEdit, flush, retry, isDirty, discard, hasPendingModelSelection: autosave.hasPendingModelSelection, composition };
}
