import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  windows: [] as any[],
  handlers: new Map<string, Function>(),
  listeners: new Map<string, Function>(),
  aliases: new Map<string, string>(),
  spawns: [] as any[],
  canUseDeviceLink: true,
  prewarm: true,
  hostsChanged: new Set<() => void>(),
  accountOwner: null as string | null,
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
vi.mock('../../appSessionState', () => ({
  isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({
    mode: fixture.accountOwner ? 'cloud' : 'signed-out',
    dataOwnerId: fixture.accountOwner,
    generation: 1,
  }),
}));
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
import { resolveSshProgram, tmuxSessionName } from '../sshCommand';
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

function setup(extra: ConstructorParameters<typeof DeviceTerminalWindows>[1] = {}) {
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
  vi.useRealTimers();
  fixture.windows = [];
  fixture.handlers.clear();
  fixture.listeners.clear();
  fixture.aliases.clear();
  fixture.spawns = [];
  fixture.canUseDeviceLink = true;
  fixture.prewarm = true;
  fixture.hostsChanged.clear();
  fixture.accountOwner = null;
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
  await vi.waitFor(() => expect(live()).toHaveLength(2));
  const spare = fixture.windows[1];

  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud (renamed)' });
  expect(fixture.windows.filter((w) => w.isVisible())).toEqual([win]);
  expect(call(DEVICE_TERMINAL.STATE, win)).toMatchObject({ generation: first.generation, target: { name: 'Cloud (renamed)' } });
  expect(fixture.spawns[0].pty.killed).toBe(false);

  win.emit('close', { preventDefault: () => {} });
  expect(fixture.spawns[0].pty.killed).toBe(true);
  expect(win.isDestroyed()).toBe(true);
  fire(DEVICE_TERMINAL.WRITE, win, first.generation, 'late\r');
  expect(fixture.spawns[0].pty.written).toEqual([]);

  await manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' });
  expect(call(DEVICE_TERMINAL.STATE, spare).target).toMatchObject({ deviceId: 'mac' });
  call(DEVICE_TERMINAL.READY, spare);
  call(DEVICE_TERMINAL.PRESENTED, spare);
  expect(spare.isVisible()).toBe(true);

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
  fixture.aliases.set('cloud', 'cindy-singapore');
  hostsChanged();
  await vi.waitFor(() => expect(live()).toHaveLength(1));
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  await call(DEVICE_TERMINAL.START, win, call(DEVICE_TERMINAL.STATE, win).generation, 80, 24);
  await vi.waitFor(() => expect(live()).toHaveLength(2));

  fixture.prewarm = false;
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
  expect(resolveSshProgram(alias, { ...options, exists, keepalive: false } as any)).toEqual(expected);
});

it('delegates both terminal events to the original Host instance without a local PTY or renderer ticket', async () => {
  const original = new AbortController();
  const terminal = new AbortController();
  const writes: unknown[] = [];
  const retireDocument = vi.fn();
  const invoke = vi.fn(async (entry: { channel: string }, _args: readonly unknown[]) =>
    entry.channel === DEVICE_TERMINAL.OPEN ? 'ticket' : 'instance');
  const proxy = {
    invoke, retireDocument,
    captureEvent: (entry: { channel: string }, args: readonly unknown[]) => async () => { writes.push([entry.channel, args]); },
  };
  const stream = {
    streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {},
    terminal: vi.fn(),
  };
  setup({ enableSpareReplenish: false, host: {
    stream: () => stream, proxy: () => proxy,
    document: sender => sender === mainSender ? { id: 'source', signal: original.signal } : { id: 'terminal', signal: terminal.signal },
  } });
  const opener = { webContents: mainSender };
  await call(DEVICE_TERMINAL.OPEN, opener, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  expect(await call(DEVICE_TERMINAL.START, win, generation, 80, 24)).toBeUndefined();
  expect(invoke.mock.calls[1][1]).toEqual(['ticket', generation, 80, 24]);
  fire(DEVICE_TERMINAL.WRITE, win, generation, 'first');
  fire(DEVICE_TERMINAL.RESIZE, win, generation, 90, 30);
  fire(DEVICE_TERMINAL.WRITE, opener, generation, 'foreign');
  fire(DEVICE_TERMINAL.WRITE, win, generation - 1, 'old');
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes).toEqual([
    [DEVICE_TERMINAL.WRITE, [generation, 'instance', 'first']],
    [DEVICE_TERMINAL.RESIZE, [generation, 'instance', 90, 30]],
  ]);
  fire(DEVICE_TERMINAL.WRITE, win, generation, 'queued');
  original.abort();
  fire(DEVICE_TERMINAL.RESIZE, win, generation, 1, 1);
  await Promise.resolve();
  expect(retireDocument).toHaveBeenCalledWith('terminal');
  expect(writes).toHaveLength(2);
  expect(fixture.spawns).toEqual([]);
});

it('does not fall back to local ssh when an attached terminal loses its Host', async () => {
  fixture.aliases.set('cloud', 'cindy-studio');
  setup({ host: { stream: () => undefined, proxy: () => undefined, document: () => undefined } });
  await expect(call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' }))
    .rejects.toThrow('PRECONDITION_FAILED');
  expect(fixture.spawns).toEqual([]);
  expect(fixture.windows).toEqual([]);
});

it('opens a fresh terminal document for the same device after the opener reloads', async () => {
  let opener = new AbortController();
  const retired = new Set<string>();
  const documents = new Map<number, AbortController>();
  const starts: AbortSignal[] = [];
  const proxy = {
    retireDocument(id: string) { retired.add(id); },
    captureEvent: () => async () => {},
    async invoke(entry: { channel: string }, _args: readonly unknown[], doc?: { id?: string; signal: AbortSignal }) {
      if (entry.channel === DEVICE_TERMINAL.OPEN) return 'ticket';
      if (!doc?.id || retired.has(doc.id)) throw new Error('Retired terminal document');
      starts.push(doc.signal);
      return 'instance';
    },
  };
  const stream = { streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {}, terminal: vi.fn() };
  setup({ enableSpareReplenish: false, host: {
    stream: () => stream, proxy: () => proxy,
    document(sender) {
      if (sender === mainSender) return { id: 'source', signal: opener.signal };
      const controller = documents.get(sender.id) ?? new AbortController();
      documents.set(sender.id, controller);
      return { id: 'terminal-' + sender.id, signal: controller.signal };
    },
  } });
  const open = () => call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  const start = (win: typeof fixture.windows[number]) =>
    call(DEVICE_TERMINAL.START, win, call(DEVICE_TERMINAL.STATE, win).generation, 80, 24);
  await open();
  const first = fixture.windows[0];
  await start(first);
  await open();
  expect(fixture.windows).toHaveLength(1);
  opener.abort();
  expect(retired.has('terminal-' + first.webContents.id)).toBe(true);
  expect(first.isDestroyed()).toBe(false);
  opener = new AbortController();
  await open();
  await start(fixture.windows.at(-1));
  expect(first.isDestroyed()).toBe(true);
  expect(starts).toHaveLength(2);
  expect(starts[1]).not.toBe(starts[0]);
  expect(fixture.spawns).toEqual([]);
});

it('retries on demand with a fresh ticket, coalesces opens and ignores invalid attached input', async () => {
  const opener = new AbortController();
  const terminal = new AbortController();
  const sends: unknown[] = [];
  const tickets: unknown[] = [];
  let opens = 0;
  const proxy = {
    retireDocument: vi.fn(),
    captureEvent: (_entry: unknown, args: readonly unknown[]) => async () => { sends.push(args); },
    async invoke(entry: { channel: string }, args: readonly unknown[]) {
      if (entry.channel === DEVICE_TERMINAL.OPEN) return 'ticket-' + ++opens;
      tickets.push(args[0]);
      if (tickets.length === 1) throw new Error('Temporary spawn failure');
      return 'instance';
    },
  };
  const stream = { streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {}, terminal: vi.fn() };
  setup({ enableSpareReplenish: false, host: {
    stream: () => stream, proxy: () => proxy,
    document: sender => sender === mainSender ? { id: 'source', signal: opener.signal } : { id: 'target', signal: terminal.signal },
  } });
  const open = () => call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  await Promise.all([open(), open()]);
  await open();
  expect(opens).toBe(1);
  expect(fixture.windows).toHaveLength(1);
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  const start = () => call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  await expect(start()).rejects.toThrow('Temporary spawn failure');
  expect(opens).toBe(1);
  expect(proxy.retireDocument).not.toHaveBeenCalled();
  await start();
  expect(tickets).toEqual(['ticket-1', 'ticket-2']);
  expect(stream.terminal).toHaveBeenCalledTimes(1);
  fire(DEVICE_TERMINAL.WRITE, win, generation, 'x'.repeat(1048577));
  fire(DEVICE_TERMINAL.RESIZE, win, generation, 0, 24);
  fire(DEVICE_TERMINAL.RESIZE, win, generation, 80, 1001);
  fire(DEVICE_TERMINAL.WRITE, win, generation, 'valid');
  await vi.waitFor(() => expect(sends).toEqual([[generation, 'instance', 'valid']]));
  opener.abort();
  await expect(start()).rejects.toThrow();
  expect(opens).toBe(2);
  expect(fixture.spawns).toEqual([]);
});

it('recovers the same local PTY inside the grace window and replays bounded output', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000, outputBufferBytes: 24 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  expect(fixture.spawns).toHaveLength(1);
  const pty = fixture.spawns[0].pty;

  pty.emitData('A'.repeat(10));
  pty.emitData('B'.repeat(10));
  pty.emitData('C'.repeat(10));
  win.webContents.send.mockClear();

  const oldFrame = win.webContents.mainFrame;
  win.webContents.mainFrame = {};
  win.webContents.emit('did-start-navigation', {}, '', false, true);
  expect(pty.killed).toBe(false);

  pty.emitData('D'.repeat(10));
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([]);
  fixture.listeners.get(DEVICE_TERMINAL.WRITE)!(
    { sender: win.webContents, senderFrame: oldFrame }, generation, 'stale-document',
  );
  fixture.listeners.get(DEVICE_TERMINAL.WRITE)!(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame }, generation, 'detached-input',
  );
  await Promise.resolve();
  expect(pty.written).toEqual([]);

  await call(DEVICE_TERMINAL.START, win, generation, 120, 40);
  expect(fixture.spawns).toHaveLength(1);
  expect(pty.resized).toContainEqual([120, 40]);
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([
    { generation, chunk: 'BBBB' + 'C'.repeat(10) + 'D'.repeat(10) },
  ]);

  pty.emitData('E');
  expect(pushed(win, DEVICE_TERMINAL.DATA).at(-1)).toEqual({ generation, chunk: 'E' });
  fire(DEVICE_TERMINAL.WRITE, win, generation, 'fresh');
  await Promise.resolve();
  expect(pty.written).toEqual(['fresh']);
});

it('ends the session when the renderer process is gone because the window is torn down', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  const pty = fixture.spawns[0].pty;
  pty.emitData('before-crash');
  win.webContents.send.mockClear();
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  expect(pty.killed).toBe(true);
  pty.emitData('after-crash');
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([]);
});

it('does not restore after the grace window expires and clears the buffer', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 20, outputBufferBytes: 1024 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  const first = fixture.spawns[0].pty;
  first.emitData('secret');
  win.webContents.send.mockClear();
  win.webContents.mainFrame = {};
  win.webContents.emit('did-start-navigation', {}, '', false, true);
  // real-wait: grace timer is real; wait past expiry to observe session end
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(first.killed).toBe(true);

  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  expect(fixture.spawns).toHaveLength(2);
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([]);
  expect(fixture.spawns[1].pty.killed).toBe(false);
});

it('ends the session and clears the buffer on window close and reset', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const closedWindow = fixture.windows[0];
  const closedGeneration = call(DEVICE_TERMINAL.STATE, closedWindow).generation;
  await call(DEVICE_TERMINAL.START, closedWindow, closedGeneration, 80, 24);
  const closedPty = fixture.spawns[0].pty;
  closedPty.emitData('closed-secret');
  closedWindow.emit('close', { preventDefault: () => {} });
  expect(closedPty.killed).toBe(true);
  closedPty.emitData('after-close');
  expect(pushed(closedWindow, DEVICE_TERMINAL.DATA)).toHaveLength(1);

  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const resetWindow = fixture.windows.at(-1);
  const resetGeneration = call(DEVICE_TERMINAL.STATE, resetWindow).generation;
  await call(DEVICE_TERMINAL.START, resetWindow, resetGeneration, 80, 24);
  const resetPty = fixture.spawns.at(-1).pty;
  resetPty.emitData('reset-secret');
  resetWindow.webContents.mainFrame = {};
  resetWindow.webContents.emit('did-start-navigation', {}, '', false, true);
  manager!.reset();
  expect(resetPty.killed).toBe(true);
  expect(() => call(DEVICE_TERMINAL.STATE, resetWindow)).toThrow('PERMISSION_DENIED');
  resetPty.emitData('after-reset');
  expect(pushed(resetWindow, DEVICE_TERMINAL.DATA).at(-1)).toEqual({ generation: resetGeneration, chunk: 'reset-secret' });
});

it('never replays output across devices or window entries', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  fixture.aliases.set('mac', 'cindy-mac');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  await manager!.open(mainSender, { deviceId: 'mac', name: 'Mac' });
  const [cloudWin, macWin] = fixture.windows;
  const cloud = call(DEVICE_TERMINAL.STATE, cloudWin);
  const mac = call(DEVICE_TERMINAL.STATE, macWin);
  await call(DEVICE_TERMINAL.START, cloudWin, cloud.generation, 80, 24);
  await call(DEVICE_TERMINAL.START, macWin, mac.generation, 80, 24);
  fixture.spawns[0].pty.emitData('cloud-secret');
  expect(pushed(macWin, DEVICE_TERMINAL.DATA)).toEqual([]);

  cloudWin.webContents.send.mockClear();
  macWin.webContents.send.mockClear();
  cloudWin.webContents.mainFrame = {};
  cloudWin.webContents.emit('did-start-navigation', {}, '', false, true);
  await call(DEVICE_TERMINAL.START, cloudWin, cloud.generation, 80, 24);
  expect(pushed(cloudWin, DEVICE_TERMINAL.DATA)).toEqual([{ generation: cloud.generation, chunk: 'cloud-secret' }]);
  expect(pushed(macWin, DEVICE_TERMINAL.DATA)).toEqual([]);
});

it('passes the tmux retention option through to ssh program construction', async () => {
  const programCalls: Array<[string, string | null | undefined]> = [];
  setup({
    enableSpareReplenish: false,
    program: (alias, session) => {
      programCalls.push([alias, session]);
      return { command: '/usr/bin/ssh', args: session ? [alias, 'tmux=' + session] : [alias] };
    },
  });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  expect(programCalls).toEqual([['cindy-singapore', null]]);
  expect(fixture.spawns[0].args).toEqual(['cindy-singapore']);

  await call(DEVICE_TERMINAL.START, win, generation, 80, 24, true);
  const session = tmuxSessionName('cloud');
  expect(programCalls[1]).toEqual(['cindy-singapore', session]);
  expect(session).toMatch(/^cindy-[0-9a-f]{16}$/);
  expect(session).not.toContain('cloud');
  expect(fixture.spawns[1].args).toEqual(['cindy-singapore', 'tmux=' + session]);
  expect(fixture.spawns[0].pty.killed).toBe(true);
});

it('scopes tmux retention and session names by the active account', async () => {
  const programCalls: Array<[string, string | null | undefined]> = [];
  setup({
    enableSpareReplenish: false,
    program: (alias, session) => {
      programCalls.push([alias, session]);
      return { command: '/usr/bin/ssh', args: [alias] };
    },
  });
  fixture.aliases.set('cloud', 'cindy-singapore');
  fixture.accountOwner = 'account-secret-a';
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const snapshot = call(DEVICE_TERMINAL.STATE, win);
  const expectedScope = createHash('sha256').update('account-secret-a').digest('hex').slice(0, 16);
  expect(snapshot.tmuxScope).toBe(expectedScope);
  expect(snapshot.tmuxScope).not.toContain('secret');
  await call(DEVICE_TERMINAL.START, win, snapshot.generation, 80, 24, true);
  expect(programCalls).toEqual([['cindy-singapore', tmuxSessionName('cloud', 'account-secret-a')]]);

  fixture.accountOwner = null;
  expect(call(DEVICE_TERMINAL.STATE, win).tmuxScope)
    .toBe(createHash('sha256').update('signed-out').digest('hex').slice(0, 16));
});

it('ends a local session and notifies the renderer when its ssh alias changes', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  const pty = fixture.spawns[0].pty;
  win.webContents.send.mockClear();

  fixture.aliases.set('cloud', 'cindy-rotated');
  hostsChanged();
  await vi.waitFor(() => expect(pty.killed).toBe(true));
  expect(call(DEVICE_TERMINAL.STATE, win).target?.alias).toBe('cindy-rotated');
  expect(pushed(win, DEVICE_TERMINAL.EXIT)).toEqual([
    { generation, exit: { code: null, signal: 'alias-changed' } },
  ]);
});

it('keeps the previous target alias when the ssh alias becomes unavailable', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  const pty = fixture.spawns[0].pty;
  win.webContents.send.mockClear();

  fixture.aliases.delete('cloud');
  hostsChanged();
  await vi.waitFor(() => expect(pty.killed).toBe(true));
  expect(call(DEVICE_TERMINAL.STATE, win).target?.alias).toBe('cindy-singapore');
  expect(pushed(win, DEVICE_TERMINAL.EXIT)).toEqual([
    { generation, exit: { code: null, signal: 'alias-changed' } },
  ]);
});

it('leaves a local session running when ssh hosts change without an alias change', async () => {
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000 });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await manager!.open(mainSender, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  const pty = fixture.spawns[0].pty;
  win.webContents.send.mockClear();

  hostsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pty.killed).toBe(false);
  expect(pushed(win, DEVICE_TERMINAL.EXIT)).toEqual([]);
});

it('ignores ssh alias changes for Host mode entries', async () => {
  const opener = new AbortController();
  const terminal = new AbortController();
  const retireDocument = vi.fn();
  const proxy = {
    retireDocument,
    captureEvent: () => async () => {},
    async invoke(entry: { channel: string }) {
      return entry.channel === DEVICE_TERMINAL.OPEN ? 'ticket' : 'instance';
    },
  };
  const stream = { streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {}, terminal: vi.fn() };
  setup({ enableSpareReplenish: false, host: {
    stream: () => stream, proxy: () => proxy,
    document: (sender: any) => sender === mainSender
      ? { id: 'source', signal: opener.signal }
      : { id: 'terminal', signal: terminal.signal },
  } });
  fixture.aliases.set('cloud', 'cindy-singapore');
  await call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  win.webContents.send.mockClear();

  fixture.aliases.set('cloud', 'cindy-rotated');
  hostsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pushed(win, DEVICE_TERMINAL.EXIT)).toEqual([]);
  expect(retireDocument).not.toHaveBeenCalled();
  expect(call(DEVICE_TERMINAL.STATE, win).target?.alias).toBe('');
});

it('recovers a Host terminal inside the grace window with the same ticket and replays output', async () => {
  const opener = new AbortController();
  let terminalDoc = { id: 'terminal-1', controller: new AbortController() };
  let generation = 0;
  let opens = 0;
  let replay: string | null = null;
  const starts: unknown[][] = [];
  const subscriptions: Array<{ id: string; accept: (output: any) => void }> = [];
  const sends: unknown[] = [];
  const proxy = {
    retireDocument: vi.fn(),
    captureEvent: (entry: { channel: string }, args: readonly unknown[]) => async () => { sends.push([entry.channel, args]); },
    async invoke(entry: { channel: string }, args: readonly unknown[]) {
      if (entry.channel === DEVICE_TERMINAL.OPEN) return 'ticket-' + ++opens;
      starts.push([...args]);
      if (replay !== null) subscriptions.at(-1)!.accept({ generation, instance: 'instance-1', chunk: replay });
      return 'instance-1';
    },
  };
  const stream = {
    streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {},
    terminal: vi.fn((id: string, _signal: AbortSignal, accept: (output: any) => void) => {
      subscriptions.push({ id, accept });
    }),
  };
  setup({ enableSpareReplenish: false, recoveryGraceMs: 60_000, host: {
    stream: () => stream, proxy: () => proxy,
    document: (sender: any) => sender === mainSender
      ? { id: 'source', signal: opener.signal }
      : { id: terminalDoc.id, signal: terminalDoc.controller.signal },
  } });
  await call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  generation = call(DEVICE_TERMINAL.STATE, win).generation;
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  expect(starts).toEqual([['ticket-1', generation, 80, 24]]);
  expect(subscriptions.map((item) => item.id)).toEqual(['terminal-1']);

  win.webContents.send.mockClear();
  const oldFrame = win.webContents.mainFrame;
  const previous = terminalDoc;
  terminalDoc = { id: 'terminal-2', controller: new AbortController() };
  previous.controller.abort();
  win.webContents.mainFrame = {};
  win.webContents.emit('did-start-navigation', {}, '', false, true);
  expect(proxy.retireDocument).not.toHaveBeenCalledWith('terminal-1');

  fixture.listeners.get(DEVICE_TERMINAL.WRITE)!(
    { sender: win.webContents, senderFrame: oldFrame }, generation, 'old-document',
  );
  fixture.listeners.get(DEVICE_TERMINAL.WRITE)!(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame }, generation, 'detached',
  );
  await Promise.resolve();
  expect(sends).toEqual([]);

  replay = 'replayed-from-host';
  await call(DEVICE_TERMINAL.START, win, generation, 100, 30);
  expect(opens).toBe(1);
  expect(starts).toEqual([
    ['ticket-1', generation, 80, 24],
    ['ticket-1', generation, 100, 30],
  ]);
  expect(subscriptions.map((item) => item.id)).toEqual(['terminal-1', 'terminal-2']);
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([{ generation, chunk: 'replayed-from-host' }]);

  fire(DEVICE_TERMINAL.WRITE, win, generation, 'fresh');
  await vi.waitFor(() => expect(sends).toEqual([[DEVICE_TERMINAL.WRITE, [generation, 'instance-1', 'fresh']]]));
});

it('does not recover a Host terminal after the grace window expires', async () => {
  const opener = new AbortController();
  let terminalDoc = { id: 'terminal-1', controller: new AbortController() };
  let opens = 0;
  const starts: unknown[][] = [];
  const proxy = {
    retireDocument: vi.fn(),
    captureEvent: () => async () => {},
    async invoke(entry: { channel: string }, args: readonly unknown[]) {
      if (entry.channel === DEVICE_TERMINAL.OPEN) return 'ticket-' + ++opens;
      starts.push([...args]);
      return 'instance-' + starts.length;
    },
  };
  const stream = {
    streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {},
    terminal: vi.fn(),
  };
  setup({ enableSpareReplenish: false, recoveryGraceMs: 20, host: {
    stream: () => stream, proxy: () => proxy,
    document: (sender: any) => sender === mainSender
      ? { id: 'source', signal: opener.signal }
      : { id: terminalDoc.id, signal: terminalDoc.controller.signal },
  } });
  await call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const generation = call(DEVICE_TERMINAL.STATE, win).generation;
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  win.webContents.send.mockClear();
  const previous = terminalDoc;
  terminalDoc = { id: 'terminal-2', controller: new AbortController() };
  previous.controller.abort();
  win.webContents.mainFrame = {};
  win.webContents.emit('did-start-navigation', {}, '', false, true);
  // real-wait: grace timer is real; wait past expiry to observe session end
  await new Promise((resolve) => setTimeout(resolve, 40));

  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  expect(opens).toBe(2);
  expect(starts.map((args) => args[0])).toEqual(['ticket-1', 'ticket-2']);
  expect(pushed(win, DEVICE_TERMINAL.DATA)).toEqual([]);
});

it('forwards the tmux retention flag to Host start and keeps it optional when disabled', async () => {
  const opener = new AbortController();
  const terminal = new AbortController();
  const invoked: unknown[][] = [];
  const proxy = {
    retireDocument: vi.fn(),
    captureEvent: () => async () => {},
    async invoke(entry: { channel: string }, args: readonly unknown[]) {
      invoked.push([entry.channel, ...args]);
      return entry.channel === DEVICE_TERMINAL.OPEN ? 'ticket' : 'instance';
    },
  };
  const stream = { streamId: 'stream', signal: new AbortController().signal, subscribe: () => () => {}, terminal: vi.fn() };
  setup({ enableSpareReplenish: false, host: {
    stream: () => stream, proxy: () => proxy,
    document: (sender: any) => sender === mainSender
      ? { id: 'source', signal: opener.signal }
      : { id: 'terminal', signal: terminal.signal },
  } });
  await call(DEVICE_TERMINAL.OPEN, { webContents: mainSender }, { deviceId: 'cloud', name: 'Cloud' });
  const win = fixture.windows[0];
  const { generation } = call(DEVICE_TERMINAL.STATE, win);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24);
  await call(DEVICE_TERMINAL.START, win, generation, 80, 24, true);
  expect(invoked).toEqual([
    [DEVICE_TERMINAL.OPEN, { deviceId: 'cloud', name: 'Cloud' }],
    [DEVICE_TERMINAL.START, 'ticket', generation, 80, 24],
    [DEVICE_TERMINAL.START, 'ticket', generation, 80, 24, true],
  ]);
});
