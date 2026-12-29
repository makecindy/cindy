import { createDeviceTerminalOwner, type TerminalServices } from '../../agent/m10/deviceTerminalOwnerCore.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4DeviceOpsServices = TerminalServices & Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4DeviceOps(ports: Wave4DeviceOpsServices) {
  return {
    deviceTerminal: createDeviceTerminalOwner(ports),
    captureDeviceOps: request => ports.captureWave4(request),
    captureTaskSharing: request => ports.captureWave4(request),
  } satisfies Partial<HostAssemblySources>;
}
