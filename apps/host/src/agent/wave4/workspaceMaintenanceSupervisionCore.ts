import type { MaintenanceScopeState } from '../maintenance/maintenanceActivityCore.js';

export type WorkspaceMaintenanceOwnerScope = Pick<MaintenanceScopeState, 'runtimeReady' | 'shuttingDown' | 'boundaryPending'>;

export function isWorkspaceMaintenanceOwnerCurrent(
  readScope: () => WorkspaceMaintenanceOwnerScope,
  isAuthClosed: () => boolean,
): boolean {
  try {
    const scope = readScope();
    return scope.runtimeReady && !scope.shuttingDown && !scope.boundaryPending && !isAuthClosed();
  } catch {
    return false;
  }
}

export function resolveSupervisedNativeWindowKey<T>(received: T | undefined, supervised: T | undefined): T | undefined {
  return received ?? supervised;
}
