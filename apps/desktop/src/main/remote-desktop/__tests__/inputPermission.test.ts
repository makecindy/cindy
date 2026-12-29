import path from 'node:path';
import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetDesktopInputChecks, readDesktopInputAccess, readDesktopInputPermission, requestDesktopInputPermission, resolveDesktopInputBinary } from '../inputHost';
import { readLinuxDesktopInputSupport } from '../linuxInput';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  access: vi.fn(),
  app: {
    isPackaged: false,
    getAppPath: () => '/fixture/desktop',
    getPath: () => '/fixture/profile',
  },
}));
vi.mock('electron', () => ({ app: mocks.app, screen: {} }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...original,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.exec }),
  };
});
vi.mock('node:fs/promises', () => ({
  default: {
    readFile: vi.fn(async () => 'fixture source'),
    access: mocks.access,
    mkdir: vi.fn(),
    mkdtemp: vi.fn(async () => '/fixture/compile'),
    writeFile: vi.fn(),
    rm: vi.fn(),
    copyFile: vi.fn(),
    rename: vi.fn(),
  },
}));

describe('desktop input permission detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    mocks.app.isPackaged = false;
    vi.spyOn(fs, 'readFile').mockResolvedValue('fixture source');
    mocks.access.mockResolvedValue(undefined);
    mocks.exec.mockResolvedValue({ stdout: 'ready\n' });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('bounds a slow cold build and lets later polls reuse it without prompting', async () => {
    vi.useFakeTimers();
    mocks.access.mockRejectedValue(new Error('ENOENT'));
    let finishBuild!: () => void;
    mocks.exec.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishBuild = resolve;
        }),
    );
    const first = readDesktopInputPermission();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toBe('unknown');
    expect(mocks.exec).toHaveBeenCalledTimes(1);

    const retry = readDesktopInputPermission();
    finishBuild();
    expect(await retry).toBe('granted');
    expect(mocks.exec.mock.calls.map(([binary, args]) => [binary === 'swiftc', args[0]])).toEqual([
      [true, '-D'],
      [false, '--check'],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('detects an existing grant on a cold dev build without requesting authorization', async () => {
    mocks.access.mockRejectedValue(new Error('ENOENT'));
    expect(await readDesktopInputPermission()).toBe('granted');
    expect(mocks.exec.mock.calls.map(([binary, args]) => [binary === 'swiftc', args[0]])).toEqual([
      [true, '-D'],
      [false, '--check'],
    ]);
  });

  it.each([
    ['ready\n', 'granted'],
    ['permission\n', 'missing'],
    ['unexpected\n', 'unknown'],
  ])('maps helper output %j to %s without prompting', async (stdout, expected) => {
    mocks.exec.mockResolvedValue({ stdout });
    expect(await readDesktopInputPermission()).toBe(expected);
    expect(mocks.exec).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(path.join('remote-desktop', 'native')),
      ['--check'],
      { timeout: 5000, maxBuffer: 1024 },
    );
  });

  it('does not claim a grant when preparation fails', async () => {
    mocks.access.mockRejectedValue(new Error('ENOENT'));
    mocks.exec.mockRejectedValue(new Error('compiler unavailable'));
    expect(await readDesktopInputPermission()).toBe('unknown');
  });

  it.each([
    ['chosen-apps\n', { status: 'missing', chosenAppsOnly: true }],
    ['permission\n', { status: 'missing' }],
    ['ready\n', { status: 'granted' }],
  ])('reads remote input helper answer %j as %j', async (stdout, expected) => {
    mocks.exec.mockResolvedValue({ stdout });
    expect(await readDesktopInputAccess('postEvents')).toEqual(expected);
    expect(await readDesktopInputPermission('postEvents')).toBe(expected.status);
  });

  it('shares only concurrent passive checks for the same macOS input permission', async () => {
    mocks.exec.mockImplementation(async (_file, args: string[]) => ({
      stdout: args.includes('--post-events') ? 'chosen-apps' : 'ready',
    }));
    expect(await Promise.all([
      readDesktopInputAccess('postEvents'), readDesktopInputPermission('postEvents'),
      readDesktopInputPermission(), readDesktopInputPermission(),
    ])).toEqual([{ status: 'missing', chosenAppsOnly: true }, 'missing', 'granted', 'granted']);
    expect(mocks.exec).toHaveBeenCalledTimes(2);
    mocks.exec.mockResolvedValue({ stdout: 'permission' });
    expect(await readDesktopInputPermission()).toBe('missing');
    expect(mocks.exec).toHaveBeenCalledTimes(3);
  });

  it('does not reuse a pre-prompt result or let it evict a newer permission check', async () => {
    const first = Promise.withResolvers<{ stdout: string }>();
    const started = Promise.withResolvers<void>();
    const second = Promise.withResolvers<{ stdout: string }>();
    mocks.exec.mockImplementationOnce(() => {
      started.resolve();
      return first.promise;
    }).mockResolvedValueOnce({ stdout: 'ready' }).mockReturnValueOnce(second.promise);
    const pending = readDesktopInputPermission();
    await started.promise;
    expect(await requestDesktopInputPermission(() => true, new AbortController().signal)).toBe(true);
    const fresh = readDesktopInputPermission();
    first.resolve({ stdout: 'permission' });
    expect(await pending).toBe('missing');
    const concurrent = readDesktopInputPermission();
    second.resolve({ stdout: 'ready' });
    expect(await Promise.all([fresh, concurrent])).toEqual(['granted', 'granted']);
    expect(mocks.exec).toHaveBeenCalledTimes(3);
  });

  it('does not let a check started before an external permission prompt serve later reads', async () => {
    const stale = Promise.withResolvers<{ stdout: string }>();
    const started = Promise.withResolvers<void>();
    mocks.exec.mockImplementationOnce(() => {
      started.resolve();
      return stale.promise;
    }).mockResolvedValueOnce({ stdout: 'ready' });
    const pending = readDesktopInputPermission();
    await started.promise;
    forgetDesktopInputChecks();
    expect(await readDesktopInputPermission()).toBe('granted');
    stale.resolve({ stdout: 'permission' });
    expect(await pending).toBe('missing');
    expect(mocks.exec).toHaveBeenCalledTimes(2);
  });

  it('checks event posting passively for remote control and requests it only on explicit action', async () => {
    mocks.exec.mockResolvedValue({ stdout: 'permission\n' });
    expect(await readDesktopInputPermission('postEvents')).toBe('missing');
    expect(mocks.exec.mock.calls[0][1]).toEqual(['--check', '--post-events', '--scope']);
    const signal = new AbortController().signal;
    expect(await requestDesktopInputPermission(() => true, signal, 'postEvents')).toBe(false);
    expect(mocks.exec.mock.calls[1][1]).toEqual(['--request-permission', '--post-events']);
    mocks.exec.mockResolvedValue({ stdout: 'ready\n' });
    expect(await requestDesktopInputPermission(() => true, signal)).toBe(true);
    expect(mocks.exec.mock.calls[2][1]).toEqual(['--request-permission']);
  });

  it.each([true, false])(
    'uses only the sealed personal input helper (present=%s)',
    async (present) => {
      const resources = path.resolve('/fixture/Cindy.app/Contents/Resources');
      const previous = process.resourcesPath;
      Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
      vi.mocked(fs.readFile).mockResolvedValue(
        JSON.stringify({ capabilities: { desktopInput: true } }),
      );
      if (!present) mocks.access.mockRejectedValue(new Error('ENOENT'));
      try {
        expect(await readDesktopInputPermission()).toBe(present ? 'granted' : 'unknown');
        if (present)
          expect(mocks.exec).toHaveBeenCalledExactlyOnceWith(
            path.join(resources, 'tools', 'remote-desktop', 'cindy-macos-desktop-input'),
            ['--check'],
            { timeout: 5000, maxBuffer: 1024 },
          );
        else expect(mocks.exec).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, 'resourcesPath', { value: previous, configurable: true });
      }
    },
  );

  it('does not probe Accessibility on Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(await readDesktopInputPermission()).toBe('notRequired');
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('reuses a Windows input build only while its CRT configuration is unchanged', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const config = path.join(
      mocks.app.getAppPath(),
      'native',
      'remote-desktop',
      '.cargo',
      'config.toml',
    );
    let settings = 'first CRT configuration';
    const cached = new Set<string>();
    vi.spyOn(fs, 'readFile').mockImplementation(async (file) =>
      String(file) === config ? settings : 'fixture source',
    );
    mocks.access.mockImplementation(async (file) => {
      if (!cached.has(String(file))) throw new Error('ENOENT');
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (_source, destination) => {
      cached.add(String(destination));
    });

    const first = await resolveDesktopInputBinary();
    expect(await resolveDesktopInputBinary()).toBe(first);
    expect(mocks.exec).toHaveBeenCalledTimes(1);

    settings = 'updated CRT configuration';
    expect(await resolveDesktopInputBinary()).not.toBe(first);
    expect(mocks.exec).toHaveBeenCalledTimes(2);
    expect(mocks.exec).toHaveBeenLastCalledWith(
      'cargo',
      expect.arrayContaining([
        '--target',
        expect.stringMatching(/pc-windows-msvc$/),
        '--config',
        config,
      ]),
      { timeout: 180_000, windowsHide: true },
    );
  });
  it('probes XTest without granting control to missing helpers or XWayland', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':9');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', '');
    expect(await readLinuxDesktopInputSupport()).toBe(true);
    expect(mocks.exec).toHaveBeenLastCalledWith(expect.any(String), ['--x11', '--check'], {
      timeout: 3000,
      maxBuffer: 1024,
    });
    mocks.exec.mockRejectedValue(new Error('helper unavailable'));
    expect(await readLinuxDesktopInputSupport()).toBe(false);
    mocks.exec.mockClear();
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    expect(await readLinuxDesktopInputSupport()).toBe(false);
    expect(mocks.exec).not.toHaveBeenCalled();
  });
});
