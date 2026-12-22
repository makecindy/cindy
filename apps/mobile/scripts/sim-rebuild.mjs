#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mobileClientBundleEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import {
  resolvePnpmInvocation,
  usablePnpmExecPath,
} from '../../../scripts/shared/pnpm-invocation.mjs';
import { ensureMobileEnv, formatMobileEnvStatus } from './ensure-mobile-env.mjs';
import { computeFingerprintReport, parseFingerprintCliOutput } from './ci-fingerprint.mjs';
import {
  extractMobileDevRegionArgs,
  withLocalMobileRegionConfig,
} from './lib/mobile-dev-region.mjs';
import {
  ensureMobileLocalRegionConfig,
  formatMobileLocalConfigStatus,
} from './lib/mobile-local-config.mjs';
import { podInstallBounded, inspectIOSBuildTools, withUserGemPodOnPath, withUserCargoOnPath, COCOAPODS_SETUP_HINT } from './sim-pod-install.mjs';
import { computeSimulatorNativeFingerprint, inspectSimulatorNativeIdentity } from './lib/sim-native-identity.mjs';
import { ensureWindowsAndroidEmulator, resolveAndroidSdkTools } from './lib/android-simulator.mjs';
import { resolveJavaRuntimeEnv } from './java-runtime-env.mjs';
import {
  gitSourceIdentity,
  probeMetroOwnership,
} from './sim-metro.mjs';

import { applySimMockArg, readSimEnvironment } from './lib/sim-environment.mjs';
import { extractSimWhoamiUdidArgs, resolveMobileSimulatorBundleId, classifySimMetroListener, validateSimMetroIdentity, resolveSimulatorDeviceSets, selectBootedSimulator, findSimulatorDeviceSet, simctlArgs, simulatorBackendNotice } from './lib/sim-whoami.mjs';

const mobileDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const worktreeRoot = resolve(mobileDir, '../..');
const iosDir = join(mobileDir, 'ios');
const buildDir = join(iosDir, 'build');
const { region, passthrough } = extractMobileDevRegionArgs(applySimMockArg(process.argv.slice(2)));
const clean = passthrough.includes('--clean');
const forceBuild = passthrough.includes('--force-build');
const buildOnly = passthrough.includes('--build-only');
const { simulatorUdid } = extractSimWhoamiUdidArgs(passthrough);
const localConfigResult = ensureMobileLocalRegionConfig({ mobileDir });
const localConfigStatus = formatMobileLocalConfigStatus(localConfigResult, worktreeRoot);
if (localConfigStatus) console.log(localConfigStatus);
const buildEnv = withLocalMobileRegionConfig(
  mobileClientBundleEnv({ authRegion: region }),
);
const devProcessEnv = { ...process.env, ...buildEnv };

const appCacheRoot = join(homedir(), 'Library/Caches/xdt-maker/sim-app-cache');
const APP_CACHE_KEEP = 4;
const APP_CACHE_PRUNE_MIN_AGE_MS = 30 * 60_000;

const envResult = ensureMobileEnv({ mobileDir, authRegion: region, endpointEnv: buildEnv });
console.log(formatMobileEnvStatus(envResult, worktreeRoot));
console.log(`==> Mobile dev region: ${region}`);
const envChanged = envResult.created || envResult.addedKeys.length > 0;

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { stdio: 'inherit', cwd: mobileDir, env: devProcessEnv, ...opts });
const capture = (cmd, args) =>
  execFileSync(cmd, args, { cwd: mobileDir, env: devProcessEnv, encoding: 'utf8' }).trim();
function pnpmInvocation(args) {
  return resolvePnpmInvocation(args, {
    npmExecPath: usablePnpmExecPath(process.env.npm_execpath, existsSync),
  });
}

function runPnpm(args, opts = {}) {
  const invocation = pnpmInvocation(args);
  return run(invocation.command, invocation.args, {
    ...opts,
    shell: invocation.shell,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    env: { ...devProcessEnv, ...(invocation.env ?? {}), ...(opts.env ?? {}) },
  });
}

function capturePnpm(args) {
  const invocation = pnpmInvocation(args);
  return execFileSync(invocation.command, invocation.args, {
    cwd: mobileDir,
    env: { ...devProcessEnv, ...(invocation.env ?? {}) },
    encoding: 'utf8',
    shell: invocation.shell,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  }).trim();
}

if (process.platform === 'win32') {
  await rebuildAndroidSimulator();
  process.exit(process.exitCode ?? 0);
}

let deviceSet = null;
if (!buildOnly) {
  let selected;
  try {
    selected = selectBootedSimulator(resolveSimulatorDeviceSets(), (set) =>
      capture('xcrun', simctlArgs(set, ['list', 'devices', 'booted'])), simulatorUdid);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
  const backendNotice = simulatorBackendNotice({
    ...selected, simulatorUdid,
    listDevices: (set) => capture('xcrun', simctlArgs(set, ['list', 'devices'])),
  });
  if (backendNotice) {
    console.log(`⚠️ ${backendNotice.message}`);
    backendNotice.reusable?.forEach((line) => console.log(`   ${line}`));
  }
  if (selected.targetBooted.length !== 1) {
    console.error('✗ 需要唯一的已启动模拟器；多设备时传 --udid，指定设备必须已启动。');
    process.exit(1);
  }
  deviceSet = selected.deviceSet;
  console.log(`==> 目标模拟器(${deviceSet.name}):${selected.targetBooted[0].trim()}`);
} else if (simulatorUdid) {
  try {
    deviceSet = findSimulatorDeviceSet(resolveSimulatorDeviceSets(), (set) =>
      capture('xcrun', simctlArgs(set, ['list', 'devices'])), simulatorUdid);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
}

async function ensureMetroOwnershipBeforeLaunch(packageName) {
  const ownership = probeMetroOwnership(8081);
  const { envFingerprint } = readSimEnvironment(mobileDir, buildEnv);
  const verdict = validateSimMetroIdentity({
    listener: classifySimMetroListener({ cwd: ownership?.cwd, source: ownership?.source, targetWorktree: worktreeRoot }),
    currentSource: gitSourceIdentity(worktreeRoot), runningSource: ownership?.source,
    currentRegion: region, runningRegion: ownership?.region,
    currentEnvFingerprint: envFingerprint, runningEnvFingerprint: ownership?.envFingerprint,
    envChanged,
  });
  if (verdict.healthy) return true;
  console.error(`Native package installed (${packageName}); launch blocked: ${verdict.code}.`);
  const mock = readSimEnvironment(mobileDir, buildEnv).uiMock ? ' --mock' : '';
  console.error(`Run pnpm mobile:sim:start -- --region=${region}${mock}, then mobile:sim:whoami with the same options.`);
  process.exitCode = 1;
  return false;
}

async function rebuildAndroidSimulator() {
  const androidTools = process.platform === 'win32'
    ? resolveAndroidSdkTools({
      env: devProcessEnv,
      platform: process.platform,
      requireTools: !buildOnly,
    })
    : null;
  const emulator = buildOnly
    ? { serial: null, adb: null, sdkRoot: androidTools?.sdkRoot }
    : await ensureWindowsAndroidEmulator({ port: 8081 });
  const sdkRoot = emulator.sdkRoot ?? androidTools?.sdkRoot;
  const androidDir = join(mobileDir, 'android');
  const javaEnv = resolveJavaRuntimeEnv({
    ...devProcessEnv,
    ...(sdkRoot ? { ANDROID_SDK_ROOT: sdkRoot, ANDROID_HOME: sdkRoot } : {}),
  });
  console.log('› Android expo prebuild (debug development client)');
  runPnpm(['exec', 'expo', 'prebuild', '--platform', 'android', '--no-install']);

  const gradle = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  console.log('› Android gradle assembleDebug');
  if (process.platform === 'win32') {
    run('cmd.exe', ['/d', '/s', '/c', '.\\gradlew.bat assembleDebug -Pexpo.android.cmakeObjectPathMax=0 --init-script ..\\scripts\\sim-windows-native.gradle'], {
      cwd: androidDir,
      env: javaEnv,
      windowsVerbatimArguments: true,
    });
  } else {
    run(gradle, ['assembleDebug'], { cwd: androidDir, env: javaEnv });
  }

  const apk = join(androidDir, 'app/build/outputs/apk/debug/app-debug.apk');
  if (!existsSync(apk)) {
    throw new Error(`prebuild/gradle 后未找到 Android debug APK: ${apk}`);
  }
  const config = JSON.parse(capturePnpm(['exec', 'expo', 'config', '--type', 'public', '--json']));
  const packageName = config?.android?.package;
  if (typeof packageName !== 'string' || !packageName.trim()) {
    throw new Error(`Expo config 缺少 android.package(region=${region})`);
  }
  if (buildOnly) {
    console.log(`✓ Android --build-only 完成: ${apk}`);
    return;
  }
  const { adb, serial } = emulator;
  const target = ['-s', serial];
  if (clean) {
    try {
      run(adb, [...target, 'uninstall', packageName]);
    } catch {
      console.log('  (没有可卸载的旧 Android 包,跳过)');
    }
  }
  console.log(`› 安装 Android debug 包到 ${serial}`);
  run(adb, [...target, 'install', '-r', apk]);
  run(adb, [...target, 'shell', 'am', 'force-stop', packageName]);
  if (!await ensureMetroOwnershipBeforeLaunch(packageName)) return;
  run(adb, [...target, 'shell', 'monkey', '-p', packageName, '1']);
  console.log(`\n✓ 完成: ${packageName} 已安装并发送启动请求；尚未验证页面显示。JS 改动直接由 Metro Fast Refresh 提供。`);
}

const simArch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
console.log('› 解析目标 App 身份…');
const expectedBundleId = resolveMobileSimulatorBundleId(region);
console.log(`==> Worktree: ${worktreeRoot}; region=${region}; bundleId=${expectedBundleId}; arch=${simArch}`);
console.log('› 计算原生兼容指纹（最长 120s）…');
let expectedNativeFingerprint = computeSimulatorNativeFingerprint(mobileDir, devProcessEnv);

function assertNativeIdentity(appPath) {
  const verdict = inspectSimulatorNativeIdentity({ appPath, expectedFingerprint: expectedNativeFingerprint });
  if (!verdict.healthy) throw new Error(`${verdict.code}: 原生产物与当前依赖不匹配，不能交付测试。请用 --force-build 重新构建。`);
}

let fingerprintHash = null;
try {
  console.log('› 计算 native fingerprint(产物缓存键，最长 120s)…');
  fingerprintHash = computeFingerprintReport(mobileDir, {
    platforms: ['ios'],
    run: runFingerprintWithCurrentEnv,
  }).platforms.ios;
} catch (error) {
  console.warn(`  fingerprint 计算失败(${error.message}),回退完整构建(本次不读写产物缓存)。`);
}
const cacheDir = fingerprintHash ? join(appCacheRoot, `ios-${simArch}-${fingerprintHash}`) : null;

let app = null;
let cache = { code: forceBuild ? 'cache-bypassed' : 'cache-fingerprint-unavailable', app: null };
if (cacheDir && !forceBuild) {
  cache = readAppCacheEntry(cacheDir, simArch);
  if (cache.app) {
    console.log(`✓ fingerprint 命中产物缓存(${fingerprintHash.slice(0, 12)}…),跳过 prebuild / pod / xcodebuild。`);
    console.log('  (改了原生层但怀疑缓存不对时,用 --force-build 强制重编。)');
    utimesSync(cacheDir, new Date(), new Date());
    app = cache.app;
  }
}
console.log(`SIM_CACHE=${JSON.stringify({ ...cache, directory: cacheDir, root: appCacheRoot, fingerprint: fingerprintHash })}`);

if (!app) {
  console.log(`› 缓存不可复用（${cache.code}），检查 iOS 构建工具链…`);
  const podEnv = withUserGemPodOnPath({ env: devProcessEnv });
  if (podEnv !== devProcessEnv) {
    devProcessEnv.PATH = podEnv.PATH;
    console.log('  pod 不在 PATH，使用用户 gem 目录中的 CocoaPods（仅本次构建）。');
  }
  const cargoEnv = withUserCargoOnPath({ env: devProcessEnv });
  if (cargoEnv !== devProcessEnv) {
    devProcessEnv.PATH = cargoEnv.PATH;
    console.log('  cargo 不在 PATH，使用用户 Cargo 目录中的工具链（仅本次构建）。');
  }
  const preflight = inspectIOSBuildTools({ env: devProcessEnv });
  console.log(`SIM_BUILD_PREFLIGHT=${JSON.stringify(preflight)}`);
  if (!preflight.healthy) {
    console.error(`✗ IOS_BUILD_TOOLS_UNAVAILABLE: ${preflight.checks.filter((check) => !check.healthy).map((check) => `${check.tool}=${check.code}`).join(', ')}；尚未执行 prebuild / pod install / xcodebuild。`);
    if (preflight.checks.some((check) => check.tool === 'pod' && !check.healthy)) console.error(COCOAPODS_SETUP_HINT);
    console.error('先按 docs/dev-rules/environment-setup.md 修复上述工具，再用相同 region / UDID / --mock 参数重试；不要改用其他 App 身份。');
    process.exit(1);
  }
  console.log('› expo prebuild(把 app.json / plugins / Pods 的 native 改动应用进 ios/,不含 pod install)…');
  run('pnpm', ['exec', 'expo', 'prebuild', '-p', 'ios', '--no-install']);
  console.log('› pod install(本地 specs 优先,输出空转看门狗兜底)…');
  try {
    await podInstallBounded({ iosDir, env: devProcessEnv });
  } catch (error) {
    console.error(`✗ ${error.message}`);
    if (!error.podMissing) {
      console.error('  多为网络/代理问题(CocoaPods CDN / prebuilt 产物源不可达)。检查网络后重试;specs 缓存在 ~/.cocoapods/。');
    }
    process.exit(1);
  }

  const workspace = existsSync(iosDir)
    ? readdirSync(iosDir).find((f) => f.endsWith('.xcworkspace'))
    : undefined;
  if (!workspace) {
    console.error('✗ prebuild 后仍未生成 .xcworkspace,请检查 expo prebuild 输出。');
    process.exit(1);
  }
  const scheme = workspace.replace(/\.xcworkspace$/, '');

  const exactDestination = simulatorUdid && !deviceSet?.path;
  const simulatorDestination = exactDestination
    ? `platform=iOS Simulator,id=${simulatorUdid}`
    : 'generic/platform=iOS Simulator';
  console.log(`› 编译 ${scheme}(${exactDestination ? 'exact' : 'generic'} iOS Simulator destination)…`);
  run('xcodebuild', [
    '-workspace', join(iosDir, workspace),
    '-scheme', scheme,
    '-configuration', 'Debug',
    '-destination', simulatorDestination,
    '-derivedDataPath', buildDir,
    `ARCHS=${simArch}`,
    'build',
  ]);

  app = join(buildDir, 'Build/Products/Debug-iphonesimulator', `${scheme}.app`);
  if (!existsSync(app)) {
    console.error(`✗ 没找到产物 ${app}`);
    process.exit(1);
  }
  assertBundleIdentity(app);
  expectedNativeFingerprint = computeSimulatorNativeFingerprint(mobileDir, devProcessEnv);
  assertNativeIdentity(app);
  let storeCacheDir = cacheDir;
  if (cacheDir) {
    try {
      const postBuildFingerprint = computeFingerprintReport(mobileDir, {
        platforms: ['ios'],
        run: runFingerprintWithCurrentEnv,
      }).platforms.ios;
      if (postBuildFingerprint && postBuildFingerprint !== fingerprintHash) {
        console.warn(
          `  prebuild 后 native fingerprint 变化(${fingerprintHash.slice(0, 12)}… → ${postBuildFingerprint.slice(0, 12)}…),按实际产物指纹写入缓存。`,
        );
        storeCacheDir = join(appCacheRoot, `ios-${simArch}-${postBuildFingerprint}`);
      }
    } catch (error) {
      console.warn(`  构建后 fingerprint 复核失败(${error.message}),跳过写入产物缓存。`);
      storeCacheDir = null;
    }
  }
  if (storeCacheDir) storeAppCacheEntry(storeCacheDir, scheme, app, readAppBundleIdentifier(app));
}

assertAppSupportsArchitecture(app, simArch);
assertBundleIdentity(app);
assertNativeIdentity(app);

const bundleId = readAppBundleIdentifier(app);

if (buildOnly) {
  console.log(`\n✓ --build-only 完成:产物在 ${app}${cacheDir ? '(已入 fingerprint 缓存)' : ''}。未安装到模拟器。`);
  process.exit(0);
}

if (clean) {
  console.log('› --clean:卸载旧包…');
  try {
    run('xcrun', simctlArgs(deviceSet, ['uninstall', simulatorUdid ?? 'booted', bundleId]));
  } catch {
    console.log('  (没有可卸载的旧包,跳过)');
  }
}
console.log('› 安装到 booted 模拟器…');
run('xcrun', simctlArgs(deviceSet, ['install', simulatorUdid ?? 'booted', app]));
assertNativeIdentity(capture('xcrun', simctlArgs(deviceSet, ['get_app_container', simulatorUdid ?? 'booted', bundleId, 'app'])).trim());

if (!await ensureMetroOwnershipBeforeLaunch(bundleId)) process.exit(1);
console.log('› 启动…');
run('xcrun', simctlArgs(deviceSet, ['launch', simulatorUdid ?? 'booted', bundleId]));
console.log(`\n✓ 完成。${bundleId} 已安装并发送启动请求；尚未验证页面显示。改 JS 直接靠 Metro Fast Refresh,不用再跑本脚本。`);

function runFingerprintWithCurrentEnv({ binPath, projectDir, platform }) {
  const result = spawnSync(process.execPath, [binPath, 'fingerprint:generate', '--platform', platform], {
    cwd: resolve(projectDir),
    env: devProcessEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) {
    throw new Error(`fingerprint:generate --platform ${platform} failed: ${result.error?.code ?? `exit ${result.status}`}`);
  }
  return parseFingerprintCliOutput(result.stdout);
}

function readAppCacheEntry(dir, expectedArch) {
  const miss = (code) => ({ code, app: null });
  if (!existsSync(join(dir, 'meta.json'))) return miss('cache-entry-missing');
  try {
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    if (typeof meta.scheme !== 'string' || !meta.scheme) return miss('cache-metadata-invalid');
    const cachedApp = join(dir, `${meta.scheme}.app`);
    if (!existsSync(cachedApp)) return miss('cache-app-missing');
    if (readAppBundleIdentifier(cachedApp) !== expectedBundleId) return miss('cache-bundle-mismatch');
    const architectures = readAppArchitectures(cachedApp);
    if (!architectures.includes(expectedArch)) {
      console.warn(
        `  缓存产物架构不匹配(实际=${architectures.join(',') || '未知'},当前 Simulator 需要=${expectedArch}),忽略并重新构建。`,
      );
      return miss('cache-architecture-mismatch');
    }
    const native = inspectSimulatorNativeIdentity({ appPath: cachedApp, expectedFingerprint: expectedNativeFingerprint });
    if (!native.healthy) return miss(`cache-${native.code}`);
    return { code: 'cache-hit', app: cachedApp };
  } catch {
    return miss('cache-read-failed');
  }
}

function storeAppCacheEntry(dir, scheme, builtApp, builtBundleId) {
  try {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(builtApp, join(dir, `${scheme}.app`), { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(dir, 'meta.json'), `${JSON.stringify({
      scheme,
      bundleId: builtBundleId,
      createdAt: new Date().toISOString(),
    }, null, 2)}\n`);
    pruneAppCache();
    console.log(`› 产物已入 fingerprint 缓存(下次未动原生层的 worktree 可直接复用)。`);
  } catch (error) {
    console.warn(`  产物缓存写入失败(${error.message}),忽略。`);
  }
}

function assertBundleIdentity(appPath) {
  const actual = readAppBundleIdentifier(appPath);
  if (actual !== expectedBundleId) throw new Error(`Native bundle identity mismatch: ${actual}; expected ${expectedBundleId} (${region}).`);
}

function readAppBundleIdentifier(appPath) {
  return readAppInfoValue(appPath, 'CFBundleIdentifier');
}

function readAppArchitectures(appPath) {
  const executableName = readAppInfoValue(appPath, 'CFBundleExecutable');
  return capture('lipo', ['-archs', join(appPath, executableName)])
    .split(/\s+/)
    .filter(Boolean);
}

function assertAppSupportsArchitecture(appPath, expectedArch) {
  const architectures = readAppArchitectures(appPath);
  if (architectures.includes(expectedArch)) return;
  throw new Error(
    `Simulator 产物架构错误:实际=${architectures.join(',') || '未知'},期望=${expectedArch};请检查排除 arm64 的 native pod。`,
  );
}

function readAppInfoValue(appPath, key) {
  return capture('plutil', [
    '-extract',
    key,
    'raw',
    '-o',
    '-',
    join(appPath, 'Info.plist'),
  ]);
}

function pruneAppCache() {
  const entries = readdirSync(appCacheRoot)
    .map((name) => {
      const dir = join(appCacheRoot, name);
      try {
        const stat = statSync(dir);
        return stat.isDirectory() ? { dir, mtimeMs: stat.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of entries.slice(APP_CACHE_KEEP)) {
    if (Date.now() - entry.mtimeMs < APP_CACHE_PRUNE_MIN_AGE_MS) continue;
    rmSync(entry.dir, { recursive: true, force: true });
  }
}
