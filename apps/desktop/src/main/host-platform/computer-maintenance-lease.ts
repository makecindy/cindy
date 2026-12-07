let activeOps = 0;
let upgradePause: symbol | null = null;

function createUpgradePausedError(): Error & { code: string } {
  return Object.assign(
    new Error('Desktop is reconnecting during an upgrade. Driver maintenance is paused.'),
    { code: 'DESKTOP_CLIENT_UPGRADING' },
  );
}

export function isComputerDriverMaintenancePaused(): boolean {
  return upgradePause !== null;
}

export function hasActiveComputerDriverMaintenance(): boolean {
  return activeOps > 0;
}

export function countActiveComputerDriverMaintenance(): number {
  return activeOps;
}

export function beginComputerDriverMaintenance(): () => void {
  if (upgradePause !== null) {
    throw createUpgradePausedError();
  }
  activeOps += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeOps = Math.max(0, activeOps - 1);
  };
}

export function pauseComputerDriverMaintenanceForClientUpgrade(
  isExternalBusy?: () => boolean,
): { release(): void } | null {
  if (upgradePause !== null || activeOps > 0) return null;
  if (isExternalBusy?.()) return null;
  const token = Symbol('client-upgrade');
  upgradePause = token;
  return {
    release() {
      if (upgradePause !== token) return;
      upgradePause = null;
    },
  };
}

export function resetComputerDriverMaintenanceLeaseForTests(): void {
  activeOps = 0;
  upgradePause = null;
}
