import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DictationDictionaryLearningAction, SpeakerGateStrictness } from '@cindy/voice-input-core';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
  MAX_VOICE_INPUT_DICTIONARY_CSV_BYTES,
  MAX_VOICE_INPUT_DICTIONARY_ALIASES,
  MAX_VOICE_INPUT_DICTIONARY_CANDIDATES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRIES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS,
  MAX_VOICE_INPUT_REFINEMENT_INSTRUCTIONS_CHARS,
  buildVoiceInputDictionaryAliasHints,
  createManualVoiceInputDictionaryEntry,
  formatVoiceInputDictionary,
  getDefaultVoiceInputSettings,
  getNewAutomaticDictionaryEntries,
  getNewAutomaticDictionaryEntryTexts,
  mergeVoiceInputDictionaryCsvTerms,
  normalizeVoiceInputDictionaryEntryText,
  parseVoiceInputDictionaryCsv,
  type VoiceInputDataSnapshot,
  type VoiceInputDictionaryCandidate,
  type VoiceInputDictionaryEntry,
  type VoiceInputDictionaryEntrySource,
  type VoiceInputDictionaryLearningEvidence,
  type VoiceInputLanguage,
  type VoiceInputSettings,
  type VoiceInputSettingsPatch,
} from '../../shared/voiceInputData';
import type { VoiceInputShortcut } from '@/voice-input/shortcut';
import type { WakeWordSensitivity } from '../../shared/wakeWord';
import { noteVoiceInputUse } from '@/voice-input/WebMicAudioEngine';
import { findComposerVoiceInputConflict } from '@/voice-input/composerVoiceInputConflict';
import { getComposerSendShortcutPreference } from './useComposerSendShortcutPreference';

export {
  DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
  MAX_VOICE_INPUT_DICTIONARY_CSV_BYTES,
  MAX_VOICE_INPUT_DICTIONARY_ALIASES,
  MAX_VOICE_INPUT_DICTIONARY_CANDIDATES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRIES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS,
  MAX_VOICE_INPUT_REFINEMENT_INSTRUCTIONS_CHARS,
  buildVoiceInputDictionaryAliasHints,
  createManualVoiceInputDictionaryEntry,
  formatVoiceInputDictionary,
  getNewAutomaticDictionaryEntries,
  getNewAutomaticDictionaryEntryTexts,
  mergeVoiceInputDictionaryCsvTerms,
  normalizeVoiceInputDictionaryEntryText,
  parseVoiceInputDictionaryCsv,
};
export type {
  VoiceInputDictionaryCandidate,
  VoiceInputDictionaryEntry,
  VoiceInputDictionaryEntrySource,
  VoiceInputDictionaryLearningEvidence,
  VoiceInputLanguage,
  VoiceInputSettings,
};

const LEGACY_SETTINGS_STORAGE_KEY = 'voiceInput.settings.v1';
const LEGACY_HISTORY_STORAGE_KEY = 'voiceInput.history.v1';
const log = createLogger('voice-input-settings');

export function migrateLegacyVoiceInputRendererStorage(): void {
  try {
    const settingsRaw = localStorage.getItem(LEGACY_SETTINGS_STORAGE_KEY);
    const historyRaw = localStorage.getItem(LEGACY_HISTORY_STORAGE_KEY);
    if (!settingsRaw && !historyRaw) return;
    window.electronAPI.voiceInput.migrateLegacyRendererData({ settingsRaw, historyRaw });
    localStorage.removeItem(LEGACY_SETTINGS_STORAGE_KEY);
    localStorage.removeItem(LEGACY_HISTORY_STORAGE_KEY);
  } catch (error) {
    log.warn('legacy renderer voice-input data migration failed:', error instanceof Error ? error.message : String(error));
  }
}

export function getVoiceInputSettings(): VoiceInputSettings {
  try {
    return window.electronAPI.voiceInput.getDataSnapshot().settings;
  } catch {
    try {
      return getDefaultVoiceInputSettings(
        window.electronAPI?.platform,
        undefined,
        window.electronAPI?.platform === 'linux'
          ? { linuxX11Supported: window.electronAPI?.voiceInput?.supportsGlobalShortcut === true }
          : undefined,
      );
    } catch {
      return getDefaultVoiceInputSettings();
    }
  }
}

export async function recordVoiceInputDictionaryLearningActions(
  actions: DictationDictionaryLearningAction[],
): Promise<void> {
  if (actions.length === 0) return;
  try {
    await window.electronAPI.voiceInput.recordDictionaryLearningActions(actions);
  } catch (error) {
    log.warn('dictionary learning actions failed:', error instanceof Error ? error.message : String(error));
  }
}

export function deleteVoiceInputDictionaryEntries(entryIds: string[]): void {
  if (entryIds.length === 0) return;
  void window.electronAPI.voiceInput.deleteDictionaryEntries(entryIds).catch((error) => {
    log.warn('voice input dictionary delete failed:', error instanceof Error ? error.message : String(error));
  });
}

export async function adviseAndRecordVoiceInputDictionaryLearning(
  evidence: VoiceInputDictionaryLearningEvidence,
): Promise<void> {
  const current = getVoiceInputSettings();
  if (!current.refinementEnabled || !current.autoDictionaryEnabled) return;
  try {
    const result = await window.electronAPI.voiceInput.adviseDictionaryLearning({
      ...evidence,
      debug: import.meta.env.DEV,
    });
    if (!result.ok) {
      log.warn('dictionary learning advisor failed:', result.error);
      return;
    }
    if (result.actions.length > 0) {
      log.debug('dictionary learning actions applied:', result.actions.length);
    }
  } catch (error) {
    log.warn('dictionary learning advisor failed:', error instanceof Error ? error.message : String(error));
  }
}

export function subscribeVoiceInputSettings(
  callback: (settings: VoiceInputSettings) => void,
): () => void {
  let fastActivationEnabled = getVoiceInputSettings().fastActivationEnabled;
  let subscribe: typeof window.electronAPI.voiceInput.onDataChanged | undefined;
  try {
    subscribe = window.electronAPI?.voiceInput?.onDataChanged;
  } catch {
    return () => {};
  }
  if (!subscribe) return () => {};
  return subscribe((snapshot: VoiceInputDataSnapshot) => {
    if (!fastActivationEnabled && snapshot.settings.fastActivationEnabled) noteVoiceInputUse();
    fastActivationEnabled = snapshot.settings.fastActivationEnabled;
    callback(snapshot.settings);
  });
}

export type VoiceInputShortcutUpdateResult =
  | {
    ok: true;
    settings: VoiceInputSettings;
    pendingInputMonitoring?: boolean;
  }
  | {
    ok: false;
    error: string;
    errorCode?: VoiceInputGlobalErrorCode;
    conflict?: 'composer-voice-input';
  };

export async function suspendVoiceInputGlobalShortcut(): Promise<{ ok: boolean; error?: string }> {
  return syncVoiceInputGlobalShortcut(null, { suspend: true });
}

const FAILED_SHORTCUT_RETRY_MS = 10 * 60_000;
let lastShortcutSync: { key: string; ok: boolean; at: number } | null = null;

function ensureVoiceInputGlobalShortcut(shortcut: VoiceInputShortcut | null): void {
  const last = lastShortcutSync;
  if (last?.key === serializeVoiceInputShortcut(shortcut)
    && (last.ok || Date.now() - last.at < FAILED_SHORTCUT_RETRY_MS)) return;
  void syncVoiceInputGlobalShortcut(shortcut);
}

export async function syncVoiceInputGlobalShortcut(
  shortcut: VoiceInputShortcut | null,
  options?: { suspend?: true },
): Promise<{ ok: boolean; error?: string; errorCode?: VoiceInputGlobalErrorCode }> {
  const attempt = options?.suspend ? null : { key: serializeVoiceInputShortcut(shortcut), ok: true, at: Date.now() };
  lastShortcutSync = attempt;
  const result = await requestVoiceInputGlobalShortcut(shortcut, options);
  if (attempt) attempt.ok = result.ok;
  return result;
}

async function requestVoiceInputGlobalShortcut(
  shortcut: VoiceInputShortcut | null,
  options?: { suspend?: true },
): Promise<{ ok: boolean; error?: string; errorCode?: VoiceInputGlobalErrorCode }> {
  let setGlobalShortcut: typeof window.electronAPI.voiceInput.setGlobalShortcut | undefined;
  try {
    if (shortcut && window.electronAPI?.platform === 'linux' && window.electronAPI.voiceInput?.supportsGlobalShortcut === false) {
      return { ok: true };
    }
    setGlobalShortcut = window.electronAPI?.voiceInput?.setGlobalShortcut;
  } catch {
    return { ok: false, error: 'Voice input bridge unavailable' };
  }
  if (!setGlobalShortcut) {
    return { ok: false, error: 'Voice input bridge unavailable' };
  }
  try {
    const result = await setGlobalShortcut(shortcut, options);
    if (!result.ok) {
      log.warn('global voice input shortcut sync failed:', result.error);
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('global voice input shortcut sync failed:', message);
    return { ok: false, error: message };
  }
}

export function useVoiceInputSettings(): {
  settings: VoiceInputSettings;
  setLanguage: (language: VoiceInputLanguage) => void;
  setMicrophoneDeviceId: (deviceId: string | null) => void;
  setMuteSystemAudio: (enabled: boolean) => void;
  setPlayInteractionSound: (enabled: boolean) => void;
  setFastActivationEnabled: (enabled: boolean) => void;
  setComposerLongPressEnabled: (enabled: boolean) => void;
  resetComposerLongPressEnabled: () => Promise<boolean>;
  setRefinementEnabled: (enabled: boolean) => void;
  setRefinementInstructions: (instructions: string) => Promise<boolean>;
  setAutoDictionaryEnabled: (enabled: boolean) => void;
  setDictionarySyncEnabled: (enabled: boolean) => void;
  resetDictionarySyncEnabled: () => Promise<boolean>;
  setSpeakerFilterEnabled: (enabled: boolean) => void;
  setOfflineAsrEnabled: (enabled: boolean) => void;
  setOfflineAsrAlwaysLocal: (enabled: boolean) => void;
  setWakeWordEnabled: (enabled: boolean) => void;
  setWakeWordContinuousMode: (enabled: boolean) => void;
  setWakeWordSensitivity: (sensitivity: WakeWordSensitivity) => void;
  setWakeWordPhrase: (botId: string, phrase: string | null) => void;
  setSpeakerFilterStrictness: (strictness: SpeakerGateStrictness) => void;
  resetSpeakerFilterStrictness: () => Promise<boolean>;
  addDictionaryEntry: (text: string) => Promise<boolean>;
  importDictionaryEntries: (texts: string[]) => Promise<boolean>;
  promoteDictionaryCandidate: (text: string) => Promise<boolean>;
  deleteDictionaryCandidate: (text: string) => Promise<boolean>;
  renameDictionaryEntry: (entryId: string, text: string) => Promise<boolean>;
  editDictionaryEntry: (entryId: string, text: string, aliases: string[]) => Promise<boolean>;
  deleteDictionaryEntry: (entryId: string) => Promise<boolean>;
  recordDictionaryLearningActions: (actions: DictationDictionaryLearningAction[]) => void;
  setShortcut: (shortcut: VoiceInputShortcut | null) => Promise<VoiceInputShortcutUpdateResult>;
} {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<VoiceInputSettings>(getVoiceInputSettings);

  const updateSettings = useCallback((patch: VoiceInputSettingsPatch): Promise<boolean> => {
    const previousShortcut = getVoiceInputSettings().shortcut;
    return window.electronAPI.voiceInput
      .updateSettings(patch)
      .then((next) => {
        setSettings(next);
        if (!areVoiceInputShortcutsEqual(previousShortcut, next.shortcut)) {
          void syncVoiceInputGlobalShortcut(next.shortcut);
        }
        return true;
      })
      .catch((error) => {
        log.warn('voice input settings update failed:', error instanceof Error ? error.message : String(error));
        toast.error(formatVoiceInputPersistenceError(t, error));
        return false;
      });
  }, [t]);

  const setLanguage = useCallback(
    (language: VoiceInputLanguage) => {
      void updateSettings({ language });
    },
    [updateSettings],
  );

  const setMicrophoneDeviceId = useCallback(
    (microphoneDeviceId: string | null) => {
      void updateSettings({ microphoneDeviceId });
    },
    [updateSettings],
  );

  const setMuteSystemAudio = useCallback(
    (muteSystemAudio: boolean) => {
      void updateSettings({ muteSystemAudio });
    },
    [updateSettings],
  );

  const setPlayInteractionSound = useCallback(
    (playInteractionSound: boolean) => {
      void updateSettings({ playInteractionSound });
    },
    [updateSettings],
  );

  const setFastActivationEnabled = useCallback(
    (fastActivationEnabled: boolean) => {
      void updateSettings({ fastActivationEnabled });
    },
    [updateSettings],
  );

  const setComposerLongPressEnabled = useCallback(
    (composerLongPressEnabled: boolean) => {
      void updateSettings({ composerLongPressEnabled });
    },
    [updateSettings],
  );

  const setRefinementEnabled = useCallback(
    (refinementEnabled: boolean) => {
      void updateSettings({ refinementEnabled });
    },
    [updateSettings],
  );

  const setRefinementInstructions = useCallback(
    (refinementInstructions: string) => updateSettings({ refinementInstructions }),
    [updateSettings],
  );

  const setAutoDictionaryEnabled = useCallback(
    (autoDictionaryEnabled: boolean) => {
      void updateSettings({ autoDictionaryEnabled });
    },
    [updateSettings],
  );

  const setDictionarySyncEnabled = useCallback(
    (dictionarySyncEnabled: boolean) => {
      void updateSettings({ dictionarySyncEnabled });
    },
    [updateSettings],
  );

  const runOverrideReset = useCallback(
    (patch: VoiceInputSettingsPatch): Promise<boolean> =>
      window.electronAPI.voiceInput
        .updateSettings(patch)
        .then((next) => {
          setSettings(next);
          return true;
        })
        .catch((error) => {
          log.warn(
            'voice input settings restore default failed:',
            error instanceof Error ? error.message : String(error),
          );
          toast.error(formatVoiceInputPersistenceError(t, error));
          return false;
        }),
    [t],
  );

  const resetComposerLongPressEnabled = useCallback(
    () => runOverrideReset({ composerLongPressEnabled: null }),
    [runOverrideReset],
  );

  const resetDictionarySyncEnabled = useCallback(
    () => runOverrideReset({ dictionarySyncEnabled: null }),
    [runOverrideReset],
  );

  const setSpeakerFilterEnabled = useCallback(
    (speakerFilterEnabled: boolean) => {
      void updateSettings({ speakerFilterEnabled });
    },
    [updateSettings],
  );

  const setOfflineAsrEnabled = useCallback(
    (offlineAsrEnabled: boolean) => {
      void updateSettings({ offlineAsrEnabled });
    },
    [updateSettings],
  );

  const setOfflineAsrAlwaysLocal = useCallback(
    (offlineAsrAlwaysLocal: boolean) => {
      void updateSettings({ offlineAsrAlwaysLocal });
    },
    [updateSettings],
  );

  const setWakeWordEnabled = useCallback(
    (wakeWordEnabled: boolean) => updateSettings({ wakeWordEnabled }),
    [updateSettings],
  );

  const setWakeWordContinuousMode = useCallback(
    (wakeWordContinuousMode: boolean) => updateSettings({ wakeWordContinuousMode }),
    [updateSettings],
  );

  const setWakeWordSensitivity = useCallback(
    (wakeWordSensitivity: WakeWordSensitivity) => updateSettings({ wakeWordSensitivity }),
    [updateSettings],
  );

  const setWakeWordPhrase = useCallback(
    (botId: string, phrase: string | null) => {
      updateSettings({ wakeWordPhrasePatch: { botId, phrase } });
    },
    [updateSettings],
  );

  const setSpeakerFilterStrictness = useCallback(
    (speakerFilterStrictness: SpeakerGateStrictness) => {
      void updateSettings({ speakerFilterStrictness });
    },
    [updateSettings],
  );

  const resetSpeakerFilterStrictness = useCallback(
    () => runOverrideReset({ speakerFilterStrictness: null }),
    [runOverrideReset],
  );

  const runDictionaryMutation = useCallback(
    (mutate: () => Promise<unknown>): Promise<boolean> =>
      mutate()
        .then((next) => {
          setSettings(next as VoiceInputSettings);
          return true;
        })
        .catch((error) => {
          log.warn('voice input dictionary update failed:', error instanceof Error ? error.message : String(error));
          toast.error(formatVoiceInputPersistenceError(t, error));
          return false;
        }),
    [t],
  );

  const addDictionaryEntry = useCallback(
    (text: string) => runDictionaryMutation(() => window.electronAPI.voiceInput.addDictionaryEntry(text)),
    [runDictionaryMutation],
  );

  const importDictionaryEntries = useCallback(
    (texts: string[]) =>
      runDictionaryMutation(() => window.electronAPI.voiceInput.importDictionaryEntries(texts)),
    [runDictionaryMutation],
  );

  const promoteDictionaryCandidate = useCallback(
    (text: string) =>
      runDictionaryMutation(() => window.electronAPI.voiceInput.promoteDictionaryCandidate(text)),
    [runDictionaryMutation],
  );

  const deleteDictionaryCandidate = useCallback(
    (text: string) =>
      runDictionaryMutation(() => window.electronAPI.voiceInput.deleteDictionaryCandidate(text)),
    [runDictionaryMutation],
  );

  const renameDictionaryEntry = useCallback(
    (entryId: string, text: string) =>
      runDictionaryMutation(() => window.electronAPI.voiceInput.renameDictionaryEntry(entryId, text)),
    [runDictionaryMutation],
  );

  const editDictionaryEntry = useCallback(
    (entryId: string, text: string, aliases: string[]) =>
      runDictionaryMutation(() =>
        window.electronAPI.voiceInput.editDictionaryEntry(entryId, text, aliases),
      ),
    [runDictionaryMutation],
  );

  const deleteDictionaryEntry = useCallback(
    (entryId: string) =>
      runDictionaryMutation(() => window.electronAPI.voiceInput.deleteDictionaryEntries([entryId])),
    [runDictionaryMutation],
  );

  const recordDictionaryLearningActions = useCallback((actions: DictationDictionaryLearningAction[]) => {
    void recordVoiceInputDictionaryLearningActions(actions);
  }, []);

  const setShortcut = useCallback(
    async (shortcut: VoiceInputShortcut | null): Promise<VoiceInputShortcutUpdateResult> => {
      if (
        findComposerVoiceInputConflict(
          getComposerSendShortcutPreference(),
          shortcut,
          window.electronAPI?.platform,
        )
      ) {
        return {
          ok: false,
          conflict: 'composer-voice-input',
          error: 'Voice Input shortcut conflicts with the Composer send shortcut',
        };
      }

      try {
        const result = await window.electronAPI.voiceInput.updateShortcutSetting(shortcut);
        if (!result.ok) log.warn('voice input shortcut setting update failed:', result.error);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn('voice input shortcut setting update failed:', message);
        return { ok: false, error: message };
      }
    },
    [],
  );

  const shortcutKey = serializeVoiceInputShortcut(settings.shortcut);
  const shortcutRef = useRef(settings.shortcut);
  shortcutRef.current = settings.shortcut;
  useEffect(() => {
    ensureVoiceInputGlobalShortcut(shortcutRef.current);
  }, [shortcutKey]);

  useEffect(() => subscribeVoiceInputSettings(setSettings), []);

  return {
    settings,
    setLanguage,
    setMicrophoneDeviceId,
    setMuteSystemAudio,
    setPlayInteractionSound,
    setFastActivationEnabled,
    setComposerLongPressEnabled,
    resetComposerLongPressEnabled,
    setRefinementEnabled,
    setRefinementInstructions,
    setAutoDictionaryEnabled,
    setDictionarySyncEnabled,
    resetDictionarySyncEnabled,
    setSpeakerFilterEnabled,
    setOfflineAsrEnabled,
    setOfflineAsrAlwaysLocal,
    setWakeWordEnabled,
    setWakeWordContinuousMode,
    setWakeWordSensitivity,
    setWakeWordPhrase,
    setSpeakerFilterStrictness,
    resetSpeakerFilterStrictness,
    addDictionaryEntry,
    importDictionaryEntries,
    promoteDictionaryCandidate,
    deleteDictionaryCandidate,
    renameDictionaryEntry,
    editDictionaryEntry,
    deleteDictionaryEntry,
    recordDictionaryLearningActions,
    setShortcut,
  };
}

function formatVoiceInputPersistenceError(
  t: (key: string, options?: Record<string, unknown>) => string,
  error: unknown,
): string {
  const message =
    extractIpcError(error)?.message ?? (error instanceof Error ? error.message : String(error));
  return t('settings.voiceInput.saveFailed', { message });
}

function serializeVoiceInputShortcut(shortcut: VoiceInputShortcut | null): string {
  if (!shortcut) return '';
  const { modifiers } = shortcut;
  return [
    shortcut.trigger ?? '',
    shortcut.code,
    shortcut.key,
    modifiers.meta ? '1' : '0',
    modifiers.ctrl ? '1' : '0',
    modifiers.alt ? '1' : '0',
    modifiers.shift ? '1' : '0',
    modifiers.fn ? '1' : '0',
  ].join('|');
}

function areVoiceInputShortcutsEqual(
  lhs: VoiceInputShortcut | null,
  rhs: VoiceInputShortcut | null,
): boolean {
  return serializeVoiceInputShortcut(lhs) === serializeVoiceInputShortcut(rhs);
}
