import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { notifyVoiceShortcutRegistrationChanged, withPendingVoiceShortcutCandidate } from './shortcutRegistrationEvents';
import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  systemPreferences,
} from 'electron';
import type { Display, IpcMainInvokeEvent, NativeImage, Point, Rectangle, WebContents } from 'electron';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  inspectExternalEditedInsertedText,
  type DictationDictionaryAdviceInput,
} from '@cindy/voice-input-core';

import { voiceShortcutRegistration } from './voiceShortcutRegistration.js';
import { hasPersistedSessionHint } from '../authSessionHint.js';
import { markAppearanceSettingsReaderWindow } from '../appearance-settings-reader.js';
import { markMicrophonePermissionReaderWindow } from './microphonePermissionIpc.js';
import { createLogger } from '../logger.js';
import { acquireOverlayEscape } from '../overlayEscape.js';
import { scheduleMainAppPresenceRestore } from '../appPresence.js';
import { openMainWindowVoiceSettings } from '../deepLink.js';
import { createSecureWebPreferences } from '../security/secureWebPreferences.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { onQuit } from '../lifecycle.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
} from '../security/trustedAppRenderer.js';
import {
  canGlobalVoiceInputOverlayStartDictation,
  onVoiceInputReadinessChanged,
  prewarmVoiceInputProvider,
} from './index.js';
import {
  VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL,
  VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
} from '../../shared/voiceInputDictionaryLearning.js';
import {
  DEFAULT_LOCALE,
  resolvePreferredSystemLocale,
} from '../../shared/locale.js';
import {
  VOICE_INPUT_CODE_TO_MAC_NATIVE_KEY_CODE,
  createVoiceGlobalShortcutSupportedArgument,
  createVoiceOverlayAuthPersistedHintArgument,
  createVoiceOverlayOsReleaseArgument,
  createVoiceOverlayPreferredLocaleArgument,
  isLinuxX11GlobalVoiceSupported,
  isVoiceInputBareFunctionKeyShortcut,
  supportsFocusedVoiceInputShortcut,
  supportsGlobalVoiceShortcut,
  voiceInputShortcutNeedsLinuxX11NativeListener,
  voiceInputShortcutNeedsMacNativeListener,
  voiceInputShortcutNeedsWindowsNativeListener,
  voiceInputAccelerator,
  type VoiceInputSettings,
  type VoiceInputShortcut,
} from '../../shared/voiceInputData.js';
import {
  MacModifierShortcutListener,
  getMacInputMonitoringPermissionSnapshot,
  requestMacInputMonitoringPermission,
  type MacInputMonitoringPermissionSnapshot,
} from './MacModifierShortcutListener.js';
import { LinuxShortcutPress } from './LinuxShortcutPress.js';
import { WindowsFunctionKeyShortcutListener } from './WindowsFunctionKeyShortcutListener.js';
import { LinuxX11FunctionKeyShortcutListener } from './LinuxX11FunctionKeyShortcutListener.js';
import {
  computeOverlayPositionRatio,
  isBoundsCenterOnDisplay,
  normalizeFocusedWindowFrame,
  resolveDraggedOverlayBounds,
  resolveOverlayInitialBounds,
  type OverlayPlacementDisplay,
} from './overlayPlacement.js';
import { voiceInputOverlayPositionStore } from './overlayPositionStore.js';
import { voiceInputDataStore } from './VoiceInputDataStore.js';
import { getAppShortcutStore } from '../app-shortcuts';
import { findVoiceInputOverrideConflict } from '../../shared/appShortcuts';
import { installWindowHiddenBroadcast } from '../windowHiddenBroadcast.js';
import {
  resolveNativeVoiceActivation,
  type NativeVoiceActivationSource,
} from './nativeVoiceActivation.js';
import {
  assertHelperCommandSucceeded,
  waitForSpawnedProcess,
} from './macHelperProcess.js';
import {
  executeWindowsGuardedPaste,
  windowsTextInsertionClient,
} from './windowsTextInsertion.js';
import {
  executeLinuxX11GuardedPaste,
  linuxTextInsertionClient,
} from './linuxTextInsertion.js';
import {
  CLIPBOARD_SNAPSHOT_UNSUPPORTED_DETAIL,
  executeLinuxHyprlandGuardedPaste,
  isHyprlandVoiceAutoPasteEnvironment,
  linuxHyprlandTextInsertionClient,
} from './linuxHyprlandTextInsertion.js';
import { ShortcutHoldPhaseController } from './ShortcutHoldPhaseController.js';
import {
  waylandVoiceClipboard,
  type WaylandSystemClipboardSnapshot,
} from './waylandClipboard.js';
import { t } from '../i18n.desktop.js';
import { showWaylandCopiedToClipboardHint } from './waylandCopyHint.js';
import { resolveWaylandVoicePreferredTrigger } from '../../shared/waylandGlobalShortcuts.js';
import {
  isWaylandGlobalShortcutsEnvironment,
  waylandGlobalShortcutsService,
} from '../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js';

const log = createLogger('voice-input-global');
const DISABLE_GLOBAL_SHORTCUTS = process.env.XDT_DISABLE_GLOBAL_SHORTCUTS === '1';
type GlobalVoiceInputShortcutPhase = 'start' | 'tap' | 'end' | 'cancel';

const modifierShortcutRecordingWebContentsIds = new Set<number>();
const modifierShortcutRecordingCleanupWebContentsIds = new Set<number>();
const modifierShortcutRecordingSessionIds = new Set<number>();
const activeInlineVoiceInputWebContentsIds = new Set<number>();
const activeInlineVoiceInputCleanupWebContentsIds = new Set<number>();
let escapeLayerSeq = 0;
let overlayEscapePresentedSeq = 0;
const foregroundLightboxSeqByWebContents = new Map<number, Map<number, number>>();
const MAX_TRACKED_LIGHTBOX_LAYERS = 64;
const foregroundLightboxCleanupWebContentsIds = new Set<number>();

function hasActiveShortcutRecordingSession(): boolean {
  return modifierShortcutRecordingSessionIds.size > 0;
}

let nativeActivationOwner: NativeVoiceActivationSource | null = null;

function handleNativeGlobalShortcutPhase(
  phase: GlobalVoiceInputShortcutPhase,
  source: NativeVoiceActivationSource = 'shortcut',
): void {
  const next = resolveNativeVoiceActivation(
    nativeActivationOwner,
    phase,
    source,
    hasActiveShortcutRecordingSession(),
  );
  nativeActivationOwner = next.owner;
  if (!next.deliver) {
    log.debug('ignoring native voice activation', { phase, source });
    return;
  }
  log.debug('native global shortcut triggered', { phase, source });
  if (phase === 'tap') {
    handleGlobalVoiceInputShortcutTap();
  } else if (phase === 'start') {
    handleGlobalVoiceInputShortcut('start');
  } else if (phase === 'cancel') {
    handleGlobalVoiceInputShortcutCancel();
  } else {
    handleGlobalVoiceInputShortcutSubmit();
  }
}

function releaseVoiceAccelerator(accelerator: string): void {
  globalShortcut.unregister(accelerator);
  voiceShortcutRegistration.emit('released', accelerator);
}

const linuxShortcutPress = new LinuxShortcutPress(
  (accelerator) => linuxTextInsertionClient.shortcutState(accelerator),
  handleNativeGlobalShortcutPhase,
);

function abandonNativeShortcutAfterRestartLimit(): void {
  const hadAccelerator = Boolean(registeredAccelerator);
  if (registeredAccelerator) {
    releaseVoiceAccelerator(registeredAccelerator);
    registeredAccelerator = null;
  }
  registeredShortcut = null;
  registeredNativeShortcutLabel = null;
  registeredNativeShortcutKey = null;
  if (hadAccelerator) notifyVoiceShortcutRegistrationChanged();
  notifyPendingShortcutRecoveryFailed();
}

let registeredMacHotKey: MacModifierShortcutListener | null = null;

const macModifierShortcutListener = new MacModifierShortcutListener({
  onTrigger: handleNativeGlobalShortcutPhase,
  onRestartLimitReached: abandonNativeShortcutAfterRestartLimit,
  onKeys: (keys) => {
    for (const webContentsId of Array.from(modifierShortcutRecordingWebContentsIds)) {
      const window = BrowserWindow.getAllWindows()
        .find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === webContentsId);
      if (!window) {
        modifierShortcutRecordingWebContentsIds.delete(webContentsId);
        continue;
      }
      window.webContents.send('voice-input:modifier-shortcut-keys', { keys });
    }
  },
});

const windowsFunctionKeyShortcutListener = new WindowsFunctionKeyShortcutListener({
  onTrigger: handleNativeGlobalShortcutPhase,
  onRestartLimitReached: abandonNativeShortcutAfterRestartLimit,
});

const linuxX11FunctionKeyShortcutListener = new LinuxX11FunctionKeyShortcutListener({
  onTrigger: handleNativeGlobalShortcutPhase,
  onRestartLimitReached: abandonNativeShortcutAfterRestartLimit,
});

const waylandPortalHoldController = new ShortcutHoldPhaseController({
  onTrigger: (phase) => {
    if (phase === 'end') {
      waylandGlobalShortcutsService.clearActiveShortcuts();
    }
    handleNativeGlobalShortcutPhase(phase, 'shortcut');
  },
});
let disposeWaylandPortalShortcut: (() => void) | null = null;

type PendingHyprlandClipboardRestore = {
  timer: ReturnType<typeof setTimeout>;
  snapshot: WaylandSystemClipboardSnapshot;
  expectedTemporaryText: string;
};

let pendingHyprlandClipboardRestore: PendingHyprlandClipboardRestore | null = null;

function clearPendingHyprlandClipboardRestore(): void {
  if (pendingHyprlandClipboardRestore) {
    clearTimeout(pendingHyprlandClipboardRestore.timer);
    pendingHyprlandClipboardRestore = null;
  }
}

function takePendingHyprlandClipboardRestore(): PendingHyprlandClipboardRestore | null {
  const pending = pendingHyprlandClipboardRestore;
  if (!pending) return null;
  clearTimeout(pending.timer);
  pendingHyprlandClipboardRestore = null;
  return pending;
}

function isPendingHyprlandTemporaryTextSnapshot(
  snapshot: WaylandSystemClipboardSnapshot,
  pending: PendingHyprlandClipboardRestore | null,
): boolean {
  return Boolean(
    pending &&
    snapshot.kind === 'native' &&
    snapshot.content.text === pending.expectedTemporaryText &&
    !snapshot.content.html &&
    !snapshot.content.rtf &&
    !snapshot.content.png &&
    !snapshot.content.url,
  );
}

function scheduleHyprlandClipboardRestore(
  snapshot: WaylandSystemClipboardSnapshot,
  expectedTemporaryText: string,
  delayMs: number,
): void {
  clearPendingHyprlandClipboardRestore();
  if (snapshot.kind === 'unsupported') return;
  const timer = setTimeout(() => {
    if (pendingHyprlandClipboardRestore?.timer === timer) {
      pendingHyprlandClipboardRestore = null;
    }
    void waylandVoiceClipboard
      .restoreSystemSnapshot(snapshot, expectedTemporaryText)
      .catch((error) => {
        log.debug('Hyprland system clipboard restore failed', {
          error: stringifyError(error),
        });
      });
  }, delayMs);
  timer.unref?.();
  pendingHyprlandClipboardRestore = { timer, snapshot, expectedTemporaryText };
}

export function releaseActiveGlobalVoiceInputShortcut(): void {
  linuxShortcutPress.stop();
  registeredMacHotKey?.releaseActiveTrigger();
  macModifierShortcutListener.releaseActiveTrigger();
  windowsFunctionKeyShortcutListener.releaseActiveTrigger();
  linuxX11FunctionKeyShortcutListener.releaseActiveTrigger();
  waylandGlobalShortcutsService.clearActiveShortcuts();
  waylandPortalHoldController.releaseIfPressed();
}

export function triggerGlobalVoiceInputFromHardware(phase: GlobalVoiceInputShortcutPhase): void {
  handleNativeGlobalShortcutPhase(phase, 'hardware');
}

type VoiceInputGlobalResult =
  | { ok: true }
  | { ok: false; error: string; errorCode?: VoiceInputGlobalErrorCode };

type VoiceInputSettingsUpdateResult =
  | { ok: true; settings: VoiceInputSettings; pendingInputMonitoring?: boolean }
  | { ok: false; error: string; errorCode?: VoiceInputGlobalErrorCode };

type VoiceInputGlobalErrorCode =
  | 'empty'
  | 'unavailable'
  | 'unconfirmed'
  | 'permission'
  | 'appNotAllowed'
  | 'copiedToClipboard'
  | 'clipboardUnconfirmed'
  | 'failed'
  | 'superseded';

export type VoiceInputPermissionSnapshot =
  | { ok: true; status: string }
  | { ok: false; status: string; error: string };

type VoiceInputInputMonitoringRequestResult = { ok: true; status: string };

type ClipboardSnapshot = {
  formats: string[];
  text: string;
  html: string;
  rtf: string;
  bookmark: { title: string; url: string } | null;
  image: NativeImage | null;
  buffers: Array<{ format: string; buffer: Buffer }>;
};

type MacPasteTarget = {
  processName: string;
  bundleId: string;
  pid?: number;
  hwnd?: string;
  xid?: string;
  hyprAddress?: string;
  wmClass?: string[];
};

type MacPasteContext = {
  selectionBefore: string;
  selectedText: string;
  selectionAfter: string;
  fullFieldContent?: string | null;
  fullFieldContentTruncated?: boolean;
  totalChars?: number;
  selectionLocation?: number | null;
  selectionLength?: number | null;
  focusedRole?: string;
  contextSource?: string;
};

type MacTextInsertionHelperResult = {
  ok?: boolean;
  target?: MacPasteTarget;
  context?: MacPasteContext;
  method?: string;
  timings?: Record<string, number>;
  status?: string;
  outcome?: 'verified_success' | 'verified_failure' | 'unconfirmed' | string;
  reason?: string;
  error?: string | null;
  targetApp?: string;
  targetBundleId?: string;
  targetPid?: number;
  commandIssued?: boolean;
  commandTargetApp?: string;
  commandTargetBundleId?: string;
  providerRequested?: boolean;
  requestedTypes?: string[];
  restoredClipboard?: boolean;
  focusedRole?: string;
  beforeChars?: number;
  afterChars?: number;
  beforeSelectedRange?: string;
  afterSelectedRange?: string;
  beforeNumberOfCharacters?: number;
  afterNumberOfCharacters?: number;
  enhancedAxAttempted?: boolean;
  enhancedAxHelped?: boolean;
  event?: string;
  frame?: unknown;
  frameSource?: string;
};

const OVERLAY_QUERY = 'view=voice-input-overlay';
const OVERLAY_CARD_WIDTH = 496;
const OVERLAY_CARD_ESTIMATED_HEIGHT = 132;
const OVERLAY_SHADOW_PADDING = 52;
const OVERLAY_WIDTH = OVERLAY_CARD_WIDTH + OVERLAY_SHADOW_PADDING * 2;
const OVERLAY_HEIGHT = OVERLAY_CARD_ESTIMATED_HEIGHT + OVERLAY_SHADOW_PADDING * 2;
const OVERLAY_VERTICAL_PLACEMENT = 0.86;
const OVERLAY_EDGE_PADDING = 24;
const OVERLAY_SNAP_THRESHOLD_X = 48;
const OVERLAY_FOCUSED_DISPLAY_DEADLINE_MS = 90;
const DICTIONARY_TOAST_QUERY = 'view=voice-input-dictionary-toast';
const DICTIONARY_TOAST_CARD_WIDTH = 400;
const DICTIONARY_TOAST_CARD_ESTIMATED_HEIGHT = 44;
const DICTIONARY_TOAST_SHADOW_PADDING = 34;
const DICTIONARY_TOAST_WIDTH = DICTIONARY_TOAST_CARD_WIDTH + DICTIONARY_TOAST_SHADOW_PADDING * 2;
const DICTIONARY_TOAST_HEIGHT = DICTIONARY_TOAST_CARD_ESTIMATED_HEIGHT + DICTIONARY_TOAST_SHADOW_PADDING * 2;
const DICTIONARY_TOAST_DURATION_MS = 5000;
const MAC_ACCESSIBILITY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MAC_INPUT_MONITORING_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent';
const DICTIONARY_TOAST_MAX_ENTRIES = 10;
const DICTIONARY_TOAST_MAX_TERM_CHARS = 120;
const OVERLAY_IDLE_BOUNDS: Rectangle = {
  x: -32000,
  y: -32000,
  width: OVERLAY_WIDTH,
  height: OVERLAY_HEIGHT,
};
const MAC_CORE_EDITING_SHORTCUTS = new Set(['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyZ', 'Comma']);
const DEFAULT_COMMAND_TIMEOUT_MS = 2500;
const MAC_TEXT_INSERTION_HELPER_PASTE_TIMEOUT_MS = 5000;
const CLIPBOARD_RESTORE_DELAY_MS = 600;
const LINUX_X11_CLIPBOARD_RESTORE_DELAY_MS = 1200;
const OVERLAY_CANCEL_ACCELERATOR = 'Escape';
const PASTE_DEBUG_TAG = '[global-paste-debug]';
const EXTERNAL_DICTIONARY_TEXT_DEBUG = !app.isPackaged;
const MAC_TEXT_INSERTION_HELPER_RESOURCE = path.join('tools', 'voice-input', 'xdt-macos-text-insertion-helper');
const MAC_TEXT_INSERTION_HELPER_SOURCE_RELATIVE = path.join('native', 'voice-input', 'macos-text-insertion-helper.swift');

let registered = false;
let registeredAccelerator: string | null = null;
let registeredShortcut: VoiceInputShortcut | null = null;
let registeredNativeShortcutLabel: string | null = null;
let registeredNativeShortcutKey: string | null = null;
let releaseOverlayCancel: (() => void) | null = null;
let overlayWindow: BrowserWindow | null = null;
let overlayLoaded = false;
let overlayPresentationActive = false;
let pendingOverlayStart: { shortcutInvokedAt: number } | null = null;
let pendingModifierOverlaySubmit = false;
let pendingModifierOverlaySuppressNextTap = false;
let pendingModifierOverlaySuppressNextRelease = false;
let overlayPasteTarget: MacPasteTarget | null = null;
let overlayPasteTargetPromise: Promise<MacPasteTarget | null> | null = null;
let overlayPasteContext: MacPasteContext | null = null;
let cachedInputMonitoringPermission: MacInputMonitoringPermissionSnapshot | null = null;
let dictionaryToastWindow: BrowserWindow | null = null;
let dictionaryToastCloseTimer: NodeJS.Timeout | null = null;
let overlayDragSession: { startBounds: Rectangle; startCursor: Point } | null = null;
let lastPresentedOverlayBounds: Rectangle | null = null;
const pendingDictionaryToastAnchors: DictionaryToastAnchor[] = [];
const DICTIONARY_TOAST_ANCHOR_MAX_ENTRIES = 8;
let overlayPresentationSeq = 0;
let overlayPresentationAwaitingShow = false;
let win32OverlayNeedsRecreateOnShow = false;

type ExternalDictionaryLearningWatch = {
  id: string;
  target: MacPasteTarget;
  context: MacPasteContext | null;
  insertedText: string;
  rawTranscriptText?: string;
  createdAt: number;
  lastActivityAt: number;
  timers: NodeJS.Timeout[];
  completed: boolean;
  inspecting: boolean;
  toastAnchor: DictionaryToastAnchor | null;
  pendingEdit?: {
    editedText: string;
    detectedAt: number;
    reason: string;
  };
};

export type DictionaryToastEntryPayload = {
  entryId: string;
  term: string;
};

export type DictionaryToastAnchor = {
  bounds: Rectangle;
  presentationSeq: number;
};

type DictionaryToastPayload = {
  entries: DictionaryToastEntryPayload[];
  anchor: DictionaryToastAnchor | null;
};

const EXTERNAL_DICTIONARY_LEARNING_POLL_DELAYS_MS = [2500, 6500, 14000];
const EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS = VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS;
const EXTERNAL_DICTIONARY_LEARNING_IDLE_POLL_MS = 1000;
const EXTERNAL_DICTIONARY_LEARNING_TRANSIENT_SKIP_REASONS = new Set([
  'empty_window',
  'empty_edited_text',
  'unchanged',
  'inserted_text_still_present',
]);
const EXTERNAL_DICTIONARY_LEARNING_PENDING_FINALIZE_REASONS = new Set([
  'capture_missing_context',
  'empty_window',
  'empty_edited_text',
]);
let externalDictionaryLearningWatch: ExternalDictionaryLearningWatch | null = null;
const FOCUSED_WINDOW_SHORTCUT_CLAIM_TIMEOUT_MS = 120;
let focusedWindowShortcutClaimSeq = 0;
let pendingFocusedWindowShortcutClaim: {
  id: string;
  webContentsId: number;
  phase?: Extract<GlobalVoiceInputShortcutPhase, 'start'>;
  timer: ReturnType<typeof setTimeout>;
  modifierEndQueued?: boolean;
  modifierTapQueued?: boolean;
} | null = null;
let activeFocusedShortcutPressWebContentsId: number | null = null;
let overlayPrewarmAttempt = 0;
let overlayPrewarmSkippedUntilReady = false;

export function prewarmGlobalVoiceInputOverlay(): void {
  if (!(registeredAccelerator ?? registeredNativeShortcutLabel)) return;
  if (getOverlayWindow()) return;
  const attempt = ++overlayPrewarmAttempt;
  void canGlobalVoiceInputOverlayStartDictation().then((canStart) => {
    if (attempt !== overlayPrewarmAttempt) return;
    const shortcutLabel = registeredAccelerator ?? registeredNativeShortcutLabel;
    if (!shortcutLabel || getOverlayWindow()) return;
    if (!canStart) {
      overlayPrewarmSkippedUntilReady = true;
      log.info('global overlay prewarm skipped: no ready dictation path', { shortcut: shortcutLabel });
      return;
    }
    overlayPrewarmSkippedUntilReady = false;
    const window = createOverlayWindow(Date.now());
    setOverlayIdlePresentationState(window);
    if (process.platform === 'win32') {
      windowsTextInsertionClient.prewarm();
    } else if (isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
      linuxTextInsertionClient.prewarm();
    }
    log.info('global overlay prewarmed', {
      shortcut: shortcutLabel,
      windowId: window.id,
    });
  });
}

function handleOverlayReadinessChange(ready: boolean): void {
  if (!ready) {
    if (process.platform !== 'darwin' || !(registeredAccelerator ?? registeredNativeShortcutLabel)) return;
    overlayPrewarmAttempt += 1;
    overlayPrewarmSkippedUntilReady = true;
    const window = getOverlayWindow();
    if (window && !pendingOverlayStart && !overlayPresentationActive && !overlayPasteTargetPromise && !window.isVisible()) {
      destroyOverlayWindow();
    }
    return;
  }
  if (!overlayPrewarmSkippedUntilReady) return;
  overlayPrewarmSkippedUntilReady = false;
  setImmediate(() => prewarmGlobalVoiceInputOverlay());
}

export function isGlobalVoiceInputOverlayVisible(): boolean {
  return isOverlayPresentationOpen(getOverlayWindow());
}

function isOverlayPresentationOpen(overlay: BrowserWindow | null): boolean {
  if (!overlay || overlay.isDestroyed()) return false;
  if (!overlayPresentationActive) return false;
  return overlay.isVisible() || overlayPresentationAwaitingShow;
}

export function getGlobalOverlayPasteContext(): MacPasteContext | null {
  return overlayPasteContext;
}

export function getGlobalOverlayPasteTarget(): MacPasteTarget | null {
  return overlayPasteTarget;
}

export async function awaitGlobalOverlayPasteContext(
  options?: { timeoutMs?: number },
): Promise<MacPasteContext | null> {
  const snapshot = await awaitGlobalOverlayPasteSnapshot(options);
  return snapshot.context;
}

export async function awaitGlobalOverlayPasteSnapshot(
  options?: { timeoutMs?: number },
): Promise<{ context: MacPasteContext | null; target: MacPasteTarget | null }> {
  if (overlayPasteContext && overlayPasteTarget) {
    return { context: overlayPasteContext, target: overlayPasteTarget };
  }
  if (!overlayPasteTargetPromise) {
    return { context: overlayPasteContext, target: overlayPasteTarget };
  }
  const timeoutMs = options?.timeoutMs ?? 800;
  await Promise.race([
    overlayPasteTargetPromise.catch(() => null),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return { context: overlayPasteContext, target: overlayPasteTarget };
}

export function isGlobalVoiceInputOverlaySender(sender: Electron.WebContents): boolean {
  const window = getOverlayWindow();
  if (!window || window.isDestroyed()) return false;
  return window.webContents === sender;
}

export function getVoiceInputAccessibilityPermissionSnapshot(): VoiceInputPermissionSnapshot {
  if (process.platform !== 'darwin') {
    return { ok: true, status: 'not-required' };
  }
  const granted = systemPreferences.isTrustedAccessibilityClient(false);
  if (granted) {
    return { ok: true, status: 'granted' };
  }
  return {
    ok: false,
    status: 'denied',
    error: 'Accessibility permission is required for automatic voice input.',
  };
}

export function getVoiceInputInputMonitoringPermissionCachedSnapshot(): VoiceInputPermissionSnapshot {
  if (process.platform !== 'darwin') {
    return { ok: true, status: 'not-required' };
  }
  return cachedInputMonitoringPermission ?? {
    ok: false,
    status: 'unknown',
    error: 'Input Monitoring permission status has not been checked yet.',
  };
}

export async function refreshVoiceInputInputMonitoringPermissionSnapshot(): Promise<VoiceInputPermissionSnapshot> {
  cachedInputMonitoringPermission = await getMacInputMonitoringPermissionSnapshot();
  return cachedInputMonitoringPermission;
}

const MAC_NATIVE_LISTENER_FAILURE_MESSAGE = 'Could not start the voice input shortcut listener.';

type MacNativeListenerStartResult =
  | { ok: true }
  | { ok: false; error: string; superseded?: true };

const MAX_SUPERSEDED_START_HANDOFFS = 5;

async function resolveSupersededRecordingStart(
  superseded: MacNativeListenerStartResult,
): Promise<MacNativeListenerStartResult> {
  for (let handoff = 0; handoff < MAX_SUPERSEDED_START_HANDOFFS; handoff += 1) {
    const pending = macModifierShortcutListener.pendingStartResult();
    if (!pending) {
      if (macModifierShortcutListener.isReady()) return { ok: true };
      return { ok: false, error: 'Modifier shortcut listener did not start.' };
    }
    let result: MacNativeListenerStartResult;
    try {
      result = await pending;
    } catch (error) {
      log.warn('shared listener start threw while a superseded recorder was waiting', {
        error: stringifyError(error),
      });
      return { ok: false, error: MAC_NATIVE_LISTENER_FAILURE_MESSAGE };
    }
    if (result.ok || !result.superseded) return result;
  }
  log.warn('gave up following superseded listener start handoffs');
  return superseded;
}

async function startMacNativeListener(
  start: () => Promise<MacNativeListenerStartResult>,
): Promise<MacNativeListenerStartResult> {
  try {
    return await start();
  } catch (error) {
    log.warn('native shortcut listener threw while starting', { error: stringifyError(error) });
    return { ok: false, error: MAC_NATIVE_LISTENER_FAILURE_MESSAGE };
  }
}

async function classifyMacNativeListenerFailure(): Promise<VoiceInputGlobalErrorCode> {
  if (process.platform !== 'darwin') return 'failed';
  const snapshot = await refreshVoiceInputInputMonitoringPermissionSnapshot();
  return snapshot.ok || snapshot.status !== 'denied' ? 'failed' : 'permission';
}

export function registerActiveInlineVoiceInputWebContents(sender: WebContents): void {
  if (isGlobalVoiceInputOverlaySender(sender)) return;
  activeInlineVoiceInputWebContentsIds.add(sender.id);
  if (activeInlineVoiceInputCleanupWebContentsIds.has(sender.id)) return;
  const webContentsId = sender.id;
  activeInlineVoiceInputCleanupWebContentsIds.add(webContentsId);
  onceWebContentsEvent(sender, 'destroyed', () => {
    activeInlineVoiceInputCleanupWebContentsIds.delete(webContentsId);
    activeInlineVoiceInputWebContentsIds.delete(webContentsId);
  });
}

export function unregisterActiveInlineVoiceInputWebContents(webContentsId: number): void {
  activeInlineVoiceInputWebContentsIds.delete(webContentsId);
}

function setForegroundLightboxOpenForWebContents(sender: WebContents, layerId: number, open: boolean): void {
  if (isGlobalVoiceInputOverlaySender(sender)) return;
  const webContentsId = sender.id;
  const layers = foregroundLightboxSeqByWebContents.get(webContentsId);
  if (!open) {
    layers?.delete(layerId);
    if (layers?.size === 0) foregroundLightboxSeqByWebContents.delete(webContentsId);
    return;
  }
  if (layers) {
    if (layers.has(layerId) || layers.size >= MAX_TRACKED_LIGHTBOX_LAYERS) return;
    layers.set(layerId, ++escapeLayerSeq);
  } else {
    foregroundLightboxSeqByWebContents.set(webContentsId, new Map([[layerId, ++escapeLayerSeq]]));
  }
  if (foregroundLightboxCleanupWebContentsIds.has(webContentsId)) return;
  foregroundLightboxCleanupWebContentsIds.add(webContentsId);
  const clear = (): void => {
    foregroundLightboxSeqByWebContents.delete(webContentsId);
  };
  onWebContentsEvent(
    sender, 'did-start-navigation',
    (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) clear();
    },
  );
  onWebContentsEvent(sender, 'render-process-gone', clear);
  onceWebContentsEvent(sender, 'destroyed', () => {
    foregroundLightboxCleanupWebContentsIds.delete(webContentsId);
    clear();
  });
}

export type GlobalVoiceInputIpcDeps = {
  getMainWindow: () => BrowserWindow | null;
  isSecondaryAppWindow: (win: BrowserWindow) => boolean;
};

function appShellTopLevelSenderWindow(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): BrowserWindow | null {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  const isWindowTopLevelSender = Boolean(
    senderWindow &&
    !senderWindow.isDestroyed() &&
    event.sender === senderWindow.webContents &&
    event.senderFrame === senderWindow.webContents.mainFrame,
  );
  if (!senderWindow || !isWindowTopLevelSender) return null;
  const mainWindow = deps.getMainWindow();
  const isMainWindow = Boolean(mainWindow && !mainWindow.isDestroyed() && senderWindow === mainWindow);
  if (!isMainWindow && !deps.isSecondaryAppWindow(senderWindow)) return null;
  return senderWindow;
}

function assertVoiceShortcutRecordingSender(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): void {
  assertTrustedAppRendererEvent(event);
  if (appShellTopLevelSenderWindow(event, deps) === null) {
    throwIpcError(
      'PERMISSION_DENIED',
      'Shortcut recording is only available to app shell windows',
    );
  }
}

function assertVoiceSettingsWindowSender(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): void {
  assertTrustedAppRendererEvent(event);
  const senderWindow = appShellTopLevelSenderWindow(event, deps);
  if (senderWindow === null || !senderWindow.isFocused()) {
    throwIpcError(
      'PERMISSION_DENIED',
      'Input Monitoring permission is only available to the focused app shell window',
    );
  }
}

let shortcutMutationChain: Promise<unknown> = Promise.resolve();

function queueShortcutMutation<T>(task: () => Promise<T>): Promise<T> {
  const run = shortcutMutationChain.then(task, task);
  shortcutMutationChain = run.then(() => undefined, () => undefined);
  return run;
}

const PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS = 5_000;
let lastPendingShortcutRecoveryAt = 0;
let pendingShortcutRecoveryRunning = false;

type PendingShortcutRecoveryTarget =
  | { kind: 'nothing-to-do' }
  | { kind: 'wait-for-pending-start' }
  | { kind: 'register'; shortcut: VoiceInputShortcut };

function pendingNativeShortcutRecoveryTarget(): PendingShortcutRecoveryTarget {
  if (modifierShortcutRecordingSessionIds.size > 0) return { kind: 'nothing-to-do' };
  const shortcut = voiceInputDataStore.getSettings().shortcut;
  if (!shortcut || !voiceInputShortcutNeedsMacNativeListener(shortcut, process.platform)) {
    return { kind: 'nothing-to-do' };
  }
  if (macModifierShortcutListener.isRunning()) {
    const shortcutKey = stableVoiceInputShortcutKey(shortcut);
    if (registeredNativeShortcutKey === shortcutKey) {
      return macModifierShortcutListener.isReady()
        ? { kind: 'nothing-to-do' }
        : { kind: 'wait-for-pending-start' };
    }
    if (registeredNativeShortcutKey === null) return { kind: 'wait-for-pending-start' };
  }
  return { kind: 'register', shortcut };
}

let pendingShortcutRecoveryFailure = false;
const shortcutRecoveryFailureConsumers = new Set<number>();

function clearPendingShortcutRecoveryFailure(): void {
  if (!pendingShortcutRecoveryFailure && shortcutRecoveryFailureConsumers.size === 0) return;
  pendingShortcutRecoveryFailure = false;
  shortcutRecoveryFailureConsumers.clear();
}

function notifyPendingShortcutRecoveryFailed(): void {
  pendingShortcutRecoveryFailure = true;
  for (const window of BrowserWindow.getAllWindows()) {
    try {
      window.webContents.send('voice-input:shortcut-recovery-failed');
    } catch {
    }
  }
}

let pendingShortcutRecoveryRetryTimer: NodeJS.Timeout | null = null;

function schedulePendingShortcutRecoveryRetry(delayMs: number): void {
  if (pendingShortcutRecoveryRetryTimer) return;
  pendingShortcutRecoveryRetryTimer = setTimeout(() => {
    pendingShortcutRecoveryRetryTimer = null;
    void recoverPendingNativeShortcutRegistration();
  }, Math.max(0, delayMs));
}

async function recoverPendingNativeShortcutRegistration(): Promise<void> {
  if (DISABLE_GLOBAL_SHORTCUTS) return;
  if (process.platform !== 'darwin') return;
  if (pendingShortcutRecoveryRunning) {
    schedulePendingShortcutRecoveryRetry(PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS);
    return;
  }
  const target = pendingNativeShortcutRecoveryTarget();
  if (target.kind === 'nothing-to-do') return;
  if (target.kind === 'wait-for-pending-start') {
    schedulePendingShortcutRecoveryRetry(PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS);
    return;
  }
  const now = Date.now();
  if (now - lastPendingShortcutRecoveryAt < PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS) {
    schedulePendingShortcutRecoveryRetry(PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS - (now - lastPendingShortcutRecoveryAt));
    return;
  }
  lastPendingShortcutRecoveryAt = now;
  pendingShortcutRecoveryRunning = true;
  try {
    const snapshot = await refreshVoiceInputInputMonitoringPermissionSnapshot();
    if (!snapshot.ok && snapshot.status !== 'denied') {
      const revalidated = pendingNativeShortcutRecoveryTarget();
      if (revalidated.kind === 'wait-for-pending-start') {
        schedulePendingShortcutRecoveryRetry(PENDING_SHORTCUT_RECOVERY_MIN_INTERVAL_MS);
        return;
      }
      if (revalidated.kind !== 'register') {
        log.debug('pending native shortcut recovery target changed while checking permission');
        return;
      }
      log.warn('pending native shortcut recovery failed: permission status unavailable', {
        status: snapshot.status,
      });
      notifyPendingShortcutRecoveryFailed();
      return;
    }
    if (!snapshot.ok || snapshot.status !== 'granted') return;
    const result = await queueShortcutMutation(async () => {
      const queued = pendingNativeShortcutRecoveryTarget();
      if (queued.kind !== 'register') return null;
      return setVoiceInputGlobalShortcut(queued.shortcut);
    });
    if (!result) {
      log.debug('pending native shortcut recovery skipped: settings changed while checking permission');
      return;
    }
    if (result.ok) {
      log.info('pending native shortcut re-registered after permission was granted');
      clearPendingShortcutRecoveryFailure();
      return;
    }
    if (result.errorCode === 'superseded') return;
    if (result.errorCode === 'permission') {
      log.info('pending native shortcut still awaiting Input Monitoring after a granted preflight');
      return;
    }
    log.warn('pending native shortcut recovery failed', { errorCode: result.errorCode });
    notifyPendingShortcutRecoveryFailed();
  } catch (error) {
    log.warn('pending native shortcut recovery threw', { error: stringifyError(error) });
  } finally {
    pendingShortcutRecoveryRunning = false;
  }
}

function markModifierShortcutRecordingSession(sender: WebContents): void {
  if (modifierShortcutRecordingSessionIds.has(sender.id)) return;
  modifierShortcutRecordingSessionIds.add(sender.id);
  registerModifierShortcutRecordingCleanup(sender);
}

function registerModifierShortcutRecordingCleanup(sender: WebContents): void {
  if (modifierShortcutRecordingCleanupWebContentsIds.has(sender.id)) return;
  const webContentsId = sender.id;
  modifierShortcutRecordingCleanupWebContentsIds.add(webContentsId);
  onceWebContentsEvent(sender, 'destroyed', () => {
    modifierShortcutRecordingCleanupWebContentsIds.delete(webContentsId);
    modifierShortcutRecordingSessionIds.delete(webContentsId);
    modifierShortcutRecordingWebContentsIds.delete(webContentsId);
    if (modifierShortcutRecordingWebContentsIds.size === 0) {
      macModifierShortcutListener.stopKeyCapture();
    }
  });
}

export function registerGlobalVoiceInputIpc(deps: GlobalVoiceInputIpcDeps): void {
  if (registered) return;
  registered = true;

  if (DISABLE_GLOBAL_SHORTCUTS) {
    log.info('global voice input and region screenshot shortcuts skipped (XDT_DISABLE_GLOBAL_SHORTCUTS=1)');
  } else if (isWaylandGlobalShortcutsEnvironment()) {
    disposeWaylandPortalShortcut?.();
    disposeWaylandPortalShortcut = waylandGlobalShortcutsService.registerShortcutHandler('voice-input', {
      onActivated: () => {
        if (waylandPortalHoldController.isPressed()) return;
        waylandPortalHoldController.setPressed(true);
      },
      onDeactivated: () => waylandPortalHoldController.setPressed(false),
      onInterrupted: (reason) => {
        log.info('releasing active Wayland voice hold after portal interruption', { reason });
        waylandPortalHoldController.releaseIfPressed();
      },
    });
    void waylandGlobalShortcutsService.start({
      id: 'voice-input',
      description: t('settings.voiceInput.title'),
      preferredTrigger: resolveWaylandVoicePreferredTrigger(
        voiceInputDataStore.getSettings().shortcut,
      ),
    });
  }

  onVoiceInputReadinessChanged(handleOverlayReadinessChange);

  app.on('browser-window-focus', () => {
    void recoverPendingNativeShortcutRegistration();
  });

  ipcMain.handle(
    'voice-input:global-shortcut:set',
    async (
      event,
      shortcut: VoiceInputShortcut | null | undefined,
      options?: { suspend?: true },
    ): Promise<VoiceInputGlobalResult> => {
      const nextShortcut = shortcut ?? null;
      const suspending = options?.suspend === true;
      if (suspending) {
        assertVoiceShortcutRecordingSender(event, deps);
        markModifierShortcutRecordingSession(event.sender);
      }
      return queueShortcutMutation(async () => {
        if (!suspending) {
          const storedShortcut = voiceInputDataStore.getSettings().shortcut;
          const storedKey = storedShortcut ? stableVoiceInputShortcutKey(storedShortcut) : null;
          const nextKey = nextShortcut ? stableVoiceInputShortcutKey(nextShortcut) : null;
          if (storedKey !== nextKey) {
            log.debug('ignoring stale global shortcut sync', { code: nextShortcut?.code ?? null });
            return { ok: true };
          }
          if (modifierShortcutRecordingSessionIds.size > 0) {
            log.debug('ignoring global shortcut sync while a recording is in progress');
            return { ok: true };
          }
        }
        const result = await setVoiceInputGlobalShortcut(nextShortcut);
        if (!suspending && result.ok) clearPendingShortcutRecoveryFailure();
        return result;
      });
    },
  );

  ipcMain.handle(
    'voice-input:settings:update-shortcut',
    async (_event, shortcut: VoiceInputShortcut | null | undefined): Promise<VoiceInputSettingsUpdateResult> => {
      return queueShortcutMutation(async (): Promise<VoiceInputSettingsUpdateResult> => {
        const nextShortcut = shortcut ?? null;
        if (nextShortcut && findVoiceInputOverrideConflict(nextShortcut, getAppShortcutStore().getOverrides())) {
          return { ok: false, error: 'Voice input shortcut conflicts with a customized app shortcut.' };
        }
        return withPendingVoiceShortcutCandidate(nextShortcut, async (replaceCandidate) => {
          if (process.platform === 'linux' && !supportsGlobalVoiceShortcut(process.platform, process.env)) {
            if (nextShortcut && (isReservedGlobalShortcut(nextShortcut) || !supportsFocusedVoiceInputShortcut(nextShortcut))) {
              return { ok: false, error: 'Choose a key combination or a function key for dictation in a Cindy input field.' };
            }
            return { ok: true, settings: voiceInputDataStore.updateSettings({ shortcut: nextShortcut }) };
          }
          const previousShortcut = registeredShortcut;
          const registration = await setVoiceInputGlobalShortcut(nextShortcut);
          if (!registration.ok && registration.errorCode !== 'permission') return registration;
          if (!registration.ok) {
            await setVoiceInputGlobalShortcut(null);
          }
          clearPendingShortcutRecoveryFailure();
          let settings: VoiceInputSettings;
          try {
            settings = voiceInputDataStore.updateSettings({ shortcut: nextShortcut });
          } catch (error) {
            replaceCandidate(previousShortcut);
            const restored = await setVoiceInputGlobalShortcut(previousShortcut);
            if (!restored.ok) log.warn('voice shortcut rollback failed', { error: restored.error });
            throw error;
          }
          return {
            ok: true,
            settings,
            ...(registration.ok ? {} : { pendingInputMonitoring: true }),
          };
        });
      });
    },
  );

  ipcMain.handle(
    'voice-input:modifier-shortcut-recording:start',
    async (event): Promise<VoiceInputGlobalResult> => {
      assertVoiceShortcutRecordingSender(event, deps);
      if (process.platform !== 'darwin') {
        return { ok: false, error: 'Modifier shortcut recording is only available on macOS.' };
      }
      modifierShortcutRecordingWebContentsIds.add(event.sender.id);
      markModifierShortcutRecordingSession(event.sender);
      const started = await startMacNativeListener(() => macModifierShortcutListener.startKeyCapture());
      const result = !started.ok && started.superseded
        ? await resolveSupersededRecordingStart(started)
        : started;
      if (!result.ok && result.superseded) {
        return { ok: false, error: result.error, errorCode: 'superseded' };
      }
      if (!result.ok) {
        modifierShortcutRecordingWebContentsIds.delete(event.sender.id);
        return {
          ok: false,
          error: MAC_NATIVE_LISTENER_FAILURE_MESSAGE,
          errorCode: await classifyMacNativeListenerFailure(),
        };
      }
      return result;
    },
  );

  ipcMain.handle(
    'voice-input:modifier-shortcut-recording:stop',
    (event): VoiceInputGlobalResult => {
      modifierShortcutRecordingWebContentsIds.delete(event.sender.id);
      modifierShortcutRecordingSessionIds.delete(event.sender.id);
      if (modifierShortcutRecordingWebContentsIds.size === 0) {
        macModifierShortcutListener.stopKeyCapture();
      }
      return { ok: true };
    },
  );

  ipcMain.handle(
    'voice-input:global-paste',
    async (_event, payload: { text?: string; rawTranscriptText?: string } | undefined): Promise<VoiceInputGlobalResult> => {
      const text = payload?.text ?? '';
      const rawTranscriptText = payload?.rawTranscriptText?.trim() || undefined;
      if (!text.trim()) {
        return {
          ok: false,
          error: 'No voice input text to paste.',
          errorCode: 'empty',
        };
      }
      log.debug(PASTE_DEBUG_TAG, 'ipc paste request', {
        chars: text.length,
        overlayOpen: Boolean(getOverlayWindow()),
        capturedTarget: describePasteTarget(overlayPasteTarget),
        hasPendingTargetCapture: Boolean(overlayPasteTargetPromise),
      });
      try {
        const pasteOutcome = await pasteTextToFocusedTarget(text, rawTranscriptText);
        if (pasteOutcome === 'copiedToClipboard') {
          return {
            ok: false,
            error: 'Copied to clipboard. Press Ctrl+V to paste.',
            errorCode: 'copiedToClipboard',
          };
        }
        if (pasteOutcome === 'clipboardUnconfirmed') {
          return {
            ok: false,
            error: 'Could not confirm clipboard copy. Click Copy to copy the text manually.',
            errorCode: 'clipboardUnconfirmed',
          };
        }
        return { ok: true };
      } catch (error) {
        const presentation = getPasteErrorPresentation(error);
        log.warn('paste failed', {
          error: presentation.message,
          errorCode: presentation.code,
          detail: presentation.detail,
        });
        return {
          ok: false,
          error: presentation.message,
          errorCode: presentation.code,
        };
      }
    },
  );

  ipcMain.handle(
    'voice-input:global-overlay-close',
    async (
      _event,
      options: { preservePasteTarget?: boolean; restorePasteTarget?: boolean } | undefined,
    ): Promise<{ ok: true }> => {
      const normalized = normalizeGlobalOverlayCloseOptions(options);
      log.debug('global overlay close requested', {
        overlayVisible: Boolean(getOverlayWindow()?.isVisible()),
        preservePasteTarget: Boolean(normalized.preservePasteTarget),
        ...(normalized.restorePasteTarget === false ? { restorePasteTarget: false } : {}),
      });
      await hideOverlayWindow(normalized);
      return { ok: true };
    },
  );

  ipcMain.handle('voice-input:global-overlay-show-passive', (): VoiceInputGlobalResult => {
    const window = getOverlayWindow();
    log.debug('global overlay passive show requested', {
      overlayVisible: Boolean(window?.isVisible()),
    });
    if (!window) return { ok: false, error: 'Voice input overlay is not available.' };
    showPassiveOverlayWindow(window);
    return { ok: true };
  });

  ipcMain.handle(
    'voice-input:open-settings',
    async (event, tab: unknown): Promise<{ ok: true }> => {
      const window = getOverlayWindow();
      if (!window || event.sender !== window.webContents) {
        throwIpcError(
          'PERMISSION_DENIED',
          'Voice input settings can only be opened from the global overlay.',
        );
      }
      if (tab !== 'voice-input' && tab !== 'providers') {
        throwIpcError('INVALID_PARAMS', 'Unsupported voice input settings tab.');
      }
      await hideOverlayWindow({ restorePasteTarget: false });
      openMainWindowVoiceSettings(tab);
      return { ok: true };
    },
  );

  ipcMain.on('voice-input:global-overlay-drag-start', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    overlayDragSession = {
      startBounds: window.getBounds(),
      startCursor: screen.getCursorScreenPoint(),
    };
  });

  ipcMain.on('voice-input:global-overlay-drag-move', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    const session = overlayDragSession;
    if (!session) return;
    window.setBounds(resolveDraggedOverlayBounds({
      startBounds: session.startBounds,
      startCursor: session.startCursor,
      cursor: screen.getCursorScreenPoint(),
      displays: getOverlayPlacementDisplays(),
      contentInset: OVERLAY_SHADOW_PADDING,
      edgePadding: OVERLAY_EDGE_PADDING,
      snapThresholdX: OVERLAY_SNAP_THRESHOLD_X,
    }));
  });

  ipcMain.on('voice-input:global-overlay-drag-end', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    if (!overlayDragSession) return;
    overlayDragSession = null;
    const bounds = window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    lastPresentedOverlayBounds = bounds;
    voiceInputOverlayPositionStore.save({
      x: bounds.x,
      y: bounds.y,
      displayId: display?.id,
      ...(display ? computeOverlayPositionRatio(bounds, display.workArea) : {}),
      updatedAt: Date.now(),
    });
    log.debug('global overlay drag position saved', { x: bounds.x, y: bounds.y });
  });

  ipcMain.handle('voice-input:global-overlay-position-reset', (event): { ok: true } => {
    const window = getOverlayWindow();
    if (window && event.sender === window.webContents) {
      overlayDragSession = null;
      voiceInputOverlayPositionStore.clear();
      const display = screen.getDisplayMatching(window.getBounds());
      const bounds = computeOverlayBounds(display);
      lastPresentedOverlayBounds = bounds;
      window.setBounds(bounds);
      log.debug('global overlay position reset to default');
    }
    return { ok: true };
  });

  ipcMain.on('voice-input:global-shortcut-claim', (event, payload: { id?: unknown } | undefined) => {
    const id = typeof payload?.id === 'string' ? payload.id : '';
    const pending = pendingFocusedWindowShortcutClaim;
    if (!pending || pending.id !== id || pending.webContentsId !== event.sender.id) return;
    clearTimeout(pending.timer);
    pendingFocusedWindowShortcutClaim = null;
    const queuedPhase = pending.modifierEndQueued
      ? 'end'
      : pending.modifierTapQueued
        ? 'tap'
        : null;
    if (queuedPhase) {
      activeFocusedShortcutPressWebContentsId = null;
      setImmediate(() => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('voice-input:global-shortcut-trigger', { phase: queuedPhase });
        }
      });
    } else if (pending.phase === 'start') {
      activeFocusedShortcutPressWebContentsId = pending.webContentsId;
    }
    log.debug('focused window claimed global shortcut', { id });
  });

  ipcMain.on(
    'voice-input:foreground-lightbox-state',
    (event, payload: { layerId?: unknown; open?: unknown } | undefined) => {
      if (!guardTrustedAppRendererIpcOnEvent(event, 'voice-input:foreground-lightbox-state')) return;
      if (typeof payload?.open !== 'boolean' || typeof payload.layerId !== 'number' ||
          !Number.isSafeInteger(payload.layerId) || payload.layerId <= 0) return;
      setForegroundLightboxOpenForWebContents(event.sender, payload.layerId, payload.open);
    },
  );

  ipcMain.handle('voice-input:open-accessibility-settings', async (): Promise<VoiceInputGlobalResult> => {
    if (process.platform !== 'darwin') {
      return {
        ok: false,
        error: 'Accessibility settings are only available on macOS.',
        errorCode: 'unavailable',
      };
    }
    try {
      systemPreferences.isTrustedAccessibilityClient(true);
      await shell.openExternal(MAC_ACCESSIBILITY_SETTINGS_URL);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'failed',
      };
    }
  });

  ipcMain.handle('voice-input:consume-shortcut-recovery-failure', (event): { failed: boolean } => {
    assertTrustedAppRendererEvent(event);
    if (!pendingShortcutRecoveryFailure) return { failed: false };
    const senderId = event.sender.id;
    if (shortcutRecoveryFailureConsumers.has(senderId)) return { failed: false };
    shortcutRecoveryFailureConsumers.add(senderId);
    onceWebContentsEvent(event.sender, 'destroyed', () => {
      shortcutRecoveryFailureConsumers.delete(senderId);
    });
    return { failed: true };
  });

  ipcMain.handle('voice-input:open-input-monitoring-settings', async (event): Promise<VoiceInputGlobalResult> => {
    assertVoiceSettingsWindowSender(event, deps);
    if (process.platform !== 'darwin') {
      return {
        ok: false,
        error: 'Input Monitoring settings are only available on macOS.',
        errorCode: 'unavailable',
      };
    }
    try {
      cachedInputMonitoringPermission = await requestMacInputMonitoringPermission();
      await shell.openExternal(MAC_INPUT_MONITORING_SETTINGS_URL);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'failed',
      };
    }
  });

  ipcMain.handle(
    'voice-input:request-input-monitoring-permission',
    async (event): Promise<VoiceInputInputMonitoringRequestResult> => {
      assertVoiceSettingsWindowSender(event, deps);
      if (process.platform !== 'darwin') {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Input Monitoring permission is only required on macOS.');
      }
      const snapshot = await requestMacInputMonitoringPermission();
      cachedInputMonitoringPermission = snapshot;
      if (!snapshot.ok && snapshot.status !== 'denied') {
        log.warn('input monitoring permission request failed', {
          status: snapshot.status,
          error: snapshot.error,
        });
        throwIpcError('INTERNAL', 'Could not request the Input Monitoring permission.');
      }
      return { ok: true, status: snapshot.status };
    },
  );

  ipcMain.handle(
    'voice-input:dictionary-toast-show',
    (_event, payload: unknown): { ok: true } | { ok: false; error: string } => {
      const entries = normalizeDictionaryToastEntries(payload);
      if (entries.length === 0) return { ok: false, error: 'Dictionary toast payload is incomplete.' };
      showDictionaryToastWindow({ entries, anchor: null });
      return { ok: true };
    },
  );

  ipcMain.handle('voice-input:dictionary-toast-close', (): { ok: true } => {
    closeDictionaryToastWindow();
    return { ok: true };
  });

  ipcMain.on('voice-input:global-overlay-ready', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    overlayLoaded = true;
    log.debug('global overlay renderer ready');
    if (!pendingOverlayStart) {
      if (!overlayPresentationActive && !window.isVisible()) {
        setOverlayIdlePresentationState(window);
      }
      return;
    }
    const start = pendingOverlayStart;
    pendingOverlayStart = null;
    startLoadedOverlaySession(window, start.shortcutInvokedAt);
  });

  ipcMain.handle('voice-input:global-restore-target-focus', async (): Promise<VoiceInputGlobalResult> => {
    try {
      const target = await resolveOverlayPasteTarget();
      log.debug(PASTE_DEBUG_TAG, 'restore target focus requested', {
        target: describePasteTarget(target),
      });
      if (process.platform === 'win32') {
        await focusWindowsPasteTarget(target);
      } else if (process.platform === 'linux') {
        await focusLinuxX11PasteTarget(target);
      } else {
        await focusMacPasteTarget(target);
      }
      return { ok: true };
    } catch (error) {
      const presentation = getPasteErrorPresentation(error);
      log.warn('restore paste target focus failed', {
        error: presentation.message,
        errorCode: presentation.code,
        detail: presentation.detail,
      });
      return {
        ok: false,
        error: presentation.message,
        errorCode: presentation.code,
      };
    }
  });

  onQuit('voice-input-global-shortcut', () => {
    if (registeredAccelerator) {
      globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = null;
    }
    registeredShortcut = null;
    registeredNativeShortcutLabel = null;
    registeredNativeShortcutKey = null;
    registeredMacHotKey?.stop();
    registeredMacHotKey = null;
    disposeWaylandPortalShortcut?.();
    disposeWaylandPortalShortcut = null;
    waylandPortalHoldController.reset();
    waylandGlobalShortcutsService.stop();
    clearPendingHyprlandClipboardRestore();
    waylandVoiceClipboard.stopWriter();
    macModifierShortcutListener.stop();
    windowsFunctionKeyShortcutListener.stop();
    linuxX11FunctionKeyShortcutListener.stop();
    windowsTextInsertionClient.shutdown();
    linuxShortcutPress.stop();
    linuxTextInsertionClient.shutdown();
    unregisterOverlayCancelShortcut();
    foregroundLightboxSeqByWebContents.clear();
    foregroundLightboxCleanupWebContentsIds.clear();
    destroyOverlayWindow();
  });
}

function stopNativeShortcutListenerPreservingCapture(): void {
  registeredMacHotKey?.stop();
  registeredMacHotKey = null;
  if (modifierShortcutRecordingWebContentsIds.size > 0) {
    macModifierShortcutListener.releaseShortcutKeepingCapture();
    return;
  }
  macModifierShortcutListener.stop();
}

const WINDOWS_NATIVE_LISTENER_FAILURE_MESSAGE =
  'Could not start the Windows voice input shortcut listener.';
const LINUX_X11_NATIVE_LISTENER_FAILURE_MESSAGE =
  'Could not start the Linux X11 voice input shortcut listener.';

type NativeFunctionKeyListenerStartResult =
  | { ok: true }
  | { ok: false; error: string; superseded?: true };

async function startNativeFunctionKeyListener(
  start: () => Promise<NativeFunctionKeyListenerStartResult>,
  label: string,
  fallbackMessage: string,
): Promise<NativeFunctionKeyListenerStartResult> {
  try {
    return await start();
  } catch (error) {
    log.warn(`${label} threw while starting`, {
      error: stringifyError(error),
    });
    return { ok: false, error: fallbackMessage };
  }
}

async function setVoiceInputGlobalShortcut(
  shortcut: VoiceInputShortcut | null,
): Promise<VoiceInputGlobalResult> {
  const previousAccelerator = registeredAccelerator;
  const previousNativeKey = registeredNativeShortcutKey;
  const result = await applyVoiceInputGlobalShortcut(shortcut);
  if (result.ok && (previousAccelerator !== registeredAccelerator || previousNativeKey !== registeredNativeShortcutKey)) {
    notifyVoiceShortcutRegistrationChanged();
  }
  return result;
}

async function applyVoiceInputGlobalShortcut(
  shortcut: VoiceInputShortcut | null,
): Promise<VoiceInputGlobalResult> {
  if (DISABLE_GLOBAL_SHORTCUTS) return { ok: true };
  if (process.platform === 'linux' && shortcut && !isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
    return {
      ok: false,
      error: 'Global voice input shortcuts on Linux require an X11 session.',
      errorCode: 'unavailable',
    };
  }

  if (!shortcut) {
    linuxShortcutPress.stop();
    if (registeredAccelerator) {
      releaseVoiceAccelerator(registeredAccelerator);
      registeredAccelerator = null;
    }
    registeredShortcut = null;
    registeredNativeShortcutLabel = null;
    registeredNativeShortcutKey = null;
    stopNativeShortcutListenerPreservingCapture();
    windowsFunctionKeyShortcutListener.stop();
    linuxX11FunctionKeyShortcutListener.stop();
    destroyOverlayWindow();
    log.info('global shortcut disabled');
    return { ok: true };
  }

  if (voiceInputShortcutNeedsMacNativeListener(shortcut, process.platform)) {
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'Function/modifier voice input shortcuts are only available on macOS.' };
    }
    const nativeShortcutKey = stableVoiceInputShortcutKey(shortcut);
    const reservationAccelerator = isVoiceInputBareFunctionKeyShortcut(shortcut)
      ? voiceInputAccelerator(shortcut, process.platform)
      : null;
    if (isVoiceInputBareFunctionKeyShortcut(shortcut) && !reservationAccelerator) {
      return { ok: false, error: 'Unsupported voice input shortcut.' };
    }
    const reservedNewAccelerator = Boolean(
      reservationAccelerator && registeredAccelerator !== reservationAccelerator,
    );
    if (
      reservedNewAccelerator &&
      !globalShortcut.register(reservationAccelerator as string, () => {
      })
    ) {
      log.warn('global shortcut reservation failed', { accelerator: reservationAccelerator });
      return {
        ok: false,
        error: `Global shortcut is already in use: ${reservationAccelerator}`,
      };
    }
    if (
      registeredNativeShortcutKey === nativeShortcutKey &&
      macModifierShortcutListener.isReady()
    ) {
      if (reservedNewAccelerator && reservationAccelerator) {
        if (registeredAccelerator) releaseVoiceAccelerator(registeredAccelerator);
        registeredAccelerator = reservationAccelerator;
      }
      return { ok: true };
    }
    const result = await startMacNativeListener(() => macModifierShortcutListener.setShortcut(shortcut));
    if (!result.ok && result.superseded) {
      if (reservedNewAccelerator && reservationAccelerator) {
        releaseVoiceAccelerator(reservationAccelerator);
      }
      log.debug('native global shortcut registration superseded', { code: shortcut.code });
      return { ok: false, error: result.error, errorCode: 'superseded' };
    }
    if (!result.ok) {
      const previousShortcut = registeredShortcut;
      if (previousShortcut && voiceInputShortcutNeedsMacNativeListener(previousShortcut, process.platform)) {
        const restored = await startMacNativeListener(
          () => macModifierShortcutListener.setShortcut(previousShortcut),
        );
        if (restored.ok && stableVoiceInputShortcutKey(previousShortcut) === nativeShortcutKey) {
          log.info('native global shortcut recovered by retrying the same shortcut', {
            code: shortcut.code,
          });
          registeredShortcut = shortcut;
          registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
          registeredNativeShortcutKey = nativeShortcutKey;
          if (reservationAccelerator) registeredAccelerator = reservationAccelerator;
          return { ok: true };
        }
      }
      if (reservedNewAccelerator && reservationAccelerator) {
        releaseVoiceAccelerator(reservationAccelerator);
      }
      const errorCode = await classifyMacNativeListenerFailure();
      log.warn('native global shortcut registration failed', {
        code: shortcut.code,
        modifiers: shortcut.modifiers,
        error: result.error,
        errorCode,
      });
      return { ok: false, error: MAC_NATIVE_LISTENER_FAILURE_MESSAGE, errorCode };
    }
    if (registeredAccelerator && registeredAccelerator !== reservationAccelerator) {
      releaseVoiceAccelerator(registeredAccelerator);
    }
    registeredAccelerator = reservationAccelerator;
    registeredMacHotKey?.stop();
    registeredMacHotKey = null;
    windowsFunctionKeyShortcutListener.stop();
    linuxX11FunctionKeyShortcutListener.stop();
    registeredShortcut = shortcut;
    registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
    registeredNativeShortcutKey = nativeShortcutKey;
    log.info('native global shortcut registered', {
      code: shortcut.code,
      modifiers: shortcut.modifiers,
      trigger: shortcut.trigger,
    });
    void prewarmVoiceInputProvider();
    setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
    return { ok: true };
  }

  const accelerator = voiceInputAccelerator(shortcut, process.platform);
  if (!accelerator) {
    return { ok: false, error: 'Unsupported voice input shortcut.' };
  }
  if (isReservedGlobalShortcut(shortcut)) {
    return { ok: false, error: 'This shortcut conflicts with a system or common editing shortcut.' };
  }

  if (voiceInputShortcutNeedsWindowsNativeListener(shortcut, process.platform)) {
    const nativeShortcutKey = stableVoiceInputShortcutKey(shortcut);
    const reservationAccelerator = accelerator;
    const reservedNewAccelerator = registeredAccelerator !== reservationAccelerator;
    if (
      reservedNewAccelerator &&
      !globalShortcut.register(reservationAccelerator, () => {
      })
    ) {
      log.warn('Windows global shortcut reservation failed', { accelerator: reservationAccelerator });
      return {
        ok: false,
        error: `Global shortcut is already in use: ${reservationAccelerator}`,
      };
    }
    if (
      registeredNativeShortcutKey === nativeShortcutKey &&
      windowsFunctionKeyShortcutListener.isReady()
    ) {
      if (reservedNewAccelerator) registeredAccelerator = reservationAccelerator;
      return { ok: true };
    }
    const previousShortcut = registeredShortcut;
    const result = await startNativeFunctionKeyListener(
      () => windowsFunctionKeyShortcutListener.setShortcut(shortcut),
      'Windows native shortcut listener',
      WINDOWS_NATIVE_LISTENER_FAILURE_MESSAGE,
    );
    if (!result.ok && result.superseded) {
      if (reservedNewAccelerator) releaseVoiceAccelerator(reservationAccelerator);
      return { ok: false, error: result.error, errorCode: 'superseded' };
    }
    if (!result.ok) {
      if (reservedNewAccelerator) releaseVoiceAccelerator(reservationAccelerator);
      if (
        previousShortcut &&
        voiceInputShortcutNeedsWindowsNativeListener(previousShortcut, process.platform)
      ) {
        const restored = await startNativeFunctionKeyListener(
          () => windowsFunctionKeyShortcutListener.setShortcut(previousShortcut),
          'Windows native shortcut listener',
          WINDOWS_NATIVE_LISTENER_FAILURE_MESSAGE,
        );
        if (restored.ok && stableVoiceInputShortcutKey(previousShortcut) === nativeShortcutKey) {
          registeredShortcut = shortcut;
          registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
          registeredNativeShortcutKey = nativeShortcutKey;
          return { ok: true };
        }
      }
      log.warn('Windows native global shortcut registration failed', {
        code: shortcut.code,
        error: result.error,
      });
      return {
        ok: false,
        error: WINDOWS_NATIVE_LISTENER_FAILURE_MESSAGE,
        errorCode: 'failed',
      };
    }
    if (registeredAccelerator && registeredAccelerator !== reservationAccelerator) {
      releaseVoiceAccelerator(registeredAccelerator);
    }
    registeredAccelerator = reservationAccelerator;
    registeredShortcut = shortcut;
    registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
    registeredNativeShortcutKey = nativeShortcutKey;
    stopNativeShortcutListenerPreservingCapture();
    linuxX11FunctionKeyShortcutListener.stop();
    log.info('Windows native global shortcut registered', { code: shortcut.code });
    void prewarmVoiceInputProvider();
    setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
    return { ok: true };
  }

  if (process.platform === 'darwin') {
    if (!Object.hasOwn(VOICE_INPUT_CODE_TO_MAC_NATIVE_KEY_CODE, shortcut.code)) {
      return { ok: false, error: 'Unsupported voice input shortcut.' };
    }
    const shortcutKey = stableVoiceInputShortcutKey(shortcut);
    if (registeredNativeShortcutKey === shortcutKey && registeredMacHotKey?.isReady()) return { ok: true };
    const listener = new MacModifierShortcutListener({
      registeredHotKey: true,
      onTrigger: handleNativeGlobalShortcutPhase,
      onRegisteredHotKeyReleased: () => voiceShortcutRegistration.emit('released', accelerator),
      onRestartLimitReached: abandonNativeShortcutAfterRestartLimit,
    });
    const result = await startMacNativeListener(() => listener.setShortcut(shortcut));
    if (!result.ok) {
      listener.stop();
      return result;
    }
    stopNativeShortcutListenerPreservingCapture();
    if (registeredAccelerator) releaseVoiceAccelerator(registeredAccelerator);
    registeredAccelerator = null;
    registeredMacHotKey = listener;
    registeredShortcut = shortcut;
    registeredNativeShortcutLabel = accelerator;
    registeredNativeShortcutKey = shortcutKey;
    void prewarmVoiceInputProvider();
    setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
    return { ok: true };
  }

  if (voiceInputShortcutNeedsLinuxX11NativeListener(shortcut, process.platform, process.env)) {
    const nativeShortcutKey = stableVoiceInputShortcutKey(shortcut);
    const reservationAccelerator = accelerator;
    const hadSamePlainAccelerator =
      registeredAccelerator === reservationAccelerator && registeredNativeShortcutKey === null;
    const reservedNewAccelerator =
      registeredAccelerator !== reservationAccelerator || hadSamePlainAccelerator;
    const restorePlainShortcut = () => {
      if (!globalShortcut.register(reservationAccelerator, () => linuxShortcutPress.trigger(reservationAccelerator))) {
        registeredAccelerator = null;
        registeredShortcut = null;
        voiceShortcutRegistration.emit('released', reservationAccelerator);
      }
    };
    const discardNewReservation = () => {
      if (!reservedNewAccelerator) return;
      if (hadSamePlainAccelerator) {
        globalShortcut.unregister(reservationAccelerator);
        restorePlainShortcut();
      } else {
        releaseVoiceAccelerator(reservationAccelerator);
      }
    };
    if (hadSamePlainAccelerator) {
      globalShortcut.unregister(reservationAccelerator);
    }
    if (
      reservedNewAccelerator &&
      !globalShortcut.register(reservationAccelerator, () => {
      })
    ) {
      if (hadSamePlainAccelerator) restorePlainShortcut();
      log.warn('Linux X11 global shortcut reservation failed', { accelerator: reservationAccelerator });
      return {
        ok: false,
        error: `Global shortcut is already in use: ${reservationAccelerator}`,
      };
    }
    if (
      registeredNativeShortcutKey === nativeShortcutKey &&
      linuxX11FunctionKeyShortcutListener.isReady()
    ) {
      if (reservedNewAccelerator) {
        if (registeredAccelerator && registeredAccelerator !== reservationAccelerator) {
          releaseVoiceAccelerator(registeredAccelerator);
        }
        registeredAccelerator = reservationAccelerator;
      }
      return { ok: true };
    }
    const previousShortcut = registeredShortcut;
    const previousAccelerator = registeredAccelerator;
    const result = await startNativeFunctionKeyListener(
      () => linuxX11FunctionKeyShortcutListener.setShortcut(shortcut),
      'Linux X11 native shortcut listener',
      LINUX_X11_NATIVE_LISTENER_FAILURE_MESSAGE,
    );
    if (!result.ok && result.superseded) {
      discardNewReservation();
      return { ok: false, error: result.error, errorCode: 'superseded' };
    }
    if (!result.ok) {
      const previousWasLinuxNative = Boolean(
        registeredNativeShortcutKey !== null && previousShortcut &&
          voiceInputShortcutNeedsLinuxX11NativeListener(previousShortcut, process.platform, process.env),
      );
      if (previousWasLinuxNative && previousShortcut) {
        const restored = await startNativeFunctionKeyListener(
          () => linuxX11FunctionKeyShortcutListener.setShortcut(previousShortcut),
          'Linux X11 native shortcut listener',
          LINUX_X11_NATIVE_LISTENER_FAILURE_MESSAGE,
        );
        if (restored.ok && stableVoiceInputShortcutKey(previousShortcut) === nativeShortcutKey) {
          if (previousAccelerator && previousAccelerator !== reservationAccelerator) {
            releaseVoiceAccelerator(previousAccelerator);
          }
          registeredAccelerator = reservationAccelerator;
          registeredShortcut = shortcut;
          registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
          registeredNativeShortcutKey = nativeShortcutKey;
          return { ok: true };
        }
        if (!restored.ok) {
          if (previousAccelerator) {
            releaseVoiceAccelerator(previousAccelerator);
          }
          registeredAccelerator = null;
          registeredShortcut = null;
          registeredNativeShortcutLabel = null;
          registeredNativeShortcutKey = null;
        }
      }
      discardNewReservation();
      log.warn('Linux X11 native global shortcut registration failed', {
        code: shortcut.code,
        error: result.error,
      });
      return {
        ok: false,
        error: LINUX_X11_NATIVE_LISTENER_FAILURE_MESSAGE,
        errorCode: 'failed',
      };
    }
    if (previousAccelerator && previousAccelerator !== reservationAccelerator) {
      releaseVoiceAccelerator(previousAccelerator);
    }
    linuxShortcutPress.stop();
    registeredAccelerator = reservationAccelerator;
    registeredShortcut = shortcut;
    registeredNativeShortcutLabel = getNativeShortcutLogLabel(shortcut);
    registeredNativeShortcutKey = nativeShortcutKey;
    stopNativeShortcutListenerPreservingCapture();
    windowsFunctionKeyShortcutListener.stop();
    log.info('Linux X11 native global shortcut registered', { code: shortcut.code });
    void prewarmVoiceInputProvider();
    setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
    return { ok: true };
  }

  if (registeredAccelerator === accelerator && registeredNativeShortcutKey === null) {
    return { ok: true };
  }
  const replacingSameNativeReservation =
    registeredAccelerator === accelerator && registeredNativeShortcutKey !== null;
  if (replacingSameNativeReservation) {
    globalShortcut.unregister(accelerator);
  }
  const onShortcut = process.platform === 'linux'
    ? () => linuxShortcutPress.trigger(accelerator)
    : handleGlobalVoiceInputShortcut;
  const ok = globalShortcut.register(accelerator, onShortcut);
  if (!ok) {
    if (replacingSameNativeReservation) {
      globalShortcut.register(accelerator, () => {
      });
    }
    log.warn('global shortcut registration failed', { accelerator });
    return { ok: false, error: `Global shortcut is already in use: ${accelerator}` };
  }

  if (registeredAccelerator && registeredAccelerator !== accelerator) {
    releaseVoiceAccelerator(registeredAccelerator);
  }
  linuxShortcutPress.stop();
  registeredAccelerator = accelerator;
  registeredShortcut = shortcut;
  registeredNativeShortcutLabel = null;
  registeredNativeShortcutKey = null;
  stopNativeShortcutListenerPreservingCapture();
  windowsFunctionKeyShortcutListener.stop();
  linuxX11FunctionKeyShortcutListener.stop();
  log.info('global shortcut registered', { accelerator });
  void prewarmVoiceInputProvider();
  setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
  return { ok: true };
}

function stableVoiceInputShortcutKey(shortcut: VoiceInputShortcut): string {
  const { modifiers } = shortcut;
  return [
    shortcut.trigger,
    shortcut.code,
    shortcut.key,
    modifiers.meta ? '1' : '0',
    modifiers.ctrl ? '1' : '0',
    modifiers.alt ? '1' : '0',
    modifiers.shift ? '1' : '0',
    modifiers.fn ? '1' : '0',
  ].join('|');
}

function handleGlobalVoiceInputShortcut(phase?: Extract<GlobalVoiceInputShortcutPhase, 'start'>): void {
  if (hasActiveShortcutRecordingSession()) {
    log.debug('ignoring global shortcut trigger while recording');
    return;
  }
  activeFocusedShortcutPressWebContentsId = null;
  const invokedAt = Date.now();
  const overlay = getOverlayWindow();
  const overlayOpen = isOverlayPresentationOpen(overlay);
  log.debug('global shortcut invoked', {
    overlayOpen,
    overlayVisible: Boolean(overlay?.isVisible()),
    overlayAwaitingShow: overlayPresentationAwaitingShow,
    appFocused: Boolean(BrowserWindow.getFocusedWindow()),
  });
  if (overlay && overlayOpen) {
    if (phase === 'start') {
      pendingModifierOverlaySuppressNextTap = false;
      pendingModifierOverlaySuppressNextRelease = true;
    }
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  if (overlay && overlay.isVisible()) {
    setOverlayIdlePresentationState(overlay);
  }

  if (sendShortcutToActiveInlineVoiceInput(phase)) return;

  void prewarmVoiceInputProvider({ pressTriggered: true });

  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    sendShortcutToFocusedWindowOrFallback(focusedWindow, invokedAt, phase);
    return;
  }

  if (phase === 'start') {
    pendingModifierOverlaySuppressNextTap = true;
  }
  void showOverlayWindow(invokedAt);
}

function handleGlobalVoiceInputShortcutTap(): void {
  if (pendingFocusedWindowShortcutClaim) {
    pendingFocusedWindowShortcutClaim.modifierTapQueued = true;
    return;
  }
  const claimedWebContentsId = activeFocusedShortcutPressWebContentsId;
  activeFocusedShortcutPressWebContentsId = null;
  if (pendingModifierOverlaySuppressNextRelease) {
    pendingModifierOverlaySuppressNextRelease = false;
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  if (pendingModifierOverlaySuppressNextTap) {
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  if (sendShortcutToActiveInlineVoiceInput('tap')) return;
  if (claimedWebContentsId !== null) {
    const targetWindow = findLiveWindowByWebContentsId(claimedWebContentsId);
    if (targetWindow) {
      targetWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'tap' });
      return;
    }
  }
  const overlay = getOverlayWindow();
  if (overlay && isOverlayPresentationOpen(overlay)) {
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'tap' });
  }
}

function handleGlobalVoiceInputShortcutSubmit(): void {
  if (pendingModifierOverlaySuppressNextRelease) {
    pendingModifierOverlaySuppressNextRelease = false;
    pendingModifierOverlaySuppressNextTap = false;
    activeFocusedShortcutPressWebContentsId = null;
    return;
  }
  pendingModifierOverlaySuppressNextTap = false;
  if (pendingFocusedWindowShortcutClaim) {
    pendingFocusedWindowShortcutClaim.modifierEndQueued = true;
    return;
  }
  const claimedWebContentsId = activeFocusedShortcutPressWebContentsId;
  activeFocusedShortcutPressWebContentsId = null;
  if (sendShortcutToActiveInlineVoiceInput('end')) return;
  if (claimedWebContentsId !== null) {
    const targetWindow = findLiveWindowByWebContentsId(claimedWebContentsId);
    if (targetWindow) {
      targetWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'end' });
      return;
    }
  }
  const overlay = getOverlayWindow();
  if (overlay && overlayPresentationActive) {
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  if (pendingOverlayStart) {
    pendingModifierOverlaySubmit = true;
    return;
  }

  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'end' });
  }
}

function handleGlobalVoiceInputShortcutCancel(): void {
  const claimedWebContentsId = activeFocusedShortcutPressWebContentsId;
  activeFocusedShortcutPressWebContentsId = null;
  if (pendingModifierOverlaySuppressNextRelease) {
    pendingModifierOverlaySuppressNextRelease = false;
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  pendingModifierOverlaySuppressNextTap = false;
  pendingModifierOverlaySubmit = false;
  if (pendingFocusedWindowShortcutClaim) {
    const pending = pendingFocusedWindowShortcutClaim;
    clearTimeout(pending.timer);
    pendingFocusedWindowShortcutClaim = null;
    const targetWindow = findLiveWindowByWebContentsId(pending.webContentsId);
    if (targetWindow) {
      targetWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'cancel' });
    }
    return;
  }
  if (sendShortcutToActiveInlineVoiceInput('cancel')) return;
  if (claimedWebContentsId !== null) {
    const targetWindow = findLiveWindowByWebContentsId(claimedWebContentsId);
    if (targetWindow) {
      targetWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'cancel' });
      return;
    }
  }
  const overlay = getOverlayWindow();
  if (overlay && overlayPresentationActive) {
    overlay.webContents.send('voice-input:global-overlay-command', {
      type: 'cancel',
      restorePasteTarget: false,
    });
    return;
  }
  if (pendingOverlayStart) {
    pendingOverlayStart = null;
    return;
  }

  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'cancel' });
  }
}

function findLiveWindowByWebContentsId(webContentsId: number): BrowserWindow | null {
  const matched = BrowserWindow.getAllWindows()
    .find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === webContentsId);
  if (matched && !matched.webContents.isDestroyed()) return matched;
  const focused = BrowserWindow.getFocusedWindow();
  if (
    focused &&
    !focused.isDestroyed() &&
    !focused.webContents.isDestroyed() &&
    focused.webContents.id === webContentsId
  ) {
    return focused;
  }
  return null;
}

function sendShortcutToFocusedWindowOrFallback(
  focusedWindow: BrowserWindow,
  invokedAt: number,
  phase?: Extract<GlobalVoiceInputShortcutPhase, 'start'>,
): void {
  const id = `${invokedAt}-${++focusedWindowShortcutClaimSeq}`;
  if (pendingFocusedWindowShortcutClaim) {
    if (pendingFocusedWindowShortcutClaim.modifierEndQueued) {
      pendingModifierOverlaySubmit = true;
    }
    clearTimeout(pendingFocusedWindowShortcutClaim.timer);
    pendingFocusedWindowShortcutClaim = null;
  }

  const timer = setTimeout(() => {
    const pending = pendingFocusedWindowShortcutClaim;
    if (pending?.id !== id) return;
    if (pending.modifierEndQueued) {
      pendingModifierOverlaySubmit = true;
    }
    if (phase === 'start') {
      pendingModifierOverlaySuppressNextTap = !pending.modifierTapQueued && !pending.modifierEndQueued;
    }
    pendingFocusedWindowShortcutClaim = null;
    void showOverlayWindow(invokedAt);
  }, FOCUSED_WINDOW_SHORTCUT_CLAIM_TIMEOUT_MS);
  pendingFocusedWindowShortcutClaim = {
    id,
    webContentsId: focusedWindow.webContents.id,
    phase,
    timer,
  };
  focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { id, phase });
}

function sendShortcutToActiveInlineVoiceInput(phase?: GlobalVoiceInputShortcutPhase): boolean {
  for (const webContentsId of Array.from(activeInlineVoiceInputWebContentsIds)) {
    const window = BrowserWindow.getAllWindows()
      .find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === webContentsId);
    if (!window || window.webContents.isDestroyed()) {
      activeInlineVoiceInputWebContentsIds.delete(webContentsId);
      continue;
    }
    log.debug('routing global shortcut to active inline voice input', {
      webContentsId,
      phase,
    });
    const shouldRestoreFocus =
      phase !== 'cancel' && BrowserWindow.getFocusedWindow()?.webContents.id !== webContentsId;
    window.webContents.send('voice-input:global-shortcut-trigger', { phase });
    if (shouldRestoreFocus) {
      focusActiveInlineVoiceInputWindow(window);
    }
    return true;
  }
  return false;
}

function focusActiveInlineVoiceInputWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) {
    window.restore();
  }
  const wasAlwaysOnTop = window.isAlwaysOnTop();
  if (process.platform === 'win32') {
    window.setAlwaysOnTop(true);
  }
  window.show();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  window.focus();
  if (process.platform === 'win32' && !wasAlwaysOnTop) {
    window.setAlwaysOnTop(false);
  }
}

function getOverlayWindow(): BrowserWindow | null {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    overlayWindow = null;
    overlayLoaded = false;
    return null;
  }
  return overlayWindow;
}

function getDictionaryToastWindow(): BrowserWindow | null {
  if (!dictionaryToastWindow || dictionaryToastWindow.isDestroyed()) {
    dictionaryToastWindow = null;
    return null;
  }
  return dictionaryToastWindow;
}

function closeDictionaryToastWindow(): void {
  if (dictionaryToastCloseTimer) {
    clearTimeout(dictionaryToastCloseTimer);
    dictionaryToastCloseTimer = null;
  }
  const window = getDictionaryToastWindow();
  dictionaryToastWindow = null;
  if (!window) return;
  window.destroy();
}

type HideOverlayWindowOptions = {
  preservePasteTarget?: boolean;
  restorePasteTarget?: boolean;
};

export function normalizeGlobalOverlayCloseOptions(
  options: { preservePasteTarget?: boolean; restorePasteTarget?: boolean } | undefined,
): HideOverlayWindowOptions {
  return {
    preservePasteTarget: Boolean(options?.preservePasteTarget),
    ...(options?.restorePasteTarget === false ? { restorePasteTarget: false } : {}),
  };
}

export function shouldRestoreOverlayPasteTarget(
  options: HideOverlayWindowOptions | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !options?.preservePasteTarget && options?.restorePasteTarget !== false && platform === 'darwin';
}

function clearOverlayPasteTargetState(): void {
  overlayPasteTarget = null;
  overlayPasteContext = null;
  overlayPasteTargetPromise = null;
}

async function hideOverlayWindow(options?: HideOverlayWindowOptions): Promise<void> {
  const preservePasteTarget = Boolean(options?.preservePasteTarget);
  if (process.platform === 'win32' && !preservePasteTarget) {
    destroyOverlayWindow();
    return;
  }

  const window = getOverlayWindow();
  const shouldRestorePasteTarget = shouldRestoreOverlayPasteTarget(options);
  const targetForFocusRestore = shouldRestorePasteTarget
    ? overlayPasteTarget
    : null;
  if (!preservePasteTarget) {
    clearOverlayPasteTargetState();
  }
  pendingOverlayStart = null;
  pendingModifierOverlaySubmit = false;
  pendingModifierOverlaySuppressNextTap = false;
  pendingModifierOverlaySuppressNextRelease = false;
  waylandPortalHoldController.reset();
  overlayDragSession = null;
  unregisterOverlayCancelShortcut();
  if (!window) return;
  if (window.isVisible()) {
    window.hide();
  }
  if (process.platform === 'darwin' && overlayPrewarmSkippedUntilReady && !preservePasteTarget) {
    destroyOverlayWindow();
  } else {
    setOverlayIdlePresentationState(window);
    if (process.platform === 'win32') {
      win32OverlayNeedsRecreateOnShow = true;
    }
  }
  if (shouldRestorePasteTarget && targetForFocusRestore?.processName) {
    void focusMacPasteTarget(targetForFocusRestore).catch((error) => {
      log.debug('focus restore after overlay close failed (ignored)', {
        target: describePasteTarget(targetForFocusRestore),
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  scheduleMainAppPresenceRestore('global-voice-overlay-hidden');
}

function destroyOverlayWindow(options?: { preservePendingShortcutState?: boolean }): void {
  overlayPrewarmAttempt += 1;
  const window = getOverlayWindow();
  waylandPortalHoldController.reset();
  overlayWindow = null;
  overlayLoaded = false;
  overlayPresentationActive = false;
  overlayPresentationSeq += 1;
  overlayPresentationAwaitingShow = false;
  win32OverlayNeedsRecreateOnShow = false;
  pendingOverlayStart = null;
  if (!options?.preservePendingShortcutState) {
    pendingModifierOverlaySubmit = false;
    pendingModifierOverlaySuppressNextTap = false;
    pendingModifierOverlaySuppressNextRelease = false;
  }
  clearOverlayPasteTargetState();
  overlayDragSession = null;
  cancelExternalDictionaryLearningWatch();
  unregisterOverlayCancelShortcut();
  if (!window) return;
  window.destroy();
}

function setOverlayIdlePresentationState(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  overlayPresentationActive = false;
  overlayPresentationSeq += 1;
  overlayPresentationAwaitingShow = false;
  window.setOpacity(0);
  window.hide();
  window.setBounds(OVERLAY_IDLE_BOUNDS);
  window.setAlwaysOnTop(false);
  if (process.platform !== 'darwin') {
    window.setSkipTaskbar(true);
    return;
  }
  window.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
  window.setHiddenInMissionControl(true);
  window.setFocusable(false);
}

function prepareOverlayForDisplay(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  overlayPresentationActive = true;
  window.setOpacity(1);
  if (process.platform !== 'darwin') return;
  window.setHiddenInMissionControl(false);
  window.setFocusable(true);
}

function cancelExternalDictionaryLearningWatch(): void {
  const watch = externalDictionaryLearningWatch;
  externalDictionaryLearningWatch = null;
  watch?.timers.forEach((timer) => clearTimeout(timer));
}

function registerOverlayCancelShortcut(): void {
  if (releaseOverlayCancel) return;
  if (isWaylandGlobalShortcutsEnvironment(process.platform, process.env)) {
    const overlay = getOverlayWindow();
    if (!overlay || overlay.isDestroyed() || overlay.webContents.isDestroyed()) return;
    const handleBeforeInputEvent = (event: Electron.Event, input: Electron.Input): void => {
      if (
        input.type !== 'keyDown' ||
        input.key !== 'Escape' ||
        input.isAutoRepeat ||
        input.control ||
        input.alt ||
        input.meta ||
        input.shift
      ) {
        return;
      }
      if (overlay.isDestroyed() || overlay.webContents.isDestroyed()) return;
      event.preventDefault();
      overlay.webContents.send('voice-input:global-overlay-command', { type: 'cancel' });
    };
    overlay.webContents.on('before-input-event', handleBeforeInputEvent);
    releaseOverlayCancel = () => {
      if (overlay.isDestroyed() || overlay.webContents.isDestroyed()) return;
      if (typeof overlay.webContents.off === 'function') {
        overlay.webContents.off('before-input-event', handleBeforeInputEvent);
      } else {
        overlay.webContents.removeListener('before-input-event', handleBeforeInputEvent);
      }
    };
    return;
  }
  releaseOverlayCancel = acquireOverlayEscape(() => {
    const overlay = getOverlayWindow();
    if (!overlay) return;
    const focusedWindow = BrowserWindow.getFocusedWindow();
    if (
      focusedWindow &&
      !focusedWindow.isDestroyed() &&
      focusedWindow !== overlay &&
      !focusedWindow.webContents.isDestroyed()
    ) {
      const layers = foregroundLightboxSeqByWebContents.get(focusedWindow.webContents.id);
      if (layers && [...layers.values()].some((seq) => seq > overlayEscapePresentedSeq)) {
        focusedWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        focusedWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        return;
      }
    }
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'cancel' });
  });
  if (!releaseOverlayCancel) {
    log.warn('overlay cancel shortcut registration failed', { accelerator: OVERLAY_CANCEL_ACCELERATOR });
    return;
  }
}

function unregisterOverlayCancelShortcut(): void {
  releaseOverlayCancel?.();
  releaseOverlayCancel = null;
}

async function showOverlayWindow(shortcutInvokedAt = Date.now()): Promise<void> {
  const existing = getOverlayWindow();
  if (existing && (existing.isVisible() || isOverlayPresentationOpen(existing))) {
    existing.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  if (process.platform === 'win32' && existing && win32OverlayNeedsRecreateOnShow) {
    destroyOverlayWindow({ preservePendingShortcutState: true });
  }

  log.debug('global overlay show requested', {
    elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
  });

  const activeOverlay = getOverlayWindow();
  if (!activeOverlay) {
    win32OverlayNeedsRecreateOnShow = false;
  }
  const window = activeOverlay ?? createOverlayWindow(shortcutInvokedAt);
  pendingOverlayStart = { shortcutInvokedAt };
  if (overlayLoaded) {
    pendingOverlayStart = null;
    startLoadedOverlaySession(window, shortcutInvokedAt);
  }
}

function buildVoiceOverlayAdditionalArguments(): string[] {
  const langs =
    typeof app.getPreferredSystemLanguages === 'function'
      ? app.getPreferredSystemLanguages()
      : [];
  const preferredLocale =
    langs.length > 0
      ? resolvePreferredSystemLocale(langs)
      : typeof app.getLocale === 'function'
        ? resolvePreferredSystemLocale([app.getLocale()])
        : DEFAULT_LOCALE;
  let persistedHint = false;
  try {
    if (typeof app.getPath === 'function') {
      persistedHint = hasPersistedSessionHint({ userDataPath: app.getPath('userData') });
    }
  } catch {
    persistedHint = false;
  }
  return [
    createVoiceGlobalShortcutSupportedArgument(
      supportsGlobalVoiceShortcut(process.platform, process.env),
    ),
    createVoiceOverlayOsReleaseArgument(os.release()),
    createVoiceOverlayPreferredLocaleArgument(preferredLocale),
    createVoiceOverlayAuthPersistedHintArgument(persistedHint),
  ];
}

function createOverlayWindow(shortcutInvokedAt: number): BrowserWindow {
  const bounds = computeOverlayBounds(getCursorDisplay());
  const window = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: process.platform !== 'darwin',
    hiddenInMissionControl: process.platform === 'darwin',
    show: false,
    focusable: false,
    acceptFirstMouse: true,
    alwaysOnTop: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: createSecureWebPreferences({
      preload: path.join(__dirname, 'voiceInputOverlayPreload.js'),
      additionalArguments: buildVoiceOverlayAdditionalArguments(),
      backgroundThrottling: false,
    }),
  });

  markAppearanceSettingsReaderWindow(window);
  markMicrophonePermissionReaderWindow(window);
  overlayWindow = window;
  overlayLoaded = false;
  installWindowHiddenBroadcast(window);
  window.on('show', () => {
    if (!overlayPresentationActive) {
      setImmediate(() => {
        if (!window.isDestroyed() && !overlayPresentationActive) {
          setOverlayIdlePresentationState(window);
        }
      });
    }
  });
  window.once('closed', () => {
    if (overlayWindow === window) {
      overlayWindow = null;
      overlayPresentationActive = false;
      overlayPresentationAwaitingShow = false;
    }
    overlayLoaded = false;
    pendingOverlayStart = null;
    overlayPasteTarget = null;
    overlayPasteContext = null;
    overlayPasteTargetPromise = null;
    unregisterOverlayCancelShortcut();
    scheduleMainAppPresenceRestore('global-voice-overlay-closed');
  });
  window.webContents.once('did-finish-load', () => {
    log.debug('global overlay renderer loaded', {
      elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
    });
  });
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.search = OVERLAY_QUERY;
    window.loadURL(url.toString());
  } else {
    window.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      { query: { view: 'voice-input-overlay' } },
    );
  }
  return window;
}

function normalizeDictionaryToastEntries(payload: unknown): DictionaryToastEntryPayload[] {
  if (!payload || typeof payload !== 'object') return [];
  const candidate = payload as {
    entryId?: unknown;
    term?: unknown;
    entries?: unknown;
  };
  const rawEntries = Array.isArray(candidate.entries)
    ? candidate.entries
    : [{ entryId: candidate.entryId, term: candidate.term }];
  const seenIds = new Set<string>();
  return rawEntries
    .map((rawEntry) => {
      if (!rawEntry || typeof rawEntry !== 'object') return null;
      const entry = rawEntry as { entryId?: unknown; term?: unknown };
      const entryId = typeof entry.entryId === 'string' ? entry.entryId.trim() : '';
      const term = typeof entry.term === 'string'
        ? entry.term.trim().slice(0, DICTIONARY_TOAST_MAX_TERM_CHARS)
        : '';
      if (!entryId || !term || seenIds.has(entryId)) return null;
      seenIds.add(entryId);
      return { entryId, term };
    })
    .filter((entry): entry is DictionaryToastEntryPayload => Boolean(entry))
    .slice(0, DICTIONARY_TOAST_MAX_ENTRIES);
}

function showDictionaryToastWindow(payload: DictionaryToastPayload): void {
  if (isOverlayPresentationOpen(getOverlayWindow())) {
    log.debug('dictionary toast suppressed: overlay presentation is open', {
      entries: payload.entries.length,
    });
    return;
  }
  closeDictionaryToastWindow();
  const window = createDictionaryToastWindow(payload);
  dictionaryToastWindow = window;
  dictionaryToastCloseTimer = setTimeout(() => {
    closeDictionaryToastWindow();
  }, DICTIONARY_TOAST_DURATION_MS);
}

export function showVoiceInputDictionaryToast(
  entries: DictionaryToastEntryPayload[],
  options?: { anchor?: DictionaryToastAnchor | null },
): void {
  if (entries.length === 0) return;
  showDictionaryToastWindow({
    entries,
    anchor: options?.anchor ?? null,
  });
}

function createDictionaryToastWindow(payload: DictionaryToastPayload): BrowserWindow {
  const bounds = computeDictionaryToastBounds(
    resolveDictionaryToastAnchorBounds(payload.anchor),
  );
  const window = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: process.platform !== 'darwin',
    show: false,
    focusable: true,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: createSecureWebPreferences({
      preload: path.join(__dirname, 'voiceInputOverlayPreload.js'),
      additionalArguments: buildVoiceOverlayAdditionalArguments(),
      backgroundThrottling: false,
      spellcheck: false,
    }),
  });

  markAppearanceSettingsReaderWindow(window);
  markMicrophonePermissionReaderWindow(window);
  window.once('closed', () => {
    if (dictionaryToastWindow === window) dictionaryToastWindow = null;
    if (dictionaryToastCloseTimer) {
      clearTimeout(dictionaryToastCloseTimer);
      dictionaryToastCloseTimer = null;
    }
    scheduleMainAppPresenceRestore('voice-dictionary-toast-closed');
  });
  window.webContents.once('did-finish-load', () => {
    if (window.isDestroyed()) return;
    window.setAlwaysOnTop(true, 'floating');
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: process.platform === 'darwin',
    });
    window.showInactive();
    scheduleMainAppPresenceRestore('voice-dictionary-toast-shown');
  });

  installWindowHiddenBroadcast(window);

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.search = DICTIONARY_TOAST_QUERY;
    url.searchParams.set('entries', JSON.stringify(payload.entries));
    window.loadURL(url.toString());
  } else {
    window.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      {
        query: {
          view: 'voice-input-dictionary-toast',
          entries: JSON.stringify(payload.entries),
        },
      },
    );
  }
  return window;
}

function startLoadedOverlaySession(window: BrowserWindow, shortcutInvokedAt: number): void {
  if (window.isDestroyed()) return;

  const presentationSeq = ++overlayPresentationSeq;
  let bestFocusedWindowFrame: Rectangle | null = null;
  let hasAuthoritativeFrame = false;
  let resolvePreferredFrame: () => void = () => {};
  const preferredFrameArrived = new Promise<void>((resolve) => {
    resolvePreferredFrame = resolve;
  });
  const wantsFocusedDisplay = shouldResolveFocusedDisplay();
  const captureOverlayPromise = captureOverlayPasteTarget(
    wantsFocusedDisplay
      ? {
        onFocusedWindowFrame: (frame, source) => {
          if (!frame || hasAuthoritativeFrame) return;
          bestFocusedWindowFrame = frame;
          if (source !== 'ax' && source !== 'win32') return;
          hasAuthoritativeFrame = true;
          resolvePreferredFrame();
        },
      }
      : undefined,
  );
  void captureOverlayPromise
    .then((captured) => {
      if (!hasAuthoritativeFrame && captured?.frame) bestFocusedWindowFrame = captured.frame;
      resolvePreferredFrame();
    })
    .catch(() => resolvePreferredFrame());
  const focusedDisplayQuery = wantsFocusedDisplay
    ? startFocusedDisplayQuery(preferredFrameArrived, () => bestFocusedWindowFrame)
    : null;
  positionOverlayWindow(window);
  prepareOverlayForDisplay(window);

  clearOverlayPasteTargetState();
  const targetPromise = captureOverlayPromise.then((captured) => captured?.target ?? null);
  overlayPasteTargetPromise = targetPromise;
  void captureOverlayPromise
    .then((captured) => {
      if (overlayWindow !== window || window.isDestroyed() || overlayPasteTargetPromise !== targetPromise) return;
      overlayPasteTarget = captured?.target ?? null;
      overlayPasteContext = captured?.context ?? null;
      overlayPasteTargetPromise = null;
      log.debug(PASTE_DEBUG_TAG, 'captured target for overlay', {
        target: describePasteTarget(overlayPasteTarget),
        context: summarizePasteContext(overlayPasteContext),
      });
    })
    .catch((error) => {
      if (overlayWindow !== window || window.isDestroyed() || overlayPasteTargetPromise !== targetPromise) return;
      overlayPasteTargetPromise = null;
      log.warn('capture paste target failed', { error: stringifyError(error) });
    });

  overlayEscapePresentedSeq = ++escapeLayerSeq;
  registerOverlayCancelShortcut();
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: process.platform === 'darwin',
  });
  window.webContents.send('voice-input:global-overlay-command', { type: 'start' });
  if (pendingModifierOverlaySubmit) {
    pendingModifierOverlaySubmit = false;
    setImmediate(() => {
      if (!isCurrentOverlayPresentation(window, presentationSeq)) {
        log.debug('pending modifier submit dropped: presentation no longer current');
        return;
      }
      window.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    });
  }
  const show = (): void => {
    if (!isCurrentOverlayPresentation(window, presentationSeq)) {
      log.debug('global overlay show skipped: presentation no longer current');
      return;
    }
    log.debug('global overlay ready to show', {
      elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
    });
    overlayPresentationAwaitingShow = false;
    window.showInactive();
    scheduleMainAppPresenceRestore('global-voice-overlay-shown');
  };
  if (!focusedDisplayQuery) {
    setImmediate(show);
    return;
  }
  overlayPresentationAwaitingShow = true;
  let showAttempted = false;
  const runShow = (): void => {
    if (showAttempted || !isCurrentOverlayPresentation(window, presentationSeq)) return;
    showAttempted = true;
    try {
      show();
    } catch (error) {
      overlayPresentationAwaitingShow = false;
      log.warn('global overlay show failed', {
        phase: 'show-overlay',
        error: describeErrorChain(error),
      });
    }
  };
  void focusedDisplayQuery
    .then((focusedDisplay) => {
      if (!isCurrentOverlayPresentation(window, presentationSeq)) {
        log.debug('focused display result dropped: overlay presentation no longer current');
        return;
      }
      if (focusedDisplay) {
        try {
          positionOverlayWindow(window, focusedDisplay);
        } catch (error) {
          log.warn('focused display overlay positioning failed; falling back to default show', {
            phase: 'position-overlay-window',
            error: describeErrorChain(error),
          });
        }
      }
      runShow();
    })
    .catch((error: unknown) => {
      log.warn('focused display query failed; falling back to default show', {
        phase: 'focused-display-query',
        error: describeErrorChain(error),
      });
      runShow();
    });
}

function isCurrentOverlayPresentation(window: BrowserWindow, presentationSeq: number): boolean {
  return overlayPresentationSeq === presentationSeq
    && overlayPresentationActive
    && overlayWindow === window
    && !window.isDestroyed();
}

function showPassiveOverlayWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  const previousBounds = lastPresentedOverlayBounds;
  if (previousBounds && isBoundsCenterOnDisplay(previousBounds, getOverlayPlacementDisplays())) {
    window.setBounds(previousBounds);
  } else {
    positionOverlayWindow(window);
  }
  overlayEscapePresentedSeq = ++escapeLayerSeq;
  registerOverlayCancelShortcut();
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: process.platform === 'darwin',
  });
  prepareOverlayForDisplay(window);
  window.showInactive();
  scheduleMainAppPresenceRestore('global-voice-overlay-passive-shown');
}

function positionOverlayWindow(window: BrowserWindow, display = getCursorDisplay()): void {
  const displays = getOverlayPlacementDisplays();
  const bounds = resolveOverlayInitialBounds({
    savedPosition: voiceInputOverlayPositionStore.read(),
    displays,
    activeDisplay: displays.find((candidate) => candidate.id === display.id) ?? null,
    size: { width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT },
    contentInset: OVERLAY_SHADOW_PADDING,
    edgePadding: OVERLAY_EDGE_PADDING,
    fallbackBounds: computeOverlayBounds(display),
  });
  lastPresentedOverlayBounds = bounds;
  window.setBounds(bounds);
}

function getCursorDisplay(): Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function shouldResolveFocusedDisplay(): boolean {
  if (
    process.platform !== 'darwin' &&
    process.platform !== 'win32' &&
    !isLinuxX11GlobalVoiceSupported(process.platform, process.env) &&
    !isHyprlandVoiceAutoPasteEnvironment(process.platform, process.env)
  ) {
    return false;
  }
  return screen.getAllDisplays().length > 1;
}

function startFocusedDisplayQuery(
  preferredFrameArrived: Promise<void>,
  readBestFrame: () => Rectangle | null,
): Promise<Display | null> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const settle = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      const frame = readBestFrame();
      if (!frame) {
        log.debug('focused display unresolved, falling back to cursor display', {
          elapsedMs: Date.now() - startedAt,
          timedOut,
        });
        resolve(null);
        return;
      }
      const display = screen.getDisplayMatching(frame);
      log.debug('focused display resolved', {
        elapsedMs: Date.now() - startedAt,
        displayId: display?.id,
        timedOut,
      });
      resolve(display ?? null);
    };
    const timer = setTimeout(() => settle(true), OVERLAY_FOCUSED_DISPLAY_DEADLINE_MS);
    void preferredFrameArrived
      .catch(() => undefined)
      .then(() => {
        clearTimeout(timer);
        settle(false);
      });
  });
}

function getOverlayPlacementDisplays(): OverlayPlacementDisplay[] {
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    workArea: display.workArea,
  }));
}

function computeOverlayBounds(display: Display): Rectangle {
  const x = Math.round(display.workArea.x + (display.workArea.width - OVERLAY_WIDTH) / 2);
  const availableHeight = Math.max(0, display.workArea.height - OVERLAY_HEIGHT);
  const preferredY = display.workArea.y + Math.round(availableHeight * OVERLAY_VERTICAL_PLACEMENT);
  const minY = display.workArea.y + OVERLAY_EDGE_PADDING;
  const maxY = display.workArea.y + display.workArea.height - OVERLAY_HEIGHT - OVERLAY_EDGE_PADDING;
  const y = Math.min(Math.max(preferredY, minY), Math.max(minY, maxY));
  return { x, y, width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT };
}

function resolveDictionaryToastAnchorBounds(anchor: DictionaryToastAnchor | null): Rectangle {
  if (!anchor) return computeOverlayBounds(getCursorDisplay());
  if (anchor.presentationSeq === overlayPresentationSeq
    && isBoundsCenterOnDisplay(anchor.bounds, getOverlayPlacementDisplays())) {
    return anchor.bounds;
  }
  log.debug('dictionary toast anchor dropped', {
    staleSession: anchor.presentationSeq !== overlayPresentationSeq,
  });
  return computeOverlayBounds(getCursorDisplay());
}

function computeDictionaryToastBounds(overlayBounds: Rectangle): Rectangle {
  return {
    x: Math.round(overlayBounds.x + (overlayBounds.width - DICTIONARY_TOAST_WIDTH) / 2),
    y: Math.round(overlayBounds.y + (overlayBounds.height - DICTIONARY_TOAST_HEIGHT) / 2),
    width: DICTIONARY_TOAST_WIDTH,
    height: DICTIONARY_TOAST_HEIGHT,
  };
}

async function copyTextToWaylandClipboard(
  text: string,
): Promise<'copiedToClipboardHidden' | 'clipboardUnconfirmed'> {
  const presentationSeq = overlayPresentationSeq;
  const writeResult = await waylandVoiceClipboard.writeAndVerifyText(text);
  const failureMeta = writeResult.dataControlFailureReason
    ? { dataControlFailureReason: writeResult.dataControlFailureReason }
    : {};
  if (!writeResult.ok) {
    log.warn('could not confirm Wayland clipboard copy; keeping overlay for manual copy', {
      chars: text.length,
      reason: writeResult.reason,
      ...failureMeta,
    });
    return 'clipboardUnconfirmed';
  }
  if (!writeResult.verified) {
    log.info('wrote global voice input text on Wayland without system clipboard confirmation', {
      chars: text.length,
      backend: writeResult.backend,
      reason: writeResult.reason,
      ...failureMeta,
    });
    return 'clipboardUnconfirmed';
  }
  const overlayStillCurrent = overlayPresentationSeq === presentationSeq;
  if (overlayStillCurrent) await hideOverlayWindow();
  const hintShown = showWaylandCopiedToClipboardHint();
  log.info('copied global voice input text to Wayland clipboard', {
    chars: text.length,
    backend: writeResult.backend,
    releasedOverlayFocus: overlayStillCurrent,
    ...(overlayStillCurrent ? {} : { overlaySuperseded: true }),
    hintShown,
    ...failureMeta,
  });
  return 'copiedToClipboardHidden';
}

async function pasteTextToFocusedTarget(
  text: string,
  rawTranscriptText?: string,
): Promise<'pasted' | 'copiedToClipboard' | 'copiedToClipboardHidden' | 'clipboardUnconfirmed'> {
  const toastAnchor = captureOverlayToastAnchor();
  const pasteTarget = await resolveOverlayPasteTarget();
  log.debug(PASTE_DEBUG_TAG, 'paste start', {
    chars: text.length,
    rawTranscriptChars: rawTranscriptText?.length ?? 0,
    target: describePasteTarget(pasteTarget),
  });
  if (process.platform === 'darwin') {
    await pasteTextToMacTarget(text, pasteTarget);
    scheduleExternalDictionaryLearningWatch(text, rawTranscriptText, pasteTarget, overlayPasteContext, toastAnchor);
    return 'pasted';
  }
  if (process.platform === 'win32') {
    await pasteTextToWindowsTarget(text, pasteTarget);
    if (overlayPasteTarget === pasteTarget && !overlayPresentationActive && !pendingOverlayStart) {
      clearOverlayPasteTargetState();
    }
    return 'pasted';
  }
  if (process.platform === 'linux') {
    if (isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
      await pasteTextToLinuxX11Target(text, pasteTarget);
      return 'pasted';
    }
    if (isWaylandGlobalShortcutsEnvironment(process.platform, process.env)) {
      if (isHyprlandVoiceAutoPasteEnvironment(process.platform, process.env)) {
        const hyprlandOutcome = await pasteTextToLinuxHyprlandTarget(text, pasteTarget);
        if (hyprlandOutcome === 'pasted') return 'pasted';
      }
      return copyTextToWaylandClipboard(text);
    }
    await pasteTextToLinuxX11Target(text, pasteTarget);
    return 'pasted';
  }

  const snapshot = captureClipboardSnapshot();
  clipboard.writeText(text);
  const pasteStartedAt = Date.now();
  try {
    await simulatePasteShortcut();
  } catch (pasteError) {
    if (snapshot) {
      restoreClipboardSnapshot(snapshot, text);
    } else {
      try {
        if (clipboard.readText('clipboard') === text) {
          clipboard.clear('clipboard');
          log.warn('cleared clipboard after non-darwin paste failure with no snapshot', {
            chars: text.length,
          });
        }
      } catch (clipboardError) {
        log.warn('clipboard tombstone after paste failure failed', {
          error: stringifyError(clipboardError),
        });
      }
    }
    throw pasteError;
  }
  log.info('pasted global voice input text', {
    chars: text.length,
    platform: process.platform,
    commandIssued: true,
    verified: false,
    elapsedMs: Date.now() - pasteStartedAt,
  });
  scheduleClipboardRestore(snapshot, text);
  return 'pasted';
}

async function pasteTextToMacTarget(text: string, pasteTarget: MacPasteTarget | null): Promise<void> {
  if (!pasteTarget?.processName) {
    throw new PasteCommandError(
      'Could not paste into the current app.',
      'Could not identify the target app for voice input paste.',
      'unavailable',
    );
  }

  const startedAt = Date.now();
  let result: MacTextInsertionHelperResult;
  try {
    result = await runMacTextInsertionHelper([
      '--command',
      'paste-verified',
      ...macTextInsertionTargetArgs(pasteTarget),
    ], {
      input: text,
      timeoutMs: MAC_TEXT_INSERTION_HELPER_PASTE_TIMEOUT_MS,
    });
  } catch (helperError) {
    try {
      if (clipboard.readText('clipboard') === text) {
        clipboard.clear('clipboard');
        log.warn('cleared clipboard after paste helper failure to avoid voice-text leak', {
          chars: text.length,
        });
      }
    } catch (clipboardError) {
      log.warn('clipboard tombstone after paste helper failure failed', {
        error: stringifyError(clipboardError),
      });
    }
    throw helperError;
  }
  log.info('native global voice input paste result', {
    chars: text.length,
    target: describePasteTarget(pasteTarget),
    outcome: result.outcome,
    reason: result.reason,
    method: result.method,
    timings: result.timings,
    commandIssued: result.commandIssued,
    commandTargetApp: result.commandTargetApp,
    commandTargetBundleId: result.commandTargetBundleId,
    providerRequested: result.providerRequested,
    requestedTypes: result.requestedTypes,
    restoredClipboard: result.restoredClipboard,
    focusedRole: result.focusedRole,
    beforeChars: result.beforeChars,
    afterChars: result.afterChars,
    beforeSelectedRange: result.beforeSelectedRange,
    afterSelectedRange: result.afterSelectedRange,
    beforeNumberOfCharacters: result.beforeNumberOfCharacters,
    afterNumberOfCharacters: result.afterNumberOfCharacters,
    enhancedAxAttempted: result.enhancedAxAttempted,
    enhancedAxHelped: result.enhancedAxHelped,
    error: result.error,
    elapsedMs: Date.now() - startedAt,
  });

  if (result.outcome === 'verified_success' && result.ok === true) {
    return;
  }

  if (isMacAccessibilityPermissionError(result.reason) || isMacAccessibilityPermissionError(result.error)) {
    throw new PasteCommandError(
      'Accessibility permission is required for automatic input.',
      result.reason || result.error || 'Accessibility permission is not granted.',
      'permission',
    );
  }
  if (isMacAppControlNotAllowedError(result.reason) || isMacAppControlNotAllowedError(result.error)) {
    throw new PasteCommandError(
      'This app is not one of the apps Cindy may control.',
      result.reason || result.error || 'App control is limited to chosen apps.',
      'appNotAllowed',
    );
  }

  const targetBundleId = result.commandTargetBundleId ?? pasteTarget?.bundleId ?? null;
  const acceptedAsTextRole =
    result.outcome === 'unconfirmed' &&
    result.commandIssued === true &&
    result.providerRequested === true &&
    isTextFocusedRole(result.focusedRole);
  const acceptedAsAxBlindConsumer =
    result.outcome === 'unconfirmed' &&
    result.commandIssued === true &&
    result.providerRequested === true &&
    result.focusedRole == null;
  if (acceptedAsTextRole || acceptedAsAxBlindConsumer) {
    const axBlindFlavor = isAxBlindBrowserBundleId(targetBundleId)
      ? 'ax-blind-browser'
      : 'ax-blind-consumer';
    log.warn('native global voice input paste accepted without AX verification', {
      chars: text.length,
      target: describePasteTarget(pasteTarget),
      reason: result.reason,
      focusedRole: result.focusedRole,
      acceptReason: acceptedAsTextRole ? 'text-role-focus' : axBlindFlavor,
      commandTargetApp: result.commandTargetApp,
      commandTargetBundleId: result.commandTargetBundleId,
      requestedTypes: result.requestedTypes,
    });
    return;
  }

  const message =
    result.outcome === 'unconfirmed'
      ? 'Could not confirm automatic input.'
      : 'Could not paste into the current app.';
  throw new PasteCommandError(
    message,
    result.reason || result.error || 'Automatic paste did not complete.',
    result.outcome === 'unconfirmed' ? 'unconfirmed' : 'unavailable',
  );
}

function scheduleClipboardRestore(
  snapshot: ClipboardSnapshot | null,
  expectedTemporaryText: string,
  delayMs: number = CLIPBOARD_RESTORE_DELAY_MS,
): void {
  if (!snapshot) return;
  log.debug(PASTE_DEBUG_TAG, 'clipboard restore scheduled', {
    delayMs,
  });
  setTimeout(() => {
    restoreClipboardSnapshot(snapshot, expectedTemporaryText);
  }, delayMs);
}

type CapturedOverlayTarget = {
  target: MacPasteTarget;
  context: MacPasteContext | null;
  frame: Rectangle | null;
};

async function captureOverlayPasteTarget(
  options?: { onFocusedWindowFrame?: (frame: Rectangle | null, source: string) => void },
): Promise<CapturedOverlayTarget | null> {
  if (process.platform === 'darwin') {
    return captureMacPasteTarget(options);
  }
  if (process.platform === 'win32') {
    return captureWindowsPasteTarget(options);
  }
  if (isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
    return captureLinuxX11PasteTarget(options);
  }
  if (isHyprlandVoiceAutoPasteEnvironment(process.platform, process.env)) {
    return captureLinuxHyprlandPasteTarget(options);
  }
  return null;
}

async function captureLinuxHyprlandPasteTarget(
  options?: { onFocusedWindowFrame?: (frame: Rectangle | null, source: string) => void },
): Promise<CapturedOverlayTarget | null> {
  const onFocusedWindowFrame = options?.onFocusedWindowFrame;
  try {
    const captured = await linuxHyprlandTextInsertionClient.captureTarget({
      withFocusedFrame: Boolean(onFocusedWindowFrame),
    });
    if (!captured) return null;
    if (onFocusedWindowFrame) {
      onFocusedWindowFrame(captured.frame, 'hyprland');
    }
    log.debug(PASTE_DEBUG_TAG, 'capture target result (linux-hyprland)', {
      target: describePasteTarget(captured.target),
      wmClass: captured.target.wmClass,
      hasFocusedWindowFrame: Boolean(captured.frame),
    });
    return {
      target: captured.target,
      context: null,
      frame: captured.frame,
    };
  } catch (error) {
    log.debug(PASTE_DEBUG_TAG, 'linux hyprland capture target unavailable', {
      error: getPasteErrorDetail(error),
    });
    return null;
  }
}

async function pasteTextToLinuxHyprlandTarget(
  text: string,
  pasteTarget: MacPasteTarget | null,
): Promise<'pasted' | 'fallbackToClipboard'> {
  const previousRestore = takePendingHyprlandClipboardRestore();
  const pasteStartedAt = Date.now();
  const result = await executeLinuxHyprlandGuardedPaste({
    text,
    target: pasteTarget,
    client: linuxHyprlandTextInsertionClient,
    clipboard: {
      captureSystemSnapshot: async () => {
        const snapshot = await waylandVoiceClipboard.captureSystemSnapshot();
        if (isPendingHyprlandTemporaryTextSnapshot(snapshot, previousRestore)) {
          return previousRestore!.snapshot;
        }
        return snapshot;
      },
      writeAndVerifyText: (value, options) =>
        waylandVoiceClipboard.writeAndVerifyText(value, options),
      restoreSystemSnapshot: (snapshot, expectedTemporaryText) =>
        waylandVoiceClipboard.restoreSystemSnapshot(snapshot, expectedTemporaryText),
    },
    beforePaste: () => hideOverlayWindow({ preservePasteTarget: true }),
    scheduleSnapshotRestore: (snapshot, expectedTemporaryText) =>
      scheduleHyprlandClipboardRestore(snapshot, expectedTemporaryText, LINUX_X11_CLIPBOARD_RESTORE_DELAY_MS),
  });
  if (result.ok) {
    log.info('pasted global voice input text', {
      chars: text.length,
      platform: process.platform,
      backend: 'hyprland-virtual-keyboard',
      target: describePasteTarget(pasteTarget),
      currentProcessName: result.currentProcessName,
      shortcut: result.shortcut,
      commandIssued: true,
      verified: Boolean(pasteTarget?.hyprAddress),
      elapsedMs: Date.now() - pasteStartedAt,
    });
    return 'pasted';
  }
  if (
    result.code === 'unavailable' &&
    (
      result.detail === 'hyprland_target_changed' ||
      result.detail === 'no_focused_window' ||
      result.detail === CLIPBOARD_SNAPSHOT_UNSUPPORTED_DETAIL
    )
  ) {
    throw new PasteCommandError(result.message, result.detail, result.code);
  }
  log.info('Hyprland auto-paste unavailable; falling back to Wayland clipboard', {
    detail: result.detail,
  });
  return 'fallbackToClipboard';
}

async function captureLinuxX11PasteTarget(
  options?: { onFocusedWindowFrame?: (frame: Rectangle | null, source: string) => void },
): Promise<CapturedOverlayTarget | null> {
  const onFocusedWindowFrame = options?.onFocusedWindowFrame;
  try {
    const captured = await linuxTextInsertionClient.captureTarget({
      withFocusedFrame: Boolean(onFocusedWindowFrame),
      physicalToDip: (rect) => screen.screenToDipRect(null, rect),
    });
    if (!captured) return null;
    if (onFocusedWindowFrame) {
      onFocusedWindowFrame(captured.frame, 'x11');
    }
    log.debug(PASTE_DEBUG_TAG, 'capture target result (linux-x11)', {
      target: describePasteTarget(captured.target),
      wmClass: captured.target.wmClass,
      hasFocusedWindowFrame: Boolean(captured.frame),
    });
    return {
      target: captured.target,
      context: null,
      frame: captured.frame,
    };
  } catch (error) {
    log.debug(PASTE_DEBUG_TAG, 'linux x11 capture target unavailable', {
      error: getPasteErrorDetail(error),
    });
    return null;
  }
}

async function pasteTextToLinuxX11Target(text: string, pasteTarget: MacPasteTarget | null): Promise<void> {
  if (!isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
    throw new PasteCommandError(
      'Automatic input on Linux requires an X11 session.',
      'linux_x11_session_required',
      'unavailable',
    );
  }
  const pasteStartedAt = Date.now();
  const result = await executeLinuxX11GuardedPaste({
    text,
    target: pasteTarget,
    client: linuxTextInsertionClient,
    clipboard: {
      writeText: (value) => clipboard.writeText(value, 'clipboard'),
      readText: () => clipboard.readText('clipboard'),
      clear: () => clipboard.clear('clipboard'),
    },
    captureSnapshot: captureClipboardSnapshot,
    restoreSnapshotSync: restoreClipboardSnapshot,
    scheduleSnapshotRestore: (snapshot, expectedTemporaryText) =>
      scheduleClipboardRestore(snapshot, expectedTemporaryText, LINUX_X11_CLIPBOARD_RESTORE_DELAY_MS),
  });
  if (!result.ok) {
    throw new PasteCommandError(result.message, result.detail, result.code);
  }
  log.info('pasted global voice input text via x11', {
    chars: text.length,
    platform: process.platform,
    target: describePasteTarget(pasteTarget),
    currentProcessName: result.currentProcessName,
    shortcut: result.shortcut,
    commandIssued: true,
    verified: Boolean(pasteTarget?.xid || pasteTarget?.pid),
    elapsedMs: Date.now() - pasteStartedAt,
  });
}

async function focusLinuxX11PasteTarget(pasteTarget: MacPasteTarget | null | undefined): Promise<void> {
  if (!isLinuxX11GlobalVoiceSupported(process.platform, process.env)) {
    throw new PasteCommandError(
      'Restoring target focus on Linux requires an X11 session.',
      'linux_x11_session_required',
      'unavailable',
    );
  }
  if (!pasteTarget?.xid && !pasteTarget?.pid) {
    throw new PasteCommandError(
      'Could not identify the target app for voice input.',
      'Missing Linux X11 target XID/PID.',
      'unavailable',
    );
  }
  const result = await linuxTextInsertionClient.restoreFocus(pasteTarget);
  if (!result.ok) {
    throw new PasteCommandError(
      'Could not restore focus to the target app.',
      result.reason || 'linux_x11_restore_focus_failed',
      'unavailable',
    );
  }
}

async function captureWindowsPasteTarget(
  options?: { onFocusedWindowFrame?: (frame: Rectangle | null, source: string) => void },
): Promise<CapturedOverlayTarget | null> {
  const onFocusedWindowFrame = options?.onFocusedWindowFrame;
  try {
    const captured = await windowsTextInsertionClient.captureTarget({
      withFocusedFrame: Boolean(onFocusedWindowFrame),
      physicalToDip: (rect) => screen.screenToDipRect(null, rect),
    });
    if (!captured) return null;
    if (onFocusedWindowFrame) {
      onFocusedWindowFrame(captured.frame, 'win32');
    }
    log.debug(PASTE_DEBUG_TAG, 'capture target result (win32)', {
      target: describePasteTarget(captured.target),
      context: summarizePasteContext(captured.context),
      hasFocusedWindowFrame: Boolean(captured.frame),
    });
    return {
      target: captured.target,
      context: captured.context,
      frame: captured.frame,
    };
  } catch (error) {
    log.debug(PASTE_DEBUG_TAG, 'windows capture target unavailable', {
      error: getPasteErrorDetail(error),
    });
    return null;
  }
}

async function pasteTextToWindowsTarget(text: string, pasteTarget: MacPasteTarget | null): Promise<void> {
  const pasteStartedAt = Date.now();
  const result = await executeWindowsGuardedPaste({
    text,
    target: pasteTarget,
    client: windowsTextInsertionClient,
    clipboard: {
      writeText: (value) => clipboard.writeText(value, 'clipboard'),
      readText: () => clipboard.readText('clipboard'),
      clear: () => clipboard.clear('clipboard'),
    },
    captureSnapshot: captureClipboardSnapshot,
    restoreSnapshotSync: restoreClipboardSnapshot,
    scheduleSnapshotRestore: scheduleClipboardRestore,
  });
  if (!result.ok) {
    throw new PasteCommandError(result.message, result.detail, result.code);
  }
  log.info('pasted global voice input text', {
    chars: text.length,
    platform: process.platform,
    target: describePasteTarget(pasteTarget),
    currentProcessName: result.currentProcessName,
    commandIssued: true,
    verified: Boolean(pasteTarget?.hwnd || pasteTarget?.pid),
    elapsedMs: Date.now() - pasteStartedAt,
  });
}

async function focusWindowsPasteTarget(pasteTarget: MacPasteTarget | null | undefined): Promise<void> {
  if (!pasteTarget?.hwnd && !pasteTarget?.pid) {
    throw new PasteCommandError(
      'Could not identify the target app for voice input paste.',
      'Missing Windows target HWND/PID.',
      'unavailable',
    );
  }
  const result = await windowsTextInsertionClient.restoreFocus(pasteTarget);
  if (!result.ok) {
    throw new PasteCommandError(
      'Could not restore focus to the target app.',
      result.reason || 'windows_restore_focus_failed',
      'unavailable',
    );
  }
}

async function captureMacPasteTarget(
  options?: { onFocusedWindowFrame?: (frame: Rectangle | null, source: string) => void },
): Promise<CapturedOverlayTarget | null> {
  if (process.platform !== 'darwin') return null;
  const onFocusedWindowFrame = options?.onFocusedWindowFrame;
  try {
    const args = ['--command', 'capture-target'];
    if (onFocusedWindowFrame) args.push('--with-focused-frame');
    const helperResult = await runMacTextInsertionHelper(args, {
      onProgress: onFocusedWindowFrame
        ? (event) => {
          if (event.event !== 'focused-window-frame') return;
          onFocusedWindowFrame(
            normalizeFocusedWindowFrame(event.frame),
            typeof event.frameSource === 'string' ? event.frameSource : 'unknown',
          );
        }
        : undefined,
    });
    if (helperResult.ok && helperResult.target?.processName) {
      const frame = normalizeFocusedWindowFrame(helperResult.frame);
      log.debug(PASTE_DEBUG_TAG, 'capture target result (native)', {
        target: describePasteTarget(helperResult.target),
        context: summarizePasteContext(helperResult.context),
        enhancedAxAttempted: Boolean(helperResult.enhancedAxAttempted),
        enhancedAxHelped: Boolean(helperResult.enhancedAxHelped),
        hasFocusedWindowFrame: Boolean(frame),
        frameSource: helperResult.frameSource,
      });
      return {
        target: helperResult.target,
        context: helperResult.context ?? null,
        frame,
      };
    }
  } catch (error) {
    log.debug(PASTE_DEBUG_TAG, 'native capture target unavailable, falling back to osascript', {
      error: getPasteErrorDetail(error),
    });
  }
  try {
    const stdout = await execFilePromise(
      '/usr/bin/osascript',
      [
        '-e',
        [
          'tell application "System Events"',
          'set frontApp to first application process whose frontmost is true',
          'set frontName to name of frontApp',
          'set frontBundleId to ""',
          'try',
          'set frontBundleId to bundle identifier of frontApp',
          'end try',
          'set frontPid to unix id of frontApp',
          'return frontName & linefeed & frontBundleId & linefeed & frontPid',
          'end tell',
        ].join('\n'),
      ],
      'Could not capture focused app for voice input paste.',
    );
    const [processName, bundleId, pidValue] = stdout.trim().split(/\r?\n/);
    if (!processName) return null;
    const pid = parseOptionalInteger(pidValue);
    log.debug(PASTE_DEBUG_TAG, 'capture target result', {
      processName,
      bundleId: bundleId || '<empty>',
      pid,
    });
    return {
      target: { processName, bundleId: bundleId ?? '', pid },
      context: null,
      frame: null,
    };
  } catch (error) {
    log.warn('capture paste target failed', { error: stringifyError(error) });
    return null;
  }
}

function scheduleExternalDictionaryLearningWatch(
  insertedText: string,
  rawTranscriptText: string | undefined,
  target: MacPasteTarget | null,
  context: MacPasteContext | null,
  toastAnchor: DictionaryToastAnchor | null,
): void {
  if (process.platform !== 'darwin') return;
  cancelExternalDictionaryLearningWatch();
  if (!target?.processName || !insertedText.trim()) {
    log.debug('external dictionary learning watch not scheduled', {
      reason: !target?.processName
        ? 'missing_target'
        : 'empty_inserted_text',
      target: describePasteTarget(target),
      insertedChars: insertedText.length,
      context: summarizePasteContext(context),
      ...externalDictionaryLearningTextDebug({
        insertedText,
        originalContext: context,
      }),
    });
    return;
  }
  const watchContext = normalizeInitialDictionaryLearningContext(context, insertedText);

  const now = Date.now();
  const watch: ExternalDictionaryLearningWatch = {
    id: `external-dict-${now}-${Math.random().toString(36).slice(2)}`,
    target,
    context: watchContext,
    insertedText,
    rawTranscriptText,
    createdAt: now,
    lastActivityAt: now,
    timers: [],
    completed: false,
    inspecting: false,
    toastAnchor,
  };
  externalDictionaryLearningWatch = watch;
  EXTERNAL_DICTIONARY_LEARNING_POLL_DELAYS_MS.forEach((delayMs) => {
    scheduleExternalDictionaryLearningPoll(watch, delayMs);
  });
  log.debug('external dictionary learning watch scheduled', {
    target: describePasteTarget(target),
    insertedChars: insertedText.length,
    rawTranscriptChars: rawTranscriptText?.length ?? 0,
    pollDelaysMs: EXTERNAL_DICTIONARY_LEARNING_POLL_DELAYS_MS,
    trackTimeoutMs: EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
    baselineMode: watchContext ? 'pre_paste_context' : 'await_post_paste_context',
    ...externalDictionaryLearningTextDebug({
      insertedText,
      originalContext: watchContext,
    }),
  });
}

function normalizeInitialDictionaryLearningContext(
  context: MacPasteContext | null,
  insertedText: string,
): MacPasteContext | null {
  if (!context) return null;
  const baseline = deriveInsertedTextBaselineContext(context, insertedText);
  if (baseline) return baseline;
  if (!isTextFocusedRole(context.focusedRole)) return null;
  const hasCursorRange =
    Number.isFinite(context.selectionLocation) &&
    Number.isFinite(context.selectionLength);
  const hasSideAnchor = Boolean(context.selectionBefore || context.selectionAfter);
  return hasCursorRange || hasSideAnchor ? context : null;
}

function deriveInsertedTextBaselineContext(
  context: MacPasteContext | null,
  insertedText: string,
): MacPasteContext | null {
  const fullFieldContent = context?.fullFieldContent;
  if (!fullFieldContent || !insertedText) return null;
  const index = fullFieldContent.lastIndexOf(insertedText);
  if (index < 0) return null;
  return {
    ...context,
    selectionBefore: fullFieldContent.slice(0, index),
    selectedText: insertedText,
    selectionAfter: fullFieldContent.slice(index + insertedText.length),
    selectionLocation: index,
    selectionLength: insertedText.length,
  };
}

function scheduleExternalDictionaryLearningPoll(
  watch: ExternalDictionaryLearningWatch,
  delayMs: number,
): void {
  const timer = setTimeout(() => {
    watch.timers = watch.timers.filter((item) => item !== timer);
    void inspectExternalDictionaryLearningWatch(watch);
  }, delayMs);
  watch.timers.push(timer);
}

function continueExternalDictionaryLearningWatch(
  watch: ExternalDictionaryLearningWatch,
  reason: string,
): boolean {
  if (watch.completed || externalDictionaryLearningWatch !== watch) return false;
  const now = Date.now();
  const elapsedMs = now - watch.createdAt;
  const idleMs = now - watch.lastActivityAt;
  if (idleMs >= EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS) {
    if (finalizePendingExternalDictionaryLearningEdit(watch, 'track_timeout')) {
      return false;
    }
    log.debug('external dictionary learning watch expired', {
      reason,
      target: describePasteTarget(watch.target),
      elapsedMs,
      idleMs,
      trackTimeoutMs: EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
    });
    cancelExternalDictionaryLearningWatch();
    return false;
  }
  const delayMs = Math.min(
    EXTERNAL_DICTIONARY_LEARNING_IDLE_POLL_MS,
    EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS - idleMs,
  );
  scheduleExternalDictionaryLearningPoll(watch, delayMs);
  return true;
}

async function inspectExternalDictionaryLearningWatch(
  watch: ExternalDictionaryLearningWatch,
): Promise<void> {
  if (watch.completed || externalDictionaryLearningWatch !== watch || watch.inspecting) return;
  watch.inspecting = true;
  try {
    const captured = await captureMacPasteTargetForLearning(watch.target);
    if (watch.completed || externalDictionaryLearningWatch !== watch) return;
    if (!captured?.context) {
      if (finalizePendingExternalDictionaryLearningEdit(watch, 'capture_missing_context')) {
        return;
      }
      logExternalDictionaryLearningPollSkipped(watch, 'capture_missing_context', {
        currentContext: null,
      });
      continueExternalDictionaryLearningWatch(watch, 'capture_missing_context');
      return;
    }

    if (!watch.context) {
      const baselineContext = deriveInsertedTextBaselineContext(captured.context, watch.insertedText);
      if (!baselineContext) {
        logExternalDictionaryLearningPollSkipped(watch, 'awaiting_inserted_text_baseline', {
          currentContext: summarizePasteContext(captured.context),
        }, {
          currentContext: captured.context,
        });
        continueExternalDictionaryLearningWatch(watch, 'awaiting_inserted_text_baseline');
        return;
      }
      watch.context = baselineContext;
      watch.lastActivityAt = Date.now();
      log.debug('external dictionary learning baseline captured after paste', {
        target: describePasteTarget(watch.target),
        insertedChars: watch.insertedText.length,
        elapsedMs: Date.now() - watch.createdAt,
        context: summarizePasteContext(baselineContext),
      });
      continueExternalDictionaryLearningWatch(watch, 'baseline_captured');
      return;
    }

    const editResult = inspectExternalEditedInsertedText({
      originalContext: watch.context,
      currentContext: captured.context,
      insertedText: watch.insertedText,
    });
    if (!editResult.ok || !editResult.editedText) {
      if (EXTERNAL_DICTIONARY_LEARNING_PENDING_FINALIZE_REASONS.has(editResult.reason)) {
        if (finalizePendingExternalDictionaryLearningEdit(watch, editResult.reason, captured.context)) {
          return;
        }
      } else {
        if (watch.pendingEdit) {
          watch.lastActivityAt = Date.now();
        }
        watch.pendingEdit = undefined;
      }
      logExternalDictionaryLearningPollSkipped(watch, editResult.reason, {
        currentContext: summarizePasteContext(captured.context),
        expectedWindowChars: editResult.expectedWindowChars,
        currentWindowChars: editResult.currentWindowChars,
        insertedChars: editResult.insertedChars,
        leftAnchorChars: editResult.leftAnchorChars,
        rightAnchorChars: editResult.rightAnchorChars,
      }, {
        currentContext: captured.context,
      });
      if (EXTERNAL_DICTIONARY_LEARNING_TRANSIENT_SKIP_REASONS.has(editResult.reason)) {
        continueExternalDictionaryLearningWatch(watch, editResult.reason);
      }
      return;
    }
    const editedText = editResult.editedText;
    if (editedText === watch.insertedText) {
      if (watch.pendingEdit) {
        watch.lastActivityAt = Date.now();
      }
      watch.pendingEdit = undefined;
      logExternalDictionaryLearningPollSkipped(watch, 'edited_same_as_inserted', {
        currentContext: summarizePasteContext(captured.context),
        editedChars: editedText.length,
      }, {
        currentContext: captured.context,
        editedText,
      });
      continueExternalDictionaryLearningWatch(watch, 'edited_same_as_inserted');
      return;
    }

    const now = Date.now();
    const pending = watch.pendingEdit;
    if (!pending || pending.editedText !== editedText) {
      watch.lastActivityAt = now;
      watch.pendingEdit = {
        editedText,
        detectedAt: now,
        reason: editResult.reason,
      };
      continueExternalDictionaryLearningWatch(watch, editResult.reason);
      log.debug('external dictionary learning edit activity observed', {
        target: describePasteTarget(watch.target),
        insertedChars: watch.insertedText.length,
        editedChars: editedText.length,
        reason: editResult.reason,
        trackTimeoutMs: EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
        elapsedMs: now - watch.createdAt,
        ...externalDictionaryLearningTextDebug({
          insertedText: watch.insertedText,
          editedText,
          originalContext: watch.context,
          currentContext: captured.context,
        }),
      });
      return;
    }

    log.debug('external dictionary learning edit unchanged, waiting for track timeout', {
      target: describePasteTarget(watch.target),
      insertedChars: watch.insertedText.length,
      rawTranscriptChars: watch.rawTranscriptText?.length ?? 0,
      editedChars: editedText.length,
      idleMs: now - watch.lastActivityAt,
      trackTimeoutMs: EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
      elapsedMs: Date.now() - watch.createdAt,
      ...externalDictionaryLearningTextDebug({
        insertedText: watch.insertedText,
        editedText,
        originalContext: watch.context,
        currentContext: captured.context,
      }),
    });
    continueExternalDictionaryLearningWatch(watch, 'pending_edit_unchanged');
  } finally {
    if (!watch.completed && externalDictionaryLearningWatch === watch) {
      watch.inspecting = false;
    }
  }
}

function finalizePendingExternalDictionaryLearningEdit(
  watch: ExternalDictionaryLearningWatch,
  triggerReason: string,
  currentContext?: MacPasteContext | null,
): boolean {
  const pending = watch.pendingEdit;
  if (!pending || !watch.context || watch.completed || externalDictionaryLearningWatch !== watch) {
    return false;
  }
  const originalContext = watch.context;
  watch.completed = true;
  cancelExternalDictionaryLearningWatch();
  publishExternalDictionaryLearningEvidence({
    source: 'external_overlay',
    rawTranscriptText: watch.rawTranscriptText,
    beforeText: watch.insertedText,
    afterText: pending.editedText,
    context: {
      activeApp: watch.target.processName,
      selectionBefore: originalContext.selectionBefore,
      selectedText: originalContext.selectedText,
      selectionAfter: originalContext.selectionAfter,
    },
  }, watch.toastAnchor);
  log.debug('external dictionary learning pending evidence finalized', {
    target: describePasteTarget(watch.target),
    triggerReason,
    originalReason: pending.reason,
    insertedChars: watch.insertedText.length,
    rawTranscriptChars: watch.rawTranscriptText?.length ?? 0,
    editedChars: pending.editedText.length,
    idleMs: Date.now() - watch.lastActivityAt,
    trackTimeoutMs: EXTERNAL_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS,
    elapsedMs: Date.now() - watch.createdAt,
    ...externalDictionaryLearningTextDebug({
      insertedText: watch.insertedText,
      editedText: pending.editedText,
      originalContext,
      currentContext,
    }),
  });
  return true;
}

async function captureMacPasteTargetForLearning(
  expectedTarget: MacPasteTarget,
): Promise<CapturedOverlayTarget | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const helperResult = await runMacTextInsertionHelper(['--command', 'capture-target']);
    if (!helperResult.ok || !helperResult.target?.processName || !helperResult.context) {
      log.debug('external dictionary learning capture missing context', {
        expected: describePasteTarget(expectedTarget),
        helperOk: Boolean(helperResult.ok),
        hasTarget: Boolean(helperResult.target?.processName),
        hasContext: Boolean(helperResult.context),
        context: summarizePasteContext(helperResult.context),
        enhancedAxAttempted: Boolean(helperResult.enhancedAxAttempted),
        enhancedAxHelped: Boolean(helperResult.enhancedAxHelped),
        outcome: helperResult.outcome ?? null,
        reason: helperResult.reason ?? null,
        error: helperResult.error ?? null,
      });
      return null;
    }
    if (!isSameMacPasteTarget(helperResult.target, expectedTarget)) {
      log.debug('external dictionary learning skipped: frontmost target changed', {
        expected: describePasteTarget(expectedTarget),
        actual: describePasteTarget(helperResult.target),
        context: summarizePasteContext(helperResult.context),
        enhancedAxAttempted: Boolean(helperResult.enhancedAxAttempted),
        enhancedAxHelped: Boolean(helperResult.enhancedAxHelped),
      });
      return null;
    }
    log.debug('external dictionary learning capture result', {
      target: describePasteTarget(helperResult.target),
      context: summarizePasteContext(helperResult.context),
      enhancedAxAttempted: Boolean(helperResult.enhancedAxAttempted),
      enhancedAxHelped: Boolean(helperResult.enhancedAxHelped),
    });
    return {
      target: helperResult.target,
      context: helperResult.context,
      frame: null,
    };
  } catch (error) {
    log.debug('external dictionary learning capture failed', {
      target: describePasteTarget(expectedTarget),
      error: getPasteErrorDetail(error),
    });
    return null;
  }
}

function logExternalDictionaryLearningPollSkipped(
  watch: ExternalDictionaryLearningWatch,
  reason: string,
  details?: Record<string, unknown>,
  debugText?: {
    currentContext?: MacPasteContext | null;
    editedText?: string;
  },
): void {
  log.debug('external dictionary learning poll skipped', {
    reason,
    target: describePasteTarget(watch.target),
    originalContext: summarizePasteContext(watch.context),
    insertedChars: watch.insertedText.length,
    elapsedMs: Date.now() - watch.createdAt,
    ...details,
    ...externalDictionaryLearningTextDebug({
      insertedText: watch.insertedText,
      editedText: debugText?.editedText,
      originalContext: watch.context,
      currentContext: debugText?.currentContext,
    }),
  });
}

function isSameMacPasteTarget(lhs: MacPasteTarget, rhs: MacPasteTarget): boolean {
  if (lhs.pid !== undefined && rhs.pid !== undefined) return lhs.pid === rhs.pid;
  if (lhs.bundleId && rhs.bundleId) return lhs.bundleId === rhs.bundleId;
  return Boolean(lhs.processName && rhs.processName && lhs.processName === rhs.processName);
}

function publishExternalDictionaryLearningEvidence(
  evidence: Pick<DictationDictionaryAdviceInput, 'source' | 'rawTranscriptText' | 'beforeText' | 'afterText' | 'context'>,
  toastAnchor: DictionaryToastAnchor | null,
): void {
  const window = getOverlayWindow();
  if (!window || window.isDestroyed()) return;
  if (toastAnchor) {
    pendingDictionaryToastAnchors.push(toastAnchor);
    while (pendingDictionaryToastAnchors.length > DICTIONARY_TOAST_ANCHOR_MAX_ENTRIES) {
      pendingDictionaryToastAnchors.shift();
    }
  }
  window.webContents.send(VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL, { evidence });
}

function captureOverlayToastAnchor(): DictionaryToastAnchor | null {
  if (!lastPresentedOverlayBounds) return null;
  return { bounds: lastPresentedOverlayBounds, presentationSeq: overlayPresentationSeq };
}

export function takeOverlayDictionaryToastAnchor(): DictionaryToastAnchor | null {
  while (pendingDictionaryToastAnchors.length > 0) {
    const candidate = pendingDictionaryToastAnchors.shift();
    if (candidate && candidate.presentationSeq === overlayPresentationSeq) return candidate;
  }
  return null;
}

function summarizePasteContext(context: MacPasteContext | null | undefined): Record<string, number | string | null> | null {
  if (!context) return null;
  return {
    selectionBeforeChars: context.selectionBefore?.length ?? 0,
    selectedTextChars: context.selectedText?.length ?? 0,
    selectionAfterChars: context.selectionAfter?.length ?? 0,
    fullFieldContentChars: context.fullFieldContent?.length ?? 0,
    fullFieldContentTruncated: context.fullFieldContentTruncated === true ? 'true' : 'false',
    totalChars: context.totalChars ?? 0,
    selectionLocation: context.selectionLocation ?? null,
    selectionLength: context.selectionLength ?? null,
    focusedRole: context.focusedRole ?? null,
    contextSource: context.contextSource ?? null,
  };
}

function externalDictionaryLearningTextDebug(input: {
  insertedText?: string;
  editedText?: string;
  originalContext?: MacPasteContext | null;
  currentContext?: MacPasteContext | null;
}): Record<string, unknown> {
  if (!EXTERNAL_DICTIONARY_TEXT_DEBUG) return {};
  return {
    debugText: {
      insertedText: input.insertedText ?? null,
      editedText: input.editedText ?? null,
      originalContext: pasteContextText(input.originalContext),
      currentContext: pasteContextText(input.currentContext),
    },
  };
}

function pasteContextText(context: MacPasteContext | null | undefined): Record<string, string | null> | null {
  if (!context) return null;
  return {
    selectionBefore: context.selectionBefore ?? '',
    selectedText: context.selectedText ?? '',
    selectionAfter: context.selectionAfter ?? '',
    fullFieldContent: context.fullFieldContent ?? null,
    focusedRole: context.focusedRole ?? null,
    contextSource: context.contextSource ?? null,
  };
}

async function resolveOverlayPasteTarget(): Promise<MacPasteTarget | null> {
  if (
    process.platform !== 'darwin' &&
    process.platform !== 'win32' &&
    !isLinuxX11GlobalVoiceSupported(process.platform, process.env) &&
    !isHyprlandVoiceAutoPasteEnvironment(process.platform, process.env)
  ) {
    return null;
  }
  if (overlayPasteTarget) {
    log.debug(PASTE_DEBUG_TAG, 'resolve target from cache', {
      target: describePasteTarget(overlayPasteTarget),
    });
    return overlayPasteTarget;
  }
  const pendingTargetPromise = overlayPasteTargetPromise;
  if (!pendingTargetPromise) {
    log.debug(PASTE_DEBUG_TAG, 'resolve target missing promise');
    return null;
  }
  try {
    const resolvedTarget = await pendingTargetPromise;
    if (overlayPasteTargetPromise === pendingTargetPromise) {
      overlayPasteTarget = resolvedTarget;
    }
    log.debug(PASTE_DEBUG_TAG, 'resolve target from promise', {
      target: describePasteTarget(resolvedTarget),
    });
    return resolvedTarget;
  } catch (error) {
    log.warn('resolve paste target failed', { error: stringifyError(error) });
    return null;
  }
}

function macTextInsertionTargetArgs(pasteTarget: MacPasteTarget): string[] {
  const args: string[] = [];
  if (pasteTarget.pid !== undefined) {
    args.push('--target-pid', String(pasteTarget.pid));
  }
  args.push('--target-bundle-id', pasteTarget.bundleId ?? '');
  args.push('--target-name', pasteTarget.processName ?? '');
  return args;
}

async function runMacTextInsertionHelper(
  args: string[],
  options?: {
    input?: string;
    timeoutMs?: number;
    onProgress?: (event: MacTextInsertionHelperResult) => void;
  },
): Promise<MacTextInsertionHelperResult> {
  const helperPath = await resolveMacTextInsertionHelperPath();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const stdout = options?.onProgress
    ? await spawnHelperWithProgressPromise(helperPath, args, timeoutMs, options.onProgress)
    : await execFilePromise(helperPath, args, 'Could not run macOS text insertion helper.', {
      timeoutMs,
      input: options?.input,
    });
  try {
    return parseMacTextInsertionHelperResult(stdout);
  } catch (error) {
    throw new PasteCommandError(
      'Could not run macOS text insertion helper.',
      `Invalid helper response: ${error instanceof Error ? error.message : String(error)}. Stdout bytes: ${stdout.length}.`,
    );
  }
}

export async function runMacTextInsertionHelperCommand(
  args: string[],
  options?: { input?: string; timeoutMs?: number },
): Promise<MacTextInsertionHelperResult> {
  const result = await runMacTextInsertionHelper(args, options);
  assertHelperCommandSucceeded(result);
  return result;
}

export async function spawnMacTextInsertionHelper(args: string[]) {
  const helperPath = await resolveMacTextInsertionHelperPath();
  return waitForSpawnedProcess(
    spawn(helperPath, args, { stdio: ['pipe', 'ignore', 'pipe'] }),
    (error) => {
      log.warn('macOS text insertion helper failed after spawn', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}

export function parseMacTextInsertionHelperResult(stdout: string): MacTextInsertionHelperResult {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) throw new Error('Empty helper response');
  return JSON.parse(lastLine) as MacTextInsertionHelperResult;
}

function spawnHelperWithProgressPromise(
  command: string,
  args: string[],
  timeoutMs: number,
  onProgress: (event: MacTextInsertionHelperResult) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let pending = '';
    let stderr = '';
    let settled = false;

    const settle = (run: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run();
    };
    const timer = setTimeout(() => {
      settle(() => {
        child.kill('SIGTERM');
        reject(new PasteCommandError(
          'Could not run macOS text insertion helper.',
          `Helper timed out after ${timeoutMs}ms.`,
        ));
      });
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (text: string) => {
      stdout += text;
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as MacTextInsertionHelperResult & { event?: string };
          if (parsed.event) onProgress(parsed);
        } catch {
        }
      }
    });
    child.stderr.on('data', (text: string) => {
      stderr += text;
    });
    child.on('error', (error) => {
      settle(() => reject(new PasteCommandError(
        'Could not run macOS text insertion helper.',
        error.message,
      )));
    });
    child.on('close', (code) => {
      settle(() => {
        if (code === 0) {
          resolve(stdout);
          return;
        }
        reject(new PasteCommandError(
          'Could not run macOS text insertion helper.',
          stderr.trim() || `Helper exited with code ${code}.`,
        ));
      });
    });
  });
}

let macTextInsertionHelperPathPromise: Promise<string> | null = null;

function resolveMacTextInsertionHelperPath(): Promise<string> {
  if (macTextInsertionHelperPathPromise) return macTextInsertionHelperPathPromise;
  macTextInsertionHelperPathPromise = (async () => {
    const packagedPath = path.join(process.resourcesPath, MAC_TEXT_INSERTION_HELPER_RESOURCE);
    if (fs.existsSync(packagedPath)) return packagedPath;
    await buildDevMacTextInsertionHelper();
    return getMacTextInsertionHelperDevBinary();
  })().catch((error) => {
    macTextInsertionHelperPathPromise = null;
    throw error;
  });
  return macTextInsertionHelperPathPromise;
}

async function buildDevMacTextInsertionHelper(): Promise<void> {
  const source = resolveDevMacTextInsertionHelperSource();
  const binary = getMacTextInsertionHelperDevBinary();
  if (!fs.existsSync(source)) {
    throw new PasteCommandError(
      'Could not run macOS text insertion helper.',
      `Helper source missing at ${source}`,
    );
  }
  if (fs.existsSync(binary)) {
    const sourceMtimeMs = fs.statSync(source).mtimeMs;
    const binaryMtimeMs = fs.statSync(binary).mtimeMs;
    if (binaryMtimeMs >= sourceMtimeMs) return;
  }
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  await execFilePromise(
    'swiftc',
    [source, '-o', binary],
    'Could not build macOS text insertion helper.',
    { timeoutMs: 10_000 },
  );
  fs.chmodSync(binary, 0o755);
  log.info('built dev macOS text insertion helper', {
    path: binary,
  });
}

function resolveDevMacTextInsertionHelperSource(): string {
  const appPathSource = path.join(app.getAppPath(), MAC_TEXT_INSERTION_HELPER_SOURCE_RELATIVE);
  if (fs.existsSync(appPathSource)) return appPathSource;
  return path.join(__dirname, '..', '..', MAC_TEXT_INSERTION_HELPER_SOURCE_RELATIVE);
}

function getMacTextInsertionHelperDevBinary(): string {
  return path.join(app.getPath('userData'), 'voice-input', 'xdt-macos-text-insertion-helper');
}

async function focusMacPasteTarget(pasteTarget: MacPasteTarget | null | undefined): Promise<void> {
  if (process.platform !== 'darwin') return;
  if (!pasteTarget?.processName) {
    throw new Error('Could not identify the target app for voice input paste.');
  }
  const stdout = await execFilePromise(
    '/usr/bin/osascript',
    [
      '-e',
      [
        'on run argv',
        'set targetBundleId to item 1 of argv',
        'set targetName to item 2 of argv',
        'tell application "System Events"',
        'if targetBundleId is not "" then',
        'try',
        'set frontmost of first application process whose bundle identifier is targetBundleId to true',
        'end try',
        'end if',
        'if targetName is not "" then',
        'try',
        'set frontmost of first application process whose name is targetName to true',
        'end try',
        'end if',
        'delay 0.03',
        'set frontApp to first application process whose frontmost is true',
        'set frontName to name of frontApp',
        'return frontName',
        'end tell',
        'end run',
      ].join('\n'),
      pasteTarget.bundleId,
      pasteTarget.processName,
    ],
    'Could not restore focus to the target app.',
  );
  log.debug(PASTE_DEBUG_TAG, 'restore target focus result', {
    target: describePasteTarget(pasteTarget),
    frontApp: stdout.trim() || '<empty>',
  });
}

function captureClipboardSnapshot(): ClipboardSnapshot | null {
  try {
    const formats = clipboard.availableFormats('clipboard');
    const image = clipboard.readImage('clipboard');
    const bookmark = readClipboardBookmark();
    return {
      formats,
      text: clipboard.readText('clipboard'),
      html: clipboard.readHTML('clipboard'),
      rtf: clipboard.readRTF('clipboard'),
      bookmark,
      image: image.isEmpty() ? null : image,
      buffers: formats
        .map((format) => readClipboardBuffer(format))
        .filter((entry): entry is { format: string; buffer: Buffer } => Boolean(entry)),
    };
  } catch (error) {
    log.warn('clipboard snapshot failed before global paste', { error: stringifyError(error) });
    return null;
  }
}

function readClipboardBookmark(): { title: string; url: string } | null {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
  try {
    const bookmark = clipboard.readBookmark();
    return bookmark.title || bookmark.url ? bookmark : null;
  } catch {
    return null;
  }
}

function readClipboardBuffer(format: string): { format: string; buffer: Buffer } | null {
  try {
    const buffer = clipboard.readBuffer(format);
    return buffer.byteLength > 0 ? { format, buffer: Buffer.from(buffer) } : null;
  } catch {
    return null;
  }
}

function restoreClipboardSnapshot(snapshot: ClipboardSnapshot | null, expectedTemporaryText: string): void {
  if (!snapshot) return;
  try {
    if (clipboard.readText('clipboard') !== expectedTemporaryText) {
      log.info('skip clipboard restore because clipboard changed after global paste');
      return;
    }

    clipboard.clear('clipboard');
    if (shouldPreferRawClipboardRestore(snapshot)) {
      if (!restoreRawClipboardFormats(snapshot)) {
        restoreCommonClipboardFormats(snapshot);
      }
      return;
    }
    if (!restoreCommonClipboardFormats(snapshot)) {
      restoreRawClipboardFormats(snapshot);
    }
  } catch (error) {
    log.warn('clipboard restore failed after global paste', { error: stringifyError(error) });
  }
}

function restoreRawClipboardFormats(snapshot: ClipboardSnapshot): boolean {
  let restored = false;
  for (const { format, buffer } of snapshot.buffers) {
    try {
      clipboard.writeBuffer(format, buffer, 'clipboard');
      restored = true;
    } catch {
    }
  }
  return restored;
}

function shouldPreferRawClipboardRestore(snapshot: ClipboardSnapshot): boolean {
  if (snapshot.buffers.length === 0) return false;
  if (!snapshot.text && !snapshot.html && !snapshot.rtf && !snapshot.image && !snapshot.bookmark) return true;
  return snapshot.formats.some((format) => {
    const normalized = format.toLowerCase();
    return normalized.includes('file') || normalized.includes('filename');
  });
}

function restoreCommonClipboardFormats(snapshot: ClipboardSnapshot): boolean {
  const data: Parameters<typeof clipboard.write>[0] = {};
  if (snapshot.text) data.text = snapshot.text;
  if (snapshot.html) data.html = snapshot.html;
  if (snapshot.rtf) data.rtf = snapshot.rtf;
  if (snapshot.image) data.image = snapshot.image;
  if (snapshot.bookmark?.url) {
    data.text = data.text || snapshot.bookmark.url;
    data.bookmark = snapshot.bookmark.title || snapshot.bookmark.url;
  }

  if (Object.keys(data).length > 0) {
    clipboard.write(data, 'clipboard');
    return true;
  }
  if (snapshot.formats.length === 0) {
    clipboard.clear('clipboard');
    return true;
  }
  return false;
}

async function simulatePasteShortcut(): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      throw new Error('macOS global paste must use the native verification helper.');
    case 'win32':
      await execFilePromise('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^v")',
      ]);
      return;
    case 'linux':
      throw new Error('Linux global voice input must use the verified X11 text insertion helper.');
    default:
      throw new Error(`Global paste is not supported on ${process.platform}.`);
  }
}

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function describePasteTarget(target: MacPasteTarget | null | undefined): Record<string, string> | null {
  if (!target) return null;
  const summary: Record<string, string> = {
    processName: target.processName || '<empty>',
    bundleId: target.bundleId || '<empty>',
  };
  if (target.hwnd) summary.hwnd = target.hwnd;
  if (target.xid) summary.xid = target.xid;
  return summary;
}

function isTextFocusedRole(role: string | null | undefined): boolean {
  return role === 'AXTextArea' || role === 'AXTextField';
}

const AX_BLIND_BROWSER_BUNDLE_IDS = new Set([
  'com.google.Chrome',
  'com.google.Chrome.canary',
  'com.google.Chrome.beta',
  'com.google.Chrome.dev',
  'com.apple.Safari',
  'com.apple.SafariTechnologyPreview',
  'com.microsoft.edgemac',
  'com.microsoft.edgemac.Beta',
  'com.microsoft.edgemac.Dev',
  'com.microsoft.edgemac.Canary',
  'company.thebrowser.Browser',
  'company.thebrowser.dia',
  'org.mozilla.firefox',
  'org.mozilla.firefoxdeveloperedition',
  'com.brave.Browser',
  'com.brave.Browser.beta',
  'com.brave.Browser.nightly',
  'com.vivaldi.Vivaldi',
  'com.operasoftware.Opera',
]);

function isAxBlindBrowserBundleId(bundleId: string | null | undefined): boolean {
  return Boolean(bundleId && AX_BLIND_BROWSER_BUNDLE_IDS.has(bundleId));
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function execFilePromise(
  command: string,
  args: string[],
  fallbackMessage?: string,
  options?: { timeoutMs?: number; input?: string },
): Promise<string> {
  if (options?.input !== undefined) {
    return spawnWithInputPromise(command, args, options.input, fallbackMessage, options.timeoutMs);
  }
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr?.toString().trim();
        reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', detail || error.message));
        return;
      }
      resolve(stdout?.toString() ?? '');
    });
  });
}

function spawnWithInputPromise(
  command: string,
  args: string[],
  input: string,
  fallbackMessage?: string,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new PasteCommandError(fallbackMessage ?? 'Command timed out.', `Command timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', error.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', stderr || `Command exited with code ${code}.`));
        return;
      }
      resolve(stdout);
    });
    child.stdin.end(input, 'utf8');
  });
}

class PasteCommandError extends Error {
  constructor(
    message: string,
    readonly detail: string,
    readonly code: VoiceInputGlobalErrorCode = 'failed',
  ) {
    super(message);
    this.name = 'PasteCommandError';
  }
}

function getPasteErrorPresentation(error: unknown): {
  message: string;
  detail: string;
  code: VoiceInputGlobalErrorCode;
} {
  if (error instanceof PasteCommandError) {
    return {
      message: error.message,
      detail: error.detail,
      code: error.code,
    };
  }
  if (error instanceof Error) {
    if (error.message.includes('Paste is disabled in ')) {
      return {
        message: 'Paste is not available in the current app.',
        detail: error.message,
        code: 'unavailable',
      };
    }
    return {
      message: error.message,
      detail: error.message,
      code: 'failed',
    };
  }
  return {
    message: String(error),
    detail: String(error),
    code: 'failed',
  };
}

function isMacAccessibilityPermissionError(value: string | null | undefined): boolean {
  if (!value) return false;
  return value.toLowerCase().includes('accessibility permission is not granted');
}

function isMacAppControlNotAllowedError(value: string | null | undefined): boolean {
  return value?.includes('App control is limited to chosen apps') === true;
}

function getPasteErrorDetail(error: unknown): string {
  if (error instanceof PasteCommandError) return error.detail;
  if (error instanceof Error) return error.message;
  return String(error);
}

function isReservedGlobalShortcut(shortcut: VoiceInputShortcut): boolean {
  if (process.platform === 'darwin') {
    const onlyCommand = shortcut.modifiers.meta &&
      !shortcut.modifiers.ctrl &&
      !shortcut.modifiers.alt &&
      !shortcut.modifiers.shift;
    const commandShift = shortcut.modifiers.meta &&
      shortcut.modifiers.shift &&
      !shortcut.modifiers.ctrl &&
      !shortcut.modifiers.alt;
    if (onlyCommand && MAC_CORE_EDITING_SHORTCUTS.has(shortcut.code)) return true;
    if (commandShift && shortcut.code === 'KeyZ') return true;
    return false;
  }
  if (process.platform === 'win32') {
    return isWindowsReservedGlobalShortcut(shortcut);
  }
  if (process.platform === 'linux') {
    return isLinuxReservedGlobalShortcut(shortcut);
  }
  return false;
}

function isLinuxReservedGlobalShortcut(shortcut: VoiceInputShortcut): boolean {
  const altOnly = shortcut.modifiers.alt &&
    !shortcut.modifiers.ctrl &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  const ctrlAlt = shortcut.modifiers.ctrl &&
    shortcut.modifiers.alt &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  if (altOnly && new Set(['Tab', 'F4', 'Escape']).has(shortcut.code)) return true;
  if (ctrlAlt && shortcut.code === 'Delete') return true;
  return false;
}

function isWindowsReservedGlobalShortcut(shortcut: VoiceInputShortcut): boolean {
  const code = shortcut.code;
  const ctrlOnly = shortcut.modifiers.ctrl &&
    !shortcut.modifiers.alt &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  const altOnly = shortcut.modifiers.alt &&
    !shortcut.modifiers.ctrl &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  const ctrlAlt = shortcut.modifiers.ctrl &&
    shortcut.modifiers.alt &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;

  if (ctrlOnly && code === 'Space') return true;
  if (altOnly && new Set(['Tab', 'F4', 'Escape']).has(code)) return true;
  if (ctrlAlt && code === 'Delete') return true;
  return shortcut.modifiers.meta;
}

function getNativeShortcutLogLabel(shortcut: VoiceInputShortcut): string {
  const modifiers = [
    shortcut.modifiers.fn ? 'Fn' : '',
    shortcut.modifiers.ctrl ? 'Ctrl' : '',
    shortcut.modifiers.alt ? 'Alt' : '',
    shortcut.modifiers.shift ? 'Shift' : '',
    shortcut.modifiers.meta ? 'Meta' : '',
  ].filter(Boolean);
  return [shortcut.trigger === 'modifier' ? 'modifier' : 'keyboard', ...modifiers, shortcut.code].join('+');
}
