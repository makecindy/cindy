import { workspaceMaintenancePickersAssembly } from '../workspace-maintenance-pickers.js';
import { workspaceMaintenanceWritesAssembly } from '../workspace-maintenance-writes.js';

export const families = [
  workspaceMaintenancePickersAssembly,
  workspaceMaintenanceWritesAssembly,
] as const;
