import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeMediaDir = path.join(root, 'native-media');
const outNativeDir = path.join(root, 'dist', 'native');
fs.mkdirSync(outNativeDir, { recursive: true });

const cargoEnv = {
  ...process.env,
  PATH: `${path.join(os.homedir(), '.cargo', 'bin')}${path.delimiter}${process.env.PATH || ''}`,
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
}

console.log(`[remote-daemon] native binaries staged to ${outNativeDir}`);
