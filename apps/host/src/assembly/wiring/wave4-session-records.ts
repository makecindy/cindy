import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type Wave4SessionRecordsServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4SessionRecords(ports: Wave4SessionRecordsServices) {
  return {
    captureSessionRecord(request: HostIpcHandlerContext, channel: string) {
      return ports.captureWave4(request)?.operation('records', channel);
    },
  };
}
