import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';

const execFile = vi.hoisted(() => vi.fn());
const electronApp = vi.hoisted(() => ({
  isPackaged: true,
  getAppPath: vi.fn(),
  getPath: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));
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
  readWindowsDesktopDetail,
  readWindowsDesktopSupport,
  resetWindowsDesktopSupportCache,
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
  resetWindowsDesktopSupportCache();
});
Object.defineProperty(process, 'resourcesPath', {
  value: 'C:\\Program Files\\Cindy\\resources',
  configurable: true,
});

describe.skipIf(process.platform !== 'win32')('windows lock-screen setup diagnostics', () => {
  it('builds source helpers for the running Electron architecture', () => {
    expect(windowsCargoTarget('x64')).toBe('x86_64-pc-windows-msvc');
    expect(windowsCargoTarget('arm64')).toBe('aarch64-pc-windows-msvc');
    expect(() => windowsCargoTarget('ia32')).toThrow('Unsupported Windows desktop architecture');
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

    expect(await readWindowsDesktopSupport()).toBe('missing');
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
});
