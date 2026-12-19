import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostDatabaseMaintenanceRuntime } from '../../agent/wave4/databaseMaintenanceCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type DatabaseMaintenanceServices = Pick<
  SharedWiringServices,
  'admission' | 'captureDocument' | 'hostWriteRefusal' | 'profileHolds' | 'taskWriteAdmission'
>;

export function wireDatabaseMaintenance(ports: DatabaseMaintenanceServices) {
  let runtime: ReturnType<typeof createHostDatabaseMaintenanceRuntime> | undefined;
  return {
    async databaseMaintenanceScan(input: unknown, request: HostIpcHandlerContext) {
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
      runtime ??= createHostDatabaseMaintenanceRuntime({
        authority: ports.taskWriteAdmission,
        admission: () => ports.admission,
        captureDocument: ctx => ports.captureDocument(ctx),
        isHeld: () => Boolean(ports.hostWriteRefusal()),
        subscribeHold: listener => ports.profileHolds.subscribe(listener),
      });
      return runtime.scan(input, request);
    },
  };
}
