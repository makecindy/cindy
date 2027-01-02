import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
  app: {
    isPackaged: false,
    getAppPath: vi.fn(),
    getPath: vi.fn(),
  },
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.execFileAsync }),
}));

vi.mock('electron', () => ({
  app: mocks.app,
  powerMonitor: new EventEmitter(),
  screen: {
    getAllDisplays: () => [],
    dipToScreenPoint: (point: unknown) => point,
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
}));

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

import { resolveDesktopInputBinary } from '../inputHost';

const createdDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  mocks.execFileAsync.mockReset();
  mocks.app.getAppPath.mockReset();
  mocks.app.getPath.mockReset();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Windows remote-desktop input dev build', () => {
  it.each([
    ['arm64', 'aarch64-pc-windows-msvc'],
    ['x64', 'x86_64-pc-windows-msvc'],
  ] as const)(
    'invokes resolved cargo with explicit --target %s and stages the target binary',
    async (arch, targetTriple) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-win-input-build-'));
      createdDirs.push(root);
      const appRoot = path.join(root, 'app');
      const userData = path.join(root, 'user-data');
      const fakeProfile = path.join(root, 'profile');
      const fakeCargo = path.join(fakeProfile, '.cargo', 'bin', 'cargo.exe');
      const nativeRoot = path.join(appRoot, 'native', 'remote-desktop');
      await fs.mkdir(path.dirname(fakeCargo), { recursive: true });
      await fs.writeFile(fakeCargo, 'cargo');
      await fs.mkdir(path.join(nativeRoot, '.cargo'), { recursive: true });
      await fs.mkdir(path.join(nativeRoot, 'windows-input', 'src'), { recursive: true });
      await fs.writeFile(path.join(nativeRoot, '.cargo', 'config.toml'), '');
      await fs.writeFile(path.join(nativeRoot, 'windows-input', 'Cargo.toml'), '[package]\n');
      await fs.writeFile(path.join(nativeRoot, 'windows-input', 'Cargo.lock'), '');
      for (const file of ['main.rs', 'clipboard.rs', 'desktop.rs', 'display_modes.rs', 'mute.rs', 'editable.rs', 'privacy.rs', 'standby.rs', 'verify.rs', 'scroll.rs', 'selection.rs', 'shortcuts.rs']) {
        await fs.writeFile(path.join(nativeRoot, 'windows-input', 'src', file), '');
      }

      mocks.app.isPackaged = false;
      mocks.app.getAppPath.mockReturnValue(appRoot);
      mocks.app.getPath.mockReturnValue(userData);
      vi.stubGlobal(
        'process',
        Object.defineProperties(Object.create(process), {
          platform: { value: 'win32' },
          arch: { value: arch },
          env: { value: { ...process.env, USERPROFILE: fakeProfile } },
        }),
      );
      mocks.execFileAsync.mockImplementation(async (_cargo: string, args: string[]) => {
        const targetDir = args[args.indexOf('--target-dir') + 1];
        const built = path.join(
          targetDir,
          targetTriple,
          'release',
          'cindy-windows-desktop-input.exe',
        );
        await fs.mkdir(path.dirname(built), { recursive: true });
        await fs.writeFile(built, `built-${targetTriple}`);
        return { stdout: '', stderr: '' };
      });

      const binary = await resolveDesktopInputBinary();
      expect(await fs.readFile(binary, 'utf8')).toBe(`built-${targetTriple}`);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
      const [cargoCommand, args, options] = mocks.execFileAsync.mock.calls[0] as [
        string,
        string[],
        { timeout: number; windowsHide?: boolean },
      ];
      expect(cargoCommand).toBe(fakeCargo);
      expect(args.slice(0, 5)).toEqual(['build', '--release', '--locked', '--target', targetTriple]);
      expect(options.windowsHide).toBe(true);
    },
  );

  it('ignores a legacy untargeted Windows dev cache and rebuilds for aarch64-pc-windows-msvc', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-win-input-legacy-cache-'));
    createdDirs.push(root);
    const appRoot = path.join(root, 'app');
    const userData = path.join(root, 'user-data');
    const fakeProfile = path.join(root, 'profile');
    const fakeCargo = path.join(fakeProfile, '.cargo', 'bin', 'cargo.exe');
    const nativeRoot = path.join(appRoot, 'native', 'remote-desktop');
    await fs.mkdir(path.dirname(fakeCargo), { recursive: true });
    await fs.writeFile(fakeCargo, 'cargo');
    await fs.mkdir(path.join(nativeRoot, '.cargo'), { recursive: true });
    await fs.mkdir(path.join(nativeRoot, 'windows-input', 'src'), { recursive: true });
    await fs.writeFile(path.join(nativeRoot, '.cargo', 'config.toml'), '');
    await fs.writeFile(path.join(nativeRoot, 'windows-input', 'Cargo.toml'), '[package]\n');
    await fs.writeFile(path.join(nativeRoot, 'windows-input', 'Cargo.lock'), '');
    for (const file of ['main.rs', 'clipboard.rs', 'desktop.rs', 'display_modes.rs', 'mute.rs', 'editable.rs', 'privacy.rs', 'standby.rs', 'verify.rs', 'scroll.rs', 'selection.rs', 'shortcuts.rs']) {
      await fs.writeFile(path.join(nativeRoot, 'windows-input', 'src', file), '');
    }

    const legacyHash = createHash('sha256')
      .update('')
      .update('arm64')
      .update('v1-O')
      .update('')
      .update('')
      .update('')
      .update('')
      .update('')
      .update('')
      .update('[package]\n')
      .update('')
      .digest('hex');
    const legacyBinary = path.join(
      userData,
      'remote-desktop',
      'native',
      legacyHash,
      'cindy-windows-desktop-input.exe',
    );
    await fs.mkdir(path.dirname(legacyBinary), { recursive: true });
    await fs.writeFile(legacyBinary, 'stale-x64-binary');

    mocks.app.isPackaged = false;
    mocks.app.getAppPath.mockReturnValue(appRoot);
    mocks.app.getPath.mockReturnValue(userData);
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: 'win32' },
        arch: { value: 'arm64' },
        env: { value: { ...process.env, USERPROFILE: fakeProfile } },
      }),
    );
    mocks.execFileAsync.mockImplementation(async (_cargo: string, args: string[]) => {
      const targetDir = args[args.indexOf('--target-dir') + 1];
      const built = path.join(
        targetDir,
        'aarch64-pc-windows-msvc',
        'release',
        'cindy-windows-desktop-input.exe',
      );
      await fs.mkdir(path.dirname(built), { recursive: true });
      await fs.writeFile(built, 'built-aarch64-pc-windows-msvc');
      return { stdout: '', stderr: '' };
    });

    const binary = await resolveDesktopInputBinary();
    expect(binary).not.toBe(legacyBinary);
    expect(binary).not.toContain(legacyHash);
    expect(await fs.readFile(binary, 'utf8')).toBe('built-aarch64-pc-windows-msvc');
    expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
    const [, args] = mocks.execFileAsync.mock.calls[0] as [string, string[]];
    expect(args.slice(0, 5)).toEqual([
      'build',
      '--release',
      '--locked',
      '--target',
      'aarch64-pc-windows-msvc',
    ]);

    const cached = await resolveDesktopInputBinary();
    expect(cached).toBe(binary);
    expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);

    await fs.writeFile(path.join(nativeRoot, 'windows-input', 'src', 'scroll.rs'), 'changed');
    const rebuilt = await resolveDesktopInputBinary();
    expect(rebuilt).not.toBe(binary);
    expect(mocks.execFileAsync).toHaveBeenCalledTimes(2);
  });
});
