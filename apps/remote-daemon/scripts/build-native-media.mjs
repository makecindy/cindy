import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '../..');
const desktopNativeDir = path.join(repoRoot, 'apps', 'desktop', 'native', 'remote-desktop');
const nativeMediaDir = path.join(root, 'native-media');
const outNativeDir = path.join(root, 'dist', 'native');
fs.mkdirSync(outNativeDir, { recursive: true });

const cargoEnv = {
  ...process.env,
  PATH: `${path.join(os.homedir(), '.cargo', 'bin')}${path.delimiter}${process.env.PATH || ''}`,
  // Avoid MSVC link.exe LNK1000 / linker-plugin-lto crashes under thin LTO on Windows x64.
  ...(process.platform === 'win32' ? { CARGO_PROFILE_RELEASE_LTO: 'false' } : {}),
};

execFileSync('cargo', ['build', '--release'], {
  cwd: nativeMediaDir,
  env: cargoEnv,
  stdio: 'inherit',
});

const exe = process.platform === 'win32' ? 'cindy-remote-media.exe' : 'cindy-remote-media';
const built = path.join(nativeMediaDir, 'target', 'release', exe);
const dest = path.join(outNativeDir, exe);
fs.copyFileSync(built, dest);
if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);

if (process.platform === 'darwin') {
  const macSrc = path.join(root, 'native-macos', 'cindy-macos-h264-capture.m');
  const macDest = path.join(outNativeDir, 'cindy-macos-h264-capture');
  execFileSync(
    'xcrun',
    [
      'clang',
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
    ],
    { stdio: 'inherit' },
  );
  fs.chmodSync(macDest, 0o755);

  const inputBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-daemon-input-build-'));
  try {
    const caller = path.join(
      repoRoot,
      'packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
    );
    const input = path.join(desktopNativeDir, 'macos-input.swift');
    const main = path.join(inputBuild, 'main.swift');
    const inputDest = path.join(outNativeDir, 'cindy-macos-desktop-input');
    fs.writeFileSync(main, [caller, input].map((file) => fs.readFileSync(file, 'utf8')).join('\n'));
    execFileSync('xcrun', [
      'swiftc',
      main,
      '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
      '-Xlinker', path.join(desktopNativeDir, 'macos-input-Info.plist'),
      '-o', inputDest,
    ], { stdio: 'inherit' });
    fs.chmodSync(inputDest, 0o755);
  } finally {
    fs.rmSync(inputBuild, { recursive: true, force: true });
  }
}

if (process.platform === 'win32') {
  const winInputDir = path.join(desktopNativeDir, 'windows-input');
  const winInputManifest = path.join(winInputDir, 'Cargo.toml');
  if (fs.existsSync(winInputManifest)) {
    const winInputTarget = path.join(nativeMediaDir, 'target', 'windows-input');
    const cargoConfig = path.join(desktopNativeDir, '.cargo', 'config.toml');
    const cargoArgs = [
      'build',
      '--release',
      '--locked',
      ...(fs.existsSync(cargoConfig) ? ['--config', cargoConfig] : []),
      '--manifest-path',
      winInputManifest,
      '--target-dir',
      winInputTarget,
    ];
    execFileSync('cargo', cargoArgs, {
      cwd: winInputDir,
      env: cargoEnv,
      stdio: 'inherit',
    });
    const winInputBuilt = path.join(winInputTarget, 'release', 'cindy-windows-desktop-input.exe');
    fs.copyFileSync(winInputBuilt, path.join(outNativeDir, 'cindy-windows-desktop-input.exe'));
  }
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
