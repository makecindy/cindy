import { computeDirSha256Sync } from './release-digest.mjs';
import { desktopDaemonTarget, macDaemonNode } from './desktop-target.mjs';
import { resolveNativeMediaCargoTarget } from './build-native-media.mjs';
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

async function buildMacLauncherBinary(destBinary) {
  const { inject } = await import('postject');
  const esbuild = await import('esbuild');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-daemon-sea-'));
  try {
    const main = path.join(scratch, 'main.cjs');
    const output = path.join(scratch, 'daemon.blob');
    const config = path.join(scratch, 'sea.json');
    await esbuild.build({
      entryPoints: [path.join(root, 'src/cli.ts')], outfile: main,
      bundle: true, platform: 'node', target: 'node22', format: 'cjs',
      define: { 'import.meta.url': 'daemonModuleUrl' },
      banner: { js: `const daemonModuleUrl = require('node:url').pathToFileURL(process.execPath).href;` },
    });
    fs.writeFileSync(config, JSON.stringify({
      main, output, disableExperimentalSEAWarning: true, execArgvExtension: 'none',
    }));
    execFileSync(runtimeNode, ['--experimental-sea-config', config], { stdio: 'inherit' });
    fs.copyFileSync(runtimeNode, destBinary);
    fs.chmodSync(destBinary, 0o755);
    execFileSync('/usr/bin/codesign', ['--remove-signature', destBinary]);
    await inject(destBinary, 'NODE_SEA_BLOB', fs.readFileSync(output), {
      sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
      machoSegmentName: 'NODE_SEA',
    });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', destBinary]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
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
const desktopArch = parseFlag(argv, '--desktop-arch');
if (desktopArch !== undefined && process.platform !== 'darwin') throw new Error('Expected macOS');
const arch = desktopArch ?? process.arch;
const target = desktopArch === undefined ? null : desktopDaemonTarget(root, process.platform, arch, bundleId);
const runtimeNode = target ? macDaemonNode(arch) : process.execPath;

execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], {
  cwd: root,
  stdio: 'inherit',
});

if (!skipNative) {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-native-media.mjs'), ...(target?.args ?? [])], {
    cwd: root,
    stdio: 'inherit',
  });
}

const nativeSrcDir = target
  ? path.join(root, 'dist', 'native', resolveNativeMediaCargoTarget('darwin', arch))
  : path.join(root, 'dist', 'native');
const platformSpec = {
  darwin: {
    required: ['cindy-remote-media', 'cindy-macos-h264-capture', 'cindy-macos-desktop-input', 'cindy-recovery-key', 'cindy-remote-desktop-menu', 'cindy-viewer-display'],
    optional: ['cindy-macos-remote-credentials'],
  },
  win32: {
    required: ['cindy-remote-media.exe', 'cindy-windows-desktop-input.exe', 'cindy-remote-launcher.exe'],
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

const releaseBase = target?.releaseBase ?? path.join(root, 'dist', 'release');
const releaseDir = path.join(releaseBase, version);
fs.rmSync(releaseDir, { recursive: true, force: true });
fs.mkdirSync(path.join(releaseDir, 'native'), { recursive: true });
const wasm = path.resolve(root, '../../packages/agent-net-core/prebuilt/core.wasm');
fs.copyFileSync(wasm, path.join(releaseDir, 'core.wasm'));
const runtime = path.join(releaseDir, 'native', process.platform === 'win32' ? 'node.exe' : 'node');
if (process.versions.electron || Number(process.versions.node.split('.')[0]) < 22) throw new Error('REMOTE_DAEMON_NODE_REQUIRED');
fs.copyFileSync(runtimeNode, runtime);
if (process.platform !== 'win32') fs.chmodSync(runtime, 0o755);
fs.copyFileSync(path.join(root, 'dist', 'daemon.mjs'), path.join(releaseDir, 'daemon.mjs'));
fs.writeFileSync(
  path.join(releaseDir, 'version.json'),
  `${JSON.stringify({ version, platform: process.platform, arch }, null, 2)}\n`,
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
  <string>CindyRemoteDaemon</string>
  <key>CFBundleDisplayName</key>
  <string>CindyRemoteDaemon</string>
  <key>CFBundleIconFile</key>
  <string>RemoteDesktop.icns</string>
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
  <string>Cindy Remote Desktop captures your screen to keep remote desktop sessions connected even while Cindy updates.</string>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plist, 'utf8');

  const resources = path.join(contentsDir, 'Resources');
  const names = { en: 'Cindy Remote Desktop', 'zh-Hans': 'Cindy 远程桌面', 'zh-Hant': 'Cindy 遠端桌面' };
  for (const [locale, name] of Object.entries(names)) {
    const directory = path.join(resources, locale + '.lproj');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'InfoPlist.strings'),
      `"CFBundleDisplayName" = "${name}";\n"CFBundleName" = "${name}";\n`);
  }
  const iconSet = path.join(resources, 'RemoteDesktop.iconset');
  execFileSync('xcrun', ['swift', path.join(root, 'native-macos/PermissionIcon.swift'),
    path.join(root, '../desktop/resources/icon.icns'), iconSet], { stdio: 'inherit' });
  execFileSync('iconutil', ['-c', 'icns', iconSet], { stdio: 'inherit' });
  fs.rmSync(iconSet, { recursive: true });

  fs.copyFileSync(wasm, path.join(contentsDir, 'Resources', 'core.wasm'));
  const launcherDest = path.join(macOsDir, 'CindyRemoteDaemon');
  await buildMacLauncherBinary(launcherDest);
  if (target) {
    const nativeDir = path.dirname(runtime);
    const nativeBinaries = fs.readdirSync(nativeDir).map(name => path.join(nativeDir, name));
    for (const binary of [launcherDest, ...nativeBinaries]) {
      execFileSync('xcrun', ['lipo', binary, '-verify_arch', arch === 'x64' ? 'x86_64' : 'arm64']);
    }
  }
  macBundleExecutable = path.relative(releaseDir, launcherDest);

  for (const toolName of [...platformSpec.required, ...platformSpec.optional]) {
    const src = path.join(releaseDir, 'native', toolName);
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
    for (const binary of [runtime, appDir]) {
      execFileSync('/usr/bin/codesign', [
        '--force', '--options', 'runtime', '--entitlements', path.join(root, 'native-macos/daemon.entitlements.plist'),
        '--sign', signIdentity, binary,
      ], { stdio: 'inherit' });
    }
  }
}

const { sha256, fileCount } = computeDirSha256Sync(releaseDir);
const manifest = {
  version,
  platform: process.platform,
  arch,
  bundleId: process.platform === 'darwin' ? bundleId : null,
  macBundleExecutable,
  sha256,
  fileCount,
  builtAt: new Date().toISOString(),
};
const manifestPath = path.join(releaseBase, `${version}.manifest.json`);
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

console.log(JSON.stringify({ ok: true, releaseDir, manifestPath, ...manifest }));
