import { execSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rebuild as electronRebuild } from '@electron/rebuild';
import { MakerZIP } from '@electron-forge/maker-zip';
import { PersonalNativeLaunchPlugin } from './forge-personal-launch';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { serializeCiVitePackaging } from './scripts/ci/forge-ci-vite';
import { rebuildOrRestoreBetterSqlite3 } from './scripts/ci/better-sqlite3-rebuild-cache';
import {
  resolveWindowsCargoExecutable,
  resolveWindowsCargoTargetDir,
  stagePatchedWindowsExecutable,
} from './scripts/ci/windows-cargo-target';
import type { ForgeArch, ForgeConfig, ForgePlatform } from '@electron-forge/shared-types';
import { CindyMakerDeb, linuxDebRecommends, linuxDesktopMimeTypes, stageLinuxBuildInfo } from './forge-linux';
import {
  BRAND_IDENTITY,
  allDeepLinkSchemes,
  brandAppId,
  brandBundleIdPrefix,
  brandExecutableName,
  resolveCindyRegion,
} from '@cindy/maker-shared/brand-identity';
import { preparePackagedNodePty } from './forge-node-pty';
import { stageBetaRecoveryMetadata } from './forge-beta-recovery';
import { prunePackagedRuntime, prunePackagedMigrationSnapshots } from './forge-prune-runtime';
import { copyRuntimeDependencyTrees as copyRuntimeTrees } from './forge-runtime-deps';
import { packagedResourcesPath, stagePackagedThirdPartyNotices } from './forge-third-party-notices';
import { stageMacPermissionLocales } from './forge-mac-locales';
import { desktopMain, desktopTargetVersion, managedHostBuild, stageManagedHost } from './forge-managed-host';
import { refreshWindowsDaemonDigest, stageRemoteDaemonExtraResource } from './forge-remote-daemon';
import {
  signOneWindowsPeWithExternalCommand,
  signPackagedWindowsBinaries,
} from './forge-windows-signing';
import {
  swiftTargetTriple,
  swiftTargetTriplesForForgeArch,
} from './src/main/remote-desktop/swiftTarget';
import { READ_SHEET_RUNTIME_PACKAGES } from '../../packages/lizi-mcps/src/cindy-docs/readSheetRuntimeDeps';
import { reviewPdfRuntimePackages } from './src/main/reviewer/reviewPdfRuntimeDeps';
import {
  validateBundledWindowsUpdaterRuntime,
  windowsUpdaterRuntimeExtraResourceForTarget,
  windowsUpdaterRuntimeSourceResourcesPath,
} from './src/main/windowsUpdaterPrerequisites';

const _require = createRequire(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP_PACKAGE_VERSION = (_require('./package.json') as { version: string }).version;
const DESKTOP_TARGET_VERSION = desktopTargetVersion(DESKTOP_PACKAGE_VERSION, process.env.APP_VERSION);
const CINDY_SOURCE_METADATA_PATH = path.join(__dirname, 'resources', 'cindy-source.json');
const REMOTE_DAEMON_RELEASE_DIR = process.env.CINDY_REMOTE_DAEMON_RELEASE_DIR?.trim();
const REMOTE_DAEMON_STAGE = REMOTE_DAEMON_RELEASE_DIR
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-packaged-remote-daemon-'))
  : undefined;
const REMOTE_DAEMON_RESOURCE = REMOTE_DAEMON_STAGE ? path.join(REMOTE_DAEMON_STAGE, 'remote-daemon') : undefined;
if (REMOTE_DAEMON_STAGE) {
  process.once('exit', () => fs.rmSync(REMOTE_DAEMON_STAGE, { recursive: true, force: true }));
}

function resolveSourceCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: __dirname, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function formatLocalBuildTime(date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const offsetHours = Math.floor(absoluteOffset / 60);
  const offsetRemainder = absoluteOffset % 60;
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    `${sign}${pad(offsetHours)}:${pad(offsetRemainder)}`,
  ].join('');
}

function stageCindySourceMetadata(): void {
  const sourceCommit = resolveSourceCommit();
  const builtAt = formatLocalBuildTime();
  fs.writeFileSync(
    CINDY_SOURCE_METADATA_PATH,
    `${JSON.stringify({ sourceCommit, builtAt }, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `[forge:prePackage] staged Cindy source metadata (${sourceCommit || 'unknown commit'})`,
  );
}

function removeCindySourceMetadata(): void {
  fs.rmSync(CINDY_SOURCE_METADATA_PATH, { force: true });
}

const CINDY_REGION = resolveCindyRegion(
  process.env.CINDY_AUTH_REGION?.trim() || process.env.VITE_CINDY_AUTH_REGION,
);
process.env.VITE_CINDY_AUTH_REGION = CINDY_REGION;
const CINDY_APP_ID = brandAppId(CINDY_REGION);
const CINDY_UTI_PREFIX = brandBundleIdPrefix(CINDY_REGION);
const CINDY_EXE = brandExecutableName(CINDY_REGION);
const UPDATER_EXE = `${BRAND_IDENTITY.updaterName}.exe`;

const DISCORD_RUNTIME_DEPS = ['discord.js'];

const NATIVE_RUNTIME_DEPS = [
  'better-sqlite3',
  'bindings',
  'file-uri-to-path',
  'protobufjs',
  '@protobufjs/aspromise',
  '@protobufjs/base64',
  '@protobufjs/codegen',
  '@protobufjs/eventemitter',
  '@protobufjs/fetch',
  '@protobufjs/float',
  '@protobufjs/path',
  '@protobufjs/pool',
  '@protobufjs/utf8',
  'long',
  '@mixmark-io/domino',
  '@parcel/watcher',
  'detect-libc',
  'picomatch',
  'is-glob',
  'is-extglob',
  'sharp',
  '@img/colour',
  'semver',
  'ssh2',
  'asn1',
  'safer-buffer',
  'bcrypt-pbkdf',
  'tweetnacl',
  'ssh-config',
  'ws',
  'playwright-core',
  'node-pty',
  'node-addon-api',
  'undici',
];

function parcelWatcherPlatformPkg(platform: string, arch: string): string {
  if (platform === 'linux') {
    return `@parcel/watcher-${platform}-${arch}-glibc`;
  }
  return `@parcel/watcher-${platform}-${arch}`;
}

function sharpPlatformPkgs(platform: string, arch: string): string[] {
  const pkgs = [`@img/sharp-${platform}-${arch}`];
  if (platform !== 'win32') {
    pkgs.push(`@img/sharp-libvips-${platform}-${arch}`);
  }
  return pkgs;
}

function sherpaOnnxRuntimePackages(platform: string, arch: string): string[] {
  const platformName = platform === 'win32' ? 'win' : platform;
  return ['sherpa-onnx-node', `sherpa-onnx-${platformName}-${arch}`];
}

function resolvePackageDir(dep: string, fromDirs?: string[]): string {
  if (fromDirs && fromDirs.length > 0) {
    try {
      return path.dirname(_require.resolve(`${dep}/package.json`, { paths: fromDirs }));
    } catch {
    }
  }
  try {
    return path.dirname(_require.resolve(`${dep}/package.json`, resolveOptions(fromDirs)));
  } catch {
  }
  try {
    const pkgJson = _require.resolve(`${dep}/package`, resolveOptions(fromDirs));
    if (pkgJson.endsWith('package.json')) return path.dirname(pkgJson);
  } catch {
  }
  try {
    let dir = path.dirname(_require.resolve(dep, resolveOptions(fromDirs)));
    while (dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === dep) return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
  }
  const hoisted = path.join(__dirname, '..', '..', 'node_modules', dep);
  if (fs.existsSync(path.join(hoisted, 'package.json'))) return hoisted;
  throw new Error(`[forge] cannot locate package dir for "${dep}"`);
}

function resolveOptions(fromDirs?: string[]): { paths: string[] } | undefined {
  return fromDirs && fromDirs.length > 0 ? { paths: fromDirs } : undefined;
}

function copyDiscordRuntimeDeps(destModules: string): void {
  copyRuntimeDependencyTrees(DISCORD_RUNTIME_DEPS, destModules);
}

function copyRuntimeDependencyTrees(deps: readonly string[], destModules: string): void {
  copyRuntimeTrees(deps, destModules, resolvePackageDir);
}

function copySqliteVecBinary(buildPath: string, targetPlatform: string, targetArch: string): void {
  const ext =
    targetPlatform === 'win32' ? 'vec0.dll' : targetPlatform === 'linux' ? 'vec0.so' : 'vec0.dylib';
  const platformDir = `${targetPlatform}-${targetArch}`;
  const src = path.join(__dirname, 'native', 'sqlite-vec', platformDir, ext);
  if (!fs.existsSync(src)) {
    console.warn(`[forge:afterCopy] sqlite-vec binary not found at ${src}, skipping`);
    return;
  }
  const dst = path.join(buildPath, 'native', 'sqlite-vec', platformDir);
  fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(src, path.join(dst, ext));
  console.log(`[forge:afterCopy] sqlite-vec ${platformDir}/${ext} -> ${dst}`);
}

function bundleNativeDeps(buildPath: string, targetPlatform: string, targetArch: string): void {
  const destModules = path.join(buildPath, 'node_modules');
  fs.mkdirSync(destModules, { recursive: true });
  const deps = [
    ...NATIVE_RUNTIME_DEPS,
    parcelWatcherPlatformPkg(targetPlatform, targetArch),
    ...sharpPlatformPkgs(targetPlatform, targetArch),
    ...reviewPdfRuntimePackages(targetPlatform, targetArch),
    ...(['win32', 'darwin'].includes(targetPlatform) ? ['koffi', `@koromix/koffi-${targetPlatform}-${targetArch}`] : []),
    ...sherpaOnnxRuntimePackages(targetPlatform, targetArch),
  ];
  const nodePtyDir = resolvePackageDir('node-pty');
  for (const dep of deps) {
    const src =
      dep === 'node-addon-api' ? resolvePackageDir(dep, [nodePtyDir]) : resolvePackageDir(dep);
    const dst = path.join(destModules, dep);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, dereference: true });
    console.log(`[forge:afterCopy] bundled native dep: ${dep} <- ${src}`);
  }
  copyDiscordRuntimeDeps(destModules);
  copyRuntimeDependencyTrees(READ_SHEET_RUNTIME_PACKAGES, destModules);
}

async function rebuildNativeDepsInPackage(
  buildPath: string,
  electronVersion: string,
  platform: string,
  arch: string,
): Promise<void> {
  const nodePty = preparePackagedNodePty(buildPath, platform, arch);
  const extraModules = nodePty.rebuild ? ['node-pty'] : [];
  const rebuildResult = await rebuildOrRestoreBetterSqlite3({
    buildPath,
    electronVersion,
    platform,
    arch,
    extraModules,
    cacheDir: path.join(__dirname, 'node_modules', '.cache', 'cindy-electron-rebuild'),
    rebuild: electronRebuild,
  });
  const sqliteNative = rebuildResult.nativePath;
  const ptyNative = nodePty.nativePath;
  if (!fs.existsSync(ptyNative)) {
    throw new Error(`[forge:afterCopy] node-pty native module missing: ${ptyNative}`);
  }

  const ptyObjTarget = path.join(
    buildPath,
    'node_modules',
    'node-pty',
    'build',
    'Release',
    'obj.target',
  );
  if (fs.existsSync(ptyObjTarget)) {
    fs.rmSync(ptyObjTarget, { recursive: true, force: true });
    console.log(`[forge:afterCopy] pruned node-gyp intermediates: ${ptyObjTarget}`);
  }

  console.log(
    `[forge:afterCopy] rebuild ok (${rebuildResult.cacheHit ? 'better-sqlite3 cache hit' : 'rebuilt'}): ${sqliteNative}, ${ptyNative}`,
  );
  prunePackagedRuntime(buildPath);
}

const isDev =
  process.env.NODE_ENV !== 'production' &&
  !process.argv.includes('make') &&
  !process.argv.includes('package');
const serialCiVite = !isDev && process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true' &&
  process.env.CINDY_FORGE_CI_ARTIFACT === '1';
const usePrebuiltPersonalInterface = isDev && /^[a-f0-9]{64}$/.test(process.env.CINDY_PERSONAL_ASSET_DIGEST ?? '') &&
  !!process.env.CINDY_PERSONAL_GENERATION && !!process.env.CINDY_PERSONAL_MONITOR_DIR;
const isWin = process.platform === 'win32';

function windowsUpdaterCargoTarget(targetArch: string): string {
  if (targetArch === 'x64') return 'x86_64-pc-windows-msvc';
  if (targetArch === 'arm64') return 'aarch64-pc-windows-msvc';
  throw new Error(`[forge] unsupported Windows updater target arch: ${targetArch}`);
}

function buildCindyUpdater(targetArch: string): void {
  if (process.platform !== 'win32') return;
  const targetTriple = windowsUpdaterCargoTarget(targetArch);
  console.log(
    `[forge:prePackage] Building ${UPDATER_EXE} (${targetArch} / ${targetTriple}, Rust + Tauri)...`,
  );

  const updaterRoot = path.join(__dirname, 'cindy-updater', 'src-tauri');
  if (!fs.existsSync(updaterRoot)) {
    throw new Error(`[forge] cindy-updater source missing at ${updaterRoot}`);
  }

  const cargo = resolveWindowsCargoExecutable();
  const targetDir = resolveWindowsCargoTargetDir({
    defaultTargetDir: path.join(updaterRoot, 'target'),
    repoRoot: REPO_ROOT,
    shortKey: 'updater',
  });

  const t0 = Date.now();
  const r = spawnSync(
    cargo,
    [
      'build',
      '--release',
      '--locked',
      '--target',
      targetTriple,
      '--manifest-path',
      path.join(updaterRoot, 'Cargo.toml'),
      '--target-dir',
      targetDir,
    ],
    { stdio: 'inherit' },
  );
  if (r.error) {
    throw new Error(`[forge] failed to invoke cargo (${cargo}): ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(
      `[forge] cargo build --release --locked --target ${targetTriple} failed with exit code ${r.status}`,
    );
  }

  const builtExe = path.join(targetDir, targetTriple, 'release', UPDATER_EXE);
  const destExe = path.join(__dirname, 'resources', UPDATER_EXE);
  if (!fs.existsSync(builtExe)) {
    throw new Error(`[forge] cargo build succeeded but ${builtExe} is missing`);
  }

  stagePatchedWindowsExecutable({
    builtExe,
    destExe,
    patchExecutable: patchUpdaterManifest,
  });
  const sizeMb = (fs.statSync(destExe).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] ${UPDATER_EXE} (${targetArch}) → ${destExe} (${sizeMb} MB, ${Date.now() - t0}ms)`,
  );
}

function findMtExe(): string {
  const candidates = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  const sdkArches = process.arch === 'arm64' ? ['arm64', 'x64'] : ['x64'];
  for (const sdkArch of sdkArches) {
    for (const base of candidates) {
      if (!fs.existsSync(base)) continue;
      const versions = fs
        .readdirSync(base)
        .filter((d) => /^10\.\d+\.\d+\.\d+$/.test(d))
        .sort()
        .reverse();
      for (const v of versions) {
        const mt = path.join(base, v, sdkArch, 'mt.exe');
        if (fs.existsSync(mt)) return mt;
      }
      const flat = path.join(base, sdkArch, 'mt.exe');
      if (fs.existsSync(flat)) return flat;
    }
  }
  throw new Error(
    '[forge] mt.exe not found. Install Windows 10/11 SDK and ensure ' +
      `"C:\\Program Files (x86)\\Windows Kits\\10\\bin\\<ver>\\${sdkArches.join('|')}\\mt.exe" exists.`,
  );
}

function patchUpdaterManifest(exePath: string): void {
  const manifestPath = path.join(__dirname, 'cindy-updater', 'src-tauri', 'cindy-updater.manifest');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`[forge] manifest missing at ${manifestPath}`);
  }
  const mt = findMtExe();
  const r = spawnSync(mt, ['-nologo', '-manifest', manifestPath, `-outputresource:${exePath};#1`], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] mt.exe spawn failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`[forge] mt.exe exited ${r.status} when patching manifest`);
  console.log(`[forge:prePackage] manifest patched into ${UPDATER_EXE} (PCA bypass)`);
}

function applyMacPackagedDisplayName(buildPath: string, platform: string): void {
  if (platform !== 'darwin') return;
  const apps = fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'));
  for (const appDir of apps) {
    const plistPath = path.join(buildPath, appDir, 'Contents', 'Info.plist');
    if (!fs.existsSync(plistPath)) {
      throw new Error(`[forge:postPackage] Info.plist missing at ${plistPath}`);
    }
    const key = 'CFBundleDisplayName';
    const displayName = BRAND_IDENTITY.displayName;
    const plutil = '/usr/bin/plutil';
    const keyType = spawnSync(plutil, ['-type', key, '--', plistPath], { encoding: 'utf8' });
    if (keyType.status !== 0 && keyType.status !== 1) {
      const detail = keyType.error?.message || keyType.signal || `exit ${keyType.status}`;
      throw new Error(`[forge:postPackage] plutil could not check ${key} in ${plistPath}: ${detail}`);
    }
    const operation = keyType.status === 0 ? '-replace' : '-insert';
    const result = spawnSync(plutil, [operation, key, '-string', displayName, '--', plistPath], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      const detail =
        result.error?.message || result.stderr?.trim() || result.stdout?.trim() ||
        result.signal || `exit ${result.status}`;
      throw new Error(`[forge:postPackage] plutil ${operation} failed for ${key} in ${plistPath}: ${detail}`);
    }
    console.log(`[forge:postPackage] mac display name → ${displayName} (${appDir}/Contents/Info.plist)`);
  }
}

function readMacExecutableEntitlements(exePath: string): Buffer | undefined {
  const result = spawnSync('codesign', ['--display', '--entitlements', '-', '--xml', exePath], {
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.length > 0 ? result.stdout : undefined;

  const stderr = result.stderr.toString().trim();
  if (result.status === 1 && stderr.endsWith(': code object is not signed at all')) return undefined;
  throw new Error(
    `[forge:postPackage] Failed to read macOS entitlements (${exePath}): ${stderr || result.signal || result.status}`,
  );
}

async function applyMacUniqueExecutableUuid(buildPath: string, platform: string): Promise<void> {
  if (platform !== 'darwin') return;
  const shouldResign =
    process.platform === 'darwin' && process.env.CINDY_FORGE_DEFER_MAC_SIGNING !== '1';
  const { deriveMacAppMachoUuid, patchMachoUuid } = await import('../../scripts/macos-macho-uuid.mjs');
  const electronVersion = (_require('electron/package.json') as { version: string }).version;
  const apps = fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'));
  for (const appDir of apps) {
    const exePath = path.join(buildPath, appDir, 'Contents', 'MacOS', CINDY_EXE);
    if (!fs.existsSync(exePath)) {
      throw new Error(`[forge:postPackage] macOS executable missing at ${exePath}`);
    }
    const entitlements = shouldResign ? readMacExecutableEntitlements(exePath) : undefined;
    const nextUuid = deriveMacAppMachoUuid(CINDY_APP_ID, electronVersion);
    const { previous, uuid } = patchMachoUuid(exePath, nextUuid);
    if (shouldResign) {
      const args = ['--force', '--sign', '-'];
      const tempDir = entitlements
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mac-entitlements-'))
        : undefined;
      try {
        if (tempDir && entitlements) {
          const entitlementsPath = path.join(tempDir, 'entitlements.plist');
          fs.writeFileSync(entitlementsPath, entitlements, { mode: 0o600 });
          args.push('--entitlements', entitlementsPath);
        }
        const resign = spawnSync('codesign', [...args, exePath]);
        if (resign.error) throw resign.error;
        if (resign.status !== 0) {
          const detail = resign.stderr.toString().trim() || resign.signal || resign.status;
          throw new Error(
            `[forge:postPackage] ad-hoc codesign failed after LC_UUID patch (${exePath}): ${detail}`,
          );
        }
      } finally {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
    console.log(
      `[forge:postPackage] mac LC_UUID ${previous.join(',')} → ${uuid} (${appDir}/Contents/MacOS/${CINDY_EXE})`,
    );
  }
}

function runAgentActivityBuild(args: string[]): void {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'native/agent-island/live-activity/build.mjs'), ...args],
    { stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) throw new Error('macOS Live Activity build failed');
}

function installMacAgentActivityExtension(buildPath: string, platform: string, arch: string): void {
  if (platform !== 'darwin' || process.platform !== 'darwin') return;
  for (const appDir of fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'))) {
    runAgentActivityBuild(['extension', path.join(buildPath, appDir), arch]);
  }
}

function runDesktopWidgetsBuild(args: string[]): void {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'native/desktop-widgets/build.mjs'), ...args],
    { stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) throw new Error('macOS desktop widgets build failed');
}

function installMacDesktopWidgetsExtension(buildPath: string, platform: string, arch: string): void {
  if (platform !== 'darwin' || process.platform !== 'darwin') return;
  for (const appDir of fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'))) {
    runDesktopWidgetsBuild(['extension', path.join(buildPath, appDir), arch]);
  }
}

function targetPlatformKey(targetPlatform: string, targetArch: string): string {
  return `${targetPlatform}-${targetArch}`;
}

function readForgeTargetArg(name: 'platform' | 'arch'): string | null {
  const flag = `--${name}`;
  const argv = process.argv;
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  const inline = argv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  return null;
}

function requestedTargetPlatform(): string {
  return process.env.ELECTRON_FORGE_PLATFORM || readForgeTargetArg('platform') || process.platform;
}

function requestedTargetArch(): string {
  return process.env.ELECTRON_FORGE_ARCH || readForgeTargetArg('arch') || process.arch;
}

function ripgrepBinaryName(targetPlatform: string): string {
  return targetPlatform === 'win32' ? 'rg.exe' : 'rg';
}

function stageRipgrep(targetPlatform: string, targetArch: string): void {
  const key = targetPlatformKey(targetPlatform, targetArch);
  const file = ripgrepBinaryName(targetPlatform);
  const src = path.join(__dirname, '..', 'ripgrep-bin', key, file);
  const destDir = path.join(__dirname, 'resources', 'tools', 'ripgrep');
  const dest = path.join(destDir, file);

  const ensureScript = path.join(__dirname, '..', '..', 'scripts', 'ensure-agent-binaries.mjs');
  console.log(`[forge:prePackage] ensuring pinned ripgrep ${key} via ${ensureScript}...`);
  const r = spawnSync(process.execPath, [ensureScript, '--kinds=ripgrep', `--platform=${key}`], {
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    throw new Error(
      `[forge] failed to ensure pinned ripgrep ${key}; run "pnpm update:ripgrep" before packaging`,
    );
  }
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] ripgrep still missing at ${src} after ensure`);
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
  if (targetPlatform !== 'win32') {
    fs.chmodSync(dest, 0o755);
  }

  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(`[forge:prePackage] ripgrep ${key} -> ${dest} (${sizeMb} MB)`);
}

function extraResourcesForTarget(targetPlatform: string, targetArch: string): string[] {
  const base = [
    'resources/icon.png',
    'resources/cindy-source.json',
    'resources/cindy-version-protocol.json',
    'resources/legacy-teammate-avatars',
    'resources/companion-preset-avatars',
    'resources/teammate-portrait-gallery.png',
    'resources/system-skills',
    'resources/bot-packages',
    'resources/tools',
    'drizzle',
    'resources/cc-manager',
    'resources/anthropic-compat-proxy',
    'resources/remote-file-service',
    'resources/device-link-relay',
    'resources/agent-net',
    'resources/ghost-trust.json',
    'resources/pi-manager',
    'resources/THIRD-PARTY-NOTICES.txt',
    'resources/THIRD-PARTY-RESTRICTED.txt',
  ];
  if (REMOTE_DAEMON_RESOURCE) base.push(REMOTE_DAEMON_RESOURCE);
  if (targetPlatform === 'win32') base.push('resources/windows-process-job');
  if (targetPlatform === 'linux' || targetPlatform === 'darwin') {
    base.push('resources/posix-process-group');
    base.push('resources/posix-scope-launcher');
  }

  const windowsUpdaterRuntimeResource = windowsUpdaterRuntimeExtraResourceForTarget(
    targetPlatform,
    targetArch,
  );
  if (windowsUpdaterRuntimeResource) {
    base.unshift(
      `resources/${UPDATER_EXE}`,
      'resources/windows-installation-version.ps1',
      windowsUpdaterRuntimeResource,
    );
  }

  if (targetPlatform === 'darwin') {
    base.push('resources/cli');
    base.push('resources/icon-dock.png', 'resources/app-icons');
  }
  if (targetPlatform === 'linux') base.push('resources/linux');

  return base;
}

function assertRealAndroidPlatformTool(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[forge] bundled Android platform-tools file missing at ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 4096) {
    const prefix = fs.readFileSync(filePath, 'utf8').slice(0, 128);
    if (prefix.includes('git-lfs.github.com/spec/v1')) {
      throw new Error(
        `[forge] bundled Android platform-tools file is a Git LFS pointer; run "git lfs pull": ${filePath}`,
      );
    }
    throw new Error(
      `[forge] bundled Android platform-tools file is unexpectedly small (${stat.size} bytes): ${filePath}`,
    );
  }
}

function validateAndroidPlatformToolsSource(srcDir: string, targetPlatform: string): void {
  if (targetPlatform === 'win32') {
    for (const file of ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']) {
      assertRealAndroidPlatformTool(path.join(srcDir, file));
    }
    return;
  }

  assertRealAndroidPlatformTool(path.join(srcDir, 'adb'));
}

function ensureAndroidPlatformToolsBinaries(key: string): void {
  const script = path.join(__dirname, 'scripts', 'ensure-android-platform-tools.mjs');
  const r = spawnSync(process.execPath, [script, `--platform-key=${key}`], { stdio: 'inherit' });
  if (r.error) {
    throw new Error(`[forge] failed to invoke ${script}: ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(
      `[forge] Android platform-tools ${key} 未能就位(exit ${r.status})——见上方脚本输出的离线出路。`,
    );
  }
}

function stageAndroidPlatformTools(targetPlatform: string, targetArch: string): void {
  const requestedKey = targetPlatformKey(targetPlatform, targetArch);
  const key = targetPlatform === 'win32' ? 'win32-x64' : requestedKey;
  const srcDir = path.join(__dirname, '..', 'android-platform-tools-bin', key);
  const destDir = path.join(__dirname, 'resources', 'tools', 'android-platform-tools', key);

  if (targetPlatform === 'win32') {
    ensureAndroidPlatformToolsBinaries(requestedKey);
  }

  if (!fs.existsSync(srcDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
    if (targetPlatform !== 'win32') {
      console.log(
        `[forge:prePackage] Android platform-tools ${key} missing; runtime preparation will download it when needed`,
      );
      return;
    }
    throw new Error(`[forge] bundled Android platform-tools missing at ${srcDir}`);
  }

  validateAndroidPlatformToolsSource(srcDir, targetPlatform);
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  if (process.platform !== 'win32') {
    const adbPath = path.join(destDir, 'adb');
    if (fs.existsSync(adbPath)) fs.chmodSync(adbPath, 0o755);
  }

  console.log(`[forge:prePackage] Android platform-tools ${key} -> ${destDir}`);
}

function isMacForgePlatform(platform: ForgePlatform): boolean {
  return platform === 'darwin' || platform === 'mas';
}

const MACOS_VOICE_HELPER_DEPLOYMENT_TARGET = 'macos10.15';
const MACOS_SPEECH_HELPER_DEPLOYMENT_TARGET = 'macos12.0';
const MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET = 'macos14.0';
const MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET = 'macos13.0';
const MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET = 'macos10.15';
const MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET = 'macos14.0';
const MACOS_XBOX_GAMEPAD_HELPER_DEPLOYMENT_TARGET = 'macos11.0';
const MACOS_REMOTE_DESKTOP_INPUT_DEPLOYMENT_TARGET = 'macos10.15';
const MACOS_REGION_SCREENSHOT_HELPER_DEPLOYMENT_TARGET = 'macos10.15';

function swiftArchLabel(arch: ForgeArch, deploymentTarget: string): string {
  return swiftTargetTriplesForForgeArch(arch, deploymentTarget)
    .map((target) => target.split('-')[0])
    .join('+');
}

function compileCObjectForTarget(
  src: string,
  dest: string,
  target: string,
  extraArgs: string[],
  label: string,
): void {
  const r = spawnSync('clang', ['-c', src, '-target', target, ...extraArgs, '-o', dest], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] clang spawn failed for ${label}: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`[forge] clang failed for ${label} (${target}) with exit code ${r.status}`);
}

function runSwiftcForTarget(
  src: string,
  dest: string,
  target: string,
  extraArgs: string[],
  label: string,
): void {
  const r = spawnSync('swiftc', ['-target', target, src, ...extraArgs, '-o', dest], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] swiftc spawn failed for ${label}: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`[forge] swiftc failed for ${label} (${target}) with exit code ${r.status}`);
}

function buildSwiftHelperForForgeArch(
  src: string,
  dest: string,
  arch: ForgeArch,
  deploymentTarget: string,
  extraArgs: string[],
  label: string,
): void {
  const targets = swiftTargetTriplesForForgeArch(arch, deploymentTarget);
  if (targets.length === 1) {
    runSwiftcForTarget(src, dest, targets[0], extraArgs, label);
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-swift-helper-'));
  const outputs = targets.map((target) =>
    path.join(tempDir, `${path.basename(dest)}-${target.split('-')[0]}`),
  );
  try {
    targets.forEach((target, index) =>
      runSwiftcForTarget(src, outputs[index], target, extraArgs, label),
    );
    const r = spawnSync('lipo', ['-create', ...outputs, '-output', dest], { stdio: 'inherit' });
    if (r.error) throw new Error(`[forge] lipo spawn failed for ${label}: ${r.error.message}`);
    if (r.status !== 0)
      throw new Error(`[forge] lipo failed for ${label} with exit code ${r.status}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildLinuxVoiceInputHelper(platform: ForgePlatform): void {
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const scripts = ['linux-x11-text-insertion.py', 'linux-x11-function-key-listener.py'];
  if (platform !== 'linux') {
    for (const script of scripts) {
      fs.rmSync(path.join(destDir, script), { force: true });
    }
    return;
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const script of scripts) {
    fs.copyFileSync(
      path.join(__dirname, 'native', 'voice-input', script),
      path.join(destDir, script),
    );
  }
}

function stageLinuxWaylandShortcutsHelper(platform: ForgePlatform): void {
  const destDir = path.join(__dirname, 'resources', 'tools', 'linux-wayland-shortcuts');
  const dest = path.join(destDir, 'global-shortcuts-portal.py');
  if (platform !== 'linux') {
    fs.rmSync(destDir, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'native', 'linux-wayland-shortcuts', 'global-shortcuts-portal.py'),
    dest,
  );
  fs.chmodSync(dest, 0o755);
}

function buildRemoteDesktopInput(platform: ForgePlatform, arch: ForgeArch): void {
  const destDir = path.join(__dirname, 'resources', 'tools', 'remote-desktop');
  fs.mkdirSync(destDir, { recursive: true });
  if (platform === 'linux') {
    fs.copyFileSync(path.join(__dirname, 'native', 'wayland-idle', 'monitor.cjs'), path.join(destDir, 'wayland-idle.cjs'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-input-guard.py'), path.join(destDir, 'linux-input-guard.py'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-x11-privacy-input.py'), path.join(destDir, 'linux-x11-privacy-input.py'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-gnome-display.py'), path.join(destDir, 'linux-gnome-display.py'));
  }
  if (process.platform === 'linux' && platform === 'linux') {
    if (arch !== process.arch)
      throw new Error('Linux desktop input requires a native architecture build');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-input-'));
    try {
      const result = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'remote-desktop', 'linux-input', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0) throw new Error('Linux desktop input build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-input'),
        path.join(destDir, 'cindy-linux-desktop-input'),
      );
      const capture = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'remote-desktop', 'linux-capture', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (capture.error || capture.status !== 0)
        throw new Error('Linux desktop capture build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-capture'),
        path.join(destDir, 'cindy-linux-desktop-capture'),
      );
      const gnomeCapture = path.join(destDir, 'cindy-linux-gnome-capture');
      fs.rmSync(gnomeCapture, { force: true });
      if (fs.existsSync(path.join(temporary, 'cindy-linux-gnome-capture')))
        fs.copyFileSync(path.join(temporary, 'cindy-linux-gnome-capture'), gnomeCapture);
      const clipboard = spawnSync(
        process.execPath,
        [
          path.join(__dirname, 'native', 'remote-desktop', 'linux-clipboard', 'build.mjs'),
          temporary,
        ],
        { stdio: 'inherit' },
      );
      if (clipboard.error || clipboard.status !== 0)
        throw new Error('Linux desktop clipboard build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-clipboard'),
        path.join(destDir, 'cindy-linux-desktop-clipboard'),
      );
      fs.copyFileSync(
        path.join(__dirname, 'native', 'remote-desktop', 'linux-viewer-display.py'),
        path.join(destDir, 'linux-viewer-display.py'),
      );
      const linuxAiVirtualDisplay = path.join(destDir, 'linux-ai-virtual-display.py');
      fs.copyFileSync(
        path.join(__dirname, 'native', 'remote-desktop', 'linux-ai-virtual-display.py'),
        linuxAiVirtualDisplay,
      );
      fs.chmodSync(linuxAiVirtualDisplay, 0o755);
      fs.copyFileSync(
        path.join(__dirname, 'native', 'remote-desktop', 'linux-gnome-clipboard.py'),
        path.join(destDir, 'linux-gnome-clipboard.py'),
      );
      for (const extension of ['so', 'json'])
        fs.rmSync(path.join(destDir, `cindy-hyprland-privacy.${extension}`), { force: true });
      const privacyHeaders = spawnSync('pkg-config', ['--modversion', 'hyprland'], {
        encoding: 'utf8',
      });
      if (privacyHeaders.status === 0 && privacyHeaders.stdout.trim() === '0.56.2') {
        const privacy = spawnSync(
          process.execPath,
          [
            path.join(__dirname, 'native', 'remote-desktop', 'hyprland-privacy', 'build.mjs'),
            temporary,
          ],
          { stdio: 'inherit' },
        );
        if (privacy.error || privacy.status !== 0)
          throw new Error('Linux desktop privacy build failed');
        for (const extension of ['so', 'json'])
          fs.copyFileSync(
            path.join(temporary, `cindy-hyprland-privacy.${extension}`),
            path.join(destDir, `cindy-hyprland-privacy.${extension}`),
          );
      }
      const credentialsDir = path.join(destDir, 'linux-credentials');
      fs.mkdirSync(credentialsDir, { recursive: true });
      for (const name of [
        'main.py',
        'channel.py',
        'host.py',
        'storage.py',
        'platform_linux.py',
        'requirements.txt',
      ]) {
        fs.copyFileSync(
          path.join(__dirname, 'native', 'remote-desktop', 'linux-credentials', name),
          path.join(credentialsDir, name),
        );
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  } else if (process.platform === 'darwin' && isMacForgePlatform(platform)) {
    const dest = path.join(destDir, 'cindy-macos-desktop-input');
    const inputBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-input-build-'));
    try {
      const main = path.join(inputBuild, 'main.swift');
      const caller = fs.readFileSync(
        path.resolve(
          __dirname,
          '../../packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
        ),
        'utf8',
      );
      fs.writeFileSync(
        main,
        caller +
          '\n' +
          fs.readFileSync(
            path.join(__dirname, 'native', 'remote-desktop', 'macos-input.swift'),
            'utf8',
          ),
      );
      buildSwiftHelperForForgeArch(
        main,
        dest,
        arch,
        MACOS_REMOTE_DESKTOP_INPUT_DEPLOYMENT_TARGET,
        [
          '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
          '-Xlinker', path.join(__dirname, 'native', 'remote-desktop', 'macos-input-Info.plist'),
        ],
        'remote desktop input',
      );
    } finally {
      fs.rmSync(inputBuild, { recursive: true, force: true });
    }
    fs.chmodSync(dest, 0o755);
    const credentialBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-credential-build-'));
    try {
      const root = path.resolve(__dirname, '../../packages/remote-credentials-native');
      const outputs: string[] = [];
      for (const target of swiftTargetTriplesForForgeArch(arch, 'macos12.0')) {
        const args = [
          'build',
          '--package-path',
          root,
          '-c',
          'release',
          '--product',
          'cindy-macos-remote-credentials',
          '--triple',
          target,
          '--scratch-path',
          path.join(credentialBuild, target),
        ];
        const compiled = spawnSync('swift', args, { stdio: 'inherit' });
        if (compiled.error || compiled.status !== 0)
          throw new Error('Remote credentials native build failed');
        const location = spawnSync('swift', [...args, '--show-bin-path'], { encoding: 'utf8' });
        if (location.error || location.status !== 0)
          throw new Error('Remote credentials output unavailable');
        outputs.push(path.join(location.stdout.trim(), 'cindy-macos-remote-credentials'));
        fs.cpSync(
          path.join(location.stdout.trim(), 'CindyRemoteCredentials_CindyRemoteCredentials.bundle'),
          path.join(destDir, 'CindyRemoteCredentials_CindyRemoteCredentials.bundle'),
          { recursive: true },
        );
      }
      const credential = path.join(destDir, 'cindy-macos-remote-credentials');
      if (outputs.length === 1) fs.copyFileSync(outputs[0], credential);
      else {
        const result = spawnSync('lipo', ['-create', ...outputs, '-output', credential], {
          stdio: 'inherit',
        });
        if (result.error || result.status !== 0)
          throw new Error('Remote credentials universal build failed');
      }
      fs.chmodSync(credential, 0o755);
    } finally {
      fs.rmSync(credentialBuild, { recursive: true, force: true });
    }
    const capture = path.join(destDir, 'cindy-macos-desktop-capture');
    const captureArch =
      arch === 'universal'
        ? ['-arch', 'arm64', '-arch', 'x86_64']
        : ['-arch', arch === 'arm64' ? 'arm64' : 'x86_64'];
    const viewerDisplay = path.join(destDir, 'cindy-viewer-display');
    const displayBuild = spawnSync(
      'xcrun',
      [
        'clang',
        path.join(__dirname, 'native', 'remote-desktop', 'macos-viewer-display.m'),
        ...captureArch,
        '-mmacosx-version-min=10.15',
        '-fobjc-arc',
        '-fblocks',
        '-O2',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        '-o',
        viewerDisplay,
      ],
      { stdio: 'inherit' },
    );
    if (displayBuild.error || displayBuild.status !== 0)
      throw new Error('Remote desktop display build failed');
    fs.chmodSync(viewerDisplay, 0o755);
    const result = spawnSync(
      'xcrun',
      [
        'clang',
        path.join(__dirname, 'native', 'remote-desktop', 'macos-capture.m'),
        ...captureArch,
        '-mmacosx-version-min=10.15',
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
        'IOSurface',
        '-framework',
        'ImageIO',
        '-framework',
        'IOKit',
        '-weak_framework',
        'ScreenCaptureKit',
        '-framework',
        'CoreAudio',
        '-framework',
        'CoreMedia',
        '-framework',
        'CoreVideo',
        '-o',
        capture,
      ],
      { stdio: 'inherit' },
    );
    if (result.error || result.status !== 0) throw new Error('Remote desktop capture build failed');
    fs.chmodSync(capture, 0o755);
    const aiVirtualDisplay = path.join(destDir, 'cindy-ai-virtual-display');
    const aiVirtualDisplayResult = spawnSync(
      'xcrun',
      [
        'clang',
        path.join(__dirname, 'native', 'remote-desktop', 'macos-ai-virtual-display.m'),
        ...captureArch,
        '-mmacosx-version-min=10.15',
        '-fobjc-arc',
        '-O2',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        '-framework',
        'ApplicationServices',
        '-o',
        aiVirtualDisplay,
      ],
      { stdio: 'inherit' },
    );
    if (aiVirtualDisplayResult.error || aiVirtualDisplayResult.status !== 0)
      throw new Error('AI virtual display helper build failed');
    fs.chmodSync(aiVirtualDisplay, 0o755);
  } else if (process.platform === 'win32' && platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64')
      throw new Error('Unsupported Windows desktop architecture');
    const target = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const cargo = resolveWindowsCargoExecutable();
    for (const [helper, buildTarget, shortKey, isolateSubdir, artifact, destination] of [
      [
        'windows-input',
        '--bin',
        'rd-in',
        'rd-bin',
        'cindy-windows-desktop-input.exe',
        'cindy-windows-desktop-input.exe',
      ],
      [
        'windows-host',
        '--bin',
        'rd-hb',
        'rd-bin',
        'cindy-windows-desktop-host.exe',
        'cindy-windows-desktop-host.exe',
      ],
      [
        'windows-host',
        '--lib',
        'rd-hl',
        'rd-addon',
        'cindy_windows_desktop_host.dll',
        'cindy-windows-desktop-host.node',
      ],
    ] as const) {
      const root = path.join(__dirname, 'native', 'remote-desktop', helper);
      const targetDir = resolveWindowsCargoTargetDir({
        defaultTargetDir: path.join(root, 'target', buildTarget === '--lib' ? 'addon' : 'bin'),
        repoRoot: REPO_ROOT,
        shortKey,
        isolateSubdir,
      });
      const result = spawnSync(
        cargo,
        [
          'build',
          '--release',
          '--locked',
          '--target',
          target,
          '--config',
          path.join(__dirname, 'native', 'remote-desktop', '.cargo', 'config.toml'),
          '--manifest-path',
          path.join(root, 'Cargo.toml'),
          '--target-dir',
          targetDir,
          buildTarget,
          ...(buildTarget === '--bin' ? [path.parse(artifact).name] : []),
        ],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0)
        throw new Error(`Remote desktop ${helper} build failed`);
      const output = path.join(targetDir, target, 'release');
      fs.copyFileSync(path.join(output, artifact), path.join(destDir, destination));
    }
  }
}

function buildWindowsGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  buildWindowsInputHelper('gamepad', platform, arch);
  buildWindowsInputHelper('micro', platform, arch);
}

function buildWindowsTaskbarAddon(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows taskbar architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'windows-taskbar');
  const targetDir = resolveWindowsCargoTargetDir({
    defaultTargetDir: path.join(source, 'target'),
    repoRoot: REPO_ROOT,
    shortKey: 'taskbar',
  });
  const cargo = resolveWindowsCargoExecutable();
  const result = spawnSync(
    cargo,
    [
      'build',
      '--release',
      '--locked',
      '--target',
      target,
      '--manifest-path',
      path.join(source, 'Cargo.toml'),
      '--target-dir',
      targetDir,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `[forge] Windows taskbar build failed: ${result.error?.message ?? result.status}`,
    );
  const dest = path.join(__dirname, 'resources', 'tools', 'windows-taskbar');
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(
    path.join(targetDir, target, 'release', 'cindy_windows_taskbar.dll'),
    path.join(dest, 'cindy-windows-taskbar.node'),
  );
}

const AGENT_NET_NATIVE_TARGETS: Record<string, string> = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

function stageAgentNetNative(platform: ForgePlatform, arch: ForgeArch): void {
  const dest = path.join(__dirname, 'resources', 'agent-net', 'cindy-agent-net.node');
  fs.rmSync(dest, { force: true });
  const required = platform === 'win32' || process.env.CINDY_REQUIRE_AGENT_NET_NATIVE === '1';
  const target = AGENT_NET_NATIVE_TARGETS[`${platform}-${arch}`];
  if (!target) {
    if (required) throw new Error(`[forge] No Agent-Net native engine target for ${platform}-${arch}`);
    console.warn(`[forge:prePackage] Agent-Net native engine: no target for ${platform}-${arch}; the worker uses WASM`);
    return;
  }
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', '..', 'packages', 'agent-net-native', 'node', 'build.mjs'), '--target', target, '--out', dest],
    { stdio: 'inherit', windowsHide: true },
  );
  if (!result.error && result.status === 0) return;
  fs.rmSync(dest, { force: true });
  const reason = result.error?.message ?? `exited ${result.status}`;
  if (required) throw new Error(`[forge] Agent-Net native engine build failed (${target}): ${reason}`);
  console.warn(`[forge:prePackage] Agent-Net native engine not built for ${target} (${reason}); the worker uses WASM`);
}

function buildWindowsAtomicRenameHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows atomic rename architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'windows-atomic-rename', 'main.rs');
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-atomic-rename-build-'));
  const output = path.join(build, 'cindy-windows-atomic-rename.exe');
  try {
    const userRustc = path.join(os.homedir(), '.cargo', 'bin', 'rustc.exe');
    const result = spawnSync(
      fs.existsSync(userRustc) ? userRustc : 'rustc',
      [
        source,
        '--edition=2021',
        '-C',
        'opt-level=s',
        '-C',
        'panic=abort',
        '--target',
        target,
        '-o',
        output,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `[forge] Windows atomic rename build failed: ${result.error?.message ?? result.status}`,
      );
    }
    const dest = path.join(__dirname, 'resources', 'tools', 'windows-atomic-rename');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(output, path.join(dest, 'cindy-windows-atomic-rename.exe'));
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }
}

function buildWindowsInputHelper(
  kind: 'gamepad' | 'micro',
  platform: ForgePlatform,
  arch: ForgeArch,
): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows gamepad helper architecture: ${arch}`);
  const group = kind === 'gamepad' ? 'xbox-gamepad' : 'worklouder';
  const source = path.join(__dirname, 'native', group, `windows-${kind}-helper`);
  const cargo = resolveWindowsCargoExecutable();
  const targetDir = resolveWindowsCargoTargetDir({
    defaultTargetDir: path.join(source, 'target'),
    repoRoot: REPO_ROOT,
    shortKey: kind,
  });
  const result = spawnSync(
    cargo,
    [
      'build',
      '--locked',
      '--release',
      '--target',
      target,
      '--manifest-path',
      path.join(source, 'Cargo.toml'),
      '--target-dir',
      targetDir,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `[forge] Windows gamepad helper build failed: ${result.error?.message ?? result.status}`,
    );
  const name = `cindy-windows-${kind}-helper.exe`;
  const dest = path.join(__dirname, 'resources', 'tools', group);
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(targetDir, target, 'release', name), path.join(dest, name));
}

function buildRegionScreenshotHelper(platform: ForgePlatform, arch: ForgeArch): void {
  const dest = path.join(__dirname, 'resources', 'tools', 'region-screenshot');
  if (process.platform === 'darwin' && isMacForgePlatform(platform)) {
    const src = path.join(__dirname, 'native', 'region-screenshot', 'macos-snapshot.swift');
    fs.mkdirSync(dest, { recursive: true });
    const output = path.join(dest, 'cindy-macos-screenshot-snapshot');
    buildSwiftHelperForForgeArch(
      src,
      output,
      arch,
      MACOS_REGION_SCREENSHOT_HELPER_DEPLOYMENT_TARGET,
      ['-O'],
      'region screenshot snapshot helper',
    );
    fs.chmodSync(output, 0o755);
    return;
  }
  if (process.platform === 'linux' && platform === 'linux') {
    if (arch !== process.arch) {
      throw new Error('Linux region screenshot helper requires a native architecture build');
    }
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-screenshot-'));
    try {
      const result = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'region-screenshot', 'linux-x11-snapshot', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0) {
        throw new Error(
          `[forge] Linux region screenshot helper build failed: ${result.error?.message ?? result.status}`,
        );
      }
      fs.mkdirSync(dest, { recursive: true });
      const output = path.join(dest, 'cindy-linux-screenshot-snapshot');
      fs.copyFileSync(path.join(temporary, 'cindy-linux-screenshot-snapshot'), output);
      fs.chmodSync(output, 0o755);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
    return;
  }
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported region screenshot helper architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'region-screenshot', 'windows-snapshot');
  const cargo = resolveWindowsCargoExecutable();
  const targetDir = resolveWindowsCargoTargetDir({
    defaultTargetDir: path.join(source, 'target'),
    repoRoot: REPO_ROOT,
    shortKey: 'snap',
  });
  const result = spawnSync(
    cargo,
    [
      'build',
      '--locked',
      '--release',
      '--target',
      target,
      '--manifest-path',
      path.join(source, 'Cargo.toml'),
      '--target-dir',
      targetDir,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `[forge] Region screenshot helper build failed: ${result.error?.message ?? result.status}`,
    );
  const name = 'cindy-windows-screenshot-snapshot.exe';
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(targetDir, target, 'release', name), path.join(dest, name));
}

function buildMacXboxGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'xbox-gamepad', 'macos-xbox-gamepad-helper.swift');
  const switch2UsbC = path.join(__dirname, 'native', 'xbox-gamepad', 'switch2_usb.c');
  const switch2UsbH = path.join(__dirname, 'native', 'xbox-gamepad', 'switch2_usb.h');
  const destDir = path.join(__dirname, 'resources', 'tools', 'xbox-gamepad');
  const dest = path.join(destDir, 'cindy-macos-xbox-gamepad-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] Xbox gamepad helper source missing at ${src}`);
  }
  if (!fs.existsSync(switch2UsbC) || !fs.existsSync(switch2UsbH)) {
    throw new Error(`[forge] Switch 2 USB helper source missing at ${switch2UsbC}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const targets = swiftTargetTriplesForForgeArch(arch, MACOS_XBOX_GAMEPAD_HELPER_DEPLOYMENT_TARGET);
  const compileOne = (output: string, target: string, objectDir: string): void => {
    const object = path.join(objectDir, `switch2_usb-${target.split('-')[0]}.o`);
    compileCObjectForTarget(switch2UsbC, object, target, [], 'Xbox gamepad helper C');
    runSwiftcForTarget(
      src,
      output,
      target,
      [
        object,
        '-import-objc-header',
        switch2UsbH,
        '-framework',
        'GameController',
        '-framework',
        'IOKit',
      ],
      'Xbox gamepad helper',
    );
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-xbox-gamepad-helper-'));
  try {
    if (targets.length === 1) {
      compileOne(dest, targets[0], tempDir);
    } else {
      const outputs = targets.map((target) =>
        path.join(tempDir, `${path.basename(dest)}-${target.split('-')[0]}`),
      );
      targets.forEach((target, index) => compileOne(outputs[index], target, tempDir));
      const r = spawnSync('lipo', ['-create', ...outputs, '-output', dest], { stdio: 'inherit' });
      if (r.error)
        throw new Error(`[forge] lipo spawn failed for Xbox gamepad helper: ${r.error.message}`);
      if (r.status !== 0)
        throw new Error(`[forge] lipo failed for Xbox gamepad helper with exit code ${r.status}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  fs.chmodSync(dest, 0o755);
}

function buildLinuxXboxGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'linux' || platform !== 'linux') return;
  if (arch !== process.arch) {
    throw new Error('[forge] Linux Xbox gamepad helper requires a native architecture build');
  }
  const buildScript = path.join(__dirname, 'native', 'xbox-gamepad', 'build-linux.mjs');
  const destDir = path.join(__dirname, 'resources', 'tools', 'xbox-gamepad');
  const dest = path.join(destDir, 'cindy-linux-xbox-gamepad-helper');
  fs.mkdirSync(destDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-gamepad-'));
  try {
    const result = spawnSync(process.execPath, [buildScript, tempDir], { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw new Error('[forge] Linux Xbox gamepad helper build failed');
    }
    fs.copyFileSync(path.join(tempDir, 'cindy-linux-xbox-gamepad-helper'), dest);
    fs.chmodSync(dest, 0o755);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildMacVoiceInputTextInsertionHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'voice-input', 'macos-text-insertion-helper.swift');
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'xdt-macos-text-insertion-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS voice input text insertion helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_VOICE_HELPER_DEPLOYMENT_TARGET,
    [],
    'voice input text insertion helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS voice input text insertion helper (${swiftArchLabel(arch, MACOS_VOICE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacVoiceInputModifierShortcutListener(
  platform: ForgePlatform,
  arch: ForgeArch,
): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'voice-input',
    'macos-modifier-shortcut-listener.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'xdt-macos-modifier-shortcut-listener');
  if (!fs.existsSync(src)) {
    throw new Error(
      `[forge] macOS voice input modifier shortcut listener source missing at ${src}`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_VOICE_HELPER_DEPLOYMENT_TARGET,
    [],
    'voice input modifier shortcut listener',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS voice input modifier shortcut listener (${swiftArchLabel(arch, MACOS_VOICE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacVoiceInputSpeechRecognitionHelper(
  platform: ForgePlatform,
  arch: ForgeArch,
): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'voice-input',
    'macos-speech-recognition-helper.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'xdt-macos-speech-recognition-helper');
  if (!fs.existsSync(src)) {
    throw new Error(
      `[forge] macOS voice input speech recognition helper source missing at ${src}`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_SPEECH_HELPER_DEPLOYMENT_TARGET,
    [
      '-O',
      '-framework',
      'Foundation',
      '-framework',
      'Speech',
      '-framework',
      'AVFoundation',
      '-framework',
      'CoreMedia',
    ],
    'voice input speech recognition helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS voice input speech recognition helper (${swiftArchLabel(arch, MACOS_SPEECH_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildWindowsVoiceInputFunctionKeyListener(
  targetPlatform: string,
  targetArch: string,
): void {
  if (process.platform !== 'win32' || targetPlatform !== 'win32') return;
  const target =
    targetArch === 'arm64'
      ? 'aarch64-pc-windows-msvc'
      : targetArch === 'x64'
        ? 'x86_64-pc-windows-msvc'
        : null;
  if (!target) {
    throw new Error(
      `[forge] Unsupported Windows voice input function key listener architecture: ${targetArch}`,
    );
  }
  const sourceRoot = path.join(__dirname, 'native', 'voice-input', 'windows-function-key-listener');
  const manifest = path.join(sourceRoot, 'Cargo.toml');
  if (!fs.existsSync(manifest)) {
    throw new Error(
      `[forge] Windows voice input function key listener source missing at ${manifest}`,
    );
  }
  const cargo = resolveWindowsCargoExecutable();
  const targetDir = resolveWindowsCargoTargetDir({
    defaultTargetDir: path.join(sourceRoot, 'target'),
    repoRoot: REPO_ROOT,
    shortKey: 'fnkey',
  });
  const result = spawnSync(
    cargo,
    [
      'build',
      '--release',
      '--locked',
      '--target',
      target,
      '--manifest-path',
      manifest,
      '--target-dir',
      targetDir,
    ],
    {
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  if (result.error) {
    throw new Error(
      `[forge] failed to invoke cargo (${cargo}) for Windows function key listener: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `[forge] Windows function key listener cargo build failed with exit code ${result.status}`,
    );
  }
  const builtExe = path.join(
    targetDir,
    target,
    'release',
    'cindy-windows-function-key-listener.exe',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'cindy-windows-function-key-listener.exe');
  if (!fs.existsSync(builtExe)) {
    throw new Error(
      `[forge] Windows function key listener build succeeded but ${builtExe} is missing`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(builtExe, dest);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] Windows voice input function key listener (${target}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacAgentIslandHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'agent-island', 'macos-agent-island-helper.swift');
  const gifSrc = path.join(__dirname, 'native', 'agent-island', 'running-agent.gif');
  const soundsSrc = path.join(__dirname, 'native', 'agent-island', 'sounds');
  const mascotsSrc = path.join(__dirname, 'native', 'agent-island', 'mascots');
  const destDir = path.join(__dirname, 'resources', 'tools', 'agent-island');
  const dest = path.join(destDir, 'xdt-macos-agent-island-helper');
  const gifDest = path.join(destDir, 'running-agent.gif');
  const soundsDest = path.join(destDir, 'sounds');
  const mascotsDest = path.join(destDir, 'mascots');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS agent island helper source missing at ${src}`);
  }
  if (!fs.existsSync(gifSrc)) {
    throw new Error(`[forge] macOS agent island running GIF missing at ${gifSrc}`);
  }
  if (!fs.existsSync(soundsSrc)) {
    throw new Error(`[forge] macOS agent island sounds missing at ${soundsSrc}`);
  }
  if (!fs.existsSync(mascotsSrc)) {
    throw new Error(`[forge] macOS agent island mascots missing at ${mascotsSrc}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'agent island helper',
  );
  fs.copyFileSync(gifSrc, gifDest);
  fs.rmSync(soundsDest, { recursive: true, force: true });
  fs.cpSync(soundsSrc, soundsDest, { recursive: true });
  fs.rmSync(mascotsDest, { recursive: true, force: true });
  fs.cpSync(mascotsSrc, mascotsDest, { recursive: true });
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS agent island helper (${swiftArchLabel(arch, MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacComputerPermissionGuideHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'computer-permission-guide',
    'macos-computer-permission-guide-helper.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'computer-permission-guide');
  const dest = path.join(destDir, 'xdt-macos-computer-permission-guide-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS computer permission guide helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'computer permission guide helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS computer permission guide helper (${swiftArchLabel(arch, MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacSessionDragReleaseHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'session-drag-release',
    'macos-session-drag-release-helper.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'session-drag-release');
  const dest = path.join(destDir, 'xdt-macos-session-drag-release-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS session drag release helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'session drag release helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS session drag release helper (${swiftArchLabel(arch, MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacMenubarHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const srcDir = path.join(__dirname, 'native', 'menubar');
  const src = path.join(srcDir, 'macos-menubar-helper.swift');
  const destDir = path.join(__dirname, 'resources', 'tools', 'menubar');
  const dest = path.join(destDir, 'xdt-macos-menubar-helper');
  const assets = [
    'wordmark-light.png',
    'wordmark-dark.png',
    'BarlowCondensed-Light.ttf',
    'BarlowCondensed-Medium.ttf',
    'BarlowCondensed-SemiBold.ttf',
  ];
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS menu bar helper source missing at ${src}`);
  }
  for (const asset of assets) {
    if (!fs.existsSync(path.join(srcDir, asset))) {
      throw new Error(`[forge] macOS menu bar helper asset missing: ${asset}`);
    }
  }
  fs.mkdirSync(destDir, { recursive: true });
  const infoPlistPath = `${dest}.Info.plist`;
  const infoPlist = fs.readFileSync(path.join(srcDir, 'Info.plist'), 'utf8')
    .replace('$(PRODUCT_BUNDLE_IDENTIFIER)', `${CINDY_APP_ID}.menubar`);
  fs.writeFileSync(infoPlistPath, infoPlist, 'utf8');
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET,
    ['-O', '-parse-as-library',
      '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', infoPlistPath],
    'menu bar helper',
  );
  for (const asset of assets) fs.copyFileSync(path.join(srcDir, asset), path.join(destDir, asset));
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS menu bar helper (${swiftArchLabel(arch, MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

const makers: ForgeConfig['makers'] = [
  new MakerZIP({}, ['darwin']),
  new CindyMakerDeb(
    {
      sharedMimeInfoXml: path.join(__dirname, 'resources', 'linux', 'cindy-mime.xml'),
      options: {
        categories: ['Development'],
        icon: path.join(__dirname, 'resources', 'icon.png'),
        mimeType: linuxDesktopMimeTypes(allDeepLinkSchemes()),
        maintainer: 'Lizi <feedback@cindy.app>',
        name: CINDY_EXE.toLowerCase(),
        bin: CINDY_EXE,
        productName: CINDY_EXE,
        recommends: linuxDebRecommends(),
      },
    },
    ['linux'],
  ),
];
if (isWin) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const MakerNSIS = require('@felixrieseberg/electron-forge-maker-nsis').default;
  makers.unshift(
    new MakerNSIS({
      getAppBuilderConfig: async () => ({
        directories: {
          buildResources: path.join(__dirname, 'resources'),
        },
        win: {
          signingHashAlgorithms: ['sha256'],
          sign: async (cfg: { path: string }) => {
            const signCmd = process.env.CINDY_WIN_SIGN_CMD;
            if (!signCmd) {
              console.log(
                `[forge:nsis:sign] CINDY_WIN_SIGN_CMD not set — skipping ${path.basename(cfg.path)}`,
              );
              return;
            }
            signOneWindowsPeWithExternalCommand(cfg.path, signCmd);
          },
        },
        appId: CINDY_APP_ID,
        productName: CINDY_EXE,
        extraMetadata: { description: BRAND_IDENTITY.displayName },
        nsis: {
          oneClick: false,
          allowElevation: true,
          allowToChangeInstallationDirectory: false,
          installerIcon: 'resources/icon.ico',
          uninstallerIcon: 'resources/icon.ico',
          createDesktopShortcut: 'always',
          createStartMenuShortcut: true,
          shortcutName: CINDY_EXE,
          runAfterFinish: true,
          include: 'resources/installer.nsh',
        },
      }),
    }),
  );
}

const config: ForgeConfig = {
  packagerConfig: {
    asar: {
      unpack:
        '**/{@img/{sharp-libvips-*,sharp-win32-*},@koromix/koffi-{win32,darwin}-*,native/sqlite-vec,node-pty,sherpa-onnx-{darwin,win,linux}-*}/**',
    },
    name: CINDY_EXE,
    executableName: CINDY_EXE,
    appBundleId: CINDY_APP_ID,
    win32metadata: {
      CompanyName: 'XD',
      ProductName: 'Cindy',
      FileDescription: BRAND_IDENTITY.displayName,
    },
    icon: 'resources/icon',
    protocols: [
      { name: 'Cindy Deep Link', schemes: [...allDeepLinkSchemes()] },
    ],
    extendInfo: {
      NSMicrophoneUsageDescription: 'Cindy uses the microphone for voice input and screen recordings.',
      NSSpeechRecognitionUsageDescription:
        'Cindy uses on-device speech recognition for fast voice input preview and offline fallback.',
      NSAudioCaptureUsageDescription: 'Cindy captures computer audio for screen recordings and your connected remote desktop.',
      NSDesktopFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files on your Desktop.",
      NSDocumentsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Documents folder.",
      NSDownloadsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Downloads folder.",
      NSAppleEventsUsageDescription:
        'Cindy uses Apple Events to read Contacts you import and to add or update Contacts you explicitly export.',
      NSContactsUsageDescription:
        'Cindy accesses Contacts only when you import them or explicitly export additions or updates.',
      NSLocalNetworkUsageDescription:
        'Cindy uses your local network to connect directly, with encryption, to your other devices signed in to the same account.',
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: 'Folder',
          CFBundleTypeRole: 'Editor',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: ['public.folder'],
        },
        {
          CFBundleTypeName: 'Cindy Cartridge',
          CFBundleTypeRole: 'Viewer',
          LSHandlerRank: 'Owner',
          LSItemContentTypes: [`${CINDY_UTI_PREFIX}.cindy`],
          CFBundleTypeExtensions: ['cindy'],
        },
      ],
      UTExportedTypeDeclarations: [
        {
          UTTypeIdentifier: `${CINDY_UTI_PREFIX}.cindy`,
          UTTypeDescription: 'Cindy Cartridge',
          UTTypeConformsTo: ['public.data'],
          UTTypeTagSpecification: {
            'public.filename-extension': ['cindy'],
            'public.mime-type': ['application/x-xd-cindy'],
          },
        },
        {
          UTTypeIdentifier: `${CINDY_UTI_PREFIX}.cshare`,
          UTTypeDescription: 'Cindy Session Share',
          UTTypeConformsTo: ['public.data'],
          UTTypeTagSpecification: {
            'public.filename-extension': ['cshare'],
            'public.mime-type': ['application/x-xd-cshare'],
          },
        },
      ],
    },
    extendHelperInfo: {
      NSMicrophoneUsageDescription: 'Cindy uses the microphone for voice input and screen recordings.',
      NSSpeechRecognitionUsageDescription:
        'Cindy uses on-device speech recognition for fast voice input preview and offline fallback.',
      NSAudioCaptureUsageDescription: 'Cindy captures computer audio for screen recordings and your connected remote desktop.',
      NSDesktopFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files on your Desktop.",
      NSDocumentsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Documents folder.",
      NSDownloadsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Downloads folder.",
    },
    extraResource: extraResourcesForTarget(requestedTargetPlatform(), requestedTargetArch()),
    ...DESKTOP_TARGET_VERSION.packager,
    afterCopyExtraResources: [
      (buildPath, _electronVersion, platform, _arch, callback) => {
        try {
          const resources = packagedResourcesPath(buildPath, platform);
          prunePackagedMigrationSnapshots(resources);
          stageBetaRecoveryMetadata(resources);
          if (platform === 'darwin' || platform === 'mas') {
            stageMacPermissionLocales(resources);
          }
          callback();
        } catch (err) {
          callback(err as Error);
        }
      },
    ],
    afterCopy: [
      (buildPath, electronVersion, platform, arch, callback) => {
        (async () => {
          try {
            bundleNativeDeps(buildPath, platform, arch);
            await rebuildNativeDepsInPackage(buildPath, electronVersion, platform, arch);
            copySqliteVecBinary(buildPath, platform, arch);
            callback();
          } catch (err) {
            callback(err as Error);
          }
        })();
      },
    ],
  },
  rebuildConfig: {},
  hooks: {
    generateAssets: async (_config, platform, arch) => {
      if (process.platform !== 'win32' || platform !== 'win32') return;
      const source = path.join(__dirname, 'native', 'file-preview');
      const result = spawnSync(process.execPath, [
        _require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--release', '--arch=' + arch,
      ], { cwd: source, stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Windows Shell preview helper build failed');
      const dest = path.join(__dirname, 'resources', 'tools', 'file-preview');
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(path.join(source, 'build', 'Release', 'cindy-file-preview.exe'), path.join(dest, 'cindy-file-preview.exe'));
    },
    prePackage: async (_forgeConfig, platform, arch) => {
      const targetPlatform = requestedTargetPlatform();
      const targetArch = requestedTargetArch();
      if (REMOTE_DAEMON_RELEASE_DIR && REMOTE_DAEMON_RESOURCE) {
        await stageRemoteDaemonExtraResource(REMOTE_DAEMON_RELEASE_DIR, REMOTE_DAEMON_RESOURCE, {
          platform: targetPlatform,
          arch: targetArch,
        });
      }
      stageCindySourceMetadata();
      if (targetPlatform === 'win32') {
        if (targetArch !== 'x64' && targetArch !== 'arm64') {
          throw new Error(
            `[forge] Windows updater app-local Runtime supports x64 and arm64 only; unsupported target arch: ${targetArch}`,
          );
        }
        const runtimeManifest = validateBundledWindowsUpdaterRuntime(
          windowsUpdaterRuntimeSourceResourcesPath(__dirname, targetArch),
          targetArch,
        );
        console.log(
          `[forge:prePackage] verified Windows updater app-local Runtime ${runtimeManifest.version} ${runtimeManifest.architecture}`,
        );
        buildCindyUpdater(targetArch);
      }
      stageRipgrep(targetPlatform, targetArch);
      stageAndroidPlatformTools(targetPlatform, targetArch);
      buildWindowsVoiceInputFunctionKeyListener(targetPlatform, targetArch);
      buildMacVoiceInputTextInsertionHelper(platform, arch);
      buildMacXboxGamepadHelper(platform, arch);
      buildWindowsGamepadHelper(platform, arch);
      buildLinuxXboxGamepadHelper(platform, arch);
      buildWindowsAtomicRenameHelper(platform, arch);
      if (platform === 'win32') {
        const { buildWindowsDirectoryPin } = _require('./native/windows-directory-pin/build.cjs');
        buildWindowsDirectoryPin(path.join(__dirname, 'resources/tools/windows-directory-pin/directory_pin.node'), arch);
      }
      buildWindowsTaskbarAddon(platform, arch);
      if (platform === 'win32') {
        const result = spawnSync(process.execPath, [
          path.join(__dirname, 'native/windows-process-job/build.mjs'), arch,
          path.join(__dirname, 'resources/windows-process-job/cindy-windows-process-job.node'),
        ], { stdio: 'inherit', windowsHide: true });
        if (process.platform !== 'win32' || result.error || result.status !== 0) {
          throw new Error('[forge] Windows process job addon build failed');
        }
      }
      if (platform === 'linux' || platform === 'darwin') {
        const result = spawnSync(process.execPath, [
          path.join(__dirname, 'native/posix-process-group/build.mjs'), platform, arch,
          path.join(__dirname, 'resources/posix-process-group', `${platform}-${arch}`, 'cindy-posix-process-group.node'),
        ], { stdio: 'inherit' });
        if (result.error || result.status !== 0) {
          throw new Error('[forge] POSIX process group addon build failed');
        }
      }
      if (platform === 'linux' || platform === 'darwin') {
        const result = spawnSync(process.execPath, [
          path.join(__dirname, 'native/posix-scope-launcher/build.mjs'), platform, arch,
          path.join(__dirname, 'resources/posix-scope-launcher', `${platform}-${arch}`, 'cindy-posix-scope-launcher'),
        ], { stdio: 'inherit' });
        if (result.error || result.status !== 0) throw new Error('[forge] POSIX scope launcher build failed');
      }
      stageAgentNetNative(platform, arch);
      if (platform === 'darwin') {
        const desktopBlurBuild = spawnSync(
          process.execPath,
          [path.join(__dirname, 'native/desktop-blur/build.mjs'),
            path.join(__dirname, 'resources/tools/desktop-blur/cindy-desktop-blur.node'), arch],
          { stdio: 'inherit' },
        );
        if (desktopBlurBuild.error || desktopBlurBuild.status !== 0)
          throw new Error('Native desktop blur build failed');
        const loginItemBuild = spawnSync(process.execPath, [
          path.join(__dirname, 'native/login-item/build.mjs'),
          path.join(__dirname, 'resources/tools/login-item/cindy-login-item.node'), arch,
        ], { stdio: 'inherit' });
        if (loginItemBuild.error || loginItemBuild.status !== 0)
          throw new Error('Native login item build failed');
        const trackpadBuild = spawnSync(
          process.execPath,
          [
            path.join(__dirname, 'native/trackpad/build.mjs'),
            path.join(__dirname, 'resources/tools/trackpad/cindy-trackpad.node'),
            arch,
          ],
          { stdio: 'inherit' },
        );
        if (trackpadBuild.error || trackpadBuild.status !== 0)
          throw new Error('Native trackpad build failed');
        const macCaptureBuild = spawnSync(
          process.execPath,
          [path.join(__dirname, 'native/remote-desktop/build-macos-gpu.mjs'),
            path.join(__dirname, 'resources/tools/remote-desktop/cindy-macos-gpu.node'), arch],
          { stdio: 'inherit' },
        );
        if (macCaptureBuild.error || macCaptureBuild.status !== 0)
          throw new Error('Mac desktop texture capture build failed');
        runAgentActivityBuild([
          'addon',
          path.join(__dirname, 'resources/tools/agent-island/cindy-agent-activity.node'),
          arch,
        ]);
        runDesktopWidgetsBuild([
          'addon',
          path.join(__dirname, 'resources/tools/desktop-widgets/cindy-desktop-widgets.node'),
          arch,
        ]);
      }
      buildMacVoiceInputModifierShortcutListener(platform, arch);
      buildMacVoiceInputSpeechRecognitionHelper(platform, arch);
      buildLinuxVoiceInputHelper(platform);
      stageLinuxWaylandShortcutsHelper(platform);
      buildMacAgentIslandHelper(platform, arch);
      buildMacComputerPermissionGuideHelper(platform, arch);
      buildMacSessionDragReleaseHelper(platform, arch);
      buildMacMenubarHelper(platform, arch);
      buildRemoteDesktopInput(platform, arch);
      buildRegionScreenshotHelper(platform, arch);
    },
    postPackage: async (_forgeConfig, opts) => {
      try {
        for (const buildPath of opts.outputPaths) {
          stageLinuxBuildInfo(
            buildPath,
            opts.platform,
            opts.arch,
            DESKTOP_TARGET_VERSION.version,
            CINDY_REGION,
          );
          const noticeName = stagePackagedThirdPartyNotices(buildPath, opts.platform);
          console.log(`[forge:postPackage] staged ${noticeName} + restricted component disclosure`);
          signPackagedWindowsBinaries(buildPath, {
            executableName: CINDY_EXE,
            platform: opts.platform,
          });
          if (opts.platform === 'win32' && REMOTE_DAEMON_RESOURCE) {
            await refreshWindowsDaemonDigest(buildPath);
          }
          applyMacPackagedDisplayName(buildPath, opts.platform);
          await applyMacUniqueExecutableUuid(buildPath, opts.platform);
          installMacAgentActivityExtension(buildPath, opts.platform, opts.arch);
          installMacDesktopWidgetsExtension(buildPath, opts.platform, opts.arch);
          const managed = managedHostBuild(process.env.CINDY_FORGE_HANDOVER);
          if (managed) {
            const resources = packagedResourcesPath(buildPath, opts.platform);
            await stageManagedHost(managed, resources, {
              platform: opts.platform, arch: opts.arch, version: DESKTOP_TARGET_VERSION.version, region: CINDY_REGION,
            }, () => desktopMain(resources, _require('@electron/asar').extractFile));
          }
        }
      } finally {
        removeCindySourceMetadata();
      }
    },
  },
  makers,
  plugins: [
    new PersonalNativeLaunchPlugin({}),
    ...(usePrebuiltPersonalInterface ? [] : [serializeCiVitePackaging(new VitePlugin({
      concurrent: !isDev && !serialCiVite,
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/main/localDb/worker/dbWorker.ts',
          config: 'vite.db-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/localDb/dbSlimmingMaintenanceProcess.ts',
          config: 'vite.db-slimming-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/localDb/betaProbeProcess.ts',
          config: 'vite.db-slimming-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/libraryDbWorker.ts',
          config: 'vite.library-db-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/im/wechat/silkWorker.ts',
          config: 'vite.silk-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/voice-input/speaker/speakerGateWorker.ts',
          config: 'vite.speaker-gate-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/voice-input/local-asr/localAsrWorker.ts',
          config: 'vite.speaker-gate-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/im/imessage/archiveWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/session-import/importDirectoryProcess.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-media/composerPreviewWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/bot-import/openclawCronWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/releaseVerifyWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/maker-host/claudeCliStatusWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/performance-trace/traceRedactionWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/worktree/recoveryArchiveWorker.ts',
          config: 'vite.recovery-archive-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/process-monitor/windowsProcessScanWorker.ts',
          config: 'vite.process-scan-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts',
          config: 'vite.forge-icon-conversion-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-media/largeImageProcess.ts',
          config: 'vite.forge-icon-conversion-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-media/svgPreviewProcess.ts',
          config: 'vite.forge-icon-conversion-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts',
          config: 'vite.review-pdf-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/spreadsheetPreviewUtilityProcess.ts',
          config: 'vite.spreadsheet-preview-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/docxPreviewUtilityProcess.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/windowsBadgeRenderProcess.ts',
          config: 'vite.windows-badge-process.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/doc-tools/readSheetUtilityProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/skillhub/customizationScanProcess.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/path-watch-host/pathWatchProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/watcher-host/watcherHostProcess.ts',
          config: 'vite.watcher-host.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/worklouder-codex/workLouderCodexHostProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/piSubagentRunnerProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/forgeScaffoldWorkerProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/ghostSnapshotWorkerProcess.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/desktopCapturePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/regionScreenshotPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/regionScreenshotPinPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/regionScreenshotEditorPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/recordingPreviewPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/resourceUsagePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/quotaTrayPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/cloudLoginWindowPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/remoteDesktopViewerPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/voiceInputOverlayPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/deviceTerminalPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/sidebarWindowPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/browserCommentPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/browserPopupSwipePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/ghostPagePreload.ts',
          config: 'vite.ghost-preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/ghostPreload.ts',
          config: 'vite.ghost-preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        { name: 'desktop_capture', config: 'vite.capture.config.ts' },
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }), serialCiVite)]),
    ...(isDev
      ? []
      : [
          new FusesPlugin({
            version: FuseVersion.V1,
            [FuseV1Options.RunAsNode]: false,
            [FuseV1Options.EnableCookieEncryption]: true,
            [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
            [FuseV1Options.EnableNodeCliInspectArguments]: false,
            [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
            [FuseV1Options.OnlyLoadAppFromAsar]: true,
          }),
        ]),
  ],
};

export default config;
