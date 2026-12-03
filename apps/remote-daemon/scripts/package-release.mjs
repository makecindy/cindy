/**
 * Packages a self-contained, SHA-256-verified release payload of `@cindy/remote-daemon`
 * into `dist/release/<version>/` + sibling `dist/release/<version>.manifest.json`.
 *
 * On macOS (`darwin`), also builds an independent native Mach-O `CindyRemoteDaemon.app`
 * wrapper bundle with `LSUIElement=true` and `Contents/Resources/tools/remote-desktop/`
 * layout matching `DesktopNativeCaller.swift` so Screen Recording, Accessibility, and
 * `cindy-macos-remote-credentials` bind to the independent daemon's own signed identity
 * instead of `Cindy.app`.
 *
 * Usage:
 *   node scripts/package-release.mjs [--version <semver>] [--bundle-id <id>] [--sign <identity>] [--skip-native]
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function parseFlag(argv, name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function computeDirSha256Sync(dirPath) {
  const absRoot = path.resolve(dirPath);
  const files = [];
  function walk(cur) {
    const dirents = fs.readdirSync(cur, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const full = path.join(cur, d.name);
      if (d.isSymbolicLink()) throw new Error(`SYMLINK_IN_RELEASE: ${full}`);
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) files.push(full);
    }
  }
  walk(absRoot);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const rel = path.relative(absRoot, file).split(path.sep).join('/');
    hash.update(`F:${rel}\0`);
    const bytes = fs.readFileSync(file);
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\n');
  }
  return { sha256: hash.digest('hex'), fileCount: files.length };
}

function buildMacLauncherBinary(destBinary) {
  const launcherSrc = `
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/*
 * Native Mach-O trampoline for CindyRemoteDaemon.app.
 * Gives macOS TCC (Screen Recording / Accessibility) and DesktopNativeCaller
 * a real signed bundle executable independent from Cindy.app.
 */
int main(int argc, char *argv[]) {
  char exePath[PATH_MAX];
  uint32_t size = sizeof(exePath);
  if (_NSGetExecutablePath(exePath, &size) != 0) {
    fprintf(stderr, "cindy-remote-daemon-launcher: failed to locate executable\\n");
    return 70;
  }
  char resolved[PATH_MAX];
  if (!realpath(exePath, resolved)) {
    strncpy(resolved, exePath, sizeof(resolved) - 1);
    resolved[sizeof(resolved) - 1] = '\\0';
  }
  /* <releaseDir>/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon -> <releaseDir>/daemon.mjs */
  char dirBuf[PATH_MAX];
  strncpy(dirBuf, resolved, sizeof(dirBuf) - 1);
  dirBuf[sizeof(dirBuf) - 1] = '\\0';
  char *d1 = dirname(dirBuf); /* .../Contents/MacOS */
  char *d2 = dirname(d1);     /* .../Contents */
  char *d3 = dirname(d2);     /* .../CindyRemoteDaemon.app */
  char *releaseDir = dirname(d3);

  char entryPath[PATH_MAX];
  snprintf(entryPath, sizeof(entryPath), "%s/daemon.mjs", releaseDir);

  const char *nodeBin = getenv("CINDY_REMOTE_DAEMON_NODE");
  if (!nodeBin || !nodeBin[0]) {
    nodeBin = "/usr/local/bin/node";
    if (access(nodeBin, X_OK) != 0) nodeBin = "/opt/homebrew/bin/node";
    if (access(nodeBin, X_OK) != 0) nodeBin = "node";
  }

  char **childArgv = (char **)calloc((size_t)(argc + 3), sizeof(char *));
  if (!childArgv) return 71;
  childArgv[0] = (char *)nodeBin;
  childArgv[1] = entryPath;
  for (int i = 1; i < argc; i++) {
    childArgv[i + 1] = argv[i];
  }
  if (argc <= 1) {
    childArgv[2] = (char *)"start";
    childArgv[3] = NULL;
  } else {
    childArgv[argc + 1] = NULL;
  }

  execvp(nodeBin, childArgv);
  perror("cindy-remote-daemon-launcher: execvp failed");
  return 127;
}
`;
  const tmpFile = path.join(os.tmpdir(), `cindy-rd-launcher-${process.pid}.c`);
  fs.writeFileSync(tmpFile, launcherSrc, 'utf8');
  try {
    execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Wextra', tmpFile, '-o', destBinary], {
      stdio: 'inherit',
    });
    fs.chmodSync(destBinary, 0o755);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function assertSafeVersion(ver) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ver) ||
    ver.includes('..') ||
    ver.endsWith('.') ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(ver)
  ) {
    throw new Error(`INVALID_RELEASE_VERSION: ${ver}`);
  }
}

const argv = process.argv.slice(2);
const version = parseFlag(argv, '--version') ?? pkg.version;
assertSafeVersion(version);
const bundleId = parseFlag(argv, '--bundle-id') ?? 'com.xd.cindy.remote-daemon';
if (!/^[A-Za-z0-9.-]+$/.test(bundleId)) {
  throw new Error(`INVALID_BUNDLE_ID: ${bundleId}`);
}
const signIdentity = parseFlag(argv, '--sign');
const skipNative = argv.includes('--skip-native');

// 1. Ensure standalone daemon.mjs bundle is fresh.
execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], {
  cwd: root,
  stdio: 'inherit',
});

// 2. Ensure native binaries are built unless explicitly skipped.
if (!skipNative) {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-native-media.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
}

const nativeSrcDir = path.join(root, 'dist', 'native');
const platformSpec = {
  darwin: {
    required: ['cindy-remote-media', 'cindy-macos-h264-capture'],
    optional: ['cindy-macos-desktop-input', 'cindy-macos-remote-credentials'],
  },
  win32: {
    // Windows native capture + display enumeration are built directly into cindy-remote-media.exe.
    required: ['cindy-remote-media.exe', 'cindy-windows-desktop-input.exe'],
    optional: ['cindy-windows-desktop-host.exe'],
  },
  linux: {
    required: ['cindy-remote-media', 'cindy-linux-desktop-capture'],
    optional: ['cindy-linux-gnome-capture', 'cindy-linux-desktop-input'],
  },
}[process.platform];
if (!platformSpec) throw new Error('REMOTE_DAEMON_RELEASE_PLATFORM_UNSUPPORTED');
for (const name of platformSpec.required) {
  const stat = fs.lstatSync(path.join(nativeSrcDir, name), { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) throw new Error('REMOTE_DAEMON_RELEASE_FILE_INVALID: ' + name);
}

const releaseBase = path.join(root, 'dist', 'release');
const releaseDir = path.join(releaseBase, version);
fs.rmSync(releaseDir, { recursive: true, force: true });
fs.mkdirSync(path.join(releaseDir, 'native'), { recursive: true });
fs.copyFileSync(path.join(root, 'dist', 'daemon.mjs'), path.join(releaseDir, 'daemon.mjs'));
fs.writeFileSync(
  path.join(releaseDir, 'version.json'),
  `${JSON.stringify({ version, platform: process.platform, arch: process.arch }, null, 2)}\n`,
  'utf8',
);
for (const name of [...platformSpec.required, ...platformSpec.optional]) {
  const src = path.join(nativeSrcDir, name);
  if (!platformSpec.required.includes(name) && !fs.existsSync(src)) continue;
  const dest = path.join(releaseDir, 'native', name);
  fs.copyFileSync(src, dest);
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
}

let macBundleExecutable = null;
if (process.platform === 'darwin') {
  // Build independent CindyRemoteDaemon.app bundle with DesktopNativeCaller-compatible layout!
  const appDir = path.join(releaseDir, 'CindyRemoteDaemon.app');
  const contentsDir = path.join(appDir, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const toolsDir = path.join(contentsDir, 'Resources', 'tools', 'remote-desktop');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(toolsDir, { recursive: true });

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>CindyRemoteDaemon</string>
  <key>CFBundleIdentifier</key>
  <string>${xmlEscape(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Cindy Remote Daemon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xmlEscape(version)}</string>
  <key>CFBundleVersion</key>
  <string>${xmlEscape(version)}</string>
  <key>LSBackgroundOnly</key>
  <false/>
  <key>LSUIElement</key>
  <true/>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Cindy Remote Daemon captures your screen to keep remote desktop sessions connected even while Cindy updates.</string>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plist, 'utf8');

  const launcherDest = path.join(macOsDir, 'CindyRemoteDaemon');
  buildMacLauncherBinary(launcherDest);
  macBundleExecutable = path.relative(releaseDir, launcherDest);

  // Mirror native helpers into Contents/Resources/tools/remote-desktop/ so
  // DesktopNativeCaller.swift's SecCodeValidateFileResource seals them cleanly.
  for (const toolName of [
    'cindy-remote-media',
    'cindy-macos-h264-capture',
    'cindy-macos-desktop-input',
    'cindy-macos-remote-credentials',
  ]) {
    const src = path.join(nativeSrcDir, toolName);
    if (fs.existsSync(src)) {
      const dst = path.join(toolsDir, toolName);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o755);
      if (signIdentity) {
        execFileSync(
          '/usr/bin/codesign',
          ['--force', '--options', 'runtime', '--sign', signIdentity, dst],
          { stdio: 'inherit' },
        );
      }
    }
  }

  if (signIdentity) {
    execFileSync(
      '/usr/bin/codesign',
      ['--force', '--options', 'runtime', '--sign', signIdentity, appDir],
      { stdio: 'inherit' },
    );
  }
}

const { sha256, fileCount } = computeDirSha256Sync(releaseDir);
const manifest = {
  version,
  platform: process.platform,
  arch: process.arch,
  bundleId: process.platform === 'darwin' ? bundleId : null,
  macBundleExecutable,
  sha256,
  fileCount,
  builtAt: new Date().toISOString(),
};
const manifestPath = path.join(releaseBase, `${version}.manifest.json`);
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

console.log(JSON.stringify({ ok: true, releaseDir, manifestPath, ...manifest }));
