import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  WINDOWS_CARGO_CACHE_NAMESPACE,
  WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH,
  computeWindowsCargoRepoHash,
  resolveWindowsCargoExecutable,
  resolveWindowsCargoTargetDir,
  stagePatchedWindowsExecutable,
} from './windows-cargo-target';

let tempRoot = '';
let fixtureSeq = 0;

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-cargo-target-'));
});

afterAll(() => {
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('windows-cargo-target', () => {
  it('resolves cargo executable in priority order CARGO -> USERPROFILE -> homedir -> cargo', () => {
    const existing = new Set([
      'D:\\Toolchain\\cargo.exe',
      'C:\\Users\\profile\\.cargo\\bin\\cargo.exe',
      'C:\\Users\\home\\.cargo\\bin\\cargo.exe',
    ]);
    const existsSync = vi.fn((candidate) => existing.has(candidate));

    expect(
      resolveWindowsCargoExecutable(
        {
          CARGO: 'D:\\Toolchain\\cargo.exe',
          USERPROFILE: 'C:\\Users\\profile',
        },
        existsSync,
        () => 'C:\\Users\\home',
      ),
    ).toBe('D:\\Toolchain\\cargo.exe');

    expect(
      resolveWindowsCargoExecutable(
        {
          CARGO: '   ',
          USERPROFILE: 'C:\\Users\\profile',
        },
        existsSync,
        () => 'C:\\Users\\home',
      ),
    ).toBe('C:\\Users\\profile\\.cargo\\bin\\cargo.exe');

    expect(
      resolveWindowsCargoExecutable(
        {
          CARGO: 'D:\\Missing\\cargo.exe',
          USERPROFILE: 'C:\\Users\\missing',
        },
        existsSync,
        () => 'C:\\Users\\home',
      ),
    ).toBe('C:\\Users\\home\\.cargo\\bin\\cargo.exe');

    expect(
      resolveWindowsCargoExecutable(
        {
          CARGO: 'D:\\Missing\\cargo.exe',
          USERPROFILE: 'C:\\Users\\missing',
        },
        () => false,
        () => 'C:\\Users\\also-missing',
      ),
    ).toBe('cargo');
  });

  it('respects non-empty CARGO_TARGET_DIR and applies isolateSubdir only when requested', () => {
    const repoRoot = 'C:\\Users\\wangf\\Projects\\cindy-arm64\\.cindy-worktrees\\tender-bohr';
    const defaultTargetDir =
      `${repoRoot}\\apps\\desktop\\native\\voice-input\\windows-function-key-listener\\target`;

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir,
        repoRoot,
        shortKey: 'fnkey',
        env: { CARGO_TARGET_DIR: '  D:\\cargo-cache\\shared  ' },
        tmpdir: 'C:\\Users\\wangf\\AppData\\Local\\Temp',
        platform: 'win32',
      }),
    ).toBe('D:\\cargo-cache\\shared');

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir:
          `${repoRoot}\\apps\\desktop\\native\\remote-desktop\\windows-host\\target\\bin`,
        repoRoot,
        shortKey: 'rd-hb',
        isolateSubdir: 'rd-bin',
        env: { CARGO_TARGET_DIR: 'D:\\cargo-cache\\shared' },
        tmpdir: 'C:\\Users\\wangf\\AppData\\Local\\Temp',
        platform: 'win32',
      }),
    ).toBe('D:\\cargo-cache\\shared\\rd-bin');

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir:
          `${repoRoot}\\apps\\desktop\\native\\remote-desktop\\windows-host\\target\\addon`,
        repoRoot,
        shortKey: 'rd-hl',
        isolateSubdir: 'rd-addon',
        env: { CARGO_TARGET_DIR: 'D:\\cargo-cache\\shared' },
        tmpdir: 'C:\\Users\\wangf\\AppData\\Local\\Temp',
        platform: 'win32',
      }),
    ).toBe('D:\\cargo-cache\\shared\\rd-addon');
  });

  it('falls back to a short deterministic per-worktree cache dir on win32 when defaultTargetDir exceeds threshold', () => {
    const worktreeA = 'C:\\Users\\wangf\\Projects\\cindy-arm64\\.cindy-worktrees\\tender-bohr';
    const worktreeB = 'C:\\Users\\wangf\\Projects\\cindy-arm64\\.cindy-worktrees\\other-branch';
    const tmpdir = 'C:\\Users\\wangf\\AppData\\Local\\Temp';
    const defaultFnKeyA =
      `${worktreeA}\\apps\\desktop\\native\\voice-input\\windows-function-key-listener\\target`;
    const defaultFnKeyB =
      `${worktreeB}\\apps\\desktop\\native\\voice-input\\windows-function-key-listener\\target`;

    expect(defaultFnKeyA.length).toBeGreaterThan(WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH);

    const resolvedA1 = resolveWindowsCargoTargetDir({
      defaultTargetDir: defaultFnKeyA,
      repoRoot: worktreeA,
      shortKey: 'fnkey',
      env: {},
      tmpdir,
      platform: 'win32',
    });
    const resolvedA2 = resolveWindowsCargoTargetDir({
      defaultTargetDir: defaultFnKeyA,
      repoRoot: worktreeA.toUpperCase().replace(/\\/g, '/') + '/',
      shortKey: 'fnkey',
      env: { CARGO_TARGET_DIR: '   ' },
      tmpdir,
      platform: 'win32',
    });
    const resolvedB = resolveWindowsCargoTargetDir({
      defaultTargetDir: defaultFnKeyB,
      repoRoot: worktreeB,
      shortKey: 'fnkey',
      env: {},
      tmpdir,
      platform: 'win32',
    });
    const resolvedSnapA = resolveWindowsCargoTargetDir({
      defaultTargetDir: `${worktreeA}\\apps\\desktop\\native\\region-screenshot\\windows-snapshot\\target`,
      repoRoot: worktreeA,
      shortKey: 'snap',
      env: {},
      tmpdir,
      platform: 'win32',
    });

    const hashA = computeWindowsCargoRepoHash(worktreeA, 'win32');
    expect(hashA).toMatch(/^[0-9a-f]{8}$/);
    expect(resolvedA1).toBe(
      `${tmpdir}\\${WINDOWS_CARGO_CACHE_NAMESPACE}\\${hashA}-fnkey`,
    );
    expect(resolvedA1.length).toBeLessThan(WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH);
    expect(resolvedA2).toBe(resolvedA1);
    expect(resolvedB).not.toBe(resolvedA1);
    expect(resolvedSnapA).toBe(
      `${tmpdir}\\${WINDOWS_CARGO_CACHE_NAMESPACE}\\${hashA}-snap`,
    );
  });

  it('keeps defaultTargetDir when path is already short, non-win32, or tmpdir would not shorten it', () => {
    const shortDefault = 'C:\\c\\apps\\desktop\\cindy-updater\\src-tauri\\target';
    expect(shortDefault.length).toBeLessThanOrEqual(WINDOWS_CARGO_MAX_DEFAULT_TARGET_DIR_LENGTH);

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: shortDefault,
        repoRoot: 'C:\\c',
        shortKey: 'updater',
        env: {},
        tmpdir: 'C:\\Temp',
        platform: 'win32',
      }),
    ).toBe(shortDefault);

    const longPosix =
      '/Users/example/Projects/cindy/.cindy-worktrees/very-long-branch/apps/desktop/native/voice-input/windows-function-key-listener/target';
    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: longPosix,
        repoRoot: '/Users/example/Projects/cindy/.cindy-worktrees/very-long-branch',
        shortKey: 'fnkey',
        env: {},
        tmpdir: '/tmp',
        platform: 'darwin',
      }),
    ).toBe(longPosix);

    const borderlineDefault = 'C:\\workspace\\repo\\apps\\desktop\\native\\windows-taskbar\\target-12345678901234567890123';
    const veryLongTmpdir =
      'C:\\Users\\extremely-long-user-account-name\\AppData\\Local\\Nested\\Temporary\\Directory\\Path';
    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: borderlineDefault,
        repoRoot: 'C:\\workspace\\repo',
        shortKey: 'taskbar',
        env: {},
        tmpdir: veryLongTmpdir,
        platform: 'win32',
      }),
    ).toBe(borderlineDefault);
  });

  it('copies builtExe to a sibling temp executable, patches the copy, and atomically replaces destExe without mutating builtExe', () => {
    const fixtureDir = path.join(tempRoot, `stage-ok-${++fixtureSeq}`);
    const cargoReleaseDir = path.join(fixtureDir, 'target', 'aarch64-pc-windows-msvc', 'release');
    const resourcesDir = path.join(fixtureDir, 'resources');
    fs.mkdirSync(cargoReleaseDir, { recursive: true });

    const builtExe = path.join(cargoReleaseDir, 'cindy-updater.exe');
    const destExe = path.join(resourcesDir, 'cindy-updater.exe');
    fs.writeFileSync(builtExe, 'raw-cargo-updater-binary');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(builtExe, fixedTime, fixedTime);
    const beforeStat = fs.statSync(builtExe);

    const seenPatchPaths = [];
    stagePatchedWindowsExecutable({
      builtExe,
      destExe,
      patchExecutable: (stagedExePath) => {
        seenPatchPaths.push(stagedExePath);
        expect(stagedExePath).not.toBe(builtExe);
        expect(stagedExePath).not.toBe(destExe);
        expect(path.dirname(stagedExePath)).toBe(resourcesDir);
        expect(stagedExePath.endsWith('.tmp.exe')).toBe(true);
        const raw = fs.readFileSync(stagedExePath, 'utf8');
        fs.writeFileSync(stagedExePath, `${raw}+patched-manifest`);
      },
    });

    const afterStat = fs.statSync(builtExe);
    expect(seenPatchPaths).toHaveLength(1);
    expect(fs.readFileSync(builtExe, 'utf8')).toBe('raw-cargo-updater-binary');
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(fs.readFileSync(destExe, 'utf8')).toBe('raw-cargo-updater-binary+patched-manifest');
    expect(fs.readdirSync(resourcesDir)).toEqual(['cindy-updater.exe']);
  });

  it('cleans up temp executable and preserves previous destExe when patchExecutable throws', () => {
    const fixtureDir = path.join(tempRoot, `stage-fail-${++fixtureSeq}`);
    const cargoReleaseDir = path.join(fixtureDir, 'target', 'release');
    const resourcesDir = path.join(fixtureDir, 'resources');
    fs.mkdirSync(cargoReleaseDir, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });

    const builtExe = path.join(cargoReleaseDir, 'cindy-updater.exe');
    const destExe = path.join(resourcesDir, 'cindy-updater.exe');
    fs.writeFileSync(builtExe, 'new-unpatched-binary');
    fs.writeFileSync(destExe, 'previous-valid-patched-binary');

    expect(() =>
      stagePatchedWindowsExecutable({
        builtExe,
        destExe,
        patchExecutable: () => {
          throw new Error('mt.exe exited 31');
        },
      }),
    ).toThrow('mt.exe exited 31');

    expect(fs.readFileSync(builtExe, 'utf8')).toBe('new-unpatched-binary');
    expect(fs.readFileSync(destExe, 'utf8')).toBe('previous-valid-patched-binary');
    expect(fs.readdirSync(resourcesDir)).toEqual(['cindy-updater.exe']);
  });

  it('sanitizes shortKey, rejects empty shortKey, and deduplicates identical cargo candidates', () => {
    const existsSync = vi.fn(() => false);
    expect(
      resolveWindowsCargoExecutable(
        { USERPROFILE: 'C:\\Users\\same' },
        existsSync,
        () => 'C:\\Users\\same',
      ),
    ).toBe('cargo');
    expect(existsSync).toHaveBeenCalledTimes(1);
    expect(existsSync).toHaveBeenCalledWith('C:\\Users\\same\\.cargo\\bin\\cargo.exe');

    const worktree = 'C:\\Users\\wangf\\Projects\\cindy-arm64\\.cindy-worktrees\\tender-bohr';
    const longDefault = `${worktree}\\apps\\desktop\\native\\voice-input\\windows-function-key-listener\\target`;
    const hash = computeWindowsCargoRepoHash(worktree, 'win32');

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: longDefault,
        repoRoot: worktree,
        shortKey: '  RD / Addon!  ',
        env: {},
        tmpdir: 'C:\\Temp',
        platform: 'win32',
      }),
    ).toBe(`C:\\Temp\\${WINDOWS_CARGO_CACHE_NAMESPACE}\\${hash}-rd-addon`);

    expect(() =>
      resolveWindowsCargoTargetDir({
        defaultTargetDir: longDefault,
        repoRoot: worktree,
        shortKey: '---',
        env: {},
        tmpdir: 'C:\\Temp',
        platform: 'win32',
      }),
    ).toThrow(/shortKey/);
  });

  it('resolves relative CARGO_TARGET_DIR against base directory and propagates missing builtExe without temp leftovers', () => {
    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: '/workspace/cindy/apps/desktop/native/windows-taskbar/target',
        repoRoot: '/other/repo',
        cwd: '/workspace/cindy',
        shortKey: 'taskbar',
        env: { CARGO_TARGET_DIR: 'custom-cargo' },
        platform: 'linux',
      }),
    ).toBe('/workspace/cindy/custom-cargo');

    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir:
          'C:\\workspace\\cindy\\apps\\desktop\\native\\remote-desktop\\windows-host\\target\\bin',
        repoRoot: 'C:\\other\\repo',
        cwd: 'C:\\workspace\\cindy',
        shortKey: 'rd-hb',
        isolateSubdir: 'rd-bin',
        env: { CARGO_TARGET_DIR: 'custom-cargo' },
        platform: 'win32',
      }),
    ).toBe('C:\\workspace\\cindy\\custom-cargo\\rd-bin');

    const hostPathApi = process.platform === 'win32' ? path.win32 : path.posix;
    const hostRepoRoot = process.platform === 'win32' ? 'C:\\workspace\\cindy' : '/workspace/cindy';
    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: hostPathApi.join(
          hostRepoRoot,
          'apps',
          'desktop',
          'native',
          'windows-taskbar',
          'target',
        ),
        repoRoot: hostRepoRoot,
        shortKey: 'taskbar',
        env: { CARGO_TARGET_DIR: 'custom-cargo' },
        platform: process.platform,
      }),
    ).toBe(hostPathApi.resolve(process.cwd(), 'custom-cargo'));

    const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32';
    const otherPathApi = otherPlatform === 'win32' ? path.win32 : path.posix;
    const otherRepoRoot = otherPlatform === 'win32' ? 'C:\\workspace\\cindy' : '/workspace/cindy';
    expect(
      resolveWindowsCargoTargetDir({
        defaultTargetDir: otherPathApi.join(
          otherRepoRoot,
          'apps',
          'desktop',
          'native',
          'windows-taskbar',
          'target',
        ),
        repoRoot: otherRepoRoot,
        shortKey: 'taskbar',
        env: { CARGO_TARGET_DIR: 'custom-cargo' },
        platform: otherPlatform,
      }),
    ).toBe(otherPathApi.resolve(otherRepoRoot, 'custom-cargo'));

    const fixtureDir = path.join(tempRoot, `stage-missing-${++fixtureSeq}`);
    const resourcesDir = path.join(fixtureDir, 'resources');
    const missingBuiltExe = path.join(fixtureDir, 'missing', 'cindy-updater.exe');
    const destExe = path.join(resourcesDir, 'cindy-updater.exe');

    expect(() =>
      stagePatchedWindowsExecutable({
        builtExe: missingBuiltExe,
        destExe,
        patchExecutable: () => {
          throw new Error('should not be invoked');
        },
      }),
    ).toThrow();
    expect(fs.readdirSync(resourcesDir)).toEqual([]);
  });
});
