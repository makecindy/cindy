import type { DbSlimmingScanResult, DbSlimmingStartupCancelResult } from '../../../desktop/src/shared/localDbMaintenance.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireDatabaseMaintenance } from './wiring/database-maintenance.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly databaseMaintenanceScan: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceScan'];
    readonly databaseMaintenanceSchedule: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceSchedule'];
    readonly databaseMaintenanceCancelStartup: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceCancelStartup'];
  }
}

const scan = 'local-db:maintenance:scan';
const schedule = 'local-db:maintenance:schedule';
const cancelStartup = 'local-db:maintenance:cancel-startup';

export const databaseMaintenanceAssembly = {
  family: 'database-maintenance',
  ports: { databaseMaintenanceScan: 'lazy', databaseMaintenanceSchedule: 'lazy', databaseMaintenanceCancelStartup: 'lazy' },
  replyChannels: [scan, schedule, cancelStartup],
  replyScope: ctx => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: {
    [scan]: {
      result: {
        scanId: 'required',
        archiveAgeMonths: 'required',
        includeActiveTasks: 'required',
        scannedAt: 'required',
        archivedBeforeMs: 'required',
        activeTaskCount: 'required',
        deletedTaskCount: 'required',
        archivedTaskCount: 'required',
        messageCount: 'required',
        estimatedMessageBytes: 'required',
        auxReclaimableCount: 'optional',
        auxReclaimableBytes: 'optional',
        databaseBytes: 'required',
        temporaryBytesRequired: 'required',
        databaseVolumeFreeBytes: 'required',
      } satisfies ResultFields<DbSlimmingScanResult>,
    },
    [schedule]: { result: { scheduled: 'required' } },
    [cancelStartup]: { result: { cancelled: 'required' } satisfies ResultFields<DbSlimmingStartupCancelResult> },
  },
  bind: ctx => ({
    [scan]: ([input], request) => ctx.databaseMaintenanceScan(input, request),
    [schedule]: ([input], request) => ctx.databaseMaintenanceSchedule(input, request),
    [cancelStartup]: (_args, request) => ctx.databaseMaintenanceCancelStartup(request),
  }),
} satisfies HostFamilyAssembly;
