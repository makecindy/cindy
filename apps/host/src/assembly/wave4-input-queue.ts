import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { INPUT_QUEUE_CHANNELS, readInputQueueCall } from '../agent/wave4/inputQueueCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4SessionToolsServices } from './wiring/wave4-session-tools.js';

type CaptureOwner = Wave4SessionToolsServices['captureWave4'];

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionToolOwner: Wave4SessionToolsServices['captureWave4'];
  }
}

export function bindInputQueue(capture: CaptureOwner): Record<string, HostIpcBinding> {
  return Object.fromEntries(INPUT_QUEUE_CHANNELS.map(channel => [channel, (args, request) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Input queue controls are local only');
    const call = readInputQueueCall(channel, args);
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== request.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
    const operation = capture(request)?.operation('sessionTools', channel);
    if (!operation) throwIpcError('PRECONDITION_FAILED', 'Input queue owner unavailable');
    return operation(call);
  }]));
}

export const wave4InputQueueAssembly = {
  family: 'wave4-input-queue',
  resultFields: {},
  bind: ctx => bindInputQueue(ctx.sessionToolOwner),
} satisfies HostFamilyAssembly;
