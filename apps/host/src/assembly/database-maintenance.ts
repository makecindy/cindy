import type { DbSlimmingBackupDirectorySelection, DbSlimmingRestartOutcomeResult, DbSlimmingScanResult, DbSlimmingStartupCancelResult } from '../../../desktop/src/shared/localDbMaintenance.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireDatabaseMaintenance } from './wiring/database-maintenance.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly databaseMaintenanceScan: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceScan'];
    readonly databaseMaintenanceSchedule: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceSchedule'];
    readonly databaseMaintenanceCancelStartup: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceCancelStartup'];
    readonly databaseMaintenanceChooseBackupDirectory: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceChooseBackupDirectory'];
    readonly databaseMaintenanceRestartOutcome: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceRestartOutcome'];
  }
}

const scan = 'local-db:maintenance:scan';
const schedule = 'local-db:maintenance:schedule';
const cancelStartup = 'local-db:maintenance:cancel-startup';
const chooseBackupDirectory = 'local-db:maintenance:choose-backup-directory';
const restartOutcome = 'local-db:maintenance:restart-outcome';

export const databaseMaintenanceAssembly = {
  family: 'database-maintenance',
  ports: { databaseMaintenanceScan: 'lazy', databaseMaintenanceSchedule: 'lazy', databaseMaintenanceCancelStartup: 'lazy',
    databaseMaintenanceChooseBackupDirectory: 'lazy', databaseMaintenanceRestartOutcome: 'lazy' },
  replyChannels: [scan, schedule, cancelStartup, chooseBackupDirectory, restartOutcome],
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
    [schedule]: { result: { scheduled: 'required', restartAttempt: 'optional' } },
    [restartOutcome]: { result: { outcome: 'required' } satisfies ResultFields<DbSlimmingRestartOutcomeResult> },
    [cancelStartup]: { result: { cancelled: 'required' } satisfies ResultFields<DbSlimmingStartupCancelResult> },
    [chooseBackupDirectory]: {
      result: { selected: 'required', grantId: 'optional', displayPath: 'optional' } satisfies ResultFields<DbSlimmingBackupDirectorySelection>,
    },
  },
  bind: ctx => ({
    [scan]: ([input], request) => ctx.databaseMaintenanceScan(input, request),
    [schedule]: ([input], request) => ctx.databaseMaintenanceSchedule(input, request),
    [cancelStartup]: (_args, request) => ctx.databaseMaintenanceCancelStartup(request),
    [chooseBackupDirectory]: (_args, request) => ctx.databaseMaintenanceChooseBackupDirectory(request),
    [restartOutcome]: ([attempt], request) => ctx.databaseMaintenanceRestartOutcome(attempt, request),
  }),
} satisfies HostFamilyAssembly;
