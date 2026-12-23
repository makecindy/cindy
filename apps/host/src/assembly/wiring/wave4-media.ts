import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4MediaServices = Pick<SharedWiringServices, 'admission' | 'captureWave4' | 'registerWave4Media'> &
  Partial<Pick<SharedWiringServices, 'targetedConfirmations' | 'inputQueue'>>;

export function wireWave4Media(ports: Wave4MediaServices) {
  return {
    mediaRuntime: () => ({
      capture: ports.captureWave4, register: ports.registerWave4Media, windows: () => ports.targetedConfirmations ?? null,
      queue: () => ports.inputQueue ?? null,
    }),
    mediaAdmission: () => ports.admission,
  } satisfies Partial<HostAssemblySources>;
}
