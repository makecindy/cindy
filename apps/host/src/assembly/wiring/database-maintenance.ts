import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { readDesktopProcessIdentity } from '../../../../desktop/src/main/desktopProcessIdentity.js';
import { createMainI18n } from '../../../../desktop/src/main/i18n.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DbSlimmingScheduleResult } from '../../../../desktop/src/shared/localDbMaintenance.js';
import { createHostDatabaseMaintenanceRuntime } from '../../agent/wave4/databaseMaintenanceCore.js';
import { withMaintenancePickerContext } from '../../agent/wave4/maintenanceDirectoryGrantCore.js';
import { createDbMaintenanceExecutor } from '../../agent/wave4/dbMaintenanceExecutorCore.js';
import type { DbMaintenanceStartup } from '../../agent/wave4/dbMaintenanceStartupCore.js';
import type { HostMaintenanceBridge } from '../../agent/wave4/hostMaintenanceBootstrapCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { MaintenanceDrain } from '../../maintenance-drain.js';
import { ownerDatabasePath } from '../../profile-path.mjs';
import { createDatabaseMaintenanceConfirm } from '../database-scan.js';
import { armMaintenanceReplyCommit } from '../maintenance-reply-commit.js';
import type { SharedWiringServices } from './services.js';

export interface DatabaseMaintenanceSupervision {
  readonly bridge: HostMaintenanceBridge;
  readonly drain: MaintenanceDrain;
  readonly startup: DbMaintenanceStartup;
  readonly profileDir: string;
}

export type DatabaseMaintenanceServices = Pick<
  SharedWiringServices,
  'admission' | 'captureDocument' | 'hostWriteRefusal' | 'profileHolds' | 'taskWriteAdmission'
> & {
  readonly maintenanceBridge?: HostMaintenanceBridge;
  readonly databaseMaintenanceSupervision?: DatabaseMaintenanceSupervision;
  readonly targetedConfirmations?: SharedWiringServices['targetedConfirmations'];
};

function localSessionOnly(): void {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
}

const translate = (key: string) => createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t(key);

export function wireDatabaseMaintenance(ports: DatabaseMaintenanceServices) {
  let runtime: ReturnType<typeof createHostDatabaseMaintenanceRuntime> | undefined;

  function ensureRuntime() {
    const supervision = ports.databaseMaintenanceSupervision;
    runtime ??= createHostDatabaseMaintenanceRuntime({
      authority: ports.taskWriteAdmission,
      admission: () => ports.admission,
      captureDocument: ctx => ports.captureDocument(ctx),
      isHeld: () => Boolean(ports.hostWriteRefusal()),
      subscribeHold: listener => ports.profileHolds.subscribe(listener),
      ...(supervision ? {
        executor: ({ ownerId, ownerGeneration }) => {
          if (!supervision.bridge.isSupervised()) return null;
          return createDbMaintenanceExecutor({
            profileDir: supervision.profileDir,
            databasePath: ownerDatabasePath(supervision.profileDir, ownerId),
            ownerId,
            ownerGeneration,
            drain: supervision.drain,
            bridge: {
              isSupervised: () => supervision.bridge.isSupervised(),
              hasRegisteredReceipt: id => supervision.bridge.hasRegisteredReceipt(id),
              registerDbSlimmingReceipt: (owner, generation, receipt) =>
                supervision.bridge.registerDbSlimmingReceipt(owner, generation, receipt),
              prepareSupervisedRestart: (id, signal) => supervision.bridge.prepareSupervisedRestart(id, signal),
              hasPendingCommit: () => supervision.bridge.hasPendingCommit(),
            },
            startup: () => supervision.startup.startupPort(ownerId),
            isCurrent: () => {
              const stamp = ports.taskWriteAdmission.readOwnerStamp();
              return stamp.dataOwnerId === ownerId && stamp.ownerGeneration === ownerGeneration;
            },
            readProcessIdentity: () => readDesktopProcessIdentity(process.pid),
          });
        },
        startup: {
          active: ownerId => supervision.startup.current(ownerId)?.jobId != null,
          cancelBeforeReady: (ctx, scope) => supervision.startup.cancelBeforeReady(
            ports.taskWriteAdmission.readOwnerStamp(), ctx.signal, () => scope.assertCurrent()),
        },
      } : {}),
      ...(ports.maintenanceBridge ? { stopOutcome: () => ports.maintenanceBridge!.currentStopOutcome() } : {}),
      confirm: (registration, options, scope) => {
        const confirmations = ports.targetedConfirmations;
        if (!confirmations) return Promise.resolve(false);
        return createDatabaseMaintenanceConfirm(confirmations, translate)(registration, options, scope);
      },
    });
    return runtime;
  }

  function withReplyCommit(request: HostIpcHandlerContext, act: () => Promise<DbSlimmingScheduleResult>) {
    const bridge = ports.maintenanceBridge;
    if (!bridge) return act();
    return bridge.withCommitAttempt(async (attemptId) => {
      let scheduled = false;
      armMaintenanceReplyCommit(ports, request, attemptId, () => scheduled);
      try {
        const result = await act();
        scheduled = result.scheduled === true;
        if (!scheduled) bridge.cancelPendingCommit(attemptId);
        return result;
      } catch (error) {
        bridge.cancelPendingCommit(attemptId);
        throw error;
      }
    });
  }

  return {
    async databaseMaintenanceScan(input: unknown, request: HostIpcHandlerContext) {
      localSessionOnly();
      return ensureRuntime().scan(input, request);
    },
    async databaseMaintenanceSchedule(input: unknown, request: HostIpcHandlerContext) {
      localSessionOnly();
      const live = ensureRuntime();
      return withReplyCommit(request, () => live.schedule(input, request));
    },
    async databaseMaintenanceCancelStartup(request: HostIpcHandlerContext) {
      localSessionOnly();
      return ensureRuntime().cancelStartup(request);
    },
    async databaseMaintenanceRestartOutcome(attempt: unknown, request: HostIpcHandlerContext) {
      localSessionOnly();
      return ensureRuntime().restartOutcome(attempt, request);
    },
    async databaseMaintenanceChooseBackupDirectory(request: HostIpcHandlerContext) {
      localSessionOnly();
      const live = ensureRuntime();
      return withMaintenancePickerContext({ ctx: request }, () => live.chooseBackupDirectory(request));
    },
  };
}
