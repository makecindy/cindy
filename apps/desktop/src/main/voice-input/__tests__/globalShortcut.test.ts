import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserWindow } from 'electron';

import { getEffectiveAppShortcuts, type AppShortcutCombo } from '../../../shared/appShortcuts';
import type { VoiceInputShortcut } from '../../../shared/voiceInputData.js';
import type { GlobalVoiceInputIpcDeps } from '../global.js';

vi.mock('../../app-icon.js', () => ({ restoreDockIconAfterShow: vi.fn() }));

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const onHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const registeredShortcuts = new Map<string, () => void>();
  const focusedWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const focusedWindow = {
    id: 10,
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
    webContents: {
      id: 42,
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
      sendInputEvent: vi.fn(),
      mainFrame: focusedWindowMainFrame,
      on: vi.fn(),
      once: vi.fn(),
    },
  };
  const recordingEvent = {
    sender: focusedWindow.webContents,
    senderFrame: focusedWindowMainFrame,
  };
  const mainWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const mainWindowIsDestroyed = vi.fn(() => false);
  const mainWindowIsFocused = vi.fn(() => true);
  const mainWindowWebContents = { id: 7, mainFrame: mainWindowMainFrame, once: vi.fn() };
  const mainWindow = {
    id: 1,
    isDestroyed: mainWindowIsDestroyed,
    isFocused: mainWindowIsFocused,
    webContents: mainWindowWebContents,
  };
  const settingsEvent = { sender: mainWindowWebContents, senderFrame: mainWindowMainFrame };
  const secondaryAppWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const secondaryAppWindowWebContents = { id: 21, mainFrame: secondaryAppWindowMainFrame, once: vi.fn() };
  const secondaryAppWindowIsFocused = vi.fn(() => true);
  const secondaryAppWindow = {
    id: 3,
    isDestroyed: vi.fn(() => false),
    isFocused: secondaryAppWindowIsFocused,
    webContents: secondaryAppWindowWebContents,
  };
  const secondaryAppWindowEvent = {
    sender: secondaryAppWindowWebContents,
    senderFrame: secondaryAppWindowMainFrame,
  };
  const isSecondaryAppWindow = vi.fn((win: unknown) => win === focusedWindow);
  const ghostPanelMainFrame = { url: 'http://localhost:5173/index.html' };
  const ghostPanelWindow = {
    id: 5,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    webContents: {
      id: 99,
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
      mainFrame: ghostPanelMainFrame,
      once: vi.fn(),
    },
  };
  const secondaryWindowEvent = {
    sender: ghostPanelWindow.webContents,
    senderFrame: ghostPanelMainFrame,
  };
  const modifierSetShortcut = vi.fn();
  const modifierStop = vi.fn();
  const modifierReleaseShortcut = vi.fn();
  const modifierReleaseActiveTrigger = vi.fn();
  const modifierIsRunning = vi.fn();
  const modifierIsReady = vi.fn();
  const modifierStartKeyCapture = vi.fn();
  const modifierPendingStartResult = vi.fn((): Promise<unknown> | null => null);
  const inputMonitoringSnapshot = vi.fn();
  const requestInputMonitoring = vi.fn();
  const windowsSetShortcut = vi.fn();
  const windowsStop = vi.fn();
  const windowsReleaseActiveTrigger = vi.fn();
  const windowsIsReady = vi.fn();
  const linuxX11SetShortcut = vi.fn();
  const linuxX11Stop = vi.fn();
  const linuxX11ReleaseActiveTrigger = vi.fn();
  const linuxX11IsReady = vi.fn();
  const quitDisposers: Array<{ name: string; fn: () => void }> = [];
  const onQuit = vi.fn((name: string, fn: () => void) => {
    quitDisposers.push({ name, fn });
  });
  const assertTrustedAppRenderer = vi.fn();
  const guardTrustedAppRendererIpcOn = vi.fn(() => true);
  const updateSettings = vi.fn();
  let storedShortcut: VoiceInputShortcut | null = null;
  const setStoredShortcut = (shortcut: VoiceInputShortcut | null): void => { storedShortcut = shortcut; };
  const getSettings = vi.fn((): { shortcut: VoiceInputShortcut | null } => ({ shortcut: storedShortcut }));
  const appListeners = new Map<string, (...args: unknown[]) => void>();
  const getMainWindow = vi.fn(() => mainWindow as unknown as BrowserWindow);
  const ipcDeps: GlobalVoiceInputIpcDeps = {
    getMainWindow,
    isSecondaryAppWindow: isSecondaryAppWindow as unknown as GlobalVoiceInputIpcDeps['isSecondaryAppWindow'],
  };
  const listenerOptions: {
    onKeys?: (keys: string[]) => void;
    onTrigger?: (phase: 'tap' | 'start' | 'end' | 'cancel') => void;
    onRestartLimitReached?: () => void;
  } = {};
  const windowsListenerOptions: {
    onTrigger?: (phase: 'tap' | 'start' | 'end') => void;
    onRestartLimitReached?: () => void;
  } = {};
  const linuxX11ListenerOptions: {
    onTrigger?: (phase: 'tap' | 'start' | 'end') => void;
    onRestartLimitReached?: () => void;
  } = {};
  const registerShortcut = vi.fn((accelerator: string) => {
    void accelerator;
    return true;
  });
  const createdOverlayWindows: unknown[] = [];
  const createOverlayWindowMock = (): unknown => {
    const window = {
      id: 100 + createdOverlayWindows.length,
      destroy: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isVisible: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      on: vi.fn(),
      once: vi.fn(),
      setOpacity: vi.fn(),
      hide: vi.fn(),
      showInactive: vi.fn(),
      getBounds: vi.fn(() => ({ x: 0, y: 0, width: 320, height: 100 })),
      setBounds: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setSkipTaskbar: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setHiddenInMissionControl: vi.fn(),
      setFocusable: vi.fn(),
      loadURL: vi.fn(),
      loadFile: vi.fn(),
      webContents: {
        id: 200,
        isDestroyed: vi.fn(() => false),
        send: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        removeListener: vi.fn(),
        once: vi.fn(),
      },
    };
    createdOverlayWindows.push(window);
    return window;
  };
  const canOverlayStartDictation = vi.fn(async () => true);
  const voiceInputReadyListeners: Array<(ready: boolean) => void> = [];
  const clipboardState = { text: '' };
  const clipboardWriteText = vi.fn((text: string) => {
    clipboardState.text = text;
  });
  const clipboardReadText = vi.fn(() => clipboardState.text);
  const clipboardClear = vi.fn(() => {
    clipboardState.text = '';
  });
  const clipboardAvailableFormats = vi.fn(() => (clipboardState.text ? ['text/plain'] : []));
  const waylandPortalStart = vi.fn(async () => true);
  const waylandPortalStop = vi.fn();
  const waylandPortalClearActive = vi.fn();
  const waylandClipboardWriteAndVerify = vi.fn<
    (text: string, options?: { allowElectronFallback?: boolean }) => Promise<import('../waylandClipboard.js').WaylandClipboardWriteResult>
  >(async () => ({
    ok: true,
    verified: true,
    backend: 'data-control',
  }));
  const waylandClipboardCaptureSnapshot = vi.fn<
    () => Promise<import('../waylandClipboard.js').WaylandSystemClipboardSnapshot>
  >(async () => ({
    kind: 'native',
    content: { text: 'OLD-CLIP' },
  }));
  const waylandClipboardRestoreSnapshot = vi.fn<
    (
      snapshot: import('../waylandClipboard.js').WaylandSystemClipboardSnapshot,
      expectedTemporaryText: string,
    ) => Promise<import('../waylandClipboard.js').WaylandClipboardRestoreOutcome>
  >(async () => 'restored');
  const waylandClipboardStopWriter = vi.fn();
  const waylandCopiedHint = vi.fn(() => true);
  const waylandPortalHandlers: {
    onActivated?: (timestamp: number) => void;
    onDeactivated?: (timestamp: number) => void;
    onInterrupted?: (reason: string) => void;
  } = {};
  const waylandPortalRegister = vi.fn(
    (
      id: string,
      handlers: {
        onActivated?: (timestamp: number) => void;
        onDeactivated?: (timestamp: number) => void;
        onInterrupted?: (reason: string) => void;
      },
    ) => {
      if (id === 'voice-input') {
        waylandPortalHandlers.onActivated = handlers.onActivated;
        waylandPortalHandlers.onDeactivated = handlers.onDeactivated;
        waylandPortalHandlers.onInterrupted = handlers.onInterrupted;
      }
      return () => {
        if (id === 'voice-input') {
          waylandPortalHandlers.onActivated = undefined;
          waylandPortalHandlers.onDeactivated = undefined;
          waylandPortalHandlers.onInterrupted = undefined;
        }
      };
    },
  );
  const hyprlandCaptureTarget = vi.fn();
  const hyprlandPasteVerified = vi.fn();

  return {
    shortcutOverrides: {} as Record<string, AppShortcutCombo | null>,
    handlers,
    onHandlers,
    registeredShortcuts,
    createdOverlayWindows,
    createOverlayWindowMock,
    canOverlayStartDictation,
    voiceInputReadyListeners,
    clipboardState,
    clipboardWriteText,
    clipboardReadText,
    clipboardClear,
    clipboardAvailableFormats,
    waylandPortalStart,
    waylandPortalStop,
    waylandPortalClearActive,
    waylandClipboardWriteAndVerify,
    waylandClipboardCaptureSnapshot,
    waylandClipboardRestoreSnapshot,
    waylandClipboardStopWriter,
    waylandCopiedHint,
    waylandPortalRegister,
    waylandPortalHandlers,
    hyprlandCaptureTarget,
    hyprlandPasteVerified,
    focusedWindow,
    recordingEvent,
    mainWindow,
    mainWindowIsDestroyed,
    mainWindowIsFocused,
    secondaryAppWindowIsFocused,
    settingsEvent,
    secondaryWindowEvent,
    ghostPanelWindow,
    secondaryAppWindow,
    secondaryAppWindowWebContents,
    secondaryAppWindowEvent,
    isSecondaryAppWindow,
    modifierSetShortcut,
    modifierStop,
    modifierReleaseShortcut,
    modifierReleaseActiveTrigger,
    modifierIsRunning,
    modifierIsReady,
    modifierStartKeyCapture,
    modifierPendingStartResult,
    inputMonitoringSnapshot,
    requestInputMonitoring,
    windowsSetShortcut,
    windowsStop,
    windowsReleaseActiveTrigger,
    windowsIsReady,
    linuxX11SetShortcut,
    linuxX11Stop,
    linuxX11ReleaseActiveTrigger,
    linuxX11IsReady,
    quitDisposers,
    onQuit,
    assertTrustedAppRenderer,
    guardTrustedAppRendererIpcOn,
    getMainWindow,
    ipcDeps,
    listenerOptions,
    windowsListenerOptions,
    linuxX11ListenerOptions,
    updateSettings,
    getSettings,
    setStoredShortcut,
    appListeners,
    registerShortcut,
  };
});

vi.mock('../../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js')>();
  return {
    ...actual,
    waylandGlobalShortcutsService: {
      start: mocks.waylandPortalStart,
      stop: mocks.waylandPortalStop,
      clearActiveShortcuts: mocks.waylandPortalClearActive,
      registerShortcutHandler: mocks.waylandPortalRegister,
    },
  };
});

vi.mock('../linuxHyprlandTextInsertion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../linuxHyprlandTextInsertion.js')>();
  return {
    ...actual,
    linuxHyprlandTextInsertionClient: {
      captureTarget: mocks.hyprlandCaptureTarget,
      pasteVerified: mocks.hyprlandPasteVerified,
    },
  };
});

vi.mock('../waylandCopyHint.js', () => ({
  showWaylandCopiedToClipboardHint: mocks.waylandCopiedHint,
}));

vi.mock('../waylandClipboard.js', () => ({
  waylandVoiceClipboard: {
    writeAndVerifyText: mocks.waylandClipboardWriteAndVerify,
    captureSystemSnapshot: mocks.waylandClipboardCaptureSnapshot,
    restoreSystemSnapshot: mocks.waylandClipboardRestoreSnapshot,
    stopWriter: mocks.waylandClipboardStopWriter,
  },
}));
vi.mock('electron', () => ({
  app: {
    focus: vi.fn(),
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    isPackaged: false,
    once: vi.fn(),
    on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      mocks.appListeners.set(event, callback);
    }),
  },
  BrowserWindow: Object.assign(
    vi.fn(function BrowserWindowMock() {
      return mocks.createOverlayWindowMock();
    }),
    {
      getAllWindows: vi.fn(() => [mocks.focusedWindow, mocks.mainWindow, mocks.ghostPanelWindow]),
      getFocusedWindow: vi.fn(() => mocks.focusedWindow),
      fromWebContents: vi.fn((contents: unknown) => {
        if (contents === mocks.mainWindow.webContents) return mocks.mainWindow;
        if (contents === mocks.secondaryAppWindowWebContents) return mocks.secondaryAppWindow;
        if (contents === mocks.focusedWindow.webContents) return mocks.focusedWindow;
        if (contents === mocks.ghostPanelWindow.webContents) return mocks.ghostPanelWindow;
        return null;
      }),
    },
  ),
  clipboard: {
    writeText: mocks.clipboardWriteText,
    readText: mocks.clipboardReadText,
    clear: mocks.clipboardClear,
    availableFormats: mocks.clipboardAvailableFormats,
    readHTML: vi.fn(() => ''),
    readRTF: vi.fn(() => ''),
    readImage: vi.fn(() => ({ isEmpty: () => true })),
    readBuffer: vi.fn(() => Buffer.alloc(0)),
    write: vi.fn((data: { text?: string }) => {
      if (typeof data?.text === 'string') mocks.clipboardState.text = data.text;
    }),
  },
  globalShortcut: {
    register: vi.fn((accelerator: string, callback: () => void) => {
      if (!mocks.registerShortcut(accelerator)) return false;
      mocks.registeredShortcuts.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => {
      mocks.registeredShortcuts.delete(accelerator);
    }),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.onHandlers.set(channel, handler);
    }),
  },
  screen: {
    getAllDisplays: vi.fn(() => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } }]),
    getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
    getDisplayMatching: vi.fn(() => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } })),
    getPrimaryDisplay: vi.fn(() => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } })),
    getDisplayNearestPoint: vi.fn(() => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } })),
  },
  shell: {
    openExternal: vi.fn(),
  },
  systemPreferences: {
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
}));

vi.mock('../index.js', () => ({
  prewarmVoiceInputProvider: vi.fn(() => Promise.resolve()),
  canGlobalVoiceInputOverlayStartDictation: mocks.canOverlayStartDictation,
  onVoiceInputReadinessChanged: vi.fn((listener: (ready: boolean) => void) => {
    mocks.voiceInputReadyListeners.push(listener);
    return () => undefined;
  }),
}));

vi.mock('../MacModifierShortcutListener.js', () => ({
  MacModifierShortcutListener: vi
    .fn()
    .mockImplementation(
      (options: {
        onKeys?: (keys: string[]) => void;
        onTrigger?: (phase: 'tap' | 'start' | 'end' | 'cancel') => void;
      }) => {
        if (options?.onKeys) mocks.listenerOptions.onKeys = options.onKeys;
        mocks.listenerOptions.onTrigger = options?.onTrigger;
        mocks.listenerOptions.onRestartLimitReached = (
          options as { onRestartLimitReached?: () => void }
        )?.onRestartLimitReached;
        return {
          setShortcut: mocks.modifierSetShortcut,
          isRunning: mocks.modifierIsRunning,
          isReady: mocks.modifierIsReady,
          stop: mocks.modifierStop,
          releaseShortcutKeepingCapture: mocks.modifierReleaseShortcut,
          releaseActiveTrigger: mocks.modifierReleaseActiveTrigger,
          stopKeyCapture: vi.fn(),
          startKeyCapture: mocks.modifierStartKeyCapture,
          pendingStartResult: mocks.modifierPendingStartResult,
        };
      },
    ),
  getMacInputMonitoringPermissionSnapshot: mocks.inputMonitoringSnapshot,
  requestMacInputMonitoringPermission: mocks.requestInputMonitoring,
}));

vi.mock('../WindowsFunctionKeyShortcutListener.js', () => ({
  WindowsFunctionKeyShortcutListener: vi
    .fn()
    .mockImplementation((options: { onTrigger?: (phase: 'tap' | 'start' | 'end') => void }) => {
      mocks.windowsListenerOptions.onTrigger = options?.onTrigger;
      mocks.windowsListenerOptions.onRestartLimitReached = (
        options as { onRestartLimitReached?: () => void }
      )?.onRestartLimitReached;
      return {
        setShortcut: mocks.windowsSetShortcut,
        isReady: mocks.windowsIsReady,
        stop: mocks.windowsStop,
        releaseActiveTrigger: mocks.windowsReleaseActiveTrigger,
      };
    }),
}));

vi.mock('../LinuxX11FunctionKeyShortcutListener.js', () => ({
  LinuxX11FunctionKeyShortcutListener: vi
    .fn()
    .mockImplementation((options: { onTrigger?: (phase: 'tap' | 'start' | 'end') => void }) => {
      mocks.linuxX11ListenerOptions.onTrigger = options?.onTrigger;
      mocks.linuxX11ListenerOptions.onRestartLimitReached = (
        options as { onRestartLimitReached?: () => void }
      )?.onRestartLimitReached;
      return {
        setShortcut: mocks.linuxX11SetShortcut,
        isReady: mocks.linuxX11IsReady,
        stop: mocks.linuxX11Stop,
        releaseActiveTrigger: mocks.linuxX11ReleaseActiveTrigger,
      };
    }),
}));

vi.mock('../../app-shortcuts', () => ({
  getAppShortcutStore: () => ({
    getOverrides: () => mocks.shortcutOverrides,
    getEffectiveMap: (yieldTo: readonly AppShortcutCombo[] = []) => getEffectiveAppShortcuts({}, 'darwin', yieldTo),
    subscribe: () => () => {},
  }),
  isAppShortcutRecordingActive: () => false,
  subscribeAppShortcutRecording: () => () => {},
  setGlobalShortcutRegistrationFailures: vi.fn(),
}));
vi.mock('../VoiceInputDataStore.js', () => ({
  voiceInputDataStore: {
    updateSettings: mocks.updateSettings,
    getSettings: mocks.getSettings,
    subscribeShortcut: () => () => {},
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRenderer,
  guardTrustedAppRendererIpcOnEvent: mocks.guardTrustedAppRendererIpcOn,
}));

vi.mock('../../lifecycle.js', () => ({
  onQuit: mocks.onQuit,
}));

let setTimeoutSpy: { mockRestore: () => void } | null = null;
const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

describe('voice input global shortcut registration', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.shortcutOverrides = {};
    setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setTimeout>);
    mocks.handlers.clear();
    mocks.onHandlers.clear();
    mocks.registeredShortcuts.clear();
    mocks.focusedWindow.webContents.send.mockClear();
    mocks.focusedWindow.webContents.sendInputEvent.mockClear();
    mocks.focusedWindow.webContents.on.mockClear();
    mocks.focusedWindow.webContents.once.mockClear();
    mocks.ghostPanelWindow.webContents.send.mockClear();
    mocks.modifierSetShortcut.mockReset();
    mocks.modifierSetShortcut.mockResolvedValue({ ok: true });
    mocks.modifierIsRunning.mockReset();
    mocks.modifierIsRunning.mockReturnValue(true);
    mocks.modifierPendingStartResult.mockReset();
    mocks.modifierPendingStartResult.mockReturnValue(null);
    mocks.modifierIsReady.mockReset();
    mocks.modifierIsReady.mockImplementation(() => mocks.modifierIsRunning() as boolean);
    mocks.modifierStop.mockClear();
    mocks.modifierReleaseShortcut.mockClear();
    mocks.modifierReleaseActiveTrigger.mockClear();
    mocks.modifierStartKeyCapture.mockReset();
    mocks.modifierStartKeyCapture.mockResolvedValue({ ok: true });
    mocks.inputMonitoringSnapshot.mockReset();
    mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
    mocks.requestInputMonitoring.mockReset();
    mocks.requestInputMonitoring.mockResolvedValue({ ok: true, status: 'granted' });
    mocks.windowsSetShortcut.mockReset();
    mocks.windowsSetShortcut.mockResolvedValue({ ok: true });
    mocks.windowsStop.mockClear();
    mocks.windowsReleaseActiveTrigger.mockClear();
    mocks.windowsIsReady.mockReset();
    mocks.windowsIsReady.mockReturnValue(true);
    mocks.linuxX11SetShortcut.mockReset();
    mocks.linuxX11SetShortcut.mockResolvedValue({ ok: true });
    mocks.linuxX11Stop.mockClear();
    mocks.linuxX11ReleaseActiveTrigger.mockClear();
    mocks.linuxX11IsReady.mockReset();
    mocks.linuxX11IsReady.mockReturnValue(true);
    mocks.assertTrustedAppRenderer.mockReset();
    mocks.guardTrustedAppRendererIpcOn.mockReset();
    mocks.guardTrustedAppRendererIpcOn.mockReturnValue(true);
    mocks.mainWindowIsDestroyed.mockReset();
    mocks.mainWindowIsDestroyed.mockReturnValue(false);
    mocks.mainWindowIsFocused.mockReset();
    mocks.mainWindowIsFocused.mockReturnValue(true);
    mocks.secondaryAppWindowIsFocused.mockReset();
    mocks.secondaryAppWindowIsFocused.mockReturnValue(true);
    mocks.getMainWindow.mockReset();
    mocks.getMainWindow.mockReturnValue(mocks.mainWindow as unknown as BrowserWindow);
    mocks.isSecondaryAppWindow.mockReset();
    mocks.isSecondaryAppWindow.mockImplementation((win: unknown) => win === mocks.focusedWindow);
    mocks.secondaryAppWindowWebContents.once.mockReset();
    mocks.mainWindow.webContents.once.mockReset();
    mocks.getSettings.mockClear();
    mocks.setStoredShortcut(null);
    mocks.appListeners.clear();
    mocks.updateSettings.mockReset();
    mocks.updateSettings.mockImplementation((patch: unknown) => ({ shortcut: null, ...(patch as object) }));
    mocks.registerShortcut.mockReset();
    mocks.registerShortcut.mockReturnValue(true);
    mocks.onQuit.mockClear();
    mocks.quitDisposers.length = 0;
    mocks.createdOverlayWindows.length = 0;
    mocks.canOverlayStartDictation.mockReset();
    mocks.canOverlayStartDictation.mockResolvedValue(true);
    mocks.voiceInputReadyListeners.length = 0;
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    setTimeoutSpy?.mockRestore();
    setTimeoutSpy = null;
  });

  it('rejects a retained away key before changing the saved voice key or its registration', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    const { onVoiceShortcutRegistrationChanged } = await import('../shortcutRegistrationEvents');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const previous: VoiceInputShortcut = { code: 'KeyL', key: 'l', modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false } };
    const candidate: VoiceInputShortcut = { ...previous, code: 'KeyK', key: 'k' };
    mocks.setStoredShortcut(previous);
    await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, previous);
    expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(previous);
    mocks.modifierSetShortcut.mockClear();
    mocks.modifierStop.mockClear();
    mocks.shortcutOverrides = { 'away-guard': { code: 'KeyK', meta: false, ctrl: true, alt: false, shift: true } };
    mocks.registerShortcut.mockClear();
    const changed = vi.fn();
    const unsubscribe = onVoiceShortcutRegistrationChanged(changed);
    try {
      expect(await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, candidate)).toMatchObject({ ok: false });
      expect(mocks.getSettings().shortcut).toEqual(previous);
      expect(mocks.updateSettings).not.toHaveBeenCalled();
      expect(mocks.registerShortcut).not.toHaveBeenCalled();
      expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      expect(mocks.modifierStop).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it('hands the away default to a newly selected voice key before persisting it', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    const { installAwayGuardShortcut } = await import('../../remote-desktop/awayGuardShortcut');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    mocks.registerShortcut.mockImplementation((key: string) => !mocks.registeredShortcuts.has(key));
    const activate = vi.fn(async () => {});
    const { stop: dispose } = installAwayGuardShortcut(() => true, activate);
    try {
      const originalCallback = mocks.registeredShortcuts.get('Ctrl+Command+L');
      expect(originalCallback).toBeTypeOf('function');
      const shortcut: VoiceInputShortcut = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, alt: false, shift: false, fn: false } };
      mocks.updateSettings.mockImplementation((patch: { shortcut: VoiceInputShortcut | null }) => {
        mocks.setStoredShortcut(patch.shortcut);
        return patch;
      });
      const update = mocks.handlers.get('voice-input:settings:update-shortcut');
      const result = await update?.({}, shortcut);
      expect(result).toEqual({ ok: true, settings: { shortcut } });
      expect(mocks.getSettings().shortcut).toEqual(shortcut);
      expect(mocks.registeredShortcuts.has('Ctrl+Command+L')).toBe(false);
      expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(shortcut);
      expect(activate).not.toHaveBeenCalled();
    } finally { dispose(); }
  });

  it.each(['registration', 'persistence'] as const)('restores the away binding after a failed voice %s', async (failure) => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    const { installAwayGuardShortcut } = await import('../../remote-desktop/awayGuardShortcut');
    const { getPendingVoiceShortcutCandidate } = await import('../shortcutRegistrationEvents');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    mocks.registerShortcut.mockImplementation((key: string) => !mocks.registeredShortcuts.has(key));
    const activate = vi.fn(async () => {});
    const { stop: dispose } = installAwayGuardShortcut(() => true, activate);
    try {
      const shortcut: VoiceInputShortcut = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, alt: false, shift: false, fn: false } };
      const update = mocks.handlers.get('voice-input:settings:update-shortcut');
      if (failure === 'registration') {
        mocks.modifierSetShortcut.mockResolvedValueOnce({ ok: false, error: 'Hotkey already in use.' });
        expect(await update?.({}, shortcut)).toMatchObject({ ok: false });
        expect(mocks.updateSettings).not.toHaveBeenCalled();
      } else {
        mocks.updateSettings.mockImplementationOnce(() => { throw new Error('disk full'); });
        await expect(update?.({}, shortcut)).rejects.toThrow('disk full');
      }
      await Promise.resolve();
      expect(getPendingVoiceShortcutCandidate()).toBeUndefined();
      expect(mocks.getSettings().shortcut).toBeNull();
      expect(mocks.registeredShortcuts.has('Ctrl+Command+L')).toBe(true);
      mocks.registeredShortcuts.get('Ctrl+Command+L')?.();
      expect(activate).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it('restores the original voice key when clearing it cannot be persisted', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    const { installAwayGuardShortcut } = await import('../../remote-desktop/awayGuardShortcut');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    mocks.registerShortcut.mockImplementation((key: string) => !mocks.registeredShortcuts.has(key));
    const shortcut: VoiceInputShortcut = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, alt: false, shift: false, fn: false } };
    mocks.setStoredShortcut(shortcut);
    await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, shortcut);
    expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(shortcut);
    mocks.modifierSetShortcut.mockClear();
    const activate = vi.fn(async () => {});
    const { stop: dispose } = installAwayGuardShortcut(() => true, activate);
    try {
      mocks.updateSettings.mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, null)).rejects.toThrow('disk full');
      await Promise.resolve();
      expect(mocks.getSettings().shortcut).toEqual(shortcut);
      expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(shortcut);
      expect(mocks.registeredShortcuts.has('Ctrl+Command+L')).toBe(false);
      expect(activate).not.toHaveBeenCalled();
    } finally { dispose(); }
  });

  it('notifies other shortcuts only after a successful voice registration has released its old key', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    const { onVoiceShortcutRegistrationChanged } = await import('../shortcutRegistrationEvents');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    const shortcut: VoiceInputShortcut = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, shift: false, alt: false, fn: false } };
    mocks.setStoredShortcut(shortcut);
    await setShortcut?.({}, shortcut);
    expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(shortcut);
    mocks.modifierStop.mockClear();
    const released = vi.fn(() => mocks.modifierStop.mock.calls.length);
    const unsubscribe = onVoiceShortcutRegistrationChanged(released);
    try {
      mocks.setStoredShortcut(null);
      await setShortcut?.({}, null);
      expect(released).toHaveBeenCalledTimes(1);
      expect(released.mock.results[0].value).toBeGreaterThan(0);
    } finally { unsubscribe(); }
  });

  it('uses the macOS native listener for F16 phases and Electron only to reserve the key', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);

    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    expect(setShortcut).toBeTypeOf('function');

    const f16Shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false,
      },
    };

    mocks.setStoredShortcut(f16Shortcut);
    await setShortcut?.({}, f16Shortcut);

    expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(f16Shortcut);
    expect(mocks.registeredShortcuts.has('F16')).toBe(true);

    mocks.registeredShortcuts.get('F16')?.();
    expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();

    mocks.listenerOptions.onTrigger?.('start');

    expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger',
      expect.objectContaining({ id: expect.any(String), phase: 'start' }),
    );
  });

  it.each([
    ['F16', 'F16', false],
    ['Space', 'Ctrl+Shift+Space', true],
  ] as const)('routes Windows %s through the native listener', async (code, accelerator, modified) => {
    setPlatform('win32');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    const shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code,
      key: code,
      modifiers: { meta: false, ctrl: modified, alt: false, shift: modified, fn: false },
    };

    mocks.setStoredShortcut(shortcut);
    await setShortcut?.({}, shortcut);

    expect(mocks.windowsSetShortcut).toHaveBeenCalledWith(shortcut);
    expect(mocks.registeredShortcuts.has(accelerator)).toBe(true);

    mocks.registeredShortcuts.get(accelerator)?.();
    expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();

    mocks.windowsListenerOptions.onTrigger?.('start');
    expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger',
      expect.objectContaining({ id: expect.any(String), phase: 'start' }),
    );
  });

  it('finishes Windows chord dictation in the overlay after release in another app', async () => {
    setPlatform('win32');
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    const { BrowserWindow } = await import('electron');
    const getFocusedWindow = vi.mocked(BrowserWindow.getFocusedWindow);
    const previousFocus = getFocusedWindow.getMockImplementation();
    try {
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      getFocusedWindow.mockReturnValue(null);
      const shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
      };
      mocks.setStoredShortcut(shortcut);
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, shortcut);
      mocks.windowsListenerOptions.onTrigger?.('start');
      await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));
      const overlay = mocks.createdOverlayWindows[0] as {
        webContents: { send: ReturnType<typeof vi.fn> };
      };
      mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
      mocks.windowsListenerOptions.onTrigger?.('end');
      expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'submit',
      });
    } finally {
      if (previousFocus) getFocusedWindow.mockImplementation(previousFocus);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['Space', true, false],
    ['F4', false, true],
  ] as const)('rejects reserved Windows chords before claiming %s', async (code, ctrl, alt) => {
    setPlatform('win32');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code,
      key: code,
      modifiers: { ctrl, alt, shift: false, meta: false, fn: false },
    };
    mocks.setStoredShortcut(shortcut);
    const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, shortcut);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('conflicts') });
    expect(mocks.registerShortcut).not.toHaveBeenCalled();
    expect(mocks.windowsSetShortcut).not.toHaveBeenCalled();
  });

  it('rejects a Windows F-key that another app already owns', async () => {
    setPlatform('win32');
    mocks.registerShortcut.mockImplementationOnce(() => false);
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    const f16Shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    mocks.setStoredShortcut(f16Shortcut);
    const result = await setShortcut?.({}, f16Shortcut);

    expect(result).toMatchObject({ ok: false });
    expect(mocks.windowsSetShortcut).not.toHaveBeenCalled();
    expect(mocks.registeredShortcuts.has('F16')).toBe(false);
  });

  it('releases both native listener states on system power transitions', async () => {
    setPlatform('darwin');
    const { releaseActiveGlobalVoiceInputShortcut } = await import('../global.js');

    releaseActiveGlobalVoiceInputShortcut();

    expect(mocks.modifierReleaseActiveTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.windowsReleaseActiveTrigger).toHaveBeenCalledTimes(1);
  });

  it('releases a reserved Windows F-key when the helper restart budget is exhausted', async () => {
    setPlatform('win32');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    const f16Shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    mocks.setStoredShortcut(f16Shortcut);
    await setShortcut?.({}, f16Shortcut);
    expect(mocks.registeredShortcuts.has('F16')).toBe(true);

    mocks.windowsListenerOptions.onRestartLimitReached?.();
    expect(mocks.registeredShortcuts.has('F16')).toBe(false);
  });

  it('stops both native listeners through the quit disposer, not will-quit', async () => {
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);

    expect(mocks.onQuit).toHaveBeenCalledWith('voice-input-global-shortcut', expect.any(Function));
    mocks.quitDisposers[0]?.fn();
    expect(mocks.modifierStop).toHaveBeenCalledTimes(1);
    expect(mocks.windowsStop).toHaveBeenCalledTimes(1);
  });

  it('does not re-register an unchanged native macOS shortcut from multiple windows', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);

    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    expect(setShortcut).toBeTypeOf('function');

    const fnShortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'KeyA',
      key: 'a',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: true,
      },
    };

    mocks.setStoredShortcut(fnShortcut);
    await setShortcut?.({}, fnShortcut);
    await setShortcut?.({}, fnShortcut);

    expect(mocks.modifierSetShortcut).toHaveBeenCalledTimes(1);
  });

  it('re-registers an unchanged native macOS shortcut when the listener is not running', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);

    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    expect(setShortcut).toBeTypeOf('function');

    const fnShortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'KeyA',
      key: 'a',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: true,
      },
    };

    mocks.modifierIsRunning.mockReturnValueOnce(false).mockReturnValueOnce(false);

    mocks.setStoredShortcut(fnShortcut);
    await setShortcut?.({}, fnShortcut);
    await setShortcut?.({}, fnShortcut);

    expect(mocks.modifierSetShortcut).toHaveBeenCalledTimes(2);
  });

  it('rejects an unmapped macOS key without replacing the release-aware voice shortcut', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const update = mocks.handlers.get('voice-input:settings:update-shortcut');
    const previous: VoiceInputShortcut = {
      code: 'Space', key: ' ', modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    };
    mocks.setStoredShortcut(previous);
    await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, previous)).resolves.toEqual({ ok: true });
    mocks.modifierStop.mockClear();
    await expect(update?.({}, { ...previous, code: 'Numpad1', key: '1' })).resolves.toMatchObject({ ok: false });
    expect(mocks.getSettings().shortcut).toEqual(previous);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.modifierStop).not.toHaveBeenCalled();
    expect(mocks.registeredShortcuts.size).toBe(0);
  });

  it('retains the previous macOS hotkey when a replacement chord is already registered', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    const first: VoiceInputShortcut = {
      trigger: 'keyboard', code: 'Space', key: ' ',
      modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    };
    mocks.setStoredShortcut(first);
    mocks.modifierIsReady.mockReturnValue(true);
    await expect(setShortcut?.({}, first)).resolves.toEqual({ ok: true });
    const currentTrigger = mocks.listenerOptions.onTrigger;
    mocks.modifierStop.mockClear();
    mocks.modifierSetShortcut.mockResolvedValueOnce({ ok: false, error: 'Hotkey already in use.' });
    const replacement = { ...first, modifiers: { ...first.modifiers, shift: true } };
    mocks.setStoredShortcut(replacement);
    await expect(setShortcut?.({}, replacement)).resolves.toMatchObject({ ok: false });
    expect(mocks.modifierStop).toHaveBeenCalledTimes(1);
    mocks.setStoredShortcut(first);
    mocks.modifierSetShortcut.mockClear();
    await expect(setShortcut?.({}, first)).resolves.toEqual({ ok: true });
    expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
    currentTrigger?.('start');
    expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger', expect.objectContaining({ phase: 'start' }),
    );
  });

  it('keeps the previous Electron shortcut registered when the replacement is rejected', async () => {
    setPlatform('darwin');
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');

    const first: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };
    const replacement: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F17',
      key: 'F17',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    mocks.setStoredShortcut(first);
    await setShortcut?.({}, first);
    mocks.registerShortcut.mockReturnValueOnce(false);
    mocks.setStoredShortcut(replacement);
    const result = await setShortcut?.({}, replacement);

    expect(result).toMatchObject({ ok: false });
    expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    expect(mocks.registeredShortcuts.has('F17')).toBe(false);
  });

  describe('global overlay prewarm gate', () => {
    const shortcut: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    async function registerShortcutAndImport(): Promise<typeof import('../global.js')> {
      setPlatform('darwin');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      const globalModule = await import('../global.js');
      globalModule.registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(shortcut);
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, shortcut);
      expect(mocks.registeredShortcuts.size).toBe(1);
      return globalModule;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each(['disable', 'quit', 'unready'])('releases an idle prewarm on %s', async (action) => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();
      prewarmGlobalVoiceInputOverlay();
      await new Promise((resolve) => setImmediate(resolve));
      const overlay = mocks.createdOverlayWindows[0] as { destroy: () => void };
      if (action === 'disable') {
        await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, null);
      } else if (action === 'quit') {
        mocks.quitDisposers.find(entry => entry.name === 'voice-input-global-shortcut')!.fn();
      } else {
        for (const listener of mocks.voiceInputReadyListeners) listener(false);
      }
      expect(overlay.destroy).toHaveBeenCalledTimes(1);
      for (const listener of mocks.voiceInputReadyListeners) listener(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.createdOverlayWindows).toHaveLength(action === 'unready' ? 2 : 1);
    });

    it('keeps the same window through first use and releases it after closing while unavailable', async () => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();
      const { BrowserWindow } = await import('electron');
      prewarmGlobalVoiceInputOverlay();
      await new Promise((resolve) => setImmediate(resolve));
      const overlay = mocks.createdOverlayWindows[0] as { destroy: () => void; webContents: unknown };
      vi.mocked(BrowserWindow.getFocusedWindow).withImplementation(() => null, () => {
        mocks.listenerOptions.onTrigger?.('start');
      });
      for (const listener of mocks.voiceInputReadyListeners) listener(false);
      expect(overlay.destroy).not.toHaveBeenCalled();
      mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
      for (const listener of mocks.voiceInputReadyListeners) listener(false);
      expect(overlay.destroy).not.toHaveBeenCalled();
      expect(mocks.createdOverlayWindows).toHaveLength(1);
      await mocks.handlers.get('voice-input:global-overlay-close')?.({});
      expect(overlay.destroy).toHaveBeenCalledOnce();
    });

    it('ignores a late positive check after readiness loss', async () => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();
      let finish!: (ready: boolean) => void;
      mocks.canOverlayStartDictation.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
      prewarmGlobalVoiceInputOverlay();
      for (const listener of mocks.voiceInputReadyListeners) listener(false);
      finish(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.createdOverlayWindows).toHaveLength(0);
    });

    it('keeps no hidden overlay without a dictation path and prewarms once one becomes ready', async () => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();
      mocks.canOverlayStartDictation.mockResolvedValue(false);

      prewarmGlobalVoiceInputOverlay();
      await vi.waitFor(() => expect(mocks.canOverlayStartDictation).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.createdOverlayWindows).toHaveLength(0);

      mocks.canOverlayStartDictation.mockResolvedValue(true);
      for (const listener of mocks.voiceInputReadyListeners) listener(true);
      await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));

      for (const listener of mocks.voiceInputReadyListeners) listener(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.createdOverlayWindows).toHaveLength(1);
    });

    it('prewarms immediately when dictation can start, and ready notifications do not add windows', async () => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();

      prewarmGlobalVoiceInputOverlay();
      await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));

      for (const listener of mocks.voiceInputReadyListeners) listener(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.createdOverlayWindows).toHaveLength(1);
    });

    it('tracks the overlay window as an isolated renderer and recreates after render-process-gone', async () => {
      const { prewarmGlobalVoiceInputOverlay } = await registerShortcutAndImport();
      const { getTrackedIsolatedRendererDescription } = await import('../../isolatedRendererRegistry.js');

      prewarmGlobalVoiceInputOverlay();
      await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));

      const overlay = mocks.createdOverlayWindows[0] as {
        destroy: ReturnType<typeof vi.fn>;
        webContents: { once: ReturnType<typeof vi.fn> };
      };
      expect(
        getTrackedIsolatedRendererDescription(overlay.webContents as unknown as Electron.WebContents),
      ).toBe('Global voice input overlay');

      const renderGoneCall = overlay.webContents.once.mock.calls.find(
        ([event]) => event === 'render-process-gone',
      );
      expect(renderGoneCall).toBeDefined();
      const renderGoneHandler = renderGoneCall![1] as (
        event: unknown,
        details: { reason: string; exitCode: number },
      ) => void;
      renderGoneHandler({}, { reason: 'crashed', exitCode: 143 });

      expect(overlay.destroy).toHaveBeenCalledOnce();

      prewarmGlobalVoiceInputOverlay();
      await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(2));
    });

    it('tracks the dictionary toast window as an isolated renderer and destroys it on render-process-gone', async () => {
      const { showVoiceInputDictionaryToast } = await registerShortcutAndImport();
      const { getTrackedIsolatedRendererDescription } = await import('../../isolatedRendererRegistry.js');

      showVoiceInputDictionaryToast([{ entryId: 'entry-1', term: 'Cindy' }]);
      expect(mocks.createdOverlayWindows).toHaveLength(1);

      const toast = mocks.createdOverlayWindows[0] as {
        destroy: ReturnType<typeof vi.fn>;
        webContents: { once: ReturnType<typeof vi.fn> };
      };
      expect(
        getTrackedIsolatedRendererDescription(toast.webContents as unknown as Electron.WebContents),
      ).toBe('Voice input dictionary toast');

      const renderGoneCall = toast.webContents.once.mock.calls.find(
        ([event]) => event === 'render-process-gone',
      );
      expect(renderGoneCall).toBeDefined();
      const renderGoneHandler = renderGoneCall![1] as (
        event: unknown,
        details: { reason: string; exitCode: number },
      ) => void;
      renderGoneHandler({}, { reason: 'crashed', exitCode: 143 });

      expect(toast.destroy).toHaveBeenCalledOnce();
    });
  });

  describe('input monitoring permission handling', () => {
    const bareRightOption: VoiceInputShortcut = {
      trigger: 'modifier',
      code: 'AltRight',
      key: 'AltRight',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    it('reports a permission error code when the native listener cannot start without Input Monitoring', async () => {
      setPlatform('darwin');
      mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'Could not listen for modifier shortcuts.' });
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      mocks.setStoredShortcut(bareRightOption);
      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: false, errorCode: 'permission' });
    });

    it('still persists the shortcut when only Input Monitoring is missing', async () => {
      setPlatform('darwin');
      mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'Could not listen for modifier shortcuts.' });
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: true, pendingInputMonitoring: true });
      expect(mocks.updateSettings).toHaveBeenCalledWith({ shortcut: bareRightOption });
    });

    it('deactivates the previously registered accelerator when persisting a pending shortcut', async () => {
      setPlatform('darwin');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      mocks.setStoredShortcut({
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      });
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, {
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      });
      expect(mocks.registeredShortcuts.has('F16')).toBe(true);

      mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'Could not listen for modifier shortcuts.' });
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: true, pendingInputMonitoring: true });
      expect(mocks.registeredShortcuts.has('F16')).toBe(false);
    });

    it('does not let an overlapping stale shortcut update overwrite a newer successful one', async () => {
      setPlatform('darwin');
      const f16: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };
      let settleFirstStart: (result: unknown) => void = () => {};
      mocks.modifierSetShortcut.mockImplementationOnce(
        () => new Promise((resolve) => { settleFirstStart = resolve; }),
      );
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const update = mocks.handlers.get('voice-input:settings:update-shortcut');
      const stale = update?.({}, bareRightOption);
      const newer = update?.({}, f16);

      await new Promise((resolve) => { setImmediate(resolve); });
      settleFirstStart({ ok: false, error: 'Could not listen for modifier shortcuts.' });
      await stale;
      await newer;

      expect(mocks.registeredShortcuts.has('F16')).toBe(true);
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ shortcut: f16 });
    });

    describe('pending shortcut recovery outside the settings page', () => {
      async function focusWindow(): Promise<void> {
        const onFocus = mocks.appListeners.get('browser-window-focus');
        expect(onFocus).toBeTypeOf('function');
        onFocus?.();
        await new Promise((resolve) => { setImmediate(resolve); });
      }

      it('re-registers a pending native shortcut when a window regains focus after the grant', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
      });

      it('does not start the helper on focus while the permission is still denied', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('re-reads the stored shortcut inside the queue instead of using the pre-await snapshot', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        let settlePreflight: (snapshot: unknown) => void = () => {};
        mocks.inputMonitoringSnapshot.mockImplementationOnce(
          () => new Promise((resolve) => { settlePreflight = resolve; }),
        );
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const onFocus = mocks.appListeners.get('browser-window-focus');
        onFocus?.();
        await new Promise((resolve) => { setImmediate(resolve); });

        mocks.setStoredShortcut({
          trigger: 'keyboard',
          code: 'F16',
          key: 'F16',
          modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
        });
        settlePreflight({ ok: true, status: 'granted' });
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('pushes a recovery failure to the renderer when the helper still cannot start', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith('voice-input:shortcut-recovery-failed');
      });

      it('rechecks the recording state inside the queue, not only before the preflight', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        let settlePreflight: (snapshot: unknown) => void = () => {};
        mocks.inputMonitoringSnapshot.mockImplementationOnce(
          () => new Promise((resolve) => { settlePreflight = resolve; }),
        );
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.appListeners.get('browser-window-focus')?.();
        await new Promise((resolve) => { setImmediate(resolve); });

        const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
        await start?.(mocks.recordingEvent);
        mocks.modifierSetShortcut.mockClear();

        settlePreflight({ ok: true, status: 'granted' });
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('keeps the recovery failure pending until a renderer consumes it', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume).toBeTypeOf('function');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('lets each renderer consume the failure once instead of clearing it globally', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.secondaryAppWindowEvent)).toEqual({ failed: true });
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
      });

      it('waits for an in-flight listener start and retries once it settles', async () => {
        setPlatform('darwin');
        setTimeoutSpy?.mockRestore();
        setTimeoutSpy = null;
        vi.useFakeTimers();
        try {
          mocks.setStoredShortcut(bareRightOption);
          mocks.modifierIsRunning.mockReturnValue(true);
          const { registerGlobalVoiceInputIpc } = await import('../global.js');
          registerGlobalVoiceInputIpc(mocks.ipcDeps);

          mocks.appListeners.get('browser-window-focus')?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();
          expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();

          mocks.modifierIsRunning.mockReturnValue(false);
          await vi.advanceTimersByTimeAsync(5_000);

          expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
        } finally {
          vi.useRealTimers();
        }
      });

      it('does nothing when the stored shortcut is already registered and running', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);
        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(true);
        mocks.modifierSetShortcut.mockClear();
        mocks.inputMonitoringSnapshot.mockClear();

        await focusWindow();

        expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();
        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('reports a recovery failure when the permission status cannot be read at all', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.inputMonitoringSnapshot.mockResolvedValue({
          ok: false,
          status: 'unknown',
          error: 'helper unavailable',
        });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
      });

      it('does not publish a preflight failure after the pending shortcut was replaced', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        let settlePreflight: (snapshot: unknown) => void = () => {};
        mocks.inputMonitoringSnapshot.mockImplementationOnce(
          () => new Promise((resolve) => { settlePreflight = resolve; }),
        );
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.appListeners.get('browser-window-focus')?.();
        await new Promise((resolve) => { setImmediate(resolve); });

        const ctrlF16: VoiceInputShortcut = {
          trigger: 'keyboard',
          code: 'F16',
          key: 'F16',
          modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
        };
        mocks.setStoredShortcut(ctrlF16);
        await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, ctrlF16);

        settlePreflight({ ok: false, status: 'unknown', error: 'helper unavailable' });
        await new Promise((resolve) => { setImmediate(resolve); });

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('waits for a matching restart to report ready instead of assuming all is well', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);
        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);

        setTimeoutSpy?.mockRestore();
        setTimeoutSpy = null;
        vi.useFakeTimers();
        try {
          mocks.modifierIsRunning.mockReturnValue(true);
          mocks.modifierIsReady.mockReturnValue(false);
          mocks.modifierSetShortcut.mockClear();
          mocks.inputMonitoringSnapshot.mockClear();

          mocks.appListeners.get('browser-window-focus')?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();
          expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();

          mocks.modifierIsRunning.mockReturnValue(false);
          mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
          await vi.advanceTimersByTimeAsync(5_000);
          await vi.advanceTimersByTimeAsync(0);

          expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
        } finally {
          vi.useRealTimers();
        }
      });

      it('schedules a retry when the post-preflight recheck finds an in-flight start', async () => {
        setPlatform('darwin');
        setTimeoutSpy?.mockRestore();
        setTimeoutSpy = null;
        vi.useFakeTimers();
        try {
          mocks.setStoredShortcut(bareRightOption);
          mocks.modifierIsRunning.mockReturnValue(false);
          let settlePreflight: (snapshot: unknown) => void = () => {};
          mocks.inputMonitoringSnapshot.mockImplementationOnce(
            () => new Promise((resolve) => { settlePreflight = resolve; }),
          );
          const { registerGlobalVoiceInputIpc } = await import('../global.js');
          registerGlobalVoiceInputIpc(mocks.ipcDeps);

          mocks.appListeners.get('browser-window-focus')?.();
          await vi.advanceTimersByTimeAsync(0);

          mocks.modifierIsRunning.mockReturnValue(true);
          settlePreflight({ ok: false, status: 'unknown', error: 'helper unavailable' });
          await vi.advanceTimersByTimeAsync(0);

          const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
          expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });

          mocks.modifierIsRunning.mockReturnValue(false);
          mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
          await vi.advanceTimersByTimeAsync(5_000);

          expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
        } finally {
          vi.useRealTimers();
        }
      });

      it('clears a stale recovery failure once a matching sync registers successfully', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValueOnce({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith('voice-input:shortcut-recovery-failed');

        mocks.modifierSetShortcut.mockResolvedValue({ ok: true });
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('releases the recording session on stop even when no capture was ever started', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(mocks.recordingEvent, null, { suspend: true });
        await mocks.handlers.get('voice-input:modifier-shortcut-recording:stop')?.(mocks.recordingEvent);
        mocks.modifierSetShortcut.mockClear();

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(mocks.recordingEvent, bareRightOption);

        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
      });

      it('reports success when the rollback retried the same shortcut and it started', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.modifierIsRunning.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        await focusWindow();
        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');

        mocks.modifierIsRunning.mockReturnValue(true);
        mocks.modifierIsReady.mockReturnValue(false);
        mocks.modifierSetShortcut.mockReset();
        mocks.modifierSetShortcut
          .mockResolvedValueOnce({ ok: false, error: 'Modifier shortcut listener did not start.' })
          .mockResolvedValue({ ok: true });

        const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(result).toMatchObject({ ok: true });
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('still reports a failure when the rollback restored a different shortcut', async () => {
        setPlatform('darwin');
        const otherBareModifier: VoiceInputShortcut = {
          trigger: 'modifier',
          code: 'ControlRight',
          key: 'ControlRight',
          modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
        };
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.setStoredShortcut(bareRightOption);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        mocks.modifierSetShortcut.mockReset();
        mocks.modifierSetShortcut
          .mockResolvedValueOnce({ ok: false, error: 'spawn ENOENT' })
          .mockResolvedValue({ ok: true });

        const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, otherBareModifier);

        expect(result).toMatchObject({ ok: false, errorCode: 'failed' });
      });

      it('keeps the recovery failure when a matching sync arrives before the restarted listener is ready', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.modifierIsRunning.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        await focusWindow();
        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');

        mocks.modifierIsRunning.mockReturnValue(true);
        mocks.modifierIsReady.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
      });

      it('still clears the recovery failure once the listener is ready', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.modifierIsRunning.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        await focusWindow();
        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');

        mocks.modifierIsRunning.mockReturnValue(true);
        mocks.modifierIsReady.mockReturnValue(true);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('keeps the recovery failure across a recording suspend', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValueOnce({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.recordingEvent,
          null,
          { suspend: true },
        );

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
      });

      it('does not report a helper failure when the permission is revoked mid-registration', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.inputMonitoringSnapshot
          .mockResolvedValueOnce({ ok: true, status: 'granted' })
          .mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
        mocks.modifierSetShortcut.mockResolvedValue({
          ok: false,
          error: 'Could not listen for modifier shortcuts.',
        });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('still reports a helper failure when the permission is fine', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: true });
      });

      it('does not report a recovery failure while the permission is merely denied', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('schedules a trailing retry when a focus lands inside the throttle window', async () => {
        setPlatform('darwin');
        setTimeoutSpy?.mockRestore();
        setTimeoutSpy = null;
        vi.useFakeTimers();
        try {
          mocks.setStoredShortcut(bareRightOption);
          mocks.modifierIsRunning.mockReturnValue(false);
          mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
          const { registerGlobalVoiceInputIpc } = await import('../global.js');
          registerGlobalVoiceInputIpc(mocks.ipcDeps);

          const onFocus = mocks.appListeners.get('browser-window-focus');
          onFocus?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(1);

          onFocus?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(1);

          await vi.advanceTimersByTimeAsync(5_000);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('still treats recording as active after a permission-blocked capture start', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierStartKeyCapture.mockResolvedValue({
          ok: false,
          error: 'Could not listen for modifier shortcuts.',
        });
        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
        const startResult = await start?.(mocks.recordingEvent);
        expect(startResult).toMatchObject({ ok: false, errorCode: 'permission' });

        mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
        mocks.modifierSetShortcut.mockClear();
        await focusWindow();

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('clears a stale recovery failure once the user changes the shortcut', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await focusWindow();

        mocks.modifierSetShortcut.mockResolvedValue({ ok: true });
        const update = await mocks.handlers.get('voice-input:settings:update-shortcut')?.(
          {},
          {
            trigger: 'keyboard',
            code: 'F16',
            key: 'F16',
            modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
          },
        );
        expect(update).toMatchObject({ ok: true });

        const consume = mocks.handlers.get('voice-input:consume-shortcut-recovery-failure');
        expect(consume?.(mocks.settingsEvent)).toEqual({ failed: false });
      });

      it('schedules a trailing retry when a focus arrives during an in-flight recovery', async () => {
        setPlatform('darwin');
        setTimeoutSpy?.mockRestore();
        setTimeoutSpy = null;
        vi.useFakeTimers();
        try {
          mocks.setStoredShortcut(bareRightOption);
          mocks.modifierIsRunning.mockReturnValue(false);
          let settleFirstPreflight: (snapshot: unknown) => void = () => {};
          mocks.inputMonitoringSnapshot.mockImplementationOnce(
            () => new Promise((resolve) => { settleFirstPreflight = resolve; }),
          );
          mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
          const { registerGlobalVoiceInputIpc } = await import('../global.js');
          registerGlobalVoiceInputIpc(mocks.ipcDeps);

          const onFocus = mocks.appListeners.get('browser-window-focus');
          onFocus?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(1);

          onFocus?.();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(1);

          settleFirstPreflight({ ok: false, status: 'denied', error: 'denied' });
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(5_000);
          expect(mocks.inputMonitoringSnapshot).toHaveBeenCalledTimes(2);
          expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not re-register while a shortcut recording is in progress', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
        await start?.(mocks.recordingEvent);

        await focusWindow();

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });
    });

    it('treats a listener failure with granted permission as a real failure and does not persist', async () => {
      setPlatform('darwin');
      mocks.modifierSetShortcut.mockResolvedValue({ ok: false, error: 'spawn ENOENT' });
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: false, errorCode: 'failed' });
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    });

    const INTERNAL_PATH = '/Users/someone/Library/Application Support/Cindy/voice-input/helper';

    it('does not leak internal paths when the listener throws while setting a shortcut', async () => {
      setPlatform('darwin');
      mocks.modifierSetShortcut.mockRejectedValue(
        new Error(`Modifier shortcut listener source missing at ${INTERNAL_PATH}`),
      );
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      mocks.setStoredShortcut(bareRightOption);
      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: false, errorCode: 'failed' });
      expect((result as { error: string }).error).toBe('Could not start the voice input shortcut listener.');
    });

    it('does not leak internal paths when the listener throws while starting key capture', async () => {
      setPlatform('darwin');
      mocks.modifierStartKeyCapture.mockRejectedValue(new Error(`spawn ${INTERNAL_PATH} ENOENT`));
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: true, status: 'granted' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:modifier-shortcut-recording:start')?.(mocks.recordingEvent);

      expect(result).toMatchObject({ ok: false, errorCode: 'failed' });
      expect((result as { error: string }).error).toBe('Could not start the voice input shortcut listener.');
    });

    it('reports the shared failure to a recorder whose start was superseded', async () => {
      setPlatform('darwin');
      mocks.isSecondaryAppWindow.mockImplementation(
        (win: unknown) => win === mocks.focusedWindow || win === mocks.secondaryAppWindow,
      );
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
      let settleA: (result: unknown) => void = () => {};
      mocks.modifierStartKeyCapture.mockImplementationOnce(
        () => new Promise((resolve) => { settleA = resolve; }),
      );
      mocks.modifierStartKeyCapture.mockResolvedValueOnce({ ok: false, error: 'spawn ENOENT' });

      const a = start?.(mocks.recordingEvent);
      const b = await start?.(mocks.secondaryAppWindowEvent);
      expect(b).toMatchObject({ ok: false, errorCode: 'permission' });

      mocks.modifierIsRunning.mockReturnValue(false);
      settleA({
        ok: false,
        error: 'Modifier shortcut listener start was superseded.',
        superseded: true,
      });

      expect(await a).toMatchObject({ ok: false, errorCode: 'permission' });

      mocks.focusedWindow.webContents.send.mockClear();
      mocks.listenerOptions.onKeys?.(['Fn']);
      expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();
    });

    it('reports success to a superseded recorder when the in-flight shared start succeeds', async () => {
      setPlatform('darwin');
      mocks.isSecondaryAppWindow.mockImplementation(
        (win: unknown) => win === mocks.focusedWindow || win === mocks.secondaryAppWindow,
      );
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
      let settleA: (result: unknown) => void = () => {};
      mocks.modifierStartKeyCapture.mockImplementationOnce(
        () => new Promise((resolve) => { settleA = resolve; }),
      );

      const a = start?.(mocks.recordingEvent);
      mocks.modifierPendingStartResult.mockReturnValue(Promise.resolve({ ok: true }));
      mocks.modifierIsRunning.mockReturnValue(true);

      settleA({
        ok: false,
        error: 'Modifier shortcut listener start was superseded.',
        superseded: true,
      });

      expect(await a).toMatchObject({ ok: true });
      expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();
      mocks.focusedWindow.webContents.send.mockClear();
      mocks.listenerOptions.onKeys?.(['Fn']);
      expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
        'voice-input:modifier-shortcut-keys',
        { keys: ['Fn'] },
      );
    });

    it('keeps the recording registration when a start is superseded by a later one', async () => {
      setPlatform('darwin');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');

      let settleFirst: (result: unknown) => void = () => {};
      mocks.modifierStartKeyCapture.mockImplementationOnce(
        () => new Promise((resolve) => { settleFirst = resolve; }),
      );
      mocks.modifierStartKeyCapture.mockResolvedValueOnce({ ok: true });

      const first = start?.(mocks.recordingEvent);
      const second = await start?.(mocks.recordingEvent);
      expect(second).toMatchObject({ ok: true });

      mocks.modifierIsRunning.mockReturnValue(true);

      settleFirst({
        ok: false,
        error: 'Modifier shortcut listener start was superseded.',
        superseded: true,
      });
      expect(await first).toMatchObject({ ok: true });
      expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();

      mocks.focusedWindow.webContents.send.mockClear();
      mocks.listenerOptions.onKeys?.(['Fn']);
      expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
        'voice-input:modifier-shortcut-keys',
        { keys: ['Fn'] },
      );
    });

    it('reports a superseded shortcut registration without rolling back or classifying', async () => {
      setPlatform('darwin');
      mocks.modifierSetShortcut.mockResolvedValue({
        ok: false,
        error: 'Modifier shortcut listener start was superseded.',
        superseded: true,
      });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: false, errorCode: 'superseded' });
      expect(mocks.modifierSetShortcut).toHaveBeenCalledTimes(1);
      expect(mocks.inputMonitoringSnapshot).not.toHaveBeenCalled();
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    });

    it('tags a permission-blocked recording start so the renderer can explain Fn instead of erroring', async () => {
      setPlatform('darwin');
      mocks.modifierStartKeyCapture.mockResolvedValue({ ok: false, error: 'Could not listen for modifier shortcuts.' });
      mocks.inputMonitoringSnapshot.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:modifier-shortcut-recording:start')?.(mocks.recordingEvent);

      expect(result).toMatchObject({ ok: false, errorCode: 'permission' });
    });

    describe('trigger suppression while a recorder is open', () => {
      const f16: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };
      const ctrlF16: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
      };

      async function recordElsewhereThenCommitF16(): Promise<void> {
        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.settingsEvent,
          null,
          { suspend: true },
        );
        await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, f16);
        expect(mocks.registeredShortcuts.has('F16')).toBe(true);
      }

      it('drops native F-key activations while another window is recording', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await recordElsewhereThenCommitF16();
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('start');

        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.anything(),
        );
      });

      it('resumes native F-key activations once the recorder closes', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await recordElsewhereThenCommitF16();
        await mocks.handlers.get('voice-input:modifier-shortcut-recording:stop')?.(mocks.settingsEvent);
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('start');

        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ id: expect.any(String), phase: 'start' }),
        );
      });

      it('keeps the shared capture alive for other recorders when committing an accelerator', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:modifier-shortcut-recording:start')?.(mocks.recordingEvent);
        mocks.modifierStop.mockClear();

        await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, ctrlF16);

        expect(mocks.modifierStop).not.toHaveBeenCalled();
        expect(mocks.modifierReleaseShortcut).toHaveBeenCalled();

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.listenerOptions.onKeys?.(['Fn']);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:modifier-shortcut-keys',
          { keys: ['Fn'] },
        );
      });

      it('stops the listener when no recorder needs the shared capture', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        mocks.modifierStop.mockClear();

        await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, ctrlF16);

        expect(mocks.modifierStop).toHaveBeenCalled();
        expect(mocks.modifierReleaseShortcut).not.toHaveBeenCalled();
      });

      it('still delivers end while recording but drops new activations', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const { registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        mocks.listenerOptions.onTrigger?.('start');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.settingsEvent,
          null,
          { suspend: true },
        );
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('tap');
        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.anything(),
        );

        mocks.listenerOptions.onTrigger?.('end');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          { phase: 'end' },
        );
      });

      it('drops the end of an activation whose start was suppressed', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc, registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.settingsEvent,
          null,
          { suspend: true },
        );
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('start');
        mocks.listenerOptions.onTrigger?.('end');

        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.anything(),
        );
      });

      it('drops a late end from a suppressed start even after the recording stopped', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc, registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.settingsEvent,
          null,
          { suspend: true },
        );
        mocks.listenerOptions.onTrigger?.('start');
        await mocks.handlers.get('voice-input:modifier-shortcut-recording:stop')?.(mocks.settingsEvent);
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('end');

        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.anything(),
        );
      });

      it('still reports a registration failure while another window is recording', async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.settingsEvent,
          null,
          { suspend: true },
        );
        mocks.registerShortcut.mockReturnValue(false);

        const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, f16);

        expect(result).toMatchObject({ ok: false });
        expect(mocks.updateSettings).not.toHaveBeenCalled();
      });
    });

    describe('recording IPC sender authorization', () => {
      it('rejects a suspend from a renderer that is not an app shell window', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get('voice-input:global-shortcut:set')?.(
            mocks.secondaryWindowEvent,
            null,
            { suspend: true },
          ),
        ).rejects.toThrow(/app shell windows/);

        mocks.modifierSetShortcut.mockClear();
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);
        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
      });

      it('rejects a recording start from a renderer that is not an app shell window', async () => {
        setPlatform('darwin');
        mocks.modifierStartKeyCapture.mockResolvedValue({ ok: true });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get('voice-input:modifier-shortcut-recording:start')?.(mocks.secondaryWindowEvent),
        ).rejects.toThrow(/app shell windows/);

        mocks.listenerOptions.onKeys?.(['Fn']);
        expect(mocks.ghostPanelWindow.webContents.send).not.toHaveBeenCalled();
      });

      it('still lets an app shell window record and receive keys', async () => {
        setPlatform('darwin');
        mocks.modifierStartKeyCapture.mockResolvedValue({ ok: true });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const result = await mocks.handlers
          .get('voice-input:modifier-shortcut-recording:start')?.(mocks.recordingEvent);

        expect(result).toMatchObject({ ok: true });
        mocks.listenerOptions.onKeys?.(['Fn']);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:modifier-shortcut-keys',
          { keys: ['Fn'] },
        );
      });

      it('does not gate the plain sync echo', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const result = await mocks.handlers
          .get('voice-input:global-shortcut:set')?.(mocks.secondaryWindowEvent, bareRightOption);

        expect(result).toMatchObject({ ok: true });
      });
    });

    describe('stale global shortcut sync echoes', () => {
      const f16: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      it('ignores a non-null sync that does not match the persisted shortcut', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(f16);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(result).toMatchObject({ ok: true });
        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('still applies a sync that matches the persisted shortcut', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
      });

      it('always applies an explicit suspend request', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.recordingEvent,
          null,
          { suspend: true },
        );

        expect(result).toMatchObject({ ok: true });
        expect(mocks.modifierStop).toHaveBeenCalled();
      });

      it('blocks recovery from the moment an explicit suspend arrives, before recording:start', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(mocks.recordingEvent, null, { suspend: true });
        mocks.modifierSetShortcut.mockClear();

        mocks.appListeners.get('browser-window-focus')?.();
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });

      it('lets recovery resume after the recording stops', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        mocks.modifierIsRunning.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await mocks.handlers.get('voice-input:global-shortcut:set')?.(mocks.recordingEvent, null, { suspend: true });
        await mocks.handlers.get('voice-input:modifier-shortcut-recording:stop')?.(mocks.recordingEvent);
        mocks.modifierSetShortcut.mockClear();

        mocks.appListeners.get('browser-window-focus')?.();
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(bareRightOption);
      });

      it('ignores a stale null sync that is not an explicit suspend', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        mocks.modifierStop.mockClear();

        const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, null);

        expect(result).toMatchObject({ ok: true });
        expect(mocks.modifierStop).not.toHaveBeenCalled();
      });

      it('still applies a null sync when the persisted shortcut is also null', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(null);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        mocks.modifierStop.mockClear();

        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, null);

        expect(mocks.modifierStop).toHaveBeenCalled();
      });

      it('ignores a matching sync while a shortcut recording is in progress', async () => {
        setPlatform('darwin');
        mocks.setStoredShortcut(bareRightOption);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        const start = mocks.handlers.get('voice-input:modifier-shortcut-recording:start');
        await start?.(mocks.recordingEvent);
        mocks.modifierSetShortcut.mockClear();

        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

        expect(mocks.modifierSetShortcut).not.toHaveBeenCalled();
      });
    });

    for (const channel of [
      'voice-input:request-input-monitoring-permission',
      'voice-input:open-input-monitoring-settings',
    ]) {
      it(`rejects ${channel} from another registered app window`, async () => {
        setPlatform('darwin');
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.secondaryWindowEvent),
        ).rejects.toThrow('[PERMISSION_DENIED]');
        expect(mocks.requestInputMonitoring).not.toHaveBeenCalled();
      });

      it(`accepts ${channel} from a session window opened in a new window`, async () => {
        setPlatform('darwin');
        mocks.isSecondaryAppWindow.mockReturnValue(true);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent),
        ).resolves.toMatchObject({ ok: true });
      });

      it(`rejects ${channel} from a top-level window that is not an app shell window`, async () => {
        setPlatform('darwin');
        mocks.isSecondaryAppWindow.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent),
        ).rejects.toThrow('[PERMISSION_DENIED]');
        expect(mocks.requestInputMonitoring).not.toHaveBeenCalled();
      });

      it(`rejects ${channel} from an unfocused app shell window`, async () => {
        setPlatform('darwin');
        mocks.mainWindowIsFocused.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.settingsEvent),
        ).rejects.toThrow('[PERMISSION_DENIED]');
        expect(mocks.requestInputMonitoring).not.toHaveBeenCalled();
      });

      it(`rejects ${channel} from an unfocused session window`, async () => {
        setPlatform('darwin');
        mocks.isSecondaryAppWindow.mockReturnValue(true);
        mocks.secondaryAppWindowIsFocused.mockReturnValue(false);
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent),
        ).rejects.toThrow('[PERMISSION_DENIED]');
      });

      it(`rejects ${channel} when the generic trusted-renderer gate fails`, async () => {
        setPlatform('darwin');
        mocks.assertTrustedAppRenderer.mockImplementation(() => {
          throw new Error('[PERMISSION_DENIED] 此操作只能从 Cindy 主页面发起');
        });
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        await expect(
          mocks.handlers.get(channel)?.(mocks.settingsEvent),
        ).rejects.toThrow('[PERMISSION_DENIED]');
        expect(mocks.requestInputMonitoring).not.toHaveBeenCalled();
      });
    }

    it('returns the denied status instead of throwing when the user has not granted yet', async () => {
      setPlatform('darwin');
      mocks.requestInputMonitoring.mockResolvedValue({ ok: false, status: 'denied', error: 'denied' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:request-input-monitoring-permission')?.(
        mocks.settingsEvent,
      );

      expect(result).toEqual({ ok: true, status: 'denied' });
      expect(mocks.assertTrustedAppRenderer).toHaveBeenCalled();
    });

    it('throws a sanitized IPC error when the permission status cannot be read at all', async () => {
      setPlatform('darwin');
      mocks.requestInputMonitoring.mockResolvedValue({
        ok: false,
        status: 'unknown',
        error: 'spawn /Users/someone/Library/Application Support/Cindy/voice-input/helper ENOENT',
      });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const call = mocks.handlers.get('voice-input:request-input-monitoring-permission')?.(
        mocks.settingsEvent,
      );

      await expect(call).rejects.toThrow(
        /^\[INTERNAL\] Could not request the Input Monitoring permission\.$/,
      );
    });

    it('persists normally when the native listener starts', async () => {
      setPlatform('darwin');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: true });
      expect(result).not.toHaveProperty('pendingInputMonitoring');
      expect(mocks.updateSettings).toHaveBeenCalledWith({ shortcut: bareRightOption });
    });
  });

  it('rejects settings navigation from a non-overlay sender with a typed IPC error', async () => {
    const { registerGlobalVoiceInputIpc } = await import('../global.js');
    registerGlobalVoiceInputIpc(mocks.ipcDeps);
    const openSettings = mocks.handlers.get('voice-input:open-settings');

    await expect(openSettings?.({ sender: mocks.focusedWindow.webContents }, 'providers'))
      .rejects.toThrow('[PERMISSION_DENIED]');
  });

  it('suppresses paste-target focus restore for settings navigation', async () => {
    const { shouldRestoreOverlayPasteTarget } = await import('../global.js');

    expect(shouldRestoreOverlayPasteTarget({ restorePasteTarget: false }, 'darwin')).toBe(false);
    expect(shouldRestoreOverlayPasteTarget(undefined, 'darwin')).toBe(true);
    expect(shouldRestoreOverlayPasteTarget(undefined, 'win32')).toBe(false);
  });

  describe('parseMacTextInsertionHelperResult', () => {
    it('多行输出时取最后一行作为结果', async () => {
      const { parseMacTextInsertionHelperResult } = await import('../global.js');
      const stdout = [
        '{"event":"focused-window-frame","frame":{"x":0,"y":0,"width":800,"height":600},"frameSource":"ax"}',
        '{"ok":true,"target":{"processName":"Chrome","bundleId":"com.google.Chrome","pid":42}}',
        '',
      ].join('\n');

      const result = parseMacTextInsertionHelperResult(stdout);
      expect(result.ok).toBe(true);
      expect(result.event).toBeUndefined();
      expect(result.target?.processName).toBe('Chrome');
    });

    it('单行输出保持原行为', async () => {
      const { parseMacTextInsertionHelperResult } = await import('../global.js');
      expect(parseMacTextInsertionHelperResult('{"ok":true,"outcome":"verified_success"}\n').ok)
        .toBe(true);
    });

    it('空输出与非法 JSON 抛错(由调用方转成 PasteCommandError)', async () => {
      const { parseMacTextInsertionHelperResult } = await import('../global.js');
      expect(() => parseMacTextInsertionHelperResult('   \n\n')).toThrow();
      expect(() => parseMacTextInsertionHelperResult('not json')).toThrow();
    });
  });

  describe('takeOverlayDictionaryToastAnchor', () => {
    it('没有待取锚点时返回 null', async () => {
      const { takeOverlayDictionaryToastAnchor } = await import('../global.js');
      expect(takeOverlayDictionaryToastAnchor()).toBeNull();
    });
  });

  describe('global overlay Escape handoff to Cindy foreground lightboxes', () => {
    beforeEach(() => {
      setPlatform('darwin');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('forwards Escape to a newer nested lightbox, then cancels voice before closing the older lightbox', async () => {
      const { BrowserWindow } = await import('electron');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const getFocusedWindowMock = vi.mocked(BrowserWindow.getFocusedWindow);
      const reportLightbox = mocks.onHandlers.get('voice-input:foreground-lightbox-state');
      reportLightbox?.(mocks.recordingEvent, { layerId: 1, open: true });
      getFocusedWindowMock.mockReturnValue(null);
      const combo: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
      };
      mocks.setStoredShortcut(combo);
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, combo);
      expect(mocks.registeredShortcuts.has('Alt+Space')).toBe(false);
      expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(combo);
      mocks.listenerOptions.onTrigger?.('start');
      mocks.listenerOptions.onTrigger?.('tap');

      const overlay = mocks.createdOverlayWindows[0] as {
        webContents: { id: number; send: ReturnType<typeof vi.fn>; once: ReturnType<typeof vi.fn> };
      };
      expect(overlay).toBeDefined();
      mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });

      const onEscape = mocks.registeredShortcuts.get('Escape');
      expect(onEscape).toBeTypeOf('function');
      overlay.webContents.send.mockClear();

      getFocusedWindowMock.mockReturnValue(mocks.focusedWindow as unknown as BrowserWindow);
      reportLightbox?.(mocks.recordingEvent, { layerId: 2, open: true });

      onEscape?.();
      expect(mocks.focusedWindow.webContents.sendInputEvent).toHaveBeenNthCalledWith(1, {
        type: 'keyDown',
        keyCode: 'Escape',
      });
      expect(mocks.focusedWindow.webContents.sendInputEvent).toHaveBeenNthCalledWith(2, {
        type: 'keyUp',
        keyCode: 'Escape',
      });
      expect(overlay.webContents.send).not.toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'cancel',
      });

      mocks.focusedWindow.webContents.sendInputEvent.mockClear();
      reportLightbox?.(mocks.recordingEvent, { layerId: 2, open: false });

      onEscape?.();
      expect(mocks.focusedWindow.webContents.sendInputEvent).not.toHaveBeenCalled();
      expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'cancel',
      });
    });

    it('cancels the voice overlay when the lightbox opened before voice, when another app is focused, or when sender is untrusted', async () => {
      const { BrowserWindow } = await import('electron');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const getFocusedWindowMock = vi.mocked(BrowserWindow.getFocusedWindow);
      getFocusedWindowMock.mockReturnValue(mocks.focusedWindow as unknown as BrowserWindow);

      mocks.onHandlers.get('voice-input:foreground-lightbox-state')?.(mocks.recordingEvent, { layerId: 1, open: true });

      getFocusedWindowMock.mockReturnValue(null);
      const combo: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
      };
      mocks.setStoredShortcut(combo);
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, combo);
      expect(mocks.registeredShortcuts.has('Alt+Space')).toBe(false);
      expect(mocks.modifierSetShortcut).toHaveBeenCalledWith(combo);
      mocks.listenerOptions.onTrigger?.('start');
      mocks.listenerOptions.onTrigger?.('tap');

      const overlay = mocks.createdOverlayWindows[0] as {
        webContents: { id: number; send: ReturnType<typeof vi.fn> };
      };
      mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
      const onEscape = mocks.registeredShortcuts.get('Escape');
      overlay.webContents.send.mockClear();

      getFocusedWindowMock.mockReturnValue(mocks.focusedWindow as unknown as BrowserWindow);
      onEscape?.();
      expect(mocks.focusedWindow.webContents.sendInputEvent).not.toHaveBeenCalled();
      expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'cancel',
      });

      overlay.webContents.send.mockClear();
      mocks.guardTrustedAppRendererIpcOn.mockReturnValueOnce(false);
      expect(() =>
        mocks.onHandlers.get('voice-input:foreground-lightbox-state')?.(mocks.recordingEvent, {
          layerId: 2,
          open: true,
        }),
      ).not.toThrow();
      mocks.onHandlers.get('voice-input:foreground-lightbox-state')?.(mocks.recordingEvent, { layerId: -1, open: true });
      onEscape?.();
      expect(mocks.focusedWindow.webContents.sendInputEvent).not.toHaveBeenCalled();
      expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'cancel',
      });

      overlay.webContents.send.mockClear();
      mocks.onHandlers.get('voice-input:foreground-lightbox-state')?.(mocks.recordingEvent, { layerId: 2, open: true });
      getFocusedWindowMock.mockReturnValue(null);
      onEscape?.();
      expect(mocks.focusedWindow.webContents.sendInputEvent).not.toHaveBeenCalled();
      expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
        type: 'cancel',
      });
    });
  });

  describe('Linux global voice shortcut session gating', () => {
    const originalDisplay = process.env.DISPLAY;
    const originalWayland = process.env.WAYLAND_DISPLAY;
    const originalSessionType = process.env.XDG_SESSION_TYPE;

    beforeEach(async () => {
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(
        mocks.focusedWindow as unknown as BrowserWindow,
      );
    });

    afterEach(() => {
      if (originalDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = originalDisplay;
      if (originalWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = originalWayland;
      if (originalSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = originalSessionType;
    });

    const ctrlShiftSpace: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
    };

    it('saves the foreground shortcut on Wayland without claiming a global binding', async () => {
      setPlatform('linux');
      process.env.XDG_SESSION_TYPE = 'wayland';
      process.env.WAYLAND_DISPLAY = 'wayland-0';

      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, ctrlShiftSpace);

      expect(result).toMatchObject({ ok: true });
      expect(mocks.updateSettings).toHaveBeenCalledWith({ shortcut: ctrlShiftSpace });
      expect(mocks.registeredShortcuts.size).toBe(0);
    });

    it.each([
      { ...ctrlShiftSpace, trigger: 'modifier' as const, code: 'AltRight', key: 'Alt' },
      { ...ctrlShiftSpace, modifiers: { ...ctrlShiftSpace.modifiers, fn: true } },
      ...['Tab', 'F4', 'Escape', 'Delete'].map(code => ({
        ...ctrlShiftSpace, code, key: code,
        modifiers: { ...ctrlShiftSpace.modifiers, ctrl: code === 'Delete', shift: false, alt: true },
      })),
    ])('preserves the Wayland shortcut when the input field cannot match $code', async (shortcut) => {
      setPlatform('linux');
      process.env.XDG_SESSION_TYPE = 'wayland';
      mocks.setStoredShortcut(ctrlShiftSpace);
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      const result = await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, shortcut);

      expect(result).toMatchObject({ ok: false });
      expect(mocks.updateSettings).not.toHaveBeenCalled();
      expect(mocks.registeredShortcuts.size).toBe(0);
    });

    it('registers Electron globalShortcut on Linux X11 sessions', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(ctrlShiftSpace);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, ctrlShiftSpace);

      expect(result).toEqual({ ok: true });
      expect(mocks.registeredShortcuts.has('Ctrl+Shift+Space')).toBe(true);
    });

    it.each([
      { label: 'Wayland session', env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' } },
      { label: 'XWayland session', env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' } },
      { label: 'headless session', env: {} },
    ])('rejects global voice shortcut on Linux $label with unavailable', async ({ env }) => {
      setPlatform('linux');
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
      delete process.env.XDG_SESSION_TYPE;
      Object.assign(process.env, env);

      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(ctrlShiftSpace);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, ctrlShiftSpace);

      expect(result).toMatchObject({ ok: false, errorCode: 'unavailable' });
      expect(mocks.registeredShortcuts.size).toBe(0);
    });

    it('uses LinuxX11FunctionKeyShortcutListener with a no-op Electron reservation for bare F-keys on Linux X11', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const f5Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F5',
        key: 'F5',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      const { registerGlobalVoiceInputIpc, releaseActiveGlobalVoiceInputShortcut } =
        await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(f5Shortcut);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut);
      expect(result).toEqual({ ok: true });
      expect(mocks.registeredShortcuts.has('F5')).toBe(true);
      expect(mocks.linuxX11SetShortcut).toHaveBeenCalledWith(f5Shortcut);

      mocks.focusedWindow.webContents.send.mockClear();
      mocks.registeredShortcuts.get('F5')?.();
      expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();

      mocks.linuxX11ListenerOptions.onTrigger?.('start');
      expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
        'voice-input:global-shortcut-trigger',
        expect.objectContaining({ id: expect.any(String), phase: 'start' }),
      );

      releaseActiveGlobalVoiceInputShortcut();
      expect(mocks.linuxX11ReleaseActiveTrigger).toHaveBeenCalledTimes(1);

      mocks.linuxX11ListenerOptions.onRestartLimitReached?.();
      expect(mocks.registeredShortcuts.has('F5')).toBe(false);
    });

    it('unregisters reserved bare F6 and reports sanitized error when Linux X11 helper fails to start', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const f6Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F6',
        key: 'F6',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      mocks.linuxX11SetShortcut.mockResolvedValueOnce({ ok: false, error: '/internal/secret/path ENOENT' });
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(f6Shortcut);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f6Shortcut);
      expect(result).toMatchObject({ ok: false, errorCode: 'failed' });
      expect((result as { error?: string }).error).not.toContain('/internal/secret/path');
      expect(mocks.registeredShortcuts.has('F6')).toBe(false);
    });

    it('clears stale Linux X11 reservation when switching bare F-keys fails and previous restore also fails', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const f5Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F5',
        key: 'F5',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };
      const f6Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F6',
        key: 'F6',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(f5Shortcut);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });
      expect(mocks.registeredShortcuts.has('F5')).toBe(true);

      mocks.linuxX11SetShortcut
        .mockResolvedValueOnce({ ok: false, error: 'f6 start failed' })
        .mockResolvedValueOnce({ ok: false, error: 'f5 restore failed' });
      mocks.setStoredShortcut(f6Shortcut);
      const failed = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f6Shortcut);
      expect(failed).toMatchObject({ ok: false, errorCode: 'failed' });
      expect(mocks.registeredShortcuts.has('F6')).toBe(false);
      expect(mocks.registeredShortcuts.has('F5')).toBe(false);
    });

    it('replaces an active Electron globalShortcut callback with a no-op reservation when Linux X11 listener takes over the same F-key', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const f5Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F5',
        key: 'F5',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      setPlatform('freebsd' as NodeJS.Platform);
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      registerGlobalVoiceInputIpc(mocks.ipcDeps);
      mocks.setStoredShortcut(f5Shortcut);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });

      setPlatform('linux');
      mocks.linuxX11IsReady.mockReturnValue(false);
      const { voiceShortcutRegistration } = await import('../voiceShortcutRegistration.js');
      const released = vi.spyOn(voiceShortcutRegistration, 'emit');
      mocks.linuxX11SetShortcut.mockResolvedValueOnce({ ok: false, error: 'helper failed' });
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toMatchObject({ ok: false });
      const { linuxTextInsertionClient } = await import('../linuxTextInsertion.js');
      const keyState = vi.spyOn(linuxTextInsertionClient, 'shortcutState')
        .mockResolvedValue({ pressed: false, targetDown: false, extraKeyDown: false });
      try {
        mocks.focusedWindow.webContents.send.mockClear();
        mocks.registeredShortcuts.get('F5')?.();
        expect(keyState).toHaveBeenCalledWith('F5');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );
        await Promise.resolve();
      } finally {
        keyState.mockRestore();
      }
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });
      expect(mocks.linuxX11SetShortcut).toHaveBeenCalledWith(f5Shortcut);
      expect(released).not.toHaveBeenCalledWith('released', 'F5');
      released.mockRestore();

      mocks.focusedWindow.webContents.send.mockClear();
      mocks.registeredShortcuts.get('F5')?.();
      expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();
    });

    it('stops Linux X11 listener on combo switch, disable, and quit, and notifies registration listeners on restart-limit abandon', async () => {
      setPlatform('linux');
      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;

      const f5Shortcut: VoiceInputShortcut = {
        trigger: 'keyboard',
        code: 'F5',
        key: 'F5',
        modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
      };

      const { onVoiceShortcutRegistrationChanged } = await import('../shortcutRegistrationEvents.js');
      const { registerGlobalVoiceInputIpc } = await import('../global.js');
      const onChanged = vi.fn();
      const unsubscribe = onVoiceShortcutRegistrationChanged(onChanged);
      registerGlobalVoiceInputIpc(mocks.ipcDeps);

      mocks.setStoredShortcut(f5Shortcut);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });

      onChanged.mockClear();
      mocks.linuxX11ListenerOptions.onRestartLimitReached?.();
      expect(mocks.registeredShortcuts.has('F5')).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(1);

      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });
      mocks.linuxX11Stop.mockClear();
      mocks.setStoredShortcut(ctrlShiftSpace);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, ctrlShiftSpace)).resolves.toEqual({
        ok: true,
      });
      expect(mocks.linuxX11Stop).toHaveBeenCalledTimes(1);
      expect(mocks.registeredShortcuts.has('F5')).toBe(false);

      mocks.setStoredShortcut(f5Shortcut);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f5Shortcut)).resolves.toEqual({
        ok: true,
      });
      mocks.linuxX11Stop.mockClear();
      mocks.setStoredShortcut(null);
      await expect(mocks.handlers.get('voice-input:global-shortcut:set')?.({}, null)).resolves.toEqual({
        ok: true,
      });
      expect(mocks.linuxX11Stop).toHaveBeenCalledTimes(1);

      mocks.linuxX11Stop.mockClear();
      mocks.quitDisposers.find((entry) => entry.name === 'voice-input-global-shortcut')?.fn();
      expect(mocks.linuxX11Stop).toHaveBeenCalledTimes(1);
      unsubscribe();
    });
  });

  describe('Linux Wayland GlobalShortcuts and clipboard fallback', () => {
    it('wires Wayland GlobalShortcuts Activated/Deactivated signals to hold-to-talk and tap phases', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      setPlatform('linux');
      mocks.waylandPortalStart.mockClear();
      mocks.waylandPortalRegister.mockClear();
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(
        mocks.focusedWindow as unknown as BrowserWindow,
      );
      try {
        const { registerGlobalVoiceInputIpc, registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        expect(mocks.waylandPortalStart).toHaveBeenCalledOnce();
        expect(mocks.waylandPortalStart).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'voice-input',
            description: expect.any(String),
            preferredTrigger: 'CTRL+ALT+space',
          }),
        );
        expect(mocks.waylandPortalRegister).toHaveBeenCalledWith(
          'voice-input',
          expect.objectContaining({
            onActivated: expect.any(Function),
            onDeactivated: expect.any(Function),
          }),
        );

        mocks.waylandPortalHandlers.onActivated?.(100);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );
        mocks.focusedWindow.webContents.send.mockClear();

        vi.advanceTimersByTime(500);
        mocks.waylandPortalHandlers.onDeactivated?.(600);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'end' }),
        );
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.waylandPortalHandlers.onActivated?.(700);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );
        mocks.focusedWindow.webContents.send.mockClear();

        vi.advanceTimersByTime(100);
        mocks.waylandPortalHandlers.onDeactivated?.(800);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'tap' }),
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('copies recognized text via system Wayland clipboard and distinguishes verified, unverified, and mismatched readback', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      setPlatform('linux');
      mocks.clipboardState.text = '你好 Wayland';
      mocks.clipboardClear.mockClear();
      mocks.waylandClipboardWriteAndVerify.mockReset();
      mocks.waylandCopiedHint.mockClear();
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        const pasteHandler = mocks.handlers.get('voice-input:global-paste');

        mocks.waylandPortalHandlers.onActivated?.(10);
        const overlayWindow = mocks.createdOverlayWindows.at(-1) as
          | { isVisible: ReturnType<typeof vi.fn>; hide: ReturnType<typeof vi.fn> }
          | undefined;
        expect(overlayWindow).toBeDefined();

        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        overlayWindow!.isVisible.mockReturnValue(true);
        overlayWindow!.hide.mockClear();
        const verifiedResult = await pasteHandler?.({}, { text: '你好 Wayland' });
        expect(verifiedResult).toEqual({ ok: true });
        expect(mocks.waylandClipboardWriteAndVerify).toHaveBeenLastCalledWith('你好 Wayland');
        expect(mocks.clipboardClear).not.toHaveBeenCalled();
        expect(overlayWindow!.hide).toHaveBeenCalled();
        expect(mocks.waylandCopiedHint).toHaveBeenCalledTimes(1);

        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'wl-copy',
          dataControlFailureReason: 'data_control_protocol_unavailable',
        });
        overlayWindow!.isVisible.mockReturnValue(true);
        overlayWindow!.hide.mockClear();
        const wlCopyVerifiedResult = await pasteHandler?.({}, { text: '你好 GNOME 首次复制' });
        expect(wlCopyVerifiedResult).toEqual({ ok: true });
        expect(overlayWindow!.hide).toHaveBeenCalled();

        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'electron',
          dataControlFailureReason: 'data_control_protocol_unavailable',
        });
        overlayWindow!.isVisible.mockReturnValue(true);
        overlayWindow!.hide.mockClear();
        const electronVerifiedResult = await pasteHandler?.({}, { text: '你好 GNOME 焦点归还' });
        expect(electronVerifiedResult).toEqual({ ok: true });
        expect(overlayWindow!.hide).toHaveBeenCalled();

        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: false,
          verified: false,
          reason: 'system_readback_mismatch',
          dataControlFailureReason: 'data_control_protocol_unavailable',
        });
        overlayWindow!.isVisible.mockReturnValue(true);
        overlayWindow!.hide.mockClear();
        mocks.waylandCopiedHint.mockClear();
        const mismatchResult = await pasteHandler?.({}, { text: '你好 Wayland' });
        expect(mismatchResult).toMatchObject({
          ok: false,
          errorCode: 'clipboardUnconfirmed',
        });
        expect(overlayWindow!.hide).not.toHaveBeenCalled();

        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: false,
          backend: 'electron',
          reason: 'no_system_verifier',
        });
        overlayWindow!.isVisible.mockReturnValue(true);
        overlayWindow!.hide.mockClear();
        const unconfirmedResult = await pasteHandler?.({}, { text: '你好 GNOME' });
        expect(unconfirmedResult).toMatchObject({
          ok: false,
          errorCode: 'clipboardUnconfirmed',
        });
        expect(overlayWindow!.hide).not.toHaveBeenCalled();
        expect(mocks.waylandCopiedHint).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });

    it('does not hide a newer overlay when an earlier Wayland copy finishes late', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      setPlatform('linux');
      mocks.waylandClipboardWriteAndVerify.mockReset();
      mocks.waylandCopiedHint.mockClear();
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        const pasteHandler = mocks.handlers.get('voice-input:global-paste');

        mocks.waylandPortalHandlers.onActivated?.(10);
        mocks.waylandPortalHandlers.onDeactivated?.(20);
        const overlayWindow = mocks.createdOverlayWindows.at(-1) as
          | { isVisible: ReturnType<typeof vi.fn>; hide: ReturnType<typeof vi.fn> }
          | undefined;
        expect(overlayWindow).toBeDefined();
        overlayWindow!.isVisible.mockReturnValue(true);

        let finishWrite!: (value: import('../waylandClipboard.js').WaylandClipboardWriteResult) => void;
        mocks.waylandClipboardWriteAndVerify.mockImplementationOnce(
          () => new Promise((resolve) => { finishWrite = resolve; }),
        );
        const pending = pasteHandler?.({}, { text: '上一轮的识别结果' });
        await vi.waitFor(() => expect(mocks.waylandClipboardWriteAndVerify).toHaveBeenCalledOnce());

        await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
        mocks.waylandPortalHandlers.onActivated?.(30);
        const currentOverlay = mocks.createdOverlayWindows.at(-1) as
          | { isVisible: ReturnType<typeof vi.fn>; hide: ReturnType<typeof vi.fn> }
          | undefined;
        currentOverlay!.isVisible.mockReturnValue(true);
        currentOverlay!.hide.mockClear();

        finishWrite({ ok: true, verified: true, backend: 'wl-copy' });
        await expect(pending).resolves.toEqual({ ok: true });
        expect(currentOverlay!.hide).not.toHaveBeenCalled();
        expect(mocks.waylandCopiedHint).toHaveBeenCalledTimes(1);
      } finally {
        mocks.waylandPortalHandlers.onDeactivated?.(40);
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });

    it('does not register global Escape shortcut on Linux Wayland and handles Escape only while the voice overlay has focus', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      setPlatform('linux');
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.waylandPortalHandlers.onActivated?.(10);
        const overlayWindow = mocks.createdOverlayWindows.at(-1) as
          | {
            webContents: {
              id: number;
              send: ReturnType<typeof vi.fn>;
              on: ReturnType<typeof vi.fn>;
              off: ReturnType<typeof vi.fn>;
              removeListener: ReturnType<typeof vi.fn>;
            };
          }
          | undefined;
        expect(overlayWindow).toBeDefined();

        mocks.onHandlers.get('voice-input:global-overlay-ready')?.({
          sender: overlayWindow!.webContents,
        });
        expect(mocks.registeredShortcuts.has('Escape')).toBe(false);

        const beforeInputCall = overlayWindow!.webContents.on.mock.calls.find(
          (call: unknown[]) => call[0] === 'before-input-event',
        );
        expect(beforeInputCall).toBeDefined();
        const beforeInputListener = beforeInputCall![1] as (
          event: { preventDefault: () => void },
          input: Record<string, unknown>,
        ) => void;

        overlayWindow!.webContents.send.mockClear();
        const preventDefault = vi.fn();
        beforeInputListener(
          { preventDefault },
          {
            type: 'keyDown',
            key: 'Escape',
            isAutoRepeat: false,
            control: false,
            alt: false,
            meta: false,
            shift: false,
          },
        );
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(overlayWindow!.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-overlay-command',
          { type: 'cancel' },
        );

        await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
        const removedListener =
          overlayWindow!.webContents.off.mock.calls.some(
            (call: unknown[]) => call[0] === 'before-input-event' && call[1] === beforeInputListener,
          ) ||
          overlayWindow!.webContents.removeListener.mock.calls.some(
            (call: unknown[]) => call[0] === 'before-input-event' && call[1] === beforeInputListener,
          );
        expect(removedListener).toBe(true);

        mocks.handlers.get('voice-input:global-overlay-show-passive')?.({});
        expect(mocks.registeredShortcuts.has('Escape')).toBe(false);
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });

    it('keeps global Escape shortcut registration for the voice overlay on Linux X11', async () => {
      vi.stubEnv('DISPLAY', ':0');
      vi.stubEnv('XDG_SESSION_TYPE', 'x11');
      vi.stubEnv('WAYLAND_DISPLAY', '');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      setPlatform('linux');
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        const combo: VoiceInputShortcut = {
          trigger: 'keyboard',
          code: 'Space',
          key: ' ',
          modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
        };
        mocks.setStoredShortcut(combo);
        await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, combo);
        mocks.registeredShortcuts.get('Alt+Space')?.();

        const overlayWindow = mocks.createdOverlayWindows.at(-1) as
          | { webContents: { id: number } }
          | undefined;
        expect(overlayWindow).toBeDefined();
        mocks.onHandlers.get('voice-input:global-overlay-ready')?.({
          sender: overlayWindow!.webContents,
        });
        expect(mocks.registeredShortcuts.has('Escape')).toBe(true);
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });

    it('ends an active Wayland hold cleanly (phase=end, never tap) when the portal disconnects mid-hold', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      setPlatform('linux');
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(
        mocks.focusedWindow as unknown as BrowserWindow,
      );
      try {
        const { registerGlobalVoiceInputIpc, registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        expect(mocks.waylandPortalHandlers.onInterrupted).toEqual(expect.any(Function));
        mocks.waylandPortalHandlers.onActivated?.(100);
        mocks.focusedWindow.webContents.send.mockClear();

        vi.advanceTimersByTime(150);
        mocks.waylandPortalHandlers.onInterrupted?.('portal-restarted');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'end' }),
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('ignores repeated Activated signals during GNOME hold-to-talk and recovers on session-closed, suspend/lock, a lost release, and overlay close', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      setPlatform('linux');
      mocks.waylandPortalClearActive.mockClear();
      const { BrowserWindow } = await import('electron');
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(
        mocks.focusedWindow as unknown as BrowserWindow,
      );
      try {
        const {
          registerGlobalVoiceInputIpc,
          registerActiveInlineVoiceInputWebContents,
          releaseActiveGlobalVoiceInputShortcut,
        } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalHandlers.onActivated?.(100);
        vi.advanceTimersByTime(500);
        for (let i = 0; i < 12; i += 1) {
          mocks.waylandPortalHandlers.onActivated?.(600 + i * 30);
          vi.advanceTimersByTime(30);
        }
        mocks.waylandPortalHandlers.onDeactivated?.(1_000);
        const repeatPhases = mocks.focusedWindow.webContents.send.mock.calls
          .filter(([channel]) => channel === 'voice-input:global-shortcut-trigger')
          .map(([, payload]) => (payload as { phase: string }).phase);
        expect(repeatPhases).toEqual(['start', 'end']);

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalHandlers.onActivated?.(2_000);
        vi.advanceTimersByTime(100);
        mocks.waylandPortalHandlers.onDeactivated?.(2_100);
        const tapPhases = mocks.focusedWindow.webContents.send.mock.calls
          .filter(([channel]) => channel === 'voice-input:global-shortcut-trigger')
          .map(([, payload]) => (payload as { phase: string }).phase);
        expect(tapPhases).toEqual(['start', 'tap']);

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalHandlers.onActivated?.(3_000);
        vi.advanceTimersByTime(200);
        mocks.waylandPortalHandlers.onInterrupted?.('session-closed');
        mocks.waylandPortalHandlers.onActivated?.(3_500);
        const sessionClosePhases = mocks.focusedWindow.webContents.send.mock.calls
          .filter(([channel]) => channel === 'voice-input:global-shortcut-trigger')
          .map(([, payload]) => (payload as { phase: string }).phase);
        expect(sessionClosePhases).toEqual(['start', 'end', 'start']);

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalClearActive.mockClear();
        releaseActiveGlobalVoiceInputShortcut();
        expect(mocks.waylandPortalClearActive).toHaveBeenCalled();
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'end' }),
        );
        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalHandlers.onActivated?.(4_000);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.waylandPortalClearActive.mockClear();
        vi.advanceTimersByTime(3 * 60 * 60 * 1000);
        expect(mocks.waylandPortalClearActive).not.toHaveBeenCalled();
        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.anything(),
        );

        mocks.waylandPortalHandlers.onActivated?.(150_000);
        mocks.waylandPortalHandlers.onDeactivated?.(150_100);
        expect(mocks.waylandPortalClearActive).toHaveBeenCalled();
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'end' }),
        );
        mocks.focusedWindow.webContents.send.mockClear();

        mocks.waylandPortalHandlers.onActivated?.(200_000);
        mocks.focusedWindow.webContents.send.mockClear();
        const closeOverlay = mocks.handlers.get('voice-input:global-overlay-close');
        await closeOverlay?.({}, {});
        mocks.waylandPortalHandlers.onActivated?.(201_000);
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ phase: 'start' }),
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('auto-pastes on Hyprland only after system clipboard verification, never pastes on mismatch/unverified, and restores via system clipboard', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', 'sig123');
      setPlatform('linux');
      mocks.clipboardState.text = '你好 Hyprland';
      mocks.clipboardWriteText.mockClear();
      mocks.clipboardClear.mockClear();
      mocks.hyprlandPasteVerified.mockReset();
      mocks.waylandClipboardWriteAndVerify.mockReset();
      mocks.waylandClipboardCaptureSnapshot.mockReset();
      mocks.waylandClipboardRestoreSnapshot.mockReset();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        const pasteHandler = mocks.handlers.get('voice-input:global-paste');

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        const okResult = await pasteHandler?.({}, { text: '你好 Hyprland' });
        expect(okResult).toEqual({ ok: true });
        expect(mocks.hyprlandPasteVerified).toHaveBeenCalledOnce();
        expect(mocks.waylandClipboardWriteAndVerify).toHaveBeenCalledWith('你好 Hyprland', {
          allowElectronFallback: false,
        });
        await vi.advanceTimersByTimeAsync(1_300);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: 'OLD-CLIP' } },
          '你好 Hyprland',
        );

        mocks.hyprlandPasteVerified.mockReset();
        mocks.waylandClipboardWriteAndVerify.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP' },
        });
        mocks.waylandClipboardWriteAndVerify
          .mockResolvedValueOnce({
            ok: false,
            verified: false,
            reason: 'system_readback_mismatch',
          })
          .mockResolvedValueOnce({
            ok: false,
            verified: false,
            reason: 'system_readback_mismatch',
          });
        const mismatchResult = await pasteHandler?.({}, { text: '你好 Hyprland' });
        expect(mocks.hyprlandPasteVerified).not.toHaveBeenCalled();
        expect(mismatchResult).toMatchObject({ ok: false, errorCode: 'clipboardUnconfirmed' });

        mocks.hyprlandPasteVerified.mockReset();
        mocks.waylandClipboardWriteAndVerify.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'unsupported',
          reason: 'wl_paste_unavailable',
        });
        mocks.waylandClipboardWriteAndVerify
          .mockResolvedValueOnce({
            ok: true,
            verified: false,
            backend: 'data-control',
            reason: 'no_system_verifier',
          })
          .mockResolvedValueOnce({
            ok: true,
            verified: false,
            backend: 'electron',
            reason: 'no_system_verifier',
          });
        const unconfirmedResult = await pasteHandler?.({}, { text: '无系统核对' });
        expect(mocks.hyprlandPasteVerified).not.toHaveBeenCalled();
        expect(unconfirmedResult).toMatchObject({ ok: false, errorCode: 'clipboardUnconfirmed' });

        mocks.hyprlandPasteVerified.mockReset();
        mocks.waylandClipboardWriteAndVerify.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'unsupported',
          reason: 'unsupported_format',
        });
        const preservedResult = await pasteHandler?.({}, { text: '剪贴板里是文件' });
        expect(mocks.waylandClipboardWriteAndVerify).not.toHaveBeenCalled();
        expect(mocks.hyprlandPasteVerified).not.toHaveBeenCalled();
        expect(preservedResult).toMatchObject({ ok: false, errorCode: 'unavailable' });

        mocks.hyprlandPasteVerified.mockReset();
        mocks.waylandClipboardWriteAndVerify.mockReset();
        mocks.waylandClipboardRestoreSnapshot.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP-2' },
        });
        mocks.waylandClipboardWriteAndVerify
          .mockResolvedValueOnce({
            ok: true,
            verified: true,
            backend: 'data-control',
          })
          .mockResolvedValueOnce({
            ok: true,
            verified: true,
            backend: 'data-control',
          });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: false,
          outcome: 'failed',
          reason: 'virtual_keyboard_unavailable',
          commandIssued: false,
        });
        mocks.waylandCopiedHint.mockClear();
        const fallbackResult = await pasteHandler?.({}, { text: '降级到剪贴板' });
        expect(fallbackResult).toEqual({ ok: true });
        expect(mocks.waylandCopiedHint).toHaveBeenCalledTimes(1);

        mocks.hyprlandPasteVerified.mockReset();
        mocks.waylandClipboardWriteAndVerify.mockReset();
        mocks.waylandClipboardRestoreSnapshot.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP-3' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: false,
          outcome: 'target_changed',
          reason: 'hyprland_target_changed',
          commandIssued: false,
        });
        mocks.waylandCopiedHint.mockClear();
        const changedResult = await pasteHandler?.({}, { text: '焦点已切走' });
        expect(changedResult).toMatchObject({ ok: false, errorCode: 'unavailable' });
        expect(mocks.waylandCopiedHint).not.toHaveBeenCalled();
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: 'OLD-CLIP-3' } },
          '焦点已切走',
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('preserves the original clipboard across consecutive Hyprland auto-pastes within the restore window', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', 'sig123');
      setPlatform('linux');
      mocks.hyprlandPasteVerified.mockReset();
      mocks.waylandClipboardWriteAndVerify.mockReset();
      mocks.waylandClipboardCaptureSnapshot.mockReset();
      mocks.waylandClipboardRestoreSnapshot.mockReset();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        const pasteHandler = mocks.handlers.get('voice-input:global-paste');

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第一句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(400);

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: '第一句' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第二句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(1_300);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledTimes(1);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: 'OLD-CLIP' } },
          '第二句',
        );

        mocks.waylandClipboardRestoreSnapshot.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP-2' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第三句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(300);

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: '第三句' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: false,
          outcome: 'target_changed',
          reason: 'hyprland_target_changed',
          commandIssued: false,
        });
        expect(await pasteHandler?.({}, { text: '第四句' })).toMatchObject({
          ok: false,
          errorCode: 'unavailable',
        });
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: 'OLD-CLIP-2' } },
          '第四句',
        );

        mocks.waylandClipboardRestoreSnapshot.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP-3' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第五句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(300);

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'USER-NEW-CLIP' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第六句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(1_300);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledTimes(1);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: 'USER-NEW-CLIP' } },
          '第六句',
        );

        mocks.waylandClipboardRestoreSnapshot.mockReset();
        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: 'OLD-CLIP-4' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第七句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(300);

        mocks.waylandClipboardCaptureSnapshot.mockResolvedValueOnce({
          kind: 'native',
          content: { text: '第七句', html: '<b>第七句</b>' },
        });
        mocks.waylandClipboardWriteAndVerify.mockResolvedValueOnce({
          ok: true,
          verified: true,
          backend: 'data-control',
        });
        mocks.hyprlandPasteVerified.mockResolvedValueOnce({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'kwrite',
        });
        expect(await pasteHandler?.({}, { text: '第八句' })).toEqual({ ok: true });

        await vi.advanceTimersByTimeAsync(1_300);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledTimes(1);
        expect(mocks.waylandClipboardRestoreSnapshot).toHaveBeenCalledWith(
          { kind: 'native', content: { text: '第七句', html: '<b>第七句</b>' } },
          '第八句',
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });
  });

  describe('single-modifier shortcut chord cancel', () => {
    it('cancels an active global overlay start instead of submitting, and drops pending overlay starts', async () => {
      setPlatform('darwin');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      const { BrowserWindow } = await import('electron');
      const getFocusedWindow = vi.mocked(BrowserWindow.getFocusedWindow);
      const previousFocus = getFocusedWindow.getMockImplementation();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        getFocusedWindow.mockReturnValue(null);

        mocks.listenerOptions.onTrigger?.('start');
        await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));
        const overlay = mocks.createdOverlayWindows[0] as {
          isVisible: ReturnType<typeof vi.fn>;
          webContents: { send: ReturnType<typeof vi.fn> };
        };

        mocks.listenerOptions.onTrigger?.('cancel');
        mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
        expect(overlay.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-overlay-command',
          { type: 'start' },
        );

        overlay.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('start');
        expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
          type: 'start',
        });

        overlay.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
          type: 'cancel',
          restorePasteTarget: false,
        });
        expect(overlay.webContents.send).not.toHaveBeenCalledWith(
          'voice-input:global-overlay-command',
          { type: 'submit' },
        );
      } finally {
        if (previousFocus) getFocusedWindow.mockImplementation(previousFocus);
        vi.unstubAllGlobals();
      }
    });

    it('keeps hands-free overlay submission intact when the second modifier press turns into a chord cancel', async () => {
      setPlatform('darwin');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      const { BrowserWindow } = await import('electron');
      const getFocusedWindow = vi.mocked(BrowserWindow.getFocusedWindow);
      const previousFocus = getFocusedWindow.getMockImplementation();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        getFocusedWindow.mockReturnValue(null);

        mocks.listenerOptions.onTrigger?.('start');
        await vi.waitFor(() => expect(mocks.createdOverlayWindows).toHaveLength(1));
        const overlay = mocks.createdOverlayWindows[0] as {
          isVisible: ReturnType<typeof vi.fn>;
          webContents: { send: ReturnType<typeof vi.fn> };
        };
        mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
        overlay.isVisible.mockReturnValue(true);
        mocks.listenerOptions.onTrigger?.('tap');

        overlay.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('start');
        expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
          type: 'submit',
        });

        overlay.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(overlay.webContents.send).not.toHaveBeenCalled();

        overlay.isVisible.mockReturnValue(false);
        await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
        overlay.webContents.send.mockClear();

        mocks.listenerOptions.onTrigger?.('start');
        expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
          type: 'start',
        });
        overlay.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('end');
        expect(overlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', {
          type: 'submit',
        });
      } finally {
        if (previousFocus) getFocusedWindow.mockImplementation(previousFocus);
        vi.unstubAllGlobals();
      }
    });

    it('cancels a pending focused-window claim without opening the overlay', async () => {
      setPlatform('darwin');
      vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
      vi.useFakeTimers();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.listenerOptions.onTrigger?.('start');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          expect.objectContaining({ id: expect.any(String), phase: 'start' }),
        );

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          { phase: 'cancel' },
        );

        await vi.advanceTimersByTimeAsync(250);
        expect(mocks.createdOverlayWindows).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });

    it('forwards cancel to an active inline voice input without restoring window focus', async () => {
      setPlatform('darwin');
      const { BrowserWindow } = await import('electron');
      const getFocusedWindow = vi.mocked(BrowserWindow.getFocusedWindow);
      const previousFocus = getFocusedWindow.getMockImplementation();
      try {
        const { registerGlobalVoiceInputIpc, registerActiveInlineVoiceInputWebContents } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);
        registerActiveInlineVoiceInputWebContents(
          mocks.focusedWindow.webContents as unknown as Parameters<typeof registerActiveInlineVoiceInputWebContents>[0],
        );

        mocks.listenerOptions.onTrigger?.('start');
        mocks.focusedWindow.webContents.send.mockClear();

        getFocusedWindow.mockReturnValue(null);
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          { phase: 'cancel' },
        );
      } finally {
        if (previousFocus) getFocusedWindow.mockImplementation(previousFocus);
      }
    });

    it('delivers cancel to the original claimed window when focus leaves before inline recording registers', async () => {
      setPlatform('darwin');
      const { BrowserWindow } = await import('electron');
      const getFocusedWindow = vi.mocked(BrowserWindow.getFocusedWindow);
      const previousFocus = getFocusedWindow.getMockImplementation();
      try {
        const { registerGlobalVoiceInputIpc } = await import('../global.js');
        registerGlobalVoiceInputIpc(mocks.ipcDeps);

        mocks.listenerOptions.onTrigger?.('start');
        const startCall = mocks.focusedWindow.webContents.send.mock.calls.find(
          ([channel]) => channel === 'voice-input:global-shortcut-trigger',
        );
        const startPayload = startCall?.[1] as { id?: string; phase?: string } | undefined;
        expect(startPayload?.id).toEqual(expect.any(String));

        mocks.onHandlers.get('voice-input:global-shortcut-claim')?.(
          { sender: mocks.focusedWindow.webContents },
          { id: startPayload?.id },
        );
        mocks.focusedWindow.webContents.send.mockClear();

        getFocusedWindow.mockReturnValue(null);
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          { phase: 'cancel' },
        );

        mocks.focusedWindow.webContents.send.mockClear();
        mocks.listenerOptions.onTrigger?.('cancel');
        expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalled();

        getFocusedWindow.mockReturnValue(mocks.focusedWindow as unknown as BrowserWindow);
        mocks.listenerOptions.onTrigger?.('start');
        const secondStartCall = mocks.focusedWindow.webContents.send.mock.calls.find(
          ([channel]) => channel === 'voice-input:global-shortcut-trigger',
        );
        const secondStartPayload = secondStartCall?.[1] as { id?: string; phase?: string } | undefined;
        mocks.onHandlers.get('voice-input:global-shortcut-claim')?.(
          { sender: mocks.focusedWindow.webContents },
          { id: secondStartPayload?.id },
        );
        mocks.focusedWindow.webContents.send.mockClear();
        getFocusedWindow.mockReturnValue(null);
        mocks.listenerOptions.onTrigger?.('end');
        expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
          'voice-input:global-shortcut-trigger',
          { phase: 'end' },
        );
      } finally {
        if (previousFocus) getFocusedWindow.mockImplementation(previousFocus);
      }
    });

    it('preserves restorePasteTarget false through global overlay close options while keeping Esc default restore', async () => {
      const { normalizeGlobalOverlayCloseOptions, shouldRestoreOverlayPasteTarget } = await import('../global.js');

      expect(
        shouldRestoreOverlayPasteTarget(
          normalizeGlobalOverlayCloseOptions({ restorePasteTarget: false }),
          'darwin',
        ),
      ).toBe(false);
      expect(
        shouldRestoreOverlayPasteTarget(
          normalizeGlobalOverlayCloseOptions(undefined),
          'darwin',
        ),
      ).toBe(true);
    });
  });
});
