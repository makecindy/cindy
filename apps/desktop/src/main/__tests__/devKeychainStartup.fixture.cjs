const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const [entry, defaultDir, receipt] = process.argv.slice(2);
process.argv = [process.execPath, entry, '--isolated'];
let userData = defaultDir;
let appName = 'Cindy';
let admitted;
const noop = () => {};
const app = {
  isPackaged: false, commandLine: { appendSwitch: noop },
  getVersion: () => 'test', getPath: key => key === 'appData' ? path.dirname(defaultDir) : userData,
  setName: name => { appName = name; },
  setPath: (key, dir) => { assert.equal(key, 'userData'); assert.equal(dir, admitted); userData = dir; },
  getAppPath() {
    const { getLogDir } = require(path.join(path.dirname(entry), 'logger.ts'));
    writeFileSync(receipt, JSON.stringify({ appName, userData, logDir: getLogDir() }), { flag: 'wx' });
    process.exit(0);
  },
};
function simulateArm64Startup() {
  Object.defineProperty(process, 'arch', { value: 'arm64' });
}
const boundaries = {
  electron: { app, protocol: { registerSchemesAsPrivileged: simulateArm64Startup } },
  'fix-path': noop,
  './gpuCompositingBroadcast.js': { registerGpuCompositingBroadcast: noop },
  './releaseHandoverCore.js': {
    coldStartVerifier(_io, pin, launch) {
      assert.strictEqual(launch.packaged, false);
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
  './cindy-make/versionStartup.js': { prepareCindyVersionStartup: noop },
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
const real = new Set(['./desktopStartupLifecycle.js', './devCliFlags.js', './devKeychainName.js',
  './devKeychainMarkerIo.js', './logger.js', './hostDelegationEnv.js', '@cindy/maker-shared/brand-identity']);
const load = Module._load;
Module._load = function (id, parent, isMain) {
  if (parent?.filename === entry && !id.startsWith('node:') && !id.startsWith('./process-monitor/') && !real.has(id)) {
    return boundaries[id] ?? {};
  }
  return load.call(this, id, parent, isMain);
};
delete process.env.XDT_REGEXP_NATIVE;
require('node:v8').setFlagsFromString = flags => {
  assert.doesNotMatch(flags, /regexp[-_]interpret[-_]all|regexp[-_]tier[-_]up/);
};
require(entry);
