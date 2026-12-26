import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type Wave4MaintenanceServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4Maintenance(ports: Wave4MaintenanceServices) {
  return {
    async maintenanceOperation(request: HostIpcHandlerContext, name: string, input?: unknown) {
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
      const owner = ports.captureWave4(request);
      if (!owner) throwIpcError('PERMISSION_DENIED', 'Authenticated session document required');
      const operation = owner.operation('maintenance', name);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'Maintenance operation unavailable');
      return operation(input);
    },
  };
}
