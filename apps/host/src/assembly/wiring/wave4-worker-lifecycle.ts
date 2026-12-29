import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type Wave4WorkerLifecycleServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4WorkerLifecycle(ports: Wave4WorkerLifecycleServices) {
  return {
    workerLifecycleRequest(request: HostIpcHandlerContext) {
      if (getDeviceLinkInvokeContext() || request.caller !== 'local' || !request.nativeHostInstance ||
          !request.callerDocument || !request.assertCallerAuthorized || !request.registerReplyCheck)
        throwIpcError('PERMISSION_DENIED', 'Native document required');
      const owner = ports.captureWave4(request);
      if (!owner) throwIpcError('PRECONDITION_FAILED', 'Original runtime unavailable');
      return owner;
    },
  };
}
