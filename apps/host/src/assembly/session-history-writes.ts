import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { SESSION_HISTORY_WRITE_CHANNELS } from '../agent/wave4/sessionHistoryWriteCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4SessionToolsServices } from './wiring/wave4-session-tools.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionToolOwner: Wave4SessionToolsServices['captureWave4'];
  }
}

export const sessionHistoryWrites = {
  family: 'session-history-writes',
  resultFields: {},
  bind(ctx) {
    return Object.fromEntries(SESSION_HISTORY_WRITE_CHANNELS.map(channel => [channel, ((args, request) => {
      if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Task history changes are local only');
      const db = getCurrentDbClientSnapshot();
      if (!db || db.userId !== request.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
      const operation = ctx.sessionToolOwner(request)?.operation('sessionHistory', channel);
      if (!operation) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
      return operation([...args]);
    }) satisfies HostIpcBinding]));
  },
} satisfies HostFamilyAssembly;
