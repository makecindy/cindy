import type { DbSlimmingScanResult } from '../../../desktop/src/shared/localDbMaintenance.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireDatabaseMaintenance } from './wiring/database-maintenance.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly databaseMaintenanceScan: ReturnType<typeof wireDatabaseMaintenance>['databaseMaintenanceScan'];
  }
}

const scan = 'local-db:maintenance:scan';

export const databaseMaintenanceAssembly = {
  family: 'database-maintenance',
  ports: { databaseMaintenanceScan: 'lazy' },
  replyChannels: [scan],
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
  },
  bind: ctx => ({
    [scan]: ([input], request) => ctx.databaseMaintenanceScan(input, request),
  }),
} satisfies HostFamilyAssembly;
