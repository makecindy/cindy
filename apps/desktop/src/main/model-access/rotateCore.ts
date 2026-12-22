import type { ModelAccessStatus } from '../../shared/modelAccess.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function createModelAccessRotate(ports: {
  canUseGateway(): boolean;
  rotate(): Promise<ModelAccessStatus>;
  statusWithAccountTier(status: ModelAccessStatus): ModelAccessStatus;
  mapServerError(error: unknown): never;
}) {
  return async (): Promise<ModelAccessStatus> => {
    if (!ports.canUseGateway()) {
      throwIpcError('PERMISSION_DENIED', 'Cindy AI requires a Cindy account.');
    }
    try {
      return ports.statusWithAccountTier(await ports.rotate());
    } catch (err) {
      return ports.mapServerError(err);
    }
  };
}
