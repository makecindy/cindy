import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { app, powerMonitor } from 'electron';
import path from 'node:path';
import { createComputerIdleReader, isKdeWaylandSession } from '../host-platform/kdeWaylandIdle.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { resolveDesktopOutboundProxy } from '../maker-host/outbound-proxy-resolver.js';
import { createSharedPowerMonitorAdapter } from '../powerMonitorHub.js';
import { acquireOverlayEscape } from '../overlayEscape.js';
import { createComputerRuntime } from './computer.js';
export type { ComputerDriverInstallResult, ComputerDriverUpdateCheck, ComputerDriverAutoUpdateOutcome, ComputerDriverAutoUpdateRecord, ComputerDriverPermissionGrantResult, ComputerMcpDepsOptions, ActivityTimeoutOptions, CuaDriverReleaseAsset, ComputerDriverUpdateProgress } from './computer.js';
const sharedPowerMonitor = createSharedPowerMonitorAdapter<'lock-screen' | 'unlock-screen'>();
const idleReader = createComputerIdleReader(
  () => powerMonitor.getSystemIdleTime(),
  (): boolean => isDesktopScreenLocked(),
  () => app.isPackaged
    ? path.join(process.resourcesPath, 'tools', 'remote-desktop', 'wayland-idle.cjs')
    : path.join(app.getAppPath(), 'native', 'wayland-idle', 'monitor.cjs'),
);
if (isKdeWaylandSession()) void app.whenReady().then(idleReader.start);
if (typeof app.once === 'function') app.once('before-quit', () => idleReader.close());

const computerRuntime = createComputerRuntime({
  downloadEdition: CURRENT_CINDY_REGION,
  isSecureTarget: async target => (await import('../input-handoff/macDriver.js')).isSecureInputTarget(target),
  getPath: name => app.getPath(name),
  prepareIdleSample: (options) => {
    if (!isKdeWaylandSession()) return undefined;
    const pending = options?.ifExpired ? idleReader.ensureFresh() : idleReader.refresh();
    return pending ? pending.then(() => undefined) : undefined;
  },
  powerMonitor: {
    on: (event, listener) => sharedPowerMonitor.on(event, listener),
    removeListener: (event, listener) => sharedPowerMonitor.removeListener(event, listener),
    getSystemIdleTime: idleReader.sample,
    getSystemIdleState: threshold => powerMonitor.getSystemIdleState(threshold),
  },
  outboundFetch,
  resolveOutboundProxy: resolveDesktopOutboundProxy,
  acquireOverlayEscape,
});

export function resetDesktopInputGuardStateForTests(): void {
  idleReader.close();
  computerRuntime.resetDesktopInputGuardStateForTests();
}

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
  isComputerUsePausedByEscape,
  resumeComputerUseForSession,
  USER_INPUT_ACTIVE_WINDOW_MS,
  seedDesktopScreenLocked,
  isDesktopScreenLocked,
  msSinceForeignDesktopInput,
  setPhysicalInputShielded,
  assertNoRecentUserInput,
  callComputerDriverTool,
  cleanupComputerDriverSession,
  cleanupAllComputerDriverSessions,
  getComputerMcpDeps
} = computerRuntime;
