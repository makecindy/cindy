export interface SingleInstanceStartupGateOptions {
  shouldRequestLock: boolean;
  isPackaged: boolean;
  squirrelStartup?: boolean;
  acquireLock: () => boolean;
  restartAfterLock?: () => boolean;
  onLockAcquired: () => void;
  onLockRejected: () => void;
  initStartupDiagnostics: () => void;
  shouldDeliverVersionOpenEvents: () => boolean;
  deliverVersionOpenEvents: () => void;
  runColdStartLaunchAction: () => void;
  registerPackagedOsIntegrations: () => void;
}

export interface SingleInstanceStartupGateResult {
  singleInstanceRejected: boolean;
  canRunPrimaryLifecycle: boolean;
  shouldRunAppReady: () => boolean;
}

export function runSingleInstanceStartupGate(
  options: SingleInstanceStartupGateOptions,
): SingleInstanceStartupGateResult {
  const squirrelStartup = options.squirrelStartup === true;
  let singleInstanceRejected = false;
  let restarting = false;

  if (!squirrelStartup && options.shouldRequestLock) {
    if (options.acquireLock()) {
      restarting = options.restartAfterLock?.() === true;
      if (!restarting) options.onLockAcquired();
    } else {
      singleInstanceRejected = true;
      options.onLockRejected();
    }
  }

  const canRunPrimaryLifecycle = !singleInstanceRejected && !restarting && !squirrelStartup;

  if (canRunPrimaryLifecycle) {
    options.initStartupDiagnostics();
  }

  if (canRunPrimaryLifecycle && options.shouldDeliverVersionOpenEvents()) {
    options.deliverVersionOpenEvents();
  }

  if (canRunPrimaryLifecycle) {
    options.runColdStartLaunchAction();
    if (options.isPackaged) {
      options.registerPackagedOsIntegrations();
    }
  }

  return {
    singleInstanceRejected,
    canRunPrimaryLifecycle,
    shouldRunAppReady: () => canRunPrimaryLifecycle,
  };
}
