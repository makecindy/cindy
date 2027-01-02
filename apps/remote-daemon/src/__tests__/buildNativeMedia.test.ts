import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { desktopDaemonTarget, macDaemonNode } from '../../scripts/desktop-target.mjs';
import {
  buildMediaWithAssembly,
  buildNativeMediaCargoEnv,
  buildNativeMediaCargoPlan,
  hasOpenh264Assembly,
  macH264CaptureClangArgs,
  macNativeMediaTargets,
  macViewerDisplayClangArgs,
  openh264BuildDir,
  requiresOpenh264Assembly,
  resolveCargoExecutable,
  resolveNativeMediaCargoTarget,
} from '../../scripts/build-native-media.mjs';

describe('build-native-media cargo targeting', () => {
  it('targets macOS 12 by default for both Swift and clang architectures and honors deployment overrides', () => {
    expect(macNativeMediaTargets('arm64', {}).swiftTarget).toEqual(['-target', 'arm64-apple-macos12.0']);
    expect(macNativeMediaTargets('x64', {}).swiftTarget).toEqual(['-target', 'x86_64-apple-macos12.0']);
    expect(macNativeMediaTargets('x64', { MACOSX_DEPLOYMENT_TARGET: '13.3' }).swiftTarget)
      .toEqual(['-target', 'x86_64-apple-macos13.3']);

    expect(macNativeMediaTargets('arm64', {}).clangTarget).toEqual(['-arch', 'arm64', '-mmacosx-version-min=12.0']);
    expect(macNativeMediaTargets('x64', {}).clangTarget).toEqual(['-arch', 'x86_64', '-mmacosx-version-min=12.0']);
    expect(macNativeMediaTargets('x64', { MACOSX_DEPLOYMENT_TARGET: '13.3' }).clangTarget)
      .toEqual(['-arch', 'x86_64', '-mmacosx-version-min=13.3']);

    const defaultArgs = macH264CaptureClangArgs('arm64', '/src/capture.m', '/out/capture', {});
    expect(defaultArgs.slice(0, 5)).toEqual([
      'clang', '-arch', 'arm64', '-mmacosx-version-min=12.0', '/src/capture.m',
    ]);
    expect(defaultArgs.slice(-2)).toEqual(['-o', '/out/capture']);

    const overrideArgs = macH264CaptureClangArgs(
      'x64',
      '/src/capture.m',
      '/out/capture',
      { MACOSX_DEPLOYMENT_TARGET: '13.3' },
    );
    expect(overrideArgs.slice(0, 5)).toEqual([
      'clang', '-arch', 'x86_64', '-mmacosx-version-min=13.3', '/src/capture.m',
    ]);

    const viewerArgs = macViewerDisplayClangArgs('arm64', '/src/viewer.m', '/out/viewer', {});
    expect(viewerArgs.slice(0, 5)).toEqual([
      'clang', '-arch', 'arm64', '-mmacosx-version-min=12.0', '/src/viewer.m',
    ]);
    expect(viewerArgs).toContain('CoreGraphics');
    expect(viewerArgs.slice(-2)).toEqual(['-o', '/out/viewer']);

    expect(buildNativeMediaCargoEnv('darwin', { PATH: '/usr/bin' }, '/Users/dev').MACOSX_DEPLOYMENT_TARGET)
      .toBe('12.0');
    expect(
      buildNativeMediaCargoEnv('darwin', { PATH: '/usr/bin', MACOSX_DEPLOYMENT_TARGET: '13.3' }, '/Users/dev')
        .MACOSX_DEPLOYMENT_TARGET,
    ).toBe('13.3');
  });

  it('isolates Darwin releases by target and bundle while sharing the desktop version', () => {
    const root = path.resolve('daemon');
    const targets = new Set();
    for (const bundle of ['com.xd.cindy.remote-daemon', 'com.xd.cindycn.remote-daemon']) {
      for (const arch of ['x64', 'arm64'] as const) {
        const release = desktopDaemonTarget(root, 'darwin', arch, bundle);
        expect(release.args).toEqual([`--desktop-arch=${arch}`]);
        targets.add(path.join(release.releaseBase, '0.1.183'));
        const plan = buildNativeMediaCargoPlan({
          nativeMediaDir: root, desktopNativeDir: root, platform: 'darwin', arch,
        });
        const triple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
        expect(plan.mediaArgs).toEqual(['build', '--release', '--locked', '--target', triple]);
        expect(plan.mediaBuiltPath).toBe(path.join(root, 'target', triple, 'release', 'cindy-remote-media'));
      }
    }
    expect(targets.size).toBe(4);
    expect(() => desktopDaemonTarget(root, 'darwin', 'x64', '..')).toThrow('Invalid Darwin bundle ID');
  });

  it('rejects a missing, wrong-architecture or wrong-version Node for a cross-built launcher', () => {
    const arch = process.arch === 'arm64' ? 'x64' : 'arm64';
    const node = path.resolve('target node');
    const env = { [`CINDY_REMOTE_DAEMON_${arch.toUpperCase()}_NODE`]: node };
    expect(macDaemonNode(process.arch)).toBe(process.execPath);
    expect(() => macDaemonNode(arch, {})).toThrow('absolute Node path');
    expect(() => macDaemonNode(arch, env, () => `darwin:${process.arch}:${process.version}`)).toThrow('Wrong');
    expect(() => macDaemonNode(arch, env, () => `darwin:${arch}:v0`)).toThrow('Wrong');
    expect(macDaemonNode(arch, env, () => `darwin:${arch}:${process.version}`)).toBe(node);
    expect(() => desktopDaemonTarget('.', 'win32', arch, 'app')).toThrow('Cross builds');
  });

  it('resolves explicit Windows and macOS targets and leaves Linux native', () => {
    expect(resolveNativeMediaCargoTarget('win32', 'arm64')).toBe('aarch64-pc-windows-msvc');
    expect(resolveNativeMediaCargoTarget('win32', 'x64')).toBe('x86_64-pc-windows-msvc');
    expect(resolveNativeMediaCargoTarget('darwin', 'arm64')).toBe('aarch64-apple-darwin');
    expect(resolveNativeMediaCargoTarget('darwin', 'x64')).toBe('x86_64-apple-darwin');
    expect(() => resolveNativeMediaCargoTarget('darwin', 'ia32')).toThrow('Unsupported macOS');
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
      expect(plan.mediaArgs).toEqual([
        'build', '--release', '--locked', '--target', targetTriple,
        '--config', path.join(desktopNativeDir, '.cargo', 'config.toml'),
      ]);
      expect(plan.mediaBuiltPath).toBe(
        path.join(nativeMediaDir, 'target', targetTriple, 'release', 'cindy-remote-media.exe'),
      );
      const launcherDir = path.join(nativeMediaDir, 'target', 'windows-launcher');
      expect(plan.launcher).toEqual({
        args: [
          'build', '--locked', '--release', '--target', targetTriple,
          '--manifest-path', path.join(path.dirname(nativeMediaDir), 'native-windows', 'Cargo.toml'),
          '--target-dir', launcherDir, '--config', path.join(desktopNativeDir, '.cargo', 'config.toml'),
        ],
        builtPath: path.join(launcherDir, targetTriple, 'release', 'cindy-remote-launcher.exe'),
      });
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

  it('requires the shared static runtime config only for Windows releases', () => {
    const directories = { nativeMediaDir: 'native-media', desktopNativeDir: 'remote-desktop', arch: 'x64' } as const;
    expect(() => buildNativeMediaCargoPlan({ ...directories, platform: 'win32', hasCargoConfig: false }))
      .toThrow('Missing Windows static runtime cargo config');
    for (const platform of ['darwin', 'linux'] as const) {
      const plan = buildNativeMediaCargoPlan({ ...directories, platform, hasCargoConfig: true });
      expect(plan.mediaArgs).not.toContain('--config');
    }
  });

  it('keeps default release layout on Linux and resolves cargo.exe on Windows', () => {
    const plan = buildNativeMediaCargoPlan({
      nativeMediaDir: '/repo/apps/remote-daemon/native-media',
      desktopNativeDir: '/repo/apps/desktop/native/remote-desktop',
      platform: 'linux',
      arch: 'arm64',
    });
    expect(plan.cargoTarget).toBeNull();
    expect(plan.mediaArgs).toEqual(['build', '--release', '--locked']);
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

describe('OpenH264 x86 assembly', () => {
  const buildScript = (name: string, outDir: string) =>
    JSON.stringify({ reason: 'build-script-executed', package_id: `registry+index#${name}@0.9.10`, out_dir: outDir });
  const cargoOutput = [
    JSON.stringify({ reason: 'compiler-artifact', package_id: 'registry+index#openh264-sys2@0.9.10' }),
    buildScript('serde', '/target/serde/out'),
    buildScript('openh264-sys2', '/target/openh264/out'),
    '',
  ].join('\n');

  const build = (accelerated: boolean[], missing?: string) => {
    const calls: string[][] = [];
    const run = (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (command === missing) throw new Error('ENOENT');
      return cargoOutput;
    };
    const start = () => buildMediaWithAssembly({
      cargoExecutable: 'cargo',
      mediaArgs: ['build', '--release', '--locked'],
      cwd: '/repo/native-media',
      env: {},
      run: run as never,
      isAccelerated: (dir: string) => {
        expect(dir).toBe('/target/openh264/out');
        return accelerated.shift()!;
      },
    });
    return { calls, start };
  };
  const compile = ['cargo', 'build', '--release', '--locked', '--message-format=json-render-diagnostics'];
  const clean = ['cargo', 'clean', '--release', '-p', 'openh264-sys2'];

  it('is required only where the software encoder is the only encoder and needs NASM', () => {
    expect(requiresOpenh264Assembly('linux', 'x64')).toBe(true);
    expect(requiresOpenh264Assembly('linux', 'arm64')).toBe(false);
    expect(requiresOpenh264Assembly('win32', 'x64')).toBe(false);
    expect(requiresOpenh264Assembly('darwin', 'x64')).toBe(false);
  });

  it('stops before compiling when NASM is missing', () => {
    const { calls, start } = build([], 'nasm');
    expect(start).toThrow('NASM is required');
    expect(calls).toEqual([['nasm', '-v']]);
  });

  it('keeps an accelerated build and rebuilds a cached one that lacks assembly', () => {
    const fresh = build([true]);
    fresh.start();
    expect(fresh.calls).toEqual([['nasm', '-v'], compile]);

    const stale = build([false, true]);
    stale.start();
    expect(stale.calls).toEqual([['nasm', '-v'], compile, clean, compile]);
  });

  it('refuses to ship an encoder that still lacks assembly after a clean rebuild', () => {
    const { calls, start } = build([false, false]);
    expect(start).toThrow('without x86 assembly');
    expect(calls).toHaveLength(4);
  });

  it('checks both the shared and the encoder library', () => {
    const libraries = (common: string, encoder: string) => (file: string) =>
      Buffer.from(file === path.join('/out', 'libopenh264_common.a') ? common : encoder);
    const check = (common: string, encoder: string) =>
      hasOpenh264Assembly('/out', libraries(common, encoder) as never);
    expect(check('WelsCPUId', 'WelsQuant4x4_sse2')).toBe(true);
    expect(check('WelsCPUFeatureDetect', 'WelsQuant4x4_sse2')).toBe(false);
    expect(check('WelsCPUId', 'WelsQuant4x4_c')).toBe(false);
    expect(() => openh264BuildDir(buildScript('serde', '/target/serde/out'))).toThrow('did not report');
  });
});
