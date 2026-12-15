import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4MediaServices = Pick<SharedWiringServices, 'admission'>;

export function wireWave4Media(ports: Wave4MediaServices) {
  return {
    mediaAdmission: () => ports.admission,
  } satisfies Partial<HostAssemblySources>;
}
