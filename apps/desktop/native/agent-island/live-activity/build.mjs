import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const source = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(source, '../../../package.json'));
const MIN_SDK = [27, 3];
const DEPLOYMENT_TARGET = 'arm64-apple-macos27.3';
const MODULE_NAME = 'CindyAgentActivity';
const EXTENSION_NAME = 'CindyAgentActivity';
export const AGENT_ACTIVITY_ADDON_RELATIVE_PATH = 'tools/agent-island/cindy-agent-activity.node';
const ISLAND_HELPER_RELATIVE_PATH = 'tools/agent-island/xdt-macos-agent-island-helper';
const SILENT_ALERT_SOUND = 'cindy-live-activity-silent.caf';

function log(message) {
  console.log(`[agent-activity] ${message}`);
}

export function agentActivityBuildSkipReason(arch = process.arch) {
  if (process.platform !== 'darwin') return 'not macOS';
  if (process.env.CINDY_LIVE_ACTIVITY === '0') return 'CINDY_LIVE_ACTIVITY=0';
  if (arch !== 'arm64' && arch !== 'universal') return `unsupported arch ${arch} (macOS 27 is Apple silicon only)`;
  const probe = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-version'], { encoding: 'utf8' });
  const version = probe.status === 0 ? probe.stdout.trim() : '';
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  if (major < MIN_SDK[0] || (major === MIN_SDK[0] && minor < MIN_SDK[1])) {
    return `macOS SDK ${version || 'unknown'} < ${MIN_SDK.join('.')}`;
  }
  return null;
}

function nodeApiHeaders() {
  const headers = path.join(os.homedir(), 'Library/Caches/node-gyp', process.versions.node, 'include/node');
  if (!fs.existsSync(path.join(headers, 'node_api.h'))) {
    const rebuild = createRequire(require.resolve('@electron/rebuild'));
    execFileSync(process.execPath, [rebuild.resolve('node-gyp/bin/node-gyp.js'), 'install', '--ensure'], {
      stdio: 'inherit',
    });
  }
  return headers;
}

function swiftc(args) {
  execFileSync('xcrun', ['swiftc', '-module-name', MODULE_NAME, '-target', DEPLOYMENT_TARGET, '-O', ...args], {
    stdio: 'inherit',
  });
}

export function buildAgentActivityAddon(output, arch = process.arch) {
  const skip = agentActivityBuildSkipReason(arch);
  if (skip) {
    fs.rmSync(output, { force: true });
    log(`addon skipped: ${skip}`);
    return false;
  }
  const headers = nodeApiHeaders();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-agent-activity-'));
  try {
    const shim = path.join(work, 'addon.o');
    execFileSync(
      'xcrun',
      [
        'clang++', '-std=c++17', '-c', '-arch', 'arm64', '-mmacosx-version-min=27.3',
        '-I', headers, path.join(source, 'addon.mm'), '-o', shim,
      ],
      { stdio: 'inherit' },
    );
    const built = path.join(work, 'cindy-agent-activity.node');
    swiftc([
      '-emit-library',
      path.join(source, 'CindyAgentActivityAttributes.swift'),
      path.join(source, 'CindyAgentActivityController.swift'),
      shim,
      '-Xlinker', '-undefined', '-Xlinker', 'dynamic_lookup',
      '-o', built,
    ]);
    execFileSync('codesign', ['--force', '--sign', '-', built], { stdio: 'inherit' });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(built, output);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  log(`addon -> ${output}`);
  return true;
}

function plistBuddy(plist, command) {
  const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', command, plist], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`[agent-activity] PlistBuddy "${command}" failed: ${result.stderr}`);
  return result.stdout.trim();
}

function plistSet(plist, key, type, value) {
  const set = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist]);
  if (set.status !== 0) plistBuddy(plist, `Add :${key} ${type} ${value}`);
}

function compileMascotAssets(resources, helper) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-agent-activity-assets-'));
  try {
    const mascots = path.join(work, 'mascots');
    execFileSync(helper, ['--export-mascots', mascots], { stdio: 'inherit' });
    const catalog = path.join(work, 'Assets.xcassets');
    fs.mkdirSync(catalog, { recursive: true });
    fs.writeFileSync(path.join(catalog, 'Contents.json'), JSON.stringify({ info: { author: 'xcode', version: 1 } }));
    for (const file of fs.readdirSync(mascots).filter((name) => name.endsWith('.png'))) {
      const set = path.join(catalog, `${path.basename(file, '.png')}.imageset`);
      fs.mkdirSync(set);
      fs.copyFileSync(path.join(mascots, file), path.join(set, file));
      fs.writeFileSync(
        path.join(set, 'Contents.json'),
        JSON.stringify({ images: [{ filename: file, idiom: 'universal' }], info: { author: 'xcode', version: 1 } }),
      );
    }
    fs.mkdirSync(resources, { recursive: true });
    execFileSync(
      'xcrun',
      [
        'actool', '--compile', resources, '--platform', 'macosx', '--minimum-deployment-target', '27.3',
        '--output-format', 'human-readable-text', '--warnings', '--errors', catalog,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function writeSilentAlertSound(resources) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-agent-activity-sound-'));
  try {
    const sampleRate = 8000;
    const samples = sampleRate / 10;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + samples * 2, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples * 2, 40);
    const input = path.join(work, 'silent.wav');
    fs.writeFileSync(input, wav);
    execFileSync('afconvert', ['-f', 'caff', '-d', 'LEI16', input, path.join(resources, SILENT_ALERT_SOUND)], {
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function installAgentActivityExtension(appPath, arch = process.arch) {
  const skip = agentActivityBuildSkipReason(arch);
  if (skip) {
    log(`extension skipped: ${skip}`);
    return false;
  }
  const addon = path.join(appPath, 'Contents/Resources', AGENT_ACTIVITY_ADDON_RELATIVE_PATH);
  if (!fs.existsSync(addon)) {
    log('extension skipped: addon was not packaged');
    return false;
  }
  const helper = path.join(appPath, 'Contents/Resources', ISLAND_HELPER_RELATIVE_PATH);
  if (!fs.existsSync(helper)) throw new Error(`[agent-activity] island helper missing at ${helper}`);
  const appPlist = path.join(appPath, 'Contents/Info.plist');
  const appId = plistBuddy(appPlist, 'Print :CFBundleIdentifier');
  const shortVersion = plistBuddy(appPlist, 'Print :CFBundleShortVersionString');
  const bundleVersion = plistBuddy(appPlist, 'Print :CFBundleVersion');
  const appex = path.join(appPath, 'Contents/PlugIns', `${EXTENSION_NAME}.appex`);
  fs.rmSync(appex, { recursive: true, force: true });
  fs.mkdirSync(path.join(appex, 'Contents/MacOS'), { recursive: true });
  swiftc([
    '-parse-as-library',
    '-application-extension',
    path.join(source, 'CindyAgentActivityAttributes.swift'),
    path.join(source, 'CindyAgentActivityWidget.swift'),
    '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain',
    '-o', path.join(appex, 'Contents/MacOS', EXTENSION_NAME),
  ]);
  compileMascotAssets(path.join(appex, 'Contents/Resources'), helper);
  fs.writeFileSync(
    path.join(appex, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Cindy</string>
  <key>CFBundleExecutable</key><string>${EXTENSION_NAME}</string>
  <key>CFBundleIdentifier</key><string>${appId}.agent-activity</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${EXTENSION_NAME}</string>
  <key>CFBundlePackageType</key><string>XPC!</string>
  <key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>
  <key>CFBundleShortVersionString</key><string>${shortVersion}</string>
  <key>CFBundleVersion</key><string>${bundleVersion}</string>
  <key>LSMinimumSystemVersion</key><string>27.3</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string>
  </dict>
</dict>
</plist>
`,
  );
  execFileSync(
    'codesign',
    ['--force', '--sign', '-', '--entitlements', path.join(source, 'extension.entitlements'), appex],
    { stdio: 'inherit' },
  );
  writeSilentAlertSound(path.join(appPath, 'Contents/Resources'));
  plistSet(appPlist, 'NSSupportsLiveActivities', 'bool', 'true');
  log(`extension -> ${appex} (${appId}.agent-activity)`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = 'addon', target, arch] = process.argv.slice(2);
  if (command === 'addon') {
    buildAgentActivityAddon(
      target || path.join(source, '../../../resources', AGENT_ACTIVITY_ADDON_RELATIVE_PATH),
      arch,
    );
  } else if (command === 'extension' && target) {
    installAgentActivityExtension(target, arch);
  } else {
    console.error('usage: build.mjs addon [output] [arch] | build.mjs extension <App.app> [arch]');
    process.exit(2);
  }
}
