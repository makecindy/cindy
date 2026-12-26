import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { WORKSPACE_MAINTENANCE_PICKER_CHANNELS } from '../../../desktop/src/main/localDb/maintenanceAttachedGuard.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type {
  WorkspaceMigrationChooseTargetResult,
  WorkspaceMigrationPreview,
} from '../../../desktop/src/shared/workspaceMigration.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export { WORKSPACE_MAINTENANCE_PICKER_CHANNELS };

export interface WorkspaceMaintenancePickersPort {
  chooseWorkspaceMigrationTarget(
    botId: string,
    useDefault: boolean,
    request: HostIpcHandlerContext,
  ): Promise<WorkspaceMigrationChooseTargetResult>;
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly workspaceMaintenancePickers: WorkspaceMaintenancePickersPort;
  }
}

const previewFields = {
  grantId: 'required',
  source: 'required',
  target: 'required',
  bytes: 'required',
  files: 'required',
  links: 'required',
} as const satisfies ResultFields<WorkspaceMigrationPreview>;

export const WORKSPACE_MAINTENANCE_PICKERS_RESULT_FIELDS = {
  'local-db:bots:workspace-migration:choose-target': {
    result: {
      selected: 'required',
      preview: 'optional',
      errorCode: 'optional',
      candidateTarget: 'optional',
    },
    'result.preview': previewFields,
  },
} as const;

function requirePort(
  readPort: () => WorkspaceMaintenancePickersPort | undefined,
): WorkspaceMaintenancePickersPort {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
  const port = readPort();
  if (!port) {
    throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance pickers unavailable');
  }
  return port;
}

export function bindWorkspaceMaintenancePickers(
  readPort: () => WorkspaceMaintenancePickersPort | undefined,
): Record<string, HostIpcBinding> {
  return {
    'local-db:bots:workspace-migration:choose-target': ([botId, useDefault], req) =>
      requirePort(readPort).chooseWorkspaceMigrationTarget(
        botId as string,
        useDefault === undefined ? false : (useDefault as boolean),
        req,
      ),
  };
}

export const workspaceMaintenancePickersAssembly = {
  family: 'workspace-maintenance-pickers',
  ports: { workspaceMaintenancePickers: 'lazy' },
  replyChannels: [
    'local-db:bots:workspace-migration:choose-target',
  ],
  replyScope: (ctx) => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: WORKSPACE_MAINTENANCE_PICKERS_RESULT_FIELDS,
  bind: (ctx) => bindWorkspaceMaintenancePickers(() => ctx.workspaceMaintenancePickers),
} satisfies HostFamilyAssembly;
