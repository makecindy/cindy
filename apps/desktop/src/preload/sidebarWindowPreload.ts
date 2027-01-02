import { createAccessibilitySupportBridge } from './accessibilitySupport';
import { createUnsentWorkBridge } from './unsentWorkBridge';
import { createComposerClipboardBridge } from './composerClipboard';
import { createAttachmentSelection } from './attachmentSelectionCore';
import { HOST_CLIENT_MODE_ARGUMENT } from '../shared/windowSlashCommands';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../shared/mcpAppRetentionFlag';
import { readNetworkFileKeyFromArgv } from '../shared/networkPath';
import { invokeOpenPath } from './openPath';
import {
  MAIN_CONFIRMATION_ANSWER_CHANNEL,
  MAIN_CONFIRMATION_DISMISSED_CHANNEL,
  MAIN_CONFIRMATION_READY_CHANNEL,
  MAIN_CONFIRMATION_REQUEST_CHANNEL,
  type MainConfirmationApi,
  type MainConfirmationChoice,
  type MainConfirmationRequest,
} from '../shared/mainConfirmation';
import { COPY_PNG_TO_CLIPBOARD_CHANNEL, READ_IMAGE_FROM_CLIPBOARD_CHANNEL, type CopyPngToClipboardParams } from '../shared/pngClipboard';
import { SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL } from '../shared/selectionContextMenu';

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
  type SecondaryWindowRightSidebarHandoffPayload,
  type SecondaryWindowYieldRightSidebarPayload,
} from '../shared/secondaryWindow.js';
import { createRemoteReadBridge } from './remoteReadBridge';
import { workerPrefsOwnerScopeKey } from './workerPrefsOwnerScope';
import { createVoiceInputBridge } from './voiceInputBridge';

import { createAppearanceSnapshotBridge } from './appearanceSnapshot';
import { RESOURCE_USAGE_WINDOW_SESSION_CHANNEL } from '../shared/resourceUsageWindow';
import { LOCAL_SETTINGS_NAVIGATE_CHANNEL } from '../shared/settingsNavigation';
import { PROVIDER_SHARE_IPC, type ProviderShareCommand } from '../shared/providerShare';
import { PROVIDER_GROUP_IPC } from '../shared/providerGroup';
import { MODEL_ACCESS_STATUS_CHANNEL } from '../shared/modelAccess';
import { isModelVisibilityLegacyOwnerClaim, type ModelVisibilityLegacyOwnerClaim } from '../shared/modelVisibility';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../shared/deviceLinkIpc';
import type { LocalThemesResult } from '../shared/local-themes';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from '../shared/locale';
import {
  RSB_SHARE_BASE_URL_ARGUMENT,
  RSB_WINDOW_PRESENTATION_READY_CHANNEL,
  RSB_WINDOW_REFRESH_CONTEXT_CHANNEL,
  RSB_WINDOW_RENDERER_READY_CHANNEL,
  RSB_WINDOW_LOCALE_CHANGED_CHANNEL,
  RSB_WINDOW_COMMAND_CHANNEL,
  RSB_WINDOW_CONTEXT_CHANGED_CHANNEL,
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
  RSB_WINDOW_TAB_HANDOFF_CHANNEL,
  RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL,
} from '../shared/rightSidebarWindow';
import type { RsbWindowContext, RsbWindowTabHandoff } from '../shared/rightSidebarWindow';
import {
  SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL,
  SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
  SIDEBAR_TAB_WINDOW_GET_ASSIGNMENT_CHANNEL,
  SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL,
  SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL,
  SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL,
  SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL,
  SIDEBAR_TAB_WINDOW_PRESENTATION_READY_CHANNEL,
  SIDEBAR_TAB_WINDOW_RENDERER_READY_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL,
  SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL,
} from '../shared/sidebarTabWindow';
import type {
  SidebarTabWindowAdoptRequest,
  SidebarTabWindowAssignmentPayload,
  SidebarTabWindowFocusOptions,
  SidebarTabWindowFocusResult,
  SidebarTabWindowMergeBackRequest,
  SidebarTabWindowsState,
} from '../shared/sidebarTabWindow';

type ApplicationMenuLocale = SupportedLocale;

function onPayload<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const selectedAttachments = process.argv.includes(HOST_CLIENT_MODE_ARGUMENT)
  ? createAttachmentSelection((file) => webUtils.getPathForFile(file))
  : null;
if (selectedAttachments) {
  onPayload('auth:state-change', () => selectedAttachments.clear());
}

let windowHidden = true;
let physicalWindowHidden: boolean | undefined;
onPayloadWithMetadata<boolean, boolean>('window-hidden-change', (hidden, physicalHidden) => {
  physicalWindowHidden = physicalHidden;
  windowHidden = hidden;
});

function onPayloadWithMetadata<T, M>(
  channel: string,
  cb: (payload: T, metadata?: M) => void,
): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T, metadata?: M): void =>
    cb(payload, metadata);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function onProviderUsage(legacyChannel: string, defaultProvider: string, cb: (payload: unknown) => void, providerId = defaultProvider): () => void {
  return providerId === defaultProvider ? onPayload(legacyChannel, cb)
    : onPayload<{ providerId?: string; snapshot?: unknown }>(defaultProvider === 'openai'
      ? 'usage:codex-provider-account-changed' : 'usage:subscription-provider-account-changed', payload => {
        if (payload?.providerId === providerId) cb(payload.snapshot);
      });
}

function readPreferredSystemLocale(): ApplicationMenuLocale {
  try {
    const value = ipcRenderer.sendSync('app-locale:get-preferred-system-locale-sync');
    return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
      ? value as ApplicationMenuLocale
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

const appearanceSnapshot = createAppearanceSnapshotBridge({ wallpaperAssets: true });

const fanOutFullscreenChange = (cb: (isFullscreen: boolean) => void): (() => void) =>
  onPayload('fullscreen-change', cb);

let imagePasteDeadline = 0;
if (process.platform === 'win32' && typeof window !== 'undefined') {
  window.addEventListener('paste', (event) => {
    const hasImage = event.isTrusted && Array.from(event.clipboardData?.items ?? [])
      .some(item => item.kind === 'file' && item.type.startsWith('image/'));
    imagePasteDeadline = hasImage ? performance.now() + 500 : 0;
  }, true);
}

contextBridge.exposeInMainWorld('electronAPI', {
  clientEndpoints: {
    shareBaseUrl: process.argv.find(arg => arg.startsWith(RSB_SHARE_BASE_URL_ARGUMENT))?.slice(RSB_SHARE_BASE_URL_ARGUMENT.length) ?? '',
  },
  hostClientMode: process.argv.includes(HOST_CLIENT_MODE_ARGUMENT),
  mcpAppRetentionV2: process.argv.includes(MCP_APP_RETENTION_V2_ARGUMENT),
  platform: process.platform,
  networkFileKey: readNetworkFileKeyFromArgv(process.argv),
  mainConfirmation: {
    onRequest: (listener: (request: MainConfirmationRequest) => void): (() => void) =>
      onPayload(MAIN_CONFIRMATION_REQUEST_CHANNEL, listener),
    onDismissed: (listener: (requestId: string) => void): (() => void) =>
      onPayload(MAIN_CONFIRMATION_DISMISSED_CHANNEL, listener),
    answer: (requestId: string, choice: MainConfirmationChoice): Promise<boolean> =>
      ipcRenderer.invoke(MAIN_CONFIRMATION_ANSWER_CHANNEL, requestId, choice),
    notifyReady: (ready: boolean): void =>
      ipcRenderer.send(MAIN_CONFIRMATION_READY_CHANNEL, ready),
  } satisfies MainConfirmationApi,
  onSelectionContextMenuAddToChat: (callback: () => void): (() => void) =>
    onPayload(SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL, () => callback()),
  accessibilitySupport: createAccessibilitySupportBridge(),
  unsentWork: createUnsentWorkBridge(),
  composerClipboard: createComposerClipboardBridge(),
  onWindowHiddenChange: (cb: (hidden: boolean, physicalHidden?: boolean) => void): (() => void) => {
    const notify = (hidden: boolean, physicalHidden?: boolean) => {
      if (physicalHidden === undefined) cb(hidden);
      else cb(hidden, physicalHidden);
    };
    const off = onPayloadWithMetadata('window-hidden-change', notify);
    notify(windowHidden, physicalWindowHidden);
    return off;
  },
  preferredSystemLocale: readPreferredSystemLocale(),
  workerPrefsOwnerScopeKey: (ownerId: string): string => workerPrefsOwnerScopeKey(ownerId),
  orcaSuggestWorkerLabels: (roles: readonly string[]): Promise<import('../shared/orcaWorkerLabelSuggestion').OrcaWorkerLabelSuggestions> =>
    ipcRenderer.invoke('orca:suggest-worker-labels', roles),
  setForegroundLightboxOpen: (layerId: number, open: boolean): void =>
    ipcRenderer.send('voice-input:foreground-lightbox-state', { layerId, open }),
  voiceInput: createVoiceInputBridge(),
  windowMinimize: (): void => ipcRenderer.send('window-minimize'),
  windowMaximize: (): void => ipcRenderer.send('window-maximize'),
  onWindowMaximizedChange: (cb: (isMaximized: boolean) => void): (() => void) =>
    onPayload('window-maximized-change', cb),
  getWindowMaximizedState: (): Promise<boolean> =>
    ipcRenderer.invoke('get-window-maximized-state'),
  windowClose: (): void => ipcRenderer.send('window-close'),
  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),
  onLocaleChanged: (cb: (locale: SupportedLocale) => void): (() => void) =>
    onPayload(RSB_WINDOW_LOCALE_CHANGED_CHANNEL, cb),
  appearanceSettings: appearanceSnapshot,
  openSettingsNavigation: (tab: import('@cindy/maker-shared/settings-tabs').VisibleSettingsTab): Promise<{ ok: true; deviceId: string }> =>
    ipcRenderer.invoke(LOCAL_SETTINGS_NAVIGATE_CHANNEL, tab),
  localThemes: {
    listSync: (): LocalThemesResult => {
      try {
        return ipcRenderer.sendSync('local-themes:list-sync') as LocalThemesResult;
      } catch (error) {
        return { success: false, error: String(error), themes: [], diagnostics: [] };
      }
    },
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) =>
      onPayload('local-themes:changed', cb),
  },
  appShortcuts: {
    getState: (): { overrides: Record<string, unknown>; platform: string } =>
      ipcRenderer.sendSync('app-shortcuts:get'),
    onChanged: (cb: (payload: { overrides?: Record<string, unknown> }) => void): (() => void) =>
      onPayload('app-shortcuts:changed', cb),
  },
  theme: {
    applyVibrancy: (familyId: string, isDark: boolean): void => {
      ipcRenderer.send('theme:apply-vibrancy', { familyId, isDark });
    },
  },
  onFullscreenChange: fanOutFullscreenChange,
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke('get-fullscreen-state'),

  authHasPersistedSessionHintSync: (): boolean =>
    ipcRenderer.sendSync('auth:has-persisted-session-hint-sync') === true,
  authInitialize: (): Promise<unknown> => ipcRenderer.invoke('auth:initialize'),
  authGetLoginState: (): Promise<unknown> => ipcRenderer.invoke('auth:get-login-state'),
  authGetAccountDeletionAvailability: (): Promise<unknown> =>
    ipcRenderer.invoke('auth:account-deletion:get-availability'),
  authGetAccountDeletionStatus: (): Promise<unknown> =>
    ipcRenderer.invoke('auth:account-deletion:get-status'),
  onAuthStateChange: (cb: (payload: unknown) => void): (() => void) =>
    onPayload('auth:state-change', cb),
  onAuthSessionExpired: (cb: (payload: unknown) => void): (() => void) =>
    onPayload('auth:session-expired', cb),

  deviceLink: {
    getState: (): Promise<unknown> => ipcRenderer.invoke(DEVICE_LINK_INVOKE.GET_STATE),
    listDevices: (): Promise<unknown> => ipcRenderer.invoke(DEVICE_LINK_INVOKE.LIST_DEVICES),
    invoke: createRemoteReadBridge(ipcRenderer).invoke,
    subscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.SUBSCRIBE, { deviceId, topics }),
    unsubscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.UNSUBSCRIBE, { deviceId, topics }),
    onPresenceChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.PRESENCE_CHANGED, cb),
    onStatusChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.STATUS_CHANGED, cb),
    onDeviceDirectoryInvalidated: (cb: () => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.DEVICE_DIRECTORY_INVALIDATED, cb),
    onRemotePush: (cb: (payload: unknown, localOwnerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata(DEVICE_LINK_PUSH.REMOTE_PUSH, cb),
    onAccessRevoked: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.ACCESS_REVOKED, cb),
    onControlTargetChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.CONTROL_TARGET_CHANGED, cb),
    onResponsivenessChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.RESPONSIVENESS_CHANGED, cb),
    onUntrustedTransportChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.UNTRUSTED_TRANSPORT_CHANGED, cb),
    onPeerLinkReopened: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, cb),
    onPeerLinkReset: (cb: (payload: unknown) => void): (() => void) =>
      onPayload(DEVICE_LINK_PUSH.PEER_LINK_RESET, cb),
    mirrorCache: {
      getMessages: (deviceId: string, sessionId: string): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_MESSAGES, { deviceId, sessionId }),
      putMessages: (
        deviceId: string,
        sessionId: string,
        messages: readonly Record<string, unknown>[],
        expectedInvalidation?: number,
        expectedOwnerToken?: string,
        expectedAccountCounter?: number,
        historyView?: string,
        mergeListMessage?: boolean,
      ): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_MESSAGES, {
          deviceId,
          sessionId,
          messages,
          expectedInvalidation,
          expectedOwnerToken,
          expectedAccountCounter,
          historyView,
          mergeListMessage,
        }),
      getSessionList: (): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_SESSION_LIST),
      putSessionList: (
        devices: ReadonlyArray<{
          deviceId: string;
          deviceName: string;
          sessions: readonly Record<string, unknown>[];
        }>,
        expectedOwnerToken?: string,
        expectedAccountCounter?: number,
      ): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_SESSION_LIST, {
          devices,
          expectedOwnerToken,
          expectedAccountCounter,
        }),
      clear: (deviceId: string): Promise<{ ok: true }> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, { deviceId }),
    },
    offlineInboxIntents: {
      list: (): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_LIST),
      upsert: (intent: unknown): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_UPSERT, { intent }),
      remove: (deviceId: string, sessionId: string): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_REMOVE, { deviceId, sessionId }),
      clearDevice: (deviceId: string): Promise<unknown> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_CLEAR_DEVICE, { deviceId }),
      onChanged: (cb: (payload: unknown) => void): (() => void) =>
        onPayload(DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED, cb),
    },
  },

  fileBrowser: {
    listDir: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:list-dir', params),
    listAllFiles: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:list-all', params),
    readFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:read-file', params),
    writeFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:write-file', params),
    createFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:create-file', params),
    createFolder: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:create-folder', params),
    deleteEntry: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:delete-entry', params),
    renameEntry: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:rename-entry', params),
    stat: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:stat', params),
    startWatch: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:start-watch', params),
    stopWatch: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:stop-watch', params),
    onEvent: (cb: (event: unknown) => void): (() => void) => onPayload('maker:file-browser:event', cb),
    fetchRemote: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:fetch-remote', params),
    readCached: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:read-cached', params),
    cachePut: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:file-browser:cache-put', params),
    onTransferProgress: (cb: (event: unknown) => void): (() => void) => onPayload('maker:file-browser:transfer', cb),
    previewHtml: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:html-preview:open', params),
    cancelHtmlPreview: (requestId: string): Promise<{ ok: true }> => ipcRenderer.invoke('maker:html-preview:cancel', requestId),
    chatFetch: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-file:fetch', params),
    chatDownload: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-file:download', params),
    chatCancel: (requestId: string): Promise<unknown> => ipcRenderer.invoke('maker:chat-file:cancel', requestId),
    chatStat: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-file:stat', params),
    chatResolveHome: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-file:resolve-home', params),
  },
  terminal: {
    create: (params: unknown): Promise<unknown> => ipcRenderer.invoke('terminal:create', params),
    write: (id: string, data: string): Promise<unknown> => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id: string, cols: number, rows: number): Promise<unknown> => ipcRenderer.invoke('terminal:resize', id, cols, rows),
    dispose: (id: string): Promise<unknown> => ipcRenderer.invoke('terminal:dispose', id),
    restart: (id: string): Promise<unknown> => ipcRenderer.invoke('terminal:restart', id),
    read: (id: string, cursor?: number, generation?: string, reattach?: boolean): Promise<unknown> => ipcRenderer.invoke('terminal:read', id, cursor, generation, reattach),
    onData: (cb: (event: unknown) => void): (() => void) => onPayload('terminal:data', cb),
    onExit: (cb: (event: unknown) => void): (() => void) => onPayload('terminal:exit', cb),
    onRecover: (cb: (event: unknown) => void): (() => void) => onPayload('terminal:recover', cb),
  },
  processMonitor: {
    openSession: (request: { pid: number; processInstanceId: string }): Promise<void> =>
      ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_SESSION_CHANNEL, request),
    subscribe: (): Promise<unknown> => ipcRenderer.invoke('process-monitor:subscribe'),
    unsubscribe: (): Promise<unknown> => ipcRenderer.invoke('process-monitor:unsubscribe'),
    terminate: (request: unknown): Promise<unknown> => ipcRenderer.invoke('process-monitor:terminate-agent', request),
    onSample: (cb: (sample: unknown) => void): (() => void) => onPayload('process-monitor:sample', cb),
  },
  rsbNativePopup: {
    claim: (input: unknown): Promise<unknown> => ipcRenderer.invoke('rsb-native-popup:claim', input),
    setBounds: (input: unknown): Promise<unknown> => ipcRenderer.invoke('rsb-native-popup:set-bounds', input),
    command: (input: unknown): Promise<unknown> => ipcRenderer.invoke('rsb-native-popup:command', input),
    close: (input: unknown): Promise<unknown> => ipcRenderer.invoke('rsb-native-popup:close', input),
    onEvent: (cb: (event: unknown) => void): (() => void) => onPayload('rsb-native-popup:event', cb),
  },
  openExternal: (url: string): Promise<unknown> => ipcRenderer.invoke('shell:open-external', url),
  openFileInBrowser: (pathOrUrl: string): Promise<unknown> => ipcRenderer.invoke('shell:open-file-in-browser', pathOrUrl),
  listFileOpeners: (filePath: string) => ipcRenderer.invoke('shell:list-file-openers', filePath),
  openWithPlugin: (filePath: string, instanceId: string) =>
    ipcRenderer.invoke('shell:open-with-plugin', filePath, instanceId),
  openPath: (pathOrUrl: string, _editor?: unknown, intent?: 'system') =>
    invokeOpenPath(ipcRenderer.invoke.bind(ipcRenderer), pathOrUrl, undefined, intent),
  openSystemPreview: (filePath: string): Promise<boolean> =>
    ipcRenderer.invoke('file:system-preview', filePath),
  getFileThumbnail: (params: { path: string; size: number; revalidate?: boolean }): Promise<{
    dataUrl: string | null; byteSize: number;
  } | null> => ipcRenderer.invoke('file:thumbnail', params),
  canRevealChatFile: (filePath: string): Promise<boolean> => ipcRenderer.invoke('shell:can-reveal-chat-file', filePath),
  showItemInFolder: (params: unknown): Promise<unknown> => ipcRenderer.invoke('shell:show-item-in-folder', params),
  copyPngToClipboard: (params: CopyPngToClipboardParams): Promise<void> =>
    ipcRenderer.invoke(COPY_PNG_TO_CLIPBOARD_CHANNEL, params),
  readImageFromClipboard: async (): Promise<ArrayBuffer | null> => {
    if (performance.now() >= imagePasteDeadline) return null;
    imagePasteDeadline = 0;
    return ipcRenderer.invoke(READ_IMAGE_FROM_CLIPBOARD_CHANNEL);
  },
  copyMediaToClipboard: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('media:copy-to-clipboard', params),
  openMediaWithDefaultApp: (params: unknown): Promise<void> =>
    ipcRenderer.invoke('media:open-with-default-app', params),
  saveMediaAs: (params: unknown): Promise<unknown> => ipcRenderer.invoke('media:save-as', params),
  cacheMediaForSession: (params: {
    url: string;
    sessionId: string;
  }): Promise<unknown> => ipcRenderer.invoke('media:cache-for-session', params),
  readImageBytes: (params: { url: string }): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('media:read-image-bytes', params),
  readImagePreviewSize: (params: { url: string }): Promise<{ width: number; height: number }> =>
    ipcRenderer.invoke('image-cache:preview-size', params),
  readCachedImageAsBase64: (
    params: { url: string },
  ): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('image-cache:read-base64', params),
  getFilePath: (file: File): string => {
    try {
      return selectedAttachments?.remember(file) ?? webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  readFileForAttachment: (params: {
    filePath: string;
    encoding: 'base64' | 'utf8';
    maxSize?: number;
  }): Promise<{
    success: boolean;
    error?: string;
    data?: string;
    size: number;
    truncated?: boolean;
  }> => ipcRenderer.invoke('read-file-for-attachment', params),
  readFileBytes: (params: {
    filePath: string;
    maxSize?: number;
  }): Promise<{ bytes: Uint8Array; size: number }> => ipcRenderer.invoke('read-file-bytes', params),
  readSpreadsheetPreview: (params: {
    filePath: string;
    sheetIndex?: number;
    maxRows?: number;
    maxColumns?: number;
  }): Promise<{
    sheetNames: string[];
    sheetIndex: number;
    sheetName: string;
    rows: string[][];
    totalRows: number;
    totalColumns: number;
    truncatedRows: boolean;
    truncatedColumns: boolean;
  }> => ipcRenderer.invoke('read-spreadsheet-preview', params),
  readDocxPreview: (params: {
    filePath: string;
  }): Promise<import('../shared/docxPreview').DocxPreviewData> =>
    ipcRenderer.invoke('read-docx-preview', params),
  peekFileHeader: (params: {
    filePath: string;
    bytes?: number;
  }): Promise<{
    success: boolean;
    error?: string;
    data?: string;
    actualBytes: number;
    totalSize: number;
  }> => ipcRenderer.invoke('peek-file-header', params),
  stageChatAttachment: (params: {
    sourcePath: string;
    suggestedName: string;
  }): Promise<unknown> =>
    selectedAttachments
      ? selectedAttachments
          .consume(params.sourcePath, params.suggestedName)
          .then((input) => ipcRenderer.invoke('chat-attachment:stage', input))
      : ipcRenderer.invoke('chat-attachment:stage', params),
  cleanupStagedChatAttachments: (filePaths: readonly string[]): Promise<void> =>
    ipcRenderer.invoke('chat-attachment:cleanup', filePaths),
  cacheImageFromPath: (params: {
    sessionId: string;
    sourcePath: string;
    originalName: string;
  }): Promise<{ url: string; filename: string }> =>
    selectedAttachments
      ? selectedAttachments
          .consume(params.sourcePath, params.originalName, params.sessionId)
          .then((input) => ipcRenderer.invoke('image-cache:from-path', input))
      : ipcRenderer.invoke('image-cache:from-path', params),
  cacheImageFromBuffer: (params: unknown): Promise<unknown> => ipcRenderer.invoke('image-cache:from-buffer', params),
  cleanupCachedImages: (urls: string[]): Promise<void> =>
    ipcRenderer.invoke('image-cache:cleanup-files', urls),
  onRsbBrowserFocusUrlBar: (cb: () => void): (() => void) => onPayload('rsb:browser-focus-url-bar', cb),

  ghosts: {
    onModelPickerRequest: (cb: (request: import('../shared/pluginModelPicker').PluginModelPickerPresentation) => void) =>
      onPayload('ghosts:model-picker:request', cb),
    onModelPickerDismissed: (cb: (payload: { requestId: string }) => void) =>
      onPayload('ghosts:model-picker:dismissed', cb),
    resolveModelPicker: (
      requestId: string,
      route: import('../shared/pluginModelPicker').PluginModelPickerRoute | null,
      options?: {
        cleared?: true;
        decisionChoice?: import('../shared/pluginModelPicker').PluginDecisionModelPickerChoice;
      },
    ) =>
      ipcRenderer.invoke('ghosts:model-picker:resolve', {
        requestId,
        route,
        ...(options?.cleared ? { cleared: true } : {}),
        ...(options?.decisionChoice ? { decisionChoice: options.decisionChoice } : {}),
      }),
    listSync: (): { ghosts: unknown[] } => ipcRenderer.sendSync('ghosts:list'),
    recordViewActivation: (activation: import('../shared/pluginUsage').PluginViewUsageActivation): Promise<void> =>
      ipcRenderer.invoke('ghosts:record-view-activation', activation),
    reload: (id: string): Promise<{ state: string }> => ipcRenderer.invoke('ghosts:reload', id),
    openRetirement: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:open-retirement', id),
    acknowledgeRetirement: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:acknowledge-retirement', id),
    setEnabled: (id: string, enabled: boolean, expectedInstalledApproval?: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:set-enabled', id, enabled, expectedInstalledApproval),
    resolvePanelMedia: (
      uri: string,
      purpose?: 'attach' | 'menu',
      instanceId?: string,
      sourceToken?: string,
    ): Promise<unknown> => sourceToken !== undefined
      ? ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose, instanceId, sourceToken)
      : instanceId === undefined
        ? ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose)
        : ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose, instanceId),
    acquirePanelSlot: (
      instanceKey: string,
      requestId?: string,
      scope?: string,
    ): Promise<{ acquired: boolean; token: string | null }> =>
      scope !== undefined
        ? ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey, requestId, scope)
        : requestId === undefined
          ? ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey)
          : ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey, requestId),
    releasePanelSlot: (
      instanceKey: string,
      token: string,
      scope?: string,
    ): Promise<{ released: boolean }> =>
      scope === undefined
        ? ipcRenderer.invoke('ghosts:release-panel-slot', instanceKey, token)
        : ipcRenderer.invoke('ghosts:release-panel-slot', instanceKey, token, scope),
    runtimeStates: (): Promise<{ states: Record<string, string> }> =>
      ipcRenderer.invoke('ghosts:runtime-states'),
    onChanged: (cb: (payload: unknown) => void): (() => void) => onPayload('ghosts:changed', cb),
    onRuntimeChanged: (cb: (payload: unknown) => void): (() => void) =>
      onPayload('ghosts:runtime-changed', cb),
    onLibraryReplaced: (cb: (payload: unknown) => void): (() => void) =>
      onPayload('ghosts:library-replaced', cb),
    onPreviewMedia: (cb: (payload: unknown) => void): (() => void) =>
      onPayload('ghosts:preview-media', cb),
    unreadSync: (): { entries: unknown[] } => {
      try {
        const result = ipcRenderer.sendSync('ghosts:unread') as { entries?: unknown } | null;
        return { entries: Array.isArray(result?.entries) ? result.entries : [] };
      } catch {
        return { entries: [] };
      }
    },
    clearUnread: (id: string, seenAt?: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('ghosts:clear-unread', id, seenAt),
    onBadge: (cb: (payload: unknown) => void): (() => void) => onPayload('ghosts:badge', cb),
    onUnreadSnapshot: (cb: (payload: unknown) => void): (() => void) =>
      onPayload('ghosts:unread-snapshot', cb),
  },

  rightSidebarWindow: {
    getState: (): Promise<{ detached: boolean; lastOpen: boolean; open: boolean }> =>
      ipcRenderer.invoke('maker:rsb-window:get-state'),
    open: (payload?: unknown): Promise<void> =>
      ipcRenderer.invoke('maker:rsb-window:open', payload),
    close: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:close'),
    setDetached: (
      detached: boolean,
      handoff?: RsbWindowTabHandoff,
      phase?: import('../shared/sidebarTabWindow.js').SidebarReturnPhase,
    ): Promise<{ detached: boolean; lastOpen: boolean; open: boolean }> =>
      ipcRenderer.invoke('maker:rsb-window:set-detached', detached, handoff, ...(phase ? [phase] : [])),
    getContext: (): Promise<RsbWindowContext | null> =>
      ipcRenderer.invoke('maker:rsb-window:get-context'),
    ready: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:ready'),
    rendererReady: (): Promise<void> => ipcRenderer.invoke(RSB_WINDOW_RENDERER_READY_CHANNEL),
    presentationReady: (): Promise<void> => ipcRenderer.invoke(RSB_WINDOW_PRESENTATION_READY_CHANNEL),
    refreshContext: (): Promise<void> => ipcRenderer.invoke(RSB_WINDOW_REFRESH_CONTEXT_CHANNEL),
    onStateChanged: (
      cb: (state: { detached: boolean; open: boolean }) => void,
    ): (() => void) => onPayload(RSB_WINDOW_STATE_CHANGED_CHANNEL, cb),
    onContextChanged: (cb: (ctx: RsbWindowContext) => void): (() => void) =>
      onPayload(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL, cb),
    onCommand: (
      cb: (cmd: unknown) => void,
    ): (() => void) => onPayload(RSB_WINDOW_COMMAND_CHANNEL, cb),
    onTabHandoff: (cb: (handoff: RsbWindowTabHandoff) => void): (() => void) =>
      onPayload(RSB_WINDOW_TAB_HANDOFF_CHANNEL, cb),
    onYieldToSecondaryWindow: (cb: (payload: SecondaryWindowYieldRightSidebarPayload) => void) =>
      onPayload(SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL, cb),
    handoffToSecondaryWindow: (payload: SecondaryWindowRightSidebarHandoffPayload): Promise<boolean> =>
      ipcRenderer.invoke(SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, payload),
    sendCommand: (request: unknown): Promise<string> =>
      ipcRenderer.invoke('maker:rsb-window:send-command', request),
    onVisibilityChanged: (cb: (payload: { visible: boolean }) => void): (() => void) =>
      onPayload(RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL, cb),
  },

  sidebarTabWindow: {
    groupPluginShare: {
      query: ({ scope, query, cursor }: import('../shared/pluginMarket').PluginMarketQuery) =>
        ipcRenderer.invoke('plugin-market:query', { scope: scope === 'organization' ? scope : 'public', query, cursor, limit: 20 }),
      groupPreviews: (ids: string[], scope?: 'public' | 'organization') =>
        scope === 'public' ? ipcRenderer.invoke('plugin-market:public-previews', ids) : ipcRenderer.invoke('plugin-market:organization-previews', ids),
      publicSharePreview: (url: string) =>
        ipcRenderer.invoke('plugin-market:public-share-preview', url),
    },
    getState: (): Promise<SidebarTabWindowsState> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:get-state'),
    onStateChanged: (cb: (state: SidebarTabWindowsState) => void): (() => void) =>
      onPayload('maker:sidebar-tab-window:state-changed', cb),
    focus: (tabId: string, options?: SidebarTabWindowFocusOptions): Promise<SidebarTabWindowFocusResult | void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:focus', tabId, options),
    closeForTab: (tabId: string): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:close-for-tab', tabId),
    getAssignment: (): Promise<SidebarTabWindowAssignmentPayload | null> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_GET_ASSIGNMENT_CHANNEL),
    onAssigned: (cb: (assignment: SidebarTabWindowAssignmentPayload) => void): (() => void) =>
      onPayload(SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL, cb),
    rendererReady: (): Promise<void> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_RENDERER_READY_CHANNEL),
    presentationReady: (): Promise<void> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_PRESENTATION_READY_CHANNEL),
    mergeBack: (request: SidebarTabWindowMergeBackRequest): Promise<void> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL, request),
    adoptTab: (request: SidebarTabWindowAdoptRequest): Promise<boolean> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL, request),
    navigateGroupTopic: (tabId: string, target: import('../shared/sidebarTabWindow').SidebarGroupTopicNavigation): Promise<boolean> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL, tabId, target),
    onCloseRequested: (cb: () => void): (() => void) =>
      onPayload(SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL, cb),
    onTeardown: (cb: () => void): (() => void) =>
      onPayload(SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL, cb),
    teardownDone: (): Promise<void> =>
      ipcRenderer.invoke(SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL),
    onVisibilityChanged: (cb: (payload: { visible: boolean }) => void): (() => void) =>
      onPayload(SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL, cb),
    onLocaleChanged: (cb: (locale: SupportedLocale) => void): (() => void) =>
      onPayload(SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL, cb),
  },

  rightSidebarTabs: {
    list: (input: { sessionId: string }): Promise<unknown> =>
      ipcRenderer.invoke('local-db:right-sidebar-tabs:list', input),
    ensureSingleton: (input: {
      sessionId: string;
      kind: string;
      state?: unknown;
    }): Promise<unknown> =>
      ipcRenderer.invoke('local-db:right-sidebar-tabs:ensure-singleton', input),
    upsert: (input: {
      id: string;
      sessionId: string;
      kind: string;
      position: number;
      state?: unknown;
    }): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:upsert', input),
    close: (input: { id: string }): Promise<unknown> =>
      ipcRenderer.invoke('local-db:right-sidebar-tabs:close', input),
    setActive: (input: { sessionId: string; id: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('local-db:right-sidebar-tabs:setActive', input),
    reorder: (input: { sessionId: string; orderedIds: string[] }): Promise<unknown> =>
      ipcRenderer.invoke('local-db:right-sidebar-tabs:reorder', input),
  },

  rsbBrowserBridge: {
    reportPreviewOpener: (input: import('../shared/rsbBrowserBridge').RsbFilePreviewReportPayload): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:report-file-preview-opener', input),
    report: (input: {
      sessionId: string;
      tabId: string;
      webContentsId: number;
    }): Promise<unknown> => ipcRenderer.invoke('rsb-browser-bridge:report', input),
    release: (input: { tabId: string; webContentsId?: number }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:release', input),
    snapshot: (input: { liveTabIds: string[] }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:snapshot', input),
    captureScreenshot: (input: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot', input),
    captureScreenshotData: (input: { tabId: string }): Promise<{ ok: true; data: Uint8Array }> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot-data', input),
    onPin: (cb: (payload: { tabId: string }) => void): (() => void) =>
      onPayload('rsb-browser-bridge:pin', cb),
    onUnpin: (cb: (payload: { tabId: string }) => void): (() => void) =>
      onPayload('rsb-browser-bridge:unpin', cb),
    onTabOpRequest: (cb: (request: unknown) => void): (() => void) =>
      onPayload('rsb-browser-bridge:tab-op-request', cb),
    tabOpResult: (result: unknown): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:tab-op-result', result),
    setActiveSession: (input: { sessionId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-active-session', input),
    setForeground: (input: { tabId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-foreground', input),
    forceKill: (input: { tabId: string; webContentsId?: number }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:force-kill', input),
    onResourceEvent: (cb: (event: unknown) => void): (() => void) =>
      onPayload('rsb-browser-bridge:resource-event', cb),
    onAutomationFeedback: (cb: (event: unknown) => void): (() => void) =>
      onPayload('rsb-browser-bridge:automation-feedback', cb),
  },

  localDb: {
    sessions: {
      get: (id: string): Promise<unknown> => ipcRenderer.invoke('local-db:sessions:get', id),
      getMany: (ids: string[]): Promise<unknown> => ipcRenderer.invoke('local-db:sessions:get-many', ids),
      list: (limit?: number, status?: string, options?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:list', limit, status, options),
      resolveReferences: (sessionIds: string[]): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:resolve-references', sessionIds),
      ackInterrupted: (id: string): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:ack-interrupted', id),
    },
    messages: {
      historyView: (
        sessionId: string,
        opts?: { before?: string | null; lazyDetails?: boolean; retryPending?: boolean },
      ): Promise<unknown> => ipcRenderer.invoke('local-db:messages:view', sessionId, opts),
      workDetails: (
        sessionId: string,
        ref: unknown,
        opts?: { after?: string | null },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:work-details', sessionId, ref, opts),
      list: (
        sessionId: string,
        opts?: { limit?: number; before?: string; beforeTs?: number },
      ): Promise<unknown> => ipcRenderer.invoke('local-db:messages:list', sessionId, opts),
      around: (
        sessionId: string,
        messageId: string,
        opts?: { radius?: number },
      ): Promise<unknown> => ipcRenderer.invoke('local-db:messages:around', sessionId, messageId, opts),
      aroundClientId: (
        sessionId: string,
        clientId: string,
        opts?: { radius?: number },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:around-client-id', sessionId, clientId, opts),
      create: (sessionId: string, body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:create', sessionId, body),
      updateContent: (sessionId: string, clientId: string, content: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:updateContent', sessionId, clientId, content),
      dismissError: (sessionId: string, clientId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:dismiss-error', sessionId, clientId),
      estimatedSessionValue: (sessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:estimatedSessionValue', sessionId),
      navIndex: (
        sessionId: string,
        opts?: { limit?: number; before?: { createdAt: number; rowid: number } | null; clearedAtMs?: number | null },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:nav-index', sessionId, ...(opts !== undefined ? [opts] : [])),
      onCreated: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
        onPayloadWithMetadata('local-db:messages:created', cb),
      onDeleted: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
        onPayloadWithMetadata('local-db:messages:deleted', cb),
      onErrorPersisted: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
        onPayloadWithMetadata('local-db:session:error-persisted', cb),
    },
    sessionsPush: {
      onCreated: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
        onPayloadWithMetadata('local-db:sessions:created', cb),
      onPatched: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
        onPayloadWithMetadata('local-db:sessions:patched', cb),
    },
    bots: {
      list: (body?: unknown): Promise<unknown[]> => ipcRenderer.invoke('local-db:bots:list', body),
      get: (botId: string): Promise<unknown> => ipcRenderer.invoke('local-db:bots:get', botId),
      readState: {
        get: (): Promise<{ ownerId: string | null; positions: Record<string, number>; acknowledgedPositions?: Record<string, number> }> =>
          ipcRenderer.invoke('local-db:bots:read-state:get'),
        update: (body: {
          ownerId: string;
          mark?: Record<string, number>;
          seed?: Record<string, number>;
          prune?: { botIds?: string[]; groupIds?: string[] };
        }): Promise<{ ownerId: string | null; positions: Record<string, number>; acknowledgedPositions?: Record<string, number> }> =>
          ipcRenderer.invoke('local-db:bots:read-state:update', body),
        onChanged: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
          onPayloadWithMetadata('local-db:bots:read-state:changed', cb),
      },
      dmThread: {
        ensure: (body: { botId: string; rootSessionId: string; rootClientId: string; title?: string }): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:dm-thread:ensure', body),
        list: (body: { botId: string; rootSessionId: string }): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:dm-thread:list', body),
      },
    },
    sessionShare: {
      classifyPath: (request: { path: string }): Promise<{ kind: 'share' | 'directory' | 'other' }> =>
        ipcRenderer.invoke('local-db:session-share:classify-path', request),
    },
    rightSidebarTabs: {
      list: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:list', input),
      ensureSingleton: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:ensure-singleton', input),
      upsert: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:upsert', input),
      close: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:close', input),
      setActive: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:setActive', input),
      reorder: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:reorder', input),
      onChanged: (cb: (payload: { sessionId: string }) => void): (() => void) =>
        onPayload('maker:right-sidebar-tabs:changed', cb),
    },
    subagentRuns: {
      list: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:list', input),
      detail: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:detail', input),
      transcript: (input: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:transcript', input),
      onChanged: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) => onPayloadWithMetadata('local-db:subagent-runs:changed', cb),
    },
    orcaWorkflows: {
      projectLabel: (workerSessionId: string) => ipcRenderer.invoke('maker:worker:project-label', workerSessionId),
      getByLeadSession: (id: string): Promise<unknown> => ipcRenderer.invoke('local-db:orca-workflows:get-by-lead', id),
      getByWorkerSession: (id: string): Promise<unknown> => ipcRenderer.invoke('local-db:orca-workflows:get-by-worker-session', id),
      listWorkersByLead: (id: string): Promise<unknown> => ipcRenderer.invoke('local-db:orca-workflows:list-workers-by-lead', id),
      listWorkersByLeads: (ids: string[]): Promise<unknown> => ipcRenderer.invoke('local-db:orca-workflows:list-workers-by-leads', ids),
      createWorker: (input: Record<string, unknown>): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:create', input),
      switchFocus: (input: Record<string, unknown>): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:switch-focus', input),
      idleWorker: (
        leadSessionId: string,
        workerId: string,
        expectedStatus?: 'done',
      ): Promise<unknown> => {
        if (expectedStatus === 'done') {
          return ipcRenderer.invoke('maker:worker:acknowledge-done', {
            leadSessionId,
            workerId,
          });
        }
        return ipcRenderer.invoke('maker:worker:idle', {
          leadSessionId,
          workerId,
          ...(expectedStatus ? { expectedStatus } : {}),
        });
      },
      archiveWorker: (leadSessionId: string, workerId: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:archive', { leadSessionId, workerId }),
      updateWorker: (input: {
        leadSessionId: string;
        workerId: string;
        role?: string;
        label?: string;
      }): Promise<unknown> => ipcRenderer.invoke('maker:worker:update', input),
      endTeam: (leadSessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:team:end', leadSessionId),
      getCollaborationSettings: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:get'),
      listExecutionDevices: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:orca:execution-devices'),
      ...(process.argv.includes(HOST_CLIENT_MODE_ARGUMENT) && {
        onHostMembersChanged: (cb: (leads: string[] | null, stamp?: unknown) => void) =>
          onPayloadWithMetadata('host-client:orca-members-changed', cb),
      }),
      onOrcaWorkerChanged: (cb: (payload: unknown) => void): (() => void) => onPayload('maker:orca:worker-changed', cb),
    },
  },

  gitReview: {
    repos: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:repos', params),
    get: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:get', params),
    summary: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:summary', params),
    commits: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:commits', params),
    commitDiff: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:commit-diff', params),
    branchDiff: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:branch-diff', params),
    fileDiff: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:file-diff', params),
    imagePreview: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:image-preview', params),
    markdownPreview: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:markdown-preview', params),
    openFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:open-file', params),
    stageFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:stage-file', params),
    unstageFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:unstage-file', params),
    discardFile: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:discard-file', params),
    stageHunk: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:stage-hunk', params),
    unstageHunk: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:unstage-hunk', params),
    discardHunk: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:discard-hunk', params),
    stageAll: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:stage-all', params),
    unstageAll: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:unstage-all', params),
    discardAll: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:discard-all', params),
    commit: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:commit', params),
    previewLocalMerge: (params: import('../shared/gitReviewWire').LocalMergeRequest): Promise<import('../shared/gitReviewWire').LocalMergeResult> =>
      ipcRenderer.invoke('git-review:preview-local-merge', params),
    localMerge: (params: import('../shared/gitReviewWire').LocalMergeRequest & { lease: string }): Promise<import('../shared/gitReviewWire').LocalMergeResult> =>
      ipcRenderer.invoke('git-review:local-merge', params),
    push: (params: unknown): Promise<unknown> => ipcRenderer.invoke('git-review:push', params),
  },
  maker: {
    mcpApps: (sessionId: string | null, input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:mcp-apps:v1', sessionId, input),
    openSessionInNewWindow: (
      sessionId: string, deviceId?: string | null, messageClientId?: string | null,
    ): Promise<void> =>
      ipcRenderer.invoke('maker:open-session-in-new-window', sessionId, deviceId, messageClientId),
    onPluginUiAction: (cb: (input: unknown) => void) => onPayload('plugin-ui:action', cb),
    onPluginUiState: (cb: (input: { epoch: string; updates: import('../shared/pluginUi').PluginUiStateChange[] }) => void) => onPayload('plugin-ui:state', cb),
    listProviders: () => ipcRenderer.invoke('maker:provider:list'),
    claimLegacyModelVisibilityOwner: (): ModelVisibilityLegacyOwnerClaim => {
      const value: unknown = ipcRenderer.sendSync('maker:model-visibility:legacy-owner-claim-sync');
      return isModelVisibilityLegacyOwnerClaim(value) ? value : {
        dataOwnerId: null, ownerGeneration: 0, canWriteOwnerScoped: false,
        claimed: false, claimedByOtherOwner: false, canInitialize: false,
      };
    },
    syncModelVisibility: (dataOwnerId: string | null, ownerGeneration: number, map: Record<string, boolean>,
      policy?: import('../shared/modelVisibility').ModelVisibilityPolicy): Promise<void> =>
      ipcRenderer.invoke('maker:model-visibility:sync', dataOwnerId, ownerGeneration, map, policy),
    listAvailableAgents: () => ipcRenderer.invoke('maker:list-available-agents'),
    onAgentsChanged: (cb: (payload: unknown) => void) => onPayload('maker:agents:changed', cb),
    onProvidersChanged: (cb: (payload: unknown, metadata?: unknown) => void) =>
      onPayloadWithMetadata('maker:provider:changed', cb),
    codexRuntimeRouteGet: (): Promise<{
      authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth';
    }> => ipcRenderer.invoke('maker:codex-runtime-route:get'),
    onCodexRuntimeRouteChanged: (
      cb: (payload: { authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth' }) => void,
    ): (() => void) => onPayload('maker:codex-runtime-route-changed', cb),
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
      onStateChanged: (cb: (payload: unknown) => void): (() => void) =>
        onPayload('maker:auth:state-changed', cb),
      onLoginProgress: (cb: (payload: unknown) => void): (() => void) =>
        onPayload('maker:auth:login-progress', cb),
    },
    getCapabilities: (agentKind: string) => ipcRenderer.invoke('maker:get-capabilities', agentKind),
    getModelContextLimit: (target: import('../shared/modelContextLimit').ModelContextLimitTarget) =>
      ipcRenderer.invoke('maker:model-context-limit:get', target),
    fetchProviderAccountUsage: (input: { providerId: string; forceRefresh?: boolean }) =>
      ipcRenderer.invoke('maker:provider:account-usage', input),
    requestProviderModelsAutoRefresh: (trigger: import('../shared/providerModelRefresh').ProviderModelAutoRefreshRendererTrigger) =>
      ipcRenderer.invoke('maker:provider:models-auto-refresh', trigger),
    usage: {
      getModelPricing: () => ipcRenderer.invoke('maker:usage:model-pricing-v2'),
      getReferenceModelPricing: () => ipcRenderer.invoke('maker:usage:reference-model-pricing'),
      onModelPricingChanged: (cb: (payload: unknown) => void) => onPayload('usage:model-pricing-changed', cb),
      onReferenceModelPricingChanged: (cb: (payload: unknown) => void) => onPayload('usage:reference-model-pricing-changed', cb),
      getCodexRateLimits: (providerId?: string) => ipcRenderer.invoke('maker:usage:codex-rate-limits', providerId),
      getClaudeSubscription: (providerId?: string) => ipcRenderer.invoke('maker:usage:claude-subscription', providerId),
      getXaiSubscription: (providerId?: string) => ipcRenderer.invoke('maker:usage:xai-subscription', providerId),
      getSubscriptionCapacity: (query: { providerId?: string | null; sessionId?: string | null }) =>
        ipcRenderer.invoke('maker:usage:subscription-capacity', query),
      onCodexAccountChanged: (cb: (payload: unknown) => void, providerId?: string) =>
        onProviderUsage('usage:codex-account-changed', 'openai', cb, providerId),
      onClaudeSubscriptionChanged: (cb: (payload: unknown) => void, providerId?: string) =>
        onProviderUsage('usage:claude-subscription-changed', 'anthropic', cb, providerId),
      onXaiSubscriptionChanged: (cb: (payload: unknown) => void, providerId?: string) =>
        onProviderUsage('usage:xai-subscription-changed', 'xai', cb, providerId),
    },
    onEvent: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:event', cb),
    onStatusChanged: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:status-changed', cb),
    onInputProjection: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:input:projection', cb),
    onInteractionRequest: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:interaction-request', cb),
    onInteractionDismissed: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:interaction-dismissed', cb),
    listTurnChangeSets: (sessionId: string): Promise<import('../shared/turnChangeSet').TurnChangeSetSummary[]> =>
      ipcRenderer.invoke('maker:turn-change-sets:list', sessionId),
    getTurnChangeSets: (sessionId: string, ids: string[]): Promise<unknown> =>
      ipcRenderer.invoke('maker:turn-change-sets:get', sessionId, ids),
    getWorkflowProgress: (sessionId: string, taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:get-workflow-progress', sessionId, taskId),
    listSessionBackgroundTasks: (sessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:session-background-tasks:list', sessionId),
    readBackgroundTaskOutputTail: (sessionId: string, taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:background-task:output-tail', sessionId, taskId),
    stopAgentTask: (sessionId: string, taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:agent-task:stop', sessionId, taskId),
    controlPiSubagent: (input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('maker:pi-subagent:control', input),
    getPendingInteractions: (sessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:get-pending-interactions', sessionId),
    chatServer: {
      mask: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:mask', input),
      mentions: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:mentions', input),
      manage: (input: unknown): Promise<unknown> => {
        const obj = input && typeof input === 'object' && !Array.isArray(input)
          ? (input as { groupId?: unknown; action?: unknown })
          : null;
        const action = obj?.action && typeof obj.action === 'object' && !Array.isArray(obj.action)
          ? (obj.action as { type?: unknown })
          : null;
        if (typeof obj?.groupId !== 'string' || !obj.groupId || action?.type !== 'retryAttachment') {
          return Promise.reject(new Error('Unsupported chatServer.manage action in sidebar window'));
        }
        return ipcRenderer.invoke('maker:chat-server:manage', input);
      },
      status: (): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:status'),
      thread: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:thread', input),
      cachedThread: (input: Record<string, unknown>): Promise<unknown> =>
        ipcRenderer.invoke('maker:chat-server:thread', { ...input, markRead: false, cacheOnly: true }),
      listThreads: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:listThreads', input),
      followThread: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:followThread', input),
      reply: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reply']>[0]): Promise<unknown> => input.pluginCard ? ipcRenderer.invoke('maker:chat-server:reply:v2', input) : ipcRenderer.invoke('maker:chat-server:reply', input),
      editMessage: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:editMessage', input),
      shareToMain: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:shareToMain', input),
      react: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:react', input),
      readers: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:readers', input),
      reactors: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:reactors', input),
      reactorsPage: (input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:chat-server:reactors-page', input),
    },
    listBotGroups: (): Promise<unknown> => ipcRenderer.invoke('maker:bot-group:list'),
    getBotGroup: (groupId: string, options?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('maker:bot-group:get', groupId, options),
    stopBotGroupRound: (groupId: string, scope?: 'all'): Promise<unknown> =>
      ipcRenderer.invoke('maker:bot-group:stop', groupId, scope),
    onBotGroupChanged: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:bot-group:changed', cb),
    getCompanionCloudState: (): Promise<unknown> => ipcRenderer.invoke('maker:companion-cloud:state'),
    onCompanionCloudChanged: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:companion-cloud:changed', cb),
    send: (sessionId: string, message: unknown, createOpts?: unknown, sendOpts?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('maker:send', sessionId, message, createOpts, sendOpts),
    steer: (sessionId: string, message: unknown, sendOpts?: unknown): Promise<void> =>
      ipcRenderer.invoke('maker:steer', sessionId, message, sendOpts),
    abortSession: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke('maker:abort-session', sessionId),
    prewarmSession: (sessionId: string, createOpts: unknown): Promise<unknown> =>
      ipcRenderer.invoke('maker:prewarm-session', sessionId, createOpts),
    getContextUsage: (sessionId: string, createOpts?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('maker:get-context-usage', sessionId, createOpts),
    getSessionTurnActive: (sessionId: string): Promise<{ inTurn: boolean }> =>
      ipcRenderer.invoke('maker:session:turn-active', sessionId),
    getSessionBackgroundActivity: (sessionId: string): Promise<{ active: boolean }> =>
      ipcRenderer.invoke('maker:session-background-activity', sessionId),
    stopSessionBackgroundTasks: (sessionId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:session-background-tasks:stop', sessionId),
    deleteMessage: (sessionId: string, clientId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:message:delete', sessionId, clientId),
    listActive: (): Promise<
      Array<{
        sessionId: string;
        agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
        workDir: string;
        capabilities: unknown;
        isTurnRunning: boolean;
      }>
    > => ipcRenderer.invoke('maker:list-active'),
    resolveInteraction: (requestId: string, decision: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('maker:resolve-interaction', requestId, decision),
    onTurnChangeSetUpdated: (cb: (payload: unknown, ownerStamp?: unknown) => void): (() => void) =>
      onPayloadWithMetadata('maker:turn-change-set:updated', cb),
    input: {
      getProjection: (sessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:get-projection', sessionId),
      enqueue: (sessionId: string, item: unknown, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:enqueue', sessionId, item, opts),
      compact: (sessionId: string, createOpts: unknown, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:compact', sessionId, createOpts, opts),
      steer: (sessionId: string, item: unknown, opts?: unknown): Promise<boolean> =>
        ipcRenderer.invoke('maker:input:steer', sessionId, item, opts),
      stop: (sessionId: string, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:stop', sessionId, opts),
      resume: (sessionId: string, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:resume', sessionId, opts),
      retryImageDelivery: (sessionId: string, imageId: string): Promise<void> =>
        ipcRenderer.invoke('maker:images:retry', sessionId, imageId),
      retryLastError: (sessionId: string, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:retry-last-error', sessionId, opts),
      clearError: (sessionId: string, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:clear-error', sessionId, opts),
      cancelUsageLimitWait: (sessionId: string, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:cancel-usage-limit-wait', sessionId, opts),
      persistTurnErrorDeferred: (sessionId: string, errData: unknown, agentMeta?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:persist-turn-error-deferred', sessionId, errData, agentMeta ?? null),
      remove: (sessionId: string, clientId: string | null, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:remove', sessionId, clientId, opts),
      updateText: (
        sessionId: string,
        clientId: string,
        newText: string,
        sessionRefs?: unknown,
        trustedContexts?: unknown,
        opts?: unknown,
      ): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:update-text', sessionId, clientId, newText, sessionRefs, trustedContexts, opts),
      updateContent: (sessionId: string, clientId: string, item: unknown, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:update-content', sessionId, clientId, item, opts),
      move: (sessionId: string, clientId: string, targetIndex: number, opts?: unknown, windowOwner?: import('../shared/dataOwnerPush').DataOwnerPushStamp): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:move', sessionId, clientId, targetIndex, opts, ...(windowOwner ? [windowOwner] : [])),
      setExpanded: (sessionId: string, expanded: boolean, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:set-expanded', sessionId, expanded, opts),
      merge: (sessionId: string, clientIds: string[], opts?: { expectedClearBoundaryMs?: number | null }, windowOwner?: import('../shared/dataOwnerPush').DataOwnerPushStamp) =>
        ipcRenderer.invoke('maker:input:merge', sessionId, clientIds, opts, ...(windowOwner ? [windowOwner] : [])),
      setHold: (sessionId: string, clientId: string | null, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:set-hold', sessionId, clientId, opts),
      setInteractionLock: (sessionId: string, lockId: string, locked: boolean, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:set-interaction-lock', sessionId, lockId, locked, opts),
      setEditLock: (sessionId: string, clientId: string, locked: boolean, opts?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:set-edit-lock', sessionId, clientId, locked, opts),
      clearSession: (sessionId: string, clearedAt?: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:input:clear-session', sessionId, clearedAt),
    },
  },
  search: {
    start: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:search:start', params),
    cancel: (params: unknown): Promise<unknown> => ipcRenderer.invoke('maker:search:cancel', params),
    onEvent: (cb: (event: unknown) => void): (() => void) => onPayload('maker:search:event', cb),
  },
  providerShare: {
    readReceivedNotes: (owner: import('../shared/dataOwnerPush').DataOwnerPushStamp): Promise<Record<string, string>> =>
      ipcRenderer.invoke(PROVIDER_SHARE_IPC.READ_NOTES, owner),
    onReceivedNotesChanged: (cb: (owner: import('../shared/dataOwnerPush').DataOwnerPushStamp) => void) => onPayload(PROVIDER_SHARE_IPC.NOTES_CHANGED, cb),
    command: (command: ProviderShareCommand) => {
      if (!['received', 'received-snapshot', 'retry-model-catalog', 'quota-account'].includes(command.action) &&
          !(command.action === 'insights' && command.includeUsage === false))
        return Promise.reject(new Error('Unsupported model catalog operation'));
      return ipcRenderer.invoke(PROVIDER_SHARE_IPC.COMMAND, command);
    },
    onReceivedChanged: (cb: (payload: unknown) => void) => onPayload(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, cb),
  },
  providerGroup: {
    command: (command: { action: 'list' }) => command?.action === 'list'
      ? ipcRenderer.invoke(PROVIDER_GROUP_IPC.COMMAND, command)
      : Promise.reject(new Error('Unsupported model catalog operation')),
    onChanged: (cb: (payload: unknown) => void) => onPayload(PROVIDER_GROUP_IPC.CHANGED, cb),
  },
  modelAccess: {
    getStatus: () => ipcRenderer.invoke('model-access:get-status'),
    onStatusChange: (cb: (payload: unknown) => void) => onPayload(MODEL_ACCESS_STATUS_CHANNEL, cb),
  },
  onRsbBrowserCommand: (
    cb: (payload: { command: string }) => void,
  ): (() => void) => onPayload('rsb:browser-command', cb),
});
