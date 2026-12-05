/**
 * Client-upgrade freeze fence for window-local CuaDriver maintenance
 * (install, update, permission grant, permission guide / drag).
 *
 * Mirrors `pauseDesktopInputForClientUpgrade()` in `remote-desktop/inputOwnership.ts`:
 * while a client-mode window is frozen for handoff/upgrade, new driver maintenance
 * admissions are refused synchronously with `DESKTOP_CLIENT_UPGRADING`, and freeze
 * returns `false` whenever any maintenance operation is already in flight.
 */

let activeOps = 0;
let upgradePause: symbol | null = null;

function createUpgradePausedError(): Error & { code: string } {
  return Object.assign(
    new Error('Desktop is reconnecting during an upgrade. Driver maintenance is paused.'),
    { code: 'DESKTOP_CLIENT_UPGRADING' },
  );
}

/** Whether a client-upgrade freeze currently blocks new driver maintenance admissions. */
export function isComputerDriverMaintenancePaused(): boolean {
  return upgradePause !== null;
}

/** Whether any IPC-admitted driver install/update/permission-grant flow is active. */
export function hasActiveComputerDriverMaintenance(): boolean {
  return activeOps > 0;
}

/** Admitted maintenance operations; a holder subtracts its own lease to see others. */
export function countActiveComputerDriverMaintenance(): number {
  return activeOps;
}

/**
 * Admit one window-local driver maintenance operation (install, update, permission grant).
 * Refuses synchronously if the client is frozen for upgrade; returns an idempotent release fn.
 */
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

/**
 * Synchronously freeze new driver maintenance admissions for client handoff/upgrade.
 * Returns `null` if any maintenance operation or caller-supplied live check is active.
 */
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

/** Test-only reset for isolated Vitest runs. */
export function resetComputerDriverMaintenanceLeaseForTests(): void {
  activeOps = 0;
  upgradePause = null;
}
