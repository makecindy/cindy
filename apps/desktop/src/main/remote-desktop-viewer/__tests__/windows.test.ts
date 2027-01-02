import { EventEmitter } from 'node:events';
import { powerMonitor } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  windows: [] as any[],
  handlers: new Map<string, Function>(),
  calls: [] as any[],
  spawns: [] as any[],
  spawnStderrResumes: 0,
  owner: 'a:1',
  debug: vi.fn(),
  warn: vi.fn(),
  loadIce: vi.fn(async (_peerDeviceId?: string) => ({ kind: 'stun' as const })),
  canUseDeviceLink: true,
  persistedMode: 'cloud',
  lockOnExit: false,
  peerLinks: { links: [], relayRttMs: null } as {
    links: { deviceId: string; path: 'direct' | 'relay'; open: boolean }[];
    agentNetRoutes?: { deviceId: string; path: 'direct' | 'relay' | 'connecting' }[];
    relayRttMs: null;
  },
}));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => fixture.windows },
  powerMonitor: new EventEmitter(),
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  clipboard: { readText: () => '', writeText: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}) },
  ipcMain: { on: vi.fn(), handle: (name: string, fn: Function) => fixture.handlers.set(name, fn) },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: fixture.warn, error: vi.fn(), info: vi.fn(), debug: fixture.debug }),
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
    localIme: false,
    smartKeyMapping: true,
    captureSystemShortcuts: true,
  }),
  writeViewerPreferences: async (_target: string, patch: object) => ({
    audio: true,
    privacyScreen: false,
    hostMute: false,
    clipboardSync: false,
    lockOnExit: fixture.lockOnExit,
    localIme: false,
    smartKeyMapping: true,
    captureSystemShortcuts: true,
    ...patch,
  }),
}));
vi.mock('../../i18n.desktop', () => ({ t: (s: string) => s }));
vi.mock('../../device-link/index', () => ({
  getSelfDeviceId: () => 'local',
  getDeviceLinkStatus: () => 'online',
  getUnresponsiveDeviceIds: () => ['a'],
  getDeviceLinkPeerLinks: () => fixture.peerLinks,
  hasDirectDesktopFilePath: () => false,
  remoteInvoke: vi.fn(async (...args: any[]) => {
    args[3]?.preSend?.();
    fixture.calls.push(args);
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
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (binary: string, args: string[], options: Record<string, unknown>) => {
      const child: any = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), { destroyed: false, write: vi.fn(), end: vi.fn() });
      child.stdout = new EventEmitter();
      child.stderr = Object.assign(new EventEmitter(), {
        resume: vi.fn(() => {
          fixture.spawnStderrResumes += 1;
        }),
      });
      child.kill = vi.fn(() => true);
      fixture.spawns.push({ binary, args, options, child });
      return child;
    },
  };
});
vi.mock('../../remote-desktop/inputHost', () => ({
  resolveDesktopInputBinary: vi.fn(async () => '/mock/cindy-desktop-input'),
  requestDesktopInputPermission: vi.fn(async () => false),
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
      getNormalBounds: () => window.getBounds(),
      setMinimumSize: vi.fn(),
      setMaximizable: vi.fn(),
      setFullScreenable: vi.fn(),
      setWindowButtonVisibility: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setIgnoreMouseEvents: vi.fn(),
      setOpacity: vi.fn(),
      setPosition: vi.fn(),
      maximize: vi.fn(),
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
import { RemoteViewerConnection } from '../connection';
import { REMOTE_VIEWER, unwrapViewerOutcome } from '../../../shared/remoteDesktopViewer';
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
  fixture.debug.mockClear();
  fixture.warn.mockClear();
  fixture.loadIce.mockClear();
  vi.restoreAllMocks();
});
const event = (win: any) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const handle = (channel: string, win: any, ...args: unknown[]) =>
  fixture.handlers.get(channel)!(event(win), ...args);
const OUTCOME_CHANNELS: string[] = [
  REMOTE_VIEWER.REQUEST,
  REMOTE_VIEWER.SAFETY,
  REMOTE_VIEWER.CLIPBOARD_SYNC,
];
const call = (channel: string, win: any, ...args: unknown[]) => {
  const value = handle(channel, win, ...args);
  return OUTCOME_CHANNELS.includes(channel) ? value.then(unwrapViewerOutcome) : value;
};
it('distinguishes an unconfirmed copy from a transfer failure without exposing local errors', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows(value => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  const copy = () => call(REMOTE_VIEWER.CLIPBOARD, win, generation, { kind: 'files', value: 'copy' });
  vi.spyOn(RemoteViewerConnection.prototype, 'files')
    .mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_COPY_FAILED'))
    .mockRejectedValueOnce(new Error('untrusted file path'));
  await expect(copy()).rejects.toThrow('DESKTOP_CLIPBOARD_COPY_FAILED');
  await expect(copy()).rejects.toThrow('DESKTOP_FILE_TRANSFER_FAILED');
});

it('requires the Windows privacy handshake through viewer IPC and keeps safety in sync', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  const request = (value: object) => call(REMOTE_VIEWER.REQUEST, win, generation, value);
  await call(REMOTE_VIEWER.PREFERENCES, win, generation, { privacyScreen: true });
  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: {
      platform: 'win32', privacyScreen: true, privacyScreenOnStart: true,
      canControl: true, autoControl: true,
    },
  });
  await request({ op: 'capabilities' });
  const ordinary = { op: 'start', displayId: 'screen', control: true };
  await expect(request(ordinary)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  const start = { ...ordinary, privacyScreenOnStart: true };
  vi.mocked(remoteInvoke).mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_TIMEOUT'));
  await expect(request(start)).rejects.toThrow('DESKTOP_PRIVACY_TIMEOUT');
  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true, result: { lease: 'lease-a', privacyActive: true, controlling: true },
  });
  await expect(request(start)).resolves.toMatchObject({ privacyActive: true });
  expect(remoteInvoke).toHaveBeenLastCalledWith(
    'a', expect.any(String), [expect.objectContaining(start)], expect.any(Object),
  );
  await expect(call(REMOTE_VIEWER.SAFETY, win, generation, true)).resolves.toMatchObject({
    privacyActive: true,
  });
  await expect(request({ op: 'privacyScreen', lease: 'lease-a', enabled: false }))
    .rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(fixture.calls).toEqual([]);
});

it('distinguishes encrypted transport refusal from an unsupported desktop channel', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: false,
    error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
  });
  await expect(
    call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'capabilities' }),
  ).rejects.toThrow('DESKTOP_ENCRYPTION_REQUIRED');
});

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

it('reports a request pending at close as ended while a live timeout still fails', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { channelRequests: true, signalingContinuity: true },
  });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
  const heartbeat = () =>
    handle(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: 'lease-a' });
  vi.useFakeTimers();
  try {
    const timedOut = expect(heartbeat()).rejects.toThrow('INVOKE_TIMEOUT');
    await vi.advanceTimersByTimeAsync(5000);
    await timedOut;
    expect(
      call(REMOTE_VIEWER.CHANNEL_REPLY, win, generation, `${generation}-1`, { kind: 'relay' }),
    ).toBe(false);
    const pending = heartbeat();
    await call(REMOTE_VIEWER.CLOSE, win, generation);
    const ended = await pending;
    expect(ended).toEqual({ ended: 'INVOKE_TIMEOUT' });
    expect(() => unwrapViewerOutcome(ended)).toThrow('[PRECONDITION_FAILED] INVOKE_TIMEOUT');
    await expect(handle(REMOTE_VIEWER.SAFETY, win, generation)).resolves.toEqual({
      ended: 'DESKTOP_STOPPED',
    });
    expect(
      call(REMOTE_VIEWER.CHANNEL_REPLY, win, generation, `${generation}-2`, { kind: 'relay' }),
    ).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('never lets a remote result pass itself off as an ended request', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
  const result = { controlling: false, ended: 'INVOKE_TIMEOUT' };
  vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result });
  await expect(
    call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: 'lease-a' }),
  ).resolves.toEqual(result);
});

it.each([-3600000, 3600000])(
  'measures request duration independently of a %s ms clock correction',
  async (jump) => {
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender);
    manager.register();
    manager.open(sender, { deviceId: `clock${jump}`, name: 'A' });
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
      call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: `lease-clock${jump}` }),
    ).rejects.toThrow('INVOKE_TIMEOUT');
    expect(fixture.warn).toHaveBeenCalledWith(
      'desktop request failed',
      expect.objectContaining({
        operation: 'heartbeat',
        path: 'relay',
        code: 'INVOKE_TIMEOUT',
        startedAt: 10000000,
        at: 10000000 + jump,
        elapsedMs: 250,
        skipped: 0,
      }),
    );
    vi.mocked(remoteInvoke).mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'));
    await expect(
      call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: `lease-clock${jump}` }),
    ).rejects.toThrow('INVOKE_TIMEOUT');
    expect(fixture.warn).toHaveBeenCalledTimes(1);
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
it.each([true, false])('bounds first-use Windows prewarming and preserves an opened window (open=%s)', async (open) => {
  vi.useFakeTimers();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
    manager.register();
    const prepare = fixture.handlers.get(REMOTE_VIEWER.PREPARE)!;
    prepare({ sender: { id: 101 } });
    fixture.canUseDeviceLink = false;
    prepare({ sender });
    fixture.canUseDeviceLink = true;
    expect(fixture.windows).toHaveLength(0);
    prepare({ sender });
    prepare({ sender });
    expect(fixture.windows).toHaveLength(1);
    const spare = fixture.windows[0];
    call(REMOTE_VIEWER.READY, spare);
    call(REMOTE_VIEWER.PRESENTED, spare);
    expect(spare.isVisible()).toBe(false);
    expect(spare.focus).not.toHaveBeenCalled();
    expect(fixture.calls).toHaveLength(0);
    if (open) manager.open(sender, { deviceId: 'a', name: 'A' });
    await vi.advanceTimersByTimeAsync(15_001);
    expect(spare.isDestroyed()).toBe(!open);
    prepare({ sender });
    expect(fixture.windows).toHaveLength(1);
    expect(fixture.calls).toHaveLength(0);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.useRealTimers();
  }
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

it('floats the existing viewer, validates effects and restores its bounds without changing the session', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows(value => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  const change = (command: unknown) => call(REMOTE_VIEWER.FLOATING, win, generation, command);
  await expect(call(REMOTE_VIEWER.FLOATING, win, generation - 1, { kind: 'enter', aspect: 1 })).rejects.toThrow('DESKTOP_STOPPED');
  await expect(change({ kind: 'enter', aspect: NaN })).rejects.toThrow('Invalid floating viewer');
  await change({ kind: 'enter', aspect: 16 / 9 });
  expect(win.setMinimumSize).toHaveBeenCalledWith(320, 216);
  expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
  expect(win.setBounds).toHaveBeenCalledWith({ x: 1508, y: 809, width: 400, height: 259 });
  await expect(change({ kind: 'opacity', percent: 0 })).rejects.toThrow();
  if (process.platform !== 'linux') {
    await change({ kind: 'opacity', percent: 65 });
    expect(win.setOpacity).toHaveBeenCalledWith(0.65);
    await change({ kind: 'ignoreMouse', enabled: true });
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true });
  }
  await change({ kind: 'leave' });
  expect(win.setMinimumSize).toHaveBeenLastCalledWith(720, 420);
  expect(win.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
  expect(win.setBounds).toHaveBeenLastCalledWith(win.getNormalBounds());
  if (process.platform !== 'linux') {
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(win.setOpacity).toHaveBeenLastCalledWith(1);
  }
  expect(call(REMOTE_VIEWER.STATE, win)).toMatchObject({ active: true, generation });
  expect(fixture.calls).toHaveLength(0);
  await expect(change({ kind: 'ignoreMouse', enabled: true })).rejects.toThrow();
});

it('snaps a floating viewer at the work area edge and remembers its placement only within a session', async () => {
  vi.useFakeTimers();
  try {
    const sender: any = { id: 100 };
    manager = new RemoteDesktopViewerWindows((value) => value === sender);
    manager.register();
    manager.open(sender, { deviceId: 'a', name: 'A' });
    const win = fixture.windows[0];
    const { generation } = call(REMOTE_VIEWER.STATE, win);
    const enter = () => call(REMOTE_VIEWER.FLOATING, win, generation, { kind: 'enter', aspect: 1.6 });
    await enter();
    const bounds = { x: 4, y: 828, width: 360, height: 250 };
    win.getBounds = () => bounds;
    win.emit('move');
    await vi.advanceTimersByTimeAsync(170);
    expect(win.setPosition).toHaveBeenCalledWith(0, 830);
    bounds.x = 0;
    bounds.y = 830;
    await call(REMOTE_VIEWER.FLOATING, win, generation, { kind: 'leave' });
    await enter();
    expect(win.setBounds).toHaveBeenLastCalledWith(bounds);
    win.emit('move');
    manager.reset();
    await vi.advanceTimersByTimeAsync(170);
    expect(win.setPosition).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['fullscreen', 'maximized'])('returns to a %s viewer after leaving the floating window', async (mode) => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  win.isFullScreen = () => mode === 'fullscreen';
  win.isMaximized = () => mode === 'maximized';
  const entering = call(REMOTE_VIEWER.FLOATING, win, generation, { kind: 'enter', aspect: 1.6 });
  expect(win.setBounds).not.toHaveBeenCalled();
  if (mode === 'fullscreen') {
    expect(win.setFullScreen).toHaveBeenCalledWith(false);
    win.isFullScreen = () => false;
    win.emit('leave-full-screen');
  } else {
    expect(win.unmaximize).toHaveBeenCalledOnce();
    win.isMaximized = () => false;
    win.emit('unmaximize');
  }
  await entering;
  call(REMOTE_VIEWER.RESIZE, win, generation, 1024, 768);
  expect(win.setBounds).toHaveBeenCalledOnce();
  await call(REMOTE_VIEWER.FLOATING, win, generation, { kind: 'leave' });
  expect(win.setBounds).toHaveBeenLastCalledWith(win.getNormalBounds());
  if (mode === 'fullscreen') expect(win.setFullScreen).toHaveBeenLastCalledWith(true);
  else expect(win.maximize).toHaveBeenCalledOnce();
});

it('cancels an unfinished floating transition when the viewer retires', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows(value => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  win.isFullScreen = () => true;
  const entering = call(REMOTE_VIEWER.FLOATING, win, generation, { kind: 'enter', aspect: 1 });
  expect(win.setFullScreen).toHaveBeenCalledWith(false);
  manager.reset();
  win.emit('leave-full-screen');
  await expect(entering).rejects.toThrow();
  expect(win.setAlwaysOnTop).not.toHaveBeenCalledWith(true, 'floating');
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
  win.webContents.send.mockClear();
  for (const name of ['hide', 'show', 'minimize', 'restore']) win.emit(name);
  await Promise.resolve();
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
    const listing = { screens: [{ plugin: 'sim', pluginIdentity: 'sim', pluginName: 'Simulator',
        id: 'phone', name: 'Phone', platform: 'ios', state: 'running', taskIds: [] }] };
    let reads = 0;
    let finish!: (value: unknown) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    views.connect({
      selfDeviceId: () => 'local',
      invoke: async (_device, request) => {
        if (request.op === 'capabilities') return { version: 1, enabled: true, liveScreens: true };
        if (++reads > 1) return listing;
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
      finish(listing);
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
      expect(reads).toBe(2);
    } finally { views.endAll(); }
  },
);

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

    call(REMOTE_VIEWER.CLOSE, a, generation);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.isDestroyed()).toBe(false);
    manager.open(sender, { deviceId: 'a', name: 'A' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.isDestroyed()).toBe(false);
    expect(a.isVisible()).toBe(true);

    const nextGen = call(REMOTE_VIEWER.STATE, a).generation;
    call(REMOTE_VIEWER.CLOSE, a, nextGen);
    expect(a.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.isDestroyed()).toBe(true);
    expect(spare.isDestroyed()).toBe(false);

    manager.open(sender, { deviceId: 'a', name: 'A' });
    expect(fixture.windows).toHaveLength(3);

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
  win.focus.mockClear();
  manager.open(sender, { deviceId: 'a', name: 'Studio', handoff: 'req-1' });
  expect(fixture.windows).toHaveLength(size);
  expect(win.focus).toHaveBeenCalledOnce();
  expect(call(REMOTE_VIEWER.STATE, win).generation).toBe(first.generation);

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
  expect(fixture.calls.filter((c) => c[2][0].op === 'start')).toHaveLength(2);
  releaseStop();
  await expect(nextStart).resolves.toEqual({ lease: 'lease-a' });
  expect(fixture.calls.filter((c) => c[2][0].op === 'start')).toHaveLength(3);
});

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

it('tells the viewer whether the device link to its computer is direct right now', async () => {
  const sender: any = { id: 101 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'Studio' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  fixture.peerLinks = {
    links: [{ deviceId: 'b', path: 'direct', open: true }],
    agentNetRoutes: [{ deviceId: 'a', path: 'direct' }],
    relayRttMs: null,
  };
  expect(call(REMOTE_VIEWER.LINK, win, generation)).toBe(true);
  expect(call(REMOTE_VIEWER.LINK, win, generation + 1)).toBe(false);
  fixture.peerLinks = { links: [{ deviceId: 'a', path: 'relay', open: true }], relayRttMs: null };
  expect(call(REMOTE_VIEWER.LINK, win, generation)).toBe(false);
  fixture.peerLinks = { links: [], relayRttMs: null };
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

it('routes an attached viewer through Host while Desktop Device Link is stopped', async () => {
  const sender: any = { id: 100 };
  const relay = vi.fn(async () => ({ ok: true as const, result: { canControl: false } }));
  vi.mocked(remoteInvoke).mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized'));
  manager = new RemoteDesktopViewerWindows(value => value === sender, undefined, undefined, false, relay);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'computer' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  await expect(call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'capabilities' })).resolves.toMatchObject({ canControl: false });
  expect(relay).toHaveBeenCalledTimes(1);
});

it('opens sibling display windows, manages single audio owner, syncs preferences, and suppresses lockOnExit until the last window closes', async () => {
  const sender: any = { id: 100 };
  fixture.lockOnExit = true;
  let leaseCount = 0;
  vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
    fixture.calls.push([device, _channel, [req]]);
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'win32',
          multiDisplay: true,
          lockOnExit: true,
          displays: [
            { id: 'd1', name: 'Left', width: 1920, height: 1080 },
            { id: 'd2', name: 'Right', width: 1920, height: 1080 },
          ],
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display: { id: req.displayId, name: req.displayId === 'd1' ? 'Left' : 'Right', width: 1920, height: 1080 },
          controlling: true,
        },
      };
    }
    return { ok: true, result: { ok: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-1', name: 'XD-PC' });
  const win1 = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win1);
  call(REMOTE_VIEWER.PRESENTED, win1);
  const state1 = call(REMOTE_VIEWER.STATE, win1);
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'start', displayId: 'd1', multiDisplay: true });

  await expect(
    call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'missing' }),
  ).rejects.toThrow('Invalid display target');

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  expect(fixture.windows).toHaveLength(2);
  const win2 = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2 = call(REMOTE_VIEWER.STATE, win2);
  expect(state2.target).toEqual({ deviceId: 'host-1', name: 'XD-PC', displayId: 'd2' });
  expect(state2.audioOwner).toBe(false);
  expect(state2.siblingDisplays).toEqual(['d1']);
  expect(state2.ownedDisplays).toEqual(['d2']);
  expect(state2.hasSiblingWindows).toBe(true);
  expect(state2.windowRole).toBe('child');

  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  await call(REMOTE_VIEWER.PREFERENCES, win1, state1.generation, { hostMute: true });
  const win2Prefs = await call(REMOTE_VIEWER.PREFERENCES, win2, state2.generation);
  expect(win2Prefs.hostMute).toBe(true);

  await expect(
    call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, action: 'unknown', displayId: 'd2' }),
  ).rejects.toThrow('Invalid display action');

  const state1Updated = call(REMOTE_VIEWER.STATE, win1);
  expect(state1Updated.audioOwner).toBe(true);
  expect(state1Updated.siblingDisplays).toEqual(['d2']);
  expect(state1Updated.ownedDisplays).toBeUndefined();
  expect(state1Updated.hasSiblingWindows).toBe(true);
  expect(state1Updated.windowRole).toBe('primary');

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  expect(fixture.windows).toHaveLength(2);

  win2.emit('close', { preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(win2.isVisible()).toBe(false);
    expect(call(REMOTE_VIEWER.STATE, win1).siblingDisplays).toBeUndefined();
  });
  expect(win2.webContents.send).not.toHaveBeenCalledWith(
    REMOTE_VIEWER.CLOSE_REQUESTED,
    state2.generation,
  );
  const stopAfterChildClose = fixture.calls
    .filter(([, , [req]]) => req.op === 'stop')
    .map(([, , [req]]) => req);
  expect(stopAfterChildClose).toEqual([{ op: 'stop', lease: 'lease-2' }]);
  expect(call(REMOTE_VIEWER.STATE, win1).hasSiblingWindows).toBeUndefined();

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2Again = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2Again.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2Again.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  win1.emit('close', { preventDefault: vi.fn() });
  expect(win1.webContents.send).toHaveBeenCalledWith(
    REMOTE_VIEWER.CLOSE_REQUESTED,
    state1.generation,
  );

  await call(REMOTE_VIEWER.CLOSE, win1, state1.generation);
  const stopAfterPrimaryClose = fixture.calls
    .filter(([, , [req]]) => req.op === 'stop')
    .map(([, , [req]]) => req);
  expect(stopAfterPrimaryClose).toEqual([
    { op: 'stop', lease: 'lease-2' },
    { op: 'stop', lease: 'lease-3' },
    { op: 'stop', lease: 'lease-1', lockScreen: true },
  ]);
  expect(call(REMOTE_VIEWER.STATE, win1).active).toBe(false);
  expect(call(REMOTE_VIEWER.STATE, win2).active).toBe(false);
});

it('docks detached windows back via cross-window drop or merge without lockScreen', async () => {
  const sender: any = { id: 101 };
  fixture.lockOnExit = true;
  let leaseCount = 0;
  vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
    fixture.calls.push([device, _channel, [req]]);
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'win32',
          multiDisplay: true,
          lockOnExit: true,
          displays: [
            { id: 'd1', name: 'Left', width: 1920, height: 1080 },
            { id: 'd2', name: 'Right', width: 1920, height: 1080 },
          ],
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display: { id: req.displayId, name: req.displayId === 'd1' ? 'Left' : 'Right', width: 1920, height: 1080 },
          controlling: true,
        },
      };
    }
    return { ok: true, result: { ok: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-1', name: 'XD-PC' });
  const win1 = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win1);
  call(REMOTE_VIEWER.PRESENTED, win1);
  const state1 = call(REMOTE_VIEWER.STATE, win1);
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'start', displayId: 'd1', multiDisplay: true });

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2', screenX: 1600, screenY: 200 });
  expect(fixture.windows).toHaveLength(2);
  const win2 = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2 = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  const win1Bounds = win1.getBounds();
  const canvasHoverHit = await call(REMOTE_VIEWER.OPEN, win2, {
    generation: state2.generation,
    action: 'dragHover',
    screenX: win1Bounds.x + 120,
    screenY: win1Bounds.y + 300,
  });
  expect(canvasHoverHit).toBe(false);
  expect(call(REMOTE_VIEWER.STATE, win1).dropTarget).toBeUndefined();

  const hoverHit = await call(REMOTE_VIEWER.OPEN, win2, {
    generation: state2.generation,
    action: 'dragHover',
    screenX: win1Bounds.x + 120,
    screenY: win1Bounds.y + 24,
  });
  expect(hoverHit).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win1).dropTarget).toBe(true);
  await call(REMOTE_VIEWER.OPEN, win2, {
    generation: state2.generation,
    action: 'dragClear',
  });
  expect(call(REMOTE_VIEWER.STATE, win1).dropTarget).toBeUndefined();

  await call(REMOTE_VIEWER.OPEN, win2, {
    generation: state2.generation,
    displayId: 'd2',
    screenX: win1Bounds.x + 120,
    screenY: win1Bounds.y + 24,
  });
  const stopsAfterDock = fixture.calls
    .filter(([, , [req]]) => req.op === 'stop')
    .map(([, , [req]]) => req);
  expect(stopsAfterDock).toEqual([{ op: 'stop', lease: 'lease-2' }]);
  const dockedState1 = call(REMOTE_VIEWER.STATE, win1);
  expect(dockedState1.siblingDisplays).toBeUndefined();
  expect(dockedState1.ownedDisplays).toBeUndefined();
  expect(dockedState1.activateDisplayId).toBe('d2');
  expect(dockedState1.activateDisplaySeq).toBeGreaterThan(0);

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2', screenX: 1600, screenY: 200 });
  const win2Reopened = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2Reopened);
  call(REMOTE_VIEWER.PRESENTED, win2Reopened);
  const state2Reopened = call(REMOTE_VIEWER.STATE, win2Reopened);
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2Reopened.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2Reopened.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  await call(REMOTE_VIEWER.OPEN, win2Reopened, {
    generation: state2Reopened.generation,
    action: 'merge',
    displayId: 'd2',
  });
  const stopsAfterSelfMerge = fixture.calls
    .filter(([, , [req]]) => req.op === 'stop')
    .map(([, , [req]]) => req);
  expect(stopsAfterSelfMerge).toEqual([
    { op: 'stop', lease: 'lease-2' },
    { op: 'stop', lease: 'lease-3' },
  ]);
  expect(call(REMOTE_VIEWER.STATE, win1).siblingDisplays).toBeUndefined();

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  call(REMOTE_VIEWER.READY, win2Reopened);
  call(REMOTE_VIEWER.PRESENTED, win2Reopened);
  const state2ForMergeAll = call(REMOTE_VIEWER.STATE, win2Reopened);
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2ForMergeAll.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2ForMergeAll.generation, { op: 'start', displayId: 'd2', multiDisplay: true });
  await call(REMOTE_VIEWER.OPEN, win2Reopened, {
    generation: state2ForMergeAll.generation,
    action: 'mergeAll',
  });
  expect(call(REMOTE_VIEWER.STATE, win1).active).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win1).siblingDisplays).toBeUndefined();
  expect(call(REMOTE_VIEWER.STATE, win2Reopened).active).toBe(false);

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  call(REMOTE_VIEWER.READY, win2Reopened);
  call(REMOTE_VIEWER.PRESENTED, win2Reopened);
  const state2ForClose = call(REMOTE_VIEWER.STATE, win2Reopened);
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2ForClose.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2Reopened, state2ForClose.generation, { op: 'start', displayId: 'd2', multiDisplay: true });
  await call(REMOTE_VIEWER.CLOSE, win2Reopened, state2ForClose.generation);
  expect(call(REMOTE_VIEWER.STATE, win1).active).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win1).siblingDisplays).toBeUndefined();
  expect(call(REMOTE_VIEWER.STATE, win2Reopened).active).toBe(false);
});

it('closes Windows sibling windows on privacyScreen toggle and orders stops before lockOnExit on local lock', async () => {
  const sender: any = { id: 102 };
  fixture.lockOnExit = true;
  let leaseCount = 0;
  let resolveChildStop!: () => void;
  let delayChildStop = false;
  vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
    fixture.calls.push([device, _channel, [req]]);
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          version: 1,
          enabled: true,
          canControl: true,
          autoControl: true,
          platform: 'win32',
          multiDisplay: true,
          lockOnExit: true,
          privacyScreen: true,
          privacyScreenOnStart: true,
          displays: [
            { id: 'd1', name: 'Left', width: 1920, height: 1080 },
            { id: 'd2', name: 'Right', width: 1920, height: 1080 },
          ],
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display: { id: req.displayId, name: req.displayId === 'd1' ? 'Left' : 'Right', width: 1920, height: 1080 },
          controlling: true,
        },
      };
    }
    if (req.op === 'stop' && delayChildStop && req.lease === 'lease-3') {
      delayChildStop = false;
      await new Promise<void>((resolve) => {
        resolveChildStop = resolve;
      });
    }
    return { ok: true, result: { ok: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-win', name: 'XD-PC' });
  const win1 = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win1);
  call(REMOTE_VIEWER.PRESENTED, win1);
  const state1 = call(REMOTE_VIEWER.STATE, win1);
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'start', displayId: 'd1', multiDisplay: true });

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  const win2 = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2 = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  await call(REMOTE_VIEWER.PREFERENCES, win1, state1.generation, { privacyScreen: true });
  expect(call(REMOTE_VIEWER.STATE, win2).active).toBe(false);
  expect(call(REMOTE_VIEWER.STATE, win1).hasSiblingWindows).toBeUndefined();
  expect(
    fixture.calls.filter(([, , [req]]) => req.op === 'stop').map(([, , [req]]) => req),
  ).toEqual([{ op: 'stop', lease: 'lease-2' }]);

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2Again = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2Again.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2Again.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  fixture.calls.length = 0;
  delayChildStop = true;
  powerMonitor.emit('lock-screen');
  await vi.waitFor(() => {
    expect(fixture.calls.filter(([, , [req]]) => req.op === 'stop')).toHaveLength(1);
  });
  expect(
    fixture.calls.filter(([, , [req]]) => req.op === 'stop').map(([, , [req]]) => req),
  ).toEqual([{ op: 'stop', lease: 'lease-3' }]);
  resolveChildStop();
  await vi.waitFor(() => {
    expect(fixture.calls.filter(([, , [req]]) => req.op === 'stop')).toHaveLength(2);
  });
  expect(
    fixture.calls.filter(([, , [req]]) => req.op === 'stop').map(([, , [req]]) => req),
  ).toEqual([
    { op: 'stop', lease: 'lease-3' },
    { op: 'stop', lease: 'lease-1', lockScreen: true },
  ]);
});

it('pushes synchronized preferences to sibling renderers bidirectionally and syncs sibling heartbeats', async () => {
  const sender: any = { id: 103 };
  let leaseCount = 0;
  vi.mocked(remoteInvoke).mockImplementation(async (...args: any[]) => {
    args[3]?.preSend?.();
    fixture.calls.push(args);
    const req = args[2][0];
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          enabled: true,
          platform: 'darwin',
          multiDisplay: true,
          hostMute: true,
          lockOnExit: true,
          displays: [
            { id: 'd1', name: 'Left', width: 1920, height: 1080 },
            { id: 'd2', name: 'Right', width: 1920, height: 1080 },
          ],
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display: {
            id: req.displayId,
            name: req.displayId === 'd1' ? 'Left' : 'Right',
            width: 1920,
            height: 1080,
          },
          controlling: true,
        },
      };
    }
    return { ok: true, result: { controlling: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-mac', name: 'Mac Mini' });
  const win1 = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win1);
  call(REMOTE_VIEWER.PRESENTED, win1);
  const state1 = call(REMOTE_VIEWER.STATE, win1);
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, {
    op: 'start',
    displayId: 'd1',
    multiDisplay: true,
  });

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  const win2 = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2 = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, {
    op: 'start',
    displayId: 'd2',
    multiDisplay: true,
  });

  win1.webContents.send.mockClear();
  win2.webContents.send.mockClear();

  await call(REMOTE_VIEWER.PREFERENCES, win1, state1.generation, { hostMute: true });
  const win2ActiveCalls = win2.webContents.send.mock.calls.filter(
    ([channel]: [string]) => channel === REMOTE_VIEWER.ACTIVE,
  );
  expect(win2ActiveCalls).toHaveLength(1);
  expect(win2ActiveCalls[0][1].preferences.hostMute).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win2).preferences.hostMute).toBe(true);
  expect(
    win1.webContents.send.mock.calls.filter(
      ([channel]: [string]) => channel === REMOTE_VIEWER.ACTIVE,
    ),
  ).toHaveLength(0);

  win1.webContents.send.mockClear();
  win2.webContents.send.mockClear();

  await call(REMOTE_VIEWER.PREFERENCES, win2, state2.generation, { hostMute: false });
  const win1ActiveCalls = win1.webContents.send.mock.calls.filter(
    ([channel]: [string]) => channel === REMOTE_VIEWER.ACTIVE,
  );
  expect(win1ActiveCalls).toHaveLength(1);
  expect(win1ActiveCalls[0][1].preferences.hostMute).toBe(false);
  expect(call(REMOTE_VIEWER.STATE, win1).preferences.hostMute).toBe(false);

  fixture.calls.length = 0;
  win2.webContents.send.mockClear();
  await call(REMOTE_VIEWER.PREFERENCES, win1, state1.generation, { lockOnExit: true });
  await vi.waitFor(() => {
    expect(
      fixture.calls.some(
        ([, , [req]]) =>
          req.op === 'heartbeat' && req.lease === 'lease-2' && req.lockOnExit === true,
      ),
    ).toBe(true);
  });
  expect(call(REMOTE_VIEWER.STATE, win2).preferences.lockOnExit).toBe(true);

  win1.webContents.send.mockClear();
  win2.webContents.send.mockClear();
  await call(REMOTE_VIEWER.PREFERENCES, win1, state1.generation, { localIme: true });
  const win2LocalImeCalls = win2.webContents.send.mock.calls.filter(
    ([channel]: [string]) => channel === REMOTE_VIEWER.ACTIVE,
  );
  expect(win2LocalImeCalls).toHaveLength(1);
  expect(win2LocalImeCalls[0][1].preferences.localIme).toBe(true);
  expect(call(REMOTE_VIEWER.STATE, win2).preferences.localIme).toBe(true);

  win1.webContents.send.mockClear();
  win2.webContents.send.mockClear();
  await call(REMOTE_VIEWER.PREFERENCES, win2, state2.generation, { localIme: false });
  const win1LocalImeCalls = win1.webContents.send.mock.calls.filter(
    ([channel]: [string]) => channel === REMOTE_VIEWER.ACTIVE,
  );
  expect(win1LocalImeCalls).toHaveLength(1);
  expect(win1LocalImeCalls[0][1].preferences.localIme).toBe(false);
  expect(call(REMOTE_VIEWER.STATE, win1).preferences.localIme).toBe(false);
});

it('activates the requested inactive display when reusing a multi-tab sibling window via openDisplay or open', async () => {
  const sender: any = { id: 104 };
  let leaseCount = 0;
  const displays = [
    { id: 'd1', name: 'Left', width: 1920, height: 1080 },
    { id: 'd2', name: 'Center', width: 1920, height: 1080 },
    { id: 'd3', name: 'Right', width: 1920, height: 1080 },
  ];
  vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
    fixture.calls.push([device, _channel, [req]]);
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'win32',
          multiDisplay: true,
          displays,
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      const display = displays.find((item) => item.id === req.displayId) ?? displays[0];
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display,
          controlling: true,
        },
      };
    }
    if (req.op === 'switchDisplay') {
      const display = displays.find((item) => item.id === req.displayId) ?? displays[0];
      return {
        ok: true,
        result: {
          lease: req.lease,
          display,
          controlling: true,
          videoKept: true,
        },
      };
    }
    return { ok: true, result: { ok: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-3', name: 'Triple-PC' });
  const win1 = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win1);
  call(REMOTE_VIEWER.PRESENTED, win1);
  const state1 = call(REMOTE_VIEWER.STATE, win1);
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'start', displayId: 'd1', multiDisplay: true });

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2', screenX: 1600, screenY: 200 });
  const win2 = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win2);
  call(REMOTE_VIEWER.PRESENTED, win2);
  const state2 = call(REMOTE_VIEWER.STATE, win2);
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd3', screenX: 2200, screenY: 200 });
  const win3 = fixture.windows[2];
  call(REMOTE_VIEWER.READY, win3);
  call(REMOTE_VIEWER.PRESENTED, win3);
  const state3 = call(REMOTE_VIEWER.STATE, win3);
  await call(REMOTE_VIEWER.REQUEST, win3, state3.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, win3, state3.generation, { op: 'start', displayId: 'd3', multiDisplay: true });

  win2.getBounds = () => ({ x: 1400, y: 100, width: 1000, height: 700 });
  const win2Bounds = win2.getBounds();
  await call(REMOTE_VIEWER.OPEN, win3, {
    generation: state3.generation,
    displayId: 'd3',
    screenX: win2Bounds.x + 120,
    screenY: win2Bounds.y + 24,
  });
  expect(call(REMOTE_VIEWER.STATE, win2).ownedDisplays).toEqual(['d2', 'd3']);

  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, {
    op: 'switchDisplay',
    lease: 'lease-2',
    displayId: 'd3',
  });
  await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, {
    op: 'switchDisplay',
    lease: 'lease-2',
    displayId: 'd2',
  });

  const beforeSeq = call(REMOTE_VIEWER.STATE, win2).activateDisplaySeq ?? 0;
  win2.webContents.send.mockClear();
  win2.focus.mockClear();

  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd3' });
  expect(fixture.windows).toHaveLength(3);
  expect(call(REMOTE_VIEWER.STATE, win3).active).toBe(false);
  const afterOpenDisplay = call(REMOTE_VIEWER.STATE, win2);
  expect(afterOpenDisplay.activateDisplayId).toBe('d3');
  expect(afterOpenDisplay.activateDisplaySeq).toBeGreaterThan(beforeSeq);
  expect(
    win2.webContents.send.mock.calls.some(
      ([channel, payload]: [string, any]) =>
        channel === REMOTE_VIEWER.ACTIVE &&
        payload.activateDisplayId === 'd3' &&
        payload.activateDisplaySeq === afterOpenDisplay.activateDisplaySeq,
    ),
  ).toBe(true);
  expect(win2.focus).toHaveBeenCalled();

  win2.webContents.send.mockClear();
  await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2' });
  const afterOverride = call(REMOTE_VIEWER.STATE, win2);
  expect(afterOverride.activateDisplayId).toBe('d2');
  expect(afterOverride.activateDisplaySeq).toBeGreaterThan(afterOpenDisplay.activateDisplaySeq);

  win2.webContents.send.mockClear();
  win2.focus.mockClear();
  manager.open(sender, { deviceId: 'host-3', name: 'Triple-PC', displayId: 'd3' });
  expect(fixture.windows).toHaveLength(3);
  expect(call(REMOTE_VIEWER.STATE, win3).active).toBe(false);
  const afterDirectOpen = call(REMOTE_VIEWER.STATE, win2);
  expect(afterDirectOpen.activateDisplayId).toBe('d3');
  expect(afterDirectOpen.activateDisplaySeq).toBeGreaterThan(afterOverride.activateDisplaySeq);
  expect(
    win2.webContents.send.mock.calls.some(
      ([channel, payload]: [string, any]) =>
        channel === REMOTE_VIEWER.ACTIVE &&
        payload.activateDisplayId === 'd3' &&
        payload.activateDisplaySeq === afterDirectOpen.activateDisplaySeq,
    ),
  ).toBe(true);
  expect(win2.focus).toHaveBeenCalled();
});

it('aborts display transfer and rolls back ownership when source switch or close does not release the display', async () => {
  vi.useFakeTimers();
  try {
    const sender: any = { id: 105 };
    let leaseCount = 0;
    const displays = [
      { id: 'd1', name: 'Left', width: 1920, height: 1080 },
      { id: 'd2', name: 'Center', width: 1920, height: 1080 },
      { id: 'd3', name: 'Right', width: 1920, height: 1080 },
    ];
    vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
      fixture.calls.push([device, _channel, [req]]);
      if (req.op === 'capabilities') {
        return {
          ok: true,
          result: {
            version: 1,
            enabled: true,
            canControl: true,
            platform: 'win32',
            multiDisplay: true,
            displays,
          },
        };
      }
      if (req.op === 'start') {
        leaseCount += 1;
        const display = displays.find((item) => item.id === req.displayId) ?? displays[0];
        return {
          ok: true,
          result: {
            lease: `lease-${leaseCount}`,
            display,
            controlling: true,
          },
        };
      }
      return { ok: true, result: { ok: true } };
    });

    manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
    manager.register();
    manager.open(sender, { deviceId: 'host-timeout', name: 'Timeout-PC' });
    const win1 = fixture.windows[0];
    call(REMOTE_VIEWER.READY, win1);
    call(REMOTE_VIEWER.PRESENTED, win1);
    const state1 = call(REMOTE_VIEWER.STATE, win1);
    await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'capabilities' });
    await call(REMOTE_VIEWER.REQUEST, win1, state1.generation, { op: 'start', displayId: 'd1', multiDisplay: true });

    await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd2', screenX: 1600, screenY: 200 });
    const win2 = fixture.windows[1];
    win2.getBounds = () => ({ x: 1400, y: 100, width: 1000, height: 700 });
    call(REMOTE_VIEWER.READY, win2);
    call(REMOTE_VIEWER.PRESENTED, win2);
    const state2 = call(REMOTE_VIEWER.STATE, win2);
    await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'capabilities' });
    await call(REMOTE_VIEWER.REQUEST, win2, state2.generation, { op: 'start', displayId: 'd2', multiDisplay: true });

    await call(REMOTE_VIEWER.OPEN, win1, { generation: state1.generation, displayId: 'd3', screenX: 2200, screenY: 200 });
    const win3 = fixture.windows[2];
    call(REMOTE_VIEWER.READY, win3);
    call(REMOTE_VIEWER.PRESENTED, win3);
    const state3 = call(REMOTE_VIEWER.STATE, win3);
    await call(REMOTE_VIEWER.REQUEST, win3, state3.generation, { op: 'capabilities' });
    await call(REMOTE_VIEWER.REQUEST, win3, state3.generation, { op: 'start', displayId: 'd3', multiDisplay: true });

    const win2Bounds = win2.getBounds();
    await call(REMOTE_VIEWER.OPEN, win3, {
      generation: state3.generation,
      displayId: 'd3',
      screenX: win2Bounds.x + 120,
      screenY: win2Bounds.y + 24,
    });
    expect(call(REMOTE_VIEWER.STATE, win2).ownedDisplays).toEqual(['d2', 'd3']);

    win1.focus.mockClear();
    const beforeWin1ActivateSeq = call(REMOTE_VIEWER.STATE, win1).activateDisplaySeq ?? 0;
    const transferTimeout = call(REMOTE_VIEWER.OPEN, win1, {
      generation: state1.generation,
      action: 'merge',
      displayId: 'd2',
    });
    await vi.advanceTimersByTimeAsync(2500);
    await transferTimeout;

    const afterTimeoutWin1 = call(REMOTE_VIEWER.STATE, win1);
    const afterTimeoutWin2 = call(REMOTE_VIEWER.STATE, win2);
    expect(afterTimeoutWin1.activateDisplaySeq ?? 0).toBe(beforeWin1ActivateSeq);
    expect(afterTimeoutWin1.activateDisplayId).toBeUndefined();
    expect(win1.focus).not.toHaveBeenCalled();
    expect(afterTimeoutWin2.ownedDisplays).toEqual(['d2', 'd3']);
    expect(afterTimeoutWin1.siblingDisplays).toEqual(['d2', 'd3']);

    await call(REMOTE_VIEWER.OPEN, win1, {
      generation: state1.generation,
      action: 'merge',
      displayId: 'd3',
    });
    expect(call(REMOTE_VIEWER.STATE, win2).ownedDisplays).toEqual(['d2']);

    const entries = [...(manager as any).entries] as Array<any>;
    const win2Entry = entries.find((entry) => entry.window === win2);
    vi.spyOn(win2Entry.connection, 'closeAndWait').mockResolvedValueOnce(undefined);

    win1.focus.mockClear();
    const beforeCloseFailSeq = call(REMOTE_VIEWER.STATE, win1).activateDisplaySeq ?? 0;
    await call(REMOTE_VIEWER.OPEN, win1, {
      generation: state1.generation,
      action: 'merge',
      displayId: 'd2',
    });

    const afterCloseFailWin1 = call(REMOTE_VIEWER.STATE, win1);
    const afterCloseFailWin2 = call(REMOTE_VIEWER.STATE, win2);
    expect(afterCloseFailWin1.activateDisplaySeq ?? 0).toBe(beforeCloseFailSeq);
    expect(win1.focus).not.toHaveBeenCalled();
    expect(afterCloseFailWin2.active).toBe(true);
    expect(afterCloseFailWin2.ownedDisplays).toEqual(['d2']);
    expect(afterCloseFailWin1.siblingDisplays).toEqual(['d2']);
  } finally {
    vi.useRealTimers();
  }
});

it('exposes active desktop target deviceIds via ACTIVE_TARGETS and emits changes on open and close', async () => {
  const pushed: string[][] = [];
  const sender: any = {
    id: 109,
    isDestroyed: () => false,
    send: vi.fn((channel: string, ids: string[]) => {
      if (channel === REMOTE_VIEWER.ACTIVE_TARGETS_CHANGED) pushed.push(ids);
    }),
  };
  const mainWin: any = { isDestroyed: () => false, webContents: sender };
  fixture.windows.push(mainWin);
  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  expect(call(REMOTE_VIEWER.ACTIVE_TARGETS, { webContents: sender })).toEqual([]);

  manager.open(sender, { deviceId: 'host-active', name: 'Office Mac' });
  const win = fixture.windows[1];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  expect(call(REMOTE_VIEWER.ACTIVE_TARGETS, { webContents: sender })).toEqual(['host-active']);
  expect(pushed).toEqual([['host-active']]);

  const state = call(REMOTE_VIEWER.STATE, win);
  await call(REMOTE_VIEWER.CLOSE, win, state.generation);
  expect(call(REMOTE_VIEWER.ACTIVE_TARGETS, { webContents: sender })).toEqual([]);
  expect(pushed).toEqual([['host-active'], []]);
});

it('resets shortcutCapture status via SHORTCUT_PERMISSION IPC and propagates keyboard preference patches across peer windows', async () => {
  const sender: any = { id: 100 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0];
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  const entries = [...(manager as any).entries] as Array<any>;
  const entry = entries.find((item) => item.window === win);
  const resetSpy = vi.spyOn(entry.shortcutCapture, 'resetStatus');
  const untrusted = fixture.handlers.get(REMOTE_VIEWER.SHORTCUT_PERMISSION)!;
  await expect(untrusted({ sender: win.webContents, senderFrame: {} })).rejects.toThrow();

  const updated = await call(REMOTE_VIEWER.PREFERENCES, win, generation, {
    smartKeyMapping: false,
    captureSystemShortcuts: false,
  });
  expect(updated).toMatchObject({ smartKeyMapping: false, captureSystemShortcuts: false });
  expect(entry.connection.captureSystemShortcutsPreference).toBe(false);

  const permissionPromise = call(REMOTE_VIEWER.SHORTCUT_PERMISSION, win);
  expect(resetSpy).toHaveBeenCalledOnce();
  await permissionPromise.catch(() => {});
});

it('spawns viewer-shortcuts helper with piped stdio so macOS caller auth checks all three descriptors', async () => {
  fixture.spawns.length = 0;
  fixture.spawnStderrResumes = 0;
  const sender: any = { id: 101 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0]!;
  win.isFullScreen = () => true;
  win.getNativeWindowHandle = () => {
    const handle = Buffer.alloc(8);
    handle.writeBigInt64LE(12345n);
    return handle;
  };
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);
  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { lease: 'lease-a', controlling: true },
  });
  await call(REMOTE_VIEWER.REQUEST, win, generation, {
    op: 'start',
    displayId: 'screen',
    control: true,
  });
  await call(REMOTE_VIEWER.INPUT_FOCUS, win, generation, true);
  await Promise.resolve();
  await Promise.resolve();

  const shortcutSpawn = fixture.spawns.find((item) => item.args[0] === '--viewer-shortcuts');
  if (process.platform === 'darwin' || process.platform === 'win32') {
    expect(shortcutSpawn).toBeDefined();
    expect(shortcutSpawn.options).toMatchObject({ stdio: 'pipe', windowsHide: true });
    expect(fixture.spawnStderrResumes).toBeGreaterThanOrEqual(1);
    shortcutSpawn.child.stdout.emit('data', Buffer.from('ready\n'));
    expect(win.webContents.send).toHaveBeenCalledWith(REMOTE_VIEWER.SYSTEM_KEY, {
      kind: 'status',
      status: 'active',
    });
  }
});

it('requires an active control lease before capturing fullscreen system shortcuts and resyncs on control transitions', async () => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  fixture.spawns.length = 0;
  const sender: any = { id: 102 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const win = fixture.windows[0]!;
  win.isFullScreen = () => true;
  win.getNativeWindowHandle = () => {
    const handle = Buffer.alloc(8);
    handle.writeBigInt64LE(54321n);
    return handle;
  };
  call(REMOTE_VIEWER.READY, win);
  call(REMOTE_VIEWER.PRESENTED, win);
  const { generation } = call(REMOTE_VIEWER.STATE, win);

  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { lease: 'lease-view', controlling: false },
  });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'start', displayId: 'screen' });
  await call(REMOTE_VIEWER.INPUT_FOCUS, win, generation, true);
  await Promise.resolve();
  await Promise.resolve();
  expect(fixture.spawns.filter((item) => item.args[0] === '--viewer-shortcuts')).toHaveLength(0);

  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { lease: 'lease-view', controlling: true },
  });
  await call(REMOTE_VIEWER.REQUEST, win, generation, {
    op: 'control',
    lease: 'lease-view',
    enabled: true,
  });
  await Promise.resolve();
  await Promise.resolve();
  const activeSpawns = fixture.spawns.filter((item) => item.args[0] === '--viewer-shortcuts');
  expect(activeSpawns).toHaveLength(1);

  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { lease: 'lease-view', controlling: false },
  });
  await call(REMOTE_VIEWER.REQUEST, win, generation, { op: 'heartbeat', lease: 'lease-view' });
  expect(activeSpawns[0].child.kill).toHaveBeenCalledOnce();
});

it('preserves fullscreen shortcut capture after a cached viewer window is destroyed and replaced', async () => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  fixture.spawns.length = 0;
  const sender: any = { id: 103 };
  manager = new RemoteDesktopViewerWindows((value) => value === sender);
  manager.register();
  manager.open(sender, { deviceId: 'a', name: 'A' });
  const firstWin = fixture.windows[0]!;
  call(REMOTE_VIEWER.READY, firstWin);
  call(REMOTE_VIEWER.PRESENTED, firstWin);

  firstWin.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  firstWin.destroy();

  manager.open(sender, { deviceId: 'a', name: 'A' });
  expect(fixture.windows.length).toBeGreaterThanOrEqual(2);
  const replacementWin = fixture.windows[fixture.windows.length - 1]!;
  expect(replacementWin).not.toBe(firstWin);
  replacementWin.isFullScreen = () => true;
  replacementWin.getNativeWindowHandle = () => {
    const handle = Buffer.alloc(8);
    handle.writeBigInt64LE(98765n);
    return handle;
  };
  call(REMOTE_VIEWER.READY, replacementWin);
  call(REMOTE_VIEWER.PRESENTED, replacementWin);
  const { generation } = call(REMOTE_VIEWER.STATE, replacementWin);

  vi.mocked(remoteInvoke).mockResolvedValueOnce({
    ok: true,
    result: { lease: 'lease-recovered', controlling: true },
  });
  await call(REMOTE_VIEWER.REQUEST, replacementWin, generation, {
    op: 'start',
    displayId: 'screen',
    control: true,
  });
  await call(REMOTE_VIEWER.INPUT_FOCUS, replacementWin, generation, true);
  await Promise.resolve();
  await Promise.resolve();

  const spawns = fixture.spawns.filter((item) => item.args[0] === '--viewer-shortcuts');
  expect(spawns).toHaveLength(1);
  spawns[0].child.stdout.emit('data', Buffer.from('ready\n'));
  expect(replacementWin.webContents.send).toHaveBeenCalledWith(REMOTE_VIEWER.SYSTEM_KEY, {
    kind: 'status',
    status: 'active',
  });
});

it('brings the main window forward when a child display window returns to it', async () => {
  const sender: any = { id: 104 };
  let leaseCount = 0;
  vi.mocked(remoteInvoke).mockImplementation(async (device, _channel, [req]: any[]) => {
    fixture.calls.push([device, _channel, [req]]);
    if (req.op === 'capabilities') {
      return {
        ok: true,
        result: {
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'win32',
          multiDisplay: true,
          displays: [
            { id: 'd1', name: 'Left', width: 1920, height: 1080 },
            { id: 'd2', name: 'Right', width: 1920, height: 1080 },
          ],
        },
      };
    }
    if (req.op === 'start') {
      leaseCount += 1;
      return {
        ok: true,
        result: {
          lease: `lease-${leaseCount}`,
          display: { id: req.displayId, name: req.displayId, width: 1920, height: 1080 },
          controlling: true,
        },
      };
    }
    return { ok: true, result: { ok: true } };
  });

  manager = new RemoteDesktopViewerWindows((value) => value === sender, undefined, undefined, false);
  manager.register();
  manager.open(sender, { deviceId: 'host-return', name: 'XD-PC' });
  const primary = fixture.windows[0];
  call(REMOTE_VIEWER.READY, primary);
  call(REMOTE_VIEWER.PRESENTED, primary);
  const primaryState = call(REMOTE_VIEWER.STATE, primary);
  await call(REMOTE_VIEWER.REQUEST, primary, primaryState.generation, { op: 'capabilities' });
  await call(REMOTE_VIEWER.REQUEST, primary, primaryState.generation, {
    op: 'start',
    displayId: 'd1',
    multiDisplay: true,
  });

  const openChild = async () => {
    await call(REMOTE_VIEWER.OPEN, primary, {
      generation: primaryState.generation,
      displayId: 'd2',
    });
    const child = fixture.windows[1];
    call(REMOTE_VIEWER.READY, child);
    call(REMOTE_VIEWER.PRESENTED, child);
    const state = call(REMOTE_VIEWER.STATE, child);
    await call(REMOTE_VIEWER.REQUEST, child, state.generation, { op: 'capabilities' });
    await call(REMOTE_VIEWER.REQUEST, child, state.generation, {
      op: 'start',
      displayId: 'd2',
      multiDisplay: true,
    });
    return { child, state };
  };
  const minimizePrimary = () => {
    primary.isMinimized = () => true;
    primary.restore.mockClear();
    primary.focus.mockClear();
  };

  let { child, state: childState } = await openChild();
  minimizePrimary();
  await call(REMOTE_VIEWER.OPEN, child, {
    generation: childState.generation,
    action: 'merge',
    displayId: 'd2',
  });
  expect(call(REMOTE_VIEWER.STATE, child).active).toBe(false);
  expect(primary.restore).toHaveBeenCalled();
  expect(primary.focus).toHaveBeenCalled();

  ({ child, state: childState } = await openChild());
  minimizePrimary();
  const bounds = primary.getBounds();
  await call(REMOTE_VIEWER.OPEN, child, {
    generation: childState.generation,
    displayId: 'd2',
    screenX: bounds.x + 120,
    screenY: bounds.y + 24,
  });
  expect(call(REMOTE_VIEWER.STATE, child).active).toBe(false);
  expect(primary.restore).toHaveBeenCalled();
  expect(primary.focus).toHaveBeenCalled();

  ({ child, state: childState } = await openChild());
  minimizePrimary();
  await call(REMOTE_VIEWER.CLOSE, child, childState.generation);
  expect(call(REMOTE_VIEWER.STATE, child).active).toBe(false);
  expect(primary.restore).toHaveBeenCalled();
  expect(primary.focus).toHaveBeenCalled();
});
