import { readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { mobileClientBundleEnv } from '../../../../scripts/shared/client-endpoint-build-env.mjs';
import { resolvePnpmInvocation, usablePnpmExecPath } from '../../../../scripts/shared/pnpm-invocation.mjs';
import { extractMobileDevRegionArgs, withLocalMobileRegionConfig } from '../../scripts/lib/mobile-dev-region.mjs';
import { extractSimWhoamiUdidArgs, resolveMobileSimulatorBundleId, selectBootedSimulator, findSimulatorDeviceSet, simctlArgs, simulatorBackendNotice } from '../../scripts/lib/sim-whoami.mjs';
import { inspectIOSBuildTools, withUserCargoOnPath, withUserGemPodOnPath, COCOAPODS_SETUP_HINT } from '../../scripts/sim-pod-install.mjs';

const source = readFileSync(resolve(process.cwd(), 'scripts/sim-rebuild.mjs'), 'utf8');
const start = source.indexOf('const iosDir =');
if (start < 0) throw new Error('sim-rebuild workflow entry missing');
const mobileDir = '/repo/apps/mobile';
const cacheRoot = '/home/test/Library/Caches/xdt-maker/sim-app-cache';
const cacheDir = `${cacheRoot}/ios-arm64-fingerprint`;
const builtApp = `${mobileDir}/ios/build/Build/Products/Debug-iphonesimulator/Cindy.app`;
// 实现按宿主平台 join/delimiter 拼 PATH,测试输入与断言同样如此。
const userGemDir = join('/home/test', '.gem', 'ruby', '2.6.0');
const userGemBin = join(userGemDir, 'bin');
const userCargoBin = join('/home/test', '.cargo', 'bin');
const udid = '11111111-1111-1111-1111-111111111111';

// Execute the real CLI workflow with in-memory filesystem and process boundaries.
// simPodInstall and simNativeIdentity suites cover their real implementations separately.
async function rebuild(options: {
  args?: string[]; platform?: 'darwin' | 'win32'; cached?: boolean; cachedArch?: string;
  fingerprintFailure?: boolean; postBuildFingerprint?: string; metroHealthy?: boolean; builtArch?: string; cindyBooted?: boolean;
  unavailableTool?: string; toolFailure?: string; nativeMismatch?: boolean; podOnlyInUserGem?: boolean; cargoOnlyInUserCargo?: boolean;
} = {}) {
  const cindySet = { name: 'cindy', path: '/home/test/Library/Application Support/BaguetteCindy/devices' };
  const env = { EXPO_PUBLIC_APP_VARIANT: 'beta', npm_execpath: '/tools/pnpm.cjs' };
  const processStub = {
    argv: ['node', 'sim-rebuild.mjs', ...(options.args ?? [])], env,
    platform: options.platform ?? 'darwin', arch: 'arm64', execPath: '/node', exitCode: 0,
    exit(code: number) { throw new Error(`exit:${code}`); },
  };
  const execFileSync = vi.fn((command: string, args: string[], opts: object) => {
    if (options.podOnlyInUserGem && command === 'ruby') return userGemDir;
    if (options.podOnlyInUserGem && command === 'pod' && !(opts as { env?: { PATH?: string } }).env?.PATH?.includes(userGemBin)) {
      throw Object.assign(new Error('spawn pod ENOENT'), { code: 'ENOENT' });
    }
    if (options.cargoOnlyInUserCargo && command === 'cargo' && !(opts as { env?: { PATH?: string } }).env?.PATH?.includes(userCargoBin)) {
      throw Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' });
    }
    if (command === options.unavailableTool) throw Object.assign(new Error('private child output'), { code: options.toolFailure ?? 'ENOENT' });
    if (command === 'pod') return '1.16.2';
    if (command === 'cargo') return 'cargo 1.88.0';
    if (command === 'plutil') return args[1] === 'CFBundleIdentifier' ? 'com.xd.cindy' : 'Cindy';
    if (command === 'lipo') return args[1].startsWith(cacheRoot) ? (options.cachedArch ?? 'arm64') : (options.builtArch ?? 'arm64');
    if (command === '/node' && args.includes('config')) return JSON.stringify({ android: { package: 'com.xd.cindy' } });
    if (command === 'xcrun' && args.includes('get_app_container')) return '/installed/Cindy.app';
    if (command === 'xcrun' && args.includes('list')) {
      const inCindySet = args.includes(cindySet.path);
      return inCindySet === Boolean(options.cindyBooted) ? `iPhone (${udid}) (${args.includes('booted') ? 'Booted' : 'Shutdown'})` : '';
    }
    if (['pnpm', '/node', 'xcodebuild', 'cmd.exe', '/sdk/adb', 'xcrun'].includes(command)) return '';
    throw new Error(`unexpected executable ${command}`);
  });
  let fingerprintCalls = 0;
  const spawnSync = vi.fn((_command: string, _args: string[], _opts: { env: object }) => {
    fingerprintCalls += 1;
    const hash = fingerprintCalls > 1 && options.postBuildFingerprint ? options.postBuildFingerprint : 'fingerprint';
    return { status: 0, stdout: JSON.stringify({ hash }) };
  });
  const podInstallBounded = vi.fn(async () => undefined);
  const rmSync = vi.fn();
  const cpSync = vi.fn();
  const writeFileSync = vi.fn();
  const utimesSync = vi.fn();
  const now = Date.now();
  const cacheEntries = ['recent0', 'recent1', 'recent2', 'recent3', 'young', 'old'];
  const validateSimMetroIdentity = vi.fn(() => ({ healthy: options.metroHealthy !== false, code: 'METRO_OTHER_WORKTREE' }));
  const resolveAndroidSdkTools = vi.fn(() => ({ sdkRoot: '/sdk' }));
  const ensureWindowsAndroidEmulator = vi.fn(async () => ({ sdkRoot: '/sdk', adb: '/sdk/adb', serial: 'emulator-5554' }));
  const javaEnv = { ...env, JAVA_HOME: '/jdk17', ANDROID_SDK_ROOT: '/sdk', ANDROID_HOME: '/sdk' };
  const resolveJavaRuntimeEnv = vi.fn(() => javaEnv);
  const log = vi.fn();
  const execution = runInNewContext(`(async () => { ${source.slice(start)} })()`, {
    mobileDir, worktreeRoot: '/repo', join: posix.join, resolve: posix.resolve, homedir: () => '/home/test',
    process: processStub, console: { log, error: log, warn: log }, execFileSync, spawnSync,
    mobileClientBundleEnv, extractMobileDevRegionArgs, withLocalMobileRegionConfig,
    extractSimWhoamiUdidArgs, selectBootedSimulator, findSimulatorDeviceSet, simctlArgs,
    simulatorBackendNotice: (input: object) => simulatorBackendNotice({ cindyAvailable: true, ...input } as never),
    resolveSimulatorDeviceSets: () => [cindySet, { name: 'system', path: null }],
    resolveMobileSimulatorBundleId: (region: string) => resolveMobileSimulatorBundleId(region, { execFile: () => JSON.stringify({ ios: { bundleIdentifier: 'com.xd.cindy' } }) }),
    resolvePnpmInvocation: (args: string[], opts: object) => resolvePnpmInvocation(args, { ...opts, platform: processStub.platform, execPath: '/node' }),
    usablePnpmExecPath, ensureMobileLocalRegionConfig: () => ({}), formatMobileLocalConfigStatus: () => '',
    ensureMobileEnv: () => ({ created: false, addedKeys: [] }), formatMobileEnvStatus: () => '',
    computeSimulatorNativeFingerprint: () => 'native-fingerprint', inspectSimulatorNativeIdentity: ({ appPath }: { appPath: string }) => ({ healthy: !(options.nativeMismatch && appPath.startsWith(cacheRoot)), code: 'native-mismatch' }),
    inspectIOSBuildTools: (opts: object) => inspectIOSBuildTools({ ...opts, run: execFileSync }), COCOAPODS_SETUP_HINT,
    withUserGemPodOnPath: (opts: object) => withUserGemPodOnPath({ ...opts, run: execFileSync as never, exists: () => true }),
    withUserCargoOnPath: (opts: object) => withUserCargoOnPath({ ...opts, run: execFileSync as never, exists: () => true, homeDir: '/home/test', platform: 'darwin' }),
    computeFingerprintReport: (_dir: string, opts: { run: (input: object) => { hash: string } }) => {
      if (options.fingerprintFailure) throw new Error('fingerprint unavailable');
      return { platforms: { ios: opts.run({ binPath: '/fingerprint/cli.js', projectDir: mobileDir, platform: 'ios' }).hash } };
    },
    parseFingerprintCliOutput: JSON.parse, podInstallBounded,
    existsSync: (path: string) => path === `${cacheDir}/meta.json` ? Boolean(options.cached) : true, mkdirSync: vi.fn(), rmSync, cpSync, writeFileSync, utimesSync,
    readFileSync: (path: string) => {
      if (!options.cached || path !== `${cacheDir}/meta.json`) throw new Error('cache miss');
      return JSON.stringify({ scheme: 'Cindy' });
    },
    readdirSync: (path: string) => path === `${mobileDir}/ios` ? ['Cindy.xcworkspace'] : cacheEntries,
    statSync: (path: string) => ({ isDirectory: () => true, mtimeMs: now - (path.endsWith('/old') ? 3_600_000 : cacheEntries.indexOf(posix.basename(path)) * 1000) }),
    resolveAndroidSdkTools, ensureWindowsAndroidEmulator, resolveJavaRuntimeEnv,
    probeMetroOwnership: () => ({ cwd: mobileDir, source: 'same', region: 'global', envFingerprint: 'same-env' }),
    applySimMockArg: (args: string[]) => args,
    readSimEnvironment: () => ({ envFingerprint: 'same-env' }), gitSourceIdentity: () => 'same',
    classifySimMetroListener: (input: object) => input, validateSimMetroIdentity,
  });
  let error: unknown;
  try { await execution; } catch (caught) { error = caught; }
  return { error, execFileSync, spawnSync, podInstallBounded, rmSync, cpSync, writeFileSync, utimesSync, validateSimMetroIdentity, resolveAndroidSdkTools, ensureWindowsAndroidEmulator, resolveJavaRuntimeEnv, javaEnv, log };
}

describe('sim-rebuild workflow', () => {
  // Regression 2026-10-29: missing CocoaPods was discovered only after writing ios/.
  // The real CLI runs with in-memory process/filesystem boundaries (unit); existing
  // cache tests did not cover unavailable tools or cache rejection diagnostics.
  it.each(['ENOENT', 'ETIMEDOUT', 'EACCES'])('stops before prebuild when CocoaPods is unavailable (%s)', async (toolFailure) => {
    const result = await rebuild({ args: ['--build-only'], unavailableTool: 'pod', toolFailure });
    expect(result.error).toEqual(new Error('exit:1'));
    expect(result.execFileSync.mock.calls.some(([, args]) => args.includes('prebuild'))).toBe(false);
    expect(result.podInstallBounded).not.toHaveBeenCalled();
    expect(result.cpSync).not.toHaveBeenCalled();
    const receipt = result.log.mock.calls.flat().join('\n');
    expect(receipt).toContain('IOS_BUILD_TOOLS_UNAVAILABLE');
    expect(receipt).toContain('environment-setup.md');
    expect(receipt).not.toContain('private child output');
  });

  it('builds with a CocoaPods that is only in the user gem directory', async () => {
    const result = await rebuild({ args: ['--build-only'], podOnlyInUserGem: true });
    expect(result.error).toEqual(new Error('exit:0'));
    expect(result.log.mock.calls.flat().join('\n')).not.toContain('IOS_BUILD_TOOLS_UNAVAILABLE');
    expect(result.podInstallBounded).toHaveBeenCalledOnce();
    const [{ env }] = result.podInstallBounded.mock.calls[0] as unknown as [{ env: { PATH: string } }];
    // 测试进程桩的 env 没有 PATH,所以结果就是用户 gem 目录本身。
    expect(env.PATH).toBe(userGemBin);
  });

  // 测试价值
  // - 生产入口与可观察结果：sim-rebuild.mjs 主流程在 cargo 仅存在于 ~/.cargo/bin 时自动补齐
  //   PATH 传给 expo prebuild，且当 prebuild 改变了指纹时按产物实际指纹目录落盘缓存。
  // - Bug／规则依据：2026-12-01 回归，Agent 子进程缺 ~/.cargo/bin 导致 prebuild 失败，且旧逻辑
  //   把 prebuild 后变化的产物写进 prebuild 前的缓存键导致条目永久失效。
  // - 现有覆盖缺口：simRebuildScript.test.ts 此前未覆盖 cargo 回退与构建后指纹偏移写缓存。
  // - 最小失败输入：cargoOnlyInUserCargo=true 与 postBuildFingerprint='fingerprint-after'。
  // - tier：unit（与本文件其余用例一致的内存桩流程测试）。
  it('adds ~/.cargo/bin to PATH for prebuild when cargo is only in user cargo dir', async () => {
    const result = await rebuild({ args: ['--build-only'], cargoOnlyInUserCargo: true });
    expect(result.error).toEqual(new Error('exit:0'));
    const prebuildCall = result.execFileSync.mock.calls.find(([, args]) => args.includes('prebuild'));
    expect((prebuildCall?.[2] as { env?: { PATH?: string } })?.env?.PATH).toBe(userCargoBin);
  });

  it('stores build artifact under post-prebuild fingerprint instead of poisoning pre-build key', async () => {
    const result = await rebuild({ args: ['--build-only'], postBuildFingerprint: 'fingerprint-after' });
    expect(result.error).toEqual(new Error('exit:0'));
    expect(result.cpSync).toHaveBeenCalledWith(builtApp, `${cacheRoot}/ios-arm64-fingerprint-after/Cindy.app`, expect.any(Object));
    expect(result.writeFileSync).toHaveBeenCalledWith(`${cacheRoot}/ios-arm64-fingerprint-after/meta.json`, expect.any(String));
  });

  it('installs a compatible cache without requiring CocoaPods', async () => {
    const result = await rebuild({ cached: true, unavailableTool: 'pod', args: ['--udid', udid] });
    expect(result.error).toBeUndefined();
    expect(result.execFileSync).toHaveBeenCalledWith('xcrun', ['simctl', 'install', udid, `${cacheDir}/Cindy.app`], expect.any(Object));
    expect(result.execFileSync.mock.calls.some(([cmd]) => cmd === 'pod' || cmd === 'xcodebuild')).toBe(false);
  });

  it.each([
    [{ cached: false }, 'cache-entry-missing'],
    [{ cached: true, cachedArch: 'x86_64' }, 'cache-architecture-mismatch'],
    [{ cached: true, nativeMismatch: true }, 'cache-native-mismatch'],
  ])('explains why an existing artifact cannot be reused: %j', async (options, code) => {
    const result = await rebuild({ ...options, args: ['--build-only'], unavailableTool: 'pod' });
    expect(result.error).toEqual(new Error('exit:1'));
    expect(result.log.mock.calls.flat().join('\n')).toContain(code);
    expect(result.execFileSync.mock.calls.some(([, args]) => args.includes('prebuild'))).toBe(false);
  });

  it.each([false, true])('reuses valid cache and writes force-built artifacts back (force=%s)', async (force) => {
    const result = await rebuild({ cached: true, args: ['--build-only', ...(force ? ['--force-build', '--udid', udid] : [])] });
    expect(result.error).toEqual(new Error('exit:0'));
    expect(result.podInstallBounded).toHaveBeenCalledTimes(force ? 1 : 0);
    expect(result.execFileSync.mock.calls.some(([cmd]) => cmd === 'xcodebuild')).toBe(force);
    const fingerprintEnv = result.spawnSync.mock.calls[0][2].env;
    expect(fingerprintEnv).toMatchObject({ EXPO_PUBLIC_APP_VARIANT: 'beta', CINDY_USE_LOCAL_REGION_CONFIG: '1' });
    if (force) {
      expect(result.execFileSync).toHaveBeenCalledWith('pnpm', ['exec', 'expo', 'prebuild', '-p', 'ios', '--no-install'], expect.objectContaining({ env: fingerprintEnv }));
      expect(result.podInstallBounded).toHaveBeenCalledWith({ iosDir: `${mobileDir}/ios`, env: fingerprintEnv });
      expect(result.execFileSync).toHaveBeenCalledWith('xcodebuild', expect.arrayContaining(['-destination', `platform=iOS Simulator,id=${udid}`]), expect.objectContaining({ env: fingerprintEnv }));
      expect(result.cpSync).toHaveBeenCalledWith(builtApp, `${cacheDir}/Cindy.app`, expect.any(Object));
      expect(JSON.parse(result.writeFileSync.mock.calls[0][1])).toMatchObject({ scheme: 'Cindy', bundleId: 'com.xd.cindy' });
      expect(result.cpSync.mock.invocationCallOrder[0]).toBeLessThan(result.writeFileSync.mock.invocationCallOrder[0]);
      expect(result.rmSync).toHaveBeenCalledWith(`${cacheRoot}/old`, { recursive: true, force: true });
      expect(result.rmSync).not.toHaveBeenCalledWith(`${cacheRoot}/young`, expect.anything());
    } else {
      expect(result.utimesSync).toHaveBeenCalledWith(cacheDir, expect.anything(), expect.anything());
      expect(result.utimesSync.mock.calls[0][1].getTime()).toBeGreaterThan(0);
      expect(result.cpSync).not.toHaveBeenCalled();
    }
    // build-only never touches the device; with --udid it only reads the device list to find the owning set.
    expect(result.execFileSync.mock.calls.some(([cmd, args]) => cmd === 'xcrun'
      && ['install', 'launch', 'uninstall', 'get_app_container'].some((action) => args.includes(action)))).toBe(false);
  });

  it.each(['fingerprint-failure', 'cached-architecture-mismatch'])('falls back to a full build for %s', async (reason) => {
    const result = await rebuild({ args: ['--build-only'], cached: true, cachedArch: 'x86_64', fingerprintFailure: reason === 'fingerprint-failure' });
    expect(result.error).toEqual(new Error('exit:0'));
    expect(result.podInstallBounded).toHaveBeenCalledOnce();
    expect(result.execFileSync).toHaveBeenCalledWith('xcodebuild', expect.arrayContaining(['-destination', 'generic/platform=iOS Simulator']), expect.any(Object));
    expect(result.cpSync).toHaveBeenCalledTimes(reason === 'fingerprint-failure' ? 0 : 1);
  });

  it('builds generically and installs into Cindy\'s simulator when its device is booted', async () => {
    const result = await rebuild({ cindyBooted: true, args: ['--udid', udid] });
    expect(result.error).toBeUndefined();
    expect(result.execFileSync).toHaveBeenCalledWith('xcodebuild', expect.arrayContaining(['-destination', 'generic/platform=iOS Simulator']), expect.any(Object));
    for (const action of ['install', 'get_app_container', 'launch']) {
      const call = result.execFileSync.mock.calls.find(([cmd, args]) => cmd === 'xcrun' && args.includes(action));
      expect(call?.[1].slice(0, 3)).toEqual(['simctl', '--set', '/home/test/Library/Application Support/BaguetteCindy/devices']);
    }
  });

  it('uses the generic destination for a build-only UDID that lives in Cindy\'s set, even when shut down', async () => {
    const result = await rebuild({ cindyBooted: true, args: ['--build-only', '--force-build', '--udid', udid] });
    expect(result.error).toEqual(new Error('exit:0'));
    expect(result.execFileSync).toHaveBeenCalledWith('xcodebuild', expect.arrayContaining(['-destination', 'generic/platform=iOS Simulator']), expect.any(Object));
  });

  it('refuses to pick a system device while Cindy is idle', async () => {
    const result = await rebuild();
    expect(result.error).toMatchObject({ message: 'exit:1' });
    expect(result.log).toHaveBeenCalledWith(expect.stringContaining('cindy-simulator'));
    expect(result.execFileSync.mock.calls.some(([command]) => command === 'xcodebuild')).toBe(false);
  });

  it('uses a system device named by --udid and flags it while Cindy is available', async () => {
    const result = await rebuild({ args: ['--udid', udid] });
    expect(result.log).toHaveBeenCalledWith(expect.stringContaining('正在使用系统模拟器'));
    expect(result.error).toBeUndefined();
    expect(result.execFileSync).toHaveBeenCalledWith('xcodebuild', expect.arrayContaining(['-destination', `platform=iOS Simulator,id=${udid}`]), expect.any(Object));
    expect(result.execFileSync).toHaveBeenCalledWith('xcrun', ['simctl', 'launch', udid, 'com.xd.cindy'], expect.any(Object));
  });

  it('rejects incompatible build architecture before installing on the simulator', async () => {
    const result = await rebuild({ builtArch: 'x86_64', args: ['--udid', udid] });
    expect(result.error).toMatchObject({ message: expect.stringContaining('Simulator 产物架构错误') });
    expect(result.execFileSync.mock.calls.some(([, args]) => args.includes('install'))).toBe(false);
  });

  // Unit regression: SDK 58 defaults CMAKE_OBJECT_PATH_MAX to 1024, exceeding
  // the bundled Windows Ninja's path limit. Execute the real CLI workflow and
  // inspect its external Gradle invocation; the existing Windows install cases
  // did not require opting out of that default. App codegen also needs the
  // short-staging init script because its fixed target prefix exceeds the
  // remaining path budget. platform=win32 is sufficient.
  it.each([true, false])('keeps Windows CMake path shortening and checks Metro before launch (healthy=%s)', async (healthy) => {
    const result = await rebuild({ platform: 'win32', metroHealthy: healthy });
    expect(result.error).toEqual(new Error(`exit:${healthy ? 0 : 1}`));
    expect(result.resolveAndroidSdkTools).toHaveBeenCalledWith(expect.objectContaining({ platform: 'win32', requireTools: true }));
    expect(result.resolveJavaRuntimeEnv).toHaveBeenCalledWith(expect.objectContaining({ ANDROID_SDK_ROOT: '/sdk', ANDROID_HOME: '/sdk', CINDY_USE_LOCAL_REGION_CONFIG: '1' }));
    expect(result.execFileSync).toHaveBeenCalledWith('/node', ['/tools/pnpm.cjs', 'exec', 'expo', 'prebuild', '--platform', 'android', '--no-install'], expect.any(Object));
    expect(result.execFileSync).toHaveBeenCalledWith('cmd.exe', ['/d', '/s', '/c', '.\\gradlew.bat assembleDebug -Pexpo.android.cmakeObjectPathMax=0 --init-script ..\\scripts\\sim-windows-native.gradle'], expect.objectContaining({ cwd: `${mobileDir}/android`, env: result.javaEnv, windowsVerbatimArguments: true }));
    const install = result.execFileSync.mock.calls.findIndex(([, args]) => args.includes('install'));
    const launch = result.execFileSync.mock.calls.findIndex(([, args]) => args.includes('monkey'));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(result.validateSimMetroIdentity).toHaveBeenCalledWith(expect.objectContaining({ currentRegion: 'global', runningRegion: 'global', currentEnvFingerprint: 'same-env', runningEnvFingerprint: 'same-env' }));
    expect(result.execFileSync.mock.invocationCallOrder[install]).toBeLessThan(result.validateSimMetroIdentity.mock.invocationCallOrder[0]);
    if (healthy) expect(result.validateSimMetroIdentity.mock.invocationCallOrder[0]).toBeLessThan(result.execFileSync.mock.invocationCallOrder[launch]);
    else expect(launch).toBe(-1);
    expect(result.execFileSync.mock.calls.some(([cmd]) => ['xcrun', 'xcodebuild'].includes(cmd))).toBe(false);
    expect(result.podInstallBounded).not.toHaveBeenCalled();
  });
});
