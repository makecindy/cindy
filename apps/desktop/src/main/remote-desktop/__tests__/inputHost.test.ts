import { EventEmitter } from 'node:events';
import { powerMonitor, screen } from 'electron';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopInputHost, lockDesktopScreen, readDesktopLockState } from '../inputHost';
import { isSystemLockShortcutHeld } from '../systemLockShortcut';
import { x11InputGeometry, isX11Desktop } from '../linuxInput';
import { HUMAN_INPUT_QUIET_MS, withAgentDesktopInput } from '../inputOwnership';
import { openWindowsDesktopConnection, readWindowsDesktopSupport } from '../windowsHost';

const logWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: logWarn,
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

const platform = process.platform;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: platform });
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let cursor = { x: 0, y: 0 };
const probe = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...child, execFile: Object.assign(vi.fn(), { [promisify.custom]: probe }) };
});
vi.mock('electron', async () => ({
  app: { isPackaged: true },
  powerMonitor: new (await import('node:events')).EventEmitter(),
  screen: {
    getAllDisplays: () => [
      { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 100, height: 100 } },
    ],
    dipToScreenPoint: (point: unknown) => point,
    getCursorScreenPoint: () => cursor,
  },
}));

it('shares a macOS lock probe and invalidates reads across screen and power events', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' }, resourcesPath: { value: '/test-resources' },
  }));
  let finish!: (value: { stdout: string }) => void;
  probe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  try {
    const first = readDesktopLockState(), second = readDesktopLockState();
    await flush();
    expect(probe).toHaveBeenCalledTimes(1);
    powerMonitor.emit('lock-screen');
    finish({ stdout: 'unlocked' });
    await expect(Promise.all([first, second])).resolves.toEqual(['locked', 'locked']);
    await expect(readDesktopLockState()).resolves.toBe('locked');
    expect(probe).toHaveBeenCalledTimes(1);
    powerMonitor.emit('resume');
    probe.mockResolvedValueOnce({ stdout: 'unlocked' });
    await expect(readDesktopLockState()).resolves.toBe('unlocked');
    await vi.advanceTimersByTimeAsync(30_001);
    probe.mockResolvedValueOnce({ stdout: 'unavailable' });
    await expect(readDesktopLockState()).resolves.toBe('unavailable');
    expect(probe).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('hides the Windows lock-state helper console during standby routing probes', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  Object.defineProperty(process, 'resourcesPath', {
    value: 'C:\\Cindy\\resources',
    configurable: true,
  });
  probe.mockResolvedValueOnce({ stdout: 'unlocked' });
  try {
    await expect(readDesktopLockState()).resolves.toBe('unlocked');
    expect(probe).toHaveBeenLastCalledWith(
      expect.stringContaining('cindy-windows-desktop-input.exe'),
      ['--lock-state'],
      expect.objectContaining({ windowsHide: true }),
    );
  } finally {
    Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
  }
});

vi.mock('../windowsHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../windowsHost')>()),
  openWindowsDesktopConnection: vi.fn(),
  readWindowsDesktopSupport: vi.fn(async () => 'ready'),
}));
function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: new EventEmitter(),
    stderr: { resume() {} },
    stdin: Object.assign(new EventEmitter(), {
      destroyed: false,
      writableLength: 0,
      write: vi.fn(),
      end: vi.fn(),
    }),
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(),
  });
  return {
    child,
    typed: child as unknown as ChildProcessWithoutNullStreams,
    exit: () => {
      child.exitCode = 0;
      child.emit('exit', 0);
      child.emit('close', 0);
    },
  };
}
describe('native input lifecycle', () => {
  it('keeps focus notices separate from input acknowledgements and maps input to the new display', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const displays = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([
      { id: 1, bounds: { x: 0, y: 0, width: 3008, height: 1692 } },
      { id: 4, bounds: { x: 3008, y: 277, width: 1736, height: 1133 } },
    ] as ReturnType<typeof screen.getAllDisplays>);
    const native = childProcess();
    const notify = vi.fn();
    const ack = (line: string) => native.child.stdout.emit('data', Buffer.from(line));
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => ack('ready\n'));
        return native.typed;
      },
    }, undefined, notify);
    try {
      await host.start('1');
      const switching = host.switchInput('4');
      await flush();
      ack('focus 7 4\nok\n');
      expect(notify).toHaveBeenCalledWith('4', 7);
      expect(await switching).toBe(true);
      const delivered = host.input([{ kind: 'move', x: 0, y: 0 }], 8);
      await flush();
      expect(JSON.parse(native.child.stdin.write.mock.calls.at(-1)![0])).toEqual([
        { kind: 'move', x: 3008, y: 277, windowSequence: 8 },
      ]);
      ack('ok\n');
      await delivered;
      const moved = host.moveWindowHere('4');
      await flush();
      ack('unmoved\n');
      expect(await moved).toBe(false);
    } finally {
      host.stop();
      native.exit();
      displays.mockRestore();
      await flush();
    }
  });
  it.each([
    ['win32', 'error input_desktop 5\n', 'DESKTOP_INPUT_UNAVAILABLE'],
    ['darwin', 'permission\n', 'DESKTOP_ACCESSIBILITY_REQUIRED'],
    ['win32', 'ready\n', null],
    ['darwin', 'ready\n', null],
  ] as const)('classifies %s helper startup %j', async (platform, line, error) => {
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform,
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from(line)));
        return c.typed;
      },
    });
    try {
      if (error) {
        await expect(host.start('1')).rejects.toThrow(error);
        expect(c.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
      } else await expect(host.start('1')).resolves.toBeUndefined();
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  });

  it.each(['error', 'exit', 'timeout'] as const)(
    'reports unavailable when Windows helper startup ends with %s',
    async (outcome) => {
      vi.useFakeTimers();
      const c = childProcess();
      const host = new DesktopInputHost(vi.fn(), {
        platform: 'win32',
        resolveBinary: async () => '/test/helper',
        spawn: () => c.typed,
      });
      try {
        const rejected = expect(host.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
        await flush();
        if (outcome === 'error') c.child.emit('error', new Error('spawn failed'));
        else if (outcome === 'exit') c.exit();
        else vi.advanceTimersByTime(8000);
        await rejected;
      } finally {
        host.stop();
        c.exit();
        await host.release();
      }
      await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
    },
  );

  it('keeps the Windows caption captured through the acknowledged final button position', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const connection = { request: vi.fn().mockResolvedValue('ok\n'), close: vi.fn() };
    vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection);
    const caption = vi.fn();
    const host = new DesktopInputHost(vi.fn(), undefined, undefined, undefined, caption);
    const down = { kind: 'button', button: 0, down: true, x: 0.3, y: 0.4 } as const;
    const up = { ...down, down: false, x: 0.9, y: 0.8 };
    try {
      await host.start('1');
      await host.input([{ ...down, button: 2 }, { kind: 'move', x: 0.2, y: 0.4 }]);
      expect(caption).not.toHaveBeenCalled();
      await host.input([down]);
      expect(caption).toHaveBeenCalledWith(true);
      let acknowledge!: (value: string) => void;
      connection.request.mockImplementationOnce(() => new Promise<string>((resolve) => { acknowledge = resolve; }));
      const delivered = host.input([up]);
      await flush();
      expect(caption).toHaveBeenCalledTimes(1);
      acknowledge('ok\n');
      await delivered;
      expect(caption).toHaveBeenLastCalledWith(false, { x: 89, y: 79 });
      caption.mockClear();
      await host.input([down, up]);
      expect(caption.mock.calls).toEqual([[true], [false, { x: 89, y: 79 }]]);
    } finally {
      await host.release();
    }
  });

  it('cancels Windows caption capture on release, privacy pause, and failed input', async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const connection = { request: vi.fn().mockResolvedValue('ok\n'), close: vi.fn() };
    vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection).mockResolvedValueOnce(connection);
    const caption = vi.fn();
    const failed = vi.fn();
    const host = new DesktopInputHost(failed, undefined, undefined, undefined, caption);
    const down = { kind: 'button', button: 0, down: true, x: 0.3, y: 0.4 } as const;
    try {
      await host.start('1');
      await host.input([down]);
      await host.input([{ kind: 'release' }]);
      expect(caption.mock.calls).toEqual([[true], [false, undefined]]);
      caption.mockClear();
      await host.input([down]);
      const resume = await host.pauseForPrivacy();
      await host.input([down]);
      expect(caption.mock.calls).toEqual([[true], [false, undefined]]);
      await resume();
      caption.mockClear();
      connection.request.mockRejectedValueOnce(new Error('closed'));
      expect(await host.input([down])).toBe(false);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(caption.mock.calls).toEqual([[true], [false, undefined]]);
    } finally {
      host.stop();
      await vi.advanceTimersByTimeAsync(6500);
      await host.release();
    }
  });

  it('binds the Windows click to the physical pixels sent to the input service', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const convert = vi.spyOn(screen, 'dipToScreenPoint').mockReturnValue({ x: -72, y: 311 });
    const connection = { request: vi.fn(async () => 'ok\n'), close: vi.fn() };
    vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection);
    const caption = vi.fn();
    const host = new DesktopInputHost(vi.fn(), undefined, undefined, undefined, caption);
    const record = vi.spyOn(host.windowsEditable, 'record');
    const events = [true, false].map((down) => ({
      kind: 'button' as const, button: 0 as const, down, x: 0.2, y: 0.71,
    }));
    try {
      await host.start('1');
      expect(await host.input(events)).toBe(true);
      const mapped = events.map((event) => ({ ...event, x: -72, y: 311 }));
      expect(record).toHaveBeenCalledExactlyOnceWith('1', events, mapped);
      expect(connection.request).toHaveBeenCalledExactlyOnceWith(JSON.stringify(mapped));
      expect(caption.mock.calls).toEqual([[true], [false, { x: -72, y: 311 }]]);
    } finally {
      convert.mockRestore();
      await host.release();
    }
  });

  it('retains Windows ownership until queued text and native release are acknowledged', async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const replies: ((value: string) => void)[] = [];
    const connection = {
      request: vi.fn(() => new Promise<string>((resolve) => replies.push(resolve))),
      close: vi.fn(),
    };
    vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection);
    const host = new DesktopInputHost(vi.fn());
    await host.start('1');
    host.input([{ kind: 'text', text: 'hello' }]);
    await flush();
    host.stop();
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    replies.shift()!('ok\n');
    await flush();
    expect(connection.request).toHaveBeenLastCalledWith('[{"kind":"release"}]');
    vi.advanceTimersByTime(2000);
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    replies.shift()!('ok\n');
    await flush();
    expect(connection.close).toHaveBeenCalled();
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  });

  it('retains Windows ownership through the service shutdown deadline when release fails', async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const connection = { request: vi.fn().mockRejectedValue(new Error('closed')), close: vi.fn() };
    vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection);
    const host = new DesktopInputHost(vi.fn());
    await host.start('1');
    host.stop();
    await flush();
    expect(connection.close).toHaveBeenCalled();
    vi.advanceTimersByTime(6499);
    await flush();
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    vi.advanceTimersByTime(1);
    await flush();
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  });
  it('keeps the Windows service path on the lock screen instead of an unelevated helper', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('missing');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    Object.defineProperty(process, 'resourcesPath', {
      value: 'C:\\Cindy\\resources',
      configurable: true,
    });
    probe.mockResolvedValueOnce({ stdout: 'locked' });
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      spawn,
    });
    const before = vi.mocked(openWindowsDesktopConnection).mock.calls.length;
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      expect(logWarn).toHaveBeenCalledWith('Windows lock-screen input needs the system service', {
        path: 'service',
        lockState: 'locked',
        failure: expect.any(Error),
      });
      expect(vi.mocked(openWindowsDesktopConnection).mock.calls.length - before).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.mocked(openWindowsDesktopConnection).mockReset();
      Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
      host.stop();
      await host.release();
    }
  });
  it('rechecks an inconclusive Windows lock probe after the missing service fails', async () => {
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'win32' }, resourcesPath: { value: '/test-resources' },
    }));
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('missing');
    vi.mocked(openWindowsDesktopConnection).mockImplementationOnce(async () => {
      probe.mockResolvedValueOnce({ stdout: 'unlocked\r\n' });
      throw new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE');
    });
    probe.mockResolvedValueOnce({ stdout: 'unavailable\r\n' });
    const before = probe.mock.calls.length;
    const c = childProcess();
    const spawn = vi.fn(() => {
      queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    });
    const host = new DesktopInputHost(vi.fn(), { resolveBinary: async () => '/test/helper', spawn });
    try {
      await expect(host.start('1', undefined, 'lease')).resolves.toBeUndefined();
      expect(probe.mock.calls.slice(before).map((args) => args[1])).toEqual([
        ['--lock-state'], ['--lock-state'],
      ]);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      host.stop();
      c.exit();
      await host.release();
      probe.mockReset();
      vi.unstubAllGlobals();
    }
  });
  it.each(['ready', 'stopped', 'mismatch', 'refused', 'installRequired', 'unavailable'] as const)(
    'rechecks an inconclusive Windows lock probe after the %s service state fails',
    async (support) => {
      vi.stubGlobal('process', Object.create(process, {
        platform: { value: 'win32' }, resourcesPath: { value: '/test-resources' },
      }));
      vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce(support);
      vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
        new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
      );
      probe.mockResolvedValueOnce({ stdout: 'unavailable\r\n' });
      probe.mockResolvedValueOnce({ stdout: 'unlocked\r\n' });
      const before = probe.mock.calls.length;
      const c = childProcess();
      const spawn = vi.fn(() => {
        queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      });
      const host = new DesktopInputHost(vi.fn(), { resolveBinary: async () => '/test/helper', spawn });
      try {
        await expect(host.start('1', undefined, 'lease')).resolves.toBeUndefined();
        expect(probe.mock.calls.slice(before).map((args) => args[1])).toEqual([
          ['--lock-state'], ['--lock-state'],
        ]);
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        host.stop();
        c.exit();
        await host.release();
        probe.mockReset();
        vi.mocked(openWindowsDesktopConnection).mockReset();
        vi.unstubAllGlobals();
      }
    },
  );
  it.each(['missing', 'stopped'] as const)(
    'still rejects a locked Windows desktop after an inconclusive probe for %s support',
    async (support) => {
      vi.stubGlobal('process', Object.create(process, {
        platform: { value: 'win32' }, resourcesPath: { value: '/test-resources' },
      }));
      vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce(support);
      vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
        new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
      );
      probe.mockResolvedValueOnce({ stdout: 'unavailable\r\n' });
      probe.mockResolvedValueOnce({ stdout: 'locked\r\n' });
      const before = probe.mock.calls.length;
      const spawn = vi.fn();
      const host = new DesktopInputHost(vi.fn(), { resolveBinary: async () => '/test/helper', spawn });
      try {
        await expect(host.start('1', undefined, 'lease')).rejects.toThrow(
          'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
        );
        expect(probe.mock.calls.slice(before).map((args) => args[1])).toEqual([
          ['--lock-state'], ['--lock-state'],
        ]);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        host.stop();
        await host.release();
        probe.mockReset();
        vi.mocked(openWindowsDesktopConnection).mockReset();
        vi.unstubAllGlobals();
      }
    },
  );
  it('never falls back to an unelevated helper when the lock state cannot be read', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('missing');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    Object.defineProperty(process, 'resourcesPath', {
      value: 'C:\\Cindy\\resources',
      configurable: true,
    });
    probe.mockResolvedValue({ stdout: 'unavailable' });
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      spawn,
    });
    const before = vi.mocked(openWindowsDesktopConnection).mock.calls.length;
    logWarn.mockClear();
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
      expect(logWarn).toHaveBeenCalledWith('Windows input lock state unavailable', {
        path: 'service',
        lockState: 'unavailable',
        failure: expect.any(Error),
      });
      expect(vi.mocked(openWindowsDesktopConnection).mock.calls.length - before).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      probe.mockReset();
      vi.mocked(openWindowsDesktopConnection).mockReset();
      Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
      host.stop();
      await host.release();
    }
  });
  it('does not start an unelevated helper when the service input channel fails on the lock screen', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('ready');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn,
    });
    const before = vi.mocked(openWindowsDesktopConnection).mock.calls.length;
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      expect(vi.mocked(openWindowsDesktopConnection).mock.calls.length - before).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.mocked(openWindowsDesktopConnection).mockReset();
      host.stop();
      await host.release();
    }
  });
  it('keeps the unelevated helper fallback when the desktop is confirmed unlocked', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('ready');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    const c = childProcess();
    const spawn = vi.fn(() => {
      void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    });
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'unlocked',
      spawn,
    });
    try {
      await expect(host.start('1')).resolves.toBeUndefined();
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(openWindowsDesktopConnection).mockReset();
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('keeps DESKTOP_INPUT_UNAVAILABLE when the lock state cannot be read and the service input channel fails', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('ready');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'unavailable',
      spawn,
    });
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.mocked(openWindowsDesktopConnection).mockReset();
      host.stop();
      await host.release();
    }
  });
  it('does not start an unelevated helper when the support probe times out on the lock screen', async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('unavailable');
    vi.mocked(openWindowsDesktopConnection).mockRejectedValue(
      new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE'),
    );
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn,
    });
    const before = vi.mocked(openWindowsDesktopConnection).mock.calls.length;
    try {
      const starting = host.start('1');
      const rejected = expect(starting).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      await vi.advanceTimersByTimeAsync(400);
      await flush();
      await rejected;
      expect(vi.mocked(openWindowsDesktopConnection).mock.calls.length - before).toBe(2);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.mocked(openWindowsDesktopConnection).mockReset();
      host.stop();
      await host.release();
    }
  });
  it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED with a sanitized log when the Windows helper cannot open a locked desktop', async () => {
    const c = childProcess();
    logWarn.mockClear();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'win32',
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn: () => {
        void Promise.resolve().then(() =>
          c.child.stdout.emit('data', Buffer.from('error input_desktop 5\n')),
        );
        return c.typed;
      },
    });
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      expect(logWarn).toHaveBeenCalledWith('Windows input helper failed to start', {
        path: 'helper',
        lockState: 'locked',
        code: 'input_desktop/5',
        exitCode: null,
      });
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('error input_desktop 5');
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED when the Windows helper exits before ready on a locked desktop', async () => {
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'win32',
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn: () => {
        void Promise.resolve().then(() => c.exit());
        return c.typed;
      },
    });
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('keeps the lock-screen diagnosis when the failed Windows helper exit stops the host', async () => {
    const c = childProcess();
    let host!: DesktopInputHost;
    const failure = vi.fn(() => host.stop());
    host = new DesktopInputHost(failure, {
      platform: 'win32',
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn: () => {
        void Promise.resolve().then(() => {
          c.child.stdout.emit('data', Buffer.from('error input_desktop 5\n'));
          c.exit();
        });
        return c.typed;
      },
    });
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      expect(failure).not.toHaveBeenCalled();
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('keeps DESKTOP_INPUT_UNAVAILABLE when the Windows helper cannot open an unlocked desktop', async () => {
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'win32',
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'unlocked',
      spawn: () => {
        void Promise.resolve().then(() =>
          c.child.stdout.emit('data', Buffer.from('error input_desktop 5\n')),
        );
        return c.typed;
      },
    });
    try {
      await expect(host.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('keeps DESKTOP_INPUT_UNAVAILABLE when the Windows helper times out on a locked desktop', async () => {
    vi.useFakeTimers();
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'win32',
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'locked',
      spawn: () => c.typed,
    });
    try {
      const rejected = expect(host.start('1')).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
      await flush();
      vi.advanceTimersByTime(8000);
      await rejected;
    } finally {
      host.stop();
      c.exit();
      await host.release();
    }
  });
  it('keeps a service input channel that arrives after a slow support probe', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('missing');
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const connection = { request: vi.fn(async () => 'ok\n'), close: vi.fn(), pointer: vi.fn(), text: vi.fn(), key: vi.fn(), button: vi.fn(), scroll: vi.fn() };
    vi.mocked(openWindowsDesktopConnection).mockImplementationOnce(async () => {
      now = 3_500;
      return connection as unknown as Awaited<ReturnType<typeof openWindowsDesktopConnection>>;
    });
    Object.defineProperty(process, 'resourcesPath', {
      value: 'C:\\Cindy\\resources',
      configurable: true,
    });
    probe.mockImplementationOnce(async () => {
      now = 2_500;
      return { stdout: 'locked' };
    });
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      spawn,
    });
    try {
      await expect(host.start('1')).resolves.toBeUndefined();
      expect(connection.close).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      vi.mocked(openWindowsDesktopConnection).mockReset();
      Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
      host.stop();
      await host.release();
    }
  });
  it('does not keep retrying the service input channel past its retry window', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(readWindowsDesktopSupport).mockResolvedValueOnce('unavailable');
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.mocked(openWindowsDesktopConnection).mockImplementationOnce(async () => {
      now = 3_000;
      throw new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE');
    });
    const spawn = vi.fn(() => {
      throw new Error('helper unavailable');
    });
    const host = new DesktopInputHost(vi.fn(), {
      resolveBinary: async () => '/test/helper',
      readLockState: async () => 'unlocked',
      spawn,
    });
    const before = vi.mocked(openWindowsDesktopConnection).mock.calls.length;
    try {
      await expect(host.start('1')).rejects.toThrow('helper unavailable');
      expect(vi.mocked(openWindowsDesktopConnection).mock.calls.length - before).toBe(1);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
      vi.mocked(openWindowsDesktopConnection).mockReset();
      host.stop();
      await host.release();
    }
  });
  it('waits for native completion of text and key-up instead of unlocking on stdin write', async () => {
    vi.useFakeTimers();
    const c = childProcess();
    let host: DesktopInputHost;
    const failure = vi.fn(() => host.stop());
    host = new DesktopInputHost(failure, {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    try {
      await host.start('1');
      host.input([{ kind: 'key', code: 'ShiftLeft', down: true }]);
      await flush();
      c.child.stdout.emit('data', Buffer.from('ok\n'));
      await flush();
      vi.advanceTimersByTime(301);
      await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
      host.input([
        { kind: 'key', code: 'ShiftLeft', down: false },
        { kind: 'text', text: 'hello' },
      ]);
      await flush();
      vi.advanceTimersByTime(301);
      await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
      c.child.stdout.emit('data', Buffer.from('o'));
      c.child.stdout.emit('data', Buffer.from('k\n'));
      await flush();
      vi.advanceTimersByTime(HUMAN_INPUT_QUIET_MS);
      await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
      expect(failure).not.toHaveBeenCalled();
    } finally {
      host.stop();
      c.exit();
      await flush();
    }
  });

  it('completes a queued click only after the Agent and native injection finish', async () => {
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin', resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    let finish!: () => void;
    try {
      await host.start('1');
      const action = withAgentDesktopInput(() => new Promise<void>(resolve => { finish = resolve; }));
      let done = false;
      const delivered = host.input([{ kind: 'button', button: 0, down: false, x: 0.4, y: 0.8 }]);
      void Promise.resolve(delivered).then(() => { done = true; });
      await flush();
      expect(done).toBe(false);
      expect(c.child.stdin.write).not.toHaveBeenCalled();
      finish();
      await action;
      await flush();
      expect(c.child.stdin.write).toHaveBeenCalledOnce();
      expect(done).toBe(false);
      c.child.stdout.emit('data', Buffer.from('ok\n'));
      expect(await delivered).toBe(true);
    } finally {
      finish?.();
      host.stop();
      c.exit();
      await flush();
    }
  });
  it('keeps heartbeats alive while an Agent primitive finishes, and never replays queued input after stop', async () => {
    vi.useFakeTimers();
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    let finish!: () => void;
    try {
      await host.start('1');
      const action = withAgentDesktopInput(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      host.input([{ kind: 'text', text: 'must not replay' }]);
      vi.advanceTimersByTime(2000);
      await flush();
      expect(c.child.stdin.write).toHaveBeenCalledOnce();
      expect(c.child.stdin.write.mock.calls[0][0]).toBe('[]\n');
      c.child.stdout.emit('data', Buffer.from('ok\n'));
      await flush();
      host.stop();
      c.exit();
      finish();
      await action;
      await flush();
      expect(c.child.stdin.write).toHaveBeenCalledOnce();
    } finally {
      finish?.();
      host.stop();
      c.exit();
      await flush();
    }
  });

  it('stops a stalled native batch without unlocking until native exit', async () => {
    vi.useFakeTimers();
    const c = childProcess();
    let host: DesktopInputHost;
    const failure = vi.fn(() => host.stop());
    host = new DesktopInputHost(failure, {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    try {
      await host.start('1');
      host.input([{ kind: 'button', button: 0, down: true, x: 0, y: 0 }]);
      await flush();
      vi.advanceTimersByTime(10_000);
      await flush();
      expect(failure).toHaveBeenCalled();
      await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
      c.exit();
      await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
    } finally {
      host.stop();
      c.exit();
      await flush();
    }
  });
  it.each(['ready', 'failure', 'stop'] as const)(
    'keeps resumed input paused through preparation and handshake: %s',
    async (outcome) => {
      const first = childProcess();
      const replacement = childProcess();
      const failure = vi.fn();
      let prepared!: (binary: string) => void;
      const resolveBinary = vi
        .fn()
        .mockResolvedValueOnce('/test/helper')
        .mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              prepared = resolve;
            }),
        );
      const spawn = vi
        .fn()
        .mockImplementationOnce(() => {
          queueMicrotask(() => first.child.stdout.emit('data', Buffer.from('ready\n')));
          return first.typed;
        })
        .mockReturnValueOnce(replacement.typed);
      const host = new DesktopInputHost(failure, { platform: 'darwin', resolveBinary, spawn });
      const events = [{ kind: 'key' as const, code: 'Enter', down: true }];
      await host.start('1');
      const pausing = host.pauseForPrivacy();
      first.exit();
      const resume = await pausing;
      const resuming = resume();
      expect(() => host.input(events)).not.toThrow();
      await Promise.resolve();
      expect(() => host.input(events)).not.toThrow();
      prepared('/test/helper');
      await Promise.resolve();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(() => host.input(events)).not.toThrow();
      expect(replacement.child.stdin.write).not.toHaveBeenCalled();
      if (outcome === 'stop') host.stop();
      replacement.child.stdout.emit(
        'data',
        Buffer.from(outcome === 'failure' ? 'permission\n' : 'ready\n'),
      );
      await resuming;
      if (outcome === 'ready') {
        host.input(events);
        await flush();
        expect(replacement.child.stdin.write).toHaveBeenCalledOnce();
      } else {
        expect(() => host.input(events)).toThrow('DESKTOP_INPUT_UNAVAILABLE');
        expect(replacement.child.stdin.write).not.toHaveBeenCalled();
      }
      expect(failure).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
      host.stop();
      replacement.exit();
      await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
    },
  );
  it.each([false, true])(
    'pauses remote input while retaining ownership; disconnected=%s',
    async (disconnected) => {
      const children = [childProcess(), childProcess()];
      let index = 0;
      const spawn = vi.fn(() => {
        const c = children[index++];
        queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      });
      const host = new DesktopInputHost(vi.fn(), {
        platform: 'darwin',
        resolveBinary: async () => '/test/helper',
        spawn,
      });
      await host.start('1');
      const pausing = host.pauseForPrivacy();
      host.input([{ kind: 'key', code: 'Enter', down: true }]);
      expect(children[0].child.stdin.write).not.toHaveBeenCalled();
      children[0].exit();
      const resume = await pausing;
      await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
      if (disconnected) host.stop();
      await resume();
      expect(spawn).toHaveBeenCalledTimes(disconnected ? 1 : 2);
      if (!disconnected) {
        host.input([{ kind: 'key', code: 'Enter', down: true }]);
        await flush();
        expect(children[1].child.stdin.write).toHaveBeenCalled();
      }
      host.stop();
      children[1].exit();
      await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
    },
  );
  it('keeps Agent input excluded until the old helper has actually exited', async () => {
    const c = childProcess();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    await host.start('1');
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
    host.input([{ kind: 'button', button: 0, down: true, x: 0.2, y: 0.2 }]);
    host.stop();
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    expect(c.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
    c.exit();
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  });
  it('does not spawn a helper if the lease was stopped during compilation', async () => {
    let resolve!: (value: string) => void;
    const spawn = vi.fn();
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin',
      resolveBinary: () =>
        new Promise((done) => {
          resolve = done;
        }),
      spawn,
    });
    const start = host.start('1');
    await Promise.resolve();
    host.stop();
    resolve('/test/helper');
    await expect(start).rejects.toThrow('EXPIRED');
    expect(spawn).not.toHaveBeenCalled();
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  });
  it('fails closed rather than writing an oversized native command', async () => {
    const c = childProcess();
    let host: DesktopInputHost;
    const failure = vi.fn(() => host.stop());
    host = new DesktopInputHost(failure, {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn: () => {
        queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
        return c.typed;
      },
    });
    await host.start('1');
    host.input(Array(3).fill({ kind: 'text', text: '中'.repeat(4096) }));
    expect(failure).toHaveBeenCalledOnce();
    expect(c.child.stdin.write).not.toHaveBeenCalled();
    c.exit();
  });
  it('reports a batch’s pointer positions when its injection starts, not when queued', async () => {
    const c = childProcess();
    const pointer = vi.fn();
    const settled = vi.fn();
    const host = new DesktopInputHost(
      vi.fn(),
      {
        platform: 'darwin',
        resolveBinary: async () => '/test/helper',
        spawn: () => {
          queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
          return c.typed;
        },
      },
      (points) => {
        pointer(points, c.child.stdin.write.mock.calls.length);
        return () => settled(points);
      },
    );
    await host.start('1');
    host.input([
      { kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 },
      { kind: 'key', code: 'KeyA', down: true },
      { kind: 'move', x: 0.25, y: 0.75 },
    ]);
    host.input([{ kind: 'move', x: 0.1, y: 0.1 }]);
    host.input([{ kind: 'key', code: 'KeyB', down: true }]);
    await flush();
    expect(pointer.mock.calls).toEqual([
      [
        [
          { x: 50, y: 50 },
          { x: 25, y: 74 },
        ],
        0,
      ],
    ]);
    expect(settled).not.toHaveBeenCalled();
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(pointer.mock.calls.at(-1)).toEqual([[{ x: 10, y: 10 }], 1]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(pointer).toHaveBeenCalledTimes(2);
    cursor = { x: 7, y: 8 };
    host.input([
      { kind: 'scroll', dx: 0, dy: 3 },
      { kind: 'move', x: 0.9, y: 0.9 },
    ]);
    await flush();
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(pointer.mock.calls.at(-1)![0]).toEqual([
      { x: 7, y: 8 },
      { x: 89, y: 89 },
    ]);
    cursor = { x: 30, y: 40 };
    host.input([{ kind: 'scroll', dx: 0, dy: -3 }]);
    await flush();
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(pointer.mock.calls.at(-1)![0]).toEqual([{ x: 30, y: 40 }]);
    expect(pointer).toHaveBeenCalledTimes(4);
    host.stop();
    c.exit();
  });
});

it('keeps Linux whole-desktop coordinates normalized and releases input before returning ownership', async () => {
  vi.useFakeTimers();
  const c = childProcess();
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'linux',
    resolveBinary: async () => '/test/linux-helper',
    spawn: () => {
      queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    },
  });
  try {
    await expect(host.start('1')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    await host.start('wayland-portal');
    const events = [
      { kind: 'move' as const, x: 0.25, y: 0.75 },
      { kind: 'button' as const, button: 0 as const, down: true, x: 0.25, y: 0.75 },
    ];
    host.input(events);
    await flush();
    expect(c.child.stdin.write.mock.calls[0][0]).toBe(JSON.stringify(events) + '\n');
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    host.input([
      { kind: 'text', text: '🙂'.repeat(257) },
      { kind: 'key', code: 'KeyA', down: true },
      { kind: 'key', code: 'KeyA', down: false },
    ]);
    await flush();
    expect(JSON.parse(c.child.stdin.write.mock.calls.at(-1)![0])).toEqual([
      { kind: 'text', text: '🙂'.repeat(256) },
    ]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(JSON.parse(c.child.stdin.write.mock.calls.at(-1)![0])).toEqual([
      { kind: 'text', text: '🙂' },
    ]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(JSON.parse(c.child.stdin.write.mock.calls.at(-1)![0])).toEqual([
      { kind: 'key', code: 'KeyA', down: true },
      { kind: 'key', code: 'KeyA', down: false },
    ]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    host.input([{ kind: 'text', text: 'bad\ud83dtext' }]);
    await flush();
    const loneLine = String(c.child.stdin.write.mock.calls.at(-1)![0]);
    expect(loneLine).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(loneLine)).toEqual([{ kind: 'text', text: 'bad\ufffdtext' }]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    const released = host.release();
    expect(c.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    c.exit();
    await released;
    expect(() => host.input(events)).toThrow('DESKTOP_INPUT_UNAVAILABLE');
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  } finally {
    host.stop();
    c.exit();
  }
});

it('cloud X11 waits for agent input and holds ownership until native cleanup completes', async () => {
  vi.useFakeTimers();
  vi.stubEnv('WAYLAND_DISPLAY', '');
  let finishAgent!: () => void, finishInput!: () => void, finishStop!: () => void;
  const connection = {
    input: vi.fn(), settled: () => new Promise<void>(resolve => { finishInput = resolve; }),
    stop: () => new Promise<void>(resolve => { finishStop = resolve; }),
  };
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'linux', openLinuxInput: async () => connection as never,
    resolveBinary: async () => { throw new Error('X11 must not resolve the Wayland helper'); },
    spawn: () => { throw new Error('X11 must not spawn the Wayland helper'); },
  });
  try {
    await host.start('1');
    const agent = withAgentDesktopInput(() => new Promise<void>(resolve => { finishAgent = resolve; }));
    await flush();
    host.input([{ kind: 'text', text: 'fixture' }]);
    await flush();
    expect(connection.input).not.toHaveBeenCalled();
    finishAgent(); await agent; await flush();
    expect(connection.input).toHaveBeenCalledExactlyOnceWith([{ kind: 'text', text: 'fixture' }]);
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    host.stop(); await flush();
    finishInput(); await flush();
    await expect(withAgentDesktopInput(async () => {})).rejects.toThrow('input is active');
    finishStop(); await flush();
    await expect(withAgentDesktopInput(async () => {})).resolves.toBeUndefined();
  } finally {
    finishAgent?.(); finishInput?.(); host.stop(); finishStop?.(); await flush(); vi.unstubAllEnvs();
  }
});

describe('代输入 window input', () => {
  it('starts the helper confined to one window and passes fractions through untouched', async () => {
    const c = childProcess();
    const spawn = vi.fn((_binary: string, _args?: string[]) => {
      void Promise.resolve().then(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    });
    const host = new DesktopInputHost(vi.fn(), {
      platform: 'darwin',
      resolveBinary: async () => '/test/helper',
      spawn,
    });
    try {
      await host.start('9', { windowId: 4242, pid: 77 });
      expect(spawn).toHaveBeenCalledWith('/test/helper', ['--window', '4242', '77']);
      let delivered = false;
      void host
        .input([{ kind: 'button', button: 0, down: true, x: 0.25, y: 0.75 }])
        ?.then((value) => (delivered = value));
      await flush();
      expect(c.child.stdin.write).toHaveBeenCalledWith(
        '[{"kind":"button","button":0,"down":true,"x":0.25,"y":0.75}]\n',
        expect.any(Function),
      );
      expect(delivered).toBe(false);
      c.child.stdout.emit('data', Buffer.from('ok\n'));
      await flush();
      expect(delivered).toBe(true);
    } finally {
      host.stop();
      c.exit();
      await flush();
    }
  });

  it('refuses a window it cannot confine', async () => {
    const spawn = vi.fn();
    for (const [platform, window] of [
      ['win32', { windowId: 1, pid: 2 }],
      ['darwin', { windowId: 0, pid: 2 }],
      ['darwin', { windowId: 1, pid: -1 }],
    ] as const) {
      const host = new DesktopInputHost(vi.fn(), {
        platform,
        resolveBinary: async () => '/x',
        spawn,
      });
      await expect(host.start('1', window)).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
    }
    expect(spawn).not.toHaveBeenCalled();
  });
});

it('starts an X11 helper with monitor geometry and releases held keys on teardown', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DISPLAY', ':test');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const c = childProcess();
  const spawn = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'linux',
    resolveBinary: async () => '/test/input',
    spawn,
  });
  try {
    await host.start('1');
    expect(spawn).toHaveBeenCalledWith('/test/input', ['--x11', '0', '0', '100', '100']);
    const events = [{ kind: 'button' as const, x: 1, y: 0, button: 0 as const, down: true }];
    host.input(events);
    await flush();
    expect(c.child.stdin.write.mock.calls[0][0]).toBe(JSON.stringify(events) + '\n');
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    const releasing = host.release();
    expect(c.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
    c.exit();
    await releasing;
  } finally {
    host.stop();
    c.exit();
  }
});

it('starts the GNOME helper for one connector and forwards normalized points', async () => {
  vi.useFakeTimers();
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
  const c = childProcess();
  const spawn = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'linux',
    resolveBinary: async () => '/test/input',
    spawn,
  });
  try {
    await expect(host.start('gnome:../DP-1')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    expect(spawn).not.toHaveBeenCalled();
    await host.start('gnome:DP-1');
    expect(spawn).toHaveBeenCalledWith('/test/input', ['--gnome', 'DP-1']);
    const events = [{ kind: 'move' as const, x: 0.25, y: 0.75 }];
    host.input(events);
    await flush();
    expect(c.child.stdin.write.mock.calls[0][0]).toBe(JSON.stringify(events) + '\n');
  } finally {
    host.stop();
    c.exit();
  }
});

it('routes KDE input through the shared portal session instead of a second helper', async () => {
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
  const c = childProcess();
  const spawn = vi.fn();
  const openKdeInput = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const onFailure = vi.fn();
  const host = new DesktopInputHost(onFailure, {
    platform: 'linux',
    resolveBinary: async () => '/test/input',
    spawn,
    openKdeInput,
  });
  try {
    await expect(host.start('kde:../DP-1')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    await host.start('kde:DP-1');
    expect(openKdeInput).toHaveBeenCalledWith('kde:DP-1');
    expect(spawn).not.toHaveBeenCalled();
    const events = [{ kind: 'move' as const, x: 0.25, y: 0.75 }];
    host.input(events);
    await flush();
    expect(c.child.stdin.write.mock.calls[0][0]).toBe(JSON.stringify(events) + '\n');
    c.child.stdout.emit('data', Buffer.from('failed\n'));
    expect(onFailure).toHaveBeenCalled();
  } finally {
    host.stop();
    c.exit();
  }
});

it('maps an X11 display from scaled desktop coordinates and rejects ambiguous layouts', () => {
  const left = { id: 1, scaleFactor: 2, bounds: { x: -100, y: 0, width: 100, height: 80 } };
  const right = { id: 2, scaleFactor: 2, bounds: { x: 0, y: 0, width: 120, height: 100 } };
  expect(x11InputGeometry([left, right], '2')).toEqual(['200', '0', '240', '200']);
  expect(() => x11InputGeometry([left, right], '3')).toThrow('DESKTOP_DISPLAY_MISSING');
  expect(() => x11InputGeometry([left, { ...right, scaleFactor: 1 }], '2')).toThrow(
    'DESKTOP_INPUT_UNSUPPORTED',
  );
  vi.stubEnv('DISPLAY', ':1');
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
  expect(isX11Desktop('linux')).toBe(false);
});

it('streams a full X11 paste with one code point per acknowledged command', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DISPLAY', ':test');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const c = childProcess();
  const failure = vi.fn();
  const host = new DesktopInputHost(failure, {
    platform: 'linux', resolveBinary: async () => '/test/input',
    spawn: () => {
      queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    },
  });
  try {
    await host.start('1');
    const text = '中🙂'.repeat(2048);
    host.input([{ kind: 'text', text }]);
    await flush();
    expect(c.child.stdin.write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(c.child.stdin.write.mock.calls[0][0])).toEqual([{ kind: 'text-check', text }]);
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    for (const [i, char] of Array.from(text).entries()) {
      await flush();
      expect(c.child.stdin.write).toHaveBeenCalledTimes(i + 2);
      expect(JSON.parse(c.child.stdin.write.mock.calls[i + 1][0])).toEqual([{ kind: 'text', text: char }]);
      c.child.stdout.emit('data', Buffer.from('ok\n'));
    }
    await flush();
    expect(failure).not.toHaveBeenCalled();
  } finally {
    host.stop(); c.exit();
  }
});

it('does not send the supported prefix when whole X11 text preflight is refused', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DISPLAY', ':test');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const c = childProcess();
  let host: DesktopInputHost;
  const failure = vi.fn(() => host.stop());
  host = new DesktopInputHost(failure, {
    platform: 'linux', resolveBinary: async () => '/test/input',
    spawn: () => {
      queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    },
  });
  try {
    await host.start('1');
    host.input([{ kind: 'text', text: 'a中' }]);
    await flush();
    expect(JSON.parse(c.child.stdin.write.mock.calls[0][0])).toEqual([{ kind: 'text-check', text: 'a中' }]);
    c.exit();
    await flush();
    expect(c.child.stdin.write).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalled();
  } finally { host.stop(); c.exit(); }
});

it('drops queued X11 input if monitor geometry changes while an earlier batch is pending', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DISPLAY', ':test');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const c = childProcess();
  const failure = vi.fn();
  const display = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([display] as any);
  const host = new DesktopInputHost(failure, {
    platform: 'linux',
    resolveBinary: async () => '/test/input',
    spawn: () => {
      queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
      return c.typed;
    },
  });
  try {
    await host.start('1');
    host.input([{ kind: 'move', x: 0, y: 0 }]);
    await flush();
    host.input([{ kind: 'button', button: 0, down: true, x: 1, y: 1 }]);
    display.bounds.width = 200;
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(c.child.stdin.write).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledOnce();
  } finally {
    host.stop();
    c.exit();
    query.mockRestore();
  }
});

it('starts an X11 input helper on mixed-DPI monitors using RandR physical pixels and drops queued input on layout change', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DISPLAY', ':test');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const { linuxX11Modes } = await import('../linuxX11Modes');
  const readOutputs = vi.spyOn(linuxX11Modes, 'readOutputs').mockResolvedValue([
    { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { name: 'DP-1', primary: true, normal: true, bounds: { x: 1920, y: 0, width: 3840, height: 2160 } },
  ]);
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const c = childProcess();
  const failure = vi.fn();
  const spawn = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const host = new DesktopInputHost(failure, {
    platform: 'linux',
    resolveBinary: async () => '/test/input',
    spawn,
  });
  try {
    await host.start('2');
    expect(spawn).toHaveBeenCalledWith('/test/input', ['--x11', '1920', '0', '3840', '2160']);
    host.input([{ kind: 'move', x: 0.5, y: 0.5 }]);
    await flush();
    host.input([{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }]);
    displays[0].bounds.width = 1280;
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();
    expect(c.child.stdin.write).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledOnce();
    expect(readOutputs).toHaveBeenCalledOnce();
  } finally {
    host.stop();
    c.exit();
    query.mockRestore();
    readOutputs.mockRestore();
  }
});

it('releases the macOS system lock shortcut while --lock-screen runs and restores it afterwards', async () => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' }, resourcesPath: { value: '/test-resources' },
  }));
  let finish!: (value: { stdout: string }) => void;
  let fail!: (error: Error & { stdout?: string }) => void;
  try {
    expect(isSystemLockShortcutHeld()).toBe(false);
    probe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const ok = lockDesktopScreen(() => true, new AbortController().signal);
    await flush();
    expect(isSystemLockShortcutHeld()).toBe(true);
    finish({ stdout: 'locked\n' });
    await expect(ok).resolves.toBeUndefined();
    expect(isSystemLockShortcutHeld()).toBe(false);

    probe.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const failed = lockDesktopScreen(() => true, new AbortController().signal);
    await flush();
    expect(isSystemLockShortcutHeld()).toBe(true);
    fail(Object.assign(new Error('exit 2'), { stdout: 'lock-failed timeout\n' }));
    await expect(failed).rejects.toThrow('DESKTOP_LOCK_FAILED');
    expect(isSystemLockShortcutHeld()).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('switches input source through the macOS helper and handles ok and unswitched replies', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const native = childProcess();
  const ack = (line: string) => native.child.stdout.emit('data', Buffer.from(line));
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'darwin',
    resolveBinary: async () => '/test/helper',
    spawn: () => {
      void Promise.resolve().then(() => ack('ready\n'));
      return native.typed;
    },
  });
  try {
    await host.start('1');
    const first = host.switchInputSource();
    await flush();
    expect(native.child.stdin.write).toHaveBeenLastCalledWith(
      '[{"kind":"switchInputSource"}]\n',
      expect.any(Function),
    );
    ack('ok\n');
    await expect(first).resolves.toBe(true);
    const second = host.switchInputSource();
    await flush();
    ack('unswitched\n');
    await expect(second).resolves.toBe(false);
  } finally {
    host.stop();
    native.exit();
    await host.release();
  }
});

it('switches input source through the Windows service connection', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const request = vi
    .fn()
    .mockResolvedValueOnce('ok\n')
    .mockResolvedValueOnce('unswitched\n')
    .mockResolvedValueOnce('ok\n');
  const connection = { request, close: vi.fn() };
  vi.mocked(openWindowsDesktopConnection).mockResolvedValueOnce(connection);
  const host = new DesktopInputHost(vi.fn());
  try {
    await host.start('1');
    await expect(host.switchInputSource()).resolves.toBe(true);
    expect(request).toHaveBeenNthCalledWith(1, '[{"kind":"switchInputSource"}]');
    await expect(host.switchInputSource()).resolves.toBe(false);
  } finally {
    host.stop();
    await host.release();
  }
});

it('blocks secondary lease start during pauseForPrivacy and restores surviving leases on resume', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  const spawn = vi.fn(() => {
    const next = childProcess();
    children.push(next);
    queueMicrotask(() => next.child.stdout.emit('data', Buffer.from('ready\n')));
    return next.typed;
  });
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const failure = vi.fn();
  const host = new DesktopInputHost(failure, {
    platform: 'darwin',
    resolveBinary: async () => '/test/input',
    spawn,
  });
  try {
    await host.start('1', undefined, 'lease-1');
    expect(spawn).toHaveBeenCalledTimes(1);

    const pausePromise = host.pauseForPrivacy();
    children[0]!.exit();
    const resume = await pausePromise;
    expect(spawn).toHaveBeenCalledTimes(1);

    await host.start('2', undefined, 'lease-2');
    expect(spawn).toHaveBeenCalledTimes(1);
    host.input([{ kind: 'move', x: 0.5, y: 0.5 }], undefined, '2');
    expect(children[0]!.child.stdin.write).not.toHaveBeenCalledWith(expect.stringContaining('"move"'), expect.any(Function));

    host.stop('lease-2', '2');
    await resume();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(failure).not.toHaveBeenCalled();

    host.input([{ kind: 'move', x: 0.5, y: 0.5 }], undefined, '1');
    await flush();
    expect(children[1]!.child.stdin.write).toHaveBeenCalled();
  } finally {
    host.stop();
    for (const c of children) c.exit();
    query.mockRestore();
  }
});

it('releases held input when a controlling lease departs while another lease stays active', async () => {
  const c = childProcess();
  const spawn = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'darwin',
    resolveBinary: async () => '/test/input',
    spawn,
  });
  try {
    await host.start('1', undefined, 'lease-1');
    await host.start('2', undefined, 'lease-2');
    expect(spawn).toHaveBeenCalledTimes(1);

    host.input([{ kind: 'key', code: 'ShiftLeft', down: true }], undefined, '2');
    await flush();
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();

    host.stop('lease-2', '2');
    await flush();
    expect(c.child.stdin.write.mock.calls.at(-1)?.[0]).toBe('[{"kind":"release"}]\n');
    c.child.stdout.emit('data', Buffer.from('ok\n'));
    await flush();

    const writesBeforeViewOnlyStop = c.child.stdin.write.mock.calls.length;
    host.stop('view-only-lease', '2');
    await flush();
    expect(c.child.stdin.write).toHaveBeenCalledTimes(writesBeforeViewOnlyStop);
  } finally {
    host.stop();
    c.exit();
    query.mockRestore();
  }
});

it('cancels a waiting lease start when stopped without disturbing the in-flight sibling start', async () => {
  const c = childProcess();
  let releaseBinary!: (value: string) => void;
  let binaryCalls = 0;
  const spawn = vi.fn(() => {
    queueMicrotask(() => c.child.stdout.emit('data', Buffer.from('ready\n')));
    return c.typed;
  });
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const host = new DesktopInputHost(vi.fn(), {
    platform: 'darwin',
    resolveBinary: () => {
      binaryCalls += 1;
      if (binaryCalls === 1) {
        return new Promise<string>((resolve) => {
          releaseBinary = resolve;
        });
      }
      return Promise.resolve('/test/input');
    },
    spawn,
  });
  try {
    const start1 = host.start('1', undefined, 'lease-1');
    await flush();
    const start2 = host.start('2', undefined, 'lease-2');
    await flush();

    host.stop('lease-2', '2');
    releaseBinary('/test/input');

    await expect(start1).resolves.toBeUndefined();
    await expect(start2).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(spawn).toHaveBeenCalledTimes(1);

    host.stop('lease-1', '1');
    expect(c.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
  } finally {
    host.stop();
    c.exit();
    query.mockRestore();
  }
});

it('drops stopped leases during pauseForPrivacy resume without resurrecting them and preserves unkeyed resume', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  let gateResolve: ((value: string) => void) | null = null;
  let shouldGate = false;
  const spawn = vi.fn(() => {
    const next = childProcess();
    children.push(next);
    queueMicrotask(() => next.child.stdout.emit('data', Buffer.from('ready\n')));
    return next.typed;
  });
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const failure = vi.fn();
  const host = new DesktopInputHost(failure, {
    platform: 'darwin',
    resolveBinary: () => {
      if (shouldGate) {
        shouldGate = false;
        return new Promise<string>((resolve) => {
          gateResolve = resolve;
        });
      }
      return Promise.resolve('/test/input');
    },
    spawn,
  });
  try {
    await host.start('1', undefined, 'lease-1');
    await host.start('2', undefined, 'lease-2');
    const pause1 = host.pauseForPrivacy();
    children[0]!.exit();
    const resume1 = await pause1;

    shouldGate = true;
    const resuming1 = resume1();
    await flush();
    host.stop('lease-1', '1');
    gateResolve!('/test/input');
    await resuming1;

    host.stop('lease-2', '2');
    expect(children[1]!.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
    children[1]!.exit();
    expect(failure).not.toHaveBeenCalled();

    await host.start('1', undefined, 'lease-only');
    const pause2 = host.pauseForPrivacy();
    children[2]!.exit();
    const resume2 = await pause2;

    const spawnBeforeAbort = spawn.mock.calls.length;
    shouldGate = true;
    const resuming2 = resume2();
    await flush();
    host.stop('lease-only', '1');
    gateResolve!('/test/input');
    await resuming2;
    expect(spawn).toHaveBeenCalledTimes(spawnBeforeAbort);
    expect(failure).not.toHaveBeenCalled();

    await host.start('1');
    const pause3 = host.pauseForPrivacy();
    children[3]!.exit();
    const resume3 = await pause3;
    await resume3();
    expect(spawn).toHaveBeenCalledTimes(spawnBeforeAbort + 2);
    host.input([{ kind: 'move', x: 0.5, y: 0.5 }]);
    await flush();
    expect(children[4]!.child.stdin.write).toHaveBeenCalled();
  } finally {
    host.stop();
    for (const c of children) c.exit();
    query.mockRestore();
  }
});

it('does not resurrect a stopped lease when stop(lease) runs while switchDisplay or switchInput awaits release ack', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  const spawn = vi.fn(() => {
    const next = childProcess();
    children.push(next);
    queueMicrotask(() => next.child.stdout.emit('data', Buffer.from('ready\n')));
    return next.typed;
  });
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const query = vi.spyOn(screen, 'getAllDisplays').mockReturnValue(displays as any);
  const host = new DesktopInputHost(
    vi.fn(),
    {
      platform: 'darwin',
      resolveBinary: async () => '/test/input',
      spawn,
    },
    undefined,
    vi.fn(),
  );
  try {
    await host.start('1', undefined, 'lease-1');
    await host.start('2', undefined, 'lease-2');
    const c1 = children[0]!;

    const switchingDisplay = host.switchDisplay('1', 'lease-2');
    await flush();
    host.stop('lease-2', '2');
    c1.child.stdout.emit('data', Buffer.from('ok\n'));
    await expect(switchingDisplay).resolves.toBe(false);
    host.stop('lease-1', '1');
    expect(c1.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
    c1.exit();

    await host.start('1', undefined, 'lease-3');
    await host.start('2', undefined, 'lease-4');
    const c2 = children[1]!;

    const switchingInput = host.switchInput('1', 'lease-4');
    await flush();
    host.stop('lease-4', '2');
    c2.child.stdout.emit('data', Buffer.from('ok\n'));
    await expect(switchingInput).resolves.toBe(false);
    host.stop('lease-3', '1');
    expect(c2.child.stdin.end).toHaveBeenCalledWith('[{"kind":"release"}]\n');
  } finally {
    host.stop();
    for (const c of children) c.exit();
    query.mockRestore();
  }
});
