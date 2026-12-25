import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { WORKSPACE_MAINTENANCE_WRITE_CHANNELS } from '../../../desktop/src/main/localDb/maintenanceAttachedGuard.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
export { WORKSPACE_MAINTENANCE_WRITE_CHANNELS };
import type {
  WorkspaceMigrationRestartOutcomeResult,
  WorkspaceMigrationRestartResult,
  WorkspaceMigrationScheduleInput,
  WorkspaceMigrationScheduleResult,
  WorkspaceMigrationStatus,
} from '../../../desktop/src/shared/workspaceMigration.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export interface WorkspaceMaintenanceWritesPort {
  scheduleWorkspaceMigration(
    input: WorkspaceMigrationScheduleInput,
    request: HostIpcHandlerContext,
  ): Promise<WorkspaceMigrationScheduleResult>;
  restartWorkspaceMigration(
    botId: string,
    request: HostIpcHandlerContext,
  ): Promise<WorkspaceMigrationRestartResult>;
  restartWorkspaceMigrationOutcome(
    attempt: unknown,
    request: HostIpcHandlerContext,
  ): Promise<WorkspaceMigrationRestartOutcomeResult>;
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly workspaceMaintenanceWrites: WorkspaceMaintenanceWritesPort;
  }
}

const migrationStatusFields = {
  botId: 'required',
  source: 'required',
  currentTarget: 'optional',
  workspaceAvailable: 'required',
  startupWarning: 'optional',
  phase: 'required',
  target: 'optional',
  error: 'optional',
  backupRemaining: 'optional',
  backup: 'optional',
  canSchedule: 'required',
} as const satisfies ResultFields<WorkspaceMigrationStatus>;

export const WORKSPACE_MAINTENANCE_WRITES_RESULT_FIELDS = {
  'local-db:bots:workspace-migration:schedule': {
    result: { status: 'required', relaunching: 'required', restartAttempt: 'optional' },
    'result.status': migrationStatusFields,
  },
  'local-db:bots:workspace-migration:restart': {
    result: { relaunching: 'required', restartAttempt: 'optional' },
  },
  'local-db:bots:workspace-migration:restart-outcome': {
    result: { outcome: 'required' } satisfies ResultFields<WorkspaceMigrationRestartOutcomeResult>,
  },
} as const;

function requirePort(
  readPort: () => WorkspaceMaintenanceWritesPort | undefined,
): WorkspaceMaintenanceWritesPort {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
  const port = readPort();
  if (!port) throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance writes unavailable');
  return port;
}

export function bindWorkspaceMaintenanceWrites(
  readPort: () => WorkspaceMaintenanceWritesPort | undefined,
): Record<string, HostIpcBinding> {
  return {
    'local-db:bots:workspace-migration:restart': ([botId], req) =>
      requirePort(readPort).restartWorkspaceMigration(botId as string, req),
    'local-db:bots:workspace-migration:restart-outcome': ([attempt], req) =>
      requirePort(readPort).restartWorkspaceMigrationOutcome(attempt, req),
    'local-db:bots:workspace-migration:schedule': ([input], req) =>
      requirePort(readPort).scheduleWorkspaceMigration(
        input as WorkspaceMigrationScheduleInput,
        req,
      ),
  };
}

export const workspaceMaintenanceWritesAssembly = {
  family: 'workspace-maintenance-writes',
  ports: { workspaceMaintenanceWrites: 'lazy' },
  replyChannels: [
    'local-db:bots:workspace-migration:restart',
    'local-db:bots:workspace-migration:restart-outcome',
    'local-db:bots:workspace-migration:schedule',
  ],
  replyScope: (ctx) => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: WORKSPACE_MAINTENANCE_WRITES_RESULT_FIELDS,
  bind: (ctx) => bindWorkspaceMaintenanceWrites(() => ctx.workspaceMaintenanceWrites),
} satisfies HostFamilyAssembly;
