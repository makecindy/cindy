import { EventEmitter } from 'node:events';
import { powerMonitor } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  windows: [] as any[],
  handlers: new Map<string, Function>(),
  calls: [] as any[],
  owner: 'a:1',
  debug: vi.fn(),
  loadIce: vi.fn(async (_peerDeviceId?: string) => ({ kind: 'stun' as const })),
  canUseDeviceLink: true,
  persistedMode: 'cloud',
  thumbnailResponder: null as null | ((...args: any[]) => Promise<any>),
  handOffFrame: vi.fn<(...args: any[]) => Promise<void>>(async () => {}),
  handBackToAgent: vi.fn<(...args: any[]) => void>(),
  /** The viewer's 「断开后保护这台电脑」 choice. */
  lockOnExit: false,
}));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  powerMonitor: new EventEmitter(),
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  clipboard: { readText: () => '', writeText: vi.fn() },
  nativeImage: {
    createFromBuffer: (buf: Buffer) => ({
      isEmpty: () => !buf || buf.byteLength === 0,
      toPNG: () => buf,
    }),
  },
  ipcMain: { on: vi.fn(), handle: (name: string, fn: Function) => fixture.handlers.set(name, fn) },
}));
vi.mock('../../region-screenshot/compose', () => ({
  handOffRemoteDesktopFrameToTask: (...args: any[]) => fixture.handOffFrame(...args),
  handBackRemoteDesktopToAgent: (...args: any[]) => fixture.handBackToAgent(...args),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: fixture.debug }),
}));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => fixture.owner,
  getPersistedAppSessionMode: () => fixture.persistedMode,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../appCapabilities', () => ({
  getAppCapabilities: () => ({ canUseDeviceLink: fixture.canUseDeviceLink }),
}));
vi.mock('../preferences', () => ({
  readViewerPreferences: () => ({
    audio: true,
    privacyScreen: false,
    hostMute: false,
    clipboardSync: false,
    lockOnExit: fixture.lockOnExit,
  }),
  writeViewerPreferences: async (_target: string, patch: object) => ({
    audio: true,
    privacyScreen: false,
    hostMute: false,
    clipboardSync: false,
    lockOnExit: false,
    ...patch,
  }),
}));
vi.mock('../../i18n.desktop', () => ({ t: (s: string) => s }));
vi.mock('../../device-link/index', () => ({
  getSelfDeviceId: () => 'local',
  getDeviceLinkStatus: () => 'online',
  getUnresponsiveDeviceIds: () => ['a'],
  remoteInvoke: vi.fn(async (...args: any[]) => {
    args[3]?.preSend?.();
    fixture.calls.push(args);
    if (args[1] === 'device-link:remote-desktop:thumbnail:v1' && fixture.thumbnailResponder) {
      return fixture.thumbnailResponder(...args);
    }
    return { ok: true, result: { lease: 'lease-' + args[0] } };
  }),
}));
vi.mock('../../remote-desktop/iceConfig', () => ({
  loadDesktopVideoIceConfig: (peerDeviceId?: string) => fixture.loadIce(peerDeviceId),
}));
vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: () => {},
  isTrustedTopLevelCindyRendererEvent: (event: any) => event.senderFrame === event.sender.mainFrame,
  isTrustedCindyRendererWindow: () => true,
}));
vi.mock('../../utils/ipcValidate', () => ({
  throwIpcError: (_code: string, message: string) => {
    throw new Error(message);
  },
}));
vi.mock('../../resource-usage-window/window', () => ({
  createResourceUsageWindow: () => {
    const window: any = new EventEmitter();
    const contents: any = new EventEmitter();
    let visible = false,
      destroyed = false;
    Object.assign(contents, {
      id: fixture.windows.length + 1,
      mainFrame: {},
      isDestroyed: () => destroyed,
      send: vi.fn(),
      setIgnoreMenuShortcuts: vi.fn(),
    });
    Object.assign(window, {
      webContents: contents,
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      isMinimized: () => false,
      isFullScreen: () => false,
      setTitle: vi.fn(),
      setFullScreen: vi.fn(),
      isMaximized: () => false,
      unmaximize: vi.fn(),
      getBounds: () => ({ x: 100, y: 100, width: 1000, height: 700 }),
      getContentBounds: () => ({ x: 100, y: 100, width: 1000, height: 680 }),
      getMinimumSize: () => [720, 420],
      setBounds: vi.fn(),
      restore: vi.fn(),
      moveTop: vi.fn(),
      focus: vi.fn(),
      isFocused: () => visible,
      show: () => {
        visible = true;
        window.emit('show');
      },
      hide: () => {
        visible = false;
        window.emit('hide');
      },
      destroy: () => {
        destroyed = true;
        window.emit('closed');
      },
    });
    fixture.windows.push(window);
    return window;
  },
}));
import { RemoteDesktopViewerWindows } from '../windows';
import { REMOTE_VIEWER } from '../../../shared/remoteDesktopViewer';
import { PluginLiveScreenViews } from '../pluginViews';
import { LIVE_SCREEN_RELAY } from '../../../shared/liveScreenView';
import { remoteInvoke } from '../../device-link/index';
let manager: RemoteDesktopViewerWindows;
afterEach(() => {
  manager?.reset();
  powerMonitor.removeAllListeners();
  fixture.windows = [];
  fixture.calls = [];
  fixture.handlers.clear();
  fixture.owner = 'a:1';
  fixture.canUseDeviceLink = true;
  fixture.lockOnExit = false;
  fixture.persistedMode = 'cloud';
  fixture.thumbnailResponder = null;
  fixture.handOffFrame.mockClear();
  fixture.handBackToAgent.mockClear();
  fixture.debug.mockClear();
  fixture.loadIce.mockClear();
  vi.restoreAllMocks();
});
const event = (win: any) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const call = (channel: string, win: any, ...args: unknown[]) =>
  fixture.handlers.get(channel)!(event(win), ...args);
it.each([
  ['DESKTOP_LEASE_EXPIRED', 'DESKTOP_LEASE_EXPIRED', 'DESKTOP_LEASE_EXPIRED'],
  ['DESKTOP_VIDEO_TIMEOUT', 'DESKTOP_VIDEO_TIMEOUT', 'DESKTOP_VIDEO_TIMEOUT'],
  ['DESKTOP_DISPLAY_MISSING', 'DESKTOP_DISPLAY_MISSING', 'DESKTOP_DISPLAY_MISSING'],
  ['DESKTOP_VIDEO_TIMEOUT private-text', 'UNKNOWN_ERROR', 'DESKTOP_UNAVAILABLE'],
])('records failed request %s without leaking its payload', async (error, code, exposedError) => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'private computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
  vi.mocked(remoteInvoke).mockRejectedValueOnce(new Error(error));
  await expect(
    call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: 'lease-a' }),
  ).rejects.toThrow(exposedError);
  expect(fixture.debug).toHaveBeenCalledWith(
    'desktop request failed',
    expect.objectContaining({
      operation: 'heartbeat',
      code,
      signaling: 'online',
      peerUnresponsive: true,
    }),
  );
  expect(JSON.stringify(fixture.debug.mock.calls)).not.toContain('lease-a');
  expect(JSON.stringify(fixture.debug.mock.calls)).not.toContain('private computer');
  expect(JSON.stringify(fixture.debug.mock.calls)).not.toContain('private-text');
});

it.each([-3600000, 3600000])(
  'measures request duration independently of a %s ms clock correction',
  async (jump) => {
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender);
    manager.register();
    manager.open(sender, { deviceId: 'a', name: 'A' });
    const win = fixture.windows[0];
    call(REMOTE_VIEWER.READY, win);
    call(REMOTE_VIEWER.PRESENTED, win);
    const { generation } = call(REMOTE_VIEWER.STATE, win);
    await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10000000);
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100);
    vi.mocked(remoteInvoke).mockImplementationOnce(async () => {
      wall.mockReturnValue(10000000 + jump);
      monotonic.mockReturnValue(350);
      throw new Error('INVOKE_TIMEOUT');
    });
    await expect(
      call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: 'lease-a' }),
    ).rejects.toThrow('INVOKE_TIMEOUT');
    expect(fixture.debug).toHaveBeenCalledWith(
      'desktop request failed',
      expect.objectContaining({
        startedAt: 10000000,
        at: 10000000 + jump,
        elapsedMs: 250,
      }),
    );
  },
);

it.each(['resolve', 'reject'])(
  'closes immediately while stop is pending and ignores its late %s',
  async (outcome) => {
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender);
    manager.register();
    manager.open(sender, { deviceId: 'a', name: 'A' });
    const win = fixture.windows[0];
    call(REMOTE_VIEWER.READY, win);
    call(REMOTE_VIEWER.PRESENTED, win);
    const { generation } = call(REMOTE_VIEWER.STATE, win);
    await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
    let settle!: () => void;
    vi.mocked(remoteInvoke).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = () =>
            outcome === 'resolve'
              ? resolve({ ok: true, result: {} })
              : reject(new Error('INVOKE_TIMEOUT'));
        }),
    );
    call(REMOTE_VIEWER.CLOSE, win, generation);
    expect(win.isVisible()).toBe(false);
    expect(call(REMOTE_VIEWER.STATE, win).active).toBe(false);
    manager.open(sender, { deviceId: 'a', name: 'A' });
    expect(win.isVisible()).toBe(true);
    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(win.isVisible()).toBe(true);
    expect(call(REMOTE_VIEWER.STATE, win).active).toBe(true);
  },
);
it('routes native close and the close shortcut to confirmation without ending the lease', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const state = call(REMOTE_VIEWER.STATE, win);
  const preventDefault = vi.fn();
  win.emit('close', { preventDefault });
  win.webContents.emit(
    'before-input-event',
    { preventDefault },
    {
      type: 'keyDown',
      code: 'KeyW',
      control: true,
    },
  );
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(win.webContents.send).toHaveBeenCalledWith(
    REMOTE_VIEWER.CLOSE_REQUESTED,
    state.generation,
  );
  expect(win.isVisible()).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win).active).toBe(true);
  await call(REMOTE_VIEWER.CLOSE, win, state.generation - 1);
  expect(win.isVisible()).toBe(true);
  await call(REMOTE_VIEWER.CLOSE, win, state.generation);
  expect(win.isVisible()).toBe(false);
  manager.open(sender, { deviceId: 'a', name: 'A' });
  await call(REMOTE_VIEWER.CLOSE, win, state.generation);
  expect(call(REMOTE_VIEWER.STATE, win).active).toBe(true);
  expect(win.isVisible()).toBe(true);
});
it('lets the focused remote keyboard own Cmd/Ctrl+W until focus is released', () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  const press = () => {
    const preventDefault = vi.fn();
    win.webContents.emit(
      'before-input-event',
      { preventDefault },
      { type: 'keyDown', code: 'KeyW', meta: true },
    );
    return preventDefault;
  };
  call(REMOTE_VIEWER.INPUT_FOCUS, win, generation, true);
  expect(win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
  expect(press()).not.toHaveBeenCalled();
  expect(win.webContents.send).not.toHaveBeenCalledWith(REMOTE_VIEWER.CLOSE_REQUESTED, generation);
  call(REMOTE_VIEWER.INPUT_FOCUS, win, generation, false);
  expect(win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
  expect(press()).toHaveBeenCalledOnce();
  expect(win.webContents.send).toHaveBeenCalledWith(REMOTE_VIEWER.CLOSE_REQUESTED, generation);
  call(REMOTE_VIEWER.INPUT_FOCUS, win, generation, true);
  win.emit('blur');
  expect(win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
  expect(press()).toHaveBeenCalledOnce();
});
it.each([
  [
    'a renderer crash',
    (win: any) => win.webContents.emit('render-process-gone', {}, { reason: 'crashed' }),
  ],
  [
    'a main-frame navigation',
    (win: any) => win.webContents.emit('did-start-navigation', {}, 'about:blank', false, true),
  ],
])('restores the local close shortcut after %s retires a captured viewer', (_name, retire) => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  call(REMOTE_VIEWER.INPUT_FOCUS, win, call(REMOTE_VIEWER.STATE, win).generation, true);
  retire(win);
  expect(win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
  const preventDefault = vi.fn();
  win.webContents.emit(
    'before-input-event',
    { preventDefault },
    { type: 'keyDown', code: 'KeyW', meta: true },
  );
  expect(preventDefault).toHaveBeenCalledOnce();
});
it('prewarms without network or focus, reuses the target window and cleans only its lease', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.prewarm();
  const a = fixture.windows[0];
  call(REMOTE_VIEWER.READY, a);
  call(REMOTE_VIEWER.PRESENTED, a);
  expect(fixture.calls).toHaveLength(0);
  expect(a.focus).not.toHaveBeenCalled();
  expect(a.isVisible()).toBe(false);
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const size = fixture.windows.length;
  manager.open(sender, { deviceId: 'a', name: 'A' });
  expect(fixture.windows).toHaveLength(size);
  const aState = call(REMOTE_VIEWER.STATE, a);
  await call(REMOTE_VIEWER.REQUEST, a, aState.generation, { op: 'start', displayId: 'screen' });
  manager.open(sender, { deviceId: 'b', name: 'B' });
  const b = fixture.windows[1];
  call(REMOTE_VIEWER.READY, b);
  call(REMOTE_VIEWER.PRESENTED, b);
  const bState = call(REMOTE_VIEWER.STATE, b);
  await call(REMOTE_VIEWER.REQUEST, b, bState.generation, { op: 'start', displayId: 'screen' });
  call(REMOTE_VIEWER.CLOSE, a, aState.generation);
  await Promise.resolve();
  expect(call(REMOTE_VIEWER.STATE, b).active).toBe(true);
  expect(fixture.calls.filter((c) => c[2][0].op === 'stop').map((c) => c[0])).toEqual(['a']);
  expect(a.isDestroyed()).toBe(false);
});
// A spare shell costs a hidden renderer for the whole run, so profiles that can
// never use remote desktop skip it; a saved cloud session still prewarms while
// auth verifies the account at startup, before canUseDeviceLink turns true.
it.each([
  [false, 'local', 0],
  [false, 'signed-out', 0],
  [false, 'cloud', 1],
  [true, 'cloud', 1],
] as const)(
  'prewarm with canUseDeviceLink=%s and saved mode %s creates %i spare window',
  (canUseDeviceLink, persistedMode, created) => {
    fixture.canUseDeviceLink = canUseDeviceLink;
    fixture.persistedMode = persistedMode;
    manager = new RemoteDesktopViewerWindows(() => true);
    manager.register();
    manager.prewarm();
    expect(fixture.windows).toHaveLength(created);
  },
);
it('rejects subframes and stale window/account generations even with a valid channel', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const a = fixture.windows[0];
  call(REMOTE_VIEWER.READY, a);
  call(REMOTE_VIEWER.PRESENTED, a);
  await expect(
    fixture.handlers.get(REMOTE_VIEWER.REQUEST)!({ sender: a.webContents, senderFrame: {} }, 1, {
      op: 'capabilities',
    }),
  ).rejects.toThrow('Invalid viewer');
  const state = call(REMOTE_VIEWER.STATE, a);
  fixture.owner = 'b:2';
  await expect(
    call(REMOTE_VIEWER.REQUEST, a, state.generation, { op: 'capabilities' }),
  ).rejects.toThrow('DESKTOP_STOPPED');
  expect(fixture.calls).toHaveLength(0);
});

it('resizes only the bound active viewer and clamps actual size to the display work area', () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  call(REMOTE_VIEWER.RESIZE, win, generation, 1280, 780);
  expect(win.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 50, width: 1280, height: 800 });
  call(REMOTE_VIEWER.RESIZE, win, generation, 3840, 2220);
  expect(win.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1920, height: 1080 });
  expect(() => call(REMOTE_VIEWER.RESIZE, win, generation, NaN, 600)).toThrow(
    'Invalid viewer size',
  );
  expect(() => call(REMOTE_VIEWER.RESIZE, win, generation - 1, 800, 600)).toThrow(
    'DESKTOP_STOPPED',
  );
  expect(() =>
    fixture.handlers.get(REMOTE_VIEWER.RESIZE)!(
      { sender: win.webContents, senderFrame: {} },
      generation,
      800,
      600,
    ),
  ).toThrow('Invalid viewer');
});

it('waits for fullscreen exit and rejects delayed resize after a session replacement', () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  win.isFullScreen = () => true;
  call(REMOTE_VIEWER.RESIZE, win, generation, 1280, 780);
  expect(win.setFullScreen).toHaveBeenCalledWith(false);
  expect(win.setBounds).not.toHaveBeenCalled();
  win.emit('leave-full-screen');
  expect(win.setBounds).toHaveBeenCalledOnce();
  call(REMOTE_VIEWER.RESIZE, win, generation, 1280, 780);
  manager.reset();
  win.setBounds.mockClear();
  win.emit('leave-full-screen');
  expect(win.setBounds).not.toHaveBeenCalled();
});

it('keeps the session through native hide/minimize, forwards visibility, and ends only on close', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const state = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, state.generation, { op: 'start', displayId: 'screen' });
  // macOS reports Space switches and native fullscreen transitions as hide/show.
  win.webContents.send.mockClear();
  for (const name of ['hide', 'show', 'minimize', 'restore']) win.emit(name);
  await Promise.resolve();
  // The page pauses the host's video instead; the lease is untouched.
  expect(
    win.webContents.send.mock.calls.filter(
      ([channel]: [string]) => channel === REMOTE_VIEWER.HIDDEN,
    ),
  ).toEqual([
    [REMOTE_VIEWER.HIDDEN, true],
    [REMOTE_VIEWER.HIDDEN, false],
    [REMOTE_VIEWER.HIDDEN, true],
    [REMOTE_VIEWER.HIDDEN, false],
  ]);
  expect(call(REMOTE_VIEWER.STATE, win)).toMatchObject({
    active: true,
    generation: state.generation,
  });
  expect(fixture.calls.filter((c) => c[2][0].op === 'stop')).toHaveLength(0);
  await call(REMOTE_VIEWER.CLOSE, win, state.generation);
  await Promise.resolve();
  expect(call(REMOTE_VIEWER.STATE, win).active).toBe(false);
  expect(fixture.calls.filter((c) => c[2][0].op === 'stop')).toHaveLength(1);
});

// Unit: physical controller lock/sleep must retire viewer authority before async stop.
// User decision 2026-12-05: this computer locking or sleeping is not someone at the
// controlled one leaving its privacy screen. The stop asks for protection only when the
// viewer chose it (the host then covers, never forcibly locks); turned off, the other
// computer is left as chosen.
it.each([
  ['lock-screen', true],
  ['suspend', true],
  ['lock-screen', false],
  ['suspend', false],
] as const)('ends the remote desktop on local %s without automatic resume (protection %s)', async (signal, lockOnExit) => {
  fixture.lockOnExit = lockOnExit;
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'Computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: { lockOnExit: true, idleLock: true } });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
  powerMonitor.emit(signal);
  expect(call(REMOTE_VIEWER.STATE, win).active).toBe(false);
  await Promise.resolve();
  await Promise.resolve();
  expect(fixture.calls.map((args) => args[2][0])).toContainEqual(
    lockOnExit ? { op: 'stop', lease: 'lease-a', lockScreen: true } : { op: 'stop', lease: 'lease-a' },
  );
  powerMonitor.emit('unlock-screen');
  expect(call(REMOTE_VIEWER.STATE, win).active).toBe(false);
});

// Unit integration: power/account boundaries must cancel opens before an embedded
// connection exists. Real PluginLiveScreenViews, deferred remote list, no timer sleeps.
it.each(['lock-screen', 'suspend', 'reset'])(
  'revokes pending plugin opens on %s before a late list arrives',
  async (signal) => {
    const views = new PluginLiveScreenViews({ available: () => true, identity: () => 'sim' });
    manager = new RemoteDesktopViewerWindows(() => true);
    manager.register(views);
    let finish!: (value: unknown) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    views.connect({
      selfDeviceId: () => 'local',
      invoke: async (_device, request) => {
        if (request.op === 'capabilities') return { version: 1, enabled: true, liveScreens: true };
        began();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const send = vi.fn();
    const host = Object.assign(new EventEmitter(), { isDestroyed: () => false, send });
    views.setHost(host as never);
    const opening = views.handle('sim', { op: 'open', deviceId: 'remote', id: 'phone' });
    await started;
    if (signal === 'reset') manager.reset();
    else powerMonitor.emit(signal);
    finish({
      screens: [
        {
          plugin: 'sim',
        pluginIdentity: 'sim',
          pluginName: 'Simulator',
          id: 'phone',
          name: 'Phone',
          platform: 'ios',
          state: 'running',
          taskIds: [],
        },
      ],
    });
    expect(await opening).toMatchObject({ ok: false });
    expect(send.mock.calls.some(([channel]) => channel === LIVE_SCREEN_RELAY.START)).toBe(false);
    views.endAll();
  },
);

// Regression #9950/r4550280442: HOST IPC previously let any trusted secondary
// replace the relay. Existing boundary tests called setHost directly and missed
// window registration. Unit integration: real service + two app-window senders;
// main keeps both pending and live opens when a secondary registers/closes.
it.each(['pending', 'live'] as const)(
  'keeps the designated relay host when a secondary registers during %s open',
  async (phase) => {
    const main = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() });
    const secondary = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() });
    const views = new PluginLiveScreenViews({ available: () => true, identity: () => 'sim' });
    manager = new RemoteDesktopViewerWindows(() => true, (sender) => sender === (main as never));
    manager.register(views);
    const register = (sender: unknown) => fixture.handlers.get(LIVE_SCREEN_RELAY.HOST)!({ sender });
    const open = () => views.handle('sim', { op: 'open', deviceId: 'remote', id: 'phone' });
    let finish!: (value: unknown) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    views.connect({
      selfDeviceId: () => 'local',
      invoke: async (_device, request) => {
        if (request.op === 'capabilities') return { version: 1, enabled: true, liveScreens: true };
        began();
        return new Promise((resolve) => { finish = resolve; });
      },
    });
    try {
      register(secondary);
      register(main);
      const opening = open();
      await started;
      if (phase === 'pending') register(secondary);
      finish({ screens: [{ plugin: 'sim', pluginIdentity: 'sim', pluginName: 'Simulator',
        id: 'phone', name: 'Phone', platform: 'ios', state: 'running', taskIds: [] }] });
      const opened = await opening;
      expect(opened).toMatchObject({ ok: true });
      if (phase === 'live') register(secondary);
      secondary.emit('destroyed');
      expect(await open()).toEqual(opened);
      expect(main.send.mock.calls.filter(([channel]) => channel === LIVE_SCREEN_RELAY.START)).toHaveLength(1);
      expect(secondary.send).not.toHaveBeenCalled();
      main.emit('did-start-navigation', {}, 'about:blank', false, true);
      expect(await open()).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
      register(main);
      expect(await open()).toMatchObject({ ok: true });
    } finally { views.endAll(); }
  },
);

// 测试价值：经真实 RemoteDesktopViewerWindows.register() 的 SEND_FRAME_TO_TASK IPC 入口，
// 验证敏感 input-handoff 窗口视图下主进程硬拒绝抓帧（PERMISSION_DENIED: HANDOFF_SENSITIVE_BLOCKED），
// 且宿主超时、回包不可解析或返回 locked/privacy-covered/disabled/sensitive-handoff 时均 fail-closed、零媒体写入。
it('rejects SEND_FRAME_TO_TASK with zero media writes on sensitive handoff, probe failure, unparseable payload, or blocked host status', async () => {
  const opener = { id: 1 } as never;
  manager = new RemoteDesktopViewerWindows((value) => value === opener);
  manager.register();
  manager.open(opener, { deviceId: 'remote-mac', name: 'Studio', handoff: 'req-secret-1', sessionId: 'sess-1' });
  const handoffWin = fixture.windows[0]!;
  call(REMOTE_VIEWER.READY, handoffWin);
  call(REMOTE_VIEWER.PRESENTED, handoffWin);
  const handoffState = call(REMOTE_VIEWER.STATE, handoffWin);
  await expect(
    call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, handoffWin, handoffState.generation, {
      sessionBindingGen: handoffState.sessionBindingGen,
    }),
  ).rejects.toThrow(/HANDOFF_SENSITIVE_BLOCKED/);
  expect(fixture.handOffFrame).not.toHaveBeenCalled();

  // Normal full-desktop viewer on the same computer reuses the single window and switches out of handoff.
  manager.open(opener, { deviceId: 'remote-mac', name: 'Studio', sessionId: 'sess-1' });
  const win = handoffWin;
  const state = call(REMOTE_VIEWER.STATE, win);
  expect(state.target?.handoff).toBeUndefined();

  const failCases: Array<{ name: string; responder: () => Promise<any>; match: RegExp }> = [
    { name: 'timeout/throw', responder: async () => { throw new Error('TIMEOUT'); }, match: /FRAME_CAPTURE_UNAVAILABLE/ },
    { name: 'invoke ok:false', responder: async () => ({ ok: false, error: { code: 'TIMEOUT' } }), match: /FRAME_CAPTURE_UNAVAILABLE/ },
    { name: 'unparseable payload', responder: async () => ({ ok: true, result: { garbage: true } }), match: /FRAME_CAPTURE_UNAVAILABLE/ },
    {
      name: 'locked',
      responder: async () => ({
        ok: true,
        result: { version: 1, status: 'locked', capturedAt: '2026-12-03T10:00:00.000Z' },
      }),
      match: /FRAME_CAPTURE_LOCKED/,
    },
    {
      name: 'privacy-covered',
      responder: async () => ({
        ok: true,
        result: { version: 1, status: 'privacy-covered', capturedAt: '2026-12-03T10:00:00.000Z' },
      }),
      match: /FRAME_CAPTURE_PRIVACY_COVERED/,
    },
    {
      name: 'disabled',
      responder: async () => ({
        ok: true,
        result: { version: 1, status: 'disabled', capturedAt: '2026-12-03T10:00:00.000Z' },
      }),
      match: /FRAME_CAPTURE_DISABLED/,
    },
    {
      name: 'sensitive-handoff',
      responder: async () => ({
        ok: true,
        result: { version: 1, status: 'sensitive-handoff', capturedAt: '2026-12-03T10:00:00.000Z' },
      }),
      match: /HANDOFF_SENSITIVE_BLOCKED/,
    },
  ];
  for (const item of failCases) {
    fixture.thumbnailResponder = item.responder;
    await expect(
      call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, win, state.generation, {
        sessionBindingGen: state.sessionBindingGen,
        displayId: 'display-2',
      }),
    ).rejects.toThrow(item.match);
  }
  expect(fixture.handOffFrame).not.toHaveBeenCalled();

  // Only an explicit host-authorized status=ok writes the host-delivered frame to media.
  fixture.thumbnailResponder = async () => ({
    ok: true,
    result: {
      version: 1,
      status: 'ok',
      format: 'jpeg',
      dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      width: 640,
      height: 360,
      capturedAt: '2026-12-03T10:00:00.000Z',
      displayId: 'display-2',
    },
  });
  await call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, win, state.generation, {
    sessionBindingGen: state.sessionBindingGen,
    displayId: 'display-2',
  });
  expect(fixture.handOffFrame).toHaveBeenCalledTimes(1);
  expect(fixture.handOffFrame).toHaveBeenCalledWith(expect.anything(), {
    sessionId: 'sess-1',
    deviceName: 'Studio',
  });
});

// 测试价值：经真实 RemoteDesktopViewerWindows.open() 复用同一设备已激活窗口，
// 验证从任务 B 打开后立即重绑 sessionId 并递增 sessionBindingGen，使旧任务 A 的同步与在途动作均失效。
it('rebinds linked task session when reusing an active viewer window and invalidates stale task actions', async () => {
  const opener = { id: 1 } as never;
  manager = new RemoteDesktopViewerWindows((value) => value === opener);
  manager.register();
  manager.open(opener, { deviceId: 'remote-mac', name: 'Studio', sessionId: 'task-A', sessionTitle: 'Task A' });
  const win = fixture.windows[0]!;
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const stateA = call(REMOTE_VIEWER.STATE, win);
  expect(stateA.target?.sessionId).toBe('task-A');

  // Start an in-flight capture under Task A, then open the same device from Task B before it resolves.
  let resolveFrame!: (value: any) => void;
  fixture.thumbnailResponder = () =>
    new Promise((resolve) => {
      resolveFrame = resolve;
    });
  const inFlightTaskA = call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, win, stateA.generation, {
    sessionBindingGen: stateA.sessionBindingGen,
  });

  win.webContents.send.mockClear();
  manager.open(opener, { deviceId: 'remote-mac', name: 'Studio', sessionId: 'task-B', sessionTitle: 'Task B' });
  const stateB = call(REMOTE_VIEWER.STATE, win);
  expect(stateB.target?.sessionId).toBe('task-B');
  expect(stateB.sessionBindingGen).toBeGreaterThan(stateA.sessionBindingGen);
  expect(win.webContents.send).toHaveBeenCalledWith(
    REMOTE_VIEWER.ACTIVE,
    expect.objectContaining({
      target: expect.objectContaining({ sessionId: 'task-B' }),
      sessionBindingGen: stateB.sessionBindingGen,
    }),
  );

  // Resolving Task A's in-flight capture after rebind must fail with zero media writes.
  resolveFrame({
    ok: true,
    result: {
      version: 1,
      status: 'ok',
      format: 'jpeg',
      dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      width: 640,
      height: 360,
      capturedAt: '2026-12-03T10:00:00.000Z',
    },
  });
  await expect(inFlightTaskA).rejects.toThrow(/TASK_BINDING_CHANGED/);
  expect(fixture.handOffFrame).not.toHaveBeenCalled();

  // Stale Task A hand-back is rejected; Task B hand-back routes cleanly to Task B.
  await expect(
    call(REMOTE_VIEWER.HAND_BACK_TO_AGENT, win, stateA.generation, stateA.sessionBindingGen),
  ).rejects.toThrow(/TASK_BINDING_CHANGED/);
  expect(fixture.handBackToAgent).not.toHaveBeenCalled();

  await call(REMOTE_VIEWER.HAND_BACK_TO_AGENT, win, stateB.generation, stateB.sessionBindingGen);
  expect(fixture.handBackToAgent).toHaveBeenCalledWith({
    sessionId: 'task-B',
    deviceName: 'Studio',
  });
});

// 测试价值：经真实 RemoteDesktopViewerWindows.open() 与 SEND_FRAME_TO_TASK 入口，
// 验证复用窗口纳入 plugin screen 与 pluginIdentity 作用域（不同插件画面与全桌面互不复用），
// 且插件实时画面窗口显式拒绝 SEND_FRAME_TO_TASK（FRAME_CAPTURE_UNSUPPORTED，零网络抓帧、零媒体写入、不回退宿主桌面），
// 仅全桌面窗口携带精确 displayId 触发宿主授权抓帧。
it('scopes viewer window reuse by plugin screen and blocks plugin live-screen frame export without falling back to host desktop', async () => {
  const opener = { id: 1 } as never;
  manager = new RemoteDesktopViewerWindows((value) => value === opener);
  manager.register();

  // Task A opens plugin screen phone-a on remote-mac.
  manager.open(opener, {
    deviceId: 'remote-mac',
    name: 'Studio',
    sessionId: 'task-A',
    screen: { plugin: 'sim', id: 'phone-a', pluginIdentity: 'sim-1' },
  });
  const winA = fixture.windows[0]!;
  call(REMOTE_VIEWER.READY, winA);
  call(REMOTE_VIEWER.PRESENTED, winA);

  // Task B opens a different plugin screen (phone-b) on the same device -> must open a distinct window.
  manager.open(opener, {
    deviceId: 'remote-mac',
    name: 'Studio',
    sessionId: 'task-B',
    screen: { plugin: 'sim', id: 'phone-b', pluginIdentity: 'sim-1' },
  });
  const winB = fixture.windows.find(
    (w) => w !== winA && call(REMOTE_VIEWER.STATE, w).target?.screen?.id === 'phone-b',
  );
  expect(winB).toBeDefined();
  call(REMOTE_VIEWER.READY, winB);
  call(REMOTE_VIEWER.PRESENTED, winB);

  // Task C opens the whole desktop (no screen) on the same device -> must NOT reuse phone-a or phone-b.
  manager.open(opener, {
    deviceId: 'remote-mac',
    name: 'Studio',
    sessionId: 'task-C',
  });
  const winDesktop = fixture.windows.find(
    (w) =>
      w !== winA &&
      w !== winB &&
      call(REMOTE_VIEWER.STATE, w).target?.deviceId === 'remote-mac' &&
      call(REMOTE_VIEWER.STATE, w).target?.screen === undefined,
  );
  expect(winDesktop).toBeDefined();
  call(REMOTE_VIEWER.READY, winDesktop);
  call(REMOTE_VIEWER.PRESENTED, winDesktop);

  const capturedPayloads: unknown[] = [];
  fixture.thumbnailResponder = async (_deviceId, _ch, args) => {
    capturedPayloads.push(args[0]);
    return {
      ok: true,
      result: {
        version: 1,
        status: 'ok',
        format: 'jpeg',
        dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
        width: 640,
        height: 360,
        capturedAt: '2026-12-03T10:00:00.000Z',
      },
    };
  };

  // Plugin live-screen viewer must fail closed without invoking host thumbnail capture or falling back to host desktop.
  const stateB = call(REMOTE_VIEWER.STATE, winB);
  await expect(
    call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, winB, stateB.generation, {
      sessionBindingGen: stateB.sessionBindingGen,
    }),
  ).rejects.toThrow(/FRAME_CAPTURE_UNSUPPORTED/);
  expect(capturedPayloads).toHaveLength(0);
  expect(fixture.handOffFrame).not.toHaveBeenCalled();

  const stateDesktop = call(REMOTE_VIEWER.STATE, winDesktop);
  await call(REMOTE_VIEWER.SEND_FRAME_TO_TASK, winDesktop, stateDesktop.generation, {
    sessionBindingGen: stateDesktop.sessionBindingGen,
    displayId: 'display-2',
  });
  expect(capturedPayloads).toEqual([
    {
      version: 1,
      maxWidth: 640,
      format: 'jpeg',
      displayId: 'display-2',
    },
  ]);
  expect(fixture.handOffFrame).toHaveBeenCalledTimes(1);
});

it('disposes closed bound viewer windows after the idle window while preserving the prewarmed spare', async () => {
  vi.useFakeTimers();
  try {
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, 10_000);
    manager.register();
    manager.open(sender, { deviceId: 'a', name: 'A' });
    const a = fixture.windows[0];
    const spare = fixture.windows[1];
    call(REMOTE_VIEWER.READY, a);
    call(REMOTE_VIEWER.PRESENTED, a);
    const { generation } = call(REMOTE_VIEWER.STATE, a);

    // Closing starts the idle disposal timer, but reopening before it expires cancels disposal and reuses `a`.
    call(REMOTE_VIEWER.CLOSE, a, generation);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.isDestroyed()).toBe(false);
    manager.open(sender, { deviceId: 'a', name: 'A' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.isDestroyed()).toBe(false);
    expect(a.isVisible()).toBe(true);

    // Closing again and letting the full idle window elapse disposes the inactive bound window `a`,
    // leaving the single unbound prewarmed spare shell intact.
    const nextGen = call(REMOTE_VIEWER.STATE, a).generation;
    call(REMOTE_VIEWER.CLOSE, a, nextGen);
    expect(a.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.isDestroyed()).toBe(true);
    expect(spare.isDestroyed()).toBe(false);

    // Reopening `a` later binds the warm spare shell and prewarms one fresh spare.
    manager.open(sender, { deviceId: 'a', name: 'A' });
    expect(fixture.windows).toHaveLength(3);

    // reset() must not re-arm idle disposal timers via controller.dispose().
    manager.reset();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps one viewer window per computer across reopen, handoff clicks, rename and minimized state', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.prewarm();
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  expect(win.setTitle).toHaveBeenLastCalledWith('remoteDesktop.title');

  manager.open(sender, { deviceId: 'a', name: 'Studio' });
  const size = fixture.windows.length;
  expect(win.setTitle).toHaveBeenLastCalledWith('Studio · remoteDesktop.title');
  const initial = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, initial.generation, { op: 'start', displayId: 'screen' });

  win.isMinimized = () => true;
  win.restore.mockClear();
  win.moveTop.mockClear();
  win.focus.mockClear();
  // Clicking remote desktop again (even from a 代输入 handoff or with whitespace/new name)
  // jumps straight to the existing whole-desktop window without dropping its session.
  manager.open(sender, { deviceId: ' a ', name: 'Studio Pro', handoff: 'req-1' });
  expect(fixture.windows).toHaveLength(size);
  expect(win.restore).toHaveBeenCalledOnce();
  expect(win.moveTop).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  expect(win.setTitle).toHaveBeenLastCalledWith('Studio Pro · remoteDesktop.title');
  expect(call(REMOTE_VIEWER.STATE, win)).toMatchObject({
    active: true,
    generation: initial.generation,
    target: { deviceId: 'a', name: 'Studio Pro' },
  });
  expect(fixture.calls.filter((c) => c[2][0].op === 'stop')).toHaveLength(0);
});

it('reuses the same window when switching a handoff view to another handoff or whole desktop and serializes stop before start', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'Studio', handoff: 'req-1' });
  const win = fixture.windows[0];
  const size = fixture.windows.length;
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const first = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, first.generation, {
    op: 'start',
    displayId: 'screen',
    handoff: 'req-1',
  });
  // Clicking the same handoff again keeps the active session and focuses the same window.
  win.focus.mockClear();
  manager.open(sender, { deviceId: 'a', name: 'Studio', handoff: 'req-1' });
  expect(fixture.windows).toHaveLength(size);
  expect(win.focus).toHaveBeenCalledOnce();
  expect(call(REMOTE_VIEWER.STATE, win).generation).toBe(first.generation);

  // Clicking a different handoff on the same computer switches inside that same window.
  manager.open(sender, { deviceId: 'a', name: 'Studio', handoff: 'req-2' });
  expect(fixture.windows).toHaveLength(size);
  const switched = call(REMOTE_VIEWER.STATE, win);
  expect(switched).toMatchObject({
    active: true,
    generation: first.generation + 1,
    target: { deviceId: 'a', name: 'Studio', handoff: 'req-2' },
  });
  await call(REMOTE_VIEWER.REQUEST, win, switched.generation, {
    op: 'start',
    displayId: 'screen',
    handoff: 'req-2',
  });
  call(REMOTE_VIEWER.INPUT_FOCUS, win, switched.generation, true);

  let releaseStop!: () => void;
  const stopStarted = new Promise<void>((resolve) => {
    vi.mocked(remoteInvoke).mockImplementationOnce(async (...args: any[]) => {
      args[3]?.preSend?.();
      fixture.calls.push(args);
      resolve();
      await new Promise<void>((done) => {
        releaseStop = done;
      });
      return { ok: true, result: {} };
    });
  });

  // Clicking whole-desktop on the same computer reuses the single window instead of opening a second one.
  manager.open(sender, { deviceId: 'a', name: 'Studio' });
  expect(fixture.windows).toHaveLength(size);
  expect(win.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
  const second = call(REMOTE_VIEWER.STATE, win);
  expect(second).toMatchObject({
    active: true,
    generation: switched.generation + 1,
    target: { deviceId: 'a', name: 'Studio' },
  });
  expect(second.target.handoff).toBeUndefined();

  await stopStarted;
  const nextStart = call(REMOTE_VIEWER.REQUEST, win, second.generation, {
    op: 'start',
    displayId: 'screen',
  });
  await Promise.resolve();
  // The next start for the same computer waits until the prior handoff stop settles.
  expect(fixture.calls.filter((c) => c[2][0].op === 'start')).toHaveLength(2);
  releaseStop();
  await expect(nextStart).resolves.toEqual({ lease: 'lease-a' });
  expect(fixture.calls.filter((c) => c[2][0].op === 'start')).toHaveLength(3);
});

// Unit (§3.2): REMOTE_VIEWER.ICE with direct=true registers beginMedia and authorizes offers
// without fetching TURN config from the server, while rejecting non-boolean direct flags.
it('registers direct media attempts via REMOTE_VIEWER.ICE without loading TURN config', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'Studio' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });

  await expect(call(REMOTE_VIEWER.ICE, win, generation, '1', 'yes')).rejects.toThrow(
    'Invalid direct flag',
  );
  await expect(call(REMOTE_VIEWER.ICE, win, generation, '1')).resolves.toEqual({ kind: 'stun' });
  expect(fixture.loadIce).toHaveBeenCalledTimes(1);

  fixture.loadIce.mockClear();
  await expect(call(REMOTE_VIEWER.ICE, win, generation, '2', true)).resolves.toEqual({
    kind: 'stun',
  });
  expect(fixture.loadIce).not.toHaveBeenCalled();

  await expect(
    call(
      REMOTE_VIEWER.REQUEST,
      win,
      generation,
      { op: 'offer', lease: 'lease-a', sdp: 'old' },
      '1',
    ),
  ).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  await expect(
    call(
      REMOTE_VIEWER.REQUEST,
      win,
      generation,
      { op: 'offer', lease: 'lease-a', sdp: 'direct-offer', iceRoute: 'direct' },
      '2',
    ),
  ).resolves.toBeDefined();
});

it('keeps powerMonitor listeners deduplicated across register() calls, preserved across reset(), and detached on dispose()', () => {
  manager = new RemoteDesktopViewerWindows(() => true);
  manager.register();
  manager.register();
  expect(powerMonitor.listenerCount('lock-screen')).toBe(1);
  expect(powerMonitor.listenerCount('suspend')).toBe(1);

  manager.reset();
  expect(powerMonitor.listenerCount('lock-screen')).toBe(1);
  expect(powerMonitor.listenerCount('suspend')).toBe(1);

  manager.dispose();
  manager.dispose();
  expect(powerMonitor.listenerCount('lock-screen')).toBe(0);
  expect(powerMonitor.listenerCount('suspend')).toBe(0);
});
