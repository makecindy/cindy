import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, Rectangle } from 'electron';

import type { GlobalVoiceInputIpcDeps } from '../global.js';
import type {
  LinuxX11CapturedOverlayTarget,
  LinuxX11FocusRestoreResult,
  LinuxX11PasteTarget,
  LinuxX11PasteVerificationResult,
} from '../linuxTextInsertion.js';
import type {
  WindowsCapturedOverlayTarget,
  WindowsFocusRestoreResult,
  WindowsInsertionKoffiBinding,
  WindowsPasteTarget,
  WindowsPasteVerificationResult,
} from '../windowsTextInsertion.js';

vi.mock('../../app-icon.js', () => ({ restoreDockIconAfterShow: vi.fn() }));

type OverlayWindowStub = {
  id: number;
  destroy: ReturnType<typeof vi.fn>;
  isDestroyed: ReturnType<typeof vi.fn>;
  isVisible: ReturnType<typeof vi.fn>;
  isMinimized: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  setOpacity: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  getBounds: ReturnType<typeof vi.fn>;
  setBounds: ReturnType<typeof vi.fn>;
  setAlwaysOnTop: ReturnType<typeof vi.fn>;
  setSkipTaskbar: ReturnType<typeof vi.fn>;
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>;
  setHiddenInMissionControl: ReturnType<typeof vi.fn>;
  setFocusable: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  loadFile: ReturnType<typeof vi.fn>;
  webContents: {
    id: number;
    isDestroyed: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    removeListener: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  };
};

type FakeWin32Desktop = {
  binding: WindowsInsertionKoffiBinding;
  setForegroundWindowHwnd: (hwnd: bigint) => void;
  setCanRestoreForeground: (allow: boolean) => void;
  setForegroundCalls: bigint[];
  pastedToHwnds: bigint[];
};

function createFakeWin32Desktop(initial: {
  foregroundHwnd: bigint;
  canRestoreForeground?: boolean;
  windowPids: Record<string, number>;
  imagePaths: Record<number, string>;
}): FakeWin32Desktop {
  let currentForegroundHwnd = initial.foregroundHwnd;
  let canRestoreForeground = initial.canRestoreForeground ?? true;
  const validWindows = new Set(Object.keys(initial.windowPids));
  const setForegroundCalls: bigint[] = [];
  const pastedToHwnds: bigint[] = [];
  const handleToPid = new Map<number, number>();
  let nextHandle = 500;

  const funcs: Record<string, (...args: unknown[]) => number | bigint> = {
    'intptr_t GetForegroundWindow()': () => currentForegroundHwnd,
    'uint32_t GetWindowThreadProcessId(intptr_t, void *)': (hwnd, outBuf) => {
      const pid = initial.windowPids[String(hwnd)] ?? 0;
      (outBuf as Buffer).writeUInt32LE(pid, 0);
      return 1;
    },
    'int GetWindowRect(intptr_t, void *)': (_hwnd, rectBuf) => {
      const buf = rectBuf as Buffer;
      buf.writeInt32LE(100, 0);
      buf.writeInt32LE(100, 4);
      buf.writeInt32LE(1100, 8);
      buf.writeInt32LE(900, 12);
      return 1;
    },
    'int IsWindow(intptr_t)': (hwnd) => (validWindows.has(String(hwnd)) ? 1 : 0),
    'int IsIconic(intptr_t)': () => 0,
    'int ShowWindow(intptr_t, int)': () => 1,
    'int SetForegroundWindow(intptr_t)': (hwnd) => {
      const target = BigInt(hwnd as number | bigint);
      setForegroundCalls.push(target);
      if (canRestoreForeground && validWindows.has(String(target))) {
        currentForegroundHwnd = target;
        return 1;
      }
      return 0;
    },
    'intptr_t GetAncestor(intptr_t, uint32_t)': (hwnd) => BigInt(hwnd as number | bigint),
    'uint32_t SendInput(uint32_t, void *, int)': (count) => {
      pastedToHwnds.push(currentForegroundHwnd);
      return Number(count);
    },
    'intptr_t OpenProcess(uint32_t, int, uint32_t)': (_access, _inherit, pid) => {
      if (!initial.imagePaths[Number(pid)]) return 0;
      const handle = nextHandle++;
      handleToPid.set(handle, Number(pid));
      return handle;
    },
    'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)': (
      handle,
      _flags,
      buf,
      lenBuf,
    ) => {
      const pid = handleToPid.get(Number(handle));
      const img = pid === undefined ? undefined : initial.imagePaths[pid];
      if (!img) return 0;
      (buf as Buffer).write(img, 0, 'utf16le');
      (lenBuf as Buffer).writeUInt32LE(img.length, 0);
      return 1;
    },
    'uint32_t GetLastError()': () => 0,
    'int CloseHandle(intptr_t)': () => 1,
  };

  const lib = {
    func: (sig: string) => {
      const fn = funcs[sig];
      if (!fn) throw new Error(`Unexpected Win32 signature: ${sig}`);
      return fn;
    },
  };

  return {
    binding: {
      load: () => lib,
      sizeof: () => 8,
    },
    setForegroundWindowHwnd: (hwnd: bigint) => {
      currentForegroundHwnd = hwnd;
    },
    setCanRestoreForeground: (allow: boolean) => {
      canRestoreForeground = allow;
    },
    setForegroundCalls,
    pastedToHwnds,
  };
}

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const onHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const createdOverlayWindows: OverlayWindowStub[] = [];
  const clipboardState = { text: '' };
  const clipboardWriteText = vi.fn((text: string) => {
    clipboardState.text = text;
  });
  const clipboardReadText = vi.fn(() => clipboardState.text);
  const clipboardClear = vi.fn(() => {
    clipboardState.text = '';
  });
  const clipboardAvailableFormats = vi.fn(() => (clipboardState.text ? ['text/plain'] : []));

  const windowsListenerOptions: {
    onTrigger?: (phase: 'tap' | 'start' | 'end') => void;
  } = {};
  const macListenerOptions: {
    onTrigger?: (phase: 'tap' | 'start' | 'end' | 'cancel') => void;
  } = {};
  const linuxX11ListenerOptions: {
    onTrigger?: (phase: 'tap' | 'start' | 'end') => void;
  } = {};

  const windowsCaptureTarget = vi.fn<
    (options?: {
      withFocusedFrame?: boolean;
      timeoutMs?: number;
      physicalToDip?: (rect: Rectangle) => Rectangle;
    }) => Promise<WindowsCapturedOverlayTarget | null>
  >(async () => null);
  const windowsPasteVerified = vi.fn<
    (target: WindowsPasteTarget | null | undefined) => Promise<WindowsPasteVerificationResult>
  >(async () => ({
    ok: false,
    outcome: 'failed',
    commandIssued: false,
  }));
  const windowsRestoreFocus = vi.fn<
    (target: WindowsPasteTarget | null | undefined) => Promise<WindowsFocusRestoreResult>
  >(async () => ({ ok: false, reason: 'missing_target' }));
  const windowsPrewarm = vi.fn();
  const windowsShutdown = vi.fn();

  const linuxX11CaptureTarget = vi.fn<
    (options?: {
      withFocusedFrame?: boolean;
      timeoutMs?: number;
    }) => Promise<LinuxX11CapturedOverlayTarget | null>
  >(async () => null);
  const linuxX11PasteVerified = vi.fn<
    (target: LinuxX11PasteTarget | null | undefined) => Promise<LinuxX11PasteVerificationResult>
  >(async () => ({
    ok: false,
    outcome: 'failed',
    commandIssued: false,
  }));
  const linuxX11RestoreFocus = vi.fn<
    (target: LinuxX11PasteTarget | null | undefined) => Promise<LinuxX11FocusRestoreResult>
  >(async () => ({ ok: false }));

  const execFileMock = vi.fn();
  const getFocusedWindow = vi.fn<() => BrowserWindow | null>(() => null);
  const quitDisposers: Array<{ name: string; fn: () => void }> = [];
  const onQuit = vi.fn((name: string, fn: () => void) => {
    quitDisposers.push({ name, fn });
  });

  const mainWindow = {
    id: 1,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    webContents: { id: 7, mainFrame: { url: 'http://localhost:5173/index.html' }, once: vi.fn() },
  };
  const ipcDeps: GlobalVoiceInputIpcDeps = {
    getMainWindow: vi.fn(() => mainWindow as unknown as BrowserWindow),
    isSecondaryAppWindow: vi.fn(() => false),
  };

  const createOverlayWindowMock = (): OverlayWindowStub => {
    let destroyed = false;
    let visible = false;
    const closedListeners: Array<() => void> = [];
    const window: OverlayWindowStub = {
      id: 100 + createdOverlayWindows.length,
      destroy: vi.fn(() => {
        if (destroyed) return;
        destroyed = true;
        visible = false;
        const pending = closedListeners.splice(0, closedListeners.length);
        for (const listener of pending) listener();
      }),
      isDestroyed: vi.fn(() => destroyed),
      isVisible: vi.fn(() => visible),
      isMinimized: vi.fn(() => false),
      on: vi.fn(),
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'closed') closedListeners.push(listener);
      }),
      setOpacity: vi.fn(),
      hide: vi.fn(() => {
        visible = false;
      }),
      showInactive: vi.fn(() => {
        if (!destroyed) visible = true;
      }),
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
        id: 200 + createdOverlayWindows.length,
        isDestroyed: vi.fn(() => destroyed),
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

  return {
    handlers,
    onHandlers,
    createdOverlayWindows,
    createOverlayWindowMock,
    clipboardState,
    clipboardWriteText,
    clipboardReadText,
    clipboardClear,
    clipboardAvailableFormats,
    windowsListenerOptions,
    macListenerOptions,
    linuxX11ListenerOptions,
    windowsCaptureTarget,
    windowsPasteVerified,
    windowsRestoreFocus,
    windowsPrewarm,
    windowsShutdown,
    linuxX11CaptureTarget,
    linuxX11PasteVerified,
    linuxX11RestoreFocus,
    execFileMock,
    getFocusedWindow,
    quitDisposers,
    onQuit,
    ipcDeps,
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mocks.execFileMock,
  };
});

vi.mock('electron', () => ({
  app: {
    focus: vi.fn(),
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    isPackaged: false,
    once: vi.fn(),
    on: vi.fn(),
  },
  BrowserWindow: Object.assign(
    vi.fn(function BrowserWindowMock() {
      return mocks.createOverlayWindowMock();
    }),
    {
      getAllWindows: vi.fn(() => []),
      getFocusedWindow: mocks.getFocusedWindow,
      fromWebContents: vi.fn(() => null),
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
    writeBuffer: vi.fn(),
  },
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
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
    getAllDisplays: vi.fn(() => [
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } },
    ]),
    getCursorScreenPoint: vi.fn(() => ({ x: 200, y: 200 })),
    getDisplayNearestPoint: vi.fn(() => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
    getPrimaryDisplay: vi.fn(() => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
    screenToDipRect: vi.fn((_win: unknown, rect: unknown) => rect),
  },
  shell: { openExternal: vi.fn() },
  systemPreferences: { isTrustedAccessibilityClient: vi.fn(() => true) },
}));

vi.mock('../windowsTextInsertion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../windowsTextInsertion.js')>();
  return {
    ...actual,
    windowsTextInsertionClient: {
      captureTarget: mocks.windowsCaptureTarget,
      pasteVerified: mocks.windowsPasteVerified,
      restoreFocus: mocks.windowsRestoreFocus,
      prewarm: mocks.windowsPrewarm,
      shutdown: mocks.windowsShutdown,
    },
  };
});

vi.mock('../linuxTextInsertion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../linuxTextInsertion.js')>();
  return {
    ...actual,
    linuxTextInsertionClient: {
      captureTarget: mocks.linuxX11CaptureTarget,
      pasteVerified: mocks.linuxX11PasteVerified,
      restoreFocus: mocks.linuxX11RestoreFocus,
      prewarm: vi.fn(),
      shutdown: vi.fn(),
    },
  };
});

vi.mock('../WindowsFunctionKeyShortcutListener.js', () => ({
  WindowsFunctionKeyShortcutListener: vi.fn().mockImplementation((options: { onTrigger?: (phase: 'tap' | 'start' | 'end') => void }) => {
    mocks.windowsListenerOptions.onTrigger = options?.onTrigger;
    return {
      setShortcut: vi.fn(async () => ({ ok: true })),
      isReady: vi.fn(() => true),
      stop: vi.fn(),
      releaseActiveTrigger: vi.fn(),
    };
  }),
}));

vi.mock('../MacModifierShortcutListener.js', () => ({
  MacModifierShortcutListener: vi.fn().mockImplementation((options: { onTrigger?: (phase: 'tap' | 'start' | 'end' | 'cancel') => void }) => {
    mocks.macListenerOptions.onTrigger = options?.onTrigger;
    return {
      setShortcut: vi.fn(async () => ({ ok: true })),
      isRunning: vi.fn(() => true),
      isReady: vi.fn(() => true),
      stop: vi.fn(),
      releaseShortcutKeepingCapture: vi.fn(),
      releaseActiveTrigger: vi.fn(),
      stopKeyCapture: vi.fn(),
      startKeyCapture: vi.fn(async () => ({ ok: true })),
      pendingStartResult: vi.fn(() => null),
    };
  }),
  getMacInputMonitoringPermissionSnapshot: vi.fn(async () => ({ ok: true, status: 'granted' })),
  requestMacInputMonitoringPermission: vi.fn(async () => ({ ok: true, status: 'granted' })),
}));

vi.mock('../LinuxX11FunctionKeyShortcutListener.js', () => ({
  LinuxX11FunctionKeyShortcutListener: vi.fn().mockImplementation((options: { onTrigger?: (phase: 'tap' | 'start' | 'end') => void }) => {
    mocks.linuxX11ListenerOptions.onTrigger = options?.onTrigger;
    return {
      setShortcut: vi.fn(async () => ({ ok: true })),
      isReady: vi.fn(() => true),
      stop: vi.fn(),
      releaseActiveTrigger: vi.fn(),
    };
  }),
}));

vi.mock('../LinuxShortcutPress.js', () => ({
  LinuxShortcutPress: vi.fn().mockImplementation(() => ({
    stop: vi.fn(),
    onAcceleratorFired: vi.fn(),
  })),
}));

vi.mock('../../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js')>();
  return {
    ...actual,
    waylandGlobalShortcutsService: {
      start: vi.fn(async () => false),
      stop: vi.fn(),
      clearActiveShortcuts: vi.fn(),
      registerShortcutHandler: vi.fn(() => () => {}),
    },
  };
});

vi.mock('../waylandClipboard.js', () => ({
  waylandVoiceClipboard: {
    writeAndVerifyText: vi.fn(async () => ({ ok: true, verified: true, backend: 'data-control' })),
    captureSystemSnapshot: vi.fn(async () => ({ kind: 'native', content: { text: '' } })),
    restoreSystemSnapshot: vi.fn(async () => 'restored'),
    stopWriter: vi.fn(),
  },
}));

vi.mock('../waylandCopyHint.js', () => ({
  showWaylandCopiedToClipboardHint: vi.fn(() => true),
}));

vi.mock('../index.js', () => ({
  canGlobalVoiceInputOverlayStartDictation: vi.fn(async () => true),
  onVoiceInputReadinessChanged: vi.fn(() => () => {}),
  prewarmVoiceInputProvider: vi.fn(async () => undefined),
}));

vi.mock('../VoiceInputDataStore.js', () => ({
  voiceInputDataStore: {
    updateSettings: vi.fn(),
    getSettings: vi.fn(() => ({ shortcut: null })),
    subscribeShortcut: vi.fn(() => () => {}),
  },
}));

vi.mock('../../app-shortcuts', () => ({
  getAppShortcutStore: () => ({
    getOverrides: () => ({}),
    getEffectiveMap: () => ({}),
    subscribe: () => () => {},
  }),
  isAppShortcutRecordingActive: () => false,
  subscribeAppShortcutRecording: () => () => {},
  setGlobalShortcutRegistrationFailures: vi.fn(),
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  guardTrustedAppRendererIpcOnEvent: vi.fn(() => true),
}));

vi.mock('../../lifecycle.js', () => ({
  onQuit: mocks.onQuit,
}));

vi.mock('../../appearance-settings-reader.js', () => ({
  markAppearanceSettingsReaderWindow: vi.fn(),
}));

vi.mock('../microphonePermissionIpc.js', () => ({
  markMicrophonePermissionReaderWindow: vi.fn(),
}));

vi.mock('../../overlayEscape.js', () => ({
  acquireOverlayEscape: vi.fn(() => () => {}),
}));

vi.mock('../../appPresence.js', () => ({
  scheduleMainAppPresenceRestore: vi.fn(),
}));

vi.mock('../../windowHiddenBroadcast.js', () => ({
  installWindowHiddenBroadcast: vi.fn(),
}));

vi.mock('../../security/secureWebPreferences.js', () => ({
  createSecureWebPreferences: vi.fn((opts: unknown) => opts),
}));

vi.mock('../../authSessionHint.js', () => ({
  hasPersistedSessionHint: vi.fn(() => false),
}));

const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function bindWindowsClientToFakeDesktop(desktop: FakeWin32Desktop): Promise<void> {
  const { WindowsTextInsertionClient, createWindowsNativeInsertionBackend } = await import(
    '../windowsTextInsertion.js'
  );
  const backend = createWindowsNativeInsertionBackend(desktop.binding, { sleep: async () => {} });
  const realClient = new WindowsTextInsertionClient({
    isAlive: true,
    start: async () => undefined,
    stop: () => undefined,
    send: async (payload) => {
      if (payload.command === 'capture-target') {
        return { ...backend.captureTarget(payload.withFocusedFrame), id: payload.id };
      }
      if (payload.command === 'paste-verified') {
        return { ...(await backend.pasteVerified(payload.hwnd, payload.pid)), id: payload.id };
      }
      if (payload.command === 'restore-focus') {
        return { ...(await backend.restoreFocus(payload.hwnd, payload.pid)), id: payload.id };
      }
      return { id: payload.id, ok: false, reason: 'unsupported' };
    },
  });
  mocks.windowsCaptureTarget.mockImplementation((opts) => realClient.captureTarget(opts));
  mocks.windowsPasteVerified.mockImplementation((target) => realClient.pasteVerified(target));
  mocks.windowsRestoreFocus.mockImplementation((target) => realClient.restoreFocus(target));
}

describe('Windows global voice overlay paste target preservation', () => {
  let globalModule!: typeof import('../global.js');

  function resetGlobalVoiceState(): void {
    for (const disposer of mocks.quitDisposers) {
      disposer.fn();
    }
    mocks.createdOverlayWindows.length = 0;
  }

  beforeAll(async () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    globalModule = await import('../global.js');
    globalModule.registerGlobalVoiceInputIpc(mocks.ipcDeps);
  });

  beforeEach(() => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    resetGlobalVoiceState();
    mocks.clipboardState.text = 'previous clipboard';
    mocks.clipboardWriteText.mockClear();
    mocks.clipboardReadText.mockClear();
    mocks.clipboardClear.mockClear();
    mocks.windowsCaptureTarget.mockReset();
    mocks.windowsPasteVerified.mockReset();
    mocks.windowsRestoreFocus.mockReset();
    mocks.linuxX11CaptureTarget.mockReset();
    mocks.linuxX11PasteVerified.mockReset();
    mocks.linuxX11RestoreFocus.mockReset();
    mocks.execFileMock.mockReset();
    mocks.getFocusedWindow.mockReturnValue(null);
  });

  afterEach(() => {
    resetGlobalVoiceState();
    setPlatform(originalPlatform);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function startWindowsDictationOverlay(): Promise<{
    globalModule: typeof import('../global.js');
    overlay: OverlayWindowStub;
  }> {
    await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, { code: 'F13', key: 'F13', modifiers: [] });
    mocks.windowsListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    const overlay = mocks.createdOverlayWindows[mocks.createdOverlayWindows.length - 1]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: overlay.webContents });
    await flushMicrotasks();
    return { globalModule, overlay };
  }

  it('switches back to the original Windows window before pasting when user switches away during dictation', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: true,
      windowPids: { '1001': 4001, '2002': 4002 },
      imagePaths: {
        4001: 'C:\\Windows\\System32\\notepad.exe',
        4002: 'C:\\Users\\demo\\WeChat\\WeChat.exe',
      },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    const { globalModule } = await startWindowsDictationOverlay();
    expect(globalModule.getGlobalOverlayPasteTarget()).toMatchObject({
      hwnd: '1001',
      pid: 4001,
      processName: 'notepad',
    });

    desktop.setForegroundWindowHwnd(2002n);

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const pasteResult = await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'hello original window' });

    expect(pasteResult).toEqual({ ok: true });
    expect(desktop.setForegroundCalls).toContain(1001n);
    expect(desktop.pastedToHwnds).toEqual([1001n]);
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();
  });

  it('refuses to paste into the new window and keeps the overlay available for error feedback when focus cannot be restored', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: false,
      windowPids: { '1001': 4001, '2002': 4002 },
      imagePaths: {
        4001: 'C:\\Windows\\System32\\notepad.exe',
        4002: 'C:\\Users\\demo\\WeChat\\WeChat.exe',
      },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    const { globalModule, overlay } = await startWindowsDictationOverlay();
    desktop.setForegroundWindowHwnd(2002n);

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const pasteResult = await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'sensitive dictation' });

    expect(desktop.setForegroundCalls).toContain(1001n);
    expect(desktop.pastedToHwnds).toEqual([]);
    expect(pasteResult).toMatchObject({ ok: false, errorCode: 'unavailable' });
    expect(mocks.clipboardState.text).toBe('previous clipboard');

    const passiveShowResult = mocks.handlers.get('voice-input:global-overlay-show-passive')?.({});
    expect(passiveShowResult).toEqual({ ok: true });
    expect(overlay.isDestroyed()).toBe(false);
    expect(overlay.showInactive).toHaveBeenCalled();

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
    expect(overlay.destroy).toHaveBeenCalledTimes(1);
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();
  });

  it('pastes normally on Windows when the user stays on the original window', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: true,
      windowPids: { '1001': 4001 },
      imagePaths: { 4001: 'C:\\Windows\\System32\\notepad.exe' },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    const { globalModule } = await startWindowsDictationOverlay();

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const pasteResult = await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'same window text' });

    expect(pasteResult).toEqual({ ok: true });
    expect(desktop.setForegroundCalls).toEqual([]);
    expect(desktop.pastedToHwnds).toEqual([1001n]);
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();
  });

  it('recreates the Windows overlay on next dictation and never leaks targets across paste, cancel, or failure', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: true,
      windowPids: { '1001': 4001, '2002': 4002, '3003': 4003 },
      imagePaths: {
        4001: 'C:\\Windows\\System32\\notepad.exe',
        4002: 'C:\\Users\\demo\\WeChat\\WeChat.exe',
        4003: 'C:\\Program Files\\Code\\Code.exe',
      },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    const { globalModule, overlay: firstOverlay } = await startWindowsDictationOverlay();
    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    expect(await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'first run' })).toEqual({ ok: true });
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();

    desktop.setForegroundWindowHwnd(3003n);
    mocks.windowsListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    expect(firstOverlay.destroy).toHaveBeenCalledTimes(1);
    expect(mocks.createdOverlayWindows).toHaveLength(2);

    const secondOverlay = mocks.createdOverlayWindows[1]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: secondOverlay.webContents });
    await flushMicrotasks();
    expect(globalModule.getGlobalOverlayPasteTarget()).toMatchObject({
      hwnd: '3003',
      pid: 4003,
      processName: 'Code',
    });

    desktop.setCanRestoreForeground(false);
    desktop.setForegroundWindowHwnd(2002n);
    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    expect(await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'second run fails' })).toMatchObject({
      ok: false,
      errorCode: 'unavailable',
    });

    desktop.setCanRestoreForeground(true);
    desktop.setForegroundWindowHwnd(1001n);
    let resolveDeferredCapture!: (value: WindowsCapturedOverlayTarget | null) => void;
    mocks.windowsCaptureTarget.mockImplementationOnce(
      () => new Promise<WindowsCapturedOverlayTarget | null>((resolve) => {
        resolveDeferredCapture = resolve;
      }),
    );
    mocks.windowsListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    expect(secondOverlay.destroy).toHaveBeenCalledTimes(1);
    expect(mocks.createdOverlayWindows).toHaveLength(3);

    const thirdOverlay = mocks.createdOverlayWindows[2]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: thirdOverlay.webContents });
    await flushMicrotasks();

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
    expect(thirdOverlay.destroy).toHaveBeenCalledTimes(1);
    resolveDeferredCapture({
      target: { hwnd: '1001', pid: 4001, processName: 'notepad', bundleId: 'notepad' },
      context: null,
      frame: null,
    });
    await flushMicrotasks();
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();
  });

  it('keeps verifying an in-flight paste against its own target without overwriting a newer round target', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: false,
      windowPids: { '1001': 4001, '2002': 4002, '3003': 4003 },
      imagePaths: {
        4001: 'C:\\Windows\\System32\\notepad.exe',
        4002: 'C:\\Users\\demo\\WeChat\\WeChat.exe',
        4003: 'C:\\Program Files\\Code\\Code.exe',
      },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    let resolveRound1Capture!: (value: WindowsCapturedOverlayTarget | null) => void;
    mocks.windowsCaptureTarget.mockImplementationOnce(
      () => new Promise<WindowsCapturedOverlayTarget | null>((resolve) => {
        resolveRound1Capture = resolve;
      }),
    );

    await startWindowsDictationOverlay();
    desktop.setForegroundWindowHwnd(2002n);

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const round1PastePromise = mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'round 1 text' });
    await flushMicrotasks();

    desktop.setForegroundWindowHwnd(3003n);
    mocks.windowsListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    const round2Overlay = mocks.createdOverlayWindows[mocks.createdOverlayWindows.length - 1]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: round2Overlay.webContents });
    await flushMicrotasks();
    expect(globalModule.getGlobalOverlayPasteTarget()).toMatchObject({
      hwnd: '3003',
      pid: 4003,
      processName: 'Code',
    });

    resolveRound1Capture({
      target: { hwnd: '1001', pid: 4001, processName: 'notepad', bundleId: 'notepad' },
      context: null,
      frame: null,
    });
    const round1Result = await round1PastePromise;

    expect(desktop.setForegroundCalls).toContain(1001n);
    expect(desktop.pastedToHwnds).toEqual([]);
    expect(round1Result).toMatchObject({ ok: false, errorCode: 'unavailable' });
    expect(globalModule.getGlobalOverlayPasteTarget()).toMatchObject({
      hwnd: '3003',
      pid: 4003,
      processName: 'Code',
    });

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const round2Result = await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'round 2 text' });
    expect(round2Result).toEqual({ ok: true });
    expect(desktop.pastedToHwnds).toEqual([3003n]);
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();
  });

  it('preserves pending tap suppression when recreating the Windows overlay after a successful paste', async () => {
    setPlatform('win32');
    const desktop = createFakeWin32Desktop({
      foregroundHwnd: 1001n,
      canRestoreForeground: true,
      windowPids: { '1001': 4001 },
      imagePaths: { 4001: 'C:\\Windows\\System32\\notepad.exe' },
    });
    await bindWindowsClientToFakeDesktop(desktop);

    const { overlay: firstOverlay } = await startWindowsDictationOverlay();
    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    expect(await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'first run' })).toEqual({ ok: true });

    mocks.windowsListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    expect(firstOverlay.destroy).toHaveBeenCalledTimes(1);
    const secondOverlay = mocks.createdOverlayWindows[mocks.createdOverlayWindows.length - 1]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: secondOverlay.webContents });
    await new Promise((resolve) => setImmediate(resolve));
    expect(secondOverlay.isVisible()).toBe(true);
    expect(secondOverlay.webContents.send).toHaveBeenCalledWith('voice-input:global-overlay-command', { type: 'start' });

    secondOverlay.webContents.send.mockClear();
    mocks.windowsListenerOptions.onTrigger?.('tap');
    expect(secondOverlay.webContents.send).not.toHaveBeenCalledWith('voice-input:global-overlay-command', { type: 'submit' });
  });

  it('keeps macOS warm-overlay hiding and Linux X11/Wayland target resolution unchanged', async () => {
    setPlatform('darwin');
    mocks.execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(null, 'Notes\n');
    });
    await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, { code: 'AltRight', key: 'Alt', modifiers: [] });
    mocks.macListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    const macOverlay = mocks.createdOverlayWindows[0]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: macOverlay.webContents });
    await flushMicrotasks();

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    expect(macOverlay.destroy).not.toHaveBeenCalled();
    expect(globalModule.getGlobalOverlayPasteTarget()).toMatchObject({ processName: 'Notes' });

    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, {});
    expect(macOverlay.destroy).not.toHaveBeenCalled();
    expect(globalModule.getGlobalOverlayPasteTarget()).toBeNull();

    resetGlobalVoiceState();
    setPlatform('linux');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', '');
    mocks.linuxX11CaptureTarget.mockResolvedValueOnce({
      target: { processName: 'gedit', bundleId: 'gedit', pid: 5005, xid: '9001' },
      frame: null,
    });
    mocks.linuxX11PasteVerified.mockResolvedValueOnce({
      ok: true,
      outcome: 'command_issued',
      commandIssued: true,
      currentProcessName: 'gedit',
    });

    await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, { code: 'F13', key: 'F13', modifiers: [] });
    mocks.linuxX11ListenerOptions.onTrigger?.('start');
    await flushMicrotasks();
    const x11Overlay = mocks.createdOverlayWindows[0]!;
    mocks.onHandlers.get('voice-input:global-overlay-ready')?.({ sender: x11Overlay.webContents });
    await flushMicrotasks();
    await mocks.handlers.get('voice-input:global-overlay-close')?.({}, { preservePasteTarget: true });
    const x11PasteResult = await mocks.handlers.get('voice-input:global-paste')?.({}, { text: 'linux x11 text' });
    expect(x11PasteResult).toEqual({ ok: true });
    expect(mocks.linuxX11PasteVerified).toHaveBeenCalledWith(
      expect.objectContaining({ xid: '9001', pid: 5005 }),
    );

    resetGlobalVoiceState();
    setPlatform('linux');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', '');
    vi.stubEnv('DISPLAY', '');

    const restoreResult = await mocks.handlers.get('voice-input:global-restore-target-focus')?.({});
    expect(restoreResult).toMatchObject({ ok: false, errorCode: 'unavailable' });
    expect(mocks.linuxX11RestoreFocus).not.toHaveBeenCalled();
  });
});
