const assert = require('node:assert/strict');
const { lstatSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const [entry, defaultDir, receipt, scenario] = process.argv.slice(2);
process.argv = scenario ? [process.execPath, entry] : [process.execPath, entry, '--isolated'];
if (scenario) Object.defineProperty(process, 'platform', { value: 'darwin' });
let userData = defaultDir;
let appName = 'Cindy';
let admitted;
const v8Flags = [];
const switches = new Map(Object.entries(JSON.parse(process.env.STARTUP_SWITCHES ?? '{}')));
const noop = () => {};
const app = {
  isPackaged: !!scenario, commandLine: {
    appendSwitch: (name, value = '') => { switches.set(name, value); },
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) ?? '',
  },
  getVersion: () => 'test', getPath: key => key === 'appData' ? path.dirname(defaultDir) : userData,
  getName: () => appName,
  setName: name => { appName = name; },
  setPath: (key, dir) => { assert.equal(key, 'userData'); assert.equal(dir, admitted); userData = dir; },
  getAppPath() {
    const { getLogDir } = require(path.join(path.dirname(entry), 'logger.ts'));
    writeFileSync(receipt, JSON.stringify({ appName, userData, logDir: getLogDir(), v8Flags }), { flag: 'wx' });
    process.exit(0);
  },
};
function simulateArm64Startup() {
  Object.defineProperty(process, 'arch', { value: 'arm64' });
}
const boundaries = {
  electron: { app, dialog: { showErrorBox: () => process.stderr.write('dialog-shown\n') }, protocol: { registerSchemesAsPrivileged: simulateArm64Startup } },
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
  './cindy-make/versionStartup.js': { bufferCindyVersionOpenEvents: noop, prepareCindyVersionStartup: noop },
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
};
const real = new Set(['./hostHandoverSwitchCore.js', './desktopCredentialKey.js', './profileStartupDiagnostics.js', './desktopStartupLifecycle.js', './devCliFlags.js', './devKeychainName.js',
  './devKeychainMarkerIo.js', './logger.js', './hostDelegationEnv.js', '@cindy/maker-shared/brand-identity']);
if (scenario) {
  const gate = require('@cindy/maker-core/handover-gate');
  const unattended = require(path.join(path.dirname(entry), 'unattendedDesktop.ts'));
  real.add('./betaRecoveryAdmission.js');
  real.add('./unattendedHostCore.js');
  boundaries['../shared/brandRegion.js'] = { CURRENT_CINDY_REGION: 'global' };
  boundaries['@cindy/maker-core/handover-gate'] = gate;
  boundaries['./hostAttachConsistencyCore.js'] = { readPackagedDesktopExpectedRelease: () => null };
  boundaries['./gpuRenderingPolicy.js'] = { configureGpuRenderingPolicy: noop };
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
  boundaries['./i18n.js'] = { createMainI18n: () => ({ t: key => key }) };
  boundaries['./profileHandoverRecovery.js'] = {
    resolveRestart: error => error,
    recoveryMessage: () => 'PH-VERIFY',
  };
  if (scenario === 'sqlite') {
    require('node:sqlite').DatabaseSync.prototype.prepare = () => {
      throw Object.assign(new Error('private-sqlite-sentinel'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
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
  boundaries['./attachedClientDataCore.js'] = { prepareAttachedClientDataDir: () => null, resolveAttachedClientDataPlan: () => null };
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
      process.exit(0);
    },
  };
}
if (scenario === 'handover-switch') {
  const { packaged, argv = [], unused = false, broken = false } = JSON.parse(process.env.HANDOVER_SWITCH);
  process.argv.push(...argv);
  if (packaged) globalThis.__CINDY_PACKAGED_HANDOVER__ = packaged;
  const launcher = require(path.join(path.dirname(entry), 'profileHandoverLauncher.ts'));
  const { recoveryFailure, recoveryMessage } = require(path.join(path.dirname(entry), 'handoverFailureCore.ts'));
  boundaries['./profileHandoverRecovery.js'].recoveryMessage = recoveryMessage;
  const steps = [];
  boundaries['./host-cutover-launch.js'] = { attachAdoptedDesktop: () => { steps.push('attached'); }, cutoverScope: noop };
  boundaries['./attachedClientDataCore.js'] = { prepareAttachedClientDataDir: () => null, resolveAttachedClientDataPlan: () => null };
  boundaries['./releaseHandoverCore.js'].coldStartVerifier = () => unused ? undefined : async () => {
    steps.push('checked');
    return noop;
  };
  boundaries['./profileHandoverLauncher.js'] = {
    managedHandoverStarted: launcher.managedHandoverStarted,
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
    process.exit(0);
  };
  boundaries['./cindy-make/versionStartup.js'].prepareCindyVersionStartup = finish;
  boundaries.electron.dialog.showErrorBox = (_title, message) => {
    steps.push(message.split('\n')[0].replace('profileHandover.', 'told '));
    finish();
  };
}
require(entry);
