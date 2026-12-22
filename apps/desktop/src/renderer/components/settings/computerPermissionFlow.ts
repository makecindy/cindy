export function isComputerPermissionReady(status: ComputerDriverStatus | null): boolean {
  if (status === null) return false;
  const permissionState = status.permissionState;
  return !permissionState?.required || permissionState.status === 'granted';
}

export function isComputerPermissionPreflightInconclusive(
  status: ComputerDriverStatus | null,
): boolean {
  return status?.permissionState?.required === true
    && status.permissionState.status === 'unknown';
}

export function shouldStartComputerPermissionGuide(
  enabling: boolean,
  status: ComputerDriverStatus | null,
): boolean {
  return enabling && status?.permissionState?.status === 'missing';
}

export function getComputerPermissionSwitchChecked(
  enabled: boolean,
  togglePending: boolean,
  enableIntent: boolean,
): boolean {
  return togglePending ? enableIntent : enabled;
}
