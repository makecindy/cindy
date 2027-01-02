import { WORKSPACE_MAINTENANCE_PICKERS_IPC } from '../hostIpcEntries/workspaceMaintenancePickers.js';
import { WORKSPACE_MAINTENANCE_WRITES_IPC } from '../hostIpcEntries/workspaceMaintenanceWrites.js';

export const families = {
  'workspace-maintenance-pickers': WORKSPACE_MAINTENANCE_PICKERS_IPC,
  'workspace-maintenance-writes': WORKSPACE_MAINTENANCE_WRITES_IPC,
};
