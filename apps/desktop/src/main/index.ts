import { windowsTempStartup } from './windowsTempStartup.js';
import './personalBuildMonitor.js';
import { configureWindowsDirectoryPin } from './utils/pinnedDirectory.js';
import { configureWindowsAtomicRename } from './windowsAtomicRename.js';
import './personalLaunchCwd.js';
import './loopback-tunnel/ownLoopbackPorts.js';
import fixPath from 'fix-path';
import { ensureMacPackageManagerPath } from './agentToolPath.js';
import { app, dialog, protocol, safeStorage, utilityProcess } from 'electron';
import { configureGhostSnapshotProcess } from './cindy-brain/ghostSnapshotCapability.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { stderr } from 'node:process';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { refreshBrowserRuntimeConfigDir } from '@cindy/browser-control-runtime/config-dir';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { resolveRegionUserDataDirName } from './regionUserData.js';
import { createLogger, initLogger } from './logger.js';
import { configureUserDataDir, configureAppDataDir } from './userDataPath.js';
import { configureProjectionBoundaryPassive } from './authBoundaryQuarantine.js';
import { beginDesktopDevInstance, type DesktopDevMode } from './devStartupStatus.js';
import { enterLegacyWriter, isHostProfileAdopted, AdmissionError } from '@cindy/maker-core/handover-gate';
import { acquirePendingBetaProfile } from './betaRecoveryAdmission.js';
import { attachAdoptedDesktop, authenticatedClientSingleton, cutoverScope } from './host-cutover-launch.js';
import {
  applyAttachedClientElectronPaths,
  buildPreReadyRelaunchArgs,
  ensureAttachedClientDataDirs,
  peekAttachedClientDataRoot,
  prepareAttachedClientDataDir,
  resolveAttachedClientDataPlan,
  takePreReadyRelaunchFlags,
  withFirstServiceConnection,
  type AttachedClientDataLayout,
} from './attachedClientDataCore.js';
import {
  copyAttachedWindowDataOnce,
  formatWindowDataCopyErrorCode,
  runAttachedWindowDataStartupCopy,
  stripHandoverResultArg,
} from './attachedWindowDataCopyCore.js';
import { promptAttachedWindowDataCopyFailure } from './attachedWindowDataCopyPrompt.js';
import { isUnattendedCloudGuest } from './unattendedCloudGuest.js';
import { readPackagedDesktopExpectedRelease, type CutoverReleaseIdentity } from './hostAttachConsistencyCore.js';
import originalFs from 'original-fs';
import { coldStartVerifier } from './releaseHandoverCore.js';
import { enterManagedDesktop, managedHandoverStarted, postponeManagedSwitch } from './profileHandoverLauncher.js';
import { installHandoverSwitch, isMacOutsideApplicationsFolder } from './hostHandoverSwitchCore.js';
import { inspectUpdateChannelSettings } from './updateChannelStore.js';
import {
  createProfileStartupDiagnostics, keepStartupRecord, startupRecordFile, type StartupDiagnostic,
} from './profileStartupDiagnostics.js';
import { recoveryFailure, recoveryStage } from './handoverFailureCore.js';
import { desktopCredentialKey } from './desktopCredentialKey.js';
import { recoveryMessage, resolveRestart } from './profileHandoverRecovery.js';
import { linuxDesktopLaunchPaths, linuxDesktopTarget, type LinuxPaths } from './linuxCutoverBinding.js';
import { launchDesktop, showStartupErrorBox } from './desktopStartupLifecycle.js';
import { createMainI18n } from './i18n.js';
import { desktopRuntimeKind } from './hostDelegationEnv.js';
import { usesDefaultDesktop } from './unattendedHostCore.js';
import {
  attachUnattendedDesktop, clearInheritedServiceAttachment, desktopServiceRelease, installedService, rejectDirectServiceOpen,
} from './unattendedDesktop.js';
import { ensureSystemBinPathForMachineId } from './deviceId.js';
import { initializeInstanceConfig } from './instance-runtime/config.js';
import { configureIsolatedDevDeviceName } from './device-link/deviceName.js';
import { isUnusedProfileDir, seedNewProfileDeviceLinkSettings } from './device-link/newProfileDefaults.js';
import { configureLinuxPasswordStore } from './linuxPasswordStore.js';
import { collectPreReadyGpuPolicyDirs, configureGpuRenderingPolicy } from './gpuRenderingPolicy.js';
import { recognizeLinuxDebDesktopName } from './linuxDesktopName.js';
import { recognizeLinuxUserInstallation, linuxUserDesktopName } from './linuxInstallation.js';
import {
  bufferCindyVersionOpenEvents,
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
import { installPathWatchHost } from './path-watch-host/index.js';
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
import { abortStartup, isStartupAborted } from './startupAbort.js';
import { enableBaselineCodeFlushing } from './process-monitor/v8-code-flushing.js';

if (isPackagedNativeAbiSmoke()) {
  void runPackagedNativeAbiSmoke();
} else {
  if (
    process.platform === 'win32'
    && app.isPackaged
    && process.argv.length === 2
    && process.argv[1] === WINDOWS_PERSONAL_ACTIVATION_FLAG
  ) {
    const profile = resolveWindowsPersonalActivationProfile();
    exit(profile && forwardTaskbarActivation(profile) ? WINDOWS_PERSONAL_ACTIVATION_ACK : 1);
  }
  void launchDesktop(protocol, startDesktop).catch((err) => {
    if (isStartupAborted(err)) return;
    stderr.write(`[cindy] fatal: ${(err as Error).stack ?? err}\n`);
    app.exit(1);
  });
}

function forwardTaskbarActivation(lockScopeDir: string): boolean {
  return forwardWindowsLaunchActivation({
    argv: [process.execPath],
    lockScopeDir,
    deepLinkPrefix: DEEP_LINK_URL_PREFIX,
    loadNative: loadPackagedWindowsShellNative,
    onFailure: () => createLogger('deepLink:handoff').warn('Windows launch activation handoff failed'),
  });
}

async function startDesktop(): Promise<void> {
  const abort = (code: number): never => abortStartup(value => app.exit(value), code);
  const preReadyRelaunch = takePreReadyRelaunchFlags(process.argv);
  const baselineCodeFlushing = enableBaselineCodeFlushing(app.commandLine);
  const windowsTaskbarLaunch = process.platform === 'win32' && app.isPackaged && process.argv.length === 1;
  bufferCindyVersionOpenEvents();
  clearInheritedServiceAttachment(process.env);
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
  const configureGpu = (
    repairBackup: boolean,
    userDataDirs: string | readonly (string | undefined | null)[] = app.getPath('userData'),
  ) => configureGpuRenderingPolicy({
    repairBackup,
    platform: process.platform,
    env: process.env,
    commandLine: app.commandLine,
    disableHardwareAcceleration: () => app.disableHardwareAcceleration(),
    ...(typeof userDataDirs === 'string'
      ? { userDataDir: userDataDirs }
      : { userDataDirs }),
    appVersion: app.getVersion(),
  });
  app.commandLine.appendSwitch(
    'enable-features',
    process.platform === 'win32'
      ? 'SharedArrayBuffer,AllowWgcScreenCapturer,AllowWgcScreenZeroHz'
      : 'SharedArrayBuffer',
  );
  const source = app.getPath('userData');
  let businessProfileDir = source;
  let linuxPaths: LinuxPaths | undefined;
  let earlyGpuPolicy: ReturnType<typeof configureGpu> | undefined;
  const configureEarlyGpu = (
    sourceDir: string,
    serviceProfileDir: string | null,
    linuxTargetDir?: string | null,
    includeAttachedSource = false,
  ) => {
    if (earlyGpuPolicy) return earlyGpuPolicy;
    const dirs = collectPreReadyGpuPolicyDirs({
      sourceDir,
      serviceProfileDir,
      linuxTargetDir,
      includeAttachedSource,
      peekAttachedRoot: (profileDir, unattendedService) => peekAttachedClientDataRoot({
        appDataDir: app.getPath('appData'),
        profileDir,
        region: CURRENT_CINDY_REGION,
        platform: process.platform,
        sameDirectoryCutover: !unattendedService,
        ...(unattendedService ? { unattendedService: true as const } : {}),
      }),
    });
    earlyGpuPolicy = configureGpu(false, dirs);
    return earlyGpuPolicy;
  };
  let attachedClientData: AttachedClientDataLayout | null = null;
  let preReadyElectronPathBound = false;
  let preReadyLinuxTarget: string | null = null;
  let parkedPreReadyDir: string | null = null;
  const parkPreReadyElectronPaths = (): void => {
    if (preReadyElectronPathBound || app.isReady() || parkedPreReadyDir) return;
    try {
      const dir = originalFs.mkdtempSync(path.join(os.tmpdir(), `cindy-pre-ready-park-${process.pid}-`));
      parkedPreReadyDir = dir;
      process.once('exit', () => {
        try { originalFs.rmSync(dir, { recursive: true, force: true }); } catch {}
      });
      app.setPath('userData', dir);
      app.setPath('sessionData', path.join(dir, 'session'));
      app.setPath('crashDumps', path.join(dir, 'Crashpad'));
    } catch {
    }
  };
  const bindPreReadyAttachedClient = (input: {
    appDataDir: string;
    sourceDir: string;
    serviceProfileDir: string | null;
    linuxTargetDir?: string | null;
    alreadyAdopted: boolean;
  }): { layout: AttachedClientDataLayout | null; linuxTarget: string | null } | null => {
    if (preReadyElectronPathBound || app.isReady()) return null;
    if (input.linuxTargetDir) {
      app.setPath('userData', input.linuxTargetDir);
      return { layout: null, linuxTarget: input.linuxTargetDir };
    }
    if (input.serviceProfileDir) {
      const existingRoot = peekAttachedClientDataRoot({
        appDataDir: input.appDataDir,
        profileDir: input.serviceProfileDir,
        region: CURRENT_CINDY_REGION,
        platform: process.platform,
        sameDirectoryCutover: false,
        unattendedService: true,
      });
      if (!existingRoot) {
        parkPreReadyElectronPaths();
        return null;
      }
      try {
        const layout = prepareAttachedClientDataDir({
          appDataDir: input.appDataDir,
          profileDir: input.serviceProfileDir,
          region: CURRENT_CINDY_REGION,
          platform: process.platform,
          sameDirectoryCutover: false,
          unattendedService: true,
        });
        if (!layout) {
          parkPreReadyElectronPaths();
          return null;
        }
        const effectiveLayout = preReadyRelaunch.firstServiceConnection
          ? withFirstServiceConnection(layout)
          : layout;
        applyAttachedClientElectronPaths(app, effectiveLayout);
        return { layout: effectiveLayout, linuxTarget: null };
      } catch {
        parkPreReadyElectronPaths();
        return null;
      }
    }
    if (!input.alreadyAdopted) return null;
    try {
      const plan = resolveAttachedClientDataPlan({
        appDataDir: input.appDataDir,
        profileDir: input.sourceDir,
        region: CURRENT_CINDY_REGION,
        platform: process.platform,
        sameDirectoryCutover: true,
      });
      if (!plan) return null;
      copyAttachedWindowDataOnce(plan, { platform: process.platform });
      const layout = ensureAttachedClientDataDirs(plan, process.platform);
      applyAttachedClientElectronPaths(app, layout);
      return { layout, linuxTarget: null };
    } catch (error) {
      if (error instanceof AdmissionError) throw error;
      parkPreReadyElectronPaths();
      return null;
    }
  };
  const defaultDesktop = usesDefaultDesktop({
    packaged: app.isPackaged, customInstance: !!instanceConfig, platform: process.platform,
    region: CURRENT_CINDY_REGION, env: process.env, argv: process.argv,
  });
  const startupRecord = app.isPackaged && !instanceConfig
    ? startupRecordFile(app.getPath('appData'), CURRENT_CINDY_REGION) : null;
  const profileDiagnostics = createProfileStartupDiagnostics(line => {
    stderr.write(line);
    if (startupRecord) keepStartupRecord(startupRecord, line);
  });
  const handover = profileDiagnostics('handover', 'discovery', 'linux-target');
  const findService = (diagnostic: StartupDiagnostic) => defaultDesktop
    ? installedService(process.platform, CURRENT_CINDY_REGION, undefined, diagnostic) : null;
  let service: ReturnType<typeof installedService> = null;
  try {
    const resetId = process.argv.find(value => value.startsWith('--reset-host-handover='))?.slice('--reset-host-handover='.length);
    let managedAttach = false;
    const result = process.argv.find(arg => arg.startsWith('--profile-handover-result='))?.slice('--profile-handover-result='.length);
    if (app.isPackaged && !instanceConfig && process.platform === 'linux') {
      linuxPaths = linuxDesktopLaunchPaths(app.getPath('appData'), CURRENT_CINDY_REGION, {
        resetId, result, handover: process.argv.includes('--handover-to-host'),
      });
    }
    const appData = app.getPath('appData');
    const handoverSwitch = installHandoverSwitch({
      packaged: typeof __CINDY_PACKAGED_HANDOVER__ === 'undefined' ? null : __CINDY_PACKAGED_HANDOVER__,
      appData, region: CURRENT_CINDY_REGION, argv: process.argv,
      started: () => managedHandoverStarted({ source, appData, region: CURRENT_CINDY_REGION, platform: process.platform }),
      outsideApplications: () => isMacOutsideApplicationsFolder({
        platform: process.platform,
        packaged: app.isPackaged,
        isolated: !!instanceConfig,
        inApplicationsFolder: typeof app.isInApplicationsFolder === 'function'
          ? () => app.isInApplicationsFolder()
          : undefined,
      }),
      beta: () => {
        try {
          const inspected = inspectUpdateChannelSettings();
          return inspected.status === 'ready' && inspected.value.enableBeta === true;
        } catch {
          return false;
        }
      },
    });
    const pin = typeof __CINDY_MANAGED_RELEASE__ === 'undefined' ? null : __CINDY_MANAGED_RELEASE__;
    const verify = coldStartVerifier(originalFs, pin, {
      platform: process.platform, arch: process.arch, region: CURRENT_CINDY_REGION, version: app.getVersion(),
      resources: process.resourcesPath, executable: process.execPath, packaged: app.isPackaged, custom: !!instanceConfig,
      reset: resetId !== undefined, api: !!process.env.CINDY_HOST_API, unused: !!unusedProfileDirAtLaunch, result,
      verifyWorker: path.join(__dirname, 'releaseVerifyWorker.js'),
    }, handover.record);
    handover.checking('service-registration-stat');
    service = findService(handover.record);
    let expectedRelease: CutoverReleaseIdentity | undefined;
    if (!service && verify && CURRENT_CINDY_REGION !== 'dev') {
      const switching = result !== undefined || managedHandoverStarted({
        source, appData, region: CURRENT_CINDY_REGION, platform: process.platform,
      }, handover.record);
      if (!switching && handoverSwitch.open() && handoverSwitch.outsideApplications()) {
        postponeManagedSwitch('not-in-applications');
      } else if (switching || handoverSwitch.open()) {
        const earlyLinuxTarget = linuxPaths && resetId === undefined
          ? (() => {
            try {
              return linuxDesktopTarget(linuxPaths, source) ?? null;
            } catch {
              return null;
            }
          })()
          : null;
        const earlyAdopted = !linuxPaths && app.isPackaged && !instanceConfig && isHostProfileAdopted(source, handover.record);
        configureEarlyGpu(source, null, earlyLinuxTarget, earlyAdopted);
        const earlyBound = bindPreReadyAttachedClient({
          appDataDir: appData,
          sourceDir: source,
          serviceProfileDir: null,
          linuxTargetDir: earlyLinuxTarget,
          alreadyAdopted: earlyAdopted,
        });
        if (earlyBound) {
          attachedClientData = earlyBound.layout;
          preReadyLinuxTarget = earlyBound.linuxTarget;
          preReadyElectronPathBound = true;
        } else if (switching && !earlyAdopted) {
          parkPreReadyElectronPaths();
        }
        handover.select('managed');
        handover.checking('managed-route');
        const route = await enterManagedDesktop({ source, region: CURRENT_CINDY_REGION, version: app.getVersion(),
          appData, platform: process.platform }, process.resourcesPath, async () => {
          const check = await verify();
          expectedRelease = check.release;
          return check;
        }, result, handover.record, desktopCredentialKey(app.getName(), async () => {
          await app.whenReady();
          safeStorage.isEncryptionAvailable();
        })).catch((error: unknown) => {
          if (switching || handoverSwitch.abandon() === 'refused') throw error;
          handover.reject(error);
          return 'legacy' as const;
        });
        if (route === 'coordinate') abort(0);
        managedAttach = route === 'attach';
      }
    }
    handover.checking('linux-target');
    const linuxTarget = linuxPaths && linuxDesktopTarget(linuxPaths, source, resetId);
    handover.checking('profile-route');
    if (managedAttach && !isHostProfileAdopted(linuxTarget ?? source, handover.record)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (service || linuxTarget || app.isPackaged && !instanceConfig && isHostProfileAdopted(source, handover.record)) {
      handover.select(service ? 'unattended' : linuxTarget ? 'linux-cutover' : 'adopted');
      if (service && (linuxTarget || isHostProfileAdopted(source, handover.record) || isHostProfileAdopted(service.profile, handover.record)))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      configureEarlyGpu(source, service?.profile ?? null, linuxTarget ?? null, !service && !linuxTarget);
      if (!preReadyElectronPathBound) {
        const earlyBound = bindPreReadyAttachedClient({
          appDataDir: appData,
          sourceDir: source,
          serviceProfileDir: service?.profile ?? null,
          linuxTargetDir: linuxTarget ?? null,
          alreadyAdopted: !service && !linuxTarget,
        });
        if (earlyBound) {
          attachedClientData = earlyBound.layout;
          preReadyLinuxTarget = earlyBound.linuxTarget;
          preReadyElectronPathBound = true;
        }
      }
      if (service && verify) {
        try { expectedRelease = (await verify()).release; }
        catch { throw recoveryFailure('VERIFY'); }
      }
      if (!expectedRelease && app.isPackaged && !instanceConfig && CURRENT_CINDY_REGION !== 'dev') {
        handover.checking('packaged-release');
        expectedRelease = readPackagedDesktopExpectedRelease(
          originalFs, process.resourcesPath, app.getVersion(), CURRENT_CINDY_REGION, process.platform, handover.record,
        ) ?? undefined;
      }
      const businessProfile = service?.profile ?? linuxTarget ?? source;
      businessProfileDir = businessProfile;
      let attachedScope: string | undefined;
      if (service) {
        const release = expectedRelease ?? desktopServiceRelease(process.resourcesPath, app.getVersion(), service.region, handover.record);
        attachedScope = await attachUnattendedDesktop(service, release, process.env, undefined, handover.record);
        if (!preReadyElectronPathBound && !parkedPreReadyDir) app.setPath('userData', service.profile);
      } else {
        handover.checking('adopted-attachment');
        await attachAdoptedDesktop(businessProfile, process.env, expectedRelease);
      }
      if (linuxPaths && linuxTarget) {
        handover.checking('linux-target');
        if (linuxDesktopTarget(linuxPaths, source) !== linuxTarget) throw new AdmissionError('HANDOVER_UNVERIFIED');
        if (preReadyLinuxTarget !== linuxTarget) {
          preReadyElectronPathBound = false;
          if (!app.isReady()) {
            app.setPath('userData', linuxTarget);
            preReadyLinuxTarget = linuxTarget;
            preReadyElectronPathBound = true;
          }
        }
      } else {
        handover.checking('attached-client-directory');
        const attachedInput = {
          appDataDir: app.getPath('appData'),
          profileDir: businessProfile,
          region: CURRENT_CINDY_REGION,
          platform: process.platform,
          sameDirectoryCutover: !service,
          ...(service ? { unattendedService: true as const } : {}),
          expectedScope: attachedScope ?? cutoverScope(businessProfile),
        };
        if (!service) {
          let copyOutcome: 'continue' | 'relaunch' | 'abort' = 'continue';
          try {
            const plan = resolveAttachedClientDataPlan(attachedInput);
            if (plan && !(preReadyElectronPathBound && attachedClientData?.root === plan.root)) {
              copyOutcome = await runAttachedWindowDataStartupCopy({
                plan,
                platform: process.platform,
                isCloudGuest: () => isUnattendedCloudGuest(),
                onWarn: (message, error) => {
                  stderr.write(`[cindy] ${message}: code=${formatWindowDataCopyErrorCode(error)}\n`);
                },
                prepareDialog: async () => {
                  let promptDir: string;
                  try {
                    promptDir = originalFs.mkdtempSync(path.join(plan.parent, `.${plan.name}.prompt-${process.pid}-`));
                  } catch {
                    promptDir = originalFs.mkdtempSync(path.join(os.tmpdir(), `cindy-window-copy-prompt-${process.pid}-`));
                  }
                  app.setPath('userData', promptDir);
                  app.setPath('sessionData', path.join(promptDir, 'session'));
                  app.setPath('crashDumps', path.join(promptDir, 'Crashpad'));
                  await app.whenReady();
                  return () => originalFs.rmSync(promptDir, { recursive: true, force: true });
                },
                promptChoice: async () => {
                  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
                  return promptAttachedWindowDataCopyFailure(dialog, t);
                },
                createEmptyTarget: () => {
                  ensureAttachedClientDataDirs(plan, process.platform);
                },
              });
            }
          } catch (error) {
            if (error instanceof AdmissionError) throw error;
            const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
            await showStartupErrorBox(app, dialog, t('profileHandover.WINDOW_DATA_COPY_FAILED'));
            abort(1);
          }
          if (copyOutcome === 'relaunch') {
            app.relaunch({ args: stripHandoverResultArg(process.argv.slice(1)) });
            abort(0);
          }
          if (copyOutcome === 'abort') {
            abort(0);
          }
        }
        let nextLayout: AttachedClientDataLayout | null = null;
        try {
          const verifiedLayout = prepareAttachedClientDataDir(attachedInput);
          nextLayout = verifiedLayout
            && (attachedClientData?.firstServiceConnection || preReadyRelaunch.firstServiceConnection)
            ? withFirstServiceConnection(verifiedLayout)
            : verifiedLayout;
        } catch (error) {
          if (error instanceof AdmissionError) throw error;
          if (!service) {
            const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
            await showStartupErrorBox(app, dialog, t('profileHandover.WINDOW_DATA_COPY_FAILED'));
            abort(1);
          }
          throw recoveryFailure('DIRECTORY');
        }
        if (
          preReadyElectronPathBound
          && (!nextLayout || nextLayout.root !== attachedClientData?.root || nextLayout.scope !== attachedClientData?.scope)
        ) {
          preReadyElectronPathBound = false;
        }
        attachedClientData = nextLayout;
      }
      if ((attachedClientData || (linuxPaths && linuxTarget)) && !preReadyElectronPathBound) {
        if (!app.isReady()) {
          if (attachedClientData) {
            applyAttachedClientElectronPaths(app, attachedClientData);
          } else if (linuxTarget) {
            app.setPath('userData', linuxTarget);
            preReadyLinuxTarget = linuxTarget;
          }
          preReadyElectronPathBound = true;
        } else {
          if (preReadyRelaunch.relaunched) {
            throw recoveryFailure('VERIFY');
          }
          app.relaunch({
            args: buildPreReadyRelaunchArgs(process.argv.slice(1), {
              firstServiceConnection: Boolean(attachedClientData?.firstServiceConnection),
            }),
          });
          abort(0);
        }
      }
    } else if (preReadyElectronPathBound || attachedClientData || parkedPreReadyDir) {
      throw recoveryFailure('VERIFY');
    }
  } catch (error) {
    if (!(error instanceof AdmissionError)) throw error;
    handover.reject(error);
    const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
    const message = service && recoveryStage(error) === 'UPDATE'
      ? t('profileHandover.SERVICE_UPDATE')
      : recoveryMessage(await resolveRestart(error, linuxPaths), t, recoveryStage(error) === 'REBOOT' && isHostProfileAdopted(source));
    await showStartupErrorBox(app, dialog, message);
    abort(1);
  }
  const occupied = new Set<string>();
  function acquireStartupProfile(directory: string): void {
    if (attachedClientData && directory === attachedClientData.root) {
      directory = businessProfileDir;
    }
    const admission = profileDiagnostics('profile-admission', 'profile-selection', 'client-singleton');
    try {
      const clientRegistry = authenticatedClientSingleton(directory, process.env);
      admission.checking('direct-service-open');
      if (!clientRegistry && (process.platform === 'linux' || process.platform === 'darwin')) rejectDirectServiceOpen(directory, admission.record);
      if (desktopRuntimeKind(process.env) !== 'embedded' || occupied.has(directory)) return;
      admission.select('embedded');
      admission.checking('beta-recovery');
      const recovery = app.isPackaged ? acquirePendingBetaProfile(directory, admission.record) : undefined;
      admission.checking('legacy-admission');
      const occupancy = recovery ?? enterLegacyWriter(directory, admission.record);
      occupied.add(directory);
      process.once('exit', occupancy.release);
    } catch (error) {
      if (!(error instanceof AdmissionError)) throw error;
      admission.reject(error);
      const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
      const message = recoveryMessage(error, t);
      stderr.write(`[cindy] ${message}\n`);
      dialog.showErrorBox('Cindy', message);
      abort(1);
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
    abort(1);
  }
  acquireStartupProfile(devFlags.userDataDirOverride ?? app.getPath('userData'));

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
      abort(1);
    }
    if (keychainDecision.kind === 'rename') {
      app.setName(keychainDecision.appName);
      stderr.write(`[cindy] dev keychain isolation → app.name=${keychainDecision.appName}\n`);
    }
  }

  setDefaultAutoSelectFamilyAttemptTimeout(2500);

  const profileDir = attachedClientData?.root ?? devFlags.userDataDirOverride ?? app.getPath('userData');
  initLogger({
    isPackaged: app.isPackaged,
    userDataDir: profileDir,
    logDir: desktopRuntimeKind(process.env) === 'client' ? path.join(profileDir, 'logs') : undefined,
    version: app.getVersion(),
  });
  if (windowsTempStartup) {
    const tempLog = createLogger('windows-temp-startup');
    const { reason } = windowsTempStartup;
    if (reason === 'user-directory-unavailable' || reason === 'electron-temp-unavailable' || reason === 'identity-unavailable') {
      tempLog.warn('Windows temporary directory check', windowsTempStartup);
    } else {
      tempLog.info('Windows temporary directory check', windowsTempStartup);
    }
  }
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
  configureIsolatedDevDeviceName(devFlags.isolated ? devFlags.isolationName : undefined);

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

  const businessUserDataDir = attachedClientData ? businessProfileDir : app.getPath('userData');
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
      userDataDir: businessUserDataDir,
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

  configureUserDataDir(businessUserDataDir);
  configureAppDataDir(app.getPath('appData'));
  if (unusedProfileDirAtLaunch === businessUserDataDir) {
    const profileLog = createLogger('new-profile');
    try {
      if (seedNewProfileDeviceLinkSettings(unusedProfileDirAtLaunch)) profileLog.info('same-account remote control enabled by default');
    } catch (error) {
      profileLog.warn('device-link defaults not written', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  const gpuPolicy = earlyGpuPolicy ?? configureGpu(true);
  if (gpuPolicy.hardwareAccelerationDisabled) {
    log.warn(
      `hardware acceleration disabled (reason=${gpuPolicy.fallbackReason ?? 'unknown'}); ` +
        'set XDT_DISABLE_HARDWARE_ACCELERATION=0 to override',
    );
  } else if (gpuPolicy.skiaGraphiteDisabled) {
    log.info('macOS SkiaGraphite disabled for GPU compositor stability (set XDT_ENABLE_SKIA_GRAPHITE=1 to opt in)');
  }
  if (baselineCodeFlushing) log.info('V8 baseline machine code flushing requested on arm64');
  configureProjectionBoundaryPassive(() => !app.isPackaged && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1');
  if (attachedClientData && (!preReadyElectronPathBound || app.getPath('userData') !== attachedClientData.root)) {
    applyAttachedClientElectronPaths(app, attachedClientData);
  }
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
    ...(attachedClientData ? { forbiddenProfileDir: attachedClientData.profileDir } : {}),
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
    const registrationDir = authenticatedClientSingleton(desktopDevInstanceOptions.userDataDir, process.env);
    if (
      windowsTaskbarLaunch
      && getCindyVersionLockScope() !== 'dev'
      && forwardTaskbarActivation(registrationDir ?? desktopDevInstanceOptions.userDataDir)
    ) {
      app.exit(0);
      return;
    }
    const cleanupDevInstance = await beginDesktopDevInstance({
      ...desktopDevInstanceOptions, userDataDir: registrationDir ?? desktopDevInstanceOptions.userDataDir,
    });
    process.once('exit', cleanupDevInstance);
    app.once('will-quit', cleanupDevInstance);
    if (defaultDesktop) {
      const recheck = profileDiagnostics('service-recheck', 'discovery', 'service-registration-changed');
      try {
        if (findService(recheck.record)?.profile !== service?.profile) throw recoveryFailure('BUSY');
      } catch (error) {
        if (!(error instanceof AdmissionError)) throw error;
        recheck.reject(error);
        const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
        await showStartupErrorBox(app, dialog, recoveryMessage(error, t));
        abort(1);
      }
    }
    if (uiMockData) {
      const { startFreshProfileInLocalMode } = await import('./appSessionState.js');
      startFreshProfileInLocalMode();
    }
    installPathWatchHost();
    const mod = await import('./bootstrap-electron.js');
    markStartupMilestone('main-code-loaded');
    mainCompileCache.flush();
    if (process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1') void mainCompileCache.pruneUnused();
    await mod.bootstrapElectron();
  }

  await dispatch();
}
