import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4ImPairingServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4ImPairing(ports: Wave4ImPairingServices) {
  return {
    captureImPairing(request, name) {
      const operation = ports.captureWave4(request)?.operation('im', name);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'IM pairing is unavailable');
      return operation;
    },
  } satisfies Pick<HostAssemblySources, 'captureImPairing'>;
}
