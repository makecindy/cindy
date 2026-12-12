import './personalBuildMonitor.js';
import { configureWindowsDirectoryPin } from './utils/pinnedDirectory.js';
import { configureWindowsAtomicRename } from './windowsAtomicRename.js';
import './personalLaunchCwd.js';
import fixPath from 'fix-path';
import { ensureMacPackageManagerPath } from './agentToolPath.js';
import { app, dialog, utilityProcess } from 'electron';
import { configureGhostSnapshotProcess } from './cindy-brain/ghostSnapshotCapability.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { exit, stderr } from 'node:process';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { refreshBrowserRuntimeConfigDir } from '@cindy/browser-control-runtime/config-dir';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { resolveRegionUserDataDirName } from './regionUserData.js';
import { createLogger, initLogger } from './logger.js';
import { configureUserDataDir, configureAppDataDir } from './userDataPath.js';
import { configureProjectionBoundaryPassive } from './authBoundaryQuarantine.js';
import { beginDesktopDevInstance, type DesktopDevMode } from './devStartupStatus.js';
import { enterLegacyWriter, AdmissionError } from '@cindy/maker-core/handover-gate';
import { desktopRuntimeKind } from './hostDelegationEnv.js';
import { ensureSystemBinPathForMachineId } from './deviceId.js';
import { initializeInstanceConfig } from './instance-runtime/config.js';
import { isUnusedProfileDir, seedNewProfileDeviceLinkSettings } from './device-link/newProfileDefaults.js';
import { configureLinuxPasswordStore } from './linuxPasswordStore.js';
import { configureGpuRenderingPolicy } from './gpuRenderingPolicy.js';
import { recognizeLinuxDebDesktopName } from './linuxDesktopName.js';
import { recognizeLinuxUserInstallation, linuxUserDesktopName } from './linuxInstallation.js';
import {
  prepareCindyVersionStartup,
  dispatchCindyVersionStartup,
  resolveWindowsPersonalActivationProfile,
} from './cindy-make/versionStartup.js';
import { getCindyVersionLockScope } from './cindy-make/versionRuntimeIdentity.js';
import { DEEP_LINK_URL_PREFIX } from '../shared/deepLinkSchemes.js';
import {
  forwardWindowsLaunchActivation,
  WINDOWS_PERSONAL_ACTIVATION_ACK,
  WINDOWS_PERSONAL_ACTIVATION_FLAG,
} from './windowsDeepLinkHandoff.js';
import { loadPackagedWindowsShellNative } from './windowsTaskbarNative.js';
import { mainBundleBuildId, startMainCompileCache } from './mainCompileCache.js';
import { markStartupMilestone } from './startupTimeline.js';
import { stripInheritedCliProxyBridgeEnv } from '@cindy/anthropic-compat-proxy';
import { stripSensitiveAnthropicEnv } from '@cindy/maker-core';
import { stripAnthropicEnvPreservingImportDirectory } from './provider-import/local/sourceEnvironment.js';
import { installInvokeCapture } from './device-link/invoke-registry.js';
import { machineIdSync } from 'node-machine-id';
import {
  resolveDevCliFlags,
  shouldEnforcePassiveMigrationCompatibility,
} from './devCliFlags.js';
import {
  KEYCHAIN_IDENTITY_MARKER_FILE,
  resolveDevKeychainDecision,
} from './devKeychainName.js';
import { createKeychainMarkerIo } from './devKeychainMarkerIo.js';
import { isPackagedNativeAbiSmoke, runPackagedNativeAbiSmoke } from './packagedNativeAbiSmoke.js';

if (isPackagedNativeAbiSmoke()) {
  void runPackagedNativeAbiSmoke();
} else {
  const windowsPackaged = process.platform === 'win32' && app.isPackaged;
  const windowsTaskbarLaunch = windowsPackaged && process.argv.length === 1;

  function forwardTaskbarActivation(lockScopeDir: string): boolean {
    return forwardWindowsLaunchActivation({
      argv: [process.execPath],
      lockScopeDir,
      deepLinkPrefix: DEEP_LINK_URL_PREFIX,
      loadNative: loadPackagedWindowsShellNative,
      onFailure: () => createLogger('deepLink:handoff').warn('Windows launch activation handoff failed'),
    });
  }

  if (windowsPackaged && process.argv.length === 2 && process.argv[1] === WINDOWS_PERSONAL_ACTIVATION_FLAG) {
    const profile = resolveWindowsPersonalActivationProfile();
    exit(profile && forwardTaskbarActivation(profile) ? WINDOWS_PERSONAL_ACTIVATION_ACK : 1);
  }

  const instanceConfig = initializeInstanceConfig();
  if (instanceConfig) {
    app.commandLine.appendSwitch('disable-dev-shm-usage');
    app.setPath('userData', instanceConfig.userDataDir);
    process.env.XDT_DEVICE_ID_OVERRIDE = instanceConfig.deviceId;
    app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
  }

  if (process.platform === 'linux' && app.isPackaged) {
    const exePath = app.getPath('exe');
    const installation = recognizeLinuxUserInstallation(exePath, os.homedir(), process.getuid?.() ?? -1);
    const desktopName = installation
      ? linuxUserDesktopName(installation.prefix)
      : recognizeLinuxDebDesktopName(exePath);
    if (desktopName) app.setDesktopName(desktopName);
  }

  configureLinuxPasswordStore({
    platform: process.platform,
    env: process.env,
    commandLine: app.commandLine,
  });

  const regionUserDataDirName = resolveRegionUserDataDirName({
    isPackaged: app.isPackaged,
    region: CURRENT_CINDY_REGION,
    argv: process.argv,
    envUserDataDir: process.env.XDT_USER_DATA_DIR,
  });
  if (regionUserDataDirName && !instanceConfig) {
    app.setPath('userData', path.join(app.getPath('appData'), regionUserDataDirName));
  }
  const unusedProfileDirAtLaunch = !instanceConfig && isUnusedProfileDir(app.getPath('userData'), [
    ...Object.values(BRAND_IDENTITY.userDataDirNameByRegion),
    ...BRAND_IDENTITY.legacyUserDataDirNames,
  ]) ? app.getPath('userData') : null;
  const occupied = new Set<string>();
  function acquireStartupProfile(directory: string): void {
    if (desktopRuntimeKind(process.env) !== 'embedded' || occupied.has(directory)) return;
    try {
      const occupancy = enterLegacyWriter(directory);
      occupied.add(directory);
      process.once('exit', occupancy.release);
    } catch (error) {
      if (!(error instanceof AdmissionError)) throw error;
      stderr.write(`[cindy] ${error.message}\n`);
      dialog.showErrorBox('Cindy', error.message);
      exit(1);
    }
  }
  prepareCindyVersionStartup(acquireStartupProfile);

  const devFlags = resolveDevCliFlags({
    argv: process.argv,
    isPackaged: app.isPackaged,
    envUserDataDir: process.env.XDT_USER_DATA_DIR,
    defaultUserDataDir: app.getPath('userData'),
    appDataDir: app.getPath('appData'),
    envIsolated: process.env.XDT_ISOLATED,
    envIsolationName: process.env.XDT_ISOLATED_NAME,
    envUserDataDirEpoch: process.env.XDT_USER_DATA_DIR_EPOCH,
    envDeviceIdOverride: process.env.XDT_DEVICE_ID_OVERRIDE,
    envSchedulerPassive: process.env.XDT_SCHEDULER_PASSIVE,
    envEndpointsCdn: process.env.XDT_ENDPOINTS_CDN,
  });
  if (devFlags.isolatedOnProductionProfile) {
    const targetDir = devFlags.userDataDirOverride ?? app.getPath('userData');
    stderr.write(
      `[cindy] FATAL: --isolated cannot use the official Cindy profile (${targetDir}). ` +
        'Use the default sandbox, --isolated=<name>, or a directory that is not an official userData.\n',
    );
    exit(1);
  }
  acquireStartupProfile(devFlags.userDataDirOverride ?? app.getPath('userData'));

  setDefaultAutoSelectFamilyAttemptTimeout(2500);

  initLogger({
    isPackaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    version: app.getVersion(),
  });
  configureGhostSnapshotProcess((parentDir) => utilityProcess.fork(
    path.join(__dirname, 'ghostSnapshotWorkerProcess.js'), [], {
      cwd: parentDir,
      stdio: ['ignore', 'ignore', 'pipe'],
      serviceName: 'cindy-ghost-snapshot',
    },
  ));

  const log = createLogger('fix-path');
  log.debug(`[fix-path] before PATH=${process.env.PATH ?? ''}`);
  if (!instanceConfig) fixPath();
  ensureMacPackageManagerPath();
  log.debug(`[fix-path] after PATH=${process.env.PATH ?? ''}`);

  ensureSystemBinPathForMachineId();

  const stripped = stripAnthropicEnvPreservingImportDirectory(stripSensitiveAnthropicEnv);
  if (stripped.length > 0) {
    stderr.write(`[cindy] stripped user-level Anthropic env: ${stripped.join(', ')}\n`);
  }
  const strippedProxyBridge = stripInheritedCliProxyBridgeEnv();
  if (strippedProxyBridge.length > 0) {
    stderr.write(`[cindy] stripped inherited cli-proxy-bridge env: ${strippedProxyBridge.join(', ')}\n`);
  }

  installInvokeCapture();

  if (!app.isPackaged && devFlags.profileKind === 'production-shared') {
    process.env.XDT_OFFICIAL_SHARED_PROFILE = '1';
  } else {
    delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  }
  if (devFlags.schedulerPassive) {
    process.env.XDT_SCHEDULER_PASSIVE = '1';
    stderr.write('[cindy] dev scheduler passive mode (--passive)\n');
  }
  if (shouldEnforcePassiveMigrationCompatibility({
    isPackaged: app.isPackaged,
    schedulerPassive: devFlags.schedulerPassive,
    profileKind: devFlags.profileKind,
  })) {
    process.env.XDT_PASSIVE_SHARED_USER_DATA = '1';
  } else {
    delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
  }
  if (devFlags.endpointsCdn) {
    process.env.XDT_ENDPOINTS_CDN = '1';
    stderr.write('[cindy] dev endpoints via CDN (--endpoints-cdn)\n');
  }
  if (devFlags.userDataDirOverride) {
    process.env.XDT_USER_DATA_DIR = devFlags.userDataDirOverride;
    app.setPath('userData', devFlags.userDataDirOverride);
    stderr.write(`[cindy] dev userData override → ${devFlags.userDataDirOverride}\n`);
    const keychainMarkerPath = path.join(devFlags.userDataDirOverride, KEYCHAIN_IDENTITY_MARKER_FILE);
    const keychainDecision = resolveDevKeychainDecision({
      isPackaged: app.isPackaged,
      isolated: devFlags.isolated && devFlags.isolatedDirIsEpochDerived,
      hasDirOverride: true,
      io: createKeychainMarkerIo({
        markerPath: keychainMarkerPath,
        profileDir: devFlags.userDataDirOverride,
      }),
    });
    if (keychainDecision.kind === 'abort') {
      stderr.write(
        `[cindy] FATAL: 沙箱钥匙串身份不确定(${keychainDecision.reason});` +
          `为避免用错误主密钥覆盖沙箱既有密文,拒绝启动。\n` +
          `  标记文件: ${keychainMarkerPath}\n` +
          `  处置: 若确认该沙箱从未用过 CindyDev 身份,删除该标记文件后重启` +
          `(或将内容修复为 "Cindy",须以换行结尾);若沙箱曾以 CindyDev 运行,` +
          `修复其内容为 "CindyDev"(同样以换行结尾)。修复须在退出所有 Cindy dev` +
          `实例后进行,并用原子替换(先写临时文件再 mv 覆盖),不要原地截断重写。\n` +
          `  警告: 不要把旧版本 checkout 显式指向 -dev2 沙箱目录` +
          `(XDT_USER_DATA_DIR)——旧代码不认身份标记,会以默认身份写入并` +
          `损坏该沙箱的密文(已知残余风险,见 PR #912 描述)。\n`,
      );
      exit(1);
    }
    if (keychainDecision.kind === 'rename') {
      app.setName(keychainDecision.appName);
      stderr.write(`[cindy] dev keychain isolation → app.name=${keychainDecision.appName}\n`);
    }
  }
  if (devFlags.invalidIsolationName !== null) {
    stderr.write(
      `[cindy] WARN: invalid --isolated name "${devFlags.invalidIsolationName}"` +
        ' (allowed: A-Za-z0-9_-, max 32 chars); falling back to the DEFAULT sandbox\n',
    );
  }
  if (devFlags.needsIsolatedDeviceId) {
    const nameSegment = devFlags.isolationName ? `${devFlags.isolationName}-` : '';
    let isolatedDeviceId: string;
    try {
      const hashBudget = 60 - nameSegment.length;
      isolatedDeviceId = `dev-${nameSegment}${machineIdSync().slice(0, hashBudget)}`;
    } catch {
      isolatedDeviceId = `isolated-dev${devFlags.isolationName ? `-${devFlags.isolationName}` : ''}`;
    }
    process.env.XDT_DEVICE_ID_OVERRIDE = isolatedDeviceId;
    stderr.write(`[cindy] dev isolated deviceId → ${isolatedDeviceId}\n`);
  }

  const uiMockData = !app.isPackaged
    && process.env.XDT_UI_MOCK === '1'
    && devFlags.profileKind === 'isolated-sandbox';
  if (process.env.XDT_UI_MOCK === '1' && !uiMockData) {
    stderr.write('[cindy] WARN: XDT_UI_MOCK ignored outside an unpackaged isolated sandbox\n');
  }
  if (uiMockData) {
    stderr.write('[cindy] dev UI mock data enabled (account-free, demo tasks)\n');
  } else {
    delete process.env.XDT_UI_MOCK;
  }

  const desktopDevInstanceOptions = (() => {
    const rootDir = app.isPackaged
      ? path.resolve(app.getAppPath())
      : path.resolve(app.getAppPath(), '..', '..');
    let commit: string | null = null;
    if (!app.isPackaged) {
      try {
        commit = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: rootDir,
          windowsHide: true,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || null;
      } catch {
      }
    }
    const declaredMode = process.env.XDT_DESKTOP_DEV_MODE;
    const mode: DesktopDevMode = declaredMode === 'remote' || declaredMode === 'local'
      ? declaredMode
      : 'unknown';
    return {
      userDataDir: app.getPath('userData'),
      dbFilePrefix: BRAND_IDENTITY.dbFilePrefix,
      rootDir,
      commit,
      mode,
      region: CURRENT_CINDY_REGION,
      passive: devFlags.schedulerPassive,
      isolated: devFlags.profileKind === 'isolated-sandbox',
      isolationIntent: devFlags.isolated,
      profileKind: devFlags.profileKind,
      runtime: desktopRuntimeKind(process.env),
    };
  })();

  configureUserDataDir(app.getPath('userData'));
  configureAppDataDir(app.getPath('appData'));
  if (unusedProfileDirAtLaunch === app.getPath('userData')) {
    const profileLog = createLogger('new-profile');
    try {
      if (seedNewProfileDeviceLinkSettings(unusedProfileDirAtLaunch)) profileLog.info('same-account remote control enabled by default');
    } catch (error) {
      profileLog.warn('device-link defaults not written', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  const gpuPolicy = configureGpuRenderingPolicy({
    platform: process.platform,
    env: process.env,
    commandLine: app.commandLine,
    disableHardwareAcceleration: () => app.disableHardwareAcceleration(),
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
  });
  if (gpuPolicy.hardwareAccelerationDisabled) {
    log.warn(
      `hardware acceleration disabled (reason=${gpuPolicy.fallbackReason ?? 'unknown'}); ` +
        'set XDT_DISABLE_HARDWARE_ACCELERATION=0 to override',
    );
  } else if (gpuPolicy.skiaGraphiteDisabled) {
    log.info('macOS SkiaGraphite disabled for GPU compositor stability (set XDT_ENABLE_SKIA_GRAPHITE=1 to opt in)');
  }
  configureProjectionBoundaryPassive(() => !app.isPackaged && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1');
  configureWindowsDirectoryPin(path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'), 'tools/windows-directory-pin/directory_pin.node'));
  configureWindowsAtomicRename({
    packagedBinary: app.isPackaged ? path.join(process.resourcesPath, 'tools', 'windows-atomic-rename', 'cindy-windows-atomic-rename.exe') : undefined,
    sourceFile: app.isPackaged ? undefined : path.join(app.getAppPath(), 'native', 'windows-atomic-rename', 'main.rs'),
    cacheDir: path.join(app.getPath('userData'), 'windows-atomic-rename'),
  });

  if (!process.env.XDT_BROWSER_RUNTIME_DIR) {
    process.env.XDT_BROWSER_RUNTIME_DIR = path.join(app.getPath('userData'), 'browser-runtime');
  }
  refreshBrowserRuntimeConfigDir();

  const mainCompileCache = startMainCompileCache({
    userDataDir: app.getPath('userData'),
    buildId: mainBundleBuildId(app.getVersion(), __dirname),
    isPackaged: app.isPackaged,
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    homeDir: app.getPath('home'),
  });

  async function dispatch(): Promise<void> {
    const forwardPersonalActivation = windowsTaskbarLaunch
      ? (resolveExecutable: () => string, activePid: number) => {
          const native = loadPackagedWindowsShellNative();
          return native?.launchPersonalTaskbarActivation && !native.isProcessElevated()
            ? native.launchPersonalTaskbarActivation(resolveExecutable(), activePid)
            : false;
        }
      : undefined;
    if (await dispatchCindyVersionStartup(forwardPersonalActivation)) return;
    if (windowsTaskbarLaunch && getCindyVersionLockScope() !== 'dev' && forwardTaskbarActivation(app.getPath('userData'))) {
      app.exit(0);
      return;
    }
    const cleanupDevInstance = await beginDesktopDevInstance(desktopDevInstanceOptions);
    process.once('exit', cleanupDevInstance);
    app.once('will-quit', cleanupDevInstance);
    if (uiMockData) {
      const { startFreshProfileInLocalMode } = await import('./appSessionState.js');
      startFreshProfileInLocalMode();
    }
    const mod = await import('./bootstrap-electron.js');
    markStartupMilestone('main-code-loaded');
    mainCompileCache.flush();
    if (process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1') void mainCompileCache.pruneUnused();
    await mod.bootstrapElectron();
  }

  dispatch().catch((err) => {
    stderr.write(`[cindy] fatal: ${(err as Error).stack ?? err}\n`);
    exit(1);
  });
}
