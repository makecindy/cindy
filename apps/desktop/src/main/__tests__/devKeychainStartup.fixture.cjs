const assert = require('node:assert/strict');
const { existsSync, lstatSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const hardExit = process.exit.bind(process);
const exitReturns = process.env.STARTUP_EXIT_RETURNS === '1';
const realApp = process.versions.electron ? require('electron').app : null;
const markOnly = exitReturns || !!realApp;
const [entry, defaultDir, receipt, scenario] = process.argv.slice(2);
const computer = process.platform;
process.argv = scenario ? [process.execPath, entry] : [process.execPath, entry, '--isolated'];
if (scenario && !realApp) Object.defineProperty(process, 'platform', {
  value: typeof scenario === 'string' && scenario.startsWith('gpu-linux-') ? 'linux' : 'darwin',
});
if (realApp) realApp.setPath('userData', defaultDir);
let userData = defaultDir;
let sessionData = defaultDir;
let crashDumps = path.join(defaultDir, 'Crashpad');
let appName = 'Cindy';
let admitted;
let appReady = false;
let disableHwCalls = 0;
let disableHwCalledAfterReady = false;
let skiaDisabledBeforeReady = false;
let configuredBusinessUserDataDir = null;
let acquiredBusinessDirs = [];
const relaunchCalls = [];
const exitCalls = [];
const reached = [];
const markReached = name => { reached.push({ name, afterExit: exitCalls.length > 0 }); };
const setPathCalls = [];
const gpuCalls = [];
const dialogMessages = [];
let enterManagedCalls = 0;
let userDataAtReady = null;
let adoptedCheckCount = 0;
let startupCopyCalls = 0;
const v8Flags = [];
const switches = new Map(Object.entries(JSON.parse(process.env.STARTUP_SWITCHES ?? '{}')));
const noop = () => {};
const isGpuScenario = typeof scenario === 'string' && scenario.startsWith('gpu-');
if (isGpuScenario && process.env.CINDY_TEST_EXTRA_ARGV) {
  process.argv.push(...JSON.parse(process.env.CINDY_TEST_EXTRA_ARGV));
}
const app = {
  isPackaged: !!scenario,
  isReady: () => appReady,
  whenReady: async () => { appReady = true; },
  disableHardwareAcceleration: () => {
    if (appReady) {
      disableHwCalledAfterReady = true;
      throw new Error('app.disableHardwareAcceleration() can only be called before app is ready');
    }
    disableHwCalls += 1;
  },
  relaunch: (options) => {
    relaunchCalls.push(options ?? {});
  },
  exit: (code = 0) => {
    exitCalls.push(code);
    if (exitReturns) return;
    if (isGpuScenario && !existsSync(receipt)) {
      writeFileSync(receipt, JSON.stringify({
        exitedVia: 'app.exit',
        exitCode: code,
        appReady,
        userData,
        userDataAtReady,
        sessionData,
        crashDumps,
        finalArgv: [...process.argv],
        configuredBusinessUserDataDir,
        acquiredBusinessDirs,
        disableHwCalls,
        disableHwCalledAfterReady,
        skiaDisabledBeforeReady,
        relaunchCalls,
        setPathCalls,
        gpuCalls,
        dialogMessages,
        startupCopyCalls,
      }), { flag: 'wx' });
    }
    hardExit(code);
  },
  commandLine: {
    appendSwitch: (name, value = '') => {
      if (name === 'disable-features' && String(value).split(',').includes('SkiaGraphite') && !appReady) {
        skiaDisabledBeforeReady = true;
      }
      switches.set(name, value);
    },
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) ?? '',
  },
  getVersion: () => '1.2.3',
  getPath: key => {
    if (key === 'appData') return path.dirname(defaultDir);
    if (key === 'sessionData') return sessionData;
    if (key === 'crashDumps') return crashDumps;
    return userData;
  },
  getName: () => appName,
  setName: name => { appName = name; },
  setPath: (key, dir) => {
    if (isGpuScenario) {
      setPathCalls.push({ key, dir, appReady });
      if (key === 'userData') userData = dir;
      else if (key === 'sessionData') sessionData = dir;
      else if (key === 'crashDumps') crashDumps = dir;
      return;
    }
    assert.equal(key, 'userData');
    assert.equal(dir, admitted);
    userData = dir;
  },
  getAppPath() {
    if (isGpuScenario) return path.dirname(defaultDir);
    const { getLogDir } = require(path.join(path.dirname(entry), 'logger.ts'));
    writeFileSync(receipt, JSON.stringify({ appName, userData, logDir: getLogDir(), v8Flags }), { flag: 'wx' });
    hardExit(0);
  },
};
if (exitReturns) process.exit = code => app.exit(code);
function writeExitReceipt() {
  writeFileSync(process.env.STARTUP_EXIT_RECEIPT, JSON.stringify({ exitCalls, reached, dialogMessages, acquiredBusinessDirs, setPathCalls }));
}
if (realApp) {
  Object.assign(app, {
    isReady: () => realApp.isReady(),
    whenReady: () => realApp.whenReady(),
    setPath: (key, dir) => {
      setPathCalls.push({ key, dir, appReady: realApp.isReady() });
      if (key === 'userData') userData = dir;
      else if (key === 'sessionData') sessionData = dir;
      else if (key === 'crashDumps') crashDumps = dir;
      realApp.setPath(key, dir);
    },
    exit: (code = 0) => {
      exitCalls.push(code);
      writeExitReceipt();
      realApp.exit(code);
    },
  });
  process.on('exit', writeExitReceipt);
  setTimeout(() => { writeExitReceipt(); realApp.exit(0); }, Number(process.env.STARTUP_SETTLE_MS ?? 4000));
}
function simulateArm64Startup() {
  Object.defineProperty(process, 'arch', { value: 'arm64' });
}
const boundaries = {
  electron: {
    app,
    dialog: {
      showErrorBox: (_title, message) => {
        dialogMessages.push(String(message ?? ''));
        process.stderr.write('dialog-shown\n');
        if (isGpuScenario && message) process.stderr.write(`${message}\n`);
      },
    },
    protocol: { registerSchemesAsPrivileged: simulateArm64Startup },
  },
  'fix-path': noop,
  './releaseHandoverCore.js': {
    coldStartVerifier(_io, pin, launch) {
      assert.strictEqual(launch.packaged, !!scenario);
      assert.strictEqual(pin, null);
      return undefined;
    },
  },
  './device-link/deviceName.js': { configureIsolatedDevDeviceName: noop },
  './instance-runtime/config.js': { initializeInstanceConfig: () => null },
  './packagedNativeAbiSmoke.js': { isPackagedNativeAbiSmoke: () => false },
  './regionUserData.js': { resolveRegionUserDataDirName: () => null },
  './linuxPasswordStore.js': { configureLinuxPasswordStore: noop },
  './device-link/newProfileDefaults.js': { isUnusedProfileDir: () => false },
  './cindy-make/versionStartup.js': {
    bufferCindyVersionOpenEvents: noop,
    prepareCindyVersionStartup: markOnly ? () => markReached('version-startup') : noop,
  },
  './host-cutover-launch.js': { authenticatedClientSingleton: dir => { admitted = dir; } },
  '@cindy/maker-core/handover-gate': { enterLegacyWriter: () => ({ release: noop }) },
  './cindy-brain/ghostSnapshotCapability.js': { configureGhostSnapshotProcess: noop },
  './agentToolPath.js': { ensureMacPackageManagerPath: noop },
  './deviceId.js': { ensureSystemBinPathForMachineId: noop },
  './provider-import/local/sourceEnvironment.js': { stripAnthropicEnvPreservingImportDirectory: () => [] },
  '@cindy/anthropic-compat-proxy': { stripInheritedCliProxyBridgeEnv: () => [] },
  './device-link/invoke-registry.js': { installInvokeCapture: noop },
  './unattendedHostCore.js': { usesDefaultDesktop: () => false },
  './unattendedDesktop.js': {
    clearInheritedServiceAttachment: noop, installedService: () => null,
    attachUnattendedDesktop: noop, desktopServiceRelease: noop, rejectDirectServiceOpen: noop,
  },
  './attachedClientDataCore.js': {
    prepareAttachedClientDataDir: () => null,
    resolveAttachedClientDataPlan: () => null,
    peekAttachedClientDataRoot: () => null,
    ensureAttachedClientDataDirs: () => null,
    applyAttachedClientElectronPaths: noop,
    resolveBusinessUserDataDir: dir => dir,
    hasPreReadyRelaunchArg: () => false,
    takePreReadyRelaunchFlags: () => ({ relaunched: false, firstServiceConnection: false }),
    withFirstServiceConnection: layout => layout,
    buildPreReadyRelaunchArgs: argv => argv,
  },
  './attachedWindowDataCopyCore.js': {
    copyAttachedWindowDataOnce: noop,
    runAttachedWindowDataStartupCopy: async () => 'continue',
    formatWindowDataCopyErrorCode: () => 'ERR',
    stripHandoverResultArg: argv => argv,
  },
};
const real = new Set(['./hostHandoverSwitchCore.js', './desktopCredentialKey.js', './startupNoticeChain.js', './profileStartupDiagnostics.js', './desktopStartupLifecycle.js', './startupAbort.js', './devCliFlags.js', './devKeychainName.js',
  './devKeychainMarkerIo.js', './logger.js', './hostDelegationEnv.js', '@cindy/maker-shared/brand-identity']);
if (scenario) {
  const gate = require('@cindy/maker-core/handover-gate');
  const unattended = require(path.join(path.dirname(entry), 'unattendedDesktop.ts'));
  real.add('./betaRecoveryAdmission.js');
  real.add('./unattendedHostCore.js');
  boundaries['../shared/brandRegion.js'] = { CURRENT_CINDY_REGION: 'global' };
  boundaries['@cindy/maker-core/handover-gate'] = gate;
  boundaries['./hostAttachConsistencyCore.js'] = { readPackagedDesktopExpectedRelease: () => null };
  boundaries['./gpuRenderingPolicy.js'] = {
    configureGpuRenderingPolicy: noop,
    collectPreReadyGpuPolicyDirs: () => [],
  };
  boundaries['./host-cutover-launch.js'].attachAdoptedDesktop = () => {
    throw new gate.AdmissionError('HANDOVER_UNVERIFIED');
  };
  boundaries['./unattendedDesktop.js'].installedService = (platform, region, _files, diagnostic) =>
    unattended.installedService(platform, region, {
      account: () => ({ uid: 501, gid: 501, username: 'private-account', homedir: defaultDir, shell: '/bin/sh' }),
      stat: () => scenario === 'service' ? lstatSync(defaultDir) : undefined,
      canonical: () => defaultDir,
      read: () => 'private-service-content',
    }, diagnostic);
  const failure = require(path.join(path.dirname(entry), 'handoverFailureCore.ts'));
  boundaries['./handoverFailureCore.js'] = failure;
  boundaries['./i18n.js'] = { createMainI18n: () => ({ t: key => key }), resolveDisplayLanguages: () => [] };
  boundaries['./profileHandoverRecovery.js'] = {
    resolveRestart: error => error,
    recoveryMessage: () => 'PH-VERIFY',
  };
  if (scenario === 'sqlite') {
    require('node:sqlite').DatabaseSync.prototype.prepare = () => {
      throw Object.assign(new Error('private-sqlite-sentinel'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    };
  }
  if (isGpuScenario) {
    process.resourcesPath = path.dirname(defaultDir);
    boundaries['original-fs'] = require('node:fs');
    const realGpu = require(path.join(path.dirname(entry), 'gpuRenderingPolicy.ts'));
    const realAttached = require(path.join(path.dirname(entry), 'attachedClientDataCore.ts'));
    const realFailure = require(path.join(path.dirname(entry), 'handoverFailureCore.ts'));
    boundaries['./profileHandoverRecovery.js'] = {
      resolveRestart: error => error,
      recoveryMessage: realFailure.recoveryMessage,
    };
    if (scenario.startsWith('gpu-linux-') || (realApp && process.platform === 'linux')) {
      const appDataDir = path.dirname(defaultDir);
      const linuxParent = path.join(appDataDir, 'CindyHost');
      const linuxPaths = {
        source: defaultDir,
        target: path.join(linuxParent, 'global'),
        receipt: path.join(linuxParent, '.profile-handover-global'),
      };
      boundaries['./linuxCutoverBinding.js'] = {
        linuxDesktopLaunchPaths: () => linuxPaths,
        linuxDesktopTarget: (paths, src) => {
          const hasReceipt = Boolean(lstatSync(paths.receipt, { throwIfNoEntry: false }));
          if (!hasReceipt) return undefined;
          const hasSealed = Boolean(lstatSync(path.join(paths.receipt, 'registry', 'sealed'), { throwIfNoEntry: false }));
          if (src === paths.source && !hasSealed) {
            throw new gate.AdmissionError('WRITER_RESTART_REQUIRED');
          }
          return hasSealed ? paths.target : undefined;
        },
      };
      boundaries['./linuxInstallation.js'] = {
        recognizeLinuxUserInstallation: () => null,
        linuxUserDesktopName: () => null,
      };
      boundaries['./linuxDesktopName.js'] = {
        recognizeLinuxDebDesktopName: () => null,
      };
    }
    boundaries['./gpuRenderingPolicy.js'] = {
      ...realGpu,
      configureGpuRenderingPolicy(options) {
        gpuCalls.push({
          appReady,
          repairBackup: options.repairBackup,
          userDataDir: options.userDataDir ?? null,
          userDataDirs: options.userDataDirs ? [...options.userDataDirs] : null,
        });
        return realGpu.configureGpuRenderingPolicy(options);
      },
    };
    boundaries['./attachedClientDataCore.js'] = realAttached;
    const serviceProfileDir = process.env.CINDY_TEST_SERVICE_PROFILE || '';
    const isServiceScenario = scenario === 'gpu-unattended-service'
      || scenario === 'gpu-unattended-service-first-fail'
      || scenario === 'gpu-unattended-service-first-success';
    boundaries['./unattendedDesktop.js'].installedService = () => (
      isServiceScenario && serviceProfileDir
        ? { profile: serviceProfileDir, region: 'global' }
        : null
    );
    if (process.env.CINDY_TEST_REJECT_PROFILE === '1') {
      boundaries['./unattendedDesktop.js'].rejectDirectServiceOpen = () => {
        throw new gate.AdmissionError('HANDOVER_UNVERIFIED');
      };
    }
    boundaries['./unattendedDesktop.js'].attachUnattendedDesktop = async () => {
      appReady = true;
      if (userDataAtReady === null) userDataAtReady = userData;
      if (scenario === 'gpu-unattended-service-first-fail') {
        throw realFailure.recoveryFailure('OFFLINE');
      }
      return realAttached.resolveAttachedClientDataPlan({
        appDataDir: path.dirname(defaultDir),
        profileDir: serviceProfileDir,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: false,
        unattendedService: true,
      }).scope;
    };
    if (scenario === 'gpu-mkdir-enospc-prompt') {
      boundaries['./attachedClientDataCore.js'] = {
        ...realAttached,
        ensureAttachedClientDataDirs: () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        },
        prepareAttachedClientDataDir: () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        },
      };
    }
    boundaries['@cindy/maker-core/handover-gate'] = {
      AdmissionError: gate.AdmissionError,
      isHostProfileAdopted: () => {
        adoptedCheckCount += 1;
        if (scenario === 'gpu-adopted-flip-fail-closed') {
          return adoptedCheckCount === 1;
        }
        return (
          scenario === 'gpu-managed-attached-only'
          || scenario === 'gpu-managed-primary-only'
          || scenario === 'gpu-copy-ebusy-parks-temp'
          || scenario === 'gpu-mkdir-enospc-prompt'
          || scenario === 'gpu-version-startup-clobber-restore'
          || (appReady && (scenario === 'gpu-relaunch-when-late-ready' || scenario === 'gpu-relaunch-fail-closed-second-time'))
        );
      },
      enterLegacyWriter: () => ({ release: noop }),
    };
    boundaries['./host-cutover-launch.js'] = {
      authenticatedClientSingleton: (dir) => {
        acquiredBusinessDirs.push(dir);
        return null;
      },
      attachAdoptedDesktop: async () => {
        appReady = true;
        if (userDataAtReady === null) userDataAtReady = userData;
      },
      cutoverScope: dir => realAttached.resolveAttachedClientDataPlan({
        appDataDir: path.dirname(defaultDir),
        profileDir: dir,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: true,
      }).scope,
    };
    boundaries['./attachedWindowDataCopyCore.js'] = {
      copyAttachedWindowDataOnce: () => {
        if (scenario === 'gpu-copy-ebusy-parks-temp') {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return { status: 'skipped-existing' };
      },
      runAttachedWindowDataStartupCopy: async () => {
        startupCopyCalls += 1;
        return 'continue';
      },
      formatWindowDataCopyErrorCode: () => 'ERR',
      stripHandoverResultArg: argv => argv,
    };
    if (scenario === 'gpu-version-startup-clobber-restore') {
      boundaries['./cindy-make/versionStartup.js'] = {
        bufferCindyVersionOpenEvents: noop,
        prepareCindyVersionStartup: () => {
          app.setPath('userData', defaultDir);
        },
      };
    }
    if (scenario !== 'gpu-unmanaged') {
      globalThis.__CINDY_PACKAGED_HANDOVER__ = scenario === 'gpu-switch-on-not-cutover' || scenario === 'gpu-managed-none' ||
        scenario === 'gpu-managed-corrupt' || scenario === 'gpu-managed-verify-failed' ? 'on' : 'off';
      boundaries['./releaseHandoverCore.js'].coldStartVerifier = () => async () => {
        if (scenario === 'gpu-managed-verify-failed') throw new Error('profile check refused');
        await new Promise(resolve => setImmediate(resolve));
        appReady = true;
        if (userDataAtReady === null) userDataAtReady = userData;
        return Object.assign(noop, { release: { version: '1.2.3', commit: 'a'.repeat(40), region: 'global' } });
      };
      boundaries['./profileHandoverLauncher.js'] = {
        managedHandoverStarted: () => (
          scenario !== 'gpu-switch-off' && scenario !== 'gpu-switch-on-not-cutover'
            && scenario !== 'gpu-managed-none' && scenario !== 'gpu-managed-corrupt'
            && scenario !== 'gpu-managed-verify-failed'
        ),
        async enterManagedDesktop(_input, _resources, verify, handoverResult) {
          enterManagedCalls += 1;
          await verify();
          if (process.env.CINDY_TEST_READY_BEFORE_ROUTE === '1') await app.whenReady();
          if (scenario === 'gpu-linux-mid-cutover-coordinate' || scenario === 'gpu-managed-coordinate') {
            writeFileSync(receipt, JSON.stringify({
              exitedVia: 'coordinate',
              enterManagedCalls,
              dialogMessages,
            }), { flag: 'wx' });
            return 'coordinate';
          }
          if (scenario === 'gpu-linux-mid-cutover-offline') {
            throw realFailure.recoveryFailure(handoverResult || 'OFFLINE');
          }
          if (
            scenario === 'gpu-managed-attached-only'
            || scenario === 'gpu-managed-primary-only'
            || scenario === 'gpu-copy-ebusy-parks-temp'
            || scenario === 'gpu-mkdir-enospc-prompt'
            || scenario === 'gpu-version-startup-clobber-restore'
            || scenario === 'gpu-relaunch-when-late-ready'
            || scenario === 'gpu-relaunch-fail-closed-second-time'
          ) {
            return 'attach';
          }
          return 'continue';
        },
      };
    } else {
      boundaries['./profileHandoverLauncher.js'] = {
        managedHandoverStarted: () => false,
      };
    }
    boundaries['./betaRecoveryAdmission.js'] = { acquirePendingBetaProfile: () => undefined };
    boundaries['./userDataPath.js'] = {
      configureUserDataDir: (dir) => { configuredBusinessUserDataDir = dir; },
      configureAppDataDir: noop,
    };
    boundaries['./authBoundaryQuarantine.js'] = { configureProjectionBoundaryPassive: noop };
    boundaries['./utils/pinnedDirectory.js'] = { configureWindowsDirectoryPin: noop };
    boundaries['./windowsAtomicRename.js'] = { configureWindowsAtomicRename: noop };
    boundaries['@cindy/browser-control-runtime/config-dir'] = { refreshBrowserRuntimeConfigDir: noop };
    boundaries['./mainCompileCache.js'] = {
      mainBundleBuildId: () => 'test-build',
      startMainCompileCache: () => {
        if (markOnly) { markReached('compile-cache'); return; }
        writeFileSync(receipt, JSON.stringify({
          exitedVia: 'compile-cache',
          appReady,
          userData,
          userDataAtReady,
          sessionData,
          crashDumps,
          finalArgv: [...process.argv],
          configuredBusinessUserDataDir,
          acquiredBusinessDirs,
          disableHwCalls,
          disableHwCalledAfterReady,
          skiaDisabledBeforeReady,
          disableFeatures: switches.get('disable-features') ?? '',
          relaunchCalls,
          setPathCalls,
          gpuCalls,
          dialogMessages,
          startupCopyCalls,
          activeAttachedClientData: realAttached.getActiveAttachedClientData(),
          activePolicy: realGpu.getActiveGpuRenderingPolicy(),
        }), { flag: 'wx' });
        hardExit(0);
      },
    };
  }
}
const versionEntry = path.join(path.dirname(entry), 'cindy-make', 'versionStartup.ts');
const load = Module._load;
Module._load = function (id, parent, isMain) {
  if (scenario === 'open-url' && parent?.filename === versionEntry && !id.startsWith('node:')) {
    if (id === '../logger.js') return { createLogger: noop };
    return boundaries[id] ?? {};
  }
  if (parent?.filename === entry && !id.startsWith('node:') && !id.startsWith('./process-monitor/') && !real.has(id)) {
    return boundaries[id] ?? {};
  }
  return load.call(this, id, parent, isMain);
};
delete process.env.XDT_REGEXP_NATIVE;
require('node:v8').setFlagsFromString = flags => {
  assert.doesNotMatch(flags, /regexp[-_]interpret[-_]all|regexp[-_]tier[-_]up/);
  v8Flags.push(flags);
};
if (scenario === 'open-url') {
  const { EventEmitter } = require('node:events');
  const events = Object.assign(new EventEmitter(), app);
  boundaries.electron.app = events;
  const startup = require(versionEntry);
  boundaries['@cindy/maker-core/handover-gate'] = { isHostProfileAdopted: () => true };
  boundaries['./host-cutover-launch.js'] = { attachAdoptedDesktop: noop, cutoverScope: noop };
  boundaries['./attachedClientDataCore.js'] = {
    prepareAttachedClientDataDir: () => null,
    resolveAttachedClientDataPlan: () => null,
    peekAttachedClientDataRoot: () => null,
    ensureAttachedClientDataDirs: () => null,
    applyAttachedClientElectronPaths: noop,
    resolveBusinessUserDataDir: dir => dir,
    hasPreReadyRelaunchArg: () => false,
    takePreReadyRelaunchFlags: () => ({ relaunched: false, firstServiceConnection: false }),
    withFirstServiceConnection: layout => layout,
    buildPreReadyRelaunchArgs: argv => argv,
  };
  boundaries['./releaseHandoverCore.js'].coldStartVerifier = () => async () => {
    await new Promise(resolve => setImmediate(resolve));
    events.emit('open-url', { preventDefault: noop }, 'cindy://session/task-1?device=desktop&message=m%202');
    return noop;
  };
  boundaries['./profileHandoverLauncher.js'] = {
    managedHandoverStarted: () => true,
    async enterManagedDesktop(_input, _resources, verify) {
      await verify();
      return 'attach';
    },
  };
  boundaries['./cindy-make/versionStartup.js'] = {
    bufferCindyVersionOpenEvents: startup.bufferCindyVersionOpenEvents,
    prepareCindyVersionStartup() {
      startup.bufferCindyVersionOpenEvents();
      const delivered = [];
      events.on('open-url', (_event, value) => delivered.push(value));
      startup.deliverCindyVersionOpenEvents();
      startup.deliverCindyVersionOpenEvents();
      writeFileSync(receipt, JSON.stringify(delivered), { flag: 'wx' });
      hardExit(0);
    },
  };
}
if (scenario === 'handover-switch') {
  const { packaged, argv = [], unused = false, broken = false, service = false } = JSON.parse(process.env.HANDOVER_SWITCH);
  process.argv.push(...argv);
  if (packaged) Object.assign(globalThis, { __CINDY_PACKAGED_HANDOVER__: packaged, __CINDY_MANAGED_RELEASE__: { commit: 'a'.repeat(40) } });
  const launcher = require(path.join(path.dirname(entry), 'profileHandoverLauncher.ts'));
  const { recoveryFailure, recoveryMessage } = require(path.join(path.dirname(entry), 'handoverFailureCore.ts'));
  boundaries['./profileHandoverRecovery.js'].recoveryMessage = recoveryMessage;
  const steps = [];
  boundaries['./host-cutover-launch.js'] = {
    attachAdoptedDesktop() {
      if (!packaged && broken) throw recoveryFailure(broken);
      steps.push('attached');
    },
    cutoverScope: noop,
  };
  if (service) Object.assign(boundaries['./unattendedDesktop.js'], {
    installedService: () => ({ profile: defaultDir, region: 'global' }),
    attachUnattendedDesktop() { throw recoveryFailure(broken); },
  });
  boundaries['./attachedClientDataCore.js'] = {
    prepareAttachedClientDataDir: () => null,
    resolveAttachedClientDataPlan: () => null,
    peekAttachedClientDataRoot: () => null,
    ensureAttachedClientDataDirs: () => null,
    applyAttachedClientElectronPaths: noop,
    resolveBusinessUserDataDir: dir => dir,
    hasPreReadyRelaunchArg: () => false,
    takePreReadyRelaunchFlags: () => ({ relaunched: false, firstServiceConnection: false }),
    withFirstServiceConnection: layout => layout,
    buildPreReadyRelaunchArgs: argv => argv,
  };
  boundaries['./releaseHandoverCore.js'].coldStartVerifier = (_io, pin) => unused || !pin ? undefined : async () => {
    steps.push('checked');
    return noop;
  };
  boundaries['./profileHandoverLauncher.js'] = {
    managedHandoverStarted: launcher.managedHandoverStarted,
    switchedByPackagedHost: input => launcher.switchedByPackagedHost({ ...input, platform: computer }),
    async enterManagedDesktop(_input, _resources, verify, result) {
      await verify();
      if (broken) {
        steps.push('refused');
        throw recoveryFailure(broken);
      }
      steps.push(result ?? 'entered');
      return 'retire';
    },
  };
  const finish = () => {
    writeFileSync(receipt, JSON.stringify({ steps, argv: process.argv.slice(2) }), { flag: 'wx' });
    hardExit(0);
  };
  boundaries['./cindy-make/versionStartup.js'].prepareCindyVersionStartup = finish;
  boundaries.electron.dialog.showErrorBox = (_title, message) => {
    steps.push(message.split('\n')[0].replace('profileHandover.', 'told '));
    finish();
  };
}
if (scenario === 'startup-locale') {
  const cfg = JSON.parse(process.env.STARTUP_LOCALE_CONFIG ?? '{}');
  app.getPreferredSystemLanguages = () => {
    if (cfg.throwPreferred) throw new Error('preferred-failed');
    return cfg.preferred ?? [];
  };
  app.getLocale = () => {
    if (cfg.throwLocale) throw new Error('locale-failed');
    return cfg.locale ?? '';
  };
  real.add('./i18n.js');
  const { recoveryFailure, recoveryMessage } = require(path.join(path.dirname(entry), 'handoverFailureCore.ts'));
  boundaries['./profileHandoverRecovery.js'] = {
    resolveRestart: error => error,
    recoveryMessage,
  };
  boundaries['./releaseHandoverCore.js'].coldStartVerifier = () => async () => noop;
  boundaries['./profileHandoverLauncher.js'] = {
    managedHandoverStarted: () => true,
    async enterManagedDesktop() {
      throw recoveryFailure('REBOOT');
    },
  };
  boundaries.electron.dialog.showErrorBox = (_title, message) => {
    writeFileSync(receipt, JSON.stringify({ message: String(message ?? '') }), { flag: 'wx' });
    hardExit(0);
  };
}
require(entry);
if (exitReturns) {
  process.on('beforeExit', () => {
    writeExitReceipt();
    hardExit(0);
  });
}
