import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4CloudWindowsServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4CloudWindows(ports: Wave4CloudWindowsServices) {
  return {
    captureCloudSettingsOperation(request, channel) {
      const owner = ports.captureWave4(request);
      if (!owner) throwIpcError('PERMISSION_DENIED', 'Authenticated cloud settings window required');
      const operation = owner.operation('cloudSsh', channel);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'Cloud settings owner unavailable');
      return operation;
    },
    captureCloudChatRoomOperation(request, channel) {
      const owner = ports.captureWave4(request);
      if (!owner) throwIpcError('PERMISSION_DENIED', 'Authenticated cloud room window required');
      const operation = owner.operation('chatRooms', channel);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'Cloud room owner unavailable');
      return operation;
    },
  } satisfies Pick<HostAssemblySources, 'captureCloudSettingsOperation' | 'captureCloudChatRoomOperation'>;
}
