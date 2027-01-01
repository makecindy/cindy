import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolveNativeMediaCargoTarget(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'aarch64-apple-darwin';
    if (arch === 'x64') return 'x86_64-apple-darwin';
    throw new Error(`Unsupported macOS native-media architecture: ${arch}`);
  }
  if (platform !== 'win32') return null;
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
  if (arch === 'x64') return 'x86_64-pc-windows-msvc';
  throw new Error(`Unsupported Windows native-media architecture: ${arch}`);
}

export function macNativeMediaTargets(arch, env = process.env) {
  const cpu = arch === 'x64' ? 'x86_64' : arch;
  const deploymentTarget = env.MACOSX_DEPLOYMENT_TARGET || '12.0';
  return {
    cpu,
    deploymentTarget,
    clangTarget: ['-arch', cpu, `-mmacosx-version-min=${deploymentTarget}`],
    swiftTarget: ['-target', `${cpu}-apple-macos${deploymentTarget}`],
  };
}

export function macH264CaptureClangArgs(arch, macSrc, macDest, env = process.env) {
  const { clangTarget } = macNativeMediaTargets(arch, env);
  return [
    'clang',
    ...clangTarget,
    macSrc,
    '-fobjc-arc',
    '-fblocks',
    '-O2',
    '-framework',
    'Foundation',
    '-framework',
    'AppKit',
    '-framework',
    'CoreGraphics',
    '-framework',
    'CoreImage',
    '-framework',
    'ImageIO',
    '-framework',
    'CoreMedia',
    '-framework',
    'CoreVideo',
    '-framework',
    'IOKit',
    '-framework',
    'VideoToolbox',
    '-weak_framework',
    'ScreenCaptureKit',
    '-o',
    macDest,
  ];
}

export function macViewerDisplayClangArgs(arch, src, dest, env = process.env) {
  const { clangTarget } = macNativeMediaTargets(arch, env);
  return [
    'clang',
    ...clangTarget,
    src,
    '-fobjc-arc',
    '-fblocks',
    '-O2',
    '-framework',
    'Foundation',
    '-framework',
    'CoreGraphics',
    '-o',
    dest,
  ];
}

export function resolveCargoExecutable(
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  fileExists = fs.existsSync,
) {
  if (platform === 'win32') {
    const roots = [env.USERPROFILE, homeDir].filter(
      (value, index, array) => Boolean(value) && array.indexOf(value) === index,
    );
    for (const root of roots) {
      const candidate = path.join(root, '.cargo', 'bin', 'cargo.exe');
      if (fileExists(candidate)) return candidate;
    }
  }
  return 'cargo';
}

export function buildNativeMediaCargoPlan({
  nativeMediaDir,
  desktopNativeDir,
  platform = process.platform,
  arch = process.arch,
  hasCargoConfig = false,
}) {
  const cargoTarget = resolveNativeMediaCargoTarget(platform, arch);
  const exe = platform === 'win32' ? 'cindy-remote-media.exe' : 'cindy-remote-media';
  const cargoConfig = path.join(desktopNativeDir, '.cargo', 'config.toml');
  if (platform === 'win32' && !hasCargoConfig) {
    throw new Error(`Missing Windows static runtime cargo config: ${cargoConfig}`);
  }
  const cargoConfigArgs = hasCargoConfig ? ['--config', cargoConfig] : [];
  const mediaArgs = [
    'build',
    '--release',
    '--locked',
    ...(cargoTarget ? ['--target', cargoTarget] : []),
    ...(platform === 'win32' ? cargoConfigArgs : []),
  ];
  const mediaBuiltPath = path.join(
    nativeMediaDir,
    'target',
    ...(cargoTarget ? [cargoTarget] : []),
    'release',
    exe,
  );
  const winInputDir = path.join(desktopNativeDir, 'windows-input');
  const winInputManifest = path.join(winInputDir, 'Cargo.toml');
  const winInputTargetDir = path.join(nativeMediaDir, 'target', 'windows-input');
  const launcherTarget = path.join(nativeMediaDir, 'target', 'windows-launcher');
  const launcher = platform === 'win32' ? {
    args: [
      'build', '--locked', '--release', '--target', cargoTarget,
      '--manifest-path', path.join(path.dirname(nativeMediaDir), 'native-windows', 'Cargo.toml'),
      '--target-dir', launcherTarget, ...cargoConfigArgs,
    ],
    builtPath: path.join(launcherTarget, cargoTarget, 'release', 'cindy-remote-launcher.exe'),
  } : null;
  const winInputArgs = [
    'build',
    '--release',
    '--locked',
    ...(cargoTarget ? ['--target', cargoTarget] : []),
    ...cargoConfigArgs,
    '--manifest-path',
    winInputManifest,
    '--target-dir',
    winInputTargetDir,
  ];
  const winInputBuiltPath = path.join(
    winInputTargetDir,
    ...(cargoTarget ? [cargoTarget] : []),
    'release',
    'cindy-windows-desktop-input.exe',
  );
  return {
    cargoTarget,
    exe,
    mediaArgs,
    mediaBuiltPath,
    launcher,
    winInputDir,
    winInputManifest,
    winInputArgs,
    winInputBuiltPath,
  };
}

export function buildNativeMediaCargoEnv(
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
) {
  const existingPath = env.PATH ?? env.Path ?? '';
  const cargoEnv = {
    ...env,
    ...(platform === 'win32' ? { CARGO_PROFILE_RELEASE_LTO: 'false' } : {}),
    ...(platform === 'darwin'
      ? { MACOSX_DEPLOYMENT_TARGET: env.MACOSX_DEPLOYMENT_TARGET || '12.0' }
      : {}),
  };
  if (platform === 'win32') {
    for (const key of Object.keys(cargoEnv)) {
      if (key !== 'PATH' && key.toLowerCase() === 'path') delete cargoEnv[key];
    }
  }
  const cargoHome = env.CARGO_HOME || path.join(homeDir, '.cargo');
  const cargoBin = path.join(cargoHome, 'bin');
  const searchPaths = platform === 'win32' ? [cargoBin, existingPath] : [existingPath, cargoBin];
  cargoEnv.PATH = searchPaths.filter(Boolean).join(path.delimiter);
  return cargoEnv;
}

const OPENH264_ASSEMBLY_SYMBOLS = {
  openh264_common: 'WelsCPUId',
  openh264_encoder: 'WelsQuant4x4_sse2',
};

export function requiresOpenh264Assembly(platform = process.platform, arch = process.arch) {
  return platform === 'linux' && arch === 'x64';
}

export function openh264BuildDir(cargoMessages) {
  for (const line of cargoMessages.split('\n')) {
    if (!line.startsWith('{')) continue;
    const message = JSON.parse(line);
    if (message.reason === 'build-script-executed' && message.package_id.includes('openh264-sys2'))
      return message.out_dir;
  }
  throw new Error('Cargo did not report the openh264-sys2 build directory');
}

export function hasOpenh264Assembly(buildDir, readFile = fs.readFileSync) {
  return Object.entries(OPENH264_ASSEMBLY_SYMBOLS).every(([library, symbol]) =>
    readFile(path.join(buildDir, `lib${library}.a`)).includes(symbol));
}

export function buildMediaWithAssembly({
  cargoExecutable,
  mediaArgs,
  cwd,
  env,
  run = execFileSync,
  isAccelerated = hasOpenh264Assembly,
}) {
  try {
    run('nasm', ['-v'], { env, stdio: 'ignore' });
  } catch {
    throw new Error('NASM is required to build OpenH264 with x86 assembly (Debian/Ubuntu: sudo apt-get install nasm)');
  }
  const build = () => openh264BuildDir(run(
    cargoExecutable,
    [...mediaArgs, '--message-format=json-render-diagnostics'],
    { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] },
  ));
  if (isAccelerated(build())) return;
  run(cargoExecutable, ['clean', '--release', '-p', 'openh264-sys2'], { cwd, env, stdio: 'inherit' });
  if (!isAccelerated(build())) throw new Error('OpenH264 was built without x86 assembly');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(entry);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(entry);
  }
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = path.resolve(root, '../..');
  const desktopNativeDir = path.join(repoRoot, 'apps', 'desktop', 'native', 'remote-desktop');
  const nativeMediaDir = path.join(root, 'native-media');
  const desktopArch = process.argv.slice(2).find(arg => arg.startsWith('--desktop-arch='))?.split('=')[1];
  const arch = desktopArch ?? process.arch;
  if (desktopArch !== undefined && process.platform !== 'darwin') throw new Error('Expected macOS');
  const cargoTarget = resolveNativeMediaCargoTarget(process.platform, arch);
  const outNativeDir = desktopArch
    ? path.join(root, 'dist', 'native', cargoTarget)
    : path.join(root, 'dist', 'native');
  fs.mkdirSync(outNativeDir, { recursive: true });

  const cargoConfig = path.join(desktopNativeDir, '.cargo', 'config.toml');
  const plan = buildNativeMediaCargoPlan({
    arch,
    nativeMediaDir,
    desktopNativeDir,
    hasCargoConfig: fs.existsSync(cargoConfig),
  });
  const cargoExecutable = resolveCargoExecutable();
  const cargoEnv = buildNativeMediaCargoEnv(process.platform, process.env);

  if (requiresOpenh264Assembly(process.platform, arch)) {
    buildMediaWithAssembly({ cargoExecutable, mediaArgs: plan.mediaArgs, cwd: nativeMediaDir, env: cargoEnv });
  } else {
    execFileSync(cargoExecutable, plan.mediaArgs, {
      cwd: nativeMediaDir,
      env: cargoEnv,
      stdio: 'inherit',
    });
  }

  const dest = path.join(outNativeDir, plan.exe);
  fs.copyFileSync(plan.mediaBuiltPath, dest);
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);

  if (process.platform === 'darwin') {
    const { swiftTarget } = macNativeMediaTargets(arch);
    const macSrc = path.join(root, 'native-macos', 'cindy-macos-h264-capture.m');
    const macDest = path.join(outNativeDir, 'cindy-macos-h264-capture');
    execFileSync(
      'xcrun',
      macH264CaptureClangArgs(arch, macSrc, macDest),
      { stdio: 'inherit' },
    );
    fs.chmodSync(macDest, 0o755);

    const viewerDisplaySrc = path.join(desktopNativeDir, 'macos-viewer-display.m');
    const viewerDisplayDest = path.join(outNativeDir, 'cindy-viewer-display');
    execFileSync(
      'xcrun',
      macViewerDisplayClangArgs(arch, viewerDisplaySrc, viewerDisplayDest),
      { stdio: 'inherit' },
    );
    fs.chmodSync(viewerDisplayDest, 0o755);

    execFileSync('xcrun', ['swiftc', ...swiftTarget, path.join(root, 'native-macos/RemoteDesktopMenu.swift'),
      '-o', path.join(outNativeDir, 'cindy-remote-desktop-menu')], { stdio: 'inherit' });

    const inputBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-daemon-input-build-'));
    try {
      const caller = path.join(
        repoRoot,
        'packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
      );
      const input = path.join(desktopNativeDir, 'macos-input.swift');
      const mainSwift = path.join(inputBuild, 'main.swift');
      const inputDest = path.join(outNativeDir, 'cindy-macos-desktop-input');
      fs.copyFileSync(path.join(root, 'native-macos/RecoveryKey.swift'), mainSwift);
      execFileSync('xcrun', ['swiftc', ...swiftTarget, '-D', 'DESKTOP_INPUT_REMOTE_DAEMON', caller, mainSwift,
        '-o', path.join(outNativeDir, 'cindy-recovery-key')], { stdio: 'inherit' });
      fs.writeFileSync(
        mainSwift,
        [caller, input].map((file) => fs.readFileSync(file, 'utf8')).join('\n'),
      );
      execFileSync(
        'xcrun',
        [
          'swiftc',
          ...swiftTarget,
          '-D', 'DESKTOP_INPUT_REMOTE_DAEMON',
          mainSwift,
          '-Xlinker',
          '-sectcreate',
          '-Xlinker',
          '__TEXT',
          '-Xlinker',
          '__info_plist',
          '-Xlinker',
          path.join(desktopNativeDir, 'macos-input-Info.plist'),
          '-o',
          inputDest,
        ],
        { stdio: 'inherit' },
      );
      fs.chmodSync(inputDest, 0o755);
    } finally {
      fs.rmSync(inputBuild, { recursive: true, force: true });
    }
  }

  if (plan.launcher) {
    execFileSync(cargoExecutable, plan.launcher.args, { cwd: root, env: cargoEnv, stdio: 'inherit' });
    fs.copyFileSync(plan.launcher.builtPath, path.join(outNativeDir, path.basename(plan.launcher.builtPath)));
  }

  if (process.platform === 'win32' && fs.existsSync(plan.winInputManifest)) {
    execFileSync(cargoExecutable, plan.winInputArgs, {
      cwd: plan.winInputDir,
      env: cargoEnv,
      stdio: 'inherit',
    });
    fs.copyFileSync(plan.winInputBuiltPath, path.join(outNativeDir, 'cindy-windows-desktop-input.exe'));
  }

  if (process.platform === 'linux') {
    const linuxBuildDir = path.join(nativeMediaDir, 'target', 'linux-helpers');
    const captureBuildScript = path.join(desktopNativeDir, 'linux-capture', 'build.mjs');
    if (fs.existsSync(captureBuildScript)) {
      const captureStage = path.join(linuxBuildDir, 'capture');
      execFileSync(process.execPath, [captureBuildScript, captureStage], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
      for (const name of ['cindy-linux-desktop-capture', 'cindy-linux-gnome-capture']) {
        const builtBin = path.join(captureStage, name);
        if (fs.existsSync(builtBin)) {
          const stagedBin = path.join(outNativeDir, name);
          fs.copyFileSync(builtBin, stagedBin);
          fs.chmodSync(stagedBin, 0o755);
        }
      }
    }

    const inputBuildScript = path.join(desktopNativeDir, 'linux-input', 'build.mjs');
    if (fs.existsSync(inputBuildScript)) {
      const inputStage = path.join(linuxBuildDir, 'input');
      execFileSync(process.execPath, [inputBuildScript, inputStage], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
      const builtInput = path.join(inputStage, 'cindy-linux-desktop-input');
      if (fs.existsSync(builtInput)) {
        const stagedInput = path.join(outNativeDir, 'cindy-linux-desktop-input');
        fs.copyFileSync(builtInput, stagedInput);
        fs.chmodSync(stagedInput, 0o755);
      }
    }
  }

  console.log(`[remote-daemon] native binaries staged to ${outNativeDir}`);
}

if (isMainModule()) {
  main();
}
