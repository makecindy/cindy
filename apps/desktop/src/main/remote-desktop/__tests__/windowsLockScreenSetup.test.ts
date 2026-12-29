import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { createRequire } from 'node:module';

type NodeModuleActual = {
  createRequire: typeof createRequire;
};

const execFile = vi.hoisted(() => vi.fn());
const desktopOpen = vi.hoisted(() => vi.fn());
const electronApp = vi.hoisted(() => ({
  isPackaged: true,
  getAppPath: vi.fn(),
  getPath: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<NodeModuleActual>();
  const realRequire = actual.createRequire(import.meta.url);
  return {
    ...actual,
    createRequire: () => (id: string) =>
      /cindy-windows-desktop-host(?:-[a-f0-9]{16})?\.node$/.test(id)
        ? { DesktopConnection: { open: desktopOpen } }
        : realRequire(id),
  };
});
vi.mock('electron', () => ({ app: electronApp }));
vi.mock('../../logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

import {
  configureWindowsDesktopSupport,
  openWindowsDesktopConnection,
  readWindowsDesktopDetail,
  readWindowsDesktopSupport,
  readWindowsDesktopRegistration,
  resetWindowsDesktopSupportCache,
  resolveWindowsCargoExecutable,
  windowsCargoTarget,
  WindowsDesktopSetupError,
} from '../windowsHost';

function helperPrints(stdout: string, exitCode = 0): void {
  execFile.mockImplementation((_binary, _args, _options, callback) => {
    if (exitCode === 0) {
      callback(null, { stdout, stderr: '' });
      return;
    }
    callback(Object.assign(new Error('exit'), { code: exitCode, stdout, stderr: '' }));
  });
}

afterEach(() => {
  electronApp.isPackaged = true;
  electronApp.getAppPath.mockReset();
  electronApp.getPath.mockReset();
  execFile.mockReset();
  desktopOpen.mockReset();
  desktopOpen.mockImplementation(async () => ({ request: vi.fn(), close: vi.fn() }));
  resetWindowsDesktopSupportCache();
});
Object.defineProperty(process, 'resourcesPath', {
  value: 'C:\\Program Files\\Cindy\\resources',
  configurable: true,
});

describe.skipIf(process.platform !== 'win32')('windows lock-screen setup diagnostics', () => {
  it.each(['input', 'capture'] as const)('rechecks support after a %s connection fails', async (mode) => {
    helperPrints('ready');
    desktopOpen.mockResolvedValue({ request: vi.fn(), close: vi.fn() });
    expect(await readWindowsDesktopSupport()).toBe('ready');
    desktopOpen.mockRejectedValueOnce(new Error('connection failed'));
    const init = mode === 'input' ? { mode } : { mode, rect: [0, 0, 1920, 1080] };
    await expect(openWindowsDesktopConnection(init)).rejects.toThrow('connection failed');
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
  });
  it('builds source helpers for the running Electron architecture', () => {
    expect(windowsCargoTarget('x64')).toBe('x86_64-pc-windows-msvc');
    expect(windowsCargoTarget('arm64')).toBe('aarch64-pc-windows-msvc');
    expect(() => windowsCargoTarget('ia32')).toThrow('Unsupported Windows desktop architecture');
  });

  it('resolves cargo.exe from USERPROFILE or home before falling back to PATH', async () => {
    const profileCargo = path.join('C:\\Users\\profile', '.cargo', 'bin', 'cargo.exe');
    const homeCargo = path.join('C:\\Users\\home', '.cargo', 'bin', 'cargo.exe');
    await expect(
      resolveWindowsCargoExecutable(
        'C:\\Users\\home',
        { USERPROFILE: 'C:\\Users\\profile' },
        async (candidate) => {
          if (candidate !== profileCargo) throw new Error('ENOENT');
        },
      ),
    ).resolves.toBe(profileCargo);
    await expect(
      resolveWindowsCargoExecutable(
        'C:\\Users\\home',
        { USERPROFILE: 'C:\\Users\\profile' },
        async (candidate) => {
          if (candidate !== homeCargo) throw new Error('ENOENT');
        },
      ),
    ).resolves.toBe(homeCargo);
    await expect(
      resolveWindowsCargoExecutable('C:\\Users\\home', {}, async () => {
        throw new Error('ENOENT');
      }),
    ).resolves.toBe('cargo');
  });

  it('reads the failed step from a status line and from an error line', () => {
    expect(readWindowsDesktopDetail('installRequired protected-root 0')).toBe('protected-root 0');
    expect(readWindowsDesktopDetail('error service-create 5')).toBe('service-create 5');
    expect(readWindowsDesktopDetail('error elevate-child/stage-write 5')).toBe(
      'elevate-child/stage-write 5',
    );
    expect(readWindowsDesktopDetail('error C:\\Users\\someone\\Cindy failed')).toBeUndefined();
    expect(readWindowsDesktopDetail('ready')).toBeUndefined();
    expect(readWindowsDesktopDetail(undefined)).toBeUndefined();
  });

  it('keeps the step code on the error a failed setup throws', async () => {
    helperPrints('error elevate-child/stage-write 5', 21);
    const failure = await configureWindowsDesktopSupport(true).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WindowsDesktopSetupError);
    expect((failure as WindowsDesktopSetupError).detail).toBe('elevate-child/stage-write 5');
  });

  it('offers setup when the service is simply not installed yet', async () => {
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
  });

  it('reuses development helpers until the input verifier changes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-cache-'));
    const appRoot = path.join(root, 'app');
    const nativeRoot = path.join(appRoot, 'native', 'remote-desktop');
    const verifier = path.join(nativeRoot, 'windows-input', 'src', 'verify.rs');
    electronApp.isPackaged = false;
    electronApp.getAppPath.mockReturnValue(appRoot);
    electronApp.getPath.mockReturnValue(path.join(root, 'user-data'));
    helperPrints('');
    const read = fs.readFile;
    const sources = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
      if (String(file).startsWith(nativeRoot + path.sep) && file !== verifier) return 'fixture';
      return read(file, options);
    });
    const stage = vi.spyOn(fs, 'copyFile').mockImplementation(async (_, dest) => {
      await fs.writeFile(dest, 'fixture binary');
    });
    const open = () => openWindowsDesktopConnection({ mode: 'probe' });
    try {
      await fs.mkdir(path.dirname(verifier), { recursive: true });
      await fs.writeFile(verifier, 'original');
      await open();
      expect(execFile).toHaveBeenCalledTimes(3);
      execFile.mockClear();
      await open();
      expect(execFile).not.toHaveBeenCalled();

      await fs.writeFile(verifier, 'modified');
      await open();
      expect(execFile).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining(['build', path.join(nativeRoot, 'windows-input', 'Cargo.toml')]),
        expect.anything(),
        expect.any(Function),
      );
      execFile.mockClear();
      await open();
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      sources.mockRestore();
      stage.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not compile source helpers during a status-only read', async () => {
    electronApp.isPackaged = false;
    electronApp.getAppPath.mockReturnValue(
      path.basename(process.cwd()).toLowerCase() === 'desktop'
        ? process.cwd()
        : path.join(process.cwd(), 'apps', 'desktop'),
    );
    electronApp.getPath.mockReturnValue(
      path.join(os.tmpdir(), `cindy-lock-screen-status-${process.pid}`),
    );

    expect(await readWindowsDesktopSupport()).toBe('installRequired');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('does not offer setup when the helper cannot locate an installation', async () => {
    helperPrints('installRequired protected-root 0');
    expect(await readWindowsDesktopSupport()).toBe('unavailable');
  });

  it('shares one status read between simultaneous callers', async () => {
    helperPrints('missing');
    const [first, second] = await Promise.all([
      readWindowsDesktopSupport(),
      readWindowsDesktopSupport(),
    ]);
    expect([first, second]).toEqual(['missing', 'missing']);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('re-reads a missing service instead of remembering it', async () => {
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('forgets a ready answer once a setup run finishes', async () => {
    helperPrints('ready');
    expect(await readWindowsDesktopSupport()).toBe('ready');
    expect(await readWindowsDesktopSupport()).toBe('ready');
    expect(execFile).toHaveBeenCalledTimes(1);
    await configureWindowsDesktopSupport(true);
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('does not cache a probe that started before the cache was reset', async () => {
    const answers: Array<(stdout: string) => void> = [];
    execFile.mockImplementation((_binary, _args, _options, callback) => {
      answers.push((stdout) => callback(null, { stdout, stderr: '' }));
    });
    const stale = readWindowsDesktopSupport();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    resetWindowsDesktopSupportCache();
    const fresh = readWindowsDesktopSupport();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]('ready');
    answers[1]('missing');
    expect(await stale).toBe('ready');
    expect(await fresh).toBe('missing');
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('does not cache an in-flight probe after a connection fails', async () => {
    let answer!: (stdout: string) => void;
    execFile.mockImplementation((_binary, _args, _options, callback) => {
      answer = (stdout) => callback(null, { stdout, stderr: '' });
    });
    const stale = readWindowsDesktopSupport();
    await vi.waitFor(() => expect(answer).toBeDefined());
    desktopOpen.mockRejectedValueOnce(new Error('connection failed'));
    await expect(openWindowsDesktopConnection({ mode: 'input' })).rejects.toThrow('connection failed');
    answer('ready');
    expect(await stale).toBe('ready');
    helperPrints('missing');
    expect(await readWindowsDesktopSupport()).toBe('missing');
  });

  it('does not retry a probe that already burned its time budget', async () => {
    helperPrints('ready');
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    desktopOpen.mockImplementationOnce(async () => {
      now = 9_000;
      throw new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE');
    });
    expect(await readWindowsDesktopSupport()).toBe('refused');
    expect(desktopOpen).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it('caches a successful probe after a transient connection failure', async () => {
    helperPrints('ready');
    desktopOpen.mockRejectedValueOnce(new Error('temporary failure'));
    expect(await readWindowsDesktopSupport()).toBe('ready');
    expect(await readWindowsDesktopSupport()).toBe('ready');
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(desktopOpen).toHaveBeenCalledTimes(2);
  });

  it('verifies a fresh install instead of joining a read that started during it', async () => {
    const callbacks: Array<(stdout: string) => void> = [];
    execFile.mockImplementation((_binary, _args, _options, callback) => {
      callbacks.push((stdout) => callback(null, { stdout, stderr: '' }));
    });
    const setup = configureWindowsDesktopSupport(true);
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    const raced = readWindowsDesktopSupport();
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    callbacks[0]('ready');
    await vi.waitFor(() => expect(callbacks).toHaveLength(3));
    callbacks[2]('ready');
    expect(await setup).toBeUndefined();
    callbacks[1]('missing');
    expect(await raced).toBe('missing');
  });
});

describe('Windows removal verification with a simulated host', () => {
  it.each(['ready', 'unavailable', 'installRequired', '', 'missing'])('checks the service after uninstall (%s)', async status => {
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    try {
      helperPrints(status);
      const result = configureWindowsDesktopSupport(false);
      if (status === 'missing') await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toBeInstanceOf(WindowsDesktopSetupError);
      expect(execFile.mock.calls.map(call => call[1])).toEqual([['--elevate-uninstall'], ['--status']]);
      expect(desktopOpen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Windows service registration with a simulated host', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('immediately retries an inconclusive registration check without requesting control', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    helperPrints('unavailable');
    await expect(readWindowsDesktopRegistration()).resolves.toBe('unavailable');
    helperPrints('ready');
    await expect(readWindowsDesktopRegistration()).resolves.toBe('ready');
    expect(desktopOpen).not.toHaveBeenCalled();
  });

  it('checks registration while disabled without opening a service connection', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    helperPrints('ready');
    await expect(readWindowsDesktopRegistration()).resolves.toBe('ready');
    await expect(readWindowsDesktopRegistration()).resolves.toBe('ready');
    expect(execFile.mock.calls.map(call => call[1])).toEqual([['--status']]);
    expect(desktopOpen).not.toHaveBeenCalled();
    helperPrints('missing');
    await configureWindowsDesktopSupport(false);
    await expect(readWindowsDesktopRegistration()).resolves.toBe('missing');
    expect(desktopOpen).not.toHaveBeenCalled();
  });

  it('requests persistent approval only for the packaged app and re-probes without elevation', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    helperPrints('ready');
    await configureWindowsDesktopSupport(true);
    resetWindowsDesktopSupportCache();
    await expect(readWindowsDesktopSupport()).resolves.toBe('ready');
    expect(execFile.mock.calls.map(call => call[1])).toEqual([
      ['--elevate-install', String(process.pid), '--persistent'],
      ['--status'],
      ['--status'],
    ]);
    expect(desktopOpen).toHaveBeenCalledTimes(2);
  });

  it.each(['stopped', 'mismatch', 'unavailable'])('reports %s without probing', async status => {
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    helperPrints(status);
    expect(await readWindowsDesktopSupport()).toBe(status);
    expect(desktopOpen).not.toHaveBeenCalled();
  });

  it('requires a fresh successful probe after restart and reauthorization', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: process.resourcesPath });
    desktopOpen.mockResolvedValue({ close: vi.fn() });
    helperPrints('ready');
    await configureWindowsDesktopSupport(true);
    expect(await readWindowsDesktopSupport()).toBe('ready');
    resetWindowsDesktopSupportCache();
    desktopOpen.mockRejectedValue(new Error('connection refused'));
    const restarted = readWindowsDesktopSupport();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await restarted).toBe('refused');
    helperPrints('missing');
    await configureWindowsDesktopSupport(false);
    expect(await readWindowsDesktopSupport()).toBe('missing');
    helperPrints('ready');
    desktopOpen.mockResolvedValue({ close: vi.fn() });
    await configureWindowsDesktopSupport(true);
    expect(await readWindowsDesktopSupport()).toBe('ready');
  });
});
