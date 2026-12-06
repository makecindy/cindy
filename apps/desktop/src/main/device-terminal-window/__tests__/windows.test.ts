/**
 * 测试价值
 * - 生产入口与可观察结果：DeviceTerminalWindows 注册的 IPC handler（open / start / write / resize / 关窗）与
 *   resolveSshProgram；观察开了几扇窗、启动了哪个程序带什么参数、哪些输入进了 PTY、推给窗口的输出与退出。
 * - 规则依据：electron-security-and-process-boundaries.md §5（IPC 校验真实 sender 与资源归属，不信任 renderer
 *   传入的命令）、§3.1（辅助窗口隐藏复用，二次打开不重建 BrowserWindow）。
 * - 现有覆盖缺口：新模块；远程桌面查看器的测试不涉及本机进程启动。
 * - 最小失败输入：任务窗口以外的 sender 调 open；别名未就绪；`-oProxyCommand=…` 形式的别名；
 *   另一扇窗或旧 generation 的 write；关窗后同一扇窗给下一台设备复用。
 * - tier：unit（electron 与 PTY 均为进程内 fake，不起真实 ssh）。
 */
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  windows: [] as any[],
  handlers: new Map<string, Function>(),
  listeners: new Map<string, Function>(),
  aliases: new Map<string, string>(),
  spawns: [] as any[],
  canUseDeviceLink: true,
  /** Whether some device has a ready alias for the background spare (off: no spare is prepared). */
  prewarm: true,
  /** Main-side listeners of "the hosts kept for the person's other devices changed". */
  hostsChanged: new Set<() => void>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: Function) => fixture.handlers.set(name, fn),
    on: (name: string, fn: Function) => fixture.listeners.set(name, fn),
  },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../appSessionState', () => ({ isAppSessionBoundaryPending: () => false }));
vi.mock('../../appCapabilities', () => ({
  getAppCapabilities: () => ({ canUseDeviceLink: fixture.canUseDeviceLink }),
}));
vi.mock('../../i18n.desktop', () => ({ t: (s: string) => s }));
vi.mock('../../device-link/index', () => ({ getSelfDeviceId: () => 'self' }));
vi.mock('../../ssh-access/ipc.desktop', () => ({
  readyDeviceSshAlias: async (deviceId: string) => fixture.aliases.get(deviceId) ?? null,
  hasReadyDeviceSshAlias: async () => fixture.prewarm && fixture.aliases.size > 0,
  onSshDeviceHostsChanged: (listener: () => void) => {
    fixture.hostsChanged.add(listener);
    return () => fixture.hostsChanged.delete(listener);
  },
}));
vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: () => {},
  isTrustedTopLevelCindyRendererEvent: (event: any) => event.senderFrame === event.sender.mainFrame,
  isTrustedCindyRendererWindow: () => true,
}));
vi.mock('../../utils/ipcValidate', () => ({
  throwIpcError: (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  },
}));
vi.mock('../../resource-usage-window/window', () => ({
  createResourceUsageWindow: () => {
    const window: any = new EventEmitter();
    const contents: any = new EventEmitter();
    let visible = false;
    let destroyed = false;
    Object.assign(contents, {
      id: fixture.windows.length + 1,
      mainFrame: {},
      isDestroyed: () => destroyed,
      send: vi.fn(),
    });
    Object.assign(window, {
      webContents: contents,
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      isMinimized: () => false,
      isFullScreen: () => false,
      setTitle: vi.fn(),
      restore: vi.fn(),
      focus: vi.fn(),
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
        contents.emit('destroyed');
        window.emit('closed');
      },
    });
    fixture.windows.push(window);
    return window;
  },
}));

import { DEVICE_TERMINAL } from '../../../shared/deviceTerminal';
import { resolveSshProgram } from '../sshCommand';
import { DeviceTerminalWindows } from '../windows';

function fakePty() {
  const data = new Set<(chunk: string) => void>();
  const exit = new Set<(info: { exitCode: number; signal?: number }) => void>();
  return {
    pid: 4242,
    written: [] as string[],
    resized: [] as Array<[number, number]>,
    killed: false,
    onData: (cb: (chunk: string) => void) => (data.add(cb), { dispose: () => data.delete(cb) }),
    onExit: (cb: (info: { exitCode: number }) => void) => (exit.add(cb), { dispose: () => exit.delete(cb) }),
    write(chunk: string) {
      this.written.push(chunk);
    },
    resize(cols: number, rows: number) {
      this.resized.push([cols, rows]);
    },
    kill() {
      this.killed = true;
    },
    emitData: (chunk: string) => data.forEach((cb) => cb(chunk)),
    emitExit: (exitCode: number) => exit.forEach((cb) => cb({ exitCode })),
  };
}

let manager: DeviceTerminalWindows | null = null;
const mainSender: any = { id: 100, isDestroyed: () => false };

function setup(extra: { enableSpareReplenish?: boolean } = {}) {
  manager = new DeviceTerminalWindows((sender) => sender === mainSender, {
    spawn: ((command: string, args: string[], options: any) => {
      const pty = fakePty();
      fixture.spawns.push({ command, args, cols: options.cols, rows: options.rows, pty });
      return pty;
    }) as any,
    program: (alias) => ({ command: '/usr/bin/ssh', args: [alias] }),
    platform: 'darwin',
    ...extra,
  });
  manager.register();
  return manager;
}

const event = (win: any) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const call = (channel: string, win: any, ...args: unknown[]) => fixture.handlers.get(channel)!(event(win), ...args);
const fire = (channel: string, win: any, ...args: unknown[]) => fixture.listeners.get(channel)!(event(win), ...args);
const pushed = (win: any, channel: string) =>
  win.webContents.send.mock.calls.filter(([name]: [string]) => name === channel).map(([, payload]: unknown[]) => payload);

afterEach(() => {
  manager?.reset();
  manager = null;
  fixture.windows = [];
  fixture.handlers.clear();
  fixture.listeners.clear();
  fixture.aliases.clear();
  fixture.spawns = [];
  fixture.canUseDeviceLink = true;
  fixture.prewarm = true;
  fixture.hostsChanged.clear();
});

const hostsChanged = () => fixture.hostsChanged.forEach((listener) => listener());

it('opens only for the app window and only for a device whose ssh alias is ready', async () => {
  setup();
  fixture.aliases.set('cloud', 'cindy-singapore');
  const outsider: any = { id: 7, isDestroyed: () => false };
  await expect(manager!.open(outsider, { deviceId: 'cloud', name: 'Cloud' })).rejects.toThrow('PERMISSION_DENIED');
  await expect(manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' })).rejects.toThrow('SSH_NOT_READY');
  await expect(manager!.open(mainSender, { deviceId: 'self', name: 'Me' })).rejects.toThrow('INVALID_PARAMS');
  expect(fixture.windows).toHaveLength(0);

  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  expect(call(DEVICE_TERMINAL.STATE, win)).toMatchObject({
    target: { deviceId: 'cloud', name: 'Cloud', alias: 'cindy-singapore' },
  });
});

it('runs OpenSSH with the alias as its only argument and keeps each window to its own session', async () => {
  setup();
  fixture.aliases.set('cloud', 'cindy-singapore');
  fixture.aliases.set('mac', 'cindy-mac');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  await manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' });
  const [cloudWin, macWin] = fixture.windows;
  const cloud = call(DEVICE_TERMINAL.STATE, cloudWin);
  const mac = call(DEVICE_TERMINAL.STATE, macWin);

  await call(DEVICE_TERMINAL.START, cloudWin, cloud.generation, 120, 40);
  expect(fixture.spawns).toEqual([
    expect.objectContaining({ command: '/usr/bin/ssh', args: ['cindy-singapore'], cols: 120, rows: 40 }),
  ]);
  // A window cannot start another window's binding, nor an old one.
  await expect(call(DEVICE_TERMINAL.START, macWin, cloud.generation, 80, 24)).rejects.toThrow('DEVICE_TERMINAL_STALE');
  await expect(call(DEVICE_TERMINAL.START, cloudWin, cloud.generation, 0, 24)).rejects.toThrow('INVALID_PARAMS');

  const pty = fixture.spawns[0].pty;
  fire(DEVICE_TERMINAL.WRITE, cloudWin, cloud.generation, 'ls\r');
  fire(DEVICE_TERMINAL.WRITE, macWin, mac.generation, 'rm -rf ~\r');
  fire(DEVICE_TERMINAL.WRITE, macWin, cloud.generation, 'whoami\r');
  fire(DEVICE_TERMINAL.RESIZE, cloudWin, cloud.generation, 100, 30);
  fire(DEVICE_TERMINAL.RESIZE, cloudWin, cloud.generation, 5000, 30);
  await Promise.resolve();
  expect(pty.written).toEqual(['ls\r']);
  expect(pty.resized).toEqual([[100, 30]]);

  pty.emitData('Welcome');
  pty.emitExit(255);
  expect(pushed(cloudWin, DEVICE_TERMINAL.DATA)).toEqual([{ generation: cloud.generation, chunk: 'Welcome' }]);
  expect(pushed(cloudWin, DEVICE_TERMINAL.EXIT)).toEqual([
    { generation: cloud.generation, exit: { code: 255, signal: null } },
  ]);
  expect(pushed(macWin, DEVICE_TERMINAL.DATA)).toEqual([]);
});

it('focuses the open window for the same device, keeps one hidden window for reuse and releases the rest', async () => {
  setup();
  fixture.aliases.set('cloud', 'cindy-singapore');
  fixture.aliases.set('mac', 'cindy-mac');
  const live = () => fixture.windows.filter((w) => !w.isDestroyed());
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  call(DEVICE_TERMINAL.READY, win);
  call(DEVICE_TERMINAL.PRESENTED, win);
  const first = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, first.generation, 80, 24);
  // A ready alias keeps one hidden, unbound spare in the background.
  await vi.waitFor(() => expect(live()).toHaveLength(2));
  const spare = fixture.windows[1];

  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud (renamed)' });
  // The device keeps its window and session.
  expect(fixture.windows.filter((w) => w.isVisible())).toEqual([win]);
  expect(call(DEVICE_TERMINAL.STATE, win)).toMatchObject({ generation: first.generation, target: { name: 'Cloud (renamed)' } });
  expect(fixture.spawns[0].pty.killed).toBe(false);

  // Closing ends the ssh process. A spare already waits, so this window is released, not kept hidden.
  win.emit('close', { preventDefault: () => {} });
  expect(fixture.spawns[0].pty.killed).toBe(true);
  expect(win.isDestroyed()).toBe(true);
  fire(DEVICE_TERMINAL.WRITE, win, first.generation, 'late\r');
  expect(fixture.spawns[0].pty.written).toEqual([]);

  // The next device takes the spare (a new spare is prepared behind it).
  await manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' });
  expect(call(DEVICE_TERMINAL.STATE, spare).target).toMatchObject({ deviceId: 'mac' });
  call(DEVICE_TERMINAL.READY, spare);
  call(DEVICE_TERMINAL.PRESENTED, spare);
  expect(spare.isVisible()).toBe(true);

  // Taking the spare prepared a new one, so this window is released too: one hidden, unbound window remains.
  await vi.waitFor(() => expect(live()).toHaveLength(2));
  spare.emit('close', { preventDefault: () => {} });
  expect(spare.isDestroyed()).toBe(true);
  expect(live()).toHaveLength(1);
  expect(live()[0].isVisible()).toBe(false);
  expect(call(DEVICE_TERMINAL.STATE, live()[0]).target).toBeNull();
});

it('keeps the hidden spare only while some device is reachable over ssh', async () => {
  setup();
  const live = () => fixture.windows.filter((w) => !w.isDestroyed());
  // Access that becomes ready after start prepares the spare.
  fixture.aliases.set('cloud', 'cindy-singapore');
  hostsChanged();
  await vi.waitFor(() => expect(live()).toHaveLength(1));
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  await call(DEVICE_TERMINAL.START, win, call(DEVICE_TERMINAL.STATE, win).generation, 80, 24);
  await vi.waitFor(() => expect(live()).toHaveLength(2));

  // No device is reachable any more: the hidden spare is released, the open window keeps its session.
  fixture.aliases.clear();
  hostsChanged();
  await vi.waitFor(() => expect(live()).toEqual([win]));
  expect(fixture.spawns[0].pty.killed).toBe(false);
});

it('hides a closed window for reuse when no spare waits', async () => {
  setup();
  fixture.prewarm = false;
  fixture.aliases.set('cloud', 'cindy-singapore');
  fixture.aliases.set('mac', 'cindy-mac');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  call(DEVICE_TERMINAL.READY, win);
  call(DEVICE_TERMINAL.PRESENTED, win);
  win.emit('close', { preventDefault: () => {} });
  expect(win.isDestroyed()).toBe(false);
  expect(win.isVisible()).toBe(false);
  expect(call(DEVICE_TERMINAL.STATE, win).target).toBeNull();
  await manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' });
  expect(fixture.windows).toEqual([win]);
  expect(call(DEVICE_TERMINAL.STATE, win).target).toMatchObject({ deviceId: 'mac' });
  expect(win.isVisible()).toBe(true);
});

it('does not prewarm or keep hidden spare windows when enableSpareReplenish is false', async () => {
  setup({ enableSpareReplenish: false });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.syncSpare();
  hostsChanged();
  await Promise.resolve();
  expect(fixture.windows).toHaveLength(0);

  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  expect(fixture.windows).toHaveLength(1);
  const win = fixture.windows[0];
  call(DEVICE_TERMINAL.READY, win);
  call(DEVICE_TERMINAL.PRESENTED, win);
  expect(win.isVisible()).toBe(true);

  win.emit('close', { preventDefault: () => {} });
  expect(win.isDestroyed()).toBe(true);
  expect(fixture.windows).toHaveLength(1);
});

it.each([
  ['an option-shaped alias', '-oProxyCommand=touch /tmp/x', { platform: 'darwin', env: { PATH: '/usr/bin' } }, [], null],
  ['an alias with a space', 'cindy a', { platform: 'darwin', env: { PATH: '/usr/bin' } }, ['/usr/bin/ssh'], null],
  ['PATH on macOS', 'cindy-mac', { platform: 'darwin', env: { PATH: '/opt/homebrew/bin:/usr/bin' } },
    ['/opt/homebrew/bin/ssh', '/usr/bin/ssh'], { command: '/opt/homebrew/bin/ssh', args: ['cindy-mac'] }],
  ['a Dock-launched app without ssh on PATH', 'cindy-mac', { platform: 'linux', env: { PATH: '/bin' } },
    ['/usr/bin/ssh'], { command: '/usr/bin/ssh', args: ['cindy-mac'] }],
  ['the OpenSSH client Windows ships', 'cindy-pc', { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } },
    ['C:\\Windows\\System32\\OpenSSH\\ssh.exe'], { command: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe', args: ['cindy-pc'] }],
  ['Windows without an OpenSSH client', 'cindy-pc', { platform: 'win32', env: { SystemRoot: 'C:\\Windows', Path: 'C:\\Tools' } },
    [], null],
] as const)('resolves the ssh command for %s', (_name, alias, options, files, expected) => {
  const exists = (file: string) => (files as readonly string[]).includes(file);
  expect(resolveSshProgram(alias, { ...options, exists } as any)).toEqual(expected);
});
