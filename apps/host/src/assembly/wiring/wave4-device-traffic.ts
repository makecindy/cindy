import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4DeviceTrafficServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4DeviceTraffic(ports: Wave4DeviceTrafficServices) {
  return {
    captureDeviceTraffic: request => ports.captureWave4(request),
  } satisfies Partial<HostAssemblySources>;
}
