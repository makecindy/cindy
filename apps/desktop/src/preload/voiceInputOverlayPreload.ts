/** 全局语音输入浮窗与词典学习 toast 专用 preload：只暴露语音浮窗、外观、本地主题与 Codex 恢复链路。 */

import { contextBridge, ipcRenderer } from 'electron';

import { createAppearanceSnapshotBridge } from './appearanceSnapshot';
import { createMicrophonePermissionSnapshot } from './microphonePermissionSnapshot';
import { createVoiceInputDataSnapshot } from './voiceInputDataSnapshot';
import type { LocalThemesResult } from '../shared/local-themes';
import {
  DEFAULT_LOCALE,
  isLocalePreference,
  SUPPORTED_LOCALES,
  type LocalePreference,
  type SupportedLocale,
} from '../shared/locale';
import { macPermissionAppPath } from '../shared/macControlPermission';
import {
  compactVoiceInputHistoryIfNeeded,
  createVoiceInputHistoryEntry,
  readVoiceGlobalShortcutSupportedFromArgv,
  readVoiceOverlayAuthPersistedHintFromArgv,
  readVoiceOverlayOsReleaseFromArgv,
  readVoiceOverlayPreferredLocaleFromArgv,
  type VoiceInputDataSnapshot,
  type VoiceInputHistoryEntry,
} from '../shared/voiceInputData';
import { VOICE_INPUT_POWER_STATE_CHANNEL } from '../shared/voiceInputPowerIpc';
import {
  isWindowsBackdropMaterial,
  readGpuFallbackFromArgv,
  readWindowBackdropMaterialFromArgv,
  type WindowsBackdropMaterial,
} from '../shared/windowBackdrop';

type SystemPermissionEntry =
  | { ok: true; status: string }
  | { ok: false; status: string; error: string };

type SystemPermissionsSnapshot = {
  microphone: SystemPermissionEntry;
  inputMonitoring: SystemPermissionEntry;
  accessibility: SystemPermissionEntry;
};

type VoiceInputReadinessWire = {
  ok: boolean;
  reason?: string;
  [key: string]: unknown;
};

function onPayload<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Overlay starts hidden with backgroundThrottling: false; capture initial main
// broadcast before the lazy renderer entry subscribes and replay it on mount.
let windowHidden = true;
onPayload<boolean>('window-hidden-change', (hidden) => {
  windowHidden = hidden;
});

function readPreferredSystemLocale(): SupportedLocale {
  const raw = readVoiceOverlayPreferredLocaleFromArgv(process.argv);
  return raw && (SUPPORTED_LOCALES as readonly string[]).includes(raw)
    ? (raw as SupportedLocale)
    : DEFAULT_LOCALE;
}

const appearanceSnapshot = createAppearanceSnapshotBridge();
const readMicrophonePermissionSnapshot = createMicrophonePermissionSnapshot();
const voiceInputDataSnapshot = createVoiceInputDataSnapshot();

const localThemeListeners = new Set<(payload: LocalThemesResult) => void>();
let localThemesSnapshot: LocalThemesResult = {
  success: true,
  themes: [],
  diagnostics: [],
};
const updateLocalThemesSnapshot = (payload: LocalThemesResult): void => {
  localThemesSnapshot = payload;
  for (const listener of localThemeListeners) {
    listener(payload);
  }
};
onPayload<LocalThemesResult>('local-themes:changed', updateLocalThemesSnapshot);
void (ipcRenderer.invoke('local-themes:list') as Promise<LocalThemesResult>)
  .then((payload) => {
    if (payload && typeof payload === 'object') {
      localThemesSnapshot = payload;
      if (payload.success && payload.themes.length > 0) {
        for (const listener of localThemeListeners) {
          listener(payload);
        }
      }
    }
  })
  .catch(() => undefined);

const defaultPendingPermission: SystemPermissionEntry = {
  ok: false,
  status: 'unknown',
  error: 'System permissions not loaded yet.',
};
let systemPermissionsSnapshot: SystemPermissionsSnapshot = {
  microphone: readMicrophonePermissionSnapshot(),
  inputMonitoring: defaultPendingPermission,
  accessibility: defaultPendingPermission,
};
async function getSystemPermissions(): Promise<SystemPermissionsSnapshot> {
  const permissions = await ipcRenderer.invoke('voice-input:get-system-permissions') as SystemPermissionsSnapshot;
  systemPermissionsSnapshot = permissions;
  return permissions;
}

// This query broadcasts a microphone update. The microphone snapshot above
// consumes the payload directly, without starting another system-wide query.
void getSystemPermissions().catch(() => undefined);

let cachedReadiness: VoiceInputReadinessWire | null = null;
let readinessRevision = 0;
async function getReadiness(): Promise<VoiceInputReadinessWire> {
  const revision = readinessRevision;
  const readiness = await ipcRenderer.invoke('voice-input:get-readiness') as VoiceInputReadinessWire;
  if (revision === readinessRevision) cachedReadiness = readiness;
  return readiness;
}

let readinessRefreshQueued = false;
function queueReadinessRefresh(): void {
  readinessRevision += 1;
  cachedReadiness = null;
  if (readinessRefreshQueued) return;
  readinessRefreshQueued = true;
  queueMicrotask(() => {
    readinessRefreshQueued = false;
    void getReadiness().catch(() => undefined);
  });
}

function offlineAsrMode({ settings }: VoiceInputDataSnapshot): 'off' | 'fallback' | 'always' {
  if (!settings.offlineAsrEnabled) return 'off';
  return settings.offlineAsrAlwaysLocal ? 'always' : 'fallback';
}

function readOfflineAsrMode(): ReturnType<typeof offlineAsrMode> | undefined {
  try {
    return offlineAsrMode(voiceInputDataSnapshot.read());
  } catch {
    return undefined;
  }
}

let lastOfflineAsrMode = readOfflineAsrMode();
queueReadinessRefresh();
onPayload<VoiceInputDataSnapshot>('voice-input:data-changed', (snapshot) => {
  // Readiness only uses the offline ASR mode from the voice data snapshot.
  const nextMode = offlineAsrMode(snapshot);
  if (nextMode === lastOfflineAsrMode) return;
  lastOfflineAsrMode = nextMode;
  queueReadinessRefresh();
});
onPayload('auth:state-change', () => {
  lastOfflineAsrMode = readOfflineAsrMode();
  queueReadinessRefresh();
});

const initialAuthPersistedHint = readVoiceOverlayAuthPersistedHintFromArgv(process.argv);

function readCachedHistory(): VoiceInputHistoryEntry[] {
  try {
    return voiceInputDataSnapshot.read().history ?? [];
  } catch {
    return [];
  }
}

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  osRelease: readVoiceOverlayOsReleaseFromArgv(process.argv),
  macPermissionAppName: macPermissionAppPath(process.platform, process.execPath)?.split('/').pop(),
  windowBackdropMaterial: readWindowBackdropMaterialFromArgv(process.argv),
  gpuFallback: readGpuFallbackFromArgv(process.argv),
  onWindowBackdropMaterialChanged: (cb: (material: WindowsBackdropMaterial) => void): (() => void) =>
    onPayload<unknown>('window-backdrop-material-changed', (material) => {
      if (typeof material === 'string' && isWindowsBackdropMaterial(material)) {
        cb(material);
      }
    }),
  onWindowHiddenChange: (cb: (hidden: boolean) => void): (() => void) => {
    const off = onPayload('window-hidden-change', cb);
    cb(windowHidden);
    return off;
  },
  preferredSystemLocale: readPreferredSystemLocale(),
  restoreDisplayLanguage: async (legacy: LocalePreference | null): Promise<LocalePreference | null> => {
    const saved: unknown = await ipcRenderer.invoke('app-locale:preference', 'restore', legacy);
    return isLocalePreference(saved) ? saved : null;
  },
  saveDisplayLanguage: async (preference: LocalePreference, onlyIfUnset?: boolean): Promise<boolean> =>
    (await ipcRenderer.invoke('app-locale:preference', onlyIfUnset ? 'import' : 'set', preference)) === preference,
  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),
  appearanceSettings: appearanceSnapshot,
  localThemes: {
    list: (): Promise<LocalThemesResult> => ipcRenderer.invoke('local-themes:list'),
    listSync: (): LocalThemesResult => localThemesSnapshot,
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) => {
      localThemeListeners.add(cb);
      return () => {
        localThemeListeners.delete(cb);
      };
    },
  },
  authHasPersistedSessionHintSync: (): boolean => initialAuthPersistedHint,
  openChatGPTApp: (): Promise<{ success: boolean }> => ipcRenderer.invoke('shell:open-chatgpt-app'),
  maker: {
    auth: {
      getState: (agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown> =>
        ipcRenderer.invoke('maker:auth:get-state', agentKind),
      triggerLogin: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { mode?: 'browser' | 'device-code' | 'local'; ownerId?: string },
      ): Promise<unknown> => ipcRenderer.invoke('maker:auth:trigger-login', agentKind, options),
      cancelLogin: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { releaseOwner?: boolean; ownerId?: string },
      ): Promise<void> => ipcRenderer.invoke('maker:auth:cancel-login', agentKind, options),
      logout: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
      ): Promise<void> => ipcRenderer.invoke('maker:auth:logout', agentKind, ownerScope),
      onStateChanged: (cb: (payload: unknown) => void): (() => void) =>
        onPayload('maker:auth:state-changed', cb),
      onLoginProgress: (cb: (payload: unknown) => void): (() => void) =>
        onPayload('maker:auth:login-progress', cb),
    },
    usage: {
      getCodexRateLimits: (providerId?: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:usage:codex-rate-limits', providerId),
    },
  },
  voiceInput: {
    supportsGlobalShortcut: readVoiceGlobalShortcutSupportedFromArgv(
      process.argv,
      process.platform,
    ),
    prewarm: (payload?: {
      sourceLanguage?: string;
      refinementEnabled?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:prewarm', payload),
    getBenchmarkFixtureAudio: (): Promise<
      { ok: true; path: string; wav: ArrayBuffer } | { ok: false }
    > => ipcRenderer.invoke('voice-input:benchmark-fixture-audio'),
    getMicrophonePermissionCached: readMicrophonePermissionSnapshot,
    getSystemPermissionsCached: (): SystemPermissionsSnapshot => ({
      ...systemPermissionsSnapshot,
      microphone: readMicrophonePermissionSnapshot(),
    }),
    requestMicrophonePermission: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:request-microphone-permission'),
    setRendererMicrophonePermissionVerified: (verified: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:set-renderer-microphone-permission-verified', verified),
    getSystemPermissions,
    openMicrophoneSettings: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:open-microphone-settings'),
    muteSystemAudio: (payload?: {
      recordingId?: string;
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined
        ? ipcRenderer.invoke('voice-input:mute-system-audio')
        : ipcRenderer.invoke('voice-input:mute-system-audio', payload),
    restoreSystemAudio: (payload?: {
      recordingId?: string;
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined
        ? ipcRenderer.invoke('voice-input:restore-system-audio')
        : ipcRenderer.invoke('voice-input:restore-system-audio', payload),
    getReadiness,
    getReadinessCached: (): VoiceInputReadinessWire | null => cachedReadiness,
    openSettings: (tab: 'voice-input' | 'providers'): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:open-settings', tab),
    start: (params?: unknown): Promise<unknown> => ipcRenderer.invoke('voice-input:start', params),
    appendAudio: (chunk: { pcm16k: ArrayBuffer; trace?: unknown }): void =>
      ipcRenderer.send('voice-input:audio', chunk),
    drainAudioQueue: (): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:audio-drain'),
    stop: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:stop'),
    cancel: (params?: { runId?: string }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:cancel', params),
    onEvent: (cb: (event: unknown) => void): (() => void) => onPayload('voice-input:event', cb),
    getDataSnapshot: voiceInputDataSnapshot.read,
    updateSettings: (patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:settings:update', patch),
    updateShortcutSetting: (shortcut: unknown): Promise<unknown> =>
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
    getHistory: (limit?: number): VoiceInputHistoryEntry[] => {
      const history = readCachedHistory();
      return typeof limit === 'number' && limit >= 0 ? history.slice(0, limit) : [...history];
    },
    getHistoryForRefinement: (): VoiceInputHistoryEntry[] =>
      compactVoiceInputHistoryIfNeeded(readCachedHistory()).map((entry) => ({ ...entry })),
    recordHistory: (text: string): string | null => {
      const normalizedText = text.trim();
      if (!normalizedText) return null;
      const duplicate = readCachedHistory().find((entry) => entry.text === normalizedText);
      if (duplicate) return duplicate.id;
      const entry = createVoiceInputHistoryEntry(normalizedText);
      if (!entry) return null;
      void ipcRenderer
        .invoke('voice-input:history:record-async', { id: entry.id, text: normalizedText })
        .catch(() => undefined);
      return entry.id;
    },
    updateHistoryEntry: (id: string, text: string, rawText?: string): void => {
      void ipcRenderer
        .invoke('voice-input:history:update-async', { id, text, rawText })
        .catch(() => undefined);
    },
    deleteHistoryEntry: (id: string): void => {
      void ipcRenderer.invoke('voice-input:history:delete-async', id).catch(() => undefined);
    },
    onDataChanged: (cb: (snapshot: unknown) => void): (() => void) =>
      onPayload('voice-input:data-changed', cb),
    setGlobalShortcut: (shortcut: unknown, options?: { suspend?: true }): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:global-shortcut:set', shortcut, options),
    onGlobalOverlayCommand: (cb: (command: unknown) => void): (() => void) =>
      onPayload('voice-input:global-overlay-command', cb),
    adviseDictionaryLearning: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary-learning:advise', payload),
    onDictionaryLearningEvidence: (cb: (payload: unknown) => void): (() => void) =>
      onPayload('voice-input:dictionary-learning:evidence', cb),
    onPowerStateChange: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(VOICE_INPUT_POWER_STATE_CHANNEL, cb),
    notifyGlobalOverlayReady: (): void => ipcRenderer.send('voice-input:global-overlay-ready'),
    pasteIntoFocusedTarget: (text: string, rawTranscriptText?: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:global-paste', { text, rawTranscriptText }),
    restoreGlobalPasteTargetFocus: (): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:global-restore-target-focus'),
    closeGlobalOverlay: (options?: { preservePasteTarget?: boolean }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-close', options),
    showGlobalOverlay: (): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:global-overlay-show-passive'),
    beginGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-start'),
    moveGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-move'),
    endGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-end'),
    resetGlobalOverlayPosition: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-position-reset'),
    openAccessibilitySettings: (): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:open-accessibility-settings'),
    showDictionaryToast: (payload: {
      entryId?: string;
      term?: string;
      entries?: Array<{ entryId: string; term: string }>;
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-show', payload),
    closeDictionaryToast: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-close'),
  },
});
