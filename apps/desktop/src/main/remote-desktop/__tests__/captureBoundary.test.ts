import type { RemoteDesktopDisplay } from '@cindy/device-link';
import { app } from 'electron';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_AUDIO_RETRY_MS,
  DESKTOP_LOCAL,
  type DesktopHostCommand,
} from '../../../shared/remoteDesktop';

vi.hoisted(() => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', getSystemVersion: () => '26.0' });
});

vi.mock('../../app-icon.js', () => ({ restoreDockIconAfterShow: vi.fn() }));

const h = vi.hoisted(() => ({
  wayland: false,
  hyprland: false,
  gnomeSession: false,
  gnomeReady: false,
  kdeReady: false,
  kdeAuthorized: false,
  authorizeKde: vi.fn(),
  resetKde: vi.fn(),
  kdeStreamRelease: vi.fn(),
  openKdeStream: vi.fn(),
  kdeUserStopped: undefined as (() => void) | undefined,
  kdeMonitor: vi.fn(),
  x11Clipboard: false,
  clipboardCanClear: true,
  x11Capture: false,
  x11CaptureDisplay: vi.fn((_display: string): { output: string; scale: number } | null => ({
    output: 'x11:0,0,1920,1080',
    scale: 1,
  })),
  useRealX11CaptureResolve: false,
  x11LocalOnly: false,
  x11PrivacyInput: false,
  gnomeClipboard: false,
  stopGnomeClipboard: vi.fn(),
  linuxInput: false,
  linuxAudio: false,
  supportsLinuxAudio: vi.fn(),
  probeRawOutputArgs: vi.fn(async () => [] as string[]),
  unlocked: vi.fn(async () => true),
  logindUnlocked: vi.fn(async () => true),
  graphicalSession: false as boolean | 'unavailable' | 'throw',
  idleState: 'active' as 'active' | 'idle' | 'locked' | 'unknown',
  powerHandlers: new Map<string, () => void>(),
  audioRead: vi.fn(() => new Uint8Array(8)),
  audioStart: vi.fn(),
  audioStop: vi.fn(),
  hyprlandFrame: vi.fn(async () => 'anBlZw=='),
  hyprlandStop: vi.fn(),
  handlers: new Map<string, any>(),
  screenHandlers: new Map<string, any>(),
  geometryMatches: vi.fn(() => true),
  windows: [] as any[],
  deps: null as any,
  permissionDeps: null as any,
  daemonBridge: vi.fn(),
  screenPermission: 'granted',
  lease: 'lease',
  activeLeases: new Set<string>(),
  background: false,
  ready: false,
  source: null as null | Promise<any[]>,
  owner: null as any,
  gracefulClose: false,
  retiring: new Set<any>(),
  leaseCheck: null as null | (() => void),
  dispose: vi.fn(),
  stop: vi.fn(),
  stopLeaseById: vi.fn(),
  stopAndRestore: vi.fn(async () => {}),
  tick: vi.fn(),
  dismissPermissions: vi.fn(),
  waitForGeometry: vi.fn(async (..._args: any[]) => {}),
  quit: new Map<string, { fn: () => unknown; phase: string }>(),
  releaseControl: vi.fn(),
  inputFailure: null as null | (() => void),
  nativeStop: vi.fn(),
  nativeFrame: vi.fn(async () => 'frame' as string | null),
  deferRestart: vi.fn(),
  setWindow: vi.fn(),
  setExcludedWindows: vi.fn(),
  preparePrivacy: vi.fn(async () => {}),
  getSources: vi.fn(),
  macCaptureServicesReady: vi.fn(async () => true),
  handoff: null as null | { windowId: number; pid: number },
  liveScreenLease: null as null | string,
  input: vi.fn(),
  viewHeartbeat: vi.fn(),
  controllerState: null as null | { peer: string; controlling: boolean },
  privacyFailed: vi.fn(async (_terminate: boolean) => {}),
  stopPrivacyByUser: vi.fn(async () => {}),
  controllerRequest: vi.fn(async (..._args: any[]): Promise<unknown> => ({})),
  hostInput: vi.fn(),
  startInput: vi.fn(async () => {}),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  windowsSupport: vi.fn(async (): Promise<any> =>
    process.platform === 'win32' ? 'ready' : undefined,
  ),
  lockState: vi.fn(async (): Promise<'locked' | 'unlocked' | 'unavailable'> => 'unlocked'),
  lockDesktopScreen: vi.fn(async () => {}),
  awayEnabled: false,
  linuxPrivacyAvailable: false,
  coverRemoteDesktopExit: vi.fn(async () => {}),
  coverDesktopLockFailure: vi.fn(async () => {}),
  iceConfig: vi.fn(async (): Promise<any[]> => [
    { urls: ['turn:relay.example.test:3478'], username: 'temporary', credential: 'test-only' },
  ]),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: h.logInfo,
    debug: h.logDebug,
    warn: h.logWarn,
    error: h.logError,
  }),
}));
vi.mock('../waylandCapture', async (original) => ({
  ...(await original<typeof import('../waylandCapture')>()),
  isWaylandDesktop: () => h.wayland,
}));
vi.mock('../linuxInput', async (original) => ({
  ...(await original<typeof import('../linuxInput')>()),
  readLinuxDesktopInputSupport: async () => h.linuxInput,
  isX11Desktop: () => process.platform === 'linux' && !h.wayland,
}));
vi.mock('../linuxDesktop', () => ({
  supportsLinuxDisplay: () => h.hyprland,
  supportsLinuxLock: () => false,
  waitForLinuxDisplay: vi.fn(),
  linuxMonitors: async () => [
    { name: 'eDP-2', width: 2560, height: 1600, scale: 1.6, transform: 0 },
  ],
  linuxMonitor: vi.fn(),
  linuxDisplay: () => ({ id: 'hyprland:eDP-2', name: 'eDP-2', width: 1600, height: 1000 }),
}));
vi.mock('../linuxCapture', () => ({
  readLinuxCursorSupport: async () => false,
  readLinuxX11CaptureSupport: async () => h.x11Capture,
  readLinuxX11LocalOnlySupport: async () => h.x11LocalOnly,
  resolveLinuxCaptureBinary: async () => '/missing/capture',
}));
vi.mock('../linuxSessionLock', () => ({
  isLinuxDesktopUnlocked: h.unlocked,
  isLogindSessionUnlocked: h.logindUnlocked,
  resolveLinuxGraphicalSession: async () => {
    if (h.graphicalSession === 'throw') throw new Error('logind failed');
    return h.graphicalSession === 'unavailable'
      ? { kind: 'unavailable' }
      : h.graphicalSession
        ? { kind: 'session', id: '2' }
        : { kind: 'none' };
  },
}));
vi.mock('../privacyInput', async (original) => ({
  ...(await original<typeof import('../privacyInput')>()),
  readLinuxX11PrivacyInputSupport: async () => h.x11PrivacyInput,
}));
vi.mock('../linuxAudio', () => ({
  probeRawOutputArgs: h.probeRawOutputArgs,
  supportsLinuxAudio: () => h.supportsLinuxAudio(),
  LinuxDesktopAudio: class {
    start = h.audioStart;
    stop = h.audioStop;
    read = h.audioRead;
  },
}));
vi.mock('../linuxMute', () => ({
  supportsLinuxMute: () => false,
  LinuxDesktopMute: class {
    async set() {}
  },
}));
vi.mock('../hyprlandCapture', () => ({
  supportsHyprlandCapture: () => h.hyprland,
  HyprlandCapture: class {
    frame = h.hyprlandFrame;
    stop = h.hyprlandStop;
  },
}));
vi.mock('../../lifecycle', () => ({
  onQuit: (name: string, fn: () => unknown, phase = 'sync') => h.quit.set(name, { fn, phase }),
}));
vi.mock('../../device-link/deviceLinkApi.desktop.js', () => ({
  deviceLinkApiFetch: vi.fn(async (_path: string) => ({
    iceServers: await h.iceConfig(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })),
}));
vi.mock('../viewerDisplay', () => ({
  viewerDisplaySupported: vi.fn(async () => false),
  viewerDisplayDeps: { createViewerDisplay: vi.fn() },
  waitForDisplayRestore: h.waitForGeometry,
}));
vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => '/tmp/cindy-test', getFileIcon: vi.fn(), commandLine: { getSwitchValue: () => '' } },
  powerMonitor: {
    on: (name: string, fn: () => void) => h.powerHandlers.set(name, fn),
    removeListener: (name: string, fn: () => void) => {
      if (h.powerHandlers.get(name) === fn) h.powerHandlers.delete(name);
    },
    getSystemIdleState: () => h.idleState,
  },
  shell: {},
  nativeImage: {},
  screen: {
    on: (name: string, handler: any) => h.screenHandlers.set(name, handler),
    getAllDisplays: () => [
      { id: 1, label: 'DP-1', scaleFactor: 1, size: { width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    ],
    getPrimaryDisplay: () => ({ id: 1 }),
  },
  systemPreferences: { getMediaAccessStatus: () => h.screenPermission },
  desktopCapturer: {
    getSources: (options: unknown) => {
      h.getSources(options);
      return h.source ?? Promise.resolve([{ id: 'screen:1', display_id: '1' }]);
    },
  },
  ipcMain: { handle: (key: string, value: any) => h.handlers.set(key, value) },
  powerSaveBlocker: { start: () => 1, stop: vi.fn() },
  session: { defaultSession: {} },
}));
vi.mock('../capturePermissions', () => ({ denyAppDesktopCapture: vi.fn() }));
vi.mock('../captureWindow', () => ({
  DesktopCaptureWindow: class {
    private ownWin: any = null;
    constructor(private readonly failedCallback: () => void = () => {}) {}
    get contents() {
      return this.ownWin;
    }
    assertSender(e: any) {
      if (!this.ownWin || e.sender !== this.ownWin || e.senderFrame !== this.ownWin.mainFrame)
        throw new Error('PERMISSION_DENIED');
    }
    retiringSender(e: any) {
      return h.retiring.has(e.sender) && e.senderFrame === e.sender.mainFrame && !e.sender.dead;
    }
    registered(e: any) {
      this.assertSender(e);
      this.ownWin.ready();
    }
    start() {
      const win = {
        mainFrame: {},
        isDestroyed: () => win.dead,
        dead: false,
        send: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        session: { setDisplayMediaRequestHandler: vi.fn() },
        ready: () => {},
        cancel: () => {},
        fail: () => {
          if (this.ownWin !== win) return;
          this.dispose();
          this.failedCallback();
        },
      };
      h.windows.push(win);
      this.ownWin = win;
      h.owner = win;
      return new Promise<void>((resolve, reject) => {
        win.ready = resolve;
        win.cancel = () => reject(new Error('DESKTOP_VIDEO_STOPPED'));
      });
    }
    dispose(beforeDestroy?: (contents: any, destroy: () => void) => void) {
      h.dispose(beforeDestroy);
      const owner = this.ownWin;
      this.ownWin = null;
      if (h.owner === owner) h.owner = null;
      if (owner && beforeDestroy && h.gracefulClose) {
        h.retiring.add(owner);
        owner.cancel();
        beforeDestroy(owner, () => {
          h.retiring.delete(owner);
          owner.dead = true;
        });
        return;
      }
      if (owner) {
        owner.dead = true;
        owner.cancel();
      }
    }
  },
}));
vi.mock('node:os', async (original) => {
  const os = await original<typeof import('node:os')>();
  return { ...os, release: () => process.platform === 'win32' ? '10.0.26300' : os.release() };
});
vi.mock('../controller', () => ({
  RemoteDesktopController: class {
    constructor(deps: any) {
      h.deps = deps;
    }
    get state() {
      return h.controllerState;
    }
    request = h.controllerRequest;
    privacyFailed = h.privacyFailed;
    stopPrivacyByUser = h.stopPrivacyByUser;
    displayId = '1';
    changingDisplay = false;
    displayGeometryMatches = h.geometryMatches;
    get activeLeases() {
      return h.activeLeases.size > 0 ? Array.from(h.activeLeases) : [h.lease];
    }
    hasLease(value: string) {
      h.leaseCheck?.();
      return h.activeLeases.size > 0 ? h.activeLeases.has(value) : value === h.lease;
    }
    handoffWindow(value: string) {
      return value === h.lease ? h.handoff : null;
    }
    liveScreen(value: string) {
      return value === h.liveScreenLease ? { plugin: 'sim', id: 'UDID-1' } : null;
    }
    isBackgroundViewing(value: string) {
      return value === h.lease && h.background;
    }
    stop() {
      h.stop();
      h.activeLeases.clear();
      h.deps.stopVideo();
    }
    stopLeaseById(lease: string, reason?: string) {
      h.stopLeaseById(lease, reason);
      if (h.activeLeases.size === 0) {
        if (lease === h.lease) this.stop();
        return;
      }
      if (!h.activeLeases.has(lease)) return;
      if (h.activeLeases.size <= 1) {
        this.stop();
        return;
      }
      h.activeLeases.delete(lease);
      h.deps.stopVideo(lease);
    }
    stopByUser() {
      this.stop();
    }
    stopAndRestore = h.stopAndRestore;
    releaseControl(recoverInput = false) {
      h.releaseControl(recoverInput);
    }
    tick = h.tick;
    input = h.input;
    viewHeartbeat = h.viewHeartbeat;
  },
}));
vi.mock('../nativeCapture', async (original) => {
  const actual = await original<typeof import('../nativeCapture')>();
  return {
    ...actual,
    macCaptureServicesReady: h.macCaptureServicesReady,
    NativeDesktopCapture: class {
      stop = h.nativeStop;
      frame = h.nativeFrame;
      deferRestart = h.deferRestart;
      setWindow = h.setWindow;
      setExcludedWindows = h.setExcludedWindows;
      preparePrivacy = h.preparePrivacy;
    },
    x11CaptureDisplay: (display: string) => h.x11CaptureDisplay(display),
    resolveX11CaptureDisplay: async (display: string) =>
      h.useRealX11CaptureResolve
        ? actual.resolveX11CaptureDisplay(display)
        : h.x11CaptureDisplay(display),
  };
});
vi.mock('../inputHost', () => ({
  isEditableDesktopPoint: vi.fn(async () => false),
  resolveDesktopInputBinary: vi.fn(async () => '/fake/desktop-input'),
  DesktopInputHost: class {
    constructor(onFailure: () => void) {
      h.inputFailure = onFailure;
    }
    windowsEditable = { editableAvailable: async () => false, editableAt: async () => false };
    stop = vi.fn();
    release = vi.fn(async () => {});
    input = h.hostInput;
    start = h.startInput;
  },
  clearSavedWindowsDisplayMode: vi.fn(),
  clearSavedX11DisplayMode: vi.fn(),
  readDesktopDisplayModes: vi.fn(),
  setDesktopDisplayMode: vi.fn(),
  waitForWindowsDisplay: vi.fn(async () => {}),
  windowsDisplayModesAvailable: vi.fn(async () => false),
  windowsPhysicalRectForDisplay: vi.fn((display: {
    bounds: { x: number; y: number; width: number; height: number };
    scaleFactor?: number;
  }) => {
    const scale = display.scaleFactor && display.scaleFactor > 0 ? display.scaleFactor : 1;
    return {
      x: Math.round(display.bounds.x * scale),
      y: Math.round(display.bounds.y * scale),
      width: Math.round(display.bounds.width * scale),
      height: Math.round(display.bounds.height * scale),
    };
  }),
  readDesktopInputPermission: vi.fn(),
  readDesktopLockState: h.lockState,
  lockDesktopScreen: h.lockDesktopScreen,
  requestDesktopInputPermission: vi.fn(),
}));
vi.mock('../awayGuardService', async (original) => {
  const actual = await original<typeof import('../awayGuardService')>();
  const available = () =>
    process.platform === 'darwin' || (process.platform === 'linux' && h.linuxPrivacyAvailable);
  return {
    ...actual,
    supportsRemoteExitPrivacy: () => process.platform === 'darwin',
    privacyScreenAvailable: available,
    privacyScreenEnabled: () => available() && h.awayEnabled,
    coverRemoteDesktopExit: (...args: Parameters<typeof actual.coverRemoteDesktopExit>) =>
      h.coverRemoteDesktopExit(...args),
    coverDesktopLockFailure: (...args: Parameters<typeof actual.coverDesktopLockFailure>) =>
      h.coverDesktopLockFailure(...args),
  };
});
vi.mock('../../remote-daemon-bridge/index.desktop.js', () => ({
  getActiveRemoteDaemonBridge: h.daemonBridge,
}));
vi.mock('../permissions', () => ({
  RemoteDesktopPermissionsService: class {
    constructor(deps: any) {
      h.permissionDeps = deps;
    }
    dismiss = h.dismissPermissions;
    async showIfNeeded() {}
    async read() {
      return {};
    }
  },
}));
vi.mock('../windowsHost', () => ({
  readWindowsDesktopSupport: h.windowsSupport,
  configureWindowsDesktopSupport: vi.fn(),
  openWindowsGpuCapture: vi.fn(),
  prepareWindowsGpuCapture: vi.fn(),
}));
vi.mock('../clipboard', () => ({
  transferDesktopClipboard: vi.fn(),
  transferDesktopClipboardContent: vi.fn(),
  desktopClipboardEmptyIsCleared: () => true,
  desktopClipboardCanClear: () => h.clipboardCanClear,
}));
vi.mock('../linuxX11Clipboard', () => ({
  supportsX11Clipboard: async () => h.x11Clipboard,
}));
vi.mock('../linuxGnomeClipboard', () => ({
  readGnomeClipboardSupport: async () => h.gnomeClipboard,
  stopGnomeClipboard: h.stopGnomeClipboard,
}));
vi.mock('../gnomeDesktop', () => ({
  isGnomeWaylandSession: () => h.gnomeSession,
  gnomeDesktopReady: () => h.gnomeReady,
  readGnomeDesktopSupport: async () => h.gnomeReady,
  gnomeMonitors: async () => [
    { id: 'eDP-1', name: 'Built-in', x: 0, y: 0, width: 1280, height: 800, scale: 1, primary: true },
  ],
  gnomeDisplay: (m: { id: string; name: string; width: number; height: number }) => ({
    id: `gnome:${m.id}`,
    name: m.name,
    width: m.width,
    height: m.height,
  }),
  gnomeMonitor: vi.fn(),
  waitForGnomeDisplay: vi.fn(),
}));
vi.mock('../kdeDesktop', () => ({
  isKdeWaylandSession: () => h.kdeReady,
  kdeDesktopReady: () => h.kdeReady,
  readKdeDesktopSupport: async () => h.kdeReady,
  kdeDesktopAuthorized: () => h.kdeAuthorized,
  authorizeKdeDesktop: h.authorizeKde,
  resetKdeSession: h.resetKde,
  openKdeStream: h.openKdeStream,
  onKdeUserStopped: (notify: () => void) => {
    h.kdeUserStopped = notify;
  },
  kdeMonitors: async () => [
    { id: 'DP-1', name: 'Main', x: 0, y: 0, width: 2560, height: 1440 },
    { id: 'HDMI-A-1', name: 'Side', x: 2560, y: 0, width: 1920, height: 1080 },
  ],
  kdeDisplay: (m: { id: string; name: string; width: number; height: number }) => ({
    id: `kde:${m.id}`,
    name: m.name,
    width: m.width,
    height: m.height,
  }),
  kdeMonitor: h.kdeMonitor,
}));
vi.mock('../../device-link/settings-store.desktop', () => ({
  readDeviceLinkSettings: () => ({}),
  writeDeviceLinkSetting: vi.fn(),
}));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../deepLink', () => ({ getDeepLinkMainWindow: vi.fn() }));
vi.mock('../../computer-permission-guide/request', () => ({
  MAC_ACCESSIBILITY_SETTINGS_URL: '',
  MAC_SCREEN_RECORDING_SETTINGS_URL: '',
}));
import {
  registerRemoteDesktopIpc,
  remoteDesktop,
  requestRemoteDesktop,
  setAwayCaptureExcludedWindows,
  syncControlledOverlay,
} from '../index';
import { deviceLinkApiFetch } from '../../device-link/deviceLinkApi.desktop.js';
import { LinuxPrivacyScreen } from '../linuxPrivacy';
import { PrivacyScreen } from '../privacyScreen';
import { ControlledOverlay } from '../controlledOverlay';
import { isLocalPrivacyScreenActive } from '../privacyScreenPresence';
import {
  LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
  LIVE_SCREEN_LIST_TIMEOUT_SUSPEND_THRESHOLD,
  LiveScreenHost,
} from '../../cindy-brain/liveScreenHost';
import type { InstalledGhost } from '../../../shared/ghost';
import { WindowsSessionPrivacy } from '../../../../../remote-daemon/src/platform/windowsPrivacy.js';
const event = (owner = h.owner) => ({ sender: owner, senderFrame: owner.mainFrame });
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const waitForHostOffer = () => vi.waitFor(() => {
  expect(h.owner.send).toHaveBeenCalledWith(DESKTOP_LOCAL.COMMAND, expect.objectContaining({ op: 'offer' }));
});
const offer = () =>
  h.deps.offer({ lease: h.lease, display: { id: '1' } }, 'sdp', undefined, false, 'attempt');
beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', getSystemVersion: () => '26.0' });
  vi.useFakeTimers();
  h.awayEnabled = false;
  h.linuxPrivacyAvailable = false;
  h.wayland = false;
  h.background = false;
  h.hyprland = false;
  h.gnomeSession = false;
  h.gnomeReady = false;
  h.kdeReady = false;
  h.kdeAuthorized = false;
  h.authorizeKde.mockReset().mockResolvedValue(true);
  h.resetKde.mockReset();
  h.kdeStreamRelease.mockReset();
  h.openKdeStream.mockReset().mockResolvedValue({
    source: 'portal:40:51',
    scale: 1,
    release: h.kdeStreamRelease,
  });
  h.kdeMonitor.mockReset();
  h.x11Clipboard = false;
  h.x11Capture = false;
  h.x11CaptureDisplay
    .mockReset()
    .mockImplementation(() => ({ output: 'x11:0,0,1920,1080', scale: 1 }));
  h.useRealX11CaptureResolve = false;
  h.x11LocalOnly = false;
  h.x11PrivacyInput = false;
  h.gnomeClipboard = false;
  h.stopGnomeClipboard.mockReset();
  h.linuxInput = false;
  h.linuxAudio = false;
  h.supportsLinuxAudio.mockReset().mockImplementation(() => h.linuxAudio);
  h.probeRawOutputArgs.mockReset().mockResolvedValue([]);
  h.unlocked.mockReset().mockResolvedValue(true);
  h.logindUnlocked.mockReset().mockResolvedValue(true);
  h.graphicalSession = false;
  h.idleState = 'active';
  h.audioRead.mockClear();
  h.audioStart.mockClear();
  h.audioStop.mockClear();
  h.hyprlandFrame.mockClear();
  h.hyprlandStop.mockClear();
  h.handlers.clear();
  h.screenHandlers.clear();
  h.geometryMatches.mockReset().mockReturnValue(true);
  h.windows.length = 0;
  h.source = null;
  h.lease = 'lease';
  h.activeLeases.clear();
  h.gracefulClose = false;
  h.retiring.clear();
  h.leaseCheck = null;
  h.screenPermission = 'granted';
  h.dispose.mockClear();
  h.stop.mockClear();
  h.stopLeaseById.mockClear();
  h.tick.mockClear();
  h.dismissPermissions.mockClear();
  h.releaseControl.mockClear();
  h.nativeStop.mockClear();
  h.nativeFrame.mockReset().mockResolvedValue('frame');
  h.deferRestart.mockClear();
  h.setWindow.mockClear();
  h.setExcludedWindows.mockClear();
  h.preparePrivacy.mockReset().mockResolvedValue(undefined);
  h.getSources.mockClear();
  h.macCaptureServicesReady.mockReset().mockResolvedValue(true);
  h.handoff = null;
  h.liveScreenLease = null;
  h.input.mockReset();
  h.viewHeartbeat.mockClear();
  h.releaseControl.mockClear();
  h.hostInput.mockReset();
  h.logInfo.mockReset();
  h.logDebug.mockReset();
  h.logWarn.mockReset();
  h.logError.mockReset();
  h.windowsSupport.mockReset().mockImplementation(async () =>
    process.platform === 'win32' ? 'ready' : undefined,
  );
  h.lockState.mockReset().mockResolvedValue('unlocked');
  h.iceConfig.mockClear();
  registerRemoteDesktopIpc();
});
afterEach(() => {
  vi.restoreAllMocks();
  h.deps.stopVideo();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['display-added', 'display-removed', 'display-metrics-changed'])(
  'terminates a protected Windows session without a lock on %s', async (event) => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    h.privacyFailed.mockClear();
    vi.spyOn(PrivacyScreen.prototype, 'active', 'get').mockReturnValue(true);
    const extend = vi.spyOn(PrivacyScreen.prototype, 'extend');
    h.screenHandlers.get(event)({}, { id: 1 }, ['bounds']);
    expect(h.privacyFailed).toHaveBeenCalledExactlyOnceWith(true);
    expect(extend).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    await flush();
  },
);

it('binds the Windows mute helper for dictation without an active remote session', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  const { WindowsHostMute } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  const { systemAudioMuteGuard } = await import('../../voice-input/SystemAudioMuteGuard.js');
  const taskbar = await import('../../windowsTaskbarNative.js');
  const fallback = vi.spyOn(taskbar, 'muteSystemOutputAndReadPrevious').mockResolvedValue(false);
  vi.spyOn(taskbar, 'setSystemOutputMuted').mockResolvedValue(undefined);
  let muted = false;
  vi.spyOn(WindowsHostMute.prototype, 'muteState', 'get')
    .mockImplementation(() => muted ? 'requested' : 'idle');
  const set = vi.spyOn(WindowsHostMute.prototype, 'set').mockImplementation(async enabled => {
    muted = enabled;
  });
  const { resolveDesktopInputBinary } = await import('../inputHost');
  vi.mocked(resolveDesktopInputBinary).mockClear();
  await systemAudioMuteGuard.mute(71);
  await systemAudioMuteGuard.restore(71);
  expect(resolveDesktopInputBinary).toHaveBeenCalledOnce();
  expect(set.mock.calls).toEqual([[true], [false]]);
  expect(fallback).not.toHaveBeenCalled();
});

it('holds one display blocker while active and releases its exact ID on retirement', async () => {
  const { powerSaveBlocker } = await import('electron');
  const start = vi.spyOn(powerSaveBlocker, 'start').mockReturnValue(73);
  const stop = vi.mocked(powerSaveBlocker.stop);
  stop.mockClear();
  h.controllerState = { peer: 'phone', controlling: false };
  try {
    h.deps.changed();
    h.deps.changed();
    expect(start.mock.calls).toEqual([['prevent-display-sleep']]);
    expect(stop).not.toHaveBeenCalled();
  } finally {
    h.controllerState = null;
    h.deps.changed();
  }
  h.deps.changed();
  expect(stop.mock.calls).toEqual([[73]]);
});

it.each([
  [false, false, 0, 0],
  [true, false, 1, 0],
  [true, true, 1, 1],
] as const)(
  'covers added X11 displays under privacy masks (active=%s, cannot cover=%s)',
  async (active, fails, extended, stops) => {
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    vi.spyOn(PrivacyScreen.prototype, 'active', 'get').mockReturnValue(active);
    const extend = vi.spyOn(PrivacyScreen.prototype, 'extend').mockImplementation(async () => {
      if (fails) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    });
    h.screenHandlers.get('display-added')({}, { id: 2 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(extend).toHaveBeenCalledTimes(extended);
    expect(h.stop).toHaveBeenCalledTimes(stops);
  },
);

it('rechecks Mac session masks on unlock and display changes, never on lock or after stop', async () => {
  const active = vi.spyOn(PrivacyScreen.prototype, 'active', 'get').mockReturnValue(true);
  const check = vi.spyOn(PrivacyScreen.prototype, 'recheckCoverage').mockResolvedValue();
  h.powerHandlers.get('lock-screen')!();
  expect(check).not.toHaveBeenCalled();
  h.powerHandlers.get('unlock-screen')!();
  expect(check).toHaveBeenCalledOnce();
  h.screenHandlers.get('display-removed')({}, { id: 2 });
  h.screenHandlers.get('display-added')({}, { id: 2 });
  h.screenHandlers.get('display-metrics-changed')({}, { id: 2 }, ['bounds']);
  expect(check).toHaveBeenCalledTimes(4);
  active.mockReturnValue(false);
  h.powerHandlers.get('unlock-screen')!();
  h.screenHandlers.get('display-added')({}, { id: 2 });
  await flush();
  expect(check).toHaveBeenCalledTimes(4);
  expect(h.stop).not.toHaveBeenCalled();
});

it('stops only the removed Mac display and rechecks privacy for the surviving control lease', () => {
  const stopDisplay = vi.fn();
  const check = vi.spyOn(PrivacyScreen.prototype, 'recheckCoverage').mockResolvedValue();
  vi.spyOn(PrivacyScreen.prototype, 'active', 'get').mockReturnValue(true);
  const ids = ['1', '2'];
  Object.assign(remoteDesktop, { displayIds: ids, stopDisplay });
  try {
    h.screenHandlers.get('display-removed')({}, { id: 1 });
    expect(stopDisplay).toHaveBeenCalledExactlyOnceWith('1', 'display-changed');
    expect(check).toHaveBeenCalledOnce();
    expect(h.stop).not.toHaveBeenCalled();
    ids.shift();
    h.screenHandlers.get('display-removed')({}, { id: 2 });
    expect(check).toHaveBeenCalledOnce();
  } finally {
    Reflect.deleteProperty(remoteDesktop, 'displayIds');
    Reflect.deleteProperty(remoteDesktop, 'stopDisplay');
  }
});

it('routes failed Mac display recovery through privacy failure protection', async () => {
  h.privacyFailed.mockClear();
  vi.spyOn(PrivacyScreen.prototype, 'active', 'get').mockReturnValue(true);
  vi.spyOn(PrivacyScreen.prototype, 'extend').mockRejectedValue(new Error('DESKTOP_DISPLAY_BUSY'));
  h.screenHandlers.get('display-added')({}, { id: 2 });
  await flush();
  expect(h.privacyFailed).toHaveBeenCalledExactlyOnceWith(false);
  expect(h.logWarn).toHaveBeenCalledExactlyOnceWith('Mac privacy mask recovery failed', {
    code: 'DESKTOP_DISPLAY_BUSY',
  });
  expect(h.stop).not.toHaveBeenCalled();
});

it.each(['resolution', 'restoreResolution'])(
  'waits for native completion and projection on %s',
  async (method) => {
    const { setDesktopDisplayMode } = await import('../inputHost');
    let nativeDone!: () => void;
    let projected!: () => void;
    vi.mocked(setDesktopDisplayMode).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        nativeDone = resolve;
      });
    });
    h.waitForGeometry.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        projected = resolve;
      });
    });
    const beforeChange = vi.fn();
    const settled = vi.fn();
    const expected = { width: 1920, height: 1080 };
    const pending = h.deps[method]('1', '1', beforeChange, expected).then(settled);
    expect(projected).toBeUndefined();
    nativeDone();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    if (method === 'resolution') {
      expect(h.waitForGeometry).toHaveBeenLastCalledWith(
        '1',
        expected,
        beforeChange,
        expect.any(Function),
      );
      const present = h.waitForGeometry.mock.lastCall![3];
      expect(present([])).toBe(false);
      expect(present([{ id: 1 }])).toBe(true);
    } else expect(h.waitForGeometry).toHaveBeenLastCalledWith('1', expected, beforeChange);
    expect(settled).not.toHaveBeenCalled();
    projected();
    await pending;
    expect(settled).toHaveBeenCalledOnce();
  },
);

it.each([['scaleFactor'], ['bounds', 'scaleFactor'], ['bounds', 'workArea', 'scaleFactor']])(
  'keeps managed geometry after late display metrics %j',
  (...metrics) => {
    h.screenHandlers.get('display-metrics-changed')(
      {},
      { id: 1, size: { width: 1920, height: 1080 } },
      metrics,
    );
    expect(h.geometryMatches).toHaveBeenCalledWith('1', 1920, 1080);
    expect(h.stop).not.toHaveBeenCalled();
  },
);

it.each([
  [true, ['rotation']],
  [true, ['scaleFactor', 'rotation']],
  [false, ['scaleFactor']],
  [false, ['bounds', 'scaleFactor']],
])('stops on rotation or unmatched geometry (%s, %j)', (matches, metrics) => {
  h.geometryMatches.mockReturnValue(matches);
  h.screenHandlers.get('display-metrics-changed')(
    {},
    { id: 1, size: { width: 1920, height: 1080 } },
    metrics,
  );
  expect(h.stop).toHaveBeenCalledOnce();
});

it('stops the remote desktop and releases its power subscriptions during synchronous quit', () => {
  const cleanup = h.quit.get('remote-desktop-stop')!;
  expect(cleanup.phase).toBe('sync');
  expect(h.powerHandlers.has('lock-screen')).toBe(true);
  expect(h.powerHandlers.has('unlock-screen')).toBe(true);
  vi.advanceTimersByTime(1000);
  expect(h.tick).toHaveBeenCalledOnce();

  cleanup.fn();

  expect(h.stop).toHaveBeenCalledOnce();
  expect(h.dismissPermissions).toHaveBeenCalledOnce();
  expect(h.powerHandlers.has('lock-screen')).toBe(false);
  expect(h.powerHandlers.has('unlock-screen')).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(h.tick).toHaveBeenCalledOnce();
});

it('joins resolution restoration through the shared asynchronous quit phase', async () => {
  const cleanup = h.quit.get('remote-desktop-restore')!;
  expect(cleanup.phase).toBe('async');
  let finish!: () => void;
  const restoration = new Promise<void>((resolve) => { finish = resolve; });
  h.stopAndRestore.mockReturnValueOnce(restoration);
  expect(cleanup.fn()).toBe(restoration);
  finish();
  await restoration;
});

it.each(['screenRecording', 'accessibility'])('opens system settings for missing service access even with main app access (%s)', async permission => {
  const desktopPermissions = vi.fn().mockResolvedValue({ capture: false, control: false });
  h.daemonBridge.mockReturnValueOnce({ isDesktopStandby: true, desktopPermissions });
  h.screenPermission = 'granted';
  h.source = Promise.resolve([]);
  await expect(h.permissionDeps.request(permission, () => true, new AbortController().signal)).resolves.toBe(false);
  expect(desktopPermissions).toHaveBeenCalledOnce();
});

it('points to the stable macOS bundle and never requests main-app access for a granted service permission', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', getSystemVersion: () => '27.3.1' });
  const desktopPermissions = vi.fn().mockResolvedValue({ capture: true, control: false, macSupervisor: true });
  h.daemonBridge.mockReturnValue({ isDesktopStandby: true, desktopPermissions });
  const result = await h.handlers.get(DESKTOP_LOCAL.PERMISSIONS)(event({ mainFrame: {} }));
  expect(result).toMatchObject({
    screenRecording: 'granted', accessibility: 'missing', permissionAppName: 'Cindy Remote Desktop',
    macSystemVersion: '27.3.1',
    appBundlePath: expect.stringMatching(/state[\\/]CindyRemoteDaemon\.app$/),
  });
  await expect(h.permissionDeps.request('screenRecording', () => true, new AbortController().signal)).resolves.toBe(true);
  await expect(h.permissionDeps.request('accessibility', () => true, new AbortController().signal)).resolves.toBe(false);
  desktopPermissions.mockRejectedValue(new Error('disconnected'));
  h.screenPermission = 'granted';
  expect(await h.handlers.get(DESKTOP_LOCAL.PERMISSIONS)(event({ mainFrame: {} }))).toMatchObject({
    screenRecording: 'unknown', accessibility: 'unknown',
  });
});

it('uses the dedicated standby icon even after caching a nonempty file icon for the same bundle', async ({ onTestFinished }) => {
  const profile = await mkdtemp(join(tmpdir(), 'standby-icon-'));
  onTestFinished(() => rm(profile, { recursive: true, force: true }));
  vi.spyOn(app, 'getPath').mockReturnValue(profile);
  const contents = join(profile, 'remote-desktop-service', 'state', 'CindyRemoteDaemon.app', 'Contents');
  const resources = join(contents, 'Resources');
  await mkdir(contents, { recursive: true });
  await writeFile(join(contents, 'Info.plist'), '');
  const fileIcon = 'data:image/png;base64,AAAA';
  vi.mocked(app.getFileIcon).mockResolvedValueOnce({ isEmpty: () => false, toDataURL: () => fileIcon } as Electron.NativeImage);
  const desktopPermissions = vi.fn().mockResolvedValue({ capture: false, control: false, macSupervisor: true });
  const read = () => {
    h.daemonBridge.mockReturnValueOnce({ isDesktopStandby: true, desktopPermissions });
    return h.handlers.get(DESKTOP_LOCAL.PERMISSIONS)(event({ mainFrame: {} }));
  };
  expect(await read()).toMatchObject({ permissionAppIcon: fileIcon });
  await mkdir(resources);
  expect(await read()).toMatchObject({ permissionAppName: 'CindyRemoteDaemon', permissionAppIcon: fileIcon });
  await writeFile(join(resources, 'RemoteDesktop.icns'), '');
  const dedicated = await read();
  expect(dedicated.permissionAppName).toBe('Cindy Remote Desktop');
  expect(dedicated.permissionAppIcon).toBeUndefined();
  expect((await read()).permissionAppIcon).toBeUndefined();
});

it('reports standby daemon permissions as granted on macOS without falling back to main app missing status', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  const desktopPermissions = vi.fn().mockResolvedValue({ capture: true, control: true });
  h.daemonBridge.mockReturnValueOnce({ isDesktopStandby: true, desktopPermissions });
  h.screenPermission = 'denied';
  const result = await h.handlers.get(DESKTOP_LOCAL.PERMISSIONS)(event({ mainFrame: {} }));
  expect(result).toMatchObject({
    screenRecording: 'granted',
    accessibility: 'granted',
    permissionAppName: 'Cindy Remote Desktop',
    separateWindowRetries: [],
  });
});

it('keeps Input Handoff, live screens, permissions, and merged capabilities available when standby daemon is ready', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  const settings = await import('../../device-link/settings-store.desktop');
  vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
    remoteDesktopEnabled: true,
    remoteControlEnabled: true,
    revokedControllers: [],
    keepAwake: false,
    disabledControlDeviceIds: [],
    lastKnownDeviceNames: {},
  });
  const desktopPermissions = vi.fn().mockResolvedValue({ capture: true, control: true });
  const requestDesktop = vi.fn().mockResolvedValue({
    version: 1,
    enabled: true,
    canControl: true,
    platform: 'darwin',
    displays: [{ id: '1', name: 'Main', width: 1920, height: 1080 }],
  });
  h.daemonBridge.mockReturnValue({
    isDesktopStandby: true,
    currentRemoteDesktop: null,
    desktopPermissions,
    requestDesktop,
  });
  h.controllerState = null;
  try {
    await expect(
      requestRemoteDesktop('phone', { op: 'capabilities' }),
    ).resolves.toMatchObject({
      version: 1,
      enabled: true,
      handoffWindow: true,
      liveScreens: true,
    });
    expect(requestDesktop).toHaveBeenCalledWith('phone', { op: 'capabilities' });

    requestDesktop.mockClear();
    h.controllerRequest.mockResolvedValueOnce({ screens: [{ plugin: 'sim', id: 'UDID-1', name: 'iPhone', state: 'running' }] });
    await expect(
      requestRemoteDesktop('phone', { op: 'screens' }),
    ).resolves.toEqual({ screens: [{ plugin: 'sim', id: 'UDID-1', name: 'iPhone', state: 'running' }] });
    expect(requestDesktop).not.toHaveBeenCalled();

    h.controllerRequest.mockResolvedValueOnce({ screenRecording: 'granted', accessibility: 'granted' });
    await expect(
      requestRemoteDesktop('phone', { op: 'permissions', action: 'check' }),
    ).resolves.toEqual({ screenRecording: 'granted', accessibility: 'granted' });
    expect(requestDesktop).not.toHaveBeenCalled();

    h.controllerRequest.mockResolvedValueOnce({ lease: 'embedded-handoff' });
    await expect(
      requestRemoteDesktop('phone', { op: 'start', displayId: '1', handoff: 'handoff-1' }),
    ).resolves.toEqual({ lease: 'embedded-handoff' });
    expect(requestDesktop).not.toHaveBeenCalled();
    expect(h.controllerRequest).toHaveBeenLastCalledWith(
      'phone',
      { op: 'start', displayId: '1', handoff: 'handoff-1' },
      'relay',
    );

    h.controllerRequest.mockResolvedValueOnce({ lease: 'embedded-screen' });
    await expect(
      requestRemoteDesktop('phone', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }),
    ).resolves.toEqual({ lease: 'embedded-screen' });
    expect(requestDesktop).not.toHaveBeenCalled();
    expect(h.controllerRequest).toHaveBeenLastCalledWith(
      'phone',
      { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
  } finally {
    h.daemonBridge.mockReset();
  }
});

it('clears embedded session activity notification when returning to connected standby bridge', async () => {
  const notifyRemoteDesktopSessionChanged = vi.fn();
  registerRemoteDesktopIpc(undefined, {
    name: () => 'Phone',
    revoke: vi.fn(async () => {}),
    notifyRemoteDesktopSessionChanged,
  });
  h.daemonBridge.mockReturnValue({
    isConnected: true,
    isDesktopStandby: true,
    currentRemoteDesktop: null,
  });
  try {
    h.controllerState = { peer: 'phone', controlling: true };
    syncControlledOverlay();
    expect(notifyRemoteDesktopSessionChanged).toHaveBeenLastCalledWith({
      peer: 'phone',
      controlling: true,
    });
    h.controllerState = null;
    syncControlledOverlay();
    expect(notifyRemoteDesktopSessionChanged).toHaveBeenLastCalledWith(null);
  } finally {
    h.daemonBridge.mockReset();
  }
});

it.each(['granted', 'denied'])(
  'bounds a stalled screen permission probe and reports the actual OS state (%s)',
  async (status) => {
    h.source = new Promise(() => {});
    const pending = h.permissionDeps.request(
      'screenRecording',
      () => true,
      new AbortController().signal,
    );
    const rejected = expect(pending).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    h.source = Promise.resolve([]);
    h.screenPermission = status;
    await expect(
      h.permissionDeps.request('screenRecording', () => true, new AbortController().signal),
    ).resolves.toBe(status === 'granted');
    expect(h.stop).not.toHaveBeenCalled();
  },
);

it('drops enumeration timeouts for one relay frame and resumes without stopping the host', async () => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  h.source = new Promise(() => {});
  const pending = h.deps.frame('1', false);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(pending).resolves.toBeNull();
  expect(h.stop).not.toHaveBeenCalled();
  h.source = Promise.resolve([]);
  await expect(h.deps.frame('1', false)).resolves.toBeNull();
  h.source = Promise.reject(new Error('DESKTOP_DISABLED'));
  await expect(h.deps.frame('1', false)).rejects.toThrow('DESKTOP_DISABLED');
});

it.each(['success', 'timeout'])(
  'keeps relay polls out of native preparation and resumes after %s',
  async (outcome) => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    let sourcesReady!: (sources: any[]) => void;
    h.source = new Promise((resolve) => {
      sourcesReady = resolve;
    });
    const pending = offer();
    const settled =
      outcome === 'success'
        ? expect(pending).resolves.toBe('answer')
        : expect(pending).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
    expect(h.nativeStop).toHaveBeenCalled();
    await expect(h.deps.frame('1', true)).resolves.toBeNull();
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await flush();
    await expect(h.deps.frame('1', true)).resolves.toBeNull();
    sourcesReady([{ id: 'screen:1', display_id: '1' }]);
    await flush();
    await expect(h.deps.frame('1', true)).resolves.toBeNull();
    expect(h.nativeFrame).not.toHaveBeenCalled();
    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), 'lease')).resolves.toBe(
      'frame',
    );
    if (outcome === 'success') {
      const id = h.owner.send.mock.calls[0][1].id;
      h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), id, 'answer');
    } else await vi.advanceTimersByTimeAsync(18_000);
    await settled;
    await h.deps.frame('1', true);
    expect(h.nativeFrame).toHaveBeenCalledTimes(2);
  },
);

it.each(['ready', 'sources'])(
  'revocation during %s prevents late capture from reviving the old offer',
  async (phase) => {
    let finish!: (sources: any[]) => void;
    if (phase === 'sources')
      h.source = new Promise((resolve) => {
        finish = resolve;
      });
    const pending = offer();
    const rejected = expect(pending).rejects.toThrow(/DESKTOP_(VIDEO_STOPPED|LEASE_EXPIRED)/);
    const old = h.owner;
    if (phase === 'sources') {
      h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
      await flush();
    }
    h.lease = 'replacement';
    h.deps.stopVideo();
    if (finish) finish([{ id: 'screen:1', display_id: '1' }]);
    old.ready();
    await rejected;
    expect(old.dead).toBe(true);
    expect(old.send).not.toHaveBeenCalled();
    expect(h.owner).toBeNull();
  },
);

it('denies main/child-frame capture IPC and forces disposal on offer timeout', async () => {
  const pending = offer();
  const rejected = expect(pending).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  const owner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  for (const key of [
    DESKTOP_LOCAL.REGISTER,
    DESKTOP_LOCAL.REPLY,
    DESKTOP_LOCAL.INPUT,
    DESKTOP_LOCAL.VIEW_HEARTBEAT,
    DESKTOP_LOCAL.DIAGNOSTIC,
    DESKTOP_LOCAL.CAPTURE_STOP,
  ]) {
    for (const caller of [event({ mainFrame: {} }), { sender: owner, senderFrame: {} }])
      expect(() => h.handlers.get(key)(caller, 'lease')).toThrow('PERMISSION_DENIED');
  }
  await expect(
    h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event({ mainFrame: {} }), 'lease'),
  ).rejects.toThrow('PERMISSION_DENIED');
  expect(owner.send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(18_000);
  await rejected;
  expect(owner.dead).toBe(true);
  expect(h.nativeStop).toHaveBeenCalled();
});

it('drops view-only input without breaking heartbeats, but still rejects invalid or revoked input', async () => {
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'answer');
  await pending;
  const input = h.handlers.get(DESKTOP_LOCAL.INPUT);
  h.input.mockImplementation(() => {
    throw new Error('DESKTOP_VIEW_ONLY');
  });
  expect(() => input(event(), 'lease', 1, [{ type: 'release' }])).not.toThrow();
  h.handlers.get(DESKTOP_LOCAL.VIEW_HEARTBEAT)(event(), 'lease');
  expect(h.viewHeartbeat).toHaveBeenCalledWith('lease');
  expect(h.owner.dead).toBe(false);
  expect(() => input(event(), 'old-lease', 2, [])).toThrow('PERMISSION_DENIED');
  for (const reason of [
    'DESKTOP_STOPPED',
    'DESKTOP_LEASE_EXPIRED',
    'INVALID_REQUEST',
    'DESKTOP_INPUT_UNAVAILABLE',
  ]) {
    h.input.mockImplementation(() => {
      throw new Error(reason);
    });
    expect(() => input(event(), 'lease', 2, [])).toThrow('PERMISSION_DENIED');
  }
});

it('turns an input-helper failure into a control release instead of a session stop', async () => {
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'answer');
  await pending;
  expect(h.inputFailure).toBeTypeOf('function');
  h.inputFailure?.();
  expect(h.releaseControl).toHaveBeenCalledTimes(1);
  expect(h.releaseControl).toHaveBeenLastCalledWith(true);
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.owner.dead).toBe(false);
});

it('releases control when the input host refuses a batch before injecting it', () => {
  h.hostInput.mockImplementationOnce(() => {
    throw new Error('DESKTOP_INPUT_UNAVAILABLE');
  });
  expect(() => h.deps.input([{ kind: 'release' }])).toThrow('DESKTOP_INPUT_UNAVAILABLE');
  expect(h.releaseControl).toHaveBeenCalledTimes(1);
  expect(h.releaseControl).toHaveBeenLastCalledWith(true);
  expect(h.stop).not.toHaveBeenCalled();
});

it.each([true, false])(
  'does not restart a stopped X11 capture after a late display probe (native=%s)',
  async (supported) => {
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    h.x11Capture = supported;
    h.source = Promise.resolve([]);
    const pending = h.deps.frame('1', true, h.lease);
    h.deps.stopVideo();
    await expect(pending).resolves.toBeNull();
    expect(h.nativeFrame).not.toHaveBeenCalled();
    expect(h.getSources).not.toHaveBeenCalled();
  },
);

it('does not start a fallback screenshot after the X11 frame lease ends', async () => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  h.x11Capture = true;
  h.source = Promise.resolve([]);
  h.nativeFrame.mockImplementationOnce(async () => {
    h.lease = 'expired';
    return null;
  });
  await expect(h.deps.frame('1', true, h.lease)).resolves.toBeNull();
  expect(h.nativeFrame).toHaveBeenCalledOnce();
  expect(h.getSources).not.toHaveBeenCalled();
});

it('releases only the retiring desktop capture when its ICE retirement times out', async () => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  h.gracefulClose = true;
  const pending = offer();
  const old = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), old.send.mock.calls[0][1].id, 'answer');
  await pending;
  h.nativeStop.mockClear();
  const closing = h.deps.ice({
    op: 'ice',
    lease: h.lease,
    attemptId: 'attempt',
    retire: true,
    after: 0,
    candidates: [],
  });
  const rejected = expect(closing).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  await vi.advanceTimersByTimeAsync(4000);
  await rejected;
  expect(h.nativeStop).toHaveBeenCalledOnce();
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.owner).toBeNull();
  expect(old.dead).toBe(false);
  const next = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'new-answer');
  await expect(next).resolves.toBe('new-answer');
  await vi.advanceTimersByTimeAsync(250);
  expect(old.dead).toBe(true);
  expect(h.owner.dead).toBe(false);
});

it('retains the capture owner on ICE timeout and rejects old-owner replies after replacement', async () => {
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const old = h.owner;
  const id = old.send.mock.calls[0][1].id;
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), id, 'answer');
  await expect(pending).resolves.toBe('answer');
  const ice = h.deps.ice({
    op: 'ice',
    lease: 'lease',
    attemptId: 'attempt',
    after: 0,
    candidates: [],
  });
  const rejected = expect(ice).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  await vi.advanceTimersByTimeAsync(4000);
  await rejected;
  expect(old.dead).toBe(false);
  const next = offer();
  const nextRejected = expect(next).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  expect(old.dead).toBe(true);
  expect(() => h.handlers.get(DESKTOP_LOCAL.REPLY)(event(old), id, 'late answer')).toThrow(
    'PERMISSION_DENIED',
  );
  expect(h.owner.dead).toBe(false);
  h.deps.stopVideo();
  await nextRejected;
});

it('passes freshly fetched ICE credentials only to the active capture owner', async () => {
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const command = h.owner.send.mock.calls[0][1];
  expect(command.iceServers).toEqual(await h.iceConfig());
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
});

it('hands the active capture window only the named group and retires its peer before acknowledging', async () => {
  const iceServers = [0, 1, 2, 3].map((node) => ({
    urls: [`turns:node${node}.example.test:5349?transport=tcp`],
    username: 'temporary', credential: 'test-only',
  }));
  vi.mocked(deviceLinkApiFetch).mockResolvedValueOnce({
    iceServers, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    iceServerGroups: [{ region: 'east', indexes: [0, 1] }, { region: 'west', indexes: [2, 3] }],
  });
  const pending = h.deps.offer({ lease: h.lease, display: { id: '1' } }, 'sdp', undefined, false, 'attempt', {
    peerDeviceId: 'phone+/=', region: 'west',
  });
  const owner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const offer = owner.send.mock.lastCall[1];
  expect(offer.iceServers).toEqual(iceServers.slice(2));
  expect(deviceLinkApiFetch).toHaveBeenLastCalledWith('/api/device-link/ice-servers?peerDeviceId=phone%2B%2F%3D', expect.objectContaining({ cache: 'no-store' }));
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offer.id, 'answer');
  await pending;
  const retire = { op: 'ice', lease: h.lease, attemptId: 'attempt', retire: true, after: 0, candidates: [] };
  await expect(h.deps.ice({ ...retire, attemptId: 'old' })).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  const acknowledgement = { attemptId: 'attempt', candidates: [], next: 0, complete: true };
  const wrongAck = h.deps.ice(retire);
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.lastCall[1].id, { ...acknowledgement, attemptId: 'old' });
  await expect(wrongAck).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  expect(owner.dead).toBe(false);
  const closing = h.deps.ice(retire);
  const command = owner.send.mock.lastCall[1];
  expect(command).toMatchObject(retire);
  expect(owner.dead).toBe(false);
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, acknowledgement);
  await expect(closing).resolves.toEqual(acknowledgement);
  expect(owner.dead).toBe(true);
});

it('forwards iceTransportPolicy to capture host and skips ICE API on explicit direct route', async () => {
  const iceServers = [0, 1].map((node) => ({
    urls: [`turns:node${node}.example.test:5349?transport=tcp`],
    username: 'temporary',
    credential: 'test-only',
  }));
  vi.mocked(deviceLinkApiFetch).mockResolvedValueOnce({
    iceServers,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    iceServerGroups: [
      { region: 'sg-accel', indexes: [0], iceTransportPolicy: 'relay' },
      { region: 'hk-backup', indexes: [1] },
    ],
  });
  const relayPending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    false,
    'attempt-relay',
    { peerDeviceId: 'phone', region: 'sg-accel' },
  );
  const owner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const relayCommand = owner.send.mock.lastCall[1];
  expect(relayCommand.iceServers).toEqual([iceServers[0]]);
  expect(relayCommand.iceTransportPolicy).toBe('relay');
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), relayCommand.id, 'answer');
  await relayPending;

  vi.mocked(deviceLinkApiFetch).mockClear();
  const directPending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    false,
    'attempt-direct',
    { peerDeviceId: 'phone', route: 'direct' },
  );
  const directOwner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const directCommand = directOwner.send.mock.lastCall[1];
  expect(deviceLinkApiFetch).not.toHaveBeenCalled();
  expect(directCommand.iceTransportPolicy).toBeUndefined();
  expect(directCommand.iceServers.every((server: { credential?: string }) => !server.credential)).toBe(true);
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), directCommand.id, 'answer');
  await directPending;

  vi.mocked(deviceLinkApiFetch).mockResolvedValueOnce({
    iceServers,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    iceServerGroups: [
      { region: 'sg-accel', indexes: [0], iceTransportPolicy: 'relay' },
      { region: 'hk-backup', indexes: [1] },
    ],
  });
  const relaxedPending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    false,
    'attempt-relaxed',
    { peerDeviceId: 'phone', region: 'sg-accel', route: 'all' },
  );
  const relaxedOwner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const relaxedCommand = relaxedOwner.send.mock.lastCall[1];
  expect(relaxedCommand.iceTransportPolicy).toBeUndefined();
  expect(relaxedCommand.iceServers).toEqual([iceServers[0], ...directCommand.iceServers]);
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), relaxedCommand.id, 'answer');
  await relaxedPending;
});

it('revocation while fetching ICE config prevents a late credential from starting capture', async () => {
  let finish!: (servers: any[]) => void;
  h.iceConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = offer();
  const rejected = expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  const old = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.deps.stopVideo();
  finish([]);
  await rejected;
  expect(old.send).not.toHaveBeenCalled();
});

it('keeps replacement capture and its in-flight ICE exchange when revoked config arrives late', async () => {
  let finish!: (servers: any[]) => void;
  h.iceConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = offer();
  const rejected = expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  const old = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.deps.stopVideo();
  h.lease = 'replacement';
  const next = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  const command = owner.send.mock.calls[0][1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'new-answer');
  await expect(next).resolves.toBe('new-answer');
  const ice = h.deps.ice({
    op: 'ice',
    lease: 'replacement',
    attemptId: 'attempt',
    after: 0,
    candidates: [],
  });
  const exchange = owner.send.mock.calls.at(-1)[1];
  finish([]);
  await rejected;
  expect(old.send).not.toHaveBeenCalled();
  expect(h.owner).toBe(owner);
  expect(owner.dead).toBe(false);
  const reply = { attemptId: 'attempt', candidates: [], next: 0, complete: true };
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), exchange.id, reply);
  await expect(ice).resolves.toEqual(reply);
});
it('routes native input failure to control release rather than capture teardown', () => {
  h.inputFailure?.();
  expect(h.releaseControl).toHaveBeenCalledOnce();
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.dispose).not.toHaveBeenCalled();
});

it('skips Chromium enumeration for native Mac video without weakening the screen permission check', async () => {
  const offer = () => h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    { fps: 60, quality: 'auto', audio: false },
    true,
    'attempt',
  );
  h.screenPermission = 'denied';
  const denied = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(denied).rejects.toThrow('DESKTOP_SCREEN_PERMISSION_REQUIRED');
  h.screenPermission = 'granted';
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls[0][1];
  expect(command).toMatchObject({ nativeCapture: true, cursorOverlay: true });
  expect(command.sourceId).toBeUndefined();
  expect(h.macCaptureServicesReady).not.toHaveBeenCalled();
  expect(h.getSources).not.toHaveBeenCalled();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
});

it('keeps the Mac host off Chromium enumeration when the isolated CoreAudio probe times out', async () => {
  h.macCaptureServicesReady.mockResolvedValueOnce(false);
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    { fps: 60, quality: 'auto', audio: true },
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  expect(h.macCaptureServicesReady).toHaveBeenCalledOnce();
  expect(h.getSources).not.toHaveBeenCalled();
  const command = h.owner.send.mock.calls[0][1];
  expect(command).toMatchObject({ nativeCapture: true, cursorOverlay: true });
  expect(command.sourceId).toBeUndefined();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
});

it('negotiates cursor-free capture on darwin only when requested', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  expect((await h.deps.capabilities()).cursorOverlay).toBe(true);
  for (const overlay of [false, true]) {
    const pending = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      undefined,
      overlay,
      'attempt',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await flush();
    const command = h.owner.send.mock.calls[0][1];
    expect(command.cursorOverlay).toBe(overlay);
    expect(command.nativeCapture).toBe(true);
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
    await pending;
    await h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease);
    expect(h.nativeFrame).toHaveBeenLastCalledWith('1', overlay, undefined);
    await h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease, false);
    expect(h.nativeFrame).toHaveBeenLastCalledWith('1', overlay, undefined, {
      unchanged: true,
      keyframe: false,
    });
    await h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease, true);
    expect(h.nativeFrame).toHaveBeenLastCalledWith('1', overlay, undefined, {
      unchanged: true,
      keyframe: true,
    });
    await h.deps.frame('1', overlay);
    expect(h.nativeFrame).toHaveBeenLastCalledWith('1', overlay, undefined);
  }
  h.powerHandlers.get('unlock-screen')!();
  expect(h.deferRestart).toHaveBeenCalledWith(expect.any(Number));
});

it('requires an explicit Windows opt-in and a successful native probe for protected startup', async () => {
  const env = { ...process.env, CINDY_WINDOWS_PRIVACY_SCREEN: '' };
  vi.stubGlobal('process', { ...process, platform: 'win32', env });
  const settings = await import('../../device-link/settings-store.desktop');
  vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
    remoteDesktopEnabled: true, remoteControlEnabled: true, revokedControllers: [],
    keepAwake: false, disabledControlDeviceIds: [], lastKnownDeviceNames: {},
  });
  const probe = vi.spyOn(WindowsSessionPrivacy.prototype, 'available')
    .mockResolvedValueOnce(false).mockResolvedValue(true);
  expect((await h.deps.capabilities()).privacyScreenOnStart).toBe(false);
  expect(probe).not.toHaveBeenCalled();
  env.CINDY_WINDOWS_PRIVACY_SCREEN = '1';
  expect((await h.deps.capabilities()).privacyScreenOnStart).toBe(false);
  expect((await h.deps.capabilities()).privacyScreenOnStart).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each(['loss', 'local', 'display'] as const)(
  'uses the confirmed native cover for protected Windows sessions and stops on %s', async (reason) => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: { CINDY_WINDOWS_PRIVACY_SCREEN: '1' } });
    h.privacyFailed.mockClear();
    h.stopPrivacyByUser.mockClear();
    const fallback = vi.spyOn(PrivacyScreen.prototype, 'set');
    const stop = vi.spyOn(WindowsSessionPrivacy.prototype, 'stop').mockResolvedValue(undefined);
    let confirm!: () => void;
    let end!: (local: boolean) => void;
    vi.spyOn(WindowsSessionPrivacy.prototype, 'set').mockImplementation(async (_, current, done) => {
      expect(current()).toBe(true);
      end = done;
      await new Promise<void>(resolve => { confirm = resolve; });
    });
    try {
      const start = h.deps.privacyScreen(true, () => true, 'protected-start');
      expect(isLocalPrivacyScreenActive()).toBe(false);
      confirm();
      await start;
      expect(isLocalPrivacyScreenActive()).toBe(true);
      expect(fallback).not.toHaveBeenCalled();
      if (reason === 'display') h.screenHandlers.get('display-added')({}, { id: 2 });
      else end(reason === 'local');
      if (reason === 'local') expect(h.stopPrivacyByUser).toHaveBeenCalledOnce();
      else expect(h.privacyFailed).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      h.deps.stopPrivacyScreen();
    }
    end(false);
    expect(h.privacyFailed).toHaveBeenCalledTimes(reason === 'local' ? 0 : 1);
    expect(stop).toHaveBeenCalledOnce();
    expect(isLocalPrivacyScreenActive()).toBe(false);
  },
);

it('keeps the standby control notice off a confirmed native privacy cover only', () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  const update = vi.spyOn(ControlledOverlay.prototype, 'update').mockImplementation(() => {});
  const active = { peer: 'phone', displayId: '1', controlling: true };
  h.daemonBridge.mockReturnValue({ isConnected: true, currentRemoteDesktop: active });
  try {
    syncControlledOverlay();
    expect(update).toHaveBeenLastCalledWith({ ...active, noticeOnly: true });
    h.daemonBridge.mockReturnValue({ isConnected: true, currentRemoteDesktop: { ...active, privacyActive: true } });
    syncControlledOverlay();
    expect(update).toHaveBeenLastCalledWith(null);
    expect(isLocalPrivacyScreenActive()).toBe(true);
  } finally {
    h.daemonBridge.mockReset();
    syncControlledOverlay();
  }
  expect(isLocalPrivacyScreenActive()).toBe(false);
});

it('prefers Chromium GPU capture on unlocked Windows and restores it after lock-screen fallback', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  const caps = await h.deps.capabilities();
  expect(caps.cursorOverlay).toBe(false);
  expect(caps.liveDisplaySwitch).toBe(false);

  const unlocked = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    { fps: 60, quality: 'auto', audio: true },
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls[0][1];
  expect(command).toMatchObject({
    op: 'offer',
    sourceId: 'screen:1',
    nativeCapture: true,
    cursorOverlay: false,
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await unlocked;

  h.powerHandlers.get('lock-screen')!();
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
    op: 'capture-reset',
    lease: h.lease,
  });
  expect(h.owner.send.mock.calls.at(-1)[1].restoreDisplayCapture).toBeUndefined();

  h.getSources.mockClear();
  h.powerHandlers.get('unlock-screen')!();
  await flush();
  expect(h.deferRestart).not.toHaveBeenCalled();
  expect(h.getSources).toHaveBeenCalledOnce();
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
    op: 'capture-reset',
    lease: h.lease,
    restoreDisplayCapture: true,
    sourceId: 'screen:1',
  });
  const displayMediaHandler =
    h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const granted = vi.fn();
  displayMediaHandler(
    { frame: h.owner.mainFrame, videoRequested: true, audioRequested: true },
    granted,
  );
  expect(granted).toHaveBeenCalledWith({
    video: expect.objectContaining({ id: 'screen:1' }),
    audio: 'loopback',
  });
  const second = vi.fn();
  displayMediaHandler(
    { frame: h.owner.mainFrame, videoRequested: true, audioRequested: false },
    second,
  );
  expect(second).toHaveBeenCalledWith({});

  h.idleState = 'locked';
  h.getSources.mockClear();
  const locked = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    true,
    'attempt-locked',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const lockedCommand = h.owner.send.mock.calls[0][1];
  expect(h.getSources).not.toHaveBeenCalled();
  expect(lockedCommand).toMatchObject({
    op: 'offer',
    nativeCapture: true,
    cursorOverlay: false,
  });
  expect(lockedCommand.sourceId).toBeUndefined();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), lockedCommand.id, 'answer');
  await locked;
});

it.each(['unknown', 'active'] as const)(
  'starts a new locked Windows lease on native capture when Electron reports %s and still lists the display',
  async (idleState) => {
    vi.stubGlobal('process', { ...process, platform: 'win32', env: {} });
    const settings = { fps: 30, quality: 'auto', audio: false } as const;
    const start = async () => {
      const caps = await h.deps.capabilities();
      const pending = h.deps.offer(
        { lease: h.lease, display: { id: '1' } }, 'sdp', settings, caps.cursorOverlay, h.lease,
      );
      h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
      await waitForHostOffer();
      const command = h.owner.send.mock.lastCall[1];
      h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
      await expect(pending).resolves.toBe('answer');
      return command;
    };

    expect(await start()).toMatchObject({ sourceId: 'screen:1', gpuCapture: true });
    h.deps.stopVideo();
    h.powerHandlers.get('lock-screen')!();
    h.idleState = idleState;
    h.lockState.mockResolvedValue('locked');
    h.lease = 'locked-lease';
    const locked = await start();
    expect(locked.nativeCapture).toBe(true);
    expect(locked.sourceId).toBeUndefined();
    expect(locked.gpuCapture).toBeUndefined();
    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease, true)).resolves.toBe('frame');
  },
);

it('holds native video across a display change and resumes it on the new display', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  expect((await h.deps.capabilities()).liveDisplaySwitch).toBe(true);
  expect(h.deps.pauseVideo!()).toBe(false);
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    false,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'answer');
  await pending;
  const owner = h.owner;
  const frame = h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME);
  const reply = h.handlers.get(DESKTOP_LOCAL.REPLY);
  const swap = async (display: RemoteDesktopDisplay, kept: unknown) => {
    const result = h.deps.resumeVideo!(display);
    await flush();
    const command = owner.send.mock.calls.at(-1)[1];
    expect(command).toMatchObject({ op: 'display-swap', lease: h.lease });
    reply(event(), command.id, kept);
    return result;
  };
  expect(h.deps.pauseVideo!()).toBe(true);
  expect(owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'display-hold', lease: h.lease });
  h.nativeFrame.mockClear();
  await expect(frame(event(), h.lease)).resolves.toBeNull();
  expect(h.nativeFrame).not.toHaveBeenCalled();
  h.nativeStop.mockClear();
  await expect(swap({ id: '5', name: 'Viewer', width: 900, height: 1600 }, true)).resolves.toBe(
    true,
  );
  expect(h.owner).toBe(owner);
  expect(owner.dead).toBe(false);
  expect(h.nativeStop).toHaveBeenCalled();
  await frame(event(), h.lease, false);
  expect(h.nativeFrame).toHaveBeenLastCalledWith('5', false, undefined, {
    unchanged: true,
    keyframe: false,
  });
  expect(h.deps.pauseVideo!()).toBe(true);
  await expect(swap({ id: '1', name: 'Main', width: 1920, height: 1080 }, false)).resolves.toBe(
    false,
  );
  h.deps.stopVideo();
  await expect(
    h.deps.resumeVideo!({ id: '1', name: 'Main', width: 1920, height: 1080 }),
  ).resolves.toBe(false);
});

it('does not advertise or select Windows overlays without a ready native service', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  const { readWindowsDesktopSupport } = await import('../windowsHost');
  vi.mocked(readWindowsDesktopSupport)
    .mockResolvedValueOnce('missing')
    .mockResolvedValueOnce('missing');
  expect((await h.deps.capabilities()).cursorOverlay).toBe(false);
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls[0][1];
  expect(command.cursorOverlay).toBe(false);
  expect(command.nativeCapture).toBe(false);
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
});

it('keeps Wayland authorization and relay frames alive across bounded offer retries', async () => {
  h.wayland = true;
  const frame = h.deps.frame('wayland-portal', false, 'lease');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  expect(owner.send.mock.calls[0][1]).toMatchObject({ op: 'prepare', lease: 'lease' });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, null);
  await expect(frame).resolves.toBeNull();
  const offer = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp');
  const rejected = expect(offer).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, 'anBlZw==');
  await flush();
  await vi.advanceTimersByTimeAsync(18_000);
  await rejected;
  expect(owner.dead).toBe(false);
  expect(owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'stop' });
  const fallback = h.deps.frame('wayland-portal', false, 'lease');
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, 'anBlZw==');
  await expect(fallback).resolves.toBe('anBlZw==');
  expect(h.windows).toHaveLength(1);
  expect(
    owner.send.mock.calls.filter(
      ([, command]: [string, DesktopHostCommand]) => command.op === 'prepare',
    ),
  ).toHaveLength(1);
  h.deps.stopVideo();
  expect(owner.dead).toBe(true);
});

it('only grants the system-selected Wayland surface once, and never to a replacement lease', async () => {
  h.wayland = true;
  let select!: (sources: any[]) => void;
  h.source = new Promise((resolve) => {
    select = resolve;
  });
  const frame = h.deps.frame('wayland-portal', false, 'lease');
  const rejected = expect(frame).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  const handler = owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const callback = vi.fn();
  handler({ frame: owner.mainFrame, videoRequested: true, audioRequested: false }, callback);
  expect(callback).not.toHaveBeenCalled();
  const duplicate = vi.fn();
  handler({ frame: owner.mainFrame, videoRequested: true, audioRequested: false }, duplicate);
  expect(duplicate).toHaveBeenCalledWith({});
  h.deps.stopVideo();
  h.lease = 'replacement';
  let selectReplacement!: (sources: any[]) => void;
  h.source = new Promise((resolve) => {
    selectReplacement = resolve;
  });
  const replacementFrame = h.deps.frame('wayland-portal', false, 'replacement');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const replacementOwner = h.owner;
  const replacementHandler =
    replacementOwner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const replacementCallback = vi.fn();
  replacementHandler(
    { frame: replacementOwner.mainFrame, videoRequested: true, audioRequested: false },
    replacementCallback,
  );
  expect(replacementCallback).not.toHaveBeenCalled();
  select([{ id: 'screen:0:0', display_id: '' }]);
  await flush();
  await rejected;
  expect(callback).toHaveBeenCalledExactlyOnceWith({});
  expect(owner.dead).toBe(true);
  const source = { id: 'screen:1:0', display_id: '' };
  selectReplacement([source]);
  await flush();
  expect(replacementCallback).toHaveBeenCalledExactlyOnceWith({ video: source });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), replacementOwner.send.mock.calls.at(-1)[1].id, null);
  await replacementFrame;
});

it('accepts empty PipeWire display IDs only through the authorized portal selection', async () => {
  h.wayland = true;
  const source = { id: 'screen:0:0', display_id: '' };
  h.source = Promise.resolve([source]);
  const frame = h.deps.frame('wayland-portal', false, 'lease');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  const handler = owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const denied = vi.fn();
  handler({ frame: {}, videoRequested: true }, denied);
  expect(denied).toHaveBeenCalledWith({});
  const callback = vi.fn();
  handler({ frame: owner.mainFrame, videoRequested: true, audioRequested: false }, callback);
  await flush();
  expect(callback).toHaveBeenCalledExactlyOnceWith({ video: source });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, null);
  await frame;
});

it('settles a Wayland offer timeout even if its capture owner disappears before peer cleanup', async () => {
  h.wayland = true;
  const pending = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp');
  const rejected = expect(pending).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, 'anBlZw==');
  await flush();
  owner.send.mockImplementation(() => {
    throw new Error('destroyed');
  });
  await vi.advanceTimersByTimeAsync(18_000);
  await rejected;
  expect(owner.dead).toBe(true);
});

it('keeps consent outside the offer timeout and starts video after a late selection', async () => {
  h.wayland = true;
  const lease = { lease: 'lease', display: { id: 'wayland-portal' } };
  const waiting = h.deps.offer(lease, 'sdp');
  const rejected = expect(waiting).rejects.toThrow('DESKTOP_CAPTURE_PENDING');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, null);
  await rejected;
  await vi.advanceTimersByTimeAsync(90_000);
  expect(owner.dead).toBe(false);
  expect(
    owner.send.mock.calls.some(
      ([, command]: [string, DesktopHostCommand]) => command.op === 'offer',
    ),
  ).toBe(false);
  const next = h.deps.offer(lease, 'sdp');
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, 'anBlZw==');
  await flush();
  expect(owner.send.mock.calls.at(-1)[1].op).toBe('offer');
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls.at(-1)[1].id, 'answer');
  await expect(next).resolves.toBe('answer');
  expect(h.windows).toHaveLength(1);
});

it('uses native Hyprland capture for video and relay without opening a portal picker', async () => {
  h.wayland = h.hyprland = true;
  h.source = new Promise(() => {});
  await expect(h.deps.frame('wayland-portal', false, 'lease')).resolves.toBe('anBlZw==');
  expect(h.windows).toHaveLength(0);
  await expect(h.deps.frame('wayland-portal', false, 'wrong')).rejects.toThrow(
    'DESKTOP_LEASE_EXPIRED',
  );
  expect(h.hyprlandFrame).toHaveBeenCalledTimes(1);
  const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp');
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const command = h.owner.send.mock.calls.at(-1)[1];
  expect(command).toMatchObject({
    op: 'offer',
    nativeCapture: true,
    continuousNativeCapture: true,
  });
  expect(() => structuredClone(command)).not.toThrow();
  expect(command.portalCapture).toBeUndefined();
  await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), 'lease')).resolves.toBe(
    'anBlZw==',
  );
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await expect(result).resolves.toBe('answer');
  h.deps.stopVideo();
  expect(h.hyprlandStop).toHaveBeenCalled();
});

it.each(['control', 'heartbeat'] as const)('authorizes channel %s requests exactly like the relay', async (op) => {
  const settings = await import('../../device-link/settings-store.desktop');
  const config = {
    remoteDesktopEnabled: true,
    remoteControlEnabled: true,
    revokedControllers: [] as string[],
  };
  vi.spyOn(settings, 'readDeviceLinkSettings').mockImplementation(() => config as any);
  const { screen } = await import('electron');
  vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
    { id: 1, label: 'Main', size: { width: 1920, height: 1080 } },
  ] as any);
  expect(await h.deps.capabilities()).toMatchObject({ channelRequests: true, signalingContinuity: true });
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'answer');
  await pending;
  h.controllerState = { peer: 'phone', controlling: true };
  h.controllerRequest.mockResolvedValue({ controlling: true });
  const channel = h.handlers.get(DESKTOP_LOCAL.CHANNEL_REQUEST);
  const control = op === 'control'
    ? { op, lease: h.lease, enabled: true }
    : { op, lease: h.lease };
  await expect(channel(event(), h.lease, control)).resolves.toEqual({
    ok: true,
    result: { controlling: true },
  });
  expect(h.controllerRequest).toHaveBeenLastCalledWith('phone', control, 'media');
  const relayed = { ...control, source: 'media' };
  await requestRemoteDesktop('phone', relayed);
  expect(h.controllerRequest).toHaveBeenLastCalledWith('phone', relayed, 'relay');
  h.controllerRequest.mockClear();
  for (const [value, error] of [
    [{ op: 'start', displayId: '1' }, 'INVALID_REQUEST'],
    [{ op: 'offer', lease: h.lease, sdp: 'x' }, 'INVALID_REQUEST'],
    [{ op: 'windowAction', lease: h.lease, action: 'list' }, 'INVALID_REQUEST'],
    [{ ...control, lease: 'other' }, 'INVALID_REQUEST'],
    [{ op: 'nope' }, 'INVALID_LEASE'],
  ] as const)
    await expect(channel(event(), h.lease, value)).resolves.toEqual({ ok: false, error });
  config.revokedControllers = ['phone'];
  await expect(channel(event(), h.lease, control)).resolves.toEqual({
    ok: false,
    error: 'DESKTOP_UNAVAILABLE',
  });
  expect(h.controllerRequest).not.toHaveBeenCalled();
  config.revokedControllers = [];
  h.controllerRequest.mockRejectedValueOnce(new Error('DESKTOP_VIEW_ONLY'));
  await expect(channel(event(), h.lease, control)).resolves.toEqual({
    ok: false,
    error: 'DESKTOP_VIEW_ONLY',
  });
  await expect(channel(event({ mainFrame: {} }), h.lease, control)).rejects.toThrow(
    'PERMISSION_DENIED',
  );
  await expect(channel(event(), 'other', control)).rejects.toThrow('PERMISSION_DENIED');
  h.controllerState = null;
});

it('advertises native Wayland geometry to existing viewers without a 16:9 placeholder', async () => {
  h.wayland = h.hyprland = true;
  const settings = await import('../../device-link/settings-store.desktop');
  const { screen } = await import('electron');
  vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
    remoteDesktopEnabled: true,
    remoteControlEnabled: true,
  } as any);
  vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
    { id: 1, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
  ] as any);
  expect((await h.deps.capabilities()).displays).toEqual([
    { id: 'hyprland:eDP-2', name: 'eDP-2', width: 1600, height: 1000 },
  ]);
});

it.each([true, false])(
  'advertises Linux control only after the native protocol probe succeeds: %s',
  async (supported) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      h.wayland = h.hyprland = true;
      h.linuxInput = supported;
      const settings = await import('../../device-link/settings-store.desktop');
      const { screen } = await import('electron');
      vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
        remoteDesktopEnabled: true,
        remoteControlEnabled: true,
      } as any);
      vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
        { id: 1, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
      ] as any);
      expect((await h.deps.capabilities()).canControl).toBe(supported);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

it.each([false, true])(
  'refuses native input outside the full Hyprland surface: %s',
  async (hyprland) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      h.wayland = true;
      h.hyprland = hyprland;
      h.linuxInput = !hyprland;
      h.startInput.mockClear();
      await expect(h.deps.startInput('wayland-portal')).rejects.toThrow(
        'DESKTOP_INPUT_UNSUPPORTED',
      );
      expect(h.startInput).not.toHaveBeenCalled();
      h.hyprland = h.linuxInput = true;
      await h.deps.startInput('wayland-portal');
      expect(h.startInput).toHaveBeenCalledExactlyOnceWith('wayland-portal');
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

it('binds Linux audio to the exact capture window, opted-in video lease and stop', async () => {
  h.wayland = h.hyprland = h.linuxAudio = true;
  const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp', {
    audio: true,
  });
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const command = h.owner.send.mock.calls.at(-1)[1];
  expect(command.nativeAudio).toBe(true);
  expect(h.audioStart).toHaveBeenCalledOnce();
  const read = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO);
  await expect(read(event(), 'lease')).resolves.toHaveLength(8);
  h.unlocked.mockResolvedValue(false);
  h.audioStop.mockClear();
  await expect(read(event(), 'lease')).rejects.toThrow('PERMISSION_DENIED');
  expect(h.audioStop).toHaveBeenCalledOnce();
  await expect(read(event({ mainFrame: {} }), 'lease')).rejects.toThrow('PERMISSION_DENIED');
  await expect(read(event(), 'old-lease')).rejects.toThrow('PERMISSION_DENIED');
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await result;
  const owner = h.owner;
  h.deps.stopVideo();
  expect(h.audioStop).toHaveBeenCalled();
  await expect(read(event(owner), 'lease')).rejects.toThrow('PERMISSION_DENIED');
  expect(h.audioRead).toHaveBeenCalledOnce();
});

it('does not start Linux audio while locked or unknown, and denies samples after locking', async () => {
  h.wayland = h.hyprland = h.linuxAudio = true;
  h.unlocked.mockResolvedValue(false);
  const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp', {
    audio: true,
  });
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  expect(h.audioStart).not.toHaveBeenCalled();
  const command = h.owner.send.mock.calls.at(-1)[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await result;
  const read = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO);
  await expect(read(event(), 'lease')).rejects.toThrow('PERMISSION_DENIED');
  expect(h.audioRead).not.toHaveBeenCalled();
  h.audioStop.mockClear();
  h.powerHandlers.get('lock-screen')!();
  expect(h.audioStop).toHaveBeenCalledOnce();
  h.powerHandlers.get('unlock-screen')!();
  expect(h.audioStop).toHaveBeenCalledTimes(2);
  expect(h.audioStart).not.toHaveBeenCalled();
});

it('does not read or stop replacement Linux audio after a delayed lock check', async () => {
  h.wayland = h.hyprland = h.linuxAudio = true;
  const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp', {
    audio: true,
  });
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const command = h.owner.send.mock.calls.at(-1)[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await result;
  let resolve!: (value: boolean) => void;
  h.unlocked.mockImplementationOnce(
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  const pending = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO)(event(), 'lease');
  h.deps.stopVideo();
  h.audioStop.mockClear();
  resolve(false);
  await expect(pending).rejects.toThrow('PERMISSION_DENIED');
  expect(h.audioStop).not.toHaveBeenCalled();
  expect(h.audioRead).not.toHaveBeenCalled();
});

it.each(['unlock', 'relock', 'stop'])(
  'resumes Linux audio only for a still-current confirmed unlock: %s',
  async (outcome) => {
    h.wayland = h.hyprland = h.linuxAudio = true;
    const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp', {
      audio: true,
    });
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await flush();
    const command = h.owner.send.mock.calls.at(-1)[1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
    await result;
    h.audioStart.mockClear();
    let resolve!: (value: boolean) => void;
    h.unlocked.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    h.powerHandlers.get('unlock-screen')!();
    if (outcome === 'relock') h.powerHandlers.get('lock-screen')!();
    if (outcome === 'stop') h.deps.stopVideo();
    resolve(true);
    await flush();
    if (outcome === 'unlock') {
      expect(h.audioStart).toHaveBeenCalledOnce();
      expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
        op: 'capture-reset',
        lease: 'lease',
        nativeAudio: true,
      });
    } else expect(h.audioStart).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  'bounds same-screen audio recovery after the initial grant was consumed=%s',
  async (consumed) => {
    const pending = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      { audio: true, fps: 30, quality: 'auto' },
      true,
      'attempt',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const owner = h.owner;
    const grant = owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
    const callback = vi.fn();
    const request = { frame: owner.mainFrame, videoRequested: true, audioRequested: true };
    if (consumed) {
      grant(request, callback);
      expect(callback).toHaveBeenLastCalledWith({
        video: { id: 'screen:1', display_id: '1' },
        audio: 'loopback',
      });
    }
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls[0][1].id, 'answer');
    await pending;
    for (const invalid of [
      { ...request, frame: {} },
      { ...request, audioRequested: false },
      { ...request, videoRequested: false },
    ]) {
      grant(invalid, callback);
      expect(callback).toHaveBeenLastCalledWith({});
    }
    for (let i = consumed ? 1 : 0; i < 1 + DESKTOP_AUDIO_RETRY_MS.length; i++) {
      grant(request, callback);
      expect(callback).toHaveBeenLastCalledWith({
        video: { id: 'screen:1', display_id: '1' },
        audio: 'loopback',
      });
    }
    grant(request, callback);
    expect(callback).toHaveBeenLastCalledWith({});
    expect(owner.dead).toBe(false);
  },
);

it('revokes audio recovery with the lease and never grants it to an audio-off replacement', async () => {
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    { audio: true, fps: 30, quality: 'auto' },
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const oldOwner = h.owner;
  const oldGrant = oldOwner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), oldOwner.send.mock.calls[0][1].id, 'answer');
  await pending;
  h.lease = 'replacement';
  const callback = vi.fn();
  const oldRequest = { frame: oldOwner.mainFrame, videoRequested: true, audioRequested: true };
  oldGrant(oldRequest, callback);
  expect(callback).toHaveBeenLastCalledWith({});
  const replacement = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const owner = h.owner;
  const grant = owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  oldGrant(oldRequest, callback);
  expect(callback).toHaveBeenLastCalledWith({});
  const request = { ...oldRequest, frame: owner.mainFrame };
  grant(request, callback);
  expect(callback).toHaveBeenLastCalledWith({ video: { id: 'screen:1', display_id: '1' } });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), owner.send.mock.calls[0][1].id, 'answer');
  await replacement;
  grant(request, callback);
  expect(callback).toHaveBeenLastCalledWith({});
  expect(owner.dead).toBe(false);
});

it('starts and retunes video for a background viewer without a new offer', async () => {
  h.background = true;
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    { fps: 60, quality: 'auto', audio: false },
    false,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const offer = h.owner.send.mock.calls[0][1];
  expect(offer).toMatchObject({ op: 'offer', lease: h.lease, background: true });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offer.id, 'answer');
  await pending;
  const owner = h.owner;
  const sent = owner.send.mock.calls.length;
  h.deps.videoBackground('stale', false);
  expect(owner.send).toHaveBeenCalledTimes(sent);
  h.deps.videoBackground(h.lease, false);
  expect(owner.send.mock.calls.at(-1)[1]).toMatchObject({
    op: 'background-viewing',
    lease: h.lease,
    background: false,
  });
  expect(h.windows).toHaveLength(1);
});

it('streams only the 代输入 window: native window capture, no screen source, no audio', async () => {
  h.handoff = { windowId: 4242, pid: 77 };
  await expect(
    h.deps.offer({ lease: h.lease, display: { id: '1' } }, 'sdp', { audio: true }, false, 'a'),
  ).rejects.toThrow('DESKTOP_AUDIO_UNAVAILABLE');
  h.setWindow.mockClear();
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const command = h.owner.send.mock.calls[0][1];
  expect(h.setWindow).toHaveBeenLastCalledWith(4242);
  expect(command).toMatchObject({ op: 'offer', nativeCapture: true, cursorOverlay: true });
  expect(command.sourceId).toBeUndefined();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
  h.nativeFrame.mockClear();
  await h.deps.frame('1', false, h.lease);
  expect(h.nativeFrame).toHaveBeenLastCalledWith('1', true, undefined);
  h.deps.stopVideo();
  expect(h.setWindow).toHaveBeenLastCalledWith(null);
});

it('advertises and starts X11 input while retaining the local opt-in', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = h.hyprland = false;
    h.linuxInput = true;
    const settings = await import('../../device-link/settings-store.desktop');
    const { screen } = await import('electron');
    vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
      { id: 1, size: { width: 800, height: 600 }, bounds: { x: 0, y: 0, width: 800, height: 600 } },
    ] as any);
    const config = { remoteDesktopEnabled: true, remoteControlEnabled: true };
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue(config as any);
    expect((await h.deps.capabilities()).canControl).toBe(true);
    h.startInput.mockClear();
    await h.deps.startInput('1');
    expect(h.startInput).toHaveBeenCalledExactlyOnceWith('1');
    config.remoteDesktopEnabled = false;
    expect((await h.deps.capabilities()).canControl).toBe(false);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it.each([
  { mode: 'x11', wayland: false, gnome: false, x11Clip: true, gnomeClip: false, expected: true },
  { mode: 'gnome-wayland', wayland: true, gnome: true, x11Clip: false, gnomeClip: true, expected: true },
  { mode: 'portal-wayland', wayland: true, gnome: false, x11Clip: false, gnomeClip: true, expected: false },
])(
  'advertises Linux clipboard capabilities on $mode: $expected',
  async ({ mode, wayland, gnome, x11Clip, gnomeClip, expected }) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      h.wayland = wayland;
      h.hyprland = false;
      h.gnomeSession = gnome;
      h.gnomeReady = gnome;
      h.x11Clipboard = x11Clip;
      h.gnomeClipboard = gnomeClip;
      h.clipboardCanClear = mode !== 'x11';
      const settings = await import('../../device-link/settings-store.desktop');
      const { screen } = await import('electron');
      vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
        { id: 1, size: { width: 1600, height: 1000 }, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
      ] as unknown as Electron.Display[]);
      const config = {
        remoteDesktopEnabled: true,
        remoteControlEnabled: true,
      } as ReturnType<typeof settings.readDeviceLinkSettings>;
      vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue(config);
      expect(await h.deps.capabilities()).toMatchObject({
        clipboardContent: expected,
        clipboardSync: expected,
        clipboardInline: expected,
        clipboardClear: expected && mode !== 'x11',
        clipboardEmptyIsCleared: expected,
        clipboardText: expected,
      });
      config.remoteDesktopEnabled = false;
      expect(await h.deps.capabilities()).toMatchObject({
        clipboardContent: false,
        clipboardSync: false,
        clipboardInline: false,
        clipboardClear: false,
        clipboardEmptyIsCleared: false,
        clipboardText: false,
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

it('uses lease-bound PipeWire audio with X11 Chromium video and never grants loopback', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  h.linuxAudio = true;
  const pending = h.deps.offer(
    { lease: 'lease', display: { id: '1' } },
    'sdp',
    { audio: true },
    false,
    'x11-audio',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls.at(-1)[1];
  expect(command).toMatchObject({ op: 'offer', nativeAudio: true });
  expect(h.audioStart).toHaveBeenCalledOnce();
  const grant = h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const respond = vi.fn();
  grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: true }, respond);
  expect(respond.mock.lastCall?.[0]?.audio).toBeUndefined();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
  h.audioStop.mockClear();
  h.powerHandlers.get('lock-screen')!();
  expect(h.audioStop).toHaveBeenCalledOnce();
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'capture-reset' });
});


it('stops and resumes X11 audio on logind lock transitions without Electron lock events', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  h.linuxAudio = h.graphicalSession = true;
  const pending = h.deps.offer(
    { lease: 'lease', display: { id: '1' } }, 'sdp', { audio: true }, false, 'x11-audio-lock',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls.at(-1)[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
  expect(h.logindUnlocked).toHaveBeenCalledWith({ XDG_SESSION_ID: '2' }, true);
  expect(h.audioStart).toHaveBeenCalledOnce();
  h.audioStop.mockClear();
  h.logindUnlocked.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(h.audioStop).toHaveBeenCalledOnce();
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'capture-reset', nativeAudio: false });
  h.logindUnlocked.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(h.audioStart).toHaveBeenCalledTimes(2);
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'capture-reset', nativeAudio: true });
  h.deps.stopVideo();
  const checks = h.logindUnlocked.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.logindUnlocked).toHaveBeenCalledTimes(checks);
});

it('keeps X11 audio off while session discovery fails and resumes after it succeeds', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  h.linuxAudio = true;
  h.graphicalSession = 'unavailable';
  const pending = h.deps.offer(
    { lease: 'lease', display: { id: '1' } }, 'sdp', { audio: true }, false, 'x11-audio-rediscover',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const command = h.owner.send.mock.calls.at(-1)[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await pending;
  expect(h.audioStart).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(h.audioStart).not.toHaveBeenCalled();
  h.graphicalSession = true;
  await vi.advanceTimersByTimeAsync(250);
  expect(h.logindUnlocked).toHaveBeenCalledWith({ XDG_SESSION_ID: '2' }, true);
  expect(h.audioStart).toHaveBeenCalledOnce();
  expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'capture-reset', nativeAudio: true });
  h.deps.stopVideo();
});

it('returns structured disabled capabilities for relay probes while keeping non-probe and revoked access rejected', async () => {
  const settings = await import('../../device-link/settings-store.desktop');
  const config = {
    remoteControlEnabled: true,
    remoteDesktopEnabled: false,
    revokedControllers: [] as string[],
  };
  vi.spyOn(settings, 'readDeviceLinkSettings').mockImplementation(() => config as any);
  const writeSpy = vi.spyOn(settings, 'writeDeviceLinkSetting').mockResolvedValue(undefined as any);
  h.controllerRequest.mockClear();

  await expect(requestRemoteDesktop('peer-1', { op: 'capabilities' })).resolves.toEqual({
    version: 1,
    enabled: false,
    canControl: false,
    platform: process.platform,
    displays: [],
  });
  expect(h.controllerRequest).not.toHaveBeenCalled();

  for (const [req, source] of [
    [{ op: 'start', displayId: '1' }, 'relay'],
    [{ op: 'permissions', action: 'read' }, 'relay'],
    [{ op: 'screens' }, 'relay'],
    [{ op: 'credential', version: 1, kind: 'status' }, 'relay'],
    [{ op: 'capabilities' }, 'media'],
    [null, 'relay'],
  ] as const) {
    await expect(requestRemoteDesktop('peer-1', req, source)).rejects.toThrow('DESKTOP_UNAVAILABLE');
  }

  config.revokedControllers = ['peer-1'];
  await expect(requestRemoteDesktop('peer-1', { op: 'capabilities' })).rejects.toThrow(
    'DESKTOP_UNAVAILABLE',
  );
  config.revokedControllers = [];
  config.remoteControlEnabled = false;
  await expect(requestRemoteDesktop('peer-1', { op: 'capabilities' })).rejects.toThrow(
    'DESKTOP_UNAVAILABLE',
  );

  const notifyRemoteDesktopEnabled = vi.fn();
  registerRemoteDesktopIpc(undefined, {
    name: () => undefined,
    revoke: async () => {},
    notifyRemoteDesktopEnabled,
  });
  await h.handlers.get(DESKTOP_LOCAL.ENABLE)(event({ mainFrame: {} }), true);
  await h.handlers.get(DESKTOP_LOCAL.ENABLE)(event({ mainFrame: {} }), false);
  expect(writeSpy).toHaveBeenCalledWith('remoteDesktopEnabled', true);
  expect(writeSpy).toHaveBeenCalledWith('remoteDesktopEnabled', false);
  expect(notifyRemoteDesktopEnabled).toHaveBeenNthCalledWith(1, true);
  expect(notifyRemoteDesktopEnabled).toHaveBeenNthCalledWith(2, false);
});

it.each([
  { mode: 'gnome-ready', gnomeSession: true, gnomeReady: true, linuxAudio: true, expected: true },
  { mode: 'gnome-no-pw', gnomeSession: true, gnomeReady: true, linuxAudio: false, expected: false },
  { mode: 'gnome-unready', gnomeSession: true, gnomeReady: false, linuxAudio: true, expected: false },
  { mode: 'portal-wayland', gnomeSession: false, gnomeReady: false, linuxAudio: true, expected: false },
])(
  'advertises Wayland systemAudio only for ready GNOME sessions with PipeWire ($mode -> $expected)',
  async ({ gnomeSession, gnomeReady, linuxAudio, expected }) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      h.wayland = true;
      h.hyprland = false;
      h.gnomeSession = gnomeSession;
      h.gnomeReady = gnomeReady;
      h.linuxAudio = linuxAudio;
      const settings = await import('../../device-link/settings-store.desktop');
      vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
        remoteDesktopEnabled: true,
        remoteControlEnabled: true,
      } as ReturnType<typeof settings.readDeviceLinkSettings>);
      expect((await h.deps.capabilities()).systemAudio).toBe(expected);
      expect(h.probeRawOutputArgs).toHaveBeenCalledTimes(expected ? 1 : 0);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

describe('KDE Plasma Wayland', () => {
  const platform = process.platform;
  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    h.wayland = true;
    h.kdeReady = true;
    h.kdeAuthorized = true;
    const settings = await import('../../device-link/settings-store.desktop');
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
      remoteDesktopEnabled: true,
      remoteControlEnabled: true,
    } as ReturnType<typeof settings.readDeviceLinkSettings>);
  });
  afterEach(() => Object.defineProperty(process, 'platform', { value: platform }));

  it('offers control of every monitor instead of one view-only portal desktop', async () => {
    expect(await h.deps.capabilities()).toMatchObject({
      canControl: true,
      cursorOverlay: true,
      liveDisplaySwitch: true,
      displayModes: false,
      displays: [
        { id: 'kde:DP-1', name: 'Main', width: 2560, height: 1440 },
        { id: 'kde:HDMI-A-1', name: 'Side', width: 1920, height: 1080 },
      ],
    });
    expect((await h.deps.listDisplays()).map((d: { id: string }) => d.id)).toEqual([
      'kde:DP-1',
      'kde:HDMI-A-1',
    ]);
    expect(await h.deps.displayPresent('kde:HDMI-A-1')).toBe(true);
    expect(await h.deps.displayPresent('kde:DP-9')).toBe(false);
  });

  it('keeps the view-only portal desktop when this KDE cannot run the session helper', async () => {
    h.kdeReady = false;
    expect(await h.deps.capabilities()).toMatchObject({
      canControl: false,
      displays: [{ id: 'wayland-portal' }],
    });
  });

  it('streams the selected monitor through the native helper without a portal picker', async () => {
    const pending = h.deps.offer(
      { lease: 'lease', display: { id: 'kde:HDMI-A-1' } },
      'sdp',
      undefined,
      true,
      'kde-offer',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    expect(h.openKdeStream).toHaveBeenCalledWith('kde:HDMI-A-1');
    expect(h.kdeStreamRelease).toHaveBeenCalledOnce();
    const command = h.owner.send.mock.calls.at(-1)[1];
    expect(command).toMatchObject({
      op: 'offer',
      nativeCapture: true,
      continuousNativeCapture: true,
      cursorOverlay: true,
    });
    expect(command.portalCapture).toBeUndefined();
    expect(command.sourceId).toBeUndefined();
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
    await expect(pending).resolves.toBe('answer');
  });

  it('ends sharing when the user stops it before the picture has started', async () => {
    const stop = vi.spyOn(remoteDesktop, 'stopByUser');
    const state = vi.spyOn(remoteDesktop, 'state', 'get').mockReturnValue(null);
    h.kdeUserStopped?.();
    expect(stop).not.toHaveBeenCalled();
    state.mockReturnValue({ peer: 'phone', controlling: false });
    h.openKdeStream.mockImplementation(async () => {
      h.kdeUserStopped?.();
      throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    });
    const pending = h.deps.offer(
      { lease: 'lease', display: { id: 'kde:DP-1' } },
      'sdp',
      undefined,
      true,
      'kde-stopped',
    );
    const refused = expect(pending).rejects.toThrow(/^DESKTOP_/);
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await refused;
    expect(stop).toHaveBeenCalledOnce();
    expect(h.openKdeStream).toHaveBeenCalledOnce();
    stop.mockRestore();
    state.mockRestore();
  });

  it('reports a revoked approval instead of waiting for a picture', async () => {
    h.openKdeStream.mockRejectedValue(new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED'));
    const pending = h.deps.offer(
      { lease: 'lease', display: { id: 'kde:DP-1' } },
      'sdp',
      undefined,
      true,
      'kde-revoked',
    );
    const refused = expect(pending).rejects.toThrow('DESKTOP_SCREEN_PERMISSION_REQUIRED');
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await refused;
  });

  it('marks the single KDE approval only where the portal session serves this desktop', async () => {
    const read = () => h.handlers.get(DESKTOP_LOCAL.PERMISSIONS)(event({ mainFrame: {} }));
    expect(await read()).toMatchObject({ kdeRemoteControl: true });
    h.kdeReady = false;
    expect(await read()).not.toHaveProperty('kdeRemoteControl');
  });

  it('reopens the session for the new layout when monitors change', () => {
    Object.assign(remoteDesktop, { displayIds: ['kde:DP-1'] });
    h.kdeMonitor.mockResolvedValue({ id: 'DP-1', name: 'Main', width: 2560, height: 1440 });
    try {
      h.screenHandlers.get('display-added')({}, { id: 2 });
    } finally {
      Reflect.deleteProperty(remoteDesktop, 'displayIds');
    }
    expect(h.nativeStop).toHaveBeenCalled();
    expect(h.resetKde).toHaveBeenCalledOnce();
    expect(h.kdeMonitor).toHaveBeenCalledWith('kde:DP-1');
  });
});

it('gates GNOME Wayland PipeWire audio on logind lock transitions, powerMonitor, and lease lifetime without loopback', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = true;
    h.hyprland = false;
    h.gnomeSession = true;
    h.gnomeReady = true;
    h.linuxAudio = true;
    h.graphicalSession = true;
    const pending = h.deps.offer(
      { lease: 'lease', display: { id: 'gnome:eDP-1' } },
      'sdp',
      { audio: true },
      true,
      'gnome-audio-lock',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const command = h.owner.send.mock.calls.at(-1)[1];
    expect(command).toMatchObject({
      op: 'offer',
      nativeCapture: true,
      continuousNativeCapture: true,
      nativeAudio: true,
    });
    expect(command.sourceId).toBeUndefined();
    expect(h.probeRawOutputArgs).toHaveBeenCalledOnce();
    expect(h.logindUnlocked).toHaveBeenCalledWith({ XDG_SESSION_ID: '2' }, true);
    expect(h.audioStart).toHaveBeenCalledOnce();

    const grant = h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
    const respond = vi.fn();
    grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: true }, respond);
    expect(respond).toHaveBeenLastCalledWith({});

    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
    await pending;

    const read = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO);
    h.supportsLinuxAudio.mockClear();
    await expect(read(event(), 'lease')).resolves.toHaveLength(8);
    expect(h.supportsLinuxAudio).not.toHaveBeenCalled();

    h.audioStop.mockClear();
    h.logindUnlocked.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(h.audioStop).toHaveBeenCalledOnce();
    expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
      op: 'capture-reset',
      lease: 'lease',
      nativeAudio: false,
    });
    await expect(read(event(), 'lease')).rejects.toThrow('PERMISSION_DENIED');

    h.logindUnlocked.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(h.audioStart).toHaveBeenCalledTimes(2);
    expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
      op: 'capture-reset',
      lease: 'lease',
      nativeAudio: true,
    });
    await expect(read(event(), 'lease')).resolves.toHaveLength(8);

    h.audioStop.mockClear();
    h.audioStart.mockClear();
    h.logindUnlocked.mockResolvedValue(false);
    h.powerHandlers.get('lock-screen')!();
    expect(h.audioStop).toHaveBeenCalledOnce();
    h.powerHandlers.get('unlock-screen')!();
    await flush();
    expect(h.audioStart).not.toHaveBeenCalled();
    h.logindUnlocked.mockResolvedValue(true);
    h.powerHandlers.get('unlock-screen')!();
    await flush();
    expect(h.audioStart).toHaveBeenCalledOnce();
    expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
      op: 'capture-reset',
      lease: 'lease',
      nativeAudio: true,
    });

    const owner = h.owner;
    h.audioStop.mockClear();
    h.deps.stopVideo();
    expect(h.audioStop).toHaveBeenCalledOnce();
    await expect(read(event(owner), 'lease')).rejects.toThrow('PERMISSION_DENIED');
    const checks = h.logindUnlocked.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.logindUnlocked).toHaveBeenCalledTimes(checks);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it.each(['unavailable', 'throw'] as const)(
  'keeps GNOME Wayland audio off when session discovery returns %s and resumes after recovery',
  async (failure) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      h.wayland = true;
      h.hyprland = false;
      h.gnomeSession = true;
      h.gnomeReady = true;
      h.linuxAudio = true;
      h.graphicalSession = failure;
      const pending = h.deps.offer(
        { lease: 'lease', display: { id: 'gnome:eDP-1' } },
        'sdp',
        { audio: true },
        true,
        `gnome-audio-rediscover-${failure}`,
      );
      h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
      await waitForHostOffer();
      const command = h.owner.send.mock.calls.at(-1)[1];
      h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
      await pending;

      const read = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO);
      expect(h.audioStart).not.toHaveBeenCalled();
      await expect(read(event(), 'lease')).rejects.toThrow('PERMISSION_DENIED');
      await vi.advanceTimersByTimeAsync(500);
      expect(h.audioStart).not.toHaveBeenCalled();

      h.graphicalSession = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(h.logindUnlocked).toHaveBeenCalledWith({ XDG_SESSION_ID: '2' }, true);
      expect(h.audioStart).toHaveBeenCalledOnce();
      expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
        op: 'capture-reset',
        lease: 'lease',
        nativeAudio: true,
      });
      await expect(read(event(), 'lease')).resolves.toHaveLength(8);
      h.deps.stopVideo();
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

it('keeps pure Portal Wayland without system audio, PipeWire capture, or loopback grants', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = true;
    h.hyprland = false;
    h.gnomeSession = false;
    h.gnomeReady = false;
    h.linuxAudio = true;
    const settings = await import('../../device-link/settings-store.desktop');
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
      remoteDesktopEnabled: true,
      remoteControlEnabled: true,
    } as ReturnType<typeof settings.readDeviceLinkSettings>);
    expect((await h.deps.capabilities()).systemAudio).toBe(false);

    const pending = h.deps.offer(
      { lease: 'lease', display: { id: 'wayland-portal' } },
      'sdp',
      { audio: true },
      false,
      'portal-no-audio',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await flush();
    const frameRequest = h.owner.send.mock.calls.find(
      ([, msg]: [unknown, DesktopHostCommand]) => msg.op === 'frame',
    )![1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), frameRequest.id, 'anBlZw==');
    await flush();
    const offerCommand = h.owner.send.mock.calls.find(
      ([, msg]: [unknown, DesktopHostCommand]) => msg.op === 'offer',
    )![1];
    expect(offerCommand).toMatchObject({ op: 'offer', portalCapture: true });
    expect(offerCommand.nativeAudio).toBeUndefined();
    expect(h.audioStart).not.toHaveBeenCalled();

    const grant = h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
    const respond = vi.fn();
    grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: true }, respond);
    expect(respond).toHaveBeenLastCalledWith({});

    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offerCommand.id, 'answer');
    await pending;
    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO)(event(), 'lease')).rejects.toThrow(
      'PERMISSION_DENIED',
    );
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it.each([
  { mode: 'gnome-wayland', gnome: true, expected: true },
  { mode: 'portal-wayland', gnome: false, expected: false },
])('advertises displayModes on Linux $mode: $expected', async ({ gnome, expected }) => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = true;
    h.hyprland = false;
    h.gnomeSession = gnome;
    h.gnomeReady = gnome;
    const settings = await import('../../device-link/settings-store.desktop');
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
      remoteDesktopEnabled: true,
      remoteControlEnabled: true,
    } as ReturnType<typeof settings.readDeviceLinkSettings>);
    expect((await h.deps.capabilities()).displayModes).toBe(expected);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('skips waitForGnomeDisplay on non-temporary GNOME Wayland resolution so one-shot beforeChange is not called twice', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = true;
    h.hyprland = false;
    h.gnomeSession = true;
    h.gnomeReady = true;
    const { setDesktopDisplayMode } = await import('../inputHost');
    const { waitForGnomeDisplay } = await import('../gnomeDesktop');
    vi.mocked(setDesktopDisplayMode).mockImplementationOnce(async (_id, _mode, beforeChange) => {
      beforeChange();
    });
    vi.mocked(waitForGnomeDisplay).mockImplementation(async (_id, _expected, current) => {
      current();
    });
    let stopped = false;
    const oneShotBeforeChange = vi.fn(() => {
      if (stopped) throw new Error('DESKTOP_LEASE_EXPIRED');
      stopped = true;
    });

    await expect(
      h.deps.resolution('gnome:eDP-1', '1', oneShotBeforeChange),
    ).resolves.toBeUndefined();
    expect(oneShotBeforeChange).toHaveBeenCalledTimes(1);
    expect(waitForGnomeDisplay).not.toHaveBeenCalled();

    const expected = { width: 1920, height: 1200 };
    const guard = vi.fn();
    vi.mocked(setDesktopDisplayMode).mockResolvedValueOnce(undefined);
    await h.deps.resolution('gnome:eDP-1', '2', guard, expected);
    expect(waitForGnomeDisplay).toHaveBeenCalledWith('gnome:eDP-1', expected, guard);

    vi.mocked(waitForGnomeDisplay).mockClear();
    vi.mocked(setDesktopDisplayMode).mockResolvedValueOnce(undefined);
    await h.deps.restoreResolution('gnome:eDP-1', '1', guard, expected);
    expect(waitForGnomeDisplay).toHaveBeenCalledWith('gnome:eDP-1', expected, guard);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it.each([
  { label: 'all X11 layers ready', wayland: false, cap: true, local: true, input: true, expected: true },
  { label: 'XComposite local-only missing', wayland: false, cap: true, local: false, input: true, expected: false },
  { label: 'XInput2 privacy helper missing', wayland: false, cap: true, local: true, input: false, expected: false },
  { label: 'X11 capture missing', wayland: false, cap: false, local: true, input: true, expected: false },
  { label: 'Wayland session (non-Hyprland)', wayland: true, cap: true, local: true, input: true, expected: false },
])('gates Linux X11 privacyScreen capability ($label -> $expected)', async ({ wayland, cap, local, input, expected }) => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = wayland;
    h.hyprland = false;
    h.gnomeSession = false;
    h.gnomeReady = false;
    h.x11Capture = cap;
    h.x11LocalOnly = local;
    h.x11PrivacyInput = input;
    const settings = await import('../../device-link/settings-store.desktop');
    const { screen } = await import('electron');
    vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
      { id: 1, size: { width: 1600, height: 1000 }, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
    ] as unknown as Electron.Display[]);
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
      remoteDesktopEnabled: true,
      remoteControlEnabled: true,
    } as ReturnType<typeof settings.readDeviceLinkSettings>);
    expect((await h.deps.capabilities()).privacyScreen).toBe(expected);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('fails closed when X11 privacyScreen is requested without an active X11 Composite capture lease', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = false;
    h.hyprland = false;
    h.x11Capture = true;
    h.x11LocalOnly = true;
    h.x11PrivacyInput = true;
    await expect(h.deps.privacyScreen(true, () => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('never falls back to desktopCapturer screenshot on Linux X11 while privacy masks are active', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const maskExcludedSpy = vi
    .spyOn(PrivacyScreen.prototype, 'set')
    .mockImplementation(async function (this: PrivacyScreen, enabled: boolean) {
      const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
      excluded(enabled ? [0x400001] : []);
    });
  const maskStopSpy = vi.spyOn(PrivacyScreen.prototype, 'stop').mockImplementation(function (
    this: PrivacyScreen,
  ) {
    const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
    excluded([]);
  });
  try {
    h.wayland = false;
    h.hyprland = false;
    h.x11Capture = true;
    h.x11LocalOnly = true;
    h.x11PrivacyInput = true;
    h.controllerState = { peer: 'peer-1', controlling: true };
    const { screen } = await import('electron');
    vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
      {
        id: 1,
        scaleFactor: 1,
        size: { width: 1600, height: 1000 },
        bounds: { x: 0, y: 0, width: 1600, height: 1000 },
      },
    ] as unknown as Electron.Display[]);
    await h.deps.capabilities();
    const pending = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      undefined,
      true,
      'attempt',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const command = h.owner.send.mock.calls[0][1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
    await pending;
    await h.deps.privacyScreen(true, () => true);
    expect(maskExcludedSpy).toHaveBeenCalled();

    const leakedThumbnail = {
      isEmpty: () => false,
      getSize: () => ({ width: 1600, height: 1000 }),
      resize() {
        return this;
      },
      toJPEG: () => Buffer.from('leaked-privacy-mask'),
    };
    h.source = Promise.resolve([{ id: 'screen:1', display_id: '1', thumbnail: leakedThumbnail }]);
    h.getSources.mockClear();
    h.nativeFrame.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    await expect(h.deps.frame('1', true)).resolves.toBeNull();
    await expect(h.deps.frame('1', false)).resolves.toBeNull();
    expect(h.getSources).not.toHaveBeenCalled();
    h.nativeFrame.mockClear();
    await expect(h.deps.frame('1', false)).resolves.not.toBeNull();
    expect(h.nativeFrame).toHaveBeenLastCalledWith('1', false, undefined);
    expect(h.getSources).not.toHaveBeenCalled();

    h.deps.stopPrivacyScreen();
    expect(maskStopSpy).toHaveBeenCalled();
    await expect(h.deps.frame('1', false)).resolves.toBe(
      Buffer.from('leaked-privacy-mask').toString('base64'),
    );
    expect(h.getSources).toHaveBeenCalledTimes(1);
  } finally {
    h.deps.stopPrivacyScreen();
    h.controllerState = null;
    maskExcludedSpy.mockRestore();
    maskStopSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('advertises liveDisplaySwitch on X11 native capture and falls back when target display is unsupported', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    h.wayland = false;
    h.hyprland = false;
    h.gnomeSession = false;
    h.gnomeReady = false;
    const settings = await import('../../device-link/settings-store.desktop');
    vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
      remoteDesktopEnabled: true,
      remoteControlEnabled: true,
    } as ReturnType<typeof settings.readDeviceLinkSettings>);

    h.x11Capture = false;
    expect((await h.deps.capabilities()).liveDisplaySwitch).toBe(false);

    h.x11Capture = true;
    const caps = await h.deps.capabilities();
    expect(caps.cursorOverlay).toBe(true);
    expect(caps.liveDisplaySwitch).toBe(true);

    const pending = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      undefined,
      true,
      'x11-switch',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const offerCommand = h.owner.send.mock.calls.at(-1)[1];
    expect(offerCommand).toMatchObject({ op: 'offer', nativeCapture: true, cursorOverlay: true });
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offerCommand.id, 'answer');
    await pending;

    const owner = h.owner;
    const frame = h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME);
    const reply = h.handlers.get(DESKTOP_LOCAL.REPLY);
    expect(h.deps.pauseVideo!()).toBe(true);
    expect(owner.send.mock.calls.at(-1)[1]).toMatchObject({ op: 'display-hold', lease: h.lease });

    h.nativeStop.mockClear();
    const resuming = h.deps.resumeVideo!({ id: '2', name: 'DP-2', width: 3840, height: 2160 });
    await flush();
    const swapCommand = owner.send.mock.calls.at(-1)[1];
    expect(swapCommand).toMatchObject({ op: 'display-swap', lease: h.lease });
    reply(event(), swapCommand.id, true);
    await expect(resuming).resolves.toBe(true);
    expect(h.nativeStop).toHaveBeenCalled();
    await frame(event(), h.lease);
    expect(h.nativeFrame).toHaveBeenLastCalledWith('2', true, undefined);

    expect(h.deps.pauseVideo!()).toBe(true);
    const callsBefore = owner.send.mock.calls.length;
    h.x11CaptureDisplay.mockReturnValueOnce(null);
    await expect(
      h.deps.resumeVideo!({ id: '3', name: '8K', width: 7680, height: 4320 }),
    ).resolves.toBe(false);
    expect(owner.send.mock.calls.length).toBe(callsBefore);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('passes temporary=true only for temporary resolution switches and restoringOriginal=true for restores', async () => {
  const { setDesktopDisplayMode } = await import('../inputHost');
  const setMock = vi.mocked(setDesktopDisplayMode);
  setMock.mockClear();
  const before = vi.fn();

  await h.deps.resolution('1', '2', before);
  expect(setMock).toHaveBeenLastCalledWith('1', '2', before, false, false);

  await h.deps.resolution('1', '2', before, { width: 1280, height: 720 });
  expect(setMock).toHaveBeenLastCalledWith('1', '2', before, false, true);

  await h.deps.restoreResolution('1', '1', before, { width: 1920, height: 1080 });
  expect(setMock).toHaveBeenLastCalledWith('1', '1', before, true);
});

it('reuses layout-keyed X11 RandR capture resolution across consecutive screenshot frames and re-queries after layout changes', async () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const { screen } = await import('electron');
  const { linuxX11Modes } = await import('../linuxX11Modes');
  const readOutputs = vi.spyOn(linuxX11Modes, 'readOutputs');
  const displaysSpy = vi.spyOn(screen, 'getAllDisplays');
  const primarySpy = vi.spyOn(screen, 'getPrimaryDisplay');
  try {
    h.wayland = false;
    h.hyprland = false;
    h.gnomeSession = false;
    h.gnomeReady = false;
    h.x11Capture = true;
    h.useRealX11CaptureResolve = true;
    h.nativeFrame.mockResolvedValue('anBlZw==');

    let currentDisplays = [
      {
        id: 1,
        label: 'HDMI-1',
        scaleFactor: 1,
        rotation: 0,
        size: { width: 960, height: 540 },
        bounds: { x: 0, y: 0, width: 960, height: 540 },
      },
      {
        id: 2,
        label: 'DP-1',
        scaleFactor: 2,
        rotation: 0,
        size: { width: 1280, height: 800 },
        bounds: { x: 960, y: 0, width: 1280, height: 800 },
      },
    ];
    displaysSpy.mockImplementation(() => currentDisplays as unknown as Electron.Display[]);
    primarySpy.mockImplementation(() => currentDisplays[1] as unknown as Electron.Display);
    readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 960, y: 0, width: 2560, height: 1600 } },
    ]);

    for (let i = 0; i < 5; i++) {
      await expect(h.deps.frame('2', true)).resolves.toBe('anBlZw==');
    }
    expect(readOutputs).toHaveBeenCalledTimes(1);

    currentDisplays = [
      {
        id: 1,
        label: 'HDMI-1',
        scaleFactor: 1,
        rotation: 0,
        size: { width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
      {
        id: 2,
        label: 'DP-1',
        scaleFactor: 2,
        rotation: 0,
        size: { width: 1280, height: 800 },
        bounds: { x: 1920, y: 0, width: 1280, height: 800 },
      },
    ];
    readOutputs.mockResolvedValue([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { name: 'DP-1', primary: true, normal: true, bounds: { x: 1920, y: 0, width: 2560, height: 1600 } },
    ]);
    await expect(h.deps.frame('2', true)).resolves.toBe('anBlZw==');
    await expect(h.deps.frame('2', true)).resolves.toBe('anBlZw==');
    expect(readOutputs).toHaveBeenCalledTimes(2);

    h.screenHandlers.get('display-metrics-changed')(
      {},
      { id: 2, size: { width: 1280, height: 800 } },
      ['rotation'],
    );
    await expect(h.deps.frame('2', true)).resolves.toBe('anBlZw==');
    expect(readOutputs).toHaveBeenCalledTimes(3);
  } finally {
    readOutputs.mockRestore();
    displaysSpy.mockRestore();
    primarySpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('gives an active host peer a bounded stop grace period before destroying the capture window and flushes on quit', async () => {
  h.dispose.mockClear();
  const failedOffer = h.deps.offer(
    { lease: 'lease', display: { id: '1', width: 1920, height: 1080, scaleFactor: 1 } },
    'sdp',
  );
  h.lease = 'revoked';
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(failedOffer).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(h.dispose.mock.calls.at(-1)?.[0]).toBeUndefined();
  h.lease = 'lease';

  const pendingOffer = h.deps.offer(
    { lease: 'lease', display: { id: '1', width: 1920, height: 1080, scaleFactor: 1 } },
    'sdp',
    undefined,
    false,
    'attempt-turn-close',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const offerCommand = h.owner.send.mock.calls.find(
    ([, msg]: [unknown, DesktopHostCommand]) => msg.op === 'offer',
  )![1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offerCommand.id, 'answer');
  await expect(pendingOffer).resolves.toBe('answer');

  h.dispose.mockClear();
  h.deps.stopVideo();
  const beforeDestroy = h.dispose.mock.calls.at(-1)?.[0] as
    | ((contents: unknown, destroy: () => void) => void)
    | undefined;
  expect(typeof beforeDestroy).toBe('function');

  const makeContents = (sendImpl?: () => void) => {
    const listeners = new Map<string, Set<() => void>>();
    return {
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
      send: vi.fn(sendImpl),
      once(name: string, fn: () => void) {
        let set = listeners.get(name);
        if (!set) listeners.set(name, (set = new Set()));
        set.add(fn);
      },
      removeListener(name: string, fn: () => void) {
        listeners.get(name)?.delete(fn);
      },
      emit(name: string) {
        for (const fn of Array.from(listeners.get(name) ?? [])) {
          listeners.get(name)?.delete(fn);
          fn();
        }
      },
    };
  };

  const liveContents = makeContents();
  const destroyTimed = vi.fn();
  beforeDestroy!(liveContents, destroyTimed);
  expect(liveContents.send).toHaveBeenCalledWith(
    DESKTOP_LOCAL.COMMAND,
    expect.objectContaining({ op: 'stop' }),
  );
  vi.advanceTimersByTime(249);
  expect(destroyTimed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(destroyTimed).toHaveBeenCalledTimes(1);

  const earlyContents = makeContents();
  const destroyEarly = vi.fn();
  beforeDestroy!(earlyContents, destroyEarly);
  earlyContents.destroyed = true;
  earlyContents.emit('destroyed');
  expect(destroyEarly).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(500);
  expect(destroyEarly).toHaveBeenCalledTimes(1);

  const failingContents = makeContents(() => {
    throw new Error('ipc-closed');
  });
  const destroyFailed = vi.fn();
  beforeDestroy!(failingContents, destroyFailed);
  expect(destroyFailed).toHaveBeenCalledTimes(1);

  const quitContents = makeContents();
  const destroyQuit = vi.fn();
  beforeDestroy!(quitContents, destroyQuit);
  expect(destroyQuit).not.toHaveBeenCalled();
  h.quit.get('remote-desktop-stop')!.fn();
  expect(destroyQuit).toHaveBeenCalledTimes(1);
});

const connectHostPeer = async () => {
  const pending = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), h.owner.send.mock.calls[0][1].id, 'answer');
  await pending;
  return h.owner;
};

it('drops trailing input only from the retiring main frame for its own lease', async () => {
  h.gracefulClose = true;
  const old = await connectHostPeer();
  const retiring = event(old);
  const input = h.handlers.get(DESKTOP_LOCAL.INPUT);
  const events = [{ kind: 'move', x: 0.2, y: 0.5 }];
  h.deps.stopVideo();
  expect(input(retiring, 'lease', 1, events, true)).toBeUndefined();
  expect(input(retiring, 'lease', 2, [{ kind: 'release' }])).toBeUndefined();
  expect(() => input(retiring, 'other', 3, events)).toThrow('PERMISSION_DENIED');
  expect(() => input({ ...retiring, senderFrame: {} }, 'lease', 4, events)).toThrow('PERMISSION_DENIED');
  expect(() => input(event({ mainFrame: {} }), 'lease', 5, events)).toThrow('PERMISSION_DENIED');
  expect(h.input).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(250);
  expect(() => input(retiring, 'lease', 6, events)).toThrow('PERMISSION_DENIED');
  expect(h.input).not.toHaveBeenCalled();
});

it('lets the stopping capture process drain in-flight reads during the close grace while privileged calls and other senders stay denied', async () => {
  h.gracefulClose = true;
  const old = await connectHostPeer();
  const retiring = event(old);
  await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(retiring, 'lease')).resolves.toBe('frame');
  h.nativeFrame.mockClear();
  h.viewHeartbeat.mockClear();
  h.logInfo.mockClear();

  h.deps.stopVideo();
  expect(old.send).toHaveBeenLastCalledWith(
    DESKTOP_LOCAL.COMMAND,
    expect.objectContaining({ op: 'stop' }),
  );
  expect(old.dead).toBe(false);
  expect(h.owner).toBeNull();

  const diagnostic = { event: 'state', connection: 'connected', ice: 'connected' };
  await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(retiring, 'lease', true)).resolves.toBeNull();
  await expect(h.handlers.get(DESKTOP_LOCAL.LIVE_SCREEN_FRAMES)(retiring, 'lease', true)).resolves.toBeNull();
  await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO)(retiring, 'lease')).resolves.toEqual(new Uint8Array(0));
  const gpu = h.handlers.get(DESKTOP_LOCAL.GPU_CAPTURE);
  await expect(gpu(retiring, 'lease')).resolves.toBe(false);
  await expect(gpu(retiring, 'lease', true)).resolves.toBeNull();
  await expect(gpu(retiring, 'lease', 'stop', 'old-offer')).resolves.toBe(false);
  expect(h.handlers.get(DESKTOP_LOCAL.VIEW_HEARTBEAT)(retiring, 'lease')).toBeUndefined();
  expect(h.handlers.get(DESKTOP_LOCAL.DIAGNOSTIC)(retiring, 'lease', diagnostic)).toBeUndefined();
  expect(h.nativeFrame).not.toHaveBeenCalled();
  expect(h.viewHeartbeat).not.toHaveBeenCalled();
  expect(h.logInfo).not.toHaveBeenCalledWith('remote-desktop host state', expect.anything());

  for (const key of [
    DESKTOP_LOCAL.REGISTER,
    DESKTOP_LOCAL.REPLY,
    DESKTOP_LOCAL.INPUT,
    DESKTOP_LOCAL.CAPTURE_STOP,
  ])
    expect(() => h.handlers.get(key)(retiring, 'lease', 1, [])).toThrow('PERMISSION_DENIED');
  await expect(
    h.handlers.get(DESKTOP_LOCAL.CHANNEL_REQUEST)(retiring, 'lease', { op: 'control', lease: 'lease' }),
  ).rejects.toThrow('PERMISSION_DENIED');
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.input).not.toHaveBeenCalled();

  for (const caller of [event({ mainFrame: {} }), { sender: old, senderFrame: {} }]) {
    for (const key of [
      DESKTOP_LOCAL.NATIVE_FRAME,
      DESKTOP_LOCAL.LIVE_SCREEN_FRAMES,
      DESKTOP_LOCAL.NATIVE_AUDIO,
      DESKTOP_LOCAL.GPU_CAPTURE,
    ])
      await expect(h.handlers.get(key)(caller, 'lease', true)).rejects.toThrow('PERMISSION_DENIED');
    for (const key of [DESKTOP_LOCAL.VIEW_HEARTBEAT, DESKTOP_LOCAL.DIAGNOSTIC])
      expect(() => h.handlers.get(key)(caller, 'lease', diagnostic)).toThrow('PERMISSION_DENIED');
  }

  await vi.advanceTimersByTimeAsync(249);
  expect(old.dead).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(old.dead).toBe(true);
  for (const key of [
    DESKTOP_LOCAL.NATIVE_FRAME,
    DESKTOP_LOCAL.LIVE_SCREEN_FRAMES,
    DESKTOP_LOCAL.NATIVE_AUDIO,
    DESKTOP_LOCAL.GPU_CAPTURE,
  ])
    await expect(h.handlers.get(key)(retiring, 'lease', true)).rejects.toThrow('PERMISSION_DENIED');
  for (const key of [DESKTOP_LOCAL.VIEW_HEARTBEAT, DESKTOP_LOCAL.DIAGNOSTIC])
    expect(() => h.handlers.get(key)(retiring, 'lease', diagnostic)).toThrow('PERMISSION_DENIED');
  expect(h.nativeFrame).not.toHaveBeenCalled();
});

it.each([DESKTOP_LOCAL.NATIVE_FRAME, DESKTOP_LOCAL.NATIVE_AUDIO])(
  'answers a %s read whose own lease check ended the session with an empty result',
  async (key) => {
    h.gracefulClose = true;
    const owner = await connectHostPeer();
    h.nativeFrame.mockClear();
    h.leaseCheck = () => {
      h.leaseCheck = null;
      h.lease = 'expired';
      h.deps.stopVideo();
    };
    const result = await h.handlers.get(key)(event(owner), 'lease', true);
    expect(result).toEqual(key === DESKTOP_LOCAL.NATIVE_FRAME ? null : new Uint8Array(0));
    expect(h.nativeFrame).not.toHaveBeenCalled();
    expect(h.owner).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(owner.dead).toBe(true);
    await expect(h.handlers.get(key)(event(owner), 'expired', true)).rejects.toThrow('PERMISSION_DENIED');
  },
);

it('answers a Linux audio read whose lock check outlived the stop with silence only while its process is still closing', async () => {
  h.gracefulClose = true;
  h.wayland = h.hyprland = h.linuxAudio = true;
  const result = h.deps.offer({ lease: 'lease', display: { id: 'wayland-portal' } }, 'sdp', {
    audio: true,
  });
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const owner = h.owner;
  const command = owner.send.mock.calls.at(-1)[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), command.id, 'answer');
  await result;
  const gates: Array<(value: boolean) => void> = [];
  const gate = () =>
    new Promise<boolean>((done) => {
      gates.push(done);
    });
  h.unlocked.mockImplementationOnce(gate).mockImplementationOnce(gate);
  const drained = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO)(event(owner), 'lease');
  const late = h.handlers.get(DESKTOP_LOCAL.NATIVE_AUDIO)(event(owner), 'lease');
  expect(gates).toHaveLength(2);
  h.deps.stopVideo();
  h.audioStop.mockClear();
  gates[0](true);
  await expect(drained).resolves.toEqual(new Uint8Array(0));
  await vi.advanceTimersByTimeAsync(250);
  expect(owner.dead).toBe(true);
  gates[1](true);
  await expect(late).rejects.toThrow('PERMISSION_DENIED');
  expect(h.audioRead).not.toHaveBeenCalled();
  expect(h.audioStop).not.toHaveBeenCalled();
});

it('logs privacy-safe host ICE selection diagnostics and projects host route/state/error reports', async () => {
  const iceServers = [
    {
      urls: ['turn:relay-a.secret.test:3478', 'turn:relay-a.secret.test:3478?transport=tcp'],
      username: 'secret-user',
      credential: 'secret-password',
    },
    {
      urls: ['turns:relay-b.secret.test:5349?transport=tcp'],
      username: 'secret-user-2',
      credential: 'secret-password-2',
    },
  ];
  vi.mocked(deviceLinkApiFetch).mockResolvedValueOnce({
    iceServers,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    iceServerGroups: [
      { region: 'sg-accel', indexes: [0], iceTransportPolicy: 'relay' },
      { region: 'hk-backup', indexes: [1] },
    ],
  });

  const relayOffer = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'v=0\r\no=- 1 2 IN IP4 198.51.100.7\r\n',
    undefined,
    false,
    'attempt-1234567890',
    { peerDeviceId: 'secret-peer-device-id', region: 'sg-accel' },
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const relayCommand = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), relayCommand.id, 'answer');
  await relayOffer;

  const iceLog = h.logInfo.mock.calls.find(([msg]) => msg === 'remote-desktop host ice');
  expect(iceLog?.[1]).toMatchObject({
    attempt: 'attempt-',
    configOutcome: 'configured',
    configKind: 'grouped',
    groupCount: 2,
    selectionKind: 'grouped',
    requestedRoute: 'auto',
    requestedRegion: 'sg-accel',
    iceTransportPolicy: 'relay',
    hasTurn: true,
    serverCount: 1,
    turnUrlCount: 2,
    turnUdpUrlCount: 1,
    turnTcpUrlCount: 1,
    turnTlsUrlCount: 0,
  });
  expect(JSON.stringify(h.logInfo.mock.calls)).not.toMatch(
    /secret-user|secret-password|relay-a\.secret\.test|secret-peer-device-id|198\.51\.100\.7/,
  );

  const diagnostic = h.handlers.get(DESKTOP_LOCAL.DIAGNOSTIC);
  expect(() => diagnostic(event(), 'other-lease', { event: 'route', transport: 'direct' })).toThrow(
    expect.objectContaining({ code: 'PERMISSION_DENIED' }),
  );
  expect(() => diagnostic(event(), 'lease', { event: 'unknown' })).toThrow(
    expect.objectContaining({ code: 'INVALID_PARAMS' }),
  );

  diagnostic(event(), 'lease', {
    event: 'route',
    attemptId: 'attempt-1234567890',
    transport: 'relay',
    localType: 'host',
    remoteType: 'relay',
    localNetwork: 'ethernet',
    protocol: 'udp',
    relayProtocol: 'tls',
    latencyMs: 38.6,
    candidates: {
      localHost: 4,
      localSrflx: 2,
      localPrflx: 0,
      localRelay: 4,
      localLinkLocalSkipped: 6,
      localCapped: 0,
      remoteHost: 3,
      remoteSrflx: 1,
      remotePrflx: 0,
      remoteRelay: 2,
    },
    ip: '198.51.100.9',
    url: 'turns:relay-b.secret.test:5349?transport=tcp',
    credential: 'secret-password',
    sdp: 'v=0',
  });
  const routeLog = h.logInfo.mock.calls.find(([msg]) => msg === 'remote-desktop host route');
  expect(routeLog?.[1]).toEqual({
    attempt: 'attempt-',
    transport: 'relay',
    localType: 'host',
    remoteType: 'relay',
    localNetwork: 'ethernet',
    protocol: 'udp',
    relayProtocol: 'tls',
    latencyMs: 39,
    candidates: {
      localHost: 4,
      localSrflx: 2,
      localPrflx: 0,
      localRelay: 4,
      localLinkLocalSkipped: 6,
      localCapped: 0,
      remoteHost: 3,
      remoteSrflx: 1,
      remotePrflx: 0,
      remoteRelay: 2,
    },
  });

  diagnostic(event(), 'lease', {
    event: 'state',
    attemptId: 'attempt-1234567890',
    connectionState: 'connected',
    iceConnectionState: 'completed',
    iceGatheringState: 'complete',
  });
  expect(h.logInfo).toHaveBeenCalledWith('remote-desktop host state', {
    attempt: 'attempt-',
    connectionState: 'connected',
    iceConnectionState: 'completed',
    iceGatheringState: 'complete',
  });

  diagnostic(event(), 'lease', {
    event: 'ice-error',
    attemptId: 'attempt-1234567890',
    errorCode: 701,
    serverKind: 'turn',
    transportKind: 'udp',
    url: 'turn:relay-a.secret.test:3478',
  });
  expect(h.logInfo).toHaveBeenCalledWith('remote-desktop host ice-error', {
    attempt: 'attempt-',
    errorCode: 701,
    serverKind: 'turn',
    transportKind: 'udp',
  });
  diagnostic(event(), 'lease', {
    event: 'slow-heartbeat',
    attemptId: 'attempt-1234567890',
    elapsedMs: 6000,
    skipped: 2,
    detail: 'secret-password',
  });
  expect(h.logInfo).toHaveBeenCalledWith('remote-desktop host slow heartbeat', {
    path: 'channel',
    attempt: 'attempt-',
    elapsedMs: 6000,
    skipped: 2,
  });
  expect(JSON.stringify(h.logInfo.mock.calls)).not.toMatch(
    /198\.51\.100\.9|relay-b\.secret\.test|relay-a\.secret\.test|secret-password/,
  );

  h.logInfo.mockClear();
  const directOffer = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    false,
    'direct-attempt',
    { peerDeviceId: 'secret-peer-device-id', route: 'direct' },
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await flush();
  const directCommand = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), directCommand.id, 'answer');
  await directOffer;
  expect(h.logInfo).toHaveBeenCalledWith(
    'remote-desktop host ice',
    expect.objectContaining({
      attempt: 'direct-a',
      configOutcome: 'skipped-direct',
      configKind: 'stun',
      selectionKind: 'direct',
      requestedRoute: 'direct',
      iceTransportPolicy: 'all',
      hasTurn: false,
      turnUrlCount: 0,
    }),
  );
});

it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED on locked Windows offer and frame without lock-screen service', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('locked');
  await h.deps.capabilities();

  h.source = Promise.resolve([]);
  const emptyOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(emptyOffer).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'offer', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.logWarn.mockClear();
  h.source = Promise.reject(new Error('Failed to get sources'));
  h.source.catch(() => {});
  const failedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(failedOffer).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'offer', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.lockState.mockClear();
  h.source = Promise.reject(new Error('DESKTOP_DISPLAY_MISSING'));
  h.source.catch(() => {});
  const missingDisplayOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(missingDisplayOffer).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
  expect(h.lockState).not.toHaveBeenCalled();

  let resolveLock!: (value: 'locked' | 'unlocked' | 'unavailable') => void;
  h.lockState.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveLock = resolve;
      }),
  );
  h.source = Promise.resolve([]);
  const expiredOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await vi.waitFor(() => expect(resolveLock).toBeTypeOf('function'));
  h.lease = 'other-lease';
  resolveLock('locked');
  await expect(expiredOffer).rejects.toThrow('DESKTOP_LEASE_EXPIRED');

  h.lease = 'lease';
  h.logWarn.mockClear();
  h.lockState.mockResolvedValue('locked');
  h.source = Promise.resolve([]);
  await expect(h.deps.frame('1', false, 'lease')).rejects.toThrow(
    'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  );
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'frame', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.source = Promise.reject(new Error('Failed to get sources'));
  h.source.catch(() => {});
  await expect(h.deps.frame('1', false, 'lease')).rejects.toThrow(
    'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  );

  h.logWarn.mockClear();
  h.source = Promise.resolve([
    { id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => true } },
  ]);
  await expect(h.deps.frame('1', false, 'lease')).rejects.toThrow(
    'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  );
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'frame', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.logWarn.mockClear();
  h.lockState.mockReset();
  h.lockState
    .mockResolvedValueOnce('unavailable')
    .mockResolvedValueOnce('locked')
    .mockResolvedValue('locked');
  h.source = Promise.resolve([
    {
      id: 'screen:1',
      display_id: '1',
      thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('black-frame') },
    },
  ]);
  await expect(h.deps.frame('1', false, 'lease')).resolves.toBe(
    Buffer.from('black-frame').toString('base64'),
  );
  await expect(h.deps.frame('1', false, 'lease')).rejects.toThrow(
    'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  );
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'frame', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.logWarn.mockClear();
  h.source = null;
  const lockedSourceOffer = offer();
  const lockedOwner = h.owner;
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(lockedOwner));
  await expect(lockedSourceOffer).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  expect(lockedOwner.send).not.toHaveBeenCalledWith(
    DESKTOP_LOCAL.COMMAND,
    expect.objectContaining({ op: 'offer' }),
  );
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'offer', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.logWarn.mockClear();
  h.lockState.mockResolvedValueOnce('unlocked').mockResolvedValueOnce('locked');
  h.source = null;
  const hostFailedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const hostFailedCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), hostFailedCmd.id, {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
  await expect(hostFailedOffer).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture requires lock-screen service on locked Windows desktop',
    { op: 'offer', windowsSupport: 'missing', lockState: 'locked' },
  );

  h.lockState.mockClear();
  h.lockState.mockResolvedValue('unlocked');
  const audioFailedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  expect(h.lockState).toHaveBeenCalledTimes(1);
  const audioFailedCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), audioFailedCmd.id, {
    error: 'DESKTOP_AUDIO_UNAVAILABLE',
  });
  await expect(audioFailedOffer).rejects.toThrow('DESKTOP_AUDIO_UNAVAILABLE');
  expect(h.lockState).toHaveBeenCalledTimes(1);

  h.lockState.mockClear();
  const stoppedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  expect(h.lockState).toHaveBeenCalledTimes(1);
  const stoppedCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), stoppedCmd.id, {
    error: 'DESKTOP_VIDEO_STOPPED',
  });
  await expect(stoppedOffer).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  expect(h.lockState).toHaveBeenCalledTimes(1);
});

it('accepts GPU teardown only for the current host, lease and offer', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32', env: {} });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('unlocked');
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } }, 'sdp',
    { fps: 30, quality: 'auto', audio: false }, false, 'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const cmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), cmd.id, 'answer');
  await expect(pending).resolves.toBe('answer');
  const gpu = h.handlers.get(DESKTOP_LOCAL.GPU_CAPTURE);
  const { WindowsGpuCapture } = await import('../gpuCapture');
  const stop = vi.spyOn(WindowsGpuCapture.prototype, 'stop');
  try {
    await expect(gpu(event(), 'wrong', 'stop', cmd.id)).rejects.toThrow();
    await expect(gpu(event(), h.lease, 'stop', 'earlier')).resolves.toBe(false);
    expect(stop).not.toHaveBeenCalled();
    await expect(gpu(event(), h.lease, 'stop', cmd.id)).resolves.toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    await expect(gpu(event(), h.lease, true)).rejects.toThrow();
  } finally {
    stop.mockRestore();
  }
});

it('defaults to GPU and refreshes only the leased display for fallback', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32', env: {} });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('unlocked');
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } }, 'sdp',
    { fps: 30, quality: 'auto', audio: true }, false, 'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const cmd = h.owner.send.mock.lastCall[1];
  expect(cmd.gpuCapture).toBe(true);
  const fallback = h.handlers.get(DESKTOP_LOCAL.GPU_CAPTURE);
  await expect(fallback(event(), 'wrong-lease', true)).rejects.toThrow();
  h.source = Promise.resolve([
    { id: 'screen:other', display_id: '2' },
    { id: 'screen:replacement', display_id: '1' },
  ]);
  await expect(fallback(event(), h.lease, true)).resolves.toBe('screen:replacement');
  const grant = h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const respond = vi.fn();
  grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: true }, respond);
  expect(respond).toHaveBeenCalledWith({
    video: { id: 'screen:replacement', display_id: '1' }, audio: 'loopback',
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), cmd.id, 'answer');
  await expect(pending).resolves.toBe('answer');
});

it('binds GPU video by display and grants only host-frame loopback for a missing Windows ID', async () => {
  vi.stubGlobal('process', {
    ...process, platform: 'win32', env: { ...process.env, XDT_REMOTE_DESKTOP_GPU_CAPTURE: '1' },
  });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('unlocked');
  h.source = Promise.resolve([{ id: 'screen:0:0', display_id: '' }]);
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } }, 'sdp',
    { fps: 30, quality: 'auto', audio: true }, false, 'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const cmd = h.owner.send.mock.lastCall[1];
  expect(cmd).toMatchObject({ gpuCapture: true, sourceId: undefined, nativeCapture: false });
  const grant = h.owner.session.setDisplayMediaRequestHandler.mock.calls[0][0];
  const respond = vi.fn();
  grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: false }, respond);
  expect(respond).toHaveBeenLastCalledWith({});
  grant({ frame: h.owner.mainFrame, videoRequested: true, audioRequested: true }, respond);
  expect(respond).toHaveBeenLastCalledWith({ video: h.owner.mainFrame, audio: 'loopback' });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), cmd.id, 'answer');
  await expect(pending).resolves.toBe('answer');
});

it('does not misclassify unlocked Windows capture or ready lock-screen service', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('unlocked');
  await h.deps.capabilities();

  h.source = null;
  const unlockedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const cmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), cmd.id, 'answer');
  await expect(unlockedOffer).resolves.toBe('answer');
  expect(h.lockState).toHaveBeenCalledTimes(1);

  h.source = null;
  const unlockedHostFailOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const unlockedHostFailCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), unlockedHostFailCmd.id, {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
  await expect(unlockedHostFailOffer).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop host capture failed on Windows',
    {
      op: 'offer',
      windowsSupport: 'missing',
      lockState: 'unlocked',
      code: 'DESKTOP_VIDEO_UNAVAILABLE',
    },
  );

  h.source = Promise.resolve([
    { id: 'screen:1', display_id: '1', thumbnail: { isEmpty: () => true } },
  ]);
  await expect(h.deps.frame('1', false, 'lease')).resolves.toBeNull();

  h.source = Promise.resolve([{ id: 'screen:0:0', display_id: '' }]);
  h.getSources.mockClear();
  h.getSources.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    h.source = Promise.resolve([
      { id: 'screen:2', display_id: '2' },
      { id: 'screen:1', display_id: '1' },
    ]);
  });
  const resumedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await vi.advanceTimersByTimeAsync(249);
  expect(h.getSources).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await waitForHostOffer();
  const resumedCmd = h.owner.send.mock.lastCall[1];
  expect(resumedCmd.sourceId).toBe('screen:1');
  expect(h.getSources).toHaveBeenLastCalledWith(
    expect.objectContaining({ thumbnailSize: { width: 1, height: 1 } }),
  );
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), resumedCmd.id, 'answer');
  await expect(resumedOffer).resolves.toBe('answer');

  h.source = Promise.resolve([]);
  const noSourceOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(noSourceOffer).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop capture source unavailable on Windows',
    { op: 'offer', windowsSupport: 'missing', lockState: 'unlocked' },
  );
  await expect(h.deps.frame('1', false, 'lease')).resolves.toBeNull();

  h.lockState.mockRejectedValueOnce(new Error('probe failed'));
  h.source = Promise.resolve([]);
  const probeFailedOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await expect(probeFailedOffer).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');

  h.lockState.mockClear();
  h.windowsSupport.mockResolvedValue('ready');
  h.lockState.mockResolvedValue('locked');
  h.source = Promise.resolve([]);
  const readyOffer = offer();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const readyCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), readyCmd.id, 'answer');
  await expect(readyOffer).resolves.toBe('answer');
  expect(h.lockState).not.toHaveBeenCalled();
});

it('falls back to display capture on unlocked Windows when native cursor overlay capture fails', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  h.windowsSupport.mockResolvedValue('ready');
  h.lockState.mockResolvedValue('unlocked');
  await h.deps.capabilities();

  h.source = null;
  h.logWarn.mockClear();
  const fallbackOffer = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const initialCmd = h.owner.send.mock.lastCall[1];
  expect(initialCmd).toMatchObject({
    op: 'offer',
    nativeCapture: true,
    cursorOverlay: true,
    sourceId: 'screen:1',
  });
  h.owner.send.mockClear();
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), initialCmd.id, {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
  await vi.waitFor(() => {
    expect(h.logWarn).toHaveBeenCalledWith(
      'remote-desktop host native capture failed on Windows',
      {
        op: 'offer',
        windowsSupport: 'ready',
        lockState: 'unlocked',
        code: 'DESKTOP_VIDEO_UNAVAILABLE',
        fallback: true,
      },
    );
  });
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const retryCmd = h.owner.send.mock.lastCall[1];
  expect(retryCmd).toMatchObject({
    op: 'offer',
    nativeCapture: true,
    cursorOverlay: false,
    sourceId: 'screen:1',
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), retryCmd.id, 'fallback-answer');
  await expect(fallbackOffer).resolves.toBe('fallback-answer');
  h.owner.send.mockClear();
  h.powerHandlers.get('lock-screen')!();
  expect(h.owner.send).toHaveBeenCalledWith(
    DESKTOP_LOCAL.COMMAND,
    expect.objectContaining({ op: 'capture-reset', lease: h.lease }),
  );

  h.logWarn.mockClear();
  h.lockState.mockResolvedValue('locked');
  const lockedFallbackOffer = h.deps.offer(
    { lease: h.lease, display: { id: '1' } },
    'sdp',
    undefined,
    true,
    'attempt',
  );
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const lockedInitialCmd = h.owner.send.mock.lastCall[1];
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), lockedInitialCmd.id, {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
  await expect(lockedFallbackOffer).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(h.logWarn).toHaveBeenCalledWith(
    'remote-desktop host native capture failed on Windows',
    {
      op: 'offer',
      windowsSupport: 'ready',
      lockState: 'locked',
      code: 'DESKTOP_VIDEO_UNAVAILABLE',
      fallback: false,
    },
  );

  h.nativeFrame.mockResolvedValueOnce(null);
  h.lockState.mockResolvedValue('unlocked');
  h.source = Promise.resolve([
    {
      id: 'screen:1',
      display_id: '1',
      thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('fallback-jpeg') },
    },
  ]);
  await expect(h.deps.frame('1', true, 'lease')).resolves.toBe(
    Buffer.from('fallback-jpeg').toString('base64'),
  );

  h.nativeFrame.mockResolvedValueOnce(null);
  h.lockState.mockResolvedValue('locked');
  await expect(h.deps.frame('1', true, 'lease')).resolves.toBeNull();
});

it(
  'locks instead of covering on remote exit when host privacy screen is disabled on macOS and Linux',
  async () => {
    h.lockDesktopScreen.mockClear();
    h.coverRemoteDesktopExit.mockClear();
    h.coverDesktopLockFailure.mockClear();
    h.awayEnabled = false;
    expect(h.deps.exitProtection()).toBe('lock');
    const offOutcome = await h.deps.protectOnExit(() => true, new AbortController().signal);
    expect(offOutcome).toBeUndefined();
    expect(h.lockDesktopScreen).toHaveBeenCalledTimes(1);
    expect(h.coverRemoteDesktopExit).not.toHaveBeenCalled();
    expect(h.coverDesktopLockFailure).not.toHaveBeenCalled();

    h.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
    await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).resolves.toBeUndefined();
    expect(h.coverDesktopLockFailure).toHaveBeenCalledTimes(1);

    h.coverDesktopLockFailure.mockClear();
    h.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
    h.coverDesktopLockFailure.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).rejects.toThrow(
      'DESKTOP_LOCK_FAILED',
    );

    h.coverDesktopLockFailure.mockClear();
    const cancelled = new AbortController();
    h.lockDesktopScreen.mockImplementationOnce(async () => {
      cancelled.abort();
      throw new Error('DESKTOP_LEASE_EXPIRED');
    });
    await expect(h.deps.protectOnExit(() => true, cancelled.signal)).rejects.toThrow(
      'DESKTOP_LEASE_EXPIRED',
    );
    expect(h.coverDesktopLockFailure).not.toHaveBeenCalled();

    h.lockDesktopScreen.mockClear();
    h.awayEnabled = true;
    expect(h.deps.exitProtection()).toBe('privacy-screen');
    const onOutcome = await h.deps.protectOnExit(() => true, new AbortController().signal);
    expect(onOutcome).toBe('covered');
    expect(h.coverRemoteDesktopExit).toHaveBeenCalledTimes(1);
    expect(h.lockDesktopScreen).not.toHaveBeenCalled();

    const linuxCover = vi.spyOn(LinuxPrivacyScreen.prototype, 'coverOnExit').mockResolvedValue(undefined);
    try {
      vi.stubGlobal('process', { ...process, platform: 'linux' });
      h.awayEnabled = false;
      h.linuxPrivacyAvailable = true;
      h.lockDesktopScreen.mockClear();
      h.coverDesktopLockFailure.mockClear();
      expect(h.deps.exitProtection()).toBe('lock');
      await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).resolves.toBeUndefined();
      expect(h.lockDesktopScreen).toHaveBeenCalledTimes(1);
      expect(linuxCover).not.toHaveBeenCalled();

      h.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
      await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).resolves.toBeUndefined();
      expect(linuxCover).toHaveBeenCalledTimes(1);
      expect(h.coverDesktopLockFailure).not.toHaveBeenCalled();

      linuxCover.mockClear();
      h.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
      linuxCover.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
      await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).rejects.toThrow(
        'DESKTOP_LOCK_FAILED',
      );
      expect(linuxCover).toHaveBeenCalledTimes(1);

      linuxCover.mockClear();
      const linuxCancelled = new AbortController();
      h.lockDesktopScreen.mockImplementationOnce(async () => {
        linuxCancelled.abort();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      });
      await expect(h.deps.protectOnExit(() => true, linuxCancelled.signal)).rejects.toThrow(
        'DESKTOP_LEASE_EXPIRED',
      );
      expect(linuxCover).not.toHaveBeenCalled();

      h.linuxPrivacyAvailable = false;
      expect(h.deps.exitProtection()).toBeUndefined();
      h.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
      await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).rejects.toThrow(
        'DESKTOP_LOCK_FAILED',
      );
      expect(linuxCover).not.toHaveBeenCalled();

      h.linuxPrivacyAvailable = true;
      h.awayEnabled = true;
      h.lockDesktopScreen.mockClear();
      expect(h.deps.exitProtection()).toBe('privacy-screen');
      await expect(h.deps.protectOnExit(() => true, new AbortController().signal)).resolves.toBe('covered');
      expect(linuxCover).toHaveBeenCalledTimes(1);
      expect(h.lockDesktopScreen).not.toHaveBeenCalled();
    } finally {
      linuxCover.mockRestore();
      h.awayEnabled = false;
      h.linuxPrivacyAvailable = false;
    }
  },
);

it('uses native capture on macOS when exclusions exist before offer or appear mid-session without cursorOverlay', async () => {
  const platform = process.platform;
  const getSystemVersion = process.getSystemVersion;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'getSystemVersion', {
    value: () => '15.0',
    configurable: true,
  });
  const maskExcludedSpy = vi
    .spyOn(PrivacyScreen.prototype, 'set')
    .mockImplementation(async function (this: PrivacyScreen, enabled: boolean) {
      const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
      excluded(enabled ? [4242] : []);
    });
  const maskStopSpy = vi.spyOn(PrivacyScreen.prototype, 'stop').mockImplementation(function (
    this: PrivacyScreen,
  ) {
    const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
    excluded([]);
  });
  try {
    h.source = Promise.resolve([{ id: 'screen:1', display_id: '1' }]);
    setAwayCaptureExcludedWindows([9001]);
    const preExcludedOffer = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      undefined,
      false,
      'pre-excluded',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const firstOffer = h.owner.send.mock.calls.at(-1)[1];
    expect(firstOffer).toMatchObject({
      op: 'offer',
      nativeCapture: true,
      preferNativeVideo: true,
      cursorOverlay: false,
    });
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), firstOffer.id, 'answer');
    await preExcludedOffer;
    h.deps.stopVideo();

    setAwayCaptureExcludedWindows([]);
    const unexcludedOffer = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      undefined,
      false,
      'mid-session-away',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const secondOffer = h.owner.send.mock.calls.at(-1)[1];
    expect(secondOffer).toMatchObject({
      op: 'offer',
      nativeCapture: true,
      cursorOverlay: false,
    });
    expect(secondOffer.preferNativeVideo).toBeUndefined();
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), secondOffer.id, 'answer');
    await unexcludedOffer;

    setAwayCaptureExcludedWindows([9002]);
    expect(h.owner.send.mock.calls.at(-1)[1]).toMatchObject({
      op: 'capture-reset',
      lease: h.lease,
    });
    h.deps.stopVideo();

    setAwayCaptureExcludedWindows([]);
    h.preparePrivacy.mockClear();
    const hd60 = { fps: 60 as const, quality: 'hd' as const, audio: false };
    const privacyOffer = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      hd60,
      false,
      'mid-session-privacy',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await waitForHostOffer();
    const thirdOffer = h.owner.send.mock.calls.at(-1)[1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), thirdOffer.id, 'answer');
    await privacyOffer;

    const resetCallsBefore = h.owner.send.mock.calls.filter(
      ([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'capture-reset',
    ).length;
    await h.deps.privacyScreen(true, () => true);
    expect(h.preparePrivacy).toHaveBeenCalledWith('1', hd60, false);
    const resetCallsAfter = h.owner.send.mock.calls.filter(
      ([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'capture-reset',
    );
    expect(resetCallsAfter).toHaveLength(resetCallsBefore + 1);
    expect(resetCallsAfter.at(-1)?.[1]).toMatchObject({
      op: 'capture-reset',
      lease: h.lease,
    });
  } finally {
    h.deps.stopPrivacyScreen();
    setAwayCaptureExcludedWindows([]);
    h.deps.stopVideo();
    maskExcludedSpy.mockRestore();
    maskStopSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'getSystemVersion', {
      value: getSystemVersion,
      configurable: true,
    });
  }
});

it('pauses NATIVE_FRAME while macOS privacy screen prepares and logs structured failure codes', async () => {
  const platform = process.platform;
  const getSystemVersion = process.getSystemVersion;
  const maskSetSpy = vi.spyOn(PrivacyScreen.prototype, 'set').mockResolvedValue(undefined);
  const maskStopSpy = vi.spyOn(PrivacyScreen.prototype, 'stop').mockImplementation(() => {});
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'getSystemVersion', {
    value: () => '26.0',
    configurable: true,
  });
  try {
    h.nativeFrame.mockClear();
    h.logWarn.mockClear();
    const offer = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      { fps: 30, quality: 'auto', audio: false },
      true,
      'privacy-frame-pause',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await vi.waitFor(() =>
      expect(h.owner.send.mock.calls.some(([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'offer')).toBe(true),
    );
    const offerCmd = h.owner.send.mock.calls.at(-1)[1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offerCmd.id, 'answer');
    await offer;

    let releasePrepare!: () => void;
    h.preparePrivacy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releasePrepare = resolve;
        }),
    );
    const toggling = h.deps.privacyScreen(true, () => true);
    await vi.waitFor(() => expect(h.preparePrivacy).toHaveBeenCalledTimes(1));

    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease)).resolves.toBeNull();
    expect(h.nativeFrame).not.toHaveBeenCalled();

    releasePrepare();
    await toggling;

    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease)).resolves.toBe('frame');
    expect(h.nativeFrame).toHaveBeenCalledTimes(1);

    h.preparePrivacy.mockRejectedValueOnce(new Error('DESKTOP_VIDEO_UNAVAILABLE'));
    await expect(h.deps.privacyScreen(true, () => true)).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    expect(h.logWarn).toHaveBeenCalledWith('Failed to toggle privacy screen', {
      enabled: true,
      code: 'DESKTOP_VIDEO_UNAVAILABLE',
    });
  } finally {
    h.deps.stopPrivacyScreen();
    h.deps.stopVideo();
    maskSetSpy.mockRestore();
    maskStopSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'getSystemVersion', {
      value: getSystemVersion,
      configurable: true,
    });
  }
});

it('keeps NATIVE_FRAME paused and defers capture-reset until the latest overlapping macOS privacy toggle finishes', async () => {
  const platform = process.platform;
  const getSystemVersion = process.getSystemVersion;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'getSystemVersion', {
    value: () => '26.0',
    configurable: true,
  });
  let nextMaskId = 4242;
  const maskSetSpy = vi
    .spyOn(PrivacyScreen.prototype, 'set')
    .mockImplementation(async function (this: PrivacyScreen, enabled: boolean) {
      const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
      excluded(enabled ? [nextMaskId++] : []);
    });
  const maskStopSpy = vi
    .spyOn(PrivacyScreen.prototype, 'stop')
    .mockImplementation(function (this: PrivacyScreen) {
      const excluded = (this as unknown as { excluded: (ids: number[]) => void }).excluded;
      excluded([]);
    });
  try {
    h.nativeFrame.mockClear();
    h.source = Promise.resolve([{ id: 'screen:1', display_id: '1' }]);
    const offer = h.deps.offer(
      { lease: h.lease, display: { id: '1' } },
      'sdp',
      { fps: 30, quality: 'auto', audio: false },
      false,
      'overlapping-privacy-toggle',
    );
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
    await vi.waitFor(() =>
      expect(
        h.owner.send.mock.calls.some(
          ([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'offer',
        ),
      ).toBe(true),
    );
    const offerCmd = h.owner.send.mock.calls.at(-1)[1];
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), offerCmd.id, 'answer');
    await offer;

    let rejectFirstPrepare!: (error: Error) => void;
    let resolveSecondPrepare!: () => void;
    h.preparePrivacy
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstPrepare = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecondPrepare = resolve;
          }),
      );

    let firstCurrent = true;
    const firstEnable = h.deps.privacyScreen(true, () => firstCurrent);
    await vi.waitFor(() => expect(h.preparePrivacy).toHaveBeenCalledTimes(1));

    firstCurrent = false;
    await h.deps.privacyScreen(false, () => true);

    const secondEnable = h.deps.privacyScreen(true, () => true);
    await vi.waitFor(() => expect(h.preparePrivacy).toHaveBeenCalledTimes(2));

    rejectFirstPrepare(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    await expect(firstEnable).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');

    const resetsWhileSecondPreparing = h.owner.send.mock.calls.filter(
      ([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'capture-reset',
    );
    expect(resetsWhileSecondPreparing).toHaveLength(0);
    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease)).resolves.toBeNull();
    expect(h.nativeFrame).not.toHaveBeenCalled();

    resolveSecondPrepare();
    await secondEnable;

    const resetsAfterSecond = h.owner.send.mock.calls.filter(
      ([, cmd]: [unknown, { op?: string } | undefined]) => cmd?.op === 'capture-reset',
    );
    expect(resetsAfterSecond).toHaveLength(1);
    expect(resetsAfterSecond[0]?.[1]).toMatchObject({ op: 'capture-reset', lease: h.lease });
    await expect(h.handlers.get(DESKTOP_LOCAL.NATIVE_FRAME)(event(), h.lease)).resolves.toBe('frame');
    expect(h.nativeFrame).toHaveBeenCalledTimes(1);
  } finally {
    h.deps.stopPrivacyScreen();
    h.deps.stopVideo();
    maskSetSpy.mockRestore();
    maskStopSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'getSystemVersion', {
      value: getSystemVersion,
      configurable: true,
    });
  }
});

it('starts Windows source selection while the GPU capture page loads, then waits for registration', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32', env: {} });
  h.windowsSupport.mockResolvedValue('missing');
  h.lockState.mockResolvedValue('unlocked');
  const pending = h.deps.offer(
    { lease: h.lease, display: { id: '1' } }, 'sdp',
    { fps: 30, quality: 'auto', audio: true }, false, 'attempt',
  );
  await vi.waitFor(() => expect(h.getSources).toHaveBeenCalledOnce());
  expect(h.owner.send).not.toHaveBeenCalled();
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event());
  await waitForHostOffer();
  const cmd = h.owner.send.mock.lastCall[1];
  expect(cmd).toMatchObject({ gpuCapture: true, sourceId: 'screen:1' });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(), cmd.id, 'answer');
  await expect(pending).resolves.toBe('answer');
});

it('scopes secondary capture startup failures and early capture-stop to the reserved lease', async () => {
  const { screen } = await import('electron');
  vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
    {
      id: 1,
      label: 'DP-1',
      scaleFactor: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    {
      id: 2,
      label: 'DP-2',
      scaleFactor: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    },
  ] as any);
  h.activeLeases.add('lease-1');
  h.activeLeases.add('lease-2');
  h.source = Promise.resolve([
    { id: 'screen:1', display_id: '1' },
    { id: 'screen:2', display_id: '2' },
  ]);

  const offer1 = h.deps.offer(
    { lease: 'lease-1', display: { id: '1' } },
    'sdp-1',
    undefined,
    false,
    'attempt-1',
  );
  const win1 = h.windows[h.windows.length - 1];
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win1));
  await vi.waitFor(() => {
    expect(win1.send).toHaveBeenCalledWith(
      DESKTOP_LOCAL.COMMAND,
      expect.objectContaining({ op: 'offer', lease: 'lease-1' }),
    );
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win1), win1.send.mock.lastCall[1].id, 'answer-1');
  await expect(offer1).resolves.toBe('answer-1');

  const offer2 = h.deps.offer(
    { lease: 'lease-2', display: { id: '2' } },
    'sdp-2',
    undefined,
    false,
    'attempt-2',
  );
  const win2 = h.windows[h.windows.length - 1];
  expect(win2).not.toBe(win1);
  win2.fail();
  await expect(offer2).rejects.toThrow();

  expect(h.stopLeaseById).toHaveBeenCalledWith('lease-2', 'capture-exited');
  expect(h.stop).not.toHaveBeenCalled();
  expect(win1.dead).toBe(false);
  expect(win2.dead).toBe(true);
  expect(h.activeLeases.has('lease-1')).toBe(true);
  expect(h.activeLeases.has('lease-2')).toBe(false);
  expect(() => h.handlers.get(DESKTOP_LOCAL.VIEW_HEARTBEAT)(event(win1), 'lease-1')).not.toThrow();

  h.stopLeaseById.mockClear();
  h.activeLeases.add('lease-3');
  let resolveIce!: (servers: any[]) => void;
  h.iceConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveIce = resolve;
      }),
  );
  const offer3 = h.deps.offer(
    { lease: 'lease-3', display: { id: '2' } },
    'sdp-3',
    undefined,
    false,
    'attempt-3',
  );
  const win3 = h.windows[h.windows.length - 1];
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win3));
  await vi.waitFor(() => expect(resolveIce).toBeTypeOf('function'));
  h.handlers.get(DESKTOP_LOCAL.CAPTURE_STOP)(event(win3));
  resolveIce([]);
  await expect(offer3).rejects.toThrow('DESKTOP_LEASE_EXPIRED');

  expect(h.stopLeaseById).toHaveBeenCalledWith('lease-3', 'capture-stop');
  expect(h.stop).not.toHaveBeenCalled();
  expect(win1.dead).toBe(false);
  expect(win3.dead).toBe(true);
  expect(h.activeLeases.has('lease-1')).toBe(true);
  expect(h.activeLeases.has('lease-3')).toBe(false);
});

it('scopes Windows native-capture fallback startup failures on the primary slot without stopping siblings', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  const { screen } = await import('electron');
  vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
    {
      id: 1,
      label: 'DP-1',
      scaleFactor: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    {
      id: 2,
      label: 'DP-2',
      scaleFactor: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    },
  ] as any);
  h.windowsSupport.mockResolvedValue('ready');
  h.lockState.mockResolvedValue('unlocked');
  h.source = Promise.resolve([
    { id: 'screen:1', display_id: '1' },
    { id: 'screen:2', display_id: '2' },
  ]);
  h.activeLeases.add('lease-1');
  h.activeLeases.add('lease-2');

  const offer1 = h.deps.offer(
    { lease: 'lease-1', display: { id: '1' } },
    'sdp-1',
    undefined,
    false,
    'attempt-1',
  );
  const win1 = h.windows[h.windows.length - 1];
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win1));
  await vi.waitFor(() => {
    expect(win1.send).toHaveBeenCalledWith(
      DESKTOP_LOCAL.COMMAND,
      expect.objectContaining({ op: 'offer', lease: 'lease-1' }),
    );
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win1), win1.send.mock.lastCall[1].id, 'answer-1');
  await expect(offer1).resolves.toBe('answer-1');

  const offer2 = h.deps.offer(
    { lease: 'lease-2', display: { id: '2' } },
    'sdp-2',
    undefined,
    false,
    'attempt-2',
  );
  const win2 = h.windows[h.windows.length - 1];
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win2));
  await vi.waitFor(() => {
    expect(win2.send).toHaveBeenCalledWith(
      DESKTOP_LOCAL.COMMAND,
      expect.objectContaining({ op: 'offer', lease: 'lease-2' }),
    );
  });
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win2), win2.send.mock.lastCall[1].id, 'answer-2');
  await expect(offer2).resolves.toBe('answer-2');

  h.activeLeases.delete('lease-1');
  h.deps.stopVideo('lease-1');
  expect(win1.dead).toBe(true);
  expect(win2.dead).toBe(false);

  h.activeLeases.add('lease-3');
  const offer3 = h.deps.offer(
    { lease: 'lease-3', display: { id: '1' } },
    'sdp-3',
    undefined,
    true,
    'attempt-3',
  );
  const win3 = h.windows[h.windows.length - 1];
  h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win3));
  await vi.waitFor(() => {
    expect(win3.send).toHaveBeenCalledWith(
      DESKTOP_LOCAL.COMMAND,
      expect.objectContaining({ op: 'offer', lease: 'lease-3' }),
    );
  });
  const windowsBeforeFallback = h.windows.length;
  h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win3), win3.send.mock.lastCall[1].id, {
    error: 'DESKTOP_VIDEO_UNAVAILABLE',
  });
  await vi.waitFor(() => expect(h.windows.length).toBeGreaterThan(windowsBeforeFallback));
  const fallbackWin = h.windows[h.windows.length - 1];
  fallbackWin.fail();
  await expect(offer3).rejects.toThrow();

  expect(h.stopLeaseById).toHaveBeenCalledWith('lease-3', 'capture-exited');
  expect(h.stop).not.toHaveBeenCalled();
  expect(win2.dead).toBe(false);
  expect(fallbackWin.dead).toBe(true);
  expect(h.activeLeases.has('lease-2')).toBe(true);
  expect(h.activeLeases.has('lease-3')).toBe(false);
});

it.each([true, false])(
  'advertises Windows displayModes (%s) and settles temporary Windows resolution via waitForWindowsDisplay',
  async (available) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { setDesktopDisplayMode, waitForWindowsDisplay, windowsDisplayModesAvailable } =
      await import('../inputHost');
    vi.mocked(windowsDisplayModesAvailable).mockResolvedValueOnce(available);
    vi.mocked(setDesktopDisplayMode).mockResolvedValue(undefined);
    vi.mocked(waitForWindowsDisplay).mockClear();
    try {
      const settings = await import('../../device-link/settings-store.desktop');
      vi.spyOn(settings, 'readDeviceLinkSettings').mockReturnValue({
        remoteDesktopEnabled: true,
        remoteControlEnabled: true,
      } as ReturnType<typeof settings.readDeviceLinkSettings>);
      expect((await h.deps.capabilities()).displayModes).toBe(available);

      const guard = vi.fn();
      const expected = { width: 1920, height: 1080 };
      await h.deps.resolution('1', '192001080', guard, expected);
      expect(waitForWindowsDisplay).toHaveBeenCalledWith('1', expected, guard, {
        requirePresent: true,
      });

      await h.deps.restoreResolution('1', '384002160', guard, { width: 3840, height: 2160 });
      expect(waitForWindowsDisplay).toHaveBeenLastCalledWith('1', { width: 3840, height: 2160 }, guard);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  },
);

it('matches Windows display-metrics-changed against physical dimensions with DPI rounding tolerance', () => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  h.stop.mockClear();
  h.geometryMatches.mockClear();
  try {
    const onMetrics = h.screenHandlers.get('display-metrics-changed');
    const scaledDisplay = {
      id: 1,
      scaleFactor: 1.5,
      size: { width: 1707, height: 960 },
      bounds: { x: 0, y: 0, width: 1707, height: 960 },
    };

    h.geometryMatches.mockReturnValueOnce(true);
    onMetrics({}, scaledDisplay, ['bounds', 'workArea', 'scaleFactor']);
    expect(h.geometryMatches).toHaveBeenLastCalledWith('1', 2561, 1440, 2);
    expect(h.stop).not.toHaveBeenCalled();

    h.geometryMatches.mockReturnValueOnce(false);
    onMetrics({}, scaledDisplay, ['bounds']);
    expect(h.stop).toHaveBeenCalledTimes(1);

    h.stop.mockClear();
    onMetrics({}, scaledDisplay, ['rotation']);
    expect(h.stop).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

it('keeps existing multi-display video slots untouched when a third liveScreen lease sends an offer', async () => {
  const { createServer } = await import('node:http');
  const openResponses = new Set<import('node:http').ServerResponse>();
  const server = createServer((_req, res) => {
    openResponses.add(res);
    res.on('close', () => openResponses.delete(res));
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.flushHeaders();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Expected TCP address');
  }
  const streamUrl = `http://127.0.0.1:${address.port}/stream`;

  registerRemoteDesktopIpc(undefined, undefined, () => ({
    list: async () => [
      {
        plugin: 'sim',
        pluginName: 'Simulator',
        id: 'UDID-1',
        name: 'iPhone',
        platform: 'ios' as const,
        state: 'running' as const,
        taskIds: [],
      },
    ],
    open: async () => ({
      url: streamUrl,
      screen: {
        plugin: 'sim',
        id: 'UDID-1',
        name: 'iPhone',
        state: 'running' as const,
        platform: 'ios' as const,
        width: 390,
        height: 844,
        cornerRadius: 0,
        maxTouches: 1,
        keyboard: false,
        buttons: [],
      },
    }),
    input: async () => {},
    control: async () => {},
    close: async () => {},
  }));

  try {
    h.source = Promise.resolve([
      { id: 'screen:1', display_id: '1' },
      { id: 'screen:2', display_id: '2' },
    ]);
    h.activeLeases.add('lease-1');
    h.activeLeases.add('lease-2');
    h.activeLeases.add('lease-live');

    const offer1 = h.deps.offer(
      { lease: 'lease-1', display: { id: '1' } },
      'sdp-1',
      undefined,
      false,
      'attempt-1',
    );
    const win1 = h.windows[h.windows.length - 1];
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win1));
    await vi.waitFor(() => {
      expect(win1.send).toHaveBeenCalledWith(
        DESKTOP_LOCAL.COMMAND,
        expect.objectContaining({ op: 'offer', lease: 'lease-1' }),
      );
    });
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win1), win1.send.mock.lastCall[1].id, 'answer-1');
    await expect(offer1).resolves.toBe('answer-1');

    const offer2 = h.deps.offer(
      { lease: 'lease-2', display: { id: '2' } },
      'sdp-2',
      undefined,
      false,
      'attempt-2',
    );
    const win2 = h.windows[h.windows.length - 1];
    expect(win2).not.toBe(win1);
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(win2));
    await vi.waitFor(() => {
      expect(win2.send).toHaveBeenCalledWith(
        DESKTOP_LOCAL.COMMAND,
        expect.objectContaining({ op: 'offer', lease: 'lease-2' }),
      );
    });
    h.handlers.get(DESKTOP_LOCAL.REPLY)(event(win2), win2.send.mock.lastCall[1].id, 'answer-2');
    await expect(offer2).resolves.toBe('answer-2');

    await h.deps.liveScreens.open('sim', 'UDID-1', () => {});
    h.liveScreenLease = 'lease-live';

    const offerLive = h.deps.offer(
      { lease: 'lease-live', display: { id: 'live-screen' } },
      'sdp-live',
      undefined,
      false,
      'attempt-live',
    );
    const winLive = h.windows[h.windows.length - 1];
    expect(winLive).not.toBe(win1);
    expect(winLive).not.toBe(win2);
    h.handlers.get(DESKTOP_LOCAL.REGISTER)(event(winLive));
    await vi.waitFor(() => {
      expect(winLive.send).toHaveBeenCalledWith(
        DESKTOP_LOCAL.COMMAND,
        expect.objectContaining({ op: 'offer', liveScreen: true, lease: 'lease-live' }),
      );
    });
    h.handlers.get(DESKTOP_LOCAL.REPLY)(
      event(winLive),
      winLive.send.mock.lastCall[1].id,
      'answer-live',
    );
    await expect(offerLive).resolves.toBe('answer-live');

    expect(win1.dead).toBe(false);
    expect(win2.dead).toBe(false);
    expect(h.stop).not.toHaveBeenCalled();
    expect(() => h.handlers.get(DESKTOP_LOCAL.VIEW_HEARTBEAT)(event(win1), 'lease-1')).not.toThrow();
    expect(() => h.handlers.get(DESKTOP_LOCAL.VIEW_HEARTBEAT)(event(win2), 'lease-2')).not.toThrow();

    h.deps.stopVideo('lease-live');
    expect(winLive.dead).toBe(true);
    expect(win1.dead).toBe(false);
    expect(win2.dead).toBe(false);
  } finally {
    h.liveScreenLease = null;
    await h.deps.liveScreens.close?.();
    registerRemoteDesktopIpc();
    for (const res of openResponses) res.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('recovers a suspended live screen on explicit open while keeping polls and resume blocked', async () => {
  let nowMs = 10_000;
  let stuck = true;
  const ghost = (id: string) =>
    ({
      dir: `/plugins/${id}`,
      enabled: true,
      manifest: {
        id,
        name: `${id} name`,
        liveScreen: true,
        node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
      },
    }) as unknown as InstalledGhost;
  const request = vi.fn(async (instance: string, method: string) => {
    if (instance === 'other') {
      return { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' };
    }
    if (method === 'liveScreen.open') {
      return {
        ok: true as const,
        result: {
          ok: true,
          url: 'http://127.0.0.1:41234/live-screen/tok',
          screen: { platform: 'ios', width: 390, height: 844 },
        },
      };
    }
    if (method === 'liveScreen.close') {
      return { ok: true as const, result: { ok: true } };
    }
    return stuck
      ? { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' }
      : {
          ok: true as const,
          result: {
            ok: true,
            screens: [{ id: 'UDID-1', name: 'iPhone', platform: 'ios', state: 'running' }],
          },
        };
  });
  const liveScreenHost = new LiveScreenHost({
    plugins: () => [ghost('sim'), ghost('other')],
    request,
    locale: () => 'zh-CN',
    now: () => nowMs,
  });

  for (let i = 0; i < LIVE_SCREEN_LIST_TIMEOUT_SUSPEND_THRESHOLD; i += 1) {
    expect(await liveScreenHost.list()).toEqual([]);
    nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS;
  }
  const otherCallsAfterSuspend = request.mock.calls.filter(([id]) => id === 'other').length;
  expect(otherCallsAfterSuspend).toBe(LIVE_SCREEN_LIST_TIMEOUT_SUSPEND_THRESHOLD);

  registerRemoteDesktopIpc(undefined, undefined, () => liveScreenHost);
  try {
    stuck = false;
    await expect(h.deps.liveScreens.open('sim', 'UDID-1', () => {}, undefined, { resume: true }))
      .rejects.toThrow('DESKTOP_SCREEN_NOT_FOUND');
    expect(await h.deps.liveScreens.list()).toEqual([]);

    const opened = await h.deps.liveScreens.open('sim', 'UDID-1', () => {}, undefined);
    expect(opened.screen).toMatchObject({ plugin: 'sim', id: 'UDID-1', name: 'iPhone' });
    expect(request.mock.calls.filter(([id]) => id === 'other')).toHaveLength(
      otherCallsAfterSuspend,
    );
    expect((await h.deps.liveScreens.list()).map((item: { id: string }) => item.id)).toEqual([
      'UDID-1',
    ]);
  } finally {
    await h.deps.liveScreens.close?.();
    registerRemoteDesktopIpc();
  }
});
