import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildNativeMediaCargoPlan,
  resolveCargoExecutable,
  resolveNativeMediaCargoTarget,
} from '../../scripts/build-native-media.mjs';

describe('build-native-media cargo targeting', () => {
  it('resolves explicit Windows targets and leaves non-Windows targets default', () => {
    expect(resolveNativeMediaCargoTarget('win32', 'arm64')).toBe('aarch64-pc-windows-msvc');
    expect(resolveNativeMediaCargoTarget('win32', 'x64')).toBe('x86_64-pc-windows-msvc');
    expect(resolveNativeMediaCargoTarget('darwin', 'arm64')).toBeNull();
    expect(resolveNativeMediaCargoTarget('linux', 'x64')).toBeNull();
    expect(() => resolveNativeMediaCargoTarget('win32', 'ia32')).toThrow(
      'Unsupported Windows native-media architecture',
    );
  });

  it.each([
    ['arm64', 'aarch64-pc-windows-msvc'],
    ['x64', 'x86_64-pc-windows-msvc'],
  ] as const)(
    'passes explicit --target %s and reads target release outputs on Windows',
    (arch, targetTriple) => {
      const nativeMediaDir = path.join('C:\\repo', 'apps', 'remote-daemon', 'native-media');
      const desktopNativeDir = path.join('C:\\repo', 'apps', 'desktop', 'native', 'remote-desktop');
      const plan = buildNativeMediaCargoPlan({
        nativeMediaDir,
        desktopNativeDir,
        platform: 'win32',
        arch,
        hasCargoConfig: true,
      });
      expect(plan.cargoTarget).toBe(targetTriple);
      expect(plan.mediaArgs).toEqual(['build', '--release', '--target', targetTriple]);
      expect(plan.mediaBuiltPath).toBe(
        path.join(nativeMediaDir, 'target', targetTriple, 'release', 'cindy-remote-media.exe'),
      );
      expect(plan.winInputArgs).toEqual([
        'build',
        '--release',
        '--locked',
        '--target',
        targetTriple,
        '--config',
        path.join(desktopNativeDir, '.cargo', 'config.toml'),
        '--manifest-path',
        path.join(desktopNativeDir, 'windows-input', 'Cargo.toml'),
        '--target-dir',
        path.join(nativeMediaDir, 'target', 'windows-input'),
      ]);
      expect(plan.winInputBuiltPath).toBe(
        path.join(
          nativeMediaDir,
          'target',
          'windows-input',
          targetTriple,
          'release',
          'cindy-windows-desktop-input.exe',
        ),
      );
    },
  );

  it('keeps default release layout on non-Windows hosts and resolves cargo.exe on Windows', () => {
    const plan = buildNativeMediaCargoPlan({
      nativeMediaDir: '/repo/apps/remote-daemon/native-media',
      desktopNativeDir: '/repo/apps/desktop/native/remote-desktop',
      platform: 'linux',
      arch: 'arm64',
    });
    expect(plan.cargoTarget).toBeNull();
    expect(plan.mediaArgs).toEqual(['build', '--release']);
    expect(plan.mediaBuiltPath).toBe(
      path.join('/repo/apps/remote-daemon/native-media', 'target', 'release', 'cindy-remote-media'),
    );

    const profileCargo = path.join('C:\\Users\\profile', '.cargo', 'bin', 'cargo.exe');
    expect(
      resolveCargoExecutable(
        'win32',
        'C:\\Users\\home',
        { USERPROFILE: 'C:\\Users\\profile' },
        (candidate) => candidate === profileCargo,
      ),
    ).toBe(profileCargo);
    expect(resolveCargoExecutable('linux', '/home/user', {}, () => true)).toBe('cargo');
  });
});
