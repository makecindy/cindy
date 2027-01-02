import { ipcRenderer } from 'electron';

import { createIpcFanOut } from './ipcFanOut';
import { createMicrophonePermissionSnapshot } from './microphonePermissionSnapshot';
import { createVoiceInputDataSnapshot } from './voiceInputDataSnapshot';
import { isIpcErrorCode, type IpcErrorCode } from '../shared/ipc-errors';
import type { VoiceInputAsrMode, VoiceInputProviderKind } from '../shared/voiceInputAsrProfiles';
import {
  VOICE_INPUT_TEST_CONNECTION_CHANNEL,
  type VoiceInputConnectionTestResult,
} from '../shared/voiceInputConnectionTest';
import {
  readVoiceGlobalShortcutSupportedFromArgv,
  type VoiceInputDataSnapshot,
  type VoiceInputSyncErrorResult,
} from '../shared/voiceInputData';
import { VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL } from '../shared/voiceInputDictionaryLearning';
import { VOICE_INPUT_POWER_STATE_CHANNEL } from '../shared/voiceInputPowerIpc';
import type {
  VoiceInputRefinerProviderKind,
  VoiceInputRefinerTransport,
} from '../shared/voiceInputRefinerProfiles';
import { VOICE_LOCAL_ASR_CHANNELS, type VoiceLocalAsrStatus } from '../shared/voiceLocalAsr';
import {
  VOICE_SPEAKER_FILTER_CHANNELS,
  type VoiceSpeakerEnrollResult,
  type VoiceSpeakerFilterStatus,
} from '../shared/voiceSpeakerFilter';

function throwVoiceInputSyncError(result: unknown): void {
  if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== false) return;
  const candidate = result as Partial<VoiceInputSyncErrorResult>;
  if (!isIpcErrorCode(candidate.code)) return;
  const error = new Error(
    `[${candidate.code}] ${candidate.message ?? 'voice input data operation failed'}`,
  );
  (error as { code?: IpcErrorCode }).code = candidate.code;
  throw error;
}

type VoiceInputShortcutWire = {
  trigger?: 'keyboard' | 'modifier';
  code: string;
  key: string;
  modifiers: {
    meta: boolean;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    fn: boolean;
  };
};
type VoiceInputGlobalResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      errorCode?:
        | 'empty'
        | 'unavailable'
        | 'unconfirmed'
        | 'permission'
        | 'appNotAllowed'
        | 'copiedToClipboard'
        | 'failed'
        | 'superseded';
    };
type VoiceInputSettingsUpdateResult =
  | {
      ok: true;
      settings: import('../shared/voiceInputData').VoiceInputSettings;
      pendingInputMonitoring?: boolean;
    }
  | {
      ok: false;
      error: string;
      errorCode?: 'empty' | 'unavailable' | 'unconfirmed' | 'permission' | 'failed' | 'superseded';
    };
type VoiceInputReadinessWire = {
  ok: boolean;
  serviceMode: 'cindy' | 'byok';
  provider: VoiceInputProviderKind;
  providerModel: string;
  auth: 'api-key' | 'codex' | 'local';
  settingsTab: 'api-keys' | 'connections' | 'providers';
  error?: string;
  authErrorReason?: string;
  failureReason?:
    | 'custom-asr-config-missing'
    | 'custom-asr-key-missing'
    | 'custom-asr-provider-unavailable'
    | 'codex-realtime-unsupported'
    | 'local-asr-model-unavailable';
};
type VoiceInputModelSelectionWire = {
  serviceMode: 'cindy' | 'byok';
  serviceModeConfigured: boolean;
  asrProvider: VoiceInputProviderKind;
  refinerProvider: VoiceInputRefinerProviderKind;
  refinerModel?: string;
  asrProviderChain: VoiceInputProviderKind[];
  asrProviderChainSource: 'default' | 'configured';
  customAsr?: {
    protocol: 'openai-realtime' | 'qwen-realtime' | 'openai-http-batch';
    websocketUrl: string;
    model: string;
    providerId?: string;
  };
  refinerProviderChain: VoiceInputRefinerProviderKind[];
  refinerProviderChainSource: 'default' | 'configured';
  configPath: string;
};
type VoiceInputCustomAsrReusableProviderWire = {
  id: string;
  name: string;
  baseUrl: string;
  authMethod: 'apiKey' | 'none';
  credentialConfigured: boolean;
  supported: boolean;
  unsupportedReason?: 'missing-credential' | 'invalid-url' | 'disabled';
};
type VoiceInputModelSelectionResultWire = {
  selection: VoiceInputModelSelectionWire;
  defaultAsrProvider?: VoiceInputProviderKind;
  asrProfiles: Array<{
    id: VoiceInputProviderKind;
    model: string;
    displayName?: string;
    source?: 'cindy' | 'byok' | 'local';
    mode: VoiceInputAsrMode;
    auth: 'api-key' | 'codex' | 'local';
    pricing?: { unit: 'audio-second'; usd: number } | { unit: 'audio-minute'; usd: number };
  }>;
  refinerProfiles: Array<{
    id: VoiceInputRefinerProviderKind;
    model: string;
    transport: VoiceInputRefinerTransport;
    auth: 'api-key' | 'codex';
  }>;
  readiness: VoiceInputReadinessWire;
  customAsrApiKeyConfigured: boolean;
  customAsrReusableProviders?: VoiceInputCustomAsrReusableProviderWire[];
};
type VoiceInputModelSelectionPatchWire = {
  serviceMode?: 'cindy' | 'byok' | null;
  asrProvider?: string | null;
  refinerProvider?: string | null;
  refinerModel?: string | null;
  customAsr?: {
    protocol: 'openai-realtime' | 'qwen-realtime' | 'openai-http-batch';
    websocketUrl: string;
    model: string;
    providerId?: string;
  } | null;
  customAsrApiKey?: string | null;
  refinerProviderChain?: string[] | null;
};

const VOICE_INPUT_QUIT_FLUSH_CHANNEL = 'voice-input:flush-pending-settings';
const pendingSettingsFlushListeners = new Set<() => Promise<unknown> | void>();
let pendingSettingsFlushRegistered = false;

function ensurePendingSettingsFlushListener(): void {
  if (pendingSettingsFlushRegistered) return;
  pendingSettingsFlushRegistered = true;
  ipcRenderer.on(VOICE_INPUT_QUIT_FLUSH_CHANNEL, (event) => {
    const port = event.ports[0];
    const tasks = [...pendingSettingsFlushListeners].map((listener) => {
      try {
        return Promise.resolve(listener());
      } catch {
        return Promise.resolve();
      }
    });
    void Promise.allSettled(tasks).finally(() => {
      try {
        port?.postMessage('done');
      } finally {
        port?.close();
      }
    });
  });
}

export function createVoiceInputBridge() {
  ensurePendingSettingsFlushListener();
  const readMicrophonePermissionSnapshot = createMicrophonePermissionSnapshot();
  const voiceInputDataSnapshot = createVoiceInputDataSnapshot();
  const fanOutVoiceInputEvent = createIpcFanOut('voice-input:event');
  const fanOutVoiceInputGlobalShortcutTrigger = createIpcFanOut(
    'voice-input:global-shortcut-trigger',
  );
  const fanOutVoiceInputGlobalOverlayCommand = createIpcFanOut('voice-input:global-overlay-command');
  const fanOutVoiceInputDictionaryLearningEvidence = createIpcFanOut(
    VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL,
  );
  const fanOutVoiceInputDataChanged = createIpcFanOut('voice-input:data-changed');
  const fanOutVoiceSpeakerStatusChanged = createIpcFanOut(VOICE_SPEAKER_FILTER_CHANNELS.statusChanged);
  const fanOutVoiceLocalAsrStatusChanged = createIpcFanOut(VOICE_LOCAL_ASR_CHANNELS.statusChanged);
  const fanOutVoiceInputPowerStateChange = createIpcFanOut(VOICE_INPUT_POWER_STATE_CHANNEL);
  const fanOutVoiceInputModifierShortcutKeys = createIpcFanOut('voice-input:modifier-shortcut-keys');
  const fanOutVoiceInputShortcutRecoveryFailed = createIpcFanOut(
    'voice-input:shortcut-recovery-failed',
  );
  return {
    supportsGlobalShortcut: readVoiceGlobalShortcutSupportedFromArgv(
      process.argv,
      process.platform,
    ),
    prewarm: (payload?: {
      sourceLanguage?: string;
      refinementEnabled?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:prewarm', payload),
    prewarmOnPress: (payload?: {
      sourceLanguage?: string;
      refinementEnabled?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:press-prewarm', payload),
    discardPressPrewarm: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:discard-press-prewarm'),
    getBenchmarkFixtureAudio: (): Promise<
      { ok: true; path: string; wav: ArrayBuffer } | { ok: false }
    > => ipcRenderer.invoke('voice-input:benchmark-fixture-audio'),
    getMicrophonePermissionCached: readMicrophonePermissionSnapshot,
    getSystemPermissionsCached: (): {
      microphone: { ok: true; status: string } | { ok: false; status: string; error: string };
      inputMonitoring: { ok: true; status: string } | { ok: false; status: string; error: string };
      accessibility: { ok: true; status: string } | { ok: false; status: string; error: string };
    } => ipcRenderer.sendSync('voice-input:get-system-permissions-cached'),
    requestMicrophonePermission: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:request-microphone-permission'),
    setDictationCapture: (payload: { captureId: string; active: boolean }): Promise<void> =>
      ipcRenderer.invoke('voice-input:set-dictation-capture', payload),
    setRendererMicrophonePermissionVerified: (verified: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:set-renderer-microphone-permission-verified', verified),
    getSystemPermissions: (): Promise<{
      microphone: { ok: true; status: string } | { ok: false; status: string; error: string };
      inputMonitoring: { ok: true; status: string } | { ok: false; status: string; error: string };
      accessibility: { ok: true; status: string } | { ok: false; status: string; error: string };
    }> => ipcRenderer.invoke('voice-input:get-system-permissions'),
    openMicrophoneSettings: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:open-microphone-settings'),
    openInputMonitoringSettings: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:open-input-monitoring-settings'),
    requestInputMonitoringPermission: (): Promise<{ ok: true; status: string }> =>
      ipcRenderer.invoke('voice-input:request-input-monitoring-permission'),
    muteSystemAudio: (payload?: { recordingId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined ? ipcRenderer.invoke('voice-input:mute-system-audio')
        : ipcRenderer.invoke('voice-input:mute-system-audio', payload),
    restoreSystemAudio: (payload?: { recordingId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined ? ipcRenderer.invoke('voice-input:restore-system-audio')
        : ipcRenderer.invoke('voice-input:restore-system-audio', payload),
    testConnection: (): Promise<VoiceInputConnectionTestResult> =>
      ipcRenderer.invoke(VOICE_INPUT_TEST_CONNECTION_CHANNEL),
    getReadiness: (): Promise<VoiceInputReadinessWire> =>
      ipcRenderer.invoke('voice-input:get-readiness'),
    getReadinessCached: (): VoiceInputReadinessWire | null =>
      ipcRenderer.sendSync('voice-input:get-readiness-cached'),
    getModelSelection: (): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:get'),
    setModelSelection: (
      patch: VoiceInputModelSelectionPatchWire,
    ): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:set', patch),
    reloadModelSelection: (): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:reload'),
    openSettings: (tab: 'voice-input' | 'providers'): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:open-settings', tab),
    start: (params?: {
      recordingId?: string;
      sourceLanguage?: string;
      refinementEnabled?: boolean;
      refinementCacheScope?: string;
      refinementContext?: {
        uiLanguage?: string;
        sourceLanguage?: string;
        userRefinementInstructions?: string;
        userDictionary?: string;
        voiceInputHistory?: string;
        selectionBefore?: string;
        selectedText?: string;
        selectionAfter?: string;
        replyToMessage?: string;
      };
    }): Promise<
      { ok: true; runId: string } | { ok: false; error: string; authErrorReason?: string }
    > => ipcRenderer.invoke('voice-input:start', params),
    appendAudio: (chunk: { pcm16k: ArrayBuffer; trace?: unknown }): void =>
      ipcRenderer.send('voice-input:audio', chunk),
    drainAudioQueue: (): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:audio-drain'),
    stop: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:stop'),
    cancel: (params?: { runId?: string }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:cancel', params),
    onEvent: fanOutVoiceInputEvent,
    getDataSnapshot: voiceInputDataSnapshot.read,
    migrateLegacyRendererData: (payload: {
      settingsRaw?: string | null;
      historyRaw?: string | null;
    }): unknown => {
      const result = ipcRenderer.sendSync('voice-input:data:migrate-legacy', payload);
      throwVoiceInputSyncError(result);
      voiceInputDataSnapshot.replace(result as VoiceInputDataSnapshot);
      return result;
    },
    updateSettings: (patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:settings:update', patch),
    updateShortcutSetting: (
      shortcut: VoiceInputShortcutWire | null,
    ): Promise<VoiceInputSettingsUpdateResult> =>
      ipcRenderer.invoke('voice-input:settings:update-shortcut', shortcut),
    deleteDictionaryEntries: (entryIds: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:delete-entries', entryIds),
    addDictionaryEntry: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:add-entry', text),
    importDictionaryEntries: (texts: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:import-entries', texts),
    promoteDictionaryCandidate: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:promote-candidate', text),
    deleteDictionaryCandidate: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:delete-candidate', text),
    renameDictionaryEntry: (entryId: string, text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:rename-entry', { entryId, text }),
    editDictionaryEntry: (entryId: string, text: string, aliases: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:edit-entry', { entryId, text, aliases }),
    recordDictionaryLearningActions: (actions: unknown[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary-learning:record-actions', actions),
    getHistory: (limit?: number): unknown => {
      const result = ipcRenderer.sendSync('voice-input:history:get', limit);
      throwVoiceInputSyncError(result);
      return result;
    },
    getHistoryForRefinement: (): unknown => {
      const result = ipcRenderer.sendSync('voice-input:history:get-for-refinement');
      throwVoiceInputSyncError(result);
      return result;
    },
    recordHistory: (text: string): string | null => {
      const result = ipcRenderer.sendSync('voice-input:history:record', text);
      throwVoiceInputSyncError(result);
      return result as string | null;
    },
    updateHistoryEntry: (id: string, text: string, rawText?: string): void => {
      const result = ipcRenderer.sendSync('voice-input:history:update', { id, text, rawText });
      throwVoiceInputSyncError(result);
    },
    deleteHistoryEntry: (id: string): void => {
      const result = ipcRenderer.sendSync('voice-input:history:delete', id);
      throwVoiceInputSyncError(result);
    },
    onDataChanged: fanOutVoiceInputDataChanged,
    onFlushPendingSettings: (listener: () => Promise<unknown> | void): (() => void) => {
      ensurePendingSettingsFlushListener();
      pendingSettingsFlushListeners.add(listener);
      return () => {
        pendingSettingsFlushListeners.delete(listener);
      };
    },
    speakerFilter: {
      getStatus: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.getStatus),
      downloadModels: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.downloadModels),
      cancelDownload: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.cancelDownload),
      enroll: (clips: ArrayBuffer[]): Promise<VoiceSpeakerEnrollResult> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.enroll, { clips }),
      deleteProfile: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.deleteProfile),
      onStatusChanged: fanOutVoiceSpeakerStatusChanged,
    },
    localAsr: {
      getStatus: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.getStatus),
      downloadModel: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.downloadModel),
      cancelDownload: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.cancelDownload),
      onStatusChanged: fanOutVoiceLocalAsrStatusChanged,
    },
    setGlobalShortcut: (
      shortcut: VoiceInputShortcutWire | null,
      options?: { suspend?: true },
    ): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-shortcut:set', shortcut, options),
    startModifierShortcutRecording: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:modifier-shortcut-recording:start'),
    stopModifierShortcutRecording: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:modifier-shortcut-recording:stop'),
    onModifierShortcutKeys: fanOutVoiceInputModifierShortcutKeys,
    onShortcutRecoveryFailed: fanOutVoiceInputShortcutRecoveryFailed,
    consumeShortcutRecoveryFailure: () =>
      ipcRenderer.invoke('voice-input:consume-shortcut-recovery-failure'),
    onGlobalShortcutTrigger: fanOutVoiceInputGlobalShortcutTrigger,
    claimGlobalShortcutTrigger: (id: string): void =>
      ipcRenderer.send('voice-input:global-shortcut-claim', { id }),
    onGlobalOverlayCommand: fanOutVoiceInputGlobalOverlayCommand,
    adviseDictionaryLearning: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary-learning:advise', payload),
    onDictionaryLearningEvidence: fanOutVoiceInputDictionaryLearningEvidence,
    onPowerStateChange: fanOutVoiceInputPowerStateChange,
    notifyGlobalOverlayReady: (): void => ipcRenderer.send('voice-input:global-overlay-ready'),
    pasteIntoFocusedTarget: (
      text: string,
      rawTranscriptText?: string,
    ): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-paste', { text, rawTranscriptText }),
    restoreGlobalPasteTargetFocus: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-restore-target-focus'),
    closeGlobalOverlay: (
      options?: { preservePasteTarget?: boolean; restorePasteTarget?: boolean },
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-close', options),
    showGlobalOverlay: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-overlay-show-passive'),
    beginGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-start'),
    moveGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-move'),
    endGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-end'),
    resetGlobalOverlayPosition: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-position-reset'),
    openAccessibilitySettings: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:open-accessibility-settings'),
    showDictionaryToast: (payload: {
      entryId?: string;
      term?: string;
      entries?: Array<{ entryId: string; term: string }>;
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-show', payload),
    closeDictionaryToast: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-close'),
  };
}
