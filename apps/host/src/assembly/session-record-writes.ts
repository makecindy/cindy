import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { SessionRecordWriteChannel } from '../agent/wave4/sessionRecordWriteCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSessionRecords } from './wiring/session-records.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionRecordWrites?: ReturnType<typeof wireSessionRecords>['sessionRecordWrites'];
  }
}

export const sessionRecordWrites = {
  family: 'session-record-writes',
  ports: { sessionRecordWrites: 'lazy' },
  resultFields: {},
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['session-record-writes']) {
      bindings[channel] = (args, request) => {
        const execute = ctx.sessionRecordWrites;
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
        return execute(request, channel as SessionRecordWriteChannel, args);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;
