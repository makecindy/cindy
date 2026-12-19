import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4MediaServices = Pick<SharedWiringServices, 'admission' | 'captureWave4' | 'registerWave4Media'>;

export function wireWave4Media(ports: Wave4MediaServices) {
  return {
    mediaRuntime: () => ({ capture: ports.captureWave4, register: ports.registerWave4Media }),
    mediaAdmission: () => ports.admission,
  } satisfies Partial<HostAssemblySources>;
}
