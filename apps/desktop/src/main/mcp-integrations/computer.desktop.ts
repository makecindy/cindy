import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { app, powerMonitor } from 'electron';
import { computerActivity } from '../computer-activity/indicator.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { resolveDesktopOutboundProxy } from '../maker-host/outbound-proxy-resolver.js';
import { createComputerRuntime } from './computer.js';
export type { ComputerDriverInstallResult, ComputerDriverUpdateCheck, ComputerDriverAutoUpdateOutcome, ComputerDriverAutoUpdateRecord, ComputerDriverPermissionGrantResult, ComputerMcpDepsOptions, ActivityTimeoutOptions, CuaDriverReleaseAsset, ComputerDriverUpdateProgress } from './computer.js';
export const {
  getComputerDriverAppBundlePath,
  resetComputerDriverPermissionProbeCacheForTests,
  isComputerDriverPermissionProbePaused,
  pauseComputerDriverPermissionProbe,
  resumeComputerDriverPermissionProbe,
  isInstallLockHolderAlive,
  clearStaleCuaInstallLock,
  sampleInstallProcessTree,
  runProcessWithActivityTimeout,
  installIdleTimeoutForPlatform,
  buildCuaInstallerProxyEnv,
  listComputerWindowsForAtMention,
  resetAtMentionWindowCacheForTests,
  getComputerDriverStatus,
  installComputerDriver,
  extractDriverSemver,
  compareSemver,
  resolveCuaDriverHostArch,
  getCuaDriverReleaseAssetName,
  resetComputerDriverUpdateStateForTests,
  checkComputerDriverUpdate,
  extractCurlOutputPath,
  matchAssetSizeByFilename,
  updateComputerDriver,
  autoUpdateComputerDriver,
  isComputerDriverBackgroundUpdateInstalling,
  getComputerDriverAppIcon,
  resetComputerDriverAppIconCacheForTests,
  cancelComputerDriverPermissionGrant,
  grantComputerDriverPermissions,
  hasActiveComputerDriverOperations,
  USER_INPUT_ACTIVE_WINDOW_MS,
  resetDesktopInputGuardStateForTests,
  seedDesktopScreenLocked,
  isDesktopScreenLocked,
  msSinceForeignDesktopInput,
  setPhysicalInputShielded,
  assertNoRecentUserInput,
  callComputerDriverTool,
  cleanupComputerDriverSession,
  cleanupAllComputerDriverSessions,
  getComputerMcpDeps
} = createComputerRuntime({
  downloadEdition: CURRENT_CINDY_REGION,
  // Preserve Desktop's lazy load of the native input handoff helpers.
  isSecureTarget: async target => (await import('../input-handoff/macDriver.js')).isSecureInputTarget(target),
  getPath: name => app.getPath(name),
  // Read Electron's monitor at the original call sites, not during module
  // assembly (it may not be available before app readiness).
  powerMonitor: {
    on: (event, listener) => event === 'lock-screen'
      ? powerMonitor.on('lock-screen', listener)
      : powerMonitor.on('unlock-screen', listener),
    removeListener: (event, listener) => event === 'lock-screen'
      ? powerMonitor.removeListener('lock-screen', listener)
      : powerMonitor.removeListener('unlock-screen', listener),
    getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
    getSystemIdleState: threshold => powerMonitor.getSystemIdleState(threshold),
  },
  outboundFetch,
  resolveOutboundProxy: resolveDesktopOutboundProxy,
  // Desktop shows the person in front of this computer what the Agent is doing
  // with the pointer and keyboard; Host and remote sessions pass no port.
  desktopActivity: {
    actionStarted: () => computerActivity.actionStarted(),
    actionSettled: () => computerActivity.actionSettled(),
    userInputRefused: () => computerActivity.userInputRefused(),
  },
});
